// What core took out of a page, with its place in the source.
//
// Core only ever deletes, so its compact HTML is the original with ranges left out.
// This finds those ranges from core's own tokens and then checks them: what is left
// must equal the compact HTML exactly, or `exact` is false and nothing is claimed.
import { commentEnd, inspectHtml } from "../../core/html.mjs";

export const KINDS = Object.freeze({
  script: "Scripts",
  style: "Style sheets in the page",
  attribute: "Inline style attributes",
  link: "Stylesheet and preload links",
  comment: "HTML comments",
});

const encoder = new TextEncoder();
export const byteLength = text => encoder.encode(text).byteLength;

// The lookbehind lets a match start only where a run of spaces starts. Without it, a long
// run that no style attribute follows is scanned again from each of its characters.
const STYLE_ATTRIBUTE = /(?<![\s/])[\s/]+style\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;

/**
 * @param {string} html the original page
 * @returns {{ reason: string, compact: string | null, exact: boolean, bytesBefore: number, bytesAfter: number,
 *   removed: Record<string, { count: number, bytes: number }>, segments: { kind: string | null, text: string }[] }}
 */
export function describeRemoval(html) {
  const spans = [];
  const drops = { script: [], style: [], link: [], comment: [] };
  const result = inspectHtml(html, {
    onSpan: span => spans.push(span),
    onToken: token => drops[token.kind]?.push(token.dropped),
  });
  const removed = Object.fromEntries(Object.keys(KINDS).map(kind => [kind, { count: 0, bytes: 0 }]));
  const bytesBefore = byteLength(html);
  const untouched = { reason: result.reason, compact: result.html, bytesBefore, bytesAfter: bytesBefore, removed, segments: [{ kind: null, text: html }] };
  if (result.html === null || !result.changed) return { ...untouched, exact: true };

  // Candidate ranges in source order. `known` is core's own word on whether it was dropped.
  const ranges = [];
  let at = 0;
  const comments = (from, to) => {
    for (let start = html.indexOf("<!--", from); start !== -1 && start < to; ) {
      const end = commentEnd(html, start);
      if (end === -1) return;
      ranges.push({ kind: "comment", from: start, to: end, known: drops.comment.shift() });
      start = html.indexOf("<!--", end);
    }
  };
  for (const { kind, start, next } of spans) {
    comments(at, start);
    if (kind === "tag") {
      const tag = html.slice(start, next);
      for (const match of tag.matchAll(STYLE_ATTRIBUTE)) {
        ranges.push({ kind: "attribute", from: start + match.index, to: start + match.index + match[0].length, tagEnd: next });
      }
    } else ranges.push({ kind, from: start, to: next, known: drops[kind].shift() });
    at = next;
  }
  comments(at, html.length);

  const compact = result.html;
  const segments = [];
  const push = (kind, text) => {
    if (text === "") return;
    const last = segments.at(-1);
    if (last && last.kind === kind) last.text += text;
    else segments.push({ kind, text });
  };
  let source = 0;
  let output = 0;
  const keep = to => {
    const text = html.slice(source, to);
    if (!compact.startsWith(text, output)) return false;
    push(null, text);
    source = to;
    output += text.length;
    return true;
  };
  for (const range of ranges) {
    if (range.from < source) continue;
    if (!keep(range.from)) return { ...untouched, bytesAfter: byteLength(compact), exact: false };
    const isKept = range.known === undefined ? compact.startsWith(html.slice(range.from, range.tagEnd), output) : !range.known;
    if (isKept) continue;
    const text = html.slice(range.from, range.to);
    removed[range.kind].count++;
    removed[range.kind].bytes += byteLength(text);
    push(range.kind, text);
    source = range.to;
  }
  if (!keep(html.length) || output !== compact.length) return { ...untouched, bytesAfter: byteLength(compact), exact: false };
  return { reason: result.reason, compact, exact: true, bytesBefore, bytesAfter: byteLength(compact), removed, segments };
}

/**
 * The segments of describeRemoval() with what core added for a configured action, as a segment of
 * kind "added". Core puts it in one place, so `served` must be the kept parts with one insertion.
 * @param {{ kind: string | null, text: string }[]} segments
 * @param {string} served the compact HTML with the action
 * @returns {{ kind: string | null, text: string }[] | null} null when `served` is anything else
 */
export function markAddition(segments, served) {
  const kept = segments.filter(({ kind }) => kind === null).map(({ text }) => text).join("");
  const extra = served.length - kept.length;
  if (extra < 0) return null;
  if (extra === 0) return served === kept ? segments : null;
  let at = 0;
  while (at < kept.length && kept[at] === served[at]) at++;
  if (served.slice(at + extra) !== kept.slice(at)) return null;
  // The same bytes can be cut out one place earlier when the text around them repeats: start at a tag.
  while (at > 0 && served[at] !== "<" && served[at - 1] === served[at + extra - 1]) at--;
  const added = { kind: "added", text: served.slice(at, at + extra) };
  const marked = [];
  let left = at;
  let isPlaced = false;
  for (const segment of segments) {
    if (isPlaced || segment.kind !== null || segment.text.length < left) {
      marked.push(segment);
      if (!isPlaced && segment.kind === null) left -= segment.text.length;
      continue;
    }
    marked.push({ kind: null, text: segment.text.slice(0, left) }, added, { kind: null, text: segment.text.slice(left) });
    isPlaced = true;
  }
  if (!isPlaced) return null;
  return marked.filter(({ text }) => text !== "");
}

/** A rough size in tokens: four bytes each. Real tokenizers differ by model and by text. */
export const estimateTokens = bytes => Math.round(bytes / 4);
