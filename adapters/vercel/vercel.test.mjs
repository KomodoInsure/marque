// Vercel / Next.js adapter: shared Kestrel acceptance suite plus Vercel-specific
// routing, loop, credential and install-path checks. Offline; real core.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { gzipSync } from "node:zlib";

import { parseEventLine, validateEvent } from "../../analytics/index.mjs";
import { aggregateStream } from "../../cli/report.mjs";
import * as core from "../../core/index.mjs";
import { htmlToMarkdown } from "../../core/markdown.mjs";
import { mergeRobotsTag as coreMergeRobotsTag } from "../../core/optimize.mjs";
import {
  assertOptimized, assertPassthrough, makeRequest, registerAcceptanceSuite,
} from "../../integration/acceptance/harness.mjs";
import { NON_READER_USER_AGENTS, USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import { ACCOUNT_HTML, PRICING_HTML } from "../../integration/site/pages.mjs";
import { createMemoryCacheStore } from "./cache.mjs";
import { CONDITIONAL_REQUEST_HEADERS, hasConditionalHeader, mergeRobotsTag } from "./contracts.mjs";
import {
  BYPASS_HEADER, FRAMEWORK_HEADERS, createCompactHtmlCache, createHandleRequest, createHandler, createMiddleware, marqueHeaders, marqueRewrites,
  matchRewrite,
} from "./index.mjs";
import { CACHE_STATUS_HEADERS, INTERNAL_ROUTING_HEADERS } from "./handler.mjs";
import * as runtimeModule from "./prebuilt-runtime.mjs";
import {
  HANDLER_ONLY_HEADERS, MISSING_HEADERS, READER_TOKENS, READER_UA_VALUE, ROOT_SEGMENT, VERCEL_MAX_MISSING,
  buildMarkdownResponseHeaders, compileHasValue, conditionsMatch,
} from "./rewrites.mjs";

const READER_UA = USER_AGENTS.readers["Claude-User"];
const BROWSER_UA = USER_AGENTS.browsers.Chrome;

registerAcceptanceSuite({
  name: "vercel",
  createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream }),
  core,
});

// Records every request that reaches the app/cache layer behind Vercel routing.
function spy(respond = fetchOrigin) {
  const calls = [];
  const fn = async (request) => {
    calls.push(request);
    return respond(request);
  };
  fn.calls = calls;
  return fn;
}

// The Kestrel /pricing origin response plus a stale Vercel CDN lifetime.
async function pricingWithVercelCdn(request) {
  const origin = await fetchOrigin(request);
  const headers = new Headers(origin.headers);
  headers.set("vercel-cdn-cache-control", "max-age=3600");
  return new Response(origin.body, { status: origin.status, headers });
}

const handlerRequest = (path, headers = {}, method = "GET") =>
  new Request(ORIGIN_URL + path, { method, headers: { "user-agent": READER_UA, "accept-encoding": "gzip, br", ...headers } });

// Independent copies (not imported from the adapter or core) so a silent change
// to either list is caught here.
const CREDENTIAL_HEADERS = Object.freeze([
  "cookie", "authorization", "proxy-authorization", "poppy-session",
  "cf-access-jwt-assertion", "cf-access-client-id", "cf-access-client-secret",
]);
const PREVIEW_HEADERS = Object.freeze([
  "x-vercel-protection-bypass", "x-vercel-set-bypass-cookie", "x-prerender-revalidate",
  "x-prerender-revalidate-if-generated", "x-draft-mode", "x-preview", "x-preview-token",
]);
const EXPECTED_FRAMEWORK_HEADERS = Object.freeze([
  "rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch",
  "next-action", "x-nextjs-data", "x-middleware-subrequest",
]);

// Independent copies of the 16-item rule (Vercel's hasSchema maxItems) and of
// the 8 core-unsafe headers that only the handler + core enforce.
const EXPECTED_MISSING = Object.freeze([
  "x-marque-bypass", "cookie", "authorization", "proxy-authorization", "poppy-session",
  "x-vercel-protection-bypass", "x-vercel-set-bypass-cookie", "x-prerender-revalidate",
  "x-draft-mode", "x-preview", "x-preview-token", "rsc", "next-router-state-tree",
  "next-router-prefetch", "next-router-segment-prefetch", "next-action",
]);
const EXPECTED_HANDLER_ONLY = Object.freeze([
  "range", "if-range", "x-prerender-revalidate-if-generated", "cf-access-jwt-assertion",
  "cf-access-client-id", "cf-access-client-secret", "x-nextjs-data", "x-middleware-subrequest",
]);

const SECRET_HEADERS = {
  cookie: "kestrel_session=abc",
  authorization: "Bearer test-token",
  "proxy-authorization": "Basic dGVzdDp0ZXN0",
  "poppy-session": "poppy-123",
  "cf-access-jwt-assertion": "jwt",
  "cf-access-client-id": "id",
  "cf-access-client-secret": "secret",
  "x-vercel-protection-bypass": "bypass-secret",
  "x-vercel-set-bypass-cookie": "true",
  "x-prerender-revalidate": "rev-secret",
  "x-prerender-revalidate-if-generated": "1",
  "x-draft-mode": "1",
  "x-preview": "1",
  "x-preview-token": "preview-secret",
};
const FRAMEWORK_VALUES = {
  rsc: "1",
  "next-router-prefetch": "1",
  "next-router-state-tree": "%5B%22%22%5D",
  "next-router-segment-prefetch": "/_tree",
  "next-action": "abc123",
  "x-nextjs-data": "1",
  "x-middleware-subrequest": "middleware",
};

describe("vercel: rewrite rules", () => {
  test("vercel.json rewrites equal marqueRewrites(ENROLLED_PATHS) verbatim", async () => {
    const json = JSON.parse(await readFile(new URL("./vercel.json", import.meta.url), "utf8"));
    assert.deepEqual(json.rewrites, marqueRewrites(ENROLLED_PATHS));
  });

  test("one exact rule per enrolled path, no wildcards", () => {
    const rules = marqueRewrites(ENROLLED_PATHS);
    assert.deepEqual(rules.map((r) => r.source), ENROLLED_PATHS);
    assert.deepEqual(rules.map((r) => r.destination), ENROLLED_PATHS.map((p) => "/api/marque" + p));
    for (const r of rules) assert.doesNotMatch(r.source + r.destination, /[:*()?+]/);
    assert.deepEqual(marqueRewrites(["/pricing"], { prefix: "/_m" })[0].destination, "/_m/pricing");
    for (const bad of ["/pricing/:slug*", "/docs/(.*)", "pricing", "//evil", "/a/../b", "/p?x=1", "/a%2fb"]) {
      assert.throws(() => marqueRewrites([bad]), TypeError, bad);
    }
  });

  test("missing clause: exactly the 16 priority headers (Vercel hasSchema maxItems 16), all from core", () => {
    const keys = marqueRewrites(["/pricing"])[0].missing.map((m) => m.key);
    assert.equal(VERCEL_MAX_MISSING, 16);
    assert.ok(MISSING_HEADERS.length <= 16, `MISSING_HEADERS has ${MISSING_HEADERS.length} items`);
    assert.equal(keys.length, 16);
    assert.deepEqual(keys, [...EXPECTED_MISSING]);
    assert.deepEqual(keys, [...MISSING_HEADERS]);
    assert.equal(keys[0], BYPASS_HEADER);
    for (const h of keys.slice(1)) assert.ok(core.UNSAFE_REQUEST_HEADERS.includes(h), `${h} not in core.UNSAFE_REQUEST_HEADERS`);
    assert.equal(new Set(keys).size, keys.length, "no duplicates");
    for (const k of keys) assert.equal(k, k.toLowerCase());
    // The rule plus the handler-only list cover core's list exactly, once each.
    assert.deepEqual([...HANDLER_ONLY_HEADERS], [...EXPECTED_HANDLER_ONLY]);
    assert.deepEqual([...keys.slice(1), ...HANDLER_ONLY_HEADERS].sort(), [...core.UNSAFE_REQUEST_HEADERS].sort());
    for (const rule of marqueRewrites(["/", "/pricing", "/guides/migration"])) {
      assert.ok(rule.missing.length <= 16 && rule.has.length <= 16, rule.source);
    }
  });

  test("user-agent clause agrees with core.isReader", () => {
    const rules = marqueRewrites(["/pricing"]);
    const extra = [
      "claude-user", "CLAUDE-USER/2", "x (Claude-User)", "a;Perplexity-User", "ChatGPT-User;", "ChatGPT-User/",
      "foo-ChatGPT-User", "ChatGPT-User-beta", "ChatGPT-Users", "Claude-User_", "xClaude-User", "\tClaude-User\t",
    ];
    const all = [...Object.values(USER_AGENTS.readers), ...Object.values(NON_READER_USER_AGENTS), ...extra];
    for (const ua of all) {
      const hit = matchRewrite(rules, makeRequest({ path: "/pricing", ua })) !== null;
      assert.equal(hit, core.isReader(ua), JSON.stringify(ua));
    }
    assert.equal(matchRewrite(rules, makeRequest({ path: "/pricing" })), null, "no user-agent");
  });

  test("readers match; query is carried to the destination; variants do not match", () => {
    const rules = marqueRewrites(ENROLLED_PATHS);
    assert.equal(matchRewrite(rules, makeRequest({ path: "/pricing", ua: READER_UA })).url, ORIGIN_URL + "/api/marque/pricing");
    assert.equal(matchRewrite(rules, makeRequest({ path: "/pricing?a=1", ua: READER_UA })).url, ORIGIN_URL + "/api/marque/pricing?a=1");
    for (const path of ["/pricing/", "/PRICING", "/app", "/pricing-estimator", "/account", "/api/marque/pricing"]) {
      assert.equal(matchRewrite(rules, makeRequest({ path, ua: READER_UA })), null, path);
    }
  });

  test("the 16 rule headers never trigger the rewrite; the 8 handler-only headers do (handler passes them through)", () => {
    const rules = marqueRewrites(ENROLLED_PATHS);
    const values = { ...SECRET_HEADERS, ...FRAMEWORK_VALUES, range: "bytes=0-9", "if-range": '"x"', [BYPASS_HEADER]: "1" };
    for (const name of EXPECTED_MISSING) {
      assert.equal(matchRewrite(rules, makeRequest({ path: "/pricing", ua: READER_UA, headers: { [name]: values[name] } })), null, name);
    }
    for (const name of EXPECTED_HANDLER_ONLY) {
      const hit = matchRewrite(rules, makeRequest({ path: "/pricing", ua: READER_UA, headers: { [name]: values[name] } }));
      assert.equal(hit?.url, ORIGIN_URL + "/api/marque/pricing", name);
    }
  });
});

describe("vercel: install path, same Kestrel /pricing source", () => {
  test("app-render upstream: beforeFiles rewrite → handler → bypass self-fetch → optimized", async () => {
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    const response = await route(makeRequest({ path: "/pricing", ua: READER_UA }));
    await assertOptimized(response, "/pricing");

    assert.equal(upstream.calls.length, 1, "exactly one self-fetch reached the app");
    const sub = upstream.calls[0];
    assert.equal(sub.url, ORIGIN_URL + "/pricing", "self-fetch targets the original page, not the handler");
    assert.equal(sub.headers.get(BYPASS_HEADER), "1");
    assert.equal(sub.cache, "no-store");
    assert.equal(sub.headers.get("user-agent"), READER_UA);
  });

  test("browser on the same route goes straight to the app, untouched", async () => {
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    const spec = { path: "/pricing", ua: BROWSER_UA };
    await assertPassthrough(await route(makeRequest(spec)), spec);
    assert.equal(upstream.calls.length, 1);
    assert.equal(upstream.calls[0].headers.has(BYPASS_HEADER), false);
  });

  test("loadPage static file (os.tmpdir) yields the same optimized bytes with zero self-fetch", async () => {
    const dir = await mkdtemp(join(tmpdir(), "marque-vercel-"));
    try {
      const source = await (await fetchOrigin(makeRequest({ path: "/pricing" }))).text();
      await writeFile(join(dir, "pricing.html"), source);
      const originHeaders = (await pricingWithVercelCdn(makeRequest({ path: "/pricing" }))).headers;
      const loaded = [];
      const loadPage = async (path, request) => {
        loaded.push([path, request.url]);
        if (path !== "/pricing") return null;
        return new Response(await readFile(join(dir, "pricing.html")), { status: 200, headers: originHeaders });
      };

      const upstream = spy();
      const viaFile = createHandleRequest({ paths: ENROLLED_PATHS, upstream, loadPage });
      const fileResponse = await viaFile(makeRequest({ path: "/pricing", ua: READER_UA }));
      assert.equal(upstream.calls.length, 0, "no self-fetch when the static file is available");
      assert.deepEqual(loaded, [["/pricing", ORIGIN_URL + "/pricing"]]);
      assert.equal(fileResponse.headers.has("vercel-cdn-cache-control"), false);
      const fileHtml = await fileResponse.clone().text();
      await assertOptimized(fileResponse, "/pricing");

      const viaApp = createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
      const appHtml = await (await viaApp(makeRequest({ path: "/pricing", ua: READER_UA }))).text();
      assert.equal(fileHtml, appHtml, "both install paths produce identical reader HTML");

      // loadPage returning null falls back to the app render path.
      const guide = await viaFile(makeRequest({ path: "/guides/migration", ua: READER_UA }));
      await assertOptimized(guide, "/guides/migration");
      assert.equal(upstream.calls.length, 1);
      assert.equal(upstream.calls[0].headers.get(BYPASS_HEADER), "1");

      // Browsers never touch loadPage.
      const spec = { path: "/pricing", ua: BROWSER_UA };
      await assertPassthrough(await viaFile(makeRequest(spec)), spec);
      assert.equal(loaded.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("vercel: loop and recursion prevention", () => {
  test("reader request carrying x-marque-bypass reaches upstream exactly once", async () => {
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    const spec = { path: "/pricing", ua: READER_UA, headers: { [BYPASS_HEADER]: "1" } };
    await assertPassthrough(await route(makeRequest(spec)), spec);
    assert.equal(upstream.calls.length, 1);
  });

  test("every reader request: handler entered once, upstream hit once", async () => {
    let entered = 0;
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    const counted = async (request) => {
      if (new URL(request.url).pathname.startsWith("/api/marque/")) entered++;
      return route(request);
    };
    for (let i = 0; i < 3; i++) await counted(makeRequest({ path: "/pricing", ua: READER_UA }));
    assert.equal(upstream.calls.length, 3);
    assert.equal(entered, 0, "callers never address the handler directly; the rewrite does");
  });

  test("handler called directly with x-marque-bypass refuses without calling upstream", async () => {
    const upstream = spy();
    const { GET, HEAD } = createHandler({ paths: ENROLLED_PATHS, upstream });
    for (const fn of [GET, HEAD]) {
      const response = await fn(handlerRequest("/api/marque/pricing", { [BYPASS_HEADER]: "1" }));
      assert.equal(response.status, 404);
      assert.equal(response.headers.get("x-marque"), "loop-blocked");
    }
    assert.equal(upstream.calls.length, 0);
  });

  test("misrouted self-fetch back into the handler stops after one hop", async () => {
    // Worst case: routing sends the bypass subrequest straight back to the handler.
    let calls = 0;
    const handlers = createHandler({
      paths: ENROLLED_PATHS,
      upstream: async (request) => {
        calls++;
        assert.ok(calls < 3, "recursed");
        const back = new Request(ORIGIN_URL + "/api/marque/pricing", { headers: request.headers });
        return handlers.GET(back);
      },
    });
    const response = await handlers.GET(handlerRequest("/api/marque/pricing"));
    assert.equal(calls, 1);
    assert.equal(response.status, 404, "the loop-blocked 404 is not optimizable, so it is returned as is");
  });
});

describe("vercel: credentials and framework requests", () => {
  test("handler never forwards credential or preview headers upstream and never optimizes them", async () => {
    for (const [name, value] of Object.entries(SECRET_HEADERS)) {
      const upstream = spy();
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream });
      const response = await GET(handlerRequest("/api/marque/pricing", { [name]: value }));
      assert.equal(upstream.calls.length, 1, name);
      const sent = upstream.calls[0].headers;
      for (const secret of [...CREDENTIAL_HEADERS, ...PREVIEW_HEADERS]) assert.equal(sent.has(secret), false, `${name}: leaked ${secret}`);
      for (const [, v] of sent) assert.ok(!v.includes(value) || value === "1" || value === "true", `${name}: value leaked`);
      assert.equal(sent.get(BYPASS_HEADER), "1");
      await assertPassthrough(response, { path: "/pricing" });
    }
  });

  test("all secrets at once: none reach upstream", async () => {
    const upstream = spy();
    const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream });
    await GET(handlerRequest("/api/marque/pricing", SECRET_HEADERS));
    const names = [...upstream.calls[0].headers.keys()];
    assert.deepEqual(names.sort(), ["accept-encoding", "user-agent", BYPASS_HEADER].sort());
  });

  test("RSC / router / server-action / data requests are passed through, never optimized", async () => {
    for (const [name, value] of Object.entries(FRAMEWORK_VALUES)) {
      const upstream = spy();
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream });
      const response = await GET(handlerRequest("/api/marque/pricing", { [name]: value }));
      await assertPassthrough(response, { path: "/pricing" });
      assert.equal(upstream.calls[0].headers.get(BYPASS_HEADER), "1", name);

      const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream: spy() });
      const spec = { path: "/pricing", ua: READER_UA, headers: { [name]: value } };
      await assertPassthrough(await route(makeRequest(spec)), spec);
    }
  });
});

describe("vercel: not an open proxy", () => {
  for (const path of [
    "/api/marque/account", "/api/marque/app", "/api/marque/pricing-estimator", "/api/marque/..%2faccount",
    "/api/marque/../etc/passwd", "/api/marque/%2e%2e/account", "/api/marque//pricing", "/api/marque/pricing/",
    "/api/marque/PRICING", "/api/marque/pricing%2f", "/api/marque", "/api/marque/", "/api/marquepricing",
    "/api/marque/guides/..%2fpricing", "/api/marque/%2fpricing", "/api/marque/pricing%00", "/api/marque/guides%2fmigration", "/api/marque/https://evil.example/",
  ]) {
    test(`GET ${path} → 404`, async () => {
      const upstream = spy();
      const { GET, HEAD, POST } = createHandler({ paths: ENROLLED_PATHS, upstream });
      for (const fn of [GET, HEAD, POST]) {
        const response = await fn(handlerRequest(path, {}, fn === GET ? "GET" : fn === HEAD ? "HEAD" : "POST"));
        assert.equal(response.status, 404);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
      }
      assert.equal(upstream.calls.length, 0, "nothing fetched");
    });
  }
});

describe("vercel: response headers", () => {
  test("stale Vercel-CDN-Cache-Control from origin is stripped on optimized responses", async () => {
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream: pricingWithVercelCdn });
    const origin = await pricingWithVercelCdn(makeRequest({ path: "/pricing" }));
    assert.equal(origin.headers.get("vercel-cdn-cache-control"), "max-age=3600", "fixture sanity");

    const reader = await route(makeRequest({ path: "/pricing", ua: READER_UA }));
    assert.equal(reader.headers.has("vercel-cdn-cache-control"), false);
    assert.equal(reader.headers.has("cdn-cache-control"), false);
    await assertOptimized(reader, "/pricing");

    const browser = await route(makeRequest({ path: "/pricing", ua: BROWSER_UA }));
    assert.equal(browser.headers.get("vercel-cdn-cache-control"), "max-age=3600", "browsers keep origin headers");
  });

  test("default fetch upstream: decoded bodies lose a stale Content-Encoding on passthrough", async () => {
    const encoded = async () =>
      new Response("plain", { status: 200, headers: { "content-type": "text/plain", "content-encoding": "gzip", "content-length": "5" } });
    const decoded = createHandler({ paths: ["/pricing"], upstream: encoded, decodedUpstream: true });
    const r1 = await decoded.GET(handlerRequest("/api/marque/pricing"));
    assert.equal(r1.headers.has("content-encoding"), false);
    assert.equal(await r1.text(), "plain");

    const raw = createHandler({ paths: ["/pricing"], upstream: encoded });
    const r2 = await raw.GET(handlerRequest("/api/marque/pricing"));
    assert.equal(r2.headers.get("content-encoding"), "gzip", "custom upstream defaults to byte-for-byte");
  });
});

