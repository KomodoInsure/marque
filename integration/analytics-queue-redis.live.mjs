// The durable analytics queue on a real Redis or Valkey, with the real node-redis, ingress, worker
// and reference collector. Opt-in: `npm test` does not find this file, because its name does not
// end in .test.mjs. It needs a server binary and an installed `redis` package:
//
//   MARQUE_REDIS_BIN=redis-server MARQUE_NODE_REDIS_MODULE=/path/to/node_modules/redis \
//     node --test integration/analytics-queue-redis.live.mjs
//
// MARQUE_REDIS_BIN (default "redis-server") can also be a valkey-server.
// MARQUE_NODE_REDIS_MODULE (default "redis") is where node-redis is.
//
// Every server is started here, on a free loopback port with its files in a temp directory, and
// both are removed at the end. No other Redis is contacted.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createHttpSink } from "../analytics/http.mjs";
import { createQueueEnvelope, createQueueSink, serializeQueueEnvelope } from "../analytics/queue.mjs";
import { createRedisQueue, REDIS_QUEUE_DEFAULTS } from "../analytics/redis.mjs";
import { createEvent } from "../analytics/schema.mjs";
import { aggregateStream } from "../cli/report.mjs";
import { createCollectorServer } from "../examples/analytics-collector/collector.mjs";
import { runIngress } from "../examples/analytics-queue/ingress.mjs";
import { connectRedisClient } from "../examples/analytics-queue/redis-client.mjs";
import { createDrainWorker, runWorker } from "../examples/analytics-queue/worker.mjs";

const REDIS_BIN = process.env.MARQUE_REDIS_BIN || "redis-server";
const REDIS_MODULE = process.env.MARQUE_NODE_REDIS_MODULE || "redis";
const CLIENT_ENV = { MARQUE_NODE_REDIS_MODULE: REDIS_MODULE };

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EXAMPLE = join(ROOT, "examples", "analytics-queue");
const TIMEOUT = { timeout: 90_000 };
const TOKEN_A = "live-ingress-token-a-4f1d"; // site to ingress
const TOKEN_B = "live-collector-token-b-93ce"; // worker to collector

// --- Cleanup -----------------------------------------------------------------------

const TMP = mkdtempSync(join(tmpdir(), "marque-live-"));
let paths = 0;
const freshPath = () => join(TMP, `p${++paths}`);
/** Each running child process, with the promise of its exit. */
const children = new Map();

/** Also runs when a test run is interrupted, so that no server or file outlives it. */
function cleanUp() {
  for (const child of children.keys()) child.kill("SIGKILL");
  rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
}
process.on("exit", cleanUp);
for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(name, () => process.exit(code));

/** A child process that cannot outlive this one. `exited` resolves to its code and signal. */
function startChild(command, args, options) {
  const child = spawn(command, args, options);
  const exited = new Promise(resolve => {
    child.once("error", error => { children.delete(child); resolve({ code: null, signal: null, error: error.code }); });
    child.once("close", (code, signal) => { children.delete(child); resolve({ code, signal }); });
  });
  children.set(child, exited);
  return { child, exited };
}

// --- Broker ------------------------------------------------------------------------

async function freePort() {
  const server = createTcpServer();
  await new Promise((resolve, reject) => { server.once("error", reject).listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  await new Promise(resolve => { server.close(resolve); });
  return port;
}

/** Whether the server on `port` answers PING: not while it still loads its append-only file. */
function answersPing(port) {
  return new Promise(resolve => {
    const socket = connect(port, "127.0.0.1", () => socket.write("PING\r\n"));
    const finish = result => { socket.destroy(); resolve(result); };
    socket.once("data", data => finish(data.toString().startsWith("+PONG")));
    socket.once("error", () => finish(false));
    socket.setTimeout(1_000, () => finish(false));
  });
}

/** A disposable server. start() after stop() uses the same port and data directory. */
async function createBroker() {
  const dir = mkdtempSync(join(TMP, "broker-"));
  const port = await freePort();
  let running = null;
  const broker = {
    port,
    url: `redis://127.0.0.1:${port}`,
    async start() {
      assert.equal(running, null, "the broker is already running");
      const args = [
        "--bind", "127.0.0.1", "--port", String(port), "--dir", dir, "--appendonly", "yes", "--appendfsync", "always", "--save", "",
        "--maxmemory", "128mb", "--maxmemory-policy", "noeviction",
      ];
      const { child, exited } = startChild(REDIS_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
      let log = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-4_000); });
      let failure = null;
      exited.then(result => { failure = result; });
      const deadline = Date.now() + 15_000;
      while (!(await answersPing(port))) {
        if (failure !== null) throw new Error(`${REDIS_BIN} did not start (${failure.error ?? failure.code ?? failure.signal}); set MARQUE_REDIS_BIN\n${log}`);
        if (Date.now() > deadline) throw new Error(`${REDIS_BIN} did not answer in time\n${log}`);
        await delay(25);
      }
      running = { child, exited };
      return broker;
    },
    /** "SHUTDOWN" asks over the protocol. Anything else is a signal. */
    async stop(how = "SIGTERM") {
      if (running === null) return;
      const { child, exited } = running;
      running = null;
      if (how === "SHUTDOWN") {
        const socket = connect(port, "127.0.0.1", () => socket.write("SHUTDOWN\r\n"));
        socket.on("error", () => {});
        await exited;
        socket.destroy();
      } else {
        child.kill(how);
        await exited;
      }
    },
  };
  return broker;
}

