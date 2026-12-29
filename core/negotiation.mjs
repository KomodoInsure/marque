// This module imports nothing, not even its siblings, so a small runtime can
// load it without pulling in any HTML or Markdown code.

// Longest Accept value that is parsed. Every accepted character is one octet
// on the wire (see NOT_FIELD_TEXT), so characters and bytes are the same.
const MAX_ACCEPT_BYTES = 4096;

// Anything outside RFC 9110 §5.5 field text (HTAB, SP, VCHAR, obs-text): C0
// controls including CR and LF, DEL, and characters no header octet maps to.
const NOT_FIELD_TEXT = /[^\t\x20-\x7e\x80-\xff]/;
// RFC 9110 §12.4.2 qvalue.
const QVALUE = /^(?:0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/;
const TCHAR = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]$/;
const isTchar = c => c !== undefined && TCHAR.test(c);
const isOws = c => c === " " || c === "\t";

// The same labels policy.mjs accepts for a UTF-8 response.
const UTF8_LABELS = new Set(["utf-8", "utf8", "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8", "x-unicode20utf8"]);

/**
 * Strict RFC 9110 §12.5.1 parser for an Accept value that is already known to
 * be bounded field text.
 *
 *   #( media-range [ weight ] )   (§5.6.1 list; empty elements allowed)
 *   media-range = ( "*" "/" "*" / type "/" "*" / type "/" subtype ) parameters
 *   parameters  = *( OWS ";" OWS token "=" ( token / quoted-string ) )
 *   weight      = OWS ";" OWS "q=" qvalue
 *
 * After the weight, the older accept-ext form is also allowed: a parameter
 * there may be a bare token without a value. A charset counts on either side
 * of the weight, because §12.5.1 lets "q" appear in any position.
 *
 * Any deviation from that grammar returns null for the whole header, as does a
 * repeated q or charset on one media range. Skipping only the bad element
 * would be unsafe: a stray quote could hide or invent a media range.
 * @param {string} s
 * @returns {{ type: string, q: number, charset: string | null }[] | null}
 */
function parseAccept(s) {
  const ranges = [];
  const n = s.length;
  let i = 0;
  const skipOws = () => { while (i < n && isOws(s[i])) i++; };
  // The token at i, or "" when there is none.
  const token = () => {
    const start = i;
    while (i < n && isTchar(s[i])) i++;
    return s.slice(start, i);
  };
  // The unescaped quoted-string at i, or null when it is never closed.
  const quotedString = () => {
    let value = "";
    i++; // opening quote
    while (i < n) {
      const c = s[i++];
      if (c === '"') return value;
      if (c !== "\\") value += c;
      else if (i < n) value += s[i++]; // quoted-pair
      else return null; // dangling escape
    }
    return null;
  };

  while (i < n) {
    skipOws();
    if (i >= n) break;
    if (s[i] === ",") { i++; continue; } // empty list element

    const main = token().toLowerCase();
    if (main === "" || s[i] !== "/") return null;
    i++;
    const sub = token().toLowerCase();
    if (sub === "") return null;
    if (main === "*" && sub !== "*") return null; // "*/markdown" is not a media range

    let q = null;
    let charset = null;
    skipOws();
    while (i < n && s[i] === ";") {
      i++;
      skipOws();
      const name = token().toLowerCase();
      if (name === "") return null; // empty parameter, or `"`/`=`/other non-tchar
      if (s[i] === "=") {
        i++;
        const quoted = s[i] === '"';
        const value = quoted ? quotedString() : token();
        if (value === null || (!quoted && value === "")) return null;
        if (name === "q") {
          if (q !== null || quoted || !QVALUE.test(value)) return null;
          q = Number(value);
        } else if (name === "charset") {
          if (charset !== null) return null;
          charset = value.trim().toLowerCase();
        }
      } else if (q === null || name === "q" || name === "charset") {
        return null; // only an extension after the weight may omit its value
      }
      skipOws();
    }

    if (i < n && s[i] !== ",") return null; // trailing garbage after the media range
    ranges.push({ type: `${main}/${sub}`, q: q ?? 1, charset });
    if (i < n) i++; // consume ","
  }
  return ranges;
}

