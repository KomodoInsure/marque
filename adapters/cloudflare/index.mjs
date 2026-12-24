// Marque Cloudflare Worker adapter. Standard Web APIs only, so it runs natively
// on Workers (and under Node 22+ / Bun for tests). All optimisation and policy
// decisions come from core, and optional response analytics from analytics/; this
// file only wires them to a Worker.
import { optimize, shouldOptimize } from "../../core/index.mjs";
import {
  createAnalyticsCollector,
  createAnalyticsEngineSink,
  createJsonLineSink,
  isSafePageAlias,
  normalizeEnvironment,
  readerFamily,
} from "../../analytics/index.mjs";

// Exact URL paths. Never wildcards or prefixes. Keep in step with wrangler.toml routes.
export const DEFAULT_PATHS = Object.freeze(["/pricing", "/guides/migration"]);

// Collectors kept per Analytics Engine binding, and for all env objects without
// one. A deployment needs one; more only appear when its settings change.
const MAX_COLLECTOR_CACHE = 16;

// Framework navigation / RSC / server-action requests (RSC, Next-Router-*, Next-Action,
// X-Nextjs-Data, X-Middleware-Subrequest) are bypassed by core's unsafe request
// header list inside shouldOptimize, so this adapter keeps no list of its own.

/**
 * Normalise a path list: keep only exact absolute paths ("/x"), drop anything
 * with a wildcard, query, fragment or whitespace. Invalid entries are dropped,
 * never widened; an empty result means nothing is optimised.
 * @param {unknown} paths
 * @returns {string[]}
 */
