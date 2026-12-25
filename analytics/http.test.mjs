import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { inspect } from "node:util";
import {
  createHttpSink, HTTP_SINK_DEFAULTS, IDEMPOTENCY_KEY_HEADER, isValidBearerToken, isValidIdempotencyKey, parseRetryAfter,
} from "./http.mjs";
import { createAnalyticsCollector, dispatchToSink } from "./index.mjs";
import { serializeEvent } from "./schema.mjs";

const URL_OK = "https://collector.example/v1/events";
const TOKEN = "ingest-token-1";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DIAGNOSTIC_KEYS = [
  "ok", "outcome", "reason", "status", "attempts", "retries", "retryable", "durationMs", "idempotencyKey", "retryAfterMs",
];
const START = Date.UTC(2026, 11, 21, 17, 51, 16);

const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});

const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const boom = () => { throw new Error("boom"); };
const sentKey = init => init.headers[IDEMPOTENCY_KEY_HEADER];

/** A response that echoes the request's key, as the ACK contract requires. */
const ack = (init, status = 201, headers = {}) =>
  new Response(status === 204 ? null : "{}", { status, headers: { [IDEMPOTENCY_KEY_HEADER]: sentKey(init), ...headers } });

const fail = (status, headers = {}) => () => new Response("no", { status, headers });

/** A fetch that never answers, and rejects when aborted like the real one. */
const hang = init => new Promise((_, reject) => {
  init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
});

/**
 * A sink on a fake clock. `script` holds one `init => Response | Promise`
 * per attempt, and its last entry repeats.
 */
function setup(script = [ack], options = {}) {
  const state = { calls: [], sleeps: [], results: [], clock: START };
  const steps = Array.isArray(script) ? script : [script];
  const sink = createHttpSink({
    url: URL_OK,
    token: TOKEN,
    now: () => state.clock,
    sleep: async ms => { state.sleeps.push(ms); state.clock += ms; },
    random: () => 1,
    fetch: (url, init) => {
      state.calls.push({ url, init });
      return steps[Math.min(state.calls.length, steps.length) - 1](init);
    },
    onResult: diagnostic => { state.results.push(diagnostic); },
    ...options,
  });
  return Object.assign(state, { sink });
}

const pick = ({ ok, reason, status, attempts, retryable }) => [ok, reason, status, attempts, retryable];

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

test("the HTTP sink's closure is schema and the core it reads, on Web APIs only, and index does not load it", () => {
  const graph = runtimeGraph(new URL("./http.mjs", import.meta.url));
  assert.deepEqual([...graph.keys()].sort(), [
    "analytics/http.mjs", "analytics/schema.mjs", "core/agents.mjs", "core/negotiation.mjs", "core/reader.mjs",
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

// --- Helpers -------------------------------------------------------------------

test("constants and defaults are frozen", () => {
  assert.equal(IDEMPOTENCY_KEY_HEADER, "Idempotency-Key");
  assert.deepEqual(HTTP_SINK_DEFAULTS, { timeoutMs: 3000, maxRetries: 2, maxTotalMs: 10000, baseDelayMs: 200, maxDelayMs: 2000 });
  assert.ok(Object.isFrozen(HTTP_SINK_DEFAULTS));
});

test("key and token validators accept only safe header values", () => {
  for (const ok of ["abcdefgh", "A.b_c-12", "a".repeat(128)]) assert.equal(isValidIdempotencyKey(ok), true, ok);
  for (const bad of ["short", "a".repeat(129), "has space1", "abcdefgh\n", "ключключ", "", null, 12345678, ["abcdefgh"]]) {
    assert.equal(isValidIdempotencyKey(bad), false, String(bad));
  }
  for (const ok of ["x", "!~", "a".repeat(4096)]) assert.equal(isValidBearerToken(ok), true);
  for (const bad of ["", " ", "a b", "a\t", "a\r\nX: 1", "a\n", "a\u0000", "a\u007f", "é", "a".repeat(4097), null, 1, ["x"]]) {
    assert.equal(isValidBearerToken(bad), false, JSON.stringify(bad));
  }
});

test("parseRetryAfter reads seconds and the three HTTP-date forms, and nothing else", () => {
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter(" 120 "), 120_000);
  for (const huge of ["9007199254740991", "9".repeat(400)]) assert.equal(parseRetryAfter(huge), Number.MAX_SAFE_INTEGER);

  const now = Date.UTC(1994, 10, 6, 8, 49, 7);
  for (const date of ["Sun, 06 Nov 1994 08:49:37 GMT", "Sunday, 06-Nov-94 08:49:37 GMT", "Sun Nov  6 08:49:37 1994"]) {
    assert.equal(parseRetryAfter(date, now), 30_000, date);
    assert.equal(parseRetryAfter(date, now + 60_000), 0, `${date} in the past`);
  }
  // A two-digit year is at most 50 years ahead.
  assert.equal(parseRetryAfter("Sunday, 06-Nov-94 08:49:37 GMT", START), 0);
  assert.equal(parseRetryAfter("Monday, 21-Dec-26 17:51:46 GMT", START), 30_000);

  for (const bad of [
    undefined, null, "", " ", 5, "-5", "+5", "1.5", "1e3", "0x10", "soon", "5 seconds", "2026-12-21", "2026-12-21T17:51:16Z",
    "Dec 21 2026", "Mon, 21 Dec 2026 17:51:16", "Mon, 21 Dec 2026 17:51:16 +0100", "Mon, 30 Feb 2026 00:00:00 GMT",
    "Mon, 00 Dec 2026 00:00:00 GMT", "Mon, 21 Dec 2026 24:00:00 GMT", "Mon, 21 Dec 2026 17:60:00 GMT", "Mon, 21 Foo 2026 17:51:16 GMT",
  ]) assert.equal(parseRetryAfter(bad, START), null, String(bad));
});

// --- Configuration -------------------------------------------------------------

/** The configuration error for `options`, after checking it is a TypeError that quotes none of `secrets`. */
function configError(options, secrets = []) {
  let error;
  try {
    createHttpSink(options);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof TypeError, `accepted ${inspect(options)}`);
  assert.match(error.message, /^marque: HTTP sink /);
  assert.equal(error.cause, undefined);
  for (const secret of secrets) assert.ok(!inspect(error).includes(secret), `echoed ${secret}`);
  return error;
}

test("only safe collector URLs are accepted, and errors never quote them", async () => {
  const secret = "s3cr3t-canary";
  const always = [
    `http://${secret}.example/`, `http://0.0.0.0/${secret}`, `http://192.168.0.1/${secret}`, `http://127.0.0.2/${secret}`,
    `http://localhost.${secret}.example/`, `http://[::2]/${secret}`, `ftp://localhost/${secret}`, `data:text/plain,${secret}`,
    `https://user:${secret}@host.example/`, `https://${secret}@host.example/`, `https://:${secret}@host.example/`,
    `https://host.example/#${secret}`, `https://host.example/${secret}#`, `https:\\\\host.example\\${secret}`,
    ` https://host.example/${secret}`, `https://host.example/${secret}\n`, `https://host.example/\t${secret}`,
    `//${secret}.example/`, `/${secret}`, secret, `https://${secret} bad/`,
  ];
  for (const allowLoopbackHttp of [false, true]) {
    for (const url of always) {
      configError({ url, token: TOKEN, allowLoopbackHttp }, [secret]);
      const { sink, calls } = setup(ack, { url: () => url, allowLoopbackHttp });
      assert.deepEqual(pick(await sink(event())), [false, "invalid_url", null, 0, false], url);
      assert.equal(calls.length, 0);
    }
    configError({ url: new URL(`https://u:${secret}@host.example/`), token: TOKEN, allowLoopbackHttp }, [secret]);
    for (const url of [undefined, null, "", 7, {}, ["https://host.example/"], { href: URL_OK }]) {
      configError({ url, token: TOKEN, allowLoopbackHttp });
    }
  }
  for (const url of ["http://127.0.0.1:8080/e", "http://localhost/e", "http://[::1]:8080/e"]) {
    configError({ url, token: TOKEN });
    configError({ url: new URL(url), token: TOKEN });
    const { sink, calls } = setup(ack, { url, allowLoopbackHttp: true });
    assert.equal((await sink(event())).ok, true);
    assert.equal(calls[0].url, url);
  }
});

test("a URL instance is read once, so later changes to it have no effect", async () => {
  const url = new URL(`${URL_OK}?source=a`);
  const { sink, calls } = setup(ack, { url });
  url.protocol = "http:";
  assert.equal((await sink(event())).ok, true);
  assert.equal(calls[0].url, `${URL_OK}?source=a`);
});

test("bad tokens and options are rejected without quoting them", () => {
  for (const options of [undefined, null, "x", 1]) configError(options);
  for (const token of [undefined, null, "", " ", "s3cr3t canary", "s3cr3t\r\nX-Evil: 1", "s3cr3t\n", 7, {}]) {
    configError({ url: URL_OK, token }, ["s3cr3t"]);
  }
  const base = { url: URL_OK, token: TOKEN };
  for (const [name, values] of Object.entries({
    timeoutMs: [0, -1, 30_001], maxRetries: [-1, 6], maxTotalMs: [0, 60_001], baseDelayMs: [-1, 30_001], maxDelayMs: [-1, 30_001],
  })) {
    for (const value of [...values, 1.5, NaN, Infinity, "100", null]) {
      assert.match(configError({ ...base, [name]: value }).message, new RegExp(name));
    }
  }
  assert.match(configError({ ...base, baseDelayMs: 500, maxDelayMs: 499 }).message, /maxDelayMs/);
  for (const name of ["allowLoopbackHttp", "requireAckHeader"]) {
    for (const value of [null, 0, 1, "true", {}]) assert.match(configError({ ...base, [name]: value }).message, new RegExp(name));
  }
  for (const name of ["onResult", "onSuccess", "onError", "fetch", "now", "sleep", "random", "generateIdempotencyKey"]) {
    for (const value of [1, "x", {}, true]) assert.match(configError({ ...base, [name]: value }).message, new RegExp(name));
    for (const value of [undefined, null]) assert.equal(typeof createHttpSink({ ...base, [name]: value }), "function");
  }
});

// --- Runtime settings ----------------------------------------------------------

test("url and token functions are read for each delivery, so secrets can rotate", async () => {
  let token = "first";
  let path = "a";
  const { sink, calls } = setup(ack, { url: () => new URL(`https://collector.example/${path}`), token: () => token });
  await sink(event());
  [token, path] = ["second", "b"];
  await sink(event());
  assert.deepEqual(calls.map(c => [c.url, c.init.headers.Authorization]), [
    ["https://collector.example/a", "Bearer first"], ["https://collector.example/b", "Bearer second"],
  ]);
});

test("missing, throwing and invalid runtime settings fail closed without a request", () => withoutUnhandledRejections(async () => {
  const rejected = () => Promise.reject(new Error("vault down"));
  const cases = [
    ...[undefined, null, ""].flatMap(v => [[{ url: () => v }, "missing_url"], [{ token: () => v }, "missing_token"]]),
    ...[boom, rejected, async () => URL_OK, () => 7, () => ({ get then() { throw new Error("x"); } })]
      .flatMap(f => [[{ url: f }, "invalid_url"], [{ token: f }, "invalid_token"]]),
    [{ token: () => "two words" }, "invalid_token"],
    [{ token: () => "a\r\nX-Evil: 1" }, "invalid_token"],
  ];
  for (const [options, reason] of cases) {
    const { sink, calls, results } = setup(ack, options);
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [false, reason, null, 0, false]);
    assert.equal(diagnostic.idempotencyKey, null);
    assert.deepEqual(results, [diagnostic]);
    assert.equal(calls.length, 0);
  }
}));

// --- Wire format ---------------------------------------------------------------

test("a delivery is one POST of the bare event", async () => {
  const { sink, calls } = setup();
  const diagnostic = await sink(event());
  assert.deepEqual(pick(diagnostic), [true, "ack", 201, 1, false]);
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, URL_OK);
  assert.deepEqual(Object.keys(init).sort(), ["body", "headers", "method", "redirect", "signal"]);
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "manual");
  assert.ok(init.signal instanceof AbortSignal);
  assert.equal(init.body, serializeEvent(event()));
  assert.deepEqual(JSON.parse(init.body), event());
  assert.deepEqual(init.headers, {
    "Content-Type": "application/json; charset=utf-8", Accept: "application/json",
    Authorization: `Bearer ${TOKEN}`, "Idempotency-Key": diagnostic.idempotencyKey,
  });
});

