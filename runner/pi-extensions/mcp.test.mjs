// Build-time tests for mcp.ts (DIL-1089), run by the Dockerfile with
// `node --test`. The extension is loaded through pi's own loader (jiti), as
// pi loads it, against stub MCP servers (Streamable HTTP) on the loopback.
// The last test starts pi through the image's wrapper (/usr/local/bin/pi)
// offline and reads the active tools.
//
// PI_PACKAGE_DIR: the installed pi package. MCP_EXTENSION: the file under
// test. The tests point PI_MCP_CONFIG at their own mcp.json and set
// PI_MCP_CONNECT_TIMEOUT_MS to 500, so a server that hangs costs 0.5 s.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const extPath = process.env.MCP_EXTENSION;
const piDir = process.env.PI_PACKAGE_DIR;
assert.ok(extPath && piDir, "set MCP_EXTENSION and PI_PACKAGE_DIR");

const KEY = "test-key-5f1c9e0b7a2d";
const AGENT = "170387a0-1185-4576-9935-0aded07755d6";
const dir = mkdtempSync(path.join(tmpdir(), "pi-mcp-test-"));
const keyFile = path.join(dir, "key");
const configFile = path.join(dir, "mcp.json");
writeFileSync(keyFile, `${KEY}\n`);

// The input schema of build123d-mcp's render_view (0.3.90), as the gateway
// lists it: anyOf with null, titles and defaults.
const RENDER_SCHEMA = {
  properties: {
    direction: { default: "iso", title: "Direction", type: "string" },
    clip_at: { anyOf: [{ type: "number" }, { type: "null" }], default: null, title: "Clip At" },
    colors: { title: "Colors", anyOf: [{ additionalProperties: { type: "string" }, type: "object" }, { type: "null" }], default: null },
    highlights: { anyOf: [{ items: { additionalProperties: true, type: "object" }, type: "array" }, { type: "null" }], default: null, title: "Highlights" },
    quality: { default: "standard", title: "Quality", type: "string" },
  },
  type: "object",
  title: "render_viewArguments",
};
const PNG = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");

// A stub MCP server in the form of the Envoy AI Gateway MCP proxy: a session
// id on initialize, tool names prefixed with the route name, and tools/list
// over SSE on a stream that stays open after the response (the client must
// not wait for its end).
function stubServer(name) {
  const s = {
    requests: [],
    sessions: new Set(),
    hang: false,
    status: 0,
    location: undefined,
    initError: undefined,
    callDelayMs: 0,
    closedStreams: 0,
    // tools/list: the result for a cursor.
    list: (_cursor) => ({ tools: s.tools }),
    tools: [
      { name: `${name}__raw`, description: "Return the given content.", inputSchema: { type: "object", properties: { items: { type: "array" } } } },
      { name: `${name}__echo`, description: "Echo the text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
      { name: `${name}__render_view`, description: "Render the model.", inputSchema: RENDER_SCHEMA },
      { name: `${name}__destroy_session`, description: "Not on the allowlist.", inputSchema: { type: "object", properties: {} } },
    ],
  };
  let n = 0;
  s.server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = body ? JSON.parse(body) : null;
      s.requests.push({ method: req.method, headers: req.headers, msg });
      if (s.hang) return; // never answers
      if (s.status) {
        res.writeHead(s.status, s.location ? { location: s.location } : {});
        return res.end("down");
      }
      if (req.method === "DELETE") {
        s.sessions.delete(req.headers["mcp-session-id"]);
        res.writeHead(200);
        return res.end();
      }
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        res.writeHead(401);
        return res.end();
      }
      if (msg.method === "initialize" && s.initError) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: s.initError } }));
      }
      if (msg.method === "initialize") {
        const sid = `session-${++n}`;
        s.sessions.add(sid);
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": sid });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stub", version: "0" } } }));
      }
      if (!s.sessions.has(req.headers["mcp-session-id"])) {
        res.writeHead(404);
        return res.end();
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        return res.end();
      }
      if (msg.method === "tools/list") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        // A notification first: the client must pick the response by id.
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} })}\n\n`);
        // A split event: the client must join the chunks.
        const event = `event: message\nid: 1\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: s.list(msg.params?.cursor) })}\n\n`;
        res.write(event.slice(0, 20));
        res.write(event.slice(20));
        res.on("close", () => s.closedStreams++);
        return; // the stream stays open
      }
      if (msg.method === "tools/call") {
        const { name: tool, arguments: args } = msg.params;
        let result;
        if (tool.endsWith("__raw")) {
          result = { content: args.items };
        } else if (tool.endsWith("__echo") && args.text === "fail") {
          result = { content: [{ type: "text", text: "the part is not valid" }], isError: true };
        } else if (tool.endsWith("__echo")) {
          result = { content: [{ type: "text", text: `echo: ${args.text}` }] };
        } else if (tool.endsWith("__render_view")) {
          result = { content: [{ type: "text", text: "Rendered." }, { type: "image", data: PNG, mimeType: "image/png" }] };
        } else {
          return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "unknown tool" } }));
        }
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        }, s.callDelayMs);
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  return s;
}

const listen = (s) => new Promise((resolve) => s.server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${s.server.address().port}/mcp`)));

