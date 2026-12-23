// Marque Vercel pilot verifier: one exact enrolled path plus one control path, checked before
// Marque is on, while it is on, and after rollback. Node 22+ built-ins and Marque modules only.
//
//   node adapters/vercel/verify-pilot.mjs          offline rehearsal, no network
//   node adapters/vercel/verify-pilot.mjs --help   operator guide: live phases, allowed hosts,
//                                                  protected previews, byte counts and events
//
// Live pages are compared with the build input, never with another live response, so a poisoned
// page cannot pass as its own baseline. Reports and errors never hold hosts, URLs, query strings,
// bodies, cookies, credentials or Location values. Nothing about any deployment, account or
// credential is written here: the caller supplies it, in memory.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { brotliDecompressSync, gunzipSync, gzipSync, inflateRawSync, inflateSync } from "node:zlib";

import { EVENT_REASONS_BY_RESULT, EVENT_SCHEMA, isSafeRoutePath } from "../../analytics/schema.mjs";
import { extractSafeHeaders } from "../../cli/headers.mjs";
import { aggregateStream } from "../../cli/report.mjs";
import { DEFAULT_MAX_BYTES, optimize } from "../../core/index.mjs";
import { CDN_CACHE_HEADERS, parseDirectives, parseHtmlContentType } from "../../core/policy.mjs";
import { READER_FAMILIES } from "../../core/reader.mjs";
import { createSharedCache } from "../../integration/test-helpers/shared-cache.mjs";
import { createHandleRequest } from "./index.mjs";
import { findStaticSource } from "./prebuilt.mjs";
import { assertExactPath } from "./rewrites.mjs";

