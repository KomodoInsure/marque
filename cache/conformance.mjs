// The tests every cache store must pass, run through createCompactHtmlCache()
// itself. For node:test, so not part of the runtime. A store's own test file
// calls runCacheStoreConformanceTests() with a way to open an empty store.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createCompactHtmlCache, isMemoryCacheStore } from "./index.mjs";

const SECOND = 1000;
const PUBLIC_60 = "public, max-age=60";
const ZERO = Object.freeze({ "cache-control": "public, max-age=0" });
const LANGUAGE = Object.freeze({ vary: "Accept-Language" });
const NO_CACHE = Object.freeze({ "cache-control": "no-cache" });
const NO_STORE = Object.freeze({ "cache-control": "no-store" });
const [en, fr] = ["en", "fr"].map(language => Object.freeze({ "accept-language": language }));
const A = "https://a.example";
const B = "https://b.example";
const PRECONNECT = '<https://cdn.example>; rel="preconnect"';
const CANONICAL = `<${A}/pricing>; rel="canonical"`;
const FORMATS = Object.freeze(["html", "markdown"]);
const TYPES = Object.freeze({ html: "text/html; charset=utf-8", markdown: "text/markdown; charset=utf-8" });
const otherThan = format => FORMATS.find(name => name !== format);
const actionsIn = format => [{ endpoint: "/api/check", format }, { endpoint: "/quote", format }];

const headersOf = init => new Headers(Object.entries(init).filter(([, value]) => value !== null));

/** A public page with the version as its body and ETag. `headers` override; null removes. */
const page = (version, headers = {}, { status = 200, filler = "" } = {}) => new Response(`full ${version}${filler}`, {
  status, headers: headersOf({ "content-type": "text/html; charset=utf-8", "cache-control": PUBLIC_60, etag: `"${version}"`, ...headers }),
});
const notModified = (version, headers = {}) =>
  new Response(null, { status: 304, headers: headersOf({ "cache-control": PUBLIC_60, etag: `"${version}"`, ...headers }) });

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { Object.assign(d, { resolve, reject }); });
  return d;
}

/** A clock that only moves when told to. It starts now, for stores whose server expires keys by its own clock. */
function createClock(ms = Date.now()) {
  const clock = () => clock.ms;
  clock.ms = ms;
  clock.advance = delta => { clock.ms += delta; };
  return clock;
}

/** The same store, with the name of every operation it is asked for appended to `log`. */
function observed(store, log) {
  const methods = ["getUrl", "put", "invalidateUrl", "invalidatePath", "clear", "beginFetch", "renew", "supersede", "validate", "deleteEntry", "stats"];
  return Object.fromEntries(methods.filter(name => typeof store[name] === "function")
    .map(name => [name, (...args) => { log.push(name); return store[name](...args); }]));
}

/** The same store, except that `change` alters every entry it returns, as anyone who can write to it could. */
const tampered = (store, change) => ({
  ...observed(store, []),
  getUrl: async (...args) => {
    const found = await store.getUrl(...args);
    return { ...found, entries: found.entries.map(entry => ({ ...entry, ...change(entry) })) };
  },
});

/** What an adapter's transform does, in short: a smaller body, and no validators or shared-cache headers. */
async function transform(response) {
  if (response.status !== 200) return { response, rewritten: false };
  const text = await response.text();
  const headers = new Headers(response.headers);
  for (const name of ["etag", "cdn-cache-control"]) headers.delete(name);
  headers.set("vary", [headers.get("vary"), "User-Agent"].filter(Boolean).join(", "));
  const compact = text.replace("full ", "");
  return { response: new Response(compact, { headers }), rewritten: true, decision: { bytesBefore: text.length, bytesAfter: compact.length } };
}

/**
 * The same with the page's format and its actions declared, as core reports them.
 * Markdown is protected from sniffing, and names the canonical URL in `Link`.
 */
const transformTo = (format, deliveredActions = actionsIn(format)) => async upstream => {
  const { response, ...rest } = await transform(upstream);
  if (!rest.rewritten) return { response, ...rest };
  const { headers } = response;
  headers.set("content-type", TYPES[format]);
  if (format === "markdown") {
    headers.set("x-content-type-options", "nosniff");
    headers.append("link", CANONICAL);
  }
  return { response, ...rest, deliveredActions };
};

/**
 * Register the tests of one kind of store with node:test.
 * @param {object} suite
 * @param {string} suite.name
 * @param {() => Promise<{ store: object, createSecondStore?: () => object | Promise<object>, clock?: (() => number) & { advance(ms: number): void }, cleanup?: () => unknown }>} suite.createHarness
 *   opens an empty store, once per test. `createSecondStore` gives another handle on the same data, as a
 *   second server instance would have; without it both instances use `store`
 * @param {boolean} [suite.supportsCoherency] the store has beginFetch, renew, supersede and validate, so what one
 *   instance purges or replaces holds for the others at once
 * @param {boolean} [suite.supportsSyncStats] `stats()` returns the size, not null or a promise
 * @param {boolean} [suite.supportsExactCounts] purges return how many entries they deleted
 */
