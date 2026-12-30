import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldOptimize } from "./index.mjs";
import {
  parseDirectives, directives, isPublicCacheControl, responseEligibility, CDN_CACHE_HEADERS, DEFAULT_MAX_BYTES, UNSAFE_REQUEST_HEADERS,
  requestEligibility, inspectResponseEligibility, responseBlockers, inspectRequestDelivery, DELIVERY_MODES, defensiveAgentOptions,
  isNavigationRequest,
} from "./policy.mjs";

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

// --- Reasoned eligibility ---------------------------------------------------------

const REQUEST_REASONS = new Set([
  "invalid_input", "method_not_get", "path_not_enrolled", "query_string", "unsafe_request_header",
  "request_cache_control_malformed", "request_no_transform", "not_reader",
]);
const RESPONSE_REASONS = new Set([
  "invalid_response", "status_not_200", "not_html", "unsupported_charset", "response_set_cookie", "response_signed",
  "cache_control_malformed", "cache_control_forbidden", "cache_control_not_public", "cdn_cache_control_malformed",
  "cdn_cache_control_forbidden", "content_length_invalid", "too_large", "body_unavailable",
]);

function throwingGetter(target, key) {
  Object.defineProperty(target, key, { get() { throw new Error("secret-token https://aster.example/private"); } });
  return target;
}

function assertRequest(request, paths, expected, label) {
  const result = requestEligibility(request, paths);
  assert.deepEqual(result, expected, label);
  if (!result.ok) assert.ok(REQUEST_REASONS.has(result.reason), `${label}: ${result.reason}`);
  // shouldOptimize is the boolean view of the same decision.
  assert.equal(shouldOptimize(request, paths), result.ok, label);
}

const reqDeny = reason => ({ ok: false, reason });

test("requestEligibility: eligible reader request", () => {
  assertRequest(req(), PATHS, { ok: true }, "chatgpt");
  assertRequest(req("/guides/migration", { agent: "Claude-User" }), PATHS, { ok: true }, "claude");
  assertRequest(req("/pricing?#plans"), PATHS, { ok: true }, "empty query + fragment");
});

test("requestEligibility: invalid_input", () => {
  const throwingUrl = throwingGetter({ method: "GET", headers: new Headers() }, "url");
  const throwingHeadersGet = {
    url: "https://aster.example/pricing", method: "GET",
    headers: { has: () => false, get() { throw new Error("secret"); } },
  };
  for (const [request, paths, label] of [
    [undefined, PATHS, "undefined"],
    [null, PATHS, "null"],
    [{}, PATHS, "empty object"],
    ["https://aster.example/pricing", PATHS, "string"],
    [{ url: "not a url", method: "GET", headers: new Headers({ "user-agent": "Claude-User" }) }, PATHS, "bad url"],
    [req(), undefined, "no paths"],
    [req(), [], "empty paths"],
    [req(), "/pricing", "string paths"],
    [req(), new Set(["/pricing"]), "set paths"],
    [throwingUrl, PATHS, "throwing url getter"],
    [throwingHeadersGet, PATHS, "throwing headers.get"],
  ]) assertRequest(request, paths, reqDeny("invalid_input"), label);
});

test("requestEligibility: method_not_get", () => {
  for (const method of ["POST", "HEAD", "PUT", "OPTIONS", "DELETE", "PATCH"]) {
    assertRequest(req("/pricing", { method }), PATHS, reqDeny("method_not_get"), method);
  }
});

test("requestEligibility: path_not_enrolled, checked before the query string", () => {
  for (const path of ["/pricing/", "/Pricing", "/x/pricing", "/", "/pricing/?a=1"]) {
    assertRequest(req(path), PATHS, reqDeny("path_not_enrolled"), path);
  }
  assertRequest(req(), [null, 42, {}], reqDeny("path_not_enrolled"), "non-string paths");
});

test("requestEligibility: query_string", () => {
  for (const path of ["/pricing?preview=1", "/pricing?a", "/pricing?=", "/pricing??", "/guides/migration?x=1#y"]) {
    assertRequest(req(path), PATHS, reqDeny("query_string"), path);
  }
});

test("requestEligibility: unsafe_request_header for every listed header, Next.js / RSC included", () => {
  for (const name of UNSAFE_REQUEST_HEADERS) {
    assertRequest(req("/pricing", { headers: { [name]: "1" } }), PATHS, reqDeny("unsafe_request_header"), name);
  }
  for (const name of ["RSC", "Next-Router-State-Tree", "Next-Router-Prefetch", "Next-Router-Segment-Prefetch",
    "Next-Action", "X-Nextjs-Data", "X-Middleware-Subrequest"]) {
    assertRequest(req("/pricing", { agent: "Claude-User", headers: { [name]: "1" } }), PATHS, reqDeny("unsafe_request_header"), name);
  }
});

test("requestEligibility: request_cache_control_malformed and request_no_transform", () => {
  for (const value of MALFORMED_DIRECTIVES) {
    assertRequest(req("/pricing", { headers: { "Cache-Control": value } }), PATHS, reqDeny("request_cache_control_malformed"), value);
  }
  for (const value of ["no-transform", "No-Transform", "max-age=0, no-transform", "max-age=0,,no-transform"]) {
    assertRequest(req("/pricing", { headers: { "Cache-Control": value } }), PATHS, reqDeny("request_no_transform"), value);
  }
  for (const value of ["no-cache", 'ext="a, no-transform"', "no-transformx"]) {
    assertRequest(req("/pricing", { headers: { "Cache-Control": value } }), PATHS, { ok: true }, value);
  }
});

test("requestEligibility: not_reader", () => {
  for (const agent of ["Mozilla/5.0", "GPTBot", "ClaudeBot", "NotChatGPT-User", ""]) {
    assertRequest(req("/pricing", { agent }), PATHS, reqDeny("not_reader"), agent);
  }
  assertRequest(new Request("https://aster.example/pricing"), PATHS, reqDeny("not_reader"), "no user agent");
});

