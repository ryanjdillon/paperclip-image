#!/usr/local/bin/node
// run-guard: runs an agent CLI (claude, pi, the agy ACP server) and makes
// sure that the run ends, and that no process of the run stays after it
// (DIL-1204).
//
// Usage: run-guard <program> [argument ...]
//
// The guard starts the program in a new session (setsid) and stays its
// parent. The program gets the guard's stdin. The guard relays the
// program's stdout and stderr, and each byte resets a silence clock.
//
// Limits, from the environment (seconds, 0 turns the limit off):
// - RUN_GUARD_MAX_S, default 14400 (4 h): the longest time that a run can
//   take.
// - RUN_GUARD_SILENT_S, default 900 (15 min): the longest time with no
//   output and no CPU work. A long tool call (a build, a test suite) can
//   give no output for a long time, so CPU work of the run's processes
//   also resets the clock: at least RUN_GUARD_BUSY_PCT (default 5) percent
//   of one core over one check. A process that waits (sleep, a lost socket,
//   a timer) uses no CPU. RUN_GUARD_BUSY_PCT=0 makes only output count.
// At a limit the guard writes a log line, sends TERM to the program's
// process group, waits 5 s, sends KILL, and exits 124 with the reason on
// stderr.
//
// The run ends when the program exits, when the guard's parent goes away
// (the SSH session ended: no TTY, so no SIGHUP), or when stdout or stderr
// is closed. Then the guard stops the run's leftover processes. A process
// is the run's if it has the guard's user and:
// - it is in the program's session (match=sid), or
// - its environment has RUN_GUARD_TAG=<run>.<guard pid> (match=tag). The
//   guard gives this to the program, so a process that started its own
//   session keeps it. A process that clears its environment and leaves the
//   session is not found, or
// - RUN_GUARD_WORKSPACE is set, and the process started after the guard,
//   has no tag, and its working directory is in that directory
//   (match=cwd). Off by default: Paperclip's legacy SSH runs share
//   repositories such as ~/skrap between agents, and runs at the same time
//   must not stop each other's processes.
// The guard, its parents, sshd and PID 1 never match. A process that has
// the tag of another live guard does not match.
// Each match gets a log line, then TERM; after 2 s, KILL, up to 5 rounds.
// Processes that are still there get one more line with result=survived.
//
// At start, the guard also stops processes whose RUN_GUARD_TAG names a
// guard that is gone (match=stale): the leftovers of a guard that was
// killed with KILL.
//
// When RUN_GUARD_TAG names a live guard already (claude started by a
// pi run, for example), this guard only runs the program: the outer guard
// owns the run.
//
// Log lines go to stderr and, if it can be written, to the stdout of PID 1
// (the pod log), so an alert can match them:
//   run-guard: event=leftover|silent|max_time run=<PAPERCLIP_RUN_ID>
//   agent=<PAPERCLIP_AGENT_ID> key=value ...
// A line names a process only by its command name (comm), never by its
// arguments, which can hold secrets.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TAG_ENV = "RUN_GUARD_TAG";
const HZ = 100; // USER_HZ on Linux x86_64 and arm64.
const LIMIT_GRACE_MS = 5000;
const TERM_WAIT_MS = 2000;
const KILL_ROUNDS = 5;
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

/** A number of seconds from the environment, or the default. */
export function seconds(env, name, fallback, warn = () => {}) {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  if (!/^\d{1,7}(\.\d{1,3})?$/.test(v)) {
    warn(`run-guard: ignoring ${name}=${JSON.stringify(v).slice(0, 40)} (want seconds, 0 or more); using ${fallback}`);
    return fallback;
  }
  return Number(v);
}

