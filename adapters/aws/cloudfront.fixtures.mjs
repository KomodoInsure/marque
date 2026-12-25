// Test fixtures and local harness for Marque's CloudFront layer (Layer 1).
//
// Nothing here is deployed and nothing here decides routing. It provides:
//   * authentic `cloudfront-js-2.0` viewer-request event objects,
//   * a mock of the `cloudfront` module (`cf.selectRequestOriginById`,
//     `cf.updateRequestOrigin`) that records every origin switch,
//   * a CloudFront cache simulator that keeps CloudFront's real execution order
//     (viewer-request function -> cache key -> lookup -> origin -> store) and,
//     by default, runs the REAL generated cloudfront-js-2.0 code from
//     cloudfront-viewer-request.mjs inside node:vm,
//   * a model of Lambda Function URL `AuthType: AWS_IAM` delivery,
//   * Kestrel sample-site helpers.
//
// Routing constants are re-exported from the production module; the reader
// regex and unsafe header list live only in core.
//
// Zero dependencies. Node 22+.

import {
  VARIANT_HEADER,
  VARIANTS,
  LOOP_HEADER,
  DEFAULT_PUBLIC_PATHS,
  DEFAULT_LAMBDA_ORIGIN_ID,
  LAMBDA_ORIGIN_REQUEST_HEADERS,
  generateCloudFrontViewerRequestCode,
  compileCloudFrontViewerRequest,
} from "./cloudfront-viewer-request.mjs";

export { VARIANT_HEADER, VARIANTS, LOOP_HEADER, DEFAULT_PUBLIC_PATHS, DEFAULT_LAMBDA_ORIGIN_ID, LAMBDA_ORIGIN_REQUEST_HEADERS };

export const DEFAULT_SITE_ORIGIN_ID = "marque-site-origin";
export const DEFAULT_LAMBDA_ORIGIN_DOMAIN = "abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-east-1.on.aws";
export const DEFAULT_SITE_ORIGIN_DOMAIN = "origin.aster.example";
export const DEFAULT_HOST = "aster.example";

/** Cache-key headers the Cache Policy must configure (header whitelist). */
export const PARTITIONED_CACHE_KEY_HEADERS = Object.freeze([VARIANT_HEADER]);

/** Viewer credential headers that must never reach Lambda or be relayed upstream. */
export const VIEWER_CREDENTIAL_HEADERS = Object.freeze(["authorization", "proxy-authorization", "cookie", "poppy-session"]);

/** CloudFront OAC / AWS SigV4 service headers that must never be relayed to the site origin. */
export const SERVICE_SIGNATURE_HEADERS = Object.freeze(["authorization", "x-amz-date", "x-amz-content-sha256", "x-amz-security-token"]);

/** Headers CloudFront adds when OAC signs a request to the Lambda origin. */
export const OAC_SIGNED_HEADERS = Object.freeze(["authorization", "x-amz-date", "x-amz-content-sha256", "host"]);

/**
 * Headers Lambda copies from its origin request onto the upstream fetch of the
 * fixed approved origin. Everything else, in particular viewer credentials and
 * OAC/SigV4 service headers, is dropped; the loop guard is added.
 */
export const APPROVED_ORIGIN_FETCH_HEADERS = Object.freeze(["user-agent", "accept", "accept-language"]);

/**
 * Kestrel sample-site route set (mirrors integration/site/origin.mjs, read-only).
 * Only `enrolled: true` routes may ever get the `reader` variant.
 */
export const KESTREL_ROUTES = Object.freeze([
  { path: "/pricing", enrolled: true, status: 200, why: "enrolled public page" },
  { path: "/guides/migration", enrolled: true, status: 200, why: "enrolled public page" },
  { path: "/pricing-estimator", enrolled: false, status: 200, why: "excluded: CSS hides conflicting prices" },
  { path: "/app", enrolled: false, status: 200, why: "excluded: JavaScript shell" },
  { path: "/account", enrolled: false, status: 200, why: "excluded: private page with Set-Cookie" },
  { path: "/old-pricing", enrolled: false, status: 301, why: "excluded: 301 redirect to /pricing" },
]);

export const READER_USER_AGENTS = Object.freeze({
  "ChatGPT-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot",
  "Claude-User": "Claude-User/1.0 (+https://www.anthropic.com/claude-user)",
  "Perplexity-User": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)",
  "perplexity-user (lowercase)": "perplexity-user/1.0",
});

export const NON_READER_USER_AGENTS = Object.freeze({
  "Mozilla/5.0": "Mozilla/5.0",
  Chrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  GPTBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.2; +https://openai.com/gptbot",
  "OAI-SearchBot": "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
  ClaudeBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
  PerplexityBot: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)",
  "NotChatGPT-User": "NotChatGPT-User/1.0",
  "Claude-UserPreview": "Mozilla/5.0 (compatible; Claude-UserPreview/1.0)",
  empty: "",
});

