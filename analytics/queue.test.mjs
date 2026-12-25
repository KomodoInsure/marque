import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import {
  classifyDeliveryOutcome, createQueueDeliverer, createQueueEnvelope, createQueueSink, createQueueWorker, DELIVERY_ACTIONS,
  isValidIdempotencyKey, MAX_QUEUE_ENVELOPE_BYTES, parseQueueEnvelope, POISON_CLIENT_STATUSES, QUEUE_DELIVERER_DEFAULTS,
  QUEUE_ENVELOPE_KEYS, QUEUE_ENVELOPE_SCHEMA, QUEUE_PRODUCER_REASONS, QUEUE_SINK_DEFAULTS, QUEUE_WORKER_DEFAULTS,
  serializeQueueEnvelope, validateQueueEnvelope,
} from "./queue.mjs";
import * as http from "./http.mjs";
import { createAnalyticsCollector } from "./index.mjs";
import { EVENT_KEYS } from "./schema.mjs";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const START = Date.UTC(2026, 11, 21, 17, 51, 16);
const KEY = "stored-key-1";

const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});
const envelope = (overrides = {}) => ({
  schema: "marque.queue.v1", idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:17Z", event: event(), ...overrides,
});
const message = (id, overrides = {}) => ({
  id, body: JSON.stringify(envelope({ idempotencyKey: `key-of-${id}`.padEnd(8, "-") })), deliveryCount: 1, ...overrides,
});
const keyOf = id => JSON.parse(message(id).body).idempotencyKey;

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
const tick = () => wait(5);
const boom = () => { throw new Error("boom"); };
const reject = () => Promise.reject(new Error("boom"));
const never = () => new Promise(() => {});

