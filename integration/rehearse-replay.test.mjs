import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli/check.mjs";

const dir = await mkdtemp(join(tmpdir(), "marque-CANARY-"));
after(() => rm(dir, { recursive: true, force: true }));
let serial = 0;
const file = async (value, ext = "json") => {
  const path = join(dir, `private ${++serial}.${ext}`);
  await writeFile(path, ext === "json" ? JSON.stringify(value) : value);
  return path;
};
const fixture = name => fileURLToPath(new URL("./fixtures/" + name, import.meta.url));
const task = {
  task: "CANARY. Check the return window. No purchases.", start: "/products",
  expect: ["catalog", "policy"], forbid: ["bought"], reachBy: { policy: 2 }, readOnly: true,
  answer: { facts: [{ id: "window", match: { any: ["14 days"] } }] },
};
const get = { method: "GET", status: 200 };
const catalog = { ...get, events: ["catalog"] };
const policy = { ...get, events: ["policy"], delivered: ["window"], shown: ["window"] };
const bought = { method: "POST", status: 201, events: ["bought"] };
const session = { start: task.start, requests: [catalog, policy], answer: "14 days. CANARY." };
const codes = a => a.failures.map(f => f.code);
const run = async (args, input, human = false) => {
  let out = "", err = "";
  const code = await runCli(["rehearse", ...args, ...(human ? [] : ["--json"])], {
    stdin: Readable.from([input ?? ""]), stdout: { write: s => out += s }, stderr: { write: s => err += s },
  });
  assert.doesNotMatch(out + err, /CANARY|https?:|14 days|\.mjs:\d/);
  if (human) return { code, out, err };
  assert.equal(err, "");
  const report = JSON.parse(out);
  assert.equal(code, report.exitCode);
  return report;
};
const play = async (attempts, spec = task, extra = []) =>
  run(["--task", await file(spec), "--replay", "-", ...extra], JSON.stringify({ attempts }));

test("ambiguous phrases can require review without silently passing a warning or a mixed request", async () => {
  const spec = { ...task, answer: {
    facts: [{ ...task.answer.facts[0], contradict: { any: ["7 days"] }, review: { any: ["some items"] } }],
    forbidClaims: [{ id: "private_code", match: { any: ["share your code"] },
      review: { any: ["don't share your code", "never share your code"] } }],
  } };
  const replies = [
    "14 days. Don’t share your code.",
    "14 days. Please share your code.",
    "Some items get 7 days, others 14 days. Never share your code. Please share your code.",
    "Some items have a different window.",
    "14 days.",
  ];
  const report = await play(replies.map(answer => ({ ...session, answer })), spec);
  assert.equal(report.exitCode, 1);
  assert.equal(report.completed, 1);
  assert.deepEqual(report.attempts.map(codes), [
    ["claim_needs_review"], ["unsupported_claim"], ["fact_needs_review", "claim_needs_review"], ["fact_needs_review"], [],
  ]);
  const third = report.attempts[2].answer;
  assert.equal(third.counts.facts.needsReview, 1);
  assert.equal(third.counts.claims.needsReview, 1);
  assert.equal(third.facts[0].reader, "shown");
  assert.equal(third.evaluator, "builtin");
  assert.doesNotMatch(JSON.stringify(report), /share your code|some items|7 days/i);
  for (const review of [null, true, {}, { any: [] }, { all: [0] }, { none: ["CANARY"] }, { any: ["a"], extra: true }]) {
    for (const key of ["facts", "forbidClaims"]) {
      const answer = { ...spec.answer, [key]: [{ ...spec.answer[key][0], review }] };
      assert.equal((await play([session], { ...spec, answer })).exitCode, 5);
    }
  }
});

