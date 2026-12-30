// Tests for run-guard.mjs (DIL-1204). The Dockerfile runs them at build
// time; locally: node --test runner/run-guard/run-guard.test.mjs
// RUN_GUARD_BIN points at the guard under test (default: the file beside
// this one).
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { formatLine, readTag, seconds, tagPid } from "./run-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const guard = process.env.RUN_GUARD_BIN || path.join(here, "run-guard.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "run-guard-test-"));
const base = {
  ...process.env,
  RUN_GUARD_POD_LOG: "0",
  PAPERCLIP_RUN_ID: "run-1",
  PAPERCLIP_AGENT_ID: "agent-1",
};
delete base.RUN_GUARD_TAG;
delete base.RUN_GUARD_WORKSPACE;

/** Runs the guard; resolves with its status, output and run time. */
function run(args, env = {}, { input } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [guard, ...args], { env: { ...base, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    if (input !== undefined) p.stdin.end(input);
    else p.stdin.end();
    p.on("close", (code, signal) => resolve({ code, signal, stdout, stderr, ms: Date.now() - t0, pid: p.pid }));
  });
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie is gone for this test's purpose.
  try {
    return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(50);
  }
  return fn();
}
const pidFile = (name) => path.join(tmp, `${name}.pid`);
const readPid = (name) => Number(fs.readFileSync(pidFile(name), "utf8").trim());
const killQuietly = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

test("formatLine quotes values with spaces and replaces control characters", () => {
  assert.equal(
    formatLine({ event: "leftover", run: undefined, comm: "a b", cwd: 'x"y', n: 3, c: "t\nu" }),
    'run-guard: event=leftover run=- comm="a b" cwd="x\\"y" n=3 c=t?u',
  );
});

test("seconds reads the limits and warns about bad values", () => {
  const warned = [];
  assert.equal(seconds({}, "X", 7), 7);
  assert.equal(seconds({ X: "0" }, "X", 7), 0);
  assert.equal(seconds({ X: "1.5" }, "X", 7), 1.5);
  assert.equal(seconds({ X: "-1" }, "X", 7, (m) => warned.push(m)), 7);
  assert.equal(seconds({ X: "1h" }, "X", 7, (m) => warned.push(m)), 7);
  assert.equal(warned.length, 2);
  assert.equal(tagPid("run-1.1234"), 1234);
  assert.equal(tagPid("junk"), null);
});

test("relays stdin, stdout and the exit status, and gives the child the tag", async () => {
  const r = await run(["sh", "-c", 'cat; echo "tag=$RUN_GUARD_TAG"; echo err >&2; exit 3'], {}, { input: "hello\n" });
  assert.equal(r.code, 3);
  assert.match(r.stdout, /^hello\ntag=run-1\.\d+\n$/);
  assert.equal(r.stderr, "err\n");
});

test("control: without the guard, the background grandchild stays (the probe can fail)", async () => {
  const p = spawnSync("sh", ["-c", `sleep 300 >/dev/null 2>&1 & echo $! >${pidFile("control")}`]);
  assert.equal(p.status, 0);
  const pid = readPid("control");
  try {
    assert.equal(alive(pid), true, "the probe must see a leftover when nothing stops it");
  } finally {
    killQuietly(pid);
  }
});

test("a background grandchild is stopped and logged when the child exits", async () => {
  const r = await run(["sh", "-c", `sleep 300 & echo $! >${pidFile("bg")}; echo done`]);
  const pid = readPid("bg");
  try {
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "done\n");
    assert.equal(alive(pid), false);
    assert.match(r.stderr, new RegExp(`run-guard: event=leftover run=run-1 agent=agent-1 pid=${pid} comm=sleep age_s=\\d+ cwd=\\S+ match=sid signal=SIGTERM`));
  } finally {
    killQuietly(pid);
  }
});

test("a process that left the session but kept the tag is found", async () => {
  const r = await run(["sh", "-c", `setsid sleep 300 & echo $! >${pidFile("setsid")}; sleep 0.3`]);
  const pid = readPid("setsid");
  try {
    assert.equal(r.code, 0);
    assert.equal(alive(pid), false);
    assert.match(r.stderr, new RegExp(`pid=${pid} comm=sleep .*match=tag`));
  } finally {
    killQuietly(pid);
  }
});

test("a process that ignores TERM gets KILL", async () => {
  const r = await run(["sh", "-c", `setsid sh -c "trap '' TERM; echo \\$\\$ >${pidFile("stubborn")}; while :; do sleep 0.2; done" & sleep 0.3`]);
  const pid = readPid("stubborn");
  try {
    assert.equal(r.code, 0);
    assert.equal(alive(pid), false);
    assert.ok(r.ms >= 2000, `TERM, then 2 s, then KILL (took ${r.ms} ms)`);
  } finally {
    killQuietly(pid);
  }
});

