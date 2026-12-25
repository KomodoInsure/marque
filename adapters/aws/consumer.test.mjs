// The SQS analytics consumer: the token from Secrets Manager, delivery through the real HTTP sink
// to a loopback collector, the environment-configured Lambda entrypoint, and PostHog as the
// destination, through the real PostHog sink and a fake fetch. Offline: every AWS client is a fake,
// and only 127.0.0.1 is contacted. integration/aws-queue.test.mjs runs the
// packaged consumer end to end.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { register } from "node:module";
import { inspect } from "node:util";
import {
  CONSUMER_DEFAULTS, consumerConfigFromEnv, createConsumerHandler, createSecretsManagerTokenProvider, handler as envHandler,
} from "./consumer.mjs";
import { derivePostHogEventUuid } from "../../analytics/posthog.mjs";
import { createQueueEnvelope, serializeQueueEnvelope } from "../../analytics/queue.mjs";
import { createActionEvent } from "../../analytics/schema.mjs";

const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:marque/CANARY-secret-AbCdEf";
const TOKEN = "CANARY-token-old";
const ROTATED = "CANARY-token-new";
const TIMEOUT = { timeout: 30_000 };

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const never = () => new Promise(() => {});
const remaining = (ms) => ({ getRemainingTimeInMillis: () => ms, awsRequestId: "CANARY-request" });

// Every test runs under this: nothing in this file may leave a rejection unhandled.
const unhandled = [];
const onUnhandled = (reason) => unhandled.push(reason);
process.on("unhandledRejection", onUnhandled);
after(async () => {
  await wait(50);
  process.off("unhandledRejection", onUnhandled);
  assert.deepEqual(unhandled, []);
});

/** Nothing private: no secret, URL, ARN, page, key, message ID, receipt, body or error text. */
function assertClean(value, label = "") {
  const text = typeof value === "string" ? value : inspect(value, { depth: 10 });
  assert.doesNotMatch(text, /CANARY|https?:\/\/|arn:aws|127\.0\.0\.1|123456789012|\/pricing|stored-key|message-|receipt-|Claude|site\.example|ph[cx]_|marque\.(response|queue)/, label);
}

function configError(fn, label) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TypeError, `${label}: ${error}`);
    assertClean(error.message, label);
    return /^marque: /.test(error.message);
  }, label);
}

// --- Secrets Manager -----------------------------------------------------------------

/** A Secrets Manager SDK module whose one client answers with `reply(input)`. */
function fakeSecretsSdk(reply = () => ({ SecretString: TOKEN })) {
  const log = { loads: 0, clients: [], requests: [] };
  class GetSecretValueCommand { constructor(input) { this.input = input; } }
  class SecretsManagerClient {
    constructor(config) { log.clients.push(config); }
    async send(command, options) {
      assert.ok(command instanceof GetSecretValueCommand);
      log.requests.push([command.input, options]);
      return reply(command.input);
    }
  }
  const sdk = { GetSecretValueCommand, SecretsManagerClient };
  return { log, sdk, loadSecretsSdk: async () => { log.loads++; return sdk; } };
}

