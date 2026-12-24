// Constants and checks every Vercel entry point must agree on. No imports, so the prebuilt Edge
// function can carry this file without the routing rules or the HTML optimizer.

/** Next/Vercel cache-status response headers. They describe the original page, never a compact response. */
export const CACHE_STATUS_HEADERS = Object.freeze([
  "x-nextjs-cache", "x-nextjs-prerender", "x-nextjs-stale-time", "x-vercel-cache",
]);

/** Rewrite destination segment for the enrolled homepage "/" (a catch-all route needs one segment). */
export const ROOT_SEGMENT = "/__root";

/**
 * Throws unless `path` is one exact, literal URL path that can be enrolled.
 * @param {unknown} path
 * @throws {TypeError}
 */
export function assertExactPath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new TypeError(`marque: enrolled path must start with a single "/": ${JSON.stringify(path)}`);
  }
  // Exact paths only: no path-to-regexp params, wildcards, groups, queries or traversal.
  if (/[:*?+()[\]{}#\\%\s]/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path) || path.includes("//")) {
    throw new TypeError(`marque: enrolled path must be an exact literal path: ${JSON.stringify(path)}`);
  }
  if (path === ROOT_SEGMENT) {
    throw new TypeError(`marque: ${ROOT_SEGMENT} is reserved for the homepage rewrite; enroll "/" instead`);
  }
}

// ---------------------------------------------------------------- conditional requests

/** Request headers that ask about one exact version of a page (lowercase). */
export const CONDITIONAL_REQUEST_HEADERS = Object.freeze(["if-match", "if-none-match", "if-modified-since", "if-unmodified-since"]);

/**
 * A conditional request, even one with an empty value. Only the site itself has the validators to answer
 * it properly: with 304, 412 or the whole page.
 * @param {Request} request
 * @returns {boolean}
 */
export const hasConditionalHeader = (request) => CONDITIONAL_REQUEST_HEADERS.some((name) => request.headers.has(name));

// ---------------------------------------------------------------- measured fields

/** A Vercel region code: an airport code and a number. */
export const REGION_CODE_RE = /^[a-z]{3}\d{1,2}$/;

/** The longest serving time an event may state: ten minutes, in microseconds. */
export const MAX_PROCESSING_US = 600_000_000;

/**
 * @param {unknown} value
 * @returns {string | null} `value` when it is a plain region code, else null
 */
export function normalizeRegion(value) {
  return typeof value === "string" && REGION_CODE_RE.test(value) ? value : null;
}

/**
 * The time between two clock readings, in whole microseconds from 1 to MAX_PROCESSING_US. Any time that
 * passed is at least 1.
 * @param {unknown} startedMs
 * @param {unknown} endedMs
 * @returns {number | null} null, never 0, for a reading that is not a finite number or a clock that did not advance
 */
export function computeProcessingUs(startedMs, endedMs) {
  if (!Number.isFinite(startedMs) || !Number.isFinite(endedMs) || endedMs <= startedMs) return null;
  return Math.min(MAX_PROCESSING_US, Math.max(1, Math.round((endedMs - startedMs) * 1000)));
}

// ---------------------------------------------------------------- Accept-Encoding

