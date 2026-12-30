// Compact page cache: HTTP freshness, revalidation, variants, isolation, bounds
// and races, through the real handler, core and analytics. Offline, and time is
// an injected clock: only the tests of a store that hangs wait on a timer.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { validateEvent } from "../../analytics/index.mjs";
import * as sharedCacheModule from "../../cache/index.mjs";
import * as core from "../../core/index.mjs";
import { CDN_CACHE_HEADERS } from "../../core/policy.mjs";
import { assertOptimized, makeRequest } from "../../integration/acceptance/harness.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import { PRICING_HTML } from "../../integration/site/pages.mjs";
import { createSharedCache, isSharedCacheable } from "../../integration/test-helpers/shared-cache.mjs";
import * as cacheModule from "./cache.mjs";
import { createHandler } from "./handler.mjs";
import { BYPASS_HEADER, FRAMEWORK_HEADERS, createHandleRequest } from "./index.mjs";

const { DEFAULT_CACHE_OPTIONS, createCompactHtmlCache, createMemoryCacheStore, isCompactHtmlCache } = cacheModule;

const READER_UA = USER_AGENTS.readers["Claude-User"];
const BROWSER_UA = USER_AGENTS.browsers.Chrome;
const T0 = Date.UTC(2026, 11, 22, 12, 0, 0); // a Tuesday
const SECOND = 1000;
const PUBLIC_60 = "public, max-age=60";
const HTML_TYPE = "text/html; charset=utf-8";

const httpDate = (ms) => new Date(ms).toUTCString();
const byteLength = (text) => new TextEncoder().encode(text).byteLength;

// --- Fixtures ----------------------------------------------------------------

function createClock(ms = T0) {
  const clock = () => clock.ms;
  clock.ms = ms;
  clock.advance = (delta) => { clock.ms += delta; };
  return clock;
}

const pageHtml = (version, filler = "") =>
  `<!doctype html><html><head><title>Kestrel ${version}</title><style>.a{color:red}</style><script>track()</script></head>` +
  `<body><h1>Plans ${version}</h1><p>Starter is $19 per seat per month, billed monthly on every plan.${filler}</p></body></html>`;

/** Headers from an object; a null value leaves the header out. */
const headersOf = (init) => new Headers(Object.entries(init).filter(([, value]) => value !== null));

/** A public page with the version as its ETag. `headers` override; null removes. */
const page = (version, headers = {}, { status = 200, body = pageHtml(version) } = {}) => new Response(body, {
  status, headers: headersOf({ "content-type": HTML_TYPE, "cache-control": PUBLIC_60, etag: `"${version}"`, ...headers }),
});

const notModified = (version, headers = {}) =>
  new Response(null, { status: 304, headers: headersOf({ "cache-control": PUBLIC_60, etag: `"${version}"`, ...headers }) });

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { Object.assign(d, { resolve, reject }); });
  return d;
}

/**
 * The real handler with a cache on an injected clock and a scripted origin.
 * script(...) queues one answer per upstream fetch: a Response, a promise of one
 * or a function of the request. Once the queue is empty, `respond` answers.
 * cacheOption(clock) gives createHandler() another `cache` option than that cache.
 */
function rig({ cache: options = {}, cacheOption, respond = () => page("v1"), now, ...handlerOptions } = {}) {
  const clock = createClock();
  const cache = cacheOption ? cacheOption(clock)
    : createCompactHtmlCache({ now: now ?? clock, absentOnlyVaryHeaders: FRAMEWORK_HEADERS, ...options });
  const queue = [];
  const events = [];
  const r = { clock, cache, calls: [], events, respond };
  const upstream = async (request) => {
    r.calls.push(request);
    const next = queue.length > 0 ? queue.shift() : r.respond;
    return typeof next === "function" ? next(request) : next;
  };
  const analytics = { onEvent: (event) => { events.push(event); }, now: clock };
  const handlers = createHandler({ paths: ENROLLED_PATHS, upstream, cache, analytics, ...handlerOptions });

  r.script = (...answers) => { queue.push(...answers); };
  /** Send a request. Everything up to the upstream fetch has run when this returns. */
  r.send = (headers = {}, { path = "/pricing", origin = ORIGIN_URL, method = "GET" } = {}) =>
    handlers[method](new Request(`${origin}/api/marque${path}`, { method, headers: { "user-agent": READER_UA, ...headers } }));
  r.get = async (headers, target) => read(await r.send(headers, target));
  r.ifNoneMatch = () => r.calls.map((call) => call.headers.get("if-none-match"));
  return r;
}

const read = async (response) => ({ status: response.status, headers: response.headers, body: await response.text() });

function assertCompact(result, version, label = "") {
  assert.equal(result.status, 200, label);
  assert.equal(result.headers.get("cache-control"), "private, no-store", label);
  assert.match(result.headers.get("vary"), /(?:^|, )User-Agent(?:,|$)/i, label);
  assert.ok(result.body.includes(`<h1>Plans ${version}</h1>`), `${label}: expected ${version}, got ${result.body.slice(0, 200)}`);
  assert.doesNotMatch(result.body, /<style|<script/, label);
}

/** The next request is answered from memory with this version. */
async function assertHit(r, version, headers, target, label = "") {
  const before = r.calls.length;
  const result = await r.get(headers, target);
  assert.equal(r.calls.length, before, `${label}: served without an upstream fetch`);
  assertCompact(result, version, label);
  return result;
}

/** The next request makes exactly one upstream fetch, with this If-None-Match. */
async function assertFetches(r, ifNoneMatch, headers, target, label = "") {
  const before = r.calls.length;
  const result = await r.get(headers, target);
  assert.deepEqual(r.ifNoneMatch().slice(before), [ifNoneMatch], `${label}: one upstream fetch`);
  return result;
}

/** Store v1, and check that it is served from memory. */
async function warm(r, headers = {}, requestHeaders, target) {
  r.script(page("v1", headers));
  assertCompact(await r.get(requestHeaders, target), "v1", "warm");
  await assertHit(r, "v1", requestHeaders, target, "warm");
}

/** Nothing is stored: the next request gets the new page, without If-None-Match. */
async function assertGone(r, label = "", headers, target) {
  r.script(page("next"));
  assertCompact(await assertFetches(r, null, headers, target, label), "next", label);
}

const STORE_METHODS = [
  "getUrl", "put", "invalidateUrl", "invalidatePath", "clear", "beginFetch", "renew", "supersede", "validate", "deleteEntry",
];
const PATIENT = 30 * SECOND; // storeTimeoutMs where no operation may time out, even on a busy machine

/**
 * A store several instances can share: asynchronous, and only copies of data
 * cross over. `fault`, when set, answers instead of any method it is given.
 */
function sharedStore(memory = createMemoryCacheStore()) {
  const shared = { memory, fault: null };
  shared.store = Object.fromEntries(STORE_METHODS.map((method) => [method, async (...args) => {
    const answer = shared.fault?.(method);
    if (answer !== undefined && answer !== null) return answer.value;
    return structuredClone(await memory[method](...structuredClone(args)));
  }]));
  return shared;
}

// --- 1. API ------------------------------------------------------------------

describe("cache: API surface and options", () => {
  test("cache.mjs only re-exports cache/index.mjs, whose modules use Web APIs only and load no backend", async () => {
    const readSource = (name) => readFile(new URL(name, import.meta.url), "utf8");
    const code = (await readSource("./cache.mjs")).replace(/^\/\/.*\n/gm, "");
    assert.match(code, /^export \{[\w\s,]+\} from "\.\.\/\.\.\/cache\/index\.mjs";\n$/, "one re-export and nothing else");
    assert.deepEqual({ ...cacheModule }, { ...sharedCacheModule });
    assert.deepEqual(Object.keys(cacheModule).sort(), [
      "DEFAULT_CACHE_OPTIONS", "DEFAULT_MEMORY_STORE_OPTIONS", "createCompactHtmlCache", "createLayeredCacheStore", "createMemoryCacheStore",
      "isCacheStore", "isCompactHtmlCache", "isLayeredCacheStore", "isMemoryCacheStore",
    ]);

    const allowed = ["../core/policy.mjs", "../core/negotiation.mjs", "./front.mjs", "./memory.mjs", "./policy.mjs"];
    for (const name of ["index", "policy", "memory", "front"]) {
      const source = await readSource(`../../cache/${name}.mjs`);
      const specifiers = [...source.matchAll(/^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm)].map(([, spec]) => spec);
      assert.ok(specifiers.length > 0, name);
      assert.deepEqual(specifiers.filter((spec) => !allowed.includes(spec)), [], name);
      for (const text of ['"node:', "process.", "Buffer", "require(", "import(", "redis.mjs"]) assert.ok(!source.includes(text), `${name}: ${text}`);
    }
  });

  test("it works without the Vercel adapter: resolve() with any fetch and transform", async () => {
    const cache = createCompactHtmlCache({ now: createClock() });
    let fetches = 0;
    const resolve = () => cache.resolve({
      request: new Request("https://a.example/x"),
      fetchUpstream: async () => { fetches++; return page("v1"); },
      transform: async (response) => ({ response: new Response("small", response), rewritten: true }),
    });
    const [miss, hit] = [await resolve(), await resolve()];
    assert.deepEqual([miss.cacheStatus, hit.cacheStatus, fetches], ["miss", "hit", 1]);
    assert.equal(await hit.response.text(), "small");
    assert.equal(hit.htmlBytesAfter, 5);
  });

  test("resolve() gates requests itself, whatever the adapter checked before", async () => {
    const cache = createCompactHtmlCache({ now: createClock() });
    let fetches = 0;
    const resolve = (url, init, canonicalUrl) => cache.resolve({
      request: new Request(url, init), canonicalUrl,
      fetchUpstream: async () => { fetches++; return page("v1"); }, transform: async (response) => ({ response, rewritten: true }),
    });
    const url = "https://a.example/x";
    await resolve(url);
    const bypassed = [
      [`${url}?a=1`], [url, { method: "HEAD" }], [url, { method: "POST" }], [url, {}, "data:text/html,x"], [url, {}, "not a url"],
      ...[...core.UNSAFE_REQUEST_HEADERS, "cf-access-other"].map((name) => [url, { headers: { [name]: "1" } }]),
    ];
    for (const args of bypassed) assert.equal((await resolve(...args)).cacheStatus, "bypass", JSON.stringify(args));
    assert.equal(fetches, 1 + bypassed.length);
    assert.equal(cache.stats().stored, 1);
    assert.equal((await resolve(`${url}?#top`)).cacheStatus, "hit", "a bare ? and a fragment are not part of the key");
    assert.equal((await resolve("https://internal.example/fn", {}, url)).cacheStatus, "hit", "canonicalUrl is the key when given");
  });

  test("isCompactHtmlCache accepts only real instances", () => {
    const real = createCompactHtmlCache();
    assert.equal(isCompactHtmlCache(real), true);
    const lookalike = Object.fromEntries(Object.keys(real).map((name) => [name, () => {}]));
    for (const value of [lookalike, { ...real }, Object.create(real), null, undefined, true, 1, "cache", () => {}, [], {}]) {
      assert.equal(isCompactHtmlCache(value), false);
    }
    assert.throws(() => createHandler({ paths: ENROLLED_PATHS, cache: Object.create(real) }), TypeError);
  });

  test("DEFAULT_CACHE_OPTIONS is frozen and passes its own validation", () => {
    assert.ok(Object.isFrozen(DEFAULT_CACHE_OPTIONS));
    assert.ok(isCompactHtmlCache(createCompactHtmlCache({ ...DEFAULT_CACHE_OPTIONS })));
    assert.deepEqual({ ...createCompactHtmlCache().stats() }, {
      entries: 0, bytes: 0, urls: 0, inflight: 0, hits: 0, misses: 0, bypassed: 0, coalesced: 0, stored: 0,
      revalidated: 0, revalidationReplaced: 0, evicted: 0, invalidated: 0, storeErrors: 0, frontHits: 0,
    });
    assert.equal(DEFAULT_CACHE_OPTIONS.storeTimeoutMs, 250);
  });

  const MAX = Number.MAX_SAFE_INTEGER;
  const RANGES = {
    maxEntries: [1, 10_000], maxBytes: [1024, MAX], maxEntryBytes: [256, MAX], maxVariantsPerUrl: [1, 32], maxTtlMs: [0, MAX],
    maxStaleRevalidateMs: [0, MAX], maxInflight: [1, 1024], maxCoalescedWaiters: [0, 1024], maxVaryHeaderBytes: [16, 4096],
  };
  const rejects = (options, label) => {
    assert.throws(() => createCompactHtmlCache(options), { name: "TypeError", message: /^marque: / }, label);
    assert.throws(() => createHandler({ paths: ENROLLED_PATHS, cache: options }), { name: "TypeError", message: /^marque: / }, label);
  };

  test("numeric options: inclusive bounds, integers only", () => {
    for (const [name, [min, max]] of Object.entries(RANGES)) {
      const base = name === "maxEntryBytes" ? { maxBytes: MAX } : {};
      for (const value of [min, max, undefined]) assert.ok(createCompactHtmlCache({ ...base, [name]: value }), `${name}=${value}`);
      for (const value of [min - 1, max + 1, min + 0.5, NaN, Infinity, String(min), null, true, {}]) {
        rejects({ ...base, [name]: value }, `${name}=${value}`);
      }
    }
    rejects({ maxBytes: 2048, maxEntryBytes: 2049 }, "maxEntryBytes above maxBytes");
    assert.ok(createCompactHtmlCache({ maxBytes: 2048 }), "the default maxEntryBytes shrinks with maxBytes");
  });

  test("other options: unknown names, wrong types and unsafe header names", () => {
    for (const options of [{ maxEntry: 1 }, { ttl: 5 }, { coalesce: 1 }, { coalesce: null },
      ...["true", 1, null].map((requestIdentityEncoding) => ({ requestIdentityEncoding })), { now: 5 }, { now: null }]) rejects(options, JSON.stringify(options));
    for (const requestIdentityEncoding of [true, false, undefined]) assert.ok(createCompactHtmlCache({ requestIdentityEncoding }));
    for (const value of [null, "x", 1, [], new Map(), () => {}]) assert.throws(() => createCompactHtmlCache(value), TypeError, String(value));
    for (const value of ["true", 1, [], new Map(), () => {}]) assert.throws(() => createHandler({ paths: ENROLLED_PATHS, cache: value }), TypeError, String(value));

    for (const origin of ["ftp://a.example", "a.example", "https://a.example/path", "https://a.example?x=1", "https://a.example/#x", "https://u:p@a.example", "", null, 5]) {
      rejects({ allowedOrigins: [origin] }, `allowedOrigins ${origin}`);
    }
    for (const value of [[], null, "https://a.example"]) rejects({ allowedOrigins: value }, "allowedOrigins container");
    assert.ok(createCompactHtmlCache({ allowedOrigins: ["https://a.example", "http://b.example:8080/"] }));

    const forbidden = {
      allowedVaryHeaders: ["cookie", "authorization", "user-agent", "*", "x-forwarded-for", "x-api-key", "x-auth-token", "x-session-id",
        "if-none-match", "rsc", "x-request-id", "host", "x-marque-bypass", "x-original-url", "x-forwarded-prefix", "Accept", "ACCEPT-LANGUAGE", "bad name", "", 5],
      absentOnlyVaryHeaders: ["cookie", "authorization", "user-agent", "*", "x-forwarded-for", "cf-access-jwt-assertion", "RSC", ""],
      extraReplayHeaders: ["etag", "cache-control", "set-cookie", "server-timing", "x-request-id", "x-vercel-id", "date", "vary",
        "clear-site-data", "age", "expires", "content-length", "content-encoding", "x-nextjs-cache", "cf-ray", "cdn-cache-control",
        "x-marque", "signature", "traceparent", "last-modified", "X-Version", "*"],
    };
    for (const [option, names] of Object.entries(forbidden)) {
      for (const name of names) rejects({ [option]: [name] }, `${option} ${name}`);
      rejects({ [option]: "accept" }, `${option} is not an array`);
      rejects({ [option]: null }, `${option} is null`);
    }
    assert.ok(createCompactHtmlCache({
      allowedVaryHeaders: ["accept", "x-country"], absentOnlyVaryHeaders: ["rsc", "x-ab"], extraReplayHeaders: ["x-content-version"],
    }));
  });

  test("createHandler: off by default, on with true, options or an instance", async () => {
    const twice = async (cache) => {
      let calls = 0;
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream: async () => { calls++; return page("v1"); }, cache });
      for (let i = 0; i < 3; i++) {
        assertCompact(await read(await GET(new Request(`${ORIGIN_URL}/api/marque/pricing`, { headers: { "user-agent": READER_UA } }))), "v1");
      }
      return calls;
    };
    for (const off of [undefined, null, false]) assert.equal(await twice(off), 3, String(off));
    for (const on of [true, {}, Object.create(null), { maxEntries: 1 }, createCompactHtmlCache()]) assert.equal(await twice(on), 1);
  });
});

// --- 2. Freshness ------------------------------------------------------------