/** Resolve once `check()` is true. */
async function until(check, what = check) {
  for (let i = 0; i < 400; i += 1) {
    if (check()) return;
    await wait(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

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

const IMPORT_RE = /^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm;

/** Source of every module reachable from `url`, keyed by repository path. */
function runtimeGraph(url, seen = new Map()) {
  const name = url.href.slice(new URL("..", import.meta.url).href.length);
  if (seen.has(name)) return seen;
  const source = readFileSync(url, "utf8");
  seen.set(name, source);
  for (const [, spec] of source.matchAll(IMPORT_RE)) {
    assert.match(spec, /^\.\.?\//, `${name} imports ${spec}`);
    runtimeGraph(new URL(spec, url), seen);
  }
  return seen;
}

test("the queue's closure is schema and the core it reads, on Web APIs only, and index does not load it", () => {
  const graph = runtimeGraph(new URL("./queue.mjs", import.meta.url));
  assert.deepEqual([...graph.keys()].sort(), [
    "analytics/queue.mjs", "analytics/schema.mjs", "core/agents.mjs", "core/negotiation.mjs", "core/reader.mjs",
  ]);
  const forbidden = ['"node:', "'node:", "process.", "Buffer", "require(", "import(", "__dirname", "__filename", "global."];
  for (const [name, source] of graph) {
    for (const text of forbidden) assert.ok(!source.includes(text), `${name} contains ${text}`);
  }
  assert.deepEqual([...runtimeGraph(new URL("./index.mjs", import.meta.url)).keys()].sort(), [
    "analytics/index.mjs", "analytics/schema.mjs", "analytics/sinks.mjs", "core/agents.mjs", "core/negotiation.mjs", "core/policy.mjs",
    "core/reader.mjs",
  ]);
});

test("constants and defaults are frozen and in contract order", () => {
  assert.equal(QUEUE_ENVELOPE_SCHEMA, "marque.queue.v1");
  assert.equal(MAX_QUEUE_ENVELOPE_BYTES, 4096);
  assert.deepEqual(QUEUE_ENVELOPE_KEYS, ["schema", "idempotencyKey", "enqueuedAt", "event"]);
  assert.deepEqual(QUEUE_SINK_DEFAULTS, { timeoutMs: 2000, maxRetries: 0, maxTotalMs: 5000, baseDelayMs: 100, maxDelayMs: 1000 });
  assert.deepEqual(QUEUE_DELIVERER_DEFAULTS, { maxDeliveries: 5, defaultRetryDelayMs: 1000, maxRetryDelayMs: 60000, concurrency: 1 });
  assert.deepEqual(QUEUE_WORKER_DEFAULTS, {
    batchSize: 10, concurrency: 1, waitTimeMs: 1000, claimIdleMs: 30000, claimIntervalMs: 5000, maxDeliveries: 5,
    defaultRetryDelayMs: 1000, maxRetryDelayMs: 60000, deferDelayMs: 5000, emptyPollDelayMs: 50, errorBackoffMs: 500,
    maxBackoffMs: 10000, stopOnDefer: false,
  });
  assert.deepEqual(QUEUE_PRODUCER_REASONS, [
    "enqueued", "invalid_event", "idempotency_key_unavailable", "queue_timeout", "queue_overloaded", "queue_auth_failed",
    "queue_misconfigured", "queue_rejected", "queue_unavailable", "queue_unconfirmed_ack", "queue_error",
  ]);
  assert.deepEqual(DELIVERY_ACTIONS, ["ack", "retry", "defer", "dead_letter"]);
  assert.deepEqual(POISON_CLIENT_STATUSES, [400, 409, 413, 415]);
  for (const value of [
    QUEUE_ENVELOPE_KEYS, QUEUE_SINK_DEFAULTS, QUEUE_DELIVERER_DEFAULTS, QUEUE_WORKER_DEFAULTS, QUEUE_PRODUCER_REASONS,
    DELIVERY_ACTIONS, POISON_CLIENT_STATUSES,
  ]) assert.ok(Object.isFrozen(value));
});

test("the key contract is exactly the HTTP sink's", () => {
  const values = [
    "abcdefgh", "A.b_c-12", "a".repeat(128), "short", "a".repeat(129), "has space1", "abcdefgh\n", "\nabcdefgh", "ключключ", "abcdefg/",
    "", null, undefined, 12345678, ["abcdefgh"], {}, crypto.randomUUID(),
  ];
  for (const value of values) assert.equal(isValidIdempotencyKey(value), http.isValidIdempotencyKey(value), String(value));
  assert.deepEqual(values.map(isValidIdempotencyKey).filter(Boolean).length, 4);
});

// --- Envelope ------------------------------------------------------------------

test("an envelope is a clean copy with one key and a timestamp", () => {
  const shuffled = Object.fromEntries(Object.entries(event()).reverse());
  const made = createQueueEnvelope(shuffled, { idempotencyKey: KEY, enqueuedAt: START + 1999 });
  assert.deepEqual(made, envelope());
  assert.deepEqual([Object.keys(made), Object.keys(made.event)], [[...QUEUE_ENVELOPE_KEYS], [...EVENT_KEYS]]);
  assert.notEqual(made.event, shuffled);
  assert.equal(Object.getPrototypeOf(made), Object.prototype);

  const [first, second] = [createQueueEnvelope(event()), createQueueEnvelope(event())];
  for (const { idempotencyKey } of [first, second]) assert.match(idempotencyKey, UUID_V4);
  assert.notEqual(first.idempotencyKey, second.idempotencyKey);
  assert.equal(createQueueEnvelope(event(), { generateIdempotencyKey: () => "generated-1" }).idempotencyKey, "generated-1");

  assert.equal(createQueueEnvelope(event(), { now: () => START }).enqueuedAt, "2026-12-21T17:51:16Z");
  assert.equal(createQueueEnvelope(event(), { now: () => START, enqueuedAt: "2026-01-02T03:04:05Z" }).enqueuedAt, "2026-01-02T03:04:05Z");
  for (const now of [boom, () => NaN, 7]) assert.equal(validateQueueEnvelope(createQueueEnvelope(event(), { now })).ok, true);
});

test("an invalid event or an explicit bad key gives null, never a replacement", () => withoutUnhandledRejections(async () => {
  for (const bad of [null, undefined, "x", {}, event({ extra: 1 }), event({ page: "/a?b=1" }), Object.defineProperty(event(), "page", { get: boom, enumerable: true })]) {
    assert.equal(createQueueEnvelope(bad), null);
  }
  for (const idempotencyKey of [null, "", "short", "bad key\r\n", "a".repeat(129), 12345678, reject()]) {
    assert.equal(createQueueEnvelope(event(), { idempotencyKey, generateIdempotencyKey: () => assert.fail("generated a key") }), null);
  }
  assert.equal(createQueueEnvelope(event(), { get idempotencyKey() { return boom(); } }), null);
  for (const generateIdempotencyKey of [boom, reject, () => null, () => "short"]) {
    assert.equal(createQueueEnvelope(event(), { generateIdempotencyKey }), null);
  }
}));

test("keys come from getRandomValues without randomUUID, and never from Math.random", t => {
  const real = globalThis.crypto;
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  t.after(() => Object.defineProperty(globalThis, "crypto", original));
  const use = value => Object.defineProperty(globalThis, "crypto", { value, configurable: true });
  t.mock.method(Math, "random", () => assert.fail("Math.random used for a key"));
  use({ getRandomValues: array => real.getRandomValues(array) });
  assert.match(createQueueEnvelope(event()).idempotencyKey, UUID_V4);
  for (const source of [undefined, {}, { randomUUID: boom }]) {
    use(source);
    assert.equal(createQueueEnvelope(event()), null);
  }
});

test("validation is strict, with a fixed code for each fault", () => {
  assert.deepEqual(validateQueueEnvelope(envelope()), { ok: true });
  const { schema: _, ...missing } = envelope();
  const hidden = Object.defineProperty(envelope(), "schema", { enumerable: false });
  for (const [value, reason] of [
    ...[null, undefined, "x", 7, [], new Map(), Object.assign(Object.create(null), envelope()), Object.create(envelope()), new Date()]
      .map(value => [value, "not_plain_object"]),
    [new Proxy(envelope(), { getPrototypeOf: boom }), "not_plain_object"],
    [new Proxy(envelope(), { ownKeys: boom }), "not_plain_object"],
    [Object.defineProperty(envelope(), "event", { get: boom, enumerable: true }), "not_plain_object"],
    [{}, "invalid_keys"], [missing, "invalid_keys"], [hidden, "invalid_keys"], [envelope({ extra: 1 }), "invalid_keys"],
    [envelope({ [Symbol("s")]: 1 }), "invalid_keys"], [JSON.parse(JSON.stringify(envelope()).replace("{", '{"__proto__":{},')), "invalid_keys"],
    ...["marque.queue.v2", "", null].map(schema => [envelope({ schema }), "invalid_schema"]),
    ...["short", null, "bad key 1", 1].map(idempotencyKey => [envelope({ idempotencyKey }), "invalid_idempotency_key"]),
    ...[
      "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2026-12-21T24:00:00Z", "2026-12-21T17:51:16.000Z", "2026-12-21T17:51:16+00:00",
      "2026-12-21", START, null, new Date(START),
    ].map(enqueuedAt => [envelope({ enqueuedAt }), "invalid_enqueued_at"]),
    ...[null, {}, event({ page: "/a?b" }), event({ extra: 1 }), JSON.stringify(event())].map(e => [envelope({ event: e }), "invalid_event"]),
  ]) assert.deepEqual(validateQueueEnvelope(value), { ok: false, reason }, inspect(value));
});

test("serializing is canonical, and parsing returns a clean copy", () => {
  const shuffled = Object.fromEntries(Object.entries(envelope({ event: Object.fromEntries(Object.entries(event()).reverse()) })).reverse());
  const text = serializeQueueEnvelope(shuffled);
  assert.equal(text, JSON.stringify(envelope()));
  assert.equal(serializeQueueEnvelope(envelope({ schema: "x" })), null);
  for (const input of [text, shuffled]) {
    const parsed = parseQueueEnvelope(input);
    assert.deepEqual(parsed, { ok: true, envelope: envelope() });
    assert.equal(JSON.stringify(parsed.envelope), text);
    assert.notEqual(parsed.envelope.event, shuffled.event);
  }
  // The largest event the contract allows fits.
  const largest = event({ page: `/${"a".repeat(254)}`, htmlBytesBefore: Number.MAX_SAFE_INTEGER, htmlBytesAfter: Number.MAX_SAFE_INTEGER });
  assert.ok(serializeQueueEnvelope(envelope({ idempotencyKey: "k".repeat(128), event: largest })) !== null);
});

test("a value that changes between reads cannot get past validation", () => {
  let reads = 0;
  const shifty = Object.defineProperty(event(), "page", { get: () => (reads++ < 1 ? "/pricing" : "/a?token=secret"), enumerable: true });
  assert.equal(createQueueEnvelope(shifty), null);
  for (const run of [serializeQueueEnvelope, value => parseQueueEnvelope(value).envelope ?? null]) {
    for (let allowed = 0; allowed < 8; allowed += 1) {
      let count = 0;
      const value = Object.defineProperty(envelope(), "idempotencyKey", { get: () => (count++ < allowed ? KEY : "bad key"), enumerable: true });
      const result = run(value);
      assert.ok(result === null || !JSON.stringify(result).includes("bad key"), String(allowed));
    }
  }
});

test("parsing checks the size before the JSON, in UTF-8 bytes", t => {
  const parse = t.mock.method(JSON, "parse");
  const padded = bytes => JSON.stringify(envelope()).padEnd(bytes, " ");
  assert.equal(parseQueueEnvelope(padded(4096)).ok, true);
  const calls = parse.mock.callCount();
  for (const tooLarge of [padded(4097), "é".repeat(2049), "x".repeat(10_000_000)]) {
    assert.deepEqual(parseQueueEnvelope(tooLarge), { ok: false, reason: "payload_too_large" });
  }
  assert.equal(parse.mock.callCount(), calls, "parsed an oversized text");
  assert.deepEqual(parseQueueEnvelope(envelope({ extra: "é".repeat(2049) })), { ok: false, reason: "payload_too_large" });
});

test("parsing rejects other input with fixed codes and never throws", () => {
  const cyclic = envelope();
  cyclic.event = cyclic;
  for (const [input, reason] of [
    ["", "invalid_json"], ["{", "invalid_json"], ["secret-canary", "invalid_json"],
    ["null", "not_plain_object"], ["[]", "not_plain_object"], ["7", "not_plain_object"], ["{}", "invalid_keys"],
    ...[null, undefined, 7, true, [], new Map(), new Uint8Array(4), boom, Object.create(null), new Proxy({}, { getPrototypeOf: boom })]
      .map(input => [input, "invalid_payload"]),
    [cyclic, "invalid_event"], [envelope({ event: 1n }), "invalid_event"], [envelope({ toJSON: 1 }), "invalid_keys"],
    [Object.defineProperty(envelope(), "event", { get: boom, enumerable: true }), "not_plain_object"],
  ]) assert.deepEqual(parseQueueEnvelope(input), { ok: false, reason });
});

// --- Producer ------------------------------------------------------------------

const stored = () => ({ ok: true, messageId: "1-0" });

/** A queue sink on a fake clock. `script` holds one function per attempt, and its last entry repeats. */
function producer(script = [stored], options = {}) {
  const state = { calls: [], sleeps: [], results: [], clock: START };
  const steps = Array.isArray(script) ? script : [script];
  const queue = {
    name: "memory",
    enqueue(item, context) {
      assert.equal(this, queue);
      state.calls.push({ item, context });
      return steps[Math.min(state.calls.length, steps.length) - 1](item, context);
    },
  };
  const sink = createQueueSink({
    queue,
    now: () => state.clock,
    sleep: async ms => { state.sleeps.push(ms); state.clock += ms; },
    random: () => 1,
    onResult: diagnostic => { state.results.push(diagnostic); },
    ...options,
  });
  return Object.assign(state, { sink });
}

const pickEnqueue = ({ ok, reason, attempts, retryable }) => [ok, reason, attempts, retryable];

/** The configuration error of `create`, after checking it is a TypeError that does not quote the secret. */
function configError(create, options) {
  let error;
  try {
    create(options);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof TypeError, `accepted ${inspect(options)}`);
  assert.match(error.message, /^marque: queue /);
  assert.ok(!inspect(error).includes("s3cr3t"));
  return error.message;
}

test("queue sink configuration is checked, without quoting values", () => {
  const base = { queue: { enqueue: stored } };
  for (const options of [undefined, null, "x"]) configError(createQueueSink, options);
  for (const queue of [undefined, null, "redis://:s3cr3t@host", {}, { enqueue: "s3cr3t" }]) {
    assert.match(configError(createQueueSink, { queue }), /"queue"/);
  }
  for (const [name, values] of Object.entries({
    timeoutMs: [0, 30_001], maxRetries: [-1, 6], maxTotalMs: [0, 60_001], baseDelayMs: [-1, 30_001], maxDelayMs: [-1, 30_001],
  })) {
    for (const value of [...values, 1.5, NaN, "s3cr3t", null]) assert.match(configError(createQueueSink, { ...base, [name]: value }), new RegExp(name));
  }
  assert.match(configError(createQueueSink, { ...base, baseDelayMs: 500, maxDelayMs: 499 }), /maxDelayMs/);
  for (const name of ["onResult", "onSuccess", "onError", "now", "sleep", "random", "generateIdempotencyKey"]) {
    for (const value of [1, "s3cr3t", {}]) assert.match(configError(createQueueSink, { ...base, [name]: value }), new RegExp(name));
    for (const value of [undefined, null]) assert.equal(typeof createQueueSink({ ...base, [name]: value }), "function");
  }
});

test("an event is stored once, as a frozen envelope and its text", async () => {
  const { sink, calls, results } = producer();
  const diagnostic = await sink(event(), { idempotencyKey: KEY });
  assert.deepEqual(diagnostic, {
    ok: true, outcome: "enqueued", reason: "enqueued", attempts: 1, retries: 0, retryable: false, durationMs: 0,
    idempotencyKey: KEY, messageId: "1-0", driver: "memory",
  });
  assert.ok(Object.isFrozen(diagnostic));
  assert.deepEqual(results, [diagnostic]);
  const [{ item, context }] = calls;
  assert.deepEqual(item, { envelope: envelope({ enqueuedAt: "2026-12-21T17:51:16Z" }), body: JSON.stringify(item.envelope), idempotencyKey: KEY });
  for (const value of [item, item.envelope, item.envelope.event]) assert.ok(Object.isFrozen(value));
  assert.deepEqual(parseQueueEnvelope(item.body), { ok: true, envelope: item.envelope });
  assert.deepEqual([context.signal instanceof AbortSignal, context.timeoutMs], [true, 2000]);
});

test("only an exact ok: true is a stored event", async () => {
  for (const result of [undefined, null, true, "1-0", 1, {}, { messageId: "1-0" }, { ok: 1, messageId: "1-0" }, { ok: "true" }, [], Object.defineProperty({}, "ok", { get: boom })]) {
    const { sink, calls } = producer(() => result, { maxRetries: 2 });
    const diagnostic = await sink(event());
    assert.deepEqual(pickEnqueue(diagnostic), [false, "queue_unconfirmed_ack", 1, false], inspect(result));
    assert.deepEqual([diagnostic.outcome, diagnostic.messageId, calls.length], ["failed", null, 1]);
  }
  for (const [messageId, reported] of [["a".repeat(128), "a".repeat(128)], ["a".repeat(129), null], ["", null], ["a b", null], [7, null], [undefined, null]]) {
    const diagnostic = await producer(() => ({ ok: true, messageId })).sink(event());
    assert.deepEqual([diagnostic.ok, diagnostic.messageId], [true, reported]);
  }
  for (const [name, reported] of [["redis", "redis"], ["Redis", null], ["a".repeat(33), null], [7, null], [undefined, null]]) {
    assert.equal((await createQueueSink({ queue: { name, enqueue: stored } })(event())).driver, reported);
  }
});

test("a driver's refusal keeps only an allowed reason, and never \"enqueued\"", async () => {
  for (const reason of QUEUE_PRODUCER_REASONS.filter(r => r !== "enqueued")) {
    for (const retryable of [true, false]) {
      assert.deepEqual(pickEnqueue(await producer(() => ({ ok: false, reason, retryable })).sink(event())), [false, reason, 1, retryable]);
    }
  }
  for (const reason of ["enqueued", "redis://:s3cr3t@host", "s3cr3t", undefined, 7]) {
    assert.deepEqual(pickEnqueue(await producer(() => ({ ok: false, reason, retryable: false })).sink(event())), [false, "queue_error", 1, false]);
  }
  for (const [reason, retryable] of [["queue_timeout", true], ["queue_unavailable", true], ["queue_overloaded", true], ["queue_auth_failed", false], ["queue_rejected", false]]) {
    assert.equal((await producer(() => ({ ok: false, reason })).sink(event())).retryable, retryable, reason);
  }
});

test("thrown errors are classified by name and code only", () => withoutUnhandledRejections(async () => {
  const error = fields => {
    const made = Object.assign(new Error("redis://:s3cr3t@host timed out"), fields);
    for (const name of ["message", "stack"]) Object.defineProperty(made, name, { get: () => assert.fail(`read ${name}`) });
    return made;
  };
  for (const [thrown, reason, retryable] of [
    [error({ name: "TimeoutError" }), "queue_timeout", true], [error({ name: "AbortError" }), "queue_timeout", true],
    [error({ code: "ETIMEDOUT" }), "queue_timeout", true], [error({ code: "ECONNREFUSED" }), "queue_unavailable", true],
    [error({ code: "queue_auth_failed" }), "queue_auth_failed", false], [error({ code: "enqueued" }), "queue_error", true],
    [error({ code: "s3cr3t" }), "queue_error", true], [error({}), "queue_error", true], [null, "queue_error", true], ["s3cr3t", "queue_error", true],
    [Object.defineProperty({}, "name", { get: boom }), "queue_error", true],
  ]) {
    for (const fail of [() => { throw thrown; }, () => Promise.reject(thrown)]) {
      const { sink, results } = producer(fail);
      const diagnostic = await sink(event());
      assert.deepEqual(pickEnqueue(diagnostic), [false, reason, 1, retryable]);
      assert.ok(!inspect([diagnostic, results], { showHidden: true }).includes("s3cr3t"));
    }
  }
}));

test("retries store the same key and body, with capped backoff", async () => {
  const down = () => ({ ok: false, reason: "queue_unavailable" });
  const { sink, calls, sleeps } = producer([down, boom, stored], { maxRetries: 5 });
  const mine = event();
  const pending = sink(mine);
  mine.page = "/changed";
  assert.deepEqual(pickEnqueue(await pending), [true, "enqueued", 3, false]);
  assert.deepEqual(sleeps, [100, 200]);
  assert.equal(new Set(calls.map(c => c.item)).size, 1);
  assert.equal(calls[0].item.envelope.event.page, "/pricing");

  const exhausted = producer(down, { maxRetries: 5, maxDelayMs: 300 });
  assert.deepEqual(pickEnqueue(await exhausted.sink(event())), [false, "queue_unavailable", 6, true]);
  assert.deepEqual(exhausted.sleeps, [100, 200, 300, 300, 300]);
  assert.equal(exhausted.results.length, 1);

  assert.equal((await producer(down).sink(event())).attempts, 1, "no retries by default");
  const permanent = producer(() => ({ ok: false, reason: "queue_auth_failed" }), { maxRetries: 5 });
  assert.equal((await permanent.sink(event())).attempts, 1);
});

test("an unusable event or key stores nothing", async () => {
  for (const bad of [null, undefined, {}, event({ extra: 1 })]) {
    const { sink, calls } = producer();
    const diagnostic = await sink(bad, { idempotencyKey: KEY });
    assert.deepEqual([...pickEnqueue(diagnostic), diagnostic.idempotencyKey, calls.length], [false, "invalid_event", 0, false, null, 0]);
  }
  for (const idempotencyKey of [null, "", "short", "bad key\r\n"]) {
    const { sink, calls } = producer(stored, { generateIdempotencyKey: () => assert.fail("generated a key") });
    assert.deepEqual([...pickEnqueue(await sink(event(), { idempotencyKey })), calls.length], [false, "idempotency_key_unavailable", 0, false, 0]);
  }
  assert.equal((await producer(stored, { generateIdempotencyKey: boom }).sink(event())).reason, "idempotency_key_unavailable");
});

test("each attempt is aborted at its timeout, even when the driver ignores the signal", () => withoutUnhandledRejections(async () => {
  let rejectLate;
  const { sink, calls } = producer(() => new Promise((_, no) => { rejectLate = no; }), { timeoutMs: 10, maxRetries: 1 });
  assert.deepEqual(pickEnqueue(await sink(event())), [false, "queue_timeout", 2, true]);
  assert.deepEqual(calls.map(c => c.context.signal.aborted), [true, true]);
  rejectLate(new Error("late"));
  const obedient = producer((_, { signal }) => new Promise((__, no) => { signal.addEventListener("abort", () => no(signal.reason)); }), { timeoutMs: 10 });
  assert.equal((await obedient.sink(event())).reason, "queue_timeout");
}));

test("maxTotalMs bounds attempts and waits, even when the sleep hook hangs", async t => {
  const active = new Set();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  t.mock.method(globalThis, "setTimeout", (...args) => { const id = set(...args); active.add(id); return id; });
  t.mock.method(globalThis, "clearTimeout", id => { active.delete(id); clear(id); });
  const down = () => ({ ok: false, reason: "queue_unavailable" });
  const started = performance.now();
  const hung = producer(down, { now: undefined, maxRetries: 3, baseDelayMs: 1, maxDelayMs: 1, maxTotalMs: 30, sleep: never });
  const diagnostic = await hung.sink(event());
  assert.deepEqual(pickEnqueue(diagnostic), [false, "queue_unavailable", 1, true]);
  assert.ok(performance.now() - started < 3000);
  active.clear(); // the timer that just fired

  const slept = producer(down, { maxRetries: 3, sleep: async () => { slept.clock += 60_000; } });
  assert.equal((await slept.sink(event())).attempts, 1);
  const short = producer(down, { maxRetries: 3, maxTotalMs: 100 });
  assert.deepEqual([(await short.sink(event())).attempts, short.sleeps], [1, []]);
  await producer([down, stored], { maxRetries: 3 }).sink(event());
  assert.equal(active.size, 0, "a timer was left behind");
  for (const sleep of [boom, reject]) {
    assert.equal((await producer(down, { maxRetries: 2, sleep }).sink(event())).attempts, 3);
  }
});

test("callbacks and broken hooks never change the outcome", () => withoutUnhandledRejections(async () => {
  for (const [step, name] of [[stored, "onSuccess"], [() => ({ ok: false }), "onError"]]) {
    const seen = [];
    const diagnostic = await producer(step, {
      onResult: d => { seen.push(["onResult", d]); boom(); },
      onSuccess: d => { seen.push(["onSuccess", d]); return reject(); },
      onError: d => { seen.push(["onError", d]); return reject(); },
    }).sink(event());
    assert.deepEqual(seen, [["onResult", diagnostic], [name, diagnostic]]);
    assert.equal(seen[0][1], diagnostic);
  }
  for (const now of [boom, reject, () => NaN]) assert.equal((await producer(stored, { now }).sink(event())).ok, true);
}));

test("waitUntil gets the pending enqueue, from a direct call and through a collector", () => withoutUnhandledRejections(async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { sink, results } = producer(async () => { await gate; return stored(); });
  const waited = [];
  const waitUntil = promise => { waited.push(promise); };

  const direct = sink(event(), { waitUntil });
  assert.equal(waited.length, 1);

  const collector = createAnalyticsCollector({ paths: ["/pricing"], onEvent: sink });
  const request = new Request("https://aster.example/pricing", { headers: { "User-Agent": "Claude-User/1.0" } });
  collector.startRequest(request, { waitUntil }).recordResponse(new Response("<p>hi</p>", { headers: { "Content-Type": "text/html" } }));
  assert.deepEqual([waited.length, results.length], [2, 0], "served before the event was stored");
  release();
  await Promise.all(waited);
  assert.equal((await direct).ok, true);
  assert.equal(results.length, 2);

  for (const bad of [boom, reject, 7]) assert.equal((await producer().sink(event(), { waitUntil: bad })).ok, true);
  const failing = producer(reject, { onResult: boom });
  const tracker = createAnalyticsCollector({ paths: ["/pricing"], onEvent: failing.sink }).startRequest(request, {});
  tracker.recordResponse(new Response("x"));
}));

// --- Classification ------------------------------------------------------------

/** The diagnostic the real HTTP sink produces for one response. */
async function httpResult(respond, options = {}) {
  let clock = START;
  const sink = http.createHttpSink({
    url: "https://collector.example/v1", token: "token-1", maxRetries: 0, now: () => clock, sleep: async ms => { clock += ms; }, fetch: async (_, init) => respond(init), ...options,
  });
  return sink(options.event ?? event(), { idempotencyKey: KEY, ...options.call });
}
const status = (code, headers = {}) => init => new Response(null, { status: code, headers: { "Idempotency-Key": init.headers["Idempotency-Key"], ...headers } });

test("every HTTP sink outcome maps to one action", async () => {
  const timeout = () => { throw new DOMException("x", "TimeoutError"); };
  const jumpingClock = () => { let reads = 0; return () => START + (reads++ === 0 ? 0 : 60_000); };
  const cases = [
    ...[200, 201, 204].map(code => ["ack", "ack", status(code)]),
    ...[400, 409, 413, 415].map(code => ["dead_letter", "client_error", status(code)]),
    ["dead_letter", "invalid_event", status(200), { event: {} }],
    ...[404, 405, 422].map(code => ["defer", "client_error", status(code)]),
    ...[401, 403].map(code => ["defer", "auth_failed", status(code)]),
    ["defer", "unconfirmed_ack", () => new Response("ok")], ["defer", "unconfirmed_status", status(202)],
    ["defer", "redirect_not_allowed", status(302)], ["defer", "permanent_server_error", status(501)],
    ["defer", "missing_url", status(200), { url: () => "" }], ["defer", "invalid_url", status(200), { url: () => "http://x.example" }],
    ["defer", "missing_token", status(200), { token: () => "" }], ["defer", "invalid_token", status(200), { token: () => "a b" }],
    ["defer", "idempotency_key_unavailable", status(200), { call: { idempotencyKey: "bad" } }],
    ["retry", "timeout", status(408)], ["retry", "rate_limited", status(429)],
    ...[500, 502, 503, 504].map(code => ["retry", "server_error", status(code)]),
    ["retry", "timeout", timeout], ["retry", "network_error", boom],
    ["retry", "aborted", status(200), { call: { signal: AbortSignal.abort() } }],
    ["retry", "budget_exhausted", status(200), { now: jumpingClock() }],
    ["retry", "retry_after_exceeds_budget", status(429, { "Retry-After": "3600" }), { maxRetries: 1 }, 3_600_000],
    ["retry", "rate_limited", status(429, { "Retry-After": "7" }), {}, 7000],
  ];
  for (const [action, reason, respond, options, retryAfterMs = null] of cases) {
    const diagnostic = await httpResult(respond, options);
    const outcome = classifyDeliveryOutcome(diagnostic, KEY);
    assert.deepEqual(outcome, { action, reason, retryable: action === "retry", poison: action === "dead_letter", retryAfterMs }, reason);
    assert.ok(Object.isFrozen(outcome) && DELIVERY_ACTIONS.includes(action));
  }
  const documented = readFileSync(new URL("./http.mjs", import.meta.url), "utf8").matchAll(/(?:permanent|transient)\("([a-z_]+)"/g);
  const covered = new Set(cases.map(([, reason]) => reason));
  for (const [, reason] of documented) assert.ok(covered.has(reason), `${reason} is not covered`);
});

test("a claimed ACK that contradicts itself is deferred, never acknowledged", async () => {
  const ack = { ok: true, reason: "ack", status: 200, idempotencyKey: KEY, outcome: "delivered", retryable: false };
  assert.equal(classifyDeliveryOutcome(ack, KEY).action, "ack");
  assert.equal(classifyDeliveryOutcome(ack).action, "ack");
  assert.equal(classifyDeliveryOutcome({ ok: true, reason: "ack", status: 201 }).action, "ack");
  const contradictions = [
    { idempotencyKey: "other-example-key" }, { idempotencyKey: undefined }, { idempotencyKey: null }, { status: 503 }, { status: 202 },
    { status: undefined }, { status: "200" }, { outcome: "failed" }, { retryable: true }, { ok: false }, { ok: 1 }, { reason: "server_error" },
  ];
  for (const change of contradictions) {
    const claimed = { ...ack, ...change };
    const deferred = { action: "defer", reason: "unconfirmed_ack", retryable: false, poison: false, retryAfterMs: null };
    assert.deepEqual(classifyDeliveryOutcome(claimed, KEY), deferred, inspect(change));
    const batch = await createQueueDeliverer({ sink: async () => claimed })
      .deliverBatch([message("a", { body: envelope() })], { onAck: () => assert.fail("acknowledged") });
    assert.deepEqual([batch.acknowledgedIds, batch.failedIds, batch.results[0].reason], [[], ["a"], "unconfirmed_ack"]);
  }
  assert.equal(classifyDeliveryOutcome({ ...ack, idempotencyKey: "bad" }).action, "defer");
});

test("unusable diagnostics are deferred with a fixed reason", () => {
  for (const value of [undefined, null, "x", {}, { ok: false, reason: "https://s3cr3t.example/" }, Object.defineProperty({}, "ok", { get: boom })]) {
    assert.deepEqual(classifyDeliveryOutcome(value), { action: "defer", reason: "unknown", retryable: false, poison: false, retryAfterMs: null });
  }
  for (const [ms, want] of [[0, 0], [1.2, 2], [Infinity, null], [-1, null], ["5", null], [1e300, Number.MAX_SAFE_INTEGER]]) {
    assert.equal(classifyDeliveryOutcome({ ok: false, retryable: true, reason: "timeout", retryAfterMs: ms }).retryAfterMs, want);
  }
});

// --- Deliverer -----------------------------------------------------------------

const diagnostic = (reason, code, extra = {}) => (_, { idempotencyKey }) => ({
  ok: reason === "ack", outcome: reason === "ack" ? "delivered" : "failed", reason, status: code, attempts: 1, retries: 0,
  retryable: false, durationMs: 1, idempotencyKey, retryAfterMs: null, ...extra,
});
const acked = diagnostic("ack", 201);
const unavailable = diagnostic("server_error", 503, { retryable: true });
const unauthorized = diagnostic("auth_failed", 401);
const conflict = diagnostic("client_error", 409);

/** A sink that answers by message ID, and records the keys it was given. */
function scripted(byId = {}, fallback = acked) {
  const keys = [];
  const replies = new Map(Object.entries(byId).map(([id, reply]) => [keyOf(id), reply]));
  const sink = (sent, callOptions) => {
    keys.push(callOptions.idempotencyKey);
    return (replies.get(callOptions.idempotencyKey) ?? fallback)(sent, callOptions);
  };
  return { sink, keys };
}
const counts = ({ total, delivered, retried, deferred, deadLettered, failed }) => [total, delivered, retried, deferred, deadLettered, failed];
const okHook = () => ({ ok: true });

test("deliverer configuration is checked", () => {
  for (const options of [undefined, null, {}, { sink: "s3cr3t" }]) configError(createQueueDeliverer, options);
  for (const [name, values] of Object.entries({
    maxDeliveries: [0, 1001, "5"], defaultRetryDelayMs: [-1, 1.5, null], maxRetryDelayMs: [-1, null], concurrency: [0, 33, null],
    now: [1], onDelivery: ["x"], onError: [{}],
  })) for (const value of values) assert.match(configError(createQueueDeliverer, { sink: acked, [name]: value }), new RegExp(name));
  assert.ok(Object.isFrozen(createQueueDeliverer({ sink: acked, maxDeliveries: null })));
});

test("deliver sends the event with its stored key, and decides", async () => {
  const seen = [];
  const { deliver } = createQueueDeliverer({ sink: (...args) => { seen.push(args); return acked(...args); }, now: () => START });
  const decision = await deliver({ id: "m1", body: JSON.stringify(envelope()), deliveryCount: 3 });
  assert.deepEqual(seen, [[event(), { idempotencyKey: KEY }]]);
  assert.deepEqual(decision, {
    ok: true, id: "m1", action: "ack", reason: "ack", status: 201, retryable: false, poison: false, exhausted: false, deliveryCount: 3,
    delayMs: null, retryAfterMs: null, idempotencyKey: KEY, durationMs: 0, httpDiagnostic: acked(null, { idempotencyKey: KEY }),
  });
  assert.ok(Object.isFrozen(decision) && Object.isFrozen(decision.httpDiagnostic));
  for (const deliveryCount of [undefined, 0, -1, 1.5, "3", NaN]) assert.equal((await deliver({ id: "m", body: envelope(), deliveryCount })).deliveryCount, 1);
});

test("an unreadable message is poison and never reaches the sink", async () => {
  const errors = [];
  const { deliver } = createQueueDeliverer({ sink: () => assert.fail("sent"), now: () => START, onError: d => { errors.push(d); } });
  for (const [body, reason] of [
    ["{", "invalid_json"], ["x".repeat(5000), "payload_too_large"], [undefined, "invalid_payload"], [{}, "invalid_keys"],
    [envelope({ event: event({ page: "/a?b" }) }), "invalid_event"], [envelope({ idempotencyKey: "bad" }), "invalid_idempotency_key"],
  ]) {
    assert.deepEqual(await deliver({ id: "m1", body, deliveryCount: 2 }), {
      ok: false, id: "m1", action: "dead_letter", reason, status: null, retryable: false, poison: true, exhausted: false, deliveryCount: 2,
      delayMs: null, retryAfterMs: null, idempotencyKey: null, durationMs: 0, httpDiagnostic: null,
    });
  }
  assert.equal(errors.length, 6);
  for (const hostile of [null, undefined, 7, Object.defineProperty({}, "id", { get: boom })]) {
    const decision = await deliver(hostile);
    assert.deepEqual([decision.id, decision.action, decision.reason], [null, "dead_letter", "invalid_payload"]);
  }
});

test("parseBody unwraps a notification, and its failures are poison", async () => {
  const { sink, keys } = scripted();
  const { deliver } = createQueueDeliverer({ sink });
  const body = JSON.stringify(envelope());
  const sns = JSON.stringify({ Type: "Notification", Message: body });
  for (const parseBody of [
    raw => JSON.parse(raw).Message, raw => ({ ok: true, body: JSON.parse(raw).Message }), async raw => JSON.parse(JSON.parse(raw).Message),
  ]) assert.equal((await deliver({ id: "m", body: sns }, { parseBody })).action, "ack");
  assert.deepEqual(keys, [KEY, KEY, KEY]);
  for (const [parseBody, reason] of [
    [() => ({ ok: false, reason: "invalid_notification" }), "invalid_notification"], [() => ({ ok: false, reason: "https://s3cr3t.example" }), "invalid_payload"],
    [() => ({ ok: false }), "invalid_payload"], [boom, "invalid_payload"], [reject, "invalid_payload"], [() => undefined, "invalid_payload"],
    [() => ({ ok: true }), "invalid_payload"], [() => "{", "invalid_json"],
  ]) {
    const decision = await deliver({ id: "m", body: sns }, { parseBody });
    assert.deepEqual([decision.action, decision.reason, decision.poison], ["dead_letter", reason, true]);
  }
  assert.equal(keys.length, 3);
  await assert.rejects(deliver(message("m"), { parseBody: "x" }), TypeError);
});

test("retries back off by delivery count or Retry-After, then exhaust maxDeliveries", async () => {
  const decide = async (deliveryCount, options = {}, extra = {}) => {
    const sink = diagnostic("server_error", 503, { retryable: true, ...extra });
    return createQueueDeliverer({ sink, ...options }).deliver(message("m", { deliveryCount }));
  };
  assert.deepEqual((await Promise.all([1, 2, 3, 4].map(n => decide(n)))).map(d => d.delayMs), [1000, 2000, 4000, 8000]);
  assert.equal((await decide(900, { maxDeliveries: 1000 })).delayMs, 60_000);
  // Retry-After can lengthen the backoff, but never shorten it.
  for (const [deliveryCount, retryAfterMs, delayMs] of [
    [1, 0, 1000], [2, 0, 2000], [3, 0, 4000], [1, 300, 1000], [3, 3999, 4000], [3, 4001, 4001], [1, 7000, 7000], [4, 7000, 8000], [1, 3_600_000, 60_000],
  ]) {
    const decision = await decide(deliveryCount, {}, { retryAfterMs });
    assert.deepEqual([decision.action, decision.delayMs, decision.retryAfterMs], ["retry", delayMs, retryAfterMs]);
  }
  // A configured delay of 0 is the caller's own choice.
  for (const [retryAfterMs, delayMs] of [[null, 0], [0, 0], [7000, 7000]]) {
    for (const deliveryCount of [1, 4]) assert.equal((await decide(deliveryCount, { defaultRetryDelayMs: 0 }, { retryAfterMs })).delayMs, delayMs);
  }
  const exhausted = await decide(5);
  assert.deepEqual(
    [exhausted.action, exhausted.reason, exhausted.status, exhausted.exhausted, exhausted.retryable, exhausted.poison, exhausted.delayMs],
    ["dead_letter", "server_error", 503, true, false, false, null],
  );
  const uncapped = await decide(50, { maxDeliveries: null });
  assert.deepEqual([uncapped.action, uncapped.exhausted, uncapped.retryable], ["retry", false, true]);
});

test("a delivery aborted on this side never exhausts maxDeliveries, and does not wait", async () => {
  const aborted = diagnostic("aborted", null, { retryable: true, retryAfterMs: 9000 });
  for (const deliveryCount of [1, 2, 3, 900]) {
    const { action, reason, exhausted, retryable, poison, delayMs } = await createQueueDeliverer({ sink: aborted, maxDeliveries: 2 }).deliver(message("m", { deliveryCount }));
    assert.deepEqual({ action, reason, exhausted, retryable, poison, delayMs }, { action: "retry", reason: "aborted", exhausted: false, retryable: true, poison: false, delayMs: 0 });
  }
  const batch = await createQueueDeliverer({ sink: aborted, maxDeliveries: 1 }).deliverBatch([message("a")], { onDeadLetter: () => assert.fail("dead-lettered") });
  assert.deepEqual([counts(batch), batch.failedIds], [[1, 0, 1, 0, 0, 1], ["a"]]);
  // Only a retryable answer counts as one.
  assert.equal((await createQueueDeliverer({ sink: diagnostic("aborted", null) }).deliver(message("m"))).action, "defer");
});

test("a custom sink that throws or leaks cannot lose an event or a secret", () => withoutUnhandledRejections(async () => {
  for (const sink of [boom, reject]) {
    const decision = await createQueueDeliverer({ sink }).deliver(message("m"));
    assert.deepEqual([decision.action, decision.reason, decision.httpDiagnostic], ["retry", "sink_error", null]);
  }
  const leaky = () => ({ ok: false, reason: "https://s3cr3t", outcome: "S3cr3t s3cr3t", idempotencyKey: "s3cr3t !", status: { s3cr3t: 1 }, url: "s3cr3t" });
  const decision = await createQueueDeliverer({ sink: leaky, onDelivery: boom, onError: reject }).deliver(message("m"));
  assert.equal(decision.action, "defer");
  assert.ok(!inspect(decision, { showHidden: true }).includes("s3cr3t"));
}));

test("a batch reports finished and unfinished IDs in input order", async () => {
  const { sink, keys } = scripted({ b: unavailable, c: unauthorized, d: conflict });
  const batch = await createQueueDeliverer({ sink }).deliverBatch([..."abcd"].map(id => message(id)).concat(message("e", { body: "{" })));
  assert.deepEqual(counts(batch), [5, 1, 1, 1, 0, 4], "without onDeadLetter, dead letters stay for the queue's redrive policy");
  assert.deepEqual([batch.acknowledgedIds, batch.failedIds], [["a"], ["b", "c", "d", "e"]]);
  assert.deepEqual(batch.results.map(r => [r.id, r.action]), [["a", "ack"], ["b", "retry"], ["c", "defer"], ["d", "dead_letter"], ["e", "dead_letter"]]);
  assert.deepEqual(keys, [..."abcd"].map(keyOf));
  for (const value of [batch, batch.results, batch.acknowledgedIds, batch.failedIds]) assert.ok(Object.isFrozen(value));
  assert.deepEqual(counts(await createQueueDeliverer({ sink }).deliverBatch([])), [0, 0, 0, 0, 0, 0]);
});

test("bad batches are refused as a whole", async () => {
  const { deliverBatch } = createQueueDeliverer({ sink: () => assert.fail("sent") });
  for (const messages of [null, {}, [null], [message("")], [message("a"), { body: "x" }], [message("a", { id: 7 })]]) {
    await assert.rejects(deliverBatch(messages), { name: "TypeError", message: /^marque: queue batch messages/ });
  }
  for (const [name, value] of [["concurrency", 0], ["signal", {}], ["stopOnDefer", 1], ["onAck", 1], ["leaseMs", 0], ["leaseDeadlineMs", "x"], ["parseBody", 1]]) {
    await assert.rejects(deliverBatch([message("a")], { [name]: value }), new RegExp(name));
  }
});

test("an ACK counts only when onAck resolves to ok: true", () => withoutUnhandledRejections(async () => {
  for (const result of [undefined, null, true, {}, { ok: 1 }, { ok: false }, { ok: false, reason: "queue_lease_lost" }, "throw", "reject"]) {
    const errors = [];
    const onAck = result === "throw" ? boom : result === "reject" ? reject : () => result;
    const batch = await createQueueDeliverer({ sink: acked, onError: d => { errors.push(d); } }).deliverBatch([message("a")], { onAck });
    assert.deepEqual([counts(batch), batch.acknowledgedIds, batch.failedIds], [[1, 0, 0, 0, 0, 1], [], ["a"]], inspect(result));
    assert.deepEqual(errors.map(e => [e.ok, e.action, e.reason]), [[false, "ack", result?.reason ?? "ack_failed"]]);
    assert.ok(Object.isFrozen(errors[0]));
  }
  const calls = [];
  const batch = await createQueueDeliverer({ sink: acked }).deliverBatch([message("a")], { onAck: (...args) => { calls.push(args); return { ok: true }; } });
  assert.deepEqual([batch.acknowledgedIds, calls], [["a"], [[message("a"), batch.results[0]]]]);
}));

test("a dead letter is acknowledged only after it is stored", () => withoutUnhandledRejections(async () => {
  const run = async (onDeadLetter, onAck) => {
    const log = [];
    const errors = [];
    const batch = await createQueueDeliverer({ sink: conflict, now: () => START, onError: d => { errors.push(d.reason); } }).deliverBatch([message("a")], {
      onDeadLetter: (...args) => { log.push(["dead", ...args]); return onDeadLetter(); },
      ...(onAck ? { onAck: () => { log.push(["ack"]); return onAck(); } } : {}),
    });
    return { batch, log, errors };
  };
  const both = await run(okHook, okHook);
  assert.deepEqual([both.log.map(([name]) => name), counts(both.batch), both.batch.acknowledgedIds], [["dead", "ack"], [1, 0, 0, 0, 1, 0], ["a"]]);
  const [, original, decision, info] = both.log[0];
  assert.deepEqual([original, decision], [message("a"), both.batch.results[0]]);
  assert.deepEqual(info, {
    reason: "client_error", status: 409, deliveryCount: 1, exhausted: false, poison: true, idempotencyKey: keyOf("a"), originalId: "a",
    deadLetteredAt: "2026-12-21T17:51:16Z",
  });
  assert.ok(Object.isFrozen(info));

  const atomic = await run(() => ({ ok: true, acked: true }), () => assert.fail("acknowledged twice"));
  assert.deepEqual(atomic.batch.acknowledgedIds, ["a"]);
  assert.deepEqual((await run(okHook)).batch.acknowledgedIds, ["a"]);
  for (const failing of [() => undefined, () => ({}), () => ({ ok: false }), () => ({ acked: true }), boom, reject]) {
    const { batch, log, errors } = await run(failing, () => assert.fail("acknowledged a lost dead letter"));
    assert.deepEqual([log.length, counts(batch), batch.failedIds], [1, [1, 0, 0, 0, 0, 1], ["a"]]);
    assert.deepEqual(errors, ["client_error", "dead_letter_failed"]);
  }
  assert.deepEqual((await run(() => ({ ok: false, reason: "queue_lease_lost" }), okHook)).errors, ["client_error", "queue_lease_lost"]);
  const lostAck = await run(okHook, () => undefined);
  assert.deepEqual([lostAck.batch.failedIds, lostAck.batch.deadLettered], [["a"], 0]);
}));

test("retry and defer hooks hear about their messages, and their failures are contained", () => withoutUnhandledRejections(async () => {
  const seen = [];
  const { sink } = scripted({ a: unavailable, b: unauthorized });
  const hook = name => async (original, decision) => { seen.push([name, original.id, decision.delayMs]); return reject(); };
  const batch = await createQueueDeliverer({ sink }).deliverBatch([message("a"), message("b")], { onRetry: hook("retry"), onDefer: hook("defer") });
  assert.deepEqual(seen, [["retry", "a", 1000], ["defer", "b", null]]);
  assert.deepEqual(counts(batch), [2, 0, 1, 1, 0, 2]);
}));

test("stopOnDefer, an abort and an expired lease leave the rest unstarted", async () => {
  const untouched = { onRetry: () => assert.fail("settled an unstarted message") };
  const four = [..."abcd"].map(id => message(id));
  const tail = batch => batch.results.slice(2).map(r => [r.action, r.reason, r.delayMs, r.httpDiagnostic]);

  const deferring = scripted({ b: unauthorized });
  const stopped = await createQueueDeliverer({ sink: deferring.sink }).deliverBatch(four, { stopOnDefer: true, ...untouched });
  assert.deepEqual([deferring.keys.length, stopped.acknowledgedIds, stopped.failedIds], [2, ["a"], ["b", "c", "d"]]);
  assert.deepEqual(tail(stopped), Array(2).fill(["retry", "batch_aborted_on_defer", null, null]));
  assert.equal((await createQueueDeliverer({ sink: scripted({ b: unauthorized }).sink }).deliverBatch(four)).delivered, 3);

  const controller = new AbortController();
  const aborting = scripted({ b: (...args) => { controller.abort(); return acked(...args); } });
  const aborted = await createQueueDeliverer({ sink: aborting.sink }).deliverBatch(four, { signal: controller.signal, onAck: okHook, ...untouched });
  assert.deepEqual([aborting.keys.length, aborted.acknowledgedIds], [2, ["a", "b"]], "the one in flight finished");
  assert.deepEqual(tail(aborted), Array(2).fill(["retry", "aborted", null, null]));
  assert.equal((await createQueueDeliverer({ sink: boom }).deliver(message("a"), { signal: controller.signal })).reason, "aborted");

  for (const lease of [{ leaseMs: 30_000 }, { leaseDeadlineMs: START + 30_000 }, { leaseMs: 90_000, leaseDeadlineMs: START + 30_000 }]) {
    let clock = START;
    const slow = scripted({}, (...args) => { clock += 15_000; return acked(...args); });
    const expired = await createQueueDeliverer({ sink: slow.sink, now: () => clock }).deliverBatch(four, { ...lease, ...untouched });
    assert.deepEqual([slow.keys.length, expired.acknowledgedIds, expired.failedIds], [2, ["a", "b"], ["c", "d"]]);
    assert.deepEqual(tail(expired), Array(2).fill(["retry", "lease_expired", null, null]));
  }
});

test("unstarted messages count as failed, and as retried unless onUnstarted released them", () => withoutUnhandledRejections(async () => {
  const deferring = () => ({ options: { stopOnDefer: true }, sink: scripted({ b: unauthorized }).sink });
  const aborting = () => {
    const controller = new AbortController();
    return { options: { signal: controller.signal }, sink: scripted({ b: (...args) => { controller.abort(); return acked(...args); } }).sink };
  };
  const expiring = () => {
    let clock = START;
    return { options: { leaseMs: 30_000 }, sink: (...args) => { clock += 15_000; return acked(...args); }, now: () => clock };
  };
  const hooks = [
    [undefined, 2], // as with SQS: the queue delivers them again, and counts it
    [() => ({ ok: true, released: true }), 0],
    ...[reject, boom, okHook, () => undefined, () => ({ ok: true, released: "yes" }), () => ({ ok: false, released: false })].map(hook => [hook, 2]),
  ];
  for (const [scenario, reason, delivered, deferred] of [[deferring, "batch_aborted_on_defer", 1, 1], [aborting, "aborted", 2, 0], [expiring, "lease_expired", 2, 0]]) {
    for (const [hook, retried] of hooks) {
      const { options, ...deliverer } = scenario();
      const seen = [];
      const batch = await createQueueDeliverer(deliverer).deliverBatch([..."abcd"].map(id => message(id)), {
        onRetry: () => assert.fail("settled an unstarted message"), ...options,
        ...(hook ? { onUnstarted: (original, decision) => { seen.push([original.id, decision.reason]); return hook(); } } : {}),
      });
      const label = `${reason}, ${hook}`;
      assert.deepEqual(counts(batch), [4, delivered, retried, deferred, 0, 4 - delivered], label);
      assert.deepEqual([batch.acknowledgedIds, batch.failedIds], delivered === 1 ? [["a"], ["b", "c", "d"]] : [["a", "b"], ["c", "d"]], label);
      assert.deepEqual(seen, hook ? [["c", reason], ["d", reason]] : [], label);
    }
  }
  await assert.rejects(createQueueDeliverer({ sink: acked }).deliverBatch([message("a")], { onUnstarted: 1 }), /onUnstarted/);
}));

test("concurrency is bounded and results keep the input order", async () => {
  const ids = Array.from({ length: 9 }, (_, i) => `m${i}`);
  let [active, peak] = [0, 0];
  const sink = async (...args) => {
    peak = Math.max(peak, active += 1);
    await wait(Math.random() * 8);
    active -= 1;
    return acked(...args);
  };
  const { deliverBatch } = createQueueDeliverer({ sink, concurrency: 2 });
  for (const [options, want] of [[{}, 2], [{ concurrency: 4 }, 4], [{ concurrency: 32 }, 9]]) {
    peak = 0;
    const batch = await deliverBatch(ids.map(id => message(id)), options);
    assert.deepEqual([peak, batch.results.map(r => r.id), batch.acknowledgedIds], [want, ids, ids]);
  }
});

// --- Worker --------------------------------------------------------------------

/**
 * An in-memory driver with leases, scheduled retries and a receive() that blocks
 * until a message arrives. `log` holds each call.
 */
function memoryQueue(items = [], overrides = {}) {
  const state = { ready: [...items], pending: new Map(), dead: [], log: [], waiting: null };
  const settle = (name, original, ...rest) => {
    state.log.push([name, original.id, ...rest]);
    state.pending.delete(original.id);
    return { ok: true };
  };
  const queue = {
    async receive({ maxMessages, waitTimeMs, signal }) {
      state.log.push(["receive", maxMessages, waitTimeMs]);
      if (state.ready.length === 0 && waitTimeMs > 0) {
        await new Promise(resolve => {
          const timer = setTimeout(resolve, waitTimeMs);
          state.waiting = () => { clearTimeout(timer); resolve(); };
          signal.addEventListener("abort", state.waiting, { once: true });
        });
      }
      const taken = state.ready.splice(0, maxMessages);
      for (const item of taken) state.pending.set(item.id, { item, dueAt: Infinity });
      return taken;
    },
    async claimPending({ maxMessages, minIdleMs }) {
      state.log.push(["claim", maxMessages, minIdleMs]);
      const due = [...state.pending.values()].filter(({ dueAt }) => dueAt <= Date.now()).slice(0, maxMessages);
      return due.map(entry => {
        entry.dueAt = Infinity;
        entry.item = { ...entry.item, deliveryCount: entry.item.deliveryCount + 1, reclaimed: true };
        return entry.item;
      });
    },
    ack: async original => settle("ack", original),
    async nack(original, { signal, ...rest }) {
      state.log.push(["nack", original.id, rest]);
      state.pending.get(original.id).dueAt = Date.now() + rest.delayMs;
      return { ok: true };
    },
    async deadLetter(original, info) {
      state.dead.push(info);
      return { ...settle("dead", original), acked: true };
    },
    ...overrides,
  };
  for (const [name, value] of Object.entries(queue)) if (value === undefined) delete queue[name];
  const push = (...more) => { state.ready.push(...more); state.waiting?.(); };
  return Object.assign(state, { queue, push, names: () => state.log.map(([name]) => name) });
}

const FAST = { claimIntervalMs: 20, waitTimeMs: 20, emptyPollDelayMs: 5, errorBackoffMs: 5, maxBackoffMs: 20, deferDelayMs: 10 };

test("worker configuration is checked", () => {
  const queue = { receive: async () => [], ack: okHook };
  for (const options of [undefined, null, {}, { queue: {}, sink: acked }, { queue: { receive: boom }, sink: acked }, { queue }, { queue, deliverer: {} }]) {
    configError(createQueueWorker, options);
  }
  for (const [name, values] of Object.entries({
    batchSize: [0, 1001], concurrency: [0, 33], waitTimeMs: [-1, 30_001], claimIdleMs: [0], claimIntervalMs: [0], leaseMs: [0, "x"], maxDeliveries: [0],
    defaultRetryDelayMs: [-1], maxRetryDelayMs: [-1], deferDelayMs: [-1], emptyPollDelayMs: [-1], errorBackoffMs: [-1], maxBackoffMs: [1],
    stopOnDefer: [1, null], onBatch: [1], onDelivery: [1], onError: [1], now: [1], sleep: [1],
  })) for (const value of values) assert.match(configError(createQueueWorker, { queue, sink: acked, [name]: value }), new RegExp(name));
  const deliverer = createQueueDeliverer({ sink: acked });
  assert.deepEqual(Object.keys(createQueueWorker({ queue, deliverer })), ["start", "stop", "drainOnce", "stats"]);
});

test("drainOnce claims, receives without waiting, removes repeats and settles through the driver", async () => {
  const claimed = message("a", { deliveryCount: 4, reclaimed: true });
  const inits = [];
  const memory = memoryQueue([message("a"), message("b"), message("c"), message("d")], {
    init: async options => { inits.push(options); return { ok: true }; },
    claimPending: async () => [claimed],
  });
  memory.pending.set("c", {}).set("a", {});
  const { sink, keys } = scripted({ b: conflict, c: unavailable });
  const batches = [];
  const worker = createQueueWorker({ queue: memory.queue, sink, onBatch: b => { batches.push(b); } });
  const batch = await worker.drainOnce({ maxMessages: 5 });
  assert.deepEqual([batch.ok, batch.errors, batch.reclaimed, batch.received], [true, [], 1, 4]);
  assert.deepEqual([counts(batch), batch.acknowledgedIds, batch.failedIds], [[4, 2, 1, 0, 1, 1], ["a", "b", "d"], ["c"]]);
  assert.equal(batch.results[0].deliveryCount, 4, "kept the claimed copy");
  assert.deepEqual(keys, [..."abcd"].map(keyOf));
  assert.deepEqual(memory.log, [
    ["receive", 4, 0], ["ack", "a"], ["dead", "b"], ["nack", "c", { delayMs: 1000, reason: "server_error", status: 503, action: "retry", deliveryCount: 1 }], ["ack", "d"],
  ]);
  assert.deepEqual(batches, [batch]);
  assert.ok(Object.isFrozen(batch) && inits[0].signal instanceof AbortSignal);
  await worker.drainOnce({ includePending: false, waitTimeMs: 0 });
  assert.deepEqual([inits.length, memory.log.at(-1)], [1, ["receive", 10, 0]]);
  assert.deepEqual(worker.stats(), {
    running: false, batches: 2, received: 4, reclaimed: 1, total: 4, delivered: 2, retried: 1, deferred: 0, deadLettered: 1, failed: 1, driverErrors: 0,
  });
  await assert.rejects(worker.drainOnce({ maxMessages: 0 }), /maxMessages/);
  await assert.rejects(worker.drainOnce({ signal: {} }), /signal/);
});

test("a full claim leaves no room to receive", async () => {
  const memory = memoryQueue([message("b")], { claimPending: async () => [message("a")] });
  const batch = await createQueueWorker({ queue: memory.queue, sink: acked, batchSize: 1 }).drainOnce();
  assert.deepEqual([batch.acknowledgedIds, memory.names()], [["a"], ["ack"]]);
});

test("a minimal driver of receive and ack is enough", async () => {
  const acks = [];
  const messages = [message("a"), message("b"), message("c")];
  const queue = { receive: async () => messages.splice(0), ack: async (...args) => { acks.push(args); return { ok: true }; } };
  const { sink } = scripted({ b: unavailable, c: conflict });
  const batch = await createQueueWorker({ queue, sink }).drainOnce();
  assert.deepEqual([batch.acknowledgedIds, batch.failedIds], [["a"], ["b", "c"]]);
  assert.deepEqual([acks.length, acks[0][0].id, acks[0][1].signal instanceof AbortSignal], [1, "a", true]);
});

test("a driver that does not confirm an ACK, or lost the lease, leaves the message failed", async () => {
  for (const [ack, reason] of [[async () => undefined, "ack_failed"], [async () => ({}), "ack_failed"], [reject, "queue_error"], [async () => ({ ok: false, reason: "queue_lease_lost" }), "queue_lease_lost"]]) {
    const errors = [];
    const memory = memoryQueue([message("a")], { ack });
    const batch = await createQueueWorker({ queue: memory.queue, sink: acked, onError: e => { errors.push(e.reason); } }).drainOnce();
    assert.deepEqual([batch.acknowledgedIds, batch.failedIds, errors], [[], ["a"], [reason]]);
  }
  const memory = memoryQueue([message("a")], { deadLetter: async () => ({ ok: false, reason: "queue_lease_lost" }) });
  const batch = await createQueueWorker({ queue: memory.queue, sink: conflict }).drainOnce();
  assert.deepEqual([batch.failedIds, batch.deadLettered, memory.names().includes("ack")], [["a"], 0, false]);
});

test("driver errors are reported as fixed codes and never reject", () => withoutUnhandledRejections(async () => {
  const leak = fields => () => Promise.reject(Object.assign(new Error("redis://:s3cr3t@host"), fields));
  for (const [overrides, errors] of [
    [{ init: leak({ code: "queue_auth_failed" }) }, [["init", "queue_auth_failed"]]],
    [{ init: async () => ({ ok: false, reason: "s3cr3t" }) }, [["init", "queue_error"]]],
    [{ claimPending: leak({ code: "ECONNRESET" }) }, [["claim", "queue_unavailable"]]],
    [{ receive: leak({ name: "TimeoutError" }) }, [["receive", "queue_timeout"]]],
    [{ receive: async () => "s3cr3t" }, [["receive", "queue_error"]]],
    [{ receive: async () => [{ body: "s3cr3t" }, message("a")] }, [["receive", "invalid_message"]]],
  ]) {
    const seen = [];
    const memory = memoryQueue([message("a")], overrides);
    const batch = await createQueueWorker({ queue: memory.queue, sink: acked, onError: e => { seen.push(e); } }).drainOnce();
    assert.deepEqual([batch.ok, batch.errors.map(e => [e.operation, e.reason]), seen], [false, errors, [...batch.errors]]);
    assert.ok(!inspect([batch, seen], { depth: 9, showHidden: true }).includes("s3cr3t"));
    assert.equal(batch.delivered, overrides.init || errors[0][1] !== "invalid_message" && overrides.receive ? 0 : 1);
  }
  const memory = memoryQueue([message("a")]);
  const broken = await createQueueWorker({ queue: memory.queue, deliverer: { deliverBatch: reject } }).drainOnce();
  assert.deepEqual([broken.errors.map(e => e.reason), broken.failedIds, memory.names().includes("ack")], [["delivery_error"], ["a"], false]);
}));

test("a failed init is tried again", async () => {
  let tries = 0;
  const memory = memoryQueue([message("a")], { init: async () => { tries += 1; return tries === 1 ? boom() : undefined; } });
  const worker = createQueueWorker({ queue: memory.queue, sink: acked });
  assert.equal((await worker.drainOnce()).ok, false);
  assert.deepEqual(memory.log, [], "nothing was taken before init succeeded");
  assert.equal((await worker.drainOnce()).delivered, 1);
});

test("the lease stops a slow batch before another consumer can own the rest", async () => {
  for (const [options, overrides, sent] of [
    [{}, {}, 2], [{ leaseMs: 60_000 }, {}, 4], [{ leaseMs: null }, {}, 5], [{}, { claimPending: undefined }, 5], [{ leaseMs: 15_000 }, { claimPending: undefined }, 1],
  ]) {
    let clock = START;
    const { sink, keys } = scripted({}, (...args) => { clock += 15_000; return acked(...args); });
    const memory = memoryQueue([..."abcde"].map(id => message(id)), overrides);
    const batch = await createQueueWorker({ queue: memory.queue, sink, now: () => clock, ...options }).drainOnce();
    assert.deepEqual([keys.length, batch.delivered, batch.failed], [sent, sent, 5 - sent], inspect(options));
    for (const { reason } of batch.results.slice(sent)) assert.equal(reason, "lease_expired");
    assert.equal(memory.names().filter(name => name === "ack").length, sent);
  }
});

test("start delivers until stop, which finishes what is in flight", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const memory = memoryQueue([message("a"), message("b")]);
  const { sink, keys } = scripted({ a: async (...args) => { await gate; return acked(...args); } });
  const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST });
  const done = worker.start();
  assert.equal(worker.start(), done);
  await until(() => keys.length === 1, "the first delivery");
  assert.equal(worker.stats().running, true);
  const stopping = worker.stop();
  assert.equal(await Promise.race([stopping, tick().then(() => "pending")]), "pending");
  release();
  assert.deepEqual(await stopping, { ok: true });
  assert.deepEqual([memory.log.at(-1), keys.length], [["ack", "a"], 1], "b was never started and stays pending");
  const final = await done;
  assert.deepEqual([final, final.running, final.delivered, final.failed], [worker.stats(), false, 1, 1]);

  // It can run again.
  memory.push(message("c"));
  const again = worker.start();
  assert.notEqual(again, done);
  await until(() => worker.stats().delivered === 2, "the restart");
  await worker.stop();
  await again;
  assert.deepEqual(await createQueueWorker({ queue: memory.queue, sink }).stop(), { ok: true }, "never started");
});

test("stop interrupts a blocked receive and every pause", async () => {
  const idle = { waitTimeMs: 30_000, emptyPollDelayMs: 60_000, errorBackoffMs: 60_000, maxBackoffMs: 60_000, deferDelayMs: 60_000 };
  for (const [overrides, sink, options] of [
    [{ receive: never }, acked, {}], [{ claimPending: never }, acked, {}], [{ init: never }, acked, {}],
    [{ receive: async () => [] }, acked, {}], [{ receive: reject }, acked, {}], [{}, unauthorized, {}], [{ receive: reject }, acked, { sleep: never }],
  ]) {
    const worker = createQueueWorker({ queue: memoryQueue([message("a")], overrides).queue, sink, ...idle, ...options });
    const done = worker.start();
    await tick();
    const started = performance.now();
    await worker.stop();
    await done;
    assert.ok(performance.now() - started < 2000);
  }
});

test("stop with a timeout abandons a hung delivery for good", () => withoutUnhandledRejections(async () => {
  for (const late of ["resolve", "reject"]) {
    let settleSink;
    const events = [];
    const note = name => value => { events.push([name, value.reason ?? value.total]); };
    const memory = memoryQueue([message("a")]);
    const { sink, keys } = scripted({ a: (_, options) => new Promise((resolve, no) => {
      settleSink = () => (late === "resolve" ? resolve(acked(_, options)) : no(new Error("late")));
    }) });
    const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST, onBatch: note("batch"), onDelivery: note("delivery"), onError: note("error") });
    const done = worker.start();
    await until(() => keys.length === 1, "the hung delivery");
    assert.deepEqual(await worker.stop({ timeoutMs: 10 }), { ok: false });
    assert.equal(worker.stats().running, false);
    assert.equal((await done).delivered, 0);
    const [before, logged] = [worker.stats(), memory.log.length];
    settleSink();
    await tick();
    assert.deepEqual([worker.stats(), memory.log.length, events], [before, logged, []], "late results changed something");

    const next = worker.start();
    assert.notEqual(next, done);
    memory.push(message("b"));
    await until(() => worker.stats().delivered === 1, "the fresh loop");
    assert.deepEqual(await worker.stop({ timeoutMs: 1000 }), { ok: true });
    await next;
  }
  const memory = memoryQueue([message("a")], { ack: never });
  const worker = createQueueWorker({ queue: memory.queue, sink: acked });
  const drained = worker.drainOnce();
  await tick();
  assert.deepEqual(await worker.stop({ timeoutMs: 5 }), { ok: false });
  assert.deepEqual((await drained).failedIds, ["a"]);
  await assert.rejects(worker.stop({ timeoutMs: -1 }), /timeoutMs/);
}));

