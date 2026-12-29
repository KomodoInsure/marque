// Marque Cloudflare Worker adapter. Standard Web APIs only, so it runs natively
// on Workers (and under Node 22+ / Bun for tests). All optimisation and policy
// decisions come from core, and optional response analytics from analytics/; this
// file only wires them to a Worker.
import { inspectRequestDelivery, optimize, prepareActions, shouldOptimize } from "../../core/index.mjs";
import {
  buildActionTable,
  createActionExposureRecorder,
  createAgentObservationAnalyticsEngineSink,
  createAnalyticsCollector,
  createAnalyticsEngineSink,
  createJsonLineSink,
  EVENT_REASONS_BY_RESULT,
  isSafePageAlias,
  normalizeEnvironment,
  readerFamily,
} from "../../analytics/index.mjs";

// Exact URL paths. Never wildcards or prefixes. Keep in step with wrangler.toml routes.
export const DEFAULT_PATHS = Object.freeze(["/pricing", "/guides/migration"]);

// Collectors kept per combination of Analytics Engine bindings, and for all env
// objects without one, and as many action recorders. A deployment needs one; more only appear when its settings change.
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
 * Whether `value` can name the site in an action's URL: an exact origin, as for
 * parseSiteOrigin(), that is https, or http on this machine for local testing.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isTrustedActionOrigin(value) {
  const origin = parseSiteOrigin(value);
  if (origin === null) return false;
  const { protocol, hostname } = new URL(origin);
  return protocol === "https:" || hostname === "127.0.0.1" || hostname === "[::1]" || /(?:^|\.)localhost$/.test(hostname);
}

/** Core's prepared actions for these enrolled paths, or null when there are none or any of them is invalid. */
function actionsForPaths(actions, enrolled) {
  try {
    const prepared = prepareActions(actions, { paths: enrolled });
    return prepared.actions.length > 0 ? prepared : null;
  } catch {
    return null;
  }
}

/**
 * The actions for one enrolled path list, by env.MARQUE_ACTIONS. Unset or empty keeps
 * the option set in code. Anything else replaces it, so an invalid value means no
 * actions, never the option. Only the last value is remembered, valid or not: a
 * deployment has one.
 * @param {object} codeActions from prepareActions()
 * @param {string[]} enrolled
 * @returns {(envValue: unknown) => object | null}
 */
function createActionsResolver(codeActions, enrolled) {
  const fromCode = actionsForPaths(codeActions, enrolled);
  let lastValue;
  let lastActions = null;
  return function actionsFor(envValue) {
    if (envValue === undefined || envValue === "") return fromCode;
    if (typeof envValue !== "string") return null;
    if (envValue !== lastValue) {
      let parsed = null; // which prepareActions() refuses
      try {
        parsed = JSON.parse(envValue);
      } catch {
        // Not JSON, so no actions.
      }
      lastActions = actionsForPaths(parsed, enrolled);
      lastValue = envValue;
    }
    return lastActions;
  };
}

// A copy with another Accept could get the wrong answer to a conditional request, and
// would no longer match a signature.
const KEEP_ACCEPT_HEADERS = [
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
  "signature", "signature-input", "signature-agent",
];

const pathnameOf = (request) => new URL(request.url).pathname;

/**
 * The request for the origin with fetchHtmlForActions on. Some origins answer an Accept
 * that names Markdown with their own Markdown, which core cannot add an action to. An
 * eligible request for a page that has one asks for HTML instead. Every other request
 * is returned as it is. The caller still gives core the request that came in.
 * @param {Request} request an eligible request
 * @param {{ actions: { path: string }[] }} actions
 * @returns {Request}
 */
function requestForHtml(request, actions) {
  try {
    if (!/text\/markdown/i.test(request.headers.get("accept") || "")) return request;
    if (KEEP_ACCEPT_HEADERS.some((name) => request.headers.has(name))) return request;
    const pathname = pathnameOf(request);
    if (!actions.actions.some(({ path }) => path === pathname)) return request;
    const headers = new Headers(request.headers);
    headers.set("accept", "text/html");
    return new Request(request, { headers, redirect: request.redirect ?? "manual" });
  } catch {
    return request;
  }
}

