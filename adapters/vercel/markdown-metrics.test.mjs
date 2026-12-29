// Markdown and serving metrics on every Vercel path: the three static builders (buildStaticOutput(),
// overlayBuildOutput() and buildNativeStaticOutput()), the request handler with and without a cache, and
// createMiddleware(). What each response and event must be is worked out here from the page itself, and
// compared whole: every header, every byte of the body and every field of the event.
//
// Offline. Builds go to folders under the system's temporary directory, and any use of the network fails.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlib, gzipSync } from "node:zlib";

import { EVENT_EXTENDED_KEYS, EVENT_KEYS, EVENT_METRICS_KEYS, createAnalyticsCollector, validateEvent } from "../../analytics/index.mjs";
import { createCompactHtmlCache, createMemoryCacheStore } from "../../cache/index.mjs";
import { htmlToMarkdown, optimizeHtml, prefersMarkdown } from "../../core/index.mjs";
import { hasCanonicalLinkHeader as coreHasCanonicalLinkHeader, mergeRobotsTag as coreMergeRobotsTag } from "../../core/optimize.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { computeProcessingUs, hasCanonicalLinkHeader, mergeRobotsTag, normalizeRegion, selectCompression } from "./contracts.mjs";
import { MIDDLEWARE_NEXT_HEADER, createHandleRequest, createMiddleware } from "./index.mjs";
import { buildNativeStaticOutput, overlayBuildOutput } from "./overlay.mjs";
import { assertPortableBundle, createFunctionBundle, estimateCompressedBytes, optimizeEnrolledHtml } from "./prebuilt-bundle.mjs";
import { createPrebuiltMiddleware } from "./prebuilt-runtime.mjs";
import { EDGE_BUNDLE_LIMIT_BYTES, buildStaticOutput, createOutputRouter } from "./prebuilt.mjs";
import { buildMarkdownResponseHeaders, extractHtmlMarkdownMetadata } from "./rewrites.mjs";

const SITE_ORIGIN = "https://example.com";
/** Where requests go. It is not the site's origin, so a request's host in an answer would show. */
const BASE = "https://preview.example";
const FUNC = "functions/_marque_middleware.func";
const HTML_TYPE = "text/html; charset=utf-8";
const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
const NEGOTIATED_VARY = "User-Agent, Accept";
const BROWSER_UA = USER_AGENTS.browsers.Chrome;
const READERS = Object.keys(USER_AGENTS.readers);
const WANTS_MARKDOWN = { accept: "text/markdown" };
const REGION = "iad1";

// This file has a process of its own, so these need no restoring. Tests that change one do restore it.
Object.assign(process.env, {
  VERCEL_REGION: REGION, MARQUE_ANALYTICS_URL: "https://collector.example/events", MARQUE_ANALYTICS_TOKEN: "test-token",
  POSTHOG_PROJECT_TOKEN: "phc_test_token",
});
for (const name of ["VERCEL_ENV", "POSTHOG_HOST", "MARQUE_TEST_RUN_ID"]) delete process.env[name];
/** Events straight to PostHog. It goes with every option but analyticsHttp. */
const DIRECT = { analyticsPostHog: { siteId: "example.com", host: "us", tokenEnv: "POSTHOG_PROJECT_TOKEN", hostEnv: "POSTHOG_HOST" }, analyticsEnv: "test" };
const networkCalls = [];
globalThis.fetch = async (input) => {
  networkCalls.push(String(input?.url ?? input));
  throw new Error("these tests are offline");
};

const work = mkdtempSync(path.join(tmpdir(), "marque-vercel-markdown-metrics-"));
let counter = 0;
const freshDir = (label) => path.join(work, `${label}-${++counter}`);
after(() => {
  rmSync(work, { recursive: true, force: true });
  assert.deepEqual(networkCalls, [], "nothing used the network");
});

// ---------------------------------------------------------------- pages

