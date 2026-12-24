// Agent observation (OPT-12), the baseline: what every adapter does for clients that are not one of the
// three named readers while `observeAgents` and `markdownByAccept` are off. They get the site's own
// response, whatever they claim or ask for, and are never counted. Groups 6 to 9 turn the options on.
//
// Offline, and one suite for every runtime surface. What each response must be comes from the same site
// without Marque, never from the adapter under test. To add a mode, pass its options to openSurface().
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { VARIANT_HEADER, createDefaultViewerRequestRouter } from "../adapters/aws/cloudfront-viewer-request.mjs";
import { createHandler as createAws } from "../adapters/aws/handler.mjs";
import { createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { createHandleRequest as createCloudflare, createWorker } from "../adapters/cloudflare/index.mjs";
import { createHandleRequest as createStatic } from "../adapters/static/index.mjs";
import { MIDDLEWARE_NEXT_HEADER, createHandleRequest as createVercel, createMiddleware } from "../adapters/vercel/index.mjs";
import { buildStaticOutput, createOutputRouter } from "../adapters/vercel/prebuilt.mjs";
import * as analyticsModule from "../analytics/index.mjs";
import { EVENT_EXTENDED_KEYS, EVENT_KEYS, createAnalyticsCollector, validateEvent } from "../analytics/index.mjs";
import { createPostHogSink } from "../analytics/posthog.mjs";
import { optimize } from "../core/index.mjs";
import { assertOptimized, makeRequest } from "./acceptance/harness.mjs";
import {
  ENROLLED_PAGES, EXCLUDED_ROUTES, FRAMEWORK_REQUEST_HEADERS, INELIGIBLE_REQUESTS, STALE_HEADERS, USER_AGENTS,
} from "./fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "./site/origin.mjs";
import { createSharedCache, isSharedCacheable } from "./test-helpers/shared-cache.mjs";

const PAGE = "/pricing";
const MODES = [false, true]; // the `markdown` option
const READERS = Object.entries(USER_AGENTS.readers);
const CHROME = USER_AGENTS.browsers.Chrome;
const WANTS_HTML = "text/html";
const WANTS_MARKDOWN = "text/markdown";
const PREFERS_MARKDOWN = "text/markdown;q=0.9, text/html;q=0.8";
const ACCEPTS = [WANTS_HTML, WANTS_MARKDOWN, PREFERS_MARKDOWN];

// ---------------------------------------------------------------- clients that are not named readers

const SIGNED = {
  "signature-agent": '"https://chatgpt.com"',
  "signature-input": 'sig1=("@authority" "signature-agent");created=1797768000;keyid="test-key";tag="web-bot-auth"',
  signature: "sig1=:dGVzdA==:",
};
const NAVIGATION = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none", "upgrade-insecure-requests": "1" };

const byProduct = (...products) => products.map((ua) => ({ name: ua, ua }));
const TAXONOMY = {
  fetchers: byProduct(
    "Google-GeminiNotebook/1.0", "Google-NotebookLM/1.0", "MistralAI-User/1.0", "ExaUser/1.0", "Shap-User/1.0",
    "FirecrawlAgent/1.0", "DuckAssistBot/1.0", "Meta-ExternalFetcher/1.1",
  ),
  "interactive agents": [
    ...byProduct("Claude-Agent/1.0", "Google-Agent/1.0", "ChatGPT-Agent/1.0"),
    { name: "ChatGPT-Agent/1.0, signed", ua: "ChatGPT-Agent/1.0", headers: SIGNED },
    { name: "Chrome, signed as ChatGPT agent", ua: CHROME, headers: { ...SIGNED, ...NAVIGATION } },
  ],
  browsers: Object.entries(USER_AGENTS.browsers).flatMap(([name, ua]) => [
    { name, ua }, { name: `${name}, navigating`, ua, headers: NAVIGATION },
  ]),
  "search crawlers": byProduct(
    "OAI-SearchBot/1.0", "Claude-SearchBot/1.0", "PerplexityBot/1.0", "Googlebot/2.1", "Bingbot/2.0",
    "DuckDuckBot/1.1", "Applebot/0.1", "ExaSearchBot/1.0", "ShapBot/1.0",
  ),
  "training crawlers": byProduct("GPTBot/1.2", "ClaudeBot/1.0", "CCBot/2.0", "Bytespider", "Meta-ExternalAgent/1.1"),
  unknown: [
    ...byProduct("curl/8.7.1", "CustomAgent/1.0"),
    { name: "empty User-Agent", ua: "" }, { name: "no User-Agent" },
  ],
};

// ---------------------------------------------------------------- the surfaces

const markdownOptions = (markdown) => (markdown ? { markdown: true, siteOrigin: ORIGIN_URL } : {});
const originalOf = async (path, site = fetchOrigin) => (await site(new Request(ORIGIN_URL + path))).text();

/** The opt-ins of groups 6 to 9. One that is not given is not passed on, so an adapter sees its own default. */
const OPT_INS = ["observeAgents", "markdownByAccept", "metrics", "getAgentEvidence", "trustVercelVerifiedBot", "agentIpRanges"];
const pickOptIns = (options) => Object.fromEntries(OPT_INS.filter((key) => options[key] !== undefined).map((key) => [key, options[key]]));

/** A Lambda Function URL event for a request, as CloudFront would send it if it chose the Lambda. */
function toLambdaEvent(request) {
  const { pathname, search } = new URL(request.url);
  const { cookie, ...headers } = Object.fromEntries(request.headers);
  const event = createOacSignedEvent({
    method: request.method, rawPath: pathname, rawQueryString: search.slice(1), headers, cookies: cookie?.split("; "),
    userAgent: headers["user-agent"] ?? "",
  });
  // The fixture has defaults for these two. A request without one must stay without it.
  for (const name of ["user-agent", "accept"]) if (!request.headers.has(name)) delete event.headers[name];
  return event;
}

function fromLambdaResult({ statusCode, headers, body, isBase64Encoded, cookies = [] }) {
  const out = new Headers(headers);
  for (const cookie of cookies) out.append("set-cookie", cookie);
  return new Response(isBase64Encoded ? Buffer.from(body, "base64") : body, { status: statusCode, headers: out });
}

/**
 * What the Lambda answers when it does not optimize. It serves only GET and HEAD of enrolled pages, and refuses a
 * viewer's own Authorization, which CloudFront never sends it: see openAwsEdge() for what that viewer gets.
 * Whatever it sends lands in CloudFront's reader partition, so the page is the original but is never shareable.
 */
async function lambdaOriginal(request, site = fetchOrigin) {
  const refuse = (status, body, reason, extra) => new Response(body, {
    status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "x-marque-fail-safe": reason, ...extra },
  });
  if (!["GET", "HEAD"].includes(request.method)) return refuse(405, "Method Not Allowed", "method-not-allowed", { allow: "GET, HEAD" });
  if (!ENROLLED_PATHS.includes(new URL(request.url).pathname)) return refuse(404, "Not Found", "path-not-enrolled");
  if (request.headers.has("authorization")) return refuse(403, "Forbidden", "service-auth-required");
  const page = await site(request);
  const headers = new Headers(page.headers);
  for (const name of ["content-length", "cdn-cache-control", "vercel-cdn-cache-control", "surrogate-control"]) headers.delete(name);
  headers.set("cache-control", "private, no-store");
  return new Response(page.body, { status: page.status, headers });
}

/** The Kestrel pages that a static build has as files. The redirect and the signed-in page are not files. */
const STATIC_PAGES = [...ENROLLED_PATHS, "/app", "/pricing-estimator"];

