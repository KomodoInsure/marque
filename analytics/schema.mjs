// The marque.response.v1, marque.agent_observation.v1 and marque.action.v1 event
// contracts: closed enums, validation and the Cloudflare Workers Analytics Engine
// mapping, which has no columns for marque.action.v1. Pure functions on standard
// Web APIs. Every string an event can carry is a constant from this file, a page
// ID or action alias the site owner configured or a region code from the host's
// own runtime metadata; request, response and error text never is.
import {
  AGENT_FAMILIES,
  AGENT_KINDS,
  AGENT_VERIFICATIONS,
  isValidAgentClassification,
} from "../core/agents.mjs";
import { READER_FAMILIES } from "../core/reader.mjs";

export { AGENT_FAMILIES, AGENT_KINDS, AGENT_VERIFICATIONS, READER_FAMILIES };

export const EVENT_SCHEMA = "marque.response.v1";

export const EVENT_KEYS = Object.freeze([
  "schema",
  "ts",
  "environment",
  "adapter",
  "page",
  "reader",
  "result",
  "reason",
  "htmlBytesBefore",
  "htmlBytesAfter",
]);

/**
 * The optional, closed `metrics` extension. An event has exactly EVENT_KEYS or
 * EVENT_EXTENDED_KEYS, and either can also have `agent` with `format`. Inside `metrics`, null means not
 * measured; it is never written as 0.
 */
export const EVENT_METRICS_SCHEMA = "marque.metrics.v1";

export const EVENT_METRICS_KEYS = Object.freeze([
  "schema",
  "format",
  "processingUs",
  "region",
  "compression",
  "compressedBytesBefore",
  "compressedBytesAfter",
]);

export const EVENT_EXTENDED_KEYS = Object.freeze([...EVENT_KEYS, "metrics"]);

/**
 * The optional, closed `agent` extension: core's classifyAgent() result. It
 * holds closed enums and a boolean, never text from the request.
 */
export const EVENT_AGENT_SCHEMA = "marque.agent.v1";

export const EVENT_AGENT_KEYS = Object.freeze(["schema", "family", "kind", "verification", "prefersMarkdown"]);

/**
 * Every set of own keys a marque.response.v1 event can have. An event with an
 * agent carries the format served itself, so that it needs no `metrics` for it.
 */
const RESPONSE_KEY_SETS = [
  EVENT_KEYS,
  EVENT_EXTENDED_KEYS,
  [...EVENT_KEYS, "agent", "format"],
  [...EVENT_EXTENDED_KEYS, "agent", "format"],
];

/** The representation served. */
export const EVENT_FORMATS = Object.freeze(["html", "markdown"]);
export const EVENT_COMPRESSIONS = Object.freeze(["br", "gzip"]);

/** One hour. A sum over a million events stays a safe integer. */
export const MAX_PROCESSING_US = 3_600_000_000;

export const EVENT_ENVIRONMENTS = Object.freeze(["production", "test"]);
export const EVENT_ADAPTERS = Object.freeze(["cloudflare", "vercel", "aws", "static", "custom"]);
export const EVENT_RESULTS = Object.freeze(["compact", "original", "error"]);

// Requests an adapter makes to itself or its origin. They are not reader visits.
export const INTERNAL_SUBREQUEST_HEADERS = Object.freeze([
  "x-marque-bypass",
  "x-marque-origin-fetch",
  "x-middleware-subrequest",
]);

export const EVENT_REASONS = Object.freeze([
  // Compact.
  "optimized",
  "prebuilt",
  // Unchanged.
  "no_change",
  // Request bypasses.
  "query_string",
  "unsafe_request_header",
  "request_cache_control_malformed",
  "request_no_transform",
  "request_bypass",
  // Response bypasses.
  "status_not_200",
  "not_html",
  "unsupported_charset",
  "response_set_cookie",
  "response_signed",
  "cache_control_malformed",
  "cache_control_forbidden",
  "cache_control_not_public",
  "cdn_cache_control_malformed",
  "cdn_cache_control_forbidden",
  "content_length_invalid",
  "too_large",
  "body_unavailable",
  // Core fallbacks.
  "binary_body",
  "stream_error",
  "empty_body",
  "invalid_utf8",
  "malformed_html",
  "html_shell",
  "streamed_suspense",
  "nul_byte",
  "runtime_error",
  // The adapter served the original for a reason of its own.
  "variant_unavailable",
  "not_optimized",
  // Errors.
  "upstream_4xx",
  "upstream_5xx",
  "upstream_error",
  "upstream_timeout",
  "invalid_response",
  "adapter_error",
]);

/**
 * The reasons each result can carry. Together they are exactly EVENT_REASONS.
 * "too_large" is in two: core serves an oversized page as it is, while an
 * adapter whose platform caps the response size has to fail the request.
 */
export const EVENT_REASONS_BY_RESULT = Object.freeze({
  compact: Object.freeze(["optimized", "prebuilt"]),
  original: Object.freeze([
    "no_change",
    "query_string",
    "unsafe_request_header",
    "request_cache_control_malformed",
    "request_no_transform",
    "request_bypass",
    "status_not_200",
    "not_html",
    "unsupported_charset",
    "response_set_cookie",
    "response_signed",
    "cache_control_malformed",
    "cache_control_forbidden",
    "cache_control_not_public",
    "cdn_cache_control_malformed",
    "cdn_cache_control_forbidden",
    "content_length_invalid",
    "too_large",
    "body_unavailable",
    "binary_body",
    "stream_error",
    "empty_body",
    "invalid_utf8",
    "malformed_html",
    "html_shell",
    "streamed_suspense",
    "nul_byte",
    "runtime_error",
    "variant_unavailable",
    "not_optimized",
  ]),
  error: Object.freeze([
    "upstream_4xx",
    "upstream_5xx",
    "upstream_error",
    "upstream_timeout",
    "invalid_response",
    "too_large",
    "adapter_error",
  ]),
});

