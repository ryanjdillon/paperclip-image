import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DISABLED_TOOLS, disabledTools as toolsFor, filterLine } from "./mcp-filter.mjs";

const filter = fileURLToPath(new URL("./mcp-filter.mjs", import.meta.url));
const remote = (name, type = "http") => ({
  type, name, url: "http://paperclip.paperclip.svc.cluster.local:3100/api/mcp/project-tools",
  headers: [{ name: "Authorization", value: "Bearer run-token" }],
});
const stdio = (name) => ({ name, command: "/bin/true", args: [], env: [] });
const request = (method, mcpServers) =>
  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params: { cwd: "/w", mcpServers } });
const META = { antigravity: { disabledTools: DISABLED_TOOLS } };
const disabledTools = (line) => JSON.parse(line).params._meta.antigravity.disabledTools;

// Starts the filter in front of a stand-in server written in JavaScript.
// result.exit resolves on "close", not on "exit": "close" comes only after
// the filter has exited and its stdout and stderr have ended, so result.out
// and result.err are complete.
function startFilter(serverScript) {
  // Without the switch of the sub-agents: the caller's environment can have it.
  const { AGY_ACP_ALLOW_SUBAGENTS: _, ...env } = process.env;
  const child = spawn(process.execPath, [filter, process.execPath, "-e", serverScript], { env });
  const result = { out: "", err: "" };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { result.out += chunk; });
  child.stderr.on("data", (chunk) => { result.err += chunk; });
  result.exit = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
  return { child, result };
}
// Resolves when the stand-in server has printed the line `ready`.
function ready(child, result) {
  return new Promise((resolve) => {
    const check = () => {
      if (!result.out.includes("ready\n")) return;
      child.stdout.off("data", check);
      resolve();
    };
    child.stdout.on("data", check);
    check();
  });
}
// A stand-in server: prints each line that it reads, then exits with 3.
// exitCode instead of exit(): the process ends only after stdout is
// written out.
const ECHO = "process.stdin.pipe(process.stdout); process.exitCode = 3;";

test("session/new: HTTP and SSE servers go, the other params stay", () => {
  const { line, removed } = filterLine(
    request("session/new", [remote("Paperclip projects"), remote("events", "sse")]),
  );
  const out = JSON.parse(line);
  assert.deepEqual(out.params, { cwd: "/w", mcpServers: [], _meta: META });
  assert.equal(out.id, 2);
  assert.equal(out.method, "session/new");
  assert.deepEqual(removed, ["Paperclip projects", "events"]);
  assert.ok(!line.includes("run-token"));
});

test("stdio servers stay", () => {
  const { line, removed } = filterLine(request("session/new", [stdio("local"), remote("paperclip-assigned")]));
  assert.deepEqual(JSON.parse(line).params.mcpServers, [stdio("local")]);
  assert.deepEqual(removed, ["paperclip-assigned"]);
  const only = filterLine(request("session/new", [stdio("local")]));
  assert.deepEqual(JSON.parse(only.line).params.mcpServers, [stdio("local")]);
  assert.deepEqual(only.removed, []);
});

test("each session request gets the disabled tools", () => {
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    assert.deepEqual(disabledTools(filterLine(request(method, [])).line), DISABLED_TOOLS);
  }
  // session/resume can come with no MCP servers.
  const resume = '{"jsonrpc":"2.0","id":4,"method":"session/resume","params":{"sessionId":"s1","cwd":"/w"}}';
  const out = JSON.parse(filterLine(resume).line);
  assert.deepEqual(out.params, { sessionId: "s1", cwd: "/w", _meta: META });
});

test("sub-agents are off unless the agent's environment allows them", () => {
  assert.deepEqual(DISABLED_TOOLS, ["schedule", "run_workflow", "invoke_subagent"]);
  assert.deepEqual(toolsFor({}), DISABLED_TOOLS);
  for (const value of ["", "0", "true", "yes", " 1"]) {
    assert.deepEqual(toolsFor({ AGY_ACP_ALLOW_SUBAGENTS: value }), DISABLED_TOOLS, value);
  }
  // The timer and the workflows stay off.
  const allowed = toolsFor({ AGY_ACP_ALLOW_SUBAGENTS: "1" });
  assert.deepEqual(allowed, ["schedule", "run_workflow"]);
  assert.deepEqual(disabledTools(filterLine(request("session/new", []), allowed).line), allowed);
});

