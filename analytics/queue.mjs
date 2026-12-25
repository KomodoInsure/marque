// Durable delivery of marque.response.v1, marque.agent_observation.v1 and
// marque.action.v1 events through a queue you run: a versioned envelope that
// carries any of them, a producer sink, a delivery helper for push consumers such
// as Lambda, and a polling worker.
// Standard Web APIs only. The queue itself is injected as a small driver, such as
// ./redis.mjs.
//
// Delivery is at least once. The envelope stores one Idempotency-Key, which every
// redelivery reuses, so the collector can drop repeats. An item leaves the queue
// only after an explicit `{ ok: true }` for its delivery or its dead letter.
// No URL, credential, header, body or error text reaches an error or diagnostic.
import { canonicalizeAnalyticsEvent, formatTimestamp, validateAnalyticsEvent } from "./schema.mjs";

export const QUEUE_ENVELOPE_SCHEMA = "marque.queue.v1";

export const QUEUE_ENVELOPE_KEYS = Object.freeze(["schema", "idempotencyKey", "enqueuedAt", "event"]);

/** UTF-8 bytes of one serialized envelope. */
export const MAX_QUEUE_ENVELOPE_BYTES = 4096;

export const QUEUE_SINK_DEFAULTS = Object.freeze({
  timeoutMs: 2_000,
  maxRetries: 0,
  maxTotalMs: 5_000,
  baseDelayMs: 100,
  maxDelayMs: 1_000,
});

export const QUEUE_DELIVERER_DEFAULTS = Object.freeze({
  maxDeliveries: 5,
  defaultRetryDelayMs: 1_000,
  maxRetryDelayMs: 60_000,
  concurrency: 1,
});

export const QUEUE_WORKER_DEFAULTS = Object.freeze({
  batchSize: 10,
  concurrency: 1,
  waitTimeMs: 1_000,
  claimIdleMs: 30_000,
  claimIntervalMs: 5_000,
  maxDeliveries: 5,
  defaultRetryDelayMs: 1_000,
  maxRetryDelayMs: 60_000,
  deferDelayMs: 5_000,
  emptyPollDelayMs: 50,
  errorBackoffMs: 500,
  maxBackoffMs: 10_000,
  stopOnDefer: false,
});

export const QUEUE_PRODUCER_REASONS = Object.freeze([
  "enqueued",
  "invalid_event",
  "idempotency_key_unavailable",
  "queue_timeout",
  "queue_overloaded",
  "queue_auth_failed",
  "queue_misconfigured",
  "queue_rejected",
  "queue_unavailable",
  "queue_unconfirmed_ack",
  "queue_error",
]);

export const DELIVERY_ACTIONS = Object.freeze(["ack", "retry", "defer", "dead_letter"]);

/** 4xx statuses that condemn the item itself. Any other 4xx points at the setup. */
export const POISON_CLIENT_STATUSES = Object.freeze([400, 409, 413, 415]);

/** Inclusive bounds of each numeric option. */
const HOUR_MS = 3_600_000;
const SINK_LIMITS = Object.freeze({
  timeoutMs: [1, 30_000],
  maxRetries: [0, 5],
  maxTotalMs: [1, 60_000],
  baseDelayMs: [0, 30_000],
  maxDelayMs: [0, 30_000],
});
const CONSUMER_LIMITS = Object.freeze({
  batchSize: [1, 1_000],
  concurrency: [1, 32],
  waitTimeMs: [0, 30_000],
  claimIdleMs: [1, 24 * HOUR_MS],
  claimIntervalMs: [1, 24 * HOUR_MS],
  leaseMs: [1, 24 * HOUR_MS],
  maxDeliveries: [1, 1_000],
  defaultRetryDelayMs: [0, 12 * HOUR_MS],
  maxRetryDelayMs: [0, 12 * HOUR_MS],
  deferDelayMs: [0, HOUR_MS],
  emptyPollDelayMs: [0, 60_000],
  errorBackoffMs: [0, HOUR_MS],
  maxBackoffMs: [0, HOUR_MS],
});

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{8,128}$/; // the same contract as the HTTP sink
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const MESSAGE_ID = /^[\x21-\x7e]{1,128}$/;
const DRIVER_NAME = /^[a-z0-9._-]{1,32}$/;
/** The shape of a reason code. It cannot hold a URL, header or message. */
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;

const RETRYABLE_REASONS = new Set(["queue_timeout", "queue_overloaded", "queue_unavailable", "queue_error"]);
/** Statuses the HTTP sink accepts as an ACK. */
const ACK_STATUSES = new Set([200, 201, 204]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"]);
const UNAVAILABLE_CODES = new Set([
  "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET",
]);

/** Retry times one worker remembers. Beyond that, the periodic claim finds the item. */
const MAX_TRACKED_RETRIES = 1_000;

const noop = () => undefined;

// --- Helpers -------------------------------------------------------------------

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

/** Read one property of an untrusted value. */
const read = (value, name) => callHook(() => value?.[name]);

/** Call an asynchronous hook and wait for it. A failure gives undefined. */
async function settleHook(hook, ...args) {
  try {
    return await hook(...args);
  } catch {
    return undefined;
  }
}

const safeCode = (value, fallback) => (typeof value === "string" && REASON_CODE.test(value) ? value : fallback);
const isMessageId = value => typeof value === "string" && value !== "";

/** A clock from `now`, falling back to the system's when the hook is broken. */
function createClock(now) {
  return () => {
    const ms = now ? callHook(now) : undefined;
    return Number.isFinite(ms) ? ms : Date.now();
  };
}

/** Exponential delay for the nth try, counted from 1. */
const exponential = (baseMs, n, maxMs) => Math.min(maxMs, baseMs * 2 ** Math.min(20, n - 1));

/** Checked access to a factory's options. The messages are fixed and never quote a value. */
function optionReader(label, options, defaults, limits) {
  if (options === null || typeof options !== "object") throw new TypeError(`marque: ${label} options must be an object`);
  const fail = (name, rule) => {
    throw new TypeError(`marque: ${label} option "${name}" must be ${rule}`);
  };
  const integer = (name, fallback = defaults[name]) => {
    const value = options[name] === undefined ? fallback : options[name];
    const [min, max] = limits[name];
    if (!Number.isSafeInteger(value) || value < min || value > max) fail(name, `an integer from ${min} to ${max}`);
    return value;
  };
  return {
    fail,
    integer,
    /** Like integer(), but null is allowed and turns the feature off. */
    nullableInteger(name, fallback = defaults[name]) {
      const value = options[name] === undefined ? fallback : options[name];
      return value === null ? null : integer(name, fallback);
    },
    boolean(name, fallback) {
      const value = options[name] === undefined ? fallback : options[name];
      if (typeof value !== "boolean") fail(name, "a boolean");
      return value;
    },
    function(name) {
      const value = options[name];
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "function") fail(name, "a function");
      return value;
    },
    signal(name) {
      const value = options[name];
      if (value === undefined || value === null) return undefined;
      if (!(value instanceof AbortSignal)) fail(name, "an AbortSignal");
      return value;
    },
  };
}

/**
 * The same contract as isValidIdempotencyKey() in ./http.mjs, which this module
 * does not load.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidIdempotencyKey(value) {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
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

/**
 * A reason for a thrown error, from its name and code only. The message and
 * stack are never read: they can hold URLs and credentials. A driver can throw an
 * error whose `code` is one of QUEUE_PRODUCER_REASONS.
 */