/**
 * One response to an agent that is not one of READER_FAMILIES by User-Agent. It
 * is a separate schema, so that everything that counts marque.response.v1
 * events keeps counting reader visits only.
 */
export const AGENT_OBSERVATION_SCHEMA = "marque.agent_observation.v1";

export const AGENT_OBSERVATION_KEYS = Object.freeze([
  "schema",
  "ts",
  "environment",
  "adapter",
  "page",
  "agent",
  "result",
  "reason",
  "format",
  "htmlBytesBefore",
  "htmlBytesAfter",
]);

export const AGENT_OBSERVATION_EXTENDED_KEYS = Object.freeze([...AGENT_OBSERVATION_KEYS, "metrics"]);

/** Why core left the page as it is for an agent. A marque.response.v1 event never carries these. */
export const AGENT_OBSERVATION_EXTRA_REASONS = Object.freeze([
  "markdown_unavailable",
  "markdown_not_preferred",
  "ambiguous_agent",
  "interactive_agent",
  "signed_browser_hint",
  "navigation_request",
  "crawler_not_eligible",
]);

export const AGENT_OBSERVATION_REASONS = Object.freeze([...EVENT_REASONS, ...AGENT_OBSERVATION_EXTRA_REASONS]);

export const AGENT_OBSERVATION_REASONS_BY_RESULT = Object.freeze({
  compact: EVENT_REASONS_BY_RESULT.compact,
  original: Object.freeze([...EVENT_REASONS_BY_RESULT.original, ...AGENT_OBSERVATION_EXTRA_REASONS]),
  error: EVENT_REASONS_BY_RESULT.error,
});

/**
 * One step of an action the site owner configured. It is a separate schema, so
 * that everything that counts responses or agent observations keeps doing so.
 * `action` is an alias, never the endpoint. Stages are independent counts:
 * nothing in an event joins one to another, or to a person.
 */
export const ACTION_EVENT_SCHEMA = "marque.action.v1";

export const ACTION_EVENT_KEYS = Object.freeze([
  "schema",
  "ts",
  "environment",
  "adapter",
  "page",
  "action",
  "stage",
  "reader",
  "format",
  "outcome",
]);

export const ACTION_EVENT_STAGES = Object.freeze(["exposure", "invocation", "outcome", "conversion"]);

/** What an "outcome" event reports. Every other stage has a null outcome. */
export const ACTION_EVENT_OUTCOMES = Object.freeze(["success", "unavailable", "invalid", "error"]);

/** The extra reasons for which core turned the request itself down. */
const AGENT_REQUEST_VETO_REASONS = new Set([
  "markdown_not_preferred",
  "ambiguous_agent",
  "interactive_agent",
  "signed_browser_hint",
  "navigation_request",
  "crawler_not_eligible",
]);

const DEFAULT_REASONS = new Map([
  ["compact", "optimized"],
  ["original", "not_optimized"],
  ["error", "adapter_error"],
]);

const MAX_ROUTE_LENGTH = 255;
// Leaves printable ASCII only, without URL syntax, wildcards, escapes or HTML delimiters.
const UNSAFE_ROUTE_CHARS = /[\s?#%*\\<>"`\u0000-\u001f\u007f-\uffff]/;
const PAGE_ALIAS = /^[A-Za-z0-9/_-][A-Za-z0-9_./-]{0,127}$/;
const ACTION_ALIAS = /^[a-z][a-z0-9_-]{0,63}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// A date alone (UTC by definition) or a date-time with an explicit offset. An
// offset-less date-time would be read in the host's local zone.
const ISO_INPUT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

// 2 to 32 lowercase ASCII letters, digits and single inner hyphens, letter first.
const REGION = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){1,31}$/;
// ASCII only before lowercasing: toLowerCase() maps some other letters, such as
// the Kelvin sign, onto ASCII ones.
const REGION_INPUT = /^[ \t]*([A-Za-z0-9-]{2,32})[ \t]*$/;
/** What createEvent() reads for `metrics`, flat on its input or nested. */
const METRICS_FIELDS = EVENT_METRICS_KEYS.filter(key => key !== "schema");
/** The core classification inside `agent`. */
const CLASSIFICATION_FIELDS = EVENT_AGENT_KEYS.filter(key => key !== "schema");

const hasUnsafeSegments = value => value.includes("//") || value.split("/").some(s => s === "." || s === "..");
const isByteCount = value => Number.isSafeInteger(value) && value >= 0;

