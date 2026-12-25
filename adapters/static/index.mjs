// Marque static adapter: build-time variants for prebuilt public pages.
//
// The HTML transform, the Markdown conversion and every eligibility rule come
// from core/. This file only decides which files to write, which to prune, and
// which file a request should be served, and optionally reports what it served
// (analytics/; request time only, never during a build). Node 22+, no dependencies, no network.
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createActionExposureRecorder, createAnalyticsCollector, isReasonForResult } from "../../analytics/index.mjs";
import {
  admitDeclaredActions, compareActionContracts, parseMarkdownActions, selectDeclaredActions, toDeclaredActionContracts,
} from "../../core/actions.mjs";
import { inspectHtml } from "../../core/html.mjs";
import { extractActions, inspectRequestDelivery, isReader, optimize, optimizeHtml, prepareActions } from "../../core/index.mjs";
import { htmlToMarkdown as coreHtmlToMarkdown, inspectMarkdown } from "../../core/markdown.mjs";
import { prefersMarkdown as corePrefersMarkdown } from "../../core/negotiation.mjs";
import { formatCanonicalLink, mergeRobotsTag } from "../../core/optimize.mjs";

export const DEFAULT_OUT_DIR = "_marque";

// Static server rules can't parse Cache-Control directives, so the snippets fall
// back on any request Cache-Control. selectVariant does the same so that it stays
// the executable spec for nginx.conf and Caddyfile.
export const COARSE_HEADERS = Object.freeze(["cache-control"]);

// Conditional requests revalidate a copy the client already holds. A variant has
// no validators (no ETag, no Last-Modified), so the only copy a conditional can
// refer to is the original: let the original page answer it. Real nginx and
// Caddy otherwise answer `If-None-Match: *` with 304 and `If-Match` with 412
// against the variant file.
export const CONDITIONAL_HEADERS = Object.freeze([
  "if-match",
  "if-none-match",
  "if-modified-since",
  "if-unmodified-since",
]);

const VARIANT_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "private, no-store",
  vary: "Accept-Encoding, User-Agent",
  "x-robots-tag": "noindex",
  "x-content-type-options": "nosniff",
});

// With Markdown on, one URL has two variants, so Accept picks between them too.
const NEGOTIATED_HTML_HEADERS = Object.freeze({ ...VARIANT_HEADERS, vary: "Accept-Encoding, User-Agent, Accept" });
const MARKDOWN_HEADERS = Object.freeze({ ...NEGOTIATED_HTML_HEADERS, "content-type": "text/markdown; charset=utf-8" });

// The only headers a page's own <head> can add to its Markdown.
const PAGE_HEADER_NAMES = Object.freeze(["x-robots-tag", "link"]);

// Synthetic request used only to ask core whether a fetched page may be rewritten.
const PROBE_UA = "Claude-User/1.0 (marque-static-build)";
const BUILD_UA = "Marque-Static-Build/1.0";
const PROBE_ORIGIN = "https://marque.invalid";

/**
 * True for an exact, absolute URL path that may be enrolled: no query, fragment,
 * dot segments, backslashes, control characters or the reserved variant prefix.
 * @param {unknown} p
 */
