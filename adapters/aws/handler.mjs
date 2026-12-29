// Marque AWS Layer 2: regional Lambda Function URL (payload format 2.0) handler.
// Runtime: nodejs22.x / nodejs24.x, ESM, async, no callbacks, no dependencies.
// Contract: lambda-url-v2.contract.md. Tests: lambda-url-v2.contract.test.mjs.
//
// Lambda handler string: handler.handler (zip root) — see "Packaging" in the contract.

import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";

// ---------------------------------------------------------------------------
// Module resolution: "#marque/core" and "#marque/analytics" (package.json "imports" ->
// ./core/ and ./analytics/, present in the packaged zip) or, in the repository checkout,
// ../../core/ and ../../analytics/. All are resolved together so they always come from the
// same copy. The page cache comes from that copy too, but only once it is turned on.
// ---------------------------------------------------------------------------

const RESOLUTION_ERRORS = new Set([
  "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_INVALID_PACKAGE_TARGET",
]);

/** Where core/ and cache/ of the loaded copy are, relative to this file. */
let moduleRoot = "./";

async function loadModules() {
  try {
    return await Promise.all([import("#marque/core"), import("#marque/core/policy"), import("#marque/analytics")]);
  } catch (packaged) {
    if (!RESOLUTION_ERRORS.has(packaged?.code)) throw packaged;
    moduleRoot = "../../";
    try {
      return await Promise.all([import("../../core/index.mjs"), import("../../core/policy.mjs"), import("../../analytics/index.mjs")]);
    } catch (checkout) {
      throw new Error(`Marque core and analytics not found via #marque/* (${packaged.code}) or ../../ (${checkout?.code ?? checkout})`);
    }
  }
}

const [coreModule, policyModule, analyticsModule] = await loadModules();

let cacheModule = null; // until a cache is turned on

/** An error of loading the cache: null when only import() can load it, or else what to throw. */
function cacheLoadError(error) {
  if (error?.code === "ERR_REQUIRE_ESM") return null;
  return RESOLUTION_ERRORS.has(error?.code) || error?.code === "MODULE_NOT_FOUND" // require()'s own name for it
    ? new Error(`Marque cache not found next to core (${error.code})`) : error;
}

/**
 * The cache's module at once, so that createHandler() can check the cache's options like all others. Null where
 * require() cannot load an ES module: Node before 22.12, or any with --no-experimental-require-module.
 */
function loadCacheModuleSync() {
  if (cacheModule !== null) return cacheModule;
  try {
    cacheModule = createRequire(import.meta.url)(moduleRoot === "./" ? "#marque/cache" : "../../cache/index.mjs");
  } catch (error) {
    const failure = cacheLoadError(error);
    if (failure !== null) throw failure;
  }
  return cacheModule;
}

/**
 * The same everywhere. `handler` waits for it before it creates a handler with a cache. Other callers of
 * createHandler() can too, to have a bad cache option refused at once also where require() cannot load it.
 */
export async function loadCacheModule() {
  if (loadCacheModuleSync() !== null) return cacheModule;
  try {
    return (cacheModule = await (moduleRoot === "./" ? import("#marque/cache") : import("../../cache/index.mjs")));
  } catch (error) {
    throw cacheLoadError(error) ?? error;
  }
}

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
/** An origin's headers with these names stay out of a rewrite, as they do out of a cached one. */
const RESERVED_RESPONSE_HEADER = /^x-(?:marque|lab)(?:-|$)/;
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
  markdownForReaders = false,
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
  for (const [name, value] of Object.entries({ requireServiceAuth, markdown, markdownForReaders, metrics, observeAgents, markdownByAccept, fetchHtmlForActions })) {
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
    markdownForReaders: markdown && markdownForReaders, // does nothing without markdown
    metrics,
    region,
    observeAgents,
    markdownByAccept: markdown && markdownByAccept, // does nothing without markdown
    actions: preparedActions,
    fetchHtmlForActions: preparedActions !== null && fetchHtmlForActions, // does nothing without actions
  });
}

/** Written into the zip by `npm run build -- --preload <file>`, and absent from any other build. */
export const PRELOAD_FILE_NAME = "marque.preload.json";
export const PRELOAD_SCHEMA = "marque.aws.preload.v1";
/** The largest preload file that is built or read. */
export const MAX_PRELOAD_FILE_BYTES = 4_194_304;
export const DEFAULT_CACHE_NAMESPACE = "aws";
/** How long a page may be kept for revalidation once a preload is loaded: 7 days, not the cache's own hour. */
export const DEFAULT_PRELOAD_MAX_STALE_REVALIDATE_MS = 604_800_000;
export const MAX_CACHE_TTL_MS = 86_400_000; // 24 hours
export const MAX_CACHE_STALE_REVALIDATE_MS = 2_592_000_000; // 30 days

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

/** A whole number from 0, which is a value of its own here and not "unset". */
function parseNonNegativeIntegerEnv(name, value, max) {
  if (value === undefined || value === "") return undefined;
  if (!/^\d+$/.test(value) || Number(value) > max) throw new TypeError(`${name} must be an integer from 0 to ${max}`);
  return Number(value);
}

/**
 * The pages bundled with this handler, or null without any. A damaged file is no configuration error:
 * createHandler() refuses it, says so to onPreloadStatus, and pages are served as without one.
 */
function preloadFromEnv(env) {
  const mode = env.MARQUE_CACHE_PRELOAD ?? "";
  if (mode === "false" || mode === "off") return null;
  if (mode !== "" && mode !== "true") throw new TypeError('MARQUE_CACHE_PRELOAD must be "true", "false" or "off"');
  let bytes;
  try {
    bytes = readBoundedFileSync(new URL(`./${PRELOAD_FILE_NAME}`, import.meta.url), MAX_PRELOAD_FILE_BYTES);
  } catch (error) {
    return error?.code === "ENOENT" ? null : damagedPreload(error instanceof FileTooLargeError ? "too_large" : "unreadable");
  }
  try {
    const artifact = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return isPlainObject(artifact) ? artifact : damagedPreload("invalid_artifact");
  } catch {
    return damagedPreload("invalid_json");
  }
}

/**
 * The `cache` option from the environment, or null when it is off. Off means that nothing else about
 * the cache is read, neither the file nor the other variables, so turning it off is a complete rollback.
 */