const STYLE = "<style>.card{display:grid;gap:1rem;padding:2rem}.hero{color:#123456}</style><!-- built by a static site generator -->";
const LIMITS = `<p>The aggregate limit is $2,000,000 per policy year \u2014 see \u201climits\u201d. <a href="/glossary/">Glossary</a>.</p>
<table><tr><th>Limit</th><th>Amount</th></tr><tr><td>Each occurrence</td><td>$1,000,000</td></tr></table>`;
const pageOf = ({ title = "Coverage", head = "", body = LIMITS } = {}) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>${title}</title>${STYLE}${head}</head><body class="card"><main><h1>${title}</h1>
${body}
</main><script type="module" src="/_astro/hoisted.js"></script></body></html>
`;

const SITE = {
  "/": pageOf({ title: "Home", body: "<p>Plain guides to business policies, limits and exclusions. Nothing here is legal advice.</p>" }),
  "/coverage/": pageOf({ head: `<link rel="canonical" href="${SITE_ORIGIN}/coverage/"><meta name="robots" content="index, follow">` }),
  "/glossary/": pageOf({
    title: "Glossary", body: `<p>The most a policy pays in one policy period, across all claims.</p><p>${"A term and its plain meaning. ".repeat(20)}</p>`,
    head: '<link rel="canonical" href="https://external.example/post"><meta name="robots" content="noindex, follow">',
  }),
};
const PATHS = Object.keys(SITE);
/** What the Markdown version of each page must say in headers, because its body cannot. */
const HEAD_HEADERS = {
  "/": { link: `<${SITE_ORIGIN}/>; rel="canonical"` },
  "/coverage/": { link: `<${SITE_ORIGIN}/coverage/>; rel="canonical"` },
  "/glossary/": { link: '<https://external.example/post>; rel="canonical"', "x-robots-tag": "noindex, follow" },
};
const SITE_HEADERS = { "referrer-policy": "strict-origin-when-cross-origin", "x-content-type-options": "nosniff" };

const bytesOf = (text) => Buffer.byteLength(text);
/** The build's size estimates, made here from the documented settings: Brotli 4 in text mode, and gzip 6. */
const sizesOf = (bytes) => ({
  br: brotliCompressSync(bytes, { params: { [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_QUALITY]: 4 } }).length,
  gzip: gzipSync(bytes, { level: 6 }).length,
});
/** Every version of a page, and its sizes. */
function versionsOf(raw, enrolledPath, siteOrigin = SITE_ORIGIN) {
  const html = optimizeHtml(raw);
  const markdown = htmlToMarkdown(html, { url: siteOrigin === null ? undefined : siteOrigin + enrolledPath });
  const texts = { raw, html, markdown };
  return { ...texts, sizes: Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, sizesOf(Buffer.from(text))])) };
}
const EXPECTED = Object.fromEntries(PATHS.map((p) => [p, versionsOf(SITE[p], p)]));

// ---------------------------------------------------------------- requests, responses and events

const requestTo = (pathname, { ua = USER_AGENTS.readers["Claude-User"], method = "GET", headers = {} } = {}) =>
  new Request(BASE + pathname, { method, headers: { "user-agent": ua, ...headers }, ...(method === "POST" && { body: "x=1" }) });

const snapshot = async (response) => ({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });

/** The whole compact response for one format, or with `vary` as it is without Markdown. */
const compactResponse = (pathname, format, { vary = NEGOTIATED_VARY, versions = EXPECTED[pathname], headHeaders = HEAD_HEADERS[pathname] } = {}) => ({
  status: 200,
  headers: {
    "content-type": format === "markdown" ? MARKDOWN_TYPE : HTML_TYPE, "cache-control": "private, no-store", vary, ...SITE_HEADERS,
    ...(format === "markdown" && headHeaders),
  },
  body: versions[format],
});

/** An event as settle() leaves it. Without `metrics` it has exactly the ten keys of marque.response.v1. */
const eventOf = ({ page, reader = "Claude-User", result = "compact", reason, before = null, after: afterBytes = null, metrics }) => ({
  schema: "marque.response.v1", ts: "ts", environment: "test", adapter: "vercel", page, reader, result, reason, htmlBytesBefore: before, htmlBytesAfter: afterBytes,
  ...(metrics && {
    metrics: {
      schema: "marque.metrics.v1", format: null, processingUs: "us", region: REGION,
      compression: null, compressedBytesBefore: null, compressedBytesAfter: null, ...metrics,
    },
  }),
});
const NOT_MEASURED = { processingUs: null, region: null };

/** The event of a compact response. `codec` is the estimate it must carry, both sizes in that same coding. */
const compactEvent = (pathname, format, { codec = null, metrics = {}, versions = EXPECTED[pathname], ...fields }) => {
  const { sizes, ...texts } = versions;
  return eventOf({
    page: pathname, before: bytesOf(texts.raw), after: bytesOf(texts[format]), ...fields,
    metrics: metrics && {
      format, ...(codec && { compression: codec, compressedBytesBefore: sizes.raw[codec], compressedBytesAfter: sizes[format][codec] }), ...metrics,
    },
  });
};

/** An event after a strict check, with the two values only a clock decides replaced. */
function settle(event) {
  assert.deepEqual(validateEvent(event), { ok: true });
  assert.deepEqual(Object.keys(event), [...(event.metrics ? EVENT_EXTENDED_KEYS : EVENT_KEYS)]);
  const settled = { ...event, ts: "ts" };
  if (event.metrics) {
    assert.deepEqual(Object.keys(event.metrics), [...EVENT_METRICS_KEYS]);
    const { compression, compressedBytesBefore, compressedBytesAfter, processingUs } = event.metrics;
    const nulls = [compression, compressedBytesBefore, compressedBytesAfter].filter((value) => value === null);
    assert.ok([0, 3].includes(nulls.length), "all three compression fields, or none");
    settled.metrics = { ...event.metrics, processingUs: processingUs === null ? null : "us" };
  }
  return settled;
}

/** The same events, in any order: concurrent requests finish as they like. */
const assertSameEvents = (events, expected, label) => {
  const lines = (list) => list.map((event) => JSON.stringify(event)).sort();
  assert.deepEqual(lines(events.map(settle)), lines(expected), label);
};

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** The marque.response.v1 event a request to PostHog stands for. It fails if a property is missing, unknown or contradicts another. */
function eventOfCapture(body) {
  const { api_key: apiKey, event, distinct_id: distinctId, uuid, timestamp, properties: { ...rest }, ...others } = JSON.parse(body);
  assert.deepEqual([apiKey, event, others], ["phc_test_token", "marque_reader_response", {}]);
  assert.match(uuid, /^[0-9a-f-]{36}$/);
  /** Take one property, or null when it is absent. */
  const take = (name) => {
    const value = rest[name] ?? null;
    delete rest[name];
    return value;
  };
  const sizes = (prefix) => {
    const [before, afterBytes, saved] = ["before", "after", "saved"].map((name) => take(`${prefix}_${name}`));
    assert.equal(saved, before === null ? null : before - afterBytes);
    return [before, afterBytes];
  };
  assert.deepEqual([take("$process_person_profile"), take("$geoip_disable"), take("$lib"), take("marque_site"), take("marque_is_test")], [false, true, "marque", "example.com", true]);
  const read = Object.fromEntries(["schema", "environment", "adapter", "page", "reader", "result", "reason"].map((name) => [name, take(`marque_${name}`)]));
  for (const result of ["compact", "original", "error"]) assert.equal(take(`marque_is_${result}`), read.result === result);
  const [htmlBytesBefore, htmlBytesAfter] = sizes("marque_html_bytes");
  assert.equal(take("marque_bytes_measured"), htmlBytesBefore !== null);
  assert.equal(distinctId, `marque:v1:example.com:test:${read.reader}`);
  const { schema, ...fields } = read;
  const line = { schema, ts: timestamp, ...fields, htmlBytesBefore, htmlBytesAfter };
  const metricsSchema = take("marque_metrics_schema");
  if (metricsSchema !== null) {
    const [compressedBytesBefore, compressedBytesAfter] = sizes("marque_compressed_bytes");
    line.metrics = {
      schema: metricsSchema, format: take("marque_format"), processingUs: take("marque_processing_us"), region: take("marque_region"), compression: take("marque_compression"),
      compressedBytesBefore, compressedBytesAfter,
    };
    assert.deepEqual([take("marque_processing_measured"), take("marque_compressed_bytes_estimated")], [line.metrics.processingUs !== null, line.metrics.compression !== null]);
  }
  assert.deepEqual(rest, {}, "no other property");
  return JSON.stringify(line);
}

/**
 * Run `fn`, and return what it returned with every event its built functions sent: as JSON lines and as
 * posts, over HTTP or to PostHog. A log line that is not an event, or any error line, fails the test.
 */
async function captureEvents(fn, { json = true, http = false, posthog = false } = {}) {
  const { log, error } = console;
  const { fetch } = globalThis;
  const lines = [];
  const errors = [];
  const posts = [];
  console.log = (...args) => lines.push(args.join(" "));
  console.error = (...args) => errors.push(args.join(" "));
  globalThis.fetch = async (url, { method, headers, body }) => {
    if (posthog) {
      posts.push(url === "https://us.i.posthog.com/i/v0/e/" && method === "POST" ? eventOfCapture(body) : `${method} ${url}`);
      return Response.json({ status: "Ok" });
    }
    assert.deepEqual([url, method, headers.Authorization], [process.env.MARQUE_ANALYTICS_URL, "POST", "Bearer test-token"]);
    posts.push(body);
    return new Response(null, { status: 204, headers: { "idempotency-key": headers["Idempotency-Key"] } });
  };
  let result;
  try {
    result = await fn();
    for (let i = 0; i < 10; i++) await tick(); // the sinks finish after the responses
  } finally {
    Object.assign(console, { log, error });
    globalThis.fetch = fetch;
  }
  assert.deepEqual(errors, []);
  if (json && (http || posthog)) assert.deepEqual([...posts].sort(), [...lines].sort(), "both sinks get the same events");
  assert.deepEqual([lines.length > 0 && !json, posts.length > 0 && !http && !posthog], [false, false], "no sink that was not asked for");
  return { result, events: (json ? lines : posts).map((line) => JSON.parse(line)) };
}

/** Set environment variables for one test. Undefined removes one. */
function setEnv(t, values) {
  const set = (entries) => {
    for (const [name, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  t.after(() => set(previous));
  set(values);
}

/** The same shuffle every time, so a failure can be run again. */
function shuffled(list, seed) {
  const out = [...list];
  let state = seed;
  for (let i = out.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = (state >>> 16) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// ---------------------------------------------------------------- the three builders

function writeTree(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), data);
  }
  return root;
}
const staticSite = (pages) => writeTree(freshDir("dist"), Object.fromEntries(Object.entries(pages).map(([p, html]) => [`${p.slice(1)}index.html`, html])));

const filesUnder = (root) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).sort();
const readBundle = (outputDir) => new Map(filesUnder(path.join(outputDir, FUNC)).map((rel) => [rel, readFileSync(path.join(outputDir, FUNC, rel), "utf8")]));

/** Each builder gets `{ staticDir, headerRules }` and Marque's own options, and returns its output folder and summary. */
const BUILDERS = {
  async prebuilt({ staticDir, headerRules }, options) {
    const outDir = freshDir("prebuilt");
    const summary = await buildStaticOutput({ staticDir, outDir, headerRules, quiet: true, ...options });
    return { outputDir: summary.outputDir, summary };
  },
  async overlay({ staticDir, headerRules }, options) {
    const outputDir = path.join(freshDir("overlay"), ".vercel", "output");
    cpSync(staticDir, path.join(outputDir, "static"), { recursive: true });
    const routes = [...headerRules.map((rule) => ({ ...rule, continue: true })), { handle: "filesystem" }];
    writeFileSync(path.join(outputDir, "config.json"), JSON.stringify({ version: 3, routes }));
    return { outputDir, summary: await overlayBuildOutput({ outputDir, quiet: true, ...options }) };
  },
  async native({ staticDir, headerRules }, options) {
    const siteDir = freshDir("native");
    mkdirSync(siteDir);
    const summary = await buildNativeStaticOutput({ siteDir, staticDir, headerRules, quiet: true, ...options });
    return { outputDir: summary.outputDir, summary };
  },
};
const BUILDER_NAMES = Object.keys(BUILDERS);
const SITE_DIR = staticSite(SITE);
const HEADER_RULES = [{ src: "^/(.*)$", headers: { "Referrer-Policy": SITE_HEADERS["referrer-policy"], "X-Content-Type-Options": "nosniff" } }];
const build = (name, options, { staticDir = SITE_DIR, headerRules = HEADER_RULES } = {}) =>
  BUILDERS[name]({ staticDir, headerRules }, { paths: PATHS, analyticsEnv: "test", ...options });

/**
 * Serve an output folder. The clean URLs of a native output are for Vercel's own router: createOutputRouter()
 * serves a folder's index.html at the folder itself, so the overrides that rename it are left out first.
 */
async function serve(outputDir) {
  const file = path.join(outputDir, "config.json");
  const { overrides, ...config } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify(config));
  return createOutputRouter(outputDir, { baseUrl: BASE });
}

const FULL = { markdown: true, metrics: true, siteOrigin: SITE_ORIGIN, analytics: true };
const PROFILE_TRACES = /Server-Timing|X-Marque-Region/i;
/** A bundle with the generator's name taken out: that is all that may tell the builders apart. */
const withoutGenerator = (files) => [...files].map(([name, source]) => [name, source.replace(/^(\/\/ Generated by )adapters\/vercel\/(?:prebuilt|overlay)\.mjs/, "$1*")]);

describe("vercel markdown and metrics: what the three builders write", () => {
  const analyticsSets = [{}, { analytics: true }, { analyticsHttp: true }, { analytics: true, analyticsHttp: true }, DIRECT, { ...DIRECT, analytics: true }];
  for (const [i, analytics] of analyticsSets.entries()) {
    test(`the same function from each, for every mix of markdown, metrics and profile, with ${JSON.stringify(analytics)}`, async () => {
      const unmeasured = new Map(); // the bundles without metrics, by the other two options
      for (const markdown of [false, true]) {
        for (const metrics of [false, true]) {
          // Only events carry metrics, so without any analytics asking for them does nothing.
          const isMeasured = metrics && i > 0;
          for (const profile of [false, true]) {
            const options = { markdown, metrics, profile, siteOrigin: i % 2 === 0 ? SITE_ORIGIN : null, ...analytics };
            const label = JSON.stringify(options);
            const bundles = [];
            for (const name of BUILDER_NAMES) {
              const { outputDir, summary } = await build(name, options);
              assert.deepEqual([summary.markdown, summary.metrics, summary.profile, summary.siteOrigin], [markdown, isMeasured, profile, options.siteOrigin], label);
              assert.deepEqual(summary.enrolledSummary.map((page) => "compressed" in page), PATHS.map(() => isMeasured), label);
              assert.ok(summary.funcGzipBytes < EDGE_BUNDLE_LIMIT_BYTES);
              bundles.push(readBundle(outputDir));
            }
            const [prebuilt, overlay, native] = bundles;
            assert.deepEqual(native, overlay, label);
            assert.deepEqual(withoutGenerator(prebuilt), withoutGenerator(overlay), label);

            const [index, pages] = [prebuilt.get("index.js"), prebuilt.get("pages.js")];
            assert.deepEqual([index.includes('"./core/negotiation.js"'), prebuilt.has("core/markdown.js")], [markdown, false], label);
            assert.equal(PROFILE_TRACES.test(index), profile, label);
            assert.equal(index.includes("process.env.VERCEL_REGION"), profile || isMeasured, label);
            assert.deepEqual([index.includes("markdown: true"), index.includes("metrics: true")], [markdown, isMeasured], label);
            assert.deepEqual([pages.includes("MARKDOWN_HEADERS"), pages.includes('"compressed":')], [markdown, isMeasured], label);

            const others = JSON.stringify({ markdown, profile });
            if (!metrics) unmeasured.set(others, prebuilt);
            else if (isMeasured) assert.notDeepEqual(prebuilt, unmeasured.get(others), label);
            else assert.deepEqual(prebuilt, unmeasured.get(others), `${label}: exactly the function without metrics`);
          }
        }
      }
    });
  }

  for (const name of BUILDER_NAMES) {
    test(`${name}: off by default, and then nothing about either is in the build, the responses or the events`, async () => {
      const [omitted, off] = [await build(name, { analytics: true }), await build(name, { analytics: true, markdown: false, metrics: false })];
      const files = readBundle(omitted.outputDir);
      assert.deepEqual(readBundle(off.outputDir), files);
      assert.doesNotMatch(files.get("index.js"), /markdown|metrics|performance|VERCEL_REGION/i);
      assert.doesNotMatch(files.get("pages.js"), /MARKDOWN_HEADERS|"markdown|"compressed/);

      const router = await serve(omitted.outputDir);
      const { result, events } = await captureEvents(() => Promise.all(PATHS.map(async (p) =>
        snapshot(await router(requestTo(p, { headers: { ...WANTS_MARKDOWN, "accept-encoding": "br" } }))))));
      assert.deepEqual(result, PATHS.map((p) => compactResponse(p, "html", { vary: "User-Agent" })));
      assertSameEvents(events, PATHS.map((p) => compactEvent(p, "html", { reason: "prebuilt", metrics: null })));
      for (const event of events) assert.equal(Object.keys(event).length, 10);
    });

    test(`${name}: markdown, metrics and profile work alone and together`, async () => {
      for (const markdown of [false, true]) {
        for (const metrics of [false, true]) {
          for (const profile of [false, true]) {
            const label = JSON.stringify({ markdown, metrics, profile });
            const { outputDir } = await build(name, { ...FULL, markdown, metrics, profile });
            const router = await serve(outputDir);
            for (const format of ["html", "markdown", "html"]) {
              const headers = { accept: format === "markdown" ? "text/markdown" : "text/html", "accept-encoding": "gzip" };
              const { result, events } = await captureEvents(async () => snapshot(await router(requestTo("/glossary/", { headers }))));
              const served = markdown ? format : "html";
              const { "server-timing": timing, "x-marque-region": region, ...rest } = result.headers;
              assert.deepEqual({ ...result, headers: rest }, compactResponse("/glossary/", served, { vary: markdown ? NEGOTIATED_VARY : "User-Agent" }), label);
              if (profile) assert.match(timing, /^marque;dur=\d+\.\d{3}$/, label);
              assert.deepEqual([timing === undefined, region], profile ? [false, REGION] : [true, undefined], label);
              const extended = metrics ? {} : markdown ? NOT_MEASURED : null;
              assertSameEvents(events, [compactEvent("/glossary/", served, { reason: "prebuilt", codec: metrics ? "gzip" : null, metrics: extended })], label);
            }
          }
        }
      }
    });
  }

  for (const name of BUILDER_NAMES) {
    test(`${name}: with PostHog, the same responses as without any analytics, and each event's own metrics`, async () => {
      const visits = PATHS.flatMap((p) => ["html", "markdown"].flatMap((format) => ["br", "gzip", null].map((codec) => ({ p, format, codec }))));
      const ask = async (router) => {
        const responses = [];
        for (const { p, format, codec } of visits) {
          responses.push(await snapshot(await router(requestTo(p, { headers: { accept: `text/${format}`, ...(codec && { "accept-encoding": codec }) } }))));
        }
        return responses;
      };
      const off = await build(name, { markdown: true, metrics: true, siteOrigin: SITE_ORIGIN });
      assert.equal(off.summary.metrics, false, "nothing would carry them");
      const { result: expected } = await captureEvents(async () => ask(await serve(off.outputDir)), { json: false });
      assert.deepEqual(expected, visits.map(({ p, format }) => compactResponse(p, format)));

      for (const analytics of [false, true]) {
        const { outputDir, summary } = await build(name, { ...FULL, ...DIRECT, analytics });
        assert.equal(summary.metrics, true);
        const { result, events } = await captureEvents(async () => ask(await serve(outputDir)), { json: analytics, posthog: true });
        assert.deepEqual(result, expected);
        assertSameEvents(events, visits.map(({ p, format, codec }) => compactEvent(p, format, { reason: "prebuilt", codec })));
        for (const { metrics } of events) assert.ok(Number.isSafeInteger(metrics.processingUs) && metrics.processingUs > 0, String(metrics.processingUs));
      }
    });
  }

  test("the size estimates in a build are those of the documented settings, and the same in every build", async () => {
    const summaries = [];
    for (const name of [...BUILDER_NAMES, ...BUILDER_NAMES]) summaries.push((await build(name, FULL)).summary.enrolledSummary);
    for (const enrolled of summaries) {
      assert.deepEqual(enrolled.map(({ responseHeaders, source, ...page }) => page), PATHS.map((p) => ({
        path: p, rawBytes: bytesOf(SITE[p]), compactBytes: bytesOf(EXPECTED[p].html), markdownBytes: bytesOf(EXPECTED[p].markdown), compressed: EXPECTED[p].sizes,
      })));
    }

    // Every gzip level makes the same of a page this short, so the settings are also checked on a long text.
    const words = shuffled(Array.from({ length: 12_000 }, (_, i) => `term${(i * i) % 997} covers ${i % 89}`), 3);
    const text = Buffer.from(words.join(" "));
    assert.notEqual(gzipSync(text, { level: 9 }).length, sizesOf(text).gzip);
    for (let i = 0; i < 3; i++) assert.deepEqual(estimateCompressedBytes(text), sizesOf(text));
  });
});

// ---------------------------------------------------------------- many requests at once

const PUBLIC = "public, max-age=300";
const ETAG = '"v1"';
const MODIFIED = "Tue, 01 Dec 2026 09:00:00 GMT";
/** [Accept, the format it gets] */
const NEGOTIATION = [
  ["text/markdown", "markdown"], ["text/markdown, text/html;q=0.9", "markdown"],
  ["text/markdown, text/html", "html"], // a tie
  ["text/html, text/markdown;q=0.5", "html"], ["text/markdown;q=0", "html"], ["*/*", "html"], ["text/*", "html"], [null, "html"],
];
/** [conditional headers, what an origin with ETAG and MODIFIED answers] */
const CONDITIONS = [
  [{ "if-match": '"other"' }, 412], [{ "if-match": ETAG }, 200], [{ "if-none-match": "*" }, 304],
  [{ "if-modified-since": "Wed, 02 Dec 2026 09:00:00 GMT" }, 304], [{ "if-unmodified-since": "Mon, 30 Nov 2026 09:00:00 GMT" }, 412],
];
const isConditional = (request) => CONDITIONS.some(([headers]) => Object.keys(headers).some((name) => request.headers.has(name)));
const KINDS = [
  ...NEGOTIATION.map(([accept, format]) => ({ type: "page", headers: accept === null ? {} : { accept }, format })),
  ...CONDITIONS.flatMap(([headers, status]) => ["html", "markdown"].map((format) =>
    ({ type: "conditional", headers: { accept: `text/${format}`, ...headers }, format, status }))),
  { type: "bypass", headers: WANTS_MARKDOWN, query: "?plan=team", reason: "query_string" },
  { type: "bypass", headers: { ...WANTS_MARKDOWN, "cache-control": "no-transform" }, reason: "request_no_transform" },
  { type: "bypass", headers: { ...WANTS_MARKDOWN, "cf-access-other": "x" }, reason: "unsafe_request_header" },
  { type: "cookie", headers: { ...WANTS_MARKDOWN, cookie: "session=1" } },
  { type: "browser", ua: BROWSER_UA, headers: WANTS_MARKDOWN },
  { type: "browser", ua: BROWSER_UA, headers: { ...WANTS_MARKDOWN, "if-none-match": "*" } },
  { type: "method", method: "HEAD", headers: WANTS_MARKDOWN },
  { type: "method", method: "POST", headers: WANTS_MARKDOWN },
];
/** [Accept-Encoding, the coding a prebuilt page's estimate is in] */
const ENCODINGS = [["br, gzip", "br"], [null, null], ["gzip;q=1, br;q=0.5", "gzip"], ["*", null]];

