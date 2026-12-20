import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldOptimize } from "./index.mjs";
import { parseDirectives, directives, responseEligibility, CDN_CACHE_HEADERS } from "./policy.mjs";

const PATHS = ["/pricing", "/guides/migration"];

function req(path = "/pricing", { method = "GET", agent = "ChatGPT-User/1.0", headers = {} } = {}) {
  return new Request("https://aster.example" + path, { method, headers: { "User-Agent": agent, ...headers } });
}

test("eligible GET for an enrolled path from a reader", () => {
  assert.equal(shouldOptimize(req(), PATHS), true);
  assert.equal(shouldOptimize(req("/guides/migration"), PATHS), true);
  assert.equal(shouldOptimize(req("/pricing", { agent: "Claude-User" }), PATHS), true);
});

test("invalid inputs return false without throwing", () => {
  for (const [request, paths] of [
    [undefined, PATHS],
    [null, PATHS],
    [{}, PATHS],
    ["https://aster.example/pricing", PATHS],
    [{ url: "not a url", method: "GET", headers: new Headers({ "user-agent": "Claude-User" }) }, ["/pricing"]],
    [req(), undefined],
    [req(), null],
    [req(), []],
    [req(), "/pricing"],
    [req(), new Set(["/pricing"])],
    [req(), [null, 42, {}]],
  ]) assert.equal(shouldOptimize(request, paths), false);
});

test("only GET is eligible", () => {
  for (const method of ["POST", "HEAD", "PUT", "OPTIONS", "DELETE", "PATCH"]) {
    assert.equal(shouldOptimize(req("/pricing", { method }), PATHS), false, method);
  }
});

test("paths match exactly", () => {
  for (const path of [
    "/pricing?preview=1",
    "/pricing?a",
    "/pricing?=",
    "/pricing?=1",
    "/pricing?&",
    "/pricing??",
    "/pricing/?",
    "/pricing/",
    "/pricing/extra",
    "/pricingx",
    "/Pricing",
    "/PRICING",
    "//pricing",
    "/%70ricing",
    "/guides%2Fmigration",
    "/guides/migration/",
    "/guides",
    "/",
    "/x/pricing",
  ]) assert.equal(shouldOptimize(req(path), PATHS), false, path);
});

test("dot segments are normalised by URL parsing before matching", () => {
  // Request URLs are already normalised, so these are the same resource.
  assert.equal(new URL(req("/guides/../pricing").url).pathname, "/pricing");
  assert.equal(shouldOptimize(req("/guides/../pricing"), PATHS), true);
  assert.equal(shouldOptimize(req("/pricing/../admin"), PATHS), false);
});

test("a fragment or an empty trailing ? counts as no query parameters", () => {
  assert.equal(shouldOptimize(req("/pricing#plans"), PATHS), true);
  assert.equal(shouldOptimize(req("/pricing?"), PATHS), true);
  assert.equal(shouldOptimize(req("/pricing?#plans"), PATHS), true);
  assert.equal(shouldOptimize(req("/guides/migration?"), PATHS), true);
  assert.equal(new URL(req("/pricing?").url).search, "");
  // A trailing slash is still a different path, with or without "?".
  assert.equal(shouldOptimize(req("/pricing/?"), PATHS), false);
  assert.equal(shouldOptimize(req("/pricing?preview=1#plans"), PATHS), false);
});

test("unsupported user agents", () => {
  for (const agent of ["Mozilla/5.0", "GPTBot", "ClaudeBot", "OAI-SearchBot", "PerplexityBot", "NotChatGPT-User", "Claude-UserPreview", ""]) {
    assert.equal(shouldOptimize(req("/pricing", { agent }), PATHS), false, agent);
  }
  const noAgent = new Request("https://aster.example/pricing");
  assert.equal(shouldOptimize(noAgent, PATHS), false);
});

