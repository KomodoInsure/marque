// The provider-independent cache: module boundaries, options, the synchronous
// memory path, every store through the conformance suite, and what happens when a
// store fails, hangs or lies. Offline; page lifetimes run on an injected clock.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";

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

  /** What changes one good entry into one that must not be served. */
  const TAMPERED = {
    "another format version": e => ({ ...e, formatVersion: 2 }),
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
