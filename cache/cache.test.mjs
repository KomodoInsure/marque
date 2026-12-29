// The provider-independent cache: module boundaries, options, the synchronous
// memory path, every store through the conformance suite, and what happens when a
// store fails, hangs or lies. Offline; page lifetimes run on an injected clock.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as cacheModule from "./index.mjs";
import { runCacheStoreConformanceTests } from "./conformance.mjs";
import { LAYERED_STORE_INTERNAL } from "./front.mjs";
import { MEMORY_STORE_SYNC } from "./memory.mjs";
import * as policy from "./policy.mjs";

const {
  DEFAULT_CACHE_OPTIONS, DEFAULT_MEMORY_STORE_OPTIONS, createCompactHtmlCache, createLayeredCacheStore, createMemoryCacheStore,
  isCacheStore, isCompactHtmlCache, isLayeredCacheStore, isMemoryCacheStore,
} = cacheModule;

const T0 = Date.UTC(2026, 11, 22, 12, 0, 0);
const SECOND = 1000;
const URL_X = "https://a.example/x";
const SCOPE = Object.freeze({ namespace: "default", version: "1" });
const PUBLIC_60 = "public, max-age=60";
const NO_CACHE = { "cache-control": "no-cache" };

const page = (version, headers = {}) => new Response(version, {
  headers: Object.entries({ "content-type": "text/html", "cache-control": PUBLIC_60, etag: `"${version}"`, ...headers }).filter(([, value]) => value !== null),
});
const notModified = (version, headers = {}) =>
  new Response(null, { status: 304, headers: { "cache-control": PUBLIC_60, etag: `"${version}"`, ...headers } });

function createClock(ms = T0) {
  const clock = () => clock.ms;
  clock.ms = ms;
  clock.advance = delta => { clock.ms += delta; };
  return clock;
}

/** A cache with a scripted origin; `respond` answers once the queue is empty. */
function rig({ create = createCompactHtmlCache, transform, ...options } = {}) {
  const clock = createClock();
  const queue = [];
  const failures = [];
  const r = { clock, calls: [], failures, respond: () => page("v1") };
  r.cache = create({
    now: clock, storeTimeoutMs: 10_000, onStoreError: failure => { failures.push(failure); }, ...options,
  });
  r.script = (...answers) => { queue.push(...answers); };
  r.send = (headers = {}, url = URL_X) => r.cache.resolve({
    request: new Request(url, { headers }),
    fetchUpstream: async ({ ifNoneMatch }) => {
      r.calls.push(ifNoneMatch);
      const next = queue.length > 0 ? queue.shift() : r.respond;
      return typeof next === "function" ? next() : next;
    },
    transform: transform ?? (async response => ({ response, rewritten: response.status === 200 })),
  });
  r.get = async (headers, url) => {
    const result = await r.send(headers, url);
    return [result.cacheStatus, await result.response.text()];
  };
  return r;
}

const isPromise = value => value instanceof Promise;
const rejects = (options, label) =>
  assert.throws(() => createCompactHtmlCache(options), { name: "TypeError", message: /^marque: / }, label ?? JSON.stringify(options));

/** Any store with every method behind a promise that settles later, and only plain JSON and bytes crossing over. */
function createRemoteStore(memory = createMemoryCacheStore()) {
  const pause = () => new Promise(resolve => { setImmediate(resolve); });
  const json = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const send = entry => policy.deserializeEntry(policy.serializeEntryMeta(entry), policy.decodeBase64(policy.encodeBase64(entry.bodyBytes)));
  const context = ({ varyValues, ...rest }) => json(rest);
  const remote = method => async (...args) => {
    await pause();
    const passed = args.map(arg => (arg?.bodyBytes ? send(arg) : typeof arg === "object" ? context(arg) : arg));
    const result = await memory[method](...passed);
    await pause();
    if (result?.entries) return { ...json({ ...result, entries: undefined }), entries: result.entries.map(send) };
    if (result?.entry) return { ...json({ ...result, entry: undefined }), entry: send(result.entry) };
    return json(result);
  };
  return Object.fromEntries(["getUrl", "put", "invalidateUrl", "invalidatePath", "clear", "beginFetch", "renew", "supersede", "validate", "deleteEntry"]
    .map(method => [method, remote(method)]));
}

/** The least a store can be: five methods, no tokens, no order and no counts. */
function createMinimalStore() {
  const scopes = new Map();
  const pagesOf = scope => {
    const key = policy.scopeKey(scope);
    if (!scopes.has(key)) scopes.set(key, new Map());
    return scopes.get(key);
  };
  return {
    async getUrl(url, { scope }) { return { entries: [...(pagesOf(scope).get(url)?.values() ?? [])] }; },
    async put(entry, { scope, maxVariantsPerUrl }) {
      const pages = pagesOf(scope);
      const variants = new Map([...(pages.get(entry.canonicalUrl) ?? [])].filter(([, e]) => e.varySignature === entry.varySignature));
      variants.delete(entry.variantKey);
      while (variants.size >= maxVariantsPerUrl) variants.delete(variants.keys().next().value);
      pages.set(entry.canonicalUrl, variants.set(entry.variantKey, entry));
      return { stored: true };
    },
    async invalidateUrl(url, { scope }) { pagesOf(scope).delete(url); },
    async invalidatePath(pathname, { scope }) {
      for (const url of [...pagesOf(scope).keys()]) if (new URL(url).pathname === pathname) pagesOf(scope).delete(url);
    },
    async clear({ scope }) { pagesOf(scope).clear(); },
  };
}

// --- Modules -------------------------------------------------------------------

describe("cache modules", () => {
  const importsOf = source =>
    [...source.matchAll(/^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm)].map(([, specifier]) => specifier);
  const read = name => readFile(new URL(name, import.meta.url), "utf8");

  test("the runtime modules use Web APIs only and never load a backend", async () => {
    const want = {
      "policy.mjs": ["../core/negotiation.mjs", "../core/policy.mjs"], "memory.mjs": ["./policy.mjs"], "front.mjs": ["./memory.mjs", "./policy.mjs"],
      "index.mjs": ["./front.mjs", "./memory.mjs", "./policy.mjs"],
    };
    for (const [name, specifiers] of Object.entries(want)) {
      const source = await read(name);
      for (const text of ['"node:', "process.", "Buffer", "require(", "import(", "redis.mjs"]) assert.ok(!source.includes(text), `${name}: ${text}`);
      assert.deepEqual([...new Set(importsOf(source))].sort(), specifiers, name);
    }
  });

  test("the cache loads core's header rules only, never its HTML or Markdown code", async () => {
    const seen = new Set();
    const visit = async url => {
      if (seen.has(url.href)) return;
      seen.add(url.href);
      for (const specifier of importsOf(await readFile(url, "utf8"))) await visit(new URL(specifier, url));
    };
    await visit(new URL("index.mjs", import.meta.url));
    const root = new URL("../", import.meta.url).href;
    assert.deepEqual([...seen].map(href => href.slice(root.length)).filter(file => !file.startsWith("cache/")).sort(),
      ["core/agents.mjs", "core/negotiation.mjs", "core/policy.mjs", "core/reader.mjs"]);
  });

  test("index.mjs exports the public names", () => {
    assert.deepEqual(Object.keys(cacheModule).sort(), [
      "DEFAULT_CACHE_OPTIONS", "DEFAULT_MEMORY_STORE_OPTIONS", "createCompactHtmlCache", "createLayeredCacheStore", "createMemoryCacheStore",
      "isCacheStore", "isCompactHtmlCache", "isLayeredCacheStore", "isMemoryCacheStore",
    ]);
  });

  test("nothing asks for random numbers before the first request: some hosts forbid that at import", t => {
    t.mock.method(globalThis.crypto, "getRandomValues", () => { throw new Error("not in global scope"); });
    const store = createMemoryCacheStore();
    for (const options of [{}, { store }, { store, frontCache: true }]) createCompactHtmlCache(options).stats();
  });
});

// --- Policy helpers --------------------------------------------------------------

describe("cache policy helpers", () => {
  test("base64 round-trips bodies of any size and refuses anything else", () => {
    for (const length of [0, 1, 2, 3, 255, 0x8000, 0x8001, 700_001]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 31) % 256);
      const text = policy.encodeBase64(bytes);
      assert.deepEqual([text.length % 4, policy.decodeBase64(text)], [0, bytes], String(length));
    }
    for (const value of ["a", "ab=c", "ab c", "ab\n=", "====", "a===", "YQ", "é===", null, undefined, 5, {}]) assert.equal(policy.decodeBase64(value), null, String(value));
  });

  test("scopes: valid names only, and keys that never collide", () => {
    assert.deepEqual({ ...policy.normalizeScope() }, SCOPE);
    assert.ok(Object.isFrozen(policy.normalizeScope({ namespace: "a.B_c:-1" })));
    for (const value of ["", "a b", "a/b", "é", "x".repeat(65), "a\0", null, 1, {}]) {
      for (const name of ["namespace", "version"]) assert.throws(() => policy.normalizeScope({ [name]: value }), { name: "TypeError", message: /^marque: / });
    }
    assert.notEqual(policy.scopeKey({ namespace: "a:b", version: "c" }), policy.scopeKey({ namespace: "a", version: "b:c" }));
    assert.match(policy.randomHex(8), /^[0-9a-f]{16}$/);
    assert.notEqual(policy.randomHex(), policy.randomHex());
    for (const value of ["", "https://a.example/", "é"]) for (const buckets of [1, 7, 256]) assert.ok(policy.urlBucket(value, buckets) < buckets);
  });

  test("isCacheStore: five methods, and optional ones only as functions", () => {
    const store = createMinimalStore();
    for (const good of [store, { ...store, validate: undefined }, createMemoryCacheStore(), createRemoteStore()]) assert.equal(isCacheStore(good), true);
    for (const name of Object.keys(store)) assert.equal(isCacheStore({ ...store, [name]: undefined }), false, name);
    for (const name of ["beginFetch", "renew", "supersede", "validate", "deleteEntry", "stats"]) assert.equal(isCacheStore({ ...store, [name]: null }), false, name);
    for (const value of [null, undefined, {}, [], "redis", () => {}]) assert.equal(isCacheStore(value), false);
  });

  test("an entry survives serialization, and its lifetimes are cut to the reading cache's limits", async () => {
    const memory = createMemoryCacheStore();
    const r = rig({ store: memory });
    r.script(page("v1", { vary: "Accept-Language", "cdn-cache-control": "max-age=50", "x-robots-tag": "noindex" }));
    await r.get({ "accept-language": "de" });
    const { entries: [entry] } = await memory.getUrl(URL_X, { scope: SCOPE, nowMs: T0 });
    assert.ok(Object.isFrozen(entry) && Object.isFrozen(entry.replayHeaders[0]) && Object.isFrozen(entry.splitting));
    assert.match(entry.lineageId, /^[0-9a-f]{16}:1$/);
    const copy = policy.deserializeEntry(policy.serializeEntryMeta(entry), entry.bodyBytes);
    assert.deepEqual(copy, entry);
    const config = policy.normalizeCacheOptions({});
    assert.deepEqual(policy.validateStoredEntry(copy, config, URL_X), entry);

    const strict = policy.normalizeCacheOptions({ maxTtlMs: 5 * SECOND, maxStaleRevalidateMs: 10 * SECOND });
    const clamped = policy.validateStoredEntry(copy, strict, URL_X);
    assert.deepEqual([clamped.freshUntilMs - T0, clamped.staleUntilMs - T0], [5 * SECOND, 15 * SECOND]);
    for (const json of ["", "null", "[]", "5", "{", undefined]) assert.equal(policy.deserializeEntry(json, entry.bodyBytes), null);
  });

  test("an entry is written as releases before 0.5 read it, and names its format and actions only when it has to", async () => {
    assert.equal(policy.CACHE_FORMAT_VERSION, 1);
    const metaOf = async (options, extra = {}) => {
      const store = createMemoryCacheStore();
      const transform = async response => ({ response, rewritten: true, ...extra });
      await rig({ store, transform, ...options }).get({ "accept-language": "de" });
      const { entries: [entry] } = await store.getUrl(URL_X, { scope: SCOPE, nowMs: T0 });
      const json = policy.serializeEntryMeta(entry);
      assert.deepEqual(policy.deserializeEntry(json, entry.bodyBytes), entry);
      assert.deepEqual(policy.validateStoredEntry(policy.deserializeEntry(json, entry.bodyBytes), policy.normalizeCacheOptions(options), URL_X), entry);
      return json.replace(/"lineageId":"[0-9a-f]{16}:1"/, '"lineageId":"L"');
    };
    const wire = (version, size, more = "") =>
      `{"formatVersion":${version},"key":"https://a.example/x\\u0000\\u001f","canonicalUrl":"https://a.example/x","pathname":"/x","varySignature":"",` +
      `"variantKey":"\\u001f","splitting":[],"absent":[],"variant":"","etag":"\\"v1\\"","initialAgeMs":0,"responseTimeMs":${T0},"freshUntilMs":${T0 + 60 * SECOND},` +
      `"staleUntilMs":${T0 + 3660 * SECOND},"requiresRevalidation":false,"cdnHeaders":[],"replayHeaders":[["content-type","text/html"]],"compactVary":"User-Agent",` +
      `"order":1,"lineageId":"L","htmlBytesBefore":null,"htmlBytesAfter":2,"sizeBytes":${size}${more}}`;
    assert.equal(await metaOf({}), wire(1, 205));
    assert.equal(await metaOf({}, { deliveredActions: [] }), wire(1, 205));
    assert.equal(await metaOf({ representation: "html" }), wire(2, 209, ',"representation":"html","deliveredActions":[]'));
    assert.equal(await metaOf({}, { deliveredActions: [{ endpoint: "/a", format: "html" }] }),
      wire(2, 215, ',"representation":"html","deliveredActions":[{"endpoint":"/a","format":"html"}]'));
  });

  test("isCompactMarkdownType: Markdown in a charset core reads, written without a fault", () => {
    for (const value of [
      "text/markdown", "TEXT/MarkDown", " text/markdown ", "text/markdown;", "text/markdown; charset=utf-8", "text/markdown;charset=UTF-8", 'text/markdown ; charset="utf-8"',
      'text/markdown; charset="u\\tf-8"', "text/markdown; CHARSET=utf8", "text/markdown; charset=us-ascii", "text/markdown; charset=ascii", "text/markdown; charset=unicode-1-1-utf-8",
      "text/markdown; charset=unicode11utf8", "text/markdown; charset=unicode20utf8", "text/markdown; charset=x-unicode20utf8",
      "text/markdown; variant=GFM; charset=utf-8", 'text/markdown; note="charset=latin1; x"; charset=utf-8',
    ]) assert.deepEqual([policy.isCompactMarkdownType(value), policy.representationOfType(value)], [true, "markdown"], value);
    for (const value of [
      null, undefined, 5, {}, ["text/markdown"], "", "text/html", "text/plain", "text/markdownx", "text/x-markdown", "xtext/markdown", "text/markdown/x", "text /markdown",
      "text/markdown charset=utf-8", "text/markdown; charset", "text/markdown; charset=", 'text/markdown; charset=""', "text/markdown; charset =utf-8", "text/markdown; charset= utf-8",
      "text/markdown; charset=utf-16", "text/markdown; charset=iso-8859-1", "text/markdown; charset=utf-8x", 'text/markdown; charset=" utf-8"', 'text/markdown; charset="utf-8',
      "text/markdown; charset=utf-8; charset=utf-8", "text/markdown; charset=utf-8; Charset=latin1", "text/markdown; charset=utf-8 x", "text/markdown; =x", "text/markdown; a=b=c",
      "text/markdown, text/markdown", 'text/markdown; a="b,c"', "text/markdown; charset=utf-8\n", "text/markdown;\x00", `text/markdown; a=${"b".repeat(3000)}`,
    ]) assert.equal(policy.isCompactMarkdownType(value), false, String(value));
    assert.equal(policy.representationOfType("text/html;charset=utf-8"), "html");
    for (const value of [null, "", "text/plain", "text/markdown; charset=latin1", "text/html; charset=latin1"]) assert.equal(policy.representationOfType(value), null, String(value));
  });

  test("normalizeDeliveredActions: at most eight plain pairs of an endpoint path and a format", () => {
    const html = endpoint => ({ endpoint, format: "html" });
    const isFrozen = list => [list, ...list].every(Object.isFrozen);
    const longest = `/${"a".repeat(254)}`;
    for (const endpoint of ["/", "/api/check", "/api/check/", "/a.b/c_d/~e-f", "/...", "/.well-known/x", "/a/..b", longest]) {
      const given = [html(endpoint)];
      const got = policy.normalizeDeliveredActions(given, "html");
      assert.deepEqual(got, given, endpoint);
      assert.ok(isFrozen(got) && got !== given && got[0] !== given[0]);
      assert.equal(policy.normalizeDeliveredActions(given, "markdown"), null);
      assert.equal(policy.normalizeDeliveredActions(given, null), null, "a page of no known format has none");
      assert.deepEqual(policy.normalizeDeliveredActions(given), given);
    }
    const eight = Array.from({ length: 8 }, (_, i) => html(`/${i}`));
    assert.deepEqual(policy.normalizeDeliveredActions(eight, "html"), eight);
    assert.deepEqual(policy.normalizeDeliveredActions([Object.assign(Object.create(null), html("/a"))], "html"), [html("/a")]);
    for (const format of ["html", "markdown", null, undefined]) assert.equal(policy.normalizeDeliveredActions([], format), policy.EMPTY_DELIVERED_ACTIONS);
    assert.ok(Object.isFrozen(policy.EMPTY_DELIVERED_ACTIONS));

    for (const endpoint of [
      "", "api", "//b.example", "/a//b", "/a?b=c", "/a#b", "/a b", "/a%20b", "/é", "/a\n", "/a\\b", "/.", "/..", "/a/./b", "/a/../b", "/a/..", "https://a.example/api",
      `${longest}a`, null, undefined, 5, ["/a"], { toString: () => "/a" },
    ]) assert.equal(policy.normalizeDeliveredActions([html(endpoint)], "html"), null, String(endpoint));
    let ran = 0;
    const getter = { enumerable: true, get() { ran++; return "/a"; } };
    const fail = () => { throw new Error("x"); };
    class Action { endpoint = "/a"; format = "html"; }
    for (const [label, value] of Object.entries({
      "nine": [...eight, html("/8")], "the same twice": [html("/a"), html("/a")], "an unknown format": [{ endpoint: "/a", format: "text" }], "no format": [{ endpoint: "/a" }],
      "two formats": [html("/a"), { endpoint: "/b", format: "markdown" }], "more in it": [{ ...html("/a"), id: 1 }], "a symbol in it": [{ ...html("/a"), [Symbol("x")]: 1 }],
      "a hidden property": [Object.defineProperty(html("/a"), "id", { value: 1 })], "a getter": [Object.defineProperty(html("/a"), "endpoint", getter)],
      "a hidden endpoint": [Object.defineProperty(html("/a"), "endpoint", { value: "/a", enumerable: false })],
      "an inherited endpoint": [Object.create({ endpoint: "/a" }, { format: { value: "html", enumerable: true } })], "a class instance": [new Action()], "a list": [["/a", "html"]],
      "null": null, "undefined": undefined, "an item that is null": [null], "text": "[]", "an object": {}, "something like a list": { length: 0 }, "a set": new Set(),
      "a hole": Array(1), "a named property": Object.assign([html("/a")], { more: 1 }), "a getter as an item": Object.defineProperty([html("/a")], 0, getter),
      "a proxy that throws": new Proxy([], { ownKeys: fail }), "an item that throws": [new Proxy(html("/a"), { getOwnPropertyDescriptor: fail })],
    })) assert.equal(policy.normalizeDeliveredActions(value, "html"), null, label);
    assert.equal(ran, 0, "no getter runs");
  });
});

// --- Options ---------------------------------------------------------------------

describe("cache options", () => {
  const MAX = Number.MAX_SAFE_INTEGER;

  test("the defaults are frozen, valid, and extend the single-instance ones", () => {
    assert.ok(Object.isFrozen(DEFAULT_CACHE_OPTIONS) && Object.isFrozen(DEFAULT_MEMORY_STORE_OPTIONS));
    assert.deepEqual({ ...DEFAULT_CACHE_OPTIONS }, {
      maxEntries: 64, maxBytes: 4_194_304, maxEntryBytes: 524_288, maxVariantsPerUrl: 4, maxTtlMs: 300_000, maxStaleRevalidateMs: 3_600_000,
      coalesce: true, maxInflight: 64, maxCoalescedWaiters: 32, maxVaryHeaderBytes: 256, requestIdentityEncoding: true, storeTimeoutMs: 250,
    });
    assert.ok(isCompactHtmlCache(createCompactHtmlCache({ ...DEFAULT_CACHE_OPTIONS })));
    assert.ok(isMemoryCacheStore(createMemoryCacheStore({ ...DEFAULT_MEMORY_STORE_OPTIONS })));
  });

  test("numeric options: inclusive bounds, integers only", () => {
    const store = { maxEntries: [1, 10_000], maxBytes: [1024, MAX], maxEntryBytes: [256, MAX], maxVariantsPerUrl: [1, 32] };
    const all = {
      ...store, maxTtlMs: [0, MAX], maxStaleRevalidateMs: [0, MAX], maxInflight: [1, 1024], maxCoalescedWaiters: [0, 1024],
      maxVaryHeaderBytes: [16, 4096], storeTimeoutMs: [1, 30_000],
    };
    for (const [create, ranges] of [[createCompactHtmlCache, all], [createMemoryCacheStore, store]]) {
      for (const [name, [min, max]] of Object.entries(ranges)) {
        const base = name === "maxEntryBytes" ? { maxBytes: MAX } : {};
        for (const value of [min, max, undefined]) assert.ok(create({ ...base, [name]: value }), `${name}=${value}`);
        for (const value of [min - 1, max + 1, min + 0.5, NaN, Infinity, String(min), null, true, {}]) {
          assert.throws(() => create({ ...base, [name]: value }), { name: "TypeError", message: /^marque: / }, `${name}=${value}`);
        }
      }
      assert.throws(() => create({ maxBytes: 2048, maxEntryBytes: 2049 }), /^TypeError: marque: /);
      assert.ok(create({ maxBytes: 2048 }), "the default maxEntryBytes shrinks with maxBytes");
      for (const value of [null, "x", 1, [], new Map(), () => {}, { ttl: 1 }, { now: 5 }, { now: null }, { namespace: "a b" }, { version: "" }, { version: 2 }]) {
        assert.throws(() => create(value), { name: "TypeError", message: /^marque: / }, String(value));
      }
    }
  });

  test("booleans, origins and header names are checked as before", () => {
    for (const options of [
      { coalesce: 1 }, { coalesce: null }, { markdown: "true" }, { markdown: 1 }, { markdown: null }, { requestIdentityEncoding: "true" }, { allowedOrigins: [] }, { allowedOrigins: "https://a.example" },
      { allowedOrigins: ["https://a.example/path"] }, { allowedVaryHeaders: ["cookie"] }, { allowedVaryHeaders: ["x-api-key"] }, { allowedVaryHeaders: ["Accept"] },
      { allowedVaryHeaders: "accept" }, { absentOnlyVaryHeaders: ["authorization"] }, { extraReplayHeaders: ["set-cookie"] }, { extraReplayHeaders: ["x-vercel-id"] },
    ]) rejects(options);
    assert.throws(() => createCompactHtmlCache({ markdown: "true" }), { name: "TypeError", message: "marque: cache markdown must be a boolean" });
    assert.deepEqual([{}, { markdown: undefined }, { markdown: true }].map(options => policy.normalizeCacheOptions(options).markdown), [false, false, true]);
    assert.throws(() => createCompactHtmlCache({ maxEntry: 1 }), { message: 'marque: unknown cache option "maxEntry"' });
    assert.ok(createCompactHtmlCache({ allowedOrigins: ["https://a.example"], allowedVaryHeaders: ["x-country"], absentOnlyVaryHeaders: ["rsc"], extraReplayHeaders: ["x-version"] }));
  });

  test("representation: one of two names, or not at all, and not together with markdown: true", () => {
    for (const value of ["", "HTML", "text/html", "md", null, true, false, 0, ["html"], { toString: () => "html" }]) {
      assert.throws(() => createCompactHtmlCache({ representation: value }), { name: "TypeError", message: 'marque: cache representation must be "html" or "markdown"' });
    }
    for (const representation of ["html", "markdown"]) {
      assert.throws(() => createCompactHtmlCache({ representation, markdown: true }), {
        name: "TypeError", message: "marque: cache representation cannot be combined with markdown: true",
      });
      for (const markdown of [undefined, false]) assert.equal(policy.normalizeCacheOptions({ representation, markdown }).representation, representation);
    }
    for (const options of [{}, { representation: undefined }, { markdown: true }]) assert.equal(policy.normalizeCacheOptions(options).representation, null);
    assert.ok(!("representation" in DEFAULT_CACHE_OPTIONS));
  });

  test("store, frontCache and onStoreError", () => {
    const store = createMemoryCacheStore();
    for (const value of [null, true, {}, "redis://x", { ...createMinimalStore(), put: 1 }, { ...createMinimalStore(), renew: 1 }]) rejects({ store: value }, "store");
    for (const value of [1, "on", [], new Map(), () => {}, createMinimalStore, { maxEntries: 0 }, { ttl: 1 }, createLayeredCacheStore({ backend: store })]) {
      rejects({ store, frontCache: value }, "frontCache");
    }
    for (const frontCache of [undefined, null, false, true, {}, { maxEntries: 5 }, createMemoryCacheStore()]) assert.ok(createCompactHtmlCache({ store, frontCache }));
    for (const frontCache of [true, {}, createMemoryCacheStore()]) {
      assert.throws(() => createCompactHtmlCache({ frontCache }), { name: "TypeError", message: "marque: frontCache requires a shared store" });
    }
    for (const off of [undefined, null, false]) assert.ok(createCompactHtmlCache({ frontCache: off }));
    rejects({ store, frontCache: store }, "a store cannot be its own front");
    rejects({ store: createLayeredCacheStore({ backend: store }), frontCache: true }, "one front is enough");
    for (const value of [null, true, {}]) rejects({ onStoreError: value }, "onStoreError");

    const coherency = { name: "TypeError", message: "marque: frontCache requires a backend store with validate() coherency support" };
    assert.throws(() => createCompactHtmlCache({ store: createMinimalStore(), frontCache: true }), coherency);
    for (const options of [undefined, {}, { backend: null }, { backend: createMinimalStore() }]) assert.throws(() => createLayeredCacheStore(options), coherency);
  });

  test("the type checks accept only real instances", () => {
    const memory = createMemoryCacheStore();
    const layered = createLayeredCacheStore({ backend: memory });
    const cache = createCompactHtmlCache();
    assert.deepEqual([isMemoryCacheStore(memory), isLayeredCacheStore(layered), isCompactHtmlCache(cache)], [true, true, true]);
    for (const [is, real] of [[isMemoryCacheStore, memory], [isLayeredCacheStore, layered], [isCompactHtmlCache, cache]]) {
      for (const value of [{ ...real }, Object.create(real), null, undefined, true, "x", () => {}, []]) assert.equal(is(value), false);
      assert.ok(Object.isFrozen(real));
    }
    assert.ok(isCacheStore(layered));
  });

  test("the type checks recognise objects of another copy of the modules, and still no lookalikes", async () => {
    const other = await import("./index.mjs?copy=2");
    const memoryCopy = await import("./memory.mjs?copy=2");
    const frontCopy = await import("./front.mjs?copy=2");
    assert.notEqual(other.isCompactHtmlCache, isCompactHtmlCache);
    const brands = {
      cache: Symbol.for("marque.compactHtmlCache.v1"), memory: Symbol.for("marque.memoryCacheStore.v1"), layered: Symbol.for("marque.layeredCacheStore.v1"),
    };
    for (const [is, isInCopy, here, there, brand] of [
      [isCompactHtmlCache, other.isCompactHtmlCache, createCompactHtmlCache(), other.createCompactHtmlCache(), brands.cache],
      [isMemoryCacheStore, memoryCopy.isMemoryCacheStore, createMemoryCacheStore(), memoryCopy.createMemoryCacheStore(), brands.memory],
      [isLayeredCacheStore, frontCopy.isLayeredCacheStore, createLayeredCacheStore({ backend: createMemoryCacheStore() }),
        frontCopy.createLayeredCacheStore({ backend: createMemoryCacheStore() }), brands.layered],
    ]) {
      for (const check of [is, isInCopy]) {
        for (const real of [here, there]) {
          assert.equal(check(real), true);
          assert.ok(!Object.keys(real).includes(brand) && Object.getOwnPropertySymbols({ ...real }).length === 0, "the brand is not copied");
          for (const value of [{ ...real }, Object.create(real), JSON.parse(JSON.stringify(real))]) assert.equal(check(value), false);
        }
        const hostile = Object.defineProperty({}, brand, { get() { throw new Error("x"); } });
        for (const value of [null, undefined, true, 1, "x", Symbol("x"), () => {}, [], {}, { [brand]: true }, { ...here, [brand]: "true" }, hostile]) {
          assert.equal(check(value), false);
        }
      }
    }
  });

  test("a memory store of another copy of the modules works, alone and as a front", async () => {
    const memoryCopy = await import("./memory.mjs?copy=2");
    const alone = rig({ store: memoryCopy.createMemoryCacheStore() });
    assert.deepEqual([await alone.get(), await alone.get()], [["miss", "v1"], ["hit", "v1"]]);
    assert.equal(isPromise(alone.cache.invalidate(URL_X)), false);
    const fronted = rig({ store: createRemoteStore(), frontCache: memoryCopy.createMemoryCacheStore() });
    assert.deepEqual([await fronted.get(), await fronted.get(), fronted.cache.stats().frontHits], [["miss", "v1"], ["hit", "v1"], 1]);
  });
});

