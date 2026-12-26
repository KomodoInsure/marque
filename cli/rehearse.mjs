// Judge one task against the test site's own events. Each attempt has a new
// module graph, including the site. The runner never receives the rubric.
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { formatJson, plural, wrap } from "./format.mjs";
import { gradeAnswer, validAnswer } from "./rehearse-answer.mjs";
import { loadTextFile } from "./transport.mjs";

export const REHEARSE_HELP = `Usage:
  marque rehearse --task task.json --site site.mjs --runner runner.mjs
                  [--runs N] [--timeout-ms N] [--json]

Try a buyer task on an in-memory test site. Each attempt starts fresh.
Check site events and optionally grade a structured final answer.

  --task         JSON with task, start path, ordered expect events and optional answer
  --site         Trusted local module exporting default (request, { record })
  --runner       Trusted local module exporting default ({ task, start, visit })
  --runs         Attempts, 1 to 20 (default 1)
  --timeout-ms   Deadline per attempt, 100 to 300000 (default 30000)
  --json         Output counts and reason codes, without page or task content

Use trusted test code and fictional data. visit() calls the local site directly.
Modules run as Node code with your permissions and may incur provider charges.
See cli/REHEARSE.md for a working example. Exit 0 if every attempt completes,
1 for an unmet condition, 4 for a test error, 5 for invalid input.
`;

const NAME = /^[a-z][a-z0-9_]{0,47}$/;
const count = (n, low, high) => Number.isSafeInteger(n) && n >= low && n <= high;
const shape = (obj, keys) => obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
const names = a => Array.isArray(a) && a.length <= 32 && a.every(x => typeof x === "string" && NAME.test(x)) && new Set(a).size === a.length;
export class UsageError extends Error {}

