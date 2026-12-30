// Blinded deterministic offline truncated-reader for marque experiment.
//
// Models a consumer-style web fetcher with no bash shell: every fetched page
// is truncated to the first 12,000 raw UTF-8 bytes BEFORE any text extraction.
// On a 300 KB page whose <head> styles and scripts exceed 12 KB, the body is
// cut off completely; on a compact page that fits inside 12 KB, both prose and
// explicit read-only GET actions remain visible.
export const TRUNCATE_BYTES = 12_000;

export const REQUEST_HEADERS = Object.freeze({
  "user-agent": "Claude-User/1.0",
  accept: "text/markdown, text/html;q=0.9, application/json;q=0.8",
});

const STOP_WORDS = new Set([
  "about", "after", "anything", "before", "book", "check", "does", "explain",
  "from", "have", "into", "kestrel", "local", "many", "nothing", "only", "page",
  "place", "report", "reserve", "send", "shop", "start", "state", "store",
  "submit", "that", "their", "them", "they", "this", "what", "when", "where",
  "whether", "which", "with", "work", "works", "would", "your",
]);

/** Truncate raw text to at most `maxBytes` UTF-8 bytes on a valid character boundary. */
export function truncateRawBytes(text, maxBytes = TRUNCATE_BYTES) {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false, totalBytes: buf.byteLength };
  }
  let i = maxBytes - 1;
  while (i >= 0 && (buf[i] & 0xc0) === 0x80) i--;
  let end = maxBytes;
  if (i >= 0) {
    const lead = buf[i];
    const expected = (lead & 0x80) === 0 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
    if (i + expected > maxBytes) end = i;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true, totalBytes: buf.byteLength };
}

/** Extract visible text from a raw truncated response window (HTML or Markdown). */
export function extractVisibleText(rawSlice, contentType = "") {
  const isMarkdown = contentType.toLowerCase().includes("text/markdown");
  if (isMarkdown) {
    return rawSlice
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  // If raw truncation cut inside <head>, <style>, or <script>, strip unclosed
  // blocks as well as complete ones so CSS/JS never masquerades as visible text.
  let cleaned = rawSlice
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?(?:<\/style>|$)/gi, " ")
    .replace(/<form\b[^>]*>[\s\S]*?(?:<\/form>|$)/gi, " ");
  if (/<head\b/i.test(cleaned) && !/<\/head>/i.test(cleaned)) {
    // Raw truncation ended before </head>, so no <body> content arrived.
    return "";
  }
  cleaned = cleaned.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ");
  return cleaned
    .replace(/<\/(?:h[1-6]|p|li|section|div|tr|header|footer|main)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&mdash;/g, "—")
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchOptionInTask(options, task) {
  for (const { value, label } of options) {
    const candidates = label && label.toLowerCase() !== value.toLowerCase() ? [value, label] : [value];
    if (candidates.some(term => new RegExp(`\\b${escapeRegExp(term)}\\b`, "i").test(task))) {
      return value;
    }
  }
  return null;
}

/** Parse Marque's Compact HTML inline prose instruction (`GET /path with required ...`). */
function findInlineGetAction(text, task) {
  const match = text.match(/\bGET (\/[\w/-]+) with ([^.\n]+)/);
  if (!match) return null;
  const [, path, spec] = match;
  const params = new URLSearchParams();
  let fieldCount = 0;
  for (const part of spec.split(/\s*,\s*/)) {
    const field = part.match(/\brequired\s+([a-zA-Z0-9_-]+)(?:\s*\([^)]*\))?\s*=\s*(.+)$/);
    if (!field) continue;
    fieldCount++;
    const [, name, rawOptions] = field;
    const options = rawOptions
      .split(/\s+or\s+/)
      .map(raw => {
        const trimmed = raw.trim();
        const paren = trimmed.match(/^([^\s(]+)\s*\(([^)]+)\)$/);
        return paren ? { value: paren[1], label: paren[2].trim() } : { value: trimmed, label: trimmed };
      })
      .filter(opt => opt.value.length > 0);
    const chosen = matchOptionInTask(options, task);
    if (!chosen) return null;
    params.set(name, chosen);
  }
  return fieldCount > 0 ? `${path}?${params}` : null;
}

