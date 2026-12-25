import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { inspect } from "node:util";
import * as posthog from "./posthog.mjs";
import { isValidIdempotencyKey } from "./http.mjs";
import { createAnalyticsCollector } from "./index.mjs";
import {
  classifyDeliveryOutcome, createQueueDeliverer, createQueueEnvelope, createQueueSink, createQueueWorker, serializeQueueEnvelope,
} from "./queue.mjs";
import { ACTION_EVENT_SCHEMA, AGENT_FAMILIES, READER_FAMILIES, createActionEvent } from "./schema.mjs";

const {
  POSTHOG_EVENTS, POSTHOG_HOSTS, POSTHOG_SINK_DEFAULTS, WORKER_HEALTH_SCHEMA, WORKER_HEALTH_STATUSES,
  createPostHogSink, createWorkerHealthSnapshot, derivePostHogEventUuid, isValidPostHogHost, isValidPostHogProjectToken,
  isValidSiteId, toPostHogEvent, toPostHogWorkerHealthEvent,
} = posthog;

const HOST = "https://capture.example";
const TOKEN = "phc_project_token_1";
const SITE = "example.com";
const KEY = "5b0c4c52-6a0e-4c0e-9c61-0d8f7f1f2a11";
const NAMESPACE = "7d8e5f1a-4c3b-4a92-9e6d-2b1c8f4a7e30";
const START = Date.UTC(2026, 11, 21, 17, 51, 16);
const MINUTE = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIAGNOSTIC_KEYS = [
  "ok", "outcome", "reason", "status", "attempts", "retries", "retryable", "durationMs", "idempotencyKey", "eventUuid", "retryAfterMs",
];
const SKIPPED = {
  ok: true, outcome: "skipped", reason: "health_rate_limited", status: null, attempts: 0, retries: 0, retryable: false,
  durationMs: 0, idempotencyKey: null, eventUuid: null, retryAfterMs: null,
};

const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});

/** An event with the optional `metrics` extension. */
const extended = (metrics = {}, overrides = {}) => event({
  ...overrides,
  metrics: {
    schema: "marque.metrics.v1", format: "html", processingUs: 1234, region: "us-east-1",
    compression: "br", compressedBytesBefore: 1800, compressedBytesAfter: 700, ...metrics,
  },
});
/** The closed `agent` object. By default, one that only a User-Agent named. */
const agentOf = (overrides = {}) => ({
  schema: "marque.agent.v1", family: "Claude-User", kind: "reader", verification: "claimed", prefersMarkdown: false, ...overrides,
});
/** Nothing usable: core gives this for conflicting signals. */
const UNKNOWN_AGENT = { family: null, kind: "unknown", verification: "unknown" };

/** A marque.agent_observation.v1 event. */
const observation = (overrides = {}) => ({
  schema: "marque.agent_observation.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "vercel", page: "/pricing",
  agent: agentOf({ family: "OAI-SearchBot", kind: "search" }), result: "original", reason: "crawler_not_eligible", format: null,
  htmlBytesBefore: null, htmlBytesAfter: null, ...overrides,
});

/** A marque.action.v1 event. By default, one that needs neither a format nor an outcome. */
const actionEvent = (overrides = {}) => ({
  schema: "marque.action.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "aws", page: "/pricing",
  action: "check_stock", stage: "invocation", reader: null, format: null, outcome: null, ...overrides,
});
const UNCOMPRESSED = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const boom = () => { throw new Error("boom"); };
const never = () => new Promise(() => {});

const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers });
const text = (body, status = 200, headers = {}) => () => new Response(body, { status, headers });
const ok = json({ status: "Ok" });
const fail = (status, headers) => text("no", status, headers);

/** A fetch that never answers, and rejects when aborted like the real one. */
const hang = init => new Promise((_, reject) => {
  init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
});

/** A 200 whose body starts and then stalls. `state.cancelled` says whether it was released. */
const stall = (state, status = 200) => () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode('{"status":')); },
  cancel() { state.cancelled = true; },
}), { status });

/** A sink on a fake clock. `script` holds one `init => Response | Promise` per attempt, and its last entry repeats. */
function setup(script = ok, options = {}) {
  const state = { calls: [], sleeps: [], results: [], clock: START };
  const steps = [script].flat();
  const sink = createPostHogSink({
    host: HOST,
    token: TOKEN,
    siteId: SITE,
    now: () => state.clock,
    sleep: async ms => { state.sleeps.push(ms); state.clock += ms; },
    random: () => 1,
    fetch: async (url, init) => {
      state.calls.push({ url, init, body: JSON.parse(init.body) });
      return steps[Math.min(state.calls.length, steps.length) - 1](init);
    },
    onResult: diagnostic => { state.results.push(diagnostic); },
    ...options,
  });
  return Object.assign(state, { sink });
}

const pick = ({ ok: delivered, reason, status, attempts, retryable }) => [delivered, reason, status, attempts, retryable];
const action = diagnostic => classifyDeliveryOutcome(diagnostic, diagnostic.idempotencyKey).action;

/** Run `fn`, let rejections surface, and assert none went unhandled. */
async function withoutUnhandledRejections(fn) {
  const seen = [];
  const listener = reason => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await fn();
    await tick();
    await tick();
  } finally {
    process.off("unhandledRejection", listener);
  }
  assert.deepEqual(seen, []);
}

// --- Portability ---------------------------------------------------------------

test("the module exports only its public API, and imports only the HTTP helpers and the schema, on Web APIs", () => {
  assert.deepEqual(Object.keys(posthog).sort(), [
    "POSTHOG_EVENTS", "POSTHOG_HOSTS", "POSTHOG_SINK_DEFAULTS", "WORKER_HEALTH_SCHEMA", "WORKER_HEALTH_STATUSES",
    "createPostHogSink", "createWorkerHealthSnapshot", "derivePostHogEventUuid", "isValidPostHogHost", "isValidPostHogProjectToken",
    "isValidSiteId", "toPostHogEvent", "toPostHogWorkerHealthEvent",
  ]);
  const source = readFileSync(new URL("./posthog.mjs", import.meta.url), "utf8");
  assert.deepEqual([...source.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map(match => match[1]), ["./http.mjs", "./schema.mjs"]);
  for (const forbidden of ['"node:', "'node:", "process.", " Buffer", "(Buffer", "require(", "import(", "global.", "console."]) {
    assert.ok(!source.includes(forbidden), forbidden);
  }
});

test("constants and defaults are frozen", () => {
  assert.deepEqual(POSTHOG_HOSTS, { us: "https://us.i.posthog.com", eu: "https://eu.i.posthog.com" });
  assert.deepEqual(POSTHOG_EVENTS, {
    response: "marque_reader_response", agentObservation: "marque_agent_observation", action: "marque_action",
    workerHealth: "marque_worker_heartbeat",
  });
  assert.equal(WORKER_HEALTH_SCHEMA, "marque.worker_health.v1");
  assert.deepEqual(WORKER_HEALTH_STATUSES, ["ok", "degraded", "error"]);
  assert.deepEqual(POSTHOG_SINK_DEFAULTS, {
    timeoutMs: 3000, maxRetries: 2, maxTotalMs: 10000, baseDelayMs: 200, maxDelayMs: 2000,
    healthMinIntervalMs: 300000, healthIdleIntervalMs: 900000,
  });
  for (const value of [POSTHOG_HOSTS, POSTHOG_EVENTS, WORKER_HEALTH_STATUSES, POSTHOG_SINK_DEFAULTS]) assert.ok(Object.isFrozen(value));
});

// --- Validators ----------------------------------------------------------------

test("isValidSiteId accepts only lowercase site IDs", () => {
  for (const good of ["a", "0", "example.com", "docs.example-site.com", "my_site", "a".repeat(128)]) assert.equal(isValidSiteId(good), true, good);
  for (const bad of [
    "", "Example.com", "a b", " a", "a\n", "a/b", "a:b", "https://example.com", "example.com?x", "a..b", ".a", "a.", "-a", "a-", "_a",
    "é", "a".repeat(129), null, undefined, 7, ["a"], { toString: () => "a" },
  ]) assert.equal(isValidSiteId(bad), false, inspect(bad));
});

const BAD_HOSTS = [
  "", "s3cr3t", "//s3cr3t.example", "ftp://s3cr3t.example", "http://s3cr3t.example", "http://127.0.0.2/s3cr3t", "http://localhost.s3cr3t.example",
  "https://user:s3cr3t@host.example", "https://s3cr3t@host.example", "https://host.example/?s3cr3t", "https://host.example/s3cr3t?",
  "https://host.example/#s3cr3t", "https://host.example/s3cr3t#", " https://s3cr3t.example", "https://s3cr3t.example\n",
  "https:\\\\s3cr3t.example", "https://host.example/\ts3cr3t", "https://s3cr3t bad/",
];

test("isValidPostHogHost accepts https, and loopback http only when asked", () => {
  for (const good of [POSTHOG_HOSTS.us, POSTHOG_HOSTS.eu, `${HOST}/`, `${HOST}:8443/ingest//`, new URL(HOST)]) {
    assert.equal(isValidPostHogHost(good), true, String(good));
  }
  for (const loopback of ["http://127.0.0.1:8000", "http://localhost", "http://[::1]:8000/"]) {
    assert.equal(isValidPostHogHost(loopback, { allowLoopbackHttp: true }), true);
    for (const options of [undefined, null, {}, { allowLoopbackHttp: false }, { allowLoopbackHttp: 1 }]) {
      assert.equal(isValidPostHogHost(loopback, options), false);
    }
  }
  for (const bad of [...BAD_HOSTS, null, undefined, 7, {}, [HOST], { href: HOST }]) {
    for (const allowLoopbackHttp of [false, true]) assert.equal(isValidPostHogHost(bad, { allowLoopbackHttp }), false, inspect(bad));
  }
});

test("isValidPostHogProjectToken refuses personal API keys and unsafe text", () => {
  for (const good of [TOKEN, "x", "legacy-token", "a".repeat(4096)]) assert.equal(isValidPostHogProjectToken(good), true);
  for (const bad of ["phx_personal", "phx_", "", " ", "a b", "a\n", "é", "a".repeat(4097), null, 1, ["x"],
    JSON.stringify({ token: TOKEN }), JSON.stringify([TOKEN]), JSON.stringify(TOKEN)]) {
    assert.equal(isValidPostHogProjectToken(bad), false, inspect(bad).slice(0, 40));
  }
});

// --- UUIDs ---------------------------------------------------------------------

/** An independent UUIDv5, built on Node's SHA-1. */
function referenceUuidV5(namespace, name) {
  const bytes = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
}

test("a UUID key is passed through in lowercase", async () => {
  assert.equal(await derivePostHogEventUuid(KEY), KEY);
  assert.equal(await derivePostHogEventUuid(KEY.toUpperCase()), KEY);
});

test("any other key gives its RFC 4122 UUIDv5", async () => {
  // The reference reproduces the published vector for the DNS namespace, so agreeing with it is conforming.
  assert.equal(referenceUuidV5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "python.org"), "886313e1-3b8a-5372-9b90-0c9aee199e5d");
  const seen = new Set();
  // Every key length, which covers one, two and three SHA-1 blocks and both padding edges.
  for (let length = 8; length <= 128; length++) {
    for (const key of ["a".repeat(length), "Zz9._-".repeat(22).slice(0, length)]) {
      const uuid = await derivePostHogEventUuid(key);
      assert.equal(uuid, referenceUuidV5(NAMESPACE, key), key);
      assert.equal(await derivePostHogEventUuid(key), uuid);
      assert.match(uuid, UUID);
      assert.equal(uuid[14], "5");
      seen.add(uuid);
    }
  }
  assert.equal(seen.size, 121 * 2, "distinct keys give distinct UUIDs");
  // Pinned: a new value here would duplicate every event still waiting in a queue.
  assert.equal(await derivePostHogEventUuid("outbox-row-1"), "c67d3b6c-13d1-51d3-9b1c-e32775dffd82");
  // UUID-shaped, but with no valid version.
  assert.equal((await derivePostHogEventUuid("00000000-0000-0000-0000-000000000000"))[14], "5");
});

/** Run `fn` with another `crypto` global. */
async function withCrypto(value, fn) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value, configurable: true });
  try {
    await fn();
  } finally {
    Object.defineProperty(globalThis, "crypto", original);
  }
}

test("only a key that is not a UUID needs crypto.subtle", () => withoutUnhandledRejections(async () => {
  const digest = { digest: boom };
  for (const broken of [undefined, {}, { subtle: {} }, { subtle: digest }, { subtle: { digest: async () => boom() } }]) {
    await withCrypto(broken, async () => {
      assert.equal(await derivePostHogEventUuid(KEY.toUpperCase()), KEY);
      assert.equal(await derivePostHogEventUuid("outbox-row-1"), null);
      assert.equal(await toPostHogEvent(event(), mapOptions({ idempotencyKey: "outbox-row-1" })), null);

      const { sink, calls } = setup();
      const refused = await sink(event(), { idempotencyKey: "outbox-row-1" });
      assert.deepEqual(pick(refused), [false, "idempotency_key_unavailable", null, 0, false]);
      assert.deepEqual([refused.idempotencyKey, refused.eventUuid, action(refused)], ["outbox-row-1", null, "defer"]);
      assert.equal((await sink(event(), { idempotencyKey: KEY })).ok, true);
      assert.equal(calls.length, 1);
    });
  }
}));

test("the key contract is the one of the HTTP sink and the queue", async () => {
  for (const key of ["short", "abcdefgh", "a".repeat(128), "a".repeat(129), "has space1", "abcdefgh\n", "", null, undefined, 12345678, [KEY]]) {
    assert.equal((await derivePostHogEventUuid(key)) !== null, isValidIdempotencyKey(key), inspect(key));
  }
});

// --- Response events -----------------------------------------------------------

const mapOptions = (overrides = {}) => ({ siteId: SITE, idempotencyKey: KEY, ...overrides });

