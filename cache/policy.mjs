// HTTP caching policy of the compact page cache: what may be stored and for how
// long, which stored page answers a request, and what an entry looks like. Pure
// functions, standard Web APIs only and nothing host- or store-specific.
//
// A page is stored only when the origin's own headers say a shared cache may
// (RFC 9111), and everything fails closed: anything ambiguous is served but not
// stored. Entries read back from an external store are not trusted either: see
// validateStoredEntry().
import { prefersMarkdown, rejectsMarkdown } from "../core/negotiation.mjs";
import {
  CDN_CACHE_HEADERS, UNSAFE_REQUEST_HEADERS, inspectRequestDelivery, isPublicCacheControl, parseDirectives, parseHtmlContentType,
} from "../core/policy.mjs";

/** The shape of an entry record. A store drops, or never returns, entries of a version it does not know. */
export const CACHE_FORMAT_VERSION = 1;
/**
 * An entry that also names its representation and delivered actions. Only written
 * when a cache needs one of the two, so that plain HTML pages stay readable, both
 * ways, for releases that know version 1 alone. Those reject this one.
 */
const CACHE_EXTENDED_FORMAT_VERSION = 2;

/** The formats a page can be stored in. One cache holds one of them. */
const REPRESENTATIONS = Object.freeze(["html", "markdown"]);

/** Defaults for createCompactHtmlCache(). Sizes are bytes, times are milliseconds. */
export const DEFAULT_CACHE_OPTIONS = Object.freeze({
  maxEntries: 64,
  maxBytes: 4_194_304, // 4 MiB
  maxEntryBytes: 524_288, // 512 KiB
  maxVariantsPerUrl: 4,
  maxTtlMs: 300_000, // 5 min
  // How long an expired page with an ETag is kept so it can be revalidated.
  maxStaleRevalidateMs: 3_600_000, // 1 h
  coalesce: true,
  maxInflight: 64,
  maxCoalescedWaiters: 32,
  maxVaryHeaderBytes: 256,
  // Fetch pages for the cache uncompressed when the reader allows it. Some origins
  // weaken the ETag of a compressed 200 but not of its 304, and then never match.
  requestIdentityEncoding: true,
  // How long a request waits for one operation of an asynchronous store.
  storeTimeoutMs: 250,
});

/** Request headers an origin may name in `Vary` by default. Each value gets its own variant. */
export const SAFE_VARY_HEADERS = Object.freeze(["accept", "accept-language"]);

/** `Vary` names that never split variants: the stored page is always decoded UTF-8. */
export const DECODED_VARY_HEADERS = Object.freeze(["accept-encoding"]);

/** A reader sending any of these wants the origin's own answer to its condition. */
export const CONDITIONAL_REQUEST_HEADERS = Object.freeze([
  "if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range",
]);

/** The fixed part of an entry's size. */
export const ENTRY_OVERHEAD_BYTES = 128;

/** Counters that URLs, and paths, share where one each would grow without bound. */
export const URL_EPOCH_BUCKETS = 256;
export const PATH_EPOCH_BUCKETS = 256;

/** Response headers repeated on a cached page. Everything else, tracing headers included, is dropped. */
export const SAFE_REPLAY_HEADERS = Object.freeze([
  "content-type",
  "content-language",
  "x-robots-tag",
  "x-content-type-options",
  "x-frame-options",
  "referrer-policy",
  "strict-transport-security",
  "permissions-policy",
  "cross-origin-opener-policy",
  "cross-origin-embedder-policy",
  "cross-origin-resource-policy",
  "link",
  "content-security-policy",
  "content-security-policy-report-only",
]);

// Inclusive [min, max] for each numeric option. maxEntryBytes is also capped by maxBytes.
const OPTION_RANGES = Object.freeze({
  maxEntries: [1, 10_000],
  maxBytes: [1024, Number.MAX_SAFE_INTEGER],
  maxEntryBytes: [256, Number.MAX_SAFE_INTEGER],
  maxVariantsPerUrl: [1, 32],
  maxTtlMs: [0, Number.MAX_SAFE_INTEGER], // 0: revalidate every time
  maxStaleRevalidateMs: [0, Number.MAX_SAFE_INTEGER],
  maxInflight: [1, 1024],
  maxCoalescedWaiters: [0, 1024],
  maxVaryHeaderBytes: [16, 4096],
  storeTimeoutMs: [1, 30_000],
});

const OPTION_NAMES = new Set([
  ...Object.keys(DEFAULT_CACHE_OPTIONS),
  "now", "allowedOrigins", "allowedVaryHeaders", "absentOnlyVaryHeaders", "extraReplayHeaders",
  "namespace", "version", "store", "frontCache", "onStoreError", "markdown", "markdownForReaders", "representation",
]);

// Credentials and per-client values. Never a variant key, and never worth
// declaring "always absent": an origin that varies on one is personalised.
const PERSONAL_VARY = /^(?:cookie|authorization|proxy-authorization|poppy-session|user-agent|host|forwarded|cf-access-.*|x-forwarded-.*)$/;

// Headers some proxies or frameworks honour as the real host, scheme, URL or
// method. Which one the origin believed is unknowable here, so a request
// carrying one is never cached.
const URL_OVERRIDE_HEADERS = Object.freeze([
  "x-host", "x-original-host", "x-original-url", "x-original-uri", "x-rewrite-url", "front-end-https", "x-url-scheme",
  "x-http-method-override", "x-method-override", "x-http-method",
]);

// The only X-Forwarded-* names a cached request may carry. Host, proto and port
// are compared with the URL. Any other, such as -prefix, may change the page.
const KNOWN_FORWARDED_HEADERS = new Set(["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"]);

// Also refused as a variant key: secrets under other names, and values that
// differ per client, connection or request and would fill the cache.
const HIGH_CARDINALITY_VARY = new Set([
  ...UNSAFE_REQUEST_HEADERS,
  ...CONDITIONAL_REQUEST_HEADERS,
  ...URL_OVERRIDE_HEADERS,
  "origin", "referer", "via", "from", "cache-control", "pragma", "connection", "content-length",
  "x-real-ip", "true-client-ip", "cf-connecting-ip", "cf-ray", "x-vercel-id", "x-vercel-forwarded-for",
  "x-request-id", "x-correlation-id", "x-trace-id", "traceparent", "tracestate",
]);
const SECRET_VARY = /^x-marque|(?:^|-)(?:auth|authorization|cookie|credentials?|jwt|password|secret|session|signature|token|api-?key)(?:-|$)/;

// Response headers that describe the original body, one response or one
// connection, so they can never be repeated on a cached page.
const FORBIDDEN_REPLAY = new Set([
  "cache-control", ...CDN_CACHE_HEADERS, "expires", "age", "date", "pragma", "vary",
  "etag", "last-modified", "content-md5", "digest", "content-digest", "repr-digest", "want-digest",
  "content-encoding", "content-length", "accept-ranges", "content-range",
  "set-cookie", "signature", "signature-input", "www-authenticate", "proxy-authenticate", "authentication-info",
  "clear-site-data",
  "connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
  "cache-status", "x-cache", "x-cache-hits", "x-served-by", "x-timer",
  "x-request-id", "x-correlation-id", "x-trace-id", "traceparent", "tracestate", "server-timing",
]);
const FORBIDDEN_REPLAY_PREFIX = /^(?:x-marque|x-middleware-|x-vercel-|x-nextjs-|x-amz-cf-|cf-)/;

const FORBIDDEN_DIRECTIVES = ["private", "no-store", "no-transform"];
const FORBIDDEN_RESPONSE_HEADERS = ["set-cookie", "clear-site-data", "signature", "signature-input", "www-authenticate"];
// Edge-Control has its own syntax, so anything not understood here fails closed.
const EDGE_CONTROL_LIFETIMES = ["cache-maxage", "max-age", "s-maxage", "downstream-ttl"];
const EDGE_CONTROL_DIRECTIVES = new Set(["no-cache", ...EDGE_CONTROL_LIFETIMES]);
const MAX_DELTA_SECONDS = 2_147_483_648; // RFC 9111 §1.2.2
const MAX_ETAG_LENGTH = 256;
const MAX_HEADER_PARSE_LENGTH = 2048; // longer Accept-Encoding, Host, forwarding and Markdown type values are not parsed

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/; // everything but tab

/** Without leading and trailing spaces and tabs. A loop: a regular expression is quadratic on long inner runs. */
export function trimOws(value) {
  let start = 0;
  let end = value.length;
  while (start < end && (value[start] === " " || value[start] === "\t")) start++;
  while (end > start && (value[end - 1] === " " || value[end - 1] === "\t")) end--;
  return value.slice(start, end);
}

const encoder = new TextEncoder();
export const utf8Length = value => encoder.encode(value).byteLength;

