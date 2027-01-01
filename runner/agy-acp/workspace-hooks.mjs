// Refuses an agy run whose workspace has .agents/hooks.json (DIL-1204,
// case c; owner decision of 2027-01-01, DIL-1235).
//
// agy loads workspace hooks from .agents/hooks.json under the session's
// cwd, and merges them with the tool gate's hooks in
// $GEMINI_HOME/config/hooks.json (DIL-1215). A hook runs a command outside
// the run guard's view, and whether an `allow` there beats the gate's
// `deny` is not known. A run, or a repository that it checks out, can add
// the file. So agy-acp.sh does not start agy when the file is in its cwd,
// and mcp-filter.mjs refuses a session request whose cwd has it.
//
// Any entry at that path counts: a file, a directory or a link (also a
// broken one). The check is at the start only. A file that the run writes
// later is not seen until the next start or session request.
//
// The refusal is one line, in the run guard's format, on stderr and on the
// stdout of PID 1 (the pod log), so an alert can match it:
//   run-guard: event=hooks_refused run=<PAPERCLIP_RUN_ID>
//   agent=<PAPERCLIP_AGENT_ID> kind=server|cli where=start|session path=<path>
// RUN_GUARD_POD_LOG=0 turns the pod log off; RUN_GUARD_POD_LOG_PATH moves
// it (the tests use both).
//
// Usage: node workspace-hooks.mjs <dir> <kind>
// Exit 0: no hooks file. Exit 77: refused. Any other exit is an error, and
// the wrapper refuses then too.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { formatLine } from "../run-guard/run-guard.mjs";

export const HOOKS_REL = path.join(".agents", "hooks.json");
export const EXIT_REFUSED = 77;

/** The path of the workspace hooks file under dir, or null when there is none. */
export function findWorkspaceHooks(dir) {
  const p = path.resolve(dir, HOOKS_REL);
  try {
    fs.lstatSync(p);
    return p;
  } catch (err) {
    // ENOTDIR: .agents is not a directory, so agy finds no hooks there.
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    // EACCES and the rest: the path cannot be checked. Fail closed.
    return p;
  }
}

export function refusalLine(fields, env = process.env) {
  return formatLine({
    event: "hooks_refused",
    run: env.PAPERCLIP_RUN_ID,
    agent: env.PAPERCLIP_AGENT_ID,
    ...fields,
  });
}

/** Writes line to stderr and to the pod log, if it can be written. */
export function logLine(line, env = process.env) {
  const text = `${line}\n`;
  try {
    fs.writeSync(2, text);
  } catch {}
  if (env.RUN_GUARD_POD_LOG === "0") return;
  let fd = null;
  try {
    fd = fs.openSync(env.RUN_GUARD_POD_LOG_PATH || "/proc/1/fd/1", "a");
    fs.writeSync(fd, text);
  } catch {
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Checks dir. Returns the refused path after it logs the refusal, or null.
 * fields go into the log line (kind, where).
 */
export function refuseWorkspaceHooks(dir, fields, env = process.env) {
  const found = findWorkspaceHooks(dir);
  if (found === null) return null;
  logLine(refusalLine({ ...fields, path: found }, env), env);
  return found;
}

function main([dir, kind]) {
  if (!dir || !kind) {
    process.stderr.write("usage: workspace-hooks.mjs <dir> <kind>\n");
    process.exit(64);
  }
  const found = refuseWorkspaceHooks(dir, { kind, where: "start" });
  if (found !== null) {
    process.stderr.write(
      `agy-acp: the workspace has ${found}; agy would load its hooks, so this run does not start (DIL-1204)\n`,
    );
    process.exit(EXIT_REFUSED);
  }
}

function isEntryPoint() {
  try {
    return fs.realpathSync(process.argv[1] ?? "") === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main(process.argv.slice(2));
