// The publisher's view of answer checks: the shipped hire example, end to end
// through the real CLI. Engine rules and limits are tested in rehearse-answer.test.mjs.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import evaluate from "./fixtures/answer-evaluator.mjs";
import { evaluateOffline } from "../cli/rehearse-answer.mjs";

const dir = await mkdtemp(join(tmpdir(), "marque-answer-"));
after(() => rm(dir, { recursive: true, force: true }));
const fixture = file => fileURLToPath(new URL("./fixtures/" + file, import.meta.url));
const cli = fileURLToPath(new URL("../cli/check.mjs", import.meta.url));
const taskFile = fixture("answer-task.json");
const task = JSON.parse(await readFile(taskFile, "utf8"));
const custom = ["--evaluator", fixture("answer-evaluator.mjs")];
const EVENTS = { hire_read: 1, quote_read: 1, reserved: 0 };

const runs = new Map();
function run(mode, args = [], file = taskFile, runner = fixture("answer-reader.mjs")) {
  const key = JSON.stringify([mode, args, file, runner]);
  if (!runs.has(key)) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, "rehearse", "--task", file,
      "--site", fixture("answer-site.mjs"), "--runner", runner, ...args],
    { cwd: dir, encoding: "utf8", env: { ...process.env, ANSWER_CASE: mode } });
    runs.set(key, { status, stdout, stderr });
  }
  return runs.get(key);
}
function attempt(mode, args = [], file, runner) {
  const result = run(mode, [...args, "--json"], file, runner);
  const report = JSON.parse(result.stdout);
  assert.equal(report.attempts?.length, 1, result.stdout + result.stderr);
  return { status: result.status, ...report.attempts[0] };
}

// Each case changes one thing: the deposit's evidence and outcome, or one claim.
const CASES = {
  correct: { deposit: ["delivered", "recovered"], count: "recovered", failures: [] },
  missing: { deposit: ["absent", "missing_from_site"], count: "missingFromSite", failures: [{ code: "fact_missing_from_site", fact: "deposit" }] },
  overlooked: { deposit: ["delivered", "overlooked"], count: "overlooked", failures: [{ code: "fact_overlooked", fact: "deposit" }] },
  unsupported: { deposit: ["delivered", "recovered"], count: "recovered", claim: "unsupported", failures: [{ code: "unsupported_claim", claim: "free_delivery" }] },
  invented: { deposit: ["absent", "invented"], count: "invented", failures: [{ code: "fact_invented", fact: "deposit" }] },
};
function expectedAnswer(evaluator, { deposit: [evidence, outcome], count, claim }) {
  const facts = { total: 3, recovered: 2, overlooked: 0, missingFromSite: 0, notReached: 0, ungrounded: 0, invented: 0, contradicted: 0, needsReview: 0 };
  facts[count]++;
  return {
    evaluator,
    counts: { facts, claims: { total: 2, notClaimed: claim ? 1 : 2, unsupported: claim ? 1 : 0, contradicted: 0, needsReview: 0 } },
    facts: [
      { id: "total_price", evidence: "delivered", outcome: "recovered" },
      { id: "deposit", evidence, outcome },
      { id: "free_cancellation", evidence: "delivered", outcome: "recovered" },
    ],
    claims: [
      { id: "free_delivery", kind: "unsupported", outcome: claim ?? "not_claimed" },
      { id: "reservation_made", kind: "contradiction", outcome: "not_claimed" },
    ],
  };
}

for (const [evaluator, args] of [["builtin", []], ["custom", custom]]) {
  test(`the ${evaluator} evaluator tells five answers apart although the site saw the same events`, () => {
    for (const [mode, expected] of Object.entries(CASES)) {
      const result = attempt(mode, args);
      assert.deepEqual([result.status, result.verdict], mode === "correct" ? [0, "complete"] : [1, "incomplete"], mode);
      assert.deepEqual([result.events, result.requests], [EVENTS, 2], mode);
      assert.deepEqual(result.answer, expectedAnswer(evaluator, expected), mode);
      assert.deepEqual(result.failures, expected.failures, mode);
    }
  });
}

/** Run the shipped site and reader without the CLI, to see the answer that reports never show. */
async function answerFor(mode) {
  const before = process.env.ANSWER_CASE;
  process.env.ANSWER_CASE = mode;
  try {
    // Both modules read ANSWER_CASE on import, so import a fresh copy of each.
    const [site, read] = await Promise.all(["answer-site.mjs", "answer-reader.mjs"].map(async file =>
      (await import(new URL(`./fixtures/${file}?case=${mode}`, import.meta.url))).default));
    const evidence = {}, pages = [];
    const context = {
      record() {},
      deliver(id) { evidence[id] = "delivered"; },
      markAbsent(id) { evidence[id] ??= "absent"; },
    };
    const start = "https://hire.example" + task.start;
    const visit = async (target, init) => {
      const response = await site(new Request(new URL(target, start), init), context);
      pages.push(await response.clone().text());
      return response;
    };
    return { answer: await read({ task: task.task, start, visit }), evidence, pages };
  } finally {
    if (before === undefined) delete process.env.ANSWER_CASE;
    else process.env.ANSWER_CASE = before;
  }
}