/** Every kind on every page, twice, from different readers. More than 150 requests, always the same ones. */
const BATCH = [0, 1].flatMap((round) => PATHS.flatMap((pathname, i) => KINDS.map((kind, j) => {
  const reader = READERS[(i + j + round) % READERS.length];
  const [acceptEncoding, codec] = ENCODINGS[(i + j + 2 * round) % ENCODINGS.length];
  const headers = { ...kind.headers, ...(acceptEncoding !== null && { "accept-encoding": acceptEncoding }) };
  return {
    ...kind, pathname, reader, codec,
    label: `${kind.type} ${kind.method ?? "GET"} ${pathname}${kind.query ?? ""} ${JSON.stringify(headers)}`,
    make: () => requestTo(pathname + (kind.query ?? ""), { ua: kind.ua ?? USER_AGENTS.readers[reader], method: kind.method, headers }),
  };
})));
const SHUFFLED = shuffled(BATCH, 7);
/** Between them these ask for every page as HTML first and as Markdown first. */
const ORDERS = { shuffled: SHUFFLED, reversed: [...SHUFFLED].reverse() };

/** Send a whole batch at once, and compare every response and the full set of events. */
async function runBatch(label, batch, send, expect, capture = captureEvents) {
  assert.ok(batch.length >= 150);
  const { result, events } = await capture(() => Promise.all(batch.map(async (item) => snapshot(await send(item.make())))));
  const expected = await Promise.all(batch.map(expect));
  for (const [i, item] of batch.entries()) assert.deepEqual(result[i], expected[i].response, `${label}: ${item.label}`);
  assertSameEvents(events, expected.flatMap(({ event }) => event ?? []), label);
}

describe("vercel markdown and metrics: a built site under mixed concurrent requests", () => {
  /** The static file, as createOutputRouter() serves it. */
  const staticResponse = ({ pathname, method = "GET" }, siteHeaders) => (method === "POST"
    ? { status: 405, headers: { ...siteHeaders, "content-type": "text/plain; charset=utf-8" }, body: "Method not allowed" }
    : {
      status: 200, body: method === "HEAD" ? "" : SITE[pathname],
      headers: {
        ...siteHeaders, "content-type": HTML_TYPE, "cache-control": "public, max-age=0, must-revalidate", "accept-ranges": "bytes",
        "content-length": String(bytesOf(SITE[pathname])),
      },
    });

  const REMOTES = { "an HTTP collector": [{ analyticsHttp: true }, { http: true }], PostHog: [DIRECT, { posthog: true }] };
  for (const [name, [remote, [analytics, sinks]]] of BUILDER_NAMES.flatMap((builder) => Object.entries(REMOTES).map((entry) => [builder, entry]))) {
    test(`${name}, JSON lines and ${remote}: ${BATCH.length} requests in two orders, cold and warm`, async () => {
      const { outputDir } = await build(name, { ...FULL, ...analytics });
      // Vercel itself adds a native build's header rules to its static files, from vercel.json.
      const staticHeaders = name === "native" ? {} : SITE_HEADERS;
      const expect = (item) => {
        const { type, pathname, reader, format, codec } = item;
        if (type === "page") return { response: compactResponse(pathname, format), event: compactEvent(pathname, format, { reader, codec, reason: "prebuilt" }) };
        // The function only continues to the next route. It does not see what answers there, so it states no format.
        const reason = { conditional: "request_bypass", bypass: item.reason }[type];
        return {
          response: staticResponse(item, staticHeaders),
          event: reason && eventOf({ page: pathname, reader, result: "original", reason, metrics: { format: null } }),
        };
      };
      for (const [order, batch] of Object.entries(ORDERS)) {
        const router = await serve(outputDir);
        for (const state of ["cold", "warm"]) {
          await runBatch(`${name}, ${order}, ${state}`, batch, router, expect, (fn) => captureEvents(fn, sinks));
        }
        const routed = batch.filter(({ type }) => ["page", "conditional", "bypass"].includes(type)).length;
        assert.equal(router.middlewareCalls, 2 * routed, "browsers, cookies and other methods never reach the function");
      }
    });
  }
});

/** What the site's own server answers, with the validators and CDN headers of a real one. */
function originAnswer(request) {
  const { pathname } = new URL(request.url);
  if (request.method === "POST") return new Response("posted", { headers: { "content-type": "text/plain" } });
  const { headers } = request;
  const isAfter = (name) => Date.parse(headers.get(name)) >= Date.parse(MODIFIED);
  const names = (name) => ["*", ETAG].includes(headers.get(name));
  let status = 200;
  if (headers.has("if-match") ? !names("if-match") : headers.has("if-unmodified-since") && !isAfter("if-unmodified-since")) status = 412;
  else if (headers.has("if-none-match") ? names("if-none-match") : headers.has("if-modified-since") && isAfter("if-modified-since")) status = 304;
  const common = { etag: ETAG, "last-modified": MODIFIED, "cache-control": PUBLIC };
  if (status !== 200) return new Response(null, { status, headers: common });
  return new Response(request.method === "HEAD" ? null : SITE[pathname], {
    headers: { ...common, ...SITE_HEADERS, "content-type": HTML_TYPE, "vercel-cdn-cache-control": "max-age=60", "x-nextjs-cache": "HIT" },
  });
}

/** The origin with waits of a few turns, never the same for two requests in a row, so that requests overlap. */
function createOrigin(answer = originAnswer) {
  const origin = async (request) => {
    origin.calls.push(request);
    for (let turns = (origin.calls.length * 7) % 5; turns > 0; turns--) await tick();
    return origin.answer(request);
  };
  return Object.assign(origin, { calls: [], answer });
}

/** A shared store behind promises and copies, as a remote one is. It keeps every page that is put into it. */
function createSharedStore() {
  const memory = createMemoryCacheStore();
  const stored = [];
  const methods = ["getUrl", "put", "invalidateUrl", "invalidatePath", "clear", "beginFetch", "renew", "supersede", "validate", "deleteEntry"];
  const store = Object.fromEntries(methods.map((method) => [method, async (...args) => {
    if (method === "put") stored.push(args[0]);
    return structuredClone(await memory[method](...structuredClone(args)));
  }]));
  return { store, stored };
}

const eventsInto = (events) => ({ environment: "test", onEvent: (event) => { events.push(event); } });
const directCapture = (events) => async (fn) => {
  events.length = 0;
  const result = await fn();
  return { result, events: [...events] };
};

/** The handler behind its rewrites, on the site above. */
function createRoute(options = {}) {
  const events = [];
  const origin = createOrigin();
  const route = createHandleRequest({ paths: PATHS, upstream: origin, markdown: true, metrics: true, siteOrigin: SITE_ORIGIN, analytics: eventsInto(events), ...options });
  return { route, events, origin };
}

/** Each source of pages: [label, options for createRoute() and what to look at afterwards] */
const SOURCES = {
  "cache: false": () => ({ options: { cache: false } }),
  "cache: true": () => ({ options: { cache: true }, isCached: true }),
  "a shared store": () => {
    const { store, stored } = createSharedStore();
    return { options: { cache: { store, storeTimeoutMs: 30_000 } }, isCached: true, stored };
  },
  "an injected cache made without markdown": () => {
    const cache = createCompactHtmlCache();
    return { options: { cache }, isCached: true, cache };
  },
  loadPage: () => {
    const pages = createOrigin();
    return { options: { loadPage: (_path, request) => pages(request) }, pages };
  },
};

/** What the dynamic paths answer: a compact page, or exactly what the origin says. */
async function expectDynamic(item) {
  const { type, pathname, reader, format, status } = item;
  if (type === "page" || status === 200) {
    return { response: compactResponse(pathname, format), event: compactEvent(pathname, format, { reader, reason: "optimized" }) };
  }
  const event = {
    conditional: status === 412
      ? { result: "error", reason: "upstream_4xx", metrics: {} }
      : { result: "original", reason: "status_not_200", metrics: {} },
    bypass: { result: "original", reason: item.reason, metrics: { format: "html" } },
  }[type];
  return { response: await snapshot(originAnswer(item.make())), event: event && eventOf({ page: pathname, reader, ...event }) };
}

