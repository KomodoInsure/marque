import { DEFAULT_MAX_BYTES } from "./policy.mjs";
import { findResponsivePruneRanges } from "./responsive.mjs";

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

const SVG_HTML = new Set(["foreignobject", "desc", "title"]); // their content is HTML
const MATH_TEXT = new Set(["mi", "mo", "mn", "ms", "mtext"]); // likewise
// Names that mean something in <svg> or <math> only, and nothing at all in HTML.
const FOREIGN_ONLY = new Set(
  ("animate animatemotion animatetransform circle clippath defs desc ellipse filter foreignobject g line lineargradient marker mask metadata mpath path pattern " +
    "polygon polyline radialgradient rect set stop switch symbol text textpath tspan use view " +
    "feblend fecolormatrix fecomponenttransfer fecomposite feconvolvematrix fediffuselighting fedisplacementmap fedistantlight fedropshadow feflood " +
    "fefunca fefuncb fefuncg fefuncr fegaussianblur feimage femerge femergenode femorphology feoffset fepointlight fespecularlighting fespotlight fetile " +
    "feturbulence " +
    "annotation annotation-xml maction menclose merror mfenced mfrac mi mmultiscripts mn mo mover mpadded mphantom mprescripts mroot mrow ms mspace msqrt " +
    "mstyle msub msubsup msup mtable mtd mtext mtr munder munderover none semantics").split(" "),
);
const MAX_NESTED = 256; // open elements inside <svg>/<math>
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

const REFERENCE_CHAR = /[#a-zA-Z0-9;]/; // after "&"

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
 * CDATA section, a comment or an attribute of a nested tag does not close the
 * element. Unclosed CDATA or comments, and any other markup in it, return -1
 * (fall back) rather than guess.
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
    else if (MARKUP_START.test(s[lt + 1] ?? "")) return -1;
    else i = lt + 1;
  }
}
const MARKUP_START = /[a-zA-Z/!?]/; // after "<"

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

const REFERENCE = /&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);?/iy;

/**
 * How many letters, digits and currency signs a string has, without an array of
 * them all. With `skipReferences`, character references count as nothing.
 */
export function countVisible(text, skipReferences = true) {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const c = text.charCodeAt(i);
    if (c < 128) {
      if (c === 38 /* & */ && skipReferences) {
        REFERENCE.lastIndex = i;
        if (REFERENCE.test(text)) {
          i = REFERENCE.lastIndex;
          continue;
        }
      }
      if ((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || c === 36 /* $ */) count++;
      i++;
      continue;
    }
    const start = i;
    while (i < text.length && text.charCodeAt(i) >= 128) i++;
    for (let from = start; from < i; ) {
      let to = Math.min(i, from + 4096);
      if (to < i && (text.charCodeAt(to - 1) & 0xfc00) === 0xd800) to++; // keep surrogate pairs whole
      count += text.slice(from, to).match(/[\p{L}\p{N}\p{Sc}]/gu)?.length ?? 0;
      from = to;
    }
  }
  return count;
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
 * `options.onSpan` is internal. When a function, it gets the place of every tag:
 *   { kind, name, end, selfClosing, attrs, inert, hidden, start, next }
 * html.slice(start, next) is the tag, or the whole element for the kinds "script"
 * and "style". `kind` is otherwise "tag" or "link".
 *
 * Stats are complete for "optimized", "no_change", "html_shell" and
 * "streamed_suspense"; for "malformed_html" the drop counters cover the input
 * read before the error and the character counts are 0.
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number, pruneResponsiveHidden?: boolean, onToken?: (token: object) => void, onSpan?: (span: object) => void, onResponsivePrune?: (ranges: { start: number, end: number }[]) => void }} [options]
 */