describe("createSecretsManagerTokenProvider", () => {
  /** A provider on a clock the test moves, whose client answers from `secret.value`. */
  function setup(options = {}) {
    const secret = { value: TOKEN, requests: 0 };
    const clock = { ms: 1_000_000 };
    const secretsClient = {
      async getSecretValue() {
        secret.requests++;
        if (secret.value instanceof Error) throw secret.value;
        return { SecretString: secret.value };
      },
    };
    const provider = createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, secretsClient, now: () => clock.ms, ...options });
    return { provider, secret, clock };
  }

  test("bad options throw without quoting the ARN", () => {
    for (const options of [undefined, null, "CANARY"]) configError(() => createSecretsManagerTokenProvider(options), String(options));
    for (const secretArn of [
      undefined, null, "", "CANARY", 7, `${SECRET_ARN} `, `${SECRET_ARN}\n`, `${SECRET_ARN}*`, "arn:aws:secretsmanager:us-east-1:123456789012:secret:",
      "arn:aws:secretsmanager:us-east-1:*:secret:CANARY", "arn:aws:ssm:us-east-1:123456789012:parameter/CANARY",
    ]) configError(() => createSecretsManagerTokenProvider({ secretArn }), inspect(secretArn));
    for (const [option, values] of Object.entries({
      secretsClient: [{}, "CANARY"], loadSecretsSdk: ["CANARY"], GetSecretValueCommand: ["CANARY"], now: [7], region: ["", "CANARY region", null], cacheTtlMs: [-1, 1.5, "1"], refreshCooldownMs: [-1],
      endpoint: [
        "CANARY", "", null, 7, "http://secretsmanager.us-east-1.amazonaws.com", "https://u:CANARY@x.example", "http://127.0.0.1:4566",
        "https://x.example/?CANARY", "https://x.example/?", "https://x.example/#CANARY", "https://x.example/#", "https:\\\\x.example\\CANARY",
        " https://x.example/", "https://x.example/\n", "https://x.exa\tmple/", new URL("https://x.example/CANARY"),
      ],
    })) {
      for (const value of values) {
        configError(() => createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, [option]: value }), `${option} ${inspect(value)}`);
      }
    }
    createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, endpoint: "http://127.0.0.1:4566", allowLoopbackHttp: true });
  });

  test("the SDK loads with the first read, and one client serves every later one", async () => {
    const { log, loadSecretsSdk } = fakeSecretsSdk();
    const provider = createSecretsManagerTokenProvider({
      secretArn: SECRET_ARN, loadSecretsSdk, region: "eu-west-1", endpoint: "https://secrets.internal.example", cacheTtlMs: 0, refreshCooldownMs: 0,
    });
    assert.equal(log.loads, 0);
    const { signal } = new AbortController();
    assert.equal(await provider.getToken({ signal }), TOKEN);
    assert.equal(await provider.getToken(), TOKEN);
    assert.deepEqual(log.clients, [{ region: "eu-west-1", endpoint: "https://secrets.internal.example" }]);
    assert.deepEqual(log.requests, [[{ SecretId: SECRET_ARN }, { abortSignal: signal }], [{ SecretId: SECRET_ARN }, {}]]);

    const bare = fakeSecretsSdk();
    await createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, loadSecretsSdk: bare.loadSecretsSdk }).getToken();
    assert.deepEqual(bare.log.clients, [{}], "without settings the SDK reads its own environment");
  });

  test("an injected client is used through send() or getSecretValue()", async () => {
    const { log, sdk, loadSecretsSdk } = fakeSecretsSdk();
    const sent = [];
    const viaSend = { async send(command) { assert.equal(this, viaSend); sent.push(command); return { SecretString: TOKEN }; } };
    assert.equal(await createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, secretsClient: viaSend, loadSecretsSdk }).getToken(), TOKEN);
    assert.ok(sent[0] instanceof sdk.GetSecretValueCommand);
    assert.deepEqual([sent[0].input, log.clients], [{ SecretId: SECRET_ARN }, []]);

    const viaMethod = { async getSecretValue(input, options) { assert.equal(this, viaMethod); sent.push([input, options]); return { SecretString: TOKEN }; } };
    const { signal } = new AbortController();
    const provider = createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, secretsClient: viaMethod, loadSecretsSdk: () => assert.fail("not needed") });
    assert.equal(await provider.getToken({ signal }), TOKEN);
    assert.deepEqual(sent[1], [{ SecretId: SECRET_ARN }, { abortSignal: signal }]);

    // Neither needs the SDK: its SecretsManager class, which has both methods, or a client with its command class.
    const loadNothing = () => assert.fail("not needed");
    const both = { send: () => assert.fail("getSecretValue() comes first"), getSecretValue: async () => ({ SecretString: TOKEN }) };
    for (const options of [{ secretsClient: both }, { secretsClient: both, loadSecretsSdk: loadNothing }, { secretsClient: viaSend, GetSecretValueCommand: sdk.GetSecretValueCommand, loadSecretsSdk: loadNothing }]) {
      const direct = createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, ...options });
      assert.deepEqual([await direct.getToken(), direct.lastReason()], [TOKEN, null]);
    }
  });

  test("the token is cached for cacheTtlMs, and concurrent reads share one request", async () => {
    const { provider, secret, clock } = setup({ cacheTtlMs: 60_000, refreshCooldownMs: 0 });
    assert.deepEqual(await Promise.all([provider.getToken(), provider.getToken()]), [TOKEN, TOKEN]);
    clock.ms += 59_999;
    secret.value = ROTATED;
    assert.deepEqual([await provider.getToken(), secret.requests], [TOKEN, 1]);
    clock.ms += 1;
    assert.deepEqual([await provider.getToken(), secret.requests], [ROTATED, 2]);
    clock.ms -= 500_000; // a clock that went back does not extend the cache
    await provider.getToken();
    assert.equal(secret.requests, 3);
  });

  test("invalidate() reads a rotated secret, at most once per refreshCooldownMs", async () => {
    const { provider, secret, clock } = setup();
    await provider.getToken();
    for (let i = 0; i < 5; i++) {
      provider.invalidate();
      assert.equal(await provider.getToken(), TOKEN);
    }
    assert.equal(secret.requests, 1, "the cooldown protects Secrets Manager");
    secret.value = ROTATED;
    clock.ms += CONSUMER_DEFAULTS.refreshCooldownMs;
    assert.deepEqual([await provider.getToken(), secret.requests], [ROTATED, 2]);
    assert.deepEqual([await provider.getToken(), secret.requests, provider.lastReason()], [ROTATED, 2, null]);
  });

  test("a token that the collector refused is dropped when the secret cannot be read again", async () => {
    for (const [bad, reason] of [[`${ROTATED}\n`, "invalid_token"], ["", "missing_token"], [new Error(`CANARY ${SECRET_ARN}`), "secret_unavailable"]]) {
      const { provider, secret, clock } = setup();
      await provider.getToken();
      provider.invalidate();
      secret.value = bad;
      clock.ms += CONSUMER_DEFAULTS.refreshCooldownMs;
      for (let i = 0; i < 2; i++) assert.deepEqual([await provider.getToken(), provider.lastReason(), secret.requests], [undefined, reason, 2], "also within the cooldown");
      secret.value = ROTATED;
      clock.ms += CONSUMER_DEFAULTS.refreshCooldownMs;
      assert.deepEqual([await provider.getToken(), provider.lastReason()], [ROTATED, null]);
    }
  });

  test("a token that was not refused stays in use while the secret cannot be read again", async () => {
    const { provider, secret, clock } = setup({ cacheTtlMs: 1_000, refreshCooldownMs: 100 });
    await provider.getToken();
    for (const bad of [Object.assign(new Error(`CANARY ${SECRET_ARN}`), { name: "ThrottlingException" }), "", "bad token"]) {
      clock.ms += 5_000;
      secret.value = bad;
      assert.equal(await provider.getToken(), TOKEN);
    }
    assert.equal(secret.requests, 4);
    clock.ms += 5_000;
    secret.value = ROTATED;
    assert.equal(await provider.getToken(), ROTATED);
  });

  test("a secret that is not exactly a token is refused, never repaired", async () => {
    for (const [value, reason] of [
      [undefined, "missing_token"], [null, "missing_token"], ["", "missing_token"],
      [" ", "invalid_token"], ["\n", "invalid_token"], [`${TOKEN}\n`, "invalid_token"], [` ${TOKEN}`, "invalid_token"], ["two words", "invalid_token"],
      ['{"token": "CANARY"}', "invalid_token"], ["tökén", "invalid_token"], ["x".repeat(4097), "invalid_token"], [7, "invalid_token"],
      [new Error(`CANARY ${SECRET_ARN}`), "secret_unavailable"],
    ]) {
      const { provider, secret } = setup();
      secret.value = value;
      assert.deepEqual([await provider.getToken(), provider.lastReason()], [undefined, reason], inspect(value));
      assertClean(provider.lastReason());
      await provider.getToken();
      assert.equal(secret.requests, 1, "a bad secret is not read again within the cooldown");
    }
    for (const reply of [undefined, null, { SecretBinary: new Uint8Array(3) }]) {
      const provider = createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, secretsClient: { getSecretValue: async () => reply } });
      assert.deepEqual([await provider.getToken(), provider.lastReason()], [undefined, "missing_token"]);
    }
  });

  test("an aborted read ends at once, leaves no listener, and its late rejection is contained", async () => {
    let failLate;
    const secretsClient = { getSecretValue: () => new Promise((_, reject) => { failLate = () => reject(new Error(`CANARY ${SECRET_ARN}`)); }) };
    const provider = createSecretsManagerTokenProvider({ secretArn: SECRET_ARN, secretsClient, refreshCooldownMs: 0 });
    const controller = new AbortController();
    const pending = provider.getToken({ signal: controller.signal });
    assert.equal(getEventListeners(controller.signal, "abort").length, 1);
    controller.abort(new Error("CANARY"));
    assert.deepEqual([await pending, provider.lastReason()], [undefined, "secret_unavailable"]);
    failLate();
    await wait(10);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);

    // Already aborted before the read started.
    assert.equal(await provider.getToken({ signal: AbortSignal.abort() }), undefined);
    failLate();

    // A read that finishes leaves no listener on a signal that lives on.
    const { provider: quick } = setup();
    const { signal } = new AbortController();
    assert.equal(await quick.getToken({ signal }), TOKEN);
    assert.equal(getEventListeners(signal, "abort").length, 0);
  });
});

