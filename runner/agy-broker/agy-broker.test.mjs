import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import {
  DUMMY_ACCESS_TOKEN, DUMMY_REFRESH_TOKEN, MAX_BODY_BYTES, createBroker, createTerminatedServer,
  MAX_HEADER_SETS, createTokenSource, dummyCredentials, forwardHeaders, isNetworkError, parseHeaderList, route,
  upstreamUrl, connectDecision, parseEgressProxy, DEFAULT_EGRESS_PROXY, egressProxyFromEnv,
  CALLER_USER, callerSecretFromFile, createCallerCheck,
  createQuotaCounter, createMetricsServer, durationSeconds, parseQuotaError, requestModel,
  MAX_MODEL_LABELS,
} from "./agy-broker.mjs";

const form = (fields) => new URLSearchParams(fields);
const bearer = `Bearer ${DUMMY_ACCESS_TOKEN}`;
// A test value for the caller secret (DIL-989), and the header that agy sends.
const CALLER_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const basic = (text) => `Basic ${Buffer.from(text).toString("base64")}`;
const AUTH = basic(`${CALLER_USER}:${CALLER_SECRET}`);

test("oauth2: only a refresh of the dummy refresh token is answered", () => {
  const ok = route({ host: "oauth2.googleapis.com", method: "POST", path: "/token",
    form: form({ grant_type: "refresh_token", refresh_token: DUMMY_REFRESH_TOKEN }) });
  assert.equal(ok.action, "dummy-token");
  for (const fields of [
    { grant_type: "refresh_token", refresh_token: "someone-elses-token" },
    { grant_type: "authorization_code", code: "x" },
  ]) {
    assert.equal(route({ host: "oauth2.googleapis.com", method: "POST", path: "/token", form: form(fields) }).action, "deny");
  }
  assert.equal(route({ host: "oauth2.googleapis.com", method: "POST", path: "/revoke",
    form: form({ grant_type: "refresh_token", refresh_token: DUMMY_REFRESH_TOKEN }) }).action, "deny");
});

test("ccpa: only v1internal requests with the dummy bearer go upstream", () => {
  for (const host of ["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"]) {
    assert.deepEqual(route({ host, method: "POST", path: "/v1internal:streamGenerateContent?alt=sse", authorization: bearer }),
      { action: "forward", url: `https://${host}/v1internal:streamGenerateContent?alt=sse` });
    assert.equal(route({ host, method: "GET", path: "/v1internal/operations/abc", authorization: bearer }).action, "forward");
    assert.equal(route({ host, method: "POST", path: "/v1internal:loadCodeAssist", authorization: "Bearer real-looking" }).action, "deny");
    assert.equal(route({ host, method: "POST", path: "/v1internal:loadCodeAssist" }).action, "deny");
    assert.equal(route({ host, method: "GET", path: "/v1/projects", authorization: bearer }).action, "deny");
  }
});

test("other hosts are never answered on the terminated server", () => {
  assert.equal(route({ host: "storage.googleapis.com", method: "GET", path: "/v1internal:x", authorization: bearer }).action, "deny");
});

test("dummy credentials carry no real token", () => {
  const real = { client_id: "id", client_secret: "public", project_id: "p", refresh_token: "REAL", scopes: ["s"], token_uri: "u", token: "REAL-ACCESS" };
  const dummy = dummyCredentials(real);
  assert.equal(dummy.refresh_token, DUMMY_REFRESH_TOKEN);
  assert.ok(!JSON.stringify(dummy).includes("REAL"));
  assert.deepEqual(Object.keys(dummy).sort(), ["client_id", "client_secret", "project_id", "refresh_token", "scopes", "token_uri"]);
});

function fakeFetch(responses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, body: Object.fromEntries(init.body) });
    const next = responses.shift();
    return { ok: next.status === 200, status: next.status, json: async () => next.body };
  };
  return { impl, calls };
}

test("token source caches, refreshes near expiry, and keeps a rotated token", async () => {
  let clock = 0;
  const { impl, calls } = fakeFetch([
    { status: 200, body: { access_token: "a1", expires_in: 3600 } },
    { status: 200, body: { access_token: "a2", expires_in: 3600, refresh_token: "rotated" } },
    { status: 200, body: { access_token: "a3", expires_in: 3600 } },
  ]);
  const source = createTokenSource({
    readToken: () => ({ client_id: "id", client_secret: "s", refresh_token: "stored" }),
    fetchImpl: impl, now: () => clock,
  });
  assert.equal(await source(), "a1");
  assert.equal(await source(), "a1");
  assert.equal(calls.length, 1);
  clock = 3_500_000;
  assert.equal(await source(), "a2");
  clock = 7_100_000;
  assert.equal(await source(), "a3");
  assert.deepEqual(calls.map((c) => c.body.refresh_token), ["stored", "stored", "rotated"]);
});

test("concurrent callers share one refresh", async () => {
  const { impl, calls } = fakeFetch([{ status: 200, body: { access_token: "a1", expires_in: 3600 } }]);
  const source = createTokenSource({ readToken: () => ({ refresh_token: "r" }), fetchImpl: impl, now: () => 0 });
  assert.deepEqual(await Promise.all([source(), source(), source()]), ["a1", "a1", "a1"]);
  assert.equal(calls.length, 1);
});

test("upstreamUrl keeps a request inside v1internal after normalization", () => {
  const host = "cloudcode-pa.googleapis.com";
  assert.equal(upstreamUrl(host, "/v1internal:streamGenerateContent?alt=sse"),
    "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
  for (const path of [
    "/v1internal/../v1/projects/x", "/v1internal:a/../../v1/x", "/v1internal/%2e%2e/v1/x",
    "/v1internal/%2E%2E/v1/x", "/v1internal%2f..%2fv1", "/v1internal\\..\\v1\\x",
    "//evil.example/v1internal:x", "https://evil.example/v1internal:x", "v1internal:x", "/v1internalx",
    "/v1internal/%252e%252e/v1/x", "/v1internal%252f..%252fv1", "/v1internal:x?q=%25",
  ]) assert.equal(upstreamUrl(host, path), null, path);
  assert.equal(upstreamUrl("storage.googleapis.com", "/v1internal:x"), null);
});

const REAL_ACCESS = "REAL-ACCESS-TOKEN-must-not-leak";

function startTerminated(host, upstream, options = {}) {
  const calls = [];
  const logs = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return upstream(url, init);
  };
  const server = createTerminatedServer({
    accessToken: async () => REAL_ACCESS, fetchImpl, logger: (...parts) => logs.push(parts.join(" ")), ...options,
  });
  server.on("connection", (socket) => { socket.agyHost = host; });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, logs, port: server.address().port })));
}

