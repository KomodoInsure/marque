// An opt-in ingress that receives marque.response.v1, marque.agent_observation.v1
// and marque.action.v1 events over HTTP, as createHttpSink sends them, and hands
// each one to a durable store you inject.
// Standard Web APIs only. It mounts on any host that serves a Web Request, or on
// Node's (req, res), and your own route decides its URL.
//
// It fails closed: the caller is authenticated before anything else is looked
// at, the body is read last and bounded, and only the environments, adapters and
// pages you list are stored. An event is acknowledged only once the store says
// it is durable. The handlers never throw. No URL, credential, header, address,
// body or error text reaches a response, an error or a log entry, except for the
// Idempotency-Key that an ACK echoes.
import { canonicalizeAnalyticsEvent, EVENT_ADAPTERS, EVENT_ENVIRONMENTS, isSafePageAlias, isSafeRoutePath, serializeAnalyticsEvent, validateAnalyticsEvent } from "./schema.mjs";
import { IDEMPOTENCY_KEY_HEADER, isValidBearerToken, isValidIdempotencyKey } from "./http.mjs";

export const INGRESS_DEFAULTS = Object.freeze({ maxBodyBytes: 4096, requestTimeoutMs: 5_000, commitTimeoutMs: 2_000 });

/** Inclusive bounds of each numeric option. */
const LIMITS = Object.freeze({
  maxBodyBytes: [1, 1_048_576],
  requestTimeoutMs: [1, 60_000],
  commitTimeoutMs: [1, 60_000],
});

/** Enough to rotate a token without downtime, and few enough to hash for each request. */
const MAX_TOKENS = 16;

const BASE_HEADERS = Object.freeze({
  "Cache-Control": "no-store",
  "Content-Type": "application/json; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
});

// Repeated headers arrive joined by ", ". The space fails this, as the comma fails the other header checks.
const AUTHORIZATION = /^Bearer ([\x21-\x7e]{1,4096})$/i;
const JSON_CONTENT_TYPE = /^application\/json\s*(?:;\s*charset\s*=\s*(?:utf-8|"utf-8")\s*)?$/i;
/** The shape of a store's reason code. It cannot hold a URL, header or message. */
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;

const noop = () => undefined;

const reject = (status, error, { headers, reason } = {}) => ({ status, outcome: "rejected", error, reason, headers });
const unavailable = (error, details) => ({ status: 503, outcome: "failed", error, ...details });

const TIMED_OUT = Object.freeze({ rejection: reject(408, "request_timeout") });
const TOO_LARGE = Object.freeze({ rejection: reject(413, "payload_too_large") });
const INTERNAL_ERROR = Object.freeze({ status: 500, outcome: "failed", error: "internal_error" });
/** A Web handler has to answer something. If anyone still reads it, a 408 is safe to retry. */
const ABORTED = Object.freeze({ status: 408, error: "request_aborted" });

/** Return `value`, containing its rejection if it is a promise. */
function contain(value) {
  if (value != null && typeof value.then === "function") Promise.resolve(value).then(noop, noop);
  return value;
}

/** Call a synchronous hook. A throw gives undefined; a returned promise is contained. */
function callHook(hook, ...args) {
  try {
    return contain(hook(...args));
  } catch {
    return undefined;
  }
}

/**
 * Settle as `start()` does, or resolve to `late` after `limitMs`. What `start()`
 * does after that is contained.
 */
