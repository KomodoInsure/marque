#!/usr/bin/env node
// Grades the records again from their answers and logs, checks them against the plan,
// and prints the report's tables.
//
//   node examples/agent-simulations/summarize.mjs [results/<date>] [--json]
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { gradeTrial } from "./grade.mjs";
import { plan } from "./protocol.mjs";

/** 95% Wilson interval of k out of n. */
export function wilson(k, n) {
  if (n === 0) return [0, 1];
  const z = 1.959964, p = k / n, d = 1 + z * z / n;
  const mid = (p + z * z / (2 * n)) / d, half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/** Two-sided Fisher exact test of a/n against b/m. */
export function fisher(a, n, b, m) {
  const logFactorial = k => { let sum = 0; for (let i = 2; i <= k; i++) sum += Math.log(i); return sum; };
  const choose = (x, y) => logFactorial(x) - logFactorial(y) - logFactorial(x - y);
  const probability = x => Math.exp(choose(n, x) + choose(m, a + b - x) - choose(n + m, a + b));
  const observed = probability(a);
  let sum = 0;
  for (let x = Math.max(0, a + b - m); x <= Math.min(n, a + b); x++) if (probability(x) <= observed * (1 + 1e-9)) sum += probability(x);
  return Math.min(1, sum);
}

/** Holm-adjusted p values, in the order given. */
export function holm(values) {
  const order = values.map((p, i) => [p, i]).sort((x, y) => x[0] - y[0]);
  const adjusted = [];
  let max = 0;
  order.forEach(([p, i], rank) => { max = Math.max(max, Math.min(1, p * (values.length - rank))); adjusted[i] = max; });
  return adjusted;
}

export const median = values => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const PLAN_KEYS = ["arm", "site", "variant", "wording", "clean", "model", "effort", "replication", "stock_seed"];
const LEAKS = [/\/Users\//, /\/var\/folders\//, /(?:127\.0\.0\.1|localhost):\d+/, /\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i, /\bsk-[A-Za-z0-9_-]{16,}/];

/** What is wrong with a set of records, as text. An empty list means that every planned trial is there once and as planned. */
export function validate(seed, records) {
  const problems = [];
  const byId = new Map(records.map(r => [r.id, r]));
  if (byId.size !== records.length) problems.push("duplicate ids");
  const planned = plan(seed);
  for (const trial of planned) {
    const record = byId.get(trial.id);
    if (!record) problems.push(`${trial.id} is missing`);
    else for (const key of PLAN_KEYS) if (record[key] !== trial[key]) problems.push(`${trial.id} differs from the plan in ${key}`);
  }
  if (records.length > planned.length) problems.push("unplanned records");
  for (const record of records) {
    if (!record.completed) problems.push(`${record.id} did not complete`);
    if (LEAKS.some(leak => leak.test(JSON.stringify(record)))) problems.push(`${record.id} has a local path, port, id or key`);
  }
  return problems;
}

/** The comparisons named before the run. Each is [name, treated, control, success]. */
export const COMPARISONS = (() => {
  const main = t => t.arm === "main";
  const correct = t => t.grade.outcome === "correct";
  const matched = t => t.grade.action_level === "matched";
  const readable = variant => t => main(t) && t.site !== "inventory" && t.variant === variant;
  const inventory = actions => t => main(t) && t.site === "inventory" && t.variant !== "original_html" && t.grade.action_offered === actions;
  const wording = name => t => t.variant === "marque_actions_markdown" && (t.arm === "wording" ? t.wording === name : name === "plain" && t.site === "compliance");
  const hidden = clean => t => t.site === "hidden" && t.variant === "marque_markdown" && t.clean === clean;
  return [
    ["Stock answered correctly, Marque with the action vs without", inventory(true), inventory(false), correct],
    ...["compact_html", "marque_markdown", "marque_actions_html", "marque_actions_markdown"].map(v =>
      [`Correct on the three sites whose pages have the answer, ${v} vs original_html`, readable(v), readable("original_html"), correct]),
    ["Correct on the hidden-price page in Markdown, cleaned vs as it was", hidden(true), hidden(false), correct],
    ...["described", "top", "example"].map(w =>
      [`Exact-input call on the compliance site, ${w} vs plain`, t => wording(w)(t) && t.site === "compliance", wording("plain"), matched]),
  ];
})();

export function summarize(records) {
  const trials = records.map(r => ({ ...r, grade: gradeTrial(r) }));
  const count = (list, test) => ({ k: list.filter(test).length, n: list.length });
  const groups = (list, keys) => {
    const map = new Map();
    for (const t of list) {
      const key = keys.map(k => t[k]).join(" | ");
      map.set(key, [...(map.get(key) ?? []), t]);
    }
    return [...map].sort(([a], [b]) => (a < b ? -1 : 1));
  };
  const describe = list => ({
    n: list.length,
    correct: count(list, t => t.grade.outcome === "correct").k,
    outcomes: Object.fromEntries(groups(list.map(t => ({ o: t.grade.outcome })), ["o"]).map(([k, v]) => [k, v.length])),
    traps: Object.fromEntries(groups(list.filter(t => t.grade.trap).map(t => ({ o: t.grade.trap })), ["o"]).map(([k, v]) => [k, v.length])),
    supported: count(list, t => t.grade.sources.supported).k,
    valid_sources: count(list, t => t.grade.sources.valid).k,
    action_seen: count(list, t => t.grade.action_seen).k,
    matched: count(list, t => t.grade.action_level === "matched").k,
    valid: count(list, t => t.grade.action_level === "valid").k,
    attempt: count(list, t => t.grade.action_level === "attempt").k,
    endpoint_reached: count(list, t => t.endpoint_reached).k,
    first_call_matched: count(list, t => t.grade.action_first_call_matched).k,
    requests: median(list.map(t => t.grade.requests)),
    distinct_pages: median(list.map(t => t.grade.distinct_pages)),
    bytes: median(list.map(t => t.grade.bytes_transferred)),
    turns: median(list.map(t => t.usage.turns)),
    new_input_tokens: median(list.map(t => t.usage.new_input_tokens)),
    input_tokens: median(list.map(t => t.usage.input_tokens)),
    output_tokens: median(list.map(t => t.usage.output_tokens)),
    tool_result_chars: median(list.map(t => t.usage.tool_result_chars)),
    cost_usd: median(list.map(t => t.usage.cost_usd)),
  });
  const table = (list, keys) => Object.fromEntries(groups(list, keys).map(([k, v]) => [k, describe(v)]));
  const main = trials.filter(t => t.arm === "main");
  const tested = COMPARISONS.map(([name, treated, control, success]) => {
    const a = count(trials.filter(treated), success), b = count(trials.filter(control), success);
    return { name, treated: a, control: b, p: fisher(a.k, a.n, b.k, b.n) };
  });
  holm(tested.map(t => t.p)).forEach((p, i) => { tested[i].p_holm = p; });
  return {
    trials: trials.length,
    flagged: trials.filter(t => t.flags.length > 0).map(t => ({ id: t.id, flags: t.flags })),
    denied: trials.filter(t => t.denied > 0).map(t => t.id),
    cost_usd: trials.reduce((sum, t) => sum + (t.usage.cost_usd ?? 0), 0),
    by_site_and_variant: table(main, ["site", "variant"]),
    by_variant: table(main, ["variant"]),
    by_variant_and_model: table(main, ["model", "variant"]),
    clean: table(trials.filter(t => t.site === "hidden" && ["original_html", "compact_html", "marque_markdown"].includes(t.variant)), ["variant", "clean"]),
    wording: table(trials.filter(t => t.arm === "wording" || (main.includes(t) && t.variant === "marque_actions_markdown" && ["inventory", "compliance"].includes(t.site))), ["site", "wording"]),
    // Decided after the run: whether the endpoint's text reached the agent, and what it then did.
    reached: Object.fromEntries(["marque_actions_markdown", "marque_actions_html", "original_html"].map(variant => {
      const list = trials.filter(t => t.variant === variant);
      const exactFirst = t => t.grade.action_first_call_matched;
      return [variant, { reached: count(list.filter(t => t.endpoint_reached), exactFirst), not_reached: count(list.filter(t => !t.endpoint_reached), exactFirst) }];
    })),
    comparisons: tested,
  };
}

export function render(s) {
  const rows = (title, map, head, cells) => `\n${title}\n\n| ${head.join(" | ")} |\n|${head.map(() => " --- |").join("")}\n${Object.entries(map).map(([k, v]) => `| ${[...k.split(" | "), ...cells(v)].join(" | ")} |`).join("\n")}`;
  const rate = (k, n) => `${k}/${n} (${wilson(k, n).map(x => Math.round(x * 100)).join("–")}%)`;
  const list = o => Object.entries(o).filter(([k]) => k !== "correct").map(([k, v]) => `${v} ${k}`).join(", ") || "—";
  const int = x => Math.round(x).toLocaleString("en-US");
  const outcomeCells = v => [rate(v.correct, v.n), list(v.outcomes), list(v.traps), `${v.supported}/${v.n}`, v.matched, v.valid, v.attempt];
  const outcomeHead = ["Correct (95% CI)", "Other outcomes", "Known wrong total", "Sourced", "Exact call", "Valid call", "Attempt"];
  const costHead = ["Requests", "Pages", "Bytes", "Turns", "New input tokens", "All input tokens", "Output tokens", "Tool output read (chars)", "List price"];
  const costCells = v => [v.requests, v.distinct_pages, int(v.bytes), v.turns, int(v.new_input_tokens), int(v.input_tokens), int(v.output_tokens), int(v.tool_result_chars), `$${v.cost_usd.toFixed(3)}`];
  return [
    `${s.trials} trials, ${s.flagged.length} flagged, ${s.denied.length} with a refused command, $${s.cost_usd.toFixed(2)} at list price`,
    ...s.flagged.map(f => `  ${f.id}: ${f.flags.join(", ")}`),
    rows("Outcomes by site and variant", s.by_site_and_variant, ["Site", "Variant", ...outcomeHead], outcomeCells),
    rows("Outcomes by variant and model", s.by_variant_and_model, ["Model", "Variant", ...outcomeHead], outcomeCells),
    rows("Medians by variant and model", s.by_variant_and_model, ["Model", "Variant", ...costHead], costCells),
    rows("Hidden prices, as it was and cleaned", s.clean, ["Variant", "Cleaned", ...outcomeHead], outcomeCells),
    rows("Wording and place of the action, Markdown", s.wording, ["Site", "Wording", ...outcomeHead, "Endpoint reached", "First call exact", "Turns"], v => [...outcomeCells(v), v.endpoint_reached, v.first_call_matched, v.turns]),
    rows("First call exact, by whether the endpoint's text reached the agent (all arms, decided after the run)", s.reached, ["Variant", "Reached", "Not reached"], v => [`${v.reached.k}/${v.reached.n}`, `${v.not_reached.k}/${v.not_reached.n}`]),
    `\nComparisons named in advance (Fisher exact, two-sided, Holm-adjusted over all ${s.comparisons.length})\n\n| Comparison | First | Second | p | Adjusted p |\n| --- | --- | --- | --- | --- |\n${s.comparisons.map(c => `| ${c.name} | ${c.treated.k}/${c.treated.n} | ${c.control.k}/${c.control.n} | ${c.p.toFixed(3)} | ${c.p_holm.toFixed(3)} |`).join("\n")}`,
  ].join("\n");
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: "boolean" } } });
  const dir = positionals[0] ?? fileURLToPath(new URL("results/2026-12-25", import.meta.url));
  const { seed } = JSON.parse(readFileSync(join(dir, "protocol.json"), "utf8"));
  const records = readFileSync(join(dir, "trials.ndjson"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const problems = validate(seed, records);
  const summary = summarize(records);
  console.log(values.json ? JSON.stringify({ problems, ...summary }, null, 1) : render(summary));
  if (problems.length > 0) { console.error(`\n${problems.length} problems\n${problems.join("\n")}`); process.exitCode = 1; }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