const until = async (predicate, ms = 2000) => {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

function send(port, { method = "POST", path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("terminated server: traversal never reaches fetch", async () => {
  const { server, calls, port } = await startTerminated("cloudcode-pa.googleapis.com", () => new Response("x"));
  try {
    for (const path of ["/v1internal/../v1/projects/x", "/v1internal/%2e%2e/v1/x", "/v1internal\\..\\v1"]) {
      const r = await send(port, { path, headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}` } });
      assert.equal(r.status, 403, path);
    }
    assert.equal(calls.length, 0);
  } finally { server.close(); }
});

test("terminated server: forwards with the real token and leaks it nowhere", async () => {
  const { server, calls, port } = await startTerminated("cloudcode-pa.googleapis.com",
    () => new Response("data: ok\n\n", { status: 200, headers: { "content-type": "text/event-stream" } }));
  try {
    const r = await send(port, { path: "/v1internal:streamGenerateContent?alt=sse", body: "{}",
      headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}`, "proxy-authorization": "Basic x", "content-type": "application/json" } });
    assert.equal(r.status, 200);
    assert.equal(r.body, "data: ok\n\n");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    assert.equal(calls[0].init.headers.authorization, `Bearer ${REAL_ACCESS}`);
    assert.equal(calls[0].init.headers["proxy-authorization"], undefined);
    assert.equal(calls[0].init.redirect, "manual");
    assert.ok(!JSON.stringify(r).includes(REAL_ACCESS));
  } finally { server.close(); }
});

test("terminated server: a redirect goes back to agy, not followed", async () => {
  const { server, port } = await startTerminated("cloudcode-pa.googleapis.com",
    () => new Response(null, { status: 302, headers: { location: "/v1/projects/x" } }));
  try {
    const r = await send(port, { path: "/v1internal:x", body: "{}", headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}` } });
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, "/v1/projects/x");
  } finally { server.close(); }
});

test("terminated server: an oversized Content-Length gets 413 and never reaches fetch", async () => {
  const { server, calls, port } = await startTerminated("cloudcode-pa.googleapis.com", () => new Response("x"));
  try {
    const r = await send(port, { path: "/v1internal:x", body: Buffer.alloc(MAX_BODY_BYTES + 1),
      headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}` } });
    assert.equal(r.status, 413);
    assert.equal(calls.length, 0);
  } finally { server.close(); }
});

test("terminated server: an oversized chunked body gets 413 and never reaches fetch", async () => {
  const { server, calls, port } = await startTerminated("cloudcode-pa.googleapis.com", () => new Response("x"));
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1internal:x",
        headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}`, "transfer-encoding": "chunked" } },
      (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      const chunk = Buffer.alloc(1024 * 1024);
      for (let i = 0; i <= MAX_BODY_BYTES / chunk.length; i++) req.write(chunk);
    });
    assert.equal(status, 413);
    assert.equal(calls.length, 0);
  } finally { server.closeAllConnections(); server.close(); }
});

test("terminated server: a client disconnect aborts the upstream call, without an error log", async () => {
  let upstreamSignal;
  const { server, logs, port } = await startTerminated("cloudcode-pa.googleapis.com", (url, init) => {
    upstreamSignal = init.signal;
    // A stream that sends one event and then waits, as a model stream does.
    const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: 1\n\n")); } });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  try {
    await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1internal:streamGenerateContent",
        headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}` } }, (res) => {
        res.once("data", () => { req.destroy(); resolve(); });
      });
      req.on("error", () => {});
      req.end("{}");
      setTimeout(() => reject(new Error("no first event")), 2000);
    });
    await until(() => upstreamSignal?.aborted);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!logs.some((line) => line.includes("error:")), logs.join("\n"));
  } finally { server.close(); }
});

test("terminated server: a failure mid-stream resets the client and is logged", async () => {
  const { server, logs, port } = await startTerminated("cloudcode-pa.googleapis.com", () => {
    const body = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("data: 1\n\n")); },
      pull(c) { return new Promise((resolve) => setTimeout(() => { c.error(new Error("upstream broke")); resolve(); }, 20)); },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });
  try {
    const outcome = await new Promise((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1internal:streamGenerateContent",
        headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}` } }, (res) => {
        assert.equal(res.statusCode, 200);
        res.on("data", () => {});
        res.on("end", () => resolve("complete"));
        res.on("aborted", () => resolve("reset"));
        res.on("error", () => resolve("reset"));
      });
      req.on("error", () => resolve("reset"));
      req.end("{}");
    });
    assert.equal(outcome, "reset");
    await until(() => logs.some((line) => line.includes("error: upstream broke")));
  } finally { server.close(); }
});

test("headers: denied names never go upstream; an allowlist keeps only its names", () => {
  const incoming = {
    authorization: "Bearer x", "content-type": "application/json", "user-agent": "agy",
    "x-goog-api-key": "k", "x-http-method-override": "DELETE", "proxy-authorization": "Basic x", host: "h",
    "x-goog-user-project": "other-project",
  };
  const open = forwardHeaders(incoming, null);
  assert.deepEqual(open.headers, { "content-type": "application/json", "user-agent": "agy" });
  assert.deepEqual(open.dropped.sort(), ["x-goog-api-key", "x-goog-user-project", "x-http-method-override"]);
  const listed = forwardHeaders(incoming, parseHeaderList(" Content-Type ,"));
  assert.deepEqual(listed.headers, { "content-type": "application/json" });
  assert.equal(parseHeaderList(""), null);
  assert.equal(parseHeaderList(undefined), null);
});

test("terminated server: header names are logged once per set, never the values", async () => {
  const { server, logs, port } = await startTerminated("cloudcode-pa.googleapis.com", () => new Response("x"),
    { logHeaderNames: true });
  try {
    for (let i = 0; i < 2; i++) {
      await send(port, { path: "/v1internal:x", body: "{}",
        headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}`, "x-secret-ish": "VALUE-must-not-log" } });
    }
    const named = logs.filter((line) => line.includes("request header names:"));
    assert.equal(named.length, 1);
    assert.match(named[0], /authorization,.*x-secret-ish/);
    assert.ok(!logs.some((line) => line.includes("VALUE-must-not-log") || line.includes(DUMMY_ACCESS_TOKEN)));
  } finally { server.close(); }
});

