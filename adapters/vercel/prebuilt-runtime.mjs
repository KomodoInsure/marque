// The Edge runtime for prebuilt.mjs builds: answers eligible readers with compact HTML that was
// optimized and verified at build time, or with its Markdown version when a build has one and the request
// prefers it. It never parses or optimizes HTML, so core's optimizer is not part of the function. A page's
// HTML is encoded and checked once, on its first compact response in either format, and its Markdown once,
// on its first Markdown response. Other clients that ask for Markdown can get that too when a build allows it, but
// never compact HTML.
//
// Standard Web APIs only. It imports core's policy, which decides eligibility on every request, and the
// adapter's shared contracts.
// Analytics, content negotiation, the clock and the region are passed in, so a build without them carries
// none of that code. Anything ineligible, and any failure, continues to the site's own static file.
import { CDN_CACHE_HEADERS, inspectRequestDelivery, rejectsMarkdown as coreRejectsMarkdown } from "../../core/policy.mjs";
import {
  CACHE_STATUS_HEADERS, CONDITIONAL_REQUEST_HEADERS, NO_EVIDENCE, assertExactPath, assertObservationOptions, computeProcessingUs, copyForTelemetry,
  createServingEvidenceReader, hasConditionalHeader, mergeVaryHeader, normalizeRegion, selectCompression,
} from "./contracts.mjs";

export { CONDITIONAL_REQUEST_HEADERS, hasConditionalHeader };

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

/**
 * Core's reasons that only a marque.agent_observation.v1 event has a name for. They are listed in
 * analytics/schema.mjs too, which this file must not import: a build without analytics has none of it.
 */
const NON_LEGACY_REASONS = new Set([
  "markdown_unavailable", "markdown_not_preferred", "ambiguous_agent", "interactive_agent", "signed_browser_hint", "navigation_request",
  "crawler_not_eligible",
]);

/** The reasons core gives before it looks at a request's headers. They stand even with a `cf-access-*` header core does not list. */
const BEFORE_UNSAFE_HEADER = new Set(["invalid_input", "method_not_get", "path_not_enrolled", "query_string"]);

/** Core's reason as the tracker's event can say it: a request that names a reader but is refused is a bypass. */
const bypassReason = (reason, tracker) => (tracker?.reader != null && NON_LEGACY_REASONS.has(reason) ? "request_bypass" : reason);

/** What `read` returns, or undefined: a clock, region or negotiation that fails never costs a reader the page. */
function attempt(read) {
  try {
    return read();
  } catch {
    return undefined;
  }
}

const encoder = new TextEncoder();
const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const isByteCount = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * An entry's Markdown, checked apart from its HTML: a damaged one is never served, and the compact HTML
 * still is. It has to be smaller than both versions of the HTML, or it would be no use to a reader.
 */
function checkMarkdown(entry, { bytesBefore, bytesAfter }) {
  try {
    const { markdown, markdownBytesAfter } = entry;
    if (markdown === undefined) return { markdownState: "absent" };
    if (typeof markdown !== "string" || markdown === "" || markdown.includes("\0")) return { markdownState: "invalid" };
    if (!isPositiveInteger(markdownBytesAfter) || markdownBytesAfter >= bytesAfter || markdownBytesAfter >= bytesBefore) {
      return { markdownState: "invalid" };
    }
    return { markdownState: "pending", markdown, markdownBytesAfter };
  } catch {
    return { markdownState: "invalid" };
  }
}

const checkSizes = (sizes) =>
  (isPlainObject(sizes) && isByteCount(sizes.br) && isByteCount(sizes.gzip) ? { br: sizes.br, gzip: sizes.gzip } : null);

/** An entry's estimated compressed sizes by version, or null. They are only ever reported, so a damaged one is left out. */
function checkCompressed(entry) {
  try {
    const { raw, html, markdown } = entry.compressed;
    const sizes = { raw: checkSizes(raw), html: checkSizes(html), markdown: checkSizes(markdown) };
    return sizes.raw && sizes.html ? sizes : null;
  } catch {
    return null;
  }
}

