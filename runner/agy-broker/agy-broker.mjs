// Token broker for Google Antigravity's ACP server (agy-acp), run in its own
// pod next to the runner (DIL-973). The runner's agents all share one user, so
// a Google token in their home would be readable by every agent. The broker
// keeps the real token in its own pod. agy gets a dummy credential and sends
// its traffic here through HTTPS_PROXY:
//
// - oauth2.googleapis.com: a refresh of the dummy refresh token gets the dummy
//   access token. The broker refuses every other token request.
// - cloudcode-pa and daily-cloudcode-pa: a /v1internal request that carries
//   the dummy access token goes upstream with the real access token. The broker
//   refuses every other request to these hosts.
// - Any other host on port 443: a tunnel through agent-egress, the runner's
//   egress proxy (DIL-888, DIL-993), without TLS termination. agy's child
//   processes inherit the broker as their proxy, so an agent's git or curl
//   comes here. The chain puts them under the same allowlist as the other
//   engines. With AGY_BROKER_EGRESS_PROXY set empty, the broker refuses
//   these hosts with 403 instead.
//
// The broker connects directly only to the three hosts above, and only
// with its own fetch calls. It never opens a raw tunnel to the internet.
//
// The broker terminates TLS for those three hosts with its own certificate.
// agy trusts it through a CA bundle that agy-acp builds. The dummy values are
// not secret: an agent that reads them can send prompts through the broker,
// but it cannot read the real token or reach other Google APIs.
//
// Callers prove themselves with a shared secret (DIL-989). The runner holds
// it in its own Secret, and agy-acp puts it into the proxy URL as
// http://agy:<secret>@host:8787. agy 1.4.3's clients (its Python server and
// its Go harness) send it as `Proxy-Authorization: Basic` on every CONNECT, and
// agy-acp sends the same header on its /dummy-credentials request. Without
// that header, or with a wrong value, the broker answers 407. /healthz stays
// open for the kubelet. The NetworkPolicy admits only the runner pods from
// the cluster, but kube-router also admits traffic from the pod's own node,
// so processes and hostNetwork pods on that node can connect; the secret
// keeps them out. Agents share the runner's user and can read the secret:
// it separates the runner from other callers, not one agent from another.
// The broker never logs the header or the secret. Such a caller can also use
// the chain to agent-egress, which it can reach directly anyway; that proxy
// holds no secret.
//
// The broker counts the 429s from cloudcode-pa, logs one event line for each,
// and serves the counts as Prometheus metrics on a second port (DIL-1174,
// createQuotaCounter below).
import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

export const DUMMY_REFRESH_TOKEN = "agy-broker-dummy-refresh-token";
export const DUMMY_ACCESS_TOKEN = "agy-broker-dummy-access-token";
export const OAUTH_HOST = "oauth2.googleapis.com";
export const CCPA_HOSTS = new Set(["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"]);
export const TERMINATED_HOSTS = new Set([OAUTH_HOST, ...CCPA_HOSTS]);
// The proxy for CONNECT to every other host (agent-egress.yaml in
// nix-config). A plain http:// URL with a host and a port, no credentials.
export const DEFAULT_EGRESS_PROXY = "http://agent-egress.paperclip-agents.svc.cluster.local:3128";
// agent-egress answers a CONNECT with a short head. A longer reply is not
// that proxy, and the broker does not hold it in memory.
const MAX_PROXY_REPLY_BYTES = 16 * 1024;
// Time for the connection to agent-egress and its reply to the CONNECT.
export const EGRESS_HANDSHAKE_MS = 15_000;
// agy's largest requests carry a conversation; 16 MiB is far above them and
// keeps one agent from exhausting the broker's memory.
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
// All request bodies in memory at one time, across requests. Four full-size
// bodies fit; the pod's 256Mi memory limit keeps room for Node and the
// streams. Above the budget the broker answers 503, so agy can try again.
export const MAX_BUFFERED_BYTES = 64 * 1024 * 1024;
// The most header-name sets to log. agy sends a few; an agent that varies
// its headers must not fill the log or the memory.
export const MAX_HEADER_SETS = 64;
const TOKEN_URI = "https://oauth2.googleapis.com/token";
// Hop-by-hop headers, headers that fetch sets itself, and headers that must
// not reach Google.
const STRIPPED_HEADERS = [
  "connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding",
  "upgrade", "te", "trailer", "host", "content-length", "accept-encoding",
];
// Headers that could change what a call with the real token does: a method
// override, or an API key that selects another identity. agy has no reason
// to send them. The forward allowlist below replaces this list later.
const DENIED_HEADERS = [
  "x-http-method-override", "x-http-method", "x-method-override", "x-goog-api-key",
  // Selects the project that pays and the quota that applies.
  "x-goog-user-project",
];