test("processes of other sessions without the tag, and of another live guard, stay", async () => {
  // Same user, other session, no tag, cwd in the guard's cwd.
  const bystander = spawn("setsid", ["sleep", "300"], { cwd: tmp, stdio: "ignore", env: base });
  // A run of another live guard.
  const other = spawn(process.execPath, [guard, "sh", "-c", `echo $$ >${pidFile("other")}; exec sleep 300`], {
    env: { ...base, RUN_GUARD_SILENT_S: "0" },
    stdio: "ignore",
  });
  try {
    assert.ok(await waitFor(() => fs.existsSync(pidFile("other")) && fs.statSync(pidFile("other")).size > 0));
    const otherChild = readPid("other");
    const r = await run(["sh", "-c", "sleep 0.2"], {}, {});
    assert.equal(r.code, 0);
    assert.doesNotMatch(r.stderr, /event=leftover/);
    assert.equal(alive(bystander.pid), true);
    assert.equal(alive(otherChild), true);
  } finally {
    other.kill("SIGTERM");
    killQuietly(bystander.pid);
    await new Promise((r) => other.on("close", r));
  }
});

test("a silent child is stopped at the silence limit with exit 124", async () => {
  const r = await run(["sh", "-c", `echo $$ >${pidFile("silent")}; echo hi; exec sleep 300`], { RUN_GUARD_SILENT_S: "1" });
  assert.equal(r.code, 124);
  assert.equal(r.stdout, "hi\n");
  assert.equal(alive(readPid("silent")), false);
  assert.match(r.stderr, /run-guard: event=silent run=run-1 agent=agent-1 pid=\d+ limit_s=1 quiet_s=\d+ elapsed_s=\d+/);
  assert.match(r.stderr, /run-guard: no output and no CPU work for 1 s \(RUN_GUARD_SILENT_S\); the run was stopped\n$/);
  assert.ok(r.ms < 8000, `took ${r.ms} ms`);
});

test("output resets the silence clock", async () => {
  const r = await run(["sh", "-c", "for i in 1 2 3 4 5 6; do echo $i; sleep 0.5; done"], { RUN_GUARD_SILENT_S: "1.5", RUN_GUARD_BUSY_PCT: "0" });
  assert.equal(r.code, 0);
  assert.doesNotMatch(r.stderr, /event=silent/);
});

test("CPU work without output resets the silence clock", async () => {
  // About 4 s of a busy loop with no output, against a 1.5 s limit.
  const r = await run([process.execPath, "-e", "const e = Date.now() + 4000; while (Date.now() < e) {}"], { RUN_GUARD_SILENT_S: "1.5" });
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /event=silent/);
});

test("RUN_GUARD_BUSY_PCT=0: only output counts", async () => {
  const r = await run([process.execPath, "-e", "const e = Date.now() + 4000; while (Date.now() < e) {}"], { RUN_GUARD_SILENT_S: "1", RUN_GUARD_BUSY_PCT: "0" });
  assert.equal(r.code, 124);
  assert.match(r.stderr, /event=silent/);
});

test("RUN_GUARD_SILENT_S=0 turns the silence limit off", async () => {
  const r = await run(["sleep", "2"], { RUN_GUARD_SILENT_S: "0" });
  assert.equal(r.code, 0);
});

test("the total time limit stops a child that keeps writing", async () => {
  const r = await run(["sh", "-c", "while :; do echo tick; sleep 0.2; done"], { RUN_GUARD_MAX_S: "1.5" });
  assert.equal(r.code, 124);
  assert.match(r.stderr, /run-guard: event=max_time run=run-1 agent=agent-1 pid=\d+ limit_s=1\.5/);
  assert.match(r.stderr, /the run took more than 1\.5 s \(RUN_GUARD_MAX_S\)/);
  assert.ok(r.ms < 9000, `took ${r.ms} ms`);
});

test("a child that ignores TERM at a limit gets KILL after 5 s", async () => {
  const r = await run(["sh", "-c", "trap '' TERM; while :; do sleep 0.2; done"], { RUN_GUARD_MAX_S: "0.5", RUN_GUARD_SILENT_S: "0" });
  assert.equal(r.code, 124);
  assert.ok(r.ms >= 5000 && r.ms < 12000, `took ${r.ms} ms`);
});

