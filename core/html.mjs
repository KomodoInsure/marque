import { DEFAULT_MAX_BYTES } from "./policy.mjs";

// A small, deterministic HTML tokenizer that follows the WHATWG tokenizer
// states that matter for this transform: data, tags with quoted attributes,
// comments, RCDATA (title, textarea), RAWTEXT (style, xmp, iframe, noembed,
// noframes), PLAINTEXT and script data including its escaped states.
// Anything it cannot close (EOF inside a tag, comment, script, style, title...)
// makes the whole transform fall back to the original input.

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

class Fallback extends Error {}

function isAlpha(c) {
  return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z");
}

/**
 * Parse a start or end tag beginning at `<` (index i). Returns null at EOF.
 * Attribute names are lowercased; the first occurrence of a name wins.
 */
export function parseTag(s, i) {
  const end = s[i + 1] === "/";
  let j = i + (end ? 2 : 1);
  const nameStart = j;
  while (j < s.length && !WS.has(s[j]) && s[j] !== "/" && s[j] !== ">") j++;
  const name = s.slice(nameStart, j).toLowerCase();
  const attrs = new Map();
  let selfClosing = false;
  for (;;) {
    while (j < s.length && (WS.has(s[j]) || s[j] === "/")) {
      selfClosing = s[j] === "/" && s[j + 1] === ">";
      j++;
    }
    if (j >= s.length) return null;
    if (s[j] === ">") return { name, end, attrs, selfClosing, next: j + 1 };
    selfClosing = false;
    const attrStart = j;
    j++; // the first character (even "=") always belongs to the name
    while (j < s.length && !WS.has(s[j]) && s[j] !== "/" && s[j] !== ">" && s[j] !== "=") j++;
    const attr = s.slice(attrStart, j).toLowerCase();
    while (j < s.length && WS.has(s[j])) j++;
    let value = "";
    if (s[j] === "=") {
      j++;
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
  }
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

/**
 * Core transform. Returns the rewritten string, or null when the input must be
 * left untouched (malformed, binary, oversized, JavaScript shell...).
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number }} [options]
 * @returns {string | null}
 */
export function transformHtml(html, options = {}) {
  if (typeof html !== "string" || html.length === 0) return null;
  const maxBytes = positiveInt(options?.maxBytes, DEFAULT_MAX_BYTES);
  const minText = positiveInt(options?.minTextLength, DEFAULT_MIN_TEXT_LENGTH);
  if (utf8Length(html, maxBytes) > maxBytes) return null;
  if (html.includes("\u0000")) return null;

  try {
    return tokenize(html, minText);
  } catch (error) {
    if (error instanceof Fallback) return null;
    throw error;
  }
}

function tokenize(s, minText) {
  const out = [];
  let text = ""; // visible character data, for the shell check
  let noscript = 0;
  let droppedScript = false;
  let foreign = 0; // depth inside <svg>/<math>
  // Open <template> elements, innermost last: true when inert. A plain
  // <template> is inert (never rendered without script), so its contents are
  // kept verbatim and never count as visible text. A Declarative Shadow DOM
  // <template shadowrootmode="open|closed"> renders without script and is handled normally.
  const templates = [];
  let inert = 0; // number of inert entries in `templates`
  let copied = 0; // s[copied, i) is pending output
  let i = 0;

  const visible = () => !noscript && !inert;
  const drop = (from, to) => {
    if (inert) return; // inert template content is preserved as written
    out.push(s.slice(copied, from));
    copied = to;
  };
  // End tag closing a raw/script element opened at `from`; throws on EOF.
  const closeOf = (close) => {
    if (close === -1) throw new Fallback();
    const endTag = parseTag(s, close);
    if (!endTag) throw new Fallback();
    return endTag.next;
  };

  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt === -1) {
      if (visible()) text += s.slice(i);
      break;
    }
    if (visible()) text += s.slice(i, lt);
    i = lt;
    const c = s[i + 1];

    if (c === "!") {
      if (s.startsWith("<!--", i)) {
        const end = commentEnd(s, i);
        if (end === -1) throw new Fallback();
        drop(i, end);
        i = end;
        continue;
      }
      if (foreign && s.startsWith("<![CDATA[", i)) {
        const close = s.indexOf("]]>", i + 9);
        if (close === -1) throw new Fallback();
        if (visible()) text += s.slice(i + 9, close);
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
        if (visible()) text += s.slice(i);
        break;
      }
      const close = s.indexOf(">", i + 2);
      if (close === -1) throw new Fallback();
      i = close + 1;
      continue;
    }

    if (c !== "/" && !isAlpha(c ?? "")) {
      // A literal "<" in text, e.g. "< 5 seats".
      if (visible()) text += "<";
      i++;
      continue;
    }

    const tag = parseTag(s, i);
    if (!tag) throw new Fallback(); // EOF inside a tag
    const { name } = tag;

    if (tag.end) {
      if (name === "noscript" && noscript) noscript--;
      if ((name === "svg" || name === "math") && foreign) foreign--;
      if (name === "template" && !foreign && templates.length && templates.pop()) inert--;
      i = tag.next;
      continue;
    }

    if (name === "template" && !foreign) {
      // Only shadowrootmode="open" or "closed" (ASCII case-insensitive, no
      // trimming) declares a shadow root; any other value is a plain template.
      const mode = String(tag.attrs.get("shadowrootmode") ?? "").toLowerCase();
      const isInert = inert > 0 || (mode !== "open" && mode !== "closed");
      templates.push(isInert);
      if (isInert) inert++;
      i = tag.next;
      continue;
    }

    if (name === "script") {
      const keep = isJsonLd(tag.attrs);
      if (foreign && tag.selfClosing) {
        if (!keep && !inert) {
          drop(i, tag.next);
          droppedScript = true;
        }
        i = tag.next;
        continue;
      }
      const next = closeOf(foreign ? findForeignEnd(s, tag.next, "script") : findScriptEnd(s, tag.next));
      if (!keep && !inert) {
        drop(i, next);
        droppedScript = true;
      }
      i = next;
      continue;
    }

    if (name === "style") {
      if (foreign && tag.selfClosing) {
        drop(i, tag.next);
        i = tag.next;
        continue;
      }
      const next = closeOf(foreign ? findForeignEnd(s, tag.next, "style") : findEndTag(s, tag.next, "style"));
      drop(i, next);
      i = next;
      continue;
    }

    if (name === "link") {
      if (dropsLink(tag.attrs)) drop(i, tag.next);
      i = tag.next;
      continue;
    }

    if (name === "plaintext" && !foreign) {
      if (inert) throw new Fallback(); // the template can never close
      if (!noscript) text += s.slice(tag.next);
      i = s.length;
      break;
    }

    if (!foreign && (RCDATA.has(name) || RAWTEXT.has(name))) {
      const close = findEndTag(s, tag.next, name);
      const next = closeOf(close);
      // <title> is not page body; <textarea> is visible text.
      if (name === "textarea" && visible()) text += s.slice(tag.next, close);
      i = next;
      continue;
    }

    if (name === "noscript") noscript++;
    else if ((name === "svg" || name === "math") && !tag.selfClosing) foreign++;
    i = tag.next;
  }

  if (inert) throw new Fallback(); // EOF inside an inert <template>
  out.push(s.slice(copied));

  const count = countVisible(text);
  if (count < minText) throw new Fallback(); // empty page or JavaScript shell
  // A short "enable JavaScript" page is a shell only if it actually loads a
  // script we removed; "no JavaScript is required" is not a notice.
  if (droppedScript && count < 200 && JS_NOTICE.test(text.replace(NEGATED_JS, " "))) throw new Fallback();

  return out.join("");
}

/**
 * Remove page weight from an approved public HTML page: scripts (except
 * JSON-LD), styles, stylesheet/preload/modulepreload links and comments.
 * Returns `html` unchanged when it cannot be transformed safely.
 * @param {string} html
 * @param {{ maxBytes?: number, minTextLength?: number }} [options]
 * @returns {string}
 */
export function optimizeHtml(html, options) {
  const result = transformHtml(html, options);
  return result === null ? html : result;
}