test("invalid events are never sent", async () => {
  const throwing = Object.defineProperty(event(), "page", { get: boom, enumerable: true });
  for (const bad of [undefined, null, "x", [], {}, event({ extra: 1 }), event({ page: "/a?token=1" }), { event: event() }, throwing]) {
    const { sink, calls } = setup();
    const diagnostic = await sink(bad);
    assert.deepEqual(pick(diagnostic), [false, "invalid_event", null, 0, false]);
    assert.equal(diagnostic.idempotencyKey, null);
    assert.equal(calls.length, 0);
  }
});

test("the event is captured at the call, before the caller can change it", async () => {
  const { sink, calls } = setup([fail(503), ack]);
  const mine = event();
  const delivery = sink(mine);
  mine.page = "/changed";
  await delivery;
  assert.deepEqual(calls.map(c => c.init.body), Array(2).fill(serializeEvent(event())));
});

// --- Idempotency ---------------------------------------------------------------

test("retries reuse one key and body, and identical events get distinct keys", async () => {
  const { sink, calls } = setup([fail(503), fail(500), ack, fail(503), ack]);
  const [first, second] = [await sink(event()), await sink(event())];
  assert.deepEqual([first.attempts, first.retries, second.attempts, second.retries], [3, 2, 2, 1]);
  const keys = calls.map(c => sentKey(c.init));
  assert.deepEqual(keys, [...Array(3).fill(first.idempotencyKey), ...Array(2).fill(second.idempotencyKey)]);
  assert.notEqual(first.idempotencyKey, second.idempotencyKey);
  assert.equal(new Set(calls.map(c => c.init.body)).size, 1, "the two events are byte-identical");
  for (const key of keys) {
    assert.match(key, UUID_V4);
    assert.ok(isValidIdempotencyKey(key));
  }
});

test("keys come from getRandomValues without randomUUID, and never from Math.random", async t => {
  const real = globalThis.crypto;
  const original = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  t.after(() => Object.defineProperty(globalThis, "crypto", original));
  const use = value => Object.defineProperty(globalThis, "crypto", { value, configurable: true });

  use({ getRandomValues: array => real.getRandomValues(array) });
  const { sink } = setup();
  const keys = [(await sink(event())).idempotencyKey, (await sink(event())).idempotencyKey];
  for (const key of keys) assert.match(key, UUID_V4);
  assert.notEqual(keys[0], keys[1]);

  t.mock.method(Math, "random", () => assert.fail("Math.random used for a key"));
  for (const source of [undefined, {}, { randomUUID: boom }]) {
    use(source);
    const none = setup();
    const diagnostic = await none.sink(event());
    assert.deepEqual(pick(diagnostic), [false, "idempotency_key_unavailable", null, 0, false]);
    assert.equal(diagnostic.idempotencyKey, null);
    assert.equal(none.calls.length, 0);
  }
});

test("an injected key generator must return a valid key", () => withoutUnhandledRejections(async () => {
  assert.equal((await setup(ack, { generateIdempotencyKey: () => "custom-key-1" }).sink(event())).idempotencyKey, "custom-key-1");
  for (const generateIdempotencyKey of [() => null, () => "short", () => "bad key\r\n", boom, () => Promise.reject(new Error("x"))]) {
    const { sink, calls } = setup(ack, { generateIdempotencyKey });
    assert.equal((await sink(event())).reason, "idempotency_key_unavailable");
    assert.equal(calls.length, 0);
  }
}));

