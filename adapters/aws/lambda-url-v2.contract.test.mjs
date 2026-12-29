// Contract tests for the AWS Lambda Function URL (payload format 2.0) handler.
// Subject: ./handler.mjs with the REAL core. To run this exact suite against a packaged
// build: MARQUE_LAMBDA_URL_V2_SUBJECT=path/to/extracted/handler.mjs node --test <this file>
// (the module must export createHandler, handler and defaultCore).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { ACTION_EVENT_KEYS, ACTION_EVENT_SCHEMA, createActionEventSink, EVENT_EXTENDED_KEYS, EVENT_KEYS, isValidRegion, parseAnalyticsEventLine, parseEventLine, validateAgentObservationEvent, validateAnalyticsEvent, validateEvent } from "../../analytics/index.mjs";
import { parseQueueEnvelope } from "../../analytics/queue.mjs";
import { extractActions, parseMarkdownActions } from "../../core/actions.mjs";
import { createConsumerHandler } from "./consumer.mjs";
import * as layer1 from "./cloudfront-viewer-request.mjs";
import * as repoHandler from "./handler.mjs";
import * as fx from "./lambda-url-v2.fixtures.mjs";

const subjectPath = process.env.MARQUE_LAMBDA_URL_V2_SUBJECT;
const subject = subjectPath ? await import(pathToFileURL(resolve(subjectPath)).href) : repoHandler;
const { createHandler, handler: envHandler, defaultCore } = subject;

const {
  LOOP_HEADER, VIEWER_CREDENTIALS_SIGNAL_HEADER, FAIL_SAFE_REASON_HEADER, DEFAULT_MAX_BYTES,
  DEFAULT_MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES_LIMIT, UNSAFE_REQUEST_HEADERS,
  NON_CREDENTIAL_BYPASS_HEADERS, ORIGIN_FETCH_USER_AGENT, CDN_CACHE_HEADERS,
  classifyLambdaUrlAuth, inspectOriginResponseEligibility, isOptimizableOriginResponse, isRewrittenResponse, configFromEnv, isReader,
  validateLambdaUrlConfig, MAX_PUBLIC_PATH_LENGTH,
  VARIANT_HEADER, READER_VARIANT, OBSERVE_VARIANT, hasMalformedQuotes, hasUnsafeRequestCacheControl, isRawEncodedBody,
  parseDirectives,
  LAMBDA_URL_MAX_ENVELOPE_BYTES, CONDITIONAL_REQUEST_HEADERS,
} = repoHandler;

const {
  DEFAULT_PUBLIC_PATHS, DEFAULT_ORIGIN_BASE_URL, LAMBDA_URL_DOMAIN,
  READER_USER_AGENTS, NON_READER_USER_AGENTS, SAMPLE_HTML, SAMPLE_SIGV4_HEADERS,
  KEPT_FRAGMENTS, CUT_FRAGMENTS, EXPECTED_STRIPPED_ON_REWRITE, SIGV4_TRANSPORT_HEADERS,
  VIEWER_CREDENTIAL_HEADERS, SAMPLE_OAC_IAM_IDENTITY,
  createLambdaUrlV2Event, createOacSignedEvent, createDirectViewerEvent,
  createOriginResponse, createRecordingFetch, createKestrelRecordingFetch, createOriginHandlerFetch,
  assertValidLambdaUrlV2Response, assertCleanOriginFetch, hasAmzHeader,
  KESTREL_ORIGIN_URL, KESTREL_ENROLLED_PATHS, KESTREL_EXCLUDED_PATHS, KESTREL_ROUTES,
  KESTREL_SESSION_COOKIE, kestrelOriginHeaders,
} = fx;

/** The public origin of these tests. DEFAULT_ORIGIN_BASE_URL is the private backend behind it. */
const SITE_ORIGIN = "https://aster.example";
const ORIGIN_PRICING = `${DEFAULT_ORIGIN_BASE_URL}/pricing`;

async function optionalImport(relative) {
  try { return await import(new URL(relative, import.meta.url).href); } catch { return null; }
}
const kestrel = await optionalImport("../../integration/site/origin.mjs");
const corePolicy = await optionalImport("../../core/policy.mjs");
const SKIP_KESTREL = kestrel ? false : "integration/site/origin.mjs not present";

/**
 * Spy around the REAL core (no reimplementation). `forceEligible` makes shouldOptimize
 * return true so tests can prove the adapter's own gates stop credentials and unsafe
 * responses before core is asked. `optimize` can be overridden to wrap the real one.
 */
function spyCore({ forceEligible = false, optimize } = {}) {
  const calls = { shouldOptimize: [], optimize: [] };
  const snap = (r) => ({ url: r.url, method: r.method, headers: Object.fromEntries(r.headers) });
  return {
    calls,
    isReader: defaultCore.isReader,
    shouldOptimize(request, paths, ...rest) {
      calls.shouldOptimize.push({ ...snap(request), rest });
      return forceEligible ? true : defaultCore.shouldOptimize(request, paths, ...rest);
    },
    async optimize(request, response, paths, options) {
      calls.optimize.push({ ...snap(request), options });
      return (optimize ?? defaultCore.optimize)(request, response, paths, options);
    },
  };
}

function setup({ origin = "public-html", fetch, core = spyCore(), ...config } = {}) {
  fetch ??= createRecordingFetch(origin);
  const handler = createHandler({
    originBaseUrl: DEFAULT_ORIGIN_BASE_URL, paths: DEFAULT_PUBLIC_PATHS, core, fetch,
    ...(config.markdown === true ? { siteOrigin: SITE_ORIGIN } : {}), ...config,
  });
  return { handler, fetch, core };
}

async function run(event, options) {
  const ctx = setup(options);
  const res = await ctx.handler(event);
  assertValidLambdaUrlV2Response(res);
  return { res, ...ctx };
}

function assertOptimized(res) {
  assert.equal(res.statusCode, 200);
  for (const kept of KEPT_FRAGMENTS) assert.ok(res.body.includes(kept), `kept: ${kept}`);
  for (const cut of CUT_FRAGMENTS) assert.ok(!res.body.includes(cut), `cut: ${cut}`);
  assert.equal(res.headers["cache-control"], "private, no-store");
  assert.ok(/(^|,)\s*user-agent\s*(,|$)/i.test(res.headers.vary), "vary includes User-Agent");
  for (const h of EXPECTED_STRIPPED_ON_REWRITE) assert.ok(!(h in res.headers), `stripped: ${h}`);
  assert.equal(res.isBase64Encoded, false);
  assert.ok(!(FAIL_SAFE_REASON_HEADER in res.headers));
}

// Unoptimized = the origin body, byte for byte. Cache-Control depends on the partition:
// see assertPrivateFallback (OAC / reader variant) and assertOriginLifetime (direct mode).
function assertUnoptimized(res, body = SAMPLE_HTML) {
  assert.equal(res.body, body);
}

const SHARED_LIFETIME_HEADERS = () => [...CDN_CACHE_HEADERS, "expires", "age", "pragma"];

/** Behind OAC every response, optimized or not, is private, no-store with no shared lifetimes. */
function assertPrivateFallback(res, label = "") {
  assert.equal(res.headers["cache-control"], "private, no-store", `${label} must never be shared-cacheable`);
  for (const h of SHARED_LIFETIME_HEADERS()) assert.ok(!(h in res.headers), `${label} kept ${h}`);
}

function assertFailSafe(res, status, reason) {
  assert.equal(res.statusCode, status);
  assert.equal(res.headers["cache-control"], "private, no-store");
  if (reason) assert.equal(res.headers[FAIL_SAFE_REASON_HEADER], reason);
}

function assertCoreNeverSawSigV4(core) {
  for (const seen of [...core.calls.shouldOptimize, ...core.calls.optimize]) {
    for (const h of Object.keys(seen.headers)) {
      assert.ok(h !== "authorization" && !h.startsWith("x-amz-"), `core saw ${h}`);
    }
  }
}

const VIEWER_AUTHORIZATIONS = [
  "Bearer eyJhbGciOiJIUzI1NiJ9.dummy.sig",
  "Basic dXNlcjpwYXNz",
  'Digest username="u", realm="r", nonce="n", uri="/pricing", response="x"',
];

// ---------------------------------------------------------------------------

describe("OAC / AWS_IAM service auth with the real core", () => {
  test("real AWS_IAM event (iam present, authorization removed by Lambda) is optimized", async () => {
    for (const userAgent of READER_USER_AGENTS) {
      const event = createOacSignedEvent({ userAgent });
      assert.ok(!("authorization" in event.headers), "fixture models Lambda removing authorization");
      const { res, fetch, core } = await run(event);
      assertOptimized(res);
      assert.equal(res.headers.vary, "Accept-Encoding, User-Agent");
      assert.equal(res.headers["x-robots-tag"], "noarchive");
      assert.equal(res.cookies, undefined);
      assert.equal(fetch.calls.length, 1);
      assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
      assertCoreNeverSawSigV4(core);
      assert.equal(core.calls.optimize.length, 1);
    }
  });

  test("proxy-style event with authorization: AWS4-HMAC-SHA256 + iam is optimized, SigV4 stripped", async () => {
    const event = createOacSignedEvent({ includeSigV4Header: true });
    assert.ok(event.headers.authorization.startsWith("AWS4-HMAC-SHA256 "));
    const { res, fetch, core } = await run(event);
    assertOptimized(res);
    assertCoreNeverSawSigV4(core);
    assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
    assert.equal(hasAmzHeader(fetch.calls[0].headers), false);
  });

  test("classification matrix", () => {
    const iam = { iam: { ...SAMPLE_OAC_IAM_IDENTITY } };
    const sig = SAMPLE_SIGV4_HEADERS.authorization;
    const cases = [
      ["AWS_IAM (no authorization)", createOacSignedEvent(), "oac-service", true],
      ["AWS_IAM + SigV4 passthrough", createOacSignedEvent({ includeSigV4Header: true }), "oac-service", true],
      ["anonymous", createDirectViewerEvent(), "anonymous", false],
      ["spoofed SigV4, no iam", createDirectViewerEvent({ headers: { authorization: sig } }), "viewer-credentials", false],
      ["spoofed SigV4 + token, no iam", createDirectViewerEvent({ headers: { ...SAMPLE_SIGV4_HEADERS } }), "viewer-credentials", false],
      ["x-amz-security-token alone, no iam", createDirectViewerEvent({ headers: { "x-amz-security-token": "t" } }), "viewer-credentials", false],
      ["iam + Bearer", createLambdaUrlV2Event({ authorizer: iam, headers: { authorization: "Bearer x" } }), "viewer-credentials", false],
      ["iam + lowercase sigv4", createLambdaUrlV2Event({ authorizer: iam, headers: { authorization: `aws4-hmac-sha256 ${sig.slice(17)}` } }), "viewer-credentials", false],
      ["iam + empty authorization", createLambdaUrlV2Event({ authorizer: iam, headers: { authorization: "" } }), "viewer-credentials", false],
      ["iam null + SigV4", createLambdaUrlV2Event({ authorizer: { iam: null }, headers: { authorization: sig } }), "viewer-credentials", false],
      ["iam {} + SigV4", createLambdaUrlV2Event({ authorizer: { iam: {} }, headers: { authorization: sig } }), "viewer-credentials", false],
      ["iam {} alone", createLambdaUrlV2Event({ authorizer: { iam: {} } }), "anonymous", false],
      ["OAC + cookies[]", createOacSignedEvent({ cookies: ["a=b"] }), "viewer-credentials", true],
      ["OAC + cookie", createOacSignedEvent({ headers: { cookie: "a=b" } }), "viewer-credentials", true],
      ["OAC + poppy-session", createOacSignedEvent({ headers: { "poppy-session": "opaque" } }), "viewer-credentials", true],
      ["OAC + proxy-authorization", createOacSignedEvent({ headers: { "proxy-authorization": "Basic eA==" } }), "viewer-credentials", true],
      ["OAC + signal", createOacSignedEvent({ headers: { [VIEWER_CREDENTIALS_SIGNAL_HEADER]: "1" } }), "viewer-credentials", true],
    ];
    for (const [name, event, mode, serviceAuth] of cases) {
      const got = classifyLambdaUrlAuth(event);
      assert.equal(got.mode, mode, name);
      assert.equal(got.serviceAuth, serviceAuth, name);
    }
    for (const a of VIEWER_AUTHORIZATIONS) {
      assert.equal(classifyLambdaUrlAuth(createDirectViewerEvent({ headers: { authorization: a } })).mode, "viewer-credentials");
    }
  });
});

describe("viewer Authorization fails safe and is never forwarded", () => {
  test("anonymous and viewer-credential events without service auth get 403 and no fetch", async () => {
    const events = [
      createDirectViewerEvent(),
      createDirectViewerEvent({ headers: { ...SAMPLE_SIGV4_HEADERS } }),
      ...[...VIEWER_AUTHORIZATIONS, SAMPLE_SIGV4_HEADERS.authorization]
        .map((authorization) => createDirectViewerEvent({ headers: { authorization } })),
      createOacSignedEvent({ headers: { authorization: "Bearer eyJ.dummy.sig" } }),
      createOacSignedEvent({ headers: { authorization: "" } }),
    ];
    for (const event of events) {
      const { res, fetch, core } = await run(event);
      assertFailSafe(res, 403, "service-auth-required");
      assert.equal(fetch.calls.length, 0);
      assert.equal(core.calls.optimize.length, 0);
    }
  });

  test("requireServiceAuth:false: every viewer Authorization passes through unoptimized, never forwarded", async () => {
    const events = [
      ...VIEWER_AUTHORIZATIONS.map((authorization) => createDirectViewerEvent({ headers: { authorization } })),
      createDirectViewerEvent({ headers: { ...SAMPLE_SIGV4_HEADERS } }),
      createOacSignedEvent({ headers: { authorization: "Bearer eyJ.dummy.sig" } }),
    ];
    for (const forceEligible of [false, true]) {
      for (const event of events) {
        const { res, fetch, core } = await run(event, { requireServiceAuth: false, core: spyCore({ forceEligible }) });
        assert.equal(res.statusCode, 200);
        assertUnoptimized(res);
        // Direct mode keeps the origin lifetime, unless the request carries the reader variant
        // (the OAC-shaped event does): then it could land in the reader partition.
        if (event.headers[VARIANT_HEADER] === READER_VARIANT) assertPrivateFallback(res);
        else assert.equal(res.headers["cache-control"], "public, max-age=60");
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
        assert.equal(core.calls.optimize.length, 0);
      }
    }
  });
});

describe("viewer cookies and sessions fail safe and are never forwarded", () => {
  const variants = {
    "cookies array": { cookies: ["session=abc", "theme=dark"] },
    "cookie header": { headers: { cookie: "session=abc" } },
    "poppy-session": { headers: { "poppy-session": "opaque" } },
    "proxy-authorization": { headers: { "proxy-authorization": "Basic eDp5" } },
    "viewer credentials signal": { headers: { [VIEWER_CREDENTIALS_SIGNAL_HEADER]: "1" } },
  };
  for (const [name, options] of Object.entries(variants)) {
    test(`${name} on an OAC reader request`, async () => {
      for (const forceEligible of [false, true]) {
        const { res, fetch, core } = await run(createOacSignedEvent(options), { core: spyCore({ forceEligible }) });
        assert.equal(res.statusCode, 200);
        assertUnoptimized(res);
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
        assert.equal(core.calls.optimize.length, 0);
      }
    });
  }
});

describe("fixed approved origin, mixed content and redirects", () => {
  test("spoofed host headers never change the origin URL; redirect is manual", async () => {
    const event = createOacSignedEvent({
      headers: {
        host: "evil.example", "x-forwarded-host": "evil.example",
        forwarded: "host=evil.example;proto=http", "x-original-url": "https://evil.example/x",
      },
    });
    const { res, fetch } = await run(event);
    assertOptimized(res);
    assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
  });

  test("requestContext.domainName never becomes the origin", async () => {
    const { fetch } = await run(createOacSignedEvent({ domainName: "evil.example" }));
    assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
  });

  test("origin path prefix applies to the fetch only; core still matches the public path", async () => {
    const { res, fetch, core } = await run(createOacSignedEvent({ rawPath: "/guides/migration" }), {
      originBaseUrl: "https://origin.aster.example/site/",
    });
    assertCleanOriginFetch(fetch.calls[0], { expectedUrl: "https://origin.aster.example/site/guides/migration" });
    assert.equal(new URL(core.calls.shouldOptimize[0].url).pathname, "/guides/migration");
    assert.equal(res.headers["cache-control"], "private, no-store");
  });

  test("bare ? (rawQueryString \"\") never yields a trailing ? on core or origin URLs", async () => {
    const { res, fetch, core } = await run(createOacSignedEvent({ rawQueryString: "" }));
    assertOptimized(res);
    assert.ok(!fetch.calls[0].url.includes("?"));
    assert.ok(!core.calls.shouldOptimize[0].url.includes("?"));
  });

  test("3xx from origin is never followed and is returned unoptimized", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const origin = () => createOriginResponse({ preset: "redirect", status });
      const { res, fetch } = await run(createOacSignedEvent(), { origin });
      assert.equal(res.statusCode, status);
      assert.equal(res.headers.location, "https://login.aster.example/sso?next=/pricing");
      assertPrivateFallback(res, `${status}`);
      assert.equal(fetch.calls.length, 1);
      assert.equal(fetch.calls[0].redirect, "manual");
    }
  });

  test("unsafe configuration (including http:// mixed content) is rejected at config time", () => {
    for (const originBaseUrl of [
      "http://origin.aster.example", "https://user:pw@origin.aster.example",
      "https://origin.aster.example/?x=1", "https://origin.aster.example/#f",
      `https://${LAMBDA_URL_DOMAIN}`, "https://abc.lambda-url.eu-west-1.on.aws/",
      "https://localhost", "https://127.0.0.1", "https://169.254.169.254", "https://[::1]",
      "not a url", undefined, "",
    ]) {
      assert.throws(() => setup({ originBaseUrl }), TypeError, String(originBaseUrl));
    }
    assert.throws(() => setup({ functionUrlDomain: "origin.aster.example" }), TypeError);
    for (const paths of [undefined, [], ["pricing"], ["//evil.example"], ["/a/../b"], ["/a?x"], ["/a%2e"], ["/a b"]]) {
      assert.throws(() => setup({ paths }), TypeError, JSON.stringify(paths));
    }
    assert.equal(MAX_PUBLIC_PATH_LENGTH, 255);
    for (const path of ["/pricing\\x", "/pricing*", "/a//b", "/" + "a".repeat(255)]) {
      assert.throws(() => validateLambdaUrlConfig({ originBaseUrl: DEFAULT_ORIGIN_BASE_URL, paths: [path] }), TypeError, path.slice(0, 20));
      assert.throws(() => setup({ paths: [path] }), TypeError, `subject: ${path.slice(0, 20)}`);
    }
    for (const paths of [["/" + "a".repeat(254)], ["/", "/docs/api"]]) {
      assert.doesNotThrow(() => validateLambdaUrlConfig({ originBaseUrl: DEFAULT_ORIGIN_BASE_URL, paths }), paths[0].slice(0, 20));
      assert.doesNotThrow(() => setup({ paths }), `subject: ${paths[0].slice(0, 20)}`);
    }
    for (const timeoutMs of [0, -1, 1.5, 60_001, Infinity]) assert.throws(() => setup({ timeoutMs }), TypeError);
    for (const maxResponseBytes of [0, -1, 1.5, MAX_RESPONSE_BYTES_LIMIT + 1, NaN]) {
      assert.throws(() => setup({ maxResponseBytes }), TypeError, String(maxResponseBytes));
    }
    assert.throws(() => setup({ requireServiceAuth: "false" }), TypeError);
    assert.doesNotThrow(() => setup({ maxResponseBytes: MAX_RESPONSE_BYTES_LIMIT }));
  });
});

describe("loop prevention", () => {
  test("incoming loop header fails safe without any origin fetch", async () => {
    for (const make of [createOacSignedEvent, createDirectViewerEvent]) {
      const { res, fetch } = await run(make({ headers: { [LOOP_HEADER]: "1" } }));
      assertFailSafe(res, 508, "loop-detected");
      assert.equal(fetch.calls.length, 0);
    }
  });

  test("origin host equal to the invoked Function URL domain fails safe", async () => {
    const { res, fetch } = await run(createOacSignedEvent({ domainName: "origin.aster.example" }));
    assertFailSafe(res, 500, "origin-misconfigured");
    assert.equal(fetch.calls.length, 0);
  });

  test("outbound fetch carries the loop header and a user-agent core does not treat as a reader", async () => {
    const { fetch } = await run(createOacSignedEvent());
    assert.equal(fetch.calls[0].headers[LOOP_HEADER], "1");
    assert.equal(fetch.calls[0].headers["user-agent"], ORIGIN_FETCH_USER_AGENT);
    assert.equal(isReader(ORIGIN_FETCH_USER_AGENT), false);
  });
});

describe("request gates", () => {
  test("non-enrolled and non-exact paths are rejected without fetching", async () => {
    for (const rawPath of ["/pricing/", "/pricing/../app", "/Pricing", "/app", "/pricing%2F..%2Fapp", "//pricing", "/"]) {
      const { res, fetch } = await run(createOacSignedEvent({ rawPath }));
      assertFailSafe(res, 404, "path-not-enrolled");
      assert.equal(fetch.calls.length, 0, rawPath);
    }
  });

  test("non-GET/HEAD methods are rejected without fetching", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      const { res, fetch } = await run(createOacSignedEvent({ method, body: "x=1" }));
      assertFailSafe(res, 405, "method-not-allowed");
      assert.equal(res.headers.allow, "GET, HEAD");
      assert.equal(fetch.calls.length, 0);
    }
  });

  test("HEAD passes through with an empty body and is never optimized", async () => {
    const { res, fetch, core } = await run(createOacSignedEvent({ method: "HEAD" }));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body, "");
    assert.equal(fetch.calls[0].method, "HEAD");
    assert.equal(core.calls.optimize.length, 0);
  });

  test("query string, every core bypass header (incl. if-range), no-transform and non-readers pass through", async () => {
    assert.ok(NON_CREDENTIAL_BYPASS_HEADERS.includes("if-range"));
    const cases = [
      [{ rawQueryString: "preview=1" }, `${ORIGIN_PRICING}?preview=1`],
      [{ headers: { "cache-control": "no-transform" } }, ORIGIN_PRICING],
      ...NON_CREDENTIAL_BYPASS_HEADERS.map((h) => [{ headers: { [h]: '"v1"' } }, ORIGIN_PRICING]),
      ...NON_READER_USER_AGENTS.map((userAgent) => [{ userAgent }, ORIGIN_PRICING]),
    ];
    for (const forceEligible of [false, true]) {
      for (const [options, expectedUrl] of cases) {
        const { res, fetch, core } = await run(createOacSignedEvent(options), { core: spyCore({ forceEligible }) });
        assertUnoptimized(res);
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl });
        assert.equal(core.calls.optimize.length, 0, JSON.stringify(options));
      }
    }
  });

  test("bypass headers cover core's UNSAFE_REQUEST_HEADERS exactly (credentials via auth matrix)", () => {
    for (const h of UNSAFE_REQUEST_HEADERS) {
      assert.ok(NON_CREDENTIAL_BYPASS_HEADERS.includes(h) || VIEWER_CREDENTIAL_HEADERS.includes(h), h);
    }
  });
});

describe("conditional requests are the origin's to answer", () => {
  const ETAG = '"v1"';
  const LAST_MODIFIED = "Sat, 19 Dec 2026 12:00:00 GMT";
  const EARLIER = "Fri, 18 Dec 2026 12:00:00 GMT";
  /** An origin with validators, as RFC 9110 section 13 has it. */
  const conditionalOrigin = ({ init }) => {
    const sent = new Headers(init.headers);
    const since = (name) => Date.parse(sent.get(name));
    const failed = (sent.has("if-match") && sent.get("if-match") !== ETAG) || since("if-unmodified-since") < Date.parse(LAST_MODIFIED);
    const unchanged = sent.get("if-none-match") === ETAG || since("if-modified-since") >= Date.parse(LAST_MODIFIED);
    if (!failed && !unchanged) return createOriginResponse();
    return new Response(null, { status: failed ? 412 : 304, headers: { etag: ETAG, "last-modified": LAST_MODIFIED, "cache-control": "public, max-age=60", "cdn-cache-control": "max-age=600" } });
  };
  const CASES = [
    ["if-none-match", ETAG, 304, "original", "request_bypass"],
    ["if-modified-since", LAST_MODIFIED, 304, "original", "request_bypass"],
    ["if-match", '"v0"', 412, "error", "upstream_4xx"],
    ["if-unmodified-since", EARLIER, 412, "error", "upstream_4xx"],
  ];

  test("the cases cover every conditional header", () => {
    assert.deepEqual(CASES.map(([name]) => name).sort(), [...CONDITIONAL_REQUEST_HEADERS].sort());
  });

  for (const [name, value, status, result, reason] of CASES) {
    for (const accept of ["text/html", "text/markdown"]) {
      test(`${name} with Accept: ${accept}: forwarded, ${status}, never optimized`, async () => {
        for (const forceEligible of [false, true]) {
          const events = [];
          const { res, fetch, core } = await run(createOacSignedEvent({ headers: { accept, [name]: value } }), {
            origin: conditionalOrigin, markdown: true, metrics: true, region: null, core: spyCore({ forceEligible }), analytics: (e) => events.push(e),
          });
          assert.equal(core.calls.optimize.length, 0);
          assert.equal(fetch.calls.length, 1);
          assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING, allowConditional: true });
          assert.equal(fetch.calls[0].headers[name], value);
          assert.deepEqual([res.statusCode, res.body, res.headers.etag, res.headers["last-modified"]], [status, "", ETAG, LAST_MODIFIED]);
          assertPrivateFallback(res, name);
          assert.deepEqual(events.map((e) => [e.result, e.reason, e.metrics.format, e.metrics.processingUs]), [[result, reason, null, null]]);
        }
      });
    }

    test(`${name} that the page passes gets the whole original page`, async () => {
      const passing = { "if-none-match": '"v0"', "if-modified-since": EARLIER, "if-match": ETAG, "if-unmodified-since": LAST_MODIFIED }[name];
      const events = [];
      const { res, core } = await run(createOacSignedEvent({ headers: { [name]: passing } }), { origin: conditionalOrigin, analytics: (e) => events.push(e) });
      assert.equal(res.statusCode, 200);
      assertUnoptimized(res);
      assertPrivateFallback(res, name);
      assert.equal(core.calls.optimize.length, 0);
      assert.deepEqual(events.map((e) => `${e.result}/${e.reason}`), ["original/request_bypass"]);
    });
  }

  test("only validators are added: credentials, ranges, host and x-amz-* stay behind, and an optimized fetch gets none", async () => {
    const validators = Object.fromEntries(CASES.map(([name, value]) => [name, value]));
    const { fetch } = await run(createOacSignedEvent({
      includeSigV4Header: true,
      headers: { ...validators, range: "bytes=0-9", "if-range": ETAG, cookie: "session=x", "poppy-session": "p", "proxy-authorization": "Basic x", "cache-control": "no-cache" },
    }));
    assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING, allowConditional: true });
    assert.ok(!hasAmzHeader(fetch.calls[0].headers));
    for (const [name, value] of Object.entries(validators)) assert.equal(fetch.calls[0].headers[name], value);

    const eligible = await run(createOacSignedEvent());
    assertOptimized(eligible.res);
    assertCleanOriginFetch(eligible.fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
  });
});

describe("origin response gates (real core policy)", () => {
  test("unsafe origin responses pass through unchanged, even if core were forced eligible", async () => {
    const presets = [
      "private-html", "no-store-html", "no-transform-html", "no-cache-control", "empty-cache-control",
      "signature-html", "set-cookie-html", "json", "forbidden", "not-found", "server-error",
      "signature-input-html", "vercel-cdn-private-html", "edge-control-no-store-html", "cdn-no-transform-html",
    ];
    for (const forceEligible of [false, true]) {
      for (const preset of presets) {
        const expected = createOriginResponse({ preset });
        const expectedBody = await expected.text();
        const { res, core } = await run(createOacSignedEvent(), {
          origin: () => createOriginResponse({ preset }), core: spyCore({ forceEligible }),
        });
        assert.equal(res.statusCode, expected.status, preset);
        assert.equal(res.body, expectedBody, preset);
        assertPrivateFallback(res, preset);
        assert.equal(core.calls.optimize.length, 0, preset);
      }
    }
  });

  test("Vercel / Cloudflare / Surrogate / Edge CDN cache headers and stale validators are stripped on rewrite", async () => {
    const { res } = await run(createOacSignedEvent(), { origin: "cdn-headers-html" });
    assertOptimized(res);
    for (const h of ["vercel-cdn-cache-control", "cloudflare-cdn-cache-control", "cdn-cache-control",
      "surrogate-control", "edge-control", "expires", "age", "pragma", "content-md5", "digest"]) {
      assert.ok(!(h in res.headers), h);
    }
  });

  test("multi-value Set-Cookie maps to top-level cookies, never comma-joined in headers", async () => {
    const { res } = await run(createOacSignedEvent(), { origin: "set-cookie-html" });
    assert.deepEqual(res.cookies, ["session=abc; Path=/; HttpOnly; Secure", "theme=dark; Path=/"]);
    assert.ok(!("set-cookie" in res.headers));
    for (const v of Object.values(res.headers)) assert.ok(!v.includes("session=abc"));
    assertUnoptimized(res);
  });
});

describe("negative gates and defense in depth on rewrites", () => {
  test("Vercel-CDN-Cache-Control: private, Edge-Control: no-store, CDN no-transform and Signature-Input fail safe", async () => {
    for (const preset of ["vercel-cdn-private-html", "edge-control-no-store-html", "cdn-no-transform-html", "signature-input-html"]) {
      for (const forceEligible of [false, true]) {
        const { res, core } = await run(createOacSignedEvent(), {
          origin: () => createOriginResponse({ preset }), core: spyCore({ forceEligible }),
        });
        assert.equal(res.statusCode, 200, preset);
        assertUnoptimized(res);
        assertPrivateFallback(res, preset);
        assert.equal(core.calls.optimize.length, 0, `${preset}: adapter gate stops before core`);
        assert.equal(isOptimizableOriginResponse(createOriginResponse({ preset })), false, preset);
      }
    }
  });

  test("a custom core that leaves stale lifetimes, CDN overrides and Set-Cookie on a rewrite is cleaned", async () => {
    const sloppy = async () => {
      const headers = new Headers({
        "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "User-Agent",
        expires: "Sun, 20 Dec 2026 13:00:00 GMT", age: "30", pragma: "cache",
        "cdn-cache-control": "max-age=600", "vercel-cdn-cache-control": "max-age=600",
        "cloudflare-cdn-cache-control": "max-age=600", "surrogate-control": "max-age=600", "edge-control": "cache-maxage=600",
      });
      headers.append("set-cookie", "leak=1");
      return new Response("<p>rewritten</p>", { status: 200, headers });
    };
    const { res } = await run(createOacSignedEvent(), { core: spyCore({ optimize: sloppy }) });
    assert.equal(res.body, "<p>rewritten</p>");
    assert.equal(res.headers["cache-control"], "private, no-store");
    assert.equal(res.cookies, undefined);
    for (const h of ["expires", "age", "pragma", ...CDN_CACHE_HEADERS, "set-cookie"]) assert.ok(!(h in res.headers), h);
  });

  test("maxResponseBytes below core.DEFAULT_MAX_BYTES bounds core's gate and read (maxBytes passed through)", async () => {
    const cap = 150_000;
    assert.ok(cap < DEFAULT_MAX_BYTES);
    const { res, core } = await run(createOacSignedEvent(), { maxResponseBytes: cap });
    assertOptimized(res);
    assert.deepEqual(core.calls.optimize[0].options, { maxBytes: cap });

    const atDefault = await run(createOacSignedEvent());
    assert.deepEqual(atDefault.core.calls.optimize[0].options, { maxBytes: DEFAULT_MAX_BYTES });
  });

  test("tight maxResponseBytes: a page within the cap optimizes, a page over it is 502 before core", async () => {
    // 60 KB page, cap 100 KB: optimize cap is 100 KB, so it optimizes; cap 50 KB would 502.
    const page = SAMPLE_HTML.replace("</main>", `<p>${"y".repeat(60_000)}</p></main>`);
    const ok = await run(createOacSignedEvent(), { maxResponseBytes: 100_000, origin: () => createOriginResponse({ body: page }) });
    assert.equal(ok.res.headers["cache-control"], "private, no-store");
    const tooBig = await run(createOacSignedEvent(), { maxResponseBytes: 50_000, origin: () => createOriginResponse({ body: page }) });
    assertFailSafe(tooBig.res, 502, "response-too-large");
    assert.equal(tooBig.core.calls.optimize.length, 0);
  });
});

