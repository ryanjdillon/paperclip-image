// MCP tools for pi agents (DIL-1089): a small MCP client for the Streamable
// HTTP transport. It reads a list of MCP servers from
// /etc/paperclip-runner/pi/mcp.json (the pi-models ConfigMap), connects to
// each server that allows this agent, lists its tools, and registers each
// allowed tool as a pi tool `<server>__<tool>` (`-` becomes `_`). A call goes
// to the server, and the result comes back as text and images.
//
// The image installs this file at /opt/pi-extensions/mcp.ts. The pi wrapper
// (pi-slot.sh) loads it with `-e` and adds the same tool names to a `--tools`
// allowlist: pi drops a registered tool that is not on that list. pi loads
// it through jiti, so the file needs no node_modules. It has no dependency:
// no `npx mcp-remote`, because the npm registry is reachable only through
// the egress proxy.
//
// Without mcp.json it registers nothing and says nothing. A server that
// fails (bad config, no answer, an error) gives no tools and one short line
// on stderr; the run continues. At load, pi waits up to about 12 s for each
// server (10 s to connect, 2 s to end a failed session); the servers load in
// parallel. Each pi process has one MCP session per server. The key is read
// from a file and sent only in the request header. It is never logged, and
// neither is a request or response body. A warning can hold up to 200
// characters of a server's error message, with control characters removed.
//
// PI_MCP_CONFIG overrides the config path (the build tests use it).
// PI_MCP_CONNECT_TIMEOUT_MS sets a shorter connect timeout (tests).

import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_CONFIG = "/etc/paperclip-runner/pi/mcp.json";
// The most time for initialize and tools/list of one server, at load.
export const CONNECT_TIMEOUT_MS = 10_000;
// The default and the limits for one tool call (callTimeoutSec).
export const CALL_TIMEOUT_SEC = 180;
export const MAX_CALL_TIMEOUT_SEC = 900;
// The largest response body read from a server (bytes).
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
// The most text that one tool result gives the model.
export const MAX_TEXT_CHARS = 50_000;
// Images that a result passes to pi: these types only, at most 5 MiB of
// base64 for one image, and at most 2 images and 8 MiB in one result.
export const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)$/;
export const MAX_IMAGE_CHARS = 5 * 1024 * 1024;
export const MAX_IMAGES = 2;
export const MAX_IMAGES_CHARS = 8 * 1024 * 1024;
// A tool whose input schema is larger than this (JSON characters) is left out.
export const MAX_SCHEMA_CHARS = 32 * 1024;
// The most characters of a server's error message in a warning or result.
export const MAX_ERROR_CHARS = 200;
export const MAX_DESCRIPTION_CHARS = 2_000;
// A pi tool name goes to the model provider, which allows 64 characters.
export const MAX_TOOL_NAME_CHARS = 64;
export const PROTOCOL_VERSION = "2025-06-18";

const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export type ServerConfig = {
  name: string;
  url: string;
  keyFile?: string;
  keyHeader: string;
  keyPrefix: string;
  tools: string[];
  agents?: string[];
  callTimeoutSec: number;
};

// One line for a log or an error: no control characters.
export function oneLine(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ");
}

function warn(text: string): void {
  console.error(`pi-mcp: ${oneLine(text)}`);
}

// The pi tool name of an MCP tool: `<server>__<tool>`, with `-` as `_`.
// pi-slot.sh makes the same names with jq; keep the two in step.
export function piToolName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/-/g, "_");
}

// The route name: the last segment of the URL path (`cad-build123d-paperclip`
// for `http://gateway/cad-build123d-paperclip`).
export function routeName(url: string): string {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    return parts.at(-1) ?? "";
  } catch {
    return "";
  }
}