describe("vercel: direct /api/marque/* requests through host routing", () => {
  const SECRET_ACCOUNT_TEXT = ACCOUNT_HTML.match(/<title>[^<]*<\/title>/)?.[0] ?? ACCOUNT_HTML.slice(0, 80);

  for (const target of ["/account", "/app", "/pricing-estimator", "/old-pricing"]) {
    for (const [label, headers] of [
      ["reader", { "user-agent": READER_UA }],
      ["browser", { "user-agent": BROWSER_UA }],
      ["reader + cookie", { "user-agent": READER_UA, cookie: "kestrel_session=abc" }],
    ]) {
      test(`${label} GET /api/marque${target} → 404, upstream never called`, async () => {
        const upstream = spy();
        const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
        const response = await route(new Request(ORIGIN_URL + "/api/marque" + target, { headers }));
        assert.equal(response.status, 404);
        assert.equal(response.headers.get("x-marque"), "not-enrolled");
        assert.equal(response.headers.has("set-cookie"), false);
        assert.equal(response.headers.has("location"), false, "redirect not followed or exposed");
        const body = await response.text();
        assert.ok(!body.includes(SECRET_ACCOUNT_TEXT), "no private /account content");
        assert.equal(upstream.calls.length, 0);
      });
    }
  }

  test("direct /api/marque/pricing: reader optimized via one bypass self-fetch; browser gets the origin page", async () => {
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    await assertOptimized(await route(new Request(ORIGIN_URL + "/api/marque/pricing", { headers: { "user-agent": READER_UA } })), "/pricing");
    assert.equal(upstream.calls.length, 1);
    assert.equal(upstream.calls[0].url, ORIGIN_URL + "/pricing");
    assert.equal(upstream.calls[0].headers.get(BYPASS_HEADER), "1");

    const browser = await route(new Request(ORIGIN_URL + "/api/marque/pricing", { headers: { "user-agent": BROWSER_UA } }));
    await assertPassthrough(browser, { path: "/pricing", ua: BROWSER_UA });
  });

  test("direct /api/marque/pricing with x-marque-bypass via host routing is loop-blocked", async () => {
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    const response = await route(new Request(ORIGIN_URL + "/api/marque/pricing", { headers: { "user-agent": READER_UA, [BYPASS_HEADER]: "1" } }));
    assert.equal(response.status, 404);
    assert.equal(upstream.calls.length, 0);
  });
});

describe("vercel: core handoff edge cases", () => {
  // The /pricing origin response with headers edited.
  const edited = (edit) => async (request) => {
    const origin = await fetchOrigin(request);
    const headers = new Headers(origin.headers);
    for (const [n, v] of Object.entries(edit)) headers.set(n, v);
    return new Response(origin.body, { status: origin.status, headers });
  };

  test("bare ? is optimized for readers; ?a=1 passes through", async () => {
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    await assertOptimized(await route(makeRequest({ path: "/pricing?", ua: READER_UA })), "/pricing");
    assert.equal(upstream.calls.at(-1).headers.get(BYPASS_HEADER), "1");

    const spec = { path: "/pricing?a=1", ua: READER_UA };
    await assertPassthrough(await route(makeRequest(spec)), spec);
    assert.equal(new URL(upstream.calls.at(-1).url).search, "?a=1", "query reaches the page");
  });

  test("stale Edge-Control, Expires, Age and Pragma are stripped on optimized responses", async () => {
    const stale = {
      "edge-control": "cache-maxage=3600",
      expires: "Wed, 01 Dec 2027 09:00:00 GMT",
      age: "42",
      pragma: "no-cache",
      "vercel-cdn-cache-control": "max-age=3600",
    };
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream: edited(stale) });
    const response = await route(makeRequest({ path: "/pricing", ua: READER_UA }));
    for (const name of Object.keys(stale)) assert.equal(response.headers.has(name), false, name);
    await assertOptimized(response, "/pricing");

    const browser = await route(makeRequest({ path: "/pricing", ua: BROWSER_UA }));
    for (const [name, value] of Object.entries(stale)) assert.equal(browser.headers.get(name), value, `browser keeps ${name}`);
  });

  for (const [id, edit] of [
    ["Edge-Control: private", { "edge-control": "private" }],
    ["Vercel-CDN-Cache-Control: no-store", { "vercel-cdn-cache-control": "no-store" }],
    ["charset=iso-8859-1", { "content-type": "text/html; charset=iso-8859-1" }],
  ]) {
    test(`${id} passes through untouched`, async () => {
      const upstream = edited(edit);
      const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
      const response = await route(makeRequest({ path: "/pricing", ua: READER_UA }));
      const expected = await upstream(makeRequest({ path: "/pricing" }));
      assert.deepEqual([...response.headers], [...expected.headers]);
      assert.equal(await response.text(), await expected.text());
    });
  }

  test("READER_UA_VALUE agrees with core's READER_PATTERN_SOURCE/FLAGS and isReader", () => {
    const coreRe = new RegExp(core.READER_PATTERN_SOURCE, core.READER_PATTERN_FLAGS);
    assert.ok(core.READER_PATTERN_FLAGS.includes("i"));
    // Compiled exactly as Next.js does at request time: `^value$`, no flags.
    const vercelRe = new RegExp(`^${READER_UA_VALUE}$`);
    const uas = [
      ...Object.values(USER_AGENTS.readers), ...Object.values(USER_AGENTS.browsers),
      ...Object.values(USER_AGENTS.searchCrawlers), ...Object.values(USER_AGENTS.trainingBots),
      ...Object.values(USER_AGENTS.ambiguous),
      "foo-ChatGPT-User", "ChatGPT-User-beta", "foo-ChatGPT-User/1.0", "ChatGPT-User-beta/1.0", "Claude-User-x",
      "x-Perplexity-User", "(ChatGPT-User)", "ChatGPT-User", "claude-user/1", "Mozilla (Claude-User;x)",
    ];
    for (const ua of uas) {
      const expected = coreRe.test(ua);
      assert.equal(core.isReader(ua), expected && ua.length > 0, JSON.stringify(ua));
      assert.equal(vercelRe.test(ua), expected, JSON.stringify(ua));
      assert.equal(matchRewrite(marqueRewrites(["/pricing"]), makeRequest({ path: "/pricing", ua })) !== null, expected, JSON.stringify(ua));
    }
    for (const ua of ["foo-ChatGPT-User", "ChatGPT-User-beta"]) assert.equal(vercelRe.test(ua), false, ua);
  });
  // Regression (Wave 3, live on Next 16.5.3): a `(?i)` prefix made Next throw
  // "SyntaxError: Invalid regular expression ... Invalid group" inside matchHas on
  // every request to an enrolled path, so browsers got a 500 as well as readers.
  test("every has/missing value compiles the way Next.js compiles it (no inline flags)", async () => {
    const json = JSON.parse(await readFile(new URL("./vercel.json", import.meta.url), "utf8"));
    for (const rules of [marqueRewrites(ENROLLED_PATHS), json.rewrites]) {
      for (const rule of rules) {
        for (const c of [...(rule.has || []), ...(rule.missing || [])]) {
          if (c.value === undefined) continue;
          assert.doesNotThrow(() => compileHasValue(c.value), c.value);
          assert.doesNotMatch(c.value, /\(\?[a-z]+\)/, "no inline regex flags such as (?i)");
        }
      }
    }
    assert.throws(() => compileHasValue("(?i)Claude-User"), SyntaxError, "the offline model rejects what Next rejects");
  });

  test("reader tokens match in any letter case without a regex flag", () => {
    const rules = marqueRewrites(["/pricing"]);
    for (const token of READER_TOKENS) {
      for (const ua of [token, token.toLowerCase(), token.toUpperCase(), `Mozilla/5.0 (${token.toLowerCase()}/1.0)`, `${token}/1.0`]) {
        assert.ok(compileHasValue(READER_UA_VALUE).test(ua), ua);
        assert.notEqual(matchRewrite(rules, makeRequest({ path: "/pricing", ua })), null, ua);
        assert.equal(core.isReader(ua), true, ua);
      }
    }
    for (const ua of ["Mozilla/5.0 Chrome/131", "ClaudeBot/1.0", "GPTBot/1.0", "NotClaude-User/1.0", "Claude-Users/1.0"]) {
      assert.equal(matchRewrite(rules, makeRequest({ path: "/pricing", ua })), null, ua);
    }
  });

  test("an empty credential header does not block the rewrite (as in Next) but is never optimized", async () => {
    const rules = marqueRewrites(ENROLLED_PATHS);
    const upstream = spy();
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    for (const name of ["cookie", "authorization", "poppy-session", "x-preview"]) {
      const request = () => new Request(ORIGIN_URL + "/pricing", { headers: { "user-agent": READER_UA, [name]: "" } });
      assert.notEqual(matchRewrite(rules, request()), null, `${name}: Next treats an empty value as absent`);
      const response = await route(request());
      assert.equal(response.status, 200, name);
      assert.equal(response.headers.get("cache-control"), "public, max-age=300", name);
      assert.match(await response.text(), /<script/, `${name}: full page, not optimized`);
    }
    for (const call of upstream.calls) for (const name of CREDENTIAL_HEADERS) assert.equal(call.headers.has(name), false, name);
  });
});

describe("vercel: next.config headers() guard (live Next 16.5.3 findings)", () => {
  const pathOf = (request) => new URL(request.url).pathname;
  const headerRulesApplied = (rules, request) =>
    rules.filter((rule) => rule.source === pathOf(request) && conditionsMatch(rule, request));

  test("marqueHeaders applies to exactly the requests marqueRewrites does not rewrite", () => {
    const rewrites = marqueRewrites(ENROLLED_PATHS);
    const headerRules = marqueHeaders(ENROLLED_PATHS, [{ key: "X-Custom", value: "1" }]);
    assert.equal(headerRules.length, ENROLLED_PATHS.length * (1 + 16), "1 + missing.length rules per path");
    const uas = [
      undefined, "", BROWSER_UA, READER_UA, "claude-user/1.0", "CHATGPT-USER", "Perplexity-User/1.0",
      "ClaudeBot/1.0", "NotClaude-User/1.0", ...Object.values(NON_READER_USER_AGENTS),
    ];
    const extras = [
      {}, { "x-marque-bypass": "1" }, { cookie: "a=b" }, { cookie: "" }, { authorization: "Bearer x" },
      { rsc: "1" }, { "next-router-prefetch": "1" }, { range: "bytes=0-9" }, { "x-preview": "1" },
      { "x-nextjs-data": "1" }, { "cf-access-jwt-assertion": "jwt" }, { "x-middleware-subrequest": "m" },
      { "cache-control": 'ext="unclosed, no-transform' }, { accept: "text/html" },
    ];
    let rewritten = 0;
    let guarded = 0;
    for (const path of [...ENROLLED_PATHS, "/pricing?plan=team"]) {
      for (const ua of uas) {
        for (const extra of extras) {
          const headers = { ...extra };
          if (ua !== undefined) headers["user-agent"] = ua;
          const request = new Request(ORIGIN_URL + path, { headers });
          const isRewritten = matchRewrite(rewrites, request) !== null;
          const applied = headerRulesApplied(headerRules, request).length > 0;
          assert.equal(applied, !isRewritten, `${path} ${JSON.stringify(headers)}`);
          if (isRewritten) rewritten++;
          else guarded++;
        }
      }
    }
    assert.ok(rewritten > 0 && guarded > 0);
    // The handler's own self-fetch keeps the header rules a site already has.
    const selfFetch = new Request(ORIGIN_URL + "/pricing", { headers: { "user-agent": READER_UA, [BYPASS_HEADER]: "1" } });
    assert.ok(headerRulesApplied(headerRules, selfFetch).length > 0);
    // Unenrolled paths get no rules at all.
    assert.equal(headerRules.some((rule) => !ENROLLED_PATHS.includes(rule.source)), false);
  });

  test("marqueHeaders values compile the way Next.js compiles them; bad input throws", () => {
    for (const rule of marqueHeaders(ENROLLED_PATHS, [{ key: "x-a", value: "1" }])) {
      for (const c of [...(rule.has || []), ...(rule.missing || [])]) {
        if (c.value !== undefined) assert.doesNotThrow(() => compileHasValue(c.value));
      }
    }
    assert.throws(() => marqueHeaders(ENROLLED_PATHS, []), TypeError);
    assert.throws(() => marqueHeaders(ENROLLED_PATHS, [{ key: "x" }]), TypeError);
    assert.throws(() => marqueHeaders(["/pricing/*"], [{ key: "x", value: "1" }]), TypeError);
  });

  test("optimized responses drop Next/Vercel cache-status headers copied from a prerendered page", async () => {
    const page = (request) => {
      const response = new Response(PRICING_HTML, {
        headers: {
          "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300",
          "x-nextjs-cache": "HIT", "x-nextjs-prerender": "1, 1", "x-nextjs-stale-time": "300", "x-vercel-cache": "HIT",
        },
      });
      return request.method === "HEAD" ? new Response(null, response) : response;
    };
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream: async (request) => page(request) });
    const reader = await route(new Request(ORIGIN_URL + "/pricing", { headers: { "user-agent": READER_UA } }));
    assert.equal(reader.headers.get("cache-control"), "private, no-store");
    for (const name of CACHE_STATUS_HEADERS) assert.equal(reader.headers.has(name), false, name);
    assert.doesNotMatch(await reader.text(), /<style/);
    const browser = await route(new Request(ORIGIN_URL + "/pricing", { headers: { "user-agent": BROWSER_UA } }));
    assert.equal(browser.headers.get("x-nextjs-cache"), "HIT", "browser responses are untouched");
  });
});

describe("vercel: core 7-header alignment and internal routing headers", () => {
  test("MISSING_HEADERS is [x-marque-bypass, 15 core headers]; HANDLER_ONLY_HEADERS is the rest of core's list", () => {
    assert.deepEqual([...MISSING_HEADERS], [...EXPECTED_MISSING]);
    assert.deepEqual([...HANDLER_ONLY_HEADERS], core.UNSAFE_REQUEST_HEADERS.filter((h) => !MISSING_HEADERS.includes(h)));
    assert.deepEqual(marqueRewrites(["/pricing"])[0].missing.map((m) => m.key), [...MISSING_HEADERS]);
  });

  test("all seven Next.js framework headers, in order, in core, FRAMEWORK_HEADERS and the rule", () => {
    assert.deepEqual([...FRAMEWORK_HEADERS], [...EXPECTED_FRAMEWORK_HEADERS]);
    assert.deepEqual(core.UNSAFE_REQUEST_HEADERS.filter((h) => EXPECTED_FRAMEWORK_HEADERS.includes(h)), [...EXPECTED_FRAMEWORK_HEADERS]);
    const keys = marqueRewrites(["/pricing"])[0].missing.map((m) => m.key);
    for (const h of [...EXPECTED_FRAMEWORK_HEADERS, ...CREDENTIAL_HEADERS, ...PREVIEW_HEADERS, "range", "if-range"]) {
      assert.ok(keys.includes(h) !== HANDLER_ONLY_HEADERS.includes(h), `${h}: in the rule or handler-only, exactly one`);
    }
    assert.deepEqual(EXPECTED_FRAMEWORK_HEADERS.filter((h) => !keys.includes(h)), ["x-nextjs-data", "x-middleware-subrequest"]);
  });

  test("handler.mjs hard-codes no copy of core's lists; rewrites.mjs hard-codes only the 15 routed ones", async () => {
    const all = [...EXPECTED_FRAMEWORK_HEADERS, ...CREDENTIAL_HEADERS, ...PREVIEW_HEADERS];
    const handler = await readFile(new URL("./handler.mjs", import.meta.url), "utf8");
    for (const h of all) assert.ok(!handler.includes(`"${h}"`), `handler.mjs hard-codes ${h}`);
    const rewrites = await readFile(new URL("./rewrites.mjs", import.meta.url), "utf8");
    for (const h of all) {
      if (rewrites.includes(`"${h}"`)) assert.ok(MISSING_HEADERS.includes(h), `rewrites.mjs hard-codes handler-only ${h}`);
    }
  });

  test("the self-fetch strips Vercel/Next internal routing headers, keeps RSC and range for passthrough", async () => {
    const internal = Object.fromEntries(INTERNAL_ROUTING_HEADERS.map((h) => [h, "/api/marque/[...path]"]));
    for (const headers of [internal, { ...internal, rsc: "1", range: "bytes=0-9" }]) {
      const upstream = spy();
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream });
      await GET(handlerRequest("/api/marque/pricing", headers));
      assert.equal(upstream.calls.length, 1);
      const sent = upstream.calls[0].headers;
      for (const h of INTERNAL_ROUTING_HEADERS) assert.equal(sent.has(h), false, h);
      assert.equal(sent.get(BYPASS_HEADER), "1");
      if (headers.rsc) {
        assert.equal(sent.get("rsc"), "1");
        assert.equal(sent.get("range"), "bytes=0-9");
      }
    }
    assert.ok(INTERNAL_ROUTING_HEADERS.includes("x-matched-path") && INTERNAL_ROUTING_HEADERS.includes("x-middleware-next"));
  });
});

describe("vercel: homepage \"/\"", () => {
  const HOME = "<!doctype html><html><head><title>Kestrel</title><style>a{}</style><script>x()</script></head>" +
    "<body><h1>Kestrel home</h1><p>Plans from $0/mo</p></body></html>";
  const home = async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname !== "/") return fetchOrigin(request);
    return new Response(request.method === "HEAD" ? null : HOME, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
    });
  };

  test("marqueRewrites maps \"/\" to /api/marque/__root and reserves /__root", () => {
    const [rule] = marqueRewrites(["/"]);
    assert.equal(rule.source, "/");
    assert.equal(rule.destination, "/api/marque" + ROOT_SEGMENT);
    assert.equal(marqueRewrites(["/"], { prefix: "/_m" })[0].destination, "/_m/__root");
    assert.throws(() => marqueRewrites(["/__root"]), TypeError);
    assert.throws(() => createHandler({ paths: ["/__root"] }), TypeError);
    assert.equal(matchRewrite([rule], makeRequest({ path: "/", ua: READER_UA })).url, ORIGIN_URL + "/api/marque/__root");
    assert.equal(matchRewrite([rule], makeRequest({ path: "/", ua: BROWSER_UA })), null);
    assert.equal(matchRewrite([rule], makeRequest({ path: "/pricing", ua: READER_UA })), null);
  });

  test("createHandler serves \"/\" from /api/marque/__root (and the bare prefix); self-fetches \"/\"", async () => {
    for (const path of ["/api/marque/__root", "/api/marque"]) {
      const upstream = spy(home);
      const { GET } = createHandler({ paths: ["/", "/pricing"], upstream });
      const response = await GET(handlerRequest(path));
      assert.equal(upstream.calls.length, 1, path);
      assert.equal(new URL(upstream.calls[0].url).pathname, "/", path);
      assert.equal(response.headers.get("cache-control"), "private, no-store", path);
      const text = await response.text();
      assert.match(text, /Plans from \$0\/mo/);
      assert.doesNotMatch(text, /<style|<script/);
    }
  });

  test("end to end through createHandleRequest: reader optimized, browser untouched, query passes through", async () => {
    const route = createHandleRequest({ paths: ["/", "/pricing"], upstream: spy(home) });
    const reader = await route(new Request(ORIGIN_URL + "/", { headers: { "user-agent": READER_UA } }));
    assert.equal(reader.headers.get("cache-control"), "private, no-store");
    assert.doesNotMatch(await reader.text(), /<script/);
    const browser = await route(new Request(ORIGIN_URL + "/", { headers: { "user-agent": BROWSER_UA } }));
    assert.equal(browser.headers.get("cache-control"), "public, max-age=300");
    assert.equal(await browser.text(), HOME);
    const query = await route(new Request(ORIGIN_URL + "/?ref=x", { headers: { "user-agent": READER_UA } }));
    assert.equal(await query.text(), HOME);
    const pricing = await route(new Request(ORIGIN_URL + "/pricing", { headers: { "user-agent": READER_UA } }));
    assert.equal(pricing.headers.get("cache-control"), "private, no-store", "other enrolled paths unaffected");
  });

  test("\"/\" not enrolled: /api/marque/__root, /api/marque and /api/marque/ are 404 without a fetch", async () => {
    const upstream = spy(home);
    const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream });
    for (const path of ["/api/marque/__root", "/api/marque", "/api/marque/", "/api/marque/__root/"]) {
      const response = await GET(handlerRequest(path));
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get("x-marque"), "not-enrolled", path);
    }
    assert.equal(upstream.calls.length, 0);
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream: spy(home) });
    const reader = await route(new Request(ORIGIN_URL + "/", { headers: { "user-agent": READER_UA } }));
    assert.equal(await reader.text(), HOME, "unenrolled homepage is served as is");
  });

  test("\"/\" enrolled: trailing-slash and lookalike targets stay closed", async () => {
    const upstream = spy(home);
    const { GET } = createHandler({ paths: ["/"], upstream });
    for (const path of ["/api/marque/__root/", "/api/marque//", "/api/marque/__ROOT", "/api/marque/__root%2f", "/api/marque/pricing"]) {
      assert.equal((await GET(handlerRequest(path))).status, 404, path);
    }
    assert.equal(upstream.calls.length, 0);
  });
});

