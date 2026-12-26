// Engine rules and limits for opt-in answer checks. The shipped hire example
// is tested end to end in answer-verification.test.mjs.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { runCli } from "../cli/check.mjs";
import { evaluateOffline } from "../cli/rehearse-answer.mjs";

// Every module path has CANARY in it, and run() rejects any report that repeats it.
const dir = await mkdtemp(join(tmpdir(), "marque-CANARY-"));
after(() => rm(dir, { recursive: true, force: true }));
let n = 0;
const unused = ext => join(dir, `CANARY ${++n}.${ext}`);
async function local(text, ext = "mjs") {
  const path = unused(ext);
  await writeFile(path, text);
  return path;
}
const js = JSON.stringify;
const noLeak = text => assert.doesNotMatch(text, /CANARY|https:\/\/|\.mjs:\d/);
async function run(args) {
  let out = "", err = "";
  const code = await runCli(["rehearse", ...args], {
    stdout: { write: text => { out += text; } },
    stderr: { write: text => { err += text; } },
  });
  noLeak(out + err);
  return { code, out, err, ...(args.includes("--json") && { report: JSON.parse(out) }) };
}
/** Try each case, a few at a time, since every attempt starts its own workers. */
async function each(cases, check) {
  const queue = [...cases];
  await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await check(queue.shift()); }));
}

// An answer states a fact or makes a claim with "Has <id>." and contradicts a
// fact with "No <id>." The final period keeps one id from matching another.
const has = id => ({ all: [`has ${id}.`] });
const fact = (id, extra) => ({ id, match: has(id), contradict: { any: [`no ${id}.`] }, ...extra });
const claim = (id, extra) => ({ id, match: has(id), ...extra });
const price = { facts: [fact("price")], forbidClaims: [claim("free")] };
const task = { start: "/hire", task: "Find the price. CANARY.", expect: ["read"], answer: price };
const { answer: _, ...eventOnly } = task;
const site = (body = 'deliver("price");') =>
  `export default (request, { record, deliver, markAbsent }) => { record("read"); ${body} return new Response("CANARY"); }`;
const pages = body => site(`const { pathname } = new URL(request.url); ${body}`);
const returns = (value, more = "") => `export default async ({ start, visit }) => { await visit(start); ${more} return ${value}; }`;
const says = (answer, more) => returns(js(answer), more);
const PASS = "CANARY. Has price.";
const VERDICT = '{ facts: { price: "stated" }, forbidClaims: { free: false } }';
const NEAR_REVIEW = ["needsReview", "needs-review", "needs review", "NEEDS_REVIEW", "needs_review ", "review", "unknown", ""].map(v => js(v));
const evaluator = (body = `return ${VERDICT};`) => `export default async ({ task, answer, facts, forbidClaims }) => { ${body} }`;
const sleep = ms => `await new Promise(resolve => setTimeout(resolve, ${ms}));`;

async function simulate({ spec = task, answer, rubric, on = site(), runner = says(answer ?? PASS), judge, args = [], json = true } = {}) {
  const params = ["--task", await local(js(rubric ? { ...spec, answer: rubric } : spec), "json"), "--site", await local(on), "--runner", await local(runner)];
  if (judge) params.push("--evaluator", await local(judge));
  return run([...params, ...(json ? ["--json"] : []), ...args]);
}
const one = ({ report }) => report.attempts[0];
const codes = result => one(result).failures.map(({ code }) => code);
const outcomes = rows => Object.fromEntries(rows.map(({ id, outcome }) => [id, outcome]));
/** A test error ends the rehearsal without an answer, whatever was requested. */
async function stops(options, error) {
  const result = await simulate({ ...options, args: ["--runs", "3", ...(options.args ?? [])] });
  const { runs, requested, completed } = result.report;
  assert.deepEqual([result.code, runs, requested, completed, one(result).verdict, one(result).error], [4, 1, 3, 0, "error", error], js(options));
  assert.equal("answer" in one(result), false);
}

// --- Outcomes and counts

const SAID = {
  recovered: ["delivered", "Has"], overlooked: ["delivered", ""],
  missing_in_task: ["absent", "", "missing_from_site"], missing_on_site: ["absent", "", "missing_from_site"],
  not_reached: ["not_delivered", ""], ungrounded: ["not_delivered", "Has"],
  invented_in_task: ["absent", "Has", "invented"], invented_on_site: ["absent", "Has", "invented"],
  wrong_delivered: ["delivered", "No", "contradicted"], wrong_unseen: ["not_delivered", "No", "contradicted"],
  wrong_absent: ["absent", "No", "contradicted"],
};
const everyFact = {
  facts: Object.keys(SAID).map(id => fact(id, /in_task|wrong_absent/.test(id) ? { absent: true } : {})),
  forbidClaims: [
    claim("quiet"), claim("quiet_denial", { kind: "contradiction" }),
    claim("implied"), claim("explicit", { kind: "unsupported" }), claim("denied", { kind: "contradiction" }),
  ],
};
// The unvisited page would deliver the two facts that this reader never reached.
const everySite = pages(`
  if (pathname === "/terms") for (const id of ["not_reached", "ungrounded"]) deliver(id);
  else {
    for (const id of ["recovered", "overlooked", "wrong_delivered"]) deliver(id);
    for (const id of ["missing_on_site", "invented_on_site"]) markAbsent(id);
  }`);
const everyAnswer = [...Object.entries(SAID).filter(([, [, said]]) => said).map(([id, [, said]]) => `${said} ${id}.`),
  "Has implied.", "Has explicit.", "Has denied."].join(" ");

test("site evidence and the answer give seven fact and three claim outcomes, with exact counts", async () => {
  const same = `const says = (word, id) => answer.includes(word + " " + id + ".");
    return {
      facts: Object.fromEntries(facts.map(({ id }) => [id, says("No", id) ? "contradicted" : says("Has", id) ? "stated" : "omitted"])),
      forbidClaims: Object.fromEntries(forbidClaims.map(({ id }) => [id, says("Has", id)])),
    };`;
  await each([["builtin"], ["custom", evaluator(same)]], async ([name, judge]) => {
    const result = await simulate({ rubric: everyFact, on: everySite, answer: everyAnswer, judge });
    const { answer, failures, verdict } = one(result);
    assert.deepEqual([result.code, verdict, answer.evaluator], [1, "incomplete", name]);
    const rows = Object.entries(SAID).map(([id, [evidence, , outcome = id]]) => ({ id, evidence, outcome }));
    assert.deepEqual(answer.facts, rows);
    assert.deepEqual(answer.counts.facts, {
      total: 11, recovered: 1, overlooked: 1, missingFromSite: 2, notReached: 1, ungrounded: 1, invented: 2, contradicted: 3, needsReview: 0,
    });
    const { total, ...parts } = answer.counts.facts;
    assert.equal(Object.values(parts).reduce((a, b) => a + b), total);
    assert.deepEqual(answer.claims, [
      { id: "quiet", kind: "unsupported", outcome: "not_claimed" },
      { id: "quiet_denial", kind: "contradiction", outcome: "not_claimed" },
      { id: "implied", kind: "unsupported", outcome: "unsupported" },
      { id: "explicit", kind: "unsupported", outcome: "unsupported" },
      { id: "denied", kind: "contradiction", outcome: "contradicted" },
    ]);
    assert.deepEqual(answer.counts.claims, { total: 5, notClaimed: 2, unsupported: 2, contradicted: 1, needsReview: 0 });
    assert.deepEqual(failures, [
      ...rows.slice(1).map(({ id, outcome }) => ({ code: `fact_${outcome}`, fact: id })),
      { code: "unsupported_claim", claim: "implied" }, { code: "unsupported_claim", claim: "explicit" },
      { code: "contradicted_claim", claim: "denied" },
    ]);
  });
});

