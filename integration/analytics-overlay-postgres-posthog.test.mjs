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
import { createHttpSink } from "../analytics/http.mjs";
import { createAnalyticsIngressHandler, createNodeIngressHandler } from "../analytics/ingress.mjs";
import { createPostgresForwarder, createPostgresGrantsSql, createPostgresQueue, createPostgresSchemaSql } from "../analytics/postgres.mjs";
import { createPostHogSink, derivePostHogEventUuid } from "../analytics/posthog.mjs";
import { createEvent, serializeEvent } from "../analytics/schema.mjs";
import { aggregateStream } from "../cli/report.mjs";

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
      .replaceAll(" AND ", " && ").replaceAll(" OR ", " || ").replaceAll(" = ", " === ")
      .replace(/'[^']*'|\b[a-z][a-z0-9_]*\b/g, token => {
        if (token.startsWith("'")) return token;
        assert.ok(COLUMNS.has(token), `the table has no column ${token}`);
        return `R.${token}`;
      });
    return new Function("R", "P", "NOW", "NULL", `return (${js});`)(row, params, Date.now(), null);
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

/** Overlay a small `vercel build` output and load the emitted function from a copy outside it. */
async function deployPreview(t) {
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

function assertCompact({ response, body }) {
  const headers = ["x-middleware-next", "cache-control", "vary", "x-site-header"].map(name => response.headers.get(name));
  assert.deepEqual([response.status, ...headers], [200, null, "private, no-store", "User-Agent", "kept"]);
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
