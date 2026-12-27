// Compare two versions of a site on the same buyer tasks. Every control
// attempt is paired with a candidate attempt for the same case, reader and
// run. The plan fixes the decision rule before any result is seen.
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { formatDryRunReport, formatHuman, scoreExperiment } from "./experiment-score.mjs";
import { formatJson } from "./format.mjs";
import { NAME, UsageError, shape } from "./rehearse-answer.mjs";
import { validateReplayAttempt } from "./rehearse-replay.mjs";
import { moduleUrl, runAttempt, validateTask } from "./rehearse.mjs";
import { loadTextFile, readTextStream } from "./transport.mjs";

export const EXPERIMENT_HELP = `Usage:
  marque experiment --demo [--dry-run] [--json]
  marque experiment --plan plan.json --replay pairs.json
                    [--evaluator evaluator.mjs] [--timeout-ms N]
                    [--dry-run] [--json]
  marque experiment --plan plan.json --control control.mjs
                    --candidate candidate.mjs --runner reader=runner.mjs ...
                    [--evaluator evaluator.mjs] [--timeout-ms N]
                    [--dry-run] [--json]
  marque experiment --plan plan.json --dry-run [--json]

Compare a control site with a candidate on the same buyer tasks. Each case,
reader and run gives one pair of attempts. The plan sets the net wins needed
and the losses allowed before any result is seen.

  --demo         Replay four fictional pairs offline with the included plan
  --plan         JSON with control and candidate names, readers, cases of
                 { id, task, optional mustPass }, minNetWins and optional
                 runs (default 1) and maxLosses (default 0). At most 100
                 pairs. Tasks are read-only unless readOnly is false
  --replay       Grade recorded pairs without sending requests. Use - for
                 stdin. The file holds control, candidate and every planned
                 pair as { case, reader, run, control, candidate }
  --control      Trusted local site module for the control
  --candidate    Trusted local site module for the candidate
  --runner       Trusted local runner module as reader=file.mjs, once for each
                 reader in the plan. With one reader, --runner file.mjs works
  --evaluator    Trusted local module to judge answers instead of the built-in
                 offline phrase rules. Needs a case with an answer section
  --timeout-ms   Deadline per attempt, 100 to 300000 (default 30000)
  --dry-run      Validate the inputs and show the schedule. Runs no modules
  --json         Output counts and reason codes, no page, task or answer text

Use trusted test code and fictional data. Modules run as Node code with your
permissions and may incur provider charges. Use --dry-run to validate inputs.
The first test error stops the experiment without a decision.
See cli/EXPERIMENT.md for a working example. Task, site and runner formats
match marque rehearse (see cli/REHEARSE.md).

Exit 0 to prefer the candidate or if a dry run is valid, 1 to keep the control,
block the candidate or review it first, 4 for a test error, 5 for invalid input.
`;

const ARMS = ["control", "candidate"];
const MAX_PAIRS = 100;
const count = (n, low, high) => Number.isSafeInteger(n) && n >= low && n <= high;
const isName = x => typeof x === "string" && NAME.test(x);
const list = (a, max) => Array.isArray(a) && a.length >= 1 && a.length <= max;
const distinct = a => new Set(a).size === a.length;
const pairKey = (caseId, reader, run) => `${caseId}/${reader}/${run}`;

function parseOptions(argv) {
  const options = {
    demo: { type: "boolean" }, "dry-run": { type: "boolean" }, json: { type: "boolean" },
    runner: { type: "string", multiple: true },
  };
  for (const name of ["plan", "replay", "control", "candidate", "evaluator", "timeout-ms"]) options[name] = { type: "string" };
  let parsed;
  try { parsed = parseArgs({ args: argv, options, tokens: true }); }
  catch { throw new UsageError("Check arguments with marque experiment --help."); }
  const { values, tokens } = parsed;
  if (!distinct(tokens.filter(t => t.kind === "option" && t.name !== "runner").map(t => t.name))) {
    throw new UsageError("Supply each option except --runner only once.");
  }
  if (values.demo) {
    if (Object.keys(values).some(key => !["demo", "dry-run", "json"].includes(key))) {
      throw new UsageError("Use --demo alone or with --dry-run and --json.");
    }
    values.plan = fileURLToPath(new URL("./example-plan.json", import.meta.url));
    values.replay = fileURLToPath(new URL("./example-pairs.json", import.meta.url));
  }
  if (!values.plan) throw new UsageError("Supply --plan with a plan JSON file.");
  const timeout = values["timeout-ms"] ?? "30000";
  if (!/^[1-9]\d*$/.test(timeout) || !count(Number(timeout), 100, 300000)) {
    throw new UsageError("--timeout-ms must be between 100 and 300000.");
  }
  return { values, source: sourceFor(values), timeoutMs: Number(timeout), isDryRun: !!values["dry-run"] };
}