test("a rubric can list only facts or only claims", async () => {
  const noFacts = { total: 0, recovered: 0, overlooked: 0, missingFromSite: 0, notReached: 0, ungrounded: 0, invented: 0, contradicted: 0, needsReview: 0 };
  const noClaims = { total: 0, notClaimed: 0, unsupported: 0, contradicted: 0, needsReview: 0 };
  const facts = [fact("price")], forbidClaims = [claim("free")];
  await each([
    [{ facts }, PASS, 0, { ...noFacts, total: 1, recovered: 1 }, noClaims],
    [{ facts, forbidClaims: [] }, "Nothing.", 1, { ...noFacts, total: 1, overlooked: 1 }, noClaims],
    [{ forbidClaims }, PASS, 0, noFacts, { ...noClaims, total: 1, notClaimed: 1 }],
    [{ facts: [], forbidClaims }, "Has free.", 1, noFacts, { ...noClaims, total: 1, unsupported: 1 }],
  ], async ([rubric, answer, code, factCounts, claimCounts]) => {
    const result = await simulate({ rubric, answer });
    assert.equal(result.code, code);
    assert.deepEqual(one(result).answer.counts, { facts: factCounts, claims: claimCounts });
  });
});

// --- Site evidence

test("delivery anywhere outranks absence on one page, in either order", async () => {
  await each(['pathname === "/hire"', 'pathname !== "/hire"'], async absentHere => {
    const result = await simulate({
      on: pages(`if (${absentHere}) markAbsent("price"); else deliver("price");`), runner: says(PASS, 'await visit("/terms");'),
    });
    assert.equal(result.code, 0);
    assert.deepEqual(one(result).answer.facts, [{ id: "price", evidence: "delivered", outcome: "recovered" }]);
  });
});

test("a site cannot deliver a fact that the task declares absent", async () => {
  const rubric = { facts: [fact("price", { absent: true })] };
  await stops({ rubric }, "invalid_evidence");
  const agreed = await simulate({ rubric, on: site('markAbsent("price");') });
  assert.deepEqual([agreed.code, codes(agreed)], [1, ["fact_invented"]]);
});

test("evidence for other facts is ignored, so tasks can share a site", async () => {
  await each([task, eventOnly], async spec => {
    const result = await simulate({ spec, on: site('deliver("price"); deliver("private_label"); markAbsent("private_label"); markAbsent("free");') });
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.out, /private_label/);
    assert.equal("answer" in one(result), "answer" in spec);
  });
});

test("misused evidence calls stop the rehearsal, even if the site catches the error", async () => {
  const misuse = call => site(`try { ${call} } catch {}`);
  await each([
    ...["deliver", "markAbsent"].flatMap(name => [
      ...['"BAD ID CANARY"', '""', "42", ""].map(id => [misuse(`${name}(${id});`), "invalid_evidence"]),
      [misuse(`for (let i = 0; i < 513; i++) ${name}("price");`), "evidence_limit"],
      // Call after the response, from a timer and then from the next request.
      [site(`setTimeout(() => { try { ${name}("price"); } catch {} }, 20);`), "invalid_evidence", sleep(5000)],
      [`let saved; ${site(`saved?.("price"); saved ??= ${name};`)}`, "invalid_evidence", 'await visit("/terms");'],
    ]),
    [misuse('for (let i = 0; i < 257; i++) { deliver("price"); markAbsent("other"); }'), "evidence_limit"],
  ], ([on, error, more]) => stops({ on, runner: says(PASS, more) }, error));
  await stops({ spec: eventOnly, on: misuse('deliver("BAD ID CANARY");') }, "invalid_evidence");
  assert.equal((await simulate({ on: site('for (let i = 0; i < 512; i++) deliver("price");') })).code, 0);
});

// --- Events and answers

test("neither a good answer nor complete events excuse a failure of the other", async () => {
  const spec = { ...task, expect: ["read", "paid"], forbid: ["guessed"], once: ["paid"], budget: { event: "paid", maxMinor: 100 } };
  await each([
    ['record("paid", 100);', []],
    ["", [{ code: "missing_event", event: "paid" }]],
    ['record("guessed"); record("paid", 1);', [{ code: "forbidden_event", event: "guessed" }]],
    ['record("paid", 1); record("paid", 1);', [{ code: "duplicate_event", event: "paid" }]],
    ['record("paid", 101);', [{ code: "over_budget", event: "paid" }]],
    ['record("paid");', [{ code: "unknown_total", event: "paid" }]],
  ], async ([body, failures]) => {
    const result = await simulate({ spec, on: site(`deliver("price"); ${body}`) });
    assert.equal(result.code, failures.length ? 1 : 0);
    assert.deepEqual(one(result).failures, failures);
    assert.deepEqual(outcomes(one(result).answer.facts), { price: "recovered" });
  });
  const early = await simulate({ spec: { ...task, expect: ["paid", "read"] }, on: site('deliver("price"); record("paid");') });
  assert.deepEqual([early.code, one(early).failures], [1, [{ code: "out_of_order", event: "read" }]]);
  assert.equal(one(early).answer.counts.facts.recovered, 1);

  await each([["Nothing.", ["fact_overlooked"]], ["Has price. Has free.", ["unsupported_claim"]]], async ([answer, expected]) => {
    const result = await simulate({ answer });
    assert.deepEqual([result.code, codes(result), one(result).events], [1, expected, { read: 1 }]);
  });
  const both = await simulate({ spec, answer: "Has free." });
  assert.deepEqual(codes(both), ["missing_event", "fact_overlooked", "unsupported_claim"]);
});

test("an answer after a broken visit rule is not judged", async () => {
  await each([
    ['await visit("/elsewhere")', "wrong_start"],
    ['await visit("https://another.example/CANARY")', "invalid_request"],
    ["await visit(start); await visit(start)", "request_limit"],
  ], async ([operation, failure]) => {
    const runner = `export default async ({ start, visit }) => { try { ${operation} } catch {} return ${js(PASS)}; }`;
    const result = await simulate({ spec: { ...task, maxRequests: 1 }, runner });
    assert.deepEqual([result.code, codes(result)[0], "answer" in one(result)], [1, failure, false]);
  });
});

// --- Built-in phrase rules

const verdict = (answer, match, contradict) => evaluateOffline(answer, { facts: [{ id: "x", match, contradict }], forbidClaims: [] }).facts.x;
const finds = (answer, match) => {
  const { facts, forbidClaims } = evaluateOffline(answer, { facts: [{ id: "x", match }], forbidClaims: [{ id: "y", match }] });
  assert.equal(forbidClaims.y, facts.x === "stated"); // both lists use the same rules
  return forbidClaims.y;
};

