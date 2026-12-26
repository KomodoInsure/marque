// Test the optional command reader without contacting any provider. Isolate the
// child process's PATH so only the explicitly created fixture can answer.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const demo = "integration/fixtures/coverage-demo/";

test("evaluate can run a CLI reader with fresh prompts and aggregate usage privately", t => {
  const dir = mkdtempSync(join(tmpdir(), "marque-command-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stub = join(dir, "codex");
  writeFileSync(stub, `#!${process.execPath}
    const fs = require("node:fs");
    const prompt = fs.readFileSync(0, "utf8");
    const { task, pages } = JSON.parse(prompt.slice(prompt.lastIndexOf("\\n") + 1));
    if (prompt.includes("estimate_checked") || prompt.includes("CANARY") ||
        !task.includes("Northline") || pages[0].url !== "https://rehearse.example/coverage") process.exit(2);
    const answer = pages.length === 1 ? { get: "/public/find-coverage?limit=2000000" }
      : { answer: { lowUsd: 1800, highUsd: 2400, binding: false, floodIncluded: false } };
    console.log(JSON.stringify({type:"item.completed", item:{type:"agent_message", text: JSON.stringify(answer)}}));
    console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens: 42, output_tokens: 5}}));
  `, { mode: 0o755 });
  function run(...args) {
    const child = spawnSync(process.execPath, ["cli/check.mjs", "evaluate", "--task", demo + "task.json",
      "--site", demo + "origin.mjs", "--runner", "examples/evaluation/command-reader.mjs", "--json", ...args], {
      cwd: root, encoding: "utf8", timeout: 30000, env: {
        PATH: dir, MARQUE_READER: join(root, "examples/evaluation/codex-reader.mjs"), TMPDIR: dir,
      },
    });
    assert.doesNotMatch(child.stdout + child.stderr, /CANARY|Northline|highUsd|\.mjs:/);
    const report = JSON.parse(child.stdout);
    assert.equal(child.status, report.exitCode);
    return report;
  }
  // The shebang of the real adapter uses /usr/bin/env node.
  symlinkSync(process.execPath, join(dir, "node"));
  const r = run();
  assert.equal(r.exitCode, 0);
  for (const v of r.variants) {
    assert.equal(v.completed, 1);
    assert.deepEqual(v.attempts[0].usage, { inputTokens: 84, outputTokens: 10 });
  }
  writeFileSync(stub, `#!${process.execPath}
    console.log(JSON.stringify({type:"item.completed", item:{type:"agent_message", text:"CANARY"}}));
    console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens: 12, output_tokens: 4}}));
  `);
  const malformed = run();
  assert.equal(malformed.exitCode, 1);
  assert.deepEqual(malformed.variants.map(v => v.runs), [1, 1, 1]);
  for (const v of malformed.variants) {
    assert.equal(v.attempts[0].answer, "incorrect");
    assert.deepEqual(v.attempts[0].usage, { inputTokens: 12, outputTokens: 4 });
  }
  writeFileSync(stub, `#!${process.execPath}\nsetTimeout(() => process.exit(1), 10000);`);
  const timed = run("--timeout-ms", "1000");
  assert.equal(timed.exitCode, 4);
  assert.equal(timed.variants[0].attempts[0].error, "timeout");
  assert.ok(timed.variants[0].attempts[0].elapsedMs < 7000);
  writeFileSync(stub, `#!${process.execPath}\nconsole.error("CANARY"); process.exit(1);`);
  const failed = run();
  assert.equal(failed.exitCode, 4);
  assert.deepEqual(failed.variants.map(v => v.runs), [1, 0, 0]);
  assert.equal(failed.variants[0].attempts[0].error, "runner_error");
});
