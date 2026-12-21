import { CDN_CACHE_HEADERS, DEFAULT_MAX_BYTES, inspectResponseEligibility, requestEligibility } from "./policy.mjs";
import { commentEnd, inspectHtml, parseTag } from "./html.mjs";

// Validators, digests, encodings, shared-cache lifetimes and cache-status
// metadata that no longer describe the rewritten body. CF-Cache-Status reports
// how Cloudflare's edge cache served the original HTML (HIT, MISS, ...), not
// the newly generated private, no-store reader body.
const STALE_HEADERS = Object.freeze([
  "content-length",
  "content-encoding",
  "etag",
  "last-modified",
  "accept-ranges",
  "content-md5",
  "digest",
  "content-digest",
  "repr-digest",
  ...CDN_CACHE_HEADERS,
  "expires",
  "age",
  "cf-cache-status",
  "pragma",
]);

const UTF8_META = new Set(["utf-8", "utf8", "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8", "x-unicode20utf8"]);
const ASCII_META = new Set(["us-ascii", "ascii"]);

/**
 * A byte that cannot start or appear in a decoded UTF-8 HTML page: a C0
 * control other than tab, LF, FF and CR, or DEL. NUL is included. Raw
 * compressed streams (gzip starts with 0x1f; a Brotli uncompressed meta-block
 * header is 0x10 0x11 0x10 ...) trip this on their first bytes.
 */
function isControl(b) {
  return (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0c && b !== 0x0d) || b === 0x7f;
}

/** True once `head` (the first bytes seen so far) holds a binary signature. */
function binarySignature(head) {
  const [a, b, c, d] = head;
  if (head.length >= 2 && a === 0x1f && b === 0x8b) return true; // gzip
  if (head.length >= 2 && ((a === 0xfe && b === 0xff) || (a === 0xff && b === 0xfe))) return true; // UTF-16 BOM
  if (head.length >= 4 && a === 0x28 && b === 0xb5 && c === 0x2f && d === 0xfd) return true; // zstd
  return false;
}

/**
 * Read at most maxBytes from a clone of the response. Every chunk is checked
 * as it arrives (control bytes, and the leading gzip/zstd/UTF-16 signatures
 * even when split across chunks), so an undecoded stream is abandoned on its
 * first chunk instead of being buffered up to maxBytes. The original response
 * is never touched.
 *
 * Returns { ok: true, bytes } or { ok: false, reason, bytesRead }, where reason
 * is "too_large", "binary_body" or "stream_error" and bytesRead counts the
 * bytes received before the read was abandoned (0 if the clone failed).
 * @returns {Promise<{ ok: true, bytes: Uint8Array } | { ok: false, reason: string, bytesRead: number }>}
 */
async function readCapped(response, maxBytes) {
  let total = 0;
  // Cancelling one branch of a tee only settles once the other branch is
  // cancelled too, so cancellation here is never awaited.
  const abandon = (reader, reason) => {
    try {
      reader.cancel().catch(() => {});
    } catch {
      // A reader that cannot be cancelled is simply dropped.
    }
    return { ok: false, reason, bytesRead: total };
  };
  let reader;
  try {
    reader = response.clone().body.getReader();
  } catch {
    return { ok: false, reason: "stream_error", bytesRead: 0 };
  }
  const chunks = [];
  const head = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) return abandon(reader, "stream_error");
      total += value.byteLength;
      if (total > maxBytes) return abandon(reader, "too_large");
      if (head.length < 4) {
        for (let k = 0; k < value.length && head.length < 4; k++) head.push(value[k]);
        if (binarySignature(head)) return abandon(reader, "binary_body");
      }
      for (let k = 0; k < value.length; k++) if (isControl(value[k])) return abandon(reader, "binary_body");
      chunks.push(value);
    }
  } catch {
    return abandon(reader, "stream_error");
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

function metaLabel(label) {
  const l = label.trim().toLowerCase();
  if (!l) return null;
  if (UTF8_META.has(l)) return "utf-8";
  if (ASCII_META.has(l)) return "us-ascii";
  return "other";
}

/** The charset a <meta> start tag declares: "utf-8", "us-ascii", "other" or null. */
function metaCharset(attrs) {
  if (attrs.has("charset")) {
    const label = metaLabel(attrs.get("charset"));
    if (label) return label;
  }
  if ((attrs.get("http-equiv") ?? "").trim().toLowerCase() !== "content-type") return null;
  const m = /charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ;]+))/i.exec(attrs.get("content") ?? "");
  return m ? metaLabel(m[1] ?? m[2] ?? m[3]) : null;
}

/**
 * Charset declarations in <meta> start tags that begin in the first 1024
 * characters, following the shape of the HTML encoding prescan: comments are
 * skipped, other tags are skipped attribute-aware, and only a `charset`
 * attribute or `http-equiv="content-type"` + `content` counts. Returns
 * "other" if any declares a non-UTF-8 charset, else "us-ascii" if any
 * declares ASCII, else null. Unparseable markup counts as "other".
 */