// One directive of a value core has already validated. Quoted text is consumed
// whole, so nothing inside it is mistaken for a directive.
const DIRECTIVE = /([!#$%&'*+\-.^_`|~0-9A-Za-z]+)[ \t]*(?:=[ \t]*(?:"((?:[^"\\]|\\[^])*)"|([!#$%&'*+\-.^_`|~0-9A-Za-z]+))[ \t]*)?(?:,|$)/g;
const NUMERIC_DIRECTIVES = new Set(["max-age", "s-maxage", "min-fresh", "cache-maxage", "downstream-ttl"]);

/**
 * Core's parseDirectives(), plus every occurrence of each numeric directive, in
 * order, so a caller can see conflicting duplicates (null: no value given).
 * Control characters, which core tolerates inside quoted text, are malformed here.
 * @param {string | null} value
 * @returns {{ names: Set<string>, malformed: boolean, numeric: Map<string, (string | null)[]> }}
 */
export function parseControl(value) {
  const numeric = new Map();
  if (value !== null && CONTROL.test(value)) return { names: new Set(), malformed: true, numeric };
  const { names, malformed } = parseDirectives(value);
  if (!malformed && [...names].some(name => NUMERIC_DIRECTIVES.has(name))) {
    for (const [, rawName, quoted, plain] of value.matchAll(DIRECTIVE)) {
      const name = rawName.toLowerCase();
      if (!NUMERIC_DIRECTIVES.has(name)) continue;
      if (!numeric.has(name)) numeric.set(name, []);
      numeric.get(name).push(quoted ?? plain ?? null);
    }
  }
  return { names, malformed, numeric };
}

/**
 * A delta-seconds directive from all its occurrences. Not valid when any of
 * them is not a plain non-negative integer or when two disagree.
 * @param {(string | null)[] | undefined} values
 * @returns {{ present: false } | { present: true, valid: false } | { present: true, valid: true, seconds: number }}
 */
export function parseDeltaSeconds(values) {
  if (!values || values.length === 0) return { present: false };
  if (!values.every(v => v !== null && /^\d+$/.test(v))) return { present: true, valid: false };
  const seconds = values.map(v => Math.min(Number(v), MAX_DELTA_SECONDS));
  if (seconds.some(v => v !== seconds[0])) return { present: true, valid: false };
  return { present: true, valid: true, seconds: seconds[0] };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const LONG_DAY = "(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)";
const MONTH = `(?<month>${MONTHS.join("|")})`;
const TIME = "(?<hour>\\d{2}):(?<minute>\\d{2}):(?<second>\\d{2})";
const HTTP_DATE_FORMATS = [
  new RegExp(`^${DAY}, (?<day>\\d{2}) ${MONTH} (?<year>\\d{4}) ${TIME} GMT$`), // IMF-fixdate
  new RegExp(`^${LONG_DAY}, (?<day>\\d{2})-${MONTH}-(?<year>\\d{2}) ${TIME} GMT$`), // RFC 850
  new RegExp(`^${DAY} ${MONTH} (?<day>\\d{2}| \\d) ${TIME} (?<year>\\d{4})$`), // asctime
];

/**
 * Epoch milliseconds of one HTTP-date (RFC 9110 §5.6.7), or null. Dates that do
 * not exist, such as 30 Feb, are rejected instead of rolled over. The reference
 * time gives a two-digit year its century.
 */
export function parseHttpDate(value, referenceTimeMs) {
  if (typeof value !== "string") return null;
  const text = trimOws(value);
  const groups = HTTP_DATE_FORMATS.map(format => format.exec(text)?.groups).find(Boolean);
  if (!groups) return null;
  const [day, hour, minute, second] = [groups.day, groups.hour, groups.minute, groups.second].map(Number);
  const month = MONTHS.indexOf(groups.month);
  let year = Number(groups.year);
  if (groups.year.length === 2) {
    // A two-digit year more than 50 years ahead means the previous century.
    const current = new Date(referenceTimeMs).getUTCFullYear();
    year += current - (current % 100);
    if (year > current + 50) year -= 100;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month, day); // unlike Date.UTC, keeps years 0-99
  date.setUTCHours(hour, minute, second);
  const exact =
    date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day &&
    date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
  return exact ? date.getTime() : null;
}

/** The one entity-tag a response carries, or null when it is absent, empty, a list or invalid. */
export function parseSingleEtag(value) {
  if (typeof value !== "string") return null;
  const etag = trimOws(value);
  return etag.length <= MAX_ETAG_LENGTH && /^(?:W\/)?"[\x21\x23-\x7e]+"$/.test(etag) ? etag : null;
}

// One Accept-Encoding member, RFC 9110 §12.5.3: a coding and an optional weight.
const ENCODING_MEMBER = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:[ \t]*;[ \t]*[qQ]=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/;

/**
 * True when an Accept-Encoding value (null: absent) lets the origin answer
 * without a content coding. False when it refuses that, and when it is malformed,
 * too long or contradicts itself: the reader's own header is then sent unchanged.
 */
export function allowsIdentityEncoding(value) {
  if (value === null) return true;
  if (value.length > MAX_HEADER_PARSE_LENGTH) return false;
  if (trimOws(value) === "") return true;
  if (CONTROL.test(value)) return false;
  const members = value.split(",").map(trimOws).filter(Boolean);
  if (members.length === 0) return false;
  const weights = new Map();
  for (const member of members) {
    const match = ENCODING_MEMBER.exec(member);
    if (!match) return false;
    const coding = match[1].toLowerCase();
    const weight = match[2] === undefined ? 1 : Number(match[2]);
    if (weights.has(coding) && weights.get(coding) !== weight) return false;
    weights.set(coding, weight);
  }
  // Without a member of its own, identity takes the weight of "*", else it is acceptable.
  return (weights.get("identity") ?? weights.get("*") ?? 1) > 0;
}

/**
 * What the CDN override headers say: a reason not to store, or the shortest
 * lifetime they allow (null when none is given) and whether to revalidate.
 */
export function inspectCdnHeaders(headers) {
  let capSec = null;
  let requiresRevalidation = false;
  for (const header of CDN_CACHE_HEADERS) {
    const { names, malformed, numeric } = parseControl(headers.get(header));
    const isEdgeControl = header === "edge-control";
    if (malformed) return { reason: "cdn_cache_control_malformed" };
    if (FORBIDDEN_DIRECTIVES.some(d => names.has(d)) || (isEdgeControl && names.has("bypass-cache"))) {
      return { reason: "cdn_cache_control_forbidden" };
    }
    if (isEdgeControl && [...names].some(d => !EDGE_CONTROL_DIRECTIVES.has(d))) return { reason: "unsupported_cdn_cache_control" };
    if (names.has("no-cache")) requiresRevalidation = true;
    for (const directive of isEdgeControl ? EDGE_CONTROL_LIFETIMES : ["s-maxage", "max-age"]) {
      const delta = parseDeltaSeconds(numeric.get(directive));
      if (delta.valid === false) return { reason: "ambiguous_cdn_cache_control" };
      if (delta.present) capSec = Math.min(capSec ?? Infinity, delta.seconds);
    }
  }
  return { reason: null, capSec, requiresRevalidation };
}

/**
 * Whether a 200 or 304 response may be stored, and until when it is fresh.
 *
 * `Cache-Control: public` or a strictly positive unquoted `s-maxage` is
 * required and there is no heuristic lifetime: a response without an explicit
 * one can only be stored for revalidation, which needs an ETag. CDN override
 * headers can shorten the lifetime, never extend it.
 *
 * A refusal has a stable snake_case reason that carries no response data.
 * @param {Headers} headers
 * @param {{ requestTimeMs: number, responseTimeMs: number, maxTtlMs?: number }} times
 *   when the request was sent and its response headers arrived
 * @returns {{ cacheable: false, reason: string } | { cacheable: true, etag: string | null, initialAgeMs: number, responseTimeMs: number, freshUntilMs: number, remainingMs: number, requiresRevalidation: boolean }}
 */
export function computeFreshness(headers, { requestTimeMs, responseTimeMs, maxTtlMs = DEFAULT_CACHE_OPTIONS.maxTtlMs } = {}) {
  const refuse = reason => ({ cacheable: false, reason });
  if (!Number.isFinite(requestTimeMs) || !Number.isFinite(responseTimeMs)) return refuse("invalid_clock");
  if (FORBIDDEN_RESPONSE_HEADERS.some(h => headers.has(h))) return refuse("forbidden_header");

  const rawControl = headers.get("cache-control");
  const { names, malformed, numeric } = parseControl(rawControl);
  if (malformed) return refuse("cache_control_malformed");
  if (names.size === 0) return refuse("cache_control_missing");
  if (FORBIDDEN_DIRECTIVES.some(d => names.has(d))) return refuse("cache_control_forbidden");
  const sMaxAge = parseDeltaSeconds(numeric.get("s-maxage"));
  const maxAge = parseDeltaSeconds(numeric.get("max-age"));
  if (sMaxAge.valid === false || maxAge.valid === false) return refuse("ambiguous_cache_control");
  if (!isPublicCacheControl(rawControl)) return refuse("cache_control_not_public");
  let requiresRevalidation = names.has("no-cache"); // `no-cache="field"` too

  const cdn = inspectCdnHeaders(headers);
  if (cdn.reason) return refuse(cdn.reason);
  if (cdn.requiresRevalidation) requiresRevalidation = true;

  const dateMs = headers.has("date") ? parseHttpDate(headers.get("date"), responseTimeMs) : null;
  if (headers.has("date") && dateMs === null) return refuse("invalid_date");
  const age = headers.get("age");
  if (age !== null && !/^\s*\d+\s*$/.test(age)) return refuse("invalid_age");

  // Age on arrival, RFC 9111 §4.2.3.
  const ageSec = age === null ? 0 : Math.min(Number(age), MAX_DELTA_SECONDS);
  const apparentAgeMs = dateMs === null ? 0 : Math.max(0, responseTimeMs - dateMs);
  const responseDelayMs = Math.max(0, responseTimeMs - requestTimeMs);
  const initialAgeMs = Math.max(apparentAgeMs, ageSec * 1000 + responseDelayMs);

  let lifetimeMs = 0;
  if (sMaxAge.present) lifetimeMs = sMaxAge.seconds * 1000;
  else if (maxAge.present) lifetimeMs = maxAge.seconds * 1000;
  else if (headers.has("expires")) {
    // An invalid date, "0" in particular, means already expired (RFC 9111 §5.3).
    const expiresMs = parseHttpDate(headers.get("expires"), responseTimeMs);
    lifetimeMs = expiresMs === null ? 0 : Math.max(0, expiresMs - (dateMs ?? responseTimeMs));
  } else requiresRevalidation = true;
  if (cdn.capSec !== null) lifetimeMs = Math.min(lifetimeMs, cdn.capSec * 1000);

  const remainingMs = requiresRevalidation ? 0 : Math.min(Math.max(0, lifetimeMs - initialAgeMs), maxTtlMs);
  const etag = parseSingleEtag(headers.get("etag"));
  const freshness = {
    etag, initialAgeMs, responseTimeMs, freshUntilMs: responseTimeMs + remainingMs, remainingMs, requiresRevalidation,
  };
  if (remainingMs === 0 && etag === null) return { cacheable: false, reason: "not_fresh_and_no_etag", ...freshness };
  return { cacheable: true, ...freshness };
}

const effectivePort = url => url.port || (url.protocol === "https:" ? "443" : "80");

// An IPv6 address in brackets, or a name or IPv4 address; then an optional port
// without leading zeros. The URL parser accepts more, such as "%61" for "a" or
// "127.1" for "127.0.0.1", and an origin could repeat such a spelling in its page.
const HOST = /^(?:(\[[0-9a-f:.]+\])|([a-z0-9._-]+))(?::([1-9]\d{0,4}))?$/i;

/** True when a Host value names the URL's host and port. Only case, a default port and IPv6 zeros may differ. */
function hostMatches(value, url) {
  const match = HOST.exec(trimOws(value));
  if (!match) return false;
  const [, ipv6, name, port] = match;
  if (port === undefined ? url.port !== "" : port !== effectivePort(url)) return false;
  if (name !== undefined) return name.toLowerCase() === url.hostname;
  try {
    return new URL(`${url.protocol}//${ipv6}/`).hostname === url.hostname;
  } catch {
    return false;
  }
}

const protoMatches = (value, url) => trimOws(value).toLowerCase() === url.protocol.slice(0, -1);

/**
 * True when a single-hop RFC 7239 `Forwarded` value names no other host or
 * scheme. An unquoted value may hold any character that cannot be mistaken for
 * a delimiter: hosts put ports, IPv6 addresses and base64 there unquoted.
 */
function forwardedMatches(value, url) {
  if (value.includes(",")) return false; // several hops
  const pair = /[ \t]*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=(?:"((?:[^"\\]|\\.)*)"|([^\s;,"\\]+))[ \t]*(?:;|$)/y;
  while (pair.lastIndex < value.length) {
    const match = pair.exec(value);
    if (!match) return false;
    const name = match[1].toLowerCase();
    const parameter = match[2] === undefined ? match[3] : match[2].replace(/\\(.)/g, "$1");
    if (name === "host" && !hostMatches(parameter, url)) return false;
    if (name === "proto" && !protoMatches(parameter, url)) return false;
  }
  return true;
}

