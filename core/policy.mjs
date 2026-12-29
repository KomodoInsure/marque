import { isReader } from "./reader.mjs";
import { inspectAgent } from "./agents.mjs";
import { prefersMarkdown, rejectsMarkdown } from "./negotiation.mjs";

export { rejectsMarkdown };

export const DEFAULT_MAX_BYTES = 2_097_152; // 2 MiB

// Request headers that mean the response may be personalised, partial,
// previewed or a cache/protection bypass. Any one of them disables the rewrite.
// The trailing entries are Next.js / React Server Components framework request
// headers: they mark RSC payload, router prefetch, server action, data or
// middleware sub-requests, none of which is a full public HTML page load.
export const UNSAFE_REQUEST_HEADERS = Object.freeze([
  "cookie",
  "authorization",
  "proxy-authorization",
  "range",
  "if-range",
  "poppy-session",
  "x-prerender-revalidate",
  "x-prerender-revalidate-if-generated",
  "x-vercel-protection-bypass",
  "x-vercel-set-bypass-cookie",
  "x-draft-mode",
  "x-preview",
  "x-preview-token",
  "cf-access-jwt-assertion",
  "cf-access-client-id",
  "cf-access-client-secret",
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-action",
  "x-nextjs-data",
  "x-middleware-subrequest",
]);

// Shared-cache override headers. They must not forbid the rewrite, and they are
// removed from a rewritten response so no CDN keeps the reader variant.
export const CDN_CACHE_HEADERS = Object.freeze([
  "cdn-cache-control",
  "cloudflare-cdn-cache-control",
  "vercel-cdn-cache-control",
  "surrogate-control",
  "edge-control",
]);

const FORBIDDEN_DIRECTIVES = ["private", "no-store", "no-transform"];
const MAX_DELTA_SECONDS = 2_147_483_648; // RFC 9111 §1.2.2

const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;
const isTchar = c => c !== undefined && TCHAR.test(c);
const isOws = c => c === " " || c === "\t";

/**
 * Internal RFC 9111 §5.2 directive parser that also captures `s-maxage`
 * arguments and whether each argument was quoted, without changing the shape
 * returned by `parseDirectives()`.
 * @param {string | null | undefined} value
 * @returns {{ names: Set<string>, sMaxAges: { value: string | null, quoted: boolean }[], malformed: boolean }}
 */
function parseDirectiveRecords(value) {
  const names = new Set();
  const sMaxAges = [];
  if (value == null || value === "") return { names, sMaxAges, malformed: false };
  const fail = () => ({ names: new Set(), sMaxAges: [], malformed: true });
  const s = String(value);
  const n = s.length;
  let i = 0;
  const skipOws = () => { while (i < n && isOws(s[i])) i++; };

  while (i < n) {
    skipOws();
    if (i >= n) break;
    if (s[i] === ",") { i++; continue; } // empty list element

    // Directive name: token.
    const nameStart = i;
    while (i < n && isTchar(s[i])) i++;
    if (i === nameStart) return fail(); // `"`, `=` or another non-tchar where a name belongs
    const name = s.slice(nameStart, i).toLowerCase();
    skipOws();

    let arg = null;
    let quoted = false;
    if (i < n && s[i] === "=") {
      i++;
      skipOws();
      if (i >= n) return fail(); // empty value
      if (s[i] === '"') {
        quoted = true;
        // quoted-string with quoted-pair escapes.
        i++;
        let closed = false;
        while (i < n) {
          const c = s[i];
          if (c === "\\") {
            if (i + 1 >= n) return fail(); // dangling escape
            i += 2;
          } else if (c === '"') {
            i++;
            closed = true;
            break;
          } else {
            i++;
          }
        }
        if (!closed) return fail();
      } else {
        const valueStart = i;
        while (i < n && isTchar(s[i])) i++;
        if (i === valueStart) return fail(); // empty value, or `"`/`\`/other non-tchar
        arg = s.slice(valueStart, i);
      }
      skipOws();
    }

    if (i < n && s[i] !== ",") return fail(); // trailing garbage after the directive
    names.add(name);
    if (name === "s-maxage") sMaxAges.push({ value: arg, quoted });
    if (i < n) i++; // consume ","
  }
  return { names, sMaxAges, malformed: false };
}