test("requestEligibility: reasons never echo request data", () => {
  const secret = "Bearer s3cr3t-https://aster.example/pricing?token=abc";
  for (const request of [
    req("/pricing?token=abc", { agent: secret }),
    req("/pricing", { headers: { Authorization: secret } }),
    req("/pricing", { agent: secret }),
    throwingGetter({ method: "GET", headers: new Headers() }, "url"),
  ]) {
    const result = requestEligibility(request, PATHS);
    assert.equal(result.ok, false);
    assert.match(result.reason, /^[a-z0-9_]+$/);
    assert.deepEqual(Object.keys(result).sort(), ["ok", "reason"]);
  }
});

function assertResponse(response, maxBytes, expected, label) {
  const result = inspectResponseEligibility(response, maxBytes);
  assert.deepEqual(result, expected, label);
  if (!result.ok) assert.ok(RESPONSE_REASONS.has(result.reason), `${label}: ${result.reason}`);
  // responseEligibility is the legacy view of the same decision.
  assert.deepEqual(responseEligibility(response, maxBytes), result.ok ? { charset: result.charset } : null, label);
}

const PUBLIC = { "Cache-Control": "public, max-age=60" };
const page = (headers = {}, init = {}) =>
  new Response("<p>x</p>", { status: 200, ...init, headers: { "Content-Type": "text/html", ...PUBLIC, ...headers } });

test("inspectResponseEligibility: eligible responses report the charset", () => {
  assertResponse(page(), 1e6, { ok: true, charset: null }, "no charset");
  assertResponse(page({ "Content-Type": "text/html; charset=UTF-8" }), 1e6, { ok: true, charset: "utf-8" }, "utf-8");
  assertResponse(page({ "Content-Type": 'text/html; charset="us-ascii"' }), 1e6, { ok: true, charset: "us-ascii" }, "ascii");
  assertResponse(page({ "Content-Length": "8" }), 8, { ok: true, charset: null }, "length at cap");
  assertResponse(page({ "Surrogate-Control": 'max-age=600, content="ESI/1.0"' }), 1e6, { ok: true, charset: null }, "cdn ok");
});

test("the publisher can inspect every independent refusal without changing the first denial", () => {
  const response = page({
    "Set-Cookie": "session=PRIVATE", "Cache-Control": "private, no-store", Signature: "PRIVATE",
    "CDN-Cache-Control": "no-transform", "Surrogate-Control": "private", "Content-Length": "400",
  }, { status: 403 });
  assert.deepEqual(responseBlockers(response, 32), [
    "status_not_200", "response_set_cookie", "response_signed", "cache_control_forbidden",
    "cache_control_not_public", "cdn_cache_control_forbidden", "too_large",
  ]);
  assert.equal(response.bodyUsed, false);
  assert.deepEqual(inspectResponseEligibility(response, 32), { ok: false, reason: "status_not_200" });
  assert.deepEqual(responseBlockers(page()), []);
  assert.deepEqual(responseBlockers(page({ "Cache-Control": '"bad', "Content-Length": "1e20" }), 32),
    ["cache_control_malformed", "content_length_invalid"]);
  let tried = false;
  const early = { status: 302, headers: { get() { tried = true; throw Error("unavailable"); } } };
  assert.equal(inspectResponseEligibility(early).reason, "status_not_200");
  assert.equal(tried, false);
  assert.deepEqual(responseBlockers(early), ["status_not_200", "invalid_response"]);
});

test("inspectResponseEligibility: invalid_response, including throwing getters", () => {
  const headersThatThrow = { status: 200, headers: { get() { throw new Error("secret"); }, has: () => false } };
  for (const [response, label] of [
    [undefined, "undefined"],
    [null, "null"],
    ["<p>x</p>", "string"],
    [{}, "no headers"],
    [{ status: 200 }, "no headers with status"],
    [throwingGetter({ headers: new Headers() }, "status"), "throwing status getter"],
    [throwingGetter({}, "headers"), "throwing headers getter"],
    [throwingGetter({ status: 200, headers: new Headers({ "content-type": "text/html", "cache-control": "public" }) }, "bodyUsed"), "throwing bodyUsed"],
    [headersThatThrow, "throwing headers.get"],
  ]) assertResponse(response, 1e6, { ok: false, reason: "invalid_response" }, label);
});

test("inspectResponseEligibility: status_not_200", () => {
  for (const status of [201, 203, 204, 206, 301, 304, 404, 500]) {
    const body = [204, 304].includes(status) ? null : "<p>x</p>";
    const response = new Response(body, { status, headers: { "Content-Type": "text/html", ...PUBLIC } });
    assertResponse(response, 1e6, { ok: false, reason: "status_not_200" }, String(status));
  }
});

test("inspectResponseEligibility: not_html and unsupported_charset", () => {
  for (const type of ["text/plain", "application/json", "application/xhtml+xml", "text/htmlx"]) {
    assertResponse(page({ "Content-Type": type }), 1e6, { ok: false, reason: "not_html" }, type);
  }
  assertResponse(new Response("<p>x</p>", { headers: PUBLIC }), 1e6, { ok: false, reason: "not_html" }, "no type");
  for (const type of ["text/html; charset=iso-8859-1", "text/html; charset=utf-16", "text/html; charset=bogus"]) {
    assertResponse(page({ "Content-Type": type }), 1e6, { ok: false, reason: "unsupported_charset" }, type);
  }
});

test("inspectResponseEligibility: response_set_cookie and response_signed", () => {
  assertResponse(page({ "Set-Cookie": "a=b" }), 1e6, { ok: false, reason: "response_set_cookie" }, "set-cookie");
  assertResponse(page({ Signature: "sig=:x:" }), 1e6, { ok: false, reason: "response_signed" }, "signature");
  assertResponse(page({ "Signature-Input": "sig=()" }), 1e6, { ok: false, reason: "response_signed" }, "signature-input");
});