export function isEnrollablePath(p) {
  if (typeof p !== "string" || !p.startsWith("/") || p.length > 1024) return false;
  if (/[?#\\\u0000-\u001f\u007f]/.test(p) || p.includes("//")) return false;
  const segments = p.split("/").slice(1);
  if (segments.some(s => s === "." || s === "..")) return false;
  if (p !== "/" && p.endsWith("/")) return false;
  // Case-insensitive: on macOS/Windows filesystems /_MARQUE/ is the same folder.
  if (segments[0].toLowerCase() === DEFAULT_OUT_DIR) return false;
  return true;
}

/** "/pricing" -> "/_marque/pricing/index.html"; "/" -> "/_marque/index.html". */
export function variantPath(p, outDir = DEFAULT_OUT_DIR) {
  return p === "/" ? `/${outDir}/index.html` : `/${outDir}${p}/index.html`;
}

/** "/pricing" -> "/_marque/pricing/index.md"; "/" -> "/_marque/index.md". */
export function markdownVariantPath(p, outDir = DEFAULT_OUT_DIR) {
  return p === "/" ? `/${outDir}/index.md` : `/${outDir}${p}/index.md`;
}

/**
 * Whether this request asks for Markdown. Core owns the Accept rules. When an
 * override is not a function, throws or gives no clear yes, the answer is HTML.
 */
function wantsMarkdown(request, options) {
  if (options?.markdown !== true) return false;
  const prefers = options.prefersMarkdown ?? corePrefersMarkdown;
  if (typeof prefers !== "function") return false;
  try {
    return prefers(request.headers.get("accept")) === true;
  } catch {
    return false;
  }
}

/** The `verifySignature` callback, asked at most once: a replay-protected check refuses the second time. */
function verifyOnce(evidence, verifySignature) {
  let asked = false;
  let identity;
  return request => {
    if (!asked) {
      asked = true; // also when it throws, which core counts as no answer
      identity = Reflect.apply(verifySignature, evidence, [request]);
    }
    return identity;
  };
}

// The trusted evidence core's classifyAgent() takes, and all that is kept of a hook's answer.
const EVIDENCE_KEYS = Object.freeze(["host", "verifiedSignature", "verifySignature", "clientIp", "ipRanges"]);

/**
 * The `getAgentEvidence` option as a function that never throws and asks the
 * operator's hook once per request, so selection and analytics see one answer:
 * an object of EVIDENCE_KEYS, or null when the hook threw or returned a promise.
 * A `verifySignature` in it runs when first needed, and once per request too.
 * Undefined without a hook: Node knows nothing about a client beyond headers
 * anyone can send, so there is no default and no header is ever used instead.
 */
function evidenceSource(getAgentEvidence) {
  if (typeof getAgentEvidence !== "function") return undefined;
  const answers = new WeakMap();
  const ask = request => {
    try {
      const evidence = getAgentEvidence(request);
      if (typeof evidence?.then === "function") {
        Promise.resolve(evidence).catch(() => {});
        return null;
      }
      const kept = Object.fromEntries(EVIDENCE_KEYS.map(key => [key, evidence?.[key]]).filter(([, value]) => value !== undefined));
      if (typeof kept.verifySignature === "function") kept.verifySignature = verifyOnce(evidence, kept.verifySignature);
      return kept;
    } catch {
      return null;
    }
  };
  return request => {
    if (!answers.has(request)) answers.set(request, ask(request));
    return answers.get(request);
  };
}

/**
 * Core's delivery decision. `markdownByAccept` reaches core only when `markdown`
 * is on too. The operator's evidence always does: core uses it only to turn a
 * request down, such as a crawler that calls itself a reader.
 *
 * Without either, core is asked exactly as it was before these options existed.
 * The same goes for a failed evidence hook: nobody knows who is asking, so only
 * the named readers qualify.
 */
function inspectWith(request, paths, options) {
  const byAccept = options?.markdown === true && options.markdownByAccept === true;
  if (!byAccept) {
    const decision = inspectRequestDelivery(request, paths);
    // Evidence cannot change a refusal, so other traffic never reaches the hook.
    if (!decision.ok || !options?.evidenceFor) return decision;
  }
  const evidence = options.evidenceFor ? options.evidenceFor(request) : {};
  if (evidence === null) return inspectRequestDelivery(request, paths);
  return inspectRequestDelivery(request, paths, { ...evidence, markdown: options.markdown === true, markdownByAccept: byAccept });
}

const original = reason => ({ pathname: null, formats: [], reason });

/**
 * The formats this request may get, best first, and its enrolled path. No formats
 * means the original page, for the reason given. Never throws.
 *
 * A named reader that asks for Markdown takes compact HTML when there is none. A
 * "markdown_only" client asked for Markdown and nothing else, so its only other
 * answer is the original page.
 */
function negotiate(request, paths, options) {
  try {
    const { mode, reason } = inspectWith(request, paths, options);
    if (mode !== "reader" && mode !== "markdown_only") return original(reason);
    const headers = request.headers;
    if ([...COARSE_HEADERS, ...CONDITIONAL_HEADERS].some(h => headers.has(h))) return original("request_bypass");
    const { pathname } = new URL(request.url);
    if (!isEnrollablePath(pathname)) return original("request_bypass");
    const markdown = wantsMarkdown(request, options) ? ["markdown"] : [];
    const formats = mode === "reader" ? [...markdown, "html"] : markdown;
    return formats.length > 0 ? { pathname, formats } : original("request_bypass");
  } catch {
    return original("request_bypass");
  }
}

/**
 * Which prebuilt file to serve for this request, or null for the original page.
 * core owns method, exact path, query, unsafe headers (including the
 * framework/RSC headers), no-transform and which clients qualify; this adds
 * the coarse Cache-Control and conditional-request rules the server snippets
 * use. Never throws.
 *
 * With `markdown: true`, a request that prefers Markdown gets the index.md path.
 * That file may not exist, because not every page converts. When it is missing,
 * serve variantPath() to a named reader (isReader) and the original page to anyone else.
 *
 * With `markdownByAccept: true` as well, a client that is not a named reader gets
 * the index.md path when it prefers Markdown and core does not take it for an
 * interactive agent or a crawler. It never gets an index.html path.
 * @param {Request} request
 * @param {string[]} paths
 * @param {{ markdown?: boolean, markdownByAccept?: boolean, prefersMarkdown?: (accept: string | null) => boolean, getAgentEvidence?: (request: Request) => object | null }} [options]
 *   prefersMarkdown defaults to core's. getAgentEvidence is as in createDirHandler
 * @returns {string | null}
 */
export function selectVariant(request, paths, options = {}) {
  const selected = negotiate(request, paths, { ...options, evidenceFor: evidenceSource(options?.getAgentEvidence) });
  if (selected.formats.length === 0) return null;
  return selected.formats[0] === "markdown" ? markdownVariantPath(selected.pathname) : variantPath(selected.pathname);
}

/** MARKDOWN_HEADERS with one page's own robots rules and canonical link. Every variant stays noindex. */
function markdownHeadersWith(pageHeaders) {
  const headers = { ...MARKDOWN_HEADERS };
  for (const name of PAGE_HEADER_NAMES) {
    const value = pageHeaders?.[name];
    if (typeof value !== "string" || value === "") continue;
    headers[name] = name === "x-robots-tag" ? mergeRobotsTag(value, ["noindex"]) : value;
  }
  return headers;
}

/**
 * The response a server sends for a prebuilt variant.
 * @param {BodyInit} body
 * @param {string} [method]
 * @param {{ markdown?: boolean, format?: "html" | "markdown", headers?: Record<string, string> }} [options]
 *   `format` is what `body` holds; `markdown` says this URL also has a Markdown variant. `headers` is
 *   the page's entry in buildVariants' `markdownHeaders`: only "x-robots-tag" and "link", only on Markdown
 */
export function variantResponse(body, method = "GET", options = {}) {
  let headers = VARIANT_HEADERS;
  if (options?.format === "markdown") headers = markdownHeadersWith(options.headers);
  else if (options?.markdown === true) headers = NEGOTIATED_HTML_HEADERS;
  return new Response(method === "HEAD" ? null : body, { status: 200, headers });
}

function isResponseLike(value) {
  return value != null && typeof value === "object" && typeof value.status === "number" && value.headers != null;
}

/**
 * What core's onActions says when a page may have every configured action. For the two about duplicates, core left an
 * endpoint to a form the page already has, whatever that form asks for and even if CSS may hide it, so
 * checkActionPage() has to look.
 */
const DELIVERED = new Set(["applied", "applied_partial", "duplicate_native_action"]);

/** Why `found`, read back from a finished variant, does not have every action of `expected` unchanged, or null when it does. */
function actionProblem(expected, found) {
  for (const action of expected) {
    const problems = found.map(candidate => compareActionContracts(action, candidate));
    if (problems.includes(null)) continue;
    return problems[found.findIndex(({ endpoint }) => endpoint === action.endpoint)] ?? "action_missing";
  }
  return null;
}

/**
 * Why the page's own forms cannot stand in for the actions core left to them, or null when they can. They are read
 * from the original, because the compact page no longer has the CSS that says which are shown. Actions that core
 * added are not looked for here: that CSS is gone from the page they are on, so it says nothing about them.
 */
function nativeFormProblem({ options, contracts }, originalHtml) {
  const native = extractActions(originalHtml, { url: options.url });
  const added = new Set(admitDeclaredActions(selectDeclaredActions(options), native).contracts.map(({ endpoint }) => endpoint));
  for (const action of contracts) {
    if (added.has(action.endpoint)) continue;
    const problem = actionProblem([action], native.actions);
    if (problem === null) continue;
    const refused = native.rejected.find(({ visible, endpoint }) => visible && endpoint === action.endpoint);
    return problem === "action_missing" ? (refused?.reason ?? problem) : problem;
  }
  return null;
}

/**
 * Compact HTML for a page with configured actions, or an error: a compact page without them is never served.
 * It is read back, so that what counts is what the file says, and it must be smaller than the original.
 */
function checkActionPage(declared, { html, rawBytes, changed, originalHtml, delivered }, snapshot, coreReason) {
  const fail = reason => new Error(`could not deliver the configured actions in compact HTML (${reason})`);
  if (!changed || !DELIVERED.has(snapshot?.reason)) {
    const reasons = [snapshot?.reason, coreReason].filter(reason => reason && reason !== "optimized");
    throw fail([...new Set(reasons)].join(": ") || "unknown");
  }
  let problem = actionProblem(declared.contracts, extractActions(html, { url: declared.options.url }).actions);
  const isAllAdded = snapshot.skippedDuplicate === 0 && snapshot.applied === declared.contracts.length;
  if (problem === null && !isAllAdded) problem = nativeFormProblem(declared, originalHtml);
  if (problem !== null) throw fail(problem);
  if (Buffer.byteLength(html, "utf8") >= rawBytes) throw fail("over_budget");
  return { html, rawBytes, changed, originalHtml, delivered };
}

/**
 * Turn whatever `read` produced into HTML core has checked and the UTF-8 size of
 * the page it came from, or throw with a reason.
 * - string: a prebuilt file's contents. It must be non-empty and core must be
 *   able to rewrite it.
 * - Response: a page fetched at build time. core.optimize applies the full
 *   response policy (200, text/html, public, no Set-Cookie...) and must rewrite it.
 * - null/undefined: missing.
 *
 * `allowUnchanged` also accepts a page that passed every one of those checks and
 * simply had nothing to remove (core's "no_change"). It comes back as it was, with
 * `changed: false`, and is only good for making Markdown.
 *
 * `declared` is the page's entry from declareActions(). Such a page needs compact HTML
 * that has every one of its actions, so `allowUnchanged` does not apply to it.
 * @returns {Promise<{ html: string, rawBytes: number, changed: boolean, originalHtml: string, delivered?: string[] }>} `originalHtml`
 *   is the page before core changed it, whose <style> elements say which of its forms are hidden. `delivered` has the
 *   endpoints of the actions core added, and not of one that a form of the page's own stands in for
 */
async function toVariant(p, source, { allowUnchanged = false, declared } = {}) {
  if (source == null) throw new Error("source page is missing");
  const delivered = [];
  const onActionDelivery = ({ endpoint }) => { delivered.push(endpoint); };
  if (typeof source === "string") {
    if (source.length === 0) throw new Error("source page is empty");
    if (declared) {
      let snapshot = null;
      const html = optimizeHtml(source, { ...declared.options, onActionDelivery, onActions: s => { snapshot = s; } });
      const page = { html, rawBytes: Buffer.byteLength(source, "utf8"), changed: html !== source, originalHtml: source, delivered };
      return checkActionPage(declared, page, snapshot);
    }
    const { html, changed, reason } = inspectHtml(source);
    const isUnchanged = html !== null && !changed && reason === "no_change";
    // A null html is a page core refuses (a shell, malformed...), never a clean one.
    if (!html || (!changed && !(allowUnchanged && isUnchanged))) {
      throw new Error("core could not optimize this page (unsupported or nothing to remove)");
    }
    return { html, rawBytes: Buffer.byteLength(source, "utf8"), changed, originalHtml: source };
  }
  if (isResponseLike(source)) {
    if (source.status !== 200) {
      source.body?.cancel?.().catch(() => {});
      throw new Error(`source responded ${source.status}, not 200`);
    }
    const probe = new Request(PROBE_ORIGIN + p, { headers: { "user-agent": PROBE_UA } });
    let decision = null;
    let original = null;
    let snapshot = null;
    const result = await optimize(probe, source, [p], {
      ...(declared && { actions: declared.options.actions, url: declared.options.url, onActionDelivery, onActions: s => { snapshot = s; } }),
      onDecision: d => { decision = d; },
      onOriginalHtml: text => { original = text; },
    });
    const changed = result !== source;
    if (declared) {
      if (!changed) source.body?.cancel?.().catch(() => {});
      const html = changed ? await result.text() : "";
      const page = { html, rawBytes: decision?.bytesBefore ?? 0, changed, originalHtml: original ?? html, delivered };
      return checkActionPage(declared, page, snapshot, decision?.reason);
    }
    // Core reports "no_change" only after every response and HTML check has passed.
    if (!changed && !(allowUnchanged && decision?.outcome === "unchanged" && decision.reason === "no_change")) {
      source.body?.cancel?.().catch(() => {});
      throw new Error("source response is not eligible (needs public text/html without Set-Cookie) or could not be optimized");
    }
    const html = await result.text();
    if (html.length === 0) throw new Error(changed ? "optimized page is empty" : "source page is empty");
    return { html, rawBytes: decision?.bytesBefore ?? Buffer.byteLength(html, "utf8"), changed, originalHtml: original ?? html };
  }
  throw new Error("read() must return a string, a Response or null");
}

/**
 * True for the exact public http or https origin of a site, with or without a final
 * slash. The exact match leaves no room for credentials, a path, a query, a fragment
 * or spaces.
 * @param {unknown} value
 */
export function isSiteOrigin(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (/(?:^|\.)invalid\.?$/i.test(url.hostname)) return false;
    return value === url.origin || value === `${url.origin}/`;
  } catch {
    return false;
  }
}

/** The `siteOrigin` option of `caller` without a final slash, or null when it was not given. */
function assertSiteOrigin(siteOrigin, caller) {
  if (siteOrigin === undefined || siteOrigin === null) return null;
  // The value is not repeated in the message, because it may hold a password.
  if (!isSiteOrigin(siteOrigin)) {
    throw new TypeError(`${caller}: siteOrigin must be an exact http(s) origin without a path, query, fragment or credentials`);
  }
  return new URL(siteOrigin).origin;
}

/** Whether a browser would trust forms on this origin: https:, or http: on the machine itself. */
function isActionOrigin(origin) {
  const { protocol, hostname } = new URL(origin);
  return protocol === "https:" || /^(?:(?:[^.]+\.)*localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);
}

/** True for a URL path in one of these folders of the site, in any case, as every server here answers them with 404. */
const isInFolder = (urlPath, folders) => folders.some(folder => `${urlPath}/`.toLowerCase().startsWith(`/${folder.toLowerCase()}/`));

/**
 * The `actions` option of `caller`, checked by core against the enrolled paths. Throws before anything is
 * read or written. Null when it is undefined or empty, which builds every page exactly as without the option.
 */
function assertActions(actions, { paths, origin, outDir = DEFAULT_OUT_DIR, caller }) {
  if (actions === undefined) return null;
  const prepared = prepareActions(actions); // refuses null, and any bad entry, whatever `paths` is
  if (prepared.actions.length === 0) return null;
  if (!Array.isArray(paths)) throw new TypeError(`${caller}: paths must be an array`);
  // A path that cannot be enrolled is still one page's error, unless an action is for it.
  const checked = prepareActions(prepared, { paths: [...new Set(paths.filter(isEnrollablePath))] });
  if (checked.actions.some(({ endpoint }) => isInFolder(endpoint, [DEFAULT_OUT_DIR, outDir]))) {
    throw new TypeError(`${caller}: an action's endpoint cannot be in the folder that holds the variants`);
  }
  if (origin === null) throw new TypeError(`${caller}: actions need siteOrigin (--site-origin), the site's exact public origin`);
  if (!isActionOrigin(origin)) throw new TypeError(`${caller}: actions need an https: siteOrigin, or http: on localhost`);
  return checked;
}

/**
 * For each path with an action: `options`, what core needs to add them, and `contracts`, what a variant must then
 * say. The URL is always the public one, never where the build read the page.
 */
function declareActions(prepared, origin) {
  const declared = new Map();
  for (const p of prepared?.paths ?? []) {
    const { href: url } = new URL(p, origin);
    declared.set(p, { options: { actions: prepared, url, path: p }, contracts: toDeclaredActionContracts(prepared, p, url) });
  }
  return declared;
}

const withoutTrailingSlashes = origin => String(origin).replace(/\/+$/, "");

/** Why inspectMarkdown can decline a page after it has read all of the page's <head>. */
const HEAD_WAS_READ = new Set(["ok", "poor_conversion", "output_too_large", "ambiguous_price_superscript"]);

/** The headers that carry what a page says in its <head> and Markdown cannot. Empty for most pages. */
function pageHeaders({ robotsDirectives, canonical, ambiguousCanonical }) {
  const headers = {};
  const robotsTag = mergeRobotsTag("noindex", robotsDirectives);
  if (robotsTag && robotsTag !== "noindex") headers["x-robots-tag"] = robotsTag;
  const link = ambiguousCanonical ? null : formatCanonicalLink(canonical);
  if (link !== null) headers.link = link;
  return headers;
}

/**
 * Convert a compact page with core's converter or an override. Throws a reason when there is no
 * Markdown to serve. Without a siteOrigin the converter gets no URL, so nothing is made absolute.
 * Core reads the page's robots rules and canonical URL whichever converter wrote the text.
 * For a page with configured actions the converter gets them too, and its Markdown must have every one.
 * @returns {Promise<{ markdown: string, headers: Record<string, string> }>}
 */
async function toMarkdown(p, { html, rawBytes, originalHtml }, convert, siteOrigin, declared) {
  if (typeof convert !== "function") throw new Error("no HTML to Markdown converter is available");
  const options = { originalHtml, ...(siteOrigin !== null && { url: siteOrigin + p }), ...declared?.options };
  const inspected = inspectMarkdown(html, options);
  const markdown = convert === coreHtmlToMarkdown ? inspected.markdown : await convert(html, options);
  if (typeof markdown !== "string" || markdown.trim() === "") throw new Error("this page could not be converted to Markdown");
  if (!HEAD_WAS_READ.has(inspected.reason)) throw new Error("this page's robots rules could not be read");
  if (declared) {
    const problem = actionProblem(declared.contracts, parseMarkdownActions(markdown));
    if (problem !== null) {
      const { applied = 0, reason } = inspected.declaredActions ?? {};
      const why = applied > 0 || !reason ? problem : `${problem}: ${reason}`; // core's own reason, when it added none
      throw new Error(`the Markdown does not have the configured actions unchanged (${why})`);
    }
  }
  if (Buffer.byteLength(markdown, "utf8") >= Math.min(rawBytes, Buffer.byteLength(html, "utf8"))) {
    throw new Error("the Markdown is not smaller than the compact HTML");
  }
  return { markdown, headers: pageHeaders(inspected) };
}

/**
 * Generate variants and prune every variant that must not be served any more.
 *
 * With `markdown: true`, each compact page is also converted to Markdown. A page
 * that does not convert, or whose Markdown is not smaller than both the original
 * and the compact HTML, keeps its compact HTML, loses any earlier Markdown and is
 * listed in `markdownSkipped`, not in `errors`. The Markdown hooks prune whether
 * or not `markdown` is on, so turning it off leaves nothing stale behind.
 *
 * A clean page, one core accepts but has nothing to remove from, is an error
 * without `markdown`. With it, the page gets Markdown only: it is in
 * `markdownVariants` but not in `variants` or `generated`, so other readers get the
 * original. When it gets no Markdown either, it has no variant at all, and that is
 * an error rather than a skip.
 *
 * `markdownHeaders` has an entry for each page whose <head> restricts robots or
 * names one canonical URL. Store it with the Markdown and pass it to
 * variantResponse() as `headers`, or the Markdown loses those rules.
 *
 * `actions` adds the GET forms an operator declared to the compact HTML and Markdown
 * of their pages. A bad configuration throws a TypeError before the first read. When
 * a page's compact HTML cannot have its actions and still be smaller than the
 * original, the page is an error and loses both variants. When only its Markdown
 * cannot, the page keeps the HTML and is in `markdownSkipped`.
 *
 * @param {object} options
 * @param {string[]} options.paths exact enrolled paths
 * @param {(path: string) => Promise<string | Response | null | undefined>} options.read
 * @param {(path: string, html: string) => unknown} [options.write]
 * @param {(path: string) => unknown} [options.remove] delete the variant for a path; must not throw for a missing one
 * @param {() => Iterable<string> | Promise<Iterable<string>>} [options.listExisting] paths that currently have a variant
 * @param {boolean} [options.markdown] also build Markdown variants
 * @param {string | null} [options.siteOrigin] the site's exact public origin, such as "https://example.com".
 *   Markdown names its source and resolves links with it. Without it, links stay as written. Required with `actions`,
 *   and then https:, or http: on localhost
 * @param {object[] | object} [options.actions] core's prepareActions() input or result. Undefined or [] adds none
 * @param {(html: string, options: { url?: string, originalHtml?: string, path?: string, actions?: object }) => string | null} [options.htmlToMarkdown]
 *   defaults to core's. `path` and `actions` are there only for a page with configured actions, whose Markdown must list
 *   them as core's does. Passing the options on to core's converter is enough
 * @param {(path: string, markdown: string) => unknown} [options.writeMarkdown]
 * @param {(path: string) => unknown} [options.removeMarkdown] like remove, for the Markdown variant
 * @param {() => Iterable<string> | Promise<Iterable<string>>} [options.listExistingMarkdown]
 * @param {(path: string, headers: Record<string, string>) => unknown} [options.writeMarkdownHeaders] called
 *   before writeMarkdown, and only for a page with an entry in `markdownHeaders`
 * @param {(path: string) => unknown} [options.removeMarkdownHeaders] like remove, for those headers
 * @param {() => Iterable<string> | Promise<Iterable<string>>} [options.listExistingMarkdownHeaders]
 * @returns {Promise<{ variants: Map<string, string>, markdownVariants: Map<string, string>, markdownHeaders: Map<string, Record<string, string>>, generated: string[], pruned: string[], errors: { path: string, reason: string }[], markdownSkipped: { path: string, reason: string }[], deliveredActions: Map<string, string[]> }>}
 *   `deliveredActions` has the endpoints of the actions this build added to a page, in every variant that page has
 */
export async function buildVariants({
  read, write, remove, listExisting, paths,
  markdown = false, siteOrigin = null, htmlToMarkdown, writeMarkdown, removeMarkdown, listExistingMarkdown,
  writeMarkdownHeaders, removeMarkdownHeaders, listExistingMarkdownHeaders, actions,
}) {
  if (typeof read !== "function") throw new TypeError("buildVariants: read is required");
  if (!Array.isArray(paths)) throw new TypeError("buildVariants: paths must be an array");
  const publicOrigin = assertSiteOrigin(siteOrigin, "buildVariants");
  const declaredByPath = declareActions(assertActions(actions, { paths, origin: publicOrigin, caller: "buildVariants" }), publicOrigin);
  const convert = htmlToMarkdown ?? coreHtmlToMarkdown;

  const variants = new Map();
  const markdownVariants = new Map();
  const markdownHeaders = new Map();
  const deliveredActions = new Map();
  const generated = [];
  const pruned = [];
  const errors = [];
  const markdownSkipped = [];
  const removed = new Set();
  const removedMarkdown = new Set();
  const removedMarkdownHeaders = new Set();

  const drop = async (p, why) => {
    if (!remove || removed.has(p)) return;
    try {
      await remove(p);
      removed.add(p);
      if (why === "prune") pruned.push(p);
    } catch (error) {
      errors.push({ path: p, reason: `could not remove stale variant: ${error?.message ?? error}` });
    }
  };

  const dropMarkdownHeaders = async p => {
    if (!removeMarkdownHeaders || removedMarkdownHeaders.has(p)) return;
    try {
      await removeMarkdownHeaders(p);
      removedMarkdownHeaders.add(p);
    } catch (error) {
      errors.push({ path: p, reason: `could not remove stale Markdown headers: ${error?.message ?? error}` });
    }
  };

  // The headers go last, and stay when the Markdown does: it must never be served without them.
  const dropMarkdown = async p => {
    if (removeMarkdown && !removedMarkdown.has(p)) {
      try {
        await removeMarkdown(p);
        removedMarkdown.add(p);
      } catch (error) {
        errors.push({ path: p, reason: `could not remove stale Markdown variant: ${error?.message ?? error}` });
        return;
      }
    }
    await dropMarkdownHeaders(p);
  };

  // Runs after the compact HTML is stored, which stays whatever happens here. A clean page has none.
  const buildMarkdown = async (p, page) => {
    let built;
    try {
      built = await toMarkdown(p, page, convert, publicOrigin, declaredByPath.get(p));
    } catch (error) {
      markdownSkipped.push({ path: p, reason: error?.message ?? String(error) });
      await dropMarkdown(p);
      return;
    }
    const hasHeaders = Object.keys(built.headers).length > 0;
    try {
      if (hasHeaders && writeMarkdownHeaders) await writeMarkdownHeaders(p, built.headers);
      if (writeMarkdown) await writeMarkdown(p, built.markdown);
    } catch (error) {
      errors.push({ path: p, reason: `could not write Markdown variant: ${error?.message ?? error}` });
      await dropMarkdown(p);
      return;
    }
    markdownVariants.set(p, built.markdown);
    if (hasHeaders) markdownHeaders.set(p, built.headers);
    else await dropMarkdownHeaders(p);
  };

  const seen = new Set();
  for (const p of paths) {
    if (!isEnrollablePath(p)) {
      errors.push({ path: String(p), reason: "not an exact enrollable path" });
      continue;
    }
    if (seen.has(p)) continue;
    seen.add(p);

    let page;
    try {
      page = await toVariant(p, await read(p), { allowUnchanged: markdown === true, declared: declaredByPath.get(p) });
    } catch (error) {
      errors.push({ path: p, reason: error?.message ?? String(error) });
      await drop(p, "failed"); // never leave the previous build's variant behind
      await dropMarkdown(p);
      continue;
    }
    if (!page.changed) {
      // Markdown or nothing: a copy of the original would not be a compact page.
      await drop(p, "failed");
      await buildMarkdown(p, page);
      if (markdownSkipped.at(-1)?.path === p) errors.push(markdownSkipped.pop());
      continue;
    }
    try {
      if (write) await write(p, page.html);
    } catch (error) {
      errors.push({ path: p, reason: `could not write variant: ${error?.message ?? error}` });
      await drop(p, "failed");
      await dropMarkdown(p);
      continue;
    }
    variants.set(p, page.html);
    if (page.delivered?.length > 0) deliveredActions.set(p, page.delivered);
    generated.push(p);
    if (markdown === true) await buildMarkdown(p, page);
  }

  const list = async (hook, what) => {
    if (!hook) return [];
    try {
      return [...(await hook())];
    } catch (error) {
      errors.push({ path: "*", reason: `could not list existing ${what}: ${error?.message ?? error}` });
      return [];
    }
  };
  for (const p of await list(listExisting, "variants")) if (!variants.has(p)) await drop(p, "prune");
  for (const p of await list(listExistingMarkdown, "Markdown variants")) if (!markdownVariants.has(p)) await dropMarkdown(p);
  for (const p of await list(listExistingMarkdownHeaders, "Markdown headers")) {
    if (!markdownVariants.has(p)) await dropMarkdown(p);
    else if (!markdownHeaders.has(p)) await dropMarkdownHeaders(p);
  }

  return { variants, markdownVariants, markdownHeaders, generated, pruned, errors, markdownSkipped, deliveredActions };
}

// ---------------------------------------------------------------------------
// Filesystem implementation

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function isFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

function sourceCandidates(distDir, p) {
  if (p === "/") return [path.join(distDir, "index.html")];
  const rel = p.slice(1).split("/");
  return [path.join(distDir, ...rel, "index.html"), path.join(distDir, ...rel) + ".html"];
}

/** Original file for an enrolled path, or null. */
export async function findSource(distDir, p) {
  for (const file of sourceCandidates(distDir, p)) if (await isFile(file)) return file;
  return null;
}

function variantFile(distDir, outDir, p, format = "html") {
  const url = format === "markdown" ? markdownVariantPath(p, outDir) : variantPath(p, outDir);
  return path.join(distDir, ...url.slice(1).split("/"));
}

/** The file beside index.md that holds a page's own Markdown headers. A page with nothing to say has no such file. */
const headersFile = markdownFile => `${markdownFile}.json`;

/** True for exactly what the build writes: one or both page headers, each a non-empty line of printable ASCII. */
function isPageHeaders(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length > 0 &&
    entries.every(([name, text]) => PAGE_HEADER_NAMES.includes(name) && typeof text === "string" && /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(text));
}

/** A page's own headers for its index.md, or {} when it has none. Throws when they are there but unusable. */
async function readPageHeaders(markdownFile) {
  let text;
  try {
    text = await readFile(headersFile(markdownFile), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
  const headers = JSON.parse(text);
  if (!isPageHeaders(headers)) throw new Error("not a page's Markdown headers");
  return headers;
}

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) files.push(...(await walk(full)));
    else files.push(full);
  }
  return files;
}