test("toPostHogEvent gives exactly the documented event", async () => {
  assert.deepEqual(await toPostHogEvent(event(), mapOptions()), {
    event: "marque_reader_response",
    distinct_id: "marque:v1:example.com:production:Claude-User",
    uuid: KEY,
    timestamp: "2026-12-21T17:51:16Z",
    properties: {
      $process_person_profile: false,
      $geoip_disable: true,
      $lib: "marque",
      marque_schema: "marque.response.v1",
      marque_site: "example.com",
      marque_environment: "production",
      marque_is_test: false,
      marque_adapter: "cloudflare",
      marque_page: "/pricing",
      marque_reader: "Claude-User",
      marque_result: "compact",
      marque_reason: "optimized",
      marque_is_compact: true,
      marque_is_original: false,
      marque_is_error: false,
      marque_bytes_measured: true,
      marque_html_bytes_before: 6412,
      marque_html_bytes_after: 2345,
      marque_html_bytes_saved: 4067,
    },
  });
});

test("events without an agent are sent byte for byte as before", async () => {
  const start = '{"event":"marque_reader_response","distinct_id":"marque:v1:example.com:production:Claude-User",' +
    `"uuid":"${KEY}","timestamp":"2026-12-21T17:51:16Z","properties":{"$process_person_profile":false,"$geoip_disable":true,"$lib":"marque",` +
    '"marque_schema":"marque.response.v1","marque_site":"example.com","marque_environment":"production","marque_is_test":false,' +
    '"marque_adapter":"cloudflare","marque_page":"/pricing","marque_reader":"Claude-User","marque_result":"compact","marque_reason":"optimized",' +
    '"marque_is_compact":true,"marque_is_original":false,"marque_is_error":false,"marque_bytes_measured":true,' +
    '"marque_html_bytes_before":6412,"marque_html_bytes_after":2345,"marque_html_bytes_saved":4067';
  assert.equal(JSON.stringify(await toPostHogEvent(event(), mapOptions())), `${start}}}`);
  assert.equal(JSON.stringify(await toPostHogEvent(extended(), mapOptions())), `${start},"marque_metrics_schema":"marque.metrics.v1",` +
    '"marque_format":"html","marque_processing_measured":true,"marque_processing_us":1234,"marque_region":"us-east-1",' +
    '"marque_compressed_bytes_estimated":true,"marque_compression":"br","marque_compressed_bytes_before":1800,' +
    '"marque_compressed_bytes_after":700,"marque_compressed_bytes_saved":1100}}');
});

test("saved bytes are signed, and unmeasured ones are left out", async () => {
  const properties = async overrides => (await toPostHogEvent(event(overrides), mapOptions())).properties;
  assert.equal((await properties({ htmlBytesBefore: 100, htmlBytesAfter: 130 })).marque_html_bytes_saved, -30);
  assert.equal((await properties({ htmlBytesBefore: 0, htmlBytesAfter: 0 })).marque_html_bytes_saved, 0);
  for (const [htmlBytesBefore, htmlBytesAfter] of [[null, null], [100, null], [null, 100]]) {
    const unmeasured = await properties({ htmlBytesBefore, htmlBytesAfter });
    assert.equal(unmeasured.marque_bytes_measured, false);
    assert.deepEqual(Object.keys(unmeasured).filter(name => name.includes("html_bytes")), []);
  }
  const error = await properties({ result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null });
  assert.deepEqual([error.marque_is_compact, error.marque_is_original, error.marque_is_error], [false, false, true]);
  const original = await properties({ result: "original", reason: "no_change" });
  assert.deepEqual([original.marque_is_compact, original.marque_is_original, original.marque_is_error], [false, true, false]);
});

/** The properties `metrics` adds, after checking that all the others are those of the same event without it. */
async function addedProperties(metrics, overrides) {
  const full = await toPostHogEvent(extended(metrics, overrides), mapOptions());
  const base = await toPostHogEvent(event(overrides), mapOptions());
  const names = Object.keys(base.properties);
  assert.deepEqual(Object.keys(full.properties).slice(0, names.length), names);
  assert.deepEqual({ ...full, properties: Object.fromEntries(names.map(name => [name, full.properties[name]])) }, base);
  return Object.fromEntries(Object.entries(full.properties).slice(names.length));
}

test("an event without metrics gets none of their properties", async () => {
  for (const overrides of [{}, { htmlBytesBefore: null }, { result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null }]) {
    const { properties } = await toPostHogEvent(event(overrides), mapOptions());
    assert.deepEqual(Object.keys(properties).filter(name => /metrics|format|processing|region|compress/.test(name)), []);
  }
});

test("metrics add flat properties and change no other", async () => {
  const paired = {
    marque_compressed_bytes_estimated: true, marque_compression: "br",
    marque_compressed_bytes_before: 1800, marque_compressed_bytes_after: 700, marque_compressed_bytes_saved: 1100,
  };
  for (const format of ["html", "markdown"]) {
    assert.deepEqual(await addedProperties({ format }), {
      marque_metrics_schema: "marque.metrics.v1", marque_format: format, marque_processing_measured: true, marque_processing_us: 1234,
      marque_region: "us-east-1", ...paired,
    });
  }
  const { properties, distinct_id: distinctId } = await toPostHogEvent(extended({ format: "markdown" }), mapOptions());
  assert.equal(properties.$process_person_profile, false);
  assert.equal(distinctId, "marque:v1:example.com:production:Claude-User");
  // Decoded sizes keep their names whatever was served.
  assert.deepEqual([properties.marque_html_bytes_before, properties.marque_html_bytes_after, properties.marque_html_bytes_saved], [6412, 2345, 4067]);
});

test("a measured 0 is sent, and a missing measurement is left out, never 0", async () => {
  const zero = await addedProperties({ processingUs: 0 });
  assert.deepEqual([zero.marque_processing_measured, zero.marque_processing_us], [true, 0]);
  const missing = await addedProperties({ processingUs: null });
  assert.equal(missing.marque_processing_measured, false);
  assert.ok(!("marque_processing_us" in missing));
  assert.ok(!("marque_region" in await addedProperties({ region: null })));
  assert.ok(!("marque_format" in await addedProperties({ format: null })));
  assert.deepEqual(await addedProperties({ format: null, processingUs: null, region: null, ...UNCOMPRESSED }), {
    marque_metrics_schema: "marque.metrics.v1", marque_processing_measured: false, marque_compressed_bytes_estimated: false,
  });
});

test("compressed estimates come as a set, with signed savings", async () => {
  for (const [compression, before, after, saved] of [["br", 1800, 700, 1100], ["gzip", 90, 120, -30], ["gzip", 0, 0, 0]]) {
    const added = await addedProperties({ compression, compressedBytesBefore: before, compressedBytesAfter: after });
    assert.deepEqual(
      ["estimated", "before", "after", "saved"].map(name => added[`marque_compressed_bytes_${name}`]).concat(added.marque_compression),
      [true, before, after, saved, compression],
    );
  }
  const none = await addedProperties(UNCOMPRESSED);
  assert.deepEqual(Object.keys(none).filter(name => name.includes("compress")), ["marque_compressed_bytes_estimated"]);
  assert.equal(none.marque_compressed_bytes_estimated, false);
  // Half a pair is not an event.
  assert.equal(await toPostHogEvent(extended({ compressedBytesAfter: null }), mapOptions()), null);
});

test("bypasses and errors carry a time and region without a format or sizes", async () => {
  const unsized = { htmlBytesBefore: null, htmlBytesAfter: null };
  for (const overrides of [
    { result: "original", reason: "query_string", ...unsized },
    { result: "error", reason: "upstream_timeout", ...unsized },
  ]) {
    assert.deepEqual(await addedProperties({ format: null, processingUs: 87, ...UNCOMPRESSED }, overrides), {
      marque_metrics_schema: "marque.metrics.v1", marque_processing_measured: true, marque_processing_us: 87, marque_region: "us-east-1",
      marque_compressed_bytes_estimated: false,
    });
  }
});

test("invalid or hostile metrics map to null, and none of their text gets out", async () => {
  const canary = "s3cr3t-canary";
  const hostile = extended();
  Object.defineProperty(hostile.metrics, "region", { get: () => { throw new Error(canary); }, enumerable: true });
  let reads = 0;
  const shifting = extended();
  // Valid while it is checked, then something else.
  Object.defineProperty(shifting.metrics, "region", { get: () => (reads++ < 1 ? "us-east-1" : `https://x/?${canary}`), enumerable: true });
  const throwing = Object.defineProperty(event(), "metrics", { get: boom, enumerable: true });
  for (const bad of [
    hostile, shifting, throwing, extended({ extra: canary }), extended({ schema: canary }), extended({ format: canary }), extended({ region: `https://${canary}` }),
    extended({ processingUs: -1 }), extended({ processingUs: 1.5 }), extended({ processingUs: "1" }), extended({ compression: canary }), event({ metrics: null }),
    extended({ format: "markdown" }, { result: "original", reason: "no_change" }),
  ]) {
    assert.equal(await toPostHogEvent(bad, mapOptions()), null);
    const { sink, calls, results } = setup();
    const diagnostic = await sink(bad, { idempotencyKey: KEY });
    assert.deepEqual([diagnostic.reason, action(diagnostic), calls.length], ["invalid_event", "dead_letter", 0]);
    assert.ok(!inspect([diagnostic, results]).includes("canary"));
  }
});

test("the sink sends metrics as they were at the call, and nothing else", async () => {
  const { sink, calls } = setup();
  const live = extended({ format: "markdown" });
  const expected = await toPostHogEvent(extended({ format: "markdown" }), mapOptions());
  const sending = sink(live, { idempotencyKey: KEY });
  Object.assign(live.metrics, { region: "changed", processingUs: 9 });
  assert.equal((await sending).ok, true);
  const { api_key: apiKey, ...sent } = calls[0].body;
  assert.equal(apiKey, TOKEN);
  assert.deepEqual(sent, expected);
  assert.ok(!JSON.stringify(sent).includes(TOKEN));
});

test("a test run ID tags test events and is refused on production ones", async () => {
  const staged = event({ environment: "test" });
  const tagged = await toPostHogEvent(staged, mapOptions({ testRunId: "run-1" }));
  assert.equal(tagged.properties.marque_test_run_id, "run-1");
  assert.equal(tagged.properties.marque_is_test, true);
  assert.equal(tagged.distinct_id, "marque:v1:example.com:test:Claude-User");
  for (const testRunId of [undefined, null]) {
    assert.ok(!("marque_test_run_id" in (await toPostHogEvent(staged, mapOptions({ testRunId }))).properties));
    assert.ok(await toPostHogEvent(event(), mapOptions({ testRunId })));
  }
  assert.equal(await toPostHogEvent(event(), mapOptions({ testRunId: "run-1" })), null);
  for (const testRunId of ["", "a b", "a/b", "a".repeat(65), 7, {}]) assert.equal(await toPostHogEvent(staged, mapOptions({ testRunId })), null);
});

test("anything invalid maps to null, also behind hostile getters", async () => {
  const hostile = Object.defineProperty(event(), "page", { get: boom, enumerable: true });
  let reads = 0;
  // Valid while it is checked, then something else.
  const shifting = Object.defineProperty(event(), "page", { get: () => (reads++ < 1 ? "/pricing" : "/x?token=1"), enumerable: true });
  for (const bad of [undefined, null, "x", [], {}, event({ url: "https://x/?q=1" }), event({ page: "/a?token=1" }), hostile, shifting]) {
    assert.equal(await toPostHogEvent(bad, mapOptions()), null);
  }
  for (const options of [undefined, null, {}, mapOptions({ siteId: "Bad Site" }), mapOptions({ siteId: undefined }), mapOptions({ idempotencyKey: "short" })]) {
    assert.equal(await toPostHogEvent(event(), options), null);
  }
  for (const name of ["siteId", "idempotencyKey", "testRunId"]) {
    assert.equal(await toPostHogEvent(event({ environment: "test" }), Object.defineProperty(mapOptions(), name, { get: boom })), null, name);
  }
});

// --- Events with an agent ------------------------------------------------------

const UNSIZED = { htmlBytesBefore: null, htmlBytesAfter: null };
const UNMEASURED = { format: null, processingUs: null, region: null, ...UNCOMPRESSED };

/** A reader response as an observing collector makes it: with `agent` and its own `format`, which any `metrics` repeat. */
const observed = ({ agent = {}, format = null, metrics, ...overrides } = {}) => event({
  ...overrides,
  ...(metrics === undefined ? {} : { metrics: { ...extended().metrics, ...UNCOMPRESSED, ...metrics, format } }),
  agent: agentOf(agent),
  format,
});

test("an agent on a reader response adds exactly its own properties and the format, and changes no other", async () => {
  const cases = [
    ["compact HTML", { format: "html" }],
    ["compact Markdown, verified", { format: "markdown", agent: { verification: "verified", prefersMarkdown: true } }],
    ["original HTML", { format: "html", result: "original", reason: "no_change" }],
    ["passthrough", { result: "original", reason: "query_string", ...UNSIZED }],
    ["error", { result: "error", reason: "upstream_5xx", ...UNSIZED }],
    ["conflicting signals", { format: "html", agent: UNKNOWN_AGENT }],
    ["conflicting signals that ask for Markdown", { format: "markdown", agent: { ...UNKNOWN_AGENT, prefersMarkdown: true } }],
  ];
  for (const [label, given] of cases) {
    for (const metrics of [undefined, { processingUs: 9 }, { processingUs: null, region: null }]) {
      const sample = observed({ ...given, metrics });
      const { agent, format, ...plain } = sample;
      const [sent, without] = [await toPostHogEvent(sample, mapOptions()), await toPostHogEvent(plain, mapOptions())];
      assert.equal(sent.event, "marque_reader_response", label);
      assert.equal(sent.distinct_id, "marque:v1:example.com:production:Claude-User", label);
      assert.deepEqual(sent, {
        ...without,
        properties: {
          ...without.properties,
          marque_agent_schema: "marque.agent.v1",
          ...(agent.family === null ? {} : { marque_agent_family: agent.family }),
          marque_agent_kind: agent.kind,
          marque_agent_verification: agent.verification,
          marque_prefers_markdown: agent.prefersMarkdown,
          ...(format === null ? {} : { marque_format: format }),
        },
      }, label);
      assert.equal(sent.properties.marque_reader, "Claude-User", label);
      assert.equal("marque_format" in sent.properties, format !== null, label);
      // A format alone is not a measurement.
      const measured = Object.keys(sent.properties).filter(name => /metrics|processing|region|compress/.test(name));
      assert.equal(measured.length > 0, metrics !== undefined, label);
    }
  }
});