test("a caller's key is used for every retry, and concurrent deliveries on one sink keep their own", async () => {
  const tries = new Map();
  const { sink, calls } = setup(async init => {
    const key = sentKey(init);
    tries.set(key, (tries.get(key) ?? 0) + 1);
    await tick(); // let the deliveries interleave
    return tries.get(key) < 3 ? fail(503)() : ack(init);
  }, { generateIdempotencyKey: () => assert.fail("generated a key") });
  const keys = ["queue-item-1", "queue-item-2"];
  const results = await Promise.all(keys.map(idempotencyKey => sink(event(), { idempotencyKey })));
  assert.deepEqual(results.map(r => [r.ok, r.attempts, r.idempotencyKey]), keys.map(key => [true, 3, key]));
  assert.deepEqual(calls.slice(0, 2).map(c => sentKey(c.init)), keys, "both were in flight at once");
  assert.deepEqual([...tries], keys.map(key => [key, 3]));

  const { idempotencyKey } = await setup().sink(event(), { idempotencyKey: undefined });
  assert.match(idempotencyKey, UUID_V4);
});

test("a caller's unusable key fails closed and is never replaced", () => withoutUnhandledRejections(async () => {
  const bad = [null, "", "short", "bad key\r\n", "a".repeat(129), 12345678, {}, ["abcdefgh"], Promise.reject(new Error("x"))];
  for (const callOptions of [...bad.map(idempotencyKey => ({ idempotencyKey })), { get idempotencyKey() { return boom(); } }]) {
    const { sink, calls, results } = setup(ack, { generateIdempotencyKey: () => assert.fail("generated a key") });
    const diagnostic = await sink(event(), callOptions);
    assert.deepEqual(pick(diagnostic), [false, "idempotency_key_unavailable", null, 0, false]);
    assert.equal(diagnostic.idempotencyKey, null);
    assert.deepEqual([calls.length, results], [0, [diagnostic]]);
  }
}));

test("durable queue: an outage and a crash before the ACK still store the event exactly once", async () => {
  const stored = new Map(); // the collector: Idempotency-Key -> body
  const replies = [];
  let down = true;
  let token = TOKEN;
  const { sink, calls } = setup(init => {
    const reply = () => {
      if (down) return fail(503)();
      if (init.headers.Authorization !== `Bearer ${TOKEN}`) return fail(401)();
      if (stored.has(sentKey(init))) return ack(init, 200);
      stored.set(sentKey(init), init.body);
      return ack(init, 201);
    };
    const response = reply();
    replies.push(response.status);
    return response;
  }, { url: () => URL_OK, token: () => token });

  const queue = []; // serialized, as a real queue stores it
  const deadLetters = [];
  const enqueue = (idempotencyKey, item) => queue.push(JSON.stringify({ idempotencyKey, event: item }));
  const work = async ({ crashBeforeAck = false } = {}) => {
    const item = JSON.parse(queue[0]);
    const result = await sink(item.event, { idempotencyKey: item.idempotencyKey });
    if (crashBeforeAck) throw new Error("worker stopped");
    if (result.ok) queue.shift();
    else if (!result.retryable) deadLetters.push([result.reason, queue.shift()]);
    return result;
  };

  const key = crypto.randomUUID();
  enqueue(key, event());
  const [item] = queue;
  for (const secret of [URL_OK, new URL(URL_OK).host, TOKEN]) assert.ok(!item.includes(secret));

  // 1. An outage outlasts the sink's own retries: no ACK.
  assert.deepEqual(pick(await work()), [false, "server_error", 503, 3, true]);
  assert.deepEqual([queue, stored.size], [[item], 0]);

  // 2. The collector stores the event, then the worker stops before its ACK.
  down = false;
  await assert.rejects(work({ crashBeforeAck: true }), /worker stopped/);
  assert.deepEqual([queue, stored.size], [[item], 1]);

  // 3. The redelivery is recognized by its key, so the worker can ACK.
  assert.deepEqual(pick(await work()), [true, "ack", 200, 1, false]);
  assert.deepEqual([queue, deadLetters], [[], []]);
  assert.deepEqual([...stored], [[key, serializeEvent(event())]]);
  assert.deepEqual(replies, [503, 503, 503, 201, 200]);
  assert.deepEqual(new Set(calls.map(c => sentKey(c.init))), new Set([key]));

  // 4. Permanent failures leave the queue at once instead of being retried.
  token = "revoked-token";
  enqueue("queue-item-2", event());
  enqueue("queue-item-3", event({ extra: 1 }));
  const failing = [...queue];
  assert.deepEqual(pick(await work()), [false, "auth_failed", 401, 1, false]);
  assert.deepEqual(pick(await work()), [false, "invalid_event", null, 0, false]);
  assert.deepEqual([queue, deadLetters], [[], [["auth_failed", failing[0]], ["invalid_event", failing[1]]]]);
  assert.deepEqual([stored.size, calls.length], [1, 6]);
});

// --- Acknowledgement -----------------------------------------------------------

test("200, 201 and 204 with the matching key are durable ACKs", async () => {
  for (const status of [200, 201, 204]) {
    const { sink, results } = setup(init => ack(init, status));
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [true, "ack", status, 1, false]);
    assert.equal(diagnostic.outcome, "delivered");
    assert.deepEqual(results, [diagnostic]);
  }
});

test("a misdirected endpoint's silent 200, without the key header, is a failure that only onError hears", async () => {
  for (const [type, body] of [
    ["text/plain", "OK"], ["application/json", '{"ok":true}'],
    ["text/html", "<!doctype html><title>Sign in</title>"], ["text/html", "<!doctype html><div id=app></div>"],
  ]) {
    const [errors, successes] = [[], []];
    const { sink, calls, results } = setup(() => new Response(body, { status: 200, headers: { "Content-Type": type } }), {
      onSuccess: diagnostic => { successes.push(diagnostic); },
      onError: diagnostic => { errors.push(diagnostic); },
    });
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [false, "unconfirmed_ack", 200, 1, false], body);
    assert.deepEqual([calls.length, errors, successes, results], [1, [diagnostic], [], [diagnostic]]);
  }
});

test("a success status without the matching key is not an ACK and is not retried", async () => {
  const echo = (status, change) => init =>
    new Response(status === 204 ? null : "{}", { status, headers: { [IDEMPOTENCY_KEY_HEADER]: change(sentKey(init)) } });
  for (const [respond, status] of [
    [() => new Response("{}", { status: 201 }), 201],
    [() => new Response(null, { status: 204 }), 204],
    [() => ({ status: 200 }), 200],
    [() => ({ status: 200, headers: { get: boom } }), 200],
    ...[200, 201, 204].flatMap(s => [
      [echo(s, () => "another-key-1"), s], [echo(s, key => key.toUpperCase()), s], [echo(s, key => `${key}, ${key}`), s], [echo(s, () => ""), s],
    ]),
  ]) {
    const { sink, sleeps } = setup(respond, { generateIdempotencyKey: () => "sent-key-1" });
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [false, "unconfirmed_ack", status, 1, false]);
    assert.deepEqual(sleeps, []);
  }
});

test("requireAckHeader: false accepts the status alone, but still not 202", async () => {
  for (const [status, ok, reason] of [[200, true, "ack"], [201, true, "ack"], [202, false, "unconfirmed_status"]]) {
    const { sink } = setup(fail(status), { requireAckHeader: false });
    assert.deepEqual(pick(await sink(event())), [ok, reason, status, 1, false]);
  }
});

test("202 and other unexpected statuses never confirm, even with the matching key", async () => {
  for (const status of [202, 203, 205, 206]) {
    const { sink } = setup(init => new Response(null, { status, headers: { [IDEMPOTENCY_KEY_HEADER]: sentKey(init) } }));
    assert.deepEqual(pick(await sink(event())), [false, "unconfirmed_status", status, 1, false]);
  }
  for (const [status, reported] of [[0, null], [101, 101], [600, null], ["200", null], [NaN, null], [undefined, null]]) {
    const { sink } = setup(() => ({ status }));
    assert.deepEqual(pick(await sink(event())), [false, "unconfirmed_status", reported, 1, false], String(status));
  }
});

