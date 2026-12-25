// An opt-in event sink that sends each marque.response.v1,
// marque.agent_observation.v1 and marque.action.v1 event to a PostHog project,
// each under a name of its own, plus an optional heartbeat for the worker that
// delivers them. Standard Web APIs only, and no PostHog SDK. Like ./http.mjs it
// is best effort, with bounded retries and no durable local queue; put
// ./queue.mjs in front for that.
// Every event is personless and carries only schema fields and a site ID you chose.
// The sink never throws and its promise never rejects. No host, token, header,
// body or error text reaches an error or diagnostic.
import { isValidBearerToken, isValidIdempotencyKey, parseRetryAfter } from "./http.mjs";
import {
  ACTION_EVENT_SCHEMA, AGENT_OBSERVATION_SCHEMA, EVENT_ENVIRONMENTS, EVENT_SCHEMA, canonicalizeAnalyticsEvent, formatTimestamp,
  normalizeEnvironment,
} from "./schema.mjs";

export const POSTHOG_HOSTS = Object.freeze({ us: "https://us.i.posthog.com", eu: "https://eu.i.posthog.com" });

export const POSTHOG_EVENTS = Object.freeze({
  response: "marque_reader_response",
  agentObservation: "marque_agent_observation",
  action: "marque_action",
  workerHealth: "marque_worker_heartbeat",
});

export const WORKER_HEALTH_SCHEMA = "marque.worker_health.v1";
export const WORKER_HEALTH_STATUSES = Object.freeze(["ok", "degraded", "error"]);

export const POSTHOG_SINK_DEFAULTS = Object.freeze({
  timeoutMs: 3_000,
  maxRetries: 2,
  maxTotalMs: 10_000,
  baseDelayMs: 200,
  maxDelayMs: 2_000,
  healthMinIntervalMs: 300_000,
  healthIdleIntervalMs: 900_000,
});

/** Inclusive bounds of each numeric option. */
const LIMITS = Object.freeze({
  timeoutMs: [1, 30_000],
  maxRetries: [0, 5],
  maxTotalMs: [1, 60_000],
  baseDelayMs: [0, 30_000],
  maxDelayMs: [0, 30_000],
  healthMinIntervalMs: [0, 86_400_000],
  healthIdleIntervalMs: [0, 86_400_000],
});

const CAPTURE_PATH = "/i/v0/e/";
/** Bytes of a response body read before giving up on it. */
const MAX_ACK_BYTES = 16_384;
const MAX_REFUSAL_BYTES = 4_096;

