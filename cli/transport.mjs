// Safe, read-only input transport for `marque check` and `marque audit`.
//
// URL mode issues one GET with only a User-Agent header, never follows
// redirects, and reads the body only when core's own policy
// (requestEligibility + inspectResponseEligibility) says the page is eligible,
// capped at maxBytes.
// File mode reads a local fixture capped the same way and never pretends it is
// a public HTTP response unless the operator explicitly asks for a labelled
// simulation (--public / --header / --status).
import { open } from "node:fs/promises";
import { inspectResponseEligibility, requestEligibility } from "../core/policy.mjs";
import { extractSafeHeaders } from "./headers.mjs";

export const DEFAULT_FILE_URL = "https://example.invalid/check";
export const SIMULATED_PUBLIC_CACHE_CONTROL = "public, max-age=300";
export const MAX_ACTIONS_FILE_BYTES = 1024 * 1024;
export const MAX_MAX_BYTES = 64 * 1024 * 1024;
export const SIMULATED_CONTENT_TYPE = "text/html; charset=utf-8";

const MIB = 1_048_576;
const fmtBytes = n => n.toLocaleString("en-US");

/**
 * Compute a valid --max-bytes retry value (> maxBytes, <= MAX_MAX_BYTES), or null
 * when the observed size already exceeds MAX_MAX_BYTES.
 * @param {number | null | undefined} observedBytes
 * @param {number} maxBytes
 * @param {{ exact?: boolean }} [options]
 * @returns {number | null}
 */
export function suggestMaxBytes(observedBytes, maxBytes, { exact = false } = {}) {
  const known = typeof observedBytes === "number" && Number.isSafeInteger(observedBytes) && observedBytes > 0 ? observedBytes : null;
  if (known !== null && known > MAX_MAX_BYTES) return null;
  if (exact) {
    if (known === null) return null;
    const target = Math.max(known, maxBytes + 1);
    if (target > MAX_MAX_BYTES) return null;
    return target >= MIB ? Math.min(MAX_MAX_BYTES, Math.ceil(target / MIB) * MIB) : target;
  }
  if (maxBytes >= MAX_MAX_BYTES) return null;
  const target = Math.max(maxBytes * 2, known ?? maxBytes + 1);
  return target >= MIB ? Math.min(MAX_MAX_BYTES, Math.ceil(target / MIB) * MIB) : Math.min(MAX_MAX_BYTES, target);
}

/** Safe, non-sensitive body_too_large message carrying cap, observed size and retry hint. */
export function bodyTooLargeMessage({ kind, maxBytes, actualBytes, bytesRead, suggestedMaxBytes }) {
  const cap = fmtBytes(maxBytes);
  const retry =
    typeof suggestedMaxBytes === "number"
      ? `; retry with --max-bytes ${suggestedMaxBytes}`
      : ` (exceeds the ${fmtBytes(MAX_MAX_BYTES)} byte CLI maximum)`;
  if (kind === "declared") {
    return typeof actualBytes === "number"
      ? `declared Content-Length (${fmtBytes(actualBytes)} bytes) exceeds --max-bytes (${cap} bytes)${retry}`
      : `declared Content-Length exceeds --max-bytes (${cap} bytes)${retry}`;
  }
  if (kind === "stream") {
    return typeof bytesRead === "number"
      ? `body exceeded --max-bytes (${cap} bytes) after reading ${fmtBytes(bytesRead)} bytes${retry}`
      : `body exceeded --max-bytes (${cap} bytes)${retry}`;
  }
  if (typeof actualBytes === "number") {
    return `file size (${fmtBytes(actualBytes)} bytes) exceeds --max-bytes (${cap} bytes)${retry}`;
  }
  if (typeof bytesRead === "number") {
    return `file exceeded --max-bytes (${cap} bytes) after reading ${fmtBytes(bytesRead)} bytes${retry}`;
  }
  return `file exceeds --max-bytes (${cap} bytes)${retry}`;
}

/**
 * Error with a stable, non-sensitive code. `message` never carries upstream
 * text. Failures after a response arrived also carry its `status` and its
 * extractSafeHeaders() view as `responseHeaders`.
 */
export class TransportError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "TransportError";
    this.code = code;
    if (typeof details.status === "number") this.status = details.status;
    if (details.responseHeaders !== undefined) this.responseHeaders = details.responseHeaders;
    if (typeof details.maxBytes === "number") this.maxBytes = details.maxBytes;
    if (typeof details.actualBytes === "number") this.actualBytes = details.actualBytes;
    if (typeof details.bytesRead === "number") this.bytesRead = details.bytesRead;
    if (typeof details.suggestedMaxBytes === "number") this.suggestedMaxBytes = details.suggestedMaxBytes;
  }
}