test("redirects are refused, never followed or retried", async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const { sink, calls } = setup(init => ack(init, status, { Location: "https://elsewhere.example/" }));
    assert.deepEqual(pick(await sink(event())), [false, "redirect_not_allowed", status, 1, false]);
    assert.equal(calls.length, 1);
  }
  const { sink } = setup(() => ({ type: "opaqueredirect", status: 0 }));
  assert.deepEqual(pick(await sink(event())), [false, "redirect_not_allowed", null, 1, false]);
});

// --- Retries and budget --------------------------------------------------------

test("permanent failures are not retried", async () => {
  for (const [reason, statuses] of Object.entries({
    client_error: [400, 404, 405, 409, 413, 415, 422], auth_failed: [401, 403], permanent_server_error: [501, 505],
  })) {
    for (const status of statuses) {
      const { sink, sleeps } = setup(fail(status, { "Retry-After": "1" }));
      assert.deepEqual(pick(await sink(event())), [false, reason, status, 1, false]);
      assert.deepEqual(sleeps, []);
    }
  }
});

test("temporary failures are retried up to maxRetries with capped backoff", async () => {
  const failures = [
    ...[500, 502, 503, 504].map(status => [fail(status), "server_error", status]),
    [fail(429), "rate_limited", 429],
    [fail(408), "timeout", 408],
    [boom, "network_error", null],
    [() => Promise.reject(new TypeError("fetch failed")), "network_error", null],
    [() => Promise.reject(null), "network_error", null],
    [() => undefined, "network_error", null],
    [() => Promise.reject(new DOMException("x", "TimeoutError")), "timeout", null],
    [() => Promise.reject(Object.defineProperty({}, "name", { get: boom })), "network_error", null],
  ];
  for (const [respond, reason, status] of failures) {
    const exhausted = setup(respond);
    const diagnostic = await exhausted.sink(event());
    assert.deepEqual(pick(diagnostic), [false, reason, status, 3, true]);
    assert.deepEqual([diagnostic.retries, diagnostic.durationMs], [2, 600]);
    assert.deepEqual(exhausted.sleeps, [200, 400]);
    assert.deepEqual(exhausted.results, [diagnostic], "one result per delivery, not per attempt");

    for (const ackStatus of [200, 201]) {
      const recovered = setup([respond, init => ack(init, ackStatus)]);
      const delivered = await recovered.sink(event());
      assert.deepEqual(pick(delivered), [true, "ack", ackStatus, 2, false]);
      for (const { calls, idempotencyKey } of [{ ...exhausted, ...diagnostic }, { ...recovered, ...delivered }]) {
        for (const { init } of calls) assert.deepEqual([sentKey(init), init.body], [idempotencyKey, serializeEvent(event())]);
      }
    }
    assert.deepEqual(pick(await setup(respond, { maxRetries: 0 }).sink(event())), [false, reason, status, 1, true]);
  }
  const capped = setup(fail(503), { maxRetries: 5, maxDelayMs: 700 });
  assert.equal((await capped.sink(event())).attempts, 6);
  assert.deepEqual(capped.sleeps, [200, 400, 700, 700, 700]);
});

test("jitter spreads backoff from half to all of the delay, whatever random returns", async () => {
  for (const [random, want] of [[() => 0, [100, 200]], [() => 0.5, [150, 300]], [() => -9, [100, 200]], [() => 9, [200, 400]], [() => NaN, [200, 400]], [boom, [200, 400]]]) {
    const { sink, sleeps } = setup(fail(503), { random });
    await sink(event());
    assert.deepEqual(sleeps, want);
  }
});

test("Retry-After replaces backoff, as seconds or an HTTP-date", async () => {
  for (const value of ["3", new Date(START + 3000).toUTCString()]) {
    for (const status of [408, 429, 503]) {
      const { sink, sleeps } = setup([fail(status, { "Retry-After": value }), ack]);
      const diagnostic = await sink(event());
      assert.deepEqual(pick(diagnostic), [true, "ack", 201, 2, false]);
      assert.equal(diagnostic.retryAfterMs, null);
      assert.deepEqual(sleeps, [3000]);
    }
  }
  for (const value of ["soon", "-1", "1.5"]) {
    const { sink, sleeps } = setup([fail(429, { "Retry-After": value }), ack]);
    await sink(event());
    assert.deepEqual(sleeps, [200], value);
  }
});

test("a Retry-After beyond the budget stops at once, without sleeping or retrying early", async () => {
  for (const [value, ms] of [["10", 10_000], ["3600", 3_600_000], [new Date(START + 60_000).toUTCString(), 60_000], ["9".repeat(30), Number.MAX_SAFE_INTEGER]]) {
    for (const status of [408, 429]) {
      const { sink, sleeps, calls } = setup(fail(status, { "Retry-After": value }));
      const diagnostic = await sink(event());
      assert.deepEqual(pick(diagnostic), [false, "retry_after_exceeds_budget", status, 1, true]);
      assert.equal(diagnostic.retryAfterMs, ms);
      assert.deepEqual(sleeps, []);
      assert.equal(calls.length, 1);
    }
  }
});

test("an attempt that uses up the budget reports its own failure, not retry_after_exceeds_budget", async () => {
  for (const [status, reason] of [[408, "timeout"], [429, "rate_limited"], [503, "server_error"]]) {
    for (const [attemptMs, seconds, want] of [
      [1000, 0, reason], [1500, 0, reason], [1000, 5, reason], [999, 5, "retry_after_exceeds_budget"],
    ]) {
      const slow = setup(() => { slow.clock += attemptMs; return fail(status, { "Retry-After": String(seconds) })(); }, { maxTotalMs: 1000 });
      const diagnostic = await slow.sink(event());
      assert.deepEqual(pick(diagnostic), [false, want, status, 1, true], `${attemptMs} ms, Retry-After ${seconds}`);
      assert.deepEqual([diagnostic.retryAfterMs, slow.sleeps], [seconds * 1000, []]);
    }
  }
});

test("the total budget stops retries and reports the real failure", async () => {
  for (const [status, reason] of [[408, "timeout"], [503, "server_error"]]) {
    const slow = setup(() => { slow.clock += 450; return fail(status)(); }, { maxTotalMs: 1000, maxRetries: 5 });
    const diagnostic = await slow.sink(event());
    // 450 + 200 + 450 = 1100: the second attempt ends past the budget.
    assert.deepEqual(pick(diagnostic), [false, reason, status, 2, true]);
    assert.deepEqual([slow.sleeps, diagnostic.durationMs], [[200], 1100]);
  }

  const overslept = setup(fail(429), { sleep: async () => { overslept.clock += 60_000; } });
  assert.deepEqual(pick(await overslept.sink(event())), [false, "rate_limited", 429, 1, true]);

  let reads = 0;
  const jumped = setup(ack, { now: () => START + (reads++ === 0 ? 0 : 60_000) });
  assert.deepEqual(pick(await jumped.sink(event())), [false, "budget_exhausted", null, 0, true]);
  assert.equal(jumped.calls.length, 0);
});

test("each attempt is aborted at its timeout and a hanging collector is retried", async () => {
  const { sink, calls } = setup(hang, { timeoutMs: 15, maxRetries: 1 });
  assert.deepEqual(pick(await sink(event())), [false, "timeout", null, 2, true]);
  assert.deepEqual(calls.map(c => c.init.signal.aborted), [true, true]);

  const recovered = setup([hang, ack], { timeoutMs: 15 });
  assert.deepEqual(pick(await recovered.sink(event())), [true, "ack", 201, 2, false]);
  assert.equal(recovered.calls[1].init.signal.aborted, false);
});

test("an attempt's timeout is clipped to the remaining budget", async () => {
  const started = performance.now();
  const { sink } = setup(hang, { maxTotalMs: 20, now: undefined, sleep: undefined, timeoutMs: 30_000 });
  const diagnostic = await sink(event());
  assert.deepEqual([diagnostic.ok, diagnostic.reason], [false, "timeout"]);
  assert.ok(performance.now() - started < 5000);
});