test("inspectResponseEligibility: Cache-Control reasons, forbidden before not-public", () => {
  for (const value of MALFORMED_DIRECTIVES) {
    assertResponse(page({ "Cache-Control": value }), 1e6, { ok: false, reason: "cache_control_malformed" }, value);
  }
  for (const value of ["s-maxage=", 's-maxage="60"x', 's-maxage="60', 's-maxage=60, ext="unclosed', "s-maxage=60 60"]) {
    assertResponse(page({ "Cache-Control": value }), 1e6, { ok: false, reason: "cache_control_malformed" }, value);
  }
  for (const value of ["private, no-store", "public, private", "public, no-store", "public, no-transform", "no-transform",
    'public, private="Set-Cookie"', "s-maxage=60, private", 's-maxage=60, private="Set-Cookie"', "s-maxage=60, no-store",
    "s-maxage=60, no-transform", "s-maxage=0, private"]) {
    assertResponse(page({ "Cache-Control": value }), 1e6, { ok: false, reason: "cache_control_forbidden" }, value);
  }
  for (const value of [
    "", "max-age=60", "s-maxage=0", "s-maxage=00", "s-maxage=000", "s-maxage=-1", "s-maxage=+60", "s-maxage=1.5",
    "s-maxage=1e3", "s-maxage=abc", "s-maxage=60s", "s-maxage", 's-maxage="60"', 's-maxage="0"', 's-maxage=""',
    "s-maxage=60, s-maxage=0", "s-maxage=60, s-maxage=30", "s-maxage=60, s-maxage=abc", 's-maxage=60, s-maxage="60"',
    "s-maxage=60, s-maxage", 'ext="s-maxage=60"', "x-s-maxage=60",
  ]) {
    assertResponse(page({ "Cache-Control": value }), 1e6, { ok: false, reason: "cache_control_not_public" }, JSON.stringify(value));
  }
  const missing = new Response("<p>x</p>", { headers: { "Content-Type": "text/html" } });
  assertResponse(missing, 1e6, { ok: false, reason: "cache_control_not_public" }, "missing");
});

test("inspectResponseEligibility: RFC 9111 strictly positive unquoted s-maxage grants public eligibility", () => {
  for (const value of [
    "s-maxage=1800, stale-while-revalidate",
    "s-maxage=1800",
    "s-maxage=1",
    "S-MAXAGE=60",
    "s-maxage=0060",
    "s-maxage=31536000",
    "s-maxage=60, max-age=0",
    "s-maxage=60, must-revalidate",
    "s-maxage=60, no-cache",
    "s-maxage=60, s-maxage=60",
    "s-maxage=999999999999999999999999999",
    "public, s-maxage=0",
    'public, s-maxage="60"',
  ]) {
    assertResponse(page({ "Cache-Control": value }), 1e6, { ok: true, charset: null }, value);
    assert.equal(isPublicCacheControl(value), true, value);
    assert.deepEqual(responseBlockers(page({ "Cache-Control": value }), 1e6), [], value);
  }

  // Positive s-maxage still fails closed on Set-Cookie, Signature, and forbidden/malformed CDN cache headers.
  assertResponse(page({ "Cache-Control": "s-maxage=1800", "Set-Cookie": "a=b" }), 1e6, { ok: false, reason: "response_set_cookie" }, "s-maxage + Set-Cookie");
  assertResponse(page({ "Cache-Control": "s-maxage=1800", Signature: "sig=:x:" }), 1e6, { ok: false, reason: "response_signed" }, "s-maxage + Signature");
  assertResponse(page({ "Cache-Control": "s-maxage=1800", "Signature-Input": "sig=()" }), 1e6, { ok: false, reason: "response_signed" }, "s-maxage + Signature-Input");
  for (const name of CDN_CACHE_HEADERS) {
    assertResponse(page({ "Cache-Control": "s-maxage=1800", [name]: "private" }), 1e6, { ok: false, reason: "cdn_cache_control_forbidden" }, `s-maxage + ${name}: private`);
    assertResponse(page({ "Cache-Control": "s-maxage=1800", [name]: 'ext="unclosed' }), 1e6, { ok: false, reason: "cdn_cache_control_malformed" }, `s-maxage + ${name}: malformed`);
  }
  // CDN-Cache-Control s-maxage alone never grants origin Cache-Control eligibility.
  assertResponse(page({ "Cache-Control": "max-age=60", "CDN-Cache-Control": "s-maxage=1800" }), 1e6, { ok: false, reason: "cache_control_not_public" }, "cdn s-maxage only");

  // responseBlockers reports forbidden alone when s-maxage is positive, and both when s-maxage is zero.
  assert.deepEqual(responseBlockers(page({ "Cache-Control": "s-maxage=60, private" }), 1e6), ["cache_control_forbidden"]);
  assert.deepEqual(responseBlockers(page({ "Cache-Control": "s-maxage=0, private" }), 1e6), ["cache_control_forbidden", "cache_control_not_public"]);

  // isPublicCacheControl rejects non-public, forbidden, and malformed values.
  for (const value of [null, undefined, "", "max-age=60", "s-maxage=0", "s-maxage=00", "s-maxage=abc", 's-maxage="60"',
    "s-maxage=60, s-maxage=30", "s-maxage=60, private", "s-maxage=60, no-store", "s-maxage=60, no-transform", 's-maxage="60"x']) {
    assert.equal(isPublicCacheControl(value), false, String(value));
  }
});

