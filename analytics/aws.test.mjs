// The SQS and SNS transports and the SQS batch handler, against injected callbacks, clients and
// SDK modules. Offline: no AWS SDK, no network. integration/aws-queue.test.mjs covers the
// packaged Lambdas end to end.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import {
  AWS_QUEUE_TRANSPORTS, classifyAwsQueueError, createAwsQueue, createSnsQueue, createSqsBatchHandler, createSqsQueue,
  DEFAULT_AWS_DURABLE_TRANSPORT, DEFAULT_SQS_BATCH_OPTIONS, isFifoQueueUrl, isFifoTopicArn, isValidSnsTopicArn,
  isValidSqsQueueUrl, unwrapSnsNotificationBody,
} from "./aws.mjs";
import {
  createQueueDeliverer, createQueueEnvelope, createQueueSink, parseQueueEnvelope, QUEUE_PRODUCER_REASONS, serializeQueueEnvelope,
} from "./queue.mjs";

const QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/marque-CANARY";
const FIFO_URL = `${QUEUE_URL}.fifo`;
const TOPIC_ARN = "arn:aws:sns:us-east-1:123456789012:marque-CANARY";
const FIFO_ARN = `${TOPIC_ARN}.fifo`;
const LOOPBACK_URL = "http://127.0.0.1:9324/123456789012/marque";

const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "aws", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});
const keyOf = id => `stored-key-${id}`;
const bodyOf = (id, overrides) => serializeQueueEnvelope(createQueueEnvelope(event(overrides), { idempotencyKey: keyOf(id) }));
const ITEM = Object.freeze({ body: bodyOf("item"), idempotencyKey: keyOf("item") });

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
const never = () => new Promise(() => {});
/** Resolves when `signal` aborts. Tests wait for the deadline itself, never for a timer that races it. */
const aborted = signal => new Promise(resolve => { signal.addEventListener("abort", resolve, { once: true }); });

// Every test runs under this: nothing in this file may leave a rejection unhandled.
const unhandled = [];
const onUnhandled = reason => unhandled.push(reason);
process.on("unhandledRejection", onUnhandled);
after(async () => {
  await wait(50);
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
});

/** The error `fn` throws: a TypeError with a fixed message that quotes no setting. */
function configError(fn, label) {
  let error;
  try {
    fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof TypeError, `${label} is refused`);
  assert.match(error.message, /^marque: /, label);
  assert.doesNotMatch(inspect(error), /CANARY|amazonaws|123456789012|arn:/, label);
  return error;
}

// --- Module --------------------------------------------------------------------------