test("a reader response whose agent names another family is refused", async () => {
  for (const [reader, agent] of [
    ["Claude-User", { family: "ChatGPT-User", verification: "verified" }],
    ["ChatGPT-User", { family: "Claude-User" }],
    ["Claude-User", { family: "GPTBot", kind: "training" }],
  ]) {
    const bad = observed({ reader, agent, format: "html" });
    assert.equal(await toPostHogEvent(bad, mapOptions()), null);
    const { sink, calls } = setup();
    const diagnostic = await sink(bad, { idempotencyKey: KEY });
    assert.deepEqual([...pick(diagnostic), action(diagnostic), calls.length], [false, "invalid_event", null, 0, false, "dead_letter", 0]);
  }
  for (const reader of ["Claude-User", "ChatGPT-User", "Perplexity-User"]) {
    for (const agent of [{ family: reader }, UNKNOWN_AGENT]) assert.ok(await toPostHogEvent(observed({ reader, agent }), mapOptions()));
  }
});

test("an agent observation gives exactly the documented event", async () => {
  assert.deepEqual(await toPostHogEvent(observation({
    agent: agentOf({ family: "FirecrawlAgent", kind: "fetcher", verification: "verified", prefersMarkdown: true }),
    result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: 6412, htmlBytesAfter: 1200,
  }), mapOptions()), {
    event: "marque_agent_observation",
    distinct_id: "marque:v1:example.com:production:agent:FirecrawlAgent",
    uuid: KEY,
    timestamp: "2026-12-21T17:51:16Z",
    properties: {
      $process_person_profile: false,
      $geoip_disable: true,
      $lib: "marque",
      marque_schema: "marque.agent_observation.v1",
      marque_site: "example.com",
      marque_environment: "production",
      marque_is_test: false,
      marque_adapter: "vercel",
      marque_page: "/pricing",
      marque_agent_schema: "marque.agent.v1",
      marque_agent_family: "FirecrawlAgent",
      marque_agent_kind: "fetcher",
      marque_agent_verification: "verified",
      marque_prefers_markdown: true,
      marque_result: "compact",
      marque_reason: "optimized",
      marque_is_compact: true,
      marque_is_original: false,
      marque_is_error: false,
      marque_bytes_measured: true,
      marque_html_bytes_before: 6412,
      marque_html_bytes_after: 1200,
      marque_html_bytes_saved: 5212,
      marque_format: "markdown",
    },
  });
});

/** Observations of each kind, with the end of their distinct_id. */
const OBSERVATIONS = [
  ["OAI-SearchBot", observation()],
  ["ChatGPT-Agent", observation({ agent: agentOf({ family: "ChatGPT-Agent", kind: "browser", verification: "verified" }), reason: "interactive_agent", format: "html" })],
  ["ChatGPT-Agent", observation({ agent: agentOf({ family: "ChatGPT-Agent", kind: "browser" }), reason: "markdown_unavailable" })],
  ["FirecrawlAgent", observation({ agent: agentOf({ family: "FirecrawlAgent", kind: "fetcher" }), result: "compact", reason: "prebuilt", format: "html", htmlBytesBefore: 9, htmlBytesAfter: 12 })],
  ["GPTBot", observation({ agent: agentOf({ family: "GPTBot", kind: "training" }), result: "error", reason: "upstream_timeout" })],
  // Known by evidence from the host alone, so its User-Agent named no reader.
  ["Claude-User", observation({ agent: agentOf({ verification: "verified" }), reason: "not_optimized" })],
  // Two names that contradict each other, neither a named reader.
  ["unknown", observation({ agent: agentOf(UNKNOWN_AGENT), reason: "ambiguous_agent" })],
  ["unknown", observation({ agent: agentOf({ ...UNKNOWN_AGENT, prefersMarkdown: true }), result: "compact", reason: "optimized", format: "markdown" })],
];

test("an observation is personless, names no reader and is never a reader response", async () => {
  const ALLOWED = [
    "$process_person_profile", "$geoip_disable", "$lib", "marque_schema", "marque_site", "marque_environment", "marque_is_test", "marque_adapter",
    "marque_page", "marque_agent_schema", "marque_agent_family", "marque_agent_kind", "marque_agent_verification", "marque_prefers_markdown",
    "marque_result", "marque_reason", "marque_is_compact", "marque_is_original", "marque_is_error", "marque_bytes_measured",
    "marque_html_bytes_before", "marque_html_bytes_after", "marque_html_bytes_saved", "marque_format", "marque_test_run_id",
  ];
  for (const [source, sample] of OBSERVATIONS) {
    for (const [environment, testRunId] of [["production"], ["test"], ["test", "run-1"]]) {
      const sent = await toPostHogEvent({ ...sample, environment }, mapOptions({ testRunId }));
      const { properties } = sent;
      assert.equal(sent.event, "marque_agent_observation");
      assert.equal(sent.distinct_id, `marque:v1:example.com:${environment}:agent:${source}`);
      assert.deepEqual([properties.$process_person_profile, properties.$geoip_disable, properties.$lib], [false, true, "marque"]);
      assert.deepEqual(Object.keys(properties).filter(name => !ALLOWED.includes(name)), []);
      assert.ok(!("marque_reader" in properties));
      assert.equal(properties.marque_agent_family, sample.agent.family ?? undefined);
      assert.equal("marque_agent_family" in properties, sample.agent.family !== null);
      assert.deepEqual(
        [properties.marque_agent_kind, properties.marque_agent_verification, properties.marque_prefers_markdown],
        [sample.agent.kind, sample.agent.verification, sample.agent.prefersMarkdown],
      );
      assert.deepEqual(["marque_format" in properties, properties.marque_format], [sample.format !== null, sample.format ?? undefined]);
      assert.deepEqual([properties.marque_result, properties.marque_reason], [sample.result, sample.reason]);
      assert.deepEqual(["compact", "original", "error"].map(name => properties[`marque_is_${name}`]), ["compact", "original", "error"].map(name => name === sample.result));
      const measured = sample.htmlBytesBefore !== null;
      assert.deepEqual([properties.marque_bytes_measured, properties.marque_html_bytes_saved], [measured, measured ? -3 : undefined]);
      assert.deepEqual([properties.marque_is_test, properties.marque_test_run_id], [environment === "test", testRunId]);
    }
  }
});

test("metrics on an observation add the same properties as on a reader response", async () => {
  for (const [, sample] of OBSERVATIONS) {
    const isError = sample.result === "error";
    const { metrics } = extended({ format: sample.format, processingUs: 0, ...(isError ? UNCOMPRESSED : {}) });
    const base = await toPostHogEvent(sample, mapOptions());
    assert.deepEqual(await toPostHogEvent({ ...sample, metrics }, mapOptions()), {
      ...base,
      properties: {
        ...base.properties, // `marque_format` is the same with and without metrics
        marque_metrics_schema: "marque.metrics.v1", marque_processing_measured: true, marque_processing_us: 0, marque_region: "us-east-1",
        marque_compressed_bytes_estimated: !isError,
        ...(isError ? {} : {
          marque_compression: "br", marque_compressed_bytes_before: 1800, marque_compressed_bytes_after: 700, marque_compressed_bytes_saved: 1100,
        }),
      },
    });
  }
});

test("every agent's distinct_id is bounded and differs from those of readers and workers", async () => {
  const siteId = "a".repeat(128);
  const collector = createAnalyticsCollector({ paths: ["/a"], onEvent: () => {}, observeAgents: true });
  const ids = new Set();
  for (const family of AGENT_FAMILIES) {
    const { agent } = collector.startRequest(new Request("https://site.example/a", { headers: { "User-Agent": `${family}/1.0` } }));
    const { distinct_id: distinctId } = await toPostHogEvent(observation({ agent: agentOf(agent) }), mapOptions({ siteId }));
    assert.ok(distinctId.length <= 200, `${distinctId.length}`);
    assert.equal(distinctId, `marque:v1:${siteId}:production:agent:${family}`);
    ids.add(distinctId);
  }
  assert.equal(ids.size, AGENT_FAMILIES.length);
});

test("invalid agents and observations are refused before any request, and none of their text gets out", async () => {
  const canary = "s3cr3t-canary";
  let reads = 0;
  const shifting = observation();
  // Valid while it is checked, then something else.
  Object.defineProperty(shifting, "page", { get: () => (reads++ < 1 ? "/pricing" : `/x?${canary}`), enumerable: true });
  const hostile = observation();
  Object.defineProperty(hostile.agent, "family", { get: () => { throw new Error(canary); }, enumerable: true });
  const { metrics } = extended({ format: "html", ...UNCOMPRESSED });
  const { agent: dropped, ...withoutAgent } = observation();
  const cases = {
    "no signal": observation({ agent: agentOf(UNKNOWN_AGENT), reason: "not_optimized" }),
    "no signal, with a reason only a known agent can have": observation({ agent: agentOf(UNKNOWN_AGENT) }),
    "no signal, compact": observation({ agent: agentOf(UNKNOWN_AGENT), result: "compact", reason: "optimized", format: "html" }),
    "no signal, error": observation({ agent: agentOf(UNKNOWN_AGENT), result: "error", reason: "adapter_error" }),
    "unknown family": observation({ agent: agentOf({ family: canary, kind: "search" }) }),
    "another family's kind": observation({ agent: agentOf({ family: "GPTBot", kind: "search" }) }),
    "a family without a verification": observation({ agent: agentOf({ family: "GPTBot", kind: "training", verification: "unknown" }) }),
    "a verified nobody": observation({ agent: agentOf({ ...UNKNOWN_AGENT, verification: "verified", prefersMarkdown: true }) }),
    "extra agent key": observation({ agent: agentOf({ family: "GPTBot", kind: "training", userAgent: canary }) }),
    "extra key": observation({ userAgent: canary }),
    "a reader": observation({ reader: "Claude-User" }),
    "no agent": withoutAgent,
    "metrics.format differs": observation({ format: null, metrics }),
    "Markdown original": observation({ format: "markdown" }),
    "unknown reason": observation({ reason: canary }),
    "sized error": observation({ result: "error", reason: "adapter_error", htmlBytesBefore: 1, htmlBytesAfter: 1 }),
    "a URL as page": observation({ page: `/a?token=${canary}` }),
    "unknown schema": observation({ schema: "marque.agent_observation.v2" }),
    "a reader response with an observation's reason": observed({ result: "original", reason: "crawler_not_eligible" }),
    "a reader response with a bad agent": observed({ agent: { family: canary } }),
    "a reader response with a null agent": { ...observed(), agent: null },
    "a reader response with a bad format": observed({ format: canary }),
    "a reader response whose metrics have another format": { ...observed({ metrics: {}, format: "html" }), format: "markdown" },
    "a reader response with a format and no agent": event({ format: "html" }),
    shifting,
    hostile,
  };
  for (const [label, bad] of Object.entries(cases)) {
    if (label !== "shifting") assert.equal(await toPostHogEvent(bad, mapOptions()), null, label);
    const { sink, calls, results } = setup();
    const diagnostic = await sink(bad, { idempotencyKey: KEY });
    assert.deepEqual(pick(diagnostic), [false, "invalid_event", null, 0, false], label);
    assert.deepEqual([action(diagnostic), calls.length], ["dead_letter", 0], label);
    assert.ok(!inspect([diagnostic, results]).includes("canary"), label);
  }
});

test("agents with conflicting names are one unidentified observation", async () => {
  const { event: name, distinct_id: distinctId, properties } = await toPostHogEvent(
    observation({ agent: agentOf(UNKNOWN_AGENT), reason: "ambiguous_agent" }), mapOptions(),
  );
  assert.deepEqual([name, distinctId], ["marque_agent_observation", "marque:v1:example.com:production:agent:unknown"]);
  assert.ok(!("marque_agent_family" in properties) && !("marque_reader" in properties));
  assert.deepEqual(
    [properties.marque_agent_kind, properties.marque_agent_verification, properties.marque_reason, properties.marque_prefers_markdown],
    ["unknown", "unknown", "ambiguous_agent", false],
  );
});

test("observations obey the same site, environment and test run rules", async () => {
  const staged = observation({ environment: "test" });
  for (const [options, sample, callOptions, reason] of [
    [{ environment: "production" }, staged, {}, "environment_mismatch"],
    [{ environment: "test" }, observation(), {}, "environment_mismatch"],
    [{}, observation(), { testRunId: "run-1" }, "invalid_test_run_id"],
    [{ testRunId: "run-1" }, observation(), {}, "invalid_test_run_id"],
    [{}, staged, { testRunId: "bad run" }, "invalid_test_run_id"],
    [{}, observation(), { siteId: "other.example" }, "site_id_mismatch"],
    [{}, observation(), { siteId: "Bad Site" }, "invalid_site_id"],
    [{}, observation(), { idempotencyKey: "short" }, "idempotency_key_unavailable"],
  ]) {
    const { sink, calls } = setup(ok, options);
    const diagnostic = await sink(sample, { idempotencyKey: KEY, ...callOptions });
    assert.deepEqual(pick(diagnostic), [false, reason, null, 0, false]);
    assert.deepEqual([action(diagnostic), calls.length], ["defer", 0]);
  }
  assert.equal(await toPostHogEvent(observation(), mapOptions({ testRunId: "run-1" })), null);
  const { sink, calls } = setup(ok, { environment: "test", testRunId: "run-1" });
  assert.equal((await sink(staged)).ok, true);
  assert.equal(calls[0].body.properties.marque_test_run_id, "run-1");
});