/**
 * True when `s-maxage` is present and every occurrence is a strictly positive,
 * unquoted RFC 9111 §5.2.2.10 delta-seconds integer (`1*DIGIT`, > 0) with no
 * conflicting values. Fails closed on quoted, missing, non-digit, zero, or
 * disagreeing duplicate occurrences.
 * @param {{ value: string | null, quoted: boolean }[]} sMaxAges
 * @returns {boolean}
 */
function hasPositiveSharedMaxAge(sMaxAges) {
  if (sMaxAges.length === 0) return false;
  let seconds = null;
  for (const { value, quoted } of sMaxAges) {
    if (quoted || value === null || !/^\d+$/.test(value)) return false;
    const parsed = Math.min(Number(value), MAX_DELTA_SECONDS);
    if (!(parsed > 0)) return false;
    if (seconds !== null && parsed !== seconds) return false;
    seconds = parsed;
  }
  return seconds !== null;
}

/**
 * Strict RFC 9111 §5.2 parser for Cache-Control style headers (also used for
 * CDN-Cache-Control, Surrogate-Control, Edge-Control and friends).
 *
 *   #cache-directive           (RFC 9110 §5.6.1 list; empty elements allowed)
 *   cache-directive = token [ "=" ( token / quoted-string ) ]
 *
 * Any deviation from that grammar marks the whole value `malformed` and
 * returns no names: a `"` where a directive name is expected, an empty name
 * or `=` value, a `"` or `\` in an unquoted value, anything but OWS after a
 * value before the next `,`, an unclosed quoted-string or a dangling escape.
 * Callers that make a security decision must then fail closed, because a
 * stray quote (even an even number of them, e.g. two combined header lines
 * that each end in an unclosed quote) could hide `private`, `no-store` or
 * `no-transform` from a lenient parser.
 * @param {string | null | undefined} value
 * @returns {{ names: Set<string>, malformed: boolean }}
 */
export function parseDirectives(value) {
  const { names, malformed } = parseDirectiveRecords(value);
  return { names, malformed };
}

/**
 * True when a Cache-Control value parses cleanly, excludes `private`,
 * `no-store`, and `no-transform`, and grants shared-cache eligibility via
 * `public` or a strictly positive unquoted `s-maxage` delta-seconds directive.
 * @param {string | null | undefined} value
 * @returns {boolean}
 */
export function isPublicCacheControl(value) {
  const cc = parseDirectiveRecords(value);
  return !cc.malformed &&
    !FORBIDDEN_DIRECTIVES.some(d => cc.names.has(d)) &&
    (cc.names.has("public") || hasPositiveSharedMaxAge(cc.sMaxAges));
}

/**
 * Lowercase directive names of a Cache-Control style header. Kept for
 * backward compatibility; a malformed value yields an empty Set, so policy
 * checks use parseDirectives() and fail closed on `malformed` instead.
 * @param {string | null} value
 * @returns {Set<string>}
 */
export function directives(value) {
  return parseDirectives(value).names;
}

function isRequestLike(request) {
  return (
    request != null &&
    typeof request === "object" &&
    typeof request.url === "string" &&
    typeof request.method === "string" &&
    request.headers != null &&
    typeof request.headers.get === "function" &&
    typeof request.headers.has === "function"
  );
}

const ALLOW = Object.freeze({ ok: true });
const deny = reason => ({ ok: false, reason });

/**
 * What an eligible request may be served: "reader" gets compact HTML, or
 * Markdown when enabled and preferred; "markdown_only" gets Markdown or the
 * original page, never compact HTML; "none" gets the original page.
 */
export const DELIVERY_MODES = Object.freeze(["none", "reader", "markdown_only"]);

const delivery = (mode, allowCompactHtml, allowMarkdown, reason) =>
  Object.freeze({ ok: mode !== "none", mode, allowCompactHtml, allowMarkdown, reason });
const noDelivery = reason => delivery("none", false, false, reason);

// Fetch Metadata values that a programmatic fetch() sends. Anything else,
// malformed values included, counts as a navigation or a subresource load.
const FETCH_MODES = ["cors", "no-cors", "same-origin", "websocket"];
const FETCH_DESTS = ["empty"];
const FETCH_SITES = ["same-origin", "same-site", "cross-site"];
// Headers that only browsers send, for navigations and speculative loads.
const NAVIGATION_HEADERS = ["sec-fetch-user", "upgrade-insecure-requests", "sec-purpose", "purpose"];