function cacheFromEnv(env) {
  const mode = env.MARQUE_CACHE ?? "";
  if (mode === "" || mode === "false" || mode === "off") return null;
  if (mode !== "true" && mode !== "memory") throw new TypeError('MARQUE_CACHE must be "true", "memory", "false" or "off"');
  const cache = { enabled: true };
  const preload = preloadFromEnv(env);
  if (preload !== null) cache.preload = preload;
  const maxStaleRevalidateMs = parseNonNegativeIntegerEnv(
    "MARQUE_CACHE_MAX_STALE_REVALIDATE_MS", env.MARQUE_CACHE_MAX_STALE_REVALIDATE_MS, MAX_CACHE_STALE_REVALIDATE_MS);
  if (maxStaleRevalidateMs !== undefined) cache.maxStaleRevalidateMs = maxStaleRevalidateMs;
  const maxTtlMs = parseNonNegativeIntegerEnv("MARQUE_CACHE_MAX_TTL_MS", env.MARQUE_CACHE_MAX_TTL_MS, MAX_CACHE_TTL_MS);
  if (maxTtlMs !== undefined) cache.maxTtlMs = maxTtlMs;
  return cache;
}

export class FileTooLargeError extends Error {
  constructor(maxBytes) { super(`larger than ${maxBytes} bytes`); this.name = "FileTooLargeError"; }
}

const READ_CHUNK_BYTES = 262_144;

/**
 * A whole regular file of at most `maxBytes`. A larger one is refused by its size, before anything is
 * read, and one that grows meanwhile as soon as it passes the limit. Never blocks on a FIFO or a device.
 * @param {string | URL} file
 * @param {number} maxBytes
 * @returns {Buffer}
 */
export function readBoundedFileSync(file, maxBytes) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTFILE" });
    if (stat.size > maxBytes) throw new FileTooLargeError(maxBytes);
    const chunks = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
      const count = readSync(fd, chunk, 0, chunk.length, null);
      if (count === 0) return Buffer.concat(chunks, total);
      total += count;
      if (total > maxBytes) throw new FileTooLargeError(maxBytes);
      chunks.push(chunk.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}

/** A plain decimal from 0 to 1. Anything else is 0: a typo in a diagnostic must not take serving down. */
const sampleRateFromEnv = (value) => (typeof value === "string" && /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(value) ? Number(value) : 0);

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
 *   MARQUE_MARKDOWN_FOR_READERS  exactly "true" serves Markdown directly to the three named readers even
 *                                when Accept does not ask for it, unless Accept refuses it (q=0) or is
 *                                malformed. Does nothing without MARQUE_MARKDOWN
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
 * Optional page cache in this instance's memory, off by default. The other three are only read with it on:
 *   MARQUE_CACHE                          "true" | "memory"; unset, "", "false" and "off" are off, and
 *                                         any other value is refused
 *   MARQUE_CACHE_PRELOAD                  "true", the same as unset or "", uses the pages bundled as
 *                                         marque.preload.json, if this build has any, each once the origin has
 *                                         confirmed it with a 304. "false" and "off" do not open the file, and
 *                                         any other value is refused
 *   MARQUE_CACHE_MAX_TTL_MS               integer ms, 0..86400000 (default 300000). The longest a page is used
 *                                         without asking the origin; at 0 it is asked every time
 *   MARQUE_CACHE_MAX_STALE_REVALIDATE_MS  integer ms, 0..2592000000 (default 3600000, or 604800000 once
 *                                         a bundled page has been loaded)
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
 * Optional stage timing, off by default. An invalid value is off:
 *   MARQUE_TIMING_SAMPLE_RATE    share of requests, 0..1, that write one marque.aws.timing.v1 JSON line to stdout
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
    markdownForReaders: env.MARQUE_MARKDOWN_FOR_READERS === "true",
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
  const cache = cacheFromEnv(env);
  if (cache !== null) config.cache = cache;
  const timingSampleRate = sampleRateFromEnv(env.MARQUE_TIMING_SAMPLE_RATE);
  if (timingSampleRate > 0) Object.assign(config, { timingSampleRate, timingJsonLog: true });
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

/** Nanoseconds as whole microseconds, or null when the clock shows no time passed: unknown, never zero. */
function wholeMicroseconds(elapsedNs) {
  if (elapsedNs <= 0n) return null;
  return Number(elapsedNs >= 500n ? (elapsedNs + 500n) / 1000n : 1n);
}

/** The clock behind every duration here, or null when it fails: a measurement must never cost anyone a page. */
function safeHrtime() {
  try { return process.hrtime.bigint(); } catch { return null; }
}