test("the sink sends an observation as it was at the call, and repeats its body and UUID when it retries", async () => {
  const live = observation();
  const { sink, calls, sleeps } = setup([fail(503), boom, ok]);
  const sending = sink(live, { idempotencyKey: "outbox-row-1" });
  live.agent.family = "GPTBot";
  live.page = "/changed";
  assert.deepEqual(pick(await sending), [true, "ack", 200, 3, false]);
  assert.equal(sleeps.length, 2);
  const expected = { api_key: TOKEN, ...await toPostHogEvent(observation(), mapOptions({ idempotencyKey: "outbox-row-1" })) };
  assert.equal(expected.uuid, "c67d3b6c-13d1-51d3-9b1c-e32775dffd82");
  assert.deepEqual(calls.map(({ body }) => body), Array(3).fill(expected));
});

// --- Action events -------------------------------------------------------------

/** What each stage can carry, and the properties that gives. */
const ACTIONS = [
  [{ stage: "exposure", format: "html" }, { marque_format: "html" }],
  [{ stage: "exposure", format: "markdown" }, { marque_format: "markdown" }],
  [{ stage: "invocation" }, {}],
  [{ stage: "outcome", outcome: "success" }, { marque_action_outcome: "success" }],
  [{ stage: "outcome", outcome: "unavailable" }, { marque_action_outcome: "unavailable" }],
  [{ stage: "outcome", outcome: "invalid" }, { marque_action_outcome: "invalid" }],
  [{ stage: "outcome", outcome: "error" }, { marque_action_outcome: "error" }],
  [{ stage: "conversion" }, {}],
];
const STAGES = ["exposure", "invocation", "outcome", "conversion"];
/** One event of each stage. */
const actionAt = (stage, overrides = {}) =>
  actionEvent({ stage, format: stage === "exposure" ? "html" : null, outcome: stage === "outcome" ? "success" : null, ...overrides });

test("an action event gives exactly the documented event at every stage, with and without a reader", async () => {
  assert.equal(ACTION_EVENT_SCHEMA, "marque.action.v1");
  for (const [fields, added] of ACTIONS) {
    for (const reader of ["Claude-User", null]) {
      for (const [environment, testRunId] of [["production"], ["test"], ["test", "run-1"]]) {
        const sample = actionEvent({ ...fields, reader, environment });
        // Exact, so a null field is left out, and nothing about responses, bytes, agents or metrics is there.
        const expected = {
          event: "marque_action",
          distinct_id: `marque:v1:example.com:${environment}:action:${fields.stage}`,
          uuid: KEY,
          timestamp: "2026-12-21T17:51:16Z",
          properties: {
            $process_person_profile: false,
            $geoip_disable: true,
            $lib: "marque",
            marque_schema: "marque.action.v1",
            marque_site: "example.com",
            marque_environment: environment,
            marque_is_test: environment === "test",
            marque_adapter: "aws",
            marque_page: "/pricing",
            marque_action: "check_stock",
            marque_action_stage: fields.stage,
            ...(reader === null ? {} : { marque_reader: reader }),
            ...added,
            ...(testRunId === undefined ? {} : { marque_test_run_id: testRunId }),
          },
        };
        assert.deepEqual(await toPostHogEvent(sample, mapOptions({ testRunId })), expected);
        assert.deepEqual(await toPostHogEvent(createActionEvent(sample), mapOptions({ testRunId })), expected);
        const { sink, calls } = setup(ok, { testRunId });
        assert.equal((await sink(sample, { idempotencyKey: KEY })).ok, true);
        assert.deepEqual(calls.map(({ body }) => body), [{ api_key: TOKEN, ...expected }]);
      }
    }
  }
});

test("an action's distinct_id is bounded, one per stage, and never that of a reader, agent or worker", async () => {
  const siteId = "a".repeat(128);
  const idOf = async sample => (await toPostHogEvent(sample, mapOptions({ siteId }))).distinct_id;
  const ids = [];
  for (const stage of STAGES) {
    const distinctId = await idOf(actionAt(stage, { action: "z".repeat(64) }));
    assert.equal(distinctId, `marque:v1:${siteId}:production:action:${stage}`);
    assert.ok(distinctId.length <= 200, `${distinctId.length}`);
    // The same whatever the action, reader and page are.
    assert.equal(await idOf(actionAt(stage, { reader: "Claude-User", page: "/other" })), distinctId);
    ids.push(distinctId);
  }
  assert.equal(Math.max(...ids.map(id => id.length)), 167);
  for (const reader of READER_FAMILIES) ids.push(await idOf(event({ reader })));
  for (const [, sample] of OBSERVATIONS) ids.push(await idOf(sample));
  for (const workerId of ["default", "action", ...STAGES]) {
    ids.push((await toPostHogWorkerHealthEvent(createWorkerHealthSnapshot({ site: siteId, status: "ok", workerId }), { idempotencyKey: KEY })).distinct_id);
  }
  const sources = new Set(OBSERVATIONS.map(([source]) => source)); // some observations share an agent
  assert.equal(new Set(ids).size, STAGES.length + READER_FAMILIES.length + sources.size + STAGES.length + 2);
});

test("action events obey the same site, environment and test run rules", async () => {
  const other = "other.example";
  const many = { siteId: undefined, allowedSiteIds: [SITE, other] };
  for (const stage of STAGES) {
    const [live, staged] = [actionAt(stage), actionAt(stage, { environment: "test" })];
    for (const [options, sample, callOptions, reason] of [
      [{ environment: "production" }, staged, {}, "environment_mismatch"],
      [{ environment: "test" }, live, {}, "environment_mismatch"],
      [{}, live, { testRunId: "run-1" }, "invalid_test_run_id"],
      [{ testRunId: "run-1" }, live, {}, "invalid_test_run_id"],
      [{}, staged, { testRunId: "bad run" }, "invalid_test_run_id"],
      [{}, live, { siteId: other }, "site_id_mismatch"],
      [{}, live, { siteId: "Bad Site" }, "invalid_site_id"],
      [many, live, { siteId: "third.example" }, "site_id_mismatch"],
      [many, live, {}, "missing_site_id"],
      [{}, live, { idempotencyKey: "short" }, "idempotency_key_unavailable"],
    ]) {
      const { sink, calls } = setup(ok, options);
      const diagnostic = await sink(sample, { idempotencyKey: KEY, ...callOptions });
      assert.deepEqual(pick(diagnostic), [false, reason, null, 0, false]);
      assert.deepEqual([action(diagnostic), calls.length], ["defer", 0]);
    }
    assert.equal(await toPostHogEvent(live, mapOptions({ testRunId: "run-1" })), null);

    const run = setup(ok, { environment: "test", testRunId: "run-1" });
    assert.equal((await run.sink(staged)).ok, true);
    assert.equal(run.calls[0].body.properties.marque_test_run_id, "run-1");
    const shared = setup(ok, { ...many, environment: "production" });
    assert.equal((await shared.sink(live, { siteId: other })).ok, true);
    assert.equal(shared.calls[0].body.distinct_id, `marque:v1:other.example:production:action:${stage}`);
  }
});

test("the sink sends an action event as it was at the call, in one key order, and repeats its body and UUID", async () => {
  const sample = actionAt("outcome", { reader: "ChatGPT-User" });
  const live = Object.fromEntries(Object.entries(sample).reverse());
  const { sink, calls, sleeps } = setup([fail(503), boom, ok]);
  const sending = sink(live, { idempotencyKey: "outbox-row-1" });
  live.action = "changed";
  live.outcome = "error";
  assert.deepEqual(pick(await sending), [true, "ack", 200, 3, false]);
  assert.equal(sleeps.length, 2);
  const expected = { api_key: TOKEN, ...await toPostHogEvent(sample, mapOptions({ idempotencyKey: "outbox-row-1" })) };
  assert.equal(expected.uuid, "c67d3b6c-13d1-51d3-9b1c-e32775dffd82");
  // A later redelivery with the stored key is the same event again.
  assert.equal((await sink(sample, { idempotencyKey: "outbox-row-1" })).eventUuid, expected.uuid);
  assert.deepEqual(calls.map(({ init }) => init.body), Array(4).fill(JSON.stringify(expected)));
});

test("invalid action events are refused before any request, and none of their text gets out", async () => {
  const canary = "s3cr3t-canary";
  let reads = 0;
  // Valid while it is checked, then something else.
  const shifting = Object.defineProperty(actionEvent(), "action", { get: () => (reads++ < 1 ? "check_stock" : `/api/${canary}`), enumerable: true });
  const throwing = name => Object.defineProperty(actionEvent(), name, { get: () => { throw new Error(canary); }, enumerable: true });
  const { outcome: dropped, ...withoutOutcome } = actionEvent();
  const cases = {
    "an endpoint as action": actionEvent({ action: "/api/availability" }),
    "an endpoint with a query as action": actionEvent({ action: `/api/availability?token=${canary}` }),
    "a URL as action": actionEvent({ action: `https://${canary}.example/api` }),
    "an uppercase alias": actionEvent({ action: "Check_Stock" }),
    "an alias that starts with a digit": actionEvent({ action: "1check" }),
    "an alias with a newline": actionEvent({ action: "check_stock\n" }),
    "an empty alias": actionEvent({ action: "" }),
    "an alias that is too long": actionEvent({ action: "a".repeat(65) }),
    "no alias": actionEvent({ action: null }),
    "unknown stage": actionEvent({ stage: canary }),
    "no stage": actionEvent({ stage: null }),
    "an exposure without a format": actionEvent({ stage: "exposure" }),
    "an exposure with an unknown format": actionEvent({ stage: "exposure", format: canary }),
    "an exposure with an outcome": actionAt("exposure", { outcome: "success" }),
    "an invocation with a format": actionAt("invocation", { format: "html" }),
    "an invocation with an outcome": actionAt("invocation", { outcome: "success" }),
    "an outcome without one": actionEvent({ stage: "outcome" }),
    "an unknown outcome": actionEvent({ stage: "outcome", outcome: canary }),
    "an outcome with a format": actionAt("outcome", { format: "markdown" }),
    "a conversion with a format": actionAt("conversion", { format: "html" }),
    "a conversion with an outcome": actionAt("conversion", { outcome: "success" }),
    "unknown reader": actionEvent({ reader: canary }),
    "an agent as reader": actionEvent({ reader: "GPTBot" }),
    "undefined reader": actionEvent({ reader: undefined }),
    "extra key": actionEvent({ userId: canary }),
    "a response's result": actionEvent({ result: "compact" }),
    "missing key": withoutOutcome,
    "a URL as page": actionEvent({ page: `/a?token=${canary}` }),
    "unknown schema": actionEvent({ schema: "marque.action.v2" }),
    "a reader response's schema": actionEvent({ schema: "marque.response.v1", reader: "Claude-User" }),
    "a throwing action": throwing("action"),
    "a throwing schema": throwing("schema"),
    shifting,
  };
  for (const [label, bad] of Object.entries(cases)) {
    if (label !== "shifting") assert.equal(await toPostHogEvent(bad, mapOptions()), null, label);
    const { sink, calls, results } = setup();
    const diagnostic = await sink(bad, { idempotencyKey: KEY });
    assert.deepEqual(pick(diagnostic), [false, "invalid_event", null, 0, false], label);
    assert.deepEqual([action(diagnostic), calls.length], ["dead_letter", 0], label);
    assert.doesNotMatch(inspect([diagnostic, results]), /canary|availability|check/i, label);
  }
});

test("diagnostics about an action event never hold its alias, page or the project's settings", async () => {
  const canary = "s3cr3t-canary";
  for (const step of [ok, () => { throw new Error(canary); }, text(canary), json({ type: canary }, 400), fail(401), fail(302, { Location: `https://${canary}.example` })]) {
    const { sink, results } = setup(step, { host: `https://${canary}.example`, token: `phc_${canary}` });
    const diagnostic = await sink(actionEvent({ action: "canary_action", page: "/canary-page" }), { idempotencyKey: KEY });
    assert.deepEqual(Object.keys(diagnostic), DIAGNOSTIC_KEYS);
    assert.ok(!inspect([diagnostic, results]).includes("canary"), inspect(diagnostic));
  }
});

// --- Worker health -------------------------------------------------------------

const idle = (overrides = {}) => ({ site: SITE, status: "ok", ts: START, ...overrides });
const active = (overrides = {}) => idle({ outboxPending: 3, batchAttempted: 2, batchDelivered: 2, runDurationMs: 40, ...overrides });

test("createWorkerHealthSnapshot fills in the defaults", () => {
  const snapshot = {
    schema: "marque.worker_health.v1", ts: "2026-12-21T17:51:16Z", site: SITE, environment: "production", workerId: "default", status: "ok",
    outboxPending: null, outboxDeadLetter: null, outboxOldestAgeSeconds: null, batchAttempted: 0, batchDelivered: 0, batchRetried: 0,
    batchDeferred: 0, batchDeadLettered: 0, batchFailed: 0, runDurationMs: null, lastErrorReason: null,
  };
  assert.deepEqual(createWorkerHealthSnapshot(idle()), snapshot);
  assert.deepEqual(Object.keys(createWorkerHealthSnapshot(idle())), Object.keys(snapshot));
  assert.equal(createWorkerHealthSnapshot(idle({ environment: "staging" })).environment, "test");
});

test("createWorkerHealthSnapshot refuses anything invalid", () => {
  const cases = { site: ["Bad", undefined], status: ["fine", undefined, null], workerId: ["", "A", "a b", "a".repeat(41), null, 7] };
  for (const name of ["outboxPending", "outboxDeadLetter", "outboxOldestAgeSeconds", "runDurationMs"]) cases[name] = [-1, 1.5, NaN, "1", Infinity];
  for (const name of ["batchAttempted", "batchDelivered", "batchRetried", "batchDeferred", "batchDeadLettered", "batchFailed"]) {
    cases[name] = [-1, 1.5, "1", null];
  }
  cases.lastErrorReason = ["", "Error: connect ECONNREFUSED 10.0.0.1", "https://x", "a".repeat(65), 7, new Error("x")];
  for (const [name, values] of Object.entries(cases)) {
    for (const value of values) assert.equal(createWorkerHealthSnapshot(idle({ [name]: value })), null, `${name}: ${inspect(value)}`);
    assert.equal(createWorkerHealthSnapshot(Object.defineProperty(idle(), name, { get: boom })), null, name);
  }
  for (const bad of [undefined, null, 7, "x"]) assert.equal(createWorkerHealthSnapshot(bad), null);
});