describe("cache: freshness", () => {
  // Each has an ETag, so anything storable would come back with If-None-Match.
  const NOT_STORED = [
    ["max-age without public", { "cache-control": "max-age=300" }],
    ["s-maxage=0 without public", { "cache-control": "s-maxage=0" }],
    ["quoted s-maxage without public", { "cache-control": 's-maxage="60"' }],
    ["conflicting s-maxage without public", { "cache-control": "s-maxage=300, s-maxage=60" }],
    ["no Cache-Control", { "cache-control": null }],
    ["empty Cache-Control", { "cache-control": "" }],
    ["private", { "cache-control": "public, max-age=60, private" }],
    ['private="field"', { "cache-control": 'public, max-age=60, private="x-user"' }],
    ["no-store", { "cache-control": "public, max-age=60, no-store" }],
    ["no-transform", { "cache-control": "public, max-age=60, no-transform" }],
    ["malformed Cache-Control", { "cache-control": 'public, max-age=60, ext="unclosed' }],
    ["control character in Cache-Control", { "cache-control": 'public, max-age=60, ext="\x01"' }],
    ["Set-Cookie", { "set-cookie": "a=b" }],
    ["Clear-Site-Data", { "clear-site-data": '"cache"' }],
    ["Signature", { signature: "sig1=:dGVzdA==:" }],
    ["Signature-Input", { "signature-input": 'sig1=("@status")' }],
    ["WWW-Authenticate", { "www-authenticate": "Basic" }],
    ["conflicting max-age", { "cache-control": "public, max-age=300, max-age=60" }],
    ["conflicting s-maxage", { "cache-control": "public, s-maxage=300, s-maxage=60" }],
    ["negative max-age", { "cache-control": "public, max-age=-1" }],
    ["non-numeric max-age", { "cache-control": "public, max-age=abc" }],
    ["max-age without a value", { "cache-control": "public, max-age" }],
    ["fractional s-maxage beside a valid max-age", { "cache-control": "public, max-age=60, s-maxage=1.5" }],
    ["list-valued Age", { age: "10, 20" }],
    ["negative Age", { age: "-1" }],
    ["Date that does not exist", { date: "Mon, 30 Feb 2026 12:00:00 GMT" }],
    ["Date that is not a date", { date: "yesterday" }],
    ["CDN-Cache-Control: private", { "cdn-cache-control": "private" }],
    ["Vercel-CDN-Cache-Control: no-store", { "vercel-cdn-cache-control": "no-store" }],
    ["malformed CDN-Cache-Control", { "cdn-cache-control": 'max-age="' }],
    ["CDN-Cache-Control: max-age=abc", { "cdn-cache-control": "max-age=abc" }],
    ["Edge-Control: cache-maxage=10m", { "edge-control": "cache-maxage=10m" }],
    ["Edge-Control: dca=esi", { "edge-control": "dca=esi" }],
    ["Edge-Control: bypass-cache", { "edge-control": "bypass-cache" }],
    ["Edge-Control: no-store", { "edge-control": "no-store" }],
  ];
  for (const [label, headers] of NOT_STORED) {
    test(`not stored: ${label}`, async () => {
      const r = rig();
      for (const version of ["v1", "v2"]) {
        r.script(page(version, headers));
        const result = await assertFetches(r, null);
        assert.equal(result.status, 200);
        assert.ok(result.body.includes(`Plans ${version}`));
        assert.equal(r.cache.stats().entries, 0);
      }
    });
  }

  // [label, response headers, fresh for how many seconds after the response arrived, { delay, options }]
  const LIFETIMES = [
    ["max-age", {}, 60],
    ["shorter s-maxage wins over max-age", { "cache-control": "public, s-maxage=30, max-age=300" }, 30],
    ["longer s-maxage wins over max-age", { "cache-control": "public, max-age=30, s-maxage=120" }, 120],
    ["quoted and repeated equal max-age", { "cache-control": 'public, max-age="60", MAX-AGE=60' }, 60],
    ["a directive inside a quoted string is not one", { "cache-control": 'public, ext="a, max-age=5", max-age=60' }, 60],
    ["Age", { age: "10" }, 50],
    ["Age plus response delay", { age: "10" }, 48, { delay: 2 * SECOND }],
    ["response delay alone", {}, 58, { delay: 2 * SECOND }],
    ["apparent age from Date", { date: httpDate(T0 - 20 * SECOND) }, 40],
    ["Date and delay: apparent age counts from Date", { date: httpDate(T0) }, 58, { delay: 2 * SECOND }],
    ["Date older than Age says", { date: httpDate(T0 - 20 * SECOND), age: "5" }, 40],
    ["Age larger than Date says", { date: httpDate(T0 - 20 * SECOND), age: "30" }, 30],
    ["Age + delay larger than Date says", { date: httpDate(T0 - 9 * SECOND), age: "10" }, 47, { delay: 3 * SECOND }],
    ["Date in the future", { date: httpDate(T0 + 20 * SECOND) }, 60],
    ["max-age capped by the default maxTtlMs", { "cache-control": "public, max-age=86400" }, 300],
    ["s-maxage capped by the default maxTtlMs", { "cache-control": "public, s-maxage=86400" }, 300],
    ["positive s-maxage without public", { "cache-control": "s-maxage=120, stale-while-revalidate" }, 120],
    ["s-maxage without public capped by maxTtlMs", { "cache-control": "s-maxage=31536000" }, 300],
    ["overflowing max-age", { "cache-control": "public, max-age=99999999999999999999" }, 300],
    ["maxTtlMs option", {}, 10, { options: { maxTtlMs: 10 * SECOND } }],
    ["the cap applies to what remains after Age", { "cache-control": "public, max-age=400", age: "150" }, 250],
    ["Expires with Date", { "cache-control": "public", date: httpDate(T0), expires: httpDate(T0 + 60 * SECOND) }, 60],
    ["Expires counts from Date, not from arrival", { "cache-control": "public", date: httpDate(T0 - 20 * SECOND), expires: httpDate(T0 + 60 * SECOND) }, 60],
    ["Expires without Date", { "cache-control": "public", expires: httpDate(T0 + 45 * SECOND) }, 45],
    ["RFC 850 Expires", { "cache-control": "public", expires: "Tuesday, 22-Dec-26 12:00:50 GMT" }, 50],
    ["asctime Expires", { "cache-control": "public", expires: "Tue Dec 22 12:00:40 2026" }, 40],
    ["max-age wins over Expires", { expires: httpDate(T0 + 5 * SECOND) }, 60],
    ["CDN-Cache-Control shortens", { "cdn-cache-control": "max-age=15" }, 15],
    ["CDN-Cache-Control: the shortest lifetime counts", { "cdn-cache-control": "s-maxage=7, max-age=20" }, 7],
    ["Surrogate-Control shortens", { "surrogate-control": "max-age=5" }, 5],
    ["Vercel-CDN-Cache-Control does not extend", { "vercel-cdn-cache-control": "max-age=3600" }, 60],
    ["Edge-Control: cache-maxage shortens", { "edge-control": "cache-maxage=10" }, 10],
    ["Edge-Control: cache-maxage does not extend", { "edge-control": "cache-maxage=3600" }, 60],
  ];
  for (const [label, headers, seconds, { delay = 0, options } = {}] of LIFETIMES) {
    test(`fresh for ${seconds} s: ${label}`, async () => {
      for (const etag of ['"v1"', null]) {
        const r = rig({ cache: options });
        r.script(() => { r.clock.advance(delay); return page("v1", { ...headers, etag }); });
        assertCompact(await r.get(), "v1");
        const arrived = T0 + delay;
        r.clock.ms = arrived + seconds * SECOND - 1;
        await assertHit(r, "v1", {}, {}, "last fresh millisecond");
        r.clock.ms = arrived + seconds * SECOND;
        r.script(page("v2"));
        assertCompact(await assertFetches(r, etag, {}, {}, "first stale millisecond"), "v2");
      }
    });
  }

  const ZERO_LIFETIME = [
    ["public alone: no heuristic lifetime", { "cache-control": "public" }],
    ["public with Last-Modified: still no heuristic lifetime", { "cache-control": "public", "last-modified": httpDate(T0 - 1e9) }],
    ["no-cache", { "cache-control": "public, max-age=60, no-cache" }],
    ['no-cache="Set-Cookie"', { "cache-control": 'public, max-age=60, no-cache="Set-Cookie"' }],
    ["max-age=0", { "cache-control": "public, max-age=0" }],
    ["s-maxage=0", { "cache-control": "public, max-age=60, s-maxage=0" }],
    ["Age past the lifetime", { age: "60" }],
    ["Expires: 0", { "cache-control": "public", expires: "0" }],
    ["Expires in the past", { "cache-control": "public", expires: httpDate(T0 - SECOND) }],
    ["Expires that does not exist", { "cache-control": "public", expires: "Mon, 30 Feb 2027 12:00:00 GMT" }],
    ["RFC 850 Expires, two-digit year in the past century", { "cache-control": "public", expires: "Saturday, 22-Dec-84 12:00:00 GMT" }],
    ["CDN-Cache-Control: no-cache", { "cdn-cache-control": "no-cache" }],
    ["CDN-Cache-Control: max-age=0", { "cdn-cache-control": "max-age=0" }],
    ["Edge-Control: no-cache", { "edge-control": "no-cache" }],
  ];
  for (const [label, headers] of ZERO_LIFETIME) {
    test(`revalidated on every request, and not stored without an ETag: ${label}`, async () => {
      const r = rig();
      r.script(page("v1", headers));
      assertCompact(await assertFetches(r, null), "v1");
      for (let i = 0; i < 3; i++) {
        r.script(notModified("v1", headers));
        assertCompact(await assertFetches(r, '"v1"'), "v1");
      }
      assert.deepEqual([r.cache.stats().hits, r.cache.stats().revalidated], [0, 3]);

      const bare = rig({ respond: () => page("v1", { ...headers, etag: null }) });
      for (let i = 0; i < 2; i++) assertCompact(await assertFetches(bare, null), "v1");
      assert.equal(bare.cache.stats().entries, 0);
    });
  }

  test("an RFC 850 two-digit year is read relative to the injected clock", async () => {
    for (const [year, now, fresh] of [["85", Date.UTC(2026, 0, 1), false], ["85", Date.UTC(2040, 0, 1), true], ["26", Date.UTC(2060, 0, 1), false]]) {
      const r = rig();
      r.clock.ms = now;
      r.script(page("v1", { "cache-control": "public", expires: `Saturday, 22-Dec-${year} 12:00:00 GMT` }));
      await r.get();
      if (fresh) await assertHit(r, "v1");
      else await assertFetches(r, '"v1"');
    }
  });

  test("a clock that moved backwards never yields a fresh hit", async () => {
    const r = rig();
    await warm(r);
    r.clock.ms = T0 - 1;
    r.script(notModified("v1"));
    assertCompact(await assertFetches(r, '"v1"'), "v1");

    const bare = rig();
    await warm(bare, { etag: null });
    bare.clock.ms = T0 - 1;
    await assertGone(bare);
  });

  test("an unusable clock disables storage, not serving", async () => {
    for (const now of [() => NaN, () => undefined, () => "1", () => Infinity, () => { throw new Error("clock"); }]) {
      const r = rig({ now });
      for (let i = 0; i < 2; i++) assertCompact(await assertFetches(r, null), "v1");
      assert.equal(r.cache.stats().entries, 0);
    }
  });

  test("an ETag that is not one valid entity-tag is no validator", async () => {
    for (const etag of ["v1", '""', '"a", "b"', '"a b"', "*", `"${"x".repeat(300)}"`]) {
      const r = rig();
      await warm(r, { etag });
      r.clock.advance(60 * SECOND);
      await assertGone(r, etag);
    }
  });
});

// --- 3. Revalidation ---------------------------------------------------------

describe("cache: ETag revalidation", () => {
  /** v1 stored with these headers, then expired. */
  async function expired(headers = {}, options = {}) {
    const r = rig(options);
    await warm(r, headers);
    r.clock.advance(60 * SECOND);
    return r;
  }

  for (const etag of ['"v1"', 'W/"v1"']) {
    test(`304 with ${etag} renews the page without running optimize() again`, async () => {
      const clock = createClock();
      const cache = createCompactHtmlCache({ now: clock });
      const sent = [];
      let transforms = 0;
      const get = async (answer) => {
        const request = makeRequest({ path: "/pricing", ua: READER_UA });
        const result = await cache.resolve({
          request,
          fetchUpstream: async ({ ifNoneMatch }) => { sent.push(ifNoneMatch); return answer(); },
          transform: async (response) => {
            transforms++;
            let decision = null;
            const optimized = await core.optimize(request, response, ENROLLED_PATHS, { onDecision: (d) => { decision = d; } });
            return { response: optimized, rewritten: optimized !== response, decision };
          },
        });
        return { ...result, body: await result.response.text() };
      };
      const first = await get(() => page("v1", { etag, vary: "Accept-Encoding" }));
      clock.advance(60 * SECOND);
      const second = await get(() => notModified("v1", { etag, vary: "Accept-Encoding", "cache-control": "public, max-age=90" }));
      clock.advance(90 * SECOND - 1);
      const third = await get(() => assert.fail("fresh"));
      clock.advance(1);
      const fourth = await get(() => notModified("v1", { etag, vary: "Accept-Encoding" }));
      assert.deepEqual([first, second, third, fourth].map((r) => r.cacheStatus), ["miss", "revalidated", "hit", "revalidated"]);
      assert.deepEqual(sent, [null, etag, etag]);
      assert.equal(transforms, 1);
      for (const result of [second, third, fourth]) {
        assert.equal(result.body, first.body);
        assert.deepEqual([result.htmlBytesBefore, result.htmlBytesAfter], [byteLength(pageHtml("v1")), byteLength(first.body)]);
      }
    });
  }

  test("a 200 with a new ETag replaces the page", async () => {
    const r = await expired();
    r.script(page("v2"));
    assertCompact(await assertFetches(r, '"v1"'), "v2");
    await assertHit(r, "v2");
    const { entries, revalidationReplaced, revalidated, stored } = r.cache.stats();
    assert.deepEqual({ entries, revalidationReplaced, revalidated, stored }, { entries: 1, revalidationReplaced: 1, revalidated: 0, stored: 2 });
  });

  test("a 304 updates allowlisted headers, keeps omitted ones and stores nothing else", async () => {
    const hsts = "max-age=31536000";
    const r = await expired({ "strict-transport-security": hsts, "x-robots-tag": "all", "content-language": "en" });
    const updated = {
      "x-robots-tag": "noindex", "content-security-policy": "default-src 'self'",
      "content-security-policy-report-only": "script-src 'self'", "x-frame-options": "DENY",
    };
    r.script(notModified("v1", {
      ...updated, "server-timing": "db;dur=5", "x-request-id": "req-304", date: httpDate(r.clock.ms), "x-custom": "1", "content-type": "text/html",
    }));
    const want = {
      "cache-control": "private, no-store", "content-language": "en", "content-type": HTML_TYPE, "strict-transport-security": hsts,
      vary: "User-Agent", ...updated,
    };
    for (const result of [await assertFetches(r, '"v1"'), await assertHit(r, "v1"), await assertHit(r, "v1")]) {
      assertCompact(result, "v1");
      assert.deepEqual(Object.fromEntries(result.headers), want);
    }

    // A later 304 can replace a header again.
    r.clock.advance(60 * SECOND);
    r.script(notModified("v1", { "strict-transport-security": "max-age=63072000" }));
    await assertFetches(r, '"v1"');
    assert.deepEqual(Object.fromEntries((await assertHit(r, "v1")).headers), { ...want, "strict-transport-security": "max-age=63072000" });
  });

  const VARY = { vary: "Accept-Encoding" };
  // [label, headers of the 304, headers of the stored page]
  const UNSAFE_304 = [
    ["no Cache-Control", { "cache-control": null }],
    ["private", { "cache-control": "private" }],
    ["no-store", { "cache-control": "public, no-store" }],
    ["no-transform", { "cache-control": "public, max-age=60, no-transform" }],
    ["no public", { "cache-control": "max-age=60" }],
    ["CDN-Cache-Control: private", { "cdn-cache-control": "private" }],
    ["Set-Cookie", { "set-cookie": "a=b" }],
    ["Clear-Site-Data", { "clear-site-data": '"*"' }],
    ["Signature", { signature: "sig1=:dGVzdA==:" }],
    ["nonce in Content-Security-Policy", { "content-security-policy": "script-src 'nonce-abc'" }],
    ["nonce in Content-Security-Policy-Report-Only", { "content-security-policy-report-only": "script-src 'nonce-abc'" }],
    ["nonce in Link", { link: "</a.js>; rel=preload; as=script; nonce=abc" }],
    ["another ETag", { etag: '"v0"' }],
    ["the weak form of the ETag", { etag: 'W/"v1"' }],
    ["no ETag", { etag: null }],
    ["more Vary names", { vary: "Accept-Encoding, Accept-Language" }, VARY],
    ["Vary omitted", {}, VARY],
    ["Vary added", VARY],
    ["Vary: *", { vary: "*" }, VARY],
    ["Vary: Cookie", { vary: "Cookie" }, VARY],
    ["JSON", { "content-type": "application/json" }],
    ["another charset", { "content-type": "text/html; charset=iso-8859-1" }],
    ["malformed Age", { age: "10, 20" }],
    ["malformed Date", { date: "Mon, 30 Feb 2026 12:00:00 GMT" }],
    ["conflicting max-age", { "cache-control": "public, max-age=1, max-age=2" }],
    ["merged headers too large", { "content-security-policy": `default-src 'self'; img-src ${"x".repeat(1024)}` }],
  ];
  for (const [label, headers, stored] of UNSAFE_304) {
    test(`unsafe 304 is replaced by one unconditional fetch: ${label}`, async () => {
      const r = await expired(stored, { cache: { maxEntryBytes: 1024 } });
      r.script(notModified("v1", headers), page("v2", stored));
      const before = r.calls.length;
      assertCompact(await r.get(), "v2");
      assert.deepEqual(r.ifNoneMatch().slice(before), ['"v1"', null]);
      assert.equal(r.cache.stats().revalidated, 0);
      await assertHit(r, "v2");
    });
  }

  test("an unsafe 304 forgets every variant, even when the fallback is not cacheable", async () => {
    const vary = { vary: "Accept-Language" };
    const r = rig({ respond: () => page("v1", vary) });
    for (const language of ["en", "fr"]) await r.get({ "accept-language": language });
    assert.equal(r.cache.stats().entries, 2);
    r.clock.advance(60 * SECOND);
    r.script(notModified("v1", { ...vary, "set-cookie": "a=b" }), page("v2", { "cache-control": "private" }));
    const result = await r.get({ "accept-language": "en" });
    assert.equal(result.body, pageHtml("v2"), "served as the origin sent it");
    assert.equal(r.cache.stats().entries, 0);
    await assertGone(r, "fr", { "accept-language": "fr" });
  });

  test("a 304 to an unconditional fetch becomes 502, never a raw 304", async () => {
    const assert502 = (result) => {
      assert.equal(result.status, 502);
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.deepEqual([...result.headers.keys()], ["cache-control", "content-type"]);
    };
    // Revalidation, then the unconditional fallback, both answered 304.
    const r = rig();
    r.script(page("v1", { "cache-control": "public, max-age=0" }));
    await r.get();
    r.script(notModified("v1", { "cache-control": null }), notModified("v1"));
    assert502(await r.get());
    assert.deepEqual(r.ifNoneMatch(), [null, '"v1"', null]);
    assert.equal(r.cache.stats().entries, 0);
    await assertGone(r);

    // Cold miss.
    const cold = rig({ respond: () => notModified("v1") });
    assert502(await assertFetches(cold, null));

    // no-store: the reader sent no condition either, and the stored page goes.
    const refused = rig();
    await warm(refused);
    refused.script(notModified("v1"));
    assert502(await assertFetches(refused, null, { "cache-control": "no-store" }));
    await assertGone(refused);
    for (const { events } of [r, cold, refused]) {
      assert.deepEqual(events.filter((e) => e.result === "error").map((e) => e.reason), ["upstream_5xx"]);
    }
  });

  for (const status of [301, 404, 500, 503]) {
    test(`${status} during revalidation reaches the reader and drops the page`, async () => {
      const r = await expired();
      r.script(new Response("origin says", { status, headers: { "cache-control": PUBLIC_60, "x-origin": "1" } }));
      const result = await assertFetches(r, '"v1"');
      assert.deepEqual([result.status, result.body, result.headers.get("x-origin")], [status, "origin says", "1"]);
      assert.equal(r.cache.stats().entries, 0);
      await assertGone(r);
    });
  }

  test("an upstream error or timeout is rethrown and drops the page", async () => {
    for (const boom of [new Error("down"), new DOMException("timed out", "TimeoutError")]) {
      for (const answers of [[() => { throw boom; }], [notModified("v1", { etag: null }), () => { throw boom; }]]) {
        const r = await expired();
        r.script(...answers);
        await assert.rejects(r.get(), (error) => error === boom);
        assert.deepEqual([r.cache.stats().entries, r.cache.stats().inflight], [0, 0]);
        await assertGone(r);
      }
    }
  });

  test("an error in the caller's transform is rethrown, stores nothing and releases waiters", async () => {
    const cache = createCompactHtmlCache({ now: createClock() });
    const boom = new Error("transform");
    const resolve = (transform) => cache.resolve({ request: new Request("https://a.example/x"), fetchUpstream: async () => page("v1"), transform });
    const leader = resolve(async () => { throw boom; });
    const waiter = resolve(async (response) => ({ response, rewritten: true }));
    await assert.rejects(leader, (error) => error === boom);
    assert.equal((await waiter).cacheStatus, "miss");
    assert.deepEqual([cache.stats().entries, cache.stats().inflight], [1, 0]);
  });

  test("an expired page is kept for maxStaleRevalidateMs, and only with an ETag", async () => {
    const options = { cache: { maxStaleRevalidateMs: 5 * SECOND } };
    const kept = await expired({}, options);
    kept.clock.advance(5 * SECOND);
    kept.script(notModified("v1"));
    assertCompact(await assertFetches(kept, '"v1"'), "v1");

    const late = await expired({}, options);
    late.clock.advance(5 * SECOND + 1);
    await assertGone(late);
    assert.equal(late.cache.stats().evicted, 1);

    await assertGone(await expired({ etag: null }, options));
  });
});

