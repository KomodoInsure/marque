#!/usr/bin/env node
// `marque measure`: request one public URL as a browser, as a reader that
// accepts HTML and as a reader that accepts Markdown, then compare what really
// crossed the wire.
//
// Uses node:http(s) instead of fetch(), because fetch() decodes bodies and hides
// their transferred size. Read-only: GET only, no credentials, redirects never
// followed. Reports hold normalized headers, counts and fixed codes, never a
// host, full URL, raw header value, body or upstream error text.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { CDN_CACHE_HEADERS, parseDirectives, parseHtmlContentType } from "../core/policy.mjs";
import { READER_FAMILIES, isReader, readerFamily } from "../core/reader.mjs";
import { formatJson, sanitize } from "./format.mjs";
import { extractSafeHeaders } from "./headers.mjs";

export const MEASURE_EXIT_CODES = Object.freeze({ ok: 0, error: 4, usage: 5 });

export const DEFAULT_BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const DEFAULT_READER_USER_AGENT = "Claude-User/1.0";
export const DEFAULT_ROUNDS = 1;
export const MAX_ROUNDS = 5;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_WIRE_BYTES = 2 * 1024 * 1024;
export const MIN_MAX_WIRE_BYTES = 1024;
export const MAX_MAX_WIRE_BYTES = 16 * 1024 * 1024;

const MAX_DECODED_BYTES = 16 * 1024 * 1024;
const MAX_USER_AGENT_LENGTH = 256;
const MAX_CODINGS = 4;

export const MEASURE_HELP = `Usage:
  marque measure <http(s)-url> [options]
  marque measure --help

Requests one public URL as a browser (text/html), as a reader that accepts HTML
and as a reader that accepts Markdown. Compares transferred bytes, decoded bytes
and latency. Read-only: GET only, no credentials, redirects are never followed.

Options:
  --rounds <n>       Rounds of three requests, 1..${MAX_ROUNDS} (default ${DEFAULT_ROUNDS})
  --json             JSON report on stdout instead of the text summary
  --user-agent <ua>  Reader User-Agent (default "${DEFAULT_READER_USER_AGENT}")
                     (${READER_FAMILIES.join(", ")})
  --timeout-ms <ms>  Limit per request, ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} (default ${DEFAULT_TIMEOUT_MS})
  --max-bytes <n>    Transferred bytes per response, ${MIN_MAX_WIRE_BYTES}..${MAX_MAX_WIRE_BYTES}
                     (default ${DEFAULT_MAX_WIRE_BYTES})
  -h, --help         Show this help

The URL must not contain credentials, a query string or a fragment.

Exit codes:
  0 ok (every response was a readable 200, with or without savings)
  4 error (a request failed, or a response was unreadable or not a 200)
  5 usage

Example:
  marque measure https://www.example.com/pricing --rounds 3
`;

const TOOL = "marque measure";
const SCHEMA_VERSION = 1;
const HTML = "text/html";
const MARKDOWN = "text/markdown";

// ---------------------------------------------------------------------------
// Arguments

/** Bad arguments. Messages are fixed text and never repeat what was passed. */
class UsageError extends Error {}

const VALUE_OPTIONS = new Set(["rounds", "user-agent", "timeout-ms", "max-bytes"]);
const FLAG_OPTIONS = new Set(["json", "help"]);

function parseOptions(argv) {
  const values = new Map();
  const flags = new Set();
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1).map(String));
      break;
    }
    if (arg === "-h") flags.add("help");
    else if (!arg.startsWith("-")) positionals.push(arg);
    else {
      const [, name, inline] = /^--([a-z-]+)(?:=([^]*))?$/.exec(arg) ?? [];
      if (FLAG_OPTIONS.has(name)) {
        if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
        flags.add(name);
      } else if (VALUE_OPTIONS.has(name)) {
        if (values.has(name)) throw new UsageError(`--${name} given more than once`);
        const value = inline ?? argv[++i];
        if (value === undefined || value === "") throw new UsageError(`--${name} requires a value`);
        values.set(name, String(value));
      } else {
        throw new UsageError("unknown option (supported: --rounds, --json, --user-agent, --timeout-ms, --max-bytes, --help)");
      }
    }
  }
  if (positionals.includes("")) throw new UsageError("arguments must not be empty");
  return { values, flags, positionals };
}

function integerOption(values, name, fallback, min, max) {
  if (!values.has(name)) return fallback;
  const raw = values.get(name);
  if (!/^\d{1,15}$/.test(raw)) throw new UsageError(`--${name} must be an integer`);
  const n = Number(raw);
  if (n < min || n > max) throw new UsageError(`--${name} must be between ${min} and ${max}`);
  return n;
}

/** Checked on the raw text first, because the URL parser repairs or drops much of what is refused here. */
function parseUrl(raw) {
  if (/[\s\\\u0000-\u001f\u007f-\u009f]/.test(raw)) throw new UsageError("URL must not contain whitespace, control characters or backslashes");
  if (raw.includes("?")) throw new UsageError("URL must not contain a query string");
  if (raw.includes("#")) throw new UsageError("URL must not contain a fragment");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new UsageError("invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new UsageError("unsupported URL scheme (only http: and https: are allowed)");
  const authority = /^https?:\/\/([^/]+)/i.exec(raw)?.[1];
  if (!authority || url.hostname === "") throw new UsageError("invalid URL");
  if (authority.includes("@") || url.username !== "" || url.password !== "") throw new UsageError("credentials in URL are not allowed");
  if (url.search !== "" || url.hash !== "") throw new UsageError("invalid URL");
  return url;
}

function buildPlan({ values, flags, positionals }) {
  if (positionals.length === 0) throw new UsageError("missing target: give one http(s) URL");
  if (positionals.length > 1) throw new UsageError("expected exactly one target URL");
  const url = parseUrl(positionals[0]);
  const userAgent = values.get("user-agent") ?? DEFAULT_READER_USER_AGENT;
  if (userAgent.length > MAX_USER_AGENT_LENGTH || !/^[\x20-\x7e]+$/.test(userAgent)) {
    throw new UsageError(`--user-agent must be printable ASCII, at most ${MAX_USER_AGENT_LENGTH} characters`);
  }
  if (!isReader(userAgent)) throw new UsageError(`--user-agent must name a recognized reader (${READER_FAMILIES.join(", ")})`);
  const maxWireBytes = integerOption(values, "max-bytes", DEFAULT_MAX_WIRE_BYTES, MIN_MAX_WIRE_BYTES, MAX_MAX_WIRE_BYTES);
  return {
    url,
    userAgent,
    json: flags.has("json"),
    rounds: integerOption(values, "rounds", DEFAULT_ROUNDS, 1, MAX_ROUNDS),
    timeoutMs: integerOption(values, "timeout-ms", DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    maxWireBytes,
    maxDecodedBytes: Math.min(maxWireBytes * 4, MAX_DECODED_BYTES), // never below maxWireBytes
  };
}

// ---------------------------------------------------------------------------
// One request

const round2 = n => Math.round(n * 100) / 100;

/** A probe failure with a stable code and a fixed message. */
class ProbeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "EPROTO",
  "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID",
]);

