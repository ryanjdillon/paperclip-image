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
// on stderr; the run continues. The key is read from a file and sent only in
// the request header. It is never logged, and neither is a request or
// response body.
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
// The largest image (base64 characters) that a result passes to pi.
export const MAX_IMAGE_CHARS = 8 * 1024 * 1024;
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

function warn(text: string): void {
  console.error(`pi-mcp: ${text}`);
}

// The pi tool name of an MCP tool: `<server>__<tool>`, with `-` as `_`.
// pi-slot.sh makes the same names with jq; keep the two in step.
export function piToolName(server: string, tool: string): string {
  return `${server}__${tool}`.replace(/-/g, "_");
}

// The Envoy AI Gateway MCP proxy prefixes each tool with its backend name
// (`cad-build123d__execute`). The config names tools without that prefix.
export function bareToolName(name: string): string {
  const i = name.indexOf("__");
  return i > 0 ? name.slice(i + 2) : name;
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

function reasonOf(err: unknown, timedOut: boolean, ms: number): string {
  if (timedOut) return `no answer in ${ms / 1000} s`;
  if (err instanceof McpError) return err.message;
  const cause = (err as { cause?: { code?: unknown } })?.cause;
  if (typeof cause?.code === "string") return cause.code;
  return "network error";
}

class McpError extends Error {}
// The server no longer knows the session (HTTP 404 with a session id).
class SessionGone extends McpError {}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new McpError("the answer is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// The JSON-RPC response with this id, from a JSON body or an SSE stream.
function findResponse(body: string, contentType: string, id: number): Record<string, unknown> {
  const messages: unknown[] = [];
  if (contentType.includes("text/event-stream")) {
    for (const event of body.split(/\r?\n\r?\n/)) {
      const data = event
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (!data) continue;
      try {
        messages.push(JSON.parse(data));
      } catch {
        // Not JSON: not a JSON-RPC message.
      }
    }
  } else {
    try {
      messages.push(JSON.parse(body));
    } catch {
      throw new McpError("the answer is not valid JSON");
    }
  }
  const flat = messages.flatMap((m) => (Array.isArray(m) ? m : [m]));
  const hit = flat.find((m) => m && typeof m === "object" && (m as { id?: unknown }).id === id);
  if (!hit) throw new McpError("the answer has no JSON-RPC response");
  return hit as Record<string, unknown>;
}

export class McpClient {
  private sessionId: string | undefined;
  private nextId = 1;
  private key: string | undefined;

  constructor(readonly server: ServerConfig) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.server.keyFile) {
      if (this.key === undefined) {
        try {
          this.key = readFileSync(this.server.keyFile, "utf8").trim();
        } catch (err) {
          throw new McpError(`cannot read the key file (${(err as { code?: string }).code ?? "error"})`);
        }
        if (!this.key || /[\r\n]/.test(this.key)) throw new McpError("the key file is empty or has more than one line");
      }
      h[this.server.keyHeader] = `${this.server.keyPrefix}${this.key}`;
    }
    if (this.sessionId) {
      h["mcp-session-id"] = this.sessionId;
      h["mcp-protocol-version"] = PROTOCOL_VERSION;
    }
    return h;
  }

  private async post(message: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown> | null> {
    const id = "id" in message ? (message.id as number) : undefined;
    const res = await fetch(this.server.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(message),
      signal,
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid && /^[\x21-\x7e]{1,256}$/.test(sid)) this.sessionId = sid;
    if (res.status === 404 && this.sessionId && message.method !== "initialize") {
      await res.body?.cancel().catch(() => {});
      throw new SessionGone("the session expired");
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new McpError(`HTTP ${res.status}`);
    }
    const body = await readCapped(res);
    if (id === undefined) return null;
    const reply = findResponse(body, res.headers.get("content-type") ?? "", id);
    const error = reply.error as { code?: unknown; message?: unknown } | undefined;
    if (error) {
      const msg = typeof error.message === "string" ? error.message.slice(0, 200) : "error";
      throw new McpError(`JSON-RPC error ${String(error.code ?? "")}: ${msg}`.replace(/\s+/g, " "));
    }
    return (reply.result ?? {}) as Record<string, unknown>;
  }

  private request(method: string, params: Record<string, unknown> | undefined, signal: AbortSignal) {
    const message: Record<string, unknown> = { jsonrpc: "2.0", id: this.nextId++, method };
    if (params) message.params = params;
    return this.post(message, signal);
  }

  async initialize(signal: AbortSignal): Promise<void> {
    this.sessionId = undefined;
    await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "paperclip-pi-mcp", version: "1" },
    }, signal);
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
  }

  async listTools(signal: AbortSignal): Promise<Record<string, unknown>[]> {
    const tools: Record<string, unknown>[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : undefined, signal);
      const list = (result as { tools?: unknown })?.tools;
      if (!Array.isArray(list)) throw new McpError("tools/list has no tool list");
      tools.push(...list.filter((t) => t && typeof t === "object"));
      const next = (result as { nextCursor?: unknown })?.nextCursor;
      if (typeof next !== "string" || !next) return tools;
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
      await this.initialize(signal);
      return (await this.request("tools/call", params, signal)) ?? {};
    }
  }

  // Ends the session (best effort).
  async close(): Promise<void> {
    if (!this.sessionId) return;
    try {
      const res = await fetch(this.server.url, {
        method: "DELETE",
        headers: this.headers(),
        signal: AbortSignal.timeout(2_000),
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // The server ends idle sessions itself.
    }
    this.sessionId = undefined;
  }
}

type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

// An MCP tool result as pi content: text, and images that pi gives to a
// model that reads images (pi puts a placeholder there for a text-only
// model). Each image also gets a short text note, so a text-only model knows
// what it got.
export function toPiContent(result: Record<string, unknown>): { content: PiContent[]; isError: boolean } {
  const items = Array.isArray(result.content) ? result.content : [];
  const content: PiContent[] = [];
  const texts: string[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const c = raw as Record<string, unknown>;
    if (c.type === "text" && typeof c.text === "string") {
      texts.push(c.text);
    } else if (c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string" && /^image\/[a-z0-9.+-]+$/.test(c.mimeType)) {
      const kb = Math.round((c.data.length * 3) / 4 / 1024);
      if (c.data.length > MAX_IMAGE_CHARS) {
        texts.push(`[image ${c.mimeType}, ${kb} KB: left out, larger than ${MAX_IMAGE_CHARS / 1024 / 1024} MiB of base64]`);
      } else {
        texts.push(`[image ${c.mimeType}, ${kb} KB]`);
        content.push({ type: "image", data: c.data, mimeType: c.mimeType });
      }
    } else if (c.type === "resource_link" || c.type === "resource") {
      const r = (c.type === "resource" ? c.resource : c) as Record<string, unknown> | undefined;
      const text = typeof r?.text === "string" ? `\n${r.text}` : "";
      texts.push(`[resource ${String(r?.uri ?? "")} ${String(r?.mimeType ?? "")}]`.replace(/ +\]/, "]") + text);
    } else {
      texts.push(`[${String(c.type ?? "unknown")} content left out]`);
    }
  }
  if (texts.length === 0 && content.length === 0 && result.structuredContent !== undefined) {
    texts.push(JSON.stringify(result.structuredContent));
  }
  let text = texts.join("\n");
  if (text.length > MAX_TEXT_CHARS) {
    text = `${text.slice(0, MAX_TEXT_CHARS)}\n[${text.length - MAX_TEXT_CHARS} more characters left out: output limit of ${MAX_TEXT_CHARS}]`;
  }
  if (!text && content.length === 0) text = "(no output)";
  return { content: [{ type: "text", text }, ...content], isError: result.isError === true };
}