/** Build the Kestrel site, with Marque or with it off, and route to the output as Vercel does. */
async function servePrebuilt(t, { site, ...options }) {
  const root = mkdtempSync(join(tmpdir(), "marque-agent-observation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staticDir = join(root, "site");
  for (const path of STATIC_PAGES) {
    const file = join(staticDir, path, "index.html");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, await originalOf(path, site));
  }
  const { outputDir } = await buildStaticOutput({ staticDir, outDir: join(root, "out"), quiet: true, ...options });
  return createOutputRouter(outputDir, { baseUrl: ORIGIN_URL });
}

/**
 * Each surface's `open(options)` returns its request handler. `options` has `markdown`, `upstream`, `t`, any
 * OPT_INS, and `analytics`: collector options that log JSON lines to console.log, or undefined for none.
 * `site` is the site without Marque, and `openOriginal` what the surface answers when it only passes that on.
 */
const SURFACES = {
  core: {
    adapter: "custom",
    async open({ markdown, analytics, upstream, observeAgents, markdownByAccept, metrics, getAgentEvidence }) {
      const collector = createAnalyticsCollector({ ...analytics, ...pickOptIns({ observeAgents, getAgentEvidence }), paths: ENROLLED_PATHS, adapter: "custom" });
      return async (request) => {
        const tracker = collector.startRequest(request);
        const page = await upstream(request);
        const response = await optimize(request, page, ENROLLED_PATHS, {
          ...(markdown && { markdown }), ...(markdownByAccept && servingEvidence(getAgentEvidence, request)), onDecision: tracker?.observeDecision,
        });
        // An integration of its own has to measure for itself. Unmeasured is null, never 0.
        tracker?.recordResponse(response, { rewritten: response !== page, ...(metrics && { processingUs: null }) });
        return response;
      };
    },
  },
  "cloudflare worker": {
    adapter: "cloudflare",
    async open({ markdown, ...options }) {
      const worker = createWorker({ paths: ENROLLED_PATHS, ...pick(options), ...markdownOptions(markdown) });
      return (request) => worker.fetch(request, {}, { waitUntil() {} });
    },
  },
  "cloudflare handler": {
    adapter: "cloudflare",
    open: async ({ markdown, ...options }) => createCloudflare({ paths: ENROLLED_PATHS, ...pick(options), ...markdownOptions(markdown) }),
  },
  "vercel handler": {
    adapter: "vercel",
    originalFormat: "html", // it reads the type of a page it passes on; the others leave that unknown
    open: async ({ markdown, ...options }) => createVercel({ paths: ENROLLED_PATHS, ...pick(options), ...markdownOptions(markdown) }),
  },
  "vercel middleware": {
    adapter: "vercel",
    async open({ markdown, analytics, upstream, ...options }) {
      const middleware = createMiddleware({
        paths: ENROLLED_PATHS, loadPage: (path) => upstream(new Request(ORIGIN_URL + path)), analytics, ...pickOptIns(options), ...markdownOptions(markdown),
      });
      return async (request) => {
        const response = await middleware(request, { waitUntil() {} });
        return response.headers.get(MIDDLEWARE_NEXT_HEADER) === "1" ? upstream(request) : response;
      };
    },
  },
  "vercel prebuilt": {
    adapter: "vercel",
    hasUpstream: false, // its pages are files in the build
    hasCallback: false, // a built function can log its events but cannot call back
    open: ({ markdown, analytics, site, t, ...options }) => servePrebuilt(t, { site, paths: ENROLLED_PATHS, analytics: analytics !== undefined, ...pickOptIns(options), ...markdownOptions(markdown) }),
    openOriginal: (t, site) => servePrebuilt(t, { site, enabled: false }),
  },
  aws: {
    adapter: "aws",
    async open({ markdown, analytics, upstream, ...options }) {
      const handler = createAws({
        originBaseUrl: ORIGIN_URL, paths: ENROLLED_PATHS, fetch: (url, init) => upstream(new Request(url, init)),
        analytics, writeLine: (line) => console.log(line), ...pickOptIns(options), ...markdownOptions(markdown),
      });
      return async (request) => fromLambdaResult(await handler(toLambdaEvent(request)));
    },
    openOriginal: async (t, site) => (request) => lambdaOriginal(request, site),
    isShareable: false,
  },
  static: {
    adapter: "static",
    isMeasured: false, // its events never state the size of a page
    open: ({ markdown, ...options }) => createStatic({ paths: ENROLLED_PATHS, origin: ORIGIN_URL, ...pick(options), ...markdownOptions(markdown) }),
  },
};
const SURFACE_NAMES = Object.keys(SURFACES);

/** The options that every adapter takes under the same name. */
function pick({ analytics, upstream, ...options }) {
  return { analytics, upstream, ...pickOptIns(options) };
}

/**
 * Core's options for answering clients by their Accept header, for an integration that calls optimize() itself.
 * As in the adapters, nobody is answered by it when the evidence hook throws or returns a promise.
 */
function servingEvidence(getAgentEvidence, request) {
  try {
    const evidence = getAgentEvidence?.(request);
    if (typeof evidence?.then !== "function") return { markdownByAccept: true, ...(evidence !== null && typeof evidence === "object" && evidence) };
    evidence.then(undefined, () => {});
  } catch {
    // Only the named readers are served.
  }
  return {};
}

/**
 * One configured surface: `visit(spec)` sends a request, and `original(spec)` is the answer without Marque.
 * `spec` is as for makeRequest(), which makes a new request each time, since a body can be read only once.
 */
async function openSurface(t, name, { markdown = false, analytics, site = fetchOrigin, upstream = site, ...options } = {}) {
  const { open, openOriginal, isShareable = true, originalFormat = null, ...facts } = SURFACES[name];
  const [handle, original] = [await open({ t, markdown, analytics, site, upstream, ...pickOptIns(options) }), openOriginal ? await openOriginal(t, site) : site];
  return { name, markdown, hasMetrics: options.metrics === true, isShareable, originalFormat, site, ...facts, handle, visit: (spec) => handle(makeRequest(spec)), original: (spec) => original(makeRequest(spec)) };
}

/**
 * AWS as deployed: the real CloudFront function in front, which decides who reaches the Lambda at all and stamps
 * the variant. As in template.yaml, the Lambda gets every other viewer header too. `at(variant)` is the same surface
 * with the original that a client sent to that variant gets: only "origin" is the site's own, shareable response.
 */
async function openAwsEdge(t, { observeAgents, markdownByAccept, ...options }) {
  const optIns = pickOptIns({ observeAgents, markdownByAccept });
  const lambda = await openSurface(t, "aws", { ...options, ...optIns });
  const router = createDefaultViewerRequestRouter({ publicPaths: ENROLLED_PATHS, ...optIns });
  const handle = (request) => {
    const { origin, variant } = askCloudFront(router, request);
    if (origin === "site") return fetchOrigin(request);
    return lambda.handle(new Request(request.url, { headers: { ...Object.fromEntries(request.headers), [VARIANT_HEADER]: variant } }));
  };
  const edge = {
    ...lambda, name: "aws behind CloudFront", isShareable: true, handle, visit: (spec) => handle(makeRequest(spec)), original: (spec) => fetchOrigin(makeRequest(spec)),
    variantOf: (spec) => askCloudFront(router, makeRequest(spec)).variant,
  };
  return { ...edge, at: (variant) => (variant === "origin" ? edge : { ...edge, name: `${edge.name}, ${variant}`, isShareable: false, original: lambda.original }) };
}

const routeAtCloudFront = (router, request) => askCloudFront(router, request).origin;

/** The origin CloudFront picks, "site" or "lambda", and the variant it stamps on the request. */
function askCloudFront(router, request) {
  const { pathname, searchParams } = new URL(request.url);
  const { cookie, ...headers } = Object.fromEntries(request.headers);
  const valued = (entries) => Object.fromEntries([...entries].map(([name, value]) => [name, { value }]));
  let origin = "site";
  const event = {
    request: {
      method: request.method, uri: pathname, querystring: valued(searchParams), headers: valued(Object.entries(headers)),
      cookies: valued((cookie?.split("; ") ?? []).map((pair) => pair.split("="))),
    },
  };
  const routed = router(event, { selectRequestOriginById() { origin = "lambda"; } });
  return { origin, variant: routed.headers[VARIANT_HEADER].value };
}

// ---------------------------------------------------------------- isolation, events and assertions

/**
 * A test with no network, no ambient settings and no unhandled rejection. `fn` gets the test context and `log`:
 * the lines written to console.log and console.error, the events given to a callback, and the analytics
 * options that fill them. `log.write` replaces what console.log does.
 */
function isolatedTest(name, fn) {
  test(name, { timeout: 60_000 }, async (t) => {
    const { fetch } = globalThis;
    const fetches = [];
    globalThis.fetch = (input) => {
      fetches.push(String(input?.url ?? input));
      throw new Error("unexpected network call");
    };
    const saved = Object.entries(process.env).filter(([key]) => /^(MARQUE|AWS|CLOUDFLARE|VERCEL|POSTHOG)_/.test(key));
    for (const [key] of saved) delete process.env[key];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    t.after(() => {
      globalThis.fetch = fetch;
      Object.assign(process.env, Object.fromEntries(saved));
      process.off("unhandledRejection", onUnhandled);
    });

    const log = { lines: [], errors: [], received: [], write: (line) => { log.lines.push(line); } };
    log.analytics = { jsonLog: true, onEvent: (event) => { log.received.push(event); } };
    t.mock.method(console, "log", (...args) => log.write(args.join(" ")));
    t.mock.method(console, "error", (...args) => { log.errors.push(args.join(" ")); });

    await fn(t, log);
    for (let i = 0; i < 5; i++) await settle();
    assert.deepEqual(unhandled, [], "no unhandled rejection");
    assert.deepEqual(fetches, [], "no network call");
    assert.deepEqual(log.errors, [], "nothing on console.error");
  });
}

/** One isolated test for each surface, with Markdown off and on. */
function eachSurface(title, fn) {
  for (const name of SURFACE_NAMES) {
    for (const markdown of MODES) isolatedTest(`${name}, ${markdown ? "markdown" : "default"}: ${title}`, (t, log) => fn({ t, log, name, markdown }));
  }
}

/** Everything a client can see. Latin-1 keeps one character per byte, so equal text is equal bytes. */
async function snapshot(response) {
  return { status: response.status, headers: Object.fromEntries(response.headers), cookies: response.headers.getSetCookie(), body: Buffer.from(await response.arrayBuffer()).toString("latin1") };
}

/** The response is exactly the site's own. */
async function assertUntouched(surface, spec, label) {
  const response = await surface.visit(spec);
  assert.deepEqual(await snapshot(response), await snapshot(await surface.original(spec)), `${surface.name}: ${label}`);
  return response;
}

/** The response is the original HTML of an enrolled page, with the caching the site gave it. */
async function assertOriginalPage(surface, spec, label) {
  const response = await surface.visit(spec);
  await assertIsOriginalPage(surface, spec, response, label);
}

async function assertIsOriginalPage(surface, spec, response, label) {
  const where = `${surface.name}: ${label}`;
  const { headers } = response;
  const shareable = isSharedCacheable(response);
  const seen = await snapshot(response);
  assert.deepEqual(seen, await snapshot(await surface.original(spec)), where);
  // Checked again without the surface's own model of the original.
  assert.equal(Buffer.from(seen.body, "latin1").toString("utf8"), await originalOf(spec.path, surface.site), where);
  assert.equal(seen.status, 200, where);
  assert.match(headers.get("content-type"), /^text\/html\b/, where);
  assert.equal(shareable, surface.isShareable, where);
  if (!surface.isShareable) assert.equal(headers.get("cache-control"), "private, no-store", where);
  assert.doesNotMatch(headers.get("vary") ?? "", /user-agent|accept(?!-encoding)/i, where);
}

const varyOf = (response) => (response.headers.get("vary") ?? "").toLowerCase().split(",").map((name) => name.trim());

/** The response is a named reader's own version of /pricing, in the format it asked for. */
async function assertReaderPage({ name, markdown }, response, format, label) {
  const where = `${name}: ${label}`;
  assert.equal(response.headers.get("cache-control"), "private, no-store", where);
  assert.ok(varyOf(response).includes("user-agent"), where);
  assert.equal(varyOf(response).includes("accept"), markdown, where);
  if (format === "html") return assertOptimized(response, PAGE);

  assert.equal(response.status, 200, where);
  assert.equal(response.headers.get("content-type"), "text/markdown; charset=utf-8", where);
  for (const header of STALE_HEADERS) assert.equal(response.headers.has(header), false, `${where}: ${header}`);
  const text = await response.text();
  assert.ok(text.length < (await originalOf(PAGE)).length, where);
  for (const fact of ["$49/seat/mo", "Up to 25 seats", ...ENROLLED_PAGES[PAGE].planLimits]) assert.ok(text.includes(fact), `${where}: keeps ${fact}`);
  for (const bloat of ENROLLED_PAGES[PAGE].bloat) assert.ok(!text.includes(bloat), `${where}: drops ${bloat}`);
  assert.doesNotMatch(text, /<(?:!doctype|html|body|table|script|style)\b/i, where);
}

const formatFor = (accept, markdown) => (markdown && accept !== WANTS_HTML ? "markdown" : "html");

/**
 * The events logged since the last call, each checked against the schema and against the callback's copy. With
 * Markdown on an adapter may leave the metrics out of an event for a page it did not write.
 */
function takeEvents(log, { hasCallback = true, markdown }, label) {
  const events = log.lines.splice(0).map((line) => JSON.parse(line));
  const received = log.received.splice(0);
  if (hasCallback) assert.deepEqual(received, events, `${label}: the callback and the log agree`);
  for (const event of events) {
    assert.deepEqual(validateEvent(event), { ok: true }, label);
    assert.deepEqual(Object.keys(event), [...(markdown && event.metrics ? EVENT_EXTENDED_KEYS : EVENT_KEYS)], label);
  }
  return events;
}

const assertNoEvents = (log, label) => assert.deepEqual([log.lines, log.received], [[], []], `${label}: not counted`);

/** A named reader is served and counted once. After other traffic, this shows that analytics was really on. */
async function assertReaderCounted(surface, log, [family, ua], accept) {
  const label = `${family} ${accept}`;
  const format = formatFor(accept, surface.markdown);
  await assertReaderPage(surface, await surface.visit({ path: PAGE, ua, headers: { accept } }), format, label);
  const events = takeEvents(log, surface, `${surface.name}: ${label}`);
  assert.deepEqual(
    events.map(({ schema, adapter, page, reader, result, metrics }) => ({ schema, adapter, page, reader, result, format: metrics?.format })),
    [{ schema: "marque.response.v1", adapter: surface.adapter, page: PAGE, reader: family, result: "compact", format: surface.markdown ? format : undefined }],
    `${surface.name}: ${label}`,
  );
}

// ---------------------------------------------------------------- 1. default off

describe("default off: only the three named readers are optimized or counted", () => {
  eachSurface("every other client gets the original page and no event", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, analytics: log.analytics });
    for (const [group, clients] of Object.entries(TAXONOMY)) {
      for (const client of clients) {
        for (const accept of ACCEPTS) {
          const label = `${group}: ${client.name}, Accept: ${accept}`;
          await assertOriginalPage(surface, { path: PAGE, ua: client.ua, headers: { ...client.headers, accept } }, label);
          assertNoEvents(log, label);
        }
      }
    }
    await assertReaderCounted(surface, log, READERS[0], WANTS_MARKDOWN);
  });

  eachSurface("each named reader gets its own version and one event", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, analytics: log.analytics });
    assertNoEvents(log, "building or starting");
    for (const reader of READERS) for (const accept of ACCEPTS) await assertReaderCounted(surface, log, reader, accept);
  });

  isolatedTest("aws: CloudFront sends only the named readers to the Lambda", async () => {
    const router = createDefaultViewerRequestRouter({ publicPaths: ENROLLED_PATHS });
    const route = (spec) => routeAtCloudFront(router, makeRequest({ path: PAGE, ...spec }));
    for (const accept of ACCEPTS) {
      for (const [family, ua] of READERS) assert.equal(route({ ua, headers: { accept } }), "lambda", family);
      for (const client of Object.values(TAXONOMY).flat()) {
        assert.equal(route({ ua: client.ua, headers: { ...client.headers, accept } }), "site", `${client.name}, Accept: ${accept}`);
      }
    }
  });
});