// The tool name to compare with the config's `tools` list. The Envoy AI
// Gateway MCP proxy prefixes each tool with the route name
// (`cad-build123d-paperclip__execute`). A name with `__` is accepted only
// when the part before the first `__` is the route name or the server's
// name in mcp.json; the rest is the tool name. A name without `__` is the
// tool name. Any other name gives null, and the tool is left out.
export function bareToolName(name: string, prefixes: string[]): string | null {
  const i = name.indexOf("__");
  if (i < 0) return name;
  return prefixes.includes(name.slice(0, i)) ? name.slice(i + 2) : null;
}

// Reads and checks mcp.json. Returns null when the file does not exist.
// Throws with a short reason when the file is not usable.
export function readConfig(path: string): { servers: ServerConfig[]; skipped: string[] } | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${(err as { code?: string }).code ?? "error"})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`${path} is not valid JSON`);
  }
  const list = (data as { servers?: unknown })?.servers;
  if (!Array.isArray(list)) throw new Error(`${path} has no "servers" list`);
  const servers: ServerConfig[] = [];
  const skipped: string[] = [];
  const names = new Set<string>();
  list.forEach((entry, i) => {
    const s = (entry ?? {}) as Record<string, unknown>;
    const label = typeof s.name === "string" && SERVER_NAME.test(s.name) ? s.name : `servers[${i}]`;
    const bad = (why: string) => skipped.push(`${label}: ${why}`);
    if (label !== s.name) return bad("name must match [a-z0-9][a-z0-9-]*, at most 32 characters");
    if (names.has(s.name)) return bad("a second server with this name");
    let url: URL;
    try {
      url = new URL(String(s.url ?? ""));
    } catch {
      return bad("url is not a valid URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return bad("url must be http or https");
    if (url.username || url.password) return bad("url must not hold a user name or password");
    const auth = s.auth as Record<string, unknown> | undefined;
    if (auth !== undefined && (typeof auth !== "object" || auth === null)) return bad("auth must be an object");
    const keyFile = auth?.keyFile;
    if (auth && (typeof keyFile !== "string" || !keyFile.startsWith("/"))) return bad("auth.keyFile must be an absolute path");
    const keyHeader = auth?.header ?? "Authorization";
    if (typeof keyHeader !== "string" || !HEADER_NAME.test(keyHeader)) return bad("auth.header is not a header name");
    const keyPrefix = auth?.prefix ?? (keyHeader.toLowerCase() === "authorization" ? "Bearer " : "");
    if (typeof keyPrefix !== "string" || /[\r\n]/.test(keyPrefix)) return bad("auth.prefix must be one line");
    if (!Array.isArray(s.tools) || s.tools.length === 0) {
      return bad('"tools" must list the tool names (pi needs each name on its --tools list)');
    }
    const tools: string[] = [];
    for (const t of s.tools) {
      if (typeof t !== "string" || !TOOL_NAME.test(t)) return bad(`tool ${JSON.stringify(t)} is not a valid name`);
      if (piToolName(s.name, t).length > MAX_TOOL_NAME_CHARS) return bad(`tool ${t}: the pi name is longer than ${MAX_TOOL_NAME_CHARS}`);
      tools.push(t);
    }
    let agents: string[] | undefined;
    if (s.agents !== undefined) {
      const a = s.agents;
      const ids = Array.isArray(a) ? a : a && typeof a === "object" ? Object.keys(a) : null;
      if (!ids || !ids.every((id) => typeof id === "string" && AGENT_ID.test(id))) {
        return bad('"agents" must be a list of agent ids, or an object with agent ids as keys');
      }
      agents = ids as string[];
    }
    let callTimeoutSec = CALL_TIMEOUT_SEC;
    if (s.callTimeoutSec !== undefined) {
      const n = s.callTimeoutSec;
      if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_CALL_TIMEOUT_SEC) {
        return bad(`callTimeoutSec must be 1 to ${MAX_CALL_TIMEOUT_SEC}`);
      }
      callTimeoutSec = n;
    }
    names.add(s.name);
    servers.push({
      name: s.name,
      url: url.href,
      keyFile: keyFile as string | undefined,
      keyHeader,
      keyPrefix,
      tools,
      agents,
      callTimeoutSec,
    });
  });
  return { servers, skipped };
}

