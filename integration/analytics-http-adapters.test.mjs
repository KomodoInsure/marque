// The HTTP event sink behind every adapter, over real loopback HTTP to a collector that follows
// the contract in analytics/README.md. Each reader visit is stored once, the response never
// changes or waits for the collector, and nothing private leaves with an event.
//
// analytics/http.test.mjs covers the sink on its own. Only loopback is used: guardFetch() refuses
// every other host.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { createHandler as createAws } from "../adapters/aws/handler.mjs";
import { createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { createWorker } from "../adapters/cloudflare/index.mjs";
import { createHandleRequest as createStatic } from "../adapters/static/index.mjs";
import { createHandleRequest as createVercelHandler, createMiddleware, MIDDLEWARE_NEXT_HEADER } from "../adapters/vercel/index.mjs";
import * as http from "../analytics/http.mjs";
import * as analyticsIndex from "../analytics/index.mjs";
import { createNodeIngressHandler } from "../analytics/ingress.mjs";
import { INTERNAL_SUBREQUEST_HEADERS, READER_FAMILIES, validateEvent } from "../analytics/schema.mjs";
import { aggregateStream } from "../cli/report.mjs";
import { optimize } from "../core/index.mjs";
import { BROWSER_UA, READER_UA } from "./demo.mjs";
import { ENROLLED_PATHS, fetchOrigin, ORIGIN_URL } from "./site/origin.mjs";

const { createHttpSink } = http;
const TIMEOUT = { timeout: 30_000 };
const TOKEN = "loopback-ingest-token-4f1d";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const readerUA = family => `${family}/1.0`;

// --- Adapters --------------------------------------------------------------------

// `hasWaitUntil`: the platform can keep a delivery alive after the response. `measured`: events
// carry HTML byte counts, which pages built ahead of time do not have.
const ADAPTERS = {
  cloudflare: { label: "cloudflare", hasWaitUntil: true, measured: true },
  "vercel handler": { label: "vercel", hasWaitUntil: true, measured: true },
  "vercel middleware": { label: "vercel", hasWaitUntil: true, measured: true },
  aws: { label: "aws", hasWaitUntil: false, measured: true },
  static: { label: "static", hasWaitUntil: false, measured: false },
};
const NAMES = Object.keys(ADAPTERS);
const WAITING = NAMES.filter(name => ADAPTERS[name].hasWaitUntil);

/** Like Workers' ctx and Vercel's context: waitUntil fails when it is called without its receiver. */
class PlatformContext {
  #waitUntil;
  constructor(waitUntil) { this.#waitUntil = waitUntil; }
  waitUntil(promise) { return this.#waitUntil(promise); }
}

const web = handle => async ({ headers, search = "" }) => {
  const response = await handle(new Request(`${ORIGIN_URL}/pricing${search}`, { headers }));
  return { status: response.status, headers: [...response.headers].sort(), body: Buffer.from(await response.arrayBuffer()) };
};

/** Every adapter entrypoint. Each sends one /pricing visit and resolves to the complete response. */
async function buildAdapters(analytics, waitUntil = () => {}, extra = {}) {
  const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics, ...extra };
  const context = new PlatformContext(waitUntil);
  const worker = createWorker(options);
  const middleware = createMiddleware({
    paths: ENROLLED_PATHS,
    analytics,
    loadPage: async path => (await fetchOrigin(new Request(ORIGIN_URL + path))).text(),
  });
  const aws = createAws({
    originBaseUrl: ORIGIN_URL,
    paths: ENROLLED_PATHS,
    fetch: (url, init) => fetchOrigin(new Request(url, init)),
    analytics,
    ...extra,
  });
  return {
    cloudflare: web(request => worker.fetch(request, {}, context)),
    "vercel handler": web(createVercelHandler({ ...options, waitUntil })),
    "vercel middleware": web(async request => {
      const response = await middleware(request, context);
      return response.headers.get(MIDDLEWARE_NEXT_HEADER) ? fetchOrigin(request) : response; // on to the static file
    }),
    aws: ({ headers, search = "" }) => aws(createOacSignedEvent({ rawPath: "/pricing", rawQueryString: search.slice(1), headers })),
    static: web(await createStatic({ ...options, origin: ORIGIN_URL })),
  };
}

const visitor = (userAgent, headers = {}, search) => ({ headers: { "user-agent": userAgent, ...headers }, search });
const statusOf = response => response.status ?? response.statusCode;
const bodyOf = response => (Buffer.isBuffer(response.body) ? response.body : Buffer.from(response.body, response.isBase64Encoded ? "base64" : "utf8"));

let baselineWork = 0; // counted, because an adapter may catch an error thrown by waitUntil
const baseline = await buildAdapters(undefined, () => { baselineWork++; });
const originHtml = Buffer.from(await (await fetchOrigin(new Request(`${ORIGIN_URL}/pricing`))).arrayBuffer());

/** Send one visit and expect exactly the bytes, status and headers served with analytics off. */
async function visitUnchanged(adapters, name, visit) {
  const expected = await baseline[name](visit);
  assert.equal(baselineWork, 0, `${name} registers no work with analytics off`);
  const actual = await adapters[name](visit);
  assert.deepEqual(actual, expected, `${name} ${JSON.stringify(visit)}`);
  return actual;
}

// --- Loopback collector ------------------------------------------------------------

async function listen(t, onRequest) {
  const server = createServer(onRequest);
  await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
  const close = () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  });
  t.after(close);
  return { server, close, url: `http://127.0.0.1:${server.address().port}/v1/events` };
}

