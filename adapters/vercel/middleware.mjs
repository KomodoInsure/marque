// Vercel Routing Middleware for static sites that load a page's original HTML per request: answers
// eligible readers on exact enrolled paths with compact HTML, or with Markdown when that is on and
// preferred, ahead of the static file that would otherwise be served. prebuilt.mjs builds optimize
// ahead of time instead, with prebuilt-runtime.mjs.
//
// Standard Web APIs only. The HTML work and the eligibility rules are core's. Anything
// ineligible, and any failure, continues to the site's own static file.
import { createAnalyticsCollector, isInternalSubrequest } from "../../analytics/index.mjs";
import { CDN_CACHE_HEADERS, inspectRequestDelivery, inspectResponseEligibility } from "../../core/policy.mjs";
import {
  CACHE_STATUS_HEADERS, NO_EVIDENCE, assertExactPath, assertObservationOptions, copyForTelemetry, createServingEvidenceReader, hasConditionalHeader,
} from "./contracts.mjs";
import { bypassReason, createServingExtras, exposureRecorder, originalFormat } from "./handler.mjs";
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
 *   file. Called only for requests core.inspectRequestDelivery accepts that are not conditional: the static file
 *   answers If-Match, If-None-Match, If-Modified-Since and If-Unmodified-Since
 * @param {((event: object) => unknown) | object | null | false} [options.analytics] off by default: a
 *   function that receives each response event, or createAnalyticsCollector() options
 * @param {(promise: Promise<unknown>) => void} [options.waitUntil] defaults to the platform's context.waitUntil
 * @param {string} [options.internalPath] the function's own path, which always answers 404
 * @param {Record<string, string> | Map<string, string> | ((path: string) => Record<string, string> | Map<string, string> | null | undefined)} [options.responseHeaders]
 *   the site's own headers (CSP, robots, ...) for compact responses. Checked once, here, for every path
 * @param {boolean} [options.markdown] off by default: answer a reader whose Accept header prefers Markdown
 *   with the compact page as Markdown, and send `Accept` in `Vary` with every compact response. A page that
 *   does not convert, or gets no smaller, is served as compact HTML, or by the static file when there was
 *   nothing to remove
 * @param {boolean} [options.markdownForReaders] off by default, and nothing without `markdown`: serve Markdown
 *   directly to the three named readers even when Accept does not ask for it, unless Accept explicitly refuses
 *   it (`q=0`) or is malformed
 * @param {boolean} [options.markdownByAccept] off by default, and nothing without `markdown`: also answer other
 *   clients whose Accept header prefers Markdown, unless they may be a browser or a crawler. They get Markdown,
 *   or the static file, never compact HTML. The routes must bring their requests here
 * @param {boolean} [options.observeAgents] off by default: analytics events also say which agent made the request,
 *   and other known agents and clients that ask for Markdown get marque.agent_observation.v1 events. No response
 *   changes, and it does nothing without `analytics`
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
 *   itself took, and the region it ran in. No response changes, and waiting for `loadPage` is not counted
 * @param {string | null} [options.siteOrigin] the site's public origin, for the links and the canonical URL of
 *   Markdown responses. The request's own host is never used
 * @param {() => number | undefined} [options.nowMs] a monotonic clock in milliseconds, for `metrics`
 * @param {() => string | undefined} [options.readRegion] for `metrics`; defaults to the VERCEL_REGION variable
 * @param {(html: string, options: { url?: string, originalHtml?: string }) => string | null} [options.htmlToMarkdown] defaults to core's
 * @param {(accept: string | null) => boolean} [options.prefersMarkdown] defaults to core's
 * @param {object[]} [options.actions] none by default: read-only GET actions of the site's own that its pages do not
 *   show as a form, each for one enrolled path, as core's prepareActions() takes them. They are added to that page's
 *   compact HTML and Markdown when the result is still smaller than the original. Needs `siteOrigin`, also without
 *   `markdown`. Marque never calls an endpoint, and `htmlToMarkdown` is not used for a page with an action
 * @param {Record<string, string> | Map<string, string>} [options.actionIds] none by default, and nothing without
 *   `actions` and `analytics`: an alias for an action by its endpoint path, such as
 *   `{ "/api/availability": "check_stock" }`. Each of these actions in a page that is served then adds one
 *   marque.action.v1 `exposure` event with the alias, never the endpoint. Replaces `analytics.actionIds`, and
 *   ignores invalid entries
 * @returns {(request: Request, context?: { waitUntil?: Function }) => Promise<Response>}
 */