/**
 * One page entry, checked but not encoded: a page nobody asks for costs no encoding at cold start.
 * Never throws: a damaged entry must not stop the function from loading. `state` is about the HTML, and
 * `markdownState` ("absent", "pending" or "invalid") about the Markdown.
 * @param {() => unknown} readEntry returns `{ html, bytesBefore, bytesAfter }`, and with it optionally
 *   `{ markdown, markdownBytesAfter }` and `{ compressed: { raw, html, markdown } }`, each `{ br, gzip }`
 * @returns {{ state: "pending", html: string, bytesBefore: number, bytesAfter: number, markdownState: string, compressed: object | null }
 *   | { state: "missing" } | { state: "invalid" }}
 */
function checkPage(readEntry) {
  try {
    const entry = readEntry();
    if (entry === null || entry === undefined) return { state: "missing" };
    if (!isPlainObject(entry)) return { state: "invalid" };
    const { html, bytesBefore, bytesAfter } = entry;
    if (typeof html !== "string" || html === "" || html.includes("\0")) return { state: "invalid" };
    if (!isPositiveInteger(bytesBefore) || !isPositiveInteger(bytesAfter)) return { state: "invalid" };
    return {
      state: "pending", html, bytesBefore, bytesAfter,
      ...checkMarkdown(entry, { bytesBefore, bytesAfter }),
      compressed: checkCompressed(entry),
    };
  } catch {
    return { state: "invalid" };
  }
}

/**
 * A pending page with its HTML as UTF-8 bytes. If they are not exactly its stated size the whole entry is
 * invalid, its Markdown too: that was made from the HTML.
 */
function encodeHtml({ html, ...entry }) {
  const bytes = encoder.encode(html);
  return bytes.byteLength === entry.bytesAfter ? { ...entry, state: "ready", bytes } : { state: "invalid" };
}

/** The same for the pending Markdown of a page whose HTML is ready. The state of its HTML does not change. */
function encodeMarkdown({ markdown, ...entry }) {
  const markdownBytes = encoder.encode(markdown);
  return markdownBytes.byteLength === entry.markdownBytesAfter
    ? { ...entry, markdownState: "ready", markdownBytes }
    : { ...entry, markdownState: "invalid" };
}

/**
 * One page entry, checked and encoded in one step. prebuilt.mjs runs this on every page before it
 * writes a build, so the function's own first-request encoding fails only on a file changed since.
 * @param {() => unknown} readEntry as checkPage() takes it
 * @returns {{ state: "ready", bytes: Uint8Array, bytesBefore: number, bytesAfter: number, markdownState: "absent" | "ready" | "invalid",
 *   markdownBytes?: Uint8Array, markdownBytesAfter?: number, compressed: object | null } | { state: "missing" } | { state: "invalid" }}
 */
