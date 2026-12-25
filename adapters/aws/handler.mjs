// Marque AWS Layer 2: regional Lambda Function URL (payload format 2.0) handler.
// Runtime: nodejs22.x / nodejs24.x, ESM, async, no callbacks, no dependencies.
// Contract: lambda-url-v2.contract.md. Tests: lambda-url-v2.contract.test.mjs.
//
// Lambda handler string: handler.handler (zip root) — see "Packaging" in the contract.

import { readFileSync } from "node:fs";

// ---------------------------------------------------------------------------
// Module resolution: "#marque/core" and "#marque/analytics" (package.json "imports" -> ./core/
// and ./analytics/, present in the packaged zip) or, in the repository checkout, ../../core/
// and ../../analytics/. All are resolved together so they always come from the same copy.
// ---------------------------------------------------------------------------

const RESOLUTION_ERRORS = new Set([
  "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_INVALID_PACKAGE_TARGET",
]);

async function loadModules() {
  try {
    return await Promise.all([import("#marque/core"), import("#marque/core/policy"), import("#marque/analytics")]);
  } catch (packaged) {
    if (!RESOLUTION_ERRORS.has(packaged?.code)) throw packaged;
    try {
      return await Promise.all([import("../../core/index.mjs"), import("../../core/policy.mjs"), import("../../analytics/index.mjs")]);
    } catch (checkout) {
      throw new Error(`Marque core and analytics not found via #marque/* (${packaged.code}) or ../../ (${checkout?.code ?? checkout})`);
    }
  }
}

const [coreModule, policyModule, analyticsModule] = await loadModules();

/** The queue modules, resolved the same way. Called only once durable analytics has an event to send. */
async function loadQueueModules() {
  try {
    return await Promise.all([import("#marque/analytics/queue"), import("#marque/analytics/aws")]);
  } catch (packaged) {
    if (!RESOLUTION_ERRORS.has(packaged?.code)) throw packaged;
    return Promise.all([import("../../analytics/queue.mjs"), import("../../analytics/aws.mjs")]);
  }
}

export const { isReader, shouldOptimize, optimize, DEFAULT_MAX_BYTES } = coreModule;
export const UNSAFE_REQUEST_HEADERS = coreModule.UNSAFE_REQUEST_HEADERS ?? policyModule.UNSAFE_REQUEST_HEADERS;
export const CDN_CACHE_HEADERS = coreModule.CDN_CACHE_HEADERS ?? policyModule.CDN_CACHE_HEADERS;
export const directives = coreModule.directives ?? policyModule.directives;
/** Strict RFC 9111 §5.2 directive parser from core: `(value) => { names: Set, malformed: boolean }`. */
export const parseDirectives = coreModule.parseDirectives ?? policyModule.parseDirectives;
if (typeof parseDirectives !== "function") {
  throw new Error("Marque core is too old: core/policy.mjs must export parseDirectives");
}
const responseEligibility = coreModule.responseEligibility ?? policyModule.responseEligibility;
/** Core's reasoned inspection. An older or custom core without it still decides, with one generic reason. */
const inspectResponseEligibility = coreModule.inspectResponseEligibility ?? policyModule.inspectResponseEligibility ??
  ((response, maxBytes) => {
    const type = responseEligibility(response, maxBytes);
    return type === null ? { ok: false, reason: "response_ineligible" } : { ok: true, charset: type.charset };
  });

/** The real core, as the default `deps.core`. */
export const defaultCore = Object.freeze({
  isReader, shouldOptimize, optimize, optimizeHtml: coreModule.optimizeHtml,
  inspectRequestDelivery: coreModule.inspectRequestDelivery, // undefined in an older core
  prepareActions: coreModule.prepareActions, // likewise
});

// ---------------------------------------------------------------------------
// Contract constants
// ---------------------------------------------------------------------------

export const LOOP_HEADER = "x-marque-origin-fetch";
export const LOOP_HEADER_VALUE = "1";
export const VIEWER_CREDENTIALS_SIGNAL_HEADER = "x-marque-viewer-credentials";
export const FAIL_SAFE_REASON_HEADER = "x-marque-fail-safe";
export const ORIGIN_FETCH_USER_AGENT = "Marque-Origin-Fetch/1";
export const SIGV4_PREFIX = "AWS4-HMAC-SHA256 ";
export const DEFAULT_TIMEOUT_MS = 5000;
export const MAX_TIMEOUT_MS = 60_000;
// 4 MiB: even base64-encoded (x4/3 ≈ 5.6 MB) it stays under the 6 MB buffered Function URL cap.
export const DEFAULT_MAX_RESPONSE_BYTES = 4_194_304;
// Binary bodies are base64 (x4/3): 4,500,000 bytes -> 6,000,000. Beyond that no binary fits.
export const MAX_RESPONSE_BYTES_LIMIT = 4_500_000;
// Lambda buffered Function URLs cap the SERIALIZED JSON response at 6,291,456 bytes. The
// handler measures the envelope it returns and keeps a margin below that.
export const LAMBDA_URL_MAX_ENVELOPE_BYTES = 6_000_000;

/** Stamped by the Layer 1 CloudFront viewer-request router after it vetted the viewer request. */
export const VARIANT_HEADER = "x-marque-variant";
export const READER_VARIANT = "reader";
/** Sent here only to be counted, by a router built with observeAgents. Never optimized. */
export const OBSERVE_VARIANT = "observe";

/** Viewer credentials, decided by classifyLambdaUrlAuth (never forwarded). */
export const VIEWER_CREDENTIAL_HEADERS = Object.freeze([
  "authorization", "proxy-authorization", "cookie", "poppy-session", VIEWER_CREDENTIALS_SIGNAL_HEADER,
]);

/**
 * core UNSAFE_REQUEST_HEADERS (which includes the framework/RSC headers) minus credentials:
 * presence alone disables optimization. Derived purely from core.
 */
export const NON_CREDENTIAL_BYPASS_HEADERS = Object.freeze([...new Set(UNSAFE_REQUEST_HEADERS)]
  .filter((h) => !VIEWER_CREDENTIAL_HEADERS.includes(h)));

/**
 * Conditional requests are never optimized: a rewrite has no validators, so only the origin can
 * answer 304 or 412. Layer 1 keeps them away from the Lambda; same list as cloudfront-viewer-request.mjs.
 */
export const CONDITIONAL_REQUEST_HEADERS = Object.freeze([
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
]);

/** A signature can cover `accept`, so fetchHtmlForActions leaves a request with any of these as it is. */
export const SIGNED_REQUEST_HEADERS = Object.freeze(["signature", "signature-input", "signature-agent"]);

/** The ONLY viewer headers copied onto every outbound origin fetch. */
export const ORIGIN_REQUEST_HEADER_ALLOWLIST = Object.freeze(["accept", "accept-language"]);

/** Headers the adapter itself sets on every outbound origin fetch. */
export const ORIGIN_REQUEST_FIXED_HEADERS = Object.freeze({
  "user-agent": ORIGIN_FETCH_USER_AGENT,
  "accept-encoding": "identity",
  [LOOP_HEADER]: LOOP_HEADER_VALUE,
});

/**
 * Removed again from every rewrite as defense in depth (core already strips these and
 * CDN_CACHE_HEADERS); guards against a custom core that leaves stale cache lifetimes.
 */
export const REWRITE_STALE_LIFETIME_HEADERS = Object.freeze(["expires", "age", "pragma"]);

export const HOP_BY_HOP_HEADERS = Object.freeze([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
]);

export const FAIL_SAFE_STATUS = Object.freeze({
  "invalid-event": 400,
  "service-auth-required": 403,
  "path-not-enrolled": 404,
  "method-not-allowed": 405,
  "origin-misconfigured": 500,
  "config-invalid": 500,
  "upstream-error": 502,
  "response-too-large": 502,
  "upstream-timeout": 504,
  "loop-detected": 508,
});

