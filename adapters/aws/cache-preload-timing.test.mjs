// Marque AWS: the reader's optional page cache, its preload and generator, and stage timing.
// Zero-dependency: node --test. Every origin is a local double: no AWS, no network.
//
// The packaged zip with these switched on is covered by e2e-package.test.mjs, and the cache's
// own rules by ../../cache/cache.test.mjs.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as core from "../../core/index.mjs";
import { createMemoryCacheStore } from "../../cache/index.mjs";
import {
  FileTooLargeError, MAX_CACHE_STALE_REVALIDATE_MS, MAX_CACHE_TTL_MS, MAX_PRELOAD_FILE_BYTES, PRELOAD_SCHEMA, READER_CACHES, TIMING_SCHEMA,
  canonicalJson, computeAwsCacheBinding, computeRuntimeBuildFingerprint, configFromEnv, createHandler, defaultCore, fingerprintRuntime,
  hashPreloadArtifact, hashPreloadPayload, readBoundedFileSync, validateLambdaUrlConfig, validatePreloadArtifact,
} from "./handler.mjs";
import { buildAwsPackage } from "./scripts/build.mjs";
import { SNAPSHOT_SCHEMA, generateAwsPreload } from "./scripts/preload.mjs";
import { NON_READER_USER_AGENTS, assertCleanOriginFetch, assertValidLambdaUrlV2Response, createOacSignedEvent, createRecordingFetch } from "./lambda-url-v2.fixtures.mjs";

const SITE = "https://www.aster.example";
const BACKEND = "https://origin.aster.example";
const PATHS = ["/pricing", "/products"];
const READER = "Claude-User/1.0";
const OTHER_CLIENT = "ExampleFetcher/1.0"; // no named reader, browser or crawler
const SIGNED_FETCHER = '"https://api.firecrawl.dev"'; // documented in core/agents.mjs
const ENDPOINT = "/api/availability";
const ACTIONS = [{ path: "/products", title: "Check availability", endpoint: ENDPOINT, fields: [{ name: "in_stock", label: "In stock", type: "checkbox" }] }];
const PUBLIC_60 = "public, max-age=60";
const T0 = Date.parse("2026-12-20T12:00:00Z");

const pageHtml = (title = "Products") => `<!doctype html><html lang="en"><head><title>${title}</title><style>${".card{margin:0 auto;padding:24px}".repeat(80)}</style></head><body><main><h1>${title}</h1>` +
  `<p>We make office furniture and stock it in several stores.</p><ul class="list">${'<li class="list__item list__item--card"><span>Standing desk</span></li>'.repeat(6)}</ul></main><script src="/app.js"></script></body></html>`;

/**
 * An origin with one version of its page at a time, `site.etag`. It answers a matching If-None-Match with
 * a 304 of the headers in `site.confirm`, or of the page's own without its type.
 */
function createSite({ headers = {}, html = pageHtml, ...rest } = {}) {
  const site = { etag: '"v1"', confirm: null, ...rest };
  site.fetch = createRecordingFetch(({ url, init }) => {
    const base = Object.fromEntries(Object.entries({ "content-type": "text/html; charset=utf-8", "cache-control": PUBLIC_60, vary: "Accept", etag: site.etag, ...headers }).filter(([, value]) => value !== null));
    if (site.etag !== null && init.headers.get("if-none-match") === site.etag) {
      const { "content-type": _, ...confirmed } = site.confirm ?? base;
      return new Response(null, { status: 304, headers: confirmed });
    }
    return new Response(typeof html === "function" ? html(`${new URL(url).pathname} ${site.etag}`) : html, { headers: base });
  });
  site.conditions = () => site.fetch.calls.map(({ headers: sent }) => sent["if-none-match"] ?? null);
  return site;
}

const HANDLER_OPTIONS = { originBaseUrl: BACKEND, siteOrigin: SITE, paths: PATHS, markdown: true, markdownByAccept: true };

/** A handler with its cache on a clock of its own, and what it reported. `ask(options)` sends one signed GET. */
function setUp({ site = createSite(), cache = {}, clock = { ms: T0 }, ...options } = {}) {
  const timings = [];
  const events = [];
  const handler = createHandler({
    ...HANDLER_OPTIONS, fetch: site.fetch, timingSampleRate: 1, onTiming: (summary) => { timings.push(summary); }, analytics: (event) => { events.push(event); },
    cache: cache === null || typeof cache !== "object" ? cache : { now: () => clock.ms, ...cache }, ...options,
  });
  const ask = async ({ path = "/products", accept = "text/html", userAgent = READER, headers = {}, ...event } = {}) =>
    assertValidLambdaUrlV2Response(await handler(createOacSignedEvent({ rawPath: path, userAgent, headers: { ...(accept === null ? {} : { accept }), ...headers }, ...event })));
  // With a preload, `slots` can be null until `ready`.
  return { handler, ask, site, clock, timings, events, get slots() { return handler[READER_CACHES]?.slots ?? null; }, ready: handler[READER_CACHES]?.ready ?? null };
}

/** Nobody may store the answer. An original page keeps its ETag, as it does without the cache. */
const assertPrivate = (res, { isOriginal = false } = {}) => {
  assert.equal(res.headers["cache-control"], "private, no-store");
  for (const name of ["age", "expires", "pragma", "cdn-cache-control", "surrogate-control", "vercel-cdn-cache-control", ...(isOriginal ? [] : ["etag"])]) assert.ok(!(name in res.headers), name);
};
const cacheCounts = (slots) => Object.values(slots).filter(Boolean).map((cache) => { const { hits, misses, bypassed, entries } = cache.stats(); return [hits, misses, bypassed, entries]; });

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "marque-aws-cache-"));
  dirs.push(dir);
  return dir;
}

/** Run `body` as a module in a fresh process and return the JSON it assigns to `result`. */
function inFreshProcess(body, env = {}, nodeOptions = []) {
  const run = spawnSync(process.execPath, [...nodeOptions, "--input-type=module", "-e", `let result; ${body}\nprocess.stdout.write(JSON.stringify(result));`], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.slice(run.stdout.lastIndexOf("\n") + 1)); // after what it logged
}
const HANDLER_URL = JSON.stringify(new URL("./handler.mjs", import.meta.url).href);

// ---------------------------------------------------------------------------
// Off, and the options
// ---------------------------------------------------------------------------

describe("cache and timing off", () => {
  test("off is the default, and there is then no cache at all", () => {
    for (const cache of [undefined, null, false, { enabled: false }, { enabled: false, preload: {}, maxEntries: 5 }]) {
      assert.equal(createHandler({ ...HANDLER_OPTIONS, cache })[READER_CACHES], null, JSON.stringify(cache));
    }
    assert.notEqual(createHandler({ ...HANDLER_OPTIONS, cache: true })[READER_CACHES], null);
  });

  test("off reads no file, hashes nothing, reads no clock and draws no random number; on, the first request does", () => {
    const measure = (env) => inFreshProcess(`
      import fs from "node:fs";
      import crypto from "node:crypto";
      import { syncBuiltinESMExports } from "node:module";
      const counts = { files: 0, hashes: 0, clock: 0, random: 0 };
      const count = (object, name, key) => { const real = object[name]; object[name] = function (...args) { if (counting) counts[key]++; return real.apply(this, args); }; };
      let counting = false;
      for (const name of ["openSync", "readFileSync", "readdirSync"]) count(fs, name, "files");
      count(crypto, "createHash", "hashes");
      count(process.hrtime, "bigint", "clock");
      count(performance, "now", "clock");
      count(Math, "random", "random");
      syncBuiltinESMExports();
      const { handler } = await import(${HANDLER_URL});
      globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml())}, { headers: { "content-type": "text/html", "cache-control": "${PUBLIC_60}", etag: '"v1"' } });
      counting = true;
      const { statusCode } = await handler(${JSON.stringify(createOacSignedEvent({ userAgent: READER }))});
      counting = false;
      result = { statusCode, ...counts };`, { MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: "/pricing", ...env });
    const off = { statusCode: 200, files: 0, hashes: 0, clock: 0, random: 0 };
    assert.deepEqual(measure({}), off);
    assert.deepEqual(measure({ MARQUE_CACHE: "false", MARQUE_CACHE_PRELOAD: "true", MARQUE_TIMING_SAMPLE_RATE: "0" }), off, "the template's defaults");
    const on = measure({ MARQUE_CACHE: "true", MARQUE_TIMING_SAMPLE_RATE: "1" });
    for (const [name, value] of Object.entries(on)) assert.ok(value > 0, name);
  });

  test("off, core gets the options it always got", async () => {
    const seen = [];
    const spy = { ...defaultCore, optimize: (request, response, paths, options) => { seen.push(Object.keys(options).sort()); return defaultCore.optimize(request, response, paths, options); } };
    const site = createSite();
    const off = { cache: false, timingSampleRate: undefined, onTiming: undefined, analytics: false };
    await setUp({ site, core: spy, ...off }).ask();
    await setUp({ site, core: spy, actions: ACTIONS, ...off }).ask();
    await setUp({ site, core: spy, actions: ACTIONS, ...off, timingSampleRate: 1, onTiming: () => {} }).ask();
    await setUp({ site, core: spy, actions: ACTIONS, ...off, cache: true }).ask();
    assert.deepEqual(seen, [
      ["markdown", "markdownByAccept", "maxBytes"], ["actions", "markdown", "markdownByAccept", "maxBytes", "url"],
      ["actions", "markdown", "markdownByAccept", "maxBytes", "onProcessingStart", "onTimings", "url"],
      ["actions", "markdown", "markdownByAccept", "maxBytes", "onActionDelivery", "onDecision", "url"],
    ]);
  });
});

describe("cache options", () => {
  const make = (cache, options) => createHandler({ ...HANDLER_OPTIONS, cache, ...options });

  test("this handler's own options are checked at once", () => {
    for (const cache of ["true", 1, [], () => {}, new Map(), new (class Options {})()]) assert.throws(() => make(cache), /cache must be a boolean or a plain options object/);
    for (const [options, message] of [
      [{ enabled: "yes" }, /cache\.enabled must be a boolean/],
      [{ namespace: "" }, /cache\.namespace must be 1 to 44/], [{ namespace: "a".repeat(45) }, /cache\.namespace/], [{ namespace: "a b" }, /cache\.namespace/], [{ namespace: null }, /cache\.namespace/], [{ namespace: "a\n" }, /cache\.namespace/],
      [{ version: "" }, /cache\.version must be 1 to 64/], [{ version: "a".repeat(65) }, /cache\.version/], [{ version: 2 }, /cache\.version/],
      [{ maxTtlMs: -1 }, /cache\.maxTtlMs must be an integer from 0 to 86400000/], [{ maxTtlMs: MAX_CACHE_TTL_MS + 1 }, /cache\.maxTtlMs/], [{ maxTtlMs: "60" }, /cache\.maxTtlMs/], [{ maxTtlMs: 1.5 }, /cache\.maxTtlMs/],
      [{ maxStaleRevalidateMs: MAX_CACHE_STALE_REVALIDATE_MS + 1 }, /cache\.maxStaleRevalidateMs must be an integer from 0 to 2592000000/], [{ maxStaleRevalidateMs: NaN }, /cache\.maxStaleRevalidateMs/],
      [{ onPreloadStatus: true }, /cache\.onPreloadStatus must be a function/],
      [{ preload: "marque.preload.json" }, /cache\.preload must be a preload artifact/], [{ preload: [] }, /cache\.preload/], [{ preload: true }, /cache\.preload/],
      ...["representation", "markdown", "allowedOrigins", "requestIdentityEncoding"].map((name) => [{ [name]: true }, new RegExp(`cache\\.${name} is set by this handler`)]),
    ]) assert.throws(() => make(options), (error) => error instanceof TypeError && message.test(error.message), JSON.stringify(options));
    for (const options of [{ maxTtlMs: 0 }, { maxTtlMs: MAX_CACHE_TTL_MS }, { maxStaleRevalidateMs: 0 }, { maxStaleRevalidateMs: MAX_CACHE_STALE_REVALIDATE_MS }, { namespace: "a".repeat(44), version: "v".repeat(64) }, { preload: null }, { preload: false }]) {
      assert.doesNotThrow(() => make(options), JSON.stringify(options));
    }
  });

  test("every other option is the cache's own, which refuses a bad one at once too", () => {
    for (const options of [{ maxEntrys: 5 }, { maxEntries: 0 }, { maxBytes: 1 }, { coalesce: 1 }, { store: {} }, { frontCache: true }, { now: 5 }, { onStoreError: {} }, { allowedVaryHeaders: ["cookie"] }, { extraReplayHeaders: ["set-cookie"] }, { storeTimeoutMs: 0 }]) {
      assert.throws(() => make(options), (error) => error instanceof TypeError && error.message.startsWith("marque: "), JSON.stringify(options));
    }
  });

  test("a preload only goes into the handler's own memory, never into a store it was given, whose pages stay", async () => {
    const store = createMemoryCacheStore();
    const warm = setUp({ cache: { store } });
    await warm.ask();
    const before = store.stats();
    assert.equal(before.entries, 1);
    const { artifact } = await generateAwsPreload(preloadInput());
    const shared = { getUrl: () => assert.fail("read"), put: () => assert.fail("written"), invalidateUrl: () => assert.fail(), invalidatePath: () => assert.fail(), clear: () => assert.fail("cleared"), validate: () => assert.fail() };
    for (const preload of [artifact, { ...artifact, schema: "other" }, {}]) {
      for (const cache of [{ store }, { store: shared }, { store: shared, frontCache: true }, { frontCache: true }]) {
        assert.throws(() => make({ ...cache, preload }), (error) => error instanceof TypeError && /cannot be used with cache\.store or cache\.frontCache/.test(error.message));
      }
    }
    assert.deepEqual(store.stats(), before);
    await warm.ask();
    assert.deepEqual(warm.timings.map((t) => t.cache), ["miss", "hit"]);
    for (const preload of [null, false]) assert.doesNotThrow(() => make({ store, preload }));
  });

  test("environment: off unless asked for, and off means that no other cache variable is even checked", () => {
    const cacheOf = (env) => configFromEnv({ MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: "/pricing", ...env }).cache;
    for (const value of [undefined, "", "false", "off"]) assert.equal(cacheOf({ MARQUE_CACHE: value, MARQUE_CACHE_MAX_TTL_MS: "bad", MARQUE_CACHE_MAX_STALE_REVALIDATE_MS: "bad" }), undefined);
    for (const value of ["true", "memory"]) assert.deepEqual(cacheOf({ MARQUE_CACHE: value }), { enabled: true });
    for (const value of ["TRUE", "redis", "1", " true"]) assert.throws(() => cacheOf({ MARQUE_CACHE: value }), /MARQUE_CACHE must be/);
    assert.deepEqual(cacheOf({ MARQUE_CACHE: "true", MARQUE_CACHE_MAX_TTL_MS: "0", MARQUE_CACHE_MAX_STALE_REVALIDATE_MS: "0" }), { enabled: true, maxTtlMs: 0, maxStaleRevalidateMs: 0 });
    // This checkout bundles no preload, so there is none to find.
    for (const value of [undefined, "", "true", "false", "off"]) assert.deepEqual(cacheOf({ MARQUE_CACHE: "true", MARQUE_CACHE_PRELOAD: value }), { enabled: true });
    for (const value of ["FALSE", "0", "no", "yes", "invalid", " false"]) assert.throws(() => cacheOf({ MARQUE_CACHE: "true", MARQUE_CACHE_PRELOAD: value }), { name: "TypeError", message: 'MARQUE_CACHE_PRELOAD must be "true", "false" or "off"' });
    assert.equal(cacheOf({ MARQUE_CACHE: "false", MARQUE_CACHE_PRELOAD: "invalid" }), undefined);
    for (const [name, max] of [["MARQUE_CACHE_MAX_TTL_MS", MAX_CACHE_TTL_MS], ["MARQUE_CACHE_MAX_STALE_REVALIDATE_MS", MAX_CACHE_STALE_REVALIDATE_MS]]) {
      assert.doesNotThrow(() => cacheOf({ MARQUE_CACHE: "true", [name]: String(max) }));
      for (const value of [String(max + 1), "-1", "1.5", "5m", " 1"]) assert.throws(() => cacheOf({ MARQUE_CACHE: "true", [name]: value }), new RegExp(`${name} must be an integer from 0 to ${max}`), value);
    }
  });
});