// --- Handler ---------------------------------------------------------------------------

const event = {
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "aws", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345,
};
const keyOf = (id) => `stored-key-${id}`;
const record = (id, overrides = {}) => ({
  messageId: `message-${id}`, receiptHandle: `receipt-${id}`, attributes: { ApproximateReceiveCount: "1" },
  body: serializeQueueEnvelope(createQueueEnvelope(event, { idempotencyKey: keyOf(id) })), ...overrides,
});
const batchOf = (...ids) => ({ Records: ids.map((id) => (typeof id === "string" ? record(id) : id)) });
const failing = (...ids) => ({ batchItemFailures: ids.map((id) => ({ itemIdentifier: `message-${id}` })) });

/**
 * A loopback collector. It answers 401 to any token but `state.token`, then as `state.respond`
 * says: an HTTP status, or `[status, headers]`. By default 201 with the key echoed, the only ACK.
 */
async function startCollector(t) {
  const state = { token: TOKEN, respond: () => 201, requests: [] };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const key = req.headers["idempotency-key"];
    state.requests.push({ key, body, authorization: req.headers.authorization });
    let answer = req.headers.authorization === `Bearer ${state.token}` ? state.respond(key, state.requests.length) : 401;
    if (!Array.isArray(answer)) answer = [answer, answer < 300 ? { "Idempotency-Key": key } : {}];
    res.writeHead(...answer).end("CANARY collector response");
  });
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  state.url = `http://127.0.0.1:${server.address().port}/v1/events?CANARY=url`;
  return state;
}

/** A consumer for `collector`, with quick retries, that keeps its log lines. */
function setupConsumer(collectorUrl, options = {}) {
  const lines = [];
  const consume = createConsumerHandler({
    collectorUrl, allowLoopbackHttp: true, httpBaseDelayMs: 0, onLog: (line) => { lines.push(line); },
    ...(options.secretArn || options.getToken ? {} : { token: TOKEN }), ...options,
  });
  return { consume, lines, logs: () => lines.map((line) => { assertClean(line, line); return JSON.parse(line); }) };
}

const LOG = { source: "marque-analytics-consumer", level: "error" };