/**
 * An exact absolute path in printable ASCII with no query, fragment, wildcard,
 * escape, whitespace, HTML delimiter, empty segment or dot segment.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafeRoutePath(value) {
  return (
    typeof value === "string" &&
    value.length <= MAX_ROUTE_LENGTH &&
    value.startsWith("/") &&
    !UNSAFE_ROUTE_CHARS.test(value) &&
    !hasUnsafeSegments(value)
  );
}

/**
 * A page alias chosen by the site owner: up to 128 ASCII letters, digits and
 * `_ . / -`, not starting with a dot, with no empty or dot segment.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafePageAlias(value) {
  return typeof value === "string" && PAGE_ALIAS.test(value) && !hasUnsafeSegments(value);
}

/**
 * An action alias chosen by the site owner: up to 64 lowercase ASCII letters,
 * digits, `_` and `-`, letter first.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSafeActionAlias(value) {
  return typeof value === "string" && ACTION_ALIAS.test(value);
}

function lookupAlias(pageAliases, path) {
  if (pageAliases instanceof Map) return pageAliases.get(path);
  if (pageAliases !== null && typeof pageAliases === "object" && Object.hasOwn(pageAliases, path)) return pageAliases[path];
  return undefined;
}

/**
 * Map each valid enrolled route to the page ID its events carry: the alias when
 * a valid one is configured, else the route itself. Aliases never enroll a
 * route. Invalid routes are dropped.
 * @param {string[] | string} paths exact paths, as an array or comma-separated
 * @param {Record<string, string> | Map<string, string>} [pageAliases]
 * @returns {Map<string, string>}
 */
export function buildPageTable(paths, pageAliases) {
  const table = new Map();
  const routes = typeof paths === "string" ? paths.split(",").map(p => p.trim()) : Array.isArray(paths) ? paths : [];
  for (const route of routes) {
    if (!isSafeRoutePath(route)) continue;
    const alias = lookupAlias(pageAliases, route);
    table.set(route, isSafePageAlias(alias) ? alias : route);
  }
  return table;
}

/**
 * Map each valid configured endpoint path to the alias its events carry. An
 * entry whose endpoint or alias is not valid is dropped: an endpoint never
 * stands in for its alias. Never throws.
 * @param {Record<string, string> | Map<string, string>} actionIds aliases by
 *   root-relative endpoint path
 * @returns {Map<string, string>}
 */
export function buildActionTable(actionIds) {
  const table = new Map();
  try {
    if (actionIds === null || typeof actionIds !== "object" || Array.isArray(actionIds)) return table;
    const entries = actionIds instanceof Map
      ? actionIds
      : Object.keys(actionIds).map(endpoint => [endpoint, readQuietly(actionIds, endpoint)]);
    for (const [endpoint, alias] of entries) {
      if (isSafeRoutePath(endpoint) && isSafeActionAlias(alias)) table.set(endpoint, alias);
    }
  } catch {
    // A hostile object configures nothing more.
  }
  return table;
}

/**
 * A region code such as "us-east-1" or "europe-west4". This checks the
 * shape only: pass the host's own runtime metadata, never a request or response
 * header.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidRegion(value) {
  return typeof value === "string" && REGION.test(value);
}

/**
 * The region code without surrounding spaces or tabs, in lowercase.
 * @param {unknown} value
 * @returns {string | null} null when it is not a region code
 */
export function normalizeRegion(value) {
  const region = typeof value === "string" ? REGION_INPUT.exec(value)?.[1].toLowerCase() : undefined;
  return isValidRegion(region) ? region : null;
}

/**
 * Whole microseconds from 0 to MAX_PROCESSING_US.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidProcessingUs(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_PROCESSING_US;
}

/**
 * Unset means production. Anything unrecognised means test, so a typo can
 * neither pollute production numbers nor be echoed into an event.
 * @param {unknown} value
 * @returns {"production" | "test"}
 */
export function normalizeEnvironment(value) {
  return value === undefined || value === null || value === "" || value === "production" ? "production" : "test";
}

/**
 * @param {unknown} value
 * @returns {string} one of EVENT_ADAPTERS
 */
export function normalizeAdapter(value) {
  return EVENT_ADAPTERS.includes(value) ? value : "custom";
}

/**
 * Whether an event with this result can carry this reason.
 * @param {unknown} reason
 * @param {unknown} result
 * @returns {boolean}
 */
export function isReasonForResult(reason, result) {
  return EVENT_RESULTS.includes(result) && EVENT_REASONS_BY_RESULT[result].includes(reason);
}

/**
 * The reason itself when `result` can carry it, else the default for `result`.
 * Core's newer reasons for turning a request down, which only an agent
 * observation can carry, become the neutral "request_bypass" on an original.
 * @param {unknown} value
 * @param {string} result one of EVENT_RESULTS
 * @returns {string} one of EVENT_REASONS
 */
export function normalizeReason(value, result) {
  if (isReasonForResult(value, result)) return value;
  if (result === "original" && AGENT_REQUEST_VETO_REASONS.has(value)) return "request_bypass";
  return DEFAULT_REASONS.get(result) ?? "adapter_error";
}

/**
 * Whether an agent observation with this result can carry this reason.
 * @param {unknown} reason
 * @param {unknown} result
 * @returns {boolean}
 */
export function isReasonForAgentObservationResult(reason, result) {
  return EVENT_RESULTS.includes(result) && AGENT_OBSERVATION_REASONS_BY_RESULT[result].includes(reason);
}

/**
 * normalizeReason() for agent observations, with the same defaults.
 * @param {unknown} value
 * @param {string} result one of EVENT_RESULTS
 * @returns {string} one of AGENT_OBSERVATION_REASONS
 */
export function normalizeAgentObservationReason(value, result) {
  return isReasonForAgentObservationResult(value, result) ? value : normalizeReason(value, result);
}