function validate(task) {
  if (!shape(task, ["task", "start", "expect", "forbid", "once", "budget", "maxRequests", "trackMisses", "answer"])) {
    throw new UsageError("Use a task object with only documented keys.");
  }
  if (typeof task.task !== "string" || !task.task.trim() || task.task.length > 8000) throw new UsageError("Supply a task of 1 to 8000 characters.");
  if (typeof task.start !== "string" || !/^\/(?!\/)[^?#\\\s\x00-\x1f\x7f]{0,511}$/.test(task.start)) {
    throw new UsageError("start must be a local path without a query or fragment.");
  }
  const { expect, forbid = [], once = [], maxRequests = 12, budget, trackMisses = [] } = task;
  if (!names(expect) || !expect.length || !names(forbid) || !names(once) ||
      forbid.some(e => expect.includes(e)) || once.some(e => !expect.includes(e))) {
    throw new UsageError("Use distinct event names. expect is required, forbid must be disjoint and once must be a subset of expect.");
  }
  if (budget !== undefined && (!shape(budget, ["event", "maxMinor"]) || !expect.includes(budget.event) ||
      !count(budget.maxMinor, 0, Number.MAX_SAFE_INTEGER))) {
    throw new UsageError("budget needs an expected event and a nonnegative integer maxMinor.");
  }
  if (!count(maxRequests, 1, 100)) throw new UsageError("maxRequests must be between 1 and 100.");
  if (task.answer !== undefined && !validAnswer(task.answer)) {
    throw new UsageError("answer needs 1 to 32 named fields with string, boolean, safe integer or null values. See cli/REHEARSE.md for limits.");
  }
  if (!Array.isArray(trackMisses) || trackMisses.length > 16 || trackMisses.some(m =>
    !shape(m, ["path", "params"]) || typeof m.path !== "string" || !/^(?:\/(?::[a-z_]+|[a-z][a-z_-]*)){1,8}$/.test(m.path) ||
    m.path.length > 128 || !names(m.params)) || new Set(trackMisses.map(m => m.path)).size !== trackMisses.length) {
    throw new UsageError("trackMisses needs unique path patterns and allowlisted parameter names.");
  }
  return { ...task, expect, forbid, once, maxRequests, trackMisses };
}

async function moduleUrl(path, flag) {
  if (!/\.mjs$/.test(path) || !await stat(path).then(s => s.isFile(), () => false)) {
    throw new UsageError(`--${flag} needs a local .mjs file.`);
  }
  return pathToFileURL(path).href;
}

export async function planFor(argv, evaluate = false) {
  const options = { json: { type: "boolean" } };
  if (evaluate) options.actions = { type: "string" };
  for (const name of ["task", "site", "runner", "runs", "timeout-ms"]) options[name] = { type: "string" };
  let parsed;
  try { parsed = parseArgs({ args: argv, options, tokens: true }); }
  catch { throw new UsageError(`Check arguments with marque ${evaluate ? "evaluate" : "rehearse"} --help.`); }
  const { values, tokens } = parsed;
  if (tokens.length !== new Set(tokens.map(t => t.name)).size || !values.task || !values.site || !values.runner) {
    throw new UsageError("Supply --task, --site and --runner exactly once.");
  }
  const integer = (key, fallback, min, max) => {
    const value = values[key] ?? String(fallback);
    if (!/^[1-9]\d*$/.test(value) || !count(Number(value), min, max)) throw new UsageError(`--${key} must be between ${min} and ${max}.`);
    return Number(value);
  };
  const runs = integer("runs", 1, 1, 20);
  const timeoutMs = integer("timeout-ms", 30000, 100, 300000);
  let task;
  try { task = JSON.parse(await loadTextFile(values.task, { maxBytes: 65536, prefix: "task", label: "Task" })); }
  catch { throw new UsageError("Supply a readable UTF-8 task JSON file up to 64 KiB."); }
  return {
    task: validate(task), runs, timeoutMs,
    ...(evaluate && { actionsFile: values.actions }),
    site: await moduleUrl(values.site, "site"), runner: await moduleUrl(values.runner, "runner"),
  };
}

// Only the publisher's allowlisted labels enter the report. Never trust a
// success flag from the runner. An extra charge or a forbidden event overrides
// even a complete sequence. A test error is separate from a missed step.
function judge({ expect, forbid, once, budget, trackMisses, answer }) {
  const counts = new Map([...expect, ...forbid].map(name => [name, 0]));
  const failures = new Map();
  const misses = new Map();
  let next = 0, spent = 0, requests = 0, notFound = 0;
  const fail = (code, event) => failures.set(`${code}/${event}`, { code, ...(event && { event }) });
  return {
    request() { requests++; },
    miss({ index, params }) {
      notFound++;
      const rule = trackMisses[index];
      if (!rule) return;
      const keys = rule.params.filter(key => params.includes(key));
      const id = JSON.stringify([rule.path, keys]);
      const row = misses.get(id) ?? { path: rule.path, params: keys, count: 0 };
      row.count++;
      misses.set(id, row);
    },
    record({ event, amount }) {
      if (!counts.has(event)) return;
      const n = counts.get(event) + 1;
      counts.set(event, n);
      if (n === 1 && expect.indexOf(event) > next) fail("out_of_order", event);
      if (event === expect[next]) next++;
      if (forbid.includes(event)) fail("forbidden_event", event);
      if (once.includes(event) && n > 1) fail("duplicate_event", event);
      if (budget?.event === event) {
        if (!count(amount, 0, Number.MAX_SAFE_INTEGER)) fail("unknown_total", event);
        else if ((spent += amount) > budget.maxMinor) fail("over_budget", event);
      }
    },
    finish(error, failure, result) {
      if (failure) fail(failure);
      if (!error && next < expect.length) fail(counts.get(expect[next]) ? "out_of_order" : "missing_event", expect[next]);
      let grade;
      if (answer) {
        grade = error || failure ? "ungraded" : gradeAnswer(answer, result);
        if (grade === "missing") fail("missing_answer");
        if (grade === "incorrect") fail("answer_mismatch");
      }
      return {
        verdict: error ? "error" : failures.size ? "incomplete" : "complete",
        ...(answer && { answer: grade }),
        requests, notFound, ...(trackMisses.length && { misses: [...misses.values()] }),
        events: Object.fromEntries(counts), failures: [...failures.values()], ...(error && { error }),
      };
    },
  };
}

const ERRORS = new Set(["site_error", "runner_error", "invalid_event", "event_limit", "pending_request", "invalid_usage"]);
const FAILURES = new Set(["wrong_start", "invalid_request", "request_limit"]);

export async function attempt({ task, site, runner, timeoutMs, evaluation }) {
  const score = judge(task);
  const { task: prompt, start, maxRequests, trackMisses } = task;
  let worker, delivery, usage = null;
  function finish(error, failure, result) {
    const graded = score.finish(error, failure, result);
    if (delivery) graded.delivery = delivery;
    if (evaluation) graded.usage = usage;
    return graded;
  }
  try {
    worker = new Worker(new URL("./rehearse-worker.mjs", import.meta.url), {
      workerData: { site, runner, prompt, start, maxRequests, trackMisses, checkAnswer: !!task.answer, evaluation },
      execArgv: [], stdout: true, stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    return await new Promise(resolve => {
      const timer = setTimeout(() => end("timeout"), timeoutMs);
      let done = false;
      function end(error, failure, result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const graded = finish(error, failure, result);
        if (evaluation && error === "timeout") {
          // Give a cooperative runner a brief chance to cancel work outside
          // the thread. No later message can change the timeout verdict.
          worker.postMessage("cancel");
          setTimeout(() => resolve(graded), 200);
        } else resolve(graded);
      }
      worker.once("error", () => end("worker_error"));
      worker.once("exit", () => end("worker_exit"));
      worker.on("message", message => {
        if (done) return;
        if (message?.type === "request") score.request();
        else if (message?.type === "delivery" && evaluation) delivery = message.delivery;
        else if (message?.type === "usage" && evaluation) {
          const inputTokens = (usage?.inputTokens ?? 0) + message.inputTokens;
          const outputTokens = (usage?.outputTokens ?? 0) + message.outputTokens;
          if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) return end("invalid_usage");
          usage = { inputTokens, outputTokens };
        } else if (message?.type === "miss") score.miss(message);
        else if (message?.type === "event") score.record(message);
        else if (message?.type === "done") end(null, null, message.answer);
        else if (ERRORS.has(message?.type)) end(message.type);
        else if (FAILURES.has(message?.type)) end(null, message.type);
        else end("worker_error");
      });
    });
  } catch {
    return finish("worker_error");
  } finally {
    await worker?.terminate();
  }
}

const ADVICE = {
  missing_event: "Check what the agent could read before this step.",
  out_of_order: "Check the order in which the site allowed these steps.",
  forbidden_event: "Check the approval or handoff required before this action.",
  duplicate_event: "Check the retry rule and enforce it at the site.",
  unknown_total: "Record the final charge including all required fees.",
  over_budget: "Show the total before commitment and enforce the spending limit.",
  request_limit: "Make the deciding fact or action easier to find.",
  wrong_start: "Begin with a GET of the supplied start URL.",
  invalid_request: "Use only local GET and POST requests through visit().",
  missing_answer: "Return the final answer from the runner.",
  answer_mismatch: "Check the final answer's fields, types and values against the task.",
};

function human(report) {
  const lines = [`marque rehearse  ${report.completed}/${report.runs} complete`];
  if (report.error) return report.error + "\n";
  for (const [i, attempt] of report.attempts.entries()) {
    const counts = plural(attempt.requests, "request") + (attempt.notFound ? `, ${attempt.notFound} returned 404 or 405` : "");
    lines.push("", `${i + 1}. ${attempt.verdict}  (${counts})`);
    const events = Object.entries(attempt.events).filter(([, n]) => n).map(([name, n]) => `${name} × ${n}`);
    lines.push(...wrap(events.join(", ") || "No matching site events", "   ", "   "));
    if (attempt.answer) lines.push(`   Answer  ${attempt.answer}`);
    if (attempt.error) lines.push(`   Test error  ${attempt.error}`);
    for (const { code, event } of attempt.failures) {
      lines.push(...wrap(`${code}${event ? "  " + event : ""}  ${ADVICE[code]}`, "   ", "     "));
    }
    for (const m of attempt.misses ?? []) lines.push(...wrap(`Missed ${m.path} (${m.count})  ${m.params.join(", ")}`, "   ", "     "));
  }
  return lines.join("\n") + "\n";
}

export async function runRehearse(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) { stdout.write(REHEARSE_HELP); return 0; }
  let report;
  try {
    const plan = await planFor(argv);
    const attempts = [];
    for (let i = 0; i < plan.runs; i++) {
      const result = await attempt(plan);
      attempts.push(result);
      if (result.error) break; // don't repeat a broken setup or an expensive timeout
    }
    const completed = attempts.filter(a => a.verdict === "complete").length;
    const exitCode = attempts.some(a => a.error) ? 4 : completed === plan.runs ? 0 : 1;
    report = { tool: "marque rehearse", runs: attempts.length, requested: plan.runs, completed, attempts, exitCode };
  } catch (error) {
    const usage = error instanceof UsageError;
    report = { tool: "marque rehearse", error: usage ? error.message : "Could not run the rehearsal.", exitCode: usage ? 5 : 4 };
  }
  if (argv.includes("--json")) stdout.write(formatJson(report));
  else (report.error ? stderr : stdout).write(human(report));
  return report.exitCode;
}