test("terminated server: oauth2 answers the dummy refresh with the dummy token only", async () => {
  const { server, calls, port } = await startTerminated("oauth2.googleapis.com", () => new Response("x"));
  try {
    const ok = await send(port, { path: "/token", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `grant_type=refresh_token&refresh_token=${DUMMY_REFRESH_TOKEN}` });
    assert.equal(ok.status, 200);
    assert.equal(JSON.parse(ok.body).access_token, DUMMY_ACCESS_TOKEN);
    assert.ok(!ok.body.includes(REAL_ACCESS));
    const bad = await send(port, { path: "/token", body: "grant_type=refresh_token&refresh_token=other" });
    assert.equal(bad.status, 403);
    assert.equal(calls.length, 0);
  } finally { server.close(); }
});

test("broker: CONNECT is refused for ports other than 443", async () => {
  const broker = createBroker({ readToken: () => ({}), tlsOptions: {}, fetchImpl: async () => new Response("x"), callerSecret: CALLER_SECRET });
  await new Promise((resolve) => broker.listen(0, "127.0.0.1", resolve));
  try {
    const reply = await new Promise((resolve, reject) => {
      const s = net.connect(broker.address().port, "127.0.0.1", () => s.write(`CONNECT cloudcode-pa.googleapis.com:80 HTTP/1.1\r\nProxy-Authorization: ${AUTH}\r\nHost: x\r\n\r\n`));
      let data = "";
      s.on("data", (c) => { data += c; });
      s.on("end", () => resolve(data));
      s.on("error", reject);
    });
    assert.match(reply, /^HTTP\/1\.1 403/);
  } finally { await broker.shutdown(); }
});