test("the module imports only ./queue.mjs, and names the AWS SDK only in dynamic imports", () => {
  const code = readFileSync(new URL("./aws.mjs", import.meta.url), "utf8").replace(/^\s*(\/\/|\/?\*).*$/gm, "");
  const statics = [...code.matchAll(/^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm)].map(([, spec]) => spec);
  const dynamics = [...code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)].map(([, spec]) => spec);
  assert.deepEqual(statics, ["./queue.mjs"]);
  assert.deepEqual(dynamics.sort(), ["@aws-sdk/client-sns", "@aws-sdk/client-sqs"]);
  assert.equal(code.match(/\bimport\s*\(/g).length, dynamics.length, "every dynamic import is a literal");
  const optional = [...code.matchAll(/\btry\s*\{\s*return await import\("([^"]+)"\);\s*\}\s*catch\b/g)].map(([, spec]) => spec);
  assert.deepEqual(optional.sort(), dynamics, "each is directly inside a try, so bundlers do not require the SDK");
  assert.doesNotMatch(code, /http\.mjs|process\.|require\(/);
});

test("without the SDK every event fails as queue_misconfigured, in Node and in a bundle", () => {
  // Fresh processes, because a register() hook cannot be removed (registerHooks() is missing from Node 22.0.0).
  for (const [label, missing, code] of [
    ["Node", `Object.assign(new Error("Cannot find package CANARY"), { code: "ERR_MODULE_NOT_FOUND" })`, "ERR_MODULE_NOT_FOUND"],
    ["a bundle's stub for an import it left out", `new Error("Could not resolve CANARY")`, null],
  ]) {
    const hook = `export async function resolve(specifier, context, next) {
      if (specifier.startsWith("@aws-sdk/")) throw ${missing};
      return next(specifier, context);
    }`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { register } from "node:module";
      register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(hook)}`)});
      const { createSnsQueue, createSqsQueue } = await import(${JSON.stringify(new URL("./aws.mjs", import.meta.url).href)});
      const thrown = await import("@aws-sdk/client-sqs").catch(({ name, message, code = null }) => ({ name, message, code }));
      const results = [];
      for (const queue of [createSqsQueue({ queueUrl: ${JSON.stringify(QUEUE_URL)} }), createSnsQueue({ topicArn: ${JSON.stringify(TOPIC_ARN)} })]) {
        for (let i = 0; i < 2; i++) results.push([queue.name, await queue.enqueue(${JSON.stringify(ITEM)}, {})]);
      }
      process.stdout.write(JSON.stringify({ thrown, results }));`], { encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 0, `${label}: ${run.stderr}`);
    const { thrown, results } = JSON.parse(run.stdout);
    assert.deepEqual([thrown.name, thrown.code], ["Error", code], label);
    assert.match(thrown.message, /CANARY/, label);
    const failed = { ok: false, reason: "queue_misconfigured", retryable: false };
    assert.deepEqual(results, [["sqs", failed], ["sqs", failed], ["sns", failed], ["sns", failed]], label);
  }
});

test("constants are frozen, and SQS is the default transport", () => {
  assert.deepEqual(AWS_QUEUE_TRANSPORTS, ["sqs", "sns"]);
  assert.equal(DEFAULT_AWS_DURABLE_TRANSPORT, "sqs");
  assert.deepEqual(DEFAULT_SQS_BATCH_OPTIONS, { concurrency: 4, stopOnDefer: true, unwrapSnsEnvelope: false, minRemainingMs: 2000 });
  for (const value of [AWS_QUEUE_TRANSPORTS, DEFAULT_SQS_BATCH_OPTIONS]) assert.ok(Object.isFrozen(value));
});

// --- Validators ------------------------------------------------------------------------

test("isValidSqsQueueUrl takes https: queue URLs on any host, and loopback http: only on request", () => {
  for (const url of [
    QUEUE_URL, FIFO_URL,
    "https://vpce-0abc.sqs.us-east-1.vpce.amazonaws.com/123456789012/q",
    "https://sqs.cn-north-1.amazonaws.com.cn/123456789012/q",
    "https://queue.internal.example:8443/123456789012/q",
    `https://sqs.us-east-1.amazonaws.com/123456789012/${"q".repeat(80)}`,
    `https://sqs.us-east-1.amazonaws.com/123456789012/${"q".repeat(75)}.fifo`,
  ]) assert.equal(isValidSqsQueueUrl(url), true, url);

  const base = "https://sqs.us-east-1.amazonaws.com";
  for (const url of [
    `https://user:pw@sqs.us-east-1.amazonaws.com/123456789012/q`, `https://user@sqs.us-east-1.amazonaws.com/123456789012/q`,
    `${QUEUE_URL}?x=1`, `${QUEUE_URL}?`, `${QUEUE_URL}#f`, `${QUEUE_URL}#`,
    ` ${QUEUE_URL}`, `${QUEUE_URL}\n`, `${base}/123456789012/a b`, `${base}\\123456789012\\q`,
    `${base}/12345678901/q`, `${base}/1234567890123/q`, `${base}/account/q`, `${base}/123456789012`, `${base}/123456789012/`,
    `${base}/123456789012/q/`, `${base}/123456789012/a/b`, `${base}/123456789012/q.fif`, `${base}/123456789012/.fifo`,
    `${base}/123456789012/q%2e`, `${base}/123456789012/${"q".repeat(81)}`, `${base}/123456789012/${"q".repeat(76)}.fifo`,
    "http://sqs.us-east-1.amazonaws.com/123456789012/q", "ftp://sqs.example/123456789012/q", "not a url", "", null, undefined, 7, {}, new URL(QUEUE_URL),
  ]) {
    assert.equal(isValidSqsQueueUrl(url), false, String(url));
    assert.equal(isValidSqsQueueUrl(url, { allowLoopbackHttp: true }), false, `${url} with loopback allowed`);
  }

  for (const host of ["127.0.0.1:9324", "localhost:4566", "[::1]:9324"]) {
    const url = `http://${host}/123456789012/marque`;
    assert.equal(isValidSqsQueueUrl(url), false, url);
    assert.equal(isValidSqsQueueUrl(url, { allowLoopbackHttp: true }), true, url);
    assert.equal(isValidSqsQueueUrl(url, { allowLoopbackHttp: "true" }), false, "only the boolean allows it");
  }
  for (const host of ["127.0.0.2", "localhost.example", "10.0.0.1"]) {
    assert.equal(isValidSqsQueueUrl(`http://${host}/123456789012/marque`, { allowLoopbackHttp: true }), false, host);
  }
});

test("isValidSnsTopicArn takes one complete topic ARN, never a wildcard or a subscription", () => {
  for (const arn of [TOPIC_ARN, FIFO_ARN, "arn:aws-us-gov:sns:us-gov-west-1:123456789012:t", "arn:aws-cn:sns:cn-north-1:123456789012:t"]) {
    assert.equal(isValidSnsTopicArn(arn), true, arn);
  }
  for (const arn of [
    "arn:aws:sns:us-east-1:123456789012:*", "arn:aws:sns:*:123456789012:t", "arn:aws:sns:us-east-1:*:t", "arn:aws:sqs:us-east-1:123456789012:t",
    "arn:aws:sns:us-east-1:12345:t", "arn:aws:sns::123456789012:t", "arn:aws:sns:us-east-1:123456789012:", `${TOPIC_ARN}:6b0e71bd-sub`,
    `${TOPIC_ARN} `, `${TOPIC_ARN}\n`, `arn:aws:sns:us-east-1:123456789012:${"t".repeat(257)}`, "t", "", null, undefined, 7, {},
  ]) assert.equal(isValidSnsTopicArn(arn), false, String(arn));
});

test("isFifoQueueUrl and isFifoTopicArn look at the suffix", () => {
  assert.deepEqual([FIFO_URL, QUEUE_URL, `${FIFO_URL}x`, null, 7].map(isFifoQueueUrl), [true, false, false, false, false]);
  assert.deepEqual([FIFO_ARN, TOPIC_ARN, `${FIFO_ARN}x`, null, 7].map(isFifoTopicArn), [true, false, false, false, false]);
});

// --- Errors ------------------------------------------------------------------------------

describe("classifyAwsQueueError", () => {
  const RETRYABLE = ["queue_timeout", "queue_overloaded", "queue_unavailable", "queue_error"];
  const named = (name, status) => Object.assign(new Error("CANARY"), { name, ...(status ? { $metadata: { httpStatusCode: status } } : {}) });
  const withStatus = status => named("SomethingNew", status);

  const CASES = {
    queue_timeout: [named("AbortError"), named("TimeoutError"), { code: "ETIMEDOUT" }, { code: "UND_ERR_CONNECT_TIMEOUT" }, withStatus(408)],
    queue_overloaded: [
      named("ThrottlingException", 400), named("RequestThrottled", 403), named("AWS.SimpleQueueService.RequestThrottled", 403),
      named("OverLimit", 403), named("KmsThrottled", 400), named("KMSThrottlingException"), named("TooManyRequestsException"), withStatus(429),
    ],
    queue_auth_failed: [
      named("AccessDeniedException", 400), named("AccessDenied", 403), named("CredentialsProviderError"), named("ExpiredTokenException"),
      named("SignatureDoesNotMatch"), named("KmsAccessDenied", 400), named("KMSAccessDeniedException"), withStatus(401), withStatus(403),
    ],
    queue_misconfigured: [
      named("AWS.SimpleQueueService.NonExistentQueue", 400), named("QueueDoesNotExist", 400), named("NotFoundException", 404),
      named("KmsNotFound"), named("KMSDisabledException"), { code: "ERR_MODULE_NOT_FOUND" }, { code: "ERR_INVALID_URL" }, withStatus(404),
    ],
    queue_rejected: [
      named("InvalidMessageContents", 400), named("InvalidParameterException", 400), named("MissingParameter"), withStatus(400), withStatus(413),
    ],
    queue_unavailable: [
      named("ServiceUnavailable", 503), named("InternalFailure"), { code: "ECONNREFUSED" }, { code: "ENOTFOUND" }, { code: "EAI_AGAIN" },
      withStatus(500), withStatus(503),
    ],
    queue_error: [
      new Error("CANARY"), withStatus(200), withStatus(0), { $metadata: { httpStatusCode: "503" } }, {}, null, undefined, "AccessDenied", 7,
      { name: "constructor" }, { name: 7, code: {} },
    ],
  };

  for (const [reason, errors] of Object.entries(CASES)) {
    test(reason, () => {
      assert.ok(QUEUE_PRODUCER_REASONS.includes(reason));
      for (const error of errors) {
        const result = classifyAwsQueueError(error);
        assert.deepEqual(result, { ok: false, reason, retryable: RETRYABLE.includes(reason) }, inspect(error));
        assert.ok(Object.isFrozen(result));
      }
    });
  }

  test("the name, Code and code are read in that order, before the status", () => {
    assert.equal(classifyAwsQueueError({ name: "ThrottlingException", Code: "AccessDenied", code: "ENOTFOUND" }).reason, "queue_overloaded");
    assert.equal(classifyAwsQueueError({ name: "Error", Code: "AccessDenied", code: "ENOTFOUND" }).reason, "queue_auth_failed");
    assert.equal(classifyAwsQueueError({ name: "Error", code: "ENOTFOUND", $metadata: { httpStatusCode: 403 } }).reason, "queue_unavailable");
  });

  test("the message and stack are never read, and a hostile error cannot throw", () => {
    const read = [];
    const hostile = {};
    for (const name of ["name", "Code", "code", "$metadata", "message", "stack", "cause"]) {
      Object.defineProperty(hostile, name, { get() { read.push(name); throw new Error("CANARY"); } });
    }
    assert.deepEqual(classifyAwsQueueError(hostile), { ok: false, reason: "queue_error", retryable: true });
    assert.deepEqual(read, ["name", "Code", "code", "$metadata"]);

    const nested = { name: "Unknown", $metadata: { get httpStatusCode() { throw new Error("CANARY"); } } };
    assert.equal(classifyAwsQueueError(nested).reason, "queue_error");
    const all = Object.values(CASES).flat().map(classifyAwsQueueError);
    assert.doesNotMatch(JSON.stringify(all), /CANARY/);
  });
});

// --- Producers -----------------------------------------------------------------------------

const TRANSPORTS = [
  {
    name: "sqs", create: createSqsQueue, targetOption: "queueUrl", target: QUEUE_URL, fifo: FIFO_URL, method: "sendMessage",
    command: "SendMessageCommand", client: "SQSClient", params: (QueueUrl, MessageBody) => ({ QueueUrl, MessageBody }),
  },
  {
    name: "sns", create: createSnsQueue, targetOption: "topicArn", target: TOPIC_ARN, fifo: FIFO_ARN, method: "publish",
    command: "PublishCommand", client: "SNSClient", params: (TopicArn, Message) => ({ TopicArn, Message }),
  },
];
const SCHEMA_ATTRIBUTE = { "marque.schema": { DataType: "String", StringValue: "marque.queue.v1" } };

test("createAwsQueue picks SQS by default, SNS on request, and refuses anything else", () => {
  const sendMessage = async () => ({ MessageId: "m" });
  assert.equal(createAwsQueue({ queueUrl: QUEUE_URL, sendMessage }).name, "sqs");
  assert.equal(createAwsQueue({ transport: undefined, queueUrl: QUEUE_URL, sendMessage }).name, "sqs");
  assert.equal(createAwsQueue({ transport: "sqs", queueUrl: QUEUE_URL, sendMessage }).name, "sqs");
  assert.equal(createAwsQueue({ transport: "sns", topicArn: TOPIC_ARN, publish: sendMessage }).name, "sns");
  for (const transport of ["SQS", "kinesis", "", null, 7]) {
    configError(() => createAwsQueue({ transport, queueUrl: QUEUE_URL, topicArn: TOPIC_ARN }), String(transport));
  }
  configError(() => createAwsQueue({ transport: "sns", queueUrl: QUEUE_URL }), "SNS without a topic");
  for (const create of [createAwsQueue, createSqsQueue, createSnsQueue]) {
    for (const options of [undefined, null, "options"]) configError(() => create(options), String(options));
  }
});

for (const { name, create, targetOption, target, fifo, method, command, client: clientName, params } of TRANSPORTS) {
  describe(`the ${name} driver`, () => {
    /** The arguments of each send, and a driver that records them. */
    const recorder = (options = {}, reply = () => ({ MessageId: "message-1" })) => {
      const calls = [];
      const queue = create({ [targetOption]: target, [method]: async (...args) => { calls.push(args); return reply(); }, ...options });
      return { calls, queue };
    };

    test("a bad fixed setting throws without quoting it", () => {
      for (const bad of [undefined, null, "", "CANARY", `${target}?x`, ` ${target}`, 7, {}]) {
        configError(() => create({ [targetOption]: bad }), `${targetOption} ${inspect(bad)}`);
      }
      for (const [option, values] of Object.entries({
        endpoint: ["CANARY", "http://sqs.amazonaws.com", "http://127.0.0.1:9324", "https://u:CANARY@sqs.example", "https://sqs.example/?CANARY", 7, null],
        region: ["", "us east 1", "CANARY", "../CANARY", 7, null],
        messageGroupId: ["", "a b", "CANARY\n", "g".repeat(129), 7, null],
        client: [{}, "CANARY", { send: 1 }],
        allowLoopbackHttp: ["true", 1, null],
        [method]: ["CANARY", {}],
        [command]: ["CANARY", {}],
        loadSdk: ["CANARY", {}],
      })) {
        for (const value of values) configError(() => create({ [targetOption]: target, [option]: value }), `${option} ${inspect(value)}`);
      }
      create({ [targetOption]: target, endpoint: "http://localhost:4566", allowLoopbackHttp: true, region: "eu-west-1" });
    });

    test("a target getter is read for each event, and a bad value fails only that event", async () => {
      const values = [
        () => undefined, () => null, () => "", () => "CANARY", () => { throw new Error("CANARY"); }, () => Promise.resolve(target), () => target, () => fifo,
      ];
      let reads = 0;
      const { calls, queue } = recorder({ [targetOption]: () => values[reads++]() });
      assert.equal(reads, 0, "nothing is read at start-up");
      const results = [];
      for (const _ of values) results.push(await queue.enqueue(ITEM, {}));
      assert.deepEqual(results.slice(0, 6), Array(6).fill({ ok: false, reason: "queue_misconfigured", retryable: false }));
      assert.deepEqual(results.slice(6), Array(2).fill({ ok: true, messageId: "message-1" }));
      assert.deepEqual(calls.map(([sent]) => Object.values(sent)[0]), [target, fifo]);
    });

    test("the callback gets the parameters and the attempt's signal and limit", async () => {
      const { calls, queue } = recorder();
      const { signal } = new AbortController();
      assert.deepEqual(await queue.enqueue(ITEM, { signal, timeoutMs: 900, extra: "CANARY" }), { ok: true, messageId: "message-1" });
      assert.deepEqual(calls, [[{ ...params(target, ITEM.body), MessageAttributes: SCHEMA_ATTRIBUTE }, { signal, timeoutMs: 900 }]]);
      assert.equal((await queue.enqueue(ITEM)).ok, true, "a context is optional");
    });

    test("only FIFO targets get a group and a deduplication ID, which is the stored key", async () => {
      for (const [messageGroupId, expected] of [[undefined, "marque-analytics"], ["tenant-7", "tenant-7"]]) {
        const { calls, queue } = recorder({ [targetOption]: fifo, ...(messageGroupId ? { messageGroupId } : {}) });
        await queue.enqueue(ITEM, {});
        await queue.enqueue(ITEM, {});
        for (const [sent] of calls) {
          assert.deepEqual(sent, {
            ...params(fifo, ITEM.body), MessageAttributes: SCHEMA_ATTRIBUTE, MessageGroupId: expected, MessageDeduplicationId: ITEM.idempotencyKey,
          });
        }
      }
      const standard = recorder({ messageGroupId: "tenant-7" });
      await standard.queue.enqueue(ITEM, {});
      assert.deepEqual(Object.keys(standard.calls[0][0]), [...Object.keys(params()), "MessageAttributes"]);
    });

    test("only a response with a MessageId counts as sent", async () => {
      for (const reply of [undefined, null, {}, true, "message-1", { MessageId: "" }, { MessageId: null }, { MessageId: 7 }, { messageId: "message-1" }]) {
        const { queue } = recorder({}, () => reply);
        const result = await queue.enqueue(ITEM, {});
        assert.deepEqual(result, { ok: false, reason: "queue_unconfirmed_ack", retryable: false }, inspect(reply));
      }
      const { queue } = recorder({}, () => ({ get MessageId() { throw new Error("CANARY"); } }));
      assert.deepEqual(await queue.enqueue(ITEM, {}), { ok: false, reason: "queue_error", retryable: true });
    });

    test("a send that throws or rejects is classified, never rethrown", async () => {
      const denied = Object.assign(new Error(`CANARY ${target}`), { name: "AccessDeniedException" });
      for (const send of [() => { throw denied; }, () => Promise.reject(denied)]) {
        const result = await create({ [targetOption]: target, [method]: send }).enqueue(ITEM, {});
        assert.deepEqual(result, { ok: false, reason: "queue_auth_failed", retryable: false });
      }
    });

    test("an SDK v3 client works through send() with a Command, or through its own method", async () => {
      class Command { constructor(input) { this.input = input; } }
      const { signal } = new AbortController();
      const expected = { ...params(target, ITEM.body), MessageAttributes: SCHEMA_ATTRIBUTE };
      const loadSdk = () => assert.fail("the SDK is not needed");

      const sent = [];
      const viaCommand = { send(cmd, options) { assert.equal(this, viaCommand); sent.push([cmd, options]); return Promise.resolve({ MessageId: "c" }); } };
      const byCommand = create({ [targetOption]: target, client: viaCommand, [command]: Command, loadSdk });
      assert.deepEqual(await byCommand.enqueue(ITEM, { signal, timeoutMs: 9 }), { ok: true, messageId: "c" });
      assert.ok(sent[0][0] instanceof Command);
      assert.deepEqual([sent[0][0].input, sent[0][1]], [expected, { abortSignal: signal }]);
      await byCommand.enqueue(ITEM, {});
      assert.deepEqual(sent[1][1], {}, "no undefined abortSignal");

      const aggregated = { [method](input, options) { assert.equal(this, aggregated); sent.push([input, options]); return Promise.resolve({ MessageId: "a" }); } };
      const byMethod = create({ [targetOption]: target, client: aggregated, loadSdk });
      assert.deepEqual(await byMethod.enqueue(ITEM, { signal }), { ok: true, messageId: "a" });
      assert.deepEqual(sent[2], [expected, { abortSignal: signal }]);
      await byMethod.enqueue(ITEM, {});
      assert.deepEqual(sent[3][1], {});
    });

    /** An SDK module like @aws-sdk/client-sqs, whose client answers with `reply`. */
    const fakeSdk = (reply = async () => ({ MessageId: "sdk-1" })) => {
      const log = { clients: [], sent: [] };
      const Client = class {
        constructor(config) { log.clients.push(config); }
        send(cmd, options) { log.sent.push([cmd, options]); return reply(); }
      };
      const Command = class { constructor(input) { this.input = input; } };
      return { log, sdk: { [clientName]: Client, [command]: Command } };
    };

    test("the SDK loads with the first event, once, and gets only the settings given", async () => {
      const { log, sdk } = fakeSdk();
      let loads = 0;
      const loadSdk = async () => { loads++; await wait(5); return sdk; };
      const queue = create({ [targetOption]: target, loadSdk, region: "eu-west-1", endpoint: "https://sqs.internal.example" });
      assert.equal(loads, 0);
      const results = await Promise.all([queue.enqueue(ITEM, {}), queue.enqueue(ITEM, {})]);
      results.push(await queue.enqueue(ITEM, {}));
      assert.deepEqual(results, Array(3).fill({ ok: true, messageId: "sdk-1" }));
      assert.deepEqual([loads, log.clients], [1, [{ region: "eu-west-1", endpoint: "https://sqs.internal.example" }]]);
      assert.ok(log.sent.every(([cmd]) => cmd instanceof sdk[command]));

      const bare = fakeSdk();
      await create({ [targetOption]: target, loadSdk: () => bare.sdk }).enqueue(ITEM, {});
      assert.deepEqual(bare.log.clients, [{}], "without settings the SDK reads its own environment");

      // A client whose Command class was not given: the SDK supplies only the class.
      const own = fakeSdk();
      const sent = [];
      const client = { send: async cmd => { sent.push(cmd); return { MessageId: "own" }; } };
      assert.equal((await create({ [targetOption]: target, client, loadSdk: () => own.sdk }).enqueue(ITEM, {})).messageId, "own");
      assert.ok(sent[0] instanceof own.sdk[command]);
      assert.deepEqual(own.log.clients, []);
    });

    test("a failed load is reported and tried again for the next event", async () => {
      const { sdk } = fakeSdk();
      let loads = 0;
      const missing = Object.assign(new Error("Cannot find package CANARY"), { code: "ERR_MODULE_NOT_FOUND" });
      const failures = [() => Promise.reject(missing), () => { throw Object.assign(new Error("CANARY"), { code: "ECONNRESET" }); }, () => ({})];
      const queue = create({ [targetOption]: target, loadSdk: () => (failures[loads++] ?? (() => sdk))() });
      const reasons = [];
      for (let i = 0; i < 4; i++) reasons.push((await queue.enqueue(ITEM, {})).reason);
      assert.deepEqual(reasons, ["queue_misconfigured", "queue_unavailable", "queue_error", undefined]);
      assert.equal(loads, 4);
      await queue.enqueue(ITEM, {});
      assert.equal(loads, 4, "the successful load is kept");
    });

    test("nothing is sent when the signal aborted while the SDK loaded", async () => {
      const { log, sdk } = fakeSdk();
      const controller = new AbortController();
      let finishLoad;
      const queue = create({ [targetOption]: target, loadSdk: () => new Promise(resolve => { finishLoad = () => resolve(sdk); }) });
      const pending = queue.enqueue(ITEM, { signal: controller.signal });
      await wait(1);
      controller.abort(new Error("CANARY"));
      finishLoad();
      assert.deepEqual(await pending, { ok: false, reason: "queue_timeout", retryable: true });
      assert.equal(log.sent.length, 0);
      assert.equal((await queue.enqueue(ITEM, {})).ok, true, "the SDK that finished loading is used next time");
    });

    test("it composes with createQueueSink: one envelope, one key, checked diagnostics", async () => {
      const sent = [];
      const replies = [() => { throw Object.assign(new Error("CANARY"), { name: "ThrottlingException" }); }, () => ({ MessageId: "stored-1" })];
      const queue = create({ [targetOption]: target, [method]: async input => { sent.push(input); return replies[sent.length - 1](); } });
      const sink = createQueueSink({ queue, maxRetries: 1, baseDelayMs: 0 });
      const { durationMs, idempotencyKey, ...diagnostic } = await sink(event());
      assert.deepEqual(diagnostic, {
        ok: true, outcome: "enqueued", reason: "enqueued", attempts: 2, retries: 1, retryable: false, messageId: "stored-1", driver: name,
      });
      const bodies = sent.map(input => Object.values(input)[1]);
      assert.equal(bodies[0], bodies[1], "the retry sends the same bytes");
      const parsed = parseQueueEnvelope(bodies[0]);
      assert.deepEqual([parsed.ok, parsed.envelope.idempotencyKey, parsed.envelope.event], [true, idempotencyKey, event()]);

      // An endpoint that accepts the connection and never answers.
      const hanging = createQueueSink({ queue: create({ [targetOption]: target, [method]: never }), timeoutMs: 20 });
      const late = await hanging(event());
      assert.deepEqual([late.reason, late.retryable, late.driver], ["queue_timeout", true, name]);
      const unconfirmed = await createQueueSink({ queue: create({ [targetOption]: target, [method]: async () => {} }) })(event());
      assert.equal(unconfirmed.reason, "queue_unconfirmed_ack");
    });
  });
}

// --- SNS envelope ----------------------------------------------------------------------------

test("unwrapSnsNotificationBody returns the message of a Notification from the expected topic", () => {
  const notification = (overrides = {}) => JSON.stringify({ Type: "Notification", MessageId: "x", TopicArn: TOPIC_ARN, Message: "inner", ...overrides });
  assert.equal(unwrapSnsNotificationBody(notification()), "inner");
  assert.equal(unwrapSnsNotificationBody(notification({ Message: "" })), "");
  assert.equal(unwrapSnsNotificationBody(notification(), { expectedTopicArn: TOPIC_ARN }), "inner");
  for (const [body, options] of [
    [notification(), { expectedTopicArn: `${TOPIC_ARN}2` }],
    [notification({ TopicArn: undefined }), { expectedTopicArn: TOPIC_ARN }],
    [notification({ Type: "SubscriptionConfirmation" })], [notification({ Type: undefined })],
    [notification({ Message: { a: 1 } })], [notification({ Message: undefined })],
    ["{CANARY"], ["null"], ["[]"], ['"text"'], [""], [undefined], [null], [{ Type: "Notification", Message: "inner" }],
  ]) {
    const result = unwrapSnsNotificationBody(body, options);
    assert.deepEqual(result, { ok: false, reason: "invalid_sns_envelope" }, inspect(body));
    assert.ok(Object.isFrozen(result));
  }
});

// --- Batch handler -----------------------------------------------------------------------------

const record = (id, overrides = {}) => ({
  messageId: id, receiptHandle: `receipt-${id}`, body: bodyOf(id), eventSource: "aws:sqs",
  attributes: { ApproximateReceiveCount: "1", SentTimestamp: "1798000000000" }, ...overrides,
});
const batchOf = (...records) => ({ Records: records.map(item => (typeof item === "string" ? record(item) : item)) });
const failedIds = response => {
  assert.deepEqual(Object.keys(response), ["batchItemFailures"]);
  return response.batchItemFailures.map(item => {
    assert.deepEqual(Object.keys(item), ["itemIdentifier"]);
    return item.itemIdentifier;
  });
};
const remaining = ms => ({ getRemainingTimeInMillis: () => ms });

const ack = idempotencyKey => ({ ok: true, outcome: "delivered", reason: "ack", status: 201, retryable: false, idempotencyKey });
const unavailable = retryAfterMs => ({ ok: false, outcome: "failed", reason: "server_error", status: 503, retryable: true, retryAfterMs });
const unauthorized = { ok: false, outcome: "failed", reason: "auth_failed", status: 401, retryable: false };

/** A sink that answers by the ID in the stored key, and records what it was given. */
function scriptedSink(answers = {}) {
  const calls = [];
  const sink = async (delivered, { idempotencyKey }) => {
    calls.push({ event: delivered, idempotencyKey });
    const answer = answers[idempotencyKey.slice(keyOf("").length)];
    return typeof answer === "function" ? answer(idempotencyKey) : answer ?? ack(idempotencyKey);
  };
  return { sink, calls };
}

describe("createSqsBatchHandler", () => {
  test("options are checked with fixed messages", () => {
    const { sink } = scriptedSink();
    for (const options of [undefined, null, {}, { sink: "CANARY" }, { deliverer: {} }, { deliverer: "CANARY" }]) {
      configError(() => createSqsBatchHandler(options), inspect(options));
    }
    for (const [option, values] of Object.entries({
      concurrency: [0, 11, 1.5, "4"], minRemainingMs: [-1, 900_001, "1"], maxBatchDurationMs: [0, 900_001, Infinity], stopOnDefer: ["true", null],
      unwrapSnsEnvelope: [1, null], expectedTopicArn: ["CANARY", `${TOPIC_ARN}:*`, null], changeVisibility: ["CANARY"], onBatchResult: [{}],
      onDelivery: [1], onError: [1], now: [1], defaultRetryDelayMs: [-1], maxRetryDelayMs: ["CANARY"],
    })) {
      for (const value of values) configError(() => createSqsBatchHandler({ sink, [option]: value }), `${option} ${inspect(value)}`);
    }
  });

  test("a clean batch reports no failures, with the exact events and stored keys", async () => {
    const { sink, calls } = scriptedSink();
    const summaries = [];
    const errors = [];
    const handler = createSqsBatchHandler({ sink, onBatchResult: s => summaries.push(s), onError: e => errors.push(e) });
    assert.deepEqual(await handler(batchOf("a", "b", "c"), remaining(30_000)), { batchItemFailures: [] });
    assert.deepEqual(calls.map(call => call.idempotencyKey).sort(), ["a", "b", "c"].map(keyOf));
    for (const call of calls) assert.deepEqual(call.event, event());
    const [{ result, ...summary }] = summaries;
    assert.deepEqual(summary, { reason: "completed", total: 3, acknowledged: 3, failed: 0 });
    assert.equal(result.delivered, 3);
    assert.deepEqual([summaries.length, errors], [1, []]);
  });

  test("every record that was not delivered is reported, malformed ones included, and the rest are not", async () => {
    const { sink, calls } = scriptedSink({ down: unavailable(null), poison: { ...unauthorized, reason: "client_error", status: 400 } });
    const forged = JSON.stringify({ ...JSON.parse(bodyOf("forged")), event: { ...event(), email: "CANARY" } });
    const decisions = [];
    const handler = createSqsBatchHandler({ sink, onDelivery: d => decisions.push(d) });
    const response = await handler(batchOf(
      "ok-1", record("json", { body: "{CANARY" }), record("forged", { body: forged }), record("none", { body: undefined }), "down", "poison", "ok-2",
    ), remaining(30_000));
    assert.deepEqual(failedIds(response), ["json", "forged", "none", "down", "poison"], "nothing is dropped: the RedrivePolicy dead-letters it");
    assert.deepEqual(calls.map(call => call.idempotencyKey).sort(), ["down", "ok-1", "ok-2", "poison"].map(keyOf));
    const byId = Object.fromEntries(decisions.map(({ id, action, reason }) => [id, `${action}/${reason}`]));
    assert.deepEqual(byId, {
      "ok-1": "ack/ack", "ok-2": "ack/ack", json: "dead_letter/invalid_json", forged: "dead_letter/invalid_event", none: "dead_letter/invalid_payload",
      down: "retry/server_error", poison: "dead_letter/client_error",
    });
  });

  test("an ACK that does not name the record's own key keeps the record", async () => {
    const { sink } = scriptedSink({ wrong: () => ack(keyOf("other")), bare: { ok: true }, nothing: () => undefined, throws: () => { throw new Error("CANARY"); } });
    const handler = createSqsBatchHandler({ sink, stopOnDefer: false });
    assert.deepEqual(failedIds(await handler(batchOf("wrong", "bare", "nothing", "throws", "ok"))), ["wrong", "bare", "nothing", "throws"]);
  });

  test("a 401 stops the batch by default: the deferred and unstarted records stay", async () => {
    const ids = ["ok", "denied", "later-1", "later-2"];
    for (const [stopOnDefer, delivered] of [[undefined, ["ok", "denied"]], [true, ["ok", "denied"]], [false, ids]]) {
      const { sink, calls } = scriptedSink({ denied: unauthorized });
      let summary;
      const handler = createSqsBatchHandler({ sink, stopOnDefer, concurrency: 1, onBatchResult: s => { summary = s; } });
      const response = await handler(batchOf(...ids));
      assert.deepEqual(calls.map(call => call.idempotencyKey), delivered.map(keyOf), `stopOnDefer ${stopOnDefer}`);
      assert.deepEqual(failedIds(response), stopOnDefer === false ? ["denied"] : ["denied", "later-1", "later-2"]);
      assert.equal(summary.result.deferred, 1);
      if (stopOnDefer !== false) {
        assert.deepEqual(summary.result.results.map(r => r.reason), ["ack", "auth_failed", "batch_aborted_on_defer", "batch_aborted_on_defer"]);
      }
    }
  });

  test("a redelivered record goes out with the key it was stored under", async () => {
    const { sink, calls } = scriptedSink();
    const decisions = [];
    const handler = createSqsBatchHandler({ sink, onDelivery: d => decisions.push(d) });
    for (const ApproximateReceiveCount of ["1", "2", "17", "NaN", undefined]) await handler(batchOf(record("dup", { attributes: { ApproximateReceiveCount } })));
    assert.deepEqual(calls.map(call => call.idempotencyKey), Array(5).fill(keyOf("dup")));
    assert.deepEqual(decisions.map(d => d.deliveryCount), [1, 2, 17, 1, 1]);
  });

  test("SNS-wrapped records are refused by default, and unwrapped for the expected topic on request", async () => {
    const wrap = (id, TopicArn = TOPIC_ARN) => record(id, { body: JSON.stringify({ Type: "Notification", TopicArn, Message: bodyOf(id) }) });
    const raw = scriptedSink();
    assert.deepEqual(failedIds(await createSqsBatchHandler({ sink: raw.sink })(batchOf(wrap("w"), "plain"))), ["w"]);
    assert.deepEqual(raw.calls.map(call => call.idempotencyKey), [keyOf("plain")]);

    const { sink, calls } = scriptedSink();
    const reasons = {};
    const handler = createSqsBatchHandler({
      sink, unwrapSnsEnvelope: true, expectedTopicArn: TOPIC_ARN, onDelivery: d => { reasons[d.id] = d.reason; },
    });
    assert.deepEqual(failedIds(await handler(batchOf(wrap("w"), wrap("elsewhere", `${TOPIC_ARN}2`), "plain"))), ["elsewhere", "plain"]);
    assert.deepEqual(calls.map(call => call.idempotencyKey), [keyOf("w")]);
    assert.deepEqual(reasons, { w: "ack", elsewhere: "invalid_sns_envelope", plain: "invalid_sns_envelope" });
    assert.deepEqual(failedIds(await createSqsBatchHandler({ sink, unwrapSnsEnvelope: true })(batchOf(wrap("any", `${TOPIC_ARN}2`)))), []);
  });

  test("without enough Lambda time nothing is sent and every record stays", async () => {
    const { sink, calls } = scriptedSink();
    const summaries = [];
    const errors = [];
    const handler = createSqsBatchHandler({ sink, onBatchResult: s => summaries.push(s), onError: e => errors.push(e) });
    for (const ms of [2_000, 100, 0, -5]) assert.deepEqual(failedIds(await handler(batchOf("a", "b"), remaining(ms))), ["a", "b"], String(ms));
    assert.equal(calls.length, 0);
    assert.deepEqual(summaries[0], { reason: "no_time_remaining", total: 2, acknowledged: 0, failed: 2, result: null });
    assert.deepEqual(errors, Array(4).fill({ ok: false, reason: "no_time_remaining" }));
    // Without a usable clock there is no deadline.
    for (const context of [undefined, null, {}, remaining(NaN), { getRemainingTimeInMillis() { throw new Error("CANARY"); } }]) {
      assert.deepEqual(failedIds(await handler(batchOf("a"), context)), []);
    }
  });

  test("a batch cut off by its deadline keeps what it had not finished", async () => {
    for (const [label, options, context] of [
      ["maxBatchDurationMs", { maxBatchDurationMs: 40 }, undefined],
      ["the Lambda deadline", {}, remaining(60)],
    ]) {
      const { sink, calls } = scriptedSink({ hangs: never });
      const summaries = [];
      const errors = [];
      const handler = createSqsBatchHandler({
        sink, concurrency: 2, minRemainingMs: 20, ...options, onBatchResult: s => summaries.push(s), onError: e => errors.push(e),
      });
      const startedAt = performance.now();
      const response = await handler(batchOf("ok-1", "hangs", "ok-2"), context);
      assert.ok(performance.now() - startedAt < 2_000, `${label} ends the batch`);
      assert.deepEqual(failedIds(response), ["hangs"], label);
      assert.equal(calls.length, 3);
      assert.deepEqual(summaries, [{ reason: "deadline_exceeded", total: 3, acknowledged: 2, failed: 1, result: null }]);
      assert.deepEqual(errors, [{ ok: false, reason: "deadline_exceeded" }]);
    }

    // In-flight deliveries may finish within the grace period. Nothing new starts.
    let deadline;
    const slow = scriptedSink({ slow: async key => { await deadline; return ack(key); } });
    const real = createQueueDeliverer({ sink: slow.sink, maxDeliveries: null });
    const deliverer = { deliverBatch: (messages, batch) => { deadline = aborted(batch.signal); return real.deliverBatch(messages, batch); } };
    const summaries = [];
    const handler = createSqsBatchHandler({
      deliverer, concurrency: 1, maxBatchDurationMs: 20, minRemainingMs: 1_000, onBatchResult: s => summaries.push(s),
    });
    assert.deepEqual(failedIds(await handler(batchOf("slow", "never-started"))), ["never-started"]);
    assert.equal(slow.calls.length, 1);
    assert.deepEqual([summaries[0].reason, summaries[0].result.results[1].reason], ["deadline_exceeded", "aborted"]);
  });

  test("one ACK does not cover a second record with the same ID", async () => {
    let sends = 0;
    const { sink } = scriptedSink({ dup: key => (++sends === 1 ? ack(key) : never()) });
    const handler = createSqsBatchHandler({ sink, maxBatchDurationMs: 20, minRemainingMs: 10 });
    assert.deepEqual(failedIds(await handler(batchOf("dup", "dup", "ok"))), ["dup"]);
    assert.equal(sends, 2);
    // Also when the batch completes.
    const mixed = scriptedSink({ dup: key => (++sends % 2 === 1 ? ack(key) : unavailable(null)) });
    assert.deepEqual(failedIds(await createSqsBatchHandler({ sink: mixed.sink })(batchOf("dup", "dup"))), ["dup"]);
  });

  test("a custom deliverer that fails, late or not, keeps every unconfirmed record", async () => {
    // It rejects only after the response, or as soon as the deadline aborts it, within the grace period.
    let release;
    const responded = new Promise(resolve => { release = resolve; });
    for (const [label, until] of [["after the response", () => responded], ["when aborted", aborted]]) {
      let batchSignal;
      const deliverBatch = async (messages, { onAck, signal }) => {
        batchSignal = signal;
        onAck(messages[0]);
        await until(signal);
        throw new Error("CANARY after the deadline");
      };
      const errors = [];
      const handler = createSqsBatchHandler({ deliverer: { deliverBatch }, maxBatchDurationMs: 10, minRemainingMs: 1_000, onError: e => errors.push(e) });
      assert.deepEqual(failedIds(await handler(batchOf("a", "b"))), ["b"], label);
      assert.equal(batchSignal.aborted, true, label);
      release();
      await wait(0); // after() checks that the late rejection was contained
      assert.deepEqual(errors, [{ ok: false, reason: "deadline_exceeded" }], label);
    }

    for (const deliverBatch of [() => { throw new Error("CANARY"); }, () => Promise.reject(new Error("CANARY"))]) {
      const reasons = [];
      const broken = createSqsBatchHandler({ deliverer: { deliverBatch }, onBatchResult: s => reasons.push(s.reason) });
      assert.deepEqual(failedIds(await broken(batchOf("a", "b"))), ["a", "b"]);
      assert.deepEqual(reasons, ["batch_error"]);
    }
    for (const result of [undefined, {}, { acknowledgedIds: ["a", "b"], failedIds: ["b"] }]) {
      const odd = createSqsBatchHandler({ deliverer: { deliverBatch: async () => result } });
      assert.deepEqual(failedIds(await odd(batchOf("a", "b"))), result?.failedIds ?? ["a", "b"], "a contradiction keeps the record");
    }
  });

  test("changeVisibility gets a retry's own delay in whole seconds, up to 12 hours", async () => {
    const answers = {
      now: unavailable(0), soon: unavailable(1_500), backoff: unavailable(null), later: unavailable(4_100), day: unavailable(86_400_000),
      again: unavailable(4_500), againLater: unavailable(7_200), auth: unauthorized, bare: unavailable(5_000),
    };
    const secondDelivery = { attributes: { ApproximateReceiveCount: "2" } };
    const overrides = { again: secondDelivery, againLater: secondDelivery, bare: { receiptHandle: undefined } };
    const { sink } = scriptedSink(answers);
    const calls = [];
    const handler = createSqsBatchHandler({
      sink, stopOnDefer: false, maxRetryDelayMs: 43_200_000, defaultRetryDelayMs: 3_000,
      changeVisibility: async (request, context) => { calls.push([request, context]); },
    });
    const ids = Object.keys(answers);
    const records = ids.map(id => record(id, overrides[id]));
    assert.deepEqual(failedIds(await handler(batchOf(...records, "ok"))), ids);
    const seconds = Object.fromEntries(calls.map(([{ receiptHandle, visibilityTimeoutSeconds }]) => [receiptHandle, visibilityTimeoutSeconds]));
    // Neither "auth", which is deferred, nor "bare", which has no receipt handle, is in here.
    assert.deepEqual(seconds, {
      "receipt-now": 3, "receipt-soon": 3, "receipt-backoff": 3, // a shorter hint, or none: the 3 s backoff
      "receipt-later": 5, // a longer hint wins, rounded up from 4.1 s
      "receipt-day": 43_200, // held to maxRetryDelayMs
      "receipt-again": 6, "receipt-againLater": 8, // second delivery: the backoff has doubled to 6 s
    });
    assert.equal(calls.length, 7, "one call for each");
    const [{ message, decision }, { signal }] = calls[0];
    assert.deepEqual([message.id, decision.action, signal instanceof AbortSignal], [decision.id, "retry", true]);

    // A custom deliverer's delay is held to SQS's own limit too.
    const clamped = [];
    const deliverer = { deliverBatch: async (messages, { onRetry }) => {
      for (const delayMs of [1e15, 1, 0, -1, NaN, undefined]) await onRetry(messages[0], { delayMs });
      return { acknowledgedIds: [], failedIds: ["a"] };
    } };
    await createSqsBatchHandler({ deliverer, changeVisibility: request => { clamped.push(request.visibilityTimeoutSeconds); } })(batchOf("a"));
    assert.deepEqual(clamped, [43_200, 1]);
  });

  test("a changeVisibility that throws or rejects changes nothing", async () => {
    for (const changeVisibility of [() => { throw new Error("CANARY"); }, () => Promise.reject(new Error("CANARY"))]) {
      const { sink } = scriptedSink({ down: unavailable(2_000) });
      assert.deepEqual(failedIds(await createSqsBatchHandler({ sink, changeVisibility })(batchOf("down", "ok"))), ["down"]);
    }
  });

  test("hooks that throw or reject cannot affect the response", async () => {
    const { sink } = scriptedSink({ down: unavailable(null) });
    for (const hook of [() => { throw new Error("CANARY"); }, () => Promise.reject(new Error("CANARY"))]) {
      const handler = createSqsBatchHandler({ sink, onBatchResult: hook, onError: hook, onDelivery: hook });
      assert.deepEqual(failedIds(await handler(batchOf("down", "ok"))), ["down"]);
      assert.deepEqual(failedIds(await handler(batchOf("ok"), remaining(1))), ["ok"]);
    }
  });

  test("malformed events never throw, and a repeated message ID is reported once if any copy failed", async () => {
    const { sink, calls } = scriptedSink({ down: unavailable(null) });
    const handler = createSqsBatchHandler({ sink });
    for (const malformed of [undefined, null, {}, [], "CANARY", 7, { Records: null }, { Records: {} }, { Records: [] }, { Records: [null, 7, {}, { messageId: "" }] }]) {
      assert.deepEqual(await handler(malformed), { batchItemFailures: [] }, inspect(malformed));
    }
    assert.equal(calls.length, 0);
    // SQS always sends an ID. A record without one cannot be reported, and must not take the others down.
    assert.deepEqual(failedIds(await handler(batchOf(record("x", { messageId: undefined }), "ok", "down"))), ["down"]);
    assert.deepEqual(failedIds(await handler(batchOf("ok", "ok"))), []);
    assert.deepEqual(failedIds(await handler(batchOf("same", record("same", { body: bodyOf("down") })))), ["same"]);
    assert.deepEqual(failedIds(await handler(batchOf("down", "down"))), ["down"]);
  });
});

// --- The metrics extension -------------------------------------------------------------------------

/** The optional extension of an event, fully measured. */
const metrics = (overrides = {}) => ({
  schema: "marque.metrics.v1", format: "markdown", processingUs: 1834, region: "us-east-1", compression: "br",
  compressedBytesBefore: 2101, compressedBytesAfter: 913, ...overrides,
});
/** The same object with its keys the other way round, nested ones too. */
const reversed = value => (value === null || typeof value !== "object" ? value
  : Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reversed(inner)])));