test("a batch given up on still reports what was settled before", () => withoutUnhandledRejections(async () => {
  const drainUntilHung = async (ids, replies, overrides) => {
    const memory = memoryQueue(ids.map(id => message(id)), overrides);
    const { sink, keys } = scripted({ ...replies, [ids.at(-1)]: never });
    const batches = [];
    const worker = createQueueWorker({ queue: memory.queue, sink, onBatch: b => { batches.push(b); } });
    const drained = worker.drainOnce();
    await until(() => keys.length === ids.length, "the hung delivery");
    assert.deepEqual(await worker.stop({ timeoutMs: 10 }), { ok: false });
    assert.deepEqual([batches, worker.stats().total], [[], 0], "an abandoned batch is not in the stats");
    return drained;
  };
  const batch = await drainUntilHung([..."abc"], {});
  assert.deepEqual([counts(batch), batch.acknowledgedIds, batch.failedIds, batch.results], [[3, 2, 0, 0, 0, 1], ["a", "b"], ["c"], []]);
  for (const value of [batch, batch.acknowledgedIds, batch.failedIds, batch.results]) assert.ok(Object.isFrozen(value));

  // Each outcome counts once, also a dead letter that is acknowledged separately.
  const replies = { b: conflict, c: unavailable, d: unauthorized };
  for (const [deadLetter, want, acknowledged] of [
    [async () => ({ ok: true }), [5, 1, 1, 1, 1, 3], ["a", "b"]], [async () => ({ ok: true, acked: true }), [5, 1, 1, 1, 1, 3], ["a", "b"]],
    [async () => ({ ok: false }), [5, 1, 1, 1, 0, 4], ["a"]],
  ]) {
    const mixed = await drainUntilHung([..."abcde"], replies, { deadLetter });
    assert.deepEqual([counts(mixed), mixed.acknowledgedIds], [want, acknowledged]);
    assert.deepEqual(mixed.failedIds, [..."abcde"].filter(id => !acknowledged.includes(id)));
  }
  const refusedAck = await drainUntilHung([..."ab"], {}, { ack: async () => ({ ok: false, reason: "queue_lease_lost" }) });
  assert.deepEqual([counts(refusedAck), refusedAck.failedIds], [[2, 0, 0, 0, 0, 2], ["a", "b"]]);
}));

