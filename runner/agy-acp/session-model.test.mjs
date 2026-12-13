import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionModel, SET_MODEL_ID_PREFIX } from "./session-model.mjs";

const MODEL = "claude-opus-5-5-medium";
const j = (value) => JSON.stringify(value);
const answer = (id, result) => j({ jsonrpc: "2.0", id, result });
const offered = (ids, current = ids[0]) => ({
  currentModelId: current,
  availableModels: ids.map((modelId) => ({ modelId, name: modelId })),
});

// A session model whose output and timers the test controls.
function harness(options = {}) {
  const client = [];
  const server = [];
  const logs = [];
  const timers = [];
  const m = createSessionModel(MODEL, {
    toClient: (line) => client.push(line),
    toServer: (line) => server.push(line),
    log: (line) => logs.push(line),
    setTimer: (fn, ms) => { timers.push({ fn, ms, live: true }); return timers.length - 1; },
    clearTimer: (i) => { if (timers[i]) timers[i].live = false; },
    ...options,
  });
  const take = (list) => list.splice(0);
  const fire = () => timers.filter((t) => t.live).forEach((t) => { t.live = false; t.fn(); });
  return { m, client, server, logs, timers, take, fire };
}
const lastSet = (server) => JSON.parse(server.at(-1));
const open = (m, id, method = "session/new", params = {}) =>
  m.fromClient(j({ jsonrpc: "2.0", id, method, params }));

test("sets the model after session/new and then lets the answer through", () => {
  const h = harness();
  open(h.m, 1, "session/new", { cwd: "/w" });
  h.m.fromServer(answer(1, { sessionId: "s1", models: offered(["gemini-4-neon-high", MODEL]) }));
  assert.deepEqual(h.client, []);
  const request = lastSet(h.server);
  assert.equal(request.method, "session/set_model");
  assert.deepEqual(request.params, { sessionId: "s1", modelId: MODEL });
  assert.ok(request.id.startsWith(SET_MODEL_ID_PREFIX));
  assert.equal(h.timers[0].ms, 30_000);
  // A notification that comes while the answer waits is held, in order.
  const note = j({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } });
  h.m.fromServer(note);
  assert.deepEqual(h.client, []);
  h.m.fromServer(j({ jsonrpc: "2.0", id: request.id, result: {} }));
  assert.equal(h.client.length, 2);
  const forwarded = JSON.parse(h.client[0]);
  assert.equal(forwarded.id, 1);
  assert.equal(forwarded.result.models.currentModelId, MODEL);
  assert.equal(h.client[1], note);
  assert.equal(h.timers[0].live, false);
  assert.ok(h.logs.some((line) => line.includes("gemini-4-neon-high")));
});

test("uses the session id from the params of session/load", () => {
  const h = harness();
  open(h.m, 7, "session/load", { sessionId: "old" });
  h.m.fromServer(answer(7, {}));
  assert.equal(lastSet(h.server).params.sessionId, "old");
  assert.ok(h.logs.some((line) => line.includes("offers no model list")));
});

test("fails the session request when the CLI does not offer the model", () => {
  const h = harness();
  open(h.m, 2);
  h.m.fromServer(answer(2, { sessionId: "s2", models: offered(["gemini-4-neon-high"]) }));
  assert.deepEqual(h.server, []);
  const error = JSON.parse(h.client[0]);
  assert.equal(error.id, 2);
  assert.match(error.error.message, /does not offer model claude-opus-5-5-medium/);
});

test("fails the session request when the CLI refuses set_model", () => {
  const h = harness();
  open(h.m, 3);
  h.m.fromServer(answer(3, { sessionId: "s3" }));
  const setId = lastSet(h.server).id;
  h.m.fromServer(j({ jsonrpc: "2.0", id: setId, error: { code: -32602, message: "unknown model" } }));
  const error = JSON.parse(h.client[0]);
  assert.equal(error.id, 3);
  assert.match(error.error.message, /refused model .*unknown model/);
});

test("passes other lines and error answers through unchanged", () => {
  const h = harness();
  const other = answer(9, { stopReason: "end_turn" });
  h.m.fromServer(other);
  open(h.m, 4);
  const failed = j({ jsonrpc: "2.0", id: 4, error: { code: -32000, message: "auth" } });
  h.m.fromServer(failed);
  h.m.fromServer("not json");
  assert.deepEqual(h.client, [other, failed, "not json"]);
  assert.deepEqual(h.server, []);
});