function classifyThrown(error) {
  const [name, code] = [read(error, "name"), read(error, "code")];
  if (code !== "enqueued" && QUEUE_PRODUCER_REASONS.includes(code)) return code;
  if (name === "TimeoutError" || name === "AbortError" || TIMEOUT_CODES.has(code)) return "queue_timeout";
  return UNAVAILABLE_CODES.has(code) ? "queue_unavailable" : "queue_error";
}

// --- Envelope ------------------------------------------------------------------

function buildEnvelope(event, idempotencyKey, enqueuedAt) {
  return { schema: QUEUE_ENVELOPE_SCHEMA, idempotencyKey, enqueuedAt: formatTimestamp(enqueuedAt), event };
}

/** The caller's key, else a generated one. An unusable key gives null and is never replaced. */
function resolveKey(options, generate) {
  const key = callHook(() => {
    const given = options?.idempotencyKey;
    return given === undefined ? generate() : given;
  });
  return isValidIdempotencyKey(key) ? key : null;
}

/**
 * Wrap one event for a queue. The key is created here, once, and stays with the
 * item for every redelivery.
 * @param {object} event a valid marque.response.v1, marque.agent_observation.v1 or
 *   marque.action.v1 event
 * @param {object} [options]
 * @param {string} [options.idempotencyKey] an unusable key gives null, not a new key
 * @param {() => string} [options.generateIdempotencyKey]
 * @param {Date | number | string} [options.enqueuedAt] defaults to `now`
 * @param {() => number} [options.now] epoch milliseconds
 * @returns {{ schema: string, idempotencyKey: string, enqueuedAt: string, event: object } | null}
 */
export function createQueueEnvelope(event, options) {
  const clone = canonicalizeAnalyticsEvent(event);
  if (clone === null) return null;
  const generate = read(options, "generateIdempotencyKey");
  const key = resolveKey(options, typeof generate === "function" ? generate : randomIdempotencyKey);
  if (key === null) return null;
  const now = read(options, "now");
  return buildEnvelope(clone, key, read(options, "enqueuedAt") ?? (typeof now === "function" ? createClock(now)() : undefined));
}

const invalid = reason => ({ ok: false, reason });

function isTimestamp(value) {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  // Reject impossible dates and those Date rolls over, such as February 30.
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && `${date.toISOString().slice(0, 19)}Z` === value;
}

/**
 * Strict contract check. Never throws; the reason is a fixed code that never
 * carries the offending value.
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateQueueEnvelope(value) {
  try {
    if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
      return invalid("not_plain_object");
    }
    const isOwnField = key => Object.prototype.propertyIsEnumerable.call(value, key);
    if (Reflect.ownKeys(value).length !== QUEUE_ENVELOPE_KEYS.length || !QUEUE_ENVELOPE_KEYS.every(isOwnField)) {
      return invalid("invalid_keys");
    }
    if (value.schema !== QUEUE_ENVELOPE_SCHEMA) return invalid("invalid_schema");
    if (!isValidIdempotencyKey(value.idempotencyKey)) return invalid("invalid_idempotency_key");
    if (!isTimestamp(value.enqueuedAt)) return invalid("invalid_enqueued_at");
    if (!validateAnalyticsEvent(value.event).ok) return invalid("invalid_event");
    return { ok: true };
  } catch {
    return invalid("not_plain_object");
  }
}

/** Validate, then return a copy in canonical key order that is itself valid. */
function canonicalEnvelope(value) {
  const check = validateQueueEnvelope(value);
  if (!check.ok) return check;
  try {
    const envelope = Object.fromEntries(QUEUE_ENVELOPE_KEYS.map(key => [key, value[key]]));
    envelope.event = canonicalizeAnalyticsEvent(envelope.event);
    const recheck = validateQueueEnvelope(envelope);
    return recheck.ok ? { ok: true, envelope } : recheck;
  } catch {
    return invalid("not_plain_object");
  }
}

/** A string is never shorter in UTF-8 bytes than in UTF-16 units, so a huge one is not encoded. */
const exceedsEnvelopeLimit = text =>
  text.length > MAX_QUEUE_ENVELOPE_BYTES || new TextEncoder().encode(text).byteLength > MAX_QUEUE_ENVELOPE_BYTES;

/**
 * The JSON text of an envelope in canonical key order, or null when it is invalid
 * or larger than MAX_QUEUE_ENVELOPE_BYTES.
 * @param {unknown} envelope
 * @returns {string | null}
 */
export function serializeQueueEnvelope(envelope) {
  const result = canonicalEnvelope(envelope);
  if (!result.ok) return null;
  const text = JSON.stringify(result.envelope);
  return exceedsEnvelopeLimit(text) ? null : text;
}

/**
 * Read a queue item: JSON text, or the object a client already parsed. The size
 * is checked before the text is parsed. Never throws.
 * @param {unknown} input
 * @returns {{ ok: true, envelope: object } | { ok: false, reason: string }}
 */
export function parseQueueEnvelope(input) {
  if (typeof input === "string") {
    if (exceedsEnvelopeLimit(input)) return invalid("payload_too_large");
    let value;
    try {
      value = JSON.parse(input);
    } catch {
      return invalid("invalid_json"); // the parser's error message quotes the text
    }
    return canonicalEnvelope(value);
  }
  const isPlain = callHook(() => input !== null && typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype);
  if (isPlain !== true) return invalid("invalid_payload");
  // Undefined when it cannot be serialized: validation then says why.
  const text = callHook(() => JSON.stringify(input));
  if (typeof text === "string" && exceedsEnvelopeLimit(text)) return invalid("payload_too_large");
  return canonicalEnvelope(input);
}

// --- Producer ------------------------------------------------------------------

const failure = (reason, retryable = RETRYABLE_REASONS.has(reason)) => ({ ok: false, reason, retryable, messageId: null });

/** What a driver's return value means. Only an exact `ok: true` proves the item was stored. */
function classifyEnqueue(result) {
  const ok = read(result, "ok");
  if (ok === true) {
    const messageId = read(result, "messageId");
    const isPrintable = typeof messageId === "string" && MESSAGE_ID.test(messageId);
    return { ok: true, reason: "enqueued", retryable: false, messageId: isPrintable ? messageId : null };
  }
  if (ok !== false) return failure("queue_unconfirmed_ack");
  const [given, retryable] = [read(result, "reason"), read(result, "retryable")];
  const reason = given !== "enqueued" && QUEUE_PRODUCER_REASONS.includes(given) ? given : "queue_error";
  return typeof retryable === "boolean" ? failure(reason, retryable) : failure(reason);
}