export function inspectHtml(html, options = {}) {
  const stats = emptyStats();
  const result = (out, reason, st = stats) => ({ html: out, changed: reason === "optimized", reason, stats: st });
  if (typeof html !== "string" || html.length === 0) return result(null, "empty_body");
  const maxBytes = positiveInt(options?.maxBytes, DEFAULT_MAX_BYTES);
  const minText = positiveInt(options?.minTextLength, DEFAULT_MIN_TEXT_LENGTH);
  if (utf8Length(html, maxBytes) > maxBytes) return result(null, "too_large");
  if (html.includes("\u0000")) return result(null, "nul_byte");
  const emit = typeof options?.onToken === "function" ? options.onToken : null;
  const emitSpan = typeof options?.onSpan === "function" ? options.onSpan : null;
  const emitPrune = typeof options?.onResponsivePrune === "function" ? options.onResponsivePrune : null;
  const prune = options?.pruneResponsiveHidden !== false && /@media/i.test(html);

  try {
    if (!prune) {
      const out = tokenize(html, minText, stats, emit, emitSpan, null, null);
      return out === html ? result(html, "no_change") : result(out, "optimized");
    }
    const collected = { styles: [], spans: [] };
    const out = tokenize(html, minText, stats, emit, emitSpan, collected, null);
    const { ranges, limitExceeded } = findResponsivePruneRanges(html, collected.styles, collected.spans);
    const notifyPrune = (list, meta) => {
      if (!emitPrune) return;
      try {
        emitPrune(list, meta);
      } catch {
        // Observer errors never disturb parsing.
      }
    };
    if (ranges.length === 0) {
      notifyPrune([], { limitExceeded, aborted: false });
      return out === html ? result(html, "no_change") : result(out, "optimized");
    }
    const prunedStats = emptyStats();
    try {
      const prunedOut = tokenize(html, minText, prunedStats, null, null, null, ranges);
      notifyPrune(ranges, { limitExceeded: false, aborted: false });
      return prunedOut === html ? result(html, "no_change", prunedStats) : result(prunedOut, "optimized", prunedStats);
    } catch (error) {
      // Fail closed: if pruning would empty the page below minTextLength or trip a
      // boundary guard, keep the safe unpruned output from pass 1.
      if (error instanceof Fallback) {
        notifyPrune([], { limitExceeded: false, aborted: true });
        return out === html ? result(html, "no_change") : result(out, "optimized");
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof Fallback) return result(null, error.reason);
    throw error;
  }
}

/**
 * Core transform. Returns the rewritten string, or null when the input must be
 * left untouched (malformed, binary, oversized, JavaScript shell...).
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number, pruneResponsiveHidden?: boolean }} [options]
 * @returns {string | null}
 */
export function transformHtml(html, options = {}) {
  return inspectHtml(html, {
    maxBytes: options?.maxBytes,
    minTextLength: options?.minTextLength,
    pruneResponsiveHidden: options?.pruneResponsiveHidden,
  }).html;
}

function tokenize(s, minText, stats, emit, emitSpan, collected, pruneRanges) {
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
  // Open elements from the outermost open <svg> or <math> on, innermost last:
  // { name, ns, html }. `ns` is "svg", "math" or "html", and `html` says that a
  // browser reads the content by the rules for HTML, as in <foreignObject>.
  const nested = [];
  const nestedNames = new Map(); // name -> how many of them are in it
  const htmlNames = new Set(); // names in FOREIGN_ONLY that the page used for an HTML element
  let unsure = false; // broken nesting around <svg>/<math>: parsers may disagree from here on
  // In <select>, where parsers disagree on which tags count: 1 + how much of `nested` is around it. Else 0.
  let select = 0;
  let rawNoscriptEnd = -1; // where a browser that runs scripts ends the open <noscript>
  let hasNoscriptEnd = true; // false once none is left on the page
  let dangling = ""; // "<" or "&" when the last kept text could join what follows a removed node
  // Open <template> elements, innermost last: { inert, select, depth }, the last two
  // being `select` and the length of `nested` where it starts. A plain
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
  // name -> { opens, frames }: the open frames of that name, and the start tags of
  // that name since the first of them. A frame's `nest` is `opens` minus its own,
  // so that no tag has to visit every frame.
  const framesByName = new Map();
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
  let pruneIdx = 0;
  let i = 0;

  const observer = callback =>
    callback &&
    (token => {
      try {
        callback(token);
      } catch {
        // Observer errors never disturb parsing.
      }
    });
  const notify = observer(emit);
  const notifySpan = observer(emitSpan);
  // Observer helpers exist only with an observer; call sites check for them.
  const attrsOf = notify || notifySpan || collected ? tag => Object.fromEntries(tag.attrs) : null;
  const span = notifySpan || collected
    ? (kind, tag, isInert, isHidden, start, next) => {
        const entry = { kind, name: tag.name, end: tag.end, selfClosing: tag.selfClosing, attrs: attrsOf(tag), inert: isInert, hidden: isHidden, start, next };
        if (collected) collected.spans.push(entry);
        if (notifySpan) notifySpan(entry);
      }
    : null;
  const tagToken = attrsOf
    ? (tag, isInert, isHidden, start) => {
        if (notify) notify({ kind: "tag", name: tag.name, end: tag.end, selfClosing: tag.selfClosing, attrs: attrsOf(tag), inert: isInert, hidden: isHidden });
        if (span) span("tag", tag, isInert, isHidden, start, tag.next);
      }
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
  /**
   * Remove a whole element, tag or comment. The text around it must not become
   * markup: "<" + comment + "img src=x>" is plain text only until they touch.
   */
  const dropNode = (from, to) => {
    if (inert) return;
    if (from > copied) {
      let k = from;
      while (k > copied && s[k - 1] !== ";" && REFERENCE_CHAR.test(s[k - 1])) k--;
      dangling = k > copied && (s[k - 1] === "&" || (s[k - 1] === "<" && k === from)) ? s[k - 1] : "";
    }
    if (dangling !== "" && (dangling === "<" ? MARKUP_START : REFERENCE_CHAR).test(s[to] ?? "")) throw new Fallback();
    drop(from, to);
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
  const pushFrame = (frame) => {
    let same = framesByName.get(frame.name);
    if (!same) framesByName.set(frame.name, (same = { opens: 0, frames: [] }));
    frame.opens = same.opens;
    same.frames.push(frame);
    frames.push(frame);
  };
  const release = (frame) => {
    const same = framesByName.get(frame.name);
    same.frames.pop();
    if (same.frames.length === 0) framesByName.delete(frame.name);
    if (frame.hidden) hidden--;
    if (frame.chrome) chrome--;
    if (frame.main) main--;
    if (frame.mount) mount--;
  };
  const openElement = (name, attrs, selfHidden) => {
    const same = framesByName.get(name);
    if (same) same.opens++;
    if (noscript) return;
    const id = attrs.get("id");
    if (selfHidden || hidden) {
      // A hidden mount (<div hidden id="root">, or one inside a hidden element)
      // still marks an app shell, but its text never counts as mount text.
      if (id !== undefined && MOUNT_IDS.has(id)) hiddenMountSeen = true;
      if (selfHidden) {
        pushFrame({ name, opens: 0, hidden: true, chrome: false, main: false, mount: false });
        hidden++;
      }
      return;
    }
    const frame = {
      name,
      opens: 0,
      hidden: false,
      chrome: CHROME.has(name),
      main: name === "main",
      mount: id !== undefined && MOUNT_IDS.has(id),
    };
    if (!frame.chrome && !frame.main && !frame.mount) return;
    pushFrame(frame);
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
    const same = framesByName.get(name);
    if (!same) return;
    const frame = same.frames[same.frames.length - 1];
    if (same.opens === frame.opens) {
      let last;
      do release((last = frames.pop()));
      while (last !== frame);
    }
    same.opens--;
  };

  // Where a browser is in <svg> or <math>, which decides how it reads <style>,
  // <title>, CDATA and the like.
  const inForeign = () => nested.length > 0 && !nested[nested.length - 1].html;
  const popNested = () => {
    const { name } = nested.pop();
    nestedNames.set(name, nestedNames.get(name) - 1);
  };
  const breakOut = () => {
    unsure = true; // simpler parsers stay inside
    while (inForeign()) popNested();
  };
  const openNested = ({ name, attrs, selfClosing }) => {
    const parent = nested[nested.length - 1];
    const isRoot = name === "svg" || name === "math";
    if ((!parent || parent.html) && FOREIGN_ONLY.has(name)) htmlNames.add(name);
    if (!parent && !isRoot) return;
    const byHtml = !parent || (parent.html && !(parent.ns === "math" && MATH_TEXT.has(parent.name) && (name === "mglyph" || name === "malignmark")));
    let ns = byHtml ? (isRoot ? name : "html") : parent.ns;
    if (!byHtml && name === "svg" && parent.name === "annotation-xml") ns = "svg";
    if (ns === "html" ? VOID.has(name) : selfClosing) return;
    let html = ns === "html" || (ns === "svg" ? SVG_HTML.has(name) : MATH_TEXT.has(name));
    if (ns === "math" && name === "annotation-xml") {
      html = /^(?:text\/html|application\/xhtml\+xml)$/i.test(decodeAttribute(attrs.get("encoding") ?? ""));
    }
    if (nested.push({ name, ns, html }) > MAX_NESTED) throw new Fallback();
    nestedNames.set(name, (nestedNames.get(name) ?? 0) + 1);
  };
  const closeNested = name => {
    if (nested.length === 0) return;
    if (!nestedNames.get(name)) {
      if (FOREIGN_ONLY.has(name) && !htmlNames.has(name)) return; // closes nothing, as in "<path/></path>"
      unsure = true;
      if (name === "p" || name === "br") breakOut(); // as their start tags do
      return;
    }
    // An end tag does not reach out of a <template>.
    const from = templates.length > 0 ? templates[templates.length - 1].depth : 0;
    if (from > 0 && !nested.slice(from).some(element => element.name === name)) throw new Fallback();
    // Nor further than the elements of its own kind.
    const isHtml = nested[nested.length - 1].ns === "html";
    for (let isFound = false; !isFound; popNested()) {
      const last = nested[nested.length - 1];
      if ((last.ns === "html") !== isHtml) unsure = true;
      isFound = last.name === name;
    }
  };
  /** Whether `</template>` ends the innermost <template> in HTML, and not one in <svg> or <math>. */
  const endsTemplate = () => {
    if (templates.length === 0) return false;
    let isOther = unsure;
    for (let k = nested.length - 1; k >= templates[templates.length - 1].depth; k--) {
      if (nested[k].name === "template") return false;
      if (nested[k].ns !== "html") isOther = true; // an unclosed <svg> or <math> in it
    }
    if (isOther) throw new Fallback();
    return true;
  };
  // End of a <script> or <style>, by the rules for where it is. When that is in
  // doubt, both sets of rules must agree.
  const findClose = (name, from, foreign) => {
    const isInDoubt = unsure || (select && (foreign || name !== "script")); // a <script> in <select> always counts
    const byForeign = foreign || isInDoubt ? findForeignEnd(s, from, name) : -1;
    if (foreign && !isInDoubt) return byForeign;
    const byHtml = name === "script" ? findScriptEnd(s, from) : findEndTag(s, from, name);
    if (isInDoubt && byForeign !== byHtml) throw new Fallback();
    return byHtml;
  };

  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      addText(s.slice(i));
      break;
    }
    addText(s.slice(i, lt));
    i = lt;
    if (rawNoscriptEnd !== -1 && i >= rawNoscriptEnd) {
      // Something in <noscript> reaches past its end tag, which ends it wherever scripts run.
      if (i > rawNoscriptEnd) throw new Fallback();
      rawNoscriptEnd = -1;
    }
    if (pruneRanges !== null) {
      while (pruneIdx < pruneRanges.length && pruneRanges[pruneIdx].start < i) pruneIdx++;
      if (pruneIdx < pruneRanges.length && i === pruneRanges[pruneIdx].start) {
        const end = pruneRanges[pruneIdx++].end;
        dropNode(i, end);
        stats.droppedResponsiveHidden = (stats.droppedResponsiveHidden ?? 0) + 1;
        i = end;
        continue;
      }
    }
    const c = s[i + 1];

    if (c === "!") {
      if (s.startsWith("<!--", i)) {
        const end = commentEnd(s, i);
        if (end === -1) throw new Fallback();
        if (!inert) stats.droppedComments++;
        if (notify) notify({ kind: "comment", dropped: !inert, inert: inert > 0 });
        dropNode(i, end);
        i = end;
        continue;
      }
      const isCdata = nested.length > 0 && nested[nested.length - 1].ns !== "html"; // else a bogus comment
      if ((isCdata || unsure || select) && s.startsWith("<![CDATA[", i)) {
        const close = s.indexOf("]]>", i + 9);
        if (close === -1) throw new Fallback();
        if ((unsure || select) && s.indexOf(">", i) !== close + 2) throw new Fallback();
        if (isCdata) addText(s.slice(i + 9, close));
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

    const tag = scanTag(s, i, !inert);
    if (!tag) throw new Fallback(); // EOF inside a tag
    const { name } = tag;
    if (!tag.end && inForeign()) {
      const isFont = name === "font" && (tag.attrs.has("color") || tag.attrs.has("face") || tag.attrs.has("size"));
      if (isFont || name === "meta" || FOREIGN_BREAKOUT.has(name)) breakOut();
    }
    const foreign = nested.length > 0; // inside <svg>/<math>
    const isForeign = inForeign(); // and read by the rules for foreign content

    if (tag.end) {
      if (name === "noscript" && noscript) noscript--;
      const wasInert = inert > 0;
      const wasHidden = hidden > 0;
      if (name === "template" && endsTemplate()) {
        const template = templates.pop();
        if (template.inert) inert--;
        select = template.select;
        while (nested.length > template.depth) popNested();
      } else {
        if (!foreign && !wasInert && frames.length) closeElement(name);
        closeNested(name);
        // Neither the end of another <select> inside <svg> nor one in a <template> closes a <select> around that.
        if (name === "select" && nested.length < select) select = templates.length > 0 ? templates[templates.length - 1].select : 0;
      }
      if (tagToken) tagToken(tag, wasInert, wasHidden, i);
      i = tag.next;
      continue;
    }

    // Browsers skip <style> and the like in a <frameset>, and read their content as markup.
    if (name === "frameset" && !inert) throw new Fallback();

    if (name === "template" && !isForeign) {
      // Only shadowrootmode="open" or "closed" (ASCII case-insensitive, no
      // trimming) declares a shadow root; any other value is a plain template.
      const mode = String(tag.attrs.get("shadowrootmode") ?? "").toLowerCase();
      const isInert = inert > 0 || (mode !== "open" && mode !== "closed");
      if (!inert) addId(tag.attrs.get("id")); // React's <template id="B:0"> is itself inert
      templates.push({ inert: isInert, select, depth: nested.length });
      if (isInert) inert++;
      if (tagToken) tagToken(tag, isInert, hidden > 0, i);
      i = tag.next;
      continue;
    }

    if ((name === "script" || name === "style") && tag.selfClosing && (unsure || (select && isForeign))) throw new Fallback();
    if (name === "script") {
      const jsonLd = isJsonLd(tag.attrs);
      let close = -1;
      let next = tag.next;
      if (!(isForeign && tag.selfClosing)) {
        close = findClose(name, tag.next, isForeign);
        next = closeOf(close).next;
      }
      const dropped = !jsonLd && !inert;
      if (dropped) {
        dropNode(i, next);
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
      if (span) span("script", tag, inert > 0, hidden > 0, i, next);
      i = next;
      continue;
    }

    if (name === "style") {
      let close = -1;
      let next = tag.next;
      if (!(isForeign && tag.selfClosing)) {
        close = findClose(name, tag.next, isForeign);
        next = closeOf(close).next;
      }
      if (!inert) {
        stats.droppedStyles++;
        if (collected) collected.styles.push({ content: close === -1 ? "" : s.slice(tag.next, close), attrs: attrsOf(tag), shadow: templates.length > 0 });
      }
      if (notify) {
        notify({ kind: "style", dropped: !inert, inert: inert > 0, attrs: attrsOf(tag), content: close === -1 ? "" : s.slice(tag.next, close) });
      }
      if (span) span("style", tag, inert > 0, hidden > 0, i, next);
      dropNode(i, next);
      i = next;
      continue;
    }

    if (name === "link") {
      const dropped = !inert && dropsLink(tag.attrs);
      if (dropped) {
        stats.droppedLinks++;
        dropNode(i, tag.next);
      }
      openNested(tag);
      if (notify) notify({ kind: "link", dropped, inert: inert > 0, attrs: attrsOf(tag) });
      if (span) span("link", tag, inert > 0, hidden > 0, i, tag.next);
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

    const isRaw = RCDATA.has(name) || RAWTEXT.has(name);
    if ((unsure || select) && (isRaw || name === "plaintext")) {
      // Raw text or ordinary content: the same only without any markup in it.
      const close = findEndTag(s, tag.next, name);
      if (close === -1 || s.slice(tag.next, close).includes("<")) throw new Fallback();
    }
    if (name === "plaintext" && !isForeign) {
      if (inert) throw new Fallback(); // the template can never close
      if (tagToken) tagToken(tag, inert > 0, hidden > 0 || selfHidden, i);
      addText(s.slice(tag.next), false, selfHidden);
      i = s.length;
      break;
    }

    if (!isForeign && isRaw) {
      const close = findEndTag(s, tag.next, name);
      const endTag = closeOf(close);
      if (tagToken) tagToken(tag, inert > 0, hidden > 0 || selfHidden, i);
      // <title> is not page body; <textarea> is visible text.
      if (name === "textarea" || notify) addText(s.slice(tag.next, close), name !== "textarea", selfHidden);
      if (tagToken) tagToken(endTag, inert > 0, hidden > 0 || selfHidden, close);
      i = endTag.next;
      continue;
    }

    if (isHtml) {
      if (hasHidden) addId(tag.attrs.get("id")); // React's <div hidden id="S:0">
      if (!VOID.has(name)) openElement(name, tag.attrs, selfHidden);
    }
    if (tagToken) tagToken(tag, inert > 0, hidden > 0 || selfHidden, i);
    if (name === "select" && !isForeign) select ||= nested.length + 1;
    openNested(tag);
    if (name === "noscript") {
      noscript++;
      if (rawNoscriptEnd === -1 && hasNoscriptEnd && (!isForeign || unsure || select)) {
        rawNoscriptEnd = findEndTag(s, tag.next, name);
        hasNoscriptEnd = rawNoscriptEnd !== -1;
      }
    }
    i = tag.next;
  }

  if (inert || rawNoscriptEnd !== -1) throw new Fallback(); // EOF inside an inert <template>, or past a </noscript> in raw text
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
 * Returns `html` unchanged when it cannot be transformed safely. optimize.mjs has
 * the public version, which can also add declared actions.
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number }} [options]
 * @returns {string}
 */
export function optimizeHtml(html, options) {
  const result = transformHtml(html, options);
  return result === null ? html : result;
}

// ---------------------------------------------------------------------------
// Charset declarations

const UTF8_META = new Set(["utf-8", "utf8", "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8", "x-unicode20utf8"]);
const ASCII_META = new Set(["us-ascii", "ascii"]);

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
export function declaredMetaCharset(html) {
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

// ---------------------------------------------------------------------------
// Character references, for the modules that read the token stream

const NAMED = new Map();
const nameRun = (first, names) =>
  names.split(" ").forEach((name, k) => {
    if (name !== "-") NAMED.set(name, String.fromCharCode(first + k));
  });
nameRun(
  0xa0,
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para " +
    "middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave " +
    "Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute " +
    "Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave " +
    "iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml",
);
nameRun(
  0x391,
  "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho - Sigma Tau Upsilon Phi Chi Psi Omega",
);
nameRun(
  0x3b1,
  "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigmaf sigma tau upsilon phi chi psi omega",
);
for (const entry of (
  "amp:26 AMP:26 lt:3c LT:3c gt:3e GT:3e quot:22 QUOT:22 apos:27 COPY:a9 REG:ae trade:2122 TRADE:2122 Tab:9 NewLine:a excl:21 " +
  "num:23 dollar:24 percnt:25 lpar:28 rpar:29 ast:2a plus:2b comma:2c period:2e sol:2f colon:3a semi:3b equals:3d quest:3f " +
  "commat:40 lsqb:5b lbrack:5b bsol:5c rsqb:5d rbrack:5d Hat:5e lowbar:5f grave:60 lcub:7b lbrace:7b verbar:7c vert:7c " +
  "rcub:7d rbrace:7d half:bd OElig:152 oelig:153 Scaron:160 scaron:161 Yuml:178 fnof:192 circ:2c6 tilde:2dc thetasym:3d1 " +
  "upsih:3d2 piv:3d6 ensp:2002 emsp:2003 numsp:2007 puncsp:2008 thinsp:2009 hairsp:200a zwnj:200c zwj:200d lrm:200e rlm:200f " +
  "hyphen:2010 dash:2010 ndash:2013 mdash:2014 horbar:2015 lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e " +
  "dagger:2020 Dagger:2021 bull:2022 hellip:2026 permil:2030 prime:2032 Prime:2033 lsaquo:2039 rsaquo:203a oline:203e " +
  "frasl:2044 euro:20ac incare:2105 image:2111 numero:2116 copysr:2117 weierp:2118 real:211c ohm:3a9 alefsym:2135 larr:2190 " +
  "uarr:2191 rarr:2192 darr:2193 harr:2194 varr:2195 crarr:21b5 lArr:21d0 uArr:21d1 rArr:21d2 dArr:21d3 hArr:21d4 forall:2200 " +
  "part:2202 exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 " +
  "radic:221a prop:221d infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c cong:2245 " +
  "asymp:2248 approx:2248 ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 sup:2283 nsub:2284 sube:2286 supe:2287 oplus:2295 " +
  "otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:27e8 rang:27e9 loz:25ca starf:2605 " +
  "star:2606 phone:260e spades:2660 clubs:2663 hearts:2665 diams:2666 check:2713 checkmark:2713 cross:2717"
).split(" ")) {
  const [name, hex] = entry.split(":");
  NAMED.set(name, String.fromCharCode(parseInt(hex, 16)));
}
// Numeric references 0x80-0x9f mean windows-1252, e.g. "&#151;" is an em dash.
const WINDOWS_1252 =
  "\u20ac\u0081\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u008d\u017d\u008f" +
  "\u0090\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u009d\u017e\u0178";

function codePoint(cp) {
  if (cp >= 0x80 && cp <= 0x9f) return WINDOWS_1252[cp - 0x80];
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
  return String.fromCodePoint(cp);
}

/**
 * Decode character references exactly once. The closing ";" is required, so
 * "&sectionNum=" and "&part=" in legal URLs, and "D&O", stay as written.
 */
export function decodeEntities(s) {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]{1,31}));/g, (match, dec, hex, name) => {
    if (name !== undefined) return NAMED.get(name) ?? match;
    return codePoint(dec !== undefined ? parseInt(dec, 10) : parseInt(hex, 16));
  });
}

