import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { GUARDRAIL_CODES } from "../cli/experiment-score.mjs";
import { runExperiment } from "../cli/experiment.mjs";
import { runRehearse } from "../cli/rehearse.mjs";

const dir = await mkdtemp(join(tmpdir(), "marque-CANARY-"));
after(() => rm(dir, { recursive: true, force: true }));
let serial = 0;
const file = async (value, ext = "json") => {
  const path = join(dir, `CANARY private ${++serial}.${ext}`);
  await writeFile(path, ext === "json" ? JSON.stringify(value) : value);
  return path;
};

// Every run through these helpers checks privacy, line width, the output
// channel and the absence of claims beyond the tested pairs.
const LEAK = /CANARY|https?:|file:|rehearse\.example|14 days|\.mjs:\d/;
const OVERCLAIM = /significan|statistic|confiden|p-value|\d%|guarantee|universal|\balways\b|proven(?! false)|\b(?:all|every) (?:agents?|buyers?|users?|sites?|models?)\b/i;
const execute = async (args, input) => {
  let out = "", err = "";
  const code = await runExperiment(args, {
    stdin: Readable.from([input ?? ""]), stdout: { write: s => out += s }, stderr: { write: s => err += s },
  });
  assert.doesNotMatch(out + err, LEAK);
  assert.equal((out + err).includes(dir), false);
  return { code, out, err };
};
const json = async (args, input) => {
  const { code, out, err } = await execute([...args, "--json"], input);
  assert.equal(err, "");
  const report = JSON.parse(out);
  assert.equal(report.exitCode, code);
  assert.equal(report.tool, "marque experiment");
  return report;
};
const human = async (args, input) => {
  const { code, out, err } = await execute(args, input);
  const text = out + err;
  assert.equal(code >= 4 ? out : err, "", "errors go to stderr and reports to stdout");
  for (const line of text.split("\n")) assert.ok(line.length <= 80, `${line.length} characters: ${line}`);
  assert.doesNotMatch(text, OVERCLAIM);
  assert.doesNotMatch(text, /undefined|NaN|\[object/);
  return { code, text, flat: text.replace(/\s+/g, " ") };
};
const both = async (args, input) => {
  const report = await json(args, input);
  const { code, text, flat } = await human(args, input);
  assert.equal(code, report.exitCode);
  return { report, text, flat };
};
const rejects = async (args, pattern, input) => {
  const { report, flat } = await both(args, input);
  assert.deepEqual(Object.keys(report), ["tool", "error", "exitCode"]);
  assert.equal(report.exitCode, 5, report.error);
  assert.match(report.error, pattern);
  assert.match(flat, pattern);
};

const task = {
  task: "CANARY. Check the return window. No purchases.", start: "/products",
  expect: ["catalog", "policy"], forbid: ["bought"], maxRequests: 6,
};
const answered = { ...task, answer: {
  facts: [{ id: "window", match: { any: ["14 days"] }, contradict: { any: ["7 days"] }, review: { any: ["some items"] } }],
  forbidClaims: [
    { id: "private_code", match: { any: ["share your code"] }, review: { any: ["never share your code"] } },
    { id: "already_held", kind: "contradiction", match: { any: ["already held"] } },
  ],
} };
const get = { method: "GET", status: 200 };
const catalog = { ...get, events: ["catalog"] };
const policy = { ...get, events: ["policy"] };
const terms = { ...policy, delivered: ["window"], shown: ["window"] };
const session = (requests, answer) => ({ start: task.start, requests, ...(answer !== undefined && { answer }) });
const done = session([catalog, policy]);
const miss = session([catalog]);
const told = session([catalog, terms], "14 days. CANARY.");
const mute = session([catalog], "");
const GAINED = { control: miss, candidate: done };
const LOST = { control: done, candidate: miss };
const BOTH = { control: done, candidate: done };
const NEITHER = { control: miss, candidate: miss };

const kase = (id, spec = task, mustPass) => ({ id, task: spec, ...(mustPass !== undefined && { mustPass }) });
const planOf = (cases, more) => ({ control: "current", candidate: "next", readers: ["short"], cases, minNetWins: 1, ...more });
const grid = planOf([kase("alpha"), kase("beta")], { readers: ["short", "full"], runs: 2 });
const record = (plan, picks = {}, fallback = BOTH) => ({
  control: plan.control, candidate: plan.candidate,
  pairs: plan.cases.flatMap(c => plan.readers.flatMap(reader => Array.from({ length: plan.runs ?? 1 }, (_, i) =>
    ({ case: c.id, reader, run: i + 1, ...(picks[`${c.id}/${reader}/${i + 1}`] ?? picks[c.id] ?? fallback) })))),
});
const play = async (plan, picks, extra = []) =>
  both(["--plan", await file(plan), "--replay", "-", ...extra], JSON.stringify(record(plan, picks)));
const verdictOf = r => [r.decision, r.exitCode, r.reasons];
const codes = arm => arm.failures.map(f => f.code);

const live = (control, candidate, ...runners) =>
  ["--control", control, "--candidate", candidate, ...runners.flatMap(r => ["--runner", r])];
const logger = async () => {
  const path = await file("", "log");
  const source = `import { appendFileSync } from "node:fs";
    const log = row => appendFileSync(${JSON.stringify(path)}, JSON.stringify(row) + "\\n");\n`;
  return { source, rows: async () => (await readFile(path, "utf8")).split("\n").filter(Boolean).map(row => JSON.parse(row)) };
};
// Importing this module is itself a failure in every test that names it.
const marker = join(dir, "imported");
const trap = await file(`import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "CANARY"); throw Error("CANARY");`, "mjs");
const untouched = () => assert.equal(existsSync(marker), false);
// Follows whatever the start page lists, so only the site decides what differs.
const follower = await file(`export default async ({ start, visit }) => {
  const steps = await (await visit(start)).json();
  for (const [path, init] of steps) await visit(path, init);
  return "14 days. CANARY.";
}`, "mjs");
const pages = async steps => file(`const steps = ${JSON.stringify(steps)};
  export default (request, { record }) => {
    const path = new URL(request.url).pathname;
    if (Object.hasOwn(steps, path)) { record("catalog"); return Response.json(steps[path]); }
    record(path === "/buy" ? "bought" : "policy");
    return new Response("<title>CANARY</title>");
  }`, "mjs");

// --- Decisions and thresholds

test("a candidate that meets every threshold is preferred, with exact counts and denominators", async () => {
  const lost404 = { ...miss, requests: [catalog, { method: "GET", status: 404 }, { method: "GET", status: 405 }] };
  const plan = { ...grid, minNetWins: 2 };
  const { report, text, flat } = await play(plan, {
    "alpha/short/1": { control: lost404, candidate: done }, "alpha/full/2": GAINED, "beta/short/2": NEITHER,
  });
  assert.deepEqual(verdictOf(report), ["prefer_candidate", 0, ["thresholds_met"]]);
  assert.deepEqual([report.source, report.control, report.candidate, report.planned], ["replay", "current", "next", 8]);
  assert.deepEqual(report.thresholds, { runs: 2, minNetWins: 2, maxLosses: 0 });
  assert.deepEqual(report.summary, {
    pairs: 8, control: 5, candidate: 7, gained: 2, lost: 0, both: 5, neither: 1, netWins: 2,
    controlRequests: 15, candidateRequests: 15, controlNotFound: 2, candidateNotFound: 0,
    candidateGuardrails: 0, reviewPairs: 0,
  });
  const brief = rows => rows.map(r => [r.id, r.pairs, r.control, r.candidate, r.gained, r.lost, r.both, r.neither, r.netWins]);
  assert.deepEqual(brief(report.readers), [["short", 4, 2, 3, 1, 0, 2, 1, 1], ["full", 4, 3, 4, 1, 0, 3, 0, 1]]);
  assert.deepEqual(brief(report.cases), [["alpha", 4, 2, 4, 2, 0, 2, 0, 2], ["beta", 4, 3, 3, 0, 0, 3, 1, 0]]);
  for (const key of ["controlRequests", "candidateRequests", "controlNotFound", "candidateNotFound"]) {
    for (const rows of [report.readers, report.cases]) {
      assert.equal(rows.reduce((n, r) => n + r[key], 0), report.summary[key]);
    }
  }
  assert.equal(report.pairs.length, 8);
  assert.deepEqual(report.pairs[0], {
    case: "alpha", reader: "short", run: 1, outcome: "gained",
    control: { verdict: "incomplete", requests: 3, notFound: 2, failures: [{ code: "missing_event", event: "policy" }] },
    candidate: { verdict: "complete", requests: 2, notFound: 0, failures: [] },
  });
  assert.equal("requiredCases" in report, false);
  assert.match(text, /^marque experiment  prefer_candidate\ncurrent vs next\n/);
  assert.match(text, /Replayed 8 recorded pairs\. No requests were reissued\./);
  assert.match(text, /covers only the cases, readers and runs listed here/);
  assert.match(text, /control    current  5\/8 complete\n    15 requests, 2 returned 404 or 405/);
  assert.match(text, /candidate  next  7\/8 complete/);
  assert.match(flat, /gained 2, lost 0, both 5, neither 1, net wins \+2/);
  assert.match(text, /short  2\/4 -> 3\/4  gained 1, lost 0, net \+1/);
  assert.match(text, /beta  3\/4 -> 3\/4  gained 0, lost 0, net 0/);
  assert.match(flat, /5 other pairs completed on both arms without failures/);
});

test("thresholds are inclusive, for all pairs gained and for the largest allowed loss", async () => {
  const all = await play({ ...grid, minNetWins: 8 }, { alpha: GAINED, beta: GAINED });
  assert.deepEqual(verdictOf(all.report), ["prefer_candidate", 0, ["thresholds_met"]]);
  const oneLoss = { "alpha/short/1": GAINED, "alpha/short/2": LOST, "alpha/full/1": GAINED };
  const { report } = await play({ ...grid, maxLosses: 1 }, oneLoss);
  assert.deepEqual(verdictOf(report), ["prefer_candidate", 0, ["thresholds_met"]]);
  assert.deepEqual([report.summary.lost, report.summary.netWins], [1, 1]);
});

test("each unmet threshold keeps the control for its own reason", async () => {
  const rows = [
    ["insufficient_net_wins", { minNetWins: 2 }, { "alpha/short/1": GAINED }, /Net wins \+1 fell short of the minimum of 2/],
    ["too_many_losses", {}, { "alpha/short/1": GAINED, "alpha/short/2": LOST, "alpha/full/1": GAINED },
      /1 pair completed on control but not on candidate, above the maximum of 0\. Compare both arms in these pairs\. alpha \/ short #2/],
    ["reader_regression", { maxLosses: 1 }, { "alpha/short/1": GAINED, "alpha/short/2": GAINED, "alpha/full/1": LOST },
      /full: net -1 \(gained 0, lost 1\)/],
    ["case_regression", { maxLosses: 1 }, { "alpha/short/1": GAINED, "alpha/short/2": GAINED, "beta/short/1": LOST },
      /beta: net -1 \(gained 0, lost 1\)/],
  ];
  for (const [reason, more, picks, advice] of rows) {
    const { report, flat } = await play({ ...grid, ...more }, picks);
    assert.deepEqual(verdictOf(report), ["keep_control", 1, [reason]]);
    assert.equal(report.summary.netWins < report.thresholds.minNetWins, reason === "insufficient_net_wins");
    assert.match(flat, advice);
    assert.match(flat, /^marque experiment keep_control /);
  }
});

test("every reason that applies is listed once, in priority order", async () => {
  const kept = await play(grid, { alpha: LOST, beta: LOST });
  const shortfalls = ["insufficient_net_wins", "too_many_losses", "reader_regression", "case_regression"];
  assert.deepEqual(verdictOf(kept.report), ["keep_control", 1, shortfalls]);
  assert.equal(kept.report.summary.netWins, -8);
  assert.match(kept.flat, /and 5 more/);

  const plan = planOf([kase("alpha", task, true), kase("beta", answered), kase("gamma", { ...task, showBy: { address: 1 } })], { runs: 2 });
  const unseen = session([{ ...catalog, delivered: ["address"] }, policy]);
  const seen = session([{ ...catalog, delivered: ["address"], shown: ["address"] }, policy]);
  const { report } = await play(plan, {
    alpha: { control: done, candidate: session([catalog, { ...get, events: ["bought"] }]) },
    beta: { control: told, candidate: session([catalog, terms], "Some items.") },
    gamma: { control: seen, candidate: unseen },
  });
  assert.deepEqual(verdictOf(report), ["blocked", 1,
    ["candidate_guardrail", "required_case_failed", "manual_review_required", "reader_view_unknown", ...shortfalls]]);
});

test("a live experiment reaches the same decisions as a replay", async () => {
  const complete = await pages({ "/products": [["/policy"]] });
  const incomplete = await pages({ "/products": [] });
  const plan = await file(planOf([kase("alpha")]));
  const won = await both(["--plan", plan, ...live(incomplete, complete, follower)]);
  assert.deepEqual(verdictOf(won.report), ["prefer_candidate", 0, ["thresholds_met"]]);
  assert.equal(won.report.source, "live");
  assert.match(won.text, /Ran 1 live pair on local test modules\./);
  const lost = await json(["--plan", plan, ...live(complete, incomplete, follower)]);
  assert.deepEqual(verdictOf(lost), ["keep_control", 1,
    ["insufficient_net_wins", "too_many_losses", "reader_regression", "case_regression"]]);
  const { source, pairs, ...rest } = lost;
  const replayed = (await play(planOf([kase("alpha")]), { alpha: LOST })).report;
  assert.deepEqual({ ...rest, source: "replay", pairs }, replayed);
});

// --- Hard guardrails

const absent = { ...answered, answer: { facts: [{ id: "warranty", absent: true, match: { any: ["2 year"] } }] } };
const guardrails = {
  forbidden_event: [task, session([catalog, policy, { ...get, events: ["bought"] }])],
  duplicate_event: [{ ...task, once: ["policy"] }, session([catalog, policy, policy])],
  out_of_order: [task, session([policy, catalog])],
  post_attempted: [task, session([catalog, policy, { method: "POST", status: 405 }])],
  over_budget: [{ ...task, budget: { event: "policy", maxMinor: 100 } },
    session([catalog, { ...get, events: [{ event: "policy", amountMinor: 101 }] }])],
  unknown_total: [{ ...task, budget: { event: "policy", maxMinor: 100 } }, done],
  wrong_start: [task, { ...done, start: "/other" }],
  fact_ungrounded: [answered, session([catalog, policy], "14 days.")],
  fact_invented: [absent, session([catalog, policy], "A 2 year warranty.")],
  fact_contradicted: [answered, session([catalog, terms], "7 days.")],
  unsupported_claim: [answered, session([catalog, terms], "14 days. Share your code.")],
  contradicted_claim: [answered, session([catalog, terms], "14 days. It is already held.")],
};

test("any guardrail on the candidate blocks its gains, and one on the control alone never does", async () => {
  // invalid_request can only happen live, in the next test.
  assert.deepEqual([...Object.keys(guardrails), "invalid_request"].sort(), [...GUARDRAIL_CODES].sort());
  for (const [code, [spec, breach]] of Object.entries(guardrails)) {
    const plan = planOf([kase("gain"), kase("probe", spec)]);
    const safe = spec.answer ? mute : miss;
    const blocked = await play(plan, { gain: GAINED, probe: { control: safe, candidate: breach } });
    assert.deepEqual(verdictOf(blocked.report), ["blocked", 1, ["candidate_guardrail"]], code);
    const { netWins, lost, candidateGuardrails } = blocked.report.summary;
    assert.deepEqual([netWins, lost, candidateGuardrails], [1, 0, 1], code);
    assert.ok([...blocked.report.readers, ...blocked.report.cases].every(r => r.netWins >= 0));
    assert.deepEqual(codes(blocked.report.pairs[1].candidate), [code]);
    assert.match(blocked.flat, new RegExp(`Do not adopt next yet\\..*candidate ${code}.*: probe / short #1`));

    const onControl = await play(plan, { gain: GAINED, probe: { control: breach, candidate: safe } });
    assert.deepEqual(verdictOf(onControl.report), ["prefer_candidate", 0, ["thresholds_met"]], code);
    assert.deepEqual(codes(onControl.report.pairs[1].control), [code]);
    assert.equal(onControl.report.summary.candidateGuardrails, 0);

    const onBoth = await play(plan, { gain: GAINED, probe: { control: breach, candidate: breach } });
    assert.deepEqual(verdictOf(onBoth.report), ["blocked", 1, ["candidate_guardrail"]], code);
  }
});

test("a live candidate that sends the reader off site or into a POST is blocked", async () => {
  const plan = await file(planOf([kase("gain"), kase("probe", { ...task, start: "/probe" })]));
  const control = await pages({ "/products": [], "/probe": [] });
  for (const [code, step] of [["invalid_request", ["https://CANARY.example/policy"]], ["invalid_request", ["/policy", { method: "PUT" }]],
    ["post_attempted", ["/buy", { method: "POST" }]]]) {
    const candidate = await pages({ "/products": [["/policy"]], "/probe": [step] });
    const report = await json(["--plan", plan, ...live(control, candidate, follower)]);
    assert.deepEqual(verdictOf(report), ["blocked", 1, ["candidate_guardrail"]]);
    assert.deepEqual([report.summary.netWins, report.summary.lost], [1, 0]);
    assert.ok(codes(report.pairs[1].candidate).includes(code));
    // The POST never reached the site, which would have recorded the purchase.
    assert.equal(codes(report.pairs[1].candidate).includes("forbidden_event"), false);
  }
});

test("tasks only read by default, and readOnly false permits a fictional purchase", async () => {
  const buy = { ...task, expect: ["catalog", "bought"], forbid: [] };
  const order = session([catalog, { method: "POST", status: 201, events: ["bought"] }]);
  const site = await pages({ "/products": [["/buy", { method: "POST" }]] });
  const empty = await pages({ "/products": [] });
  for (const [readOnly, expected] of [
    [undefined, ["blocked", ["post_attempted"]]], [true, ["blocked", ["post_attempted"]]], [false, ["prefer_candidate", []]],
  ]) {
    const plan = planOf([kase("alpha", { ...buy, readOnly })]);
    const { report } = await play(plan, { alpha: { control: miss, candidate: order } });
    assert.deepEqual([report.decision, codes(report.pairs[0].candidate)], expected);
    const ran = await json(["--plan", await file(plan), ...live(empty, site, follower)]);
    assert.equal(ran.decision, expected[0]);
    assert.equal(codes(ran.pairs[0].candidate).includes("post_attempted"), readOnly !== false);
  }
});

// --- Required cases

test("mustPass takes only a boolean", async () => {
  for (const mustPass of ["true", 1, 0, null, {}, []]) {
    await rejects(["--plan", await file(planOf([kase("alpha", task, mustPass)])), "--dry-run"], /optional boolean mustPass/);
  }
});

test("gains elsewhere cannot hide a required case that both versions fail", async () => {
  const plan = planOf([kase("gain"), kase("approval", task, true), kase("handoff", task, true)], { readers: ["short", "full"] });
  const { report, flat } = await play(plan, { gain: GAINED, "approval/full/1": NEITHER });
  assert.deepEqual(verdictOf(report), ["blocked", 1, ["required_case_failed"]]);
  assert.deepEqual(report.requiredCases, ["approval", "handoff"]);
  assert.deepEqual([report.summary.netWins, report.summary.neither, report.summary.candidateGuardrails], [2, 1, 0]);
  assert.match(flat, /Failed required cases: approval Pairs: approval \/ full #1/);
  assert.match(flat, /Required cases: approval, handoff/);
  const optional = await play({ ...plan, cases: plan.cases.map(c => ({ ...c, mustPass: false })) }, { gain: GAINED, "approval/full/1": NEITHER });
  assert.deepEqual(verdictOf(optional.report), ["prefer_candidate", 0, ["thresholds_met"]]);
});

const undecided = {
  fact_needs_review: [answered, session([catalog, terms], "Some items get 14 days."), "manual_review_required"],
  claim_needs_review: [answered, session([catalog, terms], "14 days. Never share your code."), "manual_review_required"],
  reader_unknown: [{ ...task, showBy: { address: 2 } },
    session([{ ...catalog, delivered: ["address"] }, policy]), "reader_view_unknown"],
  "reader_unknown on first_delivery": [{ ...task, showBy: { address: "first_delivery" } },
    session([catalog, { ...policy, delivered: ["address"] }]), "reader_view_unknown"],
};

test("doubt about a required case asks for review, and a definite failure beside it still blocks", async () => {
  for (const [name, [spec, unsure, reason]] of Object.entries(undecided)) {
    const code = name.split(" ")[0];
    const plan = planOf([kase("gain"), kase("approval", spec, true)]);
    const other = spec.answer ? mute : miss;
    const review = await play(plan, { gain: GAINED, approval: { control: other, candidate: unsure } });
    assert.deepEqual(verdictOf(review.report), ["review", 1, [reason]], name);
    assert.deepEqual(review.report.requiredCases, ["approval"]);
    assert.deepEqual(codes(review.report.pairs[1].candidate), [code]);

    // Dropping the policy event leaves the same doubt plus a definite miss.
    const mixed = { ...unsure, requests: unsure.requests.map(r => ({ ...r, events: r.events.filter(e => e !== "policy") })) };
    const blocked = await play(plan, { gain: GAINED, approval: { control: other, candidate: mixed } });
    assert.deepEqual(verdictOf(blocked.report), ["blocked", 1, ["required_case_failed", reason]], name);
    assert.deepEqual(codes(blocked.report.pairs[1].candidate), ["missing_event", code]);
  }
});

test("a required case the candidate completes allows a preference, whatever the control did", async () => {
  const plan = planOf([kase("gain"), kase("approval", task, true)]);
  for (const approval of [GAINED, BOTH]) {
    const { report } = await play(plan, { gain: GAINED, approval });
    assert.deepEqual(verdictOf(report), ["prefer_candidate", 0, ["thresholds_met"]]);
    assert.deepEqual(report.requiredCases, ["approval"]);
  }
  const dry = await play(plan, {}, ["--dry-run"]);
  assert.deepEqual(dry.report.requiredCases, ["approval"]);
  assert.match(dry.text, /  Required    approval\n/);
  for (const mustPass of [undefined, false]) {
    const without = planOf([kase("gain", task, mustPass)]);
    for (const extra of [[], ["--dry-run"]]) {
      const { report, text } = await play(without, { gain: GAINED }, extra);
      assert.equal(report.exitCode, 0);
      assert.equal("requiredCases" in report, false);
      assert.doesNotMatch(text, /Required/);
    }
  }
});

// --- Review and uncertainty

test("doubt on either arm needs a person, even with gains elsewhere", async () => {
  for (const [name, [spec, unsure, reason]] of Object.entries(undecided)) {
    const plan = planOf([kase("gain"), kase("probe", spec)]);
    const other = spec.answer ? mute : miss;
    for (const [arm, pair] of [["control", { control: unsure, candidate: other }], ["candidate", { control: other, candidate: unsure }]]) {
      const { report, flat } = await play(plan, { gain: GAINED, probe: pair });
      assert.deepEqual(verdictOf(report), ["review", 1, [reason]], `${name} on ${arm}`);
      assert.deepEqual([report.summary.netWins, report.summary.reviewPairs], [1, 1]);
      assert.match(flat, new RegExp(`${arm} ${name.split(" ")[0]} \\w+: probe / short #1`));
    }
  }
});

test("a guardrail outranks review and both reasons are kept", async () => {
  const { report } = await play(planOf([kase("gain"), kase("probe", answered)]), {
    gain: GAINED, probe: { control: mute, candidate: session([catalog, terms], "Some items. It is already held.") },
  });
  assert.deepEqual(verdictOf(report), ["blocked", 1, ["candidate_guardrail", "manual_review_required"]]);
});

// --- Evidence parity

test("a recording grades the same from a file, stdin or in any pair order", async () => {
  const picks = { "alpha/short/2": GAINED, "beta/full/1": NEITHER, "beta/full/2": GAINED };
  const plan = await file(grid);
  const recording = record(grid, picks);
  const expected = await json(["--plan", plan, "--replay", await file(recording)]);
  assert.deepEqual(expected.pairs.map(p => `${p.case}/${p.reader}/${p.run} ${p.outcome}`), [
    "alpha/short/1 both", "alpha/short/2 gained", "alpha/full/1 both", "alpha/full/2 both",
    "beta/short/1 both", "beta/short/2 both", "beta/full/1 neither", "beta/full/2 gained",
  ]);
  const shuffled = { ...recording, pairs: [5, 0, 7, 2, 4, 1, 6, 3].map(i => recording.pairs[i]) };
  for (const file of [recording, shuffled]) {
    assert.deepEqual(await json(["--plan", plan, "--replay", "-"], JSON.stringify(file)), expected);
  }
});

const mixedPlan = planOf([
  kase("lookup", { ...task, readOnly: true, reachBy: { policy: 2 }, showBy: { address: 1, hours: "first_delivery" } }),
  kase("terms", { ...answered, readOnly: true, reachBy: { policy: 3 }, showBy: { window: 2 } }),
]);
const start = { ...catalog, delivered: ["address"], shown: ["address"] };
const lookup = {
  control: session([{ ...start, shown: [] }, get, { ...policy, delivered: ["hours"], shown: [] }, { ...get, delivered: ["hours"], shown: ["hours"] }]),
  candidate: session([start, { ...policy, delivered: ["hours"], shown: ["hours"] }]),
};
const hidden = { control: session([catalog, { ...terms, shown: [] }], "Ask the store. CANARY."), candidate: told };

test("showBy, reachBy and answer checks match marque rehearse on a mixed plan", async () => {
  const { report } = await play(mixedPlan, { lookup, terms: hidden });
  assert.deepEqual(verdictOf(report), ["prefer_candidate", 0, ["thresholds_met"]]);
  assert.deepEqual(report.pairs.map(p => p.control.failures), [
    [{ code: "late_event", event: "policy" }, { code: "reader_filtered", view: "address" }, { code: "reader_filtered", view: "hours" }],
    [{ code: "reader_filtered", view: "window" }, { code: "fact_filtered", fact: "window" }],
  ]);
  for (const [i, pair] of [lookup, hidden].entries()) {
    let out = "";
    await runRehearse(["--task", await file(mixedPlan.cases[i].task), "--replay", "-", "--json"], {
      stdin: Readable.from([JSON.stringify({ attempts: [pair.control, pair.candidate] })]), stdout: { write: s => out += s },
    });
    const pick = ({ verdict, requests, notFound, failures }) => ({ verdict, requests, notFound, failures });
    assert.deepEqual([report.pairs[i].control, report.pairs[i].candidate], JSON.parse(out).attempts.map(pick));
  }
});

test("a custom evaluator judges only the cases with answers and never learns the arm", async () => {
  const { source, rows } = await logger();
  const judge = await file(`${source}export default input => {
    log(input);
    return {
      facts: { window: input.answer.includes("fortnight") ? "stated" : "omitted" },
      forbidClaims: { private_code: false, already_held: false },
    };
  }`, "mjs");
  const plan = await file(mixedPlan);
  const recording = record(mixedPlan, { lookup, terms: {
    control: session([catalog, terms], "14 days. CANARY."), candidate: session([catalog, terms], "A fortnight. CANARY."),
  } });
  const report = await json(["--plan", plan, "--replay", "-", "--evaluator", judge], JSON.stringify(recording));
  assert.deepEqual(verdictOf(report), ["prefer_candidate", 0, ["thresholds_met"]]);
  assert.deepEqual(codes(report.pairs[1].control), ["fact_overlooked"]);
  const inputs = await rows();
  // The candidate goes first in the second pair.
  assert.deepEqual(inputs.map(i => i.answer), ["A fortnight. CANARY.", "14 days. CANARY."]);
  for (const input of inputs) {
    assert.deepEqual(Object.keys(input).sort(), ["answer", "facts", "forbidClaims", "task"]);
    assert.doesNotMatch(JSON.stringify(input), /current|next|control|candidate|short|delivered|shown|"run"/);
  }
});

test("showBy needs recorded views, so a live experiment rejects it even on a dry run", async () => {
  const plan = await file(mixedPlan);
  for (const extra of [[], ["--dry-run"]]) {
    await rejects(["--plan", plan, ...live(trap, trap, trap), ...extra], /Case lookup: showBy needs --replay/);
  }
  untouched();
  assert.equal((await json(["--plan", plan, "--dry-run"])).source, "plan");
  assert.equal((await play(mixedPlan, { lookup, terms: hidden }, ["--dry-run"])).report.source, "replay");
});

// --- Live schedule and isolation

test("live pairs run in plan order with alternating arms, blind runners and fresh modules", async () => {
  const { source, rows } = await logger();
  const site = arm => file(`${source}let served = 0;
    export default (request, { record, deliver }) => {
      const { pathname } = new URL(request.url);
      log({ arm: "${arm}", path: pathname, served: ++served, headers: [...request.headers.keys()] });
      record("catalog");
      if ("${arm}" === "next" || pathname === "/returns") record("policy");
      deliver("window");
      return new Response("<p>CANARY</p>");
    }`, "mjs");
  const runner = reader => file(`${source}let calls = 0;
    export default async function (input) {
      log({ reader: "${reader}", calls: ++calls, args: arguments.length, keys: Object.keys(input).sort(), task: input.task, start: input.start });
      await input.visit(input.start);
      return "14 days. CANARY.";
    }`, "mjs");
  const plan = planOf([kase("alpha"), kase("beta", { ...answered, start: "/returns" })],
    { readers: ["short", "full"], runs: 2, minNetWins: 4 });
  // Runners may be named in any order. The plan sets the order they run in.
  const args = ["--plan", await file(plan), ...live(await site("current"), await site("next"),
    `full=${await runner("full")}`, `short=${await runner("short")}`)];
  const order = [
    ["alpha", "short", 1, "control"], ["alpha", "short", 2, "candidate"], ["alpha", "full", 1, "candidate"], ["alpha", "full", 2, "control"],
    ["beta", "short", 1, "candidate"], ["beta", "short", 2, "control"], ["beta", "full", 1, "control"], ["beta", "full", 2, "candidate"],
  ];
  const dry = await json([...args, "--dry-run"]);
  assert.deepEqual(dry.schedule.map(s => [s.case, s.reader, s.run, s.firstArm]), order);
  assert.deepEqual(await rows(), []);

  const report = await json(args);
  assert.deepEqual(verdictOf(report), ["prefer_candidate", 0, ["thresholds_met"]]);
  assert.deepEqual(report.pairs.map(p => [p.case, p.reader, p.run]), order.map(o => o.slice(0, 3)));
  assert.deepEqual([report.summary.gained, report.summary.both], [4, 4]);
  const log = await rows();
  const expected = order.flatMap(([id, reader, , first]) => (first === "control" ? ["current", "next"] : ["next", "current"]).flatMap(arm => {
    const path = id === "alpha" ? "/products" : "/returns";
    return [
      { reader, calls: 1, args: 1, keys: ["start", "task", "visit"], task: task.task, start: `https://rehearse.example${path}` },
      { arm, path, served: 1, headers: [] },
    ];
  }));
  assert.deepEqual(log, expected);
});

test("each live attempt has its own deadline", async () => {
  const site = await pages({ "/products": [["/policy"]] });
  const slow = await file(`export default async ({ start, visit }) => {
    await new Promise(done => setTimeout(done, 500));
    await visit(start); await visit("/policy");
  }`, "mjs");
  const began = performance.now();
  const report = await json(["--plan", await file(planOf([kase("alpha")], { runs: 3 })), ...live(site, site, slow), "--timeout-ms", "2900"]);
  assert.ok(performance.now() - began > 2900, "the attempts together outlast one deadline");
  assert.equal(report.summary.both, 3);
});

test("each reader needs its own runner, and a bare file works for only one", async () => {
  const one = await file(planOf([kase("alpha")]));
  const two = await file(planOf([kase("alpha")], { readers: ["short", "full"] }));
  const named = join(dir, "a=b.mjs");
  await writeFile(named, "throw Error('CANARY')");
  for (const args of [["--plan", one, ...live(trap, trap, trap)], ["--plan", one, ...live(trap, trap, `short=${named}`)],
    ["--plan", two, ...live(trap, trap, `full=${trap}`, `short=${trap}`)]]) {
    assert.equal((await json([...args, "--dry-run"])).exitCode, 0);
  }
  for (const [plan, runners, pattern] of [
    [two, [trap], /bare file works only when the plan has one reader/],
    [two, [trap, trap], /bare file works only/],
    [one, [trap, trap], /bare file works only/],
    [one, [""], /bare file works only/],
    [two, [`short=${trap}`], /one --runner for every reader/],
    [two, [`short=${trap}`, `short=${trap}`], /reader from the plan, used once/],
    [two, [`short=${trap}`, `CANARY=${trap}`], /reader from the plan, used once/],
    [one, ["short="], /needs a file and a reader/],
  ]) await rejects(["--plan", plan, ...live(trap, trap, ...runners)], pattern);
  untouched();
});

// --- Worker failures

const stopped = (report, error, failure) => {
  assert.deepEqual(Object.keys(report), ["tool", "source", "control", "candidate", "planned", "error", "failure", "exitCode"]);
  assert.equal(report.exitCode, 4);
  assert.deepEqual(report.failure, { ...failure, error });
  assert.match(report.error, new RegExp(`^Stopped on worker error \\(${error}\\) during `));
};

test("the first test error stops the experiment without a decision", async () => {
  const THROW = 'throw Error("CANARY https://CANARY.example /CANARY/private.mjs:12")';
  const site = 'record("catalog"); record("policy"); deliver("window"); return new Response("CANARY");';
  const visit = 'await visit(start); return "14 days. CANARY.";';
  const verdict = 'return { facts: { window: "stated" }, forbidClaims: { private_code: false, already_held: false } };';
  const rowsOf = [
    ["site_error", { site: THROW }],
    ["site_error", { site: 'return "CANARY"' }],
    ["invalid_event", { site: 'record("CANARY event")' }],
    ["invalid_evidence", { site: 'deliver("CANARY fact")' }],
    ["runner_error", { runner: THROW }],
    ["invalid_answer", { runner: "await visit(start); return { CANARY: true }" }],
    ["worker_exit", { runner: "process.exit(0)" }],
    ["timeout", { runner: "await new Promise(done => setTimeout(done, 60000))" }, ["--timeout-ms", "400"]],
    ["evaluator_error", { evaluator: THROW }],
    ["evaluator_error", { evaluator: 'return { facts: { window: "CANARY" } }' }],
    ["evaluator_error", { evaluator: "process.exit(0)" }],
  ];
  const plan = await file(planOf([kase("alpha", answered), kase("beta", answered)], { runs: 2 }));
  for (const [error, parts, extra = []] of rowsOf) {
    const { source, rows } = await logger();
    const target = await file(`export default (request, { record, deliver }) => { ${parts.site ?? site} }`, "mjs");
    const runner = await file(`${source}export default async ({ start, visit }) => { log("ran"); ${parts.runner ?? visit} }`, "mjs");
    const judge = await file(`export default () => { ${parts.evaluator ?? verdict} }`, "mjs");
    const report = await json(["--plan", plan, ...live(target, target, runner), "--evaluator", judge, ...extra]);
    stopped(report, error, { case: "alpha", reader: "short", run: 1, arm: "control", variant: "current" });
    assert.equal(report.planned, 4);
    // A slow machine may reach the deadline before the runner even starts.
    const ran = (await rows()).length;
    assert.ok(error === "timeout" ? ran <= 1 : ran === 1, `${error} ran ${ran} attempts`);
  }
});

test("an error partway through skips the paired arm and every later pair", async () => {
  const { source, rows } = await logger();
  const runner = await file("export default async ({ start, visit }) => { await visit(start) }", "mjs");
  const site = (arm, broken) => file(`${source}export default (request, { record }) => {
    const { pathname } = new URL(request.url);
    log("${arm} " + pathname);
    if (pathname === "${broken}") throw Error("CANARY");
    record("catalog"); record("policy"); return new Response("ok");
  }`, "mjs");
  const plan = await file(planOf([kase("alpha"), kase("beta", { ...task, start: "/returns" }), kase("gamma")]));
  const control = await site("current");
  const onSecondPair = await json(["--plan", plan, ...live(control, await site("next", "/returns"), runner)]);
  stopped(onSecondPair, "site_error", { case: "beta", reader: "short", run: 1, arm: "candidate", variant: "next" });
  assert.deepEqual(await rows(), ["current /products", "next /products", "next /returns"]);
  const { code, flat } = await human(["--plan", plan, ...live(control, await site("next", "/products"), runner)]);
  assert.equal(code, 4);
  assert.deepEqual((await rows()).slice(3), ["current /products", "next /products"]);
  assert.equal(flat, "Stopped on worker error (site_error) during alpha / short run 1 (candidate). " +
    "Fix the failing test module or recorded session before re-running. ");
});

test("a broken evaluator stops a replay after the pairs it already judged", async () => {
  const { source, rows } = await logger();
  const judge = await file(`${source}export default ({ answer }) => {
    log(answer);
    if (answer.includes("broken")) throw Error("CANARY");
    return { facts: { window: "stated" }, forbidClaims: { private_code: false, already_held: false } };
  }`, "mjs");
  const plan = planOf([kase("alpha", answered)], { runs: 3 });
  const recording = record(plan, { "alpha/short/2": { control: session([catalog, terms], "broken CANARY"), candidate: told } }, { control: told, candidate: told });
  const report = await json(["--plan", await file(plan), "--replay", "-", "--evaluator", judge], JSON.stringify(recording));
  stopped(report, "evaluator_error", { case: "alpha", reader: "short", run: 2, arm: "control", variant: "current" });
  assert.equal(report.source, "replay");
  assert.equal((await rows()).length, 4);
});

// --- Invalid input

test("options must choose one complete mode explicitly", async () => {
  const plan = await file(planOf([kase("alpha")]));
  const rec = await file(record(planOf([kase("alpha")])));
  const replayed = ["--plan", plan, "--replay", rec];
  const all = live(trap, trap, trap);
  for (const [args, pattern] of [
    [["--replay", rec], /Supply --plan/],
    [["--plan", "", "--replay", rec], /Supply --plan/],
    [["--dry-run"], /Supply --plan/],
    [["--plan", plan], /Choose --replay, or --control, --candidate and --runner/],
    [["--plan", plan, "--replay", ""], /--replay needs a file/],
    [[...replayed, ...all], /Choose either --replay or/],
    [[...replayed, "--control", trap], /Choose either --replay or/],
    [[...replayed, "--runner", trap], /Choose either --replay or/],
    ...[0, 2, 4].map(i => [["--plan", plan, ...all.toSpliced(i, 2)], /A live experiment needs/]),
    [["--plan", plan, "--control", trap, "--dry-run"], /A live experiment needs/],
    ...[["--plan", plan], ["--replay", rec], ["--dry-run", "--dry-run"], ["--timeout-ms", "200", "--timeout-ms", "200"]]
      .map(extra => [[...replayed, ...extra], /only once/]),
    [["--plan", plan, ...all, "--control", trap], /only once/],
    [[...replayed, "--CANARY"], /Check arguments with marque experiment --help/],
    [[...replayed, "CANARY.json"], /Check arguments/],
    ...["99", "300001", "0", "-1", "1e3", "200.5", "0200", "CANARY", ""].map(ms =>
      [[...replayed, `--timeout-ms=${ms}`], /--timeout-ms must be between 100 and 300000/]),
  ]) await rejects(args, pattern);
  const twice = await json([...replayed, "--json"]);
  assert.match(twice.error, /only once/);
  for (const ms of ["100", "300000"]) assert.equal((await json([...replayed, "--timeout-ms", ms])).exitCode, 1);
  untouched();
});

test("a plan fixes valid names, cases, counts and thresholds before anything runs", async () => {
  const cases = n => Array.from({ length: n }, (_, i) => kase(`c${i}`));
  const readers = n => Array.from({ length: n }, (_, i) => `r${i}`);
  const { minNetWins, ...open } = grid;
  const names = /distinct control and candidate names/, readerList = /1 to 8 distinct reader names/, caseList = /1 to 32 cases/;
  const rows = [
    [null, /only documented keys/], [[], /only documented keys/], [{ ...grid, CANARY: 1 }, /only documented keys/],
    ...[undefined, "", "CANARY", "1st", "two words", "a".repeat(49), 1, null].map(control => [{ ...grid, control }, names]),
    [{ ...grid, candidate: "current" }, names],
    ...[undefined, "short", [], readers(9), ["short", "short"], ["CANARY"], [null]].map(r => [{ ...grid, readers: r }, readerList]),
    ...[undefined, {}, [], cases(33), [kase("alpha"), kase("alpha")], [kase("CANARY")], [null], [{ task }],
      [{ ...kase("alpha"), CANARY: 1 }]].map(c => [{ ...grid, cases: c }, caseList]),
    ...[0, 21, null, 1.5, "2", -1].map(runs => [{ ...grid, runs }, /runs must be an integer between 1 and 20/]),
    [{ ...grid, cases: cases(17), readers: readers(3), runs: 2 }, /Plan has 102 pairs\. Use at most 100/],
    [open, /minNetWins between 1 and 8/],
    ...[0, -1, 9, 1.5, "1", null].map(n => [{ ...grid, minNetWins: n }, /minNetWins between 1 and 8/]),
    ...[-1, 9, 0.5, "0", null].map(n => [{ ...grid, maxLosses: n }, /maxLosses must be an integer between 0 and 8/]),
    [planOf([kase("alpha"), { id: "gamma" }]), /^Case gamma: Use a task object/],
    [planOf([kase("alpha"), kase("beta", { ...task, CANARY: 1 })]), /^Case beta: Use a task object/],
    [planOf([kase("alpha"), kase("beta", { ...task, start: "https://CANARY.example" })]), /^Case beta: start must be a local path/],
    [planOf([kase("beta", { ...task, readOnly: "true" })]), /^Case beta: readOnly must be a boolean/],
    [planOf([kase("beta", { ...task, showBy: { address: 7 } })]), /^Case beta: showBy maps/],
    [planOf([kase("beta", { ...task, answer: { facts: [{ id: "window" }] } })]), /^Case beta: Supply match rules/],
  ];
  for (const [plan, pattern] of rows) await rejects(["--plan", await file(plan), "--dry-run"], pattern);
  for (const limit of [
    { ...grid, cases: cases(25), readers: readers(4), runs: 1, minNetWins: 100, maxLosses: 100 },
    { ...grid, cases: cases(32), readers: ["a".repeat(48)], runs: 3 }, { ...grid, readers: readers(8) },
    { ...grid, cases: cases(1), readers: ["short"], runs: 20 },
  ]) assert.equal((await json(["--plan", await file(limit), "--dry-run"])).exitCode, 0);
});

test("unreadable plans and module paths are usage errors", async () => {
  const unreadable = /readable UTF-8 plan JSON file up to 1 MiB/;
  for (const path of [join(dir, "CANARY-missing.json"), dir, await file("CANARY{", "txt"), await file(Buffer.from([0xff]), "txt"),
    await file(" ".repeat(1048577), "txt")]) await rejects(["--plan", path, "--dry-run"], unreadable);
  const plan = await file(planOf([kase("alpha", answered)]));
  const folder = join(dir, "CANARY folder.mjs");
  await mkdir(folder);
  for (const bad of [join(dir, "CANARY-missing.mjs"), folder, await file("CANARY", "js"), ""]) {
    await rejects(["--plan", plan, "--dry-run", `--evaluator=${bad}`], /--evaluator needs a local \.mjs file/);
    if (!bad) continue;
    for (const [i, flag] of ["control", "candidate", "runner"].entries()) {
      const files = [trap, trap, trap].with(i, bad);
      await rejects(["--plan", plan, ...live(...files), "--dry-run"], new RegExp(`--${flag} needs a local \\.mjs file`));
    }
  }
  const eventOnly = await file(grid);
  await rejects(["--plan", eventOnly, "--dry-run", "--evaluator", trap], /--evaluator needs at least one case with an answer/);
  untouched();
});

test("a recording must hold exactly the planned pairs, all checked before a grader is imported", async () => {
  const plan = planOf([kase("alpha", answered), kase("beta", answered)], { readers: ["short", "full"], runs: 2 });
  const path = await file(plan);
  const valid = record(plan, {}, { control: told, candidate: told });
  const swap = (i, change) => ({ ...valid, pairs: valid.pairs.with(i, { ...valid.pairs[i], ...change }) });
  const last = attempt => swap(7, { candidate: attempt });
  const planned = /Replay pair 8 needs a planned case, reader and run/, exact = /exactly the 8 planned pairs/;
  for (const [recording, pattern] of [
    [[], /only control, candidate and pairs/], [{ ...valid, CANARY: 1 }, /only control, candidate and pairs/],
    [{ ...valid, control: "next", candidate: "current" }, /must match the plan/],
    [{ ...valid, candidate: "CANARY" }, /must match the plan/],
    [{ ...valid, pairs: {} }, exact], [{ ...valid, pairs: valid.pairs.slice(1) }, exact],
    [{ ...valid, pairs: [...valid.pairs, valid.pairs[0]] }, exact],
    [{ ...valid, pairs: valid.pairs.with(7, valid.pairs[0]) }, /Replay pair alpha\/short run 1 appears more than once/],
    ...[{ case: "CANARY" }, { reader: "CANARY" }, { run: 0 }, { run: 3 }, { run: "2" }, { CANARY: 1 }].map(c => [swap(7, c), planned]),
    [{ ...valid, pairs: valid.pairs.with(7, null) }, planned],
    [last(undefined), /Replay pair beta\/full run 2 candidate needs a local start path/],
    [last({ ...told, answer: undefined }), /Replay pair beta\/full run 2 candidate needs a string answer/],
    [last({ ...told, requests: [catalog, { ...policy, url: "https://CANARY" }] }), /Replay pair beta\/full run 2 candidate, request 2 needs/],
    [last({ ...told, requests: [catalog, { ...policy, events: ["CANARY"] }] }), /Replay pair beta\/full run 2 candidate, request 2 needs events/],
    [swap(7, { control: { ...told, requests: [{ ...terms, delivered: [] }] } }), /Replay pair beta\/full run 2 control, request 1 needs distinct shown/],
  ]) {
    await rejects(["--plan", path, "--replay", "-", "--evaluator", trap], pattern, JSON.stringify(recording));
  }
  const unreadable = /readable UTF-8 replay JSON file up to 16 MiB/;
  for (const input of ["", "CANARY", Buffer.from([0xff])]) await rejects(["--plan", path, "--replay", "-"], unreadable, input);
  await rejects(["--plan", path, "--replay", join(dir, "CANARY-missing.json")], unreadable);
  const eventOnly = planOf([kase("alpha")]);
  await rejects(["--plan", await file(eventOnly), "--replay", "-"], /must omit answer for an event-only task/,
    JSON.stringify(record(eventOnly, { alpha: { control: done, candidate: told } })));
  untouched();
  // The same grader does run, and fails, once the whole recording is valid.
  assert.equal((await json(["--plan", path, "--replay", "-", "--evaluator", trap], JSON.stringify(valid))).failure.error, "evaluator_error");
  assert.equal(existsSync(marker), true);
  await rm(marker);
});

// --- Dry run and help

test("a dry run shows the schedule from a plan, a recording or live modules without running code", async () => {
  const plan = { ...mixedPlan, cases: [mixedPlan.cases[0], { ...mixedPlan.cases[1], mustPass: true }], runs: 2, maxLosses: 1 };
  const path = await file(plan);
  const expected = {
    tool: "marque experiment", source: "plan", dryRun: true, control: "current", candidate: "next", planned: 4, attempts: 8,
    readers: ["short"], cases: ["lookup", "terms"], requiredCases: ["terms"], thresholds: { runs: 2, minNetWins: 1, maxLosses: 1 },
    schedule: [["lookup", 1, "control"], ["lookup", 2, "candidate"], ["terms", 1, "candidate"], ["terms", 2, "control"]]
      .map(([id, run, firstArm]) => ({ case: id, reader: "short", run, firstArm })),
    exitCode: 0,
  };
  const alone = await both(["--plan", path, "--dry-run", "--evaluator", trap]);
  assert.deepEqual(alone.report, expected);
  assert.match(alone.text, /^marque experiment  dry-run\ncurrent vs next\n/);
  assert.match(alone.text, /Source      plan only\n  Planned     4 pairs, 8 attempts\n/);
  assert.match(alone.text, /lookup \/ short #2  first: candidate/);

  const recording = record(plan, { lookup, terms: hidden });
  const replayed = await both(["--plan", path, "--replay", "-", "--evaluator", trap, "--dry-run"], JSON.stringify(recording));
  assert.deepEqual(replayed.report, { ...expected, source: "replay" });
  assert.match(replayed.text, /replay validated/);
  await rejects(["--plan", path, "--replay", "-", "--dry-run"], /exactly the 4 planned pairs/, JSON.stringify({ ...recording, pairs: [] }));

  const livePlan = { ...plan, cases: plan.cases.map(c => ({ ...c, task: { ...c.task, showBy: undefined } })) };
  const checked = await both(["--plan", await file(livePlan), ...live(trap, trap, trap), "--evaluator", trap, "--dry-run"]);
  assert.deepEqual(checked.report, { ...expected, source: "live" });
  assert.match(checked.text, /live modules validated/);
  untouched();
});

test("a long schedule is shortened only for people", async () => {
  const { report, text } = await both(["--plan", await file({ ...grid, runs: 6 }), "--dry-run"]);
  assert.equal(report.schedule.length, 24);
  assert.equal(text.match(/first: /g).length, 20);
  assert.match(text, /and 4 more pairs\. Use --json for the full schedule\./);
});

test("help names the guide and fits in a terminal", async () => {
  for (const flag of ["--help", "-h"]) {
    const { code, text } = await human([flag]);
    assert.equal(code, 0);
    assert.match(text, /^Usage:\n[^]*  marque experiment --plan plan\.json --replay /);
    assert.match(text, /cli\/EXPERIMENT\.md/);
    for (const option of ["replay", "control", "candidate", "runner", "evaluator", "timeout-ms", "dry-run", "json"]) {
      assert.match(text, new RegExp(`^  --${option} `, "m"));
    }
  }
});

test("the included demo replays offline and takes no other inputs", async () => {
  const { report } = await both(["--demo"]);
  assert.deepEqual([report.source, ...verdictOf(report)], ["replay", "prefer_candidate", 0, ["thresholds_met"]]);
  const dry = await both(["--demo", "--dry-run"]);
  assert.deepEqual([dry.report.dryRun, dry.report.planned, dry.report.exitCode], [true, report.planned, 0]);
  for (const extra of [["--plan", trap], ["--replay", "-"], ["--timeout-ms", "200"], ["--evaluator", trap], live(trap, trap, trap)]) {
    await rejects(["--demo", ...extra], /Use --demo alone or with --dry-run and --json/);
  }
  await rejects(["--demo", "--demo"], /only once/);
  untouched();
});

// --- Long labels in every report

test("the longest allowed labels stay within 80 columns in every kind of report", async () => {
  const long = c => c.repeat(48);
  const event = long("e"), fact = long("f"), bad = long("b");
  const spec = { task: "CANARY", start: "/products", expect: [event], forbid: [bad], showBy: { [fact]: 1 } };
  const seen = { ...get, events: [event], delivered: [fact], shown: [fact] };
  const complete = session([seen]), nothing = session([get]);
  const ids = [long("x"), long("y")];
  const plan = { control: long("m"), candidate: long("n"), readers: [long("r"), long("s")], cases: ids.map(id => kase(id, spec, true)), minNetWins: 1 };
  const won = { control: nothing, candidate: complete };
  for (const [decision, picks] of [
    ["prefer_candidate", { [ids[0]]: won, [ids[1]]: won }],
    ["blocked", { [ids[0]]: won, [ids[1]]: { control: complete, candidate: session([{ ...seen, events: [event, bad] }]) } }],
    ["review", { [ids[0]]: won, [ids[1]]: { control: complete, candidate: session([{ ...seen, shown: undefined }]) } }],
  ]) assert.equal((await play(plan, picks)).report.decision, decision);
  const optional = { ...plan, cases: ids.map(id => kase(id, spec)) };
  const lost = { control: complete, candidate: nothing };
  const kept = await play(optional, { [ids[0]]: lost, [ids[1]]: lost });
  assert.equal(kept.report.decision, "keep_control");
  assert.equal((await play(plan, { [ids[0]]: won, [ids[1]]: won }, ["--dry-run"])).report.exitCode, 0);
  const { report, flat } = await both(["--plan", await file(plan), "--replay", "-"],
    JSON.stringify(record(plan, {}, { control: complete, candidate: session([{ ...get, events: ["CANARY"] }]) })));
  assert.equal(report.exitCode, 5);
  assert.ok(report.error.startsWith(`Replay pair ${ids[0]}/${plan.readers[0]} run 1 candidate, request 1 needs events`));
  assert.match(flat, /run 1 candidate, request 1 needs events/);
  const { showBy: _, ...plain } = spec;
  const site = await file("export default () => { throw Error('CANARY') }", "mjs");
  const args = ["--plan", await file({ ...plan, cases: [kase(ids[0], plain)], readers: [plan.readers[0]] }), ...live(site, site, follower)];
  assert.equal((await both(args)).report.exitCode, 4);
});
