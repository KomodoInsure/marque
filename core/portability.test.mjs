import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as core from "./index.mjs";

// Static import/export statements at the start of a line (comments are ignored).
const IMPORT_RE = /^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm;
const dir = fileURLToPath(new URL(".", import.meta.url));

// Runtime modules: everything reachable from index.mjs. Tests and core/scripts/
// (development helpers) are excluded.
function runtimeGraph(entry = "index.mjs", seen = new Set()) {
  if (seen.has(entry)) return seen;
  seen.add(entry);
  const source = readFileSync(dir + entry, "utf8");
  for (const m of source.matchAll(IMPORT_RE)) {
    if (m[1].startsWith("./")) runtimeGraph(m[1].slice(2), seen);
  }
  return seen;
}

test("runtime modules import nothing but each other", () => {
  const files = readdirSync(dir).filter(f => f.endsWith(".mjs") && !f.endsWith(".test.mjs"));
  const graph = runtimeGraph();
  assert.deepEqual([...graph].sort(), files.sort(), "every runtime module is reachable from index.mjs");
  for (const file of files) {
    const source = readFileSync(dir + file, "utf8");
    const specifiers = [...source.matchAll(IMPORT_RE)].map(m => m[1]);
    assert.doesNotMatch(source, /\bimport\s*\(/, `${file} uses dynamic import()`);
    for (const spec of specifiers) assert.ok(spec.startsWith("./"), `${file} imports ${spec}`);
    assert.doesNotMatch(source, /["']node:/, `${file} references node:*`);
    assert.doesNotMatch(source, /\brequire\s*\(/, `${file} uses require()`);
    for (const nodeOnly of ["process.", "Buffer", "__dirname", "__filename", "global."]) {
      assert.ok(!source.includes(nodeOnly), `${file} uses Node-only ${nodeOnly}`);
    }
  }
});

test("public API surface is stable", () => {
  assert.deepEqual(Object.keys(core).sort(), [
    "AGENT_FAMILIES", "AGENT_KINDS", "AGENT_PATTERN_FLAGS", "AGENT_PATTERN_SOURCE", "AGENT_VERIFICATIONS",
    "DEFAULT_MAX_BYTES", "DELIVERY_MODES", "READER_PATTERN_FLAGS", "READER_PATTERN_SOURCE", "UNSAFE_REQUEST_HEADERS",
    "agentKindForFamily", "classifyAgent", "extractActions", "htmlToMarkdown", "inspectRequestDelivery", "isReader",
    "isValidAgentClassification", "isValidAgentFamily", "isValidAgentKind", "isValidAgentVerification",
    "optimize", "optimizeHtml", "prefersMarkdown", "prepareActions", "previewActions", "shouldOptimize",
  ]);
  assert.equal(core.isReader.length, 1);
  assert.equal(core.classifyAgent.length, 1); // (request, options?)
  assert.equal(core.inspectRequestDelivery.length, 2); // (request, paths, options?)
  assert.equal(core.shouldOptimize.length, 2); // (request, paths, options?)
  assert.equal(core.optimize.length, 3); // (request, response, paths, options?)
  assert.equal(core.optimizeHtml.length, 2); // (html, options?)
  assert.equal(core.htmlToMarkdown.length, 2); // (compactHtml, options?)
  assert.equal(core.extractActions.length, 2); // (html, options?)
  assert.equal(core.prefersMarkdown.length, 1);
  assert.equal(core.prepareActions.length, 2); // (config, options?)
  assert.equal(core.previewActions.length, 3); // (actions, path, options)
  assert.equal(core.optimize.constructor.name, "AsyncFunction");
  assert.equal(core.DEFAULT_MAX_BYTES, 1_048_576);
  assert.deepEqual(core.DELIVERY_MODES, ["none", "reader", "markdown_only"]);
  assert.ok(Object.isFrozen(core.DELIVERY_MODES));
});

test("UNSAFE_REQUEST_HEADERS is frozen, lowercase and unique", () => {
  const list = core.UNSAFE_REQUEST_HEADERS;
  assert.ok(Array.isArray(list) && list.length > 0);
  assert.ok(Object.isFrozen(list));
  assert.throws(() => { "use strict"; list.push("x"); });
  for (const name of list) {
    assert.equal(typeof name, "string");
    assert.equal(name, name.toLowerCase(), name);
    assert.match(name, /^[a-z0-9-]+$/, name);
  }
  assert.equal(new Set(list).size, list.length);
  for (const required of ["cookie", "authorization", "proxy-authorization", "range", "if-range", "poppy-session",
    "x-prerender-revalidate", "x-vercel-protection-bypass", "x-draft-mode", "x-preview"]) {
    assert.ok(list.includes(required), required);
  }
});

test("UNSAFE_REQUEST_HEADERS ends with the seven Next.js / RSC framework headers, in order", () => {
  const list = core.UNSAFE_REQUEST_HEADERS;
  const framework = [
    "rsc",
    "next-router-state-tree",
    "next-router-prefetch",
    "next-router-segment-prefetch",
    "next-action",
    "x-nextjs-data",
    "x-middleware-subrequest",
  ];
  assert.equal(list.length, 23);
  for (const name of framework) assert.ok(list.includes(name), name);
  assert.deepEqual(list.slice(-7), framework);
  assert.deepEqual(list.slice(0, 16), [
    "cookie", "authorization", "proxy-authorization", "range", "if-range", "poppy-session",
    "x-prerender-revalidate", "x-prerender-revalidate-if-generated", "x-vercel-protection-bypass",
    "x-vercel-set-bypass-cookie", "x-draft-mode", "x-preview", "x-preview-token",
    "cf-access-jwt-assertion", "cf-access-client-id", "cf-access-client-secret",
  ]);
});

test("discovery finds nested tests under core/, cache/, analytics/, adapters/ and integration/ only", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { discoverTestFiles } = await import("./scripts/run-tests.mjs");
  const root = mkdtempSync(join(tmpdir(), "marque-discovery-"));
  try {
    assert.deepEqual(discoverTestFiles(root), [], "no roots: nothing found, no throw");
    for (const file of [
      "core/a.test.mjs",
      "cache/stores/nested/c.test.mjs",
      "cache/node_modules/pkg/x.test.mjs",
      "analytics/a.test.mjs",
      "analytics/worker/nested/b.test.mjs",
      "analytics/node_modules/pkg/x.test.mjs",
      "adapters/aws/nested/foo.test.mjs",
      "integration/sub/bar.test.mjs",
      "integration/deep/er/est/baz.test.mjs",
      "examples/agent-edge/worker.test.mjs",
      "adapters/aws/node_modules/pkg/x.test.mjs",
      "adapters/aws/helper.mjs",
      "integration/sub/notes.test.js",
    ]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), "");
    }
    assert.deepEqual(discoverTestFiles(root), [
      join("adapters", "aws", "nested", "foo.test.mjs"),
      join("analytics", "a.test.mjs"),
      join("analytics", "worker", "nested", "b.test.mjs"),
      join("cache", "stores", "nested", "c.test.mjs"),
      join("core", "a.test.mjs"),
      join("integration", "deep", "er", "est", "baz.test.mjs"),
      join("integration", "sub", "bar.test.mjs"),
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the runner exits non-zero when there are zero tests", async () => {
  const { mkdtempSync, mkdirSync, copyFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "marque-empty-"));
  try {
    mkdirSync(join(root, "core", "scripts"), { recursive: true });
    copyFileSync(new URL("./scripts/run-tests.mjs", import.meta.url), join(root, "core", "scripts", "run-tests.mjs"));
    const run = spawnSync(process.execPath, [join(root, "core", "scripts", "run-tests.mjs")], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /No \*\.test\.mjs files found/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
