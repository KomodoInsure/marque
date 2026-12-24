// Safe response-header diagnostics for `marque check`.
//
// Only allowlisted header names are reported, and every value is rebuilt from
// fixed tokens or re-serialized decimal integers. No slice of an upstream value
// is ever copied: anything unrecognized becomes "other", "malformed" or
// "empty", and cookies and signatures only ever become "present".
import { CDN_CACHE_HEADERS, parseDirectives, parseHtmlContentType } from "../core/policy.mjs";

const OTHER = "other";
const MALFORMED = "malformed";
const EMPTY = "empty";
const PRESENT = "present";

const MAX_VALUE_LENGTH = 200;
const MAX_ENCODINGS = 4;
const MAX_DIRECTIVES = 12;
const MAX_VARY = 10;
const MAX_CACHE_ENTRIES = 4;
const MAX_SECONDS = 3_153_600_000; // 100 years

const MIME_TYPES = new Set([
  "text/plain",
  "text/xml",
  "text/css",
  "text/javascript",
  "text/event-stream",
  "text/x-component",
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/xhtml+xml",
  "application/javascript",
  "application/pdf",
  "application/octet-stream",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/svg+xml",
  "image/gif",
  "image/avif",
]);

const ENCODINGS = new Map([
  ["gzip", "gzip"],
  ["x-gzip", "gzip"],
  ["br", "br"],
  ["deflate", "deflate"],
  ["zstd", "zstd"],
  ["identity", "identity"],
  ["compress", "compress"],
]);

/** Reported by name only: an attached field list may carry custom header names. */
const NAME_ONLY_DIRECTIVES = new Set([
  "public",
  "private",
  "no-cache",
  "no-store",
  "no-transform",
  "must-revalidate",
  "proxy-revalidate",
  "must-understand",
  "immutable",
  "only-if-cached",
]);
const SECONDS_DIRECTIVES = new Set([
  "max-age",
  "s-maxage",
  "stale-while-revalidate",
  "stale-if-error",
  "min-fresh",
  "max-stale",
  "cache-maxage",
]);

const VARY_NAMES = new Set([
  "user-agent",
  "accept",
  "accept-encoding",
  "accept-language",
  "accept-ch",
  "origin",
  "cookie",
  "authorization",
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-url",
  "x-nextjs-data",
  "sec-fetch-mode",
  "sec-fetch-dest",
  "sec-fetch-site",
  "sec-ch-ua",
  "sec-ch-ua-mobile",
  "sec-ch-ua-platform",
  "dpr",
  "width",
  "viewport-width",
  "save-data",
  "upgrade-insecure-requests",
]);

const CF_CACHE_STATUSES = new Set(["HIT", "MISS", "EXPIRED", "STALE", "BYPASS", "REVALIDATED", "UPDATING", "DYNAMIC", "NONE"]);
const VERCEL_CACHE_STATUSES = new Set(["HIT", "MISS", "STALE", "BYPASS", "PRERENDER", "REVALIDATED"]);
const NEXTJS_CACHE_STATUSES = new Set([...VERCEL_CACHE_STATUSES, "SKIP"]);
const X_CACHE_TOKENS = new Set(["HIT", "MISS", "PASS", "BYPASS", "STALE", "EXPIRED", "REVALIDATED", "DYNAMIC"]);
const CLOUDFRONT_PHRASES = new Map(
  [
    "Hit from cloudfront",
    "Miss from cloudfront",
    "RefreshHit from cloudfront",
    "Error from cloudfront",
    "LambdaGeneratedResponse from cloudfront",
    "Redirect from cloudfront",
  ].map(phrase => [phrase.toLowerCase(), phrase]),
);

/**
 * Join distinct safe tokens, appending "other" when something was left out:
 * an unrecognized entry, or whole entries past the count or length cap. Tokens
 * are never cut in half, so a shortened list cannot show a wrong number.
 */
function joinDistinct(tokens, hasOther, maxTokens) {
  const distinct = [...new Set(tokens)];
  const room = MAX_VALUE_LENGTH - `, ${OTHER}`.length;
  const kept = [];
  let length = 0;
  for (const token of distinct) {
    const next = length + (kept.length ? 2 : 0) + token.length;
    if (kept.length === maxTokens || next > room) break;
    kept.push(token);
    length = next;
  }
  if (hasOther || kept.length < distinct.length || kept.length === 0) kept.push(OTHER);
  return kept.join(", ");
}

const listItems = raw => raw.split(",").map(item => item.trim());

function contentType(raw) {
  const [type, ...params] = raw.split(";");
  const essence = type.trim().toLowerCase();
  if (essence === "text/html" || essence === "text/markdown") {
    const { charset } = parseHtmlContentType(["text/html", ...params].join(";")); // same charset rules for both
    return charset === null ? essence : `${essence}; charset=${charset}`;
  }
  return MIME_TYPES.has(essence) ? essence : OTHER;
}