// --- The synchronous path ----------------------------------------------------------

describe("a cache in memory works without a pause", () => {
  for (const [label, options] of [["default", () => ({})], ["createMemoryCacheStore()", () => ({ store: createMemoryCacheStore() })]]) {
    test(`${label}: purges and stats return plain values, and resolve() reaches the origin at once`, async () => {
      const r = rig(options());
      const first = r.send();
      assert.equal(r.calls.length, 1, "before the first await");
      assert.equal(r.cache.stats().inflight, 1);
      await first;
      await r.get({}, "https://b.example/x");
      const { entries, urls, bytes } = r.cache.stats();
      assert.deepEqual([entries, urls], [2, 2]);
      assert.ok(bytes > 0 && Object.isFrozen(r.cache.stats()));

      assert.equal(r.cache.invalidate(`${URL_X}?a#b`), 1);
      assert.equal(r.cache.invalidate(URL_X), 0);
      assert.equal(r.cache.invalidatePath("/x"), 1);
      await r.get();
      assert.equal(r.cache.clear(), undefined);
      assert.deepEqual(Object.values(r.cache.stats()).slice(0, 3), [0, 0, 0]);
      assert.equal(r.cache.stats().invalidated, 3);

      r.script(page("v2"));
      await r.get();
      r.clock.advance(60 * SECOND);
      const calls = r.calls.length;
      r.script(notModified("v2"));
      const revalidation = r.send();
      assert.equal(r.calls.length, calls + 1, "a revalidation too");
      assert.equal((await revalidation).cacheStatus, "revalidated");
      r.send(NO_CACHE);
      r.send({ "cache-control": "no-store" });
      assert.equal(r.calls.length, calls + 3);
    });
  }

  test("stats() lists every counter", () => {
    assert.deepEqual({ ...createCompactHtmlCache().stats() }, {
      entries: 0, bytes: 0, urls: 0, inflight: 0, hits: 0, misses: 0, bypassed: 0, coalesced: 0, stored: 0,
      revalidated: 0, revalidationReplaced: 0, evicted: 0, invalidated: 0, storeErrors: 0, frontHits: 0,
    });
  });

  test("any other store, or a front cache, makes purges promises; stats() stays synchronous", async () => {
    for (const [options, sizes] of [
      [{ store: createRemoteStore() }, [null, null, null]],
      [{ store: createMemoryCacheStore(), frontCache: true }, [1, 1]],
      [{ store: { ...createRemoteStore(), stats: async () => ({ entries: 9 }) } }, [null, null, null]],
      [{ store: { ...createRemoteStore(), stats: async () => { throw new Error("down"); } } }, [null, null, null]],
      [{ store: { ...createRemoteStore(), stats: () => { throw new Error("down"); } } }, [null, null, null]],
      [{ store: { ...createRemoteStore(), stats: () => ({ entries: 9, bytes: -1, urls: "3" }) } }, [9, null, null]],
    ]) {
      const r = rig(options);
      await r.get();
      const { entries, bytes, urls } = r.cache.stats();
      assert.deepEqual(sizes.length === 2 ? [entries, urls] : [entries, bytes, urls], sizes);
      for (const purge of [() => r.cache.invalidate(URL_X), () => r.cache.invalidatePath("/x"), () => r.cache.clear()]) {
        const pending = purge();
        assert.ok(isPromise(pending));
        await pending;
      }
      assert.throws(() => r.cache.invalidate("/x"), TypeError);
      assert.deepEqual([await r.get(), r.cache.stats().storeErrors], [["miss", "v1"], 0]);
    }
  });
});

// --- Conformance ------------------------------------------------------------------

runCacheStoreConformanceTests({
  name: "createMemoryCacheStore(), shared by two caches",
  createHarness: async () => ({ store: createMemoryCacheStore() }),
  supportsSyncStats: true, supportsExactCounts: true,
});
runCacheStoreConformanceTests({
  name: "a remote store with every method",
  createHarness: async () => {
    const memory = createMemoryCacheStore();
    return { store: createRemoteStore(memory), createSecondStore: () => createRemoteStore(memory) };
  },
  supportsExactCounts: true,
});
runCacheStoreConformanceTests({
  name: "createLayeredCacheStore() given as the store",
  createHarness: async () => {
    const backend = createMemoryCacheStore();
    return { store: createLayeredCacheStore({ backend }), createSecondStore: () => createLayeredCacheStore({ backend: createRemoteStore(backend) }) };
  },
  supportsCoherency: false, // the suite would put a second front before it
  supportsExactCounts: true,
});
runCacheStoreConformanceTests({
  name: "a store with the five required methods only",
  createHarness: async () => ({ store: createMinimalStore() }),
  supportsCoherency: false,
});

// --- Memory store -------------------------------------------------------------------

describe("createMemoryCacheStore", () => {
  const scopeOf = version => ({ namespace: "default", version });
  const entryOf = (url, { order = 1, body = "v1", etag = '"v1"', language = null, lineageId = `l${order}` } = {}) => {
    const { origin, pathname } = new URL(url);
    const varySignature = language === null ? "" : "accept-language";
    const splitting = language === null ? [] : ["accept-language"];
    const variant = language === null ? "" : `accept-language=1:${language}`;
    return policy.createEntryRecord({
      canonicalUrl: origin + pathname, pathname, varySignature, variantKey: `${varySignature}\x1f${variant}`, splitting, absent: [], variant, etag,
      initialAgeMs: 0, responseTimeMs: T0, freshUntilMs: T0 + 60 * SECOND, requiresRevalidation: false, cdnHeaders: [], replayHeaders: [],
      compactVary: "User-Agent", order, lineageId, bodyBytes: new TextEncoder().encode(body),
    });
  };

  test("limits hold for all scopes together; the least recently used entry goes first", async () => {
    const store = createMemoryCacheStore({ maxEntries: 3, now: () => T0 });
    const sync = store[MEMORY_STORE_SYNC];
    for (const [i, version] of ["a", "b", "a"].entries()) await store.put(entryOf(`https://a.example/${i}`), { scope: scopeOf(version) });
    await store.getUrl("https://a.example/0", { scope: scopeOf("a") });
    assert.equal(await store.touch("https://a.example/0", entryOf("https://a.example/0").variantKey, { scope: scopeOf("a") }), true);
    assert.equal(sync.putSync(entryOf("https://a.example/3"), { scope: scopeOf("c") }).evicted, 1);
    assert.deepEqual(["a", "b", "c"].map(version => store.stats(scopeOf(version)).entries), [2, 0, 1], "reading alone is not use; a touch is");
    assert.deepEqual([store.stats().entries, store.stats().urls, store.stats(scopeOf("never")).entries], [3, 3, 0]);
    assert.equal(await store.clear({ scope: scopeOf("a") }), 2);
    assert.equal(store.stats().entries, 1);
    assert.equal(store.stats().bytes, store.stats(scopeOf("c")).bytes);
  });

  test("a token stops writes from before a purge, and only of what was purged", async () => {
    const other = "https://a.example/y";
    for (const [purge, stops, spares] of [
      [store => store.invalidateUrl(URL_X), [URL_X], [other, "https://b.example/x"]],
      [store => store.invalidatePath("/x"), [URL_X, "https://b.example/x"], [other]],
      [store => store.clear(), [URL_X, other], []],
    ]) {
      const store = createMemoryCacheStore();
      const begun = async url => ({ url, token: await store.beginFetch(url, { pathname: new URL(url).pathname }) });
      const [stopped, spared] = [await Promise.all(stops.map(begun)), await Promise.all(spares.map(begun))];
      await purge(store);
      for (const { url, token } of stopped) assert.equal((await store.put(entryOf(url, { order: token.order }), { token })).reason, "invalidated");
      for (const { url, token } of spared) assert.equal((await store.put(entryOf(url, { order: token.order }), { token })).stored, true);
      const again = await begun(URL_X);
      assert.equal((await store.put(entryOf(URL_X, { order: again.token.order }), { token: again.token })).stored, true);
    }
    const [one, two] = [createMemoryCacheStore(), createMemoryCacheStore()];
    for (const token of [await one.beginFetch(URL_X), {}, "x"]) assert.equal((await two.put(entryOf(URL_X), { token })).reason, "invalidated", "not a token of this store");
  });

  /** A cache of its own, or two caches on one store. A fetch is under way on the first, which `finish` ends with "old". */
  async function overtaking(isShared, options, headers = {}, vary = {}) {
    const shared = isShared ? { store: createMemoryCacheStore(options) } : options;
    const one = rig(shared);
    const two = isShared ? rig(shared) : one;
    let finish;
    one.script(new Promise(resolve => { finish = () => resolve(page("old", vary)); }));
    const slow = one.get(headers);
    for (let i = 0; i < 1000 && one.calls.length < 1; i++) await new Promise(resolve => { setImmediate(resolve); });
    return { one, two, store: shared.store, async finish() { finish(); assert.deepEqual(await slow, ["miss", "old"], "its own reader still gets it"); } };
  }

  test("a page that was evicted for another URL still keeps out older ones on their way", async () => {
    const language = { "accept-language": "en" };
    for (const isShared of [false, true]) {
      for (const [label, limits, before, after] of [
        ["maxEntries", { maxEntries: 1 }, {}, {}],
        ["maxBytes", { maxBytes: 1024, maxEntryBytes: 1024 }, {}, { "x-robots-tag": "x".repeat(700) }],
        ["another Vary than the old page", { maxEntries: 1 }, { vary: "Accept-Language" }, { vary: "Accept" }],
        ["the same Vary", { maxEntries: 1 }, { vary: "Accept" }, { vary: "Accept" }],
      ]) {
        const { one, two, finish } = await overtaking(isShared, limits, language, before);
        two.script(page("new", after), page("other"));
        assert.deepEqual(await two.get({ ...language, ...NO_CACHE }), ["miss", "new"]);
        assert.deepEqual(await two.get(language), ["hit", "new"]);
        await two.get({}, "https://a.example/other");
        assert.deepEqual([two.cache.stats().entries, two.cache.stats().evicted], [1, 1], label);
        await finish();
        assert.deepEqual(await two.get({}, "https://a.example/other"), ["hit", "other"], label);
        two.script(page("later"));
        assert.deepEqual(await two.get(language), ["miss", "later"], label);
        one.respond = () => page("unexpected");
        assert.deepEqual(await one.get(language), ["hit", "later"], label);
      }
    }
  });

  test("a page evicted, expired or deleted through another scope or by hand still keeps out older ones", async () => {
    const other = { namespace: "other", version: "1" };
    for (const [label, options, retire] of [
      ["evicted by another scope", { maxEntries: 1 }, async store => { await rig({ store, ...other }).get(); }],
      ["expired", {}, async store => { await store.getUrl(URL_X, { nowMs: T0 + 10 * 3600 * SECOND }); }],
      ["deleted", {}, async store => { await store.deleteEntry(URL_X, "\x1f", {}); }],
    ]) {
      const { one, two, store, finish } = await overtaking(true, options);
      two.script(page("new"));
      assert.deepEqual(await two.get(), ["miss", "new"]);
      await retire(store);
      await finish();
      one.script(page("later"));
      assert.deepEqual(await one.get(), ["miss", "later"], label);
    }
  });

  test("evicting a copy raises no floor: a front follows the order of the store behind it", async () => {
    const source = createMemoryCacheStore();
    await rig({ store: source }).get();
    const { entries: [entry] } = await source.getUrl(URL_X, { nowMs: T0 });
    const front = createMemoryCacheStore({ maxEntries: 1 });
    const sync = front[MEMORY_STORE_SYNC];
    await rig({ store: source }).get({}, "https://a.example/other");
    const { entries: [second] } = await source.getUrl("https://a.example/other", { nowMs: T0 });
    assert.equal(sync.putSync({ ...entry, order: 9 }, { isCopy: true }).stored, true);
    assert.equal(sync.putSync(second, { isCopy: true }).evicted, 1);
    assert.equal(sync.putSync({ ...entry, order: 1 }, {}).stored, true, "nothing was learnt from the copy");
    assert.equal(sync.putSync(second, { isCopy: true }).evicted, 1);
    assert.equal(sync.putSync({ ...entry, order: 9 }, {}).stored, true);
    assert.equal(sync.putSync(second, {}).evicted, 1);
    assert.deepEqual([sync.putSync({ ...entry, order: 8 }, {}).reason, sync.putSync({ ...entry, order: 8 }, { isCopy: true }).stored], ["superseded", true]);
  });

  test("purges of thousands of other pages never let a stopped write through", async () => {
    const store = createMemoryCacheStore();
    const token = await store.beginFetch(URL_X, { pathname: "/x" });
    await store.invalidateUrl(URL_X);
    for (let i = 0; i < 5000; i++) await store.invalidateUrl(`https://a.example/${i}`);
    assert.equal((await store.put(entryOf(URL_X), { token })).reason, "invalidated");
    const old = await store.beginFetch(URL_X, { pathname: "/x" });
    const answer = { varySignature: "", variantKey: "\x1f", etag: null };
    await store.supersede(URL_X, { ...answer, order: old.order + 1 });
    for (let i = 0; i < 5000; i++) await store.supersede(`https://a.example/${i}`, { ...answer, order: old.order + 2 + i });
    assert.equal((await store.put(entryOf(URL_X, { order: old.order }), { token: old })).reason, "superseded");
  });

  test("more scopes than it keeps track of: the oldest is emptied, and its writes under way are refused", async () => {
    const store = createMemoryCacheStore({ maxEntries: 1000 });
    const token = await store.beginFetch(URL_X, { scope: scopeOf("first"), pathname: "/x" });
    for (let i = 0; i < 200; i++) await store.put(entryOf(URL_X), { scope: scopeOf(`v${i}`) });
    assert.ok(store.stats().entries <= 64);
    assert.equal((await store.put(entryOf(URL_X), { scope: scopeOf("first"), token })).reason, "invalidated");
  });

  test("renew() reports why it refuses", async () => {
    const store = createMemoryCacheStore();
    const renew = (order, more = {}, entry = {}) => store.renew(entryOf(URL_X, { order, lineageId: "l1", ...entry }), {
      expectedLineageId: "l1", expectedEtag: '"v1"', expectedVarySignature: "", baseOrder: 1, ...more,
    });
    assert.equal((await renew(2)).reason, "lineage_mismatch", "nothing stored");
    await store.put(entryOf(URL_X));
    assert.equal((await renew(3)).stored, true);
    const newer = await renew(2);
    assert.deepEqual([newer.reason, newer.entry.order], ["newer_same_lineage", 3]);
    const concurrent = await renew(4);
    assert.deepEqual([concurrent.reason, concurrent.entry.order], ["concurrent_same_lineage", 3]);
    assert.equal((await renew(4, { baseOrder: 3, maxEntryBytes: 1 })).reason, "too_large");
    assert.equal((await renew(4, { baseOrder: 3 })).stored, true);
    for (const more of [{ expectedLineageId: "l2" }, { expectedEtag: '"v2"' }, { expectedVarySignature: "accept" }]) {
      assert.equal((await renew(5, { baseOrder: 4, ...more })).reason, "lineage_mismatch");
    }
    const token = await store.beginFetch(URL_X, { pathname: "/x" });
    await store.invalidatePath("/x");
    assert.equal((await renew(5, { token })).reason, "invalidated");
  });

  test("supersede() drops and keeps out only older, outdated entries", async () => {
    const store = createMemoryCacheStore({ now: () => T0 });
    const [en, fr, de] = ["en", "fr", "de"].map((language, i) => entryOf(URL_X, { language, order: i + 1 }));
    for (const entry of [en, fr, de]) await store.put(entry);
    const answer = { varySignature: "accept-language", variantKey: en.variantKey, etag: '"v2"' };
    assert.deepEqual(await store.supersede(URL_X, { ...answer, order: 1 }), { invalidated: 0 }, "not newer");
    assert.deepEqual(await store.supersede(URL_X, { ...answer, etag: '"v1"', order: 9 }), { invalidated: 0 }, "confirmed");
    assert.deepEqual(await store.supersede(URL_X, { ...answer, order: 10 }), { invalidated: 1 });
    assert.equal((await store.put(entryOf(URL_X, { language: "en", order: 9 }))).reason, "superseded");
    assert.equal((await store.put(entryOf(URL_X, { language: "fr", order: 9 }))).stored, true);
    assert.equal((await store.put(entryOf(URL_X, { language: "en", order: 11 }))).stored, true);
    assert.deepEqual(await store.supersede(URL_X, { varySignature: "", variantKey: "\x1f", etag: null, order: 12 }), { invalidated: 3 });
    assert.equal((await store.put(entryOf(URL_X, { language: "it", order: 11 }))).reason, "superseded", "another Vary since");
  });

  test("supersede() and invalidateUrl(): a token from before a purge drops only what is older than it", async () => {
    const answer = { varySignature: "", variantKey: "\x1f", etag: null };
    const change = {
      invalidateUrl: store => store.invalidateUrl(URL_X), invalidatePath: store => store.invalidatePath("/x"), clear: store => store.clear(),
    };
    for (const [name, purge] of Object.entries(change)) {
      const store = createMemoryCacheStore();
      const old = await store.beginFetch(URL_X);
      await purge(store);
      const token = await store.beginFetch(URL_X);
      assert.equal((await store.put(entryOf(URL_X, { order: token.order }), { token })).stored, true);
      const other = createMemoryCacheStore();
      for (const stale of [old, { ...await other.beginFetch(URL_X), order: 99 }, {}, "x"]) {
        assert.deepEqual(await store.supersede(URL_X, { ...answer, order: 99, token: stale }), { invalidated: 0 }, name);
        assert.equal(await store.invalidateUrl(URL_X, { token: stale }), 0, name);
      }
      const { entries } = await store.getUrl(URL_X, { nowMs: T0 });
      assert.equal(entries.length, 1);
      const next = await store.beginFetch(URL_X);
      assert.equal((await store.put(entryOf(URL_X, { order: next.order }), { token: next })).stored, true, "no floor was raised");
      assert.equal(await store.invalidateUrl(URL_X, { token: next }), 1, "a current token purges");
      assert.equal(await store.invalidateUrl(URL_X), 0);
    }

    // Purges of many other pages share a floor with this one, which none of them touched.
    const store = createMemoryCacheStore();
    const first = await store.beginFetch(URL_X);
    await store.put(entryOf(URL_X, { order: first.order }), { token: first });
    const token = await store.beginFetch(URL_X);
    for (let i = 0; i < 5000; i++) await store.invalidateUrl(`https://a.example/${i}`);
    assert.equal((await store.put(entryOf(URL_X, { order: token.order }), { token })).reason, "invalidated", "the floor is shared");
    assert.equal(await store.invalidateUrl(URL_X, { token }), 1, "and the page the answer withdraws still goes");
  });

  test("put() recomputes sizes, so a false one cannot get past the limits; validate() and deleteEntry() are exact", async () => {
    const store = createMemoryCacheStore({ maxEntryBytes: 1000, now: () => T0 });
    const big = { ...entryOf(URL_X, { body: "x".repeat(2000) }), sizeBytes: 1 };
    assert.equal((await store.put(big)).reason, "too_large");
    for (const broken of [null, {}, { ...entryOf(URL_X), bodyBytes: "v1" }, { ...entryOf(URL_X), key: "other" }]) {
      assert.equal((await store.put(broken)).reason, "invalid_entry");
    }
    const entry = entryOf(URL_X);
    const { token } = await store.put(entry);
    const claim = { pathname: "/x", variantKey: entry.variantKey, lineageId: entry.lineageId, order: entry.order, token, nowMs: T0 };
    const isValid = async more => (await store.validate(URL_X, { ...claim, ...more })).valid;
    assert.equal(await isValid({}), true);
    for (const more of [{ order: 2 }, { lineageId: "x" }, { variantKey: "x" }, { token: null }, { token: { ...token, seed: "x" } }, { nowMs: entry.staleUntilMs + 1 }, { nowMs: NaN }]) {
      assert.equal(await isValid(more), false, JSON.stringify(more));
    }
    assert.equal(await store.deleteEntry(URL_X, entry.variantKey, { order: 2 }), false);
    assert.equal(await store.deleteEntry(URL_X, entry.variantKey), true);
    assert.equal(await isValid({}), false);
  });
});

// --- A shared memory store and different caches ---------------------------------------

test("caches with stricter options do not use what a laxer one stored", async () => {
  const store = createMemoryCacheStore();
  const lax = rig({ store, extraReplayHeaders: ["x-version"] });
  lax.script(page("v1", { "x-version": "1" }));
  await lax.get();
  const strict = rig({ store });
  assert.deepEqual(await strict.get(), ["miss", "v1"]);
  assert.deepEqual(strict.failures, [{ op: "getUrl", reason: "invalid_entry" }]);
  const brief = rig({ store, maxTtlMs: 5 * SECOND });
  assert.deepEqual(await brief.get(), ["hit", "v1"]);
  brief.clock.advance(5 * SECOND);
  brief.script(notModified("v1"));
  assert.deepEqual(await brief.get(), ["revalidated", "v1"]);
});

// --- Failing stores -------------------------------------------------------------------