/**
 * A collector that stores each event once per Idempotency-Key and echoes the key. `respond` can
 * answer a request itself, by returning true; `attempt` counts the requests with the same key.
 */
async function startCollector(t, respond = () => false) {
  const requests = [];
  const stored = new Map(); // Idempotency-Key to JSON line
  const { url, close } = await listen(t, async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      return undefined; // the sink timed out while sending
    }
    const body = Buffer.concat(chunks).toString("utf8");
    const key = req.headers["idempotency-key"];
    const attempt = requests.filter(request => request.key === key).length + 1;
    requests.push({ key, body, headers: req.headers });

    const reply = (status, headers = { "Idempotency-Key": key }) => res.writeHead(status, headers).end();
    if (req.method !== "POST" || req.url !== "/v1/events") return reply(404, {});
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(401, {});
    if (!/^application\/json\b/.test(req.headers["content-type"]) || !UUID.test(key)) return reply(400, {});
    const store = () => {
      const isNew = !stored.has(key);
      if (isNew) stored.set(key, `${body}\n`);
      return isNew;
    };
    if (await respond({ attempt, key, reply, store })) return undefined;
    return reply(store() ? 201 : 200);
  });
  return {
    url,
    close,
    requests,
    stored,
    events: () => [...stored.values()].map(line => JSON.parse(line)),
    report: options => aggregateStream([[...stored.values()].join("")], options),
  };
}

/** The real sink on a loopback collector, plus the diagnostic of every finished delivery. */
function loopbackSink(url, options) {
  const results = [];
  const sink = createHttpSink({
    url, token: TOKEN, allowLoopbackHttp: true, baseDelayMs: 1, maxDelayMs: 1, onResult: result => { results.push(result); }, ...options,
  });
  return { sink, results };
}

/** Wait for `done()`. The test's own timeout is the limit. */
async function until(done) {
  while (!done()) await delay(2);
}

const outcome = ({ reason, status, attempts }) => [reason, status, attempts];

// --- Guards ----------------------------------------------------------------------

/** Refuse every fetch that is not to loopback, and fail the test if one was tried. */
function guardFetch(t) {
  const original = globalThis.fetch;
  const refused = [];
  globalThis.fetch = (input, init) => {
    const url = new URL(input?.url ?? input);
    if (url.hostname === "127.0.0.1") return original(input, init);
    refused.push(url.href);
    throw new Error("only loopback is allowed");
  };
  t.after(() => {
    globalThis.fetch = original;
    assert.deepEqual(refused, [], "no network calls beyond loopback");
  });
}