test("terminated server: header-name logging stops after the cap, with one line that says so", async () => {
  const { server, logs, port } = await startTerminated("cloudcode-pa.googleapis.com", () => new Response("x"),
    { logHeaderNames: true });
  try {
    for (let i = 0; i < MAX_HEADER_SETS + 5; i++) {
      await send(port, { path: "/v1internal:x", body: "{}",
        headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}`, [`x-n${i}`]: "1" } });
    }
    const sets = logs.filter((line) => /request header names: \S*authorization/.test(line));
    assert.equal(sets.length, MAX_HEADER_SETS);
    assert.equal(logs.filter((line) => line.includes("no more are logged")).length, 1);
  } finally { server.close(); }
});

test("terminated server: bodies above the shared buffer budget get 503, and the budget comes back", async () => {
  const { server, calls, port } = await startTerminated("cloudcode-pa.googleapis.com", () => new Response("x"),
    { bufferBudget: 1024 });
  try {
    const headers = { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}` };
    const over = await send(port, { path: "/v1internal:x", body: Buffer.alloc(2048), headers });
    assert.equal(over.status, 503);
    assert.equal(calls.length, 0);
    assert.equal(server.bufferedBytes(), 0);
    for (let i = 0; i < 3; i++) {
      const ok = await send(port, { path: "/v1internal:x", body: Buffer.alloc(1000), headers });
      assert.equal(ok.status, 200);
    }
    assert.equal(server.bufferedBytes(), 0);
  } finally { server.close(); }
});

test("isNetworkError: network and upstream faults pass; programming errors do not", () => {
  const reset = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  const fetchFailed = new TypeError("fetch failed", { cause: reset });
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  for (const error of [reset, fetchFailed, abort, new Error("refresh failed: HTTP 400")]) {
    assert.ok(isNetworkError(error), error.message);
  }
  for (const error of [new TypeError("x is not a function"), new ReferenceError("y"), new RangeError("z"), undefined]) {
    assert.ok(!isNetworkError(error), String(error));
  }
});

test("token source: a missing or bad expires_in counts as one hour", async () => {
  for (const expires of [undefined, "soon", 0, -5]) {
    let clock = 0;
    const { impl, calls } = fakeFetch([
      { status: 200, body: { access_token: "a1", expires_in: expires } },
      { status: 200, body: { access_token: "a2", expires_in: 3600 } },
    ]);
    const source = createTokenSource({ readToken: () => ({ refresh_token: "r" }), fetchImpl: impl, now: () => clock });
    assert.equal(await source(), "a1");
    // Refreshes start 120 s before expiry: 3480 s after the first one.
    clock = 3_479_000;
    assert.equal(await source(), "a1", String(expires));
    clock = 3_481_000;
    assert.equal(await source(), "a2", String(expires));
    assert.equal(calls.length, 2);
  }
});

test("a failed refresh is reported without a token", async () => {
  const { impl } = fakeFetch([{ status: 400, body: { error: "invalid_grant" } }]);
  const source = createTokenSource({ readToken: () => ({ refresh_token: "r" }), fetchImpl: impl, now: () => 0 });
  await assert.rejects(source(), /refresh failed: HTTP 400 invalid_grant/);
});

// DIL-993: agy's child processes (an agent's git or curl) use the broker as
// their proxy. Only the three Google hosts stay in the broker; every other
// host goes through agent-egress, or gets 403 without it.

const EGRESS = { host: "127.0.0.1", port: 1 };

test("connectDecision: the Google hosts are terminated, every other host is chained", () => {
  for (const host of ["oauth2.googleapis.com", "cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"]) {
    assert.deepEqual(connectDecision(`${host}:443`, EGRESS), { action: "terminate", host });
    assert.deepEqual(connectDecision(`${host.toUpperCase()}:443`, EGRESS), { action: "terminate", host });
  }
  for (const host of ["github.com", "ssh.github.com", "example.com", "storage.googleapis.com", "oauth2.googleapis.com.evil.test"]) {
    assert.deepEqual(connectDecision(`${host}:443`, EGRESS), { action: "chain", host });
  }
  // A trailing dot is refused: the name is neither terminated nor chained.
  assert.equal(connectDecision("oauth2.googleapis.com.:443", EGRESS).action, "refuse");
});

test("connectDecision: without an egress proxy, other hosts are refused", () => {
  assert.equal(connectDecision("cloudcode-pa.googleapis.com:443", null).action, "terminate");
  const refused = connectDecision("github.com:443", null);
  assert.equal(refused.action, "refuse");
  assert.match(refused.reason, /github\.com is not one of agy's Google hosts/);
});

test("connectDecision: other ports and malformed authorities are refused", () => {
  for (const authority of [
    "github.com:80", "github.com:22", "cloudcode-pa.googleapis.com:80", "github.com", "github.com:", ":443", "",
    "[::1]:443", "user@github.com:443", "git hub.com:443", "github.com\r\nx: y:443", "-github.com:443",
    "github..com:443", "github.com:0443", "%67ithub.com:443", "github%2ecom:443", undefined,
  ]) {
    assert.equal(connectDecision(authority, EGRESS).action, "refuse", String(authority));
  }
});

test("parseEgressProxy: default, empty and invalid values", () => {
  assert.deepEqual(parseEgressProxy(undefined), { host: "agent-egress.paperclip-agents.svc.cluster.local", port: 3128 });
  assert.equal(DEFAULT_EGRESS_PROXY, "http://agent-egress.paperclip-agents.svc.cluster.local:3128");
  assert.equal(parseEgressProxy(""), null);
  assert.deepEqual(parseEgressProxy("http://10.0.0.1:3128/"), { host: "10.0.0.1", port: 3128 });
  for (const bad of ["agent-egress:3128", "https://agent-egress:3128", "http://agent-egress", "http://u:p@agent-egress:3128",
    "http://agent-egress:3128/x", "http://agent-egress:3128?a=b", "not a url"]) {
    assert.throws(() => parseEgressProxy(bad), /AGY_BROKER_EGRESS_PROXY/, bad);
  }
  // URL drops the default port; the message names the cause.
  for (const bad of ["http://agent-egress:80", "http://agent-egress:80/"]) {
    assert.throws(() => parseEgressProxy(bad), /explicit port other than 80/, bad);
  }
});

/** A stand-in for agent-egress: it allows the hosts in `allow` and echoes the tunnel. */
async function fakeEgress({ allow = [], reply } = {}) {
  const requests = [];
  const heads = [];
  const server = net.createServer((s) => {
    let head = "";
    const onData = (chunk) => {
      head += chunk.toString("latin1");
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      s.off("data", onData);
      const line = head.slice(0, head.indexOf("\r\n"));
      requests.push(line);
      heads.push(head.slice(0, end));
      if (reply) { s.end(reply); return; }
      const host = line.split(" ")[1];
      if (!allow.includes(host)) { s.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n"); return; }
      s.write("HTTP/1.1 200 OK\r\n\r\n");
      const rest = head.slice(end + 4);
      if (rest) s.write(`echo:${rest}`);
      s.on("data", (c) => s.write(`echo:${c}`));
    };
    s.on("data", onData);
    s.on("error", () => s.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, requests, heads, proxy: { host: "127.0.0.1", port: server.address().port } };
}

/** Sends a CONNECT to the broker; resolves with the reply head and a function for the tunnel. */
function connectThrough(port, authority, { payload, auth = AUTH } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT ${authority} HTTP/1.1\r\n${auth === null ? "" : `Proxy-Authorization: ${auth}\r\n`}Host: ${authority}\r\n\r\n`));
    let data = "";
    let sent = false;
    s.on("data", (c) => {
      data += c;
      if (data.includes("\r\n\r\n") && payload && !sent && data.startsWith("HTTP/1.1 200")) { sent = true; s.write(payload); }
      if (payload && data.includes(`echo:${payload}`)) { s.destroy(); resolve(data); }
    });
    s.on("end", () => resolve(data));
    s.on("close", () => resolve(data));
    s.on("error", reject);
  });
}

async function startBroker(options) {
  const lines = [];
  const broker = createBroker({ readToken: () => ({}), tlsOptions: {}, fetchImpl: async () => new Response("x"),
    logger: (...parts) => lines.push(parts.join(" ")), callerSecret: CALLER_SECRET, ...options });
  await new Promise((resolve) => broker.listen(0, "127.0.0.1", resolve));
  return { broker, lines, port: broker.address().port };
}

test("broker: another host on 443 is chained through the egress proxy", async () => {
  const egress = await fakeEgress({ allow: ["github.com:443"] });
  const { broker, lines, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    const data = await connectThrough(port, "github.com:443", { payload: "ping" });
    assert.match(data, /^HTTP\/1\.1 200 Connection Established\r\n\r\n/);
    assert.ok(data.includes("echo:ping"));
    assert.deepEqual(egress.requests, ["CONNECT github.com:443 HTTP/1.1"]);
    assert.ok(lines.some((l) => l === "CONNECT github.com chain"));
  } finally { await broker.shutdown(); egress.server.close(); }
});

test("broker: a host that agent-egress refuses gets 403 with a reason", async () => {
  const egress = await fakeEgress({ allow: [] });
  const { broker, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    const data = await connectThrough(port, "exfil.example:443");
    assert.match(data, /^HTTP\/1\.1 403 Forbidden/);
    assert.match(data, /agent-egress refused the host for exfil\.example:443/);
    assert.deepEqual(egress.requests, ["CONNECT exfil.example:443 HTTP/1.1"]);
  } finally { await broker.shutdown(); egress.server.close(); }
});

test("broker: the Google hosts never go to the egress proxy", async () => {
  const egress = await fakeEgress({ allow: ["oauth2.googleapis.com:443"] });
  const { broker, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT oauth2.googleapis.com:443 HTTP/1.1\r\nProxy-Authorization: ${AUTH}\r\nHost: x\r\n\r\n`));
    const data = await new Promise((resolve, reject) => {
      let d = "";
      s.on("data", (c) => { d += c; if (d.includes("\r\n\r\n")) { s.destroy(); resolve(d); } });
      s.on("error", reject);
    });
    assert.match(data, /^HTTP\/1\.1 200 Connection Established/);
    assert.deepEqual(egress.requests, []);
  } finally { await broker.shutdown(); egress.server.close(); }
});

test("broker: without an egress proxy, another host gets 403 and no connection", async () => {
  const { broker, lines, port } = await startBroker({ egressProxy: null });
  try {
    const data = await connectThrough(port, "github.com:443");
    assert.match(data, /^HTTP\/1\.1 403 Forbidden/);
    assert.match(data, /github\.com is not one of agy's Google hosts/);
    assert.ok(lines.some((l) => l.startsWith("CONNECT github.com refuse")));
  } finally { await broker.shutdown(); }
});

test("broker: an unreachable egress proxy gives 502, a silent one 504", async () => {
  const closed = net.createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const deadPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const silent = net.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const a = await startBroker({ egressProxy: { host: "127.0.0.1", port: deadPort } });
  const b = await startBroker({ egressProxy: { host: "127.0.0.1", port: silent.address().port }, egressHandshakeMs: 200 });
  try {
    assert.match(await connectThrough(a.port, "github.com:443"), /^HTTP\/1\.1 502 Bad Gateway[\s\S]*not reachable/);
    assert.match(await connectThrough(b.port, "github.com:443"), /^HTTP\/1\.1 504 Gateway Timeout[\s\S]*did not answer/);
  } finally {
    await a.broker.shutdown(); await b.broker.shutdown();
    silent.close();
  }
});

test("broker: an egress reply other than 200 or 403 gives 502", async () => {
  const egress = await fakeEgress({ reply: "HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n" });
  const { broker, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    assert.match(await connectThrough(port, "github.com:443"), /^HTTP\/1\.1 502 Bad Gateway[\s\S]*answered 503/);
  } finally { await broker.shutdown(); egress.server.close(); }
});

test("broker: a plain HTTP proxy request gets 403", async () => {
  const { broker, port } = await startBroker({ egressProxy: EGRESS });
  try {
    const reply = await new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`GET http://example.com/ HTTP/1.1\r\nProxy-Authorization: ${AUTH}\r\nHost: example.com\r\nConnection: close\r\n\r\n`));
      let d = "";
      s.on("data", (c) => { d += c; });
      s.on("end", () => resolve(d));
      s.on("error", reject);
    });
    assert.match(reply, /^HTTP\/1\.1 403/);
    assert.match(reply, /use CONNECT/);
  } finally { await broker.shutdown(); }
});

