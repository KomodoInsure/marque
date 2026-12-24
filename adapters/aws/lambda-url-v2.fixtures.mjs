// Marque AWS adapter: Lambda Function URL payload format 2.0 test fixtures.
// See lambda-url-v2.contract.md. Fixtures and validators only: there is no handler
// stand-in and no core stand-in here. Behavior comes from ./handler.mjs and the real core.
// Contract constants are imported from ./handler.mjs, not duplicated.

import assert from "node:assert/strict";
import {
  LOOP_HEADER, LOOP_HEADER_VALUE, VIEWER_CREDENTIALS_SIGNAL_HEADER, ORIGIN_FETCH_USER_AGENT,
  ORIGIN_REQUEST_HEADER_ALLOWLIST, ORIGIN_REQUEST_FIXED_HEADERS, UNSAFE_REQUEST_HEADERS,
  VARIANT_HEADER, READER_VARIANT, CONDITIONAL_REQUEST_HEADERS,
} from "./handler.mjs";

/** Framework/RSC request headers, as literals (core's UNSAFE_REQUEST_HEADERS must contain them). */
export const FRAMEWORK_REQUEST_HEADERS = Object.freeze([
  "rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch",
  "next-action", "x-nextjs-data", "x-middleware-subrequest",
]);

// ---------------------------------------------------------------------------
// Test data
// ---------------------------------------------------------------------------

export const DEFAULT_PUBLIC_PATHS = Object.freeze(["/pricing", "/guides/migration"]);
export const DEFAULT_ORIGIN_BASE_URL = "https://origin.aster.example";
export const LAMBDA_URL_DOMAIN = "x7k2pq4mzn3vb5rt6yw8ha9cde.lambda-url.us-east-1.on.aws";

// Reader detection itself is core's (isReader); these are just sample inputs.
export const READER_USER_AGENTS = Object.freeze([
  "Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)",
  "Claude-User",
  "perplexity-user/1.0",
]);
export const READER_USER_AGENT = READER_USER_AGENTS[0];
export const NON_READER_USER_AGENTS = Object.freeze([
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
  "OAI-SearchBot", "GPTBot", "ClaudeBot", "PerplexityBot",
  "NotChatGPT-User", "Claude-UserPreview", "",
]);

export const SAMPLE_FACTS = `<main><h1>Pricing</h1><table><tr><th>Starter</th><td>$19 per seat</td></tr></table>
<p>Only the Team plan supports custom fields.</p><a href="/guides/migration">Check compatibility</a></main>`;
export const SAMPLE_SCHEMA = '<script type="application/ld+json">{"@type":"Product","name":"Aster"}</script>';
export const SAMPLE_HTML = `<!doctype html><html><head><title>Pricing</title>${SAMPLE_SCHEMA}
<link rel="canonical" href="https://aster.example/pricing"><link rel="stylesheet" href="/style.css">
<link rel="preload" href="/app.js" as="script"><style>h1 { color: navy }</style></head>
<body><!-- layout -->${SAMPLE_FACTS}<script src="/app.js"></script><script type="application/json">{"state":123}</script></body></html>`;
export const KEPT_FRAGMENTS = Object.freeze([SAMPLE_FACTS, SAMPLE_SCHEMA, 'rel="canonical"', "<title>Pricing</title>"]);
export const CUT_FRAGMENTS = Object.freeze(["<style", "/style.css", "/app.js", "<!--", "application/json"]);

/** Expected absent from every optimized response (test expectation, not handler policy). */
export const EXPECTED_STRIPPED_ON_REWRITE = Object.freeze([
  "content-length", "content-encoding", "etag", "last-modified", "accept-ranges",
  "content-md5", "digest", "content-digest", "repr-digest", "expires", "age", "pragma",
  "cdn-cache-control", "cloudflare-cdn-cache-control", "vercel-cdn-cache-control",
  "surrogate-control", "edge-control", "set-cookie",
]);

export const SIGV4_TRANSPORT_HEADERS = Object.freeze([
  "authorization", "x-amz-date", "x-amz-security-token", "x-amz-content-sha256",
]);

/** Viewer credential inputs used by the tests. */
export const VIEWER_CREDENTIAL_HEADERS = Object.freeze([
  "authorization", "proxy-authorization", "cookie", "poppy-session", VIEWER_CREDENTIALS_SIGNAL_HEADER,
]);