/**
 * UTC timestamp with second precision, YYYY-MM-DDTHH:MM:SSZ. Accepts a Date,
 * epoch milliseconds or an ISO 8601 string (a date-time needs an offset or Z).
 * Missing or invalid input means now.
 * @param {Date | number | string} [input]
 * @returns {string}
 */
export function formatTimestamp(input) {
  let ms = NaN;
  if (typeof input === "number") ms = input;
  else if (input instanceof Date) ms = input.getTime();
  else if (typeof input === "string" && ISO_INPUT.test(input)) ms = Date.parse(input);
  const date = new Date(ms);
  // Years outside 0..9999 use an expanded format the contract does not allow.
  const usable = !Number.isNaN(date.getTime()) && date.getUTCFullYear() >= 0 && date.getUTCFullYear() <= 9999;
  return `${(usable ? date : new Date()).toISOString().slice(0, 19)}Z`;
}

function isTimestamp(value) {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  // Reject impossible dates and those Date rolls over, such as February 30.
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && `${date.toISOString().slice(0, 19)}Z` === value;
}

/** Whether an event with this result can carry this format. A served original is never Markdown. */
const isFormatForResult = (format, result) =>
  result === "compact" ? EVENT_FORMATS.includes(format) : result === "original" && format === "html";

/** A property, or undefined when reading it throws: a bad metric must not lose the event. */
function readQuietly(source, key) {
  try {
    return source?.[key];
  } catch {
    return undefined;
  }
}

/** The `metrics` object `input` asks for, or null when it sets none. Unusable values become null. */
function createMetrics(input, result) {
  const nested = readQuietly(input, "metrics");
  const flat = METRICS_FIELDS.map(key => readQuietly(input, key));
  if (nested == null && flat.every(value => value === undefined)) return null;
  const [format, processingUs, region, compression, before, after] = METRICS_FIELDS.map((key, i) =>
    flat[i] === undefined && typeof nested === "object" ? readQuietly(nested, key) : flat[i]);
  // Compressed sizes mean nothing without each other and their codec.
  const compressed =
    result !== "error" && EVENT_COMPRESSIONS.includes(compression) && isByteCount(before) && isByteCount(after);
  return {
    schema: EVENT_METRICS_SCHEMA,
    format: isFormatForResult(format, result) ? format : null,
    processingUs: isValidProcessingUs(processingUs) ? processingUs : null,
    region: normalizeRegion(region),
    compression: compressed ? compression : null,
    compressedBytesBefore: compressed ? before : null,
    compressedBytesAfter: compressed ? after : null,
  };
}

/** The `agent` object for a classification, or null when it is not a valid one. Other keys are ignored. */
function createAgent(source) {
  const classification = Object.fromEntries(CLASSIFICATION_FIELDS.map(key => [key, readQuietly(source, key)]));
  return isValidAgentClassification(classification) ? { schema: EVENT_AGENT_SCHEMA, ...classification } : null;
}

/** Whether a classification says anything: a known agent, or a client that asks for Markdown. */
const hasAgentSignal = agent => agent.family !== null || agent.prefersMarkdown === true;

/** The one observation that needs no signal: its agents contradict each other, so it names none. */
const isAmbiguousOriginal = (reason, result) => result === "original" && reason === "ambiguous_agent";

/** Whether a reader event's agent is its reader, or says nothing about who it is. */
const isAgentOfReader = (agent, reader) => agent.family === null || agent.family === reader;

/** Decoded byte count for an event. Nothing was delivered on an error. */
const eventBytes = (value, result) => (result !== "error" && isByteCount(value) ? value : null);

/**
 * The format for an event that carries one itself, and its `metrics`, which then
 * repeat it. A format alone asks for no metrics: they are null unless the input
 * sets `metrics` or another of its fields.
 */
function createServed(input, result) {
  const nested = readQuietly(input, "metrics");
  const direct = readQuietly(input, "format");
  const requested = direct === undefined ? readQuietly(nested, "format") : direct;
  const format = isFormatForResult(requested, result) ? requested : null;
  const measured = nested != null || METRICS_FIELDS.some(key => key !== "format" && readQuietly(input, key) !== undefined);
  const metrics = measured ? createMetrics(input, result) : null;
  return { format, metrics: metrics && { ...metrics, format } };
}

/**
 * Build a plain event in EVENT_KEYS order. `page` must already be a trusted
 * page ID: this checks its shape, not that the site owner configured it.
 *
 * Both byte counts are decoded UTF-8 bytes, not bytes on the wire.
 * htmlBytesBefore is the original HTML. htmlBytesAfter is the representation
 * served, which is Markdown rather than HTML when metrics.format says so.
 *
 * The event gains `metrics`, in EVENT_METRICS_KEYS order, only when the input
 * sets `metrics` or one of its fields (`format`, `processingUs`, `region`,
 * `compression`, `compressedBytesBefore`, `compressedBytesAfter`) directly. A
 * direct field wins over the same one in `metrics`. `metrics: null` is the same
 * as leaving it out, while a direct field set to null still counts as set.
 *
 * It gains `agent`, in EVENT_AGENT_KEYS order, and then `format` only when the
 * input sets an agent. That must be a valid core classification that names no
 * family other than the reader. `format` alone then adds no `metrics`.
 * @param {object} input
 * @returns {object | null} null when reader, result, page or a given agent is not valid
 */