describe("vercel markdown and metrics: pages made per request, under mixed concurrent requests", () => {
  for (const [label, setUp] of Object.entries(SOURCES)) {
    test(`createHandleRequest, ${label}: ${BATCH.length} requests in two orders, cold and warm`, async () => {
      for (const [order, batch] of Object.entries(ORDERS)) {
        const { options, isCached, stored, cache, pages } = setUp();
        const { route, events, origin } = createRoute(options);
        for (const state of ["cold", "warm"]) await runBatch(`${label}, ${order}, ${state}`, batch, route, expectDynamic, directCapture(events));

        if (pages) {
          // loadPage is asked for whole pages only. Every other request, with its own conditions, is the app's to answer.
          const [own, others] = [batch.filter(({ type }) => type === "page"), batch.filter(({ type }) => type !== "page")];
          assert.deepEqual([pages.calls.length, pages.calls.filter(isConditional).length], [2 * own.length, 0], `${label}, ${order}`);
          const conditional = others.filter((item) => isConditional(item.make())).length;
          assert.ok(conditional >= 2 * CONDITIONS.length * PATHS.length);
          assert.deepEqual([origin.calls.length, origin.calls.filter(isConditional).length], [2 * others.length, 2 * conditional], `${label}, ${order}`);
        }

        // After all of that the cache holds each page once, as HTML, and still answers from it.
        if (!isCached) continue;
        const calls = origin.calls.length;
        for (const p of PATHS) assert.deepEqual(await snapshot(await route(requestTo(p))), compactResponse(p, "html"), `${label}: ${p} is replayed`);
        assert.equal(origin.calls.length, calls, `${label}, ${order}: every page is still a hit`);
        if (cache) assert.deepEqual([cache.stats().entries, cache.stats().invalidated], [PATHS.length, 0]);
        for (const entry of stored ?? []) {
          assert.equal(Buffer.from(entry.bodyBytes).toString("utf8"), EXPECTED[entry.pathname].html, "only compact HTML is ever stored");
          assert.equal(new Map(entry.replayHeaders).get("content-type"), HTML_TYPE);
        }
        if (stored) assert.ok(stored.length >= PATHS.length);
      }
    });
  }

  test(`createMiddleware: ${BATCH.length} requests in two orders, cold and warm`, async () => {
    const NEXT = { status: 200, headers: { [MIDDLEWARE_NEXT_HEADER]: "1" }, body: "" };
    const expect = async (item) => {
      const { type, pathname, reader } = item;
      if (type === "page") return expectDynamic(item);
      // Everything else continues to the site's own file, also a condition that the page would meet: only that file
      // has validators. There is no route in front, so the cookie is seen here.
      const reason = { conditional: "request_bypass", bypass: item.reason, cookie: "unsafe_request_header" }[type];
      return { response: NEXT, event: reason && eventOf({ page: pathname, reader, result: "original", reason, metrics: { format: null } }) };
    };
    for (const [order, batch] of Object.entries(ORDERS)) {
      const events = [];
      const origin = createOrigin();
      const middleware = createMiddleware({
        paths: PATHS, loadPage: (_path, request) => origin(request), markdown: true, metrics: true, siteOrigin: SITE_ORIGIN, analytics: eventsInto(events),
      });
      for (const state of ["cold", "warm"]) await runBatch(`createMiddleware, ${order}, ${state}`, batch, middleware, expect, directCapture(events));
      const loads = 2 * batch.filter(({ type }) => type === "page").length;
      assert.deepEqual([origin.calls.length, origin.calls.filter(isConditional).length], [loads, 0], `${order}: loadPage is called for nothing else`);
    }
  });

  test("a page that is not valid UTF-8 is never converted, also when the first request is for Markdown", async () => {
    const bytes = Buffer.concat([Buffer.from(SITE["/coverage/"]), Buffer.from([0xff])]);
    const page = () => new Response(bytes, { headers: { "content-type": HTML_TYPE, "cache-control": PUBLIC } });
    let conversions = 0; // counted, because an error from a converter is caught
    const convert = { htmlToMarkdown: () => { conversions++; return "# Coverage"; } };
    const original = { result: "original", reason: "invalid_utf8" };
    for (const [label, options] of Object.entries({ "cache: false": { cache: false }, "cache: true": { cache: true }, loadPage: { loadPage: page } })) {
      const { route, origin, events } = createRoute({ ...options, ...convert });
      origin.answer = page;
      for (const format of ["markdown", "html", "markdown"]) {
        const response = await route(requestTo("/coverage/", { headers: { accept: `text/${format}` } }));
        assert.deepEqual([response.status, Object.fromEntries(response.headers)], [200, Object.fromEntries(page().headers)], `${label}, ${format}`);
        assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes), `${label}, ${format}: byte for byte`);
      }
      // The origin's own answer passes through here, and it is declared as HTML. Bytes that are no text have no HTML sizes.
      const event = eventOf({ page: "/coverage/", ...original, metrics: { format: "html" } });
      assert.deepEqual(events.map(settle), Array(3).fill(event), label);
    }

    const events = [];
    const middleware = createMiddleware({ paths: PATHS, loadPage: page, markdown: true, metrics: true, analytics: eventsInto(events), ...convert });
    for (const format of ["markdown", "html", "markdown"]) {
      const response = await snapshot(await middleware(requestTo("/coverage/", { headers: { accept: `text/${format}` } })));
      assert.deepEqual(response, { status: 200, headers: { [MIDDLEWARE_NEXT_HEADER]: "1" }, body: "" }, format);
    }
    assert.deepEqual(events.map(settle).map(({ result, reason }) => ({ result, reason })), Array(3).fill(original));
    assert.equal(conversions, 0);
  });

  for (const [label, setUp] of Object.entries(SOURCES).filter(([, source]) => source().isCached)) {
    test(`${label}: HTML and Markdown in both orders, one request after the other`, async () => {
      // [the formats asked for, how many requests have reached the origin after each]
      for (const [formats, fetches] of [
        [["html", "markdown", "html", "markdown", "html"], [1, 2, 2, 3, 3]],
        [["markdown", "html", "html", "markdown", "html"], [1, 2, 2, 3, 3]],
      ]) {
        const { route, events, origin } = createRoute(setUp().options);
        for (const [i, format] of formats.entries()) {
          const response = await snapshot(await route(requestTo("/coverage/", { headers: { accept: `text/${format}` } })));
          assert.deepEqual(response, compactResponse("/coverage/", format), `${label}: request ${i}`);
          assert.equal(origin.calls.length, fetches[i], `${label}: request ${i}`);
        }
        assert.deepEqual(events.map(settle), formats.map((format) => compactEvent("/coverage/", format, { reason: "optimized" })));
      }
    });

    test(`${label}: nothing the origin answers to a request for Markdown changes the stored HTML`, async () => {
      const { route, origin } = createRoute(setUp().options);
      const warm = await snapshot(await route(requestTo("/coverage/")));
      const page = (body, headers) => () => new Response(body, { headers: { "content-type": HTML_TYPE, "cache-control": PUBLIC, ...headers } });
      for (const answer of [
        page(SITE["/"], { etag: '"v2"' }), page(SITE["/coverage/"], { "cache-control": "private, no-store" }), page(SITE["/coverage/"], { vary: "Cookie" }),
        () => new Response("gone", { status: 404 }), () => new Response(null, { status: 304, headers: { etag: '"v2"' } }),
        () => { throw new Error("down"); },
      ]) {
        origin.answer = answer;
        for (const headers of [WANTS_MARKDOWN, { ...WANTS_MARKDOWN, "if-none-match": ETAG }, { ...WANTS_MARKDOWN, "cache-control": "no-cache" }]) {
          await route(requestTo("/coverage/", { headers })).then((response) => response.text(), (error) => assert.equal(error.message, "down"));
        }
      }
      const calls = origin.calls.length;
      assert.deepEqual(await snapshot(await route(requestTo("/coverage/"))), warm);
      assert.equal(origin.calls.length, calls, "still a hit");
    });
  }

  test("pages an injected cache stored before Markdown was on are replayed with Accept in Vary", async () => {
    const cache = createCompactHtmlCache();
    const legacy = createRoute({ cache, markdown: false, metrics: false });
    for (const p of PATHS) assert.deepEqual(await snapshot(await legacy.route(requestTo(p))), compactResponse(p, "html", { vary: "User-Agent" }));
    assert.deepEqual(legacy.events.map(settle), PATHS.map((p) => compactEvent(p, "html", { reason: "optimized", metrics: null })));

    const { route, origin, events } = createRoute({ cache });
    for (const p of PATHS) {
      for (const format of ["html", "markdown", "html"]) {
        assert.deepEqual(await snapshot(await route(requestTo(p, { headers: { accept: `text/${format}` } }))), compactResponse(p, format), p);
      }
    }
    assert.equal(origin.calls.length, PATHS.length, "only Markdown went to the origin");
    assert.deepEqual([cache.stats().hits, cache.stats().stored], [2 * PATHS.length, PATHS.length]);
    assert.equal(events.length, 3 * PATHS.length);
  });

  test("the origin's own Vary is kept, with what Marque needs added once", async () => {
    for (const [own, html] of [["Accept-Encoding", "Accept-Encoding, User-Agent, Accept"], ["accept, USER-AGENT", "accept, USER-AGENT"], ["*", "*"]]) {
      for (const cache of [false, true]) {
        const { route, origin } = createRoute({ cache });
        origin.answer = () => new Response(SITE["/"], { headers: { "content-type": HTML_TYPE, "cache-control": PUBLIC, vary: own } });
        for (const accept of ["text/html", "text/markdown", "text/html"]) {
          const response = await route(requestTo("/", { headers: { accept } }));
          assert.deepEqual([response.headers.get("vary"), response.headers.get("content-type")], [html, `${accept}; charset=utf-8`], `${own}, cache: ${cache}`);
        }
      }
    }
  });
});

// ---------------------------------------------------------------- canonical and robots

const OWN = (p) => `<${SITE_ORIGIN}${p}>; rel="canonical"`;
const EXTERNAL = "https://external.example/post";
const canonicalTag = (href) => `<link rel="canonical" href="${href}">`;
const robotsTag = (content) => `<meta name="robots" content="${content}">`;
const always = (value) => () => value;

/**
 * [label, the page's <head>, the site's own headers for it, Link with a site origin, Link without one, X-Robots-Tag].
 * `Link` is a function of the page's path, or null for no header.
 */
const HEAD_CASES = [
  ["an external canonical is kept as it is", canonicalTag(EXTERNAL), {}, always(`<${EXTERNAL}>; rel="canonical"`), always(`<${EXTERNAL}>; rel="canonical"`), null],
  ["with its query, and with its entities decoded", canonicalTag(`${EXTERNAL}?a=1&amp;b=2`), {},
    always(`<${EXTERNAL}?a=1&b=2>; rel="canonical"`), always(`<${EXTERNAL}?a=1&b=2>; rel="canonical"`), null],
  ["a page that names none is its own", "", {}, OWN, null, null],
  ["a root-relative canonical", canonicalTag("/alt/"), {}, always(OWN("/alt/")), null, null],
  ["a relative canonical", canonicalTag("sibling/"), {}, (p) => OWN(`${p}sibling/`), null, null],
  ["a relative canonical under <base>", `<base href="/docs/">${canonicalTag("sibling/")}`, {}, always(OWN("/docs/sibling/")), null, null],
  ["two different canonicals: neither", canonicalTag(EXTERNAL) + canonicalTag("https://external.example/other"), {}, null, null, null],
  ["the same canonical twice", canonicalTag(EXTERNAL) + canonicalTag(EXTERNAL), {}, always(`<${EXTERNAL}>; rel="canonical"`), always(`<${EXTERNAL}>; rel="canonical"`), null],
  ["a script URL", canonicalTag("javascript:alert(1)"), {}, null, null, null],
  ["a data URL", canonicalTag("data:text/html,x"), {}, null, null, null],
  ["a URL with credentials", canonicalTag("https://user:pass@example.com/a"), {}, null, null, null],
  ["a canonical inside <template>", `<template>${canonicalTag(EXTERNAL)}</template>`, {}, OWN, null, null],
  ["a canonical inside a comment", `<!-- ${canonicalTag(EXTERNAL)} -->`, {}, OWN, null, null],
  ["a canonical inside <script>", `<script>const tag = '${canonicalTag(EXTERNAL)}';</script>`, {}, OWN, null, null],
  ["a canonical inside <noscript>", `<noscript>${canonicalTag(EXTERNAL)}</noscript>`, {}, OWN, null, null],
  ["the site's own canonical Link wins", canonicalTag(EXTERNAL), { link: '<https://own.example/x>; rel="canonical"' },
    always('<https://own.example/x>; rel="canonical"'), always('<https://own.example/x>; rel="canonical"'), null],
  ["also with rel=\"alternate canonical\"", canonicalTag(EXTERNAL), { link: '<https://own.example/x>; rel="alternate canonical"' },
    always('<https://own.example/x>; rel="alternate canonical"'), always('<https://own.example/x>; rel="alternate canonical"'), null],
  ["also unquoted, after another entry", "", { link: "</a.css>; rel=preload, <https://own.example/x>; title=x; REL=Canonical" },
    always("</a.css>; rel=preload, <https://own.example/x>; title=x; REL=Canonical"), always("</a.css>; rel=preload, <https://own.example/x>; title=x; REL=Canonical"), null],
  ["a URL that contains ;rel=canonical is not one", canonicalTag(EXTERNAL), { link: '<https://own.example/a;rel=canonical>; rel="preload"' },
    always(`<https://own.example/a;rel=canonical>; rel="preload", <${EXTERNAL}>; rel="canonical"`),
    always(`<https://own.example/a;rel=canonical>; rel="preload", <${EXTERNAL}>; rel="canonical"`), null],
  ["nor is a quoted title that says so", canonicalTag(EXTERNAL), { link: '</a>; rel="next"; title="x, <y>; rel=canonical"' },
    always(`</a>; rel="next"; title="x, <y>; rel=canonical", <${EXTERNAL}>; rel="canonical"`),
    always(`</a>; rel="next"; title="x, <y>; rel=canonical", <${EXTERNAL}>; rel="canonical"`), null],

  ["noindex, follow", robotsTag("noindex, follow"), {}, OWN, null, "noindex, follow"],
  ["index, follow adds nothing", robotsTag("index, follow"), {}, OWN, null, null],
  ["none", robotsTag("NONE"), {}, OWN, null, "none"],
  ["preview limits on an indexable page never say noindex", robotsTag("index, follow, max-snippet:-1, max-image-preview:large"), {},
    OWN, null, "index, follow, max-snippet:-1, max-image-preview:large"],
  ["robots rules inside <template> and a comment", `<template>${robotsTag("noindex")}</template><!-- ${robotsTag("noindex")} -->`, {}, OWN, null, null],
  ["a date with a comma", robotsTag("unavailable_after: Wed, 03 Dec 2025 13:09:53 GMT, noarchive"), {}, OWN, null,
    "unavailable_after: 03 dec 2025 13:09:53 gmt, noarchive"],
  ["a date with a long weekday", robotsTag("noindex, unavailable_after: Friday, 25-Aug-28 15:00:00 GMT"), {}, OWN, null,
    "noindex, unavailable_after: 25-aug-28 15:00:00 gmt"],
  ["none goes before the site's rule for one crawler", robotsTag("none"), { "x-robots-tag": "googlebot: nofollow" }, OWN, null, "none, googlebot: nofollow"],
  ["noindex goes after the site's date, and before its crawlers", robotsTag("noindex"),
    { "x-robots-tag": "unavailable_after: Wed, 03 Dec 2025 13:09:53 GMT, otherbot: noarchive" }, OWN, null,
    "unavailable_after: Wed, 03 Dec 2025 13:09:53 GMT, noindex, otherbot: noarchive"],
  ["a site header that already says it", robotsTag("noindex"), { "x-robots-tag": "NoIndex, nofollow" }, OWN, null, "NoIndex, nofollow"],
  ["the site's index gives way to the page's noindex", robotsTag("noindex"), { "x-robots-tag": "index" }, OWN, null, "noindex"],
  ...[
    ["nofollow", "noindex, follow", "nofollow, noindex"],
    ["none", "noarchive, index, follow", "none, noarchive"],
    ["noindex", "index, nofollow", "noindex, nofollow"],
    ["NOFOLLOW", "NOINDEX, FOLLOW", "NOFOLLOW, noindex"],
    ["all", "nofollow", "nofollow"],
    ["index, follow", "none", "none"],
    [null, "all, nofollow", "nofollow"],
    ["nofollow, googlebot: follow", "noindex, follow", "nofollow, noindex, googlebot: follow"],
    ["googlebot: follow", "none", "none, googlebot: follow"],
    ["googlebot: nofollow", "noindex, follow", "noindex, follow, googlebot: nofollow"],
    ["googlebot: noindex", "index, noarchive", "index, noarchive, googlebot: noindex"],
  ].map(([own, meta, expected]) => [`the site's ${own} with the page's ${meta}`, robotsTag(meta), own === null ? {} : { "x-robots-tag": own }, OWN, null, expected]),
];
const CASES = HEAD_CASES.map(([label, head, siteHeaders, linkWithOrigin, linkWithout, robots], i) => {
  const pathname = `/case-${String(i).padStart(2, "0")}/`;
  return {
    label, pathname, siteHeaders, html: pageOf({ head }),
    wanted: (siteOrigin) => ({
      ...siteHeaders, "x-content-type-options": "nosniff",
      ...Object.fromEntries(Object.entries({ link: (siteOrigin ? linkWithOrigin : linkWithout)?.(pathname) ?? siteHeaders.link, "x-robots-tag": robots ?? undefined })
        .filter(([, value]) => value !== undefined)),
    }),
  };
});

