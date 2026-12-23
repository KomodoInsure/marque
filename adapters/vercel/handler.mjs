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
import { createCompactHtmlCache, isCompactHtmlCache } from "../../cache/index.mjs";
import { BYPASS_HEADER, CACHE_STATUS_HEADERS, FRAMEWORK_HEADERS, ROOT_SEGMENT, assertExactPath } from "./rewrites.mjs";

export { CACHE_STATUS_HEADERS, createCompactHtmlCache };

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

const PASSTHROUGH_METHODS = ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

// Cloudflare Access headers beyond the three core lists (any `cf-access-*`).
const hasExtraCfAccess = (request) => [...request.headers.keys()].some((h) => h.startsWith("cf-access-"));

/** The `analytics` option as collector options, or null when off. */
function analyticsOptions(analytics) {
  if (typeof analytics === "function") return { onEvent: analytics };
  return analytics !== null && typeof analytics === "object" ? analytics : null;
}

/**
 * The `cache` option as a cache, or null when off. A request with a framework
 * header is never optimized, so a page may name those headers in `Vary`. A cache
 * from another copy of `marque/cache` is used as it is, too.
 */
function compactCache(cache) {
  if (cache === undefined || cache === null || cache === false) return null;
  if (isCompactHtmlCache(cache)) return cache;
  const proto = typeof cache === "object" ? Object.getPrototypeOf(cache) : undefined;
  if (cache === true || proto === Object.prototype || proto === null) {
    return createCompactHtmlCache({ absentOnlyVaryHeaders: FRAMEWORK_HEADERS, ...(cache === true ? {} : cache) });
  }
  throw new TypeError("marque: cache must be false, true, an options object, or a cache instance");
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
 * @param {boolean | object | null} [options.cache] off by default. Keeps compact pages for as long as
 *   the page's own public Cache-Control allows: true in this instance's memory, or as
 *   createCompactHtmlCache() options or a cache made by it say. Options may name a `store` that
 *   instances share, `frontCache: true` for local copies which that store confirms before every use
 *   (it needs `validate()`), and a `version`, such as the deployment ID, so that a new deployment starts
 *   empty. Options, unlike a cache you make, get `absentOnlyVaryHeaders: FRAMEWORK_HEADERS` by default.
 *   When the store fails, requests go to the origin. Pages from `loadPage` are never cached.
 */
export function createHandler({ paths, prefix = "/api/marque", upstream, loadPage, decodedUpstream, analytics, waitUntil, cache } = {}) {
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
  const pageCache = compactCache(cache);

  // The request the reader actually made: original URL and headers, no bypass marker.
  function originalRequest(request, target) {
    const url = new URL(target, request.url);
    url.search = new URL(request.url).search;
    const headers = new Headers(request.headers);
    headers.delete(BYPASS_HEADER);
    return new Request(url, { method: request.method, headers });
  }

  // The self-fetch: same URL, credentials stripped, bypass marker set, never cached.
  // Only the compact cache overrides headers: `ifNoneMatch` is the entity-tag of a
  // page to revalidate, `acceptEncoding` replaces the reader's own value.
  function upstreamRequest(request, target, { ifNoneMatch = null, acceptEncoding = null } = {}) {
    const url = new URL(target, request.url);
    url.search = new URL(request.url).search;
    const headers = new Headers();
    for (const [name, value] of request.headers) {
      if (!NEVER_FORWARD.has(name) && !name.startsWith("cf-access-") && !name.startsWith("x-middleware-")) headers.set(name, value);
    }
    headers.set(BYPASS_HEADER, "1");
    if (ifNoneMatch !== null) headers.set("if-none-match", ifNoneMatch);
    if (acceptEncoding !== null) headers.set("accept-encoding", acceptEncoding);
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

  // An upstream failure is recorded here, where its cause is known; handle()
  // records everything else.
  async function selfFetch(createRequest, tracker) {
    try {
      return await fetchUpstream(createRequest());
    } catch (error) {
      tracker?.recordError(error);
      throw error;
    }
  }

  // Run core on a loaded page and clean up whichever response is served.
  async function rewrite(orig, response, onDecision) {
    const result = await optimize(orig, response, enrolled, onDecision ? { onDecision } : undefined);
    if (result === response) return { response: clean(response), rewritten: false };
    // Core already drops CDN cache headers; repeat it here so no Vercel layer can store the variant.
    result.headers.delete("vercel-cdn-cache-control");
    result.headers.delete("cdn-cache-control");
    // Cache-status headers describe the page the handler loaded (a prerendered
    // page arrives with `x-nextjs-cache: HIT`), not this never-stored variant.
    for (const name of CACHE_STATUS_HEADERS) result.headers.delete(name);
    result.headers.set("cache-control", "private, no-store");
    return { response: result, rewritten: true };
  }

  async function serve(orig, page, tracker) {
    const { response, rewritten } = await rewrite(orig, page, tracker?.observeDecision);
    tracker?.recordResponse(response, { rewritten });
    return response;
  }

  async function serveCached(request, target, orig, tracker) {
    const { response, rewritten, decision, htmlBytesBefore, htmlBytesAfter } = await pageCache.resolve({
      request: orig,
      fetchUpstream: ({ ifNoneMatch, acceptEncoding }) =>
        selfFetch(() => upstreamRequest(request, target, { ifNoneMatch, acceptEncoding }), tracker),
      transform: async (page) => {
        let decision = null;
        const result = await rewrite(orig, page, (snapshot) => { decision = snapshot; });
        return { ...result, decision };
      },
    });
    if (decision) tracker?.observeDecision(decision);
    tracker?.recordResponse(response, rewritten
      ? { rewritten, reason: decision?.reason ?? "optimized", htmlBytesBefore, htmlBytesAfter }
      : { rewritten });
    return response;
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
      // The tracker emits once, so an upstream failure recorded by selfFetch() keeps its reason.
      tracker?.recordError(error, { reason: "adapter_error" });
      throw error;
    }
  }

  async function respond(request, target, orig, tracker) {
    const passthroughOnly =
      request.method !== "GET" || PASSTHROUGH_ONLY.some((h) => request.headers.has(h)) || hasExtraCfAccess(request);
    if (passthroughOnly) {
      const final = clean(await selfFetch(() => upstreamRequest(request, target), tracker));
      // Core names the reason. The fallback covers `cf-access-*` headers core does not list.
      tracker?.recordBypassResponse(final, orig, enrolled, { fallbackReason: "unsafe_request_header" });
      return final;
    }

    // loadPage and the cache serve only what Marque may optimize: the full core
    // request check (reader user-agent, plain GET, no query, none of core's unsafe
    // headers, no `Cache-Control: no-transform` and no malformed request
    // Cache-Control) and no `cf-access-*` header. Everything else (HEAD, POST,
    // ?plan=team, Cookie, RSC, Range, no-transform, a browser user-agent, ...)
    // goes to the real app so it gets the app's real answer.
    if ((loadPage || pageCache) && shouldOptimize(orig, enrolled)) {
      // Its own copy: the caller may change it, and `orig` still decides eligibility.
      const page = loadPage && await loadPage(target, originalRequest(request, target));
      if (page) return serve(orig, page, tracker);
      if (pageCache) return serveCached(request, target, orig, tracker);
    }
    return serve(orig, await selfFetch(() => upstreamRequest(request, target), tracker), tracker);
  }

  const handlers = { GET: handle, HEAD: handle };
  for (const method of PASSTHROUGH_METHODS) handlers[method] = handle;
  return handlers;
}