export function normalizePaths(paths) {
  const list = typeof paths === "string" ? paths.split(",") : Array.isArray(paths) ? paths : [];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const p = raw.trim();
    if (!p.startsWith("/") || /[*?#\s]/.test(p)) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * The site's exact public http or https origin, without a final slash, or null for
 * anything else. The exact match leaves no room for credentials, a path, a query,
 * a fragment or spaces.
 * @param {unknown} value
 * @returns {string | null}
 */
export function parseSiteOrigin(value) {
  if (typeof value !== "string") return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (/(?:^|\.)invalid\.?$/i.test(url.hostname)) return null;
  return value === url.origin || value === `${url.origin}/` ? url.origin : null;
}

/**
 * parseSiteOrigin() for an option set in code: undefined and null mean it was not
 * given, and anything else that is not an exact origin throws.
 * @param {unknown} value
 * @returns {string | null}
 */
export function assertSiteOrigin(value) {
  if (value === undefined || value === null) return null;
  const origin = parseSiteOrigin(value);
  // The value is not repeated in the message, because it may hold a password.
  if (origin === null) {
    throw new TypeError("siteOrigin must be an exact http or https origin such as https://example.com, with no path, query, fragment or credentials");
  }
  return origin;
}

/**
 * The public origin for one request: env.MARQUE_SITE_ORIGIN when it is set, else the
 * option set in code. An invalid env value gives null, never the option: the
 * deployment meant to replace it.
 */
function resolveSiteOrigin(envValue, codeSiteOrigin) {
  if (envValue === undefined || envValue === null || envValue === "") return codeSiteOrigin;
  return parseSiteOrigin(envValue);
}

/**
 * The request core sees when it may write Markdown, which names the page and
 * resolves its links with this URL. The incoming host can be a workers.dev name,
 * a loopback address or whatever a client sent, so only siteOrigin is used.
 */
function publicRequest(request, siteOrigin) {
  const url = new URL(request.url);
  if (url.origin === siteOrigin) return request;
  return new Request(siteOrigin + url.pathname + url.search, { method: request.method, headers: request.headers });
}

/**
 * Isolate an optional decision observer. Whatever core hands it is passed through
 * as is; a synchronous throw or a rejected promise is swallowed, so an observer
 * can never change, delay or break what is served. Returns undefined when
 * `onDecision` is not a function, so nothing is wired.
 * @param {unknown} onDecision
 * @returns {((snapshot: unknown) => void) | undefined}
 */
function wrapOnDecision(onDecision) {
  if (typeof onDecision !== "function") return undefined;
  return function safeOnDecision(snapshot) {
    try {
      Promise.resolve(onDecision(snapshot)).catch(() => {});
    } catch {
      // Observer failures never reach serving.
    }
  };
}

/**
 * The programmatic `analytics` option as collector options, or null when off.
 * @param {unknown} analytics
 * @returns {object | null}
 */
function analyticsOptions(analytics) {
  if (typeof analytics === "function") return { onEvent: analytics };
  return analytics !== null && typeof analytics === "object" ? { ...analytics } : null;
}

const createCollector = (options, enrolled) =>
  createAnalyticsCollector({ ...options, paths: enrolled, adapter: "cloudflare" });

/** A copy of an alias map's entries. Never throws: an unreadable map has none. */
function aliasEntries(aliases) {
  try {
    if (aliases instanceof Map) return [...aliases];
    return aliases !== null && typeof aliases === "object" && !Array.isArray(aliases) ? Object.entries(aliases) : [];
  } catch {
    return [];
  }
}

/** Valid entries of env.MARQUE_ANALYTICS_PAGE_ALIASES. Anything else is ignored. */
function envAliasEntries(json) {
  if (json === "") return [];
  try {
    return aliasEntries(JSON.parse(json)).filter(([, alias]) => isSafePageAlias(alias));
  } catch {
    return [];
  }
}

/**
 * Whether this `env` turns on an analytics destination. Allocates nothing.
 * @param {Record<string, unknown> | null | undefined} env
 * @returns {boolean}
 */
function hasEnvAnalytics(env) {
  if (!env || env.MARQUE_ANALYTICS_ENABLED === "false") return false;
  if (env.MARQUE_ANALYTICS_JSON === "true") return true;
  const dataset = env.MARQUE_ANALYTICS;
  return dataset !== null && typeof dataset === "object" && typeof dataset.writeDataPoint === "function";
}

/**
 * Per-Worker collector lookup: the programmatic options plus whatever this `env`
 * turns on. A collector is built on the first counted request for its settings
 * and reused while every one of them is unchanged. All of them are read again on
 * each call, so an edited or different `env` never gets another one's sink, label
 * or aliases. Collectors hold no request state, and nothing about a request or
 * its ctx is kept here.
 * @param {object | null} base from analyticsOptions()
 * @returns {(route: { enrolled: string[] }, override: string, env: Record<string, unknown> | null | undefined) => object | null}
 */
function createCollectorCache(base) {
  const baseAliases = aliasEntries(base?.pageAliases);
  const byDataset = new WeakMap(); // weak, so a binding is not kept alive from here
  const withoutDataset = new Map();

  return function collectorFor(route, override, env) {
    const disabled = Boolean(env && env.MARQUE_ANALYTICS_ENABLED === "false");
    // Skip a destination the programmatic options already write to: one event, one row.
    const binding = disabled ? null : env?.MARQUE_ANALYTICS;
    const isDataset = binding !== null && typeof binding === "object" && typeof binding.writeDataPoint === "function";
    const dataset = isDataset && binding !== base?.analyticsEngine ? binding : null;
    const json = !disabled && env?.MARQUE_ANALYTICS_JSON === "true" && base?.jsonLog !== true;
    if (base === null && dataset === null && !json) return null;

    // The deployment's own label wins. Only an unset or empty one falls back: 0 and
    // false are unrecognised, so "test".
    const label = env?.MARQUE_ANALYTICS_ENV;
    const hasEnvLabel = label !== undefined && label !== null && label !== "";
    const environment = normalizeEnvironment(hasEnvLabel ? label : base?.environment);
    const aliases = env?.MARQUE_ANALYTICS_PAGE_ALIASES;
    const aliasesJson = typeof aliases === "string" ? aliases : "";

    let bucket = dataset === null ? withoutDataset : byDataset.get(dataset);
    if (!bucket) {
      bucket = new Map();
      byDataset.set(dataset, bucket);
    }
    const key = `${override}\0${json ? 1 : 0}\0${environment}\0${aliasesJson}`;
    let collector = bucket.get(key);
    if (!collector) {
      collector = createCollector({
        ...base,
        sinks: [
          ...(Array.isArray(base?.sinks) ? base.sinks : []),
          dataset && createAnalyticsEngineSink(dataset),
          json && createJsonLineSink(),
        ].filter(Boolean),
        environment,
        pageAliases: new Map([...baseAliases, ...envAliasEntries(aliasesJson)]),
      }, route.enrolled);
      if (bucket.size >= MAX_COLLECTOR_CACHE) bucket.delete(bucket.keys().next().value); // oldest first
      bucket.set(key, collector);
    }
    return collector;
  };
}

/**
 * This request's analytics tracker, or null when analytics is off or the request
 * is not counted. Never throws. Cheapest checks first: with analytics off neither
 * the request nor any label is read, and with it on, browsers and crawlers are
 * dismissed before labels or aliases are read or a collector is looked up.
 */
function startTracker(request, route, override, base, collectorFor, env, ctx) {
  try {
    if (base === null && !hasEnvAnalytics(env)) return null;
    if (route.enrolled.length === 0 || request == null || request.method !== "GET") return null;
    if (readerFamily(request.headers?.get?.("user-agent")) === null) return null;
    const collector = collectorFor(route, override, env);
    if (collector === null) return null;
    const waitUntil = ctx && typeof ctx.waitUntil === "function"
      ? (promise) => {
        try {
          return ctx.waitUntil(promise); // returned so that a rejection is contained too
        } catch {
          return undefined;
        }
      }
      : undefined;
    return collector.startRequest(request, { waitUntil });
  } catch {
    return null;
  }
}

/** An env switch: exactly "true" or "false" decides, anything else keeps the option set in code. */
const envFlag = (value, fallback) => value === "true" || (value !== "false" && fallback);

/** The host's monotonic clock in milliseconds, or NaN without one. */
function monotonicNow() {
  try {
    return typeof globalThis.performance?.now === "function" ? globalThis.performance.now() : NaN;
  } catch {
    return NaN;
  }
}

/**
 * Whole microseconds since `startedAt`, or null when nothing was measured. Workers
 * stop the clock between I/O, so no elapsed time means unknown, never zero.
 */
function elapsedMicroseconds(startedAt) {
  const elapsedMs = monotonicNow() - startedAt;
  return Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.max(1, Math.round(elapsedMs * 1000)) : null;
}

/** What a rewritten response is: its own type says so, and core's decision only when it has none. */
const formatOf = (response, decidedFormat) => {
  const type = response.headers.get("content-type");
  const isMarkdown = type ? /^text\/markdown(?:\s*;|$)/i.test(type) : decidedFormat === "markdown";
  return isMarkdown ? "markdown" : "html";
};

/** Core's decision without its format, which alone would add `metrics` to an event nobody asked it for. */
const withoutFormat = (snapshot) => {
  const { outcome, reason, bytesBefore, bytesAfter } = snapshot ?? {};
  return { outcome, reason, bytesBefore, bytesAfter };
};

/**
 * The tracker fields the opt-in options add, none by default. The Worker's colo is
 * where a request came in, not a region it runs in, so `region` stays null.
 */
function servingMeta({ markdown, metrics }, format = null, processingUs = null) {
  if (!markdown && !metrics) return {};
  if (!metrics) return { format };
  return { format, processingUs, region: null, compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
}

/**
 * Build the request handler for one enrolled path list. Everything in its second
 * argument is passed per request, so one handler serves requests with different
 * env flags and analytics destinations. Without a siteOrigin, Markdown stays off.
 * @param {string[]} enrolled
 * @param {(request: Request) => Promise<Response>} upstream
 * @param {((snapshot: unknown) => void) | undefined} safeOnDecision
 * @returns {(request: Request, options?: { readerNoTransform?: boolean, markdown?: boolean, siteOrigin?: string | null, metrics?: boolean, tracker?: object | null }) => Promise<Response>}
 */
function makeHandler(enrolled, upstream, safeOnDecision) {
  return async function handleRequest(request, {
    readerNoTransform = false, markdown: isMarkdownOn = false, siteOrigin = null, metrics = false, tracker = null,
  } = {}) {
    const markdown = isMarkdownOn && siteOrigin !== null;
    let eligible = false;
    try {
      eligible = enrolled.length > 0 && shouldOptimize(request, enrolled);
    } catch {
      eligible = false;
    }
    // Browsers and every ineligible request: stream straight through, no buffering.
    if (!eligible && !tracker) return upstream(request);

    let originResponse;
    try {
      originResponse = await upstream(request);
    } catch (error) {
      tracker?.recordError(error, metrics ? servingMeta({ markdown, metrics }) : undefined);
      throw error;
    }
    if (!eligible) {
      tracker.recordBypassResponse(originResponse, request, enrolled, metrics ? servingMeta({ markdown, metrics }) : undefined);
      return originResponse;
    }

    let decidedFormat = null;
    const observeDecision = tracker
      ? (snapshot) => {
        if (markdown) decidedFormat = snapshot?.format;
        tracker.observeDecision(markdown || metrics ? snapshot : withoutFormat(snapshot));
      }
      : undefined;
    // The tracker goes first: it copies the snapshot before user code sees it.
    const observer = safeOnDecision && tracker
      ? (snapshot) => {
        observeDecision(snapshot);
        safeOnDecision(snapshot);
      }
      : (safeOnDecision ?? observeDecision);
    // Timed only for an event that will carry the time, and only from when core has read
    // the whole body. A core that never says so leaves the time unknown. A tracker always
    // has an observer, so a timed call always gets the options.
    const isTimed = metrics && tracker !== null;
    let startedAt = NaN;
    const processingTime = () => (Number.isFinite(startedAt) ? elapsedMicroseconds(startedAt) : null);
    const options = {
      ...(observer ? { onDecision: observer } : {}),
      ...(markdown ? { markdown: true } : {}),
      ...(isTimed ? { onProcessingStart: () => { startedAt = monotonicNow(); } } : {}),
    };
    let result;
    try {
      const coreRequest = markdown ? publicRequest(request, siteOrigin) : request;
      result = await (observer || markdown
        ? optimize(coreRequest, originResponse, enrolled, options)
        : optimize(request, originResponse, enrolled));
    } catch {
      // Fail toward the original. optimize reads a clone, so the body is intact.
      const processingUs = processingTime();
      tracker?.recordResponse(originResponse, {
        rewritten: false, reason: "runtime_error", ...servingMeta({ markdown, metrics }, null, processingUs),
      });
      return originResponse;
    }
    const processingUs = processingTime();
    // core returns the untouched origin object on every bypass or no-op, and a
    // new Response only for generated reader output. Only that copy is changed.
    // Outside the try above: after a rewrite the origin body is already consumed.
    if (readerNoTransform && result !== originResponse) {
      try {
        result.headers.set("cache-control", "private, no-store, no-transform");
      } catch {
        // Keep the valid reader response with its default private, no-store.
      }
    }
    if (tracker) {
      const rewritten = result !== originResponse;
      const format = rewritten && (markdown || metrics) ? formatOf(result, decidedFormat) : null;
      tracker.recordResponse(result, { rewritten, ...servingMeta({ markdown, metrics }, format, processingUs) });
    }
    return result;
  };
}

/**
 * The test hook shared by every Marque adapter. `analytics` is off by default:
 * pass a function to receive each event, or createAnalyticsCollector() options.
 * `markdown`, `siteOrigin` and `metrics` are as for createWorker(), except that
 * there is no env here, so `markdown: true` without a `siteOrigin` throws.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response>, onDecision?: (snapshot: unknown) => unknown, analytics?: ((event: object) => unknown) | object | null | false, markdown?: boolean, siteOrigin?: string | null, metrics?: boolean }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createHandleRequest({
  paths = DEFAULT_PATHS, upstream = (request) => fetch(request), onDecision, analytics, markdown = false, siteOrigin = null, metrics = false,
} = {}) {
  const publicOrigin = assertSiteOrigin(siteOrigin);
  if (markdown === true && publicOrigin === null) throw new TypeError("siteOrigin is required when markdown is true");
  const enrolled = normalizePaths(paths);
  // Only core's own decision snapshot reaches the observer; this adapter adds nothing.
  const handler = makeHandler(enrolled, upstream, wrapOnDecision(onDecision));
  const options = analyticsOptions(analytics);
  const collector = options && createCollector(options, enrolled);
  return function handleRequest(request) {
    return handler(request, {
      markdown: markdown === true, siteOrigin: publicOrigin, metrics: metrics === true, tracker: collector ? collector.startRequest(request) : null,
    });
  };
}

/**
 * Build a Worker module object. `env.MARQUE_PATHS` (comma-separated exact paths)
 * overrides `paths` when set. `onDecision` is optional and off by default.
 * `env.MARQUE_READER_NO_TRANSFORM` set to the exact string "true" adds
 * `no-transform` to generated reader output only. Default off.
 *
 * Response analytics is off by default. `analytics` turns it on for the whole
 * Worker; per env, a `MARQUE_ANALYTICS` Analytics Engine binding or
 * `MARQUE_ANALYTICS_JSON` set to the exact string "true" does. See README.md.
 *
 * `markdown` lets core answer readers whose Accept prefers it with Markdown.
 * `metrics` adds the serving format and processing time to analytics events, and
 * does nothing without analytics. Both are off by default. Per env,
 * `MARQUE_MARKDOWN` and `MARQUE_METRICS` override them: exactly "true" turns one
 * on, exactly "false" turns it off, and anything else keeps the option.
 *
 * `siteOrigin` is the site's public origin, such as "https://example.com". Markdown
 * names the page and resolves its links with it, never with the request's own host.
 * `MARQUE_SITE_ORIGIN` replaces it per env. While Markdown is on without a valid one,
 * readers keep getting compact HTML. An invalid option throws here.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response>, onDecision?: (snapshot: unknown) => unknown, analytics?: ((event: object) => unknown) | object | null | false, markdown?: boolean, siteOrigin?: string | null, metrics?: boolean }} options
 */
export function createWorker({
  paths = DEFAULT_PATHS, upstream = (request) => fetch(request), onDecision, analytics, markdown = false, siteOrigin = null, metrics = false,
} = {}) {
  const codeSiteOrigin = assertSiteOrigin(siteOrigin);
  const safeOnDecision = wrapOnDecision(onDecision);
  const baseAnalytics = analyticsOptions(analytics);
  const collectorFor = createCollectorCache(baseAnalytics);
  const enroll = (list) => {
    const enrolled = normalizePaths(list);
    return { enrolled, handler: makeHandler(enrolled, upstream, safeOnDecision) };
  };
  const fallback = enroll(paths);
  const byEnv = new Map();
  return {
    fetch(request, env, ctx) {
      // Fail open: on an unhandled exception Cloudflare forwards the request to the
      // origin instead of returning an error page (1101). Called first, so it is set
      // before any Marque code can throw.
      try {
        if (ctx && typeof ctx.passThroughOnException === "function") {
          ctx.passThroughOnException()?.then?.(undefined, () => {});
        }
      } catch {
        // A ctx without a working passThroughOnException must never break the request.
      }
      const readerNoTransform = Boolean(env && env.MARQUE_READER_NO_TRANSFORM === "true");
      const override = env && typeof env.MARQUE_PATHS === "string" ? env.MARQUE_PATHS.trim() : "";
      let route = fallback;
      if (override) {
        route = byEnv.get(override);
        if (!route) {
          route = enroll(override);
          byEnv.set(override, route);
        }
      }
      return route.handler(request, {
        readerNoTransform,
        markdown: envFlag(env?.MARQUE_MARKDOWN, markdown === true),
        siteOrigin: resolveSiteOrigin(env?.MARQUE_SITE_ORIGIN, codeSiteOrigin),
        metrics: envFlag(env?.MARQUE_METRICS, metrics === true),
        tracker: startTracker(request, route, override, baseAnalytics, collectorFor, env, ctx),
      });
    },
  };
}

// Ready for `wrangler deploy`. The global fetch is resolved per request, so the
// Worker's subrequest goes to the origin through Cloudflare's cache.
export default createWorker();
