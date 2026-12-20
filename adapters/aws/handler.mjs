// Marque AWS Layer 2: regional Lambda Function URL (payload format 2.0) handler.
// Runtime: nodejs22.x / nodejs24.x, ESM, async, no callbacks, no dependencies.
// Contract: lambda-url-v2.contract.md. Tests: lambda-url-v2.contract.test.mjs.
//
// Lambda handler string: handler.handler (zip root) — see "Packaging" in the contract.

// ---------------------------------------------------------------------------
// Core resolution: "#marque/core" (package.json "imports" -> ./core/, present in the
// packaged zip) or, in the repository checkout, ../../core/. Both specifiers are resolved
// together so index and policy always come from the same core copy.
// ---------------------------------------------------------------------------

const RESOLUTION_ERRORS = new Set([
  "ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_IMPORT_NOT_DEFINED", "ERR_INVALID_PACKAGE_TARGET",
]);

async function loadCore() {
  try {
    return await Promise.all([import("#marque/core"), import("#marque/core/policy")]);
  } catch (packaged) {
    if (!RESOLUTION_ERRORS.has(packaged?.code)) throw packaged;
    try {
      return await Promise.all([import("../../core/index.mjs"), import("../../core/policy.mjs")]);
    } catch (checkout) {
      throw new Error(`Marque core not found via #marque/core (${packaged.code}) or ../../core (${checkout?.code ?? checkout})`);
    }
  }
}

const [coreModule, policyModule] = await loadCore();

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

/** The real core, as the default `deps.core`. */
export const defaultCore = Object.freeze({ isReader, shouldOptimize, optimize, optimizeHtml: coreModule.optimizeHtml });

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

/** The ONLY viewer headers copied onto the outbound origin fetch. */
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