let shared;
before(async () => { shared = await (await createBroker()).start(); });
after(async () => {
  await shared?.stop();
  const exits = [...children.values()]; // some are left only when a test failed
  cleanUp();
  await Promise.all(exits);
  assert.equal(children.size, 0, "no process is left");
  assert.equal(existsSync(TMP), false, "no file is left");
});

/** A broker of the test's own, to stop and start. */
async function ownBroker(t) {
  const broker = await (await createBroker()).start();
  t.after(() => broker.stop("SIGKILL"));
  return broker;
}

// --- Queue -------------------------------------------------------------------------

let streams = 0;
const freshStream = () => `{marque-live-${++streams}}:events`;

/** Open connections to one stream. Each worker needs its own, because its reads block. */
async function openStream(t, broker = shared, stream = freshStream()) {
  const connectClient = async () => {
    const redis = await connectRedisClient({ url: broker.url, env: CLIENT_ENV });
    t.after(() => redis.close());
    return redis;
  };
  const { sendCommand } = await connectClient();
  const queue = options => createRedisQueue({ sendCommand, stream, ...options });
  await queue().init();
  return {
    stream,
    queue,
    send: sendCommand,
    produce: createQueueSink({ queue: queue() }),
    /** The driver for one worker, on a connection of its own. */
    async consumer(name, options) {
      const redis = await connectClient();
      return createRedisQueue({ sendCommand: redis.sendCommand, stream, consumer: name, ...options });
    },
    async depths() {
      const { streamLength, pendingCount, deadLetterLength } = await queue().inspect();
      return { streamLength, pendingCount, deadLetterLength };
    },
    /** Who holds each pending entry, and how often it was delivered. */
    async holders() {
      const rows = await sendCommand(["XPENDING", stream, REDIS_QUEUE_DEFAULTS.group, "-", "+", "100"]);
      return rows.map(([id, consumer, , deliveries]) => ({ id, consumer, deliveryCount: Number(deliveries) }));
    },
    /** Dead letters as objects, with their entry `id`. */
    async deadLetters() {
      const rows = await sendCommand(["XRANGE", `${stream}:dlq`, "-", "+"]);
      return rows.map(([id, list]) => ({
        id, ...Object.fromEntries(Array.from({ length: list.length / 2 }, (_, i) => [list[i * 2], list[i * 2 + 1]])),
      }));
    },
  };
}
const EMPTY = { streamLength: 0, pendingCount: 0, deadLetterLength: 0 };

// --- Collector ---------------------------------------------------------------------

/** The real reference collector on real files, with what it stored. */
async function startCollector(t, options = {}) {
  const logs = [];
  const dataDir = options.dataDir ?? freshPath();
  const collector = createCollectorServer({ token: TOKEN_B, port: 0, onLog: entry => { logs.push(entry); }, ...options, dataDir });
  const { url, port } = await collector.listen();
  t.after(() => collector.close());
  const lines = path => readFileSync(path, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line));
  return {
    url,
    port,
    dataDir,
    close: () => collector.close(),
    outcomes: () => logs.map(entry => entry.outcome),
    events: () => lines(collector.eventsPath),
    keys: () => lines(collector.journalPath).map(record => record.k),
    report: () => aggregateStream(createReadStream(collector.eventsPath), { environment: "all" }),
  };
}

/**
 * A loopback proxy that records each attempt. `front.decide` picks a step for each: "forward",
 * "strip-key" (forward, but drop the ACK's key) or [status, headers]. `front.beforeReply` runs
 * once the collector has answered, so the event is then stored but not acknowledged.
 */
async function startFront(t, target) {
  const front = { seen: [], decide: () => "forward", beforeReply: () => {} };
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const key = req.headers["idempotency-key"];
      const entry = { key, attempt: front.seen.filter(other => other.key === key).length + 1, at: Date.now(), status: null };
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
      await front.beforeReply(entry);
      const ackKey = step === "strip-key" ? null : upstream.headers.get("idempotency-key");
      return void res.writeHead(upstream.status, ackKey === null ? {} : { "Idempotency-Key": ackKey }).end(text);
    } catch {
      return void req.socket.destroy(); // the client went away, or the collector is down
    }
  });
  await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  front.url = `http://127.0.0.1:${server.address().port}/v1/events`;
  front.attempts = key => front.seen.filter(entry => entry.key === key);
  return front;
}

