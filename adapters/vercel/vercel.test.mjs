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
import {
  assertOptimized, assertPassthrough, makeRequest, registerAcceptanceSuite,
} from "../../integration/acceptance/harness.mjs";
import { NON_READER_USER_AGENTS, USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import { ACCOUNT_HTML, PRICING_HTML } from "../../integration/site/pages.mjs";
import {
  BYPASS_HEADER, FRAMEWORK_HEADERS, createHandleRequest, createHandler, marqueHeaders, marqueRewrites, matchRewrite,
} from "./index.mjs";
import { CACHE_STATUS_HEADERS, INTERNAL_ROUTING_HEADERS } from "./handler.mjs";
import {
  HANDLER_ONLY_HEADERS, MISSING_HEADERS, READER_TOKENS, READER_UA_VALUE, ROOT_SEGMENT, VERCEL_MAX_MISSING,
  compileHasValue, conditionsMatch,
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

describe("vercel: page source failures and ineligible prerendered pages", () => {
  const NEXT_PRERENDERED = Object.freeze({
    "content-type": "text/html; charset=utf-8",
    "cache-control": "s-maxage=31536000", // what Next emits for a static page.js: no `public`
    etag: '"next-prerender"',
    vary: "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
    "x-nextjs-cache": "HIT",
    "x-nextjs-prerender": "1",
    "x-nextjs-stale-time": "300",
    "x-vercel-cache": "HIT",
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

  test("reader GET on a static prerendered page.js (s-maxage without public) passes through unchanged", async () => {
    const upstream = spy(async () => new Response(PRICING_HTML, { headers: NEXT_PRERENDERED }));
    const handlers = createHandler({ paths: ENROLLED_PATHS, upstream });
    const route = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    for (const [label, response] of [
      ["handler", await handlers.GET(handlerRequest("/api/marque/pricing"))],
      ["routed", await route(makeRequest({ path: "/pricing", ua: READER_UA }))],
    ]) {
      assert.equal(response.status, 200, label);
      // Every header, including the cache-status ones removed only from optimized responses.
      assert.deepEqual(Object.fromEntries(response.headers), { ...NEXT_PRERENDERED }, label);
      assert.equal(await response.text(), PRICING_HTML, label);
    }
    assert.equal(upstream.calls.length, 2, "one self-fetch each");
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
    ["prerendered page.js without public", "", {}, html(PRICING_HTML, { "cache-control": "s-maxage=31536000" }), "original", "cache_control_not_public"],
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
