// Release engineering contract for Marque 0.6.2: package metadata, the npm
// core + cache + analytics + CLI + Vercel overlay tarball (from npm pack and from the reproducible release:package),
// the curated reproducible source archive and the CI workflow.
//
// Everything is written under os.tmpdir() and removed in `finally`; nothing is
// left in the checkout. Offline only: npm runs with --offline and a temp cache.
// Every shipped file (CLI, Cloudflare verifier, integration suites) is required
// on every run: there is no "incomplete" mode and no skipped checks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import {
  BRAND_ASSET_FILES,
  FIXED_MTIME,
  HOST_ASSET_FILES,
  REQUIRED_FILES,
  ReleaseError,
  buildSourceRelease,
  buildTarGz,
  collectReleaseFiles,
  isDenied,
} from "../scripts/release-source.mjs";
import {
  PACKAGE_EXECUTABLE_FILES,
  PACKAGE_REQUIRED_FILES,
  VERCEL_OVERLAY_PACKAGE_FILES,
  buildPackageRelease,
  collectPackageFiles,
} from "../scripts/release-package.mjs";
import { createActionEvent, createEvent, serializeActionEvent, serializeEvent } from "../analytics/schema.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PKG = "@komodoinsure/marque";
const VERSION = "0.6.2";
const PREFIX = `marque-source-${VERSION}`;
const ARCHIVE = `${PREFIX}.tar.gz`;
const PACKAGE = `komodoinsure-marque-${VERSION}.tgz`;
const SCRIPTS = ["scripts/release-source.mjs", "scripts/release-package.mjs"];
const NPM_OFFLINE = ["--offline", "--ignore-scripts", "--no-audit", "--no-fund"];
/** Set when this suite runs inside an extracted source archive (no nested re-extraction). */
const EXTRACTED_RUN = process.env.MARQUE_RELEASE_EXTRACTED === "1";
const EXECUTABLES = [
  "cli/check.mjs",
  "cli/audit.mjs",
  "cli/report.mjs",
  "cli/measure.mjs",
  "adapters/cloudflare/verify.mjs",
  "adapters/static/access-log.mjs",
  "adapters/static/build.mjs",
  "examples/analytics-collector/collector.mjs",
  "examples/analytics-queue/ingress.mjs",
  "examples/analytics-queue/worker.mjs",
  "examples/analytics-posthog/provision-dashboard.mjs",
  "integration/analytics-demo.mjs",
  ...SCRIPTS,
];
const CACHE_FILES = ["cache/index.mjs", "cache/policy.mjs", "cache/memory.mjs", "cache/front.mjs", "cache/redis.mjs", "cache/README.md"];
/** Development-only cache modules: the source archive carries them, the npm tarball never does. */
const CACHE_DEV_FILES = ["cache/conformance.mjs", "cache/redis-live.mjs"];
const ANALYTICS_FILES = [
  "analytics/index.mjs",
  "analytics/schema.mjs",
  "analytics/sinks.mjs",
  "analytics/http.mjs",
  "analytics/queue.mjs",
  "analytics/redis.mjs",
  "analytics/aws.mjs",
  "analytics/postgres.mjs",
  "analytics/ingress.mjs",
  "analytics/posthog.mjs",
  "analytics/README.md",
  "analytics/QUEUE.md",
  "analytics/POSTHOG.md",
];
/** Unexported dashboard blueprint: the source archive carries it, the npm tarball never does. */
const ANALYTICS_DEV_FILES = ["analytics/posthog-dashboard.mjs"];
/** The exact contents of four example folders, in the order an archive lists them. */
const AGENT_OBSERVATION_EXAMPLE_FILES = ["README.md", "handler.mjs", "observation.test.mjs", "schema.mjs", "server.mjs"].map((name) => `examples/agent-observation/${name}`);
const CONFIGURED_ACTIONS_EXAMPLE_FILES = ["examples/configured-actions/actions.json"];
const POSTGRES_EXAMPLE_FILES = ["README.md", "forwarder.mjs", "ingress-handler.mjs", "maintenance.mjs", "postgres.live.mjs", "roles.sql", "schema.sql"].map((name) => `examples/analytics-postgres/${name}`);
const POSTHOG_EXAMPLE_FILES = ["README.md", "dashboard-template.json", "provision-dashboard.mjs", "queries.sql"].map((name) => `examples/analytics-posthog/${name}`);
const CORE_FILES = ["index", "actions", "agents", "html", "markdown", "negotiation", "optimize", "policy", "reader", "responsive"].map((name) => `core/${name}.mjs`);
const CLI_FILES = [
  "cli/check.mjs", "cli/audit.mjs", "cli/report.mjs", "cli/analyze.mjs", "cli/format.mjs",
  "cli/headers.mjs", "cli/measure.mjs", "cli/transport.mjs", "cli/README.md", "cli/MEASURE.md",
  "cli/REHEARSE.md", "cli/rehearse.mjs", "cli/rehearse-worker.mjs", "cli/rehearse-answer.mjs",
  "cli/rehearse-replay.mjs", "cli/EXPERIMENT.md", "cli/example-plan.json", "cli/example-pairs.json",
  "cli/experiment.mjs", "cli/experiment-score.mjs",
];
const EXPERIMENT_FILES = [
  "integration/experiment.test.mjs",
  "integration/fixtures/experiment-plan.json",
  "integration/fixtures/experiment-control.mjs",
  "integration/fixtures/experiment-candidate.mjs",
  "integration/fixtures/experiment-runner.mjs",
  "integration/fixtures/experiment-site.mjs",
];
/** The only files either artifact may ship from assets/. */
const BRAND_ASSETS = BRAND_ASSET_FILES.map((name) => `assets/${name}`);
const HOST_ASSETS = HOST_ASSET_FILES.map((name) => `assets/hosts/${name}`);
const PACKAGED_ASSETS = [...BRAND_ASSETS, ...HOST_ASSETS];
const HOST_ICONS = HOST_ASSETS.filter((f) => f.endsWith(".svg"));
/** Shipped files that must always be in the curated source archive. */
const SHIPPED = [
  "CONTRIBUTING.md",
  ...PACKAGED_ASSETS,
  "core/actions.mjs",
  "core/agents.mjs",
  "core/agents.test.mjs",
  "core/markdown.mjs",
  "core/negotiation.mjs",
  "core/responsive.mjs",
  "core/actions.test.mjs",
  "core/declared-actions.test.mjs",
  "core/markdown.test.mjs",
  "core/negotiation.test.mjs",
  "core/optimize-markdown.test.mjs",
  "core/responsive.test.mjs",
  ...CLI_FILES,
  ...CACHE_FILES,
  ...CACHE_DEV_FILES,
  "cache/cache.test.mjs",
  "cache/redis.test.mjs",
  ...ANALYTICS_FILES,
  ...ANALYTICS_DEV_FILES,
  "analytics/analytics.test.mjs",
  "analytics/http.test.mjs",
  "analytics/queue.test.mjs",
  "analytics/redis.test.mjs",
  "analytics/aws.test.mjs",
  "analytics/postgres.test.mjs",
  "analytics/ingress.test.mjs",
  "analytics/posthog.test.mjs",
  "analytics/posthog-dashboard.test.mjs",
  "adapters/aws/consumer.mjs",
  "adapters/aws/consumer.test.mjs",
  "adapters/aws/cache-preload-timing.test.mjs",
  "adapters/aws/scripts/preload.mjs",
  "integration/analytics-demo.mjs",
  "adapters/cloudflare/verify.mjs",
  "adapters/static/access-log.mjs",
  "adapters/static/actions.test.mjs",
  "adapters/static/nginx-analytics.conf",
  "adapters/static/Caddyfile.analytics",
  "adapters/vercel/CACHE.md",
  "adapters/vercel/PREBUILT-ACTIONS.md",
  "adapters/vercel/actions-dynamic.test.mjs",
  "adapters/vercel/overlay-actions.test.mjs",
  "adapters/vercel/prebuilt-actions.test.mjs",
  "adapters/vercel/agent-observation.test.mjs",
  "adapters/vercel/cache.mjs",
  "adapters/vercel/cache.test.mjs",
  "adapters/vercel/contracts.mjs",
  "adapters/vercel/markdown-metrics.test.mjs",
  "adapters/vercel/middleware.mjs",
  "adapters/vercel/overlay.mjs",
  "adapters/vercel/overlay.test.mjs",
  "adapters/vercel/prebuilt.mjs",
  "adapters/vercel/prebuilt-bundle.mjs",
  "adapters/vercel/prebuilt-runtime.mjs",
  "adapters/vercel/prebuilt.test.mjs",
  "adapters/vercel/rewrites.mjs",
  "adapters/vercel/verify-pilot.mjs",
  "adapters/vercel/verify-pilot.test.mjs",
  "integration/agent-observation.test.mjs",
  "integration/audit.test.mjs",
  "integration/buyer-journey.test.mjs",
  "integration/check.test.mjs",
  "integration/check-agents.test.mjs",
  "integration/check-content.test.mjs",
  "integration/check-headers.test.mjs",
  "integration/check-markdown.test.mjs",
  "integration/check-configured-actions.test.mjs",
  "integration/check-action-availability.test.mjs",
  "integration/configured-actions.test.mjs",
  "integration/ACTION_HANDOFF.md",
  "integration/action-handoff.test.mjs",
  "integration/fixtures/action-handoff-site.mjs",
  "integration/fixtures/stock-task.json",
  "integration/fixtures/stock-site.mjs",
  "integration/fixtures/text-reader.mjs",
  "integration/fixtures/answer-task.json",
  "integration/fixtures/handoff-task.json",
  "integration/fixtures/handoff-sessions.json",
  "integration/fixtures/answer-site.mjs",
  "integration/fixtures/answer-reader.mjs",
  "integration/fixtures/answer-evaluator.mjs",
  "integration/rehearse.test.mjs",
  "integration/rehearse-answer.test.mjs",
  "integration/rehearse-replay.test.mjs",
  ...EXPERIMENT_FILES,
  "integration/answer-verification.test.mjs",
  "integration/check-fixtures/pages.mjs",
  "integration/edge-verify.test.mjs",
  "integration/release.test.mjs",
  "integration/analytics-adapters.test.mjs",
  "integration/analytics-http-adapters.test.mjs",
  "integration/analytics-collector.test.mjs",
  "integration/analytics-queue.test.mjs",
  "integration/analytics-queue-redis.live.mjs",
  "integration/analytics-overlay-postgres-posthog.test.mjs",
  "integration/analytics-vercel-posthog-direct.test.mjs",
  "integration/aws-queue.test.mjs",
  "integration/measure.test.mjs",
  "integration/portability-boundaries.test.mjs",
  "integration/report.test.mjs",
  "integration/report-actions.test.mjs",
  ...AGENT_OBSERVATION_EXAMPLE_FILES,
  ...CONFIGURED_ACTIONS_EXAMPLE_FILES,
  "examples/analytics-collector/collector.mjs",
  "examples/analytics-collector/README.md",
  "examples/analytics-queue/ingress.mjs",
  "examples/analytics-queue/worker.mjs",
  "examples/analytics-queue/redis-client.mjs",
  "examples/analytics-queue/README.md",
  ...POSTGRES_EXAMPLE_FILES,
  ...POSTHOG_EXAMPLE_FILES,
  ...SCRIPTS,
];
const CORE_EXPORTS = [
  "AGENT_FAMILIES",
  "AGENT_KINDS",
  "AGENT_PATTERN_FLAGS",
  "AGENT_PATTERN_SOURCE",
  "AGENT_VERIFICATIONS",
  "DEFAULT_MAX_BYTES",
  "DELIVERY_MODES",
  "READER_PATTERN_FLAGS",
  "READER_PATTERN_SOURCE",
  "UNSAFE_REQUEST_HEADERS",
  "agentKindForFamily",
  "classifyAgent",
  "extractActions",
  "htmlToMarkdown",
  "inspectRequestDelivery",
  "isReader",
  "isValidAgentClassification",
  "isValidAgentFamily",
  "isValidAgentKind",
  "isValidAgentVerification",
  "optimize",
  "optimizeHtml",
  "prefersMarkdown",
  "prepareActions",
  "previewActions",
  "shouldOptimize",
];
const HTTP_EXPORTS = [
  "HTTP_SINK_DEFAULTS",
  "IDEMPOTENCY_KEY_HEADER",
  "createHttpSink",
  "isValidBearerToken",
  "isValidIdempotencyKey",
  "parseRetryAfter",
];
const ROOT_LICENSE = readFileSync(path.join(ROOT, "LICENSE"));
const FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head><title>Pricing</title><link rel="stylesheet" href="/assets/site.css"><style>body{font:16px sans-serif}</style><script src="/assets/app.js"></script></head>
<body><main><h1>Pricing</h1><p>The team plan costs $15 per seat per month, billed annually. Guests sign in with a one-time code.</p><a href="/contact">Contact sales</a></main></body>
</html>
`;

/** The neutral action in examples/configured-actions/actions.json, as an --actions file holds it. */
const DECLARED_ACTIONS = [
  {
    path: "/products",
    title: "Check availability",
    endpoint: "/api/availability",
    fields: [
      { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
      { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
    ],
  },
];
/** What every rendering of that action names. */
const DECLARED_ACTION_TEXTS = ["Check availability", "/api/availability"];
/** A fact on the /products page that both formats must keep. */
const ACTIONS_PAGE_TEXT = "Every desk and chair ships with a five-year warranty.";
/**
 * A synthetic /products page with enough style and script to remove that it is still smaller with the action added, and
 * enough markup that Markdown drops for the Markdown to be smaller than the compact HTML.
 */
const ACTIONS_HTML = `<!doctype html>
<html lang="en">
<head><title>Products</title><style>${Array.from({ length: 40 }, (_, i) => `.card-${i}{margin:0 auto;padding:24px}`).join("")}</style><script>window.bloat="${"x".repeat(500)}"</script></head>
<body><main><h1>Products</h1><p>${ACTIONS_PAGE_TEXT}</p><ul class="product-feature-list">${["Solid oak", "Steel frame", "Adjustable height", "Cable tray", "Flat packed", "Spare parts"].map((text) => `<li class="product-feature-list__item product-feature-list__item--included"><span class="product-feature-list__label">${text}</span></li>`).join("")}</ul></main></body>
</html>
`;

/** Valid marque.response.v1 lines: 2 compact, 1 original and 1 error in production, 1 compact test probe. */
const REPORT_JSONL = [
  { result: "compact", reason: "optimized", htmlBytesBefore: 1000, htmlBytesAfter: 400 },
  { result: "compact", reason: "optimized", htmlBytesBefore: 1000, htmlBytesAfter: 400, page: "pricing-page" },
  { result: "original", reason: "cache_control_forbidden" },
  { result: "error", reason: "upstream_5xx" },
  { result: "compact", reason: "optimized", environment: "test" },
]
  .map((over) => `${serializeEvent(createEvent({ ts: "2026-12-01T09:00:00Z", adapter: "custom", page: "/pricing", reader: "Claude-User", ...over }))}\n`)
  .join("");

/** Valid marque.action.v1 lines: one event of each stage in production and 1 test probe. */
const ACTION_JSONL = [
  { stage: "exposure", format: "markdown" },
  { stage: "invocation" },
  { stage: "outcome", outcome: "success" },
  { stage: "conversion" },
  { stage: "invocation", environment: "test" },
]
  .map((over) => `${serializeActionEvent(createActionEvent({ ts: "2026-12-01T09:00:00Z", adapter: "custom", page: "/products", action: "check_stock", reader: "Claude-User", ...over }))}\n`)
  .join("");

/** Start of every module smoke script: any network call fails the check, and `event` is one valid event. */
const OFFLINE = `
  globalThis.fetch = () => { throw new Error("network call"); };
  const event = ${REPORT_JSONL.split("\n")[0]};`;
const SQS_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/marque";

/** Script source of `visit(cache)`: one reader's request through `cache` and core's `optimize`, counting origin `fetches`. */
const VISIT = `
  let fetches = 0;
  const visit = async (cache) => {
    const request = new Request("https://site.example/pricing", { headers: { "user-agent": "Claude-User/1.0" } });
    const { response, cacheStatus } = await cache.resolve({
      request,
      fetchUpstream: async () => {
        fetches++;
        return new Response(${JSON.stringify(FIXTURE_HTML)}, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
      },
      transform: async (page) => {
        const compact = await optimize(request, page, ["/pricing"]);
        return { response: compact, rewritten: compact !== page };
      },
    });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text(), cacheStatus, fetches };
  };`;

/** Direct PostHog delivery as the build options name it. The project token itself is only ever a runtime setting. */
const POSTHOG_OPTIONS = { siteId: "site.example", host: "us", tokenEnv: "POSTHOG_PROJECT_TOKEN", hostEnv: "POSTHOG_HOST" };
const POSTHOG_TOKEN = "phc_offline_test_token";
/** No PostHog or Vercel setting reaches a function from the machine that runs this suite. */
const POSTHOG_UNSET = { POSTHOG_PROJECT_TOKEN: undefined, POSTHOG_HOST: undefined, MARQUE_POSTHOG_TOKEN: undefined, MARQUE_POSTHOG_HOST: undefined, MARQUE_TEST_RUN_ID: undefined, VERCEL_ENV: undefined, VERCEL_URL: undefined };

/** Script source: one reader and one browser through `respond(path, init)`, which `load` defines, with fetch a fake PostHog. */
const visitWithPostHog = (load) => `
  const requests = [], logged = [], pages = [];
  globalThis.fetch = async (url, { method, body }) => { requests.push({ url: String(url), method, body: JSON.parse(body) }); return Response.json({ status: "Ok" }); };
  console.error = (line) => logged.push(line);
  ${load}
  for (const userAgent of ["Claude-User/1.0", "Mozilla/5.0 Chrome/131.0.0.0"]) {
    const response = await respond("/pricing/", { headers: { "user-agent": userAgent } });
    pages.push({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
  }
  // Node gets here only once every delivery has settled.
  process.once("beforeExit", () => console.log(JSON.stringify({ reader: pages[0], browser: pages[1], requests, logged })));`;

/**
 * Check a deployment built with POSTHOG_OPTIONS and analyticsEnv "test". `visit(env)` runs a visitWithPostHog() script
 * with those settings, and `checkBrowser` gets the browser's response.
 */
function checkPostHogDelivery(visit, checkBrowser) {
  for (const [host, origin] of [[undefined, "https://us.i.posthog.com"], ["https://posthog.example", "https://posthog.example"]]) {
    const { reader, browser, requests, logged } = visit({ ...POSTHOG_UNSET, POSTHOG_PROJECT_TOKEN: POSTHOG_TOKEN, POSTHOG_HOST: host });
    isCompact(reader, "reader");
    checkBrowser(browser);
    assert.deepEqual(logged, []);
    assert.equal(requests.length, 1, "one event, for the reader and not the browser");
    const [{ url, method, body }] = requests;
    assert.deepEqual([url, method, body.api_key], [`${origin}/i/v0/e/`, "POST", POSTHOG_TOKEN]);
    assert.deepEqual([body.event, body.distinct_id], ["marque_reader_response", "marque:v1:site.example:test:Claude-User"]);
    const { $process_person_profile: profile, marque_site: site, marque_environment: environment, marque_page: page, marque_result: result } = body.properties;
    assert.deepEqual([profile, site, environment, page, result], [false, "site.example", "test", "/pricing/", "compact"]);
  }

  // Without a token nothing is sent, one fixed line says why, and both visitors still get their page.
  const { reader, browser, requests, logged } = visit(POSTHOG_UNSET);
  isCompact(reader, "reader without a token");
  checkBrowser(browser);
  assert.deepEqual(requests, []);
  assert.deepEqual(logged.map((line) => JSON.parse(line)), [{ marque: "analytics_posthog_error", reason: "missing_token", status: null }]);
}

function isCompact({ status, headers, body }, what) {
  assert.equal(status, 200, what);
  assert.equal(headers["cache-control"], "private, no-store", what);
  assert.match(headers.vary, /\bUser-Agent\b/i, what);
  assert.ok(body.includes("$15 per seat per month") && !/<script|<style|site\.css/.test(body), body);
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const tmp = (label) => mkdtempSync(path.join(os.tmpdir(), `marque-release-${label}-`));

function run(cmd, args, { cwd = ROOT, env = {}, input } = {}) {
  const r = spawnSync(cmd, args, {
    cwd,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      // Inherited from this test process, it makes a nested `node --test` run no files and still exit 0.
      NODE_TEST_CONTEXT: undefined,
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
      ...env,
    },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return r;
}

function ok(r, what) {
  assert.equal(r.status, 0, `${what} exited ${r.status}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
  return r;
}

/** Copy the curated source tree into `dest` (a synthetic workspace). */
function copyWorkspace(dest) {
  const { files } = collectReleaseFiles(ROOT);
  for (const f of files) {
    const to = path.join(dest, ...f.path.split("/"));
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(f.abs, to);
  }
  return files.map((f) => f.path);
}

function write(root, rel, text = "") {
  const to = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(to), { recursive: true });
  writeFileSync(to, text);
}