// Never execute anything by default. Either name the recording or name every
// live module. A dry run may also check a plan on its own.
function sourceFor({ replay, control, candidate, runner, "dry-run": isDryRun }) {
  const hasAnyLive = [control, candidate, runner].some(v => v !== undefined);
  if (replay !== undefined) {
    if (hasAnyLive) throw new UsageError("Choose either --replay or --control, --candidate and --runner.");
    if (!replay) throw new UsageError("--replay needs a file, or - for stdin.");
    return "replay";
  }
  if (hasAnyLive) {
    if (!control || !candidate || !runner) throw new UsageError("A live experiment needs --control, --candidate and --runner.");
    return "live";
  }
  if (isDryRun) return "plan";
  throw new UsageError("Choose --replay, or --control, --candidate and --runner. Use --dry-run to check only the plan.");
}

async function loadPlan(path, { hasEvaluator, allowShowBy }) {
  let raw;
  try { raw = JSON.parse(await loadTextFile(path, { maxBytes: 1024 * 1024, prefix: "plan", label: "Plan" })); }
  catch { throw new UsageError("Supply a readable UTF-8 plan JSON file up to 1 MiB."); }
  if (!shape(raw, ["control", "candidate", "readers", "cases", "runs", "minNetWins", "maxLosses"])) {
    throw new UsageError("Use a plan object with only documented keys.");
  }
  const { control, candidate, readers, cases, runs = 1, minNetWins, maxLosses = 0 } = raw;
  if (!isName(control) || !isName(candidate) || control === candidate) {
    throw new UsageError("Plan needs distinct control and candidate names of lowercase letters, digits and underscores.");
  }
  if (!list(readers, 8) || !readers.every(isName) || !distinct(readers)) throw new UsageError("Plan needs 1 to 8 distinct reader names.");
  if (!list(cases, 32) || !cases.every(c => shape(c, ["id", "task", "mustPass"]) && isName(c.id) &&
      (c.mustPass === undefined || typeof c.mustPass === "boolean")) || !distinct(cases.map(c => c.id))) {
    throw new UsageError("Plan needs 1 to 32 cases, each with a distinct id, a task and optional boolean mustPass.");
  }
  if (!count(runs, 1, 20)) throw new UsageError("Plan runs must be an integer between 1 and 20.");
  const planned = cases.length * readers.length * runs;
  if (planned > MAX_PAIRS) throw new UsageError(`Plan has ${planned} pairs. Use at most ${MAX_PAIRS} across cases, readers and runs.`);
  if (!count(minNetWins, 1, planned)) throw new UsageError(`Plan needs an integer minNetWins between 1 and ${planned}, the number of pairs.`);
  if (!count(maxLosses, 0, planned)) throw new UsageError(`Plan maxLosses must be an integer between 0 and ${planned}, the number of pairs.`);
  const tasks = new Map(cases.map(({ id, task }) => {
    try {
      return [id, validateTask(task, hasEvaluator, allowShowBy, { requireAnswerWithEvaluator: false, defaultReadOnly: true })];
    } catch (error) {
      if (error instanceof UsageError) throw new UsageError(`Case ${id}: ${error.message}`);
      throw error;
    }
  }));
  const requiredCases = cases.filter(c => c.mustPass === true).map(c => c.id);
  if (hasEvaluator && ![...tasks.values()].some(task => task.answer)) {
    throw new UsageError("--evaluator needs at least one case with an answer section.");
  }
  return { control, candidate, readers, cases: [...tasks.keys()], requiredCases, runs, minNetWins, maxLosses, planned, tasks };
}

function runnersByReader(entries, readers) {
  const runners = new Map();
  for (const entry of entries) {
    const eq = entry.indexOf("=");
    if (eq < 0) {
      if (!entry || readers.length !== 1 || entries.length !== 1) {
        throw new UsageError("Use --runner reader=file.mjs. A bare file works only when the plan has one reader.");
      }
      runners.set(readers[0], entry);
      continue;
    }
    const id = entry.slice(0, eq), file = entry.slice(eq + 1);
    if (!readers.includes(id) || runners.has(id) || !file) {
      throw new UsageError("Each --runner reader=file.mjs needs a file and a reader from the plan, used once.");
    }
    runners.set(id, file);
  }
  if (runners.size !== readers.length) throw new UsageError("Supply one --runner for every reader in the plan.");
  return runners;
}

// Check that every module exists without importing any of them.
async function liveModules(values, readers) {
  const files = runnersByReader(values.runner, readers);
  const sites = { control: await moduleUrl(values.control, "control"), candidate: await moduleUrl(values.candidate, "candidate") };
  const runners = new Map();
  for (const reader of readers) runners.set(reader, await moduleUrl(files.get(reader), "runner"));
  return { sites, runners };
}