const STATUS_TEXT = {
  400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
  500: "Internal Server Error", 502: "Bad Gateway", 504: "Gateway Timeout", 508: "Loop Detected",
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function forbiddenOriginHostReason(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost")) return "loopback host";
  if (/\.lambda-url\.[a-z0-9-]+\.on\.aws$/.test(h)) return "Lambda Function URL host (self-loop)";
  if (h.includes(":") || /^\d+(?:\.\d+){3}$/.test(h)) return "IP literal host";
  return null;
}

/** CloudFront cache-behavior PathPattern limit; enrolled paths must fit one exact pattern. */
export const MAX_PUBLIC_PATH_LENGTH = 255;

function isValidPublicPath(p) {
  if (typeof p !== "string" || !p.startsWith("/") || p.length > MAX_PUBLIC_PATH_LENGTH) return false;
  if (p.includes("//")) return false;
  // `*` would be a CloudFront wildcard; paths are exact.
  if (/[?#%*\\\s\u0000-\u001f\u007f]/.test(p)) return false;
  return !p.split("/").some((seg) => seg === "." || seg === "..");
}

/**
 * The site's public origin, checked. Null means it was not given. Markdown names the page and
 * resolves its links with it, so it must be the operator's own setting: never the backend origin,
 * a request header or requestContext.domainName.
 */
function normalizeSiteOrigin(value, functionUrlDomain) {
  if (value === null) return null;
  let url = null;
  try {
    if (typeof value === "string") url = new URL(value);
  } catch { /* not a URL: refused below */ }
  // The exact match leaves no room for credentials, a path, a query, a fragment, spaces or control
  // characters. The value is not repeated in the message, because it may hold a password.
  if (!url || url.protocol !== "https:" || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new TypeError("siteOrigin must be an exact https origin such as https://www.example.com, with no path, query, fragment or credentials");
  }
  if (/(?:^|\.)invalid\.?$/i.test(url.hostname)) throw new TypeError("siteOrigin host rejected: reserved .invalid name");
  const reason = forbiddenOriginHostReason(url.hostname);
  if (reason) throw new TypeError(`siteOrigin host rejected: ${reason}`);
  const withoutDot = (host) => host.toLowerCase().replace(/\.$/, "");
  if (typeof functionUrlDomain === "string" && functionUrlDomain && withoutDot(functionUrlDomain) === withoutDot(url.hostname)) {
    throw new TypeError("siteOrigin host rejected: equals the Function URL domain");
  }
  return url.origin;
}

/**
 * The site's actions as prepared by the core that will serve them, or null for none. A core that
 * cannot prepare them is refused, so that configured actions are never silently dropped.
 */
function prepareSiteActions(actions, paths, core) {
  if (actions === undefined || (Array.isArray(actions) && actions.length === 0)) return null;
  if (typeof core.prepareActions !== "function") throw new TypeError("actions need a core that exports prepareActions");
  const prepared = core.prepareActions(actions, { paths });
  return prepared.actions.length > 0 ? prepared : null;
}

/** The Lambda runtime's own region, or null. Never a header: those say where a viewer or an edge is. */
const runtimeRegion = (env) => (analyticsModule.isValidRegion(env.AWS_REGION) ? env.AWS_REGION : null);

/** Config-time validation. Throws TypeError on any unsafe configuration. */
export function validateLambdaUrlConfig({
  originBaseUrl,
  paths,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  requireServiceAuth = true,
  functionUrlDomain,
  siteOrigin = null,
  markdown = false,
  metrics = false,
  region = null,
  observeAgents = false,
  markdownByAccept = false,
  actions,
  fetchHtmlForActions = false,
  core,
} = {}) {
  if (typeof originBaseUrl !== "string" || originBaseUrl === "") throw new TypeError("originBaseUrl is required");
  let base;
  try { base = new URL(originBaseUrl); } catch { throw new TypeError("originBaseUrl must be an absolute URL"); }
  if (base.protocol !== "https:") throw new TypeError("originBaseUrl must use https:// (no mixed content)");
  if (base.username || base.password) throw new TypeError("originBaseUrl must not contain credentials");
  if (/[?#]/.test(originBaseUrl)) throw new TypeError("originBaseUrl must not contain a query or fragment");
  const reason = forbiddenOriginHostReason(base.hostname);
  if (reason) throw new TypeError(`originBaseUrl host rejected: ${reason}`);
  if (typeof functionUrlDomain === "string" && functionUrlDomain &&
      functionUrlDomain.toLowerCase().replace(/\.$/, "") === base.hostname.toLowerCase()) {
    throw new TypeError("originBaseUrl host rejected: equals the Function URL domain (self-loop)");
  }
  if (!Array.isArray(paths) || paths.length === 0) throw new TypeError("paths must be a non-empty array");
  for (const p of paths) if (!isValidPublicPath(p)) throw new TypeError(`invalid public path: ${JSON.stringify(p)}`);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TypeError(`timeoutMs must be an integer in 1..${MAX_TIMEOUT_MS}`);
  }
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0 || maxResponseBytes > MAX_RESPONSE_BYTES_LIMIT) {
    throw new TypeError(`maxResponseBytes must be an integer in 1..${MAX_RESPONSE_BYTES_LIMIT}`);
  }
  for (const [name, value] of Object.entries({ requireServiceAuth, markdown, metrics, observeAgents, markdownByAccept, fetchHtmlForActions })) {
    if (typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
  }
  const publicOrigin = normalizeSiteOrigin(siteOrigin, functionUrlDomain);
  if (markdown && publicOrigin === null) throw new TypeError("siteOrigin is required when markdown is true");
  const preparedActions = prepareSiteActions(actions, paths, core ?? defaultCore);
  if (preparedActions !== null && publicOrigin === null) throw new TypeError("siteOrigin is required when actions are configured");
  // The schema's own rule: an event would silently drop any other region.
  if (region !== null && !analyticsModule.isValidRegion(region)) {
    throw new TypeError('region must be a lowercase region code such as "us-east-1", or null');
  }
  return Object.freeze({
    origin: base.origin,
    originHostname: base.hostname.toLowerCase(),
    pathPrefix: base.pathname.replace(/\/+$/, ""),
    paths: Object.freeze([...paths]),
    pathSet: new Set(paths),
    timeoutMs,
    maxResponseBytes,
    requireServiceAuth,
    siteOrigin: publicOrigin,
    markdown,
    metrics,
    region,
    observeAgents,
    markdownByAccept: markdown && markdownByAccept, // does nothing without markdown
    actions: preparedActions,
    fetchHtmlForActions: preparedActions !== null && fetchHtmlForActions, // does nothing without actions
  });
}

/** Written into the zip by `npm run build -- --actions <file>`, and absent from any other build. */
const BUNDLED_ACTIONS_FILE = "marque.actions.json";

/**
 * The actions bundled with this handler, or [] without any. Off unless the variable is exactly "true",
 * and then the file is not even opened, so a damaged one never matters. Errors never quote its contents.
 */
function actionsFromEnv(env) {
  if (env.MARQUE_ACTIONS_ENABLED !== "true") return [];
  let bytes;
  try {
    bytes = readFileSync(new URL(`./${BUNDLED_ACTIONS_FILE}`, import.meta.url));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw new TypeError(`${BUNDLED_ACTIONS_FILE} could not be read`);
  }
  let json;
  try { json = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new TypeError(`${BUNDLED_ACTIONS_FILE} is not valid UTF-8`); }
  try { return JSON.parse(json); } catch { throw new TypeError(`${BUNDLED_ACTIONS_FILE} is not valid JSON`); }
}

function parseIntegerEnv(name, value) {
  if (value === undefined || value === "") return undefined;
  if (!/^\d+$/.test(value.trim())) throw new TypeError(`${name} must be a positive integer`);
  return Number(value.trim());
}

/**
 * Read configuration from environment variables (no validation beyond parsing; pass the
 * result to createHandler / validateLambdaUrlConfig).
 *   MARQUE_ORIGIN_BASE_URL       https://origin.example[/prefix]
 *   MARQUE_PUBLIC_PATHS          JSON array, or comma-separated exact paths
 *   MARQUE_ORIGIN_TIMEOUT_MS     integer ms (default 5000)
 *   MARQUE_MAX_RESPONSE_BYTES    integer bytes (default 4194304)
 *   MARQUE_REQUIRE_SERVICE_AUTH  "true" (default) | "false"
 *   MARQUE_FUNCTION_URL_DOMAIN   optional, extra self-loop guard
 *   MARQUE_MARKDOWN              exactly "true" lets core answer readers that prefer it with Markdown.
 *                                Needs MARQUE_SITE_ORIGIN
 *   MARQUE_SITE_ORIGIN           https://www.example, the site's public origin, for the source and links in
 *                                Markdown. Unset or empty is null; any other invalid value is refused
 *   MARQUE_MARKDOWN_BY_ACCEPT    exactly "true" also answers other clients whose Accept prefers Markdown.
 *                                Does nothing without MARQUE_MARKDOWN
 *   MARQUE_ACTIONS_ENABLED       exactly "true" uses the actions bundled as marque.actions.json, if this
 *                                build has any. They need MARQUE_SITE_ORIGIN. Otherwise the file is not opened
 *   MARQUE_FETCH_HTML_FOR_ACTIONS  exactly "true" asks the origin for HTML when a reader's Accept names
 *                                Markdown and the page has an action, for origins that answer with Markdown
 *                                of their own. Does nothing without actions
 *   MARQUE_OBSERVE_AGENTS        exactly "true" also counts agents other than the named readers in
 *                                analytics. It does nothing without analytics. Behind CloudFront, both of
 *                                these need a viewer-request function built with the same options
 *   MARQUE_METRICS               exactly "true" adds the format, processing time and region to analytics
 *                                events. It does nothing without analytics
 *   AWS_REGION                   set by the Lambda runtime; the region in those metrics
 * Optional response analytics, off by default. Invalid values never affect serving:
 *   MARQUE_ANALYTICS_JSON          exactly "true" writes one JSON line per event to stdout
 *   MARQUE_ANALYTICS_ENABLED       exactly "false" turns those lines off again
 *   MARQUE_ANALYTICS_ENV           "production" (default) | "test"
 *   MARQUE_ANALYTICS_PAGE_ALIASES  JSON object, enrolled path -> page ID
 *   MARQUE_ACTION_IDS              JSON object, endpoint path of an action -> its alias, such as
 *                                  {"/api/availability":"check_stock"}. With analytics on, also records
 *                                  each page served with one of these actions, as marque.action.v1
 * Optional durable analytics, also off by default and also never affecting serving. Once a page
 * is finished, its event is queued within a bounded wait (consumer.mjs delivers it). An event that
 * could not be queued writes one JSON line of fixed codes to stderr:
 *   MARQUE_ANALYTICS_DURABLE_MODE         "sqs" | "sns"; anything else is off, as is
 *                                         MARQUE_ANALYTICS_ENABLED=false
 *   MARQUE_ANALYTICS_SQS_QUEUE_URL        queue URL for "sqs"
 *   MARQUE_ANALYTICS_SNS_TOPIC_ARN        topic ARN for "sns"
 *   MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS   integer ms, 50..5000 (default 1000)
 *   MARQUE_ANALYTICS_AWS_REGION           optional, default: the Lambda's region
 *   MARQUE_ANALYTICS_AWS_ENDPOINT         optional AWS endpoint URL override
 *   MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP  exactly "true" also allows http: to loopback (local tests)
 */
export function configFromEnv(env = process.env) {
  const rawPaths = (env.MARQUE_PUBLIC_PATHS ?? "").trim();
  let paths;
  if (rawPaths.startsWith("[")) {
    try { paths = JSON.parse(rawPaths); } catch { throw new TypeError("MARQUE_PUBLIC_PATHS is not valid JSON"); }
  } else {
    paths = rawPaths.split(",").map((p) => p.trim()).filter(Boolean);
  }
  const rawAuth = (env.MARQUE_REQUIRE_SERVICE_AUTH ?? "").trim().toLowerCase();
  if (rawAuth !== "" && rawAuth !== "true" && rawAuth !== "false") {
    throw new TypeError('MARQUE_REQUIRE_SERVICE_AUTH must be "true" or "false"');
  }
  const config = {
    originBaseUrl: env.MARQUE_ORIGIN_BASE_URL,
    paths,
    requireServiceAuth: rawAuth !== "false",
    siteOrigin: env.MARQUE_SITE_ORIGIN === undefined || env.MARQUE_SITE_ORIGIN === "" ? null : env.MARQUE_SITE_ORIGIN,
    markdown: env.MARQUE_MARKDOWN === "true",
    metrics: env.MARQUE_METRICS === "true",
    region: runtimeRegion(env),
    observeAgents: env.MARQUE_OBSERVE_AGENTS === "true",
    markdownByAccept: env.MARQUE_MARKDOWN_BY_ACCEPT === "true",
    actions: actionsFromEnv(env),
    fetchHtmlForActions: env.MARQUE_FETCH_HTML_FOR_ACTIONS === "true",
  };
  const timeoutMs = parseIntegerEnv("MARQUE_ORIGIN_TIMEOUT_MS", env.MARQUE_ORIGIN_TIMEOUT_MS);
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  const maxResponseBytes = parseIntegerEnv("MARQUE_MAX_RESPONSE_BYTES", env.MARQUE_MAX_RESPONSE_BYTES);
  if (maxResponseBytes !== undefined) config.maxResponseBytes = maxResponseBytes;
  if (env.MARQUE_FUNCTION_URL_DOMAIN) config.functionUrlDomain = env.MARQUE_FUNCTION_URL_DOMAIN;
  config.analyticsEnv = {
    jsonLog: env.MARQUE_ANALYTICS_ENABLED !== "false" && env.MARQUE_ANALYTICS_JSON === "true",
    environment: env.MARQUE_ANALYTICS_ENV || undefined,
    pageAliases: envAliasEntries(env.MARQUE_ANALYTICS_PAGE_ALIASES),
    actionIds: env.MARQUE_ANALYTICS_ENABLED !== "false" ? envActionIdEntries(env.MARQUE_ACTION_IDS) : [],
    durable: durableFromEnv(env),
  };
  return config;
}

/** `durableAnalytics` options from the environment, or null when it is off. */
function durableFromEnv(env) {
  const transport = env.MARQUE_ANALYTICS_DURABLE_MODE;
  if (env.MARQUE_ANALYTICS_ENABLED === "false" || (transport !== "sqs" && transport !== "sns")) return null;
  const timeout = env.MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS ?? "";
  return {
    transport,
    queueUrl: env.MARQUE_ANALYTICS_SQS_QUEUE_URL || undefined,
    topicArn: env.MARQUE_ANALYTICS_SNS_TOPIC_ARN || undefined,
    enqueueTimeoutMs: integerWithin(/^\d+$/.test(timeout) ? Number(timeout) : null, 50, MAX_ENQUEUE_TIMEOUT_MS, DEFAULT_ENQUEUE_TIMEOUT_MS),
    region: env.MARQUE_ANALYTICS_AWS_REGION || undefined,
    endpoint: env.MARQUE_ANALYTICS_AWS_ENDPOINT || undefined,
    allowLoopbackHttp: env.MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP === "true",
    onError: logEnqueueFailure,
  };
}

// ---------------------------------------------------------------------------
// Optional response analytics (../../analytics/, marque.response.v1 and marque.agent_observation.v1)
// ---------------------------------------------------------------------------

function aliasEntries(aliases) {
  if (aliases instanceof Map) return [...aliases];
  return aliases !== null && typeof aliases === "object" && !Array.isArray(aliases) ? Object.entries(aliases) : [];
}

/** Valid entries of MARQUE_ANALYTICS_PAGE_ALIASES. Anything else is ignored. */
function envAliasEntries(json) {
  if (typeof json !== "string" || json === "") return [];
  try {
    return aliasEntries(JSON.parse(json)).filter(([, alias]) => analyticsModule.isSafePageAlias(alias));
  } catch {
    return [];
  }
}

/** Valid own entries of an action alias object or Map, as analytics reads them. Anything else is ignored. */
const actionIdEntries = (actionIds) => [...(analyticsModule.buildActionTable?.(actionIds) ?? [])];

/** Valid entries of MARQUE_ACTION_IDS. Anything else is ignored. */
function envActionIdEntries(json) {
  if (typeof json !== "string" || json === "") return [];
  try { return actionIdEntries(JSON.parse(json)); } catch { return []; }
}

/**
 * Default JSON line writer. Not console.log: Lambda's patched console prefixes every line with
 * a timestamp and the request ID. Best effort, fire and forget: pipe writes can be asynchronous,
 * and the response never waits for one, so a line can be late or lost if Lambda freezes first.
 */
function writeStdoutLine(line) {
  process.stdout.write(line + "\n");
}

// The only options an evidence hook may set, as core's classifyAgent() takes them.
const EVIDENCE_KEYS = ["host", "verifiedSignature", "verifySignature", "clientIp", "ipRanges"];

/**
 * `verifySignature` as a function that runs the caller's at most once, when core first asks. A check
 * with replay protection would refuse the same signature the second time. A failure is no answer.
 */
function verifyOnce(verify, evidence) {
  let isDone = false;
  let answer;
  return (request) => {
    if (isDone) return answer;
    isDone = true;
    try {
      const result = Reflect.apply(verify, evidence, [request]);
      if (typeof result?.then === "function") Promise.resolve(result).catch(() => {});
      else answer = result;
    } catch { /* no answer */ }
    return answer;
  };
}

/**
 * The `getAgentEvidence` hook as a function that never throws and asks it once per request, so that
 * core and analytics see one answer: an object of EVIDENCE_KEYS, or null when the hook threw or
 * returned a promise. Undefined without a hook. There is no default, because nothing in the event
 * verifies the viewer: `authorizer.iam` is CloudFront's own identity, and any header can be sent by anyone.
 */
function agentEvidenceSource(getAgentEvidence) {
  if (typeof getAgentEvidence !== "function") return undefined;
  const answers = new WeakMap();
  const ask = (request) => {
    try {
      const evidence = getAgentEvidence(request);
      if (typeof evidence?.then === "function") {
        Promise.resolve(evidence).catch(() => {});
        return null;
      }
      const kept = Object.fromEntries(EVIDENCE_KEYS.map((key) => [key, evidence?.[key]]).filter(([, value]) => value !== undefined));
      if (typeof kept.verifySignature === "function") kept.verifySignature = verifyOnce(kept.verifySignature, evidence);
      return kept;
    } catch {
      return null;
    }
  };
  return (request) => {
    if (!answers.has(request)) answers.set(request, ask(request));
    return answers.get(request);
  };
}

/**
 * What the collector and the action publisher share, or null when analytics is off: `base`, the
 * programmatic options, and `options`, those with the sinks and labels in effect. `analytics` is a
 * function that receives each event, or createAnalyticsCollector() options; `analyticsEnv` comes
 * from configFromEnv() and its labels win. JSON lines always go through writeLine, never console.log.
 */
function analyticsOptions({ analytics, analyticsEnv, writeLine }, cfg, durable) {
  const base = typeof analytics === "function" ? { onEvent: analytics }
    : analytics !== null && typeof analytics === "object" ? analytics : null;
  if (base === null && !analyticsEnv?.jsonLog && !durable) return null;
  const write = typeof writeLine === "function" ? writeLine : writeStdoutLine;
  const jsonLog = base?.jsonLog === true ? write : base?.jsonLog;
  // Skip a writer the programmatic options already use: one event, one line.
  const envSinks = analyticsEnv?.jsonLog && jsonLog !== write ? [analyticsModule.createJsonLineSink(write)] : [];
  // handle() queues the events that are recorded. The collector and the publisher only have to be enabled.
  if (durable) envSinks.push(() => {});
  return {
    base,
    options: {
      ...base,
      jsonLog,
      sinks: [...(Array.isArray(base?.sinks) ? base.sinks : []), ...envSinks],
      environment: analyticsEnv?.environment ?? base?.environment,
      pageAliases: new Map([...aliasEntries(base?.pageAliases), ...(analyticsEnv?.pageAliases ?? [])]),
      paths: cfg.paths,
      adapter: "aws",
    },
  };
}

/** The collector for one handler, or null when analytics is off. */
function createCollector(deps, cfg, durable, evidenceFor) {
  const shared = analyticsOptions(deps, cfg, durable);
  if (shared === null) return null;
  const { base, options } = shared;
  const collector = analyticsModule.createAnalyticsCollector({
    ...options,
    observeAgents: cfg.observeAgents || base?.observeAgents === true,
    getAgentEvidence: evidenceFor ? (request) => evidenceFor(request) ?? {} : base?.getAgentEvidence,
  });
  return collector.enabled ? collector : null;
}

/** As many exposures as one request can have: core accepts no more actions for one page. */
const MAX_ACTION_EXPOSURES_PER_REQUEST = 8;

/**
 * The marque.action.v1 publisher for one handler, or null unless there are actions, analytics and at
 * least one valid alias. It is separate from the collector, whose events it never changes. A bad
 * setting only turns it off. `isInternal` is the collector's own rule for requests nobody counts.
 */
function createActionExposurePublisher(deps, cfg, durable) {
  if (cfg.actions === null || typeof analyticsModule.createActionPublisher !== "function") return null;
  try {
    const shared = analyticsOptions(deps, cfg, durable);
    if (shared === null) return null;
    const { base, options } = shared;
    const { actionIds: ownIds, analyticsEnv } = deps;
    const envIds = analyticsEnv?.actionIds;
    // Like the other options, a programmatic list replaces the environment's, also when it is empty.
    const actionIds = new Map(ownIds !== undefined ? actionIdEntries(ownIds)
      : [...actionIdEntries(base?.actionIds), ...actionIdEntries(Array.isArray(envIds) ? new Map(envIds) : envIds)]);
    if (actionIds.size === 0) return null;
    const publisher = analyticsModule.createActionPublisher({ ...options, actionIds });
    if (!publisher.enabled) return null;
    const isInternal = (request) => {
      if (analyticsModule.isInternalSubrequest(request, base?.internalHeaders)) return true;
      if (typeof base?.isInternalSubrequest !== "function") return false;
      try {
        const answer = base.isInternalSubrequest(request);
        if (typeof answer?.then === "function") Promise.resolve(answer).catch(() => {});
        return answer === true;
      } catch {
        return false;
      }
    };
    return { publisher, isInternal };
  } catch {
    return null;
  }
}

/**
 * Record one exposure for each mapped action in the page that was served, and return the events. All
 * of a request's events have one timestamp. A client served by Accept has no reader, and is counted
 * here even when nothing else counts it.
 */
function recordActionExposures(actionExposure, deliveredActions, coreRequest, page, recorded) {
  const reader = analyticsModule.readerFamily(coreRequest.headers.get("user-agent"));
  const events = [];
  let ts = recorded?.ts;
  for (const { endpoint, format } of deliveredActions) {
    const event = actionExposure.publisher.recordExposure({ ts, page, endpoint, reader, format }); // null when not mapped
    if (event === null) continue;
    ts ??= event.ts;
    events.push(event);
  }
  return events;
}

/** Analytics reason for each fail-safe that serveFromOrigin() can return. */
const FAILURE_EVENT_REASONS = Object.freeze({
  "upstream-error": "upstream_error",
  "upstream-timeout": "upstream_timeout",
  "response-too-large": "too_large",
});

/** Whole microseconds since `startedAt`, or null when the clock shows no time passed: unknown, never zero. */
function elapsedMicroseconds(startedAt) {
  const elapsedNs = process.hrtime.bigint() - startedAt;
  if (elapsedNs <= 0n) return null;
  return Number(elapsedNs >= 500n ? (elapsedNs + 500n) / 1000n : 1n);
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

/** Core's reasons for refusing a request that a named reader's event can carry. */
const READER_BYPASS_REASONS = new Set(["query_string", "unsafe_request_header", "request_cache_control_malformed", "request_no_transform"]);

/**
 * Why a request was not optimized: core's own reason, also when this adapter stopped it first, or
 * `request_bypass` when core would have allowed it. The collector records a reason that no event
 * carries, `not_reader`, as `not_optimized`. A named reader's event keeps the reasons it has always
 * had, so core's newer ones, such as `ambiguous_agent`, become `request_bypass` there.
 */
function bypassReason(tracker, coreRequest, cfg, core, evidenceFor) {
  const fallbackReason = "request_bypass";
  if (typeof core.inspectRequestDelivery !== "function") return { fallbackReason }; // the collector asks core's policy
  const options = { markdown: cfg.markdown, markdownByAccept: cfg.markdownByAccept };
  if (evidenceFor) {
    const evidence = evidenceFor(coreRequest);
    if (evidence === null) options.markdownByAccept = false; // as it was served
    else Object.assign(options, evidence);
  }
  let delivery;
  try { delivery = core.inspectRequestDelivery(coreRequest, cfg.paths, options); } catch { /* no reason from core */ }
  const isUsable = delivery?.ok === false && (tracker.reader === null || READER_BYPASS_REASONS.has(delivery.reason));
  return { reason: isUsable ? delivery.reason : fallbackReason };
}

/** Record the request's single event from what serveFromOrigin() says it served, and return it (or null). */
function recordOutcome(
  tracker, { failure, bypassed, response, rewritten, reason, format = null, processingUs = null }, coreRequest, cfg, core, evidenceFor,
) {
  const metrics = cfg.metrics
    ? { format, processingUs, region: cfg.region, compression: null, compressedBytesBefore: null, compressedBytesAfter: null }
    : {};
  if (failure) return tracker.recordError(null, { reason: FAILURE_EVENT_REASONS[failure], ...metrics });
  if (bypassed) return tracker.recordBypassResponse(response, coreRequest, cfg.paths, { ...bypassReason(tracker, coreRequest, cfg, core, evidenceFor), ...metrics });
  // Only Markdown can be served to anyone but a named reader, so without it there is no format to lose.
  return tracker.recordResponse(response, { rewritten, reason, ...(cfg.markdown ? { format } : {}), ...metrics });
}

// ---------------------------------------------------------------------------
// Optional durable analytics (../../analytics/queue.mjs and aws.mjs)
// ---------------------------------------------------------------------------

export const DEFAULT_ENQUEUE_TIMEOUT_MS = 1000;
export const MAX_ENQUEUE_TIMEOUT_MS = 5000;
/** Lambda time kept back from the enqueue wait, for returning the finished page. */
export const DEFAULT_ENQUEUE_MIN_REMAINING_MS = 250;

function integerWithin(value, min, max, fallback) {
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback;
}

/** Same shape as the queue sink's own diagnostics, for an event that never reached the sink. */
function notEnqueued(reason, retryable, driver, durationMs) {
  return Object.freeze({
    ok: false, outcome: "failed", reason, attempts: 0, retries: 0, retryable,
    durationMs: Math.round(durationMs), idempotencyKey: null, messageId: null, driver,
  });
}

const SAFE_CODE = /^[a-z][a-z0-9_.-]{0,63}$/;
const safeCode = (value) => (typeof value === "string" && SAFE_CODE.test(value) ? value : null);

/**
 * Default onError of durable analytics that the environment turned on: without it, a wrong queue
 * or a missing permission would lose every event unnoticed. Fixed codes and counts only, never
 * the page, the keys and IDs in the diagnostic, a URL, an ARN or error text.
 */
function logEnqueueFailure({ driver, reason, retryable, attempts }) {
  console.error(JSON.stringify({
    source: "marque-aws-reader", level: "error", code: "analytics_enqueue_failed",
    driver: safeCode(driver), reason: safeCode(reason) ?? "queue_error", retryable: retryable === true,
    timedOut: reason === "queue_timeout", // also when too little Lambda time was left to try
    attempts: Number.isSafeInteger(attempts) ? attempts : 0,
  }));
}

/**
 * The durable analytics options in effect, or null when it is off. Programmatic options win over
 * the environment's one by one, `false` turns both off, and any programmatic result or error hook
 * replaces the default error log.
 */
function durableOptions(programmatic, fromEnv) {
  if (programmatic === false) return null;
  if (programmatic === null || typeof programmatic !== "object") return fromEnv ?? null;
  const onError = programmatic.onError ?? (programmatic.onResult ? undefined : fromEnv?.onError);
  return { ...fromEnv, ...programmatic, onError };
}

/** Marque's own queue modules could not be loaded, as opposed to a queue setting they refused. */
class QueueModulesError extends Error {}

/**
 * `async (events, context) => void`: queue the events of one request, at once and within one bounded
 * wait, however many there are. It never rejects and never throws for a bad setting: that is a
 * queue_misconfigured diagnostic, because analytics must not take serving down. Every event gets one
 * diagnostic. Null when durable analytics is off.
 */
function createDurableEnqueue(options) {
  if (options === null) return null;
  const timeoutMs = integerWithin(options.enqueueTimeoutMs, 1, MAX_ENQUEUE_TIMEOUT_MS, DEFAULT_ENQUEUE_TIMEOUT_MS);
  const minRemainingMs = integerWithin(options.minRemainingMs, 0, MAX_TIMEOUT_MS, DEFAULT_ENQUEUE_MIN_REMAINING_MS);
  const maxRetries = integerWithin(options.maxRetries, 0, 5, 0);
  const driver = options.queue ? safeCode(options.queue?.name) : options.transport === "sns" ? "sns" : "sqs";

  let loading = null;
  /** The queue, and so its AWS client, is built once and reused. A failed load is tried again. */
  const load = () => {
    loading ??= loadQueueModules()
      .catch(() => { throw new QueueModulesError(); })
      .then(([{ createQueueSink }, { createAwsQueue }]) => ({ createQueueSink, queue: options.queue ?? createAwsQueue(options) }))
      .catch((error) => { loading = null; throw error; });
    return loading;
  };

  const budgetFor = (context) => {
    try {
      const remaining = context?.getRemainingTimeInMillis?.();
      return Number.isFinite(remaining) ? Math.min(timeoutMs, Math.floor(remaining - minRemainingMs)) : timeoutMs;
    } catch {
      return timeoutMs;
    }
  };

  const report = (diagnostic) => {
    for (const hook of [options.onResult, diagnostic.ok ? options.onSuccess : options.onError]) {
      if (typeof hook !== "function") continue;
      try { Promise.resolve(hook(diagnostic)).catch(() => {}); } catch { /* a hook cannot affect the page */ }
    }
  };

  return async function enqueueDurably(events, context) {
    const startedAt = performance.now();
    const elapsedMs = () => performance.now() - startedAt;
    const reportAll = (diagnostic) => { for (const _ of events) report(diagnostic); };
    const timedOut = () => notEnqueued("queue_timeout", true, driver, elapsedMs());
    const budgetMs = budgetFor(context);
    if (budgetMs <= 0) return reportAll(timedOut());

    // This timer covers only the load. After it the sink's timeout is the one deadline, so that it
    // aborts the send and its own diagnostic, with the key and the attempts, is what is reported.
    // Both are ref'd: Lambda ends an invocation whose event loop is empty, and with it the page.
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, budgetMs, null); });
    const loaded = load();
    loaded.catch(() => {}); // it can still fail after the timeout has won
    let diagnostics;
    try {
      const modules = await Promise.race([loaded, timeout]);
      clearTimeout(timer);
      const remainingMs = Math.min(Math.floor(budgetMs - elapsedMs()), budgetFor(context));
      if (modules === null || remainingMs <= 0) return reportAll(timedOut());
      const { createQueueSink, queue } = modules;
      const sink = createQueueSink({ queue, timeoutMs: remainingMs, maxTotalMs: remainingMs, maxRetries });
      diagnostics = await Promise.all(events.map((event) => sink(event)));
    } catch (error) {
      // Never the error itself: it can hold a URL or a path.
      const isUnavailable = error instanceof QueueModulesError;
      return reportAll(notEnqueued(isUnavailable ? "queue_unavailable" : "queue_misconfigured", isUnavailable, driver, elapsedMs()));
    } finally {
      clearTimeout(timer);
    }
    diagnostics.forEach(report);
  };
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

export function normalizeEventHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

function isIamIdentity(iam) {
  if (!iam || typeof iam !== "object" || Array.isArray(iam)) return false;
  return ["accountId", "userArn", "callerId", "callerIdentity", "userId", "accessKey"]
    .some((k) => typeof iam[k] === "string" && iam[k].length > 0);
}

/**
 * OAC / IAM service auth vs viewer credentials.
 *
 * With AuthType AWS_IAM, Lambda validates the SigV4 request and REMOVES `authorization`
 * before invoking the function, populating requestContext.authorizer.iam. So service auth is:
 * an IAM identity AND (`authorization` absent OR it starts with "AWS4-HMAC-SHA256 ", for local
 * proxies that pass it through). Any other `authorization`, or one without an IAM identity,
 * is a viewer credential.
 *
 * @returns {{ mode: "oac-service" | "viewer-credentials" | "anonymous", serviceAuth: boolean, credentialReasons: string[] }}
 */
export function classifyLambdaUrlAuth(event) {
  const headers = normalizeEventHeaders(event?.headers);
  const hasIam = isIamIdentity(event?.requestContext?.authorizer?.iam);
  const authorization = headers.authorization;
  const hasAuthorization = authorization !== undefined;
  const sigv4 = hasAuthorization && authorization.startsWith(SIGV4_PREFIX);
  const serviceAuth = hasIam && (!hasAuthorization || sigv4);
  const credentialReasons = [];
  if (hasAuthorization && !serviceAuth) credentialReasons.push(sigv4 ? "unverified-sigv4-authorization" : "viewer-authorization");
  if (!hasIam && "x-amz-security-token" in headers) credentialReasons.push("unverified-sigv4-token");
  if ("proxy-authorization" in headers) credentialReasons.push("proxy-authorization");
  if (Array.isArray(event?.cookies) && event.cookies.length > 0) credentialReasons.push("cookies");
  if ("cookie" in headers) credentialReasons.push("cookie-header");
  if ("poppy-session" in headers) credentialReasons.push("poppy-session");
  if (VIEWER_CREDENTIALS_SIGNAL_HEADER in headers) credentialReasons.push("viewer-credentials-signal");
  const mode = credentialReasons.length ? "viewer-credentials" : serviceAuth ? "oac-service" : "anonymous";
  return { mode, serviceAuth, credentialReasons };
}

/**
 * True if a Cache-Control style value is malformed per core's strict RFC 9111 §5.2 grammar
 * (`parseDirectives`): misplaced or unclosed quotes, dangling escapes, trailing garbage after
 * a quoted-string, non-tchar names or empty values. Kept as an export for compatibility;
 * the grammar itself lives only in core.
 */
export function hasMalformedQuotes(value) {
  if (!value) return false;
  return parseDirectives(value).malformed === true;
}

/** Request Cache-Control that must disable optimization: a parsed no-transform, or malformed quoting. */
export function hasUnsafeRequestCacheControl(value) {
  if (!value) return false;
  // Core's parser only: exact parity with core and the Layer 1 router, so a quoted value
  // such as ext="a, no-transform" is NOT treated as no-transform by any layer.
  const parsed = parseDirectives(value);
  return parsed.malformed || parsed.names.has("no-transform");
}

/**
 * Response-side gates, with a reason: core's inspectResponseEligibility (no duplicated
 * policy), plus a refusal of malformed quoting in Cache-Control or any CDN override header in
 * case the core in use reads past it (e.g. `public, ext="x, private` looks public to
 * directives()). Reasons are core's codes. Internal: exported for the tests.
 * @returns {{ ok: true, charset: string | null } | { ok: false, reason: string }}
 */
export function inspectOriginResponseEligibility(response, maxBytes = DEFAULT_MAX_BYTES) {
  const verdict = inspectResponseEligibility(response, maxBytes);
  if (!verdict.ok) return verdict;
  if (hasMalformedQuotes(response.headers.get("cache-control"))) return { ok: false, reason: "cache_control_malformed" };
  if (CDN_CACHE_HEADERS.some((n) => hasMalformedQuotes(response.headers.get(n)))) {
    return { ok: false, reason: "cdn_cache_control_malformed" };
  }
  return verdict;
}

/** Boolean form of inspectOriginResponseEligibility. */
export function isOptimizableOriginResponse(response, maxBytes = DEFAULT_MAX_BYTES) {
  return inspectOriginResponseEligibility(response, maxBytes).ok;
}

/**
 * Did core actually rewrite? Decided from the returned headers, never object identity.
 * optimize() only runs on responses whose Cache-Control is `public` without `private` or
 * `no-store`, and a rewrite always carries `private, no-store` plus `Vary: User-Agent`.
 */
export function isRewrittenResponse(response) {
  if (!response || typeof response !== "object" || !response.headers?.get) return false;
  if (response.status !== 200) return false;
  const cc = directives(response.headers.get("cache-control"));
  if (!cc.has("private") || !cc.has("no-store") || cc.has("public")) return false;
  const vary = (response.headers.get("vary") || "").split(",").map((t) => t.trim().toLowerCase());
  return vary.includes("user-agent") || vary.includes("*");
}

// ---------------------------------------------------------------------------
// Mechanics
// ---------------------------------------------------------------------------

class ResponseTooLargeError extends Error {
  constructor() { super("response too large"); this.name = "ResponseTooLargeError"; }
}

function failSafe(reason, method, extraHeaders = {}) {
  const statusCode = FAIL_SAFE_STATUS[reason];
  return {
    statusCode,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      [FAIL_SAFE_REASON_HEADER]: reason,
      ...extraHeaders,
    },
    body: method === "HEAD" ? "" : STATUS_TEXT[statusCode],
    isBase64Encoded: false,
  };
}

function isLambdaUrlV2Event(event) {
  return !!event && typeof event === "object" && event.version === "2.0" &&
    typeof event.rawPath === "string" && event.rawPath.startsWith("/") &&
    typeof event.requestContext?.http?.method === "string" &&
    (event.rawQueryString === undefined || typeof event.rawQueryString === "string");
}

function querySuffix(rawQueryString) {
  // Function URLs report both "no query" and a bare "?" as "": never emit a trailing "?".
  return rawQueryString ? `?${rawQueryString}` : "";
}

function cancelQuietly(response) {
  try { response?.body?.cancel().catch(() => {}); } catch { /* locked or absent */ }
}

function declaredLength(response) {
  const v = response.headers.get("content-length");
  return v !== null && /^\s*\d+\s*$/.test(v) ? Number(v) : null;
}

/** Reject with signal.reason as soon as `signal` aborts. */
function raceAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/** Read a body with a hard byte cap; cancels the stream on overflow or abort. */
async function readCappedBody(response, maxBytes, signal) {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await raceAbort(reader.read(), signal);
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) throw new ResponseTooLargeError();
      chunks.push(chunk);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength; }
  return bytes;
}