/**
 * True when neither Host nor a forwarding header disagrees with the URL the page
 * is cached under, and none is present whose effect on the page is unknown.
 */
export function originConsistent(headers, url) {
  if (URL_OVERRIDE_HEADERS.some(h => headers.has(h))) return false;
  if ([...headers.keys()].some(h => h.startsWith("x-forwarded-") && !KNOWN_FORWARDED_HEADERS.has(h))) return false;
  const agrees = (name, check) => {
    const value = headers.get(name);
    return value === null || (value.length <= MAX_HEADER_PARSE_LENGTH && check(value, url));
  };
  return agrees("host", hostMatches) &&
    agrees("x-forwarded-host", hostMatches) &&
    agrees("x-forwarded-proto", protoMatches) &&
    agrees("x-forwarded-port", value => trimOws(value) === effectivePort(url)) &&
    agrees("forwarded", forwardedMatches);
}

/** `text/html` whose charset is absent, UTF-8 or US-ASCII. Any other parameter fails closed. */
export const isUtf8Html = value =>
  /^[ \t]*text\/html[ \t]*(?:;[ \t]*(?:charset=("?)(?:utf-?8|(?:us-)?ascii)\1[ \t]*)?)?$/i.test(value);

/** True when Content-Type is HTML core accepts: its charset is absent, UTF-8 or US-ASCII. */
export function isCompactHtmlType(value) {
  const type = parseHtmlContentType(value);
  return type !== null && type.charset !== "unsupported";
}

// One media type parameter, RFC 9110 §5.6.6. Nothing after a ";" is an empty one.
const TYPE_PARAMETER =
  /;[ \t]*(?:([!#$%&'*+\-.^_`|~0-9A-Za-z]+)=(?:([!#$%&'*+\-.^_`|~0-9A-Za-z]+)|"((?:[^"\\]|\\.)*)"))?[ \t]*/y;

/**
 * True when Content-Type is Markdown whose charset is absent, or one core accepts
 * for HTML. Stricter than for HTML, whose type is the origin's: this one was
 * written by the transform, so anything malformed or given twice fails closed.
 */
export function isCompactMarkdownType(value) {
  if (typeof value !== "string" || value.length > MAX_HEADER_PARSE_LENGTH || value.includes(",") || CONTROL.test(value)) return false;
  const essence = /^[ \t]*text\/markdown[ \t]*(?=;|$)/i.exec(value);
  if (!essence) return false;
  let charset = null;
  let offset = essence[0].length;
  while (offset < value.length) {
    TYPE_PARAMETER.lastIndex = offset;
    const match = TYPE_PARAMETER.exec(value);
    if (!match) return false;
    offset = TYPE_PARAMETER.lastIndex;
    if (match[1]?.toLowerCase() !== "charset") continue;
    if (charset !== null) return false;
    charset = match[2] ?? match[3].replace(/\\(.)/g, "$1");
  }
  return charset === null || (TOKEN.test(charset) && isCompactHtmlType(`text/html;charset=${charset}`));
}

/** The format a Content-Type declares, or null when it is neither compact HTML nor Markdown. */
export const representationOfType = value =>
  (isCompactHtmlType(value) ? "html" : isCompactMarkdownType(value) ? "markdown" : null);

/**
 * True when a policy or preload holds a nonce. It was made for one response, so
 * it cannot be repeated, and dropping it would weaken the page: do not store.
 */
export const hasNonReplayablePolicy = headers =>
  ["content-security-policy", "content-security-policy-report-only"].some(h => /'nonce-/i.test(headers.get(h) ?? "")) ||
  /;\s*nonce\s*=/i.test(headers.get("link") ?? "");

/** The CDN cache headers present, as immutable [name, value] pairs. */
export const captureCdnHeaders = headers =>
  Object.freeze(CDN_CACHE_HEADERS.filter(name => headers.has(name)).map(name => Object.freeze([name, headers.get(name)])));

export function ensureVaryUserAgent(value) {
  const tokens = (value ?? "").split(",").map(trimOws).filter(Boolean);
  if (!tokens.some(t => t.toLowerCase() === "user-agent")) tokens.push("User-Agent");
  return tokens.join(", ");
}

/** A `Vary` value that covers Accept: unchanged when it already does, or when it is "*". */
export function ensureVaryAccept(value) {
  const tokens = (value ?? "").split(",").map(trimOws).filter(Boolean);
  if (!tokens.some(t => t === "*" || t.toLowerCase() === "accept")) tokens.push("Accept");
  return tokens.join(", ");
}

export function statusOf(response) {
  try {
    return response.status;
  } catch {
    return undefined; // the adapter's transform reports an unusable response
  }
}

export function cancelQuietly(source) {
  try {
    source?.cancel?.()?.catch?.(() => {});
  } catch {
    // A stream that cannot be cancelled is simply dropped.
  }
}

/** The body of a clone of `response`, or null when it is unreadable or over maxBytes. */
export async function readBody(response, maxBytes) {
  let reader;
  try {
    reader = response.clone().body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (!(value instanceof Uint8Array) || total > maxBytes) {
        cancelQuietly(reader); // not awaited: it settles only with the other branch
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch {
    cancelQuietly(reader);
    return null;
  }
}

const isPlainObject = value =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

// The next two read what somebody else made. Every property is read once, through
// its descriptor, so no getter ever runs and nothing extra goes unnoticed.

/** The value of a property that is the object's own, enumerable and no getter. Throws for any other. */
function ownValue(object, name) {
  const property = Object.getOwnPropertyDescriptor(object, name);
  if (!property?.enumerable || !Object.hasOwn(property, "value")) throw new TypeError("not a plain property");
  return property.value;
}

/** The fields of a plain object that has exactly these, as a new object. Throws for anything else. */
function readFields(value, names) {
  if (!isPlainObject(value) || Reflect.ownKeys(value).length !== names.length) throw new TypeError("not the expected fields");
  return Object.fromEntries(names.map(name => [name, ownValue(value, name)]));
}

/** The items of an array that has no holes and no other property, as a new array. Throws for anything else. */
function readItems(value, maxLength = Infinity) {
  if (!Array.isArray(value)) throw new TypeError("not an array");
  const { value: length } = Object.getOwnPropertyDescriptor(value, "length");
  if (length > maxLength || Reflect.ownKeys(value).length !== length + 1) throw new TypeError("not a plain list");
  return Array.from({ length }, (_, i) => ownValue(value, i));
}

function headerNames(option, value, isForbidden) {
  if (!Array.isArray(value)) throw new TypeError(`marque: cache ${option} must be an array of header names`);
  for (const name of value) {
    if (typeof name !== "string" || !TOKEN.test(name) || name !== name.toLowerCase()) {
      throw new TypeError(`marque: cache ${option} needs lowercase header names, got ${JSON.stringify(name)}`);
    }
    if (name === "*" || isForbidden(name)) throw new TypeError(`marque: cache ${option} cannot contain ${name}`);
  }
  return Object.freeze([...new Set(value)].sort());
}

function normalizeOrigin(value) {
  let url = null;
  try {
    url = new URL(value);
  } catch {
    // Reported below.
  }
  // Comparing the whole URL also rejects credentials, a path, a query and a hash.
  if (typeof value !== "string" || !url || !/^https?:$/.test(url.protocol) || url.href !== `${url.origin}/`) {
    throw new TypeError("marque: cache allowedOrigins needs http(s) origins such as \"https://example.com\"");
  }
  return url.origin;
}

/**
 * Validated cache options with every default filled in. Throws a TypeError for
 * anything unknown or out of range.
 * @param {object} options as for createCompactHtmlCache()
 * @param {object} [checks]
 * @param {(value: unknown) => boolean} [checks.validateStore] whether `store` is usable
 * @param {(value: unknown) => boolean} [checks.validateFrontCache] whether an object given as `frontCache` is
 *   usable; only asked about values other than booleans, null and undefined
 */
export function normalizeCacheOptions(options, { validateStore = isCacheStore, validateFrontCache = isPlainObject } = {}) {
  if (!isPlainObject(options)) throw new TypeError("marque: cache options must be a plain object");
  for (const name of Object.keys(options)) {
    if (!OPTION_NAMES.has(name)) throw new TypeError(`marque: unknown cache option ${JSON.stringify(name)}`);
  }
  const config = {};
  for (const [name, [min, max]] of Object.entries(OPTION_RANGES)) {
    const value = options[name] ?? DEFAULT_CACHE_OPTIONS[name];
    if (options[name] === null || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new TypeError(`marque: cache ${name} must be an integer from ${min} to ${max}`);
    }
    config[name] = value;
  }
  if (options.maxEntryBytes === undefined) config.maxEntryBytes = Math.min(config.maxEntryBytes, config.maxBytes);
  if (config.maxEntryBytes > config.maxBytes) throw new TypeError("marque: cache maxEntryBytes must not exceed maxBytes");

  const {
    coalesce = DEFAULT_CACHE_OPTIONS.coalesce,
    requestIdentityEncoding = DEFAULT_CACHE_OPTIONS.requestIdentityEncoding,
    now = () => Date.now(),
    allowedOrigins,
    store,
    frontCache = false,
    onStoreError,
    markdown = false,
    markdownForReaders = false,
    representation,
  } = options;
  if (typeof coalesce !== "boolean") throw new TypeError("marque: cache coalesce must be a boolean");
  if (typeof requestIdentityEncoding !== "boolean") throw new TypeError("marque: cache requestIdentityEncoding must be a boolean");
  if (typeof markdown !== "boolean") throw new TypeError("marque: cache markdown must be a boolean");
  if (typeof markdownForReaders !== "boolean") throw new TypeError("marque: cache markdownForReaders must be a boolean");
  if (representation !== undefined) {
    if (!REPRESENTATIONS.includes(representation)) throw new TypeError('marque: cache representation must be "html" or "markdown"');
    if (markdown) throw new TypeError("marque: cache representation cannot be combined with markdown: true");
    if (markdownForReaders) throw new TypeError("marque: cache representation cannot be combined with markdownForReaders: true");
  }
  if (typeof now !== "function") throw new TypeError("marque: cache now must be a function");
  if (allowedOrigins !== undefined && (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0)) {
    throw new TypeError("marque: cache allowedOrigins must be a non-empty array");
  }
  if (store !== undefined && !validateStore(store)) {
    throw new TypeError("marque: cache store must have getUrl, put, invalidateUrl, invalidatePath and clear methods");
  }
  if (frontCache !== null && typeof frontCache !== "boolean" && !validateFrontCache(frontCache)) {
    throw new TypeError("marque: cache frontCache must be a boolean, memory store options or a memory store");
  }
  if (onStoreError !== undefined && typeof onStoreError !== "function") {
    throw new TypeError("marque: cache onStoreError must be a function");
  }
  const { allowedVaryHeaders = SAFE_VARY_HEADERS, absentOnlyVaryHeaders = [], extraReplayHeaders = [] } = options;
  return {
    ...config,
    ...normalizeScope({ namespace: options.namespace, version: options.version }),
    coalesce,
    requestIdentityEncoding,
    markdown,
    markdownForReaders: markdown && markdownForReaders,
    representation: representation ?? null, // null: HTML only, also without a declared type
    now,
    store,
    frontCache: frontCache ?? false,
    onStoreError,
    allowedOrigins: allowedOrigins ? new Set(allowedOrigins.map(normalizeOrigin)) : null,
    allowedVaryHeaders: headerNames("allowedVaryHeaders", allowedVaryHeaders,
      h => PERSONAL_VARY.test(h) || HIGH_CARDINALITY_VARY.has(h) || SECRET_VARY.test(h)),
    absentOnlyVaryHeaders: headerNames("absentOnlyVaryHeaders", absentOnlyVaryHeaders, h => PERSONAL_VARY.test(h)),
    replayHeaders: Object.freeze([...new Set([
      ...SAFE_REPLAY_HEADERS,
      ...headerNames("extraReplayHeaders", extraReplayHeaders, h => FORBIDDEN_REPLAY.has(h) || FORBIDDEN_REPLAY_PREFIX.test(h)),
    ])]),
  };
}

// --- Scopes, hashes and encodings ----------------------------------------------

const SCOPE_PART = /^[A-Za-z0-9._:-]{1,64}$/;
const isScopePart = value => typeof value === "string" && SCOPE_PART.test(value);

/**
 * The part of a shared store that one cache may see. Two caches share pages
 * only when both `namespace` and `version` are equal.
 * @param {{ namespace?: string, version?: string }} [scope]
 * @returns {Readonly<{ namespace: string, version: string }>}
 */
export function normalizeScope({ namespace = "default", version = "1" } = {}) {
  for (const [name, value] of Object.entries({ namespace, version })) {
    if (!isScopePart(value)) {
      throw new TypeError(`marque: cache ${name} must be 1 to 64 letters, digits, ".", "_", ":" or "-"`);
    }
  }
  return Object.freeze({ namespace, version });
}

/** One string per scope. The lengths keep ("a:b", "c") and ("a", "b:c") apart. */
export const scopeKey = ({ namespace, version }) => `${namespace.length}:${namespace}:${version.length}:${version}`;

/** A number from 0 to buckets - 1 for a URL or path: 32-bit FNV-1a, folded. */
export function urlBucket(value, buckets = URL_EPOCH_BUCKETS) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 0x01000193);
  hash ^= hash >>> 16;
  return ((hash ^ (hash >>> 8)) >>> 0) % buckets;
}

/** Random lowercase hex digits. Some hosts allow this only while a request is handled, so do not call it at import. */
export function randomHex(byteLength = 16) {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

const BASE64_CHUNK = 0x8000; // arguments per call: a whole page at once would overflow the call stack

/** @param {Uint8Array} bytes */
export function encodeBase64(bytes) {
  const parts = [];
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK) parts.push(String.fromCharCode(...bytes.subarray(i, i + BASE64_CHUNK)));
  return btoa(parts.join(""));
}

/**
 * The bytes of a padded base64 string without whitespace, or null for anything else.
 * @param {string} str
 * @returns {Uint8Array | null}
 */
export function decodeBase64(str) {
  if (typeof str !== "string" || str.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(str)) return null;
  try {
    const binary = atob(str);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** Length of the padded base64 text of this many bytes. */
export const base64Length = byteLength => Math.ceil(byteLength / 3) * 4;

/**
 * True when the object itself, not a copy or something inheriting from it, was
 * marked with this symbol and has these methods. The symbols are global, so that
 * two installed copies of this module recognise each other's objects.
 * @param {unknown} value
 * @param {symbol} brand
 * @param {string[]} [methods]
 */
export function hasBrand(value, brand, methods = []) {
  try {
    return value !== null && typeof value === "object" && Object.hasOwn(value, brand) && value[brand] === true &&
      methods.every(name => typeof value[name] === "function");
  } catch {
    return false;
  }
}

const STORE_METHODS = Object.freeze(["getUrl", "put", "invalidateUrl", "invalidatePath", "clear"]);
const OPTIONAL_STORE_METHODS = Object.freeze(["beginFetch", "renew", "supersede", "validate", "deleteEntry", "stats"]);

/**
 * True when the value has the methods of a cache store. The optional ones may be
 * missing, but not be something other than a function.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isCacheStore(value) {
  if (value === null || typeof value !== "object") return false;
  return STORE_METHODS.every(name => typeof value[name] === "function") &&
    OPTIONAL_STORE_METHODS.every(name => value[name] === undefined || typeof value[name] === "function");
}

// --- Requests and variants -------------------------------------------------------

/**
 * True when a request may be answered with Markdown, which this cache of HTML
 * pages neither holds nor stores. Core alone reads Accept.
 */
function mayWantMarkdown(request, headers, config) {
  const accept = headers.get("accept");
  if (prefersMarkdown(accept) === true) return true;
  if (config.markdownForReaders !== true) return false;
  const pathname = new URL(request.url).pathname;
  const delivery = inspectRequestDelivery(request, [pathname], { markdown: true, markdownForReaders: true });
  return delivery.mode === "reader" && rejectsMarkdown(accept) === false;
}

/**
 * What the cache needs to know about a request, or null when the request must
 * not touch it: its answer may be private, and says nothing about the public
 * page. Checked before any lookup, store or wait.
 *
 * `mode` is "cache", or "no-store" or "conditional" for a public request that
 * wants the origin's own answer. That answer is never stored, but it can show
 * that a stored page is no longer valid. A request that is both is "conditional":
 * its 304 answers the reader's own validator.
 *
 * `acceptEncoding` replaces the reader's Accept-Encoding upstream when it is not
 * null. It always is null outside "cache" mode.
 */
export function inspectRequest(request, canonicalUrl, config) {
  try {
    if (request.method !== "GET") return null;
    const url = new URL(canonicalUrl ?? request.url);
    if (!/^https?:$/.test(url.protocol) || url.origin === "null" || url.search !== "") return null;
    if (config.allowedOrigins && !config.allowedOrigins.has(url.origin)) return null;

    const { headers } = request;
    if (config.markdown === true && mayWantMarkdown(request, headers, config)) return null;
    if (!originConsistent(headers, url)) return null;
    if ([...UNSAFE_REQUEST_HEADERS, ...config.absentOnlyVaryHeaders].some(h => headers.has(h))) return null;
    if ([...headers.keys()].some(h => h.startsWith("cf-access-"))) return null;

    const { names, malformed, numeric } = parseControl(headers.get("cache-control"));
    if (malformed || names.has("no-transform") || names.has("only-if-cached")) return null;
    const maxAge = parseDeltaSeconds(numeric.get("max-age"));
    const minFresh = parseDeltaSeconds(numeric.get("min-fresh"));
    if (maxAge.valid === false || minFresh.valid === false) return null;
    const noStore = names.has("no-store");
    const conditional = CONDITIONAL_REQUEST_HEADERS.some(h => headers.has(h));
    const pragma = parseControl(headers.get("pragma"));

    const varyValues = new Map();
    for (const name of config.allowedVaryHeaders) {
      const raw = headers.get(name);
      if (raw === null) {
        varyValues.set(name, "0"); // absent, which is not the same as empty
        continue;
      }
      // Control characters could imitate the separators of a variant key.
      if (utf8Length(raw) > config.maxVaryHeaderBytes || CONTROL.test(raw)) return null;
      // Otherwise exact: the origin may tell values apart by case or spacing.
      varyValues.set(name, `1:${trimOws(raw)}`);
    }
    const forceValidate =
      names.has("no-cache") || maxAge.seconds === 0 || pragma.malformed || pragma.names.has("no-cache");
    const mode = conditional ? "conditional" : noStore ? "no-store" : "cache";
    const wantsIdentity =
      mode === "cache" && config.requestIdentityEncoding && allowsIdentityEncoding(headers.get("accept-encoding"));
    return {
      request,
      mode,
      acceptEncoding: wantsIdentity ? "identity" : null,
      canonicalUrl: url.origin + url.pathname,
      pathname: url.pathname,
      varyValues,
      forceValidate,
      maxAgeMs: maxAge.present ? maxAge.seconds * 1000 : null,
      minFreshMs: minFresh.present ? minFresh.seconds * 1000 : null,
    };
  } catch {
    return null;
  }
}

/** This reader's values of these headers, as one string. Only `varyValues` is read. */
export const variantOf = (reader, names) => names.map(name => `${name}=${reader.varyValues.get(name)}`).join("\x1e");

/**
 * The header values in a variant that variantOf() made for these names, null for an
 * absent header. Null instead of a list when it did not make it.
 */
function variantValues(variant, names) {
  if (names.length === 0) return variant === "" ? [] : null;
  const parts = variant.split("\x1e");
  if (parts.length !== names.length) return null;
  const values = [];
  for (const [i, name] of names.entries()) {
    const value = parts[i].startsWith(`${name}=`) ? parts[i].slice(name.length + 1) : "";
    if (value !== "0" && !value.startsWith("1:")) return null;
    if (CONTROL.test(value)) return null;
    values.push(value === "0" ? null : value.slice(2));
  }
  return values;
}

const variantKeyOf = (varySignature, variant) => `${varySignature}\x1f${variant}`;
const entryKeyOf = (canonicalUrl, variantKey) => `${canonicalUrl}\0${variantKey}`;

/** The variant an upstream `Vary` selects for this request, or `ok: false` when it cannot be cached. */
export function parseVary(headers, reader, { allowedVaryHeaders, absentOnlyVaryHeaders }) {
  const tokens = (headers.get("vary") ?? "").split(",").map(trimOws).filter(Boolean);
  if (tokens.includes("*")) return { ok: false, reason: "vary_wildcard" };
  if (!tokens.every(t => TOKEN.test(t))) return { ok: false, reason: "vary_malformed" };
  const names = [...new Set(tokens.map(t => t.toLowerCase()))].sort();
  const splitting = [];
  const absent = [];
  for (const name of names) {
    if (DECODED_VARY_HEADERS.includes(name)) continue;
    if (absentOnlyVaryHeaders.includes(name) && !reader.request.headers.has(name)) absent.push(name);
    else if (allowedVaryHeaders.includes(name)) splitting.push(name);
    else return { ok: false, reason: "vary_unsafe" };
  }
  const varySignature = names.join(",");
  return { ok: true, varySignature, splitting, absent, variantKey: variantKeyOf(varySignature, variantOf(reader, splitting)) };
}

/** True when the entry is the variant this request selects. */
export const selects = (entry, reader) =>
  entry.canonicalUrl === reader.canonicalUrl &&
  entry.variant === variantOf(reader, entry.splitting) &&
  entry.absent.every(h => !reader.request.headers.has(h));

/** True while the entry is fresh by the origin's headers. A clock that went back makes its age unknown. */
export const isEntryFresh = (entry, nowMs) =>
  !entry.requiresRevalidation && nowMs >= entry.responseTimeMs && nowMs < entry.freshUntilMs;

// A record cut to this cache's limits -> the lifetimes it is stored with, see validateStoredEntry().
const storedLifetimes = new WeakMap();

/**
 * True when the entry is no longer fresh for any cache that shares the store. This
 * cache's own limits do not count, and neither does a clock that is unusable or
 * behind that of the instance which stored it: they say nothing about the entry.
 */
export const isStoredEntryStale = (entry, nowMs) =>
  Number.isFinite(nowMs) && nowMs >= entry.responseTimeMs && nowMs >= (storedLifetimes.get(entry) ?? entry).freshUntilMs;

/** True when no cache that shares the store can use the entry any more, not even to revalidate it. */
export const isStoredEntryExpired = (entry, nowMs) =>
  isStoredEntryStale(entry, nowMs) && (entry.etag === null || nowMs > (storedLifetimes.get(entry) ?? entry).staleUntilMs);

/** True when this reader also accepts the entry without asking the origin. */
export function satisfiesRequest(entry, reader, nowMs) {
  if (reader.forceValidate || !isEntryFresh(entry, nowMs)) return false;
  const ageMs = entry.initialAgeMs + (nowMs - entry.responseTimeMs);
  return (reader.maxAgeMs === null || ageMs <= reader.maxAgeMs) &&
    (reader.minFreshMs === null || entry.freshUntilMs - nowMs >= reader.minFreshMs);
}

// --- Delivered actions -------------------------------------------------------------

const MAX_DELIVERED_ACTIONS = 8;
const MAX_ACTION_ENDPOINT_LENGTH = 255;
const ACTION_ENDPOINT = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*\/?)?$/;
const DOT_SEGMENT = /\/\.\.?(?:\/|$)/;

/** What a page without actions delivers. One frozen list for all of them. */
export const EMPTY_DELIVERED_ACTIONS = Object.freeze([]);

const isActionEndpoint = value =>
  typeof value === "string" && value.length <= MAX_ACTION_ENDPOINT_LENGTH && ACTION_ENDPOINT.test(value) && !DOT_SEGMENT.test(value);

/**
 * The actions a page describes to its reader, as a new, deeply frozen list, or
 * null when anything about the given one is not exactly as expected. They say what
 * to count, so they hold a path of the site and a format, and nothing about the
 * reader: a longer list, another property or a getter is refused, not left out.
 * @param {unknown} value
 * @param {"html" | "markdown" | null} [expectedFormat] the format of the page: all actions must have it. Null when
 *   that is unknown: then there can be none. Undefined does not compare.
 * @returns {ReadonlyArray<Readonly<{ endpoint: string, format: "html" | "markdown" }>> | null}
 */
export function normalizeDeliveredActions(value, expectedFormat) {
  try {
    const actions = readItems(value, MAX_DELIVERED_ACTIONS).map(item => Object.freeze(readFields(item, ["endpoint", "format"])));
    if (actions.length === 0) return EMPTY_DELIVERED_ACTIONS;
    const valid =
      actions.every(({ endpoint, format }) =>
        isActionEndpoint(endpoint) && REPRESENTATIONS.includes(format) && (expectedFormat === undefined || format === expectedFormat)) &&
      new Set(actions.map(({ endpoint }) => endpoint)).size === actions.length;
    return valid ? Object.freeze(actions) : null;
  } catch {
    return null; // a proxy may throw anything
  }
}

// --- Entries --------------------------------------------------------------------

/** The allowlisted response headers present, as immutable [name, value] pairs. */
export const captureReplayHeaders = (headers, { replayHeaders }) =>
  Object.freeze(replayHeaders.filter(name => headers.has(name)).map(name => Object.freeze([name, headers.get(name)])));

/** True for an entry that names its representation and delivered actions. One that does not is HTML without any. */
const isExtended = entry => entry.formatVersion === CACHE_EXTENDED_FORMAT_VERSION;

/** What an entry counts for against maxEntryBytes and maxBytes: body, headers, key and a fixed overhead. */
export function computeEntrySizeBytes(fields) {
  const strings = [fields.key, fields.canonicalUrl, fields.varySignature, fields.compactVary, fields.etag ?? "",
    ...fields.replayHeaders.flat(), ...fields.cdnHeaders.flat()];
  if (isExtended(fields)) strings.push(fields.representation, ...fields.deliveredActions.flatMap(({ endpoint, format }) => [endpoint, format]));
  return strings.reduce((sum, s) => sum + utf8Length(s), fields.bodyBytes.byteLength + ENTRY_OVERHEAD_BYTES);
}

const ENTRY_META_FIELDS = Object.freeze([
  "formatVersion", "key", "canonicalUrl", "pathname", "varySignature", "variantKey", "splitting", "absent", "variant",
  "etag", "initialAgeMs", "responseTimeMs", "freshUntilMs", "staleUntilMs", "requiresRevalidation",
  "cdnHeaders", "replayHeaders", "compactVary", "order", "lineageId", "htmlBytesBefore", "htmlBytesAfter", "sizeBytes",
]);
/** What an extended entry has besides. An entry of version 1 has no such property at all. */
const EXTENDED_META_FIELDS = Object.freeze(["representation", "deliveredActions"]);
const metaFieldsOf = entry => (isExtended(entry) ? [...ENTRY_META_FIELDS, ...EXTENDED_META_FIELDS] : ENTRY_META_FIELDS);

const freezePairs = pairs => Object.freeze(pairs.map(([name, value]) => Object.freeze([name, value])));

// Records made here, whose fields are consistent and whose size is right.
const records = new WeakSet();

/** Freeze the known fields as a record. Every other property is left out. Delivered actions are already frozen. */
function makeRecord(fields) {
  const record = Object.freeze({
    ...Object.fromEntries(metaFieldsOf(fields).map(name => [name, fields[name]])),
    splitting: Object.freeze([...fields.splitting]),
    absent: Object.freeze([...fields.absent]),
    cdnHeaders: freezePairs(fields.cdnHeaders),
    replayHeaders: freezePairs(fields.replayHeaders),
    bodyBytes: fields.bodyBytes,
    sizeBytes: computeEntrySizeBytes(fields),
  });
  records.add(record);
  return record;
}

/**
 * An immutable entry. The key, `staleUntilMs`, `htmlBytesAfter` and `sizeBytes`
 * are derived; a renewed page is a new entry.
 *
 * `order` is the position of the upstream fetch among all fetches of the scope,
 * and `lineageId` names the stored 200 body: a renewal by 304 keeps it, and a page
 * fetched again gets another one, even with the same ETag.
 *
 * With a `representation`, or any `deliveredActions`, the entry is an extended one;
 * without the former it holds HTML. Throws for delivered actions that are not valid.
 * @param {object} fields canonicalUrl, pathname, varySignature, variantKey, splitting, absent, variant, etag,
 *   initialAgeMs, responseTimeMs, freshUntilMs, requiresRevalidation, cdnHeaders, replayHeaders, compactVary,
 *   order, lineageId, bodyBytes and, optionally, htmlBytesBefore, representation and deliveredActions
 * @param {{ maxStaleRevalidateMs?: number }} [config]
 */
export function createEntryRecord(fields, { maxStaleRevalidateMs = DEFAULT_CACHE_OPTIONS.maxStaleRevalidateMs } = {}) {
  const representation = fields.representation ?? "html";
  const deliveredActions = normalizeDeliveredActions(fields.deliveredActions ?? EMPTY_DELIVERED_ACTIONS, representation);
  if (deliveredActions === null) throw new TypeError("marque: invalid delivered actions");
  const extended = Boolean(fields.representation) || deliveredActions.length > 0;
  return makeRecord({
    ...fields,
    ...(extended && { representation, deliveredActions }),
    formatVersion: extended ? CACHE_EXTENDED_FORMAT_VERSION : CACHE_FORMAT_VERSION,
    key: entryKeyOf(fields.canonicalUrl, fields.variantKey),
    staleUntilMs: fields.etag !== null ? fields.freshUntilMs + maxStaleRevalidateMs : fields.freshUntilMs,
    htmlBytesBefore: fields.htmlBytesBefore ?? null,
    htmlBytesAfter: fields.bodyBytes.byteLength,
  });
}

const headerOf = (pairs, wanted) => pairs.find(([name]) => name === wanted)?.[1] ?? null;
const isNosniff = value => value !== null && trimOws(value).toLowerCase() === "nosniff";

// Of these the transform keeps what the origin sent and adds to it, for a page
// whose format has no place of its own for the canonical URL or robots rules.
const MERGED_MARKDOWN_HEADERS = Object.freeze(["link", "x-robots-tag"]);

/**
 * True when a 304 says something else about a Markdown page than was stored with
 * it, in a header the transform has merged. What belongs to the origin cannot be
 * told apart there, so only the transform can make the new value.
 */
const changesMergedHeaders = (entry, headers) =>
  entry.representation === "markdown" &&
  MERGED_MARKDOWN_HEADERS.some(name => headers.has(name) && headers.get(name) !== headerOf(entry.replayHeaders, name));

/** The entry as a 304 renews it, or null when the 304 does not clearly confirm it or the result is too large. */
export function renewEntryRecord(entry, { response, requestTimeMs, responseTimeMs, order }, reader, config) {
  try {
    const { headers } = response;
    // CDN restrictions stored with the page stay in effect until a 304 carries
    // the same header again (RFC 9111 §3.2): omitting one does not lift it.
    const merged = new Headers(headers);
    for (const [name, value] of entry.cdnHeaders) if (!headers.has(name)) merged.set(name, value);
    const freshness = computeFreshness(merged, { requestTimeMs, responseTimeMs, maxTtlMs: config.maxTtlMs });
    if (!freshness.cacheable || freshness.etag !== entry.etag) return null;
    const vary = parseVary(headers, reader, config);
    if (!vary.ok || vary.varySignature !== entry.varySignature) return null;
    if (headers.has("content-type") && !isUtf8Html(headers.get("content-type"))) return null;
    if (hasNonReplayablePolicy(headers) || changesMergedHeaders(entry, headers)) return null;
    // Headers on a 304 replace the stored ones (RFC 9111 §3.2), except the type:
    // the stored body was read with its own charset, and may be of another format.
    // For the same reason Markdown stays protected from being taken for HTML.
    const keepsNosniff = entry.representation === "markdown" && isNosniff(headerOf(entry.replayHeaders, "x-content-type-options")) &&
      !isNosniff(headers.get("x-content-type-options"));
    const isKept = name => name === "content-type" || (keepsNosniff && name === "x-content-type-options");
    const kept = entry.replayHeaders.filter(([name]) => isKept(name) || !headers.has(name));
    const updated = captureReplayHeaders(headers, config).filter(([name]) => !isKept(name));
    const renewed = createEntryRecord({
      ...entry, ...freshness, replayHeaders: [...kept, ...updated], cdnHeaders: captureCdnHeaders(merged), order,
    }, config);
    return fitsLimits(renewed, config) ? renewed : null;
  } catch {
    return null;
  }
}

/** False when this instance's clock was unusable during the fetch. */
export const isTimed = ({ requestTimeMs, responseTimeMs }) => Number.isFinite(requestTimeMs) && Number.isFinite(responseTimeMs);

/**
 * Freshness, variant and CDN headers of an upstream 200, or null when it must not
 * be stored. Without a usable clock it cannot be stored either, but that is not the
 * origin's doing and does not withdraw what is stored: `timed` is false then, and
 * the times in `freshness` mean nothing.
 */
export function inspectUpstreamResponse(upstream, reader, config) {
  try {
    const { response } = upstream;
    if (statusOf(response) !== 200 || hasNonReplayablePolicy(response.headers)) return null;
    const timed = isTimed(upstream);
    const { requestTimeMs, responseTimeMs } = timed ? upstream : { requestTimeMs: 0, responseTimeMs: 0 };
    const freshness = computeFreshness(response.headers, { requestTimeMs, responseTimeMs, maxTtlMs: config.maxTtlMs });
    const vary = parseVary(response.headers, reader, config);
    return freshness.cacheable && vary.ok ? { freshness, vary, cdnHeaders: captureCdnHeaders(response.headers), timed } : null;
  } catch {
    return null;
  }
}

/**
 * True when a 304 or 412 carries headers that no stored variant could have: not
 * public, or a `Vary` other than the one they were selected by. Absent headers
 * say nothing.
 * @param {Headers} headers
 * @param {object} reader from inspectRequest()
 * @param {object[]} variants the stored entries of the reader's URL
 * @param {object} config
 */
export function revokesUrl(headers, reader, variants, config) {
  try {
    const rawControl = headers.get("cache-control");
    const { names, malformed } = parseControl(rawControl);
    const vary = parseVary(headers, reader, config);
    return malformed || FORBIDDEN_DIRECTIVES.some(d => names.has(d)) || (names.size > 0 && !isPublicCacheControl(rawControl)) ||
      inspectCdnHeaders(headers).reason !== null ||
      FORBIDDEN_RESPONSE_HEADERS.some(h => headers.has(h)) ||
      hasNonReplayablePolicy(headers) ||
      !vary.ok ||
      (headers.has("vary") && variants.some(e => e.varySignature !== vary.varySignature));
  } catch {
    return true;
  }
}

/** The reader's stored variants that the `ETag` of a 304 or 412 contradicts. An invalid one contradicts any. */
export function outdatedVariants(headers, reader, variants) {
  if (!headers.has("etag")) return [];
  const etag = parseSingleEtag(headers.get("etag"));
  return variants.filter(e => selects(e, reader) && (etag === null || e.etag !== etag));
}

// --- Entries from a store ---------------------------------------------------------

const MAX_LINEAGE_ID_LENGTH = 128;
const MAX_LIST_LENGTH = 1024; // far more headers than one entry can have

const isText = value => typeof value === "string";
const isHeaderText = value => isText(value) && !CONTROL.test(value);
const isTime = value => typeof value === "number" && Number.isFinite(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isPairs = value => value.every(pair => pair.length === 2 && isText(pair[0]) && isHeaderText(pair[1]));

/** True when the entry fits the limits given. One that is undefined does not limit. */
const fitsLimits = ({ sizeBytes }, { maxEntryBytes = Infinity, maxBytes = Infinity }) => sizeBytes <= maxEntryBytes && sizeBytes <= maxBytes;

/** A plain copy of an array, reading its length and each item once. Throws for anything else. */
export function copyList(list, copyItem = item => item) {
  if (!Array.isArray(list)) throw new TypeError("not an array");
  const { length } = list;
  if (length > MAX_LIST_LENGTH) throw new TypeError("too long");
  return Array.from({ length }, (_, i) => copyItem(list[i]));
}

const copyPair = pair => copyList(pair);

/** Every field of an entry, read once: a getter that answers differently later cannot get past the checks. */
function snapshotEntry(entry) {
  const plain = Object.fromEntries([...ENTRY_META_FIELDS, ...EXTENDED_META_FIELDS, "bodyBytes"].map(name => [name, entry[name]]));
  return {
    ...plain,
    splitting: copyList(plain.splitting),
    absent: copyList(plain.absent),
    cdnHeaders: copyList(plain.cdnHeaders, copyPair),
    replayHeaders: copyList(plain.replayHeaders, copyPair),
  };
}

/** True when `splitting` and `absent` account for every name of the signature that matters, and hold no other. */
function isVaryConsistent({ varySignature, splitting, absent }) {
  const names = varySignature === "" ? [] : varySignature.split(",");
  const known = [...splitting, ...absent];
  return names.every(name => TOKEN.test(name) && (DECODED_VARY_HEADERS.includes(name) || known.includes(name))) &&
    known.every(name => names.includes(name)) && new Set(known).size === known.length;
}

/** The representation and delivered actions as the entry's version has them, or null when they are not. */
function checkExtension({ formatVersion, representation, deliveredActions }) {
  if (formatVersion === CACHE_FORMAT_VERSION) return representation === undefined && deliveredActions === undefined ? {} : null;
  if (formatVersion !== CACHE_EXTENDED_FORMAT_VERSION || !REPRESENTATIONS.includes(representation)) return null;
  const actions = normalizeDeliveredActions(deliveredActions, representation);
  return actions && { representation, deliveredActions: actions };
}

/** The URL when the text is exactly the origin and path of an http(s) page, otherwise null. */
function parseCanonicalUrl(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && value === url.origin + url.pathname ? url : null;
  } catch {
    return null;
  }
}

/**
 * The value as an entry record with its true size, or null when any field is
 * missing, malformed or disagrees with another. It knows no policy: which
 * headers, `Vary` names and lifetimes are allowed is up to validateStoredEntry().
 * @param {unknown} value
 */
export function toEntryRecord(value) {
  try {
    if (records.has(value)) return value;
    const entry = snapshotEntry(value);
    const { canonicalUrl, pathname, varySignature, variantKey, splitting, absent, variant, etag, compactVary, lineageId, bodyBytes } = entry;
    const extension = checkExtension(entry);
    const valid =
      extension !== null &&
      pathname === parseCanonicalUrl(canonicalUrl)?.pathname && isText(pathname) &&
      [varySignature, variantKey, variant].every(isText) &&
      splitting.every(isText) && absent.every(isText) &&
      isVaryConsistent(entry) && variantValues(variant, splitting) !== null &&
      variantKey === variantKeyOf(varySignature, variant) && entry.key === entryKeyOf(canonicalUrl, variantKey) &&
      (etag === null || (isText(etag) && parseSingleEtag(etag) === etag)) &&
      [entry.initialAgeMs, entry.responseTimeMs, entry.freshUntilMs, entry.staleUntilMs].every(isTime) &&
      entry.initialAgeMs >= 0 && entry.freshUntilMs >= entry.responseTimeMs && entry.staleUntilMs >= entry.freshUntilMs &&
      typeof entry.requiresRevalidation === "boolean" &&
      isPairs(entry.cdnHeaders) && isPairs(entry.replayHeaders) && isHeaderText(compactVary) &&
      isCount(entry.order) && isText(lineageId) && lineageId !== "" && lineageId.length <= MAX_LINEAGE_ID_LENGTH &&
      bodyBytes instanceof Uint8Array &&
      (entry.htmlBytesBefore === null || isCount(entry.htmlBytesBefore)) && entry.htmlBytesAfter === bodyBytes.byteLength;
    if (!valid) return null;
    // What a reply is made of must be usable as headers; the constructor throws otherwise.
    new Headers([...entry.replayHeaders, ...entry.cdnHeaders, ["vary", compactVary]]);
    return makeRecord({ ...entry, ...extension });
  } catch {
    return null;
  }
}

const hasUniqueNames = pairs => new Set(pairs.map(([name]) => name)).size === pairs.length;

/** The one format this cache holds. */
export const heldRepresentation = config => config.representation ?? "html";

/** What the entry holds. One that does not say so is from a cache of HTML alone. */
const representationOf = entry => entry.representation ?? "html";

/** True when the page says in its own Content-Type what the entry says about it. */
const declaresType = entry => representationOfType(headerOf(entry.replayHeaders, "content-type")) === representationOf(entry);

/**
 * True when this cache may answer with the entry's format. A cache of one
 * representation asks for its name, also in the page's own type. Any other holds
 * HTML, which older releases store without either.
 */
function holdsRepresentation(entry, { representation }) {
  if (representation !== null) return entry.representation === representation && declaresType(entry);
  return representationOf(entry) === "html" && (headerOf(entry.replayHeaders, "content-type") === null || declaresType(entry));
}

/**
 * An entry read from a store that others can write to, checked as strictly as a
 * new page: a clean record, or null when anything in it is invalid, belongs to
 * another page or is against this cache's own policy, its format included.
 * Lifetimes are cut to this cache's limits, whatever limits the writer had.
 * @param {unknown} entry
 * @param {object} config from normalizeCacheOptions()
 * @param {string} expectedCanonicalUrl the page that was asked for
 */
export function validateStoredEntry(entry, config, expectedCanonicalUrl) {
  const record = toEntryRecord(entry);
  if (!record || record.canonicalUrl !== expectedCanonicalUrl || !fitsLimits(record, config)) return null;
  try {
    const allowed =
      record.splitting.every(name => config.allowedVaryHeaders.includes(name)) &&
      record.absent.every(name => config.absentOnlyVaryHeaders.includes(name)) &&
      variantValues(record.variant, record.splitting).every(value => value === null || utf8Length(value) <= config.maxVaryHeaderBytes) &&
      record.compactVary.split(",").some(name => trimOws(name).toLowerCase() === "user-agent") &&
      hasUniqueNames(record.replayHeaders) && record.replayHeaders.every(([name]) => config.replayHeaders.includes(name)) &&
      holdsRepresentation(record, config) &&
      hasUniqueNames(record.cdnHeaders) && record.cdnHeaders.every(([name]) => CDN_CACHE_HEADERS.includes(name)) &&
      inspectCdnHeaders(new Headers(record.cdnHeaders)).reason === null &&
      !hasNonReplayablePolicy(new Headers(record.replayHeaders));
    if (!allowed) return null;
  } catch {
    return null;
  }
  const freshUntilMs = Math.min(record.freshUntilMs, record.responseTimeMs + config.maxTtlMs);
  const staleUntilMs = record.etag !== null ? Math.min(record.staleUntilMs, freshUntilMs + config.maxStaleRevalidateMs) : freshUntilMs;
  if (freshUntilMs === record.freshUntilMs && staleUntilMs === record.staleUntilMs) return record;
  const cut = makeRecord({ ...record, freshUntilMs, staleUntilMs });
  storedLifetimes.set(cut, storedLifetimes.get(record) ?? { freshUntilMs: record.freshUntilMs, staleUntilMs: record.staleUntilMs });
  return cut;
}

/**
 * Everything in an entry but `bodyBytes`, as JSON. For stores that keep the two apart.
 * @param {object} entry
 * @returns {string}
 */
export const serializeEntryMeta = entry =>
  JSON.stringify(Object.fromEntries(metaFieldsOf(entry).map(name => [name, entry[name]])));

/**
 * An entry from serializeEntryMeta() and its body, or null when the JSON is not an
 * object. The fields are not checked: createCompactHtmlCache() validates whatever
 * a store returns.
 * @param {string} metaJson
 * @param {Uint8Array} bodyBytes
 */
export function deserializeEntry(metaJson, bodyBytes) {
  try {
    const meta = JSON.parse(metaJson);
    if (!isPlainObject(meta)) return null;
    // Those of an extended entry only when they are there: on any other they make it invalid.
    const names = [...ENTRY_META_FIELDS, ...EXTENDED_META_FIELDS.filter(name => Object.hasOwn(meta, name))];
    return Object.freeze({ ...Object.fromEntries(names.map(name => [name, meta[name]])), bodyBytes });
  } catch {
    return null;
  }
}

// --- Preload artifacts --------------------------------------------------------------
//
// The stored variants of one page as plain JSON, to fill the memory of an instance
// that has just started. What such a text says is checked like any stored entry,
// and none of it counts as fresh: the origin confirms a page before its first use.

const PRELOAD_SCHEMA = "marque.cache.preload.v1";
const MAX_PRELOAD_VARIANTS = 32;
const MAX_PRELOAD_FUTURE_SKEW_MS = 60_000; // how far the clock of the exporting instance may be ahead
const PRELOAD_FIELDS = Object.freeze(["schema", "scope", "representation", "canonicalUrl", "entries"]);
/** What an artifact says about each variant. Everything else in an entry follows from it, or is this instance's own. */
const PRELOAD_ENTRY_FIELDS = Object.freeze([
  "varySignature", "splitting", "absent", "variant", "etag", "initialAgeMs", "responseTimeMs", "staleUntilMs",
  "cdnHeaders", "replayHeaders", "compactVary", "htmlBytesBefore", "deliveredActions", "bodyBase64",
]);

const maxPreloadVariants = config => Math.min(config.maxVariantsPerUrl, MAX_PRELOAD_VARIANTS);

/** How long a page from an artifact can be revalidated. It is never fresh, so this counts from the origin's answer. */
const preloadStaleUntil = ({ responseTimeMs, staleUntilMs }, { maxStaleRevalidateMs }) =>
  Math.min(staleUntilMs, responseTimeMs + maxStaleRevalidateMs);

/** An entry in the form it has once it is imported, so that its size is already the one that counts then. */
const toExtended = entry => (isExtended(entry) ? entry : makeRecord({
  ...entry, formatVersion: CACHE_EXTENDED_FORMAT_VERSION, representation: "html", deliveredActions: EMPTY_DELIVERED_ACTIONS,
}));

/** The canonical URL and origin of a page named exactly, without anything the cache would ignore. Throws for any other. */
export function parsePreloadUrl(value) {
  const url = typeof value === "string" || value instanceof URL ? parseCanonicalUrl(new URL(value).href) : null;
  if (!url) throw new TypeError("not an exact page URL");
  return { canonicalUrl: url.href, origin: url.origin };
}

/**
 * The entries of a page as an artifact, or null when none of them can be used
 * again: that takes an ETag to revalidate with and a declared type. When not all
 * fit, the most recently used are kept.
 * @param {string} canonicalUrl
 * @param {object[]} entries as the store returned them, least recently used first
 * @param {object} config from normalizeCacheOptions()
 * @param {number} nowMs
 */
export function createPreloadArtifact(canonicalUrl, entries, config, nowMs) {
  const chosen = [];
  let totalBytes = 0;
  for (const stored of [...entries].reverse()) {
    if (chosen.length === maxPreloadVariants(config)) break;
    const valid = validateStoredEntry(stored, config, canonicalUrl);
    if (!valid || valid.etag === null || !declaresType(valid) || nowMs > preloadStaleUntil(valid, config)) continue;
    const entry = toExtended(valid);
    if (!fitsLimits(entry, config) || totalBytes + entry.sizeBytes > config.maxBytes) continue;
    totalBytes += entry.sizeBytes;
    chosen.unshift(entry);
  }
  if (chosen.length === 0) return null;
  return Object.freeze({
    schema: PRELOAD_SCHEMA,
    scope: normalizeScope(config),
    representation: heldRepresentation(config),
    canonicalUrl,
    entries: Object.freeze(chosen.map(entry => {
      const fields = { ...entry, staleUntilMs: preloadStaleUntil(entry, config), bodyBase64: encodeBase64(entry.bodyBytes) };
      return Object.freeze(Object.fromEntries(PRELOAD_ENTRY_FIELDS.map(name => [name, fields[name]])));
    })),
  });
}

/** Why an artifact is not used. Carries nothing of what it says. */
class PreloadRefusal extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
const refuseUnless = (condition, reason) => {
  if (!condition) throw new PreloadRefusal(reason);
};

/** One variant of an artifact as an entry record that is due for revalidation. Throws a refusal for one that is not valid. */
function readPreloadEntry(item, { canonicalUrl, pathname }, config, nowMs, lineageId) {
  const { varySignature, variant, etag, initialAgeMs, responseTimeMs, staleUntilMs, compactVary, htmlBytesBefore, bodyBase64 } = item;
  const representation = heldRepresentation(config);
  refuseUnless(etag !== null && parseSingleEtag(etag) === etag, "invalid_entry");
  refuseUnless(isTime(responseTimeMs) && responseTimeMs >= 0 && responseTimeMs <= nowMs + MAX_PRELOAD_FUTURE_SKEW_MS, "invalid_artifact");
  refuseUnless(isTime(initialAgeMs) && initialAgeMs >= 0, "invalid_entry");
  refuseUnless(isTime(staleUntilMs) && staleUntilMs >= responseTimeMs, "invalid_entry");
  refuseUnless(isText(varySignature) && isText(variant) && isText(bodyBase64), "invalid_entry");
  // Before decoding, which would take as much memory as the text asks for.
  refuseUnless(bodyBase64.length <= base64Length(Math.min(config.maxEntryBytes, config.maxBytes)), "too_large");
  const bodyBytes = decodeBase64(bodyBase64);
  refuseUnless(bodyBytes !== null, "invalid_entry");
  const readList = (list, readItem = value => value) => readItems(list, MAX_LIST_LENGTH).map(readItem);
  const variantKey = variantKeyOf(varySignature, variant);
  // A plain object, not a record: those are taken as they are.
  const record = toEntryRecord({
    formatVersion: CACHE_EXTENDED_FORMAT_VERSION,
    key: entryKeyOf(canonicalUrl, variantKey),
    canonicalUrl, pathname, varySignature, variantKey,
    splitting: readList(item.splitting),
    absent: readList(item.absent),
    variant, etag, initialAgeMs, responseTimeMs,
    freshUntilMs: responseTimeMs,
    staleUntilMs: preloadStaleUntil(item, config),
    requiresRevalidation: true,
    cdnHeaders: readList(item.cdnHeaders, pair => readItems(pair, 2)),
    replayHeaders: readList(item.replayHeaders, pair => readItems(pair, 2)),
    compactVary,
    order: 0, // older than anything fetched here
    lineageId,
    htmlBytesBefore,
    htmlBytesAfter: bodyBytes.byteLength,
    representation,
    deliveredActions: item.deliveredActions,
    bodyBytes,
  });
  refuseUnless(record !== null, "invalid_entry");
  refuseUnless(fitsLimits(record, config), "too_large");
  refuseUnless(declaresType(record), "invalid_entry");
  const valid = validateStoredEntry(record, config, canonicalUrl);
  refuseUnless(valid !== null, "invalid_entry");
  return valid;
}

/**
 * The entries in an artifact that can still be revalidated, all of them checked:
 * one that is not valid refuses the whole artifact. Never throws; `reason` is a
 * stable snake_case code, null when nothing is wrong. `expired` counts the entries
 * left out because of their age.
 * @param {unknown} artifact from createPreloadArtifact(), or its JSON parsed again
 * @param {object} config from normalizeCacheOptions()
 * @param {number} nowMs
 * @param {() => string} newLineageId names each body in this instance
 * @returns {{ reason: string | null, records: object[], expired: number }}
 */
export function readPreloadArtifact(artifact, config, nowMs, newLineageId) {
  try {
    refuseUnless(Number.isFinite(nowMs), "invalid_artifact");
    const { schema, scope, representation, canonicalUrl, entries } = readFields(artifact, PRELOAD_FIELDS);
    refuseUnless(schema === PRELOAD_SCHEMA, "invalid_artifact");
    const { namespace, version } = readFields(scope, ["namespace", "version"]);
    refuseUnless(isScopePart(namespace) && isScopePart(version), "invalid_artifact");
    refuseUnless(namespace === config.namespace && version === config.version, "scope_mismatch");
    refuseUnless(REPRESENTATIONS.includes(representation), "invalid_artifact");
    refuseUnless(representation === heldRepresentation(config), "representation_mismatch");
    const url = parseCanonicalUrl(canonicalUrl);
    refuseUnless(url !== null, "invalid_artifact");
    refuseUnless(!config.allowedOrigins || config.allowedOrigins.has(url.origin), "origin_not_allowed");
    const listed = readItems(entries);
    refuseUnless(listed.length > 0, "invalid_artifact");
    refuseUnless(listed.length <= maxPreloadVariants(config), "too_many_variants");
    const items = listed.map(item => readFields(item, PRELOAD_ENTRY_FIELDS));
    refuseUnless(items.every(({ varySignature }) => varySignature === items[0].varySignature), "invalid_artifact");
    refuseUnless(new Set(items.map(({ variant }) => variant)).size === items.length, "invalid_artifact");

    const records = [];
    let totalBytes = 0;
    for (const item of items) {
      let record;
      try {
        record = readPreloadEntry(item, { canonicalUrl, pathname: url.pathname }, config, nowMs, newLineageId());
      } catch (error) {
        throw error instanceof PreloadRefusal ? error : new PreloadRefusal("invalid_entry");
      }
      totalBytes += record.sizeBytes;
      refuseUnless(totalBytes <= config.maxBytes, "too_large");
      records.push(record);
    }
    const usable = records.filter(({ staleUntilMs }) => nowMs <= staleUntilMs);
    return { reason: usable.length > 0 ? null : "expired", records: usable, expired: records.length - usable.length };
  } catch (error) {
    return { reason: error instanceof PreloadRefusal ? error.reason : "invalid_artifact", records: [], expired: 0 };
  }
}