/**
 * True when request headers look like a browser loading a page (or part of
 * one), where Markdown would replace what a person is about to see. Unknown
 * and malformed values count as navigations. Never throws.
 * @param {Request} request
 * @returns {boolean}
 */
export function isNavigationRequest(request) {
  try {
    const { headers } = request;
    const deviates = (name, allowed) => {
      const value = headers.get(name) ?? null;
      return value !== null && !allowed.includes(value.trim().toLowerCase());
    };
    return deviates("sec-fetch-mode", FETCH_MODES) || deviates("sec-fetch-dest", FETCH_DESTS) ||
      deviates("sec-fetch-site", FETCH_SITES) || NAVIGATION_HEADERS.some(name => headers.has(name));
  } catch {
    return true;
  }
}

const DEFENSIVE_KEYS = ["host", "verifiedSignature", "verifySignature"];

/**
 * The trusted evidence that may matter while serving: it can reveal that an
 * interactive agent or a crawler sent the request, or disprove the identity it
 * claims, which only ever denies a rewrite. clientIp and ipRanges are left out, because an address only confirms
 * a family that is already named and so cannot change the decision.
 *
 * Returns undefined without any of the keys, so that nothing is verified by
 * default. A getter that throws counts as a missing key.
 * @param {unknown} options
 * @returns {{ host?: unknown, verifiedSignature?: unknown, verifySignature?: unknown } | undefined}
 */
export function defensiveAgentOptions(options) {
  let evidence;
  for (const key of DEFENSIVE_KEYS) {
    try {
      if (options != null && Object.hasOwn(options, key)) evidence = { ...evidence, [key]: options[key] };
    } catch {
      // Unreadable evidence is no evidence.
    }
  }
  return evidence;
}

/** Why a request that names a reader is refused, or null. */
function readerConflict(agent, request) {
  const kinds = agent.matchedKinds;
  if (agent.malformedUserAgent || agent.malformedSignatureAgent) return "ambiguous_agent";
  if (agent.hasInteractiveConflict || kinds.includes("browser")) return "interactive_agent";
  if (agent.hasCrawlerConflict || kinds.includes("search") || kinds.includes("training")) return "crawler_not_eligible";
  if (agent.hasSignatureHeaders) return "signed_browser_hint";
  if (kinds.some(kind => kind !== "reader")) return "ambiguous_agent";
  // The host disproved a named reader, or two signature checks disagree.
  if (agent.verificationFailed) return "ambiguous_agent";
  if (isNavigationRequest(request)) return "navigation_request";
  return null; // two readers in one User-Agent stay eligible to preserve v0.3 reader behavior
}

/** Why a request without a reader token is refused Markdown, or null. */
function nonReaderExclusion(agent, request) {
  const kinds = agent.matchedKinds;
  if (kinds.includes("browser") || agent.hasSignedBrowserHint) return "interactive_agent";
  if (kinds.includes("search") || kinds.includes("training")) return "crawler_not_eligible";
  if (agent.ambiguous) return "ambiguous_agent";
  if (agent.hasSignatureHeaders && !agent.hasKnownFetcherSignature) return "signed_browser_hint";
  if (isNavigationRequest(request)) return "navigation_request";
  return null;
}

/**
 * What a request may be served, with a reason when that is only the original
 * page. Never throws, and returns a frozen object with exactly five keys.
 *
 * The three named readers are always considered. With `markdown: true` and
 * `markdownByAccept: true` (both exactly true), any other client whose Accept
 * prefers Markdown is too, unless it may be a browser or a crawler.
 *
 * `host`, `verifiedSignature` and `verifySignature` are optional trusted
 * evidence, described in agents.mjs. They can only turn a request down: they
 * never make a client a reader.
 *
 * Reasons are stable, short snake_case codes that never carry request data
 * (no URL, header value, user agent, credential or error message):
 * invalid_input, method_not_get, path_not_enrolled, query_string,
 * unsafe_request_header, request_cache_control_malformed,
 * request_no_transform, not_reader, markdown_not_preferred, interactive_agent,
 * signed_browser_hint, crawler_not_eligible, ambiguous_agent,
 * navigation_request.
 * @param {Request} request
 * @param {string[]} paths exact URL paths, e.g. ["/pricing"]
 * @param {{ markdown?: boolean, markdownForReaders?: boolean, markdownByAccept?: boolean } & { host?: object, verifiedSignature?: object, verifySignature?: (request: Request) => object | null | undefined }} [options]
 * @returns {Readonly<{ ok: boolean, mode: "none" | "reader" | "markdown_only", allowCompactHtml: boolean, allowMarkdown: boolean, reason: string | null }>}
 */