/** Must never appear on the outbound origin fetch (the allowlist is the rule; this is the check). */
export const NEVER_FORWARDED_REQUEST_HEADERS = Object.freeze([...new Set([
  ...VIEWER_CREDENTIAL_HEADERS, ...SIGV4_TRANSPORT_HEADERS, ...UNSAFE_REQUEST_HEADERS,
  ...FRAMEWORK_REQUEST_HEADERS, VARIANT_HEADER, "x-amz-cf-id", "host", "x-forwarded-host", "x-forwarded-for", "x-forwarded-proto",
  "forwarded", "via", "range", "if-range", "cache-control",
])]);

// ---------------------------------------------------------------------------
// Event fixtures (payload format 2.0)
// ---------------------------------------------------------------------------

export const SAMPLE_OAC_IAM_IDENTITY = Object.freeze({
  // Illustrative values only; the contract depends on presence, not on these exact strings.
  accessKey: "ASIAEXAMPLEOACKEY0001",
  accountId: "123456789012",
  callerId: "AROAEXAMPLEOAC0000001:cloudfront-oac",
  cognitoIdentity: null,
  principalOrgId: null,
  userArn: "arn:aws:sts::123456789012:assumed-role/cloudfront-oac/cloudfront-oac",
  userId: "AROAEXAMPLEOAC0000001:cloudfront-oac",
});

export const SAMPLE_SIGV4_HEADERS = Object.freeze({
  authorization:
    "AWS4-HMAC-SHA256 Credential=ASIAEXAMPLEOACKEY0001/20261220/us-east-1/lambda/aws4_request, " +
    "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, " +
    "Signature=0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
  "x-amz-date": "20261220T120000Z",
  "x-amz-security-token": "IQoJb3JpZ2luX2VjEXAMPLESESSIONTOKEN",
  "x-amz-content-sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
});

function lowerKeys(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined) out[k.toLowerCase()] = String(v);
  return out;
}

function parseQuery(raw) {
  if (!raw) return undefined;
  const out = {};
  for (const [k, v] of new URLSearchParams(raw)) out[k] = k in out ? `${out[k]},${v}` : v;
  return out;
}

/**
 * Build a Lambda Function URL payload format 2.0 event.
 * Option names are camelCase; `headers` keys are lowercased like Lambda does.
 */
export function createLambdaUrlV2Event({
  method = "GET",
  rawPath = "/pricing",
  rawQueryString = "",
  userAgent = READER_USER_AGENT,
  headers = {},
  cookies,
  domainName = LAMBDA_URL_DOMAIN,
  authorizer = null,
  body,
  isBase64Encoded = false,
  sourceIp = "203.0.113.10",
} = {}) {
  const h = lowerKeys({
    accept: "text/html,application/xhtml+xml",
    "accept-language": "en-US,en;q=0.9",
    host: domainName,
    "x-forwarded-proto": "https",
    "x-forwarded-for": sourceIp,
    ...(userAgent === undefined ? {} : { "user-agent": userAgent }),
    ...headers,
  });
  const event = {
    version: "2.0",
    routeKey: "$default",
    rawPath,
    rawQueryString,
    headers: h,
    requestContext: {
      accountId: "anonymous",
      apiId: domainName.split(".")[0],
      authorizer,
      domainName,
      domainPrefix: domainName.split(".")[0],
      http: {
        method,
        path: rawPath,
        protocol: "HTTP/1.1",
        sourceIp,
        userAgent: h["user-agent"] ?? "",
      },
      requestId: "c6af9ac6-7b61-11e6-9a41-93e8deadbeef",
      routeKey: "$default",
      stage: "$default",
      time: "20/Dec/2026:12:00:00 +0000",
      timeEpoch: 1797768000000,
    },
    isBase64Encoded,
  };
  if (cookies !== undefined) event.cookies = cookies;
  const qs = parseQuery(rawQueryString);
  if (qs) event.queryStringParameters = qs;
  if (body !== undefined) event.body = body;
  return event;
}

/**
 * CloudFront OAC -> AuthType AWS_IAM Function URL, as Lambda actually delivers it:
 * requestContext.authorizer.iam is populated and Lambda has REMOVED `authorization`.
 * The remaining x-amz-* transport headers and CloudFront headers are still present.
 * `includeSigV4Header: true` models a local proxy/harness that passes `authorization` through.
 */
export function createOacSignedEvent({
  headers = {}, iam = SAMPLE_OAC_IAM_IDENTITY, includeSigV4Header = false, variant = READER_VARIANT, ...rest
} = {}) {
  const { authorization, ...transport } = SAMPLE_SIGV4_HEADERS;
  return createLambdaUrlV2Event({
    ...rest,
    authorizer: { iam: { ...iam } },
    headers: {
      ...transport,
      ...(includeSigV4Header ? { authorization } : {}),
      // Layer 1 always stamps a variant; `variant: null` models a request that bypassed it.
      ...(variant === null ? {} : { [VARIANT_HEADER]: variant }),
      via: "2.0 0123456789abcdef0123456789abcdef.cloudfront.net (CloudFront)",
      "x-amz-cf-id": "EXAMPLEcfIdAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==",
      ...headers,
    },
  });
}