function contentEncoding(raw) {
  const items = listItems(raw.toLowerCase()).filter(Boolean);
  const out = [];
  for (const item of items.slice(0, MAX_ENCODINGS)) {
    const token = ENCODINGS.get(item) ?? OTHER;
    // A repeated coding is meaningful (applied twice); a repeated "other" is not.
    if (token !== OTHER || !out.includes(OTHER)) out.push(token);
  }
  if ((items.length > MAX_ENCODINGS || out.length === 0) && !out.includes(OTHER)) out.push(OTHER);
  return out.join(", ");
}

function contentLength(raw) {
  const v = raw.trim();
  return /^\d{1,15}$/.test(v) && Number.isSafeInteger(Number(v)) ? String(Number(v)) : MALFORMED;
}

/** Bounded delta-seconds as a normalized decimal string, or null. */
function seconds(value) {
  return /^\d{1,12}$/.test(value) && Number(value) <= MAX_SECONDS ? String(Number(value)) : null;
}

// One directive of a value parseDirectives() already accepted: name, then an
// optional quoted-string (with quoted-pairs) or token value. Quoted commas stay
// inside their match, so they never start a new directive.
const DIRECTIVE =
  /([!#$%&'*+\-.^_`|~0-9A-Za-z]+)[ \t]*(?:=[ \t]*(?:"([^"\\]*(?:\\[^][^"\\]*)*)"|([!#$%&'*+\-.^_`|~0-9A-Za-z]+)))?/g;

function cacheDirectives(raw) {
  if (/^[ \t]*$/.test(raw)) return EMPTY;
  if (parseDirectives(raw).malformed) return MALFORMED;
  const tokens = [];
  let hasOther = false;
  for (const [, rawName, quoted, token] of raw.matchAll(DIRECTIVE)) {
    const name = rawName.toLowerCase();
    const value = quoted ?? token;
    if (NAME_ONLY_DIRECTIVES.has(name) || (name === "max-stale" && value === undefined)) {
      tokens.push(name);
      continue;
    }
    const delta = SECONDS_DIRECTIVES.has(name) && value !== undefined ? seconds(value) : null;
    if (delta === null) hasOther = true;
    else tokens.push(`${name}=${delta}`);
  }
  return joinDistinct(tokens, hasOther, MAX_DIRECTIVES);
}

function vary(raw) {
  const v = raw.trim().toLowerCase();
  if (v === "") return EMPTY;
  const names = listItems(v).filter(Boolean);
  if (names.includes("*")) return "*"; // RFC 9110 12.5.5: "*" anywhere means anything may vary
  const known = names.filter(name => VARY_NAMES.has(name));
  return joinDistinct(known, known.length < names.length, MAX_VARY);
}

const age = raw => seconds(raw.trim()) ?? MALFORMED;

const statusFrom = allowed => raw => {
  const v = raw.trim().toUpperCase();
  return allowed.has(v) ? v : OTHER;
};

/** A short comma-separated list whose every item normalizes, or "other". */
function strictList(raw, normalize) {
  const items = listItems(raw);
  if (items.length > MAX_CACHE_ENTRIES) return OTHER;
  const out = items.map(normalize);
  return out.includes(null) ? OTHER : out.join(", ");
}

function xCache(raw) {
  const phrase = CLOUDFRONT_PHRASES.get(raw.trim().toLowerCase());
  if (phrase) return phrase;
  return strictList(raw.toUpperCase(), item => (X_CACHE_TOKENS.has(item) ? item : null));
}

const xCacheHits = raw => strictList(raw, item => (/^\d{1,12}$/.test(item) ? String(Number(item)) : null));

/** Reported headers, in output order. */
const NORMALIZERS = [
  ["content-type", contentType],
  ["content-encoding", contentEncoding],
  ["content-length", contentLength],
  ["cache-control", cacheDirectives],
  ...CDN_CACHE_HEADERS.map(name => [name, cacheDirectives]),
  ["vary", vary],
  ["age", age],
  ["cf-cache-status", statusFrom(CF_CACHE_STATUSES)],
  ["x-vercel-cache", statusFrom(VERCEL_CACHE_STATUSES)],
  ["x-nextjs-cache", statusFrom(NEXTJS_CACHE_STATUSES)],
  ["x-cache", xCache],
  ["x-cache-hits", xCacheHits],
];

/** Policy blockers: reported as present, value never read. */
const PRESENCE_ONLY = ["set-cookie", "signature", "signature-input"];

/**
 * Safe diagnostic view of response headers: a plain object of the allowlisted
 * headers that are present, lowercase, in a fixed order, with normalized
 * values. Returns null when `headers` is not Headers-like.
 * @param {Headers | null | undefined} headers
 * @returns {Record<string, string> | null}
 */
export function extractSafeHeaders(headers) {
  if (!headers || typeof headers.get !== "function") return null;
  const out = {};
  for (const [name, normalize] of NORMALIZERS) {
    const raw = headers.get(name);
    if (raw === null || raw === undefined) continue;
    // Every normalizer is already bounded; the slice is a backstop.
    out[name] = normalize(String(raw)).slice(0, MAX_VALUE_LENGTH);
  }
  for (const name of PRESENCE_ONLY) {
    const present = typeof headers.has === "function" ? headers.has(name) : (headers.get(name) ?? null) !== null;
    if (present) out[name] = PRESENT;
  }
  return out;
}