/**
 * The header names to forward, from AGY_BROKER_FORWARD_HEADERS (a comma
 * list). null means "forward every header that is not stripped or denied":
 * the list stays empty until the names that agy sends are known (DIL-973).
 */
export function parseHeaderList(text) {
  const names = (text ?? "").split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
  return names.length ? new Set(names) : null;
}

/**
 * The headers to send upstream, and the names that were dropped. Names in
 * the allowlist pass; without an allowlist, every name passes. The stripped
 * and denied names never pass.
 */
export function forwardHeaders(incoming, allowlist) {
  const headers = {};
  const dropped = [];
  for (const [name, value] of Object.entries(incoming)) {
    if (STRIPPED_HEADERS.includes(name) || name === "authorization") continue;
    if (DENIED_HEADERS.includes(name) || (allowlist && !allowlist.has(name))) { dropped.push(name); continue; }
    headers[name] = value;
  }
  return { headers, dropped };
}

const log = (...parts) => console.log("[agy-broker]", ...parts);

// The user name in the proxy URL. Only the secret is a credential; the name
// is fixed so that the whole user:secret pair is compared.
export const CALLER_USER = "agy";
// The shortest secret that the broker accepts: 128 bits as hex. The
// deployment's Secret has 256 bits (64 hex characters).
export const MIN_CALLER_SECRET_LENGTH = 32;

/**
 * A check for the Proxy-Authorization header: true only for Basic with
 * agy:<secret>. Without a secret every header fails, so a missing Secret
 * shuts the broker instead of opening it. The scheme name is case
 * insensitive (RFC 9110): agy 1.4.3 sends "Basic" on some connections and
 * "basic" on others. Both sides are hashed first, so timingSafeEqual compares equal
 * lengths and the time does not depend on where the values differ.
 */
export function createCallerCheck(secret) {
  if (typeof secret !== "string" || secret.length < MIN_CALLER_SECRET_LENGTH) return () => false;
  const digest = (bytes) => createHash("sha256").update(bytes).digest();
  const expected = digest(Buffer.from(`${CALLER_USER}:${secret}`, "utf8"));
  return (header) => {
    if (typeof header !== "string") return false;
    const match = /^basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(header);
    if (!match) return false;
    return timingSafeEqual(digest(Buffer.from(match[1], "base64")), expected);
  };
}

/**
 * The caller secret from its file: the first line, without white space.
 * A missing, unreadable or short secret must not stop the broker (DIL-973):
 * it logs the fault and returns null, and every caller then gets 407.
 */
export function callerSecretFromFile(path, { read = readFileSync, logger = log } = {}) {
  let text;
  try { text = read(path, "utf8"); } catch (error) {
    logger(`caller secret ${path} is not readable (${error.code ?? "error"}); every caller gets 407`);
    return null;
  }
  const secret = text.split("\n")[0].trim();
  if (secret.length < MIN_CALLER_SECRET_LENGTH) {
    logger(`caller secret ${path} is shorter than ${MIN_CALLER_SECRET_LENGTH} characters; every caller gets 407`);
    return null;
  }
  return secret;
}

/**
 * The upstream URL for a request on a CCPA host, or null. The check runs on
 * the URL that fetch will send, after dot segments are resolved, so that
 * "/v1internal/../v1/..." cannot leave v1internal. Encoded dots, slashes,
 * backslashes and percent signs are refused outright: agy does not send them.
 */
export function upstreamUrl(host, rawPath) {
  if (!CCPA_HOSTS.has(host) || typeof rawPath !== "string" || !rawPath.startsWith("/")) return null;
  // %25 too: a double-encoded dot or slash ("%252e") must not reach Google.
  if (/\.\.|%2e|%2f|%5c|%25|\\/i.test(rawPath)) return null;
  const origin = `https://${host}`;
  let url;
  try { url = new URL(rawPath, origin); } catch { return null; }
  if (url.origin !== origin || !/^\/v1internal[:/]/.test(url.pathname)) return null;
  return url.href;
}

/** Decides what to do with one request on a terminated host. */
export function route({ host, method, path, authorization, form }) {
  if (host === OAUTH_HOST) {
    const ok = method === "POST" && path === "/token"
      && form?.get("grant_type") === "refresh_token"
      && form?.get("refresh_token") === DUMMY_REFRESH_TOKEN;
    return ok ? { action: "dummy-token" } : { action: "deny", reason: "not a dummy refresh" };
  }
  if (CCPA_HOSTS.has(host)) {
    if (authorization !== `Bearer ${DUMMY_ACCESS_TOKEN}`) return { action: "deny", reason: "not the dummy bearer" };
    const url = upstreamUrl(host, path);
    if (!url) return { action: "deny", reason: "not a v1internal path" };
    return { action: "forward", url };
  }
  return { action: "deny", reason: "host not terminated" };
}