// --- 4. Headers --------------------------------------------------------------

describe("cache: replayed headers", () => {
  const NONCE = [
    ["Content-Security-Policy", { "content-security-policy": "script-src 'nonce-demo' 'self'; default-src 'none'" }],
    ["Content-Security-Policy-Report-Only", { "content-security-policy-report-only": "script-src 'NONCE-demo' 'self'" }],
    ["Link", { link: "</app.js>; rel=preload; as=script; nonce=demo" }],
  ];
  for (const [label, headers] of NONCE) {
    test(`a nonce in ${label} is never cached and never dropped`, async () => {
      const [[name, value]] = Object.entries(headers);
      const r = rig({ respond: () => page("v1", headers) });
      for (let i = 0; i < 2; i++) {
        const result = await assertFetches(r, null);
        assertCompact(result, "v1");
        assert.equal(result.headers.get(name), value);
      }
      assert.equal(r.cache.stats().entries, 0);
    });
  }

  // One response, connection or original body: never repeated.
  const ONE_OFF = {
    "x-request-id": "r1", "x-correlation-id": "c1", "x-trace-id": "t1", traceparent: "00-1-1-01", tracestate: "a=b",
    "server-timing": "db;dur=5", "x-vercel-id": "sfo1::x", "cf-ray": "abc-SJC", date: httpDate(T0), "last-modified": httpDate(T0 - 1e6),
    age: "0", expires: httpDate(T0 + 1e6), pragma: "public", "x-nextjs-cache": "HIT", "x-vercel-cache": "HIT", "x-powered-by": "Next.js",
    "access-control-allow-origin": "https://a.example",
  };
  const STATIC = {
    "content-security-policy": "default-src 'self'", "content-security-policy-report-only": "script-src 'self'",
    "strict-transport-security": "max-age=31536000", "x-robots-tag": "noindex", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer", "permissions-policy": "camera=()", "x-content-version": "7",
  };
  const REPLAYED = { "cache-control": "private, no-store", "content-type": HTML_TYPE, ...STATIC, vary: "Accept-Encoding, User-Agent" };

  test("hits, revalidated and coalesced responses carry the static headers and nothing else", async () => {
    const r = rig({ cache: { extraReplayHeaders: ["x-content-version"] } });
    const headers = { ...ONE_OFF, ...STATIC, vary: "Accept-Encoding" };
    const gate = deferred();
    r.script(gate.promise);
    const pending = [r.get(), r.get(), r.get()];
    gate.resolve(page("v1", headers));
    const [leader, ...waiters] = await Promise.all(pending);
    assert.equal(leader.headers.get("x-request-id"), "r1", "the reader whose fetch it was gets its own headers");
    for (const [name, value] of Object.entries(STATIC)) assert.equal(leader.headers.get(name), value, name);
    const reused = [...waiters, await assertHit(r, "v1")];
    r.clock.advance(60 * SECOND);
    r.script(notModified("v1", { ...headers, date: httpDate(r.clock.ms) }));
    reused.push(await assertFetches(r, '"v1"'), await assertHit(r, "v1"));
    for (const result of reused) {
      assertCompact(result, "v1");
      assert.deepEqual(Object.fromEntries(result.headers), REPLAYED);
    }
    assert.equal(r.cache.stats().coalesced, 2);
  });

  test("each hit is its own Response: reading or editing one does not affect the next", async () => {
    const r = rig();
    await warm(r);
    const first = await r.send();
    first.headers.set("x-robots-tag", "changed");
    new Uint8Array(await first.arrayBuffer()).fill(0);
    const next = await assertHit(r, "v1");
    assert.equal(next.headers.has("x-robots-tag"), false);
  });
});

// --- 5. Vary -----------------------------------------------------------------

describe("cache: Vary", () => {
  test("Accept-Encoding never splits variants: the stored page is decoded", async () => {
    const r = rig();
    await warm(r, { vary: "Accept-Encoding" }, { "accept-encoding": "gzip, br" });
    for (const headers of [{ "accept-encoding": "gzip" }, {}, { "accept-encoding": "" }]) await assertHit(r, "v1", headers);
  });

  // Every pair of these request values must stay apart. null: header absent.
  const DISTINCT = [
    ["Accept-Language", ["en-US", "fr-FR", null, "", "en-us", "en-US,fr"]],
    ["Accept", ['text/html;profile="PlanA"', 'text/html;profile="plana"', "text/html", "text/html ;q=1", null, "", "0", "1:"]],
  ];
  for (const [name, values] of DISTINCT) {
    test(`${name}: one variant per exact value, absent and empty included`, async () => {
      const versionOf = (value) => `variant-${values.indexOf(value)}`;
      const r = rig({ cache: { maxVariantsPerUrl: 32 } });
      r.respond = (request) => page(versionOf(request.headers.get(name)), { vary: name });
      const headers = (value) => (value === null ? {} : { [name]: value });
      for (const value of values) assertCompact(await assertFetches(r, null, headers(value)), versionOf(value));
      for (const value of values) await assertHit(r, versionOf(value), headers(value), {}, JSON.stringify(value));
      assert.equal(r.cache.stats().entries, values.length);
      assert.equal(r.cache.stats().urls, 1);
    });
  }

  test("leading and trailing whitespace does not split variants; Vary order and case do not matter", async () => {
    const r = rig();
    await warm(r, { vary: "Accept, accept-language" }, { accept: "  text/html  " });
    await assertHit(r, "v1", { accept: "text/html" });
    r.clock.advance(60 * SECOND);
    r.script(notModified("v1", { vary: "ACCEPT-LANGUAGE,Accept" }));
    assertCompact(await assertFetches(r, '"v1"', { accept: "text/html" }), "v1");
  });

  test("the Vary that Next.js adds does not prevent storage, and framework requests never touch the cache", async () => {
    const vary = "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch";
    for (const cache of [true, { maxEntries: 4 }]) {
      let calls = 0;
      const upstream = async () => { calls++; return page("v1", { vary }); };
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream, cache });
      const get = async (headers) => read(await GET(new Request(`${ORIGIN_URL}/api/marque/pricing`, { headers: { "user-agent": READER_UA, ...headers } })));
      assertCompact(await get(), "v1");
      const hit = await get();
      assertCompact(hit, "v1");
      assert.equal(hit.headers.get("vary"), `${vary}, User-Agent`);
      assert.equal(calls, 1);
      for (const name of FRAMEWORK_HEADERS) assert.equal((await get({ [name]: "1" })).body, pageHtml("v1"), name);
      assert.equal(calls, 1 + FRAMEWORK_HEADERS.length);
    }

    // Without absentOnlyVaryHeaders, an external cache refuses such a page.
    const r = rig({ cache: { absentOnlyVaryHeaders: [] }, respond: () => page("v1", { vary }) });
    for (let i = 0; i < 2; i++) await assertFetches(r, null);
  });

  test("absentOnlyVaryHeaders: a request that carries one is neither answered from nor stored in the cache", async () => {
    const r = rig({ cache: { absentOnlyVaryHeaders: ["x-experiment"] }, respond: () => page("v1", { vary: "X-Experiment" }) });
    await assertFetches(r, null, { "x-experiment": "b" });
    assert.equal(r.cache.stats().entries, 0);
    await assertFetches(r, null);
    await assertHit(r, "v1");
    await assertFetches(r, null, { "x-experiment": "b" });
    await assertHit(r, "v1");
  });

  for (const vary of ["*", "Accept, *", "Cookie", "Authorization", "User-Agent", "X-Custom", "Accept-Encoding, Origin", "Accept Language", '"Accept"']) {
    test(`Vary: ${vary} is not stored and forgets the stored page`, async () => {
      const r = rig();
      await warm(r);
      r.clock.advance(60 * SECOND);
      r.script(page("v2", { vary }));
      const result = await assertFetches(r, '"v1"');
      assert.ok(result.body.includes("Plans v2"));
      assert.equal(r.cache.stats().entries, 0);
      await assertGone(r);
    });
  }

  test("a page that starts to vary by something else drops the variants stored before", async () => {
    const r = rig();
    await warm(r, {}, { "accept-language": "en" });
    r.script(page("fr", { vary: "Accept-Language" }));
    await assertFetches(r, '"v1"', { "accept-language": "fr", "cache-control": "no-cache" });
    assert.equal(r.cache.stats().entries, 1);
    await assertHit(r, "fr", { "accept-language": "fr" });
    await assertGone(r, "en", { "accept-language": "en" });
  });

  test("the origin sees the same request on a first miss as with the cache off, but for Accept-Encoding", async () => {
    const headers = {
      "accept-language": "fr", accept: "text/html;q=0.9", "accept-encoding": "br", "x-custom": "abc", referer: "https://x.example/",
      "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https", "cache-control": "max-age=30",
    };
    const seen = [];
    for (const cache of [true, false]) {
      const upstream = async (request) => { seen.push(request); return page("v1", { vary: "User-Agent" }); };
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream, cache });
      for (const ua of [READER_UA, USER_AGENTS.readers["ChatGPT-User"]]) {
        await GET(new Request(`${ORIGIN_URL}/api/marque/pricing`, { headers: { "user-agent": ua, ...headers } }));
      }
    }
    assert.equal(seen.length, 4, "Vary: User-Agent is never answered from the cache");
    const [on1, on2, off1, off2] = seen.map((request) => ({ url: request.url, headers: Object.fromEntries(request.headers) }));
    assert.deepEqual(off1.headers, { "user-agent": READER_UA, ...headers, [BYPASS_HEADER]: "1" });
    const uncompressed = (sent) => ({ ...sent, headers: { ...sent.headers, "accept-encoding": "identity" } });
    assert.deepEqual([on1, on2], [off1, off2].map(uncompressed));
  });

  test("an oversized or control-character value of a varied header bypasses the cache", async () => {
    const r = rig({ respond: () => page("v1", { vary: "Accept-Language" }) });
    const limit = DEFAULT_CACHE_OPTIONS.maxVaryHeaderBytes;
    for (const value of ["x".repeat(limit + 1), "en\x01", "en\x1ffr"]) {
      for (let i = 0; i < 2; i++) assertCompact(await assertFetches(r, null, { "accept-language": value }), "v1");
      assert.equal(r.cache.stats().entries, 0);
    }
    assert.equal(r.cache.stats().bypassed, 6);
    await assertFetches(r, null, { "accept-language": "x".repeat(limit) });
    await assertHit(r, "v1", { "accept-language": "x".repeat(limit) });
  });
});

// --- 6. Isolation ------------------------------------------------------------

describe("cache: origin and route isolation", () => {
  test("scheme, host, port and path never collide", async () => {
    const r = rig({ respond: (request) => page(request.url) });
    const targets = ["https://a.example", "https://b.example", "http://a.example", "https://a.example:8443"]
      .flatMap((origin) => ENROLLED_PATHS.map((path) => ({ origin, path })));
    for (const target of targets) assertCompact(await assertFetches(r, null, {}, target), target.origin + target.path);
    for (const target of targets) await assertHit(r, target.origin + target.path, {}, target);
    assert.equal(r.cache.stats().urls, targets.length);
  });

  test("allowedOrigins caches only the listed origins", async () => {
    const r = rig({ cache: { allowedOrigins: ["https://a.example"] } });
    await warm(r, {}, {}, { origin: "https://a.example" });
    for (const origin of ["https://b.example", "http://a.example", "https://a.example:8443"]) {
      for (let i = 0; i < 2; i++) assertCompact(await assertFetches(r, null, {}, { origin }), "v1", origin);
    }
    assert.equal(r.cache.stats().entries, 1);
  });

  const HOST = new URL(ORIGIN_URL).host;
  const CONSISTENT = [
    { "x-forwarded-host": HOST }, { "x-forwarded-host": HOST.toUpperCase() }, { "x-forwarded-host": `${HOST}:443` },
    { "x-forwarded-proto": "https" }, { "x-forwarded-port": "443" }, { "x-forwarded-for": "203.0.113.7, 10.0.0.1" },
    { forwarded: `for=203.0.113.7;host=${HOST};proto=https` }, { forwarded: `For="[2001:db8::1]:4711"; Host="${HOST}"` },
    { "x-forwarded-host": HOST, "x-forwarded-proto": "https", "x-forwarded-port": "443", forwarded: `host=${HOST}` },
  ];
  const INCONSISTENT = [
    { "x-forwarded-host": "evil.example" }, { "x-forwarded-host": `${HOST}:8443` }, { "x-forwarded-host": `${HOST}, ${HOST}` }, { "x-forwarded-host": "" },
    { "x-forwarded-proto": "http" }, { "x-forwarded-proto": "https, https" }, { "x-forwarded-port": "8443" }, { "x-forwarded-port": "443, 443" },
    { forwarded: "host=evil.example" }, { forwarded: "proto=http" }, { forwarded: `host=${HOST}, host=${HOST}` },
    { forwarded: `for=1.2.3.4;host="evil.example"` }, { forwarded: "host" }, { forwarded: 'host="unclosed' },
    { "x-host": HOST }, { "x-original-host": HOST }, { "x-forwarded-server": HOST }, { "x-original-url": "/pricing" }, { "x-rewrite-url": "/pricing" },
    // Even a value that agrees with the URL: what the origin does with these is unknown.
    { "x-forwarded-prefix": "/evil" }, { "x-forwarded-prefix": "" }, { "x-forwarded-scheme": "https" }, { "x-forwarded-ssl": "on" },
    { "x-forwarded-path": "/pricing" }, { "x-forwarded-uri": "/pricing" }, { "x-forwarded-anything": "1" }, { "front-end-https": "on" },
    { "x-url-scheme": "https" }, { "x-original-uri": "/pricing" }, { "x-http-method-override": "GET" }, { "x-method-override": "GET" }, { "x-http-method": "GET" },
    { "x-forwarded-for": "203.0.113.7", "x-forwarded-prefix": "/evil" },
  ];
  test("forwarding headers that agree with the URL share its entry", async () => {
    const r = rig();
    await warm(r);
    for (const headers of CONSISTENT) await assertHit(r, "v1", headers, {}, JSON.stringify(headers));
  });
  test("a first request with X-Forwarded-For alone stores the page for everyone", async () => {
    const r = rig();
    assertCompact(await r.get({ "x-forwarded-for": "203.0.113.7" }), "v1");
    await assertHit(r, "v1");
  });
  test("forwarding headers that disagree, repeat or override bypass the cache and leave it alone", async () => {
    for (const headers of INCONSISTENT) {
      const label = JSON.stringify(headers);
      const r = rig();
      r.script(page("other"));
      assertCompact(await assertFetches(r, null, headers, {}, label), "other");
      assert.equal(r.cache.stats().entries, 0, label);
      await warm(r);
      r.script(page("other", { "cache-control": "private" }));
      assert.ok((await assertFetches(r, null, headers, {}, label)).body.includes("Plans other"), label);
      await assertHit(r, "v1", {}, {}, label);
    }
  });
});

describe("cache: Host", () => {
  /** Whether a request for this URL with this Host is answered from the stored page. fetch() may drop Host from a Request. */
  async function statusFor(url, host) {
    const cache = createCompactHtmlCache({ now: createClock() });
    const resolve = (headers) => cache.resolve({
      request: { method: "GET", url, headers: new Headers(headers) },
      fetchUpstream: async () => page("v1"), transform: async (response) => ({ response, rewritten: true }),
    });
    await resolve({});
    const { cacheStatus } = await resolve({ host });
    assert.equal(cache.stats().entries, 1);
    return cacheStatus;
  }

  test("a Host that names the URL's host and port uses the cache", async () => {
    for (const [url, host] of [
      ["https://example.com/pricing", "example.com"], ["https://example.com/pricing", "EXAMPLE.COM:443"], ["http://example.com/pricing", "example.com:80"],
      ["https://example.com:8443/pricing", "example.com:8443"], ["https://[2001:db8::1]/pricing", "[2001:0db8::1]:443"], ["https://[2001:db8::1]/pricing", "[2001:DB8::1]"],
      ["https://127.0.0.1/pricing", "127.0.0.1"], ["https://127.0.0.1/pricing", "127.0.0.1:443"], ["https://[::1]:8443/pricing", "[::1]:8443"],
    ]) assert.equal(await statusFor(url, host), "hit", `${url} ${host}`);
  });

  test("any other Host bypasses it", async () => {
    for (const host of [
      "evil.example", "example.com:8443", "example.com:80", "example.com:", "", ":443", "example.com, example.com", "example.com evil.example",
      "u@example.com", "example.com/", "example.com?", "example.com#", "example.com\\", "example.com:99999", "[::1", "[2001:db8::1]",
      "ex%61mple.com", "exam\xadple.com", // the URL parser reads both as example.com
    ]) assert.equal(await statusFor("https://example.com/pricing", host), "bypass", JSON.stringify(host));
  });

  test("a Host that only the URL parser reads as the same one bypasses it", async () => {
    for (const [url, hosts] of [
      ["https://127.0.0.1/pricing", ["127.1", "0x7f.1", "2130706433", "0177.0.0.1", "127.0.0.01", "127.0.0.1:0443", "127.0.0.1:80", "127.0.0.1:0"]],
      ["https://example.com/pricing", ["example.com:0443", "example.com:00443", "example.com:65979"]],
      ["https://example.com:8443/pricing", ["example.com", "example.com:443", "example.com:08443"]],
      ["https://[2001:db8::1]/pricing", ["[2001:db8::1]:0443", "[2001:db8::1]:8443", "[2001:db8::1]:65979", "[2001:db8::2]", "[2001:db8:::1]", "[1.2]"]],
      ["https://[::1]:8443/pricing", ["[::1]", "[::1]:443"]],
    ]) for (const host of hosts) assert.equal(await statusFor(url, host), "bypass", `${url} ${host}`);
  });

  test("Host is compared with canonicalUrl when that is given", async () => {
    const cache = createCompactHtmlCache({ now: createClock() });
    const resolve = async (host) => (await cache.resolve({
      request: { method: "GET", url: "http://10.0.0.1/fn", headers: new Headers({ host }) }, canonicalUrl: "https://example.com/pricing",
      fetchUpstream: async () => page("v1"), transform: async (response) => ({ response, rewritten: true }),
    })).cacheStatus;
    assert.deepEqual([await resolve("example.com"), await resolve("10.0.0.1"), await resolve("example.com")], ["miss", "bypass", "hit"]);
  });
});

// --- 7. Client directives ----------------------------------------------------

