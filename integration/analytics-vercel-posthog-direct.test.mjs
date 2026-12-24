// Direct PostHog delivery, end to end and offline: a Vercel build whose Edge function sends its events
// straight to a project, with no collector, database, queue or cron job in between.
//
// Every function here is a real build, copied to a folder of its own outside this repository and run
// from there. PostHog is one of two stand-ins: a fake fetch, or a server on 127.0.0.1. The function is never told about the
// server: it still sends to an https: host, and the test's fetch checks that exact URL before it passes the
// request on. What an event must look like is written out by hand, not asked of analytics/posthog.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, constants as zlib, gzipSync } from "node:zlib";

import { buildNativeStaticOutput, overlayBuildOutput } from "../adapters/vercel/overlay.mjs";
import { assertPortableBundle, createFunctionBundle, normalizePostHogOptions } from "../adapters/vercel/prebuilt-bundle.mjs";
import { EDGE_BUNDLE_LIMIT_BYTES, buildStaticOutput, createOutputRouter } from "../adapters/vercel/prebuilt.mjs";
import { parseEventLine } from "../analytics/index.mjs";
import { htmlToMarkdown, optimizeHtml } from "../core/index.mjs";
import { NON_READER_USER_AGENTS, USER_AGENTS } from "./fixtures/cases.mjs";

const REPO_ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const FUNC = "functions/_marque_middleware.func";
const NEXT = "x-middleware-next";

const SITE_ID = "site.example";
const SITE_ORIGIN = "https://site.example";
const PAGE = "/guides/limits/";
const PAGE_FILE = "guides/limits/index.html";
const US = "https://us.i.posthog.com";
const EU = "https://eu.i.posthog.com";
const CAPTURE = `${US}/i/v0/e/`;
const COLLECTOR = "https://collector.example/events";
const TOKEN = "phc_canary_project_token";
const READER_UA = USER_AGENTS.readers["Claude-User"];

/** The settings of a site that already has PostHog's own names in its Vercel project. */
const EXISTING_SITE = { siteId: SITE_ID, host: "us", tokenEnv: "POSTHOG_PROJECT_TOKEN", hostEnv: "POSTHOG_HOST" };
const PRODUCTION = { analyticsPostHog: EXISTING_SITE, analyticsEnv: "production" };
const TEST = { analyticsPostHog: EXISTING_SITE, analyticsEnv: "test" };
const LIVE = { VERCEL_ENV: "production", POSTHOG_PROJECT_TOKEN: TOKEN };
const PREVIEW = { VERCEL_ENV: "preview", POSTHOG_PROJECT_TOKEN: TOKEN };

/** Every setting a function of any kind could read. Each run starts without all of them. */
const SETTINGS = [
  "VERCEL_ENV", "VERCEL_URL", "VERCEL_REGION", "MARQUE_POSTHOG_TOKEN", "POSTHOG_PROJECT_TOKEN", "MARQUE_POSTHOG_HOST", "POSTHOG_HOST",
  "MARQUE_TEST_RUN_ID", "MARQUE_ANALYTICS_URL", "MARQUE_ANALYTICS_TOKEN",
];
for (const name of SETTINGS) delete process.env[name]; // this file has a process of its own

// ---------------------------------------------------------------- the site

const HTML = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Policy limits</title>
<link rel="canonical" href="${SITE_ORIGIN}${PAGE}">
<style>.card{display:grid;gap:1rem;padding:2rem}.hero{color:rebeccapurple}</style><!-- built by a static site generator --></head>
<body class="card"><main><h1>Policy limits</h1>
<p>The aggregate limit is $2,000,000 per policy year \u2014 see \u201climits\u201d. <a href="/glossary/">Glossary</a>.</p>
<p>Page text may say process.env.POSTHOG_PROJECT_TOKEN, Buffer or createHttpSink: it is not code.</p>
<table><tr><th>Limit</th><th>Amount</th></tr><tr><td>Each occurrence</td><td>$1,000,000</td></tr></table>
</main><script type="module" src="/_astro/hoisted.js"></script></body></html>
`;
const COMPACT = optimizeHtml(HTML);
const MARKDOWN = htmlToMarkdown(COMPACT, { url: SITE_ORIGIN + PAGE });
const BYTES = { raw: Buffer.byteLength(HTML), html: Buffer.byteLength(COMPACT), markdown: Buffer.byteLength(MARKDOWN) };
/** The build's documented estimates: Brotli 4 in text mode, and gzip 6. */
const estimate = (text) => ({
  br: brotliCompressSync(Buffer.from(text), { params: { [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT, [zlib.BROTLI_PARAM_QUALITY]: 4 } }).length,
  gzip: gzipSync(Buffer.from(text), { level: 6 }).length,
});
const ESTIMATES = { raw: estimate(HTML), html: estimate(COMPACT), markdown: estimate(MARKDOWN) };

const work = realpathSync(mkdtempSync(path.join(tmpdir(), "marque-posthog-direct-")));
after(() => rmSync(work, { recursive: true, force: true }));
let counter = 0;
const freshDir = (label) => path.join(work, `${label}-${++counter}`);

function writeTree(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), data);
  }
  return root;
}
const filesUnder = (root) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/")).sort();
const STATIC_DIR = writeTree(freshDir("dist"), { [PAGE_FILE]: HTML, "index.html": HTML, "_astro/hoisted.js": "console.info('hydrated');\n" });

// ---------------------------------------------------------------- the ways to build it

function outputToOverlay() {
  const outputDir = path.join(freshDir("overlay"), ".vercel", "output");
  cpSync(STATIC_DIR, path.join(outputDir, "static"), { recursive: true });
  writeFileSync(path.join(outputDir, "config.json"), JSON.stringify({ version: 3, routes: [{ handle: "filesystem" }], crons: [] }));
  return outputDir;
}

/** The same options as command-line flags. */
function flagsOf({ analytics, analyticsHttp, analyticsPostHog, analyticsEnv, markdown, metrics, siteOrigin }) {
  const { siteId, host, tokenEnv, hostEnv } = analyticsPostHog || {};
  const values = {
    "posthog-site-id": siteId, "posthog-host": host, "posthog-token-env": tokenEnv, "posthog-host-env": hostEnv,
    "analytics-env": analyticsEnv, "site-origin": siteOrigin,
  };
  const switches = { "analytics-json": analytics, "analytics-http": analyticsHttp, "analytics-posthog": analyticsPostHog, markdown, metrics };
  return [
    "--paths", PAGE,
    ...Object.entries(switches).filter(([, on]) => on).map(([name]) => `--${name}`),
    ...Object.entries(values).filter(([, value]) => value !== undefined).flatMap(([name, value]) => [`--${name}`, value]),
  ];
}

function runCli(script, args) {
  const child = spawnSync(process.execPath, [path.join(REPO_ROOT, "adapters/vercel", script), ...args], { cwd: work, encoding: "utf8" });
  assert.deepEqual([child.status, child.stderr], [0, ""], args.join(" "));
  return child.stdout;
}

/** Each takes Marque's options, and returns the folder all it wrote is in, the output folder, and what it reported. */
const BUILDERS = {
  async overlayBuildOutput(options) {
    const outputDir = outputToOverlay();
    return { root: path.dirname(outputDir), outputDir, report: await overlayBuildOutput({ outputDir, paths: [PAGE], quiet: true, ...options }) };
  },
  async buildNativeStaticOutput(options) {
    const siteDir = freshDir("native");
    mkdirSync(siteDir);
    const report = await buildNativeStaticOutput({ siteDir, staticDir: STATIC_DIR, paths: [PAGE], quiet: true, ...options });
    return { root: siteDir, outputDir: report.outputDir, report };
  },
  async buildStaticOutput(options) {
    const outDir = freshDir("prebuilt");
    const report = await buildStaticOutput({ staticDir: STATIC_DIR, outDir, paths: [PAGE], quiet: true, ...options });
    return { root: outDir, outputDir: report.outputDir, report };
  },
  async "overlay.mjs"(options) {
    const outputDir = outputToOverlay();
    return { root: path.dirname(outputDir), outputDir, report: runCli("overlay.mjs", ["--output-dir", outputDir, ...flagsOf(options)]) };
  },
  async "prebuilt.mjs"(options) {
    const outDir = freshDir("prebuilt-cli");
    const report = runCli("prebuilt.mjs", ["--static-dir", STATIC_DIR, "--out-dir", outDir, ...flagsOf(options)]);
    return { root: outDir, outputDir: path.join(outDir, ".vercel", "output"), report };
  },
};
const API_BUILDERS = ["overlayBuildOutput", "buildNativeStaticOutput", "buildStaticOutput"];

/** Run `fn` with exactly these settings in the environment. */
async function withSettings(settings, fn) {
  const apply = (values) => {
    for (const name of SETTINGS) {
      if (values[name] === undefined) delete process.env[name];
      else process.env[name] = values[name];
    }
  };
  assert.ok(Object.keys(settings).every((name) => SETTINGS.includes(name)));
  const saved = Object.fromEntries(SETTINGS.map((name) => [name, process.env[name]]));
  apply(settings);
  try {
    return await fn();
  } finally {
    apply(saved);
  }
}

/** Import a built function from a copy that has nothing around it: no repository, no package and no node_modules. */
async function importIsolated(outputDir) {
  const home = realpathSync(mkdtempSync(path.join(work, "edge-")));
  const copy = path.join(home, "function");
  cpSync(path.join(outputDir, FUNC), copy, { recursive: true });
  const outside = path.relative(REPO_ROOT, copy);
  assert.ok(outside.startsWith("..") || path.isAbsolute(outside), "the copy is outside the repository");
  for (let dir = copy; ; dir = path.dirname(dir)) {
    assert.equal(existsSync(path.join(dir, "node_modules")), false, dir);
    if (dir !== copy) assert.equal(existsSync(path.join(dir, "package.json")), false, dir);
    if (dir === path.dirname(dir)) break;
  }
  const { runtime, entrypoint } = JSON.parse(readFileSync(path.join(copy, ".vc-config.json"), "utf8"));
  assert.equal(runtime, "edge");
  return (await import(pathToFileURL(path.join(copy, entrypoint)).href)).default;
}

/** Build the site one way, and load its function. */
async function deploy(options, builder = "overlayBuildOutput") {
  const built = await BUILDERS[builder](options);
  const func = path.join(built.outputDir, FUNC);
  const files = new Map(filesUnder(func).map((rel) => [rel, readFileSync(path.join(func, rel), "utf8")]));
  return { ...built, files, config: JSON.parse(readFileSync(path.join(built.outputDir, "config.json"), "utf8")), handle: await importIsolated(built.outputDir) };
}

// ---------------------------------------------------------------- PostHog's two stand-ins

const OK = { status: 200, headers: { "content-type": "application/json" }, body: '{"status":"Ok"}' };
const json = (status, body, headers = {}) => ({ status, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
/** The connection breaks before any answer. */
const DROP = { drop: true };
const nativeFetch = globalThis.fetch;

/** Each answers the nth request with the nth reply, and every later one with the last. `received` is what arrived, where that is something else. */
const TRANSPORTS = {
  "a fake fetch": async (_t, replies) => ({
    received: null,
    respond(_request, n) {
      const { drop, body = null, ...init } = replies[Math.min(n, replies.length) - 1];
      if (drop) throw new TypeError(`fetch failed: ${CAPTURE} canary-error-text`);
      return new Response(body, init);
    },
  }),
  "a server on 127.0.0.1": async (t, replies, expectedUrl = CAPTURE) => {
    const received = [];
    const refused = [];
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      received.push({ method: request.method, path: request.url, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") });
      const { drop, status, headers, body = "" } = replies[Math.min(received.length, replies.length) - 1];
      if (drop) request.socket.destroy();
      else response.writeHead(status, headers).end(body);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      assert.deepEqual(refused, [], "every request was for the capture URL");
    });
    const { port } = server.address();
    return {
      received,
      respond({ url }, _n, init) {
        if (url !== expectedUrl) {
          refused.push(url);
          throw new Error("not the capture URL");
        }
        return nativeFetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init);
      },
    };
  },
};
const acknowledge = () => new Response(OK.body, OK);

const tick = () => new Promise((resolve) => setImmediate(resolve));

const requestFor = (pathname = PAGE, { ua = READER_UA, method = "GET", headers = {} } = {}) =>
  new Request(`https://deployment.example${pathname}`, { method, headers: { "user-agent": ua, ...headers }, ...(method === "POST" && { body: "x=1" }) });