test("connectDecision: IPv4 literals are refused in every form", () => {
  for (const host of ["1.2.3.4", "127.1", "2130706433", "0177.0.0.1", "0x7f000001", "0x7f.1", "0X7F000001",
    "10.0.0.1", "github.com.1", "a.0x"]) {
    const decision = connectDecision(`${host}:443`, EGRESS);
    assert.equal(decision.action, "refuse", host);
  }
  assert.match(connectDecision("1.2.3.4:443", EGRESS).reason, /IP address/);
  // Digits elsewhere in a name are fine.
  for (const host of ["1password.com", "123.example.com", "0x0.st", "s3.amazonaws.com"]) {
    assert.equal(connectDecision(`${host}:443`, EGRESS).action, "chain", host);
  }
});

test("egressProxyFromEnv: unset is the default, empty or invalid means refusal, with a log line", () => {
  const lines = [];
  const logger = (...p) => lines.push(p.join(" "));
  assert.deepEqual(egressProxyFromEnv({}, logger), { host: "agent-egress.paperclip-agents.svc.cluster.local", port: 3128 });
  assert.equal(egressProxyFromEnv({ AGY_BROKER_EGRESS_PROXY: "" }, logger), null);
  assert.equal(egressProxyFromEnv({ AGY_BROKER_EGRESS_PROXY: "https://agent-egress:3128" }, logger), null);
  assert.equal(egressProxyFromEnv({ AGY_BROKER_EGRESS_PROXY: "http://agent-egress:80" }, logger), null);
  assert.deepEqual(lines, [
    "other hosts go through agent-egress.paperclip-agents.svc.cluster.local:3128",
    "other hosts get 403",
    "AGY_BROKER_EGRESS_PROXY must be http://host:port; other hosts get 403",
    "AGY_BROKER_EGRESS_PROXY needs an explicit port other than 80 (agent-egress listens on 3128); other hosts get 403",
  ]);
});