/** Whole microseconds between two safeHrtime() readings, or null when either is missing. */
const microsecondsBetween = (from, to) => (from === null || to === null ? null : wholeMicroseconds(to - from));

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
  tracker, { failure, bypassed, response, rewritten, reason, cachedBytes, format = null, processingUs = null }, coreRequest, cfg, core, evidenceFor,
) {
  const metrics = cfg.metrics
    ? { format, processingUs, region: cfg.region, compression: null, compressedBytesBefore: null, compressedBytesAfter: null }
    : {};
  if (failure) return tracker.recordError(null, { reason: FAILURE_EVENT_REASONS[failure], ...metrics });
  if (bypassed) return tracker.recordBypassResponse(response, coreRequest, cfg.paths, { ...bypassReason(tracker, coreRequest, cfg, core, evidenceFor), ...metrics });
  // Only Markdown can be served to anyone but a named reader, so without it there is no format to lose.
  return tracker.recordResponse(response, { rewritten, reason, ...cachedBytes, ...(cfg.markdown ? { format } : {}), ...metrics });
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
// Optional page cache and preload (../../cache/)
// ---------------------------------------------------------------------------

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** JSON with sorted keys and no spaces, so that equal values are equal strings. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const names = Object.keys(value).filter((name) => value[name] !== undefined).sort();
    return `{${names.map((name) => `${JSON.stringify(name)}:${canonicalJson(value[name])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");
const isDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const isSameDigest = (a, b) => isDigest(a) && isDigest(b) && timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

/**
 * SHA-256 of the code that decides what a page becomes: core's runtime files, this handler, and the
 * cache's rules. The same for a checkout and the zip built from it. Internal: exported for scripts/build.mjs.
 * @param {URL} handlerUrl
 * @param {URL} rootUrl the directory that holds core/ and cache/
 */
export function fingerprintRuntime(handlerUrl, rootUrl) {
  const core = readdirSync(new URL("core/", rootUrl), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".mjs") && !entry.name.endsWith(".test.mjs"))
    .map(({ name }) => `core/${name}`);
  const files = new Map([...core, "cache/index.mjs", "cache/policy.mjs"].map((name) => [name, new URL(name, rootUrl)]));
  files.set("handler.mjs", handlerUrl);
  return sha256Hex([...files.keys()].sort().map((name) => `${name}\0${sha256Hex(readFileSync(files.get(name)))}\n`).join(""));
}

let runtimeFingerprint = null;
/** fingerprintRuntime() of the files this handler runs from. Read once, and only with the cache on. */
export function computeRuntimeBuildFingerprint() {
  return (runtimeFingerprint ??= fingerprintRuntime(new URL(import.meta.url), new URL(moduleRoot, import.meta.url)));
}

/** The most bytes of a page that core is given. */
const optimizeMaxBytesOf = (cfg) => Math.min(DEFAULT_MAX_BYTES, cfg.maxResponseBytes);

/** The digest of the site's actions: what core's prepareActions() returned, or null for none. */
export const hashActions = (prepared) => sha256Hex(canonicalJson(prepared?.actions ?? []));

/** The fields of a binding. A preload's has all of them and no other, also where the value is null. */
const CACHE_BINDING_KEYS = Object.freeze([
  "schema", "buildFingerprint", "siteOrigin", "origin", "pathPrefix", "markdown", "markdownForReaders", "markdownByAccept", "fetchHtmlForActions",
  "optimizeMaxBytes", "actionsSha256", "userVersion",
]);
const CACHE_BINDING_KEY_SET = new Set(CACHE_BINDING_KEYS);

/**
 * Everything besides the request and the origin's page that decides what a cached page looks like. Pages
 * made under another binding are never used: its hash is the version of every cache here. The three
 * namespaces keep apart what the named readers get as HTML and as Markdown, and what other clients get.
 * @param {object} cfg from validateLambdaUrlConfig()
 * @param {{ namespace?: string, version?: string }} [scope] the `cache` options of the same names
 */
export function computeAwsCacheBinding(cfg, { namespace, version } = {}) {
  const binding = Object.freeze({ // CACHE_BINDING_KEYS, or no preload is accepted
    schema: "marque.aws.cache-scope.v1",
    buildFingerprint: computeRuntimeBuildFingerprint(),
    siteOrigin: cfg.siteOrigin,
    origin: cfg.origin,
    pathPrefix: cfg.pathPrefix,
    markdown: cfg.markdown,
    markdownForReaders: cfg.markdownForReaders,
    markdownByAccept: cfg.markdownByAccept,
    fetchHtmlForActions: cfg.fetchHtmlForActions,
    optimizeMaxBytes: optimizeMaxBytesOf(cfg),
    actionsSha256: hashActions(cfg.actions),
    userVersion: version ?? null,
  });
  return Object.freeze({
    binding,
    cacheVersion: sha256Hex(canonicalJson(binding)),
    namespaces: cacheNamespacesOf(namespace),
  });
}

/**
 * What a preload entry's `representation` says: which cache it belongs to, the format of its pages, and the
 * settings in the binding without which there is no such cache.
 */
export const PRELOAD_REPRESENTATIONS = Object.freeze({
  html: Object.freeze({ slot: "html", format: "html", needs: Object.freeze([]) }),
  markdown: Object.freeze({ slot: "markdown", format: "markdown", needs: Object.freeze(["markdown"]) }),
  "markdown-by-accept": Object.freeze({ slot: "markdownByAccept", format: "markdown", needs: Object.freeze(["markdown", "markdownByAccept"]) }),
});

/** The namespace of each cache, by slot: the operator's own `namespace`, and the representation. */
export const cacheNamespacesOf = (namespace = DEFAULT_CACHE_NAMESPACE) => Object.freeze(Object.fromEntries(
  Object.entries(PRELOAD_REPRESENTATIONS).map(([representation, { slot }]) => [slot, `${namespace}:${representation}`])));

/** The operator's part of a cache's namespace, or null when it is not one of `representation`. */
function baseNamespaceOf(namespace, representation) {
  const suffix = `:${representation}`;
  if (typeof namespace !== "string" || !namespace.endsWith(suffix)) return null;
  const base = namespace.slice(0, -suffix.length);
  return isScopePart(base, MAX_CACHE_NAMESPACE_LENGTH) ? base : null;
}

/** The digest of a preload entry's `payload`. */
export const hashPreloadPayload = (payload) => sha256Hex(canonicalJson(payload));

/**
 * The digest of a preload artifact, without its own `integrity`. Each payload is covered by its
 * `payloadSha256`, which is part of this, so that no page is hashed twice.
 */
export function hashPreloadArtifact({ integrity: _integrity, ...body }) {
  return sha256Hex(canonicalJson({ ...body, entries: body.entries.map(({ payload: _payload, ...entry }) => entry) }));
}

const DAMAGED_PRELOAD = Symbol("reason");
/** Stands in for a bundled file that is no artifact. Refused with this reason, like any other bad one. */
const damagedPreload = (reason) => Object.freeze({ [DAMAGED_PRELOAD]: reason });

/** The public URL of an enrolled path, as the cache spells it. */
export function canonicalUrlOf({ siteOrigin, origin }, path) {
  const url = new URL((siteOrigin ?? origin) + path);
  return url.origin + url.pathname;
}

/**
 * Check a whole marque.aws.preload.v1 artifact before any of it is used: its shape, its digests, and that
 * it was made with the same code and settings. The pages themselves are checked by the cache on import.
 * @param {unknown} artifact
 * @param {object} expectedBinding `binding` of computeAwsCacheBinding()
 * @param {{ paths?: string[], namespaces?: Record<string, string>, maxBytes?: number, isPartial?: boolean }} [options]
 *   `paths` are the enrolled ones, and `namespaces` those of the caches it is for, by slot. Without the latter,
 *   all entries must still agree on one. With `isPartial`, only the values that `expectedBinding` has are
 *   compared, but the binding must still have every field
 * @returns {{ ok: true, entries: number, bytes: number, routes: string[], representations: string[] } |
 *   { ok: false, reason: string, field?: string }} `reason` is a short code that quotes nothing from the
 *   artifact. `field` is the name of the binding's first bad field, which can be any text: do not show it
 */
export function validatePreloadArtifact(artifact, expectedBinding, { paths, namespaces, maxBytes = MAX_PRELOAD_FILE_BYTES, isPartial = false } = {}) {
  const refuse = (reason, extra) => ({ ok: false, reason, ...extra });
  try {
    if (!isPlainObject(artifact)) return refuse("invalid_artifact");
    if (artifact[DAMAGED_PRELOAD] !== undefined) return refuse(artifact[DAMAGED_PRELOAD]);
    const { schema, binding, entries, integrity } = artifact;
    if (schema !== PRELOAD_SCHEMA || !isPlainObject(binding) || !Array.isArray(entries) || entries.length === 0 ||
        !isPlainObject(integrity) || integrity.algorithm !== "sha256" || !entries.every(isPlainObject)) return refuse("invalid_artifact");
    if (!isSameDigest(integrity.digest, hashPreloadArtifact(artifact))) return refuse("integrity_mismatch");

    const field = Object.keys(binding).find((name) => !CACHE_BINDING_KEY_SET.has(name)) ??
      CACHE_BINDING_KEYS.find((name) => !Object.hasOwn(binding, name) || binding[name] === undefined) ??
      (isPartial ? Object.keys(expectedBinding) : CACHE_BINDING_KEYS).find((name) => canonicalJson(binding[name]) !== canonicalJson(expectedBinding[name]));
    if (field !== undefined) return refuse("binding_mismatch", { field });

    const version = sha256Hex(canonicalJson(binding));
    const seen = new Set();
    const bases = new Set();
    let bytes = 0;
    for (const { path, representation, payloadSha256, payload } of entries) {
      const kind = Object.hasOwn(PRELOAD_REPRESENTATIONS, representation) ? PRELOAD_REPRESENTATIONS[representation] : null;
      const key = `${representation}\0${path}`;
      if (kind === null || typeof path !== "string" || !isPlainObject(payload) || seen.has(key)) return refuse("invalid_artifact");
      seen.add(key);
      if (!kind.needs.every((name) => binding[name] === true)) return refuse("representation_mismatch");
      if (paths !== undefined && !paths.includes(path)) return refuse("path_not_enrolled");
      const json = canonicalJson(payload);
      bytes += Buffer.byteLength(json);
      if (bytes > maxBytes) return refuse("too_large");
      if (!isSameDigest(payloadSha256, sha256Hex(json))) return refuse("integrity_mismatch");
      const namespace = payload.scope?.namespace;
      bases.add(baseNamespaceOf(namespace, representation));
      if (payload.scope?.version !== version || bases.size > 1 || bases.has(null) ||
          (namespaces !== undefined && namespace !== namespaces[kind.slot])) return refuse("scope_mismatch");
      if (payload.representation !== kind.format) return refuse("representation_mismatch");
      if (payload.canonicalUrl !== canonicalUrlOf(binding, path)) return refuse("invalid_artifact");
    }
    const distinct = (name) => [...new Set(entries.map((entry) => entry[name]))].sort();
    return { ok: true, entries: entries.length, bytes, routes: distinct("path"), representations: distinct("representation") };
  } catch {
    return refuse("invalid_artifact"); // too deep, or a getter or proxy that throws
  }
}

/** 44 leaves room for the longest suffix in cacheNamespacesOf(). */
const MAX_CACHE_NAMESPACE_LENGTH = 44;
const isScopePart = (value, max) => typeof value === "string" && value.length <= max && /^[A-Za-z0-9._:-]+$/.test(value);

/** Options of createCompactHtmlCache() that this handler decides. */
const FIXED_CACHE_OPTIONS = Object.freeze(["representation", "markdown", "allowedOrigins", "requestIdentityEncoding"]);
/** Limits of this adapter, the same as in template.yaml. The cache checks every other option itself. */
const CACHE_DURATION_LIMITS = Object.freeze({ maxTtlMs: MAX_CACHE_TTL_MS, maxStaleRevalidateMs: MAX_CACHE_STALE_REVALIDATE_MS });

/** Internal, for scripts/preload.mjs and the tests: what openReaderCaches() returned for a handler. */
export const READER_CACHES = Symbol("marque.aws.readerCaches");

/**
 * The caches of one handler, or null when `cache` is off, which costs nothing. There is one for each kind of
 * answer, so that neither a lookup nor a wait for another request's fetch can cross from one to another.
 * `ready` settles once they can be used, and never rejects; null when they can at once. `slots` is set once and
 * for all. It is null until then where the module has to be waited for, or while the import of a preload decides
 * how long pages are kept, and stays null if the module or an option turns out to be bad only then.
 */
function openReaderCaches(option, cfg, warnsOfRejection) {
  if (option === undefined || option === null || option === false) return null;
  if (option !== true && !isPlainObject(option)) throw new TypeError("cache must be a boolean or a plain options object");
  const { enabled = true, namespace, version, preload = null, onPreloadStatus, ...portable } = option === true ? {} : option;
  if (typeof enabled !== "boolean") throw new TypeError("cache.enabled must be a boolean");
  if (!enabled) return null;

  const fixed = FIXED_CACHE_OPTIONS.find((name) => portable[name] !== undefined);
  if (fixed !== undefined) throw new TypeError(`cache.${fixed} is set by this handler`);
  for (const [name, value, max] of [["namespace", namespace, MAX_CACHE_NAMESPACE_LENGTH], ["version", version, 64]]) {
    if (value !== undefined && !isScopePart(value, max)) {
      throw new TypeError(`cache.${name} must be 1 to ${max} letters, digits, ".", "_", ":" or "-"`);
    }
  }
  for (const [name, max] of Object.entries(CACHE_DURATION_LIMITS)) {
    const value = portable[name];
    if (value !== undefined && !(Number.isSafeInteger(value) && value >= 0 && value <= max)) {
      throw new TypeError(`cache.${name} must be an integer from 0 to ${max}`);
    }
  }
  if (onPreloadStatus !== undefined && typeof onPreloadStatus !== "function") throw new TypeError("cache.onPreloadStatus must be a function");
  const artifact = preload === false ? null : preload;
  if (artifact !== null) {
    if (!isPlainObject(artifact)) throw new TypeError("cache.preload must be a preload artifact, false or null");
    // Any store of the caller's may hold pages that a refused preload must not touch, also one in memory.
    if (portable.store !== undefined || portable.frontCache) {
      throw new TypeError("cache.preload needs this handler's own memory: it cannot be used with cache.store or cache.frontCache");
    }
  }

  const loaded = loadCacheModuleSync();
  const { binding, cacheVersion, namespaces } = computeAwsCacheBinding(cfg, { namespace, version });
  const verdict = artifact === null ? null : validatePreloadArtifact(artifact, binding, { paths: cfg.paths, namespaces });

  const caches = { slots: null, ready: null };
  const open = ({ createCompactHtmlCache }) => {
    const openAll = (extra) => {
      const openOne = (slot, representation) => createCompactHtmlCache({
        ...portable, ...extra, representation, namespace: namespaces[slot], version: cacheVersion,
        allowedOrigins: [cfg.siteOrigin ?? cfg.origin], requestIdentityEncoding: true,
      });
      return Object.freeze({
        html: openOne("html", "html"),
        markdown: cfg.markdown ? openOne("markdown", "markdown") : null,
        markdownByAccept: cfg.markdownByAccept ? openOne("markdownByAccept", "markdown") : null,
      });
    };
    const report = (status) => reportPreload(status, onPreloadStatus, warnsOfRejection);
    if (!verdict?.ok || portable.maxStaleRevalidateMs !== undefined) {
      caches.slots = openAll();
      return verdict === null ? null : importPreload(artifact, verdict, caches.slots).then(report);
    }
    // Pages are only kept for longer with a preload that gave at least one. Without, the cache is as if there were none.
    const staged = openAll({ maxStaleRevalidateMs: DEFAULT_PRELOAD_MAX_STALE_REVALIDATE_MS });
    return importPreload(artifact, verdict, staged).then((status) => {
      caches.slots = status.status === "loaded" ? staged : openAll();
      report(status);
    });
  };
  caches.ready = loaded !== null ? open(loaded) : loadCacheModule().then(open).catch((error) => {
    // Too late to refuse the options. Pages are served without a cache, and the operator is told why.
    notifyQuietly(console.error, `marque: page cache is off: ${error?.message ?? error}`);
  });
  return caches;
}

const PRELOAD_REASON = /^[a-z][a-z_]{0,39}$/;

/**
 * Import a whole artifact, or none of it. `verdict` is validatePreloadArtifact()'s. A page that is merely too
 * old is left out without that. Never rejects: pages are then served as without a preload. Only for caches
 * with a store of their own.
 */
async function importPreload(artifact, verdict, slots) {
  const touched = new Set(); // the caches that got a page from this artifact
  const reject = async (reason) => {
    for (const cache of touched) try { await cache.clear(); } catch { /* a memory cache does not fail */ }
    return { status: "rejected", reason: PRELOAD_REASON.test(reason) ? reason : "import_failed" };
  };
  if (!verdict.ok) return reject(verdict.reason);
  const cacheOf = ({ representation }) => slots[PRELOAD_REPRESENTATIONS[representation].slot];
  if (artifact.entries.some((entry) => cacheOf(entry) === null)) return reject("representation_mismatch");
  let imported = 0;
  let skipped = 0;
  try {
    for (const entry of artifact.entries) {
      const cache = cacheOf(entry);
      const result = await cache.importPreload(entry.payload);
      if (result.reason !== null && result.reason !== "expired") return await reject(result.reason);
      if (result.imported > 0) touched.add(cache);
      imported += result.imported;
      skipped += result.skipped;
    }
  } catch {
    return reject("import_failed");
  }
  return { status: imported > 0 ? "loaded" : "expired", imported, skipped };
}

/** Tell the hook what became of the preload. A refusal is logged only for an operator who asked for diagnostics. */
function reportPreload(status, onPreloadStatus, warnsOfRejection) {
  notifyQuietly(onPreloadStatus, Object.freeze(status));
  if (status.status !== "rejected" || !warnsOfRejection) return;
  notifyQuietly(console.error, JSON.stringify({ source: "marque-aws-reader", level: "warn", code: "preload_rejected", reason: status.reason }));
}

/** Call an optional hook or writer without waiting for it. Its errors and rejected promises go nowhere. */
function notifyQuietly(hook, value) {
  if (typeof hook !== "function") return;
  try { Promise.resolve(hook(value)).catch(() => {}); } catch { /* a hook cannot affect the page */ }
}

const prefersMarkdown = coreModule.prefersMarkdown ?? (() => false); // undefined in an older core
const rejectsMarkdown = policyModule.rejectsMarkdown ?? (() => true); // fail closed to HTML in an older core

/** What core lets this client have: "reader", "markdown_only", or null when it does not say. */
function deliveryModeOf(coreRequest, delivery, cfg, core) {
  if (typeof core.inspectRequestDelivery !== "function") { // an older core. Only a named reader may get compact HTML
    return (core.isReader ?? isReader)(coreRequest.headers.get("user-agent") ?? "") === true ? "reader" : "markdown_only";
  }
  try {
    const { ok, mode } = core.inspectRequestDelivery(coreRequest, cfg.paths, { markdown: cfg.markdown, ...delivery });
    return ok === true && (mode === "reader" || mode === "markdown_only") ? mode : null;
  } catch {
    return null;
  }
}

/**
 * The cache that may answer an eligible request, as `{ mode, slot }`. `slot` is null when none may.
 * Only ever asked once every gate has let the request through, so that no other request can touch one.
 */
function routeToCache(coreRequest, headers, rawPath, delivery, cfg, core) {
  const mode = deliveryModeOf(coreRequest, delivery, cfg, core);
  // The origin is asked for HTML in place of what an unsigned request accepts, but not of what a signed one
  // does. The cache would not know the two pages apart.
  const isAskedForAsItIs = cfg.fetchHtmlForActions && hasActionOn(rawPath, cfg) && SIGNED_REQUEST_HEADERS.some((n) => n in headers);
  if (mode === null || isAskedForAsItIs) return { mode, slot: null };
  if (mode === "markdown_only") return { mode, slot: cfg.markdownByAccept ? "markdownByAccept" : null };
  const accept = coreRequest.headers.get("accept");
  const wantsMd = cfg.markdown && (cfg.markdownForReaders ? rejectsMarkdown(accept) === false : prefersMarkdown(accept) === true);
  return { mode, slot: wantsMd ? "markdown" : "html" };
}

/**
 * The request as the cache sees it: the headers that the origin really gets, and what the viewer says about
 * caching. With fetchHtmlForActions that is one Accept for all who want Markdown, so they share a page. Any other
 * header, such as X-Forwarded-Host, never reaches the origin, so no page can depend on one.
 */
function buildCacheRequest(coreRequest, originHeaders) {
  const headers = new Headers();
  for (const [source, names] of [[originHeaders, ORIGIN_REQUEST_HEADER_ALLOWLIST], [coreRequest.headers, ["cache-control", "pragma"]]]) {
    for (const name of names) if (source.has(name)) headers.set(name, source.get(name));
  }
  return new Request(coreRequest.url, { headers });
}

// ---------------------------------------------------------------------------
// Optional stage timing (marque.aws.timing.v1)
// ---------------------------------------------------------------------------

export const TIMING_SCHEMA = "marque.aws.timing.v1";

/**
 * What one sampled request's time went to. It is told of each step by serveFromOrigin(), and `finish()`
 * makes the summary. Every time is a whole number of microseconds, at least 1, or null when it is not known.
 * `compactUs`, `cssUs`, `actionsUs` and `markdownUs` are core's own, see optimize(): no time is in two of them.
 */
function createRequestTiming(page) {
  const startedAt = safeHrtime();
  let fetchStartedAt = null;
  let headersArrivedAt = null; // of the latest fetch
  let bodyStartedAt = null;
  let headersNs = 0n; // over the fetches in timedFetches, so only the answer when that is all of them
  let timedFetches = 0;
  let stages = {};
  const facts = { cache: "off", preloaded: false, originStatus: null, originFetches: 0, bodyReadUs: null };
  const stage = (name) => (Number.isSafeInteger(stages?.[name]) && stages[name] >= 1 ? stages[name] : null);
  return {
    /** Until the cache has answered, "miss": the page then comes from the origin, or not at all. */
    cacheRouted(isUsed) { facts.cache = isUsed ? "miss" : "bypass"; },
    cacheAnswered({ cacheStatus, coalesced, preloaded }) {
      facts.cache = coalesced === true ? "coalesced" : cacheStatus;
      facts.preloaded = preloaded === true;
    },
    fetchStarted() {
      facts.originFetches++;
      facts.originStatus = null;
      headersArrivedAt = null;
      fetchStartedAt = safeHrtime();
    },
    headersArrived(status) {
      headersArrivedAt = safeHrtime();
      if (fetchStartedAt !== null && headersArrivedAt !== null) {
        headersNs += headersArrivedAt - fetchStartedAt;
        timedFetches++;
      }
      facts.originStatus = Number.isInteger(status) ? status : null;
    },
    /** Core has the whole page. */
    bodyArrived() { facts.bodyReadUs ??= microsecondsBetween(headersArrivedAt, safeHrtime()); },
    /** The same for a page that core never gets, which is read only once it is returned. */
    bodyStarted() { bodyStartedAt = safeHrtime(); },
    bodyRead() { facts.bodyReadUs = microsecondsBetween(bodyStartedAt, safeHrtime()); },
    stagesTimed(summary) { stages = summary; },
    finish({ failure, response, rewritten }) {
      const totalUs = microsecondsBetween(startedAt, safeHrtime());
      const result = failure || response.status >= 400 ? "error" : rewritten ? "compact" : "original";
      return Object.freeze({
        schema: TIMING_SCHEMA, ts: analyticsModule.formatTimestamp(Date.now()), page, result,
        format: result === "compact" ? formatOf(response) : null,
        cache: facts.cache, preloaded: facts.preloaded, originStatus: facts.originStatus, originFetches: facts.originFetches,
        totalUs, originHeadersUs: timedFetches === facts.originFetches ? wholeMicroseconds(headersNs) : null,
        bodyReadUs: result === "error" ? null : facts.bodyReadUs,
        compactUs: stage("compactUs"), cssUs: stage("cssUs"), actionsUs: stage("actionsUs"), markdownUs: stage("markdownUs"),
      });
    },
  };
}

/**
 * Stage timing for one handler, or null when it is off. `start(path)` gives a request its timing, or null when
 * the request is not in the sample. Nothing here waits for the hook or the line, and neither can fail a page.
 */
function createTimings({ timingSampleRate = 0, onTiming = null, timingJsonLog = false, writeLine, analytics, analyticsEnv }, cfg) {
  if (typeof timingSampleRate !== "number" || !(timingSampleRate >= 0 && timingSampleRate <= 1)) {
    throw new TypeError("timingSampleRate must be a number from 0 to 1");
  }
  if (onTiming !== null && typeof onTiming !== "function") throw new TypeError("onTiming must be a function");
  if (typeof timingJsonLog !== "boolean") throw new TypeError("timingJsonLog must be a boolean");
  if (timingSampleRate === 0 || (onTiming === null && !timingJsonLog)) return null;
  const write = timingJsonLog ? (typeof writeLine === "function" ? writeLine : writeStdoutLine) : null;
  // The page IDs of the analytics events, whether or not those are on. A path that is not safe has none.
  const aliases = new Map([...aliasEntries(analytics?.pageAliases), ...(analyticsEnv?.pageAliases ?? [])]);
  const pages = analyticsModule.buildPageTable(cfg.paths, aliases);
  return {
    logsJson: timingJsonLog,
    start(path) {
      try { return Math.random() < timingSampleRate ? createRequestTiming(pages.get(path) ?? null) : null; } catch { return null; }
    },
    report(timing, outcome) {
      let summary;
      try { summary = timing.finish(outcome); } catch { return; } // a diagnostic cannot affect the page
      notifyQuietly(onTiming, summary);
      if (write !== null) notifyQuietly(write, JSON.stringify(summary));
    },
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
 * optimize() only runs on responses whose Cache-Control is `public` or positive `s-maxage`
 * without `private` or `no-store`, and a rewrite always carries `private, no-store` plus
 * `Vary: User-Agent`.
 */
export function isRewrittenResponse(response) {
  if (!response || typeof response !== "object" || !response.headers?.get) return false;
  if (response.status !== 200) return false;
  const cc = directives(response.headers.get("cache-control"));
  if (!cc.has("private") || !cc.has("no-store") || cc.has("public") || cc.has("s-maxage")) return false;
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

/** Reject with signal.reason as soon as `signal` aborts. What `promise` still brings then goes to `discard`. */
function raceAbort(promise, signal, discard = () => {}) {
  const abandon = () => { promise.then(discard).catch(() => {}); };
  if (signal.aborted) {
    abandon();
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason);
      abandon();
    };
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

const hasActionOn = (rawPath, cfg) => cfg.actions !== null && cfg.actions.actions.some(({ path }) => path === rawPath);

/**
 * Whether to ask the origin for HTML instead of what the viewer's Accept names. Some origins answer
 * an Accept that names Markdown with Markdown of their own, which core cannot add an action to.
 * Same rule as requestForHtml() in ../cloudflare/index.mjs. Core still gets the viewer's Accept.
 */
function needsHtmlForActions(headers, rawPath, eligible, cfg) {
  return eligible && cfg.fetchHtmlForActions && hasActionOn(rawPath, cfg) &&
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
 * `private, no-store` with no shared-cache lifetimes. `timing` is told how long the body takes, if there is one.
 */
async function toLambdaResponse(response, method, cfg, signal, { rewritten, privatePartition }, timing = null) {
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
    for (const n of [...source.keys()]) if (RESERVED_RESPONSE_HEADER.test(n)) source.delete(n);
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
    const timed = response.body ? timing : null;
    timed?.bodyStarted();
    const bytes = await readCappedBody(response, cfg.maxResponseBytes, signal);
    timed?.bodyRead();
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

async function handle(event, context, { cfg, core, fetchImpl, collector, enqueueDurably, evidenceFor, actionExposure, caches, timings }) {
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
  const route = caches !== null && eligible ? routeToCache(coreRequest, headers, event.rawPath, delivery, cfg, core) : null;
  const timing = timings?.start(event.rawPath) ?? null;
  if (caches !== null) timing?.cacheRouted(route !== null && route.slot !== null);
  const { envelope, outcome } = await serveFromOrigin({
    originUrl, originHeaders, method, rawPath: event.rawPath, coreRequest, eligible, delivery, privatePartition, tracker,
    recordsActions: actionExposure !== null, caches, route, timing,
  }, cfg, core, fetchImpl);
  if (timing !== null) timings.report(timing, outcome);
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
 *
 * With a cache in `route`, the page comes through that: from memory, confirmed by the origin's 304, or
 * fetched and optimized exactly as without one.
 */
async function serveFromOrigin(
  { originUrl, originHeaders, method, rawPath, coreRequest, eligible, delivery, privatePartition, tracker, recordsActions, caches, route, timing }, cfg, core, fetchImpl,
) {
  // The ref'd timer bounds fetch, core, the cache and body reads.
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("origin fetch timed out", "TimeoutError")), cfg.timeoutMs);
  const { signal } = controller;
  // A tighter maxResponseBytes also bounds core's own gate and its internal clone read.
  const optimizeMaxBytes = optimizeMaxBytesOf(cfg);
  const usesCache = route !== null && route.slot !== null;
  let processingUs = null; // of core's work on the page; null until it has run

  const serve = async ({ response, ...outcome }, bodyTiming = null) => ({
    envelope: await toLambdaResponse(response, method, cfg, signal, { rewritten: outcome.rewritten === true, privatePartition }, bodyTiming),
    outcome: { response, ...outcome },
  });

  /** One GET or HEAD to the origin. `ifNoneMatch` is the ETag of a cached page, never one of the viewer's. */
  const fetchOrigin = async (ifNoneMatch = null) => {
    const init = { method, headers: originHeaders, redirect: "manual", signal };
    if (ifNoneMatch !== null) {
      init.headers = new Headers(originHeaders);
      init.headers.set("if-none-match", ifNoneMatch);
      // Sends `Cache-Control: max-age=0`. By default fetch() adds `no-cache` to a request with a validator,
      // and many servers then answer with the whole page instead of a 304.
      init.cache = "no-cache";
    }
    timing?.fetchStarted();
    const origin = await raceAbort(Promise.resolve(fetchImpl(originUrl.href, init)), signal, cancelQuietly);
    timing?.headersArrived(origin.status);
    const length = declaredLength(origin);
    if (length !== null && length > cfg.maxResponseBytes) {
      cancelQuietly(origin);
      throw new ResponseTooLargeError();
    }
    return origin;
  };

  /**
   * Run core on the origin's page. Resolves to the rewrite, or to the untouched page and why. `isUnread`
   * says that core never got to see it.
   */
  const optimizePage = async (origin) => {
    const kept = { rewritten: false, decision: null, deliveredActions: [] };
    const eligibility = inspectOriginResponseEligibility(origin, optimizeMaxBytes);
    if (!eligibility.ok) return { ...kept, response: origin, reason: eligibility.reason, isUnread: true };

    const original = origin.clone();
    const options = { maxBytes: optimizeMaxBytes };
    if (cfg.markdown) options.markdown = true;
    if (cfg.markdownForReaders) options.markdownForReaders = true;
    if (cfg.actions !== null) {
      options.actions = cfg.actions;
      // The operator's own public origin: never the backend, a request header or domainName.
      options.url = cfg.siteOrigin + rawPath;
    }
    Object.assign(options, delivery);
    let decision = null;
    // Only remembered: core can still decide after a timeout has already answered 504.
    if (tracker || usesCache) {
      options.onDecision = (snapshot) => {
        decision = snapshot ?? null;
        tracker?.observeDecision(cfg.markdown || cfg.metrics ? snapshot : withoutFormat(snapshot));
      };
    }
    // Only remembered, too. Keyed by endpoint, so a core that repeats itself counts once. A cached page
    // needs them even when nobody counts them now.
    const delivered = new Map();
    if (recordsActions || (usesCache && cfg.actions !== null)) {
      options.onActionDelivery = (added) => {
        const endpoint = added?.endpoint;
        if (signal.aborted || typeof endpoint !== "string" || delivered.has(endpoint) || delivered.size >= MAX_ACTION_EXPOSURES_PER_REQUEST) return;
        delivered.set(endpoint, { endpoint, format: added.format });
      };
    }
    // Core calls this once it has read the whole body, so the download is not timed. A core
    // that never calls it leaves the time unknown.
    let startedAt = null;
    const isMetered = cfg.metrics && tracker;
    if (isMetered || timing) {
      options.onProcessingStart = () => {
        timing?.bodyArrived();
        if (isMetered) startedAt = safeHrtime();
      };
    }
    if (timing) options.onTimings = (summary) => timing.stagesTimed(summary);
    let result = null;
    let reason;
    try {
      result = await raceAbort(Promise.resolve(core.optimize(coreRequest, origin, cfg.paths, options)), signal);
    } catch (error) {
      if (signal.aborted) {
        cancelQuietly(origin);
        cancelQuietly(original);
        throw error;
      }
      reason = "runtime_error"; // core failure: fall back to the original
    }
    if (startedAt !== null) processingUs = microsecondsBetween(startedAt, safeHrtime());
    if (isRewrittenResponse(result)) {
      const format = formatOf(result, decision?.format);
      // Core never does this. A client that only asked for Markdown must not get compact HTML from any other.
      if (route?.mode !== "markdown_only" || format === "markdown") {
        cancelQuietly(original);
        return { response: result, rewritten: true, decision, format, processingUs, deliveredActions: [...delivered.values()] };
      }
      reason = "runtime_error";
    }
    if (result && result !== origin) cancelQuietly(result);
    cancelQuietly(origin);
    return { ...kept, decision, response: original, reason, processingUs };
  };

  const serveLive = async () => {
    const origin = await fetchOrigin();
    try {
      if (!eligible) return await serve({ response: origin, bypassed: true }, timing);
      const page = await optimizePage(origin);
      return await serve(page, page.isUnread ? timing : null);
    } catch (error) {
      cancelQuietly(origin);
      throw error;
    }
  };

  const serveCached = async ({ slot, mode }) => {
    if (caches.ready !== null) await raceAbort(caches.ready, signal);
    if (caches.slots === null) { // see openReaderCaches()
      timing?.cacheRouted(false);
      return serveLive();
    }
    let page = null; // what core made for this very request; null when it did not have to run
    const answer = await raceAbort(caches.slots[slot].resolve({
      request: buildCacheRequest(coreRequest, originHeaders),
      fetchUpstream: ({ ifNoneMatch }) => fetchOrigin(ifNoneMatch),
      transform: async (origin) => {
        page = await optimizePage(origin);
        const { response, rewritten, decision, deliveredActions } = page;
        return { response, rewritten, decision, deliveredActions };
      },
    }), signal, ({ response }) => cancelQuietly(response));
    timing?.cacheAnswered(answer);
    const { response, rewritten, htmlBytesBefore, htmlBytesAfter, deliveredActions } = answer;
    if (rewritten && mode === "markdown_only" && formatOf(response) !== "markdown") { // see optimizePage()
      cancelQuietly(response);
      return serveLive();
    }
    if (page !== null) return serve({ ...page, response }, page.isUnread ? timing : null);
    if (!rewritten) { // the cache's own 502, for a 304 that nobody asked the origin for
      cancelQuietly(response);
      return originFailure("upstream-error", method);
    }
    return serve({ response, rewritten, reason: "optimized", cachedBytes: { htmlBytesBefore, htmlBytesAfter }, format: formatOf(response), deliveredActions });
  };

  try {
    return await (usesCache ? serveCached(route) : serveLive());
  } catch (error) {
    const { envelope, outcome } = upstreamFailure(error, signal, method);
    return { envelope, outcome: { ...outcome, processingUs } };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Production factory. Validates configuration once.
 * deps: { originBaseUrl, paths, timeoutMs?, maxResponseBytes?, requireServiceAuth?,
 *         functionUrlDomain?, siteOrigin? (public https origin; required with markdown and with actions),
 *         markdown? (default false), markdownForReaders? (default false; nothing without markdown),
 *         markdownByAccept? (default false; nothing without markdown),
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
 *         durableAnalytics? (default: off), cache? (default: off),
 *         timingSampleRate? (default 0; the share of requests, 0..1, whose steps are timed. At 0 no clock is read),
 *         onTiming? (gets each marque.aws.timing.v1 summary; never awaited),
 *         timingJsonLog? (default false; also writes each summary with writeLine) }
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
 *
 * cache: true, or { enabled? (default true), namespace? (default "aws"), version?, preload? (a marque.aws.preload.v1
 *   artifact from scripts/preload.mjs; not together with store or frontCache), onPreloadStatus? } and the options of
 *   createCompactHtmlCache() in ../../cache/ except those this handler sets itself. Limits apply to each of up
 *   to three caches: HTML, Markdown, and Markdown for other clients. With a custom `core` and a shared `store`,
 *   change `version` whenever that core does. A bad option throws; a preload that cannot be used never does.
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
  const timings = createTimings(deps, cfg);
  const caches = openReaderCaches(deps.cache, cfg, timings?.logsJson === true);
  const services = { cfg, core, fetchImpl, collector, enqueueDurably, evidenceFor, actionExposure, caches, timings };
  const marqueLambdaUrlHandler = async (event, context = undefined) => handle(event, context, services);
  return Object.defineProperty(marqueLambdaUrlHandler, READER_CACHES, { value: caches });
}

const ENV_KEYS = [
  "MARQUE_ORIGIN_BASE_URL", "MARQUE_PUBLIC_PATHS", "MARQUE_ORIGIN_TIMEOUT_MS",
  "MARQUE_MAX_RESPONSE_BYTES", "MARQUE_REQUIRE_SERVICE_AUTH", "MARQUE_FUNCTION_URL_DOMAIN",
  "MARQUE_ANALYTICS_ENABLED", "MARQUE_ANALYTICS_JSON", "MARQUE_ANALYTICS_ENV", "MARQUE_ANALYTICS_PAGE_ALIASES",
  "MARQUE_ANALYTICS_DURABLE_MODE", "MARQUE_ANALYTICS_SQS_QUEUE_URL", "MARQUE_ANALYTICS_SNS_TOPIC_ARN",
  "MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS", "MARQUE_ANALYTICS_AWS_REGION", "MARQUE_ANALYTICS_AWS_ENDPOINT",
  "MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP", "MARQUE_MARKDOWN", "MARQUE_MARKDOWN_FOR_READERS", "MARQUE_SITE_ORIGIN", "MARQUE_METRICS", "AWS_REGION",
  "MARQUE_OBSERVE_AGENTS", "MARQUE_MARKDOWN_BY_ACCEPT", "MARQUE_ACTIONS_ENABLED",
  "MARQUE_FETCH_HTML_FOR_ACTIONS", "MARQUE_ACTION_IDS",
  "MARQUE_CACHE", "MARQUE_CACHE_PRELOAD", "MARQUE_CACHE_MAX_TTL_MS", "MARQUE_CACHE_MAX_STALE_REVALIDATE_MS",
  "MARQUE_TIMING_SAMPLE_RATE",
];
let cached = { key: null, handler: null }; // a promise, which requests that arrive together share

/** The handler that `env` describes, or null when it is not valid. Reads `env` at once. */
async function handlerFromEnv(env) {
  try {
    const config = configFromEnv(env);
    if (config.cache) await loadCacheModule();
    return createHandler(config);
  } catch (error) {
    console.error(`marque: invalid configuration: ${error?.message ?? error}`);
    return null;
  }
}

/**
 * Lambda entrypoint (`handler.handler`). Configuration is read from process.env on first
 * use (and again only if those variables change), so importing this module never throws.
 * Invalid configuration yields a clean 500 `config-invalid` and one log line.
 */
export async function handler(event, context = undefined) {
  const key = JSON.stringify(ENV_KEYS.map((k) => process.env[k] ?? null));
  if (cached.key !== key) cached = { key, handler: handlerFromEnv(process.env) };
  const serve = await cached.handler;
  if (serve === null) {
    return failSafe("config-invalid", event?.requestContext?.http?.method?.toUpperCase?.());
  }
  return serve(event, context);
}