// ---------------------------------------------------------------- 2. untrusted headers

describe("a client cannot claim an identity in a header", () => {
  const SPOOFED = {
    ...SIGNED,
    "x-verified-bot": "true",
    "cf-verified-bot": "true",
    "cf-bot-score": "1",
    "x-forwarded-for": "203.0.113.10",
    "x-forwarded-user-agent": USER_AGENTS.readers["ChatGPT-User"],
    "x-original-user-agent": USER_AGENTS.readers["Claude-User"],
    "sec-ch-ua": '"ChatGPT-User";v="1"',
    from: "chatgpt-user@openai.com",
  };
  const CLAIMANTS = [
    { name: "curl", ua: "curl/8.7.1" }, { name: "no User-Agent" }, { name: "Chrome", ua: CHROME },
    { name: "ChatGPT-Agent", ua: "ChatGPT-Agent/1.0" }, { name: "OAI-SearchBot", ua: "OAI-SearchBot/1.0" }, { name: "GPTBot", ua: "GPTBot/1.2" },
    ...Object.entries(USER_AGENTS.ambiguous).map(([name, ua]) => ({ name: `lookalike ${name}`, ua })),
  ];

  eachSurface("claims change neither the page nor the count", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, analytics: log.analytics });
    const claims = [["every claim", SPOOFED], ["the signature headers", SIGNED], ...Object.entries(SPOOFED).map(([header, value]) => [header, { [header]: value }])];
    for (const client of CLAIMANTS) {
      for (const [claim, headers] of claims) {
        const label = `${client.name} with ${claim}`;
        const spec = { path: PAGE, ua: client.ua, headers: { ...headers, accept: WANTS_MARKDOWN } };
        for (const header of Object.keys(headers)) assert.ok(makeRequest(spec).headers.has(header), `the request really has ${header}`);
        await assertOriginalPage(surface, spec, label);
        assertNoEvents(log, label);
      }
    }
    await assertReaderCounted(surface, log, READERS[0], WANTS_MARKDOWN);
  });
});

// ---------------------------------------------------------------- 3. eligibility

describe("asking for Markdown makes no ineligible request eligible", () => {
  const INELIGIBLE = [
    ...INELIGIBLE_REQUESTS,
    ...FRAMEWORK_REQUEST_HEADERS.map((name) => ({ id: name, path: PAGE, headers: { [name]: "1" } })),
    ...EXCLUDED_ROUTES.map(({ path, why }) => ({ id: `${path} (${why})`, path })),
  ];
  const VISITORS = [...READERS.map(([name, ua]) => ({ name, ua })), { name: "curl", ua: "curl/8.7.1" }, { name: "CustomAgent", ua: "CustomAgent/1.0" }, { name: "no User-Agent" }];

  async function assertAllUntouched(surface, log) {
    for (const { id, ...request } of INELIGIBLE) {
      for (const visitor of VISITORS) {
        const label = `${visitor.name}, ${id}`;
        const response = await assertUntouched(surface, { ...request, ua: visitor.ua, headers: { ...request.headers, accept: WANTS_MARKDOWN } }, label);
        assert.doesNotMatch(response.headers.get("content-type") ?? "", /markdown/i, label);
        if (!Object.hasOwn(USER_AGENTS.readers, visitor.name)) assertNoEvents(log, label);
        // A platform may route a reader's request past Marque. If it is counted, it was not for a compact page.
        const events = takeEvents(log, surface, label);
        assert.ok(events.length <= 1, label);
        for (const event of events) assert.notEqual(event.result, "compact", label);
      }
    }
    await assertReaderCounted(surface, log, READERS[0], WANTS_MARKDOWN);
  }

  eachSurface("readers and unknown agents get the site's own answer", async ({ t, log, name, markdown }) =>
    assertAllUntouched(await openSurface(t, name, { markdown, analytics: log.analytics }), log));

  for (const markdown of MODES) {
    isolatedTest(`aws behind CloudFront, ${markdown ? "markdown" : "default"}: readers and unknown agents get the site's own answer`, async (t, log) =>
      assertAllUntouched(await openAwsEdge(t, { markdown, analytics: log.analytics }), log));
  }
});

// ---------------------------------------------------------------- 4. shared caches

describe("a shared cache never holds a reader's version", () => {
  const VISITORS = [
    { name: "reader", ua: USER_AGENTS.readers["Claude-User"], accept: WANTS_MARKDOWN, isReader: true },
    { name: "unknown client", ua: "CustomAgent/1.0", accept: WANTS_MARKDOWN },
    { name: "interactive agent", ua: "Claude-Agent/1.0", accept: WANTS_MARKDOWN },
    { name: "search crawler", ua: "OAI-SearchBot/1.0", accept: WANTS_MARKDOWN },
    { name: "browser", ua: CHROME, accept: WANTS_HTML },
  ];
  /** Every visitor goes first once, and each order runs twice to visit both an empty and a filled cache. */
  const ORDERS = VISITORS.map((_, i) => {
    const order = [...VISITORS.slice(i), ...VISITORS.slice(0, i)];
    return [...order, ...order];
  });
  const specOf = ({ ua, accept }) => ({ path: PAGE, ua, headers: { accept } });

  async function assertOnlyOriginalStored(cache, label) {
    const original = await originalOf(PAGE);
    for (const { text, headers } of cache.stored(ORIGIN_URL + PAGE)) {
      assert.equal(text, original, label);
      assert.match(headers.get("content-type"), /^text\/html\b/, label);
      assert.match(headers.get("cache-control"), /\bpublic\b/, label);
    }
  }

  for (const name of SURFACE_NAMES.filter((key) => SURFACES[key].hasUpstream !== false)) {
    isolatedTest(`${name}: with the cache between the adapter and the origin`, async (t) => {
      for (const order of ORDERS) {
        const cache = createSharedCache(fetchOrigin);
        const surface = await openSurface(t, name, { markdown: true, upstream: cache.fetch });
        for (const visitor of order) {
          const label = `${order[0].name} first, ${visitor.name}`;
          const spec = specOf(visitor);
          const response = await surface.visit(spec);
          if (visitor.isReader) {
            assert.equal(isSharedCacheable(response), false, label);
            await assertReaderPage(surface, response, "markdown", label);
          } else await assertIsOriginalPage(surface, spec, response, label);
          await assertOnlyOriginalStored(cache, label);
        }
        assert.ok(cache.stats.stores > 0 && cache.stats.hits > 0, "the cache was really used");
      }
    });
  }

  for (const name of SURFACE_NAMES) {
    isolatedTest(`${name}: with the cache in front of the adapter`, async (t) => {
      const surface = await (name === "aws" ? openAwsEdge(t, { markdown: true }) : openSurface(t, name, { markdown: true }));
      for (const order of ORDERS) {
        const cache = createSharedCache(surface.handle);
        for (const visitor of order) {
          const label = `${order[0].name} first, ${visitor.name}`;
          const spec = specOf(visitor);
          const isEmpty = cache.stored(ORIGIN_URL + PAGE).length === 0;
          const response = await cache.fetch(makeRequest(spec));
          // The site does not vary on User-Agent, so once its page is stored a reader gets that copy too.
          if (visitor.isReader && isEmpty) {
            await assertReaderPage(surface, response, "markdown", label);
            assert.equal(cache.stored(ORIGIN_URL + PAGE).length, 0, `${label}: not stored`);
          } else await assertIsOriginalPage(surface, spec, response, label);
          await assertOnlyOriginalStored(cache, label);
        }
        assert.ok(cache.stats.stores > 0 && cache.stats.hits > 0, "the cache was really used");
      }
    });
  }
});

// ---------------------------------------------------------------- 5. failing analytics, and privacy

describe("analytics cannot change a response or carry a client's data", () => {
  const FAILURES = {
    throws: () => { throw new Error("sink down"); },
    rejects: () => Promise.reject(new Error("sink rejected")),
    hangs: () => new Promise(() => {}),
  };

  for (const name of SURFACE_NAMES) {
    for (const [failure, fail] of Object.entries(FAILURES)) {
      isolatedTest(`${name}: a sink that ${failure} changes nothing`, async (t, log) => {
        const calls = { log: 0, sink: 0 };
        log.write = () => { calls.log++; return fail(); };
        const analytics = { jsonLog: true, sinks: [() => { calls.sink++; return fail(); }] };
        const [off, failing] = [await openSurface(t, name, { markdown: true }), await openSurface(t, name, { markdown: true, analytics })];

        const visits = [
          ...READERS.map(([, ua]) => ({ ua, accept: WANTS_MARKDOWN })), { ua: READERS[0][1], accept: WANTS_HTML },
          { ua: CHROME, accept: WANTS_HTML }, { ua: "OAI-SearchBot/1.0", accept: WANTS_MARKDOWN }, { ua: "GPTBot/1.2", accept: WANTS_HTML },
          { ua: "CustomAgent/1.0", accept: WANTS_MARKDOWN }, { accept: WANTS_MARKDOWN },
        ];
        for (const { ua, accept } of visits) {
          const spec = { path: PAGE, ua, headers: { accept } };
          assert.deepEqual(await snapshot(await failing.visit(spec)), await snapshot(await off.visit(spec)), `${ua}, Accept: ${accept}`);
        }
        const counted = READERS.length + 1;
        assert.deepEqual(calls, { log: counted, sink: failing.hasCallback === false ? 0 : counted }, "each sink failed once for each reader visit");
      });
    }
  }

  eachSurface("no event carries anything the client sent, or the page", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, analytics: log.analytics });
    const IP = "198.51.100.77";
    const harmless = { "signature-agent": '"https://sentinel-agent.example"', "x-forwarded-for": IP, accept: 'text/markdown;profile="sentinel-accept"' };
    const credentials = { cookie: "session=sentinel-cookie", authorization: "Bearer sentinel-authorization" };
    const requests = [
      { path: PAGE, headers: harmless, isEligible: true },
      { path: PAGE, headers: { ...harmless, cookie: credentials.cookie } },
      { path: PAGE, headers: { ...harmless, authorization: credentials.authorization } },
      { path: `${PAGE}?plan=sentinel-query`, headers: harmless },
      { path: `${PAGE}?plan=sentinel-query`, headers: { ...harmless, ...credentials } },
    ];
    // An event may name the reader's family, never its version or the rest of its User-Agent.
    const FORBIDDEN = ["sentinel", IP, "user/1.0", "mozilla", "text/", "http", "kestrel", "?", "plan", "$49", "seat", "<", "chrome", "curl"];

    for (const { isEligible = false, ...request } of requests) {
      const label = `${request.path} with ${Object.keys(request.headers).join(", ")}`;
      for (const ua of ["curl/8.7.1 (sentinel-ua)", `${CHROME} sentinel-ua`, "GPTBot/1.2 (sentinel-ua)", "Claude-Agent/1.0 (sentinel-ua)"]) {
        await surface.visit({ ...request, ua });
        assertNoEvents(log, `${ua}: ${label}`);
      }
      for (const [family] of READERS) {
        await surface.visit({ ...request, ua: `Mozilla/5.0 (compatible; ${family}/1.0; sentinel-ua)` });
        const raw = [...log.lines, ...log.received.map((event) => JSON.stringify(event))];
        const events = takeEvents(log, surface, `${family}: ${label}`);
        // A platform may route an ineligible request past Marque, uncounted.
        assert.ok(events.length === 1 || (events.length === 0 && !isEligible), label);
        for (const { reader, page } of events) assert.deepEqual([reader, page], [family, PAGE], label);
        for (const text of raw) for (const secret of FORBIDDEN) assert.ok(!text.toLowerCase().includes(secret), `${label}: ${secret} in ${text}`);
      }
    }
  });
});