export function createMiddleware({
  paths, loadPage, analytics, waitUntil, internalPath = `/${DEFAULT_MIDDLEWARE_PATH}`, responseHeaders,
  markdown = false, markdownForReaders = false, markdownByAccept = false, observeAgents = false, trustVercelVerifiedBot = false,
  getAgentEvidence = null, metrics = false, siteOrigin = null, nowMs, readRegion, htmlToMarkdown, prefersMarkdown, actions, actionIds,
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

  const active = assertObservationOptions({ markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot });
  const extras = createServingExtras({
    markdown, markdownForReaders, metrics, observeAgents, siteOrigin, nowMs, readRegion, htmlToMarkdown, prefersMarkdown,
    actions, paths: enrolled, reservedPath: internalPath,
  });
  const headersFor = new Map(enrolled.map((path) =>
    [path, checkResponseHeaders(typeof responseHeaders === "function" ? responseHeaders(path) : responseHeaders)]));
  const readEvidence = createServingEvidenceReader({ getAgentEvidence, trustVercelVerifiedBot: active.trustVercelVerifiedBot });
  const collectorOptions = analyticsOptions(analytics);
  const collector = collectorOptions && createAnalyticsCollector({ ...collectorOptions, paths: enrolled, adapter: "vercel", observeAgents });
  const exposures = exposureRecorder(collectorOptions, actionIds, enrolled);
  // Each event gets the evidence its request was judged by, unless the analytics has a source of its own.
  const hasAnalyticsEvidence = observeAgents && typeof collectorOptions?.getAgentEvidence === "function";
  const sharesEvidence = observeAgents && readEvidence !== null && !hasAnalyticsEvidence;

  /** Drop what a page this function sends itself must not have, and keep it out of every cache. */
  function stripHeaders(headers) {
    for (const name of [...headers.keys()]) {
      if (STRIPPED_RESPONSE_HEADERS.includes(name) || isControlHeader(name)) headers.delete(name);
    }
    headers.set("cache-control", "private, no-store");
  }

  function setSiteHeaders(headers, path) {
    for (const [name, value] of headersFor.get(path)) headers.set(name, value); // none of them is about caching
  }

  /** The final headers of a page this function sends itself, from the loaded page's own. */
  function finishHeaders(headers, path) {
    stripHeaders(headers);
    setSiteHeaders(headers, path);
  }

  /**
   * The page with the site's own headers on it before it becomes Markdown, so that what its `<head>` says is
   * merged into them. It keeps its cache headers, which core still has to check, and takes over the body: when
   * there is no Markdown, the static file answers.
   */
  function withSiteHeaders(page, path) {
    if (!inspectResponseEligibility(page).ok) return page; // core says why
    const headers = new Headers(page.headers);
    setSiteHeaders(headers, path);
    return new Response(page.body, { status: page.status, statusText: page.statusText, headers });
  }

  /** What a reader gets instead of this page. `served` is null for nothing: the static file answers. */
  async function readerVersion(request, page, { path, evidence, wantsMarkdown, stopwatch }) {
    const optimized = await extras.optimizePage(request, page, enrolled, stopwatch, evidence);
    const { response: compact, rewritten, decision, originalHtml } = optimized;
    let served = null;
    if (rewritten) {
      finishHeaders(compact.headers, path);
      served = await extras.represent(compact, wantsMarkdown ? { path, decision, originalHtml } : undefined);
    } else if (wantsMarkdown) {
      served = await extras.representUnchanged(optimized, { path, finishHeaders: (headers) => finishHeaders(headers, path) });
    }
    return { served, decision };
  }

  /** The same for any other client that asks for Markdown. It never gets compact HTML. */
  const markdownVersion = (request, page, { path, evidence, stopwatch }) =>
    extras.representMarkdownOnly(request, withSiteHeaders(page, path), enrolled, stopwatch, { path, evidence, finishHeaders: stripHeaders });

  /** The same for any client of a page with an action: core makes the whole answer, compact HTML included. */
  const actionVersion = (request, page, { path, evidence, isReader, wantsMarkdown, stopwatch, onActionDelivery }) =>
    extras.representWithActions(request, withSiteHeaders(page, path), enrolled, stopwatch, {
      path, evidence, isReader, wantsMarkdown, finishHeaders: stripHeaders, onActionDelivery,
    });

  async function respond(request, path, { serving: evidence, failed: evidenceFailed }, tracker, stopwatch, keepAlive) {
    if (request.method !== "GET") return nextResponse();
    stopwatch.resume();
    // When the site's own function failed nobody knows who is asking, so only named readers are served.
    const allowMarkdownByAccept = active.markdownByAccept && !evidenceFailed;
    // Core only ever refuses a request because of the evidence.
    const delivery = inspectRequestDelivery(request, enrolled, { ...evidence, markdown, markdownByAccept: allowMarkdownByAccept });
    const continueBecause = (reason) => {
      // The static file answers, and nothing here sees it: its format is unknown.
      tracker?.recordBypassResponse(new Response(null), request, enrolled, { reason, ...extras.eventFields(null, stopwatch) });
      return nextResponse();
    };
    const isCfAccess = hasCfAccessHeader(request);
    if (isCfAccess || !delivery.ok) return continueBecause(bypassReason(delivery.reason, tracker, isCfAccess));
    // Nothing sent from here has a validator, so only the static file can answer a conditional request.
    if (hasConditionalHeader(request)) return continueBecause("request_bypass");
    const isReader = delivery.mode === "reader";
    const wantsMarkdown = extras.wantsMarkdown(request, isReader);
    // Core says that it does, but a site's own `prefersMarkdown` has the last word.
    if (!isReader && !wantsMarkdown) return continueBecause("markdown_not_preferred");
    stopwatch.pause();

    const loaded = await loadPage(path, request);
    stopwatch.resume();
    if (loaded === null || loaded === undefined) {
      tracker?.recordResponse(new Response(null), {
        rewritten: false, reason: "variant_unavailable", ...extras.eventFields(null, stopwatch),
      });
      return nextResponse();
    }
    const page = typeof loaded === "string" ? staticPageResponse(loaded) : loaded;
    if (!isResponseLike(page)) throw new TypeError("marque: loadPage must return a string, Response, or null");

    const readVersion = extras.hasActions(path) ? actionVersion : isReader ? readerVersion : markdownVersion;
    const delivered = [];
    const { served, decision } = await readVersion(request, page, {
      path, evidence, isReader, wantsMarkdown, stopwatch, ...(exposures ? { onActionDelivery: (delivery) => { delivered.push(delivery); } } : {}),
    });
    if (decision) tracker?.observeDecision(decision);
    if (served === null) {
      tracker?.recordResponse(page, { rewritten: false, ...extras.eventFields(originalFormat(page), stopwatch) });
      return nextResponse();
    }
    const event = tracker?.recordResponse(served.response, { rewritten: true, ...served.facts, ...extras.eventFields(served.format, stopwatch) });
    if (delivered.length > 0) exposures.record(request, delivered, { path, event, waitUntil: keepAlive });
    return served.response;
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

    const evidenceState = readEvidence && request.method === "GET" ? readEvidence(request) : NO_EVIDENCE;
    const keepAlive = waitUntil ?? (typeof context?.waitUntil === "function" ? (promise) => context.waitUntil(promise) : undefined);
    // Null for anything not counted: analytics off, non-GET, and a client that is not a reader or, with
    // `observeAgents`, not a known agent and not asking for Markdown.
    const tracker = collector && collector.startRequest(hasAnalyticsEvidence ? copyForTelemetry(request) : request, {
      path: pathname,
      waitUntil: keepAlive,
      ...(sharesEvidence ? { agentEvidence: evidenceState.analytics ?? null } : {}),
    });
    const stopwatch = extras.createStopwatch(tracker);
    try {
      return await respond(request, pathname, evidenceState, tracker, stopwatch, keepAlive);
    } catch (error) {
      // Marque failed, not the site: record it and let the static file answer.
      tracker?.recordError(error, { reason: "adapter_error", ...extras.eventFields(null, stopwatch) });
      return nextResponse();
    }
  };
}
