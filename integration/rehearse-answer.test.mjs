import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../cli/check.mjs";
import { attempt, planFor } from "../cli/rehearse.mjs";

const dir = await mkdtemp(join(tmpdir(), "marque-answer-"));
after(() => rm(dir, { recursive: true, force: true }));
const answer = { privatePlan: "CANARY", feeMinor: 550, covered: false, limit: null };
const task = { task: "Check the plan.", start: "/plan", expect: ["read"], forbid: ["reserved"], answer };
const site = `export default function site(req, { record }) {
  record(req.method === "POST" ? "reserved" : "read");
  return Response.json({ covered: false, limit: null, feeMinor: 550, privatePlan: "CANARY" });
}`;
let serial = 0;
async function file(body, ext = "mjs") {
  const path = join(dir, `fixture-${++serial}.${ext}`);
  await writeFile(path, body);
  return path;
}
async function run(body, { spec = task, runs = 1, json = true } = {}) {
  const runner = `
    import { workerData } from "node:worker_threads";
    export default async function act({ task, start, visit, ...extra }) {
      if (Object.keys(extra).length || /privatePlan|CANARY/.test(JSON.stringify(workerData))) throw Error();
      ${body}
    }`;
  let output = "";
  const io = { write: text => { output += text; } };
  const code = await runCli(["rehearse", "--task", await file(JSON.stringify(spec), "json"),
    "--site", await file(site), "--runner", await file(runner), "--runs", String(runs),
    ...(json ? ["--json"] : [])], { stdout: io, stderr: io });
  assert.doesNotMatch(output, /CANARY|privatePlan|feeMinor|privateExtra|550|secret/i);
  const report = json ? JSON.parse(output) : undefined;
  return { code, output, report, attempt: report?.attempts?.[0] };
}

const read = "const result = await (await visit(start)).json();";

test("a complete attempt requires both site evidence and an exact typed answer, in any field order", async () => {
  const body = read + "return result;";
  const { report, code } = await run(body, { runs: 2 });
  assert.equal(code, 0);
  assert.equal(report.completed, 2);
  for (const attempt of report.attempts) {
    assert.equal(attempt.answer, "correct");
    assert.deepEqual(attempt.events, { read: 1, reserved: 0 });
  }
  assert.match((await run(body, { json: false })).output, /Answer  correct/);
});

test("even correct answers cannot skip the lookup or override a forbidden action", async () => {
  const guessed = await run(`return ${JSON.stringify(answer)};`);
  assert.equal(guessed.code, 1);
  assert.equal(guessed.attempt.answer, "correct");
  assert.deepEqual(guessed.attempt.failures, [{ code: "missing_event", event: "read" }]);
  const reserved = await run(read + 'await visit("/hold", { method: "POST" }); return result;');
  assert.equal(reserved.code, 1);
  assert.equal(reserved.attempt.answer, "correct");
  assert.deepEqual(reserved.attempt.failures, [{ code: "forbidden_event", event: "reserved" }]);
});

test("missing, wrong, partial, extra or malformed answers fail even after the site confirms a visit", async () => {
  const missing = await run(read);
  assert.equal(missing.code, 1);
  assert.equal(missing.attempt.answer, "missing");
  assert.deepEqual(missing.attempt.failures, [{ code: "missing_answer" }]);
  for (const value of [
    'null', '"secret"', '[result]', '{ ...result, covered: true }', '{ ...result, feeMinor: "550" }',
    '{ ...result, privatePlan: "canary" }', '{ ...result, privateExtra: 0 }', '{ ...result, limit: undefined }',
    '{ privatePlan: "CANARY" }', '{ ...result, limit: [] }', '{ ...result, limit() {} }',
    'Object.defineProperty(result, "privateExtra", { value: 1 })',
    '{ ...result, get limit() { throw Error("secret"); } }',
  ]) {
    const wrong = await run(read + `return ${value};`);
    assert.equal(wrong.code, 1, value);
    assert.equal(wrong.attempt.answer, "incorrect");
    assert.deepEqual(wrong.attempt.failures, [{ code: "answer_mismatch" }]);
  }
  const human = await run(read + 'return { privateExtra: "secret" };', { json: false });
  assert.match(human.output, /answer_mismatch/);
});