/**
 * True when an Accept header asks for Markdown in preference to HTML. Never
 * throws.
 *
 * HTML is the default representation, so every doubt resolves to false: a
 * missing, oversized or malformed header, a tie, or a request that only
 * matches Markdown through a wildcard.
 *
 * - text/markdown must be named explicitly with q > 0. A range that asks for
 *   a charset other than UTF-8 is ignored, since the Markdown is always UTF-8.
 * - When text/markdown is repeated the lowest q counts, so q=0 always excludes
 *   it. When an HTML range is repeated the highest q counts.
 * - Against an explicit text/html, Markdown needs a strictly higher q.
 * - Otherwise HTML takes its q from "text/*", or else from "*" + "/*", and
 *   Markdown wins a tie because it is the only type named explicitly.
 * @param {unknown} acceptHeader
 * @returns {boolean}
 */
export function prefersMarkdown(acceptHeader) {
  if (typeof acceptHeader !== "string" || acceptHeader.length > MAX_ACCEPT_BYTES) return false;
  if (NOT_FIELD_TEXT.test(acceptHeader)) return false;
  const ranges = parseAccept(acceptHeader);
  if (ranges === null) return false;

  let markdownQ = null;
  const htmlQ = new Map(); // highest q of each range that matches text/html
  for (const { type, q, charset } of ranges) {
    if (type === "text/markdown") {
      if (charset === null || UTF8_LABELS.has(charset)) markdownQ = Math.min(markdownQ ?? 1, q);
    } else if (type === "text/html" || type === "text/*" || type === "*/*") {
      htmlQ.set(type, Math.max(htmlQ.get(type) ?? 0, q));
    }
  }

  if (markdownQ === null || markdownQ === 0) return false;
  if (htmlQ.has("text/html")) return markdownQ > htmlQ.get("text/html");
  return markdownQ >= (htmlQ.get("text/*") ?? htmlQ.get("*/*") ?? 0);
}

/**
 * True when an Accept header explicitly refuses UTF-8 Markdown (`q=0`), or is
 * oversized, non-string or malformed (fail closed to HTML). Never throws.
 *
 * Unlike prefersMarkdown(), a missing or empty header, or one that simply
 * omits text/markdown (such as `text/html,application/xhtml+xml` or a wildcard),
 * returns false so that opt-in reader-direct Markdown can still serve it.
 *
 * - An explicit text/markdown range (UTF-8 or no charset) decides first; when
 *   repeated the lowest q counts, so q=0 always refuses.
 * - Otherwise an explicit text/* range (UTF-8 or no charset) with q=0 refuses.
 * - Otherwise a wildcard range with q=0 refuses.
 * @param {unknown} acceptHeader
 * @returns {boolean}
 */
export function rejectsMarkdown(acceptHeader) {
  if (acceptHeader === null || acceptHeader === undefined) return false;
  if (typeof acceptHeader !== "string" || acceptHeader.length > MAX_ACCEPT_BYTES) return true;
  if (NOT_FIELD_TEXT.test(acceptHeader)) return true;
  const ranges = parseAccept(acceptHeader);
  if (ranges === null) return true;

  let markdownQ = null;
  let textWildcardQ = null;
  let anyWildcardQ = null;
  for (const { type, q, charset } of ranges) {
    if (type === "text/markdown") {
      if (charset === null || UTF8_LABELS.has(charset)) markdownQ = Math.min(markdownQ ?? 1, q);
    } else if (type === "text/*") {
      if (charset === null || UTF8_LABELS.has(charset)) textWildcardQ = Math.min(textWildcardQ ?? 1, q);
    } else if (type === "*/*") {
      anyWildcardQ = Math.min(anyWildcardQ ?? 1, q);
    }
  }

  if (markdownQ !== null) return markdownQ === 0;
  if (textWildcardQ !== null) return textWildcardQ === 0;
  if (anyWildcardQ !== null) return anyWildcardQ === 0;
  return false;
}
