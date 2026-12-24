// The durable analytics queue, end to end and offline: every adapter in front of a queue, the
// HTTP-to-queue ingress, the drain worker, the real reference collector and `marque report`.
//
// Redis is an in-memory model of the few commands the driver sends, handed to the programs as
// `io.client`. integration/analytics-queue-redis.live.mjs runs the same flows on a real server.
// Leases and retries pass on the model's clock, and overlap comes from gates, not from timing.
// Only loopback is used: globalThis.fetch refuses every other host.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createReadStream, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";

import { createHandler as createAws } from "../adapters/aws/handler.mjs";
import { createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { createWorker as createCloudflare } from "../adapters/cloudflare/index.mjs";
import { createHandleRequest as createStatic } from "../adapters/static/index.mjs";
import { createHandleRequest as createVercelHandler, createMiddleware, MIDDLEWARE_NEXT_HEADER } from "../adapters/vercel/index.mjs";
import { createHttpSink } from "../analytics/http.mjs";
import {
  createQueueDeliverer, createQueueEnvelope, createQueueSink, createQueueWorker, parseQueueEnvelope, QUEUE_DELIVERER_DEFAULTS,
  QUEUE_WORKER_DEFAULTS, serializeQueueEnvelope,
} from "../analytics/queue.mjs";
import { createRedisQueue, REDIS_QUEUE_DEFAULTS } from "../analytics/redis.mjs";
import { createEvent, INTERNAL_SUBREQUEST_HEADERS, READER_FAMILIES, validateEvent } from "../analytics/schema.mjs";
import { aggregateStream } from "../cli/report.mjs";
import { createCollectorServer } from "../examples/analytics-collector/collector.mjs";
import { createQueueIngressServer, runIngress } from "../examples/analytics-queue/ingress.mjs";
import { connectRedisClient, RedisClientError } from "../examples/analytics-queue/redis-client.mjs";
import { createDrainWorker, DEFAULT_WORKER_CLI_OPTIONS, parseWorkerArgs, runWorker } from "../examples/analytics-queue/worker.mjs";
import { BROWSER_UA, READER_UA } from "./demo.mjs";
import { ENROLLED_PATHS, fetchOrigin, ORIGIN_URL } from "./site/origin.mjs";

const TIMEOUT = { timeout: 30_000 };
const TOKEN_A = "canary-ingress-token-a-4f1d"; // site to ingress
const TOKEN_B = "canary-collector-token-b-93ce"; // worker to collector
const STREAM = REDIS_QUEUE_DEFAULTS.stream;
const DLQ = `${STREAM}:dlq`;

// --- Guards ------------------------------------------------------------------------

const TMP = mkdtempSync(join(tmpdir(), "marque-queue-"));
let paths = 0;
const freshPath = () => join(TMP, `p${++paths}`);

const realFetch = globalThis.fetch;
const refusedHosts = [];
globalThis.fetch = (input, init) => {
  const url = new URL(input?.url ?? input);
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  refusedHosts.push(url.hostname);
  throw new Error("only loopback is allowed");
};
const unhandled = [];
process.on("unhandledRejection", reason => unhandled.push(reason));

after(() => {
  globalThis.fetch = realFetch;
  rmSync(TMP, { recursive: true, force: true });
  assert.deepEqual(refusedHosts, [], "no network calls beyond loopback");
  assert.deepEqual(unhandled, [], "no unhandled rejections");
});

/** Everything the programs wrote to stderr in this file. */
let allStderr = "";

// --- Helpers -----------------------------------------------------------------------

const never = () => new Promise(() => {});

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

/** Wait for `done()`. The test's own timeout is the limit. */
async function until(done) {
  while (!(await done())) await delay(2);
}

const event = (page = "/pricing", over = {}) => {
  const made = createEvent({
    ts: "2026-12-21T17:51:16Z", adapter: "vercel", page, reader: "Claude-User", result: "compact", reason: "optimized",
    htmlBytesBefore: 1000, htmlBytesAfter: 400, ...over,
  });
  assert.deepEqual(validateEvent(made), { ok: true }, "the fixture is a valid event");
  return made;
};
const envelopeText = (page, idempotencyKey, over) => serializeQueueEnvelope(createQueueEnvelope(event(page, over), { idempotencyKey }));

function assertNoSecrets(text, extra = []) {
  for (const secret of ["canary", "127.0.0.1", "http:", "/v1/events", TMP, ...extra]) {
    assert.ok(!text.includes(secret), `found ${secret} in ${text.slice(0, 500)}`);
  }
}

// --- Collector ---------------------------------------------------------------------

/** The real reference collector on real files, with what it stored. */
async function startCollector(t, options = {}) {
  const logs = [];
  const collector = createCollectorServer({ token: TOKEN_B, port: 0, dataDir: freshPath(), onLog: entry => { logs.push(entry); }, ...options });
  const { url } = await collector.listen();
  t.after(() => collector.close());
  const lines = path => readFileSync(path, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line));
  return {
    url,
    logs,
    outcomes: () => logs.map(entry => entry.outcome),
    events: () => lines(collector.eventsPath),
    keys: () => lines(collector.journalPath).map(record => record.k),
    report: () => aggregateStream(createReadStream(collector.eventsPath), { environment: "all" }),
  };
}

/**
 * A loopback proxy that records each attempt and its answer. `front.decide` picks a step for
 * each: "forward", "strip-key" (forward, but drop the ACK's key), "lose-ack" (forward, then cut
 * the client off) or [status, headers]. `front.beforeReply` runs once the target has answered.
 */
async function startFront(t, target) {
  const front = { seen: [], decide: () => "forward", beforeReply: () => {} };
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const key = req.headers["idempotency-key"];
      const entry = { key, attempt: front.seen.filter(other => other.key === key).length + 1, status: null, ackKey: null };
      front.seen.push(entry);
      const step = await front.decide({ ...entry, event: JSON.parse(body.toString("utf8")) });
      if (Array.isArray(step)) {
        [entry.status] = step;
        return void res.writeHead(...step).end();
      }
      const headers = Object.fromEntries(["authorization", "content-type", "idempotency-key"].map(name => [name, req.headers[name]]));
      const upstream = await fetch(target, { method: req.method, headers, body });
      const text = await upstream.text();
      entry.status = upstream.status;
      entry.ackKey = upstream.headers.get("idempotency-key");
      await front.beforeReply(entry);
      if (step === "lose-ack") return void req.socket.destroy();
      const sendsKey = entry.ackKey !== null && step !== "strip-key";
      return void res.writeHead(upstream.status, sendsKey ? { "Idempotency-Key": entry.ackKey } : {}).end(text);
    } catch {
      return void req.socket.destroy(); // the client went away, or the target is down
    }
  });
  await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  front.url = `http://127.0.0.1:${server.address().port}/v1/events`;
  return front;
}

/** One authenticated POST, resolved to its status and the key it echoes. */
async function post(url, token, { key = "raw-post-key-1", body = event() } = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  });
  await response.text();
  return [response.status, response.headers.get("idempotency-key")];
}

/** post() without fetch(), for a test that mocks timers: fetch() has global ones of its own, which Node 22.0 breaks when mocked. */
function postHttp(url, token, { key, body = event() }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      method: "POST",
      agent: false,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key },
    }, response => {
      response.on("error", reject).on("end", () => resolve([response.statusCode, response.headers["idempotency-key"] ?? null])).resume();
    });
    request.on("error", reject).end(JSON.stringify(body));
  });
}

/** The site's sink, as an Edge function configures it, without the waits between attempts. */
const edgeSink = (url, options) =>
  createHttpSink({ url, token: TOKEN_A, allowLoopbackHttp: true, baseDelayMs: 0, maxDelayMs: 0, ...options });

// --- Redis -------------------------------------------------------------------------

/**
 * An in-memory node-redis client with the commands and scripts that analytics/redis.mjs sends.
 * `advance` moves its clock. `intercept(name, run)` can replace or hold a command: `name` is the
 * script's own for EVAL, such as "ack".
 */