// ================================================================ opt-in modes: what groups 6 to 9 share

const OBSERVE = { observeAgents: true };
const BY_ACCEPT = { markdown: true, markdownByAccept: true };
const EVERYTHING = { ...BY_ACCEPT, ...OBSERVE };
const RESPONSE_SCHEMA = "marque.response.v1";
const OBSERVATION_SCHEMA = "marque.agent_observation.v1";
const AGENT_SCHEMA = "marque.agent.v1";
const OBSERVATION_KEYS = [
  "schema", "ts", "environment", "adapter", "page", "agent", "result", "reason", "format", "htmlBytesBefore", "htmlBytesAfter",
];
const UNKNOWN_AGENT = { family: null, kind: "unknown", verification: "unknown" };
const CURL = "curl/8.7.1";
const CLIENTS = Object.entries(TAXONOMY).flatMap(([group, clients]) => clients.map((client) => ({ ...client, group })));
/** Clients that may have Markdown for the asking: they show no sign of being a browser or a crawler. */
const MARKDOWN_CLIENTS = CLIENTS.filter(({ group }) => ["fetchers", "unknown"].includes(group));
const WITH_UPSTREAM = SURFACE_NAMES.filter((name) => SURFACES[name].hasUpstream !== false);
const VERCEL_SURFACES = SURFACE_NAMES.filter((name) => SURFACES[name].adapter === "vercel");
/** Every surface with a `getAgentEvidence` hook. Vercel has `trustVercelVerifiedBot` instead, tested on its own. */
const WITH_EVIDENCE = SURFACE_NAMES.filter((name) => SURFACES[name].adapter !== "vercel");

const specFor = ({ ua, headers }, accept) => ({ path: PAGE, ua, headers: { ...headers, ...(accept !== undefined && { accept }) } });

/** One isolated test for each named surface, opened with `options` and with analytics on. */
function eachOpenSurface(names, options, title, fn) {
  for (const name of names) {
    isolatedTest(`${name}: ${title}`, async (t, log) => fn(await openSurface(t, name, { ...options, analytics: log.analytics }), log, t));
  }
}

/**
 * Who a client of TAXONOMY is, written out from its group and product name rather than asked of core. Everything
 * in a request is only a claim.
 */
function agentOf({ group, ua, headers }, accept) {
  const kind = { fetchers: "fetcher", "interactive agents": "browser", "search crawlers": "search", "training crawlers": "training" }[group];
  const product = ua === CHROME ? (headers?.["signature-agent"] ? "ChatGPT-Agent" : null) : ua?.split("/")[0];
  const prefersMarkdown = [WANTS_MARKDOWN, PREFERS_MARKDOWN].includes(accept);
  if (!kind || product === null) return { ...UNKNOWN_AGENT, prefersMarkdown };
  return { family: product === "Google-NotebookLM" ? "Google-GeminiNotebook" : product, kind, verification: "claimed", prefersMarkdown };
}
const isSignal = ({ family, prefersMarkdown }) => family !== null || prefersMarkdown;
const readerAgent = (family, accept) => ({ family, kind: "reader", verification: "claimed", prefersMarkdown: accept !== WANTS_HTML });

function analyticsExport(name) {
  assert.equal(typeof analyticsModule[name], "function", `analytics/index.mjs must export ${name}()`);
  return analyticsModule[name];
}

/**
 * The events of both kinds since the last call. Each is checked by its schema's validator and for its exact keys,
 * in order: `format` is always there, and `metrics` only on a surface that measures, where it repeats that format.
 */
function takeAllEvents(log, { hasCallback = true, adapter, hasMetrics }, label) {
  const events = log.lines.splice(0).map((line) => JSON.parse(line));
  const received = log.received.splice(0);
  if (hasCallback) assert.deepEqual(received, events, `${label}: the callback and the log agree`);
  for (const event of events) {
    assert.equal(analyticsExport("validateAnalyticsEvent")(event).ok, true, `${label}: ${JSON.stringify(event)}`);
    const isObservation = event.schema === OBSERVATION_SCHEMA;
    if (isObservation) assert.equal(analyticsExport("validateAgentObservationEvent")(event).ok, true, label);
    const keys = isObservation
      ? [...OBSERVATION_KEYS, ...(hasMetrics ? ["metrics"] : [])]
      : [...(hasMetrics ? EVENT_EXTENDED_KEYS : EVENT_KEYS), "agent", "format"];
    assert.deepEqual(Object.keys(event), keys, label);
    if (hasMetrics) assert.equal(event.metrics.format, event.format, `${label}: metrics repeat the format`);
    else assert.equal(event.metrics, undefined, `${label}: nothing was measured`);
    assert.deepEqual([event.adapter, event.page], [adapter, PAGE], label);
    if (!isObservation) assert.equal(event.agent.schema, AGENT_SCHEMA, label);
  }
  return events;
}

const identityOf = ({ family, kind, verification, prefersMarkdown }) => ({ family, kind, verification, prefersMarkdown });

/** Exactly one observation of `agent`, for the original page or for Markdown. */
function assertObserved(surface, log, agent, result, label) {
  const where = `${surface.name}: ${label}`;
  const events = takeAllEvents(log, surface, where);
  assert.deepEqual(events.map((event) => ({ schema: event.schema, agent: identityOf(event.agent), result: event.result })), [{ schema: OBSERVATION_SCHEMA, agent, result }], where);
  const [{ format, htmlBytesBefore: before, htmlBytesAfter: after }] = events;
  assert.equal(format, result === "compact" ? "markdown" : surface.originalFormat, `${where}: format`);
  if (result === "compact") {
    if (surface.isMeasured === false) assert.deepEqual([before, after], [null, null], where);
    else assert.ok(before > after && after > 0, where);
  } else {
    assert.equal(after, before, where);
  }
  return events[0];
}

/** Exactly one observation of a client whose known agents contradict each other, so that it names none of them. */
function assertAmbiguous(surface, log, label) {
  const { reason } = assertObserved(surface, log, { ...UNKNOWN_AGENT, prefersMarkdown: false }, "original", label);
  assert.equal(reason, "ambiguous_agent", `${surface.name}: ${label}`);
}

/**
 * Exactly one reader event, which also says who the agent is and what it was served, and no observation beside it.
 * With `accept` it is the reader's own version in that format, and without it the original.
 */
function assertReaderEvent(surface, log, family, { agent, accept }, label) {
  const where = `${surface.name}: ${label}`;
  const events = takeAllEvents(log, surface, where);
  assert.deepEqual(
    events.map((event) => ({ schema: event.schema, reader: event.reader, agent: identityOf(event.agent), result: event.result, format: event.format })),
    [{
      schema: RESPONSE_SCHEMA, reader: family, agent,
      ...(accept === undefined ? { result: "original", format: surface.originalFormat } : { result: "compact", format: formatFor(accept, surface.markdown) }),
    }], where,
  );
  return events[0];
}

// ---------------------------------------------------------------- 6. observation alone