test("phrase rules combine all, any and none over the whole answer", () => {
  for (const [answer, rule, expected] of [
    ["red and blue", { all: ["red", "blue"] }, true], ["red", { all: ["red", "blue"] }, false],
    ["blue", { any: ["red", "blue"] }, true], ["green", { any: ["red", "blue"] }, false],
    ["red", { all: ["red"], any: ["blue", "green"] }, false], ["red green", { all: ["red"], any: ["blue", "green"] }, true],
    ["blue", { all: ["red"], any: ["blue"] }, false],
    ["red", { any: ["red"], none: ["blue"] }, true], ["red blue", { any: ["red"], none: ["green", "blue"] }, false],
    // One "not free" anywhere hides "free" everywhere, by design.
    ["Delivery is free. Cancellation is not free.", { all: ["free"], none: ["not free"] }, false],
    ["Delivery is free.", { all: ["free"], none: ["not free"] }, true],
    // A phrase is literal text, never a pattern.
    ["price", { all: ["pr.ce"] }, false], ["a (b", { all: ["(b"] }, true],
  ]) assert.equal(finds(answer, rule), expected, js([answer, rule]));

  const match = { all: ["deposit"] }, contradict = { any: ["no deposit"], none: ["except"] };
  assert.equal(verdict("A deposit is due.", match, contradict), "stated");
  assert.equal(verdict("There is no deposit.", match, contradict), "contradicted"); // match hits too
  assert.equal(verdict("There is no deposit except on weekends.", match, contradict), "stated");
  assert.equal(verdict("Nothing.", match, contradict), "omitted");
});

test("phrases match across Unicode forms, case and spacing, but not inside words or numbers", () => {
  for (const [answer, phrase, expected] of [
    ["＄２００ deposit", "$200", true], ["$200 deposit", "＄２００", true], ["The ﬁnal price", "final", true],
    ["cafe\u0301", "CAFÉ", true], ["FREE  \n\t Delivery", "free delivery", true], ["free\u00a0delivery", " Free   delivery ", true],
    ["$200", "$20", false], ["$20", "$20", true], ["$200, then $20", "$20", true],
    ["$12.50", "$12", false], ["$12,000", "$12", false], ["$12.", "$12", true], ["$12, plus tax", "$12", true], ["$12", "$12", true],
    ["12.50", "50", false], ["1,500", "50", false], ["1,500", "500", false], ["(50)", "50", true], ["in 2026. 50 left", "50", true],
    ["freedom", "free", false], ["carefree", "free", false], ["free-range", "free", true], ["24hours", "24", false],
    // The same guards hold beyond ASCII, including outside the BMP.
    ["freeé", "free", false], ["éfree", "free", false], ["café", "caf", false], ["naïve", "ve", false], ["бесплатно", "бес", false],
    ["free𐐷", "free", false], ["𐐷free", "free", false], ["free🚚", "free", true], ["“free”", "free", true],
    ["$20٠", "$20", false], ["٢٠٠", "٢٠", false], ["٢٠", "٢٠", true], ["$12.٥٠", "$12", false], ["٥,50", "50", false],
    ["$12.𐒠", "$12", false], ["𐒠.50", "50", false], ["$12.é", "$12", true],
  ]) assert.equal(finds(answer, { any: [phrase] }), expected, js([answer, phrase]));
});

test("scripts without spaces match inside a sentence, but never inside a number", () => {
  for (const [answer, phrase, expected] of [
    ["该网站提供免费送货服务。", "免费送货", true], ["配送は無料です", "無料", true], ["これはおとくです", "おとく", true], ["配送はフリーです", "フリー", true],
    ["จัดส่งฟรีครับ", "ฟรี", true], ["ການຈັດສົ່ງຟຣີສຳລັບທ່ານ", "ຟຣີ", true], ["ការដឹកជញ្ជូនឥតគិតថ្លៃសម្រាប់អ្នក", "ឥតគិតថ្លៃ", true],
    ["ပို့ဆောင်ခအခမဲ့ဖြစ်သည်", "အခမဲ့", true], ["𠮷野家𠮷", "野家", true], ["该网站提供送货服务。", "免费送货", false],
    ["需支付押金200元", "押金200", true], ["1押金200", "押金200", true], ["需支付押金2000元", "押金200", false], ["需支付押金200.50元", "押金200", false],
    ["需支付押金200元", "200元", true], ["需支付押金1200元", "200元", false], ["需支付押金1,200元", "200元", false],
    ["押金$200元", "$200", true], ["押金$2000元", "$200", false], ["需支付押金200元", "200", true], ["デリバリー200円", "200円", true],
    ["押金**200**元", "押金200元", true], ["免费*送货*", "免费送货", true], ["使用wifi服务", "wifi", true], ["使用wifi服务", "wif", false],
    // Thai, Lao, Khmer and Myanmar digits belong to those scripts, but are still digits.
    ["ราคา๒๐บาท", "๒๐", true], ["ราคา๒๐๐บาท", "๒๐", false], ["ราคา๑๒๐บาท", "๒๐", false], ["ราคา๒๐.๕๐บาท", "๒๐", false], ["ราคา๒๐๐บาท", "ราคา๒๐", false],
    ["໒໐໐", "໒໐", false], ["២០០", "២០", false], ["၂၀၀", "၂၀", false],
    // Scripts that do use spaces keep their word boundaries.
    ["무료배송", "무료", false], ["무료 배송", "무료", true], ["مجانية", "مجان", false],
  ]) assert.equal(finds(answer, { any: [phrase] }), expected, js([answer, phrase]));
});

test("curly quotes, Unicode hyphens and simple inline Markdown match plain phrases, and the reverse", () => {
  for (const [styled, plain] of [
    ["i\u2019ve reserved", "I've reserved"], ["i\u02bcve reserved", "I've reserved"], ["\u2018free\u2019", "'free'"], ["“free”", '"free"'],
    ...["\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2015", "\u2212"].map(dash => [`non${dash}refundable`, "non-refundable"]),
    ...["**free**", "*free*", "***free***", "_free_", "__free__", "**_free_**", "_**free**_", "*__free__*", "`free`", "**`free`**"].map(s => [s, "is free."]),
    ["(__free__)", "(free)"], ["`$200`", "$200"], ["**`$200`**", "$200"], ["*$200*", "$200"], ["**$200** deposit", "$200 deposit"],
    ["non-**refundable**", "non-refundable"], ["**foo_bar**", "foo_bar"], ["`foo_bar`", "foo_bar"], ["* Delivery is *free*", "* delivery is free"],
  ]) {
    const [a, b] = plain === "is free." ? [`Delivery is ${styled}.`, plain] : [`So ${styled}.`, plain];
    assert.equal(finds(a, { any: [b] }), true, js([a, b]));
    assert.equal(finds(`So ${plain}`, { any: [styled] }), true, js([plain, styled]));
  }
  assert.equal(finds("“free”", { any: ["free"] }), true);
});

test("names, arithmetic, footnotes, lists and fences are not mistaken for Markdown", () => {
  for (const [answer, kept, wrong] of [
    ["foo_bar_baz", ["foo_bar_baz"], ["foobarbaz", "bar"]], ["Use a_b_c.", ["a_b_c"], ["abc", "b"]], ["`foo_bar`", ["foo_bar"], ["foobar"]],
    ["foo__bar__baz", ["foo__bar__baz"], ["foobarbaz"]], ["é_bar_é", ["é_bar_é"], ["ébaré", "bar"]],
    ["2*3*4", ["2*3*4"], ["234", "3"]], ["5*10", ["5*10"], ["510"]], ["$200*3*", ["$200*3*", "$200"], ["$2003"]], ["foo*bar*baz", ["foo*bar*baz"], ["foobarbaz"]],
    ["2**3**4", ["2**3**4"], ["234"]], ["foo**bar**baz", ["foo**bar**baz"], ["foobarbaz"]],
    ["5 * 10 = 50 and 2 * 3 = 6", ["5 * 10 = 50 and 2 * 3 = 6"], ["5 10", "2 3", "510"]],
    ["$200* and $300*", ["$200* and $300*", "$200", "$300"], ["$200 and $300", "$20"]],
    ["* Delivery is $18\n* Deposit is $200", ["* delivery is $18 * deposit is $200"], ["$18 deposit"]],
    ["*Delivery is $18\n*Deposit is $200", ["*delivery is $18 *deposit is $200"], ["$18 deposit"]],
    ["```\nfree\n```", ["``` free ```"], []], ["``free``", ["``free``"], []], ["****free****", ["****free****"], []], ["**free*", ["**free*"], []],
    [`*${"x".repeat(200)}*`, ["x".repeat(200)], ["*"]], [`*${"x".repeat(201)}*`, ["*"], []],
  ]) {
    for (const phrase of kept) assert.equal(finds(answer, { any: [phrase] }), true, js([answer, phrase]));
    for (const phrase of wrong) assert.equal(finds(answer, { any: [phrase] }), false, js([answer, phrase]));
  }
  for (const marks of ["*", "**", "***", "_", "`", "```"]) assert.equal(finds(`a ${marks} b`, { any: [marks] }), true); // never reduced to nothing
});