/** key=value; a value with a space, a quote or an equals sign is quoted. */
export function formatLine(fields) {
  const parts = ["run-guard:"];
  for (const [k, raw] of Object.entries(fields)) {
    let v = raw === undefined || raw === null || raw === "" ? "-" : String(raw);
    v = v.replace(/[\x00-\x1f\x7f]/g, "?");
    if (/[\s"=\\]/.test(v)) v = `"${v.replace(/["\\]/g, "\\$&")}"`;
    parts.push(`${k}=${v}`);
  }
  return parts.join(" ");
}

/** The fields of /proc/<pid>/stat that the guard uses, or null. */
export function readStat(pid, proc = "/proc") {
  let s;
  try {
    s = fs.readFileSync(`${proc}/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const open = s.indexOf("(");
  const close = s.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const f = s.slice(close + 2).split(" ");
  // f[0] is field 3 (state), so field N is f[N - 3].
  return {
    comm: s.slice(open + 1, close),
    state: f[0],
    ppid: Number(f[1]),
    sid: Number(f[3]),
    cpu: Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]),
    start: Number(f[19]),
  };
}

/** The value of RUN_GUARD_TAG in /proc/<pid>/environ, or null. */
export function readTag(pid, proc = "/proc") {
  let env;
  try {
    env = fs.readFileSync(`${proc}/${pid}/environ`);
  } catch {
    return null;
  }
  const key = Buffer.from(`${TAG_ENV}=`);
  let at = 0;
  while (at < env.length) {
    let end = env.indexOf(0, at);
    if (end < 0) end = env.length;
    const entry = env.subarray(at, end);
    if (entry.subarray(0, key.length).equals(key)) return entry.subarray(key.length).toString();
    at = end + 1;
  }
  return null;
}

/** The guard pid in a tag "<run>.<pid>", or null. */
export function tagPid(tag) {
  const m = /\.(\d{1,10})$/.exec(tag ?? "");
  return m ? Number(m[1]) : null;
}

/** True if <pid> is a live run-guard process. */
export function isLiveGuard(pid, proc = "/proc") {
  if (!pid) return false;
  let cmd;
  try {
    cmd = fs.readFileSync(`${proc}/${pid}/cmdline`, "utf8");
  } catch {
    return false;
  }
  const st = readStat(pid, proc);
  if (!st || st.state === "Z") return false;
  return cmd.split("\0").slice(0, 2).some((a) => path.basename(a).startsWith("run-guard"));
}

function uptimeTicks(proc) {
  try {
    return Number(fs.readFileSync(`${proc}/uptime`, "utf8").split(" ")[0]) * HZ;
  } catch {
    return 0;
  }
}

function ancestors(pid, proc) {
  const out = new Set();
  let p = pid;
  for (let i = 0; i < 64 && p > 1; i++) {
    out.add(p);
    const st = readStat(p, proc);
    if (!st) break;
    p = st.ppid;
  }
  return out;
}

/**
 * The processes that belong to the run. Each entry is
 * { pid, comm, match, cwd, age_s, cpu }.
 */
export function scan({ proc = "/proc", uid, sid, tag, workspace, since, self, stale = false }) {
  const skip = ancestors(self, proc);
  skip.add(1);
  const now = uptimeTicks(proc);
  const out = [];
  let names;
  try {
    names = fs.readdirSync(proc);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (skip.has(pid)) continue;
    let owner;
    try {
      owner = fs.statSync(`${proc}/${pid}`).uid;
    } catch {
      continue;
    }
    if (owner !== uid) continue;
    const st = readStat(pid, proc);
    if (!st || st.state === "Z") continue;
    if (st.comm.startsWith("sshd")) continue;
    const ptag = readTag(pid, proc);
    let match = null;
    if (stale) {
      if (ptag !== null && !isLiveGuard(tagPid(ptag), proc)) match = "stale";
    } else {
      const otherLive = ptag !== null && ptag !== tag && isLiveGuard(tagPid(ptag), proc);
      if (otherLive) continue;
      if (sid && st.sid === sid) match = "sid";
      else if (tag && ptag === tag) match = "tag";
      else if (workspace && ptag === null && st.start >= since) {
        const cwd = readCwd(pid, proc);
        if (cwd && (cwd === workspace || cwd.startsWith(`${workspace}/`))) match = "cwd";
      }
    }
    if (!match) continue;
    out.push({
      pid,
      comm: st.comm,
      match,
      cwd: readCwd(pid, proc),
      age_s: now ? Math.max(0, Math.round((now - st.start) / HZ)) : null,
      cpu: st.cpu,
    });
  }
  return out;
}

function readCwd(pid, proc) {
  try {
    return fs.readlinkSync(`${proc}/${pid}/cwd`);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Logs each process that `find()` returns, sends TERM, and after 2 s KILL,
 * up to 5 rounds. Each round looks again, so a process that a leftover
 * starts in the meantime is found too. Returns the processes that are still
 * there.
 */
export async function stopAll(find, log, fields, { termWaitMs = TERM_WAIT_MS, rounds = KILL_ROUNDS } = {}) {
  const seen = new Map();
  const signal = (sig) => {
    const found = find();
    for (const p of found) {
      if (!seen.has(p.pid)) {
        seen.set(p.pid, p);
        log({ event: "leftover", ...fields, pid: p.pid, comm: p.comm, age_s: p.age_s, cwd: p.cwd, match: p.match, signal: sig });
      }
      try {
        process.kill(p.pid, sig);
      } catch {}
    }
    return found.length;
  };
  if (signal("SIGTERM") === 0) return [];
  await sleep(termWaitMs);
  for (let i = 0; i < rounds; i++) {
    if (signal("SIGKILL") === 0) return [];
    await sleep(1000);
  }
  const left = find();
  for (const p of left) {
    log({ event: "leftover", ...fields, pid: p.pid, comm: p.comm, age_s: p.age_s, cwd: p.cwd, match: p.match, result: "survived" });
  }
  return left;
}

function makeLogger(env) {
  let pod = null;
  if (env.RUN_GUARD_POD_LOG !== "0") {
    try {
      pod = fs.openSync(env.RUN_GUARD_POD_LOG_PATH || "/proc/1/fd/1", "a");
    } catch {
      pod = null;
    }
  }
  return (fields) => {
    const line = `${formatLine(fields)}\n`;
    try {
      fs.writeSync(2, line);
    } catch {}
    if (pod !== null && pod !== 2) {
      try {
        fs.writeSync(pod, line);
      } catch {}
    }
  };
}

function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(fd, buf, off);
    } catch (e) {
      if (e.code === "EAGAIN") continue;
      throw e;
    }
  }
}

function sumCpu(procs, last) {
  let delta = 0;
  const next = new Map();
  for (const p of procs) {
    next.set(p.pid, p.cpu);
    delta += Math.max(0, p.cpu - (last.get(p.pid) ?? 0));
  }
  return { delta, next };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  if (argv.length === 0) {
    fs.writeSync(2, "usage: run-guard <program> [argument ...]\n");
    return 64;
  }
  const [program, ...args] = argv;

  // Nested: an outer guard owns the run. Only run the program.
  if (isLiveGuard(tagPid(env[TAG_ENV]))) {
    return await new Promise((resolve) => {
      const child = spawn(program, args, { stdio: "inherit" });
      for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => child.kill(s));
      child.on("error", (e) => {
        fs.writeSync(2, `run-guard: cannot start ${program}: ${e.message}\n`);
        resolve(127);
      });
      child.on("exit", (code, sig) => resolve(code ?? 128 + (SIGNALS[sig] ?? 1)));
    });
  }

  const warn = (m) => fs.writeSync(2, `${m}\n`);
  const maxS = seconds(env, "RUN_GUARD_MAX_S", 14400, warn);
  const silentS = seconds(env, "RUN_GUARD_SILENT_S", 900, warn);
  const busyPct = seconds(env, "RUN_GUARD_BUSY_PCT", 5, warn);
  const log = makeLogger(env);
  const proc = env.RUN_GUARD_PROC || "/proc";
  const uid = process.getuid();
  const self = process.pid;
  const fields = { run: env.PAPERCLIP_RUN_ID, agent: env.PAPERCLIP_AGENT_ID };
  const runId = (env.PAPERCLIP_RUN_ID || "norun").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || "norun";
  const tag = `${runId}.${self}`;
  const since = readStat(self, proc)?.start ?? 0;
  let workspace = null;
  if (env.RUN_GUARD_WORKSPACE) {
    try {
      const w = fs.realpathSync(env.RUN_GUARD_WORKSPACE);
      const home = env.HOME ? fs.realpathSync(env.HOME) : null;
      if (w.split("/").filter(Boolean).length >= 2 && w !== home) workspace = w;
      else warn(`run-guard: ignoring RUN_GUARD_WORKSPACE=${w} (too wide)`);
    } catch {
      warn("run-guard: ignoring RUN_GUARD_WORKSPACE (not a directory)");
    }
  }
  const parent = process.ppid;

  const child = spawn(program, args, {
    stdio: ["inherit", "pipe", "pipe"],
    detached: true,
    env: { ...env, [TAG_ENV]: tag },
  });
  let spawnError = null;
  child.on("error", (e) => {
    spawnError = e;
  });
  const sid = child.pid ?? 0;
  const find = () => scan({ proc, uid, sid, tag, workspace, since, self });

  let lastOutput = Date.now();
  let outClosed = false;
  const relay = (stream, fd) => {
    stream.on("data", (chunk) => {
      lastOutput = Date.now();
      if (outClosed) return;
      try {
        writeAll(fd, chunk);
      } catch {
        // The reader is gone: the run's session ended.
        outClosed = true;
        end("output_closed");
      }
    });
  };
  if (child.stdout) relay(child.stdout, 1);
  if (child.stderr) relay(child.stderr, 2);

  let reason = null; // why the guard ends the run itself
  let exited = false;
  let exitStatus = 0;
  const childExit = new Promise((resolve) => {
    child.on("exit", (code, sig) => {
      exited = true;
      exitStatus = code ?? 128 + (SIGNALS[sig] ?? 1);
      resolve();
    });
    child.on("error", () => {
      exited = true;
      exitStatus = 127;
      resolve();
    });
  });

  const killGroup = (sig) => {
    if (!sid) return;
    try {
      process.kill(-sid, sig);
    } catch {}
  };
  let ending = false;
  let stopping = null;
  function end(why, extra = {}) {
    if (ending || exited) return;
    ending = true;
    reason = why;
    if (why === "parent_gone" || why === "output_closed") {
      // No one reads the result: stop every process of the run now, the
      // program too, and log each one.
      stopping = stopAll(find, log, { ...fields, reason: why });
      return;
    }
    log({ event: why, ...fields, pid: sid, ...extra });
    killGroup("SIGTERM");
    setTimeout(() => {
      if (!exited) killGroup("SIGKILL");
    }, LIMIT_GRACE_MS).unref();
  }

  // Signals to the guard go to the program; it can stop its own tools. If
  // it does not exit in 5 s, its process group gets KILL.
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(s, () => {
      if (exited) return;
      try {
        child.kill(s);
      } catch {}
      setTimeout(() => {
        if (!exited) killGroup("SIGKILL");
      }, LIMIT_GRACE_MS).unref();
    });
  }

  const timers = [];
  const started = Date.now();
  if (maxS > 0) {
    timers.push(setTimeout(() => end("max_time", { limit_s: maxS }), maxS * 1000));
  }
  const checkMs = Math.min(5000, Math.max(250, (silentS * 1000) / 4 || 1000));
  let cpuLast = new Map();
  let lastBusy = Date.now();
  // process.ppid asks the kernel each time.
  timers.push(
    setInterval(() => {
      if (process.ppid !== parent) end("parent_gone");
    }, 1000),
  );
  timers.push(
    setInterval(() => {
      if (silentS <= 0 || ending) return;
      if (busyPct > 0) {
        const { delta, next } = sumCpu(find(), cpuLast);
        cpuLast = next;
        if (delta / HZ >= (busyPct / 100) * (checkMs / 1000)) lastBusy = Date.now();
      }
      const quiet = Date.now() - Math.max(lastOutput, lastBusy);
      if (quiet >= silentS * 1000) {
        end("silent", { limit_s: silentS, quiet_s: Math.round(quiet / 1000), elapsed_s: Math.round((Date.now() - started) / 1000) });
      }
    }, checkMs),
  );

  // The leftovers of guards that are gone.
  const staleSweep = stopAll(() => scan({ proc, uid, self, stale: true }), log, fields);

  await childExit;
  for (const t of timers) clearTimeout(t);
  if (spawnError) fs.writeSync(2, `run-guard: cannot start ${program}: ${spawnError.message}\n`);

  // Output that is still in the pipes, until the leftovers are gone.
  if (stopping) await stopping;
  await stopAll(find, log, fields);
  await Promise.race([
    Promise.all([child.stdout, child.stderr].map((s) => (s && !s.readableEnded ? new Promise((r) => s.once("close", r)) : null))),
    sleep(1000),
  ]);
  await staleSweep;

  if (reason === "silent" || reason === "max_time") {
    const what = reason === "silent" ? `no output and no CPU work for ${silentS} s (RUN_GUARD_SILENT_S)` : `the run took more than ${maxS} s (RUN_GUARD_MAX_S)`;
    try {
      fs.writeSync(2, `run-guard: ${what}; the run was stopped\n`);
    } catch {}
    return 124;
  }
  if (reason === "parent_gone" || reason === "output_closed") return 129;
  return exitStatus;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      try {
        fs.writeSync(2, `run-guard: ${e?.stack ?? e}\n`);
      } catch {}
      process.exit(70);
    },
  );
}
