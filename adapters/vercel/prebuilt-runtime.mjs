// The Edge runtime for prebuilt.mjs builds: answers eligible readers with compact HTML that was
// optimized and verified at build time. It never parses or optimizes HTML, so core's optimizer is not
// part of the function, and it encodes each page once, on that page's first compact response.
//
// Standard Web APIs only. It imports core's policy, which decides eligibility on every request, and the
// adapter's shared contracts.
// Analytics is passed in, so a build without it carries no analytics code. Anything ineligible, and
// any failure, continues to the site's own static file.
import { CDN_CACHE_HEADERS, shouldOptimize } from "../../core/policy.mjs";
import { CACHE_STATUS_HEADERS, assertExactPath } from "./contracts.mjs";

/** A middleware response carrying this header with "1" continues to the next route. */
export const MIDDLEWARE_NEXT_HEADER = "x-middleware-next";

/** Function name under .vercel/output/functions/. Never a public URL. */
export const DEFAULT_MIDDLEWARE_PATH = "_marque_middleware";

/**
 * Headers a site's own header rules may never set on an enrolled path (lowercase): caching, and
 * anything that describes the original page's bytes, such as validators, digests and signatures.
 */
export const FORBIDDEN_RESPONSE_HEADERS = Object.freeze([
  "cache-control",
  ...CDN_CACHE_HEADERS,
  ...CACHE_STATUS_HEADERS,
  "cf-cache-status",
  "x-cache",
  "vary",
  "set-cookie",
  "content-type",
  "content-length",
  "content-encoding",
  "location",
  "etag",
  "last-modified",
  "expires",
  "age",
  "pragma",
  "content-md5",
  "digest",
  "content-digest",
  "repr-digest",
  "accept-ranges",
  "content-range",
  "signature",
  "signature-input",
]);

/** Vercel's middleware control headers and Marque's own markers. Takes a lowercase name. */
export const isControlHeader = (name) => name.startsWith("x-middleware-") || name.startsWith("x-marque");

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/**
 * The extra headers for one compact response, checked.
 * @param {Record<string, string> | Map<string, string> | null | undefined} headers
 * @returns {[string, string][]} lowercase names
 * @throws {TypeError} on a forbidden or invalid header
 */
export function checkResponseHeaders(headers) {
  if (headers === null || headers === undefined) return [];
  if (!(headers instanceof Map) && !isPlainObject(headers)) {
    throw new TypeError("marque: response headers must be a plain object or a Map");
  }
  const checked = new Headers();
  for (const [name, value] of headers instanceof Map ? headers : Object.entries(headers)) {
    if (typeof name !== "string" || typeof value !== "string") {
      throw new TypeError("marque: response header names and values must be strings");
    }
    const lower = name.toLowerCase();
    if (FORBIDDEN_RESPONSE_HEADERS.includes(lower) || isControlHeader(lower)) {
      throw new TypeError(`marque: ${lower} must not be set on a compact response`);
    }
    checked.set(name, value); // throws a TypeError for an invalid name or value
  }
  return [...checked];
}

/** Any `cf-access-*` header, including ones core does not list. */
export function hasCfAccessHeader(request) {
  for (const name of request.headers.keys()) if (name.startsWith("cf-access-")) return true;
  return false;
}

/** Continue to the next route: the site's own static file. */
export const nextResponse = () => new Response(null, { status: 200, headers: { [MIDDLEWARE_NEXT_HEADER]: "1" } });

/** The answer on the function's own URL. config.json already answers it with 404; this holds if that rule is lost. */
export const notFoundResponse = () => new Response("Not found", {
  status: 404,
  headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" },
});

const encoder = new TextEncoder();
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

/**
 * One page entry, checked but not encoded: a page nobody asks for costs no encoding at cold start.
 * Never throws: a damaged entry must not stop the function from loading.
 * @param {() => unknown} readEntry returns `{ html, bytesBefore, bytesAfter }`
 * @returns {{ state: "pending", html: string, bytesBefore: number, bytesAfter: number } | { state: "missing" } | { state: "invalid" }}
 */