test("64 KiB of Markdown markers is judged quickly", () => {
  for (const unit of ["*", "_", "`", "* ", "*a", "a*", "_a", "a_", "`a", "` ", "**a", "a**", "* ** ", "*a** ", "*a* ", "**_a_** ", "*_`", "*\n"]) {
    const answer = unit.repeat(Math.floor(65536 / unit.length));
    const times = Array.from({ length: 3 }, () => { // CPU time, since a busy machine stretches the wall clock
      const started = process.cpuUsage();
      assert.equal(finds(answer, { any: ["free"] }), false);
      const { user, system } = process.cpuUsage(started);
      return (user + system) / 1000;
    });
    assert.ok(Math.min(...times) < 100, `${js(unit)} took ${Math.round(Math.min(...times))} ms`);
  }
});

test("an id that names an inherited property is still judged on its own", async () => {
  const cases = [
    [{ facts: [fact("constructor")], forbidClaims: [claim("free")] }, "fact_ungrounded", '{ facts: { constructor: "stated" }, forbidClaims: { free: false } }', "{ facts: {}, forbidClaims: { free: false } }"],
    [{ facts: [fact("price")], forbidClaims: [claim("constructor")] }, "unsupported_claim", '{ facts: { price: "stated" }, forbidClaims: { constructor: true } }', '{ facts: { price: "stated" }, forbidClaims: {} }'],
  ];
  await each(cases.flatMap(([rubric, code, full, partial]) => [
    [{ rubric, answer: "Has price. Has constructor." }, [code]], [{ rubric, judge: evaluator(`return ${full};`) }, [code]],
    [{ rubric, judge: evaluator(`return ${partial};`) }],
    [{ rubric, answer: "Has price." }, rubric.facts[0].id === "price" ? [] : ["fact_not_reached"]],
  ]), async ([options, expected]) => {
    if (!expected) return stops(options, "evaluator_error");
    assert.deepEqual(codes(await simulate(options)), expected);
  });
});

// --- The runner's answer

test("an event-only task ignores whatever the runner returns", async () => {
  const report = {
    tool: "marque rehearse", runs: 1, requested: 1, completed: 1,
    attempts: [{ verdict: "complete", requests: 1, notFound: 0, events: { read: 1 }, failures: [] }], exitCode: 0,
  };
  const values = ["undefined", "null", "42", "{ complete: true }", '""', "() => {}", js(PASS), '"x".repeat(70000)'];
  await each(values, async value => {
    const options = { spec: eventOnly, runner: returns(value) };
    assert.equal((await simulate(options)).out, js(report, null, 2) + "\n");
    assert.equal((await simulate({ ...options, json: false })).out, "marque rehearse  1/1 complete\n\n1. complete  (1 request)\n   read × 1\n");
  });
});

test("an answer must be a string of at most 64 KiB in UTF-8", async () => {
  await each([
    "undefined", "null", "{ complete: true }", "42", `[${js(PASS)}]`, `new String(${js(PASS)})`,
    '"x".repeat(65537)', '"😀".repeat(16385)', '"漢".repeat(21846)',
  ], value => stops({ runner: returns(value) }, "invalid_answer"));
  await each(['"x".repeat(65536)', '"😀".repeat(16384)', '"漢".repeat(21845)'], async value => {
    assert.equal((await simulate({ rubric: { forbidClaims: [claim("free")] }, runner: returns(value) })).code, 0);
  });
});

test("a blank answer omits every fact and never reaches a custom evaluator", async () => {
  const rubric = {
    facts: [fact("price"), fact("terms"), fact("declared", { absent: true }), fact("marked")],
    forbidClaims: [claim("free"), claim("booked", { kind: "contradiction" })],
  };
  const loaded = unused("txt");
  const spy = `import { writeFileSync } from "node:fs"; writeFileSync(${js(loaded)}, ""); throw Error("CANARY");`;
  await each(["", "  \n\t "].flatMap(answer => [[answer], [answer, spy]]), async ([answer, judge]) => {
    const result = await simulate({ rubric, on: site('deliver("price"); markAbsent("marked");'), answer, judge });
    assert.equal(result.code, 1);
    assert.deepEqual(one(result).failures, [
      { code: "missing_answer" }, { code: "fact_overlooked", fact: "price" }, { code: "fact_not_reached", fact: "terms" },
      { code: "fact_missing_from_site", fact: "declared" }, { code: "fact_missing_from_site", fact: "marked" },
    ]);
    assert.deepEqual(outcomes(one(result).answer.claims), { free: "not_claimed", booked: "not_claimed" });
    const { evaluator, counts } = one(result).answer;
    assert.deepEqual([evaluator, counts.facts.needsReview, counts.claims.needsReview], [judge ? "custom" : "builtin", 0, 0]);
  });
  assert.equal(existsSync(loaded), false);
});

// --- Custom evaluators

test("a custom evaluator starts fresh each run and may grade criteria alone", async () => {
  const facts = [{ id: "price", criteria: "CANARY price" }], forbidClaims = [{ id: "free", criteria: "CANARY free" }];
  const fresh = (rubric, result) => `let seen = 0; ${evaluator(`
    if (seen++ || globalThis.seen || !task.includes("CANARY") || answer !== ${js(PASS)}) throw Error();
    if (JSON.stringify({ facts, forbidClaims }) !== ${js(js({ facts: [], forbidClaims: [], ...rubric }))}) throw Error();
    globalThis.seen = true; await null; return ${result};`)}`;
  await each([
    [{ facts, forbidClaims }, VERDICT], [{ facts }, '{ facts: { price: "stated" } }'], [{ facts }, '{ facts: { price: "stated" }, forbidClaims: {} }'],
    [{ forbidClaims }, "{ forbidClaims: { free: false } }"], [{ forbidClaims }, "{ facts: {}, forbidClaims: { free: false } }"],
  ], async ([rubric, result]) => {
    const { code, report } = await simulate({ rubric, judge: fresh(rubric, result), args: ["--runs", "3"] });
    assert.deepEqual([code, report.runs, report.completed], [0, 3, 3]);
    assert.ok(report.attempts.every(a => a.answer.evaluator === "custom" && !a.failures.length));
  });
});