// --- Events, workers and programs ----------------------------------------------------

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

/** Wait for `done()`. The test's own timeout is the limit. */
async function until(done) {
  while (!(await done())) await delay(10);
}

const event = (page = "/pricing") => createEvent({
  ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "vercel", page, reader: "Claude-User", result: "compact", reason: "optimized",
  htmlBytesBefore: 1000, htmlBytesAfter: 400,
});
const envelopeText = (page, idempotencyKey) => serializeQueueEnvelope(createQueueEnvelope(event(page), { idempotencyKey }));

/** Enqueue `count` events and return their keys. */
async function enqueueEvents({ produce }, count, page) {
  const results = await Promise.all(Array.from({ length: count }, () => produce(event(page))));
  assert.ok(results.every(result => result.ok), "every event was accepted");
  return results.map(result => result.idempotencyKey);
}

const FAST_RETRIES = { waitTimeMs: 100, claimIntervalMs: 100, defaultRetryDelayMs: 50, maxRetryDelayMs: 50, deferDelayMs: 50 };

/** The example's worker with short waits. It is stopped at the end of the test. */
function drainWorker(t, queue, { url, token = TOKEN_B, http, worker, ...options }) {
  const drain = createDrainWorker({
    queue, url, token, allowLoopbackHttp: true, httpOptions: { maxRetries: 0, ...http }, workerOptions: { ...FAST_RETRIES, ...worker }, ...options,
  });
  t.after(() => drain.stop({ timeoutMs: 2_000 }));
  return drain;
}

/** Run runIngress() or runWorker() in this process until stop(). */
function startProgram(t, run, argv, env) {
  const controller = new AbortController();
  const { promise: started, resolve: onReady } = deferred();
  const out = { stdout: "", stderr: "" };
  const done = run(argv, {
    env: { ...CLIENT_ENV, ...env },
    onReady,
    signal: controller.signal,
    stdout: { write: text => { out.stdout += text; } },
    stderr: { write: text => { out.stderr += text; } },
  });
  const stop = () => { controller.abort(); return done; };
  t.after(stop);
  const exitedEarly = done.then(code => { throw new Error(`exited with ${code}: ${out.stderr}`); });
  return { out, stop, ready: Promise.race([started, exitedEarly]) };
}

/** Run ingress.mjs or worker.mjs as its own process. `ready` resolves to what `pattern` captured. */
function spawnProgram(file, argv, env, pattern) {
  const { child, exited } = startChild(process.execPath, [join(EXAMPLE, file), ...argv], {
    env: { ...process.env, ...CLIENT_ENV, ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  const out = { stdout: "", stderr: "" };
  child.stderr.on("data", chunk => { out.stderr += chunk; });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on("data", chunk => {
      out.stdout += chunk;
      const found = pattern.exec(out.stdout);
      if (found) resolve(found[1]);
    });
    exited.then(() => reject(new Error(`${file} exited early: ${out.stderr}`)));
  });
  ready.catch(() => {}); // a test that stops the process early need not wait for it
  return { out, ready, exited, kill: signal => { child.kill(signal); return exited; } };
}

/** One authenticated POST, resolved to its status and the key it echoes. */
async function post(url, token, key, body = event()) {
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  });
  await response.text();
  return [response.status, response.headers.get("idempotency-key")];
}

/** The site's sink, as an Edge function configures it. */
const edgeSink = (url, options) => createHttpSink({ url, token: TOKEN_A, allowLoopbackHttp: true, ...options });

function assertNoSecrets(text, broker) {
  for (const secret of [TOKEN_A, TOKEN_B, "127.0.0.1", "redis:", "http:", String(broker.port), TMP]) assert.ok(!text.includes(secret), `found ${secret} in ${text}`);
}

// --- 1. Broker restarts ----------------------------------------------------------------