// Remove empty directories bottom-up, including outRoot itself.
async function pruneEmptyDirs(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) if (e.isDirectory()) await pruneEmptyDirs(path.join(dir, e.name));
  try {
    await rmdir(dir);
  } catch {
    // not empty
  }
}

/**
 * Build `<distDir>/<outDir>/<path>/index.html` for each enrolled path from
 * `<distDir>/<path>/index.html` or `<distDir>/<path>.html`.
 * Writes are atomic (temp file + rename). Variants for removed paths, missing
 * sources and failed builds are deleted, as are stray files and empty folders
 * under outDir, so nothing stale is left to serve.
 *
 * With `markdown: true`, a page that converts also gets an index.md beside its
 * index.html, and an index.md.json when its <head> restricts robots or names one
 * canonical URL. A page with nothing to remove gets its Markdown without an
 * index.html. A build without `markdown` removes both kinds of file. `siteOrigin`,
 * `actions`, `htmlToMarkdown` and `markdownSkipped` are as in buildVariants. A bad
 * `actions` option throws and leaves distDir as it is.
 * @param {{ distDir: string, outDir?: string, paths: string[], markdown?: boolean, siteOrigin?: string | null, actions?: object[] | object, htmlToMarkdown?: (html: string, options: { url?: string, originalHtml?: string, path?: string, actions?: object }) => string | null }} options
 */
