import { DEFAULT_MAX_BYTES } from "./policy.mjs";

// A small, deterministic HTML tokenizer that follows the WHATWG tokenizer
// states that matter for this transform: data, tags with quoted attributes,
// comments, RCDATA (title, textarea), RAWTEXT (style, xmp, iframe, noembed,
// noframes), PLAINTEXT and script data including its escaped states.
// Anything it cannot close (EOF inside a tag, comment, script, style, title...)
// makes the whole transform fall back to the original input. So do pages whose
// rendered text depends on a script it would remove: app shells (including
// partial ones, and ones whose only text is hidden) and unresolved streamed
// React Suspense boundaries.

export const DEFAULT_MIN_TEXT_LENGTH = 20;

const WS = new Set(["\t", "\n", "\f", "\r", " "]);
const RCDATA = new Set(["title", "textarea"]);
const RAWTEXT = new Set(["style", "xmp", "iframe", "noembed", "noframes"]);
const DROP_REL = new Set(["stylesheet", "preload", "modulepreload"]);
const JS_NOTICE =
  /\b(?:enable|turn on|activate|allow)\s+javascript\b|\bjavascript\s+(?:is\s+)?(?:required|disabled|must be enabled|needs to be enabled)\b|\brequires?\s+javascript\b/i;

// Negated phrasing is blanked out before JS_NOTICE runs, so "does not require
// JavaScript" or "no need to enable JavaScript" never reads as a notice.
const ENABLE = "(?:enable|turn\\s+on|activate|allow)";
const NEGATED_JS = new RegExp(
  [
    "\\b(?:no|not|without|never)\\s+(?:any\\s+)?javascript\\b(?:\\s+(?:is\\s+)?(?:required|needed|necessary))?",
    `\\b(?:(?:does|do|did)\\s+not|(?:doesn|don|didn)['\u2019]t)\\s+(?:require|need)(?:\\s+to\\s+${ENABLE})?\\s+javascript\\b`,
    `\\bno\\s+need\\s+to\\s+${ENABLE}\\s+javascript\\b`,
    "\\bworks?\\s+without\\s+javascript\\b",
  ].join("|"),
  "gi",
);

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
const CHROME = new Set(["header", "nav", "footer"]);
const MOUNT_IDS = new Set(["root", "__next", "app"]);
const UNTIL_FOUND = /^until-found$/i; // without the u flag, i is ASCII-only
// A call to React's streamed Suspense swap helpers ($RC, $RS, $RX) with one or
// two string-literal ids, e.g. $RC("B:0","S:0"). No lookbehind (ES2018+).
const SWAP_CALL = /(?:^|[^A-Za-z0-9_$])\$R[CSX]\s*\(\s*(["'])([^"'\\]{1,128})\1(?:\s*,\s*(["'])([^"'\\]{1,128})\3)?/g;

class Fallback extends Error {
  constructor(reason = "malformed_html") {
    super(reason);
    this.reason = reason;
  }
}

function isAlpha(c) {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
}

/**
 * Parse a start or end tag beginning at `<` (index i). Returns null at EOF.
 * Attribute names are lowercased; the first occurrence of a name wins.
 */
export function parseTag(s, i) {
  const tag = scanTag(s, i, false);
  return tag && { name: tag.name, end: tag.end, attrs: tag.attrs, selfClosing: tag.selfClosing, next: tag.next };
}

/**
 * parseTag plus `styles`: with `captureStyles`, every `style` attribute on a
 * start tag as a flat [sepStart, attrStart, attrEnd, value, ...] list (null when
 * there is none). s[sepStart, attrStart) is the whitespace or "/" run before the
 * attribute, possibly empty.
 */
function scanTag(s, i, captureStyles) {
  const end = s[i + 1] === "/";
  let j = i + (end ? 2 : 1);
  const nameStart = j;
  while (j < s.length && !WS.has(s[j]) && s[j] !== "/" && s[j] !== ">") j++;
  const name = s.slice(nameStart, j).toLowerCase();
  const attrs = new Map();
  let selfClosing = false;
  let styles = null;
  for (;;) {
    const sepStart = j;
    while (j < s.length && (WS.has(s[j]) || s[j] === "/")) {
      selfClosing = s[j] === "/" && s[j + 1] === ">";
      j++;
    }
    if (j >= s.length) return null;
    if (s[j] === ">") return { name, end, attrs, selfClosing, next: j + 1, styles };
    selfClosing = false;
    const attrStart = j;
    j++; // the first character (even "=") always belongs to the name
    while (j < s.length && !WS.has(s[j]) && s[j] !== "/" && s[j] !== ">" && s[j] !== "=") j++;
    const attr = s.slice(attrStart, j).toLowerCase();
    // Whitespace after a name belongs to the attribute only when "=" follows.
    let k = j;
    while (k < s.length && WS.has(s[k])) k++;
    let value = "";
    if (s[k] === "=") {
      j = k + 1;
      while (j < s.length && WS.has(s[j])) j++;
      const q = s[j];
      if (q === '"' || q === "'") {
        const close = s.indexOf(q, j + 1);
        if (close === -1) return null;
        value = s.slice(j + 1, close);
        j = close + 1;
      } else {
        const valueStart = j;
        while (j < s.length && !WS.has(s[j]) && s[j] !== ">") j++;
        value = s.slice(valueStart, j);
      }
    }
    if (!attrs.has(attr)) attrs.set(attr, value);
    if (captureStyles && !end && attr === "style") (styles ??= []).push(sepStart, attrStart, j, value);
  }
}

// ---------------------------------------------------------------------------
// Inline style classifier. Everything here fails closed: a style attribute is
// dropped only when every declaration is on the allowlist below with a value
// known to be decoration. Any other property (unknown, future or prefixed) keeps it.

const ALLOWED = new Map(); // property -> value category checked by classifyStyle
const allow = (kind, props) => {
  for (const prop of props.split(" ")) ALLOWED.set(prop, kind);
};
const words = list => new Set(list.split(" "));

// The value cannot hide, reveal, reorder or change content, whatever var() yields.
allow(
  "decorative",
  "background background-color background-position background-repeat background-size background-clip background-origin " +
    "background-attachment border border-top border-right border-bottom border-left border-width border-top-width " +
    "border-right-width border-bottom-width border-left-width border-style border-top-style border-right-style " +
    "border-bottom-style border-left-style border-color border-top-color border-right-color border-bottom-color " +
    "border-left-color border-collapse border-spacing border-radius border-top-left-radius border-top-right-radius " +
    "border-bottom-left-radius border-bottom-right-radius corner-shape outline outline-color outline-style outline-width " +
    "outline-offset box-shadow text-shadow accent-color caret-color fill stroke column-rule-color font-family font-weight " +
    "font-style font-variant font-variant-numeric font-feature-settings font-variation-settings letter-spacing word-spacing " +
    "text-align text-transform text-overflow text-wrap overflow-wrap word-break hyphens padding padding-top padding-right " +
    "padding-bottom padding-left padding-inline padding-block gap row-gap column-gap box-sizing aspect-ratio object-fit " +
    "object-position image-rendering justify-content justify-items justify-self align-items align-content align-self " +
    "place-items place-content place-self flex-wrap flex-grow flex-shrink grid-template-columns grid-template-rows " +
    "list-style list-style-type list-style-position will-change cursor user-select",
);
allow("color", "color");
allow("opacity", "opacity");
allow("overflow", "overflow overflow-x overflow-y");
allow("zero-offset", "top right bottom left inset");
allow("offset", "margin margin-top margin-right margin-bottom margin-left margin-inline margin-block z-index");
allow("min-size", "min-width min-height min-inline-size min-block-size");
allow("box-size", "width height max-width max-height inline-size block-size max-inline-size max-block-size");
allow("text-size", "font-size line-height");
allow("keyword", "display position flex-direction white-space transform");

const SAFE_KEYWORDS = {
  display: words(
    "block inline inline-block flex inline-flex grid inline-grid contents flow-root table inline-table table-row " +
      "table-cell table-row-group table-header-group table-footer-group table-column table-column-group table-caption list-item",
  ),
  position: words("static relative absolute fixed sticky"),
  "flex-direction": words("row column"),
  "white-space": words("normal nowrap"),
  transform: words("none"),
};
const SAFE_SIZE = words("auto none fit-content max-content min-content");
const SAFE_OVERFLOW = words("visible auto scroll hidden clip");
const COLOR_FN = words("rgb rgba hsl hsla hwb lab lch oklab oklch color");
const HIDDEN_COLOR = /\btransparent\b|#(?:[0-9a-f]{3}0|[0-9a-f]{6}00)(?![0-9a-z_-])/;
const HIDING_NAME = /[-_](?:display|visibility|visible|hidden|hide|opacity|clip|content|speak)(?:$|[-_])/;
const MAYBE_HIDING_NAME = /[-_](?:display|visib|hid|opacity|clip|content|speak)/; // for a whole style attribute
const HIDING_WORD = /\b(?:hidden|collapse|line-through)\b/;
const ASSET_FN = /(?:^|[^a-z0-9_-])(?:url|env|attr)\s*\(/;
const NON_NEGATIVE = /^\+?(\d+(?:\.\d+)?|\.\d+)([a-z]+|%)?$/; // one plain number, no exponent
// A character reference that could spell CSS syntax. "&amp;" and a bare "&"
// cannot; they are only ever text.
const OPAQUE_ENTITY = /&(?!amp;)(?:#|quot|[a-z][a-z0-9]*;)/i;
// Styles in foreign content are always kept: could this one read a custom property?
const FOREIGN_VAR = /var\(|\\|\/\*|&(?!(?:amp|quot|apos|#3[49]);)(?:#|quot|[a-z][a-z0-9]*;)/i;
// Where it could hide or reveal content: `style`, and these presentation attributes.
const FOREIGN_VAR_ATTRS = ["style", "display", "visibility", "opacity", "clip-path", "mask", "filter", "fill-opacity", "stroke-opacity"];

// classifyStyle results, as bits.
const DROPPABLE = 1;
const HAS_CUSTOM = 2; // droppable, and defines a custom property
const MAY_USE_VAR = 4; // kept, and may read a custom property where it matters

const isSpace = c => c === 32 || (c >= 9 && c <= 13 && c !== 11);
const isNameChar = c => (c >= 97 && c <= 122) || c === 45 || (c >= 48 && c <= 57) || c === 95; // [a-z0-9_-]

/**
 * Classify a raw `style` attribute value. DROPPABLE only when it is
 * unambiguously presentation: nothing that hides, reveals, generates, reorders
 * or strikes text, no assets, and nothing this scanner cannot read with
 * certainty. With `keepCustom`, a style that defines a custom property is kept.
 */
function classifyStyle(raw, selfHidden, keepCustom) {
  if (raw.includes("\\") || raw.includes("/*") || raw.includes("*/")) return MAY_USE_VAR;
  let css = raw;
  let ok = true;
  if (raw.includes("&")) {
    // Quotes are the only references decoded, before lowercasing: "&Quot;" is not one.
    css = raw.replace(/&(?:quot|QUOT|#34|#[xX]22);/g, '"').replace(/&(?:apos|#39|#[xX]27);/g, "'");
    if (css.includes("&")) {
      if (OPAQUE_ENTITY.test(css)) return MAY_USE_VAR;
      ok = false; // an "&" in a quoted URL or string: kept, but readable
    }
  }
  css = css.toLowerCase();
  const hasParen = css.includes("(");
  const hasVar = hasParen && css.includes("var(");
  const scanAll = hasVar && !keepCustom; // a later declaration may still need custom properties
  if (hasParen && ASSET_FN.test(css)) ok = false;
  if (!ok && !scanAll) return 0;

  const hasCustom = css.includes("--");
  const maybeHidingName = hasCustom && MAYBE_HIDING_NAME.test(css);
  const maybeHidingWord = hasCustom && HIDING_WORD.test(css);
  const maybeDecoration = hasVar && hasCustom && css.includes("text-decoration");
  let customSeen = false;
  let overflowClip = false;
  let tinyBox = false;

  let paren = 0;
  let start = 0;
  let colon = -1;
  let bang = -1; // "!" outside quotes in this declaration
  for (let i = 0; i <= css.length; i++) {
    const c = i < css.length ? css.charCodeAt(i) : 59; // the end closes the last declaration
    // Letters, digits, "-", ".", "," and spaces are the bulk of any style.
    if ((c >= 97 && c <= 122) || (c >= 44 && c <= 57) || c === 32) continue;
    if (c === 58 /* : */) {
      if (colon === -1 && paren === 0) colon = i;
    } else if (c === 40 /* ( */) paren++;
    else if (c === 41 /* ) */) {
      if (--paren < 0) return MAY_USE_VAR;
    } else if (c === 34 || c === 39 /* quotes */) {
      for (i++; ; i++) {
        const q = css.charCodeAt(i); // NaN at the end
        if (q === c) break;
        // CSS ends an unclosed string at a newline and resumes parsing after it.
        if (q !== q || q === 10 || q === 12 || q === 13) return MAY_USE_VAR;
      }
    } else if (c === 33 /* ! */) {
      if (bang !== -1) return MAY_USE_VAR;
      bang = i;
    } else if (c === 38 || c === 64 || c === 91 || c === 93 || c === 123 || c === 125 /* & @ [ ] { } */) return MAY_USE_VAR;
    else if (c === 59 /* ; */) {
      if (paren > 0) {
        if (i === css.length) return MAY_USE_VAR;
        continue;
      }
      let nameStart = start;
      start = i + 1;
      while (nameStart < i && isSpace(css.charCodeAt(nameStart))) nameStart++;
      if (nameStart === i) continue; // empty declaration
      if (colon === -1) return MAY_USE_VAR;
      let to = i;
      if (bang !== -1) {
        if (bang < colon || css.slice(bang + 1, i).trim() !== "important") return MAY_USE_VAR;
        to = bang;
      }
      let nameEnd = colon;
      while (nameEnd > nameStart && isSpace(css.charCodeAt(nameEnd - 1))) nameEnd--;
      let from = colon + 1;
      while (from < to && isSpace(css.charCodeAt(from))) from++;
      while (to > from && isSpace(css.charCodeAt(to - 1))) to--;
      colon = bang = -1;

      let safe = from < to;
      if (safe && css.charCodeAt(nameStart) === 45 && css.charCodeAt(nameStart + 1) === 45) {
        if (keepCustom) return 0;
        // Inert once stylesheets are gone, unless it records hiding or meaning
        // or a kept style reads it (see keepCustomProps in tokenize).
        customSeen = true;
        safe = nameEnd > nameStart + 2;
        for (let k = nameStart + 2; safe && k < nameEnd; k++) safe = isNameChar(css.charCodeAt(k));
        if (safe && maybeHidingName) safe = !HIDING_NAME.test(css.slice(nameStart, nameEnd));
        if (safe && maybeHidingWord) safe = !HIDING_WORD.test(css.slice(from, to));
        if (safe && maybeDecoration) {
          safe = !(css.slice(nameStart, nameEnd).includes("text-decoration") && css.slice(from, to).includes("var("));
        }
      } else if (safe) {
        const prop = css.slice(nameStart, nameEnd);
        const value = css.slice(from, to);
        const kind = ALLOWED.get(prop);
        safe = kind === "decorative" || (kind !== undefined && isDecorative(kind, prop, value, selfHidden));
        if (safe && kind === "box-size" && parseFloat(value) <= 1) tinyBox = true; // in any unit
        else if (safe && kind === "overflow" && (value.includes("hidden") || value.includes("clip"))) overflowClip = true;
      }
      if (!safe) {
        if (!scanAll) return 0;
        if (css.slice(from, to).includes("var(")) return MAY_USE_VAR;
        ok = false;
      }
    }
  }
  if (!ok || (overflowClip && tinyBox)) return 0; // the visually-hidden 1px box
  return customSeen ? DROPPABLE | HAS_CUSTOM : DROPPABLE;
}

/** Whether a lowercased value is safe for an allowed property that is not decorative outright. */
function isDecorative(kind, prop, value, selfHidden) {
  if (kind === "color") return isVisibleColor(value);
  if (value.includes("(")) return false; // var(), calc()...: not evaluated
  switch (kind) {
    case "keyword":
      // Author display overrides the `hidden` attribute and a closed <dialog>.
      return SAFE_KEYWORDS[prop].has(value) && !(selfHidden && prop === "display");
    case "offset":
      return !value.includes("-"); // no negative margin or layer
    case "zero-offset": {
      // Any other offset might move content out of view.
      const parts = value.split(/\s+/);
      return parts.length <= (prop === "inset" ? 4 : 1) && parts.every(part => Number(NON_NEGATIVE.exec(part)?.[1]) === 0);
    }
    case "overflow": {
      const parts = value.split(/\s+/);
      return parts.length <= 2 && parts.every(part => SAFE_OVERFLOW.has(part));
    }
  }
  if (kind === "text-size" ? prop === "line-height" && value === "normal" : kind !== "opacity" && SAFE_SIZE.has(value)) return true;
  const m = NON_NEGATIVE.exec(value);
  if (!m) return false;
  const n = Number(m[1]);
  if (kind === "opacity") return m[2] === undefined ? n > 0.05 : m[2] === "%" && n > 5;
  return n > 0 || kind === "min-size";
}

/** False for a text color that is transparent, or that is not a plain literal: var() is never resolved. */
function isVisibleColor(value) {
  if (HIDDEN_COLOR.test(value)) return false;
  const open = value.indexOf("(");
  if (open === -1) return true;
  if (!value.endsWith(")") || !COLOR_FN.has(value.slice(0, open))) return false;
  const args = value.slice(open + 1, -1);
  if (args.includes("(")) return false; // var(), calc() or a second function
  const slash = args.lastIndexOf("/");
  const alpha = slash === -1 ? args.split(",")[3] : args.slice(slash + 1);
  return alpha === undefined || parseFloat(alpha) > 0;
}

function endTagAt(s, i, name) {
  if (s[i] !== "<" || s[i + 1] !== "/") return false;
  if (s.slice(i + 2, i + 2 + name.length).toLowerCase() !== name) return false;
  const after = s[i + 2 + name.length];
  return after !== undefined && (WS.has(after) || after === "/" || after === ">");
}

/** Index of the end tag `</name` that closes a RAWTEXT/RCDATA element, or -1. */
function findEndTag(s, from, name) {
  const re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
  re.lastIndex = from;
  const m = re.exec(s);
  return m ? m.index : -1;
}

/**
 * Index of the `</script` that closes a script element, honouring the script
 * data escaped and double-escaped states. -1 if the script never closes.
 */
function findScriptEnd(s, from) {
  let state = 0; // 0 script data, 1 escaped, 2 double escaped
  let dashes = 0;
  let i = from;
  while (i < s.length) {
    if (state === 0) {
      if (s.startsWith("<!--", i)) {
        state = 1;
        dashes = 2;
        i += 4;
        continue;
      }
      if (endTagAt(s, i, "script")) return i;
      i++;
      continue;
    }
    const c = s[i];
    if (c === "-") {
      dashes++;
      i++;
      continue;
    }
    if (c === ">" && dashes >= 2) {
      state = 0;
      dashes = 0;
      i++;
      continue;
    }
    dashes = 0;
    if (state === 1) {
      if (endTagAt(s, i, "script")) return i;
      if (s[i] === "<" && s.slice(i + 1, i + 7).toLowerCase() === "script") {
        const after = s[i + 7];
        if (after !== undefined && (WS.has(after) || after === "/" || after === ">")) {
          state = 2;
          i += 7;
          continue;
        }
      }
    } else if (endTagAt(s, i, "script")) {
      state = 1;
      i += 8;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Index of `</name` closing a <style> or <script> inside <svg>/<math>, or -1.
 * Foreign content is tokenized as ordinary markup, so a `</style>` inside a
 * CDATA section or a comment does not close the element. Unclosed CDATA or
 * comments return -1 (fall back) rather than guess.
 */
function findForeignEnd(s, from, name) {
  for (let i = from; ; ) {
    const lt = s.indexOf("<", i);
    if (lt === -1) return -1;
    if (s.startsWith("<![CDATA[", lt)) {
      const close = s.indexOf("]]>", lt + 9);
      if (close === -1) return -1;
      i = close + 3;
    } else if (s.startsWith("<!--", lt)) {
      i = commentEnd(s, lt);
      if (i === -1) return -1;
    } else if (endTagAt(s, lt, name)) return lt;
    else i = lt + 1;
  }
}

/** End of a comment starting with `<!--` at i (index after its close), or -1. */
export function commentEnd(s, i) {
  const j = i + 4;
  if (s[j] === ">") return j + 1; // <!-->
  if (s.startsWith("->", j)) return j + 2; // <!--->
  COMMENT_CLOSE.lastIndex = j;
  const m = COMMENT_CLOSE.exec(s);
  return m ? m.index + m[0].length : -1;
}
const COMMENT_CLOSE = /--!?>/g;

function isJsonLd(attrs) {
  const type = attrs.get("type");
  if (type === undefined) return false;
  return type.split(";")[0].trim().toLowerCase() === "application/ld+json";
}

function dropsLink(attrs) {
  const rel = attrs.get("rel");
  if (!rel) return false;
  return rel.toLowerCase().split(/[\t\n\f\r ]+/).some(token => DROP_REL.has(token));
}

function utf8Length(s, limit) {
  // Every UTF-16 code unit is at least one UTF-8 byte and at most three.
  if (s.length > limit) return limit + 1;
  if (s.length * 3 <= limit) return s.length;
  return new TextEncoder().encode(s).length;
}

function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function countVisible(text) {
  const stripped = text.replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);?/gi, " ");
  const matches = stripped.match(/[\p{L}\p{N}\p{Sc}]/gu);
  return matches ? matches.length : 0;
}

/** The `hidden` attribute hides an element unless its value is "until-found". */
function hiddenAttr(attrs) {
  const value = attrs.get("hidden");
  return value !== undefined && !UNTIL_FOUND.test(value);
}

function emptyStats() {
  return {
    visibleChars: 0,
    nonChromeChars: 0,
    droppedScripts: 0,
    keptJsonLd: 0,
    droppedStyles: 0,
    droppedLinks: 0,
    droppedComments: 0,
  };
}

/**
 * Inspect and transform an HTML page in one tokenization pass.
 *
 * `reason` is "optimized" (html is the rewrite), "no_change" (html is the
 * input: nothing to remove), or a fallback with html null: "empty_body"
 * (non-string or empty input), "too_large", "nul_byte", "malformed_html",
 * "html_shell" (JavaScript app shell, partial shell or hidden-text shell) or
 * "streamed_suspense" (unresolved streamed React Suspense boundary).
 *
 * `options.onToken`, when a function, observes every token as a plain object:
 *   { kind: "script", dropped, jsonLd, inert, attrs, content }
 *   { kind: "style", dropped, inert, attrs, content }
 *   { kind: "link", dropped, inert, attrs }
 *   { kind: "comment", dropped, inert }
 *   { kind: "tag", name, end, selfClosing, attrs, inert, hidden }
 *   { kind: "text", text, visible, nonChrome, inert, hidden }
 * `inert` means inside an inert <template> (for a tag: opening, closing or
 * inside one); `hidden` means inside a `hidden` element or closed <dialog>.
 * `visible` text counts as page text (not inert, hidden, <noscript>, <title>
 * or other raw text); `nonChrome` visible text is outside header/nav/footer.
 * Observer errors are ignored. When it is absent nothing extra is allocated.
 *
 * Stats are complete for "optimized", "no_change", "html_shell" and
 * "streamed_suspense"; for "malformed_html" the drop counters cover the input
 * read before the error and the character counts are 0.
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number, onToken?: (token: object) => void }} [options]
 */
export function inspectHtml(html, options = {}) {
  const stats = emptyStats();
  const result = (out, reason) => ({ html: out, changed: reason === "optimized", reason, stats });
  if (typeof html !== "string" || html.length === 0) return result(null, "empty_body");
  const maxBytes = positiveInt(options?.maxBytes, DEFAULT_MAX_BYTES);
  const minText = positiveInt(options?.minTextLength, DEFAULT_MIN_TEXT_LENGTH);
  if (utf8Length(html, maxBytes) > maxBytes) return result(null, "too_large");
  if (html.includes("\u0000")) return result(null, "nul_byte");
  const emit = typeof options?.onToken === "function" ? options.onToken : null;

  try {
    const out = tokenize(html, minText, stats, emit);
    return out === html ? result(html, "no_change") : result(out, "optimized");
  } catch (error) {
    if (error instanceof Fallback) return result(null, error.reason);
    throw error;
  }
}

/**
 * Core transform. Returns the rewritten string, or null when the input must be
 * left untouched (malformed, binary, oversized, JavaScript shell...).
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number }} [options]
 * @returns {string | null}
 */
export function transformHtml(html, options = {}) {
  return inspectHtml(html, { maxBytes: options?.maxBytes, minTextLength: options?.minTextLength }).html;
}

function tokenize(s, minText, stats, emit) {
  const out = [];
  let text = ""; // visible character data, for the shell check
  let nonChromeText = ""; // visible text outside <header>/<nav>/<footer>
  let chromeExcluded = false; // some visible text was chrome
  let mainText = ""; // visible text inside <main>
  let mountText = ""; // visible text inside #root/#__next/#app, outside chrome
  let mainSeen = false;
  let mountSeen = false; // a visible app mount was opened
  let hiddenMountSeen = false; // an app mount inside or on a hidden element
  let noscript = 0;
  let droppedScript = false;
  let foreign = 0; // depth inside <svg>/<math>
  // Open <template> elements, innermost last: true when inert. A plain
  // <template> is inert (never rendered without script), so its contents are
  // kept verbatim and never count as visible text. A Declarative Shadow DOM
  // <template shadowrootmode="open|closed"> renders without script and is handled normally.
  const templates = [];
  let inert = 0; // number of inert entries in `templates`
  // Tracked open HTML elements outside foreign and inert content: hidden
  // subtrees (`hidden`, closed <dialog>), chrome, <main> and app mounts. This
  // is not a tree builder: each frame counts the same-name start tags opened
  // inside it (`nest`), so `<div hidden><div>x</div></div>` closes on the
  // outer </div>. An end tag that closes a frame also closes frames opened
  // after it. Unclosed frames simply stay open, which only hides more text
  // (falling back more often, never less).
  const frames = [];
  let hidden = 0;
  let chrome = 0;
  let main = 0;
  let mount = 0;
  // Streamed Suspense: ids passed to $RC/$RS/$RX in removed scripts, and ids
  // of <template> and hidden elements.
  let swapIds = null;
  let boundaryIds = null;
  let copied = 0; // s[copied, i) is pending output
  // Inline custom properties are inert only while no kept inline style reads
  // one through var(). The first that may do so keeps them all, page-wide:
  // removals already made are undone from `customDrops` at the end.
  let keepCustomProps = false;
  let customDrops = null; // flat [slot in `out`, from, to, ...]
  let otherDrops = false;
  let i = 0;

  const notify = emit
    ? token => {
        try {
          emit(token);
        } catch {
          // Observer errors never disturb parsing.
        }
      }
    : null;
  // Observer helpers exist only with an observer; call sites check `notify`.
  const attrsOf = notify ? tag => Object.fromEntries(tag.attrs) : null;
  const tagToken = notify
    ? (tag, isInert, isHidden) =>
        notify({ kind: "tag", name: tag.name, end: tag.end, selfClosing: tag.selfClosing, attrs: attrsOf(tag), inert: isInert, hidden: isHidden })
    : null;

  // `excluded`: not page body (<title>, raw text). `isHidden`: the text's own
  // raw-text element is hidden (<textarea hidden>, <plaintext hidden>), which
  // opens no hidden frame.
  const addText = (chunk, excluded = false, isHidden = false) => {
    if (chunk === "") return;
    const textHidden = hidden > 0 || isHidden;
    const visible = !excluded && !noscript && !inert && !textHidden;
    if (visible) {
      text += chunk;
      if (chrome) chromeExcluded = true;
      else nonChromeText += chunk;
      if (main) mainText += chunk;
      // Chrome nested inside a mount (<div id="__next"><header>...) is not app content.
      if (mount && !chrome) mountText += chunk;
    }
    if (notify) notify({ kind: "text", text: chunk, visible, nonChrome: visible && !chrome, inert: inert > 0, hidden: textHidden });
  };
  const drop = (from, to) => {
    if (inert) return; // inert template content is preserved as written
    out.push(s.slice(copied, from));
    copied = to;
    otherDrops = true;
  };
  const dropCustom = (from, to) => {
    out.push(s.slice(copied, from), "");
    (customDrops ??= []).push(out.length - 1, from, to);
    copied = to;
  };
  // Remove a start tag's `style` attributes, all or none: dropping only some
  // could promote a duplicate that browsers ignore.
  const dropStyles = (styles, selfHidden) => {
    let droppable = true;
    let custom = false;
    for (let m = 0; m < styles.length; m += 4) {
      const verdict = classifyStyle(styles[m + 3], selfHidden, keepCustomProps);
      if (verdict & MAY_USE_VAR) keepCustomProps = true;
      if (!(verdict & DROPPABLE)) droppable = false;
      if (verdict & HAS_CUSTOM) custom = true;
      // A stray "=" next starts an attribute name; without this attribute in
      // between it would become the previous attribute's value.
      let k = styles[m + 2];
      while (WS.has(s[k])) k++;
      if (s[k] === "=") droppable = false;
    }
    if (!droppable) return;
    const remove = custom ? dropCustom : drop;
    for (let m = 0; m < styles.length; m += 4) {
      const sepStart = styles[m];
      const attrStart = styles[m + 1];
      while (m + 4 < styles.length && styles[m + 4] === styles[m + 2]) m += 4;
      const to = styles[m + 2];
      // Keep the leading separator unless whitespace or ">" follows, so the
      // neighbours never merge (class=a style="x"/> or hidden style="x"id=b).
      remove(s[to] === ">" || WS.has(s[to]) ? sepStart : attrStart, to);
    }
  };
  // End tag closing a raw/script element; throws on EOF.
  const closeOf = (close) => {
    if (close === -1) throw new Fallback();
    const endTag = parseTag(s, close);
    if (!endTag) throw new Fallback();
    return endTag;
  };
  const addId = (id) => {
    if (!id) return;
    if (!boundaryIds) boundaryIds = new Set();
    boundaryIds.add(id);
  };
  const release = (frame) => {
    if (frame.hidden) hidden--;
    if (frame.chrome) chrome--;
    if (frame.main) main--;
    if (frame.mount) mount--;
  };
  const openElement = (name, attrs, selfHidden) => {
    for (let k = 0; k < frames.length; k++) if (frames[k].name === name) frames[k].nest++;
    if (noscript) return;
    const id = attrs.get("id");
    if (selfHidden || hidden) {
      // A hidden mount (<div hidden id="root">, or one inside a hidden element)
      // still marks an app shell, but its text never counts as mount text.
      if (id !== undefined && MOUNT_IDS.has(id)) hiddenMountSeen = true;
      if (selfHidden) {
        frames.push({ name, nest: 0, hidden: true, chrome: false, main: false, mount: false });
        hidden++;
      }
      return;
    }
    const frame = {
      name,
      nest: 0,
      hidden: false,
      chrome: CHROME.has(name),
      main: name === "main",
      mount: id !== undefined && MOUNT_IDS.has(id),
    };
    if (!frame.chrome && !frame.main && !frame.mount) return;
    frames.push(frame);
    if (frame.chrome) chrome++;
    if (frame.main) {
      main++;
      mainSeen = true;
    }
    if (frame.mount) {
      mount++;
      mountSeen = true;
    }
  };
  const closeElement = (name) => {
    let closed = false;
    for (let k = frames.length - 1; k >= 0; k--) {
      const frame = frames[k];
      if (frame.name !== name) continue;
      if (frame.nest > 0) frame.nest--;
      else if (!closed) {
        closed = true;
        while (frames.length > k) release(frames.pop());
      }
    }
  };

  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      addText(s.slice(i));
      break;
    }
    addText(s.slice(i, lt));
    i = lt;
    const c = s[i + 1];

    if (c === "!") {
      if (s.startsWith("<!--", i)) {
        const end = commentEnd(s, i);
        if (end === -1) throw new Fallback();
        if (!inert) stats.droppedComments++;
        if (notify) notify({ kind: "comment", dropped: !inert, inert: inert > 0 });
        drop(i, end);
        i = end;
        continue;
      }
      if (foreign && s.startsWith("<![CDATA[", i)) {
        const close = s.indexOf("]]>", i + 9);
        if (close === -1) throw new Fallback();
        addText(s.slice(i + 9, close));
        i = close + 3;
        continue;
      }
      // DOCTYPE or a bogus comment: keep verbatim.
      const close = s.indexOf(">", i + 2);
      if (close === -1) throw new Fallback();
      i = close + 1;
      continue;
    }

    if (c === "?" || (c === "/" && !isAlpha(s[i + 2] ?? ""))) {
      // Bogus comment (<?...>, </ ...>) or the ignored "</>": keep verbatim.
      if (c === "/" && s[i + 2] === undefined) {
        addText(s.slice(i));
        break;
      }
      const close = s.indexOf(">", i + 2);
      if (close === -1) throw new Fallback();
      i = close + 1;
      continue;
    }

    if (c !== "/" && !isAlpha(c ?? "")) {
      // A literal "<" in text, e.g. "< 5 seats".
      addText("<");
      i++;
      continue;
    }

    const tag = scanTag(s, i, !foreign && !inert);
    if (!tag) throw new Fallback(); // EOF inside a tag
    const { name } = tag;

    if (tag.end) {
      if (name === "noscript" && noscript) noscript--;
      if ((name === "svg" || name === "math") && foreign) foreign--;
      const wasInert = inert > 0;
      const wasHidden = hidden > 0;
      if (name === "template" && !foreign && templates.length && templates.pop()) inert--;
      else if (!foreign && !wasInert && frames.length) closeElement(name);
      if (notify) {
        tagToken(tag, wasInert, wasHidden);
      }
      i = tag.next;
      continue;
    }

    if (name === "template" && !foreign) {
      // Only shadowrootmode="open" or "closed" (ASCII case-insensitive, no
      // trimming) declares a shadow root; any other value is a plain template.
      const mode = String(tag.attrs.get("shadowrootmode") ?? "").toLowerCase();
      const isInert = inert > 0 || (mode !== "open" && mode !== "closed");
      if (!inert) addId(tag.attrs.get("id")); // React's <template id="B:0"> is itself inert
      templates.push(isInert);
      if (isInert) inert++;
      if (notify) {
        tagToken(tag, isInert, hidden > 0);
      }
      i = tag.next;
      continue;
    }

    if (name === "script") {
      const jsonLd = isJsonLd(tag.attrs);
      let close = -1;
      let next = tag.next;
      if (!(foreign && tag.selfClosing)) {
        close = foreign ? findForeignEnd(s, tag.next, "script") : findScriptEnd(s, tag.next);
        next = closeOf(close).next;
      }
      const dropped = !jsonLd && !inert;
      if (dropped) {
        drop(i, next);
        droppedScript = true;
        stats.droppedScripts++;
        if (close !== -1) {
          const body = s.slice(tag.next, close);
          if (body.includes("$R")) {
            for (const m of body.matchAll(SWAP_CALL)) {
              if (!swapIds) swapIds = new Set();
              swapIds.add(m[2]);
              if (m[4] !== undefined) swapIds.add(m[4]);
            }
          }
        }
      } else if (jsonLd && !inert) stats.keptJsonLd++;
      if (notify) {
        notify({ kind: "script", dropped, jsonLd, inert: inert > 0, attrs: attrsOf(tag), content: close === -1 ? "" : s.slice(tag.next, close) });
      }
      i = next;
      continue;
    }

    if (name === "style") {
      let close = -1;
      let next = tag.next;
      if (!(foreign && tag.selfClosing)) {
        close = foreign ? findForeignEnd(s, tag.next, "style") : findEndTag(s, tag.next, "style");
        next = closeOf(close).next;
      }
      if (!inert) stats.droppedStyles++;
      if (notify) {
        notify({ kind: "style", dropped: !inert, inert: inert > 0, attrs: attrsOf(tag), content: close === -1 ? "" : s.slice(tag.next, close) });
      }
      drop(i, next);
      i = next;
      continue;
    }

    if (name === "link") {
      const dropped = !inert && dropsLink(tag.attrs);
      if (dropped) {
        stats.droppedLinks++;
        drop(i, tag.next);
      }
      if (notify) notify({ kind: "link", dropped, inert: inert > 0, attrs: attrsOf(tag) });
      i = tag.next;
      continue;
    }

    // `hidden` (not "until-found") or a <dialog> without `open`: not rendered.
    const isHtml = !foreign && !inert && name !== "svg" && name !== "math";
    const hasHidden = isHtml && hiddenAttr(tag.attrs);
    const selfHidden = hasHidden || (isHtml && name === "dialog" && !tag.attrs.has("open"));
    if (isHtml) {
      if (tag.styles) dropStyles(tag.styles, selfHidden);
    } else if (!inert && !keepCustomProps) {
      // <svg>, <math> and everything inside them keep their styles and attributes.
      keepCustomProps = FOREIGN_VAR_ATTRS.some(attr => {
        const value = tag.attrs.get(attr);
        return value !== undefined && FOREIGN_VAR.test(value);
      });
    }

    if (name === "plaintext" && !foreign) {
      if (inert) throw new Fallback(); // the template can never close
      if (notify) tagToken(tag, inert > 0, hidden > 0 || selfHidden);
      addText(s.slice(tag.next), false, selfHidden);
      i = s.length;
      break;
    }

    if (!foreign && (RCDATA.has(name) || RAWTEXT.has(name))) {
      const close = findEndTag(s, tag.next, name);
      const endTag = closeOf(close);
      if (notify) tagToken(tag, inert > 0, hidden > 0 || selfHidden);
      // <title> is not page body; <textarea> is visible text.
      if (name === "textarea" || notify) addText(s.slice(tag.next, close), name !== "textarea", selfHidden);
      if (notify) {
        tagToken(endTag, inert > 0, hidden > 0 || selfHidden);
      }
      i = endTag.next;
      continue;
    }

    if (isHtml) {
      if (hasHidden) addId(tag.attrs.get("id")); // React's <div hidden id="S:0">
      if (!VOID.has(name)) openElement(name, tag.attrs, selfHidden);
    }
    if (notify) tagToken(tag, inert > 0, hidden > 0 || selfHidden);
    if (name === "noscript") noscript++;
    else if ((name === "svg" || name === "math") && !tag.selfClosing) foreign++;
    i = tag.next;
  }

  if (inert) throw new Fallback(); // EOF inside an inert <template>
  out.push(s.slice(copied));

  const count = countVisible(text);
  const nonChromeCount = chromeExcluded ? countVisible(nonChromeText) : count;
  stats.visibleChars = count;
  stats.nonChromeChars = nonChromeCount;

  // An unresolved streamed Suspense boundary: the real content sits in a
  // hidden element that a removed script would have swapped in.
  if (swapIds && boundaryIds) {
    for (const id of swapIds) if (boundaryIds.has(id)) throw new Fallback("streamed_suspense");
  }
  if (count < minText) throw new Fallback("html_shell"); // empty page or JavaScript shell
  // A short "enable JavaScript" page is a shell only if it actually loads a
  // script we removed; "no JavaScript is required" is not a notice.
  if (droppedScript && count < 200 && JS_NOTICE.test(text.replace(NEGATED_JS, " "))) throw new Fallback("html_shell");
  // Partial shells: chrome (header/nav/footer) around an empty <main> or app
  // mount, or around a short "enable JavaScript" notice. Only pages that load
  // a script we removed qualify, so static pages never fall back here.
  if (droppedScript) {
    // A short <main> is a shell only when nothing else carries the page: no
    // real text outside chrome, or a visible app mount that is empty too. A
    // hidden decoy mount never vetoes real non-chrome text beside <main>.
    if (
      mainSeen &&
      countVisible(mainText) < minText &&
      (nonChromeCount < minText || (mountSeen && countVisible(mountText) < minText))
    ) {
      throw new Fallback("html_shell");
    }
    // Any app mount, visible or hidden, with no real text outside chrome.
    if ((mountSeen || hiddenMountSeen) && nonChromeCount < minText && countVisible(mountText) < minText) {
      throw new Fallback("html_shell");
    }
    if (nonChromeCount < 200 && JS_NOTICE.test(nonChromeText.replace(NEGATED_JS, " "))) throw new Fallback("html_shell");
  }

  if (copied === 0) return s;
  if (keepCustomProps && customDrops) {
    if (!otherDrops) return s;
    for (let k = 0; k < customDrops.length; k += 3) out[customDrops[k]] = s.slice(customDrops[k + 1], customDrops[k + 2]);
  }
  return out.join("");
}

/**
 * Remove page weight from an approved public HTML page: scripts (except
 * JSON-LD), styles, presentation-only inline `style` attributes,
 * stylesheet/preload/modulepreload links and comments.
 * Returns `html` unchanged when it cannot be transformed safely.
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number }} [options]
 * @returns {string}
 */
export function optimizeHtml(html, options) {
  const result = transformHtml(html, options);
  return result === null ? html : result;
}
