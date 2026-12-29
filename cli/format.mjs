// Output for `marque check`, with text helpers `marque audit` shares: a human
// summary and a JSON report, both built only from the report assembled in
// check.mjs, which never holds raw HTML, full URLs, raw header values or upstream
// error text. Strings are still sanitized here, because assertion targets and
// findings can echo operator or page input. The human summary also neutralizes
// HTML tags and absolute URLs, and redacts credential-bearing headers.

import { suggestMaxBytes } from "./transport.mjs";

// ANSI CSI / OSC / single-character escapes, then any remaining C0, DEL, C1.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Invisible marks that reorder the text around them, so that page text could make a line read differently.
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const MAX_STRING = 600;

/** Strip ANSI escapes, control characters and bidi controls; collapse newlines/tabs; cap length. */
export function sanitize(value, max = MAX_STRING) {
  if (value === null || value === undefined) return value;
  let s = String(value).replace(ANSI, "").replace(CONTROL, "").replace(BIDI, "").replace(/[\t\n\u2028\u2029]+/g, " ");
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s;
}

/** Deep-sanitize every string in a JSON-able value. */
export function sanitizeDeep(value) {
  if (typeof value === "string") return sanitize(value);
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[sanitize(k, 80)] = sanitizeDeep(v);
    return out;
  }
  return value;
}

export function formatJson(report) {
  return `${JSON.stringify(sanitizeDeep(report), null, 2)}\n`;
}

// --- Human summary: text helpers

const WIDTH = 80;
const MAX_TEXT = 4000; // messages, paths and labels are never cut in practice

const isNum = n => typeof n === "number" && Number.isFinite(n);
export const fmtInt = n => (isNum(n) ? n.toLocaleString("en-US") : "n/a");
export const plural = (n, one) => `${fmtInt(n)} ${one}${n === 1 ? "" : "s"}`;
export const change = (before, after) => `${fmtInt(before)} -> ${fmtInt(after)}`;
const list = v => (Array.isArray(v) ? v : []);