test("accepted events survive a broker restart, from the sink and through the ingress", TIMEOUT, async t => {
  const broker = await ownBroker(t);
  const collector = await startCollector(t);
  const stream = freshStream();
  const queue = await openStream(t, broker, stream);
  const expected = [];

  for (const how of ["SIGTERM", "SHUTDOWN", "SIGKILL"]) { // with appendfsync always, even a kill loses nothing here
    const keys = await enqueueEvents(queue, 5);
    const ingress = startProgram(t, runIngress, ["--port", "0", "--stream", stream], { MARQUE_INGRESS_TOKEN: TOKEN_A, MARQUE_QUEUE_REDIS_URL: broker.url });
    const { url } = await ingress.ready;
    for (let i = 0; i < 5; i += 1) {
      const { ok, idempotencyKey } = await edgeSink(url)(event("/guides/migration"));
      assert.equal(ok, true);
      keys.push(idempotencyKey);
    }
    assert.equal(await ingress.stop(), 0);
    // Two of them were already handed to a worker that never finished.
    const crashed = await queue.consumer("crashed");
    assert.equal((await crashed.receive({ maxMessages: 2, waitTimeMs: 0 })).length, 2);

    await broker.stop(how);
    assert.equal((await queue.produce(event())).ok, false, "nothing is accepted while the broker is down");
    await broker.start();

    const worker = startProgram(t, runWorker, [
      "--stream", stream, "--allow-loopback-http", "--http-max-total-ms", "900", "--claim-idle-ms", "1000", "--claim-interval-ms", "100", "--wait-time-ms", "100",
    ], { MARQUE_ANALYTICS_URL: collector.url, MARQUE_ANALYTICS_TOKEN: TOKEN_B, MARQUE_QUEUE_REDIS_URL: broker.url });
    await worker.ready;
    await until(async () => (await queue.depths().catch(() => ({}))).streamLength === 0);
    assert.equal(await worker.stop(), 0, how);
    assert.deepEqual(await queue.depths(), EMPTY, how);
    expected.push(...keys);
    assert.deepEqual(collector.keys().sort(), [...expected].sort(), `${how}: every accepted event, once`);
  }
  assert.equal(collector.events().length, 30);
  const { totals, byPage } = await collector.report();
  assert.deepEqual([totals.requests, byPage.map(row => row.compact)], [30, [15, 15]]);
});

// --- 2. Collector outage and lost ACKs ---------------------------------------------------

test("a collector outage only delays events", TIMEOUT, async t => {
  const queue = await openStream(t);
  const down = await startCollector(t);
  await down.close();
  const keys = await enqueueEvents(queue, 5);
  const worker = drainWorker(t, await queue.consumer("w1"), { url: down.url, worker: { maxDeliveries: null } });
  worker.start();
  await until(() => worker.stats().retried >= 10);
  assert.deepEqual(await queue.depths(), { streamLength: 5, pendingCount: 5, deadLetterLength: 0 });

  const back = await startCollector(t, { port: down.port, dataDir: down.dataDir });
  await until(async () => (await queue.depths()).streamLength === 0);
  assert.deepEqual(await worker.stop(), { ok: true });
  assert.deepEqual([back.keys().sort(), await queue.depths(), worker.stats().delivered], [keys.sort(), EMPTY, 5]);
  assert.equal((await back.report()).totals.requests, 5);
});

test("a worker killed after the collector stored the event, but before its XACK, counts it once", TIMEOUT, async t => {
  const queue = await openStream(t);
  const collector = await startCollector(t);
  const front = await startFront(t, collector.url);
  const [key] = await enqueueEvents(queue, 1);

  const stored = deferred();
  front.beforeReply = () => { stored.resolve(); return new Promise(() => {}); };
  const victim = spawnProgram("worker.mjs", ["--stream", queue.stream, "--consumer", "victim", "--allow-loopback-http"], {
    MARQUE_ANALYTICS_URL: front.url, MARQUE_ANALYTICS_TOKEN: TOKEN_B, MARQUE_QUEUE_REDIS_URL: shared.url,
  }, /(started)/);
  await stored.promise;
  assert.deepEqual(await victim.kill("SIGKILL"), { code: null, signal: "SIGKILL" });
  assert.deepEqual([collector.keys(), await queue.depths()], [[key], { streamLength: 1, pendingCount: 1, deadLetterLength: 0 }]);
  assert.deepEqual((await queue.holders()).map(({ consumer, deliveryCount }) => [consumer, deliveryCount]), [["victim", 1]]);

  front.beforeReply = () => {};
  const next = drainWorker(t, await queue.consumer("next"), { url: front.url, http: { maxTotalMs: 400 }, worker: { claimIdleMs: 500 } });
  next.start();
  await until(async () => (await queue.depths()).streamLength === 0);
  await next.stop();
  assert.equal(next.stats().reclaimed, 1);
  assert.deepEqual(front.seen.map(entry => [entry.key, entry.status]), [[key, 201], [key, 200]]);
  assert.deepEqual([collector.outcomes(), collector.keys(), collector.events()], [["created", "duplicate"], [key], [event()]]);
  assert.deepEqual(await queue.depths(), EMPTY);
});

// --- 3. Stale leases -----------------------------------------------------------------------