export const ORIGIN_HTML =
  '<!doctype html><html><head><title>Pricing</title><link rel="stylesheet" href="/style.css">' +
  '</head><body><main><h1>Pricing</h1><p>Starter $19 per seat</p></main><script src="/app.js"></script></body></html>';

export const READER_HTML =
  "<!doctype html><html><head><title>Pricing</title></head><body><main><h1>Pricing</h1>" +
  "<p>Starter $19 per seat</p></main></body></html>";

// ---------------------------------------------------------------------------
// Event factory: cloudfront-js-2.0 viewer-request
// ---------------------------------------------------------------------------

function toValueMap(input, lowercaseKeys) {
  const out = {};
  if (!input) return out;
  for (const [rawName, raw] of Object.entries(input)) {
    const name = lowercaseKeys ? rawName.toLowerCase() : rawName;
    if (raw === undefined) continue;
    if (raw !== null && typeof raw === "object") {
      out[name] = { ...raw };
    } else {
      out[name] = { value: String(raw) };
    }
  }
  return out;
}

function parseQuery(search) {
  const out = {};
  if (!search) return out;
  for (const part of search.split("&")) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const name = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? "" : part.slice(eq + 1);
    if (out[name]) {
      out[name].multiValue = out[name].multiValue || [{ value: out[name].value }];
      out[name].multiValue.push({ value });
    } else {
      out[name] = { value };
    }
  }
  return out;
}

/**
 * Build a CloudFront Functions (`cloudfront-js-2.0`) viewer-request event.
 *
 * Shape (per the CloudFront Functions event structure):
 *   { version: "1.0", context: { distributionDomainName, distributionId,
 *     eventType: "viewer-request", requestId }, viewer: { ip },
 *     request: { method, uri, querystring, headers, cookies } }
 * Header names are lowercase and values are `{ value }` objects. CloudFront
 * parses the Cookie header into `request.cookies`; `cookieHeader` lets a test
 * also put a raw `cookie` entry in `headers` to prove both paths are checked.
 *
 * @param {object} [overrides]
 * @param {string} [overrides.method="GET"]
 * @param {string} [overrides.uri="/pricing"] may contain "?query", which is split into querystring
 * @param {Record<string,string|object>} [overrides.querystring]
 * @param {string} [overrides.userAgent] defaults to a Claude-User reader UA; null omits the header
 * @param {Record<string,string|object|undefined>} [overrides.headers] any case; lowercased
 * @param {Record<string,string|object>} [overrides.cookies] name -> value
 * @param {string} [overrides.cookieHeader] raw Cookie header value placed in headers.cookie
 * @param {string} [overrides.host]
 * @param {string} [overrides.ip]
 */
export function createViewerRequestEvent(overrides = {}) {
  const {
    method = "GET",
    uri: rawUri = "/pricing",
    querystring,
    userAgent = READER_USER_AGENTS["Claude-User"],
    headers = {},
    cookies = {},
    cookieHeader,
    host = DEFAULT_HOST,
    ip = "198.51.100.10",
    requestId = "EXAMPLE" + Math.random().toString(36).slice(2, 12).toUpperCase(),
  } = overrides;

  const q = rawUri.indexOf("?");
  const uri = q === -1 ? rawUri : rawUri.slice(0, q);
  const parsedQuery = q === -1 ? {} : parseQuery(rawUri.slice(q + 1));

  const requestHeaders = { host: { value: host } };
  if (userAgent !== null && userAgent !== undefined) requestHeaders["user-agent"] = { value: userAgent };
  Object.assign(requestHeaders, toValueMap(headers, true));
  if (cookieHeader !== undefined) requestHeaders.cookie = { value: cookieHeader };

  return {
    version: "1.0",
    context: {
      distributionDomainName: "d111111abcdef8.cloudfront.net",
      distributionId: "EDFDVBD6EXAMPLE",
      eventType: "viewer-request",
      requestId,
    },
    viewer: { ip },
    request: {
      method,
      uri,
      querystring: { ...parsedQuery, ...toValueMap(querystring, false) },
      headers: requestHeaders,
      cookies: toValueMap(cookies, false),
    },
  };
}

// ---------------------------------------------------------------------------
// `cloudfront` module mock
// ---------------------------------------------------------------------------

/**
 * Mock of the `cloudfront` runtime module used by cloudfront-js-2.0
 * (`import cf from "cloudfront"`). Records origin decisions.
 *
 * @param {object} [options]
 * @param {string[]} [options.knownOriginIds] if given, selecting an unknown ID throws (as CloudFront does)
 */
