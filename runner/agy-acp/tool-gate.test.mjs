import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decide, deniedTools, REASON } from "./tool-gate.mjs";

const call = (name) => JSON.stringify({ toolCall: { id: "t1", name, args: {} }, hookEventName: "PreToolUse" });

test("denies the deferred-work and sub-agent tools by default", () => {
  const denied = deniedTools();
  for (const name of ["schedule", "run_workflow", "swarm", "invoke_subagent", "define_subagent", "manage_subagents", "send_message"]) {
    assert.deepEqual(decide(call(name), denied), { decision: "deny", reason: REASON }, name);
  }
});

test("allows other tools", () => {
  for (const name of ["run_command", "read_file", "write_file", "edit_file", "manage_task", "search_web"]) {
    assert.deepEqual(decide(call(name), deniedTools()), { decision: "allow" }, name);
  }
});

test("with sub-agents allowed, only the deferred-work tools are denied", () => {
  const denied = deniedTools({ allowSubagents: true });
  assert.equal(decide(call("invoke_subagent"), denied).decision, "allow");
  assert.equal(decide(call("send_message"), denied).decision, "allow");
  assert.equal(decide(call("schedule"), denied).decision, "deny");
  assert.equal(decide(call("swarm"), denied).decision, "deny");
});

test("fails closed on input that is not a tool call", () => {
  for (const input of ["", "not json", "{}", JSON.stringify({ toolCall: { name: 7 } })]) {
    assert.equal(decide(input, deniedTools()).decision, "deny", input);
  }
});

test("the script answers deny when it cannot read its input", () => {
  const script = fileURLToPath(new URL("./tool-gate.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [script], { input: "", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).decision, "deny");
});

test("the script answers on stdout", () => {
  const script = fileURLToPath(new URL("./tool-gate.mjs", import.meta.url));
  const run = (args, input) => JSON.parse(spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8" }).stdout);
  assert.equal(run([], call("schedule")).decision, "deny");
  assert.equal(run([], call("run_command")).decision, "allow");
  assert.equal(run(["--allow-subagents"], call("invoke_subagent")).decision, "allow");
});
