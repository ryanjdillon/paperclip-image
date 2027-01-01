// Starts Antigravity's ACP server and changes the session requests that the
// client sends to it:
// - it removes the HTTP and SSE MCP servers (DIL-1006);
// - it disables built-in tools that can start work which outlives the run
//   (DIL-1201, see disabledTools).
//
// Paperclip 2026.1117.0 sends its MCP servers as HTTP servers (the acpx
// engine maps each one to type "http",
// packages/adapter-utils/src/acpx-engine/execute.ts:2007):
// - "Paperclip projects", on each run on an issue
//   (server/src/services/heartbeat/runtime-execution.ts:833-836);
// - "paperclip-assigned", when the agent has tool connections
//   (server/src/services/heartbeat/run-preparation.ts:1215-1220).
// All of them are on the Paperclip server, port 3100, which the runner
// cannot reach (the agent-runner-egress NetworkPolicy). agy does not
// continue without them:
// - agy 1.4.3 accepts only names that match ^[a-zA-Z0-9_-]+$. It rejects
//   "Paperclip projects" in session/new with "Invalid params" (-32602).
// - With a valid name, the first prompt ends at once with "The MCP server
//   ... failed to initialize".
// The agent reaches the Paperclip API with curl through the run's callback
// bridge instead: Paperclip sets PAPERCLIP_API_URL to the bridge in the
// sandbox and PAPERCLIP_API_KEY to the bridge token
// (packages/adapter-utils/src/execution-target.ts:4910-4914 and 4996-4999),
// and tells the agent to use curl (acpx-engine/execute.ts:3085-3100).
//
// Stdio servers stay: they run on the runner itself. Paperclip 2026.1117.0
// sends none.
// The filter writes only the names of the servers that it removes to
// stderr, never their URLs or headers (the headers hold the run's token). It
// sends all lines that are not session requests unchanged. stdout and stderr
// of the server go directly to the caller, except when AGY_SESSION_MODEL is
// set: then the filter also reads the server's stdout and sets that model on
// each session (session-model.mjs, the agy CLI only).
//
// Usage: node mcp-filter.mjs <server> [argument ...]
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createSessionModel } from "./session-model.mjs";
import { refuseWorkspaceHooks } from "./workspace-hooks.mjs";

export const SESSION_METHODS = new Set([
  "session/new", "session/load", "session/resume", "session/fork",
]);

// The remote transports of the ACP schema. A stdio server has no type.
export const REMOTE_TYPES = new Set(["http", "sse"]);

// Built-in tools that can start work which outlives the run. Paperclip does
// not see that work, and the end of the lease may not stop it.
// The names are values of the SDK's BuiltinTools. The server ignores a name
// that it does not know, with a log line.
//
// A timer and a workflow have no use in a run of one task. agy 1.4.3
// auto-allows `schedule` as a read-only tool, so no ACP permission mode
// stops it.
export const DEFERRED_WORK_TOOLS = ["schedule", "run_workflow"];
// A sub-agent keeps the context of the main agent small, so an agent can
// get it. Without `invoke_subagent` the server also turns sub-agents off in
// the harness (acp_server/server.py, subagents_enabled).
export const SUBAGENT_TOOLS = ["invoke_subagent"];
export const DISABLED_TOOLS = [...DEFERRED_WORK_TOOLS, ...SUBAGENT_TOOLS];