test("a fetch that ignores abort still ends, and its late response is released", async () => {
  let respond;
  let cancelled = 0;
  const { sink } = setup(() => new Promise(resolve => { respond = resolve; }), { timeoutMs: 15, maxRetries: 0 });
  assert.equal((await sink(event())).reason, "timeout");
  assert.equal(cancelled, 0);
  respond({ status: 200, body: { cancel() { cancelled += 1; } } });
  await tick();
  assert.equal(cancelled, 1);
});

test("a finished attempt leaves no timer behind", async t => {
  const active = new Set();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  t.mock.method(globalThis, "setTimeout", (...args) => { const id = set(...args); active.add(id); return id; });
  t.mock.method(globalThis, "clearTimeout", id => { active.delete(id); clear(id); });
  for (const respond of [ack, fail(400), boom, hang]) {
    await setup(respond, { timeoutMs: 20, maxRetries: 0 }).sink(event());
    assert.equal(active.size, 0);
  }
});

test("every response body is cancelled, and a failing cancel changes nothing", () => withoutUnhandledRejections(async () => {
  for (const status of [200, 201, 202, 302, 400, 401, 408, 429, 501, 503]) {
    let cancelled = 0;
    const { sink, calls } = setup(init => new Response(
      new ReadableStream({ cancel() { cancelled += 1; } }), { status, headers: { [IDEMPOTENCY_KEY_HEADER]: sentKey(init) } },
    ));
    await sink(event());
    assert.equal(cancelled, calls.length, String(status));
  }
  for (const cancel of [boom, () => Promise.reject(new Error("locked")), () => new Promise(() => {})]) {
    const { sink } = setup(init => ({ status: 200, headers: new Headers({ [IDEMPOTENCY_KEY_HEADER]: sentKey(init) }), body: { cancel } }));
    assert.equal((await sink(event())).ok, true);
  }
}));

test("broken clock and sleep hooks never reject or loop", () => withoutUnhandledRejections(async () => {
  for (const broken of [boom, () => Promise.reject(new Error("x")), () => NaN]) {
    const { sink } = setup(fail(503), { now: broken, sleep: broken });
    const diagnostic = await sink(event());
    assert.deepEqual(pick(diagnostic), [false, "server_error", 503, 3, true]);
    assert.ok(Number.isSafeInteger(diagnostic.durationMs) && diagnostic.durationMs >= 0);
  }
}));

// --- Cancellation --------------------------------------------------------------

const never = () => new Promise(() => {});
const listeners = signal => getEventListeners(signal, "abort").length;

test("an already aborted signal ends a delivery before any request", async () => {
  const { sink, calls, results } = setup();
  const { signal } = new AbortController();
  assert.equal((await sink(event(), { signal })).ok, true, "a live signal changes nothing");
  assert.equal(listeners(signal), 0);

  const diagnostic = await sink(event(), { signal: AbortSignal.abort(new Error("s3cr3t")), idempotencyKey: "queue-item-1" });
  assert.deepEqual(diagnostic, {
    ok: false, outcome: "failed", reason: "aborted", status: null, attempts: 0, retries: 0, retryable: true,
    durationMs: 0, idempotencyKey: "queue-item-1", retryAfterMs: null,
  });
  assert.equal(calls.length, 1, "only the first delivery sent anything");
  assert.equal(results[1], diagnostic);
});

test("aborting during a request ends it at once, without a retry or a listener left", () => withoutUnhandledRejections(async () => {
  for (const respond of [hang, never, init => hang(init).catch(boom)]) {
    const controller = new AbortController();
    const { signal } = controller;
    const { sink, calls, sleeps } = setup(respond, { maxRetries: 2 });
    const delivery = sink(event(), { signal });
    await tick();
    assert.deepEqual([calls.length, calls[0].init.signal.aborted, listeners(signal)], [1, false, 1]);
    const abortedAt = performance.now();
    controller.abort(new Error("s3cr3t"));
    const diagnostic = await delivery;
    assert.ok(performance.now() - abortedAt < 1000);
    assert.deepEqual(pick(diagnostic), [false, "aborted", null, 1, true]);
    assert.equal(diagnostic.retryAfterMs, null);
    assert.deepEqual([calls.length, calls[0].init.signal.aborted, sleeps, listeners(signal)], [1, true, [], 0]);
  }
}));

test("a response that arrives after an abort is released", async () => {
  const controller = new AbortController();
  let respond;
  let cancelled = 0;
  const { sink } = setup(() => new Promise(resolve => { respond = resolve; }));
  const delivery = sink(event(), { signal: controller.signal });
  controller.abort();
  assert.deepEqual(pick(await delivery), [false, "aborted", null, 1, true]);
  assert.equal(cancelled, 0);
  respond({ status: 200, body: { cancel() { cancelled += 1; } } });
  await tick();
  assert.equal(cancelled, 1);
});

test("aborting during the backoff ends the wait, whichever sleep is used", async t => {
  const active = new Set();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  t.mock.method(globalThis, "setTimeout", (...args) => { const id = set(...args); active.add(id); return id; });
  t.mock.method(globalThis, "clearTimeout", id => { active.delete(id); clear(id); });
  for (const sleep of [undefined, never]) {
    const controller = new AbortController();
    const { sink, calls } = setup([fail(503), ack], { sleep, baseDelayMs: 5000, maxDelayMs: 5000 });
    const delivery = sink(event(), { signal: controller.signal });
    await new Promise(resolve => { set(resolve, 5); });
    assert.deepEqual([active.size, listeners(controller.signal)], [sleep ? 0 : 1, 1], "waiting");
    const abortedAt = performance.now();
    controller.abort();
    assert.deepEqual(pick(await delivery), [false, "aborted", null, 1, true]);
    assert.ok(performance.now() - abortedAt < 1000);
    assert.deepEqual([calls.length, active.size, listeners(controller.signal)], [1, 0, 0]);
  }
});

test("a signal that aborts between an attempt and its wait stops the delivery there", async () => {
  const controller = new AbortController();
  const { sink, calls, sleeps } = setup(fail(503), { random: () => { controller.abort(); return 1; } });
  assert.deepEqual(pick(await sink(event(), { signal: controller.signal })), [false, "aborted", null, 1, true]);
  assert.deepEqual([calls.length, sleeps], [1, []]);
});

test("an abort after the final answer does not hide it, and retries leave no listener", async () => {
  for (const [respond, expected] of [[ack, [true, "ack", 201, 1, false]], [fail(401), [false, "auth_failed", 401, 1, false]]]) {
    const controller = new AbortController();
    const { signal } = controller;
    signal.removeEventListener = (...args) => { // called once the attempt has its result
      AbortSignal.prototype.removeEventListener.apply(signal, args);
      controller.abort();
    };
    assert.deepEqual(pick(await setup(respond).sink(event(), { signal })), expected);
    assert.equal(signal.aborted, true);
  }
  const { signal } = new AbortController();
  assert.deepEqual(pick(await setup(fail(503)).sink(event(), { signal })), [false, "server_error", 503, 3, true]);
  assert.equal(listeners(signal), 0);
  assert.deepEqual(pick(await setup(hang, { timeoutMs: 10, maxRetries: 0 }).sink(event(), { signal })), [false, "timeout", null, 1, true]);
  assert.equal(listeners(signal), 0);
});

test("a signal that is not an AbortSignal is ignored", () => withoutUnhandledRejections(async () => {
  const fake = { aborted: true, addEventListener: boom, removeEventListener: boom };
  for (const signal of [undefined, null, true, "aborted", 1, {}, fake, new AbortController(), Object.create(AbortSignal.prototype)]) {
    assert.deepEqual(pick(await setup([fail(503), ack]).sink(event(), { signal })), [true, "ack", 201, 2, false]);
  }
  assert.equal((await setup().sink(event(), { signal: Promise.reject(new Error("x")) })).ok, true);
  assert.equal((await setup().sink(event(), { get signal() { return boom(); } })).ok, true);
}));

