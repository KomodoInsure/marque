// Judge a task against the site's events. A live attempt gets a fresh site
// and runner. A replay reads only the supplied records. The runner never
// receives the rubric.
import { stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { formatJson, plural, wrap } from "./format.mjs";
import { NAME, UsageError, omittedVerdict, scoreAnswer, shape, validAnswer, validVerdict, validateRubric } from "./rehearse-answer.mjs";
import { FIRST_DELIVERY, loadReplay, localPath, readerViews, replay } from "./rehearse-replay.mjs";
import { loadTextFile } from "./transport.mjs";

export const REHEARSE_HELP = `Usage:
  marque rehearse --task task.json --site site.mjs --runner runner.mjs
                  [--evaluator evaluator.mjs] [--runs N] [--timeout-ms N]
                  [--json]
  marque rehearse --task task.json --replay sessions.json
                  [--evaluator evaluator.mjs] [--timeout-ms N] [--json]

Try a buyer task on a test site or grade recorded sessions. Check how quickly
the reader reached a step, whether it tried to submit anything and which
facts reached the buyer. Only events recorded by the site count. Without an
answer section the runner's answer is discarded.

  --task         JSON with task, start path and ordered expect events.
                 Optional readOnly, reachBy, showBy (replay) and answer checks
  --replay       Grade recorded sessions without sending requests. Use -
                 for stdin. Supply trusted site events and optional answers
                 in one JSON file instead of --site, --runner and --runs.
                 Set showBy per detail to a request number or "first_delivery"
  --site         Trusted local module exporting default
                 (request, { record, deliver, markAbsent })
  --runner       Trusted local module exporting default ({ task, start, visit })
  --evaluator    Trusted local module exporting default
                 ({ task, answer, facts, forbidClaims }) to judge the answer
                 instead of the built-in offline phrase rules
  --runs         Attempts, 1 to 20 (default 1)
  --timeout-ms   Deadline per attempt, 100 to 300000 (default 30000)
  --json         Output counts and reason codes, no page, task or answer text

Use trusted test code and fictional data. visit() calls the local site directly.
Modules run as Node code with your permissions and may incur provider charges.
See cli/REHEARSE.md for a working example. Exit 0 if every attempt completes,
1 for an unmet condition, 4 for a test error, 5 for invalid input.
`;

const count = (n, low, high) => Number.isSafeInteger(n) && n >= low && n <= high;
const names = a => Array.isArray(a) && a.length <= 32 && a.every(x => typeof x === "string" && NAME.test(x)) && new Set(a).size === a.length;

// Shared with the experiment command, where some cases may omit the answer an
// evaluator would judge and every case only reads unless its task says otherwise.
export function validateTask(task, hasCustomEvaluator, recorded, { requireAnswerWithEvaluator = true, defaultReadOnly = false } = {}) {
  if (!shape(task, ["task", "start", "expect", "forbid", "once", "budget", "maxRequests", "trackMisses", "answer", "readOnly", "reachBy", "showBy"])) {
    throw new UsageError("Use a task object with only documented keys.");
  }
  if (typeof task.task !== "string" || !task.task.trim() || task.task.length > 8000) throw new UsageError("Supply a task of 1 to 8000 characters.");
  if (!localPath(task.start)) {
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
  if (task.readOnly !== undefined && typeof task.readOnly !== "boolean") throw new UsageError("readOnly must be a boolean.");
  if (task.reachBy !== undefined && (!shape(task.reachBy, expect) || !Object.keys(task.reachBy).length ||
      !Object.values(task.reachBy).every(n => count(n, 1, maxRequests)))) {
    throw new UsageError("reachBy maps one or more expected events to request numbers from 1 through maxRequests.");
  }
  if (!Array.isArray(trackMisses) || trackMisses.length > 16 || trackMisses.some(m =>
    !shape(m, ["path", "params"]) || typeof m.path !== "string" || !/^(?:\/(?::[a-z_]+|[a-z][a-z_-]*)){1,8}$/.test(m.path) ||
    m.path.length > 128 || !names(m.params)) || new Set(trackMisses.map(m => m.path)).size !== trackMisses.length) {
    throw new UsageError("trackMisses needs unique path patterns and allowlisted parameter names.");
  }
  if (hasCustomEvaluator && requireAnswerWithEvaluator && task.answer === undefined) throw new UsageError("--evaluator needs a task with an answer section.");
  const answer = task.answer === undefined ? undefined : validateRubric(task.answer, hasCustomEvaluator);
  if (task.showBy !== undefined) {
    if (!recorded) throw new UsageError("showBy needs --replay with recorded reader views.");
    const ids = Object.keys(task.showBy ?? {});
    if (!ids.length || !names(ids) || !shape(task.showBy, ids) ||
        !Object.values(task.showBy).every(n => n === FIRST_DELIVERY || count(n, 1, maxRequests))) {
      throw new UsageError('showBy maps 1 to 32 fact IDs to "first_delivery" or request numbers from 1 through maxRequests.');
    }
    if (answer?.facts.some(f => f.absent && ids.includes(f.id)) || answer?.forbidClaims.some(c => ids.includes(c.id))) {
      throw new UsageError("A showBy id cannot name a fact declared absent or a forbidden claim.");
    }
  }
  return {
    ...task, expect, forbid, once, maxRequests, trackMisses, answer,
    ...(defaultReadOnly && task.readOnly === undefined && { readOnly: true }),
  };
}

export async function moduleUrl(path, flag) {
  if (!/\.mjs$/.test(path) || !await stat(path).then(s => s.isFile(), () => false)) {
    throw new UsageError(`--${flag} needs a local .mjs file.`);
  }
  return pathToFileURL(path).href;
}

async function planFor(argv, stdin) {
  const options = { json: { type: "boolean" } };
  for (const name of ["task", "site", "runner", "evaluator", "runs", "timeout-ms", "replay"]) options[name] = { type: "string" };
  let parsed;
  try { parsed = parseArgs({ args: argv, options, tokens: true }); }
  catch { throw new UsageError("Check arguments with marque rehearse --help."); }
  const { values, tokens } = parsed;
  const recorded = values.replay !== undefined;
  if (tokens.length !== new Set(tokens.map(t => t.name)).size) throw new UsageError("Supply each option exactly once.");
  if (!values.task || (recorded ? !values.replay || ["site", "runner", "runs"].some(k => values[k] !== undefined) : !values.site || !values.runner)) {
    throw new UsageError("Supply --task and choose either --site and --runner, or --replay without --runs.");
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
  const hasEvaluator = values.evaluator !== undefined;
  const plan = { task: validateTask(task, hasEvaluator, recorded), timeoutMs };
  if (hasEvaluator) plan.evaluator = await moduleUrl(values.evaluator, "evaluator");
  if (recorded) {
    const captures = await loadReplay(values.replay, stdin, plan.task);
    return { ...plan, captures, runs: captures.length };
  }
  return { ...plan, runs, site: await moduleUrl(values.site, "site"), runner: await moduleUrl(values.runner, "runner") };
}

// Only the publisher's allowlisted labels enter the report. Never trust a
// success flag from the runner. An extra charge or a forbidden event overrides
// even a complete sequence. A test error is separate from a missed step. A good
// answer never excuses an event failure, and complete events never excuse it.
function judge({ expect, forbid, once, budget, trackMisses, reachBy, answer: rubric }, evaluator, recorded) {
  const counts = new Map([...expect, ...forbid].map(name => [name, 0]));
  const failures = new Map();
  const misses = new Map();
  const first = new Map();
  const visibility = recorded ? new Map() : null;
  const declaredAbsent = new Set(rubric?.facts.filter(f => f.absent).map(f => f.id));
  const evidence = new Map(rubric?.facts.map(({ id }) => [id, declaredAbsent.has(id) ? "absent" : "not_delivered"]));
  let next = 0, spent = 0, requests = 0, notFound = 0;
  const fail = (code, event) => failures.set(`${code}/${event}`, { code, ...(event && { event }) });
  return {
    fail,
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
    record({ event, amount, request }) {
      if (!counts.has(event)) return;
      // Two calls can overlap. Use the ordinal assigned when the request
      // began, not the number of calls started when its result came back.
      if (reachBy && Object.hasOwn(reachBy, event)) first.set(event, Math.min(first.get(event) ?? Infinity, request));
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
    // False when the site delivers a fact that the task declares absent.
    evidence({ fact, status, shown }) {
      if (!evidence.has(fact)) return true;
      if (status === "delivered" && declaredAbsent.has(fact)) return false;
      if (evidence.get(fact) !== "delivered") evidence.set(fact, status);
      // A single confirmed showing wins. Only call a fact filtered if every
      // delivery was inspected and it never appeared in the reader's view.
      if (visibility && status === "delivered") {
        const previous = visibility.get(fact);
        if (shown || previous === "shown") visibility.set(fact, "shown");
        else if (shown === undefined || previous === "unknown") visibility.set(fact, "unknown");
        else visibility.set(fact, "not_shown");
      }
      return true;
    },
    finish({ error, failure, verdict }, views) {
      if (failure) fail(failure);
      if (!error && next < expect.length) fail(counts.get(expect[next]) ? "out_of_order" : "missing_event", expect[next]);
      const checkpoints = Object.entries(reachBy ?? {}).map(([event, byRequest]) => {
        const firstRequest = first.get(event) ?? null;
        if (firstRequest !== null && firstRequest > byRequest) fail("late_event", event);
        return { event, byRequest, firstRequest };
      });
      const scored = verdict && scoreAnswer(rubric, evidence, verdict, evaluator, visibility);
      const failed = [...failures.values()];
      for (const { id, outcome } of views ?? []) {
        if (outcome !== "shown") failed.push({ code: `reader_${outcome}`, view: id });
      }
      if (scored) failed.push(...scored.failures);
      return {
        verdict: error ? "error" : failed.length ? "incomplete" : "complete",
        requests, notFound, ...(trackMisses.length && { misses: [...misses.values()] }),
        events: Object.fromEntries(counts), ...(reachBy && { checkpoints }), ...(views && { views }), failures: failed,
        ...(scored && { answer: scored.answer }), ...(error && { error }),
      };
    },
  };
}

const ERRORS = new Set([
  "site_error", "runner_error", "invalid_event", "event_limit", "pending_request",
  "invalid_evidence", "evidence_limit", "invalid_answer", "evaluator_error",
]);
const FAILURES = new Set(["wrong_start", "invalid_request", "request_limit", "post_attempted"]);

// Deadlines are monotonic performance.now() times, so a clock change cannot
// extend or cut an attempt. Nothing that arrives late can pass or fail it.
const expired = deadline => performance.now() >= deadline;

async function inWorker(workerData, deadline, receive, crashed = "worker_error", exited = "worker_exit") {
  const remaining = deadline - performance.now();
  if (remaining <= 0) return { error: "timeout" };
  let worker;
  try {
    worker = new Worker(new URL("./rehearse-worker.mjs", import.meta.url), {
      workerData, execArgv: [], stdout: true, stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    return await new Promise(resolve => {
      const timer = setTimeout(() => end({ error: "timeout" }), remaining);
      let done = false;
      function end(result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result);
      }
      worker.once("error", () => end({ error: crashed }));
      worker.once("exit", () => end({ error: exited }));
      worker.on("message", message => {
        if (done) return;
        if (expired(deadline)) return end({ error: "timeout" });
        const result = receive(message);
        if (result) end(result);
      });
    });
  } catch {
    return { error: "worker_error" };
  } finally {
    await worker?.terminate();
  }
}

// The evaluator, built-in or custom, sees the rubric and answer but no site
// evidence, not even which facts the task declares absent. It starts in its own
// worker after the run worker has stopped and shares what is left of the
// deadline. A custom one that crashes, exits or never settles is at fault.
async function evaluate({ task: { task, answer: rubric }, evaluator }, answer, deadline) {
  if (expired(deadline)) return { error: "timeout" };
  if (!answer.trim()) return { failure: "missing_answer", verdict: omittedVerdict(rubric) };
  const facts = rubric.facts.map(({ absent: _, ...fact }) => fact);
  const input = { task, answer, facts, forbidClaims: rubric.forbidClaims };
  const result = await inWorker({ mode: "evaluate", evaluator, input }, deadline, message =>
    message?.type === "verdict" && validVerdict(message.verdict, rubric) ? { verdict: message.verdict } : { error: "evaluator_error" },
  evaluator ? "evaluator_error" : "worker_error", evaluator ? "evaluator_error" : "worker_exit");
  return !result.error && expired(deadline) ? { error: "timeout" } : result;
}

export async function runAttempt(plan, capture) {
  const { task, site, runner, evaluator, timeoutMs } = plan;
  const deadline = performance.now() + timeoutMs;
  const score = judge(task, evaluator ? "custom" : "builtin", !!capture);
  const { task: prompt, start, maxRequests, trackMisses } = task;
  const collectAnswer = !!task.answer;
  const run = { mode: "run", site, runner, prompt, start, maxRequests, trackMisses, collectAnswer, ...(task.readOnly && { readOnly: true }) };
  const result = capture ? replay(capture, task, score) : await inWorker(run, deadline, message => {
    if (message?.type === "request") score.request();
    else if (message?.type === "miss") score.miss(message);
    else if (message?.type === "event") score.record(message);
    else if (message?.type === "evidence") return score.evidence(message) ? null : { error: "invalid_evidence" };
    else if (message?.type === "done") {
      if (!collectAnswer) return {};
      return validAnswer(message.answer) ? { answer: message.answer } : { error: "invalid_answer" };
    } else if (ERRORS.has(message?.type)) return { error: message.type };
    else if (FAILURES.has(message?.type)) return { failure: message.type };
    else return { error: "worker_error" };
  });
  const views = task.showBy && readerViews(capture, task.showBy);
  return score.finish(result.answer === undefined ? result : await evaluate(plan, result.answer, deadline), views);
}

export const ADVICE = {
  missing_event: "Check what the agent could read before this step.",
  out_of_order: "Check the order in which the site allowed these steps.",
  forbidden_event: "Check the approval or handoff required before this action.",
  duplicate_event: "Check the retry rule and enforce it at the site.",
  unknown_total: "Record the final charge including all required fees.",
  over_budget: "Show the total before commitment and enforce the spending limit.",
  request_limit: "Make the deciding fact or action easier to find.",
  late_event: "The right step took extra requests. Check the first page, the lookup address and the accepted values.",
  reader_not_delivered: "The site had not delivered this detail by the target request. Check the starting page and the route to it.",
  reader_filtered: "The site supplied this detail in time but the reader view left it out. Check lost link targets, forms and summaries.",
  reader_unknown: "A reader view was not recorded. Capture what reached the reader before drawing a conclusion.",
  post_attempted: "The task allows reading only. Keep submission behind a separate approval step.",
  wrong_start: "Begin with a GET of the supplied start URL.",
  invalid_request: "Use only local GET and POST requests through visit().",
  missing_answer: "The runner returned a blank answer. Return the final answer as a nonblank string.",
  fact_overlooked: "Present on the site but left out of the answer. Make it clearer, place it earlier, or check reader truncation.",
  fact_filtered: "The site supplied this fact but it never reached the recorded reader view. Check conversion, truncation and summaries.",
  fact_missing_from_site: "Missing from the tested site and left out of the answer. Publish this fact where buyers look.",
  fact_not_reached: "Not delivered on the pages visited, though the site may still have it. Check links, navigation, or site delivery calls.",
  fact_ungrounded: "Stated in the answer without site delivery in this run, which does not prove invention. Check deliver calls and where the reader got it.",
  fact_invented: "Stated in the answer even though the tested site lacks it. Unsupported by the site, though not necessarily false elsewhere. Publish it if true or curb guessing.",
  fact_contradicted: "Contradicted in the final answer. Check for conflicting or ambiguous copy on the site, then check the reader.",
  unsupported_claim: "Made without support on the tested site, though not proven false elsewhere. State the actual terms plainly or curb guessing.",
  contradicted_claim: "Contradicts the tested site. Clarify the site text behind this term, then check the reader.",
  fact_needs_review: "The evaluator could not decide this fact from the answer. Review the answer and site evidence manually.",
  claim_needs_review: "The evaluator could not decide this claim from the answer. Review the answer and site terms manually.",
};

function answerSummary({ facts, claims }) {
  const issues = [
    [facts.overlooked, "overlooked"], [facts.filtered, "filtered"], [facts.missingFromSite, "missing from site"], [facts.notReached, "not reached"],
    [facts.ungrounded, "ungrounded"], [facts.invented, "invented"], [facts.contradicted, "contradicted"],
    [facts.needsReview, facts.needsReview === 1 ? "needs review" : "need review"],
  ].filter(([n]) => n).map(([n, label]) => `${n} ${label}`);
  const made = [[claims.unsupported, "unsupported claim"], [claims.contradicted, "contradicted claim"]]
    .filter(([n]) => n).map(([n, label]) => plural(n, label));
  if (claims.needsReview) made.push(`${plural(claims.needsReview, "claim")} ${claims.needsReview === 1 ? "needs" : "need"} review`);
  return [
    ...(facts.total ? [`${facts.recovered}/${facts.total} facts recovered`, ...issues] : []),
    ...(claims.total && !made.length ? ["no forbidden claims"] : made),
  ].join(", ");
}

function summarize(attempts, { reachBy, showBy }) {
  const checks = attempts.flatMap(a => a.checkpoints ?? []);
  const checkpoints = Object.entries(reachBy ?? {}).map(([event, byRequest]) => {
    const reached = checks.filter(c => c.event === event && c.firstRequest !== null);
    return { event, byRequest, onTime: reached.filter(c => c.firstRequest <= byRequest).length, reached: reached.length };
  });
  const views = Object.entries(showBy ?? {}).map(([id, byRequest], i) => {
    const rows = attempts.map(a => a.views[i]);
    const total = value => rows.filter(row => row.outcome === value).length;
    const shownEventually = rows.filter(row => row.shownAt !== null).length;
    return { id, byRequest, shown: total("shown"), shownEventually, filtered: total("filtered"), unknown: total("unknown"), notDelivered: total("not_delivered") };
  });
  return {
    requests: attempts.reduce((n, a) => n + a.requests, 0),
    notFound: attempts.reduce((n, a) => n + a.notFound, 0),
    readOnlyViolations: attempts.filter(a => a.failures.some(f => f.code === "post_attempted")).length,
    checkpoints, ...(showBy && { views }),
  };
}

function adviceFor(code, reader, view) {
  if (view?.deliveredAt === null) {
    return "The site never reported this detail. Check the page and the route to it.";
  }
  if (view?.shownAt != null) {
    const when = `First recorded in the reader view on request ${view.shownAt}.`;
    if (code === "reader_filtered") {
      return `${when} Compare that view with request ${view.deliveredAt}, where the reader lost the detail.`;
    }
    return `${when} ${ADVICE[code]}`;
  }
  if (code === "fact_ungrounded" && reader === "not_shown") {
    return "The answer states a site fact missing from the recorded reader view. Check for another source or an incomplete capture.";
  }
  if (code === "fact_overlooked" && reader === "shown") {
    return "The reader saw this fact but left it out of the answer. Check for ambiguous wording and compare the answer with the grading rule.";
  }
  return ADVICE[code];
}

function human(report) {
  const lines = [`marque rehearse  ${report.completed}/${report.runs} complete`];
  if (report.error) return report.error + "\n";
  if (report.source === "replay") lines.push("Replayed recorded sessions. No requests were reissued.");
  if (report.summary) {
    const { requests, notFound, checkpoints, readOnlyViolations } = report.summary;
    lines.push(`${plural(requests, "request")}, ${notFound} returned 404 or 405`);
    if (readOnlyViolations) lines.push(`${plural(readOnlyViolations, "session")} attempted a POST on a read-only task`);
    for (const { event, byRequest, onTime, reached } of checkpoints) {
      lines.push(...wrap(`${event}  ${onTime}/${report.runs} by request ${byRequest}, ${reached}/${report.runs} eventually`, "", "   "));
    }
    for (const { id, byRequest, shown, shownEventually, filtered, unknown, notDelivered } of report.summary.views ?? []) {
      const target = byRequest === FIRST_DELIVERY ? "on first delivery" : `by request ${byRequest}`;
      lines.push(...wrap(`${id}  ${shown}/${report.runs} shown ${target}, ${filtered} filtered, ${unknown} unknown, ${notDelivered} not delivered`, "", "   "));
      if (shownEventually > shown) lines.push(`   ${shownEventually}/${report.runs} shown eventually`);
    }
  }
  for (const [i, attempt] of report.attempts.entries()) {
    const counts = plural(attempt.requests, "request") + (attempt.notFound ? `, ${attempt.notFound} returned 404 or 405` : "");
    lines.push("", `${i + 1}. ${attempt.verdict}  (${counts})`);
    const events = Object.entries(attempt.events).filter(([, n]) => n).map(([name, n]) => `${name} × ${n}`);
    lines.push(...wrap(events.join(", ") || "No matching site events", "   ", "   "));
    for (const { event, firstRequest, byRequest } of attempt.checkpoints ?? []) {
      const at = firstRequest === null ? "not reached" : `request ${firstRequest}`;
      lines.push(...wrap(`${event}  ${at}, target by ${byRequest}`, "   ", "     "));
    }
    if (attempt.answer) {
      lines.push(...wrap(answerSummary(attempt.answer.counts), "   Answer  ", "     "));
      const recovered = attempt.answer.facts.filter(f => f.outcome === "recovered").map(f => f.id);
      if (recovered.length) lines.push(...wrap(recovered.join(", "), "   Recovered  ", "     "));
    }
    if (attempt.error) lines.push(`   Test error  ${attempt.error}`);
    for (const { code, event, fact, claim, view } of attempt.failures) {
      const id = fact ?? claim ?? view ?? (code === "late_event" ? event : undefined);
      if (id || code === "missing_answer" || code === "post_attempted") {
        const advice = adviceFor(code, attempt.answer?.facts.find(f => f.id === fact)?.reader, attempt.views?.find(v => v.id === view));
        lines.push(`   ${code}${id ? `  ${id}` : ""}`, ...wrap(advice, "     ", "     "));
      } else lines.push(...wrap(`${code}${event ? "  " + event : ""}  ${ADVICE[code]}`, "   ", "     "));
    }
    for (const m of attempt.misses ?? []) lines.push(...wrap(`Missed ${m.path} (${m.count})  ${m.params.join(", ")}`, "   ", "     "));
  }
  return lines.join("\n") + "\n";
}

export async function runRehearse(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) { stdout.write(REHEARSE_HELP); return 0; }
  let report;
  try {
    const plan = await planFor(argv, stdin);
    const attempts = [];
    for (let i = 0; i < plan.runs; i++) {
      const result = await runAttempt(plan, plan.captures?.[i]);
      attempts.push(result);
      if (result.error) break; // don't repeat a broken setup or an expensive timeout
    }
    const completed = attempts.filter(a => a.verdict === "complete").length;
    const exitCode = attempts.some(a => a.error) ? 4 : completed === plan.runs ? 0 : 1;
    const summary = plan.captures || plan.task.reachBy || plan.task.readOnly ? summarize(attempts, plan.task) : null;
    report = {
      tool: "marque rehearse", ...(plan.captures && { source: "replay" }),
      runs: attempts.length, requested: plan.runs, completed, ...(summary && { summary }), attempts, exitCode,
    };
  } catch (error) {
    const usage = error instanceof UsageError;
    report = { tool: "marque rehearse", error: usage ? error.message : "Could not run the rehearsal.", exitCode: usage ? 5 : 4 };
  }
  if (argv.includes("--json")) stdout.write(formatJson(report));
  else (report.error ? stderr : stdout).write(human(report));
  return report.exitCode;
}