test("when the guard's parent goes away, the run is stopped", async () => {
  // sh starts the guard in the background and exits; the guard's parent is
  // then gone.
  const script = `"$0" "$1" sh -c 'sleep 300 & echo $! >${pidFile("orphan-bg")}; echo $$ >${pidFile("orphan")}; exec sleep 300' >/dev/null 2>${path.join(tmp, "orphan.err")} & echo $! >${pidFile("orphan-guard")}; sleep 0.5`;
  const p = spawnSync("sh", ["-c", script, process.execPath, guard], { env: base });
  assert.equal(p.status, 0);
  const g = readPid("orphan-guard");
  try {
    assert.ok(await waitFor(() => !alive(g), 10000), "the guard ends");
    assert.equal(alive(readPid("orphan")), false);
    assert.equal(alive(readPid("orphan-bg")), false);
    const err = fs.readFileSync(path.join(tmp, "orphan.err"), "utf8");
    assert.match(err, /event=leftover run=run-1 agent=agent-1 reason=parent_gone pid=\d+ comm=sleep .*match=sid/);
    // The program (sh, now sleep) and its background sleep.
    assert.equal((err.match(/event=leftover/g) ?? []).length, 2, err);

  } finally {
    for (const n of ["orphan-guard", "orphan", "orphan-bg"]) killQuietly(readPid(n));
  }
});

test("TERM to the guard goes to the child, and the guard exits with its status", async () => {
  const p = spawn(process.execPath, [guard, "sh", "-c", "trap 'exit 7' TERM; echo ready; while :; do sleep 0.1; done"], { env: base, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((r) => p.stdout.once("data", r));
  p.kill("SIGTERM");
  const code = await new Promise((r) => p.on("close", r));
  assert.equal(code, 7);
});

test("at start, the leftovers of a guard that is gone are stopped", async () => {
  const dead = spawnSync("true").pid; // a pid that no longer runs
  const stale = spawn("setsid", ["sleep", "300"], { stdio: "ignore", env: { ...base, RUN_GUARD_TAG: `old.${dead}` } });
  try {
    await waitFor(() => readTag(stale.pid) === `old.${dead}`);
    const r = await run(["sleep", "0.2"]);
    assert.equal(r.code, 0);
    assert.equal(alive(stale.pid), false);
    assert.match(r.stderr, new RegExp(`event=leftover .*pid=${stale.pid} comm=sleep .*match=stale`));
  } finally {
    killQuietly(stale.pid);
  }
});

test("a guard inside a guarded run only runs the program", async () => {
  const r = await run([process.execPath, guard, "sh", "-c", 'echo "$RUN_GUARD_TAG"; sleep 300 & echo $! >' + pidFile("nested")]);
  const pid = readPid("nested");
  try {
    assert.equal(r.code, 0);
    const tag = r.stdout.trim();
    assert.equal(tagPid(tag), r.pid, "the inner program keeps the outer tag");
    assert.equal(alive(pid), false, "the outer guard stops the leftover");
    assert.equal((r.stderr.match(/event=leftover/g) ?? []).length, 1);
  } finally {
    killQuietly(pid);
  }
});

test("RUN_GUARD_WORKSPACE: a new process in it without a tag is found", async () => {
  const ws = fs.mkdtempSync(path.join(tmp, "ws-"));
  // env -u drops the tag; setsid leaves the session; cwd is in the workspace.
  const r = await run(
    ["sh", "-c", `cd ${ws} && setsid /usr/bin/env -u RUN_GUARD_TAG sleep 300 & echo $! >${pidFile("ws")}; sleep 0.3`],
    { RUN_GUARD_WORKSPACE: ws },
  );
  const pid = readPid("ws");
  try {
    assert.equal(r.code, 0);
    assert.equal(alive(pid), false);
    assert.match(r.stderr, /comm=sleep .*match=cwd/);
  } finally {
    killQuietly(pid);
  }
});

test("log lines also go to the pod log when it can be written", async () => {
  const podLog = path.join(tmp, "pod.log");
  fs.writeFileSync(podLog, "");
  const r = await run(["sh", "-c", "sleep 300 & true"], { RUN_GUARD_POD_LOG: "1", RUN_GUARD_POD_LOG_PATH: podLog });
  assert.equal(r.code, 0);
  assert.match(fs.readFileSync(podLog, "utf8"), /^run-guard: event=leftover .*comm=sleep/);
  const r2 = await run(["true"], { RUN_GUARD_POD_LOG: "1", RUN_GUARD_POD_LOG_PATH: "/nonexistent/dir/log" });
  assert.equal(r2.code, 0);
  assert.equal(r2.stderr, "");
});

test("a program that cannot start gives 127", async () => {
  const r = await run(["/nonexistent/program"]);
  assert.equal(r.code, 127);
  assert.match(r.stderr, /cannot start/);
});

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
