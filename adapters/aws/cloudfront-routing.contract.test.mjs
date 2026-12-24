// Layer 1 contract: CloudFront viewer-request routing + cache partitioning.
// Run: node --test cloudfront-routing.contract.test.mjs
//
// Every routing decision below is made by the REAL generated cloudfront-js-2.0
// code (generateCloudFrontViewerRequestCode), executed inside node:vm by
// compileCloudFrontViewerRequest. No stand-in router is defined here; the only
// hand-written routers are clearly-labelled broken negative controls.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  MAX_CLOUDFRONT_FUNCTION_BYTES,
  MAX_PUBLIC_PATH_LENGTH,
  CONDITIONAL_REQUEST_HEADERS,
  BROWSER_REQUEST_HEADERS,
  SIGNED_AGENT_HEADER,
  loadCoreRoutingPolicy,
  generateCloudFrontViewerRequestCode,
  compileCloudFrontViewerRequest,
} from "./cloudfront-viewer-request.mjs";

import {
  VARIANT_HEADER,
  VARIANTS,
  LOOP_HEADER,
  DEFAULT_PUBLIC_PATHS,
  DEFAULT_LAMBDA_ORIGIN_ID,
  DEFAULT_SITE_ORIGIN_ID,
  DEFAULT_LAMBDA_ORIGIN_DOMAIN,
  LAMBDA_ORIGIN_REQUEST_HEADERS,
  READER_USER_AGENTS,
  NON_READER_USER_AGENTS,
  ORIGIN_HTML,
  READER_HTML,
  KESTREL_ROUTES,
  VIEWER_CREDENTIAL_HEADERS,
  SERVICE_SIGNATURE_HEADERS,
  OAC_SIGNED_HEADERS,
  APPROVED_ORIGIN_FETCH_HEADERS,
  ENROLLED_DEFAULT_BEHAVIOR_POLICY,
  PARTITIONED_CACHE_BEHAVIOR_POLICY,
  MANAGED_CACHING_DISABLED_ID,
  MANAGED_CACHING_OPTIMIZED_ID,
  MANAGED_ALL_VIEWER_ID,
  MANAGED_ALL_VIEWER_EXCEPT_HOST_ID,
  ALL_METHODS,
  DEFAULT_SITE_ORIGIN_DOMAIN,
  DEFAULT_HOST,
  behaviorPolicyFromCloudFrontIds,
  normalizeBehaviorPolicy,
  createViewerRequestEvent,
  createCloudFrontRuntime,
  createCloudFrontCacheSimulator,
  createSiteOriginHandler,
  createLambdaOriginHandler,
  createKestrelSiteOriginHandler,
  createScenario,
  createResponse,
  computeCacheKey,
  isSharedCacheable,
  buildApprovedOriginFetch,
  deliverToLambdaFunctionUrl,
  browserRequest,
  readerRequest,
} from "./cloudfront.fixtures.mjs";

import * as core from "../../core/index.mjs";
import { isNavigationRequest } from "../../core/policy.mjs";
import { parseDirectives } from "../../core/policy.mjs";

/** Core with its agent classifier, also while core/index.mjs does not export that yet. */

const CODE = generateCloudFrontViewerRequestCode();
const CODE_BYTES = Buffer.byteLength(CODE, "utf8");
const ROUTER = compileCloudFrontViewerRequest(CODE);
const POLICY = loadCoreRoutingPolicy();
const BYPASS_HEADERS = [...new Set([...POLICY.unsafeRequestHeaders, ...CONDITIONAL_REQUEST_HEADERS, LOOP_HEADER])];

// Independent regression expectation (deliberately literal, not imported).
const EXPECTED_FRAMEWORK_HEADERS = ["rsc", "next-router-state-tree", "next-router-prefetch",
  "next-router-segment-prefetch", "next-action", "x-nextjs-data", "x-middleware-subrequest"];

/** core.shouldOptimize for an eligible reader GET /pricing with the given Cache-Control. */
function coreAllows(cacheControl) {
  return core.shouldOptimize(new Request("https://kestrel.example/pricing", {
    headers: { "user-agent": "Claude-User/1.0", "cache-control": cacheControl },
  }), [...DEFAULT_PUBLIC_PATHS]);
}

/** Run the generated function on a fresh event and report the decision. */
function route(overrides = {}, { router = ROUTER, knownOriginIds = [DEFAULT_SITE_ORIGIN_ID, DEFAULT_LAMBDA_ORIGIN_ID] } = {}) {
  const event = createViewerRequestEvent(overrides);
  const runtime = createCloudFrontRuntime({ knownOriginIds });
  const request = router(event, runtime.cf);
  return { request, runtime, variant: request.headers[VARIANT_HEADER]?.value };
}

function assertOrigin(overrides, label, opts) {
  const { variant, runtime } = route(overrides, opts);
  assert.equal(variant, VARIANTS.ORIGIN, `${label}: variant must be origin`);
  assert.equal(runtime.switched, false, `${label}: must not switch origin`);
  assert.equal(runtime.calls.length, 0, `${label}: no cf.* calls`);
}

function assertReader(overrides, label, opts) {
  const { variant, runtime } = route(overrides, opts);
  assert.equal(variant, VARIANTS.READER, `${label}: variant must be reader`);
  assert.equal(runtime.selectedOriginId, DEFAULT_LAMBDA_ORIGIN_ID, `${label}: must select Lambda origin`);
  assert.deepEqual(runtime.calls, [{ fn: "selectRequestOriginById", args: [DEFAULT_LAMBDA_ORIGIN_ID] }]);
}

/** Broken negative control: routes every request to Lambda, ignoring all rules. */
const naiveRouter = (event, cf, config) => {
  event.request.headers[VARIANT_HEADER] = { value: "reader" };
  cf.selectRequestOriginById(config.lambdaOriginId);
  return event.request;
};

// ---------------------------------------------------------------------------