/**
 * A sink that stores each valid event, of any schema, in a durable queue. Pass it to
 * createAnalyticsCollector() as `onEvent`, or call it yourself.
 *
 * It throws on a bad configuration, with a fixed message. The sink itself never
 * throws or rejects: it resolves to a frozen diagnostic. An event counts as
 * enqueued only when the driver resolves to an object with `ok: true`. Anything
 * else, including undefined, fails as `queue_unconfirmed_ack`.
 * @param {object} options
 * @param {{ name?: string, enqueue: Function }} options.queue driver; `enqueue(
 *   { envelope, body, idempotencyKey }, { signal, timeoutMs })` resolves to
 *   `{ ok: true, messageId? }` or `{ ok: false, reason?, retryable? }`
 * @param {number} [options.timeoutMs] limit for one attempt
 * @param {number} [options.maxRetries] attempts after the first
 * @param {number} [options.maxTotalMs] limit for all attempts and the waits between them
 * @param {number} [options.baseDelayMs] first backoff, doubled for each retry
 * @param {number} [options.maxDelayMs] backoff cap, at least baseDelayMs
 * @param {(diagnostic: object) => unknown} [options.onResult] every event
 * @param {(diagnostic: object) => unknown} [options.onSuccess] stored events
 * @param {(diagnostic: object) => unknown} [options.onError] events that were not stored
 * @param {() => number} [options.now] epoch milliseconds
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @param {() => number} [options.random] backoff jitter, from 0 to 1
 * @param {() => string | null} [options.generateIdempotencyKey]
 * @returns {(event: object, options?: { waitUntil?: Function, idempotencyKey?: string }) => Promise<object>}
 */
export function createQueueSink(options) {
  const option = optionReader("queue sink", options, QUEUE_SINK_DEFAULTS, SINK_LIMITS);
  const { queue } = options;
  if (queue === null || typeof queue !== "object" || typeof queue.enqueue !== "function") {
    option.fail("queue", "an object with an enqueue function");
  }
  const timeoutMs = option.integer("timeoutMs");
  const maxRetries = option.integer("maxRetries");
  const maxTotalMs = option.integer("maxTotalMs");
  const baseDelayMs = option.integer("baseDelayMs");
  const maxDelayMs = option.integer("maxDelayMs");
  if (maxDelayMs < baseDelayMs) option.fail("maxDelayMs", 'at least "baseDelayMs"');

  const onResult = option.function("onResult");
  const onSuccess = option.function("onSuccess");
  const onError = option.function("onError");
  const safeNow = createClock(option.function("now"));
  const sleep = option.function("sleep") ?? (ms => new Promise(resolve => { setTimeout(resolve, ms); }));
  const random = option.function("random") ?? (() => Math.random());
  const generateKey = option.function("generateIdempotencyKey") ?? randomIdempotencyKey;
  const name = read(queue, "name");
  const driver = typeof name === "string" && DRIVER_NAME.test(name) ? name : null;

  /** Equal jitter: from half to all of the capped exponential delay. */
  const backoffMs = attempt => {
    const sample = callHook(random);
    const jitter = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 1;
    return Math.floor((0.5 + 0.5 * jitter) * exponential(baseDelayMs, attempt, maxDelayMs));
  };

  /** Wait before a retry. False when the budget ran out first, even if the sleep hook hangs. */
  async function waitToRetry(delayMs, budgetMs) {
    let timer;
    const expired = new Promise(resolve => { timer = setTimeout(() => resolve(false), budgetMs); });
    // A broken sleep hook only loses the wait: attempts stay bounded.
    const slept = settleHook(sleep, delayMs).then(() => true);
    const inTime = await Promise.race([slept, expired]);
    clearTimeout(timer);
    return inTime;
  }

  /** One enqueue. Ends within `limitMs` even if the driver ignores its abort signal. */
  async function attemptEnqueue(item, limitMs) {
    let timer;
    let timedOut = false;
    try {
      const controller = new AbortController();
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
          controller.abort();
        }, limitMs);
      });
      const pending = Promise.resolve(queue.enqueue(item, { signal: controller.signal, timeoutMs: limitMs }));
      const result = await Promise.race([pending, timeout]);
      return timedOut ? failure("queue_timeout") : classifyEnqueue(result);
    } catch (error) {
      return failure(classifyThrown(error));
    } finally {
      clearTimeout(timer);
    }
  }

  async function enqueue(event, callOptions) {
    const startedAt = safeNow();
    const elapsedMs = () => Math.max(0, safeNow() - startedAt);
    let attempts = 0;
    let idempotencyKey = null;

    /** Report the outcome. Every field is a fixed code, a number or a checked identifier. */
    const finish = ({ ok, reason, retryable, messageId }) => {
      const diagnostic = Object.freeze({
        ok,
        outcome: ok ? "enqueued" : "failed",
        reason,
        attempts,
        retries: Math.max(0, attempts - 1),
        retryable,
        durationMs: Math.round(elapsedMs()),
        idempotencyKey,
        messageId,
        driver,
      });
      for (const callback of [onResult, ok ? onSuccess : onError]) {
        if (callback) callHook(callback, diagnostic);
      }
      return diagnostic;
    };

    const clone = canonicalizeAnalyticsEvent(event);
    if (clone === null) return finish(failure("invalid_event"));
    const key = resolveKey(callOptions, generateKey);
    if (key === null) return finish(failure("idempotency_key_unavailable"));
    idempotencyKey = key;
    // Built once and frozen, `metrics` and `agent` too: every attempt stores the same key and body.
    // A marque.action.v1 event is flat and has neither.
    if (clone.metrics) Object.freeze(clone.metrics);
    if (clone.agent) Object.freeze(clone.agent);
    const envelope = Object.freeze(buildEnvelope(Object.freeze(clone), key, startedAt));
    const item = Object.freeze({ envelope, body: JSON.stringify(envelope), idempotencyKey: key });

    let result = failure("queue_timeout");
    for (;;) {
      const remainingMs = maxTotalMs - elapsedMs();
      if (remainingMs <= 0) return finish(result);
      attempts += 1;
      result = await attemptEnqueue(item, Math.min(timeoutMs, remainingMs));
      if (result.ok || !result.retryable || attempts > maxRetries) return finish(result);
      const delayMs = backoffMs(attempts);
      const budgetMs = maxTotalMs - elapsedMs();
      if (delayMs >= budgetMs || !(await waitToRetry(delayMs, budgetMs))) return finish(result);
    }
  }

  return async function queueSink(event, callOptions) {
    const pending = enqueue(event, callOptions);
    // Only a direct call has options: a collector registers the returned promise itself.
    callHook(() => {
      if (typeof callOptions?.waitUntil === "function") return callOptions.waitUntil(pending.then(noop, noop));
      return undefined;
    });
    return pending;
  };
}

// --- Delivery ------------------------------------------------------------------

const DIAGNOSTIC_KEYS = Object.freeze([
  "ok", "outcome", "reason", "status", "attempts", "retries", "retryable", "durationMs", "idempotencyKey", "retryAfterMs",
]);

/** A frozen copy of the HTTP sink's own fields, so that a custom sink cannot leak through a decision. */
function copyDiagnostic(diagnostic) {
  if (diagnostic === null || typeof diagnostic !== "object") return null;
  const copy = {};
  for (const key of DIAGNOSTIC_KEYS) {
    const value = read(diagnostic, key);
    if (value === undefined) continue;
    if (key === "idempotencyKey") copy[key] = isValidIdempotencyKey(value) ? value : null;
    else if (typeof value === "string") copy[key] = safeCode(value, null);
    else copy[key] = typeof value === "number" || typeof value === "boolean" ? value : null;
  }
  return Object.freeze(copy);
}