describe("cache: client conditions, no-store and refresh", () => {
  const NONCE_CSP = { "content-security-policy": "script-src 'nonce-x'" };

  test("a reader's own condition goes upstream as it is; 304 and 412 come back as they are", async () => {
    for (const [name, value, status] of [
      ["if-none-match", '"v1"', 304], ["if-modified-since", httpDate(T0), 304], ["if-match", '"wrong"', 412], ["if-unmodified-since", httpDate(0), 412],
    ]) {
      for (const extra of [{}, { "cache-control": "no-store" }]) {
        const r = rig();
        await warm(r);
        r.script(new Response(null, { status, headers: { etag: '"v1"', "x-request-id": "raw" } }));
        const headers = { [name]: value, ...extra };
        const result = await r.get(headers);
        const label = JSON.stringify(headers);
        assert.equal(r.calls.length, 2, label);
        assert.equal(r.calls[1].headers.get(name), value, label);
        if (name !== "if-none-match") assert.equal(r.calls[1].headers.has("if-none-match"), false, label);
        assert.deepEqual([result.status, result.headers.get("x-request-id")], [status, "raw"], label);
        await assertHit(r, "v1", {}, {}, `${label} does not evict`);
      }
    }
  });

  test("a conditional request never stores, and never reads an expired page's ETag", async () => {
    const cold = rig();
    assertCompact(await assertFetches(cold, '"mine"', { "if-none-match": '"mine"' }), "v1");
    assert.equal(cold.cache.stats().entries, 0);

    const r = rig();
    await warm(r);
    r.clock.advance(60 * SECOND);
    assertCompact(await assertFetches(r, null, { "if-modified-since": httpDate(0) }), "v1");
  });

  // Answers to one reader's condition that still show the stored page is no longer valid.
  const REVOKING_HEADERS = [
    ["Set-Cookie", { "set-cookie": "a=b" }], ["Clear-Site-Data", { "clear-site-data": '"*"' }], ["private", { "cache-control": "private" }],
    ["no-store", { "cache-control": "no-store" }], ["no public", { "cache-control": "max-age=60" }], ["malformed", { "cache-control": 'public, a="' }],
    ["CDN private", { "cdn-cache-control": "private" }], ["nonce", NONCE_CSP], ["Vary: *", { vary: "*" }], ["Vary: Cookie", { vary: "Cookie" }],
    ["another safe Vary", { vary: "Accept-Encoding, Accept-Language" }],
  ];
  for (const status of [304, 412]) {
    test(`a ${status} to a reader's condition revokes the page only if its headers contradict it`, async () => {
      const send = async (headers) => {
        const r = rig();
        await warm(r, { vary: "Accept-Encoding" });
        r.script(new Response(null, { status, headers }));
        assert.equal((await r.get({ "if-none-match": '"v1"' })).status, status);
        return r;
      };
      for (const [label, headers] of REVOKING_HEADERS) await assertGone(await send(headers), label);
      for (const headers of [{}, { "cache-control": PUBLIC_60 }, { vary: "accept-encoding" }, { "server-timing": "a" }]) {
        await assertHit(await send(headers), "v1", {}, {}, JSON.stringify(headers));
      }
    });
  }

  test("another or an invalid ETag on a 304 or 412 to a reader's condition drops that reader's variant only", async () => {
    const vary = { vary: "Accept-Language" };
    const [en, fr] = ["en", "fr"].map((language) => ({ "accept-language": language }));
    const send = async (status, headers) => {
      const r = rig({ respond: () => page("v1", vary) });
      for (const language of [en, fr]) await r.get(language);
      r.script(new Response(null, { status, headers: { "x-request-id": "raw", ...headers } }));
      const result = await r.get({ ...en, "if-none-match": '"v2"' });
      assert.deepEqual([result.status, result.body, Object.fromEntries(result.headers)], [status, "", { "x-request-id": "raw", ...headers }]);
      return r;
    };
    for (const status of [304, 412]) {
      for (const etag of ['"v2"', 'W/"v1"', "invalid", '"v1", "v2"', ""]) {
        const r = await send(status, { etag });
        assert.deepEqual([r.cache.stats().entries, r.cache.stats().invalidated], [1, 1], etag);
        await assertHit(r, "v1", fr, {}, etag);
        r.script(page("next", vary));
        assertCompact(await assertFetches(r, null, en, {}, etag), "next");
      }
      for (const headers of [{ etag: '"v1"' }, {}, { etag: '"v1"', "cache-control": PUBLIC_60, ...vary }]) {
        const r = await send(status, headers);
        for (const language of [en, fr]) await assertHit(r, "v1", language, {}, JSON.stringify(headers));
      }
      const revoked = await send(status, { etag: '"v1"', "cache-control": "private" });
      assert.equal(revoked.cache.stats().entries, 0, "other contradictions still drop every variant");
    }
  });

  test("a changed ETag on a reader's 304 also stops that variant's fetch under way, and no other variant's", async () => {
    const vary = { vary: "Accept-Language" };
    const [en, fr] = ["en", "fr"].map((language) => ({ "accept-language": language }));
    const r = rig({ respond: () => page("v1", vary) });
    for (const language of [en, fr]) await r.get(language);
    r.clock.advance(60 * SECOND);
    const gates = [deferred(), deferred()];
    r.script(...gates.map((gate) => gate.promise));
    const pending = [r.get(en), r.get(fr)];
    r.script(notModified("v2", vary));
    assert.equal((await r.get({ ...en, "if-none-match": '"v2"' })).status, 304);
    assert.equal(r.cache.stats().inflight, 1);
    gates[0].resolve(page("v1", vary));
    gates[1].resolve(notModified("v1", vary));
    for (const result of await Promise.all(pending)) assertCompact(result, "v1");
    await assertHit(r, "v1", fr);
    r.script(page("v2", vary));
    assertCompact(await assertFetches(r, null, en), "v2");
  });

  // Requests that a page with 60 s left does not satisfy.
  const REFRESH = [{ "cache-control": "no-cache" }, { "cache-control": "max-age=0" }, { "cache-control": "min-fresh=600" }, { pragma: "no-cache" }];
  for (const etag of [null, '"v1"']) {
    test(`a refresh that fails gives its reader the error and leaves a fresh page alone (ETag: ${etag})`, async () => {
      const boom = new Error("down");
      for (const headers of REFRESH) {
        const label = JSON.stringify(headers);
        const r = rig();
        await warm(r, { etag });
        r.script(() => { throw boom; });
        await assert.rejects(r.get(headers), (error) => error === boom, label);
        assert.equal(r.ifNoneMatch().at(-1), etag, label);
        await assertHit(r, "v1", {}, {}, label);
        assert.equal(r.cache.stats().evicted + r.cache.stats().invalidated, 0, label);

        // Once it has expired, the same failure drops it.
        r.clock.advance(60 * SECOND);
        r.script(() => { throw boom; });
        await assert.rejects(r.get(), (error) => error === boom, label);
        assert.equal(r.cache.stats().entries, 0, label);
        await assertGone(r, label);
      }
    });

    test(`a refresh that expires while it is failing drops the page (ETag: ${etag})`, async () => {
      const r = rig();
      await warm(r, { etag });
      r.script(() => { r.clock.advance(60 * SECOND); throw new Error("timeout"); });
      await assert.rejects(r.get({ "cache-control": "no-cache" }), /timeout/);
      await assertGone(r);
    });

    test(`a refresh replaces a fresh page or revokes it, as the origin answers (ETag: ${etag})`, async () => {
      for (const headers of REFRESH) {
        const label = JSON.stringify(headers);
        const replaced = rig();
        await warm(replaced, { etag });
        replaced.script(page("v2", { etag: etag && '"v2"' }));
        assertCompact(await assertFetches(replaced, etag, headers, {}, label), "v2");
        await assertHit(replaced, "v2", {}, {}, label);
        assert.equal(replaced.cache.stats().entries, 1);

        for (const answer of [page("gone", {}, { status: 404 }), page("mine", { "cache-control": "private" })]) {
          const r = rig();
          await warm(r, { etag });
          r.script(answer);
          await assertFetches(r, etag, headers, {}, label);
          assert.equal(r.cache.stats().entries, 0, label);
          await assertGone(r, label);
        }
      }
    });
  }

  test("a fresh page goes when a refresh contradicts it, even if the new answer cannot be processed", async () => {
    const run = async (answer) => {
      const cache = createCompactHtmlCache({ now: createClock() });
      const resolve = (headers, response, transform) =>
        cache.resolve({ request: new Request("https://a.example/x", { headers }), fetchUpstream: async () => response, transform });
      await resolve({}, page("v1"), async (response) => ({ response, rewritten: true }));
      await assert.rejects(resolve({ "cache-control": "no-cache" }, answer, async () => { throw new Error("transform"); }), /transform/);
      return cache.stats().entries;
    };
    assert.equal(await run(page("v2")), 0);
    assert.equal(await run(page("v1", { "cache-control": "private" })), 0);
    assert.equal(await run(page("v1")), 1, "the same version is still fresh");
  });

  // Upstream answers other than 304 and 412 that withdraw the stored page.
  const WITHDRAWN = [
    ["private", () => page("v1", { "cache-control": "private" })],
    ["no-store", () => page("v1", { "cache-control": "public, no-store" })],
    ["Set-Cookie", () => page("v1", { "set-cookie": "a=b" })],
    ["missing public", () => page("v1", { "cache-control": "max-age=60" })],
    ["nonce CSP", () => page("v1", NONCE_CSP)],
    ["unsafe Vary", () => page("v1", { vary: "Cookie" })],
    ["another safe Vary", () => page("v1", { vary: "Accept-Language" })],
    ["404", () => page("v1", {}, { status: 404 })],
    ["500", () => page("v1", {}, { status: 500 })],
    ["changed ETag", () => page("v2")],
    ["ETag gone", () => page("v1", { etag: null })],
    ["not HTML", () => page("v1", { "content-type": "application/json" })],
    ["nothing left to remove", () => page("v1", {}, { body: "<!doctype html><title>x</title><p>Plain text page with nothing to strip at all.</p>" })],
  ];
  for (const [mode, headers] of [
    ["If-None-Match", { "if-none-match": '"old"' }], ["no-store", { "cache-control": "no-store" }],
    ["no-store with If-None-Match", { "cache-control": "no-store", "if-none-match": '"old"' }],
  ]) {
    test(`${mode}: an answer that withdraws the public page revokes it; one that confirms it does not`, async () => {
      for (const [label, answer] of WITHDRAWN) {
        const r = rig();
        await warm(r);
        r.script(answer());
        const result = await assertFetches(r, headers["if-none-match"] ?? null, headers, {}, label);
        assert.equal(result.status, answer().status, label);
        assert.equal(r.cache.stats().entries, 0, label);
        await assertGone(r, label);
      }
      const r = rig();
      await warm(r);
      r.script(page("v1"));
      assertCompact(await assertFetches(r, headers["if-none-match"] ?? null, headers), "v1");
      await assertHit(r, "v1");
    });
  }

  test("no-store requests neither read, store nor wait for one another", async () => {
    const r = rig();
    const noStore = { "cache-control": "no-store" };
    const gates = [deferred(), deferred(), deferred()];
    r.script(...gates.map((gate) => gate.promise));
    const pending = [r.get(), r.get(noStore), r.get(noStore)];
    assert.equal(r.calls.length, 3, "nobody joined the first fetch");
    // The ordinary fetch finishes first: the answer to a later no-store request would keep it from storing.
    gates[0].resolve(page("v1", { "x-request-id": "0" }));
    await pending[0];
    gates.forEach((gate, i) => gate.resolve(page("v1", { "x-request-id": String(i) })));
    assert.deepEqual((await Promise.all(pending)).map((result) => result.headers.get("x-request-id")), ["0", "1", "2"]);
    assert.equal(r.cache.stats().stored, 1);

    const cold = rig();
    for (let i = 0; i < 2; i++) await assertFetches(cold, null, noStore);
    assert.equal(cold.cache.stats().entries, 0);
  });

  test("no-cache, max-age and min-fresh make a fresh page revalidate; its withdrawal revokes it", async () => {
    const cases = [
      { "cache-control": "no-cache" }, { "cache-control": "max-age=0" }, { pragma: "no-cache" },
      { "cache-control": "max-age=9" }, { "cache-control": "min-fresh=51" }, { "cache-control": "max-age=600, min-fresh=51" },
    ];
    for (const headers of cases) {
      const label = JSON.stringify(headers);
      const r = rig();
      await warm(r);
      r.clock.advance(10 * SECOND);
      r.script(notModified("v1"));
      assertCompact(await assertFetches(r, '"v1"', headers, {}, label), "v1");
      r.clock.advance(59 * SECOND);
      await assertHit(r, "v1", {}, {}, `${label}: the 304 renewed the page`);

      r.script(page("v2", { "cache-control": "private" }));
      assert.equal((await assertFetches(r, '"v1"', headers, {}, label)).body, pageHtml("v2"));
      assert.equal(r.cache.stats().entries, 0, label);
      await assertGone(r, label);
    }
  });

  test("max-age and min-fresh that the stored page satisfies are hits", async () => {
    const r = rig();
    await warm(r, { age: "5" });
    r.clock.advance(10 * SECOND); // age 15 s, 45 s left
    for (const value of ["max-age=15", "min-fresh=45", "max-age=15, min-fresh=45", "max-stale=100"]) await assertHit(r, "v1", { "cache-control": value }, {}, value);
    for (const value of ["max-age=14", "min-fresh=46"]) {
      r.script(notModified("v1", { age: "15" }));
      await assertFetches(r, '"v1"', { "cache-control": value }, {}, value);
    }
  });

  test("ambiguous request Cache-Control bypasses the cache", async () => {
    const r = rig();
    await warm(r);
    for (const value of ["only-if-cached", "max-age=abc", "max-age=1, max-age=2", "min-fresh", "no-transform", 'a="x']) {
      await assertFetches(r, null, { "cache-control": value }, {}, value);
    }
    assert.equal(r.cache.stats().stored, 1);
  });

  test("a credentialed request's private answer says nothing about the public page", async () => {
    const r = rig();
    await warm(r);
    for (const headers of [{ cookie: "a=b" }, { authorization: "Bearer x" }, { "cf-access-jwt-assertion": "x" }, { "cf-access-other": "x" }]) {
      r.script(page("mine", { "cache-control": "private, no-store" }));
      assert.equal((await assertFetches(r, null, headers)).body, pageHtml("mine"));
      await assertHit(r, "v1", {}, {}, JSON.stringify(headers));
    }
  });
});

// --- 8. loadPage -------------------------------------------------------------

describe("cache: loadPage", () => {
  test("a page from loadPage is neither stored nor served from the cache", async () => {
    let loads = 0;
    const r = rig({ loadPage: () => page(`file-${++loads}`) });
    for (let i = 1; i <= 3; i++) assertCompact(await r.get(), `file-${i}`);
    assert.deepEqual([loads, r.calls.length, r.cache.stats().entries, r.cache.stats().misses], [3, 0, 0, 0]);
  });

  test("null or undefined falls back to upstream with normal caching", async () => {
    for (const empty of [null, undefined]) {
      let loads = 0;
      let file = empty;
      const r = rig({ loadPage: async () => { loads++; return file; } });
      await warm(r);
      assert.deepEqual([loads, r.calls.length], [2, 1], "loadPage is still asked first");
      file = page("file");
      assertCompact(await r.get(), "file", "a stored page never hides a loaded one");
    }
  });

  test("a conditional request skips loadPage: the origin answers it through the cache, and nothing is stored", async () => {
    for (const [name, value, status] of [
      ["if-none-match", '"v1"', 304], ["if-none-match", "", 304], ["if-modified-since", httpDate(T0), 304], ["if-modified-since", "", 304],
      ["if-match", '"wrong"', 412], ["if-match", "", 412], ["if-unmodified-since", httpDate(0), 412], ["if-unmodified-since", "", 412],
    ]) {
      const label = `${name}: ${value}`;
      let loads = 0;
      const r = rig({ loadPage: () => { loads++; return page("file"); } });
      r.script(new Response(null, { status, headers: { etag: '"v1"', "x-request-id": "raw" } }), page("v2"));
      const raw = await r.get({ [name]: value });
      assert.deepEqual([raw.status, raw.headers.get("etag"), raw.headers.get("x-request-id")], [status, '"v1"', "raw"], label);
      assertCompact(await r.get({ [name]: value }), "v2", `${label}: a whole page is optimized`);
      assert.deepEqual(r.calls.map((call) => call.headers.get(name)), [value, value], label);
      assert.deepEqual([loads, r.cache.stats().entries], [0, 0], label);
      assertCompact(await r.get(), "file", label);
      assert.deepEqual([loads, r.calls.length], [1, 2], label);
    }
  });
});

