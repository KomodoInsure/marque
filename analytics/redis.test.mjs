import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { inspect } from "node:util";
import { createRedisQueue, MAX_DLQ_BODY_BYTES, REDIS_QUEUE_DEFAULTS } from "./redis.mjs";
import { createQueueSink, createQueueWorker, MAX_QUEUE_ENVELOPE_BYTES, parseQueueEnvelope } from "./queue.mjs";
import { createHttpSink } from "./http.mjs";

const START = Date.UTC(2026, 11, 21, 17, 51, 16);
const STREAM = "marque:analytics:events";
const GROUP = "marque-analytics-workers";
const RETRY = `${STREAM}:retry:${GROUP}`;
const KEY = "stored-key-1";
const BODY = JSON.stringify({ any: "text" });

const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});

const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
/** Call `fn` on a worker whose system clock is off by `offset`. The driver reads it before its first await. */
function skewed(offset, fn) {
  const real = Date.now;
  Date.now = () => real() + offset;
  try {
    return fn();
  } finally {
    Date.now = real;
  }
}
const boom = () => { throw new Error("boom"); };
const receipt = (id, deliveryCount = 1, consumer = "w1") => ({ id, consumer, deliveryCount });
const held = (id = "1-0", overrides = {}) => ({ id, body: BODY, deliveryCount: 1, receipt: receipt(id), reclaimed: false, ...overrides });

/** A driver over scripted replies, recording each command. The last reply repeats. */
function scripted(replies, options = {}) {
  const [calls, signals] = [[], []];
  const steps = Array.isArray(replies) ? replies : [replies];
  const queue = createRedisQueue({
    sendCommand: async (args, { signal }) => {
      calls.push(args);
      signals.push(signal);
      const step = steps[Math.min(calls.length, steps.length) - 1];
      if (step instanceof Error) throw step;
      return typeof step === "function" ? step(args) : step;
    },
    consumer: "w1",
    now: () => START,
    ...options,
  });
  return { queue, calls, signals };
}