function createFakeRedis() {
  const [streams, groups, hashes] = [new Map(), new Map(), new Map()];
  let skewMs = 0;
  let lastId = 0;
  let wakeReaders = deferred();
  const now = () => Date.now() + skewMs;
  const entriesOf = key => streams.get(key) ?? streams.set(key, new Map()).get(key);
  const hashOf = key => hashes.get(key) ?? hashes.set(key, new Map()).get(key);
  const groupOf = (stream, name) => {
    const group = groups.get(`${stream} ${name}`);
    if (group === undefined) throw new Error("NOGROUP No such key or consumer group");
    return group;
  };
  const add = (key, fields) => {
    const id = `${++lastId}-0`;
    entriesOf(key).set(id, fields);
    wakeReaders.resolve();
    wakeReaders = deferred();
    return id;
  };
  /** Run `act` if the receipt still holds the message, like the scripts' own fence. */
  const fenced = ([stream], [name, id, owner, deliveries], act) => {
    const { pending } = groupOf(stream, name);
    const held = pending.get(id);
    if (held === undefined) return [0, "not_pending"];
    if (held.owner !== owner || held.deliveries !== Number(deliveries)) return [0, "lease_lost"];
    return act(pending, id);
  };
  const remove = ([stream, retryKey], pending, id, deletes) => {
    hashOf(retryKey).delete(id);
    pending.delete(id);
    if (deletes === "1") entriesOf(stream).delete(id);
  };
  const scripts = {
    enqueue: ([stream], [cap, ...fields]) => (entriesOf(stream).size >= Number(cap) ? [0, "overloaded"] : [1, add(stream, fields)]),
    ack: (keys, args) => fenced(keys, args, (pending, id) => { remove(keys, pending, id, args[4]); return [1, "acked"]; }),
    nack: (keys, args) => fenced(keys, args, (pending, id) => {
      const idle = now() - pending.get(id).at;
      hashOf(keys[1]).set(id, args[4].startsWith("i:") ? `i:${idle + Number(args[4].slice(2))}` : args[4]);
      return [1, "scheduled"];
    }),
    dead_letter: (keys, args) => fenced(keys, args, (pending, id) => {
      if (args[5] !== "" && entriesOf(keys[2]).size >= Number(args[5])) return [0, "dlq_full"];
      remove(keys, pending, id, args[4]);
      return [1, add(keys[2], args.slice(6))];
    }),
    claim([stream, retryKey], [name, consumer, leaseMs, nowMs, , limit]) {
      const { pending } = groupOf(stream, name);
      const claimed = [];
      for (const [id, held] of pending) {
        if (claimed.length >= Number(limit)) break;
        // Due at an idle time ("i:<ms>") or at epoch milliseconds. Without a schedule, the lease decides.
        const schedule = hashOf(retryKey).get(id) ?? `i:${leaseMs}`;
        const isDue = schedule.startsWith("i:") ? now() - held.at >= Number(schedule.slice(2)) : Number(schedule) <= Number(nowMs);
        if (!isDue) continue;
        hashOf(retryKey).delete(id);
        Object.assign(held, { owner: consumer, at: now(), deliveries: held.deliveries + 1 });
        claimed.push([id, held.deliveries, entriesOf(stream).get(id)]);
      }
      return ["-", claimed];
    },
  };
  const commands = {
    XGROUP(_, stream, name) {
      if (groups.has(`${stream} ${name}`)) throw new Error("BUSYGROUP Consumer Group name already exists");
      entriesOf(stream);
      groups.set(`${stream} ${name}`, { last: 0, pending: new Map() });
      return "OK";
    },
    XLEN: stream => entriesOf(stream).size,
    XPENDING: (stream, name) => [groupOf(stream, name).pending.size],
    async XREADGROUP(...args) {
      const [, name, consumer, , count] = args;
      const stream = args.at(-2);
      const group = groupOf(stream, name);
      const take = () => [...entriesOf(stream)].filter(([id]) => Number.parseInt(id, 10) > group.last).slice(0, Number(count));
      let fresh = take();
      if (fresh.length === 0 && args[5] === "BLOCK") {
        await Promise.race([wakeReaders.promise, delay(Number(args[6]))]);
        fresh = take();
      }
      for (const [id] of fresh) {
        group.last = Number.parseInt(id, 10);
        group.pending.set(id, { owner: consumer, at: now(), deliveries: 1 });
      }
      return fresh.length === 0 ? null : [[stream, fresh]];
    },
    EVAL: (script, count, ...rest) => scripts[/^-- marque:(\w+)/.exec(script)[1]](rest.slice(0, Number(count)), rest.slice(Number(count))),
  };
  const redis = {
    now,
    advance: ms => { skewMs += ms; },
    intercept: (_, run) => run(),
    client: {
      async sendCommand([command, ...args]) {
        const name = command === "EVAL" ? /^-- marque:(\w+)/.exec(args[0])[1] : command;
        return redis.intercept(name, async () => commands[command](...args));
      },
    },
    /** The entries of a stream as objects. */
    read: stream => [...entriesOf(stream).values()].map(list =>
      Object.fromEntries(Array.from({ length: list.length / 2 }, (_, i) => [list[i * 2], list[i * 2 + 1]]))),
    queue: options => createRedisQueue({ client: redis.client, now, ...options }),
    async depths() {
      const { streamLength, pendingCount, deadLetterLength } = await redis.queue().inspect();
      return [streamLength, pendingCount, deadLetterLength];
    },
  };
  return redis;
}

/** The example's worker on the model. Its HTTP sink makes one attempt per delivery. */
function drainWorker(redis, { url, token = TOKEN_B, consumer = "worker-1", queue = {}, worker = {}, ...options }) {
  return createDrainWorker({
    queue: redis.queue({ consumer, ...queue }),
    url,
    token,
    allowLoopbackHttp: true,
    httpOptions: { maxRetries: 0 },
    workerOptions: { waitTimeMs: 0, now: redis.now, ...worker },
    ...options,
  });
}

const LEASE_MS = QUEUE_WORKER_DEFAULTS.claimIdleMs;
const counts = ({ delivered, retried, deferred, deadLettered }) => ({ delivered, retried, deferred, deadLettered });

// --- Programs ----------------------------------------------------------------------

/** Run runIngress() or runWorker() in this process until stop(). */
function startProgram(t, run, argv, { env, client }) {
  const controller = new AbortController();
  const { promise: started, resolve: onReady } = deferred();
  const out = { stdout: "", stderr: "" };
  const done = run(argv, {
    env,
    client,
    onReady,
    signal: controller.signal,
    stdout: { write: text => { out.stdout += text; } },
    stderr: { write: text => { out.stderr += text; allStderr += text; } },
  });
  const stop = () => { controller.abort(); return done; };
  t.after(stop);
  const exitedEarly = done.then(code => { throw new Error(`exited with ${code}: ${out.stderr}`); });
  return { out, done, stop, ready: Promise.race([started, exitedEarly]) };
}
const startIngress = (t, redis, argv = []) =>
  startProgram(t, runIngress, ["--port", "0", ...argv], { env: { MARQUE_INGRESS_TOKEN: TOKEN_A }, client: redis.client });
const startWorker = (t, redis, url, argv = []) => startProgram(t, runWorker, ["--allow-loopback-http", "--wait-time-ms", "20", ...argv], {
  env: { MARQUE_ANALYTICS_URL: url, MARQUE_ANALYTICS_TOKEN: TOKEN_B }, client: redis.client,
});

async function runOnce(run, argv, io = {}) {
  const out = { stdout: "", stderr: "" };
  const code = await run(argv, {
    env: {}, stdout: { write: text => { out.stdout += text; } }, stderr: { write: text => { out.stderr += text; allStderr += text; } }, ...io,
  });
  return { code, ...out };
}

// --- 1. Behind every adapter ---------------------------------------------------------

const ADAPTERS = {
  cloudflare: { label: "cloudflare", hasWaitUntil: true },
  "vercel handler": { label: "vercel", hasWaitUntil: true },
  "vercel middleware": { label: "vercel", hasWaitUntil: true },
  aws: { label: "aws", hasWaitUntil: false },
  static: { label: "static", hasWaitUntil: false },
};
const NAMES = Object.keys(ADAPTERS);
const WAITING = NAMES.filter(name => ADAPTERS[name].hasWaitUntil);

/** Every adapter entrypoint. Each sends one visit and resolves to the complete response. */
async function buildAdapters(analytics, waitUntil = () => {}) {
  const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics };
  const context = { waitUntil };
  const web = handle => async ({ path = "/pricing", search = "", headers }) => {
    const response = await handle(new Request(ORIGIN_URL + path + search, { headers }));
    return { status: response.status, headers: [...response.headers].sort(), body: Buffer.from(await response.arrayBuffer()) };
  };
  const cloudflare = createCloudflare(options);
  const middleware = createMiddleware({
    paths: ENROLLED_PATHS, analytics, loadPage: async path => (await fetchOrigin(new Request(ORIGIN_URL + path))).text(),
  });
  const aws = createAws({ originBaseUrl: ORIGIN_URL, paths: ENROLLED_PATHS, fetch: (url, init) => fetchOrigin(new Request(url, init)), analytics });
  return {
    cloudflare: web(request => cloudflare.fetch(request, {}, context)),
    "vercel handler": web(createVercelHandler({ ...options, waitUntil })),
    "vercel middleware": web(async request => {
      const response = await middleware(request, context);
      return response.headers.get(MIDDLEWARE_NEXT_HEADER) ? fetchOrigin(request) : response; // on to the static file
    }),
    aws: ({ path = "/pricing", search = "", headers }) =>
      aws(createOacSignedEvent({ rawPath: path, rawQueryString: search.slice(1), headers })),
    static: web(await createStatic({ ...options, origin: ORIGIN_URL })),
  };
}

const visitor = (userAgent, { headers, ...rest } = {}) => ({ headers: { "user-agent": userAgent, ...headers }, ...rest });
const baseline = await buildAdapters(undefined, () => assert.fail("no work is registered with analytics off"));

/** Send one visit and expect exactly the status, headers and bytes served with analytics off. */
async function visitUnchanged(adapters, name, visit) {
  const actual = await adapters[name](visit);
  assert.deepEqual(actual, await baseline[name](visit), `${name} ${JSON.stringify(visit)}`);
  return actual;
}