describe("cache: a page with nothing to remove", () => {
  test("its Markdown is made from the origin's page and never stored; its HTML is the original, and is not stored either", async () => {
    const clean = core.optimizeHtml(pageHtml("v1"));
    const r = rig({ markdown: true, respond: () => page("v1", {}, { body: clean }) });
    for (const [i, accept] of ["text/markdown", "text/html", "text/markdown", "text/html"].entries()) {
      const { headers, body } = await r.get({ accept });
      const isMarkdown = accept === "text/markdown";
      assert.deepEqual(
        [headers.get("content-type"), headers.get("cache-control"), headers.get("etag")],
        isMarkdown ? ["text/markdown; charset=utf-8", "private, no-store", null] : [HTML_TYPE, PUBLIC_60, '"v1"'],
      );
      assert.equal(body, isMarkdown ? core.htmlToMarkdown(clean) : clean);
      assert.deepEqual([r.calls.length, r.cache.stats().entries], [i + 1, 0]);
      const { result, reason, htmlBytesBefore, htmlBytesAfter, metrics } = r.events.at(-1);
      assert.deepEqual([result, reason, htmlBytesBefore, htmlBytesAfter, metrics.format], isMarkdown
        ? ["compact", "optimized", byteLength(clean), byteLength(body), "markdown"] : ["original", "no_change", byteLength(clean), byteLength(clean), "html"]);
    }
  });

  test("a compact page stored before stays as it is when a Markdown request finds a clean one", async () => {
    const r = rig({ markdown: true });
    await warm(r);
    const stats = r.cache.stats();
    r.script(page("v2", {}, { body: core.optimizeHtml(pageHtml("v2")) }));
    const markdown = await r.get({ accept: "text/markdown" });
    assert.equal(markdown.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.match(markdown.body, /^# Plans v2$/m);
    assert.deepEqual(r.cache.stats(), stats);
    await assertHit(r, "v1");
  });
});

// --- 9. Bounds, invalidation, races ------------------------------------------

const PATHS = Object.freeze(Array.from({ length: 6 }, (_, i) => `/p${i}`));
const at = (path, origin) => ({ path, origin });

describe("cache: bounded memory", () => {
  test("maxEntries evicts the least recently used page; a hit counts as use", async () => {
    const r = rig({ paths: PATHS, cache: { maxEntries: 2 } });
    for (const path of ["/p0", "/p1"]) await r.get({}, at(path));
    await assertHit(r, "v1", {}, at("/p0"));
    await r.get({}, at("/p2"));
    assert.deepEqual([r.cache.stats().entries, r.cache.stats().evicted], [2, 1]);
    await assertHit(r, "v1", {}, at("/p0"));
    await assertHit(r, "v1", {}, at("/p2"));
    await assertFetches(r, null, {}, at("/p1"));
  });

  test("maxBytes holds through churn, and counts headers and keys as well as bodies", async () => {
    const maxBytes = 6000;
    const r = rig({ paths: PATHS, cache: { maxBytes, maxVariantsPerUrl: 32 } });
    for (let i = 0; i < 120; i++) {
      const csp = `default-src 'self'; img-src ${"h".repeat((i * 37) % 900)}`;
      r.script(page(`v${i}`, { vary: "Accept-Language", "content-security-policy": csp }, { body: pageHtml(`v${i}`, "x".repeat((i * 53) % 1500)) }));
      assertCompact(await r.get({ "accept-language": `l${i % 40}`, "cache-control": "no-cache" }, at(PATHS[i % 6])), `v${i}`);
      const { bytes, entries, urls } = r.cache.stats();
      assert.ok(bytes <= maxBytes && entries > 0 && urls <= entries, `${i}: ${bytes} bytes`);
    }
    assert.ok(r.cache.stats().evicted > 0);
    r.cache.clear();
    assert.deepEqual([r.cache.stats().bytes, r.cache.stats().entries, r.cache.stats().urls], [0, 0, 0]);

    const sizeWith = async (headers) => {
      const one = rig();
      await warm(one, headers);
      return one.cache.stats().bytes;
    };
    const bare = await sizeWith({});
    assert.ok(bare > byteLength(core.optimizeHtml(pageHtml("v1"))), "metadata is counted");
    assert.ok(await sizeWith({ "content-security-policy": "x".repeat(500) }) >= bare + 500, "headers are counted");
  });

  test("a page over maxEntryBytes is served whole, not stored, and evicts nothing else", async () => {
    const r = rig({ paths: PATHS, cache: { maxEntryBytes: 1024 } });
    for (const path of ["/p0", "/p1"]) await r.get({}, at(path));
    const filler = "y".repeat(5000);
    for (let i = 0; i < 2; i++) {
      r.script(page("big", {}, { body: pageHtml("big", filler) }));
      const result = await assertFetches(r, null, {}, at("/p2"));
      assertCompact(result, "big");
      assert.ok(result.body.includes(filler));
    }
    for (const path of ["/p0", "/p1"]) await assertHit(r, "v1", {}, at(path));
    assert.equal(r.cache.stats().evicted, 0);

    // The small version it replaces is outdated all the same.
    r.script(page("big", {}, { body: pageHtml("big", filler) }));
    assertCompact(await assertFetches(r, '"v1"', { "cache-control": "no-cache" }, at("/p0")), "big");
    await assertGone(r, "", {}, at("/p0"));

    // Headers alone can take an entry over the limit.
    r.script(page("v1", { "content-security-policy": "z".repeat(1024) }));
    await r.get({}, at("/p3"));
    await assertGone(r, "", {}, at("/p3"));
  });

  test("maxVariantsPerUrl bounds one URL's variants without touching other URLs", async () => {
    const r = rig({ paths: PATHS, cache: { maxVariantsPerUrl: 3 }, respond: () => page("v1", { vary: "Accept-Language" }) });
    await r.get({}, at("/p1"));
    for (let i = 0; i < 20; i++) {
      await r.get({ "accept-language": `l${i}` }, at("/p0"));
      assert.ok(r.cache.stats().entries <= 4);
    }
    for (const i of [17, 18, 19]) await assertHit(r, "v1", { "accept-language": `l${i}` }, at("/p0"));
    await assertHit(r, "v1", {}, at("/p1"));
    await assertFetches(r, null, { "accept-language": "l16" }, at("/p0"));
  });

  test("invalidate(url), invalidatePath(pathname) and clear()", async () => {
    const [a, b] = ["https://a.example", "https://b.example"];
    const setup = async () => {
      const r = rig({ paths: PATHS, respond: () => page("v1", { vary: "Accept-Language" }) });
      for (const origin of [a, b]) for (const path of ["/p0", "/p1"]) for (const language of ["en", "fr"]) await r.get({ "accept-language": language }, at(path, origin));
      assert.equal(r.cache.stats().entries, 8);
      return r;
    };
    const english = { "accept-language": "en" };

    let r = await setup();
    assert.equal(r.cache.invalidate(`${a}/p0?utm=1#top`), 2);
    assert.equal(r.cache.invalidate(`${a}/p0`), 0);
    assert.throws(() => r.cache.invalidate("/p0"), TypeError);
    await assertFetches(r, null, english, at("/p0", a));
    await assertHit(r, "v1", english, at("/p0", b));
    await assertHit(r, "v1", english, at("/p1", a));

    r = await setup();
    assert.equal(r.cache.invalidatePath("/p0"), 4);
    for (const origin of [a, b]) {
      await assertFetches(r, null, english, at("/p0", origin));
      await assertHit(r, "v1", english, at("/p1", origin));
    }

    r = await setup();
    const { hits, stored } = r.cache.stats();
    r.cache.clear();
    const after = r.cache.stats();
    assert.deepEqual([after.entries, after.bytes, after.urls, after.invalidated, after.hits, after.stored], [0, 0, 0, 8, hits, stored]);
  });
});

describe("cache: races", () => {
  const PURGES = {
    invalidate: (cache) => cache.invalidate(`${ORIGIN_URL}/pricing`),
    invalidatePath: (cache) => cache.invalidatePath("/pricing"),
    clear: (cache) => cache.clear(),
  };
  for (const [name, purge] of Object.entries(PURGES)) {
    for (const coalesce of [true, false]) {
      test(`${name}() while a 304 is in flight (coalesce: ${coalesce}): the old page is neither served nor kept`, async () => {
        const r = rig({ cache: { coalesce } });
        await warm(r);
        r.clock.advance(60 * SECOND);
        const gate = deferred();
        r.script(gate.promise, page("v2"));
        const pending = r.get();
        assert.deepEqual(r.ifNoneMatch(), [null, '"v1"']);
        purge(r.cache);
        gate.resolve(notModified("v1"));
        assertCompact(await pending, "v2");
        assert.deepEqual(r.ifNoneMatch(), [null, '"v1"', null]);
        assert.equal(r.cache.stats().revalidated, 0);
        assert.equal(r.cache.stats().entries, 0, "a request that began before the purge stores nothing");
        await assertGone(r);
        await assertHit(r, "next");
      });

      test(`${name}() while a 200 is in flight (coalesce: ${coalesce}): served to its reader, not stored`, async () => {
        const r = rig({ cache: { coalesce } });
        const gate = deferred();
        r.script(gate.promise);
        const pending = r.get();
        purge(r.cache);
        assert.equal(r.cache.stats().inflight, 0);
        gate.resolve(page("v1"));
        assertCompact(await pending, "v1");
        assert.equal(r.cache.stats().entries, 0);
        await assertGone(r);
      });
    }
  }

  test("v2 stored while v1's 304 is in flight: v1 is never served", async () => {
    const r = rig();
    await warm(r);
    r.clock.advance(60 * SECOND);
    const gate = deferred();
    r.script(gate.promise);
    const slow = r.get();
    r.script(page("v2"));
    assertCompact(await r.get({ "cache-control": "no-cache" }), "v2");
    gate.resolve(notModified("v1"));
    r.script(page("v2"));
    assertCompact(await slow, "v2");
    assert.deepEqual(r.ifNoneMatch(), [null, '"v1"', '"v1"', null]);
    await assertHit(r, "v2");
  });

  test("a slow old 200 does not replace a newer stored page", async () => {
    const r = rig();
    const gate = deferred();
    r.script(gate.promise, page("v2"));
    const slow = r.get();
    assertCompact(await r.get({ "cache-control": "no-cache" }), "v2");
    gate.resolve(page("v1"));
    assertCompact(await slow, "v1");
    await assertHit(r, "v2");
  });

  test("a page evicted while its 304 is in flight is fetched again, not resurrected", async () => {
    const r = rig({ paths: PATHS, cache: { maxEntries: 1 } });
    await warm(r, {}, {}, at("/p0"));
    r.clock.advance(60 * SECOND);
    const gate = deferred();
    r.script(gate.promise);
    const pending = r.get({}, at("/p0"));
    await r.get({}, at("/p1"));
    gate.resolve(notModified("v1"));
    r.script(page("v2"));
    assertCompact(await pending, "v2");
    assert.equal(r.cache.stats().entries, 1);
  });
});

describe("cache: concurrent revalidations of one stored page", () => {
  const ZERO = { "cache-control": "public, max-age=0" };

  /** v1 stored and never fresh, and two requests whose 304s are still on their way. */
  async function siblings(options = {}, stored = {}) {
    const r = rig(options);
    r.script(page("v1", { ...ZERO, ...stored }));
    await r.get({}, options.paths && at("/p0"));
    const gates = [deferred(), deferred()];
    r.script(...gates.map((gate) => gate.promise));
    const [first, second] = gates.map((gate) => {
      const result = r.get({}, options.paths && at("/p0"));
      return { answer: (response) => { gate.resolve(response); return result; } };
    });
    assert.deepEqual(r.ifNoneMatch(), [null, '"v1"', '"v1"']);
    return { r, first, second };
  }

  /** The headers the stored page has now, seen through a 304 that carries none of them. */
  async function storedHeaders(r) {
    r.script(notModified("v1", ZERO));
    const result = await assertFetches(r, '"v1"');
    assertCompact(result, "v1");
    return result.headers;
  }

  test("304s that arrive out of order: the older one changes nothing and needs no further fetch", async () => {
    const { r, first, second } = await siblings({}, { "x-robots-tag": "all" });
    const newer = await second.answer(notModified("v1", { ...ZERO, "x-robots-tag": "noindex" }));
    const older = await first.answer(notModified("v1", { ...ZERO, "x-robots-tag": "index" }));
    for (const result of [newer, older]) {
      assertCompact(result, "v1");
      assert.equal(result.headers.get("x-robots-tag"), "noindex");
    }
    assert.deepEqual([r.calls.length, r.cache.stats().revalidated, r.cache.stats().stored], [3, 2, 1]);
    assert.equal((await storedHeaders(r)).get("x-robots-tag"), "noindex");
  });

  test("an older 304 does not change how long the page stays fresh either", async () => {
    const { r, first, second } = await siblings();
    await second.answer(notModified("v1", { "cache-control": "public, max-age=10" }));
    await first.answer(notModified("v1", { "cache-control": "public, max-age=300" }));
    r.clock.advance(10 * SECOND - 1);
    await assertHit(r, "v1");
    r.clock.advance(1);
    await storedHeaders(r);
  });

  test("304s in order: the page keeps the headers of both, and the newer one wins", async () => {
    const { r, first, second } = await siblings();
    await first.answer(notModified("v1", { ...ZERO, "x-frame-options": "DENY", "referrer-policy": "origin" }));
    const newer = await second.answer(notModified("v1", { ...ZERO, "x-robots-tag": "noindex", "referrer-policy": "no-referrer" }));
    for (const headers of [newer.headers, await storedHeaders(r)]) {
      assert.deepEqual(["x-frame-options", "x-robots-tag", "referrer-policy"].map((name) => headers.get(name)), ["DENY", "noindex", "no-referrer"]);
    }
    assert.deepEqual([r.calls.length, r.cache.stats().revalidated], [4, 3]);
  });

  test("304s whose combined headers are too large: one full fetch, the page is dropped", async () => {
    const { r, first, second } = await siblings({ cache: { maxEntryBytes: 1024 } });
    await first.answer(notModified("v1", { ...ZERO, "content-security-policy": `img-src ${"x".repeat(350)}` }));
    r.script(page("v2", { "cache-control": "private" }));
    const result = await second.answer(notModified("v1", { ...ZERO, link: `</${"y".repeat(350)}>; rel=preload` }));
    assert.equal(result.body, pageHtml("v2"));
    assert.deepEqual([r.calls.length, r.cache.stats().revalidated, r.cache.stats().entries], [4, 1, 0]);

    const failing = await siblings({ cache: { maxEntryBytes: 1024 } });
    await failing.first.answer(notModified("v1", { ...ZERO, "content-security-policy": `img-src ${"x".repeat(350)}` }));
    failing.r.script(() => { throw new Error("down"); });
    await assert.rejects(failing.second.answer(notModified("v1", { ...ZERO, link: `</${"y".repeat(350)}>; rel=preload` })), /down/);
    assert.equal(failing.r.cache.stats().entries, 0);
  });

  // Each runs after the first 304 renewed the page and before the second arrives.
  const CONFLICTS = [
    ["invalidate()", (r) => r.cache.invalidate(`${ORIGIN_URL}/p0`)],
    ["invalidatePath()", (r) => r.cache.invalidatePath("/p0")],
    ["clear()", (r) => r.cache.clear()],
    ["eviction", (r) => r.get({}, at("/p1")), { maxEntries: 1 }],
    ["eviction, then the same page fetched again", async (r) => {
      await r.get({}, at("/p1"));
      r.script(page("v1", ZERO));
      await assertFetches(r, null, {}, at("/p0"));
    }, { maxEntries: 1 }],
    ["a new 200 with another ETag", async (r) => {
      r.script(page("v2", ZERO));
      await assertFetches(r, '"v1"', {}, at("/p0"));
    }],
    ["a new 200 with the same ETag", async (r) => {
      r.script(page("v1", ZERO, { body: pageHtml("v1-again") }));
      await assertFetches(r, '"v1"', {}, at("/p0"));
    }],
  ];
  for (const [label, conflict, cache = {}] of CONFLICTS) {
    for (const renewedFirst of [true, false]) {
      test(`${label} while a 304 is in flight (renewed before: ${renewedFirst}): the old body is never served`, async () => {
        const { r, first, second } = await siblings({ paths: PATHS, cache });
        if (renewedFirst) assertCompact(await first.answer(notModified("v1", ZERO)), "v1");
        await conflict(r);
        const { revalidated } = r.cache.stats();
        r.script(page("v3", ZERO));
        const before = r.calls.length;
        assertCompact(await second.answer(notModified("v1", ZERO)), "v3");
        assert.deepEqual(r.ifNoneMatch().slice(before), [null]);
        assert.equal(r.cache.stats().revalidated, revalidated);
      });
    }
  }

  for (const [label, headers] of [
    ["private", { "cache-control": "private" }], ["Set-Cookie", { ...ZERO, "set-cookie": "a=b" }],
    ["a nonce CSP", { ...ZERO, "content-security-policy": "script-src 'nonce-x'" }], ["another Vary", { ...ZERO, vary: "Accept-Language" }],
    ["another ETag", { ...ZERO, etag: '"v0"' }],
  ]) {
    test(`a 304 with ${label} makes both requests fetch the page in full, in either order`, async () => {
      for (const order of [["first", "second"], ["second", "first"]]) {
        const { r, ...requests } = await siblings();
        const [unsafe, valid] = order.map((name) => requests[name]);
        r.script(page("v2", ZERO));
        assertCompact(await unsafe.answer(notModified("v1", headers)), "v2");
        r.script(page("v3", ZERO));
        assertCompact(await valid.answer(notModified("v1", ZERO)), "v3");
        assert.deepEqual(r.ifNoneMatch().slice(3), [null, null]);
        assert.equal(r.cache.stats().revalidated, 0);
      }
    });
  }
});

describe("cache: CDN restrictions stored with a page", () => {
  const PUBLIC_300 = { "cache-control": "public, max-age=300" };

  /** v1 with a CDN header, stored. */
  async function stored(headers) {
    const r = rig();
    r.script(page("v1", { ...PUBLIC_300, ...headers }));
    assertCompact(await r.get(), "v1");
    return r;
  }
  async function revalidate(r, headers = {}, label = "") {
    r.script(notModified("v1", { ...PUBLIC_300, ...headers }));
    assertCompact(await assertFetches(r, '"v1"', {}, {}, label), "v1", label);
  }
  /** The page is fresh for exactly this long from now. */
  async function assertFreshFor(r, seconds, label) {
    r.clock.advance(seconds * SECOND - 1);
    await assertHit(r, "v1", {}, {}, label);
    r.clock.advance(1);
  }

  for (const name of CDN_CACHE_HEADERS) {
    test(`a 304 that omits ${name} neither lifts no-cache nor extends max-age`, async () => {
      const never = await stored({ [name]: "no-cache" });
      for (let i = 0; i < 3; i++) await revalidate(never, {}, `no-cache, 304 number ${i}`);

      const short = await stored({ [name]: "max-age=5" });
      await assertFreshFor(short, 5, "after the 200");
      for (let i = 0; i < 3; i++) {
        await revalidate(short, {}, `max-age=5, 304 number ${i}`);
        await assertFreshFor(short, 5, `after 304 number ${i}`);
      }
    });
  }

  test("a 304 that carries the header replaces the stored one, for later 304s too; other CDN headers stay", async () => {
    const r = await stored({ "cdn-cache-control": "max-age=5", "surrogate-control": "max-age=30" });
    await assertFreshFor(r, 5);
    for (const [headers, seconds] of [
      [{ "cdn-cache-control": "max-age=20" }, 20], [{}, 20], [{ "cdn-cache-control": "max-age=60" }, 30], [{ "vercel-cdn-cache-control": "max-age=3" }, 3], [{}, 3],
    ]) {
      await revalidate(r, headers);
      await assertFreshFor(r, seconds, JSON.stringify(headers));
    }
    await revalidate(r, { "cdn-cache-control": "no-cache" });
    await revalidate(r);
    await revalidate(r);
  });

  test("stored CDN headers count towards the size of an entry and are never replayed", async () => {
    const [plain, restricted] = [await stored({}), await stored({ "surrogate-control": "max-age=5" })];
    assert.equal(restricted.cache.stats().bytes - plain.cache.stats().bytes, byteLength("surrogate-controlmax-age=5"));
    assert.equal((await assertHit(restricted, "v1")).headers.has("surrogate-control"), false);
  });
});

describe("cache: invalidations and fetches under way", () => {
  const NO_CACHE = { "cache-control": "no-cache" };
  const NO_STORE = { "cache-control": "no-store" };
  const ZERO = { "cache-control": "public, max-age=0" };
  const urlOf = (path) => `${ORIGIN_URL}${path}`;

  /** What another reader or a purge does to /p1 while /p0 is being fetched. */
  const ELSEWHERE = [
    ["another page answers private", async (r) => {
      r.script(page("mine", { "cache-control": "private" }));
      await assertFetches(r, null, {}, at("/p1"));
    }],
    ["another page is purged", async (r) => { r.cache.invalidate(urlOf("/p1")); }],
    ["another path is purged", async (r) => { r.cache.invalidatePath("/p1"); }],
    // Enough URLs to be sure that one shares the counter of /p0.
    ["many other pages are purged", async (r) => { for (let i = 0; i < 4096; i++) r.cache.invalidate(urlOf(`/other-${i}`)); }],
  ];
  for (const [label, elsewhere] of ELSEWHERE) {
    test(`${label} during a no-cache refresh: the new version is stored`, async () => {
      const r = rig({ paths: PATHS });
      await warm(r, {}, {}, at("/p0"));
      const gate = deferred();
      r.script(gate.promise);
      const refresh = r.get(NO_CACHE, at("/p0"));
      await elsewhere(r);
      gate.resolve(page("v2"));
      assertCompact(await refresh, "v2");
      await assertHit(r, "v2", {}, at("/p0"));
    });

    test(`${label} while a max-age=0 page is revalidated: its 304 is enough`, async () => {
      const r = rig({ paths: PATHS });
      r.script(page("v1", ZERO));
      await r.get({}, at("/p0"));
      const gate = deferred();
      r.script(gate.promise);
      const pending = r.get({}, at("/p0"));
      await elsewhere(r);
      const before = r.calls.length;
      gate.resolve(notModified("v1", ZERO));
      assertCompact(await pending, "v1");
      assert.equal(r.calls.length, before, "no further fetch");
      assert.equal(r.cache.stats().revalidated, 1);
    });
  }

  test("a no-cache refresh overtaken by its own purge leaves no old version behind", async () => {
    const r = rig({ paths: PATHS });
    await warm(r, {}, {}, at("/p0"));
    const gate = deferred();
    r.script(gate.promise);
    const refresh = r.get(NO_CACHE, at("/p0"));
    r.cache.invalidate(urlOf("/p0"));
    gate.resolve(page("v2"));
    assertCompact(await refresh, "v2");
    assert.deepEqual([r.cache.stats().stored, r.cache.stats().entries, r.cache.stats().invalidated], [1, 0, 1]);
    await assertGone(r, "", {}, at("/p0"));
  });

  test("a refresh overtaken by a purge does not remove a version fetched after the purge", async () => {
    const r = rig();
    await warm(r);
    const gate = deferred();
    r.script(gate.promise, page("v3"));
    const refresh = r.get(NO_CACHE);
    r.cache.clear();
    assertCompact(await r.get(), "v3");
    gate.resolve(page("v2"));
    assertCompact(await refresh, "v2");
    await assertHit(r, "v3");
  });

  const big = (headers = {}) => page("v2", headers, { body: pageHtml("v2", "y".repeat(5000)) });
  const NEWER = [
    ["a no-store answer", NO_STORE, () => page("v2")],
    ["a conditional request's 200", { "if-none-match": '"v0"' }, () => page("v2")],
    ["a refresh whose body is over maxEntryBytes", NO_CACHE, () => big()],
    ["a refresh whose headers take it over maxEntryBytes", NO_CACHE, () => page("v2", { "content-security-policy": "z".repeat(1024) })],
  ];
  for (const coalesce of [true, false]) {
    for (const [label, headers, answer] of NEWER) {
      test(`${label} keeps an older first fetch from storing the old page (coalesce: ${coalesce})`, async () => {
        const r = rig({ cache: { coalesce, maxEntryBytes: 1024 } });
        const gate = deferred();
        r.script(gate.promise, answer());
        const slow = r.get();
        assertCompact(await r.get(headers), "v2");
        gate.resolve(page("v1"));
        assertCompact(await slow, "v1");
        assert.deepEqual([r.cache.stats().stored, r.cache.stats().entries, r.cache.stats().inflight], [0, 0, 0]);
        await assertGone(r);
      });
    }
  }

  test("readers waiting for a fetch that a no-store answer overtook fetch the page themselves", async () => {
    const r = rig();
    const gate = deferred();
    r.script(gate.promise, page("v2"), page("v2"));
    const [slow, waiter] = [r.get(), r.get()];
    assertCompact(await r.get(NO_STORE), "v2");
    assertCompact(await waiter, "v2");
    gate.resolve(page("v1"));
    assertCompact(await slow, "v1");
    await assertHit(r, "v2");
  });

  test("a no-store answer that arrives late does not stop a fetch sent after it", async () => {
    const r = rig();
    const gates = [deferred(), deferred()];
    r.script(...gates.map((gate) => gate.promise));
    const [noStore, later] = [r.get(NO_STORE), r.get()];
    gates[0].resolve(page("v1"));
    assertCompact(await noStore, "v1");
    gates[1].resolve(page("v2"));
    assertCompact(await later, "v2");
    await assertHit(r, "v2");
  });

  test("a no-store or conditional 200 that contradicts the page drops it even if it cannot be processed", async () => {
    for (const headers of [NO_STORE, { "if-none-match": '"v0"' }]) {
      const run = async (answer) => {
        const cache = createCompactHtmlCache({ now: createClock() });
        const resolve = (init, response, transform) =>
          cache.resolve({ request: new Request("https://a.example/x", { headers: init }), fetchUpstream: async () => response, transform });
        await resolve({}, page("v1"), async (response) => ({ response, rewritten: true }));
        await assert.rejects(resolve(headers, answer, async () => { throw new Error("transform"); }), /transform/);
        return cache.stats().entries;
      };
      assert.equal(await run(page("v2")), 0);
      assert.equal(await run(page("v2", { vary: "Accept-Language" })), 0);
      assert.equal(await run(page("v1")), 1, "the same version is still fresh");
    }
  });
});

describe("cache: what a newer answer outdates", () => {
  const NO_CACHE = { "cache-control": "no-cache" };
  const NO_STORE = { "cache-control": "no-store" };
  const LANGUAGE = { vary: "Accept-Language" };
  const [en, fr] = ["en", "fr"].map((language) => ({ "accept-language": language }));
  const FILLER = "y".repeat(5000);
  const big = (version, headers = {}) => page(version, headers, { body: pageHtml(version, FILLER) });

  /** One valid event per reader, in order, each with the exact sizes of the page that reader got. */
  function assertEvents(r, pages) {
    const sizes = pages.map(([version, filler]) => [byteLength(pageHtml(version, filler)), byteLength(core.optimizeHtml(pageHtml(version, filler)))]);
    assert.deepEqual(r.events.map((e) => [e.result, e.htmlBytesBefore, e.htmlBytesAfter]), sizes.map((size) => ["compact", ...size]));
    for (const event of r.events) assert.deepEqual(validateEvent(event), { ok: true });
  }

  /** What stats().bytes is when only this page is stored. */
  async function bytesOf(response, headers) {
    const r = rig();
    r.script(response);
    await r.get(headers);
    assert.equal(r.cache.stats().entries, 1);
    return r.cache.stats().bytes;
  }

  const UNTAGGED = { "cache-control": "public, max-age=300", etag: null };
  const ASKS = [["If-Modified-Since", { "if-modified-since": httpDate(T0) }], ["no-store", NO_STORE]];
  for (const [label, headers] of ASKS) {
    test(`${label}: a 200 without an ETag does not confirm a stored page without one; other variants stay`, async () => {
      const untagged = { ...UNTAGGED, ...LANGUAGE };
      const r = rig();
      r.script(page("v1", untagged), page("v1", untagged), page("v2", untagged), page("v2", untagged));
      await r.get(en);
      await r.get(fr);
      assertCompact(await assertFetches(r, null, { ...en, ...headers }), "v2");
      const { entries, invalidated, bytes } = r.cache.stats();
      assert.deepEqual([entries, invalidated, bytes], [1, 1, await bytesOf(page("v1", untagged), fr)]);
      await assertHit(r, "v1", fr);
      assertCompact(await assertFetches(r, null, en), "v2");
      await assertHit(r, "v2", en);
      assertEvents(r, [["v1"], ["v1"], ["v2"], ["v1"], ["v2"], ["v2"]]);
    });

    test(`${label}: that holds when the new page cannot be processed`, async () => {
      const cache = createCompactHtmlCache({ now: createClock() });
      const resolve = (init, version, transform = async (response) => ({ response, rewritten: true })) => cache.resolve({
        request: new Request("https://a.example/x", { headers: init }), fetchUpstream: async () => page(version, { ...UNTAGGED, ...LANGUAGE }), transform,
      });
      await resolve(en, "v1");
      await resolve(fr, "v1");
      await assert.rejects(resolve({ ...en, ...headers }, "v2", async () => { throw new Error("transform"); }), /transform/);
      assert.equal((await resolve(fr, "v2")).cacheStatus, "hit");
      const next = await resolve(en, "v2");
      assert.deepEqual([next.cacheStatus, await next.response.text()], ["miss", pageHtml("v2")]);
    });
  }

  test("a forced fetch drops a fresh untagged page when its 200 cannot be processed, not when there is no answer", async () => {
    const cache = createCompactHtmlCache({ now: createClock() });
    const fail = async () => { throw new Error("failed"); };
    const resolve = (headers, fetchUpstream, transform = async (response) => ({ response, rewritten: true })) =>
      cache.resolve({ request: new Request("https://a.example/x", { headers }), fetchUpstream, transform });
    const answer = (version) => async () => page(version, { ...UNTAGGED, ...LANGUAGE });
    await resolve(en, answer("v1"));
    await resolve(fr, answer("v1"));
    for (const control of ["no-cache", "max-age=0", "min-fresh=600"]) {
      await assert.rejects(resolve({ ...en, "cache-control": control }, fail), /failed/);
      assert.equal((await resolve(en, fail)).cacheStatus, "hit", control);
    }
    await assert.rejects(resolve({ ...en, ...NO_CACHE }, answer("v2"), fail), /failed/);
    assert.equal((await resolve(fr, fail)).cacheStatus, "hit", "the other variant stays");
    assert.equal((await resolve(en, answer("v2"))).cacheStatus, "miss");
  });

  test("an oversized variant leaves the other variants alone, and drops its own older version", async () => {
    const r = rig({ cache: { maxEntryBytes: 1024 } });
    r.script(page("v1", LANGUAGE), big("big", LANGUAGE));
    await r.get(en);
    const { bytes } = r.cache.stats();
    assertCompact(await assertFetches(r, null, fr), "big");
    assert.deepEqual([r.cache.stats().entries, r.cache.stats().bytes, r.cache.stats().invalidated], [1, bytes, 0]);
    await assertHit(r, "v1", en);
    assertEvents(r, [["v1"], ["big", FILLER], ["v1"]]);

    // Even with the same ETag: it has shown that this version no longer fits.
    r.script(page("v1", LANGUAGE), big("v1", LANGUAGE));
    await r.get(fr);
    assert.equal(r.cache.stats().entries, 2);
    await r.get({ ...fr, ...NO_CACHE });
    assert.deepEqual([r.cache.stats().entries, r.cache.stats().bytes, r.cache.stats().invalidated], [1, bytes, 1]);
    await assertHit(r, "v1", en);

    // Another Vary outdates every variant selected by the old one.
    r.script(big("big"));
    await r.get(fr);
    assert.deepEqual([r.cache.stats().entries, r.cache.stats().bytes], [0, 0]);
  });

  test("a slow oversized 200 does not drop a newer version", async () => {
    const r = rig({ cache: { maxEntryBytes: 1024 } });
    const gate = deferred();
    r.script(gate.promise, page("v2"));
    const slow = r.get();
    assertCompact(await r.get(NO_CACHE), "v2");
    gate.resolve(big("v1"));
    assertCompact(await slow, "v1");
    assert.deepEqual([r.cache.stats().entries, r.cache.stats().invalidated], [1, 0]);
    await assertHit(r, "v2");
    assertEvents(r, [["v2"], ["v1", FILLER], ["v2"]]);
  });

  test("an oversized 200 stops older first fetches of its own variant only", async () => {
    const r = rig({ cache: { maxEntryBytes: 1024 } });
    const gates = [deferred(), deferred()];
    r.script(...gates.map((gate) => gate.promise), big("v2", LANGUAGE));
    const pending = [r.get(en), r.get(fr)];
    await r.get({ ...en, ...NO_CACHE });
    for (const gate of gates) gate.resolve(page("v1", LANGUAGE));
    for (const result of await Promise.all(pending)) assertCompact(result, "v1");
    assert.deepEqual([r.cache.stats().stored, r.cache.stats().entries], [1, 1]);
    await assertHit(r, "v1", fr);
    await assertGone(r, "", en);
  });

  test("a no-store 200 with the same ETag leaves every 304 under way valid", async () => {
    const zero = { "cache-control": "public, max-age=0" };
    const r = rig();
    r.script(page("v1", zero));
    await r.get();
    const gate = deferred();
    r.respond = async () => { await gate.promise; return notModified("v1", zero); };
    const pending = Array.from({ length: 12 }, () => r.get());
    r.script(page("v1", zero));
    assertCompact(await r.get(NO_STORE), "v1");
    const { bytes } = r.cache.stats();
    gate.resolve();
    for (const result of await Promise.all(pending)) assertCompact(result, "v1");
    assert.deepEqual(r.ifNoneMatch(), [null, ...Array(12).fill('"v1"'), null]);
    const stats = r.cache.stats();
    assert.deepEqual([stats.revalidated, stats.stored, stats.misses, stats.invalidated, stats.bytes], [12, 1, 1, 0, bytes]);
    assertEvents(r, Array(14).fill(["v1"]));
  });

  test("a revalidation that a newer 200 confirmed does not store an older 200 with another ETag", async () => {
    const r = rig();
    await warm(r);
    const gate = deferred();
    r.script(gate.promise, page("v1"));
    const refresh = r.get(NO_CACHE);
    await r.get(NO_STORE);
    gate.resolve(page("v0"));
    assertCompact(await refresh, "v0");
    assert.equal(r.cache.stats().stored, 1);
    await assertGone(r);
  });

  test("an older first fetch of another variant is not stored under a Vary that has since changed", async () => {
    const r = rig();
    const gate = deferred();
    r.script(gate.promise, page("v2", LANGUAGE));
    const slow = r.get(fr);
    await r.get({ ...en, ...NO_STORE });
    gate.resolve(page("v1"));
    assertCompact(await slow, "v1");
    assert.equal(r.cache.stats().entries, 0);
    await assertGone(r, "", en);
  });

  test("another ETag on a reader's 304 leaves another variant's forced 304 valid", async () => {
    const r = rig();
    r.script(page("v1", LANGUAGE), page("v1", LANGUAGE));
    await r.get(en);
    await r.get(fr);
    const gate = deferred();
    r.script(gate.promise, notModified("v2-en", LANGUAGE));
    const pending = r.get({ ...fr, ...NO_CACHE });
    assert.equal((await r.get({ ...en, "if-none-match": '"v2-en"' })).status, 304);
    assert.deepEqual([r.cache.stats().entries, r.cache.stats().invalidated], [1, 1]);
    gate.resolve(notModified("v1", LANGUAGE));
    assertCompact(await pending, "v1");
    assert.deepEqual([r.calls.length, r.cache.stats().revalidated], [4, 1], "no further fetch");
    await assertHit(r, "v1", fr);
    await assertGone(r, "", en);
  });

  test("coalesce: false: an older no-store answer does not stop a newer fetch from storing", async () => {
    const r = rig({ cache: { coalesce: false } });
    const gates = [deferred(), deferred()];
    r.script(...gates.map((gate) => gate.promise));
    const [older, newer] = [r.get(NO_STORE), r.get()];
    gates[0].resolve(page("v1"));
    assertCompact(await older, "v1");
    gates[1].resolve(page("v2"));
    assertCompact(await newer, "v2");
    await assertHit(r, "v2");
    assertEvents(r, [["v1"], ["v2"], ["v2"]]);
  });

  test("beyond the ceiling on tracked fetches, any purge stops the untracked ones and only those", async () => {
    const TRACKED = 256;
    const EXTRA = 40;
    const all = Array.from({ length: TRACKED + EXTRA }, (_, i) => `/f${i}`);
    const start = () => {
      const cache = createCompactHtmlCache({ now: createClock(), coalesce: false, maxInflight: 1, maxEntries: 1000 });
      const gate = deferred();
      const resolve = (path, headers, fetchUpstream = async () => page("v2")) => cache.resolve({
        request: new Request(`https://a.example${path}`, { headers }), fetchUpstream, transform: async (response) => ({ response, rewritten: true }),
      });
      const pending = all.map((path) => resolve(path, {}, () => gate.promise.then(() => page("v1"))));
      const finish = async () => { gate.resolve(); await Promise.all(pending); return cache.stats(); };
      return { cache, resolve, finish };
    };
    assert.equal((await start().finish()).entries, all.length, "without a purge all of them store");

    const elsewhere = start();
    elsewhere.cache.invalidatePath("/elsewhere");
    assert.equal(elsewhere.cache.stats().inflight, 0);
    assert.equal((await elsewhere.finish()).entries, TRACKED);
    for (const path of [all[0], all[TRACKED - 1]]) assert.equal((await elsewhere.resolve(path)).cacheStatus, "hit", path);
    assert.equal((await elsewhere.resolve(all[TRACKED])).cacheStatus, "miss");

    // Room again: a fetch is tracked, so a purge elsewhere no longer stops it.
    const gate = deferred();
    const late = elsewhere.resolve("/late", {}, () => gate.promise);
    elsewhere.cache.invalidatePath("/elsewhere");
    gate.resolve(page("v1"));
    await late;
    assert.equal((await elsewhere.resolve("/late")).cacheStatus, "hit");

    for (const act of [
      (run, path) => { run.cache.invalidate(`https://a.example${path}`); },
      (run, path) => run.resolve(path, NO_STORE),
    ]) {
      const run = start();
      for (const path of [all[0], all.at(-1)]) await act(run, path);
      await run.finish();
      for (const path of [all[0], all.at(-1)]) assert.equal((await run.resolve(path)).cacheStatus, "miss", path);
      assert.equal((await run.resolve(all[1])).cacheStatus, "hit");
    }
    const cleared = start();
    cleared.cache.clear();
    assert.equal((await cleared.finish()).entries, 0);
  });
});

describe("cache: very long header values", () => {
  const SPACES = " ".repeat(30_000);

  test("long runs of whitespace are refused without scanning them again and again", async () => {
    const started = performance.now();
    const encoded = rig();
    const value = `gzip${SPACES}x`;
    assertCompact(await encoded.get({ "accept-encoding": value }), "v1");
    assert.equal(encoded.calls[0].headers.get("accept-encoding"), value, "sent as it is");

    const { host } = new URL(ORIGIN_URL);
    const r = rig();
    await warm(r);
    for (const headers of [
      { "x-forwarded-host": `${host}${SPACES}x` }, { "x-forwarded-proto": `https${SPACES}x` }, { "x-forwarded-port": `443${SPACES}x` },
      { forwarded: `host=${host};${SPACES}x` }, { forwarded: `for=${"a".repeat(3000)}` },
    ]) {
      await assertFetches(r, null, headers, {}, Object.keys(headers)[0]);
      await assertHit(r, "v1");
    }

    // Vary has no length limit, so this is the trimming itself: about a minute when it is quadratic.
    const vary = rig();
    vary.script(page("v1", { vary: `Accept-Encoding,a${" ".repeat(400_000)}b` }));
    await vary.get();
    assert.equal(vary.cache.stats().entries, 0);
    assert.ok(performance.now() - started < 5000);
  });

  test("an Accept-Encoding of up to 2048 characters is still parsed", async () => {
    for (const [length, sent] of [[2048, () => "identity"], [2049, (value) => value]]) {
      const r = rig();
      const value = `gzip,${" ".repeat(length - 7)}br`;
      assert.equal(value.length, length);
      await r.get({ "accept-encoding": value });
      assert.equal(r.calls[0].headers.get("accept-encoding"), sent(value), String(length));
    }
  });
});

describe("cache: coalescing", () => {
  const readers = Object.entries(USER_AGENTS.readers);

  test("concurrent misses share one fetch; every reader gets its own Response and event", async () => {
    const r = rig();
    const gate = deferred();
    r.script(gate.promise);
    const pending = readers.map(([, ua]) => r.send({ "user-agent": ua }));
    assert.deepEqual([r.calls.length, r.cache.stats().inflight], [1, 1]);
    r.clock.advance(SECOND);
    gate.resolve(page("v1", { "x-request-id": "leader", "server-timing": "db;dur=9" }));
    const responses = await Promise.all(pending);
    assert.equal(new Set(responses).size, readers.length);
    const [, ...waiters] = await Promise.all(responses.map(read));
    for (const result of waiters) {
      assertCompact(result, "v1");
      assert.deepEqual([...result.headers.keys()], ["cache-control", "content-type", "vary"]);
    }
    assert.equal(r.calls.length, 1);
    assert.deepEqual(r.events.map((e) => e.reader).sort(), readers.map(([name]) => name).sort());
    const [htmlBytesBefore, htmlBytesAfter] = [byteLength(pageHtml("v1")), byteLength(waiters[0].body)];
    for (const event of r.events) {
      assert.deepEqual(validateEvent(event), { ok: true });
      assert.deepEqual({ ...event, reader: null }, {
        schema: "marque.response.v1", ts: "2026-12-22T12:00:01Z", environment: "production", adapter: "vercel", page: "/pricing",
        reader: null, result: "compact", reason: "optimized", htmlBytesBefore, htmlBytesAfter,
      });
    }
    const { coalesced, misses, inflight } = r.cache.stats();
    assert.deepEqual({ coalesced, misses, inflight }, { coalesced: 2, misses: 1, inflight: 0 });
  });

  test("concurrent revalidations share one 304", async () => {
    const r = rig();
    await warm(r);
    r.clock.advance(60 * SECOND);
    const gate = deferred();
    r.script(gate.promise);
    const pending = [r.get(), r.get(), r.get()];
    gate.resolve(notModified("v1"));
    for (const result of await Promise.all(pending)) assertCompact(result, "v1");
    assert.deepEqual(r.ifNoneMatch(), [null, '"v1"']);
  });

  test("a page that is never fresh is not waited for: each reader revalidates at once", async () => {
    const zero = { "cache-control": "public, max-age=0" };
    const r = rig();
    r.script(page("v1", zero));
    await r.get();
    const gate = deferred();
    r.respond = async () => { await gate.promise; return notModified("v1", zero); };
    const pending = [r.get(), r.get(), r.get()];
    assert.deepEqual(r.ifNoneMatch(), [null, '"v1"', '"v1"', '"v1"']);
    gate.resolve();
    const results = await Promise.all(pending);
    for (const result of results) assertCompact(result, "v1");
    assert.equal(r.calls.length, 4, "three 304s and no further 200");
    const { revalidated, misses, stored, entries } = r.cache.stats();
    assert.deepEqual({ revalidated, misses, stored, entries }, { revalidated: 3, misses: 1, stored: 1, entries: 1 });
    assert.equal(r.events.length, 4);
    for (const event of r.events) {
      assert.deepEqual(validateEvent(event), { ok: true });
      assert.deepEqual([event.result, event.htmlBytesBefore, event.htmlBytesAfter], ["compact", byteLength(pageHtml("v1")), byteLength(results[0].body)]);
    }
  });

  test("cold misses that differ in a possible Vary header are not coalesced", async () => {
    const r = rig();
    r.respond = (request) => page(request.headers.get("accept-language") ?? "none", { vary: "Accept-Language" });
    const languages = ["en", "fr", "", null];
    const pending = languages.map((l) => r.get(l === null ? {} : { "accept-language": l }));
    assert.equal(r.calls.length, languages.length);
    const results = await Promise.all(pending);
    results.forEach((result, i) => assertCompact(result, languages[i] ?? "none"));
  });

  const UNSHAREABLE = [
    ["private", { "cache-control": "private" }], ["Set-Cookie", { "set-cookie": "a=b" }], ["Vary: Cookie", { vary: "Cookie" }],
    ["nonce CSP", { "content-security-policy": "script-src 'nonce-1'" }], ["500", {}, { status: 500 }], ["404", {}, { status: 404 }],
  ];
  for (const [label, headers, init] of UNSHAREABLE) {
    test(`a leader's ${label} response is never shared: each waiter fetches its own`, async () => {
      const r = rig();
      const gate = deferred();
      r.script(gate.promise);
      const pending = [0, 1, 2, 3].map(() => r.get());
      assert.equal(r.calls.length, 1);
      let n = 0;
      r.respond = () => page(`own-${++n}`, headers, init);
      gate.resolve(page("leader", headers, init));
      const results = await Promise.all(pending);
      assert.equal(r.calls.length, 4);
      const versions = results.map((result) => /<h1>Plans ([^<]*)<\/h1>/.exec(result.body)[1]);
      assert.deepEqual(versions.sort(), ["leader", "own-1", "own-2", "own-3"]);
      assert.deepEqual([r.cache.stats().entries, r.cache.stats().coalesced], [0, 0]);
    });
  }

  test("a leader's error is its own: waiters fetch for themselves", async () => {
    const r = rig();
    const boom = new Error("reset");
    const gate = deferred();
    r.script(gate.promise);
    const [leader, ...waiters] = [r.get(), r.get(), r.get()];
    gate.reject(boom);
    await assert.rejects(leader, (error) => error === boom);
    for (const result of await Promise.all(waiters)) assertCompact(result, "v1");
    assert.equal(r.calls.length, 3);
    assert.deepEqual(r.events.map((e) => e.reason).sort(), ["optimized", "optimized", "upstream_error"]);
    assert.equal(r.cache.stats().inflight, 0);
  });

  test("waiters released by a purge fetch the page again instead of sharing the old one", async () => {
    const r = rig();
    const gate = deferred();
    r.script(gate.promise);
    const [leader, waiter] = [r.get(), r.get()];
    r.script(page("v2"));
    r.cache.clear();
    assertCompact(await waiter, "v2");
    gate.resolve(page("v1"));
    assertCompact(await leader, "v1");
    await assertHit(r, "v2");
  });

  test("maxCoalescedWaiters: readers beyond it fetch for themselves", async () => {
    for (const [maxCoalescedWaiters, fetches] of [[2, 3], [0, 5]]) {
      const r = rig({ cache: { maxCoalescedWaiters } });
      const gate = deferred();
      r.respond = async () => { await gate.promise; return page("v1"); };
      const pending = [1, 2, 3, 4, 5].map(() => r.get());
      assert.equal(r.calls.length, fetches);
      gate.resolve();
      for (const result of await Promise.all(pending)) assertCompact(result, "v1");
      assert.equal(r.calls.length, fetches);
    }
  });

  /** One fetch per path in flight at once, two of which others may wait for. */
  function overflow() {
    const r = rig({ paths: PATHS, cache: { maxInflight: 2 } });
    const gates = new Map(PATHS.map((path) => [path, deferred()]));
    r.respond = (request) => gates.get(new URL(request.url).pathname).promise;
    const pending = PATHS.map((path) => {
      const result = r.get({}, at(path));
      assert.ok(r.cache.stats().inflight <= 2);
      return result;
    });
    assert.equal(r.calls.length, PATHS.length);
    assert.equal(r.cache.stats().inflight, 2);
    const finish = async () => {
      for (const [i, path] of PATHS.entries()) {
        gates.get(path).resolve(page("v1"));
        assertCompact(await pending[i], "v1");
        assert.ok(r.cache.stats().inflight <= 2);
      }
      assert.equal(r.cache.stats().inflight, 0);
    };
    return { r, finish };
  }

  test("maxInflight: fetches beyond it still run, and still store", async () => {
    const { r, finish } = overflow();
    await finish();
    assert.equal(r.cache.stats().entries, PATHS.length);
  });

  test("maxInflight: a purge during overflow keeps the fetches beyond it from storing", async () => {
    const cleared = overflow();
    cleared.r.cache.clear();
    await cleared.finish();
    assert.equal(cleared.r.cache.stats().entries, 0);

    const { r, finish } = overflow();
    r.cache.invalidate(`${ORIGIN_URL}/p5`); // beyond the first two
    await finish();
    await assertHit(r, "v1", {}, at("/p0"));
    await assertHit(r, "v1", {}, at("/p1"));
    r.respond = () => page("next");
    assertCompact(await assertFetches(r, null, {}, at("/p5")), "next");
  });

  test("coalesce: false sends every fetch, and a purge still stops them all from storing", async () => {
    for (const purge of [false, true]) {
      const r = rig({ cache: { coalesce: false } });
      const gate = deferred();
      r.respond = async () => { await gate.promise; return page("v1"); };
      const pending = [r.get(), r.get(), r.get()];
      assert.deepEqual([r.calls.length, r.cache.stats().inflight], [3, 0]);
      if (purge) r.cache.clear();
      gate.resolve();
      for (const result of await Promise.all(pending)) assertCompact(result, "v1");
      assert.equal(r.cache.stats().entries, purge ? 0 : 1);
    }
  });
});

// --- 10. Uncompressed fetches ------------------------------------------------

describe("Accept-Encoding: identity on cache-managed upstream reads", () => {
  const COMPRESSED = "gzip, br";
  const ZERO = { "cache-control": "public, max-age=0, must-revalidate", vary: "Accept-Encoding" };
  const encodings = (calls) => calls.map((call) => call.headers.get("accept-encoding"));

  /** As a Vercel deployment behaves: a compressed 200 has a weak ETag, its 304 a strong one. */
  function weakeningOrigin(request) {
    const compressed = request.headers.get("accept-encoding") !== "identity";
    const etag = compressed ? 'W/"same"' : '"same"';
    if (request.headers.get("if-none-match") === etag) return notModified("same", ZERO);
    // fetch() has already decoded the body but keeps Content-Encoding.
    return page("same", { ...ZERO, etag, ...(compressed && { "content-encoding": "br" }) });
  }

  /** Three visits by a reader that accepts compression. */
  async function visits(cache, headers = {}) {
    const calls = [];
    const statuses = [];
    const events = [];
    const upstream = async (request) => {
      calls.push(request);
      const response = weakeningOrigin(request);
      statuses.push(response.status);
      return response;
    };
    const analytics = { onEvent: (event) => { events.push(event); }, now: createClock() };
    const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream, decodedUpstream: true, analytics, cache });
    const results = [];
    for (let i = 0; i < 3; i++) {
      results.push(await read(await GET(new Request(`${ORIGIN_URL}/api/marque/pricing`, {
        headers: { "user-agent": READER_UA, "accept-encoding": COMPRESSED, ...headers },
      }))));
    }
    return { calls, statuses, events, results };
  }

  function assertReaders({ results, events }) {
    for (const result of results) {
      assertCompact(result, "same");
      assert.equal(result.headers.get("vary"), "Accept-Encoding, User-Agent");
      for (const name of ["etag", "last-modified", "content-encoding", "content-length"]) assert.equal(result.headers.has(name), false, name);
      assert.equal(result.body, results[0].body);
    }
    assert.equal(events.length, 3);
    for (const event of events) {
      assert.deepEqual(validateEvent(event), { ok: true });
      assert.deepEqual([event.result, event.reason, event.htmlBytesBefore, event.htmlBytesAfter],
        ["compact", "optimized", byteLength(pageHtml("same")), byteLength(results[0].body)]);
    }
  }

  test("an origin that weakens only compressed ETags is revalidated with one 304 per visit", async () => {
    const instance = createCompactHtmlCache();
    for (const cache of [true, instance]) {
      const run = await visits(cache);
      assert.deepEqual(run.statuses, [200, 304, 304]);
      assert.deepEqual(encodings(run.calls), ["identity", "identity", "identity"]);
      assert.deepEqual(run.calls.map((call) => call.headers.get("if-none-match")), [null, '"same"', '"same"']);
      assertReaders(run);
    }
    assert.deepEqual([instance.stats().revalidated, instance.stats().misses], [2, 1]);
  });

  test("requestIdentityEncoding: false keeps the reader's header; the mismatched 304s are still refused", async () => {
    const cache = createCompactHtmlCache({ requestIdentityEncoding: false });
    const run = await visits(cache);
    assert.deepEqual(run.statuses, [200, 304, 200, 304, 200]);
    assert.deepEqual(encodings(run.calls), Array(5).fill(COMPRESSED));
    assertReaders(run);
    assert.deepEqual([cache.stats().revalidated, cache.stats().misses], [0, 3]);
  });

  test("with the cache off the reader's header is never replaced", async () => {
    for (const cache of [undefined, false]) {
      const run = await visits(cache);
      assert.deepEqual(run.statuses, [200, 200, 200]);
      assert.deepEqual(encodings(run.calls), Array(3).fill(COMPRESSED));
      assertReaders(run);

      const browser = await visits(cache, { "user-agent": BROWSER_UA });
      assert.deepEqual(encodings(browser.calls), Array(3).fill(COMPRESSED));
      for (const result of browser.results) {
        assert.equal(result.body, pageHtml("same"));
        assert.equal(result.headers.has("content-encoding"), false);
      }
    }
  });

  test("the full fetch after an unusable or outdated 304 is uncompressed too", async () => {
    const headers = { "accept-encoding": COMPRESSED };
    const refused = rig();
    refused.script(page("v1", ZERO), notModified("v1", { ...ZERO, etag: 'W/"v1"' }), page("v2", ZERO));
    await refused.get(headers);
    assertCompact(await refused.get(headers), "v2");

    const purged = rig();
    const gate = deferred();
    purged.script(page("v1", ZERO), gate.promise, page("v2", ZERO));
    await purged.get(headers);
    const pending = purged.get(headers);
    purged.cache.clear();
    gate.resolve(notModified("v1", ZERO));
    assertCompact(await pending, "v2");

    for (const r of [refused, purged]) {
      assert.deepEqual(r.ifNoneMatch(), [null, '"v1"', null]);
      assert.deepEqual(encodings(r.calls), ["identity", "identity", "identity"]);
    }
  });

  // [label, request headers, target, cache options]
  const UNMANAGED = [
    ["no-store", { "cache-control": "no-store" }],
    ["If-None-Match", { "if-none-match": '"x"' }],
    ["If-Modified-Since", { "if-modified-since": httpDate(T0) }],
    ["If-Match", { "if-match": '"x"' }],
    ["If-Unmodified-Since", { "if-unmodified-since": httpDate(T0) }],
    ["Range", { range: "bytes=0-9" }],
    ["Cookie", { cookie: "a=b" }],
    ["Authorization", { authorization: "Bearer x" }],
    ["RSC", { rsc: "1" }],
    ["cf-access-other", { "cf-access-other": "x" }],
    ["a query string", {}, { path: "/pricing?plan=team" }],
    ["no-transform", { "cache-control": "no-transform" }],
    ["malformed Cache-Control", { "cache-control": 'a="x' }],
    ["a browser", { "user-agent": BROWSER_UA }],
    ["HEAD", {}, { method: "HEAD" }],
    ["POST", {}, { method: "POST" }],
    ["another origin than allowedOrigins", {}, {}, { allowedOrigins: ["https://a.example"] }],
    ["an X-Forwarded-Host that disagrees", { "x-forwarded-host": "evil.example" }],
  ];
  for (const [label, headers, target, cache] of UNMANAGED) {
    test(`the reader's header goes to the origin unchanged: ${label}`, async () => {
      for (const value of [COMPRESSED, "identity;q=0", "", null]) {
        const r = rig({ cache });
        await r.get({ ...headers, ...(value !== null && { "accept-encoding": value }) }, target);
        assert.deepEqual(encodings(r.calls), [value]);
      }
    });
  }

  test("loadPage and the reader's own Request keep the original header", async () => {
    const seen = [];
    const calls = [];
    const { GET } = createHandler({
      paths: ENROLLED_PATHS, cache: true,
      loadPage: async (path, request) => { seen.push(request); return null; },
      upstream: async (request) => { calls.push(request); return page("v1"); },
    });
    const request = new Request(`${ORIGIN_URL}/api/marque/pricing`, { headers: { "user-agent": READER_UA, "accept-encoding": COMPRESSED } });
    assertCompact(await read(await GET(request)), "v1");
    assert.deepEqual(encodings([...seen, request]), [COMPRESSED, COMPRESSED]);
    assert.deepEqual(encodings(calls), ["identity"]);
  });

  test("resolve() passes both overrides on every call, and null for a request it does not manage", async () => {
    const cache = createCompactHtmlCache({ now: createClock() });
    const inits = [];
    const resolve = (headers = {}, url = "https://a.example/x") => cache.resolve({
      request: new Request(url, { headers }),
      fetchUpstream: async (init) => { inits.push(init); return init.ifNoneMatch ? notModified("v1", ZERO) : page("v1", ZERO); },
      transform: async (response) => ({ response, rewritten: true }),
    });
    await resolve();
    await resolve();
    await resolve({ "accept-encoding": "*;q=0" });
    await resolve({ "cache-control": "no-store" });
    await resolve({ "if-match": '"x"' });
    await resolve({}, "https://a.example/x?q=1");
    const none = { ifNoneMatch: null, acceptEncoding: null };
    assert.deepEqual(inits, [
      { ifNoneMatch: null, acceptEncoding: "identity" }, { ifNoneMatch: '"v1"', acceptEncoding: "identity" }, { ifNoneMatch: '"v1"', acceptEncoding: null },
      none, none, none,
    ]);
  });

  const ALLOWS = [
    null, "", "   ", "gzip, br", "gzip, deflate, br, zstd", "identity", "gzip, identity;q=0.5, *;q=0", "gzip, *;q=0.5", "*", "gzip; q=0.5",
    "IDENTITY;Q=0.001, *;q=0", "gzip,, br", "identity;q=1, identity;q=1.0",
  ];
  const REFUSES = [
    "identity;q=0", "gzip, identity;q=0", "identity;q=0.000, *;q=1", "*;q=0", "gzip, br, *;q=0", "gzip, br, *;q=0.0", "Identity;Q=0",
    "gzip;q=abc", "gzip;q=1.5", "gzip;q=2", "gzip;q=0.1234", "gzip;q=", "gzip;foo=1", "gzip;q=1;q=1", "gzip; q = 0.5",
    "identity;q=1, identity;q=0", "*;q=1, *;q=0", ",", "gzip, bad coding", "gzip\x01",
  ];
  test("an Accept-Encoding that allows an uncompressed page is replaced", async () => {
    for (const value of ALLOWS) {
      const r = rig();
      assertCompact(await r.get(value === null ? {} : { "accept-encoding": value }), "v1");
      assert.deepEqual(encodings(r.calls), ["identity"], JSON.stringify(value));
    }
  });
  test("one that refuses it, or is malformed or contradictory, is sent as it is", async () => {
    for (const value of REFUSES) {
      const r = rig();
      assertCompact(await r.get({ "accept-encoding": value }), "v1");
      assert.deepEqual(encodings(r.calls), [value], JSON.stringify(value));
    }
  });

  test("first fetches with and without the replacement are not coalesced", async () => {
    for (const [requestIdentityEncoding, fetches] of [[true, ["identity", "*;q=0"]], [false, ["gzip"]]]) {
      const r = rig({ cache: { requestIdentityEncoding } });
      const gate = deferred();
      r.respond = async () => { await gate.promise; return page("v1"); };
      const pending = ["gzip", "*;q=0", "br"].map((value) => r.get({ "accept-encoding": value }));
      assert.deepEqual(encodings(r.calls), fetches);
      gate.resolve();
      for (const result of await Promise.all(pending)) assertCompact(result, "v1");
      assert.equal(r.calls.length, fetches.length);
    }
  });
});