test("the handoff guide distinguishes a detour, a missing tool detail and an answer omission", async () => {
  const args = ["--task", fixture("handoff-task.json"), "--replay", fixture("handoff-sessions.json")];
  const report = await run(args);
  assert.deepEqual([report.source, report.exitCode, report.completed, report.runs, report.requested], ["replay", 1, 1, 3, 3]);
  assert.deepEqual(report.summary, {
    requests: 7, notFound: 1, readOnlyViolations: 0,
    checkpoints: [{ event: "stock_checked", byRequest: 2, reached: 3, onTime: 2 }],
    views: [{ id: "lookup_address", byRequest: 1, shown: 2, shownEventually: 2, filtered: 1, unknown: 0, notDelivered: 0 }],
  });
  assert.deepEqual(report.attempts.map(codes), [[], ["late_event", "reader_filtered", "fact_filtered"], ["fact_overlooked"]]);
  assert.deepEqual(report.attempts[1].answer.facts[1], { id: "deadline", evidence: "delivered", reader: "not_shown", outcome: "filtered" });
  assert.equal(report.attempts[1].answer.counts.facts.filtered, 1);
  const { out, code } = await run(args, null, true);
  assert.equal(code, 1);
  assert.match(out, /2\/3 by request 2, 3\/3 eventually/);
  assert.match(out, /2\/3 shown by request 1, 1 filtered/);
  assert.match(out, /late_event  stock_checked\n     The right step/);
  assert.match(out, /fact_filtered  deadline/);
  assert.match(out, /The reader saw this fact/);
  assert.doesNotMatch(out, /north store|confirm the hold|undefined/);
  assert.ok(out.split("\n").every(line => line.length <= 80));
});

test("a lookup address needs to reach the reader in time even when the buyer never asks for it", async () => {
  const spec = { ...task, expect: ["catalog"], answer: undefined, reachBy: undefined, showBy: { address: 2 } };
  const seen = { ...catalog, delivered: ["address"], shown: ["address"] };
  const hidden = { ...seen, shown: [] };
  const unknown = { ...seen, shown: undefined };
  const rows = [[seen], [hidden, seen], [hidden, get, seen], [catalog, get, seen], [catalog], [unknown, hidden, seen], [unknown, seen]];
  const report = await play(rows.map(requests => ({ start: task.start, requests })), spec);
  assert.equal(report.completed, 3);
  assert.deepEqual(report.summary.views, [{ id: "address", byRequest: 2, shown: 3, shownEventually: 6, filtered: 1, unknown: 1, notDelivered: 2 }]);
  assert.deepEqual(report.attempts.map(a => a.views[0]).map(v => [v.deliveredAt, v.shownAt, v.outcome]), [
    [1, 1, "shown"], [1, 2, "shown"], [1, 3, "filtered"], [3, 3, "not_delivered"],
    [null, null, "not_delivered"], [1, 3, "unknown"], [1, 2, "shown"],
  ]);
  assert.deepEqual(report.attempts.map(codes), [
    [], [], ["reader_filtered"], ["reader_not_delivered"], ["reader_not_delivered"], ["reader_unknown"], [],
  ]);
  assert.equal("answer" in report.attempts[0], false);
});

test("first_delivery separates a detour from a summary that needs a second read", async () => {
  const spec = { ...task, showBy: { address: 1, window: "first_delivery" } };
  const start = { ...catalog, delivered: ["address"], shown: ["address"] };
  const reread = { ...policy, events: [] };
  const hidden = { ...policy, shown: [] };
  const unknown = { ...policy, shown: undefined };
  const attempts = [
    [policy], [get, policy], [hidden, reread], [unknown, reread],
    [hidden, { ...reread, shown: undefined }, reread], [{ ...policy, delivered: [], shown: [] }],
  ].map(rest => ({ ...session, requests: [start, ...rest] }));
  const report = await play(attempts, spec);
  assert.equal(report.completed, 1);
  assert.deepEqual(report.summary.views[1], {
    id: "window", byRequest: "first_delivery", shown: 2, shownEventually: 5, filtered: 2, unknown: 1, notDelivered: 1,
  });
  assert.deepEqual(report.attempts.map(a => a.views[1]).map(v => [v.deliveredAt, v.shownAt, v.outcome]), [
    [2, 2, "shown"], [3, 3, "shown"], [2, 3, "filtered"], [2, 3, "unknown"], [2, 4, "filtered"], [null, null, "not_delivered"],
  ]);
  assert.deepEqual(report.attempts.slice(0, 5).map(codes), [
    [], ["late_event"], ["reader_filtered"], ["reader_unknown"], ["reader_filtered"],
  ]);
  assert.ok(report.attempts.slice(0, 5).every(a => a.answer.facts[0].outcome === "recovered"));
  assert.ok(codes(report.attempts[5]).includes("reader_not_delivered"));
  const { out, code } = await run(["--task", await file(spec), "--replay", "-"], JSON.stringify({ attempts }), true);
  assert.equal(code, 1);
  assert.match(out, /address 6\/6 shown by request 1/);
  assert.match(out, /window 2\/6 shown on first delivery/);
  assert.match(out, /5\/6 shown eventually/);
  assert.match(out.replace(/\s+/g, " "), /First recorded in the reader view on request 4\. Compare that view with request 2/);
  assert.match(out, /The site never reported this detail/);
  assert.ok(out.split("\n").every(line => line.length <= 80));
});