describe("extended events", () => {
  const EVENTS = [
    event(), event({ metrics: metrics() }),
    event({ result: "error", reason: "upstream_timeout", htmlBytesBefore: null, htmlBytesAfter: null, metrics: metrics({
      format: null, processingUs: 5_000_000, compression: null, compressedBytesBefore: null, compressedBytesAfter: null,
    }) }),
  ];

  for (const [name, target] of [["sqs", { queueUrl: FIFO_URL }], ["sns", { topicArn: FIFO_ARN }]]) {
    test(`${name}: metrics survive a retried send, FIFO deduplication, a failed batch and a redelivery`, async () => {
      // A FIFO queue behind the transport: a repeated deduplication ID is accepted and not stored again.
      const stored = new Map();
      const sent = [];
      const accept = async input => {
        const body = input.MessageBody ?? input.Message;
        sent.push([input.MessageDeduplicationId, body]);
        if (!stored.has(input.MessageDeduplicationId)) stored.set(input.MessageDeduplicationId, body);
        // The first answer to each is lost after the message was stored.
        if (sent.filter(([id]) => id === input.MessageDeduplicationId).length === 1) throw Object.assign(new Error("CANARY"), { name: "TimeoutError" });
        return { MessageId: `stored-${sent.length}` };
      };
      const queue = createAwsQueue({ transport: name, ...target, sendMessage: accept, publish: accept });
      const produce = createQueueSink({ queue, maxRetries: 1, baseDelayMs: 0 });
      const keys = [];
      for (const each of EVENTS) {
        const result = await produce(reversed(each));
        assert.deepEqual([result.ok, result.attempts, result.driver], [true, 2, name]);
        keys.push(result.idempotencyKey);
      }
      assert.deepEqual(sent.map(([id]) => id), keys.flatMap(key => [key, key]));
      for (const [id, body] of sent) assert.equal(body, stored.get(id), "the retry sends the same bytes");
      const want = EVENTS.map((each, i) => [keys[i], JSON.stringify(each)]);

      // Raw delivery, and SNS's own wrapper.
      for (const unwrapSnsEnvelope of name === "sns" ? [false, true] : [false]) {
        const delivered = [];
        let isDown = true;
        const sink = async (given, { idempotencyKey }) => {
          delivered.push([idempotencyKey, JSON.stringify(given)]);
          return isDown ? unavailable(null) : ack(idempotencyKey);
        };
        const handler = createSqsBatchHandler({ sink, concurrency: 1, unwrapSnsEnvelope, expectedTopicArn: unwrapSnsEnvelope ? FIFO_ARN : undefined });
        const batch = receives => batchOf(...[...stored.values()].map((body, i) => record(`m${i}`, {
          body: unwrapSnsEnvelope ? JSON.stringify({ Type: "Notification", TopicArn: FIFO_ARN, Message: body }) : body,
          attributes: { ApproximateReceiveCount: String(receives) },
        })));
        assert.deepEqual(failedIds(await handler(batch(1))), ["m0", "m1", "m2"]);
        isDown = false;
        assert.deepEqual(failedIds(await handler(batch(2))), []);
        assert.deepEqual(delivered, [...want, ...want]);
      }
    });
  }

  test("malformed metrics fail only their own record, without a request or a leak", async () => {
    const envelopeOf = (id, value) => JSON.stringify({ ...JSON.parse(bodyOf(id)), event: event({ metrics: value }) });
    const { sink, calls } = scriptedSink();
    const decisions = [];
    const handler = createSqsBatchHandler({ sink, onDelivery: decision => decisions.push(decision) });
    const response = await handler(batchOf(
      "base", record("extended", { body: envelopeOf("extended", metrics()) }),
      record("null", { body: envelopeOf("null", null) }), record("extra", { body: envelopeOf("extra", metrics({ email: "CANARY" })) }),
      record("half", { body: envelopeOf("half", metrics({ compression: null })) }),
    ));
    assert.deepEqual(failedIds(response), ["null", "extra", "half"]);
    assert.deepEqual(calls.map(call => call.event), [event(), event({ metrics: metrics() })]);
    assert.deepEqual(decisions.filter(d => !d.ok).map(({ action, reason }) => [action, reason]), Array(3).fill(["dead_letter", "invalid_event"]));
    assert.doesNotMatch(inspect([response, decisions], { depth: 9 }), /CANARY/);
  });
});