test("toPostHogWorkerHealthEvent maps every field and leaves out nulls", async () => {
  const full = createWorkerHealthSnapshot(idle({
    workerId: "cron-1", status: "degraded", outboxPending: 9, outboxDeadLetter: 1, outboxOldestAgeSeconds: 120, batchAttempted: 6,
    batchDelivered: 1, batchRetried: 2, batchDeferred: 1, batchDeadLettered: 1, batchFailed: 1, runDurationMs: 512, lastErrorReason: "server_error",
  }));
  const common = {
    $process_person_profile: false, $geoip_disable: true, $lib: "marque", marque_schema: "marque.worker_health.v1", marque_site: SITE,
    marque_environment: "production", marque_is_test: false,
  };
  assert.deepEqual(await toPostHogWorkerHealthEvent(full, { idempotencyKey: KEY }), {
    event: "marque_worker_heartbeat",
    distinct_id: "marque:v1:example.com:production:worker:cron-1",
    uuid: KEY,
    timestamp: "2026-12-21T17:51:16Z",
    properties: {
      ...common, marque_worker_id: "cron-1", marque_worker_status: "degraded", marque_outbox_pending: 9, marque_outbox_dead_letter: 1,
      marque_outbox_oldest_age_seconds: 120, marque_batch_attempted: 6, marque_batch_delivered: 1, marque_batch_retried: 2,
      marque_batch_deferred: 1, marque_batch_dead_lettered: 1, marque_batch_failed: 1, marque_run_duration_ms: 512,
      marque_last_error_reason: "server_error",
    },
  });
  assert.deepEqual((await toPostHogWorkerHealthEvent(createWorkerHealthSnapshot(idle()), { idempotencyKey: KEY })).properties, {
    ...common, marque_worker_id: "default", marque_worker_status: "ok", marque_batch_attempted: 0, marque_batch_delivered: 0,
    marque_batch_retried: 0, marque_batch_deferred: 0, marque_batch_dead_lettered: 0, marque_batch_failed: 0,
  });
});

test("toPostHogWorkerHealthEvent takes only finished snapshots, and test run IDs only for test ones", async () => {
  const snapshot = createWorkerHealthSnapshot(idle());
  const options = { idempotencyKey: KEY };
  for (const bad of [null, undefined, idle(), { ...snapshot, extra: 1 }, { ...snapshot, status: "fine" }, { ...snapshot, schema: "v2" },
    { ...snapshot, ts: "2026-02-30T00:00:00Z" }, { ...snapshot, batchFailed: -1 }, { ...snapshot, lastErrorReason: "Bad thing" }]) {
    assert.equal(await toPostHogWorkerHealthEvent(bad, options), null, inspect(bad));
  }
  assert.equal(await toPostHogWorkerHealthEvent(snapshot), null);
  assert.equal(await toPostHogWorkerHealthEvent(snapshot, { ...options, testRunId: "run-1" }), null);
  const staged = createWorkerHealthSnapshot(idle({ environment: "test" }));
  assert.equal((await toPostHogWorkerHealthEvent(staged, { ...options, testRunId: "run-1" })).properties.marque_test_run_id, "run-1");
});

test("distinct_id stays within PostHog's 200 characters", async () => {
  const longest = createWorkerHealthSnapshot(idle({ site: "a".repeat(128), workerId: "w".repeat(40) }));
  assert.equal((await toPostHogWorkerHealthEvent(longest, { idempotencyKey: KEY })).distinct_id.length, 197);
});

const DOCS = new URL("./POSTHOG.md", import.meta.url);

// A release archive holds the guide only once its file list names it.
test("POSTHOG.md documents every event and property", { skip: !existsSync(DOCS) }, async () => {
  const docs = readFileSync(DOCS, "utf8");
  const options = { idempotencyKey: KEY, testRunId: "run-1" };
  const gauges = { outboxPending: 1, outboxDeadLetter: 1, outboxOldestAgeSeconds: 1, runDurationMs: 1, lastErrorReason: "timeout" };
  for (const sent of [
    await toPostHogEvent(event({ environment: "test" }), { ...options, siteId: SITE }),
    await toPostHogEvent(extended({}, { environment: "test" }), { ...options, siteId: SITE }),
    await toPostHogEvent(observed({ environment: "test", format: "html" }), { ...options, siteId: SITE }),
    await toPostHogEvent(observation({ environment: "test", format: "html" }), { ...options, siteId: SITE }),
    await toPostHogEvent(actionEvent({ environment: "test", stage: "exposure", reader: "Claude-User", format: "html" }), { ...options, siteId: SITE }),
    await toPostHogEvent(actionEvent({ environment: "test", stage: "outcome", outcome: "success" }), { ...options, siteId: SITE }),
    await toPostHogWorkerHealthEvent(createWorkerHealthSnapshot(idle({ environment: "test", ...gauges })), options),
  ]) {
    for (const name of [sent.event, ...Object.keys(sent.properties)]) assert.ok(new RegExp(`\`${name.replace("$", "\\$")}\\b`).test(docs), name);
  }
});

// --- Configuration -------------------------------------------------------------

/** The configuration error for `overrides`, after checking it is a TypeError that quotes none of `secrets`. */
function configError(overrides, secrets = []) {
  let error;
  try {
    createPostHogSink(overrides !== null && typeof overrides === "object" ? { host: HOST, token: TOKEN, siteId: SITE, ...overrides } : overrides);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof TypeError, `accepted ${inspect(overrides)}`);
  assert.match(error.message, /^marque: PostHog sink /);
  assert.equal(error.cause, undefined);
  for (const secret of ["s3cr3t", HOST, TOKEN, SITE, ...secrets]) assert.ok(!inspect(error).includes(secret), `echoed ${secret}`);
  return error;
}

test("bad options are refused with fixed messages that quote nothing", () => {
  for (const options of [undefined, null, "x", 1]) configError(options);
  const cases = {
    host: [undefined, null, 7, {}, ...BAD_HOSTS, "http://localhost:8000"],
    token: [undefined, null, "", "phx_s3cr3t", "s3cr3t canary", "s3cr3t\n", 7],
    siteId: [undefined, null, "", "S3cr3t", "https://s3cr3t.example", 7],
    allowedSiteIds: [[], "abc", 7, {}, [SITE, "S3cr3t"], new Set(), { *[Symbol.iterator]() { throw new Error("s3cr3t"); } }, ["other.example"]],
    environment: ["", null, "staging", "Production"],
    testRunId: ["", "s3cr3t run", 7],
    allowLoopbackHttp: [null, 0, "true"],
    timeoutMs: [0, 30_001], maxRetries: [-1, 6], maxTotalMs: [0, 60_001], baseDelayMs: [-1, 30_001], maxDelayMs: [-1, 30_001],
    healthMinIntervalMs: [-1, 86_400_001], healthIdleIntervalMs: [-1, 86_400_001],
  };
  for (const name of Object.keys(POSTHOG_SINK_DEFAULTS)) cases[name].push(1.5, NaN, "100", null);
  for (const name of ["onResult", "onSuccess", "onError", "fetch", "now", "sleep", "random", "generateIdempotencyKey"]) cases[name] = [1, "x", {}, true];
  for (const [name, values] of Object.entries(cases)) {
    for (const value of values) assert.match(configError({ [name]: value }).message, new RegExp(`"${name}"`), inspect(value));
  }
  assert.match(configError({ baseDelayMs: 500, maxDelayMs: 499 }).message, /"maxDelayMs"/);
  assert.match(configError({ healthMinIntervalMs: 900_001 }).message, /"healthIdleIntervalMs"/);
  for (const testRunId of ["run-1", () => "run-1"]) {
    assert.match(configError({ environment: "production", testRunId }, ["run-1"]).message, /"testRunId"/);
  }
});

test("optional settings can be left out", () => {
  const base = { host: HOST, token: TOKEN };
  assert.equal(typeof createPostHogSink({ ...base, siteId: SITE, allowedSiteIds: null, testRunId: null, onResult: null }), "function");
  assert.equal(typeof createPostHogSink({ ...base, allowedSiteIds: new Set([SITE]) }).reportWorkerHealth, "function");
  assert.equal(typeof createPostHogSink({ ...base, siteId: SITE, environment: "production", testRunId: null }), "function");
});

// --- Wire format ---------------------------------------------------------------

test("a delivery is one POST of the mapped event with the project token in the body", async () => {
  const { sink, calls, results } = setup();
  const diagnostic = await sink(event(), { idempotencyKey: KEY });
  assert.deepEqual(diagnostic, {
    ok: true, outcome: "delivered", reason: "ack", status: 200, attempts: 1, retries: 0, retryable: false, durationMs: 0,
    idempotencyKey: KEY, eventUuid: KEY, retryAfterMs: null,
  });
  assert.deepEqual(Object.keys(diagnostic), DIAGNOSTIC_KEYS);
  assert.ok(Object.isFrozen(diagnostic));
  assert.deepEqual(results, [diagnostic]);
  const [{ url, init, body }] = calls;
  assert.equal(url, "https://capture.example/i/v0/e/");
  assert.deepEqual(Object.keys(init).sort(), ["body", "headers", "method", "redirect", "signal"]);
  assert.deepEqual([init.method, init.redirect], ["POST", "manual"]);
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { "Content-Type": "application/json; charset=utf-8", Accept: "application/json" });
  assert.deepEqual(body, { api_key: TOKEN, ...(await toPostHogEvent(event(), mapOptions())) });
});

test("trailing slashes and a proxy path are normalized, and a URL is read once", async () => {
  const url = new URL("https://proxy.example/ingest//");
  const { sink, calls } = setup(ok, { host: url });
  url.hostname = "changed.example";
  await sink(event());
  assert.equal(calls[0].url, "https://proxy.example/ingest/i/v0/e/");
  const local = setup(ok, { host: "http://localhost:8000/", allowLoopbackHttp: true });
  await local.sink(event());
  assert.equal(local.calls[0].url, "http://localhost:8000/i/v0/e/");
});

test("the event is captured at the call, before the caller can change it", async () => {
  const { sink, calls } = setup([fail(503), ok]);
  const mine = event();
  const delivery = sink(mine);
  mine.page = "/changed";
  await delivery;
  assert.deepEqual(calls.map(({ body }) => body.properties.marque_page), ["/pricing", "/pricing"]);
});

test("each event gets a random key, and a caller's bad key is never replaced", async () => {
  const { sink, calls } = setup();
  const keys = [(await sink(event())).idempotencyKey, (await sink(event())).idempotencyKey];
  assert.notEqual(keys[0], keys[1]);
  assert.deepEqual(calls.map(({ body }) => body.uuid), keys);
  for (const idempotencyKey of ["short", null, 7, "has space1"]) {
    const diagnostic = await sink(event(), { idempotencyKey });
    assert.deepEqual(pick(diagnostic), [false, "idempotency_key_unavailable", null, 0, false]);
    assert.deepEqual([diagnostic.idempotencyKey, diagnostic.eventUuid], [null, null]);
  }
  const generate = () => assert.fail("generated a key for an event that is not sent");
  const refusing = setup(ok, { generateIdempotencyKey: generate, environment: "production" });
  for (const bad of [{}, event({ environment: "test" })]) {
    const diagnostic = await refusing.sink(bad);
    assert.deepEqual([diagnostic.attempts, diagnostic.idempotencyKey, diagnostic.eventUuid], [0, null, null]);
  }
  const hostile = Object.defineProperty({}, "idempotencyKey", { get: boom });
  assert.equal((await sink(event(), hostile)).reason, "idempotency_key_unavailable");
  for (const generateIdempotencyKey of [boom, () => null, () => "short", async () => KEY]) {
    assert.equal((await setup(ok, { generateIdempotencyKey }).sink(event())).reason, "idempotency_key_unavailable");
  }
  assert.equal(calls.length, 2);
});

// --- Checked acceptance --------------------------------------------------------

test("a 200 counts only when its body confirms the event", async () => {
  const padded = size => text(`{"status":"Ok","pad":"${"x".repeat(size - 24)}"}`);
  const cases = [
    [ok, "ack"],
    [json({ status: 1 }), "ack"],
    [json({ status: "Ok", quota_limited: [] }), "ack"],
    [json({ status: "Ok", quota_limited: ["recordings"] }), "ack"],
    [padded(16_384), "ack"],
    [padded(16_385), "unconfirmed_ack"],
    [json({ status: "Ok", quota_limited: ["events"] }), "quota_limited"],
    [json({ status: 1, quota_limited: ["recordings", "events"] }), "quota_limited"],
    [json({ quota_limited: true }), "quota_limited"],
    ...[json({ status: 0 }), json({ status: "ok" }), json({ status: true }), json({}), json([{ status: "Ok" }]), json("Ok"), json(null),
      text("<!doctype html><title>Sign in</title>"), text(""), text(null), text('{"status":"Ok"'), text("Ok")].map(step => [step, "unconfirmed_ack"]),
  ];
  for (const [step, reason] of cases) {
    const { sink, calls } = setup(step);
    const diagnostic = await sink(event(), { idempotencyKey: KEY });
    assert.deepEqual(pick(diagnostic), [reason === "ack", reason, 200, 1, false]);
    assert.equal(action(diagnostic), reason === "ack" ? "ack" : "defer");
    assert.equal(calls.length, 1, "not retried");
  }
});

test("an oversized body is cancelled, not read to the end", async () => {
  let cancelled = false;
  let chunks = 0;
  const endless = () => new Response(new ReadableStream({
    pull(controller) { chunks += 1; controller.enqueue(new Uint8Array(4096)); },
    cancel() { cancelled = true; },
  }));
  assert.equal((await setup(endless).sink(event())).reason, "unconfirmed_ack");
  assert.ok(cancelled);
  assert.ok(chunks <= 6, `${chunks} chunks`);
});