const truncated = () => new ProbeError("truncated_response", "connection closed before the full body arrived");
const lengthMismatch = () => new ProbeError("content_length_mismatch", "body size differs from Content-Length");
const lengthMalformed = () => new ProbeError("content_length_malformed", "Content-Length is malformed");
const wireTooLarge = () => new ProbeError("wire_body_too_large", "transferred body exceeds --max-bytes");

/** Upstream messages can hold hosts and header text, so only known codes are read. */
function requestError(err, response, declaredLength) {
  const code = [err?.code, err?.cause?.code, ...(err?.errors ?? []).map(e => e?.code)].find(c => typeof c === "string");
  if (code?.startsWith("HPE_")) {
    // The parser choked on bytes that followed a complete Content-Length body.
    if (response?.complete && declaredLength !== null) return lengthMismatch();
    if (code.endsWith("_CONTENT_LENGTH")) return lengthMalformed();
    return new ProbeError("invalid_http_response", "response is not valid HTTP");
  }
  if (response) return truncated();
  return new ProbeError("network_error", NETWORK_CODES.has(code) ? `network error (${code})` : "network error");
}

function toHeaders(rawHeaders) {
  const headers = new Headers();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    for (const value of [rawHeaders[i + 1], '"']) { // a lone quote is malformed everywhere, so a refused value fails closed
      try {
        headers.append(rawHeaders[i], value);
        break;
      } catch {
        // try the placeholder, then give up on this name
      }
    }
  }
  return headers;
}

const isLengthMalformed = headers => headers.has("content-length") && !/^\s*\d{1,15}\s*$/.test(headers.get("content-length"));
const declaredLengthOf = headers => (headers.has("content-length") && !isLengthMalformed(headers) ? Number(headers.get("content-length")) : null);

/**
 * One GET on its own connection. Never rejects: resolves with whatever was
 * observed plus `error`. Times start just before the request is sent, so they
 * include connection setup. The body of a non-200 response is never read.
 */
function sendRequest(url, headers, { timeoutMs, maxWireBytes }) {
  return new Promise(resolve => {
    const seen = { status: null, headers: null, body: null, wireBytes: null, ttfbMs: null, totalMs: null, error: null };
    const controller = new AbortController();
    let response = null;
    let declaredLength = null;
    let settled = false;
    const finish = (error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      controller.abort(); // closes the socket; later events are ignored
      resolve({ ...seen, error });
    };
    const timer = setTimeout(() => finish(new ProbeError("timeout", `no complete response within ${timeoutMs} ms`)), timeoutMs);
    const fail = err => finish(requestError(err, response, declaredLength));

    const onResponse = res => {
      seen.ttfbMs = round2(performance.now() - started);
      response = res;
      res.on("error", fail);
      seen.status = res.statusCode;
      seen.headers = toHeaders(res.rawHeaders);
      if (res.statusCode !== 200) return finish();
      declaredLength = declaredLengthOf(seen.headers);
      if (declaredLength !== null && declaredLength > maxWireBytes) return finish(wireTooLarge());

      const chunks = [];
      seen.wireBytes = 0;
      res.on("data", chunk => {
        if (settled) return;
        seen.wireBytes += chunk.length;
        if (seen.wireBytes > maxWireBytes) finish(wireTooLarge());
        else chunks.push(chunk);
      });
      res.on("end", () => {
        if (settled) return;
        seen.totalMs = round2(performance.now() - started);
        if (!res.complete) return finish(truncated());
        if (isLengthMalformed(seen.headers)) return finish(lengthMalformed());
        if (declaredLength !== null && declaredLength !== seen.wireBytes) return finish(lengthMismatch());
        seen.body = Buffer.concat(chunks);
        finish();
      });
      res.on("close", () => finish(truncated())); // no-op after "end"
    };

    let started;
    try {
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const request = send(url, { method: "GET", headers, agent: false, signal: controller.signal });
      request.on("response", onResponse);
      request.on("error", fail);
      started = performance.now();
      request.end();
    } catch (err) {
      fail(err);
    }
  });
}

// ---------------------------------------------------------------------------
// Content-Encoding

const DECODERS = new Map([["gzip", gunzipSync], ["br", brotliDecompressSync]]);
const COMPRESSION_MAGIC = [[0x1f, 0x8b], [0x28, 0xb5, 0x2f, 0xfd]]; // gzip, zstd; Brotli has none

/** The codings that change the bytes, in the order applied. Throws ProbeError. */
function parseCodings(raw) {
  if (raw === null) return [];
  const codings = raw.split(",").map(item => item.trim().toLowerCase()).map(item => (item === "x-gzip" ? "gzip" : item));
  if (codings.includes("")) throw new ProbeError("malformed_content_encoding", "Content-Encoding is malformed");
  if (codings.length > MAX_CODINGS || !codings.every(coding => coding === "identity" || DECODERS.has(coding))) {
    throw new ProbeError("unsupported_content_encoding", "Content-Encoding is not one of br, gzip or identity");
  }
  return codings.filter(coding => coding !== "identity");
}