for (const [label, nextName] of [["another name", "worker-b"], ["the same name", "worker-a"]]) {
  test(`a stalled consumer can settle nothing once a consumer with ${label} has claimed the event`, TIMEOUT, async t => {
    const leaseMs = 150;
    const lost = { ok: false, reason: "queue_lease_lost", retryable: false };
    const queue = await openStream(t);
    await enqueueEvents(queue, 1);
    const [a, b] = [await queue.consumer("worker-a"), await queue.consumer(nextName)];
    const [stale] = await a.receive({ waitTimeMs: 0 });
    assert.equal(stale.deliveryCount, 1);
    assert.deepEqual(await b.claimPending({ minIdleMs: 60_000 }), [], "the lease still holds");
    await delay(leaseMs + 20);
    const [current] = await b.claimPending({ minIdleMs: leaseMs });
    assert.deepEqual([current.id, current.deliveryCount, current.body], [stale.id, 2, stale.body]);

    const held = [{ id: current.id, consumer: nextName, deliveryCount: 2 }];
    const info = { reason: "client_error", poison: true };
    for (const settle of [() => a.ack(stale), () => a.nack(stale, { delayMs: 0 }), () => a.deadLetter(stale, info)]) {
      assert.deepEqual(await settle(), lost);
      assert.deepEqual([await queue.holders(), await queue.depths()], [held, { streamLength: 1, pendingCount: 1, deadLetterLength: 0 }]);
    }
    const attempts = Array.from({ length: 30 }, (_, i) => [() => a.ack(stale), () => a.nack(stale), () => a.deadLetter(stale, info)][i % 3]());
    const [results, acked] = await Promise.all([Promise.all(attempts), b.ack(current)]); // racing the ACK of the real holder
    assert.deepEqual(acked, { ok: true, ackedCount: 1 });
    // After that ACK, a stale one finds nothing left to acknowledge, which is harmless.
    for (const result of results) assert.ok(result.reason === "queue_lease_lost" || result.ackedCount === 0, JSON.stringify(result));
    assert.deepEqual(await queue.depths(), EMPTY);
  });
}

// --- 4. Retries ------------------------------------------------------------------------------

test("a delayed retry neither spins nor blocks new events", TIMEOUT, async t => {
  const retryDelayMs = 1_500;
  const queue = await openStream(t);
  const collector = await startCollector(t);
  const front = await startFront(t, collector.url);
  front.decide = ({ event: { page }, attempt }) => (page === "/flaky" && attempt === 1 ? [503] : "forward");
  const deliveries = [];
  const worker = drainWorker(t, await queue.consumer("w1"), {
    url: front.url,
    worker: { defaultRetryDelayMs: retryDelayMs, maxRetryDelayMs: retryDelayMs, onDelivery: ({ idempotencyKey, deliveryCount, action }) => { deliveries.push([idempotencyKey, deliveryCount, action]); } },
  });
  worker.start();
  const [flaky] = await enqueueEvents(queue, 1, "/flaky");
  await until(() => worker.stats().retried === 1);

  const healthy = await enqueueEvents(queue, 5);
  await until(async () => (await queue.depths()).streamLength === 1);
  const holders = await queue.holders();
  assert.ok(Date.now() < front.attempts(flaky)[0].at + retryDelayMs, "the healthy events did not wait for the retry");
  assert.deepEqual([holders.map(holder => holder.deliveryCount), front.attempts(flaky).length], [[1], 1], "not touched before it is due");
  assert.deepEqual(collector.keys().sort(), healthy.sort());

  await until(async () => (await queue.depths()).streamLength === 0);
  await worker.stop();
  const [first, second, ...more] = front.attempts(flaky);
  assert.deepEqual([first.status, second.status, more], [503, 201, []]);
  assert.ok(second.at - first.at >= retryDelayMs - 20, `retried after ${second.at - first.at} ms`);
  assert.deepEqual(deliveries.filter(([key]) => key === flaky), [[flaky, 1, "retry"], [flaky, 2, "ack"]]);
  assert.deepEqual([collector.events().length, await queue.depths()], [6, EMPTY]);
});

// --- 5. Parallel consumers ---------------------------------------------------------------------

test("three workers in one group share thirty events without a repeat or a loss", TIMEOUT, async t => {
  const queue = await openStream(t);
  const collector = await startCollector(t);
  const front = await startFront(t, collector.url);
  const keys = await enqueueEvents(queue, 30);

  const allBusy = deferred(); // each worker delivers one at a time, so three requests at once are three workers
  front.decide = async () => {
    if (front.seen.length === 3) allBusy.resolve();
    await allBusy.promise;
    return "forward";
  };
  const workers = [];
  for (const name of ["w1", "w2", "w3"]) workers.push(drainWorker(t, await queue.consumer(name), { url: front.url, worker: { batchSize: 3 } }));
  for (const worker of workers) worker.start();
  await until(async () => (await queue.depths()).streamLength === 0);
  await Promise.all(workers.map(worker => worker.stop()));

  const delivered = workers.map(worker => worker.stats().delivered);
  assert.ok(delivered.every(count => count >= 1), `each worker took part: ${delivered}`);
  assert.equal(delivered.reduce((sum, count) => sum + count), 30);
  assert.deepEqual(collector.outcomes(), keys.map(() => "created"), "no event was sent twice");
  assert.deepEqual([collector.keys().sort(), await queue.depths()], [keys.sort(), EMPTY]);
});

// --- 6. Capacity -----------------------------------------------------------------------------------