// Tags, except the <url> and <name> placeholders used in command-line guidance.
const TAG = /<(?!(?:url|name)>)\/?([a-z!][\w:-]*)[^<>]*>/gi;
const OPEN_TAG = /<(?!(?:url|name)>)(?=[/a-z!])/gi;
const URL_LIKE = /https?:\/\/[^\s"'<>()\[\]]*/gi;

/** sanitize() for the human summary: also neutralizes HTML tags and absolute URLs. */
export function clean(value) {
  const s = sanitize(value ?? "", MAX_TEXT).replace(URL_LIKE, "[url]").replace(TAG, "[$1]");
  return s.replace(OPEN_TAG, "< ").trim();
}

/** Word-wrap to WIDTH. `text` may be an array of tokens that must stay whole. */
export function wrap(text, first = "", hang = first) {
  const [head, ...rest] = Array.isArray(text) ? text : text.split(/ +/).filter(Boolean);
  if (head === undefined) return [];
  const lines = [first + head];
  for (const word of rest) {
    if (lines.at(-1).length + 1 + word.length > WIDTH) lines.push(hang + word);
    else lines[lines.length - 1] += ` ${word}`;
  }
  return lines;
}

/** Comma-separated tokens for wrap(), so "1,515 style attributes" never splits. */
const commaList = items =>
  items.map((item, i) => (i < items.length - 1 ? `${item},` : item)).flatMap(item => (item.length > 60 ? item.split(" ") : [item]));

/** Titled, aligned [label, value] rows without empty values; a very long label wraps its value. */
export function table(title, pairs) {
  const shown = pairs.filter(([, value]) => value?.length);
  const pad = Math.max(15, ...shown.map(([label]) => (label.length <= 22 ? label.length + 2 : 0)));
  const hang = " ".repeat(2 + pad);
  return section(title, shown.flatMap(([label, value]) =>
    label.length < pad ? wrap(value, `  ${label.padEnd(pad)}`, hang) : [`  ${label}`, ...wrap(value, hang)],
  ));
}

/** A titled section, or nothing when it has no lines. */
export const section = (title, lines) => (lines.length ? [...wrap(title, "", "  "), ...lines] : []);

// --- Agent (only with --accept, --markdown-by-accept or --markdown-for-readers)

function deliveryText(a) {
  if (a.deliveryMode === "markdown_only") return "markdown_only: Markdown or original HTML, never compact HTML";
  if (a.deliveryMode === "reader") {
    const wantsMarkdown = a.allowMarkdown && (a.markdownForReaders ? a.rejectsMarkdown === false : a.prefersMarkdown);
    return `reader: ${wantsMarkdown ? "Markdown if it converts and is smaller, else compact HTML" : "compact HTML"}`;
  }
  return `none: original HTML (${clean(a.deliveryReason ?? "unknown")})`;
}

const ACCEPT_SOURCES = { explicit: "from --accept", implied_markdown: "implied text/markdown by --markdown" };

/** Names of the headers on the local request, never their values. */
function localHeadersText(a) {
  const names = list(a.simulatedRequestHeaders).map(name => headerLabel(clean(name)));
  if (names.length === 1) return `${names[0]} only`;
  const source = Object.hasOwn(ACCEPT_SOURCES, a.acceptSource) ? ` (${ACCEPT_SOURCES[a.acceptSource]})` : "";
  return names.length ? names.join(", ") + source : "";
}

const MARKDOWN_ONLY_LIMITS =
  "No Sec-Fetch-* or Signature-* headers simulated; only listed crawlers are excluded by User-Agent alone.";

/** The local request, who core takes it for, and what that client may be served. */
function agentSection(a) {
  if (!a) return [];
  const mdMode = !a.allowMarkdown
    ? "inactive (needs --markdown)"
    : a.rejectsMarkdown
      ? "readers (refused by Accept)"
      : "readers (default unless refused)";
  return table("Agent (local classification)", [
    ["Local headers", localHeadersText(a)],
    ["Identity", `${clean(a.family ?? "unknown")} (${clean(a.kind)}, ${clean(a.verification)})`],
    ["Markdown pref", a.prefersMarkdown ? "yes" : "no"],
    ...(a.markdownForReaders ? [["Markdown mode", mdMode]] : []),
    ["Delivery", deliveryText(a)],
    ["Limits", a.deliveryMode === "markdown_only" ? MARKDOWN_ONLY_LIMITS : ""],
  ]);
}

// --- Response headers

const SENSITIVE_HEADER = /cookie|authorization|token|secret|api-?key|credential/i;
const SAFE_MARKERS = new Set(["present", "redacted", "[redacted]", "none"]);

/** Lowercase name -> safe value in report order, or null when none were recorded. */
function headerMap(headers) {
  if (!headers || typeof headers !== "object") return null;
  const out = new Map();
  for (const [key, raw] of Object.entries(headers)) {
    const name = clean(key).toLowerCase();
    const value = clean(raw);
    const redact = SENSITIVE_HEADER.test(name) && !SAFE_MARKERS.has(value.toLowerCase());
    out.set(name, redact ? "[redacted]" : value || "(empty)");
  }
  return out;
}

const headerLabel = name => name.replace(/(^|-)(cdn|cf|[a-z])/g, part => part.toUpperCase());

/** Content-Encoding, or "" when the body was not actually encoded. */
const encodingOf = headers => (headers?.get("content-encoding") ?? "").replace(/^identity$/, "");

/** Declared wire length; never to be confused with decoded HTML bytes. */
function lengthText(headers) {
  const value = headers.get("content-length");
  if (!/^\d+$/.test(value ?? "")) return value;
  return `${fmtInt(Number(value))} bytes ${encodingOf(headers) ? "encoded" : "declared"}`;
}

const allHeaderRows = headers =>
  [...headers].map(([name, value]) => [headerLabel(name), name === "content-length" ? lengthText(headers) : value]);

function responseTitle(r) {
  if (r.mode === "url") return "Response (live URL)";
  if (!r.simulated) return "Response (local file)";
  return `Response (local file, simulated: ${clean(list(r.simulatedHeaders).join(", ")) || "yes"})`;
}

function responseSection(r, headers, verbose) {
  const reason = String(r.decision?.reason ?? "");
  const type = headers?.get("content-type");
  const pairs = [];
  if (isNum(r.status)) pairs.push(["Status", !verbose && type ? `${r.status}, ${type}` : String(r.status)]);
  if (headers && verbose) pairs.push(...allHeaderRows(headers));
  if (headers && reason === "cache_control_not_public" && !headers.has("cache-control")) pairs.push(["Cache-Control", "(missing)"]);
  if (headers && !verbose) {
    const isCdn = name => reason.startsWith("cdn_cache_control_") && /-cache-control$|^(surrogate|edge)-control$/.test(name);
    for (const name of ["cache-control", ...[...headers.keys()].filter(isCdn), "vary"]) {
      if (headers.has(name)) pairs.push([headerLabel(name), headers.get(name)]);
    }
    const length = lengthText(headers);
    pairs.push(["Transfer", [encodingOf(headers), length && `${length} (Content-Length)`].filter(Boolean).join(", ")]);
  }
  return table(responseTitle(r), pairs);
}

// --- Rewrite or bypass result

const counted = pairs => pairs.filter(([n]) => n > 0).map(([n, label]) => plural(n, label));

/** All forms in one count that says how many need JavaScript. Nothing is claimed about the others, such as POST forms. */
function formItems(forms) {
  const total = list(forms).length;
  const scriptOnly = list(forms).filter(f => f.usable === false).length;
  if (total === 0) return [];
  const count = plural(total, "form");
  if (scriptOnly === 0) return [count];
  if (scriptOnly === total) return [`${count} (not submittable without JS)`];
  return [`${count} (${fmtInt(scriptOnly)} ${scriptOnly === 1 ? "requires" : "require"} JavaScript)`];
}

const keptItems = a => [
  ...counted([[a.linksCount, "link"]]),
  ...formItems(a.forms),
  ...counted([[a.declarativeTools?.length, "tool"]]),
  a.hasCanonical && "canonical",
  a.jsonLdCount > 0 && `${fmtInt(a.jsonLdCount)} JSON-LD`,
  a.hasAgentSearchMeta && "agent-search meta",
].filter(Boolean);

const removedItems = x => counted([
  [x.scripts?.length, "script"], [x.stylesCount, "style block"], [x.inlineStyleAttrsCount, "style attribute"],
  [x.stylesheetLinks?.length, "stylesheet link"], [x.preloadLinksCount, "preload"],
  [x.responsiveHiddenCount, "responsive hidden element"],
]);

const isRewritten = d => d?.outcome === "optimized" && d.reason !== "not_smaller";

/** Whether `marque check --markdown` found that the reader gets Markdown. */
const servesMarkdown = r => r.markdown?.requested === true && r.markdown.served === true;

function resultSection(r, headers, verbose) {
  const d = r.decision;
  const removed = r.removedAssets ?? {};
  const { visibleCharsBefore: before, visibleCharsAfter: after } = r.stats ?? {};
  const rewritten = isRewritten(d);
  const markdown = servesMarkdown(r);
  const pairs = [];
  // By default, Next alone explains a skip in plain language.
  if (d && !rewritten && (verbose || !r.nextAction)) pairs.push(["Outcome", `${clean(d.outcome)} (${clean(d.reason)})`]);
  if (rewritten && r.markdown?.requested) pairs.push(["Format", markdown ? "text/markdown" : "text/html (Markdown fallback)"]);
  if (isNum(d?.bytesBefore)) {
    const saved = rewritten && isNum(d.bytesSaved) ? ` (${d.percentSaved}% smaller, saved ${fmtInt(d.bytesSaved)})` : "";
    pairs.push([markdown ? "Markdown bytes" : "HTML bytes", isNum(d.bytesAfter) ? change(d.bytesBefore, d.bytesAfter) + saved : fmtInt(d.bytesBefore)]);
  }
  if (markdown && isNum(r.markdown.htmlBytesAfter)) {
    pairs.push(["Compact HTML", `${fmtInt(r.markdown.htmlBytesAfter)} (${r.markdown.htmlPercentSaved}% smaller)`]);
  }
  if (markdown && d.omittedForms > 0) {
    pairs.push(["Omitted", `${plural(d.omittedForms, "visible form")} in Markdown. Open the original HTML to use ${d.omittedForms === 1 ? "it" : "them"}.`]);
  }
  if (rewritten) {
    // Text, kept and removed items describe the compact HTML that Markdown is made from.
    if (isNum(before)) pairs.push([markdown ? "HTML text" : "Text length", before === after ? `${fmtInt(after)} chars (unchanged)` : `${change(before, after)} chars`]);
    pairs.push([markdown ? "Kept in HTML" : "Kept", commaList(keptItems(r.actions ?? {}))], ["Removed", commaList(removedItems(removed))]);
    const labels = items => commaList(list(items).map(clean));
    if (verbose) pairs.push(["Scripts", labels(removed.scripts)], ["Stylesheets", labels(removed.stylesheetLinks)]);
  }
  if (r.preview) pairs.push(["Preview", clean(r.preview)]);
  const title = !rewritten ? "Result" : markdown ? "Rewrite (Markdown)" : encodingOf(headers) ? "Rewrite (decoded HTML)" : "Rewrite";
  return table(title, pairs);
}

// --- Configured actions (only with --actions)

const DELIVERY_STATUS = { delivered: "kept", markdown_only: "Markdown only", not_delivered: "MISSING", not_evaluated: "not checked", not_matched: "other path", refused: "REFUSED" };
const DELIVERY_SHOWN = new Set(["refused", "not_delivered", "markdown_only", "delivered"]);
const MAX_ENTRIES = 5; // by default; --verbose lists all

/** How many of the page's configured actions a format has, or why that is not known. */
function deliveredText(delivered, matched) {
  return isNum(delivered) ? `${delivered} of ${matched} kept` : "not checked";
}

function configuredSection(r, verbose) {
  const c = r.configuredActions;
  if (!c || !isNum(c.total)) return [];
  const pairs = [["In the file", isNum(c.matched) ? `${plural(c.total, "action")}, ${fmtInt(c.matched)} for this path` : plural(c.total, "action")]];
  if (c.matched > 0 && isRewritten(r.decision)) {
    const neverHtml = servesMarkdown(r) && r.agent?.deliveryMode === "markdown_only";
    pairs.push(["Compact HTML", neverHtml ? "not served to markdown_only" : deliveredText(c.deliveredHtml, c.matched)]);
    if (r.markdown?.requested) pairs.push(["Markdown", servesMarkdown(r) ? deliveredText(c.deliveredMarkdown, c.matched) : "not served; readers get the compact HTML"]);
  } else if (c.matched > 0 && r.decision) pairs.push(["Added", "none, because the original page is kept"]);
  // Entries for other paths matter only when someone asks for everything.
  const entries = list(c.entries).filter(e => verbose || DELIVERY_SHOWN.has(e.status));
  const shown = verbose ? entries : entries.slice(0, MAX_ENTRIES);
  for (const e of shown) {
    const where = e.path && e.endpoint ? `: ${clean(e.path)} -> ${clean(e.endpoint)}` : ""; // a refused entry's are not repeated
    const reason = e.reason ? ` (${clean(e.reason).replaceAll("_", " ").replace("html", "HTML")}${isNum(e.field) ? `, field ${e.field}` : ""})` : "";
    pairs.push([`Entry ${e.index}`, `${DELIVERY_STATUS[e.status] ?? clean(e.status)}${where}${e.toolname ? ` ${clean(e.toolname)}` : ""}${reason}`]);
  }
  if (entries.length > shown.length) pairs.push(["More", `${fmtInt(entries.length - shown.length)} more with --verbose`]);
  return table("Configured actions", pairs);
}

// --- Where actions are complete (only with --actions or --expect-action)

/** How many actions the first bytes of the served page have complete, and by default only the ones that come later. */
function availabilitySection(r, verbose) {
  const a = r.actionAvailability;
  if (!a) return [];
  const windows = Object.entries(a.completeWithin);
  const pairs = windows.map(([bytes, count]) => [`First ${Number(bytes) / 1024} KiB`, `${fmtInt(count)} of ${fmtInt(a.total)} complete`]);
  const [[smallest]] = windows;
  // Without --verbose, the sections on configured actions and assertions say why one is unavailable.
  const entries = list(a.actions).filter(x => verbose || (x.status !== "unavailable" && x.within[smallest] !== true));
  const shown = verbose ? entries : entries.slice(0, MAX_ENTRIES);
  for (const x of shown) {
    const why = x.reason ? ` (${clean(x.reason).replaceAll("_", " ").replace("html", "HTML")})` : "";
    const place = x.status === "complete" ? `complete at byte ${fmtInt(x.completeAtBytes)}` : x.status === "unavailable" ? `unavailable${why}` : "position unknown, not counted";
    pairs.push([x.source === "configured" ? `Entry ${x.index}` : `Expected ${x.index}`, `${clean(x.target)}: ${place}`]);
  }
  if (entries.length > shown.length) pairs.push(["More", `${fmtInt(entries.length - shown.length)} more with --verbose`]);
  const served = a.format === "markdown" ? "Markdown" : r.markdown?.requested ? "HTML, the Markdown fallback" : "HTML";
  return table(`Action availability (served ${served}, ${plural(a.servedBytes, "byte")})`, pairs);
}

// --- Assertions

function assertionSection(r, verbose) {
  const all = list(r.assertions);
  if (!all.length) return [];
  const evaluated = all.filter(a => typeof a.ok === "boolean");
  if (!evaluated.length && !verbose) {
    const why = r.error ? "the check did not finish" : "the page was not rewritten";
    return ["Assertions (not evaluated)", `  ${plural(all.length, "assertion")} skipped because ${why}`];
  }
  const failed = evaluated.filter(a => !a.ok).length;
  const score = `${evaluated.length - failed}/${evaluated.length} passed${failed ? `, ${failed} failed` : ""}`;
  const lines = [`Assertions (${evaluated.length ? score : "not evaluated"})`];
  for (const a of all) {
    const mark = a.ok === true ? "ok" : a.ok === false ? "FAIL" : "--";
    let note = "";
    if (verbose) note = a.reason ? ` - ${clean(a.reason)}` : "";
    else if (a.reason && (!a.ok || a.reason === "verified_plain_html_equivalent")) {
      note = ` (${clean(a.reason).replaceAll("_", " ").replace("html", "HTML")})`;
    }
    lines.push(...wrap(`${clean(a.kind)} ${JSON.stringify(clean(a.target))}${note}`, `  ${mark.padEnd(6)}`, " ".repeat(8)));
  }
  return lines;
}

// --- Findings and next step

const EMPTY_MOUNT = "App mount is empty without JavaScript. Confirm key text with --expect-text.";
const RESPONSE_PROBLEMS = {
  invalid_response: "The response could not be inspected.",
  status_not_200: "The response status must be 200.",
  not_html: "The response must be text/html.",
  unsupported_charset: "The page needs UTF-8 or US-ASCII.",
  response_set_cookie: "The origin sends Set-Cookie. Check for a cookie-free public version.",
  response_signed: "The response is signed and must stay intact.",
  cache_control_malformed: "Cache-Control is malformed.",
  cache_control_forbidden: "Cache-Control contains private, no-store or no-transform.",
  cache_control_not_public: "Cache-Control lacks public or a positive s-maxage. Only mark content public if it is identical for everyone.",
  cdn_cache_control_malformed: "A CDN cache header is malformed.",
  cdn_cache_control_forbidden: "A CDN cache header forbids rewriting.",
  content_length_invalid: "Content-Length is invalid.",
  too_large: "Content-Length exceeds --max-bytes.",
  body_unavailable: "There is no readable body.",
};

function tooLargeBlocker(decision, headers) {
  const maxBytes = isNum(decision?.maxBytes) && decision.maxBytes > 0 ? decision.maxBytes : null;
  const rawLen = headers?.get("content-length");
  const parsedLen = typeof rawLen === "string" && /^\d+$/.test(rawLen) ? Number(rawLen) : null;
  const actualBytes = Number.isSafeInteger(parsedLen) ? parsedLen : null;
  if (maxBytes === null) return RESPONSE_PROBLEMS.too_large;
  const suggested = suggestMaxBytes(actualBytes, maxBytes, { exact: actualBytes !== null });
  const cap = fmtInt(maxBytes);
  const retry =
    suggested !== null
      ? `; retry with --max-bytes ${suggested}.`
      : actualBytes !== null
        ? " and the CLI maximum."
        : ".";
  return actualBytes !== null
    ? `Content-Length (${fmtInt(actualBytes)} bytes) exceeds --max-bytes (${cap} bytes)${retry}`
    : `Content-Length exceeds --max-bytes (${cap} bytes)${retry}`;
}

function otherBlockers(decision, headers, verbose) {
  const others = list(decision?.blockers).slice(1);
  if (!others.length) return [];
  return ["Other blockers", ...others.flatMap(code => {
    const message = code === "too_large" ? tooLargeBlocker(decision, headers) : (RESPONSE_PROBLEMS[code] ?? clean(code));
    return wrap(verbose ? `${message} [${clean(code)}]` : message, "  - ", "    ");
  })];
}

/** Default text for findings whose own message lists selectors or scripts. */
const REVIEW_TEXT = {
  unparsed_inline_hiding_css: "Removed style blocks contain CSS hiding rules Marque can't evaluate.",
  css_hidden_content_revealed: "Text hidden by removed style blocks becomes visible. Add --forbid-text for retired copy.",
  partial_hydration_empty_mount: EMPTY_MOUNT,
  empty_app_mount: EMPTY_MOUNT,
};

const equivalentVerified = r => list(r.assertions).some(a => a.ok === true && a.reason === "verified_plain_html_equivalent");

/** Review findings to show by default: a specific CSS finding covers the rules Marque couldn't evaluate. */
export function reviewsOf(r) {
  const reviews = list(r.findings).filter(f => f.severity === "review");
  const explained = reviews.some(f => f.code === "responsive_duplicate_content" || f.code === "css_hidden_content_revealed");
  return explained ? reviews.filter(f => f.code !== "unparsed_inline_hiding_css") : reviews;
}

function reviewText(f, r) {
  if (f.code === "js_action_registration_hint") {
    const rest = equivalentVerified(r) ? "but a plain HTML equivalent is verified" : "so confirm a plain HTML form or link works";
    return `Removed scripts appear to register in-page tools, ${rest}.`;
  }
  if (f.code === "markdown_fallback_to_html" && r.markdown?.fallbackReason !== "markdown_not_preferred") {
    return `Markdown conversion fell back to compact HTML (${clean(r.markdown?.fallbackReason ?? "unknown").replaceAll("_", " ")}).`;
  }
  if (f.code === "visible_text_reduced" && isNum(r.stats?.visibleCharsBefore)) {
    return `Visible text shrank (${change(r.stats.visibleCharsBefore, r.stats.visibleCharsAfter)} chars).`;
  }
  return Object.hasOwn(REVIEW_TEXT, f.code) ? REVIEW_TEXT[f.code] : clean(f.message);
}

const bullets = texts => [...new Set(texts)].flatMap(text => wrap(text, "  - ", "    "));

function findingSections(r, verbose) {
  const all = list(r.findings);
  if (verbose) {
    return [section("Findings", all.flatMap(f => [`  [${clean(f.severity)}] ${clean(f.code)}`, ...wrap(clean(f.message), "    ")]))];
  }
  return [
    section("Blocked", bullets(all.filter(f => f.severity === "block").map(f => clean(f.message)))),
    section("Needs review", bullets(reviewsOf(r).map(f => reviewText(f, r)))),
  ];
}

/** "a", "a and b" or "a, b, and c". */
const joinActions = items =>
  items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;

/** Where to read the compact page, then a concrete action for each kind of finding it has. */
function reviewNext(r) {
  const codes = new Set(reviewsOf(r).map(f => f.code));
  const has = (...names) => names.some(name => codes.has(name));
  const actions = joinActions([
    has("responsive_duplicate_content") && "render each section once",
    has("responsive_pruned_unique_content") && "confirm nothing important is mobile-only or re-run with --no-prune-responsive-hidden",
    has("possible_counter_placeholder") && "put final counts in the initial HTML",
    has("css_hidden_content_revealed", "unparsed_inline_hiding_css") && "guard retired copy with --forbid-text",
    has("partial_hydration_empty_mount", "empty_app_mount") && "confirm key text with --expect-text",
    has("js_action_registration_hint") && !equivalentVerified(r) &&
      "test a plain HTML equivalent and pass --expect-tool <name> --verified-equivalent <name>",
    has("visible_text_reduced") && "find the missing text",
    has("js_only_form") && (r.configuredActions?.deliveredHtml > 0 || r.configuredActions?.deliveredMarkdown > 0
      ? "confirm the configured actions cover the script-only form"
      : "name the script-only form's fields or describe a GET action with --actions"),
    has("configured_action_html_unavailable") && "confirm only Markdown readers need the configured action",
    has("markdown_fallback_to_html") && "confirm readers can use compact HTML instead of Markdown",
  ].filter(Boolean));
  const saved = String(r.preview ?? "").startsWith("written to");
  const markdown = servesMarkdown(r);
  const inspect = saved
    ? `Read the saved ${markdown ? "Markdown" : "compact HTML"}.`
    : `Inspect with --preview-out page.${markdown ? "md" : "html"}.`;
  return actions ? `${inspect} ${actions[0].toUpperCase()}${actions.slice(1)}.` : inspect;
}

/** By default, tailored to review findings and without reason codes. */
function nextText(r, verbose) {
  if (!verbose && r.verdict === "review" && reviewsOf(r).length) return reviewNext(r);
  return clean(verbose ? r.nextAction : String(r.nextAction).replace(/ \[[a-z0-9_]+\]$/, ""));
}

/**
 * Plain-text summary for an 80-column terminal: by default what to decide, with
 * `verbose` also the recorded safe headers, asset labels and every finding by code.
 */
export function formatHuman(r, { verbose = false } = {}) {
  const headers = headerMap(r.responseHeaders);
  const path = r.target?.path ? `  ${clean(r.target.path)}` : "";
  const sections = [[`marque check: ${clean(r.verdict).toUpperCase()} (exit ${r.exitCode})${path}`]];
  if (r.error) sections.push(["Error", ...wrap(`${clean(r.error.code)}: ${clean(r.error.message)}`, "  ", "    ")]);
  sections.push(agentSection(r.agent), responseSection(r, headers, verbose));
  const optimized = verbose && headerMap(r.optimizedHeaders);
  if (optimized) sections.push(table("Local rewrite headers (simulated preview, not deployed)", allHeaderRows(optimized)));
  sections.push(resultSection(r, headers, verbose), configuredSection(r, verbose), availabilitySection(r, verbose), assertionSection(r, verbose), ...findingSections(r, verbose));
  sections.push(otherBlockers(r.decision, headers, verbose));
  if (list(r.questions).length) {
    sections.push(["Questions for the publisher (do not affect the verdict)", ...r.questions.flatMap(({ code, question }) =>
      wrap(clean(question) + (verbose ? ` [${clean(code)}]` : ""), "  - ", "    "))]);
  }
  if (r.nextAction) sections.push(["Next", ...wrap(nextText(r, verbose), "  ")]);
  if (!verbose && headers) {
    const more = isRewritten(r.decision) ? "more headers, removed scripts, and finding codes" : "more headers and details";
    sections.push([`Use --verbose for ${more}.`]);
  } else if (!verbose && (isRewritten(r.decision) || list(r.findings).length)) {
    sections.push(["Use --verbose for removed scripts and finding codes."]);
  }
  return `${sections.filter(s => s.length).map(s => s.join("\n")).join("\n\n")}\n`;
}