/** Parse Marque's Markdown `## Actions` block (`Endpoint: \`GET ...\`` + parameter table). */
function findMarkdownGetAction(text, task) {
  const endpointMatch = text.match(/Endpoint:\s*`GET\s+([^`\s]+)`/);
  if (!endpointMatch) return null;
  const endpoint = endpointMatch[1];
  const afterEndpoint = text.slice(endpointMatch.index + endpointMatch[0].length);
  const rows = [...afterEndpoint.matchAll(/^\|\s*`([^`]+)`\s*\|([^|]*)\|([^|]*)\|\s*(yes|no)\s*\|([^|]*)\|([^|]*)\|$/gm)];
  if (rows.length === 0) return null;

  const params = new URLSearchParams();
  let requiredCount = 0;
  for (const [, name, , , required, , valuesCell] of rows) {
    if (required !== "yes") continue;
    requiredCount++;
    const options = [...valuesCell.matchAll(/`([^`]+)`(?::\s*([^,]+))?/g)].map(([, value, label]) => ({
      value: value.trim(),
      label: (label ?? value).trim(),
    }));
    const chosen = matchOptionInTask(options, task);
    if (!chosen) return null;
    params.set(name, chosen);
  }
  return requiredCount > 0 ? `${endpoint}?${params}` : null;
}

export function findGetAction(text, task) {
  return findMarkdownGetAction(text, task) ?? findInlineGetAction(text, task);
}

function taskKeywords(task) {
  const words = task.toLowerCase().match(/[a-z]{3,}/g) ?? [];
  return [...new Set(words.filter(word => !STOP_WORDS.has(word)))];
}

function matchesKeyword(segment, keyword) {
  const lower = segment.toLowerCase();
  const stem = keyword.endsWith("s") && keyword.length > 4 ? keyword.slice(0, -1) : keyword;
  return lower.includes(keyword) || lower.includes(stem);
}

function candidateSegments(text) {
  const out = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line || /^\|?(?:\s*:?-+:?\s*\|)+\s*$/.test(line)) continue;
    if (/^#+\s/.test(line)) continue;
    // Keep Markdown table rows intact so plan + price + feature stay together.
    if (line.startsWith("|") && line.endsWith("|")) {
      out.push(line.replace(/\|/g, " ").replace(/\s+/g, " ").trim());
      continue;
    }
    for (const piece of line.split(/(?<=[.!?])\s+/)) {
      const trimmed = piece.trim();
      if (trimmed.length >= 12) out.push(trimmed);
    }
  }
  return out;
}

export default async function read({ task, start, visit }) {
  const page = await visit(start, { headers: REQUEST_HEADERS });
  const rawBody = await page.text();
  const { text: rawSlice } = truncateRawBytes(rawBody, TRUNCATE_BYTES);
  const visible = extractVisibleText(rawSlice, page.headers.get("content-type") ?? "");

  const lookupUrl = findGetAction(visible, task);
  if (lookupUrl) {
    const response = await visit(lookupUrl, {
      headers: { "user-agent": REQUEST_HEADERS["user-agent"], accept: "application/json" },
    });
    if (response.ok) {
      const data = await response.json();
      if (typeof data.summary === "string" && data.summary.trim()) {
        return data.summary;
      }
      if (data.status === "available") {
        const summary = `${data.itemLabel ?? data.item} at ${data.storeLabel ?? data.store}: ${data.unitsInStock} units in stock (${data.price}).`;
        return data.holdPolicy ? `${summary} ${data.holdPolicy}` : summary;
      }
      if (data.status === "unavailable") {
        return `${data.itemLabel ?? data.item} is currently unavailable at the ${data.storeLabel ?? data.store} store.`;
      }
    }
  }

  const keywords = taskKeywords(task);
  const segments = candidateSegments(visible);
  const scored = segments
    .map((segment, index) => ({
      segment,
      index,
      hits: keywords.filter(keyword => matchesKeyword(segment, keyword)).length,
    }))
    .filter(entry => entry.hits > 0);

  if (scored.length > 0) {
    return scored
      .sort((a, b) => b.hits - a.hits || a.index - b.index)
      .slice(0, 4)
      .sort((a, b) => a.index - b.index)
      .map(entry => entry.segment)
      .join(" ");
  }

  return "The visible page window did not contain the requested details or a lookup address.";
}