describe("a queue sink behind every adapter", () => {
  test("each reader visit is enqueued once, and nothing else is", TIMEOUT, async () => {
    const stored = [];
    const results = [];
    const pending = [];
    let visits = 0;
    const queue = { name: "memory", enqueue: async item => { stored.push(item); return { ok: true, messageId: `m${stored.length}` }; } };
    const sink = createQueueSink({ queue, onResult: result => { results.push(result); } });
    const adapters = await buildAdapters({ sink }, promise => { pending.push(promise); });
    assert.deepEqual([stored.length, pending.length], [0, 0], "build-time reads are not visits");

    for (const name of NAMES) {
      for (const reader of READER_FAMILIES) {
        await visitUnchanged(adapters, name, visitor(`${reader}/1.0`));
        visits += 1;
        if (ADAPTERS[name].hasWaitUntil) {
          assert.equal(pending.length, 1, `${name} gives waitUntil one promise`);
          await Promise.all(pending.splice(0));
          assert.equal(results.length, visits, `${name}: waitUntil settles after the enqueue`);
        } else {
          await until(() => results.length === visits); // no waitUntil here, and the adapter does not wait either
        }
        assert.equal(stored.length, visits);
        const { envelope, body, idempotencyKey } = stored.at(-1);
        const { adapter, page, reader: family, result } = envelope.event;
        assert.deepEqual([adapter, page, family, result], [ADAPTERS[name].label, "/pricing", reader, "compact"]);
        assert.deepEqual(parseQueueEnvelope(body), { ok: true, envelope: { ...envelope } });
        assert.equal(envelope.idempotencyKey, idempotencyKey);
      }

      const before = stored.length;
      await visitUnchanged(adapters, name, visitor(BROWSER_UA));
      for (const header of INTERNAL_SUBREQUEST_HEADERS) await visitUnchanged(adapters, name, visitor(READER_UA, { headers: { [header]: "1" } }));
      for (const path of ["/account", "/app", "/old-pricing", "/missing"]) await visitUnchanged(adapters, name, visitor(READER_UA, { path }));
      await nextTurn();
      assert.deepEqual([stored.length, pending.length], [before, 0], `${name}: browsers, internal requests and other pages enqueue nothing`);
    }
    assert.equal(stored.length, NAMES.length * READER_FAMILIES.length);
    assert.equal(new Set(stored.map(item => item.idempotencyKey)).size, stored.length, "every visit has its own key");
    assert.ok(results.every(result => result.ok && result.driver === "memory" && result.attempts === 1));
  });

  test("the response is served while the queue is still thinking, and waitUntil holds the enqueue", TIMEOUT, async () => {
    for (const name of NAMES) {
      const gate = deferred();
      const results = [];
      const pending = [];
      let calls = 0;
      const queue = { enqueue: async () => { calls++; await gate.promise; return { ok: true }; } };
      const sink = createQueueSink({ queue, timeoutMs: 20_000, maxTotalMs: 20_000, onResult: result => { results.push(result.reason); } });
      const adapters = await buildAdapters({ sink }, promise => { pending.push(promise); });

      await visitUnchanged(adapters, name, visitor(READER_UA)); // resolves while the gate is shut
      await until(() => calls === 1);
      let isSettled = false;
      Promise.all(pending).then(() => { isSettled = pending.length > 0; });
      await nextTurn();
      assert.deepEqual([pending.length, isSettled, results], [WAITING.includes(name) ? 1 : 0, false, []], name);

      gate.resolve();
      await Promise.all(pending);
      await until(() => results.length === 1);
      assert.deepEqual(results, ["enqueued"], name);
    }
  });

  test("a failing queue changes no response, leaks nothing and is reported", TIMEOUT, async t => {
    const logged = ["log", "info", "warn", "error", "debug"].map(method => t.mock.method(console, method, () => {}));
    const secret = "redis://:canary-password@canary-host.example:6379/0";
    const failure = Object.assign(new Error(`connect ${secret}`), { stack: secret, url: secret });
    const cases = {
      "throws at once": [() => { throw failure; }, "queue_error"],
      rejects: [async () => { throw Object.assign(new Error(secret), { code: "ECONNREFUSED" }); }, "queue_unavailable"],
      "is full": [async () => ({ ok: false, reason: "queue_overloaded", retryable: true, detail: secret }), "queue_overloaded"],
      "gives a reason of its own": [async () => ({ ok: false, reason: secret }), "queue_error"],
      "confirms nothing": [async () => undefined, "queue_unconfirmed_ack"],
      "says something truthy": [async () => secret, "queue_unconfirmed_ack"],
      hangs: [never, "queue_timeout"],
    };
    const viewer = {
      cookie: "session=canary-cookie", authorization: "Bearer canary-credential", referer: "https://kestrel.example/?canary-referer", "x-forwarded-for": "198.51.100.77",
    };
    const visits = [visitor(`${READER_UA} (canary-agent)`), visitor(READER_UA, { headers: viewer }), visitor(READER_UA, { search: "?email=canary-query" })];

    for (const [kind, [enqueue, reason]] of Object.entries(cases)) {
      const items = [];
      const [errors, events, pending] = [[], [], []];
      const queue = { name: secret, enqueue: item => { items.push(item.body); return enqueue(); } };
      const sink = createQueueSink({ queue, timeoutMs: 50, onError: problem => { errors.push(problem); } });
      const adapters = await buildAdapters({ sink, onEvent: made => { events.push(made); } }, promise => { pending.push(promise); });
      for (const name of NAMES) for (const visit of visits) await visitUnchanged(adapters, name, visit);
      await Promise.all(pending); // settles even when the queue never answers
      await until(() => errors.length === events.length);

      assert.ok(events.length >= NAMES.length * 2 && items.length === events.length, `${kind}: every adapter really tried`);
      for (const error of errors) {
        assert.deepEqual([error.ok, error.outcome, error.reason, error.attempts, error.messageId, error.driver], [false, "failed", reason, 1, null, null], kind);
      }
      assertNoSecrets(JSON.stringify([errors, items]), ["198.51.100.77", "$49/seat/mo", "<html"]);
    }
    assert.deepEqual(logged.flatMap(method => method.mock.calls.map(call => call.arguments)), [], "a failed enqueue logs nothing by itself");
  });
});

// --- 2. A driver of your own -----------------------------------------------------------

/** The smallest useful driver: enqueue, receive and ack. Unsettled items are handed out again. */
function createMemoryDriver() {
  const items = new Map();
  let lastId = 0;
  return {
    items,
    name: "memory",
    enqueue: async ({ body }) => { items.set(`m${++lastId}`, { body, deliveryCount: 0 }); return { ok: true }; },
    receive: async ({ maxMessages }) => [...items].slice(0, maxMessages).map(([id, item]) => ({ id, body: item.body, deliveryCount: ++item.deliveryCount })),
    ack: async ({ id }) => ({ ok: items.delete(id) }),
  };
}

const NOT_CONFIRMED = [undefined, null, true, 1, "OK", {}, [], { ok: "true" }, { ok: 1 }, { ok: false }, { acked: true }, { messageId: "1-0" }];

describe("a queue driver of your own", () => {
  test("enqueue, receive and ack are enough to reach the collector and the report", TIMEOUT, async t => {
    const collector = await startCollector(t);
    const queue = createMemoryDriver();
    const produce = createQueueSink({ queue });
    const keys = [];
    for (const page of ["/pricing", "/guides/migration", "/pricing"]) keys.push((await produce(event(page))).idempotencyKey);

    const sink = createHttpSink({ url: collector.url, token: TOKEN_B, allowLoopbackHttp: true });
    const worker = createQueueWorker({ queue, sink, waitTimeMs: 0 });
    const summary = await worker.drainOnce();
    assert.deepEqual([summary.ok, counts(summary)], [true, { delivered: 3, retried: 0, deferred: 0, deadLettered: 0 }]);
    assert.equal(queue.items.size, 0);
    assert.deepEqual(collector.keys(), keys);
    const { input, totals, byPage } = await collector.report();
    assert.deepEqual([input.validEvents, input.invalidLines, totals.requests, totals.compact], [3, 0, 3, 3]);
    assert.deepEqual(byPage.map(row => [row.page, row.compact]).sort(), [["/guides/migration", 1], ["/pricing", 2]]);
  });

  test("only an exact { ok: true } stores, acknowledges or dead-letters", TIMEOUT, async t => {
    const collector = await startCollector(t);
    const sink = createHttpSink({ url: collector.url, token: TOKEN_B, allowLoopbackHttp: true });
    for (const answer of NOT_CONFIRMED) {
      const label = JSON.stringify(answer);
      const refused = await createQueueSink({ queue: { enqueue: async () => answer } })(event());
      assert.deepEqual([refused.ok, refused.outcome], [false, "failed"], `enqueue ${label}`);

      const queue = createMemoryDriver();
      const { idempotencyKey } = await createQueueSink({ queue })(event());
      await queue.enqueue({ body: "{corrupt" });
      const errors = [];
      const make = overrides => createQueueWorker({ queue: { ...queue, ...overrides }, sink, waitTimeMs: 0, onError: problem => { errors.push(problem); } });
      const failing = await make({ ack: async () => answer, deadLetter: async () => answer }).drainOnce();
      assert.deepEqual([counts(failing), failing.failed], [{ delivered: 0, retried: 0, deferred: 0, deadLettered: 0 }, 2], `settle ${label}`);
      assert.deepEqual([failing.acknowledgedIds, failing.failedIds, queue.items.size], [[], ["m1", "m2"], 2], label);
      assert.deepEqual(errors.map(({ id, reason }) => [id, reason]).filter(([, reason]) => /_failed$/.test(reason)), [["m1", "ack_failed"], ["m2", "dead_letter_failed"]], label);

      const dead = [];
      const working = await make({ deadLetter: async ({ id }, info) => { dead.push(info); queue.items.delete(id); return { ok: true, acked: true }; } }).drainOnce();
      assert.deepEqual([working.delivered, working.deadLettered, queue.items.size], [1, 1, 0], label);
      assert.deepEqual(dead.map(info => [info.reason, info.poison, info.deliveryCount]), [["invalid_json", true, 2]], label);
      assert.equal(collector.keys().filter(key => key === idempotencyKey).length, 1, "the repeat was not stored again");
    }
    assert.equal(collector.events().length, NOT_CONFIRMED.length);
  });
});