// A recording must hold exactly the planned pairs. Validate them all before
// starting an evaluator, so a missing or repeated pair cannot shift the result.
async function loadPairs(path, stdin, plan) {
  const options = { maxBytes: 16 * 1024 * 1024, prefix: "replay", label: "Replay" };
  let file;
  try { file = JSON.parse(await (path === "-" ? readTextStream(stdin, options) : loadTextFile(path, options))); }
  catch { throw new UsageError("Supply a readable UTF-8 replay JSON file up to 16 MiB, or use --replay - for stdin."); }
  if (!shape(file, ["control", "candidate", "pairs"])) throw new UsageError("Replay needs an object with only control, candidate and pairs.");
  if (file.control !== plan.control || file.candidate !== plan.candidate) {
    throw new UsageError("Replay control and candidate must match the plan.");
  }
  if (!Array.isArray(file.pairs) || file.pairs.length !== plan.planned) {
    throw new UsageError(`Replay needs exactly the ${plan.planned} planned pairs.`);
  }
  const pairs = new Map();
  for (const [i, pair] of file.pairs.entries()) {
    if (!shape(pair, ["case", "reader", "run", ...ARMS]) || !plan.tasks.has(pair.case) ||
        !plan.readers.includes(pair.reader) || !count(pair.run, 1, plan.runs)) {
      throw new UsageError(`Replay pair ${i + 1} needs a planned case, reader and run, with control and candidate attempts.`);
    }
    const key = pairKey(pair.case, pair.reader, pair.run);
    const label = `Replay pair ${pair.case}/${pair.reader} run ${pair.run}`;
    if (pairs.has(key)) throw new UsageError(`${label} appears more than once.`);
    for (const arm of ARMS) validateReplayAttempt(pair[arm], plan.tasks.get(pair.case), `${label} ${arm}`);
    pairs.set(key, pair);
  }
  return pairs;
}

// Alternate which version goes first, so that neither always gains from a
// warm cache or suffers from a provider that slows down over time.
function scheduleFor({ cases, readers, runs }) {
  const schedule = [];
  for (const [c, caseId] of cases.entries()) {
    for (const [r, reader] of readers.entries()) {
      for (let run = 0; run < runs; run++) {
        schedule.push({ case: caseId, reader, run: run + 1, firstArm: ARMS[(c + r + run) % 2] });
      }
    }
  }
  return schedule;
}

async function experiment(argv, stdin) {
  const { values, source, timeoutMs, isDryRun } = parseOptions(argv);
  const hasEvaluator = values.evaluator !== undefined;
  const plan = await loadPlan(values.plan, { hasEvaluator, allowShowBy: source !== "live" });
  const evaluator = hasEvaluator ? await moduleUrl(values.evaluator, "evaluator") : undefined;
  const live = source === "live" ? await liveModules(values, plan.readers) : null;
  const pairs = source === "replay" ? await loadPairs(values.replay, stdin, plan) : null;
  const schedule = scheduleFor(plan);
  const { control, candidate, readers, cases, requiredCases, runs, minNetWins, maxLosses, planned, tasks } = plan;
  const setup = { source, control, candidate, readers, cases, requiredCases, runs, minNetWins, maxLosses };
  if (isDryRun) return formatDryRunReport({ ...setup, schedule });

  const results = [];
  for (const { case: caseId, reader, run, firstArm } of schedule) {
    const task = tasks.get(caseId);
    const pair = pairs?.get(pairKey(caseId, reader, run));
    const attempts = {};
    for (const arm of firstArm === "control" ? ARMS : ARMS.toReversed()) {
      const modules = live && { site: live.sites[arm], runner: live.runners.get(reader) };
      const result = await runAttempt({ task, ...modules, evaluator, timeoutMs }, pair?.[arm]);
      // A partial comparison is not evidence. Stop without a decision, and
      // don't repeat a broken setup or an expensive timeout.
      if (result.error) {
        return {
          tool: "marque experiment", source, control, candidate, planned,
          error: `Stopped on worker error (${result.error}) during ${caseId} / ${reader} run ${run} (${arm}).`,
          failure: { case: caseId, reader, run, arm, variant: plan[arm], error: result.error },
          exitCode: 4,
        };
      }
      attempts[arm] = result;
    }
    results.push({ case: caseId, reader, run, control: attempts.control, candidate: attempts.candidate });
  }
  return scoreExperiment({ ...setup, results });
}

export async function runExperiment(argv, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) { stdout.write(EXPERIMENT_HELP); return 0; }
  let report;
  try {
    report = await experiment(argv, stdin);
  } catch (error) {
    const usage = error instanceof UsageError;
    report = { tool: "marque experiment", error: usage ? error.message : "Could not run the experiment.", exitCode: usage ? 5 : 4 };
  }
  if (argv.includes("--json")) stdout.write(formatJson(report));
  else (report.error ? stderr : stdout).write(formatHuman(report));
  return report.exitCode;
}