describe("the cache's module where require() cannot load it", () => {
  // Node before 22.12, and Lambda if it runs a newer one with this option.
  const withoutRequire = (body) => inFreshProcess(`
    const mod = await import(${HANDLER_URL});
    const { createOacSignedEvent } = await import(${JSON.stringify(new URL("./lambda-url-v2.fixtures.mjs", import.meta.url).href)});
    const errors = [];
    console.error = (line) => { errors.push(line); };
    const conditions = [];
    const fetch = globalThis.fetch = async (url, init) => {
      const condition = new Headers(init.headers).get("if-none-match");
      conditions.push(condition);
      return condition === ${JSON.stringify(SITE_HEADERS.etag)} ? new Response(null, { status: 304, headers: ${JSON.stringify(CONFIRMED)} }) : new Response(${JSON.stringify(SITE_HTML)}, { headers: ${JSON.stringify(SITE_HEADERS)} });
    };
    const options = { ...${JSON.stringify({ ...HANDLER_OPTIONS, actions: ACTIONS })}, fetch, timingSampleRate: 1 };
    const event = createOacSignedEvent({ rawPath: "/products", userAgent: ${JSON.stringify(READER)}, headers: { accept: "text/html" } });
    ${body}`, {}, ["--no-experimental-require-module"]);

  test("a handler made without waiting starts its cache by the first request, with its preload", async () => {
    const { artifact } = await generateAwsPreload(preloadInput());
    const out = withoutRequire(`
      const timings = [];
      const statuses = [];
      const handler = mod.createHandler({ ...options, onTiming: (t) => { timings.push([t.cache, t.preloaded]); }, cache: { now: () => ${T0 + 60_000}, preload: ${JSON.stringify(artifact)}, onPreloadStatus: (s) => { statuses.push(s); } } });
      const slotsBefore = handler[mod.READER_CACHES].slots;
      const responses = await Promise.all([handler(event), handler(event)]);
      result = { slotsBefore, statuses, conditions, errors, codes: responses.map((r) => r.statusCode), isSame: responses[0].body === responses[1].body, first: timings[0] };`);
    assert.deepEqual(out, { slotsBefore: null, statuses: [{ status: "loaded", imported: 3, skipped: 0 }], conditions: out.conditions, errors: [], codes: [200, 200], isSame: true, first: ["revalidated", true] });
    assert.ok(out.conditions.every((etag) => etag === '"abc123"'));
  });

  test("a preload of which nothing can be used leaves the ordinary hour there too, in caches that never change", async () => {
    const { artifact: good } = await generateAwsPreload(preloadInput());
    const { artifact: expired } = await generateAwsPreload(preloadInput({ maxStaleRevalidateMs: 60_000 }));
    const refused = changed(good, (a) => { a.entries[0].payload.entries[0].etag = "no-quotes"; });
    const HOUR = 3_600_000;
    const out = withoutRequire(`
      result = [];
      for (const preload of ${JSON.stringify([good, expired, refused])}) {
        let now = ${T0 + HOUR};
        let seen = null;
        const handler = mod.createHandler({ ...options, cache: { now: () => now, preload, onPreloadStatus: ({ status }) => { seen = [status, handler[mod.READER_CACHES].slots]; } } });
        const caches = handler[mod.READER_CACHES];
        const before = caches.slots;
        await handler(event);
        const { slots } = caches;
        now += ${2 * HOUR};
        conditions.length = 0;
        await handler(event);
        result.push([before, seen[0], seen[1] === slots && caches.slots === slots && slots !== null, conditions[0], errors.length]);
      }`);
    assert.deepEqual(out, [[null, "loaded", true, '"abc123"', 0], [null, "expired", true, null, 0], [null, "rejected", true, null, 0]]);
  });

  test("a bad option is refused at once after loadCacheModule(), and otherwise means no cache and one line that says why", () => {
    const out = withoutRequire(`
      const attempt = (cache) => { try { return mod.createHandler({ ...options, cache }); } catch (error) { return error.name + ": " + error.message; } };
      const own = attempt({ namespace: "a b" }); // this handler's own check does not need the module
      const timings = [];
      const handler = mod.createHandler({ ...options, onTiming: (t) => { timings.push(t.cache); }, cache: { maxEntries: 0 } });
      const codes = [];
      for (let i = 0; i < 2; i++) codes.push((await handler(event)).statusCode);
      await mod.loadCacheModule();
      result = { own, codes, timings, errors, late: attempt({ maxEntries: 0 }) };`);
    assert.match(out.own, /^TypeError: cache\.namespace/);
    assert.deepEqual([out.codes, out.timings, out.errors.length], [[200, 200], ["bypass", "bypass"], 1]);
    assert.match(out.errors[0], /^marque: page cache is off: marque: .*maxEntries/);
    assert.match(out.late, /^TypeError: marque: .*maxEntries/);
  });

  test("the entrypoint waits for it, also when requests arrive together", () => {
    const out = withoutRequire(`
      Object.assign(process.env, { MARQUE_ORIGIN_BASE_URL: ${JSON.stringify(BACKEND)}, MARQUE_PUBLIC_PATHS: "/products", MARQUE_CACHE: "true" });
      const codes = (await Promise.all([mod.handler(event), mod.handler(event), mod.handler(event)])).map((r) => r.statusCode);
      process.env.MARQUE_CACHE_PRELOAD = "FALSE";
      const bad = await Promise.all([mod.handler(event), mod.handler(event)]);
      result = { codes, bad: bad.map((r) => [r.statusCode, r.headers["x-marque-fail-safe"]]), errors };`);
    assert.deepEqual(out, { codes: [200, 200, 200], bad: [[500, "config-invalid"], [500, "config-invalid"]], errors: ['marque: invalid configuration: MARQUE_CACHE_PRELOAD must be "true", "false" or "off"'] });
  });
});

test("a cache module that cannot load is config-invalid with the cache on, however Node loads it, and unused with it off", () => {
  const dir = tempDir();
  copyFileSync(fileURLToPath(new URL("./handler.mjs", import.meta.url)), join(dir, "handler.mjs"));
  cpSync(new URL("../../core/", import.meta.url), join(dir, "core"), { recursive: true });
  cpSync(new URL("../../analytics/", import.meta.url), join(dir, "analytics"), { recursive: true });
  mkdirSync(join(dir, "cache"));
  for (const name of ["index.mjs", "policy.mjs"]) writeFileSync(join(dir, "cache", name), "export const = 1;");
  copyFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), join(dir, "package.json"));
  for (const nodeOptions of [[], ["--no-experimental-require-module"]]) {
    for (const [value, expected] of [["true", [500, "config-invalid", 1]], ["false", [200, null, 0]]]) {
      assert.deepEqual(inFreshProcess(`
        const { handler } = await import(${JSON.stringify(pathToFileURL(join(dir, "handler.mjs")).href)});
        const errors = [];
        console.error = (line) => { errors.push(line); };
        globalThis.fetch = async () => new Response(${JSON.stringify(pageHtml())}, { headers: { "content-type": "text/html" } });
        const res = await handler(${JSON.stringify(createOacSignedEvent({ rawPath: "/pricing", userAgent: READER }))});
        result = [res.statusCode, res.headers["x-marque-fail-safe"] ?? null, errors.length];`, { MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_CACHE: value }, nodeOptions), expected, `${value} ${nodeOptions}`);
    }
  }
});

// ---------------------------------------------------------------------------
// What a cached page depends on
// ---------------------------------------------------------------------------