export function runCacheStoreConformanceTests({
  name, createHarness, supportsCoherency = true, supportsSyncStats = false, supportsExactCounts = false,
}) {
  /**
   * An empty store with a scripted origin. script(...) queues one answer per fetch: a
   * Response, a promise of one or a function. With an empty queue, `respond` answers.
   */
  async function setup(t, options = {}) {
    const harness = await createHarness();
    t.after(() => harness.cleanup?.());
    const clock = harness.clock ?? createClock();
    const second = (await harness.createSecondStore?.()) ?? harness.store;
    const queue = [];
    const h = { clock, stores: [harness.store, second], calls: [], respond: () => page("v1"), transform };
    h.script = (...answers) => { queue.push(...answers); };

    /**
     * One server instance: a cache of its own on the shared data. With `isObserved`, `log` lists what its store was asked.
     * `more` may name another `transform` than that of `h`. A test that expects `failures` takes them out.
     */
    h.instance = (index = 0, { transform: ownTransform, ...more } = {}, isObserved = false) => {
      const log = [];
      const failures = [];
      const cache = createCompactHtmlCache({
        now: clock, storeTimeoutMs: 10_000, onStoreError: failure => { failures.push(failure); },
        ...options, store: isObserved ? observed(h.stores[index], log) : h.stores[index], ...more,
      });
      t.after(() => assert.deepEqual(failures, [], "the store never failed"));
      const get = async (headers = {}, { origin = A, path = "/pricing" } = {}) => {
        const result = await cache.resolve({
          request: new Request(origin + path, { headers }),
          fetchUpstream: async ({ ifNoneMatch }) => {
            h.calls.push(ifNoneMatch);
            const next = queue.length > 0 ? queue.shift() : h.respond;
            return typeof next === "function" ? next(headers, origin + path) : next;
          },
          transform: ownTransform ?? h.transform,
        });
        return { status: result.cacheStatus, body: await result.response.text(), headers: result.response.headers, result };
      };
      return { cache, get, log, failures };
    };

    /** Wait until this many upstream fetches were made in all. */
    h.fetches = async count => {
      for (let i = 0; h.calls.length < count; i++) {
        assert.ok(i < 1000, `expected ${count} upstream fetches, got ${h.calls.length}`);
        await new Promise(resolve => { setTimeout(resolve, i < 20 ? 0 : 5); });
      }
      assert.equal(h.calls.length, count);
    };
    return h;
  }

  /** The next request is answered from the store with this version. */
  async function assertHit(h, instance, version, headers, target, label = "") {
    const before = h.calls.length;
    const got = await instance.get(headers, target);
    assert.deepEqual([got.status, got.body, h.calls.length - before], ["hit", version, 0], label);
    return got;
  }

  /** The next request makes one unconditional fetch, whose page it gets. */
  async function assertMiss(h, instance, version, headers, target, label = "", answer = page(version)) {
    const before = h.calls.length;
    h.script(answer);
    const got = await instance.get(headers, target);
    assert.deepEqual([got.status, got.body, h.calls.slice(before)], ["miss", version, [null]], label);
    return got;
  }

  const assertCount = (actual, expected, label) => {
    if (supportsExactCounts) assert.equal(actual, expected, label);
  };

  /**
   * The other variant of a page of which one was outdated is still stored. Only a
   * store that can neither supersede() nor deleteEntry() may have to drop it too;
   * its reader then gets it from the origin.
   */
  async function assertSiblingKept(h, instance, version, headers) {
    const [store] = h.stores;
    if (supportsCoherency || typeof store.supersede === "function" || typeof store.deleteEntry === "function") {
      await assertHit(h, instance, version, headers);
      return;
    }
    h.respond = () => page(version, LANGUAGE);
    assert.equal((await instance.get(headers)).body, version);
  }

  describe(`cache store: ${name}`, () => {
    // --- 1. Storing and replaying --------------------------------------------

    test("a public page is stored and replayed with its static headers only", async t => {
      const h = await setup(t);
      const one = h.instance();
      h.script(page("v1", { "x-robots-tag": "noindex", "content-language": "de", vary: "Accept-Encoding", "x-request-id": "r1", "cdn-cache-control": "max-age=30" }));
      assert.equal((await one.get()).status, "miss");
      const hit = await assertHit(h, one, "v1");
      assert.deepEqual(Object.fromEntries(hit.headers), {
        "cache-control": "private, no-store", "content-language": "de", "content-type": "text/html; charset=utf-8",
        vary: "Accept-Encoding, User-Agent", "x-robots-tag": "noindex",
      });
      assert.deepEqual([hit.result.rewritten, hit.result.htmlBytesBefore, hit.result.htmlBytesAfter], [true, 7, 2]);
      const { hits, misses, stored, entries, bytes, urls, storeErrors } = one.cache.stats();
      assert.deepEqual({ hits, misses, stored, storeErrors }, { hits: 1, misses: 1, stored: 1, storeErrors: 0 });
      if (supportsSyncStats) assert.ok(entries === 1 && urls === 1 && bytes > 2);
      h.clock.advance(30 * SECOND);
      h.script(notModified("v1", { vary: "Accept-Encoding" }));
      assert.equal((await one.get()).status, "revalidated", "the CDN header is stored too: it still shortens the lifetime");
      // That 304 did not repeat the CDN header, so the stored one goes on limiting the lifetime.
      h.clock.advance(30 * SECOND);
      h.script(notModified("v1", { vary: "Accept-Encoding" }));
      assert.equal((await one.get()).status, "revalidated", "and is kept by a renewal");
    });

    test("any body survives storage: empty, binary-looking and non-ASCII text", async t => {
      const h = await setup(t);
      const one = h.instance();
      const texts = ["", "\0\x01\x7f", "\u00fc\u20ac\u{1f600}\r\n\\\"'", "x".repeat(100_000)];
      for (const [i, text] of texts.entries()) {
        const target = { path: `/body-${i}` };
        h.script(new Response(`full ${text}`, { headers: { "content-type": "text/html", "cache-control": PUBLIC_60 } }));
        await one.get({}, target);
        await assertHit(h, one, text, {}, target);
      }
    });

    for (const [label, headers] of [
      ["private", { "cache-control": "private" }], ["Set-Cookie", { "set-cookie": "a=b" }],
      ["a nonce CSP", { "content-security-policy": "script-src 'nonce-x'" }], ["Vary: Cookie", { vary: "Cookie" }], ["Vary: *", { vary: "*" }],
    ]) {
      test(`never stored: ${label}`, async t => {
        const h = await setup(t);
        const one = h.instance();
        for (const version of ["v1", "v2"]) await assertMiss(h, one, version, {}, {}, label, page(version, headers));
        await assertMiss(h, one, "v3");
        await assertHit(h, one, "v3");
        h.script(page("v4", headers));
        await one.get(NO_CACHE);
        await assertMiss(h, one, "v5", {}, {}, "it also withdraws the stored page");
      });
    }

    // --- 2. Expiry -----------------------------------------------------------

    test("an expired page is revalidated by its ETag, for maxStaleRevalidateMs", async t => {
      const h = await setup(t, { maxStaleRevalidateMs: 5 * SECOND });
      const one = h.instance();
      await assertMiss(h, one, "v1");
      h.clock.advance(60 * SECOND - 1);
      await assertHit(h, one, "v1");
      h.clock.advance(1);
      h.script(notModified("v1", { "x-robots-tag": "noindex" }));
      const renewed = await one.get();
      assert.deepEqual([renewed.status, renewed.body, renewed.headers.get("x-robots-tag"), h.calls.at(-1)], ["revalidated", "v1", "noindex", '"v1"']);
      assert.equal((await assertHit(h, one, "v1")).headers.get("x-robots-tag"), "noindex");

      h.clock.advance(65 * SECOND);
      h.script(page("v2"));
      assert.deepEqual([(await one.get()).body, h.calls.at(-1)], ["v2", '"v1"']);
      await assertHit(h, one, "v2");
      h.clock.advance(65 * SECOND + 1);
      await assertMiss(h, one, "v3", {}, {}, "too old to revalidate");
    });

    test("an expired page without an ETag is fetched again", async t => {
      const h = await setup(t);
      const one = h.instance();
      await assertMiss(h, one, "v1", {}, {}, "", page("v1", { etag: null }));
      await assertHit(h, one, "v1");
      h.clock.advance(60 * SECOND);
      await assertMiss(h, one, "v2");
      await assertHit(h, one, "v2");
    });

    // --- 3. Variants ---------------------------------------------------------

    test("Accept and Accept-Language get one variant per value, at most maxVariantsPerUrl", async t => {
      const h = await setup(t, { maxVariantsPerUrl: 3 });
      const one = h.instance();
      for (const [vary, header] of [["Accept-Language", "accept-language"], ["Accept", "accept"]]) {
        const target = { path: `/${header}` };
        h.respond = headers => page(headers[header] ?? "none", { vary });
        const values = ["a", "b", undefined, "d"];
        const headersFor = value => (value === undefined ? {} : { [header]: value });
        for (const value of values.slice(0, 3)) await one.get(headersFor(value), target);
        for (const value of values.slice(0, 3)) await assertHit(h, one, value ?? "none", headersFor(value), target);
        await one.get(headersFor("d"), target);
        await assertHit(h, one, "d", headersFor("d"), target);
        // Each is asked for once, so what a miss stores adds no hit.
        let hits = 0;
        for (const value of [...values].reverse()) if ((await one.get(headersFor(value), target)).status === "hit") hits++;
        assert.ok(hits >= 1 && hits <= 3, `${hits} of 4 variants stored`);
      }
    });

    test("another Vary replaces every variant stored before", async t => {
      const h = await setup(t);
      const one = h.instance();
      h.script(page("en", LANGUAGE), page("fr", LANGUAGE), page("all"));
      await one.get(en);
      await one.get(fr);
      assert.equal((await one.get({ ...en, ...NO_CACHE })).body, "all");
      for (const headers of [en, fr, {}]) await assertHit(h, one, "all", headers);
      if (supportsSyncStats) assert.equal(one.cache.stats().entries, 1);
    });

    // --- 4. Size -------------------------------------------------------------

    test("a page over maxEntryBytes is served, not stored, and drops only its own older version", async t => {
      const h = await setup(t, { maxEntryBytes: 1024 });
      const one = h.instance();
      const filler = "x".repeat(2000);
      h.script(page("en", LANGUAGE), page("fr", LANGUAGE), page("big", LANGUAGE, { filler }));
      await one.get(en);
      await one.get(fr);
      assert.equal((await one.get({ ...en, ...NO_CACHE })).body, `big${filler}`);
      await assertSiblingKept(h, one, "fr", fr);
      await assertMiss(h, one, "en-2", en, {}, "", page("en-2", LANGUAGE));
    });

    // --- 5 to 8. Purges and scopes ---------------------------------------------

    /** Every combination of two origins, two paths and two languages, stored. */
    async function fill(h, instance) {
      h.respond = (headers, url) => page(`${url} ${headers["accept-language"]}`, LANGUAGE);
      const pages = [A, B].flatMap(origin => ["/pricing", "/docs"].flatMap(path => [en, fr].map(headers => ({ headers, target: { origin, path } }))));
      for (const { headers, target } of pages) await instance.get(headers, target);
      return pages;
    }
    /** Exactly the pages for which `isGone` holds are fetched again. */
    async function assertRemaining(h, instance, pages, isGone, label) {
      for (const { headers, target } of pages) {
        const { status } = await instance.get(headers, target);
        assert.equal(status, isGone(target) ? "miss" : "hit", `${label}: ${target.origin}${target.path}`);
      }
    }

    test("invalidate(url), invalidatePath(pathname) and clear() drop what they name and nothing else", async t => {
      const h = await setup(t);
      const [one, two] = [h.instance(0), h.instance(1)];
      const pages = await fill(h, one);
      for (const [label, purge, count, isGone] of [
        ["invalidate", cache => cache.invalidate(`${A}/pricing?utm=1#top`), 2, ({ origin, path }) => origin === A && path === "/pricing"],
        ["invalidate again", cache => cache.invalidate(`${A}/nowhere`), 0, () => false],
        ["invalidatePath", cache => cache.invalidatePath("/pricing"), 4, ({ path }) => path === "/pricing"],
        ["clear", cache => cache.clear(), undefined, () => true],
      ]) {
        const result = await purge(two.cache);
        if (count === undefined) assert.equal(result, undefined, label);
        else assertCount(result, count, label);
        await assertRemaining(h, one, pages, isGone, label);
      }
      assert.throws(() => one.cache.invalidate("/pricing"), TypeError);
    });

    test("caches with another version or namespace share nothing, and their purges stay their own", async t => {
      const h = await setup(t);
      const scopes = [
        { version: "deploy-1" }, { version: "deploy-2" }, { namespace: "preview", version: "deploy-1" }, { namespace: "prod", version: "deploy-1" },
        // Alike when the parts are simply joined.
        { namespace: "a:b", version: "c" }, { namespace: "a", version: "b:c" },
      ];
      const caches = scopes.map((scope, i) => h.instance(i % 2, scope));
      for (const [i, one] of caches.entries()) await assertMiss(h, one, `v${i}`);
      const assertAll = async label => { for (const [i, one] of caches.entries()) await assertHit(h, one, `v${i}`, {}, {}, `${label} ${i}`); };
      await assertAll("stored");
      for (const [i, one] of caches.entries()) {
        for (const purge of [cache => cache.invalidate(`${A}/pricing`), cache => cache.invalidatePath("/pricing"), cache => cache.clear()]) {
          await purge(one.cache);
          await assertMiss(h, one, `v${i}`);
          await assertAll(String(purge));
        }
      }
      const same = h.instance(1, scopes[0]);
      await assertHit(h, same, "v0", {}, {}, "the same scope is shared");
    });

    // --- 12. Answers that are not stored ---------------------------------------

    test("a no-store answer drops an outdated variant, keeps the others and one it confirms", async t => {
      const h = await setup(t);
      const one = h.instance();
      h.script(page("en", LANGUAGE), page("fr", LANGUAGE), page("en", LANGUAGE));
      await one.get(en);
      await one.get(fr);
      assert.equal((await one.get({ ...en, ...NO_STORE })).status, "bypass");
      await assertHit(h, one, "en", en, {}, "confirmed");
      h.script(page("en-2", LANGUAGE));
      assert.equal((await one.get({ ...en, ...NO_STORE })).body, "en-2");
      await assertSiblingKept(h, one, "fr", fr);
      await assertMiss(h, one, "en-2", en, {}, "outdated", page("en-2", LANGUAGE));
    });

    for (const frontCache of supportsCoherency ? [false, true] : [false]) {
      test(`a 304 to the reader's own condition with another Vary withdraws every variant${frontCache ? ", with a front cache" : ""}`, async t => {
        for (const both of [false, true]) {
          const h = await setup(t, { frontCache });
          const one = h.instance();
          h.respond = headers => page(headers["accept-language"], LANGUAGE);
          await one.get(en);
          if (both) await one.get(fr);
          await assertHit(h, one, "en", en);
          h.script(notModified("fr", { vary: "Accept" }));
          assert.equal((await one.get({ ...fr, "if-none-match": '"fr"' })).status, "bypass");
          await assertMiss(h, one, "en-2", en, {}, "", page("en-2", { vary: "Accept" }));
        }
      });
    }

    test("an instance whose clock is behind, or whose limits are stricter, leaves another's fresh page stored", async t => {
      for (const [label, delay, headers, ahead, stricter] of [
        ["a clock 10 ms behind", 0, { etag: null }, 10, {}],
        ["a shorter maxTtlMs", 6 * SECOND, {}, 0, { maxTtlMs: 5 * SECOND, maxStaleRevalidateMs: 0 }],
        ["a shorter maxTtlMs, to revalidate", 6 * SECOND, {}, 0, { maxTtlMs: 5 * SECOND }],
      ]) {
        const h = await setup(t);
        const one = h.instance(0, { now: () => h.clock() + ahead });
        const two = h.instance(1, stricter);
        await assertMiss(h, one, "v1", {}, {}, label, page("v1", headers));
        h.clock.advance(delay);
        const before = h.calls.length;
        h.script(() => { throw new Error("origin down"); });
        await assert.rejects(two.get(), /origin down/);
        assert.equal(h.calls.length, before + 1, "it does not use the page itself");
        await assertHit(h, one, "v1", {}, {}, label);
      }
    });

    test("a slow answer that is not stored leaves a newer page alone", async t => {
      const h = await setup(t, { maxEntryBytes: 1024 });
      const one = h.instance();
      for (const [headers, init] of [[NO_STORE, {}], [NO_CACHE, { filler: "x".repeat(2000) }]]) {
        const gate = deferred();
        h.script(gate.promise);
        const before = h.calls.length;
        const slow = one.get(headers);
        await h.fetches(before + 1);
        h.script(page("new"));
        await one.get(NO_CACHE);
        gate.resolve(page("old", {}, init));
        assert.match((await slow).body, /^old/);
        await assertHit(h, one, "new");
      }
    });

    // --- 14. Formats and delivered actions --------------------------------------

    /** The page is answered this way with the format's own headers and actions. */
    function assertPage(got, format, status, version, label = "", { coalesced = false, preloaded = false } = {}) {
      const { result, headers } = got;
      assert.deepEqual([got.status, got.body, headers.get("content-type")], [status, version, TYPES[format]], label);
      assert.deepEqual([result.deliveredActions, result.coalesced, result.preloaded], [actionsIn(format), coalesced, preloaded], label);
      assert.ok([result.deliveredActions, ...result.deliveredActions].every(Object.isFrozen), label);
      if (format === "markdown") assert.equal(headers.get("x-content-type-options"), "nosniff", label);
    }

    for (const frontCache of supportsCoherency ? [false, true] : [false]) {
      const where = frontCache ? ", with a front cache" : "";

      for (const format of FORMATS) {
        test(`a cache of ${format} stores, replays and renews that format, with its delivered actions${where}`, async t => {
          const h = await setup(t, { frontCache, representation: format });
          h.transform = transformTo(format);
          const [one, two] = [h.instance(0), h.instance(1)];
          const link = format === "markdown" ? `${PRECONNECT}, ${CANONICAL}` : PRECONNECT;
          const accept = { accept: "text/markdown, text/html;q=0.5" }; // no reason to bypass such a cache
          h.script(page("v1", { link: PRECONNECT, "x-content-type-options": "nosniff" }));
          assertPage(await one.get(accept), format, "miss", "v1");
          for (const instance of [one, two, two]) {
            const got = await assertHit(h, instance, "v1", accept);
            assertPage(got, format, "hit", "v1");
            assert.equal(got.headers.get("link"), link);
          }
          for (const instance of [two, one]) {
            h.clock.advance(60 * SECOND);
            h.script(notModified("v1", { "x-content-type-options": "nosniff", "x-frame-options": "DENY" }));
            const renewed = await instance.get();
            assertPage(renewed, format, "revalidated", "v1");
            assert.deepEqual([renewed.headers.get("link"), renewed.headers.get("x-frame-options")], [link, "DENY"]);
            for (const reader of [one, two]) assertPage(await assertHit(h, reader, "v1"), format, "hit", "v1");
          }
          h.script(page("v2"), page("v2"));
          assertPage(await one.get(NO_STORE), format, "bypass", "v2");
          assertPage(await two.get({ cookie: "a=b" }), format, "bypass", "v2");
          assertPage(await assertMiss(h, one, "v3"), format, "miss", "v3", "outdated by the answer to no-store");
        });

        test(`a cache of ${format} serves any other format without storing it, and drops what that outdates${where}`, async t => {
          const h = await setup(t, { frontCache, representation: format });
          const [one, two] = [h.instance(0, { transform: transformTo(format) }), h.instance(1, { transform: transformTo(otherThan(format)) })];
          assertPage(await assertMiss(h, one, "v1"), format, "miss", "v1");
          h.script(page("v1"));
          assertPage(await two.get(NO_CACHE), otherThan(format), "miss", "v1");
          assertPage(await assertHit(h, one, "v1", {}, {}, "the same version stays"), format, "hit", "v1");
          h.script(page("v2"));
          assertPage(await two.get(NO_CACHE), otherThan(format), "miss", "v2");
          await assertMiss(h, two, "v3", {}, {}, "not stored either");
          const undeclared = h.instance(0, {
            transform: async response => {
              const result = await transformTo(format, [])(response);
              result.response.headers.delete("content-type");
              return result;
            },
          });
          for (const version of ["v4", "v5"]) await assertMiss(h, undeclared, version, {}, {}, "a page that does not say what it is");
        });
      }

      test(`caches of either format never read each other's pages, not even in one scope${where}`, async t => {
        const h = await setup(t, { frontCache });
        const instanceOf = (index, format, more) => h.instance(index, { representation: format, transform: transformTo(format), ...more });
        const apart = FORMATS.map((format, i) => instanceOf(i, format, { namespace: format }));
        for (const [i, one] of apart.entries()) await assertMiss(h, one, `v${i}`);
        for (const [i, one] of apart.entries()) assertPage(await assertHit(h, one, `v${i}`), FORMATS[i], "hit", `v${i}`);

        // The configuration mistake: they then take each other's place, which is a waste but nothing worse.
        const together = FORMATS.map((format, i) => instanceOf(i, format));
        await assertMiss(h, together[0], "both", {}, {}, "the first");
        for (const i of [1, 0, 1]) {
          assertPage(await assertMiss(h, together[i], "both", {}, {}, FORMATS[i]), FORMATS[i], "miss", "both");
          assertPage(await assertHit(h, together[i], "both"), FORMATS[i], "hit", "both");
          assert.deepEqual(together[i].failures.splice(0), [{ op: "getUrl", reason: "invalid_entry" }]);
        }
        const plain = h.instance(0, { transform: transformTo("html") });
        await assertMiss(h, plain, "both", {}, {}, "a cache of HTML alone does not take Markdown");
        assert.equal(plain.failures.splice(0).length, 1);
        assertPage(await assertHit(h, together[0], "both"), "html", "hit", "both", "HTML with actions names its format");
      });

      test(`a plain HTML page is for caches of HTML alone, which also take one that names its format${where}`, async t => {
        const h = await setup(t, { frontCache });
        const [plain, named] = [h.instance(0), h.instance(1, { representation: "html" })];
        await assertMiss(h, plain, "v1");
        await assertHit(h, plain, "v1");
        await assertMiss(h, named, "v2", {}, {}, "an entry that does not name its format");
        assert.deepEqual(named.failures.splice(0), [{ op: "getUrl", reason: "invalid_entry" }]);
        for (const instance of [named, plain]) assert.deepEqual((await assertHit(h, instance, "v2")).result.deliveredActions, []);
      });

      test(`a 304 that changes Link or X-Robots-Tag of a Markdown page has it made again${where}`, async t => {
        const h = await setup(t, { frontCache, representation: "markdown" });
        h.transform = transformTo("markdown");
        const one = h.instance();
        for (const [name, stored, answers] of [
          ["link", PRECONNECT, [PRECONNECT, '<https://other.example>; rel="preconnect"']],
          ["link", null, [PRECONNECT]],
          ["x-robots-tag", "noindex", ["none"]],
          ["x-robots-tag", null, ["noindex"]],
        ]) {
          for (const value of answers) {
            const target = { path: `/${name}-${stored === null}-${answers.indexOf(value)}` };
            const kept = stored !== null && name !== "link" ? { [name]: stored } : {}; // the transform has added to Link
            await assertMiss(h, one, "v1", {}, target, "", page("v1", { [name]: stored }));
            h.script(notModified("v1", kept));
            assertPage(await one.get(NO_CACHE, target), "markdown", "revalidated", "v1", "omitted, or the same");
            const before = h.calls.length;
            h.script(notModified("v1", { [name]: value }), page("v1", { [name]: value }));
            const got = await one.get(NO_CACHE, target);
            assertPage(got, "markdown", "miss", "v1", `${name}: ${value}`);
            assert.deepEqual(h.calls.slice(before), ['"v1"', null]);
            assert.ok((await assertHit(h, one, "v1", {}, target)).headers.get(name).startsWith(value));
          }
        }
      });

      test(`a 304 cannot take the protection from sniffing off a Markdown page${where}`, async t => {
        for (const format of FORMATS) {
          const h = await setup(t, { frontCache, representation: format });
          h.transform = transformTo(format);
          const one = h.instance();
          await assertMiss(h, one, "v1", {}, {}, "", page("v1", { "x-content-type-options": "nosniff" }));
          for (const [value, expected] of [["other", format === "markdown" ? "nosniff" : "other"], ["NoSniff", "NoSniff"]]) {
            h.script(notModified("v1", { "x-content-type-options": value, "content-type": "text/html" }));
            const got = await one.get(NO_CACHE);
            assert.deepEqual([got.status, got.headers.get("x-content-type-options"), got.headers.get("content-type")], ["revalidated", expected, TYPES[format]]);
            assert.equal((await assertHit(h, one, "v1")).headers.get("x-content-type-options"), expected);
          }
        }
      });

      test(`a reader who waited for another's fetch gets the page and its actions${where}`, async t => {
        for (const options of [{}, { representation: "markdown" }]) {
          const h = await setup(t, { frontCache, ...options });
          const format = options.representation ?? "html";
          h.transform = transformTo(format);
          const one = h.instance();
          const gate = deferred();
          h.script(gate.promise);
          const leader = one.get();
          await h.fetches(1);
          const waiter = one.get();
          h.script(page("other"));
          await one.get({}, { path: "/other" }); // by now the store has answered the waiter's lookup too
          gate.resolve(page("v1"));
          assertPage(await leader, format, "miss", "v1");
          assertPage(await waiter, format, "hit", "v1", "waited", { coalesced: true });
          assertPage(await assertHit(h, one, "v1"), format, "hit", "v1");
          assert.equal(one.cache.stats().coalesced, 1);
        }
      });

      test(`a page that misstates its actions is served without them, not stored, and replaces what was${where}`, async t => {
        for (const options of [{}, { representation: "markdown" }]) {
          const h = await setup(t, { frontCache, ...options });
          const format = options.representation ?? "html";
          const [good, bad] = [h.instance(0, { transform: transformTo(format) }), h.instance(1, { transform: transformTo(format, actionsIn(otherThan(format))) })];
          await assertMiss(h, good, "v1");
          h.clock.advance(1); // a store without an order of its own goes by the time
          h.script(page("v1"), page("v1"));
          for (const headers of [NO_CACHE, {}]) {
            const got = await bad.get(headers);
            assert.deepEqual([got.status, got.body, got.result.rewritten, got.result.deliveredActions], ["miss", "v1", true, []]);
          }
          assert.equal(bad.cache.stats().stored, 0);
          assertPage(await assertMiss(h, good, "v1"), format, "miss", "v1");
          assertPage(await assertHit(h, good, "v1"), format, "hit", "v1");
        }
      });
    }

    test("an entry whose format or actions somebody changed in the store is not used", async t => {
      for (const format of FORMATS) {
        const h = await setup(t, { representation: format });
        h.transform = transformTo(format);
        const [action] = actionsIn(format);
        for (const [label, change] of [
          ["the other format", () => ({ representation: otherThan(format) })],
          ["the other format, actions as well", () => ({ representation: otherThan(format), deliveredActions: actionsIn(otherThan(format)) })],
          ["no format", () => ({ representation: undefined })],
          ["an unknown format", () => ({ representation: "text" })],
          ["another type", ({ replayHeaders }) =>
            ({ replayHeaders: replayHeaders.map(([name, value]) => [name, name === "content-type" ? TYPES[otherThan(format)] : value]) })],
          ["no type", ({ replayHeaders }) => ({ replayHeaders: replayHeaders.filter(([name]) => name !== "content-type") })],
          ["two types", ({ replayHeaders }) => ({ replayHeaders: [...replayHeaders, ["content-type", TYPES[format]]] })],
          ["no list of actions", () => ({ deliveredActions: undefined })],
          ["actions in the other format", () => ({ deliveredActions: actionsIn(otherThan(format)) })],
          ["an action on another site", () => ({ deliveredActions: [{ ...action, endpoint: "https://b.example/api" }] })],
          ["an action with a query", () => ({ deliveredActions: [{ ...action, endpoint: "/api/check?email=a" }] })],
          ["the same action twice", () => ({ deliveredActions: [action, action] })],
          ["an action with something else in it", () => ({ deliveredActions: [{ ...action, reader: "somebody" }] })],
          ["version 1 with these fields", () => ({ formatVersion: 1 })],
          ["an unknown version", () => ({ formatVersion: 3 })],
        ]) {
          await h.instance().cache.clear();
          await assertMiss(h, h.instance(), "v1");
          const reader = h.instance(0, { store: tampered(h.stores[0], change) });
          await assertMiss(h, reader, "v2", {}, {}, label);
          assert.deepEqual([...new Set(reader.failures.splice(0).map(({ op, reason }) => `${op} ${reason}`))], ["getUrl invalid_entry"], label);
        }
        await assertHit(h, h.instance(0, { store: tampered(h.stores[0], () => ({})) }), "v2", {}, {}, "unchanged");
      }
    });

    test("only a cache in memory exports and imports pages", async t => {
      const h = await setup(t);
      const caches = [h.instance().cache];
      if (supportsCoherency) caches.push(h.instance(0, { frontCache: true }).cache);
      for (const [i, cache] of caches.entries()) {
        if (i === 0 && isMemoryCacheStore(h.stores[0])) {
          assert.equal(await cache.exportPreload(`${A}/pricing`), null);
          assert.equal((await cache.importPreload(null)).reason, "invalid_artifact");
          continue;
        }
        for (const ask of [() => cache.exportPreload(`${A}/pricing`), () => cache.exportPreload("nonsense"), () => cache.importPreload(null)]) {
          await assert.rejects(ask, { name: "TypeError", message: "marque: cache preload is only supported on in-memory caches" });
        }
      }
    });

    if (!supportsCoherency) return;

    // --- 9 to 11. Two instances --------------------------------------------------

    const PURGES = [
      ["invalidate()", cache => cache.invalidate(`${A}/pricing`)],
      ["invalidatePath()", cache => cache.invalidatePath("/pricing")],
      ["clear()", cache => cache.clear()],
    ];

    for (const frontCache of [false, true]) {
      const where = frontCache ? ", with a front cache" : "";

      for (const [label, purge] of PURGES) {
        test(`${label} by another instance while a page is fetched: served to its reader, not stored${where}`, async t => {
          const h = await setup(t, { frontCache });
          const [one, two] = [h.instance(0), h.instance(1)];
          const gate = deferred();
          h.script(gate.promise);
          const slow = one.get();
          await h.fetches(1);
          await purge(two.cache);
          gate.resolve(page("v1"));
          assert.equal((await slow).body, "v1");
          assert.equal(one.cache.stats().stored, 0);
          await assertMiss(h, one, "v2");
          for (const instance of [two, one]) await assertHit(h, instance, "v2");
        });

        test(`${label} by another instance while a 304 is on its way: the page is fetched in full${where}`, async t => {
          const h = await setup(t, { frontCache });
          const [one, two] = [h.instance(0), h.instance(1)];
          await assertMiss(h, one, "v1");
          h.clock.advance(60 * SECOND);
          const gate = deferred();
          h.script(gate.promise, page("v2"));
          const slow = one.get();
          await h.fetches(2);
          await purge(two.cache);
          gate.resolve(notModified("v1"));
          assert.deepEqual([(await slow).body, h.calls], ["v2", [null, '"v1"', null]]);
          assert.equal(one.cache.stats().revalidated, 0);
        });

        test(`${label} holds for the very next request on the other instance${where}`, async t => {
          const h = await setup(t, { frontCache });
          const [one, two] = [h.instance(0), h.instance(1)];
          await assertMiss(h, one, "v1");
          for (const instance of [one, two, one]) await assertHit(h, instance, "v1");
          await purge(two.cache);
          await assertMiss(h, one, "v2");
          await assertHit(h, two, "v2");
        });
      }

      test(`writes that arrive out of order: the later fetch wins${where}`, async t => {
        const h = await setup(t, { frontCache });
        const [one, two] = [h.instance(0), h.instance(1)];
        const gate = deferred();
        h.script(gate.promise, page("v2"));
        const slow = one.get();
        await h.fetches(1);
        assert.equal((await two.get()).body, "v2");
        gate.resolve(page("v1"));
        assert.equal((await slow).body, "v1");
        for (const instance of [one, two]) await assertHit(h, instance, "v2");
      });

      for (const [label, options, newer, isExpired] of [
        ["made room for another variant", { maxVariantsPerUrl: 1 }, {}, false],
        ["expired", {}, { "cache-control": "public, max-age=1", etag: null }, true],
      ]) {
        test(`a page that ${label} still keeps out older ones on their way${where}`, async t => {
          const h = await setup(t, { frontCache, ...options });
          const [one, two] = [h.instance(0), h.instance(1)];
          const gate = deferred();
          h.script(gate.promise);
          const slow = one.get(en);
          await h.fetches(1);
          h.script(page("en-new", { ...LANGUAGE, ...newer }));
          assert.equal((await two.get(en)).body, "en-new");
          h.script(page("fr", { ...LANGUAGE, "cache-control": "public, max-age=80" }));
          assert.equal((await two.get(fr)).body, "fr");
          if (isExpired) {
            h.clock.advance(2 * SECOND);
            await assertHit(h, two, "fr", fr); // a store may use this to remove what has expired
          }
          gate.resolve(page("en-old", LANGUAGE));
          assert.equal((await slow).body, "en-old");
          await assertHit(h, one, "fr", fr);
          for (const instance of [two, one]) {
            // Not stored, so that the second instance is asked the same question.
            await assertMiss(h, instance, "en-private", en, {}, "", page("en-private", { ...LANGUAGE, "cache-control": "private" }));
          }
        });
      }

      test(`a slow page is stored beside another variant that came in between${where}`, async t => {
        const h = await setup(t, { frontCache });
        const [one, two] = [h.instance(0), h.instance(1)];
        const gate = deferred();
        h.script(gate.promise);
        const slow = one.get(en);
        await h.fetches(1);
        h.script(page("fr", LANGUAGE));
        await two.get(fr);
        gate.resolve(page("en", LANGUAGE));
        assert.equal((await slow).body, "en");
        for (const instance of [one, two]) {
          await assertHit(h, instance, "en", en);
          await assertHit(h, instance, "fr", fr);
        }
      });

      test(`an answer that another instance did not store keeps older pages out, of its own variant only${where}`, async t => {
        const h = await setup(t, { frontCache });
        const [one, two] = [h.instance(0), h.instance(1)];
        const gates = [deferred(), deferred()];
        h.script(gates[0].promise);
        const slowEn = one.get(en);
        await h.fetches(1);
        h.script(gates[1].promise);
        const slowFr = one.get(fr);
        await h.fetches(2);
        h.script(page("en-2", LANGUAGE));
        assert.equal((await two.get({ ...en, ...NO_STORE })).body, "en-2");
        gates[0].resolve(page("en-1", LANGUAGE));
        gates[1].resolve(page("fr-1", LANGUAGE));
        assert.deepEqual([(await slowEn).body, (await slowFr).body], ["en-1", "fr-1"]);
        await assertHit(h, two, "fr-1", fr);
        await assertMiss(h, two, "en-2", en, {}, "", page("en-2", LANGUAGE));
      });

      test(`a 304 renews headers and lifetime for both instances${where}`, async t => {
        const h = await setup(t, { frontCache });
        const [one, two] = [h.instance(0), h.instance(1)];
        await assertMiss(h, one, "v1");
        await assertHit(h, two, "v1");
        h.clock.advance(60 * SECOND);
        h.script(notModified("v1", { "x-robots-tag": "noindex", "cache-control": "public, max-age=100" }));
        assert.equal((await two.get()).status, "revalidated");
        h.clock.advance(100 * SECOND - 1);
        for (const instance of [one, two]) assert.equal((await assertHit(h, instance, "v1")).headers.get("x-robots-tag"), "noindex");
      });

      test(`a page fetched again with the same ETag is not the one a 304 on its way confirms${where}`, async t => {
        const h = await setup(t, { frontCache });
        const [one, two] = [h.instance(0), h.instance(1)];
        h.script(page("v1", ZERO));
        await one.get();
        const gate = deferred();
        h.script(gate.promise);
        const slow = one.get();
        await h.fetches(2);
        h.script(page("again", { ...ZERO, etag: '"v1"' }));
        assert.equal((await two.get()).body, "again");
        h.script(page("v3"));
        gate.resolve(notModified("v1", ZERO));
        assert.equal((await slow).body, "v3");
        assert.deepEqual(h.calls, [null, '"v1"', '"v1"', null]);
      });

      for (const newerFirst of [true, false]) {
        test(`304s of two instances, newer first: ${newerFirst}: the later request's headers win${where}`, async t => {
          const h = await setup(t, { frontCache });
          const instances = [h.instance(0), h.instance(1)];
          h.script(page("v1", ZERO));
          await instances[0].get();
          const requests = [];
          for (const [i, value] of ["older", "newer"].entries()) {
            const gate = deferred();
            h.script(gate.promise);
            const result = instances[i].get();
            await h.fetches(2 + i);
            const own = { [`x-${i ? "frame-options" : "content-type-options"}`]: value };
            requests.push(async () => { gate.resolve(notModified("v1", { ...ZERO, "x-robots-tag": value, ...own })); return result; });
          }
          for (const finish of newerFirst ? requests.reverse() : requests) assert.equal((await finish()).status, "revalidated");
          assert.equal(h.calls.length, 3, "no further fetch");
          h.script(notModified("v1", ZERO));
          const { headers } = await instances[0].get();
          assert.equal(headers.get("x-robots-tag"), "newer");
          assert.equal(headers.get("x-frame-options"), "newer");
          if (!newerFirst) assert.equal(headers.get("x-content-type-options"), "older", "headers of the earlier one are kept");
        });
      }
    }

    test("many concurrent 304s on one instance need no further fetch", async t => {
      const h = await setup(t);
      const one = h.instance();
      h.script(page("v1", ZERO));
      await one.get();
      const gate = deferred();
      h.respond = async () => { await gate.promise; return notModified("v1", ZERO); };
      const pending = Array.from({ length: 12 }, () => one.get());
      await h.fetches(13);
      gate.resolve();
      for (const { status } of await Promise.all(pending)) assert.equal(status, "revalidated");
      assert.equal(h.calls.length, 13);
    });

    // --- 13. Front cache ---------------------------------------------------------

    describe("front cache", () => {
      /** Both instances have v1 in front of the shared store. */
      async function warm(t, isObserved = false) {
        const h = await setup(t, { frontCache: true });
        const [one, two] = [h.instance(0, {}, isObserved), h.instance(1)];
        await assertMiss(h, one, "v1");
        await assertHit(h, two, "v1");
        await assertHit(h, two, "v1");
        await assertHit(h, one, "v1");
        return { h, one, two };
      }

      test("a repeated hit asks the shared store only whether the copy is current", async t => {
        const { h, one, two } = await warm(t, true);
        assert.deepEqual([one.cache.stats().frontHits, two.cache.stats().frontHits], [1, 1], "the first read of the other instance came from the store");
        one.log.length = 0;
        await assertHit(h, one, "v1");
        assert.deepEqual(one.log, ["validate"]);
        assert.deepEqual([one.cache.stats().frontHits, one.cache.stats().hits], [2, 2]);
      });

      test("a new page or renewed headers from another instance show on the very next request", async t => {
        const { h, one, two } = await warm(t);
        h.script(page("v2"));
        await two.get(NO_CACHE);
        await assertHit(h, one, "v2");
        h.script(notModified("v2", { "x-robots-tag": "noindex" }));
        assert.equal((await two.get(NO_CACHE)).status, "revalidated");
        for (let i = 0; i < 2; i++) assert.equal((await assertHit(h, one, "v2")).headers.get("x-robots-tag"), "noindex");
      });

      test("a page another instance withdraws or outdates is not served from the front", async t => {
        for (const [headers, answer] of [[NO_CACHE, page("v2", { "cache-control": "private" })], [NO_STORE, page("v2")]]) {
          const { h, one, two } = await warm(t);
          h.script(answer);
          await two.get(headers);
          await assertMiss(h, one, "v3");
        }
      });

      test("while the shared store confirms a copy, a purge and a new page on the same instance: no one gets the old page after", async t => {
        const { h, one, two } = await warm(t);
        h.respond = () => page("v2");
        for (let round = 0; round < 20; round++) {
          const during = [one.get(), one.get()];
          await one.cache.invalidate(`${A}/pricing`);
          const after = [one.get(), two.get(), one.get(NO_CACHE), one.get()];
          await Promise.all(during);
          for (const { body } of await Promise.all(after)) assert.equal(body, "v2");
        }
        for (const instance of [one, two]) await assertHit(h, instance, "v2");
      });

      test("copies expire with the page, and variants stay apart", async t => {
        const h = await setup(t, { frontCache: true });
        const [one, two] = [h.instance(0), h.instance(1)];
        h.script(page("en", { ...LANGUAGE, etag: null }), page("fr", { ...LANGUAGE, etag: null }));
        await one.get(en);
        await one.get(fr);
        for (let i = 0; i < 2; i++) {
          for (const instance of [one, two]) for (const headers of [en, fr]) await assertHit(h, instance, headers["accept-language"], headers);
        }
        h.clock.advance(60 * SECOND);
        for (const headers of [en, fr]) await assertMiss(h, two, "new", headers, {}, "", page("new", LANGUAGE));
      });

      test("a page that is gone from the shared store is not served from the front, nor put back by it", async t => {
        const scope = { namespace: "default", version: "1" };
        const [url, pathname] = [`${A}/pricing`, "/pricing"];
        const { h, one, two } = await warm(t);
        const [store] = h.stores;
        const stored = async () => (await store.getUrl(url, { scope, pathname, nowMs: h.clock() })).entries;
        const [{ variantKey }] = await stored();
        if (typeof store.deleteEntry === "function") await store.deleteEntry(url, variantKey, { scope });
        else await store.invalidateUrl(url, { scope, pathname });
        for (const instance of [one, two]) {
          await assertMiss(h, instance, "mine", {}, {}, "", page("mine", { "cache-control": "private" }));
          assert.equal((await stored()).length, 0, "the front never writes to the shared store");
        }
        await assertMiss(h, one, "v2", {}, {}, "", page("v2", { etag: null }));
        for (let i = 0; i < 2; i++) for (const instance of [one, two]) await assertHit(h, instance, "v2");
        h.clock.advance(60 * SECOND);
        for (const instance of [one, two]) await assertMiss(h, instance, "mine", {}, {}, "expired there too", page("mine", { "cache-control": "private" }));
      });

      test("the front is bounded, and what it lets go still comes from the shared store", async t => {
        const h = await setup(t, { frontCache: { maxEntries: 1 } });
        const one = h.instance();
        h.respond = (_, url) => page(url);
        const targets = ["/p0", "/p1", "/p2"].map(path => ({ path }));
        for (const target of targets) await one.get({}, target);
        for (const target of targets) await assertHit(h, one, A + target.path, {}, target);
        assert.equal(one.cache.stats().frontHits, 0);
        await assertHit(h, one, `${A}/p2`, {}, targets[2]);
        assert.equal(one.cache.stats().frontHits, 1);
      });
    });
  });
}