test("every other status has a fixed reason and queue action", async () => {
  const cases = [
    [fail(301, { Location: "https://s3cr3t.example" }), "redirect_not_allowed", 301, "defer"],
    [fail(302), "redirect_not_allowed", 302, "defer"],
    [() => ({ type: "opaqueredirect", status: 0 }), "redirect_not_allowed", null, "defer"],
    [fail(401), "auth_failed", 401, "defer"],
    [fail(403), "auth_failed", 403, "defer"],
    [json({ type: "authentication_error" }, 400), "auth_failed", 400, "defer"],
    [json({ type: "validation_error" }, 400), "client_error", 400, "dead_letter"],
    [text("nope", 400), "client_error", 400, "dead_letter"],
    [text(`{"type":"authentication_error","pad":"${"x".repeat(4096)}"}`, 400), "client_error", 400, "dead_letter"],
    [fail(409), "client_error", 409, "dead_letter"],
    [fail(413), "client_error", 413, "dead_letter"],
    [fail(415), "client_error", 415, "dead_letter"],
    [fail(404), "client_error", 404, "defer"],
    [fail(405), "client_error", 405, "defer"],
    [fail(501), "permanent_server_error", 501, "defer"],
    [json({ status: "Ok" }, 201), "unconfirmed_status", 201, "defer"],
    [json({ status: "Ok" }, 202), "unconfirmed_status", 202, "defer"],
    [text(null, 204), "unconfirmed_status", 204, "defer"],
  ];
  for (const [step, reason, status, expected] of cases) {
    const { sink, calls } = setup(step);
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [false, reason, status, 1, false]);
    assert.equal(action(diagnostic), expected, `${reason} ${status}`);
    assert.equal(calls.length, 1);
  }
});

test("a body that breaks off is retried, not taken for an answer, and its reader is cancelled", async () => {
  for (const status of [200, 400]) {
    let cancelled = 0;
    const reader = { read: async () => boom(), cancel: async () => { cancelled += 1; } };
    const { sink } = setup([() => ({ status, body: { getReader: () => reader } }), ok]);
    assert.deepEqual(pick(await sink(event())), [true, "ack", 200, 2, false]);
    assert.equal(cancelled, 1);
  }
});

test("bodies that are not read are released", async () => {
  for (const status of [302, 401, 404, 501, 202]) {
    const state = {};
    await setup(stall(state, status)).sink(event());
    assert.equal(state.cancelled, true, String(status));
  }
});

// --- Retries -------------------------------------------------------------------

test("temporary failures are retried with one body, UUID and key", async () => {
  const cases = [
    [fail(408), "timeout", 408], [fail(429), "rate_limited", 429],
    ...[500, 502, 503, 504].map(status => [fail(status), "server_error", status]),
    [boom, "network_error", null],
    [() => { throw Object.assign(new Error("s3cr3t"), { name: "TimeoutError" }); }, "timeout", null],
    [() => null, "network_error", null],
    [() => new Response(new ReadableStream({ pull(controller) { controller.error(new Error("reset")); } })), "network_error", null],
  ];
  for (const [step, reason, status] of cases) {
    const { sink, calls, sleeps } = setup(step);
    const diagnostic = await sink(event(), { idempotencyKey: "outbox-row-1" });
    assert.deepEqual(pick(diagnostic), [false, reason, status, 3, true]);
    assert.equal(action(diagnostic), "retry");
    assert.deepEqual([diagnostic.retries, diagnostic.durationMs, sleeps], [2, 600, [200, 400]]);
    assert.equal(new Set(calls.map(({ init }) => init.body)).size, 1);
    assert.equal(calls[0].body.uuid, await derivePostHogEventUuid("outbox-row-1"));
    assert.equal(diagnostic.eventUuid, calls[0].body.uuid);

    const recovered = setup([step, ok]);
    assert.deepEqual(pick(await recovered.sink(event())), [true, "ack", 200, 2, false]);
    const once = setup(step, { maxRetries: 0 });
    assert.equal((await once.sink(event())).attempts, 1);
  }
});

test("Retry-After is followed within the budget, in seconds and as each HTTP-date", async () => {
  for (const value of ["5", "Mon, 21 Dec 2026 17:51:21 GMT", "Monday, 21-Dec-26 17:51:21 GMT", "Mon Dec 21 17:51:21 2026"]) {
    const { sink, sleeps } = setup([fail(429, { "Retry-After": value }), ok]);
    assert.equal((await sink(event())).ok, true);
    assert.deepEqual(sleeps, [5000], value);
  }
  for (const [value, ms] of [["10", 10_000], ["86400", 86_400_000], ["9".repeat(30), Number.MAX_SAFE_INTEGER]]) {
    const { sink, sleeps } = setup(fail(503, { "Retry-After": value }));
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [false, "retry_after_exceeds_budget", 503, 1, true]);
    assert.equal(diagnostic.retryAfterMs, ms);
    assert.deepEqual(sleeps, []);
  }
  for (const value of ["soon", "-5", "2026-12-21", "Mon, 30 Feb 2026 00:00:00 GMT", "Mon, 21 Dec 2026 24:00:00 GMT"]) {
    const { sink, sleeps } = setup([fail(503, { "Retry-After": value }), ok]);
    await sink(event());
    assert.deepEqual(sleeps, [200], value);
  }
});

test("maxTotalMs caps attempts and waits, and jitter is at least half the backoff", async () => {
  const { sink, sleeps } = setup(fail(503), { maxRetries: 5, maxTotalMs: 1000 });
  assert.equal((await sink(event())).attempts, 3);
  assert.deepEqual(sleeps, [200, 400]);
  const jittered = setup(fail(503), { random: () => 0, maxRetries: 4, maxDelayMs: 500 });
  await jittered.sink(event());
  assert.deepEqual(jittered.sleeps, [100, 200, 250, 250]);
});

test("broken clock, sleep and jitter hooks do not break a delivery", () => withoutUnhandledRejections(async () => {
  const hooks = [{ now: boom }, { now: () => NaN }, { sleep: boom }, { sleep: async () => boom() }, { random: boom }, { random: () => NaN }];
  for (const broken of hooks) {
    assert.deepEqual(pick(await setup([fail(503), ok], { baseDelayMs: 1, ...broken }).sink(event())), [true, "ack", 200, 2, false]);
  }
  const { sink } = setup(fail(503), { sleep: never, now: () => Date.now(), maxTotalMs: 30, baseDelayMs: 1 });
  assert.equal((await sink(event())).attempts, 1, "a hung sleep ends with the budget");
}));

// --- Timeouts and cancellation -------------------------------------------------

test("a hung fetch and a hung body both end at timeoutMs", () => withoutUnhandledRejections(async () => {
  const state = {};
  for (const step of [hang, never, stall(state), stall(state, 400)]) {
    state.cancelled = false;
    const { sink } = setup(step, { timeoutMs: 15, maxRetries: 0 });
    const startedAt = Date.now();
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [false, "timeout", null, 1, true]);
    assert.ok(Date.now() - startedAt < 1000);
    if (step !== hang && step !== never) assert.equal(state.cancelled, true, "the body was released");
  }
  // A response that arrives after the timeout is released too.
  state.cancelled = false;
  const late = async () => { await new Promise(resolve => setTimeout(resolve, 30)); return stall(state)(); };
  assert.equal((await setup(late, { timeoutMs: 5, maxRetries: 0 }).sink(event())).reason, "timeout");
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(state.cancelled, true);
}));

test("an aborted signal stops before, during and between attempts", () => withoutUnhandledRejections(async () => {
  const before = setup();
  assert.deepEqual(pick(await before.sink(event(), { signal: AbortSignal.abort() })), [false, "aborted", null, 0, true]);
  assert.equal(before.calls.length, 0);

  for (const step of [hang, never, stall({})]) {
    const controller = new AbortController();
    const { sink, calls } = setup(step);
    const delivery = sink(event(), { signal: controller.signal });
    await tick();
    controller.abort(new Error("s3cr3t"));
    const diagnostic = await delivery;
    assert.deepEqual(pick(diagnostic), [false, "aborted", null, 1, true]);
    assert.equal(action(diagnostic), "retry");
    assert.equal(calls[0].init.signal.aborted, true);
  }

  const controller = new AbortController();
  const waiting = setup(fail(503), { sleep: undefined, baseDelayMs: 5000, maxDelayMs: 5000 });
  const delivery = waiting.sink(event(), { signal: controller.signal });
  await tick();
  controller.abort();
  assert.deepEqual(pick(await delivery), [false, "aborted", null, 1, true]);
}));

/** Abort as the sink stops listening, which it does once an attempt has its result. */
function abortOnceSettled(controller) {
  controller.signal.removeEventListener = (...args) => {
    AbortSignal.prototype.removeEventListener.apply(controller.signal, args);
    controller.abort();
  };
}

test("a signal that aborts between an attempt and its backoff ends the delivery at once", async () => {
  const slow = { maxRetries: 1, baseDelayMs: 250, maxDelayMs: 250 };
  const variants = {
    "in the jitter hook": controller => [fail(503), { ...slow, random: () => { controller.abort(); return 1; } }],
    "as the attempt settles": controller => { abortOnceSettled(controller); return [fail(503), slow]; },
    "as fetch resolves": controller => [async () => { controller.abort(); return fail(503)(); }, slow],
    "in the clock hook, with a Retry-After": (controller, state) => [
      () => { state.answered = true; return fail(503, { "Retry-After": "5" })(); },
      { ...slow, now: () => { if (state.answered) controller.abort(); return START; } },
    ],
    "during the backoff": controller => [() => { setTimeout(() => controller.abort(), 10); return fail(503)(); }, slow],
  };
  for (const [name, build] of Object.entries(variants)) {
    // The sink's own timer, then a hook that must not be called once the signal has aborted.
    for (const hooked of [false, true]) {
      if (hooked && name === "during the backoff") continue;
      const controller = new AbortController();
      const [step, options] = build(controller, {});
      let sleeps = 0;
      const sleep = hooked ? () => { sleeps += 1; return never(); } : undefined;
      const { sink, calls } = setup(step, { ...options, sleep });
      const startedAt = performance.now();
      const diagnostic = await sink(event(), { signal: controller.signal });
      assert.ok(performance.now() - startedAt < 100, name);
      assert.deepEqual(pick(diagnostic), [false, "aborted", null, 1, true], name);
      assert.deepEqual([calls.length, sleeps, diagnostic.retries], [1, 0, 0], name);
    }
  }
});

test("an abort after the final answer does not hide it", async () => {
  for (const [step, expected] of [[ok, [true, "ack", 200, 1, false]], [fail(401), [false, "auth_failed", 401, 1, false]]]) {
    const controller = new AbortController();
    abortOnceSettled(controller);
    assert.deepEqual(pick(await setup(step).sink(event(), { signal: controller.signal })), expected);
    assert.equal(controller.signal.aborted, true);
  }
});

test("waitUntil gets a promise that never rejects, and a broken one changes nothing", () => withoutUnhandledRejections(async () => {
  const pending = [];
  const context = { waitUntil(promise) { assert.equal(this, context); pending.push(promise); } };
  const { sink } = setup(fail(401));
  await sink(event(), context);
  await sink.reportWorkerHealth(idle(), context);
  assert.deepEqual(await Promise.all(pending), [undefined, undefined]);
  for (const waitUntil of [boom, async () => boom(), 7]) assert.equal((await setup().sink(event(), { waitUntil })).ok, true);
}));

test("real fetch: a confirmed event, then a body that stalls", async t => {
  const bodies = [];
  let closed = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    bodies.push([request.method, request.url, JSON.parse(body)]);
    response.on("close", () => { closed += 1; });
    response.writeHead(200, { "Content-Type": "application/json" });
    if (bodies.length === 1) response.end('{"status":"Ok"}');
    else response.write('{"status":');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const sink = createPostHogSink({
    host: `http://127.0.0.1:${server.address().port}`, allowLoopbackHttp: true, token: TOKEN, siteId: SITE, maxRetries: 0, timeoutMs: 500,
  });
  assert.deepEqual(pick(await sink(event(), { idempotencyKey: KEY })), [true, "ack", 200, 1, false]);
  assert.deepEqual(bodies[0], ["POST", "/i/v0/e/", { api_key: TOKEN, ...(await toPostHogEvent(event(), mapOptions())) }]);
  assert.deepEqual(pick(await sink(event())), [false, "timeout", null, 1, true]);
  while (closed < 2) await tick(); // the stalled connection was let go, not left open
});

// --- Runtime settings ----------------------------------------------------------

test("host, token and site functions are read for each delivery", async () => {
  const live = { host: HOST, token: "phc_first", siteId: "one.example" };
  const { sink, calls } = setup(ok, { host: () => live.host, token: () => live.token, siteId: () => live.siteId });
  await sink(event());
  Object.assign(live, { host: "https://second.example", token: "phc_second", siteId: "two.example" });
  await sink(event());
  assert.deepEqual(calls.map(({ url, body }) => [url, body.api_key, body.properties.marque_site]), [
    [`${HOST}/i/v0/e/`, "phc_first", "one.example"], ["https://second.example/i/v0/e/", "phc_second", "two.example"],
  ]);
});

test("missing, throwing and invalid runtime settings fail without a request, and are deferred", () => withoutUnhandledRejections(async () => {
  const rejected = () => Promise.reject(new Error("vault down"));
  const settings = { host: "host", token: "token", siteId: "site_id" };
  for (const [name, code] of Object.entries(settings)) {
    const cases = [
      ...[undefined, null, ""].map(value => [() => value, `missing_${code}`]),
      ...[boom, rejected, () => 7, () => "bad value"].map(getter => [getter, `invalid_${code}`]),
    ];
    if (name === "token") cases.push([() => "phx_personal", "invalid_token"]);
    for (const [getter, reason] of cases) {
      const { sink, calls } = setup(ok, { [name]: getter });
      const diagnostic = await sink(event(), { idempotencyKey: KEY });
      assert.deepEqual(pick(diagnostic), [false, reason, null, 0, false]);
      assert.equal(diagnostic.idempotencyKey, KEY);
      assert.equal(action(diagnostic), "defer");
      assert.equal(calls.length, 0);
    }
  }
}));