// The names HTML also decodes without a closing ";": Latin-1 and a few more.
const LEGACY = new Set([...NAMED].filter(([name, c]) => name !== "half" && c >= "\u00a0" && c <= "\u00ff").map(([name]) => name));
for (const name of ["amp", "AMP", "lt", "LT", "gt", "GT", "quot", "QUOT"]) LEGACY.add(name);
const LONGEST_LEGACY = 6;

/**
 * Decode character references as a browser does, also those without a ";". For
 * what a page submits, where a missed reference would change a name or an address.
 * A name this module does not know stays as written, see hasUnknownReference().
 */
function decodeExact(s, inAttribute) {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#([0-9]+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*))(;?)/g, (match, dec, hex, name, semicolon, at) => {
    if (name === undefined) return codePoint(dec !== undefined ? parseInt(dec, 10) : parseInt(hex, 16));
    if (semicolon && NAMED.has(name)) return NAMED.get(name);
    let length = Math.min(name.length, LONGEST_LEGACY);
    while (length > 1 && !LEGACY.has(name.slice(0, length))) length--;
    if (length < 2) return match;
    // In an attribute, "&copy=1" and "&copyright" are parts of a query string.
    if (inAttribute && (length < name.length || (!semicolon && s[at + match.length] === "="))) return match;
    return NAMED.get(name.slice(0, length)) + name.slice(length) + semicolon;
  });
}
export const decodeAttribute = s => decodeExact(s, true);
export const decodeText = s => decodeExact(s, false);