/** Direct request to the Function URL (AuthType NONE shape): no authorizer. */
export function createDirectViewerEvent(options = {}) {
  return createLambdaUrlV2Event({ ...options, authorizer: null });
}

// ---------------------------------------------------------------------------
// Origin response fixtures (Web Response)
// ---------------------------------------------------------------------------

const PUBLIC_HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "public, max-age=60",
  vary: "Accept-Encoding",
  "x-robots-tag": "noarchive",
  etag: '"v1"',
  "last-modified": "Sat, 19 Dec 2026 12:00:00 GMT",
  "content-length": String(Buffer.byteLength(SAMPLE_HTML)),
  "accept-ranges": "bytes",
  "cdn-cache-control": "public, max-age=600",
  "surrogate-control": "max-age=600",
};

export const ORIGIN_RESPONSE_PRESETS = Object.freeze({
  "cdn-headers-html": { headers: {
    "vercel-cdn-cache-control": "max-age=3600", "cloudflare-cdn-cache-control": "max-age=3600",
    "edge-control": "cache-maxage=3600", expires: "Sun, 20 Dec 2026 13:00:00 GMT", age: "12", pragma: "cache",
    "content-md5": "Q2hlY2sgSW50ZWdyaXR5IQ==", digest: "sha-256=X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=",
  } },
  "public-html": {},
  "private-html": { headers: { "cache-control": "private, max-age=60" } },
  "no-store-html": { headers: { "cache-control": "public, no-store" } },
  "no-transform-html": { headers: { "cache-control": "public, no-transform" } },
  "no-cache-control": { headers: { "cache-control": null } },
  "empty-cache-control": { headers: { "cache-control": "" } },
  "signature-html": { headers: { signature: 'sig1=:ZXhhbXBsZQ==:' } },
  "signature-input-html": { headers: { "signature-input": 'sig1=("@method" "@path");created=1797768000;keyid="k1"' } },
  "vercel-cdn-private-html": { headers: { "vercel-cdn-cache-control": "private" } },
  "edge-control-no-store-html": { headers: { "edge-control": "no-store" } },
  "cdn-no-transform-html": { headers: { "cdn-cache-control": "no-transform" } },
  "set-cookie-html": { setCookies: ["session=abc; Path=/; HttpOnly; Secure", "theme=dark; Path=/"] },
  json: { headers: { "content-type": "application/json" }, body: '{"plan":"starter"}' },
  redirect: { status: 302, headers: { location: "https://login.aster.example/sso?next=/pricing", "cache-control": null }, body: "" },
  forbidden: { status: 403, headers: { "cache-control": "private, no-store" }, body: "Forbidden" },
  "not-found": { status: 404, body: "<!doctype html><title>Not found</title>" },
  "server-error": { status: 500, headers: { "cache-control": "no-store" }, body: "Internal error" },
});

/**
 * Create an origin `Response`. `preset` picks from ORIGIN_RESPONSE_PRESETS; `headers`
 * override (null deletes); `setCookies` appends one Set-Cookie header per entry.
 */
export function createOriginResponse({ preset = "public-html", status, headers = {}, setCookies, body } = {}) {
  const p = ORIGIN_RESPONSE_PRESETS[preset];
  if (!p) throw new Error(`unknown origin preset: ${preset}`);
  const merged = { ...PUBLIC_HTML_HEADERS, ...(p.headers || {}), ...lowerKeys(Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k, v === null ? "\u0000DELETE" : v]),
  )) };
  const h = new Headers();
  const finalBody = body ?? p.body ?? SAMPLE_HTML;
  for (const [k, v] of Object.entries(merged)) {
    if (v === null || v === "\u0000DELETE") continue;
    h.set(k, k === "content-length" ? String(Buffer.byteLength(finalBody)) : v);
  }
  for (const c of setCookies ?? p.setCookies ?? []) h.append("set-cookie", c);
  return new Response(finalBody, { status: status ?? p.status ?? 200, headers: h });
}

/**
 * Recording fetch double. `responder` is a preset name, a Response factory
 * `({ url, init, signal }) => Response | Error | Promise<...>`, or an Error to throw.
 */