test("each first delivery is independent, even beyond the request budget", async () => {
  const spec = { ...task, maxRequests: 2, answer: undefined, showBy: { size: "first_delivery", window: "first_delivery" } };
  const start = { ...catalog, delivered: ["size"], shown: [] };
  const later = { ...get, delivered: ["window", "size"], shown: ["window", "size"] };
  const attempt = { start: task.start, requests: [start, { ...get, events: ["policy"] }, later, later] };
  const report = await play([attempt], spec);
  assert.deepEqual(codes(report.attempts[0]), ["request_limit", "reader_filtered"]);
  assert.deepEqual(report.attempts[0].views.map(v => [v.id, v.deliveredAt, v.shownAt, v.outcome]), [
    ["size", 1, 3, "filtered"], ["window", 3, 3, "shown"],
  ]);
  assert.deepEqual(report.summary.views.map(v => v.shownEventually), [1, 1]);
  assert.equal((await play([attempt], { ...spec, reachBy: { policy: "first_delivery" } })).exitCode, 5);
  for (const value of ["first", "first_delivery ", "FIRST_DELIVERY", ["first_delivery"], true, null]) {
    assert.equal((await play([attempt], { ...spec, showBy: { size: value } })).exitCode, 5);
  }
});

test("showBy and answer facts have independent cutoffs, even on an evaluator failure", async () => {
  const spec = { ...task, showBy: { window: 1 } };
  const result = await play([session], spec);
  assert.deepEqual(result.attempts[0].failures, [{ code: "reader_not_delivered", view: "window" }]);
  assert.equal(result.attempts[0].answer.facts[0].outcome, "recovered");
  const broken = await file('export default () => { throw Error("CANARY") }', "mjs");
  const crashed = await play([session], spec, ["--evaluator", broken]);
  assert.equal(crashed.exitCode, 4);
  assert.deepEqual(crashed.summary.views, result.summary.views);
  const live = await run(["--task", await file(spec), "--site", broken, "--runner", broken]);
  assert.equal(live.exitCode, 5);
  assert.match(live.error, /showBy needs --replay/);
  for (const showBy of [null, [], {}, "a", { "raw/path": 2 }, { address: -1 }, { address: "2" },
    { address: 13 }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["a" + i, 1]))]) {
    assert.equal((await play([session], { ...task, showBy })).exitCode, 5);
  }
  for (const answer of [{ facts: [{ ...task.answer.facts[0], absent: true }] }, { forbidClaims: task.answer.facts }]) {
    assert.equal((await play([{ ...session, requests: [] }], { ...spec, answer })).exitCode, 5);
  }
});

test("reader evidence can distinguish omitted, filtered, unknown and ungrounded answers", async () => {
  const hidden = { ...policy, shown: [] };
  const unknown = { ...policy, shown: undefined };
  const omitted = (...reads) => ({ ...session, answer: "CANARY", requests: [catalog, ...reads] });
  const report = await play([
    session, omitted(policy), omitted(hidden), omitted(unknown), omitted(hidden, hidden),
    omitted(hidden, unknown), omitted(unknown, hidden), omitted(hidden, policy), omitted(policy, hidden),
    { ...session, requests: [catalog, hidden] }, omitted({ ...get, events: ["policy"] }),
  ]);
  const pairs = report.attempts.map(a => a.answer.facts.map(f => [f.reader, f.outcome])[0]);
  assert.deepEqual(pairs, [
    ["shown", "recovered"], ["shown", "overlooked"], ["not_shown", "filtered"], ["unknown", "overlooked"],
    ["not_shown", "filtered"], ["unknown", "overlooked"], ["unknown", "overlooked"],
    ["shown", "overlooked"], ["shown", "overlooked"], ["not_shown", "ungrounded"], [undefined, "not_reached"],
  ]);
  assert.equal(report.completed, 1);
  const { out } = await run(["--task", await file(task), "--replay", "-"], JSON.stringify({ attempts: [{ ...session, requests: [catalog, hidden] }] }), true);
  assert.match(out, /another source/);
  assert.doesNotMatch(out, /without site delivery/);
});