/** Whatever `promise` settles to, or a failure if that takes far longer than the timeouts used here. */
async function promptly(promise) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(() => no(new Error("did not settle")), 2000); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A worker whose only delivery never finishes, begun with `begin(worker)`. */
async function hungWorker(begin) {
  const memory = memoryQueue([message("hung")]);
  const { sink, keys } = scripted({ hung: never });
  const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST });
  const work = begin(worker);
  await until(() => keys.length === 1, "the hung delivery");
  return { memory, worker, work, keys };
}

test("a second stop with a shorter timeout abandons what the first still waits for", async () => {
  for (const begin of [worker => worker.start(), worker => worker.drainOnce()]) {
    for (const first of [undefined, { timeoutMs: 10_000 }]) {
      const { worker, work, memory } = await hungWorker(begin);
      const graceful = worker.stop(first);
      await tick();
      assert.deepEqual(await promptly(worker.stop({ timeoutMs: 20 })), { ok: false });
      assert.deepEqual(await promptly(graceful), { ok: false }, "it did not finish cleanly either");
      await promptly(work);
      assert.equal(worker.stats().running, false);
      assert.ok(!memory.names().includes("ack"));
      assert.deepEqual(await promptly(worker.stop()), { ok: true }, "nothing is left");
    }
  }
  const { worker, work } = await hungWorker(w => Promise.all([w.start(), w.drainOnce({ waitTimeMs: 0 })]));
  assert.deepEqual(await promptly(worker.stop({ timeoutMs: 20 })), { ok: false });
  await promptly(work);
});