/** The credential file for agy: public client values and dummy tokens only. */
export function dummyCredentials(real) {
  return {
    client_id: real.client_id,
    client_secret: real.client_secret,
    ...(real.project_id ? { project_id: real.project_id } : {}),
    refresh_token: DUMMY_REFRESH_TOKEN,
    scopes: real.scopes,
    token_uri: TOKEN_URI,
  };
}

/** Gets real access tokens with the stored refresh token, one refresh at a time. */
export function createTokenSource({ readToken, fetchImpl = fetch, now = Date.now }) {
  let refreshToken = null;
  let cached = null;
  let inFlight = null;
  async function refresh() {
    const real = readToken();
    refreshToken ??= real.refresh_token;
    const response = await fetchImpl(TOKEN_URI, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: real.client_id,
        client_secret: real.client_secret,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || typeof body.access_token !== "string") {
      throw new Error(`refresh failed: HTTP ${response.status} ${body.error ?? ""}`.trim());
    }
    if (typeof body.refresh_token === "string" && body.refresh_token !== refreshToken) {
      // The Secret is read-only, so a rotated token lives only in memory.
      // Re-encrypt the Secret before the next restart if this appears.
      refreshToken = body.refresh_token;
      log("Google rotated the refresh token; the new one is kept in memory only");
    }
    const lifetime = Number(body.expires_in);
    cached = { token: body.access_token, expiresAt: now() + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 3600) * 1000 };
    return cached.token;
  }
  return async function accessToken() {
    if (cached && cached.expiresAt - now() > 120_000) return cached.token;
    inFlight ??= refresh().finally(() => { inFlight = null; });
    return inFlight;
  };
}

class BodyTooLarge extends Error {}
class BufferBudgetSpent extends Error {}

/**
 * Reads the body. reserve(n) takes n bytes of the shared budget and returns
 * false when the budget does not have them.
 */
