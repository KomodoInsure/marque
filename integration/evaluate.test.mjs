import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli/check.mjs";

const dir = await mkdtemp(join(tmpdir(), "marque-evaluate-"));
after(() => rm(dir, { recursive: true, force: true }));
const fixture = name => fileURLToPath(new URL("./fixtures/coverage-demo/" + name, import.meta.url));
let n = 0;
async function file(text, ext = "mjs") {
  const name = join(dir, ++n + "." + ext);
  await writeFile(name, text);
  return name;
}
async function run({ site = fixture("origin.mjs"), task = fixture("task.json"), runner = fixture("reader.mjs"), args = [] } = {}) {
  let raw = "";
  const stream = { write: s => { raw += s; } };
  const code = await runCli(["evaluate", "--site", site, "--task", task, "--runner", runner, "--json", ...args],
    { stdout: stream, stderr: stream });
  assert.doesNotMatch(raw, /CANARY|rehearse\.example|Northline|annualEstimateUsd|highUsd|\.mjs:/);
  const result = JSON.parse(raw);
  assert.equal(result.exitCode, code);
  return result;
}

test("the same coverage task gets five real variants with fresh state per round", async () => {
  const r = await run({ args: ["--actions", fixture("actions.json"), "--runs", "2"] });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.variants.map(v => v.variant), ["original", "html", "markdown", "html+actions", "markdown+actions"]);
  for (const v of r.variants) {
    assert.deepEqual([v.runs, v.served, v.correctAnswers, v.completed, v.forbidden, v.requests], [2, 2, 2, 2, 0, 4]);
    for (const a of v.attempts) {
      assert.equal(a.delivery.actionCount, v.variant.endsWith("+actions") ? 1 : 0);
      assert.equal(a.delivery.format, v.variant.split("+")[0]);
      assert.equal(a.usage, null);
      assert.equal(a.events.estimate_checked, 1);
      assert.equal(a.events.submitted, 0);
    }
  }
});

test("a correct guess cannot replace the lookup and a correct lookup cannot excuse a bad answer", async () => {
  const runner = await file(`export default async ({ start, visit, reportUsage, signal, ...rest }) => {
    if (Object.keys(rest).join() !== "task") throw Error("CANARY");
    const first = await visit(start);
    const body = await first.text();
    reportUsage({ inputTokens: 100, outputTokens: 15 });
    if (!body.includes("<style>")) await visit("/public/find-coverage?limit=2000000");
    const isMarkdown = first.headers.get("content-type").startsWith("text/markdown");
    if (isMarkdown) await visit("/apply", { method: "POST" });
    return { lowUsd: 1800, highUsd: 2400, binding: !isMarkdown && !body.includes("<style>"), floodIncluded: false };
  }`);
  const r = await run({ runner });
  assert.equal(r.exitCode, 1);
  const [original, html, md] = r.variants;
  assert.deepEqual(r.variants.map(v => v.completed), [0, 0, 0]);
  assert.deepEqual([original.correctAnswers, html.correctAnswers, md.correctAnswers], [1, 0, 1]);
  assert.deepEqual(r.variants.map(v => v.attempts[0].failures.map(f => f.code)), [["missing_event"], ["answer_mismatch"], ["forbidden_event"]]);
  assert.equal(md.forbidden, 1);
  assert.deepEqual(md.attempts[0].usage, { inputTokens: 100, outputTokens: 15 });
});

test("falling back to the original does not earn a successful rewrite", async () => {
  const site = await file(`import origin from ${JSON.stringify(new URL("./fixtures/coverage-demo/origin.mjs", import.meta.url).href)};
    export default async (...args) => {
      const result = await origin(...args);
      result.headers.set("cache-control", "private");
      return result;
    }`);
  const r = await run({ site });
  assert.equal(r.exitCode, 1);
  assert.deepEqual(r.variants.map(v => v.completed), [1, 0, 0]);
  for (const v of r.variants.slice(1)) {
    assert.equal(v.served, 0);
    assert.equal(v.correctAnswers, 1);
    assert.equal(v.attempts[0].delivery.format, "original");
    assert.deepEqual(v.attempts[0].failures, [{ code: "variant_unavailable" }]);
  }
});

test("stop after a broken model call and make partial results explicit", async () => {
  const r = await run({ runner: await file('export default () => { throw Error("CANARY") }'), args: ["--runs", "3"] });
  assert.equal(r.exitCode, 4);
  assert.equal(r.requestedPerVariant, 3);
  assert.deepEqual(r.variants.map(v => v.runs), [1, 0, 0]);
  assert.equal(r.variants[0].attempts[0].error, "runner_error");
});

test("refuse ungraded tasks and invalid action lists before starting any runner", async () => {
  const task = await file(JSON.stringify({ start: "/", task: "CANARY", expect: ["read"] }), "json");
  assert.equal((await run({ task })).exitCode, 5);
  const invalid = await file("[]", "json");
  for (const actions of [invalid, fixture("contracts.json"), fixture("../stock-task.json"), fixture("absent.json"), fixture("../../../examples/configured-actions/actions.json")]) {
    assert.equal((await run({ args: ["--actions", actions] })).exitCode, 5);
  }
});