// The trusted evidence core takes while serving. It can only turn a request down.
const SERVING_EVIDENCE_KEYS = ["host", "verifiedSignature", "verifySignature"];
// The trusted evidence core's classifyAgent() takes, and all that is kept of a custom answer.
const EVIDENCE_KEYS = [...SERVING_EVIDENCE_KEYS, "clientIp", "ipRanges"];

/** The given keys of `source` that are set. */
const pickSet = (source, keys) =>
  Object.fromEntries(keys.map((key) => [key, source?.[key]]).filter(([, value]) => value !== undefined));

/** Whether a value is a promise or acts like one. A rejection is absorbed: nobody waits for it. */
function isAsyncResult(value) {
  if (typeof value?.then !== "function") return false;
  Promise.resolve(value).catch(() => {});
  return true;
}

/**
 * A signature check that runs on its first use and at most once, always on the
 * request the Worker received. Core asks for it in each of its own steps, and the
 * check may be costly or accept a nonce only once. A check that throws or returns
 * a promise proves nothing, which core reads from undefined.
 */
function verifyOnce(verify, evidence, request) {
  let isDone = false;
  let answer;
  return function verifySignature() {
    if (!isDone) {
      isDone = true;
      try {
        const result = Reflect.apply(verify, evidence, [request]);
        answer = isAsyncResult(result) ? undefined : result;
      } catch {
        // No answer.
      }
    }
    return answer;
  };
}

/**
 * The default evidence source: none. Core verifies an agent only when the platform
 * names its family. Cloudflare's own flags (verifiedBot, signedAgent and
 * verifiedBotCategory on the request's `cf`) say that some bot was verified, not
 * which one, and joining them to a User-Agent would verify a name anyone can type.
 * A deployment that can map a platform signal to a family passes `getAgentEvidence`.
 * @returns {{}}
 */
export function getCloudflareAgentEvidence() {
  return {};
}

/**
 * An evidence source: the given function, isolated, or the default without one.
 * It gets the request the Worker received, whose `cf` a copy would not have, and
 * is asked once per request, however many of its users ask. So is its verifySignature.
 * Only EVIDENCE_KEYS are kept, so an answer can set no other option of core's.
 * Null means that a custom source failed: it threw or returned a promise.
 * @param {unknown} custom
 * @returns {(request: Request) => object | null}
 */
function wrapAgentEvidence(custom) {
  if (typeof custom !== "function") return getCloudflareAgentEvidence;
  const answers = new WeakMap();
  const ask = (request) => {
    try {
      const evidence = custom(request);
      if (isAsyncResult(evidence)) return null;
      const kept = pickSet(evidence, EVIDENCE_KEYS);
      if (typeof kept.verifySignature === "function") kept.verifySignature = verifyOnce(kept.verifySignature, evidence, request);
      return kept;
    } catch {
      return null;
    }
  };
  return function safeAgentEvidence(request) {
    if (request === null || typeof request !== "object") return null;
    if (!answers.has(request)) answers.set(request, ask(request));
    return answers.get(request);
  };
}

/**
 * Who vouches for an agent, for serving and for analytics. The Worker's own source
 * is shared by both. One set under `analytics` labels events only and never reaches
 * serving: turning analytics on or off must not change a response.
 * @param {unknown} workerSource
 * @param {unknown} analyticsSource
 */