describe("vercel markdown and metrics: canonical, robots and nosniff headers", () => {
  const BASIC = { "cache-control": "private, no-store", vary: NEGOTIATED_VARY };

  for (const siteOrigin of [SITE_ORIGIN, null]) {
    test(`from the page's own <head>, on every dynamic path, with site origin ${siteOrigin}`, async () => {
      for (const { label, pathname, siteHeaders, html, wanted } of CASES) {
        const want = wanted(siteOrigin);
        const metadata = extractHtmlMarkdownMetadata(html, { enrolledPath: pathname, siteOrigin });
        assert.deepEqual(buildMarkdownResponseHeaders(siteHeaders, metadata), want, label);

        const page = () => new Response(html, { headers: { "content-type": HTML_TYPE, "cache-control": PUBLIC, ...siteHeaders } });
        const options = { paths: [pathname], markdown: true, siteOrigin };
        for (const [name, send] of Object.entries({
          handler: createHandleRequest({ ...options, upstream: async () => page() }),
          "handler with a cache": createHandleRequest({ ...options, upstream: async () => page(), cache: true }),
          "middleware given a string": createMiddleware({ ...options, loadPage: () => html, responseHeaders: siteHeaders }),
          "middleware given a response": createMiddleware({ ...options, loadPage: page }),
        })) {
          for (const accept of ["text/html", "text/markdown", "text/html"]) {
            const { headers, body } = await snapshot(await send(requestTo(pathname, { headers: { accept } })));
            const own = accept === "text/markdown" ? want : siteHeaders;
            assert.deepEqual(headers, { "content-type": `${accept}; charset=utf-8`, ...BASIC, ...own }, `${name}, ${accept}: ${label}`);
            assert.doesNotMatch(body, /preview\.example/, label);
            if (accept === "text/markdown") assert.doesNotMatch(body, /user:pass/, label);
          }
        }
      }
    });

    for (const name of BUILDER_NAMES) {
      test(`${name}: the same headers from a build, or no build at all, with site origin ${siteOrigin}`, async () => {
        const rulesFor = (cases) => cases.filter(({ siteHeaders }) => Object.keys(siteHeaders).length > 0)
          .map(({ pathname, siteHeaders }) => ({ src: `^${pathname}$`, headers: siteHeaders }));
        // Vercel may put the site's own value over the function's, so a build refuses one that would lose something.
        const isLost = ({ siteHeaders, wanted }) => Object.entries(wanted(siteOrigin)).some(([key, value]) => siteHeaders[key] !== undefined && siteHeaders[key] !== value);
        const [refused, kept] = [CASES.filter(isLost), CASES.filter((item) => !isLost(item))];
        assert.ok(refused.length >= 5 && kept.length >= 20);

        const site = { staticDir: staticSite(Object.fromEntries(CASES.map(({ pathname, html }) => [pathname, html]))) };
        const options = { markdown: true, siteOrigin };
        const { outputDir } = await build(name, { ...options, paths: kept.map(({ pathname }) => pathname) }, { ...site, headerRules: rulesFor(kept) });
        const router = await serve(outputDir);
        for (const { label, pathname, siteHeaders, wanted } of kept) {
          for (const format of ["markdown", "html"]) {
            const { headers } = await snapshot(await router(requestTo(pathname, { headers: { accept: `text/${format}` } })));
            assert.deepEqual(headers, { "content-type": `text/${format}; charset=utf-8`, ...BASIC, ...(format === "markdown" ? wanted(siteOrigin) : siteHeaders) }, `${format}: ${label}`);
          }
        }
        for (const item of refused) {
          const only = { ...site, headerRules: rulesFor([item]) };
          await assert.rejects(build(name, { ...options, paths: [item.pathname] }, only), /may replace the one its Markdown version needs/, item.label);
          await build(name, { markdown: false, siteOrigin, paths: [item.pathname] }, only);
        }
      });
    }
  }

  test("nosniff is the function's own doing too, once, also without any header of the site", async () => {
    const page = { html: "<h1>Coverage</h1>", bytesBefore: 90, bytesAfter: 17, markdown: "# Coverage", markdownBytesAfter: 10 };
    for (const headers of [undefined, {}, { "X-Content-Type-Options": "nosniff" }]) {
      const send = createPrebuiltMiddleware({ paths: ["/a/"], pages: { "/a/": page }, markdown: true, prefersMarkdown, responseHeaders: headers });
      assert.deepEqual(await snapshot(await send(requestTo("/a/", { headers: WANTS_MARKDOWN }))), {
        status: 200, headers: { "content-type": MARKDOWN_TYPE, ...BASIC, "x-content-type-options": "nosniff" }, body: "# Coverage",
      });
    }
  });

  test("mergeRobotsTag never contradicts itself, whatever it is given, and agrees with core's", () => {
    for (const [own, rules, expected] of [
      ["", ["all", "nofollow"], "nofollow"], ["", ["index", "noindex"], "noindex"], ["", ["follow", "nofollow"], "nofollow"],
      ["", ["none", "index", "follow", "all"], "none"], ["", [" All ", "NoFollow", "nofollow"], "NoFollow"], ["", ["noindex", "follow"], "noindex, follow"],
      ["all, nofollow", ["noarchive"], "nofollow, noarchive"], ["NoIndex, Max-Snippet : 0", ["index", "max-snippet:0"], "NoIndex, Max-Snippet : 0"],
      ["nosnippet, unavailable_after: 2030-01-01", ["none", "noai"], "nosnippet, unavailable_after: 2030-01-01, none, noai"],
      ["none, googlebot: index, follow, all", ["follow", "noarchive"], "none, noarchive, googlebot: index, follow, all"],
      ["googlebot: noarchive, none", ["all", "noarchive"], "all, noarchive, googlebot: noarchive, none"],
      ["all, nofollow", [], "all, nofollow"], ["all, nofollow", null, "all, nofollow"], ["Index,NoIndex", ["", " "], "Index,NoIndex"], ["", [], null], [null, null, null],
    ]) {
      assert.equal(mergeRobotsTag(own, rules), expected, `${own} + ${rules}`);
      assert.equal(coreMergeRobotsTag(own, rules), expected, `core: ${own} + ${rules}`);
    }
  });

  test("which Link headers name a canonical", () => {
    for (const [value, expected] of [
      ['<https://a.example/>; rel="canonical"', true], ["<https://a.example/>;rel=canonical", true], ['<x>; rel="alternate canonical"', true],
      ['<x>; rel="next", <y>; rel="CANONICAL"', true], ['<x>; title="a\\", b"; rel="canonical"', true],
      ["<https://a.example/;rel=canonical>; rel=preload", false], ["<https://a.example/,;rel=canonical>; rel=preload", false], ['<x>; title="; rel=canonical"', false],
      ['<x>; rel="next"; rel="canonical"', false], ["<x>; rel=canonical-ish", false], ["rel=canonical", false], ["", false], [null, false],
      // Unclosed: no entry can be read, or added, after it.
      ["<x", true], ['<x>; rel="next', true], ['<x>; title="a\\"', true], ["<".repeat(65_536), true], [`"${'\\"'.repeat(32_768)}`, true],
    ]) {
      assert.equal(hasCanonicalLinkHeader(value), expected, String(value).slice(0, 80));
      assert.equal(coreHasCanonicalLinkHeader(value), expected, `core: ${String(value).slice(0, 80)}`);
    }
  });
});

// ---------------------------------------------------------------- damage, and pages without Markdown

const onePage = (pathname) => [pathname, SITE["/coverage/"]];
/** Change entries of a built pages.js. `edits` maps a path to a JavaScript expression of `page`. */
function editPages(outputDir, edits) {
  const file = path.join(outputDir, FUNC, "pages.js");
  const edited = new Set();
  const source = readFileSync(file, "utf8").replace(/^ {2}("\/[^"]*"): Object\.freeze\((\{.*\})\),$/gm, (line, key, page) => {
    const edit = edits.get(JSON.parse(key));
    if (edit === undefined) return line;
    edited.add(JSON.parse(key));
    return `  ${key}: ((page) => (${edit}))(${page}),`;
  });
  assert.equal(edited.size, edits.size, "every edit was made");
  writeFileSync(file, source);
}

/** Ask one built page for each format in turn, and check the response and its event. */
async function askInTurn(router, pathname, formats, expect, label) {
  for (const format of formats) {
    const headers = { accept: `text/${format}`, "accept-encoding": "br, gzip" };
    const { result, events } = await captureEvents(async () => snapshot(await router(requestTo(pathname, { headers }))));
    const { response, event } = expect(format);
    assert.deepEqual(result, response, `${label}, ${formats}: ${format}`);
    assertSameEvents(events, [event], `${label}, ${formats}: ${format}`);
  }
}
const BOTH_ORDERS = [["markdown", "html", "markdown"], ["html", "markdown", "html"]];

describe("vercel markdown and metrics: a damaged entry in a built function", () => {
  const COVERAGE = EXPECTED["/coverage/"];
  /** What an undamaged copy of `/coverage/` gives at the path a case uses. */
  const served = (pathname, format, codec) => {
    const versions = versionsOf(COVERAGE.raw, pathname);
    return {
      response: compactResponse(pathname, format, { versions, headHeaders: HEAD_HEADERS["/coverage/"] }),
      event: compactEvent(pathname, format, { versions, reason: "prebuilt", codec }),
    };
  };

  async function checkEdits(cases, expect) {
    const paths = cases.map((_, i) => `/damaged-${String(i).padStart(2, "0")}/`);
    const { outputDir } = await build("prebuilt", { ...FULL, paths: [...paths, "/intact/"] }, { staticDir: staticSite(Object.fromEntries([...paths, "/intact/"].map(onePage))) });
    editPages(outputDir, new Map(cases.map(([, edit], i) => [paths[i], edit])));
    for (const formats of BOTH_ORDERS) {
      const router = await serve(outputDir);
      for (const [i, [label, , ...rest]] of cases.entries()) await askInTurn(router, paths[i], formats, (format) => expect(paths[i], format, ...rest), label);
      await askInTurn(router, "/intact/", formats, (format) => served("/intact/", format, "br"), "the page beside them");
    }
  }

  test("without usable Markdown the compact HTML answers", async () => {
    await checkEdits([
      ["missing", "(({ markdown, ...rest }) => rest)(page)"],
      ["undefined", "({ ...page, markdown: undefined })"],
      ["empty", '({ ...page, markdown: "" })'],
      ["NUL", '({ ...page, markdown: "a\\0b", markdownBytesAfter: 3 })'],
      ["null", "({ ...page, markdown: null })"],
      ["a number", "({ ...page, markdown: 42 })"],
      ["an object", "({ ...page, markdown: { toString: () => page.markdown } })"],
      ["a throwing getter", '({ ...page, get markdown() { throw new Error("x"); } })'],
      ["one byte too many", "({ ...page, markdownBytesAfter: page.markdownBytesAfter + 1 })"],
      ["one byte too few", "({ ...page, markdownBytesAfter: page.markdownBytesAfter - 1 })"],
      ["changed text", '({ ...page, markdown: page.markdown + "\\u20ac" })'],
      ["no size", "(({ markdownBytesAfter, ...rest }) => rest)(page)"],
      ["a size of 0", "({ ...page, markdownBytesAfter: 0 })"],
      ["a size that is text", "({ ...page, markdownBytesAfter: String(page.markdownBytesAfter) })"],
      ["as large as the HTML", '({ ...page, markdown: "x".repeat(page.bytesAfter), markdownBytesAfter: page.bytesAfter })'],
      ["larger than the HTML", '({ ...page, markdown: "x".repeat(page.bytesAfter + 9), markdownBytesAfter: page.bytesAfter + 9 })'],
    ], (pathname) => served(pathname, "html", "br"));
  });

  test("without usable size estimates all three compression fields are null, and the page is served", async () => {
    const none = { html: null, markdown: null };
    const htmlOnly = { html: "br", markdown: null }; // the HTML's own estimates are sound
    await checkEdits([
      ["missing", "(({ compressed, ...rest }) => rest)(page)", none],
      ["null", "({ ...page, compressed: null })", none],
      ["an array", "({ ...page, compressed: [] })", none],
      ["text", '({ ...page, compressed: "br" })', none],
      ["empty", "({ ...page, compressed: {} })", none],
      ["negative", "({ ...page, compressed: { ...page.compressed, raw: { br: -1, gzip: 5 } } })", none],
      ["NaN", "({ ...page, compressed: { ...page.compressed, raw: { br: NaN, gzip: 5 } } })", none],
      ["a fraction", "({ ...page, compressed: { ...page.compressed, html: { br: 1.5, gzip: 5 } } })", none],
      ["infinite", "({ ...page, compressed: { ...page.compressed, html: { br: Infinity, gzip: 5 } } })", none],
      ["a string", '({ ...page, compressed: { ...page.compressed, raw: { br: "12", gzip: 5 } } })', none],
      ["only one coding", "({ ...page, compressed: { ...page.compressed, raw: { br: 12 } } })", none],
      ["a throwing getter", '({ ...page, get compressed() { throw new Error("x"); } })', none],
      ["a throwing getter inside", '({ ...page, compressed: { ...page.compressed, get raw() { throw new Error("x"); } } })', none],
      ["none for the Markdown", "({ ...page, compressed: { raw: page.compressed.raw, html: page.compressed.html } })", htmlOnly],
      ["a negative one for the Markdown", "({ ...page, compressed: { ...page.compressed, markdown: { br: -1, gzip: 5 } } })", htmlOnly],
    ], (pathname, format, codecs) => served(pathname, format, codecs[format]));
  });

  test("a page that is gone or unreadable as a whole is the site's own file", async () => {
    const original = (pathname, result, reason, metrics) => ({
      response: {
        status: 200, body: COVERAGE.raw,
        headers: {
          ...SITE_HEADERS, "content-type": HTML_TYPE, "cache-control": "public, max-age=0, must-revalidate", "accept-ranges": "bytes",
          "content-length": String(bytesOf(COVERAGE.raw)),
        },
      },
      event: eventOf({ page: pathname, result, reason, metrics }),
    });
    // The function continues to the next route in every case, so the format is unknown.
    const missing = ["original", "variant_unavailable", { format: null }];
    const invalid = ["error", "adapter_error", { format: null }];
    await checkEdits([
      ["null", "null", missing], ["undefined", "undefined", missing],
      ["not an entry", "[page]", invalid], ["no HTML", "(({ html, ...rest }) => rest)(page)", invalid], ["empty HTML", '({ ...page, html: "" })', invalid],
      ["a size that is not one", "({ ...page, bytesAfter: 0.5 })", invalid], ["a throwing getter", '({ ...page, get html() { throw new Error("x"); } })', invalid],
      // The Markdown beside this HTML is sound, but the page is not: it is not served either, even when it is asked for first.
      ["HTML one byte longer than stated", "({ ...page, bytesAfter: page.bytesAfter - 1 })", invalid],
      ["HTML one byte shorter than stated", "({ ...page, bytesAfter: page.bytesAfter + 1 })", invalid],
      ["changed HTML", '({ ...page, html: page.html + "\\u20ac" })', invalid], ["cut off HTML", "({ ...page, html: page.html.slice(0, -9) })", invalid],
      ["NUL in the HTML", '({ ...page, html: page.html.slice(0, -1) + "\\0" })', invalid],
    ], (pathname, _format, outcome) => original(pathname, ...outcome));
  });
});