/** Whether every field of a claimed ACK agrees with it. An ACK removes the item, so any doubt refuses it. */
function isConsistentAck(diagnostic, expectedKey) {
  const [outcome, retryable, key] = ["outcome", "retryable", "idempotencyKey"].map(name => read(diagnostic, name));
  return read(diagnostic, "ok") === true &&
    read(diagnostic, "reason") === "ack" &&
    (outcome === undefined || outcome === "delivered") &&
    (retryable === undefined || retryable === false) &&
    ACK_STATUSES.has(read(diagnostic, "status")) &&
    (expectedKey === undefined ? key === undefined || isValidIdempotencyKey(key) : key === expectedKey);
}

/**
 * What one HTTP sink result means for the queue item. A temporary failure is
 * retried, a bad item is dead-lettered, and a problem with the setup is deferred:
 * the item is fine and must wait for an operator. A result that claims an ACK but
 * contradicts itself is deferred as `unconfirmed_ack`.
 * @param {object} httpDiagnostic what createHttpSink()'s sink resolved to
 * @param {string} [expectedIdempotencyKey] the key the ACK must be for
 * @returns {{ action: string, reason: string, retryable: boolean, poison: boolean, retryAfterMs: number | null }}
 */
export function classifyDeliveryOutcome(httpDiagnostic, expectedIdempotencyKey) {
  let reason = safeCode(read(httpDiagnostic, "reason"), "unknown");
  const outcome = (action, { retryable = false, poison = false, retryAfterMs = null } = {}) =>
    Object.freeze({ action, reason, retryable, poison, retryAfterMs });
  if (read(httpDiagnostic, "ok") === true || reason === "ack") {
    if (isConsistentAck(httpDiagnostic, expectedIdempotencyKey)) return outcome("ack");
    reason = "unconfirmed_ack";
    return outcome("defer");
  }
  if (read(httpDiagnostic, "retryable") === true) {
    const ms = read(httpDiagnostic, "retryAfterMs");
    const retryAfterMs = Number.isFinite(ms) && ms >= 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(ms)) : null;
    return outcome("retry", { retryable: true, retryAfterMs });
  }
  const isPoisonStatus = POISON_CLIENT_STATUSES.includes(read(httpDiagnostic, "status"));
  if (reason === "invalid_event" || (reason === "client_error" && isPoisonStatus)) return outcome("dead_letter", { poison: true });
  return outcome("defer");
}

/** The parts of a queue message this module uses. */
function readMessage(message) {
  const [id, deliveryCount] = [read(message, "id"), read(message, "deliveryCount")];
  return {
    id: isMessageId(id) ? id : null,
    deliveryCount: Number.isSafeInteger(deliveryCount) && deliveryCount >= 1 ? deliveryCount : 1,
    body: read(message, "body"),
  };
}

/** Run `parseBody`, then parse what it returned. A hook that throws marks the item as unreadable. */
async function parseMessageBody(body, parseBody) {
  if (!parseBody) return parseQueueEnvelope(body);
  let parsed;
  try {
    parsed = await parseBody(body);
  } catch {
    return invalid("invalid_payload");
  }
  const ok = read(parsed, "ok");
  if (ok === false) return invalid(safeCode(read(parsed, "reason"), "invalid_payload"));
  return parseQueueEnvelope(ok === true ? read(parsed, "body") : parsed);
}

/** Run `run` for each item, at most `concurrency` at a time, keeping the input order of the results. */
async function mapBounded(items, concurrency, run) {
  const results = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, lane));
  return results;
}

const BATCH_COUNTS = Object.freeze(["delivered", "retried", "deferred", "deadLettered", "failed"]);

/**
 * Deliver queue messages through an HTTP sink. Use it directly in a push
 * consumer, such as a Lambda function that reports partial batch failures. A
 * polling consumer uses createQueueWorker(), which calls this.
 *
 * A message is `{ id, body, deliveryCount? }`, where `body` is a serialized
 * envelope. An unreadable one is dead-lettered without a request.
 *
 * A message that deliverBatch() did not start, because of an abort, the lease or
 * `stopOnDefer`, is always in `failedIds` and never acknowledged. It also counts as
 * `retried`, because the queue will deliver it again and count that. Only when
 * `onUnstarted` resolves to `{ released: true }` does it not: the message then went
 * back to the queue as if it had not been taken. Without the hook, as with SQS, every
 * unstarted message counts as retried.
 * @param {object} options
 * @param {Function} options.sink from createHttpSink()
 * @param {number | null} [options.maxDeliveries] dead-letter a temporary failure
 *   at this delivery count; null leaves the cap to the queue, such as an SQS redrive policy
 * @param {number} [options.defaultRetryDelayMs] first retry delay, doubled for each delivery
 * @param {number} [options.maxRetryDelayMs] cap, also for a collector's Retry-After
 * @param {number} [options.concurrency] default for deliverBatch()
 * @param {() => number} [options.now] epoch milliseconds
 * @param {(decision: object) => unknown} [options.onDelivery] every decision
 * @param {(decision: object) => unknown} [options.onError] failed deliveries, ACKs and dead letters
 * @returns {{ deliver: Function, deliverBatch: Function }}
 */
