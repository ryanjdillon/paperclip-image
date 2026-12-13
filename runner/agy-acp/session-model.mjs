// Sets the model of each ACP session that the client opens, for the agy CLI
// (DIL-1173). The CLI reads no model from the environment: Paperclip passes
// a gemini_local agent's model only as GEMINI_MODEL
// (packages/adapter-utils/src/acpx-engine/execute.ts, "Gemini CLI reads
// GEMINI_MODEL"), and the CLI has no such name. It takes the model only in
// session/set_model (upstream Paperclip antigravity-swarm-runtime.ts).
//
// So the filter holds the server's answer to a session request, sends
// session/set_model for that session, and then lets the answer through.
// When the server refuses the model, or does not offer it, the client gets
// an error for its session request. The run then fails, and does not run
// on the default model with no notice. Lines from the server that come
// while an answer waits are held too, so their order does not change.

export const SET_MODEL_ID_PREFIX = "agy-acp-set-model-";
const OPEN_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function parse(line) {
  if (!line.includes('"')) return undefined;
  try {
    const message = JSON.parse(line);
    return isObject(message) ? message : undefined;
  } catch {
    return undefined;
  }
}

// The model ids that a session answer offers (ACP SessionModelState).
export function offeredModels(result) {
  const models = isObject(result?.models) ? result.models : {};
  const list = Array.isArray(models.availableModels) ? models.availableModels : [];
  return list.map((model) => model?.modelId).filter((id) => typeof id === "string");
}

export function createSessionModel(model, log = () => {}) {
  const opened = new Map(); // client request id -> session id from the params
  let waiting; // { answer, sessionId, setId, held: [] }
  let next = 1;

  function fromClient(line) {
    const message = parse(line);
    if (!message || !OPEN_METHODS.has(message.method) || message.id === undefined) return;
    const params = isObject(message.params) ? message.params : {};
    opened.set(JSON.stringify(message.id), typeof params.sessionId === "string" ? params.sessionId : undefined);
  }

  function refuse(answer, reason) {
    log(`agy-acp: ${reason}`);
    return JSON.stringify({
      jsonrpc: "2.0",
      id: answer.id,
      error: { code: -32603, message: `agy-acp: ${reason}` },
    });
  }

  // Returns { toClient, toServer }: the lines to send each way.
  function fromServer(line) {
    const message = parse(line);
    if (waiting) {
      if (message && message.id === waiting.setId && message.method === undefined) {
        const { answer, held } = waiting;
        waiting = undefined;
        const first = message.error
          ? refuse(answer, `the CLI refused model ${model}: ${message.error.message ?? "no message"}`)
          : JSON.stringify(answer);
        return { toClient: [first, ...held], toServer: [] };
      }
      waiting.held.push(line);
      return { toClient: [], toServer: [] };
    }
    const key = message && message.method === undefined && message.id !== undefined
      ? JSON.stringify(message.id) : undefined;
    if (key === undefined || !opened.has(key)) return { toClient: [line], toServer: [] };
    const fromParams = opened.get(key);
    opened.delete(key);
    if (!isObject(message.result)) return { toClient: [line], toServer: [] };
    const offered = offeredModels(message.result);
    log(`agy-acp: the CLI offers models ${JSON.stringify(offered)}`);
    if (offered.length > 0 && !offered.includes(model)) {
      return { toClient: [refuse(message, `the CLI does not offer model ${model}`)], toServer: [] };
    }
    const sessionId = typeof message.result.sessionId === "string" ? message.result.sessionId : fromParams;
    if (!sessionId) {
      return { toClient: [refuse(message, "no session id to set the model on")], toServer: [] };
    }
    const setId = `${SET_MODEL_ID_PREFIX}${next++}`;
    if (isObject(message.result.models)) message.result.models.currentModelId = model;
    waiting = { answer: message, sessionId, setId, held: [] };
    const request = { jsonrpc: "2.0", id: setId, method: "session/set_model", params: { sessionId, modelId: model } };
    return { toClient: [], toServer: [JSON.stringify(request)] };
  }

  return { fromClient, fromServer };
}