test("a full stream refuses new events, trims none, and takes more after an ACK", TIMEOUT, async t => {
  const queue = await openStream(t);
  const collector = await startCollector(t);
  const capped = [queue.queue({ maxLen: 6 }), await queue.consumer("producer", { maxLen: 6 })];
  let accepted = 0;
  let [delivered, deadLettered] = [0, 0];
  const enqueue = async (producer, key, body = envelopeText("/pricing", key)) => {
    const result = await producer.enqueue({ body });
    if (result.ok) accepted += 1;
    return { ...result, body };
  };
  const assertConserved = async label => {
    const { streamLength, pendingCount, deadLetterLength } = await queue.depths();
    const queued = streamLength - pendingCount;
    assert.equal(deadLetterLength, deadLettered, label);
    assert.equal(accepted, delivered + pendingCount + queued + deadLettered, `${label}: ${JSON.stringify({ accepted, delivered, pendingCount, queued, deadLettered })}`);
  };

  const consumer = await queue.consumer("holder");
  await enqueue(capped[0], "capacity-held");
  const [held] = await consumer.receive({ waitTimeMs: 0 });
  const results = await Promise.all(Array.from({ length: 40 }, (_, i) => enqueue(capped[i % 2], `capacity-${i}`)));
  const stored = results.filter(result => result.ok);
  assert.deepEqual([accepted, stored.length], [6, 5], "six in all, with the one being delivered");
  for (const { ok, reason } of results) assert.ok(ok || reason === "queue_overloaded", reason);
  assert.deepEqual(await queue.depths(), { streamLength: 6, pendingCount: 1, deadLetterLength: 0 });
  await assertConserved("full");
  const entries = await queue.send(["XRANGE", queue.stream, "-", "+"]);
  assert.deepEqual(entries.map(([id]) => id).sort(), [held.id, ...stored.map(result => result.messageId)].sort(), "every confirmed event is still there");

  assert.deepEqual(await consumer.ack(held), { ok: true, ackedCount: 1 });
  delivered += 1;
  assert.equal((await enqueue(capped[1], "capacity-after")).ok, true, "one ACK makes room for one event");
  assert.equal((await enqueue(capped[0], "capacity-refused")).reason, "queue_overloaded");
  await assertConserved("after the ACK");

  const [bad] = await consumer.receive({ maxMessages: 1, waitTimeMs: 0 });
  assert.equal((await consumer.deadLetter(bad, { reason: "client_error", poison: true })).ok, true);
  deadLettered += 1;
  await assertConserved("after a dead letter");

  const worker = drainWorker(t, await queue.consumer("w1"), { url: collector.url });
  delivered += (await worker.drainOnce()).delivered;
  await assertConserved("drained");
  assert.deepEqual([accepted, delivered, deadLettered, collector.events().length], [7, 6, 1, 5]);
});

// --- 7. Dead letters ----------------------------------------------------------------------------------

/** The replay program from the example's README, exactly as printed there. */
const REPLAY = /node --input-type=module - "\$DLQ_ID" <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(readFileSync(join(EXAMPLE, "README.md"), "utf8"))[1];

async function replay(id) {
  const { child, exited } = startChild(process.execPath, ["--input-type=module", "-", id], {
    cwd: ROOT, env: { ...process.env, ...CLIENT_ENV, MARQUE_QUEUE_REDIS_URL: shared.url }, stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += chunk; });
  child.stdin.end(REPLAY);
  return { code: (await exited).code, output };
}