describe("createConsumerHandler", () => {
  test("bad options throw without quoting the URL, the token or the ARN", () => {
    const good = { collectorUrl: "https://collector.example/v1/events", token: TOKEN };
    for (const deps of [undefined, null, "CANARY", {}]) configError(() => createConsumerHandler(deps), inspect(deps));
    for (const [option, values] of Object.entries({
      collectorUrl: [undefined, "", "CANARY", "http://collector.example/CANARY", "https://u:CANARY@collector.example", "https://collector.example/#CANARY", "http://127.0.0.1/CANARY"],
      token: ["", "CANARY token", `${TOKEN}\n`, 7], getToken: ["CANARY"], concurrency: [0, 11], minRemainingMs: [-1], httpTimeoutMs: [0], httpMaxRetries: [6],
      stopOnDefer: ["CANARY"], unwrapSnsEnvelope: [1], expectedTopicArn: ["CANARY"], onLog: [1], onError: ["CANARY"], onDelivery: [1], onBatchResult: [1],
    })) {
      for (const value of values) configError(() => createConsumerHandler({ ...good, [option]: value }), `${option} ${inspect(value)}`);
    }
    configError(() => createConsumerHandler({ collectorUrl: good.collectorUrl }), "no token source");
    configError(() => createConsumerHandler({ collectorUrl: good.collectorUrl, secretArn: "CANARY" }), "a bad ARN");
    const createSink = () => async () => assert.fail("not used");
    configError(() => createConsumerHandler({ ...good, createSink }), "two destinations");
    for (const bad of ["CANARY", () => undefined]) configError(() => createConsumerHandler({ token: TOKEN, createSink: bad }), "not a sink");
    configError(() => createConsumerHandler({ token: TOKEN, createSink, isValidToken: () => false }), "not a token of that destination");
  });

  test("both handlers take at most one declared argument, as Lambda expects of an async handler", () => {
    assert.ok(envHandler.length <= 1);
    assert.ok(createConsumerHandler({ collectorUrl: "https://collector.example/", token: TOKEN }).length <= 1);
  });

  test("a confirmed batch is acknowledged silently, each event sent once with its stored key", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    const { consume, lines } = setupConsumer(collector.url);
    for (const status of [201, 200, 204]) {
      collector.requests.length = 0;
      collector.respond = () => status;
      assert.deepEqual(await consume(batchOf("a", "b", "c"), remaining(30_000)), failing());
      assert.deepEqual(collector.requests.map(({ key }) => key).sort(), ["a", "b", "c"].map(keyOf));
      for (const { body, authorization } of collector.requests) {
        assert.equal(body, JSON.stringify(event));
        assert.equal(authorization, `Bearer ${TOKEN}`);
      }
    }
    assert.deepEqual(lines, []);
  });

  test("a 200 that does not echo the key is not an ACK: the record stays", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    const { consume, logs } = setupConsumer(collector.url, { concurrency: 1 });
    for (const headers of [{}, { "Idempotency-Key": "CANARY-another-key" }]) {
      collector.respond = () => [200, headers];
      assert.deepEqual(await consume(batchOf("a", "b")), failing("a", "b"));
    }
    assert.equal(collector.requests.length, 2, "the first one stops each batch");
    const line = {
      ...LOG, code: "delivery_failed", total: 2, delivered: 0, failed: 2, retried: 1, deferred: 1, deadLettered: 0,
      reasons: { unconfirmed_ack: 1, batch_aborted_on_defer: 1 },
    };
    assert.deepEqual(logs(), [line, line]);
    const lenient = setupConsumer(collector.url, { requireAckHeader: false });
    assert.deepEqual(await lenient.consume(batchOf("a")), failing(), "only the caller can loosen this");
  });

  test("a 503 is retried, and the record stays if it persists", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    const { consume, logs, lines } = setupConsumer(collector.url);
    collector.respond = (key) => (key === keyOf("down") ? 503 : 201);
    assert.deepEqual(await consume(batchOf("ok", "down", record("poison", { body: "{CANARY" }))), failing("down", "poison"));
    assert.equal(collector.requests.filter(({ key }) => key === keyOf("down")).length, 1 + CONSUMER_DEFAULTS.httpMaxRetries);
    assert.deepEqual(logs(), [{
      ...LOG, code: "delivery_failed", total: 3, delivered: 1, failed: 2, retried: 1, deferred: 0, deadLettered: 0,
      reasons: { server_error: 1, invalid_json: 1 },
    }]);
    // Recovered within the attempt's own retry.
    lines.length = collector.requests.length = 0;
    collector.respond = (_, count) => (count === 1 ? 503 : 201);
    assert.deepEqual(await consume(batchOf("down")), failing());
    assert.deepEqual(collector.requests.map(({ key }) => key), [keyOf("down"), keyOf("down")]);
    assert.deepEqual(lines, []);
  });

  test("a 401 stops the batch, and the next invocation delivers with the rotated secret", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    const secret = { value: TOKEN, requests: 0 };
    const clock = { offset: 0 };
    const { consume, logs } = setupConsumer(collector.url, {
      secretArn: SECRET_ARN, concurrency: 1, now: () => Date.now() + clock.offset,
      secretsClient: { async getSecretValue() { secret.requests++; return { SecretString: secret.value }; } },
    });
    assert.deepEqual(await consume(batchOf("a")), failing());

    collector.token = secret.value = ROTATED;
    assert.deepEqual(await consume(batchOf("b", "c")), failing("b", "c"));
    assert.deepEqual(await consume(batchOf("b", "c")), failing("b", "c"), "still within the refresh cooldown");
    assert.equal(secret.requests, 1);
    // The new secret was stored with a trailing newline. The refused token is not tried again.
    secret.value = `${ROTATED}\n`;
    clock.offset += CONSUMER_DEFAULTS.refreshCooldownMs;
    assert.deepEqual(await consume(batchOf("b", "c")), failing("b", "c"));
    secret.value = ROTATED;
    clock.offset += CONSUMER_DEFAULTS.refreshCooldownMs;
    assert.deepEqual(await consume(batchOf("b", "c")), failing());
    assert.equal(secret.requests, 3);
    assert.deepEqual(collector.requests.map(({ key, authorization }) => [key, authorization.slice(-3)]), [
      [keyOf("a"), "old"], [keyOf("b"), "old"], [keyOf("b"), "old"], [keyOf("b"), "new"], [keyOf("c"), "new"],
    ]);
    const line = { ...LOG, code: "delivery_failed", total: 2, delivered: 0, failed: 2, retried: 1, deferred: 1, deadLettered: 0, reasons: { auth_failed: 1, batch_aborted_on_defer: 1 } };
    assert.deepEqual(logs(), [line, line, { ...LOG, code: "invalid_token", total: 2, delivered: 0, failed: 2, retried: 0, deferred: 0, deadLettered: 0 }]);
  });

  test("without a token nothing is sent, every record stays and the log says why", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    const failed = { total: 2, delivered: 0, failed: 2, retried: 0, deferred: 0, deadLettered: 0 };
    const secretsClient = (reply) => ({ getSecretValue: async () => reply() });
    const denied = () => { throw Object.assign(new Error(`CANARY ${SECRET_ARN}`), { name: "AccessDeniedException" }); };
    for (const [options, code] of [
      [{ getToken: () => undefined }, "missing_token"],
      [{ getToken: async () => "" }, "missing_token"],
      [{ getToken: async () => "CANARY token" }, "invalid_token"],
      [{ getToken: denied }, "secret_unavailable"],
      [{ getToken: async () => denied() }, "secret_unavailable"],
      [{ secretArn: SECRET_ARN, secretsClient: secretsClient(denied) }, "secret_unavailable"],
      [{ secretArn: SECRET_ARN, secretsClient: secretsClient(() => ({})) }, "missing_token"],
      [{ secretArn: SECRET_ARN, secretsClient: secretsClient(() => ({ SecretString: `${TOKEN}\n` })) }, "invalid_token"],
    ]) {
      const errors = [];
      const { consume, logs } = setupConsumer(collector.url, { ...options, onError: (e) => { errors.push(e); throw new Error("CANARY hook"); } });
      assert.deepEqual(await consume(batchOf("a", "b"), remaining(30_000)), failing("a", "b"), code);
      assert.deepEqual(logs(), [{ ...LOG, code, ...failed }]);
      assert.deepEqual(errors, [{ ok: false, reason: code }]);
    }
    assert.equal(collector.requests.length, 0);
  });

  test("a hanging token read ends minRemainingMs before the Lambda timeout, also if it fails later", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    const late = []; // rejects each read, once its batch has returned
    const failLate = () => new Promise((_, reject) => { late.push(() => reject(new Error(`CANARY ${SECRET_ARN}`))); });
    for (const hang of [never, failLate]) {
      for (const options of [{ getToken: hang }, { secretArn: SECRET_ARN, secretsClient: { getSecretValue: hang } }]) {
        const { consume, logs } = setupConsumer(collector.url, options);
        const startedAt = performance.now();
        assert.deepEqual(await consume(batchOf("a", "b"), remaining(CONSUMER_DEFAULTS.minRemainingMs + 40)), failing("a", "b"));
        assert.ok(performance.now() - startedAt < 4_000, "not the 5 s limit for a read without a deadline");
        assert.equal(logs()[0].code, "secret_unavailable");
      }
    }
    assert.equal(late.length, 2);
    for (const reject of late) reject();
    await wait(0); // after() checks that the late rejections were contained

    const { consume, logs } = setupConsumer(collector.url, { getToken: () => assert.fail("no time to read it") });
    for (const ms of [CONSUMER_DEFAULTS.minRemainingMs, 0]) assert.deepEqual(await consume(batchOf("a"), remaining(ms)), failing("a"));
    assert.deepEqual(logs().map(({ code, total, failed }) => [code, total, failed]), [["no_time_remaining", 1, 1], ["no_time_remaining", 1, 1]]);
    assert.equal(collector.requests.length, 0);
  });

  test("a collector that hangs ends before the Lambda timeout, with the finished records acknowledged", TIMEOUT, async () => {
    let release;
    const responded = new Promise((resolve) => { release = resolve; });
    const fetch = async (_, { headers }) => {
      if (headers["Idempotency-Key"] === keyOf("hangs")) await responded;
      return new Response(null, { status: 201, headers: { "Idempotency-Key": headers["Idempotency-Key"] } });
    };
    const { consume, logs } = setupConsumer("https://collector.example/CANARY", { fetch, minRemainingMs: 20 });
    assert.deepEqual(await consume(batchOf("ok", "hangs"), remaining(220)), failing("hangs"));
    release(); // the sink's own 3 s timeout ends with it
    assert.deepEqual(logs(), [{
      ...LOG, code: "deadline_exceeded", total: 2, delivered: 1, failed: 1, retried: 0, deferred: 0, deadLettered: 0, reasons: {},
    }]);
  });

  test("hooks see every decision, and none of them can affect the response", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    collector.respond = (key) => (key === keyOf("down") ? 503 : 201);
    const seen = { onDelivery: [], onError: [], onBatchResult: [] };
    const hooks = Object.fromEntries(Object.entries(seen).map(([name, list]) => [name, (value) => { list.push(value); throw new Error("CANARY"); }]));
    for (const onLog of [() => { throw new Error("CANARY"); }, () => Promise.reject(new Error("CANARY"))]) {
      const { consume } = setupConsumer(collector.url, { ...hooks, onLog });
      assert.deepEqual(await consume(batchOf("ok", "down")), failing("down"));
    }
    assert.deepEqual([seen.onDelivery.length, seen.onError.length, seen.onBatchResult.length], [4, 2, 2]);
  });

  test("events without records do nothing", async () => {
    const { consume, lines } = setupConsumer("https://collector.example/", { getToken: () => assert.fail("nothing to deliver") });
    for (const malformed of [undefined, null, {}, { Records: null }, { Records: [] }, { Records: [null, {}, { messageId: 7 }] }]) {
      assert.deepEqual(await consume(malformed), failing(), inspect(malformed));
    }
    assert.deepEqual(lines, []);
  });
});