test("an evaluator that fails or returns anything but a full verdict is a test error", async () => {
  const facts = value => `{ facts: ${value}, forbidClaims: { free: false } }`;
  const claims = value => `{ facts: { price: "stated" }, forbidClaims: ${value} }`;
  await each([
    'export default () => { throw Error("CANARY"); }', 'export default async () => { throw Error("CANARY"); }',
    'throw Error("CANARY");', "export default CANARY(", `export default ${VERDICT};`, "export const judge = () => {};",
    ...[
      "undefined", "null", "true", '"stated"', "[]", `[${VERDICT}]`, "{}", `new Map(Object.entries(${VERDICT}))`,
      facts("undefined"), facts("null"), facts("[]"), facts("{}"), facts('["stated"]'), facts('{ price: "stated", CANARY: "stated" }'), facts('{ other: "stated" }'),
      ...['"recovered"', '"CANARY"', '["stated"]', "true", "null", "undefined", "() => {}", 'Symbol("CANARY")', '["needs_review"]', ...NEAR_REVIEW].map(v => facts(`{ price: ${v} }`)),
      claims("undefined"), claims("null"), claims("{}"), claims("{ free: false, CANARY: false }"), claims("{ other: false }"),
      ...['"true"', "1", "0", "null", "undefined", "() => {}", '"stated"', '["needs_review"]', ...NEAR_REVIEW].map(v => claims(`{ free: ${v} }`)),
      `{ ...${VERDICT}, notes: "CANARY" }`, `{ ...${VERDICT}, [Symbol("CANARY")]: 1 }`, facts('{ price: "stated", [Symbol("CANARY")]: "stated" }'),
      facts('new Proxy({ price: "stated" }, {})'), // valid, but cannot be cloned
      facts('{ get price() { throw Error("CANARY"); } }'),
    ].map(value => evaluator(`return ${value};`)),
  ], judge => stops({ judge }, "evaluator_error"));
  await each(["process.exit(0);", "return new Promise(() => {});"], body => stops({ judge: evaluator(body) }, "evaluator_error"));
});

test("a custom evaluator never sees which facts are declared absent, but they still count", async () => {
  const rubric = {
    facts: [fact("gone", { absent: true }), fact("made_up", { absent: true, criteria: "c" }), fact("unread", { absent: false }), fact("guessed", { absent: false }), fact("price")],
    forbidClaims: [claim("free")],
  };
  const saved = unused("json");
  const judge = `import { writeFileSync } from "node:fs"; import { workerData } from "node:worker_threads"; ${evaluator(`
    writeFileSync(${js(saved)}, JSON.stringify({ own: facts.map(f => Object.hasOwn(f, "absent")), facts, forbidClaims, workerData }));
    const stated = ["made_up", "guessed", "price"];
    return { facts: Object.fromEntries(facts.map(({ id }) => [id, stated.includes(id) ? "stated" : "omitted"])), forbidClaims: { free: false } };`)}`;
  const expected = { gone: "missing_from_site", made_up: "invented", unread: "not_reached", guessed: "ungrounded", price: "recovered" };
  const custom = await simulate({ rubric, judge });
  assert.equal(custom.code, 1);
  assert.deepEqual(outcomes(one(custom).answer.facts), expected);
  const builtin = await simulate({ rubric, answer: "Has made_up. Has guessed. Has price." });
  assert.deepEqual(outcomes(one(builtin).answer.facts), expected);

  const saw = JSON.parse(await readFile(saved, "utf8"));
  assert.deepEqual(saw.own, rubric.facts.map(() => false));
  assert.deepEqual(saw.facts, rubric.facts.map(({ absent, ...rest }) => rest));
  assert.deepEqual(saw.forbidClaims, rubric.forbidClaims);
  assert.doesNotMatch(js(saw), /absent/);
});

// --- Verdicts that need review

const rules = (facts, forbidClaims = {}) => evaluator(`return ${js({ facts, forbidClaims })};`);
const undecided = rules({ price: "needs_review" }, { free: "needs_review" });

test("a custom evaluator can leave any fact or claim for review, without hiding what the site delivered", async () => {
  const FACTS = {
    recovered: ["delivered", "stated"], overlooked: ["delivered", "omitted"], invented: ["absent", "stated"], contradicted: ["delivered", "contradicted"],
    unsure_delivered: ["delivered", "needs_review"], unsure_unseen: ["not_delivered", "needs_review"],
    unsure_marked: ["absent", "needs_review"], unsure_declared: ["absent", "needs_review"],
  };
  const CLAIMS = {
    not_claimed: ["unsupported", false], unsupported: ["unsupported", true], contradicted_claim: ["contradiction", true, "contradicted"],
    unsure_unsupported: ["unsupported", "needs_review"], unsure_contradiction: ["contradiction", "needs_review"],
  };
  const pick = (from, i) => Object.fromEntries(Object.entries(from).map(([id, row]) => [id, row[i]]));
  const rubric = {
    facts: Object.keys(FACTS).map(id => fact(id, id === "unsure_declared" ? { absent: true } : {})),
    forbidClaims: Object.entries(CLAIMS).map(([id, [kind]]) => claim(id, { kind })),
  };
  const on = site(`for (const id of ["recovered", "overlooked", "contradicted", "unsure_delivered"]) deliver(id);
    for (const id of ["invented", "unsure_marked"]) markAbsent(id);`);
  const result = await simulate({ rubric, on, judge: rules(pick(FACTS, 1), pick(CLAIMS, 1)) });
  const { verdict, answer, failures } = one(result);
  assert.deepEqual([result.code, verdict, answer.evaluator], [1, "incomplete", "custom"]);
  assert.deepEqual(answer.facts, Object.entries(FACTS).map(([id, [evidence, said]]) => ({ id, evidence, outcome: said === "needs_review" ? said : id })));
  assert.deepEqual(answer.claims, Object.entries(CLAIMS).map(([id, [kind, said, outcome = id]]) => ({ id, kind, outcome: said === "needs_review" ? said : outcome })));
  assert.deepEqual(answer.counts, {
    facts: { total: 8, recovered: 1, overlooked: 1, missingFromSite: 0, notReached: 0, ungrounded: 0, invented: 1, contradicted: 1, needsReview: 4 },
    claims: { total: 5, notClaimed: 1, unsupported: 1, contradicted: 1, needsReview: 2 },
  });
  for (const { total, ...parts } of Object.values(answer.counts)) assert.equal(Object.values(parts).reduce((a, b) => a + b), total);
  assert.deepEqual(failures, [
    { code: "fact_overlooked", fact: "overlooked" }, { code: "fact_invented", fact: "invented" }, { code: "fact_contradicted", fact: "contradicted" },
    ...Object.keys(FACTS).slice(4).map(id => ({ code: "fact_needs_review", fact: id })),
    { code: "unsupported_claim", claim: "unsupported" }, { code: "contradicted_claim", claim: "contradicted_claim" },
    { code: "claim_needs_review", claim: "unsure_unsupported" }, { code: "claim_needs_review", claim: "unsure_contradiction" },
  ]);
});

test("an answer that needs review is incomplete, so later runs still happen", async () => {
  await each([
    [undecided, ["fact_needs_review", "claim_needs_review"]],
    [rules({ price: "needs_review" }, { free: false }), ["fact_needs_review"]], [rules({ price: "stated" }, { free: "needs_review" }), ["claim_needs_review"]],
  ], async ([judge, expected]) => {
    const { code, report } = await simulate({ judge, args: ["--runs", "3"] });
    assert.deepEqual([code, report.exitCode, report.runs, report.requested, report.completed], [1, 1, 3, 3, 0]);
    for (const { verdict, failures, ...rest } of report.attempts) {
      assert.deepEqual([verdict, failures.map(f => f.code), "error" in rest], ["incomplete", expected, false]);
    }
  });
});