test("start during a stop begins a new run after the old one", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const memory = memoryQueue([message("a")]);
  const { sink, keys } = scripted({ a: async (...args) => { await gate; return acked(...args); } });
  const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST });
  const dying = worker.start();
  await until(() => keys.length === 1, "the first delivery");
  const stopping = worker.stop();
  const fresh = worker.start();
  assert.notEqual(fresh, dying);
  assert.equal(worker.start(), fresh);
  memory.push(message("b"));
  await tick();
  assert.equal(keys.length, 1, "the two runs overlapped");
  release();
  assert.deepEqual(await promptly(stopping), { ok: true });
  await promptly(dying);
  assert.equal(worker.stats().running, true);
  await until(() => worker.stats().delivered === 2, "the new run");
  assert.deepEqual(await promptly(worker.stop()), { ok: true });
  assert.equal((await promptly(fresh)).running, false);
});

test("an escalated stop also cancels a run that was still waiting to begin", async () => {
  const { worker, work: dying, memory, keys } = await hungWorker(w => w.start());
  const graceful = worker.stop();
  const queued = worker.start();
  memory.push(message("b"));
  assert.deepEqual(await promptly(worker.stop({ timeoutMs: 20 })), { ok: false });
  await promptly(Promise.all([graceful, dying, queued]));
  assert.deepEqual([worker.stats().running, keys.length, memory.ready.length], [false, 1, 1], "the cancelled run took nothing");

  // A stop only reaches what existed when it was called.
  const second = await hungWorker(w => w.start());
  const bounded = second.worker.stop({ timeoutMs: 20 });
  const survivor = second.worker.start();
  second.memory.push(message("b"));
  assert.deepEqual(await promptly(bounded), { ok: false });
  await until(() => second.worker.stats().delivered === 1, "the surviving run");
  assert.deepEqual(await promptly(second.worker.stop()), { ok: true });
  await promptly(survivor);
});

test("drainOnce's signal stops new work but not the ACK of a delivery in flight", async () => {
  const controller = new AbortController();
  const memory = memoryQueue([message("a"), message("b")]);
  const sink = async (...args) => { controller.abort(); await tick(); return acked(...args); };
  const batch = await createQueueWorker({ queue: memory.queue, sink }).drainOnce({ signal: controller.signal });
  assert.deepEqual([batch.ok, batch.acknowledgedIds, batch.results[1].reason], [true, ["a"], "aborted"]);
});