/** Whether raw text has a "&name;" that a browser may decode and this module does not. */
export function hasUnknownReference(s) {
  if (!s.includes("&")) return false;
  for (const [, name] of s.matchAll(/&([a-zA-Z][a-zA-Z0-9]*);/g)) if (!NAMED.has(name)) return true;
  return false;
}

// C0 and C1 controls (except tab, LF, FF and CR), DEL and the bidi embedding,
// override and isolate characters, which can make text read as something else.
const UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
export const stripUnsafe = s => s.replace(UNSAFE_CHARS, "");
/** Decoded text without those characters. */
export const cleanText = s => stripUnsafe(decodeEntities(s));

// ---------------------------------------------------------------------------
// Element categories and nesting, for the modules that read the token stream

export const VOID_ELEMENTS = words("area base br col embed hr img input keygen link meta param source track wbr");
export const HEADINGS = words("h1 h2 h3 h4 h5 h6");

// Never page prose: raw text, foreign content, embedded media and form widgets.
export const SKIPPED = words(
  "script style noscript svg math iframe noembed noframes xmp object embed canvas audio video source track map area param " +
    "input textarea select option optgroup datalist button",
);
// Elements whose <meta>, <link> and <base> say nothing about the page. Hidden elements are not among them, nor is
// fallback content: a browser obeys a <base> in <canvas>, <object>, <audio>, <video> or <map>.
export const NO_METADATA = words("template noscript svg math");