// --- Agents ----------------------------------------------------------------------------------------

/** Who made a request, as `observeAgents` records it. */
const agent = (overrides = {}) => ({
  schema: "marque.agent.v1", family: "FirecrawlAgent", kind: "fetcher", verification: "claimed", prefersMarkdown: true, ...overrides,
});
const readerAgent = (overrides = {}) => agent({ family: "Claude-User", kind: "reader", ...overrides });
/** Neither a known family nor a preference for Markdown. An observation needs one, unless its reason is "ambiguous_agent". */
const NO_SIGNAL = agent({ family: null, kind: "unknown", verification: "unknown", prefersMarkdown: false });
/** A request from an agent that is no reader. */
const observation = (overrides = {}) => ({
  schema: "marque.agent_observation.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "aws", page: "/pricing",
  agent: agent(), result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});
/** The one observation without a signal: the request names agents that contradict each other. */
const ambiguous = () => observation({ agent: NO_SIGNAL, result: "original", reason: "ambiguous_agent", format: null });
/** A request from a reader. With an agent, an event carries its format itself. */
const readerEvent = ({ metrics: measured, ...overrides } = {}) => event({
  ...(measured !== undefined && { metrics: measured }), agent: readerAgent(), format: "markdown", ...overrides,
});

describe("agent events", () => {
  const EVENTS = [
    readerEvent(), readerEvent({ metrics: metrics() }), observation(), observation({ metrics: metrics() }), ambiguous(),
  ];

  for (const [name, target] of [["sqs", { queueUrl: FIFO_URL }], ["sns", { topicArn: FIFO_ARN }]]) {
    test(`${name}: both schemas arrive under their stored keys, before and after a failed batch`, async () => {
      const sent = [];
      const accept = async input => {
        sent.push([input.MessageDeduplicationId, input.MessageBody ?? input.Message]);
        return { MessageId: `stored-${sent.length}` };
      };
      const produce = createQueueSink({ queue: createAwsQueue({ transport: name, ...target, sendMessage: accept, publish: accept }) });
      for (const each of EVENTS) assert.equal((await produce(reversed(each))).ok, true);
      assert.equal((await produce(observation({ agent: NO_SIGNAL }))).reason, "invalid_event");
      assert.equal(sent.length, EVENTS.length, "an invalid observation is never sent");
      const want = EVENTS.map((each, i) => [sent[i][0], JSON.stringify(each)]);

      const isWrapped = name === "sns";
      const delivered = [];
      let isDown = true;
      const sink = async (given, { idempotencyKey }) => {
        delivered.push([idempotencyKey, JSON.stringify(given)]);
        return isDown ? unavailable(null) : ack(idempotencyKey);
      };
      const handler = createSqsBatchHandler({ sink, concurrency: 1, unwrapSnsEnvelope: isWrapped, expectedTopicArn: isWrapped ? FIFO_ARN : undefined });
      const batch = receives => batchOf(...sent.map(([, body], i) => record(`m${i}`, {
        body: isWrapped ? JSON.stringify({ Type: "Notification", TopicArn: FIFO_ARN, Message: body }) : body,
        attributes: { ApproximateReceiveCount: String(receives) },
      })));
      assert.deepEqual(failedIds(await handler(batch(1))), ["m0", "m1", "m2", "m3", "m4"]);
      isDown = false;
      assert.deepEqual(failedIds(await handler(batch(2))), []);
      assert.deepEqual(delivered, [...want, ...want]);
    });
  }

  test("an invalid agent event fails only its own record, without a request or a leak", async () => {
    const envelopeOf = (id, given) => JSON.stringify({ ...JSON.parse(bodyOf(id)), event: given });
    const { sink, calls } = scriptedSink();
    const decisions = [];
    const handler = createSqsBatchHandler({ sink, onDelivery: decision => decisions.push(decision) });
    const response = await handler(batchOf(...Object.entries({
      observed: observation(),
      nosignal: observation({ agent: NO_SIGNAL }),
      family: observation({ agent: agent({ family: "CANARY" }) }),
      other: readerEvent({ agent: readerAgent({ family: "Perplexity-User" }) }),
      reader: readerEvent(),
      extra: readerEvent({ agent: readerAgent({ email: "CANARY" }) }),
    }).map(([id, given]) => record(id, { body: envelopeOf(id, given) }))));
    assert.deepEqual(failedIds(response), ["nosignal", "family", "other", "extra"]);
    assert.deepEqual(calls.map(call => call.event), [observation(), readerEvent()]);
    assert.deepEqual(decisions.filter(d => !d.ok).map(({ action, reason }) => [action, reason]), Array(4).fill(["dead_letter", "invalid_event"]));
    assert.doesNotMatch(inspect([response, decisions], { depth: 9 }), /CANARY/);
  });
});