test("a call may name only a site the sink allows", async () => {
  const other = "other.example";
  const reasonFor = async (options, siteId) => {
    const { sink, calls } = setup(ok, options);
    const { reason } = await sink(event(), siteId === undefined ? undefined : { siteId });
    return reason === "ack" ? calls[0].body.properties.marque_site : reason;
  };
  const many = { siteId: undefined, allowedSiteIds: [SITE, other] };
  for (const [options, siteId, expected] of [
    [{}, undefined, SITE], [{}, SITE, SITE], [{}, other, "site_id_mismatch"], [{}, "Bad Site", "invalid_site_id"],
    [{ siteId: () => SITE }, other, "site_id_mismatch"],
    [many, undefined, "missing_site_id"], [many, SITE, SITE], [many, other, other], [many, "third.example", "site_id_mismatch"],
    [{ ...many, siteId: SITE }, undefined, SITE], [{ ...many, siteId: SITE }, other, other],
    [{ ...many, siteId: () => "third.example" }, undefined, "site_id_mismatch"],
  ]) assert.equal(await reasonFor(options, siteId), expected, inspect([options, siteId]));
  const { sink } = setup();
  assert.equal((await sink(event(), Object.defineProperty({}, "siteId", { get: boom }))).reason, "invalid_site_id");
});

test("a sink bound to one environment refuses the other", async () => {
  for (const [environment, other] of [["production", "test"], ["test", "production"]]) {
    const { sink, calls } = setup(ok, { environment });
    assert.equal((await sink(event({ environment }))).ok, true);
    const refused = await sink(event({ environment: other }));
    assert.deepEqual(pick(refused), [false, "environment_mismatch", null, 0, false]);
    assert.equal(action(refused), "defer");
    assert.equal(calls.length, 1);
  }
});

test("test run IDs come from the sink or the call, and never reach production", async () => {
  const staged = event({ environment: "test" });
  const { sink, calls } = setup(ok, { testRunId: () => "run-1" });
  await sink(staged);
  await sink(staged, { testRunId: "run-2" });
  assert.deepEqual(calls.map(({ body }) => body.properties.marque_test_run_id), ["run-1", "run-2"]);
  assert.deepEqual(pick(await sink(event())), [false, "invalid_test_run_id", null, 0, false]);
  assert.equal((await setup().sink(event(), { testRunId: "run-1" })).reason, "invalid_test_run_id");
  assert.equal((await setup().sink(staged, { testRunId: "" })).reason, "invalid_test_run_id");
  for (const testRunId of [boom, () => "bad run", async () => "run-1"]) {
    assert.equal((await setup(ok, { testRunId }).sink(staged)).reason, "invalid_test_run_id");
  }
  for (const unset of [undefined, null, ""]) {
    const state = setup(ok, { testRunId: () => unset });
    assert.equal((await state.sink(event())).ok, true);
    assert.ok(!("marque_test_run_id" in state.calls[0].body.properties));
  }
});

test("invalid events are never sent, and are dead-lettered", async () => {
  const hostile = Object.defineProperty(event(), "page", { get: boom, enumerable: true });
  for (const bad of [undefined, null, "x", [], {}, event({ extra: 1 }), event({ page: "/a?token=1" }), hostile]) {
    const { sink, calls } = setup();
    const diagnostic = await sink(bad, { idempotencyKey: KEY });
    assert.deepEqual(pick(diagnostic), [false, "invalid_event", null, 0, false]);
    assert.equal(action(diagnostic), "dead_letter");
    assert.equal(calls.length, 0);
  }
});

// --- Diagnostics ---------------------------------------------------------------

test("hooks get the frozen diagnostic, and a broken hook changes nothing", () => withoutUnhandledRejections(async () => {
  const seen = [];
  const hook = name => diagnostic => { seen.push([name, diagnostic.reason]); assert.ok(Object.isFrozen(diagnostic)); };
  const hooks = { onResult: hook("result"), onSuccess: hook("success"), onError: hook("error") };
  await setup(ok, hooks).sink(event());
  await setup(fail(401), hooks).sink(event());
  assert.deepEqual(seen, [["result", "ack"], ["success", "ack"], ["result", "auth_failed"], ["error", "auth_failed"]]);
  for (const broken of [boom, async () => boom()]) {
    assert.equal((await setup(ok, { onResult: broken, onSuccess: broken }).sink(event())).ok, true);
    assert.equal((await setup(fail(401), { onResult: broken, onError: broken }).sink(event())).reason, "auth_failed");
  }
}));

test("diagnostics never hold the host, token, headers, bodies or error text", async () => {
  const canary = "s3cr3t-canary";
  const leaky = () => {
    throw Object.defineProperty(new Error(canary), "stack", { get: () => assert.fail("read the stack") });
  };
  const steps = [
    ok, leaky, () => { throw canary; }, () => { throw Object.defineProperty({}, "name", { get: boom }); },
    text(canary), json({ type: canary, detail: canary }, 400), json({ status: canary }), fail(302, { Location: `https://${canary}.example` }),
    fail(429, { "Retry-After": canary, "X-Canary": canary }),
  ];
  for (const step of steps) {
    const { sink, results } = setup(step, { host: `https://${canary}.example`, token: `phc_${canary}` });
    for (const diagnostic of [await sink(event()), await sink.reportWorkerHealth(idle())]) {
      assert.ok(!inspect(diagnostic).includes("canary"), inspect(diagnostic));
      assert.deepEqual(Object.keys(diagnostic), DIAGNOSTIC_KEYS);
    }
    assert.equal(results.length, 2);
  }
});

// --- Worker health delivery ----------------------------------------------------

test("reportWorkerHealth sends one heartbeat, completing a raw snapshot from the sink", async () => {
  const { sink, calls } = setup(ok, { environment: "test", testRunId: "run-1" });
  const diagnostic = await sink.reportWorkerHealth({ status: "degraded", outboxPending: 4 }, { idempotencyKey: KEY });
  assert.deepEqual(pick(diagnostic), [true, "ack", 200, 1, false]);
  assert.equal(calls[0].url, `${HOST}/i/v0/e/`);
  const { api_key: apiKey, ...sent } = calls[0].body;
  assert.equal(apiKey, TOKEN);
  const snapshot = createWorkerHealthSnapshot({ site: SITE, environment: "test", status: "degraded", outboxPending: 4, ts: START });
  assert.deepEqual(sent, await toPostHogWorkerHealthEvent(snapshot, { idempotencyKey: KEY, testRunId: "run-1" }));
});

test("a finished snapshot is sent as it is", async () => {
  const { sink, calls } = setup();
  await sink.reportWorkerHealth(createWorkerHealthSnapshot(active({ workerId: "cron-1", ts: "2026-01-02T03:04:05Z" })));
  assert.equal(calls[0].body.timestamp, "2026-01-02T03:04:05Z");
  assert.equal(calls[0].body.distinct_id, "marque:v1:example.com:production:worker:cron-1");
});

test("heartbeats are limited to 5 minutes, and to 15 while healthy and idle", async () => {
  const state = setup();
  const at = async (minutes, snapshot, callOptions) => {
    state.clock = START + minutes * MINUTE;
    return (await state.sink.reportWorkerHealth({ ...snapshot, ts: undefined }, callOptions)).outcome;
  };
  assert.equal(await at(0, idle()), "delivered");
  assert.equal(await at(5, idle()), "skipped");
  assert.equal(await at(4.99, active()), "skipped");
  assert.equal(await at(5, active()), "delivered");
  assert.equal(await at(19.99, idle()), "skipped");
  assert.equal(await at(20, idle()), "delivered");
  assert.equal(await at(21, active({ status: "error" })), "skipped", "errors obey the limit too");
  assert.equal(await at(25, idle({ status: "error" })), "delivered");
  assert.equal(state.calls.length, 4);
  assert.equal(state.results.length, 4, "a skipped heartbeat calls no hook");

  const skipped = await state.sink.reportWorkerHealth(idle(), { idempotencyKey: KEY });
  assert.deepEqual(skipped, SKIPPED);
  assert.ok(Object.isFrozen(skipped));
});

test("any sign of work or trouble makes a snapshot active", async () => {
  const signs = [
    { status: "degraded" }, { status: "error" }, { outboxPending: 1 }, { outboxDeadLetter: 1 }, { lastErrorReason: "server_error" },
    ...["batchAttempted", "batchDelivered", "batchRetried", "batchDeferred", "batchDeadLettered", "batchFailed"].map(name => ({ [name]: 1 })),
  ];
  const stillIdle = [{}, { outboxPending: 0, outboxDeadLetter: 0 }, { runDurationMs: 9 }, { outboxOldestAgeSeconds: 0 }];
  const tenMinutesAgo = { lastEmittedAtMs: START - 10 * MINUTE };
  for (const sign of signs) assert.equal((await setup().sink.reportWorkerHealth(idle(sign), tenMinutesAgo)).outcome, "delivered", inspect(sign));
  for (const sign of stillIdle) assert.equal((await setup().sink.reportWorkerHealth(idle(sign), tenMinutesAgo)).outcome, "skipped", inspect(sign));
});

test("lastEmittedAtMs limits a worker that keeps no memory, and the later time wins", async () => {
  const outcome = async (lastEmittedAtMs, state = setup()) => (await state.sink.reportWorkerHealth(active(), { lastEmittedAtMs })).outcome;
  assert.equal(await outcome(START - 5 * MINUTE), "delivered");
  assert.equal(await outcome(START - 5 * MINUTE + 1), "skipped");
  for (const unusable of [undefined, null, NaN, Infinity, String(START)]) assert.equal(await outcome(unusable), "delivered", String(unusable));
  const state = setup();
  await state.sink.reportWorkerHealth(active());
  assert.equal(await outcome(0, state), "skipped", "an old stored time does not lift the sink's own limit");
});

test("two heartbeats at once send one, and only a real attempt starts the interval", async () => {
  // A key that must be hashed finishes later than a UUID, so cover every pairing.
  for (const keys of [[KEY, KEY], ["heartbeat-1", "heartbeat-2"], ["heartbeat-1", KEY], [undefined, "heartbeat-2"], Array(20).fill("heartbeat-1")]) {
    const both = setup();
    const outcomes = await Promise.all(keys.map(idempotencyKey => both.sink.reportWorkerHealth(active(), { idempotencyKey })));
    assert.equal(outcomes.filter(({ outcome }) => outcome === "delivered").length, 1);
    assert.equal(outcomes.filter(({ outcome }) => outcome === "skipped").length, keys.length - 1);
    assert.equal(both.calls.length, 1);
  }

  let token = "";
  const { sink } = setup(fail(401), { token: () => token });
  assert.equal((await sink.reportWorkerHealth(active())).reason, "missing_token");
  token = TOKEN;
  assert.equal((await sink.reportWorkerHealth(active(), { signal: AbortSignal.abort() })).reason, "aborted");
  assert.equal((await sink.reportWorkerHealth(active({ status: "bad" }))).reason, "invalid_event");
  assert.equal((await sink.reportWorkerHealth(active())).reason, "auth_failed");
  assert.equal((await sink.reportWorkerHealth(active())).reason, "health_rate_limited", "a failed attempt counts");

  const unlimited = setup(ok, { healthMinIntervalMs: 0, healthIdleIntervalMs: 0 });
  for (let i = 0; i < 3; i++) assert.equal((await unlimited.sink.reportWorkerHealth(idle())).outcome, "delivered");
});

test("reportWorkerHealth keeps the site, environment and snapshot rules, and never rejects", () => withoutUnhandledRejections(async () => {
  const finished = overrides => createWorkerHealthSnapshot(idle(overrides));
  const hostile = Object.defineProperty(idle(), "status", { get: boom, enumerable: true });
  const cases = [
    ...[undefined, null, 7, "x", {}, hostile, idle({ status: "fine" }), idle({ lastErrorReason: "Error: x" }), { ...finished(), extra: 1 },
      { ...finished(), schema: "marque.worker_health.v2" }].map(snapshot => [{}, snapshot, undefined, "invalid_event"]),
    [{ environment: "production" }, idle({ environment: "test" }), undefined, "environment_mismatch"],
    [{ environment: "test" }, finished(), undefined, "environment_mismatch"],
    [{}, idle({ site: "other.example" }), undefined, "site_id_mismatch"],
    [{}, idle({ site: "Bad Site" }), undefined, "invalid_site_id"],
    [{}, finished(), { siteId: "other.example" }, "site_id_mismatch"],
    [{ siteId: undefined, allowedSiteIds: [SITE] }, { status: "ok" }, undefined, "missing_site_id"],
    [{ siteId: undefined, allowedSiteIds: [SITE] }, { status: "ok" }, { siteId: SITE }, "ack"],
    [{}, idle(), { testRunId: "run-1" }, "invalid_test_run_id"],
    [{}, idle(), { idempotencyKey: "short" }, "idempotency_key_unavailable"],
    [{}, idle(), null, "ack"],
    [{ fetch: boom, maxRetries: 0 }, idle(), undefined, "network_error"],
  ];
  for (const [options, snapshot, callOptions, reason] of cases) {
    const { sink } = setup(ok, options);
    assert.equal((await sink.reportWorkerHealth(snapshot, callOptions)).reason, reason, inspect([options, snapshot, callOptions]));
  }
}));

// --- With Marque's collector and queue -----------------------------------------

const visit = () => new Request("https://site.example/pricing?", { headers: { "User-Agent": "Mozilla/5.0; Claude-User/1.0" } });

test("a collector delivers through the sink, and a failing one never touches the response", () => withoutUnhandledRejections(async () => {
  for (const [script, delivered] of [[ok, true], [fail(401), false], [boom, false]]) {
    const { sink, calls, results } = setup(script, { maxRetries: 0 });
    const pending = [];
    const collector = createAnalyticsCollector({ paths: ["/pricing"], pageAliases: { "/pricing": "pricing" }, onEvent: sink });
    const tracker = collector.startRequest(visit(), { waitUntil: promise => pending.push(promise) });
    const response = new Response("<p>hi</p>");
    const recorded = tracker.recordResponse(response, { rewritten: true });
    assert.equal(pending.length, 1);
    await Promise.all(pending);
    assert.equal(await response.text(), "<p>hi</p>");
    assert.equal(results[0].ok, delivered);
    assert.equal(calls[0].body.properties.marque_page, "pricing");
    assert.equal(calls[0].body.timestamp, recorded.ts);
    assert.ok(!calls[0].init.body.includes("Mozilla") && !calls[0].init.body.includes("site.example"));
  }
}));