function checkPage(readEntry) {
  try {
    const entry = readEntry();
    if (entry === null || entry === undefined) return { state: "missing" };
    if (!isPlainObject(entry)) return { state: "invalid" };
    const { html, bytesBefore, bytesAfter } = entry;
    if (typeof html !== "string" || html === "" || html.includes("\0")) return { state: "invalid" };
    if (!isPositiveInteger(bytesBefore) || !isPositiveInteger(bytesAfter)) return { state: "invalid" };
    return { state: "pending", html, bytesBefore, bytesAfter };
  } catch {
    return { state: "invalid" };
  }
}

/** A pending page as UTF-8 bytes, or invalid unless it is exactly its stated size. */
function encodePage({ html, bytesBefore, bytesAfter }) {
  const bytes = encoder.encode(html);
  return bytes.byteLength === bytesAfter ? { state: "ready", bytes, bytesBefore, bytesAfter } : { state: "invalid" };
}

/**
 * One page entry, checked and encoded in one step. prebuilt.mjs runs this on every page before it
 * writes a build, so the function's own first-request encoding fails only on a file changed since.
 * @param {() => unknown} readEntry returns `{ html, bytesBefore, bytesAfter }`
 * @returns {{ state: "ready", bytes: Uint8Array, bytesBefore: number, bytesAfter: number } | { state: "missing" } | { state: "invalid" }}
 */
export function compilePage(readEntry) {
  const entry = checkPage(readEntry);
  return entry.state === "pending" ? encodePage(entry) : entry;
}

/** The `analytics` option as collector options, or null when off. */
function analyticsOptions(analytics, createCollector) {
  if (analytics === false || analytics === null || analytics === undefined) return null;
  if (typeof analytics !== "function" && typeof analytics !== "object") {
    throw new TypeError("marque: analytics must be a function, collector options, or false");
  }
  if (typeof createCollector !== "function") throw new TypeError("marque: analytics needs a createCollector function");
  return typeof analytics === "function" ? { onEvent: analytics } : analytics;
}

/**
 * @param {object} options
 * @param {string[]} options.paths exact enrolled paths, such as "/pricing/"
 * @param {Record<string, object> | Map<string, object>} options.pages each path's
 *   `{ html, bytesBefore, bytesAfter }`: compact HTML, and the original and compact sizes in UTF-8
 *   bytes. A missing or damaged page serves the static file
 * @param {Record<string, string> | Map<string, string> | ((path: string) => Record<string, string> | Map<string, string> | null | undefined)} [options.responseHeaders]
 *   the site's own headers (CSP, robots, ...) for compact responses
 * @param {string} [options.internalPath] the function's own path, which always answers 404
 * @param {((event: object) => unknown) | object | null | false} [options.analytics] off by default: a
 *   function that receives each response event, or createAnalyticsCollector() options
 * @param {(request: Request) => ((event: object) => unknown) | object | null | false} [options.analyticsForRequest]
 *   instead of `analytics`: returns that option for one request, for a sink that needs something from
 *   the request itself. Called once for each request to an enrolled path
 * @param {Function} [options.createCollector] createAnalyticsCollector; required with `analytics` or `analyticsForRequest`
 * @param {(request: Request) => boolean} [options.isInternalSubrequest] the analytics module's own
 *   check. Without it, Marque's two loop-guard headers are checked here and core rejects the rest
 * @param {(promise: Promise<unknown>) => void} [options.waitUntil] defaults to the platform's context.waitUntil
 * @returns {(request: Request, context?: { waitUntil?: Function }) => Promise<Response>}
 * @throws {TypeError} on invalid options
 */