// Whether the agent of this run may use the server. Paperclip sets
// PAPERCLIP_AGENT_ID for every run (buildPaperclipEnv), and an agent's own
// env config cannot replace it.
export function allowedFor(server: ServerConfig, agentId: string | undefined): boolean {
  if (!server.agents) return true;
  return !!agentId && server.agents.includes(agentId);
}

function connectTimeoutMs(): number {
  const n = Number(process.env.PI_MCP_CONNECT_TIMEOUT_MS);
  return Number.isInteger(n) && n >= 1 && n <= 60_000 ? n : CONNECT_TIMEOUT_MS;
}

class McpError extends Error {}
// The server no longer knows the session (HTTP 404 with a session id).
class SessionGone extends McpError {
  constructor(readonly sessionId: string | undefined) {
    super("the session expired");
  }
}

function reasonOf(err: unknown, timedOut: boolean, ms: number): string {
  if (timedOut) return `no answer in ${ms / 1000} s`;
  if (err instanceof McpError) return err.message;
  const cause = (err as { cause?: { code?: unknown; message?: unknown } })?.cause;
  if (typeof cause?.code === "string") return oneLine(cause.code).slice(0, 50);
  // fetch with redirect: "error" fails with a TypeError whose cause says so.
  if (typeof cause?.message === "string" && /redirect/i.test(cause.message)) return "a redirect (not followed)";
  return "network error";
}

// JSON.parse without the keys that could change an object's prototype.
export function parseJson(text: string): unknown {
  return JSON.parse(text, (key, value) =>
    key === "__proto__" || key === "constructor" || key === "prototype" ? undefined : value);
}

// The JSON-RPC response with this id in a parsed message (or batch).
function pick(message: unknown, id: number): Record<string, unknown> | undefined {
  const list = Array.isArray(message) ? message : [message];
  return list.find((m) => m && typeof m === "object" && (m as { id?: unknown }).id === id) as
    | Record<string, unknown>
    | undefined;
}

// Reads the response with this id from a JSON body or an SSE stream. On a
// stream it parses each event as it arrives, and stops (and cancels the
// stream) at the first event that holds the response.
async function readResponse(res: Response, id: number): Promise<Record<string, unknown>> {
  const sse = (res.headers.get("content-type") ?? "").includes("text/event-stream");
  if (!res.body) throw new McpError("the answer is empty");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let buffer = "";
  const done = async () => {
    await reader.cancel().catch(() => {});
  };
  const fromEvent = (event: string): Record<string, unknown> | undefined => {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return undefined;
    try {
      return pick(parseJson(data), id);
    } catch {
      return undefined; // not JSON: not a JSON-RPC message
    }
  };
  for (;;) {
    const { done: end, value } = await reader.read();
    if (value) {
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await done();
        throw new McpError("the answer is too large");
      }
      buffer += decoder.decode(value, { stream: true });
    }
    if (end) buffer += decoder.decode();
    if (sse) {
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = end ? "" : events.pop() ?? "";
      for (const event of events) {
        const hit = fromEvent(event);
        if (hit) {
          await done();
          return hit;
        }
      }
    }
    if (end) break;
  }
  if (sse) throw new McpError("the answer has no JSON-RPC response");
  let message: unknown;
  try {
    message = parseJson(buffer);
  } catch {
    throw new McpError("the answer is not valid JSON");
  }
  const hit = pick(message, id);
  if (!hit) throw new McpError("the answer has no JSON-RPC response");
  return hit;
}

export class McpClient {
  private sessionId: string | undefined;
  private nextId = 1;
  private key: string | undefined;
  private renewing: Promise<void> | undefined;
  readonly prefixes: string[];

  constructor(readonly server: ServerConfig) {
    this.prefixes = [server.name, routeName(server.url)].filter(Boolean);
  }