describe("a store that fails, hangs or lies", () => {
  const TIMEOUT = 100; // for the tests that wait for one; no other operation may take that long, even on a busy machine
  const SECRET = "redis://user:password@host/ https://a.example/x";

  /** Timeouts do not keep the process alive, so something else has to while a test waits for one. */
  function keepAlive(t) {
    const timer = setInterval(() => {}, 1000);
    t.after(() => clearInterval(timer));
  }

  /** A remote store whose methods can be replaced: `broken.put = "hang"`, "throw" (at once), "reject" or a function. */
  function breakable(memory = createMemoryCacheStore()) {
    const store = createRemoteStore(memory);
    const broken = {};
    const ways = {
      hang: () => new Promise(() => {}),
      late: () => new Promise((_, reject) => { setTimeout(() => reject(new Error(SECRET)), TIMEOUT * 2); }),
      reject: async () => { throw new Error(SECRET); },
      throw: () => { throw new Error(SECRET); },
    };
    const methods = Object.entries(store).map(([name, method]) => [name, (...args) => {
      const how = broken[name];
      if (how === undefined) return method(...args);
      return (typeof how === "function" ? how : ways[how])(...args);
    }]);
    return { store: Object.fromEntries(methods), broken, memory };
  }
  const WAYS = [["throw", "error"], ["reject", "error"], ["hang", "timeout"], ["late", "timeout"]];

  function open(options = {}) {
    const { store, broken, memory } = breakable();
    return Object.assign(rig({ store, ...options }), { broken, memory, store });
  }
  const local = r => r.cache.stats();

  for (const [how, reason] of WAYS) {
    const limits = reason === "timeout" ? { storeTimeoutMs: TIMEOUT } : {};
    test(`getUrl (${how}): the page comes from the origin, and nothing is stored`, async t => {
      keepAlive(t);
      const r = open(limits);
      r.broken.getUrl = how;
      assert.deepEqual(await r.get(), ["miss", "v1"]);
      assert.deepEqual([local(r).storeErrors, r.failures, local(r).stored], [1, [{ op: "getUrl", reason }], 0]);
      delete r.broken.getUrl;
      assert.deepEqual([await r.get(), await r.get()], [["miss", "v1"], ["hit", "v1"]]);
      if (how === "late") await new Promise(resolve => { setTimeout(resolve, TIMEOUT * 3); }); // an unhandled rejection would fail the test
    });

    test(`beginFetch (${how}): the page comes from the origin, and nothing is stored`, async t => {
      keepAlive(t);
      const r = open(limits);
      r.broken.beginFetch = how;
      assert.deepEqual(await r.get(), ["miss", "v1"]);
      assert.deepEqual([r.failures, r.memory.stats().entries], [[{ op: "beginFetch", reason }], 0]);
    });

    test(`put (${how}): the reader still gets the page, and no copy is kept`, async t => {
      keepAlive(t);
      const front = createMemoryCacheStore();
      const r = open({ ...limits, frontCache: front });
      r.broken.put = how;
      assert.deepEqual(await r.get(), ["miss", "v1"]);
      assert.deepEqual([r.failures, local(r).stored, front.stats().entries], [[{ op: "put", reason }], 0, 0]);
    });

    test(`renew (${how}): the stale page is not served; one full fetch`, async t => {
      keepAlive(t);
      for (const frontCache of [false, true]) {
        const r = open({ ...limits, frontCache });
        await r.get();
        r.clock.advance(60 * SECOND);
        r.broken.renew = how;
        r.script(notModified("v1"), page("v2"));
        assert.deepEqual(await r.get(), ["miss", "v2"]);
        assert.deepEqual([r.calls, r.failures], [[null, '"v1"', null], [{ op: "renew", reason }]]);
        // After a timeout the store is not asked again for the same request, so v2 is not stored yet.
        r.script(page("v2"));
        assert.deepEqual(await r.get(), [reason === "timeout" ? "miss" : "hit", "v2"]);
        assert.deepEqual(await r.get(), ["hit", "v2"]);
      }
    });

    test(`validate (${how}): the copy in front is dropped and the origin asked`, async t => {
      keepAlive(t);
      const front = createMemoryCacheStore();
      const r = open({ ...limits, frontCache: front });
      await r.get();
      assert.equal(front.stats().entries, 1);
      r.broken.validate = how;
      r.script(page("v2"));
      assert.deepEqual(await r.get(), ["miss", "v2"]);
      assert.deepEqual([front.stats().entries, local(r).frontHits, r.failures], [0, 0, [{ op: "getUrl", reason }]]);
    });
  }

  test("reports carry an operation and a reason, nothing about the page or the error", async () => {
    const r = open();
    r.broken.getUrl = "reject";
    await r.get();
    assert.deepEqual(r.failures.map(failure => Object.keys(failure)), [["op", "reason"]]);
    assert.doesNotMatch(JSON.stringify(r.failures), /redis|password|a\.example/);
    assert.ok(Object.isFrozen(r.failures[0]));
  });

  test("onStoreError may throw, reject or return anything without affecting the reader", async () => {
    for (const onStoreError of [() => { throw new Error("x"); }, async () => { throw new Error("x"); }, () => ({ get then() { throw new Error("x"); } })]) {
      const r = open({ onStoreError });
      r.broken.getUrl = "reject";
      assert.deepEqual([await r.get(), local(r).storeErrors], [["miss", "v1"], 1]);
    }
  });

  test("no timer is left behind once an operation has settled", async t => {
    const pending = new Set();
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    t.mock.method(globalThis, "setTimeout", (...args) => { const timer = set(...args); if (args[1] === 12_345) pending.add(timer); return timer; });
    t.mock.method(globalThis, "clearTimeout", timer => { pending.delete(timer); clear(timer); });
    const r = open({ storeTimeoutMs: 12_345 });
    await r.get();
    await r.get();
    r.broken.getUrl = "reject";
    await r.get();
    assert.equal(pending.size, 0);
  });

  test("every operation failing at once: every kind of request is still answered", async () => {
    const r = open();
    for (const method of Object.keys(r.store)) r.broken[method] = "reject";
    for (const [headers, status] of [[{}, "miss"], [NO_CACHE, "miss"], [{ "cache-control": "no-store" }, "bypass"], [{ "if-none-match": '"x"' }, "bypass"]]) {
      assert.deepEqual(await r.get(headers), [status, "v1"]);
    }
    r.script(page("mine", { "cache-control": "private" }));
    assert.deepEqual(await r.get(), ["miss", "mine"]);
    r.script(() => { throw new Error("origin down"); });
    await assert.rejects(r.get(), /origin down/);
    assert.deepEqual([local(r).stored, local(r).inflight], [0, 0]);
  });

  test("while the store fails, readers do not wait for one another", async () => {
    const r = open();
    r.broken.beginFetch = "reject";
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    r.respond = async () => { await gate; return page("v1"); };
    const pending = [r.get(), r.get(), r.get()];
    for (let i = 0; i < 100 && r.calls.length < 3; i++) await new Promise(resolve => { setImmediate(resolve); });
    assert.equal(r.calls.length, 3);
    release();
    for (const result of await Promise.all(pending)) assert.deepEqual(result, ["miss", "v1"]);
  });

  test("results of the wrong shape count as failures", async () => {
    for (const [op, value] of [
      ["getUrl", undefined], ["getUrl", null], ["getUrl", { entries: "x" }], ["beginFetch", undefined], ["beginFetch", { order: "1" }], ["beginFetch", { order: -1 }],
      ["put", undefined], ["put", { stored: "yes" }],
    ]) {
      const r = open();
      r.broken[op] = async () => value;
      assert.deepEqual(await r.get(), ["miss", "v1"]);
      assert.deepEqual(r.failures, [{ op, reason: "invalid_result" }], `${op} ${JSON.stringify(value)}`);
      assert.equal(local(r).stored, 0);
    }
  });

  /** The fields of an entry that is split by these headers and holds this variant, whether or not they agree. */
  const variantOf = (splitting, variant) => {
    const varySignature = splitting.join(",");
    return { varySignature, splitting, variant, variantKey: `${varySignature}\x1f${variant}`, key: `${URL_X}\0${varySignature}\x1f${variant}` };
  };

  /** What changes one good entry into one that must not be served. */
  const TAMPERED = {
    "another format version": e => ({ ...e, formatVersion: 2 }),
    "a format version nobody knows": e => ({ ...e, formatVersion: 3 }),
    "a format in an entry of version 1": e => ({ ...e, representation: "html" }),
    "actions in an entry of version 1": e => ({ ...e, deliveredActions: [] }),
    "a version 2 without actions": e => ({ ...e, formatVersion: 2, representation: "html" }),
    "a version 2 without a format": e => ({ ...e, formatVersion: 2, deliveredActions: [] }),
    "a page in Markdown": e => ({ ...e, formatVersion: 2, representation: "markdown", deliveredActions: [], replayHeaders: [["content-type", "text/markdown"]] }),
    "HTML with the type of Markdown": e => ({ ...e, formatVersion: 2, representation: "html", deliveredActions: [], replayHeaders: [["content-type", "text/markdown"]] }),
    "a replay header twice": e => ({ ...e, replayHeaders: [["x-robots-tag", "all"], ["x-robots-tag", "none"]] }),
    "a CDN header twice": e => ({ ...e, cdnHeaders: [["cdn-cache-control", "max-age=5"], ["cdn-cache-control", "max-age=5"]] }),
    "a variant without a Vary": e => ({ ...e, ...variantOf([], "accept=0") }),
    "a Vary without a variant": e => ({ ...e, ...variantOf(["accept"], "") }),
    "a variant of another header": e => ({ ...e, ...variantOf(["accept"], "accept-language=0") }),
    "a variant with a part too many": e => ({ ...e, ...variantOf(["accept"], "accept=0\x1eaccept-language=0") }),
    "a variant with a part too few": e => ({ ...e, ...variantOf(["accept", "accept-language"], "accept=0") }),
    "a variant that is neither absent nor a value": e => ({ ...e, ...variantOf(["accept"], "accept=2:text/html") }),
    "an absent header with a value": e => ({ ...e, ...variantOf(["accept"], "accept=0text/html") }),
    "a variant with a control character": e => ({ ...e, ...variantOf(["accept"], "accept=1:a\x1fb") }),
    "a variant value no request can have": e => ({ ...e, ...variantOf(["accept"], `accept=1:${"a".repeat(257)}`) }),
    "another page": e => ({ ...e, canonicalUrl: "https://a.example/y", pathname: "/y", key: e.key.replace("/x", "/y") }),
    "another path": e => ({ ...e, pathname: "/y" }),
    "another key": e => ({ ...e, key: `${e.key}x` }),
    "a forbidden replay header": e => ({ ...e, replayHeaders: [...e.replayHeaders, ["set-cookie", "a=b"]] }),
    "a replay header not allowed here": e => ({ ...e, replayHeaders: [...e.replayHeaders, ["x-other", "1"]] }),
    "a header value with a line break": e => ({ ...e, replayHeaders: [["x-robots-tag", "a\r\nset-cookie: b=c"]] }),
    "a header value that is not text": e => ({ ...e, replayHeaders: [["x-robots-tag", 5]] }),
    "a header value no header can hold": e => ({ ...e, replayHeaders: [["x-robots-tag", "\u{1f600}"]] }),
    "a nonce CSP": e => ({ ...e, replayHeaders: [["content-security-policy", "script-src 'nonce-x'"]] }),
    "a nonce in Link": e => ({ ...e, replayHeaders: [["link", "</a.js>; rel=preload; nonce=x"]] }),
    "a header that is no CDN header": e => ({ ...e, cdnHeaders: [["cache-control", "public"]] }),
    "a CDN header that forbids storage": e => ({ ...e, cdnHeaders: [["cdn-cache-control", "private"]] }),
    "an unsafe Vary": e => ({ ...e, varySignature: "cookie", splitting: ["cookie"], variant: "cookie=0", variantKey: "cookie\x1fcookie=0", key: `${URL_X}\0cookie\x1fcookie=0` }),
    "a Vary it does not split by": e => ({ ...e, varySignature: "cookie", variantKey: "cookie\x1f", key: `${URL_X}\0cookie\x1f` }),
    "an absent header unknown here": e => ({ ...e, varySignature: "rsc", absent: ["rsc"], variantKey: "rsc\x1f", key: `${URL_X}\0rsc\x1f` }),
    "a Vary without User-Agent": e => ({ ...e, compactVary: "Accept" }),
    "a Vary with a line break": e => ({ ...e, compactVary: "User-Agent\r\nx: y" }),
    "a list of ETags": e => ({ ...e, etag: '"a", "b"' }),
    "a missing ETag field": e => ({ ...e, etag: undefined }),
    "an oversized body": e => ({ ...e, bodyBytes: new Uint8Array(600_000), htmlBytesAfter: 600_000 }),
    "a body that is text": e => ({ ...e, bodyBytes: "v1" }),
    "a body of numbers": e => ({ ...e, bodyBytes: [118, 49] }),
    "a truncated body": e => ({ ...e, bodyBytes: e.bodyBytes.subarray(1) }),
    "NaN as a time": e => ({ ...e, responseTimeMs: NaN }),
    "null as a time": e => ({ ...e, freshUntilMs: null }),
    "an endless lifetime": e => ({ ...e, freshUntilMs: Infinity }),
    "a lifetime that ends before it starts": e => ({ ...e, freshUntilMs: e.responseTimeMs - 1 }),
    "a negative age": e => ({ ...e, initialAgeMs: -1 }),
    "an order that is no integer": e => ({ ...e, order: 1.5 }),
    "no lineage": e => ({ ...e, lineageId: "" }),
    "a huge lineage": e => ({ ...e, lineageId: "x".repeat(10_000) }),
    "no entry at all": () => null,
    "text": () => "entry",
  };
  test("a tampered or corrupt entry is never served; the page is fetched and replaces it", async () => {
    for (const [label, tamper] of Object.entries(TAMPERED)) {
      for (const frontCache of [false, true]) {
        const r = open({ frontCache });
        await r.get();
        const { entries: [good], token } = await r.memory.getUrl(URL_X, { nowMs: T0 });
        assert.ok(good);
        const fresh = rig({ store: r.store, frontCache });
        fresh.script(page("v2"));
        r.broken.getUrl = async () => ({ entries: [tamper(good)], token });
        assert.deepEqual(await fresh.get(), ["miss", "v2"], label);
        assert.deepEqual(fresh.failures, [{ op: "getUrl", reason: "invalid_entry" }], label);
        delete r.broken.getUrl;
        assert.deepEqual(await fresh.get(), ["hit", "v2"], label);
      }
    }
  });

  test("an entry of version 2 with nothing wrong in it is used, by caches that hold HTML", async () => {
    const extension = { formatVersion: 2, representation: "html", deliveredActions: [{ endpoint: "/a", format: "html" }] };
    for (const [options, change, status] of [
      [{}, {}, "hit"], [{}, { replayHeaders: [] }, "hit"], [{ representation: "html" }, {}, "hit"],
      [{ representation: "html" }, { replayHeaders: [] }, "miss"], [{ representation: "markdown" }, {}, "miss"],
      [{}, variantOf(["accept"], `accept=1:${"a".repeat(256)}`), "hit"],
    ]) {
      const r = open();
      await r.get();
      const { entries: [good], token } = await r.memory.getUrl(URL_X, { nowMs: T0 });
      r.broken.getUrl = async () => ({ entries: [{ ...good, ...extension, ...change }], token });
      const reader = rig({ store: r.store, ...options });
      const { cacheStatus, deliveredActions } = await reader.send({ accept: "a".repeat(256) });
      assert.deepEqual([cacheStatus, deliveredActions], [status, status === "hit" ? extension.deliveredActions : []], JSON.stringify([options, change]));
    }
  });

  test("an entry of another lineage from renew() is refused", async () => {
    for (const reason of ["newer_same_lineage", "concurrent_same_lineage"]) {
      const r = open();
      await r.get();
      const { entries: [good] } = await r.memory.getUrl(URL_X, { nowMs: T0 });
      r.clock.advance(60 * SECOND);
      for (const entry of [{ ...good, lineageId: "other" }, { ...good, replayHeaders: [["set-cookie", "a=b"]] }, undefined]) {
        r.broken.renew = async () => ({ stored: false, reason, entry });
        const before = r.calls.length;
        r.script(notModified("v1"), page("v1"));
        assert.deepEqual(await r.get(NO_CACHE), ["miss", "v1"]);
        assert.deepEqual(r.calls.slice(before), ['"v1"', null]);
        assert.deepEqual(r.failures.at(-1), { op: "renew", reason: "invalid_entry" });
      }
    }
  });

  test("a store that always has a concurrent renewal is given up after two retries", async () => {
    const r = open();
    await r.get();
    const { entries: [good] } = await r.memory.getUrl(URL_X, { nowMs: T0 });
    r.clock.advance(60 * SECOND);
    let renewals = 0;
    r.broken.renew = async () => { renewals++; return { stored: false, reason: "concurrent_same_lineage", entry: good }; };
    r.script(notModified("v1"), page("v2"));
    assert.deepEqual([await r.get(), renewals], [["miss", "v2"], 3]);
  });

  test("a purge the shared store refuses is reported to the caller, and still holds here", async () => {
    for (const [method, purge] of [
      ["invalidateUrl", cache => cache.invalidate(URL_X)], ["invalidatePath", cache => cache.invalidatePath("/x")], ["clear", cache => cache.clear()],
    ]) {
      for (const how of ["throw", "reject"]) {
        const front = createMemoryCacheStore();
        const r = open({ frontCache: front });
        await r.get();
        await r.get({}, "https://a.example/other");
        let release;
        r.script(new Promise(resolve => { release = () => resolve(page("old")); }));
        const slow = r.get(NO_CACHE);
        for (let i = 0; i < 100 && r.calls.length < 3; i++) await new Promise(resolve => { setImmediate(resolve); });
        const { entries } = front.stats();
        r.broken[method] = how;
        const pending = purge(r.cache);
        assert.ok(isPromise(pending));
        assert.ok(front.stats().entries < entries, "the copy in front goes at once");
        await assert.rejects(pending, { message: SECRET });
        const { stored } = local(r);
        release();
        assert.deepEqual(await slow, ["miss", "old"]);
        assert.equal(local(r).stored, stored, "a fetch under way stores nothing");
      }
    }
  });

  test("a shared page evicted from the front takes its bookkeeping along", async () => {
    const front = createMemoryCacheStore({ maxEntries: 2 });
    const backend = createMemoryCacheStore({ maxEntries: 1000 });
    const layered = createLayeredCacheStore({ front, backend });
    const r = rig({ store: layered });
    for (let i = 0; i < 50; i++) await r.get({}, `https://a.example/${i}`);
    assert.deepEqual([backend.stats().entries, front.stats().entries], [50, 2]);
    assert.deepEqual([layered.stats(SCOPE), layered.frontStats(SCOPE).entries], [backend.stats(SCOPE), 2]);
    assert.equal(layered[LAYERED_STORE_INTERNAL].frontStats().entries, 2);
  });

  test("a copy somebody else put into the front is not trusted", async () => {
    const [front, elsewhere] = [createMemoryCacheStore(), createMemoryCacheStore()];
    const other = rig({ store: elsewhere });
    other.script(page("foreign"));
    await other.get();
    await front.put((await elsewhere.getUrl(URL_X, { nowMs: T0 })).entries[0]);
    const r = rig({ store: createMemoryCacheStore(), frontCache: front });
    assert.deepEqual([await r.get(), await r.get()], [["miss", "v1"], ["hit", "v1"]]);
  });

  test("a shared store that lost everything and counts from the start again is filled again, front included", async () => {
    let memory = createMemoryCacheStore();
    const methods = Object.keys(createRemoteStore());
    const store = Object.fromEntries(methods.map(name => [name, (...args) => memory[name](...args)]));
    const r = rig({ store, frontCache: true });
    for (let i = 0; i < 5; i++) await r.get(NO_CACHE);
    memory = createMemoryCacheStore();
    r.script(page("v2", { vary: "Accept-Language" }));
    assert.deepEqual([await r.get(), await r.get(), await r.get()], [["miss", "v2"], ["hit", "v2"], ["hit", "v2"]]);
    assert.equal(r.cache.stats().frontHits, 2);
  });

  // --- After an outage: nothing older than what this instance has already seen ---

  const DOWN = ["getUrl", "put", "renew", "supersede", "beginFetch", "invalidateUrl", "invalidatePath", "clear", "validate", "deleteEntry"];
  const LONG = Object.freeze({ "cache-control": "public, max-age=3600" });
  const PRIVATE = Object.freeze({ "cache-control": "private, no-store" });
  const LONG_TTL = Object.freeze({ maxTtlMs: 3_600_000 });
  const fail = (r, methods = DOWN) => { for (const method of methods) if (r.store[method]) r.broken[method] = "throw"; };
  const recover = r => { for (const method of Object.keys(r.broken)) delete r.broken[method]; };
  const storedIn = async r => (await r.memory.getUrl(URL_X, { nowMs: r.clock() })).entries.length;

  /** One instance with v1 stored for an hour, and in front if there is a front. */
  async function warm(options = {}) {
    const r = open({ ...LONG_TTL, ...options });
    r.script(page("v1", LONG));
    assert.deepEqual([await r.get(), await r.get()], [["miss", "v1"], ["hit", "v1"]]);
    return r;
  }
  /** The next request gets v3 from the origin, and the one after that from the cache. */
  async function assertRefilled(r, label) {
    r.script(page("v3", LONG));
    assert.deepEqual(await r.get(), ["miss", "v3"], label);
    r.respond = () => { throw new Error("no further fetch"); };
    assert.deepEqual(await r.get(), ["hit", "v3"], label);
  }

  for (const frontCache of [false, true]) {
    const where = frontCache ? ", with a front cache" : "";

    test(`an answer during an outage outdates what the store still holds after it${where}`, async () => {
      for (const [label, headers, answer, status] of [
        ["private, no-cache", NO_CACHE, page("v2", PRIVATE), "miss"],
        ["public, no-cache", NO_CACHE, page("v2", LONG), "miss"],
        ["private, no-store", { "cache-control": "no-store" }, page("v2", PRIVATE), "bypass"],
        ["public, no-store", { "cache-control": "no-store" }, page("v2", LONG), "bypass"],
        ["private, conditional", { "if-none-match": '"v0"' }, page("v2", PRIVATE), "bypass"],
        ["public, conditional", { "if-none-match": '"v0"' }, page("v2", LONG), "bypass"],
        ["public, a plain request", {}, page("v2", LONG), "miss"],
      ]) {
        const r = await warm({ frontCache });
        fail(r);
        r.script(answer);
        assert.deepEqual(await r.get(headers), [status, "v2"], label);
        assert.equal(await storedIn(r), 1, "the store still has v1");
        recover(r);
        await assertRefilled(r, label);
      }
    });

    test(`the fence holds as long as the purge cannot be made up for${where}`, async () => {
      const r = await warm({ frontCache });
      fail(r);
      r.script(page("v2", PRIVATE));
      await r.get(NO_CACHE);
      recover(r);
      fail(r, ["invalidateUrl"]); // reads work again, purges do not
      for (const version of ["v2", "v3", "v4"]) {
        r.script(page(version, LONG));
        assert.deepEqual(await r.get(), ["miss", version]);
      }
      recover(r);
      await assertRefilled(r);
    });

    test(`a stale page whose revalidation brought a new one during an outage does not return${where}`, async () => {
      const r = open({ frontCache });
      await r.get();
      r.clock.advance(60 * SECOND);
      r.script(() => { fail(r); return page("v2", PRIVATE); });
      assert.deepEqual(await r.get(), ["miss", "v2"]);
      recover(r);
      assert.equal(await storedIn(r), 1, "the store still has v1");
      r.script(page("v3"));
      assert.deepEqual(await r.get(), ["miss", "v3"]);
      assert.deepEqual(r.calls, [null, '"v1"', null], "v1 is not offered for revalidation again");
    });

    test(`a purge that was refused holds here until the store takes it${where}`, async () => {
      for (const [method, purge] of [
        ["invalidateUrl", cache => cache.invalidate(URL_X)], ["invalidatePath", cache => cache.invalidatePath("/x")], ["clear", cache => cache.clear()],
      ]) {
        for (const how of ["throw", "reject"]) {
          const r = await warm({ frontCache });
          r.broken[method] = how;
          await assert.rejects(purge(r.cache), { message: SECRET });
          assert.equal(await storedIn(r), 1);
          r.script(page("v2", LONG));
          assert.deepEqual(await r.get(), ["miss", "v2"], `${method}: still refused`);
          assert.equal(local(r).stored, 1, "and nothing is written meanwhile");
          recover(r);
          await assertRefilled(r, method);
        }
      }
    });

    test(`a failed supersede(), or a failure of what replaces it, keeps the outdated page out${where}`, async () => {
      for (const [used, lacks, ways] of [
        ["supersede", [], ["throw", async () => null, async () => ({ get invalidated() { throw new Error(SECRET); } })]],
        ["deleteEntry", ["supersede"], ["throw"]],
        ["invalidateUrl", ["supersede", "deleteEntry"], ["throw"]],
      ]) {
        for (const bad of ways) {
          const whole = breakable();
          const store = Object.fromEntries(Object.entries(whole.store).filter(([name]) => !lacks.includes(name)));
          const r = Object.assign(rig({ store, ...LONG_TTL, frontCache }), { broken: whole.broken, memory: whole.memory, store });
          r.script(page("v1", LONG), page("v2", LONG));
          await r.get();
          r.broken[used] = bad;
          assert.deepEqual(await r.get({ "cache-control": "no-store" }), ["bypass", "v2"]);
          assert.ok(r.failures.length > 0 && r.failures.every(({ op }) => op === used), used);
          recover(r);
          await assertRefilled(r, used);
        }
      }
    });
  }

  test("a page this instance could not store is not followed by an older one that arrives late", async () => {
    const memory = createMemoryCacheStore();
    const [slow, own] = [breakable(memory), breakable(memory)];
    const [other, r] = [rig({ store: slow.store }), Object.assign(rig({ store: own.store }), own)];
    let arrive;
    slow.broken.put = (...args) => new Promise(resolve => { arrive = () => resolve(memory.put(...args)); });
    const pending = other.get();
    for (let i = 0; i < 1000 && !arrive; i++) await new Promise(resolve => { setImmediate(resolve); });
    r.broken.put = "reject";
    r.script(page("v2"));
    assert.deepEqual(await r.get(), ["miss", "v2"]);
    recover(r);
    arrive();
    await pending;
    assert.equal(await storedIn(r), 1, "v1 is stored now");
    await assertRefilled(r);
  });

  test("an expired page that could be neither confirmed nor deleted is not offered for revalidation again", async () => {
    const r = open();
    await r.get();
    r.clock.advance(60 * SECOND);
    r.broken.deleteEntry = "reject";
    r.script(() => { throw new Error("origin down"); });
    await assert.rejects(r.get(), /origin down/);
    recover(r);
    r.script(page("v2"));
    assert.deepEqual([await r.get(), r.calls], [["miss", "v2"], [null, '"v1"', null]]);
  });

  test("a page read from the store while its purge fails is not served", async () => {
    const r = await warm();
    const whole = createRemoteStore(r.memory);
    let finish;
    r.broken.getUrl = async (...args) => {
      const found = await whole.getUrl(...args);
      await new Promise(resolve => { finish = resolve; });
      return found;
    };
    r.script(page("v2", LONG));
    const pending = r.get();
    for (let i = 0; i < 1000 && !finish; i++) await new Promise(resolve => { setImmediate(resolve); });
    r.broken.invalidateUrl = "reject";
    await assert.rejects(r.cache.invalidate(URL_X));
    recover(r);
    finish();
    assert.deepEqual(await pending, ["miss", "v2"]);
  });

  test("while a page is fenced off, the store is asked for nothing but the purge", async () => {
    const r = await warm();
    r.broken.invalidateUrl = "reject";
    await assert.rejects(r.cache.invalidate(URL_X));
    const asked = [];
    for (const method of DOWN) r.broken[method] = async () => { asked.push(method); throw new Error(SECRET); };
    r.respond = () => page("v2", LONG);
    for (const headers of [{}, NO_CACHE, { "cache-control": "no-store" }, { "if-none-match": '"v0"' }]) {
      asked.length = 0;
      assert.equal((await r.get(headers))[1], "v2");
      assert.deepEqual(asked, ["invalidateUrl"], JSON.stringify(headers));
    }
  });

  test("a page fenced off while others waited for it is not shared with them", async () => {
    const r = open();
    const vary = { vary: "Accept-Language" };
    const [en, fr] = ["en", "fr"].map(language => ({ "accept-language": language }));
    let release;
    r.script(new Promise(resolve => { release = () => resolve(page("fr", vary)); }));
    const pending = [r.get(fr), r.get(fr)];
    for (let i = 0; i < 1000 && r.calls.length < 1; i++) await new Promise(resolve => { setImmediate(resolve); });
    r.broken.supersede = "reject";
    r.script(page("en", vary));
    await r.get({ ...en, "cache-control": "no-store" }); // leaves the fetch of the other variant alone
    recover(r);
    r.script(page("fr-2", vary));
    release();
    assert.deepEqual(await Promise.all(pending), [["miss", "fr"], ["miss", "fr-2"]]);
    assert.equal(local(r).coalesced, 0);
  });

  test("a failed fence purge is shared by the requests that wait for it, and reported once", async t => {
    keepAlive(t);
    const r = await warm({ storeTimeoutMs: TIMEOUT });
    r.broken.invalidateUrl = "throw";
    await assert.rejects(r.cache.invalidate(URL_X));
    let asked = 0;
    r.broken.invalidateUrl = () => { asked++; return new Promise(() => {}); };
    r.respond = () => page("v2", LONG);
    for (const got of await Promise.all([r.get(), r.get(), r.get()])) assert.deepEqual(got, ["miss", "v2"]);
    assert.deepEqual([asked, r.failures], [1, [{ op: "invalidateUrl", reason: "timeout" }]]);
  });

  test("a fence covers what was purged, and nothing else", async () => {
    for (const [method, purge, isGone] of [
      ["invalidateUrl", cache => cache.invalidate(URL_X), url => url === URL_X],
      ["invalidatePath", cache => cache.invalidatePath("/x"), url => url.endsWith("/x")],
      ["clear", cache => cache.clear(), () => true],
    ]) {
      const r = open({ ...LONG_TTL });
      const urls = [URL_X, "https://b.example/x", "https://a.example/y"];
      r.respond = () => page("v1", LONG);
      for (const url of urls) await r.get({}, url);
      r.broken[method] = "reject";
      await assert.rejects(purge(r.cache));
      recover(r);
      r.respond = () => page("v2", LONG);
      for (const url of urls) assert.deepEqual(await r.get({}, url), isGone(url) ? ["miss", "v2"] : ["hit", "v1"], `${method} ${url}`);
      for (const url of urls) assert.equal((await r.get({}, url))[0], "hit");
    }
  });

  test("a purge that succeeds lifts the fences from before it began, and no later one", async () => {
    for (const wider of [cache => cache.invalidate(URL_X), cache => cache.invalidatePath("/x"), cache => cache.clear()]) {
      const r = await warm();
      r.broken.invalidateUrl = "reject";
      await assert.rejects(r.cache.invalidate(URL_X));
      recover(r);
      await wider(r.cache);
      let repeated = 0;
      for (const method of ["invalidateUrl", "invalidatePath", "clear"]) r.broken[method] = async () => { repeated++; };
      await assertRefilled(r);
      assert.equal(repeated, 0, "there is nothing left to make up for");
    }

    const r = await warm();
    let finish;
    r.broken.clear = () => new Promise(resolve => { finish = resolve; });
    const clearing = r.cache.clear();
    r.broken.invalidateUrl = "reject";
    await assert.rejects(r.cache.invalidate(URL_X));
    finish(); // began before the purge that failed, so it may have missed what came between
    await clearing;
    recover(r);
    await assertRefilled(r);
  });

  test("only a purge the store has confirmed ends a fence, however much time goes by", async () => {
    for (const [method, purge] of [
      ["invalidateUrl", cache => cache.invalidate(URL_X)], ["invalidatePath", cache => cache.invalidatePath("/x")], ["clear", cache => cache.clear()],
    ]) {
      for (const stopped of [false, true]) {
        const r = open({ maxTtlMs: 60 * SECOND, maxStaleRevalidateMs: 60 * SECOND });
        if (stopped) r.clock.ms = NaN;
        r.broken[method] = "reject";
        await assert.rejects(purge(r.cache));
        for (const later of [120 * SECOND + 1, 86_400 * SECOND, 365 * 86_400 * SECOND]) {
          r.clock.ms = T0 + later;
          assert.deepEqual(await r.get(), ["miss", "v1"], method);
          assert.equal(local(r).stored, 0, `${method}: still fenced off`);
        }
        let repeated = 0;
        r.broken[method] = async () => { repeated++; };
        assert.deepEqual([await r.get(), await r.get()], [["miss", "v1"], ["hit", "v1"]]);
        assert.equal(repeated, 1, `${method}: made up for once`);
      }
    }
  });

  /** Two instances of one store, of which only the first can lose its connection. */
  function pair(ownOptions, otherOptions = {}) {
    const memory = createMemoryCacheStore();
    const own = breakable(memory);
    const shared = { maxStaleRevalidateMs: 0, maxTtlMs: 60 * SECOND };
    return [
      Object.assign(rig({ store: own.store, ...shared, ...ownOptions }), own),
      rig({ store: createRemoteStore(memory), ...shared, ...otherOptions }),
    ];
  }

  test("a purge that failed is made up for although the page has expired by this instance's clock", async () => {
    for (const frontCache of [false, true]) {
      for (const overflow of [false, true]) {
        const label = `front=${frontCache} overflow=${overflow}`;
        const [a, b] = pair({ frontCache }, { frontCache });
        b.clock.advance(2 * SECOND); // so what it stores is fresh until T0 + 62 s
        assert.deepEqual([await b.get(), await b.get()], [["miss", "v1"], ["hit", "v1"]], label);
        fail(a);
        await assert.rejects(a.cache.invalidate(URL_X));
        a.clock.advance(60.5 * SECOND);
        b.clock.advance(60.5 * SECOND);
        if (overflow) for (let i = 0; i < 256; i++) await assert.rejects(a.cache.invalidate(`https://a.example/${i}`));
        recover(a);
        const cleared = [];
        a.broken.clear = (...args) => { cleared.push(1); return createRemoteStore(a.memory).clear(...args); };
        a.script(page("v2"));
        assert.deepEqual(await a.get(), ["miss", "v2"], label);
        assert.equal(cleared.length, overflow ? 1 : 0, label);
        assert.deepEqual([await b.get(), await a.get()], [["hit", "v2"], ["hit", "v2"]], label);
      }
    }
  });

  test("a purge that failed is made up for also when other instances keep pages for longer", async () => {
    const other = "https://b.example/x";
    for (const frontCache of [false, true]) {
      for (const [method, purge] of [["invalidatePath", cache => cache.invalidatePath("/x")], ["clear", cache => cache.clear()]]) {
        const [a, b] = pair({ frontCache }, { frontCache, ...LONG_TTL });
        b.script(page("withdrawn-v1", LONG));
        assert.deepEqual([await b.get({}, other), await b.get({}, other)], [["miss", "withdrawn-v1"], ["hit", "withdrawn-v1"]]);
        fail(a);
        await assert.rejects(purge(a.cache));
        recover(a);
        for (const r of [a, b]) r.clock.advance(61 * SECOND);
        a.script(page("v2"));
        assert.deepEqual(await a.get(), ["miss", "v2"], method);
        b.script(page("v3", LONG));
        assert.deepEqual(await b.get({}, other), ["miss", "v3"], method);
      }
    }
  });

  test("more fences than are kept become one that covers everything", async () => {
    for (const [method, purge] of [
      ["invalidateUrl", (cache, i) => cache.invalidate(`https://a.example/${i}`)], ["invalidatePath", (cache, i) => cache.invalidatePath(`/${i}`)],
    ]) {
      const r = await warm();
      const cleared = [];
      r.broken[method] = "reject";
      for (let i = 0; i < 256; i++) await assert.rejects(purge(r.cache, i));
      r.broken.clear = async () => { cleared.push("early"); };
      assert.deepEqual(await r.get(), ["hit", "v1"], "256 fences, none for this page");
      assert.deepEqual(cleared, []);
      await assert.rejects(purge(r.cache, 256));
      r.broken.clear = "reject";
      r.script(page("v2", LONG));
      assert.deepEqual(await r.get(), ["miss", "v2"], "any page may be affected now");
      recover(r);
      await assertRefilled(r, method);
      // One clear() made up for all of them.
      r.respond = () => page("0", LONG);
      r.broken[method] = async () => { cleared.push("again"); };
      await r.get({}, "https://a.example/0");
      assert.deepEqual(cleared, []);
    }
  });

  // --- Hostile results ---

  /** An object that has these properties, of which `name` throws when it is read. */
  const trap = (values, name) => Object.defineProperty({ ...values }, name, { enumerable: true, get() { throw new Error(`secret ${SECRET}`); } });
  const trapped = (method, name) => async (r, ...args) => trap(await r.whole[method](...args), name);

  test("a result whose getters throw costs a trip to the origin, and what they throw goes nowhere", async () => {
    const throwing = () => { throw new Error(`secret ${SECRET}`); };
    for (const frontCache of [false, true]) {
      for (const [label, method, answer] of [
        ["getUrl entries", "getUrl", trapped("getUrl", "entries")],
        ["getUrl token", "getUrl", trapped("getUrl", "token")],
        ["getUrl evicted", "getUrl", trapped("getUrl", "evicted")],
        ["an element of entries", "getUrl", async (r, ...args) => {
          const found = await r.whole.getUrl(...args);
          return { ...found, entries: Object.defineProperty([], 0, { enumerable: true, get: throwing }) };
        }],
        ["the length of entries", "getUrl", async () => ({
          entries: new Proxy([], { get: (list, name) => (name === "length" ? throwing() : list[name]) }), token: null,
        })],
        ["beginFetch order", "beginFetch", trapped("beginFetch", "order")],
        ["put stored", "put", trapped("put", "stored")],
        ["put reason", "put", trapped("put", "reason")],
        ["put evicted", "put", trapped("put", "evicted")],
        ["then", "getUrl", () => ({ get then() { return throwing(); } })],
      ]) {
        const r = open({ frontCache });
        r.whole = createRemoteStore(r.memory);
        r.broken[method] = (...args) => answer(r, ...args);
        const { response, cacheStatus } = await r.send();
        assert.deepEqual([cacheStatus, await response.text()], ["miss", "v1"], label);
        assert.doesNotMatch(JSON.stringify([...response.headers]), /secret/);
        assert.deepEqual(r.failures.map(({ op }) => op), [method], label);
        assert.doesNotMatch(JSON.stringify(r.failures), /secret|redis|a\.example/);
        assert.deepEqual([local(r).storeErrors, local(r).stored], [1, 0], label);
        assert.deepEqual(await r.get({ "cache-control": "no-store" }), ["bypass", "v1"], label);
        recover(r);
        r.script(page("v2"));
        await r.get(NO_CACHE);
        assert.deepEqual(await r.get(), ["hit", "v2"], label);
      }

      for (const name of ["stored", "reason", "entry"]) {
        const r = open({ frontCache });
        r.whole = createRemoteStore(r.memory);
        await r.get();
        r.clock.advance(60 * SECOND);
        r.broken.renew = (...args) => trapped("renew", name)(r, ...args);
        r.script(notModified("v1"), page("v2"));
        assert.deepEqual(await r.get(), ["miss", "v2"], `renew ${name}`);
        assert.deepEqual(r.failures, [{ op: "renew", reason: "invalid_result" }]);
      }
    }
  });

  test("validate(): anything but a boolean `valid` drops the copy in front", async () => {
    for (const answer of [trap({}, "valid"), { valid: "true" }, { valid: 1 }, {}, null, undefined, "yes"]) {
      const front = createMemoryCacheStore();
      const r = open({ frontCache: front });
      await r.get();
      r.broken.validate = async () => answer;
      r.script(page("v2"));
      assert.deepEqual(await r.get(), ["miss", "v2"]);
      assert.deepEqual([front.stats().entries, local(r).frontHits, r.failures], [0, 0, [{ op: "getUrl", reason: "error" }]]);
    }
  });

  test("stats() of a store may throw, lie or be a promise", async () => {
    for (const stats of [
      () => trap({ bytes: 1, urls: 1 }, "entries"), () => { throw new Error(SECRET); }, async () => { throw new Error(SECRET); }, async () => ({ entries: 1 }),
      () => null, () => "x", () => ({ entries: "1", bytes: -1, urls: NaN }), () => ({ get then() { throw new Error(SECRET); } }),
    ]) {
      for (const frontCache of [false, true]) {
        const { cache } = rig({ store: { ...createRemoteStore(), stats }, frontCache });
        const { entries, bytes, urls } = cache.stats();
        assert.deepEqual([entries, bytes, urls], [null, null, null]);
      }
    }
  });

  test("an entry is checked and used as it was first read, whatever its getters say later", async () => {
    for (const [field, later] of [
      ["replayHeaders", [["set-cookie", "secret=1"]]], ["bodyBytes", new TextEncoder().encode("secret")], ["canonicalUrl", "https://a.example/secret"],
      ["freshUntilMs", Infinity], ["compactVary", "secret"], ["etag", '"secret"'],
    ]) {
      for (const frontCache of [false, true]) {
        const r = open({ frontCache });
        await r.get();
        const { entries: [good], token } = await r.memory.getUrl(URL_X, { nowMs: T0 });
        const reader = rig({ store: r.store, frontCache });
        let reads = 0;
        r.broken.getUrl = async () => {
          reads = 0;
          return { entries: [Object.defineProperty({ ...good }, field, { enumerable: true, get: () => (reads++ === 0 ? good[field] : later) })], token };
        };
        const { response, cacheStatus } = await reader.send();
        const body = await response.text();
        assert.doesNotMatch(body + JSON.stringify([...response.headers]), /secret/, field);
        assert.equal(body, "v1");
        if (!frontCache) assert.deepEqual([cacheStatus, reads], ["hit", 1], field);
      }
    }
    // The same for the pairs inside.
    const r = open();
    await r.get();
    const { entries: [good], token } = await r.memory.getUrl(URL_X, { nowMs: T0 });
    let reads = 0;
    const pair = Object.defineProperty(["x-robots-tag", ""], 1, { get: () => (reads++ === 0 ? "noindex" : "secret") });
    r.broken.getUrl = async () => ({ entries: [{ ...good, replayHeaders: [pair] }], token });
    assert.equal((await r.send()).response.headers.get("x-robots-tag"), "noindex");
    for (const name of ["bodyBytes", "replayHeaders", "order"]) {
      r.broken.getUrl = async () => ({ entries: [trap(good, name)], token });
      assert.deepEqual(await r.get(), ["miss", "v1"], name);
      assert.deepEqual(r.failures.at(-1), { op: "getUrl", reason: "invalid_entry" });
    }
  });

  // --- Copies in front that are replaced while the shared store confirms them ---

  const settled = async isDone => { for (let i = 0; i < 1000 && !isDone(); i++) await new Promise(resolve => { setImmediate(resolve); }); assert.ok(isDone()); };
  const gate = () => { const g = {}; g.promise = new Promise(resolve => { g.open = resolve; }); return g; };

  test("a copy purged or replaced while the shared store confirms it is not served", async () => {
    const noindex = { "x-robots-tag": "noindex" };
    for (const [label, change, want] of [
      ["purged", async r => { await r.cache.invalidate(URL_X); r.respond = () => page("v2"); }, ["miss", "v2", null]],
      ["purged and fetched again", async r => {
        await r.cache.invalidate(URL_X);
        r.script(page("v2"));
        assert.deepEqual(await r.get(), ["miss", "v2"]);
      }, ["hit", "v2", null]],
      ["replaced", async r => { r.script(page("v2")); assert.deepEqual(await r.get(NO_CACHE), ["miss", "v2"]); }, ["hit", "v2", null]],
      ["renewed", async r => { r.script(notModified("v1", noindex)); assert.deepEqual(await r.get(NO_CACHE), ["revalidated", "v1"]); }, ["hit", "v1", "noindex"]],
    ]) {
      const r = open({ frontCache: true });
      const whole = createRemoteStore(r.memory);
      await r.get();
      const g = gate();
      let confirmed = false;
      r.broken.validate = async (...args) => {
        const answer = await whole.validate(...args);
        assert.deepEqual(answer, { valid: true });
        confirmed = true;
        await g.promise;
        return answer;
      };
      const pending = r.send();
      await settled(() => confirmed);
      delete r.broken.validate;
      await change(r);
      g.open();
      const { response, cacheStatus } = await pending;
      assert.deepEqual([cacheStatus, await response.text(), response.headers.get("x-robots-tag")], want, label);
      assert.equal((await r.get())[1], want[1], label);
    }
  });

  test("touch() with a lineage and order counts only for that entry", async () => {
    const store = createMemoryCacheStore();
    const r = rig({ store });
    await r.get();
    const { entries: [{ variantKey, lineageId, order }] } = await store.getUrl(URL_X, { nowMs: T0 });
    for (const [context, want] of [
      [{}, true], [{ lineageId, order }, true], [{ lineageId }, true], [{ lineageId: "other", order }, false], [{ lineageId, order: order + 1 }, false],
    ]) assert.equal(await store.touch(URL_X, variantKey, context), want);
    assert.equal(await store.touch(URL_X, "none", {}), false);
  });

  // --- What does not end the lifetime of a page ---

  const down = () => { throw new Error("origin down"); };

  test("a clock behind that of the instance that stored a page does not evict it", async () => {
    const store = createMemoryCacheStore();
    const [ahead, behind] = [rig({ store }), rig({ store })];
    ahead.clock.advance(10);
    ahead.script(page("v1", { etag: null }));
    await ahead.get();
    behind.script(down);
    await assert.rejects(behind.get(), /origin down/);
    assert.deepEqual([await ahead.get(), behind.cache.stats().evicted], [["hit", "v1"], 0]);
  });

  test("a request without a usable clock leaves a fresh page stored, unless its answer outdates it", async () => {
    const noStore = { "cache-control": "no-store" };
    for (const makeStore of [() => undefined, createMemoryCacheStore, createRemoteStore, createMinimalStore]) {
      for (const headers of [{}, NO_CACHE, noStore]) {
        for (const [label, answer, kept] of [
          ["the origin fails", down, true], ["the same page", () => page("v1"), true],
          ["a new page", () => page("v2"), false], ["a private page", () => page("v1", { "cache-control": "private" }), false],
        ]) {
          const r = rig({ store: makeStore() });
          await r.get();
          r.clock.ms = NaN;
          r.script(answer);
          if (answer === down) await assert.rejects(r.get(headers), /origin down/);
          else assert.equal((await r.get(headers))[0], headers === noStore ? "bypass" : "miss");
          r.clock.ms = T0 + SECOND;
          r.respond = () => page("later");
          assert.deepEqual(await r.get(), kept ? ["hit", "v1"] : ["miss", "later"], `${label}, ${JSON.stringify(headers)}`);
        }
      }
    }
  });

  test("without beginFetch(), an instance whose clock is unusable still outdates what another stored", async () => {
    const store = createMinimalStore();
    const [one, two] = [rig({ store }), rig({ store })];
    one.clock.ms = Date.now() - SECOND; // the unusable clock is replaced by the host's
    await one.get();
    two.clock.ms = NaN;
    two.script(page("v2"));
    assert.deepEqual(await two.get(), ["miss", "v2"]);
    one.respond = () => page("v3");
    assert.deepEqual(await one.get(), ["miss", "v3"]);
  });

  test("a clock that fails while the origin answers does not evict the page either", async () => {
    for (const answer of [down, () => notModified("v1")]) {
      const r = rig({ store: createMemoryCacheStore() });
      await r.get();
      r.script(() => { r.clock.ms = NaN; return answer(); });
      if (answer === down) await assert.rejects(r.get(NO_CACHE), /origin down/);
      else assert.deepEqual([await r.get(NO_CACHE), r.calls], [["miss", "v1"], [null, '"v1"', null]]);
      r.clock.ms = T0;
      r.respond = down;
      assert.deepEqual(await r.get(), ["hit", "v1"]);
    }
  });

  test("stricter limits do not evict what is still fresh for others; what is expired for all goes", async () => {
    for (const strict of [{ maxTtlMs: 5 * SECOND, maxStaleRevalidateMs: 0 }, { maxTtlMs: 5 * SECOND }]) {
      const store = createMemoryCacheStore();
      const [lax, brief] = [rig({ store }), rig({ store, ...strict })];
      await lax.get();
      for (const r of [lax, brief]) r.clock.advance(6 * SECOND);
      brief.script(down);
      await assert.rejects(brief.get(), /origin down/);
      assert.deepEqual([await lax.get(), brief.cache.stats().evicted, brief.cache.stats().invalidated], [["hit", "v1"], 0, 0]);
      for (const r of [lax, brief]) r.clock.advance(3_655 * SECOND);
      brief.script(down);
      await assert.rejects(brief.get(), /origin down/);
      assert.equal(store.stats().entries, 0);
    }
  });

  test("isStoredEntryExpired() goes by the lifetimes in the store, not by this cache's cut", async () => {
    const store = createMemoryCacheStore();
    await rig({ store }).get();
    const { entries: [entry] } = await store.getUrl(URL_X, { nowMs: T0 });
    const config = policy.normalizeCacheOptions({ maxTtlMs: 5 * SECOND, maxStaleRevalidateMs: 0 }, { validateStore: () => true, validateFrontCache: () => true });
    const cut = policy.validateStoredEntry(entry, config, URL_X);
    assert.deepEqual([cut.freshUntilMs, cut.staleUntilMs], [T0 + 5 * SECOND, T0 + 5 * SECOND]);
    for (const record of [entry, cut, policy.validateStoredEntry(cut, { ...config, maxTtlMs: SECOND }, URL_X)]) {
      for (const [nowMs, stale, expired] of [
        [NaN, false, false], [undefined, false, false], [Infinity, false, false], [T0 - 1, false, false], [T0 + 6 * SECOND, false, false],
        [T0 + 60 * SECOND - 1, false, false], [T0 + 60 * SECOND, true, false], [entry.staleUntilMs, true, false], [entry.staleUntilMs + 1, true, true],
      ]) assert.deepEqual([policy.isStoredEntryStale(record, nowMs), policy.isStoredEntryExpired(record, nowMs)], [stale, expired], String(nowMs));
    }
  });

  // --- Stores that return only the variant asked for ---

  /** A store may leave out the variants that `varyValues` does not select. */
  function selecting(memory = createMemoryCacheStore(), lacks = []) {
    const store = createRemoteStore(memory);
    for (const name of lacks) delete store[name];
    return {
      ...store,
      async getUrl(url, context) {
        const found = await store.getUrl(url, context);
        const { varyValues } = context;
        return varyValues ? { ...found, entries: found.entries.filter(e => e.variant === policy.variantOf({ varyValues }, e.splitting)) } : found;
      },
    };
  }
  const LANGUAGE = { vary: "Accept-Language" };
  const [en, fr] = ["en", "fr"].map(language => ({ "accept-language": language }));

  test("another Vary drops the other variants too, also through a store without supersede()", async () => {
    for (const store of [
      () => selecting(undefined, ["supersede", "renew"]), () => selecting(undefined, ["supersede", "renew", "deleteEntry"]), () => selecting(),
      () => { const { supersede, renew, ...rest } = createRemoteStore(); return rest; },
    ]) {
      for (const frontCache of [false, true]) {
        for (const [headers, answer] of [
          [{ ...en, "cache-control": "no-store" }, page("new", { vary: "Accept" })],
          [{ ...fr, "if-none-match": '"fr"' }, notModified("fr", { vary: "Accept" })],
        ]) {
          const r = rig({ store: store(), frontCache });
          r.script(page("en", LANGUAGE), page("fr", LANGUAGE));
          for (const language of [en, fr, en, fr]) await r.get(language);
          assert.equal(r.cache.stats().hits, 2);
          r.script(answer);
          assert.equal((await r.get(headers))[0], "bypass");
          r.respond = () => page("later", { vary: "Accept" });
          assert.deepEqual(await r.get(fr), ["miss", "later"]);
          assert.deepEqual(await r.get(en), ["hit", "later"]);
          assert.deepEqual(r.failures, []);
        }
      }
    }
  });

  test("a 304 with another Vary withdraws a variant that this reader does not select", async () => {
    for (const frontCache of [false, true]) {
      const r = rig({ store: selecting(), frontCache });
      r.script(page("en", LANGUAGE), notModified("fr", { vary: "Accept" }));
      await r.get(en);
      assert.equal((await r.get({ ...fr, "if-none-match": '"fr"' }))[0], "bypass");
      r.respond = () => page("later");
      assert.deepEqual(await r.get(en), ["miss", "later"]);
    }
  });

  // --- One wait per request ---

  /** Every operation from `first` on hangs. Returns the names of those that were asked. */
  function hangFrom(r, first) {
    const asked = [];
    let hangs = false;
    const whole = createRemoteStore(r.memory);
    for (const method of DOWN) {
      r.broken[method] = (...args) => {
        hangs ||= method === first;
        if (!hangs) return whole[method](...args);
        asked.push(method);
        return new Promise(() => {});
      };
    }
    return asked;
  }

  test("a store that hangs holds one request up once, however many operations it needs", async t => {
    keepAlive(t);
    // Only the hanging operation takes time. Leave the real timeout in place
    // and don't charge the in-memory calls for pauses in the test process.
    t.mock.method(globalThis.performance, "now", () => 0);
    const STORE_TIMEOUT = 60;
    const waited = [];
    const { setTimeout: set } = globalThis;
    t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => set((...given) => { waited.push(ms); callback(...given); }, ms, ...args));
    for (const frontCache of [false, true]) {
      for (const [label, first, headers, answers, want] of [
        ["a miss, private", "getUrl", {}, [page("v2", PRIVATE)], ["miss", "v2"]],
        ["a miss, public", "getUrl", {}, [page("v2")], ["miss", "v2"]],
        ["no-store, private", "beginFetch", { "cache-control": "no-store" }, [page("v2", PRIVATE)], ["bypass", "v2"]],
        ["no-store, public", "beginFetch", { "cache-control": "no-store" }, [page("v2")], ["bypass", "v2"]],
        ["no-store, supersede", "supersede", { "cache-control": "no-store" }, [page("v2")], ["bypass", "v2"]],
        ["a condition, public", "getUrl", { "if-none-match": '"v0"' }, [notModified("v2", { vary: "Accept" })], ["bypass", ""]],
        ["a revalidation", "renew", NO_CACHE, [notModified("v1"), page("v2", PRIVATE)], ["miss", "v2"]],
        ["put", "put", NO_CACHE, [page("v2")], ["miss", "v2"]],
      ]) {
        const r = open({ frontCache, storeTimeoutMs: 10_000 });
        const reader = Object.assign(rig({ store: r.store, frontCache, storeTimeoutMs: STORE_TIMEOUT }), { broken: r.broken, memory: r.memory });
        await r.get();
        waited.length = 0;
        const asked = hangFrom(r, first);
        reader.script(...answers);
        reader.clock.advance(SECOND);
        assert.deepEqual(await reader.get(headers), want, label);
        assert.deepEqual(asked, [first], label);
        const store = waited.filter(ms => ms > 0 && ms <= STORE_TIMEOUT);
        assert.equal(store.length, 1, `${label}: waited ${store}`);
        assert.deepEqual(reader.failures, [{ op: first, reason: "timeout" }], label);
        recover(r);
        reader.script(page("v3"));
        assert.deepEqual([await reader.get(), await reader.get()], [["miss", "v3"], ["hit", "v3"]], label);
      }
    }
  });

  test("requests that wait for one another do not each wait for the store as well", async t => {
    keepAlive(t);
    for (const [first, prepare] of [["put", async () => {}], ["renew", async r => { r.script(page("v1", { "cache-control": "public, max-age=0" })); await r.get(); }]]) {
      const r = open({ storeTimeoutMs: TIMEOUT });
      await prepare(r);
      const { length } = r.calls;
      const asked = hangFrom(r, first);
      const g = gate();
      const zero = { "cache-control": "public, max-age=0" };
      r.respond = async () => { await g.promise; return r.calls.length - length <= 3 && first === "renew" ? notModified("v1", zero) : page("v2"); };
      const pending = [r.get(), r.get(), r.get()];
      await settled(() => r.calls.length - length === (first === "renew" ? 3 : 1));
      for (let i = 0; i < 20; i++) await new Promise(resolve => { setImmediate(resolve); }); // for those that wait to get there
      g.open();
      await new Promise(resolve => { setTimeout(resolve, 5); });
      r.respond = () => page("v2");
      for (const [status, body] of await Promise.all(pending)) assert.deepEqual([status, body], ["miss", "v2"]);
      assert.deepEqual([asked, r.failures], [[first], [{ op: first, reason: "timeout" }]]);
    }
  });

  test("only waiting for the store counts, and all of it does", async t => {
    let elapsed = 0;
    t.mock.method(globalThis.performance, "now", () => elapsed);
    const slow = ms => {
      const store = createRemoteStore();
      return Object.fromEntries(Object.entries(store).map(([name, method]) => [name, async (...args) => { elapsed += ms; return method(...args); }]));
    };
    const origin = () => { elapsed += 60_000; return page("v1"); };
    const patient = rig({ store: slow(4000) });
    patient.respond = origin;
    assert.deepEqual([await patient.get(), await patient.get()], [["miss", "v1"], ["hit", "v1"]], "3 x 4 s of 10 s, the last one finished");
    assert.deepEqual(patient.failures, []);

    const spent = rig({ store: slow(5000) }); // nothing is left for put
    spent.respond = origin;
    assert.deepEqual(await spent.get(), ["miss", "v1"]);
    assert.deepEqual([spent.failures, spent.cache.stats().stored], [[{ op: "put", reason: "timeout" }], 0], "reported once, though nothing timed out");
  });

  test("a slow origin does not use up the time for the store", async t => {
    keepAlive(t);
    const r = open({ storeTimeoutMs: TIMEOUT });
    r.respond = async () => { await new Promise(resolve => { setTimeout(resolve, TIMEOUT * 2); }); return page("v1"); };
    assert.deepEqual([await r.get(), await r.get(), r.failures], [["miss", "v1"], ["hit", "v1"], []]);
  });

  test("an operation that fails at once does not stop the others", async () => {
    const r = open();
    await r.get();
    r.broken.renew = "throw";
    r.script(notModified("v1"), page("v2"));
    assert.deepEqual([await r.get(NO_CACHE), await r.get()], [["miss", "v2"], ["hit", "v2"]]);
    // The store takes purges, so other instances learn at once that the page is gone.
    r.broken.beginFetch = "throw";
    r.script(page("v3", PRIVATE));
    assert.deepEqual(await r.get(NO_CACHE), ["miss", "v3"]);
    assert.equal(await storedIn(r), 0);
  });

  // --- Older fetches of the same instance ---

  test("an older fetch under way stores nothing once a newer answer could not reach the store", async () => {
    for (const [label, method, headers, answer] of [
      ["put", "put", NO_CACHE, () => page("v2")],
      ["getUrl for a condition", "getUrl", { "if-none-match": '"v2"' }, () => notModified("v2")],
      ["supersede", "supersede", { "cache-control": "no-store" }, () => page("v2")],
      ["beginFetch", "beginFetch", { "cache-control": "no-store" }, () => page("v2")],
      ["getUrl", "getUrl", NO_CACHE, () => page("v2")],
    ]) {
      for (const frontCache of [false, true]) {
        const r = open({ frontCache });
        const g = gate();
        r.script(g.promise);
        const slow = r.get();
        await settled(() => r.calls.length === 1);
        r.broken[method] = "reject";
        r.script(answer);
        await r.get(headers);
        recover(r);
        g.open(page("v1-old"));
        assert.deepEqual(await slow, ["miss", "v1-old"], "its own reader still gets it");
        const second = rig({ store: createRemoteStore(r.memory), frontCache });
        second.script(page("v3"));
        assert.deepEqual(await second.get(), ["miss", "v3"], label);
      }
    }
  });

  // --- Answers from before a purge, or from before the store lost everything ---

  /** Two instances of one store that can lose everything. `asked` lists the writes of the first. */
  function twoInstances({ lacks = [], ...options } = {}) {
    let whole = createRemoteStore();
    const asked = [];
    const connect = log => Object.fromEntries(Object.keys(whole).filter(name => !lacks.includes(name)).map(name => [name, (...args) => {
      log?.push(name);
      return whole[name](...args);
    }]));
    const [a, b] = [connect(asked), connect()].map(store => rig({ store, maxEntryBytes: 8192, ...options }));
    return { a, b, asked, reset: () => { whole = createRemoteStore(); } };
  }

  /** Start a request whose answer waits. Returns how to finish it. */
  async function startSlow(r, headers = NO_CACHE) {
    const before = r.calls.length;
    const g = gate();
    r.script(g.promise);
    const pending = r.get(headers);
    await settled(() => r.calls.length === before + 1);
    return answer => { g.open(answer); return pending; };
  }

  const CHANGES = [
    ["reset", ({ reset }) => reset()], ["invalidate", ({ b }) => b.cache.invalidate(URL_X)],
    ["invalidatePath", ({ b }) => b.cache.invalidatePath("/x")], ["clear", ({ b }) => b.cache.clear()],
  ];
  const NO_STORE = { "cache-control": "no-store" };
  const LATE_ANSWERS = [
    ["normal", NO_CACHE, () => page("old")],
    ["too large", NO_CACHE, () => page("x".repeat(9000))],
    ["private", NO_CACHE, () => page("old", PRIVATE)],
    ["max-age=0 without an ETag", NO_CACHE, () => page("old", { "cache-control": "public, max-age=0", etag: null })],
    ["404", NO_CACHE, () => new Response("gone", { status: 404 })],
    ["unexpected 304", NO_CACHE, () => notModified("old")],
    ["another Vary", NO_CACHE, () => page("old", { vary: "Accept-Language" })],
    ["a body that breaks off", NO_CACHE, () => new Response(new ReadableStream({ pull(c) { c.error(new Error("broken")); } }), { headers: page("old").headers })],
    ["no-store", NO_STORE, () => page("old")],
    ["no-store, private", NO_STORE, () => page("old", PRIVATE)],
    ["no-store, unexpected 304", NO_STORE, () => notModified("old")],
    ["conditional, 304", { "if-none-match": '"old"' }, () => notModified("old")],
    ["conditional, private 304", { "if-none-match": '"old"' }, () => notModified("old", PRIVATE)],
    ["conditional, 200", { "if-none-match": '"old"' }, () => page("old")],
  ];

  for (const [change, apply] of CHANGES) {
    test(`${change}: an answer to a fetch from before it leaves newer pages and fetches alone`, async () => {
      for (const [kind, headers, answer] of LATE_ANSWERS) {
        for (const options of [{}, { frontCache: true }, { lacks: ["supersede"] }]) {
          const label = `${kind} ${JSON.stringify(options)}`;
          const both = twoInstances(options);
          const { a, b } = both;
          for (let i = 0; i < 9; i++) await b.get(NO_CACHE, "https://a.example/y"); // fetch A gets a high order
          const finishA = await startSlow(a, headers);
          await apply(both);
          b.script(page("new"));
          assert.deepEqual(await b.get(), ["miss", "new"], label);
          const finishB = await startSlow(a);
          await finishA(answer()).catch(error => assert.equal(error.message, "broken"));
          assert.deepEqual(await b.get(), ["hit", "new"], label);
          assert.deepEqual(await finishB(page("newest")), ["miss", "newest"], label);
          assert.deepEqual([await a.get(), await b.get()], [["hit", "newest"], ["hit", "newest"]], label);
        }
      }
    });
  }

  test("the same when the clock fails while the origin answers", async () => {
    for (const [, apply] of CHANGES) {
      const both = twoInstances();
      const { a, b } = both;
      for (let i = 0; i < 9; i++) await b.get(NO_CACHE, "https://a.example/y");
      const finishA = await startSlow(a);
      await apply(both);
      b.script(page("new"));
      await b.get();
      const finishB = await startSlow(a);
      a.clock.ms = NaN;
      assert.deepEqual(await finishA(page("old")), ["miss", "old"]);
      a.clock.ms = T0;
      assert.deepEqual(await b.get(), ["hit", "new"]);
      await finishB(page("newest"));
      assert.deepEqual(await b.get(), ["hit", "newest"]);
    }
  });

  test("without a purge since, an answer that is not public still drops the page and stops the fetches under way", async () => {
    for (const lacks of [[], ["beginFetch"]]) {
      const { a, b } = twoInstances({ lacks });
      await b.get();
      const finishA = await startSlow(a);
      const finishB = await startSlow(a);
      await finishA(page("old", PRIVATE));
      assert.deepEqual(await finishB(page("v2")), ["miss", "v2"]);
      b.script(page("v3"));
      assert.deepEqual(await b.get(), ["miss", "v3"]);
    }
  });

  test("a fetch that was purged, here or elsewhere, writes nothing more once it could not store its page", async () => {
    for (const [name, purge] of [
      ["invalidate", cache => cache.invalidate(URL_X)], ["invalidatePath", cache => cache.invalidatePath("/x")], ["clear", cache => cache.clear()],
    ]) {
      for (const by of ["a", "b"]) {
        const both = twoInstances();
        const finish = await startSlow(both.a, {});
        await purge(both[by].cache);
        both.asked.length = 0;
        assert.deepEqual(await finish(page("v1")), ["miss", "v1"]);
        assert.deepEqual(both.asked, by === "a" ? [] : ["put"], `${name} by ${by}`);
      }
    }
  });

  test("without beginFetch(), a withdrawal holds although the page was purged after the token was read", async () => {
    const { a, b } = twoInstances({ lacks: ["beginFetch"] });
    await b.get();
    const [first, second] = [gate(), gate()];
    a.script(first.promise, second.promise);
    const pending = a.get(NO_CACHE);
    await settled(() => a.calls.length === 1);
    await b.cache.invalidate(URL_X);
    first.open(notModified("v1")); // confirms a page that is gone, so the page is fetched in full
    await settled(() => a.calls.length === 2);
    b.script(page("v2"));
    assert.deepEqual(await b.get(), ["miss", "v2"]);
    second.open(page("v3", PRIVATE));
    assert.deepEqual(await pending, ["miss", "v3"]);
    b.script(page("v4"));
    assert.deepEqual(await b.get(), ["miss", "v4"]);
  });

  test("a fetch that a newer answer contradicts stores nothing, and still outdates the page it was to confirm", async () => {
    const { a, b } = twoInstances();
    await a.get();
    const finish = await startSlow(a);
    a.script(page("v1"));
    assert.deepEqual(await a.get(NO_STORE), ["bypass", "v1"]); // newer, and confirms the stored page
    assert.deepEqual(await finish(page("v2")), ["miss", "v2"]);
    b.script(page("v3"));
    assert.deepEqual(await b.get(), ["miss", "v3"]);
  });

  test("a token is the store's own: whatever it holds, a private answer is served and drops the page", async () => {
    let reads = 0;
    const throwing = () => { reads++; throw new Error(SECRET); };
    const epoch = { seed: "s", c: 0, p: 0, u: 0 };
    for (const [label, tokenOf] of [
      ["a symbol", order => ({ ...epoch, order, c: Symbol("c") })],
      ["an object without a prototype", order => ({ ...epoch, order, c: Object.create(null) })],
      ["a throwing valueOf()", order => ({ ...epoch, order, c: { valueOf: throwing } })],
      ["a BigInt", order => ({ ...epoch, order, u: BigInt(order) })],
      ["only a seed that always differs", order => ({ order, seed: `s${order}` })],
      ["a throwing getter", order => Object.defineProperty({ ...epoch, order }, "seed", { get: throwing })],
      ["a throwing getter of a counter", order => Object.defineProperty({ ...epoch, order }, "p", { get: throwing })],
      ["a proxy", order => new Proxy({ ...epoch, order }, { getOwnPropertyDescriptor: throwing })],
      ["inherited fields", order => Object.assign(Object.create({ ...epoch, seed: `s${order}` }), { order })],
      ["a string", String], ["a number", order => order], ["null", () => null],
    ]) {
      reads = 0;
      let order = 0;
      let purged = 0;
      const token = () => tokenOf(++order);
      const store = {
        beginFetch: async () => token(), getUrl: async () => ({ entries: [], token: token() }), put: async () => ({ stored: true }),
        invalidateUrl: async () => { purged++; return 1; }, invalidatePath: async () => 0, clear: async () => 0,
      };
      const r = rig({ store, coalesce: false });
      const finish = await startSlow(r, {});
      r.script(page("private", PRIVATE));
      assert.deepEqual(await r.get(), ["miss", "private"], label);
      assert.ok(purged > 0, label);
      assert.deepEqual(await finish(page("old")), ["miss", "old"], label);
      assert.equal(r.cache.stats().stored, 0, `${label}: the older fetch was stopped`);
      if (label !== "a proxy") assert.equal(reads, 0, label);
    }
  });

  test("a 304 that contradicts the page removes it, also when a fetch too many to track might have been purged", async t => {
    const r = rig({ maxInflight: 1 });
    r.script(page("1"));
    assert.deepEqual(await r.get(), ["miss", "1"]);
    // Up to 256 fetches are told one by one what a purge is about. For any beyond that, it could be their page.
    const releases = [];
    r.respond = () => new Promise(resolve => { releases.push(() => resolve(page("other"))); });
    const others = Array.from({ length: 256 }, (_, i) => r.get({}, `https://a.example/other-${i}`));
    r.respond = () => page("unexpected");
    t.after(() => {
      for (const release of releases) release();
      return Promise.all(others);
    });
    let arrive;
    r.script(() => new Promise(resolve => { arrive = resolve; }), page("2"), page("2"));
    const refresh = r.get(NO_CACHE);
    assert.deepEqual([releases.length, r.calls.at(-1)], [256, '"1"']);
    r.cache.invalidatePath("/unrelated");
    arrive(notModified("2"));
    assert.deepEqual(await refresh, ["miss", "2"]);
    assert.deepEqual(await r.get(), ["miss", "2"], "not the page the origin has just contradicted");
    assert.deepEqual(await r.get(), ["hit", "2"]);
    assert.deepEqual(r.calls.slice(-3), ['"1"', null, null]);
  });

  test("a page stored under another Vary does not stop a newer fetch from replacing it", async () => {
    const { a, b } = twoInstances();
    const vary = { vary: "Accept-Language" };
    await a.get();
    const finishA = await startSlow(a);
    const finishB = await startSlow(a);
    await finishA(page("v2", vary));
    assert.deepEqual(await finishB(page("v3", vary)), ["miss", "v3"]);
    assert.deepEqual([await a.get(), await b.get()], [["hit", "v3"], ["hit", "v3"]], "a reader has already seen v3");
  });
});