describe("observeAgents: every agent signal is counted once and no response changes", () => {
  const READER_SPECS = READERS.flatMap(([family, ua]) => ACCEPTS.map((accept) => ({ family, accept, label: `${family} ${accept}`, spec: specFor({ ua }, accept) })));

  eachSurface("observing changes no response", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, ...OBSERVE, analytics: log.analytics });
    for (const client of CLIENTS) {
      for (const accept of ACCEPTS) await assertOriginalPage(surface, specFor(client, accept), `${client.name}, Accept: ${accept}`);
    }
    for (const { accept, label, spec } of READER_SPECS) await assertReaderPage(surface, await surface.visit(spec), formatFor(accept, markdown), label);
    // Pages with no enrolment stay the site's own for everyone, readers included.
    for (const { path } of EXCLUDED_ROUTES) {
      for (const client of [...CLIENTS, ...READERS.map(([family, ua]) => ({ name: family, ua }))]) {
        await assertUntouched(surface, { ...specFor(client, WANTS_MARKDOWN), path }, `${client.name} at ${path}`);
      }
    }
  });

  eachSurface("one observation for each agent signal, none for ordinary browsers", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, ...OBSERVE, analytics: log.analytics });
    for (const client of CLIENTS) {
      for (const accept of ACCEPTS) {
        const label = `${client.name}, Accept: ${accept}`;
        await surface.visit(specFor(client, accept));
        const agent = agentOf(client, accept);
        if (isSignal(agent)) assertObserved(surface, log, agent, "original", label);
        else assertNoEvents(log, label);
      }
    }
    for (const { path } of EXCLUDED_ROUTES) {
      for (const client of CLIENTS) await surface.visit({ ...specFor(client, WANTS_MARKDOWN), path });
      assertNoEvents(log, path);
    }
  });

  eachSurface("a named reader is one reader event with its agent, never an observation too", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, ...OBSERVE, analytics: log.analytics });
    for (const { family, accept, label, spec } of READER_SPECS) {
      await surface.visit(spec);
      assertReaderEvent(surface, log, family, { agent: readerAgent(family, accept), accept }, label);
    }
  });

  /** Clients that name two agents at once, neither of them a reader. The request alone shows the conflict. */
  const CONTRADICTORY = [
    { name: "two crawlers in one User-Agent", ua: "GPTBot/1.2 ClaudeBot/1.0" },
    { name: "a crawler signed as ChatGPT agent", ua: "GPTBot/1.2", headers: SIGNED },
    { name: "a fetcher signed as ChatGPT agent", ua: "MistralAI-User/1.0", headers: SIGNED },
  ];

  eachSurface("agents that contradict each other are one ambiguous observation that names none", async ({ t, log, name, markdown }) => {
    const [off, surface] = [await openSurface(t, name, { markdown, analytics: log.analytics }), await openSurface(t, name, { markdown, ...OBSERVE, analytics: log.analytics })];
    for (const client of CONTRADICTORY) {
      const spec = specFor(client, WANTS_HTML);
      await assertOriginalPage(surface, spec, client.name);
      assertAmbiguous(surface, log, client.name);
      await assertOriginalPage(off, spec, `${client.name}, not observed`);
      assertNoEvents(log, `${client.name}, not observed`);
    }
  });

  eachSurface("with metrics on, the metrics repeat the format of the event", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, markdownByAccept: markdown, ...OBSERVE, metrics: true, analytics: log.analytics });
    for (const { family, accept, label, spec } of READER_SPECS) {
      await surface.visit(spec);
      const { format, metrics } = assertReaderEvent(surface, log, family, { agent: readerAgent(family, accept), accept }, label);
      assert.equal(metrics.format, format, label);
    }
    for (const [client, accept, result] of [
      [{ group: "fetchers", ua: "FirecrawlAgent/1.0" }, WANTS_MARKDOWN, markdown ? "compact" : "original"],
      [{ group: "training crawlers", ua: "GPTBot/1.2" }, WANTS_HTML, "original"],
    ]) {
      await surface.visit(specFor(client, accept));
      const { format, metrics } = assertObserved(surface, log, agentOf(client, accept), result, client.ua);
      assert.equal(metrics.format, format, client.ua);
    }
    await surface.visit(specFor(CONTRADICTORY[0], WANTS_HTML));
    assertAmbiguous(surface, log, CONTRADICTORY[0].name);
  });

  eachSurface("metrics without observeAgents add neither agent nor format to a reader event", async ({ t, log, name, markdown }) => {
    const surface = await openSurface(t, name, { markdown, metrics: true, analytics: log.analytics });
    for (const { family, accept, label, spec } of READER_SPECS) {
      await surface.visit(spec);
      const events = log.lines.splice(0).map((line) => JSON.parse(line));
      const received = log.received.splice(0);
      if (surface.hasCallback !== false) assert.deepEqual(received, events, label);
      assert.deepEqual(events.map(({ reader, result }) => [reader, result]), [[family, "compact"]], label);
      assert.deepEqual(validateEvent(events[0]), { ok: true }, label);
      assert.deepEqual(Object.keys(events[0]), [...EVENT_EXTENDED_KEYS], label);
    }
    await surface.visit(specFor({ ua: "GPTBot/1.2" }, WANTS_HTML));
    assertNoEvents(log, "GPTBot");
  });

  // By variant: "observe" goes to the Lambda only to be counted, and "origin" never leaves the site.
  const variantFor = (client, accept) => (isSignal(agentOf(client, accept)) ? "observe" : "origin");
  for (const markdown of MODES) {
    const mode = markdown ? "markdown" : "default";
    isolatedTest(`aws behind CloudFront, ${mode}: agent signals are routed to be observed, people stay on the site`, async (t, log) => {
      const edge = await openAwsEdge(t, { markdown, ...OBSERVE, analytics: log.analytics });
      for (const client of [...CLIENTS, { name: "curl, signed", ua: CURL, headers: { "signature-agent": SIGNED["signature-agent"] }, group: "unknown", isSigned: true }]) {
        for (const accept of ACCEPTS) {
          const label = `${client.name}, Accept: ${accept}`;
          const variant = client.isSigned ? "observe" : variantFor(client, accept);
          const spec = specFor(client, accept);
          assert.equal(edge.variantOf(spec), variant, label);
          await assertOriginalPage(edge.at(variant), spec, label);
        }
      }
      for (const { accept, label, spec } of READER_SPECS) {
        assert.equal(edge.variantOf(spec), "reader", label);
        await assertReaderPage(edge, await edge.visit(spec), formatFor(accept, markdown), label);
      }
      for (const { path } of EXCLUDED_ROUTES) {
        for (const client of CLIENTS) {
          const spec = { ...specFor(client, WANTS_MARKDOWN), path };
          assert.equal(edge.variantOf(spec), "origin", `${client.name} at ${path}`);
          await assertUntouched(edge, spec, `${client.name} at ${path}`);
        }
      }
    });

    isolatedTest(`aws behind CloudFront, ${mode}: what is routed to be observed is counted once`, async (t, log) => {
      const edge = await openAwsEdge(t, { markdown, ...OBSERVE, analytics: log.analytics });
      for (const client of CLIENTS) {
        for (const accept of ACCEPTS) {
          const label = `${client.name}, Accept: ${accept}`;
          await edge.visit(specFor(client, accept));
          const agent = agentOf(client, accept);
          if (isSignal(agent)) assertObserved(edge, log, agent, "original", label);
          else assertNoEvents(log, label);
        }
      }
      for (const client of CONTRADICTORY) {
        const spec = specFor(client, WANTS_HTML);
        assert.equal(edge.variantOf(spec), "observe", client.name);
        await edge.visit(spec);
        assertAmbiguous(edge, log, client.name);
      }
      for (const { family, accept, label, spec } of READER_SPECS) {
        await edge.visit(spec);
        assertReaderEvent(edge, log, family, { agent: readerAgent(family, accept), accept }, label);
      }
    });
  }
});

// ---------------------------------------------------------------- 7. Markdown for any client that asks