export async function generateStaticDir({ distDir, outDir = DEFAULT_OUT_DIR, paths, markdown = false, siteOrigin = null, actions, htmlToMarkdown }) {
  if (typeof distDir !== "string" || distDir === "") throw new TypeError("generateStaticDir: distDir is required");
  if (typeof outDir !== "string" || !/^[A-Za-z0-9._-]+$/.test(outDir) || outDir === "." || outDir === "..") {
    throw new TypeError("generateStaticDir: outDir must be a single folder name inside distDir");
  }
  const publicOrigin = assertSiteOrigin(siteOrigin, "generateStaticDir");
  const prepared = assertActions(actions, { paths, origin: publicOrigin, outDir, caller: "generateStaticDir" });
  const dist = path.resolve(distDir);
  if (!(await stat(dist).then(s => s.isDirectory(), () => false))) {
    throw new Error(`generateStaticDir: ${dist} is not a directory`);
  }
  const outRoot = path.join(dist, outDir);
  const tmpTag = `.marque-tmp-${process.pid}-${Date.now()}`;

  const fileFor = (p, format) => {
    const file = variantFile(dist, outDir, p, format);
    if (!inside(outRoot, file)) throw new Error(`variant for ${p} escapes ${outRoot}`);
    return file;
  };
  const writeAtomically = async (file, text) => {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = file + tmpTag;
    try {
      await writeFile(tmp, text, "utf8");
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  };
  /** The paths that have a file called `name` under outRoot. */
  const listPaths = async name => {
    const found = [];
    for (const file of await walk(outRoot)) {
      const rel = path.relative(outRoot, file).split(path.sep);
      if (rel.at(-1) === name) found.push("/" + rel.slice(0, -1).join("/"));
    }
    return found;
  };

  const result = await buildVariants({
    paths,
    markdown,
    siteOrigin: publicOrigin,
    actions: prepared ?? undefined,
    htmlToMarkdown,
    async read(p) {
      const file = await findSource(dist, p);
      if (!file) return null;
      if (!inside(dist, file) || inside(outRoot, file)) throw new Error(`source must be inside distDir and outside ${outDir}/`);
      const bytes = await readFile(file);
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error(`${path.relative(dist, file)} is not valid UTF-8`);
      }
    },
    write: (p, html) => writeAtomically(fileFor(p), html),
    remove: p => rm(fileFor(p), { force: true }),
    listExisting: () => listPaths("index.html"),
    writeMarkdown: (p, text) => writeAtomically(fileFor(p, "markdown"), text),
    removeMarkdown: p => rm(fileFor(p, "markdown"), { force: true }),
    listExistingMarkdown: () => listPaths("index.md"),
    writeMarkdownHeaders: (p, headers) => writeAtomically(headersFile(fileFor(p, "markdown")), `${JSON.stringify(headers)}\n`),
    removeMarkdownHeaders: p => rm(headersFile(fileFor(p, "markdown")), { force: true }),
    listExistingMarkdownHeaders: () => listPaths(headersFile("index.md")),
  });

  // Anything left in outDir that is not a current variant is stale by definition:
  // temp files from an interrupted build, hand-copied files, renamed outputs.
  const files = Object.fromEntries([...result.variants.keys()].map(p => [p, fileFor(p)]));
  const markdownFiles = Object.fromEntries([...result.markdownVariants.keys()].map(p => [p, fileFor(p, "markdown")]));
  const headerFiles = [...result.markdownHeaders.keys()].map(p => headersFile(markdownFiles[p]));
  const keep = new Set([...Object.values(files), ...Object.values(markdownFiles), ...headerFiles]);
  for (const file of await walk(outRoot)) {
    if (keep.has(file)) continue;
    await rm(file, { force: true });
    const rel = path.relative(outRoot, file).split(path.sep);
    const p = rel.at(-1) === "index.html" ? "/" + rel.slice(0, -1).join("/") : null;
    if (p && !result.pruned.includes(p)) result.pruned.push(p);
  }
  await pruneEmptyDirs(outRoot);

  return {
    distDir: dist,
    outDir: outRoot,
    generated: result.generated,
    pruned: result.pruned,
    errors: result.errors,
    files,
    markdownFiles,
    markdownSkipped: result.markdownSkipped,
  };
}