export const BLOCK = words(
  "address article aside blockquote caption center dd details dialog dir div dl dt fieldset figcaption figure footer form " +
    "h1 h2 h3 h4 h5 h6 header hgroup hr legend li listing main menu nav ol p plaintext pre search section summary table " +
    "tbody td tfoot th thead tr ul",
);

// WHATWG tree construction: the "special" category, the formatting elements,
// scope boundaries and the start tags that close an open <p>.
const SPECIAL = words(
  "address applet article aside blockquote button caption center dd details dir div dl dt fieldset figcaption figure footer " +
    "form frameset h1 h2 h3 h4 h5 h6 header hgroup iframe li listing main marquee menu nav noembed noframes noscript object " +
    "ol p plaintext pre search section select summary table tbody td template textarea tfoot th thead title tr ul xmp",
);
const FORMATTING = words("a b big code em font i nobr s small strike strong tt u");
export const SCOPE = words("applet caption marquee object table td template th");
const LIST_SCOPE = new Set([...SCOPE, "ol", "ul"]);
const BUTTON_SCOPE = new Set([...SCOPE, "button"]);
const TABLE_SCOPE = words("table template");
const TABLE_PARTS = words("caption tbody td tfoot th thead tr");
const P_ONLY = words("p");
const TEMPLATE_ONLY = words("template");
const NOTHING = new Set();
const P_CLOSERS = words(
  "address article aside blockquote center dd details dialog dir div dl dt fieldset figcaption figure footer form h1 h2 h3 " +
    "h4 h5 h6 header hgroup hr li listing main menu nav ol p plaintext pre search section summary table ul xmp",
);