/** An in-memory queue driver. */
function memoryQueue() {
  const waiting = [];
  const state = { waiting, acked: [], dead: [], nacked: [] };
  return Object.assign(state, {
    async enqueue({ body }) {
      waiting.push({ id: `m${state.waiting.length + 1}`, body, deliveryCount: 1 });
      return { ok: true };
    },
    receive: async ({ maxMessages }) => waiting.splice(0, maxMessages),
    ack: async message => { state.acked.push(message.id); return { ok: true }; },
    nack: async (message, { action: given, reason }) => {
      state.nacked.push([given, reason]);
      waiting.push({ ...message, deliveryCount: message.deliveryCount + 1 });
      return { ok: true };
    },
    deadLetter: async (message, { reason }) => { state.dead.push(reason); return { ok: true, acked: true }; },
  });
}

test("a queue worker redelivers with one UUID until PostHog confirms", async () => {
  const queue = memoryQueue();
  const { idempotencyKey } = await createQueueSink({ queue })(event());
  const { sink, calls } = setup([fail(503), fail(401), json({ status: "Ok", quota_limited: ["events"] }), text("<html>"), ok], { maxRetries: 0 });
  const worker = createQueueWorker({ queue, sink, waitTimeMs: 0 });
  for (let run = 0; run < 5; run++) await worker.drainOnce();
  assert.deepEqual(queue.nacked, [["retry", "server_error"], ["defer", "auth_failed"], ["defer", "quota_limited"], ["defer", "unconfirmed_ack"]]);
  assert.deepEqual([queue.acked, queue.waiting, queue.dead], [["m1"], [], []]);
  assert.deepEqual(calls.map(({ body }) => body.uuid), Array(5).fill(idempotencyKey));
});

test("a queue worker redelivers metrics unchanged, under the same UUID", async () => {
  const queue = memoryQueue();
  const sample = extended({ format: "markdown", processingUs: 0, compression: "gzip", compressedBytesBefore: 90, compressedBytesAfter: 120 });
  const { idempotencyKey } = await createQueueSink({ queue })(sample);
  const { sink, calls } = setup([fail(503), boom, ok], { maxRetries: 0 });
  const worker = createQueueWorker({ queue, sink, waitTimeMs: 0 });
  for (let run = 0; run < 3; run++) await worker.drainOnce();
  assert.deepEqual([queue.acked, queue.waiting, queue.dead], [["m1"], [], []]);
  const expected = { api_key: TOKEN, ...await toPostHogEvent(sample, mapOptions({ idempotencyKey })) };
  assert.equal(expected.properties.marque_compressed_bytes_saved, -30);
  assert.deepEqual(calls.map(({ body }) => body), Array(3).fill(expected));
});

test("a queue worker dead-letters bad events and defers misrouted ones", async () => {
  const queue = memoryQueue();
  const enqueue = createQueueSink({ queue });
  await enqueue(event());
  await enqueue(event({ environment: "test" }));
  const { sink } = setup(json({ type: "validation_error" }, 400), { environment: "production" });
  await createQueueWorker({ queue, sink, waitTimeMs: 0 }).drainOnce();
  assert.deepEqual([queue.dead, queue.nacked], [["client_error"], [["defer", "environment_mismatch"]]]);
});

test("a scheduled outbox worker settles its rows, then reports a heartbeat", async () => {
  const row = (id, siteId, overrides) => ({
    id, siteId, attempts: 0, body: serializeQueueEnvelope(createQueueEnvelope(event(overrides), { idempotencyKey: `outbox-row-${id}` })),
  });
  const rows = [row("1", SITE), row("2", "other.example"), row("3", "stranger.example"), { ...row("4", SITE), body: "{}" }];
  const { sink, calls } = setup([ok, fail(503), ok], { siteId: undefined, allowedSiteIds: [SITE, "other.example"], maxRetries: 0 });
  const settle = async ({ id, siteId, body, attempts }) => {
    const deliverer = createQueueDeliverer({ sink: (item, options) => sink(item, { ...options, siteId }) });
    return deliverer.deliver({ id, body, deliveryCount: attempts + 1 });
  };
  const decisions = [];
  for (const item of rows) decisions.push(await settle(item));
  assert.deepEqual(decisions.map(({ action: given, reason }) => [given, reason]), [
    ["ack", "ack"], ["retry", "server_error"], ["defer", "site_id_mismatch"], ["dead_letter", "invalid_keys"],
  ]);
  assert.deepEqual(calls.map(({ body }) => body.properties.marque_site), [SITE, "other.example"]);
  assert.equal(calls[0].body.uuid, await derivePostHogEventUuid("outbox-row-1"));

  const beat = await sink.reportWorkerHealth(
    { site: SITE, status: "degraded", batchAttempted: 4, batchDelivered: 1, batchRetried: 1, batchDeferred: 1, batchDeadLettered: 1 },
    { lastEmittedAtMs: START - 5 * MINUTE },
  );
  assert.equal(beat.outcome, "delivered");
  assert.equal(calls[2].body.event, "marque_worker_heartbeat");
});

// --- With a collector that observes agents -------------------------------------

const CANARY = "s3cr3t-canary";
/** A request full of text that must never get out. `family` is what the host says it verified. */
const agentVisit = (userAgent, headers = {}) => new Request("https://site.example/pricing?", {
  headers: { "User-Agent": `Mozilla/5.0 ${userAgent} (${CANARY})`, "X-Forwarded-For": "203.0.113.77", "X-Token": CANARY, Referer: `https://${CANARY}.example/`, ...headers },
});
const MARKDOWN = { Accept: "text/markdown, text/html;q=0.5" };
const markdownPage = () => new Response("# hi", { headers: { "Content-Type": "text/markdown; charset=utf-8" } });
const htmlPage = () => new Response("<p>hi</p>", { headers: { "Content-Type": "text/html" } });

/** Each visit, and the one event it gives, as [event, end of distinct_id, kind, verification, asked for Markdown, format], or null. */
const VISITS = [
  ["a named reader", agentVisit("Claude-User/1.0"), tracker => tracker.recordResponse(htmlPage(), { rewritten: true }),
    ["marque_reader_response", "Claude-User", "reader", "claimed", false, "html"]],
  ["a named reader that gets Markdown", agentVisit("ChatGPT-User/1.0", MARKDOWN), tracker => tracker.recordResponse(markdownPage(), { rewritten: true }),
    ["marque_reader_response", "ChatGPT-User", "reader", "claimed", true, "markdown"]],
  ["a reader with conflicting names", agentVisit("Claude-User/1.0 GPTBot/1.0"), tracker => tracker?.recordResponse(htmlPage(), { rewritten: false }), "conflict"],
  ["other agents with conflicting names", agentVisit("ExaUser/1.0 MistralAI-User/1.0"), tracker => tracker.recordResponse(htmlPage(), { rewritten: false, reason: "ambiguous_agent" }),
    ["marque_agent_observation", "agent:unknown", "unknown", "unknown", false, undefined]],
  ["a search crawler", agentVisit("OAI-SearchBot/1.0"), tracker => tracker.recordResponse(htmlPage(), { rewritten: false, reason: "crawler_not_eligible" }),
    ["marque_agent_observation", "agent:OAI-SearchBot", "search", "claimed", false, undefined]],
  ["an agent the host verified", agentVisit("ChatGPT-Agent/1.0", { "X-Test-Verified": "ChatGPT-Agent" }), tracker => tracker.recordResponse(htmlPage(), { rewritten: false, reason: "interactive_agent" }),
    ["marque_agent_observation", "agent:ChatGPT-Agent", "browser", "verified", false, undefined]],
  ["any client that asks for Markdown", agentVisit("curl/8.0", MARKDOWN), tracker => tracker.recordResponse(markdownPage(), { rewritten: true }),
    ["marque_agent_observation", "agent:unknown", "unknown", "unknown", true, "markdown"]],
  ["an error", agentVisit("FirecrawlAgent/1.0"), tracker => tracker.recordError(new Error(CANARY)),
    ["marque_agent_observation", "agent:FirecrawlAgent", "fetcher", "claimed", false, undefined]],
  ["an ordinary browser", agentVisit("Chrome/130.0", { Accept: "text/html,*/*;q=0.8" }), tracker => assert.equal(tracker, null), null],
];

/** Send each visit through a collector to `onEvent`, and wait for all of it. */
async function collectVisits(onEvent, visits = VISITS) {
  const pending = [];
  const collector = createAnalyticsCollector({
    paths: ["/pricing"], observeAgents: true, onEvent,
    // Stands in for the host: a real one never copies a header.
    getAgentEvidence: request => {
      const family = request.headers.get("x-test-verified");
      return family === null ? undefined : { host: { verified: true, family } };
    },
  });
  for (const [, request, record] of visits) record(collector.startRequest(request, { waitUntil: promise => pending.push(promise) }));
  await Promise.all(pending);
}

test("an observing collector gives one event per visit: a reader response for readers, an observation for the rest", async () => {
  for (const [label, ...visit] of VISITS) {
    const { sink, calls, results } = setup();
    await collectVisits(sink, [[label, ...visit]]);
    const expected = visit[2];
    assert.equal(calls.length, expected === null ? 0 : 1, label);
    assert.ok(results.every(({ ok: delivered }) => delivered), label);
    if (expected === null) continue;
    const [{ init, body }] = calls;
    const { properties } = body;
    if (expected === "conflict") {
      // Two names contradict each other, but this is still the same reader's one visit.
      assert.deepEqual([body.event, body.distinct_id, properties.marque_reader], ["marque_reader_response", "marque:v1:example.com:production:Claude-User", "Claude-User"]);
      assert.deepEqual([properties.marque_agent_kind, properties.marque_agent_verification, "marque_agent_family" in properties], ["unknown", "unknown", false]);
    } else {
      assert.deepEqual([
        body.event, body.distinct_id, properties.marque_agent_kind, properties.marque_agent_verification, properties.marque_prefers_markdown, properties.marque_format,
      ], [expected[0], `marque:v1:example.com:production:${expected[1]}`, ...expected.slice(2)], label);
    }
    assert.equal("marque_reader" in properties, body.event === "marque_reader_response", label);
    assert.ok(!("marque_metrics_schema" in properties), `${label}: nothing was measured`);
    assert.doesNotMatch(init.body + inspect(results), /canary|Mozilla|203\.0\.113|site\.example|curl|Chrome|text\/markdown|https?:/i, label);
  }
});

test("replaying every visit keeps its event, body and UUID, and never makes a second one", async () => {
  // What a queue does: store each event with a key, then send it until it is confirmed.
  const stored = [];
  await collectVisits(recorded => { stored.push([structuredClone(recorded), `visit-row-${stored.length}`]); });
  assert.equal(stored.length, VISITS.length - 1);
  const { sink, calls } = setup([...stored.map(() => fail(503)), ok], { maxRetries: 0 });
  for (let run = 0; run < 2; run++) for (const [recorded, idempotencyKey] of stored) await sink(recorded, { idempotencyKey });
  const [first, second] = [calls.slice(0, stored.length), calls.slice(stored.length)].map(half => half.map(({ body }) => body));
  assert.deepEqual(second, first);
  assert.equal(new Set(first.map(({ uuid }) => uuid)).size, stored.length);
  assert.equal(first.filter(({ event: name }) => name === "marque_reader_response").length, 3);
});

test("a queue worker redelivers every kind of visit with one UUID until PostHog confirms", async () => {
  const queue = memoryQueue();
  await collectVisits(createQueueSink({ queue }));
  const count = VISITS.length - 1;
  assert.equal(queue.waiting.length, count);
  const envelopes = queue.waiting.map(({ body }) => JSON.parse(body));
  assert.ok(!JSON.stringify(envelopes).includes("canary"));
  const { sink, calls } = setup([...envelopes.map(() => fail(503)), ok], { maxRetries: 0 });
  const worker = createQueueWorker({ queue, sink, waitTimeMs: 0 });
  for (let run = 0; run < 2 * count; run++) await worker.drainOnce();
  assert.deepEqual([queue.acked.length, queue.waiting, queue.dead], [count, [], []]);
  const sent = calls.map(({ body }) => JSON.stringify(body)).sort();
  const expected = await Promise.all(envelopes.map(async ({ event: item, idempotencyKey }) => (
    JSON.stringify({ api_key: TOKEN, ...await toPostHogEvent(item, mapOptions({ idempotencyKey })) }))));
  assert.deepEqual(sent, [...expected, ...expected].sort());
});

test("a queue worker sends responses, observations and actions as separate events, and redelivers each unchanged", async () => {
  const queue = memoryQueue();
  const samples = [event(), observation(), ...STAGES.map(stage => actionAt(stage, { reader: "Claude-User" }))];
  const names = ["marque_reader_response", "marque_agent_observation", ...STAGES.map(() => "marque_action")];
  const envelopes = samples.map((sample, i) => createQueueEnvelope(sample, { idempotencyKey: `mixed-row-${i}` }));
  for (const envelope of envelopes) await queue.enqueue({ body: serializeQueueEnvelope(envelope) });
  const { sink, calls } = setup([...samples.map(() => fail(503)), ok], { environment: "production", maxRetries: 0 });
  const worker = createQueueWorker({ queue, sink, waitTimeMs: 0 });
  for (let run = 0; run < 2 * samples.length; run++) await worker.drainOnce();
  assert.deepEqual([queue.acked.length, queue.waiting, queue.dead], [samples.length, [], []]);

  const byUuid = (a, b) => a.uuid.localeCompare(b.uuid);
  const expected = await Promise.all(samples.map(async (sample, i) => (
    { api_key: TOKEN, ...await toPostHogEvent(sample, mapOptions({ idempotencyKey: `mixed-row-${i}` })) })));
  assert.deepEqual(expected.map(({ event: name }) => name), names);
  assert.equal(new Set(expected.map(({ uuid }) => uuid)).size, samples.length);
  assert.equal(new Set(expected.map(({ distinct_id: distinctId }) => distinctId)).size, samples.length);
  assert.deepEqual(calls.map(({ body }) => body).sort(byUuid), [...expected, ...expected].sort(byUuid));
});
