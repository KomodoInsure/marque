// Static inspection of an original page and its Marque-transformed copy.
//
// What this module does: tokenizes both documents with core/html.mjs
// (inspectHtml's onToken stream, the single tokenizer), works out which text a reader that runs
// no JavaScript and loads no stylesheet would actually see, and compares the two
// views. It reports what the transform removed (in redacted form), signals that
// the page depended on script or CSS (OPT-01..OPT-04) and the result of the
// operator's assertions.
//
// What it never does: evaluate CSS or JavaScript, fetch or guess the contents of
// external bundles or stylesheets, or echo raw URLs, script bodies or markup.
// Only <style> rules of the simplest form (`.class`, `#id`, `tag.class`,
// `tag#id` with display:none / visibility:hidden) are applied, and compete for
// an element by !important, specificity and order. Other inline hiding CSS
// (compound/attribute selectors, @media/@supports, nested blocks) is not
// evaluated; when such a <style> block is removed the result is "review"
// (unparsed_inline_hiding_css) rather than a silent pass, unless the rule can
// match nothing on the page.
//
// Two more advisory checks look at what those removals do to the text. Neither
// changes the page or proves a defect:
//   responsive_duplicate_content  the same heading (or long text block) sits in
//     differently hidden @media variants, so all copies show at once;
//   possible_counter_placeholder  a standalone zero ("0K") with animation or
//     counter evidence loses the script that would have counted it up.

import {
  MARKDOWN_ACTION_MARKERS, compareActionContracts, controlRole, cssHiding, extractActionsFromTokens, hidesElement, parseMarkdownActions, prepareActions, previewActions,
  inconsistentInstructions, submitProblem,
} from "../core/actions.mjs";
import { NO_METADATA, OpenElements, decodeAttribute, decodeText, hasUnknownReference, inspectHtml } from "../core/html.mjs";
import { DESKTOP_VIEWPORT_PX, isEvaluatedWidthMediaBlock } from "../core/responsive.mjs";

const DEFAULT_BASE = "https://example.invalid/";

const RCDATA = new Set(["title", "textarea"]);
const RAWTEXT = new Set(["style", "xmp", "iframe", "noembed", "noframes"]);
const VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "keygen", "link",
  "meta", "param", "source", "track", "wbr",
]);
const HEAD_OK = new Set(["meta", "link", "title", "style", "script", "noscript", "base", "template"]);
const CHROME = new Set(["header", "nav", "footer"]);
const BLOCK = new Set([
  "address", "article", "aside", "blockquote", "br", "button", "caption", "dd", "details",
  "dialog", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1",
  "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "option", "p",
  "pre", "section", "select", "summary", "table", "tbody", "td", "tfoot", "th", "thead",
  "tr", "ul",
]);
// Start tags that close an open <p> (WHATWG "in body" insertion mode).
const P_CLOSERS = new Set([
  "address", "article", "aside", "blockquote", "center", "dd", "details", "dialog", "dir",
  "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3",
  "h4", "h5", "h6", "header", "hgroup", "hr", "li", "listing", "main", "menu", "nav", "ol",
  "p", "pre", "search", "section", "summary", "table", "ul", "xmp", "plaintext",
]);
const BUTTON_SCOPE = new Set(["applet", "caption", "html", "table", "td", "th", "marquee", "object", "template", "button"]);
// Implied end tags: start tag -> [elements it closes, elements that stop the search].
const IMPLIED = new Map([
  ["li", [new Set(["li"]), new Set(["ul", "ol", "menu", "table", "template"])]],
  ["dt", [new Set(["dt", "dd"]), new Set(["dl", "table", "template"])]],
  ["dd", [new Set(["dt", "dd"]), new Set(["dl", "table", "template"])]],
  ["tr", [new Set(["tr", "td", "th"]), new Set(["table", "tbody", "thead", "tfoot", "template"])]],
  ["td", [new Set(["td", "th"]), new Set(["tr", "table", "template"])]],
  ["th", [new Set(["td", "th"]), new Set(["tr", "table", "template"])]],
  ["tbody", [new Set(["tbody", "thead", "tfoot", "tr", "td", "th"]), new Set(["table", "template"])]],
  ["thead", [new Set(["tbody", "thead", "tfoot", "tr", "td", "th"]), new Set(["table", "template"])]],
  ["tfoot", [new Set(["tbody", "thead", "tfoot", "tr", "td", "th"]), new Set(["table", "template"])]],
  ["option", [new Set(["option"]), new Set(["select", "datalist", "optgroup", "template"])]],
  ["optgroup", [new Set(["optgroup", "option"]), new Set(["select", "template"])]],
]);
const P_ONLY = new Set(["p"]);

const MOUNT_IDS = new Map([
  ["root", "#root"], ["app", "#app"], ["__next", "#__next"], ["__nuxt", "#__nuxt"], ["___gatsby", "#___gatsby"],
]);
const HYDRATION_IDS = new Set(["__NEXT_DATA__", "__NUXT__", "__NUXT_DATA__", "__REMIX_CONTEXT__"]);
const HYDRATION_INLINE = /\bself\.__next_f\b|\bwindow\.__(?:NUXT|INITIAL_STATE|PRELOADED_STATE|APOLLO_STATE)__\b|\b__remixContext\b/;
const LARGE_JSON = 1024; // bytes of application/json that look like page state rather than a flag
const REGISTRATION_INLINE = /\bregisterTool\b|\bmodelContext\b/;
const REGISTRATION_SRC = /(?:^|[/_.-])tools?(?:\.[\w-]+)*\.[cm]?js$|webmcp|model-?context/i;
const SUSPENSE_SCRIPT = /\$R[CSXR]\s*[(=]/;
const AMOUNT = /(?:\p{Sc}|\b(?:usd|eur|gbp))\s?\d|\d\s?(?:\p{Sc}|usd\b|eur\b|gbp\b)/iu;
const PRICE_TOKENS =
  /[$€£¥]\s?\d|\d\s?(?:USD|EUR|GBP)\b|\/\s?(?:mo|month|yr|year|seat|user)\b|\bseats?\b|\bplans?\b|\btiers?\b|\bfree\b|\bannual(?:ly)?\b|\bmonthly\b|\blegacy\b|\bretired\b|\bdiscontinued\b|\bper (?:month|year|user|seat)\b/i;
const MAX_UNPARSED_HIDING = 20; // distinct unparsed hiding rules kept per document
const LIST_SHOWN = 3; // items named in a finding before "+N more"
const TINY_MAIN = 200; // visible non-chrome characters
const EMPTY_MOUNT = 20;

// responsive_duplicate_content
const MAX_MEDIA_SELECTORS = 256; // simple selectors kept per document, per direction
const MAX_MEDIA_CONDITIONS = 16; // distinct @media conditions kept per selector
const MAX_MEDIA_CONDITION = 200; // characters; blocks with longer conditions are not compared
const MAX_HEADINGS = 500;
const MAX_TEXT_BLOCKS = 300;
const MAX_COPY_TEXT = 4000; // longer headings and blocks are not compared
const HEADING = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const TEXT_BLOCK = new Set(["p", "li", "blockquote", "dd", "figcaption"]);
const NOT_COPY = new Set(["form", "button", "a"]);

// possible_counter_placeholder
const MAX_ZEROS = 2000;
const NEARBY_TEXT = 240;
const COUNTER_ELEMENT = new Set([
  "div", "span", "p", "strong", "b", "em", "h1", "h2", "h3", "h4", "h5", "h6", "dd", "dt", "td", "li",
  "output", "data", "figure", "figcaption", "small", "mark",
]);
const NOT_COUNTER = new Set(["code", "pre", "kbd", "samp", "option", "textarea"]);
const ZERO_SUFFIXED = /^0(?:\.0+)?\s*([kmb]\+?|\+)$/i;
const ZERO_PLAIN = /^0(?:\.0+)?$/;
// Text touching the zero that makes it part of a price, percentage, unit, time, range or longer number.
const JOINED_BEFORE = /(?:[$€£¥₹₩]\s*|[\d.,:/-])$/;
const JOINED_AFTER = /^(?:\s*%|[\d:/]|px\b|ms\b|[-–]\d)/i;
const REAL_ZERO =
  /\b(?:free|price|pricing|cost|costs|fee|fees|plan|plans|tier|tiers|deductible|deposit|trial|per\s+(?:month|year|seat|user)|monthly|annually|usd|eur|gbp|kelvin|absolute\s+zero|celsius|fahrenheit|error|code|status|exit|cart|items?\s+in\s+cart|notifications?|unread|balance|remaining|left)\b|[$€£¥₹₩]/i;
const COUNTER_ATTRS = [
  "data-count", "data-count-to", "data-target", "data-to", "data-end", "data-counter", "data-value", "data-number", "data-stat",
];
const COUNTER_NAME = /(?:^|[-_\s])(?:countup|counter-?up|odometer|animate-?number|number-?counter|stat-?counter)(?:$|[-_\s])/i;
const TABULAR_NUMS = /\bfont-variant-numeric\s*:[^;]*\btabular-nums\b/i;
const REVEAL_OPACITY = /(?:^|;)\s*opacity\s*:\s*0(?:\.0+|%|\.0*1)?(?:\s*!important)?\s*(?:;|$)/i;
const REVEAL_TRANSFORM = /(?:^|;)\s*transform\s*:/i;
const COUNTING_PHRASE = /\bcounting\b/i;
const METRIC_WORD =
  /\b(?:policies|customers|users|teams|companies|businesses|members|downloads|requests|transactions|orders|reviews|deployments|projects|subscribers|clients|patients|employees|countries|integrations|active|served|processed|delivered|analyzed|tracked|protected|trusted)\b/i;

class ParseError extends Error {
  constructor(what) {
    super(`cannot parse HTML: ${what}`);
    this.code = "unparseable_html";
  }
}

// ---------------------------------------------------------------------------
// Small helpers

/** Collapse whitespace (including NBSP and friends) and drop zero-width characters. */
export function normalizeText(s) {
  return String(s)
    .replace(/[\u200b\u200c\u200d\u2060\ufeff\u00ad]/g, "")
    .replace(/[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g, " ")
    .trim();
}

function countChars(text) {
  const m = text.match(/[\p{L}\p{N}\p{Sc}]/gu);
  return m ? m.length : 0;
}

/** Operator-supplied strings echoed back: no control characters, bounded length. */
function safeEcho(value, max = 120) {
  const s = String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}\u2026` : s;
}

/** Identifiers (ids, class names, tool names) reduced to a safe token. */
function safeIdent(value, max = 64) {
  const s = String(value).replace(/[^\w.:-]/g, "");
  return s.length > max ? s.slice(0, max) : s;
}

function validBase(baseUrl) {
  try {
    const u = new URL(String(baseUrl));
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : DEFAULT_BASE;
  } catch {
    return DEFAULT_BASE;
  }
}

function looksSecret(segment) {
  let seg = segment;
  try {
    seg = decodeURIComponent(segment);
  } catch {
    /* keep raw */
  }
  if (seg.includes("://")) return true; // an escaped URL, which has an origin of its own
  if (seg.length < 24) return false;
  if (/^[0-9a-f]{24,}$/i.test(seg)) return true; // hex digests, session ids
  if (/^eyJ[\w-]+\.[\w-]+/.test(seg)) return true; // JWT
  return seg.length >= 32 && !seg.includes(".") && /[a-z]/.test(seg) && /[A-Z]/.test(seg) && /\d/.test(seg);
}

/**
 * Reduce a URL or href to a safe pathname: no origin, userinfo, query, hash or
 * control characters; long token-like path segments, and the scheme and host of a
 * URL inside the path, become ":redacted".
 * Non-HTTP(S) URLs become a bracketed scheme label such as "[javascript-url]".
 */
export function redactUrlPath(raw, baseUrl = DEFAULT_BASE) {
  const cleaned = String(raw ?? "").replace(/[\u0000-\u0020\u007f-\u009f]/g, "");
  let url;
  try {
    url = new URL(cleaned, validBase(baseUrl));
  } catch {
    return "[invalid-url]";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    const scheme = url.protocol.slice(0, -1).toLowerCase().replace(/[^a-z0-9+.-]/g, "").slice(0, 16);
    return `[${scheme || "unknown"}-url]`;
  }
  let path = url.pathname
    .replace(/[a-z][a-z0-9+.-]{0,31}:\/\/[^/]*/gi, ":redacted")
    .split("/")
    .map((seg) => (looksSecret(seg) ? ":redacted" : seg))
    .join("/");
  if (path.length > 160) path = `${path.slice(0, 157)}...`;
  return path || "/";
}

/** origin + pathname of `raw` resolved against `baseUrl`, for comparisons only (never output). */
function resolveKey(raw, baseUrl) {
  try {
    const u = new URL(String(raw ?? "").replace(/[\u0000-\u0020\u007f-\u009f]/g, ""), baseUrl);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.origin}${u.pathname}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Simple CSS hiding rules

function parseSimpleSelector(sel) {
  const m = /^([a-zA-Z][a-zA-Z0-9-]*)?([.#])(-?[_a-zA-Z\u00a0-\uffff][\w\u00a0-\uffff-]*)$/.exec(sel.trim());
  if (!m) return null;
  return `${m[1] ? m[1].toLowerCase() : "*"}${m[2]}${m[3]}`;
}

const HIDING_DECL = /\bdisplay\s*:\s*none\b|\bvisibility\s*:\s*(?:hidden|collapse)\b/i;
// Hiding rules that only restate what the HTML already means (normalize.css
// and similar resets). They hide nothing a reader without CSS would see.
const UA_EQUIVALENT = new Set([
  "[hidden]", "template", "audio:not([controls])", "dialog:not([open])", "noscript", "script", "style",
  "input[type=hidden]", "[type=hidden]", "[hidden]:not([hidden=until-found])",
  "[hidden]:where(:not([hidden=until-found]))", // Tailwind's reset
]);
// Pseudo-elements that stand for content of the page. Any other is a box without any, such as a scrollbar,
// a <summary> marker or generated content.
const CONTENT_PSEUDO = new Set(["slotted", "part", "details-content"]);
// Values of display that show an element. A value a browser does not know has no effect, and var() may be anything.
const SHOWN_DISPLAY = new Set((
  "block inline inline-block flex inline-flex grid inline-grid contents flow-root list-item run-in table inline-table table-row table-cell " +
  "table-row-group table-header-group table-footer-group table-column table-column-group table-caption ruby ruby-base ruby-text math " +
  "-webkit-box -webkit-inline-box -webkit-flex -webkit-inline-flex initial inherit unset revert"
).split(" "));
const DISPLAY_PAIR = /^(?:(?:block|inline|run-in) (?:flow|flow-root|table|flex|grid|ruby|math)|(?:flow|flow-root|table|flex|grid|ruby|math) (?:block|inline|run-in)|(?:(?:block|inline|flow|flow-root) )*list-item(?: (?:block|inline|flow|flow-root))*)$/;
// Comments, strings and unquoted URLs. An unclosed string ends with its line, the others with the style sheet.
const CSS_TOKEN = /\/\*[^]*?(?:\*\/|$)|"(?:\\[^]|[^"\\\n])*"?|'(?:\\[^]|[^'\\\n])*'?|\burl\(\s*(?!["'\s])(?:\\[^]|[^)\\])*/gi;
const MAX_NESTING = 8; // nested blocks read before giving up on a rule
const MAX_SELECTOR = 1000; // characters; longer ones are taken to match something
// Media queries that apply only to print never hide anything on screen.
const PRINT_ONLY = /^@media\s+(?:only\s+)?print\s*$/i;

/** Whether some query of an @media prelude can match a screen (not only print or speech). */
function screenMedia(prelude) {
  return /^@media\b/i.test(prelude) &&
    prelude.slice(6).split(",").some((q) => !/^\s*(?:only\s+)?(?:print|speech)\b/i.test(q));
}

/** One spelling per @media prelude: `@media (max-width: 9px)` becomes "@media(max-width:9px)". */
function normalizeMedia(prelude) {
  return prelude.toLowerCase().replace(/\s+/g, " ").replace(/ ?([():,<>=]) ?/g, "$1").trim();
}

/** Record that `key` applies under the @media condition `cond`, within the caps. */
function addCondition(map, key, cond) {
  const conds = map.get(key);
  if (conds) {
    if (conds.size < MAX_MEDIA_CONDITIONS) conds.add(cond);
  } else if (map.size < MAX_MEDIA_SELECTORS) map.set(key, new Set([cond]));
}

/** The (selector, condition) pairs of `map` that `kept` does not have. */
function removedConditions(map, kept) {
  const out = new Map();
  for (const [key, conds] of map) {
    const gone = [...conds].filter((cond) => !kept.get(key)?.has(cond));
    if (gone.length) out.set(key, gone);
  }
  return out;
}

/** parseSimpleSelector that also reads CSS escapes: `.md\:hidden` becomes "*.md:hidden". */
function parseEscapedSelector(sel) {
  if (!sel.includes("\\")) return parseSimpleSelector(sel);
  const m = /^([a-zA-Z][a-zA-Z0-9-]*)?([.#])((?:\\(?:[0-9a-fA-F]{1,6}\s|[^\n])|[\w\u00a0-\uffff-])+)$/.exec(sel.trim());
  if (!m) return null;
  return `${m[1] ? m[1].toLowerCase() : "*"}${m[2]}${unescapeCss(m[3])}`;
}

/**
 * What a declaration block does to display and visibility: "hide", "show" or null (not set).
 * `important` names the properties set with !important, which no later plain declaration replaces.
 */
function hidingEffect(body) {
  const effect = { display: null, vis: null, important: new Set() };
  for (const d of body.split(";")) {
    const m = /^(display|visibility)\s*:\s*([^!]*)(!\s*important$)?/.exec(d.trim().toLowerCase());
    if (!m) continue;
    const property = m[1] === "display" ? "display" : "vis";
    const important = m[3] !== undefined;
    const set = m[2].trim().replace(/\s+/g, " ");
    let value = null;
    if (property === "display") {
      if (/^none\b/.test(set)) value = "hide";
      else if (SHOWN_DISPLAY.has(set) || DISPLAY_PAIR.test(set)) value = "show";
    } else if (/^(?:hidden|collapse)\b/.test(set)) value = "hide";
    else if (set === "visible") value = "show";
    if (value === null || (effect.important.has(property) && !important)) continue;
    effect[property] = value;
    if (important) effect.important.add(property);
  }
  return effect;
}

/** Whether of two declarations of one property `a` wins over `b`: by !important, then specificity, then order. */
const outranks = (a, b) =>
  a.important !== b.important ? a.important : a.specificity !== b.specificity ? a.specificity > b.specificity : a.order > b.order;

/** The specificity of a simple selector key: "*.x" < "p.x" < "*#x" < "p#x". */
const specificityOf = (key) => (key[key.search(/[.#]/)] === "#" ? 2 : 0) + (key.startsWith("*") ? 0 : 1);

/** Index just past the "}" matching the "{" at `open` (end of input when unclosed). */
function blockEnd(css, open) {
  let depth = 1;
  let j = open + 1;
  while (j < css.length && depth) {
    if (css[j] === "{") depth++;
    else if (css[j] === "}") depth--;
    j++;
  }
  return j;
}

/**
 * Add the simple selectors that direct rules of one @media body hide or show to
 * `hides` / `shows`, under the block's condition `cond`. Later rules of the
 * same body win; nested blocks are skipped.
 */
function scanMediaBody(body, cond, hides, shows) {
  const display = new Map(); // selector key -> "hide" | "show"
  const vis = new Map();
  for (let i = 0; ; ) {
    const brace = body.indexOf("{", i);
    if (brace === -1) break;
    const prelude = body.slice(i, brace).trim();
    const end = blockEnd(body, brace);
    const decls = body.slice(brace + 1, end - 1);
    i = end;
    if (prelude.includes("@") || decls.includes("{")) continue;
    const effect = hidingEffect(decls);
    if (!effect.display && !effect.vis) continue;
    for (const sel of splitSelectors(prelude)) {
      const key = parseEscapedSelector(sel);
      if (!key) continue;
      if (effect.display) display.set(key, effect.display);
      if (effect.vis) vis.set(key, effect.vis);
    }
  }
  for (const key of new Set([...display.keys(), ...vis.keys()])) {
    const hidden = display.get(key) === "hide" || vis.get(key) === "hide";
    addCondition(hidden ? hides : shows, key, cond);
  }
}

/**
 * Every ".class", "#id" and "[attribute" on the page's elements, in lowercase, to tell which
 * selectors can match one. Null when a class or id has a character reference core does not know.
 */
function pageFeatures(tokens) {
  const features = new Set();
  for (const t of tokens) {
    if (t.kind !== "tag" || t.end || t.inert) continue;
    for (const [name, value] of Object.entries(t.attrs)) {
      if ((name === "id" || name === "class") && hasUnknownReference(value)) return null;
      features.add(`[${name}`);
      if (name === "id") features.add(`#${decodeAttribute(value).toLowerCase()}`);
      else if (name === "class") for (const c of decodeAttribute(value).toLowerCase().split(/[\t\n\f\r ]+/)) features.add(`.${c}`);
    }
  }
  return features;
}