// --- HTML and Markdown -------------------------------------------------------------

describe("the cache holds HTML only", () => {
  const MARKDOWN = { accept: "text/markdown" };
  const HTML = { accept: "text/html" };
  const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
  /** What core.optimize(…, { markdown: true }) makes of a page for this request. */
  const respondAs = (type, body) => new Response(body, { headers: { "content-type": type, "cache-control": "private, no-store", vary: "User-Agent, Accept" } });
  const varyOf = response => response.headers.get("vary").toLowerCase().split(",").map(name => name.trim());
  const WANTS_HTML = [
    {}, HTML, { accept: "text/html, text/markdown;q=0.5" }, { accept: "text/html, text/markdown" }, { accept: "text/markdown, text/html" },
    { accept: "*/*" }, { accept: "text/*" }, { accept: "text/markdown;q=0" }, { accept: "text/markdown;q=2" }, { accept: 'text/markdown, "' },
  ];
  const WANTS_MARKDOWN = [
    MARKDOWN, { accept: "text/markdown;q=1, text/html;q=0.5" }, { accept: "text/html;q=0.5, TEXT/Markdown ; q=0.6" }, { accept: "text/markdown, */*;q=0.1" },
  ];
  /** The store with every call counted. A memory store stays as it is: the cache knows it by its brand. */
  const spyOn = store => {
    const spy = { calls: 0, store };
    if (store && !isMemoryCacheStore(store)) {
      spy.store = Object.fromEntries(Object.entries(store).map(([name, run]) => [name, (...args) => { spy.calls++; return run(...args); }]));
    }
    return spy;
  };

  test("ensureVaryAccept() adds Accept once", () => {
    for (const [value, want] of [
      [null, "Accept"], ["", "Accept"], ["User-Agent", "User-Agent, Accept"], ["Accept-Encoding, User-Agent", "Accept-Encoding, User-Agent, Accept"],
      ["ACCEPT ,User-Agent", "ACCEPT, User-Agent"], ["*", "*"], ["User-Agent, *", "User-Agent, *"],
    ]) assert.equal(policy.ensureVaryAccept(value), want, String(value));
  });

  test("mixed traffic: readers that take HTML share one page that varies on Accept, the others bypass it", async () => {
    // What core makes of the page for this reader, in the format its Accept asks for.
    const compact = { type: "text/html; charset=utf-8", text: "compact" };
    const send = (cache, headers, calls) => cache.resolve({
      request: new Request(URL_X, { headers }),
      fetchUpstream: async () => { calls.push(headers); return page("v1"); },
      transform: async () => ({
        response: WANTS_MARKDOWN.includes(headers) ? respondAs(MARKDOWN_TYPE, "# v1") : respondAs(compact.type, compact.text), rewritten: true,
      }),
    });
    for (const makeStore of [() => undefined, createMemoryCacheStore, createRemoteStore, createMinimalStore]) {
      for (const first of WANTS_HTML) {
        const spy = spyOn(makeStore());
        const cache = createCompactHtmlCache({ now: createClock(), storeTimeoutMs: 10_000, store: spy.store, markdown: true });
        const calls = [];
        const expectHtml = async (headers, status) => {
          const { cacheStatus, response } = await send(cache, headers, calls);
          assert.deepEqual([cacheStatus, response.headers.get("content-type"), await response.text()], [status, compact.type, compact.text], JSON.stringify(headers));
          assert.deepEqual(varyOf(response), ["user-agent", "accept"]);
        };
        const expectMarkdown = async headers => {
          const before = [spy.calls, cache.stats()];
          const { cacheStatus, response } = await send(cache, headers, calls);
          assert.deepEqual([cacheStatus, response.headers.get("content-type"), await response.text()], ["bypass", MARKDOWN_TYPE, "# v1"], headers.accept);
          assert.deepEqual([spy.calls, cache.stats()], [before[0], { ...before[1], bypassed: before[1].bypassed + 1 }]);
        };
        await expectMarkdown(MARKDOWN); // on an empty cache too
        await expectHtml(first, "miss");
        for (const headers of WANTS_MARKDOWN) {
          await expectMarkdown(headers);
          await expectHtml(first, "hit");
        }
        for (const headers of WANTS_HTML) await expectHtml(headers, "hit");
        assert.equal(calls.length, 2 + WANTS_MARKDOWN.length);
        assert.equal(cache.stats().stored, 1);
      }
    }
  });

  test("a request that prefers Markdown never touches the store, and never gets the stored HTML", async () => {
    for (const makeStore of [() => undefined, createMemoryCacheStore, createRemoteStore]) {
      const spy = spyOn(makeStore());
      let answer = () => respondAs(MARKDOWN_TYPE, "# v1");
      const r = rig({
        store: spy.store, markdown: true,
        transform: async response => ({ response: response.headers.has("x-markdown") ? answer() : response, rewritten: true }),
      });
      assert.deepEqual([await r.get(HTML), await r.get(HTML)], [["miss", "v1"], ["hit", "v1"]]);
      const before = r.cache.stats();
      spy.calls = 0;

      r.script(page("v1", { "x-markdown": "1" }));
      const { cacheStatus, response } = await r.send(MARKDOWN);
      assert.deepEqual([cacheStatus, response.headers.get("content-type"), await response.text()], ["bypass", MARKDOWN_TYPE, "# v1"]);
      // Core found no safe Markdown: this reader's HTML is not stored either.
      answer = () => respondAs("text/html", "compact");
      r.script(page("v1", { "x-markdown": "1" }));
      assert.deepEqual(await r.get(MARKDOWN), ["bypass", "compact"]);
      // Nor does what the origin tells this reader withdraw the page of others.
      r.script(page("v2", { "cache-control": "private" }));
      assert.deepEqual(await r.get({ ...MARKDOWN, ...NO_CACHE }), ["bypass", "v2"]);

      assert.equal(spy.calls, 0);
      assert.deepEqual(r.cache.stats(), { ...before, bypassed: before.bypassed + 3 });
      assert.deepEqual(await r.get(HTML), ["hit", "v1"]);
    }
  });

  test("readers that prefer Markdown do not wait for a fetch under way", async () => {
    const r = rig({ markdown: true });
    let arrive;
    r.script(() => new Promise(resolve => { arrive = () => resolve(page("v1")); }));
    const slow = r.get(HTML);
    assert.deepEqual(await r.get(MARKDOWN), ["bypass", "v1"]);
    arrive();
    assert.deepEqual([await slow, r.calls.length], [["miss", "v1"], 2]);
  });

  test("Markdown from transform() is served and never stored, and the stored HTML stays", async () => {
    for (const options of [{}, { markdown: true }]) {
      for (const makeStore of [() => undefined, createMemoryCacheStore, createRemoteStore, createMinimalStore]) {
        let type = MARKDOWN_TYPE;
        const r = rig({ ...options, store: makeStore(), transform: async response => ({ response: respondAs(type, await response.text()), rewritten: true }) });
        for (let i = 0; i < 2; i++) {
          const { cacheStatus, response } = await r.send(HTML);
          assert.deepEqual([cacheStatus, response.headers.get("content-type"), await response.text()], ["miss", MARKDOWN_TYPE, "v1"]);
        }
        assert.equal(r.cache.stats().stored, 0);

        type = "text/html; charset=utf-8";
        assert.deepEqual([await r.get(HTML), await r.get(HTML)], [["miss", "v1"], ["hit", "v1"]]);
        type = MARKDOWN_TYPE;
        assert.deepEqual(await r.get({ ...HTML, ...NO_CACHE }), ["miss", "v1"]);
        const { cacheStatus, response } = await r.send(HTML);
        assert.deepEqual([cacheStatus, response.headers.get("content-type")], ["hit", "text/html; charset=utf-8"]);
        assert.deepEqual([r.cache.stats().stored, r.cache.stats().invalidated], [1, 0]);

        // The origin's own word still counts: a page that is private now is withdrawn.
        r.script(page("v2", { "cache-control": "private" }), page("v3"));
        assert.deepEqual(await r.get({ ...HTML, ...NO_CACHE }), ["miss", "v2"]);
        assert.deepEqual(await r.get(HTML), ["miss", "v3"]);
        assert.deepEqual(r.failures, []);
      }
    }
  });

  /** Every spelling core reads as HTML in UTF-8, though a stricter reading of the header would not. */
  const HTML_TYPES = ["text/html; charset=utf-8;", "text/html;charset=UTF-8; profile=x", "text/html; charset=unicode-1-1-utf-8"];

  test("every Content-Type core accepts as UTF-8 HTML is stored and replayed, and no other", async () => {
    for (const value of [...HTML_TYPES, "text/html", 'text/html; charset="utf-8"', "text/html; charset=us-ascii"]) assert.equal(policy.isCompactHtmlType(value), true, value);
    for (const value of [null, "", MARKDOWN_TYPE, "text/html; charset=iso-8859-1", "text/html; charset=utf-8x", "text/htmlx"]) assert.equal(policy.isCompactHtmlType(value), false, String(value));

    for (const makeStore of [() => undefined, createMemoryCacheStore, createRemoteStore, createMinimalStore]) {
      for (const options of [{}, { markdown: true }]) {
        for (const type of HTML_TYPES) {
          const store = makeStore();
          const make = () => {
            const r = rig({ ...options, store });
            r.respond = () => page("v1", { "content-type": type });
            return r;
          };
          const r = make();
          for (const status of ["miss", "hit"]) {
            const { cacheStatus, response } = await r.send(HTML);
            assert.deepEqual([cacheStatus, response.headers.get("content-type"), await response.text()], [status, type, "v1"], type);
          }
          const { stored, hits, storeErrors } = r.cache.stats();
          assert.deepEqual([stored, hits, storeErrors, r.failures], [1, 1, 0, []], type);
          if (store) {
            const other = make(); // another instance, such as one after an upgrade
            assert.deepEqual([await other.get(HTML), other.cache.stats().storeErrors, other.failures], [["hit", "v1"], 0, []], type);
          }
        }
        for (const type of [MARKDOWN_TYPE, "text/html; charset=iso-8859-1"]) {
          const r = rig({ ...options, store: makeStore(), transform: async response => ({ response: respondAs(type, await response.text()), rewritten: true }) });
          assert.deepEqual([await r.get(HTML), await r.get(HTML)], [["miss", "v1"], ["miss", "v1"]], type);
          assert.deepEqual([r.cache.stats().stored, r.failures], [0, []], type);
        }
      }
    }
  });

  test("Markdown of a newer version drops the stored HTML of the older one, and of the same version keeps it", async () => {
    for (const options of [{}, { markdown: true }]) {
      for (const makeStore of [() => undefined, createMemoryCacheStore, createRemoteStore, createMinimalStore]) {
        let type = "text/html; charset=utf-8";
        const r = rig({ ...options, store: makeStore(), transform: async response => ({ response: respondAs(type, await response.text()), rewritten: true }) });
        const refresh = async version => {
          type = MARKDOWN_TYPE;
          r.script(page(version, { etag: `"${version.slice(1)}"` }));
          const { cacheStatus, response } = await r.send({ ...HTML, ...NO_CACHE });
          assert.deepEqual([cacheStatus, response.headers.get("content-type"), await response.text()], ["miss", MARKDOWN_TYPE, version]);
          type = "text/html; charset=utf-8";
        };
        r.script(page("v1", { etag: '"1"' }));
        assert.deepEqual(await r.get(HTML), ["miss", "v1"]);

        await refresh("v1");
        assert.deepEqual([await r.get(HTML), r.cache.stats().invalidated], [["hit", "v1"], 0], "the same ETag");

        await refresh("v2");
        if (makeStore !== createMinimalStore) assert.equal(r.cache.stats().invalidated, 1); // that store counts nothing
        r.script(page("v2", { etag: '"2"' }));
        assert.deepEqual([await r.get(HTML), await r.get(HTML)], [["miss", "v2"], ["hit", "v2"]], "never v1 again");
        assert.deepEqual([r.calls.length, r.failures], [4, []]);
      }
    }
  });

  test("a shared entry that is not HTML is refused; one without a type is not", async () => {
    const memory = createMemoryCacheStore();
    await rig({ store: memory }).get(HTML);
    const { entries: [good] } = await memory.getUrl(URL_X, { nowMs: T0 });
    const typed = value => ({ ...good, replayHeaders: value === null ? [] : [["content-type", value]] });
    const config = policy.normalizeCacheOptions({});
    for (const value of [null, "text/html", "text/html; charset=utf-8", ...HTML_TYPES]) assert.ok(policy.validateStoredEntry(typed(value), config, URL_X), String(value));
    for (const value of [MARKDOWN_TYPE, "text/markdown", "TEXT/MARKDOWN", "text/plain", "", "text/html; charset=latin1", "text/html; charset=iso-8859-1", "text/html, text/markdown"]) {
      assert.equal(policy.validateStoredEntry(typed(value), config, URL_X), null, value);
      for (const options of [{}, { frontCache: true }, { markdown: true }, { frontCache: true, markdown: true }]) {
        const store = createRemoteStore();
        const { getUrl } = store;
        const token = (await getUrl(URL_X, { scope: SCOPE })).token;
        store.getUrl = async () => ({ entries: [typed(value)], token });
        const r = rig({ store, ...options });
        r.script(page("v2"));
        const { cacheStatus, response } = await r.send(HTML);
        assert.deepEqual([cacheStatus, response.headers.get("content-type"), await response.text()], ["miss", "text/html", "v2"], value);
        assert.deepEqual(r.failures, [{ op: "getUrl", reason: "invalid_entry" }], value);
      }
    }
  });

  test("a page stored without the option is replayed with it to vary on Accept too", async () => {
    for (const store of [createMemoryCacheStore(), createRemoteStore(), createMinimalStore()]) {
      const off = rig({ store });
      const vary = { vary: "Accept-Encoding" };
      off.script(page("v1", vary));
      assert.deepEqual(varyOf((await off.send(HTML)).response), ["accept-encoding"], "a miss passes on what transform() made");
      // As 0.1.0 stored it: nothing in the entry says Accept matters.
      const { entries: [stored] } = await store.getUrl(URL_X, { scope: SCOPE, nowMs: T0 });
      assert.equal(stored.compactVary, "Accept-Encoding, User-Agent");
      const spy = spyOn(store);
      const on = rig({ store: spy.store, markdown: true });
      for (const headers of WANTS_MARKDOWN) {
        on.script(page("v1", vary));
        spy.calls = 0;
        assert.deepEqual([await on.get(headers), spy.calls, on.cache.stats().hits], [["bypass", "v1"], 0, 0], headers.accept);
      }
      for (const [headers, status] of [[HTML, "hit"], [NO_CACHE, "revalidated"]]) {
        on.script(notModified("v1", vary));
        const { cacheStatus, response } = await (status === "hit" ? rig({ store, markdown: true }) : on).send(headers);
        assert.equal(cacheStatus, status);
        assert.deepEqual(varyOf(response), ["accept-encoding", "user-agent", "accept"]);
      }
      const { cacheStatus, response } = await rig({ store }).send(HTML);
      assert.deepEqual([cacheStatus, varyOf(response)], ["hit", ["accept-encoding", "user-agent"]]);
    }
  });
});