export function createCloudFrontRuntime(options = {}) {
  const known = options.knownOriginIds ? new Set(options.knownOriginIds) : null;
  const state = {
    calls: [],
    selectedOriginId: null,
    updatedOrigin: null,
  };
  const cf = {
    selectRequestOriginById(originId) {
      state.calls.push({ fn: "selectRequestOriginById", args: [originId] });
      if (typeof originId !== "string" || originId.length === 0) throw new TypeError("originId must be a non-empty string");
      if (known && !known.has(originId)) throw new Error(`origin ${originId} is not defined in this distribution`);
      state.selectedOriginId = originId;
    },
    updateRequestOrigin(config) {
      state.calls.push({ fn: "updateRequestOrigin", args: [config] });
      if (!config || typeof config !== "object") throw new TypeError("updateRequestOrigin requires an object");
      state.updatedOrigin = structuredClone(config);
    },
  };
  return {
    cf,
    state,
    get calls() { return state.calls; },
    get selectedOriginId() { return state.selectedOriginId; },
    get updatedOrigin() { return state.updatedOrigin; },
    get switched() { return state.selectedOriginId !== null || state.updatedOrigin !== null; },
  };
}

// ---------------------------------------------------------------------------
// Header helpers and Lambda Function URL delivery
// ---------------------------------------------------------------------------

function hasOwn(obj, key) {
  return obj != null && Object.prototype.hasOwnProperty.call(obj, key);
}

function isEmptyMap(map) {
  if (map == null) return true;
  if (typeof map === "string") return map.length === 0;
  if (typeof map !== "object") return false;
  return Object.keys(map).length === 0;
}

function headerValue(headers, name) {
  if (!hasOwn(headers, name)) return "";
  const h = headers[name];
  if (h == null) return "";
  if (typeof h.value === "string") return h.value;
  if (h.value != null) return String(h.value);
  return "";
}

/**
 * Lambda Function URL `AuthType: AWS_IAM` delivery model.
 *
 * On the wire, CloudFront OAC sends `authorization: AWS4-HMAC-SHA256 ...`,
 * `x-amz-date`, `x-amz-content-sha256` and `host: <function-url-domain>`. The
 * Lambda service verifies the SigV4 signature before user code runs, rejects
 * unsigned requests with 403, removes `authorization` from the event headers
 * and describes the caller in `requestContext.authorizer.iam`. Values below
 * are synthetic. (Live confirmation of the exact event fields is a Wave 2
 * deployment check.)
 *
 * @param {object} wireRequest CloudFront-shaped origin request as sent by CloudFront
 * @param {{ authType?: "AWS_IAM"|"NONE", accountId?: string, expectedHost?: string }} [options]
 *   expectedHost: the Function URL domain; a different signed Host is rejected (403)
 * @returns {{ ok: true, invocation: object } | { ok: false, response: object }}
 */
export function deliverToLambdaFunctionUrl(wireRequest, { authType = "AWS_IAM", accountId = "111122223333", expectedHost } = {}) {
  const invocation = structuredClone(wireRequest);
  if (authType === "NONE") {
    invocation.requestContext = { authorizer: undefined };
    return { ok: true, invocation };
  }
  const auth = headerValue(wireRequest.headers, "authorization");
  if (!/^AWS4-HMAC-SHA256 Credential=/.test(auth) || !headerValue(wireRequest.headers, "x-amz-date")) {
    return { ok: false, response: createResponse({ status: 403, headers: { "content-type": "application/json" }, body: '{"Message":"Forbidden"}' }) };
  }
  if (expectedHost !== undefined && headerValue(wireRequest.headers, "host") !== expectedHost) {
    // The SigV4 signature covers Host; a forwarded viewer Host does not match the Function URL.
    return { ok: false, response: createResponse({ status: 403, headers: { "content-type": "application/json" }, body: '{"Message":"Forbidden"}' }) };
  }
  delete invocation.headers.authorization;
  invocation.requestContext = {
    authorizer: {
      iam: {
        accessKey: "ASIAEXAMPLE",
        accountId,
        callerId: "AROAEXAMPLE:cloudfront",
        cognitoIdentity: null,
        principalOrgId: null,
        userArn: `arn:aws:sts::${accountId}:assumed-role/cloudfront-oac/cloudfront`,
        userId: "AROAEXAMPLE:cloudfront",
      },
    },
  };
  return { ok: true, invocation };
}

// ---------------------------------------------------------------------------
// Origin handlers
// ---------------------------------------------------------------------------

/** Plain origin response object used by the simulator. */
export function createResponse({ status = 200, headers = {}, body = "" } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = String(v);
  return { status, headers: out, body };
}

/** Default (site) origin: public, shared-cacheable browser HTML. */
export function createSiteOriginHandler({ body = ORIGIN_HTML, headers = {} } = {}) {
  const calls = [];
  const handler = async originRequest => {
    calls.push(structuredClone(originRequest));
    return createResponse({
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=60",
        vary: "Accept-Encoding",
        etag: '"v1"',
        ...headers,
      },
      body,
    });
  };
  handler.calls = calls;
  return handler;
}

/**
 * Kestrel-shaped default origin, modelled inline from integration/site/origin.mjs
 * (status, Cache-Control, Set-Cookie, Location) so this suite stays green when
 * integration/ is absent. Unknown paths return 404.
 */