// --- Configured actions ----------------------------------------------------------

/** One step of an action the site owner configured. */
const action = (overrides = {}) => ({
  schema: "marque.action.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "aws", page: "/pricing",
  action: "check_availability", stage: "invocation", reader: "Claude-User", format: null, outcome: null, ...overrides,
});
/** Every stage, with each format and outcome it can have. */
const ACTION_STEPS = [
  { stage: "exposure", format: "html" }, { stage: "exposure", format: "markdown" }, { stage: "invocation" },
  ...["success", "unavailable", "invalid", "error"].map(outcome => ({ stage: "outcome", outcome })), { stage: "conversion" },
];
/** Each step once, every other one by nobody in particular. */
const ACTION_EVENTS = ACTION_STEPS.map((step, i) => action({ ...step, reader: i % 2 === 0 ? "Perplexity-User" : null }));
/** Every way an action event can be invalid. Neither "CANARY" nor an endpoint must ever come back. */
const MALFORMED_ACTION_EVENTS = [
  // An alias is never an endpoint, a URL or free text.
  ...["/api/availability", "https://canary.example/", "canary text", "Check_availability", "1check", "", "a".repeat(65), null, 7]
    .map(alias => action({ action: alias })),
  ...["CANARY", "Exposure", "", null].map(stage => action({ stage })),
  ...["invocation", "conversion"].map(stage => action({ stage, format: "html" })), action({ stage: "outcome", outcome: "success", format: "markdown" }),
  action({ stage: "exposure" }), action({ stage: "exposure", format: "CANARY" }),
  ...["invocation", "conversion"].map(stage => action({ stage, outcome: "success" })), action({ stage: "exposure", format: "html", outcome: "success" }),
  action({ stage: "outcome" }), action({ stage: "outcome", outcome: "CANARY" }),
  ...["CANARY", "GPTBot", "", undefined].map(reader => action({ reader })),
  action({ CANARY: 1 }), action({ metrics: metrics() }), action({ agent: agent() }), action({ result: "compact", reason: "optimized" }),
  action({ page: "/pricing?CANARY=1" }), action({ environment: "CANARY" }), action({ adapter: "CANARY" }), action({ ts: "CANARY" }),
  // One schema's fields under another's name.
  action({ schema: "marque.action.v2" }), action({ schema: "marque.response.v1" }), action({ schema: "marque.agent_observation.v1" }),
  action({ schema: "marque.queue.v1" }), event({ schema: "marque.action.v1" }), observation({ schema: "marque.action.v1" }),
  ...Object.keys(action()).map(key => Object.fromEntries(Object.entries(action()).filter(([name]) => name !== key))),
];

