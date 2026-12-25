// An opt-in event sink that POSTs each event, a marque.response.v1, a
// marque.agent_observation.v1 or a marque.action.v1, to a collector you run.
// Standard Web APIs only.
// Best-effort delivery with bounded retries and no durable local queue: an event
// is lost in a long outage or when waitUntil work ends early, and duplicated when
// an ACK is lost.
// The sink never throws and its promise never rejects. No URL, credential,
// header, body or error text reaches an error or diagnostic.
import { serializeAnalyticsEvent } from "./schema.mjs";

export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";

export const HTTP_SINK_DEFAULTS = Object.freeze({
  timeoutMs: 3_000,
  maxRetries: 2,
  maxTotalMs: 10_000,
  baseDelayMs: 200,
  maxDelayMs: 2_000,
});

/** Inclusive bounds of each numeric option. */
const LIMITS = Object.freeze({
  timeoutMs: [1, 30_000],
  maxRetries: [0, 5],
  maxTotalMs: [1, 60_000],
  baseDelayMs: [0, 30_000],
  maxDelayMs: [0, 30_000],
});

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,128}$/;
// Visible ASCII: no space, tab, CR, LF or other control character.
const BEARER_TOKEN = /^[\x21-\x7e]{1,4096}$/;
// The URL parser silently drops or rewrites these.
const UNSAFE_URL_CHARS = /[\\\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const ACK_STATUSES = new Set([200, 201, 204]);
/** Temporary failures and their reason codes. 408: the collector gave up waiting for the request. */
const RETRYABLE_STATUSES = new Map([
  [408, "timeout"], [429, "rate_limited"],
  [500, "server_error"], [502, "server_error"], [503, "server_error"], [504, "server_error"],
]);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = `(?<month>${MONTHS.join("|")})`;
const TIME = "(?<hour>\\d{2}):(?<minute>\\d{2}):(?<second>\\d{2})";
// The three HTTP-date forms of RFC 9110 section 5.6.7, all in UTC.
const HTTP_DATES = [
  new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\\d{2}) ${MONTH} (?<year>\\d{4}) ${TIME} GMT$`),
  new RegExp(`^(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day, (?<day>\\d{2})-${MONTH}-(?<year>\\d{2}) ${TIME} GMT$`),
  new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ${MONTH} (?<day>[ \\d]\\d) ${TIME} (?<year>\\d{4})$`),
];

const noop = () => undefined;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidIdempotencyKey(value) {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidBearerToken(value) {
  return typeof value === "string" && BEARER_TOKEN.test(value);
}

/** Epoch milliseconds of an HTTP-date, or null. Date.parse() would accept far more, some of it as local time. */
function parseHttpDate(text, nowMs) {
  const fields = HTTP_DATES.map(form => form.exec(text)?.groups).find(Boolean);
  if (!fields) return null;
  const [day, hour, minute, second] = [fields.day, fields.hour, fields.minute, fields.second].map(Number);
  let year = Number(fields.year);
  if (fields.year.length === 2) {
    // RFC 9110: a two-digit year more than 50 years ahead means the past century.
    const thisYear = new Date(nowMs).getUTCFullYear();
    year += thisYear - (thisYear % 100);
    if (year > thisYear + 50) year -= 100;
  }
  if (hour > 23 || minute > 59 || second > 60) return null; // 60 is a leap second
  const month = MONTHS.indexOf(fields.month);
  // Reject days that Date rolls over, such as February 30.
  if (new Date(Date.UTC(year, month, day)).getUTCDate() !== day) return null;
  const ms = Date.UTC(year, month, day, hour, minute, second);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The delay a Retry-After header asks for (RFC 9110 section 10.2.3).
 * @param {unknown} value whole seconds or an HTTP-date
 * @param {number} [nowMs]
 * @returns {number | null} milliseconds, or null when missing or malformed
 */
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000;
    return Number.isSafeInteger(ms) ? ms : Number.MAX_SAFE_INTEGER;
  }
  const at = parseHttpDate(text, nowMs);
  return at === null ? null : Math.max(0, at - nowMs);
}

/** The normalized URL to POST to, or null when it is not an allowed collector URL. */
function parseCollectorUrl(raw, allowLoopbackHttp) {
  if (typeof raw === "string") {
    if (UNSAFE_URL_CHARS.test(raw) || raw !== raw.trim()) return null;
  } else if (!(raw instanceof URL)) {
    return null;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null; // the parser's error message quotes the URL
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.href.includes("#")) return null; // also an empty fragment, which url.hash hides
  const isLoopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  return url.protocol === "https:" || (allowLoopbackHttp && isLoopbackHttp) ? url.href : null;
}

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