export function createEvent(input) {
  if (input === null || typeof input !== "object") return null;
  const { ts, environment, adapter, page, reader, result, reason, htmlBytesBefore, htmlBytesAfter } = input;
  if (!READER_FAMILIES.includes(reader) || !EVENT_RESULTS.includes(result)) return null;
  if (!isSafeRoutePath(page) && !isSafePageAlias(page)) return null;
  const givenAgent = readQuietly(input, "agent") ?? null;
  const agent = givenAgent === null ? null : createAgent(givenAgent);
  if (givenAgent !== null && (agent === null || !isAgentOfReader(agent, reader))) return null;
  const { format, metrics } = agent ? createServed(input, result) : { metrics: createMetrics(input, result) };
  return {
    schema: EVENT_SCHEMA,
    ts: formatTimestamp(ts),
    environment: normalizeEnvironment(environment),
    adapter: normalizeAdapter(adapter),
    page,
    reader,
    result,
    reason: normalizeReason(reason, result),
    htmlBytesBefore: eventBytes(htmlBytesBefore, result),
    htmlBytesAfter: eventBytes(htmlBytesAfter, result),
    ...(metrics && { metrics }),
    ...(agent && { agent, format }),
  };
}

/**
 * Build a plain agent observation in AGENT_OBSERVATION_KEYS order. `page` and
 * the byte counts are as in createEvent().
 *
 * `format` is always part of the event, so setting it alone adds no `metrics`.
 * Setting `metrics` or another of its fields does, and `metrics.format` then
 * repeats the event's own.
 * @param {object} input
 * @returns {object | null} null when result, page or agent is not valid, or when
 *   the agent is neither a known family nor a client that asks for Markdown and
 *   the event is not an original with the reason "ambiguous_agent"
 */
export function createAgentObservationEvent(input) {
  if (input === null || typeof input !== "object") return null;
  const { ts, environment, adapter, page, result, reason, htmlBytesBefore, htmlBytesAfter } = input;
  if (!EVENT_RESULTS.includes(result)) return null;
  if (!isSafeRoutePath(page) && !isSafePageAlias(page)) return null;
  const agent = createAgent(readQuietly(input, "agent"));
  if (agent === null || !(hasAgentSignal(agent) || isAmbiguousOriginal(reason, result))) return null;
  const { format, metrics } = createServed(input, result);
  return {
    schema: AGENT_OBSERVATION_SCHEMA,
    ts: formatTimestamp(ts),
    environment: normalizeEnvironment(environment),
    adapter: normalizeAdapter(adapter),
    page,
    agent,
    result,
    reason: normalizeAgentObservationReason(reason, result),
    format,
    htmlBytesBefore: eventBytes(htmlBytesBefore, result),
    htmlBytesAfter: eventBytes(htmlBytesAfter, result),
    ...(metrics && { metrics }),
  };
}

/**
 * Build a plain action event in ACTION_EVENT_KEYS order. `page` and `action`
 * must already be trusted, configured IDs: this checks their shape only. Other
 * properties of the input are ignored. Never throws.
 *
 * `format` belongs to an "exposure" and `outcome` to an "outcome", where each is
 * required. Any other stage takes neither.
 * @param {object} input
 * @returns {object | null} null when page, action, stage, reader, format or
 *   outcome is not valid
 */
export function createActionEvent(input) {
  try {
    if (input === null || typeof input !== "object") return null;
    const { ts, environment, adapter, page, action, stage, reader, format, outcome } = input;
    // validateActionEvent() checks the rest. Unset means null, which only some stages allow.
    const event = {
      schema: ACTION_EVENT_SCHEMA,
      ts: formatTimestamp(ts),
      environment: normalizeEnvironment(environment),
      adapter: normalizeAdapter(adapter),
      page,
      action,
      stage,
      reader: reader ?? null,
      format: format ?? null,
      outcome: outcome ?? null,
    };
    return validateActionEvent(event).ok ? event : null;
  } catch {
    return null;
  }
}

const invalid = reason => ({ ok: false, reason });

const isPlainObject = value =>
  value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;

/** Whether `value` has exactly these own keys, all enumerable, in any order. */
const hasExactKeys = (value, keys) =>
  Reflect.ownKeys(value).length === keys.length && keys.every(k => Object.prototype.propertyIsEnumerable.call(value, k));

/** The fixed code for what is wrong with an event's `metrics`, or null. */
function metricsProblem(metrics, result) {
  if (!isPlainObject(metrics)) return "invalid_metrics";
  if (!hasExactKeys(metrics, EVENT_METRICS_KEYS)) return "invalid_metrics_keys";
  const { schema, format, processingUs, region, compression, compressedBytesBefore: before, compressedBytesAfter: after } = metrics;
  if (schema !== EVENT_METRICS_SCHEMA) return "invalid_metrics_schema";
  if (format !== null && !isFormatForResult(format, result)) return "invalid_format";
  if (processingUs !== null && !isValidProcessingUs(processingUs)) return "invalid_processing_us";
  if (region !== null && !isValidRegion(region)) return "invalid_region";
  const delivered = result !== "error";
  if (compression !== null && !(delivered && EVENT_COMPRESSIONS.includes(compression))) return "invalid_compression";
  if (before !== null && !(delivered && isByteCount(before))) return "invalid_compressed_bytes_before";
  if (after !== null && !(delivered && isByteCount(after))) return "invalid_compressed_bytes_after";
  // All three or none.
  if (compression === null) return before === null && after === null ? null : "invalid_compression";
  if (before === null) return "invalid_compressed_bytes_before";
  return after === null ? "invalid_compressed_bytes_after" : null;
}