/** Undo the codings, last applied first (RFC 9110 section 8.4). Throws ProbeError. */
function decodeBody(wire, codings, maxDecodedBytes) {
  const failed = () => new ProbeError("content_decoding_failed", "body does not decode as its Content-Encoding");
  if (codings.length > 0 && wire.length === 0) throw failed();
  const decoded = codings.reduceRight((bytes, coding) => {
    try {
      return DECODERS.get(coding)(bytes, { maxOutputLength: maxDecodedBytes });
    } catch (err) {
      if (err?.code === "ERR_BUFFER_TOO_LARGE") throw new ProbeError("decoded_body_too_large", `decoded body exceeds ${maxDecodedBytes} bytes`);
      throw failed();
    }
  }, wire);
  if (COMPRESSION_MAGIC.some(magic => magic.every((byte, i) => decoded[i] === byte))) {
    throw new ProbeError("undeclared_compression", "body is compressed in a way Content-Encoding does not declare");
  }
  return decoded;
}

// ---------------------------------------------------------------------------
// Header rules

/** parseHtmlContentType() for text/markdown, reusing its charset rules. Null for any other type. */
function parseMarkdownContentType(raw) {
  if (!raw) return null;
  const [essence, ...params] = raw.split(";");
  return essence.trim().toLowerCase() === MARKDOWN ? parseHtmlContentType([HTML, ...params].join(";")) : null;
}

function safeHeadersOf(headers) {
  const safe = extractSafeHeaders(headers);
  const markdown = parseMarkdownContentType(headers.get("content-type"));
  if (markdown) safe["content-type"] = markdown.charset === null ? MARKDOWN : `${MARKDOWN}; charset=${markdown.charset}`;
  return safe;
}

const CACHE_STATUS_HEADERS = ["x-vercel-cache", "cf-cache-status", "x-nextjs-cache", "x-cache"];
const SERVED_FROM_CACHE = /(?:^|[^a-z])(?:refresh)?(?:hit|stale|prerender|revalidated|updating)(?![a-z])/i;

const isSharedCacheHit = headers =>
  CACHE_STATUS_HEADERS.some(name => SERVED_FROM_CACHE.test(headers.get(name) ?? "")) ||
  (headers.has("age") && !/^\s*0+\s*$/.test(headers.get("age")));

const varyNames = headers => (headers.get("vary") ?? "").toLowerCase().split(",").map(name => name.trim());
const variesOnUserAgent = headers => varyNames(headers).some(name => name === "user-agent" || name === "*");

const CACHING_DIRECTIVES = ["public", "max-age", "s-maxage", "no-cache"];

/** Facts the rule sets below share. */
function cacheFacts({ headers, sample }) {
  const cc = parseDirectives(headers.get("cache-control"));
  const cdn = CDN_CACHE_HEADERS.filter(name => headers.has(name)).map(name => parseDirectives(headers.get(name)));
  const vary = varyNames(headers);
  const forbidsStorage = ({ names }) => names.has("private") || names.has("no-store");
  return {
    ccMissing: !cc.malformed && cc.names.size === 0, // absent, empty or only commas
    ccMalformed: cc.malformed,
    ccForbidsStorage: forbidsStorage(cc),
    ccPrivateNoStore: cc.names.has("private") && cc.names.has("no-store"),
    ccHasCachingDirective: CACHING_DIRECTIVES.some(name => cc.names.has(name)),
    ccAllowsSharing: cc.names.has("public") || cc.names.has("s-maxage"),
    cdnPresent: cdn.length > 0,
    cdnMalformed: cdn.some(value => value.malformed),
    cdnForbidsStorage: cdn.some(forbidsStorage),
    variesOnUserAgent: variesOnUserAgent(headers),
    variesOn: name => vary.includes(name) || vary.includes("*"),
    sharedCacheHit: sample.sharedCacheHit,
  };
}

/** Issues any measured response can have, in both roles. */
const commonIssues = (role, { headers, sample }) => [
  [headers.has("set-cookie"), `${role}_set_cookie`],
  [headers.has("signature") || headers.has("signature-input"), `${role}_signed`],
  [isLengthMalformed(headers), `${role}_content_length_malformed`],
  [sample.bytes.decoded === 0, `${role}_empty_body`],
];

const baselineIssues = f => [
  [f.ccMalformed, "baseline_cache_control_malformed"],
  [f.ccForbidsStorage, "baseline_forbids_shared_cache"],
  [f.cdnMalformed, "baseline_cdn_cache_control_malformed"],
  [f.cdnForbidsStorage, "baseline_cdn_cache_control_forbidden"],
];

const variantCacheControlIssues = f => [
  [f.ccMissing, "variant_cache_control_missing"],
  [f.ccMalformed, "variant_cache_control_malformed"],
  [f.ccForbidsStorage && f.ccAllowsSharing, "variant_contradictory_cache_control"],
];

/** Compact HTML shares its URL and Accept with the original page, so no shared cache may keep it. */
const htmlVariantIssues = f => [
  ...variantCacheControlIssues(f),
  [!f.ccMissing && !f.ccMalformed && !f.ccPrivateNoStore, "variant_not_private_no_store"],
  [f.cdnPresent, "variant_cdn_cache_override"],
  [!f.variesOn("user-agent"), "variant_missing_vary_user_agent"],
  [f.sharedCacheHit, "variant_served_from_shared_cache"],
];

/** The browser's exact page sent to a reader. It may be public or private, but must not contradict itself. */
const passthroughVariantIssues = f => [
  [f.ccMalformed, "variant_cache_control_malformed"],
  [f.cdnMalformed, "variant_cdn_cache_control_malformed"],
  [f.ccForbidsStorage && f.ccAllowsSharing, "variant_contradictory_cache_control"],
  [f.ccForbidsStorage && f.cdnPresent, "variant_cdn_cache_override"],
  [f.ccForbidsStorage && f.sharedCacheHit, "variant_served_from_shared_cache"],
];

/**
 * Whether Markdown needs `private, no-store` and lacks it. Half of the pair is never
 * enough. Shared caching is accepted only with a known caching directive and no sign
 * that the User-Agent decides what this URL serves, because Vary: Accept alone would
 * then let a cache hand the reader's Markdown to other clients.
 */
function markdownNeedsPrivateNoStore(f, uaConditionalRoute) {
  if (f.ccMissing || f.ccMalformed) return false; // reported on their own
  if (f.ccForbidsStorage) return !f.ccPrivateNoStore;
  return f.variesOnUserAgent || uaConditionalRoute || !f.ccHasCachingDirective;
}

