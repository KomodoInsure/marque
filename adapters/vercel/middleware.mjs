// Vercel Routing Middleware for static sites that load a page's original HTML per request: answers
// eligible readers on exact enrolled paths with compact HTML, ahead of the static file that would
// otherwise be served. prebuilt.mjs builds optimize ahead of time instead, with prebuilt-runtime.mjs.
//
// Standard Web APIs only. The HTML work and the eligibility rules are core's. Anything
// ineligible, and any failure, continues to the site's own static file.
import { createAnalyticsCollector, isInternalSubrequest } from "../../analytics/index.mjs";
import { optimize, shouldOptimize } from "../../core/index.mjs";
import { CDN_CACHE_HEADERS } from "../../core/policy.mjs";
import { CACHE_STATUS_HEADERS, assertExactPath } from "./contracts.mjs";
import {
  DEFAULT_MIDDLEWARE_PATH, checkResponseHeaders, hasCfAccessHeader, isControlHeader, nextResponse, notFoundResponse,
} from "./prebuilt-runtime.mjs";

export {
  DEFAULT_MIDDLEWARE_PATH, FORBIDDEN_RESPONSE_HEADERS, MIDDLEWARE_NEXT_HEADER, checkResponseHeaders,
} from "./prebuilt-runtime.mjs";

// Removed from a loaded page's headers on top of the stale headers core.optimize() removes. Core
// already drops the CDN cache headers; repeating them means no Vercel layer can store the variant.
const STRIPPED_RESPONSE_HEADERS = Object.freeze([
  ...CDN_CACHE_HEADERS, ...CACHE_STATUS_HEADERS, "x-cache", "content-range", "signature", "signature-input",
]);

/** A prebuilt page as the public response core expects. Only core sees this cache-control. */
export function staticPageResponse(html) {
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
  });
}

const isResponseLike = (value) =>
  value !== null && typeof value === "object" && Number.isInteger(value.status) && typeof value.headers?.get === "function";

/** The `analytics` option as collector options, or null when off. */
function analyticsOptions(analytics) {
  if (typeof analytics === "function") return { onEvent: analytics };
  return analytics !== null && typeof analytics === "object" ? analytics : null;
}

/**
 * @param {object} options
 * @param {string[]} options.paths exact enrolled paths, such as "/pricing/"
 * @param {(path: string, request: Request) => unknown} options.loadPage the original page for an
 *   enrolled path, as an HTML string or a Response (or a promise of one); null serves the static
 *   file. Called only for requests core.shouldOptimize accepts
 * @param {((event: object) => unknown) | object | null | false} [options.analytics] off by default: a
 *   function that receives each response event, or createAnalyticsCollector() options
 * @param {(promise: Promise<unknown>) => void} [options.waitUntil] defaults to the platform's context.waitUntil
 * @param {string} [options.internalPath] the function's own path, which always answers 404
 * @param {Record<string, string> | Map<string, string> | ((path: string) => Record<string, string> | Map<string, string> | null | undefined)} [options.responseHeaders]
 *   the site's own headers (CSP, robots, ...) for compact responses. Checked once, here, for every path
 * @returns {(request: Request, context?: { waitUntil?: Function }) => Promise<Response>}
 */
export function createMiddleware({
  paths, loadPage, analytics, waitUntil, internalPath = `/${DEFAULT_MIDDLEWARE_PATH}`, responseHeaders,
} = {}) {
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError("marque: createMiddleware needs a non-empty array of exact paths");
  for (const path of paths) assertExactPath(path);
  const enrolled = Object.freeze([...paths]);
  const enrolledSet = new Set(enrolled);
  if (enrolledSet.size !== enrolled.length) throw new TypeError("marque: enrolled paths must be unique");
  if (typeof loadPage !== "function") throw new TypeError("marque: createMiddleware needs a loadPage function");

  assertExactPath(internalPath);
  if (internalPath.endsWith("/")) throw new TypeError("marque: internalPath must name the function, without a trailing slash");
  const isInternalPath = (pathname) => pathname === internalPath || pathname.startsWith(`${internalPath}/`);
  if (enrolled.some(isInternalPath)) throw new TypeError(`marque: ${internalPath} is reserved for the middleware function`);

  const headersFor = new Map(enrolled.map((path) =>
    [path, checkResponseHeaders(typeof responseHeaders === "function" ? responseHeaders(path) : responseHeaders)]));
  const collectorOptions = analyticsOptions(analytics);
  const collector = collectorOptions && createAnalyticsCollector({ ...collectorOptions, paths: enrolled, adapter: "vercel" });

  async function respond(request, path, tracker) {
    if (request.method !== "GET") return nextResponse();
    if (!shouldOptimize(request, enrolled) || hasCfAccessHeader(request)) {
      // Core names the reason. The fallback covers `cf-access-*` headers core does not list.
      tracker?.recordBypassResponse(new Response(null), request, enrolled, { fallbackReason: "unsafe_request_header" });
      return nextResponse();
    }

    const loaded = await loadPage(path, request);
    if (loaded === null || loaded === undefined) {
      tracker?.recordResponse(new Response(null), { rewritten: false, reason: "variant_unavailable" });
      return nextResponse();
    }
    const page = typeof loaded === "string" ? staticPageResponse(loaded) : loaded;
    if (!isResponseLike(page)) throw new TypeError("marque: loadPage must return a string, Response, or null");

    const result = await optimize(request, page, enrolled, tracker ? { onDecision: tracker.observeDecision } : undefined);
    if (result === page) {
      tracker?.recordResponse(page, { rewritten: false });
      return nextResponse();
    }
    for (const name of [...result.headers.keys()]) {
      if (STRIPPED_RESPONSE_HEADERS.includes(name) || isControlHeader(name)) result.headers.delete(name);
    }
    for (const [name, value] of headersFor.get(path)) result.headers.set(name, value);
    result.headers.set("cache-control", "private, no-store");
    tracker?.recordResponse(result, { rewritten: true });
    return result;
  }

  return async function middleware(request, context) {
    let pathname;
    try {
      ({ pathname } = new URL(request.url));
    } catch {
      return nextResponse();
    }
    if (isInternalPath(pathname)) return notFoundResponse();
    if (!enrolledSet.has(pathname) || isInternalSubrequest(request)) return nextResponse();

    // Null for anything not counted: analytics off, non-GET, non-reader.
    const tracker = collector && collector.startRequest(request, {
      path: pathname,
      waitUntil: waitUntil ?? (typeof context?.waitUntil === "function" ? (promise) => context.waitUntil(promise) : undefined),
    });
    try {
      return await respond(request, pathname, tracker);
    } catch (error) {
      // Marque failed, not the site: record it and let the static file answer.
      tracker?.recordError(error, { reason: "adapter_error" });
      return nextResponse();
    }
  };
}