export function inspectRequestDelivery(request, paths, options = {}) {
  try {
    if (!isRequestLike(request) || !Array.isArray(paths) || paths.length === 0) return noDelivery("invalid_input");
    // A getter that throws is caught below, as invalid_input.
    const markdown = options?.markdown === true;
    const markdownByAccept = markdown && options?.markdownByAccept === true;
    void (markdown && options?.markdownForReaders === true);
    if (request.method !== "GET") return noDelivery("method_not_get");

    let url;
    try {
      url = new URL(request.url);
    } catch {
      return noDelivery("invalid_input");
    }
    if (!paths.some(p => typeof p === "string" && p === url.pathname)) return noDelivery("path_not_enrolled");
    // Any query parameter disables the rewrite. An empty trailing "?" counts as
    // no parameters (url.search is ""), matching upstreams such as CloudFront
    // Functions that cannot tell "/pricing?" from "/pricing".
    if (url.search !== "") return noDelivery("query_string");

    const headers = request.headers;
    if (UNSAFE_REQUEST_HEADERS.some(h => headers.has(h))) return noDelivery("unsafe_request_header");
    // Request Cache-Control: no-transform, or malformed (fail closed).
    const cc = parseDirectives(headers.get("cache-control"));
    if (cc.malformed) return noDelivery("request_cache_control_malformed");
    if (cc.names.has("no-transform")) return noDelivery("request_no_transform");

    if (isReader(headers.get("user-agent"))) {
      const reason = readerConflict(inspectAgent(request, defensiveAgentOptions(options)), request);
      return reason === null ? delivery("reader", true, markdown, null) : noDelivery(reason);
    }
    if (!markdownByAccept) return noDelivery("not_reader");
    // Browsers leave here, before any agent is looked up.
    if (!prefersMarkdown(headers.get("accept"))) return noDelivery("markdown_not_preferred");
    const reason = nonReaderExclusion(inspectAgent(request, defensiveAgentOptions(options)), request);
    return reason === null ? delivery("markdown_only", false, true, null) : noDelivery(reason);
  } catch {
    return noDelivery("invalid_input");
  }
}

/**
 * Request-side eligibility with a reason: inspectRequestDelivery() without the
 * delivery mode. Never throws.
 * @param {Request} request
 * @param {string[]} paths exact URL paths, e.g. ["/pricing"]
 * @param {Parameters<typeof inspectRequestDelivery>[2]} [options]
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function requestEligibility(request, paths, options = {}) {
  const result = inspectRequestDelivery(request, paths, options);
  return result.ok ? ALLOW : deny(result.reason);
}

/**
 * Request-side eligibility. Never throws.
 * @param {Request} request
 * @param {string[]} paths exact URL paths, e.g. ["/pricing"]
 * @param {Parameters<typeof inspectRequestDelivery>[2]} [options]
 * @returns {boolean}
 */
export function shouldOptimize(request, paths, options = {}) {
  return requestEligibility(request, paths, options).ok;
}

const UTF8_LABELS = new Set(["utf-8", "utf8", "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8", "x-unicode20utf8"]);
const ASCII_LABELS = new Set(["us-ascii", "ascii"]);

/**
 * Parse Content-Type. Returns null unless the essence is text/html.
 * charset is "utf-8", "us-ascii" or null (absent); any other declared charset
 * yields { charset: "unsupported" }.
 * @param {string | null} value
 */