// ---------------------------------------------------------------------------
// Request handling

/** The `analytics` option as collector options, or null when it is off. */
function collectorOptions(analytics) {
  const options = typeof analytics === "function" ? { onEvent: analytics } : analytics;
  return options !== null && typeof options === "object" ? options : null;
}

const enrollablePaths = paths => (Array.isArray(paths) ? paths.filter(isEnrollablePath) : []);

/**
 * What records the exposures of a site's actions, or null when `analytics` is off, takes no such events, or no
 * action has an alias. The handler's own `actionIds` replaces the one in `analytics`, also when it is empty.
 */
function createExposures(analytics, paths, actionIds) {
  const options = collectorOptions(analytics);
  return options && createActionExposureRecorder({
    ...options, actionIds: actionIds !== undefined ? actionIds : options.actionIds, paths: enrollablePaths(paths), adapter: "static",
  });
}

/**
 * A collector for the `analytics` option, or null when it is off. Off by
 * default: pass a function to receive each event, or createAnalyticsCollector()
 * options. A configured path that can never have a variant (isEnrollablePath) is
 * not an enrolled page, so it is not counted.
 *
 * `observeAgents` and the evidence hook can also come from the `analytics` object.
 * A hook given only there informs events and never selects a page.
 */
function createCollector(analytics, paths, { observeAgents, evidenceFor }) {
  const options = collectorOptions(analytics);
  if (options === null) return null;
  const enrollable = enrollablePaths(paths);
  const agents = { observeAgents: observeAgents === true || options.observeAgents === true };
  if (evidenceFor) agents.getAgentEvidence = request => evidenceFor(request) ?? {};
  return createAnalyticsCollector({ ...options, ...agents, paths: enrollable, adapter: "static" });
}

