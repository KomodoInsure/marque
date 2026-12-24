// The marque.response.v1 event contract: closed enums, validation and the
// Cloudflare Workers Analytics Engine mapping. Pure functions on standard Web
// APIs. Every string an event can carry is a constant from this file, a page ID
// the site owner configured or a region code from the host's own runtime
// metadata; request, response and error text never is.
import { READER_FAMILIES } from "../core/reader.mjs";

export { READER_FAMILIES };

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
 * The optional, closed `metrics` extension. An event has either exactly
 * EVENT_KEYS or exactly EVENT_EXTENDED_KEYS. Inside `metrics`, null means not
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

const DEFAULT_REASONS = new Map([
  ["compact", "optimized"],
  ["original", "not_optimized"],
  ["error", "adapter_error"],
]);

const MAX_ROUTE_LENGTH = 255;
// Leaves printable ASCII only, without URL syntax, wildcards, escapes or HTML delimiters.
const UNSAFE_ROUTE_CHARS = /[\s?#%*\\<>"`\u0000-\u001f\u007f-\uffff]/;
const PAGE_ALIAS = /^[A-Za-z0-9/_-][A-Za-z0-9_./-]{0,127}$/;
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
 * @param {unknown} value
 * @param {string} result one of EVENT_RESULTS
 * @returns {string} one of EVENT_REASONS
 */
export function normalizeReason(value, result) {
  return isReasonForResult(value, result) ? value : (DEFAULT_REASONS.get(result) ?? "adapter_error");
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
 * @param {object} input
 * @returns {object | null} null when reader, result or page is not valid
 */
export function createEvent(input) {
  if (input === null || typeof input !== "object") return null;
  const { ts, environment, adapter, page, reader, result, reason, htmlBytesBefore, htmlBytesAfter } = input;
  if (!READER_FAMILIES.includes(reader) || !EVENT_RESULTS.includes(result)) return null;
  if (!isSafeRoutePath(page) && !isSafePageAlias(page)) return null;
  const bytes = value => (result !== "error" && isByteCount(value) ? value : null);
  const metrics = createMetrics(input, result);
  return {
    schema: EVENT_SCHEMA,
    ts: formatTimestamp(ts),
    environment: normalizeEnvironment(environment),
    adapter: normalizeAdapter(adapter),
    page,
    reader,
    result,
    reason: normalizeReason(reason, result),
    htmlBytesBefore: bytes(htmlBytesBefore),
    htmlBytesAfter: bytes(htmlBytesAfter),
    ...(metrics && { metrics }),
  };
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

/**
 * Strict contract check. Never throws; the reason is a fixed code that never
 * carries the offending value.
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateEvent(value) {
  try {
    if (!isPlainObject(value)) return invalid("not_plain_object");
    const extended = hasExactKeys(value, EVENT_EXTENDED_KEYS);
    if (!extended && !hasExactKeys(value, EVENT_KEYS)) return invalid("invalid_keys");
    if (value.schema !== EVENT_SCHEMA) return invalid("invalid_schema");
    if (!isTimestamp(value.ts)) return invalid("invalid_ts");
    if (!EVENT_ENVIRONMENTS.includes(value.environment)) return invalid("invalid_environment");
    if (!EVENT_ADAPTERS.includes(value.adapter)) return invalid("invalid_adapter");
    if (!isSafeRoutePath(value.page) && !isSafePageAlias(value.page)) return invalid("invalid_page");
    if (!READER_FAMILIES.includes(value.reader)) return invalid("invalid_reader");
    if (!EVENT_RESULTS.includes(value.result)) return invalid("invalid_result");
    if (!isReasonForResult(value.reason, value.result)) return invalid("invalid_reason");
    for (const [key, code] of [["htmlBytesBefore", "invalid_html_bytes_before"], ["htmlBytesAfter", "invalid_html_bytes_after"]]) {
      if (value[key] !== null && (value.result === "error" || !isByteCount(value[key]))) return invalid(code);
    }
    const problem = extended ? metricsProblem(value.metrics, value.result) : null;
    return problem === null ? { ok: true } : invalid(problem);
  } catch {
    return invalid("not_plain_object");
  }
}

const pickInOrder = (source, keys) => Object.fromEntries(keys.map(key => [key, source[key]]));

/**
 * A fresh plain copy in EVENT_KEYS order, with any `metrics` copied in
 * EVENT_METRICS_KEYS order. The copy is what was checked, whatever a getter on
 * the original returns next.
 * @param {unknown} event
 * @returns {object | null} null for an invalid event
 */
export function canonicalizeEvent(event) {
  if (!validateEvent(event).ok) return null;
  try {
    const copy = pickInOrder(event, EVENT_KEYS);
    if (Object.hasOwn(event, "metrics")) copy.metrics = pickInOrder(event.metrics, EVENT_METRICS_KEYS);
    return validateEvent(copy).ok ? copy : null;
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
 * Parse and validate one JSON line.
 * @param {unknown} line
 * @returns {object | null}
 */
export function parseEventLine(line) {
  if (typeof line !== "string") return null;
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return validateEvent(value).ok ? value : null;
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
 * The data point for one event. Analytics Engine samples, so queries weight
 * every double: SUM(_sample_interval * double1). Byte doubles are 0 unless both
 * counts were measured; htmlBytesMeasured counts the events where they were.
 * An event's `metrics` are checked but have no column here.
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