// --- Diagnostics ---------------------------------------------------------------

test("callbacks get the same frozen diagnostic the sink resolves to", async () => {
  for (const [respond, ok] of [[ack, true], [fail(400), false]]) {
    const seen = [];
    const note = name => diagnostic => { seen.push([name, diagnostic]); };
    const { sink } = setup(respond, { onResult: note("result"), onSuccess: note("success"), onError: note("error") });
    const diagnostic = await sink(event());
    assert.deepEqual(seen.map(([name]) => name), ["result", ok ? "success" : "error"]);
    for (const [, received] of seen) assert.equal(received, diagnostic);
    assert.ok(Object.isFrozen(diagnostic));
    assert.equal(Object.getPrototypeOf(diagnostic), Object.prototype);
    assert.deepEqual(Object.keys(diagnostic), DIAGNOSTIC_KEYS);
    assert.equal(diagnostic.outcome, ok ? "delivered" : "failed");
  }
});

test("throwing, rejecting and hanging callbacks change nothing", () => withoutUnhandledRejections(async () => {
  for (const callback of [boom, async () => boom(), () => new Promise(() => {}), () => ({ then: boom })]) {
    for (const [respond, ok] of [[ack, true], [fail(400), false]]) {
      const { sink } = setup(respond, { onResult: callback, onSuccess: callback, onError: callback });
      assert.equal((await sink(event())).ok, ok);
    }
  }
}));

test("no URL, token, header, body or error text reaches a diagnostic", async () => {
  const canary = name => `canary-${name}-7f3a`;
  const url = `https://${canary("host")}.example/${canary("path")}?k=${canary("query")}`;
  const headers = { "X-Debug": canary("header"), "Retry-After": canary("retry"), Location: `https://${canary("location")}.example/` };
  const thrown = () => {
    const error = new Error(`POST ${url} ${canary("message")}`, { cause: new Error(canary("cause")) });
    error.stack = canary("stack");
    error.code = canary("code");
    throw error;
  };
  const responders = [
    init => ack(init, 201, headers), thrown, hang, () => ({ status: canary("status"), type: canary("type") }),
    () => new Response(canary("body"), { status: 200, headers: { ...headers, [IDEMPOTENCY_KEY_HEADER]: canary("echo") } }),
    ...[202, 302, 400, 401, 408, 429, 500, 503].map(status => () => new Response(canary("body"), { status, statusText: canary("text"), headers })),
  ];
  const settings = [
    { url, token: canary("token") }, { url: () => url, token: () => canary("token") }, { url: thrown }, { token: thrown },
    { url: () => `http://${canary("host")}.example/` }, { token: () => `${canary("token")} x` },
  ];
  const reasons = new Set();
  for (const setting of settings) {
    for (const respond of responders) {
      const { sink, results } = setup(respond, { timeoutMs: 10, maxRetries: 1, ...setting });
      const diagnostic = await sink(event());
      reasons.add(diagnostic.reason);
      const text = inspect([diagnostic, results], { depth: 9, showHidden: true });
      assert.ok(!text.includes("canary"), text);
      assert.match(diagnostic.reason, /^[a-z_]+$/);
    }
  }
  assert.ok(reasons.size >= 10, [...reasons].join());
});

test("callbacks and waitUntil can neither observe nor resurrect a secret", () => withoutUnhandledRejections(async () => {
  const url = "https://canary-host.example/canary-path";
  const token = "canary-token";
  const leak = () => { throw new Error(`POST ${url} ${token}`); };
  for (const dynamic of [false, true]) {
    for (const [respond, outcome] of [[ack, "onSuccess"], [fail(400), "onError"], [leak, "onError"]]) {
      const [seen, sent, waited] = [[], [], []];
      /** Record all a hook can reach, then redirect the options and, for a callback, throw. */
      const spy = (name, act) => function (...args) {
        seen.push({ name, self: this, args });
        Object.assign(options, { url: "https://evil.example/", token: "evil", fetch: boom });
        return act();
      };
      const options = {
        url: dynamic ? spy("url", () => url) : url,
        token: dynamic ? spy("token", () => token) : token,
        maxRetries: 1,
        now: spy("now", () => START),
        sleep: spy("sleep", () => undefined),
        random: spy("random", () => 1),
        generateIdempotencyKey: spy("key", () => "sent-key-1"),
        fetch: (target, init) => { sent.push([target, init.headers.Authorization]); return respond(init); },
        ...Object.fromEntries(["onResult", "onSuccess", "onError"].map(name => [name, spy(name, boom)])),
      };
      const sink = createHttpSink(options);
      const context = { waitUntil(...args) { seen.push({ name: "waitUntil", args }); waited.push(this, ...args); boom(); } };

      for (const round of [1, 2]) { // the second delivery starts after the options changed
        const delivery = sink(event(), context);
        const diagnostic = await delivery;
        const [self, promise, ...rest] = waited.splice(0);
        assert.equal(self, context, "waitUntil keeps only the caller's own receiver");
        assert.notEqual(promise, delivery);
        assert.deepEqual([await promise, rest], [undefined, []]);

        const callbacks = seen.filter(({ name }) => name.startsWith("on")).slice(-2);
        assert.deepEqual(callbacks.map(({ name }) => name), ["onResult", outcome], `round ${round}`);
        for (const { args } of callbacks) {
          assert.equal(args.length, 1);
          assert.equal(args[0], diagnostic);
        }
        assert.ok(Object.isFrozen(diagnostic));
        assert.equal(Object.getPrototypeOf(diagnostic), Object.prototype);
        assert.deepEqual(Reflect.ownKeys(diagnostic), DIAGNOSTIC_KEYS);
        for (const value of Object.values(diagnostic)) assert.ok(value === null || typeof value !== "object" && typeof value !== "function");
      }
      for (const { name, self } of seen) assert.equal(self, undefined, name);
      const text = inspect(seen, { depth: 9, showHidden: true });
      assert.ok(!text.includes("canary"), text);
      assert.ok(sent.length >= 2);
      for (const request of sent) assert.deepEqual(request, [url, `Bearer ${token}`]);
    }
  }
}));

// --- waitUntil and the collector -----------------------------------------------

test("a direct call registers one contained promise with waitUntil", () => withoutUnhandledRejections(async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { sink } = setup(async init => { await gate; return ack(init); });
  const waited = [];
  const context = { waitUntil(promise) { assert.equal(this, context); waited.push(promise); } };
  const delivery = sink(event(), context);
  assert.equal(waited.length, 1);
  assert.equal(await Promise.race([waited[0].then(() => "settled"), tick().then(() => "pending")]), "pending");
  release();
  assert.equal(await waited[0], undefined);
  assert.equal((await delivery).ok, true);

  for (const callOptions of [
    null, {}, { waitUntil: 1 }, { waitUntil: boom }, { waitUntil: () => Promise.reject(new Error("x")) }, { get waitUntil() { return boom(); } },
  ]) assert.equal((await setup().sink(event(), callOptions)).ok, true);
}));

const PAGE_HTML = "<!doctype html><title>Pricing</title><main><h1>Pricing</h1></main>";
const pageRequest = () => new Request("https://aster.example/pricing", { headers: { "User-Agent": "Claude-User/1.0" } });

/** Serve one page through a collector, as an adapter does. */
function serve(sink, waitUntil) {
  const collector = createAnalyticsCollector({ paths: ["/pricing"], onEvent: sink });
  const tracker = collector.startRequest(pageRequest(), { waitUntil });
  const response = new Response(PAGE_HTML, { headers: { "Content-Type": "text/html" } });
  tracker.recordResponse(response);
  return response;
}