describe("vercel: loadPage only for optimizable requests", () => {
  const setup = () => {
    const loads = [];
    const upstream = spy();
    const loadPage = async (path, request) => {
      loads.push(request.url);
      return fetchOrigin(new Request(ORIGIN_URL + path));
    };
    return { loads, upstream, handlers: createHandler({ paths: ENROLLED_PATHS, upstream, loadPage }) };
  };

  test("query strings, credentials, framework headers and non-GET go to upstream, never loadPage", async () => {
    const cases = [
      ["GET", "/api/marque/pricing?plan=team", {}],
      ["GET", "/api/marque/pricing", { cookie: "a=b" }],
      ["GET", "/api/marque/pricing", { authorization: "Bearer x" }],
      ["GET", "/api/marque/pricing", { rsc: "1" }],
      ["GET", "/api/marque/pricing", { range: "bytes=0-9" }],
      ["HEAD", "/api/marque/pricing", {}],
      ["POST", "/api/marque/pricing", {}],
    ];
    for (const [method, path, headers] of cases) {
      const { loads, upstream, handlers } = setup();
      const response = await handlers[method](handlerRequest(path, headers, method));
      const label = `${method} ${path} ${JSON.stringify(headers)}`;
      assert.equal(loads.length, 0, `${label}: loadPage`);
      assert.equal(upstream.calls.length, 1, `${label}: upstream`);
      assert.equal(new URL(upstream.calls[0].url).search, new URL(ORIGIN_URL + path).search, label);
      assert.notEqual(response.headers.get("cache-control"), "private, no-store", label);
    }
  });

  test("plain GET and bare ? still use loadPage with zero self-fetch", async () => {
    for (const path of ["/api/marque/pricing", "/api/marque/pricing?"]) {
      const { loads, upstream, handlers } = setup();
      const response = await handlers.GET(handlerRequest(path));
      assert.equal(loads.length, 1, path);
      assert.equal(upstream.calls.length, 0, path);
      assert.equal(response.headers.get("cache-control"), "private, no-store", path);
    }
  });
});

describe("vercel: the 8 handler-only headers (outside Vercel's 16-item missing cap)", () => {
  const HANDLER_ONLY_VALUES = {
    range: "bytes=0-9", "if-range": '"etag"', "x-prerender-revalidate-if-generated": "rev-if-gen-secret",
    "cf-access-jwt-assertion": "jwt-secret", "cf-access-client-id": "id-secret", "cf-access-client-secret": "client-secret",
    "x-nextjs-data": "1", "x-middleware-subrequest": "middleware:middleware",
  };
  const CREDENTIAL_ONLY = ["x-prerender-revalidate-if-generated", "cf-access-jwt-assertion", "cf-access-client-id", "cf-access-client-secret", "x-middleware-subrequest"];

  test("each is rewritten to the handler, passed through unoptimized, and never leaks credentials", async () => {
    assert.deepEqual(Object.keys(HANDLER_ONLY_VALUES), [...EXPECTED_HANDLER_ONLY]);
    for (const [name, value] of Object.entries(HANDLER_ONLY_VALUES)) {
      const upstream = spy();
      const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
      const spec = { path: "/pricing", ua: READER_UA, headers: { [name]: value } };
      await assertPassthrough(await route(makeRequest(spec)), spec);
      assert.equal(upstream.calls.length, 1, name);
      const sent = upstream.calls[0];
      assert.equal(sent.url, ORIGIN_URL + "/pricing", `${name}: same-origin target only`);
      assert.equal(sent.headers.get(BYPASS_HEADER), "1", name);
      for (const secret of [...CREDENTIAL_HEADERS, ...PREVIEW_HEADERS, ...CREDENTIAL_ONLY]) {
        assert.equal(sent.headers.has(secret), false, `${name}: forwarded ${secret}`);
      }
      if (CREDENTIAL_ONLY.includes(name)) {
        for (const [, v] of sent.headers) assert.ok(!v.includes(value), `${name}: value leaked`);
      }
    }
  });

  test("all 8 together with every credential: upstream gets only same-origin, credential-free headers", async () => {
    const upstream = spy();
    const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream });
    const response = await GET(handlerRequest("/api/marque/pricing", { ...SECRET_HEADERS, ...HANDLER_ONLY_VALUES, "cf-access-other": "x" }));
    await assertPassthrough(response, { path: "/pricing" });
    assert.equal(upstream.calls.length, 1);
    assert.equal(new URL(upstream.calls[0].url).origin, ORIGIN_URL);
    const names = [...upstream.calls[0].headers.keys()].sort();
    assert.deepEqual(names, ["accept-encoding", "if-range", "range", "user-agent", "x-marque-bypass", "x-nextjs-data"].sort());
  });

  test("core.shouldOptimize rejects every handler-only header on its own", () => {
    for (const [name, value] of Object.entries(HANDLER_ONLY_VALUES)) {
      const request = new Request(ORIGIN_URL + "/pricing", { headers: { "user-agent": READER_UA, [name]: value } });
      assert.equal(core.shouldOptimize(request, ENROLLED_PATHS), false, name);
    }
  });
});