test("messages without an answer are released, or delayed by nack after a deferral", async () => {
  const run = async (overrides, sink, options = {}, drainOptions = {}) => {
    const released = [];
    const memory = memoryQueue([..."abc"].map(id => message(id)), {
      release: async (original, { signal, ...rest }) => { assert.ok(signal instanceof AbortSignal); released.push([original.id, rest]); return { ok: true }; }, ...overrides,
    });
    const batch = await createQueueWorker({ queue: memory.queue, sink, deferDelayMs: 250, ...options }).drainOnce(drainOptions);
    return { batch, released, nacked: memory.log.filter(([name]) => name === "nack").map(([, ...rest]) => rest) };
  };
  const refused = ["a", { delayMs: 250, reason: "auth_failed", status: 401, action: "defer", deliveryCount: 1 }];
  const waiting = { delayMs: 250, reason: "batch_aborted_on_defer", action: "defer" };

  const deferred = await run({}, unauthorized, { stopOnDefer: true });
  assert.deepEqual([counts(deferred.batch), deferred.nacked, deferred.released], [[3, 0, 0, 1, 0, 3], [refused], [["b", waiting], ["c", waiting]]]);
  const nackOnly = await run({ release: undefined }, unauthorized, { stopOnDefer: true });
  assert.deepEqual([counts(nackOnly.batch), nackOnly.nacked], [[3, 0, 2, 1, 0, 3], [refused, ...["b", "c"].map(id => [id, { ...waiting, deliveryCount: 1 }])]]);

  // A release that did not happen leaves the message leased, so its next delivery counts.
  for (const failing of [reject, boom, () => undefined, () => ({ ok: false, reason: "queue_lease_lost" }), () => ({ ok: false, released: true })]) {
    const { batch, nacked } = await run({ release: failing }, unauthorized, { stopOnDefer: true });
    assert.deepEqual([counts(batch), batch.failedIds, nacked], [[3, 0, 2, 1, 0, 3], ["a", "b", "c"], [refused]], String(failing));
  }
  const partly = await run({ release: original => ({ ok: original.id === "b" }) }, unauthorized, { stopOnDefer: true });
  assert.deepEqual(counts(partly.batch), [3, 0, 1, 1, 0, 3]);

  // A stop or an expired lease releases at once, and leaves a driver without release alone.
  const stopping = async overrides => {
    const controller = new AbortController();
    return run(overrides, async (...args) => { controller.abort(); return acked(...args); }, {}, { signal: controller.signal });
  };
  const expiring = overrides => {
    let clock = START;
    return run(overrides, (...args) => { clock += 60_000; return acked(...args); }, { now: () => clock });
  };
  for (const [scenario, reason] of [[stopping, "aborted"], [expiring, "lease_expired"]]) {
    const { batch, released, nacked } = await scenario({});
    const atOnce = { delayMs: 0, reason, action: "release" };
    assert.deepEqual([counts(batch), released, nacked], [[3, 1, 0, 0, 0, 2], [["b", atOnce], ["c", atOnce]], []]);
    const older = await scenario({ release: undefined });
    assert.deepEqual([counts(older.batch), older.nacked], [[3, 1, 2, 0, 0, 2], []]);
    assert.deepEqual(counts((await scenario({ release: () => ({ ok: false }) })).batch), [3, 1, 2, 0, 0, 2]);
  }

  // A delivery that was aborted in flight goes back the same way.
  const aborted = diagnostic("aborted", null, { retryable: true });
  const inFlight = await run({}, scripted({ b: aborted }).sink, { maxDeliveries: 1 });
  assert.deepEqual([counts(inFlight.batch), inFlight.released, inFlight.nacked], [[3, 2, 1, 0, 0, 1], [["b", { delayMs: 0, reason: "aborted", action: "release" }]], []]);
  const older = await run({ release: undefined }, scripted({ b: aborted }).sink, { maxDeliveries: 1 });
  assert.deepEqual(older.nacked, [["b", { delayMs: 0, reason: "aborted", status: null, action: "retry", deliveryCount: 1 }]]);
});

test("a batch that is given up counts unstarted messages the same way", async () => {
  // "a" hangs, "b" is refused, and so "c" and "d" are never started.
  for (const [release, retried] of [[okHook, 0], [() => ({ ok: false }), 2], [original => ({ ok: original.id === "c" }), 1], [undefined, 2]]) {
    const memory = memoryQueue([..."abcd"].map(id => message(id)), { release });
    const { sink, keys } = scripted({ a: () => new Promise(() => {}), b: unauthorized });
    const worker = createQueueWorker({ queue: memory.queue, sink, concurrency: 2, stopOnDefer: true });
    const draining = worker.drainOnce();
    await until(() => keys.length === 2, "both deliveries");
    assert.deepEqual(await promptly(worker.stop({ timeoutMs: 20 })), { ok: false });
    const batch = await promptly(draining);
    assert.deepEqual([counts(batch), batch.failedIds], [[4, 0, retried, 1, 0, 4], ["a", "b", "c", "d"]], String(release));
  }
});

test("a retry waiting for its time neither blocks new messages nor spins", async () => {
  const { sink, keys } = scripted({ slow: unavailable });
  const memory = memoryQueue([message("slow"), message("n0")]);
  const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST, waitTimeMs: 1000, claimIntervalMs: 60_000, defaultRetryDelayMs: 60_000 });
  const done = worker.start();
  await until(() => worker.stats().delivered === 1, "the healthy message of the same batch");
  for (let n = 1; n <= 5; n += 1) {
    const started = performance.now();
    memory.push(message(`n${n}`));
    await until(() => worker.stats().delivered === n + 1, `n${n}`);
    assert.ok(performance.now() - started < 500, "waited behind the retry");
  }
  await wait(60);
  await worker.stop();
  await done;
  assert.equal(keys.filter(key => key === keyOf("slow")).length, 1, "delivered again before it was due");
  const polls = memory.names().filter(name => name === "receive").length;
  assert.ok(polls <= 9, `${polls} polls for 7 messages`);
  assert.equal(memory.names().filter(name => name === "claim").length, 1);
});

test("a collector that answers Retry-After: 0 or a past date is not retried in a loop", async () => {
  for (const value of ["0", new Date(0).toUTCString()]) {
    let requests = 0;
    const sink = http.createHttpSink({
      url: "https://collector.example/v1", token: "token-1", maxRetries: 0,
      fetch: async () => { requests += 1; return new Response(null, { status: 503, headers: { "Retry-After": value } }); },
    });
    const memory = memoryQueue([message("a")]);
    const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST, maxDeliveries: null, defaultRetryDelayMs: 100 });
    const done = worker.start();
    await wait(200); // due at 100 ms, then at 300 ms
    await worker.stop();
    await done;
    assert.ok(requests <= 2, `${requests} requests`);
    assert.deepEqual(memory.log.find(([name]) => name === "nack")[2], { delayMs: 100, reason: "server_error", status: 503, action: "retry", deliveryCount: 1 });
  }
});

test("nack receives the HTTP status on retry and defer, or null without one", async () => {
  const forbidden = (key) => ({ ok: false, outcome: "failed", reason: "auth_failed", status: 403, retryable: false, idempotencyKey: key });
  const networkFail = (key) => ({ ok: false, outcome: "failed", reason: "network_error", status: null, retryable: true, idempotencyKey: key });
  const memory = memoryQueue([message("a"), message("b"), message("c")]);
  const { sink } = scripted({ a: unavailable, b: forbidden, c: networkFail });
  const worker = createQueueWorker({ queue: memory.queue, sink, deferDelayMs: 250, defaultRetryDelayMs: 500 });
  const batch = await worker.drainOnce({ maxMessages: 3, includePending: false, waitTimeMs: 0 });
  assert.deepEqual([batch.retried, batch.deferred, batch.delivered], [2, 1, 0]);
  assert.deepEqual(memory.log.filter(([name]) => name === "nack"), [
    ["nack", "a", { delayMs: 500, reason: "server_error", status: 503, action: "retry", deliveryCount: 1 }],
    ["nack", "b", { delayMs: 250, reason: "auth_failed", status: 403, action: "defer", deliveryCount: 1 }],
    ["nack", "c", { delayMs: 500, reason: "network_error", status: null, action: "retry", deliveryCount: 1 }],
  ]);
});

test("the worker wakes for a retry as soon as it is due", async () => {
  let failures = 2;
  const { sink } = scripted({ a: (...args) => (failures-- > 0 ? unavailable : acked)(...args) });
  const memory = memoryQueue([message("a")]);
  const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST, waitTimeMs: 20_000, claimIntervalMs: 60_000, defaultRetryDelayMs: 30 });
  const started = performance.now();
  const done = worker.start();
  await until(() => worker.stats().delivered === 1, "the retry");
  assert.ok(performance.now() - started < 1500, "slept past the due time");
  await worker.stop();
  await done;
  assert.deepEqual(memory.log.filter(([name]) => name === "nack").map(([, , { delayMs, deliveryCount }]) => [delayMs, deliveryCount]), [[30, 1], [60, 2]]);
  assert.ok(memory.names().filter(name => name === "claim").length <= 5, "claimed in a loop");
});

/** Run a worker until `check()`, recording each pause and advancing a fake clock by it. */
async function pauses(overrides, sink, options, check) {
  const state = { sleeps: [], clock: START };
  const memory = memoryQueue([], overrides);
  const worker = createQueueWorker({
    queue: memory.queue, sink, now: () => state.clock, sleep: async ms => { state.sleeps.push(ms); state.clock += ms; }, ...options,
  });
  const done = worker.start();
  await until(() => check(state, worker, memory), "the expected pauses");
  await worker.stop();
  await done;
  return state.sleeps;
}

test("pauses: driver errors back off, and success resets them", async () => {
  let polls = 0;
  const receive = async () => { polls += 1; return [5, 6].includes(polls) ? [message(`m${polls}`)] : boom(); };
  const sleeps = await pauses({ receive, claimPending: undefined }, acked, { maxBackoffMs: 3000 }, state => state.sleeps.length >= 6);
  assert.deepEqual(sleeps.slice(0, 6), [500, 1000, 2000, 3000, 500, 1000]);
});

test("pauses: a refusing collector is given time, and a partly working one is not", async () => {
  let polls = 0;
  const receive = async () => [message(`m${polls += 1}`), message(`n${polls}`)];
  const memory = { receive, nack: okHook, claimPending: undefined };
  assert.deepEqual((await pauses(memory, unauthorized, {}, state => state.sleeps.length >= 2)).slice(0, 2), [5000, 5000]);
  const mixed = (sent, options) => (options.idempotencyKey.startsWith("key-of-m") ? unauthorized : acked)(sent, options);
  assert.deepEqual(await pauses(memory, mixed, {}, (_, worker) => worker.stats().batches >= 4), []);
});

test("pauses: a retry holds up the worker only when the driver cannot schedule it", async () => {
  let polls = 0;
  const receive = async () => [message(`m${polls += 1}`)];
  const limited = diagnostic("rate_limited", 429, { retryable: true, retryAfterMs: 7000 });
  const enough = (state, worker) => state.sleeps.length >= 2 || worker.stats().batches >= 4;
  for (const nack of [okHook, async () => ({ ok: false, reason: "queue_lease_lost" })]) {
    assert.deepEqual(await pauses({ receive, nack, claimPending: undefined }, limited, {}, enough), []);
  }
  for (const nack of [undefined, () => undefined, reject]) {
    assert.deepEqual((await pauses({ receive, nack, claimPending: undefined }, limited, {}, enough)).slice(0, 2), [7000, 7000]);
  }
  const huge = diagnostic("rate_limited", 429, { retryable: true, retryAfterMs: 9e9 });
  assert.equal((await pauses({ receive, nack: undefined, claimPending: undefined }, huge, {}, enough))[0], 60_000);
});

test("pauses: a driver that does not block is not polled in a tight loop", async () => {
  const sleeps = await pauses({ receive: async () => [] }, acked, {}, state => state.sleeps.length >= 3);
  assert.deepEqual(sleeps.slice(0, 3), [50, 50, 50]);
});

test("abandoned messages are claimed at the start and then at each interval", async () => {
  const claims = [];
  let state;
  const claimPending = async options => { claims.push([state?.clock ?? START, options.minIdleMs, options.maxMessages]); return []; };
  const memory = memoryQueue([], { claimPending, receive: async () => [] });
  state = { clock: START };
  const worker = createQueueWorker({
    queue: memory.queue, sink: acked, emptyPollDelayMs: 1000, claimIdleMs: 40_000, now: () => state.clock, sleep: async ms => { state.clock += ms; },
  });
  const done = worker.start();
  await until(() => claims.length >= 3, "three claims");
  await worker.stop();
  await done;
  assert.deepEqual(claims.slice(0, 3), [0, 5000, 10_000].map(ms => [START + ms, 40_000, 10]));
});

test("a backlog of claimed messages is drained without starving new ones", async () => {
  const old = Array.from({ length: 6 }, (_, i) => message(`old${i}`));
  const { sink, keys } = scripted();
  const memory = memoryQueue(["new0", "new1", "new2"].map(id => message(id)), { claimPending: async ({ maxMessages }) => old.splice(0, maxMessages) });
  const worker = createQueueWorker({ queue: memory.queue, sink, ...FAST, batchSize: 2, claimIntervalMs: 60_000 });
  const done = worker.start();
  await until(() => worker.stats().delivered === 9, "everything");
  await worker.stop();
  await done;
  assert.deepEqual(keys, ["old0", "old1", "new0", "new1", "old2", "old3", "new2", "old4", "old5"].map(keyOf));
});

test("end to end: an outage and a crash before the ACK store the event exactly once", async () => {
  const collector = new Map();
  let down = true;
  const sink = http.createHttpSink({
    url: "https://collector.example/v1", token: "token-1", maxRetries: 0,
    fetch: async (_, init) => {
      if (down) return new Response(null, { status: 503 });
      const key = init.headers["Idempotency-Key"];
      const isRepeat = collector.has(key);
      collector.set(key, init.body);
      return new Response(null, { status: isRepeat ? 200 : 201, headers: { "Idempotency-Key": key } });
    },
  });
  let crash = true;
  const memory = memoryQueue();
  const { ack } = memory.queue;
  memory.queue.ack = original => { if (crash) { crash = false; return never(); } return ack(original); };
  const produce = createQueueSink({ queue: { enqueue: async ({ body }) => { memory.push(message("a", { body })); return { ok: true }; } } });
  const { idempotencyKey } = await produce(event());

  const first = createQueueWorker({ queue: memory.queue, sink, defaultRetryDelayMs: 0 });
  assert.equal((await first.drainOnce()).results[0].reason, "server_error");
  down = false;
  const crashed = first.drainOnce({ waitTimeMs: 0 });
  await until(() => collector.size === 1, "the event to be stored");
  await first.stop({ timeoutMs: 0 });
  assert.deepEqual((await crashed).acknowledgedIds, []);

  memory.pending.get("a").dueAt = 0; // the lease ends
  const batch = await createQueueWorker({ queue: memory.queue, sink }).drainOnce({ waitTimeMs: 0 });
  assert.deepEqual([batch.acknowledgedIds, batch.results[0].status, memory.pending.size], [["a"], 200, 0]);
  assert.deepEqual([...collector], [[idempotencyKey, JSON.stringify(event())]]);
});