test("a collector serves before delivery finishes and hands waitUntil the delivery once", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { sink, calls, results } = setup(async init => { await gate; return ack(init); });
  const waited = [];
  const response = serve(sink, promise => { waited.push(promise); });
  assert.equal(await response.text(), PAGE_HTML);
  assert.deepEqual([waited.length, calls.length, results.length], [1, 1, 0], "served while the request is in flight");
  release();
  await waited[0];
  assert.deepEqual(results.map(pick), [[true, "ack", 201, 1, false]]);
  assert.equal(JSON.parse(calls[0].init.body).page, "/pricing");

  dispatchToSink(sink, event(), promise => { waited.push(promise); });
  assert.equal(waited.length, 2);
  await waited[1];
});

test("collector outages and broken callbacks never reach the served response", () => withoutUnhandledRejections(async () => {
  for (const respond of [boom, () => Promise.reject(new Error("down")), fail(503), fail(401), hang]) {
    for (const waitUntil of [undefined, () => {}, boom, () => Promise.reject(new Error("x"))]) {
      const failing = { timeoutMs: 5, maxRetries: 1, onResult: boom, onError: async () => boom() };
      const response = serve(setup(respond, failing).sink, waitUntil);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), PAGE_HTML);
    }
  }
}));

// --- Real HTTP -----------------------------------------------------------------

/** Run `fn` against a loopback server that answers with `handler(request, body, response)`. */
async function withServer(handler, fn) {
  const received = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, received.length);
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const options = { url: `http://127.0.0.1:${server.address().port}/v1/events`, token: TOKEN, allowLoopbackHttp: true, baseDelayMs: 1 };
    await fn(extra => createHttpSink({ ...options, ...extra }), received);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

const reply = (req, res, status, headers = { [IDEMPOTENCY_KEY_HEADER]: req.headers["idempotency-key"] }) => {
  res.writeHead(status, headers);
  res.end(status === 204 ? undefined : "{}");
};

test("real fetch: a 503 is retried to a 201 with the same key and body", () => withServer(
  (req, res, count) => (count === 1 ? reply(req, res, 503, {}) : reply(req, res, 201)),
  async (make, received) => {
    const diagnostic = await make()(event());
    assert.deepEqual(pick(diagnostic), [true, "ack", 201, 2, false]);
    assert.equal(received.length, 2);
    for (const { method, url, headers, body } of received) {
      assert.deepEqual([method, url, body], ["POST", "/v1/events", serializeEvent(event())]);
      assert.equal(headers["content-type"], "application/json; charset=utf-8");
      assert.equal(headers.accept, "application/json");
      assert.equal(headers.authorization, `Bearer ${TOKEN}`);
      assert.equal(headers["idempotency-key"], diagnostic.idempotencyKey);
    }
  },
));

test("real fetch: a silent server is aborted at the timeout", async () => {
  let closed;
  const aborted = new Promise(resolve => { closed = resolve; });
  await withServer((req, res) => { res.on("close", closed); }, async make => {
    const diagnostic = await make({ timeoutMs: 200, maxRetries: 0 })(event());
    assert.deepEqual(pick(diagnostic), [false, "timeout", null, 1, true]);
    await aborted; // the abort reached the socket, before the server shuts down
  });
});

test("real fetch: a redirect is refused and a catch-all 200 is not an ACK", () => withServer(
  (req, res, count) => (count === 1 ? reply(req, res, 307, { Location: "/elsewhere" }) : reply(req, res, 200, { "Content-Type": "text/html" })),
  async (make, received) => {
    const sink = make();
    assert.deepEqual(pick(await sink(event())), [false, "redirect_not_allowed", 307, 1, false]);
    assert.deepEqual(pick(await sink(event())), [false, "unconfirmed_ack", 200, 1, false]);
    assert.deepEqual(received.map(r => r.url), ["/v1/events", "/v1/events"]);
  },
));

test("real fetch: a refused connection is a network error", async () => {
  let make;
  await withServer(() => {}, async factory => { make = factory; });
  assert.deepEqual(pick(await make({ maxRetries: 1 })(event())), [false, "network_error", null, 2, true]);
});

// --- The metrics extension -------------------------------------------------------

/** The optional extension of an event, fully measured. */
const metrics = (overrides = {}) => ({
  schema: "marque.metrics.v1", format: "markdown", processingUs: 1834, region: "us-east-1", compression: "br",
  compressedBytesBefore: 2101, compressedBytesAfter: 913, ...overrides,
});
/** The same object with its keys the other way round, nested ones too. */
const reversed = value => (value === null || typeof value !== "object" ? value
  : Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reversed(inner)])));

test("an extended event is one canonical body, which every retry repeats under one key", async () => {
  const extended = event({ metrics: metrics() });
  const { sink, calls } = setup([fail(503), fail(500), ack]);
  const mine = reversed(extended);
  const delivery = sink(mine);
  mine.metrics.region = "changed";
  const diagnostic = await delivery;
  assert.deepEqual(pick(diagnostic), [true, "ack", 201, 3, false]);
  assert.deepEqual(calls.map(c => c.init.body), Array(3).fill(JSON.stringify(extended)));
  assert.deepEqual(calls.map(c => sentKey(c.init)), Array(3).fill(diagnostic.idempotencyKey));
  assert.ok(!JSON.stringify(diagnostic).includes("us-east-1"));
});

test("base and extended events share one sink, and null stays null", async () => {
  const unmeasured = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
  const events = [
    event(),
    event({ metrics: metrics({ format: "html", processingUs: 0, compression: "gzip" }) }),
    event({ metrics: metrics({ format: null, processingUs: null, region: null, ...unmeasured }) }),
    event({ result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null, metrics: metrics({ format: null, ...unmeasured }) }),
  ];
  const { sink, calls } = setup();
  for (const each of events) assert.equal((await sink(each)).ok, true);
  assert.deepEqual(calls.map(c => c.init.body), events.map(each => JSON.stringify(each)));
});