/**
 * Parse an operator URL. Returns { url } or { error } with a safe message that
 * never echoes the input (it may carry credentials).
 * @param {string} raw
 */
export function parseTargetUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return { error: "invalid URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "unsupported URL scheme (only http: and https: are allowed)" };
  }
  if (url.username !== "" || url.password !== "") {
    return { error: "credentials in URL are not allowed" };
  }
  return { url };
}

function cancelBody(response) {
  try {
    response?.body?.cancel().catch(() => {});
  } catch {
    // already locked or consumed
  }
}

/** Read a WHATWG ReadableStream, at most limit bytes. */
async function readStreamCapped(stream, limit) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        reader.cancel().catch(() => {});
        return { ok: false, bytesRead: total };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, bytes };
}

function networkErrorCode(err) {
  if (err?.name === "TimeoutError" || err?.cause?.name === "TimeoutError") return "timeout";
  if (err?.name === "AbortError") return "timeout";
  const code = err?.cause?.code ?? err?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? code : null;
}

/** One GET with only a User-Agent header, redirects never followed. Throws TransportError. */
async function sendGet(url, { userAgent, signal, timeoutMs, fetch: fetchImpl = globalThis.fetch }) {
  try {
    return await fetchImpl(url.href, {
      method: "GET",
      headers: { "user-agent": userAgent },
      redirect: "manual",
      credentials: "omit",
      signal,
    });
  } catch (err) {
    const code = networkErrorCode(err);
    if (code === "timeout") throw new TransportError("timeout", `request timed out after ${timeoutMs} ms`);
    throw new TransportError("network_error", code ? `network error (${code})` : "network error");
  }
}

/**
 * Fetch a live URL safely.
 *
 * One read-only GET (only a User-Agent header, redirects never followed). The
 * buffering gate is core's own policy, not an approximation of it:
 * `requestEligibility(request, paths, eligibilityOptions)` and
 * `inspectResponseEligibility(response, maxBytes)` from core/policy.mjs. A body
 * is read only when both allow it, so an ineligible response (whatever its
 * size) is never read and core.optimize reports its exact bypass reason.
 *
 * `request` and `eligibilityOptions` (core's delivery options) only feed that
 * local gate: neither changes what is sent.
 *
 * Returns one of:
 *   { kind: "ineligible", response, responseHeaders, release }  core's policy already rules out
 *                                      a rewrite; the body has NOT been read.
 *                                      The caller hands `response` to
 *                                      core.optimize (which returns it unread)
 *                                      and then calls `release()`.
 *   { kind: "eligible", response, bytes, responseHeaders, release } body buffered (<= maxBytes)
 *                                      into a fresh Response with the same
 *                                      status and headers.
 * `responseHeaders` is the safe diagnostic view of the upstream headers, taken
 * before any policy check or body read.
 * Throws TransportError on network failure, timeout, or an otherwise eligible
 * body larger than maxBytes (declared or streamed).
 *
 * @param {URL} url
 * @param {{ request: Request, paths: string[], userAgent: string, timeoutMs: number, maxBytes: number, eligibilityOptions?: { markdown?: boolean, markdownByAccept?: boolean }, fetch?: typeof fetch }} opts
 */