describe("no object-identity reliance", () => {
  test("core returning a reconstructed Response when declining is treated as a bypass", async () => {
    const reconstruct = async (_req, response) =>
      new Response(response.body, { status: response.status, headers: response.headers });
    const { res, core } = await run(createOacSignedEvent(), { core: spyCore({ optimize: reconstruct }) });
    assert.equal(core.calls.optimize.length, 1);
    assert.equal(res.statusCode, 200);
    assertUnoptimized(res);
    assertPrivateFallback(res);
    assert.equal(res.headers.etag, '"v1"');
  });

  test("a reconstructed decline with a different body is ignored; the original is returned", async () => {
    const tampered = async (_req, response) =>
      new Response("TAMPERED", { status: 200, headers: response.headers });
    const { res } = await run(createOacSignedEvent(), { core: spyCore({ optimize: tampered }) });
    assertUnoptimized(res);
  });

  test("real core wrapped to reconstruct its own declines still optimizes eligible pages", async () => {
    const wrapped = async (req, response, paths) => {
      const out = await defaultCore.optimize(req, response, paths);
      return out === response ? new Response(response.body, response) : out;
    };
    const ok = await run(createOacSignedEvent(), { core: spyCore({ optimize: wrapped }) });
    assertOptimized(ok.res);
    const tiny = "<!doctype html><title>x</title><p>hi</p>"; // below core's minimum text: core declines
    const declined = await run(createOacSignedEvent(), {
      core: spyCore({ optimize: wrapped }), origin: () => createOriginResponse({ body: tiny }),
    });
    assertUnoptimized(declined.res, tiny);
  });

  test("isRewrittenResponse is header-based", () => {
    assert.equal(isRewrittenResponse(new Response("x", { headers: { "cache-control": "private, no-store", vary: "User-Agent" } })), true);
    assert.equal(isRewrittenResponse(new Response("x", { headers: { "cache-control": "public, max-age=60", vary: "User-Agent" } })), false);
    assert.equal(isRewrittenResponse(new Response("x", { headers: { "cache-control": "private, no-store, s-maxage=60", vary: "User-Agent" } })), false);
    assert.equal(isRewrittenResponse(new Response("x", { headers: { "cache-control": "private, no-store" } })), false);
    assert.equal(isRewrittenResponse(new Response("x", { status: 500, headers: { "cache-control": "private, no-store", vary: "*" } })), false);
    assert.equal(isRewrittenResponse(null), false);
  });

  test("a throwing core.optimize falls back to the untouched origin response", async () => {
    const { res } = await run(createOacSignedEvent(), { core: spyCore({ optimize: async () => { throw new Error("boom"); } }) });
    assert.equal(res.statusCode, 200);
    assertUnoptimized(res);
  });
});

describe("response size limits", () => {
  test("defaults: 4 MiB cap stays under the 6 MB buffered limit even base64-encoded", () => {
    assert.equal(DEFAULT_MAX_RESPONSE_BYTES, 4_194_304);
    assert.ok(Math.ceil(DEFAULT_MAX_RESPONSE_BYTES / 3) * 4 < 6_000_000);
    assert.equal(DEFAULT_MAX_BYTES, 1_048_576);
  });

  test("declared Content-Length above maxResponseBytes: 502 response-too-large, body cancelled", async () => {
    let cancelled = false;
    const origin = () => new Response(new ReadableStream({
      pull(c) { c.enqueue(new Uint8Array(1024)); }, cancel() { cancelled = true; },
    }), { headers: { "content-type": "text/html", "cache-control": "public", "content-length": String(DEFAULT_MAX_RESPONSE_BYTES + 1) } });
    const { res } = await run(createOacSignedEvent(), { origin });
    assertFailSafe(res, 502, "response-too-large");
    assert.equal(cancelled, true);
  });

  test("streamed body without Content-Length over the cap: 502, stream cancelled cleanly", async () => {
    for (const userAgent of ["Claude-User", "Mozilla/5.0"]) {
      let cancelled = false;
      let pulled = 0;
      const origin = () => new Response(new ReadableStream({
        // Bounded (3 MiB) so a missing cap fails the assertions instead of hanging the suite.
        pull(c) {
          if (pulled >= 3 * 1_048_576) return c.close();
          pulled += 16_384; c.enqueue(new Uint8Array(16_384).fill(65));
        },
        cancel() { cancelled = true; },
      }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public" } });
      const { res } = await run(createOacSignedEvent({ userAgent }), { origin, maxResponseBytes: 200_000 });
      assertFailSafe(res, 502, "response-too-large");
      assert.equal(cancelled, true, userAgent);
      // Core's clone read is bounded by min(DEFAULT_MAX_BYTES, maxResponseBytes) too.
      assert.ok(pulled < 400_000, `stopped reading near the 200 KB cap (${pulled})`);
    }
  });

  test("HTML above core.DEFAULT_MAX_BYTES and within maxResponseBytes passes through unoptimized", async () => {
    const big = SAMPLE_HTML.replace("</main>", `<p>${"x".repeat(DEFAULT_MAX_BYTES + 200_000)}</p></main>`);
    for (const withLength of [true, false]) {
      const origin = () => {
        const r = createOriginResponse({ body: big });
        if (!withLength) {
          const h = new Headers(r.headers); h.delete("content-length");
          return new Response(r.body, { status: 200, headers: h });
        }
        return r;
      };
      const { res } = await run(createOacSignedEvent(), { origin });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.length, big.length);
      assert.equal(res.body, big);
      assertPrivateFallback(res, "1 MiB+ fallback");
    }
  });
});

describe("upstream failures", () => {
  test("network error returns a clean 502", async () => {
    const secret = "connect ECONNREFUSED 10.0.0.7:443 internal-origin.corp";
    const { res } = await run(createOacSignedEvent(), { origin: new TypeError(secret) });
    assertFailSafe(res, 502, "upstream-error");
    assert.ok(!res.body.includes("ECONNREFUSED") && !JSON.stringify(res.headers).includes("10.0.0.7"));
  });

  test("timeout error returns a clean 504", async () => {
    const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const { res } = await run(createOacSignedEvent(), { origin: err });
    assertFailSafe(res, 504, "upstream-timeout");
  });

  test("a hanging fetch, and a hanging body, are aborted by timeoutMs (504)", async () => {
    const hangingFetch = () => new Promise(() => {});
    const hangingBody = () => new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), {
      headers: { "content-type": "text/html", "cache-control": "public" },
    });
    for (const origin of [hangingFetch, hangingBody]) {
      for (const userAgent of ["Claude-User", "Mozilla/5.0"]) {
        const started = Date.now();
        const { res } = await run(createOacSignedEvent({ userAgent }), { origin, timeoutMs: 30 });
        assertFailSafe(res, 504, "upstream-timeout");
        assert.ok(Date.now() - started < 2000);
      }
    }
  });

  test("a broken origin body stream returns 502", async () => {
    const origin = () => new Response(new ReadableStream({ pull(c) { c.error(new Error("reset")); } }), {
      headers: { "content-type": "text/html", "cache-control": "public" },
    });
    const { res } = await run(createOacSignedEvent({ userAgent: "Mozilla/5.0" }), { origin });
    assertFailSafe(res, 502, "upstream-error");
  });
});

describe("v2 schema and runtime shape", () => {
  test("invalid events return a clean 400 without fetching", async () => {
    for (const event of [null, {}, { version: "1.0", rawPath: "/pricing" }, { ...createOacSignedEvent(), rawPath: 5 }]) {
      const { res, fetch } = await run(event);
      assertFailSafe(res, 400, "invalid-event");
      assert.equal(fetch.calls.length, 0);
    }
  });

  test("createHandler returns a promise-returning single-argument function", async () => {
    const { handler } = setup();
    assert.ok(handler.length <= 1);
    const p = handler(createOacSignedEvent());
    assert.ok(p instanceof Promise);
    await p;
    assert.equal(typeof envHandler, "function");
    assert.ok(envHandler.length <= 1);
  });

  test("schema validator rejects malformed responses", () => {
    const ok = { statusCode: 200, headers: { "content-type": "text/html" }, body: "", isBase64Encoded: false };
    assertValidLambdaUrlV2Response(ok);
    for (const bad of [
      { ...ok, statusCode: "200" },
      { ...ok, headers: { "Content-Type": "text/html" } },
      { ...ok, headers: { "set-cookie": "a=b, c=d" } },
      { ...ok, headers: { x: "a\r\nb" } },
      { ...ok, cookies: "a=b" },
      { ...ok, body: Buffer.from("x") },
      { ...ok, isBase64Encoded: "false" },
      { ...ok, multiValueHeaders: {} },
    ]) assert.throws(() => assertValidLambdaUrlV2Response(bad));
  });

  test("binary and non-UTF-8 pass-through is base64 encoded", async () => {
    const bytes = new Uint8Array([0, 255, 1, 254]);
    for (const type of ["application/octet-stream", "text/plain; charset=iso-8859-1"]) {
      const origin = () => new Response(bytes, { headers: { "content-type": type, "cache-control": "public" } });
      const { res } = await run(createOacSignedEvent(), { origin });
      assert.equal(res.isBase64Encoded, true, type);
      assert.deepEqual([...Buffer.from(res.body, "base64")], [...bytes]);
    }
  });
});

describe("env-backed handler(event) entrypoint", () => {
  const KEYS = ["MARQUE_ORIGIN_BASE_URL", "MARQUE_CACHE", "MARQUE_PUBLIC_PATHS", "MARQUE_ORIGIN_TIMEOUT_MS",
    "MARQUE_MAX_RESPONSE_BYTES", "MARQUE_REQUIRE_SERVICE_AUTH", "MARQUE_FUNCTION_URL_DOMAIN",
    "MARQUE_ANALYTICS_ENABLED", "MARQUE_ANALYTICS_JSON", "MARQUE_ANALYTICS_ENV", "MARQUE_ANALYTICS_PAGE_ALIASES",
    "MARQUE_ANALYTICS_DURABLE_MODE", "MARQUE_MARKDOWN", "MARQUE_SITE_ORIGIN", "MARQUE_METRICS", "AWS_REGION",
    "MARQUE_OBSERVE_AGENTS", "MARQUE_MARKDOWN_BY_ACCEPT", "MARQUE_ACTIONS_ENABLED", "MARQUE_FETCH_HTML_FOR_ACTIONS", "MARQUE_ACTION_IDS"];

  async function withEnv(env, fn) {
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    const savedError = console.error;
    const logs = [];
    console.error = (...a) => logs.push(a.join(" "));
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, env);
    try { return await fn(logs); } finally {
      for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
      globalThis.fetch = savedFetch;
      console.error = savedError;
    }
  }

  test("configured from env, uses globalThis.fetch and the real core", async () => {
    await withEnv({
      MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL,
      MARQUE_PUBLIC_PATHS: '["/pricing","/guides/migration"]',
      MARQUE_ORIGIN_TIMEOUT_MS: "3000",
      MARQUE_MAX_RESPONSE_BYTES: "2000000",
    }, async () => {
      const fetch = createRecordingFetch("public-html");
      globalThis.fetch = fetch;
      const res = await envHandler(createOacSignedEvent());
      assertValidLambdaUrlV2Response(res);
      assertOptimized(res);
      assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
      assertFailSafe(await envHandler(createDirectViewerEvent()), 403, "service-auth-required");
    });
  });

  test("comma-separated paths and MARQUE_REQUIRE_SERVICE_AUTH=false", async () => {
    await withEnv({
      MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL,
      MARQUE_PUBLIC_PATHS: "/pricing, /guides/migration",
      MARQUE_REQUIRE_SERVICE_AUTH: "false",
    }, async () => {
      globalThis.fetch = createRecordingFetch("public-html");
      const res = await envHandler(createDirectViewerEvent({ rawPath: "/guides/migration" }));
      assertOptimized(res);
    });
    assert.deepEqual(configFromEnv({ MARQUE_ORIGIN_BASE_URL: "https://a.example", MARQUE_PUBLIC_PATHS: "/a,/b" }).paths, ["/a", "/b"]);
  });

  test("missing or invalid env returns a clean 500 config-invalid, never throws or fetches", async () => {
    for (const env of [
      {},
      { MARQUE_ORIGIN_BASE_URL: "http://origin.aster.example", MARQUE_PUBLIC_PATHS: "/pricing" },
      { MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "[not json" },
      { MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_ORIGIN_TIMEOUT_MS: "soon" },
      { MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_MAX_RESPONSE_BYTES: "9000000" },
      { MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_REQUIRE_SERVICE_AUTH: "maybe" },
      ...[undefined, "", "http://aster.example", "https://aster.example/path", " https://aster.example", "aster.example"].map((MARQUE_SITE_ORIGIN) => ({
        MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_MARKDOWN: "true",
        ...(MARQUE_SITE_ORIGIN === undefined ? {} : { MARQUE_SITE_ORIGIN }),
      })),
      { MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_SITE_ORIGIN: "https://aster.example/path" }, // even with Markdown off
    ]) {
      await withEnv(env, async (logs) => {
        const fetch = createRecordingFetch("public-html");
        globalThis.fetch = fetch;
        const res = await envHandler(createOacSignedEvent());
        assertValidLambdaUrlV2Response(res);
        assertFailSafe(res, 500, "config-invalid");
        assert.equal(fetch.calls.length, 0);
        assert.equal(logs.length, 1);
      });
    }
  });

  test("no value of MARQUE_ACTIONS_ENABLED is an error without bundled actions, or needs MARQUE_SITE_ORIGIN", async () => {
    await withEnv({ MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing" }, async (logs) => {
      globalThis.fetch = createRecordingFetch("public-html");
      for (const value of ["true", "false", "", "yes"]) {
        process.env.MARQUE_ACTIONS_ENABLED = value;
        assertOptimized(await envHandler(createOacSignedEvent()));
      }
      assert.deepEqual(logs, []);
    });
  });

  test("a package without cache/ works as long as the page cache is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "marque-aws-no-cache-"));
    try {
      copyFileSync(subjectPath ? resolve(subjectPath) : fileURLToPath(new URL("./handler.mjs", import.meta.url)), join(dir, "handler.mjs"));
      const imports = {};
      for (const [name, file, source] of [["#marque/core", "core.mjs", "core/index.mjs"], ["#marque/core/policy", "policy.mjs", "core/policy.mjs"], ["#marque/analytics", "analytics.mjs", "analytics/index.mjs"]]) {
        writeFileSync(join(dir, file), `export * from ${JSON.stringify(new URL(`../../${source}`, import.meta.url).href)};\n`);
        imports[name] = `./${file}`;
      }
      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", imports }));
      const isolated = await import(pathToFileURL(join(dir, "handler.mjs")).href);
      const options = { originBaseUrl: "https://origin.example.com", paths: ["/pricing"], fetch: async () => new Response("<!doctype html><title>t</title><main><p>Text.</p></main>", { headers: { "content-type": "text/html" } }) };
      const event = fx.createOacSignedEvent({ rawPath: "/pricing", userAgent: "Claude-User/1.0" });
      for (const cache of [undefined, null, false, { enabled: false }]) assert.equal((await isolated.createHandler({ ...options, cache })(event)).statusCode, 200);
      assert.throws(() => isolated.createHandler({ ...options, cache: true }), /^Error: Marque cache not found next to core \(ERR_PACKAGE_IMPORT_NOT_DEFINED\)$/);
      await assert.rejects(isolated.loadCacheModule(), /Marque cache not found/);
      // Nor does the entrypoint need it, until it is asked for one.
      await withEnv({ MARQUE_ORIGIN_BASE_URL: "https://origin.example.com", MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_CACHE: "true" }, async () => {
        const { statusCode, headers } = await isolated.handler(event);
        assert.deepEqual([statusCode, headers["x-marque-fail-safe"]], [500, "config-invalid"]);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Run `fn` with the entrypoint of a copy of the handler with bundled actions, on this checkout's own core and analytics. */
  async function withBundledActions(fn) {
    const dir = mkdtempSync(join(tmpdir(), "marque-aws-actions-"));
    try {
      copyFileSync(subjectPath ? resolve(subjectPath) : fileURLToPath(new URL("./handler.mjs", import.meta.url)), join(dir, "handler.mjs"));
      const modules = { "#marque/core": ["core.mjs", "core/index.mjs"], "#marque/core/policy": ["policy.mjs", "core/policy.mjs"], "#marque/analytics": ["analytics.mjs", "analytics/index.mjs"] };
      for (const [file, source] of Object.values(modules)) writeFileSync(join(dir, file), `export * from ${JSON.stringify(new URL(`../../${source}`, import.meta.url).href)};\n`);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", imports: Object.fromEntries(Object.entries(modules).map(([name, [file]]) => [name, `./${file}`])) }));
      writeFileSync(join(dir, "marque.actions.json"), JSON.stringify([{ path: "/pricing", title: "Check availability", endpoint: "/api/availability", fields: [{ name: "in_stock", label: "In stock", type: "checkbox" }] }]));
      const { handler } = await import(pathToFileURL(join(dir, "handler.mjs")).href);
      await withEnv({
        MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_SITE_ORIGIN: SITE_ORIGIN, MARQUE_ACTIONS_ENABLED: "true",
      }, (logs) => fn(handler, logs));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a warm handler follows MARQUE_FETCH_HTML_FOR_ACTIONS when it changes, and any value works without actions", () => withBundledActions(async (handler, logs) => {
    const accept = "text/markdown, text/html;q=0.9";
    const sent = async (value) => {
      if (value === undefined) delete process.env.MARQUE_FETCH_HTML_FOR_ACTIONS;
      else process.env.MARQUE_FETCH_HTML_FOR_ACTIONS = value;
      const fetch = createRecordingFetch("public-html");
      globalThis.fetch = fetch;
      assert.equal((await handler(createOacSignedEvent({ headers: { accept } }))).statusCode, 200);
      return fetch.calls[0].headers.accept;
    };
    for (const value of [undefined, "true", "false", "true", "", "TRUE", "1", " true"]) {
      assert.equal(await sent(value), value === "true" ? "text/html" : accept, JSON.stringify(value));
    }
    // Turning actions off is enough, and then no public origin is needed either.
    process.env.MARQUE_ACTIONS_ENABLED = "false";
    delete process.env.MARQUE_SITE_ORIGIN;
    assert.equal(await sent("true"), accept);
    assert.deepEqual(logs, []);
  }));

  test("a warm handler follows MARQUE_ACTION_IDS when it changes, and no value or missing analytics is an error", () => withBundledActions(async (handler, logs) => {
    // With enough to remove for the action to fit.
    globalThis.fetch = createRecordingFetch(() => createOriginResponse({ body: SAMPLE_HTML.replace("<main>", `<style>${".card{margin:0 auto}".repeat(100)}</style><main>`) }));
    const IDS = '{"/api/availability":"check_stock"}';
    const actionsWith = async (env) => {
      for (const [name, value] of Object.entries({ MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_ENABLED: undefined, MARQUE_ACTIONS_ENABLED: "true", ...env })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      const lines = [];
      const real = process.stdout.write;
      process.stdout.write = function write(chunk, ...rest) {
        if (typeof chunk !== "string" || !chunk.startsWith('{"schema":"marque.')) return Reflect.apply(real, process.stdout, [chunk, ...rest]);
        lines.push(chunk);
        return true;
      };
      let res;
      try { res = await handler(createOacSignedEvent()); } finally { process.stdout.write = real; }
      assert.equal(res.statusCode, 200);
      const events = lines.map((line) => JSON.parse(line));
      const counted = process.env.MARQUE_ANALYTICS_JSON === "true" && process.env.MARQUE_ANALYTICS_ENABLED !== "false" ? 1 : 0;
      assert.equal(events.filter(({ schema }) => schema === "marque.response.v1").length, counted);
      return events.filter(({ schema }) => schema === "marque.action.v1").map(({ action }) => action);
    };
    for (const [value, expected] of [
      [undefined, []], [IDS, ["check_stock"]], ["{}", []], ['{"/api/availability":"stock-2"}', ["stock-2"]], ["", []], ["{", []], ["null", []], ["[]", []],
      ['{"/api/availability":"Not Safe"}', []], ['{"__proto__":{"/api/availability":"evil"},"constructor":"evil","toString":"evil"}', []], [IDS, ["check_stock"]],
    ]) assert.deepEqual(await actionsWith({ MARQUE_ACTION_IDS: value }), expected, String(value));
    assert.deepEqual(await actionsWith({ MARQUE_ACTION_IDS: IDS, MARQUE_ANALYTICS_JSON: undefined }), []);
    assert.deepEqual(await actionsWith({ MARQUE_ACTION_IDS: IDS, MARQUE_ANALYTICS_ENABLED: "false" }), []);
    assert.deepEqual(await actionsWith({ MARQUE_ACTION_IDS: IDS, MARQUE_ACTIONS_ENABLED: "false" }), []);
    assert.deepEqual(await actionsWith({ MARQUE_ACTION_IDS: IDS }), ["check_stock"]);
    assert.deepEqual(logs, []);
  }));
});

// ---------------------------------------------------------------------------
// Kestrel sample site (integration/site/origin.mjs, read-only) with the real core
// ---------------------------------------------------------------------------

const KESTREL_STRIPPED = ["cdn-cache-control", "vercel-cdn-cache-control", "surrogate-control", "etag", "last-modified", "accept-ranges", "content-length"];

function kestrelOptions(fetch, options = {}) {
  return { originBaseUrl: KESTREL_ORIGIN_URL, paths: KESTREL_ENROLLED_PATHS, fetch, ...options };
}

const KESTREL_SOURCES = [
  ["offline mirror", () => createKestrelRecordingFetch(), false],
  ["integration/site/origin.mjs", () => createOriginHandlerFetch(kestrel.fetchOrigin), SKIP_KESTREL],
];

for (const [label, makeFetch, skip] of KESTREL_SOURCES) {
  describe(`Kestrel routes (${label})`, { skip }, () => {
    test("enrolled /pricing and /guides/migration are optimized by the real core", async () => {
      for (const rawPath of KESTREL_ENROLLED_PATHS) {
        const fetch = makeFetch();
        const { res, core } = await run(createOacSignedEvent({ rawPath }), kestrelOptions(fetch));
        assert.equal(res.statusCode, 200, rawPath);
        assert.equal(res.headers["cache-control"], "private, no-store", rawPath);
        assert.equal(res.headers.vary, "Accept-Encoding, User-Agent");
        for (const h of KESTREL_STRIPPED) assert.ok(!(h in res.headers), `stripped: ${h}`);
        for (const cut of ["<style", "<!--", 'rel="stylesheet"', "application/json", "<script src"]) {
          assert.ok(!res.body.includes(cut), `${rawPath} cut: ${cut}`);
        }
        assert.equal(core.calls.optimize.length, 1);
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: KESTREL_ORIGIN_URL + rawPath });
      }
    });

    test("excluded routes return 404 path-not-enrolled with zero origin fetch", async () => {
      assert.deepEqual([...KESTREL_EXCLUDED_PATHS].sort(), ["/account", "/app", "/old-pricing", "/pricing-estimator"]);
      for (const rawPath of KESTREL_EXCLUDED_PATHS) {
        const fetch = makeFetch();
        const { res, core } = await run(createOacSignedEvent({ rawPath }), kestrelOptions(fetch));
        assertFailSafe(res, 404, "path-not-enrolled");
        assert.equal(fetch.calls.length, 0, rawPath);
        assert.equal(core.calls.shouldOptimize.length, 0);
      }
    });

    test("mis-enrolled /account still fails safe: unoptimized, session cookie in cookies[]", async () => {
      for (const forceEligible of [false, true]) {
        const fetch = makeFetch();
        const { res, core } = await run(createOacSignedEvent({ rawPath: "/account" }),
          kestrelOptions(fetch, { paths: [...KESTREL_ENROLLED_PATHS, "/account"], core: spyCore({ forceEligible }) }));
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.cookies, [KESTREL_SESSION_COOKIE]);
        assert.ok(!("set-cookie" in res.headers));
        assert.equal(res.headers["cache-control"], "private, no-store");
        assert.equal(res.headers.vary, "Cookie");
        assert.ok(!(FAIL_SAFE_REASON_HEADER in res.headers));
        assert.equal(core.calls.optimize.length, 0);
      }
    });

    test("mis-enrolled /old-pricing returns 301 unfollowed with location intact", async () => {
      for (const forceEligible of [false, true]) {
        const fetch = makeFetch();
        const { res, core } = await run(createOacSignedEvent({ rawPath: "/old-pricing" }),
          kestrelOptions(fetch, { paths: [...KESTREL_ENROLLED_PATHS, "/old-pricing"], core: spyCore({ forceEligible }) }));
        assert.equal(res.statusCode, 301);
        assert.equal(res.headers.location, `${KESTREL_ORIGIN_URL}/pricing`);
        assertPrivateFallback(res, "/old-pricing");
        assert.equal(res.body, "");
        assert.equal(fetch.calls.length, 1);
        assert.equal(fetch.calls[0].redirect, "manual");
        assert.equal(core.calls.optimize.length, 0);
      }
    });

    test("/app and /pricing-estimator pass core's response gates: only the path list excludes them", async () => {
      for (const rawPath of ["/app", "/pricing-estimator"]) {
        const origin = await makeFetch()(KESTREL_ORIGIN_URL + rawPath, { method: "GET", headers: {}, redirect: "manual" });
        assert.equal(isOptimizableOriginResponse(origin), true, rawPath);
        assert.equal(KESTREL_ROUTES[rawPath].responseGatePasses, true);
      }
    });
  });
}

test("Kestrel offline mirror matches integration/site/origin.mjs (status, headers, gates)", { skip: SKIP_KESTREL }, async () => {
  assert.equal(kestrel.ORIGIN_URL, KESTREL_ORIGIN_URL);
  assert.deepEqual(kestrel.ENROLLED_PATHS, [...KESTREL_ENROLLED_PATHS]);
  for (const [path, route] of Object.entries(KESTREL_ROUTES)) {
    const real = await kestrel.fetchOrigin(new Request(KESTREL_ORIGIN_URL + path));
    assert.equal(real.status, route.status, path);
    // Exact on everything except shared-cache override headers, whose exact set may change;
    // for those, require that every one Kestrel sends is in core's CDN_CACHE_HEADERS (stripped).
    const withoutCdn = (h) => Object.fromEntries(Object.entries(h)
      .filter(([k]) => k !== "content-length" && !CDN_CACHE_HEADERS.includes(k)));
    const headers = Object.fromEntries(real.headers);
    assert.deepEqual(withoutCdn(headers), withoutCdn(kestrelOriginHeaders(path)), path);
    for (const k of Object.keys(headers)) {
      if (/cache-control$|-control$/.test(k) && k !== "cache-control") assert.ok(CDN_CACHE_HEADERS.includes(k), `${path}: ${k} not stripped by core`);
    }
    assert.equal(isOptimizableOriginResponse(real), route.responseGatePasses, path);
  }
});

// ---------------------------------------------------------------------------
// A service-signed request never relays viewer credentials or SigV4 upstream
// ---------------------------------------------------------------------------

describe("service-signed request relays nothing sensitive upstream", () => {
  const SECRET_VALUES = [
    SAMPLE_SIGV4_HEADERS.authorization, SAMPLE_SIGV4_HEADERS["x-amz-security-token"],
    "kestrel_session=secret", "viewer-cookie-secret", "Basic cHJveHk6c2VjcmV0", "poppy-secret",
  ];
  const event = (includeSigV4Header) => createOacSignedEvent({
    rawPath: "/pricing",
    includeSigV4Header,
    cookies: ["kestrel_session=secret"],
    headers: {
      cookie: "viewer-cookie-secret=1",
      "proxy-authorization": "Basic cHJveHk6c2VjcmV0",
      "poppy-session": "poppy-secret",
      [VIEWER_CREDENTIALS_SIGNAL_HEADER]: "1",
      "if-range": '"pricing-v3"',
      "x-amz-cf-id": "EXAMPLEcfIdBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB==",
    },
  });
  const FORBIDDEN = [...new Set([...SIGV4_TRANSPORT_HEADERS, "x-amz-cf-id", ...VIEWER_CREDENTIAL_HEADERS, "if-range"])];

  function assertNothingSensitive(headers, where) {
    for (const h of FORBIDDEN) assert.ok(!(h in headers), `${where} received ${h}`);
    assert.equal(hasAmzHeader(headers), false, `${where} received x-amz-*`);
    const all = JSON.stringify(headers);
    for (const v of SECRET_VALUES) assert.ok(!all.includes(v), `${where} received a secret value`);
  }

  test("the events really are service auth carrying viewer credentials", () => {
    for (const sig of [false, true]) {
      const got = classifyLambdaUrlAuth(event(sig));
      assert.equal(got.serviceAuth, true);
      assert.equal(got.mode, "viewer-credentials");
    }
  });

  test("recording fetch: zero viewer credentials and zero SigV4 headers outbound", async () => {
    for (const sig of [false, true]) {
      for (const forceEligible of [false, true]) {
        const fetch = createKestrelRecordingFetch();
        const { res, core } = await run(event(sig), kestrelOptions(fetch, { core: spyCore({ forceEligible }) }));
        assert.equal(res.statusCode, 200);
        assertUnoptimized(res, res.body);
        assertPrivateFallback(res);
        assert.equal(core.calls.optimize.length, 0);
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: `${KESTREL_ORIGIN_URL}/pricing` });
        assertNothingSensitive(fetch.calls[0].headers, "recorded fetch");
      }
    }
  });

  test("Kestrel fetchOrigin: the origin's Request carries zero viewer credentials and zero SigV4", { skip: SKIP_KESTREL }, async () => {
    for (const sig of [false, true]) {
      const fetch = createOriginHandlerFetch(kestrel.fetchOrigin);
      const { res } = await run(event(sig), kestrelOptions(fetch));
      assert.equal(res.statusCode, 200);
      assert.equal(fetch.received.length, 1);
      assert.equal(fetch.received[0].url, `${KESTREL_ORIGIN_URL}/pricing`);
      assertNothingSensitive(fetch.received[0].headers, "Kestrel origin");
    }
  });
});

// ---------------------------------------------------------------------------
// OAC-signed (AWS_IAM, and proxy SigV4) reader requests: optimized, zero relay
// ---------------------------------------------------------------------------