// --- 3. Ingress, queue, worker, collector ----------------------------------------------

/** An ingress in front of `queue`, behind a front that shows what the site's sink receives. */
async function startIngressServer(t, queue, options) {
  const problems = [];
  const ingress = createQueueIngressServer({ queue, token: TOKEN_A, port: 0, onError: problem => { problems.push(problem); }, ...options });
  const { url } = await ingress.listen();
  t.after(() => ingress.close());
  return { url, problems, front: await startFront(t, url) };
}

describe("ingress, queue, worker and collector", () => {
  test("the sink's Idempotency-Key survives every hop, and the two tokens are not interchangeable", TIMEOUT, async t => {
    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const ingress = startIngress(t, redis);
    const { url } = await ingress.ready;

    assert.deepEqual(await post(url, TOKEN_B), [401, null], "the collector's token does not open the ingress");
    assert.deepEqual(await post(collector.url, TOKEN_A), [401, null], "the site's token does not open the collector");
    assert.deepEqual(await redis.depths(), [0, 0, 0]);

    const pages = ["/pricing", "/guides/migration", "/pricing"];
    const sent = [];
    for (const page of pages) sent.push(await edgeSink(url)(event(page)));
    assert.deepEqual(sent.map(({ reason, status, attempts }) => [reason, status, attempts]), pages.map(() => ["ack", 201, 1]));
    const keys = sent.map(result => result.idempotencyKey);
    const queued = redis.read(STREAM).map(({ body }) => parseQueueEnvelope(body).envelope);
    assert.deepEqual(queued.map(envelope => [envelope.idempotencyKey, envelope.event]), keys.map((key, i) => [key, event(pages[i])]));
    assertNoSecrets(JSON.stringify(redis.read(STREAM)));

    const worker = startWorker(t, redis, collector.url);
    await until(async () => (await redis.depths())[0] === 0);
    assert.deepEqual([await ingress.stop(), await worker.stop()], [0, 0]);
    assert.deepEqual(collector.keys(), keys);
    assert.deepEqual(collector.events(), pages.map(page => event(page)));
    assert.deepEqual([(await collector.report()).totals.requests, await redis.depths()], [3, [0, 0, 0]]);
    assert.match(worker.out.stdout, /delivered 3, retried 0, deferred 0, dead-lettered 0/);
  });

  test("an unconfirmed enqueue is a 503 without the key, and the sink's retry is counted once", TIMEOUT, async t => {
    const first = {
      "is full": [async () => ({ ok: false, reason: "queue_overloaded", retryable: true }), "queue_overloaded"],
      "confirms nothing": [async () => undefined, "queue_unconfirmed_ack"],
      hangs: [never, "queue_timeout"],
      throws: [async () => { throw new Error("canary-driver-error"); }, "queue_error"],
      "stores the event, but answers too late": [async store => { await store(); return never(); }, "queue_timeout"],
    };
    for (const [kind, [fail, reason]] of Object.entries(first)) {
      const redis = createFakeRedis();
      const collector = await startCollector(t);
      const driver = redis.queue();
      let calls = 0;
      const queue = { ...driver, enqueue: (...args) => (++calls === 1 ? fail(() => driver.enqueue(...args)) : driver.enqueue(...args)) };
      const { front, problems } = await startIngressServer(t, queue, { enqueueTimeoutMs: 100 });

      const result = await edgeSink(front.url)(event());
      assert.deepEqual([result.reason, result.status, result.attempts], ["ack", 201, 2], kind);
      const key = result.idempotencyKey;
      assert.deepEqual(front.seen.map(entry => [entry.key, entry.status, entry.ackKey]), [[key, 503, null], [key, 201, key]], kind);
      assert.deepEqual(problems.map(problem => problem.reason), [reason], kind);
      assertNoSecrets(JSON.stringify(problems));

      const summary = await drainWorker(redis, { url: collector.url }).drainOnce();
      assert.equal(summary.delivered, kind.startsWith("stores") ? 2 : 1, kind);
      assert.deepEqual([collector.keys(), collector.events(), await redis.depths()], [[key], [event()], [0, 0, 0]], kind);
    }
  });

  test("a full stream refuses at the ingress until the worker has made room", TIMEOUT, async t => {
    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const ingress = startIngress(t, redis, ["--max-len", "1"]);
    const { url } = await ingress.ready;
    assert.deepEqual(await post(url, TOKEN_A, { key: "accepted-1" }), [201, "accepted-1"]);
    assert.deepEqual(await post(url, TOKEN_A, { key: "refused-12" }), [503, null]);

    const drain = async () => { await drainWorker(redis, { url: collector.url }).drainOnce(); };
    const result = await edgeSink(url, { sleep: drain })(event());
    assert.deepEqual([result.reason, result.attempts], ["ack", 2]);
    await drain();
    assert.deepEqual(collector.keys(), ["accepted-1", result.idempotencyKey]);
    assert.equal(await ingress.stop(), 0);
    assert.match(ingress.out.stderr, /"reason":"queue_overloaded"/);
  });

  test("an outage, a lost ACK and a crash before the ACK end in exactly one event", TIMEOUT, async t => {
    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const front = await startFront(t, collector.url);
    const { url } = await startIngressServer(t, redis.queue());
    const { idempotencyKey: key } = await edgeSink(url)(event());

    // The collector is down, then it stores the event but its answer is lost.
    const first = drainWorker(redis, { url: front.url });
    front.decide = ({ attempt }) => (attempt === 1 ? [503] : "lose-ack");
    assert.deepEqual(counts(await first.drainOnce()), { delivered: 0, retried: 1, deferred: 0, deadLettered: 0 });
    assert.equal((await first.drainOnce()).total, 0, "not retried before it is due");
    redis.advance(1_000);
    assert.deepEqual(counts(await first.drainOnce()), { delivered: 0, retried: 1, deferred: 0, deadLettered: 0 });

    // The next worker gets the ACK, and dies before it can pass it on.
    front.decide = () => "forward";
    redis.advance(2_000);
    const ackTried = deferred();
    redis.intercept = (name, run) => (name === "ack" ? (ackTried.resolve(), never()) : run());
    const crashing = drainWorker(redis, { url: front.url, consumer: "worker-2" });
    const abandoned = crashing.drainOnce();
    await ackTried.promise;
    assert.deepEqual(await crashing.stop({ timeoutMs: 0 }), { ok: false });
    assert.equal((await abandoned).delivered, 0);
    redis.intercept = (_, run) => run();

    const last = drainWorker(redis, { url: front.url, consumer: "worker-3" });
    assert.equal((await last.drainOnce()).total, 0, "the lease still holds");
    redis.advance(LEASE_MS);
    const summary = await last.drainOnce();
    assert.deepEqual([summary.reclaimed, summary.delivered, summary.results[0].deliveryCount], [1, 1, 4]);

    assert.deepEqual(front.seen.map(entry => [entry.key, entry.status]), [[key, 503], [key, 201], [key, 200], [key, 200]]);
    assert.equal(front.seen.at(-1).ackKey, key, "a duplicate is acknowledged with its key");
    assert.deepEqual([collector.keys(), collector.events()], [[key], [event()]]);
    assert.deepEqual([(await collector.report()).totals.requests, await redis.depths()], [1, [0, 0, 0]]);
  });

  test("bad events are dead-lettered on their first delivery, with metadata and no secret", TIMEOUT, async t => {
    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const front = await startFront(t, collector.url);
    front.decide = ({ event: { page } }) => (/^\/status\/\d+$/.test(page) ? [Number(page.slice(8))] : "forward");
    const queue = redis.queue();
    const valid = JSON.parse(envelopeText("/pricing", "bad-event-key"));
    const bodies = {
      corrupt: "{\"schema\":",
      invalid: JSON.stringify({ ...valid, event: { ...valid.event, page: "https://canary.example/?q" } }),
      oversized: JSON.stringify({ ...valid, padding: "x".repeat(4096) }),
      first: envelopeText("/pricing", "conflict-key"),
      conflict: envelopeText("/guides/migration", "conflict-key"), // the same key for another event: a real 409
      refused400: envelopeText("/status/400", "status-400"),
      refused413: envelopeText("/status/413", "status-413"),
      refused415: envelopeText("/status/415", "status-415"),
    };
    for (const body of Object.values(bodies)) assert.equal((await queue.enqueue({ body })).ok, true);

    // The command's own defaults: many deliveries for an outage must not keep a bad event around.
    const { out, stop } = startWorker(t, redis, front.url);
    await until(async () => (await redis.depths())[0] === 0);
    assert.equal(await stop(), 0);
    assert.deepEqual(await redis.depths(), [0, 0, 7]);
    const expected = [
      ["corrupt", "invalid_json", "", ""], ["invalid", "invalid_event", "", ""], ["oversized", "payload_too_large", "", ""],
      ["conflict", "client_error", "409", "conflict-key"], ...["400", "413", "415"].map(status => [`refused${status}`, "client_error", status, `status-${status}`]),
    ];
    assert.deepEqual(
      redis.read(DLQ).map(dead => [dead.body, dead.reason, dead.status, dead.idempotencyKey, dead.poison, dead.exhausted, dead.deliveryCount, dead.truncated]),
      expected.map(([name, reason, status, key]) => [bodies[name], reason, status, key, "1", "0", "1", "0"]),
    );
    for (const dead of redis.read(DLQ)) {
      assert.equal(dead.originalStream, STREAM);
      assert.match(dead.deadLetteredAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assertNoSecrets(JSON.stringify({ ...dead, body: "" }));
    }
    assert.deepEqual(collector.keys(), ["conflict-key"]);
    assert.equal(out.stderr.match(/"action":"dead_letter"/g).length, 7);
  });

  test("base and extended events cross every hop whole, through retries, a crash and a replayed dead letter", TIMEOUT, async t => {
    const metrics = {
      schema: "marque.metrics.v1", format: "markdown", processingUs: 1834, region: "us-east-1", compression: "br",
      compressedBytesBefore: 420, compressedBytesAfter: 170,
    };
    const unknown = { format: null, compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
    const events = [
      event(), event("/pricing", { metrics }), event("/guides/migration"),
      event("/pricing", { result: "error", reason: "upstream_5xx", metrics: { ...metrics, ...unknown, processingUs: 0 } }),
      event("/refused", { metrics: { ...metrics, format: "html", compression: "gzip" } }),
    ];
    const refused = events.length - 1;

    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const front = await startFront(t, collector.url);
    const { url } = await startIngressServer(t, redis.queue());
    const reversed = value => Object.fromEntries(Object.entries(value).reverse());
    const keys = [];
    for (const [i, each] of events.entries()) {
      keys.push(`mixed-key-${i}`);
      const body = reversed(each.metrics ? { ...each, metrics: reversed(each.metrics) } : each);
      assert.deepEqual(await post(url, TOKEN_A, { key: keys[i], body }), [201, keys[i]]);
    }
    const bad = { ...events[1], metrics: { ...metrics, region: "canary region" } };
    assert.deepEqual(await post(url, TOKEN_A, { key: "malformed-key", body: bad }), [400, null], "never queued without its metrics");
    const stored = redis.read(STREAM).map(entry => parseQueueEnvelope(entry.body).envelope);
    assert.deepEqual(stored.map(each => [each.idempotencyKey, JSON.stringify(each.event)]), events.map((each, i) => [keys[i], JSON.stringify(each)]));

    // Each delivery: an outage, then a lost ACK, then the ACK. One event is refused for good.
    const sent = [];
    const logs = [];
    front.decide = ({ key, attempt, event: given }) => {
      sent.push([key, JSON.stringify(given)]);
      if (attempt === 1) return [503];
      if (given.page === "/refused") return [400];
      return attempt === 2 ? "lose-ack" : "forward";
    };
    const worker = drainWorker(redis, { url: front.url, onLog: entry => { logs.push(entry); } });
    assert.deepEqual(counts(await worker.drainOnce()), { delivered: 0, retried: 5, deferred: 0, deadLettered: 0 });
    redis.advance(1_000);
    assert.deepEqual(counts(await worker.drainOnce()), { delivered: 0, retried: 4, deferred: 0, deadLettered: 1 });
    // A worker that takes the events and dies: the next one claims them after the lease.
    redis.advance(2_000);
    assert.equal((await redis.queue({ consumer: "crashed" }).claimPending({ minIdleMs: LEASE_MS })).length, 4);
    redis.advance(LEASE_MS);
    assert.deepEqual(counts(await drainWorker(redis, { url: front.url, consumer: "worker-2" }).drainOnce()), { delivered: 4, retried: 0, deferred: 0, deadLettered: 0 });

    const order = [0, 1, 2, 3, 4, 0, 1, 2, 3, 4, 0, 1, 2, 3];
    assert.deepEqual(sent, order.map(i => [keys[i], JSON.stringify(events[i])]), "every attempt carries the same bytes and key");
    const [dead] = redis.read(DLQ);
    assert.deepEqual([dead.idempotencyKey, dead.status, dead.truncated], [keys[refused], "400", "0"]);
    assert.deepEqual(parseQueueEnvelope(dead.body).envelope.event, events[refused]);

    // Once the collector is upgraded, the dead letter is replayed.
    front.decide = () => "forward";
    assert.equal((await redis.queue().enqueue({ body: dead.body })).ok, true);
    assert.equal((await worker.drainOnce()).delivered, 1);
    assert.deepEqual([collector.keys(), collector.events()], [keys, events]);
    const { input, totals } = await collector.report();
    assert.deepEqual([input.validEvents, input.invalidLines, totals.compact, totals.errors], [5, 0, 4, 1]);
    assertNoSecrets(JSON.stringify(logs), ["us-east-1", "mixed-key"]);
  });

  test("a dead letter that cannot be stored stays in the queue", TIMEOUT, async () => {
    const redis = createFakeRedis();
    const logs = [];
    for (const body of ["{a", "{b"]) await redis.queue().enqueue({ body });
    const worker = drainWorker(redis, { url: "http://127.0.0.1:9/", queue: { deadLetterMaxLen: 1 }, onLog: entry => { logs.push(entry); } });
    const summary = await worker.drainOnce();
    assert.deepEqual([summary.deadLettered, summary.failed, await redis.depths()], [1, 1, [1, 1, 1]]);
    assert.deepEqual(logs.map(({ event: name, reason }) => [name, reason]), [["delivery_failed", "invalid_json"], ["delivery_failed", "invalid_json"], ["settle_failed", "queue_overloaded"]]);
    redis.advance(LEASE_MS);
    assert.equal((await drainWorker(redis, { url: "http://127.0.0.1:9/" }).drainOnce()).deadLettered, 1);
    assert.deepEqual(await redis.depths(), [0, 0, 2]);
  });

  test("a wrong setup defers events for as long as it lasts, and they arrive once it is fixed", TIMEOUT, async t => {
    const problems = {
      "a wrong token": ["auth_failed", 401],
      "a wrong path": ["client_error", 404],
      "a proxy that drops the key": ["unconfirmed_ack", 201],
    };
    for (const [kind, [reason, status]] of Object.entries(problems)) {
      const redis = createFakeRedis();
      const collector = await startCollector(t);
      const front = await startFront(t, collector.url);
      const settings = { url: front.url, token: TOKEN_B };
      const fix = () => { Object.assign(settings, { url: front.url, token: TOKEN_B }); front.decide = () => "forward"; };
      if (kind === "a wrong token") settings.token = "canary-wrong-token";
      else if (kind === "a wrong path") settings.url = collector.url.replace("events", "nothing");
      else front.decide = () => "strip-key";

      const { idempotencyKey: key } = await createQueueSink({ queue: redis.queue() })(event());
      const worker = drainWorker(redis, { url: () => settings.url, token: () => settings.token, worker: { maxDeliveries: 2 } });
      for (let round = 1; round <= 4; round += 1) { // beyond maxDeliveries, which counts temporary failures only
        const { results, ...summary } = await worker.drainOnce();
        assert.deepEqual(counts(summary), { delivered: 0, retried: 0, deferred: 1, deadLettered: 0 }, kind);
        const wantedStatus = kind.startsWith("a proxy") && round > 1 ? 200 : status;
        assert.deepEqual([results[0].reason, results[0].status, results[0].deliveryCount], [reason, wantedStatus, round], kind);
        assert.deepEqual(await redis.depths(), [1, 1, 0], kind);
        redis.advance(QUEUE_WORKER_DEFAULTS.deferDelayMs);
      }
      fix();
      assert.equal((await worker.drainOnce()).delivered, 1, kind);
      assert.deepEqual([collector.keys(), collector.events(), await redis.depths()], [[key], [event()], [0, 0, 0]], kind);
    }
  });
});

// --- The programs ------------------------------------------------------------------------

describe("the ingress and worker programs", () => {
  test("a stop finishes the commit and the delivery in progress, and leaves no signal listener", TIMEOUT, async t => {
    const listeners = () => ["SIGINT", "SIGTERM"].map(name => process.listenerCount(name));
    const before = listeners();
    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const front = await startFront(t, collector.url);

    for (let round = 1; round <= 3; round += 1) {
      const key = `graceful-${round}`;
      const enqueueGate = deferred();
      let isEnqueuing = false;
      redis.intercept = async (name, run) => {
        if (name === "enqueue") { isEnqueuing = true; await enqueueGate.promise; }
        return run();
      };
      const ingress = startIngress(t, redis);
      const { url } = await ingress.ready;
      assert.deepEqual(listeners(), before.map(count => count + 1));
      const answer = post(url, TOKEN_A, { key });
      await until(() => isEnqueuing);
      const ingressDone = ingress.stop();
      await nextTurn();
      enqueueGate.resolve();
      assert.deepEqual([await answer, await ingressDone], [[201, key], 0]);
      await assert.rejects(fetch(url), "the ingress no longer listens");

      const replyGate = deferred();
      const stored = deferred();
      front.beforeReply = () => { stored.resolve(); return replyGate.promise; };
      const worker = startWorker(t, redis, front.url);
      await stored.promise;
      const workerDone = worker.stop();
      await nextTurn();
      assert.deepEqual(await redis.depths(), [1, 1, 0], "not acknowledged before the collector answered");
      replyGate.resolve();
      assert.equal(await workerDone, 0);
      assert.match(worker.out.stdout, /stopped: received 1, reclaimed 0, delivered 1,/);
      assert.deepEqual([await redis.depths(), ingress.out.stderr, worker.out.stderr], [[0, 0, 0], "", ""]);
    }
    assert.deepEqual(collector.keys(), ["graceful-1", "graceful-2", "graceful-3"]);
    assert.deepEqual(listeners(), before);
  });

  test("a worker that cannot finish in time exits 4 and leaves the event in the queue", TIMEOUT, async t => {
    const redis = createFakeRedis();
    const front = await startFront(t, "http://127.0.0.1:9/");
    const reached = deferred();
    front.decide = () => { reached.resolve(); return never(); };
    await createQueueSink({ queue: redis.queue() })(event());
    const worker = startWorker(t, redis, front.url, ["--shutdown-timeout-ms", "0"]);
    await reached.promise;
    assert.equal(await worker.stop(), 4);
    assert.match(worker.out.stderr, /shutdown_timeout/);
    assert.deepEqual(await redis.depths(), [1, 1, 0]);
  });

  test("--once exits 0 for any delivery outcome, and 4 when the queue cannot be read", TIMEOUT, async t => {
    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const run = (token, client = redis.client) => runOnce(runWorker, ["--once", "--allow-loopback-http", "--wait-time-ms", "0", "--collector-url", collector.url], {
      env: { MARQUE_ANALYTICS_TOKEN: token }, client,
    });
    assert.match((await run(TOKEN_B)).stdout, /received 0,/);
    await createQueueSink({ queue: redis.queue() })(event());
    const refused = await run("canary-wrong-token");
    assert.deepEqual([refused.code, /deferred 1/.test(refused.stdout), await redis.depths()], [0, true, [1, 1, 0]]);
    await createQueueSink({ queue: redis.queue() })(event());
    const delivered = await run(TOKEN_B);
    assert.deepEqual([delivered.code, /delivered 1/.test(delivered.stdout), delivered.stderr], [0, true, ""]);

    const broken = await run(TOKEN_B, { sendCommand: async () => { throw new Error("NOAUTH canary-redis-detail"); } });
    assert.equal(broken.code, 4);
    assert.match(broken.stderr, /"event":"queue_error","operation":"init","reason":"queue_auth_failed"/);
    const ingress = await runOnce(runIngress, ["--port", "0"], {
      env: { MARQUE_INGRESS_TOKEN: TOKEN_A }, client: { sendCommand: async () => { throw new Error("canary-redis-detail"); } }, signal: AbortSignal.abort(),
    });
    assert.deepEqual([ingress.code, ingress.stdout], [4, ""]);
    assert.match(ingress.stderr, /queue_unavailable: could not prepare the queue/);
  });

  test("usage errors exit 5 with a fixed message that never repeats an argument", async () => {
    const client = createFakeRedis().client;
    const [urlEnv, workerEnv] = [{ MARQUE_ANALYTICS_URL: "https://canary.example/" }, { MARQUE_ANALYTICS_URL: "https://canary.example/", MARQUE_ANALYTICS_TOKEN: TOKEN_B }];
    const ingressEnv = { MARQUE_INGRESS_TOKEN: TOKEN_A };
    const cases = [
      [runWorker, ["--token", "canary-token"], urlEnv, /command line is visible/],
      [runWorker, ["--token=canary-token"], urlEnv, /command line is visible/],
      [runIngress, ["--token", "canary-token"], {}, /command line is visible/],
      [runWorker, [], { MARQUE_ANALYTICS_TOKEN: TOKEN_B }, /MARQUE_ANALYTICS_URL or --collector-url/],
      [runWorker, [], urlEnv, /MARQUE_ANALYTICS_TOKEN or --token-file/],
      [runWorker, ["--token-file", "canary-file"], workerEnv, /not both/],
      [runIngress, ["--token-file", "canary-file"], ingressEnv, /not both/],
      [runWorker, ["--collector-url", "http://canary.example/"], workerEnv, /"url" must be an https: URL/],
      [runWorker, ["--claim-idle-ms", "10000"], workerEnv, /--claim-idle-ms must be greater than --http-max-total-ms/],
      [runWorker, ["--claim-idle-ms", "5000", "--http-max-total-ms", "5001"], workerEnv, /--claim-idle-ms must be greater/],
      [runWorker, ["--max-deliveries", "0"], workerEnv, /--max-deliveries must be an integer/],
      [runWorker, ["--max-deliveries", "canary"], workerEnv, /--max-deliveries must be an integer/],
      [runWorker, ["--batch-size", "0"], workerEnv, /"batchSize" must be an integer/],
      [runWorker, ["--consumer", "canary name"], workerEnv, /"consumer" must be/],
      [runWorker, ["--canary"], workerEnv, /unknown option/],
      [runWorker, ["--batch-size"], workerEnv, /missing its value/],
      [runIngress, ["--max-len", "0"], ingressEnv, /--max-len must be an integer/],
      [runIngress, ["--path", "/canary?x"], ingressEnv, /--path must be/],
      [runIngress, ["--port", "65536"], ingressEnv, /--port must be/],
    ];
    for (const [run, argv, env, message] of cases) {
      const { code, stdout, stderr } = await runOnce(run, argv, { env, client });
      assert.deepEqual([code, stdout], [5, ""], argv.join(" "));
      assert.match(stderr, message);
      assertNoSecrets(stderr);
    }
    for (const [env, message] of [
      [{}, /set MARQUE_QUEUE_REDIS_URL/], [{ MARQUE_QUEUE_REDIS_URL: "https://canary" }, /must be a redis: or rediss: URL/],
      [{ MARQUE_QUEUE_REDIS_URL: "redis://canary", MARQUE_QUEUE_REDIS_SOCKET: "/canary" }, /not both/],
    ]) {
      for (const [run, own] of [[runWorker, workerEnv], [runIngress, ingressEnv]]) {
        const { code, stderr } = await runOnce(run, [], { env: { ...own, ...env } });
        assert.equal(code, 5);
        assert.match(stderr, message);
        assertNoSecrets(stderr);
      }
    }
    for (const run of [runWorker, runIngress]) {
      const { code, stdout } = await runOnce(run, ["--help"]);
      assert.equal(code, 0);
      assert.match(stdout, /MARQUE_NODE_REDIS_MODULE/);
    }
  });

  test("a token file must be a regular file that holds one valid token", async t => {
    const redis = createFakeRedis();
    const collector = await startCollector(t);
    const dir = freshPath();
    mkdirSync(dir);
    const file = (name, content) => { writeFileSync(join(dir, name), content, { mode: 0o600 }); return join(dir, name); };
    const good = { worker: file("b", `${TOKEN_B}\n`), ingress: file("a", `${TOKEN_A}\n`) };
    symlinkSync(good.worker, join(dir, "link"));
    const programs = [
      [runWorker, ["--once", "--allow-loopback-http", "--wait-time-ms", "0", "--collector-url", collector.url], good.worker],
      [runIngress, ["--port", "0"], good.ingress],
    ];
    for (const [run, argv, tokenFile] of programs) {
      const go = path => runOnce(run, [...argv, "--token-file", path], { client: redis.client, signal: AbortSignal.abort() });
      assert.equal((await go(tokenFile)).code, 0);
      for (const [path, code] of [
        [join(dir, "link"), "token_file_error"], [join(dir, "missing"), "token_file_error"], [dir, "token_file_error"],
        [file("spaces", "canary token"), "invalid_token"], [file("empty", ""), "invalid_token"],
      ]) {
        const result = await go(path);
        assert.equal(result.code, 4);
        assert.ok(result.stderr.includes(`: ${code}: `), result.stderr);
        assertNoSecrets(result.stderr);
      }
    }
  });

  test("the worker command keeps trying for about a day, and the library's defaults stay short", () => {
    const parse = (...argv) => {
      const { maxDeliveries, maxRetryDelayMs, defaultRetryDelayMs } = parseWorkerArgs(argv, { MARQUE_ANALYTICS_URL: "https://c.example/", MARQUE_ANALYTICS_TOKEN: TOKEN_B }, { hasClient: true });
      return { maxDeliveries, maxRetryDelayMs, defaultRetryDelayMs };
    };
    const defaults = { maxDeliveries: 106, maxRetryDelayMs: 900_000, defaultRetryDelayMs: 1_000 };
    assert.deepEqual(parse(), defaults);
    for (const [name, value] of Object.entries(defaults)) assert.equal(DEFAULT_WORKER_CLI_OPTIONS[name], value, name);
    let totalMs = 0;
    for (let n = 1; n < defaults.maxDeliveries; n += 1) totalMs += Math.min(defaults.maxRetryDelayMs, defaults.defaultRetryDelayMs * 2 ** (n - 1));
    assert.equal(Math.round(totalMs / 3_600_000), 24, "the waits add up to a day");

    assert.deepEqual(parse("--max-deliveries", "5"), { ...defaults, maxDeliveries: 5 });
    assert.deepEqual(parse("--max-retry-delay-ms", "60000"), { ...defaults, maxRetryDelayMs: 60_000 });
    assert.deepEqual(parse("--max-deliveries", "unlimited"), { ...defaults, maxDeliveries: null });
    assert.deepEqual(parse("--retry-delay-ms=250"), { ...defaults, defaultRetryDelayMs: 250 });
    for (const library of [QUEUE_WORKER_DEFAULTS, QUEUE_DELIVERER_DEFAULTS]) {
      assert.deepEqual([library.maxDeliveries, library.maxRetryDelayMs, library.defaultRetryDelayMs], [5, 60_000, 1_000]);
    }
  });

  test("by default the worker command retries past five failures, and --max-deliveries 5 does not", TIMEOUT, async t => {
    const refusing = await startFront(t, "http://127.0.0.1:9/");
    refusing.decide = () => [503];
    for (const [argv, deadLetters] of [[[], 0], [["--max-deliveries", "unlimited"], 0], [["--max-deliveries", "5"], 1]]) {
      const redis = createFakeRedis();
      await createQueueSink({ queue: redis.queue() })(event());
      // The command runs on the real clock. With no retry delay, each run claims the event at once.
      for (let delivery = 1; delivery <= 6; delivery += 1) {
        const { code } = await runOnce(runWorker, [
          "--once", "--allow-loopback-http", "--wait-time-ms", "0", "--retry-delay-ms", "0", "--http-max-total-ms", "50", "--collector-url", refusing.url, ...argv,
        ], { env: { MARQUE_ANALYTICS_TOKEN: TOKEN_B }, client: redis.client });
        assert.equal(code, 0);
      }
      assert.deepEqual(await redis.depths(), [1 - deadLetters, 1 - deadLetters, deadLetters], argv.join(" "));
      assert.deepEqual(redis.read(DLQ).map(dead => [dead.exhausted, dead.poison, dead.reason, dead.deliveryCount]), deadLetters ? [["1", "0", "server_error", "5"]] : []);
    }
  });

  test("the caller's onDelivery and onError run next to onLog, whatever any of them does", TIMEOUT, async t => {
    const collector = await startCollector(t);
    const boom = () => { throw new Error("canary-callback"); };
    const reject = async () => boom();
    for (const [kind, fail] of Object.entries({ quiet: () => {}, throws: boom, rejects: reject })) {
      const redis = createFakeRedis();
      const [logs, deliveries, errors] = [[], [], []];
      const worker = drainWorker(redis, {
        url: collector.url,
        token: "canary-wrong-token",
        onLog: entry => { logs.push([entry.event, entry.reason]); return fail(); },
        worker: {
          onDelivery: decision => { deliveries.push(decision.reason); return fail(); },
          onError: problem => { errors.push(problem.operation ?? problem.reason); return fail(); },
        },
      });
      await createQueueSink({ queue: redis.queue() })(event());
      assert.equal((await worker.drainOnce()).deferred, 1, kind);
      redis.intercept = async (name, run) => (name === "XREADGROUP" ? boom() : run());
      assert.equal((await worker.drainOnce()).ok, false, kind);
      assert.deepEqual(logs, [["delivery_failed", "auth_failed"], ["queue_error", "queue_error"]], kind);
      assert.deepEqual([deliveries, errors], [["auth_failed"], ["auth_failed", "receive"]], kind);
    }
    for (const name of ["onDelivery", "onError"]) {
      const make = value => () => drainWorker(createFakeRedis(), { url: collector.url, worker: { [name]: value } });
      assert.throws(make("canary"), { name: "TypeError", message: `marque: queue worker option "${name}" must be a function` });
      for (const absent of [undefined, null]) assert.doesNotThrow(make(absent));
    }
  });

  test("MARQUE_NODE_REDIS_MODULE says where node-redis is, before the older name", async () => {
    const install = name => {
      const dir = freshPath();
      mkdirSync(dir);
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "redis", type: "module", main: "index.js" }));
      writeFileSync(join(dir, "index.js"), `export const createClient = () => ({
        on() {}, async connect() {}, async quit() {}, destroy() {}, sendCommand: async () => "${name}",
      });`);
      return dir;
    };
    const [current, older] = [install("current"), install("older")];
    const connect = env => connectRedisClient({ url: "redis://127.0.0.1:9", env });
    for (const [env, expected] of [
      [{ MARQUE_NODE_REDIS_MODULE: current }, "current"],
      [{ MARQUE_REDIS_NODE_MODULE: older }, "older"],
      [{ MARQUE_NODE_REDIS_MODULE: current, MARQUE_REDIS_NODE_MODULE: older }, "current"],
      [{ MARQUE_NODE_REDIS_MODULE: "", MARQUE_REDIS_NODE_MODULE: older }, "older"],
    ]) {
      const redis = await connect(env);
      assert.equal(await redis.sendCommand(["PING"]), expected);
      await redis.close();
    }
    await assert.rejects(connect({ MARQUE_NODE_REDIS_MODULE: join(TMP, "canary-missing") }), error => {
      assert.ok(error instanceof RedisClientError && error.code === "redis_client_missing");
      assert.match(error.message, /MARQUE_NODE_REDIS_MODULE/);
      assertNoSecrets(error.message);
      return true;
    });
  });

  test("no program wrote a secret to stderr in any test above", () => {
    assert.ok(allStderr.length > 0);
    assertNoSecrets(allStderr, [TOKEN_A, TOKEN_B, "raw-post-key", "graceful-", "conflict-key"]);
  });
});