export async function fetchTarget(
  url,
  { request, paths, userAgent, timeoutMs, maxBytes, eligibilityOptions = {}, fetch },
) {
  const signal = AbortSignal.timeout(timeoutMs);
  const upstream = await sendGet(url, { userAgent, signal, timeoutMs, fetch });

  // Captured first, so a later body failure can still report what arrived.
  const status = typeof upstream?.status === "number" ? upstream.status : null;
  const responseHeaders = extractSafeHeaders(upstream?.headers);
  const received = { status, responseHeaders };

  const release = () => cancelBody(upstream);

  // Request side first: core never reads the body of an ineligible request.
  const reqCheck = requestEligibility(request, paths, eligibilityOptions);
  if (!reqCheck.ok) return { kind: "ineligible", response: upstream, responseHeaders, release };

  // Response side: core's exact checks (status, HTML, charset, Set-Cookie,
  // signatures, RFC 9111 Cache-Control, CDN cache headers, Content-Length).
  // Only an otherwise eligible page whose declared length exceeds the cap is an
  // error; every other denial is a bypass with the body left unread.
  const respCheck = inspectResponseEligibility(upstream, maxBytes);
  if (!respCheck.ok) {
    if (respCheck.reason === "too_large") {
      release();
      const rawLength = upstream.headers.get("content-length");
      const parsedLength = rawLength !== null && /^\s*\d+\s*$/.test(rawLength) ? Number(rawLength) : null;
      const actualBytes = Number.isSafeInteger(parsedLength) ? parsedLength : undefined;
      const suggestedMaxBytes = suggestMaxBytes(actualBytes, maxBytes, { exact: true }) ?? undefined;
      const message = bodyTooLargeMessage({ kind: "declared", maxBytes, actualBytes, suggestedMaxBytes });
      throw new TransportError("body_too_large", message, {
        ...received,
        maxBytes,
        actualBytes,
        suggestedMaxBytes,
      });
    }
    return { kind: "ineligible", response: upstream, responseHeaders, release };
  }

  let read;
  try {
    read = await readStreamCapped(upstream.body, maxBytes);
  } catch (err) {
    release();
    const code = networkErrorCode(err);
    if (code === "timeout") throw new TransportError("timeout", `body read timed out after ${timeoutMs} ms`, received);
    throw new TransportError("network_error", "error while reading the response body", received);
  }
  if (!read.ok) {
    const { bytesRead } = read;
    const suggestedMaxBytes = suggestMaxBytes(bytesRead, maxBytes, { exact: false }) ?? undefined;
    const message = bodyTooLargeMessage({ kind: "stream", maxBytes, bytesRead, suggestedMaxBytes });
    throw new TransportError("body_too_large", message, {
      ...received,
      maxBytes,
      bytesRead,
      suggestedMaxBytes,
    });
  }
  const { bytes } = read;
  const response = new Response(bytes, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
  return { kind: "eligible", response, bytes, responseHeaders, release: () => {} };
}

/**
 * GET a small text resource that is not a page, such as a sitemap: a 200 with at
 * most `maxBytes` of decoded UTF-8. Errors are TransportErrors built from `prefix`
 * (of the code) and `label`; they never carry the URL, the contents or upstream text.
 * @param {URL} url
 * @param {{ prefix: string, label: string, userAgent: string, timeoutMs: number, maxBytes: number, fetch?: typeof fetch }} opts
 * @returns {Promise<string>}
 */
export async function fetchText(url, { prefix, label, userAgent, timeoutMs, maxBytes, fetch }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await sendGet(url, { userAgent, signal, timeoutMs, fetch });
  const { status } = response;
  if (status !== 200) {
    cancelBody(response);
    if (status >= 300 && status < 400) throw new TransportError(`${prefix}_redirect`, `${label} redirects (HTTP ${status}), and redirects are never followed; use its final URL`);
    throw new TransportError(`${prefix}_status`, `${label} answered HTTP ${status} instead of 200`);
  }
  let read;
  try {
    read = response.body ? await readStreamCapped(response.body, maxBytes) : { ok: true, bytes: new Uint8Array() };
  } catch (err) {
    if (networkErrorCode(err) === "timeout") throw new TransportError("timeout", `body read timed out after ${timeoutMs} ms`);
    throw new TransportError("network_error", "error while reading the response body");
  }
  if (!read.ok) throw new TransportError(`${prefix}_too_large`, `${label} is larger than ${maxBytes} bytes`);
  return decodeText(read.bytes, { prefix, label });
}

/** Statuses the Response constructor refuses outright or refuses with a body. */
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/**
 * A Response-shaped stand-in for statuses the Response constructor rejects
 * (1xx). core.optimize reads status/headers first and returns it unread.
 */
function syntheticResponse(status, headers) {
  return { status, statusText: "", headers, body: null, bodyUsed: false, ok: false };
}

/**
 * Read a regular file of at most `maxBytes`. Errors are TransportErrors built from
 * `prefix` (of the code), `label` and `tooLarge` ({ code, message }); they never
 * carry the path, the contents or the system's own message.
 */
async function readBoundedFile(path, maxBytes, { prefix, label, tooLarge }) {
  const fail = (code, message) => new TransportError(`${prefix}_${code}`, `${label} ${message}`);
  const oversized = sizes =>
    typeof tooLarge === "function" ? tooLarge(sizes) : new TransportError(tooLarge.code, tooLarge.message);
  let handle;
  try {
    handle = await open(path, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) throw fail("not_regular", "path is not a regular file");
    if (stat.size > maxBytes) {
      throw oversized({ actualBytes: Number.isSafeInteger(stat.size) ? stat.size : undefined });
    }
    const buffer = new Uint8Array(maxBytes + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw oversized({ bytesRead: total });
    }
    return buffer.slice(0, total);
  } catch (err) {
    if (err instanceof TransportError) throw err;
    if (err?.code === "ENOENT") throw fail("not_found", "file not found");
    if (err?.code === "EACCES" || err?.code === "EPERM") throw fail("access_denied", "file is not readable");
    if (err?.code === "EISDIR") throw fail("not_regular", "path is not a regular file");
    throw new TransportError(`${prefix}_read_error`, `could not read the ${label} file`);
  } finally {
    await handle?.close().catch(() => {});
  }
}

function decodeText(bytes, { prefix, label }) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new TransportError(`${prefix}_read_error`, `${label} is not UTF-8 text`);
  }
}

