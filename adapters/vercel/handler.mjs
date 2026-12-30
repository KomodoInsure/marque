// Next.js App Router Route Handler (or plain Vercel Web-standard function) that
// serves Marque's optimized HTML for one enrolled path at a time.
//
//   // app/api/marque/[...path]/route.js
//   import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";
//   export const dynamic = "force-dynamic";
//   export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({ paths: ["/pricing", "/guides/migration"] });
//
// Standard Request/Response only. The HTML and Markdown work is core's: nothing here parses HTML.
import * as core from "../../core/index.mjs";
import { inspectRequestDelivery, optimize, prepareActions, UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";
import { prefersMarkdown as corePrefersMarkdown, rejectsMarkdown as coreRejectsMarkdown } from "../../core/negotiation.mjs";
import { CDN_CACHE_HEADERS, parseHtmlContentType } from "../../core/policy.mjs";
import { READER_FAMILIES } from "../../core/reader.mjs";
import { createActionExposureRecorder, createAnalyticsCollector, isReasonForResult } from "../../analytics/index.mjs";
import { createCompactHtmlCache, isCompactHtmlCache } from "../../cache/index.mjs";
import {
  NO_EVIDENCE, VERCEL_BOT_HEADERS, assertObservationOptions, assertSiteOrigin, computeProcessingUs, createServingEvidenceReader,
  hasCanonicalLinkHeader, hasConditionalHeader, mergeVaryHeader, normalizeRegion,
} from "./contracts.mjs";
import {
  BYPASS_HEADER, CACHE_STATUS_HEADERS, FRAMEWORK_HEADERS, ROOT_SEGMENT, assertExactPath, buildMarkdownResponseHeaders,
  extractHtmlMarkdownMetadata,
} from "./rewrites.mjs";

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
// anything computed per hop, such as what Vercel says about the client being a bot.
// The bypass header is set fresh on every self-fetch.
const NEVER_FORWARD = new Set([
  ...UNSAFE_REQUEST_HEADERS.filter((h) => !FORWARDED_UNSAFE.has(h)),
  ...INTERNAL_ROUTING_HEADERS,
  ...VERCEL_BOT_HEADERS,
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

// What core finds before it looks at the unsafe headers. A `cf-access-*` header it does not list must not hide that.
const BEFORE_UNSAFE_HEADER = new Set(["invalid_input", "method_not_get", "path_not_enrolled", "query_string"]);

/**
 * Why a request gets the original page, as its event may say it. A marque.response.v1 event has no name for
 * some of core's reasons, such as "interactive_agent", and would say "not_optimized": a request that names a
 * reader but is refused is a bypass. An agent observation has all of them.
 * @param {string | null} deliveryReason from core's inspectRequestDelivery()
 * @param {{ reader: string | null } | null | undefined} tracker
 * @param {boolean} [isCfAccess] whether the request has a `cf-access-*` header, which core lists only in part
 * @returns {string | null}
 */
export function bypassReason(deliveryReason, tracker, isCfAccess = false) {
  if (isCfAccess && !BEFORE_UNSAFE_HEADER.has(deliveryReason)) return "unsafe_request_header";
  if (tracker?.reader != null && !isReasonForResult(deliveryReason, "original")) return "request_bypass";
  return deliveryReason;
}

/**
 * The `cache` option as a cache, or null when off. A request with a framework
 * header is never optimized, so a page may name those headers in `Vary`. A cache
 * from another copy of `@komodoinsure/marque/cache` is used as it is, too. One that was made
 * without `markdown` is safe: Markdown requests never reach the cache.
 */
function compactCache(cache, markdown, markdownForReaders = false) {
  if (cache === undefined || cache === null || cache === false) return null;
  if (isCompactHtmlCache(cache)) return cache;
  const proto = typeof cache === "object" ? Object.getPrototypeOf(cache) : undefined;
  if (cache === true || proto === Object.prototype || proto === null) {
    return createCompactHtmlCache({
      absentOnlyVaryHeaders: FRAMEWORK_HEADERS,
      ...(cache === true ? {} : cache),
      ...(markdown ? { markdown: true } : {}),
      ...(markdown && markdownForReaders ? { markdownForReaders: true } : {}),
    });
  }
  throw new TypeError("marque: cache must be false, true, an options object, or a cache instance");
}

// ---------------------------------------------------------------- markdown and metrics

/** What `read` returns, or undefined: a clock, region or negotiation that fails never costs a reader the page. */
function attempt(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const monotonicNow = () => globalThis.performance?.now?.();
/** Where this function runs, by the platform's own variable. A request header could say anything. */
const vercelRegion = () => globalThis.process?.env?.VERCEL_REGION;

/** The format of an answer Marque did not rewrite: "html" when it is declared as HTML, else null. */
export const originalFormat = (response) =>
  (attempt(() => parseHtmlContentType(response.headers.get("content-type"))) ? "html" : null);

/** The stopwatch of a request nobody measures. It never reads the clock. */
const IDLE_STOPWATCH = Object.freeze({ resume() {}, pause() {}, us: () => null });

/** Adds up the time Marque itself works on one request. It is paused during every wait for something else. */
function createStopwatch(nowMs) {
  let totalMs = 0;
  let startedMs = null; // null while paused
  let isBroken = false; // one bad reading makes the whole time unknown, never a guess
  const readClock = () => {
    const value = attempt(nowMs);
    return Number.isFinite(value) ? value : NaN;
  };
  const addSegment = (fromMs, toMs) => {
    if (toMs >= fromMs) totalMs += toMs - fromMs; // false for NaN
    else isBroken = true;
  };
  const pause = () => {
    if (startedMs === null) return;
    addSegment(startedMs, readClock());
    startedMs = null;
  };
  return {
    resume() {
      startedMs ??= readClock();
    },
    pause,
    /** Stop, and return the total in whole microseconds, or null when the clock was unusable. */
    us() {
      pause();
      return isBroken ? null : computeProcessingUs(0, totalMs);
    },
  };
}

/**
 * The headers core.optimize() removes from a page it rewrites. A page it leaves alone keeps them all, and
 * none of them describes that page's Markdown. Core does not export its list; vercel.test.mjs compares the two.
 */
const STALE_HEADERS = Object.freeze([
  "content-length", "content-encoding", "etag", "last-modified", "accept-ranges", "content-md5", "digest", "content-digest",
  "repr-digest", ...CDN_CACHE_HEADERS, "expires", "age", "cf-cache-status", "pragma",
]);

/** Drop a body nobody will read. Not awaited: a branch of a tee settles only with the other one. */
const release = (response) => { response.body?.cancel?.()?.catch?.(() => {}); };

const isLoopbackHost = (hostname) =>
  hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";

/**
 * The `actions` option, checked. Core checks the actions themselves; what it cannot know is where they are published
 * and which path is Marque's own. No message repeats a configured value.
 * @param {unknown} actions as for createHandler()
 * @param {{ paths?: string[], origin: string | null, reservedPath?: string }} site the enrolled paths, the checked
 *   `siteOrigin`, and the path below which this adapter answers itself
 * @returns {object} core's prepared actions, to be handed to core as they are
 * @throws {TypeError}
 */
function prepareSiteActions(actions, { paths, origin, reservedPath }) {
  const prepared = prepareActions(actions, { paths });
  if (prepared.actions.length === 0) return prepared;
  if (origin === null) throw new TypeError("marque: siteOrigin is required when actions are configured");
  const { protocol, hostname } = new URL(origin);
  if (protocol !== "https:" && !isLoopbackHost(hostname)) {
    throw new TypeError("marque: siteOrigin must use https when actions are configured, except on a loopback host");
  }
  for (const { endpoint } of prepared.actions) {
    const encoded = new URL(endpoint, origin).pathname;
    const pathname = attempt(() => decodeURIComponent(encoded)) ?? encoded; // however it is spelled
    if (reservedPath !== undefined && (pathname === reservedPath || pathname.startsWith(`${reservedPath}/`))) {
      throw new TypeError("marque: an action's endpoint must not be under the path reserved for Marque itself");
    }
  }
  return prepared;
}

/**
 * What records the exposures of a site's actions, or null when `analytics` is off, takes no such events, or no
 * action has an alias. The adapter's own option replaces the one in `analytics`, also when it is empty.
 * @param {object | null} collectorOptions the `analytics` option as collector options
 * @param {object | Map<string, string> | undefined} actionIds
 * @param {string[]} paths
 */
export const exposureRecorder = (collectorOptions, actionIds, paths) => collectorOptions &&
  createActionExposureRecorder({ ...collectorOptions, actionIds: actionIds !== undefined ? actionIds : collectorOptions.actionIds, paths, adapter: "vercel" });

/** With `markdown` on, every version of a page says that the reader and its Accept header chose it. */
const varyOnAccept = (headers) => headers.set("vary", mergeVaryHeader(headers.get("vary"), ["User-Agent", "Accept"]));

/**
 * What the opt-in `markdown`, `metrics`, `observeAgents` and `actions` options do, for createHandler() and for
 * createMiddleware(). With all of them off, every response and event is exactly what it is without them.
 * @param {object} options as for createHandler(). With `actions`, `reservedPath` is the path the adapter keeps for itself
 * @throws {TypeError} on invalid options
 */
export function createServingExtras({
  markdown = false, markdownForReaders = false, metrics = false, observeAgents = false, siteOrigin = null, nowMs, readRegion, htmlToMarkdown, prefersMarkdown,
  actions, paths, reservedPath,
} = {}) {
  for (const [name, value] of Object.entries({ markdown, markdownForReaders, metrics, observeAgents })) {
    if (typeof value !== "boolean") throw new TypeError(`marque: ${name} must be true or false`);
  }
  const forReaders = markdown && markdownForReaders;
  const origin = assertSiteOrigin(siteOrigin);
  const preparedActions = prepareSiteActions(actions, { paths, origin, reservedPath });
  const configuredActionPaths = new Set(preparedActions.actions.map((action) => action.path));
  const convert = htmlToMarkdown ?? core.htmlToMarkdown;
  const prefers = prefersMarkdown ?? corePrefersMarkdown;

  /**
   * A page's HTML as Markdown in UTF-8, or why there is none, in core's own words.
   * @param {string} html
   * @param {string} path the page's own
   * @param {number} limitBytes what the Markdown must be smaller than
   * @param {string} [originalHtml] what core made `html` from, unless it is still the original
   * @returns {Promise<{ bytes: Uint8Array } | { reason: "markdown_unavailable" | "no_change" }>}
   */
  async function convertHtml(html, path, limitBytes, originalHtml) {
    try {
      const text = await convert(html, { url: origin === null ? undefined : new URL(path, origin).href, originalHtml });
      if (typeof text !== "string" || text.trim() === "" || text.includes("\0") || !text.isWellFormed()) return { reason: "markdown_unavailable" };
      const bytes = new TextEncoder().encode(text);
      return bytes.byteLength < limitBytes ? { bytes } : { reason: "no_change" };
    } catch {
      return { reason: "markdown_unavailable" };
    }
  }

  /** The Markdown answer for a page, from `headers` and what the page's own `<head>` says. */
  function markdownResponse(bytes, { html, path, statusText, headers: own, bytesBefore }) {
    const metadata = extractHtmlMarkdownMetadata(html, { enrolledPath: path, siteOrigin: origin });
    const headers = new Headers(buildMarkdownResponseHeaders(Object.fromEntries(own), metadata));
    headers.set("content-type", "text/markdown; charset=utf-8");
    headers.set("cache-control", "private, no-store");
    headers.set("x-content-type-options", "nosniff");
    return {
      response: new Response(bytes, { status: 200, statusText, headers }),
      format: "markdown",
      // Core's own reason and sizes are about the HTML: for a page it left alone, that nothing changed.
      facts: { reason: "optimized", htmlBytesBefore: bytesBefore, htmlBytesAfter: bytes.byteLength },
    };
  }

  /**
   * A page with nothing left to remove as Markdown, or null when it does not convert or is no smaller than
   * both versions of the HTML. The page keeps its own body, so that it can still answer.
   * @param {Response} page
   * @param {() => Headers} readHeaders the headers of the answer, but for what Markdown itself needs
   * @param {{ path: string, bytesBefore: number, bytesAfter: number, originalHtml?: string }} about the page's own
   *   path, core's sizes, and what core made the page from, unless it is still the original
   * @returns {Promise<{ response: Response, format: "markdown", facts: object } | null>}
   */
  async function toMarkdown(page, readHeaders, { path, bytesBefore, bytesAfter, originalHtml }) {
    try {
      const html = await page.clone().text();
      const { bytes } = await convertHtml(html, path, Math.min(bytesBefore, bytesAfter), originalHtml);
      if (!bytes) return null;
      return markdownResponse(bytes, { html, path, statusText: page.statusText, headers: readHeaders(), bytesBefore });
    } catch {
      return null; // the HTML answers
    }
  }

  /** The headers of a page core left alone, as they are on one it rewrites. */
  function rewrittenHeaders(page, finishHeaders) {
    const headers = new Headers(page.headers);
    for (const name of STALE_HEADERS) headers.delete(name);
    finishHeaders(headers);
    varyOnAccept(headers);
    return headers;
  }

  /**
   * core.optimize(), with its decision, and with the wait for the body left out of the measured time: core
   * says when it has the whole body. It gives up on a binary or oversized one before the end, and so does this.
   * The stopwatch is running when it returns.
   * @param {object} [coreOptions] more options for core, such as the evidence it is to judge the request by
   * @returns {Promise<{ response: Response, rewritten: boolean, decision: object | null, originalHtml?: string }>}
   *   `response` is `page` itself, with its body still readable, unless `rewritten`. With `markdown` on, a page
   *   rewritten as compact HTML comes with its original text, which says which of its forms are hidden. When
   *   `coreOptions` has core make the Markdown itself, core reads that text itself, and there is none here
   */
  async function optimizePage(request, page, paths, stopwatch, coreOptions) {
    let decision = null;
    let originalHtml;
    const options = { ...coreOptions, onDecision: (snapshot) => { decision = snapshot; } };
    if (markdown && !coreOptions?.markdown) options.onOriginalHtml = (html) => { originalHtml = html; };
    if (stopwatch !== IDLE_STOPWATCH) options.onProcessingStart = () => { stopwatch.resume(); };
    stopwatch.pause();
    try {
      const response = await optimize(request, page, paths, options);
      return { response, rewritten: response !== page, decision, originalHtml };
    } finally {
      stopwatch.resume(); // does nothing if core already said that it has the body
    }
  }

  /**
   * The whole answer from core, but for the headers only Vercel needs. `coreOptions` says which formats core may
   * choose from: with `markdown` it can be either, and without it compact HTML.
   */
  async function versionByCore(request, page, paths, stopwatch, { path, evidence, finishHeaders }, coreOptions) {
    // Core names only a canonical URL that the page declares. A reader's Markdown also gets the page's own URL
    // when there is none, and so must this. Only the original HTML tells the two cases apart.
    const copy = origin === null || !coreOptions.markdown ? null : attempt(() => page.clone());
    const { response, rewritten, decision } = await optimizePage(request, page, paths, stopwatch, {
      ...evidence, ...coreOptions, url: origin === null ? null : new URL(path, origin).href,
    });
    if (!rewritten) {
      if (copy) release(copy);
      return { served: null, decision };
    }
    finishHeaders(response.headers);
    const format = decision.format ?? "html"; // core names it only when it was given a choice
    if (copy && format === "markdown" && !hasCanonicalLinkHeader(response.headers.get("link"))) {
      try {
        const { canonicalUrl, ambiguousCanonical } = extractHtmlMarkdownMetadata(await copy.text(), { enrolledPath: path, siteOrigin: origin });
        const { link } = buildMarkdownResponseHeaders({ link: response.headers.get("link") ?? undefined }, { canonicalUrl, ambiguousCanonical });
        if (link) response.headers.set("link", link);
      } catch {
        // The Markdown is good without it.
      }
    } else if (copy) release(copy);
    return {
      served: { response, format, facts: { reason: "optimized", htmlBytesBefore: decision.bytesBefore, htmlBytesAfter: decision.bytesAfter } },
      decision,
    };
  }

  /** representMarkdownOnly() with core's own converter. */
  const markdownByCore = (request, page, paths, stopwatch, about) =>
    versionByCore(request, page, paths, stopwatch, about, { markdown: true, markdownByAccept: true });

  /** The request for core, which knows only its own prefersMarkdown(), when the site's says yes and core's would not. */
  function askingForMarkdown(request) {
    if (corePrefersMarkdown(request.headers.get("accept"))) return request;
    const headers = new Headers(request.headers);
    headers.set("accept", "text/markdown");
    return new Request(request.url, { method: request.method, headers });
  }

  /**
   * representMarkdownOnly() with the site's own converter, which core cannot call. The request is already
   * accepted, so core is asked about the page alone, as for a reader. It works on a copy, and the compact
   * HTML it makes is only ever the converter's input, as it is for readers: it never leaves this function.
   */
  async function markdownByConverter(request, page, paths, stopwatch, { path, finishHeaders }) {
    const asReader = new Request(request.url, { headers: { "user-agent": READER_FAMILIES[0] } });
    const copy = attempt(() => page.clone()) ?? page; // core refuses a page that cannot be copied, too
    const { response, rewritten, decision, originalHtml } = await optimizePage(asReader, copy, paths, stopwatch);
    if (!rewritten && decision?.reason !== "no_change") {
      if (copy !== page) release(copy);
      return { served: null, decision };
    }
    const { bytesBefore } = decision;
    const failed = (reason) =>
      ({ served: null, decision: { outcome: reason === "no_change" ? "unchanged" : "fallback", reason, bytesBefore, bytesAfter: bytesBefore } });
    try {
      const html = await response.text();
      // This client cannot have the compact HTML, so Markdown only has to be smaller than the original.
      const { bytes, reason } = await convertHtml(html, path, bytesBefore, originalHtml);
      if (!bytes) return failed(reason);
      const served = markdownResponse(bytes, { html, path, statusText: page.statusText, headers: rewrittenHeaders(page, finishHeaders), bytesBefore });
      release(page);
      return { served, decision };
    } catch {
      return failed("markdown_unavailable");
    }
  }

  return {
    /** Whether this request asks for Markdown. Ask only about one core accepts: no other is ever converted. */
    wantsMarkdown: (request, isReader = false) => {
      if (!markdown) return false;
      const accept = attempt(() => request.headers.get("accept"));
      if (isReader && forReaders) return coreRejectsMarkdown(accept) === false;
      return attempt(() => prefers(accept)) === true;
    },

    /** Paused, for one request. `tracker` is null for a request that is not counted, and then nothing is timed. */
    createStopwatch: (tracker) => (metrics && tracker ? createStopwatch(nowMs ?? monotonicNow) : IDLE_STOPWATCH),

    optimizePage,

    /**
     * The version of a compact page to send. With `markdown` on, both versions vary on Accept, and a page
     * that has no usable Markdown keeps its compact HTML.
     * @param {Response} compact a rewritten response with its final headers
     * @param {{ path: string, decision: { bytesBefore: number, bytesAfter: number } | null, originalHtml?: string }} [markdownOf]
     *   the page's own path, and what optimizePage() returned, for a request that wants Markdown
     * @returns {Promise<{ response: Response, format: "html" | "markdown", facts: object }>} `facts` holds the
     *   event's reason and byte counts where core's own decision does not have them
     */
    async represent(compact, markdownOf) {
      const asHtml = { response: compact, format: "html", facts: {} };
      if (!markdown) return asHtml;
      varyOnAccept(compact.headers);
      if (!markdownOf) return asHtml;
      const { path, decision, originalHtml } = markdownOf;
      const converted = await toMarkdown(compact, () => compact.headers, { path, ...decision, originalHtml });
      if (converted === null) return asHtml;
      release(compact);
      return converted;
    },

    /**
     * The Markdown of a page in which core found nothing to remove, or null when the original answers, with
     * its body and headers untouched. "no_change" is the last thing core says, after it has checked the
     * request, the response and the whole page. After any other answer the page is never converted.
     * Core has read that page to its end, so its body is already here and reading it again waits for nothing.
     * @param {{ response: Response, decision: object | null }} unchanged what optimizePage() returned for a
     *   request that wants Markdown
     * @param {{ path: string, finishHeaders: (headers: Headers) => void }} options the page's own path, and
     *   what the adapter does to the headers of every page that core rewrites
     * @returns {Promise<{ response: Response, format: "markdown", facts: object } | null>} as for represent()
     */
    async representUnchanged({ response: page, decision }, { path, finishHeaders }) {
      if (!markdown || decision?.outcome !== "unchanged" || decision.reason !== "no_change") return null;
      const converted = await toMarkdown(page, () => rewrittenHeaders(page, finishHeaders), { path, ...decision });
      if (converted === null) return null;
      release(page);
      return converted;
    },

    /**
     * The Markdown of a page for a client that asks for it and is not a reader (core's "markdown_only"), or
     * null when the original answers. Never compact HTML. Like optimizePage(), it leaves the stopwatch running.
     * @param {Request} request one that core allows Markdown
     * @param {Response} page still readable when `served` is null
     * @param {string[]} paths
     * @param {object} stopwatch
     * @param {{ path: string, evidence?: object, finishHeaders: (headers: Headers) => void }} options the page's own
     *   path, the evidence core is to judge the request by, and what the adapter does to the headers of every
     *   page that is rewritten. That must not replace `Link` or `X-Robots-Tag`
     * @returns {Promise<{ served: { response: Response, format: "markdown", facts: object } | null, decision: object | null }>}
     */
    representMarkdownOnly: (...args) => (convert === core.htmlToMarkdown ? markdownByCore : markdownByConverter)(...args),

    /** Whether the site configured an action for exactly this enrolled path. */
    hasActions: (path) => configuredActionPaths.has(path),

    /**
     * The version of a page with a configured action, for any client core accepts, or null when the original
     * answers. Core puts the action in and chooses the format in one step, because only core knows whether a version
     * still has the action: nothing here may convert a page again, also not the site's own `htmlToMarkdown`. It
     * leaves the stopwatch running, as optimizePage() does.
     * @param {Request} request
     * @param {Response} page still readable when `served` is null
     * @param {string[]} paths
     * @param {object} stopwatch
     * @param {{ path: string, evidence?: object, isReader: boolean, wantsMarkdown: boolean, finishHeaders: (headers: Headers) => void, onActionDelivery?: (delivery: object) => void }} options
     *   as for representMarkdownOnly(). A client that is not a reader never gets compact HTML. Core calls
     *   `onActionDelivery` for each configured action it added to the version it returns
     * @returns {Promise<{ served: { response: Response, format: "html" | "markdown", facts: object } | null, decision: object | null }>}
     */
    async representWithActions(request, page, paths, stopwatch, { isReader, wantsMarkdown, onActionDelivery, ...about }) {
      const coreRequest = wantsMarkdown ? askingForMarkdown(request) : request;
      const version = await versionByCore(coreRequest, page, paths, stopwatch, about, {
        actions: preparedActions, ...(wantsMarkdown ? { markdown: true } : {}), ...(isReader && forReaders ? { markdownForReaders: true } : {}), ...(isReader ? {} : { markdownByAccept: true }),
        ...(onActionDelivery ? { onActionDelivery } : {}),
      });
      if (markdown && version.served) varyOnAccept(version.served.response.headers);
      return version;
    },

    /**
     * The event fields the options add, none without them. Stops the clock, so call it last: what the
     * analytics sink does is not Marque's serving time. Nothing is compressed here, so nothing is claimed.
     */
    eventFields(format, stopwatch) {
      if (!metrics) return markdown || observeAgents ? { format } : {};
      return {
        format,
        processingUs: stopwatch.us(),
        region: normalizeRegion(attempt(readRegion ?? vercelRegion)),
        compression: null,
        compressedBytesBefore: null,
        compressedBytesAfter: null,
      };
    },
  };
}

// ---------------------------------------------------------------- handler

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
 *   core.inspectRequestDelivery accepts that are not conditional; null/undefined falls back to
 *   upstream, and so does a request with If-Match, If-None-Match, If-Modified-Since or
 *   If-Unmodified-Since, which only the app can answer. `path` is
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
 * @param {boolean} [options.markdown] off by default: answer a reader whose Accept header prefers Markdown
 *   with the compact page as Markdown, and send `Accept` in `Vary` with every rewritten response. A page
 *   that does not convert, or gets no smaller, is served as compact HTML, or as it is when there was nothing
 *   to remove. The cache holds HTML only, so each Markdown answer loads the page again.
 * @param {boolean} [options.markdownForReaders] off by default, and nothing without `markdown`: serve Markdown
 *   directly to the three named readers even when Accept does not ask for it, unless Accept explicitly refuses
 *   it (`q=0`) or is malformed. Never applies to browsers, crawlers or unnamed `markdownByAccept` clients
 * @param {boolean} [options.markdownByAccept] off by default, and nothing without `markdown`: also answer other
 *   clients whose Accept header prefers Markdown, unless they may be a browser or a crawler. They get Markdown
 *   or the original page, never compact HTML, and never touch the cache. marqueRewrites() needs it too
 * @param {boolean} [options.observeAgents] off by default: analytics events also say which agent made the request,
 *   and other known agents and clients that ask for Markdown get marque.agent_observation.v1 events. No response
 *   changes, and it does nothing without `analytics`. marqueRewrites() needs it too
 * @param {boolean} [options.trustVercelVerifiedBot] off by default, and nothing without `observeAgents`: believe
 *   Vercel's own verified-bot request headers. Only for a deployment where Vercel sets them: anywhere else a
 *   client can. A verified identity can only have a request refused; it never gets one a rewritten page
 * @param {((request: Request) => object | undefined) | null} [options.getAgentEvidence] none by default:
 *   trusted evidence about a request's agent, as core's classifyAgent() takes it, never copied from headers a client
 *   can write. Synchronous, and asked once for each GET, with the public URL. It is used whatever the other options
 *   say, and can only have a request refused: it never gets one a rewritten page. Events use it too, unless
 *   `analytics` has a `getAgentEvidence` of its own, which is for events alone and never changes a response.
 *   A `verifySignature` in it runs at most once for each request. When the function throws or returns a promise,
 *   `markdownByAccept` is off for that request, and named readers are served as always
 * @param {boolean} [options.metrics] off by default: analytics events also say the format, the time Marque
 *   itself took, and the region it ran in. No response changes, and it does nothing without `analytics`.
 *   Waiting for the page, the cache and the analytics sink is not counted
 * @param {string | null} [options.siteOrigin] the site's public origin, such as "https://example.com". Links in
 *   Markdown are resolved against it, and never against the request's own host. Without it, relative links
 *   stay relative, and a page that does not name an absolute canonical URL gets no canonical `Link`
 * @param {() => number | undefined} [options.nowMs] a monotonic clock in milliseconds, for `metrics`
 * @param {() => string | undefined} [options.readRegion] for `metrics`; defaults to the VERCEL_REGION variable
 * @param {(html: string, options: { url?: string, originalHtml?: string }) => string | null} [options.htmlToMarkdown] defaults to core's
 * @param {(accept: string | null) => boolean} [options.prefersMarkdown] defaults to core's
 * @param {object[]} [options.actions] none by default: read-only GET actions of the site's own that its pages do not
 *   show as a form, each for one enrolled path, as core's prepareActions() takes them. They are added to that page's
 *   compact HTML and Markdown when the result is still smaller than the original. Needs `siteOrigin`, also without
 *   `markdown`. Marque never calls an endpoint. A page with an action never uses the cache or `htmlToMarkdown`
 * @param {Record<string, string> | Map<string, string>} [options.actionIds] none by default, and nothing without
 *   `actions` and `analytics`: an alias for an action by its endpoint path, such as
 *   `{ "/api/availability": "check_stock" }`. Each of these actions in a page that is served then adds one
 *   marque.action.v1 `exposure` event with the alias, never the endpoint. Replaces `analytics.actionIds`, and
 *   ignores invalid entries
 */
export function createHandler({
  paths, prefix = "/api/marque", upstream, loadPage, decodedUpstream, analytics, waitUntil, cache,
  markdown = false, markdownForReaders = false, markdownByAccept = false, observeAgents = false, trustVercelVerifiedBot = false,
  getAgentEvidence = null, metrics = false, siteOrigin = null, nowMs, readRegion, htmlToMarkdown, prefersMarkdown, actions, actionIds,
} = {}) {
  if (!Array.isArray(paths) || paths.length === 0 || !paths.every((p) => typeof p === "string" && p.startsWith("/"))) {
    throw new TypeError("marque: createHandler needs a non-empty array of exact paths");
  }
  for (const path of paths) assertExactPath(path);
  if (typeof prefix !== "string" || !prefix.startsWith("/") || prefix.endsWith("/")) {
    throw new TypeError(`marque: bad prefix ${JSON.stringify(prefix)}`);
  }
  const active = assertObservationOptions({ markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot });
  const extras = createServingExtras({
    markdown, markdownForReaders, metrics, observeAgents, siteOrigin, nowMs, readRegion, htmlToMarkdown, prefersMarkdown, actions, paths, reservedPath: prefix,
  });
  const readEvidence = createServingEvidenceReader({ getAgentEvidence, trustVercelVerifiedBot: active.trustVercelVerifiedBot });
  const enrolled = Object.freeze([...paths]);
  const fetchUpstream = upstream ?? ((request) => globalThis.fetch(request));
  const stripDecodedEncoding = decodedUpstream ?? upstream === undefined;
  const collectorOptions = analyticsOptions(analytics);
  const collector = collectorOptions && createAnalyticsCollector({ ...collectorOptions, paths: enrolled, adapter: "vercel", observeAgents });
  const exposures = exposureRecorder(collectorOptions, actionIds, enrolled);
  // Each event gets the evidence its request was judged by, unless the analytics has a source of its own.
  const hasAnalyticsEvidence = observeAgents && typeof collectorOptions?.getAgentEvidence === "function";
  const sharesEvidence = observeAgents && readEvidence !== null && !hasAnalyticsEvidence;
  const pageCache = compactCache(cache, markdown, markdownForReaders);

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

  // The page as the app sends it. An upstream failure is recorded here, where its
  // cause is known; handle() records everything else. The stopwatch is paused after it.
  async function selfFetch({ request, target, tracker, stopwatch }, overrides) {
    try {
      stopwatch.resume();
      const subrequest = upstreamRequest(request, target, overrides);
      stopwatch.pause();
      return await fetchUpstream(subrequest);
    } catch (error) {
      tracker?.recordError(error, extras.eventFields(null, stopwatch));
      throw error;
    }
  }

  /** The final headers of a page Marque changed, from the ones core left on it. */
  function finishHeaders(headers) {
    // Core already drops CDN cache headers; repeat it here so no Vercel layer can store the variant.
    headers.delete("vercel-cdn-cache-control");
    headers.delete("cdn-cache-control");
    // Cache-status headers describe the page the handler loaded (a prerendered
    // page arrives with `x-nextjs-cache: HIT`), not this never-stored variant.
    for (const name of CACHE_STATUS_HEADERS) headers.delete(name);
    headers.set("cache-control", "private, no-store");
  }

  // Run core on a loaded page and clean up whichever response is served. With `wantsMarkdown`, `served` is the
  // Markdown of a page that core left as it was, if it has any: that must be made before clean() takes the body.
  async function rewrite({ orig, target, evidence, stopwatch }, page, wantsMarkdown = false) {
    try {
      const optimized = await extras.optimizePage(orig, page, enrolled, stopwatch, evidence);
      const { response, rewritten, decision, originalHtml } = optimized;
      if (rewritten) {
        finishHeaders(response.headers);
        return { response, rewritten, decision, originalHtml };
      }
      const served = wantsMarkdown ? await extras.representUnchanged(optimized, { path: target, finishHeaders }) : null;
      return served === null ? { response: clean(response), rewritten, decision } : { served, rewritten, decision };
    } finally {
      stopwatch.pause(); // what the cache does next, also after an error, is not timed
    }
  }

  async function serve(visit, page, wantsMarkdown) {
    const { target, tracker, stopwatch } = visit;
    const { response, rewritten, decision, originalHtml, served: unchanged } = await rewrite(visit, page, wantsMarkdown);
    if (decision) tracker?.observeDecision(decision);
    stopwatch.resume();
    if (!rewritten && !unchanged) {
      tracker?.recordResponse(response, { rewritten, ...extras.eventFields(originalFormat(response), stopwatch) });
      return response;
    }
    const served = unchanged ?? await extras.represent(response, wantsMarkdown ? { path: target, decision, originalHtml } : undefined);
    tracker?.recordResponse(served.response, { rewritten: true, ...served.facts, ...extras.eventFields(served.format, stopwatch) });
    return served.response;
  }

  /**
   * The answer that `represent` makes in one step, or the page as it is: representMarkdownOnly() for a client that is
   * not a reader but asks for Markdown, and representWithActions() for every client of a page with an action.
   */
  async function serveVersion({ orig, target, evidence, tracker, stopwatch }, page, represent, client) {
    const delivered = [];
    const { served, decision } = await represent(orig, page, enrolled, stopwatch, {
      path: target, evidence, finishHeaders, ...client, ...(exposures ? { onActionDelivery: (delivery) => { delivered.push(delivery); } } : {}),
    });
    if (decision) tracker?.observeDecision(decision);
    if (served === null) {
      const response = clean(page);
      tracker?.recordResponse(response, { rewritten: false, ...extras.eventFields(originalFormat(response), stopwatch) });
      return response;
    }
    const event = tracker?.recordResponse(served.response, { rewritten: true, ...served.facts, ...extras.eventFields(served.format, stopwatch) });
    if (delivered.length > 0) exposures.record(orig, delivered, { path: target, event, waitUntil });
    return served.response;
  }

  /** The app's own answer to a request Marque leaves alone. */
  async function serveOriginal(visit, reason) {
    const { orig, tracker, stopwatch } = visit;
    const page = await selfFetch(visit);
    stopwatch.resume();
    const final = clean(page);
    tracker?.recordBypassResponse(final, orig, enrolled, { reason, ...extras.eventFields(originalFormat(final), stopwatch) });
    return final;
  }

  // HTML, for readers only: any other client, and any request for Markdown, must neither read, replace nor
  // revoke what the cache holds.
  async function serveCached(visit) {
    const { orig, tracker, stopwatch } = visit;
    const { response, rewritten, decision, htmlBytesBefore, htmlBytesAfter } = await pageCache.resolve({
      request: orig,
      fetchUpstream: ({ ifNoneMatch, acceptEncoding }) => selfFetch(visit, { ifNoneMatch, acceptEncoding }),
      transform: (page) => rewrite(visit, page),
    });
    stopwatch.resume();
    if (decision) tracker?.observeDecision(decision);
    if (!rewritten) {
      tracker?.recordResponse(response, { rewritten, ...extras.eventFields(originalFormat(response), stopwatch) });
      return response;
    }
    // A page stored without `markdown` does not say yet that it varies on Accept.
    const served = await extras.represent(response);
    tracker?.recordResponse(served.response, {
      rewritten, reason: decision?.reason ?? "optimized", htmlBytesBefore, htmlBytesAfter, ...extras.eventFields(served.format, stopwatch),
    });
    return served.response;
  }

  async function handle(request) {
    // Loop guard: the handler never serves (or re-fetches for) its own subrequest.
    if (request.headers.has(BYPASS_HEADER)) return notFound("loop-blocked");
    const target = resolveTarget(request.url, prefix, enrolled);
    if (!target) return notFound("not-enrolled");

    const orig = originalRequest(request, target);
    const evidenceState = readEvidence && request.method === "GET" ? readEvidence(orig) : NO_EVIDENCE;
    // Null for anything not counted: analytics off, non-GET, internal subrequest, and a client that is not a
    // reader or, with `observeAgents`, not a known agent and not asking for Markdown.
    const tracker = collector
      // The analytics' own function gets a copy: `orig` still decides what is served.
      ? collector.startRequest(hasAnalyticsEvidence ? originalRequest(request, target) : orig, {
        path: target, waitUntil, ...(sharesEvidence ? { agentEvidence: evidenceState.analytics ?? null } : {}),
      })
      : null;
    const stopwatch = extras.createStopwatch(tracker);
    try {
      return await respond({ request, target, orig, evidence: evidenceState.serving, evidenceFailed: evidenceState.failed, tracker, stopwatch });
    } catch (error) {
      // loadPage threw, or a page source returned something that is not a usable Response.
      // The tracker emits once, so an upstream failure recorded by selfFetch() keeps its reason.
      tracker?.recordError(error, { reason: "adapter_error", ...extras.eventFields(null, stopwatch) });
      throw error;
    }
  }

  async function respond(visit) {
    const { request, target, orig, evidence, evidenceFailed, tracker, stopwatch } = visit;
    stopwatch.resume();
    // When the site's own function failed nobody knows who is asking, so only named readers are served.
    const allowMarkdownByAccept = active.markdownByAccept && !evidenceFailed;
    // Core only ever refuses a request because of the evidence.
    const delivery = inspectRequestDelivery(orig, enrolled, { ...evidence, markdown, markdownByAccept: allowMarkdownByAccept });
    const isCfAccess = hasExtraCfAccess(request);
    const passthroughOnly = request.method !== "GET" || PASSTHROUGH_ONLY.some((h) => request.headers.has(h)) || isCfAccess;

    // loadPage and the cache serve only what Marque may optimize: the full core
    // request check (reader user-agent or an accepted wish for Markdown, plain GET,
    // no query, none of core's unsafe headers, no `Cache-Control: no-transform` and
    // no malformed request Cache-Control) and no `cf-access-*` header. Everything
    // else (HEAD, POST, ?plan=team, Cookie, RSC, Range, no-transform, a browser or
    // crawler user-agent, ...) goes to the real app so it gets the app's real answer.
    if (passthroughOnly || !delivery.ok) return serveOriginal(visit, bypassReason(delivery.reason, tracker, isCfAccess));
    const isReader = delivery.mode === "reader";
    const wantsMarkdown = extras.wantsMarkdown(orig, isReader);
    // Core says that it does, but a site's own `prefersMarkdown` has the last word.
    if (!isReader && !wantsMarkdown) return serveOriginal(visit, "markdown_not_preferred");
    stopwatch.pause();

    const hasActions = extras.hasActions(target);
    const serveLoaded = (page) => {
      if (hasActions) return serveVersion(visit, page, extras.representWithActions, { isReader, wantsMarkdown });
      return isReader ? serve(visit, page, wantsMarkdown) : serveVersion(visit, page, extras.representMarkdownOnly);
    };
    // A page from loadPage is not compared with the client's validators, so a conditional request skips it:
    // the app gets the condition, and its 304 or 412 comes back as it is. A 200 is optimized as always.
    // The request is its own copy: the caller may change it, and `orig` still decides eligibility.
    const page = loadPage && !hasConditionalHeader(orig) && await loadPage(target, originalRequest(request, target));
    if (page) return serveLoaded(page);
    // The cache's key does not say which actions a page was made with, so a page with one never gets there.
    if (pageCache && isReader && !wantsMarkdown && !hasActions) return serveCached(visit);
    return serveLoaded(await selfFetch(visit));
  }

  const handlers = { GET: handle, HEAD: handle };
  for (const method of PASSTHROUGH_METHODS) handlers[method] = handle;
  return handlers;
}