describe("vercel: loadPage requires full core eligibility", () => {
  const setup = (paths = ENROLLED_PATHS, load = (path) => fetchOrigin(new Request(ORIGIN_URL + path))) => {
    const loads = [];
    const upstream = spy();
    const loadPage = async (path, request) => {
      loads.push(path);
      return load(path, request);
    };
    return { loads, upstream, handlers: createHandler({ paths, upstream, loadPage }) };
  };

  test("no-transform, malformed and combined-malformed Cache-Control, non-reader UAs, handler-only headers → upstream", async () => {
    const cases = [
      { "cache-control": "no-transform" },
      { "cache-control": "max-age=0, No-Transform" },
      { "cache-control": 'ext="unclosed, no-transform' },
      { "cache-control": 'a="x, no-transform, b="y' },
      { "user-agent": BROWSER_UA },
      { "user-agent": "ClaudeBot/1.0" },
      { "user-agent": "NotClaude-User/1.0" },
      { "user-agent": "" },
      { "x-nextjs-data": "1" },
      { "x-middleware-subrequest": "m" },
      { "cf-access-jwt-assertion": "jwt" },
      { "cf-access-anything": "x" },
      { "x-prerender-revalidate-if-generated": "1" },
    ];
    for (const headers of cases) {
      const { loads, upstream, handlers } = setup();
      const response = await handlers.GET(handlerRequest("/api/marque/pricing", headers));
      const label = JSON.stringify(headers);
      assert.equal(loads.length, 0, `${label}: loadPage`);
      assert.equal(upstream.calls.length, 1, `${label}: upstream`);
      assert.notEqual(response.headers.get("cache-control"), "private, no-store", label);
    }
  });

  test("README loadPage example maps \"/\" to index.html; the same mapping serves the homepage", async () => {
    const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
    assert.ok(readme.includes('const file = path === "/" ? "index.html" : path.slice(1) + ".html";'));
    const fileFor = (path) => (path === "/" ? "index.html" : path.slice(1) + ".html");
    assert.equal(fileFor("/"), "index.html");
    assert.equal(fileFor("/pricing"), "pricing.html");
    assert.equal(fileFor("/guides/migration"), "guides/migration.html");

    const dir = await mkdtemp(join(tmpdir(), "marque-vercel-root-"));
    try {
      const HOME = "<!doctype html><html><head><title>Kestrel</title><style>a{}</style><script>x()</script></head>" +
        "<body><h1>Home page</h1><p>Plans from $0/mo</p></body></html>";
      await writeFile(join(dir, "index.html"), HOME);
      await writeFile(join(dir, "pricing.html"), PRICING_HTML);
      const load = async (path) => {
        const html = await readFile(join(dir, fileFor(path)), "utf8").catch(() => null);
        return html && new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
      };
      const { loads, upstream, handlers } = setup(["/", "/pricing"], load);
      const home = await handlers.GET(handlerRequest("/api/marque/__root"));
      assert.equal(home.headers.get("cache-control"), "private, no-store");
      const text = await home.text();
      assert.match(text, /Home page/);
      assert.doesNotMatch(text, /<style|<script/);
      const pricing = await handlers.GET(handlerRequest("/api/marque/pricing"));
      assert.equal(pricing.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(loads, ["/", "/pricing"]);
      assert.equal(upstream.calls.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("vercel: README never recommends forcing Cache-Control: public", () => {
  test("no marqueHeaders / headers() example sets Cache-Control public; default example has no headers()", async () => {
    const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
    const code = [...readme.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]);
    for (const block of code) {
      assert.doesNotMatch(block, /marqueHeaders\([\s\S]*?Cache-Control[\s\S]*?public/i, "marqueHeaders Cache-Control public example");
      if (/async headers\(\)/.test(block)) assert.doesNotMatch(block, /public/i, "headers() example sets public");
    }
    const nextConfig = code.find((block) => block.includes("// next.config.mjs"));
    assert.ok(nextConfig && nextConfig.includes("beforeFiles: marqueRewrites(MARQUE_PATHS)"));
    assert.doesNotMatch(nextConfig, /headers\(\)/);
    assert.match(readme, /maxItems: 16/);
    assert.match(readme, /2,048/);
    assert.match(readme, /"handle": "filesystem"/);
  });
});

describe("vercel: page source failures, prerendered s-maxage, and ineligible pages", () => {
  const NEXT_PRERENDERED = Object.freeze({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "s-maxage=31536000", // what Next emits for a static page.js (positive s-maxage)
    etag: '"next-prerender"',
    vary: "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
    "x-nextjs-cache": "HIT",
    "x-nextjs-prerender": "1",
    "x-nextjs-stale-time": "300",
    "x-vercel-cache": "HIT",
  });
  const INELIGIBLE_NO_PUBLIC = Object.freeze({
    ...NEXT_PRERENDERED,
    "cache-control": "s-maxage=0",
  });

  test("fetchUpstream throwing (sync or async) rejects with the same error after one attempt", async () => {
    const boom = new Error("upstream down");
    const cases = [
      ["GET", {}], // optimizable reader request
      ["GET", { "user-agent": BROWSER_UA }],
      ["GET", { range: "bytes=0-9" }], // passthrough-only
      ["HEAD", {}],
      ["POST", {}],
    ];
    for (const fail of [() => { throw boom; }, async () => { throw boom; }]) {
      for (const [method, headers] of cases) {
        let calls = 0;
        const handlers = createHandler({ paths: ENROLLED_PATHS, upstream: (request) => { calls++; return fail(request); } });
        const label = `${method} ${JSON.stringify(headers)}`;
        await assert.rejects(handlers[method](handlerRequest("/api/marque/pricing", headers, method)), (e) => e === boom, label);
        assert.equal(calls, 1, `${label}: no retry`);
      }
    }
  });

  test("an app failure propagates through host routing too, with one app hit", async () => {
    const boom = new Error("app crashed");
    const upstream = spy(() => { throw boom; });
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    await assert.rejects(route(makeRequest({ path: "/pricing", ua: READER_UA })), (e) => e === boom);
    assert.equal(upstream.calls.length, 1);
    assert.equal(upstream.calls[0].headers.get(BYPASS_HEADER), "1");
  });

  test("loadPage returning null or undefined falls back to one bypass self-fetch, still optimized", async () => {
    for (const empty of [null, undefined]) {
      let loads = 0;
      const upstream = spy();
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream, loadPage: () => { loads++; return empty; } });
      await assertOptimized(await GET(handlerRequest("/api/marque/pricing")), "/pricing");
      assert.equal(loads, 1, String(empty));
      assert.equal(upstream.calls.length, 1, String(empty));
      assert.equal(upstream.calls[0].url, ORIGIN_URL + "/pricing");
      assert.equal(upstream.calls[0].headers.get(BYPASS_HEADER), "1");
    }
  });

  test("loadPage throwing (sync or async) rejects with the same error and never self-fetches", async () => {
    const boom = new Error("bundle read failed");
    for (const loadPage of [() => { throw boom; }, async () => { throw boom; }]) {
      const upstream = spy();
      const { GET } = createHandler({ paths: ENROLLED_PATHS, upstream, loadPage });
      await assert.rejects(GET(handlerRequest("/api/marque/pricing")), (e) => e === boom);
      assert.equal(upstream.calls.length, 0, "only null/undefined means \"use the self-fetch\"");
    }
  });

  test("reader GET on a static prerendered page.js (positive s-maxage) is optimized, while s-maxage=0 passes through unchanged", async () => {
    const upstream = spy(async () => new Response(PRICING_HTML, { headers: NEXT_PRERENDERED }));
    const handlers = createHandler({ paths: ENROLLED_PATHS, upstream });
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    for (const [label, response] of [
      ["handler", await handlers.GET(handlerRequest("/api/marque/pricing"))],
      ["routed", await route(makeRequest({ path: "/pricing", ua: READER_UA }))],
    ]) {
      await assertOptimized(response, "/pricing", label);
    }
    assert.equal(upstream.calls.length, 2, "one self-fetch each");

    const zeroUpstream = spy(async () => new Response(PRICING_HTML, { headers: INELIGIBLE_NO_PUBLIC }));
    const zeroHandlers = createHandler({ paths: ENROLLED_PATHS, upstream: zeroUpstream });
    const zeroRoute = createHandleRequest({ paths: ENROLLED_PATHS, upstream: zeroUpstream });
    for (const [label, response] of [
      ["handler s-maxage=0", await zeroHandlers.GET(handlerRequest("/api/marque/pricing"))],
      ["routed s-maxage=0", await zeroRoute(makeRequest({ path: "/pricing", ua: READER_UA }))],
    ]) {
      assert.equal(response.status, 200, label);
      // Every header, including the cache-status ones removed only from optimized responses.
      assert.deepEqual(Object.fromEntries(response.headers), { ...INELIGIBLE_NO_PUBLIC }, label);
      assert.equal(await response.text(), PRICING_HTML, label);
    }
    assert.equal(zeroUpstream.calls.length, 2, "one self-fetch each");
  });
});

describe("vercel: opt-in response analytics", () => {
  const TS = "2026-12-21T17:51:16Z";
  const FACTS = "<h1>Pricing</h1><p>Starter is $19 per seat per month, billed monthly on every plan.</p>";
  const MINIMAL = `<!doctype html><html><head><title>Kestrel pricing €</title></head><body>${FACTS}</body></html>`;
  const MALFORMED = `<!doctype html><html><head><title>Kestrel pricing</title></head><body>${FACTS}<script>var unclosed = "`;
  const SHELL = '<!doctype html><html><head><title>Kestrel</title></head><body><div id="root"></div><script src="/assets/app.js"></script></body></html>';
  const PRICING_BYTES = Buffer.byteLength(PRICING_HTML);
  const COMPACT_BYTES = Buffer.byteLength(core.optimizeHtml(PRICING_HTML));

  const html = (body, { status = 200, ...headers } = {}) => async () => new Response(body, {
    status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", ...headers },
  });
  const failing = (error) => async () => { throw error; };
  const snapshot = async (response) => ({
    status: response.status,
    headers: [...response.headers],
    body: Buffer.from(await response.arrayBuffer()).toString("hex"),
  });
  const event = (fields = {}) => ({
    schema: "marque.response.v1", ts: TS, environment: "production", adapter: "vercel", page: "/pricing", reader: "Claude-User",
    result: "compact", reason: "optimized", htmlBytesBefore: null, htmlBytesAfter: null, ...fields,
  });
  const PRICING_EVENT = event({ htmlBytesBefore: PRICING_BYTES, htmlBytesAfter: COMPACT_BYTES });

  // Handlers whose events land in `events`; `...rest` goes to createHandler.
  function recorded(rest = {}) {
    const events = [];
    const analytics = { onEvent: (e) => { events.push(e); }, now: () => TS };
    return { events, handlers: createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics, ...rest }) };
  }

  // Unhandled rejections seen during one test, once microtasks and timers settle.
  function trackRejections(t) {
    const seen = [];
    const listener = (reason) => seen.push(reason);
    process.on("unhandledRejection", listener);
    t.after(() => process.off("unhandledRejection", listener));
    return async () => {
      await new Promise((r) => setTimeout(r, 5));
      return seen;
    };
  }

  test("off by default: nothing logged, waitUntil never called, responses identical with analytics on", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const waitUntil = () => assert.fail("waitUntil called");
    const requests = () => [
      handlerRequest("/api/marque/pricing"), handlerRequest("/api/marque/guides/migration"),
      handlerRequest("/api/marque/pricing", { "user-agent": BROWSER_UA }), handlerRequest("/api/marque/pricing", { range: "bytes=0-9" }),
      handlerRequest("/api/marque/pricing?plan=team"), handlerRequest("/api/marque/account"),
      handlerRequest("/api/marque/pricing", {}, "HEAD"), handlerRequest("/api/marque/pricing", {}, "POST"),
    ];
    const run = async (handlers) => {
      const out = [];
      for (const r of requests()) out.push(await snapshot(await handlers[r.method](r)));
      return out;
    };
    const want = await run(createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin }));
    for (const analytics of [undefined, null, false, true, 1, "log", {}, { environment: "test" }]) {
      const handlers = createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics, waitUntil });
      assert.deepEqual(await run(handlers), want, String(analytics));
    }
    assert.equal(log.mock.callCount(), 0);

    const { events, handlers } = recorded();
    assert.deepEqual(await run(handlers), want, "analytics on changes no response");
    assert.deepEqual(events.map((e) => e.reason), ["optimized", "optimized", "unsafe_request_header", "query_string"]);
  });

  test("compact/optimized: one event with exact HTML bytes, per page and reader, directly and through routing", async () => {
    for (const routed of [false, true]) {
      const events = [];
      const options = { paths: ENROLLED_PATHS, upstream: spy(), analytics: { sink: (e) => { events.push(e); }, now: () => TS } };
      const { GET } = createHandler(options);
      const route = createHandleRequest(options);
      const want = [];
      for (const path of ENROLLED_PATHS) {
        const before = Buffer.byteLength(await (await fetchOrigin(makeRequest({ path }))).text());
        for (const [reader, ua] of Object.entries(USER_AGENTS.readers)) {
          const response = await (routed ? route(makeRequest({ path, ua })) : GET(handlerRequest("/api/marque" + path, { "user-agent": ua })));
          want.push(event({ page: path, reader, htmlBytesBefore: before, htmlBytesAfter: Buffer.byteLength(await response.clone().text()) }));
          await assertOptimized(response, path);
        }
      }
      // The bypass self-fetch goes back through routing and must not add an event.
      assert.deepEqual(events, want, `routed: ${routed}`);
      assert.equal(options.upstream.calls.length, want.length);
      for (const e of events) assert.deepEqual(validateEvent(e), { ok: true });
    }
  });

  test("the homepage and loadPage pages are counted under their public path or alias", async () => {
    const seen = [];
    const { GET } = createHandler({
      paths: ["/", "/pricing"], loadPage: html(PRICING_HTML), upstream: () => assert.fail("no self-fetch"),
      // paths and adapter always come from the handler.
      analytics: { onEvent: (e) => { seen.push(e); }, now: () => TS, environment: "preview", pageAliases: { "/pricing": "plans" }, paths: ["/account"], adapter: "aws" },
    });
    await GET(handlerRequest("/api/marque/__root"));
    await GET(handlerRequest("/api/marque/pricing"));
    assert.deepEqual(seen, ["/", "plans"].map((page) => ({ ...PRICING_EVENT, page, environment: "test" })));
  });

  // [label, request path suffix, request headers, upstream, result, reason, body whose size is reported]
  const OUTCOMES = [
    ["nothing to remove", "", {}, html(MINIMAL), "original", "no_change", MINIMAL],
    ["s-maxage=0 without public", "", {}, html(PRICING_HTML, { "cache-control": "s-maxage=0" }), "original", "cache_control_not_public"],
    ["max-age without public", "", {}, html(PRICING_HTML, { "cache-control": "max-age=300" }), "original", "cache_control_not_public"],
    ["private", "", {}, html(PRICING_HTML, { "cache-control": "private, no-store" }), "original", "cache_control_forbidden"],
    ["Set-Cookie", "", {}, html(PRICING_HTML, { "set-cookie": "a=b" }), "original", "response_set_cookie"],
    ["JSON", "", {}, html("{}", { "content-type": "application/json" }), "original", "not_html"],
    ["redirect", "", {}, html(null, { status: 307, location: "/x" }), "original", "status_not_200"],
    ["malformed HTML", "", {}, html(MALFORMED), "original", "malformed_html", MALFORMED],
    ["SPA shell", "", {}, html(SHELL), "original", "html_shell", SHELL],
    ["raw gzip", "", {}, html(gzipSync(MINIMAL)), "original", "binary_body"],
    ["query", "?plan=team", {}, html(PRICING_HTML), "original", "query_string"],
    ["request no-transform", "", { "cache-control": "no-transform" }, html(PRICING_HTML), "original", "request_no_transform"],
    ["malformed request Cache-Control", "", { "cache-control": 'a="x' }, html(PRICING_HTML), "original", "request_cache_control_malformed"],
    ["empty Cookie", "", { cookie: "" }, html(PRICING_HTML), "original", "unsafe_request_header"],
    ["cf-access-* header core does not list", "", { "cf-access-other": "x" }, html(PRICING_HTML), "original", "unsafe_request_header"],
    ["query and unsafe header", "?a=1", { range: "bytes=0-9" }, html(PRICING_HTML), "original", "query_string"],
    ["404", "", {}, html("gone", { status: 404 }), "error", "upstream_4xx"],
    ["503", "", {}, html("down", { status: 503 }), "error", "upstream_5xx"],
    ["503 on a bypassed request", "", { range: "bytes=0-9" }, html("down", { status: 503 }), "error", "upstream_5xx"],
    ...EXPECTED_HANDLER_ONLY.filter((h) => h !== "x-middleware-subrequest")
      .map((h) => [`handler-only ${h}`, "", { [h]: "1" }, html(PRICING_HTML), "original", "unsafe_request_header"]),
  ];
  for (const [label, search, headers, respond, result, reason, body] of OUTCOMES) {
    test(`${result}/${reason}: ${label}, with the app's response untouched`, async () => {
      const bytes = body === undefined ? null : Buffer.byteLength(body);
      const { events, handlers } = recorded({ upstream: respond });
      const response = await handlers.GET(handlerRequest("/api/marque/pricing" + search, headers));
      assert.deepEqual(events, [event({ result, reason, htmlBytesBefore: bytes, htmlBytesAfter: bytes })]);
      assert.deepEqual(await snapshot(response), await snapshot(await respond()));
    });
  }

  test("a decoded upstream body is counted once and still loses its stale Content-Encoding", async () => {
    const { events, handlers } = recorded({ upstream: html(MINIMAL, { "content-encoding": "gzip" }), decodedUpstream: true });
    for (const headers of [{}, { range: "bytes=0-9" }]) {
      const response = await handlers.GET(handlerRequest("/api/marque/pricing", headers));
      assert.equal(response.headers.has("content-encoding"), false);
      assert.equal(await response.text(), MINIMAL);
    }
    assert.deepEqual(events.map((e) => e.reason), ["no_change", "unsafe_request_header"]);
  });

  test("page source failures: one error event, then the same error", async () => {
    const boom = new Error("connect ECONNREFUSED");
    const timeout = new DOMException("timed out", "TimeoutError");
    const abort = new DOMException("aborted", "AbortError");
    for (const [label, options, headers, thrown, reason] of [
      ["upstream", { upstream: failing(boom) }, {}, boom, "upstream_error"],
      ["upstream, sync throw", { upstream: () => { throw boom; } }, {}, boom, "upstream_error"],
      ["upstream, bypassed request", { upstream: failing(boom) }, { range: "bytes=0-9" }, boom, "upstream_error"],
      ["upstream timeout", { upstream: failing(timeout) }, {}, timeout, "upstream_timeout"],
      ["upstream abort", { upstream: failing(abort) }, {}, abort, "upstream_timeout"],
      ["upstream after loadPage null", { loadPage: () => null, upstream: failing(boom) }, {}, boom, "upstream_error"],
      ["loadPage", { loadPage: failing(boom) }, {}, boom, "adapter_error"],
      ["loadPage, sync throw", { loadPage: () => { throw boom; } }, {}, boom, "adapter_error"],
      ["loadPage timeout", { loadPage: failing(timeout) }, {}, timeout, "adapter_error"],
    ]) {
      const { events, handlers } = recorded(options);
      await assert.rejects(handlers.GET(handlerRequest("/api/marque/pricing", headers)), (e) => e === thrown, label);
      assert.deepEqual(events, [event({ result: "error", reason })], label);
    }
  });

  describe("failures after the page source returned", () => {
    const ADAPTER_ERROR = event({ result: "error", reason: "adapter_error" });
    const rejection = (promise) => promise.then(() => assert.fail("resolved"), (error) => error);
    const RANGE = { range: "bytes=0-9" };
    // [label, createHandler options, request headers]: clean() throws on each.
    const UNUSABLE = [
      ["loadPage returns a string", { loadPage: async () => PRICING_HTML }, {}],
      ["upstream returns null", { upstream: async () => null }, {}],
      ["upstream returns null, bypassed request", { upstream: async () => null }, RANGE],
      ["upstream returns a string, bypassed request", { upstream: async () => PRICING_HTML }, RANGE],
    ];

    for (const [label, options, headers] of UNUSABLE) {
      test(`${label}: one adapter_error, and the same TypeError as without analytics`, async () => {
        const { events, handlers } = recorded({ ...options, decodedUpstream: true });
        const off = createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin, ...options, decodedUpstream: true });
        const get = (target) => rejection(target.GET(handlerRequest("/api/marque/pricing", headers)));
        const [error, want] = [await get(handlers), await get(off)];
        assert.ok(error instanceof TypeError);
        assert.equal(error.message, want.message);
        assert.deepEqual(events, [ADAPTER_ERROR]);
      });
    }

    test("the thrown object itself is rethrown, whatever its name says", async () => {
      for (const boom of [new Error("headers"), new DOMException("late", "TimeoutError")]) {
        const broken = { status: 200, get headers() { throw boom; } };
        for (const headers of [{}, RANGE]) {
          const { events, handlers } = recorded({ upstream: async () => broken, decodedUpstream: true });
          assert.equal(await rejection(handlers.GET(handlerRequest("/api/marque/pricing", headers))), boom);
          assert.deepEqual(events, [ADAPTER_ERROR]);
        }
      }
    });

    test("header cleanup failing after a rewrite is an error, not a compact response", async (t) => {
      const boom = new TypeError("immutable headers");
      const { delete: original } = Headers.prototype;
      // Only the handler deletes the cache-status headers, so core's rewrite still succeeds.
      const mock = t.mock.method(Headers.prototype, "delete", function (name) {
        if (name === CACHE_STATUS_HEADERS[0]) throw boom;
        return original.call(this, name);
      });
      const { events, handlers } = recorded();
      const error = await rejection(handlers.GET(handlerRequest("/api/marque/pricing")));
      mock.mock.restore();
      assert.equal(error, boom);
      assert.deepEqual(events, [ADAPTER_ERROR]);
    });

    test("every sink gets the one event, even next to a throwing or rejecting one", async (t) => {
      const rejections = trackRejections(t);
      const seen = { a: [], b: [], onEvent: [], jsonLog: [] };
      const { handlers } = recorded({
        upstream: async () => null, decodedUpstream: true,
        analytics: {
          now: () => TS,
          sink: () => { throw new Error("sink"); },
          sinks: [(e) => { seen.a.push(e); }, async () => { throw new Error("sink"); }, (e) => { seen.b.push(e); }],
          onEvent: (e) => { seen.onEvent.push(e); },
          jsonLog: (line) => { seen.jsonLog.push(parseEventLine(line)); },
        },
      });
      const error = await rejection(handlers.GET(handlerRequest("/api/marque/pricing")));
      assert.ok(error instanceof TypeError);
      for (const [name, events] of Object.entries(seen)) assert.deepEqual(events, [ADAPTER_ERROR], name);
      assert.deepEqual(await rejections(), []);
    });

    test("page source failures keep their own reason and are recorded once by every sink", async () => {
      const boom = new Error("connect ECONNREFUSED");
      const timeout = new DOMException("timed out", "TimeoutError");
      for (const [options, thrown, reason] of [
        [{ upstream: failing(boom) }, boom, "upstream_error"],
        [{ upstream: failing(timeout) }, timeout, "upstream_timeout"],
        [{ loadPage: failing(timeout) }, timeout, "adapter_error"],
      ]) {
        const [a, b] = [[], []];
        const analytics = { now: () => TS, sinks: [(e) => { a.push(e); }, (e) => { b.push(e); }] };
        const { handlers } = recorded({ ...options, decodedUpstream: true, analytics });
        assert.equal(await rejection(handlers.GET(handlerRequest("/api/marque/pricing"))), thrown);
        assert.deepEqual([a, b], Array(2).fill([event({ result: "error", reason })]));
      }
    });

    test("requests that are not counted still reject, with no event", async () => {
      const { events, handlers } = recorded({ upstream: async () => null, decodedUpstream: true });
      for (const request of [
        handlerRequest("/api/marque/pricing", {}, "HEAD"), handlerRequest("/api/marque/pricing", { "user-agent": BROWSER_UA }),
        handlerRequest("/api/marque/pricing", { "x-middleware-subrequest": "middleware" }),
      ]) assert.ok(await rejection(handlers[request.method](request)) instanceof TypeError);
      assert.deepEqual(events, []);
    });
  });

  test("not counted: non-readers, other methods, internal subrequests and the handler's own 404s", async () => {
    const { events, handlers } = recorded();
    for (const ua of Object.values(NON_READER_USER_AGENTS)) await handlers.GET(handlerRequest("/api/marque/pricing", { "user-agent": ua }));
    for (const method of ["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) await handlers[method](handlerRequest("/api/marque/pricing", {}, method));
    for (const path of ["/account", "/pricing/", "/PRICING", "/..%2faccount", ""]) {
      const response = await handlers.GET(handlerRequest("/api/marque" + path));
      assert.equal(response.headers.get("x-marque"), "not-enrolled", path);
    }
    assert.equal((await handlers.GET(handlerRequest("/api/marque/pricing", { [BYPASS_HEADER]: "1" }))).headers.get("x-marque"), "loop-blocked");
    await handlers.GET(handlerRequest("/api/marque/pricing", { "x-middleware-subrequest": "middleware" }));
    const failingHandlers = recorded({ upstream: failing(new Error("down")) });
    await assert.rejects(failingHandlers.handlers.GET(handlerRequest("/api/marque/pricing", { "user-agent": BROWSER_UA })));
    assert.deepEqual([...events, ...failingHandlers.events], []);
  });

  test("coverage boundary: the 15 routed headers and unenrolled paths never reach the handler, so no event", async () => {
    const events = [];
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: (e) => { events.push(e); } });
    for (const name of MISSING_HEADERS) await route(makeRequest({ path: "/pricing", ua: READER_UA, headers: { [name]: "1" } }));
    for (const spec of [{ path: "/app", ua: READER_UA }, { path: "/pricing", ua: BROWSER_UA }]) await assertPassthrough(await route(makeRequest(spec)), spec);
    assert.deepEqual(events, []);
    await route(makeRequest({ path: "/pricing?plan=team", ua: READER_UA }));
    assert.deepEqual(events.map((e) => [e.page, e.reason]), [["/pricing", "query_string"]]);
  });

  test("loadPage changing its request affects neither eligibility nor the recorded reason", async () => {
    const { events, handlers } = recorded({
      upstream: () => assert.fail("no self-fetch"),
      loadPage: (path, request) => {
        request.headers.delete("user-agent");
        request.headers.set("range", "bytes=0-9");
        return html(PRICING_HTML)();
      },
    });
    const response = await handlers.GET(handlerRequest("/api/marque/pricing"));
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(events, [PRICING_EVENT]);
  });

  test("a sink or waitUntil that throws, rejects or never settles cannot change or delay a response", async (t) => {
    const rejections = trackRejections(t);
    const want = await snapshot(await createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin }).GET(handlerRequest("/api/marque/pricing")));
    const bad = {
      throws: () => { throw new Error("sink"); },
      rejects: async () => { throw new Error("sink"); },
      hangs: () => new Promise(() => {}),
      mutates: (e) => { for (const k of Object.keys(e)) delete e[k]; },
    };
    const boom = new Error("origin");
    for (const [name, sink] of Object.entries(bad)) {
      for (const waitUntil of [undefined, null, () => { throw new Error("waitUntil"); }, async () => { throw new Error("waitUntil"); }]) {
        for (const analytics of [sink, { sink, onEvent: sink, sinks: [sink], jsonLog: sink, now: bad.throws }]) {
          const options = { paths: ENROLLED_PATHS, analytics, waitUntil };
          assert.deepEqual(await snapshot(await createHandler({ ...options, upstream: fetchOrigin }).GET(handlerRequest("/api/marque/pricing"))), want, name);
          await assert.rejects(createHandler({ ...options, upstream: failing(boom) }).GET(handlerRequest("/api/marque/pricing")), (e) => e === boom, name);
        }
      }
    }
    assert.deepEqual(await rejections(), []);
  });

  test("waitUntil gets one promise per async event, through createHandleRequest too, and the response does not wait", async () => {
    let finish;
    const sent = [];
    const pending = [];
    const options = {
      paths: ENROLLED_PATHS, upstream: fetchOrigin,
      analytics: (e) => new Promise((resolve) => { finish = () => { sent.push(e.page); resolve(); }; }),
      waitUntil: (promise) => { pending.push(promise); },
    };
    await assertOptimized(await createHandler(options).GET(handlerRequest("/api/marque/pricing")), "/pricing");
    await assertOptimized(await createHandleRequest(options)(makeRequest({ path: "/pricing", ua: READER_UA })), "/pricing");
    assert.equal(pending.length, 2);
    assert.deepEqual(sent, [], "served before the sink finished");
    finish();
    await pending[1];
    assert.deepEqual(sent, ["/pricing"]);
  });

  test("redaction: no request, response or error text reaches an event", async (t) => {
    const lines = [];
    t.mock.method(console, "log", (line) => { lines.push(line); });
    const CANARY = "canary7f3a";
    const headers = {
      "user-agent": `${READER_UA} ${CANARY}`, referer: `https://x.example/${CANARY}`, "x-forwarded-for": CANARY, "x-vercel-id": CANARY,
      ...Object.fromEntries(EXPECTED_HANDLER_ONLY.filter((h) => h !== "x-middleware-subrequest").map((h) => [h, CANARY])),
    };
    const page = html(PRICING_HTML.replace("<h1>", `<h1>${CANARY} `), { "x-request-id": CANARY, etag: `"${CANARY}"` });
    const down = failing(Object.assign(new Error(CANARY), { cause: CANARY, stack: CANARY }));
    const get = (options, path, h) => createHandler({ paths: ENROLLED_PATHS, analytics: { jsonLog: true }, ...options }).GET(handlerRequest(path, h));
    const plain = { "user-agent": headers["user-agent"], referer: headers.referer };
    await get({ upstream: page }, "/api/marque/pricing", plain);
    await get({ upstream: page }, `/api/marque/pricing?token=${CANARY}`, plain);
    await get({ upstream: page }, "/api/marque/pricing", headers);
    await get({ upstream: html(CANARY, { status: 500 }) }, "/api/marque/pricing", plain);
    await assert.rejects(get({ upstream: down }, "/api/marque/pricing", plain));
    await assert.rejects(get({ loadPage: down }, "/api/marque/pricing", plain));
    assert.deepEqual(lines.map((l) => parseEventLine(l).reason),
      ["optimized", "query_string", "unsafe_request_header", "upstream_5xx", "upstream_error", "adapter_error"]);
    for (const line of lines) assert.ok(!line.includes(CANARY) && !line.includes("kestrel.example"), line);
  });

  test("end to end: jsonLog lines aggregate in `marque report`", async (t) => {
    const lines = [];
    t.mock.method(console, "log", (line) => { lines.push(line); });
    let respond = fetchOrigin;
    const make = (environment) => createHandleRequest({ paths: ENROLLED_PATHS, upstream: (r) => respond(r), analytics: { jsonLog: true, environment } });
    const route = make("production");
    const get = (path, ua = READER_UA) => route(makeRequest({ path, ua }));
    await get("/pricing");
    await get("/pricing", USER_AGENTS.readers["ChatGPT-User"]);
    await get("/guides/migration");
    await get("/pricing?plan=team");
    await get("/pricing", BROWSER_UA);
    respond = html("down", { status: 503 });
    await get("/pricing");
    respond = failing(new Error("down"));
    await assert.rejects(get("/guides/migration"));
    respond = fetchOrigin;
    await make("preview")(makeRequest({ path: "/pricing", ua: READER_UA }));

    assert.equal(lines.length, 7);
    for (const line of lines) assert.ok(parseEventLine(line), line);
    const report = await aggregateStream(Readable.from(lines.map((l) => l + "\n")));
    assert.equal(report.input.invalidLines, 0);
    assert.equal(report.input.excludedByEnvironment, 1);
    const pick = ({ requests, compact, original, errors, compactShare }) => ({ requests, compact, original, errors, compactShare });
    assert.deepEqual(pick(report.totals), { requests: 6, compact: 3, original: 1, errors: 2, compactShare: 0.75 });
    assert.deepEqual(report.byPage.map((p) => [p.page, p.requests]), [["/pricing", 4], ["/guides/migration", 2]]);
  });

  test("handler.mjs and everything it imports use Web APIs only", async () => {
    const seen = new Map();
    const visit = async (url) => {
      if (seen.has(url.href)) return;
      const source = await readFile(url, "utf8");
      seen.set(url.href, source);
      for (const [, spec] of source.matchAll(/^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm)) {
        assert.match(spec, /^\.\.?\//, `${url.pathname} imports ${spec}`);
        await visit(new URL(spec, url));
      }
    };
    await visit(new URL("./handler.mjs", import.meta.url));
    const root = new URL("../../", import.meta.url).href;
    assert.deepEqual([...seen.keys()].map((href) => href.slice(root.length).split("/").slice(0, -1).join("/")).filter((d, i, all) => all.indexOf(d) === i).sort(),
      ["adapters/vercel", "analytics", "cache", "core"], "exactly the four folders the README says to copy");
    for (const [href, source] of seen) {
      for (const nodeOnly of ['"node:', "process.", "Buffer", "require(", "import("]) assert.ok(!source.includes(nodeOnly), `${href}: ${nodeOnly}`);
    }
  });

  test("README documents the copied folders, the opt-in and its limits", async () => {
    const readme = await readFile(new URL("./README.md", import.meta.url), "utf8");
    for (const text of ["lib/marque/{core,analytics,cache,adapters/vercel}", "jsonLog: true", "waitUntil: (promise) => after(() => promise)",
      "Coverage is partial", "`filesystem`", "loadPage` avoids the self-fetch"]) assert.ok(readme.includes(text), text);
  });
});

// ---------------------------------------------------------------- opt-in Markdown and metrics

const HTML_TYPE = "text/html; charset=utf-8";
const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const HTML_VARY = "Accept-Encoding, User-Agent"; // what these pages get with both options off
const NEGOTIATED_VARY = "Accept-Encoding, User-Agent, Accept";
const WANTS_MARKDOWN = { accept: "text/markdown" };
const PRICING = "/api/marque/pricing";
const COMPACT_PRICING = core.optimizeHtml(PRICING_HTML);
const EVENT_TS = "2026-12-23T09:00:00Z";
const V1_KEYS = ["schema", "ts", "environment", "adapter", "page", "reader", "result", "reason", "htmlBytesBefore", "htmlBytesAfter"];
const UNCOMPRESSED = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };

const markdownOf = (body, url) => htmlToMarkdown(core.optimizeHtml(body), { url });
const measured = (fields = {}) => ({ schema: "marque.metrics.v1", format: null, processingUs: null, region: null, ...UNCOMPRESSED, ...fields });
const v1Event = (fields = {}, metrics) => ({
  schema: "marque.response.v1", ts: EVENT_TS, environment: "production", adapter: "vercel", page: "/pricing", reader: "Claude-User",
  result: "compact", reason: "optimized", htmlBytesBefore: null, htmlBytesAfter: null, ...fields, ...(metrics ? { metrics } : {}),
});

/** A public page. `head` goes into its <head>; a null header is left out. */
const kestrelPage = (head = "", version = "v1") =>
  `<!doctype html><html lang="en"><head><title>Kestrel plans</title>${head}<style>.a{color:red}</style><script>track()</script></head>` +
  `<body><h1>Plans ${version}</h1><p>Starter is $19 per seat per month, billed monthly on every plan.</p>` +
  `<p>Read the <a href="/guides/migration">migration guide</a>.</p></body></html>`;
const respondWith = (body, { status = 200, ...headers } = {}) => async () => new Response(body, {
  status,
  headers: Object.entries({ "content-type": HTML_TYPE, "cache-control": "public, max-age=300", vary: "Accept-Encoding", ...headers })
    .filter(([, value]) => value !== null),
});

/** The same page with nothing left to remove: core answers "no_change". */
const cleanPage = (head, version) => core.optimizeHtml(kestrelPage(head, version));

const HTTP_DATE = "Tue, 01 Dec 2026 09:00:00 GMT";
/** The headers of requests that only the site itself can answer, with ordinary, odd and empty values. */
const CONDITIONS = [
  { "if-match": '"v1"' }, { "if-match": "*" }, { "if-match": "" },
  { "if-none-match": '"v1"' }, { "if-none-match": 'W/"v1", "v2"' }, { "if-none-match": "" },
  { "if-modified-since": HTTP_DATE }, { "if-modified-since": "not a date" }, { "if-modified-since": "" },
  { "if-unmodified-since": HTTP_DATE }, { "if-unmodified-since": "" },
  { "if-none-match": '"v1"', "if-modified-since": HTTP_DATE },
];

const textOf = async (response) => ({
  status: response.status, type: response.headers.get("content-type"), vary: response.headers.get("vary"), body: await response.text(),
});
const bytesOf = async (response) => ({
  status: response.status, statusText: response.statusText, headers: [...response.headers],
  body: await response.arrayBuffer().then((bytes) => Buffer.from(bytes).toString("hex"), () => "body failed"),
});

/** A handler with core's converter and the events it sends. `...options` goes to createHandler(). */
function markdownHandler(options = {}) {
  const events = [];
  const handlers = createHandler({
    paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, htmlToMarkdown,
    analytics: { onEvent: (event) => { events.push(event); }, now: () => EVENT_TS }, ...options,
  });
  return { events, handlers, get: (headers = {}, path = PRICING) => handlers.GET(handlerRequest(path, headers)) };
}

/** A store that instances can share: asynchronous, and only copies cross over. */
function sharedStore(onCall = () => {}) {
  const memory = createMemoryCacheStore();
  const methods = ["getUrl", "put", "invalidateUrl", "invalidatePath", "clear", "beginFetch", "renew", "supersede", "validate", "deleteEntry"];
  return Object.fromEntries(methods.map((method) => [method, async (...args) => {
    onCall(method);
    return structuredClone(await memory[method](...structuredClone(args)));
  }]));
}

/** Set VERCEL_REGION for one test; undefined removes it. */
function setRegion(t, value) {
  const before = process.env.VERCEL_REGION;
  const set = (region) => { if (region === undefined) delete process.env.VERCEL_REGION; else process.env.VERCEL_REGION = region; };
  t.after(() => set(before));
  set(value);
}

describe("vercel: markdown and metrics are off by default", () => {
  test("a reader that prefers Markdown gets the same compact HTML, and none of the hooks run", async () => {
    const hook = () => assert.fail("a hook ran");
    const hooks = { nowMs: hook, readRegion: hook, htmlToMarkdown: hook, prefersMarkdown: hook, siteOrigin: ORIGIN_URL };
    const { headers: wantHeaders, body } = await bytesOf(await createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin }).GET(handlerRequest(PRICING)));
    assert.equal(new Headers(wantHeaders).get("vary"), HTML_VARY);
    const loadPage = (path) => fetchOrigin(new Request(ORIGIN_URL + path));
    for (const off of [{}, { markdown: false, metrics: false }, { markdown: undefined, metrics: undefined, siteOrigin: null }]) {
      for (const source of [{}, { loadPage }, { cache: true }]) {
        const { events, get } = markdownHandler({ markdown: undefined, ...hooks, ...off, ...source });
        for (let i = 0; i < 2; i++) {
          const got = await bytesOf(await get(WANTS_MARKDOWN));
          assert.deepEqual([got.status, got.headers.filter(([name]) => name !== "etag"), got.body], [200, wantHeaders, body]);
        }
        const event = v1Event({ htmlBytesBefore: Buffer.byteLength(PRICING_HTML), htmlBytesAfter: Buffer.byteLength(COMPACT_PRICING) });
        assert.deepEqual(events, [event, event]);
        for (const e of events) assert.deepEqual(Object.keys(e), V1_KEYS);
      }
    }
  });

  test("originals, bypasses and errors keep the exact 10-key event", async () => {
    const boom = new Error("down");
    const { events, get } = markdownHandler({ markdown: false, upstream: async (request) => {
      if (request.headers.get("x-fail")) throw boom;
      return fetchOrigin(request);
    } });
    await get({ range: "bytes=0-9", ...WANTS_MARKDOWN });
    await get(WANTS_MARKDOWN, `${PRICING}?plan=team`);
    await assert.rejects(get({ "x-fail": "1" }), (error) => error === boom);
    assert.deepEqual(events.map((e) => [e.result, e.reason]), [
      ["original", "unsafe_request_header"], ["original", "query_string"], ["error", "upstream_error"],
    ]);
    for (const event of events) assert.deepEqual([Object.keys(event), validateEvent(event)], [V1_KEYS, { ok: true }]);
  });

  test("bad options throw a TypeError when the handler or middleware is made", () => {
    const make = [
      (options) => createHandler({ paths: ENROLLED_PATHS, ...options }),
      (options) => createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, ...options }),
      (options) => createMiddleware({ paths: ENROLLED_PATHS, loadPage: () => null, ...options }),
    ];
    for (const create of make) {
      for (const name of ["markdown", "metrics"]) {
        for (const value of [null, "true", "", 0, 1, {}, () => true]) {
          assert.throws(() => create({ [name]: value }), { name: "TypeError", message: new RegExp(`^marque: ${name} must be`) }, `${name} ${value}`);
        }
      }
      for (const siteOrigin of ["", "kestrel.example", "https://kestrel.example/pricing", "https://u:p@kestrel.example", "ftp://kestrel.example", 42]) {
        assert.throws(() => create({ siteOrigin }), { name: "TypeError", message: /^marque: siteOrigin must be/ }, String(siteOrigin));
      }
      for (const siteOrigin of [undefined, null, ORIGIN_URL, `${ORIGIN_URL}/`]) assert.doesNotThrow(() => create({ siteOrigin, markdown: true, metrics: true }));
    }
  });
});

describe("vercel: opt-in Markdown", () => {
  test("Markdown needs an explicit preference; everything else gets compact HTML, and both vary on Accept", async () => {
    const { get } = markdownHandler();
    for (const accept of ["text/markdown", "text/markdown, text/html;q=0.9", "text/html;q=0.5, text/markdown", "text/markdown, */*;q=0.1", "TEXT/Markdown;q=0.2"]) {
      assert.deepEqual(await textOf(await get({ accept })), {
        status: 200, type: MARKDOWN_TYPE, vary: NEGOTIATED_VARY, body: markdownOf(PRICING_HTML),
      }, accept);
    }
    for (const accept of [
      undefined, "*/*", "text/*", "text/html", "text/markdown, text/html", "text/html, text/markdown", "text/markdown;q=0.5, text/html",
      "text/markdown;q=0", "text/plain", "text/markdown;q=2", '"text/markdown',
    ]) {
      assert.deepEqual(await textOf(await get(accept === undefined ? {} : { accept })), {
        status: 200, type: HTML_TYPE, vary: NEGOTIATED_VARY, body: COMPACT_PRICING,
      }, String(accept));
    }
  });

  test("a prefersMarkdown that throws or gives no clear yes means HTML", async () => {
    for (const prefersMarkdown of [() => { throw new Error("x"); }, () => "yes", async () => true, () => undefined, "text/markdown"]) {
      assert.equal((await markdownHandler({ prefersMarkdown }).get(WANTS_MARKDOWN)).headers.get("content-type"), HTML_TYPE);
    }
    const seen = [];
    const { get } = markdownHandler({ prefersMarkdown: (accept) => { seen.push(accept); return true; } });
    assert.equal((await get()).headers.get("content-type"), MARKDOWN_TYPE);
    assert.deepEqual(seen, [null], "it gets the header, or null without one");
  });

  test("without an injected converter it uses core's, and compact HTML while core exports none", async () => {
    const type = typeof core.htmlToMarkdown === "function" ? MARKDOWN_TYPE : HTML_TYPE;
    for (const converter of [undefined, null]) {
      const response = await markdownHandler({ htmlToMarkdown: converter }).get(WANTS_MARKDOWN);
      assert.deepEqual([response.headers.get("content-type"), response.headers.get("vary")], [type, NEGOTIATED_VARY]);
    }
  });

  // [label, createHandler options, upstream fetches for HTML, Markdown, HTML and for Markdown, HTML, Markdown]
  const legacyCache = () => createCompactHtmlCache({ absentOnlyVaryHeaders: FRAMEWORK_HEADERS });
  const SOURCES = [
    ["no cache", () => ({}), 3, 3],
    ["loadPage", () => ({ loadPage: (path) => fetchOrigin(new Request(ORIGIN_URL + path)), upstream: () => assert.fail("no self-fetch") }), 0, 0],
    ["loadPage before a cache", () => ({ loadPage: (path) => fetchOrigin(new Request(ORIGIN_URL + path)), cache: true, upstream: () => assert.fail("no self-fetch") }), 0, 0],
    ["cache: true", () => ({ cache: true }), 2, 3],
    ["cache: { store }", () => ({ cache: { store: sharedStore(), storeTimeoutMs: 30_000 } }), 2, 3],
    ["cache: { store, frontCache }", () => ({ cache: { store: sharedStore(), frontCache: true, storeTimeoutMs: 30_000 } }), 2, 3],
    ["cache: options that say markdown: false", () => ({ cache: { markdown: false } }), 2, 3],
    ["an injected cache made without markdown", () => ({ cache: legacyCache() }), 2, 3],
  ];
  for (const [label, options, htmlFirst, markdownFirst] of SOURCES) {
    test(`${label}: HTML and Markdown never mix, in either order`, async () => {
      const html = { status: 200, type: HTML_TYPE, vary: NEGOTIATED_VARY, body: COMPACT_PRICING };
      const markdown = { status: 200, type: MARKDOWN_TYPE, vary: NEGOTIATED_VARY, body: markdownOf(PRICING_HTML) };
      for (const [order, fetches] of [[[html, markdown, html], htmlFirst], [[markdown, html, markdown], markdownFirst]]) {
        const given = options();
        const upstream = spy(given.upstream);
        const { events, get } = markdownHandler({ ...given, upstream });
        for (const want of order) assert.deepEqual(await textOf(await get(want === markdown ? WANTS_MARKDOWN : {})), want);
        assert.equal(upstream.calls.length, fetches);
        assert.deepEqual(events, order.map((want) => v1Event(
          { htmlBytesBefore: Buffer.byteLength(PRICING_HTML), htmlBytesAfter: Buffer.byteLength(want.body) },
          measured({ format: want === markdown ? "markdown" : "html" }),
        )));
        for (const event of events) assert.deepEqual(validateEvent(event), { ok: true });
      }
    });
  }

  for (const [label, makeCaches] of [
    ["the same injected cache", () => { const cache = legacyCache(); return [cache, cache]; }],
    ["another instance on the same store", () => { const store = sharedStore(); return [{ store, storeTimeoutMs: 30_000 }, { store, storeTimeoutMs: 30_000 }]; }],
  ]) {
    test(`${label}: a page stored before markdown was on is replayed with Accept in Vary, and only to HTML readers`, async () => {
      const [before, after] = makeCaches();
      const legacy = markdownHandler({ markdown: false, cache: before });
      assert.equal((await textOf(await legacy.get())).vary, HTML_VARY);
      const upstream = spy();
      const { get } = markdownHandler({ cache: after, upstream });
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await textOf(await get()), { status: 200, type: HTML_TYPE, vary: NEGOTIATED_VARY, body: COMPACT_PRICING });
        assert.equal(upstream.calls.length, i, "a hit");
        assert.equal((await textOf(await get(WANTS_MARKDOWN))).type, MARKDOWN_TYPE);
        assert.equal(upstream.calls.length, i + 1, "Markdown is made from the origin's page");
      }
      assert.equal((await textOf(await legacy.get(WANTS_MARKDOWN))).type, HTML_TYPE);
    });
  }

  test("whatever the origin answers to a Markdown request, the cached HTML stays as it is", async () => {
    const cache = legacyCache();
    let respond = respondWith(kestrelPage("", "v1"), { etag: '"v1"' });
    const upstream = spy((request) => respond(request));
    const { get } = markdownHandler({ cache, upstream });
    const warm = await textOf(await get());
    const stats = cache.stats();
    assert.equal(stats.entries, 1);
    const boom = new Error("down");
    for (const answer of [
      respondWith(kestrelPage("", "v2"), { etag: '"v2"' }), // a new version
      respondWith(kestrelPage(), { "cache-control": "private, no-store" }),
      respondWith(kestrelPage(), { vary: "Cookie" }),
      respondWith("gone", { status: 404 }),
      respondWith(null, { status: 304, etag: '"v2"' }),
      async () => { throw boom; },
    ]) {
      respond = answer;
      for (const headers of [WANTS_MARKDOWN, { ...WANTS_MARKDOWN, "cache-control": "no-cache" }, { ...WANTS_MARKDOWN, "if-none-match": '"v1"' }]) {
        await get(headers).catch((error) => assert.equal(error, boom));
      }
    }
    assert.deepEqual(cache.stats(), stats, "no lookup, bypass, eviction or invalidation");
    const calls = upstream.calls.length;
    assert.deepEqual(await textOf(await get()), warm);
    assert.equal(upstream.calls.length, calls, "still a hit");
  });

  test("a reader's own conditions go to the origin and its 304 and 412 come back as they are", async () => {
    const NOT_MODIFIED = { etag: '"v1"', "cache-control": "public, max-age=300", vary: "Accept-Encoding", "content-type": null };
    const conditional = (request) => {
      if (request.headers.get("if-none-match") === '"v1"' || request.headers.has("if-modified-since")) return respondWith(null, { status: 304, ...NOT_MODIFIED })();
      if (request.headers.has("if-match") || request.headers.has("if-unmodified-since")) return respondWith("no", { status: 412, etag: '"v1"' })();
      return respondWith(kestrelPage(), { etag: '"v1"' })();
    };
    const cases = [
      [{ "if-none-match": '"v1"' }, 304], [{ "if-modified-since": "Tue, 01 Dec 2026 09:00:00 GMT" }, 304],
      [{ "if-match": '"v0"' }, 412], [{ "if-unmodified-since": "Tue, 01 Dec 2026 09:00:00 GMT" }, 412], [{ "if-none-match": '"v0"' }, 200],
    ];
    for (const cache of [undefined, true]) {
      for (const [headers, status] of cases) {
        const label = `cache: ${cache} ${JSON.stringify(headers)}`;
        const off = markdownHandler({ markdown: false, upstream: conditional, cache });
        const upstream = spy(conditional);
        const on = markdownHandler({ upstream, cache });
        const want = await bytesOf(await off.get(headers));
        for (const accept of [{}, WANTS_MARKDOWN]) {
          const got = await on.get({ ...headers, ...accept });
          assert.equal(got.status, status, label);
          const [name, value] = Object.entries(headers)[0];
          assert.equal(upstream.calls.at(-1).headers.get(name), value, label);
          if (status !== 200) assert.deepEqual(await bytesOf(got), want, label);
          else assert.equal(got.headers.get("content-type"), accept === WANTS_MARKDOWN ? MARKDOWN_TYPE : HTML_TYPE, label);
        }
        for (const event of on.events) assert.deepEqual(validateEvent(event), { ok: true }, label);
      }
    }
  });

  test("the cache still revalidates HTML with the stored ETag after Markdown requests", async () => {
    const upstream = spy((request) => (request.headers.has("if-none-match")
      ? respondWith(null, { status: 304, etag: '"v1"', "cache-control": "public, max-age=0", "content-type": null })()
      : respondWith(kestrelPage(), { etag: '"v1"', "cache-control": "public, max-age=0" })()));
    const { get } = markdownHandler({ cache: true, upstream });
    const types = [];
    for (const headers of [{}, WANTS_MARKDOWN, {}]) types.push((await textOf(await get(headers))).type);
    assert.deepEqual(types, [HTML_TYPE, MARKDOWN_TYPE, HTML_TYPE]);
    assert.deepEqual(upstream.calls.map((call) => call.headers.get("if-none-match")), [null, null, '"v1"']);
  });

  const EXTERNAL = '<link rel="canonical" href="https://docs.example.org/plans?a=1&amp;b=2">';
  const EXTERNAL_LINK = '<https://docs.example.org/plans?a=1&b=2>; rel="canonical"';
  // [label, <head>, response headers, siteOrigin, expected Link, expected X-Robots-Tag]
  const METADATA = [
    ["an external canonical is kept", EXTERNAL, {}, null, EXTERNAL_LINK, null],
    ["also with a siteOrigin", EXTERNAL, {}, ORIGIN_URL, EXTERNAL_LINK, null],
    ["a page that names none is its own canonical", "", {}, ORIGIN_URL, `<${ORIGIN_URL}/pricing>; rel="canonical"`, null],
    ["without a siteOrigin that is unknown", "", {}, null, null, null],
    ["a relative canonical needs a siteOrigin", '<link rel="canonical" href="/plans">', {}, null, null, null],
    ["and is resolved against it", '<link rel="canonical" href="/plans">', {}, ORIGIN_URL, `<${ORIGIN_URL}/plans>; rel="canonical"`, null],
    ["two different canonicals give none", `${EXTERNAL}<link rel="canonical" href="${ORIGIN_URL}/x">`, {}, ORIGIN_URL, null, null],
    ["the site's own Link header wins", EXTERNAL, { link: '<https://a.example/>; rel="canonical"' }, ORIGIN_URL, '<https://a.example/>; rel="canonical"', null],
    ["another Link entry is kept", EXTERNAL, { link: '</a.css>; rel="preload"' }, null, `</a.css>; rel="preload", ${EXTERNAL_LINK}`, null],
    ["noindex, follow is kept", '<meta name="robots" content="noindex, follow">', {}, null, null, "noindex, follow"],
    ["the site's X-Robots-Tag is kept", "", { "x-robots-tag": "noarchive" }, null, null, "noarchive"],
    ["and joined with the page's own", '<meta name="robots" content="noindex">', { "x-robots-tag": "noarchive" }, null, null, "noarchive, noindex"],
    ["index, follow adds nothing", '<meta name="robots" content="index, follow">', {}, null, null, null],
  ];
  for (const [label, head, headers, siteOrigin, link, robots] of METADATA) {
    test(`Markdown headers: ${label}`, async () => {
      const { get } = markdownHandler({ upstream: respondWith(kestrelPage(head), { etag: '"v1"', "x-nextjs-cache": "HIT", ...headers }), siteOrigin });
      const [html, markdown] = [await get(), await get(WANTS_MARKDOWN)];
      assert.deepEqual(Object.fromEntries(markdown.headers), {
        "content-type": MARKDOWN_TYPE, "cache-control": "private, no-store", vary: NEGOTIATED_VARY, "x-content-type-options": "nosniff",
        ...(link === null ? {} : { link }), ...(robots === null ? {} : { "x-robots-tag": robots }),
      });
      assert.deepEqual(Object.fromEntries(html.headers), {
        "content-type": HTML_TYPE, "cache-control": "private, no-store", vary: NEGOTIATED_VARY, ...headers,
      }, "the compact HTML says these things itself");
      const clean = markdownHandler({ upstream: respondWith(cleanPage(head), { etag: '"v1"', "x-nextjs-cache": "HIT", ...headers }), siteOrigin });
      assert.deepEqual(await bytesOf(await clean.get(WANTS_MARKDOWN)), await bytesOf(markdown), "the same from a page with nothing to remove");
    });
  }

  test("links resolve against siteOrigin alone, never against the request's own host", async () => {
    for (const [siteOrigin, url, link] of [
      [null, undefined, "](/guides/migration)"], [ORIGIN_URL, `${ORIGIN_URL}/pricing`, `](${ORIGIN_URL}/guides/migration)`],
    ]) {
      const seen = [];
      const { handlers } = markdownHandler({
        siteOrigin, upstream: respondWith(kestrelPage()), htmlToMarkdown: (html, options) => { seen.push([html, options.url]); return htmlToMarkdown(html, options); },
      });
      const response = await handlers.GET(new Request(`https://preview-x.vercel.app${PRICING}`, {
        headers: { "user-agent": READER_UA, "x-forwarded-host": "evil.example", ...WANTS_MARKDOWN },
      }));
      const body = await response.text();
      assert.ok(body.includes(link), body);
      assert.doesNotMatch(body + [...response.headers].join(), /vercel\.app|evil\.example/);
      assert.deepEqual(seen, [[core.optimizeHtml(kestrelPage()), url]], "the converter gets the compact page");
    }
  });

  test("a page without usable Markdown is served as compact HTML, byte for byte", async () => {
    const page = `\ufeff${kestrelPage().replace("Plans", "Plans \u20ac")}`; // a byte order mark must survive too
    const want = await bytesOf(await markdownHandler({ upstream: respondWith(page) }).get());
    const compactBytes = want.body.length / 2;
    assert.ok(want.body.startsWith("efbbbf"));
    for (const [label, converter] of Object.entries({
      null: () => null, undefined: () => undefined, empty: () => "", blank: () => " \n\t", number: () => 42, object: () => ({ markdown: "# Plans" }),
      nul: () => "# Plans\0", "lone surrogate": () => "# Plans \ud800", throws: () => { throw new Error("x"); }, rejects: async () => { throw new Error("x"); },
      larger: (html) => `${html}    `, "as large": () => "x".repeat(compactBytes), "as large in bytes only": () => "\u20ac".repeat(Math.ceil(compactBytes / 3)),
      "not a function": "x",
    })) {
      const { events, get } = markdownHandler({ upstream: respondWith(page), htmlToMarkdown: converter });
      assert.deepEqual(await bytesOf(await get(WANTS_MARKDOWN)), want, label);
      assert.deepEqual(events, [v1Event({ htmlBytesBefore: Buffer.byteLength(page), htmlBytesAfter: compactBytes }, measured({ format: "html" }))], label);
    }
    assert.equal(new Headers(want.headers).get("vary"), NEGOTIATED_VARY);
    const smaller = markdownHandler({ upstream: respondWith(page), htmlToMarkdown: () => "x".repeat(compactBytes - 1) });
    assert.equal((await smaller.get(WANTS_MARKDOWN)).headers.get("content-type"), MARKDOWN_TYPE, "one byte less is enough");
  });

  test("pages and requests that Marque does not optimize are never converted, and keep their own headers", async () => {
    const converter = () => assert.fail("converted");
    const shell = '<!doctype html><html><head><title>Kestrel</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>';
    for (const [label, upstream, headers, path, format] of [
      ["SPA shell", respondWith(shell), {}, PRICING, "html"],
      ["private page", respondWith(PRICING_HTML, { "cache-control": "private" }), {}, PRICING, "html"],
      ["the site's own Markdown", respondWith("# Plans", { "content-type": "text/markdown" }), {}, PRICING, null],
      ["redirect", respondWith(null, { status: 307, location: "/x", "content-type": null }), {}, PRICING, null],
      ["query", fetchOrigin, {}, `${PRICING}?plan=team`, "html"],
      ["range", fetchOrigin, { range: "bytes=0-9" }, PRICING, "html"],
      ["no-transform", fetchOrigin, { "cache-control": "no-transform" }, PRICING, "html"],
      ["cf-access-*", fetchOrigin, { "cf-access-other": "x" }, PRICING, "html"],
    ]) {
      for (const cache of [undefined, true]) {
        const { events, get } = markdownHandler({ upstream, htmlToMarkdown: converter, cache });
        const off = markdownHandler({ markdown: false, upstream });
        assert.deepEqual(await bytesOf(await get({ ...headers, ...WANTS_MARKDOWN }, path)), await bytesOf(await off.get(headers, path)), label);
        const [{ metrics, ...event }] = events;
        assert.deepEqual([event, metrics], [off.events[0], measured({ format })], label);
      }
    }
    const { handlers, get } = markdownHandler({ htmlToMarkdown: converter });
    assert.equal((await get({ ...WANTS_MARKDOWN, "user-agent": BROWSER_UA })).headers.get("vary"), "Accept-Encoding");
    for (const method of ["HEAD", "POST"]) {
      const response = await handlers[method](handlerRequest(PRICING, WANTS_MARKDOWN, method));
      assert.equal(response.headers.get("content-type"), HTML_TYPE, method);
    }
  });

  test("through createHandleRequest: every option is forwarded, per page and for the homepage", async () => {
    const events = [];
    const route = createHandleRequest({
      paths: ["/", "/pricing"], upstream: respondWith(kestrelPage()), markdown: true, metrics: true, siteOrigin: ORIGIN_URL, htmlToMarkdown,
      prefersMarkdown: (accept) => accept === "application/x-md", nowMs: () => 5, readRegion: () => "fra1", analytics: (event) => { events.push(event); },
    });
    for (const path of ["/", "/pricing"]) {
      const response = await route(makeRequest({ path, ua: READER_UA, headers: { accept: "application/x-md" } }));
      assert.equal(response.headers.get("link"), `<${ORIGIN_URL}${path}>; rel="canonical"`);
      assert.equal(await response.text(), markdownOf(kestrelPage(), ORIGIN_URL + path));
    }
    assert.deepEqual(events.map((e) => [e.page, e.metrics]), ["/", "/pricing"].map((page) => [page, measured({ format: "markdown", processingUs: null, region: "fra1" })]));
    const browser = { path: "/pricing", ua: BROWSER_UA, headers: WANTS_MARKDOWN };
    assert.deepEqual(await bytesOf(await route(makeRequest(browser))), await bytesOf(await respondWith(kestrelPage())()));
  });
});