const markdownVariantIssues = (f, uaConditionalRoute) => [
  ...variantCacheControlIssues(f),
  [f.cdnMalformed, "variant_cdn_cache_control_malformed"],
  [!f.variesOn("accept"), "variant_missing_vary_accept"],
  [markdownNeedsPrivateNoStore(f, uaConditionalRoute), "variant_not_private_no_store"],
  [f.ccForbidsStorage && f.cdnPresent, "variant_cdn_cache_override"],
  [f.ccForbidsStorage && f.sharedCacheHit, "variant_served_from_shared_cache"],
];

const NOT_CHECKED = Object.freeze({ role: null, valid: null, issues: [], isolation: null });

/**
 * Check one response's headers. The probe decides the role: only the browser's own
 * response is the baseline, so nothing a reader received is blamed on the browser.
 * A browser response that is not HTML is no baseline at all and is not checked.
 */
function validateHeaders(observed, probeKey, { browserSha256, uaConditionalRoute }) {
  const { sample } = observed;
  const markdown = sample.mediaType === MARKDOWN;
  const role = probeKey === "browser" ? "baseline" : "variant";
  if (!sample.ok || (sample.mediaType !== HTML && !(markdown && role === "variant"))) return NOT_CHECKED;
  const facts = cacheFacts(observed);
  const passthrough = role === "variant" && !markdown && sample.decodedSha256 === browserSha256;
  let rules;
  if (role === "baseline") rules = baselineIssues(facts);
  else if (markdown) rules = markdownVariantIssues(facts, uaConditionalRoute);
  else rules = passthrough ? passthroughVariantIssues(facts) : htmlVariantIssues(facts);
  const issues = [...commonIssues(role, observed), ...rules].filter(([found]) => found).map(([, code]) => code);
  let isolation = null;
  if (role === "variant" && !passthrough && issues.length === 0) isolation = facts.ccPrivateNoStore ? "private_no_store" : "public_vary_accept";
  return { role, valid: issues.length === 0, issues, isolation };
}

// ---------------------------------------------------------------------------
// Probes

