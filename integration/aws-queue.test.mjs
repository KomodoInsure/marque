// Durable analytics on AWS, end to end and offline: the two packaged Lambdas, extracted outside the
// checkout and configured by environment variables as template.yaml does, with in-memory SQS, SNS
// and Secrets Manager between them, and either the real reference collector and the real `marque
// report`, or a stand-in for PostHog's capture endpoint.
//
// The fakes stand in for the AWS SDK that the Lambda runtime provides, and for the event source
// mapping. They follow the documented behavior that matters here: visibility timeouts, receive
// counts, redrive to dead-letter queues, partial batch responses and raw SNS delivery. They are
// not AWS: adapters/aws/README.md lists what still needs a live check.
//
// Date is a mocked clock, so visibility timeouts and token caching pass at once, and no test
// depends on how fast the machine is.
import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { buildAwsPackage } from "../adapters/aws/scripts/build.mjs";
import { parseEventLine } from "../analytics/index.mjs";
import { toPostHogEvent } from "../analytics/posthog.mjs";
import { parseQueueEnvelope } from "../analytics/queue.mjs";
import { createCollectorServer } from "../examples/analytics-collector/collector.mjs";
import { ENROLLED_PATHS, fetchOrigin, ORIGIN_URL } from "./site/origin.mjs";

const ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const COLLECTOR_URL = "https://collector.example/v1/events";
const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:marque/CANARY-collector-AbCdEf";
const TOKEN = "CANARY-token-1";
const NEW_TOKEN = "CANARY-token-2";
const POSTHOG_URL = "https://us.i.posthog.com/i/v0/e/";
const PROJECT_TOKEN = "phc_CANARY-project";
/** The consumer's variables for each AnalyticsDestination, as template.yaml sets them. */
const DESTINATIONS = {
  collector: {
    MARQUE_ANALYTICS_DESTINATION: "collector", MARQUE_ANALYTICS_COLLECTOR_URL: COLLECTOR_URL, MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN: SECRET_ARN,
    MARQUE_ANALYTICS_POSTHOG_HOST: "", MARQUE_ANALYTICS_POSTHOG_SITE_ID: "", MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN: "",
  },
  posthog: {
    MARQUE_ANALYTICS_DESTINATION: "posthog", MARQUE_ANALYTICS_COLLECTOR_URL: "", MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN: "",
    MARQUE_ANALYTICS_POSTHOG_HOST: "https://us.i.posthog.com", MARQUE_ANALYTICS_POSTHOG_SITE_ID: "site.example", MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN: SECRET_ARN,
  },
};
const VISIBILITY_MS = 180_000; // AnalyticsQueueVisibilityTimeoutSeconds
const [PRICING, GUIDE] = ENROLLED_PATHS;

let tmp;
let reader; // the extracted handler.mjs
let consumer; // the extracted consumer.mjs
let world; // the AWS account of the running test
const unhandled = [];
const onUnhandled = reason => unhandled.push(reason);

async function setUp() {
  process.on("unhandledRejection", onUnhandled);
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "marque-aws-queue-")));
  const fromCheckout = relative(ROOT, tmp);
  assert.ok(fromCheckout.startsWith("..") || isAbsolute(fromCheckout), "the temp dir is outside the checkout");
  const build = await buildAwsPackage({ quiet: true, outDir: join(tmp, "dist") });
  const load = async (zip, entry) => {
    const dir = mkdtempSync(join(tmp, "extracted-"));
    const run = spawnSync("/usr/bin/unzip", ["-q", zip, "-d", dir], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    return import(pathToFileURL(join(dir, entry)).href);
  };
  [reader, consumer] = [await load(build.zip.path, "handler.mjs"), await load(build.consumer.zip.path, "consumer.mjs")];
  provideAwsSdk();
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-21T17:51:16Z") });
}

after(async () => {
  mock.timers.reset();
  delete globalThis.marqueFakeAws;
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  await new Promise(resolve => { setImmediate(resolve); });
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
});

// --- AWS ---------------------------------------------------------------------------------

const awsError = (name, status) => Object.assign(new Error(`CANARY error text ${SECRET_ARN}`), { name, $metadata: { httpStatusCode: status } });

/** The @aws-sdk/* clients that the bundles import() at run time, backed by the current `world`. */
function provideAwsSdk() {
  const sdk = {};
  for (const [client, command, call] of [
    ["SQSClient", "SendMessageCommand", input => world.sqs.sendMessage(input)],
    ["SNSClient", "PublishCommand", input => world.sns.publish(input)],
    ["SecretsManagerClient", "GetSecretValueCommand", input => world.secrets.getSecretValue(input)],
  ]) {
    sdk[command] = class { constructor(input) { this.input = input; } };
    sdk[client] = class {
      async send(request) {
        assert.ok(request instanceof sdk[command]);
        return call(request.input);
      }
    };
  }
  globalThis.marqueFakeAws = sdk;
  const url = `data:text/javascript,export const { ${Object.keys(sdk).join(", ")} } = globalThis.marqueFakeAws;`;
  // register(), because registerHooks() is missing from Node 22.0.0. It lasts until this process exits.
  const hook = `export const resolve = async (specifier, context, next) => (/^@aws-sdk\\/client-(sqs|sns|secrets-manager)$/.test(specifier)
    ? { url: ${JSON.stringify(url)}, format: "module", shortCircuit: true } : next(specifier, context));`;
  register(`data:text/javascript,${encodeURIComponent(hook)}`);
}