/** Returns a check that no promise rejection has gone unhandled. */
function watchRejections(t) {
  const unhandled = [];
  const listener = reason => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  return async () => {
    await nextTurn();
    await nextTurn();
    assert.deepEqual(unhandled, [], "no unhandled rejections");
  };
}

// --- Delivery ----------------------------------------------------------------------

test("each reader visit is stored once from every adapter, and marque report reads them all", TIMEOUT, async t => {
  guardFetch(t);
  const assertNoRejections = watchRejections(t);
  const collector = await startCollector(t);
  const visits = NAMES.length * READER_FAMILIES.length;

  for (const environment of ["production", "test"]) {
    const { sink, results } = loopbackSink(collector.url);
    const pending = [];
    const adapters = await buildAdapters({ sink, environment }, promise => { pending.push(promise); });
    assert.equal(results.length + pending.length, 0, "build-time reads are not visits");

    const expected = [];
    const before = collector.stored.size;
    for (const name of NAMES) {
      const { label, hasWaitUntil, measured } = ADAPTERS[name];
      for (const reader of READER_FAMILIES) {
        const body = bodyOf(await visitUnchanged(adapters, name, visitor(readerUA(reader))));
        assert.ok(body.length < originHtml.length, `${name} serves ${reader} the compact page`);
        expected.push({
          schema: "marque.response.v1", environment, adapter: label, page: "/pricing", reader, result: "compact",
          reason: measured ? "optimized" : "prebuilt",
          htmlBytesBefore: measured ? originHtml.length : null,
          htmlBytesAfter: measured ? body.length : null, // exactly what the reader got, decoded
        });
        if (hasWaitUntil) {
          // The promise given to the platform covers the whole delivery, so nothing else is awaited.
          await Promise.all(pending.splice(0));
          assert.equal(results.length, expected.length, `${name}: waitUntil settles after the delivery`);
        } else {
          // Lambda and a Node server have no waitUntil, and the adapter does not wait either.
          await until(() => results.length === expected.length);
        }
      }

      // Not visits: a browser, and a request an adapter made to itself.
      await visitUnchanged(adapters, name, visitor(BROWSER_UA));
      for (const header of INTERNAL_SUBREQUEST_HEADERS) await visitUnchanged(adapters, name, visitor(READER_UA, { [header]: "1" }));
    }
    await assertNoRejections();

    assert.equal(pending.length, 0, "browsers and internal requests register no work");
    assert.equal(collector.requests.length, collector.stored.size, "one request per event");
    assert.deepEqual(results.map(outcome), expected.map(() => ["ack", 201, 1]));
    const events = collector.events().slice(before);
    for (const event of events) assert.deepEqual(validateEvent(event), { ok: true });
    assert.deepEqual(events.map(({ ts, ...event }) => event), expected);
  }

  for (const environment of ["production", "test"]) {
    const { input, totals, byPage, byFamily } = await collector.report({ environment });
    assert.deepEqual([input.validEvents, input.invalidLines, input.excludedByEnvironment], [2 * visits, 0, visits], environment);
    assert.deepEqual([totals.requests, totals.compact, totals.compactShare], [visits, visits, 1]);
    assert.deepEqual([totals.bytes.measured, totals.bytes.unmeasured], [visits - READER_FAMILIES.length, READER_FAMILIES.length]);
    assert.deepEqual(byPage.map(row => [row.page, row.compact]), [["/pricing", visits]]);
    assert.deepEqual(byFamily.map(row => [row.family, row.compact]).sort(), READER_FAMILIES.map(family => [family, NAMES.length]).sort());
  }
  assert.deepEqual(await collector.report(), await collector.report({ environment: "production" }), "production is the default");
});