test("bad and exhausted events are dead-lettered with their reason, and an exhausted one can be replayed", TIMEOUT, async t => {
  const queue = await openStream(t, shared, REDIS_QUEUE_DEFAULTS.stream); // the README's replay uses the default stream
  const collector = await startCollector(t);
  const front = await startFront(t, collector.url);
  let isDown = true;
  front.decide = ({ event: { page } }) => (page === "/refused" ? [400] : page === "/down" && isDown ? [503] : "forward");
  const invalid = JSON.parse(envelopeText("/pricing", "live-invalid"));
  invalid.event.page = "https://not-a-page.example/";
  const bodies = ["{not json", JSON.stringify(invalid), envelopeText("/refused", "live-refused"), envelopeText("/down", "live-down"), envelopeText("/pricing", "live-good")];
  for (const body of bodies) assert.equal((await queue.queue().enqueue({ body })).ok, true);

  const worker = drainWorker(t, await queue.consumer("w1"), { url: front.url, worker: { maxDeliveries: 3 } });
  worker.start();
  await until(async () => (await queue.depths()).streamLength === 0);
  await worker.stop();
  assert.deepEqual([await queue.depths(), collector.keys()], [{ streamLength: 0, pendingCount: 0, deadLetterLength: 4 }, ["live-good"]]);
  const dead = await queue.deadLetters();
  assert.deepEqual(dead.map(entry => [entry.body, entry.reason, entry.status, entry.poison, entry.exhausted, entry.deliveryCount, entry.idempotencyKey]), [
    [bodies[0], "invalid_json", "", "1", "0", "1", ""],
    [bodies[1], "invalid_event", "", "1", "0", "1", ""],
    [bodies[2], "client_error", "400", "1", "0", "1", "live-refused"],
    [bodies[3], "server_error", "503", "0", "1", "3", "live-down"],
  ]);
  for (const entry of dead) assert.deepEqual([entry.v, entry.truncated, entry.originalStream], ["1", "0", queue.stream]);
  assert.equal(front.attempts("live-down").length, 3);

  // Replay: refused for a poison entry and an unknown one, done for the exhausted one.
  for (const [id, message] of [[dead[0].id, /not safe to replay/], ["1-1", /no such dead letter/]]) {
    const { code, output } = await replay(id);
    assert.equal(code, 1);
    assert.match(output, message);
  }
  assert.deepEqual(await queue.depths(), { streamLength: 0, pendingCount: 0, deadLetterLength: 4 });
  assert.deepEqual(await replay(dead[3].id), { code: 0, output: "replayed\n" });
  assert.deepEqual(await queue.depths(), { streamLength: 1, pendingCount: 0, deadLetterLength: 3 });
  assert.deepEqual((await queue.deadLetters()).map(entry => entry.id), dead.slice(0, 3).map(entry => entry.id));

  isDown = false;
  assert.equal((await drainWorker(t, await queue.consumer("w2"), { url: front.url }).drainOnce()).delivered, 1);
  assert.deepEqual([collector.keys(), collector.events().at(-1)], [["live-good", "live-down"], event("/down")]);
  assert.deepEqual(await queue.depths(), { streamLength: 0, pendingCount: 0, deadLetterLength: 3 });
});

test("a full dead-letter stream refuses the next one, which stays in the queue", TIMEOUT, async t => {
  const queue = await openStream(t);
  for (const body of ["{first", "{second", "{third"]) await queue.queue().enqueue({ body });
  const logs = [];
  const url = "http://127.0.0.1:9/"; // never contacted: these events are unreadable
  const worker = drainWorker(t, await queue.consumer("w1", { deadLetterMaxLen: 2 }), {
    url, http: { maxTotalMs: 50 }, worker: { claimIdleMs: 400 }, onLog: entry => { logs.push([entry.event, entry.reason]); },
  });
  const first = await worker.drainOnce();
  assert.deepEqual([first.deadLettered, first.failed], [2, 1]);
  assert.deepEqual(logs.at(-1), ["settle_failed", "queue_overloaded"]);
  const kept = await queue.deadLetters();
  assert.deepEqual([kept.map(entry => entry.body), await queue.depths()], [["{first", "{second"], { streamLength: 1, pendingCount: 1, deadLetterLength: 2 }]);

  await delay(420);
  assert.equal((await worker.drainOnce()).failed, 1, "claimed again, and refused again");
  assert.deepEqual([await queue.deadLetters(), (await queue.depths()).streamLength], [kept, 1], "the older dead letters were not trimmed");

  await queue.send(["XDEL", `${queue.stream}:dlq`, kept[0].id]);
  await delay(420);
  assert.equal((await worker.drainOnce()).deadLettered, 1);
  assert.deepEqual([(await queue.deadLetters()).map(entry => entry.body), await queue.depths()], [["{second", "{third"], { ...EMPTY, deadLetterLength: 2 }]);
});

// --- 8. A wrong setup -----------------------------------------------------------------------------------

test("events wait out a wrong token and a proxy that drops the key", TIMEOUT, async t => {
  for (const [kind, reason] of [["token", "auth_failed"], ["proxy", "unconfirmed_ack"]]) {
    const queue = await openStream(t);
    const collector = await startCollector(t);
    const front = await startFront(t, collector.url);
    let token = kind === "token" ? "live-wrong-token" : TOKEN_B;
    if (kind === "proxy") front.decide = () => "strip-key";
    const keys = await enqueueEvents(queue, 3);
    const reasons = new Set();
    const worker = drainWorker(t, await queue.consumer("w1"), {
      url: front.url, token: () => token, worker: { maxDeliveries: 2 }, onLog: entry => { reasons.add(entry.reason); },
    });
    worker.start();
    await until(() => worker.stats().deferred >= 12); // beyond maxDeliveries, which counts temporary failures only
    assert.deepEqual([[...reasons], worker.stats().delivered], [[reason], 0], kind);
    assert.deepEqual(await queue.depths(), { streamLength: 3, pendingCount: 3, deadLetterLength: 0 }, kind);

    token = TOKEN_B;
    front.decide = () => "forward";
    await until(async () => (await queue.depths()).streamLength === 0);
    await worker.stop();
    assert.deepEqual([collector.keys().sort(), collector.events().length, await queue.depths()], [keys.sort(), 3, EMPTY], kind);
  }
});