/** The fixed code for what is wrong with an event's `agent`, or null. A given `reader` must not contradict it. */
function agentProblem(agent, { requireSignal, reader }) {
  if (!isPlainObject(agent)) return "invalid_agent";
  if (!hasExactKeys(agent, EVENT_AGENT_KEYS)) return "invalid_agent_keys";
  // Read once, so that a getter cannot give each check a different answer.
  const { schema, family, kind, verification, prefersMarkdown } = agent;
  if (schema !== EVENT_AGENT_SCHEMA) return "invalid_agent_schema";
  if (family !== null && !AGENT_FAMILIES.includes(family)) return "invalid_agent_family";
  if (!AGENT_KINDS.includes(kind)) return "invalid_agent_kind";
  if (!AGENT_VERIFICATIONS.includes(verification)) return "invalid_agent_verification";
  if (typeof prefersMarkdown !== "boolean") return "invalid_agent_prefers_markdown";
  // Each value is known, but together they can still contradict each other.
  if (!isValidAgentClassification({ family, kind, verification, prefersMarkdown })) return "invalid_agent";
  if (reader !== undefined && !isAgentOfReader({ family }, reader)) return "invalid_agent";
  return requireSignal && !hasAgentSignal({ family, prefersMarkdown }) ? "agent_no_signal" : null;
}

/** The fixed code for what is wrong with the fields every schema starts with, or null. */
function originProblem(value) {
  if (!isTimestamp(value.ts)) return "invalid_ts";
  if (!EVENT_ENVIRONMENTS.includes(value.environment)) return "invalid_environment";
  if (!EVENT_ADAPTERS.includes(value.adapter)) return "invalid_adapter";
  return isSafeRoutePath(value.page) || isSafePageAlias(value.page) ? null : "invalid_page";
}

/** The fixed code for what is wrong with an event's own `format`, which any `metrics` must repeat, or null. */
function formatProblem({ format, result, metrics }) {
  if (format !== null && !isFormatForResult(format, result)) return "invalid_format";
  return metrics !== undefined && metrics.format !== format ? "invalid_format" : null;
}

/** The fixed code for what is wrong with an event's byte counts, or null. */
function bytesProblem(value) {
  for (const [key, code] of [["htmlBytesBefore", "invalid_html_bytes_before"], ["htmlBytesAfter", "invalid_html_bytes_after"]]) {
    if (value[key] !== null && (value.result === "error" || !isByteCount(value[key]))) return code;
  }
  return null;
}

/**
 * Strict contract check for marque.response.v1. Never throws; the reason is a
 * fixed code that never carries the offending value.
 *
 * `agent` may say nothing here: core reports conflicting signals as unknown,
 * while `reader` still names the reader.
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateEvent(value) {
  try {
    if (!isPlainObject(value)) return invalid("not_plain_object");
    const keys = RESPONSE_KEY_SETS.find(set => hasExactKeys(value, set));
    if (keys === undefined) return invalid("invalid_keys");
    if (value.schema !== EVENT_SCHEMA) return invalid("invalid_schema");
    const origin = originProblem(value);
    if (origin !== null) return invalid(origin);
    if (!READER_FAMILIES.includes(value.reader)) return invalid("invalid_reader");
    if (!EVENT_RESULTS.includes(value.result)) return invalid("invalid_result");
    if (!isReasonForResult(value.reason, value.result)) return invalid("invalid_reason");
    const problem =
      bytesProblem(value) ??
      (keys.includes("metrics") ? metricsProblem(value.metrics, value.result) : null) ??
      (keys.includes("agent")
        ? agentProblem(value.agent, { requireSignal: false, reader: value.reader }) ?? formatProblem(value)
        : null);
    return problem === null ? { ok: true } : invalid(problem);
  } catch {
    return invalid("not_plain_object");
  }
}

/**
 * Strict contract check for marque.agent_observation.v1, with the same
 * guarantees as validateEvent().
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateAgentObservationEvent(value) {
  try {
    if (!isPlainObject(value)) return invalid("not_plain_object");
    const extended = hasExactKeys(value, AGENT_OBSERVATION_EXTENDED_KEYS);
    if (!extended && !hasExactKeys(value, AGENT_OBSERVATION_KEYS)) return invalid("invalid_keys");
    if (value.schema !== AGENT_OBSERVATION_SCHEMA) return invalid("invalid_schema");
    const requireSignal = !isAmbiguousOriginal(value.reason, value.result);
    const identity = originProblem(value) ?? agentProblem(value.agent, { requireSignal });
    if (identity !== null) return invalid(identity);
    if (!EVENT_RESULTS.includes(value.result)) return invalid("invalid_result");
    if (!isReasonForAgentObservationResult(value.reason, value.result)) return invalid("invalid_reason");
    const problem = bytesProblem(value) ?? (extended ? metricsProblem(value.metrics, value.result) : null) ?? formatProblem(value);
    return problem === null ? { ok: true } : invalid(problem);
  } catch {
    return invalid("not_plain_object");
  }
}

/**
 * Strict contract check for marque.action.v1, with the same guarantees as
 * validateEvent().
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateActionEvent(value) {
  try {
    if (!isPlainObject(value)) return invalid("not_plain_object");
    if (!hasExactKeys(value, ACTION_EVENT_KEYS)) return invalid("invalid_keys");
    // Read once, so that a getter cannot give each check a different answer.
    const { schema, ts, environment, adapter, page, action, stage, reader, format, outcome } = value;
    if (schema !== ACTION_EVENT_SCHEMA) return invalid("invalid_schema");
    const origin = originProblem({ ts, environment, adapter, page });
    if (origin !== null) return invalid(origin);
    if (!isSafeActionAlias(action)) return invalid("invalid_action");
    if (!ACTION_EVENT_STAGES.includes(stage)) return invalid("invalid_stage");
    if (reader !== null && !READER_FAMILIES.includes(reader)) return invalid("invalid_reader");
    if (stage === "exposure" ? !EVENT_FORMATS.includes(format) : format !== null) return invalid("invalid_format");
    if (stage === "outcome" ? !ACTION_EVENT_OUTCOMES.includes(outcome) : outcome !== null) return invalid("invalid_outcome");
    return { ok: true };
  } catch {
    return invalid("not_plain_object");
  }
}

/**
 * validateEvent(), validateAgentObservationEvent() or validateActionEvent(),
 * whichever the event's schema asks for. For code that carries events of all
 * three schemas.
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateAnalyticsEvent(value) {
  try {
    if (!isPlainObject(value)) return invalid("not_plain_object");
    const { schema } = value;
    if (schema === AGENT_OBSERVATION_SCHEMA) return validateAgentObservationEvent(value);
    if (schema === ACTION_EVENT_SCHEMA) return validateActionEvent(value);
    return validateEvent(value);
  } catch {
    return invalid("not_plain_object");
  }
}

const pickInOrder = (source, keys) => Object.fromEntries(keys.map(key => [key, source[key]]));

/**
 * A fresh plain copy in EVENT_KEYS order, then any `metrics`, then any `agent`
 * with its `format`, each object in the order of its own keys. The copy is what was checked, whatever a getter on
 * the original returns next.
 * @param {unknown} event
 * @returns {object | null} null for an invalid event
 */