describe("vercel markdown and metrics: a page that does not convert", () => {
  const RAW = SITE["/coverage/"];
  const { html: COMPACT, sizes } = EXPECTED["/coverage/"];
  const size = bytesOf(COMPACT);
  const CONVERTERS = {
    null: () => null, undefined: () => undefined, empty: () => "", blank: () => " \n\t\r ", "a number": () => 42, "an object": () => ({ markdown: "# Coverage" }),
    NUL: () => "# Coverage\0", "a lone surrogate": () => "# \ud800", "as large": () => "x".repeat(size), larger: () => "x".repeat(size + 1),
    "as large in bytes only": () => "\u20ac".repeat(Math.ceil(size / 3)), throws: () => { throw new Error("x"); }, rejects: async () => { throw new Error("x"); },
  };

  test("a build keeps its compact HTML, and the function serves that", async () => {
    const pages = {};
    for (const [label, htmlToMarkdownOfCase] of Object.entries({ ...CONVERTERS, "one byte smaller": () => "x".repeat(size - 1) })) {
      const pathname = `/${label.replaceAll(" ", "-")}/`;
      const { page, summary } = await optimizeEnrolledHtml(Buffer.from(RAW), pathname, "index.html", { markdown: true, metrics: true, htmlToMarkdown: htmlToMarkdownOfCase });
      pages[pathname] = page;
      const isConverted = label === "one byte smaller";
      assert.equal(summary.markdownBytes, isConverted ? size - 1 : null, label);
      if (!isConverted) assert.deepEqual(page, { html: COMPACT, bytesBefore: bytesOf(RAW), bytesAfter: size, compressed: { raw: sizes.raw, html: sizes.html } }, label);
    }
    const { files } = createFunctionBundle({
      pages, responseHeaders: {}, analytics: true, analyticsEnv: "test", markdown: true, metrics: true, middlewarePath: "_marque_middleware",
    });
    const dir = writeTree(freshDir("function"), Object.fromEntries(files));
    const { default: middleware } = await import(pathToFileURL(path.join(dir, "index.js")).href);
    for (const pathname of Object.keys(pages)) {
      const isConverted = pathname === "/one-byte-smaller/";
      const { result, events } = await captureEvents(async () => snapshot(await middleware(requestTo(pathname, { headers: { ...WANTS_MARKDOWN, "accept-encoding": "gzip" } }))));
      assert.deepEqual([result.status, result.headers["content-type"], result.headers.vary], [200, isConverted ? MARKDOWN_TYPE : HTML_TYPE, NEGOTIATED_VARY], pathname);
      assert.equal(result.body, isConverted ? "x".repeat(size - 1) : COMPACT, pathname);
      const [{ metrics, htmlBytesAfter }] = events.map(settle);
      assert.deepEqual([metrics.format, htmlBytesAfter, metrics.compressedBytesBefore], [isConverted ? "markdown" : "html", bytesOf(result.body), sizes.raw.gzip], pathname);
    }
  });

  test("the handler and the middleware serve compact HTML, byte for byte", async () => {
    for (const [label, htmlToMarkdownOfCase] of Object.entries(CONVERTERS)) {
      const events = [];
      const options = {
        paths: ["/coverage/"], markdown: true, metrics: true, siteOrigin: SITE_ORIGIN, htmlToMarkdown: htmlToMarkdownOfCase, analytics: eventsInto(events),
      };
      const sends = [
        createHandleRequest({ ...options, upstream: async (request) => originAnswer(request) }),
        createHandleRequest({ ...options, upstream: async (request) => originAnswer(request), cache: true }),
        createMiddleware({ ...options, loadPage: (_path, request) => originAnswer(request) }),
      ];
      for (const send of sends) {
        for (const headers of [WANTS_MARKDOWN, {}]) {
          assert.deepEqual(await snapshot(await send(requestTo("/coverage/", { headers }))), compactResponse("/coverage/", "html"), label);
        }
      }
      assert.deepEqual(events.map(settle), Array(6).fill(compactEvent("/coverage/", "html", { reason: "optimized" })), label);
    }
  });

  test("in a real build too: a short page whose own long URL makes its Markdown the larger one", async () => {
    const pathname = `/${"long-".repeat(40)}name/`;
    const html = pageOf({ title: "Short", body: "<p>One plain sentence is all there is on this page.</p>" });
    const versions = versionsOf(html, pathname);
    assert.ok(bytesOf(versions.markdown) > bytesOf(versions.html));
    for (const name of BUILDER_NAMES) {
      const { outputDir, summary } = await build(name, { ...FULL, paths: [pathname] }, { staticDir: staticSite({ [pathname]: html }) });
      assert.equal(summary.enrolledSummary[0].markdownBytes, null);
      await askInTurn(await serve(outputDir), pathname, ["markdown", "html"], () => ({
        response: compactResponse(pathname, "html", { versions }), event: compactEvent(pathname, "html", { versions, reason: "prebuilt", codec: "br" }),
      }), name);
    }
  });
});

// ---------------------------------------------------------------- Accept-Encoding

/** [Accept-Encoding, the coding it selects] */
const CODINGS = [
  ["br, gzip", "br"], ["gzip, br", "br"], ["gzip, deflate, br, zstd", "br"], ["BR", "br"], ["br;q=0.001", "br"], ["br ; q=1.000", "br"], [", br,,", "br"],
  ["gzip;q=1, br;q=0.5", "gzip"], ["br;q=0.8, gzip;q=0.9", "gzip"], ["br;q=0, gzip", "gzip"], ["x-gzip", "gzip"], ["X-GZIP;Q=0.3", "gzip"], ["gzip, x-gzip", "gzip"],
  ["gzip;q=0, br", "br"], ["br;q=0, gzip;q=0", null], ["deflate, zstd", null], ["identity", null], ["*", null], ["*;q=0", null], ["*, br;q=0", null],
  [null, null], ["", null], ["br;q=1.5", null], ["br;q=abc", null], ["br;q=", null], ["br;q=0.1234", null], ["br;level=4", null], ["br gzip", null], ["br;q=abc, gzip", null],
  ["gzip;q=1, x-gzip;q=0.5", null], ["br, br;q=0.5", null],
];

describe("vercel markdown and metrics: Accept-Encoding", () => {
  test("which coding a header selects", () => {
    for (const [value, codec] of CODINGS) assert.equal(selectCompression(value), codec, JSON.stringify(value));
    for (const value of [undefined, 1, {}, "br\n", "br\0", `br${" ".repeat(3000)}`]) assert.equal(selectCompression(value), null, JSON.stringify(value));
  });

  for (const name of ["prebuilt", "native"]) {
    test(`${name}: events state both sizes in the coding the request prefers, or none of the three`, async () => {
      const router = await serve((await build(name, FULL)).outputDir);
      for (const { raw, html, markdown } of Object.values(EXPECTED).map(({ sizes }) => sizes)) {
        assert.equal(new Set([raw.br, raw.gzip, html.br, html.gzip, markdown.br, markdown.gzip]).size, 6, "no two sizes are equal, so a mix would show");
      }
      for (const [value, codec] of CODINGS) {
        const asked = PATHS.flatMap((p) => ["html", "markdown"].map((format) => [p, format]));
        const { result, events } = await captureEvents(() => Promise.all(asked.map(async ([p, format]) => snapshot(await router(
          requestTo(p, { headers: { accept: `text/${format}`, ...(value !== null && { "accept-encoding": value }) } }))))));
        assert.deepEqual(result, asked.map(([p, format]) => compactResponse(p, format)), "the response never depends on it");
        assertSameEvents(events, asked.map(([p, format]) => compactEvent(p, format, { reason: "prebuilt", codec })), JSON.stringify(value));
      }
    });
  }

  test("a page made per request never states a compressed size", async () => {
    const events = [];
    const options = { paths: PATHS, markdown: true, metrics: true, siteOrigin: SITE_ORIGIN, analytics: eventsInto(events) };
    const sends = [
      ...[false, true].map((cache) => createHandleRequest({ ...options, cache, upstream: async (request) => originAnswer(request) })),
      createHandleRequest({ ...options, loadPage: (_path, request) => originAnswer(request), upstream: () => assert.fail("no self-fetch") }),
      createMiddleware({ ...options, loadPage: (p) => SITE[p] }),
    ];
    for (const send of sends) {
      for (const accept of ["text/markdown", "text/html", "text/html"]) {
        for (const acceptEncoding of ["br, gzip", "gzip", "br"]) await send(requestTo("/coverage/", { headers: { accept, "accept-encoding": acceptEncoding } }));
      }
    }
    assert.equal(events.length, sends.length * 9);
    for (const event of events.map(settle)) {
      const { compression, compressedBytesBefore, compressedBytesAfter } = event.metrics;
      assert.deepEqual([event.result, compression, compressedBytesBefore, compressedBytesAfter], ["compact", null, null, null]);
    }
  });
});

// ---------------------------------------------------------------- time and region

/** The three ways a page is served without a build, all with the same clock, region and sink. */
const directPaths = (options) => {
  const { html, markdown, sizes } = EXPECTED["/coverage/"];
  const page = { html, bytesBefore: bytesOf(SITE["/coverage/"]), bytesAfter: bytesOf(html), markdown, markdownBytesAfter: bytesOf(markdown), compressed: sizes };
  const shared = { paths: ["/coverage/"], markdown: true, metrics: true, ...options };
  return {
    prebuilt: createPrebuiltMiddleware({ prefersMarkdown, ...shared, pages: { "/coverage/": page }, createCollector: createAnalyticsCollector }),
    handler: createHandleRequest({ ...shared, upstream: async (request) => originAnswer(request) }),
    "handler with a cache": createHandleRequest({ ...shared, upstream: async (request) => originAnswer(request), cache: true }),
    middleware: createMiddleware({ ...shared, loadPage: () => SITE["/coverage/"] }),
  };
};