/** A clock that only moves when a test says so, for exact times. */
function virtualClock() {
  const clock = { ms: 1000, reads: 0, nowMs: () => { clock.reads++; return clock.ms; }, wait: (ms) => { clock.ms += ms; } };
  return clock;
}

/** A page body in two chunks, each of them `onPull()` later. */
function slowBody(text, onPull) {
  const bytes = Buffer.from(text);
  const chunks = [bytes.subarray(0, 100), bytes.subarray(100)];
  return new ReadableStream({
    async pull(controller) {
      await onPull();
      if (chunks.length > 0) controller.enqueue(new Uint8Array(chunks.shift()));
      else controller.close();
    },
  });
}

describe("vercel: opt-in serving metrics", () => {
  const COMPACT = { htmlBytesBefore: Buffer.byteLength(PRICING_HTML), htmlBytesAfter: Buffer.byteLength(COMPACT_PRICING) };
  const timed = (clock, options = {}) => markdownHandler({ metrics: true, nowMs: clock.nowMs, readRegion: () => "iad1", ...options });

  test("exact microseconds of Marque's own work: waits for the page, its body, the cache and the sink do not count", async () => {
    const clock = virtualClock();
    const slowPage = async () => {
      clock.wait(50);
      return new Response(slowBody(PRICING_HTML, async () => { clock.wait(50); }), { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=300" } });
    };
    const options = {
      upstream: slowPage,
      prefersMarkdown: (accept) => { clock.wait(0.25); return accept === "text/markdown"; },
      htmlToMarkdown: (html, given) => { clock.wait(1.5); return htmlToMarkdown(html, given); },
      analytics: { now: () => EVENT_TS },
    };
    for (const source of [
      {}, { loadPage: slowPage, upstream: () => assert.fail("no self-fetch") },
      { cache: { store: sharedStore(() => clock.wait(7)), storeTimeoutMs: 30_000 } },
    ]) {
      const events = [];
      const { get } = timed(clock, { ...options, ...source, analytics: { ...options.analytics, onEvent: (e) => { clock.wait(1000); events.push(e); } } });
      const started = clock.ms;
      for (const headers of [{}, WANTS_MARKDOWN, {}]) await get(headers);
      assert.ok(clock.ms - started > 3000, "the waits were real");
      assert.deepEqual(events.map((e) => e.metrics), [["html", 250], ["markdown", 1750], ["html", 250]].map(
        ([format, processingUs]) => measured({ format, processingUs, region: "iad1" })));
      for (const event of events) assert.deepEqual(validateEvent(event), { ok: true });
    }
  });

  test("core's own work on the page counts, once it has the whole body", async (t) => {
    const clock = virtualClock();
    const { decode } = TextDecoder.prototype;
    const { events, get } = timed(clock, {
      markdown: false,
      upstream: async () => new Response(slowBody(PRICING_HTML, async () => { clock.wait(50); }), { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=300" } }),
    });
    const mock = t.mock.method(TextDecoder.prototype, "decode", function (...args) {
      clock.wait(2.0004);
      return decode.apply(this, args);
    });
    const response = await get();
    assert.equal(mock.mock.callCount(), 1);
    mock.mock.restore();
    assert.deepEqual(events, [v1Event(COMPACT, measured({ format: "html", processingUs: 2000, region: "iad1" }))]);
    assert.equal(await response.text(), COMPACT_PRICING);
  });

  test("on the host's own clock too, the time never includes a wait", async (t) => {
    setRegion(t, undefined);
    let waitedMs = 0;
    const wait = async () => {
      const from = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      waitedMs += performance.now() - from;
    };
    const { events, get } = timed(virtualClock(), {
      nowMs: undefined, readRegion: undefined,
      upstream: async () => {
        await wait();
        return new Response(slowBody(PRICING_HTML, wait), { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=300" } });
      },
    });
    const from = performance.now();
    await get(WANTS_MARKDOWN);
    const elapsedMs = performance.now() - from;
    const { processingUs, region } = events[0].metrics;
    assert.ok(waitedMs >= 50 && Number.isSafeInteger(processingUs) && processingUs > 0);
    assert.ok(processingUs <= (elapsedMs - waitedMs) * 1000 + 1, `${processingUs} us of ${elapsedMs} ms, ${waitedMs} ms waiting`);
    assert.equal(region, null);
  });

  test("a clock that fails, is not a number, stands still or goes backwards gives null, and the page all the same", async () => {
    const want = await bytesOf(await markdownHandler().get(WANTS_MARKDOWN));
    let ms = 1e6;
    let reads = 0;
    for (const [label, nowMs] of Object.entries({
      throws: () => { throw new Error("x"); }, undefined: () => undefined, null: () => null, NaN: () => NaN, infinite: () => Infinity,
      text: () => "12", bigint: () => 12n, promise: async () => 12, "not a function": 12, frozen: () => 12, backwards: () => ms--,
      "one bad reading": () => (++reads === 4 ? NaN : reads),
    })) {
      for (const cache of [undefined, true]) {
        reads = 0;
        const { events, get } = markdownHandler({ metrics: true, nowMs, cache });
        assert.deepEqual(await bytesOf(await get(WANTS_MARKDOWN)), want, label);
        await get();
        assert.deepEqual(events.map((e) => e.metrics.processingUs).slice(0, 1), [null], label);
        for (const event of events) assert.deepEqual(validateEvent(event), { ok: true }, label);
      }
    }
  });

  test("any time that passed is at least 1 microsecond", async () => {
    for (const [workMs, processingUs] of [[0, null], [0.0001, 1], [0.0004, 1], [0.0016, 2]]) {
      const clock = virtualClock();
      const { events, get } = timed(clock, { prefersMarkdown: () => { clock.wait(workMs); return false; } });
      await get();
      assert.deepEqual(events.map((e) => e.metrics.processingUs), [processingUs], `${workMs} ms`);
    }
  });

  test("the region is the platform's own VERCEL_REGION, never a request header", async (t) => {
    const spoofed = { "x-vercel-id": "sfo1::sfo1::abc", "x-vercel-region": "sfo1", "x-region": "sfo1" };
    const regionOf = async (options = {}) => {
      const { events, get } = markdownHandler({ metrics: true, ...options });
      await get(spoofed);
      assert.deepEqual(validateEvent(events[0]), { ok: true });
      return events[0].metrics.region;
    };
    setRegion(t, undefined);
    assert.equal(await regionOf(), null);
    for (const [value, region] of [["iad1", "iad1"], ["dev1", "dev1"], ["", null], ["IAD1", null], ["iad1 ", null], ["iad1, sfo1", null], ["us-east-1", null]]) {
      process.env.VERCEL_REGION = value;
      assert.equal(await regionOf(), region, value);
    }
    process.env.VERCEL_REGION = "iad1";
    for (const readRegion of [() => { throw new Error("x"); }, () => undefined, () => 1, async () => "iad1", "iad1"]) assert.equal(await regionOf({ readRegion }), null);
    assert.equal(await regionOf({ readRegion: () => "fra1" }), "fra1");
  });

  test("bypasses, originals and errors carry time and region too, and errors no format", async () => {
    const boom = new Error("connect ECONNREFUSED");
    const timeout = new DOMException("timed out", "TimeoutError");
    const plain = `<!doctype html><html><head><title>Kestrel</title></head><body><p>Starter is $19 per seat per month.</p></body></html>`;
    const fail = (error) => async () => { throw error; };
    for (const [label, options, headers, thrown, fields, format] of [
      ["bypass", {}, { range: "bytes=0-9" }, null, { result: "original", reason: "unsafe_request_header" }, "html"],
      ["nothing to remove", { upstream: respondWith(plain) }, {}, null,
        { result: "original", reason: "no_change", htmlBytesBefore: plain.length, htmlBytesAfter: plain.length }, "html"],
      ["JSON", { upstream: respondWith("{}", { "content-type": "application/json" }) }, {}, null, { result: "original", reason: "not_html" }, null],
      ["404 page", { upstream: respondWith("gone", { status: 404 }) }, {}, null, { result: "error", reason: "upstream_4xx" }, null],
      ["503 on a bypass", { upstream: respondWith("down", { status: 503 }) }, { range: "bytes=0-9" }, null, { result: "error", reason: "upstream_5xx" }, null],
      ["no response at all", { upstream: async () => null }, {}, null, { result: "error", reason: "invalid_response" }, null],
      ["upstream", { upstream: fail(boom) }, {}, boom, { result: "error", reason: "upstream_error" }, null],
      ["upstream, bypass", { upstream: fail(boom) }, { range: "bytes=0-9" }, boom, { result: "error", reason: "upstream_error" }, null],
      ["upstream timeout", { upstream: fail(timeout) }, {}, timeout, { result: "error", reason: "upstream_timeout" }, null],
      ["upstream timeout behind the cache", { upstream: fail(timeout), cache: true }, {}, timeout, { result: "error", reason: "upstream_timeout" }, null],
      ["loadPage", { loadPage: fail(timeout) }, {}, timeout, { result: "error", reason: "adapter_error" }, null],
    ]) {
      for (const markdown of [true, false]) {
        let ms = 1000;
        for (const [nowMs, isMoving] of [[() => ms, false], [() => ++ms, true]]) {
          const { events, get } = timed({ nowMs }, { markdown, ...options });
          if (thrown) await assert.rejects(get(headers), (error) => error === thrown, label);
          else await get(headers);
          const { processingUs } = events[0].metrics;
          assert.ok(isMoving ? processingUs >= 1000 : processingUs === null, `${label}: ${processingUs}`);
          assert.deepEqual(events, [v1Event(fields, measured({ format, processingUs, region: "iad1" }))], label);
          assert.deepEqual(validateEvent(events[0]), { ok: true }, label);
        }
      }
    }
  });

  test("no response changes, whatever the page, and nothing about the measurement leaks into a header", async () => {
    const page = { "content-type": HTML_TYPE, "cache-control": "public, max-age=300" };
    const stream = (start) => async () => new Response(new ReadableStream({ start }), { headers: page });
    const big = PRICING_HTML.replace("</body>", `<p>${"x".repeat(core.DEFAULT_MAX_BYTES)}</p></body>`);
    const pages = {
      pricing: fetchOrigin,
      streamed: async () => new Response(slowBody(PRICING_HTML, async () => {}), { headers: page }),
      "over core's limit": respondWith(big),
      "over core's limit, streamed": async () => new Response(slowBody(big, async () => {}), { headers: page }),
      "raw gzip": respondWith(gzipSync(PRICING_HTML), { "content-encoding": "gzip" }),
      "invalid UTF-8": respondWith(Buffer.from([0x3c, 0x70, 0x3e, 0xff, 0xfe])),
      empty: respondWith(""),
      "no body": respondWith(null),
      "body that fails": stream((controller) => { controller.enqueue(Buffer.from("<p>")); controller.error(new Error("reset")); }),
      "body of text": stream((controller) => { controller.enqueue("<p>text</p>"); controller.close(); }),
      private: respondWith(PRICING_HTML, { "cache-control": "private" }),
    };
    for (const [label, upstream] of Object.entries(pages)) {
      for (const [headers, path] of [[{}], [WANTS_MARKDOWN], [{ range: "bytes=0-9" }], [{}, `${PRICING}?a=1`], [{ "user-agent": BROWSER_UA }]]) {
        const [on, off] = [markdownHandler({ metrics: true, upstream }), markdownHandler({ upstream })];
        const response = await on.get(headers, path);
        for (const name of ["server-timing", "x-marque-region", "x-marque-timing"]) assert.equal(response.headers.has(name), false, name);
        assert.deepEqual(await bytesOf(response), await bytesOf(await off.get(headers, path)), label);
        const facts = ({ metrics, ...event }) => ({ ...event, format: metrics.format });
        assert.deepEqual(on.events.map(facts), off.events.map(facts), label);
        for (const event of on.events) assert.deepEqual(validateEvent(event), { ok: true }, label);
      }
    }
  });

  test("the clock is read only for a request that is counted", async () => {
    const clock = virtualClock();
    const { handlers, get } = timed(clock);
    await get({ "user-agent": BROWSER_UA });
    await handlers.HEAD(handlerRequest(PRICING, {}, "HEAD"));
    await get({}, "/api/marque/account");
    await timed(clock, { analytics: undefined }).get(WANTS_MARKDOWN);
    assert.equal(clock.reads, 0);
    await get();
    assert.ok(clock.reads > 0);
  });
});

// ---------------------------------------------------------------- conditional requests

describe("vercel: a conditional request never gets a page from loadPage", () => {
  const PUBLIC = { "cache-control": "public, max-age=300", vary: "Accept-Encoding" };
  const ORIGIN_ANSWERS = {
    304: respondWith(null, { status: 304, etag: '"v1"', "content-type": null, ...PUBLIC }),
    412: respondWith("no", { status: 412, etag: '"v1"', "last-modified": HTTP_DATE }),
    200: respondWith(kestrelPage(), { etag: '"v1"', "last-modified": HTTP_DATE }),
  };

  test("contracts.mjs lists the four headers, and the prebuilt runtime agrees", () => {
    assert.deepEqual([...CONDITIONAL_REQUEST_HEADERS], ["if-match", "if-none-match", "if-modified-since", "if-unmodified-since"]);
    assert.ok(Object.isFrozen(CONDITIONAL_REQUEST_HEADERS));
    for (const headers of CONDITIONS) {
      for (const check of [hasConditionalHeader, runtimeModule.hasConditionalHeader]) assert.equal(check(handlerRequest("/pricing", headers)), true, JSON.stringify(headers));
    }
    for (const headers of [{}, WANTS_MARKDOWN, { "if-range": '"v1"' }, { etag: '"v1"' }]) {
      for (const check of [hasConditionalHeader, runtimeModule.hasConditionalHeader]) assert.equal(check(handlerRequest("/pricing", headers)), false, JSON.stringify(headers));
    }
  });

  for (const cache of [undefined, true]) {
    for (const markdown of [false, true]) {
      test(`handler, cache: ${cache}, markdown: ${markdown}: the app gets the condition, and its answer comes back`, async () => {
        for (const condition of CONDITIONS) {
          for (const [status, respond] of Object.entries(ORIGIN_ANSWERS)) {
            for (const accept of [{}, WANTS_MARKDOWN]) {
              const label = JSON.stringify([condition, status, accept]);
              const upstream = spy(respond);
              let loads = 0;
              const { events, get } = markdownHandler({ upstream, cache, markdown, loadPage: () => { loads++; return respondWith(kestrelPage("", "loaded"))(); } });
              const response = await get({ ...condition, ...accept });
              assert.deepEqual([loads, upstream.calls.length], [0, 1], label);
              for (const name of CONDITIONAL_REQUEST_HEADERS) assert.equal(upstream.calls[0].headers.get(name), condition[name] ?? null, label);
              if (status !== "200") {
                assert.deepEqual(await bytesOf(response), await bytesOf(await respond()), label);
                assert.deepEqual([events[0].result, events[0].reason], status === "304" ? ["original", "status_not_200"] : ["error", "upstream_4xx"], label);
              } else {
                // The condition allows the whole page, so it is optimized like any other, and has no validator.
                const isMarkdown = markdown && accept === WANTS_MARKDOWN;
                assert.equal(await response.text(), isMarkdown ? markdownOf(kestrelPage()) : core.optimizeHtml(kestrelPage()), label);
                assert.deepEqual([response.headers.get("etag"), response.headers.get("last-modified")], [null, null], label);
                assert.deepEqual([events[0].result, events[0].reason], ["compact", "optimized"], label);
              }
              assert.equal(events.length, 1, label);
              assert.deepEqual(validateEvent(events[0]), { ok: true }, label);

              assert.ok((await (await get()).text()).includes("Plans loaded"), "the next plain request loads the page");
              assert.deepEqual([loads, upstream.calls.length], [1, 1], label);
            }
          }
        }
      });
    }
  }

  test("middleware: the static file answers, and the event is a bypass of unknown format", async () => {
    for (const markdown of [false, true]) {
      for (const metrics of [false, true]) {
        const events = [];
        let clockMs = 0;
        const middleware = createMiddleware({
          paths: ENROLLED_PATHS, loadPage: () => assert.fail("loaded"), markdown, metrics, nowMs: () => ++clockMs, readRegion: () => "sfo1",
          analytics: { onEvent: (event) => { events.push(event); }, now: () => EVENT_TS },
        });
        for (const condition of CONDITIONS) {
          for (const accept of [{}, WANTS_MARKDOWN]) {
            const label = JSON.stringify([markdown, metrics, condition, accept]);
            const response = await middleware(makeRequest({ path: "/pricing", ua: READER_UA, headers: { ...condition, ...accept } }));
            assert.deepEqual([response.status, [...response.headers], await response.text()], [200, [["x-middleware-next", "1"]], ""], label);
            const extended = metrics ? measured({ processingUs: 1000, region: "sfo1" }) : markdown ? measured() : undefined;
            assert.deepEqual(events.splice(0), [v1Event({ result: "original", reason: "request_bypass" }, extended)], label);
          }
        }
      }
    }
  });

  test("middleware: core's own reason comes first, and a request that is not counted stays so", async () => {
    const events = [];
    const middleware = createMiddleware({ paths: ENROLLED_PATHS, loadPage: () => assert.fail("loaded"), analytics: (event) => { events.push(event); } });
    for (const [spec, reason] of [
      [{ path: "/pricing", headers: { cookie: "a=b" } }, "unsafe_request_header"], [{ path: "/pricing", headers: { "cf-access-other": "x" } }, "unsafe_request_header"],
      [{ path: "/pricing?plan=team" }, "query_string"], [{ path: "/pricing", headers: { "cache-control": "no-transform" } }, "request_no_transform"],
      [{ path: "/pricing", ua: BROWSER_UA }, null], [{ path: "/pricing", method: "HEAD" }, null], [{ path: "/account" }, null],
    ]) {
      const response = await middleware(makeRequest({ ua: READER_UA, ...spec, headers: { ...spec.headers, "if-none-match": "*" } }));
      assert.equal(response.headers.get("x-middleware-next"), "1");
      assert.deepEqual(events.splice(0).map((event) => event.reason), reason ? [reason] : [], JSON.stringify(spec));
    }
  });
});

// ---------------------------------------------------------------- pages with nothing to remove

describe("vercel: a page with nothing to remove still has a smaller Markdown version", () => {
  const HEAD = '<link rel="canonical" href="/plans"><meta name="robots" content="noindex, nofollow">';
  const RAW = kestrelPage(HEAD);
  const CLEAN = cleanPage(HEAD);
  const MARKDOWN = htmlToMarkdown(CLEAN, { url: `${ORIGIN_URL}/pricing` });
  const SIZE = Buffer.byteLength(CLEAN);
  const PUBLIC = { "content-type": HTML_TYPE, "cache-control": "public, max-age=300" };
  const MARKDOWN_EVENT = (metrics = {}) => v1Event({ htmlBytesBefore: SIZE, htmlBytesAfter: Buffer.byteLength(MARKDOWN) }, measured({ format: "markdown", ...metrics }));
  const HTML_EVENT = (metrics = {}) => v1Event({ result: "original", reason: "no_change", htmlBytesBefore: SIZE, htmlBytesAfter: SIZE }, measured({ format: "html", ...metrics }));
  /** Independent copies: what describes the original's bytes or its caching. */
  const STALE = {
    "content-length": String(SIZE), "content-encoding": "gzip", etag: '"v1"', "last-modified": HTTP_DATE, "accept-ranges": "bytes",
    "content-md5": "x", digest: "x", "content-digest": "x", "repr-digest": "x", expires: HTTP_DATE, age: "5", pragma: "x", "cf-cache-status": "HIT",
    "cdn-cache-control": "max-age=60", "cloudflare-cdn-cache-control": "max-age=60", "vercel-cdn-cache-control": "max-age=60", "surrogate-control": "max-age=60",
    "edge-control": "max-age=60", "x-nextjs-cache": "HIT", "x-nextjs-prerender": "1", "x-nextjs-stale-time": "300", "x-vercel-cache": "HIT",
  };
  /** What only the middleware removes, for loaded pages. */
  const LEAKY = { "x-cache": "HIT", "content-range": "bytes 0-1/2", "x-middleware-rewrite": "/elsewhere", "x-marque-debug": "1" };
  const WANTED = {
    "content-type": MARKDOWN_TYPE, "cache-control": "private, no-store", "x-content-type-options": "nosniff",
    link: `<${ORIGIN_URL}/plans>; rel="canonical"`, "x-robots-tag": "noindex, nofollow",
  };
  const noFetch = () => assert.fail("no self-fetch");
  const middlewareWith = (options) => {
    const events = [];
    const middleware = createMiddleware({
      paths: ENROLLED_PATHS, markdown: true, htmlToMarkdown, siteOrigin: ORIGIN_URL,
      analytics: { onEvent: (event) => { events.push(event); }, now: () => EVENT_TS }, ...options,
    });
    return { events, get: (headers = {}) => middleware(makeRequest({ path: "/pricing", ua: READER_UA, headers })) };
  };
  /** Each place a page can come from: [label, (respond, options) => { events, get }, whether it is the middleware] */
  const PLACES = [
    ["upstream", (respond, options) => markdownHandler({ upstream: respond, siteOrigin: ORIGIN_URL, ...options })],
    ["upstream, cache", (respond, options) => markdownHandler({ upstream: respond, cache: true, siteOrigin: ORIGIN_URL, ...options })],
    ["loadPage", (respond, options) => markdownHandler({ loadPage: () => respond(), upstream: noFetch, siteOrigin: ORIGIN_URL, ...options })],
    ["loadPage, cache", (respond, options) => markdownHandler({ loadPage: () => respond(), cache: true, upstream: noFetch, siteOrigin: ORIGIN_URL, ...options })],
    ["middleware", (respond, options) => middlewareWith({ loadPage: () => respond(), ...options }), true],
  ];

  test("the fixtures are what they say", () => {
    assert.equal(core.optimizeHtml(CLEAN), CLEAN);
    assert.notEqual(RAW, CLEAN);
    assert.equal(htmlToMarkdown(core.optimizeHtml(RAW), { url: `${ORIGIN_URL}/pricing` }), MARKDOWN);
    assert.ok(Buffer.byteLength(MARKDOWN) < SIZE);
  });

  for (const [label, place, isMiddleware] of PLACES) {
    test(`${label}: Markdown without any header of the original's bytes or caching, exactly as from a page that core rewrites`, async () => {
      for (const metrics of [false, true]) {
        for (const own of [{}, STALE, { ...STALE, ...(isMiddleware && LEAKY), vary: "Accept-Encoding", "x-site": "kept" }]) {
          const options = { metrics, nowMs: () => 7, readRegion: () => "iad1" };
          const { events, get } = place(respondWith(CLEAN, { vary: null, ...own }), options);
          const response = await get(WANTS_MARKDOWN);
          const rewritten = await place(respondWith(RAW, { vary: null, ...own, ...(own["content-length"] && { "content-length": String(Buffer.byteLength(RAW)) }) }), options).get(WANTS_MARKDOWN);
          assert.deepEqual(Object.fromEntries(response.headers), {
            ...WANTED, vary: own.vary ? NEGOTIATED_VARY : "User-Agent, Accept", ...(own["x-site"] && { "x-site": "kept" }),
          });
          const got = await bytesOf(response);
          assert.equal(Buffer.from(got.body, "hex").toString("utf8"), MARKDOWN);
          assert.deepEqual(got, await bytesOf(rewritten));
          assert.deepEqual(events, [MARKDOWN_EVENT(metrics ? { processingUs: null, region: "iad1" } : {})]);
          assert.deepEqual(validateEvent(events[0]), { ok: true });
        }
      }
    });

    test(`${label}: the original answers a reader that wants HTML, or whose Markdown is no use`, async () => {
      const respond = respondWith(CLEAN, { etag: '"v1"', "x-nextjs-cache": "HIT" });
      const want = await bytesOf(isMiddleware ? new Response(null, { headers: { "x-middleware-next": "1" } }) : await respond());
      const cases = {
        "wants HTML": [{ accept: "text/html" }], "says nothing": [{}], "a tie": [{ accept: "text/markdown, text/html" }],
        null: [WANTS_MARKDOWN, () => null], blank: [WANTS_MARKDOWN, () => " \n"], nul: [WANTS_MARKDOWN, () => "# Plans\0"], "lone surrogate": [WANTS_MARKDOWN, () => "\ud800"],
        throws: [WANTS_MARKDOWN, () => { throw new Error("x"); }], rejects: [WANTS_MARKDOWN, async () => { throw new Error("x"); }],
        larger: [WANTS_MARKDOWN, (html) => `${html} `], "as large": [WANTS_MARKDOWN, () => "x".repeat(SIZE)],
        "as large in bytes only": [WANTS_MARKDOWN, () => "\u20ac".repeat(Math.ceil(SIZE / 3))],
      };
      for (const metrics of [false, true]) {
        for (const [name, [headers, converter = () => "# Never asked for"]] of Object.entries(cases)) {
          const { events, get } = place(respond, { metrics, nowMs: () => 7, readRegion: () => "iad1", htmlToMarkdown: converter });
          assert.deepEqual(await bytesOf(await get(headers)), want, name);
          assert.deepEqual(events, [HTML_EVENT(metrics ? { processingUs: null, region: "iad1" } : {})], name);
        }
        const smaller = place(respond, { metrics, htmlToMarkdown: () => "x".repeat(SIZE - 1) });
        assert.equal((await smaller.get(WANTS_MARKDOWN)).headers.get("content-type"), MARKDOWN_TYPE, "one byte less is enough");
      }
    });

    test(`${label}: the wait for a slow page or body is not in the time, and core's work and the conversion are`, async (t) => {
      let clock;
      const { decode } = TextDecoder.prototype;
      t.mock.method(TextDecoder.prototype, "decode", function (...args) {
        if (this.fatal) clock.wait(2); // core's decoder, not the one behind Response.text()
        return decode.apply(this, args);
      });
      for (const [converter, wanted, body] of [
        [htmlToMarkdown, MARKDOWN_EVENT, MARKDOWN], [() => null, HTML_EVENT, CLEAN], [(html) => `${html} `, HTML_EVENT, CLEAN],
      ]) {
        clock = virtualClock();
        let pulls = 0;
        const respond = async () => {
          clock.wait(50);
          return new Response(slowBody(CLEAN, async () => { pulls++; clock.wait(50); }), { headers: PUBLIC });
        };
        const { events, get } = place(respond, {
          metrics: true, nowMs: clock.nowMs, readRegion: () => "iad1",
          prefersMarkdown: (accept) => { clock.wait(0.25); return accept === "text/markdown"; },
          htmlToMarkdown: (html, given) => { clock.wait(1.5); return converter(html, given); },
        });
        const started = clock.ms;
        const response = await get(WANTS_MARKDOWN);
        assert.equal(clock.ms - started, 203.75, "the page, its two chunks and its end were waited for once");
        assert.deepEqual(events, [wanted({ processingUs: 3750, region: "iad1" })]);
        if (isMiddleware && body === CLEAN) assert.equal(response.headers.get("x-middleware-next"), "1");
        else assert.equal(await response.text(), body);
        assert.equal(pulls, 3);
      }
    });

    test(`${label}: a page that core refuses is never converted, however clean its HTML is`, async () => {
      const shell = '<!doctype html><html><head><title>Kestrel</title></head><body><div id="root"></div></body></html>';
      const refused = {
        private: respondWith(CLEAN, { "cache-control": "private" }), "no-store": respondWith(CLEAN, { "cache-control": "public, no-store" }),
        "no-transform": respondWith(CLEAN, { "cache-control": "public, no-transform" }), "not public": respondWith(CLEAN, { "cache-control": "max-age=60" }),
        "no cache-control": respondWith(CLEAN, { "cache-control": null }), "malformed cache-control": respondWith(CLEAN, { "cache-control": 'public, a="' }),
        "private for a CDN": respondWith(CLEAN, { "cdn-cache-control": "private" }), "Set-Cookie": respondWith(CLEAN, { "set-cookie": "a=b" }),
        Signature: respondWith(CLEAN, { signature: "sig1=:eA==:" }), "Signature-Input": respondWith(CLEAN, { "signature-input": "sig1=()" }),
        "404": respondWith(CLEAN, { status: 404 }), "203": respondWith(CLEAN, { status: 203 }), "another charset": respondWith(CLEAN, { "content-type": "text/html; charset=iso-8859-1" }),
        "not HTML": respondWith(CLEAN, { "content-type": "text/plain" }), "SPA shell": respondWith(shell), "too little text": respondWith("<!doctype html><p>Plans</p>"),
        "truncated markup": respondWith(CLEAN.slice(0, CLEAN.lastIndexOf("<a href") + 4)), "invalid UTF-8": respondWith(Buffer.concat([Buffer.from(CLEAN), Buffer.from([0xff])])),
        "over core's limit": respondWith(CLEAN.replace("</body>", `<p>${"x".repeat(core.DEFAULT_MAX_BYTES)}</p></body>`)), empty: respondWith(""),
      };
      for (const metrics of [false, true]) {
        for (const [name, respond] of Object.entries(refused)) {
          let conversions = 0;
          const { events, get } = place(respond, { metrics, htmlToMarkdown: () => { conversions++; return "# x"; } });
          const response = await get(WANTS_MARKDOWN);
          if (isMiddleware) assert.equal(response.headers.get("x-middleware-next"), "1", name);
          else assert.deepEqual(await bytesOf(response), await bytesOf(await respond()), name);
          assert.equal(conversions, 0, name);
          assert.ok(events.length === 1 && events[0].result !== "compact" && events[0].reason !== "no_change", name);
        }
      }
    });
  }

  test("requests that core refuses get no Markdown of a clean page either", async () => {
    for (const cache of [undefined, true]) {
      const { events, get } = markdownHandler({ upstream: respondWith(CLEAN), cache, htmlToMarkdown: () => "# x" });
      for (const [headers, path] of [[{ range: "bytes=0-9" }], [{ cookie: "a=b" }], [{ "cache-control": "no-transform" }], [{ "cf-access-other": "x" }], [{}, `${PRICING}?a=1`]]) {
        assert.equal(await (await get({ ...WANTS_MARKDOWN, ...headers }, path)).text(), CLEAN, JSON.stringify(headers));
      }
      assert.equal(events.every((event) => event.result === "original" && event.metrics.format === "html"), true);
    }
  });

  test("with markdown off a clean page is the original for every reader", async () => {
    const respond = respondWith(CLEAN);
    for (const metrics of [false, true]) {
      const { events, get } = markdownHandler({ markdown: false, metrics, upstream: respond, htmlToMarkdown: () => assert.fail("converted") });
      assert.deepEqual(await bytesOf(await get(WANTS_MARKDOWN)), await bytesOf(await respond()));
      assert.equal(events[0].reason, "no_change");
    }
  });

  test("a body that fetch decoded: Markdown says nothing of its encoding, and the original is still whole without it", async () => {
    for (const metrics of [false, true]) {
      const respond = async () => new Response(slowBody(CLEAN, async () => {}), { headers: { ...PUBLIC, "content-encoding": "br", "content-length": "99" } });
      const options = { upstream: respond, decodedUpstream: true, siteOrigin: ORIGIN_URL, metrics };
      const markdown = await markdownHandler(options).get(WANTS_MARKDOWN);
      assert.deepEqual(Object.fromEntries(markdown.headers), { ...WANTED, vary: "User-Agent, Accept" });
      assert.equal(await markdown.text(), MARKDOWN);
      for (const headers of [WANTS_MARKDOWN, {}]) {
        const original = await markdownHandler({ ...options, htmlToMarkdown: () => null }).get(headers);
        assert.deepEqual([Object.fromEntries(original.headers), await original.text()], [PUBLIC, CLEAN]);
      }
    }
  });

  test("a 200 to a conditional request is converted too", async () => {
    const { events, get } = markdownHandler({ upstream: respondWith(CLEAN, { etag: '"v2"' }), siteOrigin: ORIGIN_URL, loadPage: () => assert.fail("loaded") });
    const response = await get({ ...WANTS_MARKDOWN, "if-none-match": '"v1"' });
    assert.deepEqual([response.headers.get("etag"), await response.text()], [null, MARKDOWN]);
    assert.deepEqual(events, [MARKDOWN_EVENT()]);
  });

  test("middleware: an HTML string works like a Response, and the site's own headers join either", async () => {
    const siteHeaders = { "Content-Security-Policy": "default-src 'none'", "X-Robots-Tag": "index, follow, googlebot: follow", Link: '</a.css>; rel="preload"', "X-Content-Type-Options": "allow" };
    for (const loadPage of [() => CLEAN, respondWith(CLEAN, { ...STALE, ...LEAKY, vary: null })]) {
      const { events, get } = middlewareWith({ loadPage, responseHeaders: siteHeaders });
      const response = await get(WANTS_MARKDOWN);
      assert.deepEqual(Object.fromEntries(response.headers), {
        ...WANTED, vary: "User-Agent, Accept", "content-security-policy": "default-src 'none'",
        "x-robots-tag": "noindex, nofollow, googlebot: follow", link: `</a.css>; rel="preload", ${WANTED.link}`,
      });
      assert.equal(await response.text(), MARKDOWN);
      assert.equal((await get()).headers.get("x-middleware-next"), "1");
      assert.deepEqual(events, [MARKDOWN_EVENT(), HTML_EVENT()]);
    }
  });
});

// ---------------------------------------------------------------- bodies that core gives up on

/**
 * A page body that sends `chunks` when asked for them, and then stays open: only finish() sends `tail` and
 * closes it. So whatever settles before finish() did not wait for the end.
 */
function openBody(chunks, tail, onChunk = () => {}) {
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  const queue = [...chunks];
  const body = { pulls: 0, finish };
  body.stream = new ReadableStream({
    async pull(controller) {
      body.pulls++;
      if (queue.length > 0) {
        onChunk();
        controller.enqueue(new Uint8Array(queue.shift()));
        return;
      }
      await finished;
      controller.enqueue(new Uint8Array(tail));
      controller.close();
    },
  });
  return body;
}

/** What `answer` gives. It fails, and does not hang, when the answer waits for a body that is still open. */
async function beforeTheEnd(answer, label) {
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: waited for the end of the body`)), 2000);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

describe("vercel: a body that core gives up on is passed on before it ends", () => {
  const HEADERS = { "cache-control": "public, max-age=300", "content-type": HTML_TYPE, etag: '"v1"', vary: "Accept-Encoding" };
  const TAIL = Buffer.from("the end</p></body></html>");
  const FILLER = Buffer.alloc(64 * 1024, "x");
  const OPENING = Buffer.from("<!doctype html><html><body><h1>Plans</h1><p>".padEnd(FILLER.length, "x"));
  const LIMIT_CHUNKS = core.DEFAULT_MAX_BYTES / FILLER.length;
  /** [label, the chunks up to the one that decides, the reason] */
  const BODIES = [
    ["gzip", [gzipSync(PRICING_HTML)], "binary_body"],
    ["zstd, its signature in two chunks", [[0x28, 0xb5], [0x2f, 0xfd, 0x24]], "binary_body"],
    ["a leading NUL", [[0x00, 0x63, 0x02]], "binary_body"],
    ["a control byte in the second chunk", [Buffer.from("<!doctype html><p>Plans"), [0x0c, 0x01]], "binary_body"],
    ["over core's limit", [OPENING, ...Array(LIMIT_CHUNKS).fill(FILLER)], "too_large"],
  ].map(([label, chunks, reason]) => [label, chunks.map((chunk) => Buffer.from(chunk)), reason]);
  /** [label, (respond, options) => a function that answers requests, whether it is the middleware] */
  const PLACES = [
    ["createHandleRequest", (respond, options) => createHandleRequest({ upstream: respond, ...options })],
    ["createHandleRequest, cache", (respond, options) => createHandleRequest({ upstream: respond, cache: true, ...options })],
    ["createHandleRequest, loadPage", (respond, options) => createHandleRequest({ upstream: () => assert.fail("no self-fetch"), loadPage: () => respond(), ...options })],
    ["createMiddleware", (respond, options) => createMiddleware({ loadPage: () => respond(), ...options }), true],
  ];
  const ask = (place, body, events, options) => place(async () => new Response(body.stream, { headers: HEADERS }), {
    paths: ENROLLED_PATHS, markdown: true, htmlToMarkdown: () => assert.fail("converted"), readRegion: () => "iad1",
    analytics: { onEvent: (event) => { events.push(event); }, now: () => EVENT_TS }, ...options,
  });
  const sizeOf = (chunks) => chunks.reduce((sum, chunk) => sum + chunk.length, 0);

  test("the fixtures are what they say", () => {
    const [, big] = BODIES.at(-1);
    assert.equal(sizeOf(big.slice(0, -1)), core.DEFAULT_MAX_BYTES);
    assert.equal(sizeOf(big), core.DEFAULT_MAX_BYTES + FILLER.length);
  });

  for (const [label, place, isMiddleware] of PLACES) {
    test(`${label}: the same early answer with metrics on or off, from one read of the body`, async (t) => {
      const clones = t.mock.method(Response.prototype, "clone").mock;
      const reads = t.mock.method(ReadableStreamDefaultReader.prototype, "read").mock;
      for (const [name, decisive, reason] of BODIES) {
        const chunks = [...decisive, ...Array(8).fill(FILLER)]; // more is there at once, for anyone who asks
        for (const headers of [{}, WANTS_MARKDOWN]) { // Markdown never goes through the cache
          const pulls = [];
          for (const metrics of [false, true]) {
            const what = `${name}, metrics ${metrics}, ${JSON.stringify(headers)}`;
            const body = openBody(chunks, TAIL);
            const events = [];
            const route = ask(place, body, events, { metrics, nowMs: metrics ? () => 7 : () => assert.fail("read the clock") });
            clones.resetCalls();
            reads.resetCalls();
            const response = await beforeTheEnd(route(makeRequest({ path: "/pricing", ua: READER_UA, headers })), what);
            assert.deepEqual([clones.callCount(), reads.callCount()], [1, decisive.length], `${what}: only core reads, and only up to the chunk that decides`);
            assert.ok(body.pulls < chunks.length, `${what}: ${body.pulls} pulls`);
            pulls.push(body.pulls);
            assert.deepEqual(events, [
              v1Event({ result: "original", reason }, measured({ format: "html", ...(metrics && { processingUs: null, region: "iad1" }) })),
            ], what);
            assert.deepEqual(validateEvent(events[0]), { ok: true }, what);

            body.finish();
            if (isMiddleware) {
              assert.deepEqual([[...response.headers], response.body], [[["x-middleware-next", "1"]], null], what);
            } else {
              assert.deepEqual([response.status, Object.fromEntries(response.headers)], [200, HEADERS], what);
              assert.ok(Buffer.from(await response.arrayBuffer()).equals(Buffer.concat([...chunks, TAIL])), `${what}: every byte of the original`);
            }
          }
          assert.equal(pulls[0], pulls[1], `${name}: measuring asks for nothing more`);
        }
      }
    });

    test(`${label}: the wait for such a body is not in the time`, async () => {
      for (const [name, chunks] of BODIES) {
        const clock = virtualClock();
        const events = [];
        const body = openBody(chunks, TAIL, () => clock.wait(50));
        const route = ask(place, body, events, {
          metrics: true, nowMs: clock.nowMs, prefersMarkdown: () => { clock.wait(0.25); return false; },
        });
        await beforeTheEnd(route(makeRequest({ path: "/pricing", ua: READER_UA })), name);
        body.finish();
        assert.equal(clock.ms, 1000 + chunks.length * 50 + 0.25, `${name}: the waits were real`);
        assert.deepEqual(events.map((event) => event.metrics.processingUs), [250], name);
      }
    });
  }
});

// ---------------------------------------------------------------- headers that Markdown needs

describe("vercel: nosniff, robots and canonical headers of Markdown", () => {
  test("nothing the site sets weakens nosniff on Markdown, and its HTML keeps the site's value", async () => {
    for (const value of ["", "allow", "foo", "nosniff", "NoSniff", "nosniff, allow"]) {
      const own = { "x-content-type-options": value };
      for (const metadata of [undefined, {}, { canonicalUrl: `${ORIGIN_URL}/`, metaRobotsDirectives: ["noindex"] }]) {
        assert.equal(buildMarkdownResponseHeaders(own, metadata)["x-content-type-options"], "nosniff", value);
      }
      assert.deepEqual(own, { "x-content-type-options": value }, "the site's object is not changed");
      for (const page of [kestrelPage(), cleanPage()]) {
        const respond = respondWith(page, own);
        for (const source of [{ upstream: respond }, { upstream: respond, cache: true }, { loadPage: respond }]) {
          const { get } = markdownHandler(source);
          const markdown = await get(WANTS_MARKDOWN);
          assert.deepEqual([markdown.headers.get("content-type"), markdown.headers.get("x-content-type-options")], [MARKDOWN_TYPE, "nosniff"], value);
          assert.equal((await get()).headers.get("x-content-type-options"), value);
        }
        for (const options of [{ loadPage: () => page, responseHeaders: own }, { loadPage: respond }]) {
          const middleware = createMiddleware({ paths: ENROLLED_PATHS, markdown: true, htmlToMarkdown, ...options });
          const markdown = await middleware(makeRequest({ path: "/pricing", ua: READER_UA, headers: WANTS_MARKDOWN }));
          assert.deepEqual([markdown.headers.get("content-type"), markdown.headers.get("x-content-type-options")], [MARKDOWN_TYPE, "nosniff"], value);
        }
      }
    }
    for (const base of [undefined, null, {}]) assert.deepEqual(buildMarkdownResponseHeaders(base), { "x-content-type-options": "nosniff" });
  });

  // [the site's X-Robots-Tag, the page's rules, what Markdown says]
  const ROBOTS = [
    ["index, follow", ["nofollow"], "index, nofollow"], ["index, follow", ["none"], "none"], ["all, FOLLOW", ["noindex", "nofollow"], "noindex, nofollow"],
    ["index, follow", ["noindex"], "follow, noindex"], ["follow", ["noindex", "follow"], "follow, noindex"],
    ["all", ["nofollow"], "nofollow"],
    ["Follow, noarchive", ["nofollow"], "noarchive, nofollow"], ["nofollow", ["none"], "nofollow, none"], ["NoFollow", ["nofollow"], "NoFollow"],
    // A crawler's own rules, and everything after its name, stay as they are.
    ["googlebot: follow", ["nofollow"], "nofollow, googlebot: follow"], ["googlebot: follow", ["none"], "none, googlebot: follow"],
    ["bingbot: index, follow", ["none"], "none, bingbot: index, follow"], ["follow, googlebot: follow, index", ["noindex", "nofollow"], "noindex, nofollow, googlebot: follow, index"],
    ["index, follow, googlebot: index, follow, bingbot: all, follow", ["none"], "none, googlebot: index, follow, bingbot: all, follow"],
    ["max-snippet: 20, follow, otherbot: follow", ["nofollow", "max-snippet:20"], "max-snippet: 20, nofollow, otherbot: follow"],
    ["follow", ["noarchive"], "follow, noarchive"], ["follow", ["max-snippet:-1", "index"], "follow, max-snippet:-1, index"],
    ["index, follow", [], "index, follow"], ["index, follow", null, "index, follow"], ["", ["none"], "none"], [null, ["nofollow"], "nofollow"], [null, [], null],
  ];
  test("a general rule that the page contradicts is dropped, and never one for a single crawler; core agrees", () => {
    for (const [own, directives, expected] of ROBOTS) {
      const label = JSON.stringify([own, directives]);
      assert.equal(mergeRobotsTag(own, directives), expected, label);
      assert.equal(coreMergeRobotsTag(own, directives), expected, `core: ${label}`);
    }
    for (const [own, directives, expected] of [
      ["index, follow", ["NoFollow"], "index, NoFollow"], ["index, follow, googlebot: follow", ["NONE"], "NONE, googlebot: follow"], ["all, follow", ["NoIndex"], "follow, NoIndex"],
    ]) assert.equal(mergeRobotsTag(own, directives), expected, "in any case");
  });

  test("both reach the reader with Markdown, next to the page's canonical URL, and HTML keeps the site's header", async () => {
    const canonical = '<link rel="canonical" href="https://docs.example.org/plans">';
    const link = '<https://docs.example.org/plans>; rel="canonical"';
    for (const [content, own, robots] of [
      ["nofollow", "index, follow, googlebot: follow", "index, nofollow, googlebot: follow"], ["NONE", "all, follow, bingbot: index, follow", "none, bingbot: index, follow"],
    ]) {
      const head = `${canonical}<meta name="robots" content="${content}">`;
      for (const page of [kestrelPage(head), cleanPage(head)]) {
        for (const [ownLink, wantedLink] of [
          [null, link], ['</a.css>; rel="preload"', `</a.css>; rel="preload", ${link}`], ['<https://a.example/>; rel="canonical"', '<https://a.example/>; rel="canonical"'],
        ]) {
          const respond = respondWith(page, { "x-robots-tag": own, link: ownLink });
          const { get } = markdownHandler({ upstream: respond, siteOrigin: ORIGIN_URL });
          const middleware = createMiddleware({ paths: ENROLLED_PATHS, markdown: true, htmlToMarkdown, siteOrigin: ORIGIN_URL, loadPage: respond });
          for (const response of [await get(WANTS_MARKDOWN), await middleware(makeRequest({ path: "/pricing", ua: READER_UA, headers: WANTS_MARKDOWN }))]) {
            assert.deepEqual([response.headers.get("content-type"), response.headers.get("x-robots-tag"), response.headers.get("link")], [MARKDOWN_TYPE, robots, wantedLink]);
          }
          const html = await get();
          assert.deepEqual([html.headers.get("x-robots-tag"), html.headers.get("link")], [own, ownLink]);
        }
      }
    }
  });
});

describe("vercel middleware: opt-in Markdown and metrics", () => {
  const request = (headers = {}, path = "/pricing") => new Request(ORIGIN_URL + path, { headers: { "user-agent": READER_UA, ...headers } });
  function middlewareWith(options = {}) {
    const events = [];
    const middleware = createMiddleware({
      paths: ENROLLED_PATHS, loadPage: () => kestrelPage(), htmlToMarkdown,
      analytics: { onEvent: (event) => { events.push(event); }, now: () => EVENT_TS }, ...options,
    });
    return { events, get: (headers, path) => middleware(request(headers, path)) };
  }
  const continues = (response) => response.headers.get("x-middleware-next") === "1";
  const SIZES = { htmlBytesBefore: Buffer.byteLength(kestrelPage()), htmlBytesAfter: Buffer.byteLength(core.optimizeHtml(kestrelPage())) };

  test("off by default: compact HTML, Vary: User-Agent, 10-key events and no hook runs", async () => {
    const hook = () => assert.fail("a hook ran");
    for (const off of [{}, { markdown: false, metrics: false }]) {
      const { events, get } = middlewareWith({ nowMs: hook, readRegion: hook, htmlToMarkdown: hook, prefersMarkdown: hook, ...off });
      const response = await get(WANTS_MARKDOWN);
      assert.deepEqual(Object.fromEntries(response.headers), { "content-type": HTML_TYPE, "cache-control": "private, no-store", vary: "User-Agent" });
      assert.ok(continues(await get({ range: "bytes=0-9" })));
      assert.deepEqual(events, [v1Event(SIZES), v1Event({ result: "original", reason: "unsafe_request_header" })]);
      for (const event of events) assert.deepEqual(Object.keys(event), V1_KEYS);
    }
  });

  test("Markdown and HTML both vary on Accept, whether loadPage gives a string or a Response", async () => {
    const page = kestrelPage();
    for (const loadPage of [() => page, respondWith(page, { vary: null })]) {
      const { events, get } = middlewareWith({ markdown: true, loadPage });
      for (const [accept, type, body] of [
        ["text/html", HTML_TYPE, core.optimizeHtml(page)], ["text/markdown", MARKDOWN_TYPE, markdownOf(page)],
        ["text/markdown, text/html", HTML_TYPE, core.optimizeHtml(page)], ["text/markdown, text/html;q=0.9", MARKDOWN_TYPE, markdownOf(page)],
        ["*/*", HTML_TYPE, core.optimizeHtml(page)], ["text/*", HTML_TYPE, core.optimizeHtml(page)],
      ]) {
        assert.deepEqual(await textOf(await get({ accept })), { status: 200, type, vary: "User-Agent, Accept", body }, accept);
        assert.deepEqual(events.pop(), v1Event(
          { htmlBytesBefore: Buffer.byteLength(page), htmlBytesAfter: Buffer.byteLength(body) }, measured({ format: type === HTML_TYPE ? "html" : "markdown" }),
        ), accept);
      }
    }
  });

  test("the site's responseHeaders apply first, and the page's canonical and robots rules join them", async () => {
    const page = kestrelPage('<link rel="canonical" href="https://docs.example.org/plans"><meta name="robots" content="noindex, follow">');
    const canonical = '<https://docs.example.org/plans>; rel="canonical"';
    const { get } = middlewareWith({
      markdown: true, siteOrigin: ORIGIN_URL, loadPage: () => page,
      responseHeaders: { "Content-Security-Policy": "default-src 'none'", "X-Robots-Tag": "noarchive", Link: '</a.css>; rel="preload"' },
    });
    const markdown = await get(WANTS_MARKDOWN);
    assert.deepEqual(Object.fromEntries(markdown.headers), {
      "content-type": MARKDOWN_TYPE, "cache-control": "private, no-store", vary: "User-Agent, Accept", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'", "x-robots-tag": "noarchive, noindex, follow", link: `</a.css>; rel="preload", ${canonical}`,
    });
    assert.equal(await markdown.text(), markdownOf(page, `${ORIGIN_URL}/pricing`));
    assert.equal((await get()).headers.get("x-robots-tag"), "noarchive");

    const plain = await middlewareWith({ markdown: true }).get(WANTS_MARKDOWN);
    assert.deepEqual([plain.headers.get("x-robots-tag"), plain.headers.get("link")], [null, null], "an indexable page stays indexable");
    const own = await middlewareWith({ markdown: true, siteOrigin: ORIGIN_URL, responseHeaders: { link: canonical } }).get(WANTS_MARKDOWN);
    assert.equal(own.headers.get("link"), canonical, "the site's own canonical wins");
  });

  test("a converter that returns null, throws or saves nothing falls back to compact HTML", async () => {
    const want = await bytesOf(await middlewareWith({ markdown: true }).get());
    for (const converter of [() => null, () => { throw new Error("x"); }, async () => { throw new Error("x"); }, (html) => html, () => "a\0b"]) {
      const { events, get } = middlewareWith({ markdown: true, htmlToMarkdown: converter });
      assert.deepEqual(await bytesOf(await get(WANTS_MARKDOWN)), want);
      assert.deepEqual(events, [v1Event(SIZES, measured({ format: "html" }))]);
    }
  });

  test("exact microseconds without the wait for loadPage, its body or the sink", async () => {
    const clock = virtualClock();
    const events = [];
    const { get } = middlewareWith({
      markdown: true, metrics: true, nowMs: clock.nowMs, readRegion: () => "sfo1",
      loadPage: async () => {
        clock.wait(50);
        return new Response(slowBody(kestrelPage(), async () => { clock.wait(50); }), { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=60" } });
      },
      prefersMarkdown: (accept) => { clock.wait(0.25); return accept === "text/markdown"; },
      htmlToMarkdown: (html, options) => { clock.wait(1.5); return htmlToMarkdown(html, options); },
      analytics: { onEvent: (event) => { clock.wait(1000); events.push(event); }, now: () => EVENT_TS },
    });
    for (const headers of [{}, WANTS_MARKDOWN]) {
      const response = await get(headers);
      for (const name of ["server-timing", "x-marque-region"]) assert.equal(response.headers.has(name), false, name);
    }
    assert.deepEqual(events.map((e) => e.metrics), [
      measured({ format: "html", processingUs: 250, region: "sfo1" }), measured({ format: "markdown", processingUs: 1750, region: "sfo1" }),
    ]);
  });

  test("continuing to the static file says a format only for a page it has seen; errors say none", async (t) => {
    setRegion(t, "iad1");
    const plain = `<!doctype html><html><head><title>Kestrel</title></head><body><p>Starter is $19 per seat per month.</p></body></html>`;
    for (const [label, loadPage, headers, fields, format] of [
      ["bypass", () => assert.fail("loaded"), { "cf-access-other": "x" }, { result: "original", reason: "unsafe_request_header" }, null],
      ["no page", () => null, {}, { result: "original", reason: "variant_unavailable" }, null],
      ["unchanged page", () => plain, { accept: "text/html" }, { result: "original", reason: "no_change", htmlBytesBefore: plain.length, htmlBytesAfter: plain.length }, "html"],
      ["JSON", respondWith("{}", { "content-type": "application/json" }), {}, { result: "original", reason: "not_html" }, null],
      ["404", respondWith("gone", { status: 404 }), {}, { result: "error", reason: "upstream_4xx" }, null],
      ["loadPage throws", () => { throw new Error("x"); }, {}, { result: "error", reason: "adapter_error" }, null],
      ["loadPage gives a number", () => 42, {}, { result: "error", reason: "adapter_error" }, null],
    ]) {
      for (const markdown of [true, false]) {
        let ms = 7;
        for (const [nowMs, isMoving] of [[() => ms, false], [() => ++ms, true]]) {
          const { events, get } = middlewareWith({ markdown, metrics: true, nowMs, loadPage });
          assert.ok(continues(await get({ ...WANTS_MARKDOWN, ...headers })), label);
          const { processingUs } = events[0].metrics;
          assert.ok(isMoving ? processingUs >= 1000 : processingUs === null, `${label}: ${processingUs}`);
          assert.deepEqual(events, [v1Event(fields, measured({ format, processingUs, region: "iad1" }))], label);
          assert.deepEqual(validateEvent(events[0]), { ok: true }, label);
        }
      }
      const { events, get } = middlewareWith({ metrics: true, nowMs: () => NaN, readRegion: () => "nowhere", loadPage });
      await get(headers);
      assert.deepEqual(events, [v1Event(fields, measured({ format }))], label);
    }
  });
});
