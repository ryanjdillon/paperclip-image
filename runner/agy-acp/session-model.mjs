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

// Sends lines through `toClient(line)` and `toServer(line)`. A set_model
// request that gets no answer in `timeoutMs` fails its session request, and
// the held lines go on; a late answer is dropped.
export function createSessionModel(model, {
  toClient, toServer, log = () => {}, timeoutMs = 30_000,
  setTimer = setTimeout, clearTimer = clearTimeout,
}) {
  const opened = new Map(); // client request id -> session id from the params
  let waiting; // { answer, setId, timer }
  let held = []; // server lines that came while an answer waits, in order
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

  // Ends the wait with `first` for the client, then runs the held lines
  // again: one of them can be the next session answer.
  function release(first) {
    clearTimer(waiting.timer);
    waiting = undefined;
    toClient(first);
    const lines = held;
    held = [];
    for (const line of lines) fromServer(line);
  }

  function fromServer(line) {
    if (waiting) {
      held.push(line);
      return;
    }
    const message = parse(line);
    const isAnswer = message && message.method === undefined && message.id !== undefined;
    if (isAnswer && typeof message.id === "string" && message.id.startsWith(SET_MODEL_ID_PREFIX)) {
      log(`agy-acp: dropped a late set_model answer (${message.id})`);
      return;
    }
    const key = isAnswer ? JSON.stringify(message.id) : undefined;
    if (key === undefined || !opened.has(key)) {
      toClient(line);
      return;
    }
    const fromParams = opened.get(key);
    opened.delete(key);
    if (!isObject(message.result)) {
      toClient(line);
      return;
    }
    const offered = offeredModels(message.result);
    if (offered.length > 0) {
      log(`agy-acp: the CLI offers models ${JSON.stringify(offered)}`);
    } else {
      log("agy-acp: the CLI offers no model list");
    }
    if (offered.length > 0 && !offered.includes(model)) {
      toClient(refuse(message, `the CLI does not offer model ${model}`));
      return;
    }
    const sessionId = typeof message.result.sessionId === "string" ? message.result.sessionId : fromParams;
    if (!sessionId) {
      toClient(refuse(message, "no session id to set the model on"));
      return;
    }
    const setId = `${SET_MODEL_ID_PREFIX}${next++}`;
    if (isObject(message.result.models)) message.result.models.currentModelId = model;
    const timer = setTimer(() => {
      if (waiting?.setId === setId) {
        release(refuse(message, `the CLI did not answer set_model for ${model} in ${timeoutMs} ms`));
      }
    }, timeoutMs);
    waiting = { answer: message, setId, timer };
    toServer(JSON.stringify({
      jsonrpc: "2.0", id: setId, method: "session/set_model", params: { sessionId, modelId: model },
    }));
  }

  // The set_model answer is taken out before the held lines, so a held
  // server request cannot block it.
  function fromServerLine(line) {
    if (waiting) {
      const message = parse(line);
      if (message && message.id === waiting.setId && message.method === undefined) {
        const { answer } = waiting;
        release(message.error
          ? refuse(answer, `the CLI refused model ${model}: ${message.error.message ?? "no message"}`)
          : JSON.stringify(answer));
        return;
      }
    }
    fromServer(line);
  }

  return { fromClient, fromServer: fromServerLine };
}