// --- 11. Routes and analytics ------------------------------------------------

describe("cache: through createHandleRequest", () => {
  const V1 = { html: PRICING_HTML, etag: '"pricing-v3"' };
  const V2 = { html: PRICING_HTML.replaceAll("$49/seat/mo", "$59/seat/mo"), etag: '"pricing-v4"' };
  const compactOf = ({ html }) => core.optimizeHtml(html);

  /** The Kestrel origin with ETag support, behind a shared cache, behind Vercel routing and Marque. */
  function deployment(options = {}) {
    const d = { clock: createClock(), events: [], calls: [], current: V1 };
    const app = async (request) => {
      const origin = await fetchOrigin(request);
      if (new URL(request.url).pathname !== "/pricing") return origin;
      const headers = new Headers(origin.headers);
      headers.set("etag", d.current.etag);
      headers.set("content-length", String(byteLength(d.current.html)));
      if (request.headers.get("if-none-match") === d.current.etag) {
        for (const name of ["content-length", "content-type"]) headers.delete(name);
        return new Response(null, { status: 304, headers });
      }
      return new Response(origin.body && d.current.html, { status: origin.status, headers });
    };
    d.app = app;
    d.publish = (version) => {
      d.current = version;
      d.shared = createSharedCache(app);
    };
    d.publish(V1);
    const upstream = async (request) => {
      d.calls.push(request);
      return request.headers.has("if-none-match") ? app(request) : d.shared.fetch(request);
    };
    d.cache = createCompactHtmlCache({ now: d.clock, absentOnlyVaryHeaders: FRAMEWORK_HEADERS });
    const analytics = { onEvent: (event) => { d.events.push(event); }, now: d.clock, pageAliases: { "/pricing": "plans" } };
    d.route = createHandleRequest({ paths: ENROLLED_PATHS, upstream, analytics, cache: d.cache, ...options });
    d.reader = (family, spec = {}) => d.route(makeRequest({ path: "/pricing", ua: USER_AGENTS.readers[family], ...spec }));
    return d;
  }

  const event = (reader, ms, version, fields = {}) => ({
    schema: "marque.response.v1", ts: `${new Date(ms).toISOString().slice(0, 19)}Z`, environment: "production", adapter: "vercel",
    page: "plans", reader, result: "compact", reason: "optimized",
    htmlBytesBefore: byteLength(version.html), htmlBytesAfter: byteLength(compactOf(version)), ...fields,
  });

  async function assertBrowser(d, version) {
    const response = await d.route(makeRequest({ path: "/pricing", ua: BROWSER_UA }));
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    assert.equal(response.headers.get("etag"), version.etag);
    assert.ok(isSharedCacheable(response));
    assert.equal(await response.text(), version.html);
    for (const entry of d.shared.stored(`${ORIGIN_URL}/pricing`)) assert.equal(entry.text, version.html, "the shared cache holds only the origin page");
  }

  test("reader families share pages, browsers in between always get the full public page, one event per reader", async () => {
    const d = deployment();
    const want = [];
    const visit = async (family, version, selfFetches) => {
      await assertBrowser(d, version);
      const before = d.calls.length;
      const response = await d.reader(family);
      assert.deepEqual(d.calls.slice(before).map((c) => [c.headers.get(BYPASS_HEADER), c.headers.get("if-none-match")]), selfFetches);
      assert.equal(isSharedCacheable(response), false);
      if (version === V1) await assertOptimized(response.clone(), "/pricing");
      assert.equal(await response.text(), compactOf(version));
      want.push(event(family, d.clock.ms, version));
      await assertBrowser(d, version);
    };
    await visit("Claude-User", V1, [["1", null]]);
    d.clock.advance(5 * SECOND);
    await visit("ChatGPT-User", V1, []);
    d.clock.advance(5 * SECOND);
    await visit("Perplexity-User", V1, []);
    d.clock.advance(300 * SECOND);
    await visit("ChatGPT-User", V1, [["1", V1.etag]]);
    await visit("Claude-User", V1, []);
    d.publish(V2);
    d.clock.advance(300 * SECOND);
    await visit("Perplexity-User", V2, [["1", V1.etag]]);
    await visit("ChatGPT-User", V2, []);

    assert.deepEqual(d.events, want);
    for (const e of d.events) assert.deepEqual(validateEvent(e), { ok: true });
    const { hits, misses, revalidated, revalidationReplaced } = d.cache.stats();
    assert.deepEqual({ hits, misses, revalidated, revalidationReplaced }, { hits: 4, misses: 2, revalidated: 1, revalidationReplaced: 1 });
  });

  const UNSAFE = [
    { headers: { cookie: "a=b" } }, { headers: { authorization: "Bearer x" } }, { headers: { rsc: "1" } }, { headers: { "next-router-prefetch": "1" } },
    { headers: { "x-preview": "1" } }, { headers: { range: "bytes=0-9" } }, { headers: { "cf-access-jwt-assertion": "jwt" } },
    { headers: { "x-nextjs-data": "1" } }, { path: "/pricing?plan=team" }, { headers: { "cache-control": "no-transform" } },
    { headers: { "if-none-match": V1.etag } }, { method: "HEAD" }, { method: "POST", body: "a=b" },
  ];
  test("unsafe requests get the origin's own answer and neither use nor change the cache, cold or warm", async () => {
    for (const spec of UNSAFE) {
      const label = JSON.stringify(spec);
      const d = deployment();
      const check = async () => {
        const before = d.calls.length;
        const got = await d.reader("Claude-User", spec);
        const origin = await d.app(makeRequest({ path: "/pricing", ua: READER_UA, ...spec }));
        assert.equal(d.calls.length, before + 1, `${label}: reached the origin once`);
        assert.equal(got.status, origin.status, label);
        assert.deepEqual([...got.headers], [...origin.headers], label);
        assert.equal(await got.text(), await origin.text(), label);
        const { hits, stored } = d.cache.stats();
        return { hits, stored };
      };
      assert.deepEqual(await check(), { hits: 0, stored: 0 }, label);
      await assertOptimized(await d.reader("Claude-User"), "/pricing");
      assert.deepEqual(await check(), { hits: 0, stored: 1 }, label);
      const before = d.calls.length;
      await assertOptimized(await d.reader("ChatGPT-User"), "/pricing");
      assert.equal(d.calls.length, before, `${label}: the public page is still cached`);
      await assertBrowser(d, V1);
    }
  });

  test("coalesced readers each emit their own event with the page's exact sizes", async () => {
    const d = deployment();
    const families = Object.keys(USER_AGENTS.readers);
    const responses = await Promise.all(families.map((family) => d.reader(family)));
    for (const response of responses) await assertOptimized(response, "/pricing");
    assert.equal(d.calls.length, 1);
    assert.equal(d.cache.stats().coalesced, families.length - 1);
    const byReader = (a, b) => a.reader.localeCompare(b.reader);
    assert.deepEqual(d.events.sort(byReader), families.map((family) => event(family, T0, V1)).sort(byReader));
  });

  for (const frontCache of [false, true]) {
    test(`two instances share one store: the second serves what the first fetched (frontCache: ${frontCache})`, async () => {
      const shared = sharedStore();
      const options = { store: shared.store, frontCache, now: () => T0, storeTimeoutMs: PATIENT };
      const a = deployment({ cache: options });
      const cache = createCompactHtmlCache({ absentOnlyVaryHeaders: FRAMEWORK_HEADERS, ...options });
      const b = deployment({ cache });

      await assertOptimized(await a.reader("Claude-User"), "/pricing");
      assert.equal(a.calls.length, 1);
      await assertBrowser(b, V1);
      for (const family of ["ChatGPT-User", "Perplexity-User"]) {
        const response = await b.reader(family);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.match(response.headers.get("vary"), /(?:^|, )User-Agent(?:,|$)/i);
        assert.equal(isSharedCacheable(response), false);
        await assertOptimized(response.clone(), "/pricing");
        assert.equal(await response.text(), compactOf(V1));
      }
      assert.equal(b.calls.filter((c) => c.headers.has(BYPASS_HEADER)).length, 0, "no self-fetch");
      for (const d of [a, b]) await assertBrowser(d, V1);

      assert.deepEqual(a.events, [event("Claude-User", T0, V1)]);
      assert.deepEqual(b.events, [event("ChatGPT-User", T0, V1), event("Perplexity-User", T0, V1)]);
      for (const e of [...a.events, ...b.events]) assert.deepEqual(validateEvent(e), { ok: true });
      const { hits, misses, frontHits, storeErrors } = cache.stats();
      assert.deepEqual({ hits, misses, frontHits, storeErrors }, { hits: 2, misses: 0, frontHits: frontCache ? 1 : 0, storeErrors: 0 });
    });
  }

  test("an origin that answers an unconditional fetch with 304 is one upstream_5xx event", async () => {
    const events = [];
    const upstream = async () => notModified("v1");
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream, analytics: { onEvent: (e) => { events.push(e); }, now: () => T0 }, cache: true });
    assert.equal((await route(makeRequest({ path: "/pricing", ua: READER_UA }))).status, 502);
    assert.deepEqual(events, [event("Claude-User", T0, V1, { page: "/pricing", result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null })]);
    assert.deepEqual(validateEvent(events[0]), { ok: true });
  });
});