/** A stand-in proxy that runs `onConnect(socket)` once the CONNECT head is in. */
async function scriptedEgress(onConnect) {
  const sockets = [];
  const server = net.createServer((s) => {
    sockets.push(s);
    s.on("error", () => s.destroy());
    let head = "";
    const onData = (c) => {
      head += c;
      if (!head.includes("\r\n\r\n")) return;
      s.off("data", onData);
      onConnect(s);
    };
    s.on("data", onData);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => { for (const s of sockets) s.destroy(); server.close(); };
  return { proxy: { host: "127.0.0.1", port: server.address().port }, close };
}

test("broker: a proxy reply over 16 KiB without an end gives 502", async () => {
  const egress = await scriptedEgress((s) => s.write(`HTTP/1.1 200 OK\r\nx: ${"a".repeat(17 * 1024)}`));
  const { broker, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    assert.match(await connectThrough(port, "github.com:443"), /^HTTP\/1\.1 502 Bad Gateway[\s\S]*too long/);
  } finally { await broker.shutdown(); egress.close(); }
});

test("broker: a proxy that closes before it answers gives 502", async () => {
  const egress = await scriptedEgress((s) => s.end());
  const { broker, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    assert.match(await connectThrough(port, "github.com:443"), /^HTTP\/1\.1 502 Bad Gateway[\s\S]*closed the connection/);
  } finally { await broker.shutdown(); egress.close(); }
});

test("broker: the handshake has one deadline, also for a proxy that trickles bytes", async () => {
  let timer;
  const egress = await scriptedEgress((s) => {
    s.write("HTTP/1.1 200 OK\r\n");
    timer = setInterval(() => { if (!s.destroyed) s.write("x"); }, 20);
  });
  const { broker, port } = await startBroker({ egressProxy: egress.proxy, egressHandshakeMs: 300 });
  try {
    const started = Date.now();
    assert.match(await connectThrough(port, "github.com:443"), /^HTTP\/1\.1 504 Gateway Timeout[\s\S]*in time/);
    assert.ok(Date.now() - started < 2000);
  } finally { clearInterval(timer); await broker.shutdown(); egress.close(); }
});

test("broker: bytes after the CONNECT head reach the upstream", async () => {
  const egress = await fakeEgress({ allow: ["github.com:443"] });
  const { broker, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    const data = await new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT github.com:443 HTTP/1.1\r\nProxy-Authorization: ${AUTH}\r\nHost: github.com:443\r\n\r\nEARLY`));
      let d = "";
      s.on("data", (c) => { d += c; if (d.includes("echo:EARLY")) { s.destroy(); resolve(d); } });
      s.on("close", () => resolve(d));
      s.on("error", reject);
    });
    assert.match(data, /^HTTP\/1\.1 200 Connection Established\r\n\r\n/);
    assert.ok(data.includes("echo:EARLY"));
  } finally { await broker.shutdown(); egress.server.close(); }
});

test("broker: a large download followed by a clean close arrives whole", async () => {
  const size = 4 * 1024 * 1024;
  const payload = Buffer.alloc(size, 0x61);
  const egress = await scriptedEgress((s) => {
    s.write("HTTP/1.1 200 OK\r\n\r\n");
    s.end(payload);
  });
  const { broker, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    const received = await new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`CONNECT github.com:443 HTTP/1.1\r\nProxy-Authorization: ${AUTH}\r\nHost: github.com:443\r\n\r\n`));
      const chunks = [];
      // A slow reader: the broker's side then holds bytes when the proxy
      // closes, and a destroy at that point would drop them.
      s.on("data", (c) => {
        chunks.push(c);
        s.pause(); setTimeout(() => s.resume(), 2);
      });
      s.on("end", () => resolve(Buffer.concat(chunks)));
      s.on("close", () => resolve(Buffer.concat(chunks)));
      s.on("error", reject);
    });
    const head = "HTTP/1.1 200 Connection Established\r\n\r\n";
    assert.equal(received.subarray(0, head.length).toString("latin1"), head);
    assert.equal(received.length - head.length, size);
    assert.ok(received.subarray(head.length).equals(payload));
  } finally { await broker.shutdown(); egress.close(); }
});

// Caller authentication (DIL-989).

test("createCallerCheck: only Basic agy:<secret> passes; the scheme is case insensitive", () => {
  const check = createCallerCheck(CALLER_SECRET);
  assert.equal(check(AUTH), true);
  // agy's Python clients send "basic"; its other clients send "Basic".
  assert.equal(check(AUTH.replace("Basic", "basic")), true);
  assert.equal(check(AUTH.replace("Basic", "BASIC")), true);
  for (const header of [
    undefined, "", "Basic", "Basic ", `Bearer ${CALLER_SECRET}`,
    basic(`${CALLER_USER}:${CALLER_SECRET.slice(1)}`), basic(`${CALLER_USER}:${CALLER_SECRET}x`),
    basic(`other:${CALLER_SECRET}`), basic(CALLER_SECRET), basic(`${CALLER_USER}:`),
    `${AUTH} extra`, `${AUTH},${AUTH}`, ["a", "b"],
  ]) assert.equal(check(header), false, String(header));
});

test("createCallerCheck: without a usable secret, every header fails", () => {
  for (const secret of [null, undefined, "", "short", 42]) {
    const check = createCallerCheck(secret);
    assert.equal(check(AUTH), false);
    assert.equal(check(basic(`${CALLER_USER}:${secret}`)), false);
  }
});

test("callerSecretFromFile: first line, trimmed; missing or short means null, with a log line and no value", () => {
  const lines = [];
  const logger = (...parts) => lines.push(parts.join(" "));
  assert.equal(callerSecretFromFile("/s", { read: () => `${CALLER_SECRET}\n`, logger }), CALLER_SECRET);
  assert.equal(callerSecretFromFile("/s", { read: () => `  ${CALLER_SECRET}  \nsecond\n`, logger }), CALLER_SECRET);
  assert.deepEqual(lines, []);
  const missing = () => { throw Object.assign(new Error("nope"), { code: "ENOENT" }); };
  assert.equal(callerSecretFromFile("/s", { read: missing, logger }), null);
  assert.equal(callerSecretFromFile("/s", { read: () => "abc123\n", logger }), null);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /not readable \(ENOENT\); every caller gets 407/);
  assert.match(lines[1], /shorter than 32 characters/);
  assert.ok(!lines.some((l) => l.includes("abc123")));
});

/** Sends one raw request to the broker and resolves with the whole reply. */
function rawRequest(port, text) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, "127.0.0.1", () => s.write(text));
    let d = "";
    s.on("data", (c) => { d += c; });
    s.on("end", () => resolve(d));
    s.on("close", () => resolve(d));
    s.on("error", reject);
  });
}

test("broker: a CONNECT without a valid caller credential gets 407 and goes nowhere", async () => {
  const egress = await fakeEgress({ allow: ["github.com:443"] });
  const { broker, lines, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    for (const [authority, auth] of [
      ["github.com:443", null], ["github.com:443", basic(`${CALLER_USER}:wrong`)],
      ["cloudcode-pa.googleapis.com:443", null], ["oauth2.googleapis.com:443", basic("x:y")],
    ]) {
      const data = await connectThrough(port, authority, { auth, payload: "ping" });
      assert.match(data, /^HTTP\/1\.1 407 Proxy Authentication Required\r\n/);
      assert.match(data, /\r\nproxy-authenticate: Basic realm="agy-broker"\r\n/);
      assert.ok(!data.includes("echo:ping"));
    }
    assert.deepEqual(egress.requests, []);
    assert.equal(lines.filter((l) => l.endsWith("refuse no valid caller credential")).length, 4);
    assert.ok(lines.some((l) => l === "CONNECT cloudcode-pa.googleapis.com refuse no valid caller credential"));
  } finally { await broker.shutdown(); egress.server.close(); }
});

test("broker: without a caller secret, a CONNECT with any credential gets 407", async () => {
  const { broker, port } = await startBroker({ callerSecret: null });
  try {
    assert.match(await connectThrough(port, "github.com:443"), /^HTTP\/1\.1 407 /);
  } finally { await broker.shutdown(); }
});

test("broker: /healthz is open; /dummy-credentials and other paths need the caller credential", async () => {
  const real = { client_id: "cid", client_secret: "public", refresh_token: "REAL-REFRESH", scopes: ["s"] };
  const { broker, lines, port } = await startBroker({ readToken: () => real });
  try {
    const get = (path, auth) => rawRequest(port,
      `GET ${path} HTTP/1.1\r\nHost: x\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}Connection: close\r\n\r\n`);
    assert.match(await get("/healthz"), /^HTTP\/1\.1 200 [\s\S]*ok\n/);
    for (const auth of [undefined, basic(`${CALLER_USER}:wrong`)]) {
      const reply = await get("/dummy-credentials", auth);
      assert.match(reply, /^HTTP\/1\.1 407 /);
      assert.match(reply, /proxy-authenticate: Basic realm="agy-broker"/i);
      assert.ok(!reply.includes("cid"));
    }
    // A Basic Authorization header, as curl sends for URL user info, is not enough.
    assert.match(await rawRequest(port, `GET /dummy-credentials HTTP/1.1\r\nHost: x\r\nAuthorization: ${AUTH}\r\nConnection: close\r\n\r\n`), /^HTTP\/1\.1 407 /);
    const ok = await get("/dummy-credentials", AUTH);
    assert.match(ok, /^HTTP\/1\.1 200 /);
    assert.ok(ok.includes('"refresh_token":"agy-broker-dummy-refresh-token"'));
    assert.ok(!ok.includes("REAL-REFRESH"));
    assert.match(await get("/other"), /^HTTP\/1\.1 407 /);
    assert.match(await get("/other", AUTH), /^HTTP\/1\.1 404 /);
    assert.match(await rawRequest(port, "GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 407 /);
    assert.ok(lines.some((l) => l === "request refused: no valid caller credential: GET /dummy-credentials"));
    assert.ok(lines.some((l) => l === "request refused: no valid caller credential: GET -"));
  } finally { await broker.shutdown(); }
});

test("broker: the caller secret and header never reach the log", async () => {
  const egress = await fakeEgress({ allow: ["github.com:443"] });
  const { broker, lines, port } = await startBroker({ egressProxy: egress.proxy });
  try {
    await connectThrough(port, "github.com:443", { payload: "ping" });
    await connectThrough(port, "github.com:443", { auth: basic(`${CALLER_USER}:${CALLER_SECRET.slice(2)}`) });
    await rawRequest(port, `GET /dummy-credentials HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${AUTH}x\r\nConnection: close\r\n\r\n`);
    const text = lines.join("\n");
    for (const needle of [CALLER_SECRET, CALLER_SECRET.slice(2), AUTH.split(" ")[1], "Basic", "basic"]) {
      assert.ok(!text.includes(needle), needle);
    }
    // The chained CONNECT carries no credential to agent-egress.
    assert.deepEqual(egress.requests, ["CONNECT github.com:443 HTTP/1.1"]);
    assert.ok(!egress.heads.some((h) => /proxy-authorization/i.test(h)));
  } finally { await broker.shutdown(); egress.server.close(); }
});

// Upstream 429s (DIL-1174). The body is the shape of a Code Assist quota
// error: google.rpc.Status with ErrorInfo and RetryInfo details.
const QUOTA_BODY = JSON.stringify({ error: {
  code: 429, message: "You have exhausted your capacity on this model.", status: "RESOURCE_EXHAUSTED",
  details: [
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", domain: "cloudcode-pa.googleapis.com",
      metadata: { quotaResetDelay: "4h30m5.5s", quotaResetTimeStamp: "2027-01-01T00:00:00Z", model: "gemini-4-neon-high" } },
    { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "16205.5s" },
  ],
} });

test("durationSeconds: Go and protobuf durations; other text is null", () => {
  assert.equal(durationSeconds("4h30m5.5s"), 16205.5);
  assert.equal(durationSeconds("30s"), 30);
  assert.equal(durationSeconds("250ms"), 0.25);
  for (const text of ["", "4 hours", "-3s", "1d", undefined, 30]) assert.equal(durationSeconds(text), null, String(text));
});

test("parseQuotaError: reason and reset time, in the order ErrorInfo, RetryInfo, retry-after", () => {
  const now = Date.parse("2026-12-30T10:00:00Z");
  assert.deepEqual(parseQuotaError(QUOTA_BODY, undefined, now),
    { reason: "QUOTA_EXHAUSTED", retryAfterSeconds: 16206, resetAt: "2026-12-30T14:30:06.000Z" });
  const stampOnly = QUOTA_BODY.replace('"quotaResetDelay":"4h30m5.5s",', "");
  assert.equal(parseQuotaError(stampOnly, undefined, now).resetAt, "2027-01-01T00:00:00.000Z");
  const retryOnly = JSON.stringify([{ error: { code: 429, status: "RESOURCE_EXHAUSTED",
    details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "30s" }] } }]);
  assert.deepEqual(parseQuotaError(retryOnly, "999", now),
    { reason: "RESOURCE_EXHAUSTED", retryAfterSeconds: 30, resetAt: "2026-12-30T10:00:30.000Z" });
  assert.deepEqual(parseQuotaError("not json", "120", now),
    { reason: "unknown", retryAfterSeconds: 120, resetAt: "2026-12-30T10:02:00.000Z" });
  assert.deepEqual(parseQuotaError("", undefined, now), { reason: "unknown", retryAfterSeconds: null, resetAt: null });
  // A reason that is not an upper-case code is not a label value.
  const odd = JSON.stringify({ error: { status: "bad value\n", details: [] } });
  assert.equal(parseQuotaError(odd, undefined, now).reason, "unknown");
});

test("requestModel: the top-level model when it is a safe label value", () => {
  assert.equal(requestModel(Buffer.from(JSON.stringify({ model: "gemini-4-neon-high", request: {} }))), "gemini-4-neon-high");
  assert.equal(requestModel(Buffer.from(JSON.stringify({ model: "a b\"c" }))), "unknown");
  assert.equal(requestModel(Buffer.from("{")), "unknown");
  assert.equal(requestModel(Buffer.alloc(0)), "unknown");
});

test("quota counter: metrics and one event line per 429; label values are capped", () => {
  const logs = [];
  let time = Date.parse("2026-12-30T10:00:00Z");
  const quota = createQuotaCounter({ logger: (...parts) => logs.push(parts), now: () => time });
  quota.record({ host: "h", path: "/v1internal:x", model: "m1", reason: "QUOTA_EXHAUSTED", retryAfterSeconds: 60,
    resetAt: "2026-12-30T10:01:00.000Z" });
  time += 1000;
  quota.record({ host: "h", path: "/v1internal:x", model: "m1", reason: "QUOTA_EXHAUSTED", retryAfterSeconds: null, resetAt: null });
  const text = quota.metrics();
  assert.match(text, /^agy_broker_upstream_429_total\{model="m1",reason="QUOTA_EXHAUSTED"\} 2$/m);
  assert.match(text, /^agy_broker_upstream_429_last_timestamp_seconds\{model="m1"\} 1798624801$/m);
  assert.match(text, /^agy_broker_quota_reset_timestamp_seconds\{model="m1"\} 1798624860$/m);
  assert.match(text, /^# TYPE agy_broker_upstream_429_total counter$/m);
  assert.equal(logs.length, 2);
  assert.equal(logs[0][0], "event");
  assert.deepEqual(JSON.parse(logs[0][1]), { event: "upstream_429", time: "2026-12-30T10:00:00.000Z", host: "h",
    path: "/v1internal:x", model: "m1", reason: "QUOTA_EXHAUSTED", retryAfterSeconds: 60, resetAt: "2026-12-30T10:01:00.000Z" });
  for (let i = 0; i < MAX_MODEL_LABELS + 5; i += 1) {
    quota.record({ host: "h", path: "/p", model: `x${i}`, reason: "R", retryAfterSeconds: null, resetAt: null });
  }
  const models = new Set([...quota.metrics().matchAll(/^agy_broker_upstream_429_total\{model="([^"]+)"/gm)].map((m) => m[1]));
  assert.equal(models.size, MAX_MODEL_LABELS + 1);
  assert.ok(models.has("other"));
});

test("terminated server: a 429 goes to agy whole, and is counted with its model and reset time", async () => {
  const logs = [];
  const quota = createQuotaCounter({ logger: (...parts) => logs.push(parts) });
  const { server, port } = await startTerminated("daily-cloudcode-pa.googleapis.com",
    () => new Response(QUOTA_BODY, { status: 429, headers: { "content-type": "application/json" } }), { quota });
  try {
    const r = await send(port, { path: "/v1internal:streamGenerateContent?alt=sse",
      body: JSON.stringify({ model: "gemini-4-neon-high", request: { contents: [] } }),
      headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}`, "content-type": "application/json" } });
    assert.equal(r.status, 429);
    assert.equal(r.body, QUOTA_BODY);
    await until(() => logs.length === 1);
    const event = JSON.parse(logs[0][1]);
    assert.equal(event.path, "/v1internal:streamGenerateContent");
    assert.equal(event.host, "daily-cloudcode-pa.googleapis.com");
    assert.equal(event.model, "gemini-4-neon-high");
    assert.equal(event.reason, "QUOTA_EXHAUSTED");
    assert.equal(event.retryAfterSeconds, 16206);
    assert.match(quota.metrics(), /agy_broker_upstream_429_total\{model="gemini-4-neon-high",reason="QUOTA_EXHAUSTED"\} 1/);
    assert.ok(!JSON.stringify(logs).includes(REAL_ACCESS));
  } finally { server.close(); }
});