/** Minimal USTAR reader for verifying our own archives (handles PAX `path`). */
function readTar(buf) {
  const entries = [];
  let off = 0;
  let paxPath = null;
  const str = (s, e) => buf.subarray(off + s, off + e).toString("utf8").replace(/\0.*$/s, "");
  const num = (s, e) => parseInt(str(s, e).trim() || "0", 8);
  while (off + 512 <= buf.length) {
    if (buf.subarray(off, off + 512).every((b) => b === 0)) break;
    const size = num(124, 136);
    const type = str(156, 157) || "0";
    const dataStart = off + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    if (type === "x") {
      const m = /\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      paxPath = m ? m[1] : null;
    } else {
      entries.push({
        name: paxPath ?? str(0, 100),
        mode: num(100, 108),
        uid: num(108, 116),
        gid: num(116, 124),
        size,
        mtime: num(136, 148),
        type,
        magic: str(257, 263),
        uname: str(265, 297),
        gname: str(297, 329),
        data: Buffer.from(data),
      });
      paxPath = null;
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
  return entries;
}

/** Files of adapters/vercel/ that ship in the source archive only. */
const VERCEL_SOURCE_ONLY = ["README.md", "CACHE.md", "prebuilt.mjs", "handler.mjs"];

/** Check the marque package installed in `consumer`: every entry point on its own, with unrelated modules hidden, and the CLI. */
async function checkInstalledPackage(t, consumer) {
  const installed = path.join(consumer, "node_modules", ...PKG.split("/"));

  /** Run `fn` with some installed files or directories renamed away. */
  const withHidden = (dirs, fn) => {
    const moved = [];
    try {
      for (const name of dirs) {
        const from = path.join(installed, name);
        assert.ok(existsSync(from), `installed package ships ${name}`);
        renameSync(from, `${from}.hidden`);
        moved.push(from);
      }
      return fn();
    } finally {
      for (const from of moved) renameSync(`${from}.hidden`, from);
    }
  };
  const evaluate = (script, what, { cwd = consumer, env } = {}) =>
    JSON.parse(ok(run(process.execPath, ["--input-type=module", "-e", script], { cwd, env }), what).stdout);

  await t.test("the README lookup and first steps work offline without a source checkout", () => {
    const readme = readFileSync(path.join(installed, "README.md"), "utf8");
    const firstSteps = readme.split("\n## Check a page\n")[0];
    const command = firstSteps.split("```sh\n")[1].split("\n```")[0];
    const preview = (cwd) => ok(run("sh", ["-c", command], { cwd }), "offline lookup preview").stdout;
    const output = preview(consumer);
    assert.equal(output, preview(ROOT));
    assert.ok(output.includes("GET https://shop.example/stock?store={store}"));
    assert.match(output, /`north`: North.*`south`: South/);
    const version = firstSteps.match(/`(node -p '[^`]+')`/)[1];
    assert.equal(ok(run("sh", ["-c", version], { cwd: consumer }), "installed version").stdout.trim(), VERSION);

    // The same guides serve both layouts. The opening links must work in
    // node_modules. Any source-only reference must exist in the source release.
    const links = text => [...text.matchAll(/\]\(([^#)\s]+)(?:#[^)\s]*)?\)/g)]
      .map(m => m[1]).filter(href => !/^[a-z]+:/i.test(href));
    for (const href of links(firstSteps)) assert.ok(existsSync(path.join(installed, href)), href);
    const source = new Set(collectReleaseFiles(ROOT).files.map(f => f.path));
    for (const file of PACKAGE_REQUIRED_FILES.filter(f => f.endsWith(".md"))) {
      const text = readFileSync(path.join(installed, file), "utf8");
      for (const href of links(text)) {
        const target = path.posix.join(path.posix.dirname(file), href);
        if (existsSync(path.join(installed, target))) continue;
        assert.ok(source.has(target) || source.has(path.posix.join(target, "README.md")), file + " links to " + href);
        if (file !== "README.md") assert.match(text, /README\.md#package-and-source-guides\)/, file);
      }
    }
    assert.ok(firstSteps.includes("## Package and source guides\n"));
  });

  await t.test("@komodoinsure/marque and @komodoinsure/marque/core load the Web-API core without cli/, cache/, analytics/ or adapters/", () => {
    const script = `${OFFLINE}
      const out = {};
      for (const spec of ["@komodoinsure/marque", "@komodoinsure/marque/core"]) out[spec] = Object.keys(await import(spec)).sort();
      const { classifyAgent, htmlToMarkdown, inspectRequestDelivery, optimizeHtml, prefersMarkdown } = await import("@komodoinsure/marque");
      out.html = optimizeHtml(${JSON.stringify(FIXTURE_HTML)});
      out.prefers = ["text/markdown", "text/html"].map(prefersMarkdown);
      out.markdown = htmlToMarkdown(out.html, { url: "https://site.example/pricing" });
      out.agents = ["Claude-User/1.0", "ExampleAgent/1.0"].map((userAgent) => {
        const request = new Request("https://site.example/pricing", { headers: { "user-agent": userAgent, accept: "text/markdown" } });
        const { family, kind, verification } = classifyAgent(request);
        const { mode, allowCompactHtml, allowMarkdown } = inspectRequestDelivery(request, ["/pricing"], { markdown: true, markdownByAccept: true });
        return { family, kind, verification, mode, allowCompactHtml, allowMarkdown };
      });
      console.log(JSON.stringify(out));`;
    const out = withHidden(["cli", "cache", "analytics", "adapters"], () => evaluate(script, "consumer import"));
    assert.deepEqual(out["@komodoinsure/marque"], CORE_EXPORTS);
    assert.deepEqual(out["@komodoinsure/marque/core"], CORE_EXPORTS);
    assert.ok(!out.html.includes("<script") && !out.html.includes("<style") && !out.html.includes("site.css"), out.html);
    assert.ok(out.html.includes("$15 per seat per month"), out.html);
    assert.deepEqual(out.prefers, [true, false], "prefersMarkdown picks Markdown only when Accept asks for it");
    for (const text of ["$15 per seat per month", "https://site.example/contact"]) assert.ok(out.markdown?.includes(text), `Markdown has ${text}:\n${out.markdown}`);
    assert.deepEqual(out.agents, [
      { family: "Claude-User", kind: "reader", verification: "claimed", mode: "reader", allowCompactHtml: true, allowMarkdown: true },
      { family: null, kind: "unknown", verification: "unknown", mode: "markdown_only", allowCompactHtml: false, allowMarkdown: true },
    ], "a User-Agent is only a claim, and an unknown client that prefers Markdown never gets compact HTML");

    // An operator's declared action is prepared, previewed and added to both formats by core alone.
    const actionsScript = `${OFFLINE}
      const { optimize, prepareActions, previewActions } = await import("@komodoinsure/marque");
      const page = ${JSON.stringify(ACTIONS_HTML)}, url = "https://site.example/products";
      const empty = [undefined, []].map((config) => {
        const prepared = prepareActions(config);
        return { version: prepared.version, actions: prepared.actions, paths: prepared.paths, frozen: Object.isFrozen(prepared) };
      });
      let refused = null;
      try { prepareActions(null); } catch (error) { refused = error instanceof TypeError; }
      const prepared = prepareActions(${JSON.stringify(DECLARED_ACTIONS)}, { paths: ["/products"] });
      const { ok, reason, html, markdown } = previewActions(prepared, "/products", { url });
      const served = [];
      for (const accept of ["text/html", "text/markdown"]) {
        const request = new Request(url, { headers: { "user-agent": "Claude-User/1.0", accept } });
        const original = new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
        let decision;
        const deliveries = [];
        const response = await optimize(request, original, ["/products"], { actions: prepared, url, markdown: true, onDecision: (d) => { decision = d; }, onActionDelivery: (d) => { deliveries.push(d); } });
        served.push({ type: response.headers.get("content-type"), rewritten: response !== original, body: await response.text(), decision, deliveries });
      }
      console.log(JSON.stringify({ empty, refused, paths: prepared.paths, preview: { ok, reason, html, markdown }, served }));`;
    const { empty, refused, paths, preview, served } = withHidden(["cli", "cache", "analytics", "adapters"], () => evaluate(actionsScript, "consumer declared actions"));
    const none = { version: 1, actions: [], paths: [], frozen: true };
    assert.deepEqual(empty, [none, none], "no configuration and an empty one both declare nothing");
    assert.equal(refused, true, "prepareActions(null) throws a TypeError");
    assert.deepEqual(paths, ["/products"]);
    assert.equal(preview.ok, true, `previewActions: ${preview.reason}`);
    for (const text of DECLARED_ACTION_TEXTS) {
      assert.ok(preview.html?.includes(text), `the HTML preview has ${text}:\n${preview.html}`);
      assert.ok(preview.markdown?.includes(text), `the Markdown preview has ${text}:\n${preview.markdown}`);
    }
    for (const [i, type] of ["text/html", "text/markdown"].entries()) {
      const { body, decision, deliveries, ...response } = served[i];
      assert.equal(response.rewritten, true, `${type}: ${JSON.stringify(decision)}`);
      assert.ok(response.type.startsWith(type), `${type} was asked for, ${response.type} was served: ${JSON.stringify(decision)}`);
      assert.ok(Buffer.byteLength(body) < Buffer.byteLength(ACTIONS_HTML), `${type} with the action is smaller than the original`);
      for (const text of [ACTIONS_PAGE_TEXT, ...DECLARED_ACTION_TEXTS]) assert.ok(body.includes(text), `${type} has ${text}:\n${body}`);
      assert.deepEqual(deliveries, [{ endpoint: "/api/availability", format: type.slice("text/".length) }], `${type}: onActionDelivery reports the action once`);
    }
  });

  await t.test("@komodoinsure/marque/cache loads without cli/, analytics/, adapters/ or the Redis store and answers a second reader from memory", () => {
    const script = `${OFFLINE}${VISIT}
      const { optimize } = await import("@komodoinsure/marque");
      const { createCompactHtmlCache, createLayeredCacheStore, createMemoryCacheStore, isCacheStore } = await import("@komodoinsure/marque/cache");
      const cache = createCompactHtmlCache();
      const first = await visit(cache), second = await visit(cache);
      const layered = createLayeredCacheStore({ backend: createMemoryCacheStore() });
      const rejected = [{ maxEntries: 0 }, { frontCache: true }, { store: {} }].map((options) => {
        try { return typeof createCompactHtmlCache(options); } catch (error) { return error.name; }
      });
      console.log(JSON.stringify({ first, second, layered: isCacheStore(layered), rejected }));`;
    const { first, second, layered, rejected } = withHidden(["cli", "analytics", "adapters", "cache/redis.mjs"], () => evaluate(script, "import marque/cache"));
    isCompact(first, "first reader");
    isCompact(second, "second reader");
    assert.deepEqual([first.cacheStatus, second.cacheStatus, second.fetches], ["miss", "hit", 1]);
    assert.equal(layered, true);
    assert.deepEqual(rejected, ["TypeError", "TypeError", "TypeError"], "bad options are refused");
  });

  await t.test("@komodoinsure/marque/cache/redis loads without cli/, analytics/ or adapters/ and shares a page through a fake client", () => {
    const script = `${OFFLINE}${VISIT}
      const { optimize } = await import("@komodoinsure/marque");
      const { createCompactHtmlCache, isCacheStore } = await import("@komodoinsure/marque/cache");
      const { createRedisCacheStore, isRedisCacheStore } = await import("@komodoinsure/marque/cache/redis");
      const scripts = [], token = ["seed", "0", "0", "0"];
      let page = [];
      const sendCommand = async ([command, source, keyCount, ...rest]) => {
        if (command === "EVALSHA") throw new Error("NOSCRIPT No matching script.");
        const name = /^-- marque:cache:(\\w+)/.exec(source)[1];
        const argv = rest.slice(Number(keyCount));
        scripts.push(name);
        if (name === "put") {
          // Keep the entry's metadata and body, wherever the script says it takes them from.
          const [, meta, body] = /'m:' \\.\\. id, ARGV\\[(\\d+)\\], 'b:' \\.\\. id, ARGV\\[(\\d+)\\]/.exec(source);
          page = [argv[Number(meta) - 1], argv[Number(body) - 1]];
        }
        return { getUrl: [...token, "0", ...page], beginFetch: [...token, "1"], put: [1, "ok", 0, 0, ...token] }[name];
      };
      const stores = [1, 2].map(() => createRedisCacheStore({ sendCommand }));
      const [one, two] = stores.map((store) => createCompactHtmlCache({ store }));
      const first = await visit(one), second = await visit(two);
      const recognized = stores.every((store) => isCacheStore(store) && isRedisCacheStore(store));
      console.log(JSON.stringify({ first, second, recognized, scripts }));`;
    const { first, second, recognized, scripts } = withHidden(["cli", "analytics", "adapters"], () => evaluate(script, "import marque/cache/redis"));
    isCompact(first, "first instance");
    isCompact(second, "second instance");
    assert.equal(second.body, first.body);
    assert.deepEqual([first.cacheStatus, second.cacheStatus, second.fetches], ["miss", "hit", 1]);
    assert.equal(recognized, true);
    assert.deepEqual(scripts, ["getUrl", "beginFetch", "put", "getUrl"]);
  });

  // Each opt-in transport is hidden from the others: an entry point loads only if nothing in its graph imports a hidden one.
  const without = (...names) => ["cli", "cache", "adapters", ...names.map((name) => `analytics/${name}.mjs`)];

  await t.test("@komodoinsure/marque/analytics validates events without cli/, cache/ or any transport, and re-exports none", () => {
    const script = `${OFFLINE}
      const analytics = await import("@komodoinsure/marque/analytics");
      const { createAnalyticsCollector, parseEventLine, validateEvent } = analytics;
      const parsed = parseEventLine(JSON.stringify(event));
      console.log(JSON.stringify({
        collector: typeof createAnalyticsCollector,
        schema: parsed?.schema,
        valid: validateEvent(parsed),
        forged: validateEvent({ ...parsed, extra: 1 }).ok,
        observations: [typeof analytics.parseAnalyticsEventLine, analytics.AGENT_OBSERVATION_SCHEMA],
        transports: ["createHttpSink", "createQueueSink", "createRedisQueue", "createSqsQueue", "createPostgresQueue", "createPostgresForwarder", "createAnalyticsIngressHandler", "createPostHogSink"].filter((name) => name in analytics),
      }));`;
    assert.deepEqual(withHidden(without("http", "queue", "redis", "aws", "postgres", "ingress", "posthog"), () => evaluate(script, "import marque/analytics")), {
      collector: "function",
      schema: "marque.response.v1",
      valid: { ok: true },
      forged: false,
      observations: ["function", "marque.agent_observation.v1"],
      transports: [],
    });

    // Action events are a schema of their own, built and checked by the same entry point.
    const actionsScript = `${OFFLINE}
      const analytics = await import("@komodoinsure/marque/analytics");
      const { canonicalizeActionEvent, createActionEvent, parseAnalyticsEventLine, serializeAnalyticsEvent, validateActionEvent, validateAnalyticsEvent } = analytics;
      const input = { ts: "2026-12-01T09:00:00Z", adapter: "custom", page: "/products", action: "check_stock", reader: "Claude-User" };
      const exposure = createActionEvent({ ...input, stage: "exposure", format: "markdown" });
      const outcome = createActionEvent({ ...input, stage: "outcome", outcome: "success" });
      console.log(JSON.stringify({
        schema: analytics.ACTION_EVENT_SCHEMA,
        missing: ["createActionEvent", "validateActionEvent", "canonicalizeActionEvent", "createActionPublisher", "emitActionEvent"].filter((name) => typeof analytics[name] !== "function"),
        events: [exposure, outcome].map((created) => ({
          created,
          valid: [validateActionEvent(created), validateAnalyticsEvent(created)],
          canonical: canonicalizeActionEvent(created),
          parsed: parseAnalyticsEventLine(serializeAnalyticsEvent(created)),
        })),
        endpoint: createActionEvent({ ...input, action: "/api/availability", stage: "exposure", format: "markdown" }),
        extraKey: validateActionEvent({ ...exposure, extra: 1 }),
        strayFormat: validateActionEvent({ ...outcome, format: "markdown" }),
      }));`;
    const { events, ...actions } = withHidden(without("http", "queue", "redis", "aws", "postgres", "ingress", "posthog"), () => evaluate(actionsScript, "marque/analytics action events"));
    assert.deepEqual(actions, {
      schema: "marque.action.v1",
      missing: [],
      endpoint: null, // an endpoint never stands in for its alias
      extraKey: { ok: false, reason: "invalid_keys" },
      strayFormat: { ok: false, reason: "invalid_format" },
    });
    assert.deepEqual(events.map(({ created }) => [created.stage, created.format, created.outcome]), [["exposure", "markdown", null], ["outcome", null, "success"]]);
    for (const { created, valid, canonical, parsed } of events) {
      assert.equal(created.schema, "marque.action.v1");
      assert.deepEqual(valid, [{ ok: true }, { ok: true }], created.stage);
      assert.deepEqual([canonical, parsed], [created, created], created.stage);
    }
  });

  await t.test("@komodoinsure/marque/analytics/http loads without cli/, cache/ or the queue modules", () => {
    const script = `${OFFLINE}
      const sink = await import("@komodoinsure/marque/analytics/http");
      const deliver = sink.createHttpSink({ url: () => undefined, token: () => undefined });
      const { reason, attempts } = await deliver(event);
      console.log(JSON.stringify({ exports: Object.keys(sink).sort(), reason, attempts }));`;
    assert.deepEqual(withHidden(without("queue", "redis", "aws", "postgres", "ingress", "posthog"), () => evaluate(script, "import marque/analytics/http")), {
      exports: HTTP_EXPORTS,
      reason: "missing_url", // an unset collector URL fails the delivery before any request
      attempts: 0,
    });
  });

  await t.test("@komodoinsure/marque/analytics/queue loads without cli/, cache/ or a driver and stores an envelope in any queue", () => {
    const script = `${OFFLINE}
      const { createQueueEnvelope, createQueueSink, parseQueueEnvelope } = await import("@komodoinsure/marque/analytics/queue");
      const { idempotencyKey } = createQueueEnvelope(event, { idempotencyKey: "installed-key-1" });
      const items = [];
      const queue = { name: "memory", enqueue: async (item) => ({ ok: true, messageId: String(items.push(item)) }) };
      const { ok, driver, messageId } = await createQueueSink({ queue })(event, { idempotencyKey });
      const { envelope: stored } = parseQueueEnvelope(items[0].body);
      console.log(JSON.stringify({ ok, driver, messageId, stored, event }));`;
    const out = withHidden(without("redis", "aws", "postgres", "ingress", "posthog"), () => evaluate(script, "import marque/analytics/queue"));
    assert.deepEqual([out.ok, out.driver, out.messageId], [true, "memory", "1"]);
    assert.deepEqual([out.stored.schema, out.stored.idempotencyKey], ["marque.queue.v1", "installed-key-1"]);
    assert.deepEqual(out.stored.event, out.event);
  });

  await t.test("@komodoinsure/marque/analytics/redis loads without cli/, cache/ or the HTTP and AWS modules and needs only sendCommand", () => {
    const script = `${OFFLINE}
      const { createRedisQueue } = await import("@komodoinsure/marque/analytics/redis");
      const { createQueueSink } = await import("@komodoinsure/marque/analytics/queue");
      const commands = [];
      const queue = createRedisQueue({ sendCommand: async (args) => { commands.push(args); return [1, "1-0"]; } });
      const { ok, messageId } = await createQueueSink({ queue })(event);
      console.log(JSON.stringify({ ok, messageId, commands }));`;
    const { ok: stored, messageId, commands } = withHidden(without("http", "aws", "postgres", "ingress", "posthog"), () => evaluate(script, "import marque/analytics/redis"));
    assert.deepEqual([stored, messageId, commands.length], [true, "1-0", 1]);
    assert.deepEqual([commands[0][0], commands[0][3]], ["EVAL", "marque:analytics:events"]);
    assert.equal(JSON.parse(commands[0].at(-1)).schema, "marque.queue.v1");
  });

  await t.test("@komodoinsure/marque/analytics/aws loads without cli/, cache/, the HTTP and Redis modules or an AWS SDK", () => {
    const script = `${OFFLINE}
      const { createAwsQueue, createSqsQueue } = await import("@komodoinsure/marque/analytics/aws");
      const { createQueueSink } = await import("@komodoinsure/marque/analytics/queue");
      const sent = [];
      const options = { queueUrl: ${JSON.stringify(SQS_URL)}, sendMessage: async (params) => ({ MessageId: "sqs-" + sent.push(params) }) };
      const results = [];
      for (const queue of [createSqsQueue(options), createAwsQueue(options)]) results.push(await createQueueSink({ queue })(event));
      const sdk = await import("@aws-sdk/client-sqs").then(() => "installed", (error) => error.code);
      console.log(JSON.stringify({ results: results.map((r) => [r.ok, r.driver, r.messageId]), sent, sdk }));`;
    const { results, sent, sdk } = withHidden(without("http", "redis", "postgres", "ingress", "posthog"), () => evaluate(script, "import marque/analytics/aws"));
    assert.deepEqual(results, [[true, "sqs", "sqs-1"], [true, "sqs", "sqs-2"]]);
    for (const { QueueUrl, MessageBody } of sent) assert.deepEqual([QueueUrl, JSON.parse(MessageBody).schema], [SQS_URL, "marque.queue.v1"]);
    assert.equal(sdk, "ERR_MODULE_NOT_FOUND", "no AWS SDK is installed");
  });

  await t.test("@komodoinsure/marque/analytics/postgres loads with only the event schema and the queue and needs only a query function", () => {
    const script = `${OFFLINE}
      const { createPostgresForwarder, createPostgresGrantsSql, createPostgresQueue, createPostgresSchemaSql } = await import("@komodoinsure/marque/analytics/postgres");
      const statements = [];
      const query = async (text, params) => { statements.push({ text, params }); return { rows: [{ id: "1" }] }; };
      const committed = await createPostgresQueue({ query, environment: "production" }).commit("installed-key-1", null, event);
      const refused = [createPostgresSchemaSql, createPostgresGrantsSql].map((createSql) => {
        try { return typeof createSql({ schema: "public" }); } catch (error) { return error.name; }
      });
      console.log(JSON.stringify({ schema: createPostgresSchemaSql(), grants: createPostgresGrantsSql(), refused, committed, statements, event, forwarder: typeof createPostgresForwarder }));`;
    const hidden = without("index", "sinks", "http", "redis", "aws", "ingress", "posthog");
    const { schema, grants, refused, committed, statements, event, forwarder } = withHidden(hidden, () => evaluate(script, "import marque/analytics/postgres"));
    assert.ok(schema.includes('CREATE TABLE IF NOT EXISTS "marque_analytics"."events"'), schema);
    assert.match(grants, /^GRANT INSERT \([^)]+\) ON TABLE "marque_analytics"\."events" TO "marque_analytics_ingress";$/m);
    assert.deepEqual(refused, ["TypeError", "TypeError"], "the public schema is refused");
    assert.deepEqual(committed, { status: "created", id: "1" });
    assert.equal(statements.length, 1);
    const [{ text, params }] = statements;
    assert.match(text, /^INSERT INTO "marque_analytics"\."events" /);
    assert.deepEqual([params[0], params.at(-1)], ["installed-key-1", serializeEvent(event)]);
    assert.ok(!text.includes("installed-key-1"), "values are bound, never written into the SQL");
    assert.equal(forwarder, "function");
  });

  await t.test("@komodoinsure/marque/analytics/ingress loads with only the HTTP sink's helpers and stores an authenticated event", () => {
    const script = `${OFFLINE}
      const { createAnalyticsIngressHandler, createNodeIngressHandler } = await import("@komodoinsure/marque/analytics/ingress");
      const commits = [];
      const handle = createAnalyticsIngressHandler({
        store: { commit: async (key, line, stored) => { commits.push({ key, line, stored }); return { status: "created" }; } },
        token: "offline-test-token",
        allowedEnvironments: ["production"],
        allowedAdapters: ["custom"],
        allowedPages: ["/pricing"],
      });
      const send = async (authorization) => {
        const headers = { "content-type": "application/json", "idempotency-key": "installed-key-1", ...authorization };
        const response = await handle(new Request("https://site.example/events", { method: "POST", headers, body: JSON.stringify(event) }));
        return { status: response.status, key: response.headers.get("idempotency-key"), body: await response.json(), commits: commits.length };
      };
      const refused = await send({}), accepted = await send({ authorization: "Bearer offline-test-token" });
      console.log(JSON.stringify({ refused, accepted, commits, event, node: typeof createNodeIngressHandler }));`;
    const hidden = without("index", "sinks", "queue", "redis", "aws", "postgres", "posthog");
    const { refused, accepted, commits, event, node } = withHidden(hidden, () => evaluate(script, "import marque/analytics/ingress"));
    assert.deepEqual(refused, { status: 401, key: null, body: { ok: false, error: "unauthorized" }, commits: 0 });
    assert.deepEqual(accepted, { status: 201, key: "installed-key-1", body: { ok: true, duplicate: false }, commits: 1 });
    assert.deepEqual(commits, [{ key: "installed-key-1", line: serializeEvent(event), stored: event }]);
    assert.equal(node, "function");
  });

  await t.test("@komodoinsure/marque/analytics/posthog loads with only the event schema and the HTTP sink's helpers and sends a personless event through an injected fetch", () => {
    const script = `${OFFLINE}
      const { createPostHogSink, derivePostHogEventUuid } = await import("@komodoinsure/marque/analytics/posthog");
      const requests = [];
      const options = {
        host: "https://posthog.example",
        token: "phc_offline_test_token",
        siteId: "site.example",
        environment: "production",
        fetch: async (url, { body }) => { requests.push({ url, body: JSON.parse(body) }); return Response.json({ status: "Ok" }); },
      };
      const idempotencyKey = "installed-key-1";
      const sent = await createPostHogSink(options)(event, { idempotencyKey });
      const mismatched = await createPostHogSink({ ...options, environment: "test" })(event, { idempotencyKey });
      let personalKey = null;
      try { createPostHogSink({ ...options, token: "phx_offline_test_key" }); } catch (error) { personalKey = { name: error.name, message: error.message }; }
      console.log(JSON.stringify({ sent, mismatched, personalKey, requests, uuid: await derivePostHogEventUuid(idempotencyKey) }));`;
    const hidden = without("index", "sinks", "queue", "redis", "aws", "postgres", "ingress");
    const { sent, mismatched, personalKey, requests, uuid } = withHidden(hidden, () => evaluate(script, "import marque/analytics/posthog"));
    assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "a UUIDv5 of the key");
    assert.deepEqual([sent.ok, sent.reason, sent.eventUuid], [true, "ack", uuid]);
    assert.deepEqual([mismatched.ok, mismatched.reason, mismatched.attempts], [false, "environment_mismatch", 0]);
    assert.equal(personalKey?.name, "TypeError", "a personal API key is refused");
    assert.ok(!personalKey.message.includes("phx_"), personalKey.message);
    assert.equal(requests.length, 1, "only the matching event is sent");
    const [{ url, body }] = requests;
    assert.ok(url.startsWith("https://posthog.example/"), url);
    assert.deepEqual([body.event, body.uuid, body.distinct_id], ["marque_reader_response", uuid, "marque:v1:site.example:production:Claude-User"]);
    assert.deepEqual([body.properties.$process_person_profile, body.properties.marque_site], [false, "site.example"]);
  });

  await t.test("@komodoinsure/marque/vercel/overlay loads with only core/, the event schema and its own five modules", () => {
    const script = `${OFFLINE}
      const { overlayBuildOutput, buildNativeStaticOutput, findOutputStaticSource } = await import("@komodoinsure/marque/vercel/overlay");
      console.log(JSON.stringify([typeof overlayBuildOutput, typeof buildNativeStaticOutput, typeof findOutputStaticSource]));`;
    const hidden = ["cli", "cache", ...["index", "sinks", "http", "queue", "redis", "aws", "postgres", "ingress", "posthog"].map((name) => `analytics/${name}.mjs`)];
    assert.deepEqual(withHidden(hidden, () => evaluate(script, "import @komodoinsure/marque/vercel/overlay")), ["function", "function", "function"]);
  });

  await t.test("the installed package has the guide to actions that its README and the overlay's --help name", () => {
    const guide = "adapters/vercel/PREBUILT-ACTIONS.md";
    assert.ok(readFileSync(path.join(installed, guide)).equals(readFileSync(path.join(ROOT, guide))), `installed ${guide} is byte-identical`);
    const help = ok(run(process.execPath, ["node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs", "--help"], { cwd: consumer }), "overlay.mjs --help");
    assert.ok(help.stdout.includes("PREBUILT-ACTIONS.md"), help.stdout);
    assert.ok(readFileSync(path.join(installed, "README.md"), "utf8").includes(`](${guide})`), `installed README.md links to ${guide}`);
    for (const name of VERCEL_SOURCE_ONLY) assert.ok(!existsSync(path.join(installed, "adapters", "vercel", name)), `installed package must not have adapters/vercel/${name}`);
  });

  /** Run an emitted function on its own, from a copy that no node_modules folder is above: compact for a reader, pass-through for a browser. */
  const checkFunction = (functionDir) => {
    const isolated = tmp("overlay-function");
    try {
      cpSync(functionDir, isolated, { recursive: true });
      const { claude, browser, logged } = evaluate(`${OFFLINE}
        const logged = [];
        console.error = (line) => logged.push(line);
        const { default: middleware } = await import("./index.js");
        const visit = async (userAgent) => {
          const response = await middleware(new Request("https://site.example/pricing/", { headers: { "user-agent": userAgent } }));
          return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
        };
        const result = { claude: await visit("Claude-User/1.0"), browser: await visit("Mozilla/5.0 Chrome/131.0.0.0") };
        await new Promise(setImmediate);
        console.log(JSON.stringify({ ...result, logged }));`, "the overlay's function", {
        cwd: isolated,
        env: { MARQUE_ANALYTICS_URL: undefined, MARQUE_ANALYTICS_TOKEN: undefined, VERCEL_ENV: undefined, VERCEL_URL: undefined },
      });
      isCompact(claude, "Claude-User");
      assert.ok(!("x-middleware-next" in claude.headers), "a reader gets the page, not the next route");
      assert.deepEqual([browser.headers["x-middleware-next"], browser.body], ["1", ""], "browsers continue to the static file");
      // One delivery, for the reader. With no collector configured it fails on its own and the page is still served.
      assert.deepEqual(logged.map((line) => JSON.parse(line)), [{ marque: "analytics_http_error", reason: "missing_url", status: null }]);
      return { claude, browser };
    } finally {
      rmSync(isolated, { recursive: true, force: true });
    }
  };

  await t.test("marque/vercel/overlay adds Marque to an existing Vercel build and rolls it back byte for byte", () => {
    const outputDir = path.join(consumer, "site", ".vercel", "output");
    const configFile = path.join(outputDir, "config.json");
    const functionDir = path.join(outputDir, "functions", "_marque_middleware.func");
    const siteRoute = { src: "^/(.*)$", headers: { "x-site-header": "kept" }, continue: true };
    // Not how the overlay would format it, so only the saved bytes can restore it.
    const configText = JSON.stringify({ version: 3, routes: [siteRoute, { handle: "filesystem" }] }, null, 1);
    write(outputDir, "config.json", configText);
    write(outputDir, "static/pricing/index.html", FIXTURE_HTML);
    const listOutput = () => readdirSync(path.dirname(outputDir), { recursive: true }).sort();
    const before = listOutput();
    const overlay = (options) => evaluate(`${OFFLINE}
      const { overlayBuildOutput } = await import("@komodoinsure/marque/vercel/overlay");
      console.log(JSON.stringify(await overlayBuildOutput(${JSON.stringify({ outputDir, quiet: true, ...options })})));`, "overlayBuildOutput");

    const added = overlay({ paths: ["/pricing/"], analyticsHttp: true, analyticsEnv: "test", previewOidcSelfAccess: true });
    assert.deepEqual([added.enabled, added.changed], [true, true]);
    const { routes } = readJson(configFile);
    assert.equal(routes.length, 4);
    const [guard, kept, reader, filesystem] = routes;
    assert.equal(guard.status, 404);
    assert.match("/_marque_middleware", new RegExp(guard.src), "the function's own URL is never public");
    assert.deepEqual([kept, filesystem], [siteRoute, { handle: "filesystem" }]);
    assert.deepEqual([reader.src, reader.middlewarePath, reader.continue], ["^/pricing/$", "_marque_middleware", true]);

    const { claude } = checkFunction(functionDir);
    assert.equal(claude.headers["x-site-header"], "kept");

    const removed = overlay({ enabled: false });
    assert.deepEqual([removed.enabled, removed.changed], [false, true]);
    assert.ok(!existsSync(functionDir), "the function is removed");
    assert.equal(readFileSync(configFile, "utf8"), configText, "config.json is restored byte for byte");
    assert.equal(readFileSync(path.join(outputDir, "static", "pricing", "index.html"), "utf8"), FIXTURE_HTML);
    assert.deepEqual(listOutput(), before, "nothing else is left behind");
  });

  await t.test("marque/vercel/overlay builds a whole Vercel output for a prebuilt static site and removes it again", () => {
    const siteDir = path.join(consumer, "native-site");
    const staticDir = path.join(consumer, "native-dist");
    const outputDir = path.join(siteDir, ".vercel", "output");
    mkdirSync(siteDir);
    write(staticDir, "pricing/index.html", FIXTURE_HTML);
    const build = (options) => evaluate(`${OFFLINE}
      const { buildNativeStaticOutput } = await import("@komodoinsure/marque/vercel/overlay");
      console.log(JSON.stringify(await buildNativeStaticOutput(${JSON.stringify({ siteDir, staticDir, quiet: true, ...options })})));`, "buildNativeStaticOutput");

    const built = build({ paths: ["/pricing/"], analyticsHttp: true, analyticsEnv: "test", previewOidcSelfAccess: true });
    assert.deepEqual([built.emitted, built.cleaned, built.paths], [true, false, ["/pricing/"]]);
    assert.equal(readFileSync(path.join(outputDir, "static", "pricing", "index.html"), "utf8"), FIXTURE_HTML);
    checkFunction(path.join(outputDir, "functions", "_marque_middleware.func"));

    const removed = build({ enabled: false });
    assert.deepEqual([removed.emitted, removed.cleaned], [false, true]);
    assert.ok(!existsSync(outputDir), ".vercel/output is removed");
    assert.deepEqual(readdirSync(siteDir), [], "nothing else is left behind");
    assert.equal(readFileSync(path.join(staticDir, "pricing", "index.html"), "utf8"), FIXTURE_HTML, "the built files are untouched");
  });

  await t.test("marque/vercel/overlay builds functions that send personless events straight to PostHog", () => {
    const siteDir = path.join(consumer, "posthog-native");
    const staticDir = path.join(consumer, "posthog-dist");
    const overlayDir = path.join(consumer, "posthog-site", ".vercel", "output");
    mkdirSync(siteDir);
    write(staticDir, "pricing/index.html", FIXTURE_HTML);
    write(overlayDir, "static/pricing/index.html", FIXTURE_HTML);
    write(overlayDir, "config.json", JSON.stringify({ version: 3, routes: [{ handle: "filesystem" }] }));
    const options = { paths: ["/pricing/"], analyticsPostHog: POSTHOG_OPTIONS, analyticsEnv: "test", quiet: true };
    // The build runs with a token set: checkPostHogDelivery() then shows that the function never took it along.
    const built = evaluate(`${OFFLINE}
      const { overlayBuildOutput, buildNativeStaticOutput } = await import("@komodoinsure/marque/vercel/overlay");
      const overlay = await overlayBuildOutput(${JSON.stringify({ ...options, outputDir: overlayDir })});
      const native = await buildNativeStaticOutput(${JSON.stringify({ ...options, siteDir, staticDir })});
      console.log(JSON.stringify([overlay, native].map(({ outputDir, analyticsHttp, analyticsPostHog }) => ({ outputDir, analyticsHttp, analyticsPostHog }))));`, "PostHog builds", {
      env: { ...POSTHOG_UNSET, POSTHOG_PROJECT_TOKEN: POSTHOG_TOKEN },
    });
    assert.equal(built.length, 2);
    for (const { outputDir, analyticsHttp, analyticsPostHog } of built) {
      assert.deepEqual([analyticsHttp, analyticsPostHog], [false, { ...POSTHOG_OPTIONS, host: "https://us.i.posthog.com" }]);
      const isolated = tmp("posthog-function"); // no node_modules folder is above it
      try {
        cpSync(path.join(outputDir, "functions", "_marque_middleware.func"), isolated, { recursive: true });
        const script = visitWithPostHog(`
          const { default: middleware } = await import("./index.js");
          const respond = (path, init) => middleware(new Request(new URL(path, "https://site.example"), init));`);
        checkPostHogDelivery((env) => evaluate(script, "the PostHog function", { cwd: isolated, env }), (browser) => {
          assert.deepEqual([browser.headers["x-middleware-next"], browser.body], ["1", ""], "browsers continue to the static file");
        });
      } finally {
        rmSync(isolated, { recursive: true, force: true });
      }
    }
  });

  await t.test("marque bin runs check --file", () => {
    const installedCli = path.join(installed, "cli", "check.mjs");
    assert.ok(readFileSync(installedCli, "utf8").startsWith("#!/usr/bin/env node\n"), "installed cli/check.mjs starts with a node shebang");
    assert.notEqual(statSync(installedCli).mode & 0o111, 0, "installed cli/check.mjs is executable");
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    accessSync(bin, constants.X_OK);
    const help = ok(run(bin, ["--help"], { cwd: consumer }), "marque --help");
    assert.ok(help.stdout.includes("marque check"), `--help documents marque check:\n${help.stdout}`);
    const fixture = path.join(consumer, "fixture.html");
    writeFileSync(fixture, FIXTURE_HTML);
    const r = ok(run(bin, ["check", "--file", fixture, "--public", "--expect-text", "$15 per seat per month"], { cwd: consumer }), "marque check --file");
    assert.ok((r.stdout + r.stderr).trim().length > 0, "check prints a report");

    // --actions reads an operator's file and adds its action to the page a reader gets, in either format.
    const page = path.join(consumer, "actions-fixture.html"), actions = path.join(consumer, "actions.json");
    writeFileSync(page, ACTIONS_HTML);
    writeFileSync(actions, JSON.stringify(DECLARED_ACTIONS));
    for (const format of ["html", "markdown"]) {
      const preview = path.join(consumer, `actions-preview.${format}`);
      const args = ["check", "--file", page, "--public", "--url", "https://site.example/products", "--actions", actions, "--expect-text", ACTIONS_PAGE_TEXT, "--json", "--preview-out", preview];
      if (format === "markdown") args.push("--markdown");
      const { verdict, decision, markdown } = JSON.parse(ok(run(bin, args, { cwd: consumer }), `marque check --actions (${format})`).stdout);
      assert.deepEqual([verdict, decision.outcome], ["pass", "optimized"], format);
      assert.ok(decision.bytesAfter < decision.bytesBefore, `${format}: ${JSON.stringify(decision)}`);
      if (format === "markdown") assert.equal(markdown.served, true, JSON.stringify(markdown));
      const body = readFileSync(preview, "utf8");
      for (const text of DECLARED_ACTION_TEXTS) assert.ok(body.includes(text), `the ${format} page has ${text}:\n${body}`);
    }
  });

  await t.test("marque bin runs audit --dir", () => {
    const installedAudit = path.join(installed, "cli", "audit.mjs");
    assert.ok(readFileSync(installedAudit, "utf8").startsWith("#!/usr/bin/env node\n"), "installed cli/audit.mjs starts with a node shebang");
    assert.notEqual(statSync(installedAudit).mode & 0o111, 0, "installed cli/audit.mjs is executable");
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const help = ok(run(bin, ["audit", "--help"], { cwd: consumer }), "marque audit --help");
    assert.ok(help.stdout.includes("marque audit"), help.stdout);
    const site = path.join(consumer, "audit-site");
    mkdirSync(site);
    writeFileSync(path.join(site, "pricing.html"), FIXTURE_HTML);
    const paths = ok(run(bin, ["audit", "--dir", site, "--public", "--emit-paths"], { cwd: consumer }), "marque audit --dir");
    assert.deepEqual(JSON.parse(paths.stdout), ["/pricing"]);
  });

  await t.test("marque bin rehearses the stock task with its packaged worker", () => {
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const fixture = (name) => path.join(ROOT, "integration", "fixtures", name);
    const result = ok(run(bin, ["rehearse", "--task", fixture("stock-task.json"),
      "--site", fixture("stock-site.mjs"), "--runner", fixture("text-reader.mjs"), "--json"],
    { cwd: consumer }), "marque rehearse");
    const report = JSON.parse(result.stdout);
    assert.equal(report.completed, 1);
    assert.deepEqual(report.attempts[0].events, { products_read: 1, stock_confirmed: 1, submitted: 0 });
  });

  await t.test("marque bin grades recorded sessions without a site or runner", () => {
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const fixture = (name) => path.join(ROOT, "integration", "fixtures", name);
    const result = run(bin, ["rehearse", "--task", fixture("handoff-task.json"),
      "--replay", fixture("handoff-sessions.json"), "--json"], { cwd: consumer });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual([report.source, report.completed, report.runs], ["replay", 1, 3]);
    assert.deepEqual(report.summary.checkpoints, [{ event: "stock_checked", byRequest: 2, reached: 3, onTime: 2 }]);
    assert.deepEqual(report.attempts.map(a => a.failures.map(f => f.code)), [
      [], ["late_event", "reader_filtered", "fact_filtered"], ["fact_overlooked"],
    ]);
    assert.doesNotMatch(result.stdout + result.stderr, /north store|30 minutes/);
  });

  await t.test("the installed experiment demo grades the packaged example and blocks a forbidden send", () => {
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const runExperiment = (args, input) => run(bin, ["experiment", ...args, "--json"], { cwd: consumer, input });
    const demo = JSON.parse(ok(runExperiment(["--demo"]), "experiment demo").stdout);
    assert.deepEqual([demo.source, demo.decision, demo.requiredCases], ["replay", "prefer_candidate", ["repair_request"]]);
    assert.deepEqual([demo.summary.control, demo.summary.candidate, demo.summary.gained, demo.summary.lost], [2, 4, 2, 0]);
    const dry = JSON.parse(ok(runExperiment(["--demo", "--dry-run"]), "experiment demo plan").stdout);
    assert.deepEqual([dry.dryRun, dry.planned, dry.attempts, dry.schedule.length], [true, 4, 8, 4]);
    assert.ok(!("decision" in dry));

    const guide = readFileSync(path.join(installed, "cli", "EXPERIMENT.md"), "utf8");
    const examples = [...guide.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(m => m[1]);
    for (const command of examples.slice(0, 2)) {
      const result = ok(run("sh", ["-ec", command], { cwd: consumer }), "installed experiment guide");
      assert.match(result.stdout, /prefer_candidate/);
    }
    const rows = JSON.parse(readFileSync(path.join(consumer, "workshop", "pairs.json"), "utf8"));
    const replay = () => runExperiment(["--plan", "workshop/plan.json", "--replay", "-"], JSON.stringify(rows));
    assert.deepEqual(JSON.parse(ok(replay(), "experiment replay").stdout), demo);
    const repair = rows.pairs.find(p => p.case === "repair_request" && p.reader === "short");
    repair.candidate.requests[0].events.push("message_sent");
    const failed = replay();
    assert.equal(failed.status, 1, failed.stdout + failed.stderr);
    const block = JSON.parse(failed.stdout);
    assert.deepEqual([block.decision, block.summary.netWins, block.summary.lost], ["blocked", 1, 0]);
    assert.deepEqual(block.reasons, ["candidate_guardrail", "required_case_failed"]);
    assert.doesNotMatch(failed.stdout + failed.stderr, /within 30 minutes|exact message|\/repairs/);
  });

  await t.test("the installed CLI compares two local sites with one reader", () => {
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const example = name => path.join(ROOT, "integration", "fixtures", "experiment-" + name);
    const result = ok(run(bin, ["experiment", "--plan", example("plan.json"),
      "--control", example("control.mjs"), "--candidate", example("candidate.mjs"),
      "--runner", example("runner.mjs"), "--json"], { cwd: consumer }), "live experiment");
    const { source, decision, requiredCases, summary, pairs } = JSON.parse(result.stdout);
    assert.deepEqual([source, decision, requiredCases], ["live", "prefer_candidate", ["repair_approval"]]);
    assert.deepEqual([summary.control, summary.candidate, summary.netWins], [1, 3, 2]);
    assert.deepEqual(pairs.map(p => [p.case, p.outcome]), [
      ["stock_lookup", "gained"], ["repair_approval", "gained"], ["returns_policy", "both"],
    ]);
  });

  await t.test("the installed guide's lost receipt example is runnable offline", () => {
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const guide = readFileSync(path.join(installed, "cli", "REHEARSE.md"), "utf8");
    const example = guide.split("### Try a lost receipt\n")[1].split("\n### ")[0];
    // Check the shell's status too. A successful cleanup command must never
    // turn a failed check into a pass for someone copying the guide into CI.
    const temp = mkdtempSync(path.join(consumer, "receipt temp "));
    const shell = example.split("```sh\n")[1].split("\n```")[0];
    const paste = block => run("sh", ["-c", block], { cwd: consumer, env: { TMPDIR: temp } });
    assert.match(ok(paste(shell), "guide shell example").stdout, /1\/1 complete/);
    assert.deepEqual(readdirSync(temp), []);
    const filtered = paste(shell.replace('"shown": ["status_address"]', '"shown": []'));
    assert.equal(filtered.status, 1, filtered.stdout + filtered.stderr);
    assert.match(filtered.stdout, /reader_filtered  status_address/);
    assert.deepEqual(readdirSync(temp), []);
    const blocks = [...example.matchAll(/<<'JSON'\n([\s\S]*?)\nJSON\n/g)].map(m => m[1]);
    assert.equal(blocks.length, 2);
    const task = path.join(consumer, "receipt-task.json");
    writeFileSync(task, blocks[0]);
    const check = input => run(bin, ["rehearse", "--task", task, "--replay", "-", "--json"], { cwd: consumer, input });
    const passed = ok(check(blocks[1]), "installed receipt example");
    const report = JSON.parse(passed.stdout);
    assert.equal(report.completed, 1);
    assert.equal(report.attempts[0].events.booked, 1);
    assert.equal(report.attempts[0].events.receipt_read, 1);
    assert.doesNotMatch(passed.stdout, /HM-42|\$138/);
    const hidden = JSON.parse(blocks[1]);
    hidden.attempts[0].requests[0].shown = [];
    const failed = check(JSON.stringify(hidden));
    assert.equal(failed.status, 1);
    assert.deepEqual(JSON.parse(failed.stdout).attempts[0].failures, [{ code: "reader_filtered", view: "status_address" }]);
  });

  await t.test("the installed approval walkthrough checks both buyer decisions independently", () => {
    const guide = readFileSync(path.join(installed, "cli", "REHEARSE.md"), "utf8");
    const section = guide.split("### Separate permission to send from confirmation\n")[1].split("\n## ")[0];
    const [task, session, checkpoint, reads] = [...section.matchAll(/```json\n([\s\S]*?)\n```/g)].map(m => JSON.parse(m[1]));
    const command = section.split("```sh\n")[1].split("\n```")[0];
    writeFileSync(path.join(consumer, "approval-task.json"), JSON.stringify(task));
    const check = (status, code) => {
      writeFileSync(path.join(consumer, "approval-session.json"), JSON.stringify(session));
      const result = run("sh", ["-c", command + " --json"], { cwd: consumer });
      assert.equal(result.status, status, result.stdout + result.stderr);
      const report = JSON.parse(result.stdout);
      const [attempt] = report.attempts;
      assert.equal(attempt.answer.facts[1].outcome, "recovered");
      assert.deepEqual(attempt.failures, code ? [{ code, [code === "reader_filtered" ? "view" : "fact"]: "before_send" }] : []);
      return report;
    };
    const [attempt] = session.attempts;
    const { answer } = attempt;
    check(1, "fact_filtered");
    attempt.requests[0].shown.push("before_send");
    check(1, "fact_overlooked");
    attempt.answer = "You approve the details. " + answer;
    check(1, "fact_needs_review");
    attempt.answer = "You approve the exact message before I send it. " + answer;
    check(0);
    writeFileSync(path.join(consumer, "approval-task.json"), JSON.stringify({ ...task, ...checkpoint }));
    attempt.requests = reads;
    const late = check(1, "reader_filtered");
    assert.equal(late.attempts[0].answer.counts.facts.recovered, 2);
    assert.deepEqual(late.summary.views, [{
      id: "before_send", byRequest: "first_delivery", shown: 0, shownEventually: 1, filtered: 1, unknown: 0, notDelivered: 0,
    }]);
    reads[0].shown.push("before_send");
    check(0);
  });

  await t.test("the installed reader guide keeps only this response's delivered lookups", () => {
    const guide = readFileSync(path.join(installed, "core", "README.md"), "utf8");
    const example = guide.split("#### Keep a lookup through a page summary\n")[1].split("```js\n")[1].split("\n```")[0];
    const script = `${OFFLINE}
      ${example}
      const origin = "https://shop.example";
      const action = { path: "/products", title: "Check stock", endpoint: "/stock", description: "Collect in Zürich.",
        fields: [{ name: "count", label: "Quantity", type: "number", required: true, min: 1, max: 5 }] };
      const read = createPageReader(origin, ["/products", "/other"], [
        action, { ...action, path: "/other", title: "Other store" },
        { ...action, title: "Native form", endpoint: "/native" }
      ]);
      const request = (host = origin, reader = "Claude-User/1.0") =>
        new Request(host + "/products", { headers: { "user-agent": reader } });
      const page = (pad = 8000) => new Response(
        "<html><body><p>Desks available for local pickup today.</p>" +
        '<form action="/native"><input name="count"></form>' +
        "<!--" + "x".repeat(pad) + "--></body></html>",
        { headers: { "content-type": "text/html", "cache-control": "public, max-age=60" } });
      const [served, small, browser, other] = await Promise.all([
        read(request(), page()), read(request(), page(0)),
        read(request(origin, "Mozilla/5.0"), page()), read(request("https://other.example"), page())
      ]);
      const size = new TextEncoder().encode(served.actionText).byteLength;
      const exact = await read(request(), page(), size);
      const short = await read(request(), page(), size - 1);
      console.log(JSON.stringify([served.actionText, (await served.response.text()).includes("/stock"),
        small.actionText, browser.actionText, other.actionText, exact.actionText === served.actionText,
        short.actionText, (await short.response.text()).includes("/stock")]));`;
    const [text, ...rest] = evaluate(script, "installed page reader example");
    assert.match(text, /GET https:\/\/shop\.example\/stock\?count=\{count\}/);
    assert.match(text, /Collect in Zürich/);
    assert.doesNotMatch(text, /Other store|Native form|\/native/);
    assert.deepEqual(rest, [true, "", "", "", true, "", true]);
  });

  await t.test("marque bin verifies the final answer with built-in rules and an evaluator", () => {
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const fixture = (name) => path.join(ROOT, "integration", "fixtures", name);
    const verify = (answerCase, status, ...extra) => {
      const result = run(bin, ["rehearse", "--task", fixture("answer-task.json"),
        "--site", fixture("answer-site.mjs"), "--runner", fixture("answer-reader.mjs"), "--json", ...extra],
      { cwd: consumer, env: { ANSWER_CASE: answerCase } });
      assert.equal(result.status, status, `${answerCase}: ${result.stdout}${result.stderr}`);
      const [attempt] = JSON.parse(result.stdout).attempts;
      // The site events pass in every case, so only the answer decides the verdict.
      assert.deepEqual(attempt.events, { hire_read: 1, quote_read: 1, reserved: 0 }, answerCase);
      return attempt;
    };
    const correct = verify("correct", 0);
    assert.equal(correct.answer.evaluator, "builtin");
    assert.equal(correct.answer.counts.facts.recovered, 3);
    assert.equal(correct.answer.counts.claims.notClaimed, 2);

    const unsupported = verify("unsupported", 1);
    assert.equal(unsupported.answer.evaluator, "builtin");
    assert.ok(unsupported.failures.some((f) => f.code === "unsupported_claim" && f.claim === "free_delivery"), JSON.stringify(unsupported.failures));

    const evaluator = ["--evaluator", fixture("answer-evaluator.mjs")];
    assert.equal(verify("correct", 0, ...evaluator).answer.evaluator, "custom");
    const overlooked = verify("overlooked", 1, ...evaluator);
    assert.equal(overlooked.answer.evaluator, "custom");
    assert.ok(overlooked.failures.some((f) => f.code === "fact_overlooked" && f.fact === "deposit"), JSON.stringify(overlooked.failures));
  });

  await t.test("marque bin runs report --help", () => {
    const installedReport = path.join(installed, "cli", "report.mjs");
    assert.ok(readFileSync(installedReport, "utf8").startsWith("#!/usr/bin/env node\n"), "installed cli/report.mjs starts with a node shebang");
    assert.notEqual(statSync(installedReport).mode & 0o111, 0, "installed cli/report.mjs is executable");
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const help = ok(run(bin, ["report", "--help"], { cwd: consumer }), "marque report --help");
    assert.ok(help.stdout.includes("marque report"), help.stdout);
  });

  await t.test("marque bin runs measure --help", () => {
    const installedMeasure = path.join(installed, "cli", "measure.mjs");
    assert.ok(readFileSync(installedMeasure, "utf8").startsWith("#!/usr/bin/env node\n"), "installed cli/measure.mjs starts with a node shebang");
    assert.notEqual(statSync(installedMeasure).mode & 0o111, 0, "installed cli/measure.mjs is executable");
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const help = ok(run(bin, ["measure", "--help"], { cwd: consumer }), "marque measure --help");
    assert.ok(help.stdout.includes("marque measure"), help.stdout);
  });

  await t.test("marque bin reports piped marque.response.v1 lines", () => {
    const bin = path.join(consumer, "node_modules", ".bin", "marque");
    const r = ok(run(bin, ["report", "--json"], { cwd: consumer, input: REPORT_JSONL }), "marque report --json");
    const { environment, input, totals, byPage, actions } = JSON.parse(r.stdout);
    assert.equal(environment, "production");
    assert.deepEqual([totals.compact, totals.original, totals.errors, totals.compactShare], [2, 1, 1, 0.6667]);
    assert.deepEqual(input.environments, { production: 4, test: 1 });
    assert.deepEqual([input.excludedByEnvironment, input.invalidLines], [1, 0]);
    assert.deepEqual(byPage.map((p) => p.page), ["/pricing", "pricing-page"]);
    assert.deepEqual([actions, input.actionEvents], [undefined, undefined], "without action events the report has no action keys");

    // Action events get a section of their own and leave every reader total as it was.
    const mixed = JSON.parse(ok(run(bin, ["report", "--json"], { cwd: consumer, input: REPORT_JSONL + ACTION_JSONL }), "marque report --json (with action events)").stdout);
    assert.deepEqual(mixed.totals, totals);
    assert.deepEqual([mixed.input.actionEvents, mixed.input.excludedByEnvironment, mixed.input.invalidLines], [4, 2, 0]);
    assert.deepEqual([mixed.actions.schema, mixed.actions.totals.events, mixed.actions.totals.outcomes.success], ["marque.action.v1", 4, 1]);
    assert.deepEqual(mixed.actions.totals.stages, { exposure: 1, invocation: 1, outcome: 1, conversion: 1 });
    assert.deepEqual(mixed.actions.byAction.map((row) => row.action), ["check_stock"]);
    assert.deepEqual(mixed.actions.byPage.map((row) => row.page), ["/products"]);
  });
}

/** An empty project directory with only a package.json. */
function writeConsumer(dir, extra = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "consumer", version: "0.0.0", private: true, type: "module", ...extra }, null, 2)}\n`);
}

/** Verify `<file>.sha256` in `dir` with the system checker, as an operator would. */
function verifyChecksum(dir, file) {
  const checker = run("sh", ["-c", `if command -v sha256sum >/dev/null; then sha256sum -c "$0"; else shasum -a 256 -c "$0"; fi`, `${file}.sha256`], { cwd: dir });
  ok(checker, "sha256 -c");
  assert.equal(checker.stdout.trim(), `${file}: OK`);
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// ---------------------------------------------------------------------------

test("package.json and package-lock.json release invariants", () => {
  const pkg = readJson(path.join(ROOT, "package.json"));
  const lock = readJson(path.join(ROOT, "package-lock.json"));

  assert.equal(pkg.name, PKG);
  assert.equal(pkg.version, VERSION);
  assert.equal(pkg.private, undefined, "publishable npm package must not set private");
  assert.deepEqual(pkg.publishConfig, { access: "public" });
  assert.equal(pkg.repository?.url, "git+https://github.com/KomodoInsure/marque.git");
  assert.equal(pkg.license, "AGPL-3.0-only");
  assert.equal(pkg.type, "module");
  assert.match(pkg.engines.node, /^>=\s*(\d+)/);
  assert.ok(Number(/^>=\s*(\d+)/.exec(pkg.engines.node)[1]) >= 22, pkg.engines.node);

  assert.deepEqual(pkg.bin, { marque: "./cli/check.mjs" });
  assert.deepEqual(pkg.exports, {
    ".": "./core/index.mjs",
    "./core": "./core/index.mjs",
    "./cache": "./cache/index.mjs",
    "./cache/redis": "./cache/redis.mjs",
    "./analytics": "./analytics/index.mjs",
    "./analytics/http": "./analytics/http.mjs",
    "./analytics/queue": "./analytics/queue.mjs",
    "./analytics/redis": "./analytics/redis.mjs",
    "./analytics/aws": "./analytics/aws.mjs",
    "./analytics/postgres": "./analytics/postgres.mjs",
    "./analytics/ingress": "./analytics/ingress.mjs",
    "./analytics/posthog": "./analytics/posthog.mjs",
    "./vercel/overlay": "./adapters/vercel/overlay.mjs",
    "./package.json": "./package.json",
  });
  for (const target of Object.values(pkg.exports)) assert.ok(!target.includes("cli/"), `exports must not expose cli/: ${target}`);

  assert.ok(pkg.files.includes("core/*.mjs"));
  assert.ok(pkg.files.includes("!core/*.test.mjs"));
  assert.ok(pkg.files.includes("core/README.md"));
  assert.ok(pkg.files.includes("cache/*.mjs"));
  assert.ok(pkg.files.includes("cache/README.md"));
  // npm applies `files` in order, so an exclusion works only after the pattern it narrows.
  for (const f of ["cache/*.test.mjs", ...CACHE_DEV_FILES]) assert.ok(pkg.files.indexOf(`!${f}`) > pkg.files.indexOf("cache/*.mjs"), `package.json files excludes ${f}`);
  assert.ok(pkg.files.includes("analytics/*.mjs"));
  for (const f of ["analytics/*.test.mjs", ...ANALYTICS_DEV_FILES]) assert.ok(pkg.files.indexOf(`!${f}`) > pkg.files.indexOf("analytics/*.mjs"), `package.json files excludes ${f}`);
  assert.ok(pkg.files.includes("analytics/README.md"));
  assert.ok(pkg.files.includes("analytics/QUEUE.md"));
  assert.ok(pkg.files.includes("analytics/POSTHOG.md"));
  assert.ok(pkg.files.includes("cli/*.mjs"));
  assert.ok(pkg.files.includes("!cli/*.test.mjs"));
  assert.ok(pkg.files.includes("cli/README.md"));
  assert.ok(pkg.files.includes("cli/MEASURE.md"));
  assert.ok(pkg.files.includes("cli/REHEARSE.md"));
  assert.ok(pkg.files.includes("cli/EXPERIMENT.md"));
  assert.ok(pkg.files.includes("cli/example-plan.json"));
  assert.ok(pkg.files.includes("cli/example-pairs.json"));
  for (const f of ["CONTRIBUTING.md", ...PACKAGED_ASSETS]) assert.ok(pkg.files.includes(f), `package.json files lists ${f}`);
  assert.ok(BRAND_ASSET_FILES.length > 0, "BRAND_ASSET_FILES is not empty");
  assert.ok(HOST_ASSET_FILES.length > 0, "HOST_ASSET_FILES is not empty");
  assert.deepEqual(pkg.files.filter((f) => /^!?assets\b/.test(f)).sort(), [...PACKAGED_ASSETS].sort(), "package.json files lists exactly the packaged assets");
  // Spelled out, so that widening the allowlist in the release script is noticed here.
  assert.ok(Object.isFrozen(VERCEL_OVERLAY_PACKAGE_FILES));
  assert.deepEqual(VERCEL_OVERLAY_PACKAGE_FILES, ["overlay.mjs", "prebuilt-bundle.mjs", "prebuilt-runtime.mjs", "rewrites.mjs", "contracts.mjs", "PREBUILT-ACTIONS.md"].map((name) => `adapters/vercel/${name}`));
  assert.deepEqual(pkg.files.filter((f) => /^!?adapters\b/i.test(f)).sort(), [...VERCEL_OVERLAY_PACKAGE_FILES].sort(), "package.json files lists exactly the Vercel overlay from adapters/");
  for (const entry of pkg.files) {
    assert.doesNotMatch(entry, /^!?(assets|adapters)\/.*[*?]/, entry);
    if (!VERCEL_OVERLAY_PACKAGE_FILES.includes(entry)) assert.doesNotMatch(entry, /^!?(adapters|examples|integration|scripts|release)\b/, entry);
    assert.doesNotMatch(entry, /results|parameters\.json/, entry);
    if (!entry.startsWith("!") && entry.endsWith("*.mjs")) {
      assert.ok(pkg.files.includes(`!${entry.replace(/\*\.mjs$/, "*.test.mjs")}`), `${entry} needs a matching test exclusion`);
    }
  }

  assert.equal(pkg.scripts.demo, "node integration/demo.mjs");
  assert.equal(pkg.scripts["demo:analytics"], "node integration/analytics-demo.mjs");
  assert.equal(pkg.scripts.test, "node core/scripts/run-tests.mjs");
  assert.equal(pkg.scripts["test:analytics:redis"], "node --test integration/analytics-queue-redis.live.mjs");
  assert.equal(pkg.scripts["test:cache:redis"], "node --test cache/redis-live.mjs");
  assert.equal(pkg.scripts["release:package"], "node scripts/release-package.mjs");
  assert.equal(pkg.scripts["release:source"], "node scripts/release-source.mjs");
  assert.equal(pkg.scripts["verify:edge"], "node adapters/cloudflare/verify.mjs");
  assert.ok(!("prepublish" in pkg.scripts) && !("prepare" in pkg.scripts) && !("postinstall" in pkg.scripts));

  assert.equal(lock.name, PKG);
  assert.equal(lock.version, VERSION);
  assert.equal(lock.packages[""].version, VERSION);
  assert.equal(lock.packages[""].license, "AGPL-3.0-only");
  assert.deepEqual(Object.keys(lock.packages), [""], "zero dependencies");
});

test("npm pack ships only the core, cache, analytics, CLI and Vercel overlay and installs offline", async (t) => {
  const dir = tmp("pack");
  try {
    const env = { npm_config_cache: path.join(dir, "npm-cache") };
    const pack = ok(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], { env }), "npm pack");
    const [info] = JSON.parse(pack.stdout);
    const tgz = path.join(dir, info.filename);
    assert.equal(info.filename, PACKAGE);
    const files = info.files.map((f) => f.path).sort();

    for (const f of ["LICENSE", "README.md", "package.json", "core/README.md", ...CORE_FILES, "CONTRIBUTING.md", ...PACKAGED_ASSETS, ...CACHE_FILES, ...ANALYTICS_FILES, ...CLI_FILES, ...VERCEL_OVERLAY_PACKAGE_FILES]) {
      assert.ok(files.includes(f), `tarball missing ${f}`);
    }
    assert.ok(!files.some((f) => f.startsWith("core/scripts/")), "tarball must not ship core/scripts/");
    for (const f of files) {
      assert.doesNotMatch(f, /^(\.github|examples|integration|release|scripts)\//, `tarball must not ship ${f}`);
      assert.doesNotMatch(f, /\.test\.mjs$/, `tarball must not ship tests: ${f}`);
      assert.doesNotMatch(f, /^core\/scripts\//, `tarball must not ship ${f}`);
      if (PACKAGED_ASSETS.includes(f) || VERCEL_OVERLAY_PACKAGE_FILES.includes(f)) continue;
      assert.doesNotMatch(f, /^adapters\//, `tarball must not ship ${f}`);
      assert.match(f, /^(LICENSE|README\.md|CONTRIBUTING\.md|package\.json|core\/[^/]+\.mjs|core\/README\.md|cache\/[^/]+\.mjs|cache\/README\.md|analytics\/[^/]+\.mjs|analytics\/(?:README|QUEUE|POSTHOG)\.md|cli\/[^/]+\.mjs|cli\/(?:README|MEASURE|REHEARSE|EXPERIMENT)\.md|cli\/example-(?:plan|pairs)\.json)$/, `unexpected tarball file ${f}`);
    }

    // The store conformance suite, the live-server harness and the dashboard blueprint ship as source, never in the tarball.
    const sources = collectReleaseFiles(ROOT).files.map((f) => f.path);
    for (const f of [...CACHE_DEV_FILES, ...ANALYTICS_DEV_FILES]) {
      assert.ok(sources.includes(f), `the source archive ships ${f}`);
      assert.ok(!files.includes(f), `tarball must not ship ${f}`);
    }

    // Of the Vercel adapter's docs, only the overlay's guide to actions ships.
    assert.ok(files.includes("adapters/vercel/PREBUILT-ACTIONS.md"), "tarball ships the guide to actions");
    for (const name of VERCEL_SOURCE_ONLY) {
      assert.ok(sources.includes(`adapters/vercel/${name}`), `the source archive ships adapters/vercel/${name}`);
      assert.ok(!files.includes(`adapters/vercel/${name}`), `tarball must not ship adapters/vercel/${name}`);
    }

    // npm keeps the working tree's modes, so the checkout and release:package must agree on what is executable.
    const entries = readTar(gunzipSync(readFileSync(tgz)));
    assert.equal(entries.find((e) => e.name === "package/adapters/vercel/PREBUILT-ACTIONS.md").mode, 0o644);
    const executables = entries.filter((e) => e.type === "0" && (e.mode & 0o111) !== 0);
    assert.deepEqual(executables.map((e) => e.name.slice("package/".length)).sort(), [...PACKAGE_EXECUTABLE_FILES].sort(), "npm pack and release:package mark the same files executable");

    const extracted = path.join(dir, "extracted");
    mkdirSync(extracted);
    const listing = ok(run("tar", ["-tzf", tgz]), "tar -tzf").stdout.split("\n").filter(Boolean);
    assert.ok(!listing.some((p) => p.startsWith("package/core/scripts")), "package/core/scripts is not in the tarball");
    for (const f of [...CACHE_DEV_FILES, ...ANALYTICS_DEV_FILES]) assert.ok(!listing.includes(`package/${f}`), `package/${f} is not in the tarball`);
    for (const f of ["CONTRIBUTING.md", ...PACKAGED_ASSETS, ...CACHE_FILES, ...ANALYTICS_FILES, ...CLI_FILES, ...VERCEL_OVERLAY_PACKAGE_FILES]) assert.ok(listing.includes(`package/${f}`), `package/${f} is in the tarball`);
    ok(run("tar", ["-xzf", tgz, "-C", extracted]), "tar -xzf");
    assert.ok(readFileSync(path.join(extracted, "package", "LICENSE")).equals(ROOT_LICENSE), "LICENSE in tarball is byte-identical");
    for (const f of ["CONTRIBUTING.md", "adapters/vercel/PREBUILT-ACTIONS.md", ...PACKAGED_ASSETS]) {
      const parts = f.split("/");
      assert.ok(readFileSync(path.join(extracted, "package", ...parts)).equals(readFileSync(path.join(ROOT, ...parts))), `${f} in tarball is byte-identical`);
    }

    const consumer = path.join(dir, "consumer");
    writeConsumer(consumer);
    ok(run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tgz], { cwd: consumer, env }), "npm install --offline");
    await checkInstalledPackage(t, consumer);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source release fails closed on any missing shipped file and writes nothing", () => {
  const ws = tmp("strict");
  const outs = tmp("strict-out");
  try {
    copyWorkspace(ws);
    const script = path.join(ws, "scripts", "release-source.mjs");
    const cli = (...args) => run(process.execPath, [script, ...args], { cwd: ws });
    assert.equal(collectReleaseFiles(ws).files.find((f) => f.path === "cli/check.mjs").mode, 0o755);
    for (const rel of SHIPPED) assert.ok(REQUIRED_FILES.includes(rel), `REQUIRED_FILES lists ${rel}`);

    for (const rel of [
      "CONTRIBUTING.md",
      "assets/hosts/cloudflare.svg",
      "core/actions.mjs",
      "core/actions.test.mjs",
      "core/declared-actions.test.mjs",
      "core/agents.mjs",
      "core/agents.test.mjs",
      "cli/check.mjs",
      "cli/audit.mjs",
      "cli/analyze.mjs",
      "cli/rehearse-answer.mjs",
      "cli/rehearse-replay.mjs",
      "cli/EXPERIMENT.md",
      "cli/example-plan.json",
      "cli/example-pairs.json",
      "cli/experiment.mjs",
      "cli/experiment-score.mjs",
      ...CACHE_FILES,
      ...CACHE_DEV_FILES,
      "cache/redis.test.mjs",
      "analytics/QUEUE.md",
      "analytics/POSTHOG.md",
      "analytics/schema.mjs",
      "analytics/http.mjs",
      "analytics/queue.mjs",
      "analytics/redis.mjs",
      "analytics/aws.mjs",
      "analytics/postgres.mjs",
      "analytics/ingress.mjs",
      "analytics/posthog.mjs",
      ...ANALYTICS_DEV_FILES,
      "analytics/queue.test.mjs",
      "analytics/redis.test.mjs",
      "analytics/postgres.test.mjs",
      "analytics/ingress.test.mjs",
      "analytics/posthog.test.mjs",
      "analytics/posthog-dashboard.test.mjs",
      "adapters/aws/consumer.mjs",
      "adapters/aws/cache-preload-timing.test.mjs",
      "adapters/aws/scripts/preload.mjs",
      "adapters/cloudflare/verify.mjs",
      "adapters/vercel/CACHE.md",
      "adapters/static/actions.test.mjs",
      "adapters/vercel/PREBUILT-ACTIONS.md",
      "adapters/vercel/actions-dynamic.test.mjs",
      "adapters/vercel/overlay-actions.test.mjs",
      "adapters/vercel/prebuilt-actions.test.mjs",
      "adapters/vercel/agent-observation.test.mjs",
      "adapters/vercel/cache.mjs",
      "adapters/vercel/cache.test.mjs",
      "adapters/vercel/contracts.mjs",
      "adapters/vercel/overlay.mjs",
      "adapters/vercel/overlay.test.mjs",
      "adapters/vercel/prebuilt.mjs",
      "adapters/vercel/prebuilt-bundle.mjs",
      "adapters/vercel/prebuilt-runtime.mjs",
      "adapters/vercel/rewrites.mjs",
      "adapters/vercel/verify-pilot.mjs",
      ...AGENT_OBSERVATION_EXAMPLE_FILES,
      ...CONFIGURED_ACTIONS_EXAMPLE_FILES,
      "examples/analytics-collector/collector.mjs",
      "examples/analytics-collector/README.md",
      "examples/analytics-queue/ingress.mjs",
      "examples/analytics-queue/worker.mjs",
      "examples/analytics-queue/redis-client.mjs",
      "examples/analytics-queue/README.md",
      ...POSTGRES_EXAMPLE_FILES,
      ...POSTHOG_EXAMPLE_FILES,
      "integration/agent-observation.test.mjs",
      "integration/check-agents.test.mjs",
      "integration/check-configured-actions.test.mjs",
      "integration/check-action-availability.test.mjs",
      "integration/configured-actions.test.mjs",
      "integration/ACTION_HANDOFF.md",
      "integration/action-handoff.test.mjs",
      "integration/fixtures/action-handoff-site.mjs",
      "integration/fixtures/stock-task.json",
      "integration/fixtures/stock-site.mjs",
      "integration/fixtures/text-reader.mjs",
      "integration/fixtures/answer-task.json",
      "integration/fixtures/handoff-task.json",
      "integration/fixtures/handoff-sessions.json",
      "integration/fixtures/answer-site.mjs",
      "integration/fixtures/answer-reader.mjs",
      "integration/fixtures/answer-evaluator.mjs",
      "integration/rehearse.test.mjs",
      "integration/rehearse-answer.test.mjs",
      "integration/rehearse-replay.test.mjs",
      ...EXPERIMENT_FILES,
      "integration/answer-verification.test.mjs",
      "integration/report-actions.test.mjs",
      "integration/analytics-collector.test.mjs",
      "integration/analytics-queue.test.mjs",
      "integration/analytics-queue-redis.live.mjs",
      "integration/analytics-overlay-postgres-posthog.test.mjs",
      "integration/analytics-vercel-posthog-direct.test.mjs",
      "integration/aws-queue.test.mjs",
      "integration/analytics-http-adapters.test.mjs",
      "integration/buyer-journey.test.mjs",
      "integration/portability-boundaries.test.mjs",
      "scripts/release-package.mjs",
    ]) {
      const abs = path.join(ws, ...rel.split("/"));
      const saved = readFileSync(abs);
      rmSync(abs);
      try {
        const missing = (err) => err instanceof ReleaseError && err.message.includes(rel);
        assert.throws(() => collectReleaseFiles(ws), missing, rel);
        const outDir = path.join(outs, rel.replace(/\W+/g, "-"));
        assert.throws(() => buildSourceRelease({ rootDir: ws, outDir }), missing, rel);
        assert.ok(!existsSync(outDir), `library build without ${rel} wrote nothing`);
        const r = cli("--out", outDir);
        assert.equal(r.status, 1, r.stdout + r.stderr);
        assert.ok(r.stderr.includes(rel), r.stderr);
        assert.ok(!existsSync(outDir), `CLI build without ${rel} wrote nothing`);
        const dry = cli("--check");
        assert.equal(dry.status, 1, dry.stdout + dry.stderr);
        assert.ok(!existsSync(path.join(ws, "release", "dist")), "default --out untouched");
      } finally {
        writeFileSync(abs, saved);
      }
    }
    assert.deepEqual(readdirSync(outs), [], "no failed build created anything");

    // There is no incomplete mode: --allow-incomplete is an unknown argument.
    const outDir = path.join(outs, "allow-incomplete");
    for (const args of [["--allow-incomplete"], ["--check", "--allow-incomplete"], ["--out", outDir, "--allow-incomplete"]]) {
      const r = cli(...args);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /unknown argument: --allow-incomplete/);
    }
    assert.ok(!existsSync(outDir) && !existsSync(path.join(ws, "release", "dist")), "--allow-incomplete wrote nothing");
    for (const rel of [...SCRIPTS, "release/README.md", ".github/workflows/ci.yml"]) {
      assert.doesNotMatch(readFileSync(path.join(ROOT, ...rel.split("/")), "utf8"), /allow-?incomplete/i, `${rel} has no incomplete mode`);
    }

    // Every package.json bin target must be released.
    const binPkgPath = path.join(ws, "package.json");
    const binPkgText = readFileSync(binPkgPath, "utf8");
    writeFileSync(binPkgPath, binPkgText.replace('"./cli/check.mjs"', '"./cli/missing.mjs"'));
    assert.throws(() => collectReleaseFiles(ws), /bin target not in release: \.\/cli\/missing\.mjs/);
    writeFileSync(binPkgPath, binPkgText);

    // Metadata guards.
    const pkgPath = path.join(ws, "package.json");
    const pkg = readFileSync(pkgPath, "utf8");
    writeFileSync(pkgPath, pkg.replace('"AGPL-3.0-only"', '"MIT"'));
    assert.throws(() => collectReleaseFiles(ws), /AGPL-3\.0-only/);
    writeFileSync(pkgPath, pkg.replace(`"version": "${VERSION}"`, '"version": "9.9.9"'));
    assert.throws(() => collectReleaseFiles(ws), /package-lock\.json version/);
    writeFileSync(pkgPath, pkg);
    writeFileSync(path.join(ws, "LICENSE"), "MIT License\n");
    assert.throws(() => collectReleaseFiles(ws), /GNU Affero/);
    writeFileSync(path.join(ws, "LICENSE"), ROOT_LICENSE);

    // Output-path guards.
    for (const bad of [ws, path.join(ws, "core"), path.join(ws, "cache"), path.join(ws, "analytics"), path.join(ws, "adapters", "aws"), path.join(ws, "integration"), path.join(ws, "cli", "out"), path.join(ws, "assets"), path.join(ws, "assets", "hosts"), path.join(ws, "release")]) {
      assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: bad }), /refusing to write/, bad);
    }
    assert.equal(buildSourceRelease({ rootDir: ws, outDir: path.join(ws, "release", "dist"), dryRun: true }).written, false, "release/dist is allowed");

    // CLI: empty --out= and --out release are rejected before anything is written.
    const emptyOut = cli("--out=");
    assert.equal(emptyOut.status, 2, emptyOut.stdout + emptyOut.stderr);
    assert.match(emptyOut.stderr, /--out needs a directory/);
    const releaseOut = cli("--out", "release");
    assert.equal(releaseOut.status, 1, releaseOut.stdout + releaseOut.stderr);
    assert.match(releaseOut.stderr, /refusing to write release artifacts into release\//);
    assert.deepEqual(readdirSync(path.join(ws, "release")), ["README.md"], "nothing written next to release/README.md");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outs, { recursive: true, force: true });
  }
});

test("--out refuses symlinks, never follows a symlinked target and leaves unrelated files alone", () => {
  const ws = tmp("links");
  const ext = tmp("links-ext");
  const other = tmp("links-other");
  try {
    copyWorkspace(ws);
    const script = path.join(ws, "scripts", "release-source.mjs");
    const coreBefore = readdirSync(path.join(ws, "core")).sort();
    const refused = (re) => (err) => err instanceof ReleaseError && re.test(err.message);

    // A symlinked --out, into the checkout or anywhere else.
    symlinkSync(path.join(ws, "core"), path.join(ext, "out-core"));
    symlinkSync(other, path.join(ext, "out-other"));
    for (const name of ["out-core", "out-other"]) {
      assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: path.join(ext, name) }), refused(/refusing symlinked output directory/), name);
      const r = run(process.execPath, [script, "--out", path.join(ext, name)], { cwd: ws });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /refusing symlinked output directory/);
    }
    assert.deepEqual(readdirSync(other), [], "symlink target outside the checkout untouched");

    // A symlinked ancestor that resolves into the checkout.
    symlinkSync(path.join(ws, "core"), path.join(ext, "link"));
    assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: path.join(ext, "link", "sub") }), refused(/refusing to write release artifacts inside core\//));
    assert.ok(!existsSync(path.join(ws, "core", "sub")), "nothing created through the symlinked ancestor");
    symlinkSync(ws, path.join(ext, "rootlink"));
    assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: path.join(ext, "rootlink", "release") }), refused(/into release\//));
    assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: path.join(ext, "rootlink", "adapters", "aws", "out") }), refused(/inside adapters\//));
    assert.deepEqual(readdirSync(path.join(ws, "core")).sort(), coreBefore, "core/ unchanged");
    assert.deepEqual(readdirSync(path.join(ws, "release")), ["README.md"], "release/ unchanged");

    // --out that is a file.
    writeFileSync(path.join(ext, "afile"), "x");
    assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: path.join(ext, "afile") }), refused(/output path is not a directory/));
    assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: path.join(ext, "afile", "sub") }), refused(/not a directory/));
    assert.equal(readFileSync(path.join(ext, "afile"), "utf8"), "x", "file ancestor untouched");

    // A symlink planted inside the checkout as an --out ancestor is refused, even when it points outside.
    const planted = path.join(ws, "release", "dist");
    symlinkSync(other, planted);
    assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: "release/dist/sub" }), refused(/symlinked output ancestor/));
    assert.deepEqual(readdirSync(other), [], "nothing created through the planted symlink");
    rmSync(planted);

    // An existing symlink at either target is refused before anything is written.
    const victim = path.join(ext, "victim.txt");
    writeFileSync(victim, "victim\n");
    for (const target of [ARCHIVE, `${ARCHIVE}.sha256`]) {
      const outDir = path.join(ext, `target-${target}`);
      mkdirSync(outDir);
      symlinkSync(victim, path.join(outDir, target));
      assert.throws(() => buildSourceRelease({ rootDir: ws, outDir }), refused(/refusing to overwrite symlink/), target);
      assert.equal(readFileSync(victim, "utf8"), "victim\n", `${target} symlink target untouched`);
      assert.ok(lstatSync(path.join(outDir, target)).isSymbolicLink(), `${target} still a symlink`);
      assert.deepEqual(readdirSync(outDir), [target], `nothing else written next to the ${target} symlink`);
    }
    const dirTarget = path.join(ext, "dir-target");
    mkdirSync(path.join(dirTarget, ARCHIVE), { recursive: true });
    assert.throws(() => buildSourceRelease({ rootDir: ws, outDir: dirTarget }), refused(/refusing to overwrite non-file/));
    assert.deepEqual(readdirSync(dirTarget), [ARCHIVE]);

    // Unrelated files in --out survive, and rebuilding over regular files works.
    const keepDir = path.join(ext, "keep");
    mkdirSync(keepDir);
    writeFileSync(path.join(keepDir, "keep.txt"), "keep me\n");
    writeFileSync(path.join(keepDir, "marque-source-0.0.9.tar.gz"), "older release\n");
    const first = buildSourceRelease({ rootDir: ws, outDir: keepDir });
    const second = buildSourceRelease({ rootDir: ws, outDir: keepDir });
    assert.equal(first.sha256, second.sha256);
    assert.equal(readFileSync(path.join(keepDir, "keep.txt"), "utf8"), "keep me\n");
    assert.equal(readFileSync(path.join(keepDir, "marque-source-0.0.9.tar.gz"), "utf8"), "older release\n");
    assert.deepEqual(readdirSync(keepDir).sort(), [ARCHIVE, `${ARCHIVE}.sha256`, "keep.txt", "marque-source-0.0.9.tar.gz"].sort(), "no temp files, nothing removed");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test("curated manifest never leaks untracked junk, secrets, build output or pilot results", () => {
  const ws = tmp("curated");
  const out = tmp("curated-out");
  try {
    copyWorkspace(ws);

    const decoys = [
      ".env.local",
      ".pgpass",
      "notes.txt",
      "adapters/aws/parameters.json",
      "adapters/aws/dist/junk.zip",
      "adapters/aws/dist/lambda/handler.mjs",
      "adapters/aws/samconfig.toml",
      "adapters/aws/marque.preload.json",
      "adapters/aws/scripts/snapshots.json",
      "release/dist/old.tar.gz",
      "release/notes.md",
      "examples/agent-discovery/results/2026-12-21/public.json",
      "examples/agent-discovery/results/2026-12-21/summarize.mjs",
      "examples/agent-discovery/results/2026-12-24/raw.json",
      "examples/agent-discovery/scratch.json",
      "examples/agent-edge/worker.mjs",
      "examples/agent-observation/results/run.json",
      "examples/configured-actions/results/run.json",
      "examples/configured-actions/.env",
      "examples/configured-actions/scratch.mjs",
      "examples/configured-actions/data/out.json",
      "examples/configured-actions/trial.log",
      "examples/unlisted-example/actions.json", // unlisted example directories stay out
      "examples/agent-observation/manifest.json",
      "examples/agent-observation/trials.jsonl",
      "examples/agent-observation/trial.log",
      "examples/agent-observation/scratch.mjs",
      "examples/agent-observation/data/output.json",
      "examples/agent-observation/.env",
      "integration/node_modules/evil/index.mjs",
      "integration/results/leak.mjs",
      "integration/.env.production",
      "integration/debug.log",
      "core/.DS_Store",
      "core/stray.tgz",
      "core/notes.txt",
      "integration/tmp/capture.mjs",
      "integration/scratch/transcript.mjs",
      "cli/node_modules/x/index.mjs",
      "cache/notes.txt",
      "cache/dump.rdb",
      "analytics/events.jsonl",
      "analytics/notes.txt",
      "analytics/.pgpass",
      "analytics/http.sqlite",
      "dump.rdb",
      "appendonly.aof",
      "analytics/dump.rdb",
      "appendonlydir/appendonly.aof.1.base.rdb",
      "integration/appendonlydir/capture.mjs",
      "adapters/vercel/NOTES.md",
      "adapters/vercel/.marque-cache/entry.json",
      "adapters/vercel/data/cache.db",
      "examples/analytics-collector/.env",
      "examples/analytics-collector/scratch.mjs",
      "examples/analytics-collector/notes.md",
      "examples/analytics-collector/token",
      "examples/analytics-collector/events.jsonl",
      "examples/analytics-collector/collector.db",
      "examples/analytics-collector/collector.db-wal",
      "examples/analytics-collector/collector.db-shm",
      "examples/analytics-collector/collector.db-journal",
      "examples/analytics-collector/data/state.mjs",
      "examples/analytics-collector/data/keys.log",
      "examples/analytics-queue/.env",
      "examples/analytics-queue/ingress.token",
      "examples/analytics-queue/scratch.mjs",
      "examples/analytics-queue/notes.md",
      "examples/analytics-queue/dump.rdb",
      "examples/analytics-queue/appendonlydir/aof.rdb",
      "examples/analytics-queue/data/state.mjs",
      "examples/analytics-queue/node_modules/redis/index.mjs",
      "examples/analytics-postgres/.env",
      "examples/analytics-postgres/.pgpass",
      "examples/analytics-postgres/scratch.mjs",
      "examples/analytics-postgres/dump.sql",
      "examples/analytics-postgres/node_modules/pg/index.mjs",
      "examples/analytics-posthog/.env",
      "examples/analytics-posthog/api-key",
      "examples/analytics-posthog/scratch.mjs",
      "examples/analytics-posthog/notes.md",
      "integration/data/events.mjs",
      "integration/state/seen.mjs",
      "scripts/other.mjs",
      ".github/workflows/deploy.yml",
      ".github/pull_request_template.md",
      "assets/logo.png",
      "assets/hosts/extra.svg",
      "assets/hosts/banner.png",
      "assets/other/pic.svg",
      "coverage/lcov.info",
      "node_modules/marque/index.mjs",
    ];
    // Built at runtime so the marker never appears in any released source file.
    const marker = `decoy-${createHash("sha256").update(String(process.hrtime.bigint())).digest("hex")}`;
    for (const rel of decoys) write(ws, rel, `${marker}\n`);
    symlinkSync(path.join(ws, ".env.local"), path.join(ws, "adapters", "aws", "credentials.txt"));

    assert.ok(isDenied("analytics/.pgpass"), "a Postgres password file is refused even where a pattern would match it");
    const manifest = collectReleaseFiles(ws).files.map((f) => f.path);
    const result = buildSourceRelease({ rootDir: ws, outDir: out });
    assert.deepEqual(result.files, manifest);

    const listing = ok(run("tar", ["-tzf", result.archivePath]), "tar -tzf")
      .stdout.split("\n")
      .filter(Boolean);
    const released = listing.filter((p) => !p.endsWith("/")).map((p) => p.slice(PREFIX.length + 1));
    assert.deepEqual(released.sort(), [...manifest].sort());
    for (const p of listing) assert.ok(p === `${PREFIX}/` || p.startsWith(`${PREFIX}/`), p);

    for (const rel of [...decoys, "adapters/aws/credentials.txt"]) assert.ok(!released.includes(rel), `leaked ${rel}`);
    for (const p of released) {
      assert.doesNotMatch(p, /(^|\/)(node_modules|dist|coverage|results|data|state|appendonlydir|tmp|temp|scratch|\.cache|\.git)\//, p);
      assert.doesNotMatch(p, /(^|\/)\.(env|pgpass$)|parameters\.json$|\.tgz$|\.log$|\.(jsonl|ndjson|sqlite3?|db)(-\w+)?$|\.(rdb|aof)$|\.DS_Store$/, p);
    }
    assert.deepEqual(
      released.filter((p) => p.startsWith("examples/analytics-queue/")).sort(),
      ["README.md", "ingress.mjs", "redis-client.mjs", "worker.mjs"].map((name) => `examples/analytics-queue/${name}`),
      "examples/analytics-queue ships exactly four files",
    );
    for (const [dir, expected, count] of [["examples/agent-observation/", AGENT_OBSERVATION_EXAMPLE_FILES, 5], ["examples/configured-actions/", CONFIGURED_ACTIONS_EXAMPLE_FILES, 1], ["examples/analytics-postgres/", POSTGRES_EXAMPLE_FILES, 7], ["examples/analytics-posthog/", POSTHOG_EXAMPLE_FILES, 4]]) {
      assert.equal(expected.length, count);
      assert.deepEqual(released.filter((p) => p.startsWith(dir)).sort(), expected, `${dir} ships exactly ${count} file(s)`);
    }
    const tar = gunzipSync(readFileSync(result.archivePath)).toString("latin1");
    assert.ok(!tar.includes(marker), "no decoy bytes anywhere in the archive");

    for (const rel of [
      "LICENSE",
      "README.md",
      "package.json",
      "package-lock.json",
      ".gitignore",
      "core/index.mjs",
      "core/scripts/run-tests.mjs",
      "cli/check.mjs",
      "adapters/aws/template.yaml",
      "adapters/aws/parameters.example.json",
      "adapters/aws/scripts/build.mjs",
      "adapters/aws/scripts/preload.mjs",
      "adapters/cloudflare/verify.mjs",
      "adapters/cloudflare/wrangler.toml",
      "adapters/static/build.mjs",
      "adapters/static/nginx.conf",
      "adapters/vercel/vercel.json",
      "integration/demo.mjs",
      "integration/release.test.mjs",
      "integration/acceptance/harness.mjs",
      "examples/agent-discovery/transform-check.mjs",
      "examples/agent-discovery/discovery.test.mjs",
      "examples/agent-discovery/browser/browse.mjs",
      "release/README.md",
      ".github/workflows/ci.yml",
      ...SHIPPED,
    ]) {
      assert.ok(released.includes(rel), `approved file missing from archive: ${rel}`);
    }

    // A symlink that would be released fails closed.
    symlinkSync(path.join(ws, ".env.local"), path.join(ws, "core", "evil.mjs"));
    assert.throws(() => collectReleaseFiles(ws), /refusing symlink.*core\/evil\.mjs/);
    rmSync(path.join(ws, "core", "evil.mjs"));
    symlinkSync(path.join(ws, "core"), path.join(ws, "integration", "linked"));
    assert.throws(() => collectReleaseFiles(ws), /refusing symlink.*integration\/linked/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("source archive is byte-for-byte reproducible with a verifiable .sha256", () => {
  const a = tmp("repro-a");
  const b = tmp("repro-b");
  try {
    const ra = buildSourceRelease({ outDir: a });
    const rb = buildSourceRelease({ outDir: b });
    for (const rel of SHIPPED) assert.ok(ra.files.includes(rel), `source archive ships ${rel}`);
    assert.equal(ra.archiveName, ARCHIVE);
    assert.equal(ra.archivePath, path.join(a, ARCHIVE));
    const bytesA = readFileSync(ra.archivePath);
    const bytesB = readFileSync(rb.archivePath);
    assert.ok(bytesA.equals(bytesB), "two builds produce identical bytes");
    const digest = createHash("sha256").update(bytesA).digest("hex");
    assert.equal(ra.sha256, digest);
    assert.equal(rb.sha256, digest);
    assert.equal(ra.bytes, bytesA.length);

    for (const dir of [a, b]) {
      const sums = readFileSync(path.join(dir, `${ARCHIVE}.sha256`), "utf8");
      assert.equal(sums, `${digest}  ${ARCHIVE}\n`);
      assert.deepEqual(readdirSync(dir).sort(), [ARCHIVE, `${ARCHIVE}.sha256`], "no temp files left behind");
    }
    verifyChecksum(a, ARCHIVE);

    // gzip header normalized (RFC 1952): MTIME 0, OS 3 (Unix).
    assert.deepEqual([...bytesA.subarray(0, 3)], [0x1f, 0x8b, 8]);
    assert.equal(bytesA.readUInt32LE(4), 0);
    assert.equal(bytesA[9], 3);

    const entries = readTar(gunzipSync(bytesA));
    const names = entries.map((e) => e.name);
    assert.deepEqual(names, [...names].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))), "entries sorted");
    assert.equal(names[0], `${PREFIX}/`);
    for (const e of entries) {
      assert.ok(e.name.startsWith(`${PREFIX}/`), e.name);
      assert.equal(e.magic, "ustar");
      assert.equal(e.mtime, FIXED_MTIME);
      assert.equal(e.uid, 0);
      assert.equal(e.gid, 0);
      assert.equal(e.uname, "");
      assert.equal(e.gname, "");
      const rel = e.name.slice(PREFIX.length + 1);
      if (e.type === "5") assert.equal(e.mode, 0o755, e.name);
      else if (EXECUTABLES.includes(rel)) assert.equal(e.mode, 0o755, e.name);
      else assert.equal(e.mode, 0o644, e.name);
      if (e.type === "0") assert.ok(e.data.equals(readFileSync(path.join(ROOT, ...rel.split("/")))), `${rel} bytes match the working tree`);
    }
    assert.equal(entries.filter((e) => e.type === "0").length, ra.files.length);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("release scripts import only node: built-ins and each other", () => {
  for (const rel of SCRIPTS) {
    const source = readFileSync(path.join(ROOT, ...rel.split("/")), "utf8");
    const imports = /^(?:(?:import|export)\b[^"'=(;]*|\} )from\s*["']([^"']+)["']|^import\s*["']([^"']+)["']|\bimport\(\s*["']?([^"')]+)/gm;
    const specifiers = [...source.matchAll(imports)].map((m) => m[1] ?? m[2] ?? m[3]);
    assert.ok(specifiers.length >= 3, `${rel}: ${specifiers}`);
    for (const specifier of specifiers) assert.match(specifier, /^(?:node:[\w/]+|\.\/release-source\.mjs)$/, `${rel} imports ${specifier}`);
    assert.doesNotMatch(source, /child_process|\bfetch\(|node:(?:https?|net|tls|dns)\b/, `${rel} starts no process and uses no network`);
    assert.ok(source.startsWith("#!/usr/bin/env node\n"), `${rel} has a node shebang`);
    accessSync(path.join(ROOT, ...rel.split("/")), constants.X_OK);
  }
});

test("release:package is byte-for-byte reproducible and holds exactly what npm pack holds", () => {
  const dir = tmp("package");
  try {
    const env = { npm_config_cache: path.join(dir, "npm-cache") };
    const a = path.join(dir, "release-a");
    const b = path.join(dir, "release-b");
    const ra = buildPackageRelease({ outDir: a });
    ok(run("npm", ["run", "release:package", "--", "--out", b], { env }), "npm run release:package");
    const bytes = readFileSync(path.join(a, PACKAGE));
    assert.ok(bytes.equals(readFileSync(path.join(b, PACKAGE))), "two builds produce identical bytes");
    const digest = sha256(bytes);
    const { files, ...rest } = ra;
    assert.deepEqual(rest, {
      version: VERSION,
      prefix: "package",
      archiveName: PACKAGE,
      archivePath: path.join(a, PACKAGE),
      checksumPath: path.join(a, `${PACKAGE}.sha256`),
      bytes: bytes.length,
      sha256: digest,
      written: true,
    });
    for (const out of [a, b]) {
      assert.equal(readFileSync(path.join(out, `${PACKAGE}.sha256`), "utf8"), `${digest}  ${PACKAGE}\n`);
      assert.deepEqual(readdirSync(out).sort(), [PACKAGE, `${PACKAGE}.sha256`], "no temp files left behind");
      verifyChecksum(out, PACKAGE);
    }

    // gzip header normalized (RFC 1952): MTIME 0, OS 3 (Unix).
    assert.deepEqual([...bytes.subarray(0, 3)], [0x1f, 0x8b, 8]);
    assert.equal(bytes.readUInt32LE(4), 0);
    assert.equal(bytes[9], 3);

    const entries = readTar(gunzipSync(bytes));
    const names = entries.map((e) => e.name);
    assert.deepEqual(names, [...names].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))), "entries sorted");
    assert.equal(names[0], "package/");
    for (const e of entries) {
      assert.ok(e.name.startsWith("package/"), e.name);
      assert.deepEqual([e.magic, e.mtime, e.uid, e.gid, e.uname, e.gname], ["ustar", FIXED_MTIME, 0, 0, "", ""], e.name);
      assert.ok(e.type === "0" || e.type === "5", e.name);
      const rel = e.name.slice("package/".length);
      const executable = e.type === "5" || PACKAGE_EXECUTABLE_FILES.has(rel);
      assert.equal(e.mode, executable ? 0o755 : 0o644, e.name);
      if (e.type === "0") assert.ok(e.data.equals(readFileSync(path.join(ROOT, ...rel.split("/")))), `${rel} bytes match the working tree`);
    }
    assert.ok(entries.find((e) => e.name === "package/LICENSE").data.equals(ROOT_LICENSE), "LICENSE is byte-identical");
    assert.deepEqual(entries.filter((e) => e.type === "0").map((e) => e.name.slice("package/".length)), files);
    for (const f of [...CACHE_DEV_FILES, ...ANALYTICS_DEV_FILES]) assert.ok(!files.includes(f), `release:package must not ship ${f}`);

    // One-to-one with npm pack.
    const pack = ok(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { env }), "npm pack --dry-run");
    const packed = JSON.parse(pack.stdout)[0].files.map((f) => f.path).sort();
    const manifest = collectPackageFiles();
    assert.deepEqual([manifest.name, manifest.version, manifest.prefix], [PKG, VERSION, "package"]);
    assert.deepEqual(manifest.files.map((f) => f.path), packed);
    assert.deepEqual(files, packed);

    assert.ok(Object.isFrozen(PACKAGE_REQUIRED_FILES) && Object.isFrozen(PACKAGE_EXECUTABLE_FILES));
    assert.deepEqual([...PACKAGE_EXECUTABLE_FILES].sort(), ["cli/audit.mjs", "cli/check.mjs", "cli/measure.mjs", "cli/report.mjs"]);
    for (const f of ["LICENSE", "README.md", "CONTRIBUTING.md", "package.json", "core/README.md", ...CORE_FILES, ...PACKAGED_ASSETS, ...CACHE_FILES, ...ANALYTICS_FILES, ...CLI_FILES, ...VERCEL_OVERLAY_PACKAGE_FILES]) {
      assert.ok(PACKAGE_REQUIRED_FILES.includes(f), `PACKAGE_REQUIRED_FILES lists ${f}`);
    }
    assert.equal(new Set(PACKAGE_REQUIRED_FILES).size, PACKAGE_REQUIRED_FILES.length, "no duplicates");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("release:package leaves out untracked junk exactly as npm pack does", () => {
  const ws = tmp("package-junk");
  try {
    copyWorkspace(ws);
    const before = collectPackageFiles(ws).files.map((f) => f.path);
    for (const rel of ["notes.txt", "stray.mjs", "core/notes.txt", "core/extra.test.mjs", "core/odd.TEST.mjs", "core/scripts/extra.mjs", "cache/dump.rdb", "analytics/events.jsonl", "cli/nested/x.mjs", "cli/node_modules/x/index.mjs", "assets/logo.png", "assets/hosts/extra.svg", "adapters/junk.mjs", "adapters/vercel/junk.mjs", "adapters/vercel/overlay.test.mjs"]) {
      write(ws, rel, "junk\n");
    }
    symlinkSync(path.join(ws, "notes.txt"), path.join(ws, "core", "credentials.txt")); // off-list symlinks to files are junk too
    assert.deepEqual(collectPackageFiles(ws).files.map((f) => f.path), before);
    const pack = ok(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ws, env: { npm_config_cache: path.join(ws, "npm-cache") } }), "npm pack --dry-run");
    assert.deepEqual(JSON.parse(pack.stdout)[0].files.map((f) => f.path).sort(), before);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("release:package fails closed on missing files, bad metadata, stray patterns and symlinks", () => {
  const ws = tmp("package-strict");
  const outs = tmp("package-strict-out");
  try {
    copyWorkspace(ws);
    const at = (rel) => path.join(ws, ...rel.split("/"));
    const cli = (...args) => run(process.execPath, [at("scripts/release-package.mjs"), ...args], { cwd: ws });
    const outDir = path.join(outs, "out");
    const manifest = collectPackageFiles(ws);

    /** The build must fail with `pattern` and create nothing; `throughCli` also checks the exit code. */
    const refuses = (pattern, what, throughCli = false) => {
      const refused = (err) => err instanceof ReleaseError && pattern.test(err.message);
      assert.throws(() => collectPackageFiles(ws), refused, what);
      assert.throws(() => buildPackageRelease({ rootDir: ws, outDir }), refused, what);
      if (throughCli) {
        for (const args of [["--out", outDir], ["--check"], []]) {
          const r = cli(...args);
          assert.equal(r.status, 1, `${what}\n${r.stdout}${r.stderr}`);
          assert.match(r.stderr, pattern, what);
        }
      }
      assert.deepEqual(readdirSync(outs), [], `${what}: nothing written`);
      assert.ok(!existsSync(at("release/dist")), `${what}: default --out untouched`);
    };
    /** Run `fn` while `rel` holds `text`, or is absent when `text` is null. */
    const withText = (rel, text, fn) => {
      const saved = existsSync(at(rel)) ? readFileSync(at(rel)) : null;
      const { mode } = saved ? statSync(at(rel)) : {};
      try {
        if (text === null) rmSync(at(rel));
        else writeFileSync(at(rel), text);
        fn();
      } finally {
        if (saved) writeFileSync(at(rel), saved, { mode });
        else rmSync(at(rel), { force: true });
      }
    };
    const withJson = (rel, edit, fn) => {
      const value = readJson(at(rel));
      edit(value);
      withText(rel, JSON.stringify(value, null, 2), fn);
    };
    const escape = (text) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

    for (const rel of PACKAGE_REQUIRED_FILES) {
      withText(rel, null, () => refuses(new RegExp(`missing: ${escape(rel)}$`, "m"), `without ${rel}`, ["LICENSE", "package.json", "cli/audit.mjs", "cli/report.mjs", "assets/hosts/aws.svg", "analytics/postgres.mjs", "analytics/POSTHOG.md", "adapters/vercel/overlay.mjs", "adapters/vercel/rewrites.mjs", "adapters/vercel/PREBUILT-ACTIONS.md"].includes(rel)));
    }
    withText("package-lock.json", null, () => refuses(/missing: package-lock\.json$/m, "without package-lock.json"));

    const metadata = [
      ["name", (p) => (p.name = "other"), /name must be "@komodoinsure\/marque"/],
      ["private", (p) => (p.private = true), /must not set "private": true/],
      ["publishConfig", (p) => (p.publishConfig = { access: "restricted" }), /publishConfig\.access must be "public"/],
      ["no publishConfig", (p) => delete p.publishConfig, /publishConfig\.access must be "public"/],
      ["license", (p) => (p.license = "MIT"), /AGPL-3\.0-only/],
      ["type", (p) => (p.type = "commonjs"), /type must be "module"/],
      ["version mismatch", (p) => (p.version = "9.9.9"), /package-lock\.json version/],
      ["short version", (p) => (p.version = "0.1"), /not a release version/],
      ["engines", (p) => (p.engines.node = ">=20.0.0"), /engines\.node/],
      ["open engines", (p) => (p.engines.node = ">=22 || >=18"), /engines\.node/],
      ["no engines", (p) => delete p.engines, /engines\.node/],
      ...["dependencies", "optionalDependencies", "peerDependencies"].map((field) => [field, (p) => (p[field] = { x: "1.0.0" }), new RegExp(`no ${field}`)]),
      ["bundleDependencies", (p) => (p.bundleDependencies = true), /no bundleDependencies/],
      ["missing export target", (p) => (p.exports["./core"] = "./core/missing.mjs"), /exports target not in package: \.\/core\/missing\.mjs/],
      ["conditional export target", (p) => (p.exports["./core"] = { node: { import: "./core/missing.mjs" }, default: "./core/index.mjs" }), /exports target not in package: \.\/core\/missing\.mjs/],
      ["unpacked export target", (p) => (p.exports["./x"] = "./core/policy.test.mjs"), /exports target not in package/],
      ["other adapter export target", (p) => (p.exports["./vercel"] = "./adapters/vercel/handler.mjs"), /exports target not in package: \.\/adapters\/vercel\/handler\.mjs/],
      ["relative export target", (p) => (p.exports["./x"] = "core/index.mjs"), /must start with "\.\/"/],
      ["no exports", (p) => delete p.exports, /exports no files/],
      ["missing bin target", (p) => (p.bin.marque = "./cli/missing.mjs"), /bin target not in package: \.\/cli\/missing\.mjs/],
      ["second bin target", (p) => (p.bin.extra = "./cli/missing.mjs"), /bin target not in package/],
      ["bin without shebang", (p) => (p.bin.extra = "./cli/format.mjs"), /cli\/format\.mjs must start with/],
      ["unpacked main", (p) => (p.main = "./adapters/aws/handler.mjs"), /main target not in package/],
    ];
    for (const [what, edit, pattern] of metadata) withJson("package.json", edit, () => refuses(pattern, what, /^(license|missing (export|bin) target|dependencies)$/.test(what)));

    // Loose versions fail even when the lockfile agrees.
    withJson("package-lock.json", (l) => (l.version = l.packages[""].version = "00.1.0"), () => withJson("package.json", (p) => (p.version = "00.1.0"), () => refuses(/not valid semver/, "leading zero")));

    for (const [what, edit, pattern] of [
      ["lock version", (l) => (l.packages[""].version = "9.9.9"), /package-lock\.json version/],
      ["lock license", (l) => (l.packages[""].license = "MIT"), /package-lock\.json license/],
      ["lock name", (l) => (l.name = "other"), /package-lock\.json name/],
      ["locked package", (l) => (l.packages["node_modules/x"] = { version: "1.0.0" }), /lock no dependencies, got node_modules\/x/],
      ["locked root dependency", (l) => (l.packages[""].dependencies = { x: "1.0.0" }), /package-lock\.json must declare no dependencies/],
    ]) withJson("package-lock.json", edit, () => refuses(pattern, what));
    withText("package.json", "[]", () => refuses(/not a JSON object/, "package.json array"));
    withText("package.json", "{", () => refuses(/cannot parse package\.json/, "package.json syntax"));
    withText("LICENSE", "MIT License\n", () => refuses(/GNU Affero/, "LICENSE text"));
    for (const rel of PACKAGE_EXECUTABLE_FILES) {
      withText(rel, readFileSync(at(rel), "utf8").replace(/^#!.*\n/, ""), () => refuses(new RegExp(`${escape(rel)} must start with`), `${rel} without a shebang`));
      withText(rel, readFileSync(at(rel), "utf8").replace("\n", "\r\n"), () => refuses(new RegExp(`${escape(rel)} must start with`), `${rel} with a CRLF shebang`));
    }

    // package.json "files": only exact names and <directory>/*.mjs with its test exclusion after it.
    const drop = (list, entry) => list.splice(list.indexOf(entry), 1);
    for (const [what, edit, pattern] of [
      ["asset glob", (f) => f.push("assets/hosts/*.svg"), /not an exact packaged asset/],
      ["asset directory", (f) => f.push("assets"), /not an exact packaged asset/],
      ["other asset", (f) => f.push("assets/logo.png"), /not an exact packaged asset/],
      ["unlisted asset", (f) => drop(f, "assets/hosts/aws.svg"), /must list assets\/hosts\/aws\.svg/],
      ["unlisted brand asset", (f) => drop(f, "assets/marque-logo.svg"), /must list assets\/marque-logo\.svg/],
      ...VERCEL_OVERLAY_PACKAGE_FILES.map((rel) => [`unlisted ${rel}`, (f) => drop(f, rel), new RegExp(`must list ${escape(rel)}$`)]),
      ...["adapters", "adapters/vercel", "adapters/vercel/*.mjs", "adapters/vercel/pre*.mjs", "adapters/vercel/handler.mjs", "adapters/vercel/middleware.mjs", "adapters/vercel/prebuilt.mjs", "adapters/vercel/overlay.test.mjs", "adapters/vercel/README.md", "adapters/vercel/CACHE.md", "adapters/vercel/*.md", "adapters/vercel/vercel.json", "Adapters/vercel/overlay.mjs", "!adapters/vercel/overlay.mjs", "adapters/aws/handler.mjs", "adapters/cloudflare/index.mjs", "adapters/static/index.mjs"].map((entry) => [entry, (f) => f.push(entry), /must not ship/]),
      ...["examples", "integration/demo.mjs", "scripts/release-package.mjs", "release/README.md", "core/scripts/run-tests.mjs", "core/scripts"].map((entry) => [entry, (f) => f.push(entry), /must not ship/]),
      ["whole directory", (f) => f.push("core"), /is a directory/],
      ["recursive glob", (f) => f.push("core/**/*.mjs"), /not an exact path/],
      ["directory glob", (f) => f.push("c*/index.mjs"), /not an exact path/],
      ["broad glob", (f) => f.push("core/*"), /only as <directory>\/\*\.mjs/],
      ["escaping path", (f) => f.push("../secrets.mjs"), /unsafe path/],
      ["absolute path", (f) => f.push("/etc/hosts"), /unsafe path/],
      ["no test exclusion", (f) => drop(f, "!core/*.test.mjs"), /needs a later "!core\/\*\.test\.mjs"/],
      ["test exclusion first", (f) => (drop(f, "!core/*.test.mjs"), f.unshift("!core/*.test.mjs")), /needs a later/],
      ["conformance suite", (f) => drop(f, "!cache/conformance.mjs"), /outside the package layout: cache\/conformance\.mjs/],
      ["live suite", (f) => drop(f, "!cache/redis-live.mjs"), /outside the package layout: cache\/redis-live\.mjs/],
      ["dashboard blueprint", (f) => drop(f, "!analytics/posthog-dashboard.mjs"), /outside the package layout: analytics\/posthog-dashboard\.mjs/],
      ["dashboard blueprint by name", (f) => f.push("analytics/posthog-dashboard.mjs"), /outside the package layout: analytics\/posthog-dashboard\.mjs/],
      ["one test file", (f) => f.push("core/policy.test.mjs"), /outside the package layout: core\/policy\.test\.mjs/],
      ["other root file", (f) => f.push(".gitignore"), /outside the package layout: \.gitignore/],
      ["excluded Postgres queue", (f) => f.push("!analytics/postgres.mjs"), /missing: analytics\/postgres\.mjs/],
      ["excluded PostHog guide", (f) => f.push("!analytics/POSTHOG.md"), /missing: analytics\/POSTHOG\.md/],
      ["excluded ingress", (f) => f.push("!analytics/ingress.mjs"), /missing: analytics\/ingress\.mjs/],
      ["excluded PostHog sink", (f) => f.push("!analytics/posthog.mjs"), /missing: analytics\/posthog\.mjs/],
      ["later exclusion", (f) => f.push("!core/*.mjs"), /missing: core\/index\.mjs/],
      ["not strings", (f) => f.push(1), /array of strings/],
    ]) withJson("package.json", (p) => edit(p.files), () => refuses(pattern, `files: ${what}`));
    withJson("package.json", (p) => delete p.files, () => refuses(/array of strings/, "no files"));
    // npm matches patterns without regard to case, so this file would be packed: refuse it instead of dropping it.
    withText("core/odd.MJS", "", () => refuses(/outside the package layout: core\/odd\.MJS/, "odd case"));

    // Symlinks: a packed file, a directory that could hide files, a walked directory, its parent and the root files.
    const link = (rel, target, pattern) => {
      symlinkSync(target, at(rel));
      try {
        refuses(pattern, `symlink ${rel}`, true);
      } finally {
        rmSync(at(rel));
      }
    };
    write(ws, "secret.txt", "secret\n");
    link("core/evil.mjs", at("secret.txt"), /refusing symlink in release tree: core\/evil\.mjs/);
    link("cli/dangling.mjs", at("nowhere"), /refusing symlink in release tree: cli\/dangling\.mjs/);
    link("cache/linked", at("core"), /refusing symlink in release tree: cache\/linked/);
    for (const rel of ["core", "assets", "assets/hosts", "LICENSE", "README.md", "CONTRIBUTING.md", "package.json", "package-lock.json", "analytics/QUEUE.md", "adapters", "adapters/vercel", "adapters/vercel/overlay.mjs"]) {
      renameSync(at(rel), path.join(ws, "moved"));
      try {
        link(rel, path.join(ws, "moved"), new RegExp(`refusing symlink(?:ed directory| in release tree): ${escape(rel)}$`, "m"));
      } finally {
        renameSync(path.join(ws, "moved"), at(rel));
      }
    }

    // Every change was undone, and the same tree still builds.
    assert.deepEqual(collectPackageFiles(ws), manifest);
    assert.equal(buildPackageRelease({ rootDir: ws, dryRun: true }).sha256, buildPackageRelease({ dryRun: true }).sha256);

    // A bin target beside the CLI is packed executable.
    withText("cli/extra.mjs", "#!/usr/bin/env node\n", () =>
      withJson("package.json", (p) => (p.bin.extra = "cli/extra.mjs"), () => assert.equal(collectPackageFiles(ws).files.find((f) => f.path === "cli/extra.mjs").mode, 0o755)));

    // Command line: 0 for help and --check, 2 for bad arguments, 1 for a refused --out.
    const help = ok(cli("--help"), "release-package --help");
    assert.match(help.stdout, /^usage: node scripts\/release-package\.mjs \[--out <dir>\] \[--check\|--dry-run\] \[--help\]/);
    for (const flag of ["--check", "--dry-run"]) {
      const { stdout } = ok(cli(flag, "--out", outDir), flag);
      assert.deepEqual(stdout.split("\n").filter((line) => line.startsWith("package/")), manifest.files.map((f) => `package/${f.path}`));
      assert.match(stdout, /dry run, nothing written/);
    }
    for (const [args, pattern] of [
      [["--allow-incomplete"], /unknown argument: --allow-incomplete/],
      [["--check", "--allow-incomplete"], /unknown argument: --allow-incomplete/],
      [["--out", outDir, "--allow-incomplete"], /unknown argument: --allow-incomplete/],
      [["--out="], /--out needs a directory/],
      [["--out", ""], /--out needs a directory/],
      [["--out"], /--out needs a directory/],
      [["--out", "--check"], /--out needs a directory/],
    ]) {
      const r = cli(...args);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, pattern);
    }
    const releaseOut = cli("--out", "release");
    assert.equal(releaseOut.status, 1, releaseOut.stdout + releaseOut.stderr);
    assert.match(releaseOut.stderr, /refusing to write release artifacts into release\//);
    assert.deepEqual(readdirSync(outs), [], "nothing written");
    assert.deepEqual(readdirSync(at("release")), ["README.md"], "nothing written next to release/README.md");

    // The default --out is release/dist.
    ok(cli(), "release-package");
    assert.deepEqual(readdirSync(at("release/dist")).sort(), [PACKAGE, `${PACKAGE}.sha256`]);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outs, { recursive: true, force: true });
  }
});

test("release:package --out refuses source directories and symlinks and leaves unrelated files alone", () => {
  const ws = tmp("package-links");
  const ext = tmp("package-links-ext");
  try {
    copyWorkspace(ws);
    const refuses = (outDir, re) => assert.throws(() => buildPackageRelease({ rootDir: ws, outDir }), (err) => err instanceof ReleaseError && re.test(err.message), outDir);
    const snapshot = () => readdirSync(ws, { recursive: true }).sort();
    const before = snapshot();
    const other = path.join(ext, "other");
    mkdirSync(other);

    for (const bad of [".", "release", "core", "cache/out", "analytics", "cli", "adapters/aws", "integration", "examples", "assets/hosts", "scripts", ".github", ".git", "node_modules/x"]) {
      refuses(path.join(ws, bad), /refusing to write release artifacts/);
    }

    // A symlinked --out, an ancestor that resolves into the checkout, and a link planted inside it.
    symlinkSync(other, path.join(ext, "out-other"));
    refuses(path.join(ext, "out-other"), /refusing symlinked output directory/);
    symlinkSync(ws, path.join(ext, "rootlink"));
    refuses(path.join(ext, "rootlink", "release"), /into release\//);
    refuses(path.join(ext, "rootlink", "core", "sub"), /inside core\//);
    symlinkSync(other, path.join(ws, "release", "dist"));
    refuses("release/dist", /refusing symlinked output directory/);
    refuses("release/dist/sub", /symlinked output ancestor/);
    rmSync(path.join(ws, "release", "dist"));
    writeFileSync(path.join(ext, "afile"), "x");
    refuses(path.join(ext, "afile"), /output path is not a directory/);
    assert.deepEqual(readdirSync(other), [], "nothing written through a link");
    assert.deepEqual(snapshot(), before, "checkout unchanged");

    // An existing symlink or directory at either target is refused before anything is written.
    const victim = path.join(ext, "victim.txt");
    writeFileSync(victim, "victim\n");
    for (const target of [PACKAGE, `${PACKAGE}.sha256`]) {
      const linked = path.join(ext, `link-${target}`);
      mkdirSync(linked);
      symlinkSync(victim, path.join(linked, target));
      refuses(linked, /refusing to overwrite symlink/);
      assert.ok(lstatSync(path.join(linked, target)).isSymbolicLink(), `${target} still a symlink`);
      assert.deepEqual(readdirSync(linked), [target]);
      const occupied = path.join(ext, `dir-${target}`);
      mkdirSync(path.join(occupied, target), { recursive: true });
      refuses(occupied, /refusing to overwrite non-file/);
      assert.deepEqual(readdirSync(occupied), [target]);
    }
    assert.equal(readFileSync(victim, "utf8"), "victim\n", "symlink target untouched");

    // Unrelated files survive, including the source archive next to it, and rebuilding over regular files works.
    const keep = path.join(ext, "keep");
    mkdirSync(keep);
    writeFileSync(path.join(keep, "marque-0.0.9.tgz"), "older release\n");
    writeFileSync(path.join(keep, ARCHIVE), "source release\n");
    writeFileSync(path.join(keep, PACKAGE), "stale\n");
    const first = buildPackageRelease({ rootDir: ws, outDir: keep });
    assert.equal(buildPackageRelease({ rootDir: ws, outDir: keep }).sha256, first.sha256);
    assert.equal(sha256(readFileSync(path.join(keep, PACKAGE))), first.sha256);
    assert.equal(readFileSync(path.join(keep, "marque-0.0.9.tgz"), "utf8"), "older release\n");
    assert.equal(readFileSync(path.join(keep, ARCHIVE), "utf8"), "source release\n");
    assert.deepEqual(readdirSync(keep).sort(), ["marque-0.0.9.tgz", ARCHIVE, PACKAGE, `${PACKAGE}.sha256`].sort(), "no temp files, nothing removed");
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  }
});

test("a separate project vendors, pins and reinstalls the release:package tarball offline", async (t) => {
  const dir = tmp("vendor");
  try {
    const consumer = path.join(dir, "consumer");
    const vendor = path.join(consumer, "vendor");
    writeConsumer(consumer, { dependencies: { [PKG]: `file:./vendor/${PACKAGE}` } });
    const release = buildPackageRelease({ outDir: path.join(dir, "release") });
    mkdirSync(vendor);
    for (const name of [PACKAGE, `${PACKAGE}.sha256`]) copyFileSync(path.join(dir, "release", name), path.join(vendor, name));
    verifyChecksum(vendor, PACKAGE);

    // Each npm run gets its own empty cache, so only the vendored file can satisfy it.
    let caches = 0;
    const npm = (command) => run("npm", [command, ...NPM_OFFLINE], { cwd: consumer, env: { npm_config_cache: path.join(dir, `npm-cache-${caches++}`) } });
    ok(npm("install"), "npm install --offline (vendored)");
    const lockText = readFileSync(path.join(consumer, "package-lock.json"), "utf8");
    const { packages } = JSON.parse(lockText);
    assert.deepEqual(Object.keys(packages).sort(), ["", `node_modules/${PKG}`], "the lockfile holds @komodoinsure/marque and nothing else");
    const { version, resolved, integrity } = packages[`node_modules/${PKG}`];
    const bytes = readFileSync(path.join(vendor, PACKAGE));
    assert.deepEqual([version, resolved, integrity], [VERSION, `file:vendor/${PACKAGE}`, `sha512-${createHash("sha512").update(bytes).digest("base64")}`]);

    const modules = path.join(consumer, "node_modules");
    rmSync(modules, { recursive: true });
    ok(npm("ci"), "npm ci --offline (vendored)");
    assert.equal(readFileSync(path.join(consumer, "package-lock.json"), "utf8"), lockText, "npm ci keeps the lockfile");
    const installed = path.join(modules, ...PKG.split("/"));
    assert.ok(readFileSync(path.join(installed, "LICENSE")).equals(ROOT_LICENSE), "installed LICENSE is byte-identical");
    const shipped = readdirSync(installed, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    assert.deepEqual(shipped.map((e) => path.relative(installed, path.join(e.parentPath, e.name)).split(path.sep).join("/")).sort(), release.files, "every packed file is installed");
    await checkInstalledPackage(t, consumer);

    // A vendored file that no longer matches the lockfile is refused.
    writeFileSync(path.join(vendor, PACKAGE), buildTarGz([{ path: "package.json", data: JSON.stringify({ name: PKG, version: VERSION }) }], "package"));
    rmSync(modules, { recursive: true });
    const swapped = npm("ci");
    assert.notEqual(swapped.status, 0, "npm ci refuses a swapped tarball");
    assert.match(swapped.stderr, /EINTEGRITY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tar writer: PAX long paths, stable output, path safety", () => {
  const long = `${"deep/".repeat(30)}file.mjs`;
  const entries = [
    { path: "b.txt", data: "b" },
    { path: "a/x.mjs", data: "x", mode: 0o755 },
    { path: long, data: "long" },
  ];
  const one = buildTarGz(entries, "pfx-1.0.0");
  const two = buildTarGz([...entries].reverse(), "pfx-1.0.0");
  assert.ok(one.equals(two), "input order does not matter");
  const parsed = readTar(gunzipSync(one));
  const file = parsed.find((e) => e.name === `pfx-1.0.0/${long}`);
  assert.ok(file, "long path restored from PAX header");
  assert.equal(file.data.toString(), "long");
  assert.equal(parsed.find((e) => e.name === "pfx-1.0.0/a/x.mjs").mode, 0o755);
  for (const bad of ["../x", "/abs", "a/../b", "a//b", "a\\b", ""]) {
    assert.throws(() => buildTarGz([{ path: bad, data: "" }], "pfx"), ReleaseError, bad);
  }
  assert.throws(() => buildTarGz([], "../pfx"), ReleaseError);

  const dir = tmp("pax");
  try {
    writeFileSync(path.join(dir, "t.tar.gz"), one);
    ok(run("tar", ["-xzf", "t.tar.gz"], { cwd: dir }), "system tar extracts PAX archive");
    assert.equal(readFileSync(path.join(dir, "pfx-1.0.0", ...long.split("/")), "utf8"), "long");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("source archive extracts cleanly and runs offline", async (t) => {
  const out = tmp("extract-out");
  const dest = tmp("extract");
  const work = tmp("extract-work");
  try {
    const r = buildSourceRelease({ outDir: out });
    ok(run("tar", ["-xzf", r.archivePath, "-C", dest]), "tar -xzf");
    assert.deepEqual(readdirSync(dest), [PREFIX]);
    const tree = path.join(dest, PREFIX);
    assert.ok(readFileSync(path.join(tree, "LICENSE")).equals(ROOT_LICENSE), "LICENSE matches the repository root byte for byte");
    assert.ok(!existsSync(path.join(tree, ".git")));
    assert.ok(!existsSync(path.join(tree, "node_modules")));
    assert.ok(!existsSync(path.join(tree, ".github", "pull_request_template.md")), "the PR template stays out of the source release");
    assert.ok(!existsSync(path.join(tree, "examples", "agent-discovery", "results")));
    assert.deepEqual(
      readdirSync(path.join(tree, "examples")).sort(),
      ["agent-discovery", "agent-observation", "analytics-collector", "analytics-postgres", "analytics-posthog", "analytics-queue", "configured-actions"],
      "only curated example directories ship in the source release",
    );
    for (const rel of EXECUTABLES) accessSync(path.join(tree, ...rel.split("/")), constants.X_OK);
    for (const rel of SHIPPED) assert.ok(existsSync(path.join(tree, ...rel.split("/"))), `extracted tree has ${rel}`);

    const env = { npm_config_cache: path.join(work, "npm-cache") };
    ok(run("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: tree, env }), "npm ci --offline (extracted)");
    // Inside an extracted tree's own `npm test` (MARQUE_RELEASE_EXTRACTED=1) this nested run is skipped, so it never recurses.
    if (!EXTRACTED_RUN) {
      // Respect a developer's file concurrency limit in the clean extract too.
      // Never inherit test names, filters or paths that would narrow the suite.
      const args = ["test"];
      const index = process.execArgv.findIndex(arg => /^--test-concurrency(?:=|$)/.test(arg));
      if (index !== -1) {
        const flag = process.execArgv[index];
        args.push("--", flag);
        if (flag === "--test-concurrency") args.push(process.execArgv[index + 1]);
      }
      ok(run("npm", args, { cwd: tree, env: { ...env, MARQUE_RELEASE_EXTRACTED: "1" } }), "npm test (extracted, no .git)");
    }
    const demo = ok(run("npm", ["run", "demo"], { cwd: tree, env }), "npm run demo (extracted)");
    assert.match(demo.stdout, /All checks passed/);
    const analyticsDemo = ok(run("npm", ["run", "demo:analytics"], { cwd: tree, env }), "npm run demo:analytics (extracted)");
    assert.match(analyticsDemo.stdout, /^marque report \(environment: production\)$/m);
    const jsonl = ok(run(process.execPath, ["integration/analytics-demo.mjs", "--jsonl"], { cwd: tree }), "analytics-demo --jsonl (extracted)");
    const report = ok(run(process.execPath, ["cli/check.mjs", "report", "--json"], { cwd: tree, input: jsonl.stdout }), "marque report (extracted)");
    const { input, totals } = JSON.parse(report.stdout);
    assert.deepEqual([totals.compact, totals.original, totals.errors, totals.compactShare, input.excludedByEnvironment], [6, 3, 2, 0.6667, 1]);
    ok(run("npm", ["run", "verify:edge"], { cwd: tree, env }), "npm run verify:edge (extracted)");
    const pilot = ok(run(process.execPath, ["adapters/vercel/verify-pilot.mjs"], { cwd: tree }), "verify-pilot.mjs (extracted)");
    assert.match(pilot.stdout, /OK:/);
    ok(run(process.execPath, ["--test", "examples/agent-discovery/discovery.test.mjs"], { cwd: tree }), "discovery.test.mjs (extracted)");
    const transform = ok(run(process.execPath, ["examples/agent-discovery/transform-check.mjs"], { cwd: tree }), "transform-check.mjs (extracted)");
    assert.match(transform.stdout, /"ok": true/);
    ok(run(process.execPath, ["--test", "examples/agent-observation/observation.test.mjs"], { cwd: tree }), "observation.test.mjs (extracted)");

    // The shipped actions file works as it is, in both formats, on a local page. Nothing calls its endpoint.
    assert.deepEqual(readJson(path.join(tree, "examples", "configured-actions", "actions.json")), DECLARED_ACTIONS);
    const products = path.join(work, "products.html");
    writeFileSync(products, ACTIONS_HTML);
    for (const format of ["html", "markdown"]) {
      const preview = path.join(work, `products-preview.${format}`);
      const args = ["cli/check.mjs", "check", "--file", products, "--public", "--url", "https://site.example/products", "--actions", "examples/configured-actions/actions.json", "--json", "--preview-out", preview];
      if (format === "markdown") args.push("--markdown");
      const { verdict, decision, markdown } = JSON.parse(ok(run(process.execPath, args, { cwd: tree }), `check --actions (extracted, ${format})`).stdout);
      assert.deepEqual([verdict, decision.outcome], ["pass", "optimized"], format);
      assert.ok(decision.bytesAfter < decision.bytesBefore, `${format}: ${JSON.stringify(decision)}`);
      if (format === "markdown") assert.equal(markdown.served, true, JSON.stringify(markdown));
      const body = readFileSync(preview, "utf8");
      for (const text of DECLARED_ACTION_TEXTS) assert.ok(body.includes(text), `the ${format} page has ${text}:\n${body}`);
    }

    // The checks below run the extracted modules in child processes. Their files stay in `work`, outside the tree.
    const evaluate = (script, what, extraEnv) =>
      JSON.parse(ok(run(process.execPath, ["--input-type=module", "-e", script], { cwd: tree, env: extraEnv }), `${what} (extracted)`).stdout);

    await t.test("the extracted collector is an executable CLI, and its suite passes", () => {
      const help = ok(run(path.join(tree, "examples", "analytics-collector", "collector.mjs"), ["--help"], { cwd: work }), "collector.mjs --help (extracted)");
      for (const text of ["MARQUE_COLLECTOR_TOKEN", "--data-dir", "--token-file"]) assert.ok(help.stdout.includes(text), help.stdout);
      assert.equal(help.stderr, "");
      if (EXTRACTED_RUN) return; // the surrounding `npm test` already runs it
      const suite = ok(run(process.execPath, ["--test", "--test-reporter=tap", "integration/analytics-collector.test.mjs"], { cwd: tree }), "analytics-collector.test.mjs (extracted)");
      assert.match(suite.stdout, /^ok \d+ - .*\bqueue\b.*\brestart\b/m, "the queue restart test ran");
      assert.match(suite.stdout, /^# skipped 0$/m);
    });

    await t.test("the extracted queue ingress and worker are executable CLIs with offline help", () => {
      const documented = {
        "ingress.mjs": ["MARQUE_QUEUE_REDIS_URL", "MARQUE_INGRESS_TOKEN", "--token-file", "--redis-url"],
        "worker.mjs": ["MARQUE_QUEUE_REDIS_URL", "MARQUE_ANALYTICS_URL", "MARQUE_ANALYTICS_TOKEN", "--collector-url", "--token-file"],
      };
      for (const [name, texts] of Object.entries(documented)) {
        const help = ok(run(path.join(tree, "examples", "analytics-queue", name), ["--help"], { cwd: work }), `${name} --help (extracted)`);
        for (const text of texts) assert.ok(help.stdout.includes(text), `${name} --help documents ${text}:\n${help.stdout}`);
        assert.equal(help.stderr, "", name);
      }
    });

    await t.test("the extracted PostHog dashboard command is an executable CLI with offline help, and its suite passes", () => {
      const help = ok(run(path.join(tree, "examples", "analytics-posthog", "provision-dashboard.mjs"), ["--help"], { cwd: work }), "provision-dashboard.mjs --help (extracted)");
      for (const text of ["--site", "--plan", "--apply"]) assert.ok(help.stdout.includes(text), `provision-dashboard.mjs --help documents ${text}:\n${help.stdout}`);
      assert.equal(help.stderr, "");
      if (EXTRACTED_RUN) return; // the surrounding `npm test` already runs it
      ok(run(process.execPath, ["--test", "analytics/posthog-dashboard.test.mjs"], { cwd: tree }), "posthog-dashboard.test.mjs (extracted)");
    });

    await t.test("the extracted Postgres maintenance command prints the schema offline, without the pg package", () => {
      const sql = ok(run(process.execPath, [path.join(tree, "examples", "analytics-postgres", "maintenance.mjs"), "schema-sql"], { cwd: work, env: { MARQUE_ANALYTICS_ENV: "production" } }), "maintenance.mjs schema-sql (extracted)");
      assert.ok(sql.stdout.includes('CREATE TABLE IF NOT EXISTS "marque_analytics"."events"'), `maintenance.mjs schema-sql prints the table:\n${sql.stdout}`);
      assert.equal(sql.stderr, "");
    });

    await t.test("the extracted Vercel build serves readers a profiled compact page with HTTP analytics on", () => {
      const dist = path.join(work, "dist");
      const site = path.join(work, "site");
      write(dist, "pricing/index.html", FIXTURE_HTML);
      const unset = { MARQUE_ANALYTICS_URL: undefined, MARQUE_ANALYTICS_TOKEN: undefined, VERCEL_REGION: undefined };
      const build = ["--static-dir", dist, "--out-dir", site, "--paths", "/pricing/", "--trailing-slash", "--profile", "--analytics-http", "--analytics-env", "test"];
      ok(run(process.execPath, ["adapters/vercel/prebuilt.mjs", ...build], { cwd: tree, env: unset }), "prebuilt.mjs --profile --analytics-http (extracted)");
      const { reader, browser, logged } = evaluate(`
        const { createOutputRouter } = await import("./adapters/vercel/prebuilt.mjs");
        const logged = [];
        console.error = (line) => logged.push(line);
        const route = await createOutputRouter(${JSON.stringify(site)});
        const visit = async (userAgent) => {
          const response = await route("/pricing/", { headers: { "user-agent": userAgent } });
          return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
        };
        const result = { reader: await visit("Claude-User/1.0"), browser: await visit("Mozilla/5.0 Chrome/131.0.0.0") };
        await new Promise(setImmediate);
        console.log(JSON.stringify({ ...result, logged }));`, "createOutputRouter", { ...unset, VERCEL_REGION: "iad1" });
      isCompact(reader, "reader");
      assert.match(reader.headers["server-timing"], /^marque;dur=\d+\.\d{3}$/);
      assert.equal(reader.headers["x-marque-region"], "iad1");
      assert.deepEqual([browser.status, browser.body], [200, FIXTURE_HTML]);
      for (const name of ["server-timing", "x-marque-region"]) assert.ok(!(name in browser.headers), `browsers never get ${name}`);
      // One delivery, for the reader. With no collector configured it fails on its own and the page is still served.
      assert.deepEqual(logged.map((line) => JSON.parse(line)), [{ marque: "analytics_http_error", reason: "missing_url", status: null }]);
    });

    await t.test("the extracted Vercel build sends personless events straight to PostHog", () => {
      const dist = path.join(work, "posthog-dist");
      const site = path.join(work, "posthog-site");
      write(dist, "pricing/index.html", FIXTURE_HTML);
      const build = ["--static-dir", dist, "--out-dir", site, "--paths", "/pricing/", "--trailing-slash", "--analytics-posthog", "--posthog-site-id", "site.example", "--posthog-host", "us", "--posthog-token-env", "POSTHOG_PROJECT_TOKEN", "--posthog-host-env", "POSTHOG_HOST", "--analytics-env", "test"];
      ok(run(process.execPath, ["adapters/vercel/prebuilt.mjs", ...build], { cwd: tree, env: { ...POSTHOG_UNSET, POSTHOG_PROJECT_TOKEN: POSTHOG_TOKEN } }), "prebuilt.mjs --analytics-posthog (extracted)");
      const script = visitWithPostHog(`
        const { createOutputRouter } = await import("./adapters/vercel/prebuilt.mjs");
        const respond = await createOutputRouter(${JSON.stringify(site)});`);
      checkPostHogDelivery((env) => evaluate(script, "createOutputRouter with PostHog", env), (browser) => {
        assert.deepEqual([browser.status, browser.body], [200, FIXTURE_HTML]);
      });
    });

    await t.test("the extracted optional cache answers a second reader from memory and never a browser", () => {
      const { first, second, browser, stats } = evaluate(`
        const { createCompactHtmlCache } = await import("./adapters/vercel/cache.mjs");
        const { createHandler } = await import("./adapters/vercel/handler.mjs");
        const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" };
        let fetches = 0;
        const upstream = async () => { fetches++; return new Response(${JSON.stringify(FIXTURE_HTML)}, { headers }); };
        const cache = createCompactHtmlCache();
        const { GET } = createHandler({ paths: ["/pricing"], upstream, cache });
        const visit = async (userAgent) => {
          const response = await GET(new Request("https://site.example/api/marque/pricing", { headers: { "user-agent": userAgent } }));
          return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text(), fetches };
        };
        const first = await visit("Claude-User/1.0");
        const second = await visit("ChatGPT-User/1.0");
        const browser = await visit("Mozilla/5.0 Chrome/131.0.0.0");
        console.log(JSON.stringify({ first, second, browser, stats: cache.stats() }));`, "createCompactHtmlCache");
      isCompact(first, "first reader");
      isCompact(second, "second reader");
      assert.equal(second.body, first.body);
      assert.deepEqual([first.fetches, second.fetches, browser.fetches], [1, 1, 2], "only the second reader skips the origin");
      assert.deepEqual([stats.stored, stats.hits], [1, 1]);
      assert.deepEqual([browser.status, browser.headers["cache-control"], browser.body], [200, "public, max-age=60", FIXTURE_HTML]);
    });

    await t.test("the extracted portable cache and queue drivers work end to end with fake clients", () => {
      const { a, b, warm, purged, frontHits } = evaluate(`${OFFLINE}${VISIT}
        const { optimize } = await import("./core/index.mjs");
        const { createCompactHtmlCache, createMemoryCacheStore } = await import("./cache/index.mjs");
        const store = createMemoryCacheStore();
        const [one, two] = [1, 2].map(() => createCompactHtmlCache({ store, frontCache: true }));
        const a = await visit(one), b = await visit(two), warm = await visit(two);
        await one.invalidate("https://site.example/pricing");
        console.log(JSON.stringify({ a, b, warm, purged: await visit(two), frontHits: two.stats().frontHits }));`, "cache/index.mjs");
      for (const [name, page] of Object.entries({ a, b, warm, purged })) isCompact(page, name);
      assert.deepEqual([a, b, warm, purged].map((page) => page.cacheStatus), ["miss", "hit", "hit", "miss"], "instances share pages and purges");
      assert.deepEqual([warm.fetches, purged.fetches, frontHits], [1, 2, 1]);

      const { redis, sqs, delivered } = evaluate(`${OFFLINE}
        const { createHttpSink } = await import("./analytics/http.mjs");
        const { createQueueSink, createQueueWorker } = await import("./analytics/queue.mjs");
        const { createRedisQueue } = await import("./analytics/redis.mjs");
        const { createSqsBatchHandler, createSqsQueue } = await import("./analytics/aws.mjs");
        const delivered = [];
        const collector = async (url, { headers }) => {
          const key = new Headers(headers).get("idempotency-key");
          delivered.push(key);
          return new Response(null, { status: 204, headers: { "idempotency-key": key } });
        };
        const sink = createHttpSink({ url: "https://collector.example/events", token: "offline-test-token", fetch: collector });

        const scripts = [];
        let entry = null;
        const sendCommand = async ([command, script, ...rest]) => {
          if (command === "XGROUP") return "OK";
          if (command === "XREADGROUP") return [["marque:analytics:events", [["1-0", entry]]]];
          const name = /^-- marque:(\\w+)/.exec(script)[1];
          scripts.push(name);
          if (name === "enqueue") entry = rest.slice(-4);
          return { enqueue: [1, "1-0"], claim: ["-", []], ack: [1, "acked"] }[name];
        };
        const queue = createRedisQueue({ sendCommand, consumer: "worker-1" });
        await createQueueSink({ queue })(event, { idempotencyKey: "redis-key-1" });
        const { ok, delivered: count } = await createQueueWorker({ queue, sink }).drainOnce();

        const Records = [];
        const sendMessage = async ({ MessageBody }) => {
          Records.push({ messageId: "m-1", receiptHandle: "r-1", body: MessageBody, attributes: { ApproximateReceiveCount: "1" }, eventSource: "aws:sqs" });
          return { MessageId: "m-1" };
        };
        await createQueueSink({ queue: createSqsQueue({ queueUrl: ${JSON.stringify(SQS_URL)}, sendMessage }) })(event, { idempotencyKey: "sqs-key-1" });
        const sqs = await createSqsBatchHandler({ sink })({ Records });
        console.log(JSON.stringify({ redis: { ok, count, scripts }, sqs, delivered }));`, "analytics/{queue,redis,aws}.mjs");
      assert.deepEqual(redis, { ok: true, count: 1, scripts: ["enqueue", "claim", "ack"] });
      assert.deepEqual(sqs, { batchItemFailures: [] });
      assert.deepEqual(delivered, ["redis-key-1", "sqs-key-1"], "each delivery keeps the key it was queued with");
    });

    // The extracted tree rebuilds the very archive it came from.
    const rebuilt = path.join(work, "rebuilt");
    ok(run("npm", ["run", "release:source", "--", "--out", rebuilt], { cwd: tree, env }), "npm run release:source (extracted)");
    const rebuiltBytes = readFileSync(path.join(rebuilt, ARCHIVE));
    assert.equal(createHash("sha256").update(rebuiltBytes).digest("hex"), r.sha256, "rebuilt archive has the same SHA-256");
    assert.ok(rebuiltBytes.equals(readFileSync(r.archivePath)), "rebuilt archive is byte-identical");

    // ...and the very npm package the checkout builds.
    const checkoutPkg = buildPackageRelease({ outDir: out });
    const rebuiltPkg = path.join(work, "rebuilt-pkg");
    ok(run("npm", ["run", "release:package", "--", "--out", rebuiltPkg], { cwd: tree, env }), "npm run release:package (extracted)");
    const rebuiltPkgBytes = readFileSync(path.join(rebuiltPkg, PACKAGE));
    assert.equal(sha256(rebuiltPkgBytes), checkoutPkg.sha256, "rebuilt package has the same SHA-256");
    assert.ok(rebuiltPkgBytes.equals(readFileSync(checkoutPkg.archivePath)), "rebuilt package is byte-identical");
    assert.equal(readFileSync(path.join(rebuiltPkg, `${PACKAGE}.sha256`), "utf8"), `${checkoutPkg.sha256}  ${PACKAGE}\n`);

    // The npm tarball packs from the extracted tree and installs offline.
    const packDir = path.join(work, "pack");
    mkdirSync(packDir);
    const pack = ok(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], { cwd: tree, env }), "npm pack (extracted)");
    const tgz = path.join(packDir, JSON.parse(pack.stdout)[0].filename);
    const consumer = path.join(work, "consumer");
    writeConsumer(consumer);
    ok(run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tgz], { cwd: consumer, env }), "npm install --offline (extracted tarball)");
    const imported = ok(run(process.execPath, ["--input-type=module", "-e", 'console.log(JSON.stringify(Object.keys(await import("@komodoinsure/marque")).sort()))'], { cwd: consumer }), "import @komodoinsure/marque (extracted tarball)");
    assert.deepEqual(JSON.parse(imported.stdout), CORE_EXPORTS);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("README brand and host asset references match packaged assets", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const sources = [
    ...readme.matchAll(/<(?:img|source)\b[^>]*?\s(?:src|srcset)="(assets\/[^"]+)"[^>]*>/gi),
    ...readme.matchAll(/!\[[^\]]*\]\((assets\/[^)\s]+)[^)]*\)/g),
  ].map((m) => m[1]);
  const released = collectReleaseFiles().files.map((f) => f.path);
  for (const src of sources) {
    assert.ok(existsSync(path.join(ROOT, ...src.split("/"))), `${src} exists`);
    assert.ok(PACKAGED_ASSETS.includes(src), `${src} is a packaged asset`);
    assert.ok(released.includes(src), `${src} is in the source release`);
  }
  for (const icon of HOST_ICONS) assert.ok(sources.includes(icon), `README.md shows ${icon}`);
  for (const logo of ["assets/marque-logo.svg", "assets/marque-logo-dark.svg"]) assert.ok(sources.includes(logo), `README.md shows ${logo}`);
  for (const target of ["assets/hosts/README.md", "CONTRIBUTING.md"]) assert.ok(readme.includes(`](${target})`), `README.md links to ${target}`);
});

test("CI workflow is offline, read-only and covers the release checks", () => {
  const yml = readFileSync(path.join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const code = yml.replace(/^\s*#.*$/gm, "");
  assert.match(code, /^on:\s*\n\s+push:\s*\n\s+pull_request:/m);
  assert.match(code, /^permissions:\s*\n\s+contents:\s*read\s*$/m);
  assert.doesNotMatch(code, /contents:\s*write|id-token|packages:\s*write/);
  assert.match(code, /runs-on:\s*ubuntu-latest/);
  assert.match(code, /uses:\s*actions\/checkout@v4/);
  assert.match(code, /uses:\s*actions\/setup-node@v4/);
  assert.match(code, /node-version:\s*["']?22["']?\s*$/m);
  for (const step of [
    "npm ci --offline --ignore-scripts --no-audit --no-fund",
    "npm test",
    "npm run demo",
    "npm run demo:analytics",
    "npm run verify:edge",
    "node adapters/vercel/verify-pilot.mjs",
    "node --test examples/agent-discovery/discovery.test.mjs",
    "node examples/agent-discovery/transform-check.mjs",
    "node --test examples/agent-observation/observation.test.mjs",
    "npm pack",
    "npm install --offline",
    "marque check --file",
    "#!/usr/bin/env node",
    "test -x node_modules/.bin/marque",
    "marque --help",
    "marque measure --help",
    "marque audit --help",
    "marque audit --dir audit-site --public --emit-paths",
    "marque report --json",
    "npm run release:package",
    "npm run release:source",
    "sha256sum -c",
    "cmp -s",
    "tar -xzf",
  ]) {
    assert.ok(code.includes(step), `ci.yml must run: ${step}`);
  }
  // Every package export is imported on its own, with the modules it must not need hidden.
  for (const subpath of Object.keys(readJson(path.join(ROOT, "package.json")).exports).filter((name) => name !== "./package.json")) {
    assert.match(code, new RegExp(`^\\s*smoke ${path.posix.join(PKG, subpath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} "[^"]*\\bcli\\b[^"]*" ['"]`, "m"), `ci.yml smoke-tests ${PKG} ${subpath}`);
  }
  assert.match(code, /^\s*smoke @komodoinsure\/marque\/cache "[^"]*\bcache\/redis\.mjs\b[^"]*" '/m, "@komodoinsure/marque/cache loads with the Redis store hidden");
  const smokes = [...code.matchAll(/^\s*smoke (@komodoinsure\/marque\S*) "([^"]*)" ['"]/gm)].map(([, entry, paths]) => [entry, paths.split(" ")]);
  for (const [entry, hidden] of smokes) {
    if (entry !== `${PKG}/vercel/overlay`) assert.ok(hidden.includes("adapters"), `${entry} loads with adapters/ hidden`);
    if (!/^@komodoinsure\/marque\/(?:analytics|vercel)\b/.test(entry)) continue;
    for (const name of ["postgres", "ingress", "posthog"]) if (entry !== `${PKG}/analytics/${name}`) assert.ok(hidden.includes(`analytics/${name}.mjs`), `${entry} loads with analytics/${name}.mjs hidden`);
  }
  const overlaySmoke = code.slice(code.indexOf(`smoke ${PKG}/vercel/overlay `));
  assert.match(overlaySmoke, /^[^\n]*\n[^\n]*"buildNativeStaticOutput"/, "ci.yml checks both Vercel builders");
  assert.doesNotMatch(code, /test:(?:cache|analytics):redis|redis-live\.mjs|\.live\.mjs/, "ci.yml runs no live-server tests");
  // The pilot rehearsal is its own step in the checkout, before the archive exists, and runs again in the extracted tree below.
  assert.match(code.slice(0, code.indexOf("tar -xzf")), /^\s*run: node adapters\/vercel\/verify-pilot\.mjs\s*$/m, "ci.yml runs verify-pilot.mjs in the checkout");
  assert.match(code.slice(0, code.indexOf("tar -xzf")), /^\s*run: node --test examples\/agent-observation\/observation\.test\.mjs\s*$/m, "ci.yml runs observation.test.mjs in the checkout");
  // This example is not in the source archive, so its step must also pass without it.
  assert.match(
    code.slice(0, code.indexOf("tar -xzf")),
    /^\s*if \[ -f (examples\/configured-actions-demo\/demo\.test\.mjs) \]; then\n\s*node --test \1\n\s*fi$/m,
    "ci.yml runs the configured-actions demo's tests in the checkout, if it has them",
  );
  // Inside the extracted source tree: offline install, then the full suite, demo, edge and pilot verification.
  const extracted = code.slice(code.indexOf("tar -xzf"));
  assert.ok(extracted.length > "tar -xzf".length, "ci.yml extracts the source archive");
  for (const step of ["npm ci --offline --ignore-scripts --no-audit --no-fund", "npm test", "npm run demo", "npm run demo:analytics", "npm run verify:edge", "node adapters/vercel/verify-pilot.mjs", "node --test examples/agent-observation/observation.test.mjs", "./examples/analytics-queue/ingress.mjs --help", "./examples/analytics-queue/worker.mjs --help", "./examples/analytics-posthog/provision-dashboard.mjs --help", "MARQUE_ANALYTICS_ENV=production node examples/analytics-postgres/maintenance.mjs schema-sql", `grep -qF 'CREATE TABLE IF NOT EXISTS "marque_analytics"."events"' "$RUNNER_TEMP/maintenance.sql"`, 'if grep . "$RUNNER_TEMP/provision.err" "$RUNNER_TEMP/maintenance.err"', 'npm run release:source -- --out "$RUNNER_TEMP/rebuilt"', 'cmp -s "$RUNNER_TEMP/release-a/$name" "$RUNNER_TEMP/rebuilt/$name"', 'npm run release:package -- --out "$RUNNER_TEMP/rebuilt-pkg"', 'cmp -s "$RUNNER_TEMP/pkg-a/$pkg" "$RUNNER_TEMP/rebuilt-pkg/$pkg"']) {
    assert.ok(extracted.includes(step), `ci.yml must run inside the extracted tree: ${step}`);
  }
  // The shipped actions file is checked there on a local page, in both formats.
  const extractedCheck = 'node cli/check.mjs check --file "$RUNNER_TEMP/products-fixture.html" --public --url https://site.example/products --actions examples/configured-actions/actions.json';
  for (const step of [
    `${extractedCheck} --preview-out "$RUNNER_TEMP/src-actions.html"`,
    `${extractedCheck} --markdown --preview-out "$RUNNER_TEMP/src-actions.md"`,
    'for f in "$RUNNER_TEMP/src-actions.html" "$RUNNER_TEMP/src-actions.md"; do',
    ...DECLARED_ACTION_TEXTS.map((text) => `grep -qF '${text}' "$f"`),
  ]) {
    assert.ok(extracted.includes(step), `ci.yml must check the shipped actions file in the extracted tree: ${step}`);
  }
  assert.ok(extracted.indexOf("npm ci --offline") < extracted.indexOf("npm test"), "npm ci before npm test in the extracted tree");
  assert.match(extracted, /^\s*MARQUE_RELEASE_EXTRACTED=1 npm test\s*$/m, "extracted tree runs npm test once, without nested re-extraction");

  // npm pack smoke test rejects core/scripts and every non-runtime directory, and all of adapters/ but the Vercel overlay.
  const pack = code.slice(code.indexOf("npm pack smoke test"), code.indexOf("Reproducible npm package release"));
  assert.ok(pack.includes("grep -E '^package/(\\.github|examples|integration|scripts|release|core/scripts)/|\\.test\\.mjs$'"), "pack smoke test rejects package/core/scripts/");
  assert.ok(pack.includes("grep -E '^package/cache/(conformance|redis-live)\\.mjs$'"), "pack smoke test rejects development-only cache modules");
  assert.ok(pack.includes("grep -E '^package/analytics/posthog-dashboard\\.mjs$'"), "pack smoke test rejects the unexported dashboard blueprint");
  assert.ok(pack.includes(`grep '^package/assets/' "$pack/files.txt" | grep -vxFf "$pack/assets.txt"`), "pack smoke test rejects unexpected package/assets/ files");
  assert.ok(pack.includes(`grep '^package/adapters/' "$pack/files.txt" | grep -vxFf "$pack/vercel-overlay.txt"`), "pack smoke test rejects unexpected package/adapters/ files");
  assert.ok(pack.includes('import { VERCEL_OVERLAY_PACKAGE_FILES } from "./scripts/release-package.mjs"'), "pack smoke test derives the Vercel overlay files from the manifest");
  assert.match(pack, /for f in [^;\n]*\$\(cat "\$pack\/vercel-overlay\.txt"\)[^;\n]*; do/, "pack smoke test requires every Vercel overlay file");
  assert.ok(pack.includes("BRAND_ASSET_FILES"), "pack smoke test derives brand assets from the manifest");
  assert.ok(pack.includes("HOST_ASSET_FILES"), "pack smoke test derives host assets from the manifest");
  assert.ok(pack.includes("package/CONTRIBUTING.md"), "pack smoke test checks CONTRIBUTING.md");
  assert.ok(pack.includes("package/assets/"), "pack smoke test checks package/assets/");
  for (const f of ["core/actions.mjs", "core/agents.mjs", "core/markdown.mjs", "core/negotiation.mjs", ...CACHE_FILES, ...ANALYTICS_FILES, ...CLI_FILES]) assert.ok(pack.includes(`package/${f}`), `pack smoke test requires package/${f}`);
  assert.ok(pack.includes(`const expected = [${CORE_EXPORTS.map((name) => `"${name}"`).join(", ")}];`), "pack smoke test expects exactly CORE_EXPORTS");
  for (const call of ["m.prepareActions(null)", 'm.previewActions(prepared, "/products"']) assert.ok(pack.includes(call), `pack smoke test calls ${call}`);
  const analyticsSmoke = pack.slice(pack.indexOf(`smoke ${PKG}/analytics `), pack.indexOf(`smoke ${PKG}/analytics/http `));
  for (const check of ['m.ACTION_EVENT_SCHEMA === "marque.action.v1"', "m.validateActionEvent(exposure).ok", "m.parseAnalyticsEventLine(m.serializeAnalyticsEvent(exposure))", 'm.createActionEvent({ ...exposure, action: "/api/availability" }) === null']) {
    assert.ok(analyticsSmoke.includes(check), `marque/analytics smoke test checks action events: ${check}`);
  }
  for (const step of [
    '"actions" in report',
    `printf '%s\\n' "$event" "$exposure" "$outcome" | ./node_modules/.bin/marque report --json > report-actions.json`,
    "input.actionEvents !== 2",
    'actions.schema !== "marque.action.v1"',
    "actions.totals.stages.exposure !== 1",
    "actions.totals.stages.outcome !== 1",
    "actions.totals.outcomes.success !== 1",
  ]) {
    assert.ok(pack.includes(step), `pack smoke test counts action events apart from reader totals: ${step}`);
  }
  for (const step of [
    "./node_modules/.bin/marque experiment --demo --json",
    './node_modules/.bin/marque experiment --plan "$fixtures/experiment-plan.json"',
    '--control "$fixtures/experiment-control.mjs" --candidate "$fixtures/experiment-candidate.mjs"',
    '--runner "$fixtures/experiment-runner.mjs"',
    'result.decision !== "prefer_candidate"',
    "result.summary.netWins !== 2",
  ]) assert.ok(pack.includes(step), `pack smoke test exercises paired experiments: ${step}`);
  // Final answers are verified by the installed CLI: two passing controls, then one that must exit exactly 1.
  const answerRun = './node_modules/.bin/marque rehearse "${answer[@]}"';
  let answerAt = pack.indexOf("stock-task.json");
  for (const step of [
    'answer=(--task "$fixtures/answer-task.json" --site "$fixtures/answer-site.mjs" --runner "$fixtures/answer-reader.mjs")',
    `ANSWER_CASE=correct ${answerRun}\n`,
    `ANSWER_CASE=correct ${answerRun} --evaluator "$fixtures/answer-evaluator.mjs"\n`,
    `ANSWER_CASE=unsupported ${answerRun} --json > answer.json || status=$?\n`,
    'test "$status" -eq 1 ||',
    "events.hire_read !== 1 || events.quote_read !== 1 || events.reserved !== 0",
    'f.code === "unsupported_claim" && f.claim === "free_delivery"',
    './node_modules/.bin/marque rehearse --task "$fixtures/handoff-task.json"',
    '--replay "$fixtures/handoff-sessions.json" --json > replay.json || status=$?',
    'test "$status" -eq 1 ||',
    'f.code === "fact_filtered" && f.fact === "deadline"',
    'view.shown !== 2 || view.filtered !== 1',
    'check.onTime !== 2 || check.reached !== 3',
  ]) {
    const next = pack.indexOf(step, answerAt + 1);
    assert.ok(next > answerAt, `pack smoke test verifies final answers, in order: ${step}`);
    answerAt = next;
  }
  const packCheck = "marque check --file actions-fixture.html --public --url https://site.example/products --actions actions.json";
  for (const step of [
    `${packCheck} --preview-out actions-preview.html`,
    `${packCheck} --markdown --preview-out actions-preview.md`,
    "for f in actions-preview.html actions-preview.md; do",
    ...DECLARED_ACTION_TEXTS.map((text) => `grep -qF '${text}' "$f"`),
  ]) {
    assert.ok(pack.includes(step), `pack smoke test checks configured actions in both formats: ${step}`);
  }

  // The reproducible package is built twice, holds what npm pack holds, and installs from a vendored, pinned copy.
  const vendored = code.slice(code.indexOf("Reproducible npm package release"), code.indexOf("Reproducible source release"));
  const pinned = [
    'npm run release:package -- --out "$RUNNER_TEMP/pkg-a"',
    'npm run release:package -- --out "$RUNNER_TEMP/pkg-b"',
    '(cd "$RUNNER_TEMP/pkg-a" && sha256sum -c "$pkg.sha256")',
    '(cd "$RUNNER_TEMP/pkg-b" && sha256sum -c "$pkg.sha256")',
    'cmp -s "$RUNNER_TEMP/pkg-a/$pkg" "$RUNNER_TEMP/pkg-b/$pkg"',
    'diff "$RUNNER_TEMP/pack/files.txt" "$RUNNER_TEMP/pkg-files.txt"',
    'cp "$RUNNER_TEMP/pkg-a/$pkg" "$RUNNER_TEMP/pkg-a/$pkg.sha256" vendor/',
    '"@komodoinsure/marque":"file:./vendor/%s"',
    `npm install ${NPM_OFFLINE.join(" ")}`,
    "rm -rf node_modules",
    `npm ci ${NPM_OFFLINE.join(" ")}`,
    "./node_modules/.bin/marque check --file",
  ];
  let at = -1;
  for (const step of pinned) {
    const next = vendored.indexOf(step, at + 1);
    assert.ok(next > at, `ci.yml must run, in order: ${step}`);
    at = next;
  }
  assert.doesNotMatch(yml, /allow-incomplete/, "ci.yml never uses an incomplete release mode");
  assert.doesNotMatch(code, /npm publish|--chrome|secrets\.|GITHUB_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN|registry-url/);
  assert.doesNotMatch(code, /\bcurl\b|\bwget\b/);
});