describe("OAC-signed reader requests optimize and relay no auth upstream", () => {
  const sources = [
    ["offline mirror", () => createKestrelRecordingFetch(), false],
    ["integration/site/origin.mjs", () => createOriginHandlerFetch(kestrel.fetchOrigin), SKIP_KESTREL],
  ];
  for (const [label, makeFetch, skip] of sources) {
    for (const includeSigV4Header of [false, true]) {
      const name = includeSigV4Header ? "proxy SigV4 authorization + iam" : "AWS_IAM (authorization stripped) + iam";
      test(`${name} via ${label}`, { skip }, async () => {
        const event = createOacSignedEvent({ rawPath: "/pricing", includeSigV4Header });
        const auth = classifyLambdaUrlAuth(event);
        assert.equal(auth.mode, "oac-service");
        assert.deepEqual(auth.credentialReasons, []);

        const fetch = makeFetch();
        const { res, core } = await run(event, kestrelOptions(fetch));
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["cache-control"], "private, no-store", "optimized, not treated as viewer auth");
        assert.equal(core.calls.optimize.length, 1);
        assertCoreNeverSawSigV4(core);

        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: `${KESTREL_ORIGIN_URL}/pricing` });
        const outbound = fetch.received ? fetch.received[0].headers : fetch.calls[0].headers;
        assert.ok(!("authorization" in outbound), "authorization relayed");
        assert.equal(hasAmzHeader(outbound), false, "x-amz-* relayed");
        const all = JSON.stringify(outbound);
        for (const v of Object.values(SAMPLE_SIGV4_HEADERS)) assert.ok(!all.includes(v), "SigV4 value relayed");
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Router variant, framework headers and malformed Cache-Control
// ---------------------------------------------------------------------------

describe("Layer 1 router variant gate", () => {
  test("constants match Layer 1", () => {
    assert.equal(VARIANT_HEADER, "x-marque-variant");
    assert.deepEqual({ READER: READER_VARIANT, OBSERVE: OBSERVE_VARIANT, ORIGIN: "origin" }, layer1.VARIANTS);
    assert.deepEqual(CONDITIONAL_REQUEST_HEADERS, layer1.CONDITIONAL_REQUEST_HEADERS);
  });

  test("OAC reader request missing x-marque-variant, or with any non-reader value, is never optimized", async () => {
    for (const variant of [null, "origin", "observe", "READER", "reader ", "", "reader,reader"]) {
      for (const includeSigV4Header of [false, true]) {
        const { res, fetch, core } = await run(createOacSignedEvent({ variant, includeSigV4Header }));
        assert.equal(res.statusCode, 200, String(variant));
        assertUnoptimized(res);
        assertPrivateFallback(res, String(variant));
        assert.equal(core.calls.optimize.length, 0, String(variant));
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
      }
    }
  });

  test("x-marque-variant: reader allows optimization and is never forwarded upstream", async () => {
    const { res, fetch } = await run(createOacSignedEvent());
    assertOptimized(res);
    assert.ok(!(VARIANT_HEADER in fetch.calls[0].headers));
  });

  test("requireServiceAuth:false: absent variant may optimize, but a present non-reader variant never does", async () => {
    const absent = await run(createDirectViewerEvent(), { requireServiceAuth: false });
    assertOptimized(absent.res);
    for (const variant of ["origin", "observe", "x"]) {
      const { res } = await run(createDirectViewerEvent({ headers: { [VARIANT_HEADER]: variant } }), { requireServiceAuth: false });
      assertUnoptimized(res);
      if (variant === "observe") assertPrivateFallback(res, variant);
      else assert.equal(res.headers["cache-control"], "public, max-age=60", variant);
    }
    const reader = await run(createDirectViewerEvent({ headers: { [VARIANT_HEADER]: "reader" } }), { requireServiceAuth: false });
    assertOptimized(reader.res);
  });
});

describe("framework request headers fail safe and are never forwarded", () => {
  const NAMES = ["rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch",
    "next-action", "x-nextjs-data", "x-middleware-subrequest"];

  test("all 7 framework headers come from core's UNSAFE_REQUEST_HEADERS (no handler-side copy)", () => {
    assert.deepEqual([...fx.FRAMEWORK_REQUEST_HEADERS], NAMES);
    assert.equal("FRAMEWORK_BYPASS_HEADERS" in repoHandler, false, "no redundant runtime list");
    for (const h of NAMES) {
      assert.ok(UNSAFE_REQUEST_HEADERS.includes(h), `core lacks ${h}`);
      assert.ok(NON_CREDENTIAL_BYPASS_HEADERS.includes(h), h);
    }
    assert.deepEqual([...NON_CREDENTIAL_BYPASS_HEADERS],
      [...new Set(UNSAFE_REQUEST_HEADERS)].filter((h) => !VIEWER_CREDENTIAL_HEADERS.includes(h)), "derived purely from core");
    assert.equal(new Set(NON_CREDENTIAL_BYPASS_HEADERS).size, NON_CREDENTIAL_BYPASS_HEADERS.length, "deduplicated");
  });

  for (const h of NAMES) {
    test(`${h}`, async () => {
      for (const [mode, event, options] of [
        ["oac", createOacSignedEvent({ headers: { [h]: "1" } }), {}],
        ["direct", createDirectViewerEvent({ headers: { [h]: "1" } }), { requireServiceAuth: false }],
      ]) {
        for (const forceEligible of [false, true]) {
          const { res, fetch, core } = await run(event, { ...options, core: spyCore({ forceEligible }) });
          assertUnoptimized(res);
          assert.equal(core.calls.optimize.length, 0, `${mode} ${h}`);
          assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
          assert.ok(!(h in fetch.calls[0].headers), `${h} forwarded`);
        }
      }
    });
  }
});

describe("malformed quoted Cache-Control", () => {
  const MALFORMED_REQUEST = ['ext="unclosed, no-transform', 'ext="unclosed', 'ext="a\\', 'max-age=0, ext="x\\"y'];

  test("helpers", () => {
    for (const v of MALFORMED_REQUEST) {
      assert.equal(hasMalformedQuotes(v), true, v);
      assert.equal(hasUnsafeRequestCacheControl(v), true, v);
    }
    for (const v of ['ext="ok", max-age=0', 'ext="a\\"b"', "max-age=0", "", null]) assert.equal(hasMalformedQuotes(v), false, String(v));
    assert.equal(hasUnsafeRequestCacheControl("no-transform"), true);
    assert.equal(hasUnsafeRequestCacheControl('ext="ok", max-age=0'), false);
  });

  test("request Cache-Control with unclosed quotes or a dangling escape passes through unoptimized", async () => {
    for (const value of MALFORMED_REQUEST) {
      for (const forceEligible of [false, true]) {
        const { res, core, fetch } = await run(createOacSignedEvent({ headers: { "cache-control": value } }),
          { core: spyCore({ forceEligible }) });
        assertUnoptimized(res);
        assert.equal(core.calls.optimize.length, 0, value);
        assert.ok(!("cache-control" in fetch.calls[0].headers));
      }
    }
  });

  test("well-formed quoted request Cache-Control still optimizes", async () => {
    const { res } = await run(createOacSignedEvent({ headers: { "cache-control": 'max-age=0, ext="a, b"' } }));
    assertOptimized(res);
  });

  test("origin Cache-Control or CDN override with unclosed quotes hiding private/no-store passes through", async () => {
    const cases = [
      { "cache-control": 'public, ext="unclosed, private' },
      { "cache-control": 'public, max-age=60, ext="x, no-store' },
      { "cdn-cache-control": 'ext="x, private' },
      { "vercel-cdn-cache-control": 'max-age=60, ext="x\\' },
    ];
    for (const headers of cases) {
      assert.equal(isOptimizableOriginResponse(createOriginResponse({ headers })), false, JSON.stringify(headers));
      for (const forceEligible of [false, true]) {
        const { res, core } = await run(createOacSignedEvent(), {
          origin: () => createOriginResponse({ headers }), core: spyCore({ forceEligible }),
        });
        assert.equal(res.body, SAMPLE_HTML, JSON.stringify(headers));
        assertPrivateFallback(res, JSON.stringify(headers));
        assert.equal(core.calls.optimize.length, 0);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Core parity: core now fails closed on malformed quoting; the handler still does too
// ---------------------------------------------------------------------------

describe("core parity: malformed quoted directives", () => {
  test("core.shouldOptimize refuses malformed request Cache-Control", async () => {
    for (const value of ['ext="unclosed, no-transform', 'ext="unclosed', 'ext="a\\']) {
      const req = new Request("https://kestrel.example/pricing", { headers: { "user-agent": "Claude-User", "cache-control": value } });
      assert.equal(defaultCore.shouldOptimize(req, ["/pricing"]), false, value);
    }
  });

  test("core.responseEligibility refuses malformed response Cache-Control and CDN overrides",
    { skip: corePolicy ? false : "core/policy.mjs not present" }, () => {
    const policy = corePolicy;
    for (const headers of [
      { "cache-control": 'public, ext="unclosed, private' },
      { "cdn-cache-control": 'ext="x, private' },
      { "vercel-cdn-cache-control": 'max-age=60, ext="x\\' },
    ]) {
      assert.equal(policy.responseEligibility(createOriginResponse({ headers }), DEFAULT_MAX_BYTES), null, JSON.stringify(headers));
    }
  });

  test("handler checks stay fail-closed independently of core (forced-eligible core)", async () => {
    const forced = spyCore({ forceEligible: true });
    const req = await run(createOacSignedEvent({ headers: { "cache-control": 'ext="unclosed, no-transform' } }), { core: forced });
    assertUnoptimized(req.res);
    assert.equal(forced.calls.optimize.length, 0);
    assert.equal(hasUnsafeRequestCacheControl('ext="unclosed, no-transform'), true);
  });
});

// ---------------------------------------------------------------------------
// Content-Encoding: decoded by fetch() vs raw undecoded bytes
// ---------------------------------------------------------------------------

describe("Content-Encoding handling", () => {
  const GZIP = new Uint8Array(gzipSync(Buffer.from(SAMPLE_HTML)));
  const ZSTD = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x24, 0x05, 0x29, 0x00, 0x00, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0xc3, 0x28]);
  const encoded = (coding, bytes) => () => {
    const r = createOriginResponse({ headers: { "content-encoding": coding } });
    const h = new Headers(r.headers);
    h.set("content-length", String(bytes.length));
    return new Response(bytes, { status: 200, headers: h });
  };

  test("decoded upstream (Content-Encoding: gzip, UTF-8 body as fetch() yields) is optimized, encoding stripped", async () => {
    for (const coding of ["gzip", "br", "zstd", "deflate"]) {
      const { res } = await run(createOacSignedEvent(), { origin: () => createOriginResponse({ headers: { "content-encoding": coding } }) });
      assertOptimized(res);
      assert.ok(!("content-encoding" in res.headers), coding);
      assert.equal(res.isBase64Encoded, false);
    }
  });

  test("decoded upstream passed through (non-reader) drops content-encoding and stays text", async () => {
    const { res } = await run(createOacSignedEvent({ userAgent: "Mozilla/5.0" }),
      { origin: () => createOriginResponse({ headers: { "content-encoding": "gzip" } }) });
    assert.equal(res.body, SAMPLE_HTML);
    assert.equal(res.isBase64Encoded, false);
    assert.ok(!("content-encoding" in res.headers));
  });

  test("raw gzip and zstd bytes are bypassed, round-trip exactly as base64, and keep content-encoding", async () => {
    for (const [coding, bytes] of [["gzip", GZIP], ["zstd", ZSTD], ["x-gzip", GZIP]]) {
      for (const userAgent of ["Claude-User", "Mozilla/5.0"]) {
        const { res, core } = await run(createOacSignedEvent({ userAgent }), { origin: encoded(coding, bytes) });
        assert.equal(res.statusCode, 200);
        assert.equal(res.isBase64Encoded, true, coding);
        assert.deepEqual(new Uint8Array(Buffer.from(res.body, "base64")), bytes, coding);
        assert.equal(res.headers["content-encoding"], coding);
        assertPrivateFallback(res, coding);
        assert.ok(!("content-length" in res.headers));
        if (userAgent === "Claude-User") assert.equal(core.calls.optimize.length, 1, "core sniffed and declined");
      }
    }
    // Sanity: the gzip bytes really are SAMPLE_HTML.
    const { gunzipSync } = await import("node:zlib");
    assert.equal(gunzipSync(GZIP).toString(), SAMPLE_HTML);
  });

  test("an unknown coding is never decoded by fetch(): kept, body passed through raw", async () => {
    const bytes = new TextEncoder().encode("compressed-ish");
    const { res } = await run(createOacSignedEvent({ userAgent: "Mozilla/5.0" }), { origin: encoded("compress", bytes) });
    assert.equal(res.headers["content-encoding"], "compress");
    assert.equal(res.isBase64Encoded, true);
    assert.deepEqual(new Uint8Array(Buffer.from(res.body, "base64")), bytes);
  });

  test("isRawEncodedBody", () => {
    assert.equal(isRawEncodedBody("gzip", GZIP), true);
    assert.equal(isRawEncodedBody("gzip", new TextEncoder().encode(SAMPLE_HTML)), false);
    assert.equal(isRawEncodedBody("zstd", ZSTD), true);
    assert.equal(isRawEncodedBody("br", new Uint8Array([0x1b, 0x2c])), false);
    assert.equal(isRawEncodedBody("deflate", new Uint8Array([0x78, 0x9c, 0x01])), true);
    assert.equal(isRawEncodedBody("identity", GZIP), false);
    assert.equal(isRawEncodedBody(null, GZIP), false);
    assert.equal(isRawEncodedBody("gzip, compress", new Uint8Array([1])), true);
  });
});

// ---------------------------------------------------------------------------
// Wave 3 remediation: directive parity, private fallbacks, envelope cap, IAM fields
// ---------------------------------------------------------------------------

describe("request Cache-Control parity with core and Layer 1", () => {
  test('quoted ext="a, no-transform" is NOT no-transform: optimized, as core and Layer 1 agree', async () => {
    const value = 'ext="a, no-transform"';
    assert.equal(hasUnsafeRequestCacheControl(value), false);
    const req = new Request("https://kestrel.example/pricing", { headers: { "user-agent": "Claude-User", "cache-control": value } });
    assert.equal(defaultCore.shouldOptimize(req, ["/pricing"]), true, "core agrees");
    const { res } = await run(createOacSignedEvent({ headers: { "cache-control": value } }));
    assertOptimized(res);
  });

  test("a parsed no-transform still disables optimization", async () => {
    for (const value of ["no-transform", "max-age=0, No-Transform", 'ext="x", no-transform']) {
      assert.equal(hasUnsafeRequestCacheControl(value), true, value);
      const { res } = await run(createOacSignedEvent({ headers: { "cache-control": value } }));
      assertUnoptimized(res);
    }
  });
});

describe("OAC fallbacks never poison the reader cache partition", () => {
  const cdnLoaded = { "cdn-cache-control": "max-age=3600", "vercel-cdn-cache-control": "max-age=3600",
    "surrogate-control": "max-age=3600", "edge-control": "cache-maxage=3600", expires: "Sun, 20 Dec 2026 13:00:00 GMT", age: "5", pragma: "cache" };
  const big = SAMPLE_HTML.replace("</main>", `<p>${"z".repeat(DEFAULT_MAX_BYTES + 10_000)}</p></main>`);
  const fallbacks = [
    ["throwing core.optimize", {}, { core: spyCore({ optimize: async () => { throw new Error("transient"); } }) }],
    ["private-html origin", {}, { origin: () => createOriginResponse({ preset: "private-html", headers: cdnLoaded }) }],
    ["404 origin", {}, { origin: () => createOriginResponse({ preset: "not-found", headers: cdnLoaded }) }],
    ["HTML > 1 MiB", {}, { origin: () => createOriginResponse({ body: big, headers: cdnLoaded }) }],
    ["malformed request Cache-Control", { headers: { "cache-control": 'ext="unclosed, no-transform' } }, { origin: () => createOriginResponse({ headers: cdnLoaded }) }],
    ["non-reader UA", { userAgent: "Mozilla/5.0" }, { origin: () => createOriginResponse({ headers: cdnLoaded }) }],
  ];

  for (const [name, eventOptions, options] of fallbacks) {
    test(`${name}: requireServiceAuth:true and reader variant in direct mode`, async () => {
      const oac = await run(createOacSignedEvent(eventOptions), options);
      assertPrivateFallback(oac.res, name);
      const direct = await run(createDirectViewerEvent({ ...eventOptions, headers: { ...eventOptions.headers, [VARIANT_HEADER]: READER_VARIANT } }),
        { ...options, requireServiceAuth: false, core: options.core ?? spyCore() });
      assertPrivateFallback(direct.res, `${name} (direct, reader variant)`);
    });
  }

  test("standalone direct mode without the reader variant keeps the origin's Cache-Control", async () => {
    const { res } = await run(createDirectViewerEvent({ userAgent: "Mozilla/5.0" }), {
      requireServiceAuth: false, origin: () => createOriginResponse({ headers: cdnLoaded }),
    });
    assert.equal(res.headers["cache-control"], "public, max-age=60");
    assert.equal(res.headers["cdn-cache-control"], "max-age=3600");
  });
});

describe("6 MB serialized envelope cap", () => {
  test("constants: 4.5 MB body limit, 6,000,000-byte envelope (under AWS 6,291,456)", () => {
    assert.equal(MAX_RESPONSE_BYTES_LIMIT, 4_500_000);
    assert.equal(LAMBDA_URL_MAX_ENVELOPE_BYTES, 6_000_000);
    assert.ok(LAMBDA_URL_MAX_ENVELOPE_BYTES < 6_291_456);
    assert.throws(() => setup({ maxResponseBytes: 4_500_001 }), TypeError);
    assert.doesNotThrow(() => setup({ maxResponseBytes: 4_500_000 }));
  });

  test("probe b: ~3.5 MB of quotes under the default 4 MiB cap escapes past 6 MB -> 502, not an oversized 200", async () => {
    const quotes = `<!doctype html><title>q</title><p>${'"'.repeat(3_500_000)}</p>`;
    assert.ok(Buffer.byteLength(quotes) <= DEFAULT_MAX_RESPONSE_BYTES);
    for (const [type, userAgent] of [["text/html; charset=utf-8", "Claude-User"], ["text/html; charset=utf-8", "Mozilla/5.0"], ["application/json", "Mozilla/5.0"]]) {
      const { res } = await run(createOacSignedEvent({ userAgent }), {
        origin: () => createOriginResponse({ body: quotes, headers: { "content-type": type } }),
      });
      assertFailSafe(res, 502, "response-too-large");
      assert.ok(Buffer.byteLength(JSON.stringify(res)) < LAMBDA_URL_MAX_ENVELOPE_BYTES);
    }
  });

  test("probe a: binary at maxResponseBytes 4,500,000 whose base64 envelope exceeds 6,000,000 -> 502", async () => {
    // Exactly at the body cap: base64 is 6,000,000 bytes, so the JSON envelope is over.
    const atCap = new Uint8Array(4_500_000).fill(0xff);
    assert.ok(Math.ceil(atCap.length / 3) * 4 >= LAMBDA_URL_MAX_ENVELOPE_BYTES);
    const binary = (bytes) => () => new Response(bytes, { headers: { "content-type": "application/octet-stream", "cache-control": "public" } });
    const a = await run(createOacSignedEvent(), { origin: binary(atCap), maxResponseBytes: 4_500_000 });
    assertFailSafe(a.res, 502, "response-too-large");
    // The reviewer's original probe: a 5,000,000-byte binary (needed maxResponseBytes 5,500,000,
    // which config now rejects); under the 4,500,000 cap the streaming cap stops it too.
    assert.throws(() => setup({ maxResponseBytes: 5_500_000 }), TypeError);
    const b = await run(createOacSignedEvent(), { origin: binary(new Uint8Array(5_000_000)), maxResponseBytes: 4_500_000 });
    assertFailSafe(b.res, 502, "response-too-large");
  });

  test("a large binary that fits the envelope is still served", async () => {
    const bytes = new Uint8Array(3_000_000).fill(0xfe);
    const origin = () => new Response(bytes, { headers: { "content-type": "application/octet-stream", "cache-control": "public" } });
    const { res } = await run(createOacSignedEvent(), { origin, maxResponseBytes: 4_500_000 });
    assert.equal(res.statusCode, 200);
    assert.equal(res.isBase64Encoded, true);
    assert.ok(Buffer.byteLength(JSON.stringify(res)) <= LAMBDA_URL_MAX_ENVELOPE_BYTES);
  });
});

test("IAM identity accepts callerIdentity", async () => {
  const event = createLambdaUrlV2Event({ authorizer: { iam: { callerIdentity: "AROAEXAMPLE:cloudfront" } } });
  const got = classifyLambdaUrlAuth(event);
  assert.equal(got.serviceAuth, true);
  assert.equal(got.mode, "oac-service");
  assert.equal(classifyLambdaUrlAuth(createLambdaUrlV2Event({ authorizer: { iam: { callerIdentity: "" } } })).serviceAuth, false);
  // End to end through the subject handler (not just the repo helper).
  const e2e = createLambdaUrlV2Event({
    authorizer: { iam: { callerIdentity: "AROAEXAMPLE:cloudfront" } }, headers: { [VARIANT_HEADER]: READER_VARIANT },
  });
  const { res } = await run(e2e);
  assertOptimized(res);
  const empty = await run(createLambdaUrlV2Event({ authorizer: { iam: { callerIdentity: "" } }, headers: { [VARIANT_HEADER]: READER_VARIANT } }));
  assertFailSafe(empty.res, 403, "service-auth-required");
});

// ---------------------------------------------------------------------------
// RFC 9111 quote placement: even-count malformed quoting must fail closed
// ---------------------------------------------------------------------------

describe("hasMalformedQuotes enforces token[=(token|quoted-string)] placement", () => {
  // Each hides a directive from a parity-only parser.
  const EVEN_COUNT = (d) => [
    `public, ext="unclosed, ${d}, other="unclosed`,
    `public, "${d}"`,
    `public, ext=a"b, ${d}, c"d`,
  ];
  const VALID = [
    'ext="a, no-transform", max-age=0',
    'ext="a\\"b, c", max-age=0',
    'max-age=60, ext="x" , public',
    'public, max-age=60',
    'ext=""',
    'ext= "a"', // core's grammar allows OWS around "="
    "",
  ];

  test("unit: rejects the three even-count shapes and other misplacements, accepts valid quoted commas", () => {
    for (const v of [...EVEN_COUNT("private"), ...EVEN_COUNT("no-transform")]) assert.equal(hasMalformedQuotes(v), true, v);
    for (const v of ['ext="x"y', 'ext="x" y, public', '"', 'a"=b', 'ext="unclosed', 'ext="a\\', "ext="]) {
      assert.equal(hasMalformedQuotes(v), true, v);
    }
    for (const v of VALID) assert.equal(hasMalformedQuotes(v), false, v);
  });

  test("request side: even-count malformed no-transform is never optimized", async () => {
    for (const value of EVEN_COUNT("no-transform")) {
      assert.equal(hasUnsafeRequestCacheControl(value), true, value);
      for (const forceEligible of [false, true]) {
        const { res, core, fetch } = await run(createOacSignedEvent({ headers: { "cache-control": value } }),
          { core: spyCore({ forceEligible }) });
        assertUnoptimized(res);
        assertPrivateFallback(res, value);
        assert.equal(core.calls.optimize.length, 0, value);
        assert.ok(!("cache-control" in fetch.calls[0].headers));
      }
    }
  });

  test("response side: even-count malformed private in Cache-Control or a CDN override is never optimized", async () => {
    const cases = [
      ...EVEN_COUNT("private").map((v) => ({ "cache-control": v })),
      ...EVEN_COUNT("no-store").map((v) => ({ "cdn-cache-control": v })),
      { "vercel-cdn-cache-control": 'max-age=60, "private"' },
    ];
    for (const headers of cases) {
      assert.equal(isOptimizableOriginResponse(createOriginResponse({ headers })), false, JSON.stringify(headers));
      for (const forceEligible of [false, true]) {
        const { res, core } = await run(createOacSignedEvent(), {
          origin: () => createOriginResponse({ headers }), core: spyCore({ forceEligible }),
        });
        assertUnoptimized(res);
        assertPrivateFallback(res, JSON.stringify(headers));
        assert.equal(core.calls.optimize.length, 0, JSON.stringify(headers));
      }
    }
  });

  test("valid RFC 9111 quoted commas still optimize on both sides", async () => {
    for (const value of ['ext="a, no-transform", max-age=0', 'ext="a\\"b, c", max-age=0']) {
      assert.equal(hasUnsafeRequestCacheControl(value), false, value);
      const req = await run(createOacSignedEvent({ headers: { "cache-control": value } }));
      assertOptimized(req.res);
    }
    for (const value of ['public, max-age=60, ext="a, private"', 'public, ext="a\\"b, no-store", max-age=60']) {
      const { res } = await run(createOacSignedEvent(), { origin: () => createOriginResponse({ headers: { "cache-control": value } }) });
      assertOptimized(res);
    }
  });
});

// ---------------------------------------------------------------------------
// Full parity with core/policy.mjs parseDirectives (strict RFC 9111 §5.2)
// ---------------------------------------------------------------------------

describe("core parity: parseDirectives is the single directive grammar", () => {
  const CORPUS = [
    'public, ext="unclosed, private, other="unclosed', 'public, "private"', 'public, ext=a"b, private, c"d',
    'ext="x"y', 'ext="unclosed', 'ext="a\\', "ext=", 'ext="x" y, public', '"', 'a"=b',
    'ext="unclosed, no-transform', 'max-age=0, ext="x\\"y',
    'ext= "a"', 'ext="a, no-transform", max-age=0', 'ext="a\\"b, c", max-age=0', 'max-age=60, ext="x" , public',
    'ext=""', "public, max-age=60", "no-transform", 'public, max-age=60, ext="a, private"', "",
  ];

  test("handler re-exports core's parseDirectives (no parallel parser)", () => {
    assert.equal(typeof parseDirectives, "function");
    if (corePolicy) assert.equal(parseDirectives, corePolicy.parseDirectives);
  });

  test("hasMalformedQuotes and hasUnsafeRequestCacheControl agree with parseDirectives on every corpus value", () => {
    for (const v of CORPUS) {
      const parsed = parseDirectives(v);
      assert.equal(hasMalformedQuotes(v), parsed.malformed, v);
      assert.equal(hasUnsafeRequestCacheControl(v), parsed.malformed || parsed.names.has("no-transform"), v);
    }
  });

  test("core itself now refuses the even-count shapes on both sides", { skip: corePolicy ? false : "core/policy.mjs not present" }, () => {
    for (const d of ["no-transform"]) {
      for (const v of [`public, ext="unclosed, ${d}, other="unclosed`, `public, "${d}"`, `public, ext=a"b, ${d}, c"d`]) {
        const req = new Request("https://kestrel.example/pricing", { headers: { "user-agent": "Claude-User", "cache-control": v } });
        assert.equal(defaultCore.shouldOptimize(req, ["/pricing"]), false, v);
      }
    }
    for (const headers of [
      { "cache-control": 'public, ext="unclosed, private, other="unclosed' },
      { "cache-control": 'public, "private"' },
      { "cache-control": 'public, ext=a"b, private, c"d' },
      { "cdn-cache-control": 'public, "no-store"' },
      { "vercel-cdn-cache-control": 'max-age=60, "private"' },
    ]) {
      assert.equal(corePolicy.responseEligibility(createOriginResponse({ headers }), DEFAULT_MAX_BYTES), null, JSON.stringify(headers));
    }
  });

  test('OWS around "=" (ext= "a") is valid in every layer and still optimizes', async () => {
    const { res } = await run(createOacSignedEvent({ headers: { "cache-control": 'max-age=0, ext= "a"' } }));
    assertOptimized(res);
  });
});

// ---------------------------------------------------------------------------
// Response eligibility reasons
// ---------------------------------------------------------------------------

describe("inspectOriginResponseEligibility reasons", { skip: corePolicy ? false : "core/policy.mjs not present" }, () => {
  const html = (headers = {}, body = SAMPLE_HTML) => () => new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", ...headers },
  });
  // [expected reason (null = eligible), response factory, maxBytes]
  const CASES = [
    [null, html()],
    [null, html({ "content-type": "text/html" })],
    [null, html({ "content-type": "text/html; charset=us-ascii" })],
    [null, html({ "cache-control": 'public, ext="a, private"' })],
    [null, html({ "cache-control": "s-maxage=1800, stale-while-revalidate" })],
    [null, html({ "content-length": String(DEFAULT_MAX_BYTES) })],
    ["invalid_response", () => null],
    ["status_not_200", () => createOriginResponse({ status: 404 })],
    ["not_html", html({ "content-type": "application/json" })],
    ["unsupported_charset", html({ "content-type": "text/html; charset=shift_jis" })],
    ["response_set_cookie", () => createOriginResponse({ setCookies: ["a=b"] })],
    ["response_signed", html({ "signature-input": "sig=()" })],
    ["cache_control_malformed", html({ "cache-control": 'public, ext="x, private' })],
    ["cache_control_forbidden", html({ "cache-control": "public, no-transform" })],
    ["cache_control_forbidden", html({ "cache-control": "s-maxage=60, private" })],
    ["cache_control_not_public", html({ "cache-control": "max-age=60" })],
    ["cache_control_not_public", html({ "cache-control": "s-maxage=0" })],
    ...CDN_CACHE_HEADERS.flatMap((name) => [
      ["cdn_cache_control_malformed", html({ [name]: 'max-age=60, ext="x, no-store' })],
      ["cdn_cache_control_forbidden", html({ [name]: "private" })],
    ]),
    ["content_length_invalid", html({ "content-length": "12abc" })],
    ["too_large", html({ "content-length": String(DEFAULT_MAX_BYTES + 1) })],
    ["too_large", html({ "content-length": "11" }), 10],
    ["body_unavailable", html({}, null)],
  ];

  test("verdict, reason and charset equal core's, and the boolean form agrees", () => {
    for (const [reason, make, maxBytes] of CASES) {
      const response = make();
      const got = inspectOriginResponseEligibility(response, maxBytes);
      assert.deepEqual(got, corePolicy.inspectResponseEligibility(response, maxBytes), String(reason));
      assert.equal(got.ok ? null : got.reason, reason);
      assert.equal(isOptimizableOriginResponse(response, maxBytes), got.ok, String(reason));
      assert.equal(got.ok, corePolicy.responseEligibility(response, maxBytes) !== null, String(reason));
    }
  });

  /** Load a copy of handler.mjs whose "#marque/core/policy" is built from `policySource(corePolicyUrl)`. */
  async function withPolicy(policySource, fn) {
    const dir = mkdtempSync(join(tmpdir(), "marque-aws-policy-"));
    try {
      const coreUrl = (name) => JSON.stringify(new URL(`../../core/${name}`, import.meta.url).href);
      mkdirSync(join(dir, "core"));
      copyFileSync(subjectPath ? resolve(subjectPath) : fileURLToPath(new URL("./handler.mjs", import.meta.url)), join(dir, "handler.mjs"));
      writeFileSync(join(dir, "package.json"), JSON.stringify({
        type: "module",
        imports: {
          "#marque/core": "./core/index.mjs", "#marque/core/policy": "./core/policy.mjs", "#marque/analytics": "./analytics.mjs",
        },
      }));
      writeFileSync(join(dir, "analytics.mjs"), `export * from ${JSON.stringify(new URL("../../analytics/index.mjs", import.meta.url).href)};\n`);
      writeFileSync(join(dir, "core", "index.mjs"), `export * from ${coreUrl("index.mjs")};\n`);
      writeFileSync(join(dir, "core", "policy.mjs"),
        `export { CDN_CACHE_HEADERS, UNSAFE_REQUEST_HEADERS, directives, parseDirectives } from ${coreUrl("policy.mjs")};\n${policySource(coreUrl("policy.mjs"))}\n`);
      return await fn(await import(pathToFileURL(join(dir, "handler.mjs")).href));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("a core with only responseEligibility still loads, with the same verdicts and one generic reason", async () => {
    await withPolicy((url) => `export { responseEligibility } from ${url};`, (mod) => {
      for (const [reason, make, maxBytes] of CASES) {
        const response = make();
        const expected = corePolicy.inspectResponseEligibility(response, maxBytes);
        assert.deepEqual(mod.inspectOriginResponseEligibility(response, maxBytes),
          expected.ok ? expected : { ok: false, reason: "response_ineligible" }, String(reason));
        assert.equal(mod.isOptimizableOriginResponse(response, maxBytes), expected.ok, String(reason));
      }
    });
  });

  test("malformed quoting is refused even when core's own checks let everything through", async () => {
    const LAX = [
      () => 'export const inspectResponseEligibility = () => ({ ok: true, charset: "utf-8" });',
      () => 'export const responseEligibility = () => ({ charset: "utf-8" });',
    ];
    for (const source of LAX) {
      await withPolicy(source, (mod) => {
        assert.deepEqual(mod.inspectOriginResponseEligibility(html()()), { ok: true, charset: "utf-8" });
        for (const name of ["cache-control", ...CDN_CACHE_HEADERS]) {
          for (const value of ['public, ext="x, private', 'public, "private"', 'public, ext=a"b, no-store, c"d', 'ext="x\\']) {
            const response = html({ [name]: value })();
            assert.deepEqual(mod.inspectOriginResponseEligibility(response), {
              ok: false, reason: name === "cache-control" ? "cache_control_malformed" : "cdn_cache_control_malformed",
            }, `${name}: ${value}`);
            assert.equal(mod.isOptimizableOriginResponse(response), false, `${name}: ${value}`);
          }
        }
      });
    }
  });
});

// ---------------------------------------------------------------------------
// The final envelope overrides what core decided
// ---------------------------------------------------------------------------

describe("failures after core.optimize() has already rewritten", () => {
  /** Real core, then `replaceBody` swaps the body of its real rewrite. `decisions` records onDecision. */
  function rewritingCore(replaceBody) {
    const decisions = [];
    const core = spyCore({
      async optimize(request, response, paths, options) {
        const result = await defaultCore.optimize(request, response, paths, { ...options, onDecision: (d) => decisions.push(d) });
        return replaceBody ? new Response(replaceBody(await result.text()), { status: result.status, headers: result.headers }) : result;
      },
    });
    return { core, decisions };
  }

  test("a rewrite whose JSON-escaped envelope exceeds the cap is 502, although its raw body fits maxResponseBytes", async () => {
    // Only a custom core gets here: see the bound on the real core below.
    let rewritten;
    const { core, decisions } = rewritingCore((html) => (rewritten = html.replace("</main>", `${'"'.repeat(3_500_000)}</main>`)));
    const { res } = await run(createOacSignedEvent(), { core });
    assertFailSafe(res, 502, "response-too-large");
    assert.ok(Buffer.byteLength(rewritten) <= DEFAULT_MAX_RESPONSE_BYTES, "the raw body alone is within the cap");
    assert.ok(Buffer.byteLength(JSON.stringify(rewritten)) > LAMBDA_URL_MAX_ENVELOPE_BYTES, "escaping pushes it over");
    assert.deepEqual(decisions.map((d) => d.outcome), ["optimized"], "core's decision alone would misreport this request");
  });

  test("a rewrite body that stalls mid-read is aborted by timeoutMs: 504, body cancelled", async () => {
    let cancelled = false;
    const { core, decisions } = rewritingCore((html) => new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(html.slice(0, 40))); },
      pull() { return new Promise(() => {}); },
      cancel() { cancelled = true; },
    }));
    const { res } = await run(createOacSignedEvent(), { core, timeoutMs: 50 });
    assertFailSafe(res, 504, "upstream-timeout");
    assert.equal(cancelled, true);
    assert.deepEqual(decisions.map((d) => d.outcome), ["optimized"]);
  });

  test("core can report optimized after the handler has already returned 504", async () => {
    let finishOrigin;
    const origin = () => new Response(new ReadableStream({
      start(c) {
        const bytes = new TextEncoder().encode(SAMPLE_HTML);
        c.enqueue(bytes.slice(0, 40));
        finishOrigin = () => { c.enqueue(bytes.slice(40)); c.close(); };
      },
    }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public" } });
    let settled;
    const { core, decisions } = rewritingCore();
    const inner = core.optimize;
    core.optimize = (...args) => (settled = inner(...args));
    const { res } = await run(createOacSignedEvent(), { origin, core, timeoutMs: 50 });
    assertFailSafe(res, 504, "upstream-timeout");
    assert.equal(decisions.length, 0, "nothing decided when the response left");
    finishOrigin();
    await settled;
    assert.deepEqual(decisions.map((d) => d.outcome), ["optimized"], "late: must never be attributed to a served response");
  });

  test("the real core cannot overflow the envelope: its largest, most-escaped rewrite stays under the cap", async () => {
    const head = '<!doctype html><title>q</title><script src="/a.js"></script><main><h1>Pricing</h1><p>' + "word ".repeat(100);
    const tail = "</p></main>";
    const body = head + '"'.repeat(DEFAULT_MAX_BYTES - head.length - tail.length) + tail;
    assert.equal(Buffer.byteLength(body), DEFAULT_MAX_BYTES);
    const { core, decisions } = rewritingCore();
    const { res } = await run(createOacSignedEvent(), { origin: () => createOriginResponse({ body }), core });
    assert.equal(res.statusCode, 200);
    assert.equal(decisions[0].outcome, "optimized");
    assert.ok(Buffer.byteLength(JSON.stringify(res)) < LAMBDA_URL_MAX_ENVELOPE_BYTES / 2);
  });
});

// ---------------------------------------------------------------------------
// Opt-in response analytics (marque.response.v1)
// ---------------------------------------------------------------------------

/** Run `fn` with process.stdout.write captured. The test runner's own output is passed through. */
async function captureStdout(fn) {
  const real = process.stdout.write;
  const realLog = console.log;
  // Lambda's runtime prefixes console output; plain Node would hide a console.log regression.
  console.log = (...a) => process.stdout.write(`2026-01-01T00:00:00.000Z\trequest-id\tINFO\t${a.join(" ")}\n`);
  const writes = [];
  process.stdout.write = function write(chunk, ...rest) {
    if (typeof chunk === "string" && chunk.includes("marque.response.v1")) { writes.push(chunk); return true; }
    return real.call(this, chunk, ...rest);
  };
  try { await fn(); } finally { process.stdout.write = real; console.log = realLog; }
  return writes;
}

describe("response analytics: outcomes", () => {
  const BIG_QUOTES = `<!doctype html><title>q</title><p>${'"'.repeat(3_500_000)}</p>`;
  const PLAIN_HTML = `<!doctype html><html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><p>${"Starter is $19 per seat. ".repeat(20)}</p></main></body></html>`;
  const oac = (options) => () => createOacSignedEvent(options);
  const body = (html, headers) => () => createOriginResponse({ body: html, headers });
  const hang = () => new Promise(() => {});
  const streamOf = (pull, headers = {}) => () => new Response(new ReadableStream({ pull }), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public", ...headers },
  });
  /** Real core whose real rewrite then gets `replaceBody` applied. */
  const rewritten = (replaceBody) => () => spyCore({
    async optimize(...args) {
      const result = await defaultCore.optimize(...args);
      return new Response(replaceBody(await result.text()), { status: result.status, headers: result.headers });
    },
  });
  const utf8 = (text) => Buffer.byteLength(text, "utf8");
  const SERVED = Symbol("bytes of the served body");
  const none = [null, null];

  // [name, setup() options, event factory, status, result, reason, [before, after]]
  const CASES = [
    ["rewrite", {}, oac(), 200, "compact", "optimized", [utf8(SAMPLE_HTML), SERVED]],
    ["rewrite by a core without onDecision", { core: () => spyCore({ optimize: (q, r, p, { maxBytes }) => defaultCore.optimize(q, r, p, { maxBytes }) }) },
      oac(), 200, "compact", "optimized", none],
    ["nothing to remove", { origin: body(PLAIN_HTML) }, oac(), 200, "original", "no_change", [utf8(PLAIN_HTML), SERVED]],

    // Refused by the origin response.
    ["private", { origin: body(SAMPLE_HTML, { "cache-control": "private" }) }, oac(), 200, "original", "cache_control_forbidden", none],
    ["not public", { origin: body(SAMPLE_HTML, { "cache-control": "max-age=60" }) }, oac(), 200, "original", "cache_control_not_public", none],
    ["malformed", { origin: body(SAMPLE_HTML, { "cache-control": 'public, ext="x, private' }) }, oac(), 200, "original", "cache_control_malformed", none],
    ["CDN override", { origin: body(SAMPLE_HTML, { "cdn-cache-control": "no-store" }) }, oac(), 200, "original", "cdn_cache_control_forbidden", none],
    ["set-cookie", { origin: () => createOriginResponse({ setCookies: ["a=b"] }) }, oac(), 200, "original", "response_set_cookie", none],
    ["not HTML", { origin: body("{}", { "content-type": "application/json" }) }, oac(), 200, "original", "not_html", none],
    ["redirect", { origin: () => createOriginResponse({ status: 301, headers: { location: "/x" } }) }, oac(), 301, "original", "status_not_200", none],
    ["HTML over core's 1 MiB, still served", { origin: body(SAMPLE_HTML + "x".repeat(DEFAULT_MAX_BYTES)) }, oac(), 200, "original", "too_large", none],

    // Core declined, or failed, after reading the body.
    ["empty body", { origin: body("", { "content-length": null }) }, oac(), 200, "original", "empty_body", [0, 0]],
    ["not UTF-8", { origin: () => createOriginResponse({ body: Buffer.from("<!doctype html><p>caf\xe9</p>", "latin1") }) },
      oac(), 200, "original", "invalid_utf8", none],
    ["core throws", { core: () => spyCore({ optimize: async () => { throw new Error("CANARY-core"); } }) }, oac(), 200, "original", "runtime_error", none],
    ["core reports optimized, but its rewrite is not usable", {
      core: () => spyCore({ async optimize(q, r, p, o) { await defaultCore.optimize(q, r.clone(), p, o); return r; } }),
    }, oac(), 200, "original", "not_optimized", none],

    // The request never qualified.
    ["query string", {}, oac({ rawQueryString: "utm_source=x" }), 200, "original", "query_string", none],
    ["cookie", {}, oac({ headers: { cookie: "session=x" } }), 200, "original", "unsafe_request_header", none],
    ["no-transform", {}, oac({ headers: { "cache-control": "no-transform" } }), 200, "original", "request_no_transform", none],
    ["malformed request Cache-Control", {}, oac({ headers: { "cache-control": 'ext="x' } }), 200, "original", "request_cache_control_malformed", none],
    ["router did not vet it", {}, oac({ headers: { [VARIANT_HEADER]: "origin" } }), 200, "original", "request_bypass", none],
    ["viewer-credentials signal", {}, oac({ headers: { [VIEWER_CREDENTIALS_SIGNAL_HEADER]: "1" } }), 200, "original", "request_bypass", none],

    // Errors, whether or not the request qualified.
    ["origin 404", { origin: () => createOriginResponse({ status: 404 }) }, oac(), 404, "error", "upstream_4xx", none],
    ["origin 503", { origin: () => createOriginResponse({ status: 503 }) }, oac(), 503, "error", "upstream_5xx", none],
    ["origin 500 on a bypassed request", { origin: () => createOriginResponse({ status: 500 }) }, oac({ rawQueryString: "a=1" }), 500, "error", "upstream_5xx", none],
    ["origin 502 that imitates a fail-safe", { origin: () => createOriginResponse({ status: 502, headers: { [FAIL_SAFE_REASON_HEADER]: "response-too-large" } }) },
      oac(), 502, "error", "upstream_5xx", none],
    ["origin 200 that imitates a fail-safe", { origin: () => createOriginResponse({ headers: { [FAIL_SAFE_REASON_HEADER]: "upstream-timeout" } }) },
      oac(), 200, "compact", "optimized", [utf8(SAMPLE_HTML), SERVED]],
    ["network error", { origin: () => new TypeError("connect 10.0.0.7 CANARY-error") }, oac(), 502, "error", "upstream_error", none],
    ["broken body", { origin: streamOf((c) => c.error(new Error("CANARY-reset")), { "cache-control": "private" }) }, oac(), 502, "error", "upstream_error", none],
    ["hanging fetch", { origin: hang, timeoutMs: 40 }, oac(), 504, "error", "upstream_timeout", none],
    ["hanging body", { origin: streamOf(hang), timeoutMs: 40 }, oac(), 504, "error", "upstream_timeout", none],
    ["rewrite stalls mid-read", { core: rewritten(() => new ReadableStream({ pull: hang })), timeoutMs: 40 }, oac(), 504, "error", "upstream_timeout", none],
    ["declared length over the cap", { origin: body(SAMPLE_HTML + "x".repeat(2000)), maxResponseBytes: 1000 }, oac(), 502, "error", "too_large", none],
    ["streamed over the cap", { origin: streamOf((c) => c.enqueue(new Uint8Array(4096).fill(65))), maxResponseBytes: 10_000 }, oac(), 502, "error", "too_large", none],
    ["original over the 6 MB envelope", { origin: body(BIG_QUOTES) }, oac(), 502, "error", "too_large", none],
    ["rewrite over the 6 MB envelope", { core: rewritten((html) => html + '"'.repeat(3_500_000)) }, oac(), 502, "error", "too_large", none],
  ];

  for (const [name, { core, ...options }, makeEvent, status, result, reason, [before, after]] of CASES) {
    test(`${name}: ${result}/${reason}`, async () => {
      const events = [];
      const withCore = () => ({ ...options, ...(core ? { core: core() } : {}) });
      const { res } = await run(makeEvent(), { ...withCore(), analytics: (e) => events.push(e) });
      assert.equal(res.statusCode, status);
      assert.equal(events.length, 1, "exactly one event");
      const { ts, ...event } = events[0];
      assert.match(ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.deepEqual(event, {
        schema: "marque.response.v1", environment: "production", adapter: "aws", page: "/pricing",
        reader: createOacSignedEvent().headers["user-agent"].match(/(ChatGPT|Claude|Perplexity)-User/)[0],
        result, reason, htmlBytesBefore: before, htmlBytesAfter: after === SERVED ? utf8(res.body) : after,
      });
      assert.deepEqual(validateEvent(events[0]), { ok: true });
      // Analytics never changes what is served.
      assert.deepEqual((await run(makeEvent(), withCore())).res, res);
    });
  }

  test("a core decision that arrives after the 504 emits nothing more", async () => {
    let finishOrigin;
    const origin = () => new Response(new ReadableStream({
      start(c) { finishOrigin = () => { c.enqueue(new TextEncoder().encode(SAMPLE_HTML)); c.close(); }; },
    }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public" } });
    let settled;
    const core = spyCore();
    const inner = core.optimize;
    core.optimize = (...args) => (settled = inner(...args));
    const events = [];
    const { res } = await run(createOacSignedEvent(), { origin, core, timeoutMs: 40, analytics: (e) => events.push(e) });
    assertFailSafe(res, 504, "upstream-timeout");
    finishOrigin();
    await settled;
    assert.deepEqual(events.map((e) => `${e.result}/${e.reason}`), ["error/upstream_timeout"]);
  });
});

describe("response analytics: what is never counted", () => {
  test("early rejects, HEAD, non-readers and internal subrequests emit nothing", async () => {
    const reject = (statusCode, event, options) => ({ statusCode, event, options });
    const cases = [
      reject(400, { version: "1.0" }),
      reject(508, createOacSignedEvent({ headers: { [LOOP_HEADER]: "1" } })),
      reject(500, createOacSignedEvent({ domainName: "origin.aster.example" })),
      reject(405, createOacSignedEvent({ method: "POST" })),
      reject(404, createOacSignedEvent({ rawPath: "/account" })),
      reject(403, createDirectViewerEvent()),
      reject(200, createOacSignedEvent({ method: "HEAD" })),
      ...NON_READER_USER_AGENTS.map((userAgent) => reject(200, createOacSignedEvent({ userAgent }))),
      reject(200, createOacSignedEvent({ headers: { "x-middleware-subrequest": "1" } })),
      reject(200, createOacSignedEvent({ headers: { "x-marque-bypass": "1" } })),
    ];
    for (const { statusCode, event } of cases) {
      const events = [];
      const { res } = await run(event, { analytics: (e) => events.push(e) });
      assert.equal(res.statusCode, statusCode, JSON.stringify(event.headers));
      assert.equal(events.length, 0, `${statusCode} ${JSON.stringify(event.headers)}`);
    }
  });

  test("off by default: no output, and core is not given an onDecision", async () => {
    const lines = [];
    const writes = await captureStdout(async () => {
      for (const analytics of [undefined, null, false, true, "true", {}, { jsonLog: false }, { pageAliases: { "/pricing": "p" } }]) {
        const { res, core } = await run(createOacSignedEvent(), { analytics, writeLine: (l) => lines.push(l) });
        assertOptimized(res);
        assert.deepEqual(core.calls.optimize[0].options, { maxBytes: DEFAULT_MAX_BYTES });
        await run(createOacSignedEvent(), { analytics }); // default stdout writer
      }
    });
    assert.deepEqual(lines, []);
    assert.deepEqual(writes, []);
  });
});

describe("response analytics: configuration", () => {
  const ENV = { MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing,/guides/migration" };
  const JSON_ON = { ...ENV, MARQUE_ANALYTICS_JSON: "true" };

  /** Lines written for one reader GET by a handler configured from `env` plus `deps`. */
  async function linesFor(env, deps = {}) {
    const lines = [];
    const { res } = await run(createOacSignedEvent(), { ...configFromEnv(env), writeLine: (l) => { lines.push(l); }, ...deps });
    assertOptimized(res);
    return lines;
  }
  const only = (lines) => { assert.equal(lines.length, 1); return parseEventLine(lines[0]); };

  test("MARQUE_ANALYTICS_JSON must be exactly true, and MARQUE_ANALYTICS_ENABLED=false turns it off", async () => {
    const event = only(await linesFor(JSON_ON));
    assert.deepEqual(Object.keys(event), [...EVENT_KEYS]);
    assert.equal(event.adapter, "aws");
    assert.equal(event.environment, "production");
    for (const value of [undefined, "", "false", "TRUE", "1", " true"]) {
      assert.deepEqual(await linesFor({ ...ENV, MARQUE_ANALYTICS_JSON: value }), [], String(value));
    }
    assert.deepEqual(await linesFor({ ...JSON_ON, MARQUE_ANALYTICS_ENABLED: "false" }), []);
    for (const value of ["true", "", "FALSE"]) only(await linesFor({ ...JSON_ON, MARQUE_ANALYTICS_ENABLED: value }));
  });

  test("MARQUE_ANALYTICS_ENV labels events; a typo is test, never production", async () => {
    for (const [value, expected] of [["", "production"], ["production", "production"], ["test", "test"], ["prodcution", "test"]]) {
      assert.equal(only(await linesFor({ ...JSON_ON, MARQUE_ANALYTICS_ENV: value })).environment, expected, value);
    }
  });

  test("MARQUE_ANALYTICS_PAGE_ALIASES: valid entries apply, everything else is ignored", async () => {
    for (const [value, expected] of [
      ['{"/pricing":"plans"}', "plans"],
      ['{"/pricing":"https://x.example/?a=b","/guides/migration":"guide"}', "/pricing"],
      ['{"/pricing":7}', "/pricing"], ['{"/other":"other"}', "/pricing"],
      ["{not json", "/pricing"], ['["plans"]', "/pricing"], ["null", "/pricing"], ['"plans"', "/pricing"], ["", "/pricing"],
    ]) {
      assert.equal(only(await linesFor({ ...JSON_ON, MARQUE_ANALYTICS_PAGE_ALIASES: value })).page, expected, value);
    }
  });

  test("the option takes a function or collector options; jsonLog: true uses writeLine, never console.log", async () => {
    const savedLog = console.log;
    const logged = [];
    console.log = (...a) => logged.push(a);
    try {
      const seen = [];
      const lines = await linesFor(ENV, {
        analytics: { onEvent: (e) => seen.push(e), jsonLog: true, environment: "test", pageAliases: { "/pricing": "plans" } },
      });
      assert.deepEqual(only(lines), seen[0]);
      assert.equal(seen[0].page, "plans");
      assert.equal(seen[0].environment, "test");
      const own = [];
      assert.deepEqual(await linesFor(ENV, { analytics: { jsonLog: (l) => own.push(l) } }), []);
      only(own);
    } finally { console.log = savedLog; }
    assert.deepEqual(logged, []);
  });

  test("the option and the environment combine: env labels win, one line per writer, paths and adapter are fixed", async () => {
    const seen = [];
    const lines = await linesFor(
      { ...JSON_ON, MARQUE_ANALYTICS_ENV: "test", MARQUE_ANALYTICS_PAGE_ALIASES: '{"/pricing":"env"}' },
      { analytics: { sinks: [(e) => seen.push(e)], jsonLog: true, environment: "production", pageAliases: { "/pricing": "code" }, paths: ["/x"], adapter: "vercel" } },
    );
    const event = only(lines);
    assert.deepEqual([event.environment, event.page, event.adapter], ["test", "env", "aws"]);
    assert.deepEqual(seen, [event]);
    // ENABLED=false silences the env lines only.
    seen.length = 0;
    assert.deepEqual(await linesFor({ ...JSON_ON, MARQUE_ANALYTICS_ENABLED: "false" }, { analytics: (e) => seen.push(e) }), []);
    assert.equal(seen.length, 1);
  });

  test("handler(event): one bare newline-terminated stdout write per event, and each variable is re-read when it changes", async () => {
    const keys = [...Object.keys(ENV), "MARQUE_ANALYTICS_JSON", "MARQUE_ANALYTICS_ENABLED", "MARQUE_ANALYTICS_ENV", "MARQUE_ANALYTICS_PAGE_ALIASES"];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    const writes = [];
    const step = async (env) => {
      Object.assign(process.env, env);
      globalThis.fetch = createRecordingFetch("public-html");
      const got = await captureStdout(async () => assertOptimized(await envHandler(createOacSignedEvent())));
      writes.push(...got);
      return got.map((w) => { assert.equal(w.indexOf("\n"), w.length - 1); return parseEventLine(w.slice(0, -1)); });
    };
    try {
      for (const k of keys) delete process.env[k];
      assert.deepEqual(await step(ENV), []);
      assert.equal((await step({ MARQUE_ANALYTICS_JSON: "true" }))[0].page, "/pricing");
      assert.equal((await step({ MARQUE_ANALYTICS_ENV: "test" }))[0].environment, "test");
      assert.equal((await step({ MARQUE_ANALYTICS_PAGE_ALIASES: '{"/pricing":"plans"}' }))[0].page, "plans");
      assert.deepEqual(await step({ MARQUE_ANALYTICS_ENABLED: "false" }), []);
      assert.equal(writes.length, 3);
    } finally {
      globalThis.fetch = savedFetch;
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  });
});

describe("response analytics: privacy and isolation", () => {
  test("no request, response, platform or error text reaches an event", async () => {
    const canary = (n) => `CANARY-${n}`;
    const make = (extra = {}) => {
      const event = createOacSignedEvent({
        userAgent: `Mozilla/5.0 Claude-User/1.0 ${canary("ua")}`, rawQueryString: `q=${canary("query")}`,
        headers: { cookie: `s=${canary("cookie")}`, referer: `https://${canary("ref")}.example/`, "x-forwarded-for": canary("ip"), "accept-language": canary("lang") },
        ...extra,
      });
      event.requestContext.requestId = canary("request-id");
      event.requestContext.http.sourceIp = canary("source-ip");
      return event;
    };
    const lines = [];
    const origins = [
      () => createOriginResponse({ body: SAMPLE_HTML + canary("body"), headers: { "x-secret": canary("header"), etag: `"${canary("etag")}"` } }),
      () => createOriginResponse({ status: 500, body: canary("error-body") }),
      () => new TypeError(canary("message")),
    ];
    for (const origin of origins) {
      for (const event of [make(), make({ rawQueryString: "", headers: {} })]) {
        await run(event, { origin, analytics: { jsonLog: true }, writeLine: (l) => lines.push(l) });
      }
    }
    assert.equal(lines.length, origins.length * 2);
    for (const line of lines) {
      assert.ok(parseEventLine(line), line);
      assert.doesNotMatch(line, /CANARY|aster|https?:|AROA|\d{12}|Mozilla/, line);
    }
  });

  test("a throwing, rejecting, hanging or hostile sink changes nothing, and other sinks still run", { timeout: 5000 }, async () => {
    const expected = (await run(createOacSignedEvent())).res;
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const bad of [
        () => { throw new Error("sink"); },
        async () => { throw new Error("sink"); },
        () => new Promise(() => {}),
        () => ({ get then() { throw new Error("then"); } }),
        (e) => { e.page = "tampered"; e.result = "error"; },
      ]) {
        const seen = [];
        const viaSink = await run(createOacSignedEvent(), { analytics: { sinks: [bad, (e) => seen.push(e)] } });
        assert.deepEqual(viaSink.res, expected);
        assert.deepEqual([seen.length, seen[0].page, seen[0].result], [1, "/pricing", "compact"]);
        const viaWriter = await run(createOacSignedEvent(), { analytics: { jsonLog: true }, writeLine: bad });
        assert.deepEqual(viaWriter.res, expected);
      }
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

// ---------------------------------------------------------------------------
// Opt-in Markdown and metrics
// ---------------------------------------------------------------------------

describe("opt-in markdown and metrics", () => {
  const MARKDOWN = "# Pricing\n\nTeam: $49 \u2013 \u20ac45 \ud83d\ude80\n";
  const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
  const UNMEASURED = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
  const prefers = (accept, options = {}) => createOacSignedEvent({ ...options, headers: { accept, ...options.headers } });
  const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

  /**
   * A core that keeps to the contract of optimize(..., { markdown: true }), whatever this
   * checkout's core supports. `declines`: it has no safe Markdown for the page. `claim`
   * is a format it names whatever it serves, and `untyped` leaves out the Content-Type.
   * `hookless`: an older core that never calls onProcessingStart.
   */
  const markdownCore = ({ declines = false, before = () => {}, body = MARKDOWN, omitFormat = false, claim = null, untyped = false, hookless = false, headers: extra = {} } = {}) => spyCore({
    async optimize(request, response, paths, { markdown, onDecision, onProcessingStart, ...options }) {
      if (!hookless) onProcessingStart?.();
      await before();
      if (markdown !== true) return defaultCore.optimize(request, response, paths, { ...options, onDecision });
      const wanted = request.headers.get("accept") === "text/markdown" && !declines;
      let decision = null;
      const compact = await defaultCore.optimize(request, response, paths, { ...options, onDecision: (d) => { decision = d; } });
      const rewritten = compact !== response;
      const format = omitFormat ? {} : { format: rewritten ? claim ?? (wanted ? "markdown" : "html") : null };
      onDecision?.({ ...decision, ...(rewritten && wanted ? { bytesAfter: Buffer.byteLength(body) } : {}), ...format });
      if (!rewritten) return response;
      const headers = new Headers({ ...Object.fromEntries(compact.headers), ...extra });
      headers.set("vary", `${headers.get("vary")}, Accept`);
      if (wanted) headers.set("content-type", MARKDOWN_TYPE);
      const result = new Response(wanted ? body : compact.body, { headers });
      if (untyped) result.headers.delete("content-type");
      return result;
    },
  });

  /** One request with analytics on: the response, its event, and the metrics apart from both schemas. */
  async function measure(event, options) {
    const events = [];
    const { res, core } = await run(event, { analytics: (e) => { events.push(e); }, ...options });
    assert.equal(events.length, 1);
    assert.deepEqual(validateEvent(events[0]), { ok: true });
    const { metrics, ...rest } = events[0];
    if (!metrics) return { res, core, event: rest, metrics: undefined };
    const { schema, ...values } = metrics;
    assert.equal(schema, "marque.metrics.v1");
    return { res, core, event: rest, metrics: values };
  }

  test("off by default: core gets no markdown option, and events have no metrics", async () => {
    for (const options of [{}, { markdown: false, metrics: false }, { region: "us-east-1" }]) {
      const { res, core } = await run(prefers("text/markdown"), { ...options, core: markdownCore() });
      assertOptimized(res);
      assert.match(res.headers["content-type"], /^text\/html/);
      assert.deepEqual(core.calls.optimize[0].options, { maxBytes: DEFAULT_MAX_BYTES });
      const { event, metrics } = await measure(prefers("text/markdown"), { ...options, core: markdownCore() });
      assert.deepEqual([Object.keys(event), metrics], [[...EVENT_KEYS], undefined]);
    }
  });

  test("configuration: booleans and a region code only, and exact strings from the environment", () => {
    const base = { originBaseUrl: DEFAULT_ORIGIN_BASE_URL, paths: DEFAULT_PUBLIC_PATHS };
    const pick = ({ markdown, metrics, region }) => [markdown, metrics, region];
    assert.deepEqual(pick(validateLambdaUrlConfig(base)), [false, false, null]);
    assert.deepEqual(pick(validateLambdaUrlConfig({ ...base, markdown: true, siteOrigin: SITE_ORIGIN, metrics: true, region: "us-gov-west-1" })), [true, true, "us-gov-west-1"]);
    assert.deepEqual(pick(validateLambdaUrlConfig({ ...base, region: undefined })), [false, false, null]);
    for (const bad of [
      { markdown: "true" }, { markdown: 1 }, { markdown: null }, { metrics: "false" }, { metrics: null },
      { region: "" }, { region: "US-EAST-1" }, { region: "us east 1" }, { region: "us-east-1\n" }, { region: 1 }, { region: false },
    ]) assert.throws(() => validateLambdaUrlConfig({ ...base, ...bad }), TypeError, JSON.stringify(bad));

    assert.deepEqual(pick(configFromEnv({})), [false, false, null]);
    assert.deepEqual(pick(configFromEnv({ MARQUE_MARKDOWN: "true", MARQUE_METRICS: "true", AWS_REGION: "eu-west-1" })), [true, true, "eu-west-1"]);
    for (const value of ["", "false", "TRUE", "1", " true"]) assert.deepEqual(pick(configFromEnv({ MARQUE_MARKDOWN: value, MARQUE_METRICS: value })), [false, false, null], value);
    for (const value of ["", "EU-WEST-1", "eu west", "https://x.example"]) assert.equal(configFromEnv({ AWS_REGION: value }).region, null, value);
  });

  test("configuration takes exactly the regions an event can carry, so none turns into null on the way", async () => {
    const base = { originBaseUrl: DEFAULT_ORIGIN_BASE_URL, paths: DEFAULT_PUBLIC_PATHS };
    for (const region of ["us-east-1", "us-gov-west-1", "us-iso-east-1", "ap-southeast-7", "a1", "a".repeat(32)]) {
      assert.ok(isValidRegion(region), region);
      assert.equal(validateLambdaUrlConfig({ ...base, region }).region, region);
      assert.equal(configFromEnv({ AWS_REGION: region }).region, region);
      assert.equal((await measure(createOacSignedEvent(), { metrics: true, region })).metrics.region, region);
    }
    for (const region of ["a", "1-us-east", "-us-east-1", "us-east-1-", "us--east-1", "-", "123", "a".repeat(33), "a".repeat(64), "us-east-1\n"]) {
      assert.ok(!isValidRegion(region), region);
      assert.throws(() => validateLambdaUrlConfig({ ...base, region }), { name: "TypeError", message: 'region must be a lowercase region code such as "us-east-1", or null' }, region);
      assert.equal(configFromEnv({ AWS_REGION: region }).region, null, region);
    }
  });

  test("markdown: readers that prefer it get UTF-8 Markdown, never base64 and never shared-cacheable", async () => {
    const stale = { "cdn-cache-control": "max-age=60", "surrogate-control": "max-age=60", expires: "Thu, 31 Dec 2026 00:00:00 GMT", age: "5", pragma: "x", "set-cookie": "a=b" };
    for (const headers of [{}, stale]) {
      const { res, core } = await run(prefers("text/markdown"), { markdown: true, core: markdownCore({ headers }) });
      assert.deepEqual(core.calls.optimize[0].options, { maxBytes: DEFAULT_MAX_BYTES, markdown: true });
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["content-type"], MARKDOWN_TYPE);
      assert.equal(res.headers["cache-control"], "private, no-store");
      assert.deepEqual(res.headers.vary.split(", ").slice(-2), ["User-Agent", "Accept"]);
      assert.deepEqual([res.body, res.isBase64Encoded, res.cookies], [MARKDOWN, false, undefined]);
      for (const h of [...EXPECTED_STRIPPED_ON_REWRITE, ...SHARED_LIFETIME_HEADERS()]) assert.ok(!(h in res.headers), h);
    }
  });

  test("markdown: everyone else gets what they got before, HTML when core has no safe Markdown", async () => {
    for (const [event, options] of [
      [prefers("text/html"), {}], [prefers("text/html, text/markdown;q=0.5"), {}], [createOacSignedEvent(), {}],
      [prefers("text/markdown"), { declines: true }],
    ]) {
      const { res } = await run(event, { markdown: true, core: markdownCore(options) });
      assertOptimized(res);
      assert.match(res.headers["content-type"], /^text\/html/);
      assert.match(res.headers.vary, /\bUser-Agent, Accept$/);
    }
    for (const [label, options] of Object.entries({
      "core throws": { core: markdownCore({ before: () => { throw new Error("core failed"); } }) },
      "private origin page": { origin: () => createOriginResponse({ headers: { "cache-control": "private" } }), core: markdownCore() },
    })) {
      const { res } = await run(prefers("text/markdown"), { markdown: true, ...options });
      assertUnoptimized(res);
      assertPrivateFallback(res, label);
      assert.match(res.headers["content-type"], /^text\/html/);
    }
    const { res, core } = await run(prefers("text/markdown", { rawQueryString: "a=1" }), { markdown: true, core: markdownCore() });
    assertUnoptimized(res);
    assert.equal(core.calls.optimize.length, 0);
  });

  test("siteOrigin: required with markdown, and an exact public https origin or nothing", () => {
    const base = { originBaseUrl: DEFAULT_ORIGIN_BASE_URL, paths: DEFAULT_PUBLIC_PATHS };
    const siteOriginOf = (options) => validateLambdaUrlConfig({ ...base, ...options }).siteOrigin;
    for (const none of [{}, { siteOrigin: null }, { siteOrigin: undefined }]) {
      assert.equal(siteOriginOf(none), null);
      for (const make of [validateLambdaUrlConfig, createHandler]) {
        assert.throws(() => make({ ...base, ...none, markdown: true }), { name: "TypeError", message: "siteOrigin is required when markdown is true" });
      }
    }
    for (const [value, want] of [
      ["https://aster.example", "https://aster.example"], ["https://aster.example/", "https://aster.example"], ["https://aster.example:8443", "https://aster.example:8443"],
      [DEFAULT_ORIGIN_BASE_URL, DEFAULT_ORIGIN_BASE_URL], // the operator may serve one host as both
    ]) assert.equal(siteOriginOf({ siteOrigin: value, markdown: true, functionUrlDomain: LAMBDA_URL_DOMAIN }), want);

    for (const bad of [
      "http://aster.example", "https://aster.example/path", "https://aster.example//", "https://user:pw@aster.example", "https://aster.example?a=1", "https://aster.example#x",
      "https://aster.example?", "https://aster.example#", "https://localhost", "https://x.localhost", "https://127.0.0.1", "https://2130706433", "https://[::1]",
      "https://x.lambda-url.us-east-1.on.aws", `https://${LAMBDA_URL_DOMAIN}`, "https://aster.invalid", "https://aster.invalid.", "https://invalid", "",
      " https://aster.example", "https://aster.example ", "https://aster.example\n", "https://aster\t.example", "https://ASTER.example", "https://aster.example:443",
      "aster.example", "//aster.example", "ftp://aster.example", "null", 123, true, false, {}, ["https://aster.example"], new URL("https://aster.example"),
    ]) {
      for (const markdown of [false, true]) {
        for (const make of [validateLambdaUrlConfig, createHandler]) {
          assert.throws(() => make({ ...base, markdown, siteOrigin: bad }), (error) => error instanceof TypeError && /^siteOrigin /.test(error.message) && !error.message.includes("pw"), String(bad));
        }
      }
    }
    for (const functionUrlDomain of ["fn.aster.example", "FN.aster.example."]) {
      for (const siteOrigin of ["https://fn.aster.example", "https://fn.aster.example.", "https://fn.aster.example:8443"]) {
        assert.throws(() => siteOriginOf({ siteOrigin, functionUrlDomain }), { name: "TypeError", message: /equals the Function URL domain/ });
      }
    }

    assert.equal(configFromEnv({}).siteOrigin, null);
    assert.equal(configFromEnv({ MARQUE_SITE_ORIGIN: "" }).siteOrigin, null);
    for (const raw of ["https://aster.example", " ", "nope"]) assert.equal(configFromEnv({ MARQUE_SITE_ORIGIN: raw }).siteOrigin, raw, "checked later, never dropped");
  });

  const CANONICAL = '<link rel="canonical" href="https://aster.example/pricing">';
  const WITHOUT_CANONICAL = SAMPLE_HTML.replace(CANONICAL, "");
  assert.notEqual(WITHOUT_CANONICAL, SAMPLE_HTML);
  const serves = (body) => () => createOriginResponse({ body });
  const GUIDE_LINK = "[Check compatibility](https://aster.example/guides/migration)";

  test("real core: Markdown names the public origin, never the backend it was fetched from", async () => {
    for (const [html, provenance] of [
      [SAMPLE_HTML, "Canonical: https://aster.example/pricing"],
      [WITHOUT_CANONICAL, "Source: https://aster.example/pricing"],
      [SAMPLE_HTML.replace(CANONICAL, '<link rel="canonical" href="/pricing">'), "Canonical: https://aster.example/pricing"],
    ]) {
      for (const originBaseUrl of [DEFAULT_ORIGIN_BASE_URL, `${DEFAULT_ORIGIN_BASE_URL}/internal`]) {
        const { res, fetch, core } = await run(prefers("text/markdown"), { originBaseUrl, siteOrigin: "https://aster.example", markdown: true, origin: serves(html) });
        assert.equal(res.headers["content-type"], MARKDOWN_TYPE);
        assert.equal(res.isBase64Encoded, false);
        assert.ok(res.body.split("\n").includes(provenance), res.body);
        assert.ok(res.body.includes(GUIDE_LINK), res.body);
        assert.doesNotMatch(JSON.stringify(res), /origin\.aster|internal/);
        assert.equal(core.calls.optimize[0].url, "https://aster.example/pricing");
        assert.equal(fetch.calls.length, 1);
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: `${originBaseUrl}/pricing` });
      }
    }
  });

  test("real core: a spoofed host never reaches Markdown, whichever way it arrives", async () => {
    const spoofed = {
      host: "evil.example", "x-forwarded-host": "evil.example", "x-original-host": "evil.example", forwarded: "host=evil.example",
      "x-forwarded-proto": "http", referer: "https://evil.example/", origin: "https://evil.example",
    };
    for (const domainName of [LAMBDA_URL_DOMAIN, "evil.example"]) {
      for (const html of [SAMPLE_HTML, WITHOUT_CANONICAL]) {
        const { res, fetch } = await run(prefers("text/markdown", { domainName, headers: spoofed }), { markdown: true, origin: serves(html) });
        assert.equal(res.headers["content-type"], MARKDOWN_TYPE);
        assert.ok(res.body.includes(GUIDE_LINK));
        assert.match(res.body, /^(?:Source|Canonical): https:\/\/aster\.example\/pricing$/m);
        assert.doesNotMatch(JSON.stringify(res), /evil\.example|origin\.aster\.example|lambda-url/);
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
      }
    }
  });

  test("real core: compact HTML for readers that prefer it and pages without Markdown, noindex as a header on Markdown only", async () => {
    const varies = (res) => { for (const name of ["User-Agent", "Accept"]) assert.ok(res.headers.vary.split(", ").includes(name), res.headers.vary); };
    const NOINDEX = WITHOUT_CANONICAL.replace("<title>", '<meta name="robots" content="noindex"><title>');
    // Cents or a footnote? Core does not guess.
    const UNCONVERTIBLE = SAMPLE_HTML.replace("$19 per seat", "$19<sup>99</sup> per seat");
    for (const [accept, html] of [
      ["text/html", SAMPLE_HTML], ["text/html, text/markdown;q=0.5", SAMPLE_HTML], ["*/*", SAMPLE_HTML], ["text/html", NOINDEX], ["text/markdown", UNCONVERTIBLE],
    ]) {
      const { res } = await run(prefers(accept), { markdown: true, origin: serves(html) });
      assert.match(res.headers["content-type"], /^text\/html/, accept);
      assert.equal(res.headers["cache-control"], "private, no-store");
      assert.equal(res.body, defaultCore.optimizeHtml(html), accept);
      assert.equal(res.headers["x-robots-tag"], "noarchive", "only the origin's own: compact HTML keeps its robots tag");
      varies(res);
    }
    const { res } = await run(prefers("text/markdown"), { markdown: true, origin: serves(NOINDEX) });
    assert.deepEqual([res.headers["content-type"], res.headers["x-robots-tag"], res.headers["cache-control"]], [MARKDOWN_TYPE, "noarchive, noindex", "private, no-store"]);
    varies(res);
  });

  test("the real core with the option serves what it returns for it", async () => {
    for (const accept of ["text/markdown", "text/html"]) {
      const event = prefers(accept);
      const request = new Request(`${SITE_ORIGIN}/pricing`, { headers: { "user-agent": event.headers["user-agent"], accept } });
      const want = await defaultCore.optimize(request, createOriginResponse(), DEFAULT_PUBLIC_PATHS, { markdown: true });
      const { res } = await run(event, { markdown: true });
      assert.deepEqual([res.headers["content-type"], res.headers.vary, res.body], [want.headers.get("content-type"), want.headers.get("vary"), await want.text()]);
    }
  });

  test("events name the format served, from core's decision or the response's own type", async () => {
    for (const metricsOn of [false, true]) {
      const options = { markdown: true, metrics: metricsOn, region: "us-east-1" };
      for (const omitFormat of [false, true]) {
        const markdown = await measure(prefers("text/markdown"), { ...options, core: markdownCore({ omitFormat }) });
        assert.deepEqual([markdown.event.result, markdown.event.reason, markdown.metrics.format], ["compact", "optimized", "markdown"]);
        assert.equal(markdown.event.htmlBytesAfter, Buffer.byteLength(MARKDOWN));
        const html = await measure(prefers("text/html"), { ...options, core: markdownCore({ omitFormat }) });
        assert.deepEqual([html.event.result, html.metrics.format], ["compact", "html"]);
      }
      const original = await measure(prefers("text/markdown"), { ...options, core: markdownCore({ before: () => { throw new Error("x"); } }) });
      assert.deepEqual([original.event.reason, original.metrics.format], ["runtime_error", null]);
      // Never optimized, so there is nothing to say unless metrics are asked for.
      const unmeasured = metricsOn ? { format: null, processingUs: null, region: "us-east-1", ...UNMEASURED } : undefined;
      assert.deepEqual((await measure(prefers("text/markdown", { rawQueryString: "a=1" }), options)).metrics, unmeasured);
      assert.deepEqual((await measure(prefers("text/markdown"), { ...options, origin: () => new TypeError("x") })).metrics, unmeasured);
    }
  });

  test("a core that names the wrong format cannot mislabel a response: its own type wins, and core is asked only without one", async () => {
    for (const claim of ["markdown", "html"]) {
      for (const served of ["html", "markdown"]) {
        for (const untyped of [false, true]) {
          const { res, metrics } = await measure(prefers(`text/${served}`), { markdown: true, core: markdownCore({ claim, untyped }) });
          assert.equal("content-type" in res.headers, !untyped);
          assert.equal(metrics.format, untyped ? claim : served, `${claim} ${served} ${untyped}`);
        }
      }
    }
  });

  test("an event has exactly the ten base keys with both options off, and exactly `metrics` on top with either on", async () => {
    for (const [options, keys] of [
      [{}, EVENT_KEYS], [{ markdown: false, metrics: false }, EVENT_KEYS],
      [{ markdown: true }, EVENT_EXTENDED_KEYS], [{ metrics: true }, EVENT_EXTENDED_KEYS], [{ markdown: true, metrics: true }, EVENT_EXTENDED_KEYS],
    ]) {
      for (const accept of ["text/html", "text/markdown"]) {
        const events = [];
        await run(prefers(accept), { analytics: (e) => { events.push(e); }, core: markdownCore(), ...options });
        assert.equal(events.length, 1);
        assert.deepEqual(Object.keys(events[0]), [...keys], JSON.stringify(options));
        assert.equal(keys.length, options.markdown || options.metrics ? 11 : 10);
        assert.equal(events[0].metrics?.schema, keys.length === 11 ? "marque.metrics.v1" : undefined);
        assert.deepEqual(validateEvent(events[0]), { ok: true });
      }
    }
  });

  test("a core that always names the format adds no metrics with both options off", async () => {
    const namesFormat = () => spyCore({
      optimize: (request, response, paths, { onDecision, ...options }) => defaultCore.optimize(request, response, paths, {
        ...options, onDecision: onDecision && ((snapshot) => onDecision({ ...snapshot, format: "html" })),
      }),
    });
    for (const options of [{}, { markdown: false, metrics: false }]) {
      const events = [];
      const { res } = await run(createOacSignedEvent(), { ...options, analytics: (e) => { events.push(e); }, core: namesFormat() });
      assertOptimized(res);
      assert.equal(events.length, 1);
      const [event] = events;
      assert.deepEqual(Object.keys(event), [...EVENT_KEYS]);
      assert.equal(EVENT_KEYS.length, 10);
      assert.ok(!("metrics" in event));
      assert.deepEqual([event.result, event.reason, event.htmlBytesAfter], ["compact", "optimized", Buffer.byteLength(res.body)]);
      assert.deepEqual(validateEvent(event), { ok: true });
    }
    const { metrics } = await measure(createOacSignedEvent(), { metrics: true, core: namesFormat() });
    assert.equal(metrics.format, "html", "control: it is there when asked for");
  });

  test("processingUs is core's work alone: not the origin, the rest of the handler or the queue", async (t) => {
    let now = 1_000_000_000n;
    t.mock.method(process.hrtime, "bigint", () => now);
    const pass = (ns) => { now += ns; };
    const origin = () => { pass(30_000_000_000n); return createOriginResponse(); };
    const durableAnalytics = { sendMessage: async () => { pass(40_000_000_000n); return { MessageId: "m-1" }; }, queueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/q" };
    for (const [ns, us] of [[3_500_000n, 3500], [1_500n, 2], [1_499n, 1], [500n, 1], [1n, 1], [0n, null], [-5_000n, null]]) {
      const { event, metrics } = await measure(createOacSignedEvent(), { metrics: true, region: "us-east-1", origin, durableAnalytics, core: markdownCore({ before: () => pass(ns) }) });
      assert.equal(event.result, "compact");
      assert.deepEqual(metrics, { format: "html", processingUs: us, region: "us-east-1", ...UNMEASURED }, `${ns} ns`);
    }
    // The time was spent whether or not its result could be served.
    const spend = () => pass(2_000_000n);
    for (const [reason, options] of Object.entries({
      runtime_error: { core: markdownCore({ before: () => { spend(); throw new Error("x"); } }) },
      too_large: { markdown: true, core: markdownCore({ before: spend, body: '"'.repeat(3_500_000) }) },
    })) {
      const { event, metrics } = await measure(prefers("text/markdown"), { metrics: true, region: null, ...options });
      assert.equal(event.reason, reason);
      assert.deepEqual(metrics, { format: null, processingUs: 2000, region: null, ...UNMEASURED });
    }
  });

  test("on the real clock, a slow origin does not count and a timeout leaves the time unknown", async () => {
    const started = process.hrtime.bigint();
    const { metrics } = await measure(createOacSignedEvent(), { metrics: true, origin: async () => { await sleep(400); return createOriginResponse(); } });
    const totalUs = Number((process.hrtime.bigint() - started) / 1000n);
    assert.ok(Number.isSafeInteger(metrics.processingUs) && metrics.processingUs > 0, String(metrics.processingUs));
    assert.ok(metrics.processingUs <= totalUs - 390_000, `${metrics.processingUs} of ${totalUs}`);

    const late = await measure(createOacSignedEvent(), { metrics: true, timeoutMs: 40, core: markdownCore({ before: () => sleep(120) }) });
    assert.deepEqual([late.res.statusCode, late.event.reason, late.metrics.processingUs, late.metrics.format], [504, "upstream_timeout", null, null]);
  });

  test("real core: a page that streams in slowly is not counted as processing", async () => {
    for (const accept of ["text/html", "text/markdown"]) {
      const bytes = new TextEncoder().encode(SAMPLE_HTML);
      const chunks = [bytes.slice(0, 200), bytes.slice(200)];
      const origin = () => new Response(new ReadableStream({
        async pull(controller) {
          await sleep(80);
          if (chunks.length) controller.enqueue(chunks.shift()); else controller.close();
        },
      }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
      const started = performance.now();
      const { event, metrics } = await measure(prefers(accept), { markdown: true, metrics: true, origin });
      assert.ok(performance.now() - started >= 150, "control: the page did stream slowly");
      assert.deepEqual([event.result, metrics.format], ["compact", accept.slice(5)]);
      assert.ok(Number.isSafeInteger(metrics.processingUs) && metrics.processingUs > 0 && metrics.processingUs < 50_000, String(metrics.processingUs));
    }
  });

  test("processingUs is null, never a guess, when core does not say it started", async (t) => {
    let reads = 0;
    const bigint = process.hrtime.bigint.bind(process.hrtime);
    t.mock.method(process.hrtime, "bigint", () => { reads++; return bigint(); });
    const unknown = async (reason, options) => {
      const { event, metrics } = await measure(prefers("text/markdown"), { markdown: true, metrics: true, region: null, ...options });
      assert.deepEqual([event.reason, metrics.processingUs], [reason, null]);
    };
    await unknown("optimized", { core: markdownCore({ hookless: true, before: () => sleep(5) }) });
    await unknown("runtime_error", { core: markdownCore({ hookless: true, before: () => { throw new Error("x"); } }) });
    // Real core: nothing was read, or there was nothing to work on.
    await unknown("empty_body", { origin: () => createOriginResponse({ body: "", headers: { "content-length": null } }) });
    await unknown("cache_control_forbidden", { origin: "private-html" });
    assert.equal(reads, 0, "no start, so no clock is read");
  });

  test("real core: what the page said in its head becomes headers on Markdown only", async () => {
    const html = SAMPLE_HTML.replace("<title>", '<meta name="robots" content="noindex, noai, max-snippet:0"><title>');
    assert.ok(html.includes(CANONICAL));
    const origin = () => createOriginResponse({ body: html, headers: { "x-robots-tag": "googlebot: noarchive" } });
    const headersFor = async (accept) => {
      const { headers } = (await run(prefers(accept), { markdown: true, origin })).res;
      return ["content-type", "x-robots-tag", "x-content-type-options", "link"].map((name) => headers[name]);
    };
    assert.deepEqual(await headersFor("text/markdown"), [
      MARKDOWN_TYPE, "noindex, noai, max-snippet:0, googlebot: noarchive", "nosniff", '<https://aster.example/pricing>; rel="canonical"',
    ]);
    assert.deepEqual(await headersFor("text/html"), ["text/html; charset=utf-8", "googlebot: noarchive", undefined, undefined]);
  });

  test("region is the runtime's AWS_REGION, never a header", async (t) => {
    const saved = process.env.AWS_REGION;
    t.after(() => { if (saved === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = saved; });
    const spoofed = {
      "cloudfront-viewer-country": "DE", "x-amz-cf-pop": "FRA56-P1", "x-forwarded-for": "203.0.113.9", "aws-region": "ap-south-1", "x-aws-region": "ap-south-1", "cf-ray": "1-IAD",
    };
    const regionOf = async (options) => {
      const { event, metrics } = await measure(createOacSignedEvent({ headers: spoofed }), { metrics: true, ...options });
      assert.doesNotMatch(JSON.stringify([event, metrics]), /DE"|FRA56|203\.0|ap-south|IAD/);
      return metrics.region;
    };
    for (const [value, want] of [["eu-central-1", "eu-central-1"], ["Not A Region", null], ["", null]]) {
      process.env.AWS_REGION = value;
      assert.equal(await regionOf({}), want, value);
    }
    delete process.env.AWS_REGION;
    assert.equal(await regionOf({}), null);
    process.env.AWS_REGION = "eu-central-1";
    assert.equal(await regionOf({ region: "us-west-2" }), "us-west-2", "a region set in code wins");
    assert.equal(await regionOf({ region: null }), null);
  });

  test("metrics never change a response, and without analytics nothing is measured", async (t) => {
    let reads = 0;
    const bigint = process.hrtime.bigint.bind(process.hrtime);
    t.mock.method(process.hrtime, "bigint", () => { reads++; return bigint(); });
    for (const markdown of [false, true]) {
      for (const [event, origin] of [
        [prefers("text/markdown"), "public-html"], [prefers("text/html"), "public-html"], [prefers("text/html", { rawQueryString: "a=1" }), "public-html"],
        [prefers("text/html"), () => createOriginResponse({ status: 503 })], [prefers("text/html"), () => new TypeError("x")],
      ]) {
        const send = async (options) => (await run(event, { markdown, origin, core: markdownCore(), ...options })).res;
        const want = await send({});
        reads = 0;
        const { res, core } = await run(event, { markdown, origin, core: markdownCore(), metrics: true });
        assert.deepEqual(res, want);
        for (const { options } of core.calls.optimize) assert.deepEqual(options, { maxBytes: DEFAULT_MAX_BYTES, ...(markdown ? { markdown } : {}) });
        assert.equal(reads, 0, "no destination, so no clock is read");
        assert.deepEqual(await send({ metrics: true, analytics: () => {} }), want);
      }
    }
  });

  test("handler.handler re-reads each variable when it changes", async () => {
    const env = {
      MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_ANALYTICS_JSON: "true",
      MARQUE_METRICS: undefined, MARQUE_MARKDOWN: undefined, MARQUE_SITE_ORIGIN: undefined, AWS_REGION: undefined,
    };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    const set = (values) => { for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
    const step = async (values) => {
      set(values);
      globalThis.fetch = createRecordingFetch("public-html");
      const lines = await captureStdout(async () => assertOptimized(await envHandler(prefers("text/html"))));
      assert.equal(lines.length, 1);
      return parseEventLine(lines[0].slice(0, -1)).metrics;
    };
    try {
      set(env);
      assert.equal(await step({}), undefined);
      const first = await step({ MARQUE_METRICS: "true", AWS_REGION: "us-east-1" });
      assert.deepEqual([first.region, first.format, first.processingUs > 0], ["us-east-1", "html", true]);
      assert.equal((await step({ AWS_REGION: "us-west-2" })).region, "us-west-2");
      const markdownOnly = await step({ MARQUE_METRICS: "false", MARQUE_MARKDOWN: "true", MARQUE_SITE_ORIGIN: SITE_ORIGIN });
      assert.deepEqual([markdownOnly.region, markdownOnly.format, markdownOnly.processingUs], [null, "html", null]);
      for (const origin of ["https://www.aster.example", "https://docs.aster.example"]) {
        set({ MARQUE_SITE_ORIGIN: origin, MARQUE_ANALYTICS_JSON: undefined });
        globalThis.fetch = createRecordingFetch(serves(WITHOUT_CANONICAL));
        assert.ok((await envHandler(prefers("text/markdown"))).body.startsWith(`Source: ${origin}/pricing\n`), origin);
      }
    } finally {
      globalThis.fetch = savedFetch;
      set(saved);
    }
  });
});

// ---------------------------------------------------------------------------
// Opt-in: the site's own read-only GET actions
// ---------------------------------------------------------------------------

describe("site-configured actions", () => {
  const PAGE = "/products";
  const PLAIN_PAGE = "/pricing";
  const ENDPOINT = "/api/availability";
  const PUBLIC = "https://www.example.com";
  const BACKEND = "https://backend.internal.example/tenant-7";
  const ACTION = {
    path: PAGE,
    title: "Check availability",
    endpoint: ENDPOINT,
    fields: [
      { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
      { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
    ],
  };
  const ACTIONS = [ACTION];
  const MENTIONS_ACTION = /Check availability|\/api\/availability/;

  const PRODUCTS = ["Standing desk", "Task chair", "Monitor arm", "Desk lamp", "Cable tray", "Bookcase"];
  /** A site-builder page: enough to remove for an action to fit, and markup that Markdown drops. */
  const PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Products</title><style>${".card{margin:0 auto;padding:24px}".repeat(80)}</style></head>` +
    `<body><main><h1>Products</h1><p>We make office furniture and stock it in several stores.</p><ul class="product-list product-list--grid">${
      PRODUCTS.map((product) => `<li class="product-list__item product-list__item--card"><span class="product-list__label">${product}</span></li>`).join("")
    }</ul></main><script src="/app.js"></script></body></html>`;
  /** Compacted without an action, but with too little to remove for one to fit. */
  const SMALL_HTML = '<!doctype html><html lang="en"><head><title>Products</title><!-- build 41 --></head><body><main><h1>Products</h1><p>We make office furniture.</p></main></body></html>';
  const serves = (body) => () => createOriginResponse({ body });

  const CONFIG = { originBaseUrl: BACKEND, siteOrigin: PUBLIC, paths: [PAGE, PLAIN_PAGE], origin: serves(PAGE_HTML) };
  const ask = (accept, { headers, ...options } = {}) => createOacSignedEvent({ rawPath: PAGE, ...options, headers: { accept, ...headers } });

  /** spyCore() with a stand-in for prepareActions(), to see exactly what the handler does with its result. */
  function preparingCore() {
    const core = spyCore({
      optimize: (request, response, paths, { actions, url, ...options }) => defaultCore.optimize(request, response, paths, options),
    });
    const prepareCalls = [];
    return Object.assign(core, {
      prepareCalls,
      prepareActions(actions, options) {
        const prepared = Object.freeze({ version: 1, actions: Object.freeze([...actions]), paths: Object.freeze(actions.map((action) => action.path)) });
        prepareCalls.push({ actions, options, prepared });
        return prepared;
      },
    });
  }

  function assertAction(actions, label) {
    assert.equal(actions.length, 1, `${label}: exactly the configured action`);
    const [{ title, method, endpoint, fields }] = actions;
    assert.deepEqual({ title, method, endpoint }, { title: ACTION.title, method: "GET", endpoint: PUBLIC + ENDPOINT }, label);
    assert.deepEqual(fields.map((field) => [field.name, field.label, field.required, field.options.map((option) => option.value)]),
      ACTION.fields.map((field) => [field.name, field.label, field.required, field.options.map((option) => option.value)]), label);
  }
  function assertHtmlAction(html, label = "HTML") {
    const { actions, rejected } = extractActions(html, { url: PUBLIC + PAGE });
    assert.deepEqual(rejected, [], label);
    assertAction(actions, label);
  }

  test("off by default: undefined and [] leave core's arguments as they were, also for a core without prepareActions", async () => {
    for (const options of [{}, { actions: undefined }, { actions: [] }, configFromEnv({})]) {
      const { actions } = options;
      assert.equal(validateLambdaUrlConfig({ originBaseUrl: BACKEND, paths: [PAGE], actions }).actions, null);
      for (const extra of [{}, { siteOrigin: PUBLIC }, { siteOrigin: PUBLIC, markdown: true }]) {
        const core = spyCore();
        assert.equal(core.prepareActions, undefined);
        const { res } = await run(createOacSignedEvent(), { actions, ...extra, core });
        assertOptimized(res);
        assert.deepEqual(core.calls.optimize[0].options, { maxBytes: DEFAULT_MAX_BYTES, ...(extra.markdown ? { markdown: true } : {}) });
      }
    }
  });

  test("actions are never silently dropped: a core that cannot prepare them is refused", () => {
    for (const actions of [ACTIONS, null, {}]) {
      assert.throws(() => setup({ ...CONFIG, actions, core: spyCore() }), { name: "TypeError", message: "actions need a core that exports prepareActions" });
    }
  });

  test("siteOrigin is required with actions, whatever markdown is, and is still an exact public https origin", () => {
    for (const markdown of [false, true]) {
      const make = (options) => createHandler({ ...CONFIG, actions: ACTIONS, markdown, core: preparingCore(), ...options });
      assert.doesNotThrow(() => make());
      for (const siteOrigin of [undefined, null]) {
        assert.throws(() => make({ siteOrigin }), { name: "TypeError", message: /^siteOrigin is required when (?:markdown is true|actions are configured)$/ });
      }
      for (const siteOrigin of ["", "http://www.example.com", "http://localhost", "https://localhost", "https://127.0.0.1", `https://${LAMBDA_URL_DOMAIN}`, "https://www.example.invalid", `${PUBLIC}/path`]) {
        assert.throws(() => make({ siteOrigin }), { name: "TypeError", message: /^siteOrigin / }, siteOrigin);
      }
    }
    assert.throws(() => createHandler({ ...CONFIG, siteOrigin: null, actions: ACTIONS, core: preparingCore() }), { message: "siteOrigin is required when actions are configured" });
  });

  test("core gets the prepared object itself and the public URL, never the backend, a header or the Function URL", async () => {
    const spoofed = { host: "evil.example", "x-forwarded-host": "evil.example", forwarded: "host=evil.example", referer: "https://evil.example/" };
    for (const markdown of [false, true]) {
      for (const [rawPath, domainName] of [[PAGE, LAMBDA_URL_DOMAIN], [PLAIN_PAGE, "evil.example"]]) {
        const core = preparingCore();
        const { res, fetch } = await run(ask("text/html", { rawPath, domainName, headers: spoofed }), { ...CONFIG, actions: ACTIONS, markdown, core });
        assert.equal(res.statusCode, 200);
        assert.equal(core.prepareCalls.length, 1, "prepared once, with the configuration");
        const [{ actions, options, prepared }] = core.prepareCalls;
        assert.equal(actions, ACTIONS);
        assert.deepEqual(options, { paths: CONFIG.paths });
        const seen = core.calls.optimize[0].options;
        assert.equal(seen.actions, prepared);
        assert.deepEqual(seen, { maxBytes: DEFAULT_MAX_BYTES, ...(markdown ? { markdown: true } : {}), actions: prepared, url: PUBLIC + rawPath });
        for (const { rest } of core.calls.shouldOptimize) assert.doesNotMatch(JSON.stringify(rest), MENTIONS_ACTION);
        assertCleanOriginFetch(fetch.calls[0], { expectedUrl: BACKEND + rawPath });
      }
    }
  });

  test("whether a page with an action is small enough is core's decision alone", async () => {
    const compact = await run(ask("text/html"), { ...CONFIG, core: defaultCore });
    for (const size of [Buffer.byteLength(compact.res.body) + 1, Buffer.byteLength(PAGE_HTML) + 1]) {
      const markdown = "x".repeat(size);
      const optimize = async () => new Response(markdown, { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "private, no-store", vary: "User-Agent, Accept" } });
      const { res } = await run(ask("text/markdown"), { ...CONFIG, actions: ACTIONS, markdown: true, core: Object.assign(preparingCore(), { optimize }) });
      assert.deepEqual([res.statusCode, res.body, res.headers["content-type"]], [200, markdown, "text/markdown; charset=utf-8"]);
    }
  });

  // From here on, everything runs the real core.

  test("an invalid configuration is refused, without quoting it", () => {
    for (const [label, actions] of Object.entries({
      null: null, "an object": { actions: ACTIONS }, "a string": JSON.stringify(ACTIONS), "an entry that is null": [null],
      "no endpoint": [{ ...ACTION, endpoint: undefined }],
      "a page that is not enrolled": [{ ...ACTION, path: "/CANARY" }],
      "an endpoint that is its own page": [{ ...ACTION, endpoint: PAGE }],
      "an endpoint that is another enrolled page": [{ ...ACTION, endpoint: PLAIN_PAGE }],
      "another site": [{ ...ACTION, endpoint: "https://user:CANARY@other.example/find" }],
      "a scheme-relative endpoint": [{ ...ACTION, endpoint: "//CANARY.example/find" }],
    })) {
      for (const markdown of [false, true]) {
        assert.throws(() => createHandler({ ...CONFIG, actions, markdown }), (error) => error instanceof TypeError && /action/i.test(error.message) && !error.message.includes("CANARY"), label);
      }
    }
  });

  test("actions that are already prepared are accepted, and empty ones are off", () => {
    const { paths } = CONFIG;
    const { actions } = subject.validateLambdaUrlConfig({ ...CONFIG, actions: defaultCore.prepareActions(ACTIONS, { paths }) });
    assert.deepEqual(actions.paths, [PAGE]);
    assert.ok(Object.isFrozen(actions));
    assert.equal(subject.validateLambdaUrlConfig({ originBaseUrl: BACKEND, paths, actions: defaultCore.prepareActions([]) }).actions, null);
  });

  test("real core: compact HTML with markdown off, and both formats with it on, on the public origin only", async () => {
    const spoofed = { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" };
    for (const [accept, markdown] of [["text/html", false], ["text/markdown", false], ["text/html", true], ["text/markdown", true]]) {
      const label = `${accept}, markdown: ${markdown}`;
      const { res, fetch } = await run(ask(accept, { headers: spoofed }), { ...CONFIG, actions: ACTIONS, markdown, core: defaultCore });
      assert.equal(res.statusCode, 200, label);
      const isMarkdown = markdown && accept === "text/markdown";
      assert.equal(res.headers["content-type"], `${isMarkdown ? "text/markdown" : "text/html"}; charset=utf-8`, label);
      if (isMarkdown) assertAction(parseMarkdownActions(res.body), label);
      else assertHtmlAction(res.body, label);
      assertPrivateFallback(res, label);
      for (const h of EXPECTED_STRIPPED_ON_REWRITE) assert.ok(!(h in res.headers), `${label}: ${h}`);
      assert.ok(Buffer.byteLength(res.body) < Buffer.byteLength(PAGE_HTML), label);
      assert.doesNotMatch(JSON.stringify(res), /backend\.internal|tenant-7|lambda-url|evil\.example/, label);
      assert.equal(fetch.calls.length, 1, "the endpoint itself is never requested");
      assertCleanOriginFetch(fetch.calls[0], { expectedUrl: BACKEND + PAGE });
    }
  });

  test("real core: everyone else, and every other page, gets exactly what it got without actions", async () => {
    const options = { ...CONFIG, markdown: true, core: defaultCore };
    for (const [label, event, change] of [
      ["browser", ask("text/html", { userAgent: NON_READER_USER_AGENTS[0] })],
      ["HEAD", ask("text/html", { method: "HEAD" })],
      ["query string", ask("text/html", { rawQueryString: "sku=desk" })],
      ["cookie", ask("text/html", { headers: { cookie: "session=1" } })],
      ["conditional", ask("text/html", { headers: { "if-none-match": '"x"' } })],
      ["observe", ask("text/html", { variant: OBSERVE_VARIANT })],
      ["no variant", ask("text/html", { variant: null })],
      ["private origin page", ask("text/html"), { origin: () => createOriginResponse({ body: PAGE_HTML, headers: { "cache-control": "private" } }) }],
      ["origin error", ask("text/html"), { origin: "server-error" }],
      ["another enrolled page as HTML", ask("text/html", { rawPath: PLAIN_PAGE })],
      ["another enrolled page as Markdown", ask("text/markdown", { rawPath: PLAIN_PAGE })],
    ]) {
      const { res } = await run(event, { ...options, ...change, actions: ACTIONS });
      assert.deepEqual(res, (await run(event, { ...options, ...change })).res, label);
      assertPrivateFallback(res, label);
      assert.doesNotMatch(res.body, MENTIONS_ACTION, label);
    }
  });

  test("real core: a page without room for its action is served exactly as it is without actions", async () => {
    for (const markdown of [false, true]) {
      for (const accept of ["text/html", "text/markdown"]) {
        const options = { ...CONFIG, origin: serves(SMALL_HTML), markdown, core: defaultCore };
        const { res: expected } = await run(ask(accept), options);
        assert.notEqual(expected.body, SMALL_HTML, "fixture sanity: rewritten");
        const { res } = await run(ask(accept), { ...options, actions: ACTIONS });
        assert.deepEqual(res, expected);
        assert.doesNotMatch(res.body, MENTIONS_ACTION);
      }
    }
  });

  test("real core: a client served by Accept gets Markdown with the action, and without it when there is no room", async () => {
    const options = { ...CONFIG, actions: ACTIONS, markdown: true, markdownByAccept: true, core: defaultCore };
    const event = ask("text/markdown", { userAgent: "some-client/1.0" });
    assertAction(parseMarkdownActions((await run(event, options)).res.body), "Markdown");
    const { res } = await run(event, { ...options, origin: serves(SMALL_HTML) });
    assert.match(res.headers["content-type"], /^text\/markdown/);
    assert.doesNotMatch(res.body, MENTIONS_ACTION);
  });

  test("a core that throws, or that declines, leaves the original page", async () => {
    for (const optimize of [async () => { throw new Error("core failed"); }, async (request, response) => response]) {
      const { res } = await run(ask("text/html"), { ...CONFIG, actions: ACTIONS, core: Object.assign(preparingCore(), { optimize }) });
      assertUnoptimized(res, PAGE_HTML);
      assertPrivateFallback(res);
    }
  });

  test("real core: an action never pushes a page that fit over a size limit", async () => {
    for (const body of [PAGE_HTML, SMALL_HTML]) {
      const { res } = await run(ask("text/html"), { ...CONFIG, origin: serves(body), actions: ACTIONS, maxResponseBytes: Buffer.byteLength(body), core: defaultCore });
      assert.equal(res.statusCode, 200);
    }
    const [head, tail] = [`<!doctype html><title>q</title><script src="/a.js"></script><main><h1>Products</h1><p>${"word ".repeat(100)}`, "</p></main>"];
    const body = head + '"'.repeat(DEFAULT_MAX_BYTES - head.length - tail.length) + tail;
    const { res } = await run(ask("text/html"), { ...CONFIG, origin: serves(body), actions: ACTIONS, core: defaultCore });
    assert.equal(res.statusCode, 200);
    assert.ok(Buffer.byteLength(JSON.stringify(res)) < LAMBDA_URL_MAX_ENVELOPE_BYTES / 2);
  });

  test("real core: events, log lines and queue messages have the same fields and never describe an action", async () => {
    const observe = async (extra) => {
      const events = [];
      const lines = [];
      const sent = [];
      for (const event of [ask("text/html"), ask("text/markdown"), ask("text/html", { rawQueryString: "sku=desk" })]) {
        await run(event, {
          ...CONFIG, markdown: true, metrics: true, region: "us-east-1", core: defaultCore, ...extra,
          analytics: { onEvent: (e) => { events.push(e); }, jsonLog: true }, writeLine: (line) => { lines.push(line); },
          durableAnalytics: { queueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/marque", sendMessage: async (params) => { sent.push(params); return { MessageId: "1" }; } },
        });
      }
      return { events, lines, sent };
    };
    const [baseline, actual] = [await observe({}), await observe({ actions: ACTIONS })];
    assert.deepEqual([actual.events.length, actual.lines.length, actual.sent.length], [3, 3, 3]);
    const facts = ({ ts, htmlBytesAfter, metrics: { processingUs, ...metrics }, ...event }) => ({ ...event, metrics });
    actual.events.forEach((event, i) => {
      assert.deepEqual(validateEvent(event), { ok: true });
      assert.deepEqual([Object.keys(event), Object.keys(event.metrics)], [Object.keys(baseline.events[i]), Object.keys(baseline.events[i].metrics)]);
      assert.deepEqual(facts(event), facts(baseline.events[i]));
    });
    assert.doesNotMatch(JSON.stringify([actual.events, actual.lines, actual.sent]), /Check availability|\/api\/|sku|store|Chair/);
  });

  const OWN_MARKDOWN = "# Products\n\nWe make office furniture.\n";
  const PREFERS_MARKDOWN = "text/markdown, text/html;q=0.9";
  const HTML_FIRST = "text/html, text/markdown;q=0.5";
  const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
  const FETCHER = "some-client/1.0";
  /** Its own Markdown, without an action, for an Accept that names it. Otherwise `html()`. */
  const varying = (html = serves(PAGE_HTML)) => ({ init }) => (/text\/markdown/i.test(new Headers(init.headers).get("accept") ?? "")
    ? createOriginResponse({ body: OWN_MARKDOWN, headers: { "content-type": MARKDOWN_TYPE, vary: "Accept" } })
    : html());
  /** The real core, recorded. */
  const recordedCore = (options) => Object.assign(spyCore(options), { prepareActions: defaultCore.prepareActions });
  const runRecorded = (event, options) => run(event, { core: recordedCore(), ...options });

  describe("fetchHtmlForActions: an origin that answers with Markdown of its own", () => {
    const OPTIONS = { ...CONFIG, actions: ACTIONS, markdown: true, origin: varying() };
    const ON = { ...OPTIONS, fetchHtmlForActions: true };
    const BY_ACCEPT = { ...ON, markdownByAccept: true };

    /** One request went out, with this Accept and everything else as always. */
    function assertSent(fetch, accept, label, { path = PAGE, ...options } = {}) {
      assert.equal(fetch.calls.length, 1, label);
      const [call] = fetch.calls;
      assert.equal(call.headers.accept, accept, label);
      assert.equal(call.headers["accept-language"], "de", label);
      assert.equal(call.headers["accept-encoding"], "identity", label);
      assertCleanOriginFetch(call, { expectedUrl: BACKEND + path, ...options });
    }
    const from = (accept, { headers, ...options } = {}) => ask(accept, { ...options, headers: { "accept-language": "de", ...headers } });

    test("configuration: a boolean, exactly \"true\" from the environment, and nothing without actions", () => {
      const validate = (options) => validateLambdaUrlConfig({ originBaseUrl: BACKEND, paths: CONFIG.paths, ...options }).fetchHtmlForActions;
      assert.equal(validate({}), false);
      assert.equal(validate({ siteOrigin: PUBLIC, actions: ACTIONS }), false);
      assert.equal(validate({ siteOrigin: PUBLIC, actions: ACTIONS, fetchHtmlForActions: true }), true);
      for (const actions of [undefined, []]) assert.equal(validate({ actions, fetchHtmlForActions: true }), false, "and no siteOrigin is needed");
      assert.throws(() => validate({ actions: ACTIONS, fetchHtmlForActions: true }), { name: "TypeError", message: "siteOrigin is required when actions are configured" });
      for (const bad of ["true", 1, null]) {
        for (const actions of [undefined, ACTIONS]) {
          assert.throws(() => validate({ siteOrigin: PUBLIC, actions, fetchHtmlForActions: bad }), { name: "TypeError", message: "fetchHtmlForActions must be a boolean" });
        }
      }
      assert.equal(configFromEnv({}).fetchHtmlForActions, false);
      assert.equal(configFromEnv({ MARQUE_FETCH_HTML_FOR_ACTIONS: "true" }).fetchHtmlForActions, true);
      for (const value of ["", "false", "TRUE", "1", " true"]) assert.equal(configFromEnv({ MARQUE_FETCH_HTML_FOR_ACTIONS: value }).fetchHtmlForActions, false, JSON.stringify(value));
    });

    test("off by default, and without actions: the viewer's Accept goes out, and the origin's own Markdown comes back", async () => {
      const fromEnv = (value) => ({ fetchHtmlForActions: configFromEnv({ MARQUE_FETCH_HTML_FOR_ACTIONS: value }).fetchHtmlForActions });
      for (const change of [
        {}, { fetchHtmlForActions: undefined }, { fetchHtmlForActions: false }, ...["", "false", "TRUE", "1", " true"].map(fromEnv),
        { fetchHtmlForActions: true, actions: undefined }, { fetchHtmlForActions: true, actions: [] },
        { fetchHtmlForActions: true, actions: undefined, siteOrigin: undefined, markdown: false },
      ]) {
        const label = JSON.stringify(change);
        const { res, fetch } = await runRecorded(from(PREFERS_MARKDOWN), { ...OPTIONS, ...change });
        assertSent(fetch, PREFERS_MARKDOWN, label);
        assert.deepEqual([res.statusCode, res.headers["content-type"], res.body], [200, MARKDOWN_TYPE, OWN_MARKDOWN], label);
        assertPrivateFallback(res, label);
      }
    });

    test("on: the origin is asked for HTML, and the reader gets the action in the format its own Accept chose", async () => {
      const spoofed = { host: "evil.example", "x-forwarded-host": "evil.example", forwarded: "host=evil.example" };
      const env = { fetchHtmlForActions: configFromEnv({ MARQUE_FETCH_HTML_FOR_ACTIONS: "true" }).fetchHtmlForActions };
      const readers = READER_USER_AGENTS.map((userAgent) => [userAgent, ON]);
      const cases = [...readers, [READER_USER_AGENTS[0], { ...OPTIONS, ...env }]].flatMap(([userAgent, options]) => [
        [PREFERS_MARKDOWN, userAgent, options, true], ["TEXT/MARKDOWN", userAgent, options, true], [HTML_FIRST, userAgent, options, false],
        [PREFERS_MARKDOWN, userAgent, { ...options, markdown: false }, false],
      ]);
      for (const [accept, userAgent, options, isMarkdown] of [...cases, ["text/markdown", FETCHER, BY_ACCEPT, true], [PREFERS_MARKDOWN, FETCHER, BY_ACCEPT, true]]) {
        const label = `${userAgent}, ${accept}, markdown: ${options.markdown}`;
        const { res, fetch, core } = await runRecorded(from(accept, { userAgent, headers: spoofed }), options);
        assertSent(fetch, "text/html", label);
        for (const seen of [...core.calls.shouldOptimize, ...core.calls.optimize]) assert.equal(seen.headers.accept, accept, `${label}: core sees the viewer's own Accept`);
        assert.equal(core.calls.optimize.length, 1, label);
        assert.equal(core.calls.optimize[0].options.url, PUBLIC + PAGE, label);
        assert.deepEqual([res.statusCode, res.headers["content-type"]], [200, isMarkdown ? MARKDOWN_TYPE : "text/html; charset=utf-8"], label);
        if (isMarkdown) assertAction(parseMarkdownActions(res.body), label);
        else assertHtmlAction(res.body, label);
        assertPrivateFallback(res, label);
        assert.doesNotMatch(JSON.stringify(res), /backend\.internal|tenant-7|lambda-url|evil\.example/, label);
      }
    });

    test("on: an Accept that does not name Markdown goes out as it is", async () => {
      for (const accept of ["text/html", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8"]) {
        const { res, fetch } = await runRecorded(from(accept), ON);
        assertSent(fetch, accept, accept);
        assertHtmlAction(res.body, accept);
      }
    });

    test("on: a signed request keeps its Accept, even when it is eligible", async () => {
      for (const name of ["signature", "signature-input", "signature-agent"]) {
        for (const [userAgent, options] of [[READER_USER_AGENTS[0], ON], [READER_USER_AGENTS[0], BY_ACCEPT], [FETCHER, BY_ACCEPT]]) {
          for (const forceEligible of [false, true]) { // whatever core thinks of the signature
            const label = `${name}, ${userAgent}, forced: ${forceEligible}`;
            const { res, fetch, core } = await runRecorded(from(PREFERS_MARKDOWN, { userAgent, headers: { [name]: "sig1" } }), { ...options, core: recordedCore({ forceEligible }) });
            assert.equal(core.calls.shouldOptimize.length, 1, `${label}: the adapter's own gates let it through`);
            assertSent(fetch, PREFERS_MARKDOWN, label);
            assert.equal(res.body, OWN_MARKDOWN, label);
          }
        }
      }
    });

    test("on: every request that is not eligible, or whose page has no action, keeps its Accept", async () => {
      const DATE = "Tue, 01 Dec 2026 09:00:00 GMT";
      const conditional = { "if-match": '"v1"', "if-none-match": '"v1"', "if-modified-since": DATE, "if-unmodified-since": DATE };
      assert.deepEqual(Object.keys(conditional), [...CONDITIONAL_REQUEST_HEADERS]);
      const withHeader = (headers) => [JSON.stringify(headers), { headers }];
      const cases = [
        ...Object.entries(conditional).map(([name, value]) => withHeader({ [name]: value })),
        ...["cookie", "proxy-authorization", "poppy-session", VIEWER_CREDENTIALS_SIGNAL_HEADER].map((name) => withHeader({ [name]: "a=b" })),
        ...NON_CREDENTIAL_BYPASS_HEADERS.map((name) => withHeader({ [name]: "1" })),
        withHeader({ "cache-control": "no-transform" }), withHeader({ "cache-control": 'ext="unclosed' }),
        ["cookies[]", { cookies: ["session=1"] }],
        ["query string", { rawQueryString: "sku=desk" }],
        ["HEAD", { method: "HEAD" }],
        ["observe", { variant: OBSERVE_VARIANT }],
        ["no variant", { variant: null }],
        ["a page without an action", { rawPath: PLAIN_PAGE }],
      ];
      assert.ok(NON_CREDENTIAL_BYPASS_HEADERS.includes("rsc"));
      const browsersAndCrawlers = [...NON_READER_USER_AGENTS, "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)"].map((userAgent) => [userAgent, { userAgent }]);
      for (const [options, more] of [[ON, browsersAndCrawlers], [BY_ACCEPT, cases.map(([label, change]) => [`${label}, by Accept`, { ...change, userAgent: FETCHER }])]]) {
        for (const [label, change] of [...cases, ...more]) {
          const { res, fetch } = await runRecorded(from(PREFERS_MARKDOWN, change), options);
          const { rawPath = PAGE, rawQueryString } = change;
          assertSent(fetch, PREFERS_MARKDOWN, label, { path: rawPath + (rawQueryString ? `?${rawQueryString}` : ""), allowConditional: true });
          assert.equal(res.body, change.method === "HEAD" ? "" : OWN_MARKDOWN, label);
          assertPrivateFallback(res, label);
        }
      }
    });

    test("on: HTML that cannot be rewritten is served as it is, private and without the action", async () => {
      const SHELL = '<!doctype html><html><head><title>App</title><style>.a{}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
      for (const [label, response] of Object.entries({
        private: { body: PAGE_HTML, headers: { "cache-control": "private" } },
        "sets a cookie": { body: PAGE_HTML, setCookies: ["session=abc; Path=/"] },
        "a JavaScript shell": { body: SHELL },
      })) {
        for (const [userAgent, options] of [[READER_USER_AGENTS[0], ON], [READER_USER_AGENTS[0], { ...ON, markdown: false }], [FETCHER, BY_ACCEPT]]) {
          const { res, fetch } = await runRecorded(from(PREFERS_MARKDOWN, { userAgent }), { ...options, origin: varying(() => createOriginResponse(response)) });
          assertSent(fetch, "text/html", label);
          assert.deepEqual([res.statusCode, res.headers["content-type"], res.body], [200, "text/html; charset=utf-8", response.body], label);
          assertPrivateFallback(res, label);
          assert.doesNotMatch(res.body, MENTIONS_ACTION, label);
        }
      }
    });
  });

  describe("action exposures: marque.action.v1", () => {
    const ALIAS = "check_stock";
    const IDS = { [ENDPOINT]: ALIAS };
    const READER = READER_USER_AGENTS.find((userAgent) => userAgent.includes("Claude-User"));
    const QUEUE = { queueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/marque" };
    const TOPIC = { transport: "sns", topicArn: "arn:aws:sns:us-east-1:123456789012:marque" };
    const never = () => new Promise(() => {});
    const isAction = ({ schema }) => schema === ACTION_EVENT_SCHEMA;
    const OPTIONS = { ...CONFIG, actions: ACTIONS };

    /**
     * Run one request with every destination on, and check that all of them got the same valid events.
     * `now` moves on a minute for every reading, so equal timestamps are shared, not lucky.
     */
    async function observe(event, { analytics, durableAnalytics, ...options } = {}) {
      const [events, lines, bodies, diagnostics] = [[], [], [], []];
      let clock = Date.parse("2026-12-21T17:51:16Z");
      const send = async (params) => { bodies.push(params.MessageBody ?? params.Message); return { MessageId: "m-1" }; };
      const { res, core } = await runRecorded(event, {
        ...OPTIONS, actionIds: IDS, ...options, writeLine: (line) => { lines.push(line); },
        analytics: { onEvent: (e) => { events.push(e); }, jsonLog: true, now: () => { clock += 60_000; return clock; }, ...analytics },
        durableAnalytics: { ...QUEUE, sendMessage: send, publish: send, onResult: (r) => { diagnostics.push(r); }, ...durableAnalytics },
      });
      for (const e of events) assert.deepEqual(validateAnalyticsEvent(e), { ok: true });
      assert.deepEqual(lines, events.map((e) => JSON.stringify(e)), "one line for each event");
      assert.deepEqual(bodies.map((body) => parseQueueEnvelope(body).envelope.event), events, "one message for each event");
      assert.deepEqual(diagnostics.map(({ ok }) => ok), events.map(() => true), "one diagnostic for each event");
      return { res, core, events, actions: events.filter(isAction), others: events.filter((e) => !isAction(e)) };
    }

    const exposure = (over) => ({
      schema: ACTION_EVENT_SCHEMA, ts: "2026-12-21T17:52:16Z", environment: "production", adapter: "aws", page: PAGE, action: ALIAS,
      stage: "exposure", reader: "Claude-User", format: "html", outcome: null, ...over,
    });

    /** A stand-in for core.optimize() that reports `deliveries` and then does `finish`. */
    const coreThat = (deliveries, finish) => {
      const core = recordedCore();
      return Object.assign(core, {
        async optimize(request, response, paths, options) {
          core.calls.optimize.push({ options });
          for (const delivery of deliveries) options.onActionDelivery?.(delivery);
          return finish(response, options);
        },
      });
    };
    const rewrite = (body = "<p>Short.</p>") => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "User-Agent" } });
    const DELIVERY = { endpoint: ENDPOINT, format: "html" };

    test("off without all of actions, analytics and a valid alias: core's options and every other event stay the same", async () => {
      const withEnvIds = (env) => configFromEnv({ MARQUE_ACTION_IDS: JSON.stringify(IDS), ...env }).analyticsEnv;
      const onEvent = (events) => (e) => { events.push(e); };
      for (const [label, make] of Object.entries({
        "no aliases": (events) => ({ analytics: onEvent(events) }),
        "the template's default": (events) => ({ analytics: onEvent(events), analyticsEnv: configFromEnv({ MARQUE_ACTION_IDS: "{}" }).analyticsEnv }),
        "an empty variable": (events) => ({ analytics: onEvent(events), analyticsEnv: configFromEnv({ MARQUE_ACTION_IDS: "" }).analyticsEnv }),
        "an empty object over the variable": (events) => ({ analytics: onEvent(events), actionIds: {}, analyticsEnv: withEnvIds() }),
        "no analytics": () => ({ actionIds: IDS }),
        "only the variable": () => ({ analyticsEnv: withEnvIds() }),
        "analytics turned off": () => ({ analyticsEnv: withEnvIds({ MARQUE_ANALYTICS_ENABLED: "false", MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_DURABLE_MODE: "sqs" }) }),
        "options without a destination": () => ({ analytics: {}, actionIds: IDS }),
        "no actions": (events) => ({ analytics: onEvent(events), actionIds: IDS, actions: undefined }),
      })) {
        const events = [];
        const lines = [];
        const { core } = await runRecorded(ask("text/html"), { ...OPTIONS, ...make(events), writeLine: (line) => { lines.push(line); } });
        assert.ok(!("onActionDelivery" in core.calls.optimize[0].options), label);
        assert.deepEqual([events.filter(isAction), lines], [[], []], label);
        if (label !== "options without a destination") assert.equal(events.length, make([]).analytics ? 1 : 0, label);
      }
    });

    test("invalid aliases never throw, and valid own ones beside them still count", async () => {
      const throwing = Object.defineProperty({ ...IDS }, "/api/other", { enumerable: true, get() { throw new Error("CANARY"); } });
      const hostile = new Proxy({}, { ownKeys() { throw new Error("CANARY"); } });
      const withJunk = JSON.parse(`{"__proto__":"evil","constructor":"evil","toString":"evil","${ENDPOINT}":"${ALIAS}","/api/x?y=1":"evil","api/z":"evil","/api/b":"Not Safe","/api/c":7}`);
      const bad = [null, [], "x", 7, true, () => {}, [[ENDPOINT, ALIAS]], hostile, Object.create(IDS), { [ENDPOINT]: "Not Safe" }, { [ENDPOINT]: "" }, { [ENDPOINT]: null }, { [`${ENDPOINT}?sku=1`]: ALIAS }, { [`${PUBLIC}${ENDPOINT}`]: ALIAS }];
      for (const [values, expected] of [[bad, []], [[withJunk, throwing, new Map([...Object.entries(IDS), ["/api/b", {}]])], [ALIAS]]]) {
        for (const value of values) {
          for (const options of [{ actionIds: value }, { actionIds: undefined, analytics: { actionIds: value } }, { actionIds: undefined, analyticsEnv: { actionIds: value } }]) {
            if (Array.isArray(value) && value.length && options.analyticsEnv) continue; // entries, which is what configFromEnv() gives
            const { res, actions, others } = await observe(ask("text/html"), options);
            assertHtmlAction(res.body);
            assert.deepEqual(actions.map(({ action }) => action), expected);
            assert.equal(others.length, 1);
          }
        }
      }
      for (const json of ["", "{", "null", "[]", "7", '"x"', `["${ENDPOINT}"]`, `{"${ENDPOINT}":"Not Safe"}`, '{"__proto__":{"/api/availability":"evil"}}']) {
        assert.deepEqual(configFromEnv({ MARQUE_ACTION_IDS: json }).analyticsEnv.actionIds, [], json);
      }
      assert.deepEqual(configFromEnv({ MARQUE_ACTION_IDS: JSON.stringify(withJunk) }).analyticsEnv.actionIds, [[ENDPOINT, ALIAS]]);
    });

    test("where aliases come from: the option replaces everything, and else the variable wins over analytics.actionIds", async () => {
      const analyticsEnv = configFromEnv({ MARQUE_ACTION_IDS: `{"${ENDPOINT}":"from_env"}` }).analyticsEnv;
      const analytics = { actionIds: { [ENDPOINT]: "from_analytics" } };
      for (const [options, expected] of [
        [{ actionIds: { [ENDPOINT]: "own" }, analytics, analyticsEnv }, ["own"]], [{ actionIds: {}, analytics, analyticsEnv }, []], [{ actionIds: null, analytics, analyticsEnv }, []],
        [{ actionIds: undefined, analytics, analyticsEnv }, ["from_env"]], [{ actionIds: undefined, analytics }, ["from_analytics"]], [{ actionIds: undefined, analyticsEnv }, ["from_env"]],
      ]) assert.deepEqual((await observe(ask("text/html"), options)).actions.map(({ action }) => action), expected);
    });

    test("a named reader: one exposure in the format served, beside the unchanged response event, wherever events go", async () => {
      const spoofed = { host: "CANARY.example", referer: "https://CANARY.example/", "x-forwarded-for": "203.0.113.9" };
      const own = { markdown: true, origin: varying(), fetchHtmlForActions: true };
      for (const [accept, options, format] of [
        ["text/html", {}, "html"], ["text/markdown", { markdown: true }, "markdown"], ["text/html", { markdown: true, metrics: true, observeAgents: true }, "html"],
        [PREFERS_MARKDOWN, own, "markdown"], [PREFERS_MARKDOWN, { ...own, markdown: false }, "html"], ["text/html", { durableAnalytics: TOPIC }, "html"],
      ]) {
        const label = `${accept}, ${JSON.stringify(Object.keys(options))}`;
        const analytics = { pageAliases: { [PAGE]: "catalog" }, environment: "test" };
        const event = ask(accept, { userAgent: READER, headers: spoofed });
        const { res, actions, others, events } = await observe(event, { ...options, analytics });
        const baseline = await observe(event, { ...options, analytics, actionIds: undefined });
        assert.deepEqual(res, baseline.res, label);
        const comparable = (list) => list.map((e) => ({ ...e, metrics: e.metrics && { ...e.metrics, processingUs: null } }));
        assert.deepEqual(comparable(others), comparable(baseline.events), label);
        assert.equal(others[0].schema, "marque.response.v1", label);
        assert.deepEqual(actions, [exposure({ page: "catalog", environment: "test", format })], label);
        assert.deepEqual(Object.keys(actions[0]), [...ACTION_EVENT_KEYS], label);
        assert.equal(actions[0].ts, others[0].ts, label);
        assert.doesNotMatch(JSON.stringify(events), /CANARY|\/api\/|availability|https?:|sku|store|203\.0|Mozilla/, label);
      }
      // A sink for this schema alone.
      const only = [];
      await runRecorded(ask("text/html"), { ...OPTIONS, actionIds: IDS, analytics: { sinks: [createActionEventSink((e) => { only.push(e); })] } });
      assert.deepEqual(only.map(({ schema }) => schema), [ACTION_EVENT_SCHEMA]);
    });

    test("a client served by Accept has no reader, and is counted without any other event", async () => {
      const event = ask("text/markdown", { userAgent: FETCHER });
      const options = { markdown: true, markdownByAccept: true };
      const { actions, others } = await observe(event, options);
      assert.deepEqual([actions, others], [[exposure({ reader: null, format: "markdown" })], []]);
      const observed = await observe(event, { ...options, observeAgents: true });
      assert.deepEqual([observed.actions, observed.others.map(({ schema }) => schema)], [[exposure({ reader: null, format: "markdown" })], ["marque.agent_observation.v1"]]);
      // Each destination alone is enough, the queue included.
      const got = { callback: [], line: [], queue: [] };
      for (const alone of [
        { analytics: (e) => { got.callback.push(e); } }, { analytics: { jsonLog: true }, writeLine: (line) => { got.line.push(JSON.parse(line)); } },
        { durableAnalytics: { ...QUEUE, sendMessage: async ({ MessageBody }) => { got.queue.push(parseQueueEnvelope(MessageBody).envelope.event); return { MessageId: "1" }; } } },
      ]) assertAction(parseMarkdownActions((await runRecorded(event, { ...OPTIONS, ...options, actionIds: IDS, ...alone })).res.body), "Markdown");
      for (const [name, events] of Object.entries(got)) {
        assert.equal(events.length, 1, name);
        assert.deepEqual({ ...events[0], ts: null }, exposure({ reader: null, format: "markdown", ts: null }), name);
      }
    });

    test("internal subrequests are not counted, and a broken predicate hides nothing", async () => {
      const event = ask("text/markdown", { userAgent: FETCHER, headers: { "x-internal": "1" } });
      const options = { markdown: true, markdownByAccept: true };
      for (const [analytics, count] of [
        [{ internalHeaders: ["x-internal"] }, 0], [{ isInternalSubrequest: () => true }, 0], [{ isInternalSubrequest: () => false }, 1],
        [{ isInternalSubrequest: () => { throw new Error("CANARY"); } }, 1], [{ isInternalSubrequest: async () => { throw new Error("CANARY"); } }, 1],
      ]) {
        assert.equal((await observe(event, { ...options, analytics })).events.length, count);
        assert.equal((await observe(ask("text/html"), { analytics })).events.length, count === 0 && analytics.internalHeaders ? 2 : count * 2);
      }
    });

    test("several actions: one event for each with an alias, in configured order, all with one timestamp", async () => {
      const actionsFor = (names) => names.map((name) => ({ ...ACTION, title: `Check ${name}`, endpoint: `/api/${name}`, fields: [{ name: "in_stock", label: "In stock", type: "checkbox" }] }));
      const names = ["stock", "price", "secret", "hours"];
      const options = { actions: actionsFor(names), actionIds: { "/api/hours": "opening_hours", "/api/stock": "check_stock", "/api/price": "check_price", "/api/unused": "unused" } };
      const roomy = PAGE_HTML.replace("<style>", `<style>${".pad{margin:0 auto}".repeat(300)}`);
      for (const [event, extra, count] of [[ask("text/html"), {}, 1], [ask("text/markdown", { userAgent: FETCHER }), { markdown: true, markdownByAccept: true }, 0]]) {
        const { res, actions, others, events } = await observe(event, { ...options, ...extra, origin: serves(roomy) });
        for (const name of names) assert.ok(res.body.includes(`/api/${name}`), `fixture sanity: ${name}`);
        assert.deepEqual(actions.map(({ action }) => action), ["check_stock", "check_price", "opening_hours"]);
        assert.equal(others.length, count);
        assert.equal(new Set(events.map(({ ts }) => ts)).size, 1);
        assert.doesNotMatch(JSON.stringify(events), /secret|\/api\//);
      }
    });

    test("a core that repeats itself or reports nonsense: each endpoint once, eight at most, and the page is served", async () => {
      const endpoints = Array.from({ length: 12 }, (_, i) => `/api/a${i}`);
      const deliveries = [undefined, null, {}, { endpoint: 7, format: "html" }, ...endpoints.flatMap((endpoint) => [{ endpoint, format: "html" }, { endpoint, format: "markdown" }])];
      const { res, actions } = await observe(ask("text/html"), { core: coreThat(deliveries, () => rewrite()), actionIds: Object.fromEntries(endpoints.map((endpoint, i) => [endpoint, `a${i}`])) });
      assert.equal(res.body, "<p>Short.</p>");
      assert.deepEqual(actions.map(({ action, format }) => [action, format]), endpoints.slice(0, 8).map((_, i) => [`a${i}`, "html"]));
      const invalid = await observe(ask("text/html"), { core: coreThat([{ endpoint: ENDPOINT, format: "pdf" }], () => rewrite()) });
      assert.deepEqual([invalid.res.statusCode, invalid.actions, invalid.others.length], [200, [], 1]);
    });

    test("nothing is counted when the page served has no added action", async () => {
      const NATIVE = PAGE_HTML.replace("</main>", `<form action="${ENDPOINT}" method="get"><label>Product <input type="number" name="sku" min="1" max="9" required></label><button>Go</button></form></main>`);
      for (const [label, event, change] of [
        ["no room", ask("text/html"), { origin: serves(SMALL_HTML) }], ["the page's own form", ask("text/html"), { origin: serves(NATIVE) }],
        ["another page", ask("text/html", { rawPath: PLAIN_PAGE })], ["query string", ask("text/html", { rawQueryString: "sku=desk" })],
        ["browser", ask("text/html", { userAgent: NON_READER_USER_AGENTS[0] })],
        ["crawler", ask("text/markdown", { userAgent: "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)" })],
        ["observe", ask("text/html", { variant: OBSERVE_VARIANT })], ["cookie", ask("text/html", { headers: { cookie: "a=b" } })],
        ["conditional", ask("text/html", { headers: { "if-none-match": '"v1"' } })],
        ["private", ask("text/html"), { origin: () => createOriginResponse({ body: PAGE_HTML, headers: { "cache-control": "private" } }) }],
        ["5xx", ask("text/html"), { origin: "server-error" }], ["fetch failure", ask("text/html"), { origin: () => new Error("down") }],
      ]) {
        const { actions } = await observe(event, { markdown: true, markdownByAccept: true, observeAgents: true, ...change });
        assert.deepEqual(actions, [], label);
      }
    });

    test("nothing is counted when core reported a delivery but its page was not served", async () => {
      const late = [];
      for (const [label, finish, change, status, reason] of [
        ["throws", () => { throw new Error("CANARY"); }, {}, 200, "runtime_error"],
        ["returns the original", (response) => response, {}, 200, "not_optimized"],
        ["returns something else", () => new Response("x"), {}, 200, "not_optimized"],
        ["times out", (_, options) => { late.push(options.onActionDelivery); return never(); }, { timeoutMs: 30 }, 504, "upstream_timeout"],
        ["body never ends", () => rewrite(new ReadableStream({ pull: never })), { timeoutMs: 30 }, 504, "upstream_timeout"],
        ["body fails", () => rewrite(new ReadableStream({ start(controller) { controller.error(new Error("CANARY")); } })), {}, 502, "upstream_error"],
        ["over maxResponseBytes", () => rewrite("x".repeat(9000)), { maxResponseBytes: 8000 }, 502, "too_large"],
        ["over the envelope limit", () => rewrite('"'.repeat(3_200_000)), {}, 502, "too_large"],
      ]) {
        const { res, actions, others } = await observe(ask("text/html"), { core: coreThat([DELIVERY], finish), ...change });
        assert.equal(res.statusCode, status, label);
        assert.deepEqual([actions, others.map((e) => e.reason)], [[], [reason]], label);
      }
      for (const report of late) assert.doesNotThrow(() => report(DELIVERY));
      const { actions } = await observe(ask("text/html"), { core: coreThat([DELIVERY], () => rewrite()) });
      assert.equal(actions.length, 1, "control: the same report counts once its page is served");
    });

    test("a broken destination changes no byte of the page", async () => {
      const { res: expected } = await runRecorded(ask("text/html"), OPTIONS);
      for (const broken of [
        { analytics: () => { throw new Error("CANARY"); } }, { analytics: async () => { throw new Error("CANARY"); } }, { analytics: { jsonLog: true }, writeLine: () => { throw new Error("CANARY"); } },
        { durableAnalytics: { ...QUEUE, sendMessage: async () => { throw new Error("CANARY"); } } }, { durableAnalytics: { queueUrl: "http://CANARY.example/q" } },
      ]) assert.deepEqual((await runRecorded(ask("text/html"), { ...OPTIONS, actionIds: IDS, ...broken })).res, expected);
    });

    test("one wait for all of a request's events, however many there are", { timeout: 30_000 }, async () => {
      const endpoints = Array.from({ length: 8 }, (_, i) => `/api/a${i}`);
      const core = () => coreThat(endpoints.map((endpoint) => ({ endpoint, format: "html" })), () => rewrite());
      const timed = async (durable, context) => {
        const diagnostics = [];
        let sends = 0;
        const { handler } = setup({
          ...OPTIONS, core: core(), actionIds: Object.fromEntries(endpoints.map((endpoint, i) => [endpoint, `a${i}`])),
          durableAnalytics: { ...QUEUE, sendMessage: () => { sends++; return never(); }, onResult: (r) => { diagnostics.push(r); }, ...durable },
        });
        const startedAt = performance.now();
        assert.equal((await handler(ask("text/html"), context)).statusCode, 200);
        const elapsedMs = performance.now() - startedAt;
        assert.deepEqual(diagnostics.map(({ ok, reason }) => [ok, reason]), Array(9).fill([false, "queue_timeout"]), "one diagnostic for each event");
        return { elapsedMs, sends };
      };
      await timed({ enqueueTimeoutMs: 1000 }); // load the queue modules
      const { elapsedMs, sends } = await timed({ enqueueTimeoutMs: 400 }, { getRemainingTimeInMillis: () => 9000 });
      assert.equal(sends, 9, "all of them start at once");
      assert.ok(elapsedMs >= 390 && elapsedMs < 1600, `${elapsedMs} ms, not 9 x 400`);
      const tight = await timed({ enqueueTimeoutMs: 5000 }, { getRemainingTimeInMillis: () => 450 });
      assert.ok(tight.elapsedMs < 2500, `${tight.elapsedMs} ms: only what is left above minRemainingMs`);
      assert.equal((await timed({ enqueueTimeoutMs: 5000 }, { getRemainingTimeInMillis: () => 250 })).sends, 0);
      // One event that fails does not take the others with it.
      const results = [];
      let count = 0;
      await run(ask("text/html"), {
        ...OPTIONS, core: core(), actionIds: { "/api/a0": "a0", "/api/a1": "a1" },
        durableAnalytics: { ...QUEUE, sendMessage: async () => { if (++count === 2) throw new Error("CANARY"); return { MessageId: "m" }; }, onResult: (r) => { results.push(r.ok); } },
      });
      assert.deepEqual(results, [true, false, true]);
      // A setting that cannot work is reported for each event.
      const misconfigured = [];
      await run(ask("text/html"), { ...OPTIONS, core: core(), actionIds: { "/api/a0": "a0" }, durableAnalytics: { queueUrl: "http://CANARY.example/q", onResult: (r) => { misconfigured.push(r.reason); } } });
      assert.deepEqual(misconfigured, ["queue_misconfigured", "queue_misconfigured"]);
    });
  });
});

// ---------------------------------------------------------------------------
// Opt-in: observeAgents and markdownByAccept
// ---------------------------------------------------------------------------

describe("observeAgents and markdownByAccept", () => {
  const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
  const AGENT = "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling)";
  const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
  const UNNAMED = ["curl/8.7.1", CHROME];
  const CLAUDE_USER = READER_USER_AGENTS.find((userAgent) => userAgent.includes("Claude-User"));
  const send = (userAgent, { accept = "text/markdown", variant = "reader", headers, ...options } = {}) =>
    createOacSignedEvent({ userAgent, variant, ...options, headers: { accept, ...headers } });
  const byAccept = { markdown: true, markdownByAccept: true };

  /**
   * Core's side of the contract, whatever this checkout's core supports: only with both options does a
   * client that is not a named reader qualify, and it gets Markdown or the original, never compact HTML.
   */
  const acceptCore = ({ declines = false } = {}) => {
    const spy = spyCore({
      async optimize(request, response, paths, options) {
        if (defaultCore.isReader(request.headers.get("user-agent"))) return defaultCore.optimize(request, response, paths, options);
        if (options.markdownByAccept !== true || declines) return response;
        return new Response("# Pricing\n", { headers: { "content-type": MARKDOWN_TYPE, "cache-control": "private, no-store", vary: "User-Agent, Accept" } });
      },
    });
    const { shouldOptimize } = spy;
    spy.shouldOptimize = (request, paths, ...rest) => shouldOptimize(request, paths, ...rest) ||
      (rest[0]?.markdown === true && rest[0].markdownByAccept === true && request.headers.get("accept") === "text/markdown");
    return spy;
  };

  test("configuration: two independent booleans, off by default, exact strings from the environment", () => {
    const base = { originBaseUrl: DEFAULT_ORIGIN_BASE_URL, paths: DEFAULT_PUBLIC_PATHS };
    const pick = ({ observeAgents, markdownByAccept }) => [observeAgents, markdownByAccept];
    const validate = (options) => pick(validateLambdaUrlConfig({ ...base, ...options }));
    assert.deepEqual(validate({}), [false, false]);
    assert.deepEqual(validate({ observeAgents: true }), [true, false]);
    assert.deepEqual(validate({ ...byAccept, siteOrigin: SITE_ORIGIN }), [false, true]);
    // Without markdown it does nothing, and it does not ask for a siteOrigin either.
    assert.deepEqual(validate({ markdownByAccept: true }), [false, false]);
    for (const bad of ["true", 1, null]) {
      for (const name of ["observeAgents", "markdownByAccept"]) assert.throws(() => validate({ [name]: bad }), { name: "TypeError", message: `${name} must be a boolean` });
    }
    assert.deepEqual(pick(configFromEnv({})), [false, false]);
    assert.deepEqual(pick(configFromEnv({ MARQUE_OBSERVE_AGENTS: "true" })), [true, false]);
    assert.deepEqual(pick(configFromEnv({ MARQUE_MARKDOWN_BY_ACCEPT: "true" })), [false, true]);
    for (const value of ["", "false", "TRUE", "1", " true"]) assert.deepEqual(pick(configFromEnv({ MARQUE_OBSERVE_AGENTS: value, MARQUE_MARKDOWN_BY_ACCEPT: value })), [false, false], value);
  });

  test("off by default: core is asked exactly as before, and other clients get the original", async () => {
    for (const options of [{}, { markdown: true }, { markdownByAccept: true }, { observeAgents: true }, { observeAgents: true, markdown: true }]) {
      const reader = await run(send(READER_USER_AGENTS[0]), { ...options, core: acceptCore() });
      assert.deepEqual(reader.core.calls.shouldOptimize.map((call) => call.rest), [[]]);
      assert.deepEqual(reader.core.calls.optimize.map((call) => call.options), [{ maxBytes: DEFAULT_MAX_BYTES, ...(options.markdown ? { markdown: true } : {}) }]);
      for (const userAgent of UNNAMED) {
        const { res, core } = await run(send(userAgent), { ...options, core: acceptCore() });
        assertUnoptimized(res);
        assertPrivateFallback(res);
        assert.equal(core.calls.optimize.length, 0);
      }
    }
  });

  test("markdownByAccept: a client core accepts gets Markdown, or the original when core declines", async () => {
    const options = { markdown: true, markdownByAccept: true };
    for (const userAgent of UNNAMED) {
      const { res, core, fetch } = await run(send(userAgent), { ...byAccept, core: acceptCore() });
      assert.deepEqual([res.headers["content-type"], res.headers["cache-control"], res.headers.vary, res.body], [MARKDOWN_TYPE, "private, no-store", "User-Agent, Accept", "# Pricing\n"]);
      assert.deepEqual(core.calls.shouldOptimize.map((call) => call.rest), [[options]]);
      assert.deepEqual(core.calls.optimize[0].options, { maxBytes: DEFAULT_MAX_BYTES, ...options });
      assert.equal(core.calls.optimize[0].url, `${SITE_ORIGIN}/pricing`);
      assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });

      const declined = await run(send(userAgent), { ...byAccept, core: acceptCore({ declines: true }) });
      assertUnoptimized(declined.res);
      assertPrivateFallback(declined.res);
      assert.match(declined.res.headers["content-type"], /^text\/html/);
    }
    for (const accept of ["text/html", "*/*"]) {
      const { res, core } = await run(send(CHROME, { accept }), { ...byAccept, core: acceptCore() });
      assertUnoptimized(res);
      assert.equal(core.calls.optimize.length, 0);
    }
  });

  test("markdownByAccept leaves named readers as they were", async () => {
    for (const userAgent of READER_USER_AGENTS) {
      for (const accept of ["text/html", "text/markdown", "*/*"]) {
        const want = await run(send(userAgent, { accept }), { markdown: true });
        const { res } = await run(send(userAgent, { accept }), byAccept);
        assert.deepEqual(res, want.res);
      }
    }
  });

  test("the adapter's own gates hold before core is asked, for every kind of client", async () => {
    const unsafe = [
      { method: "HEAD" }, { rawQueryString: "a=1" }, { cookies: ["session=a"] },
      ...["cookie", "proxy-authorization", "poppy-session", "range", "rsc", "if-none-match", "if-match", "if-modified-since", "if-unmodified-since"].map((name) => ({ headers: { [name]: "1" } })),
      { headers: { "cache-control": "no-transform" } }, { headers: { "cache-control": 'x="' } },
      ...["origin", "observe", "READER", "", null].map((variant) => ({ variant })),
    ];
    for (const change of unsafe) {
      for (const userAgent of [READER_USER_AGENTS[0], ...UNNAMED]) {
        const { res, core } = await run(send(userAgent, change), { ...byAccept, observeAgents: true, core: spyCore({ forceEligible: true }) });
        if (change.method !== "HEAD") assertUnoptimized(res);
        assertPrivateFallback(res);
        assert.deepEqual([core.calls.shouldOptimize.length, core.calls.optimize.length], [0, 0], JSON.stringify(change));
      }
    }
  });

  test("observe: always the origin's own page, byte for byte, and never shared-cacheable", async () => {
    const shared = () => createOriginResponse({ headers: { "cache-control": "public, max-age=60", "cdn-cache-control": "max-age=60", "surrogate-control": "max-age=60", expires: "Thu, 31 Dec 2026 00:00:00 GMT", age: "5" } });
    for (const options of [{}, { observeAgents: true }, { observeAgents: true, ...byAccept }]) {
      for (const userAgent of [AGENT, CHROME, READER_USER_AGENTS[0]]) {
        for (const [event, auth] of [
          [send(userAgent, { variant: "observe" }), {}],
          [createDirectViewerEvent({ userAgent, headers: { accept: "text/markdown", [VARIANT_HEADER]: "observe" } }), { requireServiceAuth: false }],
        ]) {
          const { res, core, fetch } = await run(event, { ...options, ...auth, origin: shared, core: spyCore({ forceEligible: true }) });
          assertUnoptimized(res);
          assertPrivateFallback(res, "observe");
          assert.equal(core.calls.optimize.length, 0);
          assert.equal(fetch.calls[0].headers.accept, "text/markdown");
          assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
        }
      }
    }
  });

  test("getAgentEvidence: core gets only its evidence keys, asked once for each request", async () => {
    const evidence = { host: { verified: true, family: "MistralAI-User" }, clientIp: "203.0.113.7", ipRanges: {}, verifiedSignature: { verified: false } };
    const seen = [];
    const hook = (request) => { seen.push(request); return { ...evidence, markdownByAccept: false, maxBytes: 1, verified: true, onDecision: () => {} }; };
    const { res, core } = await run(send("curl/8"), { ...byAccept, observeAgents: true, analytics: () => {}, getAgentEvidence: hook, core: acceptCore() });
    assert.equal(res.headers["content-type"], MARKDOWN_TYPE);
    assert.deepEqual(core.calls.shouldOptimize[0].rest, [{ markdown: true, markdownByAccept: true, ...evidence }]);
    const { onDecision, ...options } = core.calls.optimize[0].options;
    assert.deepEqual(options, { maxBytes: DEFAULT_MAX_BYTES, markdown: true, markdownByAccept: true, ...evidence });
    assert.equal(seen.length, 1);
    assert.deepEqual([seen[0].url, seen[0].headers.get("user-agent"), seen[0].headers.get("authorization")], [`${SITE_ORIGIN}/pricing`, "curl/8", null]);

    for (const none of [() => null, () => undefined, () => ({}), () => true, "not a function", null]) {
      const { core } = await run(send("curl/8"), { ...byAccept, getAgentEvidence: none, core: acceptCore() });
      assert.deepEqual(core.calls.shouldOptimize[0].rest, [{ markdown: true, markdownByAccept: true }]);
    }
  });

  test("getAgentEvidence applies to serving without markdownByAccept too, and only turns requests down", async () => {
    for (const options of [{}, { markdown: true }, byAccept, { observeAgents: true }]) {
      for (const accept of ["text/html", "text/markdown"]) {
        const visit = async (evidence) => {
          const events = [];
          const { res, core } = await run(send(CLAUDE_USER, { accept }), {
            ...options, core: spyCore(), analytics: (event) => { events.push(event); }, ...(evidence && { getAgentEvidence: () => evidence }),
          });
          assert.equal(events.length, 1);
          assert.deepEqual(validateEvent(events[0]), { ok: true });
          return { res, core, outcome: `${events[0].result}/${events[0].reason}` };
        };
        const label = `${JSON.stringify(options)} ${accept}`;
        const plain = await visit(null);
        assert.equal(plain.outcome, "compact/optimized", label);
        for (const family of ["GPTBot", "ChatGPT-Agent", "Google-Agent"]) {
          const { res, core, outcome } = await visit({ host: { verified: true, family } });
          assertUnoptimized(res);
          assertPrivateFallback(res);
          assert.equal(core.calls.optimize.length, 0, label);
          assert.equal(outcome, "original/request_bypass", label);
        }
        for (const evidence of [{ verifySignature: () => ({ verified: true, family: "GPTBot" }) }, { verifiedSignature: { verified: true, family: "GPTBot" } }]) {
          assert.equal((await visit(evidence)).outcome, "original/request_bypass", label);
        }
        // Evidence that agrees, or says nothing, leaves the page as it was.
        for (const evidence of [{ host: { verified: true, family: "Claude-User" } }, {}, { verifySignature: () => null }]) {
          const { res, outcome } = await visit(evidence);
          assert.deepEqual([res, outcome], [plain.res, plain.outcome], label);
        }
        // Evidence for analytics alone never reaches a response.
        const events = [];
        const { res, core } = await run(send(CLAUDE_USER, { accept }), {
          ...options, core: spyCore(), analytics: { onEvent: (event) => { events.push(event); }, getAgentEvidence: () => ({ host: { verified: true, family: "GPTBot" } }) },
        });
        assert.deepEqual(res, plain.res, label);
        assert.deepEqual(core.calls.shouldOptimize.map((call) => call.rest), plain.core.calls.shouldOptimize.map((call) => call.rest), label);
      }
    }
  });

  test("getAgentEvidence never makes a client a reader, and core gets no more than evidence without markdownByAccept", async () => {
    const host = { verified: true, family: "Claude-User" };
    for (const [options, extra] of [[{}, {}], [{ markdown: true }, { markdown: true }]]) {
      const unnamed = await run(send("curl/8"), { ...options, getAgentEvidence: () => ({ host }), core: spyCore() });
      assertUnoptimized(unnamed.res);
      assert.equal(unnamed.core.calls.optimize.length, 0);
      const { core } = await run(send(CLAUDE_USER), { ...options, getAgentEvidence: () => ({ host, maxBytes: 1 }), core: spyCore() });
      assert.deepEqual(core.calls.shouldOptimize.map((call) => call.rest), [[{ ...extra, host }]]);
      assert.deepEqual(core.calls.optimize.map((call) => call.options), [{ maxBytes: DEFAULT_MAX_BYTES, ...extra, host }]);
    }
  });

  test("verifySignature runs at most once for each request, however often core and analytics ask", async () => {
    for (const options of [{}, { markdown: true }, byAccept]) {
      for (const [userAgent, variant] of [[READER_USER_AGENTS[0], "reader"], ["MistralAI-User/1.0", "reader"], [READER_USER_AGENTS[0], "observe"], [AGENT, "observe"]]) {
        for (const answer of [() => null, () => ({ verified: false }), () => { throw new Error("CANARY"); }, async () => { throw new Error("CANARY"); }]) {
          const evidence = { calls: [], verifySignature(request) { assert.equal(this, evidence); evidence.calls.push(request); return answer(); } };
          const events = [];
          const { handler } = setup({
            ...options, core: defaultCore, observeAgents: true, analytics: (event) => { events.push(event); }, getAgentEvidence: () => evidence,
          });
          for (const requests of [1, 2]) {
            await handler(send(userAgent, { variant }));
            assert.deepEqual([evidence.calls.length, events.length], [requests, requests], `${userAgent} ${variant}`);
          }
          assert.notEqual(evidence.calls[0], evidence.calls[1]);
        }
      }
    }
    // A check that refuses replays accepts the one signature, and every part of the handler hears that.
    const used = new Set();
    const verifySignature = (request) => {
      const signature = request.headers.get("signature");
      if (used.has(signature)) return { verified: false };
      used.add(signature);
      return { verified: true, family: "FirecrawlAgent" };
    };
    const events = [];
    const { handler } = setup({ ...byAccept, core: defaultCore, observeAgents: true, analytics: (event) => { events.push(event); }, getAgentEvidence: () => ({ verifySignature }) });
    const headers = { "signature-agent": '"https://api.firecrawl.dev"', signature: "sig1=:AA==:", "signature-input": 'sig1=("@authority")' };
    for (const [type, verification] of [["text/markdown", "verified"], ["text/html", "unknown"]]) {
      const res = await handler(send("curl/8", { headers }));
      assert.ok(res.headers["content-type"].startsWith(type));
      assert.equal(events.at(-1)?.agent.verification, verification);
    }
  });

  test("a header core cannot read: the original page, never optimized as if it were absent", async () => {
    for (const [change, label] of [
      [{ headers: { "signature-agent": '"https://chatgpt.com\u2603"' } }, "signature-agent"],
      [{ headers: { signature: "sig1=\u2603" } }, "signature"], [{ headers: { "sec-fetch-mode": "navigate\u2603" } }, "sec-fetch-mode"],
      [{ headers: { "x-anything": "\u2603" } }, "any header"], [{ headers: { cookie: "a=\u2603" } }, "cookie header"], [{ cookies: ["a=\u2603"] }, "cookies"],
    ]) {
      for (const userAgent of [READER_USER_AGENTS[0], "curl/8"]) {
        for (const options of [{}, byAccept, { ...byAccept, observeAgents: true, analytics: () => {} }]) {
          const { res, core, fetch } = await run(send(userAgent, change), { ...options, core: spyCore({ forceEligible: true }) });
          assert.equal(res.statusCode, 200, label);
          assertUnoptimized(res);
          assertPrivateFallback(res);
          assert.deepEqual([core.calls.shouldOptimize.length, core.calls.optimize.length], [0, 0], label);
          assertCleanOriginFetch(fetch.calls[0], { expectedUrl: ORIGIN_PRICING });
        }
      }
    }
    // Latin-1 is readable, and stays core's to judge.
    assertOptimized((await run(send(READER_USER_AGENTS[0], { headers: { "x-anything": "caf\u00e9" } }), { core: spyCore() })).res);
  });

  test("getAgentEvidence that throws or returns a promise: named readers only", async () => {
    for (const hook of [() => { throw new Error("CANARY"); }, async () => ({}), () => Promise.reject(new Error("CANARY"))]) {
      const options = { ...byAccept, getAgentEvidence: hook };
      const unnamed = await run(send("curl/8"), { ...options, core: acceptCore() });
      assertUnoptimized(unnamed.res);
      assert.equal(unnamed.core.calls.optimize.length, 0);
      const reader = await run(send(READER_USER_AGENTS[0], { accept: "text/html" }), { ...options, core: acceptCore() });
      assertOptimized(reader.res);
      assert.deepEqual(reader.core.calls.shouldOptimize[0].rest, []);
    }
  });

  test("no header is evidence: AWS and bot-looking headers never reach core as options", async () => {
    const headers = {
      "x-amzn-waf-bot": "verified", "x-amzn-waf-bot-name": "Google-Agent", "x-verified-bot": "true", "cf-verified-bot": "true", "x-forwarded-for": "66.249.64.1",
      "cloudfront-viewer-address": "66.249.64.1:443", "signature-agent": '"https://chatgpt.com"',
    };
    const { core } = await run(send("curl/8", { headers }), { ...byAccept, core: acceptCore() });
    for (const call of core.calls.shouldOptimize) assert.deepEqual(call.rest, [{ markdown: true, markdownByAccept: true }]);
    for (const call of core.calls.optimize) assert.deepEqual(call.options, { maxBytes: DEFAULT_MAX_BYTES, markdown: true, markdownByAccept: true });
  });

  test("without observeAgents, analytics counts named readers only, also when others get Markdown", async () => {
    const events = [];
    const analytics = (event) => { events.push(event); };
    for (const [userAgent, variant] of [["curl/8", "reader"], [CHROME, "reader"], [AGENT, "observe"], [CHROME, "observe"]]) {
      await run(send(userAgent, { variant }), { ...byAccept, analytics, core: acceptCore() });
    }
    assert.deepEqual(events, []);
    await run(send(READER_USER_AGENTS[0]), { ...byAccept, analytics, core: acceptCore() });
    assert.equal(events.length, 1);
  });

  test("observeAgents never changes a response, and writes at most one valid event", async () => {
    for (const variant of ["reader", "observe"]) {
      for (const userAgent of [READER_USER_AGENTS[0], AGENT, CHROME]) {
        for (const origin of ["public-html", () => createOriginResponse({ status: 503 }), () => new TypeError("CANARY")]) {
          const events = [];
          const options = { ...byAccept, origin };
          const want = await run(send(userAgent, { variant }), { ...options, core: acceptCore() });
          const { res } = await run(send(userAgent, { variant }), { ...options, core: acceptCore(), observeAgents: true, analytics: (event) => { events.push(event); } });
          assert.deepEqual(res, want.res);
          assert.ok(events.length <= 1);
          for (const event of events) {
            if (userAgent === READER_USER_AGENTS[0]) assert.deepEqual(validateEvent(event), { ok: true });
            else assert.deepEqual(validateAgentObservationEvent(event), { ok: true });
            assert.doesNotMatch(JSON.stringify(event), /Mozilla|CANARY|https?:/);
          }
        }
      }
    }
  });

  test("the default core passes on inspectRequestDelivery()", () => {
    assert.equal(typeof defaultCore.inspectRequestDelivery, "function");
  });

  test("with the real core: fetchers get Markdown, signed or not; browsers and crawlers get the original", async () => {
    const signed = (authority) => ({ "signature-agent": `"${authority}"`, signature: "sig1=:AA==:", "signature-input": 'sig1=("@authority")' });
    for (const [userAgent, headers, isServed] of [
      ["curl/8.7.1", {}, true], ["MistralAI-User/1.0", {}, true],
      ["curl/8.7.1", signed("https://api.firecrawl.dev"), true], ["curl/8.7.1", signed("https://shap-user.parallel.ai"), true],
      [CHROME, signed("https://chatgpt.com"), false], [AGENT, {}, false], ["GPTBot/1.3", {}, false],
    ]) {
      const { res } = await run(send(userAgent, { headers }), { ...byAccept, core: defaultCore });
      assertPrivateFallback(res);
      if (isServed) assert.equal(res.headers["content-type"], MARKDOWN_TYPE, `${userAgent} ${JSON.stringify(headers)}`);
      else assertUnoptimized(res);
    }
  });

  describe("the reason of an unoptimized request", () => {
    /** A core with inspectRequestDelivery(), which answers `delivery` to every request. */
    const deliveryCore = (delivery) => {
      const core = acceptCore();
      core.deliveries = [];
      core.inspectRequestDelivery = (request, paths, options) => {
        core.deliveries.push(options);
        if (delivery instanceof Error) throw delivery;
        return delivery;
      };
      return core;
    };
    const deny = (reason) => ({ ok: false, mode: "none", reason });
    const visit = async (userAgent, delivery, options = {}, spec = {}) => {
      const events = [];
      const core = deliveryCore(delivery);
      await run(send(userAgent, { variant: "observe", ...spec }), { observeAgents: true, analytics: (event) => { events.push(event); }, ...options, core });
      return { events, core };
    };

    test("a named reader's event keeps the reasons it has always had", async () => {
      for (const [delivery, reason] of [
        [deny("query_string"), "query_string"], [deny("unsafe_request_header"), "unsafe_request_header"],
        [deny("ambiguous_agent"), "request_bypass"], [deny("signed_browser_hint"), "request_bypass"], [deny("anything_new"), "request_bypass"],
        [{ ok: true, mode: "reader", reason: null }, "request_bypass"], [undefined, "request_bypass"], [new Error("CANARY"), "request_bypass"],
      ]) {
        const { events } = await visit(READER_USER_AGENTS[0], delivery);
        assert.deepEqual(events.map((event) => [event.schema, event.result, event.reason]), [["marque.response.v1", "original", reason]]);
      }
      // A failed origin is still an error, whatever core says about the request.
      const { events } = await visit(READER_USER_AGENTS[0], deny("query_string"), { origin: () => createOriginResponse({ status: 503 }) });
      assert.deepEqual(events.map((event) => `${event.result}/${event.reason}`), ["error/upstream_5xx"]);
    });

    test("core gets the options and evidence the request was served with", async () => {
      const host = { verified: true, family: "Google-Agent" };
      const none = { markdown: false, markdownByAccept: false };
      for (const [options, want] of [
        [{}, none], [{ markdown: true }, { ...none, markdown: true }], [byAccept, byAccept],
        [{ ...byAccept, getAgentEvidence: () => ({ host, maxBytes: 1 }) }, { ...byAccept, host }],
        [{ getAgentEvidence: () => ({ host, maxBytes: 1 }) }, { ...none, host }],
        [{ ...byAccept, getAgentEvidence: () => { throw new Error("CANARY"); } }, { ...none, markdown: true }],
      ]) {
        const { core } = await visit(READER_USER_AGENTS[0], deny("ambiguous_agent"), options);
        assert.deepEqual(core.deliveries, [want]);
      }
      const { core } = await visit(READER_USER_AGENTS[0], deny("ambiguous_agent"), { analytics: null });
      assert.deepEqual(core.deliveries, [], "not asked without analytics");
    });

    test("an observed agent's event carries core's own reason", async () => {
      for (const [delivery, reason] of [
        ...["markdown_unavailable", "markdown_not_preferred", "ambiguous_agent", "interactive_agent", "signed_browser_hint", "navigation_request", "crawler_not_eligible"]
          .map((reason) => [deny(reason), reason]),
        [{ ok: true, mode: "markdown_only", reason: null }, "request_bypass"], [deny("not_reader"), "not_optimized"], [new Error("CANARY"), "request_bypass"],
      ]) {
        const { events } = await visit(AGENT, delivery);
        assert.deepEqual(events.map((event) => [event.schema, event.result, event.reason, "metrics" in event]), [["marque.agent_observation.v1", "original", reason, false]]);
        assert.deepEqual((await visit(AGENT, delivery, { observeAgents: false })).events, []);
      }
      const served = await visit("curl/8", { ok: true }, byAccept, { variant: "reader" });
      assert.deepEqual(served.events.map((event) => [event.schema, event.result, event.format]), [["marque.agent_observation.v1", "compact", "markdown"]]);
    });
  });

  describe("events from the real core and the real collector", () => {
    const signedBrowser = { "signature-agent": '"https://chatgpt.com"', signature: "sig1=:AA==:", "signature-input": 'sig1=("@authority")' };
    // Compact HTML would be smaller, but nothing is left for Markdown when the whole page is aria-hidden.
    const noMarkdown = () => createOriginResponse({
      body: `<!doctype html><html><head><title>P</title><style>${"/* pad */".repeat(400)}</style></head><body><div aria-hidden="true"><p>A paragraph that assistive technology never sees at all.</p></div></body></html>`,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" },
    });
    /** The one event of a request, or null, checked and as an operator's JSON line carries it. */
    const eventOf = async (userAgent, { options = {}, origin, ...spec } = {}) => {
      const events = [];
      const lines = [];
      const { res } = await run(send(userAgent, spec), {
        ...byAccept, observeAgents: true, core: defaultCore, ...(origin ? { origin } : {}), ...options,
        analytics: { onEvent: (event) => { events.push(event); }, jsonLog: true }, writeLine: (line) => { lines.push(line); },
      });
      assertPrivateFallback(res);
      assert.ok(events.length <= 1);
      assert.deepEqual(lines.map(parseAnalyticsEventLine), events);
      return { event: events[0] ?? null, res };
    };
    const agent = (family, kind, verification, prefersMarkdown) => ({ schema: "marque.agent.v1", family, kind, verification, prefersMarkdown });

    test("a named reader keeps marque.response.v1 and gains its agent", async () => {
      const [userAgent] = READER_USER_AGENTS;
      const { event } = await eventOf(userAgent, { accept: "text/html" });
      assert.deepEqual(validateEvent(event), { ok: true });
      assert.deepEqual([event.schema, event.reader, event.result, event.reason, event.format, "metrics" in event], ["marque.response.v1", event.agent.family, "compact", "optimized", "html", false]);
      assert.deepEqual(event.agent, agent(event.reader, "reader", "claimed", false));
      const off = await eventOf(userAgent, { accept: "text/html", options: { observeAgents: false } });
      assert.ok(!("agent" in off.event));
    });

    test("a named reader with a conflicting signature: the original, as request_bypass", async () => {
      for (const options of [{}, { markdownByAccept: false }, { markdown: false, markdownByAccept: false }, { observeAgents: false }]) {
        const { event, res } = await eventOf(READER_USER_AGENTS[0], { headers: signedBrowser, options });
        assertUnoptimized(res);
        assert.deepEqual(validateEvent(event), { ok: true });
        assert.deepEqual([event.schema, event.result, event.reason], ["marque.response.v1", "original", "request_bypass"]);
      }
    });

    test("other agents and clients: marque.agent_observation.v1 with what was served and why", async () => {
      const readersOnly = { markdown: false, markdownByAccept: false };
      const markdown = "text/markdown";
      const html = "text/html";
      const rows = [
        // user agent, spec, agent, result, reason, format
        ["curl/8.7.1", {}, agent(null, "unknown", "unknown", true), "compact", "optimized", "markdown"],
        ["MistralAI-User/1.0", {}, agent("MistralAI-User", "fetcher", "claimed", true), "compact", "optimized", "markdown"],
        ["curl/8.7.1", { origin: noMarkdown }, agent(null, "unknown", "unknown", true), "original", "markdown_unavailable", null],
        [AGENT, {}, agent("Google-Agent", "browser", "claimed", true), "original", "interactive_agent", null],
        [CHROME, { headers: signedBrowser }, agent("ChatGPT-Agent", "browser", "claimed", true), "original", "interactive_agent", null],
        ["GPTBot/1.3", {}, agent("GPTBot", "training", "claimed", true), "original", "crawler_not_eligible", null],
        ["GPTBot/1.3", { accept: html }, agent("GPTBot", "training", "claimed", false), "original", "markdown_not_preferred", null],
        ["GPTBot/1.3", { accept: html, options: readersOnly }, agent("GPTBot", "training", "claimed", false), "original", "not_optimized", null],
        ["curl/8.7.1", { accept: markdown, options: readersOnly }, agent(null, "unknown", "unknown", true), "original", "not_optimized", null],
        [CHROME, { headers: { "sec-fetch-mode": "navigate" } }, agent(null, "unknown", "unknown", true), "original", "navigation_request", null],
      ];
      for (const [userAgent, spec, wantAgent, result, reason, format] of rows) {
        // The reason does not depend on which layer stopped the request.
        for (const variant of result === "original" && reason !== "markdown_unavailable" ? ["reader", "observe"] : ["reader"]) {
          const label = `${userAgent} ${variant} ${reason}`;
          const { event, res } = await eventOf(userAgent, { ...spec, variant });
          assert.deepEqual(validateAgentObservationEvent(event), { ok: true }, label);
          assert.deepEqual([event.adapter, event.page, event.agent, event.result, event.reason, event.format], ["aws", "/pricing", wantAgent, result, reason, format], label);
          assert.equal(res.headers["content-type"].startsWith("text/markdown"), format === "markdown", label);
          if (spec.options === readersOnly) assert.ok(!("metrics" in event), label);
          // Whatever was served, only named readers are counted with observeAgents off.
          const off = await eventOf(userAgent, { ...spec, variant, options: { ...spec.options, observeAgents: false } });
          assert.equal(off.event, null, label);
          assert.deepEqual(off.res, res, label);
        }
      }
      // Core would have answered this one, but it was sent here only to be counted.
      const { event } = await eventOf("MistralAI-User/1.0", { variant: "observe" });
      assert.deepEqual([event.result, event.reason, event.format], ["original", "request_bypass", null]);
      // A person's browser is not an agent.
      assert.equal((await eventOf(CHROME, { accept: html })).event, null);
    });

    test("only the evidence hook makes an agent verified", async () => {
      const host = { verified: true, family: "MistralAI-User" };
      const { event } = await eventOf("curl/8.7.1", { options: { getAgentEvidence: () => ({ host }) } });
      assert.deepEqual([event.agent.family, event.agent.verification, event.format], ["MistralAI-User", "verified", "markdown"]);
      const claimed = await eventOf("MistralAI-User/1.0", { headers: { "x-verified-bot": "true", "x-amzn-waf-bot": "verified" } });
      assert.equal(claimed.event.agent.verification, "claimed");
      const failed = await eventOf("MistralAI-User/1.0", { options: { getAgentEvidence: () => { throw new Error("CANARY"); } } });
      assert.deepEqual([failed.event.agent.verification, failed.event.result, failed.event.reason], ["claimed", "original", "not_optimized"]);
    });

    test("a named reader's event: format is its own with observeAgents, and metrics is there only when asked for", async () => {
      for (const [accept, format, options] of [
        ["text/html", "html", { markdown: false, markdownByAccept: false }], ["text/html", "html", {}], ["text/markdown", "markdown", {}],
      ]) {
        const visit = async (extra) => {
          const { event } = await eventOf(CLAUDE_USER, { accept, options: { ...options, region: "us-east-1", ...extra } });
          assert.deepEqual(validateEvent(event), { ok: true });
          assert.deepEqual([event.schema, event.result, event.reason], ["marque.response.v1", "compact", "optimized"]);
          return event;
        };
        const label = `${format} ${JSON.stringify(options)}`;
        const claimed = agent("Claude-User", "reader", "claimed", format === "markdown");

        const measured = await visit({ metrics: true });
        assert.deepEqual([measured.agent, measured.format, measured.metrics.format, measured.metrics.region], [claimed, format, format, "us-east-1"], label);
        assert.ok(Number.isSafeInteger(measured.metrics.processingUs) && measured.metrics.processingUs >= 1, label);

        const plain = await visit({ metrics: false });
        assert.deepEqual([plain.agent, plain.format, "metrics" in plain], [claimed, format, false], label);

        // Without observeAgents: the shape from before it existed, where markdown alone adds metrics.
        for (const metrics of [true, false]) {
          const legacy = await visit({ observeAgents: false, metrics });
          assert.deepEqual(["agent" in legacy, "format" in legacy], [false, false], label);
          assert.equal(legacy.metrics?.format, metrics || options.markdown !== false ? format : undefined, label);
        }
      }
      // An original has a null format in both places.
      const { event } = await eventOf(CLAUDE_USER, { variant: "observe", options: { metrics: true, region: "us-east-1" } });
      assert.deepEqual([event.result, event.agent.family, event.format, event.metrics.format, event.metrics.processingUs], ["original", "Claude-User", null, null, null]);
    });

    test("metrics: the event's format and the one in metrics agree", async () => {
      const { event } = await eventOf("curl/8.7.1", { options: { metrics: true, region: "us-east-1" } });
      assert.deepEqual([event.format, event.metrics.format, event.metrics.region], ["markdown", "markdown", "us-east-1"]);
      assert.ok(event.metrics.processingUs >= 1);
    });
  });

  test("handler.handler re-reads both variables when they change", async () => {
    const env = {
      MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_MARKDOWN: undefined, MARQUE_SITE_ORIGIN: undefined,
      MARQUE_OBSERVE_AGENTS: undefined, MARQUE_MARKDOWN_BY_ACCEPT: undefined,
    };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    const set = (values) => { for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
    try {
      set(env);
      globalThis.fetch = createRecordingFetch("public-html");
      for (const values of [{}, { MARQUE_OBSERVE_AGENTS: "true" }, { MARQUE_MARKDOWN_BY_ACCEPT: "true" }, { MARQUE_MARKDOWN: "true", MARQUE_SITE_ORIGIN: SITE_ORIGIN }]) {
        set(values);
        assertOptimized(await envHandler(send(READER_USER_AGENTS[0], { accept: "text/html" })));
        assertUnoptimized(await envHandler(send(READER_USER_AGENTS[0], { accept: "text/html", variant: "observe" })));
      }
    } finally {
      globalThis.fetch = savedFetch;
      set(saved);
    }
  });
});

// ---------------------------------------------------------------------------
// Opt-in durable analytics: the event is queued before the page is returned
// ---------------------------------------------------------------------------

describe("durable analytics", () => {
  const QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/marque-CANARY";
  const TOPIC_ARN = "arn:aws:sns:us-east-1:123456789012:marque-CANARY";
  const SENT = { MessageId: "CANARY-message-id" };
  const ENV = { MARQUE_ORIGIN_BASE_URL: DEFAULT_ORIGIN_BASE_URL, MARQUE_PUBLIC_PATHS: "/pricing,/guides/migration" };
  const SQS_ENV = { ...ENV, MARQUE_ANALYTICS_DURABLE_MODE: "sqs", MARQUE_ANALYTICS_SQS_QUEUE_URL: QUEUE_URL };
  const SNS_ENV = { ...ENV, MARQUE_ANALYTICS_DURABLE_MODE: "sns", MARQUE_ANALYTICS_SNS_TOPIC_ARN: TOPIC_ARN };

  const envelopeOf = (body) => {
    const parsed = parseQueueEnvelope(body);
    assert.equal(parsed.ok, true, parsed.reason);
    return parsed.envelope;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const never = () => new Promise(() => {});
  const awsError = (name, status) => Object.assign(new Error(`CANARY ${QUEUE_URL} ${TOPIC_ARN}`), { name, $metadata: { httpStatusCode: status } });
  /** A Lambda context with `ms` left. */
  const remaining = (ms) => ({ awsRequestId: "CANARY-request", getRemainingTimeInMillis: () => ms });

  /** Sends that settle only on settleLate(), which tests call once the page has been returned. */
  const late = [];
  const later = (settle) => () => new Promise((resolve, reject) => { late.push(() => settle(resolve, reject)); });
  const settleLate = () => { for (const settle of late.splice(0)) settle(); };
  const rejectsLate = later((_, reject) => reject(awsError("InternalError", 500)));
  const confirmsLate = later((resolve) => resolve(SENT));

  /** Fails the test if anything rejects unhandled while `fn` runs or right after. */
  async function withoutUnhandled(fn) {
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      await fn();
      await wait(10);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    assert.deepEqual(unhandled, []);
  }

  /** Every console line written while `fn` runs, as [level, ...args]. */
  async function captureConsole(fn) {
    const levels = ["log", "info", "warn", "error", "debug"];
    const saved = Object.fromEntries(levels.map((l) => [l, console[l]]));
    const lines = [];
    for (const l of levels) console[l] = (...a) => { lines.push([l, ...a]); };
    try { await fn(); } finally { Object.assign(console, saved); }
    return lines;
  }

  // [name, event, whether it is counted, and so queued]
  const EVENTS = [
    ["reader GET", () => createOacSignedEvent(), true],
    ["reader GET with a cookie", () => createOacSignedEvent({ headers: { cookie: "session=CANARY" } }), true],
    ["browser GET", () => createOacSignedEvent({ userAgent: NON_READER_USER_AGENTS[0] }), false],
    ["reader HEAD", () => createOacSignedEvent({ method: "HEAD" }), false],
  ];
  const ORIGINS = [["page", "public-html"], ["503", () => new Response("down", { status: 503 })], ["fetch failure", () => { throw new Error("CANARY"); }]];

  /** Assert that `durableAnalytics` changes no byte of any kind of response. Returns the diagnostics. */
  async function assertPagesUnchanged(durableAnalytics, { context, label = "" } = {}) {
    const results = [];
    for (const [originName, origin] of ORIGINS) {
      for (const [eventName, makeEvent] of EVENTS) {
        const baseline = (await run(makeEvent(), { origin })).res;
        const { handler } = setup({ origin, durableAnalytics: { onResult: (r) => { results.push(r); }, ...durableAnalytics } });
        const res = await handler(makeEvent(), context);
        assert.equal(JSON.stringify(res), JSON.stringify(baseline), `${label} ${originName} ${eventName}`);
      }
    }
    assert.equal(results.length, ORIGINS.length * EVENTS.filter(([, , counted]) => counted).length, `${label}: one diagnostic for each event`);
    return results;
  }

  test("off by default: nothing is queued, logged or waited for", async () => {
    const context = { getRemainingTimeInMillis: () => assert.fail("nothing to budget for") };
    const sendMessage = () => assert.fail("nothing to send");
    const lines = await captureConsole(async () => {
      for (const options of [
        {}, { durableAnalytics: undefined }, { durableAnalytics: null }, { durableAnalytics: false }, { durableAnalytics: true }, { durableAnalytics: "sqs" },
        configFromEnv(ENV),
        // Only an exact mode turns it on, and MARQUE_ANALYTICS_ENABLED=false or `false` in code turns it off.
        ...["", "SQS", "true", " sqs", "off"].map((mode) => configFromEnv({ ...SQS_ENV, MARQUE_ANALYTICS_DURABLE_MODE: mode })),
        configFromEnv({ ...SQS_ENV, MARQUE_ANALYTICS_ENABLED: "false" }),
        { ...configFromEnv(SQS_ENV), durableAnalytics: false },
        { analyticsEnv: { durable: null }, sendMessage },
      ]) {
        const { handler } = setup(options);
        assertOptimized(await handler(createOacSignedEvent(), context));
      }
    });
    assert.deepEqual(lines, []);
  });

  test("SQS by default: the page is returned only after SQS confirms its one event", async () => {
    const sent = [];
    const results = [];
    let confirm;
    const { handler } = setup({
      durableAnalytics: {
        queueUrl: QUEUE_URL, enqueueTimeoutMs: 5000, onResult: (r) => { results.push(r); },
        sendMessage: (params) => { sent.push(params); return new Promise((r) => { confirm = () => r(SENT); }); },
      },
    });
    let returned = false;
    const pending = handler(createOacSignedEvent(), remaining(9000)).then((res) => { returned = true; return res; });
    while (sent.length === 0) await wait(1);
    await wait(20);
    assert.equal(returned, false, "Lambda would freeze the send if the page were returned first");
    confirm();
    assertOptimized(await pending);

    const { MessageBody, ...params } = sent[0];
    assert.equal(sent.length, 1);
    assert.deepEqual(params, { QueueUrl: QUEUE_URL, MessageAttributes: { "marque.schema": { DataType: "String", StringValue: "marque.queue.v1" } } });
    const { idempotencyKey, event } = envelopeOf(MessageBody);
    assert.ok(validateEvent(event));
    assert.deepEqual([event.adapter, event.page, event.result], ["aws", "/pricing", "compact"]);
    const { durationMs, ...result } = results[0];
    assert.ok(durationMs >= 0);
    assert.deepEqual(result, {
      ok: true, outcome: "enqueued", reason: "enqueued", attempts: 1, retries: 0, retryable: false,
      idempotencyKey, messageId: SENT.MessageId, driver: "sqs",
    });
  });

  test("SQS carries agent observations too, and the consumer delivers them to the collector", async () => {
    const collected = [];
    const consume = createConsumerHandler({
      collectorUrl: "https://collector.example/v1/events", token: "CANARY-token", onLog: (line) => assert.fail(line),
      fetch: async (url, init) => {
        const request = new Request(url, init);
        const key = request.headers.get("idempotency-key");
        collected.push({ key, body: await request.text() });
        return new Response(null, { status: 201, headers: { "Idempotency-Key": key } });
      },
    });
    const markdown = { headers: { accept: "text/markdown" } };
    for (const [spec, options, agent, outcome] of [
      [{ userAgent: "GPTBot/1.3", variant: "observe" }, {}, ["GPTBot", "training", false], ["original", "not_optimized", null]],
      [{ userAgent: "curl/8.7.1", variant: "observe", ...markdown }, {}, [null, "unknown", true], ["original", "not_optimized", null]],
      [{ userAgent: "curl/8.7.1", ...markdown }, { markdown: true, markdownByAccept: true }, [null, "unknown", true], ["compact", "optimized", "markdown"]],
    ]) {
      const sent = [];
      const results = [];
      const { res } = await run(createOacSignedEvent(spec), {
        ...options, core: defaultCore, observeAgents: true,
        durableAnalytics: { queueUrl: QUEUE_URL, sendMessage: async (params) => { sent.push(params); return SENT; }, onResult: (r) => { results.push(r); } },
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(results.map(({ ok, reason, attempts }) => [ok, reason, attempts]), [[true, "enqueued", 1]]);
      assert.equal(sent.length, 1);
      const { idempotencyKey, event } = envelopeOf(sent[0].MessageBody);
      assert.deepEqual(validateAgentObservationEvent(event), { ok: true });
      assert.deepEqual([event.schema, event.adapter, event.page], ["marque.agent_observation.v1", "aws", "/pricing"]);
      assert.deepEqual([event.agent.family, event.agent.kind, event.agent.prefersMarkdown], agent);
      assert.deepEqual([event.result, event.reason, event.format], outcome);

      const Records = [{ messageId: "message-1", receiptHandle: "receipt-1", attributes: { ApproximateReceiveCount: "1" }, body: sent[0].MessageBody }];
      assert.deepEqual(await consume({ Records }, remaining(30_000)), { batchItemFailures: [] });
      const { key, body } = collected.pop();
      assert.equal(key, idempotencyKey);
      assert.deepEqual(parseAnalyticsEventLine(body), event);
      assert.equal(collected.length, 0, "delivered once");

      // Without observeAgents, the same request queues nothing.
      await run(createOacSignedEvent(spec), { ...options, core: defaultCore, durableAnalytics: { queueUrl: QUEUE_URL, sendMessage: () => assert.fail("not counted") } });
    }
  });

  test("SNS is opt-in, and any queue.mjs driver can replace both", async () => {
    const published = [];
    await run(createOacSignedEvent(), {
      durableAnalytics: { transport: "sns", topicArn: TOPIC_ARN, publish: async (p) => { published.push(p); return SENT; }, sendMessage: () => assert.fail("not SQS") },
    });
    assert.equal(published[0].TopicArn, TOPIC_ARN);
    assert.ok(envelopeOf(published[0].Message));

    const items = [];
    const results = [];
    await run(createOacSignedEvent(), {
      durableAnalytics: { queue: { name: "custom", enqueue: async (item) => { items.push(item); return { ok: true }; } }, onSuccess: (r) => { results.push(r); }, onError: assert.fail },
    });
    assert.equal(envelopeOf(items[0].body).idempotencyKey, items[0].idempotencyKey);
    assert.deepEqual([results[0].ok, results[0].driver, results[0].messageId], [true, "custom", null]);
  });

  test("a queued event leaves every response byte for byte as it was", async () => {
    for (const durableAnalytics of [
      { queueUrl: QUEUE_URL, sendMessage: async () => SENT },
      { transport: "sns", topicArn: TOPIC_ARN, publish: async () => SENT },
      { queue: { name: "custom", enqueue: async () => ({ ok: true }) } },
    ]) {
      for (const { ok, reason } of await assertPagesUnchanged(durableAnalytics, { context: remaining(9000) })) assert.deepEqual([ok, reason], [true, "enqueued"]);
    }
  });

  test("requests that are not counted are not queued", async () => {
    const queue = { name: "custom", enqueue: () => assert.fail("not counted") };
    for (const event of [{}, createOacSignedEvent({ rawPath: "/other" }), createOacSignedEvent({ method: "POST" }), createDirectViewerEvent()]) {
      const { handler } = setup({ durableAnalytics: { queue, onResult: () => assert.fail("not counted") } });
      await handler(event, remaining(9000));
    }
  });

  test("JSON mode is the same alone and next to the queue, with the same event in both", async () => {
    const lines = [];
    const bodies = [];
    const json = { ...configFromEnv({ ...ENV, MARQUE_ANALYTICS_JSON: "true" }), writeLine: (l) => { lines.push(l); } };
    assertOptimized((await run(createOacSignedEvent(), json)).res);
    assert.ok(parseEventLine(lines[0]));
    const durableAnalytics = { queueUrl: QUEUE_URL, sendMessage: async (p) => { bodies.push(p.MessageBody); return SENT; } };
    assertOptimized((await run(createOacSignedEvent(), { ...json, durableAnalytics })).res);
    assert.equal(lines.length, 2);
    const [alone, both] = lines.map(parseEventLine);
    assert.deepEqual({ ...both, ts: alone.ts }, alone);
    assert.deepEqual(envelopeOf(bodies[0]).event, both);
    // A failing queue does not cost the line.
    assertOptimized((await run(createOacSignedEvent(), { ...json, durableAnalytics: { queueUrl: QUEUE_URL, sendMessage: async () => { throw awsError("QueueDoesNotExist", 400); } } })).res);
    assert.equal(lines.length, 3);
  });

  test("no queue failure changes a page, or leaves a rejection unhandled", { timeout: 30_000 }, async () => {
    const via = (sendMessage, options = {}) => ({ queueUrl: QUEUE_URL, sendMessage, ...options });
    const failures = [
      ["outage", via(async () => { throw awsError("ServiceUnavailable", 503); }), "queue_unavailable", true, 1],
      ["synchronous throw", via(() => { throw new Error("CANARY"); }), "queue_error", true, 1],
      ["throttled", via(async () => { throw awsError("ThrottlingException", 400); }), "queue_overloaded", true, 1],
      ["not allowed", via(async () => { throw awsError("AccessDenied", 403); }), "queue_auth_failed", false, 1],
      ["no such queue", via(async () => { throw awsError("QueueDoesNotExist", 400); }), "queue_misconfigured", false, 1],
      ["no MessageId", via(async () => ({})), "queue_unconfirmed_ack", false, 1],
      ["no response", via(async () => undefined), "queue_unconfirmed_ack", false, 1],
      // Whether a send had started by then depends on the machine: the next test checks `attempts`.
      ["hangs", via(never, { enqueueTimeoutMs: 20 }), "queue_timeout", true, null],
      ["rejects after the page", via(rejectsLate, { enqueueTimeoutMs: 20 }), "queue_timeout", true, null],
      ["confirms after the page", via(confirmsLate, { enqueueTimeoutMs: 20 }), "queue_timeout", true, null],
      ["custom queue rejects", { queue: { name: "custom", enqueue: async () => { throw new Error("CANARY"); } } }, "queue_error", true, 1],
      // Settings the queue refuses. createHandler() still returns a handler that serves.
      ["no queue URL", {}, "queue_misconfigured", false, 0],
      ["http queue URL", { queueUrl: "http://sqs.us-east-1.amazonaws.com/123456789012/CANARY" }, "queue_misconfigured", false, 0],
      ["no topic ARN", { transport: "sns", queueUrl: QUEUE_URL }, "queue_misconfigured", false, 0],
      ["unknown transport", { transport: "CANARY", queueUrl: QUEUE_URL }, "queue_misconfigured", false, 0],
      ["bad region", via(async () => SENT, { region: "CANARY region" }), "queue_misconfigured", false, 0],
      ["not a queue", { queue: { name: "CANARY" } }, "queue_misconfigured", false, 0],
    ];
    await withoutUnhandled(async () => {
      for (const [label, options, reason, retryable, attempts] of failures) {
        const lines = await captureConsole(async () => {
          for (const result of await assertPagesUnchanged(options, { context: remaining(9000), label })) {
            assert.deepEqual([result.ok, result.reason, result.retryable, result.attempts], [false, reason, retryable, attempts ?? result.attempts], label);
            assert.doesNotMatch(JSON.stringify(result), /CANARY|https?:|arn:|123456789012/, label);
          }
        });
        assert.deepEqual(lines, [], `${label}: a programmatic queue logs nothing by itself`);
        settleLate();
      }
    });
  });

  test("hooks that throw, reject or hang change nothing", async () => {
    await withoutUnhandled(async () => {
      for (const hook of [() => { throw new Error("CANARY"); }, async () => { throw new Error("CANARY"); }, never]) {
        for (const sendMessage of [async () => SENT, async () => { throw new Error("CANARY"); }]) {
          let calls = 0;
          const counted = (r) => { calls++; return hook(r); };
          assertOptimized((await run(createOacSignedEvent(), { durableAnalytics: { queueUrl: QUEUE_URL, sendMessage, onResult: counted, onSuccess: counted, onError: counted } })).res);
          assert.equal(calls, 2, "onResult, and one of onSuccess and onError");
        }
      }
    });
  });

  test("the wait never uses the Lambda time that the page needs", { timeout: 30_000 }, async () => {
    const timed = async (durableAnalytics, context) => {
      const results = [];
      let sends = 0;
      const { handler } = setup({
        durableAnalytics: { queueUrl: QUEUE_URL, sendMessage: () => { sends++; return never(); }, onResult: (r) => { results.push(r); }, ...durableAnalytics },
      });
      const startedAt = performance.now();
      assertOptimized(await handler(createOacSignedEvent(), context));
      assert.equal(results.length, 1);
      assert.equal(results[0].reason, "queue_timeout");
      assert.equal(results[0].attempts, sends, "a send that started is an attempt, whichever timer ends it");
      return { elapsedMs: performance.now() - startedAt, sends };
    };
    await run(createOacSignedEvent(), { durableAnalytics: { queueUrl: QUEUE_URL, sendMessage: async () => SENT } }); // load the queue modules

    // At or under minRemainingMs (250 by default) nothing is even started.
    for (const [options, ms] of [[{}, 250], [{}, 100], [{}, 0], [{}, -5], [{ minRemainingMs: 5000 }, 5000]]) {
      const { elapsedMs, sends } = await timed({ enqueueTimeoutMs: 5000, ...options }, remaining(ms));
      assert.equal(sends, 0, `${ms} ms left`);
      assert.ok(elapsedMs < 2500, `${elapsedMs} ms`);
    }
    // Slightly more: the wait shrinks to what is left above the reserve, not the 5 s it was given.
    const tight = await timed({ enqueueTimeoutMs: 5000 }, remaining(300));
    assert.ok(tight.elapsedMs < 2500, `${tight.elapsedMs} ms`);
    // Plenty of time, or a context that cannot tell: enqueueTimeoutMs is the limit.
    for (const context of [remaining(9000), undefined, null, {}, remaining(NaN), { getRemainingTimeInMillis() { throw new Error("CANARY"); } }]) {
      const { elapsedMs } = await timed({ enqueueTimeoutMs: 40 }, context);
      assert.ok(elapsedMs >= 35 && elapsedMs < 2500, `${elapsedMs} ms`);
    }
  });

  test("after a cold start, a send that hangs is aborted before the page is returned, and reported with its key", { timeout: 30_000 }, async () => {
    const signals = [];
    const results = [];
    class SendMessageCommand {}
    class SQSClient { send(_, { abortSignal }) { signals.push(abortSignal); return never(); } }
    const { handler } = setup({
      durableAnalytics: {
        queueUrl: QUEUE_URL, enqueueTimeoutMs: 300, onResult: (r) => { results.push(r); },
        loadSdk: async () => { await wait(5); return { SQSClient, SendMessageCommand }; },
      },
    });
    for (let i = 0; i < 2; i++) assertOptimized(await handler(createOacSignedEvent(), remaining(9000)));
    assert.deepEqual(signals.map((s) => s.aborted), [true, true]);
    for (const { reason, attempts, idempotencyKey } of results) {
      assert.deepEqual([reason, attempts], ["queue_timeout", 1]);
      assert.equal(typeof idempotencyKey, "string");
    }
    assert.equal(new Set(results.map((r) => r.idempotencyKey)).size, 2);
  });

  test("Lambda time that a slow cold start used up is not spent on the send", async () => {
    const results = [];
    const left = [9000, 200]; // before and after loading the queue modules
    const { handler } = setup({
      durableAnalytics: { queueUrl: QUEUE_URL, sendMessage: () => assert.fail("the page needs that time"), onResult: (r) => { results.push(r); } },
    });
    assertOptimized(await handler(createOacSignedEvent(), { getRemainingTimeInMillis: () => left.shift() }));
    assert.deepEqual([results.length, results[0].reason, results[0].attempts, left], [1, "queue_timeout", 0, []]);
  });

  // --- The deployed handler, configured only by environment variables ---------------------

  const SDK_SLOT = "marqueFakeAwsSdk";
  let sdkRegistered = false;

  /**
   * Resolve the SQS and SNS clients to a module whose classes come from globalThis[SDK_SLOT] at each `new`.
   * Once per process: a register() hook cannot be removed (registerHooks() is missing from Node 22.0.0).
   */
  function registerSdk() {
    if (sdkRegistered) return;
    sdkRegistered = true;
    const source = `const make = (name) => function (...args) {
      const sdk = globalThis.${SDK_SLOT};
      if (!sdk) throw Object.assign(new Error("No fake AWS SDK in this test"), { code: "ERR_MODULE_NOT_FOUND" });
      return new sdk[name](...args);
    };
    export const [SQSClient, SNSClient, SendMessageCommand, PublishCommand] = ["SQSClient", "SNSClient", "SendMessageCommand", "PublishCommand"].map(make);`;
    const url = `data:text/javascript,${encodeURIComponent(source)}`;
    const hook = `export const resolve = async (specifier, context, next) => (/^@aws-sdk\\/client-(sqs|sns)$/.test(specifier)
      ? { url: ${JSON.stringify(url)}, format: "module", shortCircuit: true } : next(specifier, context));`;
    register(`data:text/javascript,${encodeURIComponent(hook)}`);
  }

  /**
   * Stand in for the AWS SDK of the Lambda runtime, whichever build is under test, so that its
   * import() never leaves this process. `state.reply(params, options)` answers every send.
   */
  function provideSdk(t) {
    const state = { reply: async () => SENT, sent: [], clients: [] };
    class Command { constructor(input) { this.input = input; } }
    class Client {
      constructor(config) { state.clients.push(config); }
      send(command, options) { state.sent.push(command.input); return state.reply(command.input, options); }
    }
    registerSdk();
    globalThis[SDK_SLOT] = { SQSClient: Client, SNSClient: Client, SendMessageCommand: Command, PublishCommand: Command };
    t.after(() => { delete globalThis[SDK_SLOT]; });
    return state;
  }

  /** Run `fn` with exactly `env` among the MARQUE_ variables. Resolves to the console lines. */
  async function withDeployedEnv(env, fn) {
    const names = () => Object.keys(process.env).filter((k) => k.startsWith("MARQUE_") && k !== "MARQUE_LAMBDA_URL_V2_SUBJECT");
    const saved = Object.fromEntries(names().map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    for (const k of names()) delete process.env[k];
    Object.assign(process.env, env);
    globalThis.fetch = createRecordingFetch("public-html");
    try { return await captureConsole(fn); } finally {
      for (const k of names()) delete process.env[k];
      Object.assign(process.env, saved);
      globalThis.fetch = savedFetch;
    }
  }

  // Credentials a viewer could send. None of them may reach a queue message or a log line.
  const viewerEvent = () => createOacSignedEvent({ headers: { cookie: "session=CANARY", "x-forwarded-for": "203.0.113.9", referer: "https://CANARY.example/" } });

  test("handler.handler with a durable mode queues through the runtime's SDK and logs nothing", async (t) => {
    const sdk = provideSdk(t);
    for (const [env, target] of [[SQS_ENV, { QueueUrl: QUEUE_URL }], [SNS_ENV, { TopicArn: TOPIC_ARN }]]) {
      sdk.sent.length = sdk.clients.length = 0;
      const lines = await withDeployedEnv({ ...env, MARQUE_ANALYTICS_AWS_REGION: "eu-west-1", MARQUE_ANALYTICS_PAGE_ALIASES: '{"/pricing":"plans"}' }, async () => {
        assertOptimized(await envHandler(createOacSignedEvent(), remaining(9000)));
        assert.equal((await envHandler(viewerEvent(), remaining(9000))).statusCode, 200);
      });
      assert.deepEqual(lines, []);
      assert.deepEqual(sdk.clients, [{ region: "eu-west-1" }], "one client for every request");
      assert.equal(sdk.sent.length, 2);
      for (const { MessageBody, Message, MessageAttributes, ...rest } of sdk.sent) {
        assert.deepEqual(rest, target);
        const { idempotencyKey, event } = envelopeOf(MessageBody ?? Message);
        assert.equal(event.page, "plans");
        // Without the random key, whose digits could look like an account number.
        assert.doesNotMatch((MessageBody ?? Message).replaceAll(idempotencyKey, ""), /CANARY|203\.0\.113|aster|https?:|AROA|\d{12}|Mozilla|cookie/i);
      }
    }
  });

  test("handler.handler reports each lost event as one line of fixed codes, and serves the same page", { timeout: 30_000 }, async (t) => {
    const sdk = provideSdk(t);
    let page;
    await withDeployedEnv(ENV, async () => { page = JSON.stringify(await envHandler(createOacSignedEvent())); });
    const deny = async () => { throw awsError("AccessDenied", 403); };
    const outage = async () => { throw awsError("ServiceUnavailable", 503); };
    const fast = { MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS: "50" };

    await withoutUnhandled(async () => {
      for (const [mode, on] of [["sqs", SQS_ENV], ["sns", SNS_ENV]]) {
        const target = mode === "sqs" ? "MARQUE_ANALYTICS_SQS_QUEUE_URL" : "MARQUE_ANALYTICS_SNS_TOPIC_ARN";
        for (const [label, env, reply, context, reason, retryable, attempts] of [
          ["denied", on, deny, remaining(9000), "queue_auth_failed", false, 1],
          ["outage", on, outage, remaining(9000), "queue_unavailable", true, 1],
          ["no MessageId", on, async () => ({}), remaining(9000), "queue_unconfirmed_ack", false, 1],
          ["slow queue", { ...on, ...fast }, never, remaining(9000), "queue_timeout", true, null],
          ["late rejection", { ...on, ...fast }, rejectsLate, undefined, "queue_timeout", true, null],
          ["no time left", on, () => assert.fail("no time to send"), remaining(200), "queue_timeout", true, 0],
          ["no target", { ...on, [target]: "" }, assert.fail, remaining(9000), "queue_misconfigured", false, 0],
          ["bad target", { ...on, [target]: "http://CANARY.example/123456789012/q" }, assert.fail, remaining(9000), "queue_misconfigured", false, 0],
          ["bad endpoint", { ...on, MARQUE_ANALYTICS_AWS_ENDPOINT: "http://CANARY.example" }, assert.fail, remaining(9000), "queue_misconfigured", false, 0],
          ["bad region", { ...on, MARQUE_ANALYTICS_AWS_REGION: "CANARY region" }, assert.fail, remaining(9000), "queue_misconfigured", false, 0],
        ]) {
          sdk.reply = reply;
          const lines = await withDeployedEnv(env, async () => {
            assert.equal(JSON.stringify(await envHandler(createOacSignedEvent(), context)), page, label);
          });
          assert.equal(lines.length, 1, `${mode} ${label}`);
          const [level, text, ...rest] = lines[0];
          assert.deepEqual([level, rest], ["error", []]);
          const logged = JSON.parse(text);
          assert.deepEqual(logged, {
            source: "marque-aws-reader", level: "error", code: "analytics_enqueue_failed",
            driver: mode, reason, retryable, timedOut: reason === "queue_timeout", attempts: attempts ?? logged.attempts,
          }, `${mode} ${label}`);
          assert.doesNotMatch(text, /CANARY|https?:|arn:|\d{12}|pricing|aster|idempotency|message/i, label);
          settleLate();
        }
      }
    });

    // The page of a viewer with credentials is not optimized, but its lost event is reported the same way.
    sdk.reply = outage;
    const [[, text]] = await withDeployedEnv(SQS_ENV, async () => { await envHandler(viewerEvent(), remaining(9000)); });
    assert.deepEqual(Object.keys(JSON.parse(text)), ["source", "level", "code", "driver", "reason", "retryable", "timedOut", "attempts"]);
    assert.doesNotMatch(text, /CANARY|cookie|203\.0/);
  });

  test("the default mode stays silent however broken the other durable variables are", async (t) => {
    const sdk = provideSdk(t);
    sdk.reply = assert.fail;
    const broken = { MARQUE_ANALYTICS_SQS_QUEUE_URL: "CANARY", MARQUE_ANALYTICS_SNS_TOPIC_ARN: "CANARY", MARQUE_ANALYTICS_AWS_ENDPOINT: "CANARY", MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS: "CANARY" };
    for (const env of [ENV, { ...ENV, ...broken }, { ...SQS_ENV, ...broken, MARQUE_ANALYTICS_ENABLED: "false" }]) {
      assert.deepEqual(await withDeployedEnv(env, async () => assertOptimized(await envHandler(createOacSignedEvent(), remaining(1)))), []);
    }
    assert.deepEqual([sdk.sent, sdk.clients], [[], []]);
  });

  test("onError or onResult replaces the environment's log line; onSuccess alone does not", async () => {
    const lost = (durableAnalytics) => captureConsole(() => run(createOacSignedEvent(), {
      ...configFromEnv(SQS_ENV), durableAnalytics: { sendMessage: async () => { throw awsError("AccessDenied", 403); }, ...durableAnalytics },
    }));
    for (const hook of ["onError", "onResult"]) {
      const seen = [];
      assert.deepEqual(await lost({ [hook]: (r) => { seen.push(r.reason); } }), [], hook);
      assert.deepEqual(seen, ["queue_auth_failed"], hook);
    }
    for (const options of [{}, { onSuccess: () => assert.fail("it failed") }]) assert.equal((await lost(options)).length, 1);
  });

  test("the environment's enqueue timeout is 50 to 5000 ms, else the default", () => {
    const timeoutOf = (value) => configFromEnv({ ...SQS_ENV, MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS: value }).analyticsEnv.durable.enqueueTimeoutMs;
    assert.deepEqual([repoHandler.DEFAULT_ENQUEUE_TIMEOUT_MS, repoHandler.MAX_ENQUEUE_TIMEOUT_MS, repoHandler.DEFAULT_ENQUEUE_MIN_REMAINING_MS], [1000, 5000, 250]);
    for (const [value, expected] of [["50", 50], ["5000", 5000], ["49", 1000], ["5001", 1000], ["", 1000], ["1e3", 1000], ["-50", 1000], ["soon", 1000]]) {
      assert.equal(timeoutOf(value), expected, value);
    }
    assert.equal(configFromEnv(ENV).analyticsEnv.durable, null);
  });
});