function evidenceSources(workerSource, analyticsSource) {
  const servingEvidence = wrapAgentEvidence(workerSource);
  return {
    servingEvidence,
    analyticsEvidence: typeof workerSource === "function" ? servingEvidence : wrapAgentEvidence(analyticsSource),
  };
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

const createCollector = (options, enrolled, agentEvidence) =>
  createAnalyticsCollector({ ...options, getAgentEvidence: (request) => agentEvidence(request) ?? {}, paths: enrolled, adapter: "cloudflare" });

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
 * An Analytics Engine binding as it is, or null for anything else.
 * @param {unknown} binding
 * @returns {{ writeDataPoint: Function } | null}
 */
const datasetFrom = (binding) =>
  (binding !== null && typeof binding === "object" && typeof binding.writeDataPoint === "function" ? binding : null);

/**
 * Whether this `env` turns on an analytics destination. Allocates nothing.
 * @param {Record<string, unknown> | null | undefined} env
 * @returns {boolean}
 */
function hasEnvAnalytics(env) {
  if (!env || env.MARQUE_ANALYTICS_ENABLED === "false") return false;
  if (env.MARQUE_ANALYTICS_JSON === "true") return true;
  return datasetFrom(env.MARQUE_ANALYTICS) !== null || datasetFrom(env.MARQUE_AGENT_ANALYTICS) !== null;
}

/** Collectors for one MARQUE_ANALYTICS binding, or for none, by MARQUE_AGENT_ANALYTICS binding and then settings. */
const createBuckets = () => ({ byAgent: new WeakMap(), withoutAgent: new Map() });

/** The value of `key`, made on its first use. */
function getOrCreate(map, key, create) {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

/** What an event says about this `env`: its environment label, and the page aliases as they were set. */
function envLabels(base, env) {
  // The deployment's own label wins. Only an unset or empty one falls back: 0 and
  // false are unrecognised, so "test".
  const label = env?.MARQUE_ANALYTICS_ENV;
  const hasEnvLabel = label !== undefined && label !== null && label !== "";
  const aliases = env?.MARQUE_ANALYTICS_PAGE_ALIASES;
  return {
    environment: normalizeEnvironment(hasEnvLabel ? label : base?.environment),
    aliasesJson: typeof aliases === "string" ? aliases : "",
  };
}

/** Whether this `env` adds JSON lines to what the programmatic options write. */
const hasEnvJsonLog = (base, env) => env?.MARQUE_ANALYTICS_ENABLED !== "false" && env?.MARQUE_ANALYTICS_JSON === "true" && base?.jsonLog !== true;

/**
 * Per-Worker collector lookup: the programmatic options plus whatever this `env`
 * turns on. A collector is built on the first counted request for its settings
 * and reused while every one of them is unchanged. All of them are read again on
 * each call, so an edited or different `env` never gets another one's sink, label
 * or aliases. Collectors hold no request state, and nothing about a request or
 * its ctx is kept here.
 * @param {object | null} base from analyticsOptions()
 * @param {(request: Request) => object | null} getAgentEvidence
 * @returns {(route: { enrolled: string[] }, override: string, env: Record<string, unknown> | null | undefined, observeAgents: boolean) => object | null}
 */
function createCollectorCache(base, getAgentEvidence) {
  const baseAliases = aliasEntries(base?.pageAliases);
  const baseDataset = datasetFrom(base?.analyticsEngine);
  const baseAgentDataset = datasetFrom(base?.agentAnalyticsEngine);
  const byDataset = new WeakMap(); // weak, here and in createBuckets(), so no binding is kept alive from here
  const withoutDataset = createBuckets();

  return function collectorFor(route, override, env, observeAgents) {
    const disabled = Boolean(env && env.MARQUE_ANALYTICS_ENABLED === "false");
    // Skip a destination the programmatic options already write to: one event, one row.
    const binding = disabled ? null : datasetFrom(env?.MARQUE_ANALYTICS);
    const dataset = binding !== baseDataset ? binding : null;
    // Agent observations have their own binding, which gets nothing else, so it is not even read without them.
    const agentBinding = disabled || !observeAgents ? null : datasetFrom(env?.MARQUE_AGENT_ANALYTICS);
    const agentDataset = agentBinding !== baseAgentDataset ? agentBinding : null;
    const json = hasEnvJsonLog(base, env);
    if (base === null && dataset === null && agentDataset === null && !json) return null;

    const { environment, aliasesJson } = envLabels(base, env);
    const buckets = dataset === null ? withoutDataset : getOrCreate(byDataset, dataset, createBuckets);
    const bucket = agentDataset === null ? buckets.withoutAgent : getOrCreate(buckets.byAgent, agentDataset, () => new Map());
    const key = `${override}\0${json ? 1 : 0}\0${observeAgents ? 1 : 0}\0${environment}\0${aliasesJson}`;
    let collector = bucket.get(key);
    if (!collector) {
      collector = createCollector({
        ...base,
        // The collector knows that each of these holds one kind of event, and does not track a
        // request it has nowhere to store. A general sink, needed for a second dataset, gets both.
        analyticsEngine: baseDataset ?? dataset,
        agentAnalyticsEngine: baseAgentDataset ?? agentDataset,
        sinks: [
          ...(Array.isArray(base?.sinks) ? base.sinks : []),
          baseDataset && dataset && createAnalyticsEngineSink(dataset),
          baseAgentDataset && agentDataset && createAgentObservationAnalyticsEngineSink(agentDataset),
          json && createJsonLineSink(),
        ].filter(Boolean),
        environment,
        observeAgents,
        pageAliases: new Map([...baseAliases, ...envAliasEntries(aliasesJson)]),
      }, route.enrolled, getAgentEvidence);
      if (bucket.size >= MAX_COLLECTOR_CACHE) bucket.delete(bucket.keys().next().value); // oldest first
      bucket.set(key, collector);
    }
    return collector;
  };
}

/**
 * The action aliases for this `env`. MARQUE_ACTION_IDS, a JSON object like the
 * option, replaces the one set in code, as MARQUE_ACTIONS does for the actions
 * themselves: an invalid value or entry counts nothing, and never falls back to
 * the option. Unset or empty keeps the option, and so does turning env analytics off.
 * @param {Map<string, string>} codeIds from buildActionTable()
 * @returns {{ ids: Map<string, string>, json: string | null }} `json` is null for the option
 */
function createActionIdsResolver(codeIds) {
  const fromCode = { ids: codeIds, json: null };
  let last = null;
  return function actionIdsFor(env) {
    const json = env?.MARQUE_ACTION_IDS;
    if (json === undefined || json === "" || env.MARQUE_ANALYTICS_ENABLED === "false") return fromCode;
    if (typeof json !== "string") return { ids: new Map(), json: "" };
    if (last?.json !== json) {
      let parsed = null; // which has no entries
      try {
        parsed = JSON.parse(json);
      } catch {
        // Not JSON, so nothing is counted.
      }
      last = { ids: buildActionTable(parsed), json };
    }
    return last;
  };
}

/** The action aliases set in code: the option, also when it is empty, else those under `analytics`. */
const codeActionIds = (actionIds, base) => buildActionTable(actionIds !== undefined ? actionIds : base?.actionIds);

/**
 * Per-Worker lookup of what records marque.action.v1 exposures, or null when this
 * `env` counts none. Like the collectors, a recorder is built on its first use and
 * reused while every setting is unchanged. It writes where the collector does,
 * except to Analytics Engine: a dataset has fixed columns, which cannot hold these events.
 * @param {object | null} base from analyticsOptions()
 * @param {Map<string, string>} codeIds
 * @returns {(route: { enrolled: string[] }, override: string, env: Record<string, unknown> | null | undefined) => object | null}
 */
function createExposureCache(base, codeIds) {
  const actionIdsFor = createActionIdsResolver(codeIds);
  const baseAliases = aliasEntries(base?.pageAliases);
  const recorders = new Map();

  return function exposuresFor(route, override, env) {
    const { ids, json: idsJson } = actionIdsFor(env);
    const json = hasEnvJsonLog(base, env);
    if (ids.size === 0 || (base === null && !json)) return null;
    const { environment, aliasesJson } = envLabels(base, env);
    const key = JSON.stringify([override, json, environment, aliasesJson, idsJson]);
    if (!recorders.has(key)) {
      const recorder = createActionExposureRecorder({
        ...base,
        sinks: [...(Array.isArray(base?.sinks) ? base.sinks : []), ...(json ? [createJsonLineSink()] : [])],
        environment,
        pageAliases: new Map([...baseAliases, ...envAliasEntries(aliasesJson)]),
        actionIds: ids,
        paths: route.enrolled,
        adapter: "cloudflare",
      });
      if (recorders.size >= MAX_COLLECTOR_CACHE) recorders.delete(recorders.keys().next().value); // oldest first
      recorders.set(key, recorder);
    }
    return recorders.get(key);
  };
}

/** This ctx's waitUntil as a function that never throws, or undefined without one. */
const safeWaitUntil = (ctx) => (ctx && typeof ctx.waitUntil === "function"
  ? (promise) => {
    try {
      return ctx.waitUntil(promise); // returned so that a rejection is contained too
    } catch {
      return undefined;
    }
  }
  : undefined);

/**
 * This request's analytics tracker, or null when analytics is off or the request
 * is not counted. Never throws. Cheapest checks first: with analytics off neither
 * the request nor any label is read, and with it on, browsers and crawlers are
 * dismissed before labels or aliases are read or a collector is looked up. With
 * `observeAgents` on, the collector alone decides which clients are counted.
 */
function startTracker(request, route, override, base, collectorFor, env, ctx, observeAgents, getAgentEvidence) {
  try {
    if (base === null && !hasEnvAnalytics(env)) return null;
    if (route.enrolled.length === 0 || request == null || request.method !== "GET") return null;
    if (!observeAgents && readerFamily(request.headers?.get?.("user-agent")) === null) return null;
    const collector = collectorFor(route, override, env, observeAgents);
    if (collector === null) return null;
    const waitUntil = safeWaitUntil(ctx);
    return collector.startRequest(request, observeAgents ? { waitUntil, agentEvidence: getAgentEvidence(request) ?? {} } : { waitUntil });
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

/**
 * Why core leaves this request alone, for an observed agent's event, or undefined to
 * let analytics work it out. Events about a named reader keep their own fixed list of
 * reasons, so any other one is recorded there as "request_bypass".
 */
function bypassReason(request, enrolled, tracker, options) {
  try {
    const reason = inspectRequestDelivery(request, enrolled, options).reason;
    if (typeof reason !== "string") return undefined;
    return tracker.reader === null || EVENT_REASONS_BY_RESULT.original.includes(reason) ? reason : "request_bypass";
  } catch {
    return undefined;
  }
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

/** What records the exposures of a page that has an action, or null. Never throws. */
function exposureRecordingFor(getRecordExposures, activeActions, pathname) {
  try {
    return activeActions?.actions.some(({ path }) => path === pathname) ? (getRecordExposures?.() ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * Build the request handler for one enrolled path list. Everything in its second
 * argument is passed per request, so one handler serves requests with different
 * env flags and analytics destinations. Without a siteOrigin, Markdown stays off,
 * and without Markdown so does markdownByAccept. Without one that
 * isTrustedActionOrigin() accepts, so do actions.
 * @param {string[]} enrolled
 * @param {(request: Request) => Promise<Response>} upstream
 * @param {((snapshot: unknown) => void) | undefined} safeOnDecision
 * @param {(request: Request) => object | null} servingEvidence
 * @returns {(request: Request, options?: { readerNoTransform?: boolean, markdown?: boolean, markdownForReaders?: boolean, markdownByAccept?: boolean, siteOrigin?: string | null, metrics?: boolean, observeAgents?: boolean, tracker?: object | null, actions?: object | null, fetchHtmlForActions?: boolean, getRecordExposures?: () => ((deliveries: object[], event: object | null) => unknown) | null }) => Promise<Response>}
 */
function makeHandler(enrolled, upstream, safeOnDecision, servingEvidence) {
  return async function handleRequest(request, {
    readerNoTransform = false, markdown: isMarkdownOn = false, markdownForReaders = false, markdownByAccept = false, siteOrigin = null, metrics = false,
    observeAgents = false, tracker = null, actions = null, fetchHtmlForActions = false,
    getRecordExposures = undefined,
  } = {}) {
    const markdown = isMarkdownOn && siteOrigin !== null;
    // Actions change what a rewritten page says, never who gets one, so they stay out of `policy`.
    const activeActions = actions !== null && actions.actions.length > 0 && isTrustedActionOrigin(siteOrigin) ? actions : null;
    // What the Worker's own source knows about the sender always reaches core, where it can
    // only turn a request down. When the source fails nobody knows who is asking, so only
    // named readers are served.
    const evidence = enrolled.length > 0 ? servingEvidence(request) : null;
    const forReaders = markdown && markdownForReaders;
    const byAccept = markdown && markdownByAccept && evidence !== null;
    const defensive = pickSet(evidence, SERVING_EVIDENCE_KEYS);
    const hasPolicyOptions = byAccept || Object.keys(defensive).length > 0;
    const policy = { ...(markdown ? { markdown: true } : {}), ...(forReaders ? { markdownForReaders: true } : {}), ...(byAccept ? { markdownByAccept: true } : {}), ...defensive };
    let eligible = false;
    try {
      eligible = enrolled.length > 0 && (hasPolicyOptions
        ? shouldOptimize(request, enrolled, policy)
        : shouldOptimize(request, enrolled));
    } catch {
      eligible = false;
    }
    // Browsers and every ineligible request: stream straight through, no buffering.
    if (!eligible && !tracker) return upstream(request);

    let originResponse;
    try {
      originResponse = await upstream(eligible && fetchHtmlForActions && activeActions !== null ? requestForHtml(request, activeActions) : request);
    } catch (error) {
      tracker?.recordError(error, metrics ? servingMeta({ markdown, metrics }) : undefined);
      throw error;
    }
    if (!eligible) {
      // Why the page was left alone is a fact about serving, so only its evidence counts here.
      const reason = observeAgents ? bypassReason(request, enrolled, tracker, policy) : undefined;
      const meta = metrics || reason ? { ...(metrics ? servingMeta({ markdown, metrics }) : {}), ...(reason ? { reason } : {}) } : undefined;
      tracker.recordBypassResponse(originResponse, request, enrolled, meta);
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
    // Only collected here, and recorded once there is a response to serve.
    const delivered = [];
    const recordExposures = activeActions === null ? null : exposureRecordingFor(getRecordExposures, activeActions, pathnameOf(request));
    let result;
    try {
      // Markdown names the page and resolves its links with `url`, and core adds no action
      // without it, in either format. The incoming host can be a workers.dev name, a
      // loopback address or whatever a client sent, so only siteOrigin is used. Core still
      // gets the request as it came in, which is what a signature covers.
      const options = {
        ...(observer ? { onDecision: observer } : {}),
        ...policy,
        ...(markdown || activeActions !== null ? { url: siteOrigin + pathnameOf(request) } : {}),
        ...(activeActions !== null ? { actions: activeActions } : {}),
        ...(recordExposures !== null ? { onActionDelivery: (delivery) => { delivered.push(delivery); } } : {}),
        ...(isTimed ? { onProcessingStart: () => { startedAt = monotonicNow(); } } : {}),
      };
      result = await (observer || markdown || hasPolicyOptions || activeActions !== null
        ? optimize(request, originResponse, enrolled, options)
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
    const rewritten = result !== originResponse;
    let event = null;
    if (tracker) {
      const format = rewritten && (markdown || metrics) ? formatOf(result, decidedFormat) : null;
      event = tracker.recordResponse(result, { rewritten, ...servingMeta({ markdown, metrics }, format, processingUs) });
    }
    if (rewritten && delivered.length > 0) recordExposures(delivered, event);
    return result;
  };
}

/**
 * The test hook shared by every Marque adapter. `analytics` is off by default:
 * pass a function to receive each event, or createAnalyticsCollector() options.
 * `markdown`, `siteOrigin` and `metrics` are as for createWorker(), except that
 * there is no env here, so `markdown: true` without a `siteOrigin` throws.
 * `observeAgents`, `markdownByAccept`, `getAgentEvidence` and `fetchHtmlForActions`
 * are the same too. So is `actions`, except that the list is checked in full here: an
 * entry that does not fit `paths`, or a list without a usable `siteOrigin`, throws.
 * `actionIds` is the same as well: without `actions` and `analytics` it does nothing.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response>, onDecision?: (snapshot: unknown) => unknown, analytics?: ((event: object) => unknown) | object | null | false, markdown?: boolean, markdownForReaders?: boolean, siteOrigin?: string | null, metrics?: boolean, observeAgents?: boolean, markdownByAccept?: boolean, getAgentEvidence?: (request: Request) => object | null | undefined, actions?: object[] | object, fetchHtmlForActions?: boolean, actionIds?: Record<string, string> | Map<string, string> }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createHandleRequest({
  paths = DEFAULT_PATHS, upstream = (request) => fetch(request), onDecision, analytics, markdown = false, markdownForReaders = false, siteOrigin = null, metrics = false,
  observeAgents = false, markdownByAccept = false, getAgentEvidence, actions, fetchHtmlForActions = false, actionIds,
} = {}) {
  const publicOrigin = assertSiteOrigin(siteOrigin);
  if (markdown === true && publicOrigin === null) throw new TypeError("siteOrigin is required when markdown is true");
  const enrolled = normalizePaths(paths);
  const prepared = prepareActions(actions, { paths: enrolled });
  if (prepared.actions.length > 0 && !isTrustedActionOrigin(publicOrigin)) {
    throw new TypeError("siteOrigin is required when actions are set, and must be an https origin, or http on localhost, 127.0.0.1 or [::1]");
  }
  const options = analyticsOptions(analytics);
  const { servingEvidence, analyticsEvidence } = evidenceSources(getAgentEvidence, options?.getAgentEvidence);
  // Only core's own decision snapshot reaches the observer; this adapter adds nothing.
  const handler = makeHandler(enrolled, upstream, wrapOnDecision(onDecision), servingEvidence);
  const isObserving = observeAgents === true || options?.observeAgents === true;
  const collector = options && createCollector({ ...options, observeAgents: isObserving }, enrolled, analyticsEvidence);
  const exposures = options && createExposureCache(options, codeActionIds(actionIds, options))({ enrolled }, "", undefined);
  const track = (request) =>
    (isObserving ? collector.startRequest(request, { agentEvidence: analyticsEvidence(request) ?? {} }) : collector.startRequest(request));
  return function handleRequest(request) {
    return handler(request, {
      markdown: markdown === true, markdownForReaders: markdownForReaders === true, markdownByAccept: markdownByAccept === true, siteOrigin: publicOrigin, metrics: metrics === true,
      observeAgents: isObserving, tracker: collector ? track(request) : null,
      actions: prepared, fetchHtmlForActions: fetchHtmlForActions === true, getRecordExposures: () => exposures && ((delivered, event) => exposures.record(request, delivered, { event })),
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
 * `MARQUE_ANALYTICS_JSON` set to the exact string "true" does. A second binding,
 * `MARQUE_AGENT_ANALYTICS`, stores the agents that `observeAgents` adds, and only
 * those. In code it is `analytics.agentAnalyticsEngine`. See README.md.
 *
 * `markdown` lets core answer readers whose Accept prefers it with Markdown.
 * `markdownForReaders` (also off by default, and nothing without `markdown` and a
 * valid site origin) serves Markdown directly to the three named readers even when
 * Accept does not ask for it, unless Accept explicitly refuses it (`q=0`) or is
 * malformed. Per env, `MARQUE_MARKDOWN_FOR_READERS` overrides it like `MARQUE_MARKDOWN`.
 * `metrics` adds the serving format and processing time to analytics events, and
 * does nothing without analytics. Both are off by default. Per env,
 * `MARQUE_MARKDOWN` and `MARQUE_METRICS` override them: exactly "true" turns one
 * on, exactly "false" turns it off, and anything else keeps the option.
 *
 * `siteOrigin` is the site's public origin, such as "https://example.com". Markdown
 * names the page and resolves its links with it, never with the request's own host.
 * `MARQUE_SITE_ORIGIN` replaces it per env. While Markdown is on without a valid one,
 * readers keep getting compact HTML. An invalid option throws here.
 *
 * Two more independent options, both off by default. `observeAgents` lets analytics
 * count agents beyond the named readers and never changes a response; it can also be
 * set as `analytics.observeAgents`, and does nothing without analytics.
 * `markdownByAccept` lets core answer other clients whose Accept prefers Markdown,
 * and does nothing unless Markdown is on with a valid site origin. Per env,
 * `MARQUE_OBSERVE_AGENTS` and `MARQUE_MARKDOWN_BY_ACCEPT` override them like
 * `MARQUE_MARKDOWN` does. `getAgentEvidence(request)` supplies platform verification
 * for either one, such as `{ host: { verified: true, family } }`. It is synchronous,
 * gets the original request with its `cf`, and must never take a family from a header.
 * Even with both off, what it proves can turn down a named reader, never let one in.
 * `analytics.getAgentEvidence` is used without it, for events alone.
 *
 * `actions` lists the site's own read-only GET endpoints by page, as core's
 * prepareActions() takes them. Core adds them to the pages it rewrites, as HTML or
 * Markdown, and never calls them. `MARQUE_ACTIONS`, the same list as JSON, replaces
 * the option per env, and "[]" turns it off. Actions need a `siteOrigin` that is
 * https, or http on this machine, even without Markdown. A malformed option throws
 * here. An invalid variable, an entry that does not fit the enrolled paths or a
 * missing site origin turns every action off without an error, because the paths and
 * the origin can come from env.
 *
 * `fetchHtmlForActions` is for origins that answer readers with Markdown of their own.
 * An eligible request for a page with an action that names Markdown in Accept is then
 * sent to the origin with `Accept: text/html`, unless it is conditional or signed. Off
 * by default, and `MARQUE_FETCH_HTML_FOR_ACTIONS` overrides it like `MARQUE_MARKDOWN`.
 *
 * `actionIds` counts the pages served with those actions: it maps an endpoint path to
 * an alias, such as `{ "/api/availability": "check_stock" }`, and each configured action
 * in a rewritten page then adds one marque.action.v1 `exposure` event with that alias,
 * never the endpoint. It does nothing without `actions` and analytics, and nothing in
 * Analytics Engine, whose fixed columns cannot hold these events. It replaces
 * `analytics.actionIds`. `MARQUE_ACTION_IDS`, the same map as JSON, replaces both per
 * env, and "{}" turns it off. Invalid entries are ignored, and an invalid variable
 * counts nothing. `MARQUE_ANALYTICS_ENABLED` "false" ignores the variable.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response>, onDecision?: (snapshot: unknown) => unknown, analytics?: ((event: object) => unknown) | object | null | false, markdown?: boolean, markdownForReaders?: boolean, siteOrigin?: string | null, metrics?: boolean, observeAgents?: boolean, markdownByAccept?: boolean, getAgentEvidence?: (request: Request) => object | null | undefined, actions?: object[] | object, fetchHtmlForActions?: boolean, actionIds?: Record<string, string> | Map<string, string> }} options
 */
export function createWorker({
  paths = DEFAULT_PATHS, upstream = (request) => fetch(request), onDecision, analytics, markdown = false, markdownForReaders = false, siteOrigin = null, metrics = false,
  observeAgents = false, markdownByAccept = false, getAgentEvidence, actions, fetchHtmlForActions = false, actionIds,
} = {}) {
  const codeSiteOrigin = assertSiteOrigin(siteOrigin);
  // The shape only. Whether the entries fit the enrolled paths depends on env too.
  const codeActions = prepareActions(actions);
  const safeOnDecision = wrapOnDecision(onDecision);
  const baseAnalytics = analyticsOptions(analytics);
  const { servingEvidence, analyticsEvidence } = evidenceSources(getAgentEvidence, baseAnalytics?.getAgentEvidence);
  const codeObserveAgents = observeAgents === true || baseAnalytics?.observeAgents === true;
  const collectorFor = createCollectorCache(baseAnalytics, analyticsEvidence);
  const exposuresFor = createExposureCache(baseAnalytics, codeActionIds(actionIds, baseAnalytics));
  const enroll = (list) => {
    const enrolled = normalizePaths(list);
    return {
      enrolled,
      handler: makeHandler(enrolled, upstream, safeOnDecision, servingEvidence),
      actionsFor: createActionsResolver(codeActions, enrolled),
    };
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
      const isObserving = envFlag(env?.MARQUE_OBSERVE_AGENTS, codeObserveAgents);
      return route.handler(request, {
        readerNoTransform,
        markdown: envFlag(env?.MARQUE_MARKDOWN, markdown === true),
        markdownForReaders: envFlag(env?.MARQUE_MARKDOWN_FOR_READERS, markdownForReaders === true),
        markdownByAccept: envFlag(env?.MARQUE_MARKDOWN_BY_ACCEPT, markdownByAccept === true),
        siteOrigin: resolveSiteOrigin(env?.MARQUE_SITE_ORIGIN, codeSiteOrigin),
        metrics: envFlag(env?.MARQUE_METRICS, metrics === true),
        observeAgents: isObserving,
        tracker: startTracker(request, route, override, baseAnalytics, collectorFor, env, ctx, isObserving, analyticsEvidence),
        actions: route.actionsFor(env?.MARQUE_ACTIONS),
        fetchHtmlForActions: envFlag(env?.MARQUE_FETCH_HTML_FOR_ACTIONS, fetchHtmlForActions === true),
        getRecordExposures: () => {
          const exposures = exposuresFor(route, override, env);
          if (exposures === null) return null;
          const waitUntil = safeWaitUntil(ctx);
          return (delivered, event) => exposures.record(request, delivered, { event, waitUntil });
        },
      });
    },
  };
}

// Ready for `wrangler deploy`. The global fetch is resolved per request, so the
// Worker's subrequest goes to the origin through Cloudflare's cache.
export default createWorker();