  private headers(withSession: boolean): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.server.keyFile) {
      if (this.key === undefined) {
        let key: string;
        try {
          key = readFileSync(this.server.keyFile, "utf8").trim();
        } catch (err) {
          throw new McpError(`cannot read the key file (${(err as { code?: string }).code ?? "error"})`);
        }
        if (!key || /[\r\n]/.test(key)) throw new McpError("the key file is empty or has more than one line");
        this.key = key;
      }
      h[this.server.keyHeader] = `${this.server.keyPrefix}${this.key}`;
    }
    if (withSession && this.sessionId) {
      h["mcp-session-id"] = this.sessionId;
      h["mcp-protocol-version"] = PROTOCOL_VERSION;
    }
    return h;
  }

  private async post(message: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const id = "id" in message ? (message.id as number) : undefined;
    const isInit = message.method === "initialize";
    const sent = isInit ? undefined : this.sessionId;
    const res = await fetch(this.server.url, {
      method: "POST",
      headers: this.headers(!isInit),
      body: JSON.stringify(message),
      signal,
      redirect: "error",
    });
    const sid = res.headers.get("mcp-session-id");
    if (isInit && sid && /^[\x21-\x7e]{1,256}$/.test(sid)) this.sessionId = sid;
    if (res.status === 404 && sent) {
      await res.body?.cancel().catch(() => {});
      throw new SessionGone(sent);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new McpError(`HTTP ${res.status}`);
    }
    if (id === undefined) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const reply = await readResponse(res, id);
    const error = reply.error as { code?: unknown; message?: unknown } | undefined;
    if (error) {
      const msg = typeof error.message === "string" ? oneLine(error.message).slice(0, MAX_ERROR_CHARS) : "error";
      const code = typeof error.code === "number" ? ` ${error.code}` : "";
      throw new McpError(`JSON-RPC error${code}: ${msg}`);
    }
    const result = reply.result;
    return result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  }

  private request(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal) {
    const message: Record<string, unknown> = { jsonrpc: "2.0", id: this.nextId++, method };
    if (params) message.params = params;
    return this.post(message, signal);
  }

  async initialize(signal: AbortSignal): Promise<void> {
    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "paperclip-pi-mcp", version: "1" },
    }, signal);
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
  }

  // Opens a new session after `gone` expired. Parallel calls that found the
  // same session gone share one new session.
  private renew(gone: string | undefined): Promise<void> {
    if (this.renewing) return this.renewing;
    if (this.sessionId !== gone) return Promise.resolve();
    this.renewing = this.initialize(AbortSignal.timeout(connectTimeoutMs())).finally(() => {
      this.renewing = undefined;
    });
    return this.renewing;
  }

  async listTools(signal: AbortSignal): Promise<Record<string, unknown>[]> {
    const tools: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : undefined, signal);
      const list = (result as { tools?: unknown })?.tools;
      if (!Array.isArray(list)) throw new McpError("tools/list has no tool list");
      tools.push(...list.filter((t) => t && typeof t === "object"));
      const next = (result as { nextCursor?: unknown })?.nextCursor;
      if (typeof next !== "string" || !next || seen.has(next)) return tools;
      seen.add(next);
      cursor = next;
    }
    return tools;
  }

  // One tools/call. A session that the server no longer knows is opened
  // again, once.
  async callTool(name: string, args: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    const params = { name, arguments: args ?? {} };
    try {
      return (await this.request("tools/call", params, signal)) ?? {};
    } catch (err) {
      if (!(err instanceof SessionGone)) throw err;
      await this.renew(err.sessionId);
      return (await this.request("tools/call", params, signal)) ?? {};
    }
  }

  // Ends the session (best effort, at most 2 s).
  async close(): Promise<void> {
    if (!this.sessionId) return;
    try {
      const res = await fetch(this.server.url, {
        method: "DELETE",
        headers: this.headers(true),
        signal: AbortSignal.timeout(2_000),
        redirect: "error",
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // The server ends idle sessions itself.
    }
    this.sessionId = undefined;
  }
}

type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

// An MCP tool result as pi content: text, and images that pi gives to a
// model that reads images (pi puts a placeholder there for a text-only
// model). Each image also gets a short text note, so a text-only model knows
// what it got. An image of another type, with data that is not base64, or
// over the limits becomes a note only.
export function toPiContent(result: Record<string, unknown>): { content: PiContent[]; isError: boolean } {
  const items = Array.isArray(result.content) ? result.content : [];
  const images: PiContent[] = [];
  const texts: string[] = [];
  let imageChars = 0;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    if (c.type === "text" && typeof c.text === "string") {
      texts.push(c.text);
    } else if (c.type === "image") {
      const mime = typeof c.mimeType === "string" ? c.mimeType : "";
      const data = typeof c.data === "string" ? c.data : "";
      const kb = Math.round((data.length * 3) / 4 / 1024);
      const label = IMAGE_TYPES.test(mime) ? mime : "image";
      if (!IMAGE_TYPES.test(mime)) {
        texts.push("[image left out: not PNG, JPEG, GIF or WebP]");
      } else if (!data || data.length % 4 !== 0 || !BASE64.test(data)) {
        texts.push(`[${label} left out: the data is not base64]`);
      } else if (data.length > MAX_IMAGE_CHARS) {
        texts.push(`[${label}, ${kb} KB: left out, larger than ${MAX_IMAGE_CHARS / 1024 / 1024} MiB of base64]`);
      } else if (images.length >= MAX_IMAGES || imageChars + data.length > MAX_IMAGES_CHARS) {
        texts.push(`[${label}, ${kb} KB: left out, the result has more than ${MAX_IMAGES} images or ${MAX_IMAGES_CHARS / 1024 / 1024} MiB of them]`);
      } else {
        texts.push(`[image ${mime}, ${kb} KB]`);
        images.push({ type: "image", data, mimeType: mime });
        imageChars += data.length;
      }
    } else if (c.type === "resource_link" || c.type === "resource") {
      const r = (c.type === "resource" ? c.resource : c) as Record<string, unknown> | undefined;
      const text = typeof r?.text === "string" ? `\n${r.text}` : "";
      texts.push(`[resource ${String(r?.uri ?? "")} ${String(r?.mimeType ?? "")}]`.replace(/ +\]/, "]") + text);
    } else {
      texts.push(`[${oneLine(String(c.type ?? "unknown")).slice(0, 40)} content left out]`);
    }
  }
  if (texts.length === 0 && result.structuredContent !== undefined) {
    texts.push(JSON.stringify(result.structuredContent));
  }
  let text = texts.join("\n");
  if (text.length > MAX_TEXT_CHARS) {
    text = `${text.slice(0, MAX_TEXT_CHARS)}\n[${text.length - MAX_TEXT_CHARS} more characters left out: output limit of ${MAX_TEXT_CHARS}]`;
  }
  if (!text && images.length === 0) text = "(no output)";
  return { content: [{ type: "text", text }, ...images], isError: result.isError === true };
}