function schemaOf(tool: Record<string, unknown>): Record<string, unknown> {
  const s = tool.inputSchema;
  if (s && typeof s === "object" && (s as { type?: unknown }).type === "object") return s as Record<string, unknown>;
  return { type: "object", properties: {} };
}

// Connects to one server and returns its allowed tools. Throws on any fault.
async function discover(client: McpClient): Promise<Record<string, unknown>[]> {
  const ms = connectTimeoutMs();
  const timeout = AbortSignal.timeout(ms);
  try {
    await client.initialize(timeout);
    const tools = await client.listTools(timeout);
    const wanted = new Set(client.server.tools);
    return tools.filter((t) => typeof t.name === "string" && wanted.has(bareToolName(t.name)));
  } catch (err) {
    throw new McpError(reasonOf(err, timeout.aborted, ms));
  }
}

export default async function (pi: ExtensionAPI) {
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
  const clients: McpClient[] = [];

  await Promise.all(servers.map(async (server) => {
    const client = new McpClient(server);
    let tools: Record<string, unknown>[];
    try {
      tools = await discover(client);
    } catch (err) {
      warn(`server ${server.name}: ${(err as Error).message}; no tools from it`);
      await client.close();
      return;
    }
    clients.push(client);
    const found = new Set(tools.map((t) => bareToolName(t.name as string)));
    const missing = server.tools.filter((t) => !found.has(t));
    if (missing.length > 0) warn(`server ${server.name}: no tool named ${missing.join(", ")}`);
    for (const tool of tools) {
      const remote = tool.name as string;
      const bare = bareToolName(remote);
      const description = String(tool.description ?? "").slice(0, MAX_DESCRIPTION_CHARS);
      pi.registerTool({
        name: piToolName(server.name, bare),
        label: `${server.name}: ${bare}`,
        description: `${description}${description ? " " : ""}(MCP server ${server.name}, tool ${bare}.)`,
        parameters: schemaOf(tool) as never,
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
    }
  }));

  if (clients.length > 0) {
    pi.on("session_shutdown", async () => {
      await Promise.all(clients.map((c) => c.close()));
    });
  }
}
