// One reader visit, end to end and offline: a Vercel build with the overlay, its HTTP sink, the
// authenticated ingress, the Postgres outbox, the forwarder, PostHog and `marque report`.
//
// Each module's own tests cover its details; this file covers how they fit together. Postgres and
// PostHog are in-memory fakes. guardFetch() refuses every URL a test did not name.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { overlayBuildOutput } from "../adapters/vercel/overlay.mjs";
import { estimateCompressedBytes } from "../adapters/vercel/prebuilt-bundle.mjs";
import { createHttpSink } from "../analytics/http.mjs";
import { createAnalyticsIngressHandler, createNodeIngressHandler } from "../analytics/ingress.mjs";
import { createPostgresForwarder, createPostgresGrantsSql, createPostgresQueue, createPostgresSchemaSql } from "../analytics/postgres.mjs";
import { createPostHogSink, derivePostHogEventUuid } from "../analytics/posthog.mjs";
import { EVENT_EXTENDED_KEYS, EVENT_KEYS, EVENT_METRICS_KEYS, createEvent, serializeEvent } from "../analytics/schema.mjs";
import { aggregateStream, formatReportHuman, formatReportJson } from "../cli/report.mjs";

const TIMEOUT = { timeout: 30_000 };
const INGRESS_TOKEN = "canary-ingress-token-1";
const POSTHOG_TOKEN = "phc_canary_project_token";
const COOKIE_SECRET = "canary-cookie-secret";
const OIDC_TOKEN = "aaaabbbb.ccccdddd.eeeeffff";
const OIDC_HEADER = "x-vercel-trusted-oidc-idp-token";
const COLLECTOR_PATH = "/api/marque-events";
const COLLECTOR_URL = `https://preview.site.example${COLLECTOR_PATH}`;
const READER = { "user-agent": "Claude-User/1.0", "x-vercel-oidc-token": OIDC_TOKEN };
const BROWSER = { "user-agent": "Mozilla/5.0 Chrome/131", "x-vercel-oidc-token": OIDC_TOKEN };