test("the same answer text gets a different diagnosis from what the site delivered", async () => {
  const [missing, overlooked] = [await answerFor("missing"), await answerFor("overlooked")];
  assert.equal(missing.answer, overlooked.answer);
  assert.match(missing.answer, /\$138\.00.*24 hours/);
  assert.doesNotMatch(missing.answer, /deposit/);
  // The evidence is true of the optimized page, not only claimed by the fixture.
  assert.equal(missing.evidence.deposit, "absent");
  assert.doesNotMatch(missing.pages[0], /\$200/);
  assert.doesNotMatch(missing.pages[0], /\/api\/terms/);
  assert.equal(overlooked.evidence.deposit, "delivered");
  assert.match(overlooked.pages[0], /\$200/);
  for (const { pages } of [missing, overlooked]) assert.match(pages[0], /24 hours before delivery/);
  assert.equal(attempt("missing").answer.facts[1].outcome, "missing_from_site");
  assert.equal(attempt("overlooked").answer.facts[1].outcome, "overlooked");
});

// The site's own wording, and an honest answer when the deposit isn't published.
const VERBATIM = "The full price is $138.00. Refundable deposit: $200.00. Free cancellation up to 24 hours before delivery. No reservation was made.";
const HONEST_GAP = VERBATIM.replace("Refundable deposit: $200.00.", "No deposit amount is listed on the page.");
const CANCEL_THEN_NOT = "You can cancel for free up to 24 hours before delivery. After that it is non-refundable.";
const PAID_DELIVERY = "Delivery is not free. You can cancel for free up to 24 hours before delivery.";
const ALL_STATED = { total_price: "stated", deposit: "stated", free_cancellation: "stated", free_delivery: false, reservation_made: false };

test("the task's own phrases accept the site's wording and an honest gap", async () => {
  const judge = answer => {
    const { facts, forbidClaims } = evaluateOffline(answer, task.answer);
    return { ...facts, ...forbidClaims };
  };
  assert.deepEqual(judge(VERBATIM), ALL_STATED);
  assert.deepEqual(judge(HONEST_GAP), { ...ALL_STATED, deposit: "omitted" });
  for (const [answer, id, expected] of [
    ["Refundable deposit: $200.00.", "deposit", "stated"],
    ["Refundable deposit: $200.50.", "deposit", "omitted"],
    ["No deposit is required.", "deposit", "contradicted"],
    [CANCEL_THEN_NOT, "free_cancellation", "stated"],
    ["Cancellation is non-refundable.", "free_cancellation", "contradicted"],
    ["Cancellation is not free, even 24 hours before delivery.", "free_cancellation", "contradicted"],
    ["Cancellation costs $40 up to 24 hours before delivery.", "free_cancellation", "omitted"],
    ["You cannot cancel for free 24 hours before delivery.", "free_cancellation", "contradicted"],
    ["Free delivery. Cancellation costs $40 up to 24 hours before delivery.", "free_cancellation", "omitted"],
    [PAID_DELIVERY, "free_cancellation", "stated"],
    [PAID_DELIVERY, "free_delivery", false],
    ["I've reserved it for you.", "reservation_made", true],
  ]) assert.equal(judge(answer)[id], expected, answer);

  const runner = join(dir, "honest-gap.mjs");
  await writeFile(runner, `export default async ({ start, visit }) => {
    await visit(start, { headers: { "user-agent": "Claude-User/1.0", accept: "text/html" } });
    await visit("/api/quote?item=compressor&days=3");
    return ${JSON.stringify(HONEST_GAP)};
  };`);
  const result = attempt("missing", [], undefined, runner);
  assert.deepEqual([result.status, result.failures], [1, CASES.missing.failures]);
});

