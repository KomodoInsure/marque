import { isReader } from "./reader.mjs";

export const DEFAULT_MAX_BYTES = 1_048_576; // 1 MiB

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

const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;
const isTchar = c => c !== undefined && TCHAR.test(c);
const isOws = c => c === " " || c === "\t";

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
  const names = new Set();
  if (value == null || value === "") return { names, malformed: false };
  const fail = () => ({ names: new Set(), malformed: true });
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

    if (i < n && s[i] === "=") {
      i++;
      skipOws();
      if (i >= n) return fail(); // empty value
      if (s[i] === '"') {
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
      }
      skipOws();
    }

    if (i < n && s[i] !== ",") return fail(); // trailing garbage after the directive
    names.add(name);
    if (i < n) i++; // consume ","
  }
  return { names, malformed: false };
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
 * Request-side eligibility with a reason. Never throws.
 *
 * Reasons are stable, short snake_case codes that never carry request data
 * (no URL, header value, user agent, credential or error message):
 * invalid_input, method_not_get, path_not_enrolled, query_string,
 * unsafe_request_header, request_cache_control_malformed,
 * request_no_transform, not_reader.
 * @param {Request} request
 * @param {string[]} paths exact URL paths, e.g. ["/pricing"]
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function requestEligibility(request, paths) {
  try {
    if (!isRequestLike(request) || !Array.isArray(paths) || paths.length === 0) return deny("invalid_input");
    if (request.method !== "GET") return deny("method_not_get");

    let url;
    try {
      url = new URL(request.url);
    } catch {
      return deny("invalid_input");
    }
    if (!paths.some(p => typeof p === "string" && p === url.pathname)) return deny("path_not_enrolled");
    // Any query parameter disables the rewrite. An empty trailing "?" counts as
    // no parameters (url.search is ""), matching upstreams such as CloudFront
    // Functions that cannot tell "/pricing?" from "/pricing".
    if (url.search !== "") return deny("query_string");

    const headers = request.headers;
    if (UNSAFE_REQUEST_HEADERS.some(h => headers.has(h))) return deny("unsafe_request_header");
    // Request Cache-Control: no-transform, or malformed (fail closed).
    const cc = parseDirectives(headers.get("cache-control"));
    if (cc.malformed) return deny("request_cache_control_malformed");
    if (cc.names.has("no-transform")) return deny("request_no_transform");

    if (!isReader(headers.get("user-agent"))) return deny("not_reader");
    return ALLOW;
  } catch {
    return deny("invalid_input");
  }
}

/**
 * Request-side eligibility. Never throws.
 * @param {Request} request
 * @param {string[]} paths exact URL paths, e.g. ["/pricing"]
 * @returns {boolean}
 */
export function shouldOptimize(request, paths) {
  return requestEligibility(request, paths).ok;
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
  try {
    if (!response || typeof response !== "object" || !response.headers) return deny("invalid_response");
    if (response.status !== 200) return deny("status_not_200");
    const h = response.headers;
    // Same normalisation as optimize(): a missing or invalid cap falls back to
    // the default instead of failing open.
    const cap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_BYTES;

    const type = parseHtmlContentType(h.get("content-type"));
    if (!type) return deny("not_html");
    if (type.charset === "unsupported") return deny("unsupported_charset");

    if (h.has("set-cookie")) return deny("response_set_cookie");
    if (h.has("signature") || h.has("signature-input")) return deny("response_signed");

    // Forbidden directives are checked before `public`, so `private, no-store`
    // reports the stronger reason.
    const cc = parseDirectives(h.get("cache-control"));
    if (cc.malformed) return deny("cache_control_malformed");
    if (FORBIDDEN_DIRECTIVES.some(d => cc.names.has(d))) return deny("cache_control_forbidden");
    if (!cc.names.has("public")) return deny("cache_control_not_public");

    for (const name of CDN_CACHE_HEADERS) {
      const cdn = parseDirectives(h.get(name));
      if (cdn.malformed) return deny("cdn_cache_control_malformed");
      if (FORBIDDEN_DIRECTIVES.some(d => cdn.names.has(d))) return deny("cdn_cache_control_forbidden");
    }

    const length = h.get("content-length");
    if (length !== null) {
      if (!/^\s*\d+\s*$/.test(length)) return deny("content_length_invalid");
      if (Number(length) > cap) return deny("too_large");
    }

    // Content-Encoding is not checked here: fetch() in Workers, Node and Bun
    // decodes bodies transparently but keeps the header. Raw compressed bytes
    // are caught later by sniffing the body.
    if (response.bodyUsed || !response.body || response.body.locked) return deny("body_unavailable");
    return { ok: true, charset: type.charset };
  } catch {
    return deny("invalid_response");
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