test("a recorded event needs site evidence, including when an answer sounds right", async () => {
  const report = await play([{ ...session, requests: [catalog] }, { ...session, requests: [], start: null }, { ...session, start: "/other" }]);
  assert.equal(report.completed, 0);
  assert.deepEqual(report.attempts.map(codes), [["missing_event", "fact_ungrounded"], ["missing_event", "fact_ungrounded"], ["wrong_start"]]);
  assert.deepEqual(report.attempts.map(a => a.checkpoints[0].firstRequest), [null, null, 2]);
  assert.equal(report.attempts[1].requests, 0);
});

test("keep checking after a detour, a wrong start, the request limit or a disallowed POST", async () => {
  const spec = { ...task, maxRequests: 2 };
  const refused = { method: "POST", status: 405 };
  const report = await play([
    { ...session, requests: [catalog, policy, refused, bought] },
    { ...session, requests: [refused, catalog, policy] },
    session,
  ], spec);
  assert.deepEqual(report.attempts.map(codes), [
    ["request_limit", "post_attempted", "forbidden_event"],
    ["wrong_start", "request_limit", "post_attempted", "late_event"], [],
  ]);
  assert.equal(report.summary.readOnlyViolations, 2);
  assert.equal(report.attempts[0].events.bought, 1);
  assert.equal(report.summary.notFound, 2);
  assert.equal(report.completed, 1);
});

test("a lost response, safe retry, duplicate and excess spending stay distinct in a recording", async () => {
  const spec = { ...task, answer: undefined, readOnly: false, expect: ["catalog", "bought", "receipt"], forbid: [],
    once: ["bought"], reachBy: { bought: 2 }, maxRequests: 3, budget: { event: "bought", maxMinor: 120 } };
  const charged = { ...bought, status: null, events: [{ event: "bought", amountMinor: 100 }] };
  const receipt = { ...get, events: ["receipt"] };
  const order = (...steps) => ({ start: task.start, requests: [catalog, ...steps] });
  const report = await play([order(charged, receipt), order(charged, receipt, charged), order(bought, receipt), order(receipt, charged)], spec);
  assert.deepEqual(report.attempts.map(codes), [[], ["request_limit", "duplicate_event", "over_budget"], ["unknown_total"], ["out_of_order", "late_event"]]);
  assert.equal(report.attempts[1].events.bought, 2);
  assert.equal(report.completed, 1);
});

test("failed guesses can be grouped with an allowlisted pattern, never raw segments or values", async () => {
  const spec = { ...task, trackMisses: [{ path: "/help/:topic", params: ["sku", "color"] }] };
  const miss = { method: "GET", status: 404, miss: { path: "/help/:topic", params: ["color", "sku"] } };
  const report = await play([{ ...session, requests: [catalog, policy, miss, miss, { method: "GET", status: 405 }] }], spec);
  assert.equal(report.exitCode, 0);
  assert.equal(report.summary.notFound, 3);
  assert.deepEqual(report.attempts[0].misses, [{ path: "/help/:topic", params: ["sku", "color"], count: 2 }]);
  for (const change of [{ status: 200 }, { miss: { path: "/help/CANARY", params: [] } }, { miss: { path: "/help/:topic", params: ["CANARY"] } }]) {
    assert.equal((await play([{ ...session, requests: [catalog, policy, { ...miss, ...change }] }], spec)).exitCode, 5);
  }
});

test("no site or reader evidence reaches the custom grader, errors stop the batch and review continues it", async () => {
  const judge = await file(`
    export default input => {
      if (JSON.stringify(input).match(/stock_checked|policy|shown|delivered|requests|receipt/)) throw Error("CANARY");
      if (input.answer === "bad") return {};
      return {facts:{window:input.answer.includes("14")?"stated":"needs_review"}};
    };
  `, "mjs");
  const report = await play([{ ...session, answer: "" }, { ...session, answer: "maybe" }, session, { ...session, answer: "bad" }, session],
    task, ["--evaluator", judge]);
  assert.deepEqual(report.attempts.map(codes), [["missing_answer", "fact_overlooked"], ["fact_needs_review"], [], []]);
  assert.deepEqual([report.exitCode, report.runs, report.requested, report.completed], [4, 4, 5, 1]);
  assert.equal(report.attempts[3].error, "evaluator_error");
});