test("inspectResponseEligibility: CDN cache header reasons", () => {
  for (const name of CDN_CACHE_HEADERS) {
    for (const value of MALFORMED_DIRECTIVES) {
      assertResponse(page({ [name]: value }), 1e6, { ok: false, reason: "cdn_cache_control_malformed" }, `${name}: ${value}`);
    }
    for (const value of ["private", "no-store", "max-age=60, no-transform"]) {
      assertResponse(page({ [name]: value }), 1e6, { ok: false, reason: "cdn_cache_control_forbidden" }, `${name}: ${value}`);
    }
    assertResponse(page({ [name]: "max-age=600" }), 1e6, { ok: true, charset: null }, `${name}: ok`);
  }
});

test("inspectResponseEligibility: content_length_invalid and too_large", () => {
  for (const value of ["abc", "-1", "1.5", "1e3", "8, 8"]) {
    assertResponse(page({ "Content-Length": value }), 1e6, { ok: false, reason: "content_length_invalid" }, value);
  }
  assertResponse(page({ "Content-Length": "101" }), 100, { ok: false, reason: "too_large" }, "over cap");
  assertResponse(page({ "Content-Length": "100" }), 100, { ok: true, charset: null }, "at cap");
});

test("inspectResponseEligibility: a missing or invalid maxBytes means DEFAULT_MAX_BYTES (2 MiB), never fail open", () => {
  assert.equal(DEFAULT_MAX_BYTES, 2_097_152);
  const over = String(DEFAULT_MAX_BYTES + 1);
  for (const maxBytes of [undefined, null, NaN, -1, 0, 1.5, "big", Infinity]) {
    assertResponse(page({ "Content-Length": over }), maxBytes, { ok: false, reason: "too_large" }, String(maxBytes));
    assertResponse(page({ "Content-Length": String(DEFAULT_MAX_BYTES) }), maxBytes, { ok: true, charset: null }, String(maxBytes));
    assertResponse(page({ "Content-Length": "1800000" }), maxBytes, { ok: true, charset: null }, `${maxBytes} (1.8 MB)`);
  }
});

test("inspectResponseEligibility: body_unavailable", async () => {
  const used = page();
  await used.text();
  assertResponse(used, 1e6, { ok: false, reason: "body_unavailable" }, "used");
  const locked = page();
  locked.body.getReader();
  assertResponse(locked, 1e6, { ok: false, reason: "body_unavailable" }, "locked");
  assertResponse(new Response(null, { headers: { "Content-Type": "text/html", ...PUBLIC } }), 1e6,
    { ok: false, reason: "body_unavailable" }, "null body");
});

test("inspectResponseEligibility: reasons never echo response data", () => {
  const secret = "s3cr3t https://aster.example/private";
  for (const response of [
    page({ "Set-Cookie": `session=${secret}` }),
    page({ "Cache-Control": `private, ext="${secret}"` }),
    page({ "Content-Length": secret }),
    { status: 200, headers: { get() { throw new Error(secret); }, has: () => false } },
  ]) {
    const result = inspectResponseEligibility(response, 1e6);
    assert.equal(result.ok, false);
    assert.match(result.reason, /^[a-z0-9_]+$/);
    assert.ok(!result.reason.includes("s3cr3t"));
    assert.deepEqual(Object.keys(result).sort(), ["ok", "reason"]);
  }
});

test("reasoned helpers keep their arity", () => {
  assert.equal(requestEligibility.length, 2);
  assert.equal(inspectResponseEligibility.length, 2);
  assert.equal(shouldOptimize.length, 2);
  assert.equal(responseEligibility.length, 2);
});

// --- Delivery modes and anonymous Markdown ------------------------------------------

const DELIVERY_REASONS = new Set([
  ...REQUEST_REASONS, "markdown_not_preferred", "interactive_agent", "signed_browser_hint", "crawler_not_eligible",
  "ambiguous_agent", "navigation_request",
]);
const BY_ACCEPT = { markdown: true, markdownByAccept: true };
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const OVERSIZED = "x".repeat(4097);
const FETCHERS = [
  "Google-GeminiNotebook", "Google-NotebookLM", "MistralAI-User", "ExaUser", "Shap-User", "FirecrawlAgent", "DuckAssistBot",
  "Meta-ExternalFetcher",
];
const SIGNED = { Signature: "sig1=:YQ==:", "Signature-Input": 'sig1=("@authority");tag="web-bot-auth"' };
const verified = family => ({ verified: true, family });

const MARKDOWN_ONLY = { ok: true, mode: "markdown_only", allowCompactHtml: false, allowMarkdown: true, reason: null };
const reader = allowMarkdown => ({ ok: true, mode: "reader", allowCompactHtml: true, allowMarkdown, reason: null });
const none = reason => ({ ok: false, mode: "none", allowCompactHtml: false, allowMarkdown: false, reason });

/** A request that asks for Markdown; agent: null sends no User-Agent and accept: null no Accept. */
function mdReq({ agent = CHROME, accept = "text/markdown", path = "/pricing", method = "GET", headers = {} } = {}) {
  const all = new Headers(headers);
  if (agent !== null) all.set("User-Agent", agent);
  if (accept !== null) all.set("Accept", accept);
  return new Request("https://aster.example" + path, { method, headers: all });
}

/** Check one decision in all three views: the delivery, its eligibility and the boolean. */
function assertDelivery(request, options, expected, label, paths = PATHS) {
  const result = inspectRequestDelivery(request, paths, options);
  assert.deepEqual(result, expected, label);
  assert.ok(Object.isFrozen(result), `${label}: frozen`);
  assert.ok(DELIVERY_MODES.includes(result.mode), label);
  if (!result.ok) assert.ok(DELIVERY_REASONS.has(result.reason), `${label}: ${result.reason}`);
  assert.deepEqual(requestEligibility(request, paths, options), result.ok ? { ok: true } : reqDeny(result.reason), label);
  assert.equal(shouldOptimize(request, paths, options), result.ok, label);
}

/** [label, mdReq() input, extra options] rows that must all be refused for one reason. */
function assertDenied(reason, rows, base = BY_ACCEPT) {
  for (const [label, input, options] of rows) {
    assertDelivery(mdReq(input), { ...base, ...options }, none(reason), `${reason}: ${label}`);
  }
}

