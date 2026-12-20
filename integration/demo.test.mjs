// The one-command demo: `node integration/demo.mjs` must exit 0, offline, and tell the truth.
// Never starts a server: --serve is only parsed here, not run.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { ENROLLED_PAGES } from "./fixtures/cases.mjs";
import { parseArgs, runDemo } from "./demo.mjs";

const DEMO = fileURLToPath(new URL("./demo.mjs", import.meta.url));

test("node integration/demo.mjs exits 0 and prints the side-by-side summary", async () => {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [DEMO], { timeout: 10_000 });
  assert.equal(stderr, "");
  assert.match(stdout, /All checks passed in \d+ ms/);
  assert.doesNotMatch(stdout, /FAIL|LOST|CHANGED|poisoned: YES|origin HTML only: NO/);
  for (const path of ["/pricing", "/guides/migration"]) {
    assert.match(stdout, new RegExp(`${path}\\n\\s+bytes\\s+browser \\d+\\s+->\\s+reader \\d+\\s+\\(\\d+\\.\\d% smaller\\)`));
  }
  for (const fact of ["$19/seat/mo", "$49/seat/mo", "Up to 25 seats", "Plan limit: SSO and audit logs are available on Team and above only.",
    "Plan limit: bulk import on Starter is capped at 10,000 records per job."]) {
    assert.ok(stdout.split("\n").some((line) => /^\s+kept\s+/.test(line) && line.includes(fact)), fact);
  }
  assert.match(stdout, /Cache-Control: private, no-store\s+Vary: Accept-Encoding, User-Agent/);
  for (const path of ["/app", "/pricing-estimator", "/old-pricing", "/account"]) {
    assert.match(stdout, new RegExp(`${path}\\s+\\d{3}\\s+.*passthrough ok`));
  }
  assert.match(stdout, /stale\s+none \(headers\)\s+none \(bloat\)/);
  assert.match(stdout, /poisoned: no/);
});

test("runDemo(): enrolled pages shrink and keep every fact, with zero stale output", async () => {
  const result = await runDemo();
  assert.equal(result.ok, true);
  assert.ok(result.ms < 200, `ran in ${result.ms} ms`);
  assert.deepEqual(result.enrolled.map((p) => p.path), ["/pricing", "/guides/migration"]);
  for (const page of result.enrolled) {
    const spec = ENROLLED_PAGES[page.path];
    assert.ok(page.readerBytes < page.browserBytes && page.reduction > 0.1, page.path);
    assert.deepEqual(page.facts.map((f) => f.text), [...spec.facts, ...spec.planLimits]);
    assert.ok(page.facts.every((f) => f.kept), page.path);
    assert.equal(page.canonical, true);
    assert.equal(page.jsonLd, true);
    assert.equal(page.browserUntouched, true);
    assert.equal(page.cacheControl, "private, no-store");
    assert.match(page.vary, /\bUser-Agent\b/);
    assert.deepEqual(page.staleHeaders, []);
    assert.deepEqual(page.bloatLeft, []);
  }
});

test("runDemo(): excluded pages pass through and the shared cache is never poisoned", async () => {
  const result = await runDemo();
  assert.deepEqual(result.excluded.map((r) => [r.path, r.status, r.untouched]), [
    ["/app", 200, true], ["/pricing-estimator", 200, true], ["/old-pricing", 301, true], ["/account", 200, true],
  ]);
  for (const c of result.cache) {
    assert.ok(c.steps.every((s) => s.ok));
    assert.equal(c.storedEntries, 1);
    assert.equal(c.storedOriginalOnly, true);
    assert.equal(c.misses, 1);
    assert.equal(c.hits, c.steps.length - 1);
  }
});

test("--serve parsing (no server is started)", () => {
  assert.deepEqual(parseArgs([]), { serve: false });
  assert.deepEqual(parseArgs(["--serve"]), { serve: true, port: 4173 });
  assert.deepEqual(parseArgs(["--serve", "0"]), { serve: true, port: 0 });
  assert.deepEqual(parseArgs(["--serve", "8080"]), { serve: true, port: 8080 });
  assert.throws(() => parseArgs(["--serve", "http"]), /invalid port/);
});