// --- 12. Shared stores --------------------------------------------------------

describe("cache: a store shared by several instances", () => {
  const NEXT_VARY = "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch";
  const LONG = Object.freeze({ "cache-control": "public, max-age=3600" });
  const SECRET = /secret/;
  const instance = (shared, options = {}, rest = {}) => rig({ cache: { store: shared.store, storeTimeoutMs: PATIENT, ...options }, ...rest });

  /** The last event: this reader got this compact page, with its exact sizes. */
  function assertEvent(r, version, body, label) {
    const e = r.events.at(-1);
    assert.deepEqual(validateEvent(e), { ok: true }, label);
    const { result, reason, htmlBytesBefore, htmlBytesAfter } = e;
    assert.deepEqual({ result, reason, htmlBytesBefore, htmlBytesAfter }, {
      result: "compact", reason: "optimized", htmlBytesBefore: byteLength(pageHtml(version)), htmlBytesAfter: byteLength(body),
    }, label);
  }

  for (const frontCache of [false, true]) {
    describe(`frontCache: ${frontCache}`, () => {
      for (const [name, purge] of [
        ["invalidate", (cache) => cache.invalidate(`${ORIGIN_URL}/pricing`)],
        ["invalidatePath", (cache) => cache.invalidatePath("/pricing")],
        ["clear", (cache) => cache.clear()],
      ]) {
        test(`${name}() on one instance holds for the next request on the other`, async () => {
          const shared = sharedStore();
          const [a, b] = [instance(shared, { frontCache }), instance(shared, { frontCache })];
          await warm(a);
          await assertHit(b, "v1");
          await assertHit(a, "v1");
          await purge(b.cache);
          a.script(page("v2"));
          assertCompact(await assertFetches(a, null), "v2");
          await assertHit(b, "v2");
          assert.equal(b.calls.length, 0);
          assert.deepEqual([a.cache.stats().storeErrors, b.cache.stats().storeErrors], [0, 0]);
        });
      }

      test("a purge from outside, by a cache on the same store and scope, reaches handlers made from options", async () => {
        const shared = sharedStore();
        const scope = { store: shared.store, storeTimeoutMs: PATIENT, namespace: "site", version: "dpl_1" };
        const r = rig({ cacheOption: (now) => ({ ...scope, frontCache, now }) });
        await warm(r);
        await createCompactHtmlCache({ ...scope, version: "dpl_2" }).invalidatePath("/pricing");
        await assertHit(r, "v1", undefined, undefined, "another version");
        await createCompactHtmlCache(scope).invalidatePath("/pricing");
        await assertGone(r);
      });

      test("options passed to createHandler() store pages with the Vary that Next.js adds", async () => {
        const shared = sharedStore();
        const open = (options) => rig({
          cacheOption: (now) => ({ store: shared.store, storeTimeoutMs: PATIENT, frontCache, now, ...options }),
          respond: () => page("v1", { vary: NEXT_VARY }),
        });
        const [a, b] = [open(), open()];
        assertCompact(await assertFetches(a, null), "v1");
        const hit = await assertHit(b, "v1");
        assert.equal(hit.headers.get("vary"), `${NEXT_VARY}, User-Agent`);
        assertEvent(b, "v1", hit.body);
        for (const name of FRAMEWORK_HEADERS) assert.equal((await assertFetches(b, null, { [name]: "1" })).body, pageHtml("v1"), name);

        const own = open({ namespace: "own", absentOnlyVaryHeaders: [] });
        for (let i = 0; i < 2; i++) await assertFetches(own, null, undefined, undefined, "the caller's own list wins");
      });

      test("deployments with different versions share nothing, purges included", async () => {
        const shared = sharedStore();
        const [one, two] = ["dpl_1", "dpl_2"].map((version) => instance(shared, { frontCache, version }));
        one.script(page("one"));
        two.script(page("two"));
        assertCompact(await assertFetches(one, null), "one");
        assertCompact(await assertFetches(two, null), "two");
        for (const [r, own, other, otherPage] of [[one, "one", two, "two"], [two, "two", one, "one"]]) {
          for (const purge of [(c) => c.invalidate(`${ORIGIN_URL}/pricing`), (c) => c.invalidatePath("/pricing"), (c) => c.clear()]) {
            await assertHit(r, own);
            await purge(r.cache);
            await assertHit(other, otherPage);
            r.script(page(own));
            assertCompact(await assertFetches(r, null), own);
          }
        }
      });

      const failing = () => { throw new Error("secret"); };
      const FAULTS = [
        ["every operation throws", failing],
        ["every operation hangs", () => ({ value: new Promise(() => {}) }), { storeTimeoutMs: 100 }],
        ["every result has getters that throw", () => ({
          value: Object.defineProperties({}, Object.fromEntries(["entries", "order", "stored", "invalidated", "valid"]
            .map((name) => [name, { enumerable: true, get: failing }]))),
        })],
      ];
      for (const [label, fault, options = {}] of FAULTS) {
        test(`${label}: readers get the compact page from the origin, and the store is used again afterwards`, async (t) => {
          const alive = setInterval(() => {}, SECOND); // store timeouts do not keep the process alive
          t.after(() => clearInterval(alive));
          const shared = sharedStore();
          const failures = [];
          const r = instance(shared, { frontCache, onStoreError: (failure) => { failures.push(failure); }, ...options });
          await instance(shared).get(); // v1 is in the store
          shared.fault = fault;
          for (const version of ["v2", "v3"]) {
            r.script(page(version));
            const before = r.cache.stats().storeErrors;
            const result = await assertFetches(r, null, undefined, undefined, label);
            assertCompact(result, version, label);
            assertEvent(r, version, result.body, label);
            assert.doesNotMatch(result.body + JSON.stringify([...result.headers]), SECRET);
            assert.ok(r.cache.stats().storeErrors > before, label);
          }
          assert.equal(r.events.length, 2);
          assert.equal(failures.length, r.cache.stats().storeErrors);
          assert.doesNotMatch(JSON.stringify([failures, r.events]), SECRET);

          shared.fault = null;
          r.script(page("v4"));
          assertCompact(await assertFetches(r, null, undefined, undefined, "v1 does not come back"), "v4");
          await assertHit(instance(shared, { frontCache }), "v4", undefined, undefined, "for every instance");
        });
      }

      test("a getUrl() result with a getter that throws costs one trip to the origin", async () => {
        const shared = sharedStore();
        const failures = [];
        const r = instance(shared, { frontCache, onStoreError: (failure) => { failures.push(failure); } });
        await instance(shared).get();
        shared.fault = (method) => (method === "getUrl" ? { value: { get entries() { throw new Error("secret"); } } } : null);
        r.script(page("v2"));
        const result = await assertFetches(r, null);
        assertCompact(result, "v2");
        assertEvent(r, "v2", result.body);
        assert.doesNotMatch(result.body + JSON.stringify([[...result.headers], r.events, failures]), SECRET);
        assert.deepEqual([failures, r.cache.stats().storeErrors], [[{ op: "getUrl", reason: "invalid_result" }], 1]);
        shared.fault = null;
        r.script(page("v3"));
        assertCompact(await assertFetches(r, null), "v3");
        await assertHit(r, "v3");
      });

      test("a page withdrawn while the store was down does not come back with it", async () => {
        const shared = sharedStore();
        const r = instance(shared, { frontCache, maxTtlMs: 3600 * SECOND });
        await warm(r, LONG);
        shared.fault = failing;
        r.script(page("v2", { "cache-control": "private, no-store" }));
        const withdrawn = await assertFetches(r, null, { "cache-control": "no-cache" });
        assert.equal(withdrawn.body, pageHtml("v2"), "not public, so not rewritten either");
        assert.equal(shared.memory.stats().entries, 1, "the store still holds v1");
        shared.fault = null;
        r.script(page("v3", LONG));
        assertCompact(await assertFetches(r, null), "v3");
        await assertHit(r, "v3");
      });
    });
  }

  test("a store or a cache from another installed copy of marque/cache works", async (t) => {
    // Real files elsewhere on disk: a query string on index.mjs would still share memory.mjs and the rest.
    const root = await mkdtemp(path.join(tmpdir(), "marque-installed-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const dir of ["cache", "core"]) await cp(fileURLToPath(new URL(`../../${dir}/`, import.meta.url)), path.join(root, dir), { recursive: true });
    const other = await import(pathToFileURL(path.join(root, "cache/index.mjs")).href);
    for (const name of ["createCompactHtmlCache", "createMemoryCacheStore"]) assert.notEqual(other[name], cacheModule[name], name);

    const respond = () => page("v1", { vary: NEXT_VARY });
    const memory = other.createMemoryCacheStore();
    for (const [label, cacheOption] of [
      ["store", (now) => ({ store: other.createMemoryCacheStore(), now })],
      ["store behind a front cache", (now) => ({ store: memory, frontCache: true, storeTimeoutMs: PATIENT, now })],
      ["cache", (now) => other.createCompactHtmlCache({ absentOnlyVaryHeaders: FRAMEWORK_HEADERS, now })],
      ["cache on a store of this copy", (now) => other.createCompactHtmlCache({
        absentOnlyVaryHeaders: FRAMEWORK_HEADERS, store: sharedStore().store, frontCache: createMemoryCacheStore(), storeTimeoutMs: PATIENT, now,
      })],
    ]) {
      const r = rig({ cacheOption, respond });
      assertCompact(await assertFetches(r, null, undefined, undefined, label), "v1", label);
      const hit = await assertHit(r, "v1", undefined, undefined, label);
      assertEvent(r, "v1", hit.body, label);
    }
    assert.equal(memory.stats().entries, 1);

    const real = other.createCompactHtmlCache();
    const r = rig({ cacheOption: () => real });
    await r.get();
    assert.equal(real.stats().stored, 1, "the caller's own cache is used, not a new one");
    assert.equal(real.invalidatePath("/pricing"), 1);
    for (const value of [Object.create(real), { ...real }, Object.fromEntries(Object.keys(real).map((name) => [name, () => {}]))]) {
      assert.equal(isCompactHtmlCache(value), false);
      assert.throws(() => createHandler({ paths: ENROLLED_PATHS, cache: value }), { name: "TypeError", message: /^marque: / });
    }
  });
});