export function createQueueDeliverer(options) {
  const option = optionReader("queue deliverer", options, QUEUE_DELIVERER_DEFAULTS, CONSUMER_LIMITS);
  const { sink } = options;
  if (typeof sink !== "function") option.fail("sink", "a function");
  const maxDeliveries = option.nullableInteger("maxDeliveries");
  const defaultRetryDelayMs = option.integer("defaultRetryDelayMs");
  const maxRetryDelayMs = option.integer("maxRetryDelayMs");
  const defaultConcurrency = option.integer("concurrency");
  const safeNow = createClock(option.function("now"));
  const onDelivery = option.function("onDelivery");
  const onError = option.function("onError");

  const reportError = decision => { if (onError) callHook(onError, decision); };

  /** A frozen decision. Every field is a fixed code, a number or a checked identifier. */
  const createDecision = ({ id, deliveryCount }, fields) => Object.freeze({
    ok: false,
    id,
    action: "retry",
    reason: "unknown",
    status: null,
    retryable: false,
    poison: false,
    exhausted: false,
    deliveryCount,
    delayMs: null,
    retryAfterMs: null,
    idempotencyKey: null,
    durationMs: 0,
    httpDiagnostic: null,
    ...fields,
  });

  /** For an item that was never attempted. It stays in the queue, and no hook hears about it. */
  const createUnstarted = (message, reason) => createDecision(readMessage(message), { reason, retryable: true });

  async function decide(message, parseBody) {
    const startedAt = safeNow();
    const item = readMessage(message);
    const durationMs = () => Math.round(Math.max(0, safeNow() - startedAt));

    const parsed = await parseMessageBody(item.body, parseBody);
    if (!parsed.ok) {
      return createDecision(item, { action: "dead_letter", reason: parsed.reason, poison: true, durationMs: durationMs() });
    }
    const { event, idempotencyKey } = parsed.envelope;
    let result;
    let outcome;
    try {
      result = await sink(event, { idempotencyKey });
      outcome = classifyDeliveryOutcome(result, idempotencyKey);
    } catch {
      // The HTTP sink never rejects, so this is a custom one. Whether it delivered is unknown.
      outcome = { action: "retry", reason: "sink_error", retryable: true, poison: false, retryAfterMs: null };
    }
    const status = read(result, "status");
    const fields = {
      ...outcome,
      ok: outcome.action === "ack",
      status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      idempotencyKey,
      durationMs: durationMs(),
      httpDiagnostic: copyDiagnostic(result),
    };
    if (outcome.action !== "retry") return createDecision(item, fields);
    // This side gave up, for example to shut down. That says nothing about the item or the
    // collector, so it neither uses up maxDeliveries nor has to wait.
    if (outcome.reason === "aborted") return createDecision(item, { ...fields, delayMs: 0 });
    if (maxDeliveries !== null && item.deliveryCount >= maxDeliveries) {
      return createDecision(item, { ...fields, action: "dead_letter", exhausted: true, retryable: false, retryAfterMs: null });
    }
    // Retry-After can only lengthen the wait: with 0 or a past date, it would retry in a tight loop.
    const backoffMs = exponential(defaultRetryDelayMs, item.deliveryCount, maxRetryDelayMs);
    const delayMs = Math.min(maxRetryDelayMs, Math.max(backoffMs, outcome.retryAfterMs ?? 0));
    return createDecision(item, { ...fields, delayMs });
  }

  /**
   * Deliver one message and say what to do with it. Settles nothing in the queue.
   * @param {{ id?: string, body: unknown, deliveryCount?: number }} message
   * @param {object} [callOptions]
   * @param {AbortSignal} [callOptions.signal] if already aborted, nothing is sent
   * @param {(body: unknown) => unknown} [callOptions.parseBody] unwraps a body, such as an
   *   SNS notification: returns the inner body, `{ ok: true, body }` or `{ ok: false, reason? }`
   * @returns {Promise<object>} a frozen decision
   */
  async function deliver(message, callOptions = {}) {
    const call = optionReader("queue delivery", callOptions, {}, {});
    const parseBody = call.function("parseBody");
    const decision = call.signal("signal")?.aborted ? createUnstarted(message, "aborted") : await decide(message, parseBody);
    if (onDelivery) callHook(onDelivery, decision);
    if (!decision.ok) reportError(decision);
    return decision;
  }

  /**
   * Deliver a batch and settle each message through the hooks. No message is
   * dropped silently: an ID is in `acknowledgedIds` only when it is finished, and
   * in `failedIds` otherwise. `onAck` and `onDeadLetter`, when given, must resolve
   * to `{ ok: true }`. A dead letter with no `onDeadLetter` is not acknowledged,
   * so that the queue's own redrive policy can move it.
   * @param {object[]} messages each with a non-empty string `id`
   * @param {object} [batchOptions]
   * @param {number} [batchOptions.concurrency]
   * @param {AbortSignal} [batchOptions.signal] stops starting messages; those in flight finish
   * @param {boolean} [batchOptions.stopOnDefer] stop starting messages after one is deferred
   * @param {number} [batchOptions.leaseMs] stop starting messages this long after the call
   * @param {number} [batchOptions.leaseDeadlineMs] or at this time, in epoch milliseconds
   * @param {(body: unknown) => unknown} [batchOptions.parseBody] see deliver()
   * @param {(message: object, decision: object) => unknown} [batchOptions.onAck]
   * @param {(message: object, decision: object) => unknown} [batchOptions.onRetry]
   * @param {(message: object, decision: object) => unknown} [batchOptions.onDefer]
   * @param {(message: object, decision: object, info: object) => unknown} [batchOptions.onDeadLetter]
   *   may resolve to `{ ok: true, acked: true }` when it also acknowledged the message
   * @param {(message: object, decision: object) => unknown} [batchOptions.onUnstarted] a message
   *   that was not attempted, because of an abort, the lease or `stopOnDefer`. It counts as
   *   failed, and also as retried unless this resolves to `{ ok: true, released: true }`: the
   *   message is back in the queue, and the delivery is not counted
   * @returns {Promise<object>} a frozen summary
   */
  async function deliverBatch(messages, batchOptions = {}) {
    const batch = optionReader("queue batch", batchOptions, {}, CONSUMER_LIMITS);
    const concurrency = batch.integer("concurrency", defaultConcurrency);
    const signal = batch.signal("signal");
    const stopOnDefer = batch.boolean("stopOnDefer", false);
    const parseBody = batch.function("parseBody");
    const onAck = batch.function("onAck");
    const onRetry = batch.function("onRetry");
    const onDefer = batch.function("onDefer");
    const onDeadLetter = batch.function("onDeadLetter");
    const onUnstarted = batch.function("onUnstarted");
    const leaseMs = batch.nullableInteger("leaseMs", null);
    const { leaseDeadlineMs = null } = batchOptions;
    if (leaseDeadlineMs !== null && !Number.isFinite(leaseDeadlineMs)) batch.fail("leaseDeadlineMs", "a number");
    const deadline = Math.min(leaseDeadlineMs ?? Infinity, leaseMs === null ? Infinity : safeNow() + leaseMs);
    if (!Array.isArray(messages) || !messages.every(message => isMessageId(read(message, "id")))) {
      throw new TypeError("marque: queue batch messages must be an array of objects with a non-empty string id");
    }

    const counts = Object.fromEntries(BATCH_COUNTS.map(name => [name, 0]));
    const acknowledged = new Set(); // positions, because a queue can repeat an ID
    let deferred = false;

    /** Run a settling hook. Anything but an exact `ok: true` leaves the message in the queue. */
    const settle = async (hook, fallbackReason, message, decision, ...rest) => {
      const result = await settleHook(hook, message, decision, ...rest);
      if (read(result, "ok") === true) return result;
      reportError(Object.freeze({ ...decision, ok: false, reason: safeCode(read(result, "reason"), fallbackReason) }));
      return null;
    };
    const settleAck = async (message, decision) =>
      !onAck || (await settle(onAck, "ack_failed", message, decision)) !== null;

    /** Whether the dead letter is stored and the message acknowledged. */
    const settleDeadLetter = async (message, decision) => {
      if (!onDeadLetter) return false;
      const { id, reason, status, deliveryCount, exhausted, poison, idempotencyKey } = decision;
      const info = Object.freeze({
        reason, status, deliveryCount, exhausted, poison, idempotencyKey, originalId: id, deadLetteredAt: formatTimestamp(safeNow()),
      });
      const stored = await settle(onDeadLetter, "dead_letter_failed", message, decision, info);
      if (stored === null) return false;
      return read(stored, "acked") === true || settleAck(message, decision);
    };

    const stopReason = () => {
      if (signal?.aborted) return "aborted";
      if (deferred && stopOnDefer) return "batch_aborted_on_defer";
      return safeNow() >= deadline ? "lease_expired" : null;
    };

    const results = await mapBounded([...messages.entries()], concurrency, async ([index, message]) => {
      const unstarted = stopReason();
      const decision = unstarted ? createUnstarted(message, unstarted) : await deliver(message, { parseBody });
      let finished = false;
      if (unstarted) {
        const settled = onUnstarted ? await settleHook(onUnstarted, message, decision) : undefined;
        if (read(settled, "released") !== true) counts.retried += 1;
      } else if (decision.action === "ack") {
        finished = await settleAck(message, decision);
        if (finished) counts.delivered += 1;
      } else if (decision.action === "dead_letter") {
        finished = await settleDeadLetter(message, decision);
        if (finished) counts.deadLettered += 1;
      } else if (decision.action === "defer") {
        deferred = true;
        counts.deferred += 1;
        if (onDefer) await settleHook(onDefer, message, decision);
      } else {
        counts.retried += 1;
        if (onRetry) await settleHook(onRetry, message, decision);
      }
      if (finished) acknowledged.add(index);
      else counts.failed += 1;
      return decision;
    });

    const idsWhere = finished => Object.freeze(results.filter((_, i) => acknowledged.has(i) === finished).map(({ id }) => id));
    return Object.freeze({
      total: messages.length,
      ...counts,
      acknowledgedIds: idsWhere(true),
      failedIds: idsWhere(false),
      results: Object.freeze(results),
    });
  }

  return Object.freeze({ deliver, deliverBatch });
}