describe("generated cloudfront-js-2.0 code: policy source, size and hygiene", () => {
  test(`generated code is ${CODE_BYTES} bytes, within the ${MAX_CLOUDFRONT_FUNCTION_BYTES}-byte CloudFront Functions limit`, t => {
    t.diagnostic(`generated viewer-request code: ${CODE_BYTES} bytes (limit ${MAX_CLOUDFRONT_FUNCTION_BYTES})`);
    assert.ok(CODE_BYTES <= MAX_CLOUDFRONT_FUNCTION_BYTES);
    assert.equal(MAX_CLOUDFRONT_FUNCTION_BYTES, 10240);
  });

  test("routing policy is read from core, not duplicated", () => {
    assert.equal(POLICY.provenance.reader, "core/index.mjs READER_PATTERN_SOURCE");
    assert.equal(POLICY.provenance.headers, "core/index.mjs UNSAFE_REQUEST_HEADERS");
    assert.equal(POLICY.readerSource, core.READER_PATTERN_SOURCE);
    assert.equal(POLICY.readerFlags, core.READER_PATTERN_FLAGS);
    assert.deepEqual([...POLICY.unsafeRequestHeaders], [...core.UNSAFE_REQUEST_HEADERS]);
    assert.ok(CODE.includes(`new RegExp(${JSON.stringify(core.READER_PATTERN_SOURCE)},${JSON.stringify(core.READER_PATTERN_FLAGS)})`));
    assert.ok(CODE.includes(`var H=${JSON.stringify(BYPASS_HEADERS)};`));
  });

  test("static hygiene: one 'cloudfront' import, handler(event), no Node or dynamic-code APIs", () => {
    assert.ok(CODE.startsWith("import cf from 'cloudfront';\n"));
    assert.equal((CODE.match(/\bimport\b/g) || []).length, 1);
    assert.match(CODE, /\nfunction handler\(event\)\{/);
    for (const banned of [/\brequire\b/, /\bprocess\b/, /\bBuffer\b/, /node:/, /\bexport\b/, /\basync\b/, /\bawait\b/,
                          /\beval\b/, /\bFunction\(/, /\bglobalThis\b/, /\bsetTimeout\b/, /\bfetch\s*\(/, /=>/, /`/]) {
      assert.doesNotMatch(CODE, banned, `generated code contains ${banned}`);
    }
  });

  test("generated code parses as an ES module (syntax check)", async () => {
    const vm = await import("node:vm");
    if (typeof vm.SourceTextModule === "function") {
      assert.doesNotThrow(() => new vm.SourceTextModule(CODE));
    } else {
      // Without --experimental-vm-modules, check the body as a script (the import is the only module syntax).
      assert.doesNotThrow(() => new vm.Script(CODE.replace("import cf from 'cloudfront';", "var cf;")));
    }
  });

  test("compileCloudFrontViewerRequest rejects code that is not a clean cloudfront-js-2.0 function", () => {
    const body = "function handler(event){return event.request;}\n";
    assert.throws(() => compileCloudFrontViewerRequest(body), SyntaxError);
    assert.throws(() => compileCloudFrontViewerRequest("import cf from 'cloudfront';\nimport fs from 'fs';\n" + body), SyntaxError);
    assert.throws(() => compileCloudFrontViewerRequest("import cf from 'cloudfront';\nvar x=require('fs');\n" + body), SyntaxError);
    assert.throws(() => compileCloudFrontViewerRequest("import cf from 'cloudfront';\nexport " + body), SyntaxError);
    assert.throws(() => compileCloudFrontViewerRequest("import cf from 'cloudfront';\nvar handlr=1;\n"), SyntaxError);
    assert.throws(() => compileCloudFrontViewerRequest("import cf from 'cloudfront';\n" + "/*" + "x".repeat(10300) + "*/\n" + body), RangeError);
    assert.doesNotThrow(() => compileCloudFrontViewerRequest("import cf from 'cloudfront';\n" + body));
  });

  test("vm sandbox exposes no Node globals to the function", () => {
    const run = compileCloudFrontViewerRequest(
      "import cf from 'cloudfront';\nfunction handler(event){return [typeof process,typeof Buffer,typeof global,typeof cf].join(',');}\n",
    );
    assert.equal(run({}, { selectRequestOriginById() {} }), "undefined,undefined,undefined,object");
  });

  test("generator validates publicPaths and lambdaOriginId", () => {
    for (const bad of [[], "/pricing", [""], ["pricing"], ["//pricing"], ["/pricing?x=1"], ["/pricing#a"], ["/pric%69ng"],
                       ["/pri cing"], ["/a/../b"], ["/a/./b"], ["/pricing", "/pricing"], [1], ["/a\nb"]]) {
      assert.throws(() => generateCloudFrontViewerRequestCode({ publicPaths: bad }), TypeError, JSON.stringify(bad));
    }
    for (const bad of ["", "   ", 7, null]) {
      assert.throws(() => generateCloudFrontViewerRequestCode({ lambdaOriginId: bad }), TypeError, String(bad));
    }
  });

  test("path validation matches handler.mjs and the 255-character CloudFront PathPattern limit", () => {
    assert.equal(MAX_PUBLIC_PATH_LENGTH, 255);
    for (const bad of [["/pricing\\x"], ["/a\\b"], ["/pricing*"], ["/*"], ["/" + "a".repeat(255)]]) {
      assert.throws(() => generateCloudFrontViewerRequestCode({ publicPaths: bad }), TypeError, JSON.stringify(bad).slice(0, 40));
    }
    const exact255 = "/" + "a".repeat(254);
    assert.equal(exact255.length, 255);
    const run255 = compileCloudFrontViewerRequest(generateCloudFrontViewerRequestCode({ publicPaths: [exact255] }));
    assert.equal(route(readerRequest({ uri: exact255 }), { router: run255 }).variant, VARIANTS.READER);
    assert.equal(route(readerRequest({ uri: exact255 + "a" }), { router: run255 }).variant, VARIANTS.ORIGIN);
  });

  test('["/", "/docs/api"] generates valid code and matches exactly', t => {
    const code = generateCloudFrontViewerRequestCode({ publicPaths: ["/", "/docs/api"] });
    const bytes = Buffer.byteLength(code, "utf8");
    t.diagnostic(`["/", "/docs/api"] build: ${bytes} bytes`);
    assert.ok(bytes <= MAX_CLOUDFRONT_FUNCTION_BYTES);
    const run = compileCloudFrontViewerRequest(code);
    assertReader(readerRequest({ uri: "/" }), "/", { router: run });
    assertReader(readerRequest({ uri: "/docs/api" }), "/docs/api", { router: run });
    for (const uri of ["/docs", "/docs/", "/docs/api/", "/docs/api/x", "//", "/pricing"]) assertOrigin(readerRequest({ uri }), uri, { router: run });
  });

  test("generator throws when the function would exceed 10240 bytes", () => {
    const many = Array.from({ length: 600 }, (_, i) => `/enrolled/page-number-${i}`);
    assert.throws(() => generateCloudFrontViewerRequestCode({ publicPaths: many }), RangeError);
  });

  test("custom publicPaths and lambdaOriginId are inlined exactly", () => {
    const run = compileCloudFrontViewerRequest(generateCloudFrontViewerRequestCode({ publicPaths: ["/docs/start"], lambdaOriginId: "custom-lambda" }));
    const opts = { router: run, knownOriginIds: ["custom-lambda"] };
    const ok = route(readerRequest({ uri: "/docs/start" }), opts);
    assert.equal(ok.variant, VARIANTS.READER);
    assert.equal(ok.runtime.selectedOriginId, "custom-lambda");
    assertOrigin(readerRequest({ uri: "/pricing" }), "not enrolled", opts);
    assertOrigin(readerRequest({ uri: "/docs/start/" }), "trailing slash", opts);
  });

  test("single routing path: only cf.selectRequestOriginById (inherits the distribution's Lambda OAC config)", () => {
    assert.doesNotMatch(CODE, /updateRequestOrigin/);
    assert.equal((CODE.match(/cf\.selectRequestOriginById\(O\)/g) || []).length, 1);
    assert.equal((CODE.match(/\bcf\./g) || []).length, 1, "no other cloudfront helper is used");
  });

  test("production module imports routing policy only from core/index.mjs (no source scraping, no fallback)", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./cloudfront-viewer-request.mjs", import.meta.url), "utf8");
    const imports = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)";/gm)].map(m => m[1]);
    assert.deepEqual(imports.sort(), ["../../core/index.mjs", "node:vm"]);
    assert.doesNotMatch(src, /readFileSync|core\/reader\.mjs|core\/policy\.mjs/);
    assert.doesNotMatch(src, /ChatGPT-User\|Claude-User/, "no copied reader regex alternation");
    assert.doesNotMatch(src, /"proxy-authorization"|"poppy-session"|"next-router-state-tree"|"x-middleware-subrequest"/, "no copied unsafe or framework header list");
  });
});

// ---------------------------------------------------------------------------

describe("fixtures are authentic", () => {
  test("cloudfront-js-2.0 viewer-request event shape", () => {
    const event = createViewerRequestEvent({
      uri: "/pricing?plan=team&plan=free",
      headers: { "User-Agent": "Claude-User/1.0", Accept: "text/html" },
      cookies: { session: "abc" },
    });
    assert.equal(event.version, "1.0");
    assert.equal(event.context.eventType, "viewer-request");
    assert.equal(event.request.uri, "/pricing");
    assert.deepEqual(event.request.querystring, { plan: { value: "team", multiValue: [{ value: "team" }, { value: "free" }] } });
    assert.deepEqual(event.request.headers["user-agent"], { value: "Claude-User/1.0" });
    assert.deepEqual(event.request.cookies, { session: { value: "abc" } });
    for (const name of Object.keys(event.request.headers)) assert.equal(name, name.toLowerCase());
  });

  test("cf runtime mock records origin decisions and rejects unknown origin IDs", () => {
    const runtime = createCloudFrontRuntime({ knownOriginIds: ["a"] });
    runtime.cf.selectRequestOriginById("a");
    runtime.cf.updateRequestOrigin({ domainName: DEFAULT_LAMBDA_ORIGIN_DOMAIN });
    assert.deepEqual(runtime.calls.map(c => c.fn), ["selectRequestOriginById", "updateRequestOrigin"]);
    assert.throws(() => runtime.cf.selectRequestOriginById("not-in-distribution"));
  });

  test("cache key ignores the selected origin and includes only configured headers", () => {
    const r = { uri: "/pricing", querystring: {}, headers: { [VARIANT_HEADER]: { value: "reader" } } };
    assert.equal(computeCacheKey(r, []), computeCacheKey({ ...r, headers: {} }, []));
    assert.notEqual(computeCacheKey(r, [VARIANT_HEADER]), computeCacheKey({ ...r, headers: { [VARIANT_HEADER]: { value: "origin" } } }, [VARIANT_HEADER]));
  });

  test("shared-cache storability: public only, never private/no-store/set-cookie", () => {
    assert.equal(isSharedCacheable({ status: 200, headers: { "cache-control": "public, max-age=60" } }), true);
    assert.equal(isSharedCacheable({ status: 200, headers: { "cache-control": "private, no-store" } }), false);
    assert.equal(isSharedCacheable({ status: 200, headers: { "cache-control": "public, no-store" } }), false);
    assert.equal(isSharedCacheable({ status: 200, headers: { "cache-control": "max-age=60" } }), false);
    assert.equal(isSharedCacheable({ status: 200, headers: { "cache-control": "public", "set-cookie": "a=b" } }), false);
  });

  test("simulator runs the generated code by default", () => {
    const { simulator } = createScenario();
    assert.equal(simulator.generatedCode, CODE);
  });

  test("Lambda Function URL AWS_IAM delivery: verifies SigV4, strips authorization, fills requestContext.authorizer.iam", () => {
    const wire = {
      method: "GET", uri: "/pricing", querystring: {}, cookies: {},
      headers: {
        authorization: { value: "AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE/20261220/us-east-1/lambda/aws4_request, SignedHeaders=host, Signature=0" },
        "x-amz-date": { value: "20261220T000000Z" }, "x-amz-content-sha256": { value: "e3b0" }, host: { value: DEFAULT_LAMBDA_ORIGIN_DOMAIN },
      },
    };
    const ok = deliverToLambdaFunctionUrl(wire);
    assert.equal(ok.ok, true);
    assert.equal(ok.invocation.headers.authorization, undefined);
    assert.equal(typeof ok.invocation.requestContext.authorizer.iam.accountId, "string");
    assert.equal(wire.headers.authorization.value.startsWith("AWS4-HMAC-SHA256"), true, "wire request is not mutated");
    const unsigned = deliverToLambdaFunctionUrl({ ...wire, headers: { host: wire.headers.host } });
    assert.equal(unsigned.ok, false);
    assert.equal(unsigned.response.status, 403);
    const viewerBearer = deliverToLambdaFunctionUrl({ ...wire, headers: { ...wire.headers, authorization: { value: "Bearer x" } } });
    assert.equal(viewerBearer.ok, false, "a viewer credential is not SigV4: AWS_IAM rejects it");
  });
});

// ---------------------------------------------------------------------------

describe("default enrolled behavior: CachingDisabled + AllViewerExceptHostHeader + all 7 methods", () => {
  const FRAMEWORK = ["rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch",
    "next-action", "x-nextjs-data", "x-middleware-subrequest"];

  test("ENROLLED_DEFAULT_BEHAVIOR_POLICY equals the managed policy IDs used by the template", () => {
    const fromIds = behaviorPolicyFromCloudFrontIds({
      cachePolicyId: MANAGED_CACHING_DISABLED_ID, originRequestPolicyId: MANAGED_ALL_VIEWER_EXCEPT_HOST_ID, allowedMethods: ALL_METHODS,
    });
    assert.deepEqual(fromIds, normalizeBehaviorPolicy(ENROLLED_DEFAULT_BEHAVIOR_POLICY));
    assert.equal(MANAGED_CACHING_DISABLED_ID, "4135ea2d-6df8-44a3-9df3-4b5a84be39ad");
    assert.equal(MANAGED_ALL_VIEWER_ID, "216adef6-5c7f-47e4-b989-5492eafa07d3");
    assert.equal(MANAGED_ALL_VIEWER_EXCEPT_HOST_ID, "b689b0a8-53d0-40ab-baf2-68738e2966ac");
    assert.deepEqual([...ALL_METHODS], ["GET", "HEAD", "OPTIONS", "PUT", "PATCH", "POST", "DELETE"]);
    const { simulator } = createScenario();
    assert.equal(simulator.policyMode, "behaviorPolicy");
    assert.equal(simulator.policy.cachingDisabled, true);
  });

  const bypassCases = [
    { id: "browser session cookie", input: browserRequest({ cookies: { kestrel_session: "abc" } }), check: r => assert.equal(r.cookies.kestrel_session.value, "abc") },
    { id: "reader with session cookie", input: readerRequest({ cookies: { kestrel_session: "abc" } }), check: r => assert.equal(r.cookies.kestrel_session.value, "abc") },
    { id: "raw cookie header", input: readerRequest({ cookieHeader: "kestrel_session=abc" }), check: r => assert.equal(r.headers.cookie.value, "kestrel_session=abc") },
    { id: "viewer Authorization", input: readerRequest({ headers: { Authorization: "Bearer viewer-token" } }), check: r => assert.equal(r.headers.authorization.value, "Bearer viewer-token") },
    { id: "?billing=annual", input: readerRequest({ uri: "/pricing?billing=annual" }), check: r => assert.deepEqual(r.querystring, { billing: { value: "annual" } }) },
    { id: "?plan=team", input: readerRequest({ uri: "/pricing?plan=team" }), check: r => assert.deepEqual(r.querystring, { plan: { value: "team" } }) },
    ...FRAMEWORK.map(h => ({ id: `framework ${h}`, input: readerRequest({ headers: { [h]: "1" } }), check: r => assert.equal(r.headers[h].value, "1") })),
    {
      id: "CORS OPTIONS preflight",
      input: readerRequest({ method: "OPTIONS", headers: { Origin: "https://app.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } }),
      check: r => {
        assert.equal(r.method, "OPTIONS");
        assert.equal(r.headers.origin.value, "https://app.example");
        assert.equal(r.headers["access-control-request-method"].value, "POST");
        assert.equal(r.headers["access-control-request-headers"].value, "content-type");
      },
    },
    { id: "POST", input: readerRequest({ method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" } }), check: r => { assert.equal(r.method, "POST"); assert.equal(r.headers["content-type"].value, "application/x-www-form-urlencoded"); } },
    { id: "Cache-Control no-transform", input: readerRequest({ headers: { "Cache-Control": "no-transform" } }), check: r => assert.equal(r.headers["cache-control"].value, "no-transform") },
    { id: "malformed quoted Cache-Control", input: readerRequest({ headers: { "Cache-Control": 'ext="unclosed, no-transform' } }), check: r => assert.equal(r.headers["cache-control"].value, 'ext="unclosed, no-transform') },
  ];

  for (const c of bypassCases) {
    test(`${c.id}: bypasses Lambda and reaches the site origin intact, Host = site origin domain`, async () => {
      const { simulator, siteHandler, lambdaHandler } = createScenario();
      const out = await simulator.request(c.input);
      assert.equal(out.cacheStatus, "Bypass");
      assert.equal(out.variant, VARIANTS.ORIGIN);
      assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID);
      assert.equal(lambdaHandler.calls.length, 0, "zero Lambda invocations");
      assert.equal(siteHandler.calls.length, 1);
      const r = siteHandler.calls[0];
      assert.equal(out.viewerHeadersBefore.host.value, DEFAULT_HOST);
      assert.equal(r.headers.host.value, DEFAULT_SITE_ORIGIN_DOMAIN, "viewer Host is never forwarded");
      assert.equal(r.headers[VARIANT_HEADER].value, VARIANTS.ORIGIN, "x-marque-variant forwarded as written by the function");
      c.check(r);
      assert.equal(simulator.cache.size, 0);
    });
  }

  test("Browser -> Reader -> Browser and Reader -> Browser -> Reader: no shared cache, never mixed", async () => {
    for (const order of [["b", "r", "b", "r", "b"], ["r", "b", "r", "b", "r"]]) {
      const { simulator, siteHandler, lambdaHandler } = createScenario();
      for (const who of order) {
        const out = await simulator.request(who === "b" ? browserRequest() : readerRequest());
        assert.equal(out.cacheStatus, "Bypass");
        assert.equal(out.stored, false);
        assert.equal(out.response.body, who === "b" ? ORIGIN_HTML : READER_HTML, order.join(""));
      }
      assert.equal(simulator.cache.size, 0);
      assert.equal(siteHandler.calls.length, order.filter(x => x === "b").length);
      assert.equal(lambdaHandler.calls.length, order.filter(x => x === "r").length);
    }
  });

  test("eligible reader reaching Lambda: no viewer cookies, credentials, query or unsafe headers; variant + SigV4 + Lambda Host", async () => {
    const { simulator, lambdaHandler } = createScenario();
    const out = await simulator.request(readerRequest({ headers: { Accept: "text/html", "Accept-Language": "en" } }));
    assert.equal(out.servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
    const wire = out.originRequest;
    assert.deepEqual(wire.cookies, {});
    assert.deepEqual(wire.querystring, {});
    for (const h of core.UNSAFE_REQUEST_HEADERS) if (h !== "authorization") assert.equal(wire.headers[h], undefined, h);
    assert.match(wire.headers.authorization.value, /^AWS4-HMAC-SHA256 Credential=/);
    assert.ok(wire.headers["x-amz-date"] && wire.headers["x-amz-content-sha256"]);
    assert.equal(wire.headers.host.value, DEFAULT_LAMBDA_ORIGIN_DOMAIN);
    assert.equal(wire.headers[VARIANT_HEADER].value, VARIANTS.READER);
    const seen = lambdaHandler.calls[0];
    assert.equal(seen.headers.authorization, undefined, "Lambda strips authorization after SigV4 verification");
    assert.ok(seen.requestContext.authorizer.iam.userArn);
    for (const h of core.UNSAFE_REQUEST_HEADERS) assert.equal(seen.headers[h], undefined, `user code: ${h}`);
  });

  test("Cache-Control: valid quoted value routes to Lambda; malformed quote stays on the site", async () => {
    const { simulator } = createScenario();
    assert.equal((await simulator.request(readerRequest({ headers: { "Cache-Control": 'ext="a, no-transform", max-age=0' } }))).servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
    assert.equal((await simulator.request(readerRequest({ headers: { "Cache-Control": 'ext="a, no-transform"' } }))).servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
    assert.equal((await simulator.request(readerRequest({ headers: { "Cache-Control": 'ext="unclosed, no-transform' } }))).servedBy, DEFAULT_SITE_ORIGIN_ID);
  });

  test("negative control: Managed-AllViewer forwards the viewer Host, which the AWS_IAM Function URL rejects", async () => {
    const policy = behaviorPolicyFromCloudFrontIds({ cachePolicyId: MANAGED_CACHING_DISABLED_ID, originRequestPolicyId: MANAGED_ALL_VIEWER_ID, allowedMethods: ALL_METHODS });
    const { simulator, siteHandler, lambdaHandler } = createScenario({ behaviorPolicy: policy });
    const reader = await simulator.request(readerRequest());
    assert.equal(reader.originRequest.headers.host.value, DEFAULT_HOST, "viewer Host forwarded and signed");
    assert.equal(reader.response.status, 403);
    assert.equal(lambdaHandler.calls.length, 0);
    await simulator.request(browserRequest());
    assert.equal(siteHandler.calls[0].headers.host.value, DEFAULT_HOST, "site origin also receives the viewer Host under AllViewer");
  });
});

describe("simulator policy fidelity (no hidden forwarding, keying or methods)", () => {
  test("restrictive policy (no origin request policy, QueryString/Cookie none) strips query strings and cookies", async () => {
    const policy = behaviorPolicyFromCloudFrontIds({ cachePolicyId: MANAGED_CACHING_OPTIMIZED_ID, allowedMethods: ["GET", "HEAD"] });
    assert.equal(policy.originRequestQueryStrings, "none");
    assert.equal(policy.originRequestCookies, "none");
    const { simulator, siteHandler } = createScenario({ behaviorPolicy: policy });
    const a = await simulator.request(browserRequest({ uri: "/pricing?plan=team", cookies: { s: "1" }, cookieHeader: "s=1", headers: { Authorization: "Bearer x", "X-Custom": "y" } }));
    const r = siteHandler.calls[0];
    assert.deepEqual(r.querystring, {}, "query string stripped");
    assert.deepEqual(r.cookies, {}, "cookies stripped");
    assert.equal(r.headers.cookie, undefined);
    assert.equal(r.headers.authorization, undefined, "not in the cache key, not forwarded");
    assert.equal(r.headers["x-custom"], undefined);
    assert.equal(r.headers.host.value, DEFAULT_SITE_ORIGIN_DOMAIN);
    // Query string not in the cache key: ?plan=free hits the object cached for ?plan=team.
    const b = await simulator.request(browserRequest({ uri: "/pricing?plan=free" }));
    assert.equal(a.cacheStatus, "Miss");
    assert.equal(b.cacheStatus, "Hit");
    assert.equal(a.cacheKey, b.cacheKey);
  });

  test("the same restrictive policy applies to the Lambda origin (per behavior, not per origin)", async () => {
    const { simulator, lambdaHandler } = createScenario({
      behaviorPolicy: { allowedMethods: ["GET", "HEAD"], cachingDisabled: true, originRequestHeaders: "whitelist", originRequestWhitelistHeaders: ["user-agent"] },
      viewerRequestRouter: naiveRouter,
    });
    const out = await simulator.request(readerRequest({ uri: "/pricing?x=1", cookies: { s: "1" }, headers: { Accept: "text/html" } }));
    assert.deepEqual(out.originRequest.querystring, {});
    assert.deepEqual(out.originRequest.cookies, {});
    assert.equal(out.originRequest.headers.accept, undefined);
    assert.ok(out.originRequest.headers["user-agent"]);
    assert.equal(lambdaHandler.calls.length, 1);
  });

  test("cacheKeyQueryStrings 'all' vs 'none' controls whether the query is in the key", () => {
    const r = { uri: "/pricing", querystring: { a: { value: "1" } }, headers: {} };
    const empty = { ...r, querystring: {} };
    assert.notEqual(computeCacheKey(r, [], { queryStrings: "all" }), computeCacheKey(empty, [], { queryStrings: "all" }));
    assert.equal(computeCacheKey(r, [], { queryStrings: "none" }), computeCacheKey(empty, [], { queryStrings: "none" }));
  });

  test("AllowedMethods is enforced: a disallowed method gets 403 with no function run and no origin call", async () => {
    let routerCalls = 0;
    const counting = (event, cf, config) => { routerCalls++; return compileCloudFrontViewerRequest(CODE)(event, cf, config); };
    const { simulator, siteHandler, lambdaHandler } = createScenario({
      behaviorPolicy: { ...PARTITIONED_CACHE_BEHAVIOR_POLICY, allowedMethods: ["GET", "HEAD"] }, viewerRequestRouter: counting,
    });
    for (const method of ["POST", "OPTIONS", "PUT", "PATCH", "DELETE"]) {
      const out = await simulator.request(readerRequest({ method }));
      assert.equal(out.response.status, 403, method);
    }
    assert.equal(routerCalls, 0);
    assert.equal(siteHandler.calls.length + lambdaHandler.calls.length, 0);
    assert.equal((await simulator.request(readerRequest({ method: "HEAD" }))).servedBy, DEFAULT_SITE_ORIGIN_ID);
  });

  test("cachingDisabled never looks up or stores", async () => {
    const { simulator, siteHandler } = createScenario();
    for (let i = 0; i < 3; i++) assert.equal((await simulator.request(browserRequest())).cacheStatus, "Bypass");
    assert.equal(siteHandler.calls.length, 3);
    assert.equal(simulator.cache.size, 0);
  });

  test("strict mode rejects per-origin forwardHeaders; legacy mode (no behaviorPolicy) is explicit", () => {
    const handlers = { defaultOrigin: { handler: createSiteOriginHandler(), forwardHeaders: ["user-agent"] }, lambdaOrigin: { handler: createLambdaOriginHandler() } };
    assert.throws(() => createCloudFrontCacheSimulator({ behaviorPolicy: ENROLLED_DEFAULT_BEHAVIOR_POLICY, ...handlers }), TypeError);
    const legacy = createCloudFrontCacheSimulator(handlers);
    assert.equal(legacy.policyMode, "legacy");
  });

  test("policy validation and unknown managed IDs", () => {
    assert.throws(() => normalizeBehaviorPolicy({ originRequestHeaders: "everything" }), TypeError);
    assert.throws(() => normalizeBehaviorPolicy({ originRequestCookies: "some" }), TypeError);
    assert.throws(() => normalizeBehaviorPolicy({ allowedMethods: ["TRACE"] }), TypeError);
    assert.throws(() => normalizeBehaviorPolicy({ cachingDisabled: true, cacheKeyHeaders: [VARIANT_HEADER] }), TypeError);
    assert.throws(() => behaviorPolicyFromCloudFrontIds({ cachePolicyId: "custom-id" }), TypeError);
    assert.throws(() => behaviorPolicyFromCloudFrontIds({ cachePolicyId: MANAGED_CACHING_DISABLED_ID, originRequestPolicyId: "custom" }), TypeError);
  });
});

// ---------------------------------------------------------------------------

describe("optional partitioned-cache mode, negative controls (no x-marque-variant in cache key)", () => {
  test("Human -> Reader: origin switch alone serves the cached browser page to the reader", async () => {
    const { simulator, lambdaHandler } = createScenario({ cacheKeyHeaders: [] });
    assert.equal((await simulator.request(browserRequest())).cacheStatus, "Miss");
    const reader = await simulator.request(readerRequest());
    assert.equal(reader.selectedOriginId, DEFAULT_LAMBDA_ORIGIN_ID, "generated code did pick Lambda");
    assert.equal(reader.variant, VARIANTS.READER);
    assert.equal(reader.cacheStatus, "Hit");
    assert.equal(reader.storedFromOriginId, DEFAULT_SITE_ORIGIN_ID);
    assert.equal(reader.response.body, ORIGIN_HTML, "variants mixed: reader got browser cache");
    assert.equal(lambdaHandler.calls.length, 0);
  });

  test("Reader -> Human with a misconfigured cacheable Lambda: browsers get the reader page", async () => {
    const { simulator } = createScenario({ cacheKeyHeaders: [], lambdaCacheable: true });
    assert.equal((await simulator.request(readerRequest())).response.body, READER_HTML);
    const human = await simulator.request(browserRequest());
    assert.equal(human.cacheStatus, "Hit");
    assert.equal(human.response.body, READER_HTML, "variants mixed: browser got reader HTML");
  });
});

describe("optional partitioned-cache mode: x-marque-variant in the cache key", () => {
  test("Human -> Reader -> Human: miss, miss, hit; never mixed", async () => {
    const { simulator, siteHandler, lambdaHandler } = createScenario({ behaviorPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY });
    const h1 = await simulator.request(browserRequest());
    const r1 = await simulator.request(readerRequest());
    const h2 = await simulator.request(browserRequest());
    assert.deepEqual([h1.cacheStatus, r1.cacheStatus, h2.cacheStatus], ["Miss", "Miss", "Hit"]);
    assert.equal(h1.response.body, ORIGIN_HTML);
    assert.equal(h2.response.body, ORIGIN_HTML);
    assert.equal(h2.storedFromOriginId, DEFAULT_SITE_ORIGIN_ID);
    assert.equal(r1.response.body, READER_HTML);
    assert.equal(r1.servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
    assert.equal(r1.stored, false);
    assert.equal(r1.response.headers["cache-control"], "private, no-store");
    assert.match(r1.response.headers.vary, /\bUser-Agent\b/);
    assert.equal(siteHandler.calls.length, 1);
    assert.equal(lambdaHandler.calls.length, 1);
    assert.notEqual(h1.cacheKey, r1.cacheKey);
  });

  test("Reader -> Human -> Reader: reader never served from browser cache", async () => {
    const { simulator, siteHandler, lambdaHandler } = createScenario({ behaviorPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY });
    const r1 = await simulator.request(readerRequest());
    const h1 = await simulator.request(browserRequest());
    const r2 = await simulator.request(readerRequest());
    assert.equal(r1.response.body, READER_HTML);
    assert.equal(h1.response.body, ORIGIN_HTML);
    assert.equal(r2.response.body, READER_HTML);
    assert.equal(r2.cacheStatus, "Miss");
    assert.equal(siteHandler.calls.length, 1);
    assert.equal(lambdaHandler.calls.length, 2);
    assert.ok([...simulator.cache.values()].every(v => v.originId === DEFAULT_SITE_ORIGIN_ID));
  });

  test("browser cache hit after a warm origin partition, then reader still misses to Lambda", async () => {
    const { simulator } = createScenario({ behaviorPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY });
    await simulator.request(browserRequest());
    assert.equal((await simulator.request(browserRequest())).cacheStatus, "Hit");
    const r = await simulator.request(readerRequest());
    assert.equal(r.cacheStatus, "Miss");
    assert.equal(r.response.body, READER_HTML);
  });

  test("long alternating run with every reader UA keeps both partitions clean", async () => {
    const { simulator } = createScenario({ behaviorPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY });
    const readers = Object.values(READER_USER_AGENTS);
    for (let i = 0; i < 12; i++) {
      const isReader = i % 2 === 1;
      const out = await simulator.request(isReader ? readerRequest({ userAgent: readers[i % readers.length] }) : browserRequest());
      assert.equal(out.response.body, isReader ? READER_HTML : ORIGIN_HTML, `step ${i}`);
    }
  });

  test("defense in depth: even a cacheable Lambda response cannot reach browsers", async () => {
    const { simulator } = createScenario({ behaviorPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY, lambdaCacheable: true });
    await simulator.request(readerRequest());
    assert.equal((await simulator.request(browserRequest())).response.body, ORIGIN_HTML);
  });
});

// ---------------------------------------------------------------------------

describe("client spoofing of x-marque-variant is overwritten", () => {
  test("browser sending x-marque-variant: reader gets origin and the site origin", async () => {
    assertOrigin(browserRequest({ headers: { [VARIANT_HEADER]: "reader" } }), "spoofed browser");
    const { simulator, lambdaHandler } = createScenario({ lambdaCacheable: true });
    await simulator.request(readerRequest());
    const spoof = await simulator.request(browserRequest({ headers: { "X-Marque-Variant": "reader" } }));
    assert.equal(spoof.viewerHeadersBefore[VARIANT_HEADER].value, "reader");
    assert.equal(spoof.variant, VARIANTS.ORIGIN);
    assert.equal(spoof.servedBy, DEFAULT_SITE_ORIGIN_ID);
    assert.equal(spoof.response.body, ORIGIN_HTML);
    assert.equal(lambdaHandler.calls.length, 1);
  });

  test("eligible reader sending x-marque-variant: origin gets reader and Lambda", async () => {
    assertReader(readerRequest({ headers: { [VARIANT_HEADER]: "origin" } }), "spoofed reader");
    const { simulator } = createScenario();
    await simulator.request(browserRequest());
    const r = await simulator.request(readerRequest({ headers: { [VARIANT_HEADER]: "origin" } }));
    assert.equal(r.variant, VARIANTS.READER);
    assert.equal(r.response.body, READER_HTML);
  });

  test("arbitrary spoofed values never survive", () => {
    for (const spoof of ["", "READER", "reader ", "anything", "origin,reader"]) {
      for (const base of [browserRequest(), readerRequest()]) {
        assert.equal(route({ ...base, headers: { [VARIANT_HEADER]: spoof } }).variant, route(base).variant);
      }
    }
  });
});

// ---------------------------------------------------------------------------

describe("viewer credentials and core UNSAFE_REQUEST_HEADERS bypass Lambda BEFORE OAC signing", () => {
  const authValues = {
    Bearer: "Bearer eyJhbGciOiJIUzI1NiJ9.e30.dummy",
    Basic: "Basic dXNlcjpwYXNz",
    custom: "Komodo token=abc123",
    "viewer SigV4": "AWS4-HMAC-SHA256 Credential=AKIAVIEWER/20261220/us-east-1/execute-api/aws4_request",
    empty: "",
  };
  for (const [label, value] of Object.entries(authValues)) {
    test(`Authorization (${label}) stays on the site origin with the credential intact`, async () => {
      assertOrigin(readerRequest({ headers: { Authorization: value } }), `authorization ${label}`);
      const { simulator, siteHandler, lambdaHandler } = createScenario();
      const out = await simulator.request(readerRequest({ headers: { Authorization: value } }));
      assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID);
      assert.equal(lambdaHandler.calls.length, 0);
      assert.equal(siteHandler.calls[0].headers.authorization.value, value);
    });
  }

  test("cookies in event.request.cookies and in headers.cookie bypass", () => {
    assertOrigin(readerRequest({ cookies: { session: "abc" } }), "request.cookies");
    assertOrigin(readerRequest({ cookies: { empty: "" } }), "request.cookies empty value");
    assertOrigin(readerRequest({ cookieHeader: "session=abc" }), "headers.cookie");
    assertOrigin(readerRequest({ cookieHeader: "" }), "headers.cookie empty");
  });

  test("every core UNSAFE_REQUEST_HEADERS entry, conditional header and the loop guard bypass", () => {
    for (const name of BYPASS_HEADERS) assertOrigin(readerRequest({ headers: { [name]: "x" } }), name);
  });

  test("conditional reader requests go to the site with the validator intact, and never select the Lambda", async () => {
    // Deliberately literal, not imported.
    const conditional = {
      "If-Match": '"v1"', "If-None-Match": 'W/"v1", "v2"',
      "If-Modified-Since": "Sat, 19 Dec 2026 12:00:00 GMT", "If-Unmodified-Since": "Sat, 19 Dec 2026 12:00:00 GMT",
    };
    assert.deepEqual([...CONDITIONAL_REQUEST_HEADERS].sort(), Object.keys(conditional).map(n => n.toLowerCase()).sort());
    for (const [name, value] of Object.entries(conditional)) {
      for (const accept of ["text/html", "text/markdown"]) {
        for (const v of [value, "", "*"]) assertOrigin(readerRequest({ headers: { Accept: accept, [name]: v } }), `${name}: ${v}`);
        const { simulator, siteHandler, lambdaHandler } = createScenario();
        const out = await simulator.request(readerRequest({ headers: { Accept: accept, [name]: value } }));
        assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID, name);
        assert.equal(lambdaHandler.calls.length, 0, name);
        assert.equal(siteHandler.calls[0].headers[name.toLowerCase()].value, value);
      }
    }
    assertReader(readerRequest(), "control: without a validator the reader is routed");
  });

  test("eligible reader: OAC SigV4 on the wire; Lambda user code sees no authorization, only requestContext.authorizer.iam", async () => {
    const { simulator, lambdaHandler } = createScenario();
    const r = await simulator.request(readerRequest());
    assert.match(r.originRequest.headers.authorization.value, /^AWS4-HMAC-SHA256 Credential=/);
    assert.equal(r.originRequest.headers.host.value, DEFAULT_LAMBDA_ORIGIN_DOMAIN);
    const seen = lambdaHandler.calls[0];
    assert.equal(seen.headers.authorization, undefined);
    assert.ok(seen.requestContext.authorizer.iam.userArn);
    assert.equal(seen.headers[VARIANT_HEADER].value, VARIANTS.READER);
  });

  test("negative control: a router that ignores Authorization lets OAC overwrite the viewer credential", async () => {
    const { simulator, lambdaHandler } = createScenario({ viewerRequestRouter: naiveRouter });
    const r = await simulator.request(readerRequest({ headers: { Authorization: "Bearer viewer-secret" } }));
    assert.match(r.originRequest.headers.authorization.value, /^AWS4-HMAC-SHA256 /, "wire carries SigV4, not the viewer credential");
    assert.equal(lambdaHandler.calls[0].headers.authorization, undefined, "Lambda never learns the viewer was authenticated");
  });

  test("without OAC signing the AWS_IAM Function URL rejects the request with 403", async () => {
    const { simulator, lambdaHandler } = createScenario({ lambdaOac: false });
    const r = await simulator.request(readerRequest());
    assert.equal(r.response.status, 403);
    assert.equal(lambdaHandler.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------

describe("eligibility: exact public paths and request shape", () => {
  test("eligible readers on exact public paths route to Lambda", () => {
    for (const uri of DEFAULT_PUBLIC_PATHS) {
      for (const [name, ua] of Object.entries(READER_USER_AGENTS)) assertReader({ uri, userAgent: ua }, `${uri} ${name}`);
    }
  });

  test("non-exact paths stay on the default origin", () => {
    for (const uri of ["/pricing/", "/pricing?preview=1", "/pricing?preview", "/app", "/pricing/sub", "/PRICING", "/Pricing",
                       "//pricing", "/pric%69ng", "/guides", "/guides/migration/", "/", "/pricing.html", "/__proto__", "/constructor"]) {
      assertOrigin(readerRequest({ uri }), uri);
    }
  });

  test("bare '?' (/pricing?) means no query parameters, in parity with core.shouldOptimize", () => {
    // CloudFront Functions expose only the parsed querystring map, which is empty
    // for a bare "?". core/policy.mjs agrees: url.search is "" for a bare "?", so
    // it is not a query string. Both layers therefore treat it like "/pricing".
    const event = createViewerRequestEvent(readerRequest({ uri: "/pricing?" }));
    assert.deepEqual(event.request.querystring, {});
    assertReader(readerRequest({ uri: "/pricing?" }), "bare ?");
    const ua = { "user-agent": "Claude-User/1.0" };
    assert.equal(core.shouldOptimize(new Request("https://kestrel.example/pricing?", { headers: ua }), [...DEFAULT_PUBLIC_PATHS]), true);
    assert.equal(core.shouldOptimize(new Request("https://kestrel.example/pricing?preview=1", { headers: ua }), [...DEFAULT_PUBLIC_PATHS]), false);
    assertOrigin(readerRequest({ uri: "/pricing?preview=1" }), "real query");
  });

  test("query strings via querystring map stay on the default origin", () => {
    assertOrigin(readerRequest({ querystring: { preview: "1" } }), "querystring map");
    assertOrigin(readerRequest({ querystring: { utm_source: "" } }), "empty-valued query");
  });

  test("non-GET methods stay on the default origin", () => {
    for (const method of ["POST", "HEAD", "PUT", "DELETE", "OPTIONS", "PATCH", "get"]) assertOrigin(readerRequest({ method }), method);
  });

  test("Range, Poppy-Session and Cache-Control: no-transform stay on the default origin", () => {
    assertOrigin(readerRequest({ headers: { Range: "bytes=0-10" } }), "range");
    assertOrigin(readerRequest({ headers: { "Poppy-Session": "opaque" } }), "poppy-session");
    assertOrigin(readerRequest({ headers: { "Cache-Control": "no-transform" } }), "no-transform");
    assertOrigin(readerRequest({ headers: { "Cache-Control": "max-age=0, No-Transform" } }), "no-transform mixed");
    assertOrigin(readerRequest({ headers: { "Cache-Control": { value: "max-age=0", multiValue: [{ value: "max-age=0" }, { value: "no-transform" }] } } }), "multiValue");
    assertReader(readerRequest({ headers: { "Cache-Control": "max-age=0" } }), "harmless cache-control");
  });

  test("well-formed Cache-Control parsing matches core directives(), including quoted commas", () => {
    for (const cc of ['foo="a,no-transform"', 'foo="a\\"", no-transform', 'ext="a, no-transform", max-age=0', "no-transform=1",
                      " no-transform ", "x-no-transform", "no-transformx", "max-age=0,,no-transform", 'ext="ok", max-age=0']) {
      const expectOrigin = !coreAllows(cc);
      const { variant } = route(readerRequest({ headers: { "Cache-Control": cc } }));
      assert.equal(variant, expectOrigin ? VARIANTS.ORIGIN : VARIANTS.READER, cc);
    }
  });

  test("malformed quoted Cache-Control fails safe to origin (unclosed quote or trailing escape)", async () => {
    // Both the generated noTransform() (return q||x) and core's parseDirectives()
    // treat an unterminated quote or escape as unsafe.
    for (const cc of ['ext="unclosed, no-transform', 'ext="unclosed', 'ext="a\\', 'foo="a\\",no-transform', 'max-age=0, ext="']) {
      assertOrigin(readerRequest({ headers: { "Cache-Control": cc } }), `malformed ${cc}`);
      assert.equal(coreAllows(cc), false, `core.shouldOptimize also fails closed on ${cc}`);
    }
    const { simulator, lambdaHandler } = createScenario();
    const out = await simulator.request(readerRequest({ headers: { "Cache-Control": 'ext="unclosed, no-transform' } }));
    assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID);
    assert.equal(lambdaHandler.calls.length, 0);
    // A valid quoted value containing ", no-transform" is an extension value, not the directive.
    assertReader(readerRequest({ headers: { "Cache-Control": 'ext="a, no-transform", max-age=0' } }), "valid quoted");
    assert.equal(coreAllows('ext="a, no-transform", max-age=0'), true, "core agrees on the valid quoted value");
  });

  test("even-count malformed quotes cannot swallow no-transform (RFC 9111 token[=(token|quoted-string)])", async t => {
    const malformed = [
      'ext="unclosed, no-transform, other="unclosed', // two unclosed quotes: closing " followed by a token
      'max-age=0, "no-transform"',                    // quote not right after "="
      'ext=a"b, no-transform, c"d',                   // quote inside an unquoted token value
      'ext="ok"x, max-age=0',                         // text after a closing quote
      '"max-age=0"',                                  // quoted directive name
      'ext="a\\',                                     // dangling escape
      'ext="unclosed',                                // odd-count unclosed
    ];
    for (const cc of malformed) {
      assertOrigin(readerRequest({ headers: { "Cache-Control": cc } }), `malformed ${cc}`);
      t.diagnostic(`core.shouldOptimize(${JSON.stringify(cc)}) = ${coreAllows(cc)}`);
    }
    const { simulator, lambdaHandler } = createScenario();
    for (const cc of malformed.slice(0, 3)) {
      const out = await simulator.request(readerRequest({ headers: { "Cache-Control": cc } }));
      assert.equal(out.variant, VARIANTS.ORIGIN, cc);
      assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID, cc);
    }
    assert.equal(lambdaHandler.calls.length, 0);

    const valid = [
      'ext="a, no-transform", max-age=0',
      'ext="a\\"b, c", max-age=0',
      'ext="a" , max-age=0',
      'ext= "a", max-age=0',
      'max-age=0, ext=""',
      'ext="no-transform"',
      "max-age=0",
      "",
    ];
    for (const cc of valid) {
      assertReader(readerRequest({ headers: { "Cache-Control": cc } }), `valid ${cc}`);
      assert.equal(coreAllows(cc), true, `core agrees on valid ${cc}`);
    }
    for (const cc of ['ext="a", no-transform', "max-age=0, No-Transform", 'ext="a\\"b, c", no-transform']) {
      assertOrigin(readerRequest({ headers: { "Cache-Control": cc } }), `real directive after valid quoted value: ${cc}`);
      assert.equal(coreAllows(cc), false, `core agrees on ${cc}`);
    }
  });

  test("Cache-Control parity with core parseDirectives() and shouldOptimize(): valid and invalid fixtures", () => {
    const fixtures = [
      // valid
      'ext="a, no-transform", max-age=0', 'ext="a\\"b, c", max-age=0', 'ext="a" , max-age=0', 'ext= "a"', 'ext = "a"',
      'max-age=0', 'max-age=0, public', ' , ,max-age=0,, ', 'ext=""', 'ext="no-transform"', "ext=a.b-c_d~e", "a=b,c=d",
      "no-transform", "No-Transform", "max-age=0, no-transform", "no-transform=1", 'no-transform="x"', 'ext="a", no-transform',
      "x-no-transform", "no-transformx", "", " ", ",",
      // invalid (core: malformed)
      'ext="unclosed, no-transform, other="unclosed', 'max-age=0, "no-transform"', 'ext=a"b, no-transform, c"d',
      'ext="ok"x', 'ext="ok"x, max-age=0', "ext=", "ext= ", "ext=,max-age=0", 'ext="a\\', 'ext="unclosed', '"max-age=0"',
      "=a", "max age", "ext=a b", "ext=a/b", "ext=a\\b", "max-age=0;", "ext=(a)", "ext=a=b", '\\"', "ext=\u00e9",
      'max-age=0, ext="', 'a="unterminated, no-transform', 'foo="a\\",no-transform', 'ext="a"b"c"',
    ];
    let mismatches = 0;
    for (const cc of fixtures) {
      const parsed = parseDirectives(cc);
      const coreRejects = parsed.malformed || parsed.names.has("no-transform");
      assert.equal(coreAllows(cc), !coreRejects, `core.shouldOptimize agrees with parseDirectives on ${JSON.stringify(cc)}`);
      const { variant, runtime } = route(readerRequest({ headers: { "Cache-Control": cc } }));
      if (coreRejects) {
        assert.equal(variant, VARIANTS.ORIGIN, `core rejects ${JSON.stringify(cc)}: CloudFront must not route to reader`);
        assert.equal(runtime.switched, false);
      } else {
        assert.equal(variant, VARIANTS.READER, `core accepts ${JSON.stringify(cc)}: CloudFront routes to reader`);
      }
      if ((variant === VARIANTS.READER) === coreRejects) mismatches++;
    }
    assert.equal(mismatches, 0);
  });

  test("Cache-Control parity fuzz: generated code never routes to reader when core rejects (and agrees exactly)", () => {
    // Deterministic generator over the characters that matter to the grammar.
    const parts = ["no-transform", "max-age", "ext", "a", "0", "=", '"', "\\", ",", " ", "\t", "/", ";", "-", "x"];
    let seed = 0x2f6e2b1;
    const rand = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    let readerWhenCoreRejects = 0;
    let originWhenCoreAccepts = 0;
    const N = 4000;
    for (let t = 0; t < N; t++) {
      let cc = "";
      const len = 1 + rand(8);
      for (let j = 0; j < len; j++) cc += parts[rand(parts.length)];
      const parsed = parseDirectives(cc);
      const coreRejects = parsed.malformed || parsed.names.has("no-transform");
      const reader = route(readerRequest({ headers: { "Cache-Control": cc } })).variant === VARIANTS.READER;
      if (reader && coreRejects) { readerWhenCoreRejects++; assert.fail(`reader but core rejects: ${JSON.stringify(cc)}`); }
      if (!reader && !coreRejects) { originWhenCoreAccepts++; assert.fail(`origin but core accepts: ${JSON.stringify(cc)}`); }
    }
    assert.equal(readerWhenCoreRejects + originWhenCoreAccepts, 0);
  });

  test("Next.js / RSC framework headers bypass to the site origin before the Origin Request Policy drops them", async () => {
    for (const name of EXPECTED_FRAMEWORK_HEADERS) {
      assert.ok(core.UNSAFE_REQUEST_HEADERS.includes(name), `${name} is core policy`);
      assert.ok(CODE.includes(JSON.stringify(name)), `${name} inlined`);
      assert.ok(!LAMBDA_ORIGIN_REQUEST_HEADERS.includes(name), `${name} would never reach Lambda`);
      assertOrigin(readerRequest({ headers: { [name]: "1" } }), name);
      assertOrigin(readerRequest({ headers: { [name]: "" } }), `${name} empty`);
      const { simulator, lambdaHandler } = createScenario();
      const out = await simulator.request(readerRequest({ headers: { [name]: "1" } }));
      assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID, name);
      assert.equal(lambdaHandler.calls.length, 0, name);
    }
    assert.ok(CODE_BYTES < MAX_CLOUDFRONT_FUNCTION_BYTES / 2, `${CODE_BYTES} bytes`);
  });

  test("bypass list in generated code is exactly core UNSAFE_REQUEST_HEADERS + conditional headers + loop guard, deduplicated", () => {
    assert.equal(new Set(BYPASS_HEADERS).size, BYPASS_HEADERS.length);
    assert.ok(CODE.includes(`var H=${JSON.stringify(BYPASS_HEADERS)};`));
    for (const h of core.UNSAFE_REQUEST_HEADERS) assert.ok(BYPASS_HEADERS.includes(h), h);
  });

  test("non-reader user agents stay on the default origin", () => {
    for (const [name, ua] of Object.entries(NON_READER_USER_AGENTS)) assertOrigin({ userAgent: ua }, name);
    assertOrigin({ userAgent: null }, "missing user-agent");
  });

  test("loop-guard header always stays on the default origin", () => {
    assertOrigin(readerRequest({ headers: { [LOOP_HEADER]: "1" } }), "loop guard");
    assertOrigin(readerRequest({ headers: { [LOOP_HEADER]: "" } }), "loop guard empty");
  });
});

// ---------------------------------------------------------------------------

describe("Kestrel route alignment (integration/site/origin.mjs route set)", () => {
  const enrolled = KESTREL_ROUTES.filter(r => r.enrolled);
  const excluded = KESTREL_ROUTES.filter(r => !r.enrolled);

  test("route table: 2 enrolled public paths and 4 excluded routes", () => {
    assert.deepEqual(enrolled.map(r => r.path), [...DEFAULT_PUBLIC_PATHS]);
    assert.deepEqual(excluded.map(r => r.path).sort(), ["/account", "/app", "/old-pricing", "/pricing-estimator"]);
  });

  test("generated code: only enrolled routes ever get the reader variant", () => {
    for (const r of KESTREL_ROUTES) {
      for (const [name, ua] of Object.entries(READER_USER_AGENTS)) {
        if (r.enrolled) assertReader({ uri: r.path, userAgent: ua }, `${r.path} ${name}`);
        else assertOrigin({ uri: r.path, userAgent: ua }, `${r.path} ${name} (${r.why})`);
      }
      for (const [name, ua] of Object.entries(NON_READER_USER_AGENTS)) assertOrigin({ uri: r.path, userAgent: ua }, `${r.path} ${name}`);
    }
  });

  test("simulator: excluded routes stay on the site origin with their own status and caching", async () => {
    const { simulator, lambdaHandler } = createScenario({ siteHandler: createKestrelSiteOriginHandler() });
    for (const r of excluded) {
      const out = await simulator.request(readerRequest({ uri: r.path }));
      assert.equal(out.variant, VARIANTS.ORIGIN, r.path);
      assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID, r.path);
      assert.equal(out.response.status, r.status, r.path);
    }
    const account = simulator.log.find(e => e.request?.uri === "/account");
    assert.equal(account.stored, false);
    assert.match(account.response.headers["set-cookie"], /kestrel_session=/);
    assert.equal(simulator.log.find(e => e.request?.uri === "/old-pricing").response.headers.location, "https://kestrel.example/pricing");
    assert.equal((await simulator.request(readerRequest({ uri: "/account", cookies: { kestrel_session: "abc" } }))).servedBy, DEFAULT_SITE_ORIGIN_ID);
    assert.equal(lambdaHandler.calls.length, 0);
  });

  test("simulator: enrolled routes go to Lambda for readers and the site origin for browsers", async () => {
    const { simulator, lambdaHandler } = createScenario({ siteHandler: createKestrelSiteOriginHandler() });
    for (const r of enrolled) {
      assert.equal((await simulator.request(browserRequest({ uri: r.path }))).servedBy, DEFAULT_SITE_ORIGIN_ID);
      const rd = await simulator.request(readerRequest({ uri: r.path }));
      assert.equal(rd.servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
      assert.equal(rd.response.body, READER_HTML);
    }
    assert.deepEqual(lambdaHandler.calls.map(c => c.uri), enrolled.map(r => r.path));
  });

  const kestrelOrigin = new URL("../../integration/site/origin.mjs", import.meta.url);
  test("against the real Kestrel origin (read-only import)", { skip: !existsSync(fileURLToPath(kestrelOrigin)) && "integration/site/origin.mjs absent" }, async () => {
    const { fetchOrigin, ENROLLED_PATHS, ORIGIN_URL } = await import(kestrelOrigin.href);
    assert.deepEqual([...ENROLLED_PATHS], [...DEFAULT_PUBLIC_PATHS]);
    const siteHandler = async originRequest => {
      const res = await fetchOrigin(new Request(ORIGIN_URL + originRequest.uri, { method: originRequest.method }));
      const headers = {};
      res.headers.forEach((v, k) => { headers[k] = v; });
      return createResponse({ status: res.status, headers, body: await res.text() });
    };
    const { simulator, lambdaHandler } = createScenario({ siteHandler });
    for (const r of KESTREL_ROUTES) {
      const out = await simulator.request(readerRequest({ uri: r.path }));
      assert.equal(out.response.status, r.status, r.path);
      if (r.enrolled) {
        assert.equal(out.servedBy, DEFAULT_LAMBDA_ORIGIN_ID, r.path);
      } else {
        const direct = await fetchOrigin(new Request(ORIGIN_URL + r.path));
        assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID, r.path);
        assert.equal(out.response.body, await direct.text(), `${r.path} byte-identical to origin`);
      }
    }
    assert.equal(lambdaHandler.calls.length, enrolled.length);
  });
});

// ---------------------------------------------------------------------------

describe("no viewer-credential or service-signature relay", () => {
  const ALLOWED_ON_WIRE = new Set([...LAMBDA_ORIGIN_REQUEST_HEADERS, ...OAC_SIGNED_HEADERS]);
  // A restrictive origin request policy (header whitelist, no cookies, no query
  // strings), applied per behavior to BOTH origins.
  const WHITELIST_POLICY = {
    allowedMethods: ["GET", "HEAD"], cachingDisabled: true,
    originRequestHeaders: "whitelist", originRequestWhitelistHeaders: [...LAMBDA_ORIGIN_REQUEST_HEADERS],
    originRequestCookies: "none", originRequestQueryStrings: "none",
  };
  // Credential-blind but loop-aware negative control: isolates the relay question.
  const credentialBlindRouter = (event, cf, config) => {
    const loop = Object.prototype.hasOwnProperty.call(event.request.headers, LOOP_HEADER);
    event.request.headers[VARIANT_HEADER] = { value: loop ? "origin" : "reader" };
    if (!loop) cf.selectRequestOriginById(config.lambdaOriginId);
    return event.request;
  };
  const credentialed = readerRequest({
    headers: {
      Authorization: "Bearer viewer-secret", "Proxy-Authorization": "Basic dXNlcjpwYXNz", "Poppy-Session": "opaque",
      Accept: "text/html", "Accept-Language": "en", "X-Forwarded-For": "203.0.113.9", "X-Internal-Token": "leak",
    },
    cookies: { session: "abc" },
    cookieHeader: "session=abc",
  });

  function lambdaEntry(simulator) {
    return simulator.log.find(e => e.servedBy === DEFAULT_LAMBDA_ORIGIN_ID);
  }

  function assertOacWire(req, label) {
    for (const name of Object.keys(req.headers)) assert.ok(ALLOWED_ON_WIRE.has(name), `${label}: unexpected header ${name}`);
    assert.match(req.headers.authorization.value, /^AWS4-HMAC-SHA256 Credential=/, label);
    assert.ok(req.headers["x-amz-date"].value && req.headers["x-amz-content-sha256"].value, label);
    assert.equal(req.headers.host.value, DEFAULT_LAMBDA_ORIGIN_DOMAIN, label);
    assert.deepEqual(req.cookies, {}, `${label}: no cookies`);
  }

  function assertCleanUpstream(req, label) {
    for (const h of [...VIEWER_CREDENTIAL_HEADERS, ...SERVICE_SIGNATURE_HEADERS]) assert.equal(req.headers[h], undefined, `${label}: ${h} relayed`);
    assert.deepEqual(req.cookies ?? {}, {}, `${label}: cookies relayed`);
    assert.equal(req.headers[LOOP_HEADER].value, "1", `${label}: loop guard`);
  }

  test("(a) whitelist policy: eligible reader wire carries only allowlisted viewer headers + OAC SigV4 headers", async () => {
    const { simulator, lambdaHandler } = createScenario({ behaviorPolicy: WHITELIST_POLICY });
    await simulator.request(readerRequest({ headers: { Accept: "text/html", "X-Forwarded-For": "203.0.113.9", "X-Internal-Token": "leak" } }));
    assertOacWire(lambdaEntry(simulator).originRequest, "eligible");
    const seen = lambdaHandler.calls[0];
    for (const h of VIEWER_CREDENTIAL_HEADERS) assert.equal(seen.headers[h], undefined, `user code: ${h}`);
    assert.equal(seen.headers["x-internal-token"], undefined);
  });

  test("(a) whitelist policy: even a broken router cannot deliver viewer credentials to Lambda", async () => {
    const { simulator, lambdaHandler } = createScenario({ behaviorPolicy: WHITELIST_POLICY, viewerRequestRouter: naiveRouter });
    await simulator.request(credentialed);
    assertOacWire(lambdaEntry(simulator).originRequest, "broken router");
    for (const h of VIEWER_CREDENTIAL_HEADERS) assert.equal(lambdaHandler.calls[0].headers[h], undefined, `user code: ${h}`);
    assert.deepEqual(lambdaHandler.calls[0].cookies, {});
  });

  test("(a) default AllViewerExceptHostHeader policy: Layer 1 eligibility is the ONLY guard (negative control)", async () => {
    // With the Wave 3 enrolled behavior, the origin request policy forwards every
    // viewer header and cookie to whichever origin is selected. A broken router
    // would therefore deliver viewer cookies to Lambda; only OAC still replaces
    // Authorization. The real generated function never routes such requests.
    const { simulator, lambdaHandler } = createScenario({ viewerRequestRouter: naiveRouter });
    await simulator.request(credentialed);
    const seen = lambdaHandler.calls[0];
    assert.equal(seen.cookies.session.value, "abc", "broken router + AllViewerExceptHostHeader leaks cookies to Lambda");
    assert.equal(seen.headers.authorization, undefined, "OAC still replaced the viewer Authorization");
    const real = createScenario();
    const out = await real.simulator.request(credentialed);
    assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID, "the real generated function keeps it on the site origin");
    assert.equal(real.lambdaHandler.calls.length, 0);
  });

  for (const mode of ["distribution", "direct"]) {
    test(`(b) Lambda upstream fetch (${mode}) relays no viewer credentials and no service signature`, async () => {
      const { simulator, siteHandler, lambdaHandler } = createScenario({ lambdaSelfFetch: mode });
      const r = await simulator.request(readerRequest({ headers: { Accept: "text/html" } }));
      assert.equal(r.response.body, READER_HTML);
      const sent = lambdaHandler.upstreamRequests[0];
      assertCleanUpstream(sent, `${mode} sent`);
      for (const name of Object.keys(sent.headers)) assert.ok([...APPROVED_ORIGIN_FETCH_HEADERS, LOOP_HEADER].includes(name), `${mode}: ${name}`);
      assert.equal(siteHandler.calls.length, 1);
      assertCleanUpstream(siteHandler.calls[0], `${mode} at site`);
      assert.equal(lambdaHandler.calls.length, 1, "no recursion");
      if (mode === "distribution") assert.equal(lambdaHandler.selfFetches[0].variant, VARIANTS.ORIGIN);
    });

    test(`(b) upstream (${mode}) stays clean even when a credential-blind router lets a credentialed viewer reach Lambda`, async () => {
      const { simulator, siteHandler, lambdaHandler } = createScenario({ lambdaSelfFetch: mode, viewerRequestRouter: credentialBlindRouter });
      await simulator.request(credentialed);
      assert.equal(lambdaHandler.calls.length, 1);
      assertCleanUpstream(lambdaHandler.upstreamRequests[0], `${mode} sent`);
      assert.equal(siteHandler.calls.length, 1);
      assertCleanUpstream(siteHandler.calls[0], `${mode} at site`);
    });
  }

  test("(b) negative control: relaying every header leaks service headers to the site origin", async () => {
    const { simulator, siteHandler } = createScenario({ lambdaSelfFetch: "direct", lambdaRelayAll: true });
    await simulator.request(readerRequest());
    const seen = siteHandler.calls[0].headers;
    assert.ok(seen["x-amz-date"] && seen["x-amz-content-sha256"], "SigV4 service headers relayed upstream");
  });

  test("buildApprovedOriginFetch drops every credential and signature header", () => {
    const req = buildApprovedOriginFetch({
      uri: "/pricing",
      headers: Object.fromEntries([...VIEWER_CREDENTIAL_HEADERS, ...SERVICE_SIGNATURE_HEADERS, "host", "user-agent", "accept"].map(h => [h, { value: "x" }])),
      cookies: { a: { value: "b" } },
    });
    assertCleanUpstream(req, "builder");
    assert.deepEqual(Object.keys(req.headers).sort(), ["accept", LOOP_HEADER, "user-agent"].sort());
  });
});

// ---------------------------------------------------------------------------

describe("site-configured actions need no change in this layer", () => {
  const code = generateCloudFrontViewerRequestCode({ publicPaths: ["/products"] });
  const router = compileCloudFrontViewerRequest(code);
  const ENDPOINT = "/api/availability";

  test("only the page itself goes to the Lambda: calling an action, or the page with a query, stays on the site", () => {
    const userAgent = "Claude-User/1.0";
    assertReader({ uri: "/products", userAgent }, "the page", { router });
    for (const uri of [ENDPOINT, `${ENDPOINT}?sku=desk&store=north`, "/products?sku=desk&store=north", "/products/"]) {
      assertOrigin({ uri, userAgent }, uri, { router });
    }
  });

  test("the generator reads no actions, so the code is the same with and without them", () => {
    const actions = [{ path: "/products", title: "Check availability", endpoint: ENDPOINT, fields: [] }];
    assert.equal(generateCloudFrontViewerRequestCode({ publicPaths: ["/products"], actions }), code);
    assert.ok(!code.includes(ENDPOINT));
  });
});

describe("loop prevention and fail-safe", () => {
  test("Lambda self-fetch through the distribution returns via the default origin and never recurses", async () => {
    const { simulator, siteHandler, lambdaHandler } = createScenario({ behaviorPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY, lambdaSelfFetch: true });
    await simulator.request(browserRequest());
    const r = await simulator.request(readerRequest());
    assert.equal(r.response.body, READER_HTML);
    assert.equal(lambdaHandler.calls.length, 1);
    const inner = lambdaHandler.selfFetches[0];
    assert.equal(inner.variant, VARIANTS.ORIGIN);
    assert.equal(inner.cacheStatus, "Hit", "self-fetch shares the origin partition (loop header not in key)");
    assert.equal(inner.response.body, ORIGIN_HTML);
    assert.equal(siteHandler.calls.length, 1);
  });

  test("unknown Lambda origin ID fails safe to origin", () => {
    const run = compileCloudFrontViewerRequest(generateCloudFrontViewerRequestCode({ lambdaOriginId: "missing-origin" }));
    const { variant, runtime } = route(readerRequest(), { router: run });
    assert.equal(variant, VARIANTS.ORIGIN);
    assert.equal(runtime.selectedOriginId, null);
  });

  test("cf.selectRequestOriginById throwing fails safe to origin", () => {
    const req = ROUTER(createViewerRequestEvent(readerRequest()), { selectRequestOriginById() { throw new Error("boom"); } });
    assert.equal(req.headers[VARIANT_HEADER].value, VARIANTS.ORIGIN);
  });

  test("hostile or malformed requests never throw and resolve to origin", () => {
    const base = { method: "GET", uri: "/pricing", querystring: {}, cookies: {} };
    const hostile = [
      { request: { ...base } },
      { request: { ...base, headers: null } },
      { request: { ...base, headers: { "user-agent": null } } },
      { request: { ...base, headers: { "user-agent": { value: 42 } } } },
      { request: { ...base, uri: 7, headers: { "user-agent": { value: "Claude-User" } } } },
      { request: { ...base, querystring: "x=1", headers: { "user-agent": { value: "Claude-User" } } } },
      { request: { ...base, headers: { get "user-agent"() { throw new Error("boom"); } } } },
      { request: { ...base, headers: { "user-agent": { value: "Claude-User" }, "cache-control": { get value() { throw new Error("x"); } } } } },
      {},
      null,
      { get request() { throw new Error("hostile event.request getter"); } },
      { request: "not an object" },
    ];
    for (const event of hostile) {
      const runtime = createCloudFrontRuntime();
      let req;
      assert.doesNotThrow(() => { req = ROUTER(event, runtime.cf); });
      assert.equal(req.headers[VARIANT_HEADER].value, VARIANTS.ORIGIN);
      assert.equal(runtime.switched, false);
    }
  });

  test("the variant header is written on every request, eligible or not", async () => {
    const { simulator } = createScenario();
    for (const input of [browserRequest(), readerRequest(), readerRequest({ method: "POST" }), readerRequest({ uri: "/app" })]) {
      assert.ok([VARIANTS.READER, VARIANTS.ORIGIN].includes((await simulator.request(input)).variant));
    }
  });

  test("simulator returns 503 when a viewer-request function throws (why the generated code fails safe)", async () => {
    const simulator = createCloudFrontCacheSimulator({
      defaultOrigin: { handler: createSiteOriginHandler() },
      lambdaOrigin: { handler: createLambdaOriginHandler() },
      viewerRequestRouter: () => { throw new Error("bug"); },
    });
    assert.equal((await simulator.request(browserRequest())).response.status, 503);
  });
});

// ---------------------------------------------------------------------------

describe("parity with core and shared integration fixtures", () => {
  const cases = new URL("../../integration/fixtures/cases.mjs", import.meta.url);

  test("generated code agrees with core.isReader on every known user agent", async () => {
    const all = { ...READER_USER_AGENTS, ...NON_READER_USER_AGENTS };
    if (existsSync(fileURLToPath(cases))) {
      const { USER_AGENTS } = await import(cases.href);
      for (const group of Object.values(USER_AGENTS)) Object.assign(all, group);
    }
    for (const [name, ua] of Object.entries(all)) {
      assert.equal(route({ userAgent: ua }).variant === VARIANTS.READER, core.isReader(ua), name);
    }
  });

  test("shared integration INELIGIBLE_REQUESTS all stay on origin", { skip: !existsSync(fileURLToPath(cases)) && "integration fixtures absent" }, async () => {
    const { INELIGIBLE_REQUESTS } = await import(cases.href);
    for (const c of INELIGIBLE_REQUESTS) {
      assertOrigin(readerRequest({ uri: c.path, method: c.method || "GET", headers: c.headers || {} }), c.id);
    }
  });
});

// ---------------------------------------------------------------------------
// Opt-in routing: observeAgents and markdownByAccept
// ---------------------------------------------------------------------------

describe("opt-in routing: observeAgents and markdownByAccept", () => {
  const AGENTS = loadCoreRoutingPolicy(core);
  const generate = (flags) => generateCloudFrontViewerRequestCode({ policy: AGENTS, ...flags });
  const MODES = {
    default: {}, observe: { observeAgents: true }, byAccept: { markdownByAccept: true }, both: { observeAgents: true, markdownByAccept: true },
  };
  const codes = Object.fromEntries(Object.entries(MODES).map(([name, flags]) => [name, generate(flags)]));
  const routers = Object.fromEntries(Object.entries(codes).map(([name, code]) => [name, compileCloudFrontViewerRequest(code)]));
  const variantIn = (mode, overrides) => {
    const { variant, runtime } = route(overrides, { router: routers[mode] });
    const sent = variant === "origin" ? [] : [{ fn: "selectRequestOriginById", args: [DEFAULT_LAMBDA_ORIGIN_ID] }];
    assert.deepEqual(runtime.calls, sent, `${mode}: ${variant} ${JSON.stringify(overrides)}`);
    return variant;
  };
  /** The variant in each mode, in the order observe, byAccept, both. The default build only knows named readers. */
  const variants = (overrides) => {
    assert.equal(variantIn("default", overrides), "origin", JSON.stringify(overrides));
    return ["observe", "byAccept", "both"].map((mode) => variantIn(mode, overrides));
  };

  const CHROME = NON_READER_USER_AGENTS.Chrome;
  const MARKDOWN = "text/markdown, text/html;q=0.9, */*;q=0.1";
  const PAGE_LOAD = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7";
  const NAVIGATION = {
    "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-user": "?1", "sec-fetch-dest": "document", "upgrade-insecure-requests": "1",
  };
  const claims = (family) => `Mozilla/5.0 (compatible; ${family}/1.0; +https://example.com/bot)`;
  const FETCHERS = ["Google-GeminiNotebook", "Google-NotebookLM", "MistralAI-User", "FirecrawlAgent"];
  const REFUSED = ["Google-Agent", "Claude-Agent", "ChatGPT-Agent", "OAI-SearchBot", "Googlebot", "GPTBot", "ClaudeBot"];

  test("the variants are exactly reader, observe and origin", () => {
    assert.deepEqual(VARIANTS, { READER: "reader", OBSERVE: "observe", ORIGIN: "origin" });
    assert.ok(Object.isFrozen(VARIANTS));
  });

  test("size: every build stays well below the limit", (t) => {
    for (const [mode, code] of Object.entries(codes)) {
      const bytes = Buffer.byteLength(code, "utf8");
      t.diagnostic(`${mode}: ${bytes} bytes`);
      assert.ok(bytes < 7000, `${mode}: ${bytes}`);
    }
  });

  test("off by default: neither the flags at false nor core's agent regex change a byte", () => {
    assert.equal(codes.default, CODE);
    assert.equal(generateCloudFrontViewerRequestCode({ observeAgents: false, markdownByAccept: false }), CODE);
    for (const absent of ["observe", "prefersMarkdown", "signature-agent", "sec-fetch", "Google-Agent"]) assert.ok(!CODE.includes(absent), absent);
  });

  test("the flags must be booleans", () => {
    for (const bad of ["true", 1, null]) {
      assert.throws(() => generate({ observeAgents: bad }), TypeError);
      assert.throws(() => generate({ markdownByAccept: bad }), TypeError);
    }
  });

  test("ES5 only, one cf call, no Node or dynamic-code APIs in any build", () => {
    for (const [mode, code] of Object.entries(codes)) {
      assert.equal((code.match(/\bcf\./g) || []).length, 1, mode);
      for (const banned of [/\brequire\b/, /\bprocess\b/, /\beval\b/, /\bFunction\(/, /=>/, /`/, /\b(?:let|const|class|async|await)\b/, /\(\?</, /\.\.\./, /\?\?/, /\?\./]) {
        assert.doesNotMatch(code, banned, `${mode}: ${banned}`);
      }
    }
  });

  test("core's agent regex is inlined, never copied, and observeAgents is refused without one", async () => {
    assert.ok(codes.observe.includes(`new RegExp(${JSON.stringify(core.AGENT_PATTERN_SOURCE)},${JSON.stringify(core.AGENT_PATTERN_FLAGS)})`));
    assert.equal(AGENTS.provenance.agents, "core/index.mjs AGENT_PATTERN_SOURCE");
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./cloudfront-viewer-request.mjs", import.meta.url), "utf8").toLowerCase();
    for (const family of core.AGENT_FAMILIES.filter((name) => !core.isReader(name) && !NON_READER_USER_AGENTS[name])) assert.ok(!source.includes(family.toLowerCase()), `${family} is copied`);

    const { AGENT_PATTERN_SOURCE: _, ...older } = core;
    const policy = loadCoreRoutingPolicy(older);
    assert.equal(policy.agents, null);
    assert.equal(generateCloudFrontViewerRequestCode({ policy }), CODE);
    assert.throws(() => generateCloudFrontViewerRequestCode({ policy, observeAgents: true }), /observeAgents needs AGENT_PATTERN_SOURCE and AGENT_PATTERN_FLAGS from core\/index\.mjs/);
    // Markdown by Accept works without it: the Lambda then turns away the agents this function cannot name.
    const router = compileCloudFrontViewerRequest(generateCloudFrontViewerRequestCode({ policy, markdownByAccept: true }));
    assertReader({ userAgent: "curl/8", headers: { accept: "text/markdown" } }, "older core", { router });
    assertOrigin(browserRequest({ headers: { accept: PAGE_LOAD } }), "older core", { router });
  });

  test("an agent regex that is not ES5, or would match people's browsers, is refused", () => {
    const load = (AGENT_PATTERN_SOURCE, AGENT_PATTERN_FLAGS = "i") => () => loadCoreRoutingPolicy({ ...core, AGENT_PATTERN_SOURCE, AGENT_PATTERN_FLAGS });
    for (const source of ["", 1, null]) assert.throws(load(source), /non-empty string/, String(source));
    for (const flags of ["g", "y", "u", "s", 1]) assert.throws(load("Google-Agent", flags), /flags/, String(flags));
    for (const source of ["(?<!x)Google-Agent", "(?<name>Google-Agent)", "\\p{L}+-Agent"]) assert.throws(load(source), /ES5/, source);
    for (const source of ["Mozilla", "Chrome", "Safari|Google-Agent", "x*", "Google-Agent|"]) assert.throws(load(source), /matches an ordinary browser/, source);
  });

  test("people never reach the Lambda, whatever is turned on", () => {
    const browsers = [
      CHROME, "Mozilla/5.0", "",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
      "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
    ];
    for (const userAgent of browsers) {
      for (const accept of [PAGE_LOAD, "text/html", "*/*", "text/x-component", "text/markdown;q=0.5, text/html", undefined]) {
        for (const extra of [NAVIGATION, {}]) assert.deepEqual(variants({ userAgent, headers: { accept, ...extra } }), ["origin", "origin", "origin"], `${userAgent} ${accept}`);
      }
    }
  });

  test("named readers stay reader in every build, whatever they accept", () => {
    for (const userAgent of Object.values(READER_USER_AGENTS)) {
      for (const headers of [{}, { accept: PAGE_LOAD }, { accept: MARKDOWN }, { "signature-agent": '"https://chatgpt.com"' }]) {
        for (const mode of Object.keys(MODES)) assert.equal(variantIn(mode, { userAgent, headers }), "reader", `${mode} ${userAgent}`);
      }
    }
  });

  test("a client that prefers Markdown: reader with markdownByAccept, observe with observeAgents alone", () => {
    for (const userAgent of [CHROME, "curl/8.7.1", "node", "", null, ...FETCHERS.map(claims)]) {
      assert.deepEqual(variants({ userAgent, headers: { accept: MARKDOWN } }), ["observe", "reader", "reader"], String(userAgent));
    }
    const split = { value: "text/markdown", multiValue: [{ value: "text/markdown" }, { value: "text/html" }] };
    assert.deepEqual(variants({ userAgent: CHROME, headers: { accept: split } }), ["origin", "origin", "origin"], "two Accept lines are one list");
  });

  test("known agents are observed, and interactive or crawling ones never become reader", () => {
    for (const family of [...FETCHERS, ...REFUSED]) {
      assert.deepEqual(variants({ userAgent: claims(family), headers: { accept: PAGE_LOAD } }), ["observe", "origin", "observe"], family);
      assert.deepEqual(variants({ userAgent: family.toLowerCase() }), ["observe", "origin", "observe"], family);
    }
    for (const family of REFUSED) assert.deepEqual(variants({ userAgent: claims(family), headers: { accept: MARKDOWN } }), ["observe", "origin", "observe"], family);
    for (const userAgent of ["NotGoogle-Agent/1.0", "Google-AgentX/1.0", "xGPTBot"]) assert.deepEqual(variants({ userAgent }), ["origin", "origin", "origin"], userAgent);
  });

  test("one refused name anywhere in the User-Agent rules out reader, whatever the order", () => {
    const vetoed = [
      "FirecrawlAgent/1.0 GPTBot/1.0", "GPTBot/1.0 FirecrawlAgent/1.0", "FirecrawlAgent GPTBot", "FirecrawlAgent;GPTBot", "firecrawlagent/1.0 gptbot/1.0",
      "(FirecrawlAgent/1.0; Claude-Agent/1.0)", "Google-NotebookLM/1.0 GPTBot/1.0", "FirecrawlAgent/1.0 ExaUser/1.0 GPTBot/1.0",
    ];
    for (const accept of ["text/markdown", MARKDOWN]) {
      for (const userAgent of vetoed) assert.deepEqual(variants({ userAgent, headers: { accept } }), ["observe", "origin", "observe"], userAgent);
      for (const userAgent of ["FirecrawlAgent/1.0", "FirecrawlAgent/1.0 FirecrawlAgent/1.0", "FirecrawlAgent/1.0 ExaUser/1.0", "FirecrawlAgent/1.0 NotGPTBot/1.0"]) {
        assert.deepEqual(variants({ userAgent, headers: { accept } }), ["observe", "reader", "reader"], userAgent);
      }
      // A named reader is routed before the refused names are looked at.
      for (const userAgent of ["Claude-User/1.0", "Claude-User/1.0 GPTBot/1.0", "GPTBot/1.0 Claude-User/1.0"]) {
        for (const mode of Object.keys(MODES)) assert.equal(variantIn(mode, { userAgent, headers: { accept } }), "reader", `${mode} ${userAgent}`);
      }
    }
  });

  test("with markdownByAccept alone, a refused name after a fetcher's never invokes the Lambda", async () => {
    const { simulator, siteHandler, lambdaHandler } = createScenario({ routerConfig: { policy: AGENTS, observeAgents: false, markdownByAccept: true } });
    const headers = { accept: "text/markdown" };
    const out = await simulator.request({ userAgent: "FirecrawlAgent/1.0 GPTBot/1.0", headers });
    assert.equal(out.variant, "origin");
    assert.equal(out.servedBy, DEFAULT_SITE_ORIGIN_ID);
    assert.equal(siteHandler.calls.length, 1);
    assert.equal(lambdaHandler.calls.length, 0, "zero Lambda invocations");
    const control = await simulator.request({ userAgent: "FirecrawlAgent/1.0", headers });
    assert.equal(control.servedBy, DEFAULT_LAMBDA_ORIGIN_ID, "control: the fetcher alone is routed");
    assert.equal(lambdaHandler.calls.length, 1);
  });

  test("one compiled router gives the same answer on every call: no regex state outlives a request", () => {
    // [User-Agent, byAccept, both]
    const clients = [
      ["FirecrawlAgent/1.0 GPTBot/1.0", "origin", "observe"], ["FirecrawlAgent/1.0", "reader", "reader"], ["GPTBot/1.0", "origin", "observe"], ["curl/8", "reader", "reader"],
      ["FirecrawlAgent/1.0 ExaUser/1.0 GPTBot/1.0", "origin", "observe"], ["Claude-User/1.0", "reader", "reader"], ["GPTBot/1.0 FirecrawlAgent/1.0", "origin", "observe"], ["Claude-User/1.0 GPTBot/1.0", "reader", "reader"],
    ];
    const check = (mode, [userAgent, byAccept, both], label) => {
      assert.equal(variantIn(mode, { userAgent, headers: { accept: "text/markdown" } }), mode === "both" ? both : byAccept, `${mode} ${label}: ${userAgent}`);
    };
    for (const mode of ["byAccept", "both"]) {
      for (const client of clients) for (let i = 0; i < 5; i++) check(mode, client, `repeat ${i}`);
      // Every ordered pair, so each client follows each other one.
      for (const first of clients) {
        for (const second of clients) {
          check(mode, first, "first");
          check(mode, second, `after ${first[0]}`);
        }
      }
      // The only global regex over the agent names is the one refused() builds, and it does not repeat core's source.
      const flags = JSON.stringify(`${core.AGENT_PATTERN_FLAGS}g`);
      assert.equal(codes[mode].split(`new RegExp(A.source,${flags})`).length, 2, mode);
      assert.equal(codes[mode].split(JSON.stringify(core.AGENT_PATTERN_SOURCE)).length, 2, mode);
      assert.doesNotMatch(codes[mode], /\.flags\b/, mode);
      assert.doesNotMatch(codes[mode], /^var \w+=new RegExp\(.*,"[a-z]*g[a-z]*"\);$/m, `${mode}: no module-level global regex`);
    }
  });

  test("the refused families are core's own browser, search and training kinds", () => {
    const kind = (family) => core.classifyAgent(new Request("https://kestrel.example/", { headers: { "user-agent": family } })).kind;
    const want = core.AGENT_FAMILIES.filter((family) => ["browser", "search", "training"].includes(kind(family))).map((family) => family.toLowerCase());
    assert.ok(want.length > 5);
    assert.deepEqual([...AGENTS.agents.noMarkdown], want);
  });

  test("a signed cloud browser loading a page is observed by Signature-Agent alone, and never becomes reader", () => {
    assert.equal(SIGNED_AGENT_HEADER, "signature-agent");
    for (const value of ['"https://chatgpt.com"', 'sig1="https://agent.bot.goog"', "", "garbage"]) {
      for (const accept of [PAGE_LOAD, MARKDOWN]) {
        const headers = { ...NAVIGATION, accept, "Signature-Agent": value, Signature: "sig1=:AA==:", "Signature-Input": "sig1=()" };
        assert.deepEqual(variants({ userAgent: CHROME, headers }), ["observe", "origin", "observe"], value);
      }
    }
  });

  test("signatures do not rule out Markdown: known fetchers sign too, and core tells them from signed browsers", () => {
    assert.deepEqual(BROWSER_REQUEST_HEADERS, ["sec-fetch-user", "upgrade-insecure-requests", "sec-purpose", "purpose"]);
    for (const authority of ["https://api.firecrawl.dev", "https://shap-user.parallel.ai", "https://chatgpt.com"]) {
      const signed = { "Signature-Agent": `"${authority}"`, Signature: "sig1=:AA==:", "Signature-Input": "sig1=()" };
      for (const userAgent of ["curl/8", CHROME]) {
        assert.deepEqual(variants({ userAgent, headers: { ...signed, accept: MARKDOWN } }), ["observe", "reader", "reader"], authority);
        assert.deepEqual(variants({ userAgent, headers: { ...signed, accept: PAGE_LOAD } }), ["observe", "origin", "observe"], authority);
        assert.deepEqual(variants({ userAgent, headers: { ...signed, accept: MARKDOWN, "sec-fetch-mode": "navigate" } }), ["observe", "origin", "observe"], authority);
      }
    }
  });

  test("every request core would answer reaches the Lambda as reader", () => {
    const served = { reader: 0, markdown_only: 0 };
    const signatures = ["https://api.firecrawl.dev", "https://shap-user.parallel.ai", "https://chatgpt.com"].map((authority) => ({ "signature-agent": `"${authority}"`, signature: "sig1=:AA==:" }));
    for (const userAgent of ["curl/8", CHROME, ...core.AGENT_FAMILIES, ...core.AGENT_FAMILIES.map(claims)]) {
      for (const accept of [MARKDOWN, PAGE_LOAD]) {
        for (const extra of [{}, NAVIGATION, { purpose: "prefetch" }, { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site" }, ...signatures]) {
          const headers = { accept, ...extra };
          const { mode } = core.inspectRequestDelivery(new Request("https://www.example.com/pricing", { headers: { ...headers, "user-agent": userAgent } }), ["/pricing"], { markdown: true, markdownByAccept: true });
          if (mode === "none") continue;
          served[mode]++;
          assert.equal(variantIn("byAccept", { userAgent, headers }), "reader", `${userAgent} ${JSON.stringify(headers)}`);
        }
      }
    }
    assert.ok(served.reader > 0 && served.markdown_only > 0);
  });

  test("signs of a browser: exactly what core's isNavigationRequest() refuses", () => {
    const values = ["", " ", "navigate", "nested-navigate", "cors", "CORS", " cors ", "no-cors", "same-origin", "websocket", "webtransport", "cors, navigate", "corsx", "empty", "Empty", "document", "iframe",
      "script", "image", "same-site", "cross-site", "Cross-Site", "none", "null", "?1", "caf\u00e9"];
    const cases = [{}, { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site" }, { "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "none" }];
    for (const name of [...BROWSER_REQUEST_HEADERS, "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-site"]) cases.push(...values.map((value) => ({ [name]: value })));
    const seen = { true: 0, false: 0 };
    for (const headers of cases) {
      const isBrowser = isNavigationRequest(new Request("https://www.example.com/pricing", { headers }));
      seen[isBrowser]++;
      assert.deepEqual(variants({ userAgent: "curl/8", headers: { accept: MARKDOWN, ...headers } }), isBrowser ? ["observe", "origin", "observe"] : ["observe", "reader", "reader"], JSON.stringify(headers));
    }
    assert.ok(seen.true > 0 && seen.false > 0);
  });

  test("a custom origin request policy forwards what core decides on, within CloudFront's quota of ten", () => {
    assert.deepEqual(LAMBDA_ORIGIN_REQUEST_HEADERS, [
      "user-agent", "accept", "accept-language", VARIANT_HEADER, "signature", "signature-input", "signature-agent", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-site",
    ]);
    assert.ok(Object.isFrozen(LAMBDA_ORIGIN_REQUEST_HEADERS) && LAMBDA_ORIGIN_REQUEST_HEADERS.length <= 10);
  });

  test("a browser page load is never answered with Markdown", () => {
    const marks = [
      ...BROWSER_REQUEST_HEADERS.map((name) => [name, "1"]),
      ...["navigate", "nested-navigate", "NAVIGATE"].map((value) => ["sec-fetch-mode", value]),
      ...["document", "iframe", "frame", "fencedframe", "embed", "object"].map((value) => ["sec-fetch-dest", value]),
    ];
    for (const [name, value] of marks) {
      assert.deepEqual(variants({ userAgent: CHROME, headers: { accept: MARKDOWN, [name]: value } }), ["observe", "origin", "observe"], `${name}: ${value}`);
    }
    // What fetch() in Node sends.
    const fetched = { accept: MARKDOWN, "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site" };
    assert.deepEqual(variants({ userAgent: "node", headers: fetched }), ["observe", "reader", "reader"]);
  });

  test("cookies, credentials, queries, conditional and unsafe headers and other methods go to the site in every build", () => {
    const clients = [
      readerRequest(), { userAgent: claims("Google-Agent") }, { userAgent: claims("GPTBot") }, { userAgent: "curl/8", headers: { accept: MARKDOWN } },
      { userAgent: CHROME, headers: { "signature-agent": '"https://chatgpt.com"' } },
    ];
    const unsafe = [
      { cookies: { session: "a" } }, { cookieHeader: "session=a" }, { uri: "/pricing?a=1" }, { querystring: { a: "1" } }, { uri: "/other" }, { uri: "/pricing/" },
      ...["HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].map((method) => ({ method })),
      ...BYPASS_HEADERS.map((name) => ({ headers: { [name]: "1" } })),
      ...["no-transform", "max-age=0, No-Transform", 'ext="unclosed', "=a"].map((value) => ({ headers: { "cache-control": value } })),
    ];
    for (const name of ["authorization", "proxy-authorization", "poppy-session", "if-none-match", "if-match", "if-modified-since", "if-unmodified-since", "rsc", LOOP_HEADER]) {
      assert.ok(BYPASS_HEADERS.includes(name), name);
    }
    for (const client of clients) {
      for (const mode of ["observe", "both"]) assert.notEqual(variantIn(mode, client), "origin", "the control does reach the Lambda");
      for (const change of unsafe) {
        const input = { ...client, ...change, headers: { ...client.headers, ...change.headers } };
        for (const mode of Object.keys(MODES)) assert.equal(variantIn(mode, input), "origin", `${mode} ${JSON.stringify(change)}`);
      }
    }
  });

  test("a spoofed x-marque-variant is overwritten, and a failing origin switch falls back to the site", () => {
    for (const value of ["reader", "observe"]) {
      assert.deepEqual(variants({ userAgent: CHROME, headers: { [VARIANT_HEADER]: value } }), ["origin", "origin", "origin"]);
    }
    for (const headers of [{ accept: MARKDOWN }, { "signature-agent": "x" }]) {
      const { variant } = route({ userAgent: CHROME, headers }, { router: routers.both, knownOriginIds: [] });
      assert.equal(variant, "origin");
    }
  });

  test("observe and reader each get their own cache partition, and an agent never fills a person's", async () => {
    for (const lambdaCacheable of [false, true]) {
      const { simulator, siteHandler, lambdaHandler } = createScenario({
        behaviorPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY, lambdaCacheable, routerConfig: { policy: AGENTS, observeAgents: true, markdownByAccept: true },
      });
      const agent = { userAgent: claims("Google-Agent") };
      for (const input of [agent, browserRequest(), readerRequest(), agent, browserRequest()]) await simulator.request(input);
      assert.deepEqual(simulator.log.map((entry) => entry.variant), ["observe", "origin", "reader", "observe", "origin"]);
      assert.equal(new Set(simulator.log.slice(0, 3).map((entry) => entry.cacheKey)).size, 3);
      assert.equal(siteHandler.calls.length, 1, "the second browser is served from the browser's own object");
      assert.equal(lambdaHandler.calls.length, lambdaCacheable ? 2 : 3);
      assert.equal(simulator.log[4].response.body, ORIGIN_HTML);
    }
  });

  // -------------------------------------------------------------------------
  // prefersMarkdown in ES5 against core/negotiation.mjs
  // -------------------------------------------------------------------------

  /** The generated parser's answer, seen from outside: only it can turn this client into a reader. */
  const generatedPrefers = (accept) => variantIn("byAccept", { userAgent: "curl/8", headers: { accept } }) === "reader";
  const assertParity = (accept) => {
    const want = core.prefersMarkdown(accept);
    assert.equal(generatedPrefers(accept), want, JSON.stringify(accept.slice(0, 200)));
    return want;
  };

  test("Accept parity with core: q-values, ties, wildcards, parameters, charsets and malformed values", () => {
    const yes = [
      "text/markdown", "TEXT/Markdown", "  text/markdown\t", "text/markdown;q=0.001", "text/markdown;Q=0.5", "text/markdown \t; \tq=0.5", "text/markdown;q=1.", "text/markdown;q=1.000",
      "text/markdown, */*", "text/markdown, text/*", "text/markdown;q=0.5, */*;q=0.5", "text/markdown;q=0.5, text/*;q=0.5, */*", "text/markdown;q=0.5, */*, text/*;q=0",
      "text/markdown;q=0.9, text/html;q=0.8", "text/markdown;q=0.5, text/html;q=0.4, text/*, */*", "text/markdown;q=0.1, text/html;q=0",
      ",text/markdown", ", ,,text/markdown , ,\t, text/html;q=0.5,,", "text/markdown;variant=GFM", 'text/markdown;a="x, text/html;q=1"', 'text/markdown;a="\\"";q=0.5', 'text/markdown;a=""',
      "text/markdown;charset=utf-8", "text/markdown;charset=UTF8", 'text/markdown;charset="utf-8"', 'text/markdown;charset=" utf-8 "', 'text/markdown;charset="ut\\f-8"', "text/markdown;q=1;charset=utf-8",
      "text/markdown;charset=unicode-1-1-utf-8", "text/markdown;charset=unicode11utf8", "text/markdown;charset=unicode20utf8", "text/markdown;charset=x-unicode20utf8",
      "text/markdown;q=1;ext", "text/markdown;q=1;ext;b=c", 'text/markdown;a="\u00e9"', "text/markdown;charset=latin1, text/markdown",
    ];
    const no = [
      "", " ", ",", "*/*", "text/*", "text/html", PAGE_LOAD, "text/markdownx", "x-text/markdown", "text/x-markdown", "application/json;a=text/markdown",
      "text/markdown, text/html", "text/markdown;q=0.8, text/html;q=0.80", "text/markdown;q=0.5, text/*", "text/markdown;q=0.5, */*;q=0.8", "text/markdown;q=0.5, text/html;q=0.4, text/html;q=0.6",
      "text/markdown;q=0", "text/markdown;q=0.000", "text/markdown, text/markdown;q=0", "text/markdown;q=0, text/html;q=0",
      "text/markdown;q=2", "text/markdown;q=1.001", "text/markdown;q=0.1234", "text/markdown;q=.5", "text/markdown;q=-1", 'text/markdown;q="1"', "text/markdown;q=", "text/markdown;q", "text/markdown;q=1;q=1", "text/markdown;q=1;q",
      "text/markdown;", "text/markdown;;q=1", "text/markdown;ext", "text/markdown;a=", "text/markdown;a =b", "text/markdown;a= b", "text/markdown;q=1;ext=", "text/markdown;q=1;ext =b", "text/markdown;q=1;charset",
      "text/markdown;charset=latin1", "text/markdown;charset=utf-16", 'text/markdown;charset=""', "text/markdown;charset=utf-8;charset=utf-8",
      'text/markdown;a="', 'text/markdown;a="x', 'text/markdown;a="x\\', 'text/markdown;a="x"y', '"text/markdown"', "text/markdown text/html", "text/markdown/x", "text /markdown", "text/ markdown", "/markdown", "text/", "text/markdown, text", "text/markdown, */html", "text/markdown, */**",
      "text/markdown\n", "text/markdown\r\n", "text/markdown\u0000", "text/markdown\u007f", "text/markdown, \u0100/x", "text/markdown, \ud83d\ude80", "text/mar\u212adown", "text/markdown, a/b\u00e9",
    ];
    for (const accept of yes) assert.equal(assertParity(accept), true, JSON.stringify(accept));
    for (const accept of no) assert.equal(assertParity(accept), false, JSON.stringify(accept));
    assert.equal(variantIn("byAccept", { userAgent: "curl/8" }), "origin", "no Accept at all");
  });

  test("Accept parity at the 4096-byte cap", () => {
    for (const build of [(n) => `text/markdown;a=${"x".repeat(n - 16)}`, (n) => `text/markdown;a="${"\\x".repeat((n - 18) / 2)}"`, (n) => `text/markdown${",".repeat(n - 13)}`]) {
      for (const [length, want] of [[4094, true], [4096, true], [4098, false]]) {
        const accept = build(length);
        assert.equal(accept.length, length);
        assert.equal(assertParity(accept), want, String(length));
      }
    }
  });

  test("Accept parity fuzz: 60,000 values built from the grammar's own pieces", () => {
    const pieces = [
      "text/markdown", "text/html", "text/*", "*/*", "*", "/", ";", "; ", ",", ", ", " ", "\t", "=", "q", ";q=", ";q=0", ";q=1", ";q=0.5", ";q=0.8", ";Q=1.000", "0", "1", "0.", "a", ";ext", ";ext=a",
      ";charset=", ";charset=utf-8", ";charset=UTF8", ";charset=latin1", '"', '"a,b"', '"utf-8"', "\\", '\\"', "\u00e9", "\u00a0", "\n", "\u0100", ",text/html;q=0.5", ",text/markdown;q=0.9",
    ];
    let seed = 0x1f2e3d4c;
    const rand = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >> 8) % n; };
    const seen = { true: 0, false: 0 };
    for (let i = 0; i < 60_000; i++) {
      let accept = rand(4) ? "text/markdown" : "";
      for (let left = rand(8); left > 0; left--) accept += pieces[rand(pieces.length)];
      seen[assertParity(accept)]++;
    }
    assert.ok(seen.true > 3000 && seen.false > 3000, JSON.stringify(seen));
  });
});