const PROBES = [
  { key: "browser", label: "Browser", accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
  { key: "readerHtml", label: "Reader HTML", accept: HTML },
  { key: "readerMarkdown", label: "Reader Markdown", accept: MARKDOWN },
];

function statusProblem(status, accept) {
  if (status === 200) return null;
  if (status === 401) return "auth_required";
  if (status === 403) return "access_denied";
  if (status === 406 && accept === MARKDOWN) return "markdown_not_acceptable";
  if (status >= 300 && status < 400 && status !== 304) return "redirect";
  if (status >= 400 && status < 500) return "http_4xx";
  if (status >= 500 && status < 600) return "http_5xx";
  return "status_not_200";
}

/** Send one probe. `sample` is reportable; the raw `headers` beside it never are. */
async function observe(plan, probe, round) {
  const seen = await sendRequest(plan.url, {
    "User-Agent": probe.key === "browser" ? DEFAULT_BROWSER_USER_AGENT : plan.userAgent,
    Accept: probe.accept,
    "Accept-Encoding": "br, gzip",
  }, plan);
  const headers = seen.headers ?? new Headers();
  const safe = safeHeadersOf(headers);
  const sample = {
    round,
    ok: false,
    status: seen.status,
    statusProblem: seen.status === null ? null : statusProblem(seen.status, probe.accept),
    error: null,
    mediaType: safe["content-type"]?.split(";")[0] ?? null,
    encoding: { declared: seen.status === null ? null : safe["content-encoding"] ?? "identity", codings: [], verified: false },
    bytes: { wire: seen.wireBytes, decoded: null },
    decodedSha256: null,
    ttfbMs: seen.ttfbMs,
    totalMs: seen.totalMs,
    headers: safe,
    sharedCacheHit: isSharedCacheHit(headers),
    cacheValidation: NOT_CHECKED,
  };
  try {
    if (seen.error) throw seen.error;
    if (sample.statusProblem === null) {
      const codings = parseCodings(headers.get("content-encoding"));
      sample.encoding.codings = codings;
      sample.encoding.declared = codings.join(", ") || "identity";
      const decoded = decodeBody(seen.body, codings, plan.maxDecodedBytes);
      sample.encoding.verified = true;
      sample.bytes.decoded = decoded.length;
      sample.decodedSha256 = createHash("sha256").update(decoded).digest("hex");
      sample.ok = true;
    }
  } catch (err) {
    const { code, message } = err instanceof ProbeError ? err : new ProbeError("internal_error", "internal error");
    sample.error = { code, message };
  }
  return { sample, headers };
}

const distinct = items => [...new Set(items)];

/** p50 is the median, p95 the nearest-rank percentile. */
function distribution(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return {
    p50: round2((sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2),
    p95: sorted[Math.ceil(0.95 * n) - 1],
    min: sorted[0],
    max: sorted[n - 1],
  };
}

/** Everything that must stay the same between rounds, in report order. */
const ROUND_FACTS = [
  ["status", s => s.status],
  ["error", s => s.error?.code ?? null],
  ["media_type", s => s.mediaType],
  ["encoding", s => `${s.encoding.declared}:${s.encoding.verified}`],
  ["body", s => s.decodedSha256],
  ["header_checks", ({ cacheValidation: v }) => JSON.stringify([v.role, v.valid, v.issues])],
  ["cache_isolation", s => s.cacheValidation.isolation],
];

function summarizeProbe({ accept }, rounds) {
  const ok = rounds.filter(s => s.ok);
  const inconsistencies = ROUND_FACTS.filter(([, pick]) => distinct(rounds.map(pick)).length > 1).map(([name]) => name);
  const consistent = inconsistencies.length === 0;
  const shared = pick => (consistent ? pick(rounds[0]) : null);
  const checked = rounds.map(s => s.cacheValidation).filter(v => v.valid !== null);
  return {
    accept,
    samples: rounds.length,
    okSamples: ok.length,
    statuses: rounds.map(s => s.status),
    consistent,
    inconsistencies,
    mediaType: shared(s => s.mediaType),
    encoding: shared(s => s.encoding),
    decodedSha256: shared(s => s.decodedSha256),
    problems: distinct(rounds.map(s => s.error?.code ?? s.statusProblem).filter(Boolean)),
    wireBytes: distribution(ok.map(s => s.bytes.wire)),
    decodedBytes: distribution(ok.map(s => s.bytes.decoded)),
    ttfbMs: distribution(ok.map(s => s.ttfbMs)),
    totalMs: distribution(ok.map(s => s.totalMs)),
    cacheValidation: {
      valid: checked.length ? checked.every(v => v.valid) : null,
      issues: distinct(checked.flatMap(v => v.issues)),
      isolation: shared(s => s.cacheValidation.isolation),
    },
    rounds,
  };
}

// ---------------------------------------------------------------------------
// Comparisons

function byteChange(baseline, variant) {
  const saved = round2(baseline.p50 - variant.p50);
  const percentSaved = baseline.p50 > 0 ? Math.round((saved / baseline.p50) * 1000) / 10 : null;
  return { baseline: baseline.p50, variant: variant.p50, saved, percentSaved };
}

const latencyChange = (baseline, variant) => ({
  ttfbDeltaP50: round2(variant.ttfbMs.p50 - baseline.ttfbMs.p50),
  ttfbDeltaP95: round2(variant.ttfbMs.p95 - baseline.ttfbMs.p95),
  totalDeltaP50: round2(variant.totalMs.p50 - baseline.totalMs.p50),
  totalDeltaP95: round2(variant.totalMs.p95 - baseline.totalMs.p95),
});

const allOk = group => group.okSamples === group.samples;

const returnedMarkdown = group => group.rounds.some(s => s.ok && s.mediaType === MARKDOWN);

/** [classification, reason] for one variant. The first rule that applies wins. */
function classify(baseline, variant, expectedType) {
  const failure = variant.rounds.find(s => s.error);
  if (failure) return ["error", failure.error.code];
  if (variant.okSamples === 0) return ["status_error", variant.rounds[0].statusProblem];
  if (!allOk(baseline)) return ["skipped", "baseline_failed"];
  if (baseline.rounds.every(s => s.mediaType !== HTML)) return ["skipped", returnedMarkdown(baseline) ? "baseline_returned_markdown" : "baseline_not_html"];
  if (!baseline.consistent || !variant.consistent) return ["mismatch", "inconsistent_rounds"];

  const sameBody = variant.decodedSha256 === baseline.decodedSha256;
  if (expectedType === MARKDOWN && variant.mediaType === HTML) return ["unserved", "markdown_not_served"];
  if (variant.mediaType !== expectedType) return ["mismatch", "unexpected_media_type"];
  if (sameBody) return expectedType === HTML ? ["passthrough", "same_body_as_baseline"] : ["mismatch", "markdown_body_is_baseline_html"];

  if (!baseline.cacheValidation.valid || !variant.cacheValidation.valid) return ["unknown", "header_checks_failed"];
  const { saved } = byteChange(baseline.wireBytes, variant.wireBytes);
  if (saved > 0) return ["served_savings", "fewer_wire_bytes"];
  return saved === 0 ? ["no_savings", "equal_wire_bytes"] : ["loss", "more_wire_bytes"];
}

function compare(baseline, variant, expectedType, [classification, reason] = classify(baseline, variant, expectedType)) {
  const measured = allOk(baseline) && allOk(variant) && baseline.consistent && variant.consistent && classification !== "skipped";
  const encodings = { baseline: baseline.encoding?.declared ?? null, variant: variant.encoding?.declared ?? null };
  const issues = distinct([...baseline.cacheValidation.issues, ...variant.cacheValidation.issues]);
  const checks = [baseline.cacheValidation.valid, variant.cacheValidation.valid];
  return {
    classification,
    reason,
    savingsClaimed: classification === "served_savings",
    inconsistencies: ROUND_FACTS.map(([name]) => name).filter(name => baseline.inconsistencies.includes(name) || variant.inconsistencies.includes(name)),
    encodings,
    encodingMatch: baseline.encoding?.verified && variant.encoding?.verified ? encodings.baseline === encodings.variant : null,
    wireBytes: measured ? byteChange(baseline.wireBytes, variant.wireBytes) : null,
    decodedBytes: measured ? byteChange(baseline.decodedBytes, variant.decodedBytes) : null,
    latencyMs: measured ? latencyChange(baseline, variant) : null,
    cacheValidation: {
      valid: checks.includes(false) ? false : checks.includes(null) ? null : true,
      issues,
      baselineIssues: baseline.cacheValidation.issues,
      variantIssues: variant.cacheValidation.issues,
      isolation: variant.cacheValidation.isolation,
    },
  };
}

/**
 * Whether Markdown arrived and, when HTML came back instead, which page it was.
 * "other_html" needs both HTML pages to compare against; anything less is "unknown".
 */
function markdownOutcome({ browser, readerHtml, readerMarkdown }) {
  const all = (group, type) => allOk(group) && group.rounds.every(s => s.mediaType === type);
  const sameHtml = group => all(group, HTML) && readerMarkdown.rounds.every((s, i) => s.decodedSha256 === group.rounds[i].decodedSha256);
  const markdownFallback = all(readerMarkdown, HTML);
  let fallbackTarget = null;
  if (markdownFallback) {
    if (!readerMarkdown.consistent) fallbackTarget = "inconsistent";
    else if (sameHtml(browser)) fallbackTarget = "original_passthrough";
    else if (sameHtml(readerHtml)) fallbackTarget = "reader_html";
    else fallbackTarget = [browser, readerHtml].every(group => all(group, HTML) && group.consistent) ? "other_html" : "unknown";
  }
  return { markdownServed: all(readerMarkdown, MARKDOWN), markdownFallback, fallbackTarget };
}

function compareAll(probes) {
  const { browser, readerHtml, readerMarkdown } = probes;
  const markdown = markdownOutcome(probes);
  // Once the browser got Markdown, nothing here shows the reader's version is kept apart, so no pair may claim savings.
  const refused = returnedMarkdown(browser) ? ["skipped", "baseline_returned_markdown"] : undefined;
  const comparable = allOk(readerHtml) && allOk(readerMarkdown) && readerHtml.mediaType === HTML;
  return {
    readerHtmlVsBrowser: compare(browser, readerHtml, HTML),
    readerMarkdownVsBrowser: { ...compare(browser, readerMarkdown, MARKDOWN), ...markdown },
    readerMarkdownVsReaderHtml: comparable ? { ...compare(readerHtml, readerMarkdown, MARKDOWN, refused), ...markdown } : null,
  };
}

// ---------------------------------------------------------------------------
// Report

const DEFAULT_NOTES = [
  "The reader is matched by User-Agent only and sends no credentials or signature. A site that requires an authenticated or signed reader may answer 401, 403 or the original page here and still serve that reader.",
  "Only transferred bytes, verified decoding, headers and timing are reported. Nothing is assumed about how or where a response was produced.",
  "Each request opens its own connection and the browser goes first, so DNS lookup and cold starts can count against the browser's latency.",
];

function notesFor(plan, probes, comparisons) {
  const problems = new Set(Object.values(probes).flatMap(p => p.problems));
  const { readerHtmlVsBrowser: html, readerMarkdownVsBrowser: markdown } = comparisons;
  return [
    ...DEFAULT_NOTES,
    plan.rounds === 1 && "One round: p50 and p95 are the same single sample. Pass --rounds 3 for more.",
    problems.has("redirect") && "A redirect was not followed. Measure the final URL directly.",
    (problems.has("auth_required") || problems.has("access_denied")) &&
      "A 401 or 403 means this unauthenticated request was refused, not that the page is broken.",
    html.classification === "passthrough" && "The HTML reader got the browser's exact page, so no compact HTML was served to it.",
    returnedMarkdown(probes.browser) &&
      "The browser request received Markdown instead of HTML (possible cache poisoning or misconfiguration), so no comparison is claimed.",
    probes.readerMarkdown.cacheValidation.isolation === "public_vary_accept" &&
      "Public Markdown with Vary: Accept was requested only with a reader User-Agent. It is safe for shared caches only if delivery does not depend on User-Agent.",
    [html, markdown].some(c => c.reason === "inconsistent_rounds") &&
      "Responses changed between rounds. A page that differs on every request cannot be compared.",
  ].filter(Boolean);
}

function looksSecret(segment) {
  let text = segment;
  try {
    text = decodeURIComponent(segment);
  } catch {
    // keep the raw segment
  }
  if (text.length < 24) return false;
  if (/^[0-9a-f]+$/i.test(text) || /^eyJ[\w-]+\.[\w-]+/.test(text)) return true;
  return text.length >= 32 && !text.includes(".") && /[a-z]/.test(text) && /[A-Z]/.test(text) && /\d/.test(text);
}

/** The pathname with token-like segments hidden, by the same rules as `marque check`. */
function redactPath({ pathname }) {
  const path = pathname.split("/").map(segment => (looksSecret(segment) ? ":redacted" : segment)).join("/");
  return path.length > 160 ? `${path.slice(0, 157)}...` : path;
}

/** Run every probe one after another and build the report. */
async function measure(plan) {
  const rounds = Object.fromEntries(PROBES.map(probe => [probe.key, []]));
  for (let round = 1; round <= plan.rounds; round++) {
    const context = { browserSha256: null, uaConditionalRoute: false }; // probes run browser first, Markdown last
    for (const probe of PROBES) {
      const observed = await observe(plan, probe, round);
      const { decodedSha256 } = observed.sample;
      if (probe.key === "browser") context.browserSha256 = decodedSha256;
      if (probe.key !== "readerMarkdown") {
        const differs = context.browserSha256 !== null && decodedSha256 !== null && decodedSha256 !== context.browserSha256;
        context.uaConditionalRoute ||= differs || variesOnUserAgent(observed.headers);
      }
      observed.sample.cacheValidation = validateHeaders(observed, probe.key, context);
      rounds[probe.key].push(observed.sample);
    }
  }
  const probes = Object.fromEntries(PROBES.map(probe => [probe.key, summarizeProbe(probe, rounds[probe.key])]));
  const comparisons = compareAll(probes);
  const verdict = Object.values(probes).every(allOk) ? "ok" : "error";
  return {
    tool: TOOL,
    schemaVersion: SCHEMA_VERSION,
    verdict,
    exitCode: MEASURE_EXIT_CODES[verdict],
    target: { path: redactPath(plan.url) },
    rounds: plan.rounds,
    limits: { timeoutMs: plan.timeoutMs, maxWireBytes: plan.maxWireBytes, maxDecodedBytes: plan.maxDecodedBytes },
    probeContext: {
      readerFamily: readerFamily(plan.userAgent),
      readerMatchedBy: "user_agent",
      authenticatedReader: false,
      credentialsSent: false,
      redirectsFollowed: false,
    },
    probes,
    comparisons,
    notes: notesFor(plan, probes, comparisons),
  };
}

// ---------------------------------------------------------------------------
// Text summary

const WIDTH = 80;
const fmtInt = n => n.toLocaleString("en-US");
const fmtDelta = ms => `${ms > 0 ? "+" : ""}${ms.toFixed(2)} ms`;
const fmtTimes = d => (d ? `${d.p50.toFixed(2)}/${d.p95.toFixed(2)}` : "-");

function wrap(text, first, hang) {
  const lines = [first];
  for (const word of text.split(" ")) {
    const line = lines.at(-1);
    if (line.length + 1 + word.length > WIDTH && line.trim() !== "") lines.push(hang + word);
    else lines[lines.length - 1] += line === first || line === hang ? word : ` ${word}`;
  }
  return lines;
}

const row = (label, text) => wrap(text, `  ${label.padEnd(15)}`, " ".repeat(17));

// JSON keeps the codes; the text summary shows these labels instead.

/** Every probe problem and comparison reason that can reach the summary. */
const REASON_TEXT = {
  auth_required: "401 authentication required",
  access_denied: "403 access denied",
  markdown_not_acceptable: "406 Markdown not acceptable",
  redirect: "redirect not followed",
  http_4xx: "4xx client error",
  http_5xx: "5xx server error",
  status_not_200: "status is not 200",
  network_error: "network error",
  timeout: "request timed out",
  invalid_http_response: "response is not valid HTTP",
  truncated_response: "connection closed before the full body arrived",
  content_length_mismatch: "body size differs from Content-Length",
  content_length_malformed: "malformed Content-Length",
  wire_body_too_large: "transferred body exceeds --max-bytes",
  decoded_body_too_large: "decoded body exceeds the size limit",
  malformed_content_encoding: "malformed Content-Encoding",
  unsupported_content_encoding: "unsupported Content-Encoding",
  content_decoding_failed: "body does not decode as its Content-Encoding",
  undeclared_compression: "body has undeclared compression",
  internal_error: "internal error",
  baseline_failed: "browser request failed",
  baseline_not_html: "browser response is not HTML",
  baseline_returned_markdown: "browser received Markdown instead of HTML",
  inconsistent_rounds: "changed between rounds", // followed by what changed
  unexpected_media_type: "unexpected media type",
  markdown_body_is_baseline_html: "HTML page labeled as Markdown",
};

/** "baseline" issues are about the browser's page, "variant" issues about the reader's own version. */
const ISSUE_TEXT = {
  baseline_set_cookie: "browser page has Set-Cookie",
  baseline_signed: "browser page is signed",
  baseline_content_length_malformed: "browser page has malformed Content-Length",
  baseline_empty_body: "browser page is empty",
  baseline_cache_control_malformed: "malformed browser Cache-Control",
  baseline_forbids_shared_cache: "browser Cache-Control forbids shared caching",
  baseline_cdn_cache_control_malformed: "malformed browser CDN cache header",
  baseline_cdn_cache_control_forbidden: "browser CDN cache header forbids shared caching",
  variant_set_cookie: "reader response has Set-Cookie",
  variant_signed: "reader response is signed",
  variant_content_length_malformed: "reader response has malformed Content-Length",
  variant_empty_body: "reader response is empty",
  variant_cache_control_missing: "missing Cache-Control",
  variant_cache_control_malformed: "malformed Cache-Control",
  variant_contradictory_cache_control: "contradictory Cache-Control",
  variant_not_private_no_store: "missing Cache-Control: private, no-store",
  variant_cdn_cache_override: "CDN cache header overrides Cache-Control",
  variant_cdn_cache_control_malformed: "malformed CDN cache header",
  variant_missing_vary_user_agent: "missing Vary: User-Agent",
  variant_missing_vary_accept: "missing Vary: Accept",
  variant_served_from_shared_cache: "served from shared cache",
};

const FALLBACK_TEXT = {
  reader_html: "matches Reader HTML",
  original_passthrough: "matches Browser original HTML",
  other_html: "different HTML page",
  inconsistent: "changed between rounds",
  unknown: "baseline unavailable to compare",
};

const INCONSISTENCY_TEXT = {
  status: "status",
  error: "error",
  media_type: "media type",
  encoding: "encoding",
  body: "body",
  header_checks: "header checks",
  cache_isolation: "cache isolation",
};

const plain = (labels, code) => labels[code] ?? String(code).replaceAll("_", " ");
const plainReason = code => plain(REASON_TEXT, code);
const plainIssue = code => plain(ISSUE_TEXT, code);

const plainChanges = names => names.map(name => plain(INCONSISTENCY_TEXT, name)).join(", ");

/** Shared Markdown is only as safe as an assumption this command cannot test, so the text never calls it verified. */
const isPublicMarkdown = c => c.cacheValidation.isolation === "public_vary_accept";

const checkChanges = ({ inconsistencies }) => inconsistencies.filter(name => name === "header_checks" || name === "cache_isolation");

function checksText(c) {
  const { valid, issues } = c.cacheValidation;
  if (valid === null) return "not checked";
  if (!valid) return `failed: ${issues.map(plainIssue).join("; ")}`;
  if (checkChanges(c).length) return `varies between rounds (${plainChanges(checkChanges(c))} changed)`;
  return isPublicMarkdown(c) ? "passed (public Vary: Accept; assumes not gated by User-Agent)" : "passed";
}

function probeTable(probes) {
  const mixed = "varies";
  const encoding = p => {
    if (p.inconsistencies.includes("encoding")) return mixed;
    const { declared, codings, verified } = p.rounds[0].encoding;
    if (!verified) return p.statuses[0] === 200 ? "unverified" : "-";
    return `${codings.length > 2 ? `${codings.length} codings` : declared} (verified)`;
  };
  const checks = p => {
    const { valid, issues } = p.cacheValidation;
    if (valid === false) return `${issues.length} failed`;
    if (checkChanges(p).length) return mixed;
    return valid ? "passed" : "not checked";
  };
  const rows = [
    ["Probes", p => p.label],
    ["  Accept", p => (p.key === "browser" ? "text/html, */*" : p.accept)],
    ["  Status", p => distinct(p.statuses.map(s => s ?? "none")).join(", ")],
    ["  Media type", p => (p.inconsistencies.includes("media_type") ? mixed : p.rounds[0].mediaType ?? "-")],
    ["  Encoding", encoding],
    ["  Wire bytes", p => (p.wireBytes ? fmtInt(p.wireBytes.p50) : "-")],
    ["  Decoded bytes", p => (p.decodedBytes ? fmtInt(p.decodedBytes.p50) : "-")],
    ["  TTFB ms", p => fmtTimes(p.ttfbMs)],
    ["  Total ms", p => fmtTimes(p.totalMs)],
    ["  Header checks", checks],
  ];
  const groups = PROBES.map(({ key, label }) => ({ ...probes[key], key, label }));
  const fit = text => (text.length > 20 ? `${text.slice(0, 19)}…` : text).padEnd(21);
  const lines = rows.map(([title, cell]) => (title.padEnd(17) + groups.map(p => fit(String(cell(p)))).join("")).trimEnd());
  const problems = groups.filter(p => p.problems.length).flatMap(p => wrap(`${p.label}: ${p.problems.map(plainReason).join("; ")}`, "  Problem: ", "    "));
  const changes = groups.filter(p => !p.consistent).flatMap(p => wrap(`${p.label}: ${plainChanges(p.inconsistencies)} changed between rounds`, "  Varies: ", "    "));
  return [...lines, "  Bytes are p50. Times are p50/p95.", ...problems, ...changes];
}

const RESULT_TEXT = {
  served_savings: c => (isPublicMarkdown(c) ? "Observed savings (public Vary: Accept; assumes Accept-only delivery)" : "Verified savings (fewer bytes transferred)"),
  no_savings: () => "No savings (same transferred byte count)",
  loss: () => "Transfer loss (more bytes transferred)",
  passthrough: () => "Original passthrough (same HTML as browser)",
  unserved: () => "Markdown not served (actual HTML fallback)",
  unknown: () => "Unverified (header checks failed; no savings claimed)",
  mismatch: c => `Mismatch (${plainReason(c.reason)}${c.inconsistencies.length ? `: ${plainChanges(c.inconsistencies)}` : ""})`,
  skipped: c => `Skipped (${plainReason(c.reason)})`,
  error: c => `Error (${plainReason(c.reason)})`,
  status_error: c => `Status error (${plainReason(c.reason)})`,
};

/** Why a byte difference is not a verified saving. Null when the numbers need no label. */
function deltaLabel(c, isWire, saved) {
  if (c.markdownFallback) return "actual HTML fallback";
  if (saved === 0) return null;
  if (c.savingsClaimed) return isWire && isPublicMarkdown(c) ? "public Vary: Accept" : null;
  if (c.classification === "loss") return isWire ? "transfer loss" : null;
  return { unknown: "unverified", passthrough: "original passthrough", mismatch: "unverified mismatch" }[c.classification] ?? null;
}

/** Only the wire bytes of a verified comparison may say "saved"; every other row is a signed difference. */
function bytesText(c, key) {
  const { baseline, variant, saved, percentSaved } = c[key];
  const isWire = key === "wireBytes";
  const size = `${fmtInt(baseline)} -> ${fmtInt(variant)}`;
  const amount = `${fmtInt(Math.abs(saved))} bytes`;
  const percent = percentSaved === null ? null : `${Math.abs(percentSaved)}%`;
  if (isWire && c.savingsClaimed && !isPublicMarkdown(c)) return `${size} (${percent === null ? "" : `${percent} smaller, `}saved ${amount})`;
  const sign = saved === 0 ? "" : saved > 0 ? "-" : "+";
  const parts = [sign + amount, saved !== 0 && percent !== null && sign + percent, deltaLabel(c, isWire, saved)];
  return `${size} (${parts.filter(Boolean).join(", ")})`;
}

function comparisonSection(title, c) {
  const { baseline, variant } = c.encodings;
  return [
    title,
    ...row("Result", RESULT_TEXT[c.classification](c)),
    ...(c.markdownFallback ? row("Markdown", `Actual HTML fallback (${plain(FALLBACK_TEXT, c.fallbackTarget)})`) : []),
    ...(c.wireBytes ? row("Wire bytes", bytesText(c, "wireBytes")) : []),
    ...(c.decodedBytes ? row("Decoded bytes", bytesText(c, "decodedBytes")) : []),
    ...(c.latencyMs ? row("Latency p50", `TTFB ${fmtDelta(c.latencyMs.ttfbDeltaP50)}, total ${fmtDelta(c.latencyMs.totalDeltaP50)}`) : []),
    ...(c.encodingMatch === null ? [] : row("Encoding", `${baseline} -> ${variant} (${c.encodingMatch ? "same" : "different"})`)),
    ...row("Header checks", checksText(c)),
  ];
}

function formatMeasureHuman(report) {
  const { readerHtmlVsBrowser, readerMarkdownVsBrowser, readerMarkdownVsReaderHtml } = report.comparisons;
  const sections = [
    [`${TOOL}: ${report.verdict.toUpperCase()} (exit ${report.exitCode})  ${report.target.path}`],
    probeTable(report.probes),
    comparisonSection("Reader HTML vs Browser", readerHtmlVsBrowser),
    comparisonSection("Reader Markdown vs Browser", readerMarkdownVsBrowser),
    ...(readerMarkdownVsReaderHtml ? [comparisonSection("Reader Markdown vs Reader HTML", readerMarkdownVsReaderHtml)] : []),
    ["Notes", ...report.notes.flatMap(note => wrap(note, "  - ", "    "))],
  ];
  return `${sections.map(lines => lines.map(line => sanitize(line)).join("\n")).join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// CLI

function writeFailure({ stdout, stderr }, json, { code, message, exitCode }) {
  if (json) {
    stdout.write(formatJson({ tool: TOOL, schemaVersion: SCHEMA_VERSION, verdict: code === "usage" ? "usage" : "error", exitCode, error: { code, message } }));
  } else {
    stderr.write(code === "usage" ? `${TOOL}: usage error: ${message}\nRun \`${TOOL} --help\` for usage.\n` : `${TOOL}: ${message}\n`);
  }
  return exitCode;
}