// --- Polling worker ------------------------------------------------------------

const ABORTED = Symbol("aborted");

/** Settle with `pending`, or with ABORTED as soon as `signal` aborts. A late rejection is contained. */
function orAborted(pending, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Wait `ms`, or until `signal` aborts. Always yields to timers, even for 0. */
function pauseFor(ms, signal) {
  return new Promise(resolve => {
    let timer;
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    if (signal.aborted) return done();
    timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    return undefined;
  });
}

const EMPTY_BATCH = Object.freeze({
  total: 0,
  ...Object.fromEntries(BATCH_COUNTS.map(name => [name, 0])),
  acknowledgedIds: Object.freeze([]),
  failedIds: Object.freeze([]),
  results: Object.freeze([]),
});

/**
 * A polling consumer. Run it as a service with start(), or from a schedule with
 * drainOnce().
 *
 * The driver implements `receive` and `ack`, and optionally `init`,
 * `claimPending`, `nack`, `release` and `deadLetter`. `ack` and `deadLetter` must resolve to
 * `{ ok: true }`: any other result leaves the message in the queue. So must `nack`,
 * which schedules a retry: otherwise the whole worker waits out the delay instead.
 * Without `deadLetter`, a dead letter stays in the queue for the queue's own policy.
 *
 * `release` hands back a message that got no answer from the collector: it was not
 * started, or its delivery was aborted on this side. Unlike `nack`, it takes back the
 * delivery that taking the message counted. Without it, an unstarted message stays
 * leased, except after a deferral, when `nack` delays it.
 *
 * An unstarted message counts as `failed`, and as `retried` too unless `release`
 * resolved to `{ ok: true }`. After a `nack`, a failed `release` or neither, the next
 * delivery counts as another one, so `retried` says so.
 *
 * One message can delay the others only when the whole collector refuses events
 * (`deferDelayMs`), or when the driver cannot schedule its retry with `nack`.
 *
 * `claimIdleMs` is the lease: a message another consumer has held for that long
 * without settling it is claimed. Keep it well above the sink's `maxTotalMs`.
 * Every claim counts as a delivery, also after a deferral, so an old message can
 * reach `maxDeliveries` on its first temporary failure and be dead-lettered.
 * @param {object} options
 * @param {object} options.queue driver, such as createRedisQueue()
 * @param {Function} [options.sink] from createHttpSink(); required without `deliverer`
 * @param {object} [options.deliverer] from createQueueDeliverer(), with its own
 *   retry settings and callbacks; it is used instead of `sink`
 * @param {number} [options.batchSize] messages per poll
 * @param {number} [options.concurrency] deliveries at once
 * @param {number} [options.waitTimeMs] how long an empty poll may block in the driver
 * @param {number} [options.claimIdleMs]
 * @param {number} [options.claimIntervalMs] time between claims of abandoned messages
 * @param {number | null} [options.leaseMs] stop starting messages of a batch after this
 *   long; defaults to claimIdleMs, or to null when the driver has no claimPending
 * @param {number | null} [options.maxDeliveries]
 * @param {number} [options.defaultRetryDelayMs]
 * @param {number} [options.maxRetryDelayMs]
 * @param {number} [options.deferDelayMs] pause while the collector refuses every event
 * @param {number} [options.emptyPollDelayMs] shortest time an empty poll takes
 * @param {number} [options.errorBackoffMs] first pause after a driver error, then doubled
 * @param {number} [options.maxBackoffMs] at least errorBackoffMs
 * @param {boolean} [options.stopOnDefer] stop the batch after one deferred message
 * @param {(batch: object) => unknown} [options.onBatch] every drainOnce() summary
 * @param {(decision: object) => unknown} [options.onDelivery]
 * @param {(problem: object) => unknown} [options.onError] failed decisions, and
 *   `{ ok: false, operation, reason }` for driver errors
 * @param {() => number} [options.now] epoch milliseconds
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @returns {{ start: Function, stop: Function, drainOnce: Function, stats: Function }}
 */
export function createQueueWorker(options) {
  const option = optionReader("queue worker", options, QUEUE_WORKER_DEFAULTS, CONSUMER_LIMITS);
  const { queue, sink, deliverer: givenDeliverer } = options;
  if (queue === null || typeof queue !== "object" || typeof queue.receive !== "function" || typeof queue.ack !== "function") {
    option.fail("queue", "an object with receive and ack functions");
  }
  const has = Object.fromEntries(["init", "claimPending", "nack", "release", "deadLetter"].map(name => [name, typeof queue[name] === "function"]));
  const batchSize = option.integer("batchSize");
  const concurrency = option.integer("concurrency");
  const waitTimeMs = option.integer("waitTimeMs");
  const claimIdleMs = option.integer("claimIdleMs");
  const claimIntervalMs = option.integer("claimIntervalMs");
  const leaseMs = option.nullableInteger("leaseMs", has.claimPending ? claimIdleMs : null);
  const deferDelayMs = option.integer("deferDelayMs");
  const emptyPollDelayMs = option.integer("emptyPollDelayMs");
  const errorBackoffMs = option.integer("errorBackoffMs");
  const maxBackoffMs = option.integer("maxBackoffMs");
  if (maxBackoffMs < errorBackoffMs) option.fail("maxBackoffMs", 'at least "errorBackoffMs"');
  const stopOnDefer = option.boolean("stopOnDefer", QUEUE_WORKER_DEFAULTS.stopOnDefer);
  const onBatch = option.function("onBatch");
  const onError = option.function("onError");
  const now = option.function("now");
  const sleep = option.function("sleep");
  const safeNow = createClock(now);
  // Checked even when a deliverer is given, so that bad settings always throw.
  const settings = {
    maxDeliveries: option.nullableInteger("maxDeliveries"),
    defaultRetryDelayMs: option.integer("defaultRetryDelayMs"),
    maxRetryDelayMs: option.integer("maxRetryDelayMs"),
    concurrency,
    now,
  };
  const onDelivery = option.function("onDelivery");
  if (givenDeliverer != null && typeof givenDeliverer.deliverBatch !== "function") {
    option.fail("deliverer", "an object with a deliverBatch function");
  }
  if (givenDeliverer == null && typeof sink !== "function") option.fail("sink", 'a function, unless "deliverer" is given');
  /** The deliverer for one batch. Its callbacks fall silent once the batch is given up. */
  const createDeliverer = hard => {
    const untilAborted = hook => hook && (decision => (hard.aborted ? undefined : hook(decision)));
    return givenDeliverer ??
      createQueueDeliverer({ sink, ...settings, onDelivery: untilAborted(onDelivery), onError: untilAborted(onError) });
  };

  const totals = {
    batches: 0, received: 0, reclaimed: 0, total: 0, delivered: 0, retried: 0, deferred: 0, deadLettered: 0, failed: 0, driverErrors: 0,
  };
  /** Message ID to the time its scheduled retry is due. Only a hint for when to claim. */
  const retryTimes = new Map();
  /** Every loop and drain that has not settled, so that a later stop() can still reach it. */
  const activeLives = new Set();
  let initialized = !has.init;
  let currentRun = null; // the life of the latest start(), until it settles

  /**
   * Run `work` with its own lifecycle. `soft` stops taking messages; `hard` also
   * gives up on settling those in flight. `settled` is the promise of the work.
   */
  const beginLife = work => {
    const life = { soft: new AbortController(), hard: new AbortController() };
    activeLives.add(life);
    life.settled = Promise.resolve()
      .then(() => work({ soft: life.soft.signal, hard: life.hard.signal }))
      .finally(() => activeLives.delete(life));
    return life;
  };

  const trackRetry = (id, dueAt) => {
    if (has.claimPending && (retryTimes.has(id) || retryTimes.size < MAX_TRACKED_RETRIES)) retryTimes.set(id, dueAt);
  };
  const nextRetryAt = (after = -Infinity) => Math.min(...[...retryTimes.values()].filter(dueAt => dueAt > after));

  /** Settle a message through the driver. Gives up, leaving it in the queue, when `hard` aborts. */
  const settleWith = async (run, hard) => {
    if (hard.aborted) return undefined;
    let result;
    try {
      result = await orAborted(run(), hard);
    } catch (error) {
      return { ok: false, reason: classifyThrown(error) };
    }
    return result === ABORTED ? undefined : result;
  };

  async function drain({ includePending, maxMessages, waitMs, soft, hard }) {
    const errors = [];
    const report = (operation, reason) => {
      const problem = Object.freeze({ ok: false, operation, reason });
      errors.push(problem);
      if (onError) callHook(onError, problem);
    };
    /** Call the driver, or give up as soon as `soft` aborts: what arrives later stays in the queue. */
    const poll = async (operation, run, accept) => {
      if (soft.aborted) return undefined;
      try {
        const value = await orAborted(run(), soft);
        if (value === ABORTED) return undefined;
        if (accept(value)) return value;
        const reason = read(value, "reason");
        report(operation, reason !== "enqueued" && QUEUE_PRODUCER_REASONS.includes(reason) ? reason : "queue_error");
      } catch (error) {
        if (!soft.aborted) report(operation, classifyThrown(error));
      }
      return undefined;
    };

    if (!initialized) {
      const accept = value => (initialized = read(value, "ok") !== false);
      await poll("init", () => queue.init({ signal: soft }), accept);
    }

    let [reclaimed, received] = [[], []];
    let leasedAt = safeNow();
    if (initialized) {
      if (includePending && has.claimPending) {
        for (const [id, dueAt] of retryTimes) if (dueAt <= leasedAt) retryTimes.delete(id);
        const run = () => queue.claimPending({ maxMessages, minIdleMs: claimIdleMs, signal: soft });
        reclaimed = await poll("claim", run, Array.isArray) ?? [];
      }
      const remaining = maxMessages - reclaimed.length;
      if (remaining > 0) {
        // Messages in hand must not wait for new ones.
        const run = () => queue.receive({ maxMessages: remaining, waitTimeMs: reclaimed.length > 0 ? 0 : waitMs, signal: soft });
        received = await poll("receive", run, Array.isArray) ?? [];
        if (reclaimed.length === 0) leasedAt = safeNow(); // the wait was not part of the lease
      }
    }

    const messages = new Map();
    for (const message of [...reclaimed, ...received]) {
      const id = read(message, "id");
      // Without an ID it cannot be settled. It stays in the queue.
      if (!isMessageId(id)) report("receive", "invalid_message");
      else if (!messages.has(id)) messages.set(id, message);
    }

    let cooldownMs = 0;
    /** Message ID to the count it belongs in, for a batch that is given up before deliverBatch() can report it. */
    const outcomes = new Map();
    /** Dead letters that are stored, but that the driver leaves to `ack` to remove. */
    const unackedDeadLetters = new Set();

    const acknowledge = async message => {
      const result = await settleWith(() => queue.ack(message, { signal: hard }), hard);
      const id = read(message, "id");
      if (read(result, "ok") === true) outcomes.set(id, unackedDeadLetters.has(id) ? "deadLettered" : "delivered");
      return result;
    };
    const setAside = async (message, _, info) => {
      const result = await settleWith(() => queue.deadLetter(message, info, { signal: hard }), hard);
      const id = read(message, "id");
      if (read(result, "ok") === true) {
        if (read(result, "acked") === true) outcomes.set(id, "deadLettered");
        else unackedDeadLetters.add(id);
      }
      return result;
    };
    const release = (message, options) => settleWith(() => queue.release(message, { ...options, signal: hard }), hard);

    /** Hand the message back with its delay. If that fails, the worker itself has to wait. */
    const reschedule = async (message, { id, delayMs, reason, status, action, deliveryCount }) => {
      if (!hard.aborted) outcomes.set(id, action === "defer" ? "deferred" : "retried");
      const waitFor = action === "defer" ? deferDelayMs : delayMs;
      let result;
      if (has.release && action === "retry" && reason === "aborted") {
        result = await release(message, { delayMs: 0, reason, action: "release" });
      } else if (has.nack) {
        result = await settleWith(() => queue.nack(message, { delayMs: waitFor, reason, status, action, deliveryCount, signal: hard }), hard);
      }
      if (read(result, "ok") === true) trackRetry(id, safeNow() + waitFor);
      else if (read(result, "reason") !== "queue_lease_lost" && action === "retry") cooldownMs = Math.max(cooldownMs, waitFor);
    };

    /**
     * Hand back a message that was never attempted. After a deferral it waits as long as the
     * deferred one. `released` tells deliverBatch() that the queue took its delivery back.
     */
    const handBack = async (message, { id, reason }) => {
      const afterDefer = reason === "batch_aborted_on_defer";
      const delayMs = afterDefer ? deferDelayMs : 0;
      let result;
      if (has.release) {
        result = await release(message, { delayMs, reason, action: afterDefer ? "defer" : "release" });
      } else if (has.nack && afterDefer) {
        const deliveryCount = read(message, "deliveryCount");
        result = await settleWith(() => queue.nack(message, { delayMs, reason, action: "defer", deliveryCount, signal: hard }), hard);
      }
      const ok = read(result, "ok") === true;
      const released = has.release && ok;
      if (!released && !hard.aborted) outcomes.set(id, "retried");
      if (afterDefer && ok) trackRetry(id, safeNow() + delayMs);
      return { ok, released };
    };

    let batch = EMPTY_BATCH;
    const allFailed = () => ({
      ...EMPTY_BATCH, total: messages.size, failed: messages.size, failedIds: Object.freeze([...messages.keys()]),
    });
    /** What was settled before the batch was given up. The rest counts as failed. */
    const partialBatch = () => {
      const ids = [...messages.keys()];
      const idsIn = (...names) => ids.filter(id => names.includes(outcomes.get(id)));
      const acknowledgedIds = idsIn("delivered", "deadLettered");
      const failedIds = ids.filter(id => !acknowledgedIds.includes(id));
      return {
        ...EMPTY_BATCH,
        total: ids.length,
        ...Object.fromEntries(["delivered", "retried", "deferred", "deadLettered"].map(name => [name, idsIn(name).length])),
        failed: failedIds.length,
        acknowledgedIds: Object.freeze(acknowledgedIds),
        failedIds: Object.freeze(failedIds),
      };
    };
    if (messages.size > 0) {
      const work = [...messages.values()];
      try {
        const delivery = createDeliverer(hard).deliverBatch(work, {
          concurrency,
          signal: soft,
          stopOnDefer,
          ...(leaseMs === null ? {} : { leaseDeadlineMs: leasedAt + leaseMs }),
          onAck: acknowledge,
          onRetry: reschedule,
          onDefer: reschedule,
          onUnstarted: handBack,
          ...(has.deadLetter ? { onDeadLetter: setAside } : {}),
        });
        batch = await orAborted(delivery, hard);
        if (batch === ABORTED) batch = partialBatch(); // a delivery hung: stop() gave up on it
      } catch {
        // Only a custom deliverer can throw. What it finished is unknown, so nothing is settled here.
        report("deliver", "delivery_error");
        batch = allFailed();
      }
    }

    const summary = Object.freeze({
      ok: errors.length === 0,
      errors: Object.freeze(errors),
      received: received.length,
      reclaimed: reclaimed.length,
      ...batch,
    });
    if (hard.aborted) return { summary, cooldownMs };
    totals.batches += 1;
    totals.driverErrors += errors.length;
    for (const name of ["received", "reclaimed", "total", ...BATCH_COUNTS]) totals[name] += summary[name];
    if (onBatch) callHook(onBatch, summary);
    return { summary, cooldownMs };
  }

  /** Counters since the worker was created. */
  const stats = () => Object.freeze({ running: currentRun !== null, ...totals });

  async function loop({ soft, hard }) {
    let driverFailures = 0;
    let lastClaimAt = -Infinity;
    let backlog = false; // the last claim was full, so more is waiting
    let claimedLast = false;

    while (!soft.aborted) {
      const at = safeNow();
      const claimAt = Math.min(lastClaimAt + claimIntervalMs, nextRetryAt());
      const isDue = at >= claimAt || at < lastClaimAt; // a clock that went back must not block claims
      // After a full claim, one poll goes to new messages, so that old ones cannot starve them.
      const includePending = has.claimPending && !(backlog && claimedLast) && (backlog || isDue);
      let waitMs = waitTimeMs;
      if (backlog) waitMs = 0;
      else if (waitMs > 0 && has.claimPending) {
        // Block no longer than until the next claim. New messages still end the wait at once.
        const wakeAt = includePending ? Math.min(at + claimIntervalMs, nextRetryAt(at)) : claimAt;
        waitMs = Math.max(1, Math.min(waitMs, Math.ceil(wakeAt - at)));
      }

      const { summary, cooldownMs } = await drain({ includePending, maxMessages: batchSize, waitMs, soft, hard });
      claimedLast = includePending;
      if (includePending) {
        lastClaimAt = at;
        backlog = summary.reclaimed >= batchSize;
      }
      if (soft.aborted) break;

      let pauseMs = 0;
      if (!summary.ok) {
        driverFailures += 1;
        pauseMs = exponential(errorBackoffMs, driverFailures, maxBackoffMs);
      } else {
        driverFailures = 0;
        if (summary.deferred > 0 && summary.delivered === 0) pauseMs = deferDelayMs;
        // A driver that does not block must not be polled in a tight loop.
        if (summary.total === 0 && !backlog) pauseMs = Math.max(0, emptyPollDelayMs - Math.max(0, safeNow() - at));
      }
      pauseMs = Math.max(pauseMs, cooldownMs);
      if (sleep && pauseMs > 0) {
        await orAborted(settleHook(sleep, pauseMs), soft);
        pauseMs = 0;
      }
      await pauseFor(pauseMs, soft);
    }
  }

  /**
   * Poll until stop() is called. Never rejects. A second call while running
   * returns the same promise. After stop() it returns a new one: that run begins
   * when the stopping one has finished, so two never overlap, and a stop() before
   * then cancels it.
   * @returns {Promise<object>} the stats() at the end of this run
   */
  function start() {
    if (currentRun !== null && !currentRun.soft.signal.aborted) return currentRun.settled;
    const previous = currentRun;
    const run = beginLife(async signals => {
      await previous?.settled;
      await loop(signals); // returns at once if already stopped
      if (currentRun === run) currentRun = null;
      return stats();
    });
    currentRun = run;
    return run.settled;
  }

  /**
   * Stop taking messages, and wait until those in flight are delivered and
   * settled. The rest stay in the queue. This covers start() and every
   * drainOnce(). Call it again with a shorter `timeoutMs` to give up sooner.
   * @param {object} [stopOptions]
   * @param {number} [stopOptions.timeoutMs] then abandon them, even if the sink
   *   hangs: nothing they do later is settled, counted or reported. Default no limit
   * @returns {Promise<{ ok: boolean }>} false when some were abandoned, by this call or another
   */
  async function stop(stopOptions = {}) {
    const limit = optionReader("queue worker stop", stopOptions, {}, { timeoutMs: [0, HOUR_MS] }).nullableInteger("timeoutMs", null);
    const lives = [...activeLives];
    for (const { soft } of lives) soft.abort();
    const finished = Promise.allSettled(lives.map(({ settled }) => settled));
    if (limit !== null) {
      let timer;
      const expired = new Promise(resolve => { timer = setTimeout(() => resolve(true), limit); });
      if (await Promise.race([finished, expired]) === true) for (const { hard } of lives) hard.abort();
      clearTimeout(timer);
    }
    await finished; // after a hard abort, at once: nothing waits for more than `hard`
    return Object.freeze({ ok: !lives.some(({ hard }) => hard.signal.aborted) });
  }

  /**
   * Take and deliver one batch, for example from a cron job. Driver errors do not
   * reject: they are in `errors` as fixed codes.
   * @param {object} [drainOptions]
   * @param {boolean} [drainOptions.includePending] first claim abandoned and due messages; default true
   * @param {number} [drainOptions.maxMessages] default batchSize
   * @param {number} [drainOptions.waitTimeMs]
   * @param {AbortSignal} [drainOptions.signal] stops taking messages; those in flight finish
   * @returns {Promise<object>} deliverBatch()'s summary plus `ok`, `errors`, `received` and `reclaimed`
   */
  async function drainOnce(drainOptions = {}) {
    const limits = { maxMessages: CONSUMER_LIMITS.batchSize, waitTimeMs: CONSUMER_LIMITS.waitTimeMs };
    const call = optionReader("queue drain", drainOptions, {}, limits);
    const signal = call.signal("signal");
    const request = {
      includePending: call.boolean("includePending", true),
      maxMessages: call.integer("maxMessages", batchSize),
      waitMs: call.integer("waitTimeMs", waitTimeMs),
    };
    const { settled } = beginLife(({ soft, hard }) =>
      drain({ ...request, soft: signal ? AbortSignal.any([soft, signal]) : soft, hard }));
    return (await settled).summary;
  }

  return Object.freeze({ start, stop, drainOnce, stats });
}