/**
 * Core's view of the viewer's request. `isComplete` is false when a header has a value that Headers
 * refuses, such as one outside Latin-1: core cannot see it, so the request must not be optimized.
 */
function buildCoreRequest(event, headers, cfg, auth, method) {
  const h = new Headers();
  let isComplete = true;
  for (const [k, v] of Object.entries(headers)) {
    if (auth.serviceAuth && (k === "authorization" || k.startsWith("x-amz-"))) continue;
    if (k === "host" || k === "content-length") continue;
    if (HOP_BY_HOP_HEADERS.includes(k) && k !== "proxy-authorization") continue;
    try { h.append(k, v); } catch { isComplete = false; }
  }
  if (Array.isArray(event.cookies) && event.cookies.length) {
    try { h.set("cookie", [h.get("cookie"), ...event.cookies].filter(Boolean).join("; ")); } catch { isComplete = false; }
  }
  // Viewer-facing path (no origin prefix) so core's exact-path match sees rawPath. Core writes this
  // URL into Markdown, which is why Markdown requires siteOrigin. Actions never use it: they get
  // options.url in serveFromOrigin(). The outbound fetch never uses it either.
  const request = new Request((cfg.siteOrigin ?? cfg.origin) + event.rawPath + querySuffix(event.rawQueryString), { method, headers: h });
  return { request, isComplete };
}