export function createPrebuiltMiddleware({
  paths, pages, responseHeaders, internalPath = `/${DEFAULT_MIDDLEWARE_PATH}`, analytics, analyticsForRequest, createCollector,
  isInternalSubrequest, waitUntil,
} = {}) {
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError("marque: createPrebuiltMiddleware needs a non-empty array of exact paths");
  for (const path of paths) assertExactPath(path);
  const enrolled = Object.freeze([...paths]);
  if (new Set(enrolled).size !== enrolled.length) throw new TypeError("marque: enrolled paths must be unique");
  if (!(pages instanceof Map) && !isPlainObject(pages)) throw new TypeError("marque: pages must be a plain object or a Map");

  assertExactPath(internalPath);
  if (internalPath.endsWith("/")) throw new TypeError("marque: internalPath must name the function, without a trailing slash");
  const isInternalPath = (pathname) => pathname === internalPath || pathname.startsWith(`${internalPath}/`);
  if (enrolled.some(isInternalPath)) throw new TypeError(`marque: ${internalPath} is reserved for the middleware function`);

  const collectorFor = (value) => {
    const options = analyticsOptions(value, createCollector);
    return options && createCollector({ ...options, paths: enrolled, adapter: "vercel" });
  };
  const isPerRequest = analyticsForRequest !== undefined && analyticsForRequest !== null;
  if (isPerRequest) {
    if (typeof analyticsForRequest !== "function") throw new TypeError("marque: analyticsForRequest must be a function");
    if (![undefined, null, false].includes(analytics)) throw new TypeError("marque: give analytics or analyticsForRequest, not both");
    if (typeof createCollector !== "function") throw new TypeError("marque: analyticsForRequest needs a createCollector function");
  }
  const sharedCollector = isPerRequest ? null : collectorFor(analytics);
  const isInternal = typeof isInternalSubrequest === "function"
    ? isInternalSubrequest
    : ({ headers }) => headers.has("x-marque-bypass") || headers.has("x-marque-origin-fetch");

  // Everything a compact response needs, checked here once. Only a page's bytes come later.
  const headerTuples = new Map(enrolled.map((path) => [path, Object.freeze([
    ["content-type", "text/html; charset=utf-8"],
    ["cache-control", "private, no-store"],
    ["vary", "User-Agent"],
    ...checkResponseHeaders(typeof responseHeaders === "function" ? responseHeaders(path) : responseHeaders),
  ])]));
  const compiledPages = new Map(enrolled.map((path) => [path, checkPage(() => (pages instanceof Map ? pages.get(path) : pages[path]))]));

  function respond(request, pathname, tracker) {
    if (request.method !== "GET") return nextResponse();
    if (!shouldOptimize(request, enrolled) || hasCfAccessHeader(request)) {
      // Core names the reason. The fallback covers `cf-access-*` headers core does not list.
      tracker?.recordBypassResponse(new Response(null), request, enrolled, { fallbackReason: "unsafe_request_header" });
      return nextResponse();
    }

    let entry = compiledPages.get(pathname);
    if (entry.state === "pending") {
      entry = encodePage(entry);
      compiledPages.set(pathname, entry); // the bytes, or the failure, for every later request
    }
    if (entry.state === "missing") {
      tracker?.recordResponse(new Response(null), { rewritten: false, reason: "variant_unavailable" });
      return nextResponse();
    }
    if (entry.state !== "ready") {
      tracker?.recordError(new TypeError("invalid prebuilt page"), { reason: "adapter_error" });
      return nextResponse();
    }

    // Response copies the bytes, so no caller can change the prepared page.
    const response = new Response(entry.bytes, { status: 200, headers: new Headers(headerTuples.get(pathname)) });
    tracker?.recordResponse(response, {
      rewritten: true,
      reason: "prebuilt",
      htmlBytesBefore: entry.bytesBefore,
      htmlBytesAfter: entry.bytesAfter,
    });
    return response;
  }

  return async function middleware(request, context) {
    let pathname;
    try {
      ({ pathname } = new URL(request.url));
    } catch {
      return nextResponse();
    }
    if (isInternalPath(pathname)) return notFoundResponse();
    if (!compiledPages.has(pathname)) return nextResponse();

    let tracker = null; // stays null for anything not counted: analytics off, non-GET, non-reader
    try {
      if (isInternal(request)) return nextResponse();
      const collector = isPerRequest ? collectorFor(analyticsForRequest(request)) : sharedCollector;
      tracker = collector?.startRequest(request, {
        path: pathname,
        waitUntil: waitUntil ?? (typeof context?.waitUntil === "function" ? (promise) => context.waitUntil(promise) : undefined),
      });
      return respond(request, pathname, tracker);
    } catch (error) {
      // Marque failed, not the site: record it and let the static file answer.
      try {
        tracker?.recordError(error, { reason: "adapter_error" });
      } catch {
        // A failing collector must not turn a page into an error.
      }
      return nextResponse();
    }
  };
}