class FakeSqs {
  queues = new Map();
  /** Every body that any queue ever stored. */
  bodies = [];
  /** Replaces SendMessage while set. */
  fault = null;

  create(name, { deadLetter = null, maxReceiveCount = Infinity } = {}) {
    const queue = { url: `https://sqs.us-east-1.amazonaws.com/123456789012/${name}`, messages: [], deadLetter, maxReceiveCount };
    this.queues.set(queue.url, queue);
    return queue;
  }

  async sendMessage({ QueueUrl, MessageBody }) {
    if (this.fault) return this.fault();
    const queue = this.queues.get(QueueUrl);
    if (!queue) throw awsError("QueueDoesNotExist", 400);
    return { MessageId: this.store(queue, MessageBody) };
  }

  store(queue, body) {
    const message = { messageId: `CANARY-message-${randomUUID()}`, body, receives: 0, visibleAt: Date.now(), sentAt: Date.now() };
    queue.messages.push(message);
    this.bodies.push(body);
    return message.messageId;
  }

  /** Up to 10 visible messages, as Lambda event records. A message received too often goes to the dead-letter queue instead. */
  receive(queue) {
    const records = [];
    for (const message of queue.messages.filter(({ visibleAt }) => visibleAt <= Date.now()).slice(0, 10)) {
      if (message.receives >= queue.maxReceiveCount) {
        this.remove(queue, message);
        queue.deadLetter.messages.push({ ...message, receives: 0 });
        continue;
      }
      message.receives++;
      message.visibleAt = Date.now() + VISIBILITY_MS;
      message.receiptHandle = `CANARY-receipt-${randomUUID()}`;
      records.push({
        messageId: message.messageId, receiptHandle: message.receiptHandle, body: message.body,
        attributes: { ApproximateReceiveCount: String(message.receives), SentTimestamp: String(message.sentAt) },
        eventSource: "aws:sqs", eventSourceARN: "arn:aws:sqs:us-east-1:123456789012:CANARY", awsRegion: "us-east-1",
      });
    }
    return records;
  }

  remove(queue, message) {
    queue.messages = queue.messages.filter(other => other !== message);
  }

  /** What an operator does after a fix: StartMessageMoveTask, or a copy by hand. */
  redrive(from, to) {
    for (const { body } of from.messages.splice(0)) this.store(to, body);
  }
}

class FakeSns {
  topicArn = "arn:aws:sns:us-east-1:123456789012:marque-CANARY-topic";
  subscriptions = [];
  payloads = [];

  /** A subscription with RawMessageDelivery: the queue stores the published message itself. */
  subscribe(queue, deadLetter) {
    const subscription = { queue, deadLetter, isAllowed: true };
    this.subscriptions.push(subscription);
    return subscription;
  }

  async publish({ TopicArn, Message }) {
    if (TopicArn !== this.topicArn) throw awsError("NotFound", 404);
    this.payloads.push(Message);
    for (const { queue, deadLetter, isAllowed } of this.subscriptions) world.sqs.store(isAllowed ? queue : deadLetter, Message);
    return { MessageId: `CANARY-publish-${randomUUID()}` };
  }
}

/** PostHog's capture endpoint. `accepted` holds every event it confirmed or stored, repeats included. */
class FakePostHog {
  accepted = [];
  requests = 0;
  /** Replaces the answer while set. It gets a function that stores the event and confirms it. */
  gateway = null;

  receive({ body }) {
    this.requests++;
    const { api_key: token, ...event } = JSON.parse(body);
    const confirm = () => {
      if (token !== PROJECT_TOKEN) return Response.json({ type: "authentication_error", detail: "CANARY" }, { status: 401 });
      this.accepted.push(event);
      return Response.json({ status: "Ok" });
    };
    return this.gateway ? this.gateway(confirm) : confirm();
  }

  /** What queries count once PostHog has merged repeats: those with the same uuid, name, distinct_id and time. */
  events() {
    return [...new Map(this.accepted.map(event => [JSON.stringify([event.uuid, event.event, event.distinct_id, event.timestamp]), event])).values()];
  }
}

// --- The deployment under test ---------------------------------------------------------------

/**
 * One deployed stack. `transport` is AnalyticsDurableTransport, or null for AnalyticsDurable=false.
 * `destination` is AnalyticsDestination, or null for a stack from before it existed. Every console line
 * is kept in `logs`. All fetches go to the Kestrel origin, the collector or PostHog.
 */
