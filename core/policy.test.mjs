import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldOptimize } from "./index.mjs";
import {
  parseDirectives, directives, responseEligibility, CDN_CACHE_HEADERS, DEFAULT_MAX_BYTES, UNSAFE_REQUEST_HEADERS,
  requestEligibility, inspectResponseEligibility,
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
  for (const value of ["private, no-store", "public, private", "public, no-store", "public, no-transform", "no-transform",
    'public, private="Set-Cookie"']) {
    assertResponse(page({ "Cache-Control": value }), 1e6, { ok: false, reason: "cache_control_forbidden" }, value);
  }
  for (const value of ["", "max-age=60", "s-maxage=60, must-revalidate"]) {
    assertResponse(page({ "Cache-Control": value }), 1e6, { ok: false, reason: "cache_control_not_public" }, JSON.stringify(value));
  }
  const missing = new Response("<p>x</p>", { headers: { "Content-Type": "text/html" } });
  assertResponse(missing, 1e6, { ok: false, reason: "cache_control_not_public" }, "missing");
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

test("inspectResponseEligibility: a missing or invalid maxBytes means DEFAULT_MAX_BYTES, never fail open", () => {
  const over = String(DEFAULT_MAX_BYTES + 1);
  for (const maxBytes of [undefined, null, NaN, -1, 0, 1.5, "big", Infinity]) {
    assertResponse(page({ "Content-Length": over }), maxBytes, { ok: false, reason: "too_large" }, String(maxBytes));
    assertResponse(page({ "Content-Length": String(DEFAULT_MAX_BYTES) }), maxBytes, { ok: true, charset: null }, String(maxBytes));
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