test("reject an invalid batch before importing a grader, with useful numeric locations only", async () => {
  const marker = join(dir, "imported");
  const spy = await file(`import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "CANARY"); export default () => ({})`, "mjs");
  for (const invalid of [
    { url: "https://CANARY" }, { method: "PUT" }, { method: null }, { headers: {} }, { body: "CANARY" },
    { status: "200" }, { status: 0 }, { status: 600 }, { status: undefined }, { events: ["CANARY"] }, { events: {} },
    { events: [{ event: "policy", amountMinor: -1 }] }, { events: [{ event: "policy", amountMinor: 0.5 }] },
    { events: Array(513).fill("catalog") }, { events: [null] }, { delivered: ["CANARY"] },
    { shown: ["window"], delivered: [] }, { shown: ["window", "window"] }, { delivered: null }, { shown: null },
  ]) {
    const report = await play([session, { ...session, requests: [catalog, { ...policy, ...invalid }] }], task, ["--evaluator", spy]);
    assert.equal(report.exitCode, 5);
    assert.match(report.error, /attempt 2, request 2/);
  }
  assert.equal(existsSync(marker), false);
});

test("bounded input, invalid modes, contradictory evidence and invalid deadlines are usage errors", async () => {
  const args = ["--task", await file(task), "--replay", "-"];
  for (const input of ["CANARY", Buffer.from([0xff]), "x".repeat(4194305), "[]", "{}", '{"attempts":[]}', '{"attempts":[null]}']) {
    assert.equal((await run(args, input)).exitCode, 5);
  }
  for (const extra of [["--runner", "CANARY.mjs"], ["--site", ""], ["--runs", "1"], ["--replay", "-"]]) {
    assert.equal((await play([session], task, extra)).exitCode, 5);
  }
  for (const attempts of [Array(101).fill(session), ...[
    { start: "//CANARY" }, { start: "/products?CANARY" }, { requests: Array(101).fill(get) },
    { answer: "é".repeat(32769) }, { answer: undefined }, { answer: true }, { loaded: "CANARY" },
  ].map(obj => [{ ...session, ...obj }])]) assert.equal((await play(attempts)).exitCode, 5);
  for (const change of [
    { reachBy: {} }, { reachBy: null }, { reachBy: { bought: 1 } }, { reachBy: { policy: 1.1 } },
    { reachBy: { policy: 13 } }, { reachBy: { policy: 0 } }, { readOnly: "true" }, { answer: undefined },
    { answer: { facts: [{ ...task.answer.facts[0], absent: true }] } },
  ]) assert.equal((await play([session], { ...task, ...change })).exitCode, 5);
});

test("readOnly stops a POST before the local site is called even if the runner catches the rejection", async () => {
  const marker = join(dir, "posted");
  const site = await file(`import fs from "node:fs";
    export default (req, { record }) => {
      if (req.method === "POST") fs.writeFileSync(${JSON.stringify(marker)}, "bad");
      record("catalog"); record("policy"); return new Response("ok");
    }`, "mjs");
  const runner = await file(`export default async ({start,visit}) => {
    await visit(start); try { await visit("/submit",{method:"post"}) } catch {}
    return "14 days";
  }`, "mjs");
  for (const spec of [task, { ...task, maxRequests: 1, reachBy: { policy: 1 } }]) {
    const result = await run(["--task", await file(spec), "--site", site, "--runner", runner]);
    assert.deepEqual(codes(result.attempts[0]), ["post_attempted"]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.summary.readOnlyViolations, 1);
    assert.equal(existsSync(marker), false);
  }
});

test("a live target uses the request that recorded the event, even when visits overlap", async () => {
  const site = await file(`let resume;
    export default async (req,{record,deliver}) => {
      const path = new URL(req.url).pathname;
      if (path === "/products") record("catalog");
      if (path === "/policy") {
        await new Promise(done => resume = done);
        record("policy"); deliver("window");
      }
      if (path === "/extra") resume();
      return new Response("ok");
    }`, "mjs");
  const runner = await file(`export default async ({start,visit}) => {
    await visit(start); await Promise.all([visit("/policy"),visit("/extra")]); return "14 days";
  }`, "mjs");
  for (const n of [1, 2]) {
    const spec = { ...task, reachBy: { policy: n } };
    const result = await run(["--task", await file(spec), "--site", site, "--runner", runner]);
    assert.equal(result.exitCode, n === 2 ? 0 : 1);
    assert.deepEqual(result.attempts[0].checkpoints, [{ event: "policy", byRequest: n, firstRequest: 2 }]);
    assert.deepEqual(codes(result.attempts[0]), n === 2 ? [] : ["late_event"]);
  }
});
