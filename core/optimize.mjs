import { CDN_CACHE_HEADERS, DEFAULT_MAX_BYTES, responseEligibility, shouldOptimize } from "./policy.mjs";
import { commentEnd, parseTag, transformHtml } from "./html.mjs";

// Validators, digests, encodings and shared-cache lifetimes that no longer
// describe the rewritten body.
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
 * Read at most maxBytes from a clone of the response. Returns null when the
 * body is larger, cannot be read, or is plainly not decoded text: every chunk
 * is checked as it arrives (control bytes, and the leading gzip/zstd/UTF-16
 * signatures even when split across chunks), so an undecoded stream is
 * abandoned on its first chunk instead of being buffered up to maxBytes.
 * The original response is never touched.
 */
async function readCapped(response, maxBytes) {
  // Cancelling one branch of a tee only settles once the other branch is
  // cancelled too, so cancellation here is never awaited.
  const abandon = reader => {
    reader.cancel().catch(() => {});
    return null;
  };
  let reader;
  try {
    reader = response.clone().body.getReader();
  } catch {
    return null;
  }
  const chunks = [];
  const head = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) return abandon(reader);
      total += value.byteLength;
      if (total > maxBytes) return abandon(reader);
      if (head.length < 4) {
        for (let k = 0; k < value.length && head.length < 4; k++) head.push(value[k]);
        if (binarySignature(head)) return abandon(reader);
      }
      for (let k = 0; k < value.length; k++) if (isControl(value[k])) return abandon(reader);
      chunks.push(value);
    }
  } catch {
    return abandon(reader);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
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
 * @param {Request} request
 * @param {Response} response
 * @param {string[]} paths exact URL paths
 * @param {{ maxBytes?: number, minTextLength?: number }} [options]
 * @returns {Promise<Response>}
 */
export async function optimize(request, response, paths, options = {}) {
  try {
    const maxBytes =
      Number.isSafeInteger(options?.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
    if (!shouldOptimize(request, paths)) return response;
    const type = responseEligibility(response, maxBytes);
    if (!type) return response;

    const bytes = await readCapped(response, maxBytes);
    if (!bytes || bytes.length === 0) return response;
    const nonAscii = () => bytes.some(b => b > 0x7f);
    if (type.charset === "us-ascii" && nonAscii()) return response;

    let html;
    try {
      html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return response;
    }
    if (type.charset === null) {
      const meta = declaredMetaCharset(html);
      if (meta === "other" || (meta === "us-ascii" && nonAscii())) return response;
    }

    const rewritten = transformHtml(html, { ...options, maxBytes });
    if (rewritten === null || rewritten === html) return response;

    const headers = new Headers(response.headers);
    for (const name of STALE_HEADERS) headers.delete(name);
    headers.set("cache-control", "private, no-store");
    headers.set("vary", mergeVary(response.headers.get("vary")));

    const result = new Response(rewritten, { status: 200, statusText: response.statusText, headers });
    // Release the original's buffered tee branch; the caller receives the rewrite.
    response.body?.cancel().catch(() => {});
    return result;
  } catch {
    return response;
  }
}