const INTERNAL_ERROR = Object.freeze({ code: "internal_error", message: "internal error", exitCode: MEASURE_EXIT_CODES.error });

/** Whether --json was passed as an option, even when the rest of the command line is invalid. */
const wantsJson = argv => argv.slice(0, argv.includes("--") ? argv.indexOf("--") : undefined).includes("--json");

/**
 * CLI entry usable in-process. argv excludes the "measure" command itself.
 * @param {string[]} argv
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @returns {Promise<number>} exit code
 */
export async function runMeasure(argv, io = {}) {
  const out = { stdout: io.stdout ?? process.stdout, stderr: io.stderr ?? process.stderr };
  try {
    const options = parseOptions(argv);
    if (options.flags.has("help")) {
      out.stdout.write(MEASURE_HELP);
      return MEASURE_EXIT_CODES.ok;
    }
    const plan = buildPlan(options);
    const report = await measure(plan);
    out.stdout.write(plan.json ? formatJson(report) : formatMeasureHuman(report));
    return report.exitCode;
  } catch (err) {
    const failure = err instanceof UsageError ? { code: "usage", message: err.message, exitCode: MEASURE_EXIT_CODES.usage } : INTERNAL_ERROR;
    return writeFailure(out, wantsJson(argv), failure);
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  runMeasure(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = MEASURE_EXIT_CODES.error;
      process.stderr.write(`${TOOL}: internal error\n`);
    },
  );
}
