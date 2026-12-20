// Cross-adapter acceptance suite for the Kestrel sample site.
//
//   import { registerAcceptanceSuite } from "../integration/acceptance/harness.mjs";
//   import { ENROLLED_PATHS } from "../integration/site/origin.mjs";
//   import { createHandleRequest } from "../adapters/cloudflare/index.mjs";
//
//   registerAcceptanceSuite({
//     name: "cloudflare",
//     createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream }),
//   });
//
// createHandler(upstream) returns (request) => Promise<Response>, or a promise of
// one (for adapters that prepare work up front, such as building variants). The adapter
// fetches the page from `upstream` and decides what to send back. The suite passes
// the offline Kestrel origin, or a shared HTTP cache in front of it. Configure the
// adapter with ENROLLED_PATHS. An adapter that cannot take an upstream may pass
// `handleRequest` instead; the cache scenario is then skipped.
//
// Pass `core` (core/index.mjs, or any module with isReader, shouldOptimize, optimize and
// optimizeHtml) to also check the contract directly.
// Pass checkUpstreamResponses: false to leave out the tests that feed edited origin responses
// (INELIGIBLE_RESPONSES, EXTRA_CACHE_HEADERS) through createHandler; they are omitted, not skipped.
// Pass prebuilt: true for adapters that serve readers a variant built ahead of time
// (static). Readers then never reach `upstream`, so the upstream-cache sequences skip
// the exact hit/miss counts and accept more than one (clean) shared entry, e.g. when the
// build read differs in Accept-Encoding. Every content check still runs: browsers get the origin
// bytes and are shareable, readers get optimized HTML and are not, and the shared
// entry for the path is only ever the origin HTML.

import assert from "node:assert/strict";
import * as nodeTest from "node:test";
import {
  CACHE_SEQUENCES, ENROLLED_PAGES, EXCLUDED_ROUTES, EXTRA_CACHE_HEADERS, FRAMEWORK_REQUEST_HEADERS, INELIGIBLE_REQUESTS,
  INELIGIBLE_RESPONSES, NON_READER_USER_AGENTS, STALE_HEADERS, USER_AGENTS,
} from "../fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../site/origin.mjs";
import { createSharedCache, isSharedCacheable } from "../test-helpers/shared-cache.mjs";

const READER_UA = USER_AGENTS.readers["ChatGPT-User"];
const BROWSER_UA = USER_AGENTS.browsers.Chrome;

export function makeRequest({ path, ua, method = "GET", headers = {}, body }) {
  const h = new Headers({ "accept-encoding": "gzip, br", ...headers });
  if (ua !== undefined) h.set("user-agent", ua);
  return new Request(ORIGIN_URL + path, { method, headers: h, body });
}

async function snapshot(response, ignoreHeaders = []) {
  const skip = new Set(ignoreHeaders.map((h) => h.toLowerCase()));
  return {
    status: response.status,
    headers: [...response.headers].filter(([name]) => !skip.has(name)),
    body: response.body ? Buffer.from(await response.arrayBuffer()).toString("base64") : null,
  };
}

// Byte-for-byte equal to what the origin sends for the same request.
export async function assertPassthrough(response, spec, ignoreHeaders) {
  const expected = await fetchOrigin(makeRequest(spec));
  assert.deepEqual(await snapshot(response, ignoreHeaders), await snapshot(expected, ignoreHeaders));
}