export function compilePage(readEntry) {
  const entry = checkPage(readEntry);
  if (entry.state !== "pending") return entry;
  const page = encodeHtml(entry);
  return page.markdownState === "pending" ? encodeMarkdown(page) : page;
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
 *   bytes. A missing or damaged page serves the static file. With `markdown` a page may also have
 *   `{ markdown, markdownBytesAfter }`, and with `metrics` `compressed`, the estimated compressed sizes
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
 * @param {boolean} [options.markdown] off by default: answer a reader whose Accept header prefers Markdown
 *   with a page's Markdown version, if it has one, and send `Accept` in `Vary` with every version
 * @param {(accept: string | null) => boolean} [options.prefersMarkdown] core's own check; required with `markdown`
 * @param {Record<string, string> | Map<string, string> | ((path: string) => Record<string, string> | Map<string, string> | null | undefined)} [options.markdownHeaders]
 *   the site's own headers for Markdown responses. Defaults to `responseHeaders`. Whatever either says,
 *   Markdown is sent with `X-Content-Type-Options: nosniff`
 * @param {boolean} [options.metrics] off by default: events also say how long the function took, where it
 *   ran, and the page's estimated compressed sizes. No response changes
 * @param {() => number | undefined} [options.nowMs] a monotonic clock in milliseconds, for `metrics`
 * @param {() => string | undefined} [options.readRegion] the region the function runs in, for `metrics`
 * @param {boolean} [options.markdownForReaders] off by default, and nothing without `markdown`: serve a page's
 *   Markdown directly to the three named readers even when Accept does not ask for it, unless Accept explicitly
 *   refuses it (`q=0`) or is malformed. Never applies to browsers, crawlers or unnamed `markdownByAccept` clients
 * @param {(accept: string | null) => boolean} [options.rejectsMarkdown] defaults to core's
 * @param {boolean} [options.markdownByAccept] off by default, and nothing without `markdown`: also answer other
 *   clients whose Accept header prefers Markdown, unless they may be a browser or a crawler. They get a page's
 *   Markdown or the static file, never compact HTML. The routes must bring their requests here
 * @param {boolean} [options.observeAgents] off by default: events also say which agent made the request, and other
 *   known agents and clients that ask for Markdown get marque.agent_observation.v1 events
 * @param {((request: Request) => object | undefined) | null} [options.getAgentEvidence] none by default:
 *   trusted evidence about a request's agent, as core's classifyAgent() takes it, never copied from headers a client
 *   can write. Synchronous, and asked once for each GET to an enrolled path. It is used whatever the other options say,
 *   `observeAgents`, `markdownByAccept` and `analytics` included, and can only have a request refused: it never gets one
 *   a rewritten page. Events use it too, with `observeAgents`, unless `analytics` has a `getAgentEvidence` of its own,
 *   which is for events alone and never changes a response. A `verifySignature` in it runs at most once for each
 *   request. When the function throws or returns a promise, `markdownByAccept` is off for that request, and named
 *   readers are served as always
 * @param {Function} [options.createExposureRecorder] createActionExposureRecorder, from the analytics module. With it
 *   and `actionIds`, each page served with an action adds one marque.action.v1 `exposure` event for it
 * @param {Record<string, string> | Map<string, string>} [options.actionIds] the action aliases by endpoint path. An
 *   action without one is not counted. Replaces the `actionIds` of `analytics`
 * @param {Record<string, string[]>} [options.deliveredActions] by path, the endpoints of the actions that the build
 *   added to that page, in every version it has
 * @returns {(request: Request, context?: { waitUntil?: Function }) => Promise<Response>}
 * @throws {TypeError} on invalid options
 */
export function createPrebuiltMiddleware({
  paths, pages, responseHeaders, internalPath = `/${DEFAULT_MIDDLEWARE_PATH}`, analytics, analyticsForRequest, createCollector,
  isInternalSubrequest, waitUntil, markdown = false, markdownForReaders = false, prefersMarkdown, rejectsMarkdown, markdownHeaders, metrics = false, nowMs, readRegion,
  observeAgents = false, markdownByAccept = false, getAgentEvidence = null, createExposureRecorder, actionIds, deliveredActions,
} = {}) {
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError("marque: createPrebuiltMiddleware needs a non-empty array of exact paths");
  for (const path of paths) assertExactPath(path);
  const enrolled = Object.freeze([...paths]);
  if (new Set(enrolled).size !== enrolled.length) throw new TypeError("marque: enrolled paths must be unique");
  if (!(pages instanceof Map) && !isPlainObject(pages)) throw new TypeError("marque: pages must be a plain object or a Map");
  for (const [name, value] of Object.entries({ markdown, markdownForReaders, metrics })) {
    if (typeof value !== "boolean") throw new TypeError(`marque: ${name} must be true or false`);
  }
  const { markdownByAccept: effectiveMarkdownByAccept } = assertObservationOptions({ markdown, markdownByAccept, observeAgents });
  const effectiveMarkdownForReaders = markdown && markdownForReaders;
  const readEvidence = createServingEvidenceReader({ getAgentEvidence });
  if (markdown && typeof prefersMarkdown !== "function") throw new TypeError("marque: markdown needs a prefersMarkdown function");
  const rejects = rejectsMarkdown ?? coreRejectsMarkdown;
  if (effectiveMarkdownForReaders && typeof rejects !== "function") throw new TypeError("marque: markdownForReaders needs a rejectsMarkdown function");

  assertExactPath(internalPath);
  if (internalPath.endsWith("/")) throw new TypeError("marque: internalPath must name the function, without a trailing slash");
  const isInternalPath = (pathname) => pathname === internalPath || pathname.startsWith(`${internalPath}/`);
  if (enrolled.some(isInternalPath)) throw new TypeError(`marque: ${internalPath} is reserved for the middleware function`);

  /**
   * The collector for one `analytics` value, or null when that is off. With `sharesEvidence` its events get the
   * evidence the request was judged by. Otherwise it asks the analytics' own `getAgentEvidence`, if there is one:
   * that is for events alone, and nothing here ever calls it.
   */
  const collectorFor = (value) => {
    const options = analyticsOptions(value, createCollector);
    if (options === null) return null;
    const hasAnalyticsEvidence = observeAgents && typeof options.getAgentEvidence === "function";
    let exposures; // made for the first page that has an action
    return {
      collector: createCollector({ ...options, paths: enrolled, adapter: "vercel", ...(observeAgents ? { observeAgents: true } : {}) }),
      getExposures() {
        if (exposures === undefined) {
          exposures = typeof createExposureRecorder === "function"
            ? createExposureRecorder({ ...options, actionIds: actionIds !== undefined ? actionIds : options.actionIds, paths: enrolled, adapter: "vercel" })
            : null;
        }
        return exposures;
      },
      hasAnalyticsEvidence,
      sharesEvidence: observeAgents && readEvidence !== null && !hasAnalyticsEvidence,
    };
  };
  const isPerRequest = analyticsForRequest !== undefined && analyticsForRequest !== null;
  if (isPerRequest) {
    if (typeof analyticsForRequest !== "function") throw new TypeError("marque: analyticsForRequest must be a function");
    if (![undefined, null, false].includes(analytics)) throw new TypeError("marque: give analytics or analyticsForRequest, not both");
    if (typeof createCollector !== "function") throw new TypeError("marque: analyticsForRequest needs a createCollector function");
  }
  const shared = isPerRequest ? null : collectorFor(analytics);
  const isInternal = typeof isInternalSubrequest === "function"
    ? isInternalSubrequest
    : ({ headers }) => headers.has("x-marque-bypass") || headers.has("x-marque-origin-fetch");

  // Everything a compact response needs, checked here once. Only a page's bytes come later.
  const vary = mergeVaryHeader("User-Agent", markdown ? ["Accept"] : []);
  const siteHeaders = (source, path) => (typeof source === "function" ? source(path) : source);
  const headerTuples = new Map(enrolled.map((path) => [path, Object.freeze([
    ["content-type", "text/html; charset=utf-8"],
    ["cache-control", "private, no-store"],
    ["vary", vary],
    ...checkResponseHeaders(siteHeaders(responseHeaders, path)),
  ])]));
  const markdownTuples = new Map(!markdown ? [] : enrolled.map((path) => {
    // A path may have no Markdown and so no headers for it. Any other X-Content-Type-Options is for its HTML only.
    const own = checkResponseHeaders(siteHeaders(markdownHeaders, path) ?? siteHeaders(responseHeaders, path))
      .filter(([name]) => name !== "x-content-type-options");
    return [path, Object.freeze([
      ["content-type", "text/markdown; charset=utf-8"],
      ["cache-control", "private, no-store"],
      ["vary", vary],
      ["x-content-type-options", "nosniff"],
      ...own,
    ])];
  }));
  const compiledPages = new Map(enrolled.map((path) => [path, checkPage(() => (pages instanceof Map ? pages.get(path) : pages[path]))]));

  const readClock = () => (metrics && typeof nowMs === "function" ? attempt(nowMs) : undefined);
  const servingRegion = () => (typeof readRegion === "function" ? normalizeRegion(attempt(readRegion)) : null);
  const wantsMarkdown = (request, isReader = false) => {
    if (!markdown) return false;
    const accept = attempt(() => request.headers.get("accept"));
    if (isReader && effectiveMarkdownForReaders) return attempt(() => rejects(accept)) === false;
    return attempt(() => prefersMarkdown(accept)) === true;
  };

  /** The estimated sizes, before and after, in the coding the request prefers. Nothing without both. */
  function compressionOf(request, { compressed }, format) {
    const codec = metrics && compressed?.[format] ? selectCompression(request.headers.get("accept-encoding")) : null;
    if (codec === null) return {};
    return { compression: codec, compressedBytesBefore: compressed.raw[codec], compressedBytesAfter: compressed[format][codec] };
  }

  /**
   * The event fields that `markdown` and `metrics` add, and none without them: the event is then exactly
   * what it always was. Called last, so the time covers everything up to the event itself.
   */
  function extendedMeta(startedMs, format, compression = {}) {
    if (!metrics) return markdown ? { format } : {};
    return {
      format,
      processingUs: computeProcessingUs(startedMs, readClock()),
      region: servingRegion(),
      compression: null,
      compressedBytesBefore: null,
      compressedBytesAfter: null,
      ...compression,
    };
  }

  const deliveredOn = (path) => (isPlainObject(deliveredActions) && Object.hasOwn(deliveredActions, path) && Array.isArray(deliveredActions[path])
    ? deliveredActions[path] : []);

  /** One exposure event for each counted action in the page that was served. A failure costs only the events. */
  function recordExposures({ counting, waitUntil: keepAlive }, request, path, format, event) {
    const endpoints = deliveredOn(path);
    if (!counting || endpoints.length === 0) return;
    attempt(() => counting.getExposures()?.record(request, endpoints.map((endpoint) => ({ endpoint, format })), { path, event, waitUntil: keepAlive }));
  }

  function respond(request, pathname, tracker, startedMs, evidenceState, analyticsState) {
    if (request.method !== "GET") return nextResponse();
    // Whenever this continues, what answers is not seen here, so the event's format is null: unknown.
    const continueBecause = (reason) => {
      tracker?.recordBypassResponse(new Response(null), request, enrolled, { reason, ...extendedMeta(startedMs, null) });
      return nextResponse();
    };
    // When the site's own function failed nobody knows who is asking, so only named readers are served.
    const allowMarkdownByAccept = effectiveMarkdownByAccept && !evidenceState.failed;
    // The evidence goes first, so that it can never stand in for one of this build's own options.
    const delivery = inspectRequestDelivery(request, enrolled, { ...evidenceState.serving, markdown, markdownByAccept: allowMarkdownByAccept });
    // Core lists only some of the `cf-access-*` headers. Any other one refuses the request here, at the same point.
    if (hasCfAccessHeader(request) && (delivery.ok || !BEFORE_UNSAFE_HEADER.has(delivery.reason))) return continueBecause("unsafe_request_header");
    if (!delivery.ok) return continueBecause(bypassReason(delivery.reason, tracker));
    // Before the choice of a format: neither version of the page has an ETag or Last-Modified to compare, so only
    // the site's own static file can answer properly: with 304, 412 or the whole page.
    if (hasConditionalHeader(request)) return continueBecause("request_bypass");

    let entry = compiledPages.get(pathname);
    const keep = (encoded) => {
      entry = encoded;
      compiledPages.set(pathname, entry); // the bytes, or the failure, for every later request
    };
    // Response copies the bytes, so no caller can change the prepared page.
    const serve = (format, bytes, bytesAfter, headers) => {
      const response = new Response(bytes, { status: 200, headers: new Headers(headers) });
      const event = tracker?.recordResponse(response, {
        rewritten: true,
        reason: "prebuilt",
        htmlBytesBefore: entry.bytesBefore,
        htmlBytesAfter: bytesAfter,
        ...extendedMeta(startedMs, format, compressionOf(request, entry, format)),
      });
      recordExposures(analyticsState, request, pathname, format, event);
      return response;
    };

    const continueWithout = (reason) => {
      tracker?.recordResponse(new Response(null), { rewritten: false, reason, ...extendedMeta(startedMs, null) });
      return nextResponse();
    };

    // The HTML is checked first for either format: Markdown made from a damaged page is never served.
    if (entry.state === "pending") keep(encodeHtml(entry));
    if (entry.state === "missing") return continueWithout("variant_unavailable");
    if (entry.state !== "ready") {
      tracker?.recordError(new TypeError("invalid prebuilt page"), { reason: "adapter_error", ...extendedMeta(startedMs, null) });
      return nextResponse();
    }

    if (delivery.allowMarkdown && wantsMarkdown(request, delivery.mode === "reader")) {
      if (entry.markdownState === "pending") keep(encodeMarkdown(entry));
      if (entry.markdownState === "ready") return serve("markdown", entry.markdownBytes, entry.markdownBytesAfter, markdownTuples.get(pathname));
      if (!delivery.allowCompactHtml) {
        if (entry.markdownState !== "invalid") return continueWithout("markdown_unavailable");
        tracker?.recordError(new TypeError("invalid prebuilt markdown"), { reason: "adapter_error", ...extendedMeta(startedMs, null) });
        return nextResponse();
      }
      // A reader, and no Markdown for this page or a damaged one: the compact HTML answers.
    }
    // Only a reader gets compact HTML. Core says that anyone else here prefers Markdown, but `prefersMarkdown` has the last word.
    if (!delivery.allowCompactHtml) return continueWithout("markdown_not_preferred");
    return serve("html", entry.bytes, entry.bytesAfter, headerTuples.get(pathname));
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

    const startedMs = isPerRequest || shared ? readClock() : undefined; // only events carry the time
    // Stays null for anything not counted: analytics off, non-GET, and a client that is not a reader or, with
    // `observeAgents`, not a known agent and not asking for Markdown.
    let tracker = null;
    try {
      if (isInternal(request)) return nextResponse();
      const evidenceState = readEvidence && request.method === "GET" ? readEvidence(request) : NO_EVIDENCE;
      const counting = isPerRequest ? collectorFor(analyticsForRequest(request)) : shared;
      const keepAlive = waitUntil ?? (typeof context?.waitUntil === "function" ? (promise) => context.waitUntil(promise) : undefined);
      tracker = counting?.collector?.startRequest(counting.hasAnalyticsEvidence ? copyForTelemetry(request) : request, {
        path: pathname,
        waitUntil: keepAlive,
        // Null for none: the answer is known, and the collector has nobody to ask.
        ...(counting.sharesEvidence ? { agentEvidence: evidenceState.analytics ?? null } : {}),
      });
      return respond(request, pathname, tracker, startedMs, evidenceState, { counting, waitUntil: keepAlive });
    } catch (error) {
      // Marque failed, not the site: record it and let the static file answer.
      try {
        tracker?.recordError(error, { reason: "adapter_error", ...extendedMeta(startedMs, null) });
      } catch {
        // A failing collector must not turn a page into an error.
      }
      return nextResponse();
    }
  };
}