test("auth, cookies, partial and preview/bypass headers disable the rewrite", () => {
  for (const headers of [
    { Cookie: "a=b" },
    { Cookie: "__prerender_bypass=1; __next_preview_data=x" },
    { Authorization: "Bearer dummy" },
    { "Proxy-Authorization": "Basic dummy" },
    { Range: "bytes=0-10" },
    { "If-Range": '"v1"' },
    { "Poppy-Session": "opaque" },
    { "X-Prerender-Revalidate": "token" },
    { "X-Prerender-Revalidate-If-Generated": "1" },
    { "X-Vercel-Protection-Bypass": "secret" },
    { "X-Vercel-Set-Bypass-Cookie": "true" },
    { "X-Draft-Mode": "1" },
    { "X-Preview": "1" },
    { "X-Preview-Token": "t" },
    { "Cf-Access-Jwt-Assertion": "jwt" },
    { "CF-Access-Client-Id": "id" },
    { "CF-Access-Client-Secret": "s" },
  ]) assert.equal(shouldOptimize(req("/pricing", { headers }), PATHS), false, JSON.stringify(headers));
});

test("Next.js / React Server Components framework headers disable the rewrite", () => {
  for (const headers of [
    { RSC: "1" },
    { "Next-Router-State-Tree": "%5B%22%22%5D" },
    { "Next-Router-Prefetch": "1" },
    { "Next-Router-Segment-Prefetch": "/_tree" },
    { "Next-Action": "7f3a9c" },
    { "X-Nextjs-Data": "1" },
    { "X-Middleware-Subrequest": "middleware" },
  ]) {
    assert.equal(shouldOptimize(req("/pricing", { headers }), PATHS), false, JSON.stringify(headers));
    assert.equal(shouldOptimize(req("/pricing", { agent: "Claude-User", headers }), PATHS), false, JSON.stringify(headers));
  }
  // Control: the same reader request without a framework header is eligible.
  assert.equal(shouldOptimize(req("/pricing"), PATHS), true);
});

test("request Cache-Control no-transform disables the rewrite", () => {
  for (const value of ["no-transform", "No-Transform", "max-age=0, no-transform", "no-transform, no-cache", ' no-transform ']) {
    assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": value } }), PATHS), false, value);
  }
  for (const value of ["no-cache", "max-age=0", "x-no-transform", "no-transformx"]) {
    assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": value } }), PATHS), true, value);
  }
});

test("escaped backslashes at the end of quoted Cache-Control values close the quote", () => {
  for (const value of ['public, ext="foo\\\\", private', 'ext="\\\\", no-transform', 'a="x\\"y", no-transform']) {
    // request side: no-transform must still be seen
    if (value.includes("no-transform")) {
      assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": value } }), PATHS), false, value);
    }
  }
  assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": 'ext="a, no-transform"' } }), PATHS), true);
});

test("malformed request Cache-Control (unclosed quote or dangling escape) fails closed", () => {
  for (const value of ['ext="unclosed, no-transform', 'ext="dangling\\', 'max-age=0, ext="a\\"b', '"']) {
    assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": value } }), PATHS), false, value);
  }
  // Well-formed quoted values still parse normally.
  for (const value of ['ext="a, no-transform"', 'ext="a\\\\"', "max-age=0"]) {
    assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": value } }), PATHS), true, value);
  }
});

// --- Strict RFC 9111 directive grammar ------------------------------------------

const VALID_DIRECTIVES = [
  ["public, max-age=60", ["public", "max-age"]],
  ["max-age=0,,no-transform", ["max-age", "no-transform"]],
  [" , public ,\tmax-age=60 , ", ["public", "max-age"]],
  ['public, max-age="60"', ["public", "max-age"]],
  ['public, no-cache="Set-Cookie, Authorization"', ["public", "no-cache"]],
  ['public, ext="a\\,b;\\"c\\\\d", max-age=60', ["public", "ext", "max-age"]],
  ['max-age=600, content="ESI/1.0"', ["max-age", "content"]],
  ["cache-maxage=600", ["cache-maxage"]],
  ['public, private="Set-Cookie"', ["public", "private"]],
  ['ext="", PUBLIC', ["ext", "public"]],
];