export function createKestrelSiteOriginHandler() {
  const publicHtml = tag => ({
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", etag: `"${tag}"`, vary: "Accept-Encoding" },
    body: `<!doctype html><html><body data-route="${tag}">origin</body></html>`,
  });
  const routes = {
    "/pricing": () => publicHtml("pricing-v3"),
    "/guides/migration": () => publicHtml("migration-v2"),
    "/app": () => publicHtml("app-shell"),
    "/pricing-estimator": () => publicHtml("estimator-v1"),
    "/old-pricing": () => ({ status: 301, headers: { location: "https://kestrel.example/pricing", "cache-control": "public, max-age=86400" }, body: "" }),
    "/account": () => ({
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", "set-cookie": "kestrel_session=rotated; Path=/; HttpOnly; Secure; SameSite=Lax", vary: "Cookie" },
      body: "<!doctype html><html><body>account</body></html>",
    }),
  };
  const calls = [];
  const handler = async originRequest => {
    calls.push(structuredClone(originRequest));
    const route = routes[originRequest.uri];
    return createResponse(route ? route() : { status: 404, headers: { "cache-control": "public, max-age=60" }, body: "Not found" });
  };
  handler.calls = calls;
  return handler;
}

/**
 * Build the request Lambda sends to the fixed approved origin. Only
 * APPROVED_ORIGIN_FETCH_HEADERS are copied; viewer credentials and OAC/SigV4
 * service headers are dropped; cookies are never sent; the loop guard is set.
 * `relayAll` is a deliberately broken negative control that copies every header.
 */
export function buildApprovedOriginFetch(originRequest, { relayAll = false } = {}) {
  const headers = {};
  const source = originRequest.headers || {};
  for (const name of Object.keys(source)) {
    if (name === "host") continue;
    if (relayAll || APPROVED_ORIGIN_FETCH_HEADERS.includes(name)) headers[name] = { ...source[name] };
  }
  headers[LOOP_HEADER] = { value: "1" };
  return { method: "GET", uri: originRequest.uri, querystring: {}, headers, cookies: {} };
}

/**
 * Lambda Function URL origin stand-in. The real Lambda contract lives in
 * lambda-url-v2.contract.md; this only reproduces its response headers and its
 * upstream fetch.
 *   cacheable: true  -> misconfigured Lambda (defense-in-depth tests)
 *   selfFetch: true | "distribution" -> fetch the approved origin back through
 *                                       the simulator (same-origin loop case)
 *   selfFetch: "direct" -> fetch the approved site origin directly
 *   relayAll: true   -> negative control: relay every received header upstream
 */
export function createLambdaOriginHandler({ body = READER_HTML, cacheable = false, selfFetch = false, relayAll = false } = {}) {
  const calls = [];
  const selfFetches = [];
  const upstreamRequests = [];
  const handler = async (originRequest, ctx) => {
    calls.push(structuredClone(originRequest));
    if (selfFetch && ctx && ctx.simulator) {
      const upstream = buildApprovedOriginFetch(originRequest, { relayAll });
      upstreamRequests.push(structuredClone(upstream));
      if (selfFetch === "direct") {
        const site = ctx.simulator.origins.site;
        const direct = structuredClone(upstream);
        direct.headers.host = { value: site.domainName };
        selfFetches.push({ cacheStatus: "Direct", servedBy: site.id, response: await site.handler(direct, ctx) });
      } else {
        const headers = {};
        for (const [k, v] of Object.entries(upstream.headers)) headers[k] = v.value;
        selfFetches.push(await ctx.simulator.request({ method: "GET", uri: upstream.uri, userAgent: null, headers }));
      }
    }
    return createResponse({
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": cacheable ? "public, max-age=60" : "private, no-store",
        vary: "Accept-Encoding, User-Agent",
      },
      body,
    });
  };
  handler.calls = calls;
  handler.selfFetches = selfFetches;
  handler.upstreamRequests = upstreamRequests;
  return handler;
}

// ---------------------------------------------------------------------------
// CloudFront cache simulator
// ---------------------------------------------------------------------------

function directiveSet(value) {
  const set = new Set();
  for (const part of String(value || "").split(",")) {
    const eq = part.indexOf("=");
    const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (name) set.add(name);
  }
  return set;
}

/** Shared-cache storability used by the simulator. */
export function isSharedCacheable(response) {
  if (!response || response.status !== 200) return false;
  const headers = response.headers || {};
  if (hasOwn(headers, "set-cookie")) return false;
  const d = directiveSet(headers["cache-control"]);
  return d.has("public") && !d.has("private") && !d.has("no-store");
}

export function canonicalQuery(querystring) {
  if (isEmptyMap(querystring)) return "";
  if (typeof querystring === "string") return querystring;
  return Object.keys(querystring)
    .sort()
    .map(name => {
      const q = querystring[name];
      const values = q && q.multiValue ? q.multiValue.map(v => v.value) : [q && q.value];
      return values.map(v => `${name}=${v ?? ""}`).join("&");
    })
    .join("&");
}

// ---------------------------------------------------------------------------
// CloudFront behavior policies (per-behavior, applied to EVERY origin)
// ---------------------------------------------------------------------------