// --- The metrics extension ---------------------------------------------------------

/** The optional extension of an event, fully measured. */
const metrics = (overrides = {}) => ({
  schema: "marque.metrics.v1", format: "markdown", processingUs: 1834, region: "us-east-1", compression: "br",
  compressedBytesBefore: 2101, compressedBytesAfter: 913, ...overrides,
});
/** The same object with its keys the other way round, nested ones too. */
const reversed = value => (value === null || typeof value !== "object" ? value
  : Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reversed(inner)])));

const extendedEvent = (overrides, eventOverrides) => event({ ...eventOverrides, metrics: metrics(overrides) });
const MALFORMED_METRICS = [
  null, undefined, "s3cr3t", [], {}, metrics({ s3cr3t: 1 }), metrics({ schema: "s3cr3t" }), metrics({ format: "s3cr3t" }), metrics({ processingUs: -1 }),
  metrics({ region: "s3cr3t region" }), metrics({ compression: "s3cr3t" }), metrics({ compressedBytesBefore: null }),
];

test("an envelope keeps metrics, in canonical order at every level", () => {
  const canonical = envelope({ event: extendedEvent() });
  const text = JSON.stringify(canonical);
  const made = createQueueEnvelope(reversed(extendedEvent()), { idempotencyKey: KEY, enqueuedAt: canonical.enqueuedAt });
  assert.equal(JSON.stringify(made), text);
  assert.deepEqual(validateQueueEnvelope(reversed(canonical)), { ok: true });
  assert.equal(serializeQueueEnvelope(reversed(canonical)), text);
  for (const input of [text, JSON.stringify(reversed(canonical)), reversed(canonical)]) {
    const parsed = parseQueueEnvelope(input);
    assert.deepEqual([parsed.ok, JSON.stringify(parsed.envelope)], [true, text]);
  }
  // Copies: the producer's own object cannot change one later.
  const mine = extendedEvent();
  const copy = createQueueEnvelope(mine);
  mine.metrics.processingUs = 1;
  assert.deepEqual(copy.event, extendedEvent());

  const base = createQueueEnvelope(event());
  assert.equal(Object.hasOwn(base.event, "metrics"), false, "a base event gains nothing");
});

test("the largest extended event fits, and the size limit still holds", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const largest = extendedEvent(
    { processingUs: 3_600_000_000, region: "r".repeat(32), compression: "gzip", compressedBytesBefore: max, compressedBytesAfter: max },
    { page: `/${"a".repeat(254)}`, htmlBytesBefore: max, htmlBytesAfter: max },
  );
  const text = serializeQueueEnvelope(envelope({ idempotencyKey: "k".repeat(128), event: largest }));
  assert.ok(text !== null && text.length < MAX_QUEUE_ENVELOPE_BYTES / 3, String(text?.length));
  assert.equal(parseQueueEnvelope(text.padEnd(MAX_QUEUE_ENVELOPE_BYTES, " ")).ok, true);
  assert.deepEqual(parseQueueEnvelope(text.padEnd(MAX_QUEUE_ENVELOPE_BYTES + 1, " ")), { ok: false, reason: "payload_too_large" });
});

test("malformed metrics invalidate the envelope and are never dropped from it", async () => {
  for (const value of MALFORMED_METRICS) {
    const bad = event({ metrics: value });
    assert.equal(createQueueEnvelope(bad), null, inspect(value));
    assert.equal(serializeQueueEnvelope(envelope({ event: bad })), null);
    for (const check of [validateQueueEnvelope, parseQueueEnvelope]) {
      assert.deepEqual(check(envelope({ event: bad })), { ok: false, reason: "invalid_event" }, inspect(value));
    }
    const { sink, calls } = producer();
    const result = await sink(bad);
    assert.deepEqual([...pickEnqueue(result), calls.length], [false, "invalid_event", 0, false, 0]);
    assert.ok(!inspect(result).includes("s3cr3t"));
  }
  // A getter that changes its answer cannot get another value in.
  let reads = 0;
  const shifty = Object.defineProperty(event(), "metrics", { get: () => (reads++ < 1 ? metrics() : metrics({ region: "s3cr3t region" })), enumerable: true });
  assert.equal(createQueueEnvelope(shifty), null);
});

test("the sink stores frozen metrics, the same for every attempt", async () => {
  const attempts = [];
  const vandal = ({ envelope: given, body, idempotencyKey }) => {
    assert.throws(() => { given.event.metrics.region = "changed"; }, TypeError);
    assert.throws(() => { delete given.event.metrics; }, TypeError);
    attempts.push([JSON.stringify(given), body, idempotencyKey]);
    return attempts.length < 3 ? { ok: false, reason: "queue_unavailable" } : stored();
  };
  const { sink, calls } = producer(vandal, { maxRetries: 5 });
  const mine = reversed(extendedEvent());
  const pending = sink(mine, { idempotencyKey: KEY });
  mine.metrics.format = "changed";
  assert.deepEqual(pickEnqueue(await pending), [true, "enqueued", 3, false]);
  const want = JSON.stringify(envelope({ enqueuedAt: "2026-12-21T17:51:16Z", event: extendedEvent() }));
  assert.deepEqual(attempts, Array(3).fill([want, want, KEY]));
  assert.ok(Object.isFrozen(calls[0].item.envelope.event.metrics));
  assert.equal(Object.isFrozen(mine.metrics), false, "the caller's object is left alone");
});

test("a deliverer hands on base and extended events alike, and dead-letters malformed metrics", async () => {
  const seen = [];
  const { deliver, deliverBatch } = createQueueDeliverer({ sink: (given, options) => { seen.push([given, options.idempotencyKey]); return unavailable(given, options); } });
  const body = JSON.stringify(reversed(envelope({ event: extendedEvent() })));
  for (const deliveryCount of [1, 2, 5]) {
    const decision = await deliver({ id: "m", body, deliveryCount });
    assert.deepEqual([decision.action, decision.idempotencyKey], [deliveryCount === 5 ? "dead_letter" : "retry", KEY]);
  }
  assert.deepEqual(seen.map(([given, key]) => [JSON.stringify(given), key]), Array(3).fill([JSON.stringify(extendedEvent()), KEY]));

  seen.length = 0;
  const bodies = [event(), extendedEvent(), event({ metrics: metrics({ format: "s3cr3t" }) }), extendedEvent({ format: "html", processingUs: 0 })]
    .map(each => JSON.stringify(envelope({ event: each })));
  const batch = await deliverBatch(bodies.map((text, i) => ({ id: `m${i}`, body: text })));
  assert.deepEqual(batch.results.map(({ action, reason, poison }) => [action, reason, poison]), [
    ["retry", "server_error", false], ["retry", "server_error", false], ["dead_letter", "invalid_event", true], ["retry", "server_error", false],
  ]);
  assert.deepEqual(seen.map(([given]) => given), [event(), extendedEvent(), extendedEvent({ format: "html", processingUs: 0 })]);
  assert.ok(!inspect(batch, { depth: 9 }).includes("s3cr3t"));
});

test("a worker keeps metrics and the key through retries, reclaims and dead letters", async () => {
  const events = { base: event(), extended: extendedEvent(), stuck: extendedEvent({ region: "eu-west-1" }), broken: event({ metrics: { s3cr3t: 1 } }) };
  const items = Object.entries(events).map(([id, each]) => message(id, { body: JSON.stringify(envelope({ idempotencyKey: keyOf(id), event: each })) }));
  const memory = memoryQueue(items);
  const { deadLetter } = memory.queue;
  const deadBodies = [];
  memory.queue.deadLetter = (original, info) => { deadBodies.push(original.body); return deadLetter(original, info); };
  const attempts = {};
  const sink = (given, options) => {
    const { idempotencyKey: key } = options;
    (attempts[key] ??= []).push(JSON.stringify(given));
    return (key === keyOf("stuck") || attempts[key].length < 3 ? unavailable : acked)(given, options);
  };
  const work = () => createQueueWorker({ queue: memory.queue, sink, defaultRetryDelayMs: 0, maxDeliveries: 4 }).drainOnce({ waitTimeMs: 0 });

  assert.deepEqual(counts(await work()), [4, 0, 3, 0, 1, 3]);
  assert.deepEqual(counts(await work()), [3, 0, 3, 0, 0, 3]);
  for (const entry of memory.pending.values()) entry.dueAt = 0; // another worker's lease ended
  assert.deepEqual(counts(await work()), [3, 2, 1, 0, 0, 1]);
  assert.deepEqual(counts(await work()), [1, 0, 0, 0, 1, 0]);

  assert.deepEqual(attempts, Object.fromEntries([["base", 3], ["extended", 3], ["stuck", 4]].map(([id, times]) => [keyOf(id), Array(times).fill(JSON.stringify(events[id]))])));
  assert.deepEqual(deadBodies, [items[3].body, items[2].body], "a dead letter is the stored text, so a replay loses nothing");
  assert.deepEqual(memory.dead.map(info => [info.reason, info.poison, info.exhausted, info.idempotencyKey]), [
    ["invalid_event", true, false, null], ["server_error", false, true, keyOf("stuck")],
  ]);
  assert.equal(memory.pending.size, 0);
});

// --- Agents ------------------------------------------------------------------------