/** Read a runtime setting as `{ value }`, or as `{ reason }` when it is unusable. */
function readSetting(getter, parse, missingReason, invalidReason) {
  try {
    const raw = contain(getter());
    if (raw === undefined || raw === null || raw === "") return { reason: missingReason };
    const value = parse(raw);
    return value === null ? { reason: invalidReason } : { value };
  } catch {
    return { reason: invalidReason };
  }
}

/** A random UUID, or null without a cryptographic source. Never Math.random(): keys must not collide. */
function randomIdempotencyKey() {
  const source = globalThis.crypto;
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  if (typeof source?.getRandomValues !== "function") return null;
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

/** Release the connection. The body is never read, and nothing waits for the cancellation. */
function discardBody(response) {
  callHook(() => response?.body?.cancel?.());
}

const permanent = (reason, status) => ({ reason, status, retryable: false, retryAfterMs: null });
const transient = (reason, status = null, retryAfterMs = null) => ({ reason, status, retryable: true, retryAfterMs });

/** What one response means for the delivery. `ackKey` is the key an ACK must echo, or null for any. */
function classifyResponse(response, ackKey, nowMs) {
  if (response === null || typeof response !== "object") return transient("network_error");
  const { status: rawStatus, type } = response;
  const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null;
  if (type === "opaqueredirect" || (status >= 300 && status <= 399)) {
    return permanent("redirect_not_allowed", status >= 300 && status <= 399 ? status : null);
  }
  const header = name => callHook(() => response.headers?.get?.(name));
  if (ACK_STATUSES.has(status)) {
    // A login page or a catch-all route also answers 200. Only a collector echoes the key.
    const confirmed = ackKey === null || header(IDEMPOTENCY_KEY_HEADER) === ackKey;
    return permanent(confirmed ? "ack" : "unconfirmed_ack", status);
  }
  if (RETRYABLE_STATUSES.has(status)) {
    return transient(RETRYABLE_STATUSES.get(status), status, parseRetryAfter(header("Retry-After"), nowMs));
  }
  if (status === 401 || status === 403) return permanent("auth_failed", status);
  if (status >= 500) return permanent("permanent_server_error", status);
  if (status >= 400) return permanent("client_error", status);
  return permanent("unconfirmed_status", status); // for example 202: accepted, but not stored
}

/** Classify a thrown error by name only. Its message and stack can hold the URL. */
function classifyError(error) {
  return transient(callHook(() => error?.name) === "TimeoutError" ? "timeout" : "network_error");
}

function optionalFunction(options, name) {
  const value = options[name];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "function") throw new TypeError(`marque: HTTP sink option "${name}" must be a function`);
  return value;
}

function booleanOption(options, name, fallback) {
  const value = options[name] === undefined ? fallback : options[name];
  if (typeof value !== "boolean") throw new TypeError(`marque: HTTP sink option "${name}" must be a boolean`);
  return value;
}

function integerOption(options, name) {
  const value = options[name] === undefined ? HTTP_SINK_DEFAULTS[name] : options[name];
  const [min, max] = LIMITS[name];
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`marque: HTTP sink option "${name}" must be an integer from ${min} to ${max}`);
  }
  return value;
}

