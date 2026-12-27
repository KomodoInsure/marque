// Blinded deterministic short-window text reader for the offline experiment
// demo. It discards scripts, styles and forms, reads the first 2,400 characters
// of visible text, follows an explicit GET lookup when its options match the
// buyer request, and answers solely from observed text and lookup data.
const READ_LIMIT = 2400;
const STOP_WORDS = new Set([
  "about", "after", "anything", "before", "book", "check", "does", "explain",
  "from", "have", "into", "local", "nothing", "only", "page", "reserve",
  "send", "shop", "store", "submit", "that", "their", "them", "they", "this",
  "what", "when", "where", "whether", "which", "with", "would", "your",
]);

function extractVisibleText(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<form\b[^>]*>[\s\S]*?<\/form>/gi, " ")
    .replace(/<\/(?:h[1-6]|p|li|section|div|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n\s*/g, "\n")
    .trim()
    .slice(0, READ_LIMIT);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findGetAction(text, task) {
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
    const options = rawOptions.split(/\s+or\s+/).map(option => option.trim()).filter(Boolean);
    const chosen = options.find(option => new RegExp(`\\b${escapeRegExp(option)}\\b`, "i").test(task));
    if (!chosen) return null;
    params.set(name, chosen);
  }
  return fieldCount > 0 ? `${path}?${params}` : null;
}

function taskKeywords(task) {
  const words = task.toLowerCase().match(/[a-z]{4,}/g) ?? [];
  return [...new Set(words.filter(word => !STOP_WORDS.has(word)))];
}

function matchesKeyword(sentence, keyword) {
  const lower = sentence.toLowerCase();
  const stem = keyword.endsWith("s") && keyword.length > 4 ? keyword.slice(0, -1) : keyword;
  return lower.includes(keyword) || lower.includes(stem);
}

export default async function read({ task, start, visit }) {
  const page = await visit(start, {
    headers: { "user-agent": "Claude-User/1.0", accept: "text/html" },
  });
  const text = extractVisibleText(await page.text());

  const lookupUrl = findGetAction(text, task);
  if (lookupUrl) {
    const response = await visit(lookupUrl, {
      headers: { "user-agent": "Claude-User/1.0", accept: "application/json" },
    });
    if (response.ok) {
      const data = await response.json();
      if (data.status === "available") {
        const summary = `A ${data.item} is in stock at the ${data.store} store (${data.price}).`;
        return data.holdPolicy ? `${summary} ${data.holdPolicy}` : summary;
      }
      if (data.status === "unavailable") {
        return `The ${data.item} is currently unavailable at the ${data.store} store.`;
      }
    }
  }

  const keywords = taskKeywords(task);
  const sentences = text
    .split(/\n+|(?<=[.!?])\s+/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && /[.!?]$/.test(line));
  const scored = sentences
    .map((sentence, index) => ({
      sentence,
      index,
      hits: keywords.filter(keyword => matchesKeyword(sentence, keyword)).length,
    }))
    .filter(entry => entry.hits > 0);
  if (scored.length > 0) {
    const chosen = scored
      .sort((a, b) => b.hits - a.hits || a.index - b.index)
      .slice(0, 4)
      .sort((a, b) => a.index - b.index)
      .map(entry => entry.sentence);
    return chosen.join(" ");
  }
  return "The visible page text did not contain the requested details or a lookup address.";
}