export const DEFAULT_PATH = "/coverage/";
export const DEFAULT_CONTROL_PATH = "/glossary/aggregate-limit/";
export const PHASES = Object.freeze(["before", "on", "rollback"]);
export const QA_TAG = "Marque-QA-Pilot/1";
export const QA_USER_AGENTS = Object.freeze({
  browser: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 ${QA_TAG}`,
  searchCrawler: `Mozilla/5.0 (compatible; OAI-SearchBot/1.0; ${QA_TAG})`,
  trainingCrawler: `Mozilla/5.0 (compatible; GPTBot/1.2; ${QA_TAG})`,
  readers: Object.freeze(Object.fromEntries(READER_FAMILIES.map((family) => [family, `${family}/1.0 (${QA_TAG}; synthetic)`]))),
});

const QUERY = "?marque_qa=1";
const SYNTHETIC_COOKIE = "marque_qa=1"; // made up, and still never reported
const EVENT_ENVIRONMENT = "test";
const HTML_TYPE = "text/html; charset=utf-8";
const MAX_BODY_BYTES = 2 * DEFAULT_MAX_BYTES;
const MAX_CODINGS = 4;
// Shared-cache lifetimes and origin validators a compact response must not carry.
const STALE_HEADERS = [...CDN_CACHE_HEADERS, "etag", "last-modified", "expires", "pragma"];
const CACHE_STATUS_HEADERS = ["x-vercel-cache", "cf-cache-status", "x-nextjs-cache", "x-cache"];
const SERVED_FROM_CACHE = /(?:^|[^a-z])(?:refresh)?(?:hit|stale|revalidated|prerender|updating)(?![a-z])/i;

/** Bad arguments or inputs. Messages are fixed text and never echo a value. */
export class PilotError extends Error {}

/** One probe's failure, as a fixed code. */
class ProbeError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const percent = (before, after) => (before ? Math.round(((before - after) / before) * 1000) / 10 : 0);
const round1 = (ms) => Math.round(ms * 10) / 10;

// ---------------------------------------------------------------- input validation

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DEFAULT_HOST = new RegExp(`^(?:${LABEL}\\.)+vercel\\.app$`);
// The last label starts with a letter, which rules out every spelling of an IPv4 address.
const EXACT_HOST = new RegExp(`^(?:${LABEL}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`);

/** A private copy of the extra exact hosts the caller opted in to. */
function assertAllowedHosts(hosts) {
  const valid = (host) => typeof host === "string" && host.length <= 253 && EXACT_HOST.test(host) && !host.endsWith(".localhost");
  if (!Array.isArray(hosts) || !hosts.every(valid))
    throw new PilotError("--allow-host must be one exact lowercase DNS hostname (no scheme, port, path, wildcard, trailing dot, IP address or localhost)");
  return [...hosts];
}

/** The normalized origin, or a PilotError that never echoes the input. */
function allowedOrigin(value, { allowedHosts = [], allowLoopback = false } = {}, label = "--base-url") {
  const raw = value instanceof URL ? value.href : value;
  let url;
  try {
    if (typeof raw !== "string") throw new TypeError();
    url = new URL(raw);
  } catch {
    throw new PilotError(`${label} is not a valid URL`);
  }
  if (url.username || url.password) throw new PilotError(`${label} must not contain credentials`);
  if (url.pathname !== "/" || /[?#]/.test(raw)) throw new PilotError(`${label} must be an origin only (no path, query or fragment)`);
  const loopback = allowLoopback === true && url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (!loopback) {
    if (url.protocol !== "https:") throw new PilotError(`${label} must use https:`);
    if (url.port !== "") throw new PilotError(`${label} must not name a port`);
    if (url.hostname.length > 253 || !(DEFAULT_HOST.test(url.hostname) || allowedHosts.includes(url.hostname)))
      throw new PilotError(`${label} host is not allowed: use *.vercel.app, or name the exact host with --allow-host`);
  }
  // Backstop for spellings the URL parser repairs, such as backslashes or a missing "//".
  if (raw.toLowerCase().replace(/\/$/, "") !== url.origin) throw new PilotError(`${label} must be written as a plain origin`);
  return url.origin;
}

function assertPath(value, flag) {
  try {
    assertExactPath(value);
    if (isSafeRoutePath(value)) return;
  } catch {
    // assertExactPath names the value, so its message is dropped.
  }
  throw new PilotError(`${flag} must be one exact absolute path (no query, wildcard, escape or dot segment)`);
}

/** Shared by the CLI and runPilotVerify(), so direct callers get the same guard. */
function validate(options) {
  const {
    baseUrl, phase, transport, path = DEFAULT_PATH, controlPath = DEFAULT_CONTROL_PATH, rounds = 2,
    requireCacheHit = false, allowLoopback = false, timeoutMs = 10_000, maxBytes = MAX_BODY_BYTES,
  } = options;
  const allowedHosts = assertAllowedHosts(options.allowedHosts ?? []);
  assertPath(path, "--path");
  assertPath(controlPath, "--control-path");
  if (path === controlPath) throw new PilotError("--path and --control-path must differ");
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 5) throw new PilotError("--rounds must be a whole number from 1 to 5");
  for (const [name, value] of [["timeoutMs", timeoutMs], ["maxBytes", maxBytes]])
    if (!Number.isSafeInteger(value) || value < 1) throw new PilotError(`${name} must be a positive whole number`);
  if (transport !== undefined && typeof transport !== "function") throw new PilotError("transport must be a function");
  if (typeof requireCacheHit !== "boolean") throw new PilotError("--require-cache-hit must be a boolean flag");
  const common = { path, controlPath, rounds, requireCacheHit, timeoutMs, maxBytes };
  if (baseUrl === undefined) {
    if (phase !== undefined || requireCacheHit || transport !== undefined || allowedHosts.length > 0)
      throw new PilotError("--phase, --require-cache-hit, --allow-host and an injected transport need --base-url");
    return { ...common, origin: null };
  }
  const origin = allowedOrigin(baseUrl, { allowedHosts, allowLoopback });
  if (!PHASES.includes(phase)) throw new PilotError(`--phase is required with --base-url: one of ${PHASES.join(", ")}`);
  if (requireCacheHit && phase !== "on") throw new PilotError("--require-cache-hit is only valid with --phase on");
  return { ...common, origin, phase, transport: transport ?? createNodeTransport({ exactOrigin: origin, allowedHosts, allowLoopback }) };
}

// ---------------------------------------------------------------- build inputs

function readRegularFile(file, label) {
  let bytes = null;
  try {
    const stat = statSync(file);
    if (stat.isFile() && stat.size <= MAX_BODY_BYTES) bytes = readFileSync(file);
  } catch {
    // The error names the path, so it is dropped.
  }
  if (!bytes?.length) throw new PilotError(`${label} is not a readable, non-empty regular file of at most ${MAX_BODY_BYTES} bytes`);
  return bytes;
}

/**
 * The page the prebuilt.mjs build would enroll, by its own lookup: "/a/" is a/index.html, and "/a" is
 * a/index.html or, without one, a.html. A symlink on the way is refused, never skipped for the next name.
 */
function readStaticPage(dir, path) {
  const label = "the --static-dir page for an enrolled or control path";
  let file = null;
  try {
    file = findStaticSource(dir, path);
  } catch {
    // The error names the path, so it is dropped.
  }
  if (!file) throw new PilotError(`${label} is missing, or is not a plain file inside --static-dir (symlinks are refused)`);
  return readRegularFile(file, label);
}

/** In-memory HTML wins, then an explicit file, then the static directory. Null when none was given. */
function loadInput(html, file, staticDir, path, flag) {
  if (html !== undefined) {
    if (!(html instanceof Uint8Array || typeof html === "string") || html.length === 0)
      throw new PilotError("in-memory HTML must be a non-empty string or Uint8Array");
    return Buffer.from(html);
  }
  if (file !== undefined) return readRegularFile(file, flag);
  return staticDir === undefined ? null : readStaticPage(staticDir, path);
}

/** What core makes of these exact bytes for a reader: { decision, bytes }, where bytes is null when unchanged. */
async function runCore(html, path) {
  let decision = null;
  const response = new Response(html, { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=300" } });
  const request = new Request(`https://build.invalid${path}`, { headers: { "user-agent": QA_USER_AGENTS.readers[READER_FAMILIES[0]] } });
  const result = await optimize(request, response, [path], { onDecision: (d) => { decision = d; } });
  return { decision, bytes: result === response ? null : Buffer.from(await result.arrayBuffer()) };
}

/**
 * Expected bytes and hashes, from the build input alone. The compact page is the
 * output of the real core.optimize(), so any live difference is a real difference.
 */
export async function deriveExpectations({ originalHtml, controlHtml, path = DEFAULT_PATH, controlPath = DEFAULT_CONTROL_PATH }) {
  const { decision, bytes: compact } = await runCore(originalHtml, path);
  if (!compact || decision?.outcome !== "optimized" || compact.length >= originalHtml.length)
    throw new PilotError(`core.optimize() does not shrink the enrolled build input (core reason: ${decision?.reason ?? "unknown"})`);
  return {
    original: { pathname: path, bytes: originalHtml.length, sha256: sha256(originalHtml) },
    compact: {
      pathname: path, bytes: compact.length, sha256: sha256(compact),
      savedBytes: originalHtml.length - compact.length, savedPercent: percent(originalHtml.length, compact.length),
    },
    // wouldOptimize: false means an untouched control page proves little about enrollment.
    control: {
      pathname: controlPath, bytes: controlHtml.length, sha256: sha256(controlHtml),
      wouldOptimize: (await runCore(controlHtml, controlPath)).bytes !== null,
    },
  };
}

// ---------------------------------------------------------------- probe plan

const COMPACT_REASONS = EVENT_REASONS_BY_RESULT.compact; // rewritten per request, or built ahead of time

/**
 * Every request of one phase, in network order. Browsers bracket each reader on the
 * enrolled path, and the crawlers run after every reader probe, so they also catch
 * a shared copy that any of them poisoned.
 */
export function planProbes({ phase, path = DEFAULT_PATH, controlPath = DEFAULT_CONTROL_PATH, rounds = 2, expected }) {
  const on = phase === "on";
  const probes = [];
  const add = (id, kind, reader, { userAgent = QA_USER_AGENTS.browser, method = "GET", pathname = path, headers = {}, hasQuery = false, variant = "original", event = null } = {}) =>
    probes.push({
      seq: probes.length + 1, id, kind, method, pathname, hasQuery, readerFamily: reader, expectedVariant: variant,
      userAgent: reader ? QA_USER_AGENTS.readers[reader] : userAgent, headers,
      expectedEvent: on && event ? { schema: EVENT_SCHEMA, page: path, reader, ...event } : null,
    });
  // Routing may send a bypassed request to the static page before any Marque code runs, or a
  // handler may see it and stand aside. Only the second kind can record an event.
  const bypass = (reason) => ({
    certainty: "possible", visibility: "routing-or-handler", result: "original", possibleReasons: [reason], htmlBytesBefore: null, htmlBytesAfter: null,
  });

  let browsers = 0;
  const browser = () => add(`browser-${++browsers}`, "browser", null);
  browser();
  for (let round = 1; round <= rounds; round++) {
    for (const family of READER_FAMILIES) {
      add(`reader-${family.toLowerCase()}-${round}`, "reader", family, {
        variant: on ? "compact" : "original",
        event: {
          certainty: "required", visibility: "handler", result: "compact", possibleReasons: COMPACT_REASONS,
          htmlBytesBefore: expected.original.bytes, htmlBytesAfter: expected.compact.bytes,
        },
      });
      browser();
    }
  }
  const [reader] = READER_FAMILIES;
  add("cookie", "cookie", reader, { headers: { cookie: SYNTHETIC_COOKIE }, event: bypass("unsafe_request_header") });
  // One header on each side of the 16-item cap in rewrites.mjs; other routing may treat both alike.
  add("unsafe-header-routed", "unsafe-header-routed", reader, { headers: { "x-preview": "1" }, event: bypass("unsafe_request_header") });
  // RFC 9110 13.1.5: If-Range without Range is ignored, so a static origin still answers 200.
  add("unsafe-header-handler", "unsafe-header-handler", reader, { headers: { "if-range": '"marque-qa"' }, event: bypass("unsafe_request_header") });
  add("query", "query", reader, { hasQuery: true, event: bypass("query_string") });
  add("no-transform", "no-transform", reader, { headers: { "cache-control": "no-transform" }, event: bypass("request_no_transform") });
  add("head-browser", "head", null, { method: "HEAD", variant: "head" });
  add("head-reader", "head", reader, { method: "HEAD", variant: "head" });
  add("crawler-search", "crawler", null, { userAgent: QA_USER_AGENTS.searchCrawler });
  add("crawler-training", "crawler", null, { userAgent: QA_USER_AGENTS.trainingCrawler });
  add("control-browser-1", "control", null, { pathname: controlPath });
  add("control-reader", "control", reader, { pathname: controlPath });
  add("control-browser-2", "control", null, { pathname: controlPath });
  return probes;
}

// ---------------------------------------------------------------- transports
//
// A transport is async ({ url, method, headers, signal, maxBytes }) => result, where result is
// { status, headers, timing?: { ttfbMs, totalMs } } plus exactly one of:
//   rawBody      body bytes as they arrived, still content-encoded, so wire bytes are known
//   decodedBody  body bytes already decoded by the client, so compressed wire bytes are not
// Whatever a transport adds to the request (such as preview access) stays inside it.

/**
 * node:http(s): never follows redirects, one fresh connection per probe, bounded reads, raw wire
 * bytes. Every request is checked before a socket opens. With exactOrigin, only that origin is
 * reachable, so a project-local wrapper that adds preview access cannot send it anywhere else.
 * @param {{ exactOrigin?: string, allowedHosts?: string[], allowLoopback?: boolean }} [options]
 */
export function createNodeTransport({ exactOrigin, allowedHosts = [], allowLoopback = false } = {}) {
  const hosts = { allowedHosts: assertAllowedHosts(allowedHosts), allowLoopback };
  const pinned = exactOrigin === undefined ? null : allowedOrigin(exactOrigin, hosts, "exactOrigin");
  return async ({ url, method, headers, signal, maxBytes }) => {
    const target = URL.canParse(url) ? new URL(url) : null;
    // URL credentials would become an Authorization header.
    if (!target || target.username || target.password) throw new PilotError("the request URL is invalid or contains credentials");
    if (pinned === null) allowedOrigin(target.origin, hosts, "the request URL");
    else if (target.origin !== pinned) throw new PilotError("the request URL is not on the exact origin of this transport");
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const started = performance.now();
    const response = await new Promise((resolve, reject) => {
      const request = send(target, { method, headers: { ...(headers instanceof Headers ? Object.fromEntries(headers) : headers) }, signal, agent: false }, resolve);
      request.on("error", reject);
      request.end();
    });
    const ttfbMs = performance.now() - started;
    const chunks = [];
    let total = 0;
    for await (const chunk of response) {
      total += chunk.length;
      if (total > maxBytes) throw new ProbeError("wire_body_too_large");
      chunks.push(chunk);
    }
    const received = new Headers();
    for (let i = 0; i < response.rawHeaders.length; i += 2) received.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
    return { status: response.statusCode, headers: received, rawBody: Buffer.concat(chunks), timing: { ttfbMs, totalMs: performance.now() - started } };
  };
}

/** Wraps a fetch function. fetch() decodes bodies itself, so compressed wire bytes are reported as unmeasured. */
export function createFetchTransport(fetchFn = globalThis.fetch) {
  return async ({ url, method, headers, signal, maxBytes }) => {
    const started = performance.now();
    const response = await fetchFn(url, { method, headers, redirect: "manual", credentials: "omit", signal });
    const ttfbMs = performance.now() - started;
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body ?? []) {
      total += chunk.length;
      if (total > maxBytes) throw new ProbeError("decoded_body_too_large");
      chunks.push(chunk);
    }
    return { status: response.status, headers: response.headers, decodedBody: Buffer.concat(chunks), timing: { ttfbMs, totalMs: performance.now() - started } };
  };
}

const DECODERS = new Map([
  ["gzip", gunzipSync],
  ["x-gzip", gunzipSync],
  ["br", brotliDecompressSync],
  // "deflate" is zlib-wrapped by the RFC, but some servers send the raw stream.
  ["deflate", (bytes, options) => ((bytes[0] & 0x0f) === 8 ? inflateSync : inflateRawSync)(bytes, options)],
]);

const codingsOf = (headers) => (headers.get("content-encoding") ?? "").toLowerCase().split(",").map((c) => c.trim()).filter((c) => c && c !== "identity");

/** Undo Content-Encoding, last applied coding first, never inflating past maxBytes. */
function decodeBody(raw, codings, maxBytes) {
  if (raw.length === 0) return raw;
  if (codings.length > MAX_CODINGS || !codings.every((c) => DECODERS.has(c))) throw new ProbeError("unsupported_content_encoding");
  return codings.reduceRight((bytes, coding) => {
    try {
      return DECODERS.get(coding)(bytes, { maxOutputLength: maxBytes });
    } catch (error) {
      throw new ProbeError(error?.code === "ERR_BUFFER_TOO_LARGE" ? "decoded_body_too_large" : "content_decoding_failed");
    }
  }, raw);
}

// ---------------------------------------------------------------- one probe

const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** A fixed code. Error messages can hold URLs and tokens, so they are never read. */
function errorCode(error) {
  if (error instanceof ProbeError) return error.code;
  if (error instanceof PilotError) return "request_refused";
  return [error?.code, error?.cause?.code].find((code) => NETWORK_CODES.has(code)) ?? "transport_error";
}

async function withTimeout(run, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ProbeError("timeout"));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** "auth" for a login or SSO redirect, "other" for any other redirect. The target itself is never kept. */
function redirectKind(status, location, url) {
  if (status < 300 || status > 399 || status === 304) return null;
  if (!location) return "other";
  try {
    const target = new URL(location, url);
    if (/(?:^|\.)vercel\.com$/.test(target.hostname) || /(?:^|[/_-])(?:sso|login|signin|sign-in|auth|oauth)(?:[/_-]|$)/i.test(target.pathname)) return "auth";
  } catch {
    // An invalid Location is just "other".
  }
  return "other";
}

const listTokens = (value) => [...new Set((value ?? "").toLowerCase().split(",").map((t) => t.trim()).filter(Boolean))].sort();

/** Cache-Control with its values, independent of order, case and spacing. */
function cacheControlKey(value) {
  if (parseDirectives(value).malformed) return `malformed ${value}`;
  const found = (value ?? "").matchAll(/([^\s,=]+)\s*(?:=\s*("(?:\\.|[^"\\])*"|[^\s,]+))?/g);
  return [...new Set([...found].map(([, name, v]) => (v === undefined ? name.toLowerCase() : `${name.toLowerCase()}=${v.replace(/^"(.*)"$/s, "$1")}`)))].sort().join(", ");
}

/**
 * Send one probe. `pub` is the reportable record; raw headers stay outside it.
 * @returns {Promise<{ probe: object, pub: object, headers: Headers }>}
 */
async function observe(probe, expectedSha256, { origin, transport, timeoutMs, maxBytes }) {
  const url = new URL(probe.pathname, origin);
  if (url.origin !== origin || url.pathname !== probe.pathname) throw new PilotError("a probe path must stay on --base-url");
  if (probe.hasQuery) url.search = QUERY;
  const { userAgent, headers: extra, expectedEvent, ...described } = probe;
  const size = { wireBytes: null, wireBytesSource: "unmeasured", decodedBytes: null, declaredContentLength: null, contentEncoding: null };
  const pub = {
    ...described, startedAtUtc: new Date().toISOString(), status: null, error: null, redirect: null, headers: {}, staleHeadersPresent: [],
    timing: { ttfbMs: null, totalMs: null }, size, decodedSha256: null, expectedSha256, sha256Match: null, expectedEvent,
  };
  let headers = new Headers();
  const started = performance.now();
  try {
    const result = await withTimeout((signal) => transport({
      url: url.href, method: probe.method, signal, maxBytes,
      headers: { "user-agent": userAgent, accept: "text/html", "accept-encoding": "gzip, br, deflate", ...extra },
    }), timeoutMs);
    const body = result?.rawBody ?? result?.decodedBody;
    if (!Number.isInteger(result?.status) || !(body instanceof Uint8Array) || (result.rawBody && result.decodedBody)) throw new ProbeError("invalid_transport_result");
    try {
      headers = new Headers(result.headers);
    } catch {
      throw new ProbeError("invalid_transport_result");
    }
    const ms = (value) => (Number.isFinite(value) ? round1(value) : null);
    pub.timing = { ttfbMs: ms(result.timing?.ttfbMs), totalMs: ms(result.timing?.totalMs ?? performance.now() - started) };
    pub.status = result.status;
    pub.redirect = redirectKind(result.status, headers.get("location"), url);
    pub.headers = extractSafeHeaders(headers);
    pub.staleHeadersPresent = STALE_HEADERS.filter((name) => headers.has(name));
    size.contentEncoding = pub.headers["content-encoding"] ?? null;
    size.declaredContentLength = /^\d+$/.test(pub.headers["content-length"] ?? "") ? Number(pub.headers["content-length"]) : null;

    const codings = codingsOf(headers);
    if (result.rawBody) {
      Object.assign(size, { wireBytes: body.length, wireBytesSource: "raw-stream" });
    } else if (codings.length === 0 && (probe.method === "HEAD" || (size.declaredContentLength ?? body.length) === body.length)) {
      // A length that disagrees means the client decoded the body and dropped Content-Encoding.
      Object.assign(size, { wireBytes: body.length, wireBytesSource: "identity-uncompressed" });
    }
    if (body.length > maxBytes) throw new ProbeError(result.rawBody ? "wire_body_too_large" : "decoded_body_too_large");
    const decoded = result.rawBody ? decodeBody(body, codings, maxBytes) : body;
    size.decodedBytes = decoded.length;
    if (probe.method !== "HEAD") {
      pub.decodedSha256 = sha256(decoded);
      pub.sha256Match = pub.decodedSha256 === expectedSha256;
    }
  } catch (error) {
    pub.error = errorCode(error);
  }
  return { probe, pub, headers };
}

// ---------------------------------------------------------------- checks

function recorder() {
  const checks = [];
  /** A probe that errored fails its checks, even one that only looks for a header's absence. */
  const check = (id, observations, ok, evidence) => {
    const seen = [observations].flat();
    const errors = seen.map((o) => o.pub.error).filter(Boolean);
    const passed = Boolean(ok) && errors.length === 0;
    checks.push({ id, probes: seen.map((o) => o.pub.id), ok: passed, ...(passed ? {} : { evidence: { ...evidence, ...(errors.length ? { errors } : {}) } }) });
  };
  return { checks, check };
}

const summarize = (checks) => {
  const failed = checks.filter((c) => !c.ok).length;
  return { passed: checks.length - failed, failed, total: checks.length };
};

const isHtml200 = ({ pub, headers }) => pub.status === 200 && parseHtmlContentType(headers.get("content-type")) !== null;
const forbidsSharedCache = ({ headers }) => {
  const cc = parseDirectives(headers.get("cache-control"));
  return cc.malformed || cc.names.has("private") || cc.names.has("no-store");
};
const cachePolicy = ({ headers }) => ({ cacheControl: cacheControlKey(headers.get("cache-control")), vary: listTokens(headers.get("vary")).join(", ") });
const safePolicy = ({ pub }) => ({ cacheControl: pub.headers["cache-control"] ?? null, vary: pub.headers.vary ?? null });
const samePolicy = (observations) => observations.every((o) => isDeepStrictEqual(cachePolicy(o), cachePolicy(observations[0])));
const statusEvidence = ({ pub }) => ({ status: pub.status, contentType: pub.headers["content-type"] ?? null, redirect: pub.redirect });

function checkBody(check, o, id, expectedBytes) {
  check(id, o, o.pub.sha256Match === true, {
    decodedBytes: o.pub.size.decodedBytes, expectedBytes, decodedSha256: o.pub.decodedSha256, expectedSha256: o.pub.expectedSha256,
  });
}

function checkCompact(check, o, expected) {
  const { pub, headers } = o;
  check("compact-status-html", o, isHtml200(o), statusEvidence(o));
  checkBody(check, o, "compact-sha256", expected.compact.bytes);
  check("compact-smaller-than-original", o, pub.size.decodedBytes !== null && pub.size.decodedBytes < expected.original.bytes,
    { decodedBytes: pub.size.decodedBytes, originalBytes: expected.original.bytes });
  const cc = parseDirectives(headers.get("cache-control"));
  check("compact-private-no-store", o,
    !cc.malformed && cc.names.has("private") && cc.names.has("no-store") && !cc.names.has("public") && !cc.names.has("s-maxage"), safePolicy(o));
  check("compact-vary-user-agent", o, listTokens(headers.get("vary")).includes("user-agent"), safePolicy(o));
  const cached = CACHE_STATUS_HEADERS.filter((name) => SERVED_FROM_CACHE.test(headers.get(name) ?? ""));
  if (!/^\s*0*\s*$/.test(headers.get("age") ?? "")) cached.push("age");
  check("compact-not-from-shared-cache", o, cached.length === 0, { cachedAccordingTo: Object.fromEntries(cached.map((name) => [name, pub.headers[name] ?? "other"])) });
  check("compact-no-stale-headers", o, pub.staleHeadersPresent.length === 0, { staleHeadersPresent: pub.staleHeadersPresent });
}

function checkOriginal(check, o, expectedBytes) {
  check("original-status-html", o, isHtml200(o), statusEvidence(o));
  checkBody(check, o, "original-sha256", expectedBytes);
  check("original-not-private", o, !forbidsSharedCache(o), safePolicy(o));
}

function checkPhase(check, observations, { phase, expected, requireCacheHit }) {
  const of = (kind, wanted = () => true) => observations.filter((o) => o.pub.kind === kind && wanted(o));
  for (const o of observations) {
    if (o.pub.expectedVariant === "compact") checkCompact(check, o, expected);
    else if (o.pub.expectedVariant === "original") checkOriginal(check, o, (o.pub.kind === "control" ? expected.control : expected.original).bytes);
    else {
      check("head-status-html", o, isHtml200(o), statusEvidence(o));
      check("head-empty-body", o, o.pub.size.decodedBytes === 0 && (o.pub.size.wireBytes ?? 0) === 0, { decodedBytes: o.pub.size.decodedBytes, wireBytes: o.pub.size.wireBytes });
      check("head-not-private", o, !forbidsSharedCache(o), safePolicy(o));
    }
  }

  const browsers = of("browser");
  const stable = (id, list) => check(id, list, samePolicy(list), { distinct: [...new Set(list.map((o) => JSON.stringify(safePolicy(o))))].map((s) => JSON.parse(s)) });
  stable("browser-cache-policy-stable", browsers);
  stable("control-cache-policy-stable", of("control"));
  if (phase !== "on") for (const reader of of("reader")) stable("reader-cache-policy-matches-browser", [browsers[0], reader]);
  stable("head-cache-policy-matches-browser", of("head"));

  // Only a repeat browser request that is the verified original can prove a warm shared copy.
  const repeats = browsers.slice(1);
  const status = (o) => o.pub.headers["x-vercel-cache"] ?? null;
  const hit = repeats.some((o) => status(o) === "HIT" && isHtml200(o) && o.pub.sha256Match === true);
  const cacheProof = hit ? "observed-hit" : repeats.some((o) => status(o) !== null) ? "observed-no-hit" : "unobserved";
  if (requireCacheHit) check("browser-repeat-cache-hit", repeats, hit, { cacheProof, xVercelCache: repeats.map(status) });
  return cacheProof;
}

// Reader requests that must get the original page. A handler answers them by fetching the page itself.
const READER_ORIGINAL_PROBES = new Set(["cookie", "unsafe-header-routed", "unsafe-header-handler", "query", "no-transform", "head-reader"]);
const PROTECTION_GUIDANCE = {
  "all-probes":
    "Every probe was refused, so nothing here describes Marque. Use a deployment without Deployment Protection, or call runPilotVerify() with a transport that adds your own preview access in memory. " +
    "Do not use x-vercel-protection-bypass, Cookie or Authorization for that: Marque serves the original page to any reader request that carries one, in routing or in a handler.",
  "handler-self-fetch":
    "Only reader requests that must get the original page were refused. Deployment Protection does that when a handler fetches the page from its own deployment, and loadPage does not cover these requests. " +
    "Pre-filesystem routing should pass them on to the static page with no inner fetch, so check its conditions, or repeat the run on an unprotected deployment.",
  "some-probes":
    "Only some probes were refused, which Deployment Protection alone does not explain. Look for a firewall or bot rule that blocks the refused User-Agents.",
};

/** Whether 401, 403 or a login redirect stood in the way, how widely, and what to do about it. */
function describeProtection(observations, phase) {
  const refused = observations.filter(({ pub }) => pub.status === 401 || pub.status === 403 || pub.redirect === "auth");
  if (refused.length === 0) return { protectedPreviewDetected: false };
  const scope = refused.length === observations.length ? "all-probes"
    : phase === "on" && refused.every((o) => READER_ORIGINAL_PROBES.has(o.pub.id)) ? "handler-self-fetch" : "some-probes";
  return { protectedPreviewDetected: true, protectedPreviewScope: scope, protectedPreviewGuidance: PROTECTION_GUIDANCE[scope] };
}

/** What the run should have added to marque.response.v1 events, with analytics off and with it on. */
function reconcile({ probes, phase, rounds, path, expected, startedAtUtc, finishedAtUtc }) {
  const events = probes.filter((p) => p.expectedEvent).map((p) => ({ probe: p.id, ...p.expectedEvent }));
  const originals = events.filter((e) => e.certainty === "possible");
  const { original, compact } = expected;
  const perFamily = phase === "on" ? rounds : 0;
  return {
    schema: EVENT_SCHEMA, qaTag: QA_TAG, startedAtUtc, finishedAtUtc, page: path,
    expectedEnvironment: EVENT_ENVIRONMENT,
    expectedProductionEvents: 0,
    productionReportExclusion:
      'Pilot events must carry environment "test". marque report counts environment "production" by default, so it then counts 0 requests from this run and adds its events to input.excludedByEnvironment. ' +
      "Set the environment explicitly: when it is unset, events are recorded as production.",
    whenAnalyticsDisabled: { expectedTotalEvents: 0, expectedCompactEvents: 0, expectedOriginalEvents: 0, expectedErrorEvents: 0 },
    whenAnalyticsEnabled: {
      environment: EVENT_ENVIRONMENT,
      expectedCompactEvents: {
        total: perFamily * READER_FAMILIES.length, byReaderFamily: Object.fromEntries(READER_FAMILIES.map((f) => [f, perFamily])), possibleReasons: COMPACT_REASONS,
      },
      possibleOriginalEvents: originals.map(({ probe, reader, possibleReasons: [reason], visibility }) => ({ probe, reader, reason, visibility })),
      expectedOriginalEventsRange: { min: 0, max: originals.length },
      expectedErrorEvents: 0,
    },
    guaranteedUncountedProbes: probes.length - events.length,
    htmlBytesPerCompactEvent: {
      unit: "decoded UTF-8 HTML bytes, not wire bytes; events carry null only when an adapter or log source cannot measure HTML bytes",
      before: original.bytes, after: compact.bytes, saved: compact.savedBytes, savedPercent: compact.savedPercent,
    },
    note:
      "guaranteedUncountedProbes covers browsers, both crawlers, HEAD and the control path, and every probe while Marque is off. " +
      "Events carry no User-Agent, so the QA tag appears only in request logs. Event timestamps are cut to whole seconds: round startedAtUtc down before filtering.",
  };
}

async function verifyPhase({ phase, rounds, path, controlPath, expected, requireCacheHit, mode, ...io }) {
  const probes = planProbes({ phase, path, controlPath, rounds, expected });
  const startedAtUtc = new Date().toISOString();
  const observations = [];
  // One at a time: the order is what the cache checks are about.
  for (const probe of probes) {
    const target = probe.expectedVariant === "compact" ? expected.compact : probe.kind === "control" ? expected.control : expected.original;
    observations.push(await observe(probe, probe.method === "HEAD" ? null : target.sha256, io));
  }
  const finishedAtUtc = new Date().toISOString();
  const { checks, check } = recorder();
  const cacheProof = checkPhase(check, observations, { phase, expected, requireCacheHit });
  const summary = summarize(checks);
  return {
    mode, phase, originRedacted: true, ok: summary.failed === 0, summary, qaTag: QA_TAG, rounds, startedAtUtc, finishedAtUtc,
    expected, cacheProof, ...describeProtection(observations, phase),
    reconciliation: reconcile({ probes, phase, rounds, path, expected, startedAtUtc, finishedAtUtc }),
    probes: observations.map((o) => o.pub), checks,
  };
}

// ---------------------------------------------------------------- offline rehearsal

// Synthetic docs pages in the shape Astro emits: one-line head, inlined loader, hashed stylesheet.
const fixture = (path, title, main) => `<!DOCTYPE html><html lang="en"> <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} | Pilot docs</title><link rel="canonical" href="https://pilot.example${path}"><link rel="stylesheet" href="/fonts/brand.css?v=1"><link rel="preload" as="font" type="font/woff2" href="/fonts/brand-700.woff2" crossorigin><script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"${title}"}</script><script>
      !(function (w) { w.pilotQueue = w.pilotQueue || []; w.pilotQueue.push(["page", location.pathname]); })(window);
    </script><link rel="stylesheet" href="/_astro/_slug_.Qa1b2c3d.css"></head> <body> <!-- layout: reference --> <header><a href="/">Pilot docs</a> <nav><a href="/coverage/">Guide coverage</a> <a href="/glossary/">Glossary</a></nav></header> <main id="main"> ${main} </main> <script type="module" src="/_astro/page.Qa4e5f6g.js"></script> <footer><p>Synthetic reference page for offline rehearsal.</p></footer> </body></html>
`;
export const FIXTURES = Object.freeze({
  originalHtml: fixture("/coverage/", "Guide coverage", "<h1>Guide coverage</h1> <p>This index lists which guide explains each feature.</p> <ul><li><a href=\"/guides/routing/\">Routing</a>: exact paths, trailing slashes and redirects.</li><li><a href=\"/guides/caching/\">Caching</a>: what a shared cache may store, and for how long.</li></ul>"),
  controlHtml: fixture("/glossary/aggregate-limit/", "Shared request quota", "<h1>Shared request quota</h1> <p>The most requests that all keys in one group can make in one period, however many keys there are.</p> <p>Example: with a quota of 2,000 requests, three jobs of 600 leave 200 requests unused.</p>"),
});

/** What a passing rehearsal does not show. Part of its report, its text output and --help. */
export const REHEARSAL_LIMITATIONS = Object.freeze([
  "It runs createHandleRequest from adapters/vercel/index.mjs, the Next.js-style rewrite and Node handler model, over an in-memory shared cache with synthetic gzip framing.",
  "It does not run Vercel's Build Output API pre-filesystem router (config.json), the real Edge Network or CDN cache, TLS or HTTP framing, Deployment Protection, or the deployed static Astro artifact.",
  "Live pre-filesystem routing may bypass cookie, unsafe-header, query, no-transform and HEAD requests before any handler runs, so a live run can record fewer original events than this model, or none.",
]);

/** The site behind the offline adapter model: one shared cache for all phases and gzip on the wire. */
function createRehearsalSite({ originalHtml, controlHtml, path, controlPath, analytics }) {
  const pages = new Map([[path, originalHtml], [controlPath, controlHtml]]);
  const cache = createSharedCache(async (request) => {
    const html = pages.get(new URL(request.url).pathname);
    if (!html) return new Response("Not found", { status: 404 });
    return new Response(request.method === "HEAD" ? null : html, {
      headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=0, must-revalidate", etag: '"rehearsal"' },
    });
  });
  const site = async (request) => {
    const { hits } = cache.stats;
    const response = await cache.fetch(request);
    response.headers.set("x-vercel-cache", cache.stats.hits > hits ? "HIT" : "MISS");
    return response;
  };
  const events = [];
  const marque = createHandleRequest({
    paths: [path], upstream: site, analytics: analytics ? { onEvent: (event) => { events.push(event); }, environment: EVENT_ENVIRONMENT } : null,
    loadPage: async () => new Response(originalHtml, { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=300" } }),
  });
  const transportFor = (phase) => async ({ url, method, headers }) => {
    const response = await (phase === "on" ? marque : site)(new Request(url, { method, headers }));
    const wire = new Headers(response.headers);
    if (!wire.has("x-vercel-cache")) wire.set("x-vercel-cache", "MISS"); // a function response, as Vercel labels it
    let rawBody = Buffer.from(await response.arrayBuffer());
    if (method !== "HEAD") {
      rawBody = gzipSync(rawBody);
      wire.set("content-encoding", "gzip");
    }
    return { status: response.status, headers: wire, rawBody };
  };
  return { cache, events, transportFor };
}

const REHEARSAL_ORIGIN = "https://rehearsal.invalid"; // never contacted: the transport is in-process

/**
 * Whether the offline model's events fit the probe plan, in order: required ones present,
 * possible ones optional, nothing else. Exported for tests.
 */
export function eventsFitPlan(events, probes) {
  let next = 0;
  for (const plan of probes.map((p) => p.expectedEvent).filter(Boolean)) {
    const event = events[next];
    const fits = event?.environment === EVENT_ENVIRONMENT && plan.possibleReasons.includes(event.reason) &&
      ["schema", "page", "reader", "result", "htmlBytesBefore", "htmlBytesAfter"].every((key) => event[key] === plan[key]);
    if (fits) next++;
    else if (plan.certainty === "required") return false;
  }
  return next === events.length;
}

/** What each probe was served, without timings or cache state, which differ from run to run. */
const served = (report) => ({
  probes: report.probes.map((p) => [p.id, p.status, p.error, p.size.decodedBytes, p.decodedSha256, p.headers["cache-control"], p.headers.vary]),
  checks: report.checks.map((c) => [c.id, c.probes, c.ok]),
});

async function rehearse({ originalHtml, controlHtml, inputs, expected, ...options }) {
  const pages = { originalHtml, controlHtml, path: options.path, controlPath: options.controlPath };
  const run = (site, phase) => verifyPhase({ ...options, expected, phase, mode: "offline-rehearsal", origin: REHEARSAL_ORIGIN, transport: site.transportFor(phase) });
  const site = createRehearsalSite({ ...pages, analytics: true });
  const phases = {};
  const emitted = {};
  const checks = [];
  const record = (id, ok, evidence) => checks.push({ id, probes: [], ok, ...(ok ? {} : { evidence }) });
  for (const phase of PHASES) {
    const before = site.events.length;
    const report = await run(site, phase);
    phases[phase] = report;
    emitted[phase] = site.events.slice(before);
    record(`${phase}-events-fit-plan`, eventsFitPlan(emitted[phase], report.probes), { emitted: emitted[phase].length });
    const gets = report.probes.filter((p) => p.method === "GET");
    record(`${phase}-wire-and-decoded-bytes-differ`, gets.every((p) => p.size.wireBytesSource === "raw-stream" && p.size.wireBytes !== p.size.decodedBytes), { probes: gets.length });
    const stored = site.cache.stored(REHEARSAL_ORIGIN + options.path);
    record(`${phase}-shared-cache-holds-only-the-original`, stored.length === 1 && sha256(stored[0].text) === expected.original.sha256, { entries: stored.length });
  }

  // Analytics is optional, so turning it off must change nothing that anyone is served.
  const quiet = createRehearsalSite({ ...pages, analytics: false });
  const unmeasured = await run(quiet, "on");
  record("on-without-analytics-serves-the-same", unmeasured.ok && quiet.events.length === 0 && isDeepStrictEqual(served(unmeasured), served(phases.on)),
    { ok: unmeasured.ok, emitted: quiet.events.length });

  // The same events through the real `marque report` aggregation, by default and for "test".
  const jsonl = [emitted.on.map((event) => `${JSON.stringify(event)}\n`).join("")];
  const production = await aggregateStream(jsonl);
  const test = await aggregateStream(jsonl, { environment: EVENT_ENVIRONMENT });
  const compactEvents = phases.on.reconciliation.whenAnalyticsEnabled.expectedCompactEvents.total;
  const events = {
    emittedWithAnalytics: emitted.on.length,
    emittedWithoutAnalytics: quiet.events.length,
    productionReport: { requests: production.totals.requests, excludedByEnvironment: production.input.excludedByEnvironment },
    testReport: {
      compact: test.totals.compact, original: test.totals.original, errors: test.totals.errors,
      htmlBytesBefore: test.totals.bytes.before, htmlBytesAfter: test.totals.bytes.after,
    },
  };
  record("production-report-excludes-pilot-events", isDeepStrictEqual(events.productionReport, { requests: 0, excludedByEnvironment: emitted.on.length }), events.productionReport);
  record("test-report-reconciles-compact-events", isDeepStrictEqual(events.testReport, {
    compact: compactEvents, original: emitted.on.length - compactEvents, errors: 0,
    htmlBytesBefore: compactEvents * expected.original.bytes, htmlBytesAfter: compactEvents * expected.compact.bytes,
  }), events.testReport);

  const summary = summarize([...checks, ...Object.values(phases).flatMap((p) => p.checks)]);
  return {
    mode: "offline-rehearsal", inputs, ok: summary.failed === 0, summary, qaTag: QA_TAG, expected,
    note: "In-process simulation with no network calls. It is not evidence about a live deployment.",
    limitations: REHEARSAL_LIMITATIONS, events, phases, checks,
  };
}

// ---------------------------------------------------------------- public entry point

/**
 * Without baseUrl: the offline rehearsal, on the build inputs when given and on
 * synthetic fixtures otherwise. With baseUrl: one phase against that origin.
 * @param {object} [options]
 * @param {string | URL} [options.baseUrl] an https origin on *.vercel.app or allowedHosts
 * @param {string[]} [options.allowedHosts] more exact hostnames, for this run only
 * @param {"before" | "on" | "rollback"} [options.phase] required with baseUrl
 * @param {string} [options.staticDir] build output directory
 * @param {string} [options.originalFile] @param {string} [options.controlFile]
 * @param {string | Uint8Array} [options.originalHtml] @param {string | Uint8Array} [options.controlHtml]
 * @param {string} [options.path] @param {string} [options.controlPath]
 * @param {number} [options.rounds] 1 to 5
 * @param {boolean} [options.requireCacheHit] only with phase "on"
 * @param {Function} [options.transport] see "transports" above
 * @param {boolean} [options.allowLoopback] also allow http://127.0.0.1:<port>, for local tests
 * @param {number} [options.timeoutMs] @param {number} [options.maxBytes] per probe
 */
export async function runPilotVerify(options = {}) {
  const run = validate(options);
  const { staticDir, originalFile, controlFile } = options;
  let originalHtml = loadInput(options.originalHtml, originalFile, staticDir, run.path, "--original-file");
  let controlHtml = loadInput(options.controlHtml, controlFile, staticDir, run.controlPath, "--control-file");
  const missing = [originalHtml, controlHtml].filter((html) => html === null).length;
  if (missing === 1 || (missing === 2 && run.origin !== null))
    throw new PilotError("build inputs are required: --static-dir, or both --original-file and --control-file");
  const inputs = missing ? "synthetic-fixtures" : "build-inputs";
  if (missing) [originalHtml, controlHtml] = [Buffer.from(FIXTURES.originalHtml), Buffer.from(FIXTURES.controlHtml)];
  const expected = await deriveExpectations({ originalHtml, controlHtml, path: run.path, controlPath: run.controlPath });
  if (run.origin === null) return rehearse({ ...run, originalHtml, controlHtml, inputs, expected });
  return verifyPhase({ ...run, mode: "remote-http", expected });
}

// ---------------------------------------------------------------- CLI

/** Fold text to 82 columns behind a bullet. */
function wrap(text, bullet) {
  const lines = [bullet.trimEnd()];
  for (const word of text.split(" ")) {
    if (`${lines.at(-1)} ${word}`.length > 82) lines.push(" ".repeat(bullet.length - 1));
    lines[lines.length - 1] += ` ${word}`;
  }
  return lines.join("\n");
}

const SCRIPT = "node adapters/vercel/verify-pilot.mjs";
const HELP = `usage: verify-pilot.mjs [--static-dir <dir>] [--rounds <1..5>] [--json]
       verify-pilot.mjs --base-url <https origin> --phase <before|on|rollback>
                        (--static-dir <dir> | --original-file <path> --control-file <path>)
                        [--allow-host <hostname>]... [--path ${DEFAULT_PATH}]
                        [--control-path ${DEFAULT_CONTROL_PATH}]
                        [--rounds <1..5>] [--require-cache-hit] [--json]

Checks Marque on one enrolled path, plus a control path that must never change.
It sends only GET and HEAD, follows no redirects, and compares every page with
your build output. --json prints the full report.

OFFLINE REHEARSAL (the default, no network)
  ${SCRIPT}
  ${SCRIPT} --static-dir <build output>

  Runs before, on and rollback in process, on synthetic pages or on your build.
  A pass shows that Marque and this build work together, and no more:
${REHEARSAL_LIMITATIONS.map((text) => wrap(text, "  - ")).join("\n")}

LIVE PHASES
  ${SCRIPT} --base-url https://<deployment>.vercel.app \\
    --static-dir <build output> --phase before
  Deploy with Marque on, then:   --phase on --require-cache-hit
  Roll back, then:               --phase rollback

  Always pass the build that the deployment was made from. A new deployment has a
  new URL. Under --static-dir, /a/ is a/index.html, and /a is a/index.html or,
  without one, a.html. Symlinks are refused.
  Each round sends every reader product once, with a browser before and after it.
  --require-cache-hit fails unless a repeat browser request is the original page
  with x-vercel-cache: HIT.
  If every original-sha256 check is off by the same number of bytes, the deployment
  has another build, or something such as the Vercel Toolbar edits its HTML.

ALLOWED HOSTS
  https on *.vercel.app. Name any other host exactly, for that run only:
    --base-url https://pilot.example --allow-host pilot.example
  Repeat --allow-host for more. Ports, wildcards, IP addresses and localhost are
  refused.

PROTECTED PREVIEWS
  A 401, 403 or login redirect sets protectedPreviewDetected, with guidance.
  This tool has no option for credentials. Keep trusted OIDC access in your own
  project and add it in memory, with a transport that checks the origin first:

    import { createNodeTransport, PilotError, runPilotVerify }
      from "<marque>/adapters/vercel/verify-pilot.mjs";
    const baseUrl = "https://<deployment>.vercel.app";
    const send = createNodeTransport({ exactOrigin: baseUrl });
    const transport = (request) => {
      if (new URL(request.url).origin !== baseUrl) throw new PilotError("wrong origin");
      return send({ ...request, headers: { ...request.headers, [accessHeader]: token } });
    };
    const report = await runPilotVerify({ baseUrl, phase: "on", staticDir, transport });

  exactOrigin makes the transport refuse any other origin before a socket opens.
  Add allowedHosts to both calls for a host outside *.vercel.app. The report never
  holds what a transport added. A handler that fetches the page itself forwards
  headers it does not know, so confirm that Vercel strips yours first. Do not use
  x-vercel-protection-bypass, Cookie or Authorization: Marque serves the original
  page to readers that send them.

WIRE AND DECODED BYTES
  wireBytes is the body as it arrived, still compressed, without headers or chunk
  framing. decodedBytes is the HTML after decompression, which is what hashes and
  events measure. When a client hides the compressed size, wireBytes is null and
  wireBytesSource is "unmeasured".

RESPONSE EVENTS
  "reconciliation" in the report lists what the run should add to ${EVENT_SCHEMA}.
  Analytics off: 0 events, and every check still applies.
  Analytics on: with --phase on, one compact event per reader request (3 per round),
  and from 0 to 5 original events for cookie, unsafe-header, query and no-transform
  requests, depending on whether routing or a handler turns them away.
  Browsers, both crawlers, HEAD and the control path are never counted.
  Record pilot events with environment: "test". Unset means production. marque report
  counts production by default, so it leaves test events out and lists them under
  excludedByEnvironment. Use marque report --environment test to count them.

EXIT CODES
  0 every check passed   1 a check failed   2 bad arguments or build files`;
const BOOLEAN_FLAGS = { "--json": "json", "--help": "help", "-h": "help", "--require-cache-hit": "requireCacheHit" };
const VALUE_FLAGS = {
  "--base-url": "baseUrl", "--phase": "phase", "--static-dir": "staticDir", "--original-file": "originalFile", "--control-file": "controlFile",
  "--path": "path", "--control-path": "controlPath", "--rounds": "rounds",
};
const LIST_FLAGS = { "--allow-host": "allowedHosts" }; // repeatable

export function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].startsWith("--") ? argv[i].indexOf("=") : -1;
    const flag = eq === -1 ? argv[i] : argv[i].slice(0, eq);
    let value = eq === -1 ? undefined : argv[i].slice(eq + 1);
    if (Object.hasOwn(BOOLEAN_FLAGS, flag)) {
      if (value !== undefined) throw new PilotError(`${flag} takes no value`);
      options[BOOLEAN_FLAGS[flag]] = true;
      continue;
    }
    const list = Object.hasOwn(LIST_FLAGS, flag);
    if (!list && !Object.hasOwn(VALUE_FLAGS, flag)) throw new PilotError("unknown argument (see --help)");
    value ??= argv[++i];
    if (!value || value.startsWith("--")) throw new PilotError(`${flag} needs a value`);
    if (list) (options[LIST_FLAGS[flag]] ??= []).push(value);
    else options[VALUE_FLAGS[flag]] = value;
  }
  if (options.rounds !== undefined) options.rounds = /^[1-5]$/.test(options.rounds) ? Number(options.rounds) : NaN;
  return options;
}

function renderPhase(report) {
  const failing = new Set(report.checks.filter((c) => !c.ok).flatMap((c) => c.probes));
  const lines = [`\n[${report.phase}] ${report.ok ? "OK" : "FAILED"} ${report.summary.passed}/${report.summary.total} checks, ${report.probes.length} probes, cacheProof: ${report.cacheProof}`];
  // A passing rehearsal needs no probe-by-probe list.
  for (const p of report.ok && report.mode === "offline-rehearsal" ? [] : report.probes) {
    const { size } = p;
    const outcome = p.error ? `error=${p.error}` : `${p.status}${p.redirect ? ` redirect=${p.redirect}` : ""} wire=${size.wireBytes ?? size.wireBytesSource} decoded=${size.decodedBytes} encoding=${size.contentEncoding ?? "none"} x-vercel-cache=${p.headers["x-vercel-cache"] ?? "none"} ttfb=${p.timing.ttfbMs === null ? "unmeasured" : `${p.timing.ttfbMs}ms`}`;
    lines.push(`  ${failing.has(p.id) ? "FAIL" : "PASS"} ${String(p.seq).padStart(2)} ${p.id} ${p.method} ${p.pathname}${p.hasQuery ? " (with query)" : ""} expect=${p.expectedVariant} ${outcome}`);
  }
  for (const c of report.checks) if (!c.ok) lines.push(`  FAILED ${c.id} [${c.probes.join(", ")}] ${JSON.stringify(c.evidence)}`);
  if (report.protectedPreviewDetected) lines.push(`  protected preview (${report.protectedPreviewScope}): ${report.protectedPreviewGuidance}`);
  const r = report.reconciliation;
  const on = r.whenAnalyticsEnabled;
  const { max } = on.expectedOriginalEventsRange;
  lines.push(
    `  events expected ${r.startedAtUtc} to ${r.finishedAtUtc}:`,
    `    analytics disabled: ${r.whenAnalyticsDisabled.expectedTotalEvents} events`,
    `    analytics enabled (environment="${on.environment}"): ${on.expectedCompactEvents.total} compact, ${max ? `0 to ${max}` : 0} original, ${on.expectedErrorEvents} errors`,
    `    marque report counts ${r.expectedProductionEvents} of them by default: production only, test events excluded`,
  );
  return lines;
}

function render(report) {
  const { original, compact, control } = report.expected;
  const lines = [
    `mode: ${report.mode}${report.originRedacted ? " (origin redacted)" : ` (${report.inputs})`}`,
    `expected ${original.pathname}: ${original.bytes}B -> ${compact.bytes}B decoded (${compact.savedPercent}% smaller)`,
    `  original sha256 ${original.sha256}\n  compact  sha256 ${compact.sha256}\n  control  sha256 ${control.sha256}${control.wouldOptimize ? "" : " (core would not change this page even if enrolled, so it is a weak control)"}`,
  ];
  for (const phase of report.phases ? Object.values(report.phases) : [report]) lines.push(...renderPhase(phase));
  if (report.phases) {
    lines.push("\n[rehearsal]", ...report.checks.map((c) => `  ${c.ok ? "PASS" : "FAIL"} ${c.id}${c.ok ? "" : ` ${JSON.stringify(c.evidence)}`}`), `  ${report.note}`, "  Limitations:", ...report.limitations.map((text) => wrap(text, "  - ")));
  }
  lines.push(`\n${report.ok ? "OK" : "FAILED"}: ${report.summary.passed}/${report.summary.total} checks passed`);
  return lines.join("\n");
}

/** `transport` and `allowLoopback` are for programmatic callers: no CLI flag sets them. */
export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, transport, allowLoopback } = {}) {
  try {
    const { json, help, ...options } = parseArgs(argv);
    if (help) {
      stdout.write(`${HELP}\n`);
      return 0;
    }
    const report = await runPilotVerify({ ...options, transport, allowLoopback });
    stdout.write(`${json ? JSON.stringify(report, null, 2) : render(report)}\n`);
    return report.ok ? 0 : 1;
  } catch (error) {
    // Anything but a PilotError may name a URL or a path, so only its existence is reported.
    stderr.write(`verify-pilot: ${error instanceof PilotError ? error.message : "unexpected internal error"}\n`);
    return 2;
  }
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) process.exitCode = await main();