describe("the cache's scope", () => {
  const bindingOf = (options = {}, scope) => computeAwsCacheBinding(validateLambdaUrlConfig({ ...HANDLER_OPTIONS, ...options }), scope);

  test("the binding says everything that shapes a page, and its hash is the version", () => {
    const { binding, cacheVersion, namespaces } = bindingOf({ originBaseUrl: `${BACKEND}/base/` });
    const { buildFingerprint, actionsSha256, ...rest } = binding;
    assert.deepEqual(rest, {
      schema: "marque.aws.cache-scope.v1", siteOrigin: SITE, origin: BACKEND, pathPrefix: "/base", markdown: true, markdownForReaders: false, markdownByAccept: true,
      fetchHtmlForActions: false, optimizeMaxBytes: core.DEFAULT_MAX_BYTES, userVersion: null,
    });
    for (const digest of [buildFingerprint, actionsSha256, cacheVersion]) assert.match(digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(namespaces, { html: "aws:html", markdown: "aws:markdown", markdownByAccept: "aws:markdown-by-accept" });
    for (const name of Object.values(bindingOf({}, { namespace: "n".repeat(44) }).namespaces)) assert.ok(name.length <= 64);
  });

  test("any other setting that shapes a page is another version, and no other setting is", () => {
    const base = bindingOf().cacheVersion;
    const others = [
      { originBaseUrl: "https://other.aster.example" }, { originBaseUrl: `${BACKEND}/base` }, { siteOrigin: "https://aster.example" }, { markdownForReaders: true }, { markdownByAccept: false },
      { markdown: false }, { maxResponseBytes: 65_536 }, { actions: ACTIONS }, { actions: [{ ...ACTIONS[0], title: "Compare" }] }, { actions: ACTIONS, fetchHtmlForActions: true },
    ].map((options) => bindingOf(options).cacheVersion);
    others.push(bindingOf({}, { version: "2" }).cacheVersion);
    assert.equal(new Set([base, ...others]).size, others.length + 1);
    for (const options of [{ paths: ["/pricing"] }, { timeoutMs: 100 }, { metrics: true }, { observeAgents: true }, { requireServiceAuth: false }, { actions: [] }, { fetchHtmlForActions: true }]) {
      assert.equal(bindingOf(options).cacheVersion, base, JSON.stringify(options));
    }
  });

  test("the fingerprint covers core, the handler and the cache's rules, wherever they are", () => {
    const root = tempDir();
    const put = (from, to) => { mkdirSync(join(root, to, ".."), { recursive: true }); copyFileSync(fileURLToPath(new URL(from, import.meta.url)), join(root, to)); };
    for (const name of readdirSync(new URL("../../core/", import.meta.url))) if (name.endsWith(".mjs") && !name.endsWith(".test.mjs")) put(`../../core/${name}`, `core/${name}`);
    for (const name of ["index.mjs", "policy.mjs"]) put(`../../cache/${name}`, `cache/${name}`);
    put("./handler.mjs", "handler.mjs");
    const dirUrl = pathToFileURL(join(root, "/"));
    const measure = () => fingerprintRuntime(new URL("handler.mjs", dirUrl), dirUrl);
    assert.equal(measure(), computeRuntimeBuildFingerprint());
    writeFileSync(join(root, "core", "extra.test.mjs"), "");
    writeFileSync(join(root, "core", "README.md"), "");
    assert.equal(measure(), computeRuntimeBuildFingerprint(), "tests and docs do not count");
    for (const file of ["core/html.mjs", "cache/policy.mjs", "handler.mjs"]) {
      const text = readFileSync(join(root, file));
      writeFileSync(join(root, file), Buffer.concat([text, Buffer.from("\n")]));
      assert.notEqual(measure(), computeRuntimeBuildFingerprint(), file);
      writeFileSync(join(root, file), text);
    }
  });

  test("canonicalJson: equal values are equal strings", () => {
    assert.equal(canonicalJson({ b: [1, { d: null, c: "x" }], a: undefined, A: true }), '{"A":true,"b":[1,{"c":"x","d":null}]}');
    assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
    assert.notEqual(canonicalJson({ a: "1" }), canonicalJson({ a: 1 }));
  });

  test("two handlers share the pages of a store only with the same settings", async () => {
    const store = createMemoryCacheStore();
    const site = createSite();
    const cacheOf = async (options, cache) => { const { ask, timings } = setUp({ site, ...options, cache: { store, ...cache } }); await ask(); return timings[0].cache; };
    assert.deepEqual([await cacheOf(), await cacheOf()], ["miss", "hit"]);
    assert.deepEqual([await cacheOf({ actions: ACTIONS }), await cacheOf({ markdown: false }), await cacheOf({}, { version: "2" }), await cacheOf({}, { namespace: "blue" })], ["miss", "miss", "miss", "miss"]);
    assert.equal(await cacheOf(), "hit");
  });
});

// ---------------------------------------------------------------------------
// Serving
// ---------------------------------------------------------------------------

describe("serving from the cache", () => {
  const withoutTime = ({ ts: _, ...event }) => event;

  test("hit, revalidation and miss give the live page, private each time, in all three kinds of answer", async () => {
    const headers = { "cdn-cache-control": "public, max-age=600", "surrogate-control": "max-age=600", age: "3", "x-robots-tag": "noarchive", "content-language": "en" };
    for (const request of [{}, { accept: "text/markdown" }, { accept: "text/markdown", userAgent: OTHER_CLIENT }]) {
      const site = createSite({ headers });
      const live = await setUp({ site: createSite({ headers }), cache: false, actions: ACTIONS }).ask(request);
      const { ask, clock, timings } = setUp({ site, actions: ACTIONS });
      const responses = [await ask(request), await ask(request)];
      clock.ms += 61_000;
      responses.push(await ask(request), await ask(request));
      for (const res of responses) {
        assertPrivate(res);
        assert.deepEqual(res, live);
      }
      assert.equal(live.headers["content-type"], request.accept ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8");
      assert.ok(live.body.includes(ENDPOINT));
      assert.deepEqual(timings.map((t) => t.cache), ["miss", "hit", "revalidated", "hit"]);
      assert.deepEqual(site.conditions(), [null, '"v1"']);
      for (const call of site.fetch.calls) assertCleanOriginFetch(call, { expectedUrl: `${BACKEND}/products`, allowConditional: true });
    }
  });

  test("a changed page replaces the old one, and a page without an ETag is fetched again", async () => {
    const { ask, site, clock, timings } = setUp({ cache: { maxTtlMs: 0 } });
    await ask();
    site.etag = '"v2"';
    assert.match((await ask()).body, /"v2"|&quot;v2&quot;/);
    clock.ms += 1000;
    await ask();
    assert.deepEqual(timings.map((t) => [t.cache, t.originStatus]), [["miss", 200], ["miss", 200], ["revalidated", 304]]);
    assert.deepEqual(site.conditions(), [null, '"v1"', '"v2"']);

    const without = setUp({ site: createSite({ etag: null }) });
    await without.ask();
    without.clock.ms += 61_000;
    await without.ask();
    assert.deepEqual(without.site.conditions(), [null, null]);
  });

  test("a revalidation over a real connection lets the origin answer 304: no Cache-Control: no-cache", async () => {
    const received = [];
    const server = createServer((req, res) => {
      received.push(req.headers);
      const isFresh = req.headers["if-none-match"] === '"v1"' && !/no-cache/.test(req.headers["cache-control"] ?? ""); // as Express does
      res.writeHead(isFresh ? 304 : 200, { etag: '"v1"', "cache-control": PUBLIC_60, ...(isFresh ? {} : { "content-type": "text/html" }) });
      res.end(isFresh ? undefined : pageHtml());
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const local = `http://127.0.0.1:${server.address().port}`;
      const { ask, timings } = setUp({ fetch: (url, init) => fetch(url.replace(BACKEND, local), init), cache: { maxTtlMs: 0 } });
      const { headers: { date: _, ...headers }, ...first } = await ask(); // a stored page has no Date
      assert.deepEqual(await ask(), { ...first, headers });
      assert.deepEqual(timings.map((t) => t.cache), ["miss", "revalidated"]);
      assert.deepEqual(received.map((h) => [h["if-none-match"], h["cache-control"], h.pragma]), [[undefined, undefined, undefined], ['"v1"', "max-age=0", undefined]]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("the three kinds never mix, not even while one is being fetched", async () => {
    const { ask, site, slots } = setUp();
    const asks = [{ accept: "text/html" }, { accept: "text/markdown" }, { accept: "text/markdown", userAgent: OTHER_CLIENT }];
    const [html, markdown, other] = await Promise.all(asks.map(ask));
    assert.equal(site.fetch.calls.length, 3);
    assert.match(html.headers["content-type"], /^text\/html/);
    for (const res of [markdown, other]) assert.equal(res.headers["content-type"], "text/markdown; charset=utf-8");
    assert.deepEqual(cacheCounts(slots), [[0, 1, 0, 1], [0, 1, 0, 1], [0, 1, 0, 1]]);
    assert.deepEqual(await Promise.all(asks.map(ask)), [html, markdown, other]);
    assert.equal(site.fetch.calls.length, 3);
  });

  test("a page that cannot be Markdown: compact HTML for a named reader, the original for others, neither stored", async () => {
    // Core cannot turn a page with this little text into Markdown, but still removes what a reader has no use for.
    const spy = { ...defaultCore, optimize: (request, response, paths, options) => defaultCore.optimize(request, response, paths, { ...options, markdown: false, markdownByAccept: false }) };
    const { ask, slots, timings } = setUp({ core: spy });
    for (let i = 0; i < 2; i++) assert.match((await ask({ accept: "text/markdown" })).headers["content-type"], /^text\/html/);
    const other = await ask({ accept: "text/markdown", userAgent: OTHER_CLIENT });
    assertPrivate(other, { isOriginal: true });
    assert.match(other.body, /<style>/, "the site's own page");
    assert.deepEqual(timings.map((t) => [t.cache, t.result]), [["miss", "compact"], ["miss", "compact"], ["miss", "original"]]);
    assert.deepEqual(cacheCounts(slots).map(([, , , entries]) => entries), [0, 0, 0]);
  });

  test("compact HTML never reaches a client that only asked for Markdown, whatever core returns", async () => {
    const asReader = (request) => new Request(request.url, { headers: { "user-agent": READER } });
    const custom = { ...defaultCore, optimize: (request, response, paths) => defaultCore.optimize(asReader(request), response, paths) };
    const { ask, slots } = setUp({ core: custom });
    assert.doesNotMatch((await ask()).body, /<style>/, "this core does return compact HTML");
    for (let i = 0; i < 2; i++) {
      const res = await ask({ accept: "text/markdown", userAgent: OTHER_CLIENT });
      assertPrivate(res, { isOriginal: true });
      assert.match(res.body, /<style>/, "the site's own page");
    }
    assert.equal(slots.markdownByAccept.stats().entries, 0);
  });

  test("a core without inspectRequestDelivery still keeps the kinds apart", async () => {
    const { inspectRequestDelivery: _, ...old } = defaultCore;
    const { ask, slots } = setUp({ core: old });
    await ask({ accept: "text/markdown" });
    await ask({ accept: "text/markdown", userAgent: OTHER_CLIENT });
    assert.deepEqual(cacheCounts(slots), [[0, 0, 0, 0], [0, 1, 0, 1], [0, 1, 0, 1]]);
  });

  test("no other request touches a warm cache, or is answered from it", async () => {
    let evidence = {};
    const { ask, site, slots, timings } = setUp({ getAgentEvidence: () => { if (evidence instanceof Error) throw evidence; return evidence; } });
    await ask();
    await ask({ accept: "text/markdown" });
    await ask({ accept: "text/markdown", userAgent: OTHER_CLIENT });
    const before = cacheCounts(slots);
    const crawler = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
    for (const [label, request, given] of [
      ["a browser", { userAgent: NON_READER_USER_AGENTS[0] }], ["a crawler", { userAgent: crawler, accept: "text/markdown" }], ["another client that takes HTML", { userAgent: OTHER_CLIENT }],
      ["observed only", { variant: "observe" }], ["not vetted by CloudFront", { variant: null }], ["HEAD", { method: "HEAD" }],
      ["a cookie", { cookies: ["session=abc"] }], ["a cookie header", { headers: { cookie: "session=abc" } }], ["proxy credentials", { headers: { "proxy-authorization": "Basic abc" } }],
      ["a query", { rawQueryString: "plan=team" }], ["a condition", { headers: { "if-none-match": '"v1"' } }], ["a date condition", { headers: { "if-modified-since": "Sat, 19 Dec 2026 12:00:00 GMT" } }],
      ["a range", { headers: { range: "bytes=0-10" } }], ["a framework request", { headers: { rsc: "1" } }],
      ["no-transform", { headers: { "cache-control": "no-transform" } }], ["malformed Cache-Control", { headers: { "cache-control": 'ext="x' } }],
      ["evidence against it", {}, { host: { verified: true, family: "GPTBot" } }], ["evidence that failed", { userAgent: OTHER_CLIENT, accept: "text/markdown" }, new Error("no")],
    ]) {
      evidence = given ?? {};
      const calls = site.fetch.calls.length;
      const res = await ask(request);
      assert.equal(site.fetch.calls.length, calls + 1, label);
      assert.equal(res.headers["cache-control"], "private, no-store", label);
      if (res.statusCode === 200 && res.body) assert.match(res.body, /<style>/, `${label}: the site's own page`);
      assert.equal(site.fetch.calls.at(-1).headers["if-none-match"], request.headers?.["if-none-match"], `${label}: only the client's own condition`);
      assert.deepEqual([timings.at(-1).cache, cacheCounts(slots)], ["bypass", before], label);
    }
  });

  test("only what the origin is sent can tell pages apart", async () => {
    const { ask, site, timings } = setUp({ site: createSite({ headers: { vary: "Accept, Accept-Language" } }) });
    await ask({ headers: { "accept-language": "en" } });
    await ask({ headers: { "accept-language": "de" } });
    await ask({ headers: { "accept-language": "en", "x-forwarded-host": "evil.example", "x-forwarded-for": "192.0.2.1", "x-marque-page": "a" } });
    assert.deepEqual(timings.map((t) => t.cache), ["miss", "miss", "hit"]);
    assert.doesNotMatch(JSON.stringify(site.fetch.calls.map(({ headers }) => headers)), /evil|192\.0/);
  });

  test("a client that asks not to get a stored page makes the origin confirm it", async () => {
    const { ask, site } = setUp();
    await ask();
    await ask({ headers: { "cache-control": "no-cache" } });
    await ask({ headers: { "cache-control": "max-age=0" } });
    assert.equal(site.fetch.calls.length, 3);
  });

  test("a page that the origin's headers keep from a shared cache is served and never stored", async () => {
    for (const [headers, result] of [
      [{ "cache-control": "private, max-age=60" }, "original"], [{ "cache-control": "no-store" }, "original"], [{ "cache-control": null }, "original"],
      [{ "cdn-cache-control": "no-store" }, "original"], [{ "set-cookie": "a=b" }, "original"],
      [{ vary: "Cookie" }, "compact"], [{ vary: "User-Agent" }, "compact"], [{ vary: "*" }, "compact"],
    ]) {
      const { ask, slots, timings } = setUp({ site: createSite({ headers }) });
      for (let i = 0; i < 2; i++) assertPrivate(await ask(), { isOriginal: result === "original" });
      assert.deepEqual([timings.map((t) => [t.cache, t.result]), slots.html.stats().entries], [[["miss", result], ["miss", result]], 0], JSON.stringify(headers));
    }
  });

  test("signed requests skip the cache where fetchHtmlForActions treats them differently, and only there", async () => {
    // Core serves Markdown to a signed request of a documented fetcher, and only the original to a signed named reader.
    const signed = { accept: "text/markdown", userAgent: OTHER_CLIENT, headers: { "signature-agent": SIGNED_FETCHER, signature: "sig1=:ZXhhbXBsZQ==:", "signature-input": 'sig1=("@authority");created=1797768000;keyid="k1"' } };
    for (const [options, path, expected] of [[{ actions: ACTIONS, fetchHtmlForActions: true }, "/products", "bypass"], [{ actions: ACTIONS, fetchHtmlForActions: true }, "/pricing", "miss"], [{ actions: ACTIONS }, "/products", "miss"]]) {
      const { ask, site, timings, slots } = setUp(options);
      await ask({ ...signed, path });
      assert.deepEqual([timings[0].cache, timings[0].result, timings[0].format, slots.markdownByAccept.stats().entries], [expected, "compact", "markdown", expected === "bypass" ? 0 : 1]);
      assert.equal(site.fetch.calls[0].headers.accept, "text/markdown", "asked for as it is");
      await ask({ ...signed, path, userAgent: READER });
      assert.deepEqual([timings[1].cache, timings[1].result], ["bypass", "original"]);
    }
  });

  test("fetchHtmlForActions: all who want Markdown of a page with an action share what the origin was asked for", async () => {
    const headers = { "cache-control": "public, max-age=300", etag: '"html-1"' };
    const { ask, site, slots, timings } = setUp({ site: createSite({ etag: '"html-1"', headers }), actions: ACTIONS, fetchHtmlForActions: true });
    const accepts = ["text/markdown", "text/markdown, text/html;q=0.9", "text/markdown, */*;q=0.5", `text/markdown, application/x-${"a".repeat(3000)};q=0.1`];
    const [first, ...others] = [await ask({ accept: accepts[0] }), await ask({ accept: accepts[1] }), await ask({ accept: accepts[2] })];
    assert.match(first.headers["content-type"], /^text\/markdown/);
    for (const res of others) assert.deepEqual(res, first);
    const counts = () => { const { hits, misses, entries } = slots.markdown.stats(); return { hits, misses, entries }; };
    assert.deepEqual([counts(), site.fetch.calls.map((call) => call.headers.accept)], [{ hits: 2, misses: 1, entries: 1 }, ["text/html"]]);
    assert.deepEqual(await ask({ accept: accepts[3] }), first, "nor does the length of what the viewer sent matter");
    assert.deepEqual(counts(), { hits: 3, misses: 1, entries: 1 });

    // Only Accept is replaced, only on a page with an action, and never for a signed request.
    const varied = setUp({ site: createSite({ headers: { ...headers, vary: "Accept, Accept-Language" } }), actions: ACTIONS, fetchHtmlForActions: true });
    for (const language of ["en", "de", "en"]) await varied.ask({ accept: accepts[1], headers: { "accept-language": language } });
    assert.deepEqual(varied.timings.map((t) => t.cache), ["miss", "miss", "hit"]);
    for (const accept of [accepts[0], accepts[1]]) await varied.ask({ path: "/pricing", accept });
    for (const accept of ["text/html", "text/html,application/xhtml+xml", "text/html"]) await varied.ask({ accept });
    assert.deepEqual(varied.timings.slice(3).map((t) => t.cache), ["miss", "miss", "miss", "miss", "hit"]);
    await ask({ accept: "text/markdown", userAgent: OTHER_CLIENT, headers: { "signature-agent": SIGNED_FETCHER, signature: "sig1=:ZXhhbXBsZQ==:", "signature-input": 'sig1=("@authority")' } });
    assert.deepEqual([timings.at(-1).cache, site.fetch.calls.at(-1).headers.accept, counts().misses], ["bypass", "text/markdown", 1]);
  });

  test("requests at the same time share one fetch, and are counted as if each had its own", async () => {
    const { ask, site, timings, events } = setUp({ actions: ACTIONS, metrics: true, actionIds: { [ENDPOINT]: "check_stock" } });
    const responses = await Promise.all([ask(), ask(), ask()]);
    for (const res of responses) assert.deepEqual(res, responses[0]);
    assert.equal(site.fetch.calls.length, 1);
    assert.deepEqual(timings.map((t) => t.cache).sort(), ["coalesced", "coalesced", "miss"]);
    const responsesSeen = events.filter((event) => event.schema === "marque.response.v1");
    assert.deepEqual(responsesSeen.map(({ metrics }) => metrics.processingUs === null).sort(), [false, true, true]);
    assert.equal(events.filter((event) => event.schema === "marque.action.v1").length, 3);
  });

  test("analytics say the same for a miss, a hit and a revalidation, except for the time core took", async () => {
    for (const request of [{}, { accept: "text/markdown" }]) {
      const { ask, clock, events } = setUp({ actions: ACTIONS, metrics: true, actionIds: { [ENDPOINT]: "check_stock" } });
      await ask(request);
      await ask(request);
      clock.ms += 61_000;
      await ask(request);
      assert.equal(events.length, 6);
      const [miss, action, ...later] = events.map(withoutTime);
      assert.ok(miss.metrics.processingUs >= 1);
      assert.deepEqual([miss.schema, miss.result, miss.reason, miss.metrics.format], ["marque.response.v1", "compact", "optimized", request.accept ? "markdown" : "html"]);
      assert.deepEqual([action.schema, action.action, action.stage], ["marque.action.v1", "check_stock", "exposure"]);
      const again = { ...miss, metrics: { ...miss.metrics, processingUs: null } };
      assert.deepEqual(later, [again, action, again, action]);
    }
  });

  test("an internal subrequest is no exposure, also when the cache answers it", async () => {
    const seen = [];
    const { ask, site } = setUp({ actions: ACTIONS, actionIds: { [ENDPOINT]: "check_stock" }, analytics: { onEvent: (event) => { seen.push(event.schema); }, internalHeaders: ["x-warmup"] } });
    for (let i = 0; i < 2; i++) assert.ok((await ask({ headers: { "x-warmup": "1" } })).body.includes(ENDPOINT));
    assert.deepEqual([seen, site.fetch.calls.length], [[], 1]);
    await ask();
    assert.deepEqual([seen, site.fetch.calls.length], [["marque.response.v1", "marque.action.v1"], 1]);
  });
});

describe("reserved response headers", () => {
  const RESERVED = { "x-marque": "a", "x-marque-debug": "b", "x-marque-fail-safe": "c", "x-lab": "d", "x-lab-note": "e" };
  const NEIGHBOURS = { "x-marquee": "1", "x-labels": "2", "x-content-type-options": "nosniff" };
  const reservedIn = (res) => Object.keys(res.headers).filter((name) => /^x-(marque|lab)(-|$)/.test(name));

  test("an origin's own never reach a rewritten page: fetched, cached, confirmed or without a cache", async () => {
    const site = createSite({ headers: { ...RESERVED, ...NEIGHBOURS } });
    for (const cache of [false, {}]) {
      for (const request of [{}, { accept: "text/markdown" }, { accept: "text/markdown", userAgent: OTHER_CLIENT }]) {
        const { ask, clock, timings } = setUp({ site, cache });
        const answers = [await ask(request), await ask(request)];
        clock.ms += 61_000;
        answers.push(await ask(request));
        assert.deepEqual(timings.map((t) => [t.result, t.cache]), (cache === false ? ["off", "off", "off"] : ["miss", "hit", "revalidated"]).map((from) => ["compact", from]));
        for (const res of answers) assert.deepEqual([reservedIn(res), res.headers["x-content-type-options"]], [[], "nosniff"]);
        assert.deepEqual([answers[0].headers["x-marquee"], answers[0].headers["x-labels"]], ["1", "2"], "only whole names and prefixes are reserved");
      }
    }
  });

  test("a page that is passed on keeps every header of the origin, and a fail-safe keeps its reason", async () => {
    const site = createSite({ headers: { ...RESERVED, ...NEIGHBOURS } });
    for (const cache of [false, {}]) {
      const { ask, timings } = setUp({ site, cache });
      const res = await ask({ userAgent: NON_READER_USER_AGENTS[0] });
      assert.equal(timings[0].result, "original");
      for (const [name, value] of Object.entries({ ...RESERVED, ...NEIGHBOURS })) assert.equal(res.headers[name], value, name);
      const failing = setUp({ cache, fetch: async () => { throw new TypeError("fetch failed"); } });
      assert.equal((await failing.ask()).headers["x-marque-fail-safe"], "upstream-error");
      assert.equal((await failing.ask({ path: "/other" })).headers["x-marque-fail-safe"], "path-not-enrolled");
    }
  });
});

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

describe("failures with the cache on", () => {
  const failSafe = (res) => [res.statusCode, res.headers["x-marque-fail-safe"], res.headers["cache-control"]];
  const actionsOn = { actions: ACTIONS, actionIds: { [ENDPOINT]: "check_stock" } };
  /** Late rejections have had their chance to go unhandled, which would fail the test. */
  const settle = () => new Promise((resolve) => { setTimeout(resolve, 60); });

  test("a 304 that nobody asked for is the upstream error it is, and without a cache still the origin's own answer", async () => {
    const notModified = (cacheControl) => new Response(null, { status: 304, headers: { etag: '"v1"', "cache-control": cacheControl, "cdn-cache-control": "max-age=600", "x-marque-fail-safe": "CANARY" } });
    const assertUpstreamError = ({ ask, slots, timings, events }, res) => {
      assert.deepEqual([...failSafe(res), res.headers["x-content-type-options"], res.body], [502, "upstream-error", "private, no-store", "nosniff", "Bad Gateway"]);
      assert.deepEqual(events.map((event) => [event.schema, event.result, event.reason]).at(-1), ["marque.response.v1", "error", "upstream_error"]);
      assert.deepEqual([timings.at(-1).result, timings.at(-1).format, timings.at(-1).originStatus, timings.at(-1).preloaded], ["error", null, 304, false]);
      assert.equal(slots.html.stats().entries, 0);
    };
    for (const cacheControl of [PUBLIC_60, "no-store", "private"]) {
      const env = setUp({ ...actionsOn, fetch: async () => notModified(cacheControl) });
      assertUpstreamError(env, await env.ask());
      assert.equal(env.events.length, 1, "and no exposure");
    }

    // The origin keeps answering 304 after one that the cache could not use.
    let isStuck = false;
    const site = createSite();
    const env = setUp({ ...actionsOn, fetch: async (url, init) => (isStuck ? notModified("no-store") : site.fetch(url, init)) });
    await env.ask();
    env.clock.ms += 61_000;
    isStuck = true;
    assertUpstreamError(env, await env.ask());
    assert.equal(env.timings.at(-1).originFetches, 2);

    const direct = setUp({ cache: false, fetch: async () => notModified(PUBLIC_60) });
    const res = await direct.ask();
    assert.deepEqual([res.statusCode, res.headers.etag, res.headers["x-marque-fail-safe"], direct.events[0].result, direct.timings[0].originStatus], [304, '"v1"', "CANARY", "original", 304]);
    const observed = setUp({ fetch: async () => notModified(PUBLIC_60) });
    assert.equal((await observed.ask({ headers: { "if-none-match": '"v1"' } })).statusCode, 304, "nor does the cache touch a request that it does not handle");
  });

  test("an origin that hangs, before its headers or in its body, is a 504, and the next request is served", async () => {
    const hanging = {
      headers: () => new Promise(() => {}),
      "rejecting late": () => new Promise((_, reject) => { setTimeout(reject, 45, new Error("late")); }),
      "answering late": () => new Promise((resolve) => { setTimeout(resolve, 45, new Response(pageHtml(), { headers: { "content-type": "text/html" } })); }),
      body: () => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { headers: { "content-type": "text/html", "cache-control": PUBLIC_60, etag: '"v1"' } }),
    };
    for (const [label, answer] of Object.entries(hanging)) {
      const site = createSite();
      let isHanging = true;
      const { ask, timings, events, slots } = setUp({ ...actionsOn, fetch: (url, init) => (isHanging ? answer() : site.fetch(url, init)), timeoutMs: 25 });
      assert.deepEqual(failSafe(await ask()), [504, "upstream-timeout", "private, no-store"], label);
      await settle();
      assert.deepEqual([timings[0].result, timings[0].cache, timings[0].bodyReadUs, events.map((event) => [event.schema, event.reason])], ["error", "miss", null, [["marque.response.v1", "upstream_timeout"]]], label);
      isHanging = false;
      assert.equal((await ask()).statusCode, 200, label);
      assert.equal(slots.html.stats().entries, 1, label);
    }
  });

  test("a store or a core that hangs is bounded by the same timeout", async () => {
    const never = () => new Promise(() => {});
    const store = { getUrl: never, put: never, invalidateUrl: never, invalidatePath: never, clear: never };
    const slowStore = setUp({ cache: { store, storeTimeoutMs: 30_000 }, timeoutMs: 25 });
    assert.deepEqual(failSafe(await slowStore.ask()), [504, "upstream-timeout", "private, no-store"]);
    const errors = [];
    const givenUp = setUp({ cache: { store, storeTimeoutMs: 5, onStoreError: (error) => { errors.push(error); } } });
    assert.equal((await givenUp.ask()).statusCode, 200, "a store that only costs time is given up on first");
    assert.ok(errors.length > 0);
    const slowCore = setUp({ core: { ...defaultCore, optimize: never }, timeoutMs: 25 });
    assert.deepEqual(failSafe(await slowCore.ask()), [504, "upstream-timeout", "private, no-store"]);
    await settle();
  });

  test("a page over maxResponseBytes is a 502 at once by its Content-Length, on a miss and on a revalidation", async () => {
    let isLarge = false;
    let cancelled = 0;
    const site = createSite();
    const fetch = async (url, init) => (isLarge
      ? new Response(new ReadableStream({ cancel() { cancelled++; } }), { headers: { "content-type": "text/html", "content-length": "70000", "cache-control": PUBLIC_60 } })
      : site.fetch(url, init));
    const { ask, slots } = setUp({ fetch, cache: { maxTtlMs: 0 }, maxResponseBytes: 65_536 });
    await ask();
    isLarge = true;
    for (const path of ["/products", "/pricing"]) assert.deepEqual(failSafe(await ask({ path })), [502, "response-too-large", "private, no-store"], path);
    assert.equal(cancelled, 2);
    isLarge = false;
    assert.equal((await ask()).statusCode, 200);
    assert.equal(slots.html.stats().entries, 1);
  });

  test("an origin error is not hidden behind an old page, and a core error gives the original", async () => {
    let status = 200;
    const site = createSite();
    const { ask, clock } = setUp({ fetch: async (url, init) => (status === 200 ? site.fetch(url, init) : status === 0 ? Promise.reject(new TypeError("fetch failed")) : new Response("Unavailable", { status })) });
    await ask();
    clock.ms += 61_000;
    status = 503;
    assert.deepEqual([(await ask()).statusCode, (await ask()).body], [503, "Unavailable"]);
    status = 0;
    assert.deepEqual(failSafe(await ask()), [502, "upstream-error", "private, no-store"]);

    const broken = setUp({ core: { ...defaultCore, optimize: async () => { throw new Error("CANARY"); } } });
    const res = await broken.ask();
    assertPrivate(res, { isOriginal: true });
    assert.match(res.body, /<style>/);
    assert.deepEqual([broken.events[0].reason, broken.slots.html.stats().entries], ["runtime_error", 0]);
  });
});

// ---------------------------------------------------------------------------
// Preload
// ---------------------------------------------------------------------------

/** What a site often sends: no charset, revalidation each time, and a Link header of its own. */
const SITE_HEADERS = {
  "content-type": "text/html", "cache-control": "public, max-age=0, must-revalidate", vary: "Accept-Encoding, Accept", etag: '"abc123"',
  link: '<https://cdn.aster.example>; rel="preconnect"', "x-robots-tag": "noarchive", "x-content-type-options": "nosniff",
};
/** And in its 304: neither Link, X-Robots-Tag nor Content-Type. */
const CONFIRMED = Object.fromEntries(["etag", "cache-control", "vary", "x-content-type-options"].map((name) => [name, SITE_HEADERS[name]]));
/** A page that says itself what Marque moves into the headers of its Markdown. */
const SITE_HTML = pageHtml().replace("</head>", `<link rel="canonical" href="${SITE}/products"><meta name="robots" content="max-snippet:50"></head>`);
const REQUESTS = { html: {}, markdown: { accept: "text/markdown" }, "markdown-by-accept": { accept: "text/markdown", userAgent: OTHER_CLIENT } };

const snapshotsOf = (over = {}, paths = ["/products"]) => ({
  schema: SNAPSHOT_SCHEMA, capturedAt: "2026-12-20T12:00:00Z",
  entries: paths.flatMap((path) => ["text/html", "text/markdown"].map((accept) => ({ path, accept, headers: SITE_HEADERS, body: SITE_HTML, ...over }))),
});
function preloadInput(over = {}) {
  const { paths: publicPaths, ...settings } = HANDLER_OPTIONS;
  return { ...settings, publicPaths, routes: ["/products"], actions: ACTIONS, snapshots: snapshotsOf(), quiet: true, ...over };
}
const siteOfPreload = (over = {}) => createSite({ etag: SITE_HEADERS.etag, headers: SITE_HEADERS, html: SITE_HTML, confirm: CONFIRMED, ...over });

/** The artifact after `change`, with its digests made to match again, and the pages' scope too with `rescoped`. */
function changed(artifact, change, { rescoped = false } = {}) {
  const copy = structuredClone(artifact);
  change(copy);
  if (rescoped) for (const { payload } of copy.entries) payload.scope.version = createHash("sha256").update(canonicalJson(copy.binding)).digest("hex");
  for (const entry of copy.entries) entry.payloadSha256 = hashPreloadPayload(entry.payload);
  copy.integrity.digest = hashPreloadArtifact(copy);
  return copy;
}

describe("serving from a preload", () => {
  const { artifact } = lazyArtifact();
  function lazyArtifact() {
    let made = null;
    return { artifact: async () => (made ??= generateAwsPreload(preloadInput())).then((result) => result.artifact) };
  }
  /** A handler that starts from the artifact, or from `preload`, an hour after its capture. */
  async function start({ preload, site = siteOfPreload(), cache = {}, ...options } = {}) {
    const statuses = [];
    const env = setUp({
      site, clock: { ms: T0 + 3_600_000 }, actions: ACTIONS, actionIds: { [ENDPOINT]: "check_stock" },
      cache: { preload: preload ?? await artifact(), onPreloadStatus: (status) => { statuses.push(status); }, ...cache }, ...options,
    });
    return Object.assign(env, { statuses }); // a copy would not keep the getter
  }
  /** Artifacts that pass every check up front, and of which the cache then uses nothing. */
  async function unusable() {
    const expired = (await generateAwsPreload(preloadInput({ maxStaleRevalidateMs: 60_000 }))).artifact;
    return { expired, refused: changed(await artifact(), (a) => { a.entries[0].payload.entries[0].etag = "no-quotes"; }) };
  }

  test("a minimal 304 is enough for the first answer of each kind, with the live page's headers and its actions", async () => {
    const { ask, site, timings, events, statuses } = await start();
    const live = setUp({ site: siteOfPreload(), cache: false, actions: ACTIONS });
    for (const [kind, request] of Object.entries(REQUESTS)) {
      const res = await ask(request);
      assert.deepEqual(res, await live.ask(request), kind);
      assert.ok(res.body.includes(ENDPOINT), kind);
      assertPrivate(res);
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      if (kind === "html") assert.equal(res.headers.link, SITE_HEADERS.link);
      else {
        assert.equal(res.headers.link, `${SITE_HEADERS.link}, <${SITE}/products>; rel="canonical"`);
        assert.match(res.headers["x-robots-tag"], /noarchive.*max-snippet:50/);
      }
    }
    assert.deepEqual(site.conditions(), ['"abc123"', '"abc123"', '"abc123"']);
    assert.deepEqual(timings.map((t) => [t.cache, t.preloaded, t.format, t.originStatus, t.originFetches]), [
      ["revalidated", true, "html", 304, 1], ["revalidated", true, "markdown", 304, 1], ["revalidated", true, "markdown", 304, 1],
    ]);
    // Only named readers are counted as responses, but every exposure is.
    assert.deepEqual(events.filter((event) => event.schema === "marque.action.v1").map((event) => [event.action, event.format]), [["check_stock", "html"], ["check_stock", "markdown"], ["check_stock", "markdown"]]);
    assert.deepEqual(statuses, [{ status: "loaded", imported: 3, skipped: 0 }]);
    assert.ok(Object.isFrozen(statuses[0]));
    await ask();
    assert.deepEqual([timings.at(-1).cache, timings.at(-1).preloaded], ["revalidated", false], "from the second use on it is a cached page like any other");
  });

  test("a 304 with another Link or X-Robots-Tag than the Markdown was made from fetches the page again", async () => {
    for (const other of [{ link: '<https://cdn2.aster.example>; rel="preconnect"' }, { link: SITE_HEADERS.link }, { "x-robots-tag": "noindex" }]) {
      for (const kind of ["markdown", "markdown-by-accept"]) {
        const { ask, site, timings } = await start({ site: siteOfPreload({ confirm: { ...CONFIRMED, ...other } }) });
        const res = await ask(REQUESTS[kind]);
        assert.deepEqual(res, await setUp({ site: siteOfPreload(), cache: false, actions: ACTIONS }).ask(REQUESTS[kind]));
        assert.deepEqual(site.conditions(), ['"abc123"', null], JSON.stringify(other));
        assert.deepEqual([timings[0].cache, timings[0].preloaded, timings[0].originStatus, timings[0].originFetches], ["miss", false, 200, 2]);
      }
    }
  });

  test("a page that changed since is fetched in the same request, and the old one is never seen", async () => {
    for (const request of Object.values(REQUESTS)) {
      const { ask, site, timings } = await start({ site: siteOfPreload({ etag: '"new"', headers: { ...SITE_HEADERS, etag: '"new"' }, html: SITE_HTML.replaceAll("Standing desk", "Task chair") }) });
      const res = await ask(request);
      assert.match(res.body, /Task chair/);
      assert.doesNotMatch(res.body, /Standing desk/);
      assert.deepEqual([site.conditions(), timings[0].cache, timings[0].preloaded], [['"abc123"'], "miss", false]);
    }
  });

  test("an origin that is down is not hidden behind a preload", async () => {
    const { ask } = await start({ fetch: async () => { throw new TypeError("fetch failed"); } });
    assert.equal((await ask()).statusCode, 502);
  });

  test("a page for named readers only is not one for other clients, and the other way round", async () => {
    for (const [representation, request, others] of [["markdown", REQUESTS.markdown, REQUESTS["markdown-by-accept"]], ["markdown-by-accept", REQUESTS["markdown-by-accept"], REQUESTS.markdown], ["html", REQUESTS.html, REQUESTS.markdown]]) {
      const { artifact: one } = await generateAwsPreload(preloadInput({ representations: [representation] }));
      const { ask, site } = await start({ preload: one });
      await ask(others);
      await ask(request);
      assert.deepEqual(site.conditions(), [null, '"abc123"'], representation);
    }
  });

  test("the first requests at the same time wait for the import, and share one 304 unless the page is never fresh", async () => {
    for (const [cacheControl, conditions, answers] of [[PUBLIC_60, 1, ["coalesced", "coalesced", "revalidated"]], ["public, no-cache", 3, ["revalidated", "revalidated", "revalidated"]]]) {
      const headers = { ...SITE_HEADERS, "cache-control": cacheControl };
      const { artifact: preload } = await generateAwsPreload(preloadInput({ snapshots: snapshotsOf({ headers }) }));
      const { ask, site, timings } = await start({ preload, site: siteOfPreload({ headers, confirm: { ...CONFIRMED, "cache-control": cacheControl } }) });
      const [first, ...others] = await Promise.all([ask(), ask(), ask()]);
      for (const res of others) assert.deepEqual(res, first);
      assert.ok(site.conditions().length <= conditions && site.conditions().every((etag) => etag === '"abc123"'), "never a whole page");
      if (cacheControl === PUBLIC_60) assert.deepEqual(timings.map((t) => t.cache).sort(), answers);
    }
  });

  test("pages are kept for a week after the capture by default, or for the configured time", async () => {
    const DAY = 86_400_000;
    for (const [age, cache, status] of [[7 * DAY, {}, "loaded"], [7 * DAY + 1, {}, "expired"], [2 * DAY + 1, { maxStaleRevalidateMs: 2 * DAY }, "expired"], [8 * DAY, { maxStaleRevalidateMs: 30 * DAY }, "expired"]]) {
      const { ask, ready, site, statuses } = await start({ clock: { ms: T0 + age }, cache });
      await ready;
      assert.deepEqual([statuses[0].status, statuses[0].imported + statuses[0].skipped], [status, 3], String(age));
      assert.equal((await ask()).statusCode, 200);
      assert.deepEqual(site.conditions(), [status === "loaded" ? '"abc123"' : null]);
    }
    // Made to be kept for longer, and allowed to be.
    const { artifact: longer } = await generateAwsPreload(preloadInput({ maxStaleRevalidateMs: 30 * DAY }));
    const { ready, statuses } = await start({ preload: longer, clock: { ms: T0 + 8 * DAY }, cache: { maxStaleRevalidateMs: 30 * DAY } });
    await ready;
    assert.equal(statuses[0].status, "loaded");
  });

  test("anything wrong with an artifact refuses all of it before the cache is touched, and pages are served live", async () => {
    const good = await artifact();
    const damaged = (change) => { const copy = structuredClone(good); change(copy); return copy; };
    for (const [reason, preload, options] of [
      ["invalid_artifact", {}], ["invalid_artifact", changed(good, (a) => { a.schema = "marque.cache.preload.v1"; })], ["invalid_artifact", changed(good, (a) => { a.entries[1].representation = "toString"; })],
      ["integrity_mismatch", damaged((a) => { a.entries[2].payload.entries[0].bodyBase64 = "Q0FOQVJZ"; })], ["integrity_mismatch", damaged((a) => { a.integrity.digest = a.integrity.digest.toUpperCase(); })],
      ["integrity_mismatch", damaged((a) => { a.binding.userVersion = "2"; })],
      ["binding_mismatch", good, { actions: [] }], ["binding_mismatch", good, { originBaseUrl: "https://other.aster.example" }], ["binding_mismatch", good, { cache: { version: "2" } }],
      ["binding_mismatch", changed(good, (a) => { a.binding.buildFingerprint = "0".repeat(64); })], ["binding_mismatch", changed(good, (a) => { a.binding.extra = "CANARY"; })],
      ["scope_mismatch", good, { cache: { namespace: "blue" } }],
    ]) {
      const env = await start({ preload, ...options });
      const { ready, statuses, ask, site } = env;
      await ready;
      assert.deepEqual(statuses, [{ status: "rejected", reason }], reason);
      for (const cache of Object.values(env.slots)) assert.deepEqual([cache.stats().entries, cache.stats().invalidated], [0, 0], reason);
      assert.equal((await ask()).statusCode, 200);
      assert.deepEqual(site.conditions(), [null]);
    }
  });

  test("expired pages are only kept for a week with a preload that gave the cache a page", async () => {
    const good = await artifact();
    const { expired, refused } = await unusable();
    const headers = { ...SITE_HEADERS, "cache-control": PUBLIC_60, etag: '"live"' };
    const HOUR = 3_600_000;
    const damaged = structuredClone(good);
    damaged.integrity.digest = "0".repeat(64);
    for (const [label, preload, cache, became, kept] of [
      ["good", good, {}, "loaded", true], ["none", null, {}, undefined, false], ["damaged", damaged, {}, "integrity_mismatch", false], ["empty", {}, {}, "invalid_artifact", false],
      ["other settings", changed(good, (a) => { a.binding.origin = "https://other.aster.example"; }), {}, "binding_mismatch", false], ["other namespace", good, { namespace: "blue" }, "scope_mismatch", false],
      ["refused by the cache", refused, {}, "invalid_entry", false], ["expired", expired, {}, "expired", false],
      // The operator's own limit applies whatever became of the preload.
      ["damaged", damaged, { maxStaleRevalidateMs: 5 * HOUR }, "integrity_mismatch", true], ["refused by the cache", refused, { maxStaleRevalidateMs: 5 * HOUR }, "invalid_entry", true],
      ["expired", expired, { maxStaleRevalidateMs: 5 * HOUR }, "expired", true], ["good", good, { maxStaleRevalidateMs: 0 }, "expired", false],
    ]) {
      const statuses = [];
      const { ask, clock, site } = setUp({ site: siteOfPreload({ etag: headers.etag, headers, confirm: headers }), actions: ACTIONS, clock: { ms: T0 + HOUR }, cache: { preload, onPreloadStatus: (status) => { statuses.push(status); }, ...cache } });
      await ask({ path: "/pricing" }); // a page that no preload has
      clock.ms += 2 * HOUR;
      await ask({ path: "/pricing" });
      assert.equal(statuses[0]?.reason ?? statuses[0]?.status, became, label);
      assert.deepEqual(site.conditions(), [null, kept ? '"live"' : null], JSON.stringify([label, cache]));
    }
  });

  test("a handler has one set of caches for good, null while the import decides which, and the hook sees that one", async () => {
    const good = await artifact();
    const { expired, refused } = await unusable();
    const DAY = 86_400_000;
    for (const [label, preload, cache, isImmediate, status] of [
      ["good", good, {}, false, "loaded"], ["refused by the cache", refused, {}, false, "rejected"], ["expired", expired, {}, false, "expired"],
      ["refused up front", {}, {}, true, "rejected"], ["own limit", good, { maxStaleRevalidateMs: DAY }, true, "loaded"], ["refused, own limit", refused, { maxStaleRevalidateMs: DAY }, true, "rejected"],
    ]) {
      const seen = [];
      const env = await start({ preload, cache: { onPreloadStatus: (result) => { seen.push([result.status, env.slots]); }, ...cache } });
      const before = env.slots;
      const early = env.ask(); // does not wait for `ready` by itself
      await env.ready;
      const { slots } = env;
      assert.ok(Object.isFrozen(slots), label);
      assert.equal(before, isImmediate ? slots : null, label);
      assert.deepEqual(seen.map(([became]) => became), [status], label);
      assert.equal(seen[0][1], slots, label);
      assert.equal((await early).statusCode, 200);
      await env.ask();
      assert.equal(env.slots, slots, label);
      assert.deepEqual([slots.html.stats().entries, env.timings.map((t) => t.cache)], [1, status === "loaded" ? ["revalidated", "revalidated"] : ["miss", "revalidated"]], label);
    }
    for (const bad of [{ maxEntries: 0 }, { typo: 1 }]) {
      assert.throws(() => setUp({ actions: ACTIONS, cache: { preload: good, ...bad } }), { name: "TypeError" }, "an option that is wrong is still refused at once");
    }
  });

  test("a page that is no longer enrolled refuses the artifact", async () => {
    const { artifact: plain } = await generateAwsPreload(preloadInput({ actions: undefined }));
    const { ready, statuses } = await start({ preload: plain, paths: ["/pricing"], actions: undefined });
    await ready;
    assert.deepEqual(statuses, [{ status: "rejected", reason: "path_not_enrolled" }]);
  });

  test("an entry that only the cache can refuse takes back the pages imported before it, and no others", async () => {
    const good = await artifact();
    assert.deepEqual(good.entries.map((entry) => entry.representation), ["html", "markdown", "markdown-by-accept"]);
    for (const [change, reason] of [[(entry) => { entry.etag = "no quotes"; }, "invalid_entry"], [(entry) => { entry.responseTimeMs = T0 + 9e9; }, "invalid_artifact"], [(entry) => { entry.bodyBase64 = "?"; }, "invalid_entry"]]) {
      // With a limit of the operator's own the caches are kept and the page is removed, and otherwise they are new.
      for (const [cache, invalidated] of [[{}, 0], [{ maxStaleRevalidateMs: 604_800_000 }, 1]]) {
        const env = await start({ preload: changed(good, (a) => { change(a.entries[1].payload.entries[0]); }), cache });
        const { ready, statuses, ask, timings } = env;
        await ready;
        assert.deepEqual(statuses, [{ status: "rejected", reason }]);
        assert.deepEqual(Object.values(env.slots).map((slot) => [slot.stats().entries, slot.stats().invalidated]), [[0, invalidated], [0, 0], [0, 0]]);
        await ask();
        assert.deepEqual([timings[0].cache, timings[0].preloaded], ["miss", false]);
      }
    }
  });

  test("hooks and writers that fail change nothing, and a refusal is only logged with the timing log on", async (t) => {
    const logged = [];
    t.mock.method(console, "error", (line) => { logged.push(line); throw new Error("CANARY"); });
    const good = await artifact();
    const bad = changed(good, (a) => { a.binding.markdown = false; });
    const throwing = () => { throw new Error("CANARY"); };
    for (const hook of [throwing, async () => throwing(), () => ({ get then() { return throwing(); } })]) {
      for (const [preload, options, lines] of [[good, {}, 0], [bad, {}, 0], [bad, { timingJsonLog: true }, 1], [bad, { timingJsonLog: true, timingSampleRate: 0 }, 0]]) {
        logged.length = 0;
        const { ask, ready } = await start({ preload, cache: { onPreloadStatus: hook }, onTiming: hook, writeLine: hook, ...options });
        await ready;
        assert.equal((await ask()).statusCode, 200);
        assert.deepEqual(logged, Array(lines).fill('{"source":"marque-aws-reader","level":"warn","code":"preload_rejected","reason":"binding_mismatch"}'));
      }
    }
  });

  test("a page of a kind that the binding has no cache for is refused before any import, even when all else agrees", async () => {
    const only = async (representation) => (await generateAwsPreload(preloadInput({ representations: [representation] }))).artifact;
    for (const [representation, change, expected] of [
      ["markdown", { markdown: false, markdownByAccept: false }, "representation_mismatch"], ["markdown-by-accept", { markdown: false, markdownByAccept: false }, "representation_mismatch"],
      ["markdown-by-accept", { markdownByAccept: false }, "representation_mismatch"],
      ["markdown-by-accept", { markdown: false }, "representation_mismatch"], ["markdown", { markdown: "true" }, "representation_mismatch"], // no handler has these settings
      ["markdown", { markdownByAccept: false }, null], ["html", { markdown: false, markdownByAccept: false }, null],
    ]) {
      const artifact = changed(await only(representation), (a) => { Object.assign(a.binding, change); }, { rescoped: true });
      const { ok, reason = null } = validatePreloadArtifact(artifact, artifact.binding, { paths: PATHS });
      assert.deepEqual([ok, reason], [expected === null, expected], `${representation} ${JSON.stringify(change)}`);
      if ("markdown" in change && !("markdownByAccept" in change)) continue;
      const { ready, statuses } = await start({ preload: artifact, ...change });
      await ready;
      assert.deepEqual(statuses.map(({ status, reason: why = null }) => [status, why]), [[expected === null ? "loaded" : "rejected", expected]]);
    }
  });

  test("every page must be in the namespace of its own kind, all under one name, and in this handler's", async () => {
    const good = await artifact();
    const { binding } = good;
    const verdict = (preload, options) => { const { ok, reason = null } = validatePreloadArtifact(preload, binding, { paths: PATHS, ...options }); return ok || reason; };
    const renamed = (rename) => changed(good, (a) => { a.entries.forEach((entry, i) => { entry.payload.scope.namespace = rename(entry.representation, i); }); });
    assert.equal(verdict(good), true);
    assert.equal(verdict(renamed((kind) => `blue:${kind}`)), true, "one other name is for the runtime to compare");
    assert.equal(verdict(renamed((kind) => `${"n".repeat(44)}:${kind}`)), true);
    const bad = {
      "another kind's": (kind) => `aws:${kind === "html" ? "markdown" : "html"}`, "no kind": () => "aws", "no name": (kind) => `:${kind}`, "only a kind": (kind) => kind,
      "more than one name": (kind, i) => `${i === 1 ? "blue" : "aws"}:${kind}`, "a name that is too long": (kind) => `${"n".repeat(45)}:${kind}`, "a name with a space": (kind) => `a b:${kind}`,
      "a number": () => 5, "nothing": () => undefined, "null": () => null, "a list": (kind) => [`aws:${kind}`],
    };
    for (const [label, rename] of Object.entries(bad)) assert.equal(verdict(renamed(rename)), "scope_mismatch", label);
    assert.equal(verdict(changed(good, (a) => { delete a.entries[0].payload.scope; })), "scope_mismatch");

    const { namespaces } = computeAwsCacheBinding(validateLambdaUrlConfig({ ...HANDLER_OPTIONS, actions: ACTIONS }), { namespace: "blue" });
    assert.equal(verdict(good, { namespaces }), "scope_mismatch");
    assert.equal(verdict(renamed((kind) => `blue:${kind}`), { namespaces }), true);
    for (const [preload, namespace, expected] of [[good, "blue", "scope_mismatch"], [renamed((kind) => `blue:${kind}`), undefined, "scope_mismatch"], [renamed((kind) => `blue:${kind}`), "blue", null]]) {
      const env = await start({ preload, cache: { namespace } });
      await env.ready;
      const { statuses, slots } = env;
      assert.deepEqual([statuses[0].reason ?? null, slots.html.stats().entries, slots.html.stats().invalidated], [expected, expected === null ? 1 : 0, 0]);
    }
  });

  test("a binding with a field too many or too few is refused, by a build too, also when the field says nothing", async () => {
    const good = await artifact();
    const { binding } = good;
    const partial = Object.fromEntries(["buildFingerprint", "actionsSha256", "markdownByAccept", "userVersion"].map((name) => [name, binding[name]])); // what a build can compare
    const outDir = join(tempDir(), "dist");
    const build = (preload) => buildAwsPackage({ quiet: true, outDir, publicPaths: PATHS, actions: ACTIONS, markdownByAccept: true, preload });
    const cases = [
      ...[null, "bogus", false, undefined].map((value) => ["extra", (b) => { b.extra = value; }]), ["constructor", (b) => { b.constructor = null; }], ["CANARY", (b) => { b.CANARY = null; }],
      ...Object.keys(binding).flatMap((name) => [[name, (b) => { delete b[name]; }], [name, (b) => { b[name] = undefined; }]]),
    ];
    for (const [field, change] of cases) {
      // All digests and scopes agree with the changed binding, so that nothing else can refuse it.
      const preload = changed(good, (a) => { change(a.binding); }, { rescoped: true });
      for (const [expected, isPartial] of [[binding, false], [partial, true]]) {
        assert.deepEqual(validatePreloadArtifact(preload, expected, { paths: PATHS, isPartial }), { ok: false, reason: "binding_mismatch", field }, `${field} ${change}`);
      }
      await assert.rejects(build(preload), (error) => {
        assert.match(error.message, /^the preload cannot be bundled: .*binding_mismatch.*scripts\/preload\.mjs$/, field);
        assert.doesNotMatch(error.message, /CANARY|native code/);
        return true;
      });
      const { ready, statuses } = await start({ preload });
      await ready;
      assert.deepEqual(statuses, [{ status: "rejected", reason: "binding_mismatch" }], field);
    }
    assert.ok(!existsSync(outDir), "refused before anything is written");
    assert.deepEqual([validatePreloadArtifact(good, binding).ok, validatePreloadArtifact(good, partial, { isPartial: true }).ok], [true, true]);
    // A build still says which of its own settings the file does not match.
    const { artifact: versioned } = await generateAwsPreload(preloadInput({ cacheVersion: "7" }));
    await assert.rejects(build(versioned), /it was made with --cache-version, which the built Lambda does not have, or was changed since \(binding_mismatch\)\./);
  });

  test("validatePreloadArtifact never throws, and never accepts more bytes than allowed", async () => {
    const good = await artifact();
    const { binding } = good;
    assert.deepEqual(validatePreloadArtifact(good, binding, { paths: PATHS }).routes, ["/products"]);
    assert.deepEqual(validatePreloadArtifact(good, binding, { paths: PATHS, maxBytes: 1000 }), { ok: false, reason: "too_large" });
    const deep = JSON.parse("[".repeat(5000) + "]".repeat(5000));
    for (const bad of [null, 1, "a", [], new Proxy({}, { get() { throw new Error("CANARY"); }, getPrototypeOf: () => Object.prototype }), { ...good, binding: { deep } }]) {
      assert.equal(validatePreloadArtifact(bad, binding).ok, false);
    }
  });
});

describe("readBoundedFileSync", () => {
  test("reads a whole file up to the limit, and refuses a larger one, a directory, a FIFO and a missing file", () => {
    const dir = tempDir();
    const file = join(dir, "file");
    const bytes = Buffer.from(Array.from({ length: 600_000 }, (_, i) => i % 251));
    writeFileSync(file, bytes);
    for (const at of [file, pathToFileURL(file)]) assert.ok(readBoundedFileSync(at, bytes.length).equals(bytes));
    assert.throws(() => readBoundedFileSync(file, bytes.length - 1), FileTooLargeError);
    writeFileSync(file, "");
    assert.equal(readBoundedFileSync(file, 0).length, 0);
    assert.throws(() => readBoundedFileSync(dir, 100), (error) => /ENOTFILE|EISDIR/.test(error.code));
    assert.throws(() => readBoundedFileSync(join(dir, "missing"), 100), { code: "ENOENT" });
    const fifo = join(dir, "fifo");
    assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
    assert.throws(() => readBoundedFileSync(fifo, 100), { code: "ENOTFILE" }); // it would wait for a writer
  });

  test("a file that is too large is not read at all, and one that grows no further than one byte past the limit", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "large"), "");
    truncateSync(join(dir, "large"), 8 * 2 ** 30); // sparse
    writeFileSync(join(dir, "growing"), "x".repeat(1_000_000));
    const out = inFreshProcess(`
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { readSync, fstatSync, closeSync } = fs;
      let read = 0;
      let closed = 0;
      let isGrowing = false;
      fs.readSync = (...args) => { const count = readSync(...args); read += count; return count; };
      fs.closeSync = (fd) => { closed++; return closeSync(fd); };
      fs.fstatSync = (fd) => { const stat = fstatSync(fd); if (isGrowing) stat.size = 10; return stat; };
      syncBuiltinESMExports();
      const { readBoundedFileSync } = await import(${HANDLER_URL});
      const attempt = (file, max) => { read = closed = 0; try { readBoundedFileSync(file, max); return "read"; } catch (error) { return [error.name, read, closed]; } };
      const large = attempt(${JSON.stringify(join(dir, "large"))}, ${MAX_PRELOAD_FILE_BYTES});
      isGrowing = true;
      result = { large, growing: attempt(${JSON.stringify(join(dir, "growing"))}, 5000) };`);
    assert.deepEqual(out, { large: ["FileTooLargeError", 0, 1], growing: ["FileTooLargeError", 5001, 1] });
  });
});

// ---------------------------------------------------------------------------
// The generator
// ---------------------------------------------------------------------------

describe("generateAwsPreload", () => {
  test("offline and the same every time: no global fetch, no clock, whatever the order of the input", async (t) => {
    t.mock.method(globalThis, "fetch", () => assert.fail("the network"));
    const input = () => preloadInput({ routes: PATHS, snapshots: snapshotsOf({}, PATHS), acceptLanguage: ["en", null] });
    const first = await generateAwsPreload(input());
    t.mock.method(Date, "now", () => 0);
    const shuffled = input();
    shuffled.routes = [...PATHS].reverse();
    shuffled.acceptLanguage = [null, "en", "en"];
    shuffled.representations = ["markdown-by-accept", "html", "markdown"];
    shuffled.snapshots.entries.reverse();
    const second = await generateAwsPreload(shuffled);
    assert.equal(JSON.stringify(second), JSON.stringify(first));
    const { artifact, summary } = first;
    assert.deepEqual(Object.keys(artifact), ["schema", "generatedAt", "binding", "entries", "integrity"]);
    assert.deepEqual([artifact.schema, artifact.generatedAt], [PRELOAD_SCHEMA, "2026-12-20T12:00:00.000Z"]);
    assert.deepEqual(artifact.entries.map((entry) => [entry.path, entry.representation]), PATHS.flatMap((path) => Object.keys(REQUESTS).map((kind) => [path, kind])));
    assert.deepEqual([summary.entries, summary.routes, summary.representations], [6, PATHS, Object.keys(REQUESTS)]);
    assert.doesNotMatch(JSON.stringify(artifact.binding), /capturedAt|\/Users|\/home/);
  });

  test("a page with a Link and X-Robots-Tag header, a canonical link and a robots tag, in every representation", async () => {
    for (const representation of Object.keys(REQUESTS)) {
      const { artifact } = await generateAwsPreload(preloadInput({ representations: [representation] }));
      const [entry] = artifact.entries;
      const replayed = Object.fromEntries(entry.payload.entries[0].replayHeaders);
      assert.deepEqual([entry.representation, entry.payload.entries.length, entry.payload.entries[0].deliveredActions], [representation, 1, [{ endpoint: ENDPOINT, format: representation === "html" ? "html" : "markdown" }]]);
      assert.equal(/rel="canonical"/.test(replayed.link), representation !== "html");
      assert.equal(/max-snippet/.test(replayed["x-robots-tag"]), representation !== "html");
    }
  });

  test("the file it writes is the artifact, and only a handler with the same settings uses it", async () => {
    const outFile = join(tempDir(), "marque.preload.json");
    const { artifact, summary } = await generateAwsPreload(preloadInput({ outFile, cacheNamespace: "blue", cacheVersion: "7", maxResponseBytes: 100_000 }));
    const text = readFileSync(outFile, "utf8");
    assert.equal(text, `${JSON.stringify(artifact, null, 2)}\n`);
    assert.equal(summary.bytes, Buffer.byteLength(text));
    for (const [cache, options, status] of [[{ namespace: "blue", version: "7" }, { maxResponseBytes: 100_000 }, "loaded"], [{ version: "7" }, { maxResponseBytes: 100_000 }, "rejected"], [{ namespace: "blue" }, { maxResponseBytes: 100_000 }, "rejected"], [{ namespace: "blue", version: "7" }, {}, "rejected"]]) {
      const statuses = [];
      const { ready } = setUp({ actions: ACTIONS, ...options, cache: { ...cache, preload: JSON.parse(text), onPreloadStatus: ({ status: became }) => { statuses.push(became); } } });
      await ready;
      assert.deepEqual(statuses, [status], JSON.stringify([cache, options]));
    }
  });

  test("snapshots: the one for the headers that are sent, and none by guessing", async () => {
    const entry = (over) => ({ path: "/products", headers: SITE_HEADERS, body: SITE_HTML, ...over });
    const make = (entries, over) => generateAwsPreload(preloadInput({ representations: ["html"], snapshots: { ...snapshotsOf(), entries }, ...over }));
    const bodyOf = ({ artifact }) => Buffer.from(artifact.entries[0].payload.entries[0].bodyBase64, "base64").toString();
    const exact = await make([entry({ body: SITE_HTML.replaceAll("Standing desk", "any") , headers: { ...SITE_HEADERS, vary: "Accept-Encoding" } }), entry({ accept: "text/html" })]);
    assert.match(bodyOf(exact), /Standing desk/);
    // null and "" both say that the request had no such header.
    for (const accept of [null, ""]) {
      const { artifact } = await make([entry({ accept, acceptLanguage: null, headers: { ...SITE_HEADERS, vary: "Accept, Accept-Language" } })], { acceptHtml: null });
      assert.equal(artifact.entries[0].payload.entries.length, 1);
    }
    const base64 = await make([{ path: "/products", accept: "text/html", status: 200, headers: { ...SITE_HEADERS, "content-encoding": "br", "content-length": "12" }, bodyBase64: Buffer.from(SITE_HTML).toString("base64") }]);
    assert.equal(bodyOf(base64), bodyOf(exact));
    await assert.rejects(make([entry()]), /"\/products" \(html\): the page varies on accept, so its snapshot must say in "accept" which value it was captured with \(null for none\)/);
    await assert.rejects(make([entry({ accept: "text/html", headers: { ...SITE_HEADERS, vary: "Accept-Language" } })]), /varies on accept-language.*"acceptLanguage"/);
    await assert.rejects(make([entry({ accept: "text/plain" })]), /no snapshot for Accept "text\/html" and Accept-Language ""/);

    for (const [label, entries, message] of [
      ["no path", [entry({ path: undefined })], /snapshot 1 needs path and headers/], ["an unknown field", [entry({ CANARY: 1 })], /snapshot 1 has an unknown field/],
      ["a redirect", [entry({ status: 301 })], /snapshot 1 is not a 200 page/], ["a number", [entry({ accept: 5 })], /strings or null/],
      ["two bodies", [entry({ bodyBase64: "" })], /either body/], ["no body", [entry({ body: undefined })], /either body/], ["bad base64", [entry({ body: undefined, bodyBase64: "CANARY!" })], /either body/],
      ["a bad header", [entry({ headers: { "bad name": "CANARY" } })], /snapshot 1 has an invalid header/], ["the same twice", [entry({ accept: null }), entry({ accept: "" })], /snapshot 2 repeats/],
    ]) await assert.rejects(make(entries), (error) => { assert.match(error.message, message, label); assert.doesNotMatch(error.message, /CANARY/); return error instanceof TypeError; }, label);
    for (const snapshots of [null, [], { ...snapshotsOf(), schema: "other" }, { ...snapshotsOf(), entries: {} }]) await assert.rejects(generateAwsPreload(preloadInput({ snapshots, capturedAt: "2026-12-20T12:00:00Z" })), /snapshots must be a marque\.aws\.preload-snapshots\.v1 object/);
  });

  test("a page that could never be used from a preload is an error that says why", async () => {
    const make = (over, options) => generateAwsPreload(preloadInput({ snapshots: snapshotsOf(over), representations: ["html"], ...options }));
    const without = (name) => Object.fromEntries(Object.entries(SITE_HEADERS).filter(([key]) => key !== name));
    for (const [message, over, options] of [
      [/"\/products" \(html\): the origin sent no ETag/, { headers: without("etag") }],
      [/"\/products" \(html\): its Cache-Control, Vary or other headers do not let a shared cache keep it/, { headers: { ...SITE_HEADERS, vary: "Cookie" } }],
      [/the page was not optimized \(cache_control_forbidden\)/, { headers: { ...SITE_HEADERS, "cache-control": "private" } }],
      [/the page was not optimized \(.+\)/, { headers: { ...SITE_HEADERS, "content-type": "application/json" } }],
      [/Accept "text\/markdown" gets markdown, not html/, {}, { acceptHtml: "text/markdown" }],
      [/the page is missing from the preload/, { accept: undefined, headers: { ...SITE_HEADERS, vary: "Accept-Language" }, acceptLanguage: undefined }, { snapshots: { ...snapshotsOf(), entries: ["de", "en", "es", "fr", "it"].map((acceptLanguage) => ({ path: "/products", acceptLanguage, headers: { ...SITE_HEADERS, vary: "Accept-Language" }, body: SITE_HTML })) }, acceptLanguage: ["de", "en", "es", "fr", "it"] }],
    ]) await assert.rejects(make(over, options), message);
  });

  test("options are checked: what to preload, and where the pages come from", async () => {
    for (const [over, message] of [
      [{ routes: ["/nope"] }, /route "\/nope" is not one of the public paths/], [{ routes: [] }, /must not be empty/], [{ publicPaths: ["/a*"] }, /wildcard/],
      [{ representations: ["pdf"] }, /unknown representation "pdf"/], [{ representations: ["toString"] }, /unknown representation/], [{ representations: ["markdown"], markdown: false, markdownByAccept: false }, /representation markdown needs markdown/],
      [{ markdown: false }, /^TypeError: markdownByAccept needs markdown$/], [{ markdown: undefined, representations: ["html"] }, /^TypeError: markdownByAccept needs markdown$/],
      [{ representations: ["markdown-by-accept"], markdownByAccept: false }, /needs markdown and markdownByAccept/],
      [{ snapshots: undefined }, /give either snapshots, or fetch with capturedAt/], [{ fetch: () => {} }, /give either snapshots, or fetch/], [{ snapshots: undefined, fetch: "x" }, /fetch must be a function/],
      [{ snapshots: undefined, fetch: () => {} }, /capturedAt must be a UTC time/], [{ capturedAt: "2026-12-20" }, /capturedAt/], [{ capturedAt: "2026-12-20T12:00:00+01:00" }, /capturedAt/], [{ capturedAt: "2026-13-40T12:00:00Z" }, /capturedAt/],
      ...["2026-02-30T12:00:00Z", "2026-02-29T12:00:00.5Z", "2026-04-31T00:00:00Z", "2026-12-20T24:00:00Z", "2026-12-20T12:60:00Z", "2026-12-20T12:00:60Z"].map((capturedAt) => [{ capturedAt }, /^TypeError: capturedAt must be a UTC time/]),
      [{ originBaseUrl: "http://origin.aster.example" }, /https/], [{ siteOrigin: null }, /siteOrigin is required/], [{ cacheVersion: "a b" }, /cache\.version/], [{ maxStaleRevalidateMs: MAX_CACHE_STALE_REVALIDATE_MS + 1 }, /maxStaleRevalidateMs/],
    ]) await assert.rejects(generateAwsPreload(preloadInput(over)), message, JSON.stringify(over));
  });

  test("an explicit fetch in place of snapshots, with the headers the Lambda would send", async () => {
    const site = siteOfPreload();
    const { artifact } = await generateAwsPreload(preloadInput({ snapshots: undefined, fetch: site.fetch, capturedAt: T0 }));
    assert.equal(JSON.stringify(artifact), JSON.stringify((await generateAwsPreload(preloadInput())).artifact));
    for (const call of site.fetch.calls) assertCleanOriginFetch(call, { expectedUrl: `${BACKEND}/products` });
    await assert.rejects(generateAwsPreload(preloadInput({ snapshots: undefined, fetch: async () => { throw new Error("CANARY"); }, capturedAt: T0 })), /"\/products" \(html\): the page could not be fetched$/);
    await assert.rejects(generateAwsPreload(preloadInput({ snapshots: undefined, fetch: async () => new Response("CANARY", { status: 404 }), capturedAt: T0 })), /"\/products" \(html\): the handler answered with HTTP 404$/);
  });

  test("fetchHtmlForActions: Markdown is made from the snapshot of the HTML that the Lambda would ask for", async () => {
    const { artifact } = await generateAwsPreload(preloadInput({ fetchHtmlForActions: true, representations: ["markdown"], snapshots: { ...snapshotsOf(), entries: snapshotsOf().entries.slice(0, 1) } }));
    const site = siteOfPreload();
    const { ask, timings } = setUp({ site, actions: ACTIONS, fetchHtmlForActions: true, clock: { ms: T0 }, cache: { preload: artifact, now: () => T0 } });
    assert.equal((await ask({ accept: "text/markdown" })).headers["content-type"], "text/markdown; charset=utf-8");
    assert.deepEqual([timings[0].preloaded, site.fetch.calls[0].headers.accept], [true, "text/html"]);
    // The preload was made with one Accept. Every other that wants Markdown finds the same page.
    for (const accept of ["text/markdown, text/html;q=0.9", "text/markdown, */*;q=0.5"]) {
      const other = setUp({ site: siteOfPreload(), actions: ACTIONS, fetchHtmlForActions: true, cache: { preload: artifact } });
      await other.ask({ accept });
      assert.deepEqual([other.timings[0].cache, other.timings[0].preloaded, other.site.conditions()], ["revalidated", true, ['"abc123"']], accept);
    }
  });

  test("the command line refuses what it does not know, and a snapshot file that is too large before reading it", () => {
    const dir = tempDir();
    const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL("./scripts/preload.mjs", import.meta.url)), ...args], { cwd: dir, encoding: "utf8" });
    writeFileSync(join(dir, "large.json"), "");
    truncateSync(join(dir, "large.json"), 8 * 2 ** 30);
    writeFileSync(join(dir, "bad.json"), '{"CANARY": ');
    const needed = ["--out", "out.json", "--origin-base-url", BACKEND];
    for (const [args, message] of [
      [[], /--snapshots, --out and --origin-base-url are required/], [["--nope"], /unknown argument: --nope/], [["--markdown=yes"], /unknown argument/], [["--quiet=true"], /unknown argument/], [["--out"], /--out needs a value/],
      [["--max-response-bytes", "1e3"], /--max-response-bytes needs a whole number/],
      [["--snapshots", "large.json", ...needed], /the --snapshots file large\.json is larger than 67108864 bytes/], [["--snapshots", "bad.json", ...needed], /the --snapshots file bad\.json is not valid JSON/],
      [["--snapshots=missing.json", ...needed], /cannot read the --snapshots file missing\.json \(ENOENT\)/], [["--snapshots", ".", ...needed], /cannot read/],
    ]) {
      const { status, stderr, stdout } = run(...args);
      assert.deepEqual([status, stdout], [1, ""], args.join(" "));
      assert.match(stderr, /^marque preload failed: /);
      assert.match(stderr, message);
      assert.doesNotMatch(stderr, /CANARY/);
    }
    const snapshots = snapshotsOf({}, ["/products"]);
    writeFileSync(join(dir, "snapshots.json"), JSON.stringify(snapshots));
    const made = run("--snapshots=snapshots.json", "--out=out.json", `--origin-base-url=${BACKEND}`, `--site-origin=${SITE}`, "--public-paths", "/pricing,/products", "--routes=/products", "--markdown", "--markdown-by-accept=true",
      "--representations", "html,markdown", "--accept-html=text/html", "--captured-at=2026-12-20T13:00:00Z", "--quiet");
    assert.deepEqual([made.status, made.stdout, made.stderr], [0, "", ""]);
    const artifact = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
    assert.deepEqual([artifact.generatedAt, artifact.entries.length, artifact.binding.markdownByAccept], ["2026-12-20T13:00:00.000Z", 2, true]);
  });
});