export function canonicalizeEvent(event) {
  if (!validateEvent(event).ok) return null;
  try {
    const copy = pickInOrder(event, EVENT_KEYS);
    if (Object.hasOwn(event, "metrics")) copy.metrics = pickInOrder(event.metrics, EVENT_METRICS_KEYS);
    if (Object.hasOwn(event, "agent")) {
      copy.agent = pickInOrder(event.agent, EVENT_AGENT_KEYS);
      copy.format = event.format;
    }
    return validateEvent(copy).ok ? copy : null;
  } catch {
    return null;
  }
}

/**
 * canonicalizeEvent() for agent observations, in AGENT_OBSERVATION_KEYS order.
 * @param {unknown} event
 * @returns {object | null} null for an invalid event
 */
export function canonicalizeAgentObservationEvent(event) {
  if (!validateAgentObservationEvent(event).ok) return null;
  try {
    const copy = pickInOrder(event, AGENT_OBSERVATION_KEYS);
    copy.agent = pickInOrder(copy.agent, EVENT_AGENT_KEYS);
    if (Object.hasOwn(event, "metrics")) copy.metrics = pickInOrder(event.metrics, EVENT_METRICS_KEYS);
    return validateAgentObservationEvent(copy).ok ? copy : null;
  } catch {
    return null;
  }
}

/**
 * canonicalizeEvent() for action events, in ACTION_EVENT_KEYS order.
 * @param {unknown} event
 * @returns {object | null} null for an invalid event
 */
export function canonicalizeActionEvent(event) {
  if (!validateActionEvent(event).ok) return null;
  try {
    const copy = pickInOrder(event, ACTION_EVENT_KEYS);
    return validateActionEvent(copy).ok ? copy : null;
  } catch {
    return null;
  }
}

/**
 * canonicalizeEvent() for events of all three schemas: marque.response.v1,
 * marque.agent_observation.v1 and marque.action.v1.
 * @param {unknown} event
 * @returns {object | null} null for an invalid event
 */
export function canonicalizeAnalyticsEvent(event) {
  try {
    if (!isPlainObject(event)) return null;
    const { schema } = event;
    if (schema === AGENT_OBSERVATION_SCHEMA) return canonicalizeAgentObservationEvent(event);
    if (schema === ACTION_EVENT_SCHEMA) return canonicalizeActionEvent(event);
    return canonicalizeEvent(event);
  } catch {
    return null;
  }
}

/**
 * One JSON line in canonical key order without a trailing newline, or null for
 * an invalid event.
 * @param {unknown} event
 * @returns {string | null}
 */
export function serializeEvent(event) {
  const canonical = canonicalizeEvent(event);
  return canonical === null ? null : JSON.stringify(canonical);
}

/**
 * serializeEvent() for action events.
 * @param {unknown} event
 * @returns {string | null}
 */
export function serializeActionEvent(event) {
  const canonical = canonicalizeActionEvent(event);
  return canonical === null ? null : JSON.stringify(canonical);
}

/**
 * serializeEvent() for events of all three schemas: marque.response.v1,
 * marque.agent_observation.v1 and marque.action.v1.
 * @param {unknown} event
 * @returns {string | null}
 */
export function serializeAnalyticsEvent(event) {
  const canonical = canonicalizeAnalyticsEvent(event);
  return canonical === null ? null : JSON.stringify(canonical);
}

function parseLine(line, validate) {
  if (typeof line !== "string") return null;
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return validate(value).ok ? value : null;
}