async function readBody(req, reserve) {
  // A Content-Length above the limit is refused before the body is read.
  const length = Number(req.headers["content-length"]);
  if (length > MAX_BODY_BYTES) throw new BodyTooLarge();
  const chunks = [];
  let size = 0;
  // A chunked body has no length. Leaving `for await (... of req)` early
  // destroys the socket, and the reply never arrives; this iterator keeps it.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
    if (!reserve(chunk.length)) throw new BufferBudgetSpent();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** True for an error that a network or upstream fault causes. */
export function isNetworkError(error) {
  if (error?.name === "AbortError") return true;
  const code = error?.code ?? error?.cause?.code;
  if (typeof code === "string" && /^(E[A-Z]+|UND_ERR_|ERR_STREAM_PREMATURE_CLOSE|ERR_SSL_|ERR_TLS_)/.test(code)) return true;
  // fetch rejects with TypeError("fetch failed") and puts the reason in cause.
  if (error instanceof TypeError && error.message === "fetch failed") return true;
  // The token source throws a plain Error when Google refuses a refresh.
  return error?.constructor === Error;
}

// Upstream 429s (DIL-1174). Antigravity has no quota API, so a 429 from
// cloudcode-pa is the only quota signal. The broker counts each one, keeps
// the reset time that Google sends, and writes one event line that the quota
// controller (DIL-1175) can read from the pod log.
//
// The most bytes of a 429 body that the broker reads for the reset time. A
// Google error is about 1 KiB. The client gets the whole body in all cases.
export const MAX_ERROR_BODY_BYTES = 64 * 1024;
// The most label values of each kind. A model name comes from the request
// body, so an agent could vary it; above the cap the label is "other".
export const MAX_MODEL_LABELS = 32;
export const MAX_REASON_LABELS = 16;
const LABEL_VALUE = /^[A-Za-z0-9._-]{1,64}$/;
const REASON_VALUE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** The top-level `model` of a v1internal request body, or "unknown". */
export function requestModel(body) {
  if (!body?.length) return "unknown";
  try {
    const model = JSON.parse(body.toString("utf8"))?.model;
    return typeof model === "string" && LABEL_VALUE.test(model) ? model : "unknown";
  } catch { return "unknown"; }
}

/** Seconds in a Go duration ("119h36m35.4s") or a protobuf one ("30s"), or null. */
export function durationSeconds(text) {
  if (typeof text !== "string" || !/^(?:\d+(?:\.\d+)?(?:ms|h|m|s))+$/.test(text)) return null;
  const unit = { ms: 0.001, h: 3600, m: 60, s: 1 };
  let total = 0;
  for (const [, amount, name] of text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) total += Number(amount) * unit[name];
  return total;
}

/**
 * The reason and the reset time of a 429, from Google's error body
 * (google.rpc.Status with ErrorInfo and RetryInfo details) and the
 * retry-after header. The order: ErrorInfo quotaResetDelay, ErrorInfo
 * quotaResetTimeStamp, RetryInfo retryDelay, retry-after. agy reads the
 * same ErrorInfo fields (acp_server/ccpa_connection/quota_errors.py in agy
 * 1.4.3). retryAfterSeconds and resetAt are null when none of them is set.
 */
export function parseQuotaError(text, retryAfterHeader, now = Date.now()) {
  let status = null;
  try {
    const parsed = JSON.parse(text);
    status = (Array.isArray(parsed) ? parsed[0] : parsed)?.error ?? null;
  } catch { /* not JSON: only the header can help */ }
  const details = Array.isArray(status?.details) ? status.details : [];
  const info = details.find((d) => typeof d?.["@type"] === "string" && d["@type"].endsWith("google.rpc.ErrorInfo"));
  const retry = details.find((d) => typeof d?.["@type"] === "string" && d["@type"].endsWith("google.rpc.RetryInfo"));
  const reasonText = info?.reason ?? status?.status;
  const reason = typeof reasonText === "string" && REASON_VALUE.test(reasonText) ? reasonText : "unknown";
  let seconds = durationSeconds(info?.metadata?.quotaResetDelay);
  if (seconds === null) {
    const stamp = Date.parse(info?.metadata?.quotaResetTimeStamp ?? "");
    if (Number.isFinite(stamp) && stamp > now) seconds = (stamp - now) / 1000;
  }
  seconds ??= durationSeconds(retry?.retryDelay);
  if (seconds === null && /^\d{1,9}$/.test(retryAfterHeader ?? "")) seconds = Number(retryAfterHeader);
  if (seconds === null) return { reason, retryAfterSeconds: null, resetAt: null };
  const rounded = Math.ceil(seconds);
  return { reason, retryAfterSeconds: rounded, resetAt: new Date(now + rounded * 1000).toISOString() };
}

/**
 * Counts upstream 429s. record() writes the event line and updates the
 * metrics; metrics() gives them in the Prometheus text format:
 *
 * - agy_broker_upstream_429_total{model,reason}: counter;
 * - agy_broker_upstream_429_last_timestamp_seconds{model}: the time of the
 *   last 429;
 * - agy_broker_quota_reset_timestamp_seconds{model}: the reset time of the
 *   last 429 that had one.
 */
export function createQuotaCounter({ logger = log, now = Date.now } = {}) {
  const totals = new Map();
  const last = new Map();
  const resets = new Map();
  const models = new Set();
  const reasons = new Set();
  const capped = (set, value, max) => {
    if (set.has(value)) return value;
    if (set.size >= max) return "other";
    set.add(value);
    return value;
  };
  return {
    record({ host, path, model, reason, retryAfterSeconds, resetAt }) {
      const m = capped(models, model, MAX_MODEL_LABELS);
      const r = capped(reasons, reason, MAX_REASON_LABELS);
      const key = `${m}\u0000${r}`;
      totals.set(key, (totals.get(key) ?? 0) + 1);
      const time = now();
      last.set(m, time);
      if (resetAt) resets.set(m, Date.parse(resetAt));
      // One line of JSON after the word "event": the controller parses it.
      // It holds no header, token or prompt text.
      logger("event", JSON.stringify({
        event: "upstream_429", time: new Date(time).toISOString(), host, path, model: m, reason: r,
        retryAfterSeconds, resetAt,
      }));
    },
    metrics() {
      const lines = [
        "# HELP agy_broker_upstream_429_total Upstream 429 responses from cloudcode-pa.",
        "# TYPE agy_broker_upstream_429_total counter",
      ];
      for (const [key, value] of totals) {
        const [m, r] = key.split("\u0000");
        lines.push(`agy_broker_upstream_429_total{model="${m}",reason="${r}"} ${value}`);
      }
      lines.push(
        "# HELP agy_broker_upstream_429_last_timestamp_seconds Time of the last upstream 429.",
        "# TYPE agy_broker_upstream_429_last_timestamp_seconds gauge",
      );
      for (const [m, time] of last) lines.push(`agy_broker_upstream_429_last_timestamp_seconds{model="${m}"} ${time / 1000}`);
      lines.push(
        "# HELP agy_broker_quota_reset_timestamp_seconds Reset time that the last upstream 429 gave.",
        "# TYPE agy_broker_quota_reset_timestamp_seconds gauge",
      );
      for (const [m, time] of resets) lines.push(`agy_broker_quota_reset_timestamp_seconds{model="${m}"} ${time / 1000}`);
      return `${lines.join("\n")}\n`;
    },
  };
}

/**
 * The metrics server: GET /metrics only, on its own port, so that the
 * NetworkPolicy can admit Prometheus to it and not to the proxy port. It
 * needs no caller credential: the metrics hold counts, model names and
 * times, no secret.
 */
export function createMetricsServer(counter) {
  return http.createServer((req, res) => {
    if (req.method === "GET" && (req.url ?? "").split("?")[0] === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
      res.end(counter.metrics());
      return;
    }
    res.writeHead(404); res.end();
  });
}

/**
 * The HTTP server for requests on terminated hosts. socket.agyHost names the
 * host. logHeaderNames logs the request header names of each new set seen on
 * a forward, never the values. allowlist: see parseHeaderList. quota: see
 * createQuotaCounter.
 */
export function createTerminatedServer({
  accessToken, fetchImpl = fetch, logger = log, logHeaderNames = false, allowlist = null,
  bufferBudget = MAX_BUFFERED_BYTES, quota = createQuotaCounter({ logger }),
}) {
  const seenHeaderSets = new Set();
  let buffered = 0;
  const server = http.createServer(async (req, res) => {
    let held = 0;
    const reserve = (bytes) => {
      if (buffered + bytes > bufferBudget) return false;
      buffered += bytes; held += bytes;
      return true;
    };
    const release = () => { buffered -= held; held = 0; };
    const host = req.socket.agyHost;
    const path = req.url ?? "/";
    const abort = new AbortController();
    // Set when the upstream body fails. The pipeline then closes res too, and
    // that close must not count as a client disconnect.
    let upstreamError = null;
    let clientGone = false;
    res.on("close", () => {
      if (!res.writableFinished && upstreamError === null) clientGone = true;
      abort.abort();
    });
    try {
      let body;
      try { body = await readBody(req, reserve); } catch (error) {
        if (error instanceof BodyTooLarge) {
          logger(host, req.method, "deny body too large");
          res.writeHead(413, { connection: "close" }); res.end(); return;
        }
        if (error instanceof BufferBudgetSpent) {
          release();
          logger(host, req.method, "deny buffer budget spent");
          res.writeHead(503, { connection: "close", "retry-after": "5" }); res.end(); return;
        }
        throw error;
      }
      const decision = route({
        host, method: req.method, path,
        authorization: req.headers.authorization,
        form: host === OAUTH_HOST ? new URLSearchParams(body.toString("utf8")) : undefined,
      });
      logger(host, req.method, path.split("?")[0], decision.action, decision.reason ?? "");
      if (decision.action === "deny") { res.writeHead(403); res.end(); return; }
      if (decision.action === "dummy-token") {
        await accessToken();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: DUMMY_ACCESS_TOKEN, expires_in: 3599, token_type: "Bearer" }));
        return;
      }
      const { headers, dropped } = forwardHeaders(req.headers, allowlist);
      if (logHeaderNames) {
        const names = Object.keys(req.headers).sort().join(",");
        if (!seenHeaderSets.has(names) && seenHeaderSets.size < MAX_HEADER_SETS) {
          seenHeaderSets.add(names);
          logger(host, "request header names:", names);
          if (seenHeaderSets.size === MAX_HEADER_SETS) {
            logger(host, `request header names: ${MAX_HEADER_SETS} sets logged, no more are logged`);
          }
        }
      }
      if (dropped.length) logger(host, "dropped header names:", dropped.sort().join(","));
      headers.authorization = `Bearer ${await accessToken()}`;
      const upstream = await fetchImpl(decision.url, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
        // A redirect would carry the real token past route(); agy gets it instead.
        redirect: "manual",
        signal: abort.signal,
      });
      // Google has the body once it answers.
      release();
      const out = {};
      upstream.headers.forEach((value, name) => {
        if (!STRIPPED_HEADERS.includes(name) && name !== "content-encoding") out[name] = value;
      });
      res.writeHead(upstream.status, out);
      const bare = path.split("?")[0];
      if (upstream.status >= 400) logger(host, req.method, bare, "upstream", upstream.status);
      // A 429 is counted also when its body fails or the client goes away.
      // The first bytes of its body give the reset time.
      const errorBody = upstream.status === 429 ? [] : null;
      let errorBytes = 0;
      try {
        if (upstream.body) {
          const source = Readable.fromWeb(upstream.body);
          // Registered before pipeline's own listener, so it runs first.
          source.on("error", (error) => { upstreamError ??= error; });
          const tap = new Transform({
            transform(chunk, _encoding, done) {
              if (errorBody && errorBytes < MAX_ERROR_BODY_BYTES) {
                const part = chunk.subarray(0, MAX_ERROR_BODY_BYTES - errorBytes);
                errorBody.push(part); errorBytes += part.length;
              }
              done(null, chunk);
            },
          });
          await pipeline(source, tap, res);
        } else res.end();
      } finally {
        if (errorBody) {
          quota.record({
            host, path: bare, model: requestModel(body),
            ...parseQuotaError(Buffer.concat(errorBody).toString("utf8"), upstream.headers.get("retry-after") ?? undefined),
          });
        }
      }
    } catch (error) {
      // A client that went away aborts the upstream call; that is no fault.
      if (clientGone) return;
      const cause = upstreamError ?? error;
      if (cause?.name !== "AbortError") logger(host, req.method, path.split("?")[0], "error:", cause?.message);
      try {
        // After the headers, only a reset tells agy that the stream is incomplete.
        if (res.headersSent) { res.destroy(); return; }
        res.writeHead(502); res.end();
      } catch { res.destroy(); }
    } finally {
      release();
    }
  });
  server.bufferedBytes = () => buffered;
  return server;
}