describe("action events", () => {
  const EVENTS = [event(), readerEvent({ metrics: metrics() }), observation(), ...ACTION_EVENTS];

  for (const { name, create, targetOption, target, fifo, method, params } of TRANSPORTS) {
    for (const [kind, given] of [["standard", target], ["FIFO", fifo]]) {
      test(`${name}, ${kind}: all three schemas are sent whole and once, and invalid actions never`, async () => {
        const sent = [];
        const send = async input => {
          sent.push(input);
          // The first attempt of each event is throttled.
          if (sent.length % 2 === 1) throw Object.assign(new Error("CANARY"), { name: "ThrottlingException" });
          return { MessageId: `stored-${sent.length}` };
        };
        const produce = createQueueSink({ queue: create({ [targetOption]: given, [method]: send }), maxRetries: 1, baseDelayMs: 0 });
        for (const bad of MALFORMED_ACTION_EVENTS) {
          const result = await produce(bad);
          assert.deepEqual([result.ok, result.reason, result.attempts, result.retryable], [false, "invalid_event", 0, false], inspect(bad));
          assert.doesNotMatch(inspect(result), /canary|availability/i);
        }
        assert.equal(sent.length, 0, "an invalid action is never sent");

        for (const each of EVENTS) {
          const { ok, attempts, idempotencyKey } = await produce(reversed(each));
          assert.deepEqual([ok, attempts], [true, 2]);
          const [first, second] = sent.splice(0);
          const [, body] = Object.values(first);
          assert.deepEqual(second, first, "the retry sends the same bytes");
          assert.deepEqual(first, {
            ...params(given, body), MessageAttributes: SCHEMA_ATTRIBUTE,
            ...(kind === "FIFO" ? { MessageGroupId: "marque-analytics", MessageDeduplicationId: idempotencyKey } : {}),
          });
          const { schema, idempotencyKey: storedKey, event: stored } = JSON.parse(body);
          assert.deepEqual([schema, storedKey, JSON.stringify(stored)], ["marque.queue.v1", idempotencyKey, JSON.stringify(each)]);
        }
      });
    }
  }

  const envelopeOf = (id, given) => JSON.stringify({ ...JSON.parse(bodyOf(id)), event: given });

  for (const isWrapped of [false, true]) {
    test(`a batch${isWrapped ? " of SNS notifications" : ""} reports only what failed, and a redelivery repeats the event and its key`, async () => {
      const ids = EVENTS.map((_, i) => `m${i}`);
      const down = new Set(["m1", "m3", "m4", "m10"]);
      const delivered = [];
      const sink = async (given, { idempotencyKey }) => {
        delivered.push([idempotencyKey, JSON.stringify(given)]);
        return down.has(idempotencyKey.slice(keyOf("").length)) ? unavailable(null) : ack(idempotencyKey);
      };
      const handler = createSqsBatchHandler({
        sink, concurrency: 1, unwrapSnsEnvelope: isWrapped, expectedTopicArn: isWrapped ? TOPIC_ARN : undefined,
      });
      const batch = (wanted, receives) => batchOf(...wanted.map(id => {
        const body = envelopeOf(id, reversed(EVENTS[ids.indexOf(id)]));
        return record(id, {
          body: isWrapped ? JSON.stringify({ Type: "Notification", TopicArn: TOPIC_ARN, Message: body }) : body,
          attributes: { ApproximateReceiveCount: String(receives) },
        });
      }));
      const want = wanted => wanted.map(id => [keyOf(id), JSON.stringify(EVENTS[ids.indexOf(id)])]);

      const failed = failedIds(await handler(batch(ids, 1)));
      assert.deepEqual(failed, [...down]);
      assert.deepEqual(delivered.splice(0), want(ids));
      down.clear();
      assert.deepEqual(failedIds(await handler(batch(failed, 2))), []);
      assert.deepEqual(delivered, want(failed));
    });
  }

  test("an invalid action event fails only its own record, without a request or a leak", async () => {
    const { sink, calls } = scriptedSink();
    const decisions = [];
    const handler = createSqsBatchHandler({ sink, onDelivery: decision => decisions.push(decision) });
    const response = await handler(batchOf(
      record("good", { body: envelopeOf("good", action()) }),
      ...MALFORMED_ACTION_EVENTS.map((given, i) => record(`bad-${i}`, { body: envelopeOf(`bad-${i}`, given) })),
      record("response", { body: envelopeOf("response", event()) }),
    ));
    assert.deepEqual(failedIds(response), MALFORMED_ACTION_EVENTS.map((_, i) => `bad-${i}`));
    assert.deepEqual(calls.map(call => call.event), [action(), event()]);
    const refused = decisions.filter(d => !d.ok).map(({ action: decided, reason, poison }) => [decided, reason, poison]);
    assert.deepEqual(refused, MALFORMED_ACTION_EVENTS.map(() => ["dead_letter", "invalid_event", true]));
    assert.doesNotMatch(inspect([response, decisions], { depth: 9 }), /canary|availability/i);
  });
});