// Implied end tags in tables and selects: start tag -> [elements it closes, elements that stop the search].
const ROW_GROUP_RULE = [words("caption colgroup tbody thead tfoot tr td th"), TABLE_SCOPE];
const CELL_RULE = [words("td th"), words("tr table template")];
const IMPLIED = new Map([
  ["tbody", ROW_GROUP_RULE],
  ["thead", ROW_GROUP_RULE],
  ["tfoot", ROW_GROUP_RULE],
  ["tr", [words("caption tr td th"), words("table tbody thead tfoot template")]],
  ["td", CELL_RULE],
  ["th", CELL_RULE],
  ["option", [words("option"), words("select datalist optgroup template")]],
  ["optgroup", [words("optgroup option"), words("select template")]],
]);

// HTML start tags that end an unclosed <svg> or <math>, and the foreign
// elements inside which they do not. <meta> is left out, so that one in an
// image is not taken for the page's own.
const FOREIGN_BREAKOUT = words(
  "b big blockquote body br center code dd div dl dt em embed h1 h2 h3 h4 h5 h6 head hr i img li listing menu nobr ol p " +
    "pre ruby s small span strong strike sub sup table tt u ul var",
);
export const FOREIGN_HTML = words("foreignobject desc title annotation-xml mi mo mn ms mtext");