/** All of a response that a reader could tell apart. */
const snapshot = async (response) => ({
  status: response.status, statusText: response.statusText, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()),
});

/**
 * Run `fn` as on a deployment that has only these settings. Everything the function does besides answering is
 * recorded: requests, console lines and promises given to waitUntil, which are awaited at the end.
 */
async function onVercel(settings, respond, fn) {
  const seen = { requests: [], lines: [], errors: [], waits: [], unhandled: [] };
  const context = { waitUntil: (promise) => { seen.waits.push(promise); } };
  const { fetch } = globalThis;
  const { log, error } = console;
  const onUnhandled = (reason) => seen.unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  globalThis.fetch = async (url, init) => {
    const request = { url: String(url), method: init.method, redirect: init.redirect, headers: Object.fromEntries(new Headers(init.headers)), body: init.body };
    seen.requests.push(request);
    return respond(request, seen.requests.length, init);
  };
  console.log = (...args) => seen.lines.push(args.join(" "));
  console.error = (...args) => seen.errors.push(args.join(" "));
  try {
    await withSettings(settings, async () => {
      seen.result = await fn((site, ...args) => site.handle(requestFor(...args), context).then(snapshot), seen);
      for (let done = 0; done < seen.waits.length;) {
        const pending = seen.waits.slice(done);
        done = seen.waits.length;
        await Promise.all(pending);
      }
      for (let i = 0; i < 5; i++) await tick(); // for anything not given to waitUntil, and unhandled rejections
    });
  } finally {
    globalThis.fetch = fetch;
    Object.assign(console, { log, error });
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(seen.unhandled, []);
  return seen;
}

const failure = (reason, status = null) => ({ marque: "analytics_posthog_error", reason, status });

/** The function reported exactly this one failure, in exactly these three fields. */
function assertOnlyFailure({ errors }, reason, status, label) {
  assert.deepEqual(errors, [JSON.stringify(failure(reason, status))], label);
}

// ---------------------------------------------------------------- what must be served and sent

const compactResponse = (format = "html", { negotiated = false } = {}) => ({
  status: 200, statusText: "", body: Buffer.from(format === "markdown" ? MARKDOWN : COMPACT),
  headers: {
    "cache-control": "private, no-store", "content-type": `text/${format}; charset=utf-8`, vary: negotiated ? "User-Agent, Accept" : "User-Agent",
    ...(format === "markdown" && { link: `<${SITE_ORIGIN}${PAGE}>; rel="canonical"`, "x-content-type-options": "nosniff" }),
  },
});
/** The function stands aside, and the site's own static file answers. */
const CONTINUES = { status: 200, statusText: "", headers: { [NEXT]: "1" }, body: Buffer.alloc(0) };

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** One request's body without the two values that differ each time, after checking them. */
function readCapture(request, { url = CAPTURE, token = TOKEN } = {}) {
  assert.deepEqual([request.url, request.method, request.redirect], [url, "POST", "manual"]);
  assert.deepEqual(request.headers, { accept: "application/json", "content-type": "application/json; charset=utf-8" });
  const { api_key: apiKey, uuid, timestamp, ...capture } = JSON.parse(request.body);
  assert.equal(apiKey, token);
  assert.equal(request.body.split(token).length, 2, "the token is there once, as api_key");
  assert.match(uuid, UUID_V4);
  assert.match(timestamp, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.ok(Math.abs(Date.now() - Date.parse(timestamp)) < 60_000);
  return capture;
}

/** The whole PostHog event for one visit, written out by hand. */
const captureOf = ({
  siteId = SITE_ID, environment = "production", page = PAGE, reader = "Claude-User", result = "compact", reason = "prebuilt",
  before = BYTES.raw, after: bytesAfter = BYTES.html, runId, ...more
} = {}) => ({
  event: "marque_reader_response",
  distinct_id: `marque:v1:${siteId}:${environment}:${reader}`,
  properties: {
    $process_person_profile: false, $geoip_disable: true, $lib: "marque",
    marque_schema: "marque.response.v1", marque_site: siteId, marque_environment: environment, marque_is_test: environment === "test",
    marque_adapter: "vercel", marque_page: page, marque_reader: reader, marque_result: result, marque_reason: reason,
    marque_is_compact: result === "compact", marque_is_original: result === "original", marque_is_error: result === "error",
    ...(result === "compact"
      ? { marque_bytes_measured: true, marque_html_bytes_before: before, marque_html_bytes_after: bytesAfter, marque_html_bytes_saved: before - bytesAfter }
      : { marque_bytes_measured: false }),
    ...(runId !== undefined && { marque_test_run_id: runId }),
    ...more,
  },
});

/** One compact page, and exactly this one event. */
async function assertDelivers(site, settings, { url, token, ...event } = {}, label = JSON.stringify(settings)) {
  const seen = await onVercel(settings, acknowledge, async (visit) => assert.deepEqual(await visit(site), compactResponse(), label));
  assert.deepEqual([seen.errors, seen.lines, seen.requests.length, seen.waits.length], [[], [], 1, 1], label);
  assert.deepEqual(readCapture(seen.requests[0], { url, token }), captureOf(event), label);
}

/** The same compact page, no request at all, and one fixed line that says why. */
async function assertSendsNothing(site, settings, reason, label = JSON.stringify(settings)) {
  const seen = await onVercel(settings, acknowledge, async (visit) => assert.deepEqual(await visit(site), compactResponse(), label));
  assert.deepEqual([seen.requests, seen.lines], [[], []], label);
  assertOnlyFailure(seen, reason, null, label);
}

// ---------------------------------------------------------------- tests

describe("direct PostHog: nothing to run but the site itself", () => {
  for (const builder of Object.keys(BUILDERS)) {
    test(`${builder}: one function, no other route, and its events reach PostHog`, async (t) => {
      const site = await deploy(PRODUCTION, builder);
      assert.deepEqual(site.config.crons ?? [], []);
      assert.deepEqual(site.config.routes.map((route) => route.src ?? route.handle), ["^/_marque_middleware(?:/.*)?$", `^${PAGE}$`, "filesystem"]);
      assert.deepEqual(readdirSync(path.join(site.outputDir, "functions")), ["_marque_middleware.func"]);
      assert.deepEqual([...site.files.keys()].filter((name) => name.startsWith("analytics/")),
        ["analytics/http.js", "analytics/index.js", "analytics/posthog.js", "analytics/schema.js", "analytics/sinks.js"]);
      for (const text of [JSON.stringify(site.config), site.files.get("index.js")]) {
        assert.doesNotMatch(text, /marque-events|marque-forward|\/api\/|postgres|queue|cron_secret|MARQUE_ANALYTICS|createHttpSink/i);
      }
      assert.ok(filesUnder(site.outputDir).every((rel) => !/api\/|postgres|queue|ingress/.test(rel)));

      const { respond, received } = await TRANSPORTS["a server on 127.0.0.1"](t, [OK]);
      const seen = await onVercel(LIVE, respond, async (visit) => assert.deepEqual(await visit(site), compactResponse()));
      assert.deepEqual([seen.errors, seen.lines, seen.requests.length], [[], [], 1]);
      assert.deepEqual(readCapture(seen.requests[0]), captureOf());
      const [{ method, path: receivedPath, headers, body }] = received;
      assert.deepEqual([received.length, method, receivedPath, headers["content-type"], body],
        [1, "POST", "/i/v0/e/", "application/json; charset=utf-8", seen.requests[0].body]);
    });
  }

  test("every builder writes the same function, and says where the events go by the names of the settings", async () => {
    const withoutGenerator = ({ files }) => [...files].map(([name, text]) => [name, text.replace(/^(\/\/ Generated by )adapters\/vercel\/(?:prebuilt|overlay)\.mjs/, "$1*")]);
    const sites = Object.fromEntries(await Promise.all(Object.keys(BUILDERS).map(async (name) => [name, await deploy(PRODUCTION, name)])));
    for (const [name, site] of Object.entries(sites)) assert.deepEqual(withoutGenerator(site), withoutGenerator(sites.overlayBuildOutput), name);
    for (const name of API_BUILDERS) {
      const { analytics, analyticsHttp, analyticsPostHog, analyticsEnv } = sites[name].report;
      assert.deepEqual({ analytics, analyticsHttp, analyticsPostHog, analyticsEnv },
        { analytics: false, analyticsHttp: false, analyticsPostHog: { ...EXISTING_SITE, host: US }, analyticsEnv: "production" }, name);
    }
    for (const name of ["overlay.mjs", "prebuilt.mjs"]) {
      assert.ok(sites[name].report.split("\n").includes(
        `  analytics     PostHog direct (${SITE_ID}, token POSTHOG_PROJECT_TOKEN, host from POSTHOG_HOST or else ${US}), environment production`), sites[name].report);
    }
  });
});

describe("direct PostHog: a site that already has POSTHOG_PROJECT_TOKEN and POSTHOG_HOST", () => {
  test("without a host setting events go to the build's host", async () => {
    const site = await deploy(PRODUCTION);
    for (const POSTHOG_HOST of [undefined, ""]) await assertDelivers(site, { ...LIVE, POSTHOG_HOST });
  });

  test("a host setting is used instead, read again for each event", async () => {
    const site = await deploy(PRODUCTION);
    for (const [POSTHOG_HOST, url] of [
      [EU, `${EU}/i/v0/e/`], [`${EU}/`, `${EU}/i/v0/e/`], ["https://ph.site.example", "https://ph.site.example/i/v0/e/"],
      ["https://ph.site.example:8443/ingest/", "https://ph.site.example:8443/ingest/i/v0/e/"], [undefined, CAPTURE],
    ]) await assertDelivers(site, { ...LIVE, POSTHOG_HOST }, { url });
  });

  test("an unusable host setting fails closed, and never falls back to the build's host", async () => {
    for (const host of ["us", undefined]) {
      const site = await deploy({ ...PRODUCTION, analyticsPostHog: { ...EXISTING_SITE, host } });
      for (const POSTHOG_HOST of [
        "http://insecure.example", "http://127.0.0.1:8000", "http://localhost", "not-a-url", "us", "https://u:p@host", "https://host.example?key=1",
        "https://host.example/#a", " https://host.example", "https://host.example\n", "ftp://host.example", "//host.example", "https://",
      ]) await assertSendsNothing(site, { ...LIVE, POSTHOG_HOST }, "invalid_host");
    }
  });

  test("a build without a host of its own needs the setting", async () => {
    const site = await deploy({ ...PRODUCTION, analyticsPostHog: { ...EXISTING_SITE, host: undefined } });
    for (const POSTHOG_HOST of [undefined, ""]) await assertSendsNothing(site, { ...LIVE, POSTHOG_HOST }, "missing_host");
    await assertDelivers(site, { ...LIVE, POSTHOG_HOST: EU }, { url: `${EU}/i/v0/e/` });
  });

  test("without hostEnv a host setting is ignored", async () => {
    const site = await deploy({ ...PRODUCTION, analyticsPostHog: { ...EXISTING_SITE, host: "eu", hostEnv: undefined } });
    await assertDelivers(site, { ...LIVE, POSTHOG_HOST: "http://insecure.example", MARQUE_POSTHOG_HOST: "not-a-url" }, { url: `${EU}/i/v0/e/` });
  });

  test("only the token setting the build names is read", async () => {
    const cases = [["POSTHOG_PROJECT_TOKEN", "MARQUE_POSTHOG_TOKEN"], ["MARQUE_POSTHOG_TOKEN", "POSTHOG_PROJECT_TOKEN"], [undefined, "POSTHOG_PROJECT_TOKEN"]];
    for (const [tokenEnv, other] of cases) {
      const site = await deploy({ ...PRODUCTION, analyticsPostHog: { ...EXISTING_SITE, tokenEnv } });
      const own = tokenEnv ?? "MARQUE_POSTHOG_TOKEN";
      await assertSendsNothing(site, { VERCEL_ENV: "production", [other]: TOKEN }, "missing_token");
      await assertDelivers(site, { VERCEL_ENV: "production", [own]: "phc_canary_own", [other]: TOKEN }, { token: "phc_canary_own" });
      assert.equal(site.files.get("index.js").includes(other), false);
    }
  });

  test("the same holds for the host setting", async () => {
    for (const [hostEnv, other] of [["POSTHOG_HOST", "MARQUE_POSTHOG_HOST"], ["MARQUE_POSTHOG_HOST", "POSTHOG_HOST"]]) {
      const site = await deploy({ ...PRODUCTION, analyticsPostHog: { ...EXISTING_SITE, host: undefined, hostEnv } });
      await assertSendsNothing(site, { ...LIVE, [other]: EU }, "missing_host");
      await assertDelivers(site, { ...LIVE, [hostEnv]: EU, [other]: "http://insecure.example" }, { url: `${EU}/i/v0/e/` });
      assert.doesNotMatch(site.files.get("index.js"), new RegExp(`\\b${other}\\b`));
    }
  });
});

describe("direct PostHog: credentials that are missing or wrong", () => {
  for (const builder of API_BUILDERS) {
    test(`${builder}: the exact page is served, nothing is sent, and one fixed line says why`, async () => {
      const site = await deploy(PRODUCTION, builder);
      for (const token of [undefined, ""]) await assertSendsNothing(site, { ...LIVE, POSTHOG_PROJECT_TOKEN: token }, "missing_token");
      for (const token of ["phx_canary_personal_key", "phc_canary token", " phc_canary", "phc_canary\n", "phc_\u00e9"]) {
        await assertSendsNothing(site, { ...LIVE, POSTHOG_PROJECT_TOKEN: token }, "invalid_token", JSON.stringify(token));
      }
    });
  }
});

describe("direct PostHog: production and test events stay apart", () => {
  const RUN = "run-2026.12_1";

  test("a production build sends only from Vercel's production, and never a test run ID", async () => {
    const site = await deploy(PRODUCTION);
    await assertDelivers(site, { ...LIVE, MARQUE_TEST_RUN_ID: RUN });
    for (const VERCEL_ENV of ["preview", "development", "", undefined, "Production", "production "]) {
      await assertSendsNothing(site, { ...LIVE, VERCEL_ENV, MARQUE_TEST_RUN_ID: RUN }, "vercel_env_mismatch", String(VERCEL_ENV));
    }
    assert.equal(site.files.get("index.js").includes("MARQUE_TEST_RUN_ID"), false);
  });

  test("a test build sends from anywhere but Vercel's production, tagged with the run when there is one", async () => {
    const site = await deploy(TEST);
    await assertSendsNothing(site, { ...LIVE, MARQUE_TEST_RUN_ID: RUN }, "vercel_env_mismatch");
    for (const VERCEL_ENV of ["preview", "development", undefined]) {
      await assertDelivers(site, { ...PREVIEW, VERCEL_ENV, MARQUE_TEST_RUN_ID: RUN }, { environment: "test", runId: RUN });
      for (const MARQUE_TEST_RUN_ID of [undefined, ""]) await assertDelivers(site, { ...PREVIEW, VERCEL_ENV, MARQUE_TEST_RUN_ID }, { environment: "test" });
    }
    for (const MARQUE_TEST_RUN_ID of ["canary run", "a".repeat(65), "https://canary.example"]) {
      await assertSendsNothing(site, { ...PREVIEW, MARQUE_TEST_RUN_ID }, "invalid_test_run_id");
    }
  });

  test("the wrong environment is the only thing reported, whatever else is missing too", async () => {
    await assertSendsNothing(await deploy(PRODUCTION), { VERCEL_ENV: "preview", POSTHOG_HOST: "not-a-url" }, "vercel_env_mismatch");
    await assertSendsNothing(await deploy(TEST), { VERCEL_ENV: "production" }, "vercel_env_mismatch");
  });
});

describe("direct PostHog: retries", () => {
  for (const [name, start] of Object.entries(TRANSPORTS)) {
    test(`${name}: 429, then 503, then 200 is one event, sent three times with one UUID, after the reader has the page`, async (t) => {
      const site = await deploy(PRODUCTION);
      const { respond, received } = await start(t, [json(429, {}, { "retry-after": "0" }), json(503, {}, { "retry-after": "0" }), OK]);
      const seen = await onVercel(LIVE, respond, async (visit, { waits, requests }) => {
        assert.deepEqual(await visit(site), compactResponse());
        assert.equal(waits.length, 1);
        assert.ok(requests.length < 3, "the reader has the whole page before the last attempt");
      });
      assert.deepEqual([seen.requests.length, seen.errors, seen.waits.length], [3, [], 1]);
      assert.deepEqual(readCapture(seen.requests[0]), captureOf());
      for (const request of seen.requests) assert.deepEqual(request, seen.requests[0], "the same UUID and body each time");
      if (received) assert.deepEqual(received.map(({ body }) => body), seen.requests.map(({ body }) => body));
    });

    // [replies, reason, status, requests]
    const BUSY = json(503, { detail: "canary-reply" }, { "retry-after": "0" });
    const FAILURES = {
      "503 every time": [[BUSY], "server_error", 503, 3],
      "429 every time": [[json(429, {}, { "retry-after": "0" })], "rate_limited", 429, 3],
      "429 with a long Retry-After": [[json(429, {}, { "retry-after": "3600" })], "retry_after_exceeds_budget", 429, 1],
      401: [[json(401, { detail: "canary-reply" })], "auth_failed", 401, 1],
      403: [[json(403, {})], "auth_failed", 403, 1],
      "400 for the event": [[json(400, { type: "validation_error", detail: "canary-reply" })], "client_error", 400, 1],
      "400 for the token": [[json(400, { type: "authentication_error", detail: "canary-reply" })], "auth_failed", 400, 1],
      "a used-up quota": [[json(200, { quota_limited: ["events"] })], "quota_limited", 200, 1],
      "a 200 that confirms nothing": [[json(200, { status: "nope" })], "unconfirmed_ack", 200, 1],
      "a login page": [[{ status: 200, headers: { "content-type": "text/html" }, body: "<html>canary-reply</html>" }], "unconfirmed_ack", 200, 1],
      "a redirect": [[{ status: 302, headers: { location: "https://canary.example/i/v0/e/" } }], "redirect_not_allowed", 302, 1],
      "a broken connection": [[DROP], "network_error", null, 3],
    };
    for (const [label, [replies, reason, status, count]] of Object.entries(FAILURES)) {
      test(`${name}: ${label} costs the reader nothing, and leaves one line with a fixed reason`, async (t) => {
        const site = await deploy(PRODUCTION);
        const { respond, received } = await start(t, replies);
        const seen = await onVercel(LIVE, respond, async (visit) => assert.deepEqual(await visit(site), compactResponse()));
        assertOnlyFailure(seen, reason, status);
        assert.deepEqual([seen.requests.length, seen.lines, seen.waits.length], [count, [], 1]);
        for (const request of seen.requests) assert.deepEqual(request, seen.requests[0]);
        if (received) assert.equal(received.length, count);
        assert.doesNotMatch(seen.errors[0], /canary|https?:|phc_/);
      });
    }
  }

  test("two visits are two events, with a UUID each", async () => {
    const site = await deploy(PRODUCTION);
    const { requests } = await onVercel(LIVE, acknowledge, async (visit) => {
      for (let i = 0; i < 2; i++) await visit(site);
    });
    assert.equal(new Set(requests.map(({ body }) => JSON.parse(body).uuid)).size, 2);
  });

  test("a console that throws, or a platform without waitUntil, changes nothing", async () => {
    const site = await deploy(PRODUCTION);
    await onVercel({}, acknowledge, async (visit) => {
      console.error = () => { throw new Error("console"); };
      assert.deepEqual(await visit(site), compactResponse());
    });
    for (const context of [undefined, {}, { waitUntil() { throw new Error("waitUntil"); } }]) {
      const seen = await onVercel(LIVE, acknowledge, async () => assert.deepEqual(await snapshot(await site.handle(requestFor(), context)), compactResponse()));
      assert.deepEqual([seen.requests.length, seen.errors], [1, []]);
    }
  });
});

describe("direct PostHog: who is counted", () => {
  const isRouted = ({ config }, request) => {
    const { src, methods, has, missing } = config.routes.find((route) => route.middlewarePath);
    return new RegExp(src).test(new URL(request.url).pathname) && methods.includes(request.method) &&
      has.every(({ key, value }) => new RegExp(`^${value}$`).test(request.headers.get(key) ?? "")) && !missing.some(({ key }) => request.headers.has(key));
  };

  test("browsers, crawlers and other methods continue to the static file, and nothing is sent", async () => {
    const site = await deploy({ ...PRODUCTION, analytics: true });
    const agents = { ...NON_READER_USER_AGENTS, "Claude-Agent": "Mozilla/5.0 (compatible; Claude-Agent/1.0)" };
    for (const name of ["Chrome", "GPTBot", "OAI-SearchBot", "Claude-Agent"]) assert.ok(agents[name], name);
    const others = [
      ...Object.values(agents).map((ua) => ({ ua })), ...["HEAD", "POST"].map((method) => ({ method })),
      { headers: { "x-marque-bypass": "1" } }, { headers: { "x-middleware-subrequest": "1" } },
    ];
    const seen = await onVercel(LIVE, acknowledge, async (visit) => {
      for (const options of others) {
        assert.deepEqual(await visit(site, PAGE, options), CONTINUES, JSON.stringify(options));
        // Only the last one is routed to the function at all. It has to know by itself that this is no visit.
        assert.equal(isRouted(site, requestFor(PAGE, options)), options === others.at(-1), JSON.stringify(options));
      }
      assert.deepEqual(await visit(site, "/"), CONTINUES, "a page that is not enrolled");
    });
    assert.deepEqual([seen.requests, seen.lines, seen.errors, seen.waits], [[], [], [], []]);
  });

  test("a reader's request that Marque leaves alone is counted as original, with core's reason and nothing it said", async () => {
    const site = await deploy(PRODUCTION);
    const cases = [
      [`${PAGE}?canary=query`, {}, "query_string"],
      [PAGE, { cookie: "session=canary" }, "unsafe_request_header"], [PAGE, { authorization: "Bearer canary" }, "unsafe_request_header"],
      ...["if-none-match", "if-match"].map((name) => [PAGE, { [name]: '"canary"' }, "request_bypass"]),
      [PAGE, { "if-modified-since": "Tue, 01 Dec 2026 09:00:00 GMT" }, "request_bypass"], [PAGE, { "cache-control": "no-transform" }, "request_no_transform"],
    ];
    for (const [target, headers, reason] of cases) {
      const seen = await onVercel(LIVE, acknowledge, async (visit) => assert.deepEqual(await visit(site, target, { headers }), CONTINUES, reason));
      assert.deepEqual([seen.requests.length, seen.errors], [1, []]);
      assert.deepEqual(readCapture(seen.requests[0]), captureOf({ result: "original", reason }));
      assert.equal(seen.requests[0].body.replace(TOKEN, "").includes("canary"), false, reason);
    }
    for (const headers of [{ cookie: "a=1" }, { authorization: "Bearer a" }]) assert.equal(isRouted(site, requestFor(PAGE, { headers })), false, "these never even reach the function");
  });

  test("served whole, everyone but a reader gets the original bytes", async () => {
    for (const builder of ["overlayBuildOutput", "buildStaticOutput"]) {
      const { outputDir } = await deploy(PRODUCTION, builder);
      const seen = await onVercel(LIVE, acknowledge, async () => {
        const router = await createOutputRouter(outputDir);
        const ask = async (...args) => snapshot(await router(requestFor(...args)));
        assert.deepEqual(await ask(), compactResponse());
        for (const args of [
          [PAGE, { ua: USER_AGENTS.browsers.Chrome }], [PAGE, { ua: USER_AGENTS.trainingBots.GPTBot }], [`${PAGE}?a=1`], [PAGE, { headers: { cookie: "a=1" } }],
          [PAGE, { headers: { "if-none-match": "*" } }],
        ]) {
          const { status, headers, body } = await ask(...args);
          assert.deepEqual([status, headers["cache-control"], headers.vary, body.equals(Buffer.from(HTML))], [200, "public, max-age=0, must-revalidate", undefined, true]);
        }
        assert.equal(router.middlewareCalls, 3);
      });
      assert.deepEqual(seen.requests.map((request) => readCapture(request).properties.marque_reason), ["prebuilt", "query_string", "request_bypass"]);
    }
  });

  test("each reader is named by its product, never by its User-Agent", async () => {
    const site = await deploy(PRODUCTION);
    for (const [reader, ua] of Object.entries(USER_AGENTS.readers)) {
      const seen = await onVercel(LIVE, acknowledge, (visit) => visit(site, PAGE, { ua: `${ua} canary` }));
      assert.deepEqual(readCapture(seen.requests[0]), captureOf({ reader }));
    }
  });
});

describe("direct PostHog: privacy", () => {
  /** Headers a client or a proxy may send that do not stop the rewrite. None may leave a trace. */
  const SPOOFED = {
    "x-vercel-id": "sfo1::canary", "x-vercel-region": "sfo1", "x-vercel-ip-city": "canary", "x-forwarded-for": "203.0.113.77", "x-real-ip": "203.0.113.77",
    "cf-ray": "canary-SFO", "cf-connecting-ip": "203.0.113.77", referer: "https://canary.example/", "x-vercel-oidc-token": "canary.canary.canary",
  };
  const TRACES = /canary|203\.0\.113|sfo1|deployment\.example|Mozilla|\+https/i;

  test("an event holds the documented fields only, spelled out here in full", async () => {
    const site = await deploy({ ...PRODUCTION, analytics: true });
    const seen = await onVercel({ ...LIVE, POSTHOG_HOST: "https://canary-host.example", MARQUE_TEST_RUN_ID: "canary-run", VERCEL_REGION: "iad1" }, acknowledge,
      (visit) => visit(site, PAGE, { ua: `${READER_UA} canary`, headers: SPOOFED }));
    const { url, headers, body } = seen.requests[0];
    assert.equal(url, "https://canary-host.example/i/v0/e/");
    const { api_key: apiKey, uuid, timestamp, ...rest } = JSON.parse(body);
    assert.equal(apiKey, TOKEN);
    assert.deepEqual(rest, {
      event: "marque_reader_response",
      distinct_id: "marque:v1:site.example:production:Claude-User",
      properties: {
        $process_person_profile: false,
        $geoip_disable: true,
        $lib: "marque",
        marque_schema: "marque.response.v1",
        marque_site: "site.example",
        marque_environment: "production",
        marque_is_test: false,
        marque_adapter: "vercel",
        marque_page: "/guides/limits/",
        marque_reader: "Claude-User",
        marque_result: "compact",
        marque_reason: "prebuilt",
        marque_is_compact: true,
        marque_is_original: false,
        marque_is_error: false,
        marque_bytes_measured: true,
        marque_html_bytes_before: BYTES.raw,
        marque_html_bytes_after: BYTES.html,
        marque_html_bytes_saved: BYTES.raw - BYTES.html,
      },
    });
    for (const text of [JSON.stringify([uuid, timestamp, rest, headers]), ...seen.lines]) assert.doesNotMatch(text, TRACES);
    assert.equal(seen.lines.length, 1);
  });

  test("no failure's line holds a token, a host, a request or an error's text", async () => {
    const site = await deploy(TEST);
    const visitWith = (settings, respond) => onVercel(settings, respond, (visit) => visit(site, `${PAGE}?canary=1`, { ua: `${READER_UA} canary`, headers: SPOOFED }));
    const hostile = () => { throw Object.assign(new Error(`${TOKEN} canary`), { name: "canary", code: "canary" }); };
    const runs = [
      [PREVIEW, hostile, "network_error", null], [PREVIEW, () => new Response("canary", { status: 401, statusText: "canary" }), "auth_failed", 401],
      [{ ...PREVIEW, POSTHOG_HOST: "https://canary:canary@canary.example" }, acknowledge, "invalid_host", null],
      [{ ...PREVIEW, POSTHOG_PROJECT_TOKEN: "phx_canary" }, acknowledge, "invalid_token", null],
      [{ ...PREVIEW, MARQUE_TEST_RUN_ID: "canary canary" }, acknowledge, "invalid_test_run_id", null],
      [LIVE, acknowledge, "vercel_env_mismatch", null],
    ];
    for (const [settings, respond, reason, status] of runs) {
      const seen = await visitWith(settings, respond);
      assertOnlyFailure(seen, reason, status);
      assert.doesNotMatch(seen.errors[0], TRACES);
    }
  });

  test("a build never reads the deployment's settings, and nothing it writes or prints holds one", async () => {
    const secrets = Object.fromEntries(SETTINGS.map((name) => [name, `build-canary-${name.toLowerCase()}`]));
    for (const options of [PRODUCTION, { ...TEST, analytics: true, markdown: true, metrics: true, siteOrigin: SITE_ORIGIN }]) {
      for (const [name, build] of Object.entries(BUILDERS)) {
        const clean = await deploy(options, name);
        const { root, outputDir, report } = await withSettings(secrets, async () => {
          const real = process.env;
          const reads = [];
          process.env = new Proxy(real, { get: (env, key) => { reads.push(key); return env[key]; } });
          try {
            return await build(options);
          } finally {
            process.env = real;
            if (API_BUILDERS.includes(name)) assert.deepEqual(reads.filter((key) => SETTINGS.includes(key)), [], name);
          }
        });
        assert.doesNotMatch(JSON.stringify(report), /build-canary/, name);
        for (const rel of filesUnder(root)) assert.equal(readFileSync(path.join(root, rel), "utf8").includes("build-canary"), false, `${name}: ${rel}`);
        assert.deepEqual(new Map([...clean.files.keys()].map((rel) => [rel, readFileSync(path.join(outputDir, FUNC, rel), "utf8")])), clean.files, name);
      }
    }
  });
});

// ---------------------------------------------------------------- all kinds of analytics side by side

const EXTRAS = { markdown: true, metrics: true, siteOrigin: SITE_ORIGIN };
const MODES = {
  off: {}, json: { analytics: true }, http: { analyticsHttp: true }, posthog: { analyticsPostHog: EXISTING_SITE },
  "posthog+json": { analytics: true, analyticsPostHog: EXISTING_SITE },
};
const ALL_SETTINGS = { ...PREVIEW, VERCEL_REGION: "iad1", MARQUE_ANALYTICS_URL: COLLECTOR, MARQUE_ANALYTICS_TOKEN: "canary-collector-token" };
const NEGOTIATION = { html: { accept: "text/html" }, markdown: { accept: "text/markdown" } };

describe("direct PostHog: what the reader gets never changes", () => {
  const VISITS = [
    ...Object.values(NEGOTIATION).flatMap((accept) => [{}, { "accept-encoding": "br" }, { "accept-encoding": "gzip" }].map((encoding) => [PAGE, { headers: { ...accept, ...encoding } }])),
    [`${PAGE}?a=1`, { headers: NEGOTIATION.markdown }], [PAGE, { headers: { "if-none-match": "*" } }], [PAGE, { ua: USER_AGENTS.browsers.Safari }], [PAGE, { method: "HEAD" }],
  ];

  for (const builder of API_BUILDERS) {
    test(`${builder}: the same status, headers and bytes with analytics off, of any kind, and with PostHog down or slow`, async () => {
      for (const extras of [{}, EXTRAS]) {
        const negotiated = extras.markdown === true;
        const read = async (mode, respond, settings = ALL_SETTINGS) => {
          const site = await deploy({ analyticsEnv: "test", ...MODES[mode], ...extras }, builder);
          return onVercel(settings, respond, async (visit) => {
            const responses = [];
            for (const args of VISITS) responses.push(await visit(site, ...args));
            return responses;
          });
        };
        const answer = ({ url, headers }) => (url === COLLECTOR ? new Response(null, { status: 204, headers: { "idempotency-key": headers["idempotency-key"] } }) : acknowledge());

        const { result: expected, requests } = await read("off", answer);
        assert.deepEqual(requests, []);
        for (const i of [0, 1, 2]) assert.deepEqual(expected[i], compactResponse("html", { negotiated }));
        for (const i of [3, 4, 5]) assert.deepEqual(expected[i], compactResponse(negotiated ? "markdown" : "html", { negotiated }));
        for (const response of expected.slice(6)) assert.deepEqual(response, CONTINUES);

        for (const mode of ["json", "http", "posthog", "posthog+json"]) {
          const seen = await read(mode, answer);
          assert.deepEqual(seen.result, expected, mode);
          assert.deepEqual(seen.errors, [], mode);
          assert.deepEqual([seen.requests.length, seen.lines.length], [mode === "json" ? 0 : 8, mode.includes("json") ? 8 : 0], mode);
        }
        for (const mode of ["posthog", "posthog+json"]) {
          const down = await read(mode, () => new Response(null, { status: 503, headers: { "retry-after": "0" } }));
          assert.deepEqual(down.result, expected, `${mode}, down`);
          assert.deepEqual(down.errors, Array(8).fill(JSON.stringify(failure("server_error", 503))));
          const unset = await read(mode, answer, {});
          assert.deepEqual(unset.result, expected, `${mode}, not set up`);
          assert.equal(unset.requests.length, 0);
        }
      }
    });
  }

  test("a PostHog that does not answer keeps nobody waiting", async () => {
    const [site, off] = [await deploy({ ...TEST, ...EXTRAS }), await deploy(EXTRAS)];
    for (const headers of Object.values(NEGOTIATION)) {
      const { result: expected } = await onVercel({}, acknowledge, (visit) => visit(off, PAGE, { headers }));
      const { promise: held, resolve: release } = Promise.withResolvers();
      const seen = await onVercel(PREVIEW, () => held.then(acknowledge), async (visit, { waits, requests }) => {
        assert.deepEqual(await visit(site, PAGE, { headers }), expected);
        assert.deepEqual([requests.length, waits.length], [1, 1], "sent, and given to waitUntil");
        assert.equal(await Promise.race([waits[0].then(() => "settled"), tick().then(() => "pending")]), "pending");
        release();
      });
      assert.deepEqual([seen.requests.length, seen.errors], [1, []]);
    }
  });
});

/** The PostHog properties that one marque.response.v1 line stands for. */
function propertiesOfLine(event, { runId } = {}) {
  const { metrics: m } = event;
  const { event: _, distinct_id: __, properties } = captureOf({
    environment: event.environment, page: event.page, reader: event.reader, result: event.result, reason: event.reason,
    before: event.htmlBytesBefore, after: event.htmlBytesAfter, runId,
    ...(m && {
      marque_metrics_schema: m.schema, marque_processing_measured: m.processingUs !== null, marque_compressed_bytes_estimated: m.compression !== null,
      ...(m.format !== null && { marque_format: m.format }), ...(m.processingUs !== null && { marque_processing_us: m.processingUs }), ...(m.region !== null && { marque_region: m.region }),
      ...(m.compression !== null && {
        marque_compression: m.compression, marque_compressed_bytes_before: m.compressedBytesBefore, marque_compressed_bytes_after: m.compressedBytesAfter,
        marque_compressed_bytes_saved: m.compressedBytesBefore - m.compressedBytesAfter,
      }),
    }),
  });
  return properties;
}

describe("direct PostHog: beside JSON lines", () => {
  test("each visit is one valid line and one event, with the same time, counts and fields", async () => {
    for (const extras of [{}, EXTRAS]) {
      const site = await deploy({ ...TEST, analytics: true, ...extras });
      const visits = [[PAGE], [PAGE, { headers: { ...NEGOTIATION.markdown, "accept-encoding": "br" } }], [`${PAGE}?canary=1`], [PAGE, { headers: { "if-none-match": "*" } }]];
      const seen = await onVercel({ ...PREVIEW, VERCEL_REGION: "iad1", MARQUE_TEST_RUN_ID: "run-1" }, acknowledge, async (visit) => {
        for (const args of visits) await visit(site, ...args);
      });
      assert.deepEqual([seen.lines.length, seen.requests.length, seen.errors], [visits.length, visits.length, []]);
      for (const [i, line] of seen.lines.entries()) {
        const event = parseEventLine(line);
        assert.equal(event.schema, "marque.response.v1");
        assert.equal(JSON.parse(seen.requests[i].body).timestamp, event.ts);
        assert.deepEqual(readCapture(seen.requests[i]).properties, propertiesOfLine(event, { runId: "run-1" }));
      }
    }
  });

  test("a PostHog that is down, or not set up, loses no line", async () => {
    const site = await deploy({ ...PRODUCTION, analytics: true });
    for (const [settings, respond, reason, status] of [
      [LIVE, () => new Response(null, { status: 401 }), "auth_failed", 401], [{ VERCEL_ENV: "production" }, acknowledge, "missing_token", null], [PREVIEW, acknowledge, "vercel_env_mismatch", null],
    ]) {
      const seen = await onVercel(settings, respond, async (visit) => assert.deepEqual(await visit(site), compactResponse()));
      assertOnlyFailure(seen, reason, status);
      const { result, htmlBytesBefore, htmlBytesAfter } = parseEventLine(seen.lines[0]);
      assert.deepEqual([seen.lines.length, result, htmlBytesBefore, htmlBytesAfter], [1, "compact", BYTES.raw, BYTES.html]);
    }
  });
});

describe("direct PostHog: --markdown and --metrics", () => {
  const FULL = { ...PRODUCTION, ...EXTRAS };
  const SPOOFED_REGION = { "x-vercel-id": "sfo1::sfo1::abc", "x-vercel-region": "sfo1", "x-vercel-ip-country-region": "CA" };
  const metricsOf = (format, codec, region = "iad1") => ({
    marque_metrics_schema: "marque.metrics.v1", marque_format: format, marque_processing_measured: true, ...(region && { marque_region: region }),
    ...(codec === null ? { marque_compressed_bytes_estimated: false } : {
      marque_compressed_bytes_estimated: true, marque_compression: codec, marque_compressed_bytes_before: ESTIMATES.raw[codec],
      marque_compressed_bytes_after: ESTIMATES[format][codec], marque_compressed_bytes_saved: ESTIMATES.raw[codec] - ESTIMATES[format][codec],
    }),
  });

  /** One visit's event, with its processing time checked and taken out. */
  async function visitWith(site, headers, settings = {}) {
    const seen = await onVercel({ ...LIVE, VERCEL_REGION: "iad1", ...settings }, acknowledge, (visit) => visit(site, PAGE, { headers: { ...SPOOFED_REGION, ...headers } }));
    assert.deepEqual([seen.requests.length, seen.errors], [1, []]);
    const capture = readCapture(seen.requests[0]);
    const { marque_processing_us: us, ...properties } = capture.properties;
    assert.ok(Number.isSafeInteger(us) && us > 0, String(us));
    assert.doesNotMatch(JSON.stringify(properties), /sfo1/);
    return { response: seen.result, capture: { ...capture, properties } };
  }

  for (const builder of Object.keys(BUILDERS)) {
    test(`${builder}: each event says what was served, how long it took, where, and its estimated sizes`, async () => {
      const site = await deploy(FULL, builder);
      if (API_BUILDERS.includes(builder)) assert.deepEqual([site.report.metrics, site.report.markdown], [true, true]);
      else assert.match(site.report, /^ {2}metrics {7}on, in analytics events only$/m);
      for (const [format, headers, codec] of [
        ["html", { "accept-encoding": "br" }, "br"], ["markdown", { ...NEGOTIATION.markdown, "accept-encoding": "gzip" }, "gzip"],
        ["html", {}, null], ["markdown", NEGOTIATION.markdown, null], ["html", { ...NEGOTIATION.html, "accept-encoding": "gzip;q=1, br;q=0.5" }, "gzip"],
      ]) {
        const { response, capture } = await visitWith(site, headers);
        assert.deepEqual(response, compactResponse(format, { negotiated: true }));
        assert.deepEqual(capture, captureOf({ after: BYTES[format], ...metricsOf(format, codec) }));
      }
    });
  }

  test("the region is the platform's own or absent, whatever the request says", async () => {
    const site = await deploy(FULL);
    for (const [VERCEL_REGION, region] of [["cdg1", "cdg1"], [undefined, null], ["", null], ["not a region", null]]) {
      const { capture } = await visitWith(site, {}, { VERCEL_REGION });
      assert.deepEqual(capture, captureOf(metricsOf("html", null, region)));
    }
  });

  test("PostHog alone makes metrics active, and without any analytics they do nothing", async () => {
    for (const builder of API_BUILDERS) {
      const [plain, ignored] = [await deploy({}, builder), await deploy({ metrics: true }, builder)];
      assert.equal(ignored.report.metrics, false);
      assert.deepEqual(ignored.files, plain.files);
      const active = await deploy({ ...PRODUCTION, metrics: true }, builder);
      assert.equal(active.report.metrics, true);
      assert.ok(active.report.enrolledSummary.every((page) => page.compressed !== undefined));
      assert.deepEqual([active.files.get("index.js").includes("metrics: true"), active.files.get("pages.js").includes('"compressed":')], [true, true]);
      assert.deepEqual([plain, active].map(({ files }) => files.get("index.js").includes("VERCEL_REGION")), [false, true]);
      const { capture } = await visitWith(active, { "accept-encoding": "br" });
      assert.deepEqual(capture, captureOf(metricsOf("html", "br")));
    }
  });
});

// ---------------------------------------------------------------- what a build refuses

describe("direct PostHog: assertPortableBundle", () => {
  const pages = { [PAGE]: { html: COMPACT, bytesBefore: BYTES.raw, bytesAfter: BYTES.html } };
  const bundle = (options) => createFunctionBundle({ pages, responseHeaders: {}, middlewarePath: "_marque_middleware", ...options }).files;
  /** Checks a bundle with one line added to its index.js. */
  const adding = (options, code) => () => {
    const files = bundle(options);
    assertPortableBundle(new Map([...files, ["index.js", `${files.get("index.js")}\n${code}\n`]]), options);
  };

  test("a build holds the PostHog module, or the HTTP collector's code, only when it uses it", () => {
    const posthogModule = bundle(PRODUCTION).get("analytics/posthog.js");
    for (const options of [{}, { analytics: true }, { analyticsHttp: true }, { analytics: true, analyticsHttp: true }]) {
      const files = bundle(options);
      assert.throws(() => assertPortableBundle(new Map([...files, ["analytics/posthog.js", posthogModule]]), options), /analytics\/posthog\.js must not be in the function bundle/);
      for (const name of ["createPostHogSink", "analytics_posthog_error", "MARQUE_POSTHOG_TOKEN", "POSTHOG_PROJECT_TOKEN", "MARQUE_POSTHOG_HOST", "POSTHOG_HOST", "MARQUE_TEST_RUN_ID"]) {
        assert.throws(adding(options, `const name = "${name}";`), new RegExp(`index\\.js uses ${name}, which this build's analytics options do not allow`));
        assert.throws(adding(options, `const value = process.env.${name};`), /index\.js uses process/);
      }
    }
    for (const options of [PRODUCTION, TEST, { ...PRODUCTION, analytics: true }]) {
      assert.doesNotThrow(() => assertPortableBundle(bundle(options), options));
      for (const name of ["createHttpSink", "analytics_http_error", "MARQUE_ANALYTICS_URL", "MARQUE_ANALYTICS_TOKEN"]) {
        assert.throws(adding(options, `const name = "${name}";`), new RegExp(`index\\.js uses ${name}, which this build's analytics options do not allow`));
        assert.throws(adding(options, `const value = process.env.${name};`), /index\.js uses process/);
      }
      const { analyticsPostHog, ...rest } = options;
      assert.throws(() => assertPortableBundle(bundle(options), rest), /must not be in the function bundle/);
      assert.throws(() => assertPortableBundle(bundle(options), { ...rest, analyticsHttp: true }), /analytics\/posthog\.js must not be in the function bundle/);
    }
  });

  test("index.js may read the settings it was built for, and no other file may read any", () => {
    for (const [tokenEnv, otherToken] of [["POSTHOG_PROJECT_TOKEN", "MARQUE_POSTHOG_TOKEN"], ["MARQUE_POSTHOG_TOKEN", "POSTHOG_PROJECT_TOKEN"]]) {
      for (const [hostEnv, otherHosts] of [["POSTHOG_HOST", ["MARQUE_POSTHOG_HOST"]], ["MARQUE_POSTHOG_HOST", ["POSTHOG_HOST"]], [undefined, ["POSTHOG_HOST", "MARQUE_POSTHOG_HOST"]]]) {
        for (const analyticsEnv of ["production", "test"]) {
          const options = { analyticsPostHog: { siteId: SITE_ID, host: "us", tokenEnv, hostEnv }, analyticsEnv };
          for (const name of [tokenEnv, ...(hostEnv ? [hostEnv] : []), "VERCEL_ENV", ...(analyticsEnv === "test" ? ["MARQUE_TEST_RUN_ID"] : [])]) {
            assert.doesNotThrow(adding(options, `const value = process.env.${name};`), name);
            assert.doesNotThrow(adding(options, `const same = process.env.${name} === "a";`), name);
          }
          for (const name of [otherToken, ...otherHosts, ...(analyticsEnv === "test" ? [] : ["MARQUE_TEST_RUN_ID"])]) {
            assert.throws(adding(options, `const value = process.env.${name};`), /index\.js uses process/, name);
            assert.throws(adding(options, `const name = "${name}";`), /which this build's analytics options do not allow/, name);
          }
        }
      }
    }
    const files = bundle(PRODUCTION);
    for (const rel of [...files.keys()].filter((name) => name.endsWith(".js") && !["index.js", "pages.js"].includes(name))) {
      const read = `${files.get(rel)}\nconst value = process.env.POSTHOG_PROJECT_TOKEN;`;
      assert.throws(() => assertPortableBundle(new Map([...files, [rel, read]]), PRODUCTION), /uses process/, rel);
    }
  });

  test("without an environment, a bundle is held to the production rules", () => {
    assert.doesNotThrow(() => assertPortableBundle(bundle(PRODUCTION), { analyticsPostHog: EXISTING_SITE }));
    assert.throws(() => assertPortableBundle(bundle(TEST), { analyticsPostHog: EXISTING_SITE }), /index\.js uses process/);
  });

  test("the preview's address and OIDC headers, other settings, other spellings and any change of a setting are refused", () => {
    for (const options of [PRODUCTION, TEST]) {
      for (const [code, message] of [
        ["const value = process.env.VERCEL_URL;", /index\.js uses process/], ['const name = "VERCEL_URL";', /which only a previewOidcSelfAccess build may/],
        ...["x-vercel-oidc-token", "x-vercel-trusted-oidc-idp-token", "X-Vercel-OIDC-Token"].map((name) => [`request.headers.get("${name}");`, /which only a previewOidcSelfAccess build may/]),
        ...[
          "process.env.SECRET", "process.env", "process.env.POSTHOG_PROJECT_TOKEN_2", 'process.env["POSTHOG_PROJECT_TOKEN"]', "process?.env?.POSTHOG_PROJECT_TOKEN",
          "globalThis.process.env.POSTHOG_PROJECT_TOKEN", "process.env.VERCEL_REGION",
          'process.env.POSTHOG_PROJECT_TOKEN = "x"', 'process.env.POSTHOG_PROJECT_TOKEN="x"', 'process.env.POSTHOG_HOST ??= "x"', 'process.env.POSTHOG_HOST ||= "x"', 'process.env.VERCEL_ENV += "x"',
          "process.env.POSTHOG_HOST++", "--process.env.POSTHOG_HOST", "delete process.env.POSTHOG_PROJECT_TOKEN",
        ].map((source) => [`${source};`, /index\.js uses process/]),
      ]) assert.throws(adding(options, code), message, code);
    }
  });

  test("a site or host with a name like code is only data", async () => {
    for (const analyticsPostHog of [
      { siteId: "process.example", host: "us" }, { siteId: "process", host: "https://process.example/process.env" }, { siteId: "process.env.example", hostEnv: "POSTHOG_HOST" },
    ]) {
      const options = { analyticsPostHog, analyticsEnv: "production" };
      assert.throws(adding(options, "const value = process.env.SECRET;"), /index\.js uses process/);
      assert.throws(adding(options, 'const value = "process.example";'), /index\.js uses process/, "only where the option itself is written");
    }
    const site = await deploy({ analyticsPostHog: { siteId: "process.example", host: "https://process.example" }, analyticsEnv: "production" });
    await assertDelivers(site, { VERCEL_ENV: "production", MARQUE_POSTHOG_TOKEN: TOKEN }, { siteId: "process.example", url: "https://process.example/i/v0/e/" });
  });
});

describe("direct PostHog: options every builder refuses", () => {
  const CANARY = "canary-secret";
  const posthog = (changes) => ({ analyticsPostHog: { ...EXISTING_SITE, ...changes }, analyticsEnv: "production" });
  const throwing = Object.defineProperty({ ...EXISTING_SITE }, "token", { value: `phc_${CANARY}`, enumerable: false });
  const REFUSED = [
    [{ ...PRODUCTION, analyticsHttp: true }, /^marque: choose either analyticsHttp or analyticsPostHog, not both$/],
    [{ ...PRODUCTION, analyticsHttp: `https://${CANARY}.example` }, /^marque: choose either analyticsHttp or analyticsPostHog, not both$/],
    [{ analyticsPostHog: EXISTING_SITE }, /^marque: analyticsPostHog requires explicit analyticsEnv \("production" or "test"\)$/],
    ...[CANARY, null, "", "Production"].map((analyticsEnv) => [{ analyticsPostHog: EXISTING_SITE, analyticsEnv }, /^marque: analyticsEnv must be one of production, test$/]),
    ...["token", "apiKey", "api_key", "projectToken", "personalApiKey", `phc_${CANARY}`].map((key) => [posthog({ [key]: `phc_${CANARY}` }), /^marque: analyticsPostHog takes only .* never from build options$/]),
    [{ analyticsPostHog: throwing, analyticsEnv: "production" }, /^marque: analyticsPostHog takes only /],
    ...[true, `phc_${CANARY}`, 1, [CANARY], () => CANARY, new URL(`https://${CANARY}.example`)].map((value) => [{ analyticsPostHog: value, analyticsEnv: "production" }, /^marque: analyticsPostHog must be false or a plain object/]),
    ...[undefined, null, "", "UPPER", `phc_${CANARY}/`, `https://${CANARY}.example`, "a..b", ".a", "a-", "a".repeat(129), 1].map((siteId) => [posthog({ siteId }), /^marque: analyticsPostHog\.siteId is required/]),
    ...["", "ap", `phc_${CANARY}`, `http://${CANARY}.example`, `https://${CANARY}:${CANARY}@host.example`, `https://host.example?${CANARY}`, `https://host.example#${CANARY}`, "https://host.example?", ` ${EU}`, `${EU}\n`, 1, new URL(EU)]
      .map((host) => [posthog({ host }), /^marque: analyticsPostHog\.host must be "us", "eu" or an https: URL/]),
    ...[`phc_${CANARY}`, "", "SECRET", "posthog_project_token", 1, [`${CANARY}`]].map((tokenEnv) => [posthog({ tokenEnv }), /^marque: analyticsPostHog\.tokenEnv must be the name of an environment variable, .*, never a token$/]),
    ...[`https://${CANARY}.example`, "", "VERCEL_URL", true].map((hostEnv) => [posthog({ hostEnv }), /^marque: analyticsPostHog\.hostEnv must be the name of an environment variable/]),
    [posthog({ host: undefined, hostEnv: undefined }), /^marque: analyticsPostHog needs host, hostEnv or both$/],
  ];

  /** The message, after checking that no value given is in the error. */
  async function messageOf(run, label) {
    let error;
    try {
      await run();
    } catch (thrown) {
      error = thrown;
    }
    assert.ok(error instanceof TypeError, `${label}: refused with a TypeError`);
    assert.equal([error.message, error.stack, String(error.cause)].join("\n").includes(CANARY), false, `${label}: ${error.message}`);
    return error.message;
  }

  test("bad options are refused with a fixed message, with Marque on or off, before anything is written", async () => {
    const outputDir = outputToOverlay();
    const siteDir = freshDir("refused");
    const outDir = freshDir("refused");
    mkdirSync(siteDir);
    const listing = filesUnder(path.dirname(outputDir));
    for (const [options, message] of REFUSED) {
      for (const enabled of [true, false]) {
        const common = { paths: [PAGE], quiet: true, enabled, ...options };
        for (const [name, run] of Object.entries({
          overlay: () => overlayBuildOutput({ outputDir, ...common }), native: () => buildNativeStaticOutput({ siteDir, staticDir: STATIC_DIR, ...common }),
          prebuilt: () => buildStaticOutput({ staticDir: STATIC_DIR, outDir, ...common }),
        })) {
          // The native builder checks that every switch is a boolean before anything else.
          const expected = name === "native" && typeof options.analyticsHttp === "string" ? /^marque: analyticsHttp must be true or false$/ : message;
          assert.match(await messageOf(run, name), expected, name);
        }
      }
      assert.match(await messageOf(() => createFunctionBundle({ pages: {}, responseHeaders: {}, middlewarePath: "x", ...options }), "bundle"), message);
    }
    assert.deepEqual([filesUnder(path.dirname(outputDir)), readdirSync(siteDir), existsSync(outDir)], [listing, [], false]);
  });

  test("preview self-access is for a collector, never for PostHog", async () => {
    const options = { ...TEST, previewOidcSelfAccess: true };
    const pattern = /^marque: previewOidcSelfAccess needs analyticsHttp/;
    assert.match(await messageOf(() => overlayBuildOutput({ outputDir: outputToOverlay(), paths: [PAGE], quiet: true, ...options }), "overlay"), pattern);
    assert.match(await messageOf(() => buildNativeStaticOutput({ siteDir: work, staticDir: STATIC_DIR, paths: [PAGE], quiet: true, ...options }), "native"), pattern);
    assert.match(await messageOf(() => createFunctionBundle({ pages: {}, responseHeaders: {}, middlewarePath: "x", ...options }), "bundle"), pattern);
    assert.match(await messageOf(() => assertPortableBundle(new Map(), options), "check"), pattern);
  });

  test("the normalized options are frozen, and hold a host and the names of settings", () => {
    for (const off of [false, null, undefined]) assert.equal(normalizePostHogOptions(off), null);
    for (const [given, expected] of [
      [EXISTING_SITE, { ...EXISTING_SITE, host: US }], [{ siteId: SITE_ID, host: "eu" }, { siteId: SITE_ID, host: EU, tokenEnv: "MARQUE_POSTHOG_TOKEN", hostEnv: null }],
      [{ siteId: SITE_ID, hostEnv: "MARQUE_POSTHOG_HOST" }, { siteId: SITE_ID, host: null, tokenEnv: "MARQUE_POSTHOG_TOKEN", hostEnv: "MARQUE_POSTHOG_HOST" }],
      [{ siteId: SITE_ID, host: "https://ph.site.example/ingest//", hostEnv: false }, { siteId: SITE_ID, host: "https://ph.site.example/ingest", tokenEnv: "MARQUE_POSTHOG_TOKEN", hostEnv: null }],
    ]) {
      const normalized = normalizePostHogOptions(given);
      assert.deepEqual(normalized, expected);
      assert.ok(Object.isFrozen(normalized));
      assert.deepEqual(normalizePostHogOptions(normalized), normalized, "and may be given again");
    }
  });
});

// ---------------------------------------------------------------- rollback and size

describe("direct PostHog: rollback and size", () => {
  test("turned off, no trace is left, and another run on brings the same build back", async () => {
    const outputDir = outputToOverlay();
    const listing = () => filesUnder(path.dirname(outputDir)).map((rel) => [rel, readFileSync(path.join(path.dirname(outputDir), rel), "utf8")]);
    const original = listing();
    const run = (options) => overlayBuildOutput({ outputDir, paths: [PAGE], quiet: true, ...PRODUCTION, ...options });
    assert.equal((await run()).changed, true);
    const on = listing();
    assert.equal((await run()).changed, false);
    assert.deepEqual(listing(), on);
    const off = await run({ enabled: false });
    assert.deepEqual([off.changed, off.analyticsPostHog], [true, false]);
    assert.deepEqual(listing(), original);
    await run();
    assert.deepEqual(listing(), on);
  });

  test("every kind of build is far below Vercel's limit, and only a PostHog build holds anything of PostHog", async (t) => {
    const builds = { ...MODES, "posthog+markdown+metrics": { ...MODES.posthog, ...EXTRAS } };
    const base = ["adapters/vercel/contracts.js", "adapters/vercel/prebuilt-runtime.js", "core/agents.js", "core/negotiation.js", "core/policy.js", "core/reader.js", "index.js", "pages.js"];
    const json = [...base, "analytics/index.js", "analytics/schema.js", "analytics/sinks.js"];
    const http = [...json, "analytics/http.js"];
    const posthog = [...http, "analytics/posthog.js"];
    const modules = { off: base, json, http, posthog, "posthog+json": posthog, "posthog+markdown+metrics": posthog };
    const sizes = {};
    for (const [name, options] of Object.entries(builds)) {
      const { files, report } = await deploy({ analyticsEnv: "test", ...options });
      const all = Buffer.from([...files.values()].join(""));
      const { funcBytes, funcGzipBytes } = report;
      assert.equal(funcBytes, all.length, name);
      assert.ok(funcGzipBytes > 0 && funcGzipBytes < funcBytes && funcGzipBytes < EDGE_BUNDLE_LIMIT_BYTES / 10, `${name}: ${funcGzipBytes}`);
      assert.deepEqual([...files.keys()].filter((rel) => rel.endsWith(".js")).sort(), [...modules[name]].sort(), name);
      sizes[name] = funcGzipBytes;
      t.diagnostic(`${name}: funcBytes ${funcBytes}, funcGzipBytes ${funcGzipBytes} (${((100 * funcGzipBytes) / EDGE_BUNDLE_LIMIT_BYTES).toFixed(2)}% of ${EDGE_BUNDLE_LIMIT_BYTES})`);

      if (!options.analyticsPostHog) {
        // Every way to leave PostHog off is the same build, byte for byte, and its code does not know PostHog.
        for (const analyticsPostHog of [false, null, undefined]) assert.deepEqual((await deploy({ analyticsEnv: "test", ...options, analyticsPostHog })).files, files, name);
        for (const [rel, text] of files) if (rel !== "pages.js") assert.doesNotMatch(text, /posthog|VERCEL_ENV|MARQUE_TEST_RUN_ID/i, `${name}: ${rel}`);
      }
    }
    assert.ok(sizes.off < sizes.json && sizes.json < sizes.http && sizes.http < sizes.posthog && sizes.posthog < sizes["posthog+json"] && sizes["posthog+json"] < sizes["posthog+markdown+metrics"]);
  });
});