async function withTimeout(start, limitMs, late, onTimeout = noop) {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      resolve(late); // First, so that a rejection caused by onTimeout cannot win.
      onTimeout();
    }, limitMs);
  });
  try {
    return await Promise.race([start(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Options

function integerOption(options, name) {
  const value = options[name] === undefined ? INGRESS_DEFAULTS[name] : options[name];
  const [min, max] = LIMITS[name];
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`marque: ingress option "${name}" must be an integer from ${min} to ${max}`);
  }
  return value;
}

/** A copy of a required allowlist, so that changing the caller's one later changes nothing. */
function allowlistOption(options, name, isAllowed, description) {
  const given = options[name];
  const values = Array.isArray(given) || given instanceof Set ? [...given] : [];
  if (values.length === 0 || !values.every(isAllowed)) {
    throw new TypeError(`marque: ingress option "${name}" must be a non-empty array or Set of ${description}`);
  }
  return new Set(values);
}

/** One token or a list of them as an array, or null when any is unusable. */
function parseTokens(raw) {
  const tokens = Array.isArray(raw) ? [...raw] : [raw];
  return tokens.length > 0 && tokens.length <= MAX_TOKENS && tokens.every(isValidBearerToken) ? tokens : null;
}

function readOptions(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: ingress options must be an object");
  const { store, token, onLog } = options;
  if (store === null || typeof store !== "object" || typeof store.commit !== "function") {
    throw new TypeError('marque: ingress option "store" must be an object with a commit() function');
  }
  const fixedTokens = typeof token === "function" ? null : parseTokens(token);
  if (typeof token !== "function" && fixedTokens === null) {
    throw new TypeError(
      `marque: ingress option "token" must be visible ASCII without spaces, an array of 1 to ${MAX_TOKENS} such tokens, or a function`,
    );
  }
  if (onLog !== undefined && onLog !== null && typeof onLog !== "function") {
    throw new TypeError('marque: ingress option "onLog" must be a function');
  }
  return {
    store,
    readDigests: createDigestReader(token, fixedTokens),
    onLog: onLog ?? noop,
    allowedEnvironments: allowlistOption(
      options, "allowedEnvironments", value => EVENT_ENVIRONMENTS.includes(value), "event environments",
    ),
    allowedAdapters: allowlistOption(options, "allowedAdapters", value => EVENT_ADAPTERS.includes(value), "event adapters"),
    allowedPages: allowlistOption(
      options, "allowedPages", value => isSafeRoutePath(value) || isSafePageAlias(value), "valid page IDs",
    ),
    maxBodyBytes: integerOption(options, "maxBodyBytes"),
    requestTimeoutMs: integerOption(options, "requestTimeoutMs"),
    commitTimeoutMs: integerOption(options, "commitTimeoutMs"),
  };
}

// ---------------------------------------------------------------------------
// Authentication

async function sha256(text) {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** Read a token function as `{ tokens }`, or as `{ reason }` when it gives nothing usable. */
function readTokens(getter) {
  try {
    const raw = contain(getter());
    const isMissing = raw === undefined || raw === null || raw === "" || (Array.isArray(raw) && raw.length === 0);
    if (isMissing) return { reason: "missing_token" };
    const tokens = parseTokens(raw);
    return tokens === null ? { reason: "invalid_token" } : { tokens };
  } catch {
    return { reason: "invalid_token" };
  }
}

/** A function that gives the digests of the tokens to accept now as `{ digests }`, or `{ reason }`. */
function createDigestReader(token, fixedTokens) {
  const digestAll = tokens => Promise.all(tokens.map(sha256));
  if (fixedTokens === null) {
    return async () => {
      const { tokens, reason } = readTokens(token);
      return reason ? { reason } : { digests: await digestAll(tokens) };
    };
  }
  let digests = null;
  return async () => {
    // Keeps the result, not the promise: Workers cannot await a promise that belongs to another request.
    digests ??= await digestAll(fixedTokens);
    return { digests };
  };
}

/** Whether `presented` is any of `digests`. Always compares every byte of all of them. */
function matchesAny(presented, digests) {
  let matched = 0;
  for (const digest of digests) {
    let difference = 0;
    for (let i = 0; i < 32; i += 1) difference |= presented[i] ^ digest[i];
    matched |= (difference - 1) >>> 31; // 1 only when difference is 0
  }
  return matched === 1;
}

// ---------------------------------------------------------------------------
// Request bodies

/** The bytes of one chunk. Throws on anything else: its size would be unknown. */
function toBytes(chunk) {
  if (typeof chunk === "string") return new TextEncoder().encode(chunk);
  if (!ArrayBuffer.isView(chunk)) throw new TypeError("marque: unsupported body chunk");
  return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/** Collects at most `maxBodyBytes`. */
function createCollector(maxBodyBytes) {
  const chunks = [];
  let total = 0;
  return {
    /** False, without keeping the chunk, when it does not fit. */
    add(chunk) {
      const bytes = toBytes(chunk);
      total += bytes.byteLength;
      if (total > maxBodyBytes) return false;
      if (bytes.byteLength > 0) chunks.push(bytes.slice()); // A copy: a small view can keep a large buffer alive.
      return true;
    },
    concat() {
      const all = new Uint8Array(total);
      let offset = 0;
      for (const bytes of chunks) {
        all.set(bytes, offset);
        offset += bytes.byteLength;
      }
      return all;
    },
  };
}

/** The body as `{ bytes }`, a rejection as `{ rejection }`, or null when the client went away. */
async function readWebBody(stream, maxBodyBytes, timeoutMs) {
  const collector = createCollector(maxBodyBytes);
  if (stream === null) return { bytes: collector.concat() };
  const reader = stream.getReader();
  const deadline = performance.now() + timeoutMs;
  let isComplete = false;

  async function readAll() {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        return null;
      }
      if (chunk.done) {
        isComplete = true;
        return { bytes: collector.concat() };
      }
      if (!collector.add(chunk.value)) return TOO_LARGE;
      // A stream that always has a chunk ready would never let the timer run.
      if (performance.now() >= deadline) return TIMED_OUT;
    }
  }

  try {
    return await withTimeout(readAll, timeoutMs, TIMED_OUT);
  } finally {
    // Not awaited: a cancellation can hang too.
    if (!isComplete) callHook(() => reader.cancel());
  }
}

/**
 * The body a framework read before us, from `req.rawBody` if it kept the bytes.
 * Vercel's helpers and express.json() leave `req.body` parsed, and Vercel parses
 * it on access, which throws on bad JSON. So a string there is a parsed JSON
 * string, not JSON text: only a byte array, which no JSON parses to, is raw.
 */
function readParsedBody(req, maxBodyBytes) {
  const collector = createCollector(maxBodyBytes);
  const collect = chunk => (collector.add(chunk) ? { bytes: collector.concat() } : TOO_LARGE);
  const rawBody = callHook(() => req.rawBody);
  if (typeof rawBody === "string" || ArrayBuffer.isView(rawBody)) return collect(rawBody);
  let body;
  try {
    body = req.body;
  } catch {
    return { rejection: reject(400, "invalid_json") };
  }
  if (body === undefined) {
    // Vercel leaves an empty body undefined. Any other one was lost, which is the host's fault.
    if (singleHeader(nodeSource(req), "content-length") === "0") return { bytes: collector.concat() };
    throw new TypeError("marque: request body already consumed");
  }
  if (ArrayBuffer.isView(body)) return collect(body);
  const encoded = callHook(() => JSON.stringify(body));
  return typeof encoded === "string" ? collect(encoded) : { rejection: reject(400, "invalid_event", { reason: "not_plain_object" }) };
}

/** Like readWebBody(), for a Node request. It stays paused until this is called. */
function readNodeBody(req, maxBodyBytes, timeoutMs) {
  if (req.readableEnded) return readParsedBody(req, maxBodyBytes);
  if (req.destroyed) return null; // "close" may have been emitted already.
  return new Promise((resolve, fail) => {
    const collector = createCollector(maxBodyBytes);
    const settle = (done, value) => {
      clearTimeout(timer);
      for (const [name, listener] of Object.entries(listeners)) req.off(name, listener);
      done(value); // Later data has no listener left and is discarded.
    };
    const listeners = {
      data(chunk) {
        try {
          if (!collector.add(chunk)) settle(resolve, TOO_LARGE);
        } catch (error) {
          settle(fail, error);
        }
      },
      end: () => settle(resolve, { bytes: collector.concat() }),
      error: () => settle(resolve, null),
      close: () => settle(resolve, null),
    };
    const timer = setTimeout(() => settle(resolve, TIMED_OUT), timeoutMs);
    for (const [name, listener] of Object.entries(listeners)) req.on(name, listener);
  });
}

// ---------------------------------------------------------------------------
// The checks both handlers share

/**
 * How the shared checks see one request.
 * @typedef {object} RequestSource
 * @property {unknown} method
 * @property {(name: string) => string[]} header every value of a lowercase header name
 * @property {(maxBodyBytes: number, timeoutMs: number) => object | null | Promise<object | null>} readBody
 */

function webSource(request) {
  return {
    method: request.method,
    header: name => {
      const value = request.headers.get(name);
      return value === null ? [] : [value];
    },
    readBody: (maxBodyBytes, timeoutMs) => readWebBody(request.body, maxBodyBytes, timeoutMs),
  };
}

function nodeSource(req) {
  return {
    method: req.method,
    header: name => {
      // req.headers alone would hide a repeated Authorization, Content-Type or Content-Length.
      const distinct = req.headersDistinct;
      const value = distinct ? distinct[name] : req.headers[name];
      return value === undefined ? [] : [value].flat();
    },
    readBody: (maxBodyBytes, timeoutMs) => readNodeBody(req, maxBodyBytes, timeoutMs),
  };
}

/** The value of a header sent exactly once, else null. */
function singleHeader(source, name) {
  const values = source.header(name);
  return values.length === 1 && typeof values[0] === "string" ? values[0] : null;
}

/** Validate the options and return `run(toSource, request)`, which resolves to a result or null and never rejects. */
function createIngress(options) {
  const {
    store, readDigests, onLog, allowedEnvironments, allowedAdapters, allowedPages, maxBodyBytes, requestTimeoutMs, commitTimeoutMs,
  } = readOptions(options);

  /** The rejection of a caller without a valid token, or null. */
  async function authenticate(source) {
    const { digests, reason } = await readDigests();
    if (reason) return unavailable("service_unavailable", { reason });
    const presented = AUTHORIZATION.exec(singleHeader(source, "authorization") ?? "")?.[1];
    if (presented !== undefined && matchesAny(await sha256(presented), digests)) return null;
    return reject(401, "unauthorized", { headers: { "WWW-Authenticate": "Bearer" } });
  }

  /** The rejection of headers that rule the request out before its body is read, or null. */
  function checkHeaders(source) {
    if (!JSON_CONTENT_TYPE.test(singleHeader(source, "content-type") ?? "")) return reject(415, "unsupported_media_type");
    const hasEncoding = source.header("content-encoding").length > 0;
    if (hasEncoding && singleHeader(source, "content-encoding")?.trim().toLowerCase() !== "identity") {
      return reject(415, "unsupported_content_encoding");
    }
    if (!isValidIdempotencyKey(singleHeader(source, "idempotency-key"))) return reject(400, "invalid_idempotency_key");
    if (source.header("content-length").length > 0) {
      const declaredLength = singleHeader(source, "content-length");
      if (declaredLength === null || !/^\d+$/.test(declaredLength)) return reject(400, "invalid_content_length");
      if (Number(declaredLength) > maxBodyBytes) return reject(413, "payload_too_large");
    }
    return null;
  }

  /** The rejection of a valid event this ingress is not configured to store, or null. */
  function checkPolicy(event) {
    if (!allowedEnvironments.has(event.environment)) return reject(403, "forbidden", { reason: "environment_not_allowed" });
    if (!allowedAdapters.has(event.adapter)) return reject(403, "forbidden", { reason: "adapter_not_allowed" });
    if (!allowedPages.has(event.page)) return reject(403, "forbidden", { reason: "page_not_allowed" });
    return null;
  }

  /** One commit as `{ status }`, or `{ storageReason }` when nobody confirmed that the event is stored. */
  async function commit(key, canonicalLine, event) {
    const controller = new AbortController();
    const attempt = async () => {
      const result = await store.commit(key, canonicalLine, event, { signal: controller.signal, timeoutMs: commitTimeoutMs });
      const status = result?.status;
      if (status === "created" || status === "duplicate" || status === "conflict") return { status };
      if (status !== "failed") return { storageReason: "invalid_result" };
      const { reason } = result;
      return { storageReason: typeof reason === "string" && REASON_CODE.test(reason) ? reason : "commit_failed" };
    };
    try {
      // Ends in time even if the store ignores its signal.
      return await withTimeout(attempt, commitTimeoutMs, { storageReason: "commit_timeout" }, () => controller.abort());
    } catch {
      return { storageReason: "commit_error" }; // The error's own text can hold a credential.
    }
  }

  /** The result of one request, or null when the client went away before sending it all. */
  async function respond(source) {
    if (source.method !== "POST") return reject(405, "method_not_allowed", { headers: { Allow: "POST" } });
    const refused = (await authenticate(source)) ?? checkHeaders(source);
    if (refused) return refused;

    const body = await source.readBody(maxBodyBytes, requestTimeoutMs);
    if (body === null) return null;
    if (body.rejection) return body.rejection;
    let given;
    try {
      given = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
    } catch {
      return reject(400, "invalid_json");
    }
    const check = validateAnalyticsEvent(given);
    if (!check.ok) return reject(400, "invalid_event", { reason: check.reason });
    // One key order, also inside `metrics` and `agent`, so that a store can compare lines: a retry may order its JSON differently.
    const event = canonicalizeAnalyticsEvent(given);
    const canonicalLine = serializeAnalyticsEvent(event);
    if (canonicalLine === null) return reject(400, "invalid_event", { reason: "invalid_event" });
    const forbidden = checkPolicy(event);
    if (forbidden) return forbidden;

    const key = singleHeader(source, "idempotency-key");
    const { status, storageReason } = await commit(key, canonicalLine, event);
    if (status === undefined) return unavailable("storage_unavailable", { storageReason });
    if (status === "conflict") return reject(409, "idempotency_conflict");
    // The only two responses that carry the key, which is what createHttpSink takes as the ACK.
    return {
      status: status === "created" ? 201 : 200,
      outcome: status,
      body: { ok: true, duplicate: status === "duplicate" },
      headers: { [IDEMPOTENCY_KEY_HEADER]: key },
    };
  }

  async function run(toSource, request) {
    const startedAt = performance.now();
    let method = "OTHER";
    let result;
    try {
      const source = toSource(request);
      if (source.method === "POST") method = "POST";
      result = await respond(source);
    } catch {
      result = INTERNAL_ERROR;
    }
    const { status = null, outcome, error = null, reason = null, storageReason = null } = result ?? { outcome: "aborted" };
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    callHook(onLog, Object.freeze({ method, status, outcome, error, reason, storageReason, durationMs }));
    return result;
  }

  return { run, maxBodyBytes };
}

/** The status, headers and body text of a result. Why the ingress itself failed is for the log only. */
function render({ status, outcome, error, reason, headers, body }) {
  const refusal = { ok: false, error, ...(outcome === "rejected" && reason ? { reason } : {}) };
  return { status, headers: { ...BASE_HEADERS, ...headers }, text: JSON.stringify(body ?? refusal) };
}

// ---------------------------------------------------------------------------
// Handlers

/**
 * Where the ingress puts its events.
 *
 * commit() gets a valid key, the event from serializeAnalyticsEvent() and the validated
 * event, both in canonical key order and with `metrics` and `agent` if they were
 * sent, after every check has passed. The event is a marque.response.v1, a
 * marque.agent_observation.v1, which has no `reader`, or a marque.action.v1, which
 * has no `result` or `reason` and whose `reader` can be null. Tell them apart by
 * `schema`. It resolves to "created" or "duplicate" only once the event is durable:
 * these become the ACK, after which the sender forgets the event. "conflict" means
 * the key already belongs to another event. Anything else is a 503, so the sender
 * retries with the same key. That includes a commit that takes longer than
 * `timeoutMs`, which may still succeed later.
 *
 * A store that cannot keep a schema must fail, never drop or convert the event.
 * createPostgresQueue() refuses marque.action.v1 as "unsupported_event".
 *
 * A failure can name a `reason`, a fixed lowercase code such as "db_timeout". It
 * is logged but never sent, so it must not be built from the event or an error.
 * @typedef {object} IngressStore
 * @property {(key: string, canonicalLine: string, event: object, options: { signal: AbortSignal, timeoutMs: number }) =>
 *   Promise<{ status: "created" | "duplicate" | "conflict" } | { status: "failed", reason?: string }>} commit
 */

/**
 * @typedef {object} IngressOptions
 * @property {IngressStore} store
 * @property {string | string[] | (() => string | string[] | null | undefined)} token the ingest-only
 *   bearer token, up to 16 of them while rotating, or a function read for each request. A function that
 *   gives no valid token refuses every request with a 503
 * @property {Iterable<string>} allowedEnvironments array or Set of "production" and "test"
 * @property {Iterable<string>} allowedAdapters array or Set of EVENT_ADAPTERS
 * @property {Iterable<string>} allowedPages array or Set of exact page IDs, as the events carry them
 * @property {number} [maxBodyBytes]
 * @property {number} [requestTimeoutMs] limit for receiving one request body
 * @property {number} [commitTimeoutMs] limit for one store.commit()
 * @property {(entry: Readonly<{ method: "POST" | "OTHER", status: number | null,
 *   outcome: "created" | "duplicate" | "rejected" | "failed" | "aborted", error: string | null,
 *   reason: string | null, storageReason: string | null, durationMs: number }>) => unknown} [onLog]
 */

/**
 * An ingress for hosts that serve Web requests. Throws a TypeError on a bad
 * configuration, whose fixed message never quotes a value. The handler itself
 * always resolves to a response.
 * @param {IngressOptions} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createAnalyticsIngressHandler(options) {
  const { run } = createIngress(options);
  return async function analyticsIngress(request) {
    const { status, headers, text } = render((await run(webSource, request)) ?? ABORTED);
    return new Response(text, { status, headers });
  };
}

/** Whether Node can discard the rest of the request cheaply and reuse the connection. */
function canKeepAlive(req, status, maxBodyBytes) {
  if (status === 408) return false;
  if (req.complete) return true;
  return req.headers["transfer-encoding"] === undefined && Number(req.headers["content-length"] ?? 0) <= maxBodyBytes;
}

/**
 * The same ingress for Node's http server, Express and Vercel Node functions.
 * It also refuses repeated headers, which Node would otherwise drop or join.
 *
 * Mount it before any body parser, so that `maxBodyBytes` and `requestTimeoutMs`
 * apply to the network. A body that was already read is still checked against
 * `maxBodyBytes`. It is taken from `req.rawBody`, a string or bytes, or else from
 * `req.body`, as bytes or a parsed value. The promise never rejects.
 * @param {IngressOptions} options
 * @returns {(req: object, res: object) => Promise<void>} for http.IncomingMessage and http.ServerResponse
 */
export function createNodeIngressHandler(options) {
  const { run, maxBodyBytes } = createIngress(options);
  return async function nodeAnalyticsIngress(req, res) {
    // A client can disconnect at any point. Without a listener that error would be uncaught.
    callHook(() => {
      req.on("error", noop);
      res.on("error", noop);
    });
    const result = await run(nodeSource, req);
    if (result === null) return;
    callHook(() => {
      if (res.destroyed || res.writableEnded || res.headersSent) return;
      const { status, headers, text } = render(result);
      res.writeHead(status, {
        ...headers,
        "Content-Length": new TextEncoder().encode(text).byteLength,
        ...(canKeepAlive(req, status, maxBodyBytes) ? {} : { Connection: "close" }),
      });
      res.end(text);
    });
  };
}