const MAX_ACCEPT_ENCODING_LENGTH = 2048;
const CONTROL_CHARS_EXCEPT_TAB = /[\x00-\x08\x0a-\x1f\x7f]/;
/** One RFC 9110 §12.5.3 list member: a coding with an optional weight. */
const CODING_RE = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+)(?:[ \t]*;[ \t]*[qQ]=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/;

const isOws = (char) => char === " " || char === "\t";

/** `text` without the spaces and tabs around it. trim() would also drop other characters, such as U+00A0. */
function trimOws(text) {
  let start = 0;
  let end = text.length;
  while (start < end && isOws(text[start])) start++;
  while (end > start && isOws(text[end - 1])) end--;
  return text.slice(start, end);
}

/**
 * The coding a request prefers out of Brotli and gzip, or null. Only a coding the header names counts,
 * never one a bare `*` would allow. A malformed header, or one that weighs a coding twice, gives null.
 * @param {unknown} acceptEncoding
 * @returns {"br" | "gzip" | null}
 */
export function selectCompression(acceptEncoding) {
  if (typeof acceptEncoding !== "string" || acceptEncoding.length > MAX_ACCEPT_ENCODING_LENGTH) return null;
  if (CONTROL_CHARS_EXCEPT_TAB.test(acceptEncoding)) return null;
  const weights = new Map();
  for (const item of acceptEncoding.split(",")) {
    const member = trimOws(item);
    if (member === "") continue; // an empty list element is allowed
    const match = CODING_RE.exec(member);
    if (!match) return null;
    const name = match[1].toLowerCase();
    const coding = name === "x-gzip" ? "gzip" : name;
    const weight = Number(match[2] ?? 1);
    if ((weights.get(coding) ?? weight) !== weight) return null;
    weights.set(coding, weight);
  }
  const br = weights.get("br") ?? 0;
  const gzip = weights.get("gzip") ?? 0;
  if (br === 0 && gzip === 0) return null;
  return br >= gzip ? "br" : "gzip";
}

// ---------------------------------------------------------------- response headers

const listMembers = (value) => (value || "").split(",").map((member) => member.trim()).filter(Boolean);

/**
 * A Vary value with every one of `requiredTokens` in it. `*` already covers them all.
 * @param {string | null | undefined} existingValue
 * @param {string[]} requiredTokens
 * @returns {string}
 */
export function mergeVaryHeader(existingValue, requiredTokens) {
  const tokens = listMembers(existingValue);
  if (tokens.includes("*")) return tokens.join(", ");
  for (const token of requiredTokens) {
    if (!tokens.some((present) => present.toLowerCase() === token.toLowerCase())) tokens.push(token);
  }
  return tokens.join(", ");
}

/** The host names RFC 2606 sets aside so that they never resolve. */
const INVALID_HOST_RE = /(?:^|\.)invalid\.?$/;
const isWebUrl = ({ protocol, hostname }) => (protocol === "http:" || protocol === "https:") && !INVALID_HOST_RE.test(hostname);

/**
 * The site's public origin, checked. Null or undefined means it was not given.
 * @param {unknown} value such as "https://example.com", with or without a final slash
 * @returns {string | null} without the final slash
 * @throws {TypeError} on anything but an exact http or https origin
 */
export function assertSiteOrigin(value) {
  if (value === undefined || value === null) return null;
  let url = null;
  try {
    if (typeof value === "string") url = new URL(value);
  } catch {
    // Not a URL: refused below.
  }
  // The exact match leaves no room for credentials, a path, a query, a fragment, spaces or control
  // characters. The value is not repeated in the message, because it may hold a password.
  if (!url || !isWebUrl(url) || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new TypeError("marque: siteOrigin must be the site's exact http or https origin, such as https://example.com, with no path, query or credentials");
  }
  return url.origin;
}

/** A Link header in parts: a target in <>, a quoted string, a separator, or the text between them. */
const LINK_PART_RE = /<[^>]*>|"(?:[^"\\]|\\.)*"|[^<",;]+|[<",;]/gs;

/**
 * Whether a Link header already names a canonical URL. As in RFC 8288, only the first `rel` of an entry counts.
 * @param {unknown} linkValue
 * @returns {boolean}
 */
export function hasCanonicalLinkHeader(linkValue) {
  if (typeof linkValue !== "string") return false;
  let text = ""; // the target or parameter being read
  let hasTarget = false;
  let rel = null; // the current entry's first rel
  for (const [part] of `${linkValue},`.matchAll(LINK_PART_RE)) {
    if (part !== "," && part !== ";") {
      text += part;
      continue;
    }
    if (!hasTarget) hasTarget = /^\s*<[^>]*>\s*$/.test(text);
    else rel ??= /^\s*rel\s*=(.*)$/is.exec(text)?.[1] ?? null;
    text = "";
    if (part === ";") continue;
    const relations = (rel ?? "").trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/gs, "$1");
    if (relations.toLowerCase().split(/\s+/).includes("canonical")) return true;
    hasTarget = false;
    rel = null;
  }
  return false;
}