const SITE_ID = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;
// With the longest site ID this keeps distinct_id within PostHog's 200 characters.
const WORKER_ID = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const TEST_RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** The shape of a reason code. It cannot hold a URL, header or message. */
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;
/** A personal API key can read and change the account. It must never be sent to capture. */
const PERSONAL_API_KEY_PREFIX = "phx_";
// The URL parser silently drops or rewrites these.
const UNSAFE_URL_CHARS = /[\\\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Fixed forever: changing it would give a redelivered event a second UUID. */
const UUID_NAMESPACE = "7d8e5f1a-4c3b-4a92-9e6d-2b1c8f4a7e30";

/** Temporary failures and their reason codes. 408: PostHog gave up waiting for the request. */
const RETRYABLE_STATUSES = new Map([
  [408, "timeout"], [429, "rate_limited"],
  [500, "server_error"], [502, "server_error"], [503, "server_error"], [504, "server_error"],
]);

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

/** What a throwing getter reads as. It passes no validator, so it never falls back to a default. */
const UNREADABLE = Symbol("unreadable");

/** Read one property of an untrusted value. */
function read(value, name) {
  try {
    return contain(value?.[name]);
  } catch {
    return UNREADABLE;
  }
}

const isPlainObject = value => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isUnset = value => value === undefined || value === null;

const isValidTestRunId = value => typeof value === "string" && TEST_RUN_ID.test(value);

/**
 * A site ID you chose, such as "example.com": up to 128 lowercase ASCII letters,
 * digits and `. _ -`, starting and ending with a letter or digit, without "..".
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSiteId(value) {
  return typeof value === "string" && SITE_ID.test(value) && !value.includes("..");
}

/** The host without trailing slashes, or null when it is not an allowed one. */
function normalizeHost(raw, allowLoopbackHttp) {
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
  if (/[?#]/.test(url.href)) return null; // also empty ones, which url.search and url.hash hide
  const isLoopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  return url.protocol === "https:" || (allowLoopbackHttp && isLoopbackHttp) ? url.href.replace(/\/+$/, "") : null;
}

/**
 * An https: URL with no credentials, query or fragment. A path is allowed, for a
 * reverse proxy.
 * @param {unknown} value a string or URL
 * @param {{ allowLoopbackHttp?: boolean }} [options] also allow http: to 127.0.0.1, localhost and [::1]
 * @returns {boolean}
 */
export function isValidPostHogHost(value, options) {
  return normalizeHost(value, read(options, "allowLoopbackHttp") === true) !== null;
}

/**
 * Whether a value can be a project token, the write-only key PostHog shows in its
 * project settings. Refuse personal API keys and structured or quoted secrets.
 * Some older installations use tokens without a phc_ prefix.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidPostHogProjectToken(value) {
  return isValidBearerToken(value) && !value.startsWith(PERSONAL_API_KEY_PREFIX) && !/^[{\["]/.test(value);
}

// --- Event UUIDs ---------------------------------------------------------------

const formatUuid = bytes => {
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
};

/**
 * The PostHog event UUID for an Idempotency-Key. A key that is a UUID is used as
 * it is, in lowercase. Any other key gives its UUIDv5 (RFC 4122), so every
 * redelivery with the same key carries the same UUID on every runtime.
 * @param {unknown} idempotencyKey
 * @returns {Promise<string | null>} null when the key is not valid, or needs a
 *   hash and the runtime has no crypto.subtle
 */
export async function derivePostHogEventUuid(idempotencyKey) {
  if (!isValidIdempotencyKey(idempotencyKey)) return null;
  if (UUID.test(idempotencyKey)) return idempotencyKey.toLowerCase();
  const namespace = UUID_NAMESPACE.replaceAll("-", "").match(/../g).map(hex => parseInt(hex, 16));
  const input = Uint8Array.from([...namespace, ...new TextEncoder().encode(idempotencyKey)]);
  try {
    // UUIDv5 is defined with SHA-1. Here it only names events and protects nothing.
    const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-1", input)).subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
    bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
    return formatUuid(bytes);
  } catch {
    return null;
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
  return formatUuid(bytes);
}

// --- Event mapping -------------------------------------------------------------

/** Whether an event of this environment can carry this test run ID. Only test events can. */
const isUsableTestRunId = (testRunId, environment) =>
  isUnset(testRunId) || (environment === "test" && isValidTestRunId(testRunId));

/** The fields every Marque event has. $process_person_profile keeps it out of PostHog's persons. */
const buildCapture = ({ event, source, timestamp, uuid, schema, site, environment, testRunId, properties }) => ({
  event,
  distinct_id: `marque:v1:${site}:${environment}:${source}`,
  uuid,
  timestamp,
  properties: {
    $process_person_profile: false,
    $geoip_disable: true,
    $lib: "marque",
    marque_schema: schema,
    marque_site: site,
    marque_environment: environment,
    marque_is_test: environment === "test",
    ...properties,
    ...(isUnset(testRunId) ? {} : { marque_test_run_id: testRunId }),
  },
});

/**
 * The properties an event's `metrics` add. A value that was not measured is left
 * out, never sent as 0: only the two booleans say that it is missing. A time
 * that was measured as 0, below the clock's resolution, is sent as 0.
 *
 * The compressed sizes are estimates for one codec, not bytes seen on the wire.
 * Saved is before minus after, negative when the representation served is larger.
 */
function metricsProperties({ schema, format, processingUs, region, compression, compressedBytesBefore: before, compressedBytesAfter: after }) {
  const estimated = compression !== null && before !== null && after !== null;
  return {
    marque_metrics_schema: schema,
    ...(format === null ? {} : { marque_format: format }),
    marque_processing_measured: processingUs !== null,
    ...(processingUs === null ? {} : { marque_processing_us: processingUs }),
    ...(region === null ? {} : { marque_region: region }),
    marque_compressed_bytes_estimated: estimated,
    ...(estimated
      ? {
        marque_compression: compression,
        marque_compressed_bytes_before: before,
        marque_compressed_bytes_after: after,
        marque_compressed_bytes_saved: before - after,
      }
      : {}),
  };
}

/** The properties an event's `agent` adds. An unidentified agent has no family, so that one is left out. */
function agentProperties({ schema, family, kind, verification, prefersMarkdown }) {
  return {
    marque_agent_schema: schema,
    ...(family === null ? {} : { marque_agent_family: family }),
    marque_agent_kind: kind,
    marque_agent_verification: verification,
    marque_prefers_markdown: prefersMarkdown,
  };
}

/** The format of its own that an event with an `agent`, or an action event, has. Any `metrics` repeat it. */
const formatProperty = format => (isUnset(format) ? {} : { marque_format: format });

/** What was served and why, the same for a reader response and an agent observation. */
function resultProperties({ result, reason, htmlBytesBefore: before, htmlBytesAfter: after }) {
  const measured = before !== null && after !== null;
  return {
    marque_result: result,
    marque_reason: reason,
    marque_is_compact: result === "compact",
    marque_is_original: result === "original",
    marque_is_error: result === "error",
    marque_bytes_measured: measured,
    ...(measured
      ? { marque_html_bytes_before: before, marque_html_bytes_after: after, marque_html_bytes_saved: before - after }
      : {}),
  };
}

/** How each schema is sent: the event name, the end of the distinct_id, and the properties of its own. */
const describeResponse = ({ reader, agent, format, metrics, ...event }) => ({
  event: POSTHOG_EVENTS.response,
  source: reader,
  properties: {
    marque_reader: reader,
    ...resultProperties(event),
    ...(metrics === undefined ? {} : metricsProperties(metrics)),
    ...(agent === undefined ? {} : { ...agentProperties(agent), ...formatProperty(format) }),
  },
});
const describeAgentObservation = ({ agent, format, metrics, ...event }) => ({
  event: POSTHOG_EVENTS.agentObservation,
  source: `agent:${agent.family ?? "unknown"}`,
  properties: {
    ...agentProperties(agent),
    ...resultProperties(event),
    ...formatProperty(format),
    ...(metrics === undefined ? {} : metricsProperties(metrics)),
  },
});
// Each stage has a distinct_id of its own, so PostHog cannot join them into one user's funnel.
const describeAction = ({ action, stage, reader, format, outcome }) => ({
  event: POSTHOG_EVENTS.action,
  source: `action:${stage}`,
  properties: {
    marque_action: action,
    marque_action_stage: stage,
    ...(reader === null ? {} : { marque_reader: reader }),
    ...formatProperty(format),
    ...(outcome === null ? {} : { marque_action_outcome: outcome }),
  },
});

const DESCRIBE_BY_SCHEMA = new Map([
  [EVENT_SCHEMA, describeResponse],
  [AGENT_OBSERVATION_SCHEMA, describeAgentObservation],
  [ACTION_EVENT_SCHEMA, describeAction],
]);

/** A checked copy of an event, or null. One of a schema without a mapping here is never sent as another kind. */
function canonicalizeMappedEvent(event) {
  const clone = canonicalizeAnalyticsEvent(event);
  return clone !== null && DESCRIBE_BY_SCHEMA.has(clone.schema) ? clone : null;
}

/**
 * The PostHog event for one marque.response.v1, marque.agent_observation.v1 or
 * marque.action.v1 event, without `api_key`. Its distinct_id names a site,
 * environment and assistant, agent or action stage, never a person.
 *
 * An agent observation is an event of another name without `marque_reader`, so it
 * never counts as a reader response. An action event has another name too. It has
 * the publisher's alias, never an endpoint, and leaves out a reader, format or
 * outcome that is null.
 *
 * The `marque_html_bytes_*` properties keep their first names, and count decoded
 * UTF-8 bytes. `marque_html_bytes_before` is the original HTML.
 * `marque_html_bytes_after` is the representation served, which is Markdown when
 * `marque_format` says so. They are left out unless both counts were measured;
 * `marque_html_bytes_saved` is negative when the served one is larger.
 *
 * An event without `metrics` or `agent` gets none of the properties they add.
 * @param {unknown} event
 * @param {object} options
 * @param {string} options.siteId
 * @param {string} options.idempotencyKey gives the event its UUID
 * @param {string | null} [options.testRunId] for test events only
 * @returns {Promise<object | null>} null when any part is not valid
 */
export async function toPostHogEvent(event, options) {
  const clone = canonicalizeMappedEvent(event);
  const site = read(options, "siteId");
  const testRunId = read(options, "testRunId");
  if (clone === null || !isValidSiteId(site) || !isUsableTestRunId(testRunId, clone.environment)) return null;
  const uuid = await derivePostHogEventUuid(read(options, "idempotencyKey"));
  if (uuid === null) return null;
  const { schema, ts, environment, adapter, page } = clone;
  const { event: name, source, properties } = DESCRIBE_BY_SCHEMA.get(schema)(clone);
  return buildCapture({
    event: name,
    source,
    timestamp: ts,
    uuid,
    schema,
    site,
    environment,
    testRunId,
    properties: { marque_adapter: adapter, marque_page: page, ...properties },
  });
}

// --- Worker health -------------------------------------------------------------

/** Gauges the worker may not know. Each is a count, or null. */
const HEALTH_GAUGES = Object.freeze({
  outboxPending: "marque_outbox_pending",
  outboxDeadLetter: "marque_outbox_dead_letter",
  outboxOldestAgeSeconds: "marque_outbox_oldest_age_seconds",
  runDurationMs: "marque_run_duration_ms",
});
/** What the last run did. Each is a count, 0 by default. */
const HEALTH_COUNTS = Object.freeze({
  batchAttempted: "marque_batch_attempted",
  batchDelivered: "marque_batch_delivered",
  batchRetried: "marque_batch_retried",
  batchDeferred: "marque_batch_deferred",
  batchDeadLettered: "marque_batch_dead_lettered",
  batchFailed: "marque_batch_failed",
});
const HEALTH_KEYS = Object.freeze([
  "schema", "ts", "site", "environment", "workerId", "status",
  "outboxPending", "outboxDeadLetter", "outboxOldestAgeSeconds",
  ...Object.keys(HEALTH_COUNTS), "runDurationMs", "lastErrorReason",
]);

/** Strict contract check of a snapshot. May throw on a hostile getter. */
function isHealthSnapshot(value) {
  return isPlainObject(value) &&
    Reflect.ownKeys(value).length === HEALTH_KEYS.length &&
    HEALTH_KEYS.every(key => Object.prototype.propertyIsEnumerable.call(value, key)) &&
    value.schema === WORKER_HEALTH_SCHEMA &&
    typeof value.ts === "string" && formatTimestamp(value.ts) === value.ts &&
    isValidSiteId(value.site) &&
    EVENT_ENVIRONMENTS.includes(value.environment) &&
    typeof value.workerId === "string" && WORKER_ID.test(value.workerId) &&
    WORKER_HEALTH_STATUSES.includes(value.status) &&
    Object.keys(HEALTH_GAUGES).every(key => value[key] === null || isCount(value[key])) &&
    Object.keys(HEALTH_COUNTS).every(key => isCount(value[key])) &&
    (value.lastErrorReason === null || (typeof value.lastErrorReason === "string" && REASON_CODE.test(value.lastErrorReason)));
}

/** A checked copy of a snapshot in canonical key order, or null. */
function cloneSnapshot(value) {
  try {
    if (!isHealthSnapshot(value)) return null;
    const clone = Object.fromEntries(HEALTH_KEYS.map(key => [key, value[key]]));
    return isHealthSnapshot(clone) ? clone : null;
  } catch {
    return null;
  }
}

/**
 * Build a plain marque.worker_health.v1 snapshot of one worker. Anything invalid
 * gives null, never a guess: a wrong count must not look healthy.
 * @param {object} input
 * @param {Date | number | string} [input.ts] defaults to now
 * @param {string} input.site
 * @param {string} [input.environment] "production" (default) or "test"
 * @param {string} [input.workerId] default "default"; up to 40 lowercase letters, digits and `. _ -`
 * @param {"ok" | "degraded" | "error"} input.status
 * @param {number | null} [input.outboxPending]
 * @param {number | null} [input.outboxDeadLetter]
 * @param {number | null} [input.outboxOldestAgeSeconds]
 * @param {number} [input.batchAttempted]
 * @param {number} [input.batchDelivered]
 * @param {number} [input.batchRetried]
 * @param {number} [input.batchDeferred]
 * @param {number} [input.batchDeadLettered]
 * @param {number} [input.batchFailed]
 * @param {number | null} [input.runDurationMs]
 * @param {string | null} [input.lastErrorReason] a fixed code such as "auth_failed", never error text
 * @returns {object | null}
 */
export function createWorkerHealthSnapshot(input) {
  try {
    const {
      ts, site, environment, workerId = "default", status, outboxPending, outboxDeadLetter, outboxOldestAgeSeconds,
      batchAttempted = 0, batchDelivered = 0, batchRetried = 0, batchDeferred = 0, batchDeadLettered = 0, batchFailed = 0,
      runDurationMs, lastErrorReason,
    } = input;
    return cloneSnapshot({
      schema: WORKER_HEALTH_SCHEMA,
      ts: formatTimestamp(ts),
      site,
      environment: normalizeEnvironment(environment),
      workerId,
      status,
      outboxPending: outboxPending ?? null,
      outboxDeadLetter: outboxDeadLetter ?? null,
      outboxOldestAgeSeconds: outboxOldestAgeSeconds ?? null,
      batchAttempted,
      batchDelivered,
      batchRetried,
      batchDeferred,
      batchDeadLettered,
      batchFailed,
      runDurationMs: runDurationMs ?? null,
      lastErrorReason: lastErrorReason ?? null,
    });
  } catch {
    return null; // not an object, or a getter threw
  }
}

/**
 * The PostHog event for one snapshot, without `api_key`. Values that are null are
 * left out.
 * @param {unknown} snapshot from createWorkerHealthSnapshot()
 * @param {object} options
 * @param {string} options.idempotencyKey gives the event its UUID
 * @param {string | null} [options.testRunId] for test snapshots only
 * @returns {Promise<object | null>} null when any part is not valid
 */
export async function toPostHogWorkerHealthEvent(snapshot, options) {
  const health = cloneSnapshot(snapshot);
  const testRunId = read(options, "testRunId");
  if (health === null || !isUsableTestRunId(testRunId, health.environment)) return null;
  const uuid = await derivePostHogEventUuid(read(options, "idempotencyKey"));
  if (uuid === null) return null;
  const { runDurationMs, ...outboxGauges } = HEALTH_GAUGES;
  const named = names => Object.fromEntries(
    Object.entries(names).filter(([key]) => health[key] !== null).map(([key, name]) => [name, health[key]]),
  );
  return buildCapture({
    event: POSTHOG_EVENTS.workerHealth,
    source: `worker:${health.workerId}`,
    timestamp: health.ts,
    uuid,
    schema: health.schema,
    site: health.site,
    environment: health.environment,
    testRunId,
    properties: {
      marque_worker_id: health.workerId,
      marque_worker_status: health.status,
      ...named({ ...outboxGauges, ...HEALTH_COUNTS, runDurationMs, lastErrorReason: "marque_last_error_reason" }),
    },
  });
}

/** Healthy with nothing waiting and nothing done. Such heartbeats are sent less often. */
const isHealthyIdle = health =>
  health.status === "ok" &&
  (health.outboxPending ?? 0) === 0 &&
  (health.outboxDeadLetter ?? 0) === 0 &&
  Object.keys(HEALTH_COUNTS).every(key => health[key] === 0) &&
  health.lastErrorReason === null;

// --- Responses -----------------------------------------------------------------

const permanent = (reason, status = null) => ({ reason, status, retryable: false, retryAfterMs: null });
const transient = (reason, status = null, retryAfterMs = null) => ({ reason, status, retryable: true, retryAfterMs });

/** Release the connection. Nothing waits for the cancellation. */
function discardBody(response) {
  callHook(() => response?.body?.cancel?.());
}

/**
 * The JSON object in a response body, or null for anything else, including a body
 * over `maxBytes`. `onReader` gets the reader, so that a timeout can cancel it.
 */
async function readJsonObject(response, maxBytes, onReader) {
  const reader = response.body?.getReader?.();
  if (!reader) return null;
  onReader(reader);
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        callHook(() => reader.cancel());
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    callHook(() => reader.cancel());
    throw error; // a broken connection is retried, unlike a complete answer that confirms nothing
  }
  try {
    const body = JSON.parse(text + decoder.decode());
    return isPlainObject(body) ? body : null;
  } catch {
    return null; // the parser's error message quotes the text
  }
}

/** What a 200 means. A login page or a catch-all route also answers 200, so the body must say it was taken. */
function classifyAck(body) {
  const limited = body?.quota_limited;
  if (limited === true || (Array.isArray(limited) && limited.includes("events"))) return permanent("quota_limited", 200);
  // "Ok" from PostHog's current capture service, 1 from older self-hosted ones.
  return permanent(body?.status === "Ok" || body?.status === 1 ? "ack" : "unconfirmed_ack", 200);
}

/** What one response means for the delivery. Reads the body only where the status is not enough. */
async function classifyResponse(response, nowMs, onReader) {
  if (response === null || typeof response !== "object") return transient("network_error");
  const { status: rawStatus, type } = response;
  const status = Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null;
  if (type === "opaqueredirect" || (status >= 300 && status <= 399)) {
    return permanent("redirect_not_allowed", status >= 300 && status <= 399 ? status : null);
  }
  if (status === 200) return classifyAck(await readJsonObject(response, MAX_ACK_BYTES, onReader));
  if (RETRYABLE_STATUSES.has(status)) {
    const retryAfter = callHook(() => response.headers?.get?.("Retry-After"));
    return transient(RETRYABLE_STATUSES.get(status), status, parseRetryAfter(retryAfter, nowMs));
  }
  if (status === 401 || status === 403) return permanent("auth_failed", status);
  if (status === 400) {
    // A refused token is a setup problem. Reported as a bad event, a queue would dead-letter every event.
    const body = await readJsonObject(response, MAX_REFUSAL_BYTES, onReader);
    return permanent(body?.type === "authentication_error" ? "auth_failed" : "client_error", status);
  }
  if (status >= 500) return permanent("permanent_server_error", status);
  if (status >= 400) return permanent("client_error", status);
  return permanent("unconfirmed_status", status);
}

/** Classify a thrown error by name only. Its message and stack can hold the URL. */
const classifyError = error => transient(read(error, "name") === "TimeoutError" ? "timeout" : "network_error");

// --- Sink ----------------------------------------------------------------------

/** What a heartbeat that was not due resolves to. */
const HEALTH_SKIPPED = Object.freeze({
  ok: true,
  outcome: "skipped",
  reason: "health_rate_limited",
  status: null,
  attempts: 0,
  retries: 0,
  retryable: false,
  durationMs: 0,
  idempotencyKey: null,
  eventUuid: null,
  retryAfterMs: null,
});

/** Checked access to the options. The messages are fixed and never quote a value. */
function optionReader(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: PostHog sink options must be an object");
  const fail = (name, rule) => {
    throw new TypeError(`marque: PostHog sink option "${name}" must be ${rule}`);
  };
  return {
    fail,
    integer(name) {
      const value = options[name] === undefined ? POSTHOG_SINK_DEFAULTS[name] : options[name];
      const [min, max] = LIMITS[name];
      if (!Number.isSafeInteger(value) || value < min || value > max) fail(name, `an integer from ${min} to ${max}`);
      return value;
    },
    function(name) {
      const value = options[name];
      if (isUnset(value)) return undefined;
      if (typeof value !== "function") fail(name, "a function");
      return value;
    },
  };
}

/** The allowed site IDs as a Set, or null when any is invalid or there are none. */
function readSiteList(value) {
  try {
    if (typeof value === "string") return null; // iterable, but one character at a time
    const list = new Set(value);
    return list.size > 0 && [...list].every(isValidSiteId) ? list : null;
  } catch {
    return null;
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

/**
 * A sink that sends each valid response, agent observation or action event to
 * PostHog's capture endpoint. Pass it to createAnalyticsCollector() as `onEvent`,
 * or to a queue worker as `sink`.
 *
 * It throws on a bad configuration, with a fixed message that never quotes the
 * host, token or site ID. Pass `host`, `token`, `siteId` and `testRunId` as
 * functions to read them for each delivery: a missing value then fails that
 * delivery, not your deployment.
 *
 * The sink resolves to a frozen diagnostic and never rejects. An event counts as
 * delivered only on a 200 whose JSON body confirms it. Its UUID comes from its
 * Idempotency-Key, so retries, and redeliveries with a stored key, repeat it.
 *
 * `sink.reportWorkerHealth(snapshot, options?)` sends a heartbeat the same way, but
 * no more often than the health intervals allow. It takes a snapshot from
 * createWorkerHealthSnapshot(), or that function's input, where `site` and
 * `environment` default to the sink's own. `options.lastEmittedAtMs` is when the
 * last one was sent, for a worker that keeps no memory between runs.
 * @param {object} options
 * @param {string | URL | (() => string | URL)} options.host such as POSTHOG_HOSTS.us
 * @param {string | (() => string | null | undefined)} options.token project token, never a personal API key
 * @param {string | (() => string | null | undefined)} [options.siteId] required without `allowedSiteIds`
 * @param {Iterable<string>} [options.allowedSiteIds] the sites a call may name as its own `siteId`
 * @param {"production" | "test"} [options.environment] refuse events of the other one
 * @param {string | (() => string | null | undefined)} [options.testRunId] tag for test events; a production
 *   event is refused while it is set
 * @param {boolean} [options.allowLoopbackHttp] also allow http: to 127.0.0.1, localhost and [::1]
 * @param {number} [options.timeoutMs] limit for one attempt, including the response body
 * @param {number} [options.maxRetries] attempts after the first
 * @param {number} [options.maxTotalMs] limit for all attempts and the waits between them
 * @param {number} [options.baseDelayMs] first backoff, doubled for each retry
 * @param {number} [options.maxDelayMs] backoff cap, at least baseDelayMs
 * @param {number} [options.healthMinIntervalMs] shortest time between heartbeats
 * @param {number} [options.healthIdleIntervalMs] the same while healthy and idle, at least healthMinIntervalMs
 * @param {(diagnostic: object) => unknown} [options.onResult] every delivery
 * @param {(diagnostic: object) => unknown} [options.onSuccess] delivered events
 * @param {(diagnostic: object) => unknown} [options.onError] failed deliveries
 * @param {typeof fetch} [options.fetch]
 * @param {() => number} [options.now] epoch milliseconds
 * @param {(ms: number) => Promise<unknown>} [options.sleep]
 * @param {() => number} [options.random] backoff jitter, from 0 to 1
 * @param {() => string | null} [options.generateIdempotencyKey]
 * @returns {((event: object, options?: { waitUntil?: Function, idempotencyKey?: string, siteId?: string,
 *   testRunId?: string, signal?: AbortSignal }) => Promise<object>) & { reportWorkerHealth: Function }}
 */
export function createPostHogSink(options) {
  const option = optionReader(options);
  const { host, token, siteId, allowedSiteIds, environment, testRunId, allowLoopbackHttp = false } = options;
  if (typeof allowLoopbackHttp !== "boolean") option.fail("allowLoopbackHttp", "a boolean");

  const parseHost = raw => normalizeHost(raw, allowLoopbackHttp);
  const parseToken = raw => (isValidPostHogProjectToken(raw) ? raw : null);
  const parseSite = raw => (isValidSiteId(raw) ? raw : null);
  const fixedHost = typeof host === "function" ? null : parseHost(host);
  if (typeof host !== "function" && fixedHost === null) {
    option.fail("host", "an https: URL without credentials, a query or a fragment, or a function");
  }
  if (typeof token !== "function" && !isValidPostHogProjectToken(token)) {
    option.fail("token", "a project token, not a personal API key, or a function");
  }
  const allowed = isUnset(allowedSiteIds) ? null : readSiteList(allowedSiteIds);
  if (!isUnset(allowedSiteIds) && allowed === null) option.fail("allowedSiteIds", "a non-empty iterable of site IDs");
  if (isUnset(siteId)) {
    if (allowed === null) option.fail("siteId", 'given, unless "allowedSiteIds" is');
  } else if (typeof siteId !== "function") {
    if (!isValidSiteId(siteId)) option.fail("siteId", "a site ID or a function");
    if (allowed && !allowed.has(siteId)) option.fail("siteId", 'one of "allowedSiteIds"');
  }
  if (environment !== undefined && !EVENT_ENVIRONMENTS.includes(environment)) option.fail("environment", '"production" or "test"');
  if (!isUnset(testRunId)) {
    if (environment === "production") option.fail("testRunId", 'left out when "environment" is "production"');
    if (typeof testRunId !== "function" && !isValidTestRunId(testRunId)) option.fail("testRunId", "a test run ID or a function");
  }
  const readHost = typeof host === "function" ? host : () => fixedHost;
  const readToken = typeof token === "function" ? token : () => token;
  const readSiteId = typeof siteId === "function" ? siteId : () => siteId;
  const readTestRunId = typeof testRunId === "function" ? testRunId : () => testRunId;

  const timeoutMs = option.integer("timeoutMs");
  const maxRetries = option.integer("maxRetries");
  const maxTotalMs = option.integer("maxTotalMs");
  const baseDelayMs = option.integer("baseDelayMs");
  const maxDelayMs = option.integer("maxDelayMs");
  if (maxDelayMs < baseDelayMs) option.fail("maxDelayMs", 'at least "baseDelayMs"');
  const healthMinIntervalMs = option.integer("healthMinIntervalMs");
  const healthIdleIntervalMs = option.integer("healthIdleIntervalMs");
  if (healthIdleIntervalMs < healthMinIntervalMs) option.fail("healthIdleIntervalMs", 'at least "healthMinIntervalMs"');

  const onResult = option.function("onResult");
  const onSuccess = option.function("onSuccess");
  const onError = option.function("onError");
  // The default looks fetch up per call and keeps its receiver, which Workers require.
  const fetchFn = option.function("fetch") ?? ((input, init) => globalThis.fetch(input, init));
  const now = option.function("now") ?? (() => Date.now());
  const sleep = option.function("sleep");
  const random = option.function("random") ?? (() => Math.random());
  const generateKey = option.function("generateIdempotencyKey") ?? randomIdempotencyKey;

  let lastHealthAttemptAt = -Infinity;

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

  /** One request. Ends within `limitMs`, or on `signal`, even if fetch or the body ignores its abort signal. */
  async function attemptDelivery(target, body, limitMs, signal) {
    if (signal?.aborted) return transient("aborted"); // its event has already fired
    let timer;
    let onAbort;
    let stopped = null;
    let reader = null;
    try {
      const controller = new AbortController();
      const stop = new Promise(resolve => {
        const end = reason => {
          stopped ??= reason;
          resolve(null);
          controller.abort();
          if (reader) callHook(() => reader.cancel());
        };
        timer = setTimeout(end, limitMs, "timeout");
        onAbort = () => end("aborted");
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      const exchange = async () => {
        const response = await fetchFn(target, {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8", Accept: "application/json" },
          body,
          redirect: "manual",
          signal: controller.signal,
        });
        try {
          // A response that arrives after the timeout still holds a connection.
          return stopped ? null : await classifyResponse(response, safeNow(), opened => { reader = opened; });
        } finally {
          if (!reader) discardBody(response);
        }
      };
      return (await Promise.race([exchange(), stop])) ?? transient(stopped);
    } catch (error) {
      return stopped ? transient(stopped) : classifyError(error);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Wait before a retry. False when the budget or `signal` ended it first, even if the sleep hook hangs. */
  const waitToRetry = (delayMs, budgetMs, signal) => new Promise(resolve => {
    if (signal?.aborted) return resolve(false); // its event has already fired
    const timers = [];
    const done = completed => {
      timers.forEach(clearTimeout);
      signal?.removeEventListener("abort", onAbort);
      resolve(completed);
    };
    const onAbort = () => done(false);
    signal?.addEventListener("abort", onAbort, { once: true });
    timers.push(setTimeout(done, budgetMs, false));
    if (!sleep) timers.push(setTimeout(done, delayMs, true));
    // A broken sleep hook only loses the wait: attempts stay bounded.
    else (async () => sleep(delayMs))().catch(noop).then(() => done(true));
    return undefined;
  });

  /** Send one body, with retries. Resolves to the last result and the number of attempts. */
  async function post(target, body, signal) {
    const startedAt = safeNow();
    const remainingMs = () => maxTotalMs - Math.max(0, safeNow() - startedAt);
    let attempts = 0;
    let result = transient("budget_exhausted");
    const aborted = () => ({ ...transient("aborted"), attempts });
    for (;;) {
      const limitMs = remainingMs();
      if (signal?.aborted) return aborted();
      if (limitMs <= 0) return { ...result, attempts };
      attempts += 1;
      result = await attemptDelivery(target, body, Math.min(timeoutMs, limitMs), signal);
      // A final answer stands even if the signal aborted since: a confirmed event must not be sent again.
      if (!result.retryable || attempts > maxRetries) return { ...result, attempts };
      if (signal?.aborted) return aborted();

      const budgetMs = remainingMs();
      if (budgetMs <= 0) return { ...result, attempts }; // the attempt used up the budget, not Retry-After
      const delayMs = result.retryAfterMs ?? backoffMs(attempts);
      if (delayMs >= budgetMs) {
        // Never retry sooner than PostHog asked, or sleep past the budget.
        return { ...result, ...(result.retryAfterMs === null ? {} : { reason: "retry_after_exceeds_budget" }), attempts };
      }
      const waited = await waitToRetry(delayMs, budgetMs, signal);
      if (signal?.aborted) return aborted();
      if (!waited) return { ...result, attempts };
    }
  }

  /** The site one delivery is for, as `{ value }` or `{ reason }`. A call may only name a site the sink allows. */
  function resolveSite(given) {
    if (!isUnset(given) && !isValidSiteId(given)) return { reason: "invalid_site_id" };
    if (!isUnset(given) && allowed) return allowed.has(given) ? { value: given } : { reason: "site_id_mismatch" };
    const own = readSetting(readSiteId, parseSite, "missing_site_id", "invalid_site_id");
    if (own.reason) return own;
    const matches = isUnset(given) ? !allowed || allowed.has(own.value) : given === own.value;
    return matches ? own : { reason: "site_id_mismatch" };
  }

  /**
   * The key, UUID and PostHog event of one delivery, or the `failure` that ends it
   * here. `toCapture` maps the event once its site and test run are known.
   */
  async function prepare(callOptions, eventEnvironment, site, toCapture) {
    // A caller's bad key fails: replacing it would let a redelivery count twice.
    const given = read(callOptions, "idempotencyKey");
    const fail = (reason, key = given) =>
      ({ idempotencyKey: isValidIdempotencyKey(key) ? key : null, eventUuid: null, failure: permanent(reason) });

    if (eventEnvironment === null) return fail("invalid_event");
    if (environment !== undefined && eventEnvironment !== environment) return fail("environment_mismatch");
    if (site.reason) return fail(site.reason);
    const givenRun = read(callOptions, "testRunId");
    // An empty string is an unset environment variable, but only from the sink's own setting.
    const run = isUnset(givenRun)
      ? readSetting(readTestRunId, raw => raw, "unset", "invalid_test_run_id")
      : { value: givenRun };
    if (run.reason === "invalid_test_run_id" || !isUsableTestRunId(run.value, eventEnvironment)) return fail("invalid_test_run_id");
    // Random, not derived from the event: two real visits can be byte-identical.
    const key = given === undefined ? callHook(generateKey) : given;
    const capture = await toCapture({ siteId: site.value, idempotencyKey: key, testRunId: run.value });
    // The rest is already checked, so only the key can have failed.
    return capture === null ? fail("idempotency_key_unavailable", key) : { idempotencyKey: key, eventUuid: capture.uuid, capture };
  }

  /** Send a prepared event and report the outcome. `onSend` runs before the first request, and before anything is awaited. */
  async function send({ idempotencyKey, eventUuid, capture, failure }, callOptions, startedAt, onSend = noop) {
    /** Every field is a fixed code, a number or a checked identifier. */
    const finish = ({ reason, status, retryable, retryAfterMs, attempts = 0 }) => {
      const ok = reason === "ack";
      const diagnostic = Object.freeze({
        ok,
        outcome: ok ? "delivered" : "failed",
        reason,
        status,
        attempts,
        retries: Math.max(0, attempts - 1),
        retryable,
        durationMs: Math.round(Math.max(0, safeNow() - startedAt)),
        idempotencyKey,
        eventUuid,
        retryAfterMs,
      });
      for (const callback of [onResult, ok ? onSuccess : onError]) {
        if (callback) callHook(callback, diagnostic);
      }
      return diagnostic;
    };

    if (failure) return finish(failure);
    const base = readSetting(readHost, parseHost, "missing_host", "invalid_host");
    if (base.reason) return finish(permanent(base.reason));
    const project = readSetting(readToken, parseToken, "missing_token", "invalid_token");
    if (project.reason) return finish(permanent(project.reason));
    const given = read(callOptions, "signal");
    const signal = given instanceof AbortSignal ? given : undefined;
    if (!signal?.aborted) onSend();
    // Built once: every attempt sends the same UUID and body.
    return finish(await post(base.value + CAPTURE_PATH, JSON.stringify({ api_key: project.value, ...capture }), signal));
  }

  /** Keep the platform alive for a delivery. A collector registers the returned promise itself. */
  function track(delivery, callOptions) {
    callHook(() => {
      if (typeof callOptions?.waitUntil === "function") return callOptions.waitUntil(delivery.then(noop, noop));
      return undefined;
    });
    return delivery;
  }

  async function deliver(event, callOptions) {
    const startedAt = safeNow();
    const clone = canonicalizeMappedEvent(event);
    const site = clone === null ? {} : resolveSite(read(callOptions, "siteId"));
    const prepared = await prepare(callOptions, clone?.environment ?? null, site, details => toPostHogEvent(clone, details));
    return send(prepared, callOptions, startedAt);
  }

  /** A checked snapshot and its site, as `{ health, site }`. `health` is null when either is not valid. */
  function resolveHealth(snapshot, callOptions, nowMs) {
    // One that names a schema is finished: it is checked as it is, not completed.
    const isFinished = read(snapshot, "schema") !== undefined;
    const finished = isFinished ? cloneSnapshot(snapshot) : null;
    if (snapshot === null || typeof snapshot !== "object" || (isFinished && finished === null)) return { health: null, site: {} };
    const [own, given] = [finished ? finished.site : read(snapshot, "site"), read(callOptions, "siteId")];
    const site = !isUnset(own) && !isUnset(given) && own !== given ? { reason: "site_id_mismatch" } : resolveSite(own ?? given);
    // Without a usable site, any valid one lets the rest of the snapshot be checked first.
    const health = finished ?? createWorkerHealthSnapshot(callHook(() => ({
      ...snapshot,
      ts: snapshot.ts ?? nowMs,
      site: site.value ?? "unresolved",
      environment: snapshot.environment ?? environment,
    })));
    return { health, site };
  }

  async function deliverHealth(snapshot, callOptions) {
    const startedAt = safeNow();
    const { health, site } = resolveHealth(snapshot, callOptions, startedAt);
    const prepared = await prepare(callOptions, health?.environment ?? null, site, details => toPostHogWorkerHealthEvent(health, details));
    // From here to onSend nothing is awaited, so two calls at once cannot both pass the check.
    if (!prepared.failure) {
      const stored = read(callOptions, "lastEmittedAtMs");
      const lastAt = Math.max(lastHealthAttemptAt, Number.isFinite(stored) ? stored : -Infinity);
      if (startedAt - lastAt < (isHealthyIdle(health) ? healthIdleIntervalMs : healthMinIntervalMs)) return HEALTH_SKIPPED;
    }
    return send(prepared, callOptions, startedAt, () => { lastHealthAttemptAt = startedAt; });
  }

  return Object.assign(
    async function postHogSink(event, callOptions) {
      return track(deliver(event, callOptions), callOptions);
    },
    {
      async reportWorkerHealth(snapshot, callOptions) {
        return track(deliverHealth(snapshot, callOptions), callOptions);
      },
    },
  );
}