test("a client answer with a numeric id is not taken for a set_model answer", () => {
  const h = harness();
  open(h.m, 5);
  h.m.fromServer(answer(5, { sessionId: "s5" }));
  const setId = lastSet(h.server).id;
  assert.equal(typeof setId, "string");
  const numeric = answer(1, {});
  h.m.fromServer(numeric);
  assert.deepEqual(h.client, []);
  h.m.fromServer(j({ jsonrpc: "2.0", id: setId, result: {} }));
  assert.deepEqual(h.client.slice(1), [numeric]);
});

test("two session answers back to back both get the model", () => {
  const h = harness();
  open(h.m, 10);
  open(h.m, 11);
  h.m.fromServer(answer(10, { sessionId: "a" }));
  h.m.fromServer(answer(11, { sessionId: "b" }));
  assert.equal(h.server.length, 1);
  assert.equal(lastSet(h.server).params.sessionId, "a");
  h.m.fromServer(j({ jsonrpc: "2.0", id: lastSet(h.server).id, result: {} }));
  // The first answer goes out; the second waits for its own set_model.
  assert.deepEqual(h.client.map((line) => JSON.parse(line).id), [10]);
  assert.equal(h.server.length, 2);
  assert.equal(lastSet(h.server).params.sessionId, "b");
  h.m.fromServer(j({ jsonrpc: "2.0", id: lastSet(h.server).id, result: {} }));
  assert.deepEqual(h.client.map((line) => JSON.parse(line).id), [10, 11]);
});

test("a set_model with no answer fails its session after the timeout", () => {
  const h = harness();
  open(h.m, 12);
  h.m.fromServer(answer(12, { sessionId: "s12" }));
  const setId = lastSet(h.server).id;
  const permission = j({ jsonrpc: "2.0", id: 0, method: "session/request_permission", params: {} });
  h.m.fromServer(permission);
  h.fire();
  const error = JSON.parse(h.client[0]);
  assert.equal(error.id, 12);
  assert.match(error.error.message, /did not answer set_model/);
  assert.equal(h.client[1], permission);
  // A late answer is dropped.
  h.m.fromServer(j({ jsonrpc: "2.0", id: setId, result: {} }));
  assert.equal(h.client.length, 2);
  assert.ok(h.logs.some((line) => line.includes("late set_model answer")));
});

test("a held server request does not block the set_model answer", () => {
  const h = harness();
  open(h.m, 13);
  h.m.fromServer(answer(13, { sessionId: "s13" }));
  const setId = lastSet(h.server).id;
  const permission = j({ jsonrpc: "2.0", id: 0, method: "session/request_permission", params: {} });
  h.m.fromServer(permission);
  h.m.fromServer(j({ jsonrpc: "2.0", id: setId, result: {} }));
  assert.equal(JSON.parse(h.client[0]).id, 13);
  assert.equal(h.client[1], permission);
});

test("the filter process sets the model through a real pipe", async () => {
  const { spawn } = await import("node:child_process");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "session-model-"));
  const stub = join(dir, "stub.mjs");
  // A stub server: it answers session/new with s1, and set_model with {}.
  writeFileSync(stub, `
    import readline from "node:readline";
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.method === "session/new") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1",
          models: { currentModelId: "gemini", availableModels: [{ modelId: "gemini" }, { modelId: "${MODEL}" }] } } }) + "\\n");
      } else if (m.method === "session/set_model") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");
      }
    });
    rl.on("close", () => process.exit(0));
  `);
  const filter = new URL("./mcp-filter.mjs", import.meta.url).pathname;
  const proc = spawn(process.execPath, [filter, process.execPath, stub], {
    env: { ...process.env, AGY_SESSION_MODEL: MODEL, AGY_ACP_ALLOW_SUBAGENTS: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  // Close the input only after the answer, as a client does.
  proc.stdout.on("data", (d) => { out += d; if (out.includes("\n")) proc.stdin.end(); });
  proc.stdin.write(`${j({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [] } })}\n`);
  const code = await new Promise((resolve) => proc.on("close", resolve));
  assert.equal(code, 0);
  const lines = out.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].id, 1);
  assert.equal(lines[0].result.models.currentModelId, MODEL);
});