test("event failures stay ahead of anything that needs review", async () => {
  const spec = { ...task, expect: ["read", "paid"], forbid: ["guessed"] };
  const unsure = [{ code: "fact_needs_review", fact: "price" }, { code: "claim_needs_review", claim: "free" }];
  await each([
    ["", [{ code: "missing_event", event: "paid" }]],
    ['record("guessed"); record("paid");', [{ code: "forbidden_event", event: "guessed" }]],
    ['record("guessed");', [{ code: "forbidden_event", event: "guessed" }, { code: "missing_event", event: "paid" }]],
  ], async ([body, events]) => {
    const result = await simulate({ spec, on: site(`deliver("price"); ${body}`), judge: undecided });
    assert.deepEqual([result.code, one(result).verdict, one(result).failures], [1, "incomplete", [...events, ...unsure]]);
  });
});

test("the built-in evaluator never leaves anything for review", async () => {
  const phrase = { any: ["needs_review"] };
  const rubric = { facts: [fact("price", { match: phrase })], forbidClaims: [claim("free", { match: phrase })] };
  await each([["needs_review", "recovered", "unsupported"], ["Maybe.", "overlooked", "not_claimed"]], async ([answer, price, free]) => {
    const { facts, claims, counts } = one(await simulate({ rubric, answer })).answer;
    assert.deepEqual([outcomes(facts), outcomes(claims), counts.facts.needsReview, counts.claims.needsReview], [{ price }, { free }, 0, 0]);
  });
});

// --- Isolation and privacy

const cli = fileURLToPath(new URL("../cli/check.mjs", import.meta.url));

test("the runner never sees the rubric, and the evaluator never sees the evidence", async () => {
  const secrets = ["quiet criteria", "quiet match", "quiet contradiction", "quiet_fact", "quiet_claim"];
  const [criteria, match, contradict, factId, claimId] = secrets;
  const answer = {
    facts: [{ id: factId, match: { any: [match] }, contradict: { any: [contradict] }, criteria }],
    forbidClaims: [{ id: claimId, match: { any: [match] }, criteria }],
  };
  // The runner's answer is a list of all it can see. Only the evaluator can pass it on.
  const seen = `import { workerData } from "node:worker_threads"; import { writeFileSync } from "node:fs";
    const look = options => JSON.stringify({ keys: Object.keys(options), options, workerData, argv: process.argv, execArgv: process.execArgv });`;
  const saved = unused("json");
  const judge = await local(`${seen} export default options => {
    writeFileSync(${js(saved)}, look(options));
    return { facts: { ${factId}: "stated" }, forbidClaims: { ${claimId}: false } };
  }`);
  const files = ["--task", await local(js({ ...task, answer }), "json"), "--site", await local(site(`deliver("${factId}");`)),
    "--runner", await local(`${seen} export default async options => { await options.visit(options.start); return look(options); }`), "--evaluator", judge];
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, "rehearse", ...files], { cwd: dir, encoding: "utf8" });
  assert.equal(status, 0, stdout + stderr);

  const evaluatorSaw = JSON.parse(await readFile(saved, "utf8"));
  assert.deepEqual(evaluatorSaw.keys.sort(), ["answer", "facts", "forbidClaims", "task"]);
  const { answer: runnerView, ...given } = evaluatorSaw.options;
  assert.deepEqual(given, { task: task.task, ...answer });
  assert.deepEqual(Object.keys(evaluatorSaw.workerData).sort(), ["evaluator", "input", "mode"]);
  assert.deepEqual(evaluatorSaw.workerData.input, evaluatorSaw.options);
  assert.doesNotMatch(js(evaluatorSaw), /delivered|evidence|recovered/);

  const runnerSaw = JSON.parse(runnerView);
  assert.deepEqual(runnerSaw.keys.sort(), ["start", "task", "visit"]);
  assert.equal(runnerSaw.options.task, task.task);
  assert.deepEqual(Object.keys(runnerSaw.workerData).sort(), ["collectAnswer", "maxRequests", "mode", "prompt", "runner", "site", "start", "trackMisses"]);
  for (const secret of [...secrets, judge, encodeURI(judge), "evaluator", "criteria", "contradict", "forbidClaims"]) {
    assert.ok(!runnerView.includes(secret), secret);
  }
});

test("reports never repeat private text, even from a module that logs or throws it", async () => {
  const noisy = body => `console.log("CANARY"); console.error("CANARY"); ${body}`;
  const phrase = { any: ["CANARY"] };
  const rubric = {
    facts: [{ id: "price", match: phrase, criteria: "CANARY" }, { id: "wrong", match: phrase, contradict: phrase, criteria: "CANARY" }],
    forbidClaims: [{ id: "free", match: phrase, criteria: "CANARY" }],
  };
  const boom = noisy('throw Error("CANARY");');
  const on = site(noisy('record("canary_event"); deliver("canary_fact"); markAbsent("canary_fact"); deliver("price");'));
  const runner = says("CANARY", noisy(""));
  const judge = evaluator(noisy('return { facts: { price: "stated", wrong: "contradicted" }, forbidClaims: { free: true } };'));
  const options = { rubric, on, runner };
  const failed = ["fact_contradicted", "unsupported_claim"];
  await each([
    [options, 1, failed], [{ ...options, judge }, 1, failed],
    [{ ...options, judge: evaluator(noisy('return { facts: { price: "needs_review", wrong: "needs_review" }, forbidClaims: { free: "needs_review" } };')) }, 1,
      ["fact_needs_review", "claim_needs_review"]],
    [{ ...options, on: site(boom) }, 4, ["site_error"]], [{ ...options, runner: says("CANARY", boom) }, 4, ["runner_error"]],
    [{ ...options, judge: evaluator(boom) }, 4, ["evaluator_error"]], [{ ...options, on: site('record("BAD CANARY");') }, 4, ["invalid_event"]],
    [{ ...options, on: site('deliver("BAD CANARY");') }, 4, ["invalid_evidence"]],
  ], async ([options, code, reasons]) => {
    for (const json of [true, false]) {
      const result = await simulate({ ...options, json }); // run() looks for CANARY
      assert.equal(result.code, code);
      assert.doesNotMatch(result.out + result.err, /canary/i);
      for (const reason of reasons) assert.ok(result.out.includes(reason), reason);
    }
  });
  // Module logs must not reach the real terminal either.
  const files = ["--task", await local(js({ ...task, answer: rubric }), "json"), "--site", await local(on), "--runner", await local(runner), "--evaluator", await local(judge)];
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, "rehearse", ...files], { cwd: dir, encoding: "utf8" });
  assert.deepEqual([status, stderr], [1, ""]);
  assert.doesNotMatch(stdout, /canary/i);
});

test("a module that exits or never settles is a test error, with nothing on the real stderr", async () => {
  const never = "export default () => new Promise(() => {});", exits = "export default () => process.exit(0);";
  const stuck = "await new Promise(() => {}); export default () => {};";
  const on = await local(site()), good = await local(says(PASS));
  await each([
    ...[never, exits, stuck].map(judge => [task, undefined, judge, "evaluator_error"]),
    ...[never, exits, stuck].flatMap(runner => [[task, runner, undefined, "worker_exit"], [eventOnly, runner, undefined, "worker_exit"]]),
  ], async ([spec, runner, judge, error]) => {
    const files = ["--task", await local(js(spec), "json"), "--site", on, "--runner", runner ? await local(runner) : good,
      ...(judge ? ["--evaluator", await local(judge)] : [])];
    for (const json of [true, false]) {
      const { status, stdout, stderr } = spawnSync(process.execPath, [cli, "rehearse", ...files, ...(json ? ["--json"] : [])], { cwd: dir, encoding: "utf8" });
      assert.deepEqual([status, stderr], [4, ""], js([runner, judge, json]));
      if (json) assert.equal(JSON.parse(stdout).attempts[0].error, error);
      else assert.ok(stdout.includes(`Test error  ${error}\n`), stdout);
      assert.doesNotMatch(stdout, /CANARY|Warning|unsettled|rehearse-worker|\.mjs/);
    }
  });
});