// The tools to disable for this agent. Sub-agents are off unless the
// agent's environment has AGY_ACP_ALLOW_SUBAGENTS=1. Paperclip sets the
// environment from the agent's config before this process starts. A run
// cannot change the switch of its own session. It is not a hard limit: a
// run can write a startup file in the shared home, and later runs read it
// until the pod restarts (README, on the startup files of the home).
export function disabledTools(env = process.env) {
  return env.AGY_ACP_ALLOW_SUBAGENTS === "1" ? DEFERRED_WORK_TOOLS : DISABLED_TOOLS;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// The server takes a list or a comma-separated string (request_meta.py,
// as_str_tuple).
function toolNames(value) {
  if (Array.isArray(value)) return value.filter((name) => typeof name === "string");
  if (typeof value === "string") return value.split(",").map((name) => name.trim()).filter(Boolean);
  return [];
}

// Adds `disabled` to `_meta.antigravity.disabledTools` of a session
// request. The server reads the tool filter there (acp_server/
// tool_filter.py). It reads the legacy `_meta.agy` only for a key that
// `_meta.antigravity` does not set. So the client's legacy list is kept
// here. The server stores the filter with the session, and a later request
// replaces all of it. So each session request gets the list again. A
// client that sends `enabledTools` must send it on each request too;
// Paperclip sends no tool filter.
function disableTools(params, disabled) {
  const meta = isObject(params._meta) ? params._meta : {};
  const antigravity = isObject(meta.antigravity) ? meta.antigravity : {};
  const legacy = isObject(meta.agy) ? meta.agy : {};
  const fromClient = toolNames(antigravity.disabledTools ?? legacy.disabledTools);
  params._meta = {
    ...meta,
    antigravity: { ...antigravity, disabledTools: [...new Set([...fromClient, ...disabled])] },
  };
}

// Returns the line to send to the server and the names of the MCP servers
// that were removed. A line that is not a session request stays the same.
// checkHooks(cwd) returns the path of a workspace hooks file under the
// session's cwd, or null (workspace-hooks.mjs, DIL-1204). When it returns a
// path, `refused` is the error response for the client, and the request
// must not go to the server.
export function filterLine(line, disabled = DISABLED_TOOLS, checkHooks = () => null) {
  const same = { line, removed: [] };
  // A fast path for the many lines that are not session requests. A method
  // written with JSON escapes gets past it. acpx writes with
  // JSON.stringify, which never escapes ASCII letters or "/", so this is
  // acceptable.
  if (!line.includes('"session/')) return same;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return same;
  }
  if (!SESSION_METHODS.has(message?.method) || !isObject(message.params)) return same;
  const { params } = message;
  // agy takes the session's cwd as the workspace. A request with no cwd
  // is checked against this process's cwd, the one the wrapper checked.
  const hooks = checkHooks(typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd());
  if (hooks !== null) {
    const refused = JSON.stringify({
      jsonrpc: "2.0",
      id: message.id ?? null,
      error: {
        code: -32603,
        message: `agy-acp: the workspace has ${hooks}; agy would load its hooks, so the runner refuses this session (DIL-1204)`,
      },
    });
    return { line: null, removed: [], refused };
  }
  let removed = [];
  if (Array.isArray(params.mcpServers)) {
    const isRemote = (server) => REMOTE_TYPES.has(server?.type);
    removed = params.mcpServers.filter(isRemote).map((server) => String(server?.name ?? "?"));
    params.mcpServers = params.mcpServers.filter((server) => !isRemote(server));
  }
  disableTools(params, disabled);
  // JSON.stringify keeps the key order and drops the whitespace, which
  // JSON-RPC permits. A number beyond 2^53 would lose precision; ACP ids
  // from acpx are small integers.
  return { line: JSON.stringify(message), removed };
}

export function main([server, ...args]) {
  if (!server) {
    process.stderr.write("usage: mcp-filter.mjs <server> [argument ...]\n");
    process.exit(64);
  }
  // Install the signal handlers before the server starts. A signal that
  // came between the start and the handlers would end this process with
  // the default action and leave the server running. A handler runs only
  // on the event loop, so child is set when it runs.
  let child;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  const disabled = disabledTools();
  process.stderr.write(`agy-acp: disabled built-in tools: ${JSON.stringify(disabled)}\n`);
  const model = process.env.AGY_SESSION_MODEL || "";
  const log = (text) => process.stderr.write(`${text}\n`);
  child = spawn(server, args, { stdio: ["pipe", model ? "pipe" : "inherit", "inherit"] });
  child.on("error", (err) => {
    process.stderr.write(`agy-acp: cannot start ${server}: ${err.message}\n`);
    process.exit(69);
  });
  // The server can close its input first. The next write then fails with
  // EPIPE; the exit handler below ends this process.
  child.stdin.on("error", () => {});
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const toServer = (line) => {
    // The client can close its input while a set_model request waits.
    if (child.stdin.writableEnded || child.stdin.destroyed) return;
    // Back-pressure: stop reading while the server's input is full.
    if (!child.stdin.write(`${line}\n`)) {
      input.pause();
      child.stdin.once("drain", () => input.resume());
    }
  };
  let sessionModel;
  if (model) {
    log(`agy-acp: session model: ${model}`);
    // stdout is a pipe, which Node writes synchronously on Linux, so a line
    // is out before the exit below.
    sessionModel = createSessionModel(model, {
      toClient: (line) => process.stdout.write(`${line}\n`),
      toServer,
      log,
    });
    const output = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    output.on("line", (raw) => sessionModel.fromServer(raw));
  }
  const checkHooks = (cwd) =>
    refuseWorkspaceHooks(cwd, { kind: process.env.AGY_ACP_KIND, where: "session" });
  input.on("line", (raw) => {
    const { line, removed, refused } = filterLine(raw, disabled, checkHooks);
    if (refused) {
      // The server never sees the request. stdout is a pipe: a write of
      // one line goes out whole.
      process.stdout.write(`${refused}\n`);
      return;
    }
    if (removed.length > 0) {
      process.stderr.write(
        `agy-acp: removed HTTP and SSE MCP servers that the runner cannot reach: ${JSON.stringify(removed)}\n`,
      );
    }
    sessionModel?.fromClient(line);
    toServer(line);
  });
  input.on("close", () => child.stdin.end());
  // With a pipe on stdout, wait for "close": it comes after the server's
  // last output line.
  child.on(sessionModel ? "close" : "exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

// Run main only when this file is the entry point. realpath on both sides,
// so that a symlink to the file still counts.
function isEntryPoint() {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main(process.argv.slice(2));