const PRICE = "The Team plan costs $49 per seat per month";
const PAGE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Pricing</title>
<style>.plan { color: rebeccapurple; padding: 2rem }</style><script>window.canaryScript = 1;</script></head>
<body><main><h1>Pricing</h1><p>${PRICE}.</p><p>Every plan includes email support and a 30-day trial.</p></main></body></html>
`;
// One line without a final newline: a rollback that only reformats the JSON would not restore these bytes.
const CONFIG_TEXT = JSON.stringify({
  version: 3,
  routes: [{ src: "^/(.*)$", headers: { "x-site-header": "kept" }, continue: true }, { handle: "filesystem" }],
});

const sha256 = text => createHash("sha256").update(text).digest("hex");
const testEvent = (fields = {}) => createEvent({
  environment: "test", adapter: "vercel", page: "/pricing/", reader: "Claude-User", result: "compact", reason: "prebuilt",
  htmlBytesBefore: 900, htmlBytesAfter: 300, ...fields,
});

function assertNoSecrets(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of [INGRESS_TOKEN, POSTHOG_TOKEN, COOKIE_SECRET, OIDC_TOKEN]) assert.ok(!text.includes(secret), `${label} holds ${secret}`);
}

// --- Fakes and guards ------------------------------------------------------------

/**
 * A `pg` client for one table. It runs the conditions and assignments of the driver's own SQL, so a
 * wrong fence, scope or state in a statement shows in the rows. Anything it does not know throws.
 */
function createFakePostgres() {
  const TABLE = '"marque_analytics"."events"';
  const COLUMNS = new Set([...createPostgresSchemaSql().matchAll(/^ {2}([a-z][a-z0-9_]*) [A-Z]/gm)].map(match => match[1]));
  const rows = [];
  const db = { rows, outage: null };

  /** The value of one SQL expression on a row. Timestamps are epoch milliseconds. */
  const evaluate = (sql, row, params) => {
    const js = sql
      .replaceAll(" * interval '1 millisecond'", "").replaceAll("now()", "NOW").replace(/\be\./g, "")
      .replace(/\$(\d+)::bigint/g, "Number(P[$1 - 1])").replace(/\$(\d+)/g, "P[$1 - 1]")
      .replace(/\bNOT /g, "!").replaceAll(" AND ", " && ").replaceAll(" OR ", " || ").replaceAll(" = ", " === ")
      .replace(/'[^']*'|\b[a-z][a-z0-9_]*\b/g, token => {
        if (token.startsWith("'")) return token;
        assert.ok(COLUMNS.has(token), `the table has no column ${token}`);
        return `R.${token}`;
      });
    return new Function("R", "P", "NOW", "NULL", "FALSE", `return (${js});`)(row, params, Date.now(), null, false);
  };
  const where = (condition, params) => rows.filter(row => evaluate(condition, row, params));
  const update = (matched, assignments, params) => matched.map(row => {
    const values = assignments.split(/,\s+/).map(assignment => {
      const [, column, expression] = /^(\w+) = (.+)$/s.exec(assignment);
      assert.ok(COLUMNS.has(column), `the table has no column ${column}`);
      return [column, evaluate(expression, row, params)];
    });
    return Object.assign(row, Object.fromEntries(values));
  });

  const statements = [
    [/^INSERT INTO (\S+) \(([^)]+)\)\nVALUES \([$\d, ]+\)\nON CONFLICT \(idempotency_key\) DO NOTHING RETURNING id$/, ([columns], params) => {
      const given = Object.fromEntries(columns.split(", ").map((column, i) => [column, params[i]]));
      assert.ok(Object.keys(given).every(column => COLUMNS.has(column)));
      if (rows.some(row => row.idempotency_key === given.idempotency_key)) return [];
      const now = Date.now();
      const row = {
        ...Object.fromEntries([...COLUMNS].map(column => [column, null])),
        id: rows.length + 1, received_at: now, available_at: now, updated_at: now, delivery_state: "pending", delivery_count: 0,
        dead_letter_poison: false, dead_letter_exhausted: false, ...given,
      };
      rows.push(row);
      return [{ id: String(row.id) }];
    }],
    [/^SELECT id, payload_sha256 FROM (\S+) WHERE (.+) LIMIT 1$/, ([condition], params) => where(condition, params)],
    // receive and claimPending
    [/^WITH candidates AS \(\s+SELECT id FROM (\S+) WHERE (.+)\s+ORDER BY .+ FOR UPDATE SKIP LOCKED LIMIT \$1\n\)\nUPDATE \1 AS e SET (.+)\nFROM candidates WHERE e\.id = candidates\.id\nRETURNING .+ AS received_at$/s,
      ([condition, assignments], params) => update(where(condition, params).slice(0, params[0]), assignments, params)
        .map(row => ({ ...row, id: String(row.id), received_at: `${new Date(row.received_at).toISOString().slice(0, 19)}Z` }))],
    // replayDeadLetters
    [/^WITH candidates AS \(\s+SELECT id FROM (\S+) WHERE (.+)\s+ORDER BY dead_lettered_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT \$1\n\)\nUPDATE \1 AS e SET (.+)\nFROM candidates WHERE e\.id = candidates\.id\nRETURNING e\.id$/s,
      ([condition, assignments], params) => update(where(condition, params).slice(0, params[0]), assignments, params).map(row => ({ id: String(row.id) }))],
    // ack, nack and deadLetter
    [/^UPDATE (\S+) SET (.+)\nWHERE (.+)\nRETURNING id$/s,
      ([assignments, condition], params) => update(where(condition, params), assignments, params).map(row => ({ id: String(row.id) }))],
    // inspect
    [/^SELECT (count.+)\nFROM (\S+?)(?: WHERE (.+))?$/s, ([counts, , condition = "NOW > 0"], params) => {
      const scoped = where(condition, params);
      return [{
        ...Object.fromEntries([...counts.matchAll(/FILTER \(WHERE (.+)\) AS (\w+_count)/g)]
          .map(([, filter, name]) => [name, String(scoped.filter(row => evaluate(filter, row, params)).length)])),
        oldest_undelivered_age_ms: null, last_delivered_at: null, // times are not modelled
      }];
    }],
  ];

  db.query = async (text, params) => {
    if (db.outage) throw db.outage;
    for (const [pattern, run] of statements) {
      const match = pattern.exec(text);
      if (!match) continue;
      assert.ok(match.includes(TABLE), "the statement names the private table");
      return { rows: run(match.slice(1).filter(part => part !== TABLE), params) };
    }
    throw new Error(`unexpected SQL: ${text}`);
  };
  return db;
}

const createQueue = (client, options = {}) => createPostgresQueue({
  client, schema: "marque_analytics", table: "events", consumer: "worker-1", environment: "test", leaseMs: 60_000, ...options,
});
const ingressOptions = store => ({
  store, token: INGRESS_TOKEN, allowedEnvironments: ["test"], allowedAdapters: ["vercel"], allowedPages: ["/pricing/"],
});

/** Replace fetch. `routes` maps an exact URL to its handler; any other URL throws and fails the test. */
function guardFetch(t, routes) {
  const original = globalThis.fetch;
  const requests = [];
  const refused = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!Object.hasOwn(routes, request.url)) {
      refused.push(request.url);
      throw new Error("only the URLs of this test are allowed");
    }
    requests.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.clone().text() });
    return routes[request.url](request);
  };
  t.after(() => {
    globalThis.fetch = original;
    assert.deepEqual(refused, [], "no other host was contacted");
  });
  return { requests, original };
}

// --- The overlaid site -------------------------------------------------------------

/**
 * Overlay a small `vercel build` output and load the emitted function from a copy outside it.
 * `options` are added to the overlay's own.
 */
async function deployPreview(t, options = {}) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "marque-overlay-e2e-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const outputDir = path.join(root, "site", ".vercel", "output");
  const configFile = path.join(outputDir, "config.json");
  const functionDir = path.join(outputDir, "functions", "_marque_middleware.func");
  mkdirSync(path.join(outputDir, "static", "pricing"), { recursive: true });
  writeFileSync(configFile, CONFIG_TEXT);
  writeFileSync(path.join(outputDir, "static", "pricing", "index.html"), PAGE_HTML);
  await overlayBuildOutput({
    outputDir, paths: ["/pricing/"], analyticsHttp: true, analyticsEnv: "test", previewOidcSelfAccess: true, quiet: true,
    ...options,
  });

  const isolated = path.join(root, "deployed.func");
  cpSync(functionDir, isolated, { recursive: true });
  const { default: middleware } = await import(pathToFileURL(path.join(isolated, "index.js")).href);
  const settings = {
    VERCEL_ENV: "preview", VERCEL_URL: "preview.site.example", MARQUE_ANALYTICS_URL: COLLECTOR_PATH, MARQUE_ANALYTICS_TOKEN: INGRESS_TOKEN,
  };
  Object.assign(process.env, settings);
  t.after(() => { for (const name of Object.keys(settings)) delete process.env[name]; });

  const marqueRoute = JSON.parse(readFileSync(configFile, "utf8")).routes.find(route => route.middlewarePath === "_marque_middleware");
  /** Whether Vercel's routing, with the config.json just written, gives a GET /pricing/ to the function. */
  const isRouted = headers => {
    const sent = new Headers(headers);
    return new RegExp(marqueRoute.src).test("/pricing/") &&
      marqueRoute.has.every(({ key, value }) => new RegExp(`^${value}$`).test(sent.get(key) ?? "")) &&
      !marqueRoute.missing.some(({ key }) => sent.has(key));
  };
  /** Call the function itself. `settled` resolves once all the work given to waitUntil is done. */
  const invoke = async headers => {
    const work = [];
    const response = await middleware(new Request("https://preview.site.example/pricing/", { headers }), { waitUntil: promise => { work.push(promise); } });
    return { response, body: await response.text(), work, settled: Promise.all(work) };
  };
  return { outputDir, configFile, functionDir, isRouted, invoke };
}

function assertCompact({ response, body }, vary = "User-Agent") {
  const headers = ["x-middleware-next", "cache-control", "vary", "x-site-header"].map(name => response.headers.get(name));
  assert.deepEqual([response.status, ...headers], [200, null, "private, no-store", vary, "kept"]);
  assert.doesNotMatch(body, /<script|<style|canaryScript|rebeccapurple/);
  assert.ok(body.includes(PRICE));
}

// --- Tests ---------------------------------------------------------------------------

test("a reader visit goes from a Vercel overlay through ingress and Postgres to PostHog and the report", TIMEOUT, async t => {
  const logged = t.mock.method(console, "error", () => {});
  const pg = createFakePostgres();
  const queue = createQueue(pg);
  const ingress = createAnalyticsIngressHandler(ingressOptions(queue));
  const { requests } = guardFetch(t, { [COLLECTOR_URL]: ingress });
  const site = await deployPreview(t);

  // A reader gets the compact page, and its visit becomes one row.
  assert.equal(site.isRouted(READER), true);
  const visit = await site.invoke(READER);
  assertCompact(visit);
  assert.equal(visit.work.length, 1);
  await visit.settled;
  assert.equal(pg.rows.length, 1);
  const [row] = pg.rows;
  const { environment, adapter, page, reader, result, reason, html_bytes_before: before, html_bytes_after: after } = row;
  assert.deepEqual({ environment, adapter, page, reader, result, reason, before, after }, {
    environment: "test", adapter: "vercel", page: "/pricing/", reader: "Claude-User", result: "compact", reason: "prebuilt",
    before: Buffer.byteLength(PAGE_HTML), after: Buffer.byteLength(visit.body),
  });
  assert.equal(row.payload_sha256, sha256(row.canonical_event));
  assert.equal(requests.length, 1);
  const [{ headers: sent, body: sentBody }] = requests;
  assert.equal(sent[OIDC_HEADER], OIDC_TOKEN);
  assert.equal(sent.authorization, `Bearer ${INGRESS_TOKEN}`);
  assert.equal(sent["idempotency-key"], row.idempotency_key);

  // Browsers and requests with cookies get the site's own page and leave no trace.
  assert.equal(site.isRouted(BROWSER), false);
  const browser = await site.invoke(BROWSER);
  assert.equal(browser.response.headers.get("x-middleware-next"), "1");
  assert.equal(browser.work.length, 0);
  assert.equal(site.isRouted({ ...READER, cookie: `session=${COOKIE_SECRET}` }), false); // the next test calls the function anyway
  assert.equal(pg.rows.length, 1);

  // Ingress refuses what it should, and recognizes a repeat.
  const post = async ({ token = INGRESS_TOKEN, key = "direct-key-0001", body = serializeEvent(testEvent()) }) => {
    const response = await ingress(new Request(COLLECTOR_URL, {
      method: "POST", body,
      headers: { "Content-Type": "application/json", "Idempotency-Key": key, ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
    }));
    return { status: response.status, key: response.headers.get("idempotency-key"), body: await response.json() };
  };
  const unauthorized = { status: 401, key: null, body: { ok: false, error: "unauthorized" } };
  assert.deepEqual(await post({ token: null }), unauthorized);
  assert.deepEqual(await post({ token: "wrong-token" }), unauthorized);
  for (const [fields, why] of [[{ environment: "production" }, "environment_not_allowed"], [{ page: "/other/" }, "page_not_allowed"]]) {
    assert.deepEqual(await post({ body: serializeEvent(testEvent(fields)) }), { status: 403, key: null, body: { ok: false, error: "forbidden", reason: why } });
  }
  const { idempotency_key: key } = row;
  assert.deepEqual(await post({ key, body: sentBody }), { status: 200, key, body: { ok: true, duplicate: true } });
  assert.deepEqual(await post({ key }), { status: 409, key: null, body: { ok: false, error: "idempotency_conflict" } });
  assert.equal(pg.rows.length, 1);

  // PostHog is down for the first run and up for the second.
  const captures = [];
  const replies = [new Response(null, { status: 503 }), Response.json({ status: 1 })];
  const sink = createPostHogSink({
    host: "https://us.i.posthog.com", token: POSTHOG_TOKEN, siteId: "site.example", environment: "test", testRunId: "e2e-run-1", maxRetries: 0,
    fetch: async (url, init) => {
      captures.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return replies.shift();
    },
  });
  const forwarder = createPostgresForwarder({
    queue, sink, environment: "test", sinkMaxTotalMs: 5_000, defaultRetryDelayMs: 0, maxRetryDelayMs: 0,
  });
  const first = await forwarder.runOnce();
  assert.deepEqual([first.ok, first.received, first.retried, first.delivered, first.deadLettered], [true, 1, 1, 0, 0]);
  assert.deepEqual([row.delivery_state, row.delivery_count, row.last_error_reason, row.delivered_at], ["pending", 1, "server_error", null]);
  const second = await forwarder.runOnce();
  assert.deepEqual([second.ok, second.reclaimed, second.retried, second.delivered], [true, 1, 0, 1]);
  assert.deepEqual([row.delivery_state, row.delivery_count, row.last_error_reason], ["delivered", 2, null]);
  const { pendingCount, leasedCount, deliveredCount, deadLetterCount } = await queue.inspect();
  assert.deepEqual({ pendingCount, leasedCount, deliveredCount, deadLetterCount }, { pendingCount: 0, leasedCount: 0, deliveredCount: 1, deadLetterCount: 0 });
  assert.equal((await forwarder.runOnce()).received, 0);

  // Both attempts sent the same personless event.
  assert.equal(captures.length, 2);
  assert.deepEqual(captures[0], captures[1]);
  const [{ url, headers: captureHeaders, body: { api_key: apiKey, ...capture } }] = captures;
  assert.equal(url, "https://us.i.posthog.com/i/v0/e/");
  assert.equal(apiKey, POSTHOG_TOKEN);
  assert.equal(capture.event, "marque_reader_response");
  assert.equal(capture.uuid, await derivePostHogEventUuid(key));
  const expectedProperties = {
    $process_person_profile: false, marque_site: "site.example", marque_environment: "test", marque_test_run_id: "e2e-run-1",
    marque_page: "/pricing/", marque_html_bytes_before: before, marque_html_bytes_after: after,
  };
  for (const [name, value] of Object.entries(expectedProperties)) assert.equal(capture.properties[name], value, name);

  assertNoSecrets({ rows: pg.rows, capture, captureHeaders, sentBody }, "what was stored or sent");
  assert.equal(logged.mock.callCount(), 0);

  const report = await aggregateStream(Readable.from(pg.rows.map(stored => `${stored.canonical_event}\n`)), { environment: "test" });
  assert.deepEqual([report.totals.compact, report.totals.compactShare, report.input.invalidLines], [1, 1, 0]);
  assert.deepEqual(report.byPage.map(entry => entry.page), ["/pricing/"]);

  // Rollback leaves the build exactly as it was.
  assert.notEqual(readFileSync(site.configFile, "utf8"), CONFIG_TEXT);
  await overlayBuildOutput({ outputDir: site.outputDir, enabled: false, quiet: true });
  assert.equal(existsSync(site.functionDir), false);
  assert.equal(readFileSync(site.configFile, "utf8"), CONFIG_TEXT);
  assert.deepEqual(readdirSync(site.outputDir).sort(), ["config.json", "static"]);
  assert.deepEqual(readdirSync(path.dirname(site.outputDir)), ["output"]);
  await nextTurn(); // node:test fails a test with an unhandled rejection
});

// --- Markdown and metrics --------------------------------------------------------------

const EXTENDED = { markdown: true, metrics: true, siteOrigin: "https://preview.site.example" };
/** What a client or an edge could claim about where a request is. None of it may ever be stored. */
const SPOOFED = {
  "x-vercel-id": "cdg1::hnd1::canary-request-id", "cf-ray": "8f2canaryray-AMS", "x-vercel-region": "lhr1", "x-marque-region": "gru1",
  "x-vercel-ip-city": "Canaryville", "x-forwarded-for": "203.0.113.77",
};
const SPOOFED_TEXT = /cdg1|hnd1|canary-request-id|8f2canaryray|lhr1|gru1|Canaryville|203\.0\.113\.77/i;
/** A bypass hands off to Vercel's next route, which may answer with a redirect or something other than HTML, so its format is unknown. */
const BYPASS_FORMAT = null;
const NO_COMPRESSION = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };

/** Set one environment variable, or unset it with undefined, until the test ends. */
function setEnv(t, name, value) {
  const saved = process.env[name];
  const set = to => {
    if (to === undefined) delete process.env[name];
    else process.env[name] = to;
  };
  set(value);
  t.after(() => set(saved));
}

test("Markdown and metrics survive ingress, Postgres, retries, a dead letter and a replay, next to a base event", TIMEOUT, async t => {
  const logged = t.mock.method(console, "error", () => {});
  setEnv(t, "VERCEL_REGION", "sfo1");
  const pg = createFakePostgres();
  const queue = createQueue(pg);
  const ingress = createAnalyticsIngressHandler(ingressOptions(queue));
  const { requests } = guardFetch(t, { [COLLECTOR_URL]: ingress });
  const site = await deployPreview(t, EXTENDED);

  /** One visit, with the row and the event it became. */
  const visit = async (headers, { isRouted = true } = {}) => {
    const sent = { ...READER, ...SPOOFED, ...headers };
    assert.equal(site.isRouted(sent), isRouted);
    const count = pg.rows.length;
    const startedMs = performance.now();
    const visited = await site.invoke(sent);
    const elapsedUs = Math.ceil((performance.now() - startedMs) * 1000);
    await visited.settled;
    assert.equal(pg.rows.length, count + 1);
    const row = pg.rows.at(-1);
    const event = JSON.parse(row.canonical_event);
    assert.deepEqual(Object.keys(event), EVENT_EXTENDED_KEYS);
    assert.deepEqual(Object.keys(event.metrics), EVENT_METRICS_KEYS);
    const { processingUs } = event.metrics;
    assert.ok(Number.isSafeInteger(processingUs) && processingUs >= 0 && processingUs <= elapsedUs, `${processingUs} of ${elapsedUs} us`);
    return { ...visited, row, event };
  };
  /** Check an event's own facts, and its metrics except the time, which visit() checked. */
  const assertEvent = ({ event }, facts, metrics) => {
    const { schema, ts, metrics: { processingUs, ...measured }, ...rest } = event;
    assert.equal(schema, "marque.response.v1");
    assert.deepEqual(rest, { environment: "test", adapter: "vercel", page: "/pricing/", reader: "Claude-User", ...facts });
    assert.deepEqual(measured, { schema: "marque.metrics.v1", region: "sfo1", ...metrics });
  };
  const compact = body => ({ result: "compact", reason: "prebuilt", htmlBytesBefore: Buffer.byteLength(PAGE_HTML), htmlBytesAfter: Buffer.byteLength(body) });
  /** The build's estimates for the original page and for the bytes this reader got. */
  const estimates = (codec, body) => ({
    compression: codec,
    compressedBytesBefore: estimateCompressedBytes(Buffer.from(PAGE_HTML))[codec],
    compressedBytesAfter: estimateCompressedBytes(Buffer.from(body))[codec],
  });

  // Compact HTML, for a reader that takes Brotli.
  const html = await visit({ "accept-encoding": "br" });
  assertCompact(html, "User-Agent, Accept");
  assert.equal(html.response.headers.get("content-type"), "text/html; charset=utf-8");
  assertEvent(html, compact(html.body), { format: "html", ...estimates("br", html.body) });
  assert.ok(html.event.metrics.compressedBytesBefore > html.event.metrics.compressedBytesAfter);

  // Markdown, for one that prefers it and takes gzip.
  const markdown = await visit({ accept: "text/markdown, text/html;q=0.5", "accept-encoding": "gzip" });
  assertCompact(markdown, "User-Agent, Accept");
  assert.equal(markdown.response.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.match(markdown.body, /^# Pricing$/m);
  assert.doesNotMatch(markdown.body, /<\/?[a-z]/i);
  assert.ok(Buffer.byteLength(markdown.body) < Buffer.byteLength(html.body));
  assertEvent(markdown, compact(markdown.body), { format: "markdown", ...estimates("gzip", markdown.body) });
  assert.ok(markdown.event.metrics.compressedBytesBefore > markdown.event.metrics.compressedBytesAfter);

  // Without a coding it can estimate, the sizes are unknown, never 0.
  const uncompressed = [];
  for (const headers of [{}, { "accept-encoding": "identity" }, { "accept-encoding": "br;q=0, gzip;q=0" }]) {
    const plain = await visit(headers);
    assert.equal(plain.body, html.body);
    assertEvent(plain, compact(plain.body), { format: "html", ...NO_COMPRESSION });
    uncompressed.push(plain);
  }

  // Routing keeps cookies off the function. One that gets there anyway is passed through, and still timed.
  const bypass = await visit({ cookie: `session=${COOKIE_SECRET}`, "accept-encoding": "br" }, { isRouted: false });
  assert.deepEqual([bypass.response.headers.get("x-middleware-next"), bypass.body], ["1", ""]);
  assertEvent(bypass, { result: "original", reason: "unsafe_request_header", htmlBytesBefore: null, htmlBytesAfter: null }, {
    format: BYPASS_FORMAT, ...NO_COMPRESSION,
  });

  // A site that has not turned metrics on sends base events to the same ingress and table.
  const post = async (key, body) => {
    const response = await ingress(new Request(COLLECTOR_URL, {
      method: "POST", body, headers: { "Content-Type": "application/json", "Idempotency-Key": key, Authorization: `Bearer ${INGRESS_TOKEN}` },
    }));
    return { status: response.status, body: await response.json() };
  };
  const base = testEvent();
  assert.deepEqual(Object.keys(base), EVENT_KEYS);
  assert.deepEqual(await post("legacy-base-key-01", serializeEvent(base)), { status: 201, body: { ok: true, duplicate: false } });

  // Every row holds its whole event, under one schema version.
  const extended = [html, markdown, ...uncompressed, bypass];
  const total = extended.length + 1;
  assert.equal(pg.rows.length, total);
  assert.equal(pg.rows.at(-1).canonical_event, serializeEvent(base));
  for (const row of pg.rows) {
    const event = JSON.parse(row.canonical_event);
    assert.equal(row.schema_version, "marque.response.v1");
    assert.equal(row.canonical_event, serializeEvent(event));
    assert.equal(row.payload_sha256, sha256(row.canonical_event));
    assert.deepEqual([row.result, row.html_bytes_before, row.html_bytes_after], [event.result, event.htmlBytesBefore, event.htmlBytesAfter]);
  }
  const stored = () => pg.rows.map(row => [row.idempotency_key, row.payload_sha256, row.canonical_event]);
  const storedAtFirst = stored();

  // A repeat is the same event in any key order. One changed metric makes it another event.
  const { row: { idempotency_key: key }, event } = html;
  const reversed = value => Object.fromEntries(Object.entries(value).reverse());
  const reordered = JSON.stringify({ ...event, metrics: reversed(event.metrics) });
  assert.notEqual(reordered, html.row.canonical_event);
  assert.deepEqual(await post(key, reordered), { status: 200, body: { ok: true, duplicate: true } });
  const changed = JSON.stringify({ ...event, metrics: { ...event.metrics, processingUs: event.metrics.processingUs + 1 } });
  assert.deepEqual(await post(key, changed), { status: 409, body: { ok: false, error: "idempotency_conflict" } });
  assert.deepEqual(stored(), storedAtFirst);

  // PostHog is down for two runs, which is all the deliveries an event gets here.
  let isDown = true;
  const captures = [];
  const sink = createPostHogSink({
    host: "https://us.i.posthog.com", token: POSTHOG_TOKEN, siteId: "site.example", environment: "test", testRunId: "e2e-run-2", maxRetries: 0,
    fetch: async (_url, init) => {
      captures.push(JSON.parse(init.body));
      return isDown ? new Response(null, { status: 503 }) : Response.json({ status: "Ok" });
    },
  });
  const forwarder = createPostgresForwarder({
    queue, sink, environment: "test", sinkMaxTotalMs: 5_000, maxDeliveries: 2, defaultRetryDelayMs: 0, maxRetryDelayMs: 0,
  });
  const run = async () => {
    const { ok, received, reclaimed, retried, deadLettered, delivered } = await forwarder.runOnce();
    return { ok, received, reclaimed, retried, deadLettered, delivered };
  };
  const nothing = { ok: true, received: 0, reclaimed: 0, retried: 0, deadLettered: 0, delivered: 0 };
  const states = () => pg.rows.map(row => [row.delivery_state, row.delivery_count, row.last_error_reason, row.dead_letter_exhausted]);
  const everyRow = state => pg.rows.map(() => state);
  assert.deepEqual(await run(), { ...nothing, received: total, retried: total });
  assert.deepEqual(states(), everyRow(["pending", 1, "server_error", false]));
  assert.deepEqual(await run(), { ...nothing, reclaimed: total, deadLettered: total });
  assert.deepEqual(states(), everyRow(["dead_letter", 2, "server_error", true]));

  // It comes back. Nothing is sent again until an operator replays the dead letters.
  isDown = false;
  assert.deepEqual(await run(), nothing);
  assert.equal(captures.length, 2 * total);
  const replay = await queue.replayDeadLetters();
  assert.deepEqual([replay.ok, replay.replayedCount], [true, total]);
  assert.deepEqual(states(), everyRow(["pending", 0, null, false]));
  assert.deepEqual(await run(), { ...nothing, received: total, delivered: total });
  assert.deepEqual(states(), everyRow(["delivered", 1, null, false]));
  assert.deepEqual(stored(), storedAtFirst, "delivery never changes what was stored");

  // All three attempts of an event were the same capture, with the UUID of its key.
  assert.equal(captures.length, 3 * total);
  const captureOf = async row => {
    const uuid = await derivePostHogEventUuid(row.idempotency_key);
    const attempts = captures.filter(capture => capture.uuid === uuid);
    assert.equal(attempts.length, 3);
    for (const attempt of attempts) assert.deepEqual(attempt, attempts[0]);
    return attempts[0];
  };
  /** The properties that only `metrics` adds. */
  const metricsProperties = ({ properties }) =>
    Object.fromEntries(Object.entries(properties).filter(([name]) => /^marque_(?:metrics|format|processing|region|compress)/.test(name)));
  assert.deepEqual(metricsProperties(await captureOf(pg.rows.at(-1))), {}, "a base event gains nothing");
  for (const { row, event: { htmlBytesBefore, htmlBytesAfter, metrics } } of extended) {
    const capture = await captureOf(row);
    const { format, processingUs, compression, compressedBytesBefore: before, compressedBytesAfter: after } = metrics;
    assert.deepEqual(metricsProperties(capture), {
      marque_metrics_schema: "marque.metrics.v1",
      ...(format === null ? {} : { marque_format: format }),
      marque_processing_measured: true, marque_processing_us: processingUs, marque_region: "sfo1",
      marque_compressed_bytes_estimated: compression !== null,
      ...(compression === null ? {} : {
        marque_compression: compression,
        marque_compressed_bytes_before: before, marque_compressed_bytes_after: after, marque_compressed_bytes_saved: before - after,
      }),
    });
    assert.equal(capture.properties.marque_schema, "marque.response.v1");
    assert.equal(capture.properties.marque_html_bytes_before, htmlBytesBefore ?? undefined);
    assert.equal(capture.properties.marque_html_bytes_after, htmlBytesAfter ?? undefined);
  }
  const kinds = extended.map(({ event: { metrics } }) => [metrics.format, metrics.compression]);
  assert.deepEqual(kinds, [["html", "br"], ["markdown", "gzip"], ["html", null], ["html", null], ["html", null], [null, null]], "every kind of capture was checked");
  // An unknown format is left out of the capture. The rest of what was measured is still there.
  const bypassCapture = await captureOf(bypass.row);
  assert.ok(!Object.hasOwn(bypassCapture.properties, "marque_format"));
  assert.deepEqual(metricsProperties(bypassCapture), {
    marque_metrics_schema: "marque.metrics.v1", marque_processing_measured: true, marque_processing_us: bypass.event.metrics.processingUs,
    marque_region: "sfo1", marque_compressed_bytes_estimated: false,
  });

  // The report reads both kinds of event from the table, and never takes a missing value for 0.
  const report = await aggregateStream(Readable.from(pg.rows.map(row => `${row.canonical_event}\n`)), { environment: "test" });
  const { input, totals } = report;
  assert.deepEqual([input.validEvents, input.invalidLines, input.baseV1Events, input.extendedV1Events], [total, 0, 1, extended.length]);
  assert.deepEqual([totals.compact, totals.original, totals.errors], [total - 1, 1, 0]);
  // Unreported: the base event, which has no metrics, and the bypass, whose format is unknown.
  assert.deepEqual(totals.formats, { html: 4, markdown: 1, unreported: 2 });
  const requestsBy = (rows, name) => Object.fromEntries(rows.map(row => [row[name], row.requests]));
  assert.deepEqual(requestsBy(report.byFormat, "format"), { html: 4, markdown: 1, "(unreported)": 2 });
  assert.deepEqual(requestsBy(report.byRegion, "region"), { sfo1: extended.length, "(unreported)": 1 });
  const times = extended.map(({ event: { metrics } }) => metrics.processingUs).sort((a, b) => a - b);
  const { measured, unmeasured, p50Us, p95Us } = totals.latency;
  assert.deepEqual({ measured, unmeasured, p50Us, p95Us }, { measured: 6, unmeasured: 1, p50Us: times[3], p95Us: times[5] });
  const { br, gzip, unmeasured: unestimated } = totals.estimatedCompressedBytes;
  for (const [sum, { event: { metrics } }] of [[br, html], [gzip, markdown]]) {
    const { compressedBytesBefore: before, compressedBytesAfter: after } = metrics;
    assert.deepEqual([sum.before, sum.after, sum.saved, sum.measured], [before, after, before - after, 1], metrics.compression);
  }
  assert.equal(unestimated, total - 2);

  // No credential, cookie or header value got any further than the function.
  const kept = {
    rows: pg.rows, bodies: requests.map(request => request.body), captures: captures.map(({ api_key: apiKey, ...capture }) => capture),
    report: [formatReportJson(report), formatReportHuman(report)],
  };
  for (const [name, value] of Object.entries(kept)) {
    assertNoSecrets(value, name);
    assert.doesNotMatch(JSON.stringify(value), SPOOFED_TEXT, name);
  }
  assert.equal(requests.length, extended.length);
  for (const { headers } of requests) {
    for (const name of ["cookie", ...Object.keys(SPOOFED)]) assert.equal(headers[name], undefined, name);
  }
  assert.equal(logged.mock.callCount(), 0);

  // Rollback leaves the build exactly as it was.
  assert.notEqual(readFileSync(site.configFile, "utf8"), CONFIG_TEXT);
  await overlayBuildOutput({ outputDir: site.outputDir, enabled: false, quiet: true });
  assert.equal(existsSync(site.functionDir), false);
  assert.equal(readFileSync(site.configFile, "utf8"), CONFIG_TEXT);
  assert.deepEqual(readdirSync(site.outputDir).sort(), ["config.json", "static"]);
  assert.deepEqual(readdirSync(path.dirname(site.outputDir)), ["output"]);
  await nextTurn(); // node:test fails a test with an unhandled rejection
});

test("the region in an event is the runtime's own, and unknown without one, whatever the headers say", TIMEOUT, async t => {
  setEnv(t, "VERCEL_REGION", undefined);
  const pg = createFakePostgres();
  guardFetch(t, { [COLLECTOR_URL]: createAnalyticsIngressHandler(ingressOptions(createQueue(pg))) });
  const site = await deployPreview(t, EXTENDED);
  const bodies = new Set();
  // Read for each request: the build never saw any of these.
  for (const [setting, region] of [[undefined, null], ["", null], ["cdg1::iad1", null], ["iad1", "iad1"], ["sfo1", "sfo1"]]) {
    if (setting !== undefined) process.env.VERCEL_REGION = setting;
    const visit = await site.invoke({ ...READER, ...SPOOFED });
    await visit.settled;
    bodies.add(visit.body);
    const { metrics } = JSON.parse(pg.rows.at(-1).canonical_event);
    assert.deepEqual([metrics.region, metrics.format], [region, "html"], String(setting));
  }
  assert.equal(pg.rows.length, 5);
  assert.equal(bodies.size, 1, "the region never changes the page");
  assert.doesNotMatch(JSON.stringify(pg.rows), SPOOFED_TEXT);
  await nextTurn(); // node:test fails a test with an unhandled rejection
});

test("a collector outage never changes or delays the page, and the preview's token stays on the preview", TIMEOUT, async t => {
  const logged = t.mock.method(console, "error", () => {});
  const pg = createFakePostgres();
  const ingress = createAnalyticsIngressHandler(ingressOptions(createQueue(pg)));
  const externalUrl = "https://collector.kestrel.example/events";
  let answer = ingress;
  const statuses = [];
  const { requests } = guardFetch(t, {
    [COLLECTOR_URL]: async request => {
      const response = await answer(request);
      statuses.push(response.status);
      return response;
    },
    [externalUrl]: ingress,
  });
  const site = await deployPreview(t);
  const healthy = await site.invoke(READER);
  assertCompact(healthy);
  await healthy.settled;
  assert.deepEqual(statuses, [201]);
  const visitUnchanged = async () => {
    const visit = await site.invoke(READER);
    assert.equal(visit.body, healthy.body);
    assert.deepEqual([...visit.response.headers], [...healthy.response.headers]);
    return visit;
  };

  // The page is complete while the collector still holds the request.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  answer = async request => {
    await held;
    return ingress(request);
  };
  const waiting = await visitUnchanged();
  assert.equal(pg.rows.length, 1);
  release();
  await waiting.settled;
  assert.equal(pg.rows.length, 2);

  // Postgres is down, so ingress answers 503.
  answer = ingress;
  statuses.length = 0;
  pg.outage = Object.assign(new Error(`connect ECONNREFUSED ${INGRESS_TOKEN}`), { code: "ECONNREFUSED" });
  await (await visitUnchanged()).settled;
  assert.ok(statuses.length > 0 && statuses.every(status => status === 503), String(statuses));
  // The collector cannot be reached at all.
  answer = async () => { throw new TypeError(`fetch failed ${OIDC_TOKEN}`); };
  await (await visitUnchanged()).settled;
  assert.deepEqual(logged.mock.calls.map(call => JSON.parse(call.arguments[0])), [
    { marque: "analytics_http_error", reason: "server_error", status: 503 },
    { marque: "analytics_http_error", reason: "network_error", status: null },
  ]);
  pg.outage = null;
  answer = ingress;
  assert.equal(pg.rows.length, 2);

  // Vercel's routing keeps cookies off the function. If that were lost, the function itself still stands aside.
  const cookie = await site.invoke({ ...READER, cookie: `session=${COOKIE_SECRET}` });
  assert.equal(cookie.response.headers.get("x-middleware-next"), "1");
  assert.equal(cookie.body, "");
  await cookie.settled;
  assert.deepEqual([pg.rows.length, pg.rows[2].result, pg.rows[2].reason], [3, "original", "unsafe_request_header"]);
  assertNoSecrets([pg.rows, requests.map(request => request.body)], "what was stored or sent");
  assert.ok(requests.every(request => request.headers[OIDC_HEADER] === OIDC_TOKEN && request.headers.cookie === undefined));

  // A collector on another host gets the event without the preview's OIDC token.
  process.env.MARQUE_ANALYTICS_URL = externalUrl;
  await (await visitUnchanged()).settled;
  assert.equal(pg.rows.length, 4);
  const external = requests.at(-1);
  assert.equal(external.url, externalUrl);
  assert.equal(external.headers[OIDC_HEADER], undefined);
  assert.ok(!JSON.stringify(external).includes(OIDC_TOKEN));
  await nextTurn(); // node:test fails a test with an unhandled rejection
});

test("test events never reach a production queue, forwarder or PostHog sink", TIMEOUT, async t => {
  guardFetch(t, {});
  const pg = createFakePostgres();
  const testQueue = createQueue(pg);
  const productionQueue = createQueue(pg, { environment: "production" });
  const event = testEvent();
  const line = serializeEvent(event);
  assert.equal((await testQueue.commit("separate-key-01", line, event)).status, "created");
  assert.deepEqual(await productionQueue.commit("separate-key-02", line, event), { status: "failed", reason: "environment_mismatch", retryable: false });

  let calls = 0;
  const sink = createPostHogSink({
    host: "https://us.i.posthog.com", token: POSTHOG_TOKEN, siteId: "site.example", environment: "production",
    fetch: async () => { calls += 1; return Response.json({ status: 1 }); },
  });
  const { ok, reason, attempts } = await sink(event, { idempotencyKey: "separate-key-01" });
  assert.deepEqual({ ok, reason, attempts }, { ok: false, reason: "environment_mismatch", attempts: 0 });
  assert.throws(() => createPostgresForwarder({ queue: testQueue, sink, environment: "production" }), /"environment" must be the environment of the queue/);

  // Both environments in one table: a production run takes only the production event.
  const live = testEvent({ environment: "production" });
  assert.equal((await productionQueue.commit("separate-key-03", serializeEvent(live), live)).status, "created");
  const run = await createPostgresForwarder({ queue: productionQueue, sink, environment: "production" }).runOnce({ includeInspect: true });
  assert.deepEqual([run.ok, run.received, run.delivered, run.queueStats.deliveredCount], [true, 1, 1, 1]);
  assert.equal(calls, 1);
  assert.deepEqual(pg.rows.map(row => [row.environment, row.delivery_state, row.delivery_count]), [["test", "pending", 0], ["production", "delivered", 1]]);
});

test("the SQL keeps the table private, and refuses the public schema and role", () => {
  const schema = "marque_analytics";
  const ddl = createPostgresSchemaSql({ schema });
  const grants = createPostgresGrantsSql({ schema, ingressRole: "marque_ingress", workerRole: "marque_worker" });
  assert.ok(ddl.includes('CREATE SCHEMA IF NOT EXISTS "marque_analytics";'));
  assert.ok(ddl.includes('CREATE TABLE IF NOT EXISTS "marque_analytics"."events" ('));
  for (const sql of [ddl, grants]) {
    assert.ok(sql.includes('REVOKE ALL ON SCHEMA "marque_analytics" FROM PUBLIC;'));
    assert.ok(sql.includes('REVOKE ALL ON TABLE "marque_analytics"."events" FROM PUBLIC;'));
    assert.doesNotMatch(sql, /"public"|GRANT[^;]*\bTO "?(?:PUBLIC|anon|authenticated)\b/i);
  }
  const granted = role => [...grants.matchAll(/^GRANT ([^;]+) TO "(\w+)";$/gm)].filter(match => match[2] === role).map(match => match[1]);
  assert.equal(granted("marque_ingress").length, 3);
  assert.ok(granted("marque_ingress").includes('SELECT (id, idempotency_key, payload_sha256) ON TABLE "marque_analytics"."events"'));
  assert.equal(granted("marque_worker").length, 3);
  assert.doesNotMatch(granted("marque_worker").join("\n"), /INSERT|DELETE|ALL/);

  for (const create of [createPostgresSchemaSql, createPostgresGrantsSql]) assert.throws(() => create({ schema: "public" }), /schema must not be "public"/);
  for (const role of ["ingressRole", "workerRole"]) assert.throws(() => createPostgresGrantsSql({ schema, [role]: "public" }), /must be a private role/);
});

test("the Node ingress stores what createHttpSink sends over loopback HTTP", TIMEOUT, async t => {
  const pg = createFakePostgres();
  const server = createServer(createNodeIngressHandler(ingressOptions(createQueue(pg))));
  await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const url = `http://127.0.0.1:${server.address().port}${COLLECTOR_PATH}`;
  const echoed = [];
  const routes = {};
  const { original } = guardFetch(t, routes);
  routes[url] = async request => {
    const response = await original(request);
    echoed.push(response.headers.get("idempotency-key"));
    return response;
  };

  const event = testEvent();
  const key = "loopback-key-0001";
  const sink = createHttpSink({ url, token: INGRESS_TOKEN, allowLoopbackHttp: true, maxRetries: 0 });
  for (const expected of [201, 200]) { // stored, then recognized as a repeat
    const { ok, reason, status } = await sink(event, { idempotencyKey: key });
    assert.deepEqual({ ok, reason, status }, { ok: true, reason: "ack", status: expected });
  }
  assert.deepEqual(echoed, [key, key]);
  assert.deepEqual(pg.rows.map(row => [row.idempotency_key, row.canonical_event]), [[key, serializeEvent(event)]]);
  await nextTurn(); // node:test fails a test with an unhandled rejection
});