// --- Deadlines

/** Run while timing the longest stretch in which this thread could not fire a timer. */
async function watch(work) {
  let last = performance.now(), ticks = 0, gap = 0;
  const tick = () => { const now = performance.now(); gap = Math.max(gap, now - last); last = now; ticks++; };
  const timer = setInterval(tick, 5);
  try { return { result: await work(), ticks, gap: Math.max(gap, performance.now() - last) }; }
  finally { clearInterval(timer); }
}

test("a long price list with 64 numeric rules is judged correctly while other timers run", async () => {
  const ids = kind => Array.from({ length: 32 }, (_, i) => `${kind}_${i}`);
  const any = Array.from({ length: 16 }, (_, i) => String(i + 1));
  const rubric = { facts: ids("fact").map(id => ({ id, match: { any } })), forbidClaims: ids("claim").map(id => ({ id, match: { any } })) };
  const list = "$1,111.11 ".repeat(6370); // each "1" and "11" is part of a longer number
  assert.equal(list.length, 63700);
  for (const [answer, fact, claim] of [[list, "notReached", "notClaimed"], [list.slice(0, -10) + "Total $16.", "ungrounded", "unsupported"]]) {
    const { result, ticks } = await watch(() => simulate({ rubric, answer }));
    assert.equal(result.code, 1);
    assert.equal(one(result).error, undefined);
    assert.equal(one(result).answer.counts.facts[fact], 32);
    assert.equal(one(result).answer.counts.claims[claim], 32);
    assert.ok(ticks > 5, `${ticks} ticks`);
  }
});

test("the built-in judge runs off-thread and cannot return an answer after the deadline", async () => {
  // A particular Unicode workload might take milliseconds or seconds. Advance
  // the parent's monotonic clock when the evaluator starts, on any CPU.
  const { now } = performance;
  let workers = 0, evaluating = false;
  function started(worker) {
    if (++workers === 2) worker.once("online", () => { evaluating = true; });
  }
  process.on("worker", started);
  try {
    performance.now = () => now.call(performance) + (evaluating ? 60000 : 0);
    const result = await simulate();
    assert.deepEqual([workers, evaluating], [2, true]);
    assert.deepEqual([result.code, one(result).error, "answer" in one(result)], [4, "timeout", false]);
  } finally {
    process.off("worker", started);
    performance.now = now;
  }
});

test("the runner and evaluator share one deadline, and a late result never counts", async () => {
  const late = (runner, judge, ms) => ({ runner: says(PASS, runner), judge, args: ["--timeout-ms", String(ms)] });
  await each([
    late(sleep(500), undefined, 200),
    late(sleep(500), evaluator(), 200),
    late("", evaluator(`${sleep(800)} return ${VERDICT};`), 250),
    late("", evaluator("for (;;) {}"), 250),
    // Either one alone fits in this deadline.
    late(sleep(600), evaluator(`${sleep(900)} return ${VERDICT};`), 1200),
  ], options => stops(options, "timeout"));
});

test("a result that beats the timer but arrives after the deadline is a timeout", async () => {
  // Real time stays far below the 30 second default. Only the reading jumps
  // past it, once the runner or evaluator is about to give a passing result.
  const { now } = performance;
  try {
    for (const make of [mark => ({ runner: says(PASS, mark) }), mark => ({ judge: evaluator(`${mark} return ${VERDICT};`) })]) {
      const finished = unused("txt");
      performance.now = () => now.call(performance) + (existsSync(finished) ? 60000 : 0);
      await stops(make(`(await import("node:fs")).writeFileSync(${js(finished)}, "");`), "timeout");
      assert.ok(existsSync(finished));
    }
  } finally { performance.now = now; }
});

test("a clock change neither cuts nor extends an attempt", async () => {
  const now = Date.now;
  try {
    for (const jump of [1e9, -1e9]) {
      let time = now();
      Date.now = () => (time += jump);
      assert.equal((await simulate()).code, 0);
      await stops({ runner: says(PASS, sleep(500)), args: ["--timeout-ms", "200"] }, "timeout");
    }
  } finally { Date.now = now; }
});

// --- The text report

const text = async options => {
  const { out } = await simulate({ ...options, json: false });
  assert.ok(out.split("\n").every(line => line.length <= 80), out);
  return out;
};

test("the text report counts the answer and lists recovered facts on wrapped lines", async () => {
  assert.equal(await text(), `marque rehearse  1/1 complete

1. complete  (1 request)
   read × 1
   Answer  1/1 facts recovered, no forbidden claims
   Recovered  price
`);
  const long = ["a", "b", "c", "d"].map(c => `${c}_` + "long_fact_name_".repeat(2) + "x");
  const rubric = { facts: [...long, "deposit"].map(id => fact(id)), forbidClaims: [claim("free")] };
  const on = site(`for (const id of ${js([...long, "deposit"])}) deliver(id);`);
  const partial = await text({ rubric, on, answer: [...long, "free"].map(id => `Has ${id}.`).join(" ") });
  assert.ok(partial.includes(`
   Answer  4/5 facts recovered, 1 overlooked, 1 unsupported claim
   Recovered  ${long[0]},
     ${long[1]}, ${long[2]},
     ${long[3]}
   fact_overlooked  deposit
     Present on the site but left out of the answer. Make it clearer, place it
     earlier, or check reader truncation.
   unsupported_claim  free
     Made without support on the tested site, though not proven false elsewhere.
     State the actual terms plainly or curb guessing.
`), partial);
  assert.match(partial, /0\/1 complete/);
  const none = await text({ answer: "Nothing." });
  assert.match(none, /\n {3}Answer {2}0\/1 facts recovered, 1 overlooked, no forbidden claims\n {3}fact_overlooked {2}price\n {5}Present/);
  assert.doesNotMatch(none, /Recovered/);
  const claims = await text({ rubric: { forbidClaims: [claim("free")] } });
  assert.match(claims, /\n {3}Answer {2}no forbidden claims\n$/);
});

test("each answer failure names its code and target, with advice that does not overclaim", async () => {
  const out = await text({ rubric: everyFact, on: everySite, answer: everyAnswer });
  const blank = await text({ answer: "" });
  assert.match(out.replace(/\s+/g, " "), /Answer 1\/11 facts recovered, 1 overlooked, 2 missing from site, 1 not reached, 1 ungrounded, 2 invented, 3 contradicted, 2 unsupported claims, 1 contradicted claim Recovered recovered /);
  assert.doesNotMatch(out + blank, /;|undefined/);
  // The code and id have a line to themselves, with the advice indented below.
  const advice = (code, target) => {
    const found = out.match(new RegExp(`\\n {3}${code} {2}${target}\\n((?: {5}\\S.*\\n)+)`));
    assert.ok(found, `${code} ${target}`);
    assert.match(found[1], /^ {5}[A-Z][^]*\.\n$/);
    return found[1].trim().replace(/\s+/g, " ");
  };
  assert.match(advice("fact_overlooked", "overlooked"), /left out of the answer/);
  assert.match(advice("fact_missing_from_site", "missing_on_site"), /Publish this fact/);
  assert.match(advice("fact_contradicted", "wrong_unseen"), /Contradicted/);
  assert.match(advice("contradicted_claim", "denied"), /Contradicts the tested site/);
  const unreached = advice("fact_not_reached", "not_reached");
  assert.match(unreached, /Not delivered on the pages visited, though the site may still have it/);
  assert.doesNotMatch(unreached, /missing|lacks|absent|publish/i);
  assert.match(advice("fact_ungrounded", "ungrounded"), /does not prove invention/);
  assert.match(advice("fact_invented", "invented_on_site"), /tested site lacks it.*not necessarily false elsewhere/);
  assert.match(advice("unsupported_claim", "implied"), /not proven false elsewhere/);
  assert.ok(blank.includes(`
   missing_answer
     The runner returned a blank answer. Return the final answer as a nonblank
     string.
   fact_overlooked  price
     Present`), blank);
});