export function createRecordingFetch(responder = "public-html") {
  const calls = [];
  async function fetch(input, init = {}) {
    const isReq = typeof Request !== "undefined" && input instanceof Request;
    const url = isReq ? input.url : String(input);
    const headers = new Headers(isReq ? input.headers : undefined);
    for (const [k, v] of new Headers(init.headers)) headers.set(k, v);
    calls.push({
      url,
      method: (init.method ?? (isReq ? input.method : "GET")).toUpperCase(),
      redirect: init.redirect ?? (isReq ? input.redirect : undefined),
      headers: Object.fromEntries(headers),
      signal: init.signal ?? (isReq ? input.signal : undefined),
      hasBody: init.body != null,
    });
    const result = typeof responder === "string" ? createOriginResponse({ preset: responder })
      : typeof responder === "function" ? await responder({ url, init, signal: init.signal })
      : responder;
    if (result instanceof Error) throw result;
    return result;
  }
  fetch.calls = calls;
  return fetch;
}

// ---------------------------------------------------------------------------
// Kestrel sample site (offline mirror of integration/site/origin.mjs headers)
// ---------------------------------------------------------------------------

export const KESTREL_ORIGIN_URL = "https://kestrel.example";
export const KESTREL_ENROLLED_PATHS = Object.freeze(["/pricing", "/guides/migration"]);
export const KESTREL_SESSION_COOKIE = "kestrel_session=rotated; Path=/; HttpOnly; Secure; SameSite=Lax";
const KESTREL_LAST_MODIFIED = "Tue, 01 Dec 2026 09:00:00 GMT";

/**
 * Every Kestrel route and why it is or is not enrolled. `responseGatePasses` records whether
 * Layer 2's response gates alone would refuse it: /app and /pricing-estimator are public,
 * cacheable HTML, so ONLY the exact path list keeps them out.
 */
export const KESTREL_ROUTES = Object.freeze({
  "/pricing": { enrolled: true, status: 200, kind: "public", tag: "pricing-v3", responseGatePasses: true },
  "/guides/migration": { enrolled: true, status: 200, kind: "public", tag: "migration-v2", responseGatePasses: true },
  "/pricing-estimator": { enrolled: false, status: 200, kind: "public", tag: "estimator-v1", responseGatePasses: true,
    excludedBecause: "prices hidden behind interactive estimator" },
  "/app": { enrolled: false, status: 200, kind: "public", tag: "app-shell", responseGatePasses: true,
    excludedBecause: "JavaScript application shell" },
  "/account": { enrolled: false, status: 200, kind: "private", responseGatePasses: false,
    excludedBecause: "private, no-store and rotates kestrel_session via Set-Cookie" },
  "/old-pricing": { enrolled: false, status: 301, kind: "redirect", responseGatePasses: false,
    excludedBecause: "301 redirect to https://kestrel.example/pricing" },
});
export const KESTREL_EXCLUDED_PATHS = Object.freeze(
  Object.keys(KESTREL_ROUTES).filter((p) => !KESTREL_ROUTES[p].enrolled));

/** Headers Kestrel's origin sends for `path` (content-length omitted: it depends on the body). */
export function kestrelOriginHeaders(path) {
  const route = KESTREL_ROUTES[path];
  if (!route) throw new Error(`unknown Kestrel route: ${path}`);
  if (route.kind === "public") {
    return {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "public, max-age=300",
      "cdn-cache-control": "max-age=3600",
      "vercel-cdn-cache-control": "max-age=3600",
      "surrogate-control": "max-age=3600",
      etag: `"${route.tag}"`,
      "last-modified": KESTREL_LAST_MODIFIED,
      "accept-ranges": "bytes",
      vary: "Accept-Encoding",
    };
  }
  if (route.kind === "redirect") {
    return { location: `${KESTREL_ORIGIN_URL}/pricing`, "cache-control": "public, max-age=86400" };
  }
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "private, no-store",
    "set-cookie": KESTREL_SESSION_COOKIE,
    vary: "Cookie",
  };
}

/** Offline Kestrel-shaped origin Response (body defaults to SAMPLE_HTML). */
export function createKestrelOriginResponse(path, { method = "GET", body } = {}) {
  const route = KESTREL_ROUTES[path];
  const headers = new Headers(kestrelOriginHeaders(path));
  const text = route.kind === "redirect" ? null
    : body ?? (route.kind === "private" ? "<!doctype html><title>Your account</title>" : SAMPLE_HTML);
  if (text !== null) headers.set("content-length", String(Buffer.byteLength(text)));
  return new Response(method === "HEAD" ? null : text, { status: route.status, headers });
}

