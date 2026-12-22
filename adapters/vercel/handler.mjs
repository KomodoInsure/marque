// Next.js App Router Route Handler (or plain Vercel Web-standard function) that
// serves Marque's optimized HTML for one enrolled path at a time.
//
//   // app/api/marque/[...path]/route.js
//   import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";
//   export const dynamic = "force-dynamic";
//   export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({ paths: ["/pricing", "/guides/migration"] });
//
// Standard Request/Response only. The HTML work is core's: nothing here parses HTML.
import { optimize, shouldOptimize, UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";
import { createAnalyticsCollector } from "../../analytics/index.mjs";
import { BYPASS_HEADER, FRAMEWORK_HEADERS, ROOT_SEGMENT, assertExactPath } from "./rewrites.mjs";

/**
 * Vercel / Next.js internal routing state. A request that reached the handler
 * through a rewrite can carry these; the self-fetch must not hand them back to
 * the app, or the page render could be steered by the handler's own routing.
 */
export const INTERNAL_ROUTING_HEADERS = Object.freeze([
  "x-matched-path",
  "x-invoke-path",
  "x-invoke-query",
  "x-invoke-output",
  "x-vercel-id",
  "x-nextjs-rewrite",
  "x-nextjs-matched-path",
  "x-middleware-invoke",
  "x-middleware-next",
]);

// Core-unsafe headers that are not secrets and that the page needs to answer a
// passthrough faithfully: partial-content and Next.js framework (RSC) headers.
// `x-middleware-subrequest` is Next's internal middleware-recursion marker: it
// is never handed back to the app (it can make Next skip middleware).
const FORWARDED_UNSAFE = new Set([
  "range", "if-range", ...FRAMEWORK_HEADERS.filter((h) => !h.startsWith("x-middleware-")),
]);

// Never sent to upstream: secrets, session state, platform routing state and
// anything computed per hop. The bypass header is set fresh on every self-fetch.
const NEVER_FORWARD = new Set([
  ...UNSAFE_REQUEST_HEADERS.filter((h) => !FORWARDED_UNSAFE.has(h)),
  ...INTERNAL_ROUTING_HEADERS,
  BYPASS_HEADER,
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "expect",
]);

// Any of these on the handler's own request means "not a plain public reader GET":
// the response is passed through, never optimized. Core's list already holds
// credentials, previews, partial content and the framework headers.
const PASSTHROUGH_ONLY = UNSAFE_REQUEST_HEADERS;

// Next/Vercel cache-status headers copied from the self-fetched page.
export const CACHE_STATUS_HEADERS = Object.freeze([
  "x-nextjs-cache", "x-nextjs-prerender", "x-nextjs-stale-time", "x-vercel-cache",
]);

const PASSTHROUGH_METHODS = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

// Cloudflare Access headers beyond the three core lists (any `cf-access-*`).
const hasExtraCfAccess = (request) => [...request.headers.keys()].some((h) => h.startsWith("cf-access-"));

/** The `analytics` option as collector options, or null when off. */
function analyticsOptions(analytics) {
  if (typeof analytics === "function") return { onEvent: analytics };
  return analytics !== null && typeof analytics === "object" ? analytics : null;
}

function notFound(reason) {
  return new Response("Not found", {
    status: 404,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private, no-store",
      "x-marque": reason,
    },
  });
}

/**
 * The enrolled path a handler request asks for, or null. Exact, case-sensitive
 * string membership after rejecting anything that could be decoded or folded
 * into another path (encoded slashes/dots, backslashes, dot segments, "//").
 */
export function resolveTarget(requestUrl, prefix, paths) {
  let pathname;
  try {
    pathname = new URL(requestUrl).pathname;
  } catch {
    return null;
  }
  let target;
  if (pathname === prefix + ROOT_SEGMENT || pathname === prefix) target = "/"; // the enrolled homepage
  else if (pathname.startsWith(prefix + "/")) target = pathname.slice(prefix.length);
  else if (paths.includes(pathname)) target = pathname; // platforms that hand the handler the pre-rewrite URL
  else return null;
  if (/%|\\|\/\/|(^|\/)\.\.?(\/|$)/.test(target)) return null;
  return paths.includes(target) ? target : null;
}

/**
 * @param {object} options
 * @param {string[]} options.paths exact enrolled paths
 * @param {string} [options.prefix] the rewrite destination prefix
 * @param {(request: Request) => Promise<Response>} [options.upstream] fetch-compatible; defaults to global fetch
 * @param {(path: string, request: Request) => Promise<Response | null | undefined>} [options.loadPage]
 *   optional direct page source (e.g. a static file), called only for requests
 *   core.shouldOptimize accepts; null/undefined falls back to upstream. `path` is
 *   the enrolled path ("/" for the homepage: map it to "index.html" yourself).
 * @param {boolean} [options.decodedUpstream] true when upstream transparently decompresses
 *   bodies but keeps Content-Encoding (undici fetch does). Defaults to true only for global fetch.
 * @param {((event: object) => unknown) | object | null | false} [options.analytics] off by default: a
 *   function that receives each response event, or createAnalyticsCollector() options
 * @param {(promise: Promise<unknown>) => void} [options.waitUntil] keeps the function alive for
 *   an async analytics sink, e.g. Next's `after`
 */