let cad;
let other;
let cadUrl;
let otherUrl;
let loadExtensions;
let validateToolArguments;
const logs = [];
const origError = console.error;

before(async () => {
  cad = stubServer("cad-build123d");
  other = stubServer("other");
  cadUrl = await listen(cad);
  otherUrl = await listen(other);
  process.env.PI_MCP_CONFIG = configFile;
  process.env.PI_MCP_CONNECT_TIMEOUT_MS = "500";
  ({ loadExtensions } = await import(pathToFileURL(path.join(piDir, "dist/core/extensions/loader.js")).href));
  const piAi = [
    path.join(piDir, "node_modules/@earendil-works/pi-ai/dist/index.js"),
    path.join(piDir, "../pi-ai/dist/index.js"),
  ].find((p) => existsSync(p));
  ({ validateToolArguments } = await import(pathToFileURL(piAi).href));
  console.error = (...args) => logs.push(args.join(" "));
});

after(() => {
  console.error = origError;
  for (const s of [cad, other]) {
    s.server.closeAllConnections();
    s.server.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

const cadServer = (extra = {}) => ({
  name: "cad-build123d",
  url: cadUrl,
  auth: { keyFile },
  tools: ["echo", "render_view"],
  agents: { [AGENT]: "Mechanical Design Engineer" },
  ...extra,
});

// Loads the extension with this mcp.json (or none) and agent id (null:
// PAPERCLIP_AGENT_ID unset).
async function load(config, agentId = AGENT) {
  rmSync(configFile, { force: true });
  if (config !== undefined) writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
  if (agentId === null) delete process.env.PAPERCLIP_AGENT_ID;
  else process.env.PAPERCLIP_AGENT_ID = agentId;
  logs.length = 0;
  const loaded = await loadExtensions([extPath], dir);
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  return { tools: ext.tools, names: [...ext.tools.keys()].sort(), ext };
}
const call = (tools, name, params, signal) => tools.get(name).definition.execute("call-1", params, signal, undefined, {});
const text = (out) => out.content.filter((c) => c.type === "text").map((c) => c.text).join("");

test("no mcp.json: no tools, no warning, no request", async () => {
  cad.requests.length = 0;
  const { names } = await load(undefined);
  assert.deepEqual(names, []);
  assert.deepEqual(logs, []);
  assert.equal(cad.requests.length, 0);
});

test("a server's allowed tools: namespaced, with the server's schema and description", async () => {
  const { names, tools } = await load({ servers: [cadServer()] });
  assert.deepEqual(names, ["cad_build123d__echo", "cad_build123d__render_view"]);
  assert.deepEqual(logs, []);
  const echo = tools.get("cad_build123d__echo").definition;
  assert.match(echo.description, /^Echo the text\. \(MCP server cad-build123d, tool echo\.\)$/);
  assert.deepEqual(echo.parameters.required, ["text"]);
  // pi's own argument check accepts the server's JSON Schema as it is.
  const render = tools.get("cad_build123d__render_view").definition;
  const args = validateToolArguments(render, { name: render.name, arguments: { direction: "top", clip_at: null, colors: { a: "red" } } });
  assert.equal(args.direction, "top");
  assert.throws(() => validateToolArguments(render, { name: render.name, arguments: { clip_at: "x" } }), /Validation failed/);
});

test("a call goes to the server in the session; text and images come back", async () => {
  cad.requests.length = 0;
  const { tools } = await load({ servers: [cadServer()] });
  const out = await call(tools, "cad_build123d__echo", { text: "hello" });
  assert.equal(text(out), "echo: hello");
  assert.deepEqual(out.details, { server: "cad-build123d", tool: "echo" });
  const req = cad.requests.at(-1);
  assert.equal(req.msg.method, "tools/call");
  assert.equal(req.msg.params.name, "cad-build123d__echo");
  assert.deepEqual(req.msg.params.arguments, { text: "hello" });
  assert.match(req.headers["mcp-session-id"], /^session-\d+$/);
  assert.equal(req.headers.authorization, `Bearer ${KEY}`);
  const methods = cad.requests.map((r) => r.msg?.method);
  assert.deepEqual(methods.slice(0, 3), ["initialize", "notifications/initialized", "tools/list"]);

  const img = await call(tools, "cad_build123d__render_view", {});
  assert.equal(text(img), "Rendered.\n[image image/png, 0 KB]");
  assert.deepEqual(img.content.find((c) => c.type === "image"), { type: "image", data: PNG, mimeType: "image/png" });
});

test("a tool error and a JSON-RPC error are tool errors", async () => {
  const { tools } = await load({ servers: [cadServer({ tools: ["echo", "destroy_session"] })] });
  await assert.rejects(call(tools, "cad_build123d__echo", { text: "fail" }), /^Error: the part is not valid$/);
  cad.tools.push({ name: "cad-build123d__gone", inputSchema: { type: "object" } });
  try {
    const t = await load({ servers: [cadServer({ tools: ["gone"] })] });
    await assert.rejects(call(t.tools, "cad_build123d__gone", {}), /gone failed \(JSON-RPC error -32602: unknown tool\)/);
  } finally {
    cad.tools.pop();
  }
});

test("an expired session is opened again, once", async () => {
  const { tools } = await load({ servers: [cadServer()] });
  cad.sessions.clear();
  assert.equal(text(await call(tools, "cad_build123d__echo", { text: "again" })), "echo: again");
});

test("a call that takes too long, or that pi cancels, stops", async () => {
  const { tools } = await load({ servers: [cadServer({ callTimeoutSec: 1 })] });
  cad.callDelayMs = 3000;
  try {
    const started = Date.now();
    await assert.rejects(call(tools, "cad_build123d__echo", { text: "slow" }), /echo failed \(no answer in 1 s\)/);
    assert.ok(Date.now() - started < 2500);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(call(tools, "cad_build123d__echo", { text: "slow" }, ac.signal), /the call was cancelled/);
  } finally {
    cad.callDelayMs = 0;
  }
});

test("an agent that the server does not list gets no tools, and no request is sent", async () => {
  cad.requests.length = 0;
  for (const id of ["00000000-0000-0000-0000-000000000000", null, ""]) {
    const { names } = await load({ servers: [cadServer()] }, id);
    assert.deepEqual(names, []);
  }
  assert.equal(cad.requests.length, 0);
  assert.deepEqual(logs, []);
  // agents as a list, and a server without agents (every agent).
  assert.deepEqual((await load({ servers: [cadServer({ agents: [AGENT] })] })).names.length, 2);
  assert.deepEqual((await load({ servers: [cadServer({ agents: undefined })] }, "anyone")).names.length, 2);
});

test("a server that is down gives no tools and one warning; the other server still works", async () => {
  // A port with no listener: open one, then close it.
  const closed = http.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const port = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const otherServer = { name: "other", url: otherUrl, auth: { keyFile }, tools: ["echo"] };

  let r = await load({ servers: [cadServer({ url: `http://127.0.0.1:${port}/mcp` }), otherServer] });
  assert.deepEqual(r.names, ["other__echo"]);
  assert.deepEqual(logs, ["pi-mcp: server cad-build123d: ECONNREFUSED; no tools from it"]);
  assert.equal(text(await call(r.tools, "other__echo", { text: "x" })), "echo: x");

  cad.status = 503;
  try {
    r = await load({ servers: [cadServer()] });
    assert.deepEqual(r.names, []);
    assert.deepEqual(logs, ["pi-mcp: server cad-build123d: HTTP 503; no tools from it"]);
  } finally {
    cad.status = 0;
  }

  cad.hang = true;
  try {
    const started = Date.now();
    r = await load({ servers: [cadServer()] });
    assert.deepEqual(r.names, []);
    assert.deepEqual(logs, ["pi-mcp: server cad-build123d: no answer in 0.5 s; no tools from it"]);
    assert.ok(Date.now() - started < 3000);
  } finally {
    cad.hang = false;
    cad.server.closeAllConnections();
  }

  // A wrong key: the server refuses it.
  const wrong = path.join(dir, "wrong-key");
  writeFileSync(wrong, "not-the-key\n");
  r = await load({ servers: [cadServer({ auth: { keyFile: wrong } })] });
  assert.deepEqual(r.names, []);
  assert.deepEqual(logs, ["pi-mcp: server cad-build123d: HTTP 401; no tools from it"]);
  r = await load({ servers: [cadServer({ auth: { keyFile: path.join(dir, "absent") } })] });
  assert.deepEqual(logs, ["pi-mcp: server cad-build123d: cannot read the key file (ENOENT); no tools from it"]);
});

test("a bad mcp.json or server entry: a warning, and the good entries still work", async () => {
  let r = await load("{ not json");
  assert.deepEqual(r.names, []);
  assert.deepEqual(logs, [`pi-mcp: ${configFile} is not valid JSON; no MCP tools`]);
  r = await load({ servers: {} });
  assert.deepEqual(logs, [`pi-mcp: ${configFile} has no "servers" list; no MCP tools`]);
  r = await load({ servers: [
    cadServer({ name: "Bad Name" }),
    cadServer({ name: "no-tools", tools: undefined }),
    cadServer({ name: "ftp", url: "ftp://example.org/" }),
    cadServer({ name: "creds", url: "http://u:p@127.0.0.1/" }),
    cadServer({ name: "relkey", auth: { keyFile: "key" } }),
    cadServer({ name: "timeout", callTimeoutSec: 0 }),
    cadServer({ name: "ids", agents: "everyone" }),
    cadServer(),
  ] });
  assert.deepEqual(r.names, ["cad_build123d__echo", "cad_build123d__render_view"]);
  assert.deepEqual(logs, [
    "pi-mcp: skipping server servers[0]: name must match [a-z0-9][a-z0-9-]*, at most 32 characters",
    'pi-mcp: skipping server no-tools: "tools" must list the tool names (pi needs each name on its --tools list)',
    "pi-mcp: skipping server ftp: url must be http or https",
    "pi-mcp: skipping server creds: url must not hold a user name or password",
    "pi-mcp: skipping server relkey: auth.keyFile must be an absolute path",
    "pi-mcp: skipping server timeout: callTimeoutSec must be 1 to 900",
    'pi-mcp: skipping server ids: "agents" must be a list of agent ids, or an object with agent ids as keys',
  ]);
  r = await load({ servers: [cadServer({ tools: ["echo", "missing"] })] });
  assert.deepEqual(r.names, ["cad_build123d__echo"]);
  assert.deepEqual(logs, ["pi-mcp: server cad-build123d: no tool named missing"]);
});

test("the key is never in a log line or a tool result", async () => {
  // Every warning path above logged through console.error into `logs`; load
  // each again and check all of them together.
  const seen = [];
  const keep = () => seen.push(...logs);
  await load({ servers: [cadServer({ url: "http://127.0.0.1:1/mcp" })] });
  keep();
  cad.status = 500;
  try {
    await load({ servers: [cadServer()] });
    keep();
  } finally {
    cad.status = 0;
  }
  const { tools } = await load({ servers: [cadServer({ tools: ["echo", "missing"] })] });
  keep();
  const outs = [await call(tools, "cad_build123d__echo", { text: "x" })];
  await call(tools, "cad_build123d__echo", { text: "fail" }).catch((e) => seen.push(e.message));
  assert.ok(seen.length >= 3);
  for (const line of [...seen, ...outs.map((o) => JSON.stringify(o))]) {
    assert.ok(!line.includes(KEY), `the key is in: ${line}`);
  }
});

test("SSE: the client takes the response as it arrives and closes the open stream", async () => {
  const closed = cad.closedStreams;
  const started = Date.now();
  const { names } = await load({ servers: [cadServer()] });
  assert.equal(names.length, 2);
  // The stub never ends the stream; the connect timeout is 0.5 s.
  assert.ok(Date.now() - started < 450);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(cad.closedStreams > closed, "the client cancelled the stream");
});

// Calls the stub's raw tool, which returns `items` as the result content.
async function raw(items) {
  const { tools } = await load({ servers: [cadServer({ tools: ["raw"] })] });
  return call(tools, "cad_build123d__raw", { items });
}
const b64 = (chars) => "A".repeat(chars);

test("images: PNG, JPEG, GIF and WebP only, base64 only, and the size and count limits", async () => {
  const MiB = 1024 * 1024;
  let out = await raw([
    { type: "image", mimeType: "image/jpeg", data: PNG },
    { type: "image", mimeType: "image/svg+xml", data: PNG },
    { type: "image", mimeType: "image/gif", data: "not base64!" },
    { type: "image", mimeType: "image/webp", data: "QUJD" + "A" },
  ]);
  assert.deepEqual(out.content.filter((c) => c.type === "image").map((c) => c.mimeType), ["image/jpeg"]);
  assert.equal(text(out), [
    "[image image/jpeg, 0 KB]",
    "[image left out: not PNG, JPEG, GIF or WebP]",
    "[image/gif left out: the data is not base64]",
    "[image/webp left out: the data is not base64]",
  ].join("\n"));

  // One image over 5 MiB; then a third image; then two that pass 8 MiB together.
  out = await raw([{ type: "image", mimeType: "image/png", data: b64(5 * MiB + 4) }]);
  assert.equal(out.content.length, 1);
  assert.match(text(out), /^\[image\/png, \d+ KB: left out, larger than 5 MiB of base64\]$/);
  out = await raw([1, 2, 3].map(() => ({ type: "image", mimeType: "image/png", data: PNG })));
  assert.equal(out.content.filter((c) => c.type === "image").length, 2);
  assert.match(text(out), /more than 2 images or 8 MiB of them\]$/);
  out = await raw([1, 2].map(() => ({ type: "image", mimeType: "image/png", data: b64(4.5 * MiB) })));
  assert.equal(out.content.filter((c) => c.type === "image").length, 1);
  assert.match(text(out), /more than 2 images or 8 MiB of them\]$/);
});

test("tool names: no prefix, or the route or server name as prefix; the first of two pi names wins", async () => {
  const saved = cad.tools;
  try {
    cad.tools = [
      { name: "echo", description: 7, inputSchema: { type: "object", properties: {} } },
      { name: "cad-build123d__echo", description: "A second echo.", inputSchema: { type: "object", properties: {} } },
      { name: "other__render_view", description: "A foreign prefix.", inputSchema: { type: "object", properties: {} } },
      { name: "cad-build123d-paperclip__measure", description: "The route prefix.", inputSchema: { type: "object", properties: {} } },
    ];
    // The server is named "cad-build123d"; the URL's last segment is the route.
    const url = cadUrl.replace(/\/mcp$/, "/cad-build123d-paperclip");
    const { names, tools } = await load({ servers: [cadServer({ url, tools: ["echo", "render_view", "measure"] })] });
    assert.deepEqual(names, ["cad_build123d__echo", "cad_build123d__measure"]);
    // A description that is not a string is not used.
    assert.equal(tools.get("cad_build123d__echo").definition.description, "(MCP server cad-build123d, tool echo.)");
    assert.deepEqual(logs, [
      "pi-mcp: server cad-build123d: a second tool for the pi name cad_build123d__echo; the first one stays",
      "pi-mcp: server cad-build123d: no tool named render_view",
    ]);
  } finally {
    cad.tools = saved;
  }
});

test("tools/list paging stops when a cursor repeats", async () => {
  const saved = cad.list;
  try {
    const page = (n, next) => ({ tools: [{ name: `cad-build123d__t${n}`, inputSchema: { type: "object" } }], nextCursor: next });
    cad.list = (cursor) => (cursor === "b" ? page(2, "a") : cursor === "a" ? page(1, "b") : page(0, "a"));
    cad.requests.length = 0;
    const { names } = await load({ servers: [cadServer({ tools: ["t0", "t1", "t2"] })] });
    assert.deepEqual(names, ["cad_build123d__t0", "cad_build123d__t1", "cad_build123d__t2"]);
    assert.equal(cad.requests.filter((r) => r.msg?.method === "tools/list").length, 3);
  } finally {
    cad.list = saved;
  }
});

test("schemas: a schema over 32 KiB is left out; __proto__, constructor and prototype keys are dropped", async () => {
  const saved = cad.tools;
  try {
    const big = { type: "object", properties: { x: { type: "string", description: "d".repeat(33 * 1024) } } };
    cad.tools = [
      { name: "cad-build123d__big", inputSchema: big },
      { name: "cad-build123d__echo", inputSchema: { type: "object", properties: { x: { type: "string" } } } },
    ];
    // JSON.stringify does not write a __proto__ key from an object literal,
    // so the stub's answer carries it as text.
    const savedList = cad.list;
    cad.list = () => JSON.parse(JSON.stringify({ tools: cad.tools }).replace('"properties":{"x":{"type":"string"}}',
      '"properties":{"x":{"type":"string","__proto__":{"polluted":1},"constructor":{"prototype":{"p":1}}}}'));
    try {
      const { names, tools } = await load({ servers: [cadServer({ tools: ["big", "echo"] })] });
      assert.deepEqual(names, ["cad_build123d__echo"]);
      assert.deepEqual(logs, ["pi-mcp: server cad-build123d: tool big has an input schema that is not an object or is larger than 32 KiB; left out"]);
      const x = tools.get("cad_build123d__echo").definition.parameters.properties.x;
      assert.deepEqual(Object.keys(x), ["type"]);
      assert.equal(Object.getPrototypeOf(x), Object.prototype);
      assert.equal(x.polluted, undefined);
    } finally {
      cad.list = savedList;
    }
  } finally {
    cad.tools = saved;
  }
});

test("a redirect is not followed", async () => {
  cad.status = 307;
  cad.location = otherUrl;
  other.requests.length = 0;
  try {
    const { names } = await load({ servers: [cadServer()] });
    assert.deepEqual(names, []);
    assert.deepEqual(logs, ["pi-mcp: server cad-build123d: a redirect (not followed); no tools from it"]);
    assert.equal(other.requests.length, 0);
  } finally {
    cad.status = 0;
    cad.location = undefined;
  }
});

test("parallel calls that find the session gone open one new session", async () => {
  const { tools } = await load({ servers: [cadServer()] });
  cad.sessions.clear();
  cad.requests.length = 0;
  const outs = await Promise.all([1, 2, 3].map((i) => call(tools, "cad_build123d__echo", { text: `p${i}` })));
  assert.deepEqual(outs.map(text), ["echo: p1", "echo: p2", "echo: p3"]);
  assert.equal(cad.requests.filter((r) => r.msg?.method === "initialize").length, 1);
});

test("a server's error message in a warning: one line, at most 200 characters", async () => {
  cad.initError = `bad\nline\u001b[31m red\r${"x".repeat(300)}`;
  try {
    await load({ servers: [cadServer()] });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /^pi-mcp: server cad-build123d: JSON-RPC error -32000: bad line \[31m red x+; no tools from it$/);
    assert.doesNotMatch(logs[0], /[\x00-\x1f\x7f]/);
    assert.ok(logs[0].length < 300);
  } finally {
    cad.initError = undefined;
  }
});

// Loads mcp.ts through a wrapper extension that changes what pi's API does.
async function loadWrapped(config, body) {
  writeFileSync(configFile, JSON.stringify(config));
  process.env.PAPERCLIP_AGENT_ID = AGENT;
  const wrapper = path.join(dir, `wrap-${Math.random().toString(16).slice(2)}.ts`);
  writeFileSync(wrapper, [
    `import mcp from ${JSON.stringify(path.resolve(extPath))};`,
    "export default async function (pi) {",
    "  const api = new Proxy(pi, { get(t, k) {",
    body,
    "    const v = t[k];",
    "    return typeof v === 'function' ? v.bind(t) : v;",
    "  } });",
    "  await mcp(api);",
    "}",
    "",
  ].join("\n"));
  logs.length = 0;
  const loaded = await loadExtensions([wrapper], dir);
  return loaded;
}

test("load: a tool that pi refuses is left out; an error never fails the extension", async () => {
  let loaded = await loadWrapped({ servers: [cadServer()] },
    "    if (k === 'registerTool') return (d) => { if (d.name.endsWith('__echo')) throw new Error('refused'); return t.registerTool(d); };");
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual([...loaded.extensions[0].tools.keys()], ["cad_build123d__render_view"]);
  assert.deepEqual(logs, ["pi-mcp: server cad-build123d: tool echo could not be registered (refused); left out"]);

  loaded = await loadWrapped({ servers: [cadServer()] },
    "    if (k === 'on') return () => { throw new Error('no events'); };");
  assert.deepEqual(loaded.errors, []);
  assert.deepEqual(logs, ["pi-mcp: unexpected error (no events); MCP tools may be missing"]);
});

test("the session_shutdown hook is set before the servers load, and ends each session", async () => {
  cad.hang = true;
  try {
    const { ext, names } = await load({ servers: [cadServer()] });
    assert.deepEqual(names, []);
    assert.equal(ext.handlers.get("session_shutdown")?.length, 1);
  } finally {
    cad.hang = false;
    cad.server.closeAllConnections();
  }
  // Let the client see the closed connections before the next load.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const { ext } = await load({ servers: [cadServer()] });
  const sid = cad.requests.findLast((r) => r.msg?.method === "tools/list").headers["mcp-session-id"];
  for (const h of ext.handlers.get("session_shutdown")) await h({ type: "session_shutdown" }, {});
  const del = cad.requests.at(-1);
  assert.equal(del.method, "DELETE");
  assert.equal(del.headers["mcp-session-id"], sid);
  assert.ok(!cad.sessions.has(sid));
});

// pi runs as a child process while this process serves the stub, so the
// test waits for it without blocking.
test("pi, through the image's wrapper, activates the MCP tools of an allowed agent only", async () => {
  writeFileSync(configFile, JSON.stringify({ servers: [cadServer()] }));
  const out = path.join(dir, "tools.json");
  const probe = path.join(dir, "probe.ts");
  writeFileSync(probe, [
    'import { writeFileSync } from "node:fs";',
    "export default function (pi) {",
    '  pi.on("session_start", async () => {',
    `    writeFileSync(${JSON.stringify(out)}, JSON.stringify(pi.getActiveTools()));`,
    "  });",
    "}",
    "",
  ].join("\n"));
  const pi = async (tools, agentId) => {
    const env = { ...process.env, HOME: dir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", PAPERCLIP_AGENT_ID: agentId };
    delete env.PI_CODING_AGENT;
    rmSync(out, { force: true });
    const child = promisify(execFile)("pi", ["--mode", "rpc", "--no-session", "--tools", tools, "-e", probe],
      { cwd: dir, env, timeout: 60_000 });
    child.child.stdin.end();
    const { stderr } = await child;
    assert.equal(stderr, "");
    return JSON.parse(readFileSync(out, "utf8"));
  };
  // Paperclip's pi_local list (execute.ts).
  assert.deepEqual(await pi("read,bash,edit,write,grep,find,ls", AGENT),
    ["read", "bash", "edit", "write", "grep", "find", "ls", "web_search", "cad_build123d__echo", "cad_build123d__render_view"]);
  assert.deepEqual(await pi("read", "another-agent"), ["read", "web_search"]);
  assert.ok(cad.requests.some((r) => r.msg?.method === "tools/list"), "pi listed the stub's tools");
});