test("the sink fans out next to callbacks that change their event or throw", TIMEOUT, async t => {
  guardFetch(t);
  const assertNoRejections = watchRejections(t);
  const collector = await startCollector(t);
  const { sink, results } = loopbackSink(collector.url);
  const received = [];
  const vandal = event => {
    for (const field of Object.keys(event)) event[field] = "changed";
    throw new Error("callback failure");
  };
  const adapters = await buildAdapters({ sinks: [vandal, sink, event => { received.push(event); }, vandal] });
  for (const name of NAMES) {
    await visitUnchanged(adapters, name, visitor(READER_UA));
    await until(() => results.length === received.length);
  }
  await assertNoRejections();

  assert.deepEqual(received.map(event => event.adapter), NAMES.map(name => ADAPTERS[name].label));
  assert.deepEqual(collector.events(), received, "both destinations got the same untouched events");
});

// --- waitUntil ---------------------------------------------------------------------

test("the response is served before the collector answers, and waitUntil holds the delivery", TIMEOUT, async t => {
  guardFetch(t);
  const assertNoRejections = watchRejections(t);
  for (const name of WAITING) {
    let open;
    const gate = new Promise(resolve => { open = resolve; });
    const collector = await startCollector(t, async () => { await gate; return false; });
    const { sink, results } = loopbackSink(collector.url, { timeoutMs: 20_000, maxTotalMs: 20_000 });
    const pending = [];
    const adapters = await buildAdapters({ sink }, promise => { pending.push(promise); });

    const response = await visitUnchanged(adapters, name, visitor(READER_UA)); // resolves while the gate is shut
    assert.equal(statusOf(response), 200, name);
    assert.ok(bodyOf(response).length < originHtml.length, name);
    assert.equal(pending.length, 1, `${name} registers one promise`);

    await until(() => collector.requests.length === 1);
    let settled = false;
    pending[0].then(() => { settled = true; });
    await nextTurn();
    assert.deepEqual([settled, results.length, collector.stored.size], [false, 0, 0], `${name} is still delivering`);

    open();
    await pending[0];
    assert.deepEqual(results.map(outcome), [["ack", 201, 1]], name);
    assert.equal(collector.stored.size, 1, name);
  }
  await assertNoRejections();
});

test("a waitUntil that throws or rejects breaks neither serving nor delivery", TIMEOUT, async t => {
  guardFetch(t);
  const assertNoRejections = watchRejections(t);
  const collector = await startCollector(t);
  const failures = {
    throws: () => { throw new Error("waitUntil after the request ended"); },
    rejects: () => Promise.reject(new Error("waitUntil rejected")),
  };
  for (const [kind, fail] of Object.entries(failures)) {
    const { sink, results } = loopbackSink(collector.url);
    let calls = 0;
    const adapters = await buildAdapters({ sink }, promise => { calls++; return fail(promise); });
    for (const name of WAITING) await visitUnchanged(adapters, name, visitor(READER_UA));
    assert.equal(calls, WAITING.length, `${kind}: every adapter called waitUntil`);
    await until(() => results.length === WAITING.length);
    assert.deepEqual(results.map(outcome), WAITING.map(() => ["ack", 201, 1]), kind);
  }
  await assertNoRejections();
  assert.equal(collector.stored.size, 2 * WAITING.length);
});

// --- Retries -----------------------------------------------------------------------