export const MANAGED_CACHING_DISABLED_ID = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad";
export const MANAGED_CACHING_OPTIMIZED_ID = "658327ea-f89d-4fab-a63d-7e88639e58f6";
export const MANAGED_ALL_VIEWER_ID = "216adef6-5c7f-47e4-b989-5492eafa07d3";
export const MANAGED_ALL_VIEWER_EXCEPT_HOST_ID = "b689b0a8-53d0-40ab-baf2-68738e2966ac";

export const ALL_METHODS = Object.freeze(["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]);

/**
 * Wave 3 enrolled-path behavior: all methods, Managed-CachingDisabled,
 * Managed-AllViewerExceptHostHeader. Nothing is shared-cached; every viewer
 * header (except Host), cookie and query string reaches whichever origin the
 * viewer-request function selected.
 */
export const ENROLLED_DEFAULT_BEHAVIOR_POLICY = Object.freeze({
  allowedMethods: ALL_METHODS,
  cachingDisabled: true,
  cacheKeyHeaders: Object.freeze([]),
  cacheKeyQueryStrings: "none",
  cacheKeyCookies: "none",
  originRequestHeaders: "allViewerExceptHostHeader",
  originRequestCookies: "all",
  originRequestQueryStrings: "all",
});

/** Optional caching mode: shared cache partitioned by x-marque-variant. */
export const PARTITIONED_CACHE_BEHAVIOR_POLICY = Object.freeze({
  allowedMethods: ALL_METHODS,
  cachingDisabled: false,
  cacheKeyHeaders: Object.freeze([VARIANT_HEADER]),
  cacheKeyQueryStrings: "none",
  cacheKeyCookies: "none",
  originRequestHeaders: "allViewerExceptHostHeader",
  originRequestCookies: "all",
  originRequestQueryStrings: "all",
});

const ORIGIN_HEADER_MODES = ["allViewer", "allViewerExceptHostHeader", "whitelist"];

/** Validate and normalise a behavior policy; throws on unknown values. */
export function normalizeBehaviorPolicy(policy) {
  if (!policy || typeof policy !== "object") throw new TypeError("behaviorPolicy must be an object");
  const p = {
    allowedMethods: [...(policy.allowedMethods || ["GET", "HEAD"])],
    cachingDisabled: policy.cachingDisabled === true,
    cacheKeyHeaders: [...(policy.cacheKeyHeaders || [])].map(h => h.toLowerCase()),
    cacheKeyQueryStrings: policy.cacheKeyQueryStrings || "none",
    cacheKeyCookies: policy.cacheKeyCookies || "none",
    originRequestHeaders: policy.originRequestHeaders || "whitelist",
    originRequestWhitelistHeaders: [...(policy.originRequestWhitelistHeaders || [])].map(h => h.toLowerCase()),
    originRequestCookies: policy.originRequestCookies || "none",
    originRequestQueryStrings: policy.originRequestQueryStrings || "none",
  };
  for (const m of p.allowedMethods) if (!ALL_METHODS.includes(m)) throw new TypeError(`unknown method ${m}`);
  for (const k of ["cacheKeyQueryStrings", "cacheKeyCookies", "originRequestCookies", "originRequestQueryStrings"]) {
    if (p[k] !== "none" && p[k] !== "all") throw new TypeError(`${k} must be "none" or "all"`);
  }
  if (!ORIGIN_HEADER_MODES.includes(p.originRequestHeaders)) throw new TypeError(`originRequestHeaders must be one of ${ORIGIN_HEADER_MODES}`);
  if (p.cachingDisabled && (p.cacheKeyHeaders.length || p.cacheKeyQueryStrings !== "none" || p.cacheKeyCookies !== "none")) {
    throw new TypeError("a caching-disabled policy has no cache key");
  }
  return Object.freeze(p);
}

/**
 * Build a behavior policy from CloudFront policy IDs (AWS managed policies).
 * Custom (non-managed) policy IDs cannot be resolved here: pass an explicit
 * policy object instead.
 */
export function behaviorPolicyFromCloudFrontIds({ cachePolicyId, originRequestPolicyId, allowedMethods = ["GET", "HEAD"] } = {}) {
  const cache = {
    [MANAGED_CACHING_DISABLED_ID]: { cachingDisabled: true, cacheKeyHeaders: [], cacheKeyQueryStrings: "none", cacheKeyCookies: "none" },
    [MANAGED_CACHING_OPTIMIZED_ID]: { cachingDisabled: false, cacheKeyHeaders: [], cacheKeyQueryStrings: "none", cacheKeyCookies: "none" },
  }[cachePolicyId];
  if (!cache) throw new TypeError(`unknown or custom cache policy ${cachePolicyId}: pass an explicit behaviorPolicy`);
  let origin;
  if (originRequestPolicyId === undefined || originRequestPolicyId === null) {
    // No origin request policy: only what is in the cache key reaches the origin.
    origin = {
      originRequestHeaders: "whitelist", originRequestWhitelistHeaders: [],
      originRequestCookies: cache.cacheKeyCookies, originRequestQueryStrings: cache.cacheKeyQueryStrings,
    };
  } else {
    origin = {
      [MANAGED_ALL_VIEWER_ID]: { originRequestHeaders: "allViewer", originRequestCookies: "all", originRequestQueryStrings: "all" },
      [MANAGED_ALL_VIEWER_EXCEPT_HOST_ID]: { originRequestHeaders: "allViewerExceptHostHeader", originRequestCookies: "all", originRequestQueryStrings: "all" },
    }[originRequestPolicyId];
    if (!origin) throw new TypeError(`unknown or custom origin request policy ${originRequestPolicyId}: pass an explicit behaviorPolicy`);
  }
  return normalizeBehaviorPolicy({ allowedMethods, ...cache, ...origin });
}

function canonicalCookies(cookies) {
  if (isEmptyMap(cookies)) return "";
  return Object.keys(cookies).sort().map(n => `${n}=${cookies[n] && cookies[n].value}`).join(";");
}

/**
 * CloudFront cache key: URI + (query string if the policy includes it) +
 * (cookies if included) + the whitelisted headers, all taken from the request
 * AFTER the viewer-request function ran. The selected origin is deliberately
 * NOT part of it, exactly as in CloudFront. GET and HEAD share a key.
 *
 * @param {object} request
 * @param {string[]} cacheKeyHeaders
 * @param {{ queryStrings?: "none"|"all", cookies?: "none"|"all" }} [options]
 *   defaults keep the legacy behavior (query string in the key, no cookies).
 */
export function computeCacheKey(request, cacheKeyHeaders, { queryStrings = "all", cookies = "none" } = {}) {
  const parts = [request.uri, queryStrings === "all" ? canonicalQuery(request.querystring) : ""];
  if (cookies === "all") parts.push(canonicalCookies(request.cookies));
  for (const name of cacheKeyHeaders) {
    parts.push(`${name}=${headerValue(request.headers, name.toLowerCase())}`);
  }
  return JSON.stringify(parts);
}

/**
 * Faithful-in-order model of one CloudFront cache behavior with two origins.
 *
 *   0. a method outside `allowedMethods` gets 403 from CloudFront; no function,
 *      no origin;
 *   1. the viewer-request function runs BEFORE the cache lookup and may mutate
 *      headers and select an origin;
 *   2. caching disabled -> Bypass (never looked up or stored); otherwise the
 *      cache key comes from the post-function request per the cache policy
 *      (never from the selected origin);
 *   3. GET/HEAD with a stored object is a Hit, served without any origin;
 *   4. otherwise the behavior's origin request policy is applied to WHICHEVER
 *      origin was selected (headers / Host / cookies / query strings), OAC signs
 *      requests to the Lambda origin with SigV4 (overwriting Authorization, Host
 *      = Function URL domain unless the policy forwards the viewer Host), and
 *      the Lambda service verifies the signature and strips `authorization`
 *      (`deliverToLambdaFunctionUrl`); the response is stored only if caching
 *      is enabled and the response is shared-cacheable.
 *
 * Two modes:
 *   * `behaviorPolicy` (strict): every dimension comes from the policy and the
 *     same policy applies to both origins. Per-origin `forwardHeaders` is
 *     rejected, because CloudFront has no per-origin request policy.
 *   * legacy (no `behaviorPolicy`): caching on, `cacheKeyHeaders` + query string
 *     in the key, all methods, per-origin `forwardHeaders` honored. Kept for
 *     existing harnesses; `simulator.policyMode` reports which mode is active.
 *
 * `viewerRequestRouter` defaults to the compiled generated code. Pass a custom
 * router only for negative controls. TTLs never expire; a function error
 * returns 503 like CloudFront.
 */
export function createCloudFrontCacheSimulator({
  behaviorPolicy,
  cacheKeyHeaders = PARTITIONED_CACHE_KEY_HEADERS,
  defaultOrigin,
  lambdaOrigin,
  viewerRequestRouter,
  routerConfig,
} = {}) {
  if (!defaultOrigin || typeof defaultOrigin.handler !== "function") throw new TypeError("defaultOrigin.handler is required");
  if (!lambdaOrigin || typeof lambdaOrigin.handler !== "function") throw new TypeError("lambdaOrigin.handler is required");

  const strict = behaviorPolicy !== undefined;
  if (strict && (defaultOrigin.forwardHeaders !== undefined || lambdaOrigin.forwardHeaders !== undefined)) {
    throw new TypeError("forwardHeaders is per-origin; with behaviorPolicy use originRequestHeaders (CloudFront policies are per behavior)");
  }
  const policy = strict
    ? normalizeBehaviorPolicy(behaviorPolicy)
    : Object.freeze({
      allowedMethods: [...ALL_METHODS], cachingDisabled: false, cacheKeyHeaders: [...cacheKeyHeaders],
      cacheKeyQueryStrings: "all", cacheKeyCookies: "none", originRequestHeaders: "legacyPerOrigin",
      originRequestWhitelistHeaders: [], originRequestCookies: "all", originRequestQueryStrings: "all",
    });

  const site = { id: DEFAULT_SITE_ORIGIN_ID, domainName: DEFAULT_SITE_ORIGIN_DOMAIN, oac: false, ...defaultOrigin };
  const lambda = { id: DEFAULT_LAMBDA_ORIGIN_ID, domainName: DEFAULT_LAMBDA_ORIGIN_DOMAIN, oac: true, authType: "AWS_IAM", ...lambdaOrigin };
  const config = { lambdaOriginId: lambda.id, ...(routerConfig || {}) };
  // Default: the real generated cloudfront-js-2.0 code, executed in node:vm.
  const generatedCode = viewerRequestRouter ? null : generateCloudFrontViewerRequestCode(config);
  const router = viewerRequestRouter || compileCloudFrontViewerRequest(generatedCode);
  const cache = new Map();
  const log = [];

  function resolveOrigin(runtime) {
    if (runtime.selectedOriginId) {
      if (runtime.selectedOriginId === lambda.id) return lambda;
      if (runtime.selectedOriginId === site.id) return site;
    }
    if (runtime.updatedOrigin && runtime.updatedOrigin.domainName === lambda.domainName) return lambda;
    return site;
  }

  // Origin request policy, applied identically to whichever origin was selected.
  function buildOriginRequest(request, origin) {
    const originRequest = structuredClone(request);
    const headers = originRequest.headers || {};
    let forwardViewerHost = false;

    if (policy.originRequestHeaders === "legacyPerOrigin") {
      if (Array.isArray(origin.forwardHeaders)) {
        const kept = {};
        for (const name of origin.forwardHeaders) if (hasOwn(headers, name)) kept[name] = headers[name];
        originRequest.headers = kept;
        originRequest.cookies = {};
      }
      forwardViewerHost = true;
    } else if (policy.originRequestHeaders === "allViewer") {
      forwardViewerHost = true;
    } else if (policy.originRequestHeaders === "allViewerExceptHostHeader") {
      delete headers.host;
      headers.host = { value: origin.domainName };
    } else {
      const allow = new Set([...policy.cacheKeyHeaders, ...policy.originRequestWhitelistHeaders]);
      const kept = {};
      for (const name of Object.keys(headers)) if (allow.has(name) && name !== "host") kept[name] = headers[name];
      if (policy.originRequestCookies === "all" && hasOwn(headers, "cookie")) kept.cookie = headers.cookie;
      kept.host = { value: origin.domainName };
      originRequest.headers = kept;
    }

    if (policy.originRequestCookies === "none") {
      originRequest.cookies = {};
      delete originRequest.headers.cookie;
    }
    if (policy.originRequestQueryStrings === "none") originRequest.querystring = {};

    if (origin.oac) signWithOac(originRequest, origin, forwardViewerHost && policy.originRequestHeaders !== "legacyPerOrigin");
    return originRequest;
  }

  function signWithOac(originRequest, origin, keepViewerHost) {
    // OAC SigningBehavior "always": CloudFront signs and REPLACES Authorization.
    originRequest.headers.authorization = {
      value:
        "AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE/20261220/us-east-1/lambda/aws4_request, " +
        "SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=0000",
    };
    originRequest.headers["x-amz-date"] = { value: "20261220T000000Z" };
    originRequest.headers["x-amz-content-sha256"] = { value: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" };
    // With AllViewer the viewer Host is forwarded and signed; the Function URL
    // then rejects it (modelled in deliverToLambdaFunctionUrl via expectedHost).
    if (!keepViewerHost || !hasOwn(originRequest.headers, "host")) originRequest.headers.host = { value: origin.domainName };
  }

  const simulator = {
    cache,
    log,
    policy,
    policyMode: strict ? "behaviorPolicy" : "legacy",
    cacheKeyHeaders: [...policy.cacheKeyHeaders],
    origins: { site, lambda },
    generatedCode,

    async request(input = {}) {
      const event = input && input.version === "1.0" && input.request ? structuredClone(input) : createViewerRequestEvent(input);
      const viewerHeadersBefore = structuredClone(event.request.headers);

      // (0) AllowedMethods, enforced before the function and any origin.
      if (!policy.allowedMethods.includes(event.request.method)) {
        const entry = {
          cacheStatus: "MethodNotAllowed", servedBy: "cloudfront", viewerHeadersBefore,
          response: createResponse({ status: 403, headers: { "content-type": "text/html" }, body: "403 ERROR: method not allowed" }),
        };
        log.push(entry);
        return entry;
      }

      const runtime = createCloudFrontRuntime({ knownOriginIds: [site.id, lambda.id] });

      // (1) viewer-request function, BEFORE cache lookup.
      let routed;
      try {
        routed = router(event, runtime.cf, config);
      } catch (err) {
        const entry = { cacheStatus: "FunctionError", response: createResponse({ status: 503, body: "function error" }), error: err };
        log.push(entry);
        return entry;
      }
      if (routed && typeof routed.statusCode === "number") {
        const entry = { cacheStatus: "FunctionResponse", response: createResponse({ status: routed.statusCode, headers: {}, body: "" }) };
        log.push(entry);
        return entry;
      }
      const request = routed || event.request;
      const origin = resolveOrigin(runtime);

      // (2) cache key from the post-function request; origin is NOT an input.
      const cacheKey = policy.cachingDisabled
        ? null
        : computeCacheKey(request, policy.cacheKeyHeaders, { queryStrings: policy.cacheKeyQueryStrings, cookies: policy.cacheKeyCookies });
      const lookup = !policy.cachingDisabled && (request.method === "GET" || request.method === "HEAD");

      // (3) hit
      if (lookup && cache.has(cacheKey)) {
        const stored = cache.get(cacheKey);
        const entry = {
          cacheStatus: "Hit",
          cacheKey,
          selectedOriginId: origin.id,
          servedBy: "cache",
          storedFromOriginId: stored.originId,
          stored: false,
          variant: headerValue(request.headers, VARIANT_HEADER),
          viewerHeadersBefore,
          request,
          runtimeCalls: runtime.calls,
          response: structuredClone(stored.response),
        };
        log.push(entry);
        return entry;
      }

      // (4) miss / bypass -> origin
      const originRequest = buildOriginRequest(request, origin);
      let response;
      let lambdaInvocation;
      if (origin === lambda && origin.authType) {
        const delivered = deliverToLambdaFunctionUrl(originRequest, { authType: origin.authType, expectedHost: origin.domainName });
        if (delivered.ok) {
          lambdaInvocation = delivered.invocation;
          response = await origin.handler(lambdaInvocation, { simulator, origin });
        } else {
          response = delivered.response;
        }
      } else {
        response = await origin.handler(originRequest, { simulator, origin });
      }
      const stored = lookup && request.method === "GET" && isSharedCacheable(response);
      if (stored) cache.set(cacheKey, { originId: origin.id, response: structuredClone(response) });

      const entry = {
        cacheStatus: lookup ? "Miss" : "Bypass",
        cacheKey,
        selectedOriginId: origin.id,
        servedBy: origin.id,
        stored,
        variant: headerValue(request.headers, VARIANT_HEADER),
        viewerHeadersBefore,
        request,
        originRequest,
        lambdaInvocation,
        runtimeCalls: runtime.calls,
        response,
      };
      log.push(entry);
      return entry;
    },
  };
  return simulator;
}

/**
 * Convenience: a simulator wired to fresh site and Lambda handlers.
 * Default policy is ENROLLED_DEFAULT_BEHAVIOR_POLICY (CachingDisabled +
 * AllViewerExceptHostHeader + all methods). Passing only `cacheKeyHeaders`
 * selects PARTITIONED_CACHE_BEHAVIOR_POLICY with those key headers.
 *
 * @param {object} [options]
 * @param {object} [options.behaviorPolicy]
 * @param {string[]} [options.cacheKeyHeaders]
 * @param {boolean} [options.lambdaCacheable]
 * @param {boolean|"distribution"|"direct"} [options.lambdaSelfFetch]
 * @param {boolean} [options.lambdaRelayAll] negative control: Lambda relays every header upstream
 * @param {Function} [options.siteHandler]
 * @param {boolean} [options.lambdaOac] default true
 * @param {"AWS_IAM"|"NONE"} [options.lambdaAuthType] default "AWS_IAM"
 * @param {Function} [options.viewerRequestRouter]
 * @param {object} [options.routerConfig]
 */
export function createScenario(options = {}) {
  const siteHandler = options.siteHandler || createSiteOriginHandler();
  const lambdaHandler = createLambdaOriginHandler({ cacheable: options.lambdaCacheable, selfFetch: options.lambdaSelfFetch, relayAll: options.lambdaRelayAll });
  const behaviorPolicy = options.behaviorPolicy
    ?? (options.cacheKeyHeaders !== undefined
      ? { ...PARTITIONED_CACHE_BEHAVIOR_POLICY, cacheKeyHeaders: options.cacheKeyHeaders }
      : ENROLLED_DEFAULT_BEHAVIOR_POLICY);
  const simulator = createCloudFrontCacheSimulator({
    behaviorPolicy,
    defaultOrigin: { handler: siteHandler },
    lambdaOrigin: {
      handler: lambdaHandler,
      ...(options.lambdaOac !== undefined ? { oac: options.lambdaOac } : {}),
      ...(options.lambdaAuthType !== undefined ? { authType: options.lambdaAuthType } : {}),
    },
    viewerRequestRouter: options.viewerRequestRouter,
    routerConfig: options.routerConfig,
  });
  return { simulator, siteHandler, lambdaHandler };
}

/** A browser request on /pricing. */
export function browserRequest(overrides = {}) {
  return { userAgent: NON_READER_USER_AGENTS.Chrome, ...overrides };
}

/** An eligible reader request on /pricing. */
export function readerRequest(overrides = {}) {
  return { userAgent: READER_USER_AGENTS["Claude-User"], ...overrides };
}