/**
 * A sink that POSTs each valid event, as unwrapped JSON, to an HTTPS collector.
 * One sink takes marque.response.v1, marque.agent_observation.v1 and
 * marque.action.v1 events alike. The collector tells them apart by `schema`.
 *
 * Unlike the other sink factories it throws on a bad configuration. The message
 * is fixed and never quotes the URL or the token. Pass `url` and `token` as
 * functions to read them for each delivery: a missing value then fails that
 * delivery, not your deployment.
 *
 * The sink resolves to a frozen diagnostic and never rejects. Each event gets one
 * random Idempotency-Key, which its retries reuse. It counts as delivered only on
 * a 200, 201 or 204 whose own Idempotency-Key header echoes that key. A durable
 * queue passes its stored key per call, so that a redelivery reuses it too.
 *
 * Aborting a call's `signal` ends that delivery at once, during a request or a
 * wait, with the retryable reason "aborted". The collector may still have stored
 * the event, so redeliver it under the same key. An answer that already arrived
 * stands. A `signal` that is not an AbortSignal is ignored.
 * @param {object} options
 * @param {string | URL | (() => string | URL)} options.url HTTPS, with no credentials or fragment
 * @param {string | (() => string | null | undefined)} options.token bearer token
 * @param {boolean} [options.allowLoopbackHttp] also allow http: to 127.0.0.1, localhost and [::1]
 * @param {boolean} [options.requireAckHeader] default true; false accepts the status alone
 * @param {number} [options.timeoutMs] limit for one attempt
 * @param {number} [options.maxRetries] attempts after the first
 * @param {number} [options.maxTotalMs] limit for all attempts and the waits between them
 * @param {number} [options.baseDelayMs] first backoff, doubled for each retry
 * @param {number} [options.maxDelayMs] backoff cap, at least baseDelayMs
 * @param {(diagnostic: object) => unknown} [options.onResult] every delivery
 * @param {(diagnostic: object) => unknown} [options.onSuccess] delivered events
 * @param {(diagnostic: object) => unknown} [options.onError] failed deliveries
 * @param {typeof fetch} [options.fetch]
 * @param {() => number} [options.now] epoch milliseconds
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @param {() => number} [options.random] backoff jitter, from 0 to 1
 * @param {() => string | null} [options.generateIdempotencyKey]
 * @returns {(event: object, options?: { waitUntil?: Function, idempotencyKey?: string, signal?: AbortSignal }) => Promise<object>}
 */
