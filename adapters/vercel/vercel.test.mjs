// Vercel / Next.js adapter: shared Kestrel acceptance suite plus Vercel-specific
// routing, loop, credential and install-path checks. Offline; real core.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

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