const MALFORMED_DIRECTIVES = [
  'public, ext="unclosed, private, other="unclosed', // two combined lines, even quote count
  'public, "private"',
  'public, ext=a"b, private, c"d',
  'public, ext="foo"bar, private',
  "public, ext=",
  "public, ext= , private",
  "public, =1",
  "public, foo bar, max-age=60",
  'ext="unclosed, private',
  'ext="dangling\\',
  'max-age=0, ext="a\\"b',
  '"',
  'ext=a\\b, private',
  "public; private",
  "public, max-age=60 60",
];

test("parseDirectives accepts the RFC 9111 grammar, including quoted punctuation and empty list elements", () => {
  assert.deepEqual(parseDirectives(null), { names: new Set(), malformed: false });
  assert.deepEqual(parseDirectives(""), { names: new Set(), malformed: false });
  for (const [value, names] of VALID_DIRECTIVES) {
    const parsed = parseDirectives(value);
    assert.equal(parsed.malformed, false, value);
    assert.deepEqual([...parsed.names], names, value);
    assert.deepEqual(directives(value), new Set(names), value);
  }
});

test("parseDirectives fails closed on any grammar violation, even-count quotes included", () => {
  for (const value of MALFORMED_DIRECTIVES) {
    assert.deepEqual(parseDirectives(value), { names: new Set(), malformed: true }, value);
    assert.equal(directives(value).size, 0, value);
  }
});

test("combined request Cache-Control lines with even-count malformed quotes fail closed", () => {
  const headers = new Headers({ "User-Agent": "Claude-User/1.0" });
  headers.append("Cache-Control", 'ext="unclosed');
  headers.append("Cache-Control", 'no-transform, other="unclosed');
  const request = new Request("https://aster.example/pricing", { headers });
  assert.equal(shouldOptimize(request, PATHS), false);

  for (const value of MALFORMED_DIRECTIVES) {
    assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": value } }), PATHS), false, value);
  }
  for (const [value] of VALID_DIRECTIVES.filter(([v]) => !v.includes("no-transform"))) {
    assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": value } }), PATHS), true, value);
  }
  assert.equal(shouldOptimize(req("/pricing", { headers: { "Cache-Control": "max-age=0,,no-transform" } }), PATHS), false);
});

function htmlResponse(headers) {
  return new Response("<p>x</p>", { status: 200, headers: { "Content-Type": "text/html", ...headers } });
}

test("responseEligibility: valid quoted values parse; malformed Cache-Control and CDN headers fail closed", () => {
  assert.notEqual(responseEligibility(htmlResponse({ "Cache-Control": 'public, no-cache="Set-Cookie, Authorization"' }), 1e6), null);
  assert.notEqual(responseEligibility(htmlResponse({ "Cache-Control": 'public, ext="a\\,b;\\"c\\\\d", max-age=60' }), 1e6), null);
  assert.notEqual(responseEligibility(htmlResponse({ "Cache-Control": "public, max-age=60", "Surrogate-Control": 'max-age=600, content="ESI/1.0"', "Edge-Control": "cache-maxage=600" }), 1e6), null);
  assert.equal(responseEligibility(htmlResponse({ "Cache-Control": 'public, private="Set-Cookie"' }), 1e6), null);

  for (const value of MALFORMED_DIRECTIVES) {
    assert.equal(responseEligibility(htmlResponse({ "Cache-Control": value }), 1e6), null, value);
  }
  for (const name of CDN_CACHE_HEADERS) {
    for (const value of MALFORMED_DIRECTIVES) {
      assert.equal(responseEligibility(htmlResponse({ "Cache-Control": "public, max-age=60", [name]: value }), 1e6), null, `${name}: ${value}`);
    }
  }
});