test("terminated server: other statuses are not counted; an error status is logged", async () => {
  const logs = [];
  const quota = createQuotaCounter({ logger: (...parts) => logs.push(parts) });
  for (const status of [200, 500]) {
    const { server, port, logs: serverLogs } = await startTerminated("cloudcode-pa.googleapis.com",
      () => new Response("x", { status }), { quota });
    try {
      const r = await send(port, { path: "/v1internal:generateContent", body: "{}", headers: { authorization: `Bearer ${DUMMY_ACCESS_TOKEN}` } });
      assert.equal(r.status, status);
      assert.equal(serverLogs.some((line) => line.endsWith("upstream 500")), status === 500);
    } finally { server.close(); }
  }
  assert.equal(logs.length, 0);
  assert.doesNotMatch(quota.metrics(), /^agy_broker_upstream_429_total\{/m);
});

test("metrics server: GET /metrics only, with no caller credential", async () => {
  const quota = createQuotaCounter({ logger: () => {} });
  quota.record({ host: "h", path: "/p", model: "m", reason: "R", retryAfterSeconds: null, resetAt: null });
  const server = createMetricsServer(quota);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const ok = await send(port, { method: "GET", path: "/metrics" });
    assert.equal(ok.status, 200);
    assert.match(ok.headers["content-type"], /^text\/plain/);
    assert.match(ok.body, /agy_broker_upstream_429_total\{model="m",reason="R"\} 1/);
    assert.equal((await send(port, { method: "GET", path: "/dummy-credentials" })).status, 404);
    assert.equal((await send(port, { method: "POST", path: "/metrics" })).status, 404);
  } finally { server.close(); }
});