// --- One format per cache ------------------------------------------------------------

const TYPES = { html: "text/html; charset=utf-8", markdown: "text/markdown; charset=utf-8" };
const FORMATS = Object.keys(TYPES);
const otherThan = format => FORMATS.find(name => name !== format);
const action = (format, endpoint = "/api/check") => ({ endpoint, format });

/** A transform that answers with this type (null: none), body and actions, whatever the origin sent. */
const answerWith = ({ type = TYPES.html, actions, headers = {}, rewritten = true, body } = {}) => async response => ({
  response: new Response(body ?? await response.text(), { headers: { ...(type !== null && { "content-type": type }), vary: response.headers.get("vary") ?? "", ...headers } }),
  rewritten, ...(actions !== undefined && { deliveredActions: actions }),
});

/** Undeclared for real: a Response with a text body gets a type of its own otherwise. */
const undeclared = transform => async response => {
  const result = await transform(response);
  result.response.headers.delete("content-type");
  return result;
};

describe("a cache of one representation", () => {
  test("no request bypasses it for the format it prefers, and Accept only splits variants", async () => {
    for (const representation of FORMATS) {
      const r = rig({ representation, transform: answerWith({ type: TYPES[representation] }) });
      r.respond = () => page("v1", { vary: "Accept" });
      for (const accept of ["text/markdown", "text/html", "text/markdown, */*;q=0.1"]) {
        assert.deepEqual([await r.get({ accept }), await r.get({ accept })], [["miss", "v1"], ["hit", "v1"]], accept);
      }
      const { stored, bypassed, urls, entries } = r.cache.stats();
      assert.deepEqual({ stored, bypassed, urls, entries }, { stored: 3, bypassed: 0, urls: 1, entries: 3 });
    }
  });

  test("a page is stored only with the format declared; the default also takes HTML that declares nothing", async () => {
    const latin1 = ["text/html; charset=iso-8859-1", "text/markdown; charset=iso-8859-1"];
    const other = ["text/plain", "application/json", "text/x-markdown", "text/markdown; charset=utf-8; charset=utf-8", "text/html, text/markdown"];
    const markdown = [TYPES.markdown, "text/markdown", 'TEXT/Markdown;charset="UTF-8"', "text/markdown; variant=CommonMark"];
    const html = [TYPES.html, "text/html", "text/html;charset=us-ascii"];
    for (const [options, stored] of [[{}, [...html, null]], [{ representation: "html" }, html], [{ representation: "markdown" }, markdown]]) {
      for (const makeStore of [() => undefined, createRemoteStore]) {
        for (const type of [null, ...html, ...markdown, ...latin1, ...other]) {
          const transform = type === null ? undeclared(answerWith()) : answerWith({ type });
          const r = rig({ ...options, store: makeStore(), transform });
          const label = `${JSON.stringify(options)} ${type}`;
          assert.deepEqual([await r.get(), await r.get()], [["miss", "v1"], [stored.includes(type) ? "hit" : "miss", "v1"]], label);
          assert.deepEqual([r.cache.stats().stored, r.failures], [stored.includes(type) ? 1 : 0, []], label);
        }
      }
    }
  });

  test("another format leaves the stored page of the same version, and outdates one of an older version", async () => {
    for (const representation of FORMATS) {
      let type = TYPES[representation];
      const r = rig({ representation, transform: async response => answerWith({ type })(response) });
      await r.get();
      type = TYPES[otherThan(representation)];
      assert.deepEqual(await r.get(NO_CACHE), ["miss", "v1"]);
      assert.deepEqual([await r.get(), r.cache.stats().invalidated], [["hit", "v1"], 0]);
      r.script(page("v2"));
      assert.deepEqual(await r.get(NO_CACHE), ["miss", "v2"]);
      assert.deepEqual([r.cache.stats().entries, r.cache.stats().invalidated], [0, 1]);
    }
  });

  test("a fallback in the other format shares nothing with the readers who waited for it", async () => {
    const r = rig({ representation: "markdown", transform: answerWith({ type: TYPES.html }) });
    let arrive;
    r.script(() => new Promise(resolve => { arrive = () => resolve(page("v1")); }));
    const leader = r.send();
    const waiter = r.send();
    assert.equal(r.calls.length, 1);
    arrive();
    for (const { cacheStatus, coalesced } of [await leader, await waiter]) assert.deepEqual([cacheStatus, coalesced], ["miss", false]);
    assert.equal(r.calls.length, 2);
  });

  test("what an entry names counts for its size; one that names nothing is as large as before", async () => {
    const utf8 = policy.utf8Length;
    const sizeOf = async (options, transform = answerWith()) => {
      const store = createMemoryCacheStore();
      await rig({ store, transform, ...options }).get();
      return (await store.getUrl(URL_X, { nowMs: T0 })).entries[0].sizeBytes;
    };
    const plain = await sizeOf({});
    assert.equal(plain, utf8("v1") + 128 + utf8(`${URL_X}\0\x1f${URL_X}`) + utf8('User-Agent"v1"') + utf8(`content-type${TYPES.html}`));
    assert.equal(await sizeOf({ representation: "html" }), plain + 4);
    const actions = [action("html"), action("html", "/quote")];
    const extended = plain + utf8("html" + "/api/checkhtml" + "/quotehtml");
    assert.equal(await sizeOf({}, answerWith({ actions })), extended);

    const body = "x".repeat(256); // so that the limit is one the option allows
    const exact = extended - utf8("v1") + body.length;
    for (const [maxEntryBytes, status] of [[exact, "hit"], [exact - 1, "miss"]]) {
      const r = rig({ maxEntryBytes, transform: answerWith({ actions, body }) });
      await r.get();
      assert.equal((await r.get())[0], status, String(maxEntryBytes));
    }
  });
});