// ---------------------------------------------------------------------------
// Timing
// ---------------------------------------------------------------------------

describe("stage timing", () => {
  const FIELDS = ["schema", "ts", "page", "result", "format", "cache", "preloaded", "originStatus", "originFetches", "totalUs", "originHeadersUs", "bodyReadUs", "compactUs", "cssUs", "actionsUs", "markdownUs"];
  const DURATIONS = FIELDS.filter((name) => name.endsWith("Us"));
  const CORE_STAGES = ["compactUs", "cssUs", "actionsUs", "markdownUs"];
  const assertSummary = (summary) => {
    assert.deepEqual(Object.keys(summary), FIELDS);
    assert.ok(Object.isFrozen(summary));
    assert.equal(summary.schema, TIMING_SCHEMA);
    assert.match(summary.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    for (const name of DURATIONS) assert.ok(summary[name] === null || (Number.isSafeInteger(summary[name]) && summary[name] >= 1), `${name}: ${summary[name]}`);
  };

  test("a summary says where the time of one request went, in fields that never change", async () => {
    const { ask, clock, timings } = setUp({ actions: ACTIONS, cache: false, onTiming: (summary) => { all.push(summary); } });
    const all = [];
    await ask();
    await ask({ accept: "text/markdown" });
    await ask({ path: "/pricing" });
    await ask({ userAgent: NON_READER_USER_AGENTS[0] });
    assert.deepEqual([clock.ms, timings], [T0, []]);
    all.forEach(assertSummary);
    const facts = all.map(({ page, result, format, cache, preloaded, originStatus, originFetches }) => [page, result, format, cache, preloaded, originStatus, originFetches]);
    assert.deepEqual(facts, [
      ["/products", "compact", "html", "off", false, 200, 1], ["/products", "compact", "markdown", "off", false, 200, 1],
      ["/pricing", "compact", "html", "off", false, 200, 1], ["/products", "original", null, "off", false, 200, 1],
    ]);
    const known = all.map((summary) => CORE_STAGES.filter((name) => summary[name] !== null));
    assert.ok(known[0].includes("compactUs") && known[0].includes("actionsUs") && !known[0].includes("markdownUs"));
    assert.ok(known[1].includes("markdownUs"));
    assert.deepEqual(known[3], [], "core never ran");
    for (const summary of all) {
      for (const name of [...CORE_STAGES, "originHeadersUs", "bodyReadUs"]) if (summary[name] !== null) assert.ok(summary[name] <= summary.totalUs + 5, `${name} ${summary[name]} of ${summary.totalUs}`);
      assert.ok(summary.originHeadersUs !== null && summary.bodyReadUs !== null);
    }
  });

  test("core's stages arrive as core gave them, however they compare, and anything else is null", async () => {
    const withStages = (given) => ({ ...defaultCore, optimize: (request, response, paths, { onTimings, ...options }) => { onTimings(given); return defaultCore.optimize(request, response, paths, options); } });
    for (const [given, expected] of [
      [{ compactUs: 10, cssUs: 900, actionsUs: 3, markdownUs: null }, [10, 900, 3, null]], // they do not overlap, so none is part of another
      [{ compactUs: 0, cssUs: -1, actionsUs: 1.5, markdownUs: "7" }, [null, null, null, null]], [null, [null, null, null, null]], [{ compactUs: NaN, extra: 1 }, [null, null, null, null]],
    ]) {
      const { ask, timings } = setUp({ core: withStages(given) });
      assert.equal((await ask()).statusCode, 200);
      assertSummary(timings[0]);
      assert.deepEqual(CORE_STAGES.map((name) => timings[0][name]), expected);
    }
  });

  test("with the cache: what answered, and no time for what did not happen", async () => {
    const { ask, clock, timings } = setUp();
    await ask();
    await ask();
    clock.ms += 61_000;
    await ask();
    await ask({ method: "HEAD" });
    timings.forEach(assertSummary);
    const nulls = timings.map((summary) => DURATIONS.filter((name) => summary[name] === null));
    assert.ok(!nulls[0].includes("compactUs") && !nulls[0].includes("bodyReadUs") && !nulls[0].includes("originHeadersUs"));
    assert.deepEqual(nulls[1], ["originHeadersUs", "bodyReadUs", ...CORE_STAGES]);
    assert.deepEqual(nulls[2], ["bodyReadUs", ...CORE_STAGES]);
    assert.deepEqual(nulls[3], ["bodyReadUs", ...CORE_STAGES]);
    assert.deepEqual(timings.map((t) => [t.cache, t.originStatus, t.originFetches, t.result]), [["miss", 200, 1, "compact"], ["hit", null, 0, "compact"], ["revalidated", 304, 1, "compact"], ["bypass", 200, 1, "original"]]);
  });

  test("a clock that stands still or a core that says nothing gives null, never 0", async (t) => {
    t.mock.method(process.hrtime, "bigint", () => 5n);
    const silent = { ...defaultCore, optimize: (request, response, paths, { onTimings: _, onProcessingStart: __, ...options }) => defaultCore.optimize(request, response, paths, options) };
    for (const options of [{}, { core: silent }]) {
      const { ask, timings } = setUp(options);
      await ask();
      assertSummary(timings[0]);
      assert.deepEqual([timings[0].totalUs, timings[0].originHeadersUs, timings[0].bodyReadUs], [null, null, null]);
    }
    t.mock.restoreAll();
    const { ask, timings } = setUp({ core: silent });
    await ask();
    assertSummary(timings[0]);
    assert.notEqual(timings[0].totalUs, null);
    assert.deepEqual([timings[0].bodyReadUs, ...CORE_STAGES.map((name) => timings[0][name])], [null, null, null, null, null], "unknown, not part of something else");
  });

  test("a clock that fails costs one measurement, never a page or an event", async (t) => {
    const real = process.hrtime.bigint.bind(process.hrtime);
    /** `ask()` with the clock failing at these readings, counted from 1. */
    const failingAt = async (failing, { times = 1, expireEach = 0, ...options } = {}, request) => {
      let reads = 0;
      const { ask, timings, events, clock } = setUp(options);
      let res;
      for (let i = 0; i < times; i++) {
        reads = 0;
        const mock = t.mock.method(process.hrtime, "bigint", () => { reads++; if (failing(reads)) throw new Error("CANARY"); return real(); });
        try { res = await ask(request); } finally { mock.mock.restore(); }
        clock.ms += expireEach;
      }
      return { res, timing: timings.at(-1), events, reads };
    };
    const expected = await failingAt(() => false);
    assert.ok(expected.reads >= 5);
    const nullsOf = (timing) => ["totalUs", "originHeadersUs", "bodyReadUs"].filter((name) => timing[name] === null);
    assert.deepEqual(nullsOf(expected.timing), []);
    // Start, fetch started, headers arrived, body arrived, end.
    for (const [read, nulls] of [[1, ["totalUs"]], [2, ["originHeadersUs"]], [3, ["originHeadersUs", "bodyReadUs"]], [4, ["bodyReadUs"]], [5, ["totalUs"]]]) {
      const { res, timing, events } = await failingAt((n) => n === read);
      assert.deepEqual(res, expected.res, `reading ${read}`);
      assertSummary(timing);
      assert.deepEqual(nullsOf(timing), nulls, `reading ${read}`);
      assert.notEqual(timing.compactUs, null);
      assert.deepEqual(events.map(({ schema, result }) => [schema, result]), [["marque.response.v1", "compact"]]);
    }
    for (const cache of [false, {}]) {
      const { res, timing, events } = await failingAt(() => true, { cache, metrics: true });
      assert.deepEqual(res, expected.res);
      assertSummary(timing);
      assert.deepEqual(nullsOf(timing), ["totalUs", "originHeadersUs", "bodyReadUs"]);
      assert.deepEqual([events.length, events[0].result, events[0].metrics.processingUs], [1, "compact", null]);
    }
    const original = await failingAt((n) => n > 1, {}, { userAgent: NON_READER_USER_AGENTS[0] });
    assert.deepEqual([original.res.statusCode, nullsOf(original.timing)], [200, ["totalUs", "originHeadersUs", "bodyReadUs"]]);

    // Two fetches in one request, a 304 that cannot be used and then the page: the time of one is not that of both.
    const refused = () => ({ site: createSite({ confirm: { etag: '"v1"', "cache-control": "no-store" } }), times: 2, expireEach: 61_000 });
    const both = await failingAt(() => false, refused());
    assert.deepEqual([both.timing.originFetches, nullsOf(both.timing)], [2, []]);
    for (const read of [2, 3, 4, 5]) {
      const { res, timing } = await failingAt((n) => n === read, refused());
      assert.deepEqual([res.statusCode, timing.originFetches, timing.originHeadersUs], [200, 2, null], `reading ${read}`);
    }
  });

  test("metrics alone survive a failing clock too, and so does choosing the sample", async (t) => {
    for (const failing of [(n) => n === 1, (n) => n === 2, () => true]) {
      let reads = 0;
      const real = process.hrtime.bigint.bind(process.hrtime);
      const mock = t.mock.method(process.hrtime, "bigint", () => { if (failing(++reads)) throw new Error("CANARY"); return real(); });
      const { ask, events } = setUp({ cache: false, timingSampleRate: 0, metrics: true });
      const res = await ask();
      mock.mock.restore();
      assert.deepEqual([res.statusCode, events.length, events[0].schema, events[0].result, events[0].metrics.processingUs], [200, 1, "marque.response.v1", "compact", null]);
      assert.ok(reads > 0);
    }
    t.mock.method(Math, "random", () => { throw new Error("CANARY"); });
    const { ask, timings, events } = setUp();
    assert.deepEqual([(await ask()).statusCode, timings.length, events.length], [200, 0, 1]);
  });

  test("a fetch that never answered leaves the time of all of them unknown", async () => {
    const site = createSite();
    let isDown = false;
    const { ask, clock, timings } = setUp({ fetch: async (url, init) => { if (isDown && !init.headers.has("if-none-match")) throw new TypeError("fetch failed"); return site.fetch(url, init); } });
    await ask();
    clock.ms += 61_000;
    site.confirm = { etag: '"v1"', "cache-control": "no-store" };
    isDown = true;
    assert.equal((await ask()).statusCode, 502);
    assert.deepEqual([timings[1].result, timings[1].originFetches, timings[1].originHeadersUs], ["error", 2, null]);
  });

  test("only what gets as far as the origin is timed, also when that fails", async () => {
    const { handler, timings } = setUp({ fetch: async () => { throw new TypeError("fetch failed"); } });
    const rejected = [
      {}, createOacSignedEvent({ rawPath: "/other", userAgent: READER }), createOacSignedEvent({ method: "POST", userAgent: READER }), createOacSignedEvent({ userAgent: READER, iam: {} }), createOacSignedEvent({ userAgent: READER, headers: { "x-marque-origin-fetch": "1" } }),
    ];
    for (const event of rejected) assert.ok((await handler(event)).statusCode >= 400);
    assert.deepEqual(timings, []);
    assert.equal((await handler(createOacSignedEvent({ userAgent: READER }))).statusCode, 502);
    assertSummary(timings[0]);
    assert.deepEqual([timings[0].result, timings[0].format, timings[0].originStatus, timings[0].originFetches, timings[0].originHeadersUs, timings[0].bodyReadUs], ["error", null, null, 1, null, null]);
  });

  test("the sample is the configured share, and a request outside it is not timed", async (t) => {
    const draws = [0.049, 0.05, 0.9, 0];
    const random = t.mock.method(Math, "random", () => draws.shift());
    const { ask, timings } = setUp({ timingSampleRate: 0.05 });
    const clock = t.mock.method(process.hrtime, "bigint");
    const reads = [];
    for (let i = 0; i < 4; i++) { const before = clock.mock.callCount(); await ask({ path: "/pricing" }); reads.push(clock.mock.callCount() > before); }
    assert.deepEqual([timings.length, random.mock.callCount(), reads], [2, 4, [true, false, false, true]]);
  });

  test("options are checked, and the environment turns a bad rate into none", () => {
    for (const timingSampleRate of [-0.1, 1.1, NaN, Infinity, "0.5", null, true]) assert.throws(() => createHandler({ ...HANDLER_OPTIONS, timingSampleRate }), /timingSampleRate must be a number from 0 to 1/);
    for (const onTiming of ["x", {}, true]) assert.throws(() => createHandler({ ...HANDLER_OPTIONS, onTiming }), /onTiming must be a function/);
    for (const timingJsonLog of ["true", 1, null]) assert.throws(() => createHandler({ ...HANDLER_OPTIONS, timingJsonLog }), /timingJsonLog must be a boolean/);
    const read = (value) => { const { timingSampleRate, timingJsonLog } = configFromEnv({ MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_TIMING_SAMPLE_RATE: value }); return [timingSampleRate, timingJsonLog]; };
    for (const value of [undefined, "", "0", "0.0", "1.5", "-1", "50%", "1e-3", "yes", " 1", ".5"]) assert.deepEqual(read(value), [undefined, undefined], String(value));
    for (const [value, rate] of [["0.05", 0.05], ["1", 1], ["1.0", 1]]) assert.deepEqual(read(value), [rate, true]);
  });

  test("the log is one bare JSON line, and neither it nor the hook ever says who asked for what", async () => {
    const lines = [];
    const { ask, timings } = setUp({
      timingJsonLog: true, writeLine: (line) => { lines.push(line); }, paths: [...PATHS, "/orders/12345678901"], pageAliases: {},
      analytics: { onEvent: () => {}, pageAliases: { "/pricing": "plans" } },
    });
    const headers = { "x-forwarded-for": "192.0.2.1", "accept-language": "CANARY", referer: "https://CANARY.example/" };
    await ask({ path: "/pricing", headers });
    await ask({ path: "/products", headers, rawQueryString: "q=CANARY", cookies: ["a=CANARY"], userAgent: `${READER} CANARY` });
    assert.deepEqual(lines.map((line) => JSON.parse(line)), timings);
    assert.deepEqual(timings.map((t) => t.page), ["plans", "/products"]);
    assert.doesNotMatch(lines.join(), /CANARY|192\.0|Claude|https?:|\n/);
  });

  test("timing changes neither the page nor the analytics events", async () => {
    const run = async (options) => {
      const { ask, events } = setUp({ actions: ACTIONS, actionIds: { [ENDPOINT]: "check_stock" }, ...options });
      const responses = [await ask(), await ask({ accept: "text/markdown" }), await ask({ userAgent: NON_READER_USER_AGENTS[0] })];
      return { responses, events: events.map(({ ts: _, ...event }) => event) };
    };
    const off = await run({ timingSampleRate: 0 });
    assert.deepEqual(await run({}), off);
    assert.deepEqual(await run({ cache: false }), off);
    assert.equal(off.events.length, 4);
  });
});

describe("markdownForReaders on AWS with separate HTML and Markdown cache slots", () => {
  test("routes named readers with text/html or */* to Markdown cache slot, q=0/malformed to HTML cache slot, and never mixes them", async () => {
    const site = createSite();
    const timings = [];
    const handler = createHandler({
      ...HANDLER_OPTIONS,
      markdown: true,
      markdownForReaders: true,
      markdownByAccept: true,
      cache: true,
      fetch: site.fetch,
      timingSampleRate: 1,
      onTiming: (t) => timings.push(t),
    });

    const call = ({ ua = READER, accept } = {}) => handler(createOacSignedEvent({
      rawPath: "/pricing",
      userAgent: ua,
      headers: accept === undefined ? {} : { accept },
    }));

    // 1. Named reader refusing Markdown populates HTML cache slot only.
    const html1 = await call({ ua: "Claude-User/1.0", accept: "text/markdown;q=0" });
    assert.equal(html1.statusCode, 200);
    assert.match(html1.headers["content-type"], /^text\/html/);
    assert.equal(timings.at(-1).cache, "miss");

    // 2. Named readers with text/html and */* populate and hit the Markdown cache slot (never receiving cached HTML!).
    const md1 = await call({ ua: "ChatGPT-User/1.0", accept: "text/html,application/xhtml+xml" });
    assert.equal(md1.statusCode, 200);
    assert.equal(md1.headers["content-type"], "text/markdown; charset=utf-8");
    assert.equal(timings.at(-1).cache, "miss");

    // Second request with same Accept hits Markdown cache slot.
    const md1Hit = await call({ ua: "ChatGPT-User/1.0", accept: "text/html,application/xhtml+xml" });
    assert.equal(md1Hit.headers["content-type"], "text/markdown; charset=utf-8");
    assert.equal(md1Hit.body, md1.body);
    assert.equal(timings.at(-1).cache, "hit");

    const md2 = await call({ ua: "Claude-User/1.0", accept: "*/*" });
    assert.equal(md2.statusCode, 200);
    assert.equal(md2.headers["content-type"], "text/markdown; charset=utf-8");
    assert.equal(md2.body, md1.body);

    // 3. Named reader refusing Markdown (q=0) hits HTML cache slot, and malformed Accept also gets compact HTML (never Markdown!).
    const html1Hit = await call({ ua: "Claude-User/1.0", accept: "text/markdown;q=0" });
    assert.equal(html1Hit.statusCode, 200);
    assert.match(html1Hit.headers["content-type"], /^text\/html/);
    assert.equal(html1Hit.body, html1.body);
    assert.equal(timings.at(-1).cache, "hit");

    const htmlMalformed = await call({ ua: "Claude-User/1.0", accept: "text/markdown;;" });
    assert.equal(htmlMalformed.statusCode, 200);
    assert.match(htmlMalformed.headers["content-type"], /^text\/html/);
    assert.equal(htmlMalformed.body, html1.body);

    // 4. Unnamed client with Accept: */* is bypassed (original HTML, never cached Markdown or compact HTML).
    const unnamed = await call({ ua: NON_READER_USER_AGENTS[0], accept: "*/*" });
    assert.equal(unnamed.statusCode, 200);
    assert.match(unnamed.headers["content-type"], /^text\/html/);
    assert.ok(unnamed.body.includes("<script"), "unnamed client gets original unoptimized HTML");
  });

  test("configFromEnv reads MARQUE_MARKDOWN_FOR_READERS and requires boolean in validateLambdaUrlConfig", () => {
    assert.equal(configFromEnv({ MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: "/pricing" }).markdownForReaders, false);
    assert.equal(configFromEnv({ MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_MARKDOWN_FOR_READERS: "true" }).markdownForReaders, true);
    assert.equal(configFromEnv({ MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_MARKDOWN_FOR_READERS: "false" }).markdownForReaders, false);
    assert.throws(() => validateLambdaUrlConfig({ ...HANDLER_OPTIONS, markdownForReaders: "true" }), /markdownForReaders must be a boolean/);
  });
});