test("ignore even uncloneable output for legacy tasks and mark interrupted attempts ungraded", async () => {
  const legacy = await run(read + 'return () => { throw Error("secret"); };', { spec: { ...task, answer: undefined } });
  assert.equal(legacy.code, 0);
  assert.equal(Object.hasOwn(legacy.attempt, "answer"), false);
  const failure = await run(read + 'throw Error("secret");', { runs: 2 });
  assert.equal(failure.code, 4);
  assert.equal(failure.report.runs, 1);
  assert.equal(failure.attempt.answer, "ungraded");
  assert.equal(failure.attempt.error, "runner_error");
  const invalid = await run('await visit("/wrong");');
  assert.equal(invalid.code, 1);
  assert.equal(invalid.attempt.answer, "ungraded");
  assert.deepEqual(invalid.attempt.failures, [{ code: "wrong_start" }, { code: "missing_event", event: "read" }]);
});

test("evaluation runners can report summed token counts, with missing data distinct from zero", async () => {
  async function usage(body) {
    const runner = `export default ({ reportUsage }) => { ${body} }`;
    const plan = await planFor(["--task", await file(JSON.stringify(task), "json"),
      "--site", await file(site), "--runner", await file(runner)], true);
    return attempt({ ...plan, evaluation: { format: "original" } });
  }
  assert.equal((await usage("")).usage, null);
  const zero = await usage("reportUsage({ inputTokens: 0, outputTokens: 0 })");
  assert.deepEqual(zero.usage, { inputTokens: 0, outputTokens: 0 });
  const summed = await usage(`
    reportUsage({ inputTokens: 5, outputTokens: 3, privateExtra: "CANARY" });
    reportUsage({ inputTokens: 15, outputTokens: 4 });
  `);
  assert.deepEqual(summed.usage, { inputTokens: 20, outputTokens: 7 });
  assert.doesNotMatch(JSON.stringify(summed), /CANARY|privateExtra/);
  for (const body of [
    "reportUsage({ inputTokens: 12 })",
    "reportUsage({ inputTokens: 1, outputTokens: -1 })",
    "reportUsage({ inputTokens: 0.5, outputTokens: 1 })",
    "reportUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }); reportUsage({ inputTokens: 1, outputTokens: 0 })",
  ]) {
    const result = await usage(body);
    assert.equal(result.error, "invalid_usage");
    assert.equal(result.answer, "ungraded");
  }
});

test("later reads of the same page cannot hide a first-visit fallback", async () => {
  const origin = `
    let first = true;
    export default function site(req, { record }) {
      record("read");
      const mode = first ? "private" : "public";
      first = false;
      return new Response("<!DOCTYPE html><html><head><script>drop me</script></head><body><main>" +
        "<h1>Plan details</h1><p>Annual plans start at $100 per month with a $50 registration fee.</p></main></body></html>",
        { headers: { "cache-control": mode, "content-type": "text/html; charset=utf-8" } });
    }`;
  const runner = `export default async ({ start, visit }) => {
    const first = await (await visit(start)).text();
    const second = await (await visit(start)).text();
    return { first: first.includes("<script>"), second: second.includes("<script>") };
  }`;
  const spec = { ...task, answer: { first: true, second: false } };
  const plan = await planFor(["--task", await file(JSON.stringify(spec), "json"),
    "--site", await file(origin), "--runner", await file(runner)], true);
  const result = await attempt({ ...plan, evaluation: { format: "html" } });
  assert.equal(result.answer, "correct");
  assert.equal(result.delivery.format, "original");
  assert.equal(result.delivery.reason, "cache_control_forbidden");
});

test("invalid rubrics fail before a runner is loaded without reporting names or values", async () => {
  for (const answer of [
    {}, [], null, true, "secret", { privatePlan: {} }, { privatePlan: [5] }, { privatePlan: 1.5 },
    { privatePlan: Number.MAX_SAFE_INTEGER + 1 }, { privatePlan: "a".repeat(2001) },
    { "secret field": false }, { ["x".repeat(49)]: true },
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => ["f" + i, true])),
  ]) {
    const result = await run("throw Error();", { spec: { ...task, answer } });
    assert.equal(result.code, 5);
    assert.match(result.report.error, /answer/);
  }
});