describe("vercel markdown and metrics: processing time", () => {
  test("a pair of clock readings", () => {
    for (const [started, ended, expected] of [
      [10, 11.5, 1500], [0, 0, null], [5, 5, null], [1, 1.0002, 1], [1, 1.0004, 1], [1, 1.0006, 1], [1, 1.0016, 2], [0, 1e9, 600_000_000],
      [5, 4.999, null], [NaN, 5, null], [5, NaN, null], [-Infinity, 5, null], [5, Infinity, null], [undefined, 5, null], [5, undefined, null], ["1", "2", null], [null, 5, null],
    ]) assert.equal(computeProcessingUs(started, ended), expected, `${started} to ${ended}`);
  });

  test("exactly the time that passed while Marque worked, at least 1, and null when the clock stood still or cannot be trusted", async () => {
    /** A clock that moves only while Marque works, by as much as `by` says. */
    const steppedClock = (by) => () => {
      let ms = 1000;
      return { nowMs: () => ms, work: () => { ms += by; } };
    };
    let reading = 1e6;
    const scripted = (nowMs) => () => ({ nowMs, work: () => {} });
    // [label, a new clock, the time in microseconds]
    const clocks = [
      ["2.25 ms of work", steppedClock(2.25), 2250],
      ["a tenth of a microsecond of work", steppedClock(0.0001), 1],
      ["no time at all", scripted(() => 1000), null],
      ["going backwards", scripted(() => reading--), null],
      ["NaN", scripted(() => NaN), null], ["Infinity", scripted(() => Infinity), null], ["text", scripted(() => "1000"), null],
      ["throwing", scripted(() => { throw new Error("no clock"); }), null], ["missing", scripted(() => undefined), null],
    ];
    for (const [label, createClock, processingUs] of clocks) {
      for (const name of ["prebuilt", "handler", "handler with a cache", "middleware"]) {
        const { nowMs, work } = createClock();
        const events = [];
        const send = directPaths({
          nowMs, readRegion: () => "sfo1", analytics: eventsInto(events),
          prefersMarkdown: (accept) => { work(); return prefersMarkdown(accept); },
        })[name];
        for (const format of ["html", "markdown", "html"]) {
          const response = await send(requestTo("/coverage/", { headers: { accept: `text/${format}` } }));
          assert.equal(response.headers.get("content-type"), `text/${format}; charset=utf-8`, `${name}, ${label}`);
        }
        assert.deepEqual(events.map(({ metrics }) => [metrics.format, metrics.processingUs, metrics.region]),
          ["html", "markdown", "html"].map((format) => [format, processingUs, "sfo1"]), `${name}, ${label}`);
        for (const event of events) settle(event);
      }
    }
  });

  test("a built function reads the platform's clock, and does without one", async (t) => {
    const router = await serve((await build("overlay", FULL)).outputDir);
    const processingOf = async (now) => {
      const mock = t.mock.method(performance, "now", now);
      try {
        const { result, events } = await captureEvents(async () => snapshot(await router(requestTo("/coverage/", { headers: WANTS_MARKDOWN }))));
        assert.deepEqual(result, compactResponse("/coverage/", "markdown"));
        return settle(events[0]) && events[0].metrics.processingUs;
      } finally {
        mock.mock.restore();
      }
    };
    const sequence = (...values) => () => values.shift();
    assert.equal(await processingOf(sequence(100, 101.5)), 1500);
    assert.equal(await processingOf(sequence(100, 100.0001)), 1);
    assert.equal(await processingOf(sequence(100, 100)), null);
    assert.equal(await processingOf(sequence(100, 99)), null);
    assert.equal(await processingOf(sequence(100, NaN)), null);
    assert.equal(await processingOf(() => { throw new Error("no clock"); }), null);
  });

  test("on the real clock: a slow page, a slow body and a sink that never finishes are not in it", async () => {
    const waitFor = 40;
    const LIMIT_US = 20_000;
    const sources = {
      upstream: (load) => ({ upstream: load }),
      "upstream with a cache": (load) => ({ upstream: load, cache: true }),
      loadPage: (load) => ({ loadPage: (_path, request) => load(request) }),
      middleware: (load) => ({ loadPage: (_path, request) => load(request) }),
    };
    for (const [name, source] of Object.entries(sources)) {
      for (const format of ["html", "markdown"]) {
        // A busy machine can stop this process at any point, so one quick answer out of a few is enough. The
        // bound inside the loop holds however slow it is. A wait that is counted would fail all of them.
        let best = Infinity;
        for (let attempt = 0; attempt < 8 && best >= LIMIT_US; attempt++) {
          let waitedMs = 0;
          const wait = async () => {
            const from = performance.now();
            await new Promise((resolve) => setTimeout(resolve, waitFor));
            waitedMs += performance.now() - from;
          };
          const load = async () => {
            await wait(); // the time to the first byte
            const bytes = Buffer.from(SITE["/coverage/"]);
            const chunks = [bytes.subarray(0, 100), bytes.subarray(100)].map((chunk) => new Uint8Array(chunk));
            const body = new ReadableStream({
              async pull(controller) {
                if (chunks.length === 1) await wait(); // the rest of the body, once it is being read
                controller.enqueue(chunks.shift());
                if (chunks.length === 0) controller.close();
              },
            }, { highWaterMark: 0 });
            return new Response(body, { headers: { "content-type": HTML_TYPE, "cache-control": PUBLIC, ...SITE_HEADERS } });
          };
          const events = [];
          const pending = [];
          const send = (name === "middleware" ? createMiddleware : createHandleRequest)({
            paths: ["/coverage/"], markdown: true, metrics: true, siteOrigin: SITE_ORIGIN, waitUntil: (promise) => pending.push(promise),
            analytics: { environment: "test", onEvent: (event) => { events.push(event); return new Promise(() => {}); } }, ...source(load),
          });
          const from = performance.now();
          const response = await send(requestTo("/coverage/", { headers: { accept: `text/${format}` } }));
          const elapsedMs = performance.now() - from;
          assert.deepEqual(await snapshot(response), compactResponse("/coverage/", format), name);
          assert.equal(await Promise.race([pending[0], tick().then(() => "still pending")]), "still pending", "the response did not wait for the sink");
          const { processingUs } = events[0].metrics;
          assert.ok(waitedMs >= 2 * waitFor - 5 && Number.isSafeInteger(processingUs), `${name}: ${waitedMs} ms of waiting`);
          assert.ok(processingUs <= (elapsedMs - waitedMs) * 1000 + 1, `${name}: ${processingUs} us, of ${elapsedMs} ms with ${waitedMs} ms of waiting`);
          best = Math.min(best, processingUs);
        }
        assert.ok(best < LIMIT_US, `${name}, ${format}: ${best} us`);
      }
    }
  });
});

describe("vercel markdown and metrics: region", () => {
  /** [VERCEL_REGION, the region in the event] */
  const REGIONS = [
    ["sfo1", "sfo1"], ["iad1", "iad1"], ["sin10", "sin10"], ["dev1", "dev1"],
    ["SFO1", null], ["us-east-1", null], ["iad1\n", null], [" iad1", null], ["iad1, sfo1", null], ["iad100", null], ["", null], [undefined, null],
  ];
  /** A client can send all of these. */
  const SPOOFED = { "x-vercel-id": "cdg1::iad1::123", "x-vercel-ip-country": "FR", "x-vercel-region": "cdg1", "x-marque-region": "cdg1" };

  test("only a plain region code counts", () => {
    for (const [value, region] of REGIONS) assert.equal(normalizeRegion(value), region, JSON.stringify(value));
    for (const value of [null, 1, ["iad1"], { toString: () => "iad1" }]) assert.equal(normalizeRegion(value), null);
  });

  test("it comes from the function's own environment, never from the request", async (t) => {
    setEnv(t, { VERCEL_REGION: undefined });
    const routers = [];
    for (const name of BUILDER_NAMES) routers.push([name, await serve((await build(name, FULL)).outputDir)]);
    const direct = [];
    const sends = Object.entries(directPaths({ analytics: eventsInto(direct), nowMs: () => 1, siteOrigin: SITE_ORIGIN })).filter(([name]) => name !== "prebuilt");
    for (const [value, region] of REGIONS) {
      if (value === undefined) delete process.env.VERCEL_REGION;
      else process.env.VERCEL_REGION = value;
      for (const headers of [SPOOFED, { ...SPOOFED, ...WANTS_MARKDOWN }]) {
        const request = () => requestTo("/coverage/", { headers });
        for (const [name, router] of routers) {
          const { events } = await captureEvents(() => router(request()));
          assert.equal(settle(events[0]).metrics.region, region, `${name}: ${JSON.stringify(value)}`);
        }
        for (const [name, send] of sends) {
          direct.length = 0;
          await send(request());
          assert.equal(settle(direct[0]).metrics.region, region, `${name}: ${JSON.stringify(value)}`);
        }
      }
    }
  });
});

// ---------------------------------------------------------------- what a bundle may hold