// --- Lambda entrypoint -------------------------------------------------------------------

describe("handler(event) configured from the environment", () => {
  const URL_VAR = "MARQUE_ANALYTICS_COLLECTOR_URL";
  const ARN_VAR = "MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN";

  /** Run `fn` with only `env` among the MARQUE_ variables, and every console line captured. */
  async function withEnv(env, fn) {
    const saved = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("MARQUE_")));
    const clear = () => { for (const name of Object.keys(process.env)) if (name.startsWith("MARQUE_")) delete process.env[name]; };
    const levels = ["log", "info", "warn", "error", "debug"];
    const savedConsole = Object.fromEntries(levels.map((level) => [level, console[level]]));
    const lines = [];
    for (const level of levels) console[level] = (...args) => { lines.push([level, ...args]); };
    clear();
    Object.assign(process.env, env);
    try {
      await fn(lines);
    } finally {
      clear();
      Object.assign(process.env, saved);
      Object.assign(console, savedConsole);
    }
    return lines;
  }

  const SDK_SLOT = "marqueFakeSecretsSdk";
  let sdkRegistered = false;

  /**
   * Resolve the Secrets Manager client to a module whose classes come from globalThis[SDK_SLOT] at each `new`.
   * Once per process: a register() hook cannot be removed (registerHooks() is missing from Node 22.0.0).
   */
  function registerSdk() {
    if (sdkRegistered) return;
    sdkRegistered = true;
    const source = `const make = (name) => function (...args) {
      const sdk = globalThis.${SDK_SLOT};
      if (!sdk) throw Object.assign(new Error("No fake AWS SDK in this test"), { code: "ERR_MODULE_NOT_FOUND" });
      return new sdk[name](...args);
    };
    export const [SecretsManagerClient, GetSecretValueCommand] = ["SecretsManagerClient", "GetSecretValueCommand"].map(make);`;
    const url = `data:text/javascript,${encodeURIComponent(source)}`;
    const hook = `export const resolve = async (specifier, context, next) => (specifier === "@aws-sdk/client-secrets-manager"
      ? { url: ${JSON.stringify(url)}, format: "module", shortCircuit: true } : next(specifier, context));`;
    register(`data:text/javascript,${encodeURIComponent(hook)}`);
  }

  /** Stand in for the SDK the Lambda runtime provides, so that the default import() never leaves this process. */
  function provideSdk(t, reply) {
    const { log, sdk } = fakeSecretsSdk(reply);
    registerSdk();
    globalThis[SDK_SLOT] = sdk;
    t.after(() => { delete globalThis[SDK_SLOT]; });
    return log;
  }

  test("a missing or invalid setting keeps every record and names only what is missing", async () => {
    const good = { [URL_VAR]: "https://collector.example/CANARY", [ARN_VAR]: SECRET_ARN };
    for (const [env, missing] of [
      [{}, [URL_VAR, ARN_VAR]],
      [{ [URL_VAR]: good[URL_VAR] }, [ARN_VAR]],
      [{ [ARN_VAR]: SECRET_ARN }, [URL_VAR]],
      [{ [URL_VAR]: "", [ARN_VAR]: SECRET_ARN }, [URL_VAR]],
      [{ ...good, [URL_VAR]: "http://collector.example/CANARY" }, []],
      [{ ...good, [URL_VAR]: "https://u:CANARY@collector.example/" }, []],
      [{ ...good, [ARN_VAR]: "CANARY" }, []],
      [{ ...good, MARQUE_ANALYTICS_UNWRAP_SNS: "true", MARQUE_ANALYTICS_EXPECTED_TOPIC_ARN: "CANARY" }, []],
    ]) {
      const lines = await withEnv(env, async () => {
        for (let i = 0; i < 2; i++) assert.deepEqual(await envHandler(batchOf("a", "b"), remaining(30_000)), failing("a", "b"));
        assert.deepEqual(await envHandler(null), failing());
      });
      const line = { ...LOG, code: "config_invalid", total: 2, delivered: 0, failed: 2, retried: 0, deferred: 0, deadLettered: 0, missing };
      assert.deepEqual(lines.map(([level, text, ...rest]) => { assertClean(text.replaceAll(/MARQUE_\w+/g, ""), text); return [level, JSON.parse(text), ...rest]; }),
        [["error", line], ["error", line], ["error", { ...line, total: 0, failed: 0 }]]);
    }
  });

  test("a valid environment delivers with the token from the runtime's SDK, and logs only failures", TIMEOUT, async (t) => {
    const collector = await startCollector(t);
    const log = provideSdk(t);
    const env = {
      [URL_VAR]: collector.url, [ARN_VAR]: SECRET_ARN, MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP: "true", MARQUE_ANALYTICS_HTTP_MAX_RETRIES: "0",
      MARQUE_ANALYTICS_AWS_REGION: "eu-west-1",
    };
    const lines = await withEnv(env, async () => {
      assert.deepEqual(await envHandler(batchOf("a", "b"), remaining(30_000)), failing());
      assert.deepEqual(await envHandler(batchOf("c"), remaining(30_000)), failing());
    });
    assert.deepEqual(lines, [], "a clean batch is silent");
    assert.deepEqual([log.clients, log.requests.length], [[{ region: "eu-west-1" }], 1], "the token is cached across invocations");
    assert.equal(log.requests[0][0].SecretId, SECRET_ARN);

    collector.respond = () => 503;
    const failures = await withEnv(env, async () => {
      assert.deepEqual(await envHandler(batchOf("a", record("json", { body: "CANARY" })), remaining(30_000)), failing("a", "json"));
    });
    assert.equal(failures.length, 1);
    const [level, text] = failures[0];
    assertClean(text);
    assert.deepEqual([level, JSON.parse(text)], ["error", {
      ...LOG, code: "delivery_failed", total: 2, delivered: 0, failed: 2, retried: 1, deferred: 0, deadLettered: 0,
      reasons: { server_error: 1, invalid_json: 1 },
    }]);
    assert.equal(collector.requests.length, 4, "MARQUE_ANALYTICS_HTTP_MAX_RETRIES=0");
  });

  test("a Secrets Manager outage keeps every record", TIMEOUT, async (t) => {
    provideSdk(t, () => { throw Object.assign(new Error(`CANARY ${SECRET_ARN}`), { name: "InternalServiceError" }); });
    const env = { [URL_VAR]: "https://collector.example/CANARY", [ARN_VAR]: SECRET_ARN };
    const lines = await withEnv(env, async () => assert.deepEqual(await envHandler(batchOf("a"), remaining(30_000)), failing("a")));
    assertClean(lines[0][1]);
    assert.deepEqual([lines.length, JSON.parse(lines[0][1]).code], [1, "secret_unavailable"]);
  });

  test("numbers out of range take their defaults, and the topic check needs unwrapping", () => {
    const defaults = consumerConfigFromEnv({});
    const { httpTimeoutMs, httpMaxRetries, httpMaxTotalMs, concurrency, minRemainingMs } = CONSUMER_DEFAULTS;
    assert.deepEqual(defaults, {
      collectorUrl: undefined, secretArn: undefined, httpTimeoutMs, httpMaxRetries, httpMaxTotalMs, concurrency, minRemainingMs,
      unwrapSnsEnvelope: false, expectedTopicArn: undefined, allowLoopbackHttp: false, region: undefined, endpoint: undefined,
    });
    const names = {
      MARQUE_ANALYTICS_HTTP_TIMEOUT_MS: ["httpTimeoutMs", "1500", ["0", "30001"]], MARQUE_ANALYTICS_HTTP_MAX_RETRIES: ["httpMaxRetries", "0", ["6"]],
      MARQUE_ANALYTICS_HTTP_MAX_TOTAL_MS: ["httpMaxTotalMs", "60000", ["0", "60001"]], MARQUE_ANALYTICS_CONSUMER_CONCURRENCY: ["concurrency", "10", ["0", "11"]],
      MARQUE_ANALYTICS_MIN_REMAINING_MS: ["minRemainingMs", "0", ["900001"]],
    };
    for (const [name, [option, valid, invalid]] of Object.entries(names)) {
      assert.equal(consumerConfigFromEnv({ [name]: valid })[option], Number(valid), name);
      for (const value of [...invalid, "", "-1", "1.5", "1e3", " 1", "CANARY"]) assert.equal(consumerConfigFromEnv({ [name]: value })[option], defaults[option], `${name}=${value}`);
    }
    const topic = "arn:aws:sns:us-east-1:123456789012:t";
    assert.equal(consumerConfigFromEnv({ MARQUE_ANALYTICS_EXPECTED_TOPIC_ARN: topic }).expectedTopicArn, undefined);
    const unwrapping = consumerConfigFromEnv({ MARQUE_ANALYTICS_UNWRAP_SNS: "true", MARQUE_ANALYTICS_EXPECTED_TOPIC_ARN: topic });
    assert.deepEqual([unwrapping.unwrapSnsEnvelope, unwrapping.expectedTopicArn], [true, topic]);
    for (const value of ["TRUE", "1", ""]) assert.equal(consumerConfigFromEnv({ MARQUE_ANALYTICS_ALLOW_LOOPBACK_HTTP: value }).allowLoopbackHttp, false);
  });

  // --- PostHog -----------------------------------------------------------------------------

  const PROJECT_TOKEN = "phc_CANARY-project";
  const POSTHOG_ENV = {
    MARQUE_ANALYTICS_DESTINATION: "posthog", MARQUE_ANALYTICS_POSTHOG_HOST: "https://eu.i.posthog.com",
    MARQUE_ANALYTICS_POSTHOG_SITE_ID: "site.example", MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN: SECRET_ARN,
  };
  const COLLECTOR_ENV = { [URL_VAR]: "https://collector.example/CANARY", [ARN_VAR]: SECRET_ARN };
  const FAILED = { ...LOG, code: "delivery_failed", total: 1, delivered: 0, failed: 1, retried: 0, deferred: 0, deadLettered: 0 };

  /** Answer every fetch of the test with `state.respond(body, init)`, by default PostHog's own confirmation. */
  function startPostHog(t) {
    const state = { respond: () => Response.json({ status: "Ok" }), requests: [] };
    const realFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = realFetch; });
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), "https://eu.i.posthog.com/i/v0/e/", "nothing else is ever contacted");
      state.requests.push(init.body);
      return state.respond(JSON.parse(init.body), init);
    };
    return state;
  }

  /** Deliver one batch with the environment `env`, and return the parsed log lines. */
  async function consumeWith(env, batch, expected) {
    const lines = await withEnv(env, async () => assert.deepEqual(await envHandler(batch, remaining(30_000)), expected));
    return lines.map(([level, text]) => { assert.equal(level, "error"); assertClean(text.replaceAll(/MARQUE_\w+/g, ""), text); return JSON.parse(text); });
  }
  /** Each call is a new environment to the handler, as after a deployment: no token is cached from another test. */
  const posthogEnv = (overrides = {}) => ({ ...POSTHOG_ENV, MARQUE_ANALYTICS_AWS_REGION: `test-${process.hrtime.bigint()}`, ...overrides });

  test("one destination: a missing, foreign or unknown setting keeps every record and sends nothing", async (t) => {
    const { requests } = startPostHog(t);
    const { MARQUE_ANALYTICS_DESTINATION: _, ...settings } = POSTHOG_ENV;
    const names = Object.keys(settings);
    const collectorNames = [URL_VAR, ARN_VAR];
    for (const [env, missing, conflicting] of [
      [{ MARQUE_ANALYTICS_DESTINATION: "posthog" }, names],
      ...names.map((name) => [{ ...POSTHOG_ENV, [name]: "" }, [name]]),
      // Settings of PostHog without choosing it: neither PostHog nor the collector is guessed.
      [settings, collectorNames, names],
      [{ ...COLLECTOR_ENV, ...settings }, [], names],
      ...names.map((name) => [{ ...COLLECTOR_ENV, MARQUE_ANALYTICS_DESTINATION: "collector", [name]: settings[name] }, [], [name]]),
      [{ ...POSTHOG_ENV, ...COLLECTOR_ENV }, [], collectorNames],
      ...collectorNames.map((name) => [{ ...POSTHOG_ENV, [name]: COLLECTOR_ENV[name] }, [], [name]]),
      ...["PostHog", "posthog ", "collector,posthog", "constructor", "CANARY"].map((value) => [{ ...POSTHOG_ENV, MARQUE_ANALYTICS_DESTINATION: value }, []]),
      [{ ...POSTHOG_ENV, MARQUE_ANALYTICS_POSTHOG_HOST: "http://eu.i.posthog.com" }, []],
      [{ ...POSTHOG_ENV, MARQUE_ANALYTICS_POSTHOG_HOST: "https://u:CANARY@eu.i.posthog.com" }, []],
      [{ ...POSTHOG_ENV, MARQUE_ANALYTICS_POSTHOG_SITE_ID: "https://site.example/CANARY" }, []],
      [{ ...POSTHOG_ENV, MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN: PROJECT_TOKEN }, []], // the token in place of its secret
    ]) {
      const label = inspect(env);
      assert.deepEqual(await consumeWith(env, batchOf("a", "b"), failing("a", "b")),
        [{ ...FAILED, code: "config_invalid", total: 2, failed: 2, missing, ...(conflicting ? { conflicting } : {}) }], label);
    }
    configError(() => consumerConfigFromEnv({ ...POSTHOG_ENV, ...COLLECTOR_ENV }), "conflict");
    configError(() => consumerConfigFromEnv({ MARQUE_ANALYTICS_DESTINATION: "CANARY" }), "unknown destination");
    assert.equal(requests.length, 0);
    // The default, named or not, is the collector.
    assert.deepEqual(consumerConfigFromEnv({ ...COLLECTOR_ENV, MARQUE_ANALYTICS_DESTINATION: "collector" }), consumerConfigFromEnv(COLLECTOR_ENV));
  });

  test("PostHog gets each kind of event once, as its own event, named by the stored key", TIMEOUT, async (t) => {
    const posthog = startPostHog(t);
    const log = provideSdk(t, () => ({ SecretString: PROJECT_TOKEN }));
    const { ts, environment, adapter, page } = event;
    const agent = { schema: "marque.agent.v1", family: "GPTBot", kind: "training", verification: "claimed", prefersMarkdown: false };
    const observation = {
      schema: "marque.agent_observation.v1", ts, environment, adapter, page, agent, format: "html", result: "original", reason: "crawler_not_eligible",
      htmlBytesBefore: null, htmlBytesAfter: null,
    };
    const action = (stage, reader, format, outcome) => createActionEvent({ ts, environment, adapter, page, action: "check_stock", stage, reader, format, outcome });
    const events = {
      response: event, observation,
      exposure: action("exposure", "Claude-User", "html"), invocation: action("invocation"), outcome: action("outcome", null, null, "success"), conversion: action("conversion"),
    };
    const uuidKey = "0B6E1F52-7C1D-4E0A-9B52-3F1C8D2A6E44";
    const batch = { Records: Object.entries(events).map(([id, value]) => record(id, {
      body: serializeQueueEnvelope(createQueueEnvelope(value, { idempotencyKey: id === "response" ? uuidKey : keyOf(id) })),
    })) };
    const env = posthogEnv();
    for (let delivery = 0; delivery < 2; delivery++) assert.deepEqual(await consumeWith(env, structuredClone(batch), failing()), [], "a clean batch is silent");
    assert.equal(log.requests.length, 1, "the token is cached across invocations");

    const [first, replayed] = [posthog.requests.slice(0, 6), posthog.requests.slice(6)];
    assert.deepEqual(replayed.toSorted(), first.toSorted(), "a replay sends the same bytes, UUID and timestamp included");
    const byUuid = new Map(first.map((body) => JSON.parse(body)).map((sent) => [sent.uuid, sent]));
    assert.equal(byUuid.size, 6);
    for (const [id, name, source, own] of [
      ["response", "marque_reader_response", "Claude-User", { marque_reader: "Claude-User", marque_result: "compact", marque_html_bytes_saved: 6412 - 2345 }],
      ["observation", "marque_agent_observation", "agent:GPTBot", { marque_agent_family: "GPTBot", marque_reason: "crawler_not_eligible" }],
      ["exposure", "marque_action", "action:exposure", { marque_action: "check_stock", marque_action_stage: "exposure", marque_reader: "Claude-User" }],
      ["invocation", "marque_action", "action:invocation", { marque_action_stage: "invocation" }],
      ["outcome", "marque_action", "action:outcome", { marque_action_stage: "outcome", marque_action_outcome: "success" }],
      ["conversion", "marque_action", "action:conversion", { marque_action_stage: "conversion" }],
    ]) {
      const sent = byUuid.get(id === "response" ? uuidKey.toLowerCase() : await derivePostHogEventUuid(keyOf(id)));
      assert.deepEqual([sent.event, sent.distinct_id, sent.api_key, sent.timestamp], [name, `marque:v1:site.example:production:${source}`, PROJECT_TOKEN, ts], id);
      for (const [key, value] of Object.entries({ marque_schema: events[id].schema, marque_site: "site.example", marque_page: page, $process_person_profile: false, ...own })) {
        assert.equal(sent.properties[key], value, `${id} ${key}`);
      }
    }
  });

  test("AnalyticsEnv reaches PostHog as the event's own environment, never the consumer's guess", TIMEOUT, async (t) => {
    const posthog = startPostHog(t);
    provideSdk(t, () => ({ SecretString: PROJECT_TOKEN }));
    // Both at once, as in a queue that still holds events from before AnalyticsEnv changed.
    const batch = { Records: ["production", "test"].map((environment) => record(environment, {
      body: serializeQueueEnvelope(createQueueEnvelope({ ...event, environment }, { idempotencyKey: keyOf(environment) })),
    })) };
    assert.deepEqual(await consumeWith(posthogEnv(), batch, failing()), []);
    assert.deepEqual(posthog.requests.map((body) => JSON.parse(body)).map(({ distinct_id, properties }) => [distinct_id, properties.marque_environment, properties.marque_is_test]).sort(), [
      ["marque:v1:site.example:production:Claude-User", "production", false], ["marque:v1:site.example:test:Claude-User", "test", true],
    ]);
  });

  test("PostHog failures: only a confirmed event leaves the queue, after one attempt for each receive", TIMEOUT, async (t) => {
    const posthog = startPostHog(t);
    provideSdk(t, () => ({ SecretString: PROJECT_TOKEN }));
    const env = posthogEnv(); // without MARQUE_ANALYTICS_HTTP_MAX_RETRIES
    const json = (status, body) => () => Response.json(body, { status, headers: { "x-canary": "CANARY" } });
    for (const [respond, reason, action] of [
      [json(503, { detail: "CANARY" }), "server_error", "retried"],
      [json(429, {}), "rate_limited", "retried"],
      [() => { throw new TypeError("CANARY connection reset"); }, "network_error", "retried"],
      [json(200, { status: "Ok", quota_limited: ["events"] }), "quota_limited", "deferred"],
      [json(200, {}), "unconfirmed_ack", "deferred"],
      [() => new Response("<title>CANARY login</title>"), "unconfirmed_ack", "deferred"],
      [json(400, { type: "validation_error", detail: "CANARY" }), "client_error", null], // a bad event: dead-lettered by SQS
      [json(404, {}), "client_error", "deferred"],
      [json(302, {}), "redirect_not_allowed", "deferred"],
    ]) {
      posthog.requests.length = 0;
      posthog.respond = respond;
      const [line, ...rest] = await consumeWith(env, batchOf("a"), failing("a"));
      assert.deepEqual([line, rest], [{ ...FAILED, ...(action ? { [action]: 1 } : {}), reasons: { [reason]: 1 } }, []]);
      assert.equal(posthog.requests.length, 1, `${reason}: SQS is the retry loop`);
    }
    assert.deepEqual([consumerConfigFromEnv(POSTHOG_ENV).httpMaxRetries, consumerConfigFromEnv(COLLECTOR_ENV).httpMaxRetries], [0, 1], "the collector keeps its own");

    // Only an operator who asks for it gets more, with the same bytes each time.
    posthog.requests.length = 0;
    posthog.respond = json(503, {});
    await consumeWith(posthogEnv({ MARQUE_ANALYTICS_HTTP_MAX_RETRIES: "1" }), batchOf("a"), failing("a"));
    assert.deepEqual([posthog.requests.length, new Set(posthog.requests).size], [2, 1]);

    // One bad event, or one that keeps failing, never holds back the others.
    posthog.respond = ({ uuid }) => (uuid === down ? new Response(null, { status: 503 }) : Response.json({ status: "Ok" }));
    const down = await derivePostHogEventUuid(keyOf("down"));
    const [line] = await consumeWith(env, batchOf("ok", "down", record("poison", { body: "{CANARY" }), "ok2"), failing("down", "poison"));
    assert.deepEqual([line.total, line.delivered, line.reasons], [4, 2, { server_error: 1, invalid_json: 1 }]);
  });

  test("a PostHog that never answers ends at the attempt's timeout, and before Lambda's", TIMEOUT, async (t) => {
    const posthog = startPostHog(t);
    provideSdk(t, () => ({ SecretString: PROJECT_TOKEN }));
    // Neither the request nor, once it answered, its body.
    for (const respond of [never, () => new Response(new ReadableStream({ start() {} }))]) {
      posthog.respond = respond;
      posthog.requests.length = 0;
      const [line] = await consumeWith(posthogEnv({ MARQUE_ANALYTICS_HTTP_TIMEOUT_MS: "20", MARQUE_ANALYTICS_HTTP_MAX_RETRIES: "1" }), batchOf("a"), failing("a"));
      assert.deepEqual([line.code, line.reasons, posthog.requests.length], ["delivery_failed", { timeout: 1 }, 2]);
    }
    posthog.respond = ({ uuid }) => (uuid === hangs ? never() : Response.json({ status: "Ok" }));
    const hangs = await derivePostHogEventUuid(keyOf("hangs"));
    const env = posthogEnv({ MARQUE_ANALYTICS_MIN_REMAINING_MS: "20", MARQUE_ANALYTICS_HTTP_TIMEOUT_MS: "1000", MARQUE_ANALYTICS_HTTP_MAX_RETRIES: "0" });
    const lines = await withEnv(env, async () => assert.deepEqual(await envHandler(batchOf("ok", "hangs"), remaining(220)), failing("hangs")));
    assertClean(lines[0][1]);
    const { code, total, delivered } = JSON.parse(lines[0][1]);
    assert.deepEqual([code, total, delivered], ["deadline_exceeded", 2, 1]);
  });

  test("the project token: a personal API key is never sent, and a refused one is read again", TIMEOUT, async (t) => {
    const posthog = startPostHog(t);
    const secret = { value: "phx_CANARY-personal" };
    const { requests: reads } = provideSdk(t, () => ({ SecretString: secret.value }));
    let offset = 0;
    const realNow = Date.now;
    t.mock.method(Date, "now", () => realNow() + offset);
    const nextRead = () => { offset += CONSUMER_DEFAULTS.refreshCooldownMs; };
    const env = posthogEnv({ MARQUE_ANALYTICS_CONSUMER_CONCURRENCY: "1" });

    const invalid = { ...FAILED, code: "invalid_token" };
    const invalidSecrets = [secret.value, `${PROJECT_TOKEN}\n`, JSON.stringify({ token: PROJECT_TOKEN }), JSON.stringify([PROJECT_TOKEN]), JSON.stringify(PROJECT_TOKEN)];
    for (const value of invalidSecrets) {
      secret.value = value;
      assert.deepEqual(await consumeWith(env, batchOf("a"), failing("a")), [invalid]);
      nextRead();
    }
    assert.deepEqual([posthog.requests.length, reads.length], [0, invalidSecrets.length], "a bad secret is not cached for cacheTtlMs");

    secret.value = PROJECT_TOKEN;
    const rotated = "phc_CANARY-rotated";
    let accepted = rotated;
    posthog.respond = ({ api_key }) => (api_key === accepted ? Response.json({ status: "Ok" })
      : Response.json({ type: "authentication_error", detail: "CANARY" }, { status: 400 }));
    const [line] = await consumeWith(env, batchOf("a", "b"), failing("a", "b"));
    assert.deepEqual([line.reasons, posthog.requests.length], [{ auth_failed: 1, batch_aborted_on_defer: 1 }, 1], "the first refusal stops the batch");
    secret.value = rotated;
    nextRead();
    assert.deepEqual(await consumeWith(env, batchOf("a", "b"), failing()), []);
    assert.deepEqual(posthog.requests.map((body) => JSON.parse(body).api_key), [PROJECT_TOKEN, rotated, rotated]);
  });
});