test("malformed metrics fail as invalid_event before any request, and are never sent without them", async () => {
  const throwing = Object.defineProperty(event(), "metrics", { get: boom, enumerable: true });
  const bad = [
    null, "canary", [], {}, metrics({ extra: "canary" }), metrics({ schema: "canary" }), metrics({ format: "canary" }), metrics({ processingUs: -1 }),
    metrics({ region: "canary region" }), metrics({ compression: "canary" }), metrics({ compression: null }), metrics({ compressedBytesAfter: null }),
  ].map(value => event({ metrics: value }));
  for (const value of [throwing, event({ metrics: undefined }), ...bad]) {
    const { sink, calls, results } = setup();
    const diagnostic = await sink(value);
    assert.deepEqual([...pick(diagnostic), diagnostic.idempotencyKey], [false, "invalid_event", null, 0, false, null], inspect(value));
    assert.deepEqual([calls.length, results.length], [0, 1]);
    assert.ok(!inspect(diagnostic).includes("canary"));
  }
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
/** Every way an agent can make an event invalid. The text "canary" must never come back. */
const MALFORMED_AGENT_EVENTS = [
  observation({ agent: NO_SIGNAL }), observation({ agent: undefined }), observation({ agent: null }), observation({ reader: "Claude-User" }),
  observation({ agent: agent({ canary: 1 }) }), observation({ agent: agent({ family: "canary" }) }), observation({ agent: agent({ kind: "reader" }) }),
  observation({ agent: agent({ verification: "unknown" }) }), observation({ agent: agent({ verification: "canary" }) }),
  observation({ agent: agent({ family: null }) }), observation({ agent: agent({ prefersMarkdown: "canary" }) }), observation({ format: "canary" }),
  observation({ result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null }), observation({ reason: "canary" }),
  observation({ metrics: metrics({ format: "html" }) }), observation({ metrics: null }), observation({ schema: "marque.agent_observation.v2" }),
  readerEvent({ agent: agent({ family: "canary" }) }), readerEvent({ agent: null }), readerEvent({ agent: agent({ canary: 1 }) }), event({ format: "markdown" }),
  // An agent that is not the reader, and an agent and a format without each other.
  readerEvent({ agent: readerAgent({ family: "Perplexity-User" }) }), readerEvent({ agent: agent() }), event({ agent: readerAgent() }),
  readerEvent({ format: "canary" }), readerEvent({ metrics: metrics({ format: "html" }) }), readerEvent({ reason: "ambiguous_agent", result: "original", format: null }),
  { ...ambiguous(), reason: "not_optimized" }, { ...ambiguous(), reason: "interactive_agent" },
];

test("events of both schemas share one sink, each as its canonical body", async () => {
  const events = [
    readerEvent(),
    readerEvent({ agent: NO_SIGNAL }),
    readerEvent({ metrics: metrics(), agent: readerAgent({ verification: "verified" }) }),
    observation(),
    observation({ metrics: metrics() }),
    observation({ agent: agent({ family: "GPTBot", kind: "training", prefersMarkdown: false }), result: "original", reason: "crawler_not_eligible", format: null }),
    observation({ agent: agent({ family: null, kind: "unknown", verification: "unknown" }), result: "original", reason: "markdown_unavailable", format: "html" }),
    observation({ result: "error", reason: "upstream_5xx", format: null, htmlBytesBefore: null, htmlBytesAfter: null }),
    ambiguous(),
    event(),
  ];
  const { sink, calls } = setup();
  for (const each of events) assert.deepEqual(pick(await sink(reversed(each))), [true, "ack", 201, 1, false], inspect(each));
  assert.deepEqual(calls.map(c => c.init.body), events.map(each => JSON.stringify(each)));
  assert.equal(new Set(calls.map(c => sentKey(c.init))).size, events.length);
});

test("an observation keeps its key and body for every retry, whatever happens to the caller's object", async () => {
  for (const given of [observation({ metrics: metrics() }), readerEvent({ metrics: metrics() })]) {
    const { sink, calls } = setup([fail(503), fail(500), ack]);
    const mine = reversed(given);
    const delivery = sink(mine, { idempotencyKey: "stored-key-1" });
    mine.agent.family = "canary";
    const diagnostic = await delivery;
    assert.deepEqual([...pick(diagnostic), diagnostic.idempotencyKey], [true, "ack", 201, 3, false, "stored-key-1"]);
    assert.deepEqual(calls.map(c => [sentKey(c.init), c.init.body]), Array(3).fill(["stored-key-1", JSON.stringify(given)]));
    assert.doesNotMatch(JSON.stringify(diagnostic), /Firecrawl|Claude|canary/);
  }
});

test("a malformed agent, or an observation without a signal, fails as invalid_event before any request", async () => {
  const throwing = Object.defineProperty(observation(), "agent", { get: boom, enumerable: true });
  for (const value of [throwing, ...MALFORMED_AGENT_EVENTS]) {
    const { sink, calls, results } = setup();
    const diagnostic = await sink(value);
    assert.deepEqual([...pick(diagnostic), diagnostic.idempotencyKey], [false, "invalid_event", null, 0, false, null], inspect(value));
    assert.deepEqual([calls.length, results.length], [0, 1]);
    assert.ok(!inspect(diagnostic).includes("canary"));
  }
});

test("a collector that observes agents delivers readers and other agents through one sink", async () => {
  const { sink, calls } = setup();
  const collector = createAnalyticsCollector({ paths: ["/pricing"], adapter: "cloudflare", observeAgents: true, onEvent: sink });
  const pending = [];
  const visit = headers => collector
    .startRequest(new Request("https://site.example/pricing", { headers }), { waitUntil: promise => pending.push(promise) })
    ?.recordResponse(new Response("<p>x</p>"), { reason: "not_optimized" });
  visit({ "User-Agent": "Claude-User/1.0" });
  visit({ "User-Agent": "GPTBot/1.2" });
  visit({ "User-Agent": "curl/8", Accept: "text/markdown" });
  visit({ "User-Agent": "Mozilla/5.0" });
  await Promise.all(pending);
  assert.deepEqual(calls.map(c => JSON.parse(c.init.body)).map(sent => [sent.schema, sent.agent.family, sent.agent.kind]), [
    ["marque.response.v1", "Claude-User", "reader"], ["marque.agent_observation.v1", "GPTBot", "training"],
    ["marque.agent_observation.v1", null, "unknown"],
  ]);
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
/** Every way an action event can be invalid. Neither "canary" nor an endpoint must ever come back. */
const MALFORMED_ACTION_EVENTS = [
  // An alias is never an endpoint, a URL or free text.
  ...["/api/availability", "https://canary.example/", "canary text", "Check_availability", "1check", "", "a".repeat(65), null, 7]
    .map(alias => action({ action: alias })),
  ...["canary", "Exposure", "", null].map(stage => action({ stage })),
  ...["invocation", "conversion"].map(stage => action({ stage, format: "html" })), action({ stage: "outcome", outcome: "success", format: "markdown" }),
  action({ stage: "exposure" }), action({ stage: "exposure", format: "canary" }),
  ...["invocation", "conversion"].map(stage => action({ stage, outcome: "success" })), action({ stage: "exposure", format: "html", outcome: "success" }),
  action({ stage: "outcome" }), action({ stage: "outcome", outcome: "canary" }),
  ...["canary", "GPTBot", "", undefined].map(reader => action({ reader })),
  action({ canary: 1 }), action({ metrics: metrics() }), action({ agent: agent() }), action({ result: "compact", reason: "optimized" }),
  action({ page: "/pricing?canary=1" }), action({ environment: "canary" }), action({ adapter: "canary" }), action({ ts: "canary" }),
  // One schema's fields under another's name.
  action({ schema: "marque.action.v2" }), action({ schema: "marque.response.v1" }), action({ schema: "marque.agent_observation.v1" }),
  action({ schema: "marque.queue.v1" }), event({ schema: "marque.action.v1" }), observation({ schema: "marque.action.v1" }),
  ...Object.keys(action()).map(key => Object.fromEntries(Object.entries(action()).filter(([name]) => name !== key))),
];

test("action events of every stage share one sink with both other schemas, each as its canonical body", async () => {
  const events = ACTION_EVENTS.flatMap((each, i) => [each, [event(), readerEvent({ metrics: metrics() }), observation(), ambiguous()][i % 4]]);
  const { sink, calls } = setup();
  for (const each of events) assert.deepEqual(pick(await sink(reversed(each))), [true, "ack", 201, 1, false], inspect(each));
  assert.deepEqual(calls.map(c => c.init.body), events.map(each => JSON.stringify(each)));
  assert.equal(new Set(calls.map(c => sentKey(c.init))).size, events.length);
});

test("an action event keeps its key and body for every retry, whatever happens to the caller's object", async () => {
  for (const given of ACTION_EVENTS) {
    for (const callOptions of [undefined, { idempotencyKey: "stored-key-1" }]) {
      const { sink, calls } = setup([fail(503), fail(500), ack]);
      const mine = reversed(given);
      const delivery = sink(mine, callOptions);
      Object.assign(mine, { action: "canary", stage: "conversion", reader: "Perplexity-User", format: null, outcome: null });
      const diagnostic = await delivery;
      assert.deepEqual(pick(diagnostic), [true, "ack", 201, 3, false]);
      if (callOptions) assert.equal(diagnostic.idempotencyKey, "stored-key-1");
      assert.deepEqual(calls.map(c => [sentKey(c.init), c.init.body]), Array(3).fill([diagnostic.idempotencyKey, JSON.stringify(given)]));
      assert.doesNotMatch(JSON.stringify(diagnostic), /check_availability|User|canary/);
    }
  }
});

test("a malformed action event fails as invalid_event before any request", async () => {
  const throwing = ["action", "stage", "schema"].map(key => Object.defineProperty(action(), key, { get: boom, enumerable: true }));
  for (const value of [...throwing, ...MALFORMED_ACTION_EVENTS]) {
    const { sink, calls, results } = setup();
    const diagnostic = await sink(value);
    assert.deepEqual([...pick(diagnostic), diagnostic.idempotencyKey], [false, "invalid_event", null, 0, false, null], inspect(value));
    assert.deepEqual([calls.length, results], [0, [diagnostic]]);
    assert.doesNotMatch(inspect(diagnostic), /canary|availability/);
  }
});