/**
 * The stack of open elements while reading a token stream. This is a small part
 * of WHATWG tree construction: enough for hidden subtrees, forms, lists and
 * tables to end where a browser ends them. Entries need `name` and `foreign`
 * (<svg>, <math> or inside one); `root` is never closed.
 */
export class OpenElements {
  constructor(root) {
    this.stack = [root];
  }

  get top() {
    return this.stack[this.stack.length - 1];
  }

  /** Index of the innermost open element in `names`, or -1 when one in `stops` comes first. */
  findOpen(names, stops) {
    const { stack } = this;
    for (let k = stack.length - 1; k > 0; k--) {
      if (names.has(stack[k].name)) return k;
      if (stops.has(stack[k].name)) return -1;
    }
    return -1;
  }

  closeFrom(k) {
    if (k > 0) this.stack.length = k;
  }

  /** Close what a start tag `name` ends implicitly. */
  beforeStart(name) {
    const { stack } = this;
    if (this.top.foreign && FOREIGN_BREAKOUT.has(name)) {
      let k = stack.length - 1;
      while (stack[k].foreign && !FOREIGN_HTML.has(stack[k].name)) k--;
      if (!stack[k].foreign) this.closeFrom(k + 1);
    }
    if (this.top.foreign) return;

    if (P_CLOSERS.has(name)) this.closeFrom(this.findOpen(P_ONLY, BUTTON_SCOPE));
    if (HEADINGS.has(name) && HEADINGS.has(this.top.name)) stack.pop();
    if (name === "li" || name === "dt" || name === "dd") {
      for (let k = stack.length - 1; k > 0; k--) {
        const open = stack[k].name;
        if (name === "li" ? open === "li" : open === "dt" || open === "dd") return this.closeFrom(k);
        if (SPECIAL.has(open) && open !== "address" && open !== "div" && open !== "p") return;
      }
      return;
    }
    const rule = IMPLIED.get(name);
    if (!rule) return;
    let from = -1;
    for (let k = stack.length - 1; k > 0 && !rule[1].has(stack[k].name); k--) if (rule[0].has(stack[k].name)) from = k;
    this.closeFrom(from);
  }

