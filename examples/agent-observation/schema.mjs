// The marque.lab.v1 record contract: closed enums, validation and signal
// extraction. Pure functions on standard Web APIs. Every string a record can
// carry is a constant from this file or core/agents.mjs, a trial ID the lab
// owner chose, a marker the server minted or a timestamp; request text never is.
import {
  AGENT_FAMILIES, AGENT_KINDS, AGENT_VERIFICATIONS, agentKindForFamily, isValidAgentFamily,
} from "../../core/agents.mjs";

export { AGENT_FAMILIES, AGENT_KINDS, AGENT_VERIFICATIONS };

export const LAB_SCHEMA = "marque.lab.v1";

export const RECORD_KEYS = Object.freeze([
  "schema", "ts", "environment", "trialId", "condition", "requestType", "method", "responseMarker",
  "classification", "signals", "delivery",
]);
const CLASSIFICATION_KEYS = ["family", "kind", "verification", "prefersMarkdown"];
const SIGNAL_KEYS = [
  "uaClass", "acceptClass", "secFetchMode", "secChUaPresent", "acceptLanguagePresent", "httpSignaturePresent",
  "signatureAgentPresent",
];
const DELIVERY_KEYS = ["status", "servedFormat", "eligibilityReason", "cacheState", "bytesServed", "conditionalRequest"];

/** Lab records are never production data. */
export const ENVIRONMENTS = Object.freeze(["lab_tunnel", "local_test"]);
export const CONDITIONS = Object.freeze(["html_only", "opt_in_markdown", "cached_repeat", "browser_control"]);
export const REQUEST_TYPES = Object.freeze(["document", "js_probe"]);

export const SERVED_FORMATS = Object.freeze(["html_original", "markdown", "json_probe", "not_modified"]);
export const CACHE_STATES = Object.freeze(["no_store", "miss", "hit", "revalidated"]);
export const ELIGIBILITY_REASONS = Object.freeze([
  "eligible_markdown", "markdown_disabled", "markdown_not_preferred", "interactive_agent", "signed_browser_hint",
  "navigation_request", "crawler_not_eligible", "ambiguous_agent", "unsafe_request_header",
  "request_cache_control_malformed", "request_no_transform", "not_reader", "markdown_unavailable", "no_change",
  "js_probe", "not_modified", "other",
]);

export const UA_CLASSES = Object.freeze([
  "known_family", "browser_ua", "cli_or_http_lib", "headless_marker", "missing", "other",
]);
export const ACCEPT_CLASSES = Object.freeze([
  "prefers_markdown", "mentions_markdown_not_preferred", "html_explicit", "wildcard_only", "missing", "other",
]);
export const SEC_FETCH_MODES = Object.freeze([
  "navigate", "nested_navigate", "cors", "no_cors", "same_origin", "other", "absent",
]);

const TRIAL_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MARKER = /^M-[A-Z0-9]{6}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// An offset-less date-time would be read in the host's local zone.
const ISO_INPUT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const MAX_LINE_LENGTH = 4096;

const isBoolean = v => typeof v === "boolean";

export const isSafeTrialId = v => typeof v === "string" && TRIAL_ID.test(v);
export const isSafeMarker = v => typeof v === "string" && MARKER.test(v);
export const isValidFamily = v => v === null || isValidAgentFamily(v);

/**
 * UTC time to the second, e.g. "2026-01-31T09:30:00Z", or null.
 * @param {Date | number | string} [input] a string needs an explicit offset
 * @returns {string | null}
 */
export function formatTimestamp(input = Date.now()) {
  const known = input instanceof Date || typeof input === "number" || (typeof input === "string" && ISO_INPUT.test(input));
  const date = new Date(known ? input : NaN);
  if (Number.isNaN(date.getTime())) return null;
  const ts = date.toISOString().replace(/\.\d{3}Z$/, "Z");
  return TIMESTAMP.test(ts) ? ts : null;
}

const pick = (source, keys) => Object.fromEntries(keys.map(key => [key, source[key]]));

/** The known fields only, in canonical order. */
const canonical = value => ({
  ...pick(value, RECORD_KEYS),
  classification: pick(value.classification, CLASSIFICATION_KEYS),
  signals: pick(value.signals, SIGNAL_KEYS),
  delivery: pick(value.delivery, DELIVERY_KEYS),
});