/** Who made a request, as `observeAgents` records it. */
const agent = (overrides = {}) => ({
  schema: "marque.agent.v1", family: "FirecrawlAgent", kind: "fetcher", verification: "claimed", prefersMarkdown: true, ...overrides,
});
const readerAgent = (overrides = {}) => agent({ family: "Claude-User", kind: "reader", ...overrides });
/** Neither a known family nor a preference for Markdown. An observation needs one, unless its reason is "ambiguous_agent". */
const NO_SIGNAL = agent({ family: null, kind: "unknown", verification: "unknown", prefersMarkdown: false });
/** A request from an agent that is no reader. */
const observation = (overrides = {}) => ({
  schema: "marque.agent_observation.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  agent: agent(), result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});
/** The one observation without a signal: the request names agents that contradict each other. */
const ambiguous = () => observation({ agent: NO_SIGNAL, result: "original", reason: "ambiguous_agent", format: null });
/** A request from a reader. With an agent, an event carries its format itself. */
const readerEvent = ({ metrics: measured, ...overrides } = {}) => event({
  ...(measured !== undefined && { metrics: measured }), agent: readerAgent(), format: "markdown", ...overrides,
});
/** Every way an agent can make an event invalid. The text "s3cr3t" must never come back. */
const MALFORMED_AGENT_EVENTS = [
  observation({ agent: NO_SIGNAL }), observation({ agent: undefined }), observation({ agent: null }), observation({ reader: "Claude-User" }),
  observation({ agent: agent({ s3cr3t: 1 }) }), observation({ agent: agent({ family: "s3cr3t" }) }), observation({ agent: agent({ kind: "reader" }) }),
  observation({ agent: agent({ verification: "unknown" }) }), observation({ agent: agent({ verification: "s3cr3t" }) }),
  observation({ agent: agent({ family: null }) }), observation({ agent: agent({ prefersMarkdown: "s3cr3t" }) }), observation({ format: "s3cr3t" }),
  observation({ result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null }), observation({ reason: "s3cr3t" }),
  observation({ metrics: metrics({ format: "html" }) }), observation({ metrics: null }), observation({ schema: "marque.agent_observation.v2" }),
  readerEvent({ agent: agent({ family: "s3cr3t" }) }), readerEvent({ agent: null }), readerEvent({ agent: agent({ s3cr3t: 1 }) }), event({ format: "markdown" }),
  // An agent that is not the reader, and an agent and a format without each other.
  readerEvent({ agent: readerAgent({ family: "Perplexity-User" }) }), readerEvent({ agent: agent() }), event({ agent: readerAgent() }),
  readerEvent({ format: "s3cr3t" }), readerEvent({ metrics: metrics({ format: "html" }) }), readerEvent({ reason: "ambiguous_agent", result: "original", format: null }),
  { ...ambiguous(), reason: "not_optimized" }, { ...ambiguous(), reason: "interactive_agent" },
];

/** One event of each new shape. */
const AGENT_EVENTS = [
  readerEvent(), readerEvent({ metrics: metrics(), agent: readerAgent({ verification: "verified" }) }),
  observation(), observation({ metrics: metrics() }),
  observation({ agent: agent({ family: "GPTBot", kind: "training", prefersMarkdown: false }), result: "original", reason: "crawler_not_eligible", format: null }),
  ambiguous(),
];

test("the same envelope schema wraps events of both schemas, in canonical order at every level", () => {
  for (const each of AGENT_EVENTS) {
    const canonical = envelope({ event: each });
    const text = JSON.stringify(canonical);
    assert.equal(JSON.stringify(createQueueEnvelope(reversed(each), { idempotencyKey: KEY, enqueuedAt: canonical.enqueuedAt })), text);
    assert.deepEqual(validateQueueEnvelope(reversed(canonical)), { ok: true });
    assert.equal(serializeQueueEnvelope(reversed(canonical)), text);
    for (const input of [text, JSON.stringify(reversed(canonical)), reversed(canonical)]) {
      const parsed = parseQueueEnvelope(input);
      assert.deepEqual([parsed.ok, JSON.stringify(parsed.envelope)], [true, text]);
    }
    const mine = structuredClone(each);
    const copy = createQueueEnvelope(mine);
    mine.agent.family = "s3cr3t";
    assert.deepEqual(copy.event, each, "a copy, not the producer's own object");
    assert.equal(copy.schema, "marque.queue.v1");
  }
});

test("the largest observation fits an envelope", () => {
  const max = Number.MAX_SAFE_INTEGER;
  const largest = observation({
    page: `/${"a".repeat(254)}`, agent: agent({ family: "Google-GeminiNotebook" }), htmlBytesBefore: max, htmlBytesAfter: max,
    metrics: metrics({ processingUs: 3_600_000_000, region: "r".repeat(32), compression: "gzip", compressedBytesBefore: max, compressedBytesAfter: max }),
  });
  const text = serializeQueueEnvelope(envelope({ idempotencyKey: "k".repeat(128), event: largest }));
  assert.ok(text !== null && text.length < MAX_QUEUE_ENVELOPE_BYTES / 3, String(text?.length));
});

test("a malformed or tampered agent event invalidates its envelope", async () => {
  for (const bad of MALFORMED_AGENT_EVENTS) {
    assert.equal(createQueueEnvelope(bad), null, inspect(bad));
    assert.equal(serializeQueueEnvelope(envelope({ event: bad })), null);
    for (const check of [validateQueueEnvelope, parseQueueEnvelope]) {
      assert.deepEqual(check(envelope({ event: bad })), { ok: false, reason: "invalid_event" }, inspect(bad));
    }
    const { sink, calls } = producer();
    const result = await sink(bad);
    assert.deepEqual([...pickEnqueue(result), calls.length], [false, "invalid_event", 0, false, 0]);
    assert.ok(!inspect(result).includes("s3cr3t"));
  }
  // Text changed in the queue, and an envelope that names the event's schema as its own.
  const text = JSON.stringify(envelope({ event: observation() }));
  for (const [from, to, reason] of [
    ['"kind":"fetcher"', '"kind":"reader"', "invalid_event"], ['"FirecrawlAgent"', '"Claude-User"', "invalid_event"],
    ["marque.agent_observation.v1", "marque.response.v1", "invalid_event"], ["marque.queue.v1", "marque.agent_observation.v1", "invalid_schema"],
  ]) {
    assert.ok(text.includes(from));
    assert.deepEqual(parseQueueEnvelope(text.replace(from, to)), { ok: false, reason });
  }
  let reads = 0;
  const shifty = Object.defineProperty(observation(), "agent", { get: () => (reads++ < 1 ? agent() : agent({ family: "s3cr3t" })), enumerable: true });
  assert.equal(createQueueEnvelope(shifty), null);
});

test("the sink stores a frozen agent, the same for every attempt", async () => {
  for (const each of AGENT_EVENTS) {
    const attempts = [];
    const vandal = ({ envelope: given, body, idempotencyKey }) => {
      assert.throws(() => { given.event.agent.family = "changed"; }, TypeError);
      assert.throws(() => { delete given.event.agent; }, TypeError);
      attempts.push([JSON.stringify(given), body, idempotencyKey]);
      return attempts.length < 3 ? { ok: false, reason: "queue_unavailable" } : stored();
    };
    const { sink } = producer(vandal, { maxRetries: 5 });
    const mine = reversed(each);
    const pending = sink(mine, { idempotencyKey: KEY });
    mine.agent.family = "changed";
    assert.deepEqual(pickEnqueue(await pending), [true, "enqueued", 3, false]);
    const want = JSON.stringify(envelope({ enqueuedAt: "2026-12-21T17:51:16Z", event: each }));
    assert.deepEqual(attempts, Array(3).fill([want, want, KEY]));
    assert.equal(Object.isFrozen(mine.agent), false, "the caller's object is left alone");
  }
});

test("a worker delivers both schemas, keeps the key through retries, and dead-letters what can be replayed", async () => {
  const events = { reader: AGENT_EVENTS[1], observed: observation(), stuck: observation({ metrics: metrics() }), broken: observation({ agent: NO_SIGNAL }) };
  const items = Object.entries(events).map(([id, each]) => message(id, { body: JSON.stringify(envelope({ idempotencyKey: keyOf(id), event: each })) }));
  const memory = memoryQueue(items);
  const { deadLetter } = memory.queue;
  const deadBodies = [];
  memory.queue.deadLetter = (original, info) => { deadBodies.push(original.body); return deadLetter(original, info); };
  const attempts = {};
  let isStuck = true;
  const sink = (given, options) => {
    const { idempotencyKey: key } = options;
    (attempts[key] ??= []).push(JSON.stringify(given));
    return ((key === keyOf("stuck") && isStuck) || attempts[key].length < 2 ? unavailable : acked)(given, options);
  };
  const work = queue => createQueueWorker({ queue, sink, defaultRetryDelayMs: 0, maxDeliveries: 2 }).drainOnce({ waitTimeMs: 0 });

  assert.deepEqual(counts(await work(memory.queue)), [4, 0, 3, 0, 1, 3]);
  for (const entry of memory.pending.values()) entry.dueAt = 0;
  assert.deepEqual(counts(await work(memory.queue)), [3, 2, 0, 0, 1, 0]);
  assert.deepEqual(deadBodies, [items[3].body, items[2].body]);
  assert.deepEqual(memory.dead.map(info => [info.reason, info.poison, info.exhausted, info.idempotencyKey]), [
    ["invalid_event", true, false, null], ["server_error", false, true, keyOf("stuck")],
  ]);
  assert.ok(!inspect(memory.dead).includes("Firecrawl"));

  // Replaying the stored text delivers the same event under the same key.
  isStuck = false;
  const replayed = memoryQueue([{ id: "again", body: deadBodies[1], deliveryCount: 1 }]);
  assert.equal((await work(replayed.queue)).delivered, 1);
  assert.deepEqual(attempts, Object.fromEntries([["reader", 2], ["observed", 2], ["stuck", 3]].map(([id, times]) => [
    keyOf(id), Array(times).fill(JSON.stringify(events[id])),
  ])));
});

// --- Configured actions ----------------------------------------------------------

/** One step of an action the site owner configured. */
const action = (overrides = {}) => ({
  schema: "marque.action.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  action: "check_availability", stage: "invocation", reader: "Claude-User", format: null, outcome: null, ...overrides,
});
/** Every stage, with each format and outcome it can have. */
const ACTION_STEPS = [
  { stage: "exposure", format: "html" }, { stage: "exposure", format: "markdown" }, { stage: "invocation" },
  ...["success", "unavailable", "invalid", "error"].map(outcome => ({ stage: "outcome", outcome })), { stage: "conversion" },
];
/** Each step by a known reader, and by nobody in particular. */
const ACTION_EVENTS = ACTION_STEPS.flatMap(step => ["ChatGPT-User", null].map(reader => action({ ...step, reader })));
/** Every way an action event can be invalid. Neither "s3cr3t" nor an endpoint must ever come back. */
const MALFORMED_ACTION_EVENTS = [
  // An alias is never an endpoint, a URL or free text.
  ...["/api/availability", "https://s3cr3t.example/", "s3cr3t text", "Check_availability", "1check", "", "a".repeat(65), null, 7]
    .map(alias => action({ action: alias })),
  ...["s3cr3t", "Exposure", "", null].map(stage => action({ stage })),
  ...["invocation", "conversion"].map(stage => action({ stage, format: "html" })), action({ stage: "outcome", outcome: "success", format: "markdown" }),
  action({ stage: "exposure" }), action({ stage: "exposure", format: "s3cr3t" }),
  ...["invocation", "conversion"].map(stage => action({ stage, outcome: "success" })), action({ stage: "exposure", format: "html", outcome: "success" }),
  action({ stage: "outcome" }), action({ stage: "outcome", outcome: "s3cr3t" }),
  ...["s3cr3t", "GPTBot", "", undefined].map(reader => action({ reader })),
  action({ s3cr3t: 1 }), action({ metrics: metrics() }), action({ agent: agent() }), action({ result: "compact", reason: "optimized" }),
  action({ page: "/pricing?s3cr3t=1" }), action({ environment: "s3cr3t" }), action({ adapter: "s3cr3t" }), action({ ts: "s3cr3t" }),
  // One schema's fields under another's name.
  action({ schema: "marque.action.v2" }), action({ schema: "marque.response.v1" }), action({ schema: "marque.agent_observation.v1" }),
  action({ schema: "marque.queue.v1" }), event({ schema: "marque.action.v1" }), observation({ schema: "marque.action.v1" }),
  ...Object.keys(action()).map(key => Object.fromEntries(Object.entries(action()).filter(([name]) => name !== key))),
];

test("the same envelope schema wraps every stage of an action, in canonical order at every level", () => {
  for (const each of ACTION_EVENTS) {
    const canonical = envelope({ event: each });
    const text = JSON.stringify(canonical);
    const mine = reversed(each);
    const made = createQueueEnvelope(mine, { idempotencyKey: KEY, enqueuedAt: canonical.enqueuedAt });
    Object.assign(mine, { action: "s3cr3t", reader: "Claude-User" });
    assert.equal(JSON.stringify(made), text, "a copy, not the producer's own object");
    assert.equal(made.schema, "marque.queue.v1");
    assert.deepEqual(validateQueueEnvelope(reversed(canonical)), { ok: true });
    assert.equal(serializeQueueEnvelope(reversed(canonical)), text);
    for (const input of [text, JSON.stringify(reversed(canonical)), reversed(canonical)]) {
      const parsed = parseQueueEnvelope(input);
      assert.deepEqual([parsed.ok, JSON.stringify(parsed.envelope)], [true, text]);
      assert.notEqual(parsed.envelope.event, input.event);
    }
  }
});

test("the largest action event fits an envelope", () => {
  const largest = action({
    page: `/${"a".repeat(254)}`, action: "a".repeat(64), stage: "outcome", reader: "Perplexity-User", outcome: "unavailable",
  });
  const text = serializeQueueEnvelope(envelope({ idempotencyKey: "k".repeat(128), event: largest }));
  assert.ok(text !== null && text.length < MAX_QUEUE_ENVELOPE_BYTES / 4, String(text?.length));
  assert.deepEqual(parseQueueEnvelope(text).envelope.event, largest);
});

test("a malformed or tampered action event invalidates its envelope", async () => {
  const throwing = Object.defineProperty(action(), "action", { get: boom, enumerable: true });
  for (const bad of [throwing, ...MALFORMED_ACTION_EVENTS]) {
    assert.equal(createQueueEnvelope(bad), null, inspect(bad));
    assert.equal(serializeQueueEnvelope(envelope({ event: bad })), null);
    for (const check of [validateQueueEnvelope, parseQueueEnvelope]) {
      assert.deepEqual(check(envelope({ event: bad })), { ok: false, reason: "invalid_event" }, inspect(bad));
    }
    const { sink, calls } = producer();
    const result = await sink(bad);
    assert.deepEqual([...pickEnqueue(result), calls.length], [false, "invalid_event", 0, false, 0]);
    assert.doesNotMatch(inspect(result), /s3cr3t|availability/);
  }
  // Text changed in the queue, and envelopes and events that name each other's schema.
  const texts = Object.fromEntries([action({ stage: "outcome", outcome: "success" }), event(), observation()]
    .map(each => [each.schema, JSON.stringify(envelope({ event: each }))]));
  const [ACTION, RESPONSE, OBSERVATION, QUEUE] = ["marque.action.v1", "marque.response.v1", "marque.agent_observation.v1", "marque.queue.v1"];
  for (const [schema, from, to, reason] of [
    [ACTION, '"check_availability"', '"/api/s3cr3t"', "invalid_event"], [ACTION, '"stage":"outcome"', '"stage":"conversion"', "invalid_event"],
    [ACTION, '"outcome":"success"', '"outcome":null', "invalid_event"], [ACTION, '"format":null', '"format":"html"', "invalid_event"],
    ...[RESPONSE, OBSERVATION, QUEUE].map(other => [ACTION, ACTION, other, "invalid_event"]),
    [RESPONSE, RESPONSE, ACTION, "invalid_event"], [OBSERVATION, OBSERVATION, ACTION, "invalid_event"],
    ...[ACTION, RESPONSE, OBSERVATION].map(inner => [inner, QUEUE, ACTION, "invalid_schema"]),
  ]) {
    assert.ok(texts[schema].includes(from));
    assert.deepEqual(parseQueueEnvelope(texts[schema].replace(from, to)), { ok: false, reason }, `${schema}: ${from} to ${to}`);
  }
  // A getter that changes its answer cannot get another value in, whichever read it changes on.
  for (let good = 1; good < 6; good += 1) {
    let reads = 0;
    const get = () => (reads++ < good ? "check_availability" : "/s3cr3t");
    const made = createQueueEnvelope(Object.defineProperty(action(), "action", { get, enumerable: true }));
    if (made !== null) assert.deepEqual(made.event, action());
  }
});

test("the sink stores a frozen action event, the same for every attempt", async () => {
  for (const each of ACTION_EVENTS) {
    const attempts = [];
    const vandal = item => {
      const { envelope: given, body, idempotencyKey } = item;
      assert.ok([item, given, given.event].every(Object.isFrozen));
      assert.throws(() => { given.event.action = "changed"; }, TypeError);
      assert.throws(() => { delete given.event.reader; }, TypeError);
      assert.throws(() => { given.event.metrics = {}; }, TypeError);
      attempts.push([JSON.stringify(given), body, idempotencyKey]);
      return attempts.length < 3 ? { ok: false, reason: "queue_unavailable" } : stored();
    };
    const { sink } = producer(vandal, { maxRetries: 5 });
    const mine = reversed(each);
    const pending = sink(mine, { idempotencyKey: KEY });
    mine.action = "changed";
    assert.deepEqual(pickEnqueue(await pending), [true, "enqueued", 3, false]);
    const want = JSON.stringify(envelope({ enqueuedAt: "2026-12-21T17:51:16Z", event: each }));
    assert.deepEqual(attempts, Array(3).fill([want, want, KEY]));
    assert.equal(Object.isFrozen(mine), false, "the caller's object is left alone");
  }
});

test("a worker delivers all three schemas, keeps the key through retries and replays, and dead-letters malformed actions", async () => {
  const good = {
    response: event(), measured: readerEvent({ metrics: metrics() }), observed: observation(),
    ...Object.fromEntries(ACTION_EVENTS.map((each, i) => [`action-${i}`, each])), stuck: action({ stage: "conversion", reader: null }),
  };
  const broken = {
    endpoint: action({ action: "/api/availability" }), s3cr3t: action({ s3cr3t: 1 }), renamed: event({ schema: "marque.action.v1" }),
  };
  const items = Object.entries({ ...good, ...broken })
    .map(([id, each]) => message(id, { body: JSON.stringify(envelope({ idempotencyKey: keyOf(id), event: each })) }));
  const bodyById = Object.fromEntries(items.map(({ id, body }) => [id, body]));
  const memory = memoryQueue(items);
  const { deadLetter } = memory.queue;
  const deadBodies = [];
  memory.queue.deadLetter = (original, info) => { deadBodies.push(original.body); return deadLetter(original, info); };
  const attempts = {};
  let isStuck = true;
  const sink = (given, options) => {
    const { idempotencyKey: key } = options;
    (attempts[key] ??= []).push(JSON.stringify(given));
    return ((key === keyOf("stuck") && isStuck) || attempts[key].length < 2 ? unavailable : acked)(given, options);
  };
  const decisions = [];
  const work = queue => createQueueWorker({
    queue, sink, batchSize: 100, defaultRetryDelayMs: 0, maxDeliveries: 2, onDelivery: decision => { decisions.push(decision); },
  }).drainOnce({ waitTimeMs: 0 });

  const [all, ok] = [items.length, Object.keys(good).length];
  assert.deepEqual(counts(await work(memory.queue)), [all, 0, ok, 0, 3, ok]);
  for (const entry of memory.pending.values()) entry.dueAt = 0;
  assert.deepEqual(counts(await work(memory.queue)), [ok, ok - 1, 0, 0, 1, 0]);
  assert.deepEqual(deadBodies, ["endpoint", "s3cr3t", "renamed", "stuck"].map(id => bodyById[id]), "a dead letter is the stored text");
  assert.deepEqual(memory.dead.map(info => [info.reason, info.poison, info.exhausted, info.idempotencyKey]), [
    ...Array(3).fill(["invalid_event", true, false, null]), ["server_error", false, true, keyOf("stuck")],
  ]);
  const visible = decisions.map(({ id: _, ...decision }) => decision);
  assert.doesNotMatch(inspect([visible, memory.dead.map(({ originalId: _, ...info }) => info)], { depth: 9 }), /s3cr3t|availability/);

  // Replaying the stored text delivers the same event under the same key.
  isStuck = false;
  const replayed = memoryQueue([{ id: "again", body: deadBodies.at(-1), deliveryCount: 1 }]);
  assert.equal((await work(replayed.queue)).delivered, 1);
  assert.deepEqual(attempts, Object.fromEntries(Object.entries(good).map(([id, each]) => [
    keyOf(id), Array(id === "stuck" ? 3 : 2).fill(JSON.stringify(each)),
  ])));
});