const unescapeCss = (name) =>
  name.replace(/\\(?:([0-9a-fA-F]{1,6})\s?|(.))/g, (_, hex, ch) => {
    if (hex === undefined) return ch;
    const cp = parseInt(hex, 16);
    return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
  });

// Each escape can be read in one way only, so that a mismatch is found in linear time.
const CSS_NAME = String.raw`(?:\\(?:(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{1,5}(?![0-9a-fA-F]))\s?|[^\n0-9a-fA-F])|[\w\u00a0-\uffff-])+`;
const CSS_STRING = String.raw`"(?:\\[^]|[^"\\\n])*"|'(?:\\[^]|[^'\\\n])*'`;
const SELECTOR_PART = new RegExp(
  `(?<space>[\\s>+~]+)|(?<sign>[.#])(?<name>${CSS_NAME})|\\[\\s*(?<attribute>${CSS_NAME})\\s*(?:[~|^$*]?=\\s*(?:${CSS_STRING}|${CSS_NAME})\\s*(?:[is]\\s*)?)?\\]` +
    `|(?<colons>::?)(?<pseudo>${CSS_NAME})|(?<open>\\()|\\*|(?<type>${CSS_NAME})`,
  "yi",
);
const IN_PARENTHESES = new RegExp(`${CSS_STRING}|\\\\[^]|[^"'\\\\]`, "y");

/**
 * What the last compound of a selector asks of the element it hides: `features` as in
 * pageFeatures(), and whether it is a pseudo-element's box. What is in parentheses may be
 * an alternative or a negation, and is skipped. Null when anything in it is not understood.
 */
function selectorSubject(sel) {
  let subject = { features: [], isBox: false };
  for (let at = 0; at < sel.length; ) {
    SELECTOR_PART.lastIndex = at;
    const groups = SELECTOR_PART.exec(sel)?.groups;
    if (groups === undefined) return null;
    at = SELECTOR_PART.lastIndex;
    if (groups.space) subject = { features: [], isBox: false };
    else if (groups.name) subject.features.push((groups.sign + unescapeCss(groups.name)).toLowerCase());
    else if (groups.attribute) subject.features.push(`[${unescapeCss(groups.attribute)}`.toLowerCase());
    else if (groups.pseudo) {
      const name = groups.pseudo.toLowerCase();
      if (groups.colons === "::" ? !CONTENT_PSEUDO.has(name) : name === "before" || name === "after") subject.isBox = true;
    } else if (groups.open) {
      for (let depth = 1; depth > 0; at = IN_PARENTHESES.lastIndex) {
        IN_PARENTHESES.lastIndex = at;
        const [part] = IN_PARENTHESES.exec(sel) ?? [];
        if (part === undefined) return null;
        if (part === "(") depth++;
        else if (part === ")") depth--;
      }
    }
  }
  return subject;
}

/**
 * Whether a hiding rule with this selector surely hides no text of the page: it
 * styles a pseudo-element, repeats what HTML means anyway, or is for an element of
 * which the page has nothing, neither a class nor an id nor an attribute. Style
 * sheets that serve a whole site are full of those. Anything unclear is not harmless.
 */