// --- 9. The whole pipeline as programs ---------------------------------------------------------------------

test("ingress and worker processes ride out a broker outage and stop cleanly on SIGTERM", TIMEOUT, async t => {
  const broker = await ownBroker(t);
  const collector = await startCollector(t);
  const front = await startFront(t, collector.url);
  const queue = await openStream(t, broker);
  const ingress = spawnProgram("ingress.mjs", ["--port", "0", "--stream", queue.stream], {
    MARQUE_INGRESS_TOKEN: TOKEN_A, MARQUE_QUEUE_REDIS_URL: broker.url,
  }, /listening on (\S+)\n/);
  const worker = spawnProgram("worker.mjs", ["--stream", queue.stream, "--allow-loopback-http", "--wait-time-ms", "200"], {
    MARQUE_ANALYTICS_URL: front.url, MARQUE_ANALYTICS_TOKEN: TOKEN_B, MARQUE_QUEUE_REDIS_URL: broker.url,
  }, /(started)/);
  const [url] = await Promise.all([ingress.ready, worker.ready]);

  assert.deepEqual(await post(url, TOKEN_B, "live-cross-1"), [401, null], "the collector's token does not open the ingress");
  assert.deepEqual(await post(collector.url, TOKEN_A, "live-cross-2"), [401, null], "the site's token does not open the collector");

  const keys = [];
  const send = async options => {
    const result = await edgeSink(url, options)(event());
    assert.equal(result.reason, "ack");
    keys.push(result.idempotencyKey);
    return result;
  };
  /** Wait for the worker's ACK too: the collector has the event a moment earlier. */
  const drained = () => until(async () => (await queue.depths().catch(() => ({}))).streamLength === 0);
  for (let i = 0; i < 3; i += 1) await send();
  await drained();

  // The broker is down: a 503 without the key, which the site's sink retries until it is back.
  await broker.stop();
  assert.deepEqual(await post(url, TOKEN_A, "live-refused-1"), [503, null]);
  let waits = 0;
  const retried = await send({
    maxRetries: 5, maxTotalMs: 60_000, baseDelayMs: 1_000, sleep: async ms => { if (++waits === 1) await broker.start(); await delay(ms); },
  });
  assert.ok(retried.attempts >= 2 && waits >= 1);
  await drained();
  assert.deepEqual(collector.keys(), keys);

  // SIGTERM during a delivery: the worker waits for the answer, acknowledges, and exits 0.
  const [stored, reply] = [deferred(), deferred()];
  front.beforeReply = () => { stored.resolve(); return reply.promise; };
  await send();
  await stored.promise;
  const workerExit = worker.kill("SIGTERM");
  await delay(200);
  assert.deepEqual(await queue.depths(), { streamLength: 1, pendingCount: 1, deadLetterLength: 0 });
  reply.resolve();
  assert.deepEqual(await workerExit, { code: 0, signal: null });
  assert.match(worker.out.stdout, /stopped: received \d+, reclaimed \d+, delivered 5,/);
  assert.deepEqual(await queue.depths(), EMPTY);

  // SIGTERM during a request: the ingress stores and confirms the event, and exits 0.
  const body = JSON.stringify(event());
  const answer = new Promise((resolve, reject) => {
    const req = httpRequest(url, {
      method: "POST",
      agent: false,
      headers: {
        Authorization: `Bearer ${TOKEN_A}`, "Content-Type": "application/json", "Idempotency-Key": "live-in-flight", "Content-Length": body.length, Expect: "100-continue",
      },
    });
    req.on("continue", async () => { // the ingress is now handling this request
      ingress.kill("SIGTERM");
      await delay(200);
      req.end(body);
    });
    req.on("response", res => { res.resume(); resolve([res.statusCode, res.headers["idempotency-key"]]); });
    req.on("error", reject);
    req.flushHeaders();
  });
  assert.deepEqual(await answer, [201, "live-in-flight"]);
  keys.push("live-in-flight");
  assert.deepEqual(await ingress.exited, { code: 0, signal: null });
  assert.deepEqual(await queue.depths(), { streamLength: 1, pendingCount: 0, deadLetterLength: 0 });

  front.beforeReply = () => {};
  assert.equal((await drainWorker(t, await queue.consumer("last"), { url: front.url }).drainOnce()).delivered, 1);
  assert.deepEqual([collector.keys().sort(), await queue.depths()], [[...keys].sort(), EMPTY]);
  const { input, totals } = await collector.report();
  assert.deepEqual([input.validEvents, input.invalidLines, totals.requests, totals.compact], [6, 0, 6, 6]);

  assert.match(ingress.out.stderr, /"event":"queue_error"/);
  assert.match(ingress.out.stderr, /"event":"redis_error"/);
  for (const { stderr } of [ingress.out, worker.out]) assertNoSecrets(stderr, broker);
});
