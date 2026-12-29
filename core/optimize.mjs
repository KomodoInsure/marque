import {
  CDN_CACHE_HEADERS, DEFAULT_MAX_BYTES, defensiveAgentOptions, inspectRequestDelivery, inspectResponseEligibility,
} from "./policy.mjs";
import { declaredStatus, extractActionsWithTimer, projectHtmlActions, renderActions, selectDeclaredActions } from "./actions.mjs";
import { declaredMetaCharset, inspectHtml, optimizeHtml as compactHtml } from "./html.mjs";
import { convertPage } from "./markdown.mjs";
import { prefersMarkdown, rejectsMarkdown } from "./negotiation.mjs";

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
 * the first `rel` of an entry counts. Also true for a header with a "<" or
 * quote that is never closed: nothing can be read, or safely added, after that.
 * @param {unknown} linkValue
 * @returns {boolean}
 */
export function hasCanonicalLinkHeader(linkValue) {
  if (typeof linkValue !== "string") return false;
  let text = ""; // the target or parameter being read
  let hasTarget = false;
  let rel = null; // the current entry's first rel
  for (const [part] of `${linkValue},`.matchAll(LINK_PART_RE)) {
    if (part === "<" || part === '"') return true; // unclosed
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

/** Call an observer. Its errors and rejected promises never affect serving. */
function notify(callback, ...args) {
  if (typeof callback !== "function") return;
  try {
    const ret = callback(...args);
    if (ret != null && typeof ret.then === "function") ret.then(undefined, () => {});
  } catch {
    // Ignored, see above.
  }
}
const isConfigured = actions => actions !== undefined && actions !== null;
const NOT_CONFIGURED = Object.freeze({ ...declaredStatus("not_configured"), format: null });
/** What became of declared actions that are not in the page after all. */
const without = (diagnostic, reason) => ({
  ...declaredStatus(reason, { configured: diagnostic.configured, skippedDuplicate: diagnostic.skippedDuplicate }), format: null,
});
const utf8 = s => new TextEncoder().encode(s);

// Use the declarations in the final rewrite. Re-reading the configuration
// here could pick up a different URL, a native duplicate or a later mutation.
function notifyDelivery(delivered, format, onActionDelivery, onActionText) {
  if (!delivered?.appliedEndpoints.length) return;
  if (typeof onActionDelivery === "function") {
    for (const endpoint of delivered.appliedEndpoints) notify(onActionDelivery, { endpoint, format });
  }
  if (typeof onActionText === "function") {
    notify(() => {
      const text = renderActions(delivered.appliedActions);
      return onActionText({ text, bytes: utf8(text).byteLength, format });
    });
  }
}

/** Whole microseconds, at least 1 for any time that passed, or null, never 0, when none did or it is unknown (NaN). */
const wholeMicroseconds = ms => {
  if (!(ms > 0)) return null;
  const us = Math.max(1, Math.round(ms * 1000));
  return Number.isSafeInteger(us) ? us : null;
};
const NO_TIMINGS = Object.freeze({ compactUs: null, cssUs: null, actionsUs: null, markdownUs: null });

/**
 * The stopwatch behind `options.onTimings`, or null without a monotonic clock. While
 * `run(stage, work)` runs inside another stage, that one is paused, so no time counts
 * twice. A stage that runs again adds to its time. One bad reading (not a finite
 * number, or earlier than the last) makes the time of the stage it bounds NaN for good.
 */
function createStageTimer() {
  let clock;
  try {
    clock = globalThis.performance;
    if (typeof clock?.now !== "function") return null;
  } catch {
    return null;
  }
  const readClock = () => {
    try {
      const ms = clock.now();
      return Number.isFinite(ms) ? ms : NaN;
    } catch {
      return NaN;
    }
  };
  const totalMs = { compact: 0, css: 0, actions: 0, markdown: 0 };
  const addSegment = ({ stage, sinceMs }, untilMs) => {
    totalMs[stage] += untilMs >= sinceMs ? untilMs - sinceMs : NaN;
  };
  let active = null; // the stage whose time is running, as { stage, sinceMs }
  return {
    run(stage, work) {
      const outer = active;
      const startedMs = readClock();
      if (outer !== null) addSegment(outer, startedMs);
      active = { stage, sinceMs: startedMs };
      try {
        return work();
      } finally {
        const endedMs = readClock();
        addSegment(active, endedMs);
        active = outer;
        if (outer !== null) outer.sinceMs = endedMs;
      }
    },
    snapshot: () => ({
      compactUs: wholeMicroseconds(totalMs.compact),
      cssUs: wholeMicroseconds(totalMs.css),
      actionsUs: wholeMicroseconds(totalMs.actions),
      markdownUs: wholeMicroseconds(totalMs.markdown),
    }),
  };
}

/**
 * Remove page weight from an approved public HTML page, as html.mjs describes, and
 * with `options.actions` add the actions declared for the page: a list, or
 * prepareActions()'s result. They need `options.url`, the page's public URL, and
 * are left out when the page would not be smaller than `html` or they cannot be
 * added safely. `options.path` defaults to the URL's path. `options.onActions` is
 * called once with what became of them, and `options.onActionDelivery` once for
 * each action added. `options.onActionText` receives those actions together,
 * always with format "html", see optimize().
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number, pruneResponsiveHidden?: boolean, actions?: object[] | object | null, url?: string | URL, path?: string, onActions?: (result: object) => void, onActionDelivery?: (delivery: { endpoint: string, format: "html" }) => void, onActionText?: (delivery: { text: string, bytes: number, format: "html" }) => void }} [options]
 * @returns {string}
 */
export function optimizeHtml(html, options) {
  const actions = options?.actions;
  if (!isConfigured(actions)) {
    const result = compactHtml(html, options);
    if (options?.onActions) notify(options.onActions, { ...NOT_CONFIGURED });
    return result;
  }
  const { maxBytes, minTextLength, pruneResponsiveHidden, url, path, onActions, onActionDelivery, onActionText } = options;
  const inspected = inspectHtml(html, { maxBytes, minTextLength, pruneResponsiveHidden });
  let result = inspected.html ?? html;
  let diagnostic;
  let delivered = null;
  if (inspected.html === null) diagnostic = without(NOT_CONFIGURED, "page_fallback");
  else {
    const originalBytes = inspected.changed ? utf8(html).byteLength : undefined;
    const projected = projectHtmlActions(result, {
      originalHtml: html, actions, url, path, maxBytes,
      maxOutputBytes: inspected.changed ? originalBytes - 1 : undefined,
    });
    diagnostic = projected.diagnostic;
    if (projected.changed && !inspected.changed) diagnostic = without(diagnostic, "no_change");
    else if (projected.changed && utf8(projected.html).byteLength >= originalBytes) diagnostic = without(diagnostic, "over_budget");
    else {
      result = projected.html;
      delivered = projected;
    }
  }
  notify(onActions, diagnostic);
  notifyDelivery(delivered, "html", onActionDelivery, onActionText);
  return result;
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
 * request's Accept header prefers it and the Markdown is smaller, or is the only
 * one of the two with declared actions (see `options.actions`). Eligibility
 * is unchanged. Every rewrite then varies on Accept as well, and the snapshot
 * gains `format`: "markdown", "html" or, when nothing was rewritten, null.
 * A Markdown response with a notice about visible forms also reports
 * `omittedForms`, a count only. No names, addresses or values are reported.
 *
 * `options.markdownForReaders === true`, together with `markdown: true`, serves
 * Markdown directly to the three named readers (`delivery.mode === "reader"`)
 * even when their Accept header does not prefer `text/markdown`, unless Accept
 * explicitly refuses Markdown (`q=0`) or is malformed (fail closed to compact
 * HTML). It never applies to browsers, crawlers or unnamed `markdownByAccept`
 * clients.
 *
 * `options.markdownByAccept === true`, together with `markdown: true`, extends
 * Markdown to clients that are not readers but prefer it in Accept. They get
 * Markdown or the original page, never compact HTML. See
 * inspectRequestDelivery() for who is excluded, and for the optional evidence
 * `host`, `verifiedSignature` and `verifySignature`.
 *
 * Set `options.url` to the page's public URL to add declared actions in either
 * format. Markdown also uses it for the source line and relative links. For
 * those two purposes alone it defaults to `request.url`. If the request names
 * a private origin, pass the public URL or null. A null or invalid value omits
 * declared actions and the source line and keeps links root-relative.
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
 *
 * `options.actions`, when not undefined or null, are actions the site's operator
 * declares: a list, or better prepareActions()'s result, which is checked once.
 * Those for the requested path are added to whatever rewrite is served. They need
 * `options.url`, never derived from the request. When they cannot be added, or the
 * page would then not be smaller than the original, the page is served as it is
 * without them. Markdown without them never replaces compact HTML that has them.
 * Markdown that has them, when compact HTML cannot, only has to be smaller than
 * the original.
 *
 * `options.onActions`, when a function, is called exactly once, synchronously
 * before the result is returned, with a plain snapshot of codes and counts:
 * `{ status, reason, format, configured, applied, skippedDuplicate, bytesAdded }`.
 * status is "applied", "skipped" or "none", and format is that of the rewrite that
 * has the actions. When the page's own forms already covered some of them, the
 * reason for "applied" is "applied_partial". Its errors never affect serving.
 *
 * `options.onActionDelivery`, when a function, is called after both of these, once
 * for each declared action that the returned rewrite has, in configured order, with
 * a new `{ endpoint, format }`: the root-relative path exactly as configured, and
 * "html" or "markdown", also when `markdown` is off. It is never called for the
 * page's own forms, nor for an action left to one of them or not added. An error in
 * one call affects neither serving nor the calls for the other actions.
 *
 * `options.onActionText` receives the same added actions together after
 * `onActionDelivery`, only when at least one was delivered. Its `text` is a
 * complete Markdown section for a reader to keep alongside a summary, `bytes`
 * its UTF-8 length and `format` the format of the served page. This is public
 * content, including URLs and values. Keep it separate from analytics.
 *
 * `options.onTimings`, when a function, is called exactly once, synchronously and
 * after all of these, with a new `{ compactUs, cssUs, actionsUs, markdownUs }`: how
 * long each stage of Marque's own work took, by performance.now(). Each is a whole
 * number of microseconds from 1, or null, never 0, for a stage that did not run or
 * whose time is not known. No time is in two of them, and a stage that a limit or a
 * fallback cut short still counts. Without it the clock is never read. Its errors
 * never affect serving.
 * @param {Request} request
 * @param {Response} response
 * @param {string[]} paths exact URL paths
 * @param {{ maxBytes?: number, minTextLength?: number, pruneResponsiveHidden?: boolean, markdown?: boolean, markdownForReaders?: boolean, markdownByAccept?: boolean, url?: string | URL | null, onProcessingStart?: () => void, onOriginalHtml?: (html: string) => void, actions?: object[] | object | null, onActions?: (result: object) => void, onActionDelivery?: (delivery: { endpoint: string, format: "markdown" | "html" }) => void, onActionText?: (delivery: { text: string, bytes: number, format: "markdown" | "html" }) => void, onTimings?: (timings: { compactUs: number | null, cssUs: number | null, actionsUs: number | null, markdownUs: number | null }) => void, onDecision?: (decision: { outcome: string, reason: string, bytesBefore: number | null, bytesAfter: number | null, format?: "markdown" | "html" | null, omittedForms?: number }) => void } & { host?: object, verifiedSignature?: object, verifySignature?: (request: Request) => object | null | undefined }} [options]
 * @returns {Promise<Response>}
 */
export async function optimize(request, response, paths, options = {}) {
  let onDecision = null;
  let onActions = null;
  let onActionDelivery = null;
  let onActionText = null;
  let onTimings = null;
  let timer = null; // for onTimings only, from the first stage on
  let reported = false;
  let markdownEnabled = false;
  let actions = null; // the declared actions, or null
  let stage = "request_bypass"; // why declared actions are skipped when nothing is served from here on
  let declared = null; // what became of them, once the page is read
  const report = (outcome, reason, bytesBefore = null, bytesAfter = null, format = null, delivered = null, omittedForms = 0) => {
    if (reported) return;
    reported = true;
    if (onDecision) {
      const decision = { outcome, reason, bytesBefore, bytesAfter };
      if (markdownEnabled) decision.format = format;
      if (format === "markdown" && omittedForms > 0) decision.omittedForms = omittedForms;
      notify(onDecision, decision);
    }
    if (onActions) {
      if (actions === null) declared = { ...NOT_CONFIGURED };
      else if (declared === null || (outcome !== "optimized" && declared.applied > 0)) declared = without(declared ?? NOT_CONFIGURED, stage);
      notify(onActions, declared);
    }
    if (outcome === "optimized") notifyDelivery(delivered, format, onActionDelivery, onActionText);
    if (onTimings) notify(onTimings, timer?.snapshot() ?? { ...NO_TIMINGS });
  };

  try {
    onDecision = typeof options?.onDecision === "function" ? options.onDecision : null;
    onActions = typeof options?.onActions === "function" ? options.onActions : null;
    onActionDelivery = typeof options?.onActionDelivery === "function" ? options.onActionDelivery : null;
    onActionText = options?.onActionText;
    onTimings = typeof options?.onTimings === "function" ? options.onTimings : null;
    actions = options?.actions ?? null;
    const onProcessingStart = typeof options?.onProcessingStart === "function" ? options.onProcessingStart : null;
    markdownEnabled = options?.markdown === true;
    const markdownForReaders = markdownEnabled && options?.markdownForReaders === true;
    const markdownByAccept = markdownEnabled && options?.markdownByAccept === true;
    const maxBytes =
      Number.isSafeInteger(options?.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;

    const delivery = inspectRequestDelivery(request, paths, {
      ...defensiveAgentOptions(options), markdown: markdownEnabled, markdownForReaders, markdownByAccept,
    });
    if (!delivery.ok) {
      report("bypass", delivery.reason);
      return response;
    }
    stage = "response_bypass";
    const type = inspectResponseEligibility(response, maxBytes);
    if (!type.ok) {
      report("bypass", type.reason);
      return response;
    }

    stage = "page_fallback";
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
    notify(onProcessingStart);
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
    let { charset } = type;
    if (charset === null) {
      const meta = declaredMetaCharset(html);
      charset = meta;
      if (meta === "other" || (meta === "us-ascii" && nonAscii())) return fallback("unsupported_charset");
    }

    const pruneResponsiveHidden = options?.pruneResponsiveHidden;
    if (onTimings) timer = createStageTimer();
    let inspected;
    let compactBytes = null; // when there is nothing to remove, or when this client may not have it
    const compact = () => {
      // Only the transform limits are forwarded: optimize() never passes an
      // onToken observer (or any other option) through to the tokenizer.
      inspected = inspectHtml(html, { maxBytes, minTextLength: options?.minTextLength, pruneResponsiveHidden });
      const isRewritten = inspected.html !== null && inspected.changed && inspected.html !== html;
      if (isRewritten && delivery.allowCompactHtml) compactBytes = utf8(inspected.html);
    };
    if (timer === null) compact();
    else timer.run("compact", compact);
    if (inspected.html === null) return fallback(inspected.reason);

    // Declared actions go into the compact HTML when it stays smaller than the original.
    let selected = null; // set while they may still be added
    let htmlDelivery = null;
    let readNative; // the page's own forms, read at most once for both formats
    if (actions !== null) {
      const addActions = () => {
        const path = new URL(request.url).pathname;
        selected = selectDeclaredActions({ actions, path, url: options.url });
        // A page that is itself rewritten is no place to send a form, whichever way the list was checked.
        if (selected.declared.some(({ endpoint }) => paths.includes(endpoint))) selected.reason = "invalid_actions";
        const { reason } = selected;
        declared = { ...declaredStatus(reason ?? "no_change", { configured: selected.declared.length }), format: null };
        if (reason !== null) selected = null;
        else {
          let native = null;
          readNative = () => (native ??= extractActionsWithTimer(html, { url: selected.url.href, maxBytes }, timer));
        }
        if (selected !== null && compactBytes !== null) {
          const projected = projectHtmlActions(inspected.html, {
            originalHtml: html, actions: selected.actions, url: selected.url, path, maxBytes, maxOutputBytes: size - 1, charset: charset ?? "utf-8",
          }, readNative);
          const projectedBytes = projected.changed ? utf8(projected.html) : null;
          const isTooLarge = projectedBytes !== null && projectedBytes.byteLength >= size;
          declared = isTooLarge ? without(projected.diagnostic, "over_budget") : projected.diagnostic;
          if (declared.applied > 0) {
            compactBytes = projectedBytes;
            htmlDelivery = projected;
          }
        }
      };
      if (timer === null) addActions();
      else timer.run("actions", addActions);
    }

    // Build the rewrite first, so that anything that throws leaves the original
    // unread, then release the original's buffered tee branch.
    const rewrite = (body, format, projection) => {
      const headers = new Headers(response.headers);
      for (const name of STALE_HEADERS) headers.delete(name);
      headers.set("cache-control", "private, no-store");
      headers.set("vary", mergeVary(response.headers.get("vary"), markdownEnabled));
      if (format === "markdown") {
        headers.set("content-type", "text/markdown; charset=utf-8");
        // Markdown can quote markup as text; it must never be sniffed as HTML.
        headers.set("x-content-type-options", "nosniff");
        setHeadHeaders(headers, projection);
      }
      const result = new Response(body, { status: 200, statusText: response.statusText, headers });
      response.body?.cancel().catch(() => {});
      report("optimized", "optimized", size, body.byteLength, format, projection, projection?.omittedForms);
      return result;
    };

    const accept = request.headers.get("accept");
    const tryMarkdown = delivery.mode === "reader" && markdownForReaders
      ? !rejectsMarkdown(accept)
      : prefersMarkdown(accept);
    if (markdownEnabled && delivery.allowMarkdown && tryMarkdown) {
      const pageUrl = options?.url;
      const url = pageUrl === undefined ? request.url : (pageUrl ?? undefined);
      const mdOptions = { url, maxBytes, minTextLength: options?.minTextLength, pruneResponsiveHidden, originalHtml: html };
      const htmlHasActions = declared !== null && declared.applied > 0;
      // Markdown is served only when it is the smallest version that this
      // client may have, and never in place of HTML with actions it lacks.
      // When only the Markdown has them, it need not be smaller than that HTML.
      const choose = (md, result) => {
        const mdHasActions = result?.applied > 0;
        if (md.markdown === null || (htmlHasActions && !mdHasActions)) return null;
        const onlyMdHasActions = mdHasActions && !htmlHasActions;
        const limit = compactBytes !== null && !onlyMdHasActions ? Math.min(size, compactBytes.byteLength) : size;
        const mdBytes = utf8(md.markdown);
        if (mdBytes.byteLength >= limit) return null;
        if (result) declared = { ...result, format: mdHasActions ? "markdown" : null };
        return { md, mdBytes };
      };
      let isUnavailable = false;
      const convert = () => {
        const md = convertPage(inspected.html, selected ? { ...mdOptions, actions: selected.actions, path: selected.path } : mdOptions, readNative, timer);
        const result = md.declaredActions ?? null;
        const chosen = choose(md, result);
        if (chosen) return chosen;
        // Without compact HTML, what kept them out of the Markdown is the reason.
        if (result?.applied === 0 && declared.reason === "no_change") declared = { ...result, format: null };
        isUnavailable = md.markdown === null;
        if (isUnavailable || !(result?.applied > 0) || htmlHasActions) return null;
        return choose(convertPage(inspected.html, mdOptions, readNative, timer), without(result, "over_budget"));
      };
      const chosen = timer === null ? convert() : timer.run("markdown", convert);
      if (chosen) return rewrite(chosen.mdBytes, "markdown", chosen.md);
      if (isUnavailable && !delivery.allowCompactHtml) return fallback("markdown_unavailable");
    }

    if (!delivery.allowCompactHtml || compactBytes === null) {
      report("unchanged", "no_change", size, size);
      return response;
    }
    notify(options?.onOriginalHtml, html);
    return rewrite(compactBytes, "html", htmlDelivery);
  } catch {
    report("fallback", "runtime_error");
    return response;
  }
}