describe("markdownByAccept: Markdown for clients that ask, the original for everyone else", () => {
  const TIED = "text/html, text/markdown";
  const NOT_PREFERRED = [WANTS_HTML, TIED, "text/markdown;q=0.5, text/html", "text/markdown;q=0", "*/*", undefined];
  const PREFERRED = [WANTS_MARKDOWN, PREFERS_MARKDOWN];

  /** Clients that stay on the original page even when they ask for Markdown. */
  const REFUSED = [
    ...CLIENTS.filter(({ group }) => ["interactive agents", "search crawlers", "training crawlers"].includes(group)),
    ...CLIENTS.filter(({ group, headers }) => group === "browsers" && headers),
    ...[CURL, CHROME].flatMap((ua) => [["every signature header", SIGNED], ...Object.entries(SIGNED).map(([header, value]) => [header, { [header]: value }])]
      .map(([sign, headers]) => ({ name: `${ua === CURL ? "curl" : "Chrome"} with ${sign}`, ua, headers, isSigned: true }))),
    ...["sec-fetch-mode", "sec-fetch-dest", "upgrade-insecure-requests"].map((header) => ({ name: `CustomAgent with ${header}`, ua: "CustomAgent/1.0", headers: { [header]: NAVIGATION[header] } })),
  ];

  eachOpenSurface(SURFACE_NAMES, BY_ACCEPT, "fetchers and unknown clients that prefer Markdown get it", async (surface) => {
    for (const client of MARKDOWN_CLIENTS) {
      for (const accept of PREFERRED) {
        const label = `${client.name}, Accept: ${accept}`;
        const response = await surface.visit(specFor(client, accept));
        assert.equal(isSharedCacheable(response), false, label);
        await assertReaderPage(surface, response, "markdown", label);
      }
    }
  });

  eachOpenSurface(SURFACE_NAMES, BY_ACCEPT, "a client that does not prefer Markdown gets the original", async (surface) => {
    for (const client of CLIENTS) {
      for (const accept of NOT_PREFERRED) await assertOriginalPage(surface, specFor(client, accept), `${client.name}, Accept: ${accept}`);
    }
  });

  eachOpenSurface(SURFACE_NAMES, BY_ACCEPT, "browser agents, signed clients, navigations and crawlers never get Markdown", async (surface) => {
    for (const client of REFUSED) {
      for (const accept of PREFERRED) await assertOriginalPage(surface, specFor(client, accept), `${client.name}, Accept: ${accept}`);
    }
  });

  eachOpenSurface(SURFACE_NAMES, BY_ACCEPT, "without observeAgents only the named readers are counted", async (surface, log) => {
    for (const client of CLIENTS) {
      for (const accept of ACCEPTS) {
        await surface.visit(specFor(client, accept));
        assertNoEvents(log, `${client.name}, Accept: ${accept}`);
      }
    }
    for (const reader of READERS) for (const accept of ACCEPTS) await assertReaderCounted(surface, log, reader, accept);
  });

  eachOpenSurface(SURFACE_NAMES, EVERYTHING, "with observeAgents each event says what was served", async (surface, log) => {
    const wants = { prefersMarkdown: true };
    for (const accept of PREFERRED) {
      for (const client of MARKDOWN_CLIENTS) {
        await surface.visit(specFor(client, accept));
        assertObserved(surface, log, agentOf(client, accept), "compact", `${client.name}, Accept: ${accept}`);
      }
      for (const client of REFUSED.filter(({ isSigned }) => !isSigned)) {
        await surface.visit(specFor(client, accept));
        assertObserved(surface, log, client.group ? agentOf(client, accept) : { ...UNKNOWN_AGENT, ...wants }, "original", `${client.name}, Accept: ${accept}`);
      }
      for (const [family, ua] of READERS) {
        await surface.visit(specFor({ ua }, accept));
        assertReaderEvent(surface, log, family, { agent: readerAgent(family, accept), accept }, `${family}, Accept: ${accept}`);
      }
    }
    for (const accept of NOT_PREFERRED) {
      await surface.visit(specFor({ ua: CURL }, accept));
      assertNoEvents(log, `curl, Accept: ${accept}`);
    }
  });

  eachOpenSurface(SURFACE_NAMES, { ...OBSERVE, markdownByAccept: true }, "without the markdown option it does nothing", async (surface) => {
    for (const client of CLIENTS) {
      for (const accept of ACCEPTS) await assertOriginalPage(surface, specFor(client, accept), `${client.name}, Accept: ${accept}`);
    }
    for (const [family, ua] of READERS) {
      for (const accept of ACCEPTS) await assertReaderPage(surface, await surface.visit(specFor({ ua }, accept)), "html", `${family} ${accept}`);
    }
  });

  eachOpenSurface(SURFACE_NAMES, EVERYTHING, "a request that is not eligible stays the site's own, whoever asks", async (surface) => {
    const ineligible = [...INELIGIBLE_REQUESTS, ...FRAMEWORK_REQUEST_HEADERS.map((name) => ({ id: name, path: PAGE, headers: { [name]: "1" } }))];
    for (const { id, ...request } of ineligible) {
      for (const [name, ua] of [["curl", CURL], ["CustomAgent", "CustomAgent/1.0"], ["no User-Agent"], ["FirecrawlAgent", "FirecrawlAgent/1.0"]]) {
        await assertUntouched(surface, { ...request, ua, headers: { ...request.headers, accept: WANTS_MARKDOWN } }, `${name}, ${id}`);
      }
    }
  });

  /** /pricing as a page that has no Markdown worth serving, though it still has a compact HTML version. */
  const WITHOUT_MARKDOWN = {
    "an ambiguous price": (html) => html.replace("$19/seat/mo", "$19<sup>99</sup>"),
    "nesting too deep to convert": (html) => html.replace("</body>", `${"<div>".repeat(140)}deep${"</div>".repeat(140)}</body>`),
    "links that make the Markdown larger": () => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Plans</title><style>p{color:#123456;margin:0 auto}</style></head><body><main><h1>Plans</h1><p>${Array.from({ length: 40 }, (_, i) => `<a href="/p${i}">p${i}</a>`).join(" ")}</p></main></body></html>`,
  };
  for (const [why, edit] of Object.entries(WITHOUT_MARKDOWN)) {
    const site = async (request) => {
      const page = await fetchOrigin(request);
      if (new URL(request.url).pathname !== PAGE || request.method !== "GET") return page;
      const [before, headers] = [await page.text(), new Headers(page.headers)];
      const html = edit(before);
      assert.notEqual(html, before, "the page was really changed");
      headers.set("content-length", String(Buffer.byteLength(html)));
      return new Response(html, { status: page.status, headers });
    };
    eachOpenSurface(SURFACE_NAMES, { ...BY_ACCEPT, site }, `${why}: the original, never compact HTML`, async (surface) => {
      for (const client of MARKDOWN_CLIENTS) await assertOriginalPage(surface, specFor(client, WANTS_MARKDOWN), client.name);
      const original = await originalOf(PAGE, site);
      for (const [family, ua] of READERS) {
        const response = await surface.visit(specFor({ ua }, WANTS_MARKDOWN));
        assert.match(response.headers.get("content-type"), /^text\/html\b/, family);
        assert.equal(response.headers.get("cache-control"), "private, no-store", family);
        assert.ok((await response.text()).length < original.length, `${family}: still gets compact HTML`);
      }
    });
  }

  for (const [mode, options] of [["not observed", BY_ACCEPT], ["observed", EVERYTHING]]) {
    // Without observation there is no reason to send these to the Lambda at all.
    const unserved = options.observeAgents ? "observe" : "origin";
    isolatedTest(`aws behind CloudFront, ${mode}: only clients that may have Markdown get it`, async (t, log) => {
      const edge = await openAwsEdge(t, { ...options, analytics: log.analytics });
      for (const accept of PREFERRED) {
        for (const client of MARKDOWN_CLIENTS) {
          const label = `${client.name}, Accept: ${accept}`;
          assert.equal(edge.variantOf(specFor(client, accept)), "reader", label);
          await assertReaderPage(edge, await edge.visit(specFor(client, accept)), "markdown", label);
        }
        for (const client of REFUSED) {
          const label = `${client.name}, Accept: ${accept}`;
          // Fetchers sign too, so CloudFront lets a signature through and core in the Lambda tells who it is.
          const variant = client.isSigned ? "reader" : unserved;
          assert.equal(edge.variantOf(specFor(client, accept)), variant, label);
          await assertOriginalPage(edge.at(variant), specFor(client, accept), label);
        }
      }
      for (const { ua, name } of CLIENTS.filter(({ group }) => group === "unknown" || group === "browsers")) {
        for (const accept of NOT_PREFERRED) {
          assert.equal(edge.variantOf(specFor({ ua }, accept)), "origin", `${name}, Accept: ${accept}`);
          await assertOriginalPage(edge, specFor({ ua }, accept), `${name}, Accept: ${accept}`);
        }
      }
    });
  }

  // Even when the CloudFront function was built with other options than the Lambda has.
  isolatedTest("aws: the Lambda never optimizes what CloudFront sent only to be observed", async (t, log) => {
    const surface = await openSurface(t, "aws", { ...EVERYTHING, analytics: log.analytics });
    for (const [name, ua] of [["curl", CURL], ["FirecrawlAgent", "FirecrawlAgent/1.0"], ...READERS]) {
      const spec = specFor({ ua, headers: { [VARIANT_HEADER]: "observe" } }, WANTS_MARKDOWN);
      await assertOriginalPage(surface, spec, name);
      const events = takeAllEvents(log, surface, name);
      assert.deepEqual(events.map(({ result, format }) => [result, format]), [["original", null]], name);
      await assertReaderPage(surface, await surface.visit(specFor({ ua, headers: { [VARIANT_HEADER]: "reader" } }, WANTS_MARKDOWN)), "markdown", `${name}, sent as a reader`);
      assert.deepEqual(takeAllEvents(log, surface, name).map(({ result, format }) => [result, format]), [["compact", "markdown"]], name);
    }
  });
});

// ---------------------------------------------------------------- 8. trusted evidence

describe("only trusted evidence verifies an agent, and bad evidence fails safe", () => {
  const verifiedAs = (family) => ({ host: { verified: true, family } });
  const IP = "203.0.113.10";
  const IP_RANGES = { GPTBot: ["203.0.113.0/24"], FirecrawlAgent: { prefixes: [{ ipv4Prefix: "203.0.113.0/24" }] } };
  const SPOOFED = { "x-verified-bot": "true", "cf-verified-bot": "true", "x-forwarded-for": IP, "signature-agent": SIGNED["signature-agent"] };
  const agent = (family, kind, verification, prefersMarkdown) => ({ family, kind, verification, prefersMarkdown });

  /** Tests on every surface with an evidence hook. `ask.answer` is what the hook does for the next requests. */
  function eachWithEvidence(options, title, fn) {
    for (const name of WITH_EVIDENCE) {
      isolatedTest(`${name}: ${title}`, async (t, log) => {
        const ask = { calls: 0, answer: () => undefined };
        const getAgentEvidence = (request) => { ask.calls++; return ask.answer(request); };
        await fn(await openSurface(t, name, { ...options, getAgentEvidence, analytics: log.analytics }), log, ask);
        assert.ok(ask.calls > 0, "the hook was really asked");
      });
    }
  }

  eachWithEvidence(EVERYTHING, "an agent the host verified as a browser or crawler keeps the original page", async (surface, log, ask) => {
    for (const [family, ua] of [["ChatGPT-Agent", "ChatGPT-Agent/1.0"], ["ChatGPT-Agent", CURL], ["ChatGPT-Agent", undefined], ["GPTBot", CURL], ["OAI-SearchBot", CURL]]) {
      ask.answer = () => verifiedAs(family);
      await assertOriginalPage(surface, specFor({ ua }, WANTS_MARKDOWN), `${ua}, verified as ${family}`);
    }
    ask.answer = () => verifiedAs("MistralAI-User");
    await assertReaderPage(surface, await surface.visit(specFor({ ua: "MistralAI-User/1.0" }, WANTS_MARKDOWN)), "markdown", "a verified fetcher");
  });

  eachWithEvidence(EVERYTHING, "the host's word makes an observation verified", async (surface, log, ask) => {
    ask.answer = () => verifiedAs("ChatGPT-Agent");
    for (const [accept, prefers] of [[WANTS_HTML, false], [WANTS_MARKDOWN, true]]) {
      await surface.visit(specFor({ ua: "ChatGPT-Agent/1.0" }, accept));
      assertObserved(surface, log, agent("ChatGPT-Agent", "browser", "verified", prefers), "original", accept);
    }
    ask.answer = () => verifiedAs("MistralAI-User");
    await surface.visit(specFor({ ua: "MistralAI-User/1.0" }, WANTS_MARKDOWN));
    assertObserved(surface, log, agent("MistralAI-User", "fetcher", "verified", true), "compact", "a verified fetcher");
    ask.answer = () => verifiedAs("Claude-User");
    await surface.visit(specFor({ ua: READERS.find(([family]) => family === "Claude-User")[1] }, WANTS_MARKDOWN));
    assertReaderEvent(surface, log, "Claude-User", { agent: agent("Claude-User", "reader", "verified", true), accept: WANTS_MARKDOWN }, "a verified reader");
  });

  eachWithEvidence(EVERYTHING, "an address confirms the agent a request names and never names one", async (surface, log, ask) => {
    ask.answer = () => ({ clientIp: IP, ipRanges: IP_RANGES });
    await surface.visit(specFor({ ua: "GPTBot/1.2" }, WANTS_HTML));
    assertObserved(surface, log, agent("GPTBot", "training", "verified", false), "original", "GPTBot in its range");
    await surface.visit(specFor({ ua: "FirecrawlAgent/1.0" }, WANTS_MARKDOWN));
    assertObserved(surface, log, agent("FirecrawlAgent", "fetcher", "verified", true), "compact", "FirecrawlAgent in its range");
    await surface.visit(specFor({ ua: "OAI-SearchBot/1.0" }, WANTS_HTML));
    assertObserved(surface, log, agent("OAI-SearchBot", "search", "claimed", false), "original", "another agent in the range");
    await assertOriginalPage(surface, specFor({ ua: CHROME, headers: NAVIGATION }, WANTS_HTML), "a browser in the range");
    assertNoEvents(log, "a browser in the range");
    await surface.visit(specFor({ ua: CURL }, WANTS_MARKDOWN));
    assertObserved(surface, log, { ...UNKNOWN_AGENT, prefersMarkdown: true }, "compact", "curl in the range");
    ask.answer = () => ({ clientIp: "198.51.100.7", ipRanges: IP_RANGES });
    await surface.visit(specFor({ ua: "GPTBot/1.2" }, WANTS_HTML));
    assertObserved(surface, log, agent("GPTBot", "training", "claimed", false), "original", "GPTBot outside its range");
  });

  eachWithEvidence(EVERYTHING, "evidence without a known family, and any header, verifies nobody", async (surface, log, ask) => {
    for (const evidence of [{}, { host: { verified: true } }, verifiedAs("Mystery-Agent"), { host: { verified: "true", family: "GPTBot" } }, { verified: true, family: "GPTBot" }]) {
      ask.answer = () => evidence;
      const label = JSON.stringify(evidence);
      await surface.visit({ path: PAGE, ua: "GPTBot/1.2", headers: { accept: WANTS_HTML, "x-verified-bot": "true", "cf-verified-bot": "true", "x-forwarded-for": IP } });
      assertObserved(surface, log, agent("GPTBot", "training", "claimed", false), "original", label);
      await surface.visit({ path: PAGE, ua: "ChatGPT-Agent/1.0", headers: { accept: WANTS_MARKDOWN, ...SPOOFED } });
      assertObserved(surface, log, agent("ChatGPT-Agent", "browser", "claimed", true), "original", label);
      await surface.visit({ path: PAGE, ua: CHROME, headers: { accept: WANTS_HTML, "x-verified-bot": "true", "x-forwarded-for": IP } });
      assertNoEvents(log, label);
    }
    // The host can also say that a claim is false. Then nobody knows who it is.
    ask.answer = () => ({ host: { verified: false, family: "GPTBot" } });
    await surface.visit(specFor({ ua: "GPTBot/1.2" }, WANTS_HTML));
    assertNoEvents(log, "a disproved claim");
    await surface.visit(specFor({ ua: "GPTBot/1.2" }, WANTS_MARKDOWN));
    assertObserved(surface, log, { ...UNKNOWN_AGENT, prefersMarkdown: true }, "original", "a disproved claim that asks for Markdown");
  });

  /** Hooks that do not give an answer, and whether the failure means that nobody knows who is asking. */
  const SECRET = "sentinel-evidence";
  const BAD_HOOKS = {
    throws: { answer: () => { throw new Error(SECRET); }, hasFailed: true },
    rejects: { answer: () => Promise.reject(new Error(SECRET)), hasFailed: true },
    "returns a promise": { answer: async () => verifiedAs("GPTBot"), hasFailed: true },
    "returns null": { answer: () => null },
    "returns a string": { answer: () => SECRET },
    "returns a number": { answer: () => 1 },
    "returns an array": { answer: () => [verifiedAs("GPTBot")] },
  };
  eachWithEvidence(EVERYTHING, "a hook that fails costs nobody the page", async (surface, log, ask) => {
    for (const [failure, { answer, hasFailed = false }] of Object.entries(BAD_HOOKS)) {
      ask.answer = answer;
      for (const [family, ua] of READERS) {
        for (const accept of ACCEPTS) await assertReaderPage(surface, await surface.visit(specFor({ ua }, accept)), formatFor(accept, true), `${family}, a hook that ${failure}`);
      }
      const label = `curl, a hook that ${failure}`;
      const spec = specFor({ ua: CURL }, WANTS_MARKDOWN);
      if (hasFailed) await assertOriginalPage(surface, spec, label);
      else await assertReaderPage(surface, await surface.visit(spec), "markdown", label);
      for (const client of [{ ua: "Claude-Agent/1.0" }, { ua: "GPTBot/1.2" }, { ua: CHROME, headers: NAVIGATION }]) await assertOriginalPage(surface, specFor(client, WANTS_MARKDOWN), `${client.ua}, a hook that ${failure}`);
      assert.ok(![...log.lines, JSON.stringify(log.received)].join().includes(SECRET), label);
    }
  });

  eachWithEvidence(EVERYTHING, "a hook that fails leaves the claim as a claim", async (surface, log, ask) => {
    for (const [failure, { answer, hasFailed = false }] of Object.entries(BAD_HOOKS)) {
      ask.answer = answer;
      await surface.visit(specFor({ ua: "GPTBot/1.2" }, WANTS_HTML));
      assertObserved(surface, log, agent("GPTBot", "training", "claimed", false), "original", `GPTBot, a hook that ${failure}`);
      await surface.visit(specFor({ ua: CURL }, WANTS_MARKDOWN));
      assertObserved(surface, log, { ...UNKNOWN_AGENT, prefersMarkdown: true }, hasFailed ? "original" : "compact", `curl, a hook that ${failure}`);
    }
  });

  const CONFLICTS = [["Claude-User", READERS.find(([family]) => family === "Claude-User")[1]], ["MistralAI-User", "MistralAI-User/1.0"]];
  eachWithEvidence(EVERYTHING, "a client the host says is someone else gets the original page", async (surface, log, ask) => {
    ask.answer = () => verifiedAs("GPTBot");
    for (const [claimed, ua] of CONFLICTS) for (const accept of ACCEPTS) await assertOriginalPage(surface, specFor({ ua }, accept), `${claimed}, ${accept}`);
  });

  eachWithEvidence(EVERYTHING, "a client the host says is someone else is counted as unknown", async (surface, log, ask) => {
    ask.answer = () => verifiedAs("GPTBot");
    const [[reader, readerUa], [, fetcherUa]] = CONFLICTS;
    for (const accept of ACCEPTS) {
      const unknown = { ...UNKNOWN_AGENT, prefersMarkdown: accept !== WANTS_HTML };
      await surface.visit(specFor({ ua: readerUa }, accept));
      const { reason } = assertReaderEvent(surface, log, reader, { agent: unknown }, `${reader}, ${accept}`);
      // Reader events keep to the reasons they have always had.
      assert.equal(reason, "request_bypass", `${surface.name}: ${reader}, ${accept}`);
      await surface.visit(specFor({ ua: fetcherUa }, accept));
      if (unknown.prefersMarkdown) assertObserved(surface, log, unknown, "original", `fetcher, ${accept}`);
      else assertAmbiguous(surface, log, `fetcher, ${accept}`);
    }
  });

  // What Vercel says about a bot it verified. These are ordinary headers wherever Vercel does not set them itself.
  const VERIFIED_BOT = { "x-vercel-verified-bot": "true", "x-vercel-bot-status": "verified", "x-vercel-bot-name": "chatgpt-operator" };
  const without = (header) => Object.fromEntries(Object.entries(VERIFIED_BOT).filter(([name]) => name !== header));
  const TRUSTING = { ...EVERYTHING, trustVercelVerifiedBot: true };
  const BROWSER_AGENT = "ChatGPT-Agent/1.0";

  eachOpenSurface(VERCEL_SURFACES, TRUSTING, "trustVercelVerifiedBot takes Vercel's word, and the page stays the original", async (surface, log) => {
    for (const [accept, prefers] of [[WANTS_HTML, false], [WANTS_MARKDOWN, true]]) {
      for (const ua of [BROWSER_AGENT, CURL]) {
        const spec = specFor({ ua, headers: VERIFIED_BOT }, accept);
        await assertOriginalPage(surface, spec, `${ua}, ${accept}`);
        assertObserved(surface, log, agent("ChatGPT-Agent", "browser", "verified", prefers), "original", `${ua}, ${accept}`);
      }
    }
  });

  eachOpenSurface(VERCEL_SURFACES, TRUSTING, "a fetcher that Vercel verified still gets the Markdown it asks for", async (surface, log) => {
    const spec = specFor({ ua: "MistralAI-User/1.0", headers: { ...VERIFIED_BOT, "x-vercel-bot-name": "mistralai-user" } }, WANTS_MARKDOWN);
    await assertReaderPage(surface, await surface.visit(spec), "markdown", "a verified fetcher");
    assertObserved(surface, log, agent("MistralAI-User", "fetcher", "verified", true), "compact", "a verified fetcher");
  });

  eachOpenSurface(VERCEL_SURFACES, TRUSTING, "a client that Vercel says is someone else gets the original page, counted as unknown", async (surface, log) => {
    const headers = { ...VERIFIED_BOT, "x-vercel-bot-name": "gptbot" };
    const [[reader, readerUa], [fetcher, fetcherUa]] = CONFLICTS;
    for (const accept of ACCEPTS) {
      const unknown = { ...UNKNOWN_AGENT, prefersMarkdown: accept !== WANTS_HTML };
      await assertOriginalPage(surface, specFor({ ua: readerUa, headers }, accept), `${reader}, ${accept}`);
      const { reason } = assertReaderEvent(surface, log, reader, { agent: unknown }, `${reader}, ${accept}`);
      assert.equal(reason, "request_bypass", `${surface.name}: ${reader}, ${accept}`);
      await assertOriginalPage(surface, specFor({ ua: fetcherUa, headers }, accept), `${fetcher}, ${accept}`);
      if (unknown.prefersMarkdown) assertObserved(surface, log, unknown, "original", `${fetcher}, ${accept}`);
      else assertAmbiguous(surface, log, `${fetcher}, ${accept}`);
    }
  });

  eachOpenSurface(VERCEL_SURFACES, TRUSTING, "incomplete or unusable bot headers verify nobody", async (surface, log) => {
    const partial = [
      ...Object.keys(VERIFIED_BOT).map((header) => [`without ${header}`, without(header)]),
      ["status impersonated", { ...VERIFIED_BOT, "x-vercel-bot-status": "impersonated" }], ["verified: false", { ...VERIFIED_BOT, "x-vercel-verified-bot": "false" }],
      ["an unknown name", { ...VERIFIED_BOT, "x-vercel-bot-name": "mystery-bot" }], ["two names", { ...VERIFIED_BOT, "x-vercel-bot-name": "chatgpt-operator, gptbot" }],
    ];
    for (const [label, headers] of partial) {
      await surface.visit(specFor({ ua: BROWSER_AGENT, headers }, WANTS_HTML));
      assertObserved(surface, log, agent("ChatGPT-Agent", "browser", "claimed", false), "original", label);
      await surface.visit(specFor({ ua: CHROME, headers }, WANTS_HTML));
      assertNoEvents(log, `Chrome, ${label}`);
    }
  });

  for (const [setting, options] of [["left out", EVERYTHING], ["false", { ...EVERYTHING, trustVercelVerifiedBot: false }]]) {
    eachOpenSurface(VERCEL_SURFACES, options, `with trustVercelVerifiedBot ${setting}, the bot headers are only a client's claim`, async (surface, log) => {
      await surface.visit(specFor({ ua: BROWSER_AGENT, headers: VERIFIED_BOT }, WANTS_HTML));
      assertObserved(surface, log, agent("ChatGPT-Agent", "browser", "claimed", false), "original", "ChatGPT-Agent");
      await surface.visit(specFor({ ua: CHROME, headers: VERIFIED_BOT }, WANTS_HTML));
      assertNoEvents(log, "Chrome");
    });
  }

  const agentIpRanges = { expiresAt: "2099-01-01T00:00:00Z", families: { GPTBot: IP_RANGES.GPTBot } };
  eachOpenSurface(["vercel prebuilt"], { ...EVERYTHING, agentIpRanges }, "a build's IP ranges confirm the agent a request names", async (surface, log) => {
    const at = (ua, header, ip) => specFor({ ua, headers: { [header]: ip } }, WANTS_HTML);
    for (const [label, spec, verification] of [
      ["in the range", at("GPTBot/1.2", "x-vercel-forwarded-for", IP), "verified"], ["outside it", at("GPTBot/1.2", "x-vercel-forwarded-for", "198.51.100.7"), "claimed"],
      ["in a header anyone can send", at("GPTBot/1.2", "x-forwarded-for", IP), "claimed"],
    ]) {
      await surface.visit(spec);
      assertObserved(surface, log, agent("GPTBot", "training", verification, false), "original", label);
    }
    await surface.visit(at(CHROME, "x-vercel-forwarded-for", IP));
    assertNoEvents(log, "a browser in the range");
  });
});

// ---------------------------------------------------------------- 9. caches, sinks, PostHog, reports and privacy, all on

describe("with everything on: caches, failing sinks, PostHog, reports and privacy", () => {
  const CLAUDE_USER = USER_AGENTS.readers["Claude-User"];
  /** `variant` is where CloudFront sends a visitor. Those with `isMarkdown` get Markdown, the others the original. */
  const VISITORS = [
    { name: "reader", ua: CLAUDE_USER, accept: WANTS_MARKDOWN, variant: "reader", isMarkdown: true },
    { name: "unknown client", ua: "CustomAgent/1.0", accept: WANTS_MARKDOWN, variant: "reader", isMarkdown: true },
    { name: "fetcher", ua: "FirecrawlAgent/1.0", accept: PREFERS_MARKDOWN, variant: "reader", isMarkdown: true },
    { name: "interactive agent", ua: "Claude-Agent/1.0", accept: WANTS_MARKDOWN, variant: "observe" },
    { name: "search crawler", ua: "OAI-SearchBot/1.0", accept: WANTS_MARKDOWN, variant: "observe" },
    { name: "browser", ua: CHROME, accept: WANTS_HTML, headers: NAVIGATION, variant: "origin" },
  ];
  /** Every visitor goes first once, and each order runs twice to visit both an empty and a filled cache. */
  const ORDERS = VISITORS.map((_, i) => {
    const order = [...VISITORS.slice(i), ...VISITORS.slice(0, i)];
    return [...order, ...order];
  });

  async function assertOnlyOriginalStored(cache, label) {
    const original = await originalOf(PAGE);
    for (const { text, headers } of cache.stored(ORIGIN_URL + PAGE)) {
      assert.equal(text, original, label);
      assert.match(headers.get("content-type"), /^text\/html\b/, label);
      assert.match(headers.get("cache-control"), /\bpublic\b/, label);
    }
  }

  for (const name of WITH_UPSTREAM) {
    isolatedTest(`${name}: a shared cache behind the adapter holds only the original`, async (t, log) => {
      for (const order of ORDERS) {
        const cache = createSharedCache(fetchOrigin);
        const surface = await openSurface(t, name, { ...EVERYTHING, analytics: log.analytics, upstream: cache.fetch });
        for (const visitor of order) {
          const label = `${order[0].name} first, ${visitor.name}`;
          const spec = specFor(visitor, visitor.accept);
          const response = await surface.visit(spec);
          if (visitor.isMarkdown) {
            assert.equal(isSharedCacheable(response), false, label);
            await assertReaderPage(surface, response, "markdown", label);
          } else await assertIsOriginalPage(surface, spec, response, label);
          await assertOnlyOriginalStored(cache, label);
        }
        assert.ok(cache.stats.stores > 0 && cache.stats.hits > 0, "the cache was really used");
      }
    });
  }

  for (const name of SURFACE_NAMES) {
    isolatedTest(`${name}: a shared cache in front of the adapter holds only the original`, async (t, log) => {
      const options = { ...EVERYTHING, analytics: log.analytics };
      const surface = await (name === "aws" ? openAwsEdge(t, options) : openSurface(t, name, options));
      for (const order of ORDERS) {
        const cache = createSharedCache(surface.handle);
        for (const visitor of order) {
          const label = `${order[0].name} first, ${visitor.name}`;
          const spec = specFor(visitor, visitor.accept);
          const isEmpty = cache.stored(ORIGIN_URL + PAGE).length === 0;
          const response = await cache.fetch(makeRequest(spec));
          // The site varies on neither User-Agent nor Accept, so its page, once stored, answers everyone.
          if (visitor.isMarkdown && isEmpty) {
            await assertReaderPage(surface, response, "markdown", label);
            assert.equal(cache.stored(ORIGIN_URL + PAGE).length, 0, `${label}: not stored`);
          } else await assertIsOriginalPage(isEmpty && surface.at ? surface.at(visitor.variant) : surface, spec, response, label);
          await assertOnlyOriginalStored(cache, label);
        }
        assert.ok(cache.stats.stores > 0 && cache.stats.hits > 0, "the cache was really used");
      }
    });
  }

  const SINK_FAILURES = {
    throws: () => { throw new Error("sink down"); },
    rejects: () => Promise.reject(new Error("sink rejected")),
    hangs: () => new Promise(() => {}),
  };
  for (const name of SURFACE_NAMES) {
    for (const [failure, fail] of Object.entries(SINK_FAILURES)) {
      isolatedTest(`${name}: with everything on, a sink that ${failure} changes nothing`, async (t, log) => {
        const calls = { log: 0, sink: 0 };
        log.write = () => { calls.log++; return fail(); };
        const analytics = { jsonLog: true, sinks: [() => { calls.sink++; return fail(); }] };
        const [off, failing] = [await openSurface(t, name, BY_ACCEPT), await openSurface(t, name, { ...EVERYTHING, analytics })];
        const visits = [...VISITORS, { ua: "GPTBot/1.2", accept: WANTS_HTML }, { accept: WANTS_MARKDOWN }, { ua: CURL, accept: WANTS_HTML }, { ua: CLAUDE_USER, accept: WANTS_HTML }];
        for (const visitor of visits) {
          const spec = specFor(visitor, visitor.accept);
          assert.deepEqual(await snapshot(await failing.visit(spec)), await snapshot(await off.visit(spec)), `${visitor.ua}, Accept: ${visitor.accept}`);
        }
        const counted = visits.length - 2; // all but the browser, and curl asking for HTML
        assert.deepEqual(calls, { log: counted, sink: failing.hasCallback === false ? 0 : counted }, "each sink failed once for each signal");
      });
    }
  }

  // ---- what leaves the adapter

  const CLIENT_IP = "198.51.100.77";
  const SENTINEL_HEADERS = { "x-forwarded-for": CLIENT_IP, referer: "https://sentinel-referer.example/", accept: 'text/markdown;profile="sentinel-accept"' };
  const SENTINEL_REQUESTS = [
    { path: PAGE, headers: SENTINEL_HEADERS },
    { path: PAGE, headers: { ...SENTINEL_HEADERS, "signature-agent": '"https://sentinel-agent.example"' } },
    { path: PAGE, headers: { ...SENTINEL_HEADERS, cookie: "session=sentinel-cookie" } },
    { path: PAGE, headers: { ...SENTINEL_HEADERS, authorization: "Bearer sentinel-authorization" } },
    { path: `${PAGE}?plan=sentinel-query`, headers: SENTINEL_HEADERS },
  ];
  const SENTINEL_AGENTS = ["curl/8.7.1 (sentinel-ua)", "GPTBot/1.2 (sentinel-ua)", "Claude-Agent/1.0 (sentinel-ua)", "FirecrawlAgent/1.0 (sentinel-ua)", `${CLAUDE_USER} sentinel-ua`];
  const LEAKS = ["sentinel", CLIENT_IP, "$49", "seat/mo", "plan limit", "<td", "mozilla", "curl"];
  function assertNoLeak(texts, extra = []) {
    for (const text of texts) for (const leak of [...LEAKS, ...extra]) assert.ok(!text.toLowerCase().includes(leak), `${leak} in ${text}`);
  }

  eachOpenSurface(SURFACE_NAMES, EVERYTHING, "no event of either kind carries what the client sent, or the page", async (surface, log) => {
    let served = 0;
    for (const request of SENTINEL_REQUESTS) {
      for (const ua of SENTINEL_AGENTS) {
        const label = `${ua} at ${request.path} with ${Object.keys(request.headers).join(", ")}`;
        const response = await surface.visit({ ...request, ua });
        if (response.headers.get("cache-control") === "private, no-store" && /markdown/.test(response.headers.get("content-type"))) served++;
        assertNoLeak([...log.lines, ...log.received.map((event) => JSON.stringify(event))], ["http", "?", "/1.", "text/"]);
        const events = takeAllEvents(log, surface, label);
        // A platform may route a request past Marque, uncounted, but not a plain one.
        assert.ok(events.length === 1 || (events.length === 0 && request !== SENTINEL_REQUESTS[0]), `${label}: ${events.length} events`);
      }
    }
    assert.ok(served >= 3, "curl, the fetcher and the reader were really served");
  });

  for (const name of SURFACE_NAMES.filter((key) => SURFACES[key].hasCallback !== false)) {
    isolatedTest(`${name}: PostHog gets readers and observed agents as different events, and browsers not at all`, async (t) => {
      const [bodies, pending] = [[], []];
      const deliver = createPostHogSink({
        host: "https://capture.example", token: "phc_offline_test", siteId: "kestrel.example", environment: "test",
        fetch: async (url, init) => {
          bodies.push(JSON.parse(init.body));
          return new Response(JSON.stringify({ status: "Ok" }), { headers: { "content-type": "application/json" } });
        },
      });
      const sink = (...args) => {
        const delivery = deliver(...args);
        pending.push(delivery);
        return delivery;
      };
      const surface = await openSurface(t, name, { ...EVERYTHING, analytics: { environment: "test", sinks: [sink] } });
      const sent = async (spec) => {
        await surface.visit(spec);
        await Promise.all(pending.splice(0));
        return bodies.splice(0);
      };

      assert.deepEqual(await sent(specFor({ ua: CHROME, headers: NAVIGATION }, WANTS_HTML)), [], "a browser sends nothing");
      const all = [];
      for (const [family, ua] of READERS) {
        const got = await sent(specFor({ ua }, WANTS_MARKDOWN));
        assert.deepEqual(got.map(({ event, distinct_id }) => [event, distinct_id]), [["marque_reader_response", `marque:v1:kestrel.example:test:${family}`]], family);
        assert.equal(got[0].properties.marque_reader, family);
        all.push(...got);
      }
      const observed = [["Claude-Agent/1.0", WANTS_MARKDOWN, "Claude-Agent"], ["GPTBot/1.2", WANTS_HTML, "GPTBot"], ["FirecrawlAgent/1.0", WANTS_MARKDOWN, "FirecrawlAgent"], [CURL, WANTS_MARKDOWN, "unknown"], [undefined, WANTS_MARKDOWN, "unknown"]];
      for (const [ua, accept, family] of observed) {
        const got = await sent(specFor({ ua }, accept));
        assert.deepEqual(got.map(({ event, distinct_id }) => [event, distinct_id]), [["marque_agent_observation", `marque:v1:kestrel.example:test:agent:${family}`]], ua);
        assert.equal("marque_reader" in got[0].properties, false, `${ua}: is not a reader`);
        all.push(...got);
      }
      for (const { properties } of all) assert.deepEqual([properties.$process_person_profile, properties.$geoip_disable], [false, true]);
      for (const request of SENTINEL_REQUESTS) for (const ua of SENTINEL_AGENTS) assertNoLeak((await sent({ ...request, ua })).map((body) => JSON.stringify(body)));
    });
  }

  for (const [title, names] of [...SURFACE_NAMES.map((name) => [name, [name]]), ["every surface in one log", SURFACE_NAMES]]) isolatedTest(`${title}: marque report keeps readers and observed agents apart`, async (t, log) => {
    const { aggregateStream } = await import("../cli/report.mjs");
    const observed = [
      { ua: "Claude-Agent/1.0", accept: WANTS_MARKDOWN, family: "Claude-Agent" }, { ua: "GPTBot/1.2", accept: WANTS_HTML, family: "GPTBot" },
      { ua: "FirecrawlAgent/1.0", accept: WANTS_MARKDOWN, family: "FirecrawlAgent" },
      { ua: CURL, accept: WANTS_MARKDOWN, family: null }, { accept: WANTS_MARKDOWN, family: null },
    ];
    for (const name of names) {
      const surface = await openSurface(t, name, { ...EVERYTHING, analytics: { jsonLog: true } });
      for (const [, ua] of READERS) await surface.visit(specFor({ ua }, WANTS_MARKDOWN));
      for (const visitor of observed) await surface.visit(specFor(visitor, visitor.accept));
      await surface.visit(specFor({ ua: CHROME, headers: NAVIGATION }, WANTS_HTML));
    }
    const report = (lines) => aggregateStream(Readable.from([Buffer.from(lines.map((line) => `${line}\n`).join(""))]), { environment: "all" });
    const lines = log.lines.splice(0);
    const [mixed, readersOnly] = [await report(lines), await report(lines.filter((line) => JSON.parse(line).schema === RESPONSE_SCHEMA))];
    const surfaces = names.length;

    assert.equal(mixed.input.invalidLines, 0);
    assert.equal(mixed.input.validEvents, surfaces * (READERS.length + observed.length));
    assert.deepEqual([mixed.totals.requests, mixed.totals.compact], [surfaces * READERS.length, surfaces * READERS.length]);
    for (const table of ["totals", "byPage", "byFamily", "byPageFamily", "byFormat"]) assert.deepEqual(mixed[table], readersOnly[table], `${table}: observations change nothing`);
    assert.equal(readersOnly.agentObservations.totals.requests, 0);

    const { totals, byAgent } = mixed.agentObservations;
    assert.deepEqual(
      [totals.requests, totals.compact, totals.original, totals.errors, totals.formats.markdown],
      [surfaces * 5, surfaces * 3, surfaces * 2, 0, surfaces * 3], "observed, served Markdown, left alone",
    );
    assert.equal(byAgent.length, 4);
    assert.deepEqual(byAgent.map(({ requests }) => requests).toSorted((a, b) => a - b), [surfaces, surfaces, surfaces, 2 * surfaces]);
    for (const family of ["Claude-Agent", "GPTBot", "FirecrawlAgent"]) assert.equal(byAgent.find((row) => row.family === family)?.requests, surfaces, family);
  });
});
