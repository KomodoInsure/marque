import {
  CDN_CACHE_HEADERS, DEFAULT_MAX_BYTES, defensiveAgentOptions, inspectRequestDelivery, inspectResponseEligibility,
} from "./policy.mjs";
import { commentEnd, inspectHtml, parseTag } from "./html.mjs";
import { inspectMarkdown } from "./markdown.mjs";
import { prefersMarkdown } from "./negotiation.mjs";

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

/** Vary with User-Agent added, and Accept too when the body also depends on it. */
function mergeVary(value, includeAccept) {
  const tokens = (value || "").split(",").map(t => t.trim()).filter(Boolean);
  if (tokens.includes("*")) return tokens.join(", ");
  for (const name of includeAccept ? ["Accept", "User-Agent"] : ["User-Agent"]) {
    if (!tokens.some(t => t.toLowerCase() === name.toLowerCase())) tokens.push(name);
  }
  return tokens.join(", ");
}

// The robots and Link rules below match adapters/vercel/contracts.mjs, which
// applies them to pages built ahead of time. Core cannot import an adapter.
// Exported for adapters in this repository; not part of core/index.mjs.

/** The host names RFC 2606 sets aside so that they never resolve. */
const INVALID_HOST_RE = /(?:^|\.)invalid\.?$/;
const isWebUrl = ({ protocol, hostname }) =>
  (protocol === "http:" || protocol === "https:") && !INVALID_HOST_RE.test(hostname);

/** A Link header in parts: a target in <>, a quoted string, a separator, or the text between them. */
const LINK_PART_RE = /<[^>]*>|"(?:[^"\\]|\\.)*"|[^<",;]+|[<",;]/gs;

/**
 * Whether a Link header already names a canonical URL. As in RFC 8288, only
 * the first `rel` of an entry counts.
 * @param {unknown} linkValue
 * @returns {boolean}
 */
export function hasCanonicalLinkHeader(linkValue) {
  if (typeof linkValue !== "string") return false;
  let text = ""; // the target or parameter being read
  let hasTarget = false;
  let rel = null; // the current entry's first rel
  for (const [part] of `${linkValue},`.matchAll(LINK_PART_RE)) {
    if (part !== "," && part !== ";") {
      text += part;
      continue;
    }
    if (!hasTarget) hasTarget = /^\s*<[^>]*>\s*$/.test(text);
    else rel ??= /^\s*rel\s*=(.*)$/is.exec(text)?.[1] ?? null;
    text = "";
    if (part === ";") continue;
    const relations = (rel ?? "").trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/gs, "$1");
    if (relations.toLowerCase().split(/\s+/).includes("canonical")) return true;
    hasTarget = false;
    rel = null;
  }
  return false;
}

/**
 * @param {unknown} canonicalUrl an absolute http or https URL
 * @returns {string | null} the Link header entry for it, or null when it cannot be one
 */