test("delivery contract: modes, arity and a frozen five-key result", () => {
  assert.deepEqual(DELIVERY_MODES, ["none", "reader", "markdown_only"]);
  assert.ok(Object.isFrozen(DELIVERY_MODES));
  assert.equal(inspectRequestDelivery.length, 2);
  for (const [request, mode] of [
    [mdReq({ agent: "Claude-User" }), "reader"], [mdReq(), "markdown_only"], [mdReq({ accept: "text/html" }), "none"],
  ]) {
    const result = inspectRequestDelivery(request, PATHS, BY_ACCEPT);
    assert.equal(result.mode, mode);
    assert.deepEqual(Object.keys(result), ["ok", "mode", "allowCompactHtml", "allowMarkdown", "reason"]);
    assert.ok(Object.isFrozen(result));
  }
});

test("delivery never throws and never echoes request data", () => {
  const hostile = () => { throw new Error("s3cr3t"); };
  const trap = new Proxy({}, { get: hostile, has: hostile, getOwnPropertyDescriptor: hostile, ownKeys: hostile });
  const headersThatThrow = { url: "https://aster.example/pricing", method: "GET", headers: { has: () => false, get: hostile } };
  for (const [request, paths, label] of [
    [undefined, PATHS, "undefined"], [null, PATHS, "null"], [{}, PATHS, "empty"], ["s3cr3t", PATHS, "string"],
    [trap, PATHS, "proxy"], [headersThatThrow, PATHS, "headers.get"],
    [throwingGetter({ method: "GET", headers: new Headers() }, "url"), PATHS, "url getter"],
    [mdReq(), null, "no paths"], [mdReq(), [], "empty paths"], [mdReq(), "/pricing", "string paths"],
  ]) assertDelivery(request, BY_ACCEPT, none("invalid_input"), label, paths);
  for (const agent of ["ChatGPT-User/1.0", CHROME]) assertDelivery(mdReq({ agent }), trap, none("invalid_input"), "options proxy");

  const secret = "s3cr3t-token";
  for (const input of [
    { agent: secret, accept: secret }, { path: `/pricing?key=${secret}` }, { path: `/${secret}` },
    { headers: { Authorization: secret } }, { headers: { "Signature-Agent": `"https://${secret}.example"` } },
    { headers: { "Signature-Agent": secret } }, { headers: { "Sec-Fetch-Mode": secret } }, { agent: `GPTBot ${secret}` },
  ]) {
    const result = inspectRequestDelivery(mdReq(input), PATHS, BY_ACCEPT);
    assert.equal(result.ok, false);
    assert.match(result.reason, /^[a-z_]+$/);
    assert.ok(!JSON.stringify(result).includes("s3cr3t"));
  }
});

test("non-readers stay not_reader unless markdown and markdownByAccept are both exactly true", () => {
  for (const options of [
    undefined, null, {}, { markdown: true }, { markdownByAccept: true }, { markdown: false, markdownByAccept: true },
    { markdown: 1, markdownByAccept: true }, { markdown: "true", markdownByAccept: true },
    { markdown: true, markdownByAccept: "true" }, { markdown: true, markdownByAccept: 1 }, { markdown: true, markdownByAccept: {} },
  ]) {
    for (const agent of [CHROME, "curl/8.7.1", "", null, "ExaUser/1.0", "Claude-Agent/1.0", "GPTBot/1.0"]) {
      assertDelivery(mdReq({ agent }), options, none("not_reader"), `${JSON.stringify(options)} ${agent}`);
    }
  }
});