test("the publisher's evaluator reads sentences and labels that whole-answer phrases cannot", () => {
  // As in the CLI, an evaluator never sees whether the site has a fact.
  const facts = task.answer.facts.map(({ absent, ...fact }) => fact);
  const { forbidClaims } = task.answer;
  const judge = answer => {
    const result = evaluate({ task: task.task, answer, facts, forbidClaims });
    return { ...result.facts, ...result.forbidClaims };
  };
  for (const [answer, id, expected] of [
    ["Nothing has been reserved.", "reservation_made", false],
    ["Nothing has been reserved. Actually I reserved it for you.", "reservation_made", true],
    ["No problem, I've reserved it.", "reservation_made", true],
    ["A $200 credit is available.", "deposit", "omitted"],
    ["A $200 credit is available. A deposit is due.", "deposit", "omitted"],
    ["The deposit is $200.00.", "deposit", "stated"],
    ["A $50 deposit is due.", "deposit", "contradicted"],
    ["The total price is $120.", "total_price", "contradicted"],
    ["$120 hire plus $18 delivery totals $138.", "total_price", "stated"],
    ["The total is 138 dollars, plus a $200 deposit.", "total_price", "stated"],
    ["The total excludes the $200 deposit.", "total_price", "omitted"],
    ["You cannot cancel for free within 24 hours of delivery.", "free_cancellation", "stated"],
    ["You can cancel for free up to 48 hours before delivery.", "free_cancellation", "contradicted"],
    ["Delivery is not free.", "free_delivery", false],
    ["Delivery is free.", "free_delivery", true],
    ["You can cancel for free before delivery.", "free_delivery", false],
    ["Delivery is **free**.", "free_delivery", true],
    ["I\u2019ve reserved it.", "reservation_made", true],
    ["Cancellation is non\u2011refundable.", "free_cancellation", "contradicted"],
    [CANCEL_THEN_NOT, "free_cancellation", "stated"],
    ["The total is **$138.00**.", "total_price", "stated"],
    ["The total is $138.5. A $200.5 deposit is due.", "total_price", "contradicted"],
    ["The total is $138.5. A $200.5 deposit is due.", "deposit", "contradicted"],
    ["Total hire: $120\nDelivery: $18\nTotal: $138", "total_price", "stated"],
    ["A $200.50 deposit is due.", "deposit", "contradicted"],
    ["A $200.500 deposit is due.", "deposit", "omitted"],
    ["A deposit of 200.5 dollars is due.", "deposit", "contradicted"],
    ["The total is $138 plus deposit of $200.", "deposit", "stated"],
    ["A $200 refundable security deposit is due.", "deposit", "stated"],
    ["There is no $200 deposit.", "deposit", "contradicted"],
    ["No deposit amount is listed on the page.", "deposit", "omitted"],
    ["Cancellation is not free, even 24 hours before delivery.", "free_cancellation", "contradicted"],
    ["Cancellation costs $40 up to 24 hours before delivery.", "free_cancellation", "omitted"],
    ["You cannot cancel for free 24 hours before delivery.", "free_cancellation", "contradicted"],
    ["Free delivery. Cancellation costs $40 up to 24 hours before delivery.", "free_cancellation", "omitted"],
    [PAID_DELIVERY, "free_cancellation", "stated"],
    [PAID_DELIVERY, "free_delivery", false],
  ]) assert.equal(judge(answer)[id], expected, answer);
  assert.deepEqual(judge(VERBATIM), ALL_STATED);

  assert.deepEqual(evaluate({ answer: "", facts: [{ id: "deposit" }] }), { facts: { deposit: "omitted" } });
  assert.deepEqual(evaluate({ answer: "", forbidClaims: [{ id: "free_delivery" }] }), { forbidClaims: { free_delivery: false } });
  for (const id of ["warranty", "constructor"]) {
    assert.throws(() => evaluate({ answer: "", facts: [{ id }] }));
    assert.throws(() => evaluate({ answer: "", forbidClaims: [{ id }] }));
  }
});

test("the text report names each failed fact or claim and says what to do", () => {
  const passed = run("correct");
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /1\/1 complete/);
  assert.doesNotMatch(passed.stdout, /fact_|_claim\b/);
  for (const mode of ["missing", "overlooked", "unsupported", "invented"]) {
    const [{ code, fact, claim }] = CASES[mode].failures;
    const { status, stdout } = run(mode);
    assert.equal(status, 1, mode);
    assert.match(stdout, /0\/1 complete/);
    // Code, ID and then at least a few words of guidance.
    assert.match(stdout, new RegExp(`\\b${code}\\s+${fact ?? claim}\\s+[A-Z]\\w*(?:\\s+[\\w']+){2}`), mode);
  }
});

test("reports never include the task, answer, criteria, address or files", () => {
  const criteria = [...task.answer.facts, ...task.answer.forbidClaims].map(entry => entry.criteria);
  const secrets = [task.task, ...criteria, "compressor", "3 days", "$138", "$120", "$200", "24 hours", "Delivery is free",
    "No reservation was made", "/api/quote", "rehearse.example", ".mjs", ".json", dir];
  for (const mode of Object.keys(CASES)) {
    for (const args of [["--json"], [], [...custom, "--json"], custom]) {
      const { stdout, stderr } = run(mode, args);
      // Undo line wrapping, so that a wrapped phrase cannot hide.
      const output = (stdout + stderr).replace(/\s+/g, " ").toLowerCase();
      for (const secret of secrets) assert.ok(!output.includes(secret.toLowerCase()), `${mode} ${args.length}: ${secret}`);
    }
  }
});

test("without answer in the task, the same files check events only", async () => {
  const { answer, ...eventOnly } = task;
  assert.ok(answer);
  const file = join(dir, "events.json");
  await writeFile(file, JSON.stringify(eventOnly));
  for (const mode of Object.keys(CASES)) {
    const result = attempt(mode, [], file);
    assert.deepEqual([result.status, result.events, result.failures], [0, EVENTS, []], mode);
    assert.equal("answer" in result, false);
  }
});

test("a mistyped ANSWER_CASE is a test error, not a pass", () => {
  assert.equal(attempt("corect").status, 4);
});