/** Config-time validation. Throws TypeError on any unsafe configuration. */
export function validateLambdaUrlConfig({
  originBaseUrl,
  paths,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  requireServiceAuth = true,
  functionUrlDomain,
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
  if (typeof requireServiceAuth !== "boolean") throw new TypeError("requireServiceAuth must be a boolean");
  return Object.freeze({
    origin: base.origin,
    originHostname: base.hostname.toLowerCase(),
    pathPrefix: base.pathname.replace(/\/+$/, ""),
    paths: Object.freeze([...paths]),
    pathSet: new Set(paths),
    timeoutMs,
    maxResponseBytes,
    requireServiceAuth,
  });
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
  };
  const timeoutMs = parseIntegerEnv("MARQUE_ORIGIN_TIMEOUT_MS", env.MARQUE_ORIGIN_TIMEOUT_MS);
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  const maxResponseBytes = parseIntegerEnv("MARQUE_MAX_RESPONSE_BYTES", env.MARQUE_MAX_RESPONSE_BYTES);
  if (maxResponseBytes !== undefined) config.maxResponseBytes = maxResponseBytes;
  if (env.MARQUE_FUNCTION_URL_DOMAIN) config.functionUrlDomain = env.MARQUE_FUNCTION_URL_DOMAIN;
  return config;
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
 * Response-side gates: core's responseEligibility (no duplicated policy), plus a refusal of
 * malformed quoting in Cache-Control or any CDN override header, which core's parser would
 * otherwise read past (e.g. `public, ext="x, private` looks public to directives()).
 */
export function isOptimizableOriginResponse(response, maxBytes = DEFAULT_MAX_BYTES) {
  if (responseEligibility(response, maxBytes) === null) return false;
  return !["cache-control", ...CDN_CACHE_HEADERS].some((n) => hasMalformedQuotes(response.headers.get(n)));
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

function buildCoreRequest(event, headers, cfg, auth, method) {
  const h = new Headers();
  for (const [k, v] of Object.entries(headers)) {
    if (auth.serviceAuth && (k === "authorization" || k.startsWith("x-amz-"))) continue;
    if (k === "host" || k === "content-length") continue;
    if (HOP_BY_HOP_HEADERS.includes(k) && k !== "proxy-authorization") continue;
    try { h.append(k, v); } catch { /* invalid value: adapter gates already saw it */ }
  }
  if (Array.isArray(event.cookies) && event.cookies.length) {
    h.set("cookie", [h.get("cookie"), ...event.cookies].filter(Boolean).join("; "));
  }
  // Viewer-facing path (no origin prefix) so core's exact-path match sees rawPath.
  return new Request(cfg.origin + event.rawPath + querySuffix(event.rawQueryString), { method, headers: h });
}

function buildOriginHeaders(headers) {
  const out = new Headers();
  for (const name of ORIGIN_REQUEST_HEADER_ALLOWLIST) {
    if (headers[name] !== undefined) try { out.set(name, headers[name]); } catch { /* drop */ }
  }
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
 * privatePartition: behind CloudFront OAC (or a request stamped x-marque-variant: reader) the
 * response lands in the `reader` cache partition, so even an unoptimized fallback must be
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

function upstreamFailure(error, signal, method) {
  if (error instanceof ResponseTooLargeError) return failSafe("response-too-large", method);
  const timedOut = signal.aborted || error?.name === "TimeoutError" || error?.name === "AbortError" ||
    error?.cause?.name === "TimeoutError";
  return failSafe(timedOut ? "upstream-timeout" : "upstream-error", method);
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

async function handle(event, cfg, core, fetchImpl) {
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

  // 5. Eligibility: adapter gates first (credentials, bypass headers), then real core.
  const coreRequest = buildCoreRequest(event, headers, cfg, auth, method);
  // Responses that can land in CloudFront's `reader` partition are never shared-cacheable.
  const privatePartition = cfg.requireServiceAuth || headers[VARIANT_HEADER] === READER_VARIANT;
  let eligible = false;
  try {
    eligible = method === "GET" && !event.rawQueryString && auth.credentialReasons.length === 0 &&
      !NON_CREDENTIAL_BYPASS_HEADERS.some((n) => n in headers) &&
      !hasUnsafeRequestCacheControl(headers["cache-control"]) &&
      // Behind OAC, Layer 1's viewer-request router must have vetted the request (its origin
      // request policy strips cookies, range and framework headers before Lambda sees them).
      (headers[VARIANT_HEADER] === undefined ? !cfg.requireServiceAuth : headers[VARIANT_HEADER] === READER_VARIANT) &&
      (typeof core.isReader !== "function" || core.isReader(headers["user-agent"] ?? "") === true) &&
      core.shouldOptimize(coreRequest, cfg.paths) === true;
  } catch { eligible = false; }

  // 6. Fixed-origin fetch. The ref'd timer bounds fetch, core and body reads.
  const originUrl = new URL(cfg.origin + cfg.pathPrefix + event.rawPath + querySuffix(event.rawQueryString));
  if (originUrl.origin !== cfg.origin) return failSafe("origin-misconfigured", method);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("origin fetch timed out", "TimeoutError")), cfg.timeoutMs);
  const { signal } = controller;
  try {
    let origin;
    try {
      origin = await raceAbort(Promise.resolve(fetchImpl(originUrl.href, {
        method,
        headers: buildOriginHeaders(headers),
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
        return failSafe("response-too-large", method);
      }

      // 7. Optimize, or pass the untouched origin response through. A tighter
      // maxResponseBytes also bounds core's own gate and its internal clone read.
      const optimizeMaxBytes = Math.min(DEFAULT_MAX_BYTES, cfg.maxResponseBytes);
      if (eligible && isOptimizableOriginResponse(origin, optimizeMaxBytes)) {
        const original = origin.clone();
        let result = null;
        try {
          result = await raceAbort(Promise.resolve(core.optimize(coreRequest, origin, cfg.paths, { maxBytes: optimizeMaxBytes })), signal);
        } catch (error) {
          if (signal.aborted) throw error;
          result = null; // core failure: fall back to the original
        }
        if (isRewrittenResponse(result)) {
          cancelQuietly(original);
          return await toLambdaResponse(result, method, cfg, signal, { rewritten: true, privatePartition });
        }
        if (result && result !== origin) cancelQuietly(result);
        cancelQuietly(origin);
        return await toLambdaResponse(original, method, cfg, signal, { rewritten: false, privatePartition });
      }
      return await toLambdaResponse(origin, method, cfg, signal, { rewritten: false, privatePartition });
    } catch (error) {
      cancelQuietly(origin);
      return upstreamFailure(error, signal, method);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Production factory. Validates configuration once.
 * deps: { originBaseUrl, paths, timeoutMs?, maxResponseBytes?, requireServiceAuth?,
 *         functionUrlDomain?, core? (default: real core), fetch? (default: globalThis.fetch) }
 * @returns {(event: object) => Promise<object>}
 */
export function createHandler(deps = {}) {
  const cfg = validateLambdaUrlConfig(deps);
  const core = deps.core ?? defaultCore;
  for (const fn of ["shouldOptimize", "optimize"]) {
    if (typeof core[fn] !== "function") throw new TypeError(`core.${fn} must be a function`);
  }
  const fetchImpl = deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
  return async function marqueLambdaUrlHandler(event) {
    return handle(event, cfg, core, fetchImpl);
  };
}

const ENV_KEYS = [
  "MARQUE_ORIGIN_BASE_URL", "MARQUE_PUBLIC_PATHS", "MARQUE_ORIGIN_TIMEOUT_MS",
  "MARQUE_MAX_RESPONSE_BYTES", "MARQUE_REQUIRE_SERVICE_AUTH", "MARQUE_FUNCTION_URL_DOMAIN",
];
let cached = { key: null, handler: null, error: null };

/**
 * Lambda entrypoint (`handler.handler`). Configuration is read from process.env on first
 * use (and again only if those variables change), so importing this module never throws.
 * Invalid configuration yields a clean 500 `config-invalid` and one log line.
 */
export async function handler(event) {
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
  return cached.handler(event);
}