// What a static server cannot know. Every key is set, so an event with metrics
// always says "not measured" rather than leaving a field out.
const UNMEASURED = Object.freeze({
  format: null,
  processingUs: null,
  region: null,
  compression: null,
  compressedBytesBefore: null,
  compressedBytesAfter: null,
});

const originalMetrics = metrics => (metrics === true ? UNMEASURED : {});

/**
 * Record an original page. When selectVariant accepted the request, only the
 * variant itself was missing or unreadable. Otherwise the decision that kept the
 * original names the reason.
 *
 * A marque.response.v1 event has no reasons for what core makes of an agent, so a
 * named reader that core turned away over conflicting signals is a "request_bypass".
 */
function recordOriginal(tracker, response, selected, metrics) {
  if (!tracker) return;
  let reason = selected.formats.length > 0 ? "variant_unavailable" : selected.reason;
  if (tracker.reader !== null && !isReasonForResult(reason, "original")) reason = "request_bypass";
  tracker.recordResponse(response, { rewritten: false, reason, ...originalMetrics(metrics) });
}

/** The monotonic start of Marque's own work, or null when nothing will report it. */
const startClock = (tracker, metrics) => (metrics === true && tracker ? process.hrtime.bigint() : null);

/** Whole microseconds since `startedNs`, at least 1. Null when the clock did not move: never a measured 0. */
function elapsedUs(startedNs) {
  if (startedNs === null) return null;
  const elapsedNs = process.hrtime.bigint() - startedNs;
  if (elapsedNs <= 0n) return null;
  return Number(elapsedNs >= 500n ? (elapsedNs + 500n) / 1000n : 1n);
}