/**
 * The proxy for chained tunnels, from AGY_BROKER_EGRESS_PROXY. Unset means
 * DEFAULT_EGRESS_PROXY. Empty means no proxy: the broker refuses the hosts
 * it does not terminate. A value that is not http://host:port, or that
 * carries credentials, a path or a query, is an error: the caller then
 * refuses too, so that a typo never opens a direct path.
 */
export function parseEgressProxy(text) {
  if (text === undefined) text = DEFAULT_EGRESS_PROXY;
  if (text === "") return null;
  let url;
  try { url = new URL(text); } catch { throw new Error("AGY_BROKER_EGRESS_PROXY is not a URL"); }
  // URL drops a default port, so http://host:80 and http://host look the
  // same here. Both are refused: agent-egress listens on 3128.
  if (url.protocol === "http:" && !url.port) {
    throw new Error("AGY_BROKER_EGRESS_PROXY needs an explicit port other than 80 (agent-egress listens on 3128)");
  }
  const port = Number(url.port);
  if (url.protocol !== "http:" || !url.hostname || !port || url.username || url.password
    || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error("AGY_BROKER_EGRESS_PROXY must be http://host:port");
  }
  return { host: url.hostname, port };
}

// A DNS name: letters, digits, hyphens and dots, as a CONNECT authority from
// agy, git or curl has. The pattern refuses IPv6 literals (brackets), user
// info, percent-encoding, spaces and control characters. IPv4_LITERAL refuses
// what the pattern lets through but a resolver reads as an IPv4 address: a
// last label of digits only or 0x and hex digits. That covers dotted
// (1.2.3.4), short (127.1), decimal (2130706433), octal (0177.0.0.1) and hex
// (0x7f000001) forms. No real top-level domain is all digits or starts 0x.
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const IPV4_LITERAL = /(?:^|\.)(?:\d+|0x[0-9a-f]*)$/;