/** Read a regular UTF-8 text file of at most `maxBytes`. See readBoundedFile() for the errors. */
export async function loadTextFile(path, { prefix, label, maxBytes }) {
  const bytes = await readBoundedFile(path, maxBytes, {
    prefix,
    label,
    tooLarge: { code: `${prefix}_too_large`, message: `${label} file is larger than ${maxBytes} bytes` },
  });
  return decodeText(bytes, { prefix, label: `${label} file` });
}

/** Read UTF-8 text of at most `maxBytes` from stdin, with loadTextFile()'s errors. */
export async function readTextStream(stream, { prefix, label, maxBytes }) {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk); // stdin may be set to give strings
      total += bytes.length;
      if (total > maxBytes) break;
      chunks.push(bytes);
    }
  } catch {
    throw new TransportError(`${prefix}_read_error`, `could not read ${label} from stdin`);
  }
  if (total > maxBytes) throw new TransportError(`${prefix}_too_large`, `${label} input is larger than ${maxBytes} bytes`);
  return decodeText(Buffer.concat(chunks), { prefix, label: `${label} input` });
}

/**
 * Read the --actions file's text, at most `maxBytes` (1 MiB). It is only decoded
 * here: check() parses and validates it.
 * @param {string} path
 * @param {{ maxBytes?: number }} [options]
 * @returns {Promise<string>}
 */
export async function loadActionsFile(path, { maxBytes = MAX_ACTIONS_FILE_BYTES } = {}) {
  return loadTextFile(path, { prefix: "actions_file", label: "--actions", maxBytes });
}

/**
 * Read a local HTML fixture, capped at maxBytes, and wrap it in a Response.
 *
 * Without --public and without an explicit Cache-Control header the response
 * carries only Content-Type, so core.optimize bypasses it: a local file is not
 * a public HTTP response until the operator says so. Repeated --header values
 * are appended (combined), never overwritten.
 *
 * @param {string} path
 * @param {{ maxBytes: number, public?: boolean, status?: number, headers?: Array<[string, string]> }} opts
 * @returns {Promise<{ response: object, bytes: Uint8Array, simulatedHeaders: string[], responseHeaders: Record<string, string> | null }>}
 */
export async function loadFileFixture(path, { maxBytes, public: simulatePublic = false, status = 200, headers = [] }) {
  const bytes = await readBoundedFile(path, maxBytes, {
    prefix: "file",
    label: "input",
    tooLarge: ({ actualBytes, bytesRead }) => {
      const suggestedMaxBytes = suggestMaxBytes(actualBytes ?? bytesRead, maxBytes, { exact: actualBytes !== undefined }) ?? undefined;
      const message = bodyTooLargeMessage({ kind: "file", maxBytes, actualBytes, bytesRead, suggestedMaxBytes });
      return new TransportError("body_too_large", message, { maxBytes, actualBytes, bytesRead, suggestedMaxBytes });
    },
  });

  // Repeated headers combine with HTTP semantics (Headers.append joins them with
  // ", "), so `--public --header "Cache-Control: no-store"` yields
  // "public, max-age=300, no-store" and core rejects it, exactly as it would a
  // live response. An explicit Content-Type replaces the default instead.
  const h = new Headers();
  if (!headers.some(([name]) => name.toLowerCase() === "content-type")) h.set("content-type", SIMULATED_CONTENT_TYPE);
  const simulatedHeaders = [];
  if (simulatePublic) {
    h.append("cache-control", SIMULATED_PUBLIC_CACHE_CONTROL);
    simulatedHeaders.push("cache-control");
  }
  for (const [name, value] of headers) {
    h.append(name, value);
    simulatedHeaders.push(name.toLowerCase());
  }

  let response;
  if (status < 200) response = syntheticResponse(status, h);
  else if (NULL_BODY_STATUSES.has(status)) response = new Response(null, { status, headers: h });
  else response = new Response(bytes, { status, headers: h });
  return {
    response,
    bytes,
    simulatedHeaders: [...new Set(simulatedHeaders)],
    responseHeaders: extractSafeHeaders(response.headers),
  };
}

/**
 * Parse a `--header "Name: value"` argument. Returns [name, value] or null.
 * Names must be RFC 9110 tokens; values must not carry CR, LF or NUL.
 */
export function parseHeaderArg(raw) {
  const s = String(raw);
  const colon = s.indexOf(":");
  if (colon <= 0) return null;
  const name = s.slice(0, colon).trim();
  const value = s.slice(colon + 1).trim();
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return null;
  if (/[\r\n\0]/.test(value)) return null;
  return [name, value];
}