function hasExactKeys(value, keys) {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** The path of the first bad field, or null when the record is valid. */
function findProblem(r) {
  if (!hasExactKeys(r, RECORD_KEYS)) return "keys";
  if (r.schema !== LAB_SCHEMA) return "schema";
  if (typeof r.ts !== "string" || !TIMESTAMP.test(r.ts) || formatTimestamp(r.ts) !== r.ts) return "ts";
  if (!ENVIRONMENTS.includes(r.environment)) return "environment";
  if (!isSafeTrialId(r.trialId)) return "trialId";
  if (!CONDITIONS.includes(r.condition)) return "condition";
  if (!REQUEST_TYPES.includes(r.requestType)) return "requestType";
  if (r.method !== "GET") return "method";
  if (r.responseMarker !== null && !isSafeMarker(r.responseMarker)) return "responseMarker";

  const c = r.classification;
  if (!hasExactKeys(c, CLASSIFICATION_KEYS)) return "classification";
  if (!isValidFamily(c.family)) return "classification.family";
  if (c.kind !== (agentKindForFamily(c.family) ?? "unknown")) return "classification.kind";
  if (!AGENT_VERIFICATIONS.includes(c.verification) || (c.verification === "unknown") !== (c.family === null)) {
    return "classification.verification";
  }
  if (!isBoolean(c.prefersMarkdown)) return "classification.prefersMarkdown";

  const s = r.signals;
  if (!hasExactKeys(s, SIGNAL_KEYS)) return "signals";
  if (!UA_CLASSES.includes(s.uaClass)) return "signals.uaClass";
  if (!ACCEPT_CLASSES.includes(s.acceptClass)) return "signals.acceptClass";
  if (!SEC_FETCH_MODES.includes(s.secFetchMode)) return "signals.secFetchMode";
  for (const key of SIGNAL_KEYS.slice(3)) if (!isBoolean(s[key])) return `signals.${key}`;

  const d = r.delivery;
  if (!hasExactKeys(d, DELIVERY_KEYS)) return "delivery";
  if (d.status !== 200 && d.status !== 304) return "delivery.status";
  if (!SERVED_FORMATS.includes(d.servedFormat)) return "delivery.servedFormat";
  if (!ELIGIBILITY_REASONS.includes(d.eligibilityReason)) return "delivery.eligibilityReason";
  if (!CACHE_STATES.includes(d.cacheState)) return "delivery.cacheState";
  if (!Number.isSafeInteger(d.bytesServed) || d.bytesServed < 0) return "delivery.bytesServed";
  if (!isBoolean(d.conditionalRequest)) return "delivery.conditionalRequest";

  const notModified = d.status === 304;
  const probe = r.requestType === "js_probe";
  if ((d.servedFormat === "not_modified") !== notModified) return "delivery.servedFormat";
  if ((d.cacheState === "revalidated") !== notModified) return "delivery.cacheState";
  if (notModified && d.bytesServed !== 0) return "delivery.bytesServed";
  if ((d.servedFormat === "json_probe") !== probe) return "delivery.servedFormat";
  if ((notModified || probe) && r.responseMarker !== null) return "responseMarker";
  return null;
}

/**
 * Strict check of a whole record. Never throws, and `reason` names a field of
 * this schema, never the offending value.
 * @param {unknown} value
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateRecord(value) {
  try {
    const field = findProblem(value);
    return field === null ? { ok: true } : { ok: false, reason: `invalid_${field}` };
  } catch {
    return { ok: false, reason: "invalid_input" };
  }
}

/**
 * A canonical record, or null when a field is missing or invalid. Fields
 * outside the schema are not copied. `ts` defaults to now.
 */
export function createRecord(input) {
  try {
    const record = canonical({ ...input, schema: LAB_SCHEMA, ts: formatTimestamp(input.ts) });
    return validateRecord(record).ok ? record : null;
  } catch {
    return null;
  }
}

/** One line of canonical JSON without a trailing newline, or null. */
export function serializeRecord(record) {
  return validateRecord(record).ok ? JSON.stringify(canonical(record)) : null;
}

/** The validated record on one line, or null. */
export function parseRecordLine(line) {
  if (typeof line !== "string" || line.length > MAX_LINE_LENGTH) return null;
  try {
    const value = JSON.parse(line);
    return validateRecord(value).ok ? canonical(value) : null;
  } catch {
    return null;
  }
}

const HEADLESS = /HeadlessChrome|Playwright|Puppeteer|Selenium|PhantomJS/i;
const HTTP_LIBRARY =
  /(?:^|[\s/])(?:curl|wget|python-requests|python-urllib|httpx|aiohttp|undici|node-fetch|node|got|axios|go-http-client|okhttp|libwww-perl|fetch)(?:\/|[\s;)]|$)/i;
const BROWSER_ENGINE = /(?:AppleWebKit|Gecko|Chrome|Safari|Firefox|Edg)\//i;

function classifyUserAgent(ua, family) {
  if (family !== null) return "known_family";
  if (ua === "") return "missing";
  if (HEADLESS.test(ua)) return "headless_marker";
  if (HTTP_LIBRARY.test(ua)) return "cli_or_http_lib";
  return /Mozilla\/5\.0/i.test(ua) && BROWSER_ENGINE.test(ua) ? "browser_ua" : "other";
}

function classifyAccept(accept, prefersMarkdown) {
  if (prefersMarkdown) return "prefers_markdown";
  if (accept === "") return "missing";
  if (/text\/markdown/i.test(accept)) return "mentions_markdown_not_preferred";
  if (/text\/html/i.test(accept)) return "html_explicit";
  return /^\s*\*\/\*\s*(?:;.*)?$/.test(accept) ? "wildcard_only" : "other";
}

const FETCH_MODES = new Map([
  ["", "absent"],
  ["navigate", "navigate"],
  ["nested-navigate", "nested_navigate"],
  ["cors", "cors"],
  ["no-cors", "no_cors"],
  ["same-origin", "same_origin"],
]);

/**
 * Closed enums and booleans about a request. Header text is only matched, never
 * returned, and forwarding headers are never read. A present signature is only
 * present: nothing here checks it.
 * @param {Request} request
 * @param {{ family: string | null, prefersMarkdown: boolean }} classification
 */
export function extractSignals(request, classification) {
  const headers = request.headers;
  const text = name => (headers.get(name) ?? "").trim();
  return {
    uaClass: classifyUserAgent(text("user-agent"), classification.family),
    acceptClass: classifyAccept(text("accept"), classification.prefersMarkdown === true),
    secFetchMode: FETCH_MODES.get(text("sec-fetch-mode").toLowerCase()) ?? "other",
    secChUaPresent: Boolean(headers.get("sec-ch-ua")),
    acceptLanguagePresent: Boolean(headers.get("accept-language")),
    httpSignaturePresent: Boolean(headers.get("signature") && headers.get("signature-input")),
    signatureAgentPresent: Boolean(headers.get("signature-agent")),
  };
}