export function createHandler({ paths, prefix = "/api/marque", upstream, loadPage, decodedUpstream, analytics, waitUntil } = {}) {
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === "string" && p.startsWith("/"))) {
    throw new TypeError("marque: createHandler needs a non-empty array of exact paths");
  }
  for (const path of paths) assertExactPath(path);
  if (typeof prefix !== "string" || !prefix.startsWith("/") || prefix.endsWith("/")) {
    throw new TypeError(`marque: bad prefix ${JSON.stringify(prefix)}`);
  }
  const enrolled = Object.freeze([...paths]);
  const fetchUpstream = upstream ?? ((request) => globalThis.fetch(request));
  const stripDecodedEncoding = decodedUpstream ?? upstream === undefined;
  const collectorOptions = analyticsOptions(analytics);
  const collector = collectorOptions && createAnalyticsCollector({ ...collectorOptions, paths: enrolled, adapter: "vercel" });

  // The request the reader actually made: original URL and headers, no bypass marker.
  function originalRequest(request, target) {
    const url = new URL(target, request.url);
    url.search = new URL(request.url).search;
    const headers = new Headers(request.headers);
    headers.delete(BYPASS_HEADER);
    return new Request(url, { method: request.method, headers });
  }

  // The self-fetch: same URL, credentials stripped, bypass marker set, never cached.
  function upstreamRequest(request, target) {
    const url = new URL(target, request.url);
    url.search = new URL(request.url).search;
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      if (!NEVER_FORWARD.has(name) && !name.startsWith("cf-access-") && !name.startsWith("x-middleware-")) headers.set(name, value);
    }
    headers.set(BYPASS_HEADER, "1");
    const init = { method: request.method, headers, cache: "no-store", redirect: "manual" };
    if (request.body && request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
      init.duplex = "half";
    }
    return new Request(url, init);
  }

  // undici decodes gzip/br but keeps the header; returning that as-is breaks clients.
  function clean(response) {
    if (!stripDecodedEncoding || !response.headers.has("content-encoding")) return response;
    const headers = new Headers(response.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  // loadPage serves only what Marque may optimize: the full core request check
  // (reader user-agent, plain GET, no query, none of core's unsafe headers, no
  // `Cache-Control: no-transform` and no malformed request Cache-Control) and no
  // `cf-access-*` header. Everything else (HEAD, POST, ?plan=team, Cookie, RSC,
  // Range, no-transform, a browser user-agent, ...) goes to the real app so it
  // gets the app's real answer. An upstream failure is recorded here, where its
  // cause is known; handle() records everything else.
  async function source(request, target, orig, passthroughOnly, tracker) {
    if (loadPage && !passthroughOnly && shouldOptimize(orig, enrolled) && !hasExtraCfAccess(request)) {
      // Its own copy: the caller may change it, and `orig` still decides eligibility.
      const page = await loadPage(target, originalRequest(request, target));
      if (page) return page;
    }
    try {
      return await fetchUpstream(upstreamRequest(request, target));
    } catch (error) {
      tracker?.recordError(error);
      throw error;
    }
  }

  async function handle(request) {
    // Loop guard: the handler never serves (or re-fetches for) its own subrequest.
    if (request.headers.has(BYPASS_HEADER)) return notFound("loop-blocked");
    const target = resolveTarget(request.url, prefix, enrolled);
    if (!target) return notFound("not-enrolled");

    const orig = originalRequest(request, target);
    // Null for anything not counted: analytics off, non-GET, non-reader, internal subrequest.
    const tracker = collector ? collector.startRequest(request, { path: target, waitUntil }) : null;
    try {
      return await respond(request, target, orig, tracker);
    } catch (error) {
      // loadPage threw, or a page source returned something that is not a usable Response.
      // The tracker emits once, so an upstream failure recorded by source() keeps its reason.
      tracker?.recordError(error, { reason: "adapter_error" });
      throw error;
    }
  }

  async function respond(request, target, orig, tracker) {
    const passthroughOnly =
      request.method !== "GET" || PASSTHROUGH_ONLY.some((h) => request.headers.has(h)) || hasExtraCfAccess(request);
    const response = await source(request, target, orig, passthroughOnly, tracker);
    if (passthroughOnly) {
      const final = clean(response);
      // Core names the reason. The fallback covers `cf-access-*` headers core does not list.
      tracker?.recordBypassResponse(final, orig, enrolled, { fallbackReason: "unsafe_request_header" });
      return final;
    }

    const result = await optimize(orig, response, enrolled, tracker ? { onDecision: tracker.observeDecision } : undefined);
    if (result === response) {
      const final = clean(response);
      tracker?.recordResponse(final, { rewritten: false });
      return final;
    }
    // Core already drops CDN cache headers; repeat it here so no Vercel layer can store the variant.
    result.headers.delete("vercel-cdn-cache-control");
    result.headers.delete("cdn-cache-control");
    // Cache-status headers describe the page the handler loaded (a prerendered
    // page arrives with `x-nextjs-cache: HIT`), not this never-stored variant.
    for (const name of CACHE_STATUS_HEADERS) result.headers.delete(name);
    result.headers.set("cache-control", "private, no-store");
    tracker?.recordResponse(result, { rewritten: true });
    return result;
  }

  const handlers = { GET: handle, HEAD: handle };
  for (const method of PASSTHROUGH_METHODS) handlers[method] = handle;
  return handlers;
}