/**
 * What to do with a CONNECT to `authority` (host:port): terminate it for
 * the three Google hosts, chain it through agent-egress for any other host
 * on 443, or refuse it. proxy: see parseEgressProxy.
 */
export function connectDecision(authority, proxy) {
  const text = typeof authority === "string" ? authority : "";
  const colon = text.lastIndexOf(":");
  const host = colon > 0 ? text.slice(0, colon).toLowerCase() : "";
  const portText = colon > 0 ? text.slice(colon + 1) : "";
  if (!HOST_NAME.test(host)) return { action: "refuse", reason: "not a host name" };
  if (IPV4_LITERAL.test(host)) return { action: "refuse", host, reason: "an IP address, not a host name" };
  if (portText !== "443") return { action: "refuse", host, reason: "only port 443" };
  if (TERMINATED_HOSTS.has(host)) return { action: "terminate", host };
  if (!proxy) return { action: "refuse", host, reason: `${host} is not one of agy's Google hosts, and no egress proxy is set` };
  return { action: "chain", host };
}

const REASONS = { 403: "Forbidden", 407: "Proxy Authentication Required", 502: "Bad Gateway", 504: "Gateway Timeout" };
const PROXY_AUTHENTICATE = 'Basic realm="agy-broker"';
const NO_CALLER_CREDENTIAL = "agy-broker: no valid caller credential";