/**
 * Whether to ask the origin for HTML instead of what the viewer's Accept names. Some origins answer
 * an Accept that names Markdown with Markdown of their own, which core cannot add an action to.
 * Same rule as requestForHtml() in ../cloudflare/index.mjs. Core still gets the viewer's Accept.
 */
function needsHtmlForActions(headers, rawPath, eligible, cfg) {
  return eligible && cfg.fetchHtmlForActions && cfg.actions !== null &&
    cfg.actions.actions.some(({ path }) => path === rawPath) &&
    /text\/markdown/i.test(headers.accept || "") &&
    ![...CONDITIONAL_REQUEST_HEADERS, ...SIGNED_REQUEST_HEADERS].some((n) => n in headers);
}

/**
 * `passThrough` also sends the viewer's conditional headers. Never when optimizing: core needs the
 * whole page, not a 304. `asHtml` replaces the viewer's Accept, see needsHtmlForActions().
 */
function buildOriginHeaders(headers, { passThrough = false, asHtml = false } = {}) {
  const out = new Headers();
  const copied = passThrough ? [...ORIGIN_REQUEST_HEADER_ALLOWLIST, ...CONDITIONAL_REQUEST_HEADERS] : ORIGIN_REQUEST_HEADER_ALLOWLIST;
  for (const name of copied) {
    if (headers[name] !== undefined) try { out.set(name, headers[name]); } catch { /* drop */ }
  }
  if (asHtml) out.set("accept", "text/html");
  for (const [k, v] of Object.entries(ORIGIN_REQUEST_FIXED_HEADERS)) out.set(k, v);
  return out;
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Codings fetch() (undici) decodes transparently. Anything else reaches us undecoded. */
const FETCH_DECODED_CODINGS = new Set(["gzip", "x-gzip", "deflate", "br", "zstd"]);

function contentCodings(value) {
  return (value || "").split(",").map((t) => t.trim().toLowerCase()).filter((t) => t && t !== "identity");
}

/**
 * Is a pass-through body still in its Content-Encoding (raw, undecoded bytes)? fetch()
 * decodes gzip/deflate/br/zstd but keeps the header, so the header alone proves nothing:
 * look at the bytes for the outermost coding's magic. Unknown codings are never decoded.
 */
export function isRawEncodedBody(contentEncoding, bytes) {
  const codings = contentCodings(contentEncoding);
  if (codings.length === 0) return false;
  const outer = codings[codings.length - 1];
  if (!FETCH_DECODED_CODINGS.has(outer)) return true;
  if (outer === "gzip" || outer === "x-gzip") return bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (outer === "zstd") {
    return bytes.length >= 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd;
  }
  if (outer === "deflate") {
    return bytes.length >= 2 && (bytes[0] & 0x0f) === 8 && ((bytes[0] << 8) | bytes[1]) % 31 === 0;
  }
  return false; // br has no magic; fetch() always decodes it
}

/**
 * @param {{ rewritten: boolean, privatePartition: boolean }} mode
 * privatePartition: behind CloudFront OAC (or a request stamped x-marque-variant: reader or observe)
 * the response lands in the `reader` or `observe` cache partition, so even an unoptimized fallback must be
 * `private, no-store` with no shared-cache lifetimes.
 */
async function toLambdaResponse(response, method, cfg, signal, { rewritten, privatePartition }) {
  const source = new Headers(response.headers);
  if (rewritten || privatePartition) {
    for (const n of CDN_CACHE_HEADERS) source.delete(n);
    for (const n of REWRITE_STALE_LIFETIME_HEADERS) source.delete(n);
  }
  if (!rewritten && privatePartition) source.set("cache-control", "private, no-store");
  if (rewritten) {
    // Defense in depth on top of core's own stale-header removal. Cache-Control and Vary
    // were already verified by isRewrittenResponse and are left as core set them.
    for (const n of CDN_CACHE_HEADERS) source.delete(n);
    for (const n of REWRITE_STALE_LIFETIME_HEADERS) source.delete(n);
    source.delete("set-cookie");
  }
  const cookies = source.getSetCookie();
  let body = "";
  let isBase64Encoded = false;
  // Keep Content-Encoding only for a pass-through body that is still encoded (raw bytes
  // the viewer must decode). A rewrite, or a body fetch() already decoded, drops it.
  let keepEncoding = false;
  if (method === "HEAD") {
    cancelQuietly(response);
  } else {
    const bytes = await readCappedBody(response, cfg.maxResponseBytes, signal);
    keepEncoding = !rewritten && isRawEncodedBody(source.get("content-encoding"), bytes);
    const textual = !keepEncoding && (rewritten || /^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript)\b)/i
      .test(source.get("content-type") || ""));
    let text = null;
    if (textual) { try { text = UTF8.decode(bytes); } catch { text = null; } }
    if (text !== null) body = text;
    else if (bytes.length) { body = Buffer.from(bytes).toString("base64"); isBase64Encoded = true; }
  }
  const headers = {};
  for (const [k, v] of source) {
    if (k === "set-cookie" || k === "content-length" || HOP_BY_HOP_HEADERS.includes(k)) continue;
    if (k === "content-encoding" && !keepEncoding) continue;
    headers[k] = v;
  }
  const out = { statusCode: response.status, headers, body, isBase64Encoded };
  if (cookies.length) out.cookies = cookies;
  // The 6 MB limit applies to the serialized envelope: base64 (x4/3) and JSON escaping
  // (e.g. every `"` becomes `\"`) can push a body that fit maxResponseBytes over it.
  if (Buffer.byteLength(JSON.stringify(out), "utf8") > LAMBDA_URL_MAX_ENVELOPE_BYTES) {
    throw new ResponseTooLargeError();
  }
  return out;
}

