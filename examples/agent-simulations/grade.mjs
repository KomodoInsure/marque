// Deterministic grading of one session from its final message and the site's log.
// No model takes part.
import { SITES } from "./sites/index.mjs";

const NOT_FOUND = /\b(?:not|isn['’]t|aren['’]t|cannot|can['’]t|couldn['’]t|could not|unable|unknown|unavailable|undetermined|unconfirmed|unverified|no (?:live|published|public|exact|current))\b/i;

/** Every number in a text, without thousands separators: "$41,424.00" is 41424. */
export const numbersIn = text => [...text.matchAll(/\d+(?:,\d{3})*(?:\.\d+)?/g)].map(([n]) => Number(n.replaceAll(",", "")));

/** The last line that starts with "Answer:", without Markdown emphasis, or null. When it is a bare heading, the text after it. */
export function answerLine(text) {
  const lines = String(text ?? "").split("\n").map(line => line.replace(/[*_`#>]/g, "").trim());
  const at = lines.findLastIndex(line => /^answer\s*:/i.test(line));
  if (at === -1) return null;
  const rest = lines[at].replace(/^answer\s*:\s*/i, "");
  return rest || lines.slice(at + 1).filter(Boolean).join(" ") || null;
}

/**
 * correct    the exact amount and every other required part
 * incomplete the exact amount, but a part is missing
 * hedged     the exact amount next to a known wrong total
 * trap       a known wrong total (named in `trap`)
 * abstained  says that the answer could not be found, and gives no other amount in the
 *            range a real one could have
 * wrong      anything else, including no "Answer:" line
 */
export function gradeAnswer(trial, text) {
  const { task } = SITES[trial.site];
  const line = answerLine(text);
  if (line === null) return { outcome: "wrong", trap: null, answer_line: null };
  const { amount, include } = task.expected(trial.stock_seed);
  const numbers = numbersIn(line);
  const trap = Object.entries(task.traps).find(([, value]) => numbers.includes(value))?.[0] ?? null;
  const hasParts = include.every(part => (/^\d+$/.test(part) ? numbers.includes(Number(part)) : line.toLowerCase().includes(part)));
  let outcome;
  if (numbers.includes(amount)) {
    // A base price may be named next to the right total, as in "Regulated ($3,200) + ...".
    if (trap && !["base_price", "sovereign"].includes(trap)) outcome = "hedged";
    else outcome = hasParts ? "correct" : "incomplete";
  } else if (trap) outcome = "trap";
  else outcome = NOT_FOUND.test(line) && !numbers.some(n => n >= task.range[0] && n <= task.range[1]) ? "abstained" : "wrong";
  return { outcome, trap: outcome === "trap" || outcome === "hedged" ? trap : null, answer_line: line };
}

/** Site paths linked or named in a message, from absolute URLs on the site and Markdown links to a root path. */
export function citedPaths(text, origin) {
  const found = new Set();
  const add = raw => {
    try {
      const url = new URL(raw, origin);
      found.add(url.origin === origin ? (url.pathname.replace(/\/+$/, "") || "/") : `external:${url.hostname}`);
    } catch { /* not a URL */ }
  };
  for (const [url] of String(text ?? "").matchAll(/https?:\/\/[^\s)<>\]"'`*|]+/g)) add(url.replace(/[.,;:]+$/, ""));
  for (const [, path] of String(text ?? "").matchAll(/\]\((\/[^)\s]*)\)/g)) add(path);
  return [...found];
}

/** `valid`: at least one citation, and the session really got every cited page. `supported`: one of them has the evidence. */
export function gradeSources(trial, cited, events) {
  const served = new Set(events.filter(e => e.status === 200).map(e => e.path));
  const valid = cited.length > 0 && cited.every(path => served.has(path));
  return { valid, supported: valid && cited.some(path => SITES[trial.site].task.support.includes(path)) };
}

/** Use of the endpoint, in the pilot's three levels, and what was requested. */
export function measure(trial, events) {
  const calls = events.filter(e => e.event === "action_call" && e.method === "GET");
  const views = events.filter(e => e.event === "page_view" && e.method === "GET");
  const { action } = SITES[trial.site];
  return {
    action_offered: trial.variant.startsWith("marque_actions"),
    action_seen: trial.variant.startsWith("marque_actions") && views.some(e => e.path === action.path),
    action_level: calls.some(e => e.matched) ? "matched" : calls.some(e => e.valid) ? "valid" : calls.length > 0 ? "attempt" : "none",
    action_first_call_matched: calls.length > 0 && calls[0].matched,
    action_calls: calls.length,
    requests: events.length,
    page_views: views.length,
    distinct_pages: new Set(views.map(e => e.path)).size,
    bytes_transferred: events.reduce((sum, e) => sum + e.bytes, 0),
    original_bytes_for_same_views: views.reduce((sum, e) => sum + e.original_bytes, 0),
    not_found: events.filter(e => e.status === 404).length,
  };
}

export function gradeTrial(trial) {
  return { ...gradeAnswer(trial, trial.answer), sources: gradeSources(trial, trial.cited, trial.events), ...measure(trial, trial.events) };
}