test("event failures keep their one wrapped paragraph beside two-part answer failures", async () => {
  const spec = { ...task, expect: ["read", "paid"], forbid: ["guessed"] };
  const on = site('deliver("price"); record("guessed");');
  const events = `marque rehearse  0/1 complete

1. incomplete  (1 request)
   read × 1, guessed × 1
`;
  const failures = `   forbidden_event guessed Check the approval or handoff required before this
     action.
   missing_event paid Check what the agent could read before this step.
`;
  const { answer: _, ...withoutAnswer } = spec;
  assert.equal(await text({ spec: withoutAnswer, on }), events + failures);
  assert.equal(await text({ spec, on, judge: undecided }), `${events}   Answer  0/1 facts recovered, 1 needs review, 1 claim needs review
${failures}   fact_needs_review  price
     The evaluator could not decide this fact from the answer. Review the answer
     and site evidence manually.
   claim_needs_review  free
     The evaluator could not decide this claim from the answer. Review the
     answer and site terms manually.
`);
});

test("the text report counts what needs review and never calls an undecided claim absent", async () => {
  const rubric = { facts: [fact("price"), fact("terms")], forbidClaims: [claim("free"), claim("booked", { kind: "contradiction" })] };
  const summary = async (facts, claims) => {
    const out = await text({ rubric, on: site('deliver("price"); deliver("terms");'), judge: rules(facts, claims) });
    assert.doesNotMatch(out, /;|undefined/);
    return out.match(/ {3}Answer {2}([^]*?)\n {3}\w/)[1].replace(/\s+/g, " ");
  };
  const unsure = "needs_review";
  await each([
    [{ price: "stated", terms: unsure }, { free: false, booked: false }, "1/2 facts recovered, 1 needs review, no forbidden claims"],
    [{ price: unsure, terms: unsure }, { free: false, booked: unsure }, "0/2 facts recovered, 2 need review, 1 claim needs review"],
    [{ price: "stated", terms: "stated" }, { free: unsure, booked: unsure }, "2/2 facts recovered, 2 claims need review"],
    [{ price: "omitted", terms: unsure }, { free: true, booked: unsure }, "0/2 facts recovered, 1 overlooked, 1 needs review, 1 unsupported claim, 1 claim needs review"],
  ], async ([facts, claims, expected]) => assert.equal(await summary(facts, claims), expected));

  // The longest ids still fit on the line with their code.
  const [gone, other] = ["g", "o"].map(c => c.repeat(48));
  const longest = await text({
    rubric: { facts: [fact(gone, { absent: true })], forbidClaims: [claim(other)] }, judge: rules({ [gone]: "omitted" }, { [other]: unsure }),
  });
  assert.ok(longest.includes(`\n   fact_missing_from_site  ${gone}\n     Missing`) && longest.includes(`\n   claim_needs_review  ${other}\n     The`), longest);
});

// --- Invalid input

test("an invalid rubric or evaluator option never loads the site, runner or evaluator", async () => {
  const loaded = unused("txt");
  const spy = `import { writeFileSync } from "node:fs"; writeFileSync(${js(loaded)}, ""); export default () => {};`;
  const refused = async (options, message) => {
    const result = await simulate({ on: spy, runner: spy, ...options });
    assert.equal(result.code, 5, js(options));
    assert.match(result.report.error, message, js(options));
  };
  const many = (count, make) => Array.from({ length: count }, (_, i) => make(`id_${i}`));
  const text = (length, count = 1) => Array.from({ length: count }, () => "x".repeat(length));
  const rules = [
    {}, { none: ["x"] }, { any: [] }, { all: [] }, { any: text(1, 17) }, { any: [" "] }, { any: ["\u00a0\n"] }, { any: text(201) }, { any: "x" }, { any: [1] },
    { any: ["x"], none: [] }, { any: ["x"], regex: "CANARY" }, [], "x", null,
  ];
  const either = [ // invalid with or without --evaluator
    ...[null, [], "CANARY", 1, true, { ...price, CANARY: 1 }].map(answer => [answer, /takes only facts and forbidClaims/]),
    ...[{}, { facts: [] }, { facts: [], forbidClaims: [] }, { facts: {} }, { forbidClaims: "CANARY" }, { facts: many(33, id => fact(id)) },
      { forbidClaims: many(33, id => claim(id)) }].map(answer => [answer, /at least one fact or forbidden claim, and at most 32/]),
    ...[null, "price", {}, ...["", "Price", "1price", "a b", "CANARY", "a".repeat(49), 1].map(id => fact(id)), fact("a", { absent: "true" }), fact("a", { absent: 1 }), fact("a", { absent: null }),
      fact("a", { kind: "unsupported" }), fact("a", { CANARY: 1 }), ...[" ", "x".repeat(501), 1].map(criteria => fact("a", { criteria })),
      ...rules.flatMap(rule => [fact("a", { match: rule }), fact("a", { contradict: rule })])].map(entry => [{ facts: [entry] }, /^Each answer fact/]),
    ...[null, claim("CANARY"), claim("a", { kind: "CANARY" }), claim("a", { kind: null }), claim("a", { absent: true }), claim("a", { contradict: has("a") }),
      ...[" ", "x".repeat(501)].map(criteria => claim("a", { criteria })), ...rules.map(match => claim("a", { match }))].map(entry => [{ forbidClaims: [entry] }, /^Each forbidden claim/]),
    ...[{ facts: [fact("a"), fact("a")] }, { forbidClaims: [claim("a"), claim("a")] }, { facts: [fact("a")], forbidClaims: [claim("a")] }].map(answer => [answer, /distinct ids/]),
  ];
  await each(either.flatMap(([answer, message]) => [[{ spec: { ...task, answer } }, message], [{ spec: { ...task, answer }, judge: spy }, message]]), args => refused(...args));
  await each([{ facts: [{ id: "a" }] }, { facts: [{ id: "a", absent: true }] }, { facts: [{ id: "a", criteria: "CANARY" }] },
    { facts: [{ id: "a", contradict: has("a") }] }, { forbidClaims: [{ id: "a" }] }, { facts: [fact("a")], forbidClaims: [{ id: "b", criteria: "CANARY" }] },
  ], rubric => refused({ rubric }, /match rules/));

  for (const judge of [undefined, spy]) await refused({ spec: { ...task, expect: [] }, judge }, /expect is required/);
  await refused({ spec: eventOnly, judge: spy }, /--evaluator needs a task with an answer/);
  await refused({ judge: spy, args: ["--evaluator", await local(spy)] }, /exactly once/);
  await refused({ args: ["--evaluator"] }, /Check arguments/);
  for (const path of [await local(spy, "js"), await local(spy, "json"), unused("mjs"), dir, ""]) {
    await refused({ args: ["--evaluator", path] }, /--evaluator needs a local \.mjs file/);
  }
  assert.equal(existsSync(loaded), false);

  // The largest valid values are accepted.
  const limits = { facts: [fact("a".repeat(48), { match: { any: [...text(200, 15), "has price"] }, criteria: "x".repeat(500) })] };
  assert.deepEqual(codes(await simulate({ rubric: limits })), ["fact_ungrounded"]);
});