  /** Close what the end tag `name` closes. */
  end(name) {
    if (name === "template") return this.closeFrom(this.findOpen(new Set([name]), NOTHING));
    if (HEADINGS.has(name)) return this.closeFrom(this.findOpen(HEADINGS, SCOPE));
    if (TABLE_PARTS.has(name)) return this.closeFrom(this.findOpen(new Set([name]), TABLE_SCOPE));
    if (name === "table") return this.closeFrom(this.findOpen(new Set([name]), TEMPLATE_ONLY));
    if (name === "p") return this.closeFrom(this.findOpen(P_ONLY, BUTTON_SCOPE));
    if (name === "li") return this.closeFrom(this.findOpen(new Set([name]), LIST_SCOPE));
    if (FORMATTING.has(name)) {
      let blockBetween = false;
      const { stack } = this;
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          // Like the adoption agency: blocks opened inside stay open, so a stray
          // </b> never ends a hidden <div> early.
          if (blockBetween) stack.splice(k, 1);
          else this.closeFrom(k);
          return;
        }
        if (SCOPE.has(stack[k].name)) return;
        if (SPECIAL.has(stack[k].name)) blockBetween = true;
      }
      return;
    }
    const scoped = SPECIAL.has(name) || BLOCK.has(name) || SKIPPED.has(name) || name === "label";
    this.closeFrom(this.findOpen(new Set([name]), scoped ? SCOPE : SPECIAL));
  }
}
