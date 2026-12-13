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

test("sets the model after session/new and then lets the answer through", () => {
  const logs = [];
  const m = createSessionModel(MODEL, (line) => logs.push(line));
  m.fromClient(j({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w" } }));
  const first = m.fromServer(answer(1, { sessionId: "s1", models: offered(["gemini-4-neon-high", MODEL]) }));
  assert.deepEqual(first.toClient, []);
  assert.equal(first.toServer.length, 1);
  const request = JSON.parse(first.toServer[0]);
  assert.equal(request.method, "session/set_model");
  assert.deepEqual(request.params, { sessionId: "s1", modelId: MODEL });
  assert.ok(request.id.startsWith(SET_MODEL_ID_PREFIX));
  // A notification that comes while the answer waits is held, in order.
  const note = j({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1" } });
  assert.deepEqual(m.fromServer(note), { toClient: [], toServer: [] });
  const done = m.fromServer(j({ jsonrpc: "2.0", id: request.id, result: {} }));
  assert.equal(done.toClient.length, 2);
  const forwarded = JSON.parse(done.toClient[0]);
  assert.equal(forwarded.id, 1);
  assert.equal(forwarded.result.models.currentModelId, MODEL);
  assert.equal(done.toClient[1], note);
  assert.ok(logs.some((line) => line.includes("gemini-4-neon-high")));
});

test("uses the session id from the params of session/load", () => {
  const m = createSessionModel(MODEL);
  m.fromClient(j({ jsonrpc: "2.0", id: 7, method: "session/load", params: { sessionId: "old" } }));
  const out = m.fromServer(answer(7, {}));
  assert.equal(JSON.parse(out.toServer[0]).params.sessionId, "old");
});

test("fails the session request when the CLI does not offer the model", () => {
  const m = createSessionModel(MODEL);
  m.fromClient(j({ jsonrpc: "2.0", id: 2, method: "session/new", params: {} }));
  const out = m.fromServer(answer(2, { sessionId: "s2", models: offered(["gemini-4-neon-high"]) }));
  assert.deepEqual(out.toServer, []);
  const error = JSON.parse(out.toClient[0]);
  assert.equal(error.id, 2);
  assert.match(error.error.message, /does not offer model claude-opus-5-5-medium/);
});

test("fails the session request when the CLI refuses set_model", () => {
  const m = createSessionModel(MODEL);
  m.fromClient(j({ jsonrpc: "2.0", id: 3, method: "session/new", params: {} }));
  const { toServer } = m.fromServer(answer(3, { sessionId: "s3" }));
  const setId = JSON.parse(toServer[0]).id;
  const out = m.fromServer(j({ jsonrpc: "2.0", id: setId, error: { code: -32602, message: "unknown model" } }));
  const error = JSON.parse(out.toClient[0]);
  assert.equal(error.id, 3);
  assert.match(error.error.message, /refused model .*unknown model/);
});

test("passes other lines and error answers through unchanged", () => {
  const m = createSessionModel(MODEL);
  const other = answer(9, { stopReason: "end_turn" });
  assert.deepEqual(m.fromServer(other), { toClient: [other], toServer: [] });
  m.fromClient(j({ jsonrpc: "2.0", id: 4, method: "session/new", params: {} }));
  const failed = j({ jsonrpc: "2.0", id: 4, error: { code: -32000, message: "auth" } });
  assert.deepEqual(m.fromServer(failed), { toClient: [failed], toServer: [] });
  assert.deepEqual(m.fromServer("not json"), { toClient: ["not json"], toServer: [] });
});

test("a client prompt with the same id as a set_model request is not taken for it", () => {
  const m = createSessionModel(MODEL);
  m.fromClient(j({ jsonrpc: "2.0", id: 5, method: "session/new", params: {} }));
  const { toServer } = m.fromServer(answer(5, { sessionId: "s5" }));
  const setId = JSON.parse(toServer[0]).id;
  assert.equal(typeof setId, "string");
  const numeric = answer(1, {});
  assert.deepEqual(m.fromServer(numeric), { toClient: [], toServer: [] });
  const done = m.fromServer(j({ jsonrpc: "2.0", id: setId, result: {} }));
  assert.deepEqual(done.toClient.slice(1), [numeric]);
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