test("retries reuse the Idempotency-Key, so each visit is stored once", TIMEOUT, async t => {
  guardFetch(t);
  const assertNoRejections = watchRejections(t);
  const firstAttempts = {
    "503 before storing": ({ reply }) => reply(503, {}),
    "stored, then 500 instead of the ACK": ({ reply, store }) => { store(); reply(500, {}); },
  };
  for (const [kind, failFirst] of Object.entries(firstAttempts)) {
    const collector = await startCollector(t, context => {
      if (context.attempt === 1) failFirst(context);
      else {
        context.store();
        context.reply(204);
      }
      return true;
    });
    const { sink, results } = loopbackSink(collector.url);
    // On a fixed clock, two visits by the same reader are byte-identical events. Both must survive.
    const adapters = await buildAdapters({ sink, now: () => "2026-12-01T09:00:00Z" });
    for (const name of NAMES) {
      await visitUnchanged(adapters, name, visitor(READER_UA));
      await visitUnchanged(adapters, name, visitor(READER_UA));
    }
    const visits = 2 * NAMES.length;
    await until(() => results.length === visits);

    assert.deepEqual(results.map(outcome), results.map(() => ["ack", 204, 2]), kind);
    assert.equal(collector.requests.length, 2 * visits, kind);
    assert.deepEqual(new Set(collector.requests.map(request => request.key)), new Set(results.map(result => result.idempotencyKey)));
    for (const { key, body } of collector.requests) assert.equal(`${body}\n`, collector.stored.get(key), `${kind}: a retry sends the same bytes`);
    assert.equal(collector.stored.size, visits, kind);
    // Both Vercel entrypoints report as "vercel", so only the key tells most of these events apart.
    assert.equal(new Set(collector.stored.values()).size, new Set(NAMES.map(name => ADAPTERS[name].label)).size, kind);
    assert.equal((await collector.report()).totals.requests, visits, kind);
  }
  await assertNoRejections();
});

test("base and extended events from the adapters reach the ingress's store whole, through a lost commit and a lost ACK", TIMEOUT, async t => {
  guardFetch(t);
  const assertNoRejections = watchRejections(t);
  const lines = new Map(); // Idempotency-Key to canonical line
  const commits = [];
  const logs = [];
  const store = {
    async commit(key, line, event) {
      commits.push([key, line, JSON.stringify(event)]);
      const attempt = commits.filter(([other]) => other === key).length;
      if (attempt === 1) return { status: "failed", reason: "db_unavailable" };
      const isNew = !lines.has(key);
      if (isNew) lines.set(key, line);
      if (attempt === 2) throw new Error(`connection lost ${TOKEN}`); // stored, but not confirmed
      return { status: isNew ? "created" : lines.get(key) === line ? "duplicate" : "conflict" };
    },
  };
  const ingress = createNodeIngressHandler({
    store, token: TOKEN, allowedEnvironments: ["production"], allowedAdapters: ["cloudflare", "vercel", "aws", "static"], allowedPages: ENROLLED_PATHS,
    onLog: entry => { logs.push(entry); },
  });
  const { url } = await listen(t, ingress);
  const { sink, results } = loopbackSink(url);
  const received = [];
  const onEvent = event => { received.push(JSON.stringify(event)); };
  const off = await buildAdapters({ sink, onEvent });
  const on = await buildAdapters({ sink, onEvent }, undefined, { metrics: true });
  for (const name of NAMES) {
    for (const adapters of [off, on]) {
      await visitUnchanged(adapters, name, visitor(READER_UA));
      await visitUnchanged(adapters, name, visitor(READER_UA, {}, "?plan=viewer-query-c4f8")); // a bypass
    }
  }
  await until(() => results.length === received.length);
  await assertNoRejections();

  assert.equal(received.length, 4 * NAMES.length);
  assert.deepEqual(results.map(outcome), received.map(() => ["ack", 200, 3]));
  assert.deepEqual([...lines.values()].sort(), [...received].sort(), "stored exactly as the adapters recorded them");
  for (const [key, line, event] of commits) assert.deepEqual([line, event], [lines.get(key), lines.get(key)], "every attempt has the same bytes");

  const events = [...lines.values()].map(line => JSON.parse(line));
  for (const event of events) assert.deepEqual(validateEvent(event), { ok: true });
  for (const adapter of ["cloudflare", "aws", "static"]) {
    const mine = events.filter(event => event.adapter === adapter);
    assert.deepEqual([mine.length, mine.filter(event => event.metrics).length], [4, 2], adapter);
    const served = mine.find(event => event.metrics && event.result === "compact");
    assert.equal(served.metrics.format, "html", adapter);
    assert.ok(Number.isSafeInteger(served.metrics.processingUs), adapter);
  }
  const { input } = await aggregateStream([[...lines.values()].map(line => `${line}\n`).join("")]);
  assert.deepEqual([input.validEvents, input.invalidLines], [received.length, 0]);
  for (const secret of [TOKEN, "viewer-query-c4f8", "/pricing"]) assert.ok(!JSON.stringify([logs, results]).includes(secret), secret);
  assert.ok(![...lines.values()].join("").includes("viewer-query-c4f8"));
});