function isHarmless(selector, features) {
  const sel = selector.trim();
  if (sel.length > MAX_SELECTOR) return false;
  if (UA_EQUIVALENT.has(sel.toLowerCase().replace(/\s+/g, " ").replace(/["']/g, ""))) return true;
  const subject = selectorSubject(sel);
  if (subject === null) return false;
  if (subject.isBox) return true;
  return features !== null && subject.features.length > 0 && !subject.features.some((feature) => features.has(feature));
}

/**
 * Whether a rule somewhere in the body of a nested block may hide text of the page.
 * `prelude` is what the block's own declarations apply to, `outer` whether that is harmless around it.
 */
function mayHide(body, prelude, features, outer = false, depth = 0) {
  if (depth > MAX_NESTING) return true;
  const harmless = prelude.startsWith("@") ? outer : splitSelectors(prelude).every((sel) => isHarmless(sel, features));
  let own = ""; // the declarations of the block itself
  for (let i = 0; ; ) {
    const brace = body.indexOf("{", i);
    if (brace === -1) return !harmless && HIDING_DECL.test(own + body.slice(i));
    const before = body.slice(i, brace);
    const from = before.lastIndexOf(";") + 1;
    own += before.slice(0, from);
    const nested = before.slice(from).trim();
    const end = blockEnd(body, brace);
    const inner = body.slice(brace + 1, end - 1);
    i = end;
    if (!HIDING_DECL.test(inner) || PRINT_ONLY.test(nested.replace(/\s+/g, " "))) continue;
    if (mayHide(inner, nested, features, harmless, depth + 1)) return true;
  }
}

function unparsedLabel(text) {
  // Selectors are page content: drop "<" and URL schemes so no markup or URL is echoed.
  return safeEcho(String(text).replace(/</g, "").replace(/\b[a-z][\w+.-]*:\/\//gi, ""), 80);
}

/** Split a selector list on top-level commas (not those inside :not(...), :is(...), [...]). */
function splitSelectors(prelude) {
  const out = [];
  let depth = 0;
  let start = 0;
  let quote = "";
  for (let k = 0; k < prelude.length; k++) {
    const c = prelude[k];
    if (c === "\\") k++;
    else if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if ((c === ")" || c === "]") && depth > 0) depth--;
    else if (c === "," && depth === 0) {
      out.push(prelude.slice(start, k));
      start = k + 1;
    }
  }
  out.push(prelude.slice(start));
  return out.map((x) => x.trim()).filter(Boolean);
}

/**
 * Scan a stylesheet's hiding rules. `rules` maps the simple selectors of its top-level
 * rules to what they do to display and visibility, for matchRule().
 * `unparsed` lists hiding CSS this static check does not evaluate: compound,
 * descendant, attribute or pseudo-class selectors of a top-level hiding rule,
 * and at-rules / nested blocks whose body contains a hiding declaration. Those
 * that hide no text of the page with these pageFeatures() are left out.
 * `mediaHide` and `mediaShow` map the simple selectors that top-level,
 * non-print @media blocks hide or show to the normalized conditions doing so.
 * They only feed responsive_duplicate_content; the blocks stay in `unparsed`.
 */
function scanHidingRules(css, features = new Set(), { evaluateWidthMedia = false } = {}) {
  // display and visibility cascade independently: `visibility: visible` never
  // un-hides `display: none`, and `display: block` never un-hides `visibility: hidden`.
  const rules = new Map(); // selector key -> { display, vis }, each { value, important, specificity, order } or null
  let order = 0;
  const unparsed = [];
  const mediaHide = new Map(); // selector key -> Set of @media conditions
  const mediaShow = new Map();
  const note = (text) => {
    const label = unparsedLabel(text);
    if (label && !unparsed.includes(label) && unparsed.length < MAX_UNPARSED_HIDING) unparsed.push(label);
  };
  // Braces and semicolons in strings and URLs end nothing.
  const src = String(css).replace(CSS_TOKEN, (part) => (part.startsWith("/*") ? " " : part.replace(/[{};]/g, "_")));
  let i = 0;
  while (i < src.length) {
    const brace = src.indexOf("{", i);
    const semi = src.indexOf(";", i);
    if (brace === -1) break;
    if (semi !== -1 && semi < brace && src.slice(i, semi).trim().startsWith("@")) {
      i = semi + 1; // @import / @charset statement
      continue;
    }
    const prelude = src.slice(i, brace).replace(/^[\s}]+/, "").trim();
    const end = blockEnd(src, brace);
    const body = src.slice(brace + 1, end - 1);
    i = end;
    if (prelude.startsWith("@") || body.includes("{")) {
      if (screenMedia(prelude)) {
        const cond = normalizeMedia(prelude);
        if (cond.length <= MAX_MEDIA_CONDITION) scanMediaBody(body, cond, mediaHide, mediaShow);
      }
      if (
        HIDING_DECL.test(body) &&
        !PRINT_ONLY.test(prelude.replace(/\s+/g, " ")) &&
        !(evaluateWidthMedia && isEvaluatedWidthMediaBlock(prelude, body, DESKTOP_VIEWPORT_PX, (sel) => isHarmless(sel, features))) &&
        mayHide(body, prelude, features)
      ) {
        note(prelude.startsWith("@") ? prelude : `nested rules in ${prelude}`);
      }
      continue;
    }
    const effect = hidingEffect(body);
    if (!effect.display && !effect.vis) continue;
    order++;
    for (const sel of splitSelectors(prelude)) {
      const key = parseSimpleSelector(sel);
      if (!key) {
        if ((effect.display === "hide" || effect.vis === "hide") && !isHarmless(sel, features)) note(sel);
        continue;
      }
      const rule = rules.get(key) ?? { display: null, vis: null };
      for (const property of ["display", "vis"]) {
        if (!effect[property]) continue;
        const declared = { value: effect[property], important: effect.important.has(property), specificity: specificityOf(key), order };
        if (!rule[property] || outranks(declared, rule[property])) rule[property] = declared;
      }
      rules.set(key, rule);
    }
  }
  return { rules, unparsed, mediaHide, mediaShow };
}

const hides = (rule) => rule.display?.value === "hide" || rule.vis?.value === "hide";

/**
 * Selectors hidden by simple top-level rules of a stylesheet, in source order
 * (a later `.x { display: block }` un-hides `.x`). Rules inside at-rules
 * (@media, @supports...) and compound/descendant selectors are conditional and
 * not applied here (extractDocument reports them as `unparsedHidingRules`).
 * Returns keys like "*.legacy-tier", "p#old".
 */
export function parseHidingRules(css) {
  return new Set([...scanHidingRules(css).rules].filter(([, rule]) => hides(rule)).map(([key]) => key));
}

/** Rules for matchRule() from a list of hidden selectors. */
function rulesHiding(input) {
  const out = new Map();
  for (const raw of input ?? []) {
    let s = String(raw).trim();
    if (s.startsWith("*")) s = s.slice(1); // keys from parseHidingRules
    if (!s) continue;
    const key = parseSimpleSelector(/[.#]/.test(s) ? s : `.${s}`); // bare name: a class
    if (key) out.set(key, { display: { value: "hide", important: false, specificity: specificityOf(key), order: 0 }, vis: null });
  }
  return out;
}

/**
 * The selector in `rules` that hides the element, or null. As in a browser, the rules
 * that match it compete for each property: a tab panel hidden by `.pane` is shown by
 * a later `.active { display: block }`.
 */
function matchRule(rules, name, attrs) {
  if (!rules.size) return null;
  const won = { display: null, vis: null };
  const winner = { display: null, vis: null };
  const names = (attrs.get("class") ?? "").split(/[\t\n\f\r ]+/).filter(Boolean).map((c) => `.${c}`);
  if (attrs.get("id")) names.unshift(`#${attrs.get("id")}`);
  for (const n of names) {
    for (const key of [`*${n}`, `${name}${n}`]) {
      const rule = rules.get(key);
      if (!rule) continue;
      for (const property of ["display", "vis"]) {
        if (!rule[property] || (won[property] && !outranks(rule[property], won[property]))) continue;
        won[property] = rule[property];
        winner[property] = key;
      }
    }
  }
  return won.display?.value === "hide" ? winner.display : won.vis?.value === "hide" ? winner.vis : null;
}

/** The @media conditions of every selector in `rules` that matches the element, each prefixed with `tag`. */
function matchConditions(rules, name, attrs, tag) {
  const out = [];
  if (!rules.size) return out;
  const names = (attrs.get("class") ?? "").split(/[\t\n\f\r ]+/).filter(Boolean).map((c) => `.${c}`);
  if (attrs.get("id")) names.push(`#${attrs.get("id")}`);
  for (const n of names) {
    for (const k of [`*${n}`, `${name}${n}`]) for (const cond of rules.get(k) ?? []) out.push(tag + cond);
  }
  return out;
}

function displayLabel(key) {
  return safeIdent(key.startsWith("*") ? key.slice(1) : key);
}

// ---------------------------------------------------------------------------
// Document walk, driven by core's tokenizer (inspectHtml's onToken stream).
// Core decides where every tag, script, style, comment and text run begins
// and ends, and which text is hidden by `hidden`, closed <dialog>, <noscript>
// and inert <template>. This module only layers operator diagnostics on top:
// element nesting with implied end tags, aria-hidden / inline-style / `inert`
// / <style>-rule hiding, chrome vs main text, app mounts, forms and their
// enabled controls, links, and the redacted asset inventory.

const CORE_FAILURES = new Set(["malformed_html", "empty_body", "nul_byte", "too_large"]);

function tokenizeWithCore(html, { pruneResponsiveHidden = false } = {}) {
  const tokens = [];
  let pruneRanges = [];
  let pruneMeta = { limitExceeded: false, aborted: false };
  const res = inspectHtml(html, {
    maxBytes: Number.MAX_SAFE_INTEGER, // size limits belong to the caller, not the analysis
    minTextLength: 1,
    pruneResponsiveHidden,
    onToken: (t) => tokens.push(t),
    onResponsivePrune: (ranges, meta) => {
      pruneRanges = ranges;
      if (meta) pruneMeta = meta;
    },
  });
  if (CORE_FAILURES.has(res.reason)) throw new ParseError(res.reason);
  return { tokens, reason: res.reason, pruneRanges, pruneMeta };
}

function scriptType(attrs) {
  const t = (attrs.get("type") ?? "").split(";")[0].trim().toLowerCase();
  if (t === "application/ld+json") return { kind: "jsonld", type: t };
  if (t === "application/json" || t.endsWith("+json")) return { kind: "json", type: t };
  if (
    t === "" || t === "module" || t === "text/javascript" || t === "application/javascript" ||
    t === "text/ecmascript" || t === "application/ecmascript" || t === "text/jsx" || t === "text/babel"
  ) return { kind: "js", type: t };
  return { kind: "other", type: t.replace(/[^\w./+-]/g, "").slice(0, 48) };
}

/**
 * Whether an element hides its subtree, by core's rule for forms and Markdown.
 * Core's token flags are not enough: without implied end tags an unclosed
 * `<p hidden>` would hide every later sibling paragraph, so the element stack
 * here (which closes <p>, <li>, <td>... like a browser) decides.
 */
const selfHidden = (name, attrs, isHtml) =>
  isHtml && hidesElement(name, (key) => (attrs.has(key) ? decodeAttribute(attrs.get(key)) : undefined));

function inertHref(raw) {
  const v = String(raw).replace(/[\u0000-\u0020\u007f-\u009f]/g, "");
  return v === "" || v.startsWith("#") || /^javascript:/i.test(v);
}

/** Fixed label for a standalone zero figure ("0K", "0M+", "0+", "0"), or null. */
function zeroLabel(text) {
  const m = ZERO_SUFFIXED.exec(text);
  if (m) return `0${m[1].toUpperCase()}`;
  return ZERO_PLAIN.test(text) ? "0" : null;
}

function walk(tokens, { own, ext, documentUrl, baseUrl, responsiveHide, responsiveShow }) {
  const doc = {
    visible: [],
    hidden: [],
    revealed: [], // { selector, text, chars }: visible here, hidden by `ext` rules
    visibleChars: 0,
    hiddenChars: 0,
    mainChars: 0,
    chromeChars: 0,
    otherChars: 0,
    mounts: [], // { label, chars }
    scripts: [], // { label, kind, srcPath, registrationHint, hydration, suspense }
    stylesCount: 0,
    inlineStyleAttrsCount: 0, // style="" on ordinary elements; values are never kept
    stylesheetLinks: [],
    preloadLinks: [],
    canonical: [], // resolve keys
    links: [], // { key, raw, usable }
    forms: [], // see the <form> branch of onStartTag
    controls: [], // { role, owner, formAttr, hidden, disabled, named }, given to their forms after the walk
    jsonLdCount: 0,
    hasAgentSearchMeta: false,
    suspenseMarkers: [],
    headings: [], // { text, variant }: only when responsive rules are given
    textBlocks: [], // same shape
    zeros: [], // { label, from, to, spots: [{ el, parents }] }: standalone zero figures
    content: null, // text(el, max), before(zero), after(zero) over the content log below
  };
  // Visible body text outside header/nav/footer and <svg>/<math>, as runs with
  // collapsed whitespace. Each element keeps its [from, to) range, so reading
  // the text of a small element never rescans the document.
  const runs = [];
  let runChars = 0;
  const elementText = (el, max, separator = "") =>
    el.charsTo - el.charsFrom > max * 2 ? null : normalizeText(runs.slice(el.from, el.to).join(separator));
  doc.content = {
    body: () => normalizeText(runs.join(" ")),
    // Runs are spaced apart: `<b>0K</b><i>users</i>` reads as two words.
    text: (el, max) => elementText(el, max, " "),
    before: (z) => runs.slice(Math.max(0, z.from - 2), z.from).join(""),
    after: (z) => runs.slice(z.to, z.to + 2).join(""),
  };
  const responsive = responsiveHide.size > 0 || responsiveShow.size > 0;
  let lastBlockFrom = -1;
  let retired = 0; // open elements hidden by `ext` that no removed @media rule shows
  let notCopy = 0;
  let notCounter = 0;
  let lastLiteralFrom = -1; // start of the last <code>, <pre>... that held text
  const stack = [];
  const openMounts = [];
  const templates = []; // mirrors core: true when the <template> is inert
  let inert = 0;
  let hide = 0;
  let extHide = 0;
  let chrome = 0;
  let main = 0;
  let quiet = 0; // <noscript>, <title> and other raw-text elements whose text is never shown
  let disabledSets = 0; // open <fieldset disabled>
  let foreign = 0;
  let inHead = false;
  let inlineN = 0;
  let jsonLdN = 0;

  const push = (el) => {
    stack.push(el);
    el.from = runs.length;
    el.charsFrom = runChars;
    if (el.retired) retired++;
    if (NOT_COPY.has(el.name)) notCopy++;
    if (NOT_COUNTER.has(el.name)) notCounter++;
    if (el.hide) hide++;
    if (el.ext) extHide++;
    if (el.chrome) chrome++;
    if (el.main) main++;
    if (el.quiet) quiet++;
    if (el.disabledSet) disabledSets++;
    if (el.foreign) foreign++;
    if (el.mount) openMounts.push(el.mount);
  };
  const pop = () => {
    const el = stack.at(-1);
    el.to = runs.length;
    el.charsTo = runChars;
    if (el.to > el.from) {
      if (el.readerLink && !stack.some(parent => parent.name === "aside") &&
          /\b(?:exceptions?|exclusions?|special cases?|restrictions?)\b/i.test(elementText(el, 180) ?? "")) {
        doc.content.hasExceptionLink = true;
      }
      if (el.name === "aside" && /\b(?:except|exceptions?|exclusions?|restrictions?|fees?|surcharge|subject to|only applies|not included|ineligible)\b/i.test(elementText(el, 2000, " ") ?? "")) {
        doc.content.asideCaveat = true;
      }
      if (el.name === "thead" && el.rows > 1) doc.content.groupedHeaders = true;
      if (responsive) recordCopy(el);
      if (NOT_COUNTER.has(el.name)) lastLiteralFrom = el.from;
      recordZero(el);
    }
    stack.pop();
    if (el.retired) retired--;
    if (NOT_COPY.has(el.name)) notCopy--;
    if (NOT_COUNTER.has(el.name)) notCounter--;
    if (el.hide) hide--;
    if (el.ext) extHide--;
    if (el.chrome) chrome--;
    if (el.main) main--;
    if (el.quiet) quiet--;
    if (el.disabledSet) disabledSets--;
    if (el.foreign) foreign--;
    if (el.mount) {
      openMounts.splice(openMounts.lastIndexOf(el.mount), 1);
      doc.mounts.push(el.mount);
    }
    if (BLOCK.has(el.name)) boundary();
  };
  const popTo = (idx) => {
    while (stack.length > idx) pop();
  };
  const closeImplied = (names, stops) => {
    for (let k = stack.length - 1; k >= 0; k--) {
      const n = stack[k].name;
      if (names.has(n)) return popTo(k);
      if (stops.has(n)) return;
    }
  };
  const topExt = () => {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k].ext) return stack[k].ext;
    return "";
  };
  const nearestForm = () => {
    for (let k = stack.length - 1; k >= 0; k--) if (stack[k].form) return stack[k].form;
    return null;
  };
  function boundary() {
    if (inert || quiet || inHead) return;
    (hide ? doc.hidden : doc.visible).push(" ");
    logRun(" ");
  }
  function logRun(text) {
    if (hide || chrome || foreign || retired) return;
    const run = text.replace(/\s+/g, " ");
    if (!run || (run === " " && runs.at(-1)?.endsWith(" "))) return;
    runs.push(run);
    runChars += run.length;
  }
  /** Keep a substantive heading or text block with the responsive rules that apply to it. */
  function recordCopy(el) {
    const heading = HEADING.has(el.name);
    if (!heading && (!TEXT_BLOCK.has(el.name) || notCopy || lastBlockFrom >= el.from)) return;
    const into = heading ? doc.headings : doc.textBlocks;
    if (into.length >= (heading ? MAX_HEADINGS : MAX_TEXT_BLOCKS)) return;
    const text = elementText(el, MAX_COPY_TEXT)?.toLowerCase();
    if (!text) return;
    const chars = countChars(text);
    if (heading ? chars < (text.includes(" ") ? 6 : 8) : chars < 40 || text.split(" ").length < 6) return;
    if (!heading) lastBlockFrom = el.from; // an enclosing block repeats this text
    into.push({ text, variant: [...new Set(stack.flatMap((x) => x.variants ?? []))].sort().join("|") });
  }
  /** Keep a standalone zero; wrappers holding nothing else are further spots of the same figure. */
  function recordZero(el) {
    if (!COUNTER_ELEMENT.has(el.name) || notCounter || lastLiteralFrom >= el.from || extHide || el.charsTo - el.charsFrom > 32) return;
    const label = zeroLabel(elementText(el, 32));
    if (!label) return;
    const spot = { el, parents: stack.slice(-4, -1).reverse() };
    const last = doc.zeros.at(-1);
    if (last && last.from >= el.from) {
      last.spots.push(spot);
      if (last.label !== label) Object.assign(last, { label, from: el.from, to: el.to }); // <b>0</b>K
    } else if (doc.zeros.length < MAX_ZEROS) {
      doc.zeros.push({ label, from: el.from, to: el.to, spots: [spot] });
    }
  }

  const onText = (t) => {
    const raw = t.text;
    if (inert && raw && !quiet && AMOUNT.test(decodeText(raw))) doc.content.templatePrice = true;
    if (!raw || inert || quiet) return;
    if (inHead) {
      if (!/\S/.test(raw)) return;
      inHead = false; // character data implicitly ends <head>
    }
    const text = decodeText(raw);
    const n = countChars(text);
    if (hide) {
      doc.hidden.push(text);
      doc.hiddenChars += n;
      return;
    }
    doc.visible.push(text);
    logRun(text);
    doc.visibleChars += n;
    // header/nav/footer win over <main>: chrome nested in main is still chrome.
    if (chrome) doc.chromeChars += n;
    else if (main) doc.mainChars += n;
    else doc.otherChars += n;
    // Mounts count only content text: core's `nonChrome` (visible, outside
    // header/nav/footer), so chrome inside a mount never makes it look rendered.
    if (t.nonChrome && !chrome) for (const m of openMounts) m.chars += n;
    if (extHide && n) doc.revealed.push({ selector: topExt(), text, chars: n });
  };

  const onScript = (t, attrs) => {
    if (inert) return;
    const { kind, type } = scriptType(attrs);
    if (kind === "jsonld") {
      if (/"(?:price|lowPrice|highPrice)"\s*:\s*"?\d/i.test(t.content ?? "")) doc.content.offerMetadata = true;
      doc.jsonLdCount++;
      doc.scripts.push({ label: `script[type=application/ld+json]#${++jsonLdN}`, kind, srcPath: null });
      return;
    }
    const content = typeof t.content === "string" ? t.content : "";
    const src = attrs.get("src");
    const id = safeIdent(attrs.get("id") ?? "");
    const typeNote = kind === "js" ? (type === "module" ? " (module)" : "") : ` (${type || "unknown"})`;
    let label;
    let srcPath = null;
    if (src !== undefined && src.trim() !== "") {
      srcPath = redactUrlPath(src, baseUrl);
      label = `script[src=${srcPath}]${typeNote}`;
    } else if (id) {
      label = `script#${id}${typeNote}`;
    } else {
      label = `inline-script#${++inlineN}${typeNote}`;
    }
    const inline = srcPath === null;
    doc.scripts.push({
      label,
      kind,
      srcPath,
      registrationHint:
        (inline && kind !== "json" && REGISTRATION_INLINE.test(content)) ||
        (srcPath !== null && REGISTRATION_SRC.test(srcPath)),
      hydration:
        HYDRATION_IDS.has(attrs.get("id") ?? "") ||
        (kind === "json" && content.length >= LARGE_JSON) ||
        (inline && kind === "js" && HYDRATION_INLINE.test(content)),
      suspense: inline && kind === "js" && SUSPENSE_SCRIPT.test(content),
    });
  };

  const onLink = (attrs) => {
    if (inert) return;
    const rel = (attrs.get("rel") ?? "").toLowerCase().split(/[\t\n\f\r ]+/).filter(Boolean);
    const href = attrs.get("href");
    if (href === undefined) return;
    if (rel.includes("canonical")) doc.canonical.push(resolveKey(href, baseUrl));
    if (rel.includes("stylesheet")) doc.stylesheetLinks.push(redactUrlPath(href, baseUrl));
    else if (rel.includes("preload") || rel.includes("modulepreload")) doc.preloadLinks.push(redactUrlPath(href, baseUrl));
  };

  const onEndTag = (name) => {
    if (name === "template" && !foreign) {
      if (!templates.length) return;
      if (templates.pop()) inert--;
      if (inert) return;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k].name === "template") return popTo(k);
      }
      return;
    }
    if (inert) return;
    if (name === "head") {
      inHead = false;
      return;
    }
    if (name === "html" || name === "body") return;
    if (name === "br") return boundary();
    for (let k = stack.length - 1; k >= 0; k--) {
      if (stack[k].name === name) return popTo(k);
      if (!foreign && stack[k].name === "template") return; // never close past a template
    }
  };

  const onStartTag = (t, attrs) => {
    const { name } = t;
    if (name === "template" && !foreign) {
      const wasInert = inert > 0;
      templates.push(Boolean(t.inert));
      if (t.inert) inert++;
      if (wasInert) return;
      if (attrs.has("style")) doc.inlineStyleAttrsCount++;
      if (/^B:[0-9a-f]+$/i.test(attrs.get("id") ?? "")) doc.suspenseMarkers.push("template B: boundary");
      push({ name, hide: false, ext: "", chrome: false, main: false, quiet: false, disabledSet: false, foreign: false, mount: null, form: null });
      return;
    }
    if (inert) return;
    // <script>, <style> and <link> are separate token kinds, so dropping one of
    // those elements never counts as removing an inline style attribute.
    if (attrs.has("style")) doc.inlineStyleAttrsCount++;
    if (name === "html") return;
    if (name === "head") {
      inHead = true;
      return;
    }
    if (name === "body") {
      inHead = false;
      return;
    }
    if (name === "meta") {
      const metaName = (attrs.get("name") ?? "").trim().toLowerCase();
      if (metaName === "agent:endpoint" || metaName === "agent:instructions") doc.hasAgentSearchMeta = true;
      if (metaName === "description" || attrs.get("property")?.toLowerCase() === "og:description") {
        const description = decodeAttribute(attrs.get("content") ?? "");
        if (AMOUNT.test(description) || /\b(?:top pick|is (?:our|the) best|we recommend)\b/i.test(description)) {
          doc.content.offerMetadata = true;
        }
      }
      return;
    }
    if (inHead && !HEAD_OK.has(name)) inHead = false;

    if (!foreign) {
      if (P_CLOSERS.has(name)) closeImplied(P_ONLY, BUTTON_SCOPE);
      const rule = IMPLIED.get(name);
      if (rule) closeImplied(rule[0], rule[1]);
    }

    const id = attrs.get("id") ?? "";
    if (/^S:[0-9a-f]+$/i.test(id) && attrs.has("hidden")) doc.suspenseMarkers.push("hidden S: segment");

    const selfHide = selfHidden(name, attrs, !foreign && name !== "svg" && name !== "math");
    const ownKey = selfHide ? null : matchRule(own, name, attrs);
    const extKey = selfHide || ownKey ? null : matchRule(ext, name, attrs);
    // Showing rules matter only on elements hidden by default, whichever class hides them.
    const shows = extKey ? matchConditions(responsiveShow, name, attrs, "S:") : [];
    const el = {
      name,
      attrs,
      variants: [...matchConditions(responsiveHide, name, attrs, "H:"), ...shows],
      retired: Boolean(extKey) && !shows.length,
      hide: selfHide || Boolean(ownKey),
      ext: extKey ? displayLabel(extKey) : "",
      chrome: CHROME.has(name),
      main: name === "main",
      quiet: name === "noscript" || (!foreign && name !== "textarea" && (RCDATA.has(name) || RAWTEXT.has(name))),
      disabledSet: name === "fieldset" && attrs.has("disabled"),
      foreign: name === "svg" || name === "math",
      mount: null,
      form: null,
    };
    // Actions count as hidden under the original page's CSS hiding rules too:
    // stripping <style> exposes them, but the site never offered them.
    const effHidden = hide > 0 || el.hide || extHide > 0 || Boolean(el.ext);
    const disabled = attrs.has("disabled") || disabledSets > 0;

    if (!quiet && !inHead) {
      if (name === "tr" && !effHidden && stack.at(-1)?.name === "thead") {
        const head = stack.at(-1);
        head.rows = (head.rows ?? 0) + 1;
      }
      if (name === "a" && attrs.has("href")) {
        const raw = attrs.get("href");
        const link = { raw, key: resolveKey(raw, baseUrl), usable: !effHidden && !inertHref(raw) };
        el.readerLink = link.usable && link.key;
        doc.links.push(link);
      }
      if (name === "form") {
        const method = decodeAttribute(attrs.get("method") ?? "get").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 16) || "GET";
        const rawAction = attrs.get("action") ?? "";
        const decodedAction = decodeAttribute(rawAction);
        // Unknown character references (such as &quest; or &num;) can smuggle query or fragment
        // secrets past URL parsing; truncate before the first "&" before redacting the path.
        const safeActionRef = hasUnknownReference(rawAction) ? decodedAction.slice(0, decodedAction.indexOf("&")) : decodedAction;
        const actionRef = safeActionRef.trim() === "" ? documentUrl : safeActionRef;
        el.form = {
          method,
          actionKey: resolveKey(actionRef, baseUrl),
          action: redactUrlPath(actionRef, baseUrl),
          hasExplicitAction: safeActionRef.trim() !== "",
          hasExplicitMethod: decodeAttribute(attrs.get("method") ?? "").trim() !== "",
          placeholderAction: safeActionRef.trim().startsWith("#"), // left for script to handle, as in core
          toolname: attrs.has("toolname") ? safeIdent(decodeAttribute(attrs.get("toolname"))) || null : null,
          visible: !effHidden,
          domId: attrs.has("id") ? decodeAttribute(attrs.get("id")) : null, // matching only, never output
          controls: [], // the native submit controls and fields associated with the form
        };
        doc.forms.push(el.form);
      }
      // type=button/reset never submit without script, and hidden inputs are no field a reader fills in.
      const role = controlRole(name, decodeAttribute(attrs.get("type") ?? ""));
      if ((role === "submit" || role === "field") && !stack.some((x) => x.name === "datalist")) {
        // Association is resolved after the walk: a `form` attribute names the
        // owner by id (it may come later in the document) and overrides nesting.
        doc.controls.push({
          role,
          owner: attrs.has("form") ? null : nearestForm(),
          formAttr: attrs.has("form") ? attrs.get("form") : null,
          hidden: effHidden,
          disabled,
          named: decodeAttribute(attrs.get("name") ?? "") !== "", // a control without a name is never submitted
        });
      }
      if (!effHidden) {
        const mountLabel = MOUNT_IDS.get(id) ?? (attrs.has("data-reactroot") ? "[data-reactroot]" : name === "main" ? "main" : null);
        if (mountLabel) el.mount = { label: mountLabel, chars: 0 };
      }
    }

    if (BLOCK.has(name)) boundary();
    if (VOID.has(name) || (foreign && t.selfClosing) || (el.foreign && t.selfClosing)) return;
    push(el);
  };

  for (const t of tokens) {
    switch (t.kind) {
      case "text":
        onText(t);
        break;
      case "script":
        onScript(t, new Map(Object.entries(t.attrs ?? {})));
        break;
      case "style":
        if (!inert) doc.stylesCount++;
        break;
      case "link":
        onLink(new Map(Object.entries(t.attrs ?? {})));
        break;
      case "tag":
        if (t.end) onEndTag(t.name);
        else onStartTag(t, new Map(Object.entries(t.attrs ?? {})));
        break;
      default:
        break; // comments carry no text a reader sees
    }
  }
  popTo(0);
  for (const c of doc.controls) {
    const form = c.formAttr === null ? c.owner : c.formAttr === "" ? null : doc.forms.find((f) => f.domId === c.formAttr) ?? null;
    form?.controls.push(c); // detached or pointing at no form: never rescues one
  }
  return doc;
}

function styleTextOf(tokens) {
  let inert = 0;
  const templates = [];
  let css = "";
  for (const t of tokens) {
    if (t.kind === "tag" && t.name === "template") {
      if (!t.end) {
        templates.push(Boolean(t.inert));
        if (t.inert) inert++;
      } else if (templates.length && templates.pop()) inert--;
    } else if (t.kind === "style" && !inert && typeof t.content === "string") css += `\n${t.content}`;
  }
  return css;
}

/**
 * What the page's relative URLs resolve against, by core's rule for actions: its first
 * <base href>, unless that is invalid, data: or javascript:. Undefined when its value is
 * unclear, so that only absolute URLs can match.
 */
function documentBase(tokens, documentUrl) {
  const isBase = (t) => t.kind === "tag" && t.name === "base" && !t.end && !t.inert && Object.hasOwn(t.attrs, "href");
  const last = tokens.findLastIndex(isBase);
  const open = new OpenElements({ name: "#root", foreign: false, metadata: true });
  for (const t of tokens.slice(0, last + 1)) {
    if (t.kind !== "tag" || t.inert) continue;
    if (t.end) {
      open.end(t.name);
      continue;
    }
    if (t.name === "html" || t.name === "head" || t.name === "body") continue;
    open.beforeStart(t.name);
    const frame = { ...open.top, name: t.name };
    if (t.name === "svg" || t.name === "math") frame.foreign = true;
    if (NO_METADATA.has(t.name)) frame.metadata = false;
    if (frame.metadata && isBase(t)) {
      if (hasUnknownReference(t.attrs.href)) return undefined;
      try {
        const url = new URL(decodeAttribute(t.attrs.href), documentUrl);
        return url.protocol === "data:" || url.protocol === "javascript:" ? documentUrl : url.href;
      } catch {
        return documentUrl;
      }
    }
    if (!VOID.has(t.name) && !(frame.foreign && t.selfClosing)) open.stack.push(frame);
  }
  return documentUrl;
}

/**
 * Walk one document (tokenized by core's inspectHtml) and describe what a
 * reader without script or stylesheets sees. `hiddenClasses` lists simple
 * selectors (".x", "#y", "p.z", or bare class names) that some *other*
 * stylesheet hid; text under them that is visible here is reported in
 * `revealed`. `hidingRules`, the other document's `cssHidingRules`, takes its place. `responsiveHide` / `responsiveShow` are the other document's
 * `mediaHidingSelectors` / `mediaShowingSelectors` (selector -> @media
 * conditions); the pairs this document no longer has label its `headings` and `textBlocks` with a responsive variant.
 * The document's own <style> rules are always applied. Throws
 * (error.code "unparseable_html") when core cannot tokenize the input.
 */
export function extractDocument(html, options) {
  return readDocument(html, options).doc;
}

/** extractDocument() with the token stream it read, to read the page's forms from. */
function readDocument(
  html,
  { hiddenClasses, hidingRules, baseUrl = DEFAULT_BASE, responsiveHide = new Map(), responsiveShow = new Map(), pruneResponsiveHidden = false } = {},
) {
  if (typeof html !== "string") throw new TypeError("html must be a string");
  const base = validBase(baseUrl);
  const { tokens, reason, pruneRanges, pruneMeta } = tokenizeWithCore(html, { pruneResponsiveHidden });
  const evaluateWidthMedia = pruneResponsiveHidden && !pruneMeta.limitExceeded && !pruneMeta.aborted;
  const { rules: own, unparsed, mediaHide, mediaShow } = scanHidingRules(styleTextOf(tokens), pageFeatures(tokens), { evaluateWidthMedia });
  const resolvedBase = documentBase(tokens, base);
  const doc = walk(tokens, {
    own,
    ext: hidingRules ?? rulesHiding(hiddenClasses),
    documentUrl: base,
    baseUrl: resolvedBase,
    responsiveHide: removedConditions(responsiveHide, mediaHide),
    responsiveShow: removedConditions(responsiveShow, mediaShow),
  });
  if (reason === "streamed_suspense") doc.suspenseMarkers.push("core: unresolved streamed boundary");
  const summary = {
    coreReason: reason,
    text: normalizeText(doc.visible.join("")),
    hiddenText: normalizeText(doc.hidden.join("")),
    visibleChars: doc.visibleChars,
    hiddenChars: doc.hiddenChars,
    mainChars: doc.mainChars,
    chromeChars: doc.chromeChars,
    nonChromeChars: doc.mainChars + doc.otherChars,
    mounts: doc.mounts,
    revealed: doc.revealed,
    cssHidingRules: own,
    unparsedHidingRules: unparsed,
    mediaHidingSelectors: mediaHide,
    mediaShowingSelectors: mediaShow,
    headings: doc.headings,
    textBlocks: doc.textBlocks,
    zeros: doc.zeros,
    content: doc.content,
    scripts: doc.scripts,
    stylesCount: doc.stylesCount,
    inlineStyleAttrsCount: doc.inlineStyleAttrsCount,
    stylesheetLinks: doc.stylesheetLinks,
    preloadLinks: doc.preloadLinks,
    canonical: doc.canonical,
    links: doc.links,
    forms: doc.forms,
    jsonLdCount: doc.jsonLdCount,
    hasAgentSearchMeta: doc.hasAgentSearchMeta,
    suspenseMarkers: doc.suspenseMarkers,
  };
  return { doc: summary, tokens, pruneRanges, pruneMeta, resolvedBase };
}

const PRICE_FIGURE_RE = /(?:\p{Sc}\s?\d+(?:[.,]\d+)*|\d+(?:[.,]\d+)*\s?(?:\p{Sc}|usd\b|eur\b|gbp\b|cad\b|aud\b)|\b\d+(?:[.,]\d+)*\s*%)/giu;
const NAV_LABEL_RE = /\b(?:menu|navigation|nav)\b/i;

function normalizeCompare(s) {
  return normalizeText(s)
    .toLowerCase()
    .replace(/[\u2010-\u2015-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function priceTokensOf(text) {
  const out = new Set();
  for (const m of text.matchAll(PRICE_FIGURE_RE)) out.add(m[0].toLowerCase().replace(/\s+/g, ""));
  return out;
}

/**
 * Inspect pruned responsive-hidden subtrees to measure how many visible chars
 * they held at raw HTML level and whether they contained unique prices/figures,
 * links, or substantial prose absent from the kept desktop page.
 */
function inspectPrunedRanges(originalHtml, ranges, ownRules, resolvedBase, keptText, usableLinks) {
  let prunedVisibleChars = 0;
  const prunedPrices = new Set();
  const prunedLinks = new Set();
  const prunedSegments = new Set();

  for (const { start, end } of ranges) {
    const chunk = originalHtml.slice(start, end);
    const tokens = [];
    const res = inspectHtml(chunk, {
      maxBytes: Number.MAX_SAFE_INTEGER,
      minTextLength: 1,
      pruneResponsiveHidden: false,
      onToken: (t) => tokens.push(t),
    });
    if (CORE_FAILURES.has(res.reason)) continue;

    const stack = [];
    const templates = [];
    let inert = 0;
    let hide = 0;
    let chrome = 0;
    let quiet = 0;
    let foreign = 0;
    let segBuf = "";
    let priceBuf = "";
    const flush = () => {
      const text = normalizeText(segBuf);
      segBuf = "";
      if (text) prunedSegments.add(text);
      const pText = normalizeText(priceBuf);
      priceBuf = "";
      if (pText) for (const p of priceTokensOf(pText)) prunedPrices.add(p);
    };
    const popTo = (idx) => {
      while (stack.length > idx) {
        const el = stack.pop();
        if (BLOCK.has(el.name)) flush();
        if (el.hide) hide--;
        if (el.chrome) chrome--;
        if (el.quiet) quiet--;
        if (el.foreign) foreign--;
      }
    };

    for (const t of tokens) {
      if (t.kind === "text") {
        if (!t.text || inert || quiet) continue;
        const text = decodeText(t.text);
        if (hide) continue;
        prunedVisibleChars += countChars(text);
        priceBuf += text;
        if (!chrome && !foreign) segBuf += text;
      } else if (t.kind === "tag") {
        const { name } = t;
        if (t.end) {
          if (name === "template" && !foreign) {
            if (!templates.length) continue;
            if (templates.pop()) inert--;
            if (inert) continue;
            for (let k = stack.length - 1; k >= 0; k--) {
              if (stack[k].name === "template") {
                popTo(k);
                break;
              }
            }
            continue;
          }
          if (inert) continue;
          if (name === "br") {
            flush();
            continue;
          }
          for (let k = stack.length - 1; k >= 0; k--) {
            if (stack[k].name === name) {
              popTo(k);
              break;
            }
            if (!foreign && stack[k].name === "template") break;
          }
          continue;
        }
        const attrs = new Map(Object.entries(t.attrs ?? {}));
        if (name === "template" && !foreign) {
          const wasInert = inert > 0;
          templates.push(Boolean(t.inert));
          if (t.inert) inert++;
          if (wasInert) continue;
          stack.push({ name, hide: false, chrome: false, quiet: false, foreign: false });
          continue;
        }
        if (inert) continue;
        if (!foreign) {
          if (P_CLOSERS.has(name)) {
            for (let k = stack.length - 1; k >= 0; k--) {
              if (stack[k].name === "p") { popTo(k); break; }
              if (BUTTON_SCOPE.has(stack[k].name)) break;
            }
          }
          const rule = IMPLIED.get(name);
          if (rule) {
            for (let k = stack.length - 1; k >= 0; k--) {
              if (rule[0].has(stack[k].name)) { popTo(k); break; }
              if (rule[1].has(stack[k].name)) break;
            }
          }
        }
        const isHtml = !foreign && name !== "svg" && name !== "math";
        const elHide = selfHidden(name, attrs, isHtml) || Boolean(matchRule(ownRules, name, attrs));
        const role = (attrs.get("role") ?? "").trim().toLowerCase();
        const ariaLabel = attrs.get("aria-label") ?? "";
        const dataName = attrs.get("data-framer-name") ?? attrs.get("name") ?? "";
        const elChrome = CHROME.has(name) || role === "navigation" || NAV_LABEL_RE.test(ariaLabel) || NAV_LABEL_RE.test(dataName);
        const elQuiet = name === "noscript" || (!foreign && name !== "textarea" && (RCDATA.has(name) || RAWTEXT.has(name)));
        const elForeign = name === "svg" || name === "math";
        const effHidden = hide > 0 || elHide;
        if (!quiet && !elQuiet && !effHidden && name === "a" && attrs.has("href")) {
          const raw = attrs.get("href");
          if (!inertHref(raw)) {
            const key = resolveKey(raw, resolvedBase);
            if (key !== null) prunedLinks.add(key);
          }
        }
        if (BLOCK.has(name)) flush();
        if (VOID.has(name) || ((foreign || elForeign) && t.selfClosing)) continue;
        stack.push({ name, hide: elHide, chrome: elChrome, quiet: elQuiet, foreign: elForeign });
        if (elHide) hide++;
        if (elChrome) chrome++;
        if (elQuiet) quiet++;
        if (elForeign) foreign++;
      }
    }
    popTo(0);
    flush();
  }

  const keptPrices = priceTokensOf(keptText);
  let uniquePrices = 0;
  for (const p of prunedPrices) if (!keptPrices.has(p)) uniquePrices++;

  const keptLinks = new Set(usableLinks.map((l) => l.key).filter(Boolean));
  let uniqueLinks = 0;
  for (const k of prunedLinks) if (!keptLinks.has(k)) uniqueLinks++;

  const keptNorm = normalizeCompare(keptText);
  let hasSubstantialSegment = false;
  let uniqueTextChars = 0;
  for (const seg of prunedSegments) {
    const norm = normalizeCompare(seg);
    if (norm.length < 10 || keptNorm.includes(norm)) continue;
    const words = norm.split(" ");
    if (words.length <= 2) continue;
    const chars = countChars(norm);
    if (chars >= 40 && words.length >= 6) hasSubstantialSegment = true;
    uniqueTextChars += chars;
  }

  return {
    count: ranges.length,
    prunedVisibleChars,
    uniquePrices,
    uniqueLinks,
    uniqueTextChars,
    hasSubstantialSegment,
  };
}

// ---------------------------------------------------------------------------
// Analysis

function list(v) {
  if (v === undefined || v === null) return [];
  return (Array.isArray(v) ? v : [v]).map(String).filter((x) => x.length > 0);
}

/** Items of `a` not matched one-for-one in `b` (multiset difference by key). */
function removedFrom(a, b, key = (x) => x) {
  const left = new Map();
  for (const x of b) left.set(key(x), (left.get(key(x)) ?? 0) + 1);
  const out = [];
  for (const x of a) {
    const k = key(x);
    const n = left.get(k) ?? 0;
    if (n > 0) left.set(k, n - 1);
    else out.push(x);
  }
  return out;
}

/** Whether a form shows fields but gives none of them a name, so that whatever a reader picks is never sent. */
function hasOnlyUnnamedFields(f) {
  const fields = f.controls.filter((c) => c.role === "field" && !c.hidden);
  return fields.length > 0 && !fields.some((c) => c.named);
}

/** What makes a form useless without JavaScript, as codes: the first one is the reason an assertion gives. */
function formIssues(f) {
  const issues = [];
  if (f.actionKey === null || f.placeholderAction) issues.push("inert_action"); // javascript:, data:, mailto:, invalid URL, "#"
  const problem = submitProblem(f.controls);
  if (problem !== null) issues.push(problem === "submit_disabled" ? "controls_disabled" : problem);
  if (!f.hasExplicitAction) issues.push("missing_action");
  if (hasOnlyUnnamedFields(f)) issues.push("unnamed_controls");
  return issues;
}

/** Why a visible form is no use without JavaScript, or null when a reader can submit it. */
function formBlocker(f) {
  const [issue] = formIssues(f);
  return issue === undefined ? null : `form_${issue}`;
}

const BLOCKER_PRIORITY = [
  "form_inert_action", "form_controls_disabled", "form_submit_hidden", "form_missing_native_submit", "form_missing_action", "form_unnamed_controls",
];

/** A visible form as report.actions.forms lists it. Only one that needs JavaScript says so, and why. */
function describeForm(f) {
  const { method, action, toolname } = f;
  const issues = formIssues(f);
  if (issues.length === 0) return { method, action, toolname };
  // Without a method a form still means GET, so this never makes one unusable by itself.
  if (!f.hasExplicitMethod) issues.push("missing_method");
  return { method, action, toolname, usable: false, issues: FORM_ISSUES.map(([code]) => code).filter((code) => issues.includes(code)) };
}

/** Every code in `issues`, in the order they are reported, with its wording. */
const FORM_ISSUES = [
  ["missing_action", "no action"],
  ["inert_action", "an action only script handles"],
  ["missing_method", "no method"],
  ["unnamed_controls", "no named fields"],
  ["controls_disabled", "disabled controls"],
  ["submit_hidden", "a hidden submit button"],
  ["missing_native_submit", "no native submit button"],
];

/** Name the first few items of a list, then "+N more", so messages stay short. */
function brief(items, shown = LIST_SHOWN) {
  const all = [...new Set(items)];
  const head = all.slice(0, shown).join(", ");
  return all.length > shown ? `${head} +${all.length - shown} more` : head;
}

/**
 * Texts repeated across responsive variants: copies under two different sets
 * of removed @media hiding conditions, or a copy that a removed @media rule showed
 * next to any other copy. Returns the number of such texts and of extra copies.
 */
function responsiveCopies(items) {
  const byText = new Map();
  for (const { text, variant } of items) {
    const group = byText.get(text) ?? { count: 0, variants: new Set() };
    group.count++;
    group.variants.add(variant);
    byText.set(text, group);
  }
  let groups = 0;
  let extra = 0;
  for (const { count, variants } of byText.values()) {
    const named = [...variants].filter(Boolean);
    const shown = named.some((v) => v.includes("S:"));
    if (named.length < 2 && !(shown && variants.size > 1)) continue;
    groups++;
    extra += count - 1;
  }
  return { groups, extra };
}

/** A counter target attribute holding a positive number, or a counter class/id. */
function hasCounterMarkup({ attrs }) {
  if (!attrs) return false;
  const numeric = (v) => v !== undefined && /^\s*\+?[\d.,_ ]+[a-z%+]{0,3}\s*$/i.test(v) && /[1-9]/.test(v);
  return COUNTER_ATTRS.some((name) => numeric(attrs.get(name))) ||
    COUNTER_NAME.test(attrs.get("class") ?? "") || COUNTER_NAME.test(attrs.get("id") ?? "");
}

/** Whether a standalone zero of the original page looks like a counter's start value. */
function looksLikeCounter(zero, content) {
  if (JOINED_BEFORE.test(content.before(zero)) || JOINED_AFTER.test(content.after(zero))) return false;
  let counter = false;
  let tabular = false;
  let reveal = false;
  let revealMoves = false;
  let counting = false;
  let metric = false;
  for (const { el, parents } of zero.spots) {
    const own = content.text(el, NEARBY_TEXT) ?? "";
    const near = parents.slice(0, 2).map((p) => content.text(p, NEARBY_TEXT))
      .find((t) => t !== null && t.length > own.length && t.length <= NEARBY_TEXT) ?? own;
    if (REAL_ZERO.test(near)) return false;
    counting ||= COUNTING_PHRASE.test(near);
    metric ||= METRIC_WORD.test(near);
    [el, ...parents].forEach((x, level) => {
      counter ||= hasCounterMarkup(x);
      const style = x.attrs?.get("style") ?? "";
      if (level < 2) tabular ||= TABULAR_NUMS.test(style);
      if (REVEAL_OPACITY.test(style)) {
        reveal = true;
        revealMoves ||= REVEAL_TRANSFORM.test(style);
      }
    });
  }
  if (counter) return true;
  if (zero.label === "0") return (tabular && (reveal || counting || metric)) || (reveal && counting);
  return tabular || counting || (reveal && (revealMoves || metric));
}

// --expect-action takes a tool name, or a method and URL like --expect-form.
const TOOL_SPEC = /^[\w.-]+$/;

/**
 * The actions and rejected forms `spec` names in an extractActions() result.
 * `otherMethod`: only its method keeps something from matching.
 */
function matchActions({ actions, rejected }, spec, base) {
  const { method, key } = parseFormTarget(spec, base);
  const wanted = method ?? "GET";
  const named = TOOL_SPEC.test(spec) ? (x) => x.toolname === spec : (x) => key !== null && x.endpoint !== null && resolveKey(x.endpoint, base) === key;
  const inMethod = TOOL_SPEC.test(spec) || method === null ? () => true : (x) => x.method === wanted;
  return {
    actions: actions.filter((x) => named(x) && inMethod(x)),
    rejected: rejected.filter((x) => named(x) && inMethod(x)),
    otherMethod: [...actions, ...rejected].some((x) => named(x) && !inMethod(x)),
  };
}

/** Why `expected` has no equal among `candidates`: the reason code of the closest difference, or null when it has one. */
function contractProblem(expected, candidates, layer) {
  const problems = candidates.map((candidate) => compareActionContracts(expected, candidate));
  if (problems.includes(null)) return null;
  const same = candidates.findIndex((x) => x.endpoint === expected.endpoint && x.toolname === expected.toolname);
  const nearest = same !== -1 ? same : candidates.findIndex((x) => x.endpoint === expected.endpoint || (expected.toolname !== null && x.toolname === expected.toolname));
  return `${layer}_${nearest === -1 ? "action_missing" : problems[nearest]}`;
}

/**
 * `actions` without those of forms whose fields all lack a name. Core reads such
 * a form as an action without fields, but it is not one: a reader's choices are
 * lost. An action only has its endpoint and tool name in common with `forms`,
 * so as many are left out as there are such forms.
 */
function withoutUnnamed(actions, forms, base) {
  const keyOf = (key, toolname) => JSON.stringify([key, toolname]);
  const unnamed = new Map();
  for (const f of forms) {
    if (!f.visible || f.method !== "GET" || !hasOnlyUnnamedFields(f)) continue;
    const key = keyOf(f.actionKey, f.toolname);
    unnamed.set(key, (unnamed.get(key) ?? 0) + 1);
  }
  return actions.filter((x) => {
    if (x.fields.some((field) => field.type !== "hidden" && field.type !== "submit")) return true;
    const key = keyOf(resolveKey(x.endpoint, base), x.toolname);
    const left = unnamed.get(key) ?? 0;
    if (left > 0) unnamed.set(key, left - 1);
    return left === 0;
  });
}

/**
 * The forms of `after` that `before` does not have, one for one. A form that only
 * changed on the way is not a new one, so its endpoint and tool name pair it up too.
 */
function addedActions(before, after) {
  const added = [...after];
  const take = (test) => {
    const at = added.findIndex(test);
    if (at !== -1) added.splice(at, 1);
    return at !== -1;
  };
  const changed = before.filter((x) => !take((y) => compareActionContracts(x, y) === null));
  for (const x of changed) take((y) => y.endpoint === x.endpoint && y.toolname === x.toolname);
  return added;
}

/**
 * Check each configured action in the compact HTML: { problems, added }. It counts
 * only as an equal form of the page's own that a reader could use before and after
 * the rewrite, or as a form that the rewrite added. `added` has the latter.
 *
 * The original page's CSS never applied to an added form, so those are looked for in
 * `raw`, both pages read without it. That alone would also show forms the CSS hid,
 * so there must be more of them than the original had. `coreAppliedHtml` is false
 * when core says it added none; then none is looked for.
 */
function checkConfigured(configured, { readOriginal, readCompact, raw, coreAppliedHtml }) {
  if (raw.compact.reason !== "ok") return { problems: configured.map(() => `html_${raw.compact.reason}`), added: [] };
  const mayAdd = coreAppliedHtml !== false && raw.original.reason === "ok";
  const equals = (action, { actions }) => actions.filter((x) => compareActionContracts(action, x) === null).length;
  const added = mayAdd ? configured.filter((action) => equals(action, raw.compact) > equals(action, raw.original)) : [];
  const candidates = [...readCompact().actions, ...(mayAdd ? addedActions(raw.original.actions, raw.compact.actions) : [])];
  const problems = configured.map((action) => {
    if (added.includes(action) || (equals(action, readOriginal()) > 0 && equals(action, readCompact()) > 0)) return null;
    return contractProblem(action, candidates, "html") ?? "html_action_missing";
  });
  return { problems, added };
}

/**
 * Check one --expect-action. A form of the original page and a configured action
 * can both match it; then both must be in the compact HTML. `matched` holds the
 * contracts it stands for, which the Markdown must keep too: `native` ones, whose
 * state in the HTML is `nativeOk`, and `declared` ones.
 */
function checkAction(spec, { original, forms, readCompact, configured, configuredProblems }, base) {
  const found = matchActions(original, spec, base);
  const native = withoutUnnamed(found.actions, forms, base);
  const declared = matchActions({ actions: configured, rejected: [] }, spec, base);
  const matched = { native, declared: declared.actions, nativeOk: true };
  const fail = (reason) => ({ matched, ok: false, reason });
  if (native.length === 0 && declared.actions.length === 0) {
    if (found.actions.length > 0) return fail("action_unnamed_controls");
    if (original.reason !== "ok") return fail(`action_${original.reason}`);
    if (found.rejected.length > 0) return fail(`action_${found.rejected[0].reason}`);
    return fail(found.otherMethod || declared.otherMethod ? "action_method_mismatch" : "action_not_found");
  }
  for (const action of native) {
    const problem = contractProblem(action, readCompact().actions, "html");
    if (problem) {
      matched.nativeOk = false;
      return fail(problem);
    }
  }
  for (const action of declared.actions) {
    const problem = configuredProblems[configured.indexOf(action)];
    if (problem) return fail(problem);
  }
  return { matched, ok: true, reason: native.length > 0 ? "action_contract_kept" : "configured_action_contract_kept" };
}

/**
 * What analyzeHtml() knows about a page's actions, for compareMarkdownActions()
 * and locateActions() only: { expected, configured, addedInHtml, raw, readOriginal(),
 * readCompact(), isHidden(name, attrs) }.
 * It holds page content and full URLs, so it is kept beside the result, where no
 * report or JSON can pick it up.
 */
const actionState = new WeakMap();

/** Core's reading of the forms in a page that readDocument() tokenized. */
function readActions({ doc, tokens }, options) {
  if (doc.coreReason === "streamed_suspense") return { actions: [], rejected: [], reason: doc.coreReason };
  return extractActionsFromTokens(tokens, options);
}

function parseFormTarget(target, baseUrl) {
  const m = /^([A-Za-z]+):(?!\/\/)(.*)$/.exec(target);
  const method = m ? m[1].toUpperCase() : null;
  const path = m ? m[2] : target;
  return { method, key: resolveKey(path, baseUrl), path };
}

/** How a finding names a configured action: its endpoint's path, and its tool name when it has one. */
const actionLabel = (action, base) => `${redactUrlPath(action.endpoint, base)}${action.toolname ? ` (${safeIdent(action.toolname)})` : ""}`;

/** The findings for configured actions a format lacks or changes. `problems` has a reason or null for each one. */
function configuredFindings(configured, problems, base, code, format) {
  return configured.flatMap((action, i) =>
    problems[i] ? [{ code, severity: "block", message: `Configured action ${actionLabel(action, base)} is missing or changed in the ${format} (${problems[i]}).` }] : [],
  );
}

/** Goes with any passing assertion about a link, form, tool or action. */
export const STRUCTURAL_CHECK_ONLY = Object.freeze({
  code: "structural_check_only",
  severity: "info",
  message: "Structural HTML checks verify surviving markup only and do not prove a live server-side result.",
});

/**
 * Compare an original page with its transformed copy.
 *
 * `configuredActions` are the contracts of the site's own actions for this page
 * (readConfiguredActions()). Core adds them to the transformed page only, so each
 * must be there as a visible form with exactly that contract: one that was added, or
 * the page's own when its CSS clearly shows it (checkConfigured()). What the form's
 * markup claims about itself, such as a data-* attribute, counts for nothing. The
 * result then has `configuredActions`: for each one null, or what is wrong.
 * `coreAppliedHtml` is whether core reports that it added any, if that is known.
 * @param {{ originalHtml: string, transformedHtml: string, assertions?: object, baseUrl?: string, configuredActions?: object[], coreAppliedHtml?: boolean }} input
 */
export function analyzeHtml({ originalHtml, transformedHtml, assertions = {}, baseUrl = DEFAULT_BASE, configuredActions = [], coreAppliedHtml, pruneResponsiveHidden = true } = {}) {
  const base = validBase(baseUrl);
  const findings = [];
  const results = [];
  const add = (code, severity, message) => findings.push({ code, severity, message });
  const a = assertions ?? {};
  const want = {
    expectText: list(a.expectText),
    forbidText: list(a.forbidText),
    expectLink: list(a.expectLink),
    expectCanonical: list(a.expectCanonical),
    expectForm: list(a.expectForm),
    expectTool: list(a.expectTool),
    expectAction: list(a.expectAction),
    verifiedEquivalents: new Set(list(a.verifiedEquivalents)),
  };

  const emptyActions = { forms: [], declarativeTools: [], linksCount: 0, hasCanonical: false, jsonLdCount: 0, hasAgentSearchMeta: false };
  const emptyAssets = { scripts: [], stylesCount: 0, inlineStyleAttrsCount: 0, stylesheetLinks: [], preloadLinksCount: 0 };
  const failAll = (reason) => {
    for (const [kind, key] of [
      ["expect-text", "expectText"], ["forbid-text", "forbidText"], ["expect-link", "expectLink"],
      ["expect-canonical", "expectCanonical"], ["expect-form", "expectForm"], ["expect-tool", "expectTool"],
      ["expect-action", "expectAction"],
    ]) {
      for (const t of want[key]) results.push({ kind, target: echoTarget(kind, t, base), ok: false, reason });
    }
  };

  let original;
  let compact;
  if (typeof originalHtml !== "string" || typeof transformedHtml !== "string") {
    add("invalid_input", "block", "Original and transformed HTML must both be strings; nothing was analyzed.");
    failAll("analysis_incomplete");
    return finish(findings, results, emptyActions, emptyAssets, { visibleCharsBefore: 0, visibleCharsAfter: 0 });
  }
  try {
    original = readDocument(originalHtml, { baseUrl: base, pruneResponsiveHidden: pruneResponsiveHidden !== false });
  } catch (error) {
    if (error?.code !== "unparseable_html") throw error;
    add("unparseable_html", "block", `The original HTML could not be tokenized (${error.message.replace(/^cannot parse HTML: /, "")}); nothing can be verified.`);
    failAll("analysis_incomplete");
    return finish(findings, results, emptyActions, emptyAssets, { visibleCharsBefore: 0, visibleCharsAfter: 0 });
  }
  const orig = original.doc;
  try {
    compact = readDocument(transformedHtml, {
      baseUrl: base,
      hidingRules: orig.cssHidingRules,
      responsiveHide: orig.mediaHidingSelectors,
      responsiveShow: orig.mediaShowingSelectors,
    });
  } catch (error) {
    if (error?.code !== "unparseable_html") throw error;
    add("unparseable_html", "block", `The transformed HTML could not be tokenized (${error.message.replace(/^cannot parse HTML: /, "")}); nothing can be verified.`);
    failAll("analysis_incomplete");
    return finish(findings, results, emptyActions, emptyAssets, { visibleCharsBefore: orig.visibleChars, visibleCharsAfter: 0 });
  }

  const trans = compact.doc;

  // ---- removed assets (labels are redacted when recorded)
  const removedScripts = removedFrom(orig.scripts, trans.scripts, (x) => x.label);
  const removedAssets = {
    scripts: removedScripts.map((x) => x.label),
    stylesCount: Math.max(0, orig.stylesCount - trans.stylesCount),
    inlineStyleAttrsCount: Math.max(0, orig.inlineStyleAttrsCount - trans.inlineStyleAttrsCount),
    stylesheetLinks: removedFrom(orig.stylesheetLinks, trans.stylesheetLinks),
    preloadLinksCount: removedFrom(orig.preloadLinks, trans.preloadLinks).length,
  };

  const visibleForms = trans.forms.filter((f) => f.visible);
  const usableForms = visibleForms.filter((f) => formBlocker(f) === null);
  const declarativeTools = [...new Set(usableForms.map((f) => f.toolname).filter(Boolean))];
  const usableLinks = trans.links.filter((l) => l.usable);
  const actions = {
    forms: visibleForms.map(describeForm),
    declarativeTools,
    linksCount: usableLinks.length,
    hasCanonical: trans.canonical.length > 0,
    jsonLdCount: trans.jsonLdCount,
    hasAgentSearchMeta: trans.hasAgentSearchMeta,
  };

  // Core's own reading of the forms in the original and compact HTML, read only when asked for.
  let originalActions;
  let compactActions;
  let hidesByCss;
  const isHidden = (name, attrs) => (hidesByCss ??= cssHiding(original.tokens))(name, attrs);
  const readOriginal = () => (originalActions ??= readActions(original, { url: base }));
  const readCompact = () => (compactActions ??= readActions(compact, { url: base, isHidden }));

  // ---- the site's configured actions
  let configuredProblems = [];
  let addedInHtml = [];
  let raw = null; // both pages read without the original's CSS
  if (configuredActions.length > 0) {
    const withoutCss = { doc: orig, tokens: original.tokens.filter((t) => t.kind !== "style") };
    raw = { original: readActions(withoutCss, { url: base }), compact: readActions(compact, { url: base }) };
    ({ problems: configuredProblems, added: addedInHtml } = checkConfigured(configuredActions, { readOriginal, readCompact, raw, coreAppliedHtml }));
    // A publisher's hand-written equivalent need not carry our instructions.
    // For a generated form the CLI knows whether core actually injected it.
    if (coreAppliedHtml || transformedHtml.includes("<p data-marque-")) {
      for (const action of inconsistentInstructions(compact.tokens, addedInHtml, raw.compact.actions)) {
        configuredProblems[configuredActions.indexOf(action)] = "html_instruction_mismatch";
      }
    }
    findings.push(...configuredFindings(configuredActions, configuredProblems, base, "configured_action_not_delivered", "compact HTML"));
  }

  // ---- the page's own forms that only work with script, also when a configured action stands in for one
  const scriptOnly = visibleForms.filter(hasOnlyUnnamedFields);
  if (scriptOnly.length) {
    const words = (f) => {
      const { issues } = describeForm(f);
      return `${f.action} (${FORM_ISSUES.filter(([code]) => issues.includes(code)).map(([, text]) => text).join(", ")})`;
    };
    add(
      "js_only_form",
      "review",
      `${scriptOnly.length} visible form${scriptOnly.length === 1 ? " depends" : "s depend"} on JavaScript, so a reader can't use ${scriptOnly.length === 1 ? "it" : "them"} as a GET lookup: ${brief(scriptOnly.map(words))}.`,
    );
  }

  // ---- OPT-03: unfinished React Suspense streaming
  const suspense = [
    ...orig.suspenseMarkers,
    ...trans.suspenseMarkers,
    ...orig.scripts.filter((x) => x.suspense).map(() => "boundary swap script"),
  ];
  if (suspense.length) {
    add(
      "unfinished_suspense_stream",
      "block",
      `Streamed Suspense markers found (${brief(suspense)}). Script swaps in the resolved content, so a reader without JavaScript sees only the fallback.`,
    );
  }

  // ---- OPT-02: empty app mount masked by chrome or hidden content
  const emptyMounts = trans.mounts.filter((m) => m.chars < EMPTY_MOUNT);
  const tinyBody = trans.nonChromeChars < TINY_MAIN;
  if (emptyMounts.length && tinyBody) {
    // A reader that runs no script never executes these, whether or not the
    // transform removed them (core leaves detected shells untouched).
    const hydration = orig.scripts.filter((x) => x.hydration).map((x) => x.label);
    const mounts = brief(emptyMounts.map((m) => m.label));
    const masking = [];
    if (trans.chromeChars) masking.push(`${trans.chromeChars} in header/nav/footer`);
    if (trans.hiddenChars) masking.push(`${trans.hiddenChars} hidden`);
    const maskNote = masking.length ? ` Other text (${masking.join(", ")} chars) does not make it complete.` : "";
    if (hydration.length) {
      add(
        "partial_hydration_empty_mount",
        "review",
        `App mount ${mounts} is empty (${trans.nonChromeChars} visible chars outside header/nav/footer); hydration data (${brief(hydration)}) that readers without JavaScript never render likely holds the content.${maskNote}`,
      );
    } else if (orig.scripts.some((x) => x.kind === "js")) {
      add(
        "empty_app_mount",
        "review",
        `App mount ${mounts} is empty (${trans.nonChromeChars} visible chars outside header/nav/footer) and the page uses script, so its content is probably rendered client-side.${maskNote}`,
      );
    }
  }

  // ---- OPT-01: in-page tool registration that disappears with the scripts
  const registration = removedScripts.filter((x) => x.registrationHint).map((x) => x.label);
  if (registration.length) {
    add(
      "js_action_registration_hint",
      "review",
      `Removed script(s) ${brief(registration)} look like they register in-page agent tools (WebMCP/modelContext). Those actions are gone unless a plain HTML form or link replaces them.`,
    );
  }

  // ---- OPT-04: content hidden by removed <style> rules becomes visible
  if (trans.revealed.length) {
    const bySel = new Map();
    for (const r of trans.revealed) {
      const cur = bySel.get(r.selector) ?? { chars: 0, text: [] };
      cur.chars += r.chars;
      cur.text.push(r.text);
      bySel.set(r.selector, cur);
    }
    const flagged = [];
    for (const [sel, info] of bySel) {
      const pricing = PRICE_TOKENS.test(info.text.join(" "));
      // Any revealed letters, digits or currency count; empty or icon-only elements do not.
      if (pricing || info.chars >= 1) flagged.push(`${sel} (${info.chars} chars${pricing ? ", price/plan terms" : ""})`);
    }
    if (flagged.length) {
      add(
        "css_hidden_content_revealed",
        "review",
        `Text hidden by CSS in removed style blocks becomes visible (${brief(flagged)}). Readers may see conditional or retired copy.`,
      );
    }
  }
  const unparsedRemoved = removedFrom(orig.unparsedHidingRules, trans.unparsedHidingRules);
  if (removedAssets.stylesCount > 0 && unparsedRemoved.length) {
    add(
      "unparsed_inline_hiding_css",
      "review",
      `Marque can't evaluate these CSS rules in the removed style blocks (${brief(unparsedRemoved)}). Readers may see text those rules hid.`,
    );
  }

  // ---- breakpoint copies of the same content, all visible once @media rules are gone
  if (removedAssets.stylesCount > 0) {
    const headings = responsiveCopies(trans.headings);
    const { groups, extra } = headings.groups ? headings : responsiveCopies(trans.textBlocks);
    const what = headings.groups ? "heading" : "text block";
    if (groups) {
      add(
        "responsive_duplicate_content",
        "review",
        `${groups} ${what}${groups === 1 ? "" : "s"} may repeat across screen sizes without CSS (${extra} extra ${extra === 1 ? "copy" : "copies"}).`,
      );
    }
  }

  // ---- counters whose script is gone, stuck at their initial zero
  if (removedScripts.some((x) => x.kind === "js")) {
    const surviving = new Map();
    for (const { label } of trans.zeros) surviving.set(label, (surviving.get(label) ?? 0) + 1);
    const stuck = [];
    for (const zero of orig.zeros) {
      const left = surviving.get(zero.label) ?? 0;
      if (!left || !looksLikeCounter(zero, orig.content)) continue;
      surviving.set(zero.label, left - 1);
      stuck.push(zero.label);
    }
    if (stuck.length) {
      add(
        "possible_counter_placeholder",
        "review",
        stuck.length === 1
          ? `An animated counter may read ${stuck[0]} without JavaScript.`
          : `${stuck.length} animated counters may read ${brief(stuck)} without JavaScript.`,
      );
    }
  }

  // ---- pruned desktop-hidden @media elements: count & unique-content safety check
  const prunedResponsive =
    pruneResponsiveHidden !== false &&
    original.pruneRanges.length > 0 &&
    originalHtml !== transformedHtml &&
    removedAssets.stylesCount > 0
      ? inspectPrunedRanges(originalHtml, original.pruneRanges, orig.cssHidingRules, original.resolvedBase, trans.text, usableLinks)
      : null;
  if (prunedResponsive) {
    removedAssets.responsiveHiddenCount = prunedResponsive.count;
    if (
      prunedResponsive.uniquePrices > 0 ||
      prunedResponsive.uniqueLinks > 0 ||
      prunedResponsive.hasSubstantialSegment ||
      prunedResponsive.uniqueTextChars >= 80
    ) {
      const details = [];
      if (prunedResponsive.uniquePrices > 0) details.push(`${prunedResponsive.uniquePrices} price/figure${prunedResponsive.uniquePrices === 1 ? "" : "s"}`);
      if (prunedResponsive.uniqueLinks > 0) details.push(`${prunedResponsive.uniqueLinks} link${prunedResponsive.uniqueLinks === 1 ? "" : "s"}`);
      if (prunedResponsive.hasSubstantialSegment || prunedResponsive.uniqueTextChars >= 80) details.push(`${prunedResponsive.uniqueTextChars} chars of text`);
      add(
        "responsive_pruned_unique_content",
        "review",
        `Pruned desktop-hidden @media content had unique content absent from the kept page (${details.join(", ")}). Confirm nothing important is mobile-only, or re-run with --no-prune-responsive-hidden.`,
      );
    }
  }
  const visibleCharsBefore = prunedResponsive ? Math.max(0, orig.visibleChars - prunedResponsive.prunedVisibleChars) : orig.visibleChars;

  // ---- informational notes (never change the status)
  if (removedAssets.stylesheetLinks.length) {
    add(
      "external_css_not_evaluated",
      "info",
      `${removedAssets.stylesheetLinks.length} external stylesheet(s) removed; their rules were not fetched or evaluated, so content they hid cannot be detected.`,
    );
  }
  if (originalHtml === transformedHtml) {
    const why = orig.coreReason === "no_change" ? "nothing to remove" : `core reason: ${orig.coreReason}`;
    add("transform_unchanged", "info", `The transformed HTML is identical to the original (the optimizer left the page untouched; ${why}).`);
  }
  if (trans.visibleChars + 20 < visibleCharsBefore && trans.visibleChars < visibleCharsBefore * 0.98) {
    add(
      "visible_text_reduced",
      "review",
      `Visible text shrank from ${visibleCharsBefore} to ${trans.visibleChars} chars; the transform should only remove non-visible weight.`,
    );
  }

  // ---- assertions
  const visible = trans.text;
  const hiddenText = trans.hiddenText;
  const revealedText = normalizeText(trans.revealed.map((r) => r.text).join(" "));
  for (const t of want.expectText) {
    const needle = normalizeText(t);
    const ok = needle.length > 0 && visible.includes(needle);
    let reason = ok ? "found_in_visible_text" : "not_in_visible_text";
    if (!ok && needle && hiddenText.includes(needle)) reason = "only_in_hidden_content";
    results.push({ kind: "expect-text", target: safeEcho(t), ok, reason });
  }
  for (const t of want.forbidText) {
    const needle = normalizeText(t);
    const present = needle.length > 0 && visible.includes(needle);
    let reason = present ? "present_in_visible_text" : "absent_from_visible_text";
    if (present && revealedText.includes(needle)) reason = "revealed_by_style_removal";
    results.push({ kind: "forbid-text", target: safeEcho(t), ok: !present, reason });
  }
  let plainEquivalentPassed = false;
  for (const t of want.expectLink) {
    const key = inertHref(t) ? null : resolveKey(t, base);
    const matches = (l) => l.raw === t || (key !== null && l.key === key);
    const ok = key !== null && usableLinks.some(matches);
    let reason = "visible_link_found";
    if (!ok) reason = key === null || trans.links.some(matches) ? "link_not_usable" : "no_visible_link";
    if (ok) plainEquivalentPassed = true;
    results.push({ kind: "expect-link", target: echoTarget("expect-link", t, base), ok, reason });
  }
  for (const t of want.expectCanonical) {
    const key = resolveKey(t, base);
    const ok = key !== null && trans.canonical.includes(key);
    const reason = ok ? "canonical_matches" : trans.canonical.length ? "canonical_differs" : "no_canonical";
    results.push({ kind: "expect-canonical", target: echoTarget("expect-canonical", t, base), ok, reason });
  }
  for (const t of want.expectForm) {
    const { method, key } = parseFormTarget(t, base);
    const candidates = visibleForms.filter((f) => key !== null && f.actionKey === key && (!method || f.method === method));
    const ok = candidates.some((f) => formBlocker(f) === null);
    let reason = "visible_form_found";
    if (!ok) {
      // A target with no HTTP(S) endpoint (javascript:, data:, invalid URL) can never be submitted;
      // never compare null keys against forms whose own action is inert.
      if (key === null) reason = "form_inert_action";
      else if (candidates.length) {
        const blockers = candidates.map(formBlocker);
        reason = BLOCKER_PRIORITY.find((b) => blockers.includes(b)) ?? "form_missing_native_submit";
      }
      else if (trans.forms.some((f) => !f.visible && f.actionKey === key)) reason = "form_hidden";
      else if (visibleForms.some((f) => f.actionKey === key)) reason = "method_mismatch";
      else reason = "no_matching_form";
    }
    if (ok) plainEquivalentPassed = true;
    results.push({ kind: "expect-form", target: echoTarget("expect-form", t, base), ok, reason });
  }
  for (const t of want.expectTool) {
    const name = safeIdent(t);
    if (name && declarativeTools.includes(name)) {
      results.push({ kind: "expect-tool", target: name, ok: true, reason: "declarative_form_tool" });
      add(
        "declarative_tool_result_unverified",
        "info",
        `Tool "${name}" survives as a visible, submittable declarative tool form. Declarative tools navigate to an HTML result page and may return empty output ([]) to the agent; verify that page separately.`,
      );
    } else if (name && want.verifiedEquivalents.has(t) && plainEquivalentPassed) {
      results.push({ kind: "expect-tool", target: name, ok: true, reason: "verified_plain_html_equivalent" });
    } else {
      const toolForms = name ? trans.forms.filter((f) => f.toolname === name) : [];
      let reason = want.verifiedEquivalents.has(t) ? "equivalent_not_present" : "tool_not_in_transformed_html";
      const visibleToolForm = toolForms.find((f) => f.visible);
      if (visibleToolForm) reason = `tool_${formBlocker(visibleToolForm) ?? "form_not_usable"}`;
      else if (toolForms.length) reason = "tool_form_hidden";
      results.push({ kind: "expect-tool", target: name || safeEcho(t, 64), ok: false, reason });
      add(
        "missing_required_tool",
        "block",
        `Required tool "${name || safeEcho(t, 64)}" has no visible declarative tool form with an HTTP(S) action and an enabled native submit control${want.verifiedEquivalents.has(t) ? ", and no passing --expect-form/--expect-link equivalent" : ""}; script-registered tools do not survive script removal.`,
      );
    }
  }

  const expectedActions = [];
  if (want.expectAction.length > 0) {
    const input = { original: readOriginal(), forms: orig.forms, readCompact, configured: configuredActions, configuredProblems };
    for (const t of want.expectAction) {
      const { matched, ok, reason } = checkAction(t, input, base);
      expectedActions.push(matched);
      results.push({ kind: "expect-action", target: echoTarget("expect-action", t, base), ok, reason });
    }
  }

  if (results.some((r) => r.ok && ["expect-link", "expect-form", "expect-tool", "expect-action"].includes(r.kind))) {
    findings.push({ ...STRUCTURAL_CHECK_ONLY });
  }

  const analysis = finish(findings, results, actions, removedAssets, {
    visibleCharsBefore,
    visibleCharsAfter: trans.visibleChars,
  });
  const questions = publisherQuestions(orig);
  if (questions.length) analysis.questions = questions;
  if (configuredActions.length > 0) analysis.configuredActions = configuredProblems;
  actionState.set(analysis, {
    expected: expectedActions, base, readOriginal, readCompact, isHidden,
    configured: configuredActions, addedInHtml, raw,
  });
  return analysis;
}

// These are prompts for the publisher, not evidence of what a server does.
// Work from the original page, outside navigation and hidden content. Neither
// inserted action descriptions nor a successful conversion answer a question.
function publisherQuestions({ content, forms }) {
  const questions = [];
  const ask = (code, question) => questions.push({ code, question });
  const text = content.body().toLowerCase();
  const post = forms.some(f => f.visible && f.method === "POST");
  const checkout = /\b(?:place|confirm|submit|complete|review) (?:the |my |your |an )?(?:order|purchase|booking|payment)\b|\b(?:buy now|pay now|order now|checkout)\b/.test(text);
  if (checkout) {
    if (!/\b(?:grand total|final total|total due|order total|total (?:with|including)|maximum (?:total|charge)|price cap|do not exceed|review (?:your )?(?:total|order) before)\b/.test(text)) {
      ask("order_total", "Can a buyer see the final total before committing, or set a limit the server enforces?");
    }
    if (/\b(?:freight|shipping|delivery|tax(?:es)?|surcharges?|fees?|estimated|typically|usually)\b/.test(text)) {
      ask("mandatory_charges", "Does the estimate include every mandatory charge, including shipping, taxes and fees?");
    }
    if (post && !/\b(?:idempoten(?:t|cy)|safe to (?:retry|resubmit|resend)|never creates? a second|returns? the original order|check (?:the |your )?order status before|repeat (?:this|the) request)\b/.test(text)) {
      ask("safe_retry", "If the reply is lost, how can a buyer check the order or repeat the request without creating a second order?");
    }
  }
  if (post && /\b(?:yes\s+no|no\s+yes|i certify|i attest)\b/.test(text) &&
      !/\b(?:not confirmed|unknown|save (?:as |a )?draft|finish later|applicant (?:can|will) answer)\b/.test(text)) {
    ask("unconfirmed_answers", "Can someone who lacks an answer choose “not confirmed” or save a draft for the applicant?");
  }
  if (/\b(?:contact (?:our )?sales|contact us for a quote|request (?:a )?quote|talk to sales|call for pric(?:e|ing))\b/.test(text) &&
      !AMOUNT.test(text)) {
    ask("price_range", "Can a buyer check a price or range, or get a quote without speaking to sales?");
  }
  if (/\b(?:features?|integrations?|capabilities)\b/.test(text) &&
      /\b(?:seamless(?:ly)?|best.in.class|leading|wherever|effortless(?:ly)?|all.in.one)\b/.test(text)) {
    ask("feature_evidence", "Which specific tasks, integrations and limits can a buyer verify from this page?");
  }
  if (!content.hasExceptionLink && /\b(?:refunds?|return policy|returns|cancellation policy|restocking fee|eligibility rules)\b/.test(text) &&
      /(?:\d\s?%|\b(?:days|fee|except|exclusions?|exceptions?|eligible|non.refundable)\b)/.test(text)) {
    ask("linked_exceptions", "Does each rule link directly to its exceptions where the buyer reads it?");
  }
  if (content.asideCaveat) {
    ask("aside_caveat", "If a reader skips the sidebar, can it still find the conditions next to the offer or rule?");
  }
  if (content.groupedHeaders && AMOUNT.test(text)) {
    ask("price_headers", "Can a reader match each price to its billing period if it keeps only one row of table headings?");
  }
  if (content.offerMetadata) {
    ask("metadata_facts", "Can a reader verify the price or recommendation in the main text without the page description or structured data?");
  }
  if (content.templatePrice) {
    ask("template_price", "Could a reader that includes hidden template text mistake a sample or expired price for the current offer?");
  }
  return questions;
}

const LIMIT_REASONS = new Set(["limit_exceeded", "too_many_actions"]);

/**
 * What core read in the compact HTML without the forms it added for configured
 * actions, so that only the page's own forms are left. The original page's CSS may
 * seem to hide an added form, so it can be among the rejected ones.
 */
function withoutConfigured({ actions, rejected, reason }, addedInHtml) {
  const own = { actions: [...actions], rejected: [...rejected], reason };
  const take = (items, test) => {
    const at = items.findLastIndex(test);
    if (at !== -1) items.splice(at, 1);
    return at !== -1;
  };
  for (const added of addedInHtml) {
    if (take(own.actions, (x) => compareActionContracts(added, x) === null)) continue;
    const isHiddenCopy = (x) => /^form_(?:hidden|visibility_unclear)$/.test(x.reason);
    take(own.rejected, (x) => isHiddenCopy(x) && x.endpoint === added.endpoint && x.toolname === added.toolname);
  }
  return own;
}

/**
 * Compare the actions of the compact HTML with those the served Markdown lists.
 * `omittedForms` counts the page's own visible forms the Markdown does not offer, and
 * `omissions`, present when there are any, says how many of them are `unsafe` to
 * offer, went over a `limit` of core's, or are `damaged`: an action that the
 * Markdown lacks or changes. `assertions` are the expect-action results of
 * `analysis`, the very object analyzeHtml() returned, updated: one whose native form
 * failed in the HTML keeps its reason, but a configured action only has to be in the
 * Markdown, which a page may have room for when its HTML has none. When analyzeHtml() was given configured actions,
 * `configuredActions` says for each one what is wrong with it in the Markdown, or
 * null, and `findings` has a block for each that is missing or changed.
 * @param {{ analysis: object, markdown: string }} input
 */
export function compareMarkdownActions({ analysis, markdown }) {
  const listed = parseMarkdownActions(markdown);
  const { expected, base, readOriginal, readCompact, configured, addedInHtml } = actionState.get(analysis) ?? {
    expected: [],
    base: DEFAULT_BASE,
    readOriginal: () => ({ actions: [], rejected: [], reason: "not_read" }),
    readCompact: () => ({ actions: [], rejected: [], reason: "not_read" }),
    configured: [],
    addedInHtml: [],
  };
  const compact = withoutConfigured(readCompact(), addedInHtml);
  const missing = (action) => contractProblem(action, listed, "markdown");
  const omissions = { unsafe: 0, limit: 0, damaged: 0 };
  if (compact.reason === "ok") {
    for (const x of compact.rejected) if (x.visible) omissions[LIMIT_REASONS.has(x.reason) ? "limit" : "unsafe"]++;
    const missingFromMd = compact.actions.filter((x) => missing(x) !== null);
    if (missingFromMd.length > 0) {
      const orig = readOriginal();
      for (const x of missingFromMd) {
        if (orig.reason !== "ok") omissions.limit++;
        else if (contractProblem(x, orig.actions, "html") !== null) omissions.unsafe++;
        else omissions.damaged++;
      }
    }
  } else omissions.limit = Math.max(0, analysis.actions.forms.length - addedInHtml.length);
  const omittedForms = omissions.unsafe + omissions.limit + omissions.damaged;
  const assertions = analysis.assertions
    .filter((r) => r.kind === "expect-action")
    .map((r, i) => {
      if (!expected[i]) return r.ok ? { ...r, ok: false, reason: "markdown_not_compared" } : r;
      const { native, declared, nativeOk } = expected[i];
      if (!r.ok && (!nativeOk || declared.length === 0)) return r;
      const problem = [...native, ...declared].map(missing).find((x) => x !== null);
      if (problem) return { ...r, ok: false, reason: problem };
      return { ...r, ok: true, reason: `${native.length > 0 ? "" : "configured_"}action_contract_kept_in_markdown` };
    });
  const problems = configured.map(missing);
  return {
    omittedForms,
    ...(omittedForms > 0 && { omissions }),
    assertions,
    ...(configured.length > 0 && {
      configuredActions: problems,
      findings: configuredFindings(configured, problems, base, "configured_action_not_in_markdown", "Markdown"),
    }),
  };
}

// ---------------------------------------------------------------------------
// Where actions end in the served page

/** The first 4, 8 and 16 KiB, in decoded UTF-8 bytes. */
export const ACTION_WINDOWS = Object.freeze([4096, 8192, 16384]);

/**
 * Finds the first complete copy of an action in served HTML. The page is tokenized
 * once, and core reads its forms once or, for an action core added whose copy the
 * original's CSS seems to hide, twice. Core also reads the tokens of each window, so
 * that an action counts only when that much of the page has it by itself.
 */
function htmlLocator(html, bytesAt, { base, isHidden, raw }) {
  const tokens = [];
  inspectHtml(html, {
    maxBytes: Number.MAX_SAFE_INTEGER,
    minTextLength: 1,
    onToken(t) {
      if (t.kind !== "comment") tokens.push(t);
    },
    // Core asks for the place of a tag on its token. This comes right after onToken().
    onSpan({ start, next }) {
      Object.assign(tokens.at(-1), { start, next });
    },
  });
  const views = { css: { url: base, isHidden }, raw: { url: base } };
  const read = new Map();
  /** The actions of the page, or of what one window has of it, with their places. */
  const entriesIn = (view, window) => {
    const key = `${view} ${window}`;
    if (!read.has(key)) {
      let count = tokens.length;
      if (window !== undefined) {
        // No byte offset is below its character offset, so this stops soon after the window.
        const after = tokens.findIndex((t) => t.next > window);
        if (after !== -1) count = after;
        while (count > 0 && (tokens[count - 1].next === undefined || bytesAt(tokens[count - 1].next) > window)) count--;
      }
      const entries = [];
      extractActionsFromTokens(tokens.slice(0, count), {
        ...views[view],
        onEntry: (action, { start, end, baseEnd }) => entries.push({ action, start, end: baseEnd ?? end }),
      });
      read.set(key, entries);
    }
    return read.get(key);
  };
  const copiesIn = (view, contract, window) => entriesIn(view, window).filter(({ action }) => compareActionContracts(contract, action) === null);

  return (contract, isConfigured) => {
    let view = "css";
    let copies = copiesIn(view, contract);
    if (copies.length === 0 && isConfigured && raw) {
      // As in checkConfigured(). If the original had copies too, all hidden, nothing says which one was added.
      if (raw.original.actions.some((x) => compareActionContracts(contract, x) === null)) return null;
      view = "raw";
      copies = copiesIn(view, contract);
    }
    // Without a place for each copy, a later one can't be called the first.
    if (copies.length === 0 || copies.some(({ end }) => !Number.isSafeInteger(end))) return null;
    const { start, end } = copies.reduce((a, b) => (b.end < a.end ? b : a));
    const at = bytesAt(end);
    const complete = ACTION_WINDOWS.every(window => at > window || copiesIn(view, contract, window).some(x => x.start === start && x.end === end));
    return complete ? { at } : null;
  };
}

/** The same for served Markdown: core says where each entry of its section ends. */
function markdownLocator(markdown, bytesAt) {
  const entries = [];
  parseMarkdownActions(markdown, { onEntry: (action, { end }) => entries.push({ action, end }) });
  return (contract) => {
    const ends = entries.filter(({ action }) => compareActionContracts(contract, action) === null).map(({ end }) => end);
    return ends.length > 0 && ends.every(Number.isSafeInteger) ? { at: bytesAt(Math.min(...ends)) } : null;
  };
}

/**
 * How early the actions a check is about are complete in the page that is served:
 * `output`, as `format` "html" or "markdown". `analysis` is the very object
 * analyzeHtml() returned. `problems` has for each configured action null, or why the
 * served page lacks it, and `assertions` are the final expect-action results.
 *
 * Returns { configured, expected }, in those orders. Each has `status`,
 * `completeAtBytes`, `within` (window -> boolean) and `reason`. The status is
 * "complete", "unavailable" when the page lacks the action, or "not_located" when it
 * has it but core can't say where it ends: then `within` has null for each window,
 * never false. An expected action that stands for several is complete when all are,
 * and is null when it only stands for configured ones, which are listed already.
 * `byteOffset` is the size of what decoding left out before `output`, a BOM.
 * @param {{ analysis: object, output: string, format: string, problems: (string | null)[], assertions: object[], byteOffset?: number }} input
 */
export function locateActions({ analysis, output, format, problems, assertions, byteOffset = 0 }) {
  const state = actionState.get(analysis);
  const bytesAt = (offset) => byteOffset + Buffer.byteLength(output.slice(0, offset), "utf8");
  let locate;
  const find = (contract, isConfigured) => {
    locate ??= format === "markdown" ? markdownLocator(output, bytesAt) : htmlLocator(output, bytesAt, state);
    return locate(contract, isConfigured);
  };
  const describe = (status, at, reason) => ({
    status,
    completeAtBytes: at,
    within: Object.fromEntries(ACTION_WINDOWS.map((window) => [window, status === "not_located" ? null : at !== null && at <= window])),
    reason,
  });
  const place = (found) =>
    found.includes(null) ? describe("not_located", null, "position_unknown") : describe("complete", Math.max(...found.map(({ at }) => at)), null);
  return {
    configured: state.configured.map((action, i) => (problems[i] === null ? place([find(action, true)]) : describe("unavailable", null, problems[i]))),
    expected: assertions.map(({ ok, reason }, i) => {
      const { native, declared } = state.expected[i];
      if (native.length === 0 && declared.length > 0) return null;
      if (!ok) return describe("unavailable", null, reason);
      return place([...native.map((x) => find(x, false)), ...declared.map((x) => find(x, true))]);
    }),
  };
}

// ---------------------------------------------------------------------------
// Configured actions (--actions)
//
// Core decides what a valid configuration is and what contract each entry stands
// for, as it does for every adapter. This only words its answer for a report.

/** The place core's refusals start with. Their text has positions and names of keys, never a configured value. */
const REFUSED_AT = /^actions\[(\d+)\](?:\.fields\[(\d+)\])?/;

/**
 * Validate a whole --actions configuration for the page at `url`: every entry, not
 * only those for that page, as an adapter would refuse the file as a whole. Never
 * throws and sends nothing.
 *
 * `problem` is null, or says what is wrong without repeating a configured value.
 * `entries` then has only the entry it names, if any: `index` and `field` are
 * positions. Otherwise `entries` has for each action its `index`, whether it is for
 * this page (`matched`), and `path`, `endpoint` and `toolname` as they may be shown.
 * `actions` is what core takes, and `contracts` are those of the matched entries, in
 * their order; neither may be shown.
 * @param {unknown} config
 * @param {{ url: URL }} options
 */
export function readConfiguredActions(config, { url }) {
  const refuse = (problem) => {
    const [, index, field] = REFUSED_AT.exec(problem) ?? [];
    const entry = { index: Number(index), matched: false, field: field === undefined ? null : Number(field), path: null, endpoint: null, toolname: null };
    return { problem, entries: index === undefined ? [] : [entry], actions: null, contracts: [] };
  };
  if (!Array.isArray(config)) return refuse("it must be a JSON array of actions");
  let actions;
  try {
    actions = prepareActions(config);
  } catch (error) {
    return refuse(error.message.replace(/^Invalid actions: /, ""));
  }
  // Core can't know this until it gets the page: a reader would get a rewritten page for an answer.
  const loop = actions.actions.findIndex((action) => action.endpoint === url.pathname);
  if (loop !== -1) return refuse(`actions[${loop}].endpoint must not be the checked page`);
  const page = previewActions(actions, url.pathname, { url });
  // No action can name a path core calls invalid, such as an escaped or very long one, so that page just has none.
  if (!page.ok && page.reason !== "invalid_path") return refuse("the page's address must be its public https URL, or a loopback one");
  const entries = actions.actions.map(({ path, endpoint }, index) => ({
    index, matched: path === url.pathname, field: null, path: redactUrlPath(path, url.href), endpoint: redactUrlPath(endpoint, url.href), toolname: null,
  }));
  return { problem: null, entries, actions, contracts: page.actions };
}

/** Whether a URL is on a host that never exists (RFC 2606), such as the default --url. */
export const isPlaceholderHost = (url) => /(?:^|\.)invalid\.?$/i.test(url.hostname);

const PROBE_ACTION = { path: "/", title: "Probe", endpoint: "/probe", fields: [{ name: "q", label: "Q", type: "checkbox" }] };

/** Whether core accepts configured actions on the site of `url`: https, or http on a loopback host. */
export const isActionSite = (url) => previewActions([PROBE_ACTION], "/", { url: new URL("/", url) }).ok;

// ---------------------------------------------------------------------------
// Markdown output (core/markdown.mjs)
//
// This reads back only what that converter writes: "- " and "1. " markers,
// backtick fences, "*" and "~~" emphasis, and link destinations without spaces
// or parentheses. Any other Markdown syntax it writes is escaped page text.

const MD_CONTAINER = /^(?:\s|>|- |\d{1,9}\. |\[\^[^\]\s]+\]: )*/;
const MD_FENCE = /^(`{3,})[\w+-]*$/;
const MD_RULE = /^(?:---|\|(?: :?---:? \|)+)$/; // thematic breaks and table delimiter rows
const MD_ESCAPABLE = /[!-/:-@[-`{-~]/;
const MD_URL = /https?:\/\/[^\s<>[\]\\`*|"&]+/iy;
const MD_FOOTNOTE = /\[\^[^\]\s]+\]/y;
const MD_DESTINATION = /\(([^()\s<>]*)\)/y;

function matchAt(re, s, at) {
  re.lastIndex = at;
  return re.exec(s);
}

/** Visible text of one line of inline Markdown. Link destinations are added to `links`. */
function inlineMarkdownText(s, links) {
  const row = s[0] === "|"; // literal pipes at a line start are escaped
  const out = [];
  const open = []; // unclosed "[" or "![": { at: index in out, image }
  const edge = (c) => c === undefined || /\s/.test(c);
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const next = s[i + 1];
    if (c === "\\" && next !== undefined && MD_ESCAPABLE.test(next)) {
      out.push(next);
      i += 2;
      continue;
    }
    if (c === "`") {
      let from = i;
      while (s[from] === "`") from++;
      const fence = s.slice(i, from);
      let end = s.indexOf(fence, from);
      while (end !== -1 && s[end + fence.length] === "`") {
        while (s[end] === "`") end++;
        end = s.indexOf(fence, end);
      }
      if (end !== -1) {
        let code = s.slice(from, end);
        if (code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "") code = code.slice(1, -1);
        out.push(row ? code.replaceAll("\\|", "|") : code);
        i = end + fence.length;
        continue;
      }
    }
    if (c === "[") {
      const footnote = matchAt(MD_FOOTNOTE, s, i);
      if (footnote) {
        i += footnote[0].length;
        continue;
      }
    }
    if (c === "[" || (c === "!" && next === "[")) {
      const opener = c === "!" ? "![" : "[";
      open.push({ at: out.length, image: c === "!" });
      out.push(opener);
      i += opener.length;
      continue;
    }
    if (c === "]") {
      const start = open.pop();
      const destination = start && matchAt(MD_DESTINATION, s, i + 1);
      if (destination) {
        out[start.at] = "";
        if (!start.image) links.push(destination[1]);
        i += 1 + destination[0].length;
        continue;
      }
    }
    if (c === "*") {
      let end = i;
      while (s[end] === "*") end++;
      if (edge(s[i - 1]) && edge(s[end])) out.push(s.slice(i, end)); // "5 * 3" is not emphasis
      i = end;
      continue;
    }
    if (c === "~" && next === "~") {
      i += 2;
      continue;
    }
    const url = c === "h" || c === "H" ? matchAt(MD_URL, s, i) : null;
    out.push(url ? url[0] : row && c === "|" ? " " : c);
    i += url ? url[0].length : 1;
  }
  return out.join("");
}

/** What a reader of core's Markdown sees: its text, its link destinations and its Canonical line. */
function readMarkdown(markdown) {
  const lines = markdown.split("\n");
  // The Source/Canonical lines are the first block, or follow a title taken from <title>.
  const provenance = /^(?:Source|Canonical): \S+$/;
  let canonical = null;
  for (let i = lines[0].startsWith("# ") ? 2 : 0; provenance.test(lines[i] ?? ""); i++) {
    if (lines[i].startsWith("Canonical: ")) canonical = lines[i].slice("Canonical: ".length);
    lines[i] = "";
    if (canonical !== null) break;
  }

  const text = [];
  const links = [];
  let actions = []; // the text of a section before the page's own, kept apart so that it never splits that
  let actionsAt = -1;
  let fence = null;
  for (const line of lines) {
    if (fence) {
      let code = line;
      for (let n = 0; n < fence.quotes; n++) code = code.replace(/^\s*> ?/, "");
      if (code.trim() === fence.mark) fence = null;
      else text.push(code);
      continue;
    }
    if (line === MARKDOWN_ACTION_MARKERS.start) {
      if (actionsAt === -1) actionsAt = text.length;
      continue;
    }
    if (line === MARKDOWN_ACTION_MARKERS.native) continue;
    if (line === MARKDOWN_ACTION_MARKERS.end) {
      if (actionsAt !== -1) actions = text.splice(actionsAt);
      continue;
    }
    const [prefix] = MD_CONTAINER.exec(line);
    const rest = line.slice(prefix.length);
    const mark = MD_FENCE.exec(rest)?.[1];
    if (mark) fence = { mark, quotes: prefix.split(">").length - 1 };
    else if (!MD_RULE.test(rest)) text.push(inlineMarkdownText(rest.replace(/^#{1,6} /, ""), links));
  }
  return { text: normalizeText([...text, ...actions].join("\n")), links, canonical };
}

/** resolveKey() that ignores whether a character core encodes in link destinations is encoded. */
function destinationKey(raw, base) {
  const key = resolveKey(raw, base);
  return key === null ? null : key.replace(/%(?:22|28|29|3c|3e|5c|60|7c)/gi, decodeURIComponent);
}

/**
 * Evaluate the text, link and canonical assertions against the Markdown core
 * serves. Forms and tools are checked in the HTML by analyzeHtml(), and actions
 * by compareMarkdownActions(). Results have the same shape as analyzeHtml()'s `assertions`.
 * @param {{ markdown: string, assertions?: object, baseUrl?: string }} input
 */
export function analyzeMarkdownAssertions({ markdown, assertions = {}, baseUrl = DEFAULT_BASE } = {}) {
  const base = validBase(baseUrl);
  const { text, links, canonical } = readMarkdown(String(markdown ?? ""));
  const has = (t) => {
    const needle = normalizeText(t);
    return needle.length > 0 && text.includes(needle);
  };
  const results = [];
  for (const t of list(assertions?.expectText)) {
    const ok = has(t);
    results.push({ kind: "expect-text", target: safeEcho(t), ok, reason: ok ? "found_in_markdown_text" : "not_in_markdown_text" });
  }
  for (const t of list(assertions?.forbidText)) {
    const ok = !has(t);
    results.push({ kind: "forbid-text", target: safeEcho(t), ok, reason: ok ? "absent_from_markdown_text" : "present_in_markdown_text" });
  }
  const linkKeys = new Set(links.filter((href) => !inertHref(href)).map((href) => destinationKey(href, base)));
  for (const t of list(assertions?.expectLink)) {
    const key = inertHref(t) ? null : destinationKey(t, base);
    const ok = key !== null && linkKeys.has(key);
    const reason = ok ? "markdown_link_found" : key === null ? "link_not_usable" : "no_markdown_link";
    results.push({ kind: "expect-link", target: echoTarget("expect-link", t, base), ok, reason });
  }
  const canonicalKey = canonical === null ? null : resolveKey(canonical, base);
  for (const t of list(assertions?.expectCanonical)) {
    const ok = canonicalKey !== null && resolveKey(t, base) === canonicalKey;
    const reason = ok ? "canonical_matches" : canonicalKey !== null ? "canonical_differs" : "no_canonical";
    results.push({ kind: "expect-canonical", target: echoTarget("expect-canonical", t, base), ok, reason });
  }
  return results;
}

/** An assertion's target as reports show it: URLs are reduced to a redacted path. */
export function echoTarget(kind, t, base) {
  if (kind === "expect-link" || kind === "expect-canonical") return redactUrlPath(t, base);
  if (kind === "expect-form" || (kind === "expect-action" && !TOOL_SPEC.test(t))) {
    const { method, path } = parseFormTarget(t, base);
    return `${method ? `${method}:` : ""}${redactUrlPath(path, base)}`;
  }
  return safeEcho(t);
}

function finish(findings, assertions, actions, removedAssets, stats) {
  const status =
    assertions.some((r) => !r.ok) || findings.some((f) => f.severity === "block")
      ? "blocked"
      : findings.some((f) => f.severity === "review")
        ? "review"
        : "pass";
  return { status, findings, assertions, actions, removedAssets, stats };
}