export function formatCanonicalLink(canonicalUrl) {
  if (typeof canonicalUrl !== "string") return null;
  let url;
  try {
    url = new URL(canonicalUrl);
  } catch {
    return null;
  }
  if (!isWebUrl(url) || url.username !== "" || url.password !== "" || /[\s\x00-\x1f\x7f<>"]/.test(url.href)) return null;
  return `<${url.href}>; rel="canonical"`;
}

/** Robots rules that take a value after a colon. Any other name before a colon is a crawler's. */
const VALUED_ROBOTS_RULE_RE = /^(?:max-snippet|max-image-preview|max-video-preview|unavailable_after)\s*:/i;
const isCrawlerRule = rule => /^[\w.-]+\s*:/.test(rule) && !VALUED_ROBOTS_RULE_RE.test(rule);
const robotsRuleKey = rule => rule.toLowerCase().replace(/\s*:\s*/, ":");

/**
 * X-Robots-Tag with the page's own <meta name="robots"> rules added, since
 * Markdown has no place for them. Rules after "googlebot:" are for that crawler
 * alone, so the page's go in front of the first crawler name, and those after
 * it are neither changed nor applied to anyone else. Among the general rules a
 * restriction wins over a permission, whichever of the two sources states it.
 * @param {string | null | undefined} existingHeader
 * @param {string[] | null | undefined} metaDirectives
 * @returns {string | null} null for no header at all
 */
export function mergeRobotsTag(existingHeader, metaDirectives) {
  const pageRules = (metaDirectives ?? []).map(rule => rule.trim()).filter(Boolean);
  if (pageRules.length === 0) return existingHeader || null;
  const rules = (existingHeader || "").split(",").map(rule => rule.trim()).filter(Boolean);
  const crawlerAt = rules.findIndex(isCrawlerRule);
  const forCrawlers = crawlerAt === -1 ? [] : rules.splice(crawlerAt);
  const general = new Map(); // by key, each rule as it was first stated
  for (const rule of [...rules, ...pageRules]) {
    const key = robotsRuleKey(rule);
    if (!general.has(key)) general.set(key, rule);
  }
  const contradicted = []; // "all" means "index, follow", so either restriction contradicts it
  if (general.has("none") || general.has("noindex")) contradicted.push("index", "all");
  if (general.has("none") || general.has("nofollow")) contradicted.push("follow", "all");
  for (const key of contradicted) general.delete(key);
  return [...general.values(), ...forCrawlers].join(", ");
}

/** Headers that carry what the page said in its <head> and Markdown cannot. */
function setHeadHeaders(headers, md) {
  const directives = md.robotsDirectives ?? (md.robots ?? "").split(",").map(t => t.trim()).filter(Boolean);
  const robotsTag = mergeRobotsTag(headers.get("x-robots-tag"), directives);
  if (robotsTag !== null) headers.set("x-robots-tag", robotsTag);

  const existingLink = headers.get("link");
  if (md.ambiguousCanonical || !md.canonical || hasCanonicalLinkHeader(existingLink)) return;
  const link = formatCanonicalLink(md.canonical);
  if (link !== null) headers.set("link", existingLink ? `${existingLink}, ${link}` : link);
}

/**
 * Rewrite an approved public HTML response for a user-initiated AI reader, or
 * for any client that asks for Markdown when `options.markdownByAccept` is on.
 * Returns the original `response` object, unread, whenever anything is
 * ineligible, unsupported or fails.
 *
 * `options.onDecision`, when a function, is called exactly once per call,
 * synchronously before the result is returned, with a plain snapshot
 * `{ outcome, reason, bytesBefore, bytesAfter }`: outcome is "optimized",
 * "unchanged", "bypass" or "fallback" and reason is a short snake_case code.
 * The snapshot never carries body text, URLs, headers or error messages. A
 * throwing callback, or a rejected promise it returns, never affects serving.
 *
 * `options.markdown === true` serves Markdown instead of compact HTML when the
 * request's Accept header prefers it and the Markdown is smaller. Eligibility
 * is unchanged. Every rewrite then varies on Accept as well, and the snapshot
 * gains `format`: "markdown", "html" or, when nothing was rewritten, null.
 *
 * `options.markdownByAccept === true`, together with `markdown: true`, extends
 * Markdown to clients that are not readers but prefer it in Accept. They get
 * Markdown or the original page, never compact HTML. See
 * inspectRequestDelivery() for who is excluded, and for the optional evidence
 * `host`, `verifiedSignature` and `verifySignature`.
 *
 * `options.url` is the page's public URL, used only for Markdown: it is named
 * as the source and resolves relative links. It defaults to `request.url`. An
 * adapter whose request names a private origin passes the public URL, or null
 * for no source line and root-relative links. An invalid value acts like null.
 *
 * `options.onProcessingStart`, when a function, is called without arguments at
 * most once, after the whole body has been read and before any work on it, so
 * a caller can time that work without the download. It is not called on a
 * bypass, a failed read or an empty body. Its errors never affect serving.
 *
 * `options.onOriginalHtml`, when a function, is called with the original page's
 * decoded text at most once, just before a compact HTML result is returned. An
 * adapter that converts that result to Markdown itself passes the text on to
 * htmlToMarkdown() as `originalHtml`. Its errors never affect serving.
 * @param {Request} request
 * @param {Response} response
 * @param {string[]} paths exact URL paths
 * @param {{ maxBytes?: number, minTextLength?: number, markdown?: boolean, markdownByAccept?: boolean, url?: string | URL | null, onProcessingStart?: () => void, onOriginalHtml?: (html: string) => void, onDecision?: (decision: { outcome: string, reason: string, bytesBefore: number | null, bytesAfter: number | null, format?: "markdown" | "html" | null }) => void } & { host?: object, verifiedSignature?: object, verifySignature?: (request: Request) => object | null | undefined }} [options]
 * @returns {Promise<Response>}
 */
export async function optimize(request, response, paths, options = {}) {
  let onDecision = null;
  let reported = false;
  let markdownEnabled = false;
  const report = (outcome, reason, bytesBefore = null, bytesAfter = null, format = null) => {
    if (reported || !onDecision) return;
    reported = true;
    try {
      const decision = { outcome, reason, bytesBefore, bytesAfter };
      if (markdownEnabled) decision.format = format;
      const ret = onDecision(decision);
      if (ret != null && typeof ret.then === "function") ret.then(undefined, () => {});
    } catch {
      // Callback errors and rejected promises never affect serving.
    }
  };

  try {
    onDecision = typeof options?.onDecision === "function" ? options.onDecision : null;
    const onProcessingStart = typeof options?.onProcessingStart === "function" ? options.onProcessingStart : null;
    markdownEnabled = options?.markdown === true;
    const markdownByAccept = markdownEnabled && options?.markdownByAccept === true;
    const maxBytes =
      Number.isSafeInteger(options?.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;

    const delivery = inspectRequestDelivery(request, paths, {
      ...defensiveAgentOptions(options), markdown: markdownEnabled, markdownByAccept,
    });
    if (!delivery.ok) {
      report("bypass", delivery.reason);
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
    if (onProcessingStart) {
      try {
        const ret = onProcessingStart();
        if (ret != null && typeof ret.then === "function") ret.then(undefined, () => {});
      } catch {
        // Callback errors and rejected promises never affect serving.
      }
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
    // null when there is nothing to remove, or when this client may not have it.
    const compactBytes = delivery.allowCompactHtml && inspected.changed && inspected.html !== html
      ? new TextEncoder().encode(inspected.html) : null;

    // Build the rewrite first, so that anything that throws leaves the original
    // unread, then release the original's buffered tee branch.
    const rewrite = (body, format, md = null) => {
      const headers = new Headers(response.headers);
      for (const name of STALE_HEADERS) headers.delete(name);
      headers.set("cache-control", "private, no-store");
      headers.set("vary", mergeVary(response.headers.get("vary"), markdownEnabled));
      if (format === "markdown") {
        headers.set("content-type", "text/markdown; charset=utf-8");
        // Markdown can quote markup as text; it must never be sniffed as HTML.
        headers.set("x-content-type-options", "nosniff");
        setHeadHeaders(headers, md);
      }
      const result = new Response(body, { status: 200, statusText: response.statusText, headers });
      response.body?.cancel().catch(() => {});
      report("optimized", "optimized", size, body.byteLength, format);
      return result;
    };

    if (markdownEnabled && delivery.allowMarkdown && prefersMarkdown(request.headers.get("accept"))) {
      const pageUrl = options?.url;
      const url = pageUrl === undefined ? request.url : (pageUrl ?? undefined);
      const md = inspectMarkdown(inspected.html, { url, maxBytes, minTextLength: options?.minTextLength, originalHtml: html });
      if (md.markdown !== null) {
        const mdBytes = new TextEncoder().encode(md.markdown);
        // Markdown is served only when it is the smallest version that this
        // client may have.
        const limit = compactBytes !== null ? Math.min(size, compactBytes.byteLength) : size;
        if (mdBytes.byteLength < limit) return rewrite(mdBytes, "markdown", md);
      } else if (!delivery.allowCompactHtml) {
        return fallback("markdown_unavailable");
      }
    }

    if (!delivery.allowCompactHtml || compactBytes === null) {
      report("unchanged", "no_change", size, size);
      return response;
    }
    const onOriginalHtml = options?.onOriginalHtml;
    if (typeof onOriginalHtml === "function") {
      try {
        const ret = onOriginalHtml(html);
        if (ret != null && typeof ret.then === "function") ret.then(undefined, () => {});
      } catch {
        // Callback errors and rejected promises never affect serving.
      }
    }
    return rewrite(compactBytes, "html");
  } catch {
    report("fallback", "runtime_error");
    return response;
  }
}