// --- Slow and silent connections -------------------------------------------------------------

/** Let everything that is already due run, on the real event loop. */
async function settleTurns() {
  for (let i = 0; i < 20; i += 1) await nextTurn();
}
/** until(), for a test whose timers are mocked. */
async function untilTurn(done) {
  while (!done()) await nextTurn();
}

describe("slow and silent connections, leases and stops", () => {
  test("a silent connection is replaced while callers keep giving up sooner than its limit", TIMEOUT, async () => {
    // A node-redis stand-in. "HANG" was sent and gets no answer; "UNSENT" waits behind it and is
    // rejected on this side when its caller gives up, as node-redis does. "PING" and "FAIL" are answered.
    const state = { connects: 0, destroys: 0, hanging: [] };
    globalThis.marqueFakeNodeRedis = () => ({
      isReady: true,
      on() {},
      async connect() { state.connects += 1; },
      async quit() {},
      destroy() {
        state.destroys += 1;
        for (const reject of state.hanging.splice(0)) reject(new Error("Disconnects client"));
      },
      sendCommand: ([command], { abortSignal }) => new Promise((resolve, reject) => {
        if (command === "PING") resolve("PONG");
        else if (command === "FAIL") reject(new Error("ERR an answer all the same"));
        else if (command === "HANG") state.hanging.push(reject);
        else abortSignal.addEventListener("abort", () => reject(new Error("The command was aborted")), { once: true });
      }),
    });
    const file = freshPath();
    writeFileSync(`${file}.mjs`, "export const createClient = options => globalThis.marqueFakeNodeRedis(options);");
    const errors = [];
    const redis = await connectRedisClient({
      url: "redis://127.0.0.1:9", moduleSpecifier: `${file}.mjs`, commandTimeoutMs: 300, onError: code => { errors.push(code); },
    });
    const giveUp = async command => {
      const controller = new AbortController();
      const pending = assert.rejects(redis.sendCommand([command], { signal: controller.signal }), { code: "redis_command_aborted" });
      await delay(30);
      controller.abort();
      await pending;
    };

    // As long as Redis answers something, even with an error, the connection is not silent.
    await giveUp("HANG");
    for (const command of ["PING", "FAIL"]) {
      for (let i = 0; i < 12; i += 1) {
        await redis.sendCommand([command]).catch(() => {});
        await giveUp("UNSENT");
      }
    }
    assert.deepEqual([state.connects, state.destroys, errors], [1, 0, []]);

    const startedAt = performance.now();
    while (state.destroys === 0 && performance.now() - startedAt < 5_000) await giveUp("UNSENT");
    assert.deepEqual([state.connects, state.destroys, errors], [2, 1, ["redis_connection_error"]]);
    assert.ok(performance.now() - startedAt >= 200, "not before its limit");
    assert.equal(await redis.sendCommand(["PING"]), "PONG");
    await redis.close();
    delete globalThis.marqueFakeNodeRedis;
  });

  test("--enqueue-timeout-ms above 5 seconds is honoured, also while the ingress stops", TIMEOUT, async t => {
    for (const isStopping of [false, true]) {
      const redis = createFakeRedis();
      const gate = deferred();
      let isEnqueuing = false;
      redis.intercept = async (name, run) => {
        if (name === "enqueue") { isEnqueuing = true; await gate.promise; }
        return run();
      };
      const ingress = startIngress(t, redis, ["--enqueue-timeout-ms", "10000"]);
      const { url } = await ingress.ready;

      t.mock.timers.enable({ apis: ["setTimeout"] });
      try {
        let answer = null;
        const answered = postHttp(url, TOKEN_A, { key: "slow-enqueue" }).then(result => { answer = result; }, () => { answer = "cut off"; });
        await untilTurn(() => isEnqueuing);
        const stopped = isStopping ? ingress.stop() : null;
        await settleTurns();
        t.mock.timers.tick(9_000);
        await settleTurns();
        assert.equal(answer, null, "still waiting for the queue after 9 seconds");
        gate.resolve();
        await answered;
        assert.deepEqual(answer, [201, "slow-enqueue"], isStopping ? "stopping" : "serving");
        if (isStopping) assert.equal(await stopped, 0);
        assert.equal((await redis.depths())[0], 1);
      } finally {
        t.mock.timers.reset();
      }
      assert.equal(await ingress.stop(), 0);
      assert.equal(ingress.out.stderr, "");
    }
  });

  test("a batch starts no delivery that could outlast its lease, however short the lease", TIMEOUT, async () => {
    for (const [claimIdleMs, maxTotalMs, spentMs, startsSecond] of [
      [500, 100, 200, true], [500, 100, 450, false], [500, 100, 500, false], [500, 499, 100, true], [500, 499, 300, false],
      [30_000, 10_000, 19_000, true], [30_000, 10_000, 21_000, false], // the defaults
    ]) {
      const label = JSON.stringify({ claimIdleMs, maxTotalMs, spentMs });
      const redis = createFakeRedis();
      const sent = [];
      const slowFetch = async (_, { headers }) => {
        sent.push(headers["Idempotency-Key"]);
        redis.advance(spentMs);
        return new Response(null, { status: 201, headers: { "Idempotency-Key": headers["Idempotency-Key"] } });
      };
      for (const key of ["lease-key-1", "lease-key-2"]) await redis.queue().enqueue({ body: envelopeText("/pricing", key) });
      const worker = drainWorker(redis, { url: "https://collector.example/", httpOptions: { maxTotalMs, maxRetries: 0, fetch: slowFetch }, worker: { claimIdleMs } });
      const summary = await worker.drainOnce();
      assert.deepEqual([summary.delivered, sent.length], startsSecond ? [2, 2] : [1, 1], label);
      if (startsSecond) continue;
      assert.equal(summary.results[1].reason, "lease_expired", label);
      assert.deepEqual(await redis.depths(), [1, 1, 0], label);
      redis.advance(claimIdleMs);
      assert.equal((await worker.drainOnce()).delivered, 1, `${label}: a later claim delivers it`);
      assert.deepEqual([sent, await redis.depths()], [["lease-key-1", "lease-key-2"], [0, 0, 0]], label);
    }
  });

  test("--once exits 4 after a queue error, also when a stop request arrives before the batch ends", TIMEOUT, async t => {
    for (const [claimError, exitCode] of [["WRONGTYPE canary-redis-detail", 4], [null, 0]]) {
      const redis = createFakeRedis();
      const reading = deferred();
      redis.intercept = async (name, run) => {
        if (name === "claim" && claimError !== null) throw new Error(claimError);
        if (name === "XREADGROUP") { reading.resolve(); return never(); }
        return run();
      };
      const worker = startWorker(t, redis, "http://127.0.0.1:9/", ["--once"]);
      await reading.promise; // the claim is over, and the batch is not
      assert.equal(await worker.stop(), exitCode);
      const problems = worker.out.stderr.split("\n").slice(0, -1).map(line => JSON.parse(line));
      assert.deepEqual(problems, claimError === null ? [] : [{ event: "queue_error", operation: "claim", reason: "queue_misconfigured" }]);
    }
  });

  test("Retry-After can lengthen the backoff, but not shorten it", TIMEOUT, async () => {
    for (const [retryAfter, delayMs] of [["0", 1_000], ["Tue, 01 Dec 2020 09:00:00 GMT", 1_000], ["7", 7_000], ["9999999", 60_000], [null, 1_000]]) {
      const redis = createFakeRedis();
      const busy = async () => new Response(null, { status: 503, headers: retryAfter === null ? {} : { "Retry-After": retryAfter } });
      await createQueueSink({ queue: redis.queue() })(event());
      const { results } = await drainWorker(redis, { url: "https://collector.example/", httpOptions: { maxRetries: 0, fetch: busy } }).drainOnce();
      assert.deepEqual([results[0].action, results[0].delayMs], ["retry", delayMs], String(retryAfter));
    }
  });

  test("none of these programs wrote a secret to stderr either", () => assertNoSecrets(allStderr, ["slow-enqueue"]));
});