// --- Failures ----------------------------------------------------------------------

test("a failing collector changes no response, and nothing private leaves with an event", TIMEOUT, async t => {
  guardFetch(t);
  const assertNoRejections = watchRejections(t);
  const logged = ["log", "info", "warn", "error", "debug"].map(method => t.mock.method(console, method, () => {}));

  // The redirect target records anything that reaches it, down to a bare connection.
  const redirectTarget = await listen(t, (req, res) => { res.writeHead(200, { "Idempotency-Key": req.headers["idempotency-key"] ?? "" }).end(); });
  let redirected = 0;
  redirectTarget.server.on("connection", () => { redirected++; });

  const answer = (status, headers) => ({ reply }) => { reply(status, headers); return true; };
  const cases = {
    "401": { respond: answer(401, {}), expected: ["auth_failed", 401, 1] },
    "403": { respond: answer(403, {}), expected: ["auth_failed", 403, 1] },
    "200 without the key": { respond: answer(200, {}), expected: ["unconfirmed_ack", 200, 1] },
    "200 with another key": { respond: answer(200, { "Idempotency-Key": "00000000-0000-4000-8000-000000000000" }), expected: ["unconfirmed_ack", 200, 1] },
    "302": { respond: answer(302, { Location: redirectTarget.url }), expected: ["redirect_not_allowed", 302, 1] },
    refused: { respond: () => false, closed: true, expected: ["network_error", null, 3] },
    hanging: { respond: () => true, sink: { timeoutMs: 200, maxTotalMs: 500, maxRetries: 5 } },
  };

  const viewer = {
    cookie: "session=viewer-cookie-81c2",
    authorization: "Bearer viewer-credential-77aa",
    referer: "https://kestrel.example/quote?ref=viewer-referer-19d0",
    "x-forwarded-for": "198.51.100.77",
  };
  const { cookie, authorization, ...harmless } = viewer;
  const visits = [
    visitor(`${READER_UA} (viewer-agent-5e3b)`, harmless), // still served the compact page
    visitor(READER_UA, viewer),
    visitor(READER_UA, {}, "?email=viewer-query-c4f8"),
  ];
  const viewerSecrets = [
    "viewer-cookie-81c2", "viewer-credential-77aa", "viewer-referer-19d0", "198.51.100.77", "viewer-agent-5e3b", "viewer-query-c4f8",
    "$49/seat/mo", "<html", // the page itself
  ];
  assert.ok(originHtml.includes("$49/seat/mo") && originHtml.includes("<html"));

  for (const [kind, { respond, closed, sink: options, expected }] of Object.entries(cases)) {
    const collector = await startCollector(t, respond);
    if (closed) await collector.close();
    const { sink, results } = loopbackSink(collector.url, options);
    const events = [];
    const pending = [];
    const adapters = await buildAdapters({ sink, onEvent: event => { events.push(event); } }, promise => { pending.push(promise); });
    for (const name of NAMES) {
      await visitUnchanged(adapters, name, visits[0]);
      if (kind === "hanging") assert.ok(results.length < events.length, `${name} does not wait for the delivery`);
      for (const visit of visits.slice(1)) await visitUnchanged(adapters, name, visit);
    }
    await Promise.all(pending); // settles even when the collector never answers
    await until(() => results.length === events.length);

    // Every adapter really tried, and served the compact page while its delivery failed.
    const compact = events.filter(event => event.result === "compact").map(event => event.adapter);
    assert.deepEqual(compact, NAMES.map(name => ADAPTERS[name].label), kind);
    assert.ok(results.every(result => result.ok === false), kind);
    assert.equal(collector.stored.size, 0, kind);
    if (kind === "hanging") {
      // How many attempts fit in the budget depends on the machine. The limits are generous for the same reason.
      for (const { reason, durationMs } of results) assert.ok(reason === "timeout" && durationMs < 5_000, `${reason} after ${durationMs} ms`);
      assert.ok(collector.requests.length > 0, "the collector was really reached");
    } else {
      assert.deepEqual(results.map(outcome), events.map(() => expected), kind);
      assert.equal(collector.requests.length, closed ? 0 : events.length * expected[2], kind);
    }

    const diagnostics = JSON.stringify(results);
    for (const secret of [...viewerSecrets, TOKEN, collector.url, new URL(collector.url).host]) {
      assert.ok(!diagnostics.includes(secret), `${kind}: a diagnostic holds ${secret}`);
    }
    for (const { body, headers } of collector.requests) {
      assert.ok(validateEvent(JSON.parse(body)).ok, kind);
      assert.ok(!body.includes(TOKEN), `${kind}: a payload holds the token`);
      const sent = body + JSON.stringify(headers);
      for (const secret of viewerSecrets) assert.ok(!sent.includes(secret), `${kind}: a request holds ${secret}`);
    }
  }
  await assertNoRejections();
  assert.equal(redirected, 0, "a redirect target is never contacted, so it never sees the token");
  assert.deepEqual(logged.flatMap(method => method.mock.calls.map(call => call.arguments)), [], "a failed delivery logs nothing by itself");
});

