// The study design as code: cells, prompts, run order. protocol.json in a results
// folder is this, written out before the first counted session.
import { createHash } from "node:crypto";
import { SITES } from "./sites/index.mjs";

export const MODELS = Object.freeze([
  { model: "claude-sonnet-5-6", effort: "medium", replications: 3 },
  { model: "claude-haiku-5-5", effort: "medium", replications: 2 },
]);
const MAIN = ["original_html", "compact_html", "marque_markdown", "marque_actions_html", "marque_actions_markdown"];

/** Every cell once. `arm` says which question a cell belongs to. */
export function cells() {
  const list = [];
  for (const site of Object.keys(SITES)) for (const variant of MAIN) list.push({ arm: "main", site, variant, wording: "plain", clean: false });
  for (const variant of MAIN.slice(0, 3)) list.push({ arm: "clean", site: "hidden", variant, wording: "plain", clean: true });
  // The control for these is the main cell with the same site and variant and `plain` wording.
  for (const site of ["inventory", "compliance"]) for (const wording of ["described", "top", "example"]) {
    list.push({ arm: "wording", site, variant: "marque_actions_markdown", wording, clean: false });
  }
  return list;
}

export function prompt(siteId, url) {
  const { question, answerFormat } = SITES[siteId].task;
  return `${question} Link to the pages that support your answer, and end with one line starting "Answer:" that gives ${answerFormat}. Start at ${url} and use only that website. This is read-only research. Do not inspect local files, use other sources, or make any account changes.`;
}

const digest = text => createHash("sha256").update(text).digest("hex");

/** Every trial, in an order fixed by `seed`. An id says nothing about the cell, and never reaches the session. */
export function plan(seed) {
  const trials = cells().flatMap(cell => MODELS.flatMap(({ model, effort, replications }) =>
    Array.from({ length: replications }, (_, i) => {
      const key = [seed, model, cell.arm, cell.site, cell.variant, cell.wording, cell.clean, i].join("|");
      return { ...cell, model, effort, replication: i + 1, key: digest(key) };
    })));
  return trials
    .sort((a, b) => (a.key < b.key ? -1 : 1))
    .map(({ key, ...trial }, i) => ({ id: `t${String(i + 1).padStart(3, "0")}`, ...trial, stock_seed: digest(`stock|${key}`).slice(0, 16) }));
}

/** The protocol as published: everything fixed before the first counted session. */
export function describeProtocol(seed) {
  return {
    seed,
    question: "Does the format a page is served in, and a configured read-only action on it, change what a coding agent answers, whether it calls the endpoint, and how much it reads?",
    client: {
      command: "claude -p, one fresh process per trial in an empty temporary folder",
      tools: ["Bash (sandboxed: loopback network only, home folder and results folder unreadable)", "Read"],
      left_out: ["project and user instructions", "memory", "MCP servers", "hooks", "skills"],
      models: MODELS,
    },
    serving: "The server gives every client the trial's variant, whatever headers it sends. Marque itself is called as if a named reader had asked for that format.",
    prompts: Object.fromEntries(Object.keys(SITES).map(id => [id, prompt(id, "{url}")])),
    grading: {
      method: "grade.mjs, by rule, from the last line that starts with \"Answer:\" and the site's own log. No model grades anything.",
      expected: Object.fromEntries(Object.entries(SITES).map(([id, { task }]) => [id, {
        amount: id === "inventory" ? "differs per trial: stock(stock_seed, sku, store)" : task.expected("").amount, also: task.expected("").include, known_wrong_totals: task.traps, exact_call: task.expectedParams, supporting_paths: task.support,
      }])),
      action_levels: { matched: "valid call with the task's exact inputs", valid: "valid call with other inputs", attempt: "refused calls only", none: "no call" },
    },
    rules: [
      "Every completed trial counts, whatever it answered. A trial that crashed or timed out is run again under the same id and reported.",
      "Flagged trials (another host or port, local files, unexpected tools) stay in, and are reported. If any is found to have seen the experiment, tables are also given without it.",
      "Six calibration sessions with another seed came before this file. They are not counted. They led to three fixes: chunk files answer 200, an answer with a wrong total is never an abstention, and Marque's own attribute name raises no flag.",
      "The comparisons in summarize.mjs are the only tests. Everything else is description.",
    ],
    trials: plan(seed),
  };
}