// The tool's input schema, or null when it is too large or not an object.
function schemaOf(tool: Record<string, unknown>): Record<string, unknown> | null {
  const s = tool.inputSchema;
  if (s === undefined) return { type: "object", properties: {} };
  if (!s || typeof s !== "object" || (s as { type?: unknown }).type !== "object") return null;
  if (JSON.stringify(s).length > MAX_SCHEMA_CHARS) return null;
  return s as Record<string, unknown>;
}

// Connects to one server and returns its tools. Throws on any fault.
async function discover(client: McpClient): Promise<Record<string, unknown>[]> {
  const ms = connectTimeoutMs();
  const timeout = AbortSignal.timeout(ms);
  try {
    await client.initialize(timeout);
    return await client.listTools(timeout);
  } catch (err) {
    throw new McpError(reasonOf(err, timeout.aborted, ms));
  }
}

// Registers the allowed tools of one server. `taken` holds the pi names
// that are already registered: the first tool with a name wins.
function registerTools(pi: ExtensionAPI, client: McpClient, tools: Record<string, unknown>[], taken: Set<string>): void {
  const server = client.server;
  const wanted = new Set(server.tools);
  const found = new Set<string>();
  for (const tool of tools) {
    const remote = typeof tool.name === "string" ? tool.name : "";
    const bare = bareToolName(remote, client.prefixes);
    if (!bare || !wanted.has(bare)) continue;
    found.add(bare);
    const name = piToolName(server.name, bare);
    if (taken.has(name)) {
      warn(`server ${server.name}: a second tool for the pi name ${name}; the first one stays`);
      continue;
    }
    const parameters = schemaOf(tool);
    if (!parameters) {
      warn(`server ${server.name}: tool ${bare} has an input schema that is not an object or is larger than ${MAX_SCHEMA_CHARS / 1024} KiB; left out`);
      continue;
    }
    const description = typeof tool.description === "string" ? tool.description.slice(0, MAX_DESCRIPTION_CHARS) : "";
    try {
      pi.registerTool({
        name,
        label: `${server.name}: ${bare}`,
        description: `${description}${description ? " " : ""}(MCP server ${server.name}, tool ${bare}.)`,
        parameters: parameters as never,
        async execute(_toolCallId, params, signal) {
          const limitMs = server.callTimeoutSec * 1000;
          const timeout = AbortSignal.timeout(limitMs);
          const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
          let result: Record<string, unknown>;
          try {
            result = await client.callTool(remote, params, combined);
          } catch (err) {
            if (signal?.aborted) throw new Error(`${server.name}: the call was cancelled.`);
            // pi marks a tool result as an error only when execute throws.
            throw new Error(`${server.name}: ${bare} failed (${reasonOf(err, timeout.aborted, limitMs)}).`);
          }
          const out = toPiContent(result);
          if (out.isError) throw new Error(out.content.map((c) => (c.type === "text" ? c.text : "")).join("\n"));
          return { content: out.content, details: { server: server.name, tool: bare } };
        },
      });
      taken.add(name);
    } catch (err) {
      warn(`server ${server.name}: tool ${bare} could not be registered (${(err as Error)?.message ?? "error"}); left out`);
    }
  }
  const missing = server.tools.filter((t) => !found.has(t));
  if (missing.length > 0) warn(`server ${server.name}: no tool named ${missing.join(", ")}`);
}