/**
 * Parse and validate one JSON line that holds a marque.response.v1 event.
 * @param {unknown} line
 * @returns {object | null}
 */
export function parseEventLine(line) {
  return parseLine(line, validateEvent);
}

/**
 * Parse and validate one JSON line that holds a marque.action.v1 event.
 * @param {unknown} line
 * @returns {object | null}
 */
export function parseActionEventLine(line) {
  return parseLine(line, validateActionEvent);
}

/**
 * Parse and validate one JSON line that holds an event of any of the three
 * schemas: marque.response.v1, marque.agent_observation.v1 or marque.action.v1.
 * @param {unknown} line
 * @returns {object | null}
 */
export function parseAnalyticsEventLine(line) {
  return parseLine(line, validateAnalyticsEvent);
}

// --- Cloudflare Workers Analytics Engine -------------------------------------

export const ANALYTICS_ENGINE_MAX_INDEX_BYTES = 96;

/** Meaning of blob1, blob2, ... in order. Append only: stored queries use positions. */
export const ANALYTICS_ENGINE_BLOBS = Object.freeze([
  "page",
  "reader",
  "result",
  "reason",
  "environment",
  "adapter",
  "schema",
]);

/** Meaning of double1, double2, ... in order. Append only: stored queries use positions. */
export const ANALYTICS_ENGINE_DOUBLES = Object.freeze([
  "count",
  "compact",
  "original",
  "error",
  "htmlBytesMeasured",
  "htmlBytesBefore",
  "htmlBytesAfter",
  "htmlBytesSaved",
]);

/**
 * The data point for one marque.response.v1 event; an agent observation or action
 * event has none, so it cannot inflate stored reader counts. Analytics Engine samples, so queries weight
 * every double: SUM(_sample_interval * double1). Byte doubles are 0 unless both
 * counts were measured; htmlBytesMeasured counts the events where they were.
 * An event's `metrics` and `agent` are checked but have no column here.
 * htmlBytesSaved (double8) is signed: before - after when both counts were
 * measured, negative if the page grew, and 0 when unmeasured. Its weighted sum
 * therefore equals SUM(_sample_interval * double6) - SUM(_sample_interval * double7)
 * and the net savings cli/report.mjs prints.
 * @param {unknown} event
 * @returns {{ indexes: string[], blobs: string[], doubles: number[] } | null}
 */
export function toAnalyticsEngineDataPoint(event) {
  if (!validateEvent(event).ok) return null;
  if (new TextEncoder().encode(event.reader).byteLength > ANALYTICS_ENGINE_MAX_INDEX_BYTES) return null;
  const { result, htmlBytesBefore: before, htmlBytesAfter: after } = event;
  const measured = before !== null && after !== null;
  return {
    indexes: [event.reader],
    blobs: [event.page, event.reader, event.result, event.reason, event.environment, event.adapter, event.schema],
    doubles: [
      1,
      result === "compact" ? 1 : 0,
      result === "original" ? 1 : 0,
      result === "error" ? 1 : 0,
      measured ? 1 : 0,
      measured ? before : 0,
      measured ? after : 0,
      measured ? before - after : 0,
    ],
  };
}

/**
 * Meaning of blob1, blob2, ... for agent observations, in order. Append only.
 * This is a layout of its own, so write it to a dataset of its own: stored
 * reader queries read other columns at the same positions.
 */
export const ANALYTICS_ENGINE_AGENT_OBSERVATION_BLOBS = Object.freeze([
  "page",
  "agentFamily",
  "agentKind",
  "agentVerification",
  "format",
  "result",
  "reason",
  "environment",
  "adapter",
  "schema",
]);

/** Meaning of double1, double2, ... for agent observations, in order. Append only. */
export const ANALYTICS_ENGINE_AGENT_OBSERVATION_DOUBLES = Object.freeze([
  "count",
  "compact",
  "original",
  "error",
  "prefersMarkdown",
  "htmlBytesMeasured",
  "htmlBytesBefore",
  "htmlBytesAfter",
  "htmlBytesSaved",
]);

/**
 * The data point for one marque.agent_observation.v1 event. The index is the
 * agent's family, or "unknown" when the event names none. A null family or
 * format is an empty blob. Byte doubles are as in
 * toAnalyticsEngineDataPoint().
 * @param {unknown} event
 * @returns {{ indexes: string[], blobs: string[], doubles: number[] } | null}
 *   null for an invalid event or one of another schema
 */
export function toAgentObservationAnalyticsEngineDataPoint(event) {
  const canonical = canonicalizeAgentObservationEvent(event);
  if (canonical === null) return null;
  const { page, agent, format, result, reason, environment, adapter, schema } = canonical;
  const index = agent.family ?? "unknown";
  if (new TextEncoder().encode(index).byteLength > ANALYTICS_ENGINE_MAX_INDEX_BYTES) return null;
  const { htmlBytesBefore: before, htmlBytesAfter: after } = canonical;
  const measured = before !== null && after !== null;
  return {
    indexes: [index],
    blobs: [page, agent.family ?? "", agent.kind, agent.verification, format ?? "", result, reason, environment, adapter, schema],
    doubles: [
      1,
      result === "compact" ? 1 : 0,
      result === "original" ? 1 : 0,
      result === "error" ? 1 : 0,
      agent.prefersMarkdown ? 1 : 0,
      measured ? 1 : 0,
      measured ? before : 0,
      measured ? after : 0,
      measured ? before - after : 0,
    ],
  };
}