/** Fetch double answering like Kestrel's origin for any `${KESTREL_ORIGIN_URL}<path>`. */
export function createKestrelRecordingFetch() {
  return createRecordingFetch(({ url, init }) => {
    const { pathname } = new URL(url);
    return KESTREL_ROUTES[pathname]
      ? createKestrelOriginResponse(pathname, { method: init.method })
      : new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  });
}

/**
 * Wrap a Request -> Response origin (e.g. integration/site/origin.mjs `fetchOrigin`) as a
 * recording fetch. `fetch.received` holds the exact Request headers the origin saw.
 */
export function createOriginHandlerFetch(fetchOrigin) {
  const received = [];
  const fetch = createRecordingFetch(async ({ url, init }) => {
    const request = new Request(url, { method: init.method, headers: init.headers, redirect: init.redirect, signal: init.signal });
    received.push({ url: request.url, method: request.method, headers: Object.fromEntries(request.headers) });
    return fetchOrigin(request);
  });
  fetch.received = received;
  return fetch;
}

// ---------------------------------------------------------------------------
// Validators (reuse against any subject: repo handler or packaged zip)
// ---------------------------------------------------------------------------

/** Throws (node:assert) unless `res` is a valid Function URL payload 2.0 response. */
export function assertValidLambdaUrlV2Response(res) {
  assert.ok(res && typeof res === "object" && !Array.isArray(res), "response must be an object");
  assert.ok(Number.isInteger(res.statusCode) && res.statusCode >= 100 && res.statusCode <= 599, "statusCode must be an HTTP status integer");
  assert.ok(res.headers && typeof res.headers === "object" && !Array.isArray(res.headers), "headers must be an object");
  for (const [k, v] of Object.entries(res.headers)) {
    assert.equal(k, k.toLowerCase(), `header key must be lowercase: ${k}`);
    assert.match(k, /^[!#$%&'*+.^_`|~0-9a-z-]+$/, `header key must be a token: ${k}`);
    assert.equal(typeof v, "string", `header ${k} must be a string`);
    assert.ok(!/[\r\n\0]/.test(v), `header ${k} must not contain CR/LF/NUL`);
  }
  assert.ok(!("set-cookie" in res.headers), "Set-Cookie must be in top-level cookies, not headers");
  if (res.cookies !== undefined) {
    assert.ok(Array.isArray(res.cookies), "cookies must be an array");
    for (const c of res.cookies) assert.equal(typeof c, "string", "each cookie must be a string");
  }
  assert.equal(typeof res.body, "string", "body must be a string");
  assert.equal(typeof res.isBase64Encoded, "boolean", "isBase64Encoded must be a boolean");
  const allowed = new Set(["statusCode", "headers", "cookies", "body", "isBase64Encoded"]);
  for (const k of Object.keys(res)) assert.ok(allowed.has(k), `unexpected response field: ${k}`);
  return res;
}

/**
 * Throws unless a recorded outbound fetch respects the fixed-origin and allowlist rules.
 * `allowConditional` is for pass-through requests only: an optimized one never sends validators.
 */
export function assertCleanOriginFetch(call, { expectedUrl, allowConditional = false } = {}) {
  if (expectedUrl !== undefined) assert.equal(call.url, expectedUrl, "origin fetch URL must be fixed origin + rawPath");
  assert.equal(call.redirect, "manual", "origin fetch must use redirect: manual");
  assert.ok(["GET", "HEAD"].includes(call.method), "origin fetch must be GET or HEAD");
  assert.equal(call.hasBody, false, "origin fetch must not carry a body");
  assert.equal(call.headers[LOOP_HEADER], LOOP_HEADER_VALUE, "origin fetch must carry the loop guard");
  assert.equal(call.headers["user-agent"], ORIGIN_FETCH_USER_AGENT, "origin fetch must use the fixed user-agent");
  const allowed = new Set([
    ...ORIGIN_REQUEST_HEADER_ALLOWLIST, ...Object.keys(ORIGIN_REQUEST_FIXED_HEADERS), ...(allowConditional ? CONDITIONAL_REQUEST_HEADERS : []),
  ]);
  for (const k of Object.keys(call.headers)) assert.ok(allowed.has(k), `origin fetch forwarded a non-allowlisted header: ${k}`);
  for (const k of NEVER_FORWARDED_REQUEST_HEADERS) assert.ok(!(k in call.headers), `origin fetch forwarded ${k}`);
  return call;
}

/** True if any outbound header name starts with x-amz-. */
export function hasAmzHeader(headers) {
  return Object.keys(headers).some((h) => h.startsWith("x-amz-"));
}