// --- Delivered actions ---------------------------------------------------------------

describe("delivered actions", () => {
  const RESULT_FIELDS = [
    "response", "rewritten", "cacheStatus", "decision", "htmlBytesBefore", "htmlBytesAfter", "deliveredActions", "coalesced", "preloaded",
  ];
  const isDeeplyFrozen = list => [list, ...list].every(Object.isFrozen);

  test("every answer has the same nine fields, and actions only when it is a page that has them", async () => {
    for (const makeStore of [() => undefined, createMemoryCacheStore, createRemoteStore, createMinimalStore]) {
      const actions = [action("html"), action("html", "/")];
      const r = rig({
        store: makeStore(),
        transform: async response => (response.status === 200
          ? answerWith({ actions })(response) : { response, rewritten: false, deliveredActions: actions }),
      });
      const send = async (label, headers, want, { answer, url } = {}) => {
        if (answer) r.script(answer);
        const result = await r.send(headers, url);
        assert.deepEqual(Object.keys(result), RESULT_FIELDS, label);
        assert.deepEqual([result.cacheStatus, result.coalesced, result.preloaded, result.deliveredActions], [want, false, false, result.rewritten ? actions : []], label);
        assert.ok(isDeeplyFrozen(result.deliveredActions), label);
        assert.ok([...result.response.headers.keys()].every(name => !/marque|action/.test(name)), "never as a header");
        return result;
      };
      await send("a miss", {}, "miss");
      await send("a hit", {}, "hit");
      await send("a renewed page", NO_CACHE, "revalidated", { answer: notModified("v1") });
      await send("a request the cache does not manage", { cookie: "a=b" }, "bypass");
      await send("no-store", { "cache-control": "no-store" }, "bypass");
      assert.equal((await send("the reader's own condition", { "if-none-match": '"v1"' }, "bypass", { answer: notModified("v1") })).rewritten, false);
      assert.equal((await send("an error page", {}, "miss", { answer: new Response("no", { status: 500 }), url: "https://a.example/broken" })).rewritten, false);
      const nobodyAsked = await send("a 304 nobody asked for", {}, "miss", { answer: notModified("v1"), url: "https://a.example/odd" });
      assert.equal(nobodyAsked.response.status, 502);
    }
  });

  test("a page without actions has none, and stays readable for releases that know none", async () => {
    for (const actions of [undefined, []]) {
      const store = createMemoryCacheStore();
      const r = rig({ store, transform: answerWith({ actions }) });
      for (const status of ["miss", "hit"]) {
        const { cacheStatus, deliveredActions } = await r.send();
        assert.deepEqual([cacheStatus, deliveredActions, Object.isFrozen(deliveredActions)], [status, [], true]);
      }
      const { entries: [entry] } = await store.getUrl(URL_X, { nowMs: T0 });
      assert.deepEqual([entry.formatVersion, "representation" in entry, "deliveredActions" in entry], [1, false, false]);
    }
  });

  test("the answer and what is stored are copies: neither the list nor its items can be changed later", async () => {
    const actions = [action("html")];
    const r = rig({ transform: answerWith({ actions }) });
    const { deliveredActions } = await r.send();
    actions[0].endpoint = "/changed";
    actions.push(action("html", "/more"));
    assert.deepEqual([deliveredActions, (await r.send()).deliveredActions], [[action("html")], [action("html")]]);
    assert.throws(() => { deliveredActions[0].endpoint = "/changed"; }, TypeError);
    assert.throws(() => { deliveredActions.push(action("html", "/more")); }, TypeError);
  });

  test("what transform() returns is read once, and a getter that throws costs the page its place, not the reader", async () => {
    const reads = {};
    const counted = result => new Proxy(result, { get: (target, name) => { reads[name] = (reads[name] ?? 0) + 1; return target[name]; } });
    const r = rig({ transform: async response => counted(await answerWith({ actions: [action("html")] })(response)) });
    await r.send();
    assert.equal(reads.deliveredActions, 1);
    assert.deepEqual((await r.send()).deliveredActions, [action("html")]);

    const hostile = async response => Object.defineProperty(await answerWith()(response), "deliveredActions", { get() { throw new Error("secret"); } });
    const s = rig({ transform: hostile });
    for (const headers of [{}, {}, { cookie: "a=b" }]) {
      const { cacheStatus, response, deliveredActions } = await s.send(headers);
      assert.deepEqual([cacheStatus, await response.text(), deliveredActions], [headers.cookie ? "bypass" : "miss", "v1", []]);
    }
    assert.equal(s.cache.stats().stored, 0);
  });

  test("actions that do not go with the page's own format are not reported, and such a page is not stored", async () => {
    for (const [type, actions, want] of [
      [TYPES.html, [action("html")], "stored"], [TYPES.html, [action("markdown")], "refused"],
      [TYPES.markdown, [action("markdown")], "served"], [TYPES.markdown, [action("html")], "refused"],
      ["text/plain", [action("html")], "refused"], ["text/plain", [], "served"], [TYPES.html, null, "refused"], [TYPES.html, {}, "refused"],
    ]) {
      const r = rig({ transform: answerWith({ type, actions }) });
      const results = [await r.send(), await r.send(), await r.send({ cookie: "a=b" })];
      assert.deepEqual(results.map(result => result.cacheStatus), ["miss", want === "stored" ? "hit" : "miss", "bypass"], `${type} ${JSON.stringify(actions)}`);
      for (const { deliveredActions } of results) assert.deepEqual(deliveredActions, want === "refused" ? [] : actions);
    }
    const nameless = undeclared(answerWith({ actions: [action("html")] }));
    assert.deepEqual((await rig({ transform: nameless }).send()).deliveredActions, [action("html")], "HTML, by the default");
    assert.deepEqual((await rig({ representation: "html", transform: nameless }).send()).deliveredActions, [], "unknown");
  });

  test("a page that misstates its actions drops the stored one, also of the same version, but no other variant", async () => {
    for (const makeStore of [() => undefined, createRemoteStore]) {
      let actions = [action("html")];
      const r = rig({ store: makeStore(), transform: async response => answerWith({ actions })(response) });
      r.respond = () => page("v1", { vary: "Accept-Language" });
      const [en, fr] = [{ "accept-language": "en" }, { "accept-language": "fr" }];
      await r.get(en);
      await r.get(fr);
      actions = [action("html"), action("html")];
      assert.equal((await r.send({ ...en, ...NO_CACHE })).deliveredActions.length, 0);
      actions = [action("html")];
      assert.deepEqual([await r.get(fr), await r.get(en), await r.get(en)], [["hit", "v1"], ["miss", "v1"], ["hit", "v1"]]);
    }
  });

  test("the waiting reader is told apart from one who finds the page stored", async () => {
    const r = rig({ transform: answerWith({ actions: [action("html")] }) });
    let arrive;
    r.script(() => new Promise(resolve => { arrive = () => resolve(page("v1")); }));
    const pending = [r.send(), r.send(), r.send()];
    arrive();
    const results = [...await Promise.all(pending), await r.send()];
    assert.deepEqual(results.map(({ cacheStatus, coalesced }) => [cacheStatus, coalesced]), [["miss", false], ["hit", true], ["hit", true], ["hit", false]]);
    for (const { deliveredActions, preloaded } of results) assert.deepEqual([deliveredActions, preloaded], [[action("html")], false]);
  });

  test("a store of an older release refuses such pages: they are served, and nothing older after them", async () => {
    // Such a copy knows version 1 alone, and says so.
    const memory = createMemoryCacheStore();
    const old = { ...memory, put: async (entry, context) => (entry.formatVersion === 1 ? memory.put(entry, context) : { stored: false, reason: "invalid_entry" }) };
    await rig({ store: old }).get();
    const r = rig({ store: old, transform: answerWith({ actions: [action("html")] }) });
    assert.deepEqual(await r.get(), ["hit", "v1"]);
    r.script(page("v2"));
    assert.deepEqual(await r.get(NO_CACHE), ["miss", "v2"]);
    r.script(page("v3"));
    assert.deepEqual(await r.get(), ["miss", "v3"], "not v1");
    assert.deepEqual([r.cache.stats().stored, r.failures], [0, []]);
  });
});

// --- Preload -------------------------------------------------------------------------

