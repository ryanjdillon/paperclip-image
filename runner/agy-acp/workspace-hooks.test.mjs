import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { filterLine } from "./mcp-filter.mjs";
import { findWorkspaceHooks, refuseWorkspaceHooks, refusalLine } from "./workspace-hooks.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ws-hooks-"));
const plant = (dir, make = (p) => fs.writeFileSync(p, '{"x":{"PreToolUse":[]}}\n')) => {
  fs.mkdirSync(path.join(dir, ".agents"), { recursive: true });
  const p = path.join(dir, ".agents", "hooks.json");
  make(p);
  return p;
};
const env = (log) => ({ PAPERCLIP_RUN_ID: "run-1", PAPERCLIP_AGENT_ID: "agent-1", RUN_GUARD_POD_LOG_PATH: log });

test("no .agents/hooks.json: no refusal", () => {
  const d = tmp();
  assert.equal(findWorkspaceHooks(d), null);
  fs.mkdirSync(path.join(d, ".agents"));
  assert.equal(findWorkspaceHooks(d), null);
});

test(".agents that is a file: no hooks there", () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, ".agents"), "");
  assert.equal(findWorkspaceHooks(d), null);
});

test("a file, a directory, a link and a broken link at the path are refused", () => {
  for (const make of [
    (p) => fs.writeFileSync(p, "{}"),
    (p) => fs.mkdirSync(p),
    (p) => fs.symlinkSync("/dev/null", p),
    (p) => fs.symlinkSync("/nonexistent/hooks.json", p),
  ]) {
    const d = tmp();
    const p = plant(d, make);
    assert.equal(findWorkspaceHooks(d), p);
  }
});

test("the refusal line has the guard's format and goes to the pod log once", () => {
  const d = tmp();
  const p = plant(d);
  const log = path.join(tmp(), "pod.log");
  assert.equal(refuseWorkspaceHooks(d, { kind: "cli", where: "start" }, env(log)), p);
  assert.equal(
    fs.readFileSync(log, "utf8"),
    `run-guard: event=hooks_refused run=run-1 agent=agent-1 kind=cli where=start path=${p}\n`,
  );
  assert.equal(refuseWorkspaceHooks(tmp(), { kind: "cli", where: "start" }, env(log)), null);
  assert.equal(fs.readFileSync(log, "utf8").split("\n").length, 2);
});

test("a path with spaces or = is quoted, so the line stays one key=value list", () => {
  const line = refusalLine({ kind: "server", where: "start", path: '/w/a b=c/.agents/hooks.json' }, {});
  assert.equal(line, 'run-guard: event=hooks_refused run=- agent=- kind=server where=start path="/w/a b=c/.agents/hooks.json"');
});

test("filterLine refuses a session request whose cwd has hooks, with the request's id", () => {
  const d = tmp();
  const p = plant(d);
  const seen = [];
  const check = (cwd) => {
    seen.push(cwd);
    return findWorkspaceHooks(cwd);
  };
  for (const method of ["session/new", "session/load", "session/resume", "session/fork"]) {
    const req = JSON.stringify({ jsonrpc: "2.0", id: 7, method, params: { cwd: d, mcpServers: [] } });
    const { line, refused } = filterLine(req, [], check);
    assert.equal(line, null, method);
    const err = JSON.parse(refused);
    assert.equal(err.id, 7);
    assert.equal(err.error.code, -32603);
    assert.ok(err.error.message.includes(p));
  }
  assert.deepEqual(seen, [d, d, d, d]);
  // Control: a clean cwd goes through.
  const ok = filterLine(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "session/new", params: { cwd: tmp() } }), [], check);
  assert.equal(ok.refused, undefined);
  assert.equal(JSON.parse(ok.line).id, 8);
});

test("the filter answers the refused session itself; the server never gets it", async () => {
  const d = tmp();
  const p = plant(d);
  const log = path.join(tmp(), "pod.log");
  const { AGY_ACP_ALLOW_SUBAGENTS: _, ...base } = process.env;
  const child = spawn(
    process.execPath,
    [path.join(here, "mcp-filter.mjs"), process.execPath, "-e", "process.stdin.pipe(process.stdout);"],
    { env: { ...base, ...env(log), AGY_ACP_KIND: "server" }, cwd: tmp() },
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (c) => { out += c; });
  child.stderr.on("data", (c) => { err += c; });
  const closed = new Promise((resolve) => child.on("close", resolve));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "session/new", params: { cwd: d, mcpServers: [] } })}\n`);
  child.stdin.write('{"jsonrpc":"2.0","id":4,"method":"initialize"}\n');
  child.stdin.end();
  await closed;
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id).sort(), [3, 4]);
  assert.ok(lines.find((l) => l.id === 3).error, "id 3 is an error");
  assert.equal(lines.find((l) => l.id === 4).method, "initialize", "the server echoed only id 4");
  const want = `run-guard: event=hooks_refused run=run-1 agent=agent-1 kind=server where=session path=${p}`;
  assert.equal(fs.readFileSync(log, "utf8"), `${want}\n`);
  assert.ok(err.includes(want));
});