// --- Opt-in ------------------------------------------------------------------------

/** Every file reachable from `url` through relative imports, static or dynamic. */
function importGraph(url, seen = new Set()) {
  if (seen.has(url.href)) return seen;
  seen.add(url.href);
  const code = readFileSync(url, "utf8").replace(/^\s*(?:\/\/|\/?\*).*$/gm, ""); // without comment lines
  for (const [, spec] of code.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
    importGraph(new URL(spec, url), seen);
  }
  return seen;
}

test("the HTTP sink is opt-in: no default entrypoint loads it, and it composes into a collector", TIMEOUT, async t => {
  assert.equal(typeof http.createHttpSink, "function");
  assert.equal("createHttpSink" in analyticsIndex, false);
  const sinkModule = new URL("../analytics/http.mjs", import.meta.url).href;
  for (const entry of [
    "core/index.mjs", "analytics/index.mjs", "adapters/aws/handler.mjs", "adapters/cloudflare/index.mjs", "adapters/static/index.mjs", "adapters/vercel/index.mjs",
  ]) {
    const graph = importGraph(new URL(`../${entry}`, import.meta.url));
    assert.ok(entry.startsWith("core/") || graph.has(new URL("../analytics/index.mjs", import.meta.url).href), `${entry}: the walk follows imports`);
    assert.ok(!graph.has(sinkModule), `${entry} loads analytics/http.mjs`);
  }

  // Your own handler, as in analytics/README.md.
  guardFetch(t);
  const collector = await startCollector(t);
  const { sink, results } = loopbackSink(collector.url);
  const analytics = analyticsIndex.createAnalyticsCollector({ sink, paths: ENROLLED_PATHS, pageAliases: { "/pricing": "pricing" } });
  assert.equal(analytics.enabled, true);
  const request = new Request(`${ORIGIN_URL}/pricing`, { headers: { "user-agent": READER_UA } });
  const pending = [];
  const tracker = analytics.startRequest(request, { waitUntil: promise => { pending.push(promise); } });
  const response = await optimize(request, await fetchOrigin(request), ENROLLED_PATHS, { onDecision: tracker.observeDecision });
  const event = tracker.recordResponse(response);
  await Promise.all(pending);
  assert.deepEqual(results.map(outcome), [["ack", 201, 1]]);
  assert.deepEqual([event.adapter, event.page, event.result], ["custom", "pricing", "compact"]);
  assert.deepEqual(collector.events(), [event]);
});