async function deploy(t, { transport = "sqs", destination = null, maxReceiveCount = 5, env = {} } = {}) {
  const sqs = new FakeSqs();
  const deadLetter = sqs.create("marque-CANARY-dlq");
  const queue = sqs.create("marque-CANARY", { deadLetter, maxReceiveCount });
  const sns = new FakeSns();
  const secrets = {
    value: destination === "posthog" ? PROJECT_TOKEN : TOKEN, reads: 0,
    async getSecretValue({ SecretId }) {
      assert.equal(SecretId, SECRET_ARN);
      this.reads++;
      return { SecretString: this.value };
    },
  };
  const collector = { dataDir: mkdtempSync(join(tmp, "collector-")), token: TOKEN, running: null, gateway: null, requests: [] };
  const posthog = new FakePostHog();
  world = { sqs, sns, secrets, queue, deadLetter, collector, posthog, logs: [] };
  Object.assign(collector, {
    async start(token = collector.token) {
      collector.token = token;
      const server = createCollectorServer({ dataDir: collector.dataDir, token, port: 0 });
      const { origin } = await server.listen();
      collector.running = { server, origin };
    },
    async stop() {
      await collector.running.server.close();
      collector.running.isStopped = true; // its port now refuses connections
    },
    events: () => {
      const file = join(collector.dataDir, "events.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    },
    keys: () => readFileSync(join(collector.dataDir, "journal.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).k),
  });
  await collector.start();

  const saved = { env: {}, fetch: globalThis.fetch, console: {} };
  const clearEnv = () => { for (const name of Object.keys(process.env)) if (name.startsWith("MARQUE_")) delete process.env[name]; };
  for (const [name, value] of Object.entries(process.env)) if (name.startsWith("MARQUE_")) saved.env[name] = value;
  clearEnv();
  Object.assign(process.env, {
    MARQUE_ORIGIN_BASE_URL: ORIGIN_URL, MARQUE_PUBLIC_PATHS: JSON.stringify(ENROLLED_PATHS), MARQUE_REQUIRE_SERVICE_AUTH: "true",
    MARQUE_ANALYTICS_JSON: "false", MARQUE_ANALYTICS_ENV: "production", MARQUE_ANALYTICS_PAGE_ALIASES: "",
    MARQUE_ANALYTICS_DURABLE_MODE: transport ?? "off",
    MARQUE_ANALYTICS_SQS_QUEUE_URL: transport === "sqs" ? queue.url : "",
    MARQUE_ANALYTICS_SNS_TOPIC_ARN: transport === "sns" ? sns.topicArn : "",
    MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS: transport ? "3000" : "",
    ...(destination ? DESTINATIONS[destination] : { MARQUE_ANALYTICS_COLLECTOR_URL: COLLECTOR_URL, MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN: SECRET_ARN }),
    // SQS retries. The HTTP sink's own retries only cost test time, and PostHog has none by default.
    ...(destination === "posthog" ? {} : { MARQUE_ANALYTICS_HTTP_MAX_RETRIES: "0" }),
    // A new value for each test: both Lambdas start cold, as after a deployment.
    MARQUE_ANALYTICS_AWS_REGION: `test-${randomUUID()}`,
    ...env,
  });
  globalThis.fetch = async (url, init) => {
    const { origin, pathname } = new URL(url);
    if (origin === ORIGIN_URL) return fetchOrigin(new Request(url, init));
    if (String(url) === POSTHOG_URL) return posthog.receive(init);
    assert.equal(String(url), COLLECTOR_URL, "nothing else is ever contacted");
    collector.requests.push(init.headers["Idempotency-Key"]);
    const forward = () => saved.fetch(collector.running.origin + pathname, init);
    return collector.gateway ? collector.gateway(forward) : forward();
  };
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    saved.console[level] = console[level];
    console[level] = (...args) => { world.logs.push(args.join(" ")); };
  }
  t.after(async () => {
    Object.assign(console, saved.console);
    globalThis.fetch = saved.fetch;
    clearEnv();
    Object.assign(process.env, saved.env);
    if (!collector.running.isStopped) await collector.running.server.close();
  });
  return world;
}

const context = ms => ({ awsRequestId: "CANARY-request", getRemainingTimeInMillis: () => ms });

/** One page view through the deployed reader Lambda. */
function visit(path = PRICING, { reader: family = "Claude-User", remainingMs = 15_000, ...options } = {}) {
  return reader.handler(createOacSignedEvent({ rawPath: path, userAgent: `${family}/1.0`, ...options }), context(remainingMs));
}

/** One event source mapping poll: SQS deletes exactly what the response does not report. Resolves to how many it received. */
async function poll({ queue, sqs } = world) {
  const records = sqs.receive(queue);
  if (records.length === 0) return 0;
  const response = await consumer.handler(structuredClone({ Records: records }), context(30_000));
  assert.deepEqual(Object.keys(response), ["batchItemFailures"]);
  const failed = new Set(response.batchItemFailures.map(({ itemIdentifier }) => itemIdentifier));
  for (const id of failed) assert.ok(records.some(({ messageId }) => messageId === id), "a failure names a record of this batch");
  for (const { messageId } of records) {
    if (!failed.has(messageId)) sqs.remove(queue, queue.messages.find(message => message.messageId === messageId));
  }
  return records.length;
}

const nextAttempt = () => mock.timers.tick(VISIBILITY_MS);

/** Poll until the queue is empty: everything is delivered or dead-lettered. */
async function drain() {
  for (let round = 0; round < 20; round++) {
    while (await poll() > 0);
    if (world.queue.messages.length === 0) return;
    nextAttempt();
  }
  assert.fail("the queue did not drain");
}

/** `marque report --json` over JSONL text. */
function report(jsonl) {
  const run = spawnSync(process.execPath, [join(ROOT, "cli", "report.mjs"), "--json"], { input: jsonl, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const keyOf = body => {
  const parsed = parseQueueEnvelope(body);
  assert.equal(parsed.ok, true, parsed.reason);
  return parsed.envelope.idempotencyKey;
};
const queuedKeys = queue => queue.messages.map(({ body }) => keyOf(body));
const diagnostics = source => world.logs.map(line => JSON.parse(line)).filter(entry => entry.source === source);

/** Fixed codes and counts only. */
function assertCleanLogs() {
  for (const line of world.logs) {
    assert.doesNotMatch(line, /CANARY|https?:|arn:|\d{12}|pricing|migration|kestrel|collector\.example|posthog\.com|site\.example|phc_|Claude|ChatGPT|idempotencyKey|messageId/i, line);
  }
}

async function captureStdout(fn) {
  const real = process.stdout.write;
  let text = "";
  process.stdout.write = function write(chunk, ...rest) {
    if (typeof chunk !== "string" || !chunk.includes("marque.response.v1")) return real.call(this, chunk, ...rest);
    text += chunk;
    return true;
  };
  try {
    await fn();
  } finally {
    process.stdout.write = real;
  }
  return text;
}

// --- Scenarios ---------------------------------------------------------------------------------

const LIMIT = { timeout: 60_000 };

describe("durable analytics on AWS, through the packaged Lambdas", () => {
  before(setUp); // in the suite, because Node 22.0.0 does not wait for a top-level async before()

  test("off by default, and JSON mode alone, never touch a queue", LIMIT, async t => {
    const { sqs, sns, logs } = await deploy(t, { transport: null });
    let page;
    assert.equal(await captureStdout(async () => { page = await visit(); }), "");
    assert.equal(page.statusCode, 200);

    process.env.MARQUE_ANALYTICS_JSON = "true";
    const stdout = await captureStdout(async () => {
      assert.deepEqual(await visit(), page);
      await visit(GUIDE);
    });
    assert.deepEqual(stdout.trimEnd().split("\n").map(line => parseEventLine(line).page), [PRICING, GUIDE]);
    assert.equal(report(stdout).totals.compact, 2);
    assert.deepEqual([sqs.bodies, sns.payloads, logs], [[], [], []]);
  });

  test("SQS: every counted request reaches the report once, with its real byte savings", LIMIT, async t => {
    const { sqs, queue, collector, logs, secrets } = await deploy(t);
    const views = [[PRICING, "Claude-User"], [PRICING, "ChatGPT-User"], [GUIDE, "Claude-User"], [PRICING, "Claude-User"]];
    let before = 0;
    let after = 0;
    for (const [path, family] of views) {
      const { body } = await visit(path, { reader: family });
      before += Buffer.byteLength(await (await fetchOrigin(new Request(ORIGIN_URL + path))).text());
      after += Buffer.byteLength(body);
    }
    await visit(PRICING, { rawQueryString: "plan=team" }); // served as it is, and counted
    await visit(PRICING, { reader: "Mozilla" }); // not a reader: not counted
    await visit("/account"); // not enrolled: not counted
    assert.equal(queue.messages.length, 5);
    assert.equal(collector.requests.length, 0, "the reader never talks to the collector");

    await drain();
    const { input, totals, byPage, byFamily } = report(collector.events());
    assert.deepEqual([input.validEvents, input.invalidLines, input.countedEvents], [5, 0, 5]);
    assert.deepEqual([totals.compact, totals.original, totals.errors], [4, 1, 0]);
    assert.deepEqual([totals.bytes.before, totals.bytes.saved, totals.bytes.measured], [before, before - after, 4]);
    assert.ok(before > after);
    assert.deepEqual(Object.fromEntries(byPage.map(row => [row.page, row.requests])), { [PRICING]: 4, [GUIDE]: 1 });
    assert.equal(byFamily.reduce((sum, row) => sum + row.requests, 0), 5);
    assert.deepEqual(collector.keys().sort(), sqs.bodies.map(keyOf).sort(), "stored under the keys the reader chose");
    assert.deepEqual([logs, secrets.reads], [[], 1], "nothing failed, and the token was read once");
  });

  test("SNS: a second subscriber gets the same envelopes, and what SNS cannot deliver is recoverable", LIMIT, async t => {
    const { sqs, sns, queue, collector, logs } = await deploy(t, { transport: "sns" });
    const subscriptionDeadLetter = sqs.create("marque-CANARY-subscription-dlq");
    const main = sns.subscribe(queue, subscriptionDeadLetter);
    const second = sqs.create("marque-CANARY-second");
    sns.subscribe(second, null);

    for (const path of [PRICING, GUIDE]) await visit(path);
    const bodies = ({ messages }) => messages.map(({ body }) => body);
    assert.deepEqual(bodies(queue), sns.payloads);
    assert.deepEqual(bodies(second), sns.payloads);
    for (const payload of sns.payloads) assert.equal(JSON.parse(payload).schema, "marque.queue.v1", "raw, without an SNS wrapper");
    await drain();
    assert.equal(report(collector.events()).input.countedEvents, 2);
    assert.equal(second.messages.length, 2, "the subscribers are independent");

    // The queue policy no longer lets the topic send.
    main.isAllowed = false;
    await visit();
    assert.deepEqual([queue.messages.length, second.messages.length], [0, 3]);
    assert.deepEqual(bodies(subscriptionDeadLetter), sns.payloads.slice(2));
    main.isAllowed = true;
    sqs.redrive(subscriptionDeadLetter, queue);
    await drain();
    assert.deepEqual(collector.keys(), sns.payloads.map(keyOf));
    assert.deepEqual(logs, []);
  });

  test("collector outage: events stay queued and are stored once, under the same keys, when it is back", LIMIT, async t => {
    const { queue, deadLetter, collector } = await deploy(t);
    for (const path of [PRICING, GUIDE, PRICING]) await visit(path);
    const keys = queuedKeys(queue);

    await collector.stop();
    assert.equal(await poll(), 3);
    assert.deepEqual(queuedKeys(queue), keys, "connection refused");
    assert.equal(await poll(), 0, "hidden until the visibility timeout ends");
    nextAttempt();
    collector.gateway = () => new Response("CANARY body", { status: 503 });
    assert.equal(await poll(), 3);
    assert.deepEqual(queuedKeys(queue), keys, "503");
    assert.equal(collector.events(), "");

    collector.gateway = null;
    await collector.start(); // the same data directory
    nextAttempt();
    await drain();
    assert.deepEqual(collector.keys().sort(), [...keys].sort());
    assert.deepEqual(collector.requests.slice(-3).sort(), [...keys].sort());
    assert.equal(report(collector.events()).input.countedEvents, 3);
    assert.equal(deadLetter.messages.length, 0);

    assert.deepEqual(diagnostics("marque-analytics-consumer").map(({ code, total, delivered, failed }) => [code, total, delivered, failed]),
      Array(2).fill(["delivery_failed", 3, 0, 3]));
    assertCleanLogs();
  });

  test("a lost ACK and a duplicate delivery never count an event twice", LIMIT, async t => {
    const { sqs, queue, collector } = await deploy(t);
    await visit();
    const [key] = queuedKeys(queue);
    // The collector stores the event, but its answer is lost on the way.
    const statuses = [];
    collector.gateway = async forward => {
      statuses.push((await forward()).status);
      throw new TypeError("CANARY connection reset");
    };
    await poll();
    assert.deepEqual([statuses, queuedKeys(queue), collector.keys()], [[201], [key], [key]]);
    collector.gateway = async forward => {
      const response = await forward();
      statuses.push(response.status);
      return response;
    };
    nextAttempt();
    await drain();
    assert.deepEqual(statuses, [201, 200], "a duplicate is confirmed, not stored");

    // At-least-once delivery: SQS hands out two copies, in one batch and again later.
    await visit(GUIDE);
    const { body } = queue.messages[0];
    sqs.store(queue, body);
    await drain();
    sqs.store(queue, body);
    await drain();
    assert.deepEqual(collector.keys(), [key, keyOf(body)]);
    const { input, totals } = report(collector.events());
    assert.deepEqual([input.countedEvents, totals.compact], [2, 2]);
    assertCleanLogs();
  });

  for (const transport of ["sqs", "sns"]) {
    test(`base and extended events survive an outage, a lost ACK and a redrive with their metrics (${transport})`, LIMIT, async t => {
      const { sqs, sns, queue, deadLetter, collector } = await deploy(t, { transport, maxReceiveCount: 2 });
      if (transport === "sns") sns.subscribe(queue, null);
      const { AWS_REGION } = process.env;
      t.after(() => { if (AWS_REGION === undefined) delete process.env.AWS_REGION; else process.env.AWS_REGION = AWS_REGION; });
      process.env.AWS_REGION = "us-east-1"; // as the Lambda runtime does

      // One stack during its rollout: some events were queued before metrics were turned on.
      for (const isOn of ["false", "true"]) {
        process.env.MARQUE_METRICS = isOn;
        await visit();
        await visit(GUIDE, { rawQueryString: "email=CANARY%40x.example" }); // a bypass
      }
      const envelopes = queue.messages.map(({ body }) => parseQueueEnvelope(body).envelope);
      const [base, bypass, extended, extendedBypass] = envelopes.map(({ event }) => event);
      assert.deepEqual([base.metrics, bypass.metrics], [undefined, undefined]);
      assert.deepEqual([extended.metrics.schema, extended.metrics.format, extended.metrics.region], ["marque.metrics.v1", "html", "us-east-1"]);
      assert.ok(Number.isSafeInteger(extended.metrics.processingUs));
      assert.deepEqual([extendedBypass.result, extendedBypass.metrics.format, extendedBypass.metrics.region], ["original", null, "us-east-1"]);

      const sent = [];
      let answer = () => new Response(`CANARY ${COLLECTOR_URL}`, { status: 503 });
      collector.gateway = forward => answer(forward);
      const deliver = globalThis.fetch;
      globalThis.fetch = (url, init) => {
        if (String(url) === COLLECTOR_URL) sent.push([init.headers["Idempotency-Key"], init.body]);
        return deliver(url, init);
      };
      assert.equal(await poll(), 4);
      nextAttempt();
      answer = async forward => { await forward(); throw new TypeError("CANARY connection reset"); }; // stored, but never confirmed
      assert.equal(await poll(), 4);
      nextAttempt();
      await drain();
      assert.equal(deadLetter.messages.length, 4, "out of deliveries");

      answer = forward => forward();
      sqs.redrive(deadLetter, queue);
      await drain();
      assert.deepEqual([queue.messages.length, deadLetter.messages.length], [0, 0]);

      const pairs = envelopes.map(({ idempotencyKey, event }) => `${idempotencyKey} ${JSON.stringify(event)}`).sort();
      assert.equal(sent.length, 12);
      for (const start of [0, 4, 8]) assert.deepEqual(sent.slice(start, start + 4).map(pair => pair.join(" ")).sort(), pairs, "the same keys and bytes each time");
      const stored = collector.events().trimEnd().split("\n");
      assert.deepEqual(stored.map((line, i) => `${collector.keys()[i]} ${line}`).sort(), pairs, "each stored once");
      const { input, totals } = report(collector.events());
      assert.deepEqual([input.validEvents, input.invalidLines, totals.compact, totals.original], [4, 0, 2, 2]);
      assert.doesNotMatch([...stored, ...world.logs].join("\n"), /CANARY/);
      assertCleanLogs();
    });
  }

  test("poison next to valid events: the valid ones are stored at once, the poison is dead-lettered", LIMIT, async t => {
    const { sqs, queue, deadLetter, collector } = await deploy(t, { maxReceiveCount: 3 });
    await visit();
    const valid = JSON.parse(queue.messages[0].body);
    const poison = [
      "CANARY not JSON", "", JSON.stringify({ ...valid, schema: "marque.queue.v2" }),
      JSON.stringify({ ...valid, event: { ...valid.event, email: "CANARY@x.example" } }), JSON.stringify({ ...valid, idempotencyKey: "" }),
    ];
    for (const body of poison) sqs.store(queue, body);
    await visit(GUIDE);

    assert.equal(await poll(), 7);
    assert.equal(collector.keys().length, 2, "one poison message does not hold back the others");
    assert.deepEqual(queue.messages.map(({ body }) => body), poison);
    await drain();
    assert.equal(collector.requests.length, 2, "poison is never sent, and valid events are not sent again");
    assert.deepEqual(deadLetter.messages.map(({ body }) => body), poison);
    const lines = diagnostics("marque-analytics-consumer");
    assert.deepEqual(lines.map(({ total, delivered, failed }) => [total, delivered, failed]), [[7, 2, 5], [5, 0, 5], [5, 0, 5]], "three receives");
    assertCleanLogs();
  });

  test("a rotated token: events wait in the dead-letter queue, and a redrive delivers all of them once", LIMIT, async t => {
    const { sqs, queue, deadLetter, collector, secrets } = await deploy(t, { maxReceiveCount: 2 });
    await visit();
    await drain();
    assert.equal(secrets.reads, 1);

    // The collector gets a new token, but the secret does not.
    await collector.stop();
    await collector.start(NEW_TOKEN);
    for (let i = 0; i < 6; i++) await visit(i % 2 ? GUIDE : PRICING);
    const keys = queuedKeys(queue);
    collector.requests.length = 0;
    await poll();
    const [refused] = diagnostics("marque-analytics-consumer");
    assert.deepEqual([refused.total, refused.delivered, refused.failed], [6, 0, 6]);
    assert.ok(refused.reasons.auth_failed >= 1 && refused.reasons.batch_aborted_on_defer >= 1, "the first 401 stops the batch");
    assert.ok(collector.requests.length < 6);
    nextAttempt();
    await drain();
    assert.deepEqual(queuedKeys(deadLetter).sort(), [...keys].sort());
    assert.equal(collector.keys().length, 1);

    // The operator updates the secret, then redrives. No deployment is needed.
    secrets.value = NEW_TOKEN;
    collector.requests.length = 0;
    sqs.redrive(deadLetter, queue);
    assert.equal(await poll(), 6);
    assert.equal(queue.messages.length, 0);
    assert.deepEqual(collector.requests.toSorted(), [...keys].sort(), "the original keys, one request each");
    assert.deepEqual(collector.keys().slice(1).sort(), [...keys].sort());
    assert.equal(report(collector.events()).input.countedEvents, 7);
    assertCleanLogs();
  });

  test("a queue outage or too little Lambda time costs the event, never the page", LIMIT, async t => {
    const { sqs, queue } = await deploy(t, { transport: null });
    const expected = JSON.stringify(await visit());
    process.env.MARQUE_ANALYTICS_DURABLE_MODE = "sqs";
    process.env.MARQUE_ANALYTICS_SQS_QUEUE_URL = queue.url;
    process.env.MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS = "50";

    let refuse;
    for (const [fault, options, reason, timedOut] of [
      [() => { throw awsError("ServiceUnavailable", 503); }, {}, "queue_unavailable", false],
      [() => { throw awsError("AccessDenied", 403); }, {}, "queue_auth_failed", false],
      [() => ({}), {}, "queue_unconfirmed_ack", false],
      [() => new Promise((_, reject) => { refuse = () => reject(awsError("InternalError", 500)); }), {}, "queue_timeout", true],
      [() => assert.fail("no time to send"), { remainingMs: 200 }, "queue_timeout", true],
    ]) {
      world.logs.length = 0;
      sqs.fault = fault;
      assert.equal(JSON.stringify(await visit(PRICING, options)), expected, reason);
      const [line, ...rest] = diagnostics("marque-aws-reader");
      assert.deepEqual(rest, []);
      assert.deepEqual([line.code, line.driver, line.reason, line.timedOut], ["analytics_enqueue_failed", "sqs", reason, timedOut]);
      assertCleanLogs();
    }
    refuse(); // after the page: after() checks that this was contained

    // The next event is queued as if nothing had happened.
    sqs.fault = null;
    world.logs.length = 0;
    assert.equal(JSON.stringify(await visit()), expected);
    assert.deepEqual([queue.messages.length, world.logs], [1, []]);
  });

  for (const transport of ["sqs", "sns"]) {
    test(`PostHog, without a collector: each event is counted once through an outage, a lost ACK, a copy and a redrive (${transport})`, LIMIT, async t => {
      const { sqs, sns, queue, deadLetter, collector, posthog } = await deploy(t, { transport, destination: "posthog", maxReceiveCount: 2, env: { MARQUE_OBSERVE_AGENTS: "true" } });
      if (transport === "sns") sns.subscribe(queue, null);
      await visit(PRICING, { headers: { cookie: "session=CANARY" }, cookies: ["CANARY=1"], rawQueryString: "email=CANARY%40x.example" });
      await visit(GUIDE, { reader: "ChatGPT-User" });
      await visit(GUIDE, { reader: "GPTBot" });
      assert.equal(posthog.requests, 0, "the reader never talks to PostHog");
      const envelopes = queue.messages.map(({ body }) => parseQueueEnvelope(body).envelope);
      const expected = await Promise.all(envelopes.map(({ event, idempotencyKey }) => toPostHogEvent(event, { siteId: "site.example", idempotencyKey })));
      assert.deepEqual(expected.map(({ event }) => event), ["marque_reader_response", "marque_reader_response", "marque_agent_observation"]);

      posthog.gateway = () => new Response(`CANARY ${POSTHOG_URL}`, { status: 503 });
      assert.equal(await poll(), 3);
      nextAttempt();
      posthog.gateway = confirm => { confirm(); throw new TypeError("CANARY connection reset"); }; // stored, but never confirmed
      assert.equal(await poll(), 3);
      nextAttempt();
      await drain();
      assert.deepEqual([deadLetter.messages.length, posthog.requests, posthog.accepted.length], [3, 6, 3], "one request for each of two receives");

      posthog.gateway = null;
      const [copy] = deadLetter.messages;
      sqs.redrive(deadLetter, queue);
      sqs.store(queue, copy.body);
      await drain();
      assert.deepEqual([queue.messages.length, deadLetter.messages.length, posthog.accepted.length], [0, 0, 7]);
      const byUuid = events => events.toSorted((a, b) => (a.uuid < b.uuid ? -1 : 1));
      assert.deepEqual(byUuid(posthog.events()), byUuid(expected), "one event for each visit, however often it was sent");

      assert.deepEqual(collector.requests, []);
      assert.deepEqual(diagnostics("marque-analytics-consumer").map(({ code, failed, reasons }) => [code, failed, reasons]),
        [["delivery_failed", 3, { server_error: 3 }], ["delivery_failed", 3, { network_error: 3 }]]);
      assertCleanLogs();
      assert.doesNotMatch(JSON.stringify(posthog.accepted), /CANARY|email|session|https?:|kestrel/i);
    });
  }

  test("an intake acknowledgement removes the SQS record even if the intended project never sees it", LIMIT, async t => {
    const { queue, deadLetter, posthog, secrets } = await deploy(t, { destination: "posthog" });
    secrets.value = "phc_CANARY-other-project";
    posthog.gateway = () => Response.json({ status: "Ok" }); // Accepted upstream, absent in this project.
    await visit();
    assert.equal(queue.messages.length, 1);
    await poll();
    assert.deepEqual([posthog.requests, posthog.events().length, queue.messages.length, deadLetter.messages.length], [1, 0, 0, 0]);
    assert.deepEqual(diagnostics("marque-analytics-consumer"), []);
    assertCleanLogs();
  });

  test("PostHog refuses the token, or the settings conflict: events wait, go nowhere else, and arrive after the fix", LIMIT, async t => {
    const { queue, collector, posthog, secrets } = await deploy(t, { destination: "posthog" });
    for (const path of [PRICING, GUIDE]) await visit(path);
    const keys = queuedKeys(queue);

    secrets.value = "phc_CANARY-revoked";
    await poll();
    const [refused] = diagnostics("marque-analytics-consumer");
    assert.ok(refused.reasons.auth_failed >= 1 && refused.failed === 2);
    nextAttempt();
    secrets.value = PROJECT_TOKEN;
    const sentBefore = posthog.requests;
    // Settings of both destinations, of PostHog without choosing it, or not all of PostHog's: neither is contacted.
    for (const env of [{ MARQUE_ANALYTICS_COLLECTOR_URL: COLLECTOR_URL }, { MARQUE_ANALYTICS_DESTINATION: "" }, { MARQUE_ANALYTICS_POSTHOG_SITE_ID: "" }]) {
      Object.assign(process.env, env);
      await poll();
      Object.assign(process.env, DESTINATIONS.posthog);
      nextAttempt();
    }
    assert.deepEqual([posthog.requests, collector.requests, queuedKeys(queue)], [sentBefore, [], keys]);
    assert.deepEqual(diagnostics("marque-analytics-consumer").slice(1).map(({ code }) => code), Array(3).fill("config_invalid"));
    await drain();
    assert.deepEqual([posthog.accepted.length, posthog.events().length, collector.requests.length], [2, 2, 0]);
    assertCleanLogs();
  });

  test("the rollout: off, collector, PostHog and back, with a drain before each switch, gives every event one destination", LIMIT, async t => {
    const { queue, deadLetter, collector, posthog, secrets } = await deploy(t, { transport: null, destination: "posthog" });
    await visit();
    assert.deepEqual([queue.messages.length, posthog.requests, collector.requests.length], [0, 0, 0], "off, whatever the destination is");

    process.env.MARQUE_ANALYTICS_DURABLE_MODE = "sqs";
    process.env.MARQUE_ANALYTICS_SQS_QUEUE_URL = queue.url;
    process.env.MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS = "3000";
    const keys = {};
    for (const [phase, destination] of ["collector", "posthog", "collector"].entries()) {
      Object.assign(process.env, DESTINATIONS[destination]);
      secrets.value = destination === "posthog" ? PROJECT_TOKEN : TOKEN;
      for (let i = 0; i <= phase; i++) await visit();
      keys[phase] = queuedKeys(queue);
      await drain();
    }
    assert.deepEqual(collector.keys().sort(), [...keys[0], ...keys[2]].sort());
    assert.deepEqual(posthog.accepted.map(({ uuid }) => uuid).sort(), [...keys[1]].sort(), "Marque's keys are UUIDs, and PostHog gets them as they are");
    assert.deepEqual([keys[0].length, keys[1].length, keys[2].length, deadLetter.messages.length, world.logs], [1, 2, 3, 0, []]);
  });

  for (const transport of ["sqs", "sns"]) {
    test(`nothing private is queued, published, stored or logged (${transport})`, LIMIT, async t => {
      const { sqs, sns, queue, collector } = await deploy(t, { transport });
      if (transport === "sns") sns.subscribe(queue, null);
      // Everything a viewer could leak, marked. The fakes mark what the setup could.
      const viewer = {
        rawQueryString: "email=CANARY%40x.example&token=CANARY",
        headers: { cookie: "session=CANARY", referer: "https://CANARY.example/?q=CANARY", "x-canary": "CANARY" },
        cookies: ["CANARY=1"], sourceIp: "198.51.100.77",
      };
      for (const path of [PRICING, GUIDE]) {
        await visit(path);
        await visit(path, viewer);
        await visit(path, { reader: "Claude-User CANARY-agent" });
      }
      assert.equal(sqs.bodies.length, 6);

      // A failure on each side.
      const { topicArn } = sns;
      sqs.fault = () => { throw awsError("AccessDenied", 403); };
      sns.topicArn = "";
      await visit(PRICING, viewer);
      sqs.fault = null;
      sns.topicArn = topicArn;
      collector.gateway = () => new Response(`CANARY ${COLLECTOR_URL}`, { status: 503, headers: { "x-canary": "CANARY" } });
      await poll();
      collector.gateway = null;
      nextAttempt();
      await drain();
      assert.equal(diagnostics("marque-aws-reader").length, 1);
      assert.equal(diagnostics("marque-analytics-consumer").length, 1);
      assertCleanLogs();

      const events = collector.events().trimEnd().split("\n");
      assert.equal(events.length, 6);
      for (const line of events) assert.ok(parseEventLine(line), line);
      assert.equal(sns.payloads.length, transport === "sns" ? 6 : 0);
      // Without each random key, whose digits could look like an account number.
      const envelopes = [...sqs.bodies, ...sns.payloads].map(body => body.replaceAll(keyOf(body), ""));
      for (const text of [...events, ...envelopes]) {
        assert.doesNotMatch(text, /CANARY|198\.51|https?:|arn:|\d{12}|cookie|session|email|token|kestrel|AROA|ASIA|Mozilla/i);
      }
    });
  }
});