describe("vercel markdown and metrics: assertPortableBundle", () => {
  const FLAGS = ["markdown", "metrics", "profile", "analytics", "analyticsHttp"];
  const flagMixes = Array.from({ length: 2 ** FLAGS.length }, (_, bits) => Object.fromEntries(FLAGS.map((flag, i) => [flag, (bits & (1 << i)) !== 0])));
  const mixes = [...flagMixes, ...flagMixes.filter(({ analyticsHttp }) => !analyticsHttp).map((options) => ({ ...options, ...DIRECT }))];
  const pages = { "/coverage/": { html: "<p>Buffer, process.env and node:fs are page text.</p>", bytesBefore: 60, bytesAfter: 53 } };
  const bundleOf = (options) => createFunctionBundle({ pages, responseHeaders: {}, analyticsEnv: "test", middlewarePath: "_marque_middleware", ...options }).files;
  const readsRegion = ({ metrics, profile, analytics, analyticsHttp, analyticsPostHog }) => profile || (metrics && (analytics || analyticsHttp || analyticsPostHog !== undefined));

  test("for every mix of options, a bundle holds what those options need and nothing else", () => {
    for (const options of mixes) {
      const label = JSON.stringify(options);
      const files = bundleOf(options);
      const index = files.get("index.js");
      assert.equal(index.includes('"./core/negotiation.js"'), options.markdown, label);
      assert.deepEqual([files.has("analytics/posthog.js"), index.includes("createPostHogSink")], Array(2).fill(options.analyticsPostHog !== undefined), label);
      assert.deepEqual([index.includes("VERCEL_REGION"), PROFILE_TRACES.test(index)], [readsRegion(options), options.profile], label);
      for (const name of ["core/markdown.js", "core/actions.js", "core/html.js", "core/optimize.js", "core/index.js", "adapters/vercel/rewrites.js", "adapters/vercel/handler.js"]) {
        assert.equal(files.has(name), false, `${name}: ${label}`);
        assert.throws(() => assertPortableBundle(new Map([...files, [name, ""]]), options), /must not be in the function bundle/, `${name}: ${label}`);
      }
      for (const [name, source] of files) {
        if (name === "pages.js" || name.endsWith(".json")) continue;
        assert.doesNotMatch(source, /["']node:|\bBuffer\b|\brequire\(|\bimport\(/, `${name}: ${label}`);
        if (name !== "index.js") assert.doesNotMatch(source, /VERCEL_REGION/, `${name}: ${label}`);
      }
    }
  });

  test("the region may be read, and the profile's headers sent, only by the options that need them", () => {
    for (const options of mixes) {
      const label = JSON.stringify(options);
      const check = (files) => () => assertPortableBundle(new Map(Object.entries(files)), options);
      const read = "const region = process.env.VERCEL_REGION;\n";
      if (readsRegion(options)) assert.doesNotThrow(check({ "index.js": read }), label);
      else assert.throws(check({ "index.js": read }), /index\.js uses process/, label);
      assert.throws(check({ "index.js": "", "adapters/vercel/prebuilt-runtime.js": read }), /prebuilt-runtime\.js uses process/, label);
      for (const source of ['process.env.VERCEL_REGION = "iad1";', 'process.env["VERCEL_REGION"];', "process.env.VERCEL_REGIONS;", "process.env.SECRET;", "globalThis.process.env.VERCEL_REGION;"]) {
        assert.throws(check({ "index.js": source }), /index\.js uses process/, `${source} ${label}`);
      }
      for (const header of ["Server-Timing", "X-Marque-Region", "server-timing"]) {
        const files = { "index.js": `headers.set("${header}", "x");` };
        if (options.profile) assert.doesNotThrow(check(files), label);
        else assert.throws(check(files), /which only a profiled build may/, `${header} ${label}`);
      }
      if (options.markdown) assert.doesNotThrow(check({ "core/negotiation.js": "" }), label);
      else assert.throws(check({ "core/negotiation.js": "" }), /core\/negotiation\.js must not be in/, label);
    }
  });

  test("no module may use a Node API, whatever the options. Page text may name one, but not import it", () => {
    for (const [remote, module] of [[{ analyticsHttp: true }, "analytics/http.js"], [DIRECT, "analytics/posthog.js"]]) {
      const options = { markdown: true, metrics: true, profile: true, analytics: true, ...remote };
      const files = bundleOf(options);
      const withCode = (name, code) => () => assertPortableBundle(new Map([...files, [name, `${files.get(name)}\n${code}\n`]]), options);
      const modules = [...files.keys()].filter((name) => name.endsWith(".js"));
      assert.ok(modules.includes("core/negotiation.js") && modules.includes(module));
      for (const name of modules) {
        assert.throws(withCode(name, 'import "node:fs";'), /imports node:fs, which is not in the function bundle/, name);
        for (const code of ['const fs = "node:fs";', "const b = Buffer.from([]);", 'const m = require("x");', 'const m = import("x");']) {
          if (name === "pages.js") assert.doesNotThrow(withCode(name, code), code);
          else assert.throws(withCode(name, code), /which the Edge runtime does not support/, `${name}: ${code}`);
        }
      }
    }
  });
});

// ---------------------------------------------------------------- forms

describe("a form that CSS hides", () => {
  const form = (name, attrs = "") => `<form action="/${name}" ${attrs}><input name="q"><button>Go</button></form>`;
  const HTML = pageOf({
    head: `<style>.hide{display:none}</style><script>${"/* analytics */".repeat(40)}</script>`,
    body: `${LIMITS.repeat(3)}${form("shown")}${form("concealed", 'class="hide"')}${form("commented", 'style="display:/**/none"')}${"<div class='decorative-spacer-with-a-long-name'></div>".repeat(20)}`,
  });
  const assertActions = (markdown) => {
    assert.match(markdown, /## Actions[^]*\/shown/);
    assert.doesNotMatch(markdown, /concealed|commented/);
  };
  const request = () => new Request(`${BASE}/coverage/`, { headers: { "user-agent": USER_AGENTS.readers["Claude-User"], ...WANTS_MARKDOWN } });
  const respond = () => new Response(HTML, { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=60" } });

  test("is in no Markdown: built ahead of time, by the request handler or by the middleware", async () => {
    const { page } = await optimizeEnrolledHtml(Buffer.from(HTML), "/coverage/", "index.html", { markdown: true, siteOrigin: SITE_ORIGIN });
    assertActions(page.markdown);
    const options = { paths: ["/coverage/"], markdown: true, siteOrigin: SITE_ORIGIN };
    for (const serve of [createHandleRequest({ ...options, upstream: respond }), createMiddleware({ ...options, loadPage: respond }), createMiddleware({ ...options, loadPage: () => HTML })]) {
      const response = await serve(request());
      assert.equal(response.headers.get("content-type"), MARKDOWN_TYPE);
      assertActions(await response.text());
    }
  });

  /** What every path must send, whichever converter it uses. */
  const MARKDOWN = htmlToMarkdown(optimizeHtml(HTML), { url: `${SITE_ORIGIN}/coverage/`, originalHtml: HTML });
  const OPTIONS = { paths: ["/coverage/"], markdown: true, siteOrigin: SITE_ORIGIN };
  const reader = (accept = "text/markdown") => requestTo("/coverage/", { headers: { accept } });
  const curl = () => requestTo("/coverage/", { ua: "curl/8.0", headers: WANTS_MARKDOWN });
  const assertMarkdown = async (response, label) => {
    assert.deepEqual([response.status, response.headers.get("content-type")], [200, MARKDOWN_TYPE], label);
    const body = await response.text();
    assertActions(body);
    assert.equal(body, MARKDOWN, label);
  };
  /** An upstream for the page that counts what it is asked for. */
  const createCounted = (answer = respond) => {
    const upstream = async () => { upstream.calls++; return answer(); };
    return Object.assign(upstream, { calls: 0 });
  };
  /** Core's converter as it is, and as a site's own, which also keeps what it was given. */
  const converters = () => {
    const seen = [];
    return [
      ["core's converter", {}, null],
      ["the site's own converter", { htmlToMarkdown: (html, given) => { seen.push({ html, ...given }); return htmlToMarkdown(html, given); } }, seen],
    ];
  };
  /** A converter gets the compact page, and with it the whole original: only that one says what is hidden. */
  const assertSeen = (seen, count, label) => {
    if (seen === null) return;
    assert.ok(!optimizeHtml(HTML).includes("display:none") && HTML.includes("<style>.hide{display:none}</style>"));
    assert.deepEqual(seen, Array(count).fill({ html: optimizeHtml(HTML), url: `${SITE_ORIGIN}/coverage/`, originalHtml: HTML }), label);
  };

  test("the compact page alone would show it, so these tests can fail", () => {
    assert.match(htmlToMarkdown(optimizeHtml(HTML), { url: `${SITE_ORIGIN}/coverage/` }), /concealed/);
  });

  test("is in no reader's Markdown with a cache, cold or warm, and the cache still holds the compact HTML", async () => {
    for (const [label, custom, seen] of converters()) {
      const upstream = createCounted();
      const send = createHandleRequest({ ...OPTIONS, ...custom, upstream, cache: true });
      const assertHtml = async (calls) => {
        const response = await send(reader("text/html"));
        assert.deepEqual([response.headers.get("content-type"), await response.text()], [HTML_TYPE, optimizeHtml(HTML)], label);
        assert.equal(upstream.calls, calls, label);
      };
      await assertMarkdown(await send(reader()), `${label}, cold`);
      assert.equal(upstream.calls, 1, label);
      await assertHtml(2); // Markdown stored nothing
      await assertHtml(2);
      await assertMarkdown(await send(reader()), `${label}, warm`);
      assert.equal(upstream.calls, 3, "Markdown goes past the cache");
      await assertHtml(3); // and leaves it as it was
      assertSeen(seen, 2, label);
    }
  });

  test("is in no Markdown by Accept from the request handler, with a cache or without", async () => {
    for (const cache of [false, true]) {
      for (const [name, custom, seen] of converters()) {
        const label = `${name}, cache: ${cache}`;
        const upstream = createCounted();
        const send = createHandleRequest({ ...OPTIONS, ...custom, markdownByAccept: true, upstream, cache });
        await assertMarkdown(await send(curl()), label);
        assert.equal(upstream.calls, 1, label);
        const compact = await send(reader("text/html"));
        assert.equal(await compact.text(), optimizeHtml(HTML), label);
        assert.equal(upstream.calls, 2, label);
        await assertMarkdown(await send(curl()), `${label}, after a reader's HTML`);
        assert.equal(upstream.calls, 3, `${label}: this client never touches the cache`);
        assert.equal(await (await send(reader("text/html"))).text(), optimizeHtml(HTML), label);
        assert.equal(upstream.calls, cache ? 3 : 4, label);
        assertSeen(seen, 2, label);
      }
    }
  });

  test("is in no Markdown from the middleware, for a reader or by Accept", async () => {
    for (const [source, loadPage] of [["a Response", respond], ["a string", () => HTML]]) {
      for (const [name, custom, seen] of converters()) {
        const label = `${name}, ${source}`;
        const send = createMiddleware({ ...OPTIONS, ...custom, markdownByAccept: true, loadPage });
        await assertMarkdown(await send(curl()), label);
        await assertMarkdown(await send(reader()), label);
        assertSeen(seen, 2, label);
      }
    }
  });

  test("is in no Markdown from a function built ahead of time, for a reader or by Accept", async () => {
    const { outputDir } = await build("prebuilt", { ...OPTIONS, markdownByAccept: true }, { staticDir: staticSite({ "/coverage/": HTML }) });
    assert.equal(readBundle(outputDir).has("core/actions.js"), false);
    const send = await serve(outputDir);
    await assertMarkdown(await send(reader()), "reader");
    await assertMarkdown(await send(curl()), "by Accept");
    assert.equal(await (await send(requestTo("/coverage/", { ua: "curl/8.0" }))).text(), HTML);
  });

  test("actions that make the Markdown no smaller than the page leave a client that is not a reader the original", async () => {
    const page = pageOf({ body: `<p>Plain guides to business policies, limits and exclusions.</p>${Array.from({ length: 12 }, (_, i) => form(`find-${i}`)).join("")}` });
    const compact = optimizeHtml(page);
    const url = `${SITE_ORIGIN}/coverage/`;
    const markdown = htmlToMarkdown(compact, { url, originalHtml: page });
    assert.ok(bytesOf(compact) < bytesOf(page) && bytesOf(markdown) >= bytesOf(page), `${bytesOf(markdown)} of ${bytesOf(page)}`);
    assert.ok(bytesOf(markdown.slice(0, markdown.indexOf("## Actions"))) < bytesOf(compact), "only the actions make it larger");

    const answer = () => new Response(page, { headers: { "content-type": HTML_TYPE, "cache-control": PUBLIC } });
    for (const [name, custom] of converters()) {
      const options = { ...OPTIONS, ...custom, markdownByAccept: true };
      for (const cache of [false, true]) {
        const label = `${name}, cache: ${cache}`;
        const send = createHandleRequest({ ...options, upstream: createCounted(answer), cache });
        const assertOriginal = async () => {
          const { status, headers, body } = await snapshot(await send(curl()));
          assert.deepEqual([status, headers, body], [200, { "content-type": HTML_TYPE, "cache-control": PUBLIC }, page], label);
        };
        await assertOriginal();
        const { headers, body } = await snapshot(await send(reader()));
        assert.deepEqual([headers["content-type"], body], [HTML_TYPE, compact], `${label}: a reader still gets the compact page`);
        assert.equal(await (await send(reader("text/html"))).text(), compact, label);
        await assertOriginal();
      }
      for (const loadPage of [answer, () => page]) {
        const send = createMiddleware({ ...options, loadPage });
        const passed = await send(curl());
        assert.deepEqual([passed.headers.get(MIDDLEWARE_NEXT_HEADER), passed.body], ["1", null], `${name}: the static file answers`);
        assert.equal(await (await send(reader())).text(), compact, name);
      }
    }
    const { outputDir } = await build("prebuilt", { ...OPTIONS, markdownByAccept: true }, { staticDir: staticSite({ "/coverage/": page }) });
    const send = await serve(outputDir);
    assert.equal(await (await send(curl())).text(), page);
    assert.equal(await (await send(reader())).text(), compact);
  });
});

describe("markdownForReaders across Vercel handler, middleware, prebuilt, and cache", () => {
  const HTML = pageOf({ body: LIMITS.repeat(3) });
  const COMPACT = optimizeHtml(HTML);
  const MARKDOWN = htmlToMarkdown(COMPACT, { url: `${SITE_ORIGIN}/coverage/`, originalHtml: HTML });
  const respond = () => new Response(HTML, { headers: { "content-type": HTML_TYPE, "cache-control": "public, max-age=60" } });
  const OPTIONS = { paths: ["/coverage/"], markdown: true, markdownForReaders: true, siteOrigin: SITE_ORIGIN };

  test("rejects non-boolean markdownForReaders", () => {
    for (const bad of ["true", 1, null]) {
      assert.throws(() => createHandleRequest({ ...OPTIONS, upstream: respond, markdownForReaders: bad }), /markdownForReaders must be true or false/);
      assert.throws(() => createMiddleware({ ...OPTIONS, loadPage: respond, markdownForReaders: bad }), /markdownForReaders must be true or false/);
    }
  });

  test("createHandleRequest with cache: true isolates compact HTML and Markdown for named readers", async () => {
    let calls = 0;
    const upstream = async () => { calls++; return respond(); };
    const send = createHandleRequest({ ...OPTIONS, markdownByAccept: true, upstream, cache: true });

    // 1. Seed compact-HTML cache with a named reader refusing Markdown (q=0).
    const html1 = await send(requestTo("/coverage/", { ua: USER_AGENTS.readers["Claude-User"], headers: { accept: "text/markdown;q=0" } }));
    assert.equal(html1.headers.get("content-type"), HTML_TYPE);
    assert.equal(await html1.text(), COMPACT);
    assert.equal(calls, 1);

    // Second refusal hits cache (still 1 upstream call).
    const html2 = await send(requestTo("/coverage/", { ua: USER_AGENTS.readers["Claude-User"], headers: { accept: "text/markdown;q=0" } }));
    assert.equal(await html2.text(), COMPACT);
    assert.equal(calls, 1);

    // 2. Named readers with text/html, */*, or missing Accept bypass compact-HTML cache and get Markdown.
    for (const [ua, headers] of [
      [USER_AGENTS.readers["ChatGPT-User"], { accept: "text/html,application/xhtml+xml" }],
      [USER_AGENTS.readers["Claude-User"], { accept: "*/*" }],
      [USER_AGENTS.readers["Perplexity-User"], {}],
    ]) {
      const res = await send(requestTo("/coverage/", { ua, headers }));
      assert.equal(res.headers.get("content-type"), MARKDOWN_TYPE, `${ua} ${JSON.stringify(headers)}`);
      assert.equal(await res.text(), MARKDOWN);
    }
    assert.equal(calls, 4, "each Markdown request bypassed the compact-HTML cache");

    // 3. Cached compact HTML is still intact for a malformed Accept or q=0.
    const malformed = await send(requestTo("/coverage/", { ua: USER_AGENTS.readers["Claude-User"], headers: { accept: "text/markdown;;" } }));
    assert.equal(malformed.headers.get("content-type"), HTML_TYPE);
    assert.equal(await malformed.text(), COMPACT);
    assert.equal(calls, 4);

    // 4. Unnamed client with Accept: */* is still bypassed (original HTML), even with markdownByAccept: true.
    const unnamed = await send(requestTo("/coverage/", { ua: "curl/8.0", headers: { accept: "*/*" } }));
    assert.equal(await unnamed.text(), HTML);
    assert.equal(calls, 5);
  });

  test("createMiddleware and prebuilt serve Markdown to named readers without Accept: text/markdown", async () => {
    const middleware = createMiddleware({ ...OPTIONS, markdownByAccept: true, loadPage: respond });
    const { outputDir, summary } = await build("prebuilt", { ...OPTIONS, markdownByAccept: true }, { staticDir: staticSite({ "/coverage/": HTML }) });
    assert.equal(summary.markdownForReaders, true);
    const prebuilt = await serve(outputDir);

    for (const [name, send] of [["middleware", middleware], ["prebuilt", prebuilt]]) {
      for (const [ua, headers] of [
        [USER_AGENTS.readers["ChatGPT-User"], { accept: "text/html" }],
        [USER_AGENTS.readers["Claude-User"], { accept: "*/*" }],
      ]) {
        const res = await send(requestTo("/coverage/", { ua, headers }));
        assert.equal(res.headers.get("content-type"), MARKDOWN_TYPE, `${name} ${ua}`);
        assert.equal(await res.text(), MARKDOWN, `${name} ${ua}`);
      }
      const refused = await send(requestTo("/coverage/", { ua: USER_AGENTS.readers["Claude-User"], headers: { accept: "text/markdown;q=0" } }));
      assert.equal(refused.headers.get("content-type"), HTML_TYPE, name);
      assert.equal(await refused.text(), COMPACT, name);

      const unnamed = await send(requestTo("/coverage/", { ua: "curl/8.0", headers: { accept: "*/*" } }));
      if (name === "middleware") assert.equal(unnamed.headers.get(MIDDLEWARE_NEXT_HEADER), "1");
      else assert.equal(await unnamed.text(), HTML);
    }
  });
});