// --- 4. Partial batches on Lambda ----------------------------------------------------------

describe("a Lambda function for SQS batches, built on deliverBatch", () => {
  const record = (messageId, body, receiveCount = 1) => ({ messageId, body, attributes: { ApproximateReceiveCount: String(receiveCount) } });

  /** The handler from analytics/QUEUE.md: whatever is not finished goes back to SQS. */
  async function handleBatch({ Records }, deliverer, options) {
    const messages = Records.map(({ messageId, body, attributes }) => ({ id: messageId, body, deliveryCount: Number(attributes.ApproximateReceiveCount) }));
    const { failedIds } = await deliverer.deliverBatch(messages, options);
    return { batchItemFailures: failedIds.map(itemIdentifier => ({ itemIdentifier })) };
  }
  const failures = (...ids) => ({ batchItemFailures: ids.map(itemIdentifier => ({ itemIdentifier })) });

  /** A collector that is busy or refuses the token for some pages, and one deliverer in front of it. */
  async function setUp(t, options) {
    const collector = await startCollector(t);
    const front = await startFront(t, collector.url);
    front.decide = ({ event: { page } }) => ({ "/busy": [503, { "Retry-After": "7" }], "/down": [503], "/denied": [401] })[page] ?? "forward";
    const sink = createHttpSink({ url: front.url, token: TOKEN_B, allowLoopbackHttp: true, maxRetries: 0 });
    return { collector, front, deliverer: createQueueDeliverer({ sink, maxDeliveries: null, ...options }) };
  }
  const mixed = [
    record("ok-1", envelopeText("/pricing", "lambda-ok-1")),
    record("busy", envelopeText("/busy", "lambda-busy")),
    record("down", envelopeText("/down", "lambda-down"), 3),
    record("denied", envelopeText("/denied", "lambda-denied")),
    record("poison", "{not json"),
    record("ok-2", envelopeText("/guides/migration", "lambda-ok-2")),
  ];

  test("a mixed batch reports exactly the records that are not finished", TIMEOUT, async t => {
    const { collector, deliverer } = await setUp(t);
    const [retries, defers] = [[], []];
    const hooks = {
      onRetry: ({ id }, { delayMs, retryAfterMs, status }) => { retries.push([id, status, delayMs, retryAfterMs]); },
      onDefer: ({ id }, { reason, status }) => { defers.push([id, reason, status]); },
    };
    // Without onDeadLetter the poison record stays, for the queue's RedrivePolicy to move.
    assert.deepEqual(await handleBatch({ Records: mixed }, deliverer, hooks), failures("busy", "down", "denied", "poison"));
    assert.deepEqual(retries, [["busy", 503, 7_000, 7_000], ["down", 503, 4_000, null]]);
    assert.deepEqual(defers, [["denied", "auth_failed", 401]]);
    assert.deepEqual(collector.keys(), ["lambda-ok-1", "lambda-ok-2"]);

    // SQS redelivers a finished record now and then. It is counted once.
    assert.deepEqual(await handleBatch({ Records: [mixed[0]] }, deliverer), failures());
    assert.deepEqual([collector.outcomes().at(-1), collector.events().length], ["duplicate", 2]);
  });

  test("a poison record is finished only once its dead letter is confirmed", TIMEOUT, async t => {
    const { deliverer } = await setUp(t);
    const batch = { Records: [record("poison", "{not json"), mixed[0]] };
    for (const answer of NOT_CONFIRMED) {
      assert.deepEqual(await handleBatch(batch, deliverer, { onDeadLetter: async () => answer }), failures("poison"), JSON.stringify(answer));
    }
    assert.deepEqual(await handleBatch(batch, deliverer, { onDeadLetter: async () => { throw new Error("canary"); } }), failures("poison"));

    const dead = [];
    const onDeadLetter = async (message, _, info) => { dead.push([message.body, info.reason, info.poison, info.originalId]); return { ok: true }; };
    assert.deepEqual(await handleBatch(batch, deliverer, { onDeadLetter }), failures());
    assert.deepEqual(dead, [["{not json", "invalid_json", true, "poison"]]);
  });

  test("parseBody unwraps SNS notifications", TIMEOUT, async t => {
    const { collector, deliverer } = await setUp(t);
    const notification = Message => JSON.stringify({ Type: "Notification", MessageId: "sns-1", TopicArn: "arn:aws:sns:us-east-1:123456789012:t", Message });
    const parseBody = body => {
      const { Type, Message } = JSON.parse(body);
      return Type === "Notification" ? Message : { ok: false, reason: "not_a_notification" };
    };
    const dead = [];
    const Records = [
      record("wrapped", notification(envelopeText("/pricing", "lambda-sns-1"))),
      record("inner", notification("{not json")),
      record("other", JSON.stringify({ Type: "SubscriptionConfirmation" })),
      record("raw", "{not json"),
    ];
    const onDeadLetter = async (_, { id, reason }) => { dead.push([id, reason]); return { ok: true }; };
    assert.deepEqual(await handleBatch({ Records }, deliverer, { parseBody }), failures("inner", "other", "raw"));
    assert.deepEqual(await handleBatch({ Records }, deliverer, { parseBody, onDeadLetter }), failures());
    assert.deepEqual(dead, [["inner", "invalid_json"], ["other", "not_a_notification"], ["raw", "invalid_payload"]]);
    assert.deepEqual(collector.keys(), ["lambda-sns-1"]);
  });

  test("an abort in the middle of a batch finishes the record in flight and returns the rest", TIMEOUT, async t => {
    const { collector, front, deliverer } = await setUp(t);
    const controller = new AbortController();
    front.beforeReply = ({ key }) => { if (key === "lambda-n-2") controller.abort(); }; // stored, but not answered yet
    const Records = [1, 2, 3, 4].map(n => record(`n${n}`, envelopeText("/pricing", `lambda-n-${n}`)));
    const retried = [];
    const options = { signal: controller.signal, concurrency: 1, onRetry: ({ id }) => { retried.push(id); } };
    assert.deepEqual(await handleBatch({ Records }, deliverer, options), failures("n3", "n4"));
    assert.deepEqual([collector.keys(), front.seen.length, retried], [["lambda-n-1", "lambda-n-2"], 2, []]);

    assert.deepEqual(await handleBatch({ Records: Records.slice(2) }, deliverer), failures());
    assert.deepEqual(collector.keys(), [1, 2, 3, 4].map(n => `lambda-n-${n}`));
  });
});