/**
 * Build and record the response for a variant that was found. The returned `event` is what was recorded, if anything.
 * It is measured here, so whatever counting its actions takes is never part of `processingUs`.
 */
function serveVariant(tracker, request, body, { format, headers, markdown, metrics, startedNs }) {
  const response = variantResponse(body, request.method, { markdown, format, headers });
  const event = tracker?.recordResponse(response, {
    rewritten: true,
    reason: "prebuilt",
    ...(metrics === true ? { ...UNMEASURED, processingUs: elapsedUs(startedNs) } : {}),
    ...(markdown === true || metrics === true ? { format } : {}),
  });
  return { response, event };
}

/** Count the actions in a variant that was served. `delivered` has the endpoints of those that Marque added to it. */
function recordExposures(exposures, request, delivered, { format, event }) {
  if (delivered.length > 0) exposures.record(request, delivered.map(endpoint => ({ endpoint, format })), { event });
}

function buildRequest(origin, p) {
  return new Request(origin + p, {
    method: "GET",
    headers: { "user-agent": BUILD_UA, accept: "text/html" },
  });
}

/**
 * The adapter test hook. Builds every variant from `upstream` before the first
 * request, keeps only the ones that pass core's checks, then serves a variant
 * only to a request selectVariant accepts. Everything else, and anything that
 * goes wrong, goes to `upstream` unchanged.
 *
 * `origin` is only where the build fetches pages from. It can be a private backend, so it is
 * never written into a page.
 *
 * `markdown: true` also serves Markdown to readers whose Accept header prefers it.
 * `siteOrigin` and `actions` are as in buildVariants. `upstream` must answer an action's endpoint itself.
 * `metrics: true` adds the format and Marque's processing time to each analytics
 * event, and does nothing without `analytics`. Both are off by default.
 *
 * `markdownByAccept: true` needs `markdown: true` and offers the same Markdown to
 * clients that are not named readers, as in selectVariant. Without a Markdown
 * variant they get the original page, never compact HTML.
 * `observeAgents: true` has `analytics` also count agents beyond the named readers.
 * It changes no response. The two are independent, and both are off by default.
 * `getAgentEvidence(request)` is a synchronous hook for operators whose own edge
 * verifies clients. It returns `{ host: { verified: true, family } }` or other evidence
 * core's classifyAgent() takes, or null when it has nothing to say. Without it every client is only what it claims to be.
 * `actionIds` maps an action's endpoint path to an alias, such as `{ "/api/availability": "check_stock" }`. With
 * `analytics`, each served page that Marque added such an action to then adds one marque.action.v1 `exposure` event
 * with the alias, never the endpoint. It replaces `analytics.actionIds`. Invalid entries are ignored.
 * @param {{ paths: string[], upstream: (request: Request) => Promise<Response>, origin?: string, siteOrigin?: string | null, actions?: object[] | object, actionIds?: Record<string, string> | Map<string, string>, analytics?: ((event: object) => unknown) | object | null | false, markdown?: boolean, markdownByAccept?: boolean, metrics?: boolean, observeAgents?: boolean, getAgentEvidence?: (request: Request) => object | null, prefersMarkdown?: (accept: string | null) => boolean, htmlToMarkdown?: (html: string, options: { url?: string, originalHtml?: string, path?: string, actions?: object }) => string | null }} options
 * @returns {Promise<(request: Request) => Promise<Response>>}
 */
export async function createHandleRequest({
  paths, upstream, origin, siteOrigin = null, analytics, markdown = false, metrics = false, prefersMarkdown, htmlToMarkdown,
  markdownByAccept = false, observeAgents = false, getAgentEvidence, actions, actionIds,
}) {
  if (typeof upstream !== "function") throw new TypeError("createHandleRequest: upstream is required");
  const publicOrigin = assertSiteOrigin(siteOrigin, "createHandleRequest");
  const prepared = assertActions(actions, { paths, origin: publicOrigin, caller: "createHandleRequest" });
  const base = withoutTrailingSlashes(origin === undefined ? PROBE_ORIGIN : origin);
  const { variants, markdownVariants, markdownHeaders, errors, markdownSkipped, deliveredActions } = await buildVariants({
    paths,
    markdown,
    siteOrigin: publicOrigin, // never `origin` or `base`: a backend or placeholder host must not reach a reader
    actions: prepared ?? undefined,
    htmlToMarkdown,
    read: p => upstream(buildRequest(base, p)),
  });
  // Every configured path, not only the built ones: a page whose build failed is still counted.
  // Created after the build, so nothing above can emit an event.
  const configured = [...paths];
  const evidenceFor = evidenceSource(getAgentEvidence);
  const collector = createCollector(analytics, configured, { observeAgents, evidenceFor });
  const exposures = createExposures(analytics, configured, actionIds);

  async function handleRequest(request) {
    const tracker = collector ? collector.startRequest(request) : null;
    const startedNs = startClock(tracker, metrics);
    const selected = negotiate(request, configured, { markdown, markdownByAccept, prefersMarkdown, evidenceFor });
    for (const format of selected.formats) {
      const body = (format === "markdown" ? markdownVariants : variants).get(selected.pathname);
      if (typeof body !== "string") continue;
      const headers = markdownHeaders.get(selected.pathname);
      const { response, event } = serveVariant(tracker, request, body, { format, headers, markdown, metrics, startedNs });
      if (exposures && request.method === "GET") {
        recordExposures(exposures, request, deliveredActions.get(selected.pathname) ?? [], { format, event });
      }
      return response;
    }
    let response;
    try {
      response = await upstream(request);
    } catch (error) {
      tracker?.recordError(error, originalMetrics(metrics));
      throw error;
    }
    recordOriginal(tracker, response, selected, metrics);
    return response;
  }
  handleRequest.errors = errors;
  handleRequest.variants = variants;
  handleRequest.markdownVariants = markdownVariants;
  handleRequest.markdownHeaders = markdownHeaders;
  handleRequest.markdownSkipped = markdownSkipped;
  return handleRequest;
}