describe("exportPreload() and importPreload()", () => {
  const PAGE = "https://a.example/pricing";
  const DAY = 86_400_000;
  const WEEK = 7 * DAY;
  const PRECONNECT = '<https://cdn.example>; rel="preconnect"';
  const CANONICAL = `<${PAGE}>; rel="canonical"`;
  const REVALIDATE = "public, max-age=0, must-revalidate";
  // What a host with revalidated static pages sends: its 304 leaves out Link and Content-Type.
  const origin200 = (body = "full page", etag = '"abc"') => new Response(body, {
    headers: {
      "content-type": "text/html", etag, "cache-control": REVALIDATE, vary: "Accept-Encoding, Accept",
      link: PRECONNECT, "x-content-type-options": "nosniff",
    },
  });
  const origin304 = (more = {}) => new Response(null, {
    status: 304, headers: { etag: '"abc"', "cache-control": REVALIDATE, vary: "Accept-Encoding, Accept", "x-content-type-options": "nosniff", ...more },
  });
  /** What core makes of that page. */
  const compact = format => answerWith({
    type: TYPES[format], actions: [action(format)], body: `compact ${format}`,
    headers: {
      "x-content-type-options": "nosniff", vary: "Accept-Encoding, Accept, User-Agent",
      link: format === "markdown" ? `${PRECONNECT}, ${CANONICAL}` : PRECONNECT,
    },
  });
  const open = (format, options = {}) => rig({ maxStaleRevalidateMs: WEEK, transform: compact(format), ...options });
  const roundTrip = artifact => JSON.parse(JSON.stringify(artifact));

  /** A cache with one page, stored at T0, and what it exports. */
  async function exported(format = "html", options = {}) {
    const r = open(format, options);
    r.script(origin200());
    await r.send({}, PAGE);
    return roundTrip(await r.cache.exportPreload(PAGE));
  }

  for (const [label, format, options] of [
    ["a cache of HTML by default", "html", {}], ["a cache of html", "html", { representation: "html" }], ["a cache of markdown", "markdown", { representation: "markdown" }],
  ]) {
    test(`${label}: a new instance serves the exported page after one 304, with everything but what the 304 says anew`, async () => {
      const artifact = await exported(format, options);
      for (const makeStore of [() => undefined, createMemoryCacheStore]) {
        const cold = open(format, { ...options, store: makeStore() });
        cold.clock.advance(3 * DAY);
        assert.deepEqual(await cold.cache.importPreload(artifact), { imported: 1, skipped: 0, reason: null });
        assert.equal(cold.calls.length, 0, "importing asks nobody");
        for (const preloaded of [true, false, false]) {
          cold.script(origin304());
          const { response, ...result } = await cold.send({}, PAGE);
          assert.deepEqual(result, {
            rewritten: true, cacheStatus: "revalidated", decision: null, htmlBytesBefore: null, htmlBytesAfter: `compact ${format}`.length,
            deliveredActions: [action(format)], coalesced: false, preloaded,
          });
          assert.equal(await response.text(), `compact ${format}`);
          assert.deepEqual(Object.fromEntries(response.headers), {
            "cache-control": "private, no-store", "content-type": TYPES[format], vary: "Accept-Encoding, Accept, User-Agent",
            "x-content-type-options": "nosniff", link: format === "markdown" ? `${PRECONNECT}, ${CANONICAL}` : PRECONNECT,
          });
          cold.clock.advance(DAY);
        }
        assert.deepEqual(cold.calls, ['"abc"', '"abc"', '"abc"']);
        const { revalidated, stored, misses } = cold.cache.stats();
        assert.deepEqual({ revalidated, stored, misses }, { revalidated: 3, stored: 0, misses: 0 });
      }
    });
  }

  test("a 304 that says something else about a Markdown page's merged headers has it made again, once", async () => {
    const artifact = await exported("markdown", { representation: "markdown" });
    for (const more of [{ link: PRECONNECT }, { "x-robots-tag": "noindex" }]) {
      const cold = open("markdown", { representation: "markdown" });
      await cold.cache.importPreload(artifact);
      cold.script(origin304(more), origin200());
      const result = await cold.send({}, PAGE);
      assert.deepEqual([result.cacheStatus, result.preloaded, cold.calls], ["miss", false, ['"abc"', null]]);
      cold.script(origin304());
      const next = await cold.send({}, PAGE);
      assert.deepEqual([next.cacheStatus, next.preloaded], ["revalidated", false]);
    }
    // HTML has them in the page itself, so there the 304 decides as ever.
    const html = open("html");
    await html.cache.importPreload(await exported("html"));
    html.script(origin304({ link: "</a.css>; rel=preload; as=style" }));
    const { cacheStatus, preloaded, response } = await html.send({}, PAGE);
    assert.deepEqual([cacheStatus, preloaded, response.headers.get("link")], ["revalidated", true, "</a.css>; rel=preload; as=style"]);
  });

  test("an imported page is never served without a 304, however fresh it was, and then lives as any other", async () => {
    const source = open("html");
    source.script(page("v1", { "cache-control": "public, max-age=300" }));
    await source.send({}, PAGE);
    const artifact = roundTrip(await source.cache.exportPreload(PAGE));
    const cold = open("html");
    await cold.cache.importPreload(artifact);
    const answers = [];
    cold.script(notModified("v1"));
    for (let i = 0; i < 2; i++) {
      const { cacheStatus, preloaded } = await cold.send({}, PAGE);
      answers.push([cacheStatus, preloaded]);
    }
    assert.deepEqual([answers, cold.calls], [[["revalidated", true], ["hit", false]], ['"v1"']]);

    for (const [answer, status, body] of [
      [() => origin200("new", '"new"'), "miss", "compact html"], [() => new Response("gone", { status: 404 }), "miss", "gone"],
      [() => page("v2", { "cache-control": "private" }), "miss", "compact html"],
    ]) {
      const r = open("html", { transform: async response => (response.status === 200 ? compact("html")(response) : { response, rewritten: false }) });
      await r.cache.importPreload(artifact);
      r.script(answer);
      const result = await r.send({}, PAGE);
      assert.deepEqual([result.cacheStatus, await result.response.text(), result.preloaded, r.calls], [status, body, false, ['"v1"']]);
    }
    const down = open("html");
    await down.cache.importPreload(artifact);
    down.script(() => { throw new Error("origin down"); });
    await assert.rejects(down.send({}, PAGE), /origin down/);
  });

  test("the artifact is frozen JSON with exactly what a new instance needs", async () => {
    const r = open("markdown", { representation: "markdown", namespace: "md", version: "build-7", allowedVaryHeaders: ["accept", "accept-language"], absentOnlyVaryHeaders: ["rsc"] });
    r.respond = () => new Response("full", {
      headers: { "content-type": "text/html", etag: 'W/"abc"', "cache-control": "public, max-age=60", vary: "Accept-Language, RSC", age: "5", "cdn-cache-control": "max-age=30" },
    });
    for (const language of ["en", "fr"]) await r.send({ "accept-language": language }, PAGE);
    r.clock.advance(SECOND);
    const artifact = await r.cache.exportPreload(new URL(PAGE));
    assert.deepEqual(Object.keys(artifact), ["schema", "scope", "representation", "canonicalUrl", "entries"]);
    const entry = language => ({
      varySignature: "accept-language,rsc", splitting: ["accept-language"], absent: ["rsc"], variant: `accept-language=1:${language}`,
      etag: 'W/"abc"', initialAgeMs: 5 * SECOND, responseTimeMs: T0, staleUntilMs: T0 + WEEK,
      cdnHeaders: [["cdn-cache-control", "max-age=30"]],
      replayHeaders: [["content-type", TYPES.markdown], ["x-content-type-options", "nosniff"], ["link", `${PRECONNECT}, ${CANONICAL}`]],
      compactVary: "Accept-Encoding, Accept, User-Agent", htmlBytesBefore: null, deliveredActions: [action("markdown")],
      bodyBase64: btoa("compact markdown"),
    });
    assert.deepEqual(roundTrip(artifact), {
      schema: "marque.cache.preload.v1", scope: { namespace: "md", version: "build-7" }, representation: "markdown", canonicalUrl: PAGE,
      entries: [entry("en"), entry("fr")],
    });
    assert.deepEqual(roundTrip(artifact), artifact, "JSON holds all of it");
    const assertFrozen = value => {
      if (value === null || typeof value !== "object") return;
      assert.ok(Object.isFrozen(value));
      Object.values(value).forEach(assertFrozen);
    };
    assertFrozen(artifact);

    const cold = open("markdown", { representation: "markdown", namespace: "md", version: "build-7", absentOnlyVaryHeaders: ["rsc"] });
    assert.deepEqual(await cold.cache.importPreload(artifact), { imported: 2, skipped: 0, reason: null });
    assert.deepEqual(roundTrip(await cold.cache.exportPreload(PAGE)), roundTrip(artifact), "an imported page can be passed on, no younger than it was");
  });

  test("exportPreload() needs the exact URL of a page", async () => {
    const { cache } = open("html");
    for (const url of [
      `${PAGE}?a=1`, `${PAGE}?`, `${PAGE}#top`, `${PAGE}#`, "https://user@a.example/pricing", "https://user:pw@a.example/pricing", "ftp://a.example/x",
      "data:text/html,x", "blob:https://a.example/1", "/pricing", "pricing", "", null, undefined, 5, {}, [PAGE], new URL(`${PAGE}?a=1`),
    ]) {
      await assert.rejects(cache.exportPreload(url), {
        name: "TypeError", message: "marque: cache exportPreload needs an exact http(s) URL without query or fragment",
      }, String(url));
    }
    for (const url of [PAGE, new URL(PAGE), "http://a.example", "HTTPS://A.EXAMPLE:443/pricing"]) assert.equal(await cache.exportPreload(url), null);
  });

  test("only what can be revalidated elsewhere is exported", async () => {
    const fill = async (answer, options = {}, transform = compact("html")) => {
      const r = open("html", { transform, ...options });
      r.script(answer);
      await r.send({}, PAGE);
      assert.equal(r.cache.stats().stored, 1);
      return r;
    };
    assert.equal(await (await fill(page("v1", { etag: null }))).cache.exportPreload(PAGE), null, "without an ETag");
    assert.equal(await (await fill(origin200(), {}, undeclared(compact("html")))).cache.exportPreload(PAGE), null, "without a type");
    const store = createMemoryCacheStore();
    const any = await fill(origin200(), { store });
    const limited = open("html", { store, allowedOrigins: ["https://b.example"] });
    assert.equal(await any.cache.exportPreload("https://b.example/pricing"), null, "a page of another origin");
    assert.equal(await limited.cache.exportPreload(PAGE), null, "an origin that is not allowed here");
    assert.equal((await any.cache.exportPreload(PAGE)).entries.length, 1);

    let now = T0;
    const clocked = await fill(origin200(), { now: () => now });
    for (const value of [NaN, Infinity, undefined]) {
      now = value;
      assert.equal(await clocked.cache.exportPreload(PAGE), null, "without a clock");
    }
    now = T0;
    assert.equal((await clocked.cache.exportPreload(PAGE)).entries.length, 1);

    // It is imported as expired, so its time to be revalidated starts with the origin's answer, not when it expired.
    const aging = await fill(page("v1"), { maxStaleRevalidateMs: 10 * SECOND });
    aging.clock.advance(10 * SECOND);
    assert.equal((await aging.cache.exportPreload(PAGE)).entries[0].staleUntilMs, T0 + 10 * SECOND);
    aging.clock.advance(1);
    assert.equal(await aging.cache.exportPreload(PAGE), null);
    assert.equal((await aging.send({}, PAGE)).cacheStatus, "hit", "though it is still good here");
    aging.clock.advance(120 * SECOND);
    assert.equal(await aging.cache.exportPreload(PAGE), null, "expired");
    assert.deepEqual([aging.cache.stats().entries, aging.cache.stats().evicted], [0, 1]);
  });

  test("an export fits the limits an equal cache imports with, and keeps what was used last", async () => {
    const languages = ["a", "b", "c", "d"];
    const vary = { vary: "Accept-Language" };
    const body = "x".repeat(400);
    const fill = async options => {
      const r = open("html", { transform: answerWith({ body }), ...options });
      r.respond = () => page("v1", vary);
      for (const language of languages) await r.send({ "accept-language": language }, PAGE);
      await r.send({ "accept-language": "a" }, PAGE); // used last
      return r;
    };
    const variantsOf = artifact => artifact.entries.map(({ variant }) => variant.at(-1)).join("");
    const all = await fill({});
    assert.equal(variantsOf(await all.cache.exportPreload(PAGE)), "bcda");

    const size = all.cache.stats().bytes / 4; // each is 4 bytes larger once it names its format, as an imported page does
    for (const [maxBytes, want] of [[size * 3, "da"], [size * 3 + 11, "da"], [size * 3 + 12, "cda"]]) {
      const artifact = roundTrip(await (await fill({ maxBytes })).cache.exportPreload(PAGE));
      assert.equal(variantsOf(artifact), want);
      assert.deepEqual(await open("html", { maxBytes }).cache.importPreload(artifact), { imported: want.length, skipped: 0, reason: null });
    }
    const edge = open("html", { transform: answerWith({ body }), maxEntryBytes: size });
    edge.script(page("v1", { vary: "Accept-Language" }));
    await edge.send({ "accept-language": "a" }, PAGE);
    assert.equal(edge.cache.stats().stored, 1);
    assert.equal(await edge.cache.exportPreload(PAGE), null, "it would be too large to import");
  });

  /** Artifacts that are refused as a whole, by their reason. Each changes one good artifact for `representation: "html"`. */
  const REFUSED = {
    invalid_artifact: {
      "null": () => null, "text": a => JSON.stringify(a), "a list": a => [a], "a class instance": a => Object.assign(new Map(), a), "a promise": a => Promise.resolve(a),
      "nothing in it": () => ({}), "a missing field": ({ representation, ...a }) => a, "another field": a => ({ ...a, note: "" }),
      "a symbol": a => ({ ...a, [Symbol("x")]: 1 }), "an inherited field": ({ schema, ...a }) => Object.setPrototypeOf(a, { schema }),
      "a hidden field": a => Object.defineProperty({ ...a }, "schema", { value: a.schema, enumerable: false }),
      "another schema": a => ({ ...a, schema: "marque.cache.preload.v2" }), "no schema": a => ({ ...a, schema: undefined }),
      "a scope that is text": a => ({ ...a, scope: "default:1" }), "a scope with more in it": a => ({ ...a, scope: { ...a.scope, region: "x" } }),
      "half a scope": a => ({ ...a, scope: { namespace: "default" } }), "an undefined scope part": a => ({ ...a, scope: { namespace: undefined, version: undefined } }),
      "a scope that cannot be": a => ({ ...a, scope: { namespace: "a b", version: "1" } }),
      "an unknown representation": a => ({ ...a, representation: "text" }), "a list as representation": a => ({ ...a, representation: ["html"] }),
      "a URL with a query": a => ({ ...a, canonicalUrl: `${PAGE}?a=1` }), "a URL with a fragment": a => ({ ...a, canonicalUrl: `${PAGE}#a` }),
      "a URL written otherwise": a => ({ ...a, canonicalUrl: "https://A.example/pricing" }), "a path": a => ({ ...a, canonicalUrl: "/pricing" }),
      "another scheme": a => ({ ...a, canonicalUrl: "ftp://a.example/pricing" }), "a URL object": a => ({ ...a, canonicalUrl: new URL(PAGE) }),
      "no entries": a => ({ ...a, entries: [] }), "entries that are no list": a => ({ ...a, entries: { 0: a.entries[0], length: 1 } }),
      "a sparse list": a => ({ ...a, entries: Object.assign(Array(2), { 0: a.entries[0] }) }), "a list with a name": a => ({ ...a, entries: Object.assign([...a.entries], { extra: 1 }) }),
      "an entry that is null": a => ({ ...a, entries: [null] }), "an entry with more in it": a => withEntry(a, { order: 5 }),
      "an entry without its body": a => ({ ...a, entries: a.entries.map(({ bodyBase64, ...e }) => e) }),
      "the same variant twice": a => ({ ...a, entries: [a.entries[0], a.entries[0]] }),
      "two Vary signatures": a => ({ ...a, entries: [a.entries[0], { ...a.entries[0], varySignature: "accept", splitting: ["accept"], variant: "accept=1:b" }] }),
      "a time ahead of the clock": a => withEntry(a, { responseTimeMs: T0 + 60_001 }), "a time that is text": a => withEntry(a, { responseTimeMs: String(T0) }),
      "a time before 1970": a => withEntry(a, { responseTimeMs: -1 }), "a time that is null": a => withEntry(a, { responseTimeMs: null }),
    },
    scope_mismatch: {
      "another namespace": a => ({ ...a, scope: { ...a.scope, namespace: "other" } }), "another version": a => ({ ...a, scope: { ...a.scope, version: "2" } }),
    },
    representation_mismatch: { "the other format": a => ({ ...a, representation: "markdown" }) },
    origin_not_allowed: { "another origin": a => ({ ...a, canonicalUrl: "https://b.example/pricing" }) },
    too_many_variants: {
      "more than maxVariantsPerUrl": a => ({ ...a, entries: Array.from({ length: 5 }, (_, i) => ({ ...a.entries[0], variant: `accept=1:${i}` })) }),
    },
    invalid_entry: {
      "no ETag": a => withEntry(a, { etag: null }), "a list of ETags": a => withEntry(a, { etag: '"a", "b"' }), "an ETag with spaces": a => withEntry(a, { etag: ' "abc"' }),
      "a negative age": a => withEntry(a, { initialAgeMs: -1 }), "an age that is null": a => withEntry(a, { initialAgeMs: null }),
      "a lifetime that ends before it starts": a => withEntry(a, { staleUntilMs: T0 - 1 }), "a lifetime that is null": a => withEntry(a, { staleUntilMs: null }),
      "a body that is no base64": a => withEntry(a, { bodyBase64: "%%%%" }), "a body of bytes": a => withEntry(a, { bodyBase64: [1, 2] }), "a body with a line break": a => withEntry(a, { bodyBase64: "YWJj\nYWJj" }),
      "actions in the other format": a => withEntry(a, { deliveredActions: [action("markdown")] }), "actions that are null": a => withEntry(a, { deliveredActions: null }),
      "an action with a query": a => withEntry(a, { deliveredActions: [action("html", "/api?q=1")] }),
      "the other type": a => withHeader(a, "content-type", TYPES.markdown), "no type": a => withHeader(a, "content-type", null),
      "a type twice": a => withEntry(a, { replayHeaders: [...a.entries[0].replayHeaders, ["content-type", TYPES.html]] }),
      "another charset": a => withHeader(a, "content-type", "text/html; charset=iso-8859-1"),
      "a cookie": a => withEntry(a, { replayHeaders: [...a.entries[0].replayHeaders, ["set-cookie", "a=b"]] }),
      "a header not allowed here": a => withEntry(a, { replayHeaders: [...a.entries[0].replayHeaders, ["x-other", "1"]] }),
      "a header with a line break": a => withHeader(a, "link", "a\r\nset-cookie: b=c"), "a header that is no pair": a => withEntry(a, { replayHeaders: [["content-type"]] }),
      "a header of three parts": a => withEntry(a, { replayHeaders: [["content-type", TYPES.html, "x"]] }),
      "a nonce": a => withHeader(a, "link", "</a.js>; rel=preload; nonce=x"),
      "a CDN header that forbids storage": a => withEntry(a, { cdnHeaders: [["cdn-cache-control", "no-store"]] }),
      "a CDN header twice": a => withEntry(a, { cdnHeaders: [["cdn-cache-control", "max-age=1"], ["cdn-cache-control", "max-age=2"]] }),
      "a header that is no CDN header": a => withEntry(a, { cdnHeaders: [["cache-control", "public"]] }),
      "a Vary without User-Agent": a => withEntry(a, { compactVary: "Accept" }), "a Vary that is no text": a => withEntry(a, { compactVary: null }),
      "an unsafe Vary": a => withEntry(a, { varySignature: "cookie", splitting: ["cookie"], variant: "cookie=0" }),
      "a signature that is no text": a => withEntry(a, { varySignature: 5 }), "a variant that is no text": a => withEntry(a, { variant: 5 }),
      "a variant without its header": a => withEntry(a, { variant: "" }), "a variant of another header": a => withEntry(a, { variant: "accept-language=0" }),
      "a variant with a second part": a => withEntry(a, { variant: "accept=0\x1eaccept-language=0" }), "a variant with a control character": a => withEntry(a, { variant: "accept=1:a\x07" }),
      "a variant value longer than any request may have": a => withEntry(a, { variant: `accept=1:${"a".repeat(257)}` }),
      "headers that must be absent, unknown here": a => withEntry(a, { varySignature: "accept,rsc", absent: ["rsc"] }),
      "a count that is no count": a => withEntry(a, { htmlBytesBefore: -1 }), "a count that is text": a => withEntry(a, { htmlBytesBefore: "5" }),
    },
    too_large: {
      "a body over the limit": a => withEntry(a, { bodyBase64: btoa("x".repeat(1100)) }),
      "text far over the limit": a => withEntry(a, { bodyBase64: "!".repeat(100_000) }), // not even decoded
      "a body that only fits without its headers": a => withEntry(a, { bodyBase64: btoa("x".repeat(1020)) }),
      "too much together": a => ({ ...a, entries: ["a", "b"].map(value => ({ ...a.entries[0], variant: `accept=1:${value}`, bodyBase64: btoa("x".repeat(350)) })) }),
    },
  };
  const withEntry = (artifact, change) => ({ ...artifact, entries: [{ ...artifact.entries[0], ...change }] });
  const withHeader = (artifact, name, value) => withEntry(artifact, {
    replayHeaders: [...artifact.entries[0].replayHeaders.filter(([other]) => other !== name), ...(value === null ? [] : [[name, value]])],
  });
  const STRICT = { representation: "html", allowedOrigins: ["https://a.example"], maxBytes: 1024 };

  test("an artifact with anything wrong in it changes nothing, and says why", async () => {
    const good = await exported("html", STRICT);
    for (const [reason, cases] of Object.entries(REFUSED)) {
      for (const [label, change] of Object.entries(cases)) {
        const r = open("html", STRICT);
        await r.send({}, "https://a.example/other");
        const before = r.cache.stats();
        const answer = await r.cache.importPreload(change(structuredClone(good)));
        assert.deepEqual(answer, { imported: 0, skipped: 0, reason }, label);
        assert.ok(Object.isFrozen(answer));
        assert.deepEqual([r.cache.stats(), r.failures], [before, []], label);
        assert.deepEqual(await r.cache.importPreload(good), { imported: 1, skipped: 0, reason: null }, `after ${label}`);
      }
    }
  });

  test("one bad variant refuses the good ones with it", async () => {
    const good = await exported("html", STRICT);
    const other = { ...good.entries[0], variant: "accept=1:b" };
    for (const [change, reason] of [[{}, null], [{ etag: "abc" }, "invalid_entry"], [{ responseTimeMs: T0 + DAY }, "invalid_artifact"]]) {
      const r = open("html", STRICT);
      const { imported, reason: got } = await r.cache.importPreload({ ...good, entries: [good.entries[0], { ...other, ...change }] });
      assert.deepEqual([imported, got, r.cache.stats().entries], reason === null ? [2, null, 2] : [0, reason, 0]);
    }
  });

  test("reading an artifact runs none of its code", async () => {
    const good = await exported("html", STRICT);
    const { cache } = open("html", STRICT);
    let ran = 0;
    const trap = (object, name) => Object.defineProperty({ ...object }, name, { enumerable: true, get() { ran++; return object[name]; } });
    const trapItem = list => Object.defineProperty([...list], 0, { enumerable: true, get() { ran++; return list[0]; } });
    const entry = good.entries[0];
    const text = { toString() { ran++; return PAGE; }, valueOf() { ran++; return 1; }, toJSON() { ran++; return PAGE; }, [Symbol.toPrimitive]() { ran++; return PAGE; } };
    const cases = [
      ...Object.keys(good).map(name => trap(good, name)),
      ...Object.keys(good.scope).map(name => ({ ...good, scope: trap(good.scope, name) })),
      { ...good, entries: trapItem(good.entries) },
      ...Object.keys(entry).map(name => ({ ...good, entries: [trap(entry, name)] })),
      ...["splitting", "replayHeaders", "deliveredActions"].map(name => ({ ...good, entries: [{ ...entry, [name]: trapItem(entry[name]) }] })),
      { ...good, entries: [{ ...entry, deliveredActions: [trap(entry.deliveredActions[0], "endpoint")] }] },
      { ...good, entries: [{ ...entry, replayHeaders: [trapItem(entry.replayHeaders[0])] }] },
      ...Object.keys(good).map(name => ({ ...good, [name]: text })),
      ...Object.keys(entry).map(name => ({ ...good, entries: [{ ...entry, [name]: text }] })),
    ];
    for (const artifact of cases) {
      const { imported, reason } = await cache.importPreload(artifact);
      assert.equal(imported, 0);
      assert.match(reason, /^invalid_(?:artifact|entry)$/);
    }
    assert.equal(ran, 0);
    const fail = () => { throw new Error("secret"); };
    const hostile = new Proxy(good, { ownKeys: fail, getPrototypeOf: fail, getOwnPropertyDescriptor: fail, get: fail });
    for (const artifact of [hostile, { ...good, entries: hostile }, { ...good, entries: [hostile] }]) {
      assert.equal((await cache.importPreload(artifact)).reason, "invalid_artifact");
    }
  });

  test("limits of time: a small lead of the other clock is accepted, and nothing can be revalidated for longer than here", async () => {
    const good = await exported("html");
    const importAt = async (nowMs, options = {}, artifact = good) => {
      const r = open("html", { now: () => nowMs, ...options });
      return { r, answer: await r.cache.importPreload(artifact) };
    };
    const [ok, expired] = [{ imported: 1, skipped: 0, reason: null }, { imported: 0, skipped: 1, reason: "expired" }];
    assert.deepEqual((await importAt(T0 - 60_000)).answer, ok);
    assert.deepEqual((await importAt(T0 - 60_001)).answer, { imported: 0, skipped: 0, reason: "invalid_artifact" });
    assert.deepEqual((await importAt(T0 + WEEK)).answer, ok);
    assert.deepEqual((await importAt(T0 + WEEK + 1)).answer, expired);
    assert.deepEqual((await importAt(T0 + 5 * SECOND, { maxStaleRevalidateMs: 5 * SECOND })).answer, ok);
    assert.deepEqual((await importAt(T0 + 5 * SECOND + 1, { maxStaleRevalidateMs: 5 * SECOND })).answer, expired);
    const longer = withEntry(good, { staleUntilMs: Number.MAX_SAFE_INTEGER });
    assert.deepEqual((await importAt(T0 + WEEK + 1, {}, longer)).answer, expired);
    for (const nowMs of [NaN, Infinity]) assert.deepEqual((await importAt(nowMs)).answer, { imported: 0, skipped: 0, reason: "invalid_artifact" });

    const { r, answer } = await importAt(T0 + 2, { transform: compact("html") }, {
      ...good, entries: [good.entries[0], { ...good.entries[0], variant: "accept=1:b", staleUntilMs: T0 + 1 }],
    });
    assert.deepEqual([answer, r.cache.stats().entries], [{ imported: 1, skipped: 1, reason: null }, 1]);
  });

  test("an import never replaces a page, nor brings back one that an answer or a purge has outdated", async () => {
    const good = await exported("html");
    const accept = value => ({ accept: value });
    const variant = (value, more = {}) => ({ ...good.entries[0], variant: `accept=1:${value}`, ...more });
    const both = { ...good, entries: [variant("a"), variant("b")] };
    const nothing = (skipped, reason) => ({ imported: 0, skipped, reason });

    const twice = open("html");
    await twice.cache.importPreload(both);
    assert.deepEqual(await twice.cache.importPreload(both), nothing(2, "outdated"), "already there");

    const stored = open("html");
    stored.respond = () => origin200("full", '"other"');
    await stored.send(accept("a"), PAGE);
    assert.deepEqual(await stored.cache.importPreload(both), { imported: 1, skipped: 1, reason: null }, "only the variant that is missing");
    stored.script(origin304({ etag: '"other"' }), origin304());
    assert.deepEqual([(await stored.send(accept("a"), PAGE)).preloaded, (await stored.send(accept("b"), PAGE)).preloaded], [false, true]);

    for (const [label, purge] of [
      ["invalidate()", cache => cache.invalidate(PAGE)], ["invalidatePath()", cache => cache.invalidatePath("/pricing")],
    ]) {
      const r = open("html");
      await purge(r.cache);
      assert.deepEqual(await r.cache.importPreload(both), nothing(2, "invalidated"), label);
      const elsewhere = { ...both, canonicalUrl: "https://a.example/docs" };
      assert.equal((await r.cache.importPreload(elsewhere)).imported, 2, "another page");
      r.cache.clear();
      for (const artifact of [both, elsewhere]) assert.deepEqual(await r.cache.importPreload(artifact), nothing(2, "invalidated"), `${label}, then clear()`);
      assert.equal(r.cache.stats().entries, 0);
      assert.equal((await open("html").cache.importPreload(both)).imported, 2, "a new instance takes it");
    }

    const gone = open("html", { transform: async response => (response.status === 200 ? compact("html")(response) : { response, rewritten: false }) });
    gone.script(new Response("gone", { status: 404 }));
    await gone.send(accept("a"), PAGE);
    assert.deepEqual(await gone.cache.importPreload(both), nothing(2, "invalidated"), "the origin has withdrawn the page");

    const uncached = open("html");
    uncached.script(origin200());
    await uncached.send({ ...accept("a"), "cache-control": "no-store" }, PAGE);
    assert.deepEqual(await uncached.cache.importPreload(both), { imported: 1, skipped: 1, reason: null }, "a newer answer, that nobody stored");

    const varies = open("html");
    varies.script(page("v1", { vary: "Accept-Language" }));
    await varies.send({}, PAGE);
    assert.deepEqual(await varies.cache.importPreload(both), nothing(2, "outdated"), "the page varies by something else now");
    varies.clock.advance(WEEK + 61 * SECOND);
    const later = { ...both, entries: both.entries.map(e => ({ ...e, responseTimeMs: T0 + WEEK, staleUntilMs: T0 + 2 * WEEK })) };
    assert.deepEqual(await varies.cache.importPreload(later), nothing(2, "outdated"), "also once that page has expired");
    assert.equal(varies.cache.stats().entries, 0);
  });

  test("after clear() nothing is imported any more, whatever was stored before", async () => {
    const good = await exported("html");
    const invalidated = { imported: 0, skipped: 1, reason: "invalidated" };
    for (const makeStore of [() => undefined, createMemoryCacheStore]) {
      for (const [label, prepare] of [
        ["an empty cache", () => {}], ["a page fetched here", r => r.send({}, PAGE)], ["an imported page", r => r.cache.importPreload(good)],
        ["another page", r => r.send({}, "https://a.example/other")],
        ["a page outdated by one nobody stored", async r => { await r.send({}, PAGE); await r.send({ "cache-control": "no-store" }, PAGE); }],
      ]) {
        const r = open("html", { store: makeStore() });
        await prepare(r);
        r.cache.clear();
        assert.deepEqual(await r.cache.importPreload(good), invalidated, label);
        assert.equal(r.cache.stats().entries, 0, label);
        assert.equal((await r.send({}, PAGE)).cacheStatus, "miss", "it goes on without");
      }
    }
    // clear() is about one scope.
    const store = createMemoryCacheStore();
    open("html", { store, version: "2" }).cache.clear();
    assert.equal((await open("html", { store }).cache.importPreload(good)).imported, 1);
  });

  test("a scope the store has forgotten may have been purged, so nothing is imported into it either", async () => {
    const good = await exported("html");
    const store = createMemoryCacheStore();
    const r = open("html", { store });
    r.cache.invalidate(PAGE);
    const others = Array.from({ length: 64 }, (_, i) => open("html", { store, version: `other-${i}` }));
    for (const { cache } of others) cache.invalidate(PAGE); // the store remembers 64 scopes
    assert.deepEqual(await r.cache.importPreload(good), { imported: 0, skipped: 1, reason: "invalidated" });
  });

  test("the store's own limits hold", async () => {
    const good = await exported("html");
    const list = count => ({ ...good, entries: Array.from({ length: count }, (_, i) => ({ ...good.entries[0], variant: `accept=1:${i}` })) });
    const few = open("html", { store: createMemoryCacheStore({ maxVariantsPerUrl: 2 }) });
    assert.deepEqual(await few.cache.importPreload(list(4)), { imported: 2, skipped: 2, reason: null });
    assert.equal(few.cache.stats().evicted, 0);
    const taken = open("html", { maxVariantsPerUrl: 1 });
    taken.respond = () => page("v1", { vary: "Accept-Encoding, Accept" });
    await taken.send({ accept: "a" }, PAGE);
    assert.deepEqual(await taken.cache.importPreload(list(1)), { imported: 0, skipped: 1, reason: "outdated" });
    assert.equal((await taken.send({ accept: "a" }, PAGE)).cacheStatus, "hit", "a page fetched here keeps its place");
    const small = open("html", { store: createMemoryCacheStore({ maxEntryBytes: 256 }) });
    assert.deepEqual(await small.cache.importPreload(list(1)), { imported: 0, skipped: 1, reason: "outdated" });
    const wide = open("html", { maxVariantsPerUrl: 32 });
    assert.equal((await wide.cache.importPreload(list(32))).imported, 32);
    assert.equal((await open("html", { maxVariantsPerUrl: 32 }).cache.importPreload(list(33))).reason, "too_many_variants");

    // A full store makes room as for any page: what was used least goes first, an import's own pages too.
    const full = open("html", { store: createMemoryCacheStore({ maxEntries: 2 }) });
    await full.send({}, "https://a.example/other");
    assert.deepEqual(await full.cache.importPreload(list(3)), { imported: 2, skipped: 1, reason: null });
    assert.deepEqual([full.cache.stats().entries, full.cache.stats().evicted, full.cache.stats().stored], [2, 2, 1]);
  });

  test("a fetch under way, or a purge, wins over an import that comes in between", async () => {
    const good = await exported("html");
    const r = open("html");
    let arrive;
    r.script(() => new Promise(resolve => { arrive = resolve; }));
    const slow = r.send({}, PAGE);
    assert.equal((await r.cache.importPreload(good)).imported, 1);
    arrive(page("v2", { vary: "Accept-Encoding, Accept" }));
    assert.equal((await slow).cacheStatus, "miss");
    const { cacheStatus, preloaded } = await r.send({}, PAGE);
    assert.deepEqual([cacheStatus, preloaded, r.calls.length], ["hit", false, 1]);

    const purged = open("html");
    await purged.cache.importPreload(good);
    purged.script(() => new Promise(resolve => { arrive = resolve; }), origin200());
    const revalidating = purged.send({}, PAGE);
    assert.equal(purged.cache.invalidate(PAGE), 1);
    arrive(origin304());
    const result = await revalidating;
    assert.deepEqual([result.cacheStatus, result.preloaded, purged.calls, purged.cache.stats().entries], ["miss", false, ['"abc"', null], 0]);
  });

  /** Three readers at once on a cache that has just imported the page. Their 304s arrive in this order of requests. */
  async function burst(options, headers, { reversed = false, makeStore = () => undefined } = {}) {
    const r = open("html", { store: makeStore(), ...options });
    await r.cache.importPreload(await exported("html"));
    let arrivals = [];
    r.respond = () => new Promise(resolve => { arrivals.push(() => resolve(origin304(headers))); });
    const pending = [r.send({}, PAGE), r.send({}, PAGE), r.send({}, PAGE)];
    const atOnce = r.calls.length;
    let done = false;
    const all = Promise.all(pending).finally(() => { done = true; });
    while (!done) {
      await new Promise(resolve => { setImmediate(resolve); }); // every fetch is waited for by now, so the answers count in this order
      const next = reversed ? arrivals.reverse() : arrivals;
      arrivals = [];
      for (const arrive of next) arrive();
    }
    const results = await all;
    for (const { deliveredActions, response } of results) assert.deepEqual([deliveredActions, await response.text()], [[action("html")], "compact html"]);
    r.respond = () => origin304(headers);
    return { r, atOnce, fetches: r.calls.length, seen: results.map(({ cacheStatus, coalesced, preloaded }) => ({ cacheStatus, coalesced, preloaded })) };
  }
  const revalidated = preloaded => ({ cacheStatus: "revalidated", coalesced: false, preloaded });
  const FRESH = { "cache-control": "public, max-age=300" };

  test("readers who arrive together at an imported page share its first 304 when that makes it fresh", async () => {
    for (const makeStore of [() => undefined, createMemoryCacheStore]) {
      const { r, atOnce, fetches, seen } = await burst({ maxTtlMs: 300_000 }, FRESH, { makeStore });
      const waited = { cacheStatus: "hit", coalesced: true, preloaded: false };
      assert.deepEqual([atOnce, fetches, seen], [1, 1, [revalidated(true), waited, waited]]);
      const { cacheStatus, preloaded } = await r.send({}, PAGE);
      assert.deepEqual([cacheStatus, preloaded, r.cache.stats().coalesced], ["hit", false, 2]);
    }
  });

  test("a first 304 that leaves the page expired is shared with nobody, and only one answer says preloaded", async () => {
    for (const headers of [{}, { "cache-control": "public, no-cache" }]) {
      const { r, atOnce, fetches, seen } = await burst({ maxTtlMs: 300_000 }, headers);
      assert.deepEqual([atOnce, fetches, seen], [1, 3, [revalidated(true), revalidated(false), revalidated(false)]]);
      assert.deepEqual([(await r.send({}, PAGE)).preloaded, r.cache.stats().coalesced], [false, 0]);
    }
  });

  test("without lifetimes, or without coalescing, everyone asks the origin at once, and still only one answer says preloaded", async () => {
    for (const makeStore of [() => undefined, createMemoryCacheStore]) {
      for (const [options, headers] of [[{ maxTtlMs: 0 }, FRESH], [{ maxTtlMs: 0 }, {}], [{ coalesce: false }, FRESH], [{ coalesce: false }, {}]]) {
        for (const reversed of [false, true]) {
          const { r, atOnce, fetches, seen } = await burst(options, headers, { reversed, makeStore });
          const label = JSON.stringify([options, headers, reversed]);
          assert.deepEqual([atOnce, fetches], [3, 3], label);
          assert.ok(seen.every(({ cacheStatus, coalesced }) => cacheStatus === "revalidated" && !coalesced), label);
          assert.deepEqual(seen.map(({ preloaded }) => preloaded), reversed ? [false, false, true] : [true, false, false], label);
          assert.equal((await r.send({}, PAGE)).preloaded, false, label);
          assert.equal(r.cache.stats().coalesced, 0, label);
        }
      }
    }
  });

  test("a reader who wants the origin's word, or a purge meanwhile, is not answered by a shared first 304", async () => {
    const good = await exported("html");
    const r = open("html");
    await r.cache.importPreload(good);
    const arrivals = [];
    r.respond = () => new Promise(resolve => { arrivals.push(resolve); });
    const pending = [r.send({}, PAGE), r.send(NO_CACHE, PAGE), r.send({ "cache-control": "max-age=5" }, PAGE)];
    assert.equal(r.calls.length, 3, "nobody of these waits");
    for (const arrive of arrivals) arrive(origin304(FRESH));
    assert.deepEqual((await Promise.all(pending)).map(({ cacheStatus, coalesced }) => [cacheStatus, coalesced]), Array(3).fill(["revalidated", false]));

    const purged = open("html");
    await purged.cache.importPreload(good);
    let arrive;
    purged.script(() => new Promise(resolve => { arrive = resolve; }));
    purged.respond = () => origin200("full", '"new"');
    const both = [purged.send({}, PAGE), purged.send({}, PAGE)];
    assert.equal(purged.calls.length, 1);
    purged.cache.invalidate(PAGE);
    arrive(origin304(FRESH));
    for (const { cacheStatus, preloaded, coalesced } of await Promise.all(both)) assert.deepEqual([cacheStatus, preloaded, coalesced], ["miss", false, false]);
    assert.deepEqual(purged.calls.slice(1), [null, null], "neither has anything to confirm any more");
  });

  const EN = { "accept-language": "en" };
  const VARIES = { vary: "Accept-Language", "cache-control": "public, max-age=300" };
  /** Starts a request; the function returned answers its next fetch. */
  const start = (r, headers) => {
    const arrivals = [];
    const before = r.respond;
    r.respond = () => new Promise(resolve => { arrivals.push(resolve); });
    const result = r.send(headers, PAGE);
    r.respond = before;
    assert.equal(arrivals.length, 1);
    return answer => { arrivals[0](answer); return result; };
  };

  // The store tells the latest 1024 purged URLs apart. Older ones share counters, so to it one of
  // these looks like a purge of the page too. A cache with a store of its own knows better.
  test("many other pages are purged while a page is fetched: only outdated answers are held back", async () => {
    const purgeOthers = r => { for (let i = 0; i < 4096; i++) r.cache.invalidate(`https://a.example/other-${i}`); };
    const assertHolds = async (r, etag, calls) => {
      assert.equal((await r.send(EN, PAGE)).cacheStatus, "hit");
      assert.deepEqual((await r.cache.exportPreload(PAGE)).entries.map(entry => entry.etag), [etag]);
      assert.deepEqual(r.calls, calls);
    };
    const EXPIRED = { "cache-control": "public, max-age=0" };

    const refreshed = open("html");
    refreshed.script(page("v1"));
    await refreshed.send({}, PAGE);
    const refresh = start(refreshed, NO_CACHE);
    purgeOthers(refreshed);
    assert.equal((await refresh(page("v2"))).cacheStatus, "miss");
    await assertHolds(refreshed, '"v2"', [null, '"v1"']);

    const confirmed = open("html");
    confirmed.script(page("v1", EXPIRED));
    await confirmed.send({}, PAGE);
    const confirm = start(confirmed, {});
    purgeOthers(confirmed);
    assert.equal((await confirm(notModified("v1"))).cacheStatus, "revalidated");
    assert.equal(confirmed.cache.stats().revalidated, 1);
    await assertHolds(confirmed, '"v1"', [null, '"v1"']);

    // The page itself is purged as well, before or after the others: now the answer is from before that.
    for (const steps of [[r => r.cache.invalidate(PAGE), purgeOthers], [purgeOthers, r => r.cache.invalidate(PAGE)]]) {
      for (const [headers, late] of [[{}, page("v1", { "cache-control": "private" })], [{ "cache-control": "no-store" }, page("v1", { "cache-control": "private" })], [{}, page("v1")]]) {
        const purged = open("html");
        const slow = start(purged, headers);
        for (const step of steps) step(purged);
        purged.script(page("v2"));
        assert.equal((await purged.send({}, PAGE)).cacheStatus, "miss");
        await slow(late);
        await assertHolds(purged, '"v2"', [null, null]);
      }
    }

    // Two 304s at once that both bring another Vary: the second leaves what the reader of the first has stored.
    const stale = open("html", { coalesce: false });
    stale.script(page("v1", EXPIRED));
    await stale.send(EN, PAGE);
    const [first, second] = [start(stale, EN), start(stale, EN)];
    purgeOthers(stale);
    stale.respond = () => page("v1", VARIES);
    for (const arrive of [first, second]) assert.equal((await arrive(notModified("v1", VARIES))).cacheStatus, "miss");
    await assertHolds(stale, '"v1"', [null, '"v1"', '"v1"', null, null]);
  });

  // 304s of an outdated fetch in a cache with a store of its own, and in one with a memory store.
  for (const [where, makeStore] of [["the cache's own memory", () => undefined], ["createMemoryCacheStore()", createMemoryCacheStore]]) {
    test(`two 304s that change the Vary of an imported page: the later one leaves what the first one's reader stored (${where})`, async () => {
      const source = open("html");
      source.script(page("v1"));
      await source.send({}, PAGE);
      const artifact = await source.cache.exportPreload(PAGE);
      for (const options of [{ coalesce: false }, { coalesce: false, maxStaleRevalidateMs: WEEK, maxTtlMs: 200_000 }]) {
        const r = open("html", { store: makeStore(), ...options });
        await r.cache.importPreload(artifact);
        const [first, second] = [start(r, EN), start(r, EN)];
        assert.deepEqual(r.calls, ['"v1"', '"v1"']);
        r.respond = () => page("v1", VARIES);
        assert.equal((await first(notModified("v1", VARIES))).cacheStatus, "miss");
        assert.deepEqual([r.cache.stats().entries, r.cache.stats().invalidated], [1, 1]);
        assert.equal((await second(notModified("v1", VARIES))).cacheStatus, "miss");
        assert.deepEqual([r.cache.stats().entries, r.cache.stats().invalidated], [1, 1], "the second changes nothing");
        assert.deepEqual(r.calls, ['"v1"', '"v1"', null, null]);
        assert.equal((await r.send(EN, PAGE)).cacheStatus, "hit");
      }
    });

    test(`a private answer from before a purge leaves the page fetched after it (${where})`, async () => {
      for (const purge of [cache => cache.invalidate(PAGE), cache => cache.invalidatePath("/pricing"), cache => cache.clear()]) {
        for (const headers of [{}, { "cache-control": "no-store" }]) {
          const r = open("html", { store: makeStore() });
          const slow = start(r, headers);
          purge(r.cache);
          r.script(page("v2"));
          await r.send({}, PAGE);
          assert.equal((await r.send({}, PAGE)).cacheStatus, "hit");
          await slow(page("v1", { "cache-control": "private" }));
          assert.equal((await r.send({}, PAGE)).cacheStatus, "hit", String(purge));
          assert.equal(r.calls.length, 2);
        }
      }
      // Without a purge in between, the same answer withdraws the page, whichever was asked for first.
      const r = open("html", { store: makeStore() });
      const slow = start(r, {});
      r.script(page("v2"));
      await r.send(NO_CACHE, PAGE);
      await slow(page("v1", { "cache-control": "private" }));
      assert.equal(r.cache.stats().entries, 0);
    });

    test(`an older 304 after a page with another Vary leaves that page, unless it says the page is not public (${where})`, async () => {
      for (const [label, headers, kept] of [
        ["the new Vary", VARIES, true], ["another ETag", { ...VARIES, etag: '"v0"' }, true], ["not public any more", { ...VARIES, "cache-control": "private" }, false],
        ["no-store", { ...VARIES, "cache-control": "no-store" }, false], ["a cookie", { ...VARIES, "set-cookie": "a=b" }, false], ["an unsafe Vary", { ...VARIES, vary: "Cookie" }, false],
      ]) {
        const r = open("html", { store: makeStore() });
        r.script(page("v1", { "cache-control": "public, max-age=0" }));
        await r.send(EN, PAGE);
        const older = start(r, EN);
        r.script(page("v2", VARIES));
        assert.equal((await r.send(EN, PAGE)).cacheStatus, "miss");
        assert.equal(r.cache.stats().entries, 1);
        r.respond = () => page("v2", kept ? VARIES : headers);
        assert.equal((await older(notModified("v1", headers))).cacheStatus, "miss", label);
        assert.equal(r.cache.stats().entries, kept ? 1 : 0, label);
        assert.equal((await r.send(EN, PAGE)).cacheStatus, kept ? "hit" : "miss", label);

        // The 304 decides that alone when the full answer it asks for does not come.
        const cut = open("html", { store: makeStore() });
        cut.script(page("v1", { "cache-control": "public, max-age=0" }));
        await cut.send(EN, PAGE);
        const failing = start(cut, EN);
        cut.script(page("v2", VARIES));
        await cut.send(EN, PAGE);
        cut.respond = () => { throw new Error("origin down"); };
        await assert.rejects(failing(notModified("v1", headers)), /origin down/);
        assert.equal(cut.cache.stats().entries, kept ? 1 : 0, label);
      }
    });
  }

  test("a memory store shared by several caches: each knows its own imports, and scopes stay apart", async () => {
    const good = await exported("html");
    const store = createMemoryCacheStore();
    const [one, two, apart] = [open("html", { store }), open("html", { store, maxStaleRevalidateMs: WEEK - 1 }), open("html", { store, version: "2" })];
    assert.equal((await one.cache.importPreload(good)).imported, 1);
    assert.equal((await apart.cache.importPreload(good)).reason, "scope_mismatch");
    assert.equal(apart.cache.stats().entries, 0);
    two.script(origin304());
    const seen = await two.send({}, PAGE);
    assert.deepEqual([seen.cacheStatus, seen.preloaded], ["revalidated", false], "it did not import the page");
    one.script(origin304());
    assert.equal((await one.send({}, PAGE)).preloaded, false, "nor is it one any more");
  });

  test("a memory store of another copy of the modules works, one from before preloading is refused", async t => {
    const good = await exported("html");
    // A second installation, with records of its own that say nothing to this one.
    const dir = await mkdtemp(path.join(tmpdir(), "marque-cache-copy-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const root = fileURLToPath(new URL("../", import.meta.url));
    for (const name of ["core", "cache"]) await cp(path.join(root, name), path.join(dir, name), { recursive: true });
    const { createMemoryCacheStore: createInCopy } = await import(pathToFileURL(path.join(dir, "cache", "memory.mjs")).href);
    const r = open("html", { store: createInCopy() });
    assert.deepEqual(await r.cache.importPreload(good), { imported: 1, skipped: 0, reason: null });
    assert.deepEqual(roundTrip(await r.cache.exportPreload(PAGE)), good);
    for (const preloaded of [true, false]) {
      r.script(origin304());
      const result = await r.send({}, PAGE);
      assert.deepEqual([result.cacheStatus, result.preloaded], ["revalidated", preloaded]);
    }

    const real = createMemoryCacheStore();
    const { preloadSync, ...before } = real[MEMORY_STORE_SYNC];
    assert.equal(typeof preloadSync, "function");
    const old = Object.defineProperties({ ...real }, {
      [Symbol.for("marque.memoryCacheStore.v1")]: { value: true }, [MEMORY_STORE_SYNC]: { value: before },
    });
    const legacy = open("html", { store: old });
    assert.equal((await legacy.send({}, PAGE)).cacheStatus, "miss", "it serves as before");
    for (const ask of [() => legacy.cache.exportPreload(PAGE), () => legacy.cache.importPreload(good)]) {
      await assert.rejects(ask, { name: "TypeError", message: "marque: cache preload requires a compatible in-memory cache store" });
    }
  });

  test("both methods are the cache's own: it is as recognisable and as frozen as before, and stats() lists the same", async () => {
    const { cache } = open("html");
    assert.deepEqual(Object.keys(cache), ["resolve", "invalidate", "invalidatePath", "clear", "exportPreload", "importPreload", "stats"]);
    assert.ok(isCompactHtmlCache(cache) && Object.isFrozen(cache));
    const keys = Object.keys(cache.stats());
    await cache.importPreload(await exported("html"));
    assert.deepEqual(Object.keys(cache.stats()), keys);
  });

  test("a host that has no random numbers yet is not taken for a bad artifact", async t => {
    const good = await exported("html");
    const { cache } = open("html");
    const mock = t.mock.method(globalThis.crypto, "getRandomValues", () => { throw new Error("not in global scope"); });
    await assert.rejects(cache.importPreload(good), /not in global scope/);
    mock.mock.restore();
    assert.equal((await cache.importPreload(good)).imported, 1);
  });

  test("preloadSync() checks what it is given, whoever calls it", async () => {
    const store = createMemoryCacheStore();
    const r = open("html", { store });
    await r.cache.importPreload(await exported("html"));
    const { entries: [entry] } = await store.getUrl(PAGE, { nowMs: T0 });
    assert.deepEqual([entry.formatVersion, entry.order, entry.requiresRevalidation, entry.freshUntilMs], [2, 0, true, T0]);
    const empty = createMemoryCacheStore()[MEMORY_STORE_SYNC];
    for (const variant of ["", "accept=1", "accept-language=0", "accept=0\x1eaccept=0", "accept=1:a\0"]) {
      const variantKey = `${entry.varySignature}\x1f${variant}`;
      const changed = { ...entry, variant, variantKey, key: `${PAGE}\0${variantKey}` };
      assert.equal(empty.putSync(changed).reason, "invalid_entry", variant);
      assert.equal(empty.preloadSync([changed], { nowMs: T0 }).reason, "invalid_entry", variant);
    }
    for (const entries of [[], [null], [entry, {}], [entry, { ...entry, order: -1 }]]) {
      const { imported, skipped, reason, storedEntries } = empty.preloadSync(entries, { nowMs: T0 });
      assert.deepEqual([imported, skipped, reason, storedEntries], [0, entries.length, "invalid_entry", []]);
    }
    const before = empty.beginFetchSync(PAGE).order;
    const { imported, storedEntries: [added] } = empty.preloadSync([entry], { nowMs: T0 });
    assert.deepEqual([imported, added.order, empty.beginFetchSync(PAGE).order], [1, 0, before + 1], "an import takes no place in the order");
  });
});

describe("a page the origin withdraws while a newer fetch of it is under way", () => {
  const PAGE = "https://a.example/pricing";
  const OTHER = "https://a.example/other";
  const PRIVATE = { "cache-control": "private" };
  const WITHDRAWN = [
    ["private", () => page("v1", PRIVATE)],
    ["404", () => new Response("gone", { status: 404, headers: { "content-type": "text/html", "cache-control": PUBLIC_60 } })],
    ["a cookie", () => page("v1", { "set-cookie": "a=b" })],
  ];
  const READERS = [
    ["a reader", {}, WITHDRAWN],
    ["a no-store reader", { "cache-control": "no-store" }, WITHDRAWN],
    ["a conditional reader", { "if-none-match": '"mine"' }, [...WITHDRAWN, ["a private 304", () => notModified("mine", PRIVATE)]]],
  ];
  const STORES = [["the cache's own memory", () => undefined], ["createMemoryCacheStore()", createMemoryCacheStore]];
  const purgeMany = r => { for (let i = 0; i < 4096; i++) r.cache.invalidate(`${OTHER}-${i}`); };

  /** Starts a request whose fetch waits; the function returned answers it and waits for the reader's response. */
  const hold = (r, headers) => {
    let arrive;
    r.script(() => new Promise(resolve => { arrive = resolve; }));
    const pending = r.get(headers, PAGE);
    assert.equal(typeof arrive, "function");
    return answer => { arrive(answer); return pending; };
  };

  /** The first fetch withdraws the page, a second one that began after `between` brings v2. What does a third reader get? */
  async function assertThird(expected, { makeStore, between, headers, answer, isStored }, label) {
    const r = rig({ store: makeStore() });
    const first = hold(r, headers);
    await between(r);
    const second = hold(r, NO_CACHE);
    const steps = [() => first(answer()), () => second(page("v2"))];
    for (const step of isStored ? steps.reverse() : steps) await step();
    r.script(page("v3"));
    assert.deepEqual(await r.get({}, PAGE), expected, label);
  }
  async function assertAll(expected, makeStore, betweens) {
    for (const [how, between] of betweens) {
      for (const [who, headers, answers] of READERS) {
        for (const [what, answer] of answers) {
          for (const isStored of [false, true]) {
            await assertThird(expected, { makeStore, between, headers, answer, isStored }, `${how}, ${who}, ${what}, v2 ${isStored ? "stored" : "under way"}`);
          }
        }
      }
    }
  }

  for (const [where, makeStore] of STORES) {
    test(`purges of other pages in between change nothing: the page is gone (${where})`, async () => {
      await assertAll(["miss", "v3"], makeStore, [
        ["nothing", () => {}],
        ["another page is gone", async r => { r.script(new Response("gone", { status: 404 })); await r.get({}, OTHER); }],
        ["another page is purged", r => { r.cache.invalidate(OTHER); }],
        ["another path is purged", r => { r.cache.invalidatePath("/other"); }],
        // To a store this many may look like a purge of the page. Only a cache that has it to itself knows better.
        ...(makeStore() === undefined ? [["many other pages are purged", purgeMany]] : []),
      ]);
    });

    test(`a purge of the page itself in between: the answer is from before it, and v2 stays (${where})`, async () => {
      await assertAll(["hit", "v2"], makeStore, [
        ["its URL", r => { r.cache.invalidate(PAGE); }],
        ["its path", r => { r.cache.invalidatePath("/pricing"); }],
        ["everything", r => { r.cache.clear(); }],
        ["its URL, then many others", r => { r.cache.invalidate(PAGE); purgeMany(r); }],
        ["many others, then its URL", r => { purgeMany(r); r.cache.invalidate(PAGE); }],
        ["another answer that withdraws it", async r => { r.script(page("v0", PRIVATE)); await r.get(NO_CACHE, PAGE); }],
      ]);
    });
  }

  test("a 304 to a reader's own condition stops newer fetches of a variant it outdates, whatever else was purged", async () => {
    for (const between of [() => {}, r => { r.cache.invalidate(OTHER); }, purgeMany]) {
      const r = rig();
      r.script(page("v0"));
      await r.get({}, PAGE);
      const first = hold(r, { "if-none-match": '"mine"' });
      between(r);
      const second = hold(r, NO_CACHE);
      await first(notModified("v1"));
      await second(page("v2"));
      r.script(page("v3"));
      assert.deepEqual(await r.get({}, PAGE), ["miss", "v3"]);
    }
  });

  test("more no-store readers at once than are kept track of: a purge of another page still changes nothing", async () => {
    const r = rig({ maxInflight: 1 });
    const releases = [];
    r.respond = () => new Promise(resolve => { releases.push(() => resolve(page("other"))); });
    const others = Array.from({ length: 256 }, (_, i) => r.get({ "cache-control": "no-store" }, `${OTHER}-${i}`));
    r.respond = () => page("v3");
    const first = hold(r, { "cache-control": "no-store" });
    r.cache.invalidate(OTHER);
    const second = hold(r, NO_CACHE);
    await first(page("v1", PRIVATE));
    await second(page("v2"));
    assert.deepEqual(await r.get({}, PAGE), ["miss", "v3"]);
    for (const release of releases) release();
    await Promise.all(others);
    assert.deepEqual([r.cache.stats().inflight, r.cache.stats().bypassed], [0, 257]);
  });

  test("a memory store's token counts the purges of its own page, path and scope, and of no other", async () => {
    const store = createMemoryCacheStore();
    const countsOf = async () => {
      const [{ c, p, u }, read] = [await store.beginFetch(PAGE, { pathname: "/pricing" }), (await store.getUrl(PAGE, { nowMs: T0 })).token];
      assert.deepEqual([read.c, read.p, read.u], [c, p, u], "the path follows from the URL when it is not given");
      return { c, p, u };
    };
    const before = await countsOf();
    await store.invalidateUrl(OTHER);
    await store.invalidatePath("/other");
    assert.deepEqual(await countsOf(), before);
    await store.invalidateUrl(PAGE);
    const purged = await countsOf();
    assert.ok(purged.u > before.u && purged.p === before.p && purged.c === before.c);
    await store.invalidatePath("/pricing");
    const both = await countsOf();
    assert.ok(both.u === purged.u && both.p > purged.p && both.c === purged.c);
    await store.clear();
    assert.ok((await countsOf()).c > both.c);
  });
});

describe("markdownForReaders cache isolation", () => {
  const readerHeaders = (ua, accept) => ({ "user-agent": ua, ...(accept === undefined ? {} : { accept }) });

  test("validates markdownForReaders option and forbids combining with representation", () => {
    for (const bad of ["true", 1, null, {}]) {
      assert.throws(() => createCompactHtmlCache({ markdown: true, markdownForReaders: bad }), /markdownForReaders must be a boolean/);
    }
    assert.throws(() => createCompactHtmlCache({ representation: "html", markdownForReaders: true }), /cannot be combined/);
    assert.doesNotThrow(() => createCompactHtmlCache({ markdown: false, markdownForReaders: true }));
  });

  test("skips compact-HTML cache for named readers with text/html or */*, caches q=0 and malformed Accept, never mixes formats", async () => {
    const r = rig({ markdown: true, markdownForReaders: true });
    // Seed HTML cache via a named reader that explicitly refuses Markdown (q=0).
    assert.deepEqual(await r.get(readerHeaders("Claude-User/1.0", "text/markdown;q=0")), ["miss", "v1"]);
    assert.deepEqual(await r.get(readerHeaders("Claude-User/1.0", "text/markdown;q=0")), ["hit", "v1"]);
    assert.deepEqual(await r.get(readerHeaders("Claude-User/1.0", "text/markdown;;")), ["hit", "v1"]);
    // Named readers sending text/html, */*, or no Accept must bypass the compact-HTML cache.
    for (const [ua, accept] of [
      ["ChatGPT-User/1.0", "text/html"],
      ["Claude-User/1.0", "*/*"],
      ["Perplexity-User/1.0", undefined],
      ["Claude-User/1.0", "text/markdown"],
    ]) {
      r.script(page("md-v2"));
      assert.deepEqual(await r.get(readerHeaders(ua, accept)), ["bypass", "md-v2"], `${ua} ${accept}`);
    }
    // Cached HTML entry stays intact for readers that refuse Markdown.
    assert.deepEqual(await r.get(readerHeaders("Claude-User/1.0", "text/markdown;q=0")), ["hit", "v1"]);
  });

  test("markdownForReaders has no effect when markdown is false", async () => {
    const r = rig({ markdown: false, markdownForReaders: true });
    assert.deepEqual(await r.get(readerHeaders("ChatGPT-User/1.0", "text/html")), ["miss", "v1"]);
    assert.deepEqual(await r.get(readerHeaders("ChatGPT-User/1.0", "text/html")), ["hit", "v1"]);
  });
});