/** A fail-safe envelope for a request that reached the origin step, with its outcome. */
function originFailure(reason, method) {
  return { envelope: failSafe(reason, method), outcome: { failure: reason } };
}

function upstreamFailure(error, signal, method) {
  if (error instanceof ResponseTooLargeError) return originFailure("response-too-large", method);
  const timedOut = signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError" ||
    error?.cause?.name === "TimeoutError";
  return originFailure(timedOut ? "upstream-timeout" : "upstream-error", method);
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

async function handle(event, context, cfg, core, fetchImpl, collector, enqueueDurably, evidenceFor, actionExposure) {
  if (!isLambdaUrlV2Event(event)) return failSafe("invalid-event");
  const method = event.requestContext.http.method.toUpperCase();
  const headers = normalizeEventHeaders(event.headers);

  // 1. Loop guard: never recurse into the origin.
  if (LOOP_HEADER in headers) return failSafe("loop-detected", method);
  // 2. Self-loop: the origin must never be this Function URL.
  const domain = String(event.requestContext.domainName || "").toLowerCase();
  if (domain && domain === cfg.originHostname) return failSafe("origin-misconfigured", method);
  // 3. Method and exact enrolled path (no origin fetch otherwise).
  if (method !== "GET" && method !== "HEAD") return failSafe("method-not-allowed", method, { allow: "GET, HEAD" });
  if (!cfg.pathSet.has(event.rawPath)) return failSafe("path-not-enrolled", method);
  // 4. Auth classification.
  const auth = classifyLambdaUrlAuth(event);
  if (cfg.requireServiceAuth && !auth.serviceAuth) return failSafe("service-auth-required", method);

  // 5. Eligibility: adapter gates first (credentials, bypass and conditional headers), then real core.
  const { request: coreRequest, isComplete } = buildCoreRequest(event, headers, cfg, auth, method);
  // Responses that can land in CloudFront's `reader` or `observe` partition are never shared-cacheable.
  const privatePartition = cfg.requireServiceAuth || headers[VARIANT_HEADER] === READER_VARIANT || headers[VARIANT_HEADER] === OBSERVE_VARIANT;
  // What core gets besides the request: markdownByAccept, and the evidence hook's answer, which can
  // only turn a request down. Null when there is neither. A failed hook also turns markdownByAccept
  // off, because then nobody knows who is asking.
  let delivery = null;
  let eligible = false;
  try {
    eligible = isComplete && method === "GET" && !event.rawQueryString && auth.credentialReasons.length === 0 &&
      !NON_CREDENTIAL_BYPASS_HEADERS.some((n) => n in headers) &&
      !CONDITIONAL_REQUEST_HEADERS.some((n) => n in headers) &&
      !hasUnsafeRequestCacheControl(headers["cache-control"]) &&
      // Behind OAC, Layer 1's viewer-request router must have vetted the request (its origin
      // request policy strips cookies, range and framework headers before Lambda sees them).
      // An `observe` request therefore always gets the origin's page.
      (headers[VARIANT_HEADER] === undefined ? !cfg.requireServiceAuth : headers[VARIANT_HEADER] === READER_VARIANT);
    if (eligible) {
      const evidence = evidenceFor ? evidenceFor(coreRequest) : {};
      const byAccept = cfg.markdownByAccept && evidence !== null;
      if (byAccept || Object.keys(evidence ?? {}).length > 0) delivery = { ...(byAccept ? { markdownByAccept: true } : {}), ...evidence };
      eligible = (byAccept || typeof core.isReader !== "function" || core.isReader(headers["user-agent"] ?? "") === true) &&
        (delivery
          ? core.shouldOptimize(coreRequest, cfg.paths, { ...(cfg.markdown ? { markdown: true } : {}), ...delivery })
          : core.shouldOptimize(coreRequest, cfg.paths)) === true;
    }
  } catch { eligible = false; }

  // 6. Fixed origin URL. This is the last early rejection; none of them is counted.
  const originUrl = new URL(cfg.origin + cfg.pathPrefix + event.rawPath + querySuffix(event.rawQueryString));
  if (originUrl.origin !== cfg.origin) return failSafe("origin-misconfigured", method);

  // 7. Every request that gets this far leaves through this one return. The envelope is final
  // here: size and timeout failures have already replaced a rewrite with a 502 or 504. So this,
  // and never core's onDecision or onActionDelivery, is where the request's analytics are recorded:
  // at most one event about the response, and one for each mapped action in a rewrite that was served.
  const tracker = collector ? collector.startRequest(coreRequest, { path: event.rawPath }) : null;
  const originHeaders = buildOriginHeaders(headers, { passThrough: !eligible, asHtml: needsHtmlForActions(headers, event.rawPath, eligible, cfg) });
  const { envelope, outcome } = await serveFromOrigin({
    originUrl, originHeaders, method, rawPath: event.rawPath, coreRequest, eligible, delivery, privatePartition, tracker, recordsActions: actionExposure !== null,
  }, cfg, core, fetchImpl);
  const recorded = tracker ? recordOutcome(tracker, outcome, coreRequest, cfg, core, evidenceFor) : null;
  // A tracker proves that the request is not internal. Without one, nobody has asked yet.
  const actionEvents = actionExposure !== null && outcome.deliveredActions?.length > 0 && (tracker || !actionExposure.isInternal(coreRequest))
    ? recordActionExposures(actionExposure, outcome.deliveredActions, coreRequest, event.rawPath, recorded) : [];
  // Lambda freezes once the response is returned, so durable events are queued first. This is the
  // only analytics the page ever waits for, briefly, and nothing it does can change the envelope.
  const events = recorded ? [recorded, ...actionEvents] : actionEvents;
  if (enqueueDurably && events.length > 0) await enqueueDurably(events, context);
  return envelope;
}

/**
 * Fetch the origin page, optimize it or pass it through, and build the final Lambda v2
 * envelope. Upstream, timeout and size failures come back as fail-safe envelopes. `outcome`
 * says what was served, for recordOutcome(): an origin can send any header, including
 * x-marque-fail-safe, so the envelope itself cannot. Only a rewrite that was served has
 * `deliveredActions`, what core said it added to that page.
 */
async function serveFromOrigin(
  { originUrl, originHeaders, method, rawPath, coreRequest, eligible, delivery, privatePartition, tracker, recordsActions }, cfg, core, fetchImpl,
) {
  // The ref'd timer bounds fetch, core and body reads.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("origin fetch timed out", "TimeoutError")), cfg.timeoutMs);
  const { signal } = controller;
  const serve = async (response, outcome) => ({
    envelope: await toLambdaResponse(response, method, cfg, signal, { rewritten: outcome.rewritten === true, privatePartition }),
    outcome: { response, ...outcome },
  });
  let processingUs = null; // of core's work on the page; null until it has run
  try {
    let origin;
    try {
      origin = await raceAbort(Promise.resolve(fetchImpl(originUrl.href, {
        method,
        headers: originHeaders,
        redirect: "manual",
        signal,
      })), signal);
    } catch (error) {
      return upstreamFailure(error, signal, method);
    }

    try {
      const length = declaredLength(origin);
      if (length !== null && length > cfg.maxResponseBytes) {
        cancelQuietly(origin);
        return originFailure("response-too-large", method);
      }

      // Optimize, or pass the untouched origin response through. A tighter
      // maxResponseBytes also bounds core's own gate and its internal clone read.
      const optimizeMaxBytes = Math.min(DEFAULT_MAX_BYTES, cfg.maxResponseBytes);
      if (!eligible) return await serve(origin, { bypassed: true });
      const eligibility = inspectOriginResponseEligibility(origin, optimizeMaxBytes);
      if (!eligibility.ok) return await serve(origin, { rewritten: false, reason: eligibility.reason });

      const original = origin.clone();
      const options = { maxBytes: optimizeMaxBytes };
      if (cfg.markdown) options.markdown = true;
      if (cfg.actions !== null) {
        options.actions = cfg.actions;
        // The operator's own public origin: never the backend, a request header or domainName.
        options.url = cfg.siteOrigin + rawPath;
      }
      Object.assign(options, delivery);
      let decidedFormat = null;
      // Only remembered: core can still decide after a timeout has already answered 504.
      if (tracker) {
        options.onDecision = (snapshot) => {
          decidedFormat = snapshot?.format;
          tracker.observeDecision(cfg.markdown || cfg.metrics ? snapshot : withoutFormat(snapshot));
        };
      }
      // Only remembered, too. Keyed by endpoint, so a core that repeats itself counts once.
      const delivered = new Map();
      if (recordsActions) {
        options.onActionDelivery = (added) => {
          const endpoint = added?.endpoint;
          if (signal.aborted || typeof endpoint !== "string" || delivered.has(endpoint) || delivered.size >= MAX_ACTION_EXPOSURES_PER_REQUEST) return;
          delivered.set(endpoint, { endpoint, format: added.format });
        };
      }
      // Core calls this once it has read the whole body, so the download is not timed. A core
      // that never calls it leaves the time unknown.
      let startedAt = null;
      if (cfg.metrics && tracker) options.onProcessingStart = () => { startedAt = process.hrtime.bigint(); };
      let result = null;
      let reason;
      try {
        result = await raceAbort(Promise.resolve(core.optimize(coreRequest, origin, cfg.paths, options)), signal);
      } catch (error) {
        if (signal.aborted) throw error;
        reason = "runtime_error"; // core failure: fall back to the original
      }
      if (startedAt !== null) processingUs = elapsedMicroseconds(startedAt);
      if (isRewrittenResponse(result)) {
        cancelQuietly(original);
        return await serve(result, { rewritten: true, format: formatOf(result, decidedFormat), processingUs, deliveredActions: [...delivered.values()] });
      }
      if (result && result !== origin) cancelQuietly(result);
      cancelQuietly(origin);
      return await serve(original, { rewritten: false, reason, processingUs });
    } catch (error) {
      cancelQuietly(origin);
      const { envelope, outcome } = upstreamFailure(error, signal, method);
      return { envelope, outcome: { ...outcome, processingUs } };
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Production factory. Validates configuration once.
 * deps: { originBaseUrl, paths, timeoutMs?, maxResponseBytes?, requireServiceAuth?,
 *         functionUrlDomain?, siteOrigin? (public https origin; required with markdown and with actions),
 *         markdown? (default false), markdownByAccept? (default false; nothing without markdown),
 *         actions? (default: none; the site's read-only GET actions, as core's prepareActions() takes them.
 *         Only configFromEnv() reads the bundled file, so this option replaces it),
 *         fetchHtmlForActions? (default false; nothing without actions. Asks the origin for HTML when a
 *         reader's Accept names Markdown and the page has an action. Never for a signed or conditional request),
 *         metrics? (default false), observeAgents? (default false; nothing without analytics),
 *         getAgentEvidence? (synchronous (request) => evidence for core's classifyAgent(), such as
 *         { host: { verified: true, family } }. Never take a family from a request header. It applies
 *         to serving whatever the other options are; analytics.getAgentEvidence only informs events),
 *         region? (for metrics; default: the runtime's AWS_REGION), core? (default: real core), fetch? (default: globalThis.fetch),
 *         analytics? (default: off; a function receiving each event, or
 *         createAnalyticsCollector() options),
 *         actionIds? (default: none; nothing without actions and analytics. Aliases by endpoint path, such as
 *         { "/api/availability": "check_stock" }, whose actions are recorded as marque.action.v1 exposures.
 *         It replaces analytics.actionIds and the environment's. Invalid entries are ignored), writeLine? (JSON line writer, default: stdout),
 *         durableAnalytics? (default: off) }
 * The result of configFromEnv() can be spread in; its analyticsEnv adds to `analytics` and to
 * `durableAnalytics`, whose own options win (false turns durable analytics off).
 *
 * durableAnalytics: { queue? (a queue.mjs driver) or createAwsQueue() options (transport?,
 *   queueUrl?, topicArn?, sendMessage?, publish?, client?, loadSdk?, region?, endpoint?,
 *   allowLoopbackHttp?), enqueueTimeoutMs? (1..5000, default 1000), minRemainingMs? (default 250),
 *   maxRetries? (default 0), onResult?, onSuccess?, onError? }
 * A setting that is out of range takes its default; a bad queue setting fails each event with a
 * queue_misconfigured diagnostic. Every event gets exactly one diagnostic. Without a hook nothing
 * is logged, except that the environment's own durable mode logs failures.
 * @returns {(event: object, context?: object) => Promise<object>}
 */
export function createHandler(deps = {}) {
  const validated = validateLambdaUrlConfig(deps);
  const cfg = validated.metrics && deps.region === undefined
    ? Object.freeze({ ...validated, region: runtimeRegion(process.env) })
    : validated;
  const core = deps.core ?? defaultCore;
  for (const fn of ["shouldOptimize", "optimize"]) {
    if (typeof core[fn] !== "function") throw new TypeError(`core.${fn} must be a function`);
  }
  const fetchImpl = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const enqueueDurably = createDurableEnqueue(durableOptions(deps.durableAnalytics, deps.analyticsEnv?.durable));
  const evidenceFor = agentEvidenceSource(deps.getAgentEvidence);
  const collector = createCollector(deps, cfg, enqueueDurably !== null, evidenceFor);
  const actionExposure = createActionExposurePublisher(deps, cfg, enqueueDurably !== null);
  return async function marqueLambdaUrlHandler(event, context = undefined) {
    return handle(event, context, cfg, core, fetchImpl, collector, enqueueDurably, evidenceFor, actionExposure);
  };
}

const ENV_KEYS = [
  "MARQUE_ORIGIN_BASE_URL", "MARQUE_PUBLIC_PATHS", "MARQUE_ORIGIN_TIMEOUT_MS",
  "MARQUE_MAX_RESPONSE_BYTES", "MARQUE_REQUIRE_SERVICE_AUTH", "MARQUE_FUNCTION_URL_DOMAIN",
  "MARQUE_ANALYTICS_ENABLED", "MARQUE_ANALYTICS_JSON", "MARQUE_ANALYTICS_ENV", "MARQUE_ANALYTICS_PAGE_ALIASES",
  "MARQUE_ANALYTICS_DURABLE_MODE", "MARQUE_ANALYTICS_SQS_QUEUE_URL", "MARQUE_ANALYTICS_SNS_TOPIC_ARN",
  "MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS", "MARQUE_ANALYTICS_AWS_REGION", "MARQUE_ANALYTICS_AWS_ENDPOINT",
  "MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP", "MARQUE_MARKDOWN", "MARQUE_SITE_ORIGIN", "MARQUE_METRICS", "AWS_REGION",
  "MARQUE_OBSERVE_AGENTS", "MARQUE_MARKDOWN_BY_ACCEPT", "MARQUE_ACTIONS_ENABLED",
  "MARQUE_FETCH_HTML_FOR_ACTIONS", "MARQUE_ACTION_IDS",
];
let cached = { key: null, handler: null, error: null };

/**
 * Lambda entrypoint (`handler.handler`). Configuration is read from process.env on first
 * use (and again only if those variables change), so importing this module never throws.
 * Invalid configuration yields a clean 500 `config-invalid` and one log line.
 */
export async function handler(event, context = undefined) {
  const key = JSON.stringify(ENV_KEYS.map((k) => process.env[k] ?? null));
  if (cached.key !== key) {
    cached = { key, handler: null, error: null };
    try {
      cached.handler = createHandler(configFromEnv(process.env));
    } catch (error) {
      cached.error = error;
      console.error(`marque: invalid configuration: ${error?.message ?? error}`);
    }
  }
  if (!cached.handler) {
    return failSafe("config-invalid", event?.requestContext?.http?.method?.toUpperCase?.());
  }
  return cached.handler(event, context);
}