const CONTENT_TYPE = "text/html; charset=utf-8";

/** How core starts the section it adds actions in. Their forms are always root-relative there. */
const ACTIONS_MARKER = "<section data-marque-actions>";

/**
 * The endpoints of the actions that the build added to one page of a dist folder. The folder does not say which they
 * were, so they are read back from the section core puts them in, and not from the page's own forms. A site whose
 * original page has such a section too leaves no way to tell, and nothing is counted.
 * @param {string} html the page's compact HTML. A page with actions always has one
 * @param {string} originalHtml
 * @returns {string[]}
 */
function readAddedActions(html, originalHtml) {
  const start = html.indexOf(ACTIONS_MARKER);
  if (start === -1 || originalHtml.includes("data-marque-actions")) return [];
  const section = html.slice(start, html.indexOf("</section>", start));
  return extractActions(section).actions.map(({ endpoint }) => endpoint);
}

/**
 * Looks up readAddedActions() for a variant that is about to be served. The files are read once for each version of
 * a variant. A failure, such as a file that a deploy is just replacing, counts nothing and never reaches serving. It
 * is not remembered, so the next request tries again.
 */
function createAddedActionsReader(dist, outDir) {
  const known = new Map();
  return async function addedActionsFor(p, format, body) {
    const key = `${format} ${p}`;
    if (known.get(key)?.body === body) return known.get(key).endpoints;
    let endpoints = [];
    try {
      const html = format === "html" ? body : await readFile(variantFile(dist, outDir, p), "utf8");
      if (html.includes(ACTIONS_MARKER)) {
        endpoints = readAddedActions(html, await readFile(await findSource(dist, p), "utf8"));
        if (format === "markdown") {
          const listed = new Set(parseMarkdownActions(body).map(({ endpoint }) => new URL(endpoint, PROBE_ORIGIN).pathname));
          endpoints = endpoints.filter(endpoint => listed.has(endpoint));
        }
      }
    } catch {
      return [];
    }
    known.set(key, { body, endpoints });
    return endpoints;
  };
}

/**
 * Serve a static dist folder the way nginx.conf and Caddyfile do: the variant
 * when selectVariant matches and the file exists, otherwise the original page.
 * A reference for node:http servers and for tests. HTML pages only.
 *
 * `markdown`, `markdownByAccept`, `metrics`, `observeAgents` and `getAgentEvidence`
 * are as in createHandleRequest. Markdown needs a folder
 * built with `markdown: true`, and the server snippets do not offer it.
 *
 * `actionIds` is as in createHandleRequest too, for a folder built with `actions`, which this
 * handler needs no other setting for. The server snippets count no actions, and neither do
 * the events made from their access logs.
 * @param {{ distDir: string, outDir?: string, paths: string[], actionIds?: Record<string, string> | Map<string, string>, analytics?: ((event: object) => unknown) | object | null | false, markdown?: boolean, markdownByAccept?: boolean, metrics?: boolean, observeAgents?: boolean, getAgentEvidence?: (request: Request) => object | null, prefersMarkdown?: (accept: string | null) => boolean }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createDirHandler({
  distDir, outDir = DEFAULT_OUT_DIR, paths, analytics, markdown = false, metrics = false, prefersMarkdown,
  markdownByAccept = false, observeAgents = false, getAgentEvidence, actionIds,
}) {
  const dist = path.resolve(distDir);
  const outRoot = path.join(dist, outDir);
  const evidenceFor = evidenceSource(getAgentEvidence);
  const collector = createCollector(analytics, paths, { observeAgents, evidenceFor });
  const exposures = createExposures(analytics, paths, actionIds);
  const addedActionsFor = exposures && createAddedActionsReader(dist, outDir);
  return async function handleRequest(request) {
    const { pathname } = new URL(request.url);
    // Case-insensitive, like the snippets: on macOS/Windows filesystems
    // /_MARQUE/pricing would otherwise reach the variant file.
    const lower = pathname.toLowerCase();
    const reserved = `/${outDir.toLowerCase()}`;
    if (lower === reserved || lower.startsWith(`${reserved}/`)) {
      return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    const tracker = collector ? collector.startRequest(request) : null;
    const startedNs = startClock(tracker, metrics);
    const selected = negotiate(request, paths, { markdown, markdownByAccept, prefersMarkdown, evidenceFor });
    for (const format of selected.formats) {
      const file = variantFile(dist, outDir, pathname, format);
      if (!inside(outRoot, file) || !(await isFile(file))) continue;
      let body;
      let headers;
      try {
        body = await readFile(file, "utf8");
        if (format === "markdown") headers = await readPageHeaders(file);
      } catch {
        // The next format, if any, then the original page. That includes a bad index.md.json: both
        // of those still carry the page's own robots rules, so they are never dropped.
        continue;
      }
      const { response, event } = serveVariant(tracker, request, body, { format, headers, markdown, metrics, startedNs });
      if (addedActionsFor && request.method === "GET") {
        recordExposures(exposures, request, await addedActionsFor(pathname, format, body), { format, event });
      }
      return response;
    }
    const source = isEnrollablePath(pathname) ? await findSource(dist, pathname) : null;
    if (!source || inside(outRoot, source)) {
      const missing = new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      tracker?.recordResponse(missing, originalMetrics(metrics));
      return missing;
    }
    let body;
    try {
      body = await readFile(source);
    } catch (error) {
      tracker?.recordError(error, { reason: "adapter_error", ...originalMetrics(metrics) });
      throw error;
    }
    const response = new Response(request.method === "HEAD" ? null : body, {
      status: 200,
      headers: { "content-type": CONTENT_TYPE, "cache-control": "public, max-age=300" },
    });
    recordOriginal(tracker, response, selected, metrics);
    return response;
  };
}

export { isReader };