function jsonLdBlocks(html) {
  return [...html.matchAll(/<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => JSON.parse(m[1]));
}

// A copy of the /pricing origin response, edited per an INELIGIBLE_RESPONSES entry.
export async function buildIneligibleResponse(c) {
  const origin = await fetchOrigin(makeRequest({ path: "/pricing" }));
  const headers = new Headers(origin.headers);
  for (const n of c.remove || []) headers.delete(n);
  for (const [n, v] of Object.entries(c.set || {})) headers.set(n, v);
  return new Response(await origin.text(), { status: c.status ?? 200, headers });
}

// An upstream that answers like `upstream` but adds EXTRA_CACHE_HEADERS to every response.
export function withExtraCacheHeaders(upstream = fetchOrigin) {
  return async (request) => {
    const response = await upstream(request);
    const headers = new Headers(response.headers);
    for (const [n, v] of Object.entries(EXTRA_CACHE_HEADERS)) headers.set(n, v);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}

function assertExtraCacheHeaders(response, present) {
  for (const [n, v] of Object.entries(EXTRA_CACHE_HEADERS)) {
    if (present) assert.equal(response.headers.get(n), v, `browser keeps ${n}`);
    else assert.equal(response.headers.has(n), false, `reader drops ${n}`);
  }
}

export async function assertOptimized(response, path) {
  const page = ENROLLED_PAGES[path];
  const original = await (await fetchOrigin(makeRequest({ path }))).text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /^text\/html\b/i);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.match(response.headers.get("vary") || "", /\buser-agent\b/i);
  for (const name of STALE_HEADERS) assert.equal(response.headers.has(name), false, `stale header ${name}`);

  const html = await response.text();
  assert.ok(html.length < original.length, "optimized HTML is smaller");
  for (const text of [page.title, page.canonical, ...page.facts, ...page.planLimits, ...page.links]) {
    assert.ok(original.includes(text), `fixture sanity: origin has ${text}`);
    assert.ok(html.includes(text), `kept: ${text}`);
  }
  for (const text of page.bloat) {
    assert.ok(original.includes(text), `fixture sanity: origin has ${text}`);
    assert.ok(!html.includes(text), `removed: ${text}`);
  }
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /<link\b[^>]*rel=["']?(stylesheet|preload|modulepreload)/i);
  for (const [, attrs] of html.matchAll(/<script\b([^>]*)>/gi)) {
    assert.match(attrs, /type=["']?application\/ld\+json/i, "only JSON-LD scripts remain");
  }
  assert.equal((html.match(/<tr\b/gi) || []).length, page.tableRows);
  assert.deepEqual(jsonLdBlocks(html), [page.jsonLd]);
}

export function registerAcceptanceSuite({
  name, createHandler, handleRequest, core, ignoreHeaders = [], checkUpstreamResponses = true,
  prebuilt = false, describe = nodeTest.describe, test = nodeTest.test,
}) {
  assert.ok(createHandler || handleRequest, "pass createHandler(upstream) or handleRequest");
  // createHandler may be async; resolve lazily inside tests, and once for the default origin.
  const handlerFor = async (upstream) => createHandler(upstream);
  let defaultHandler;
  const handle = async (request) => {
    defaultHandler ??= handleRequest ? Promise.resolve(handleRequest) : handlerFor(fetchOrigin);
    return (await defaultHandler)(request);
  };
  const run = (spec) => handle(makeRequest(spec));

  describe(`${name}: Kestrel acceptance`, () => {
    describe("AI readers get compact HTML on enrolled pages", () => {
      for (const path of ENROLLED_PATHS) {
        for (const [label, ua] of Object.entries(USER_AGENTS.readers)) {
          test(`${label} ${path}`, async () => assertOptimized(await run({ path, ua }), path));
        }
      }
      // A bare trailing "?" carries no parameters: core sees url.search === "".
      test("bare trailing ? (/pricing?) is still optimized", async () => {
        const request = makeRequest({ path: "/pricing?", ua: READER_UA });
        assert.ok(request.url.endsWith("/pricing?"), "fixture sanity: the request keeps its bare ?");
        await assertOptimized(await handle(request), "/pricing");
      });
    });

    describe("everyone else gets the origin response untouched", () => {
      for (const path of ENROLLED_PATHS) {
        for (const [label, ua] of Object.entries(NON_READER_USER_AGENTS)) {
          test(`${label || "empty UA"} ${path}`, async () =>
            assertPassthrough(await run({ path, ua }), { path, ua }, ignoreHeaders));
        }
      }
      test("/pricing?plan=team (query string) for a reader", async () => {
        const spec = { path: "/pricing?plan=team", ua: READER_UA };
        await assertPassthrough(await run(spec), spec, ignoreHeaders);
      });
      test("no User-Agent header /pricing", async () =>
        assertPassthrough(await run({ path: "/pricing" }), { path: "/pricing" }, ignoreHeaders));
    });

    describe("ineligible reader requests pass through", () => {
      for (const c of INELIGIBLE_REQUESTS) {
        test(c.id, async () => {
          const spec = { ...c, ua: READER_UA };
          await assertPassthrough(await run(spec), spec, ignoreHeaders);
        });
      }
    });

    describe("framework subrequests pass through for readers", () => {
      for (const name of FRAMEWORK_REQUEST_HEADERS) {
        test(name, async () => {
          const spec = { path: "/pricing", ua: READER_UA, headers: { [name]: "1" } };
          await assertPassthrough(await run(spec), spec, ignoreHeaders);
        });
      }
    });

    describe("excluded routes pass through for readers", () => {
      for (const route of EXCLUDED_ROUTES) {
        test(`${route.path} (${route.why})`, async () => {
          const spec = { path: route.path, ua: READER_UA };
          const response = await run(spec);
          const copy = response.clone();
          await assertPassthrough(response, spec, ignoreHeaders);
          if (route.status) assert.equal(copy.status, route.status);
          if (route.location) assert.equal(copy.headers.get("location"), route.location);
          if (route.cacheControl) assert.equal(copy.headers.get("cache-control"), route.cacheControl);
          if (route.setCookie) assert.ok(copy.headers.has("set-cookie"));
          const html = await copy.text();
          for (const text of route.contains || []) assert.ok(html.includes(text), `kept: ${text}`);
        });
      }
    });

    describe("shared cache: alternating browsers and readers", () => {
      for (const seq of CACHE_SEQUENCES) {
        test(seq.visitors.join(" -> "), { skip: !createHandler && "adapter has no upstream hook" }, async () => {
          const cache = createSharedCache(fetchOrigin);
          const viaCache = await handlerFor(cache.fetch);
          const original = await (await fetchOrigin(makeRequest({ path: seq.path }))).text();

          for (const visitor of seq.visitors) {
            const ua = visitor === "reader" ? READER_UA : BROWSER_UA;
            const response = await viaCache(makeRequest({ path: seq.path, ua }));
            if (visitor === "reader") {
              assert.equal(isSharedCacheable(response), false, "reader response is never shareable");
              await assertOptimized(response, seq.path);
            } else {
              assert.equal(isSharedCacheable(response), true);
              const html = await response.text();
              assert.equal(html, original, "browser gets the original bytes");
              assert.match(html, /<style\b/);
              assert.match(html, /<script src=/);
            }
            const stored = cache.stored(ORIGIN_URL + seq.path);
            // A prebuilt adapter's build read may carry different Vary'd headers than a
            // visitor, leaving a second (equally clean) origin entry. Every entry must
            // still be the origin HTML.
            if (prebuilt) assert.ok(stored.length >= 1, "at least one shared entry");
            else assert.equal(stored.length, 1, "one shared entry");
            for (const entry of stored) {
              assert.equal(entry.text, original, "shared entry is still the origin HTML");
              assert.match(entry.headers.get("cache-control"), /\bpublic\b/);
            }
          }
          // Prebuilt adapters read every enrolled page while building and serve readers
          // without touching upstream, so request counts differ; the content checks above
          // are what prove the cache was never poisoned.
          if (!prebuilt) {
            assert.equal(cache.stats.misses, 1, "origin fetched once; every later visitor shared it");
            assert.equal(cache.stats.hits, seq.visitors.length - 1);
          }
        });
      }
    });

    // A shared cache in front of the adapter. Only reader -> browser is meaningful here:
    // the origin varies on Accept-Encoding alone, so a reader arriving after a stored
    // browser copy would be served that copy (safe, but unoptimized).
    test("front shared cache: reader -> browser is not poisoned", async () => {
      const frontCache = createSharedCache(handle);
      const url = ORIGIN_URL + "/pricing";
      const original = await (await fetchOrigin(makeRequest({ path: "/pricing" }))).text();

      await assertOptimized(await frontCache.fetch(makeRequest({ path: "/pricing", ua: READER_UA })), "/pricing");
      assert.equal(frontCache.stored(url).length, 0, "reader response is never stored downstream");

      const html = await (await frontCache.fetch(makeRequest({ path: "/pricing", ua: BROWSER_UA }))).text();
      assert.equal(frontCache.stats.hits, 0, "browser missed the cache");
      assert.equal(html, original, "browser gets the original bytes");
      const stored = frontCache.stored(url);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].text, original, "front cache holds the origin HTML");
    });

    if (createHandler && checkUpstreamResponses) {
      describe("ineligible origin responses pass through the adapter", () => {
        for (const c of INELIGIBLE_RESPONSES) {
          test(c.id, async () => {
            const viaUpstream = await handlerFor(() => buildIneligibleResponse(c));
            const result = await viaUpstream(makeRequest({ path: "/pricing", ua: READER_UA }));
            assert.deepEqual(await snapshot(result, ignoreHeaders), await snapshot(await buildIneligibleResponse(c), ignoreHeaders));
          });
        }
      });

      test("extra CDN cache headers: readers lose every one, browsers keep them", async () => {
        const upstream = withExtraCacheHeaders(fetchOrigin);
        const viaUpstream = await handlerFor(upstream);
        for (const path of ENROLLED_PATHS) {
          const reader = await viaUpstream(makeRequest({ path, ua: READER_UA }));
          assertExtraCacheHeaders(reader, false);
          await assertOptimized(reader, path);

          const spec = { path, ua: BROWSER_UA };
          const browser = await viaUpstream(makeRequest(spec));
          assertExtraCacheHeaders(browser, true);
          assert.deepEqual(await snapshot(browser, ignoreHeaders), await snapshot(await upstream(makeRequest(spec)), ignoreHeaders));
        }
      });
    }

    if (core) registerContractChecks({ core, describe, test });
  });
}

function registerContractChecks({ core, describe, test }) {
  const { isReader, shouldOptimize, optimize, optimizeHtml, UNSAFE_REQUEST_HEADERS } = core;
  const paths = ENROLLED_PATHS;

  describe("core contract", () => {
    test("isReader matches readers only", () => {
      for (const [label, ua] of Object.entries(USER_AGENTS.readers)) assert.equal(isReader(ua), true, label);
      for (const [label, ua] of Object.entries(NON_READER_USER_AGENTS)) assert.equal(isReader(ua), false, label || "empty");
    });

    test("shouldOptimize gates on the request", () => {
      assert.equal(shouldOptimize(makeRequest({ path: "/pricing", ua: READER_UA }), paths), true);
      assert.equal(shouldOptimize(makeRequest({ path: "/pricing", ua: BROWSER_UA }), paths), false);
      for (const c of INELIGIBLE_REQUESTS) {
        assert.equal(shouldOptimize(makeRequest({ ...c, ua: READER_UA }), paths), false, c.id);
      }
      for (const route of EXCLUDED_ROUTES) {
        assert.equal(shouldOptimize(makeRequest({ path: route.path, ua: READER_UA }), paths), false, route.path);
      }
    });

    test("shouldOptimize rejects every FRAMEWORK_REQUEST_HEADERS entry, and core lists them all", () => {
      for (const name of FRAMEWORK_REQUEST_HEADERS) {
        assert.ok(UNSAFE_REQUEST_HEADERS.includes(name), `${name} is in UNSAFE_REQUEST_HEADERS`);
        const request = makeRequest({ path: "/pricing", ua: READER_UA, headers: { [name]: "1" } });
        assert.equal(shouldOptimize(request, paths), false, name);
      }
    });

    test("shouldOptimize: bare ? counts as no query; parameters do not", () => {
      assert.equal(shouldOptimize(makeRequest({ path: "/pricing?", ua: READER_UA }), paths), true);
      assert.equal(shouldOptimize(makeRequest({ path: "/pricing?plan=team", ua: READER_UA }), paths), false);
    });

    test("UNSAFE_REQUEST_HEADERS is exported lowercase and each one disables the rewrite", () => {
      assert.ok(Array.isArray(UNSAFE_REQUEST_HEADERS) && UNSAFE_REQUEST_HEADERS.length > 0, "exported as a non-empty array");
      for (const name of UNSAFE_REQUEST_HEADERS) {
        assert.equal(name, name.toLowerCase(), `${name} is lowercase`);
        const request = makeRequest({ path: "/pricing", ua: READER_UA, headers: { [name]: "1" } });
        assert.equal(shouldOptimize(request, paths), false, name);
      }
    });

    test("optimize returns the same Response when untouched and a new one when rewritten", async () => {
      const browserResponse = await fetchOrigin(makeRequest({ path: "/pricing" }));
      assert.equal(await optimize(makeRequest({ path: "/pricing", ua: BROWSER_UA }), browserResponse, paths), browserResponse);
      const excluded = await fetchOrigin(makeRequest({ path: "/app" }));
      assert.equal(await optimize(makeRequest({ path: "/app", ua: READER_UA }), excluded, paths), excluded);
      const ineligible = await buildIneligibleResponse(INELIGIBLE_RESPONSES[0]);
      assert.equal(await optimize(makeRequest({ path: "/pricing", ua: READER_UA }), ineligible, paths), ineligible);
      const original = await fetchOrigin(makeRequest({ path: "/pricing" }));
      const rewritten = await optimize(makeRequest({ path: "/pricing", ua: READER_UA }), original, paths);
      assert.notEqual(rewritten, original);
      await assertOptimized(rewritten, "/pricing");
    });

    test("optimize strips extra CDN cache headers for readers, keeps them for browsers", async () => {
      const upstream = withExtraCacheHeaders(fetchOrigin);
      for (const path of paths) {
        const reader = await optimize(makeRequest({ path, ua: READER_UA }), await upstream(makeRequest({ path })), paths);
        assertExtraCacheHeaders(reader, false);
        await assertOptimized(reader, path);
        const original = await upstream(makeRequest({ path }));
        const browser = await optimize(makeRequest({ path, ua: BROWSER_UA }), original, paths);
        assert.equal(browser, original);
        assertExtraCacheHeaders(browser, true);
      }
    });

    describe("optimize leaves ineligible responses alone", () => {
      for (const c of INELIGIBLE_RESPONSES) {
        test(c.id, async () => {
          const request = makeRequest({ path: "/pricing", ua: READER_UA });
          const response = await buildIneligibleResponse(c);
          const result = await optimize(request, response, paths);
          assert.equal(result, response, "the same Response object, unread");
          assert.deepEqual(await snapshot(result), await snapshot(await buildIneligibleResponse(c)));
        });
      }
    });

    test("optimizeHtml keeps facts and drops bloat", async () => {
      for (const path of ENROLLED_PATHS) {
        const page = ENROLLED_PAGES[path];
        const html = optimizeHtml(await (await fetchOrigin(makeRequest({ path }))).text());
        for (const text of [page.title, page.canonical, ...page.facts, ...page.planLimits, ...page.links]) {
          assert.ok(html.includes(text), `${path} kept: ${text}`);
        }
        for (const text of page.bloat) assert.ok(!html.includes(text), `${path} removed: ${text}`);
        assert.deepEqual(jsonLdBlocks(html), [page.jsonLd]);
      }
    });
  });
}