/** An EVAL command without its script: [script name, keys, arguments]. */
function parseEval([command, script, count, ...rest]) {
  assert.equal(command, "EVAL");
  return [/^-- marque:(\w+)\n/.exec(script)[1], rest.slice(0, Number(count)), rest.slice(Number(count))];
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

test("the driver's closure is queue, schema and the core it reads, on Web APIs only", () => {
  const graph = runtimeGraph(new URL("./redis.mjs", import.meta.url));
  assert.deepEqual([...graph.keys()].sort(), [
    "analytics/queue.mjs", "analytics/redis.mjs", "analytics/schema.mjs", "core/agents.mjs", "core/negotiation.mjs", "core/reader.mjs",
  ]);
  const forbidden = ['"node:', "'node:", "process.", "Buffer", "require(", "import(", "__dirname", "__filename", "global."];
  for (const [name, source] of graph) {
    for (const text of forbidden) assert.ok(!source.includes(text), `${name} contains ${text}`);
  }
});

// --- Configuration -------------------------------------------------------------

test("defaults are frozen", () => {
  assert.deepEqual(REDIS_QUEUE_DEFAULTS, {
    stream: STREAM, group: GROUP, consumer: null, maxLen: 100_000, deadLetterMaxLen: 10_000, deleteOnAck: true,
    fieldName: "body", maxBlockMs: 5000,
  });
  assert.ok(Object.isFrozen(REDIS_QUEUE_DEFAULTS));
  assert.equal(MAX_DLQ_BODY_BYTES, 16_384);
});

test("spreading the defaults keeps dead letters on, next to the stream", async () => {
  for (const [options, deadLetterStream] of [
    [{}, `${STREAM}:dlq`], [{ stream: "custom:events" }, "custom:events:dlq"], [{ deadLetterStream: "dead" }, "dead"],
    [{ deadLetterStream: null }, null], [{ deadLetterStream: false }, null],
  ]) {
    const { queue, calls } = scripted([[1, "9-0"]], { ...REDIS_QUEUE_DEFAULTS, consumer: "w1", ...options });
    const result = await queue.deadLetter(held(), {});
    assert.deepEqual([result.ok, calls[0] && parseEval(calls[0])[1][2]], [deadLetterStream !== null, deadLetterStream ?? undefined]);
  }
});

test("configuration is checked, without quoting values", () => {
  const sendCommand = async () => "OK";
  const refuse = options => {
    let error;
    try {
      createRedisQueue(options);
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof TypeError, `accepted ${inspect(options)}`);
    assert.match(error.message, /^marque: Redis queue /);
    assert.ok(!inspect(error).includes("s3cr3t"));
    return error.message;
  };
  for (const options of [undefined, null, "redis://:s3cr3t@host", {}, { client: null }, { client: {} }, { client: { call: "s3cr3t" } }, { sendCommand: "s3cr3t" }]) refuse(options);
  for (const [name, values] of Object.entries({
    stream: ["", "s3cr3t x", "a\r\n", "a".repeat(257), 7], group: ["", "a b"], consumer: ["", "a b", 7], deadLetterStream: ["", 7, true, STREAM],
    retryKey: ["", "a b", STREAM, `${STREAM}:dlq`], fieldName: ["", "a b", "v", "reason", "originalId"], maxLen: [0, -1, 1.5, "s3cr3t"],
    deadLetterMaxLen: [0, NaN], deleteOnAck: [null, 1], maxBlockMs: [0, 30_001], now: [7],
  })) for (const value of values) refuse({ sendCommand, [name]: value });
  assert.deepEqual(Object.keys(createRedisQueue({ sendCommand })), [
    "name", "init", "enqueue", "receive", "claimPending", "ack", "nack", "deadLetter", "inspect",
  ]);
  assert.equal(createRedisQueue({ sendCommand }).name, "redis");
});

/** A reply that suits each command and script, so that every method succeeds. */
function answer([command, script]) {
  if (command === "XGROUP") return "OK";
  if (command === "XADD") return "5-1";
  if (command === "XLEN") return 2;
  if (command === "XPENDING") return [1];
  if (command === "XREADGROUP") return null;
  const name = /^-- marque:(\w+)/.exec(script)[1];
  return { enqueue: [1, "5-1"], ack: [1, "acked"], nack: [1, "scheduled"], dead_letter: [1, "9-0"], claim: ["-", []] }[name];
}

/** Call every method over `options` and return the commands a plain function would get, in order. */
async function runEveryMethod(options) {
  const queue = createRedisQueue({ consumer: "w1", now: () => START, ...options });
  await queue.init();
  assert.equal((await queue.enqueue({ body: BODY })).ok, true);
  assert.deepEqual([await queue.receive(), await queue.claimPending()], [[], []]);
  for (const settle of [queue.ack, queue.nack, message => queue.deadLetter(message, {})]) assert.equal((await settle(held())).ok, true);
  assert.deepEqual(await queue.inspect(), { stream: STREAM, streamLength: 2, pendingCount: 1, deadLetterStream: `${STREAM}:dlq`, deadLetterLength: 2 });
}

test("every kind of client gets the same commands, in its own signature and with its own receiver", async () => {
  const reference = [];
  await runEveryMethod({ sendCommand: async (args, options) => { reference.push(args); assert.deepEqual(Object.keys(options), ["signal"]); return answer(args); } });
  assert.deepEqual(reference.map(([command, script]) => (command === "EVAL" ? /marque:(\w+)/.exec(script)[1] : command)), [
    "XGROUP", "enqueue", "XREADGROUP", "claim", "ack", "nack", "dead_letter", "XLEN", "XPENDING", "XLEN",
  ]);
  const DLQ_LENGTH = reference.length - 1;

  /** Record the raw arguments of `client[method]`. `pick` finds the command in them. */
  const recorded = (method, pick, extra = {}) => {
    const calls = [];
    const record = (self, args) => { assert.equal(self, client); calls.push(args); return Promise.resolve(answer(pick(args))); };
    const client = { [method](...args) { return record(this, args); }, ...extra };
    return { client, calls, record };
  };
  const plain = args => [args];
  const routed = (args, i) => [i === DLQ_LENGTH ? `${STREAM}:dlq` : STREAM, false, args];
  const inherited = recorded("sendCommand", args => args[2]);
  Object.setPrototypeOf(inherited.client, { get slots() { return []; } }); // as in the real class
  const wide = recorded("unused", args => args[2]);
  wide.client.sendCommand = function sendCommand(firstKey, isReadonly, args, ...rest) { return wide.record(this, [firstKey, isReadonly, args, ...rest]); };

  /** Like `recorded`, for a class: `sendCommand` has a parameter count, and the methods are inherited. */
  const leased = (define, pick, wrap = lease => lease) => {
    const calls = [];
    const record = (self, args) => { assert.equal(self, client); calls.push([...args]); return Promise.resolve(answer(pick(args))); };
    const client = wrap(new (define(record))());
    return { client, calls };
  };
  // What `await sentinel.acquire()` gives in node-redis 5 and 6: nothing but its signature and release() tells it apart.
  const sentinelLease = record => class {
    async sendCommand(_isReadonly, _args, _options) { return record(this, arguments); }
    release() { boom(); }
  };
  const standaloneLease = record => class {
    async sendCommand(_args, _options) { return record(this, arguments); }
    release() { boom(); }
  };
  const clusterLease = topology => record => {
    class ClusterLease {
      async sendCommand(_firstKey, _isReadonly, _args) { return record(this, arguments); }
      release() { boom(); }
    }
    Object.defineProperty(ClusterLease.prototype, topology, { get: () => [] });
    return ClusterLease;
  };
  const proxied = lease => Object.create(lease); // as withCommandOptions() and withTypeMapping() do

  for (const [name, { client, calls }, want] of [
    ["standalone", recorded("sendCommand", args => args[0]), plain],
    ["cluster with slots", recorded("sendCommand", args => args[2], { slots: undefined }), routed],
    ["cluster with masters", recorded("sendCommand", args => args[2], { masters: [] }), routed],
    ["cluster with an inherited getter", inherited, routed],
    ["cluster by signature", wide, routed],
    ["sentinel", recorded("sendCommand", args => args[1], { getSentinelNode() {}, masters: [] }), args => [false, args]],
    ["sentinel lease", leased(sentinelLease, args => args[1]), args => [false, args]],
    ["sentinel lease with command options", leased(sentinelLease, args => args[1], proxied), args => [false, args]],
    ["standalone with release", leased(standaloneLease, args => args[0]), plain],
    ["cluster with release and slots", leased(clusterLease("slots"), args => args[2]), routed],
    ["cluster with release and masters", leased(clusterLease("masters"), args => args[2]), routed],
    // ioredis has a sendCommand() too, but it takes a Command object.
    ["ioredis", recorded("call", args => args, { sendCommand: _ => boom(), defineCommand() {} }), args => args],
    ["ioredis cluster", recorded("call", args => args, { sendCommand: (_a, _b, _c) => boom(), defineCommand() {}, slots: [] }), args => args],
    ["call only", recorded("call", args => args), args => args],
    ["call and sendCommand", recorded("sendCommand", args => args[0], { call: boom }), plain],
  ]) {
    await runEveryMethod({ client });
    assert.deepEqual(calls, reference.map(want), name);
  }

  const { signal } = new AbortController();
  const { queue, signals } = scripted("OK");
  await queue.init({ signal });
  assert.deepEqual(signals, [signal]);
});

// --- Commands and replies --------------------------------------------------------

test("init creates the group once", async () => {
  assert.deepEqual(await scripted("OK").queue.init(), { ok: true });
  assert.deepEqual(await scripted(new Error("BUSYGROUP Consumer Group name already exists")).queue.init(), { ok: true });
  await assert.rejects(scripted(new Error("NOPERM s3cr3t")).queue.init(), { code: "queue_auth_failed", message: "marque: Redis queue command failed" });
});

test("enqueue refuses past the cap, and never asks Redis to trim", async () => {
  const entry = ["v", "1", "body", BODY];
  const { queue, calls } = scripted([[1, "5-1"]]);
  assert.deepEqual(await queue.enqueue({ body: BODY }), { ok: true, messageId: "5-1" });
  assert.deepEqual(parseEval(calls[0]), ["enqueue", [STREAM], ["100000", ...entry]]);
  assert.deepEqual(await scripted([[0, "overloaded"]]).queue.enqueue({ body: BODY }), { ok: false, reason: "queue_overloaded", retryable: true });

  // Finished entries that are kept would fill a default cap for good.
  for (const options of [{ deleteOnAck: false }, { maxLen: null }, { deleteOnAck: false, maxLen: null }]) {
    const plain = scripted("5-1", options);
    assert.deepEqual(await plain.queue.enqueue({ body: BODY }), { ok: true, messageId: "5-1" });
    assert.deepEqual(plain.calls, [["XADD", STREAM, "*", ...entry]]);
  }
  const explicit = scripted([[1, "5-1"]], { deleteOnAck: false, maxLen: 7, stream: "s", fieldName: "data" });
  await explicit.queue.enqueue({ body: BODY });
  assert.deepEqual(parseEval(explicit.calls[0]), ["enqueue", ["s"], ["7", "v", "1", "data", BODY]]);
  assert.doesNotMatch(readFileSync(new URL("./redis.mjs", import.meta.url), "utf8"), /["']MAXLEN["']/);
});

test("enqueue confirms only a stream ID", async () => {
  const unconfirmed = { ok: false, reason: "queue_unconfirmed_ack", retryable: false };
  for (const reply of [undefined, null, "OK", "QUEUED", "", "5", 5, {}, [], ["5-1"], [1, "OK"], [1], [2, "5-1"]]) {
    for (const maxLen of [10, null]) assert.deepEqual(await scripted(() => reply, { maxLen }).queue.enqueue({ body: BODY }), unconfirmed, inspect(reply));
  }
  const bytes = new TextEncoder().encode("5-1");
  assert.equal((await scripted(() => bytes, { maxLen: null }).queue.enqueue({ body: BODY })).messageId, "5-1");

  const { queue, calls } = scripted([[1, "5-1"]]);
  assert.deepEqual(await queue.enqueue({ envelope: {} }), { ok: false, reason: "invalid_event", retryable: false });
  assert.deepEqual(await queue.enqueue({ body: BODY }, { signal: AbortSignal.abort() }), { ok: false, reason: "queue_timeout", retryable: true });
  assert.equal(calls.length, 0);
  const envelope = { schema: "marque.queue.v1", idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:16Z", event: event() };
  await queue.enqueue({ envelope });
  assert.equal(calls[0].at(-1), JSON.stringify(envelope));
});

test("client and server errors become fixed codes, and their text goes nowhere", async () => {
  const secret = "redis://:s3cr3t@10.0.0.9:6379";
  const fail = (message, fields) => Object.assign(new Error(message), fields);
  for (const [error, reason, retryable] of [
    ...["OOM command not allowed", "LOADING Redis is loading", "BUSY Redis is busy", "TRYAGAIN Multiple keys", "CLUSTERDOWN Hash slot", "MAXCLIENTS reached",
      "ERR max number of clients reached", "-OOM command not allowed", "ERR Error running script (call to f_1a2b): @user_script:3: OOM command not allowed",
      "ERR Error running script (call to f_1a2b): @user_script:3: @user_script: 3: -OOM command not allowed",
    ].map(message => [fail(`${message} ${secret}`), "queue_overloaded", true]),
    ...["NOAUTH Authentication required.", "WRONGPASS invalid username-password pair", "NOPERM this user has no permissions", "ERR invalid password",
      "ERR ACL failure in script: User x has no permissions to run the 'xlen' command script: 1a2b, on @user_script:1.",
      "ERR Error running script (call to f_1a2b): @user_script:1: @user_script: 1: The user executing the script can't run this command or subcommand",
    ]
      .map(message => [fail(`${message} ${secret}`), "queue_auth_failed", false]),
    ...["WRONGTYPE Operation against a key", "ERR syntax error", "ERR unknown command 'XADD'", "CROSSSLOT Keys in request", "MOVED 1 10.0.0.9:6379",
      "ERR Error running script (call to f_1a2b): @user_script: 3: -WRONGTYPE Operation",
      "ERR Error running script (call to f_1a2b): @user_script:3: @user_script: 3: -WRONGTYPE Operation",
    ].map(message => [fail(`${message} ${secret}`), "queue_misconfigured", false]),
    ...["READONLY You can't write", "MASTERDOWN Link", "NOGROUP No such key", "Socket closed unexpectedly", "Connection is closed.", "The client is closed",
      "Stream isn't writeable and enableOfflineQueue options is false",
    ].map(message => [fail(`${message} ${secret}`), "queue_unavailable", true]),
    [fail(`connect ECONNREFUSED ${secret}`, { code: "ECONNREFUSED" }), "queue_unavailable", true],
    [fail(secret, { name: "TimeoutError" }), "queue_timeout", true], [fail(secret, { name: "AbortError" }), "queue_timeout", true],
    [fail(secret, { code: "ETIMEDOUT" }), "queue_timeout", true], [fail(`Command timed out ${secret}`), "queue_timeout", true],
    [fail(secret), "queue_error", true], [fail(`ERR ${secret}`), "queue_error", true], [fail(`S3CR3T ${secret}`), "queue_error", true],
  ]) {
    for (const reply of [error, () => error]) { // thrown, or returned as a value
      const { queue } = scripted(reply);
      const refused = { ok: false, reason, retryable };
      const results = [await queue.enqueue({ body: BODY }), await queue.ack(held()), await queue.nack(held()), await queue.deadLetter(held(), {})];
      assert.deepEqual(results, [refused, refused, refused, refused], error.message);
      const thrown = await queue.receive().catch(caught => caught);
      assert.deepEqual([thrown.code, thrown.name, thrown.cause], [reason, "RedisQueueError", undefined]);
      assert.ok(!inspect([results, thrown], { showHidden: true }).includes("s3cr3t"));
    }
  }
  const hostile = createRedisQueue({ sendCommand: () => { throw Object.defineProperty({}, "message", { get: boom }); } });
  assert.equal((await hostile.enqueue({ body: BODY })).reason, "queue_error");
});

test("receive asks for new entries, and blocks only when told to", async () => {
  const command = (...block) => ["XREADGROUP", "GROUP", GROUP, "w1", "COUNT", "10", ...block, "STREAMS", STREAM, ">"];
  for (const [options, want] of [
    [undefined, command("BLOCK", "1000")], [{ waitTimeMs: 0 }, command()], [{ waitTimeMs: 1 }, command("BLOCK", "1")], [{ waitTimeMs: 60_000 }, command("BLOCK", "5000")],
  ]) {
    const { queue, calls } = scripted(null);
    assert.deepEqual(await queue.receive(options), []);
    assert.deepEqual(calls, [want]);
  }
  const { queue, calls } = scripted(null);
  for (const options of [{ maxMessages: 0 }, { maxMessages: 1001 }, { waitTimeMs: -1 }, { waitTimeMs: 1.5 }]) await assert.rejects(queue.receive(options), TypeError);
  assert.equal(calls.length, 0);
});

test("only a consumer can receive, but a producer needs no consumer name", async () => {
  const { queue, calls } = scripted([[1, "5-1"]], { consumer: undefined });
  assert.equal((await queue.enqueue({ body: BODY })).ok, true);
  for (const run of [queue.receive, queue.claimPending]) {
    await assert.rejects(run(), { name: "TypeError", code: "queue_misconfigured", message: /"consumer" is required/ });
  }
  assert.equal(calls.length, 1);
});

test("RESP2 and RESP3 replies read the same", async () => {
  const bytes = text => new TextEncoder().encode(text);
  const want = [{ id: "1-0", body: BODY, deliveryCount: 1, receipt: receipt("1-0"), reclaimed: false }, { ...held("2-0"), body: "é" }];
  const flat = [["1-0", ["v", "1", "body", BODY]], ["2-0", ["body", "é", "v", "1"]]];
  const mapped = [["1-0", { v: "1", body: BODY }], ["2-0", new Map([["v", "1"], ["body", "é"]])]];
  for (const reply of [
    [[STREAM, flat]], [STREAM, flat], { [STREAM]: flat }, Object.assign(Object.create(null), { [STREAM]: flat }), new Map([[STREAM, flat]]),
    [[STREAM, mapped]], { [STREAM]: mapped }, new Map([[STREAM, new Map(mapped)]]),
    [[bytes(STREAM), [[bytes("1-0"), [bytes("v"), bytes("1"), bytes("body"), bytes(BODY)]], [bytes("2-0"), [bytes("body"), bytes("é")]]]]],
  ]) {
    const messages = await scripted(() => reply).queue.receive();
    assert.deepEqual(messages, want, inspect(reply));
    for (const message of messages) assert.ok(Object.isFrozen(message.receipt));
  }
  for (const empty of [null, undefined, [], {}, new Map(), [[STREAM, []]]]) assert.deepEqual(await scripted(() => empty).queue.receive(), []);
  await assert.rejects(scripted("QUEUED").queue.receive(), { code: "queue_error" });
  // An entry without the field is still delivered, so that it can be dead-lettered.
  assert.deepEqual((await scripted([[[STREAM, [["1-0", ["x", "1"]], ["2-0", null]]]]]).queue.receive()).map(m => [m.id, m.body]), [["1-0", null], ["2-0", null]]);
});

test("a missing group is created, and the read tried once more", async () => {
  const lost = new Error("NOGROUP No such key 'x' or consumer group");
  const { queue, calls } = scripted([lost, "OK", [[STREAM, [["1-0", ["body", BODY]]]]]]);
  assert.deepEqual((await queue.receive()).map(m => m.id), ["1-0"]);
  assert.deepEqual(calls.map(c => c[0]), ["XREADGROUP", "XGROUP", "XREADGROUP"]);

  const again = scripted([lost, "OK", lost]);
  await assert.rejects(again.queue.receive(), { code: "queue_unavailable" });
  assert.equal(again.calls.length, 3);

  const wrapped = prefix => new Error(`ERR Error running script (call to f_1a2b): ${prefix}NOGROUP No such key 'x'`);
  for (const error of [lost, wrapped("@user_script:1: "), wrapped("@user_script:9: @user_script: 9: -")]) {
    const claiming = scripted([error, "OK"]);
    assert.deepEqual(await claiming.queue.claimPending(), []);
    assert.deepEqual(claiming.calls.map(c => c[0]), ["EVAL", "XGROUP"]);
  }
});

test("claimPending sends the lease and clock, and continues from its cursor", async () => {
  const { queue, calls } = scripted([["(2-0", [["1-0", 3, ["v", "1", "body", BODY]], ["2-0", "2", { body: BODY }]]], ["-", []], ["(9-0", []], ["-", []]]);
  assert.deepEqual(await queue.claimPending({ maxMessages: 2, minIdleMs: 40_000 }), [
    { id: "1-0", body: BODY, deliveryCount: 3, receipt: receipt("1-0", 3), reclaimed: true },
    { id: "2-0", body: BODY, deliveryCount: 2, receipt: receipt("2-0", 2), reclaimed: true },
  ]);
  await queue.claimPending({ minIdleMs: 0 });
  await queue.claimPending({ startId: "0-0" });
  await queue.claimPending();
  const args = (lease, start, limit) => ["claim", [STREAM, RETRY], [GROUP, "w1", lease, String(START), start, limit, "100", "10"]];
  assert.deepEqual(calls.map(parseEval), [args("40000", "-", "2"), args("0", "(2-0", "10"), args("30000", "0-0", "10"), args("30000", "-", "10")]);

  for (const options of [{ maxMessages: 0 }, { minIdleMs: -1 }, { minIdleMs: 0.5 }, { startId: "x" }, { startId: 7 }]) {
    await assert.rejects(queue.claimPending(options), TypeError);
  }
  for (const reply of [null, "OK", [], ["-"], ["x", []], [["1-0"], []]]) await assert.rejects(scripted(() => reply).queue.claimPending(), { code: "queue_error" });
  await assert.rejects(scripted(new Error("NOPERM x")).queue.claimPending(), { code: "queue_auth_failed" });
});

test("ack, nack and deadLetter send the receipt's owner and generation", async () => {
  const message = held("7-0", { receipt: receipt("7-0", 4, "w9"), deliveryCount: 4 });
  const fence = [GROUP, "7-0", "w9", "4"];
  for (const deleteOnAck of [true, false]) {
    const flag = deleteOnAck ? "1" : "0";
    const acking = scripted([[1, "acked"]], { deleteOnAck });
    assert.deepEqual(await acking.queue.ack(message), { ok: true, ackedCount: 1 });
    assert.deepEqual(parseEval(acking.calls[0]), ["ack", [STREAM, RETRY], [...fence, flag]]);
    assert.equal(acking.calls.length, 1);
  }
  for (const [options, dueAt, ttl] of [
    [{ delayMs: 7000 }, START + 7000, 3_600_000], [{ delayMs: 2_000_000 }, START + 2_000_000, 8_000_000], [undefined, START, 3_600_000],
    [{ delayMs: null }, START, 3_600_000], [{ delayMs: 0.5 }, START + 1, 3_600_000], [{ delayMs: -5 }, START, 3_600_000],
  ]) {
    const nacking = scripted([[1, "scheduled"]]);
    assert.deepEqual(await nacking.queue.nack(message, options), { ok: true });
    assert.deepEqual(parseEval(nacking.calls[0]), ["nack", [STREAM, RETRY], [...fence, String(dueAt), String(ttl)]]);
  }
  // Without a clock of its own the driver sends the delay alone, whatever the worker's clock says.
  for (const offset of [0, -120_000, 120_000]) {
    for (const [options, schedule, ttl] of [[{ delayMs: 7000 }, "i:7000", 3_600_000], [{ delayMs: 2_000_000 }, "i:2000000", 8_000_000], [undefined, "i:0", 3_600_000]]) {
      const nacking = scripted([[1, "scheduled"]], { now: undefined });
      assert.deepEqual(await skewed(offset, () => nacking.queue.nack(message, options)), { ok: true });
      assert.deepEqual(parseEval(nacking.calls[0]), ["nack", [STREAM, RETRY], [...fence, schedule, String(ttl)]]);
    }
  }
  const custom = scripted([[1, "acked"]], { retryKey: "retries", stream: "{s}:x" });
  await custom.queue.ack(message);
  assert.deepEqual(parseEval(custom.calls[0])[1], ["{s}:x", "retries"]);
});

test("a stale or unusable receipt settles nothing", async () => {
  const lost = { ok: false, reason: "queue_lease_lost", retryable: false };
  const stale = scripted([[0, "lease_lost"]]).queue;
  assert.deepEqual([await stale.ack(held()), await stale.nack(held()), await stale.deadLetter(held(), {})], [lost, lost, lost]);
  const finished = scripted([[0, "not_pending"]]).queue;
  assert.deepEqual([await finished.ack(held()), await finished.nack(held()), await finished.deadLetter(held(), {})], [{ ok: true, ackedCount: 0 }, lost, lost]);

  const { queue, calls } = scripted([[1, "acked"]]);
  for (const message of [
    null, {}, { id: "1-0" }, held("1-0", { receipt: "1-0" }), held("1-0", { receipt: receipt("2-0") }), held("1-0", { receipt: receipt("1-0", 0) }),
    held("1-0", { receipt: receipt("1-0", "1") }), held("1-0", { receipt: receipt("1-0", 1, null) }), held("x", { receipt: receipt("x") }),
  ]) {
    for (const run of [queue.ack, queue.nack, m => queue.deadLetter(m, {})]) assert.deepEqual(await run(message), { ok: false, reason: "queue_rejected", retryable: false });
  }
  assert.equal(calls.length, 0);
});

test("only the script's own reply confirms a settlement", async () => {
  for (const reply of [undefined, null, 1, "OK", [], [1], ["x", "acked"], [-1, "acked"], [1.5, "acked"], [1, "other"], [0, "other"], {}]) {
    const { queue } = scripted(() => reply);
    for (const result of [await queue.ack(held()), await queue.nack(held()), await queue.deadLetter(held(), {})]) {
      assert.deepEqual([result.ok, result.reason], [false, "queue_unconfirmed_ack"], inspect(reply));
    }
  }
});

test("a dead letter carries its reason, and is stored and acknowledged in one command", async () => {
  const info = {
    reason: "client_error", status: 409, deliveryCount: 3, exhausted: false, poison: true, idempotencyKey: KEY, originalId: "ignored",
    deadLetteredAt: "2026-12-21T17:51:16Z",
  };
  const { queue, calls } = scripted([[1, "9-0"]]);
  assert.deepEqual(await queue.deadLetter(held(), info), { ok: true, messageId: "9-0", acked: true });
  assert.equal(calls.length, 1);
  const fields = (overrides = {}) => Object.entries({
    v: "1", body: BODY, truncated: "0", reason: "client_error", status: "409", deliveryCount: "3", exhausted: "0", poison: "1", idempotencyKey: KEY,
    originalStream: STREAM, originalId: "1-0", deadLetteredAt: "2026-12-21T17:51:16Z", ...overrides,
  }).flat();
  assert.deepEqual(parseEval(calls[0]), ["dead_letter", [STREAM, RETRY, `${STREAM}:dlq`], [GROUP, "1-0", "w1", "1", "1", "10000", ...fields()]]);

  const bare = scripted([[1, "9-0"]], { deadLetterStream: "dead", deadLetterMaxLen: null, deleteOnAck: false });
  await bare.queue.deadLetter(held(), { reason: "https://s3cr3t.example/", status: "s3cr3t", idempotencyKey: "s3cr3t !", deadLetteredAt: "s3cr3t" });
  const [, keys, args] = parseEval(bare.calls[0]);
  assert.deepEqual([keys[2], args.slice(4, 6)], ["dead", ["0", ""]]);
  const sent = Object.fromEntries(Array.from({ length: 12 }, (_, i) => args.slice(6 + 2 * i, 8 + 2 * i)));
  assert.match(sent.deadLetteredAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual([sent.reason, sent.status, sent.deliveryCount, sent.idempotencyKey, sent.poison], ["unknown", "", "1", "", "0"]);
  assert.ok(!args.join().includes("s3cr3t"));
});

test("a long dead letter is cut at a character boundary", async () => {
  for (const [body, kept, truncated] of [
    ["x".repeat(16_384), 16_384, "0"], ["x".repeat(16_385), 16_384, "1"], ["é".repeat(9000), 8192, "1"], [`x${"é".repeat(9000)}`, 8192, "1"],
    [`xx${"😀".repeat(5000)}`, 2 + 2 * 4095, "1"], ["", 0, "0"], [null, 0, "0"],
  ]) {
    const { queue, calls } = scripted([[1, "9-0"]]);
    await queue.deadLetter(held("1-0", { body }), {});
    const args = parseEval(calls[0])[2];
    assert.deepEqual([args[9].length, args[11]], [kept, truncated]);
    assert.equal(args[9], (body ?? "").slice(0, kept));
    assert.ok(new TextEncoder().encode(args[9]).byteLength <= MAX_DLQ_BODY_BYTES);
  }
});

test("a full or disabled dead-letter stream refuses, and the message stays", async () => {
  assert.deepEqual(await scripted([[0, "dlq_full"]]).queue.deadLetter(held(), {}), { ok: false, reason: "queue_overloaded", retryable: true });
  for (const deadLetterStream of [null, false]) {
    const { queue, calls } = scripted("x", { deadLetterStream });
    assert.deepEqual(await queue.deadLetter(held(), {}), { ok: false, reason: "dead_letter_disabled", retryable: false });
    assert.equal(calls.length, 0);
  }
});

test("inspect reports depths", async () => {
  const { queue, calls } = scripted([12, [3, "1-0", "3-0", [["w1", "3"]]], 2n]);
  const depths = await queue.inspect();
  assert.deepEqual(depths, { stream: STREAM, streamLength: 12, pendingCount: 3, deadLetterStream: `${STREAM}:dlq`, deadLetterLength: 2 });
  assert.ok(Object.isFrozen(depths));
  assert.deepEqual(calls, [["XLEN", STREAM], ["XPENDING", STREAM, GROUP], ["XLEN", `${STREAM}:dlq`]]);
  const off = scripted([0, new Error("NOGROUP x")], { deadLetterStream: null });
  assert.deepEqual(await off.queue.inspect(), { stream: STREAM, streamLength: 0, pendingCount: 0, deadLetterStream: null, deadLetterLength: null });
  await assert.rejects(scripted("s3cr3t").queue.inspect(), { code: "queue_error" });
});

// --- Behaviour -------------------------------------------------------------------
// These run against a model of the scripts, and with MARQUE_TEST_REDIS set to the
// port or socket of a disposable server, against the real scripts as well:
//   redis-server --port 0 --unixsocket /tmp/marque.sock --save "" &
//   MARQUE_TEST_REDIS=/tmp/marque.sock node --test analytics/redis.test.mjs

/** The parts of Redis that the driver uses, on a fake clock. */
function createFakeRedis() {
  const [streams, groups, hashes, expiries] = [new Map(), new Map(), new Map(), new Map()];
  let clock = START;
  let sequence = 0;
  const entriesOf = key => streams.get(key) ?? streams.set(key, new Map()).get(key);
  const groupOf = (stream, name) => {
    const group = groups.get(`${stream} ${name}`);
    if (!group) throw new Error("NOGROUP No such key or consumer group");
    return group;
  };
  const after = (id, start) => {
    if (start === "-" || start === "0-0") return true;
    const [a, b] = [id, start.replace("(", "")].map(Number.parseFloat);
    return start.startsWith("(") ? a > b : a >= b;
  };
  const add = (key, fields) => {
    const id = `${sequence += 1}-0`;
    entriesOf(key).set(id, fields);
    return id;
  };
  const settle = (keys, [group, id, owner, deliveries], act) => {
    const { pending } = groupOf(keys[0], group);
    const entry = pending.get(id);
    if (!entry) return [0, "not_pending"];
    if (entry.owner !== owner || entry.deliveries !== Number(deliveries)) return [0, "lease_lost"];
    return act(pending, id, clock - entry.at);
  };
  /** Lua's tonumber(), for the decimal text a schedule holds. */
  const toNumber = text => (/^-?\d+(?:\.\d+)?$/.test(text ?? "") ? Number(text) : null);
  const isReady = (schedule, idle, lease, now) => {
    const threshold = schedule?.startsWith("i:") ? toNumber(schedule.slice(2)) : null;
    if (threshold !== null) return idle >= threshold;
    const due = toNumber(schedule);
    return due !== null ? due <= now : idle >= lease;
  };
  const remove = (keys, pending, id, deleteEntry) => {
    hashes.get(keys[1])?.delete(id);
    pending.delete(id);
    if (deleteEntry === "1") entriesOf(keys[0]).delete(id);
  };
  const scripts = {
    enqueue: ([key], [cap, ...fields]) => (entriesOf(key).size >= Number(cap) ? [0, "overloaded"] : [1, add(key, fields)]),
    ack: (keys, args) => settle(keys, args, (pending, id) => { remove(keys, pending, id, args[4]); return [1, "acked"]; }),
    nack: (keys, args) => settle(keys, args, (_, id, idle) => {
      commands.HSET(keys[1], id, args[4].startsWith("i:") ? `i:${idle + Number(args[4].slice(2))}` : args[4]);
      expiries.set(keys[1], Math.max(expiries.get(keys[1]) ?? 0, clock + Number(args[5])));
      return [1, "scheduled"];
    }),
    dead_letter: (keys, args) => settle(keys, args, (pending, id) => {
      if (args[5] !== "" && entriesOf(keys[2]).size >= Number(args[5])) return [0, "dlq_full"];
      remove(keys, pending, id, args[4]);
      return [1, add(keys[2], args.slice(6))];
    }),
    claim([stream, retryKey], [name, consumer, lease, now, start, limit]) {
      const { pending } = groupOf(stream, name);
      const schedules = hashes.get(retryKey) ?? new Map();
      const ids = [...pending.keys()];
      const claimed = [];
      for (const id of new Set([...ids.filter(i => after(i, start)), ...ids])) {
        if (claimed.length === Number(limit)) return [`(${claimed.at(-1)[0]}`, claimed];
        const entry = pending.get(id);
        if (!isReady(schedules.get(id), clock - entry.at, Number(lease), Number(now))) continue;
        schedules.delete(id);
        const fields = entriesOf(stream).get(id);
        if (!fields) { pending.delete(id); continue; }
        Object.assign(entry, { owner: consumer, at: clock, deliveries: entry.deliveries + 1 });
        claimed.push([id, entry.deliveries, fields]);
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
    XADD: (key, _, ...fields) => add(key, fields),
    XDEL: (key, id) => Number(entriesOf(key).delete(id)),
    XLEN: key => entriesOf(key).size,
    XPENDING: (stream, name) => [groupOf(stream, name).pending.size],
    HSET(key, field, value) {
      if (!hashes.has(key)) hashes.set(key, new Map());
      hashes.get(key).set(field, value);
      return 1;
    },
    HGET: (key, field) => hashes.get(key)?.get(field) ?? null,
    PTTL: key => expiries.get(key) - clock,
    XRANGE: key => [...entriesOf(key)],
    XREADGROUP(...args) {
      const [, name, consumer, , count] = args;
      const stream = args.at(-2);
      const group = groupOf(stream, name);
      const fresh = [...entriesOf(stream)].filter(([id]) => Number.parseFloat(id) > group.last).slice(0, Number(count));
      for (const [id] of fresh) {
        group.last = Number.parseFloat(id);
        group.pending.set(id, { owner: consumer, at: clock, deliveries: 1 });
      }
      return fresh.length === 0 ? null : [[stream, fresh]];
    },
    EVAL: (...args) => { const [name, keys, rest] = parseEval(["EVAL", ...args]); return scripts[name](keys, rest); },
  };
  return {
    send: async ([command, ...args]) => commands[command](...args),
    now: () => clock,
    pass: async ms => { clock += ms; },
    close() {},
  };
}

/** A minimal RESP2 client for one connection. */
async function connectRedis(address) {
  const socket = /^\d+$/.test(address) ? connect(Number(address), "127.0.0.1") : connect(address);
  await new Promise((resolve, reject) => { socket.once("connect", resolve).once("error", reject); });
  const waiting = [];
  let data = Buffer.alloc(0);
  /** Parse the reply at `at` as [value, end], or undefined when it is incomplete. */
  const parse = at => {
    const eol = data.indexOf("\r\n", at);
    if (eol < 0) return undefined;
    const text = data.toString("utf8", at + 1, eol);
    const next = eol + 2;
    if (data[at] === 0x2b) return [text, next];
    if (data[at] === 0x2d) return [new Error(text), next];
    if (data[at] === 0x3a) return [Number(text), next];
    const size = Number(text);
    if (size < 0) return [null, next];
    if (data[at] === 0x24) return data.length < next + size + 2 ? undefined : [data.toString("utf8", next, next + size), next + size + 2];
    const items = [];
    let end = next;
    for (let i = 0; i < size; i += 1) {
      const item = parse(end);
      if (!item) return undefined;
      items.push(item[0]);
      end = item[1];
    }
    return [items, end];
  };
  socket.on("data", chunk => {
    data = Buffer.concat([data, chunk]);
    for (let reply; data.length > 0 && (reply = parse(0)); data = data.subarray(reply[1])) waiting.shift()(reply[0]);
  });
  const send = args => new Promise(resolve => {
    waiting.push(resolve);
    socket.write(`*${args.length}\r\n${args.map(arg => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join("")}`);
  });
  return { send, now: Date.now, pass: wait, close: () => socket.destroy() };
}

let run = 0;
/** Register a scenario for the model, and for a real server when there is one. */
function scenario(name, fn) {
  const backends = [["model", async () => createFakeRedis()]];
  if (process.env.MARQUE_TEST_REDIS) backends.push(["server", () => connectRedis(process.env.MARQUE_TEST_REDIS)]);
  for (const [label, open] of backends) {
    test(`${name} (${label})`, async () => {
      const redis = await open();
      const stream = `{marque-test-${process.pid}-${run += 1}}:events`;
      const make = options => createRedisQueue({ sendCommand: redis.send, stream, now: redis.now, consumer: "w1", ...options });
      const add = async (queue, ...bodies) => {
        for (const body of bodies) assert.equal((await queue.enqueue({ body })).ok, true);
      };
      try {
        await make().init();
        await fn({ redis, stream, make, add });
      } finally {
        redis.close();
      }
    });
  }
}

const LEASE = 40;
const ids = messages => messages.map(({ id }) => id);
const bodies = messages => messages.map(({ body }) => body);
const LOST = { ok: false, reason: "queue_lease_lost", retryable: false };

scenario("a message is stored, delivered once and removed", async ({ redis, stream, make, add }) => {
  const queue = make();
  assert.deepEqual(await queue.init(), { ok: true });
  await add(queue, "a", "é😀");
  const messages = await queue.receive({ waitTimeMs: 1 });
  assert.deepEqual(messages.map(m => [m.body, m.deliveryCount, m.reclaimed]), [["a", 1, false], ["é😀", 1, false]]);
  assert.deepEqual(await queue.receive({ waitTimeMs: 0 }), []);
  assert.deepEqual(await queue.ack(messages[0]), { ok: true, ackedCount: 1 });
  assert.deepEqual(await queue.ack(messages[0]), { ok: true, ackedCount: 0 }, "a repeated ACK is harmless");
  const { streamLength, pendingCount } = await queue.inspect();
  assert.deepEqual([streamLength, pendingCount], [1, 1]);
  await make({ deleteOnAck: false }).ack(messages[1]);
  assert.deepEqual([(await queue.inspect()).pendingCount, await redis.send(["XLEN", stream])], [0, 1]);
});

for (const [label, consumer] of [["another consumer", "w2"], ["the same consumer name", "w1"]]) {
  scenario(`after a claim by ${label}, the stale holder can settle nothing`, async ({ redis, make, add }) => {
    const [stalled, next] = [make(), make({ consumer })];
    await add(stalled, "a");
    const [stale] = await stalled.receive({ waitTimeMs: 0 });
    assert.deepEqual(await next.claimPending({ minIdleMs: 60_000 }), [], "the lease still holds, also after a restart");
    await redis.pass(LEASE + 5);
    const [current] = await next.claimPending({ minIdleMs: LEASE });
    assert.deepEqual([current.id, current.body, current.deliveryCount, current.reclaimed], [stale.id, "a", 2, true]);
    assert.deepEqual(current.receipt, { id: stale.id, consumer, deliveryCount: 2 });

    const before = await next.inspect();
    assert.deepEqual(await stalled.ack(stale), LOST);
    assert.deepEqual(await stalled.nack(stale, { delayMs: 0 }), LOST);
    assert.deepEqual(await stalled.deadLetter(stale, { reason: "client_error" }), LOST);
    assert.deepEqual(await next.inspect(), before);
    assert.deepEqual([before.streamLength, before.pendingCount, before.deadLetterLength], [1, 1, 0]);
    assert.deepEqual(await next.claimPending({ minIdleMs: 60_000 }), [], "the stale nack scheduled nothing");
    assert.deepEqual(await next.ack(current), { ok: true, ackedCount: 1 });
  });
}

scenario("a dead letter moves in one step, and a full dead-letter stream moves nothing", async ({ redis, stream, make, add }) => {
  const queue = make({ deadLetterMaxLen: 1 });
  await add(queue, "a", "b");
  const [first, second] = await queue.receive({ waitTimeMs: 0 });
  const result = await queue.deadLetter(first, { reason: "client_error", status: 409, poison: true, idempotencyKey: KEY });
  assert.deepEqual([result.ok, result.acked], [true, true]);
  const [[id, fields]] = await redis.send(["XRANGE", `${stream}:dlq`, "-", "+"]);
  assert.equal(id, result.messageId);
  assert.deepEqual(fields.slice(0, 8), ["v", "1", "body", "a", "truncated", "0", "reason", "client_error"]);
  assert.deepEqual(await queue.ack(first), { ok: true, ackedCount: 0 });
  assert.deepEqual(await queue.deadLetter(first, {}), LOST, "no second copy");

  assert.deepEqual(await queue.deadLetter(second, {}), { ok: false, reason: "queue_overloaded", retryable: true });
  const { streamLength, pendingCount, deadLetterLength } = await queue.inspect();
  assert.deepEqual([streamLength, pendingCount, deadLetterLength], [1, 1, 1]);
  assert.equal((await redis.send(["XRANGE", `${stream}:dlq`, "-", "+"]))[0][0], id, "kept the older dead letter");
  assert.equal((await make({ deadLetterMaxLen: null }).deadLetter(second, {})).ok, true);
});

scenario("a full stream refuses new messages and keeps every accepted one", async ({ make, add }) => {
  const queue = make({ maxLen: 3 });
  await add(queue, "a");
  const [pending] = await queue.receive({ waitTimeMs: 0 });
  const results = [];
  for (let i = 0; i < 20; i += 1) results.push(await queue.enqueue({ body: `n${i}` }));
  assert.deepEqual(results.map(r => r.ok), Array.from({ length: 20 }, (_, i) => i < 2));
  assert.deepEqual(results.at(-1), { ok: false, reason: "queue_overloaded", retryable: true });
  assert.deepEqual(bodies(await queue.claimPending({ minIdleMs: 0 })), ["a"]);
  const fresh = await queue.receive({ waitTimeMs: 0 });
  assert.deepEqual(bodies(fresh), ["n0", "n1"]);
  assert.deepEqual(await queue.ack(pending), LOST);
  await queue.ack(fresh[0]);
  await add(queue, "room again");
});

scenario("a scheduled retry is not claimed before it is due", async ({ redis, make, add }) => {
  const queue = make();
  await add(queue, "later", "soon", "crashed");
  const [later, soon] = await queue.receive({ waitTimeMs: 0 });
  assert.deepEqual(await queue.nack(later, { delayMs: 60_000 }), { ok: true });
  assert.deepEqual(await queue.nack(soon, { delayMs: LEASE }), { ok: true });
  assert.deepEqual(await queue.claimPending({ minIdleMs: 60_000 }), []);
  await redis.pass(LEASE + 5);
  assert.deepEqual((await queue.claimPending({ minIdleMs: 60_000 })).map(m => [m.body, m.deliveryCount]), [["soon", 2]]);
  assert.deepEqual((await queue.claimPending({ minIdleMs: LEASE })).map(m => [m.body, m.deliveryCount]), [["crashed", 2]]);
  assert.deepEqual(await queue.claimPending({ minIdleMs: 60_000 }), [], "its old schedule is gone");
  // Three looks at the delayed message did not count as deliveries: its first receipt is still good.
  assert.deepEqual(await queue.ack(later), { ok: true, ackedCount: 1 });
});

scenario("without a clock option, skewed workers neither retry early nor late", async ({ redis, make, add }) => {
  const [failing, healthy] = [make({ now: undefined }), make({ now: undefined, consumer: "w2" })];
  await add(failing, "slow 90s", "fast 90s", "slow 1s", "fast 1s", "now");
  const messages = await failing.receive({ waitTimeMs: 0 });
  // Time already spent on a message does not count towards its delay.
  await redis.pass(1_100);
  for (const [i, [offset, delayMs]] of [[-120_000, 90_000], [120_000, 90_000], [-120_000, 1_000], [120_000, 1_000], [120_000, 0]].entries()) {
    assert.deepEqual(await skewed(offset, () => failing.nack(messages[i], { delayMs })), { ok: true });
  }
  const claim = async offset => bodies(await skewed(offset, () => healthy.claimPending({ minIdleMs: 60_000 })));
  assert.deepEqual(await claim(0), ["now"]);
  for (const offset of [-120_000, 120_000]) assert.deepEqual(await claim(offset), []);
  await redis.pass(1_050);
  assert.deepEqual(await claim(-120_000), ["slow 1s", "fast 1s"]);
  assert.deepEqual(await claim(120_000), []);
});

scenario("without a clock option, a stale nack still schedules nothing", async ({ redis, stream, make, add }) => {
  const [stalled, next] = [make({ now: undefined }), make({ now: undefined, consumer: "w2" })];
  await add(stalled, "a");
  const [stale] = await stalled.receive({ waitTimeMs: 0 });
  const [current] = await next.claimPending({ minIdleMs: 0 });
  assert.deepEqual(await stalled.nack(stale, { delayMs: 0 }), LOST);
  assert.equal(await redis.send(["HGET", `${stream}:retry:${GROUP}`, stale.id]), null);
  assert.deepEqual(await next.claimPending({ minIdleMs: 60_000 }), []);
  assert.deepEqual(await next.ack(current), { ok: true, ackedCount: 1 });
});

scenario("a deadline from an earlier version is honored, and an unreadable schedule waits for the lease", async ({ redis, stream, make, add }) => {
  const queue = make({ now: undefined });
  await add(queue, "deadline", "bad idle", "bad deadline");
  const [deadline, ...unreadable] = await queue.receive({ waitTimeMs: 0 });
  const schedule = ({ id }, value) => redis.send(["HSET", `${stream}:retry:${GROUP}`, id, value]);
  await schedule(deadline, String(Date.now() + 60_000));
  await schedule(unreadable[0], "i:bad");
  await schedule(unreadable[1], "bad");
  assert.deepEqual(await queue.claimPending({ minIdleMs: 60_000 }), []);
  await redis.pass(LEASE + 5);
  assert.deepEqual(bodies(await queue.claimPending({ minIdleMs: LEASE })), ["bad idle", "bad deadline"]);
  assert.deepEqual(bodies(await skewed(61_000, () => queue.claimPending({ minIdleMs: 60_000 }))), ["deadline"]);
});

scenario("the retry schedule outlives its longest delay", async ({ redis, stream, make, add }) => {
  const queue = make();
  await add(queue, "long", "short");
  const [long, short] = await queue.receive({ waitTimeMs: 0 });
  await queue.nack(long, { delayMs: 10_000_000 });
  await queue.nack(short, { delayMs: 1 });
  const ttl = await redis.send(["PTTL", `${stream}:retry:${GROUP}`]);
  assert.ok(ttl > 39_000_000 && ttl <= 40_000_000, String(ttl));
});

scenario("a message deleted from the stream is cleared, and does not hide the others", async ({ redis, stream, make, add }) => {
  const queue = make();
  await add(queue, "a", "b", "c");
  const [first, second] = await queue.receive({ waitTimeMs: 0 });
  await queue.nack(second, { delayMs: 0 });
  for (const { id } of [first, second]) await redis.send(["XDEL", stream, id]);
  assert.deepEqual(bodies(await queue.claimPending({ minIdleMs: 0 })), ["c"]);
  assert.equal((await queue.inspect()).pendingCount, 1);
});

scenario("claims read a long pending list to its end, once around", async ({ make, add }) => {
  const queue = make({ maxLen: null });
  const all = Array.from({ length: 250 }, (_, i) => `m${i}`);
  await add(queue, ...all);
  const messages = await queue.receive({ maxMessages: 1000, waitTimeMs: 0 });
  assert.equal(messages.length, 250);
  for (const message of messages.slice(0, 120)) await queue.nack(message, { delayMs: 60_000 });
  const first = await queue.claimPending({ maxMessages: 100, minIdleMs: 0 });
  assert.deepEqual(bodies(first), all.slice(120, 220), "delayed messages at the front hid the rest");
  const second = await queue.claimPending({ maxMessages: 100, minIdleMs: 0 });
  assert.deepEqual(bodies(second), [...all.slice(220), ...all.slice(120, 190)]);
  assert.equal(new Set(ids(second)).size, 100, "claimed one message twice in one call");
});

scenario("worker and collector: refusals, retries, poison and an outage lose nothing", async ({ redis, stream, make }) => {
  const token = "s3cr3t-token";
  const stored = new Map();
  const attempts = new Map();
  const sink = createHttpSink({
    url: "https://s3cr3t-host.example/v1", token, maxRetries: 0,
    fetch: async (_, init) => {
      const key = init.headers["Idempotency-Key"];
      attempts.set(key, (attempts.get(key) ?? 0) + 1);
      const { page } = JSON.parse(init.body);
      const headers = { "Idempotency-Key": key };
      if (page === "/poison") return new Response(null, { status: 409, headers });
      if (page === "/down" || (page === "/flaky" && attempts.get(key) === 1)) return new Response(null, { status: 503 });
      const isRepeat = stored.has(key);
      stored.set(key, init.body);
      return new Response(null, { status: isRepeat ? 200 : 201, headers });
    },
  });
  const queue = make();
  const produce = createQueueSink({ queue: make({ consumer: undefined }) });
  const keys = {};
  for (const page of ["/pricing", "/flaky", "/poison", "/down"]) {
    const result = await produce(event({ page }));
    assert.deepEqual([result.ok, result.driver], [true, "redis"]);
    keys[page] = result.idempotencyKey;
  }
  assert.ok(!JSON.stringify(await redis.send(["XRANGE", stream, "-", "+"])).includes("s3cr3t"));

  const worker = createQueueWorker({ queue, sink, now: redis.now, waitTimeMs: 0, claimIdleMs: 60_000, defaultRetryDelayMs: LEASE, maxRetryDelayMs: LEASE, maxDeliveries: 2 });
  const first = await worker.drainOnce();
  assert.deepEqual([first.delivered, first.deadLettered, first.retried], [1, 1, 2]);
  assert.equal((await worker.drainOnce()).total, 0, "retried before it was due");
  await redis.pass(LEASE + 5);
  const second = await worker.drainOnce();
  assert.deepEqual([second.reclaimed, second.delivered, second.deadLettered], [2, 1, 1]);
  assert.equal(second.results[1].exhausted, true);

  assert.deepEqual([...stored.keys()], [keys["/pricing"], keys["/flaky"]]);
  const { streamLength, pendingCount, deadLetterLength } = await queue.inspect();
  assert.deepEqual([streamLength, pendingCount, deadLetterLength], [0, 0, 2]);
  const dead = (await redis.send(["XRANGE", `${stream}:dlq`, "-", "+"])).map(([, fields]) => fields);
  const field = (fields, name) => fields[fields.indexOf(name) + 1];
  assert.deepEqual(dead.map(f => [field(f, "reason"), field(f, "exhausted"), field(f, "idempotencyKey")]), [
    ["client_error", "0", keys["/poison"]], ["server_error", "1", keys["/down"]],
  ]);
  assert.equal(parseQueueEnvelope(field(dead[1], "body")).envelope.event.page, "/down", "a dead letter can be sent again");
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

const dlqField = (fields, name) => fields[fields.indexOf(name) + 1];

scenario("base and extended events survive receive, nack, claim and dead letter byte for byte", async ({ redis, stream, make }) => {
  assert.ok(MAX_DLQ_BODY_BYTES >= MAX_QUEUE_ENVELOPE_BYTES, "no valid envelope is ever cut");
  const queue = make();
  const produce = createQueueSink({ queue: make({ consumer: undefined }) });
  const events = [event(), event({ metrics: metrics() }), event({ metrics: metrics({ format: "html", processingUs: 0, region: null, compression: "gzip" }) })];
  const keys = [];
  for (const each of events) keys.push((await produce(reversed(each))).idempotencyKey);
  const check = messages => {
    const parsed = messages.map(({ body }) => parseQueueEnvelope(body).envelope);
    assert.deepEqual(parsed.map(({ idempotencyKey, event: given }) => [idempotencyKey, JSON.stringify(given)]), events.map((each, i) => [keys[i], JSON.stringify(each)]));
    return messages;
  };

  const received = check(await queue.receive({ waitTimeMs: 0 }));
  for (const message of received) assert.deepEqual(await queue.nack(message, { delayMs: LEASE }), { ok: true });
  await redis.pass(LEASE + 5);
  const retried = check(await queue.claimPending({ minIdleMs: 60_000 })); // due
  await redis.pass(LEASE + 5);
  const reclaimed = check(await make({ consumer: "w2" }).claimPending({ minIdleMs: LEASE })); // abandoned
  assert.deepEqual([retried, reclaimed].map(list => list.map(m => m.deliveryCount)), [[2, 2, 2], [3, 3, 3]]);
  assert.deepEqual(bodies(reclaimed), bodies(received));

  assert.deepEqual(await queue.ack(reclaimed[0]), { ok: true, ackedCount: 1 });
  const dead = reclaimed.slice(1);
  for (const [i, message] of dead.entries()) {
    assert.equal((await queue.deadLetter(message, { reason: "server_error", exhausted: true, idempotencyKey: keys[i + 1] })).ok, true);
  }
  const entries = (await redis.send(["XRANGE", `${stream}:dlq`, "-", "+"])).map(([, fields]) => fields);
  assert.deepEqual(entries.map(fields => [dlqField(fields, "body"), dlqField(fields, "truncated"), dlqField(fields, "idempotencyKey")]),
    dead.map(({ body }, i) => [body, "0", keys[i + 1]]));

  // Replayed as the README describes, each is the same event under the same key.
  for (const fields of entries) assert.equal((await queue.enqueue({ body: dlqField(fields, "body") })).ok, true);
  assert.deepEqual(bodies(await queue.receive({ waitTimeMs: 0 })), bodies(dead));
});

test("an envelope without its text is serialized with metrics in canonical order", async () => {
  const envelope = { schema: "marque.queue.v1", idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:16Z", event: event({ metrics: metrics() }) };
  const { queue, calls } = scripted([[1, "5-1"]]);
  assert.equal((await queue.enqueue({ envelope: reversed(envelope) })).ok, true);
  assert.equal(calls[0].at(-1), JSON.stringify(envelope));
  const bad = { ...envelope, event: event({ metrics: metrics({ format: "s3cr3t" }) }) };
  assert.deepEqual(await queue.enqueue({ envelope: bad }), { ok: false, reason: "invalid_event", retryable: false });
  assert.equal(calls.length, 1);
});

scenario("worker and collector: metrics survive a failed delivery, and malformed ones are dead-lettered", async ({ redis, stream, make, add }) => {
  const requests = [];
  const sink = createHttpSink({
    url: "https://collector.example/v1", token: "token-1", maxRetries: 0,
    fetch: async (_, init) => {
      const key = init.headers["Idempotency-Key"];
      requests.push([key, init.body]);
      return new Response(null, { status: requests.length <= 2 ? 503 : 201, headers: { "Idempotency-Key": key } });
    },
  });
  const queue = make();
  const produce = createQueueSink({ queue });
  const events = [event(), event({ metrics: metrics() })];
  const sent = [];
  for (const each of events) sent.push([(await produce(each)).idempotencyKey, JSON.stringify(each)]);
  const bad = JSON.stringify({ schema: "marque.queue.v1", idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:16Z", event: event({ metrics: null }) });
  await add(queue, bad);

  const worker = createQueueWorker({ queue, sink, now: redis.now, waitTimeMs: 0, claimIdleMs: 60_000, defaultRetryDelayMs: LEASE, maxRetryDelayMs: LEASE });
  const first = await worker.drainOnce();
  assert.deepEqual([first.delivered, first.retried, first.deadLettered], [0, 2, 1]);
  await redis.pass(LEASE + 5);
  assert.equal((await worker.drainOnce()).delivered, 2);
  assert.deepEqual(requests, [...sent, ...sent]);
  const [[, fields]] = await redis.send(["XRANGE", `${stream}:dlq`, "-", "+"]);
  assert.deepEqual(["body", "reason", "poison"].map(name => dlqField(fields, name)), [bad, "invalid_event", "1"]);
  const { streamLength, pendingCount } = await queue.inspect();
  assert.deepEqual([streamLength, pendingCount], [0, 0]);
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

scenario("agent events of both schemas survive receive, nack, claim, dead letter and replay byte for byte", async ({ redis, stream, make }) => {
  const queue = make();
  const produce = createQueueSink({ queue: make({ consumer: undefined }) });
  const events = [
    readerEvent(), observation(), observation({ metrics: metrics() }), readerEvent({ metrics: metrics() }), ambiguous(),
  ];
  const keys = [];
  for (const each of events) keys.push((await produce(reversed(each))).idempotencyKey);
  assert.equal((await produce(observation({ agent: NO_SIGNAL }))).reason, "invalid_event");
  const check = (messages, from = 0) => {
    const parsed = messages.map(({ body }) => parseQueueEnvelope(body).envelope);
    assert.deepEqual(parsed.map(({ idempotencyKey, event: given }) => [idempotencyKey, JSON.stringify(given)]),
      events.map((each, i) => [keys[i], JSON.stringify(each)]).slice(from));
    return messages;
  };

  const received = check(await queue.receive({ waitTimeMs: 0 }));
  for (const message of received) assert.deepEqual(await queue.nack(message, { delayMs: LEASE }), { ok: true });
  await redis.pass(LEASE + 5);
  const retried = check(await queue.claimPending({ minIdleMs: 60_000 }));
  assert.deepEqual(bodies(retried), bodies(received));
  for (const message of retried.slice(0, 2)) assert.deepEqual(await queue.ack(message), { ok: true, ackedCount: 1 });
  for (const message of retried.slice(2)) assert.equal((await queue.deadLetter(message, { reason: "server_error", exhausted: true })).ok, true);

  const dead = (await redis.send(["XRANGE", `${stream}:dlq`, "-", "+"])).map(([, fields]) => fields);
  assert.deepEqual(dead.map(fields => [dlqField(fields, "body"), dlqField(fields, "truncated")]), retried.slice(2).map(({ body }) => [body, "0"]));
  for (const fields of dead) assert.equal((await queue.enqueue({ body: dlqField(fields, "body") })).ok, true);
  check(await queue.receive({ waitTimeMs: 0 }), 2);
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
/** Each step once, every other one by nobody in particular. */
const ACTION_EVENTS = ACTION_STEPS.map((step, i) => action({ ...step, reader: i % 2 === 0 ? "Perplexity-User" : null }));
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

test("an invalid action event is refused before any Redis command", async () => {
  const { queue, calls } = scripted([[1, "5-1"]]);
  const produce = createQueueSink({ queue });
  for (const bad of MALFORMED_ACTION_EVENTS) {
    const result = await produce(bad);
    assert.deepEqual([result.ok, result.reason, result.attempts, result.retryable], [false, "invalid_event", 0, false], inspect(bad));
    assert.doesNotMatch(inspect(result), /s3cr3t|availability/);
    // Also for a caller that hands the driver an envelope without its text.
    const envelope = { schema: "marque.queue.v1", idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:16Z", event: bad };
    assert.deepEqual(await queue.enqueue({ envelope }), { ok: false, reason: "invalid_event", retryable: false });
  }
  assert.equal(calls.length, 0);

  for (const each of ACTION_EVENTS) assert.equal((await produce(reversed(each))).ok, true);
  assert.deepEqual(calls.map(args => JSON.stringify(JSON.parse(args.at(-1)).event)), ACTION_EVENTS.map(each => JSON.stringify(each)));
  const envelope = { schema: "marque.queue.v1", idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:16Z", event: action() };
  await queue.enqueue({ envelope: reversed(envelope) });
  assert.equal(calls.at(-1).at(-1), JSON.stringify(envelope));
});

scenario("worker and collector: all three schemas survive a crash, a retry, a dead letter and a replay", async ({ redis, stream, make, add }) => {
  const events = [event(), readerEvent({ metrics: metrics() }), observation(), ...ACTION_EVENTS, action({ action: "stuck" })];
  const produce = createQueueSink({ queue: make({ consumer: undefined }) });
  const want = [];
  for (const each of events) {
    const { ok, idempotencyKey } = await produce(reversed(each));
    assert.equal(ok, true);
    want.push([idempotencyKey, JSON.stringify(each)]);
  }
  const malformed = JSON.stringify({
    schema: "marque.queue.v1", idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:16Z", event: action({ action: "/api/availability" }),
  });
  await add(make(), malformed);

  // A worker that took everything and then died.
  const abandoned = await make({ consumer: "w0" }).receive({ maxMessages: 50, waitTimeMs: 0 });
  const readBody = body => { const { idempotencyKey, event: given } = JSON.parse(body); return [idempotencyKey, JSON.stringify(given)]; };
  assert.deepEqual(bodies(abandoned.slice(0, -1)).map(readBody), want);
  await redis.pass(LEASE + 5);

  const requests = [];
  let isDown = true;
  let isStuck = true;
  const sink = createHttpSink({
    url: "https://collector.example/v1", token: "token-1", maxRetries: 0,
    fetch: async (_, init) => {
      const key = init.headers["Idempotency-Key"];
      requests.push([key, init.body]);
      const refuse = isDown || (isStuck && key === want.at(-1)[0]);
      return new Response(null, { status: refuse ? 503 : 201, headers: { "Idempotency-Key": key } });
    },
  });
  const queue = make();
  const problems = [];
  const worker = createQueueWorker({
    queue, sink, now: redis.now, batchSize: 50, waitTimeMs: 0, claimIdleMs: LEASE, leaseMs: 60_000, defaultRetryDelayMs: LEASE,
    maxRetryDelayMs: LEASE, maxDeliveries: 3, onError: problem => { problems.push(problem); },
  });
  const first = await worker.drainOnce();
  assert.deepEqual([first.reclaimed, first.delivered, first.retried, first.deadLettered], [events.length + 1, 0, events.length, 1]);
  isDown = false;
  await redis.pass(LEASE + 5);
  const second = await worker.drainOnce();
  assert.deepEqual([second.reclaimed, second.delivered, second.retried, second.deadLettered], [events.length, events.length - 1, 0, 1]);
  assert.deepEqual(requests, [...want, ...want], "the same body and key each time");
  assert.doesNotMatch(inspect(problems, { depth: 9 }), /availability|stuck|User/);

  const dead = (await redis.send(["XRANGE", `${stream}:dlq`, "-", "+"])).map(([, fields]) => fields);
  assert.deepEqual(dead.map(fields => ["body", "reason", "poison", "exhausted", "truncated"].map(name => dlqField(fields, name))), [
    [malformed, "invalid_event", "1", "0", "0"], [abandoned.at(-2).body, "server_error", "0", "1", "0"],
  ]);

  isStuck = false;
  assert.equal((await queue.enqueue({ body: dlqField(dead[1], "body") })).ok, true);
  assert.equal((await worker.drainOnce()).delivered, 1);
  assert.deepEqual(requests.at(-1), want.at(-1), "a replay is the same event under the same key");
  const { streamLength, pendingCount } = await queue.inspect();
  assert.deepEqual([streamLength, pendingCount], [0, 0]);
});