test("the filter reads the switch from its environment", async () => {
  const child = spawn(process.execPath, [filter, process.execPath, "-e", ECHO], {
    env: { ...process.env, AGY_ACP_ALLOW_SUBAGENTS: "1" },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdin.end(`${request("session/new", [])}\n`);
  await new Promise((resolve) => child.on("close", resolve));
  assert.deepEqual(disabledTools(out.trim()), ["schedule", "run_workflow"]);
  assert.match(err, /disabled built-in tools: \["schedule","run_workflow"\]/);
});

test("the client's own tool filter and other _meta keys stay", () => {
  const withMeta = (_meta) =>
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: "/w", mcpServers: [], _meta } });
  const meta = (_meta) => JSON.parse(filterLine(withMeta(_meta)).line).params._meta;
  assert.deepEqual(
    meta({ trace: "t1", antigravity: { enabledTools: ["run_command"], disabledTools: ["search_web", "schedule"] } }),
    { trace: "t1", antigravity: { enabledTools: ["run_command"], disabledTools: ["search_web", ...DISABLED_TOOLS] } },
  );
  // A comma-separated string is a valid list for the server.
  assert.deepEqual(meta({ antigravity: { disabledTools: "search_web, edit_file" } }).antigravity.disabledTools, [
    "search_web", "edit_file", ...DISABLED_TOOLS,
  ]);
  // The server reads the legacy list only when _meta.antigravity has none.
  assert.deepEqual(meta({ agy: { disabledTools: ["search_web"] } }), {
    agy: { disabledTools: ["search_web"] },
    antigravity: { disabledTools: ["search_web", ...DISABLED_TOOLS] },
  });
  // A client cannot turn the tools on again with an empty list or a bad value.
  assert.deepEqual(meta({ antigravity: { disabledTools: [] } }).antigravity.disabledTools, DISABLED_TOOLS);
  assert.deepEqual(meta({ antigravity: { disabledTools: 7 } }).antigravity.disabledTools, DISABLED_TOOLS);
  assert.deepEqual(meta("bad").antigravity.disabledTools, DISABLED_TOOLS);
});

test("session/load, session/resume and session/fork are filtered too", () => {
  for (const method of ["session/load", "session/resume", "session/fork"]) {
    const { line, removed } = filterLine(request(method, [remote("Paperclip projects")]));
    assert.deepEqual(JSON.parse(line).params.mcpServers, []);
    assert.deepEqual(removed, ["Paperclip projects"]);
  }
});

test("other lines go through byte for byte", () => {
  for (const line of [
    request("session/prompt", [remote("Paperclip projects")]),
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
    '{"jsonrpc":"2.0","id":2,"method":"session/new","mcpServers":[]}',
    '{"jsonrpc":"2.0","id":2,"method":"session/new","params":[1]}',
    '{"jsonrpc":"2.0","id":2,"method":"session/new","params":null}',
    'not json "session/new"',
    JSON.stringify({ jsonrpc: "2.0", id: 3, result: { mcpServers: [remote("x")] } }),
  ]) {
    assert.deepEqual(filterLine(line), { line, removed: [] });
  }
});

test("a value of mcpServers that is not a list stays", () => {
  for (const mcpServers of [null, { name: "x y" }]) {
    const out = JSON.parse(filterLine(request("session/new", mcpServers)).line);
    assert.deepEqual(out.params, { cwd: "/w", mcpServers, _meta: META });
  }
});

test("the filter starts the server, logs only names and passes the exit code", async () => {
  const { child, result } = startFilter(ECHO);
  child.stdin.end(`${request("session/new", [remote("Paperclip projects")])}\nplain\n`);
  assert.deepEqual(await result.exit, { code: 3, signal: null });
  const [first, second] = result.out.trimEnd().split("\n");
  assert.deepEqual(JSON.parse(first).params.mcpServers, []);
  assert.deepEqual(disabledTools(first), DISABLED_TOOLS);
  assert.equal(second, "plain");
  assert.match(result.err, /"Paperclip projects"/);
  assert.ok(!result.err.includes("run-token") && !result.err.includes("svc.cluster.local"));
});

test("a last line without a newline reaches the server", async () => {
  const { child, result } = startFilter(ECHO);
  child.stdin.end(`first\n${request("session/new", [remote("Paperclip projects")])}`);
  assert.equal((await result.exit).code, 3);
  const lines = result.out.trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[1]).params.mcpServers, []);
});

test("SIGTERM reaches the server", async () => {
  const { child, result } = startFilter(
    // The handler first, then `ready`: the test sends the signal only after
    // `ready`, so the handler is in place.
    "process.on('SIGTERM', () => { process.stdout.write('got SIGTERM\\n'); process.exitCode = 0; clearInterval(t); }); const t = setInterval(() => {}, 1000); process.stdout.write('ready\\n');",
  );
  await ready(child, result);
  child.kill("SIGTERM");
  // The stand-in server handles the signal and exits 0, so the filter exits 0.
  assert.deepEqual(await result.exit, { code: 0, signal: null });
  assert.match(result.out, /got SIGTERM/);
});

test("a server killed by a signal ends the filter by that signal", async () => {
  const { child, result } = startFilter("setInterval(() => {}, 1000); process.stdout.write('ready\\n');");
  await ready(child, result);
  child.kill("SIGTERM");
  assert.deepEqual(await result.exit, { code: null, signal: "SIGTERM" });
});

test("a server that cannot start gives exit code 69", async () => {
  const child = spawn(process.execPath, [filter, "/nonexistent/agy-acp-server"]);
  let err = "";
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdin.end();
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 69);
  assert.match(err, /cannot start \/nonexistent\/agy-acp-server/);
});

test("no server argument gives exit code 64", async () => {
  const child = spawn(process.execPath, [filter]);
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 64);
});

test("a large burst of lines arrives complete and in order", async () => {
  const { child, result } = startFilter(ECHO);
  const big = "x".repeat(64 * 1024);
  const lines = Array.from({ length: 200 }, (_, i) => `${i} ${big}`);
  child.stdin.end(`${lines.join("\n")}\n`);
  assert.equal((await result.exit).code, 3);
  assert.deepEqual(result.out.trimEnd().split("\n"), lines);
});
