// Release engineering contract for Marque 0.1.0: package metadata, the npm
// core + cache + analytics + CLI tarball, the curated reproducible source archive and the CI workflow.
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
  FIXED_MTIME,
  HOST_ASSET_FILES,
  REQUIRED_FILES,
  ReleaseError,
  buildSourceRelease,
  buildTarGz,
  collectReleaseFiles,
} from "../scripts/release-source.mjs";
import { createEvent, serializeEvent } from "../analytics/schema.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VERSION = "0.1.0";
const PREFIX = `marque-source-${VERSION}`;
const ARCHIVE = `${PREFIX}.tar.gz`;
/** Set when this suite runs inside an extracted source archive (no nested re-extraction). */
const EXTRACTED_RUN = process.env.MARQUE_RELEASE_EXTRACTED === "1";
const EXECUTABLES = [
  "cli/check.mjs",
  "cli/report.mjs",
  "adapters/cloudflare/verify.mjs",
  "adapters/static/access-log.mjs",
  "adapters/static/build.mjs",
  "examples/analytics-collector/collector.mjs",
  "examples/analytics-queue/ingress.mjs",
  "examples/analytics-queue/worker.mjs",
  "integration/analytics-demo.mjs",
  "scripts/release-source.mjs",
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
  "analytics/README.md",
  "analytics/QUEUE.md",
];
const CLI_FILES = ["cli/check.mjs", "cli/report.mjs", "cli/analyze.mjs", "cli/format.mjs", "cli/headers.mjs", "cli/transport.mjs", "cli/README.md"];
/** The only files either artifact may ship from assets/. */
const HOST_ASSETS = HOST_ASSET_FILES.map((name) => `assets/hosts/${name}`);
const HOST_ICONS = HOST_ASSETS.filter((f) => f.endsWith(".svg"));
/** Shipped files that must always be in the curated source archive. */
const SHIPPED = [
  "CONTRIBUTING.md",
  ...HOST_ASSETS,
  ...CLI_FILES,
  ...CACHE_FILES,
  ...CACHE_DEV_FILES,
  "cache/cache.test.mjs",
  "cache/redis.test.mjs",
  ...ANALYTICS_FILES,
  "analytics/analytics.test.mjs",
  "analytics/http.test.mjs",
  "analytics/queue.test.mjs",
  "analytics/redis.test.mjs",
  "analytics/aws.test.mjs",
  "adapters/aws/consumer.mjs",
  "adapters/aws/consumer.test.mjs",
  "integration/analytics-demo.mjs",
  "adapters/cloudflare/verify.mjs",
  "adapters/static/access-log.mjs",
  "adapters/static/nginx-analytics.conf",
  "adapters/static/Caddyfile.analytics",
  "adapters/vercel/CACHE.md",
  "adapters/vercel/cache.mjs",
  "adapters/vercel/cache.test.mjs",
  "adapters/vercel/contracts.mjs",
  "adapters/vercel/middleware.mjs",
  "adapters/vercel/prebuilt.mjs",
  "adapters/vercel/prebuilt-runtime.mjs",
  "adapters/vercel/prebuilt.test.mjs",
  "adapters/vercel/verify-pilot.mjs",
  "adapters/vercel/verify-pilot.test.mjs",
  "integration/buyer-journey.test.mjs",
  "integration/check.test.mjs",
  "integration/check-content.test.mjs",
  "integration/check-headers.test.mjs",
  "integration/check-fixtures/pages.mjs",
  "integration/edge-verify.test.mjs",
  "integration/release.test.mjs",
  "integration/analytics-adapters.test.mjs",
  "integration/analytics-http-adapters.test.mjs",
  "integration/analytics-collector.test.mjs",
  "integration/analytics-queue.test.mjs",
  "integration/analytics-queue-redis.live.mjs",
  "integration/aws-queue.test.mjs",
  "integration/portability-boundaries.test.mjs",
  "integration/report.test.mjs",
  "examples/analytics-collector/collector.mjs",
  "examples/analytics-collector/README.md",
  "examples/analytics-queue/ingress.mjs",
  "examples/analytics-queue/worker.mjs",
  "examples/analytics-queue/redis-client.mjs",
  "examples/analytics-queue/README.md",
];
const CORE_EXPORTS = [
  "DEFAULT_MAX_BYTES",
  "READER_PATTERN_FLAGS",
  "READER_PATTERN_SOURCE",
  "UNSAFE_REQUEST_HEADERS",
  "isReader",
  "optimize",
  "optimizeHtml",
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

// ---------------------------------------------------------------------------

test("package.json and package-lock.json release invariants", () => {
  const pkg = readJson(path.join(ROOT, "package.json"));
  const lock = readJson(path.join(ROOT, "package-lock.json"));

  assert.equal(pkg.name, "marque");
  assert.equal(pkg.version, VERSION);
  assert.equal(pkg.private, true, "0.1.0 is a private self-hosted release: never publish to npm");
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
  assert.ok(pkg.files.indexOf("!analytics/*.test.mjs") > pkg.files.indexOf("analytics/*.mjs"), "package.json files excludes analytics tests");
  assert.ok(pkg.files.includes("analytics/README.md"));
  assert.ok(pkg.files.includes("analytics/QUEUE.md"));
  assert.ok(pkg.files.includes("cli/*.mjs"));
  assert.ok(pkg.files.includes("!cli/*.test.mjs"));
  assert.ok(pkg.files.includes("cli/README.md"));
  for (const f of ["CONTRIBUTING.md", ...HOST_ASSETS]) assert.ok(pkg.files.includes(f), `package.json files lists ${f}`);
  assert.ok(HOST_ASSET_FILES.length > 0, "HOST_ASSET_FILES is not empty");
  assert.deepEqual(pkg.files.filter((f) => /^!?assets\b/.test(f)).sort(), [...HOST_ASSETS].sort(), "package.json files lists exactly the host assets");
  for (const entry of pkg.files) {
    assert.doesNotMatch(entry, /^!?assets\/.*[*?]/, entry);
    assert.doesNotMatch(entry, /^!?(adapters|examples|integration|scripts|release)\b/, entry);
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
  assert.equal(pkg.scripts["release:source"], "node scripts/release-source.mjs");
  assert.equal(pkg.scripts["verify:edge"], "node adapters/cloudflare/verify.mjs");
  assert.ok(!("prepublish" in pkg.scripts) && !("prepare" in pkg.scripts) && !("postinstall" in pkg.scripts));

  assert.equal(lock.name, "marque");
  assert.equal(lock.version, VERSION);
  assert.equal(lock.packages[""].version, VERSION);
  assert.equal(lock.packages[""].license, "AGPL-3.0-only");
  assert.deepEqual(Object.keys(lock.packages), [""], "zero dependencies");
});

test("npm pack ships only the core, cache, analytics and CLI and installs offline", async (t) => {
  const dir = tmp("pack");
  try {
    const env = { npm_config_cache: path.join(dir, "npm-cache") };
    const pack = ok(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", dir], { env }), "npm pack");
    const [info] = JSON.parse(pack.stdout);
    const tgz = path.join(dir, info.filename);
    assert.equal(info.filename, `marque-${VERSION}.tgz`);
    const files = info.files.map((f) => f.path).sort();

    for (const f of ["LICENSE", "README.md", "package.json", "core/index.mjs", "core/README.md", "core/html.mjs", "core/optimize.mjs", "core/policy.mjs", "core/reader.mjs", "CONTRIBUTING.md", ...HOST_ASSETS, ...CACHE_FILES, ...ANALYTICS_FILES, ...CLI_FILES]) {
      assert.ok(files.includes(f), `tarball missing ${f}`);
    }
    assert.ok(!files.some((f) => f.startsWith("core/scripts/")), "tarball must not ship core/scripts/");
    for (const f of files) {
      assert.doesNotMatch(f, /^(\.github|adapters|examples|integration|release|scripts)\//, `tarball must not ship ${f}`);
      assert.doesNotMatch(f, /\.test\.mjs$/, `tarball must not ship tests: ${f}`);
      assert.doesNotMatch(f, /^core\/scripts\//, `tarball must not ship ${f}`);
      if (HOST_ASSETS.includes(f)) continue;
      assert.match(f, /^(LICENSE|README\.md|CONTRIBUTING\.md|package\.json|core\/[^/]+\.mjs|core\/README\.md|cache\/[^/]+\.mjs|cache\/README\.md|analytics\/[^/]+\.mjs|analytics\/(?:README|QUEUE)\.md|cli\/[^/]+\.mjs|cli\/README\.md)$/, `unexpected tarball file ${f}`);
    }

    // The store conformance suite and the live-server harness ship as source, never in the tarball.
    const sources = collectReleaseFiles(ROOT).files.map((f) => f.path);
    for (const f of CACHE_DEV_FILES) {
      assert.ok(sources.includes(f), `the source archive ships ${f}`);
      assert.ok(!files.includes(f), `tarball must not ship ${f}`);
    }

    const extracted = path.join(dir, "extracted");
    mkdirSync(extracted);
    const listing = ok(run("tar", ["-tzf", tgz]), "tar -tzf").stdout.split("\n").filter(Boolean);
    assert.ok(!listing.some((p) => p.startsWith("package/core/scripts")), "package/core/scripts is not in the tarball");
    for (const f of CACHE_DEV_FILES) assert.ok(!listing.includes(`package/${f}`), `package/${f} is not in the tarball`);
    for (const f of ["CONTRIBUTING.md", ...HOST_ASSETS, ...CACHE_FILES, ...ANALYTICS_FILES, ...CLI_FILES]) assert.ok(listing.includes(`package/${f}`), `package/${f} is in the tarball`);
    ok(run("tar", ["-xzf", tgz, "-C", extracted]), "tar -xzf");
    assert.ok(readFileSync(path.join(extracted, "package", "LICENSE")).equals(ROOT_LICENSE), "LICENSE in tarball is byte-identical");
    for (const f of ["CONTRIBUTING.md", ...HOST_ASSETS]) {
      const parts = f.split("/");
      assert.ok(readFileSync(path.join(extracted, "package", ...parts)).equals(readFileSync(path.join(ROOT, ...parts))), `${f} in tarball is byte-identical`);
    }

    const consumer = path.join(dir, "consumer");
    mkdirSync(consumer);
    writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0", private: true, type: "module" }));
    ok(run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tgz], { cwd: consumer, env }), "npm install --offline");
    const installed = path.join(consumer, "node_modules", "marque");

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
    const evaluate = (script, what) => JSON.parse(ok(run(process.execPath, ["--input-type=module", "-e", script], { cwd: consumer }), what).stdout);

    await t.test("marque and marque/core load the Web-API core without cli/, cache/ or analytics/", () => {
      const script = `
        const out = {};
        for (const spec of ["marque", "marque/core"]) out[spec] = Object.keys(await import(spec)).sort();
        const { optimizeHtml } = await import("marque");
        out.html = optimizeHtml(${JSON.stringify(FIXTURE_HTML)});
        console.log(JSON.stringify(out));`;
      const out = withHidden(["cli", "cache", "analytics"], () => evaluate(script, "consumer import"));
      assert.deepEqual(out.marque, CORE_EXPORTS);
      assert.deepEqual(out["marque/core"], CORE_EXPORTS);
      assert.ok(!out.html.includes("<script") && !out.html.includes("<style") && !out.html.includes("site.css"), out.html);
      assert.ok(out.html.includes("$15 per seat per month"), out.html);
    });

    await t.test("marque/cache loads without cli/, analytics/ or the Redis store and answers a second reader from memory", () => {
      const script = `${OFFLINE}${VISIT}
        const { optimize } = await import("marque");
        const { createCompactHtmlCache, createLayeredCacheStore, createMemoryCacheStore, isCacheStore } = await import("marque/cache");
        const cache = createCompactHtmlCache();
        const first = await visit(cache), second = await visit(cache);
        const layered = createLayeredCacheStore({ backend: createMemoryCacheStore() });
        const rejected = [{ maxEntries: 0 }, { frontCache: true }, { store: {} }].map((options) => {
          try { return typeof createCompactHtmlCache(options); } catch (error) { return error.name; }
        });
        console.log(JSON.stringify({ first, second, layered: isCacheStore(layered), rejected }));`;
      const { first, second, layered, rejected } = withHidden(["cli", "analytics", "cache/redis.mjs"], () => evaluate(script, "import marque/cache"));
      isCompact(first, "first reader");
      isCompact(second, "second reader");
      assert.deepEqual([first.cacheStatus, second.cacheStatus, second.fetches], ["miss", "hit", 1]);
      assert.equal(layered, true);
      assert.deepEqual(rejected, ["TypeError", "TypeError", "TypeError"], "bad options are refused");
    });

    await t.test("marque/cache/redis loads without cli/ or analytics/ and shares a page through a fake client", () => {
      const script = `${OFFLINE}${VISIT}
        const { optimize } = await import("marque");
        const { createCompactHtmlCache, isCacheStore } = await import("marque/cache");
        const { createRedisCacheStore, isRedisCacheStore } = await import("marque/cache/redis");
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
      const { first, second, recognized, scripts } = withHidden(["cli", "analytics"], () => evaluate(script, "import marque/cache/redis"));
      isCompact(first, "first instance");
      isCompact(second, "second instance");
      assert.equal(second.body, first.body);
      assert.deepEqual([first.cacheStatus, second.cacheStatus, second.fetches], ["miss", "hit", 1]);
      assert.equal(recognized, true);
      assert.deepEqual(scripts, ["getUrl", "beginFetch", "put", "getUrl"]);
    });

    // Each opt-in transport is hidden from the others: an entry point loads only if nothing in its graph imports a hidden one.
    const without = (...names) => ["cli", "cache", ...names.map((name) => `analytics/${name}.mjs`)];

    await t.test("marque/analytics validates events without cli/, cache/ or any transport, and re-exports none", () => {
      const script = `${OFFLINE}
        const analytics = await import("marque/analytics");
        const { createAnalyticsCollector, parseEventLine, validateEvent } = analytics;
        const parsed = parseEventLine(JSON.stringify(event));
        console.log(JSON.stringify({
          collector: typeof createAnalyticsCollector,
          schema: parsed?.schema,
          valid: validateEvent(parsed),
          forged: validateEvent({ ...parsed, extra: 1 }).ok,
          transports: ["createHttpSink", "createQueueSink", "createRedisQueue", "createSqsQueue"].filter((name) => name in analytics),
        }));`;
      assert.deepEqual(withHidden(without("http", "queue", "redis", "aws"), () => evaluate(script, "import marque/analytics")), {
        collector: "function",
        schema: "marque.response.v1",
        valid: { ok: true },
        forged: false,
        transports: [],
      });
    });

    await t.test("marque/analytics/http loads without cli/, cache/ or the queue modules", () => {
      const script = `${OFFLINE}
        const sink = await import("marque/analytics/http");
        const deliver = sink.createHttpSink({ url: () => undefined, token: () => undefined });
        const { reason, attempts } = await deliver(event);
        console.log(JSON.stringify({ exports: Object.keys(sink).sort(), reason, attempts }));`;
      assert.deepEqual(withHidden(without("queue", "redis", "aws"), () => evaluate(script, "import marque/analytics/http")), {
        exports: HTTP_EXPORTS,
        reason: "missing_url", // an unset collector URL fails the delivery before any request
        attempts: 0,
      });
    });

    await t.test("marque/analytics/queue loads without cli/, cache/ or a driver and stores an envelope in any queue", () => {
      const script = `${OFFLINE}
        const { createQueueEnvelope, createQueueSink, parseQueueEnvelope } = await import("marque/analytics/queue");
        const { idempotencyKey } = createQueueEnvelope(event, { idempotencyKey: "installed-key-1" });
        const items = [];
        const queue = { name: "memory", enqueue: async (item) => ({ ok: true, messageId: String(items.push(item)) }) };
        const { ok, driver, messageId } = await createQueueSink({ queue })(event, { idempotencyKey });
        const { envelope: stored } = parseQueueEnvelope(items[0].body);
        console.log(JSON.stringify({ ok, driver, messageId, stored, event }));`;
      const out = withHidden(without("redis", "aws"), () => evaluate(script, "import marque/analytics/queue"));
      assert.deepEqual([out.ok, out.driver, out.messageId], [true, "memory", "1"]);
      assert.deepEqual([out.stored.schema, out.stored.idempotencyKey], ["marque.queue.v1", "installed-key-1"]);
      assert.deepEqual(out.stored.event, out.event);
    });

    await t.test("marque/analytics/redis loads without cli/, cache/ or the HTTP and AWS modules and needs only sendCommand", () => {
      const script = `${OFFLINE}
        const { createRedisQueue } = await import("marque/analytics/redis");
        const { createQueueSink } = await import("marque/analytics/queue");
        const commands = [];
        const queue = createRedisQueue({ sendCommand: async (args) => { commands.push(args); return [1, "1-0"]; } });
        const { ok, messageId } = await createQueueSink({ queue })(event);
        console.log(JSON.stringify({ ok, messageId, commands }));`;
      const { ok: stored, messageId, commands } = withHidden(without("http", "aws"), () => evaluate(script, "import marque/analytics/redis"));
      assert.deepEqual([stored, messageId, commands.length], [true, "1-0", 1]);
      assert.deepEqual([commands[0][0], commands[0][3]], ["EVAL", "marque:analytics:events"]);
      assert.equal(JSON.parse(commands[0].at(-1)).schema, "marque.queue.v1");
    });

    await t.test("marque/analytics/aws loads without cli/, cache/, the HTTP and Redis modules or an AWS SDK", () => {
      const script = `${OFFLINE}
        const { createAwsQueue, createSqsQueue } = await import("marque/analytics/aws");
        const { createQueueSink } = await import("marque/analytics/queue");
        const sent = [];
        const options = { queueUrl: ${JSON.stringify(SQS_URL)}, sendMessage: async (params) => ({ MessageId: "sqs-" + sent.push(params) }) };
        const results = [];
        for (const queue of [createSqsQueue(options), createAwsQueue(options)]) results.push(await createQueueSink({ queue })(event));
        const sdk = await import("@aws-sdk/client-sqs").then(() => "installed", (error) => error.code);
        console.log(JSON.stringify({ results: results.map((r) => [r.ok, r.driver, r.messageId]), sent, sdk }));`;
      const { results, sent, sdk } = withHidden(without("http", "redis"), () => evaluate(script, "import marque/analytics/aws"));
      assert.deepEqual(results, [[true, "sqs", "sqs-1"], [true, "sqs", "sqs-2"]]);
      for (const { QueueUrl, MessageBody } of sent) assert.deepEqual([QueueUrl, JSON.parse(MessageBody).schema], [SQS_URL, "marque.queue.v1"]);
      assert.equal(sdk, "ERR_MODULE_NOT_FOUND", "no AWS SDK is installed");
    });

    await t.test("marque bin runs check --file", () => {
      assert.ok(files.includes("cli/check.mjs"), "tarball ships cli/check.mjs");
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
    });

    await t.test("marque bin runs report --help", () => {
      const installedReport = path.join(installed, "cli", "report.mjs");
      assert.ok(readFileSync(installedReport, "utf8").startsWith("#!/usr/bin/env node\n"), "installed cli/report.mjs starts with a node shebang");
      assert.notEqual(statSync(installedReport).mode & 0o111, 0, "installed cli/report.mjs is executable");
      const bin = path.join(consumer, "node_modules", ".bin", "marque");
      const help = ok(run(bin, ["report", "--help"], { cwd: consumer }), "marque report --help");
      assert.ok(help.stdout.includes("marque report"), help.stdout);
    });

    await t.test("marque bin reports piped marque.response.v1 lines", () => {
      const bin = path.join(consumer, "node_modules", ".bin", "marque");
      const r = ok(run(bin, ["report", "--json"], { cwd: consumer, input: REPORT_JSONL }), "marque report --json");
      const { environment, input, totals, byPage } = JSON.parse(r.stdout);
      assert.equal(environment, "production");
      assert.deepEqual([totals.compact, totals.original, totals.errors, totals.compactShare], [2, 1, 1, 0.6667]);
      assert.deepEqual(input.environments, { production: 4, test: 1 });
      assert.deepEqual([input.excludedByEnvironment, input.invalidLines], [1, 0]);
      assert.deepEqual(byPage.map((p) => p.page), ["/pricing", "pricing-page"]);
    });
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
      "cli/check.mjs",
      "cli/analyze.mjs",
      ...CACHE_FILES,
      ...CACHE_DEV_FILES,
      "cache/redis.test.mjs",
      "analytics/QUEUE.md",
      "analytics/schema.mjs",
      "analytics/http.mjs",
      "analytics/queue.mjs",
      "analytics/redis.mjs",
      "analytics/aws.mjs",
      "analytics/queue.test.mjs",
      "analytics/redis.test.mjs",
      "adapters/aws/consumer.mjs",
      "adapters/cloudflare/verify.mjs",
      "adapters/vercel/CACHE.md",
      "adapters/vercel/cache.mjs",
      "adapters/vercel/cache.test.mjs",
      "adapters/vercel/contracts.mjs",
      "adapters/vercel/prebuilt.mjs",
      "adapters/vercel/prebuilt-runtime.mjs",
      "adapters/vercel/verify-pilot.mjs",
      "examples/analytics-collector/collector.mjs",
      "examples/analytics-collector/README.md",
      "examples/analytics-queue/ingress.mjs",
      "examples/analytics-queue/worker.mjs",
      "examples/analytics-queue/redis-client.mjs",
      "examples/analytics-queue/README.md",
      "integration/analytics-collector.test.mjs",
      "integration/analytics-queue.test.mjs",
      "integration/analytics-queue-redis.live.mjs",
      "integration/aws-queue.test.mjs",
      "integration/analytics-http-adapters.test.mjs",
      "integration/buyer-journey.test.mjs",
      "integration/portability-boundaries.test.mjs",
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
    for (const rel of ["scripts/release-source.mjs", "release/README.md", ".github/workflows/ci.yml"]) {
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
      "notes.txt",
      "adapters/aws/parameters.json",
      "adapters/aws/dist/junk.zip",
      "adapters/aws/dist/lambda/handler.mjs",
      "adapters/aws/samconfig.toml",
      "release/dist/old.tar.gz",
      "release/notes.md",
      "examples/agent-discovery/results/2026-12-21/public.json",
      "examples/agent-discovery/results/2026-12-21/summarize.mjs",
      "examples/agent-discovery/scratch.json",
      "examples/agent-edge/worker.mjs",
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
      assert.doesNotMatch(p, /(^|\/)\.env|parameters\.json$|\.tgz$|\.log$|\.(jsonl|ndjson|sqlite3?|db)(-\w+)?$|\.(rdb|aof)$|\.DS_Store$/, p);
    }
    assert.deepEqual(
      released.filter((p) => p.startsWith("examples/analytics-queue/")).sort(),
      ["README.md", "ingress.mjs", "redis-client.mjs", "worker.mjs"].map((name) => `examples/analytics-queue/${name}`),
      "examples/analytics-queue ships exactly four files",
    );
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
      "scripts/release-source.mjs",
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
    const checker = run("sh", ["-c", `if command -v sha256sum >/dev/null; then sha256sum -c "$0"; else shasum -a 256 -c "$0"; fi`, `${ARCHIVE}.sha256`], { cwd: a });
    ok(checker, "sha256 -c");
    assert.match(checker.stdout, new RegExp(`${ARCHIVE.replace(/\./g, "\\.")}: OK`));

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
    for (const rel of EXECUTABLES) accessSync(path.join(tree, ...rel.split("/")), constants.X_OK);
    for (const rel of SHIPPED) assert.ok(existsSync(path.join(tree, ...rel.split("/"))), `extracted tree has ${rel}`);

    const env = { npm_config_cache: path.join(work, "npm-cache") };
    ok(run("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: tree, env }), "npm ci --offline (extracted)");
    // Inside an extracted tree's own `npm test` (MARQUE_RELEASE_EXTRACTED=1) this nested run is skipped, so it never recurses.
    if (!EXTRACTED_RUN) ok(run("npm", ["test"], { cwd: tree, env: { ...env, MARQUE_RELEASE_EXTRACTED: "1" } }), "npm test (extracted, no .git)");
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

    // The npm tarball packs from the extracted tree and installs offline.
    const packDir = path.join(work, "pack");
    mkdirSync(packDir);
    const pack = ok(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], { cwd: tree, env }), "npm pack (extracted)");
    const tgz = path.join(packDir, JSON.parse(pack.stdout)[0].filename);
    const consumer = path.join(work, "consumer");
    mkdirSync(consumer);
    writeFileSync(path.join(consumer, "package.json"), JSON.stringify({ name: "consumer", version: "0.0.0", private: true, type: "module" }));
    ok(run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", tgz], { cwd: consumer, env }), "npm install --offline (extracted tarball)");
    const imported = ok(run(process.execPath, ["--input-type=module", "-e", 'console.log(JSON.stringify(Object.keys(await import("marque")).sort()))'], { cwd: consumer }), "import marque (extracted tarball)");
    assert.deepEqual(JSON.parse(imported.stdout), CORE_EXPORTS);
  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});

test("README host icon references match packaged assets", () => {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8");
  const sources = [
    ...readme.matchAll(/<img\b[^>]*?\ssrc="(assets\/hosts\/[^"]+)"[^>]*>/gi),
    ...readme.matchAll(/!\[[^\]]*\]\((assets\/hosts\/[^)\s]+)[^)]*\)/g),
  ].map((m) => m[1]);
  const released = collectReleaseFiles().files.map((f) => f.path);
  for (const src of sources) {
    assert.ok(existsSync(path.join(ROOT, ...src.split("/"))), `${src} exists`);
    assert.ok(HOST_ASSETS.includes(src), `${src} is a packaged host asset`);
    assert.ok(released.includes(src), `${src} is in the source release`);
  }
  for (const icon of HOST_ICONS) assert.ok(sources.includes(icon), `README.md shows ${icon}`);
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
    "npm pack",
    "npm install --offline",
    "marque check --file",
    "#!/usr/bin/env node",
    "test -x node_modules/.bin/marque",
    "marque --help",
    "marque report --json",
    "npm run release:source",
    "sha256sum -c",
    "cmp -s",
    "tar -xzf",
  ]) {
    assert.ok(code.includes(step), `ci.yml must run: ${step}`);
  }
  // Every package export is imported on its own, with the modules it must not need hidden.
  for (const subpath of Object.keys(readJson(path.join(ROOT, "package.json")).exports).filter((name) => name !== "./package.json")) {
    assert.match(code, new RegExp(`^\\s*smoke ${path.posix.join("marque", subpath)} "[^"]*\\bcli\\b[^"]*" ['"]`, "m"), `ci.yml smoke-tests marque ${subpath}`);
  }
  assert.match(code, /^\s*smoke marque\/cache "[^"]*\bcache\/redis\.mjs\b[^"]*" '/m, "marque/cache loads with the Redis store hidden");
  assert.doesNotMatch(code, /test:(?:cache|analytics):redis|redis-live\.mjs|\.live\.mjs/, "ci.yml runs no live-server tests");
  // The pilot rehearsal is its own step in the checkout, before the archive exists, and runs again in the extracted tree below.
  assert.match(code.slice(0, code.indexOf("tar -xzf")), /^\s*run: node adapters\/vercel\/verify-pilot\.mjs\s*$/m, "ci.yml runs verify-pilot.mjs in the checkout");
  // Inside the extracted source tree: offline install, then the full suite, demo, edge and pilot verification.
  const extracted = code.slice(code.indexOf("tar -xzf"));
  assert.ok(extracted.length > "tar -xzf".length, "ci.yml extracts the source archive");
  for (const step of ["npm ci --offline --ignore-scripts --no-audit --no-fund", "npm test", "npm run demo", "npm run demo:analytics", "npm run verify:edge", "node adapters/vercel/verify-pilot.mjs", "./examples/analytics-queue/ingress.mjs --help", "./examples/analytics-queue/worker.mjs --help", 'npm run release:source -- --out "$RUNNER_TEMP/rebuilt"', 'cmp -s "$RUNNER_TEMP/release-a/$name" "$RUNNER_TEMP/rebuilt/$name"']) {
    assert.ok(extracted.includes(step), `ci.yml must run inside the extracted tree: ${step}`);
  }
  assert.ok(extracted.indexOf("npm ci --offline") < extracted.indexOf("npm test"), "npm ci before npm test in the extracted tree");
  assert.match(extracted, /^\s*MARQUE_RELEASE_EXTRACTED=1 npm test\s*$/m, "extracted tree runs npm test once, without nested re-extraction");

  // npm pack smoke test rejects core/scripts and every non-runtime directory.
  const pack = code.slice(code.indexOf("npm pack smoke test"), code.indexOf("Reproducible source release"));
  assert.ok(pack.includes("grep -E '^package/(\\.github|adapters|examples|integration|scripts|release|core/scripts)/|\\.test\\.mjs$'"), "pack smoke test rejects package/core/scripts/");
  assert.ok(pack.includes("grep -E '^package/cache/(conformance|redis-live)\\.mjs$'"), "pack smoke test rejects development-only cache modules");
  assert.ok(pack.includes(`grep '^package/assets/' "$pack/files.txt" | grep -vxFf "$pack/assets.txt"`), "pack smoke test rejects unexpected package/assets/ files");
  assert.ok(pack.includes("HOST_ASSET_FILES"), "pack smoke test derives host assets from the manifest");
  assert.ok(pack.includes("package/CONTRIBUTING.md"), "pack smoke test checks CONTRIBUTING.md");
  assert.ok(pack.includes("package/assets/"), "pack smoke test checks package/assets/");
  for (const f of [...CACHE_FILES, ...ANALYTICS_FILES, ...CLI_FILES]) assert.ok(pack.includes(`package/${f}`), `pack smoke test requires package/${f}`);
  assert.doesNotMatch(yml, /allow-incomplete/, "ci.yml never uses an incomplete release mode");
  assert.doesNotMatch(code, /npm publish|--chrome|secrets\.|GITHUB_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN|registry-url/);
  assert.doesNotMatch(code, /\bcurl\b|\bwget\b/);
});