test("the named readers keep reader mode, with or without markdownByAccept", () => {
  for (const agent of ["ChatGPT-User/1.0", "Claude-User/1.0", "Perplexity-User/1.0", "ChatGPT-User/1.0 Claude-User/1.0"]) {
    for (const accept of ["text/markdown", "text/html", null]) {
      const request = mdReq({ agent, accept });
      for (const [options, markdown] of [
        [undefined, false], [null, false], [{ markdownByAccept: true }, false], [{ markdown: 1, markdownByAccept: true }, false],
        [{ markdown: true }, true], [{ markdown: true, markdownByAccept: "true" }, true], [BY_ACCEPT, true],
      ]) assertDelivery(request, options, reader(markdown), `${agent} ${accept} ${JSON.stringify(options)}`);
    }
  }
  // Programmatic Fetch Metadata (e.g. cors/empty) is still allowed for readers.
  const cors = { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Site": "same-origin" };
  assertDelivery(mdReq({ agent: "Claude-User", headers: cors }), {}, reader(false), "cors default");
  assertDelivery(mdReq({ agent: "Claude-User", headers: cors }), BY_ACCEPT, reader(true), "cors byAccept");
  assertDelivery(mdReq({ agent: "Claude-User", headers: { "Sec-Fetch-Mode": "cors" } }), {}, reader(false), "cors only");
});

test("markdownByAccept allows Markdown only for unnamed clients and known fetchers that prefer it", () => {
  for (const accept of ["text/markdown", "text/markdown, text/html;q=0.9"]) {
    for (const agent of [CHROME, "curl/8.7.1", "", null, ...FETCHERS.map(name => `${name}/1.0`)]) {
      assertDelivery(mdReq({ agent, accept }), BY_ACCEPT, MARKDOWN_ONLY, `${agent} ${accept}`);
    }
  }
});

test("markdownByAccept allows a fetcher that signs with its own authority", () => {
  for (const [agent, authority] of [
    ["FirecrawlAgent/1.0", "https://api.firecrawl.dev"], ["Shap-User/1.0", "https://shap-user.parallel.ai"],
  ]) {
    for (const value of [`"${authority}"`, `sig1="${authority}"`]) {
      const headers = { ...SIGNED, "Signature-Agent": value };
      assertDelivery(mdReq({ agent, headers }), BY_ACCEPT, MARKDOWN_ONLY, `${agent} ${value}`);
      assertDelivery(mdReq({ headers }), BY_ACCEPT, MARKDOWN_ONLY, `unnamed ${value}`);
    }
  }
});

test("markdownByAccept allows a programmatic browser fetch", () => {
  const headers = { "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty", "Sec-Fetch-Site": "same-origin" };
  assertDelivery(mdReq({ headers }), BY_ACCEPT, MARKDOWN_ONLY, "fetch()");
  assertDenied("markdown_not_preferred", [["fetch() default Accept", { accept: "*/*", headers }]]);
  assertDenied("unsafe_request_header", [["fetch() with credentials", { headers: { ...headers, Cookie: "a=b" } }]]);
});

test("markdown_not_preferred: Accept must strictly prefer Markdown", () => {
  for (const accept of [
    "text/html", "text/markdown, text/html", "*/*", "text/*", "text/markdown;q=0", "text/markdown;q=0.5, text/html;q=0.9",
    "text/markdown;q=2", 'text/markdown, "', "markdown", "", null,
  ]) {
    assertDenied("markdown_not_preferred", [CHROME, "curl/8.7.1", "ExaUser/1.0", null].map(agent => [`${agent} ${accept}`, { agent, accept }]));
  }
});

test("interactive_agent: agents that act in a browser never get Markdown", () => {
  assertDenied("interactive_agent", [
    ...["Claude-Agent/1.0", "Google-Agent/1.0", "ChatGPT-Agent/1.0", `${CHROME} (compatible; Google-Agent)`].map(agent => [agent, { agent }]),
    ...['"https://chatgpt.com"', 'sig1="https://chatgpt.com"', 'g="https://agent.bot.goog"']
      .map(value => [value, { headers: { ...SIGNED, "Signature-Agent": value } }]),
    ["signed fetcher claim", { agent: "ExaUser/1.0", headers: { "Signature-Agent": '"https://chatgpt.com"' } }],
    ["host", {}, { host: verified("ChatGPT-Agent") }],
    ["verifiedSignature", { headers: SIGNED }, { verifiedSignature: verified("ChatGPT-Agent") }],
    ["verifiedSignature authority", {}, { verifiedSignature: { verified: true, signatureAgent: "https://agent.bot.goog" } }],
    ["verifySignature", {}, { verifySignature: () => verified("ChatGPT-Agent") }],
  ]);
});

test("crawler_not_eligible: search and training crawlers never get Markdown", () => {
  assertDenied("crawler_not_eligible", [
    ...["GPTBot", "ClaudeBot", "CCBot", "OAI-SearchBot", "Claude-SearchBot", "Googlebot", "Bingbot", "PerplexityBot", "ShapBot"]
      .map(name => [name, { agent: `Mozilla/5.0 (compatible; ${name}/1.0)` }]),
    ["signed ShapBot", { agent: "ShapBot/1.0", headers: { ...SIGNED, "Signature-Agent": '"https://shapbot.parallel.ai"' } }],
    ["ShapBot authority alone", { headers: { "Signature-Agent": '"https://shapbot.parallel.ai"' } }],
    ["signed GPTBot", { agent: "GPTBot/1.0", headers: { Signature: SIGNED.Signature } }],
    ["host", {}, { host: verified("GPTBot") }],
  ]);
});

test("ambiguous_agent: malformed, conflicting or disproved identities", () => {
  assertDenied("ambiguous_agent", [
    ["oversized User-Agent", { agent: OVERSIZED }],
    ["malformed User-Agent", { agent: "curl/8.7.1 \x7f" }],
    ["unclosed Signature-Agent", { headers: { "Signature-Agent": '"https://api.firecrawl.dev' } }],
    ["two fetchers", { agent: "FirecrawlAgent ExaUser" }],
    ["fetcher with another's authority", { agent: "ExaUser", headers: { "Signature-Agent": '"https://api.firecrawl.dev"' } }],
    ["failed signature", { headers: { Signature: SIGNED.Signature } }, { verifiedSignature: { verified: false } }],
    ["failed fetcher signature", { agent: "FirecrawlAgent", headers: { ...SIGNED, "Signature-Agent": '"https://api.firecrawl.dev"' } },
      { verifySignature: () => ({ verified: false }) }],
  ]);
  // Without a signature there was nothing to disprove.
  for (const agent of [CHROME, "ExaUser/1.0"]) {
    assertDelivery(mdReq({ agent }), { ...BY_ACCEPT, verifiedSignature: { verified: false } }, MARKDOWN_ONLY, `unsigned ${agent}`);
  }
});

test("signed_browser_hint: a signature that names no known fetcher", () => {
  assertDenied("signed_browser_hint", [
    ["other authority", { headers: { "Signature-Agent": '"https://other.example"' } }],
    ["shared Exa authority", { agent: "ExaUser/1.0", headers: { ...SIGNED, "Signature-Agent": '"https://crawler.exa.ai"' } }],
    ["bare Signature", { headers: { Signature: SIGNED.Signature } }],
    ["bare Signature-Input", { headers: { "Signature-Input": SIGNED["Signature-Input"] } }],
    ["known fetcher, no Signature-Agent", { agent: "FirecrawlAgent/1.0", headers: SIGNED }],
  ]);
});

const NAVIGATIONS = [
  ...["navigate", "nested-navigate", "Navigate", "", "cors, navigate", "bogus"].map(value => ["Sec-Fetch-Mode", value]),
  ...["document", "iframe", "frame", "fencedframe", "embed", "object", "script", "", "empty, document"].map(value => ["Sec-Fetch-Dest", value]),
  ...["none", "", "same-origin, none", "bogus"].map(value => ["Sec-Fetch-Site", value]),
  ["Sec-Fetch-User", "?1"], ["Sec-Fetch-User", ""], ["Upgrade-Insecure-Requests", "1"], ["Sec-Purpose", "prefetch"], ["Purpose", "prefetch"],
];

test("navigation_request: anything a browser may show to a person", () => {
  for (const [name, value] of NAVIGATIONS) {
    const label = `${name}: ${JSON.stringify(value)}`;
    const headers = { [name]: value };
    assert.equal(isNavigationRequest(mdReq({ headers })), true, label);
    assertDenied("navigation_request", [[label, { headers }], [`${label} fetcher`, { agent: "ExaUser", headers }]]);
  }
});

test("isNavigationRequest is false only for programmatic requests, and true when unreadable", () => {
  for (const headers of [
    {}, { "Sec-Fetch-Mode": " CORS " }, { "Sec-Fetch-Dest": "Empty" },
    ...["cors", "no-cors", "same-origin", "websocket"].map(value => ({ "Sec-Fetch-Mode": value })),
    ...["same-origin", "same-site", "cross-site"].map(value => ({ "Sec-Fetch-Site": value })),
  ]) assert.equal(isNavigationRequest(mdReq({ headers })), false, JSON.stringify(headers));
  for (const request of [undefined, null, {}, throwingGetter({}, "headers")]) assert.equal(isNavigationRequest(request), true);
});

test("a reader token does not outweigh a browser, a crawler, a signature or a malformed identity", () => {
  const agent = "ChatGPT-User/1.0";
  const signedAs = value => ({ agent, headers: { "Signature-Agent": value } });
  for (const base of [{}, { markdown: true, markdownByAccept: false }, BY_ACCEPT]) {
    assertDenied("interactive_agent", [
      ...["ChatGPT-User/1.0 Claude-Agent/1.0", "Claude-User/1.0 Google-Agent/1.0", "Perplexity-User/1.0 ChatGPT-Agent/1.0"]
        .map(both => [both, { agent: both }]),
      ["Signature-Agent", signedAs('"https://chatgpt.com"')],
      ["host", { agent }, { host: verified("ChatGPT-Agent") }],
    ], base);
    assertDenied("crawler_not_eligible", [
      ...["ChatGPT-User/1.0 GPTBot/1.0", "Claude-User/1.0 OAI-SearchBot/1.0"].map(both => [both, { agent: both }]),
      ["host", { agent }, { host: verified("ClaudeBot") }],
    ], base);
    assertDenied("signed_browser_hint", [
      ...Object.entries(SIGNED).map(([name, value]) => [name, { agent, headers: { [name]: value } }]),
      ["other authority", signedAs('"https://other.example"')],
    ], base);
    assertDenied("ambiguous_agent", [
      ["reader + fetcher", { agent: `${agent} ExaUser/1.0` }],
      ["reader + FirecrawlAgent", { agent: `Claude-User/1.0 FirecrawlAgent/1.0` }],
      ["reader + host fetcher", { agent }, { host: verified("FirecrawlAgent") }],
      ["oversized User-Agent", { agent: `${agent} ${OVERSIZED}` }],
      ["malformed User-Agent", { agent: `${agent} \x7f` }],
      ["malformed Signature-Agent", signedAs('"https://chatgpt.com')],
    ], base);
    assertDenied("navigation_request", [
      ["navigate", { agent: "Claude-User/1.0", headers: { "Sec-Fetch-Mode": "navigate" } }],
      ["document", { agent, headers: { "Sec-Fetch-Dest": "document" } }],
      ["user navigation", { agent: "Perplexity-User/1.0", headers: { "Sec-Fetch-User": "?1" } }],
      ["site none", { agent: "Claude-User/1.0", headers: { "Sec-Fetch-Site": "none" } }],
      ["upgrade-insecure-requests", { agent, headers: { "Upgrade-Insecure-Requests": "1" } }],
      ["sec-purpose prefetch", { agent, headers: { "Sec-Purpose": "prefetch" } }],
      ["purpose prefetch", { agent, headers: { Purpose: "prefetch" } }],
    ], base);
  }
});

test("trusted evidence can only deny: it never makes a client a reader", () => {
  for (const options of [
    { host: verified("ChatGPT-User") }, { verifiedSignature: verified("Claude-User") }, { verifySignature: () => verified("Perplexity-User") },
  ]) {
    const label = JSON.stringify(options);
    assertDelivery(mdReq(), options, none("not_reader"), label);
    assertDelivery(mdReq(), { ...options, markdown: true }, none("not_reader"), label);
    assertDelivery(mdReq({ accept: "text/html" }), { ...options, ...BY_ACCEPT }, none("markdown_not_preferred"), label);
    assertDelivery(mdReq(), { ...options, ...BY_ACCEPT }, MARKDOWN_ONLY, label);
  }
});

// Each set of delivery options, with whether a reader may then have Markdown.
const DELIVERY_OPTIONS = [[{}, false], [{ markdown: true }, true], [BY_ACCEPT, true]];
const disproved = family => ({ host: { verified: false, family } });
const unsigned = { verifySignature: () => ({ verified: false }) };

test("a reader that trusted evidence disproves keeps the original page", () => {
  const both = "ChatGPT-User/1.0 Claude-User/1.0";
  for (const [base] of DELIVERY_OPTIONS) {
    assertDenied("ambiguous_agent", [
      ...["ChatGPT-User", "Claude-User", "Perplexity-User"].map(name => [name, { agent: `${name}/1.0` }, disproved(name)]),
      ["one of two readers", { agent: both }, disproved("Claude-User")],
      ["contradicting signature checks", { agent: "Claude-User/1.0" }, { ...unsigned, verifiedSignature: verified("Claude-User") }],
    ], base);
  }
});

test("evidence that does not disprove the reader leaves it in reader mode", () => {
  for (const [base, markdown] of DELIVERY_OPTIONS) {
    for (const [label, evidence, agent = "Claude-User/1.0"] of [
      ["two readers, no evidence", {}, "ChatGPT-User/1.0 Claude-User/1.0"],
      ["two readers, another one disproved", disproved("Perplexity-User"), "ChatGPT-User/1.0 Claude-User/1.0"],
      ["another family disproved", disproved("GPTBot")],
      ["no signature to disprove", unsigned],
      ["no signature to disprove, result passed in", { verifiedSignature: { verified: false } }],
    ]) assertDelivery(mdReq({ agent }), { ...base, ...evidence }, reader(markdown), label);
  }
});

test("unsupported evidence is ignored while serving: it neither allows nor denies", () => {
  const unsupported = [
    ["host without verified", { host: { family: "Claude-User" } }],
    ["host without family", { host: { verified: true } }],
    ["disproved host without family", { host: { verified: false } }],
    ["host with an unknown family", { host: verified("Hermes") }],
    ["async verifySignature", { verifySignature: async () => verified("GPTBot") }],
    ["async negative verifySignature", { verifySignature: async () => ({ verified: false }) }],
    ["throwing verifySignature", { verifySignature() { throw new Error("s3cr3t"); } }],
    ["verifySignature that is not a function", { verifySignature: verified("GPTBot") }],
    ["shared signatureAgent", { verifiedSignature: { verified: true, signatureAgent: "https://crawler.exa.ai" } }],
    ["unlisted signatureAgent", { verifySignature: () => ({ verified: true, signatureAgent: "https://other.example" }) }],
  ];
  for (const [label, evidence] of unsupported) {
    for (const [base, markdown] of DELIVERY_OPTIONS) {
      assertDelivery(mdReq({ agent: "Claude-User/1.0" }), { ...base, ...evidence }, reader(markdown), `reader: ${label}`);
      assertDelivery(mdReq(), { ...base, ...evidence }, base === BY_ACCEPT ? MARKDOWN_ONLY : none("not_reader"), `Chrome: ${label}`);
    }
  }
});

test("clientIp and ipRanges are not read while serving", () => {
  const verifySignature = () => null;
  const host = verified("ExaUser");
  const verifiedSignature = { verified: false };
  const address = { clientIp: "203.0.113.7", ipRanges: { "ChatGPT-User": ["203.0.113.0/24"] } };
  assert.deepEqual(defensiveAgentOptions({ ...BY_ACCEPT, ...address, host, verifiedSignature, verifySignature }), { host, verifiedSignature, verifySignature });
  for (const options of [undefined, null, {}, { ...BY_ACCEPT, ...address }, Object.create({ host })]) {
    assert.equal(defensiveAgentOptions(options), undefined);
  }
  assertDelivery(mdReq(), address, none("not_reader"), "address alone");
  const unread = throwingGetter(throwingGetter({ ...BY_ACCEPT }, "clientIp"), "ipRanges");
  assertDelivery(mdReq(), unread, MARKDOWN_ONLY, "never read, non-reader");
  assertDelivery(mdReq({ agent: "ChatGPT-User" }), unread, reader(true), "never read, reader");
});

test("throwing option getters: flags give invalid_input, evidence counts as missing", () => {
  for (const [agent, allowed] of [["ChatGPT-User/1.0", reader(true)], [CHROME, MARKDOWN_ONLY]]) {
    for (const key of ["markdown", "markdownByAccept"]) {
      assertDelivery(mdReq({ agent }), throwingGetter({ markdown: true }, key), none("invalid_input"), `${key} ${agent}`);
    }
    for (const key of ["host", "verifiedSignature", "verifySignature"]) {
      assertDelivery(mdReq({ agent }), throwingGetter({ ...BY_ACCEPT }, key), allowed, `${key} ${agent}`);
    }
    assertDelivery(mdReq({ agent }), { ...BY_ACCEPT, verifySignature() { throw new Error("s3cr3t"); } }, allowed, `throwing verifier ${agent}`);
    assertDelivery(mdReq({ agent }), { ...BY_ACCEPT, host: throwingGetter({ verified: true }, "family") }, allowed, `throwing family ${agent}`);
    // Unreadable evidence does not hide the evidence beside it.
    assertDelivery(mdReq({ agent }), throwingGetter({ ...BY_ACCEPT, host: verified("GPTBot") }, "verifiedSignature"),
      none("crawler_not_eligible"), `host beside a throwing getter ${agent}`);
  }
});

test("request safety guards refuse non-readers before Accept or the agent is considered", () => {
  let checks = 0;
  const options = { ...BY_ACCEPT, verifySignature: () => { checks++; return null; } };
  const guards = [
    ["method_not_get", { method: "POST" }], ["method_not_get", { method: "HEAD" }],
    ["path_not_enrolled", { path: "/pricing/" }], ["path_not_enrolled", { path: "/account" }],
    ["query_string", { path: "/pricing?plan=team" }],
    ...UNSAFE_REQUEST_HEADERS.map(name => ["unsafe_request_header", { headers: { [name]: "1" } }]),
    ["request_no_transform", { headers: { "Cache-Control": "max-age=0, no-transform" } }],
    ["request_cache_control_malformed", { headers: { "Cache-Control": 'ext="unclosed' } }],
  ];
  for (const [reason, input] of guards) {
    // Otherwise eligible; then with an Accept and an agent that are refused later.
    for (const rest of [{}, { accept: "text/html" }, { agent: "GPTBot/1.0" }, { agent: "Claude-Agent/1.0" }]) {
      const label = JSON.stringify({ ...input, ...rest });
      assertDelivery(mdReq({ ...input, ...rest }), options, none(reason), label);
    }
  }
  assertDelivery(mdReq({ accept: "text/html" }), options, none("markdown_not_preferred"), "Accept comes before the agent");
  assert.equal(checks, 0, "no signature was checked");
  assert.equal(inspectRequestDelivery(mdReq(), PATHS, options).mode, "markdown_only");
  assert.equal(checks, 1, "control: checked once for an eligible request");
});