/** Ends a CONNECT with a status and a one-line reason in the body. */
function refuseTunnel(socket, status, message) {
  const body = `${message}\n`;
  const challenge = status === 407 ? `proxy-authenticate: ${PROXY_AUTHENTICATE}\r\n` : "";
  socket.end(`HTTP/1.1 ${status} ${REASONS[status]}\r\n${challenge}content-type: text/plain\r\n`
    + `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

/**
 * Opens a tunnel to host:443 through the egress proxy and joins it to the
 * client's socket. The proxy's refusal goes back to the client as 403, a
 * fault as 502, and a proxy that has not answered within handshakeMs, in
 * total, as 504. The tunnel carries TLS from end to end; the broker sees only
 * the host name.
 */
export function chainTunnel({ socket, head, host, proxy, logger = log, handshakeMs = EGRESS_HANDSHAKE_MS }) {
  const upstream = net.connect(proxy.port, proxy.host);
  let reply = Buffer.alloc(0);
  // handshake, then open (joined) or failed (the client has its reply).
  let state = "handshake";
  // One deadline for the whole handshake: a proxy that sends a byte now and
  // then cannot hold the client open.
  const deadline = setTimeout(() => fail(504, "did not answer in time"), handshakeMs);
  const fail = (status, why) => {
    if (state !== "handshake") return;
    state = "failed";
    clearTimeout(deadline);
    logger("CONNECT", host, "chain failed", why);
    upstream.destroy();
    if (!socket.destroyed) refuseTunnel(socket, status, `agy-broker: agent-egress ${why} for ${host}:443`);
  };
  // In the open state, an error cuts the client too. A clean close needs
  // nothing: pipe() ends the client's socket after the last byte, and a
  // destroy here would drop the tail of a download.
  upstream.on("error", (error) => {
    if (state === "open") socket.destroy(); else fail(502, `is not reachable (${error.code ?? "error"})`);
  });
  upstream.on("close", () => fail(502, "closed the connection"));
  socket.on("close", () => upstream.destroy());
  upstream.on("connect", () => {
    upstream.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
  });
  const onData = (chunk) => {
    reply = Buffer.concat([reply, chunk]);
    const end = reply.indexOf("\r\n\r\n");
    if (end === -1) {
      if (reply.length > MAX_PROXY_REPLY_BYTES) fail(502, "sent a reply that is too long");
      return;
    }
    upstream.off("data", onData);
    const status = /^HTTP\/1\.[01] (\d{3})/.exec(reply.subarray(0, end).toString("latin1"))?.[1];
    if (status !== "200") {
      fail(status === "403" ? 403 : 502, status === "403" ? "refused the host" : `answered ${status ?? "with no status"}`);
      return;
    }
    state = "open";
    clearTimeout(deadline);
    logger("CONNECT", host, "chain");
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const rest = reply.subarray(end + 4);
    if (rest.length) socket.write(rest);
    if (head?.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };
  upstream.on("data", onData);
  return upstream;
}

/**
 * The egress proxy for the process, from the environment. An invalid value
 * must not stop the broker (DIL-973): it logs the fault, and the broker
 * refuses the hosts that it would chain.
 */
export function egressProxyFromEnv(env = process.env, logger = log) {
  let proxy = null;
  try { proxy = parseEgressProxy(env.AGY_BROKER_EGRESS_PROXY); } catch (error) {
    logger(`${error.message}; other hosts get 403`);
    return null;
  }
  logger(proxy ? `other hosts go through ${proxy.host}:${proxy.port}` : "other hosts get 403");
  return proxy;
}

/**
 * The broker. callerSecret: see createCallerCheck; without it, every request
 * but /healthz gets 407. quota: see createQuotaCounter.
 */
export function createBroker({
  readToken, tlsOptions, fetchImpl = fetch, logHeaderNames = false, allowlist = null,
  egressProxy = null, egressHandshakeMs = EGRESS_HANDSHAKE_MS, logger = log, callerSecret = null,
  quota = createQuotaCounter({ logger }),
}) {
  const accessToken = createTokenSource({ readToken, fetchImpl });
  const terminated = createTerminatedServer({ accessToken, fetchImpl, logHeaderNames, allowlist, quota });
  const isCaller = createCallerCheck(callerSecret);

  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") { res.writeHead(200); res.end("ok\n"); return; }
    // Everything else needs the caller credential, also on a direct request.
    // The log names the path only: never the header.
    if (!isCaller(req.headers["proxy-authorization"])) {
      logger("request refused: no valid caller credential:", req.method, /^\//.test(req.url ?? "") ? req.url.split("?")[0] : "-");
      res.writeHead(407, { "proxy-authenticate": PROXY_AUTHENTICATE, "content-type": "text/plain", connection: "close" });
      res.end(`${NO_CALLER_CREDENTIAL}\n`);
      return;
    }
    if (req.method === "GET" && req.url === "/dummy-credentials") {
      try {
        const credentials = dummyCredentials(readToken());
        res.writeHead(200, { "content-type": "application/json" });
        res.end(`${JSON.stringify(credentials)}\n`);
      } catch (error) {
        log("dummy-credentials error:", error.message);
        res.writeHead(500); res.end();
      }
      return;
    }
    // An absolute URL is a plain HTTP proxy request. The broker serves only
    // CONNECT: agy-acp sets HTTPS_PROXY, not HTTP_PROXY.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(req.url ?? "")) {
      logger("proxy request refused:", req.method);
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("agy-broker: plain HTTP proxy requests are refused; use CONNECT\n");
      return;
    }
    res.writeHead(404); res.end();
  });

  // The three Google hosts are terminated here. Every other host goes
  // through agent-egress, or gets 403 without it (see the top of this file).
  server.on("connect", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (!isCaller(req.headers["proxy-authorization"])) {
      // The authority can be anything that a caller sent; log it only when
      // it passes the same check as a host name.
      const host = connectDecision(req.url, null).host ?? "-";
      logger("CONNECT", host, "refuse", "no valid caller credential");
      refuseTunnel(socket, 407, NO_CALLER_CREDENTIAL);
      return;
    }
    const decision = connectDecision(req.url, egressProxy);
    if (decision.action === "refuse") {
      logger("CONNECT", decision.host ?? "-", "refuse", decision.reason);
      refuseTunnel(socket, 403, `agy-broker: ${decision.reason}`);
      return;
    }
    const { host } = decision;
    if (decision.action === "terminate") {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) socket.unshift(head);
      const secure = new tls.TLSSocket(socket, { isServer: true, ...tlsOptions, ALPNProtocols: ["http/1.1"] });
      secure.agyHost = host;
      secure.on("error", () => secure.destroy());
      terminated.emit("connection", secure);
      return;
    }
    chainTunnel({ socket, head, host, proxy: egressProxy, logger, handshakeMs: egressHandshakeMs });
  });

  // closeAllConnections() reaches only the sockets that each server tracks.
  // CONNECT tunnels and the terminated server's TLS sockets are not among
  // them, so the 3 s timer at the end of the file closes those.
  server.shutdown = () => new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
    terminated.closeAllConnections();
  });
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const port = Number(process.env.AGY_BROKER_PORT ?? 8787);
  const listenHost = process.env.AGY_BROKER_HOST ?? "0.0.0.0";
  const tokenFile = process.env.AGY_BROKER_TOKEN_FILE ?? "/run/secrets/agy-broker/token.json";
  const egressProxy = egressProxyFromEnv();
  const callerSecret = callerSecretFromFile(process.env.AGY_BROKER_CALLER_SECRET_FILE ?? "/run/secrets/agy-broker-caller/secret");
  const quota = createQuotaCounter();
  const server = createBroker({
    readToken: () => JSON.parse(readFileSync(tokenFile, "utf8")),
    tlsOptions: {
      key: readFileSync(process.env.AGY_BROKER_TLS_KEY ?? "/run/secrets/agy-broker/tls.key"),
      cert: readFileSync(process.env.AGY_BROKER_TLS_CERT ?? "/run/secrets/agy-broker/tls.crt"),
    },
    // On until the header names that agy sends are known (DIL-973). Names
    // only: a value can carry a token.
    logHeaderNames: (process.env.AGY_BROKER_LOG_HEADER_NAMES ?? "1") === "1",
    allowlist: parseHeaderList(process.env.AGY_BROKER_FORWARD_HEADERS),
    egressProxy,
    callerSecret,
    quota,
  });
  // All addresses: the runner connects through a Service. The NetworkPolicy
  // and the caller secret decide who can connect (see the top of this file).
  server.listen(port, listenHost, () => log(`listening on ${listenHost}:${port}`));
  // The metrics (DIL-1174) on their own port. Empty or 0 turns them off.
  const metricsPort = Number(process.env.AGY_BROKER_METRICS_PORT ?? 9464);
  if (Number.isInteger(metricsPort) && metricsPort > 0 && metricsPort !== port) {
    createMetricsServer(quota).listen(metricsPort, listenHost, () => log(`metrics on ${listenHost}:${metricsPort}/metrics`));
  } else log("metrics are off");
  // A token or upstream error must never stop the broker. The request
  // handlers catch their errors; this catches one that they miss. Any other
  // error is a fault in the broker: exit, and the pod restarts it. That no
  // longer touches the runner. A stack holds no request values.
  process.on("unhandledRejection", (error) => {
    log("unhandled rejection:", error?.stack ?? String(error));
    if (!isNetworkError(error)) process.exit(1);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      // Long model streams would hold close() open past the grace period.
      setTimeout(() => process.exit(0), 3000);
      server.shutdown().then(() => process.exit(0));
    });
  }
}