/**
 * @param {unknown} canonicalUrl an absolute http or https URL
 * @returns {string | null} the Link header entry for it, or null when it cannot be one
 */
export function formatCanonicalLink(canonicalUrl) {
  if (typeof canonicalUrl !== "string") return null;
  let url;
  try {
    url = new URL(canonicalUrl);
  } catch {
    return null;
  }
  if (!isWebUrl(url) || url.username !== "" || url.password !== "" || /[\s\x00-\x1f\x7f<>"]/.test(url.href)) return null;
  return `<${url.href}>; rel="canonical"`;
}

/** Robots rules that take a value after a colon. Any other name before a colon is a crawler's. */
const VALUED_ROBOTS_RULE_RE = /^(?:max-snippet|max-image-preview|max-video-preview|unavailable_after)\s*:/i;
const isCrawlerRule = (rule) => /^[\w.-]+\s*:/.test(rule) && !VALUED_ROBOTS_RULE_RE.test(rule);
const robotsRuleKey = (rule) => rule.toLowerCase().replace(/\s*:\s*/, ":");

/**
 * An X-Robots-Tag that also says what the page's own robots `<meta>` says, for a format that cannot
 * carry the tag itself. It never adds a rule that neither of them has. Among the rules for all crawlers a
 * restriction wins over a permission, whichever of the two states it. Rules for one crawler are neither
 * changed nor applied to the others. The same as mergeRobotsTag() in core/optimize.mjs.
 * @param {string | null | undefined} existingHeader the site's own X-Robots-Tag
 * @param {string[] | null | undefined} metaDirectives rules from a restrictive `<meta name="robots">`
 * @returns {string | null} null for no header at all
 */
export function mergeRobotsTag(existingHeader, metaDirectives) {
  const pageRules = (metaDirectives ?? []).map((rule) => rule.trim()).filter(Boolean);
  if (pageRules.length === 0) return existingHeader || null;
  const rules = listMembers(existingHeader);
  // Rules after "googlebot:" are for that crawler alone, so the page's own go in front of the first name.
  const crawlerAt = rules.findIndex(isCrawlerRule);
  const forCrawlers = crawlerAt === -1 ? [] : rules.splice(crawlerAt);
  const general = new Map(); // by key, each rule as it was first stated
  for (const rule of [...rules, ...pageRules]) {
    const key = robotsRuleKey(rule);
    if (!general.has(key)) general.set(key, rule);
  }
  const contradicted = []; // "all" means "index, follow", so either restriction contradicts it
  if (general.has("none") || general.has("noindex")) contradicted.push("index", "all");
  if (general.has("none") || general.has("nofollow")) contradicted.push("follow", "all");
  for (const key of contradicted) general.delete(key);
  return [...general.values(), ...forCrawlers].join(", ");
}

/** The headers a page's Markdown version may need more in than the site's own value. */
const MERGED_MARKDOWN_HEADERS = Object.freeze({ "x-robots-tag": "X-Robots-Tag", link: "Link" });

/**
 * Throws when a site's own X-Robots-Tag or Link could cost a page's Markdown version its robots rules or
 * its canonical URL. Vercel may put a route's value over the function's own, so a site that sets one of
 * them on an enrolled path must already set all that the Markdown needs. A header it does not set is safe.
 * @param {string} enrolledPath
 * @param {Record<string, string>} siteHeaders the site's own headers for the path, lowercase names
 * @param {Record<string, string>} markdownHeaders the headers its Markdown version needs, lowercase names
 * @throws {Error}
 */
export function assertMarkdownHeadersKept(enrolledPath, siteHeaders, markdownHeaders) {
  for (const [name, label] of Object.entries(MERGED_MARKDOWN_HEADERS)) {
    const own = siteHeaders[name];
    const needed = markdownHeaders[name];
    if (own === undefined || own === needed) continue;
    throw new Error(`marque: ${enrolledPath}: the site's own ${label} header, ${JSON.stringify(own)}, may replace the one its Markdown version needs, ${JSON.stringify(needed)}, and lose what the page's <head> says. Set exactly that value for this path, or build without Markdown`);
  }
}