async function load(pi: ExtensionAPI): Promise<void> {
  const path = process.env.PI_MCP_CONFIG?.trim() || DEFAULT_CONFIG;
  let config: ReturnType<typeof readConfig>;
  try {
    config = readConfig(path);
  } catch (err) {
    warn(`${(err as Error).message}; no MCP tools`);
    return;
  }
  if (!config) return;
  for (const s of config.skipped) warn(`skipping server ${s}`);
  const agentId = process.env.PAPERCLIP_AGENT_ID?.trim();
  const servers = config.servers.filter((s) => allowedFor(s, agentId));
  if (servers.length === 0) return;

  // The sessions to end when pi stops. Registered before the servers load,
  // so that a session opened at load is always ended.
  const clients: McpClient[] = [];
  pi.on("session_shutdown", async () => {
    await Promise.all(clients.map((c) => c.close()));
  });

  const taken = new Set<string>();
  await Promise.all(servers.map(async (server) => {
    const client = new McpClient(server);
    clients.push(client);
    try {
      const tools = await discover(client);
      registerTools(pi, client, tools, taken);
    } catch (err) {
      warn(`server ${server.name}: ${(err as Error)?.message ?? "error"}; no tools from it`);
      await client.close();
    }
  }));
}

// pi's loader reports a factory that rejects as a failed extension. This one
// never rejects: every fault is a warning, and the run continues.
export default async function (pi: ExtensionAPI): Promise<void> {
  try {
    await load(pi);
  } catch (err) {
    warn(`unexpected error (${(err as Error)?.message ?? "error"}); MCP tools may be missing`);
  }
}