function declaredMetaCharset(html) {
  let ascii = false;
  let i = 0;
  while (i < 1024) {
    const lt = html.indexOf("<", i);
    if (lt === -1 || lt >= 1024) break;
    if (html.startsWith("<!--", lt)) {
      const end = commentEnd(html, lt);
      if (end === -1) return "other";
      i = end;
      continue;
    }
    const next = html[lt + 1] ?? "";
    const alpha = /[a-z]/i.test(next);
    if (alpha || (next === "/" && /[a-z]/i.test(html[lt + 2] ?? ""))) {
      const tag = parseTag(html, lt);
      if (!tag) return "other";
      if (!tag.end && tag.name === "meta") {
        const label = metaCharset(tag.attrs);
        if (label === "other") return "other";
        if (label === "us-ascii") ascii = true;
      }
      i = tag.next;
      continue;
    }
    if (next === "!" || next === "/" || next === "?") {
      const close = html.indexOf(">", lt + 2);
      if (close === -1) break;
      i = close + 1;
      continue;
    }
    i = lt + 1;
  }
  return ascii ? "us-ascii" : null;
}

function mergeVary(value) {
  const tokens = (value || "").split(",").map(t => t.trim()).filter(Boolean);
  if (tokens.some(t => t === "*" || t.toLowerCase() === "user-agent")) return tokens.join(", ");
  tokens.push("User-Agent");
  return tokens.join(", ");
}

/**
 * Rewrite an approved public HTML response for a user-initiated AI reader.
 * Returns the original `response` object, unread, whenever anything is
 * ineligible, unsupported or fails.
 *
 * `options.onDecision`, when a function, is called exactly once per call,
 * synchronously before the result is returned, with a plain snapshot
 * `{ outcome, reason, bytesBefore, bytesAfter }`: outcome is "optimized",
 * "unchanged", "bypass" or "fallback" and reason is a short snake_case code.
 * The snapshot never carries body text, URLs, headers or error messages. A
 * throwing callback, or a rejected promise it returns, never affects serving.
 * @param {Request} request
 * @param {Response} response
 * @param {string[]} paths exact URL paths
 * @param {{ maxBytes?: number, minTextLength?: number, onDecision?: (decision: { outcome: string, reason: string, bytesBefore: number | null, bytesAfter: number | null }) => void }} [options]
 * @returns {Promise<Response>}
 */
export async function optimize(request, response, paths, options = {}) {
  let onDecision = null;
  let reported = false;
  const report = (outcome, reason, bytesBefore = null, bytesAfter = null) => {
    if (reported || !onDecision) return;
    reported = true;
    try {
      const ret = onDecision({ outcome, reason, bytesBefore, bytesAfter });
      if (ret != null && typeof ret.then === "function") ret.then(undefined, () => {});
    } catch {
      // Callback errors and rejected promises never affect serving.
    }
  };

  try {
    onDecision = typeof options?.onDecision === "function" ? options.onDecision : null;
    const maxBytes =
      Number.isSafeInteger(options?.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;

    const requestCheck = requestEligibility(request, paths);
    if (!requestCheck.ok) {
      report("bypass", requestCheck.reason);
      return response;
    }
    const type = inspectResponseEligibility(response, maxBytes);
    if (!type.ok) {
      report("bypass", type.reason);
      return response;
    }

    const read = await readCapped(response, maxBytes);
    if (!read.ok) {
      report("fallback", read.reason, read.bytesRead > 0 ? read.bytesRead : null, null);
      return response;
    }
    const bytes = read.bytes;
    const size = bytes.byteLength;
    if (size === 0) {
      report("fallback", "empty_body", 0, 0);
      return response;
    }
    const fallback = reason => {
      report("fallback", reason, size, size);
      return response;
    };
    const nonAscii = () => bytes.some(b => b > 0x7f);
    if (type.charset === "us-ascii" && nonAscii()) return fallback("unsupported_charset");

    let html;
    try {
      html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return fallback("invalid_utf8");
    }
    if (type.charset === null) {
      const meta = declaredMetaCharset(html);
      if (meta === "other" || (meta === "us-ascii" && nonAscii())) return fallback("unsupported_charset");
    }

    // Only the transform limits are forwarded: optimize() never passes an
    // onToken observer (or any other option) through to the tokenizer.
    const inspected = inspectHtml(html, { maxBytes, minTextLength: options?.minTextLength });
    if (inspected.html === null) return fallback(inspected.reason);
    if (!inspected.changed || inspected.html === html) {
      report("unchanged", "no_change", size, size);
      return response;
    }

    const headers = new Headers(response.headers);
    for (const name of STALE_HEADERS) headers.delete(name);
    headers.set("cache-control", "private, no-store");
    headers.set("vary", mergeVary(response.headers.get("vary")));

    const rewrittenBytes = new TextEncoder().encode(inspected.html);
    const result = new Response(rewrittenBytes, { status: 200, statusText: response.statusText, headers });
    // Release the original's buffered tee branch; the caller receives the rewrite.
    response.body?.cancel().catch(() => {});
    report("optimized", "optimized", size, rewrittenBytes.byteLength);
    return result;
  } catch {
    report("fallback", "runtime_error");
    return response;
  }
}