export function createHttpSink(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: HTTP sink options must be an object");
  const { url, token } = options;
  const allowLoopbackHttp = booleanOption(options, "allowLoopbackHttp", false);
  const requireAckHeader = booleanOption(options, "requireAckHeader", true);

  const parseUrl = raw => parseCollectorUrl(raw, allowLoopbackHttp);
  const parseToken = raw => (isValidBearerToken(raw) ? raw : null);
  const fixedUrl = typeof url === "function" ? null : parseUrl(url);
  if (typeof url !== "function" && fixedUrl === null) {
    throw new TypeError('marque: HTTP sink option "url" must be an https: URL without credentials or a fragment, or a function');
  }
  if (typeof token !== "function" && !isValidBearerToken(token)) {
    throw new TypeError('marque: HTTP sink option "token" must be visible ASCII without spaces, or a function');
  }
  const readUrl = typeof url === "function" ? url : () => fixedUrl;
  const readToken = typeof token === "function" ? token : () => token;

  const timeoutMs = integerOption(options, "timeoutMs");
  const maxRetries = integerOption(options, "maxRetries");
  const maxTotalMs = integerOption(options, "maxTotalMs");
  const baseDelayMs = integerOption(options, "baseDelayMs");
  const maxDelayMs = integerOption(options, "maxDelayMs");
  if (maxDelayMs < baseDelayMs) {
    throw new TypeError('marque: HTTP sink option "maxDelayMs" must be at least "baseDelayMs"');
  }

  const onResult = optionalFunction(options, "onResult");
  const onSuccess = optionalFunction(options, "onSuccess");
  const onError = optionalFunction(options, "onError");
  // The default looks fetch up per call and keeps its receiver, which Workers require.
  const fetchFn = optionalFunction(options, "fetch") ?? ((input, init) => globalThis.fetch(input, init));
  const now = optionalFunction(options, "now") ?? (() => Date.now());
  const sleep = optionalFunction(options, "sleep");
  const random = optionalFunction(options, "random") ?? (() => Math.random());
  const generateKey = optionalFunction(options, "generateIdempotencyKey") ?? randomIdempotencyKey;

  const safeNow = () => {
    const ms = callHook(now);
    return Number.isFinite(ms) ? ms : Date.now();
  };

  /** Equal jitter: from half to all of the capped exponential delay. */
  const backoffMs = attempt => {
    const cap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
    const sample = callHook(random);
    const jitter = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 1;
    return Math.floor((0.5 + 0.5 * jitter) * cap);
  };

  /** One request. Ends within `limitMs`, or on `signal`, even if fetch ignores its abort signal. */
  async function attemptDelivery(target, headers, body, ackKey, limitMs, signal) {
    if (signal?.aborted) return transient("aborted"); // its event has already fired
    let timer;
    let onAbort;
    let stoppedReason = null;
    try {
      const controller = new AbortController();
      const stop = new Promise(resolve => {
        const end = reason => {
          stoppedReason ??= reason;
          resolve(null);
          controller.abort();
        };
        timer = setTimeout(end, limitMs, "timeout");
        onAbort = () => end("aborted");
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      const exchange = async () => {
        const response = await fetchFn(target, { method: "POST", headers, body, redirect: "manual", signal: controller.signal });
        try {
          return stoppedReason ? null : classifyResponse(response, ackKey, safeNow());
        } finally {
          discardBody(response); // One that arrives after the stop still holds a connection.
        }
      };
      return (await Promise.race([exchange(), stop])) ?? transient(stoppedReason);
    } catch (error) {
      return stoppedReason ? transient(stoppedReason) : classifyError(error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Wait before a retry, or until `signal` aborts, even if the sleep hook hangs. */
  const waitToRetry = (delayMs, signal) => new Promise(resolve => {
    if (signal?.aborted) return resolve(); // its event has already fired
    let timer;
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    signal?.addEventListener("abort", done, { once: true });
    if (!sleep) timer = setTimeout(done, delayMs);
    // A broken sleep hook only loses the wait: attempts stay bounded.
    else (async () => sleep(delayMs))().then(done, done);
    return undefined;
  });

  async function deliver(event, callOptions) {
    const startedAt = safeNow();
    const elapsedMs = () => Math.max(0, safeNow() - startedAt);
    let attempts = 0;
    let idempotencyKey = null;

    /** Report the outcome. Every field is a fixed code, a number or the random key. */
    const finish = ({ reason, status, retryable, retryAfterMs }) => {
      const ok = reason === "ack";
      const diagnostic = Object.freeze({
        ok,
        outcome: ok ? "delivered" : "failed",
        reason,
        status,
        attempts,
        retries: Math.max(0, attempts - 1),
        retryable,
        durationMs: Math.round(elapsedMs()),
        idempotencyKey,
        retryAfterMs,
      });
      for (const callback of [onResult, ok ? onSuccess : onError]) {
        if (callback) callHook(callback, diagnostic);
      }
      return diagnostic;
    };

    const body = callHook(serializeAnalyticsEvent, event) ?? null;
    if (body === null) return finish(permanent("invalid_event", null));
    const target = readSetting(readUrl, parseUrl, "missing_url", "invalid_url");
    if (target.reason) return finish(permanent(target.reason, null));
    const bearer = readSetting(readToken, parseToken, "missing_token", "invalid_token");
    if (bearer.reason) return finish(permanent(bearer.reason, null));
    // Random, not derived from the event: two real visits can be byte-identical.
    // A caller's bad key fails: replacing it would let a redelivery count twice.
    const key = callHook(() => {
      const given = callOptions?.idempotencyKey;
      return given === undefined ? generateKey() : given;
    });
    if (!isValidIdempotencyKey(key)) return finish(permanent("idempotency_key_unavailable", null));
    idempotencyKey = key;
    const given = callHook(() => callOptions?.signal);
    // Reading `aborted` throws on an object that only inherits from AbortSignal.
    const signal = callHook(() => given instanceof AbortSignal && typeof given.aborted === "boolean") ? given : undefined;

    let result = transient("budget_exhausted");
    for (;;) {
      const remainingMs = maxTotalMs - elapsedMs();
      if (signal?.aborted) return finish(transient("aborted"));
      if (remainingMs <= 0) return finish(result);
      attempts += 1;
      const headers = {
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json",
        Authorization: `Bearer ${bearer.value}`,
        [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
      };
      const ackKey = requireAckHeader ? idempotencyKey : null;
      result = await attemptDelivery(target.value, headers, body, ackKey, Math.min(timeoutMs, remainingMs), signal);
      // A final answer stands even if the signal aborted since: a confirmed event must not be sent again.
      if (!result.retryable || result.reason === "aborted" || attempts > maxRetries) return finish(result);
      if (signal?.aborted) return finish(transient("aborted"));

      const budgetMs = maxTotalMs - elapsedMs();
      if (budgetMs <= 0) return finish(result); // the attempt used up the budget, not Retry-After
      const delayMs = result.retryAfterMs ?? backoffMs(attempts);
      if (delayMs >= budgetMs) {
        // Never retry sooner than the collector asked, or sleep past the budget.
        return finish(result.retryAfterMs === null ? result : { ...result, reason: "retry_after_exceeds_budget" });
      }
      await waitToRetry(delayMs, signal); // The next round checks the signal first.
    }
  }

  return async function httpSink(event, callOptions) {
    const delivery = deliver(event, callOptions);
    // Only a direct call has options: a collector registers the returned promise itself.
    callHook(() => {
      if (typeof callOptions?.waitUntil === "function") return callOptions.waitUntil(delivery.then(noop, noop));
      return undefined;
    });
    return delivery;
  };
}
