// The PreToolUse hook of the agy CLI (DIL-1215). The CLI ignores the
// filter's `_meta.antigravity.disabledTools`, which only the ACP server
// reads (DIL-1201). So agy-acp.sh, in the cli kind, writes
// $GEMINI_HOME/config/hooks.json before every start, and that file runs
// this script before each tool call.
//
// The CLI sends the call as JSON on stdin ({"toolCall":{"name":...}}) and
// reads {"decision":"allow"|"deny","reason":...} from stdout. "deny" is a
// hard block. This is the hooks contract in the doc that the agy CLI
// 1.5.19 binary carries. A live probe (PCL-442) showed that the hook runs
// for every tool, and that "deny" stops schedule, invoke_subagent,
// run_workflow and swarm.
//
// Usage: node tool-gate.mjs [--allow-subagents]
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFERRED_WORK_TOOLS, SUBAGENT_TOOLS } from "./mcp-filter.mjs";

// The CLI's own tools that can start work which outlives the run, beside
// those of the server (mcp-filter.mjs). The probe PCL-442 saw schedule,
// run_workflow, swarm and invoke_subagent as hook input and denied them.
// manage_swarm and swarm_wait are only names in the binary.
export const CLI_DEFERRED_WORK_TOOLS = ["swarm", "manage_swarm", "swarm_wait"];
// The CLI's other sub-agent tools. They were in the tool list of the probe
// PCL-434, but no probe saw them as hook input yet.
export const CLI_SUBAGENT_TOOLS = ["define_subagent", "manage_subagents", "send_message"];
// This is a deny list: a tool that a new CLI version adds is allowed. Check
// the names again with each CLI version.

export const REASON = "disabled by Paperclip (DIL-1215)";

export function deniedTools({ allowSubagents = false } = {}) {
  const deferred = [...DEFERRED_WORK_TOOLS, ...CLI_DEFERRED_WORK_TOOLS];
  return allowSubagents ? deferred : [...deferred, ...SUBAGENT_TOOLS, ...CLI_SUBAGENT_TOOLS];
}

// The decision for one hook input. Input that is not a tool call is denied:
// the CLI always sends one, so anything else is an error, and the gate
// fails closed.
export function decide(input, denied) {
  let name;
  try {
    name = JSON.parse(input)?.toolCall?.name;
  } catch {
    return { decision: "deny", reason: `${REASON}: the hook input is not JSON` };
  }
  if (typeof name !== "string" || name === "") {
    return { decision: "deny", reason: `${REASON}: the hook input has no tool name` };
  }
  return denied.includes(name) ? { decision: "deny", reason: REASON } : { decision: "allow" };
}

// Any error also gives "deny": the gate answers on every path, and does
// not leave the decision to the CLI.
async function main(args) {
  let answer;
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    const denied = deniedTools({ allowSubagents: args.includes("--allow-subagents") });
    answer = decide(input, denied);
  } catch (error) {
    answer = { decision: "deny", reason: `${REASON}: ${error?.message ?? "the gate failed"}` };
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
}

function isEntryPoint() {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) await main(process.argv.slice(2));