export function parseHtmlContentType(value) {
  if (!value) return null;
  const [essence, ...params] = value.split(";");
  if (essence.trim().toLowerCase() !== "text/html") return null;
  let charset = null;
  for (const param of params) {
    const eq = param.indexOf("=");
    if (eq === -1) continue;
    if (param.slice(0, eq).trim().toLowerCase() !== "charset") continue;
    let label = param.slice(eq + 1).trim();
    if (label.length >= 2 && label.startsWith('"') && label.endsWith('"')) label = label.slice(1, -1).trim();
    label = label.toLowerCase();
    if (UTF8_LABELS.has(label)) charset = "utf-8";
    else if (ASCII_LABELS.has(label)) charset = "us-ascii";
    else return { charset: "unsupported" };
    break;
  }
  return { charset };
}

/**
 * Response-side eligibility, with a reason, checked before the body is
 * touched. Never throws.
 *
 * Reasons are stable, short snake_case codes that never carry response data:
 * invalid_response, status_not_200, not_html, unsupported_charset,
 * response_set_cookie, response_signed, cache_control_malformed,
 * cache_control_forbidden, cache_control_not_public,
 * cdn_cache_control_malformed, cdn_cache_control_forbidden,
 * content_length_invalid, too_large, body_unavailable.
 * A missing or invalid maxBytes (not a positive safe integer) means
 * DEFAULT_MAX_BYTES.
 * @param {Response} response
 * @param {number} [maxBytes]
 * @returns {{ ok: true, charset: string | null } | { ok: false, reason: string }}
 */
export function inspectResponseEligibility(response, maxBytes) {
  const first = responseChecks(response, maxBytes).next();
  return first.done ? { ok: true, charset: first.value } : deny(first.value);
}

/** For publisher diagnostics only. A single header can fail several checks.
 * Never read a byte, return a header value or change the serving decision. */
export function responseBlockers(response, maxBytes) {
  return [...new Set(responseChecks(response, maxBytes))];
}

// Core stops at the first denial, even for a response with throwing getters.
// The CLI can keep going through exactly the same checks before discarding it.
function* responseChecks(response, maxBytes) {
  try {
    if (!response || typeof response !== "object" || !response.headers) {
      yield "invalid_response";
      return;
    }
    if (response.status !== 200) yield "status_not_200";
    const h = response.headers;
    // Same normalisation as optimize(): a missing or invalid cap falls back to
    // the default instead of failing open.
    const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;

    const type = parseHtmlContentType(h.get("content-type"));
    if (!type) yield "not_html";
    else if (type.charset === "unsupported") yield "unsupported_charset";

    if (h.has("set-cookie")) yield "response_set_cookie";
    if (h.has("signature") || h.has("signature-input")) yield "response_signed";

    // Forbidden directives are checked before `public` / positive `s-maxage`,
    // so `private, no-store` reports the stronger reason.
    const cc = parseDirectiveRecords(h.get("cache-control"));
    if (cc.malformed) yield "cache_control_malformed";
    else {
      if (FORBIDDEN_DIRECTIVES.some(d => cc.names.has(d))) yield "cache_control_forbidden";
      if (!cc.names.has("public") && !hasPositiveSharedMaxAge(cc.sMaxAges)) yield "cache_control_not_public";
    }

    for (const name of CDN_CACHE_HEADERS) {
      const cdn = parseDirectives(h.get(name));
      if (cdn.malformed) yield "cdn_cache_control_malformed";
      else if (FORBIDDEN_DIRECTIVES.some(d => cdn.names.has(d))) yield "cdn_cache_control_forbidden";
    }

    const length = h.get("content-length");
    if (length !== null) {
      if (!/^\s*\d+\s*$/.test(length)) yield "content_length_invalid";
      else if (Number(length) > cap) yield "too_large";
    }

    // Content-Encoding is not checked here: fetch() in Workers, Node and Bun
    // decodes bodies transparently but keeps the header. Raw compressed bytes
    // are caught later by sniffing the body.
    if (response.bodyUsed || !response.body || response.body.locked) yield "body_unavailable";
    return type?.charset;
  } catch {
    yield "invalid_response";
  }
}

/**
 * Response-side eligibility checked before the body is touched. Never throws.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {{ charset: string | null } | null}
 */
export function responseEligibility(response, maxBytes) {
  const result = inspectResponseEligibility(response, maxBytes);
  return result.ok ? { charset: result.charset } : null;
}
