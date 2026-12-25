// The Redis and Valkey tests against a real server. Not run by `npm test`:
//
//   node --test cache/redis-live.mjs
//
// It starts a server of its own on a free local port and removes it again.
//
//   MARQUE_REDIS_BIN          the server to start, default "redis-server"; a path or a name, also valkey-server
//   MARQUE_REDIS_URL          use this running server instead, redis://[user:password@]host:port. Only keys
//                             under a random prefix are touched, and they are deleted at the end
//   MARQUE_NODE_REDIS_MODULE  connect with node-redis from this package directory or file, instead of the
//                             small client below
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { connect as connectSocket, createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { runCacheStoreConformanceTests } from "./conformance.mjs";
import { createCompactHtmlCache } from "./index.mjs";
import { randomHex } from "./policy.mjs";
import { createRedisCacheStore } from "./redis.mjs";

const { MARQUE_REDIS_BIN = "redis-server", MARQUE_REDIS_URL, MARQUE_NODE_REDIS_MODULE } = process.env;
const PREFIX = `marque-live-${randomHex(8)}`;
const HOST = "127.0.0.1";
const READY_TIMEOUT_MS = 10_000;

// --- A minimal RESP2 client ----------------------------------------------------------

/** The reply at `offset` as `{ value, end }`, or null when it has not fully arrived. An error reply is an Error. */
function parseReply(buffer, offset = 0) {
  const lineEnd = buffer.indexOf("\r\n", offset);
  if (lineEnd === -1) return null;
  const type = String.fromCharCode(buffer[offset]);
  const line = buffer.toString("utf8", offset + 1, lineEnd);
  const next = lineEnd + 2;
  if (type === "+") return { value: line, end: next };
  if (type === "-") return { value: new Error(line), end: next };
  if (type === ":") return { value: Number(line), end: next };
  const length = Number(line);
  if (length === -1) return { value: null, end: next };
  if (type === "$") {
    if (buffer.length < next + length + 2) return null;
    return { value: buffer.toString("utf8", next, next + length), end: next + length + 2 };
  }
  assert.equal(type, "*", "a RESP2 reply");
  const value = [];
  let end = next;
  while (value.length < length) {
    const item = parseReply(buffer, end);
    if (!item) return null;
    value.push(item.value);
    end = item.end;
  }
  return { value, end };
}

/** A connection that sends commands at once and matches the replies to them in order. */
async function connectResp({ host, port, username, password }) {
  const socket = connectSocket({ host, port, noDelay: true });
  const waiting = [];
  let received = [];
  let failure = null;
  const fail = error => {
    failure ??= error;
    for (const { reject } of waiting.splice(0)) reject(failure);
  };
  await new Promise((resolve, reject) => { socket.once("connect", resolve).once("error", reject); });
  socket.on("error", fail).on("close", () => fail(new Error("Connection closed")));
  socket.on("data", chunk => {
    received.push(chunk);
    let buffer = Buffer.concat(received);
    for (let reply = parseReply(buffer); reply; reply = parseReply(buffer)) {
      buffer = buffer.subarray(reply.end);
      const { resolve, reject } = waiting.shift();
      if (reply.value instanceof Error) reject(reply.value);
      else resolve(reply.value);
    }
    received = [buffer];
  });
  const sendCommand = args => new Promise((resolve, reject) => {
    if (failure) {
      reject(failure);
      return;
    }
    waiting.push({ resolve, reject });
    socket.write(`*${args.length}\r\n${args.map(arg => `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`).join("")}`);
  });
  if (password) await sendCommand(["AUTH", ...(username ? [username] : []), password]);
  return { options: { sendCommand }, sendCommand, close: () => { socket.destroy(); } };
}

// --- node-redis ------------------------------------------------------------------------

/** createClient() of the package or file MARQUE_NODE_REDIS_MODULE names. */
async function loadNodeRedis() {
  const file = createRequire(import.meta.url).resolve(path.resolve(MARQUE_NODE_REDIS_MODULE));
  const module = await import(pathToFileURL(file).href);
  const createClient = module.createClient ?? module.default?.createClient;
  assert.equal(typeof createClient, "function", "MARQUE_NODE_REDIS_MODULE has createClient()");
  return createClient;
}

async function connectNodeRedis({ host, port, username, password }) {
  const createClient = await loadNodeRedis();
  const client = createClient({ socket: { host, port, reconnectStrategy: false }, username, password, disableOfflineQueue: true });
  client.on("error", () => {});
  await client.connect();
  const close = () => (client.isOpen ? (client.destroy ?? client.disconnect).call(client) : undefined);
  return { options: { client }, sendCommand: args => client.sendCommand(args), close };
}

const connect = target => (MARQUE_NODE_REDIS_MODULE ? connectNodeRedis(target) : connectResp(target));

// --- Server ----------------------------------------------------------------------------

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once("error", reject).listen(0, HOST, resolve); });
  const { port } = server.address();
  await new Promise(resolve => { server.close(resolve); });
  return port;
}

/** True once the server that answers there is this process, not another one that took the port. */
async function answersAs(child, target) {
  let connection;
  try {
    connection = await connectResp(target);
    return await connection.sendCommand(["PING"]) === "PONG" &&
      (await connection.sendCommand(["INFO", "server"])).includes(`process_id:${child.pid}\r\n`);
  } catch {
    return false; // not listening yet
  } finally {
    connection?.close();
  }
}

/** Start a server that writes nothing outside its own temporary directory, and wait until it answers. */
async function startServer() {
  const dir = mkdtempSync(path.join(tmpdir(), "marque-redis-live-"));
  const target = { host: HOST, port: await freePort() };
  const logFile = path.join(dir, "server.log");
  const log = openSync(logFile, "a");
  const child = spawn(MARQUE_REDIS_BIN, [
    "--bind", HOST, "--port", String(target.port), "--save", "", "--appendonly", "no", "--dir", dir,
  ], { stdio: ["ignore", log, log] });
  closeSync(log);
  let failure = null;
  const exited = new Promise(resolve => {
    child.once("exit", code => { failure ??= new Error(`it exited with ${code}`); resolve(); });
    child.once("error", error => { failure ??= error; resolve(); });
  });
  const killNow = () => {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  };
  const onSignal = () => { process.exit(1); }; // runs killNow
  process.once("exit", killNow).once("SIGINT", onSignal).once("SIGTERM", onSignal);
  const stop = async () => {
    if (failure === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await exited;
    clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
    process.off("exit", killNow).off("SIGINT", onSignal).off("SIGTERM", onSignal);
  };
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (failure === null && !(await answersAs(child, target))) {
    if (Date.now() > deadline) failure = new Error("it did not answer in time");
    else await delay(25);
  }
  if (failure === null) return { target, stop };
  const reason = `${failure.message}\n${readFileSync(logFile, "utf8").slice(-1000)}`;
  if (child.exitCode === null && child.pid !== undefined) child.kill("SIGKILL");
  await stop();
  throw new Error(`could not start ${MARQUE_REDIS_BIN}: ${reason}`);
}

function parseTarget(url) {
  const { protocol, hostname, port, username, password } = new URL(url);
  if (protocol !== "redis:") throw new Error("MARQUE_REDIS_URL must start with redis://");
  return {
    host: hostname.replace(/^\[|\]$/g, ""), port: Number(port || 6379),
    username: decodeURIComponent(username) || undefined, password: decodeURIComponent(password) || undefined,
  };
}

let target;
let stopServer = async () => {};
let admin; // for looking at, and deleting, keys the way an operator or an eviction would
let prefixCount = 0;
const nextPrefix = () => `${PREFIX}:${++prefixCount}`;

/** Every key under a prefix. */
async function keysOf(prefix) {
  const found = new Set();
  let cursor = "0";
  do {
    const [next, keys] = await admin.sendCommand(["SCAN", cursor, "MATCH", `${prefix}:*`, "COUNT", "1000"]);
    for (const key of keys) found.add(key);
    cursor = String(next);
  } while (cursor !== "0");
  return [...found];
}

before(async () => {
  if (MARQUE_REDIS_URL) target = parseTarget(MARQUE_REDIS_URL);
  else ({ target, stop: stopServer } = await startServer());
  admin = await connectResp(target);
});

after(async () => {
  try {
    if (MARQUE_REDIS_URL && admin) for (const key of await keysOf(PREFIX)) await admin.sendCommand(["DEL", key]);
  } finally {
    admin?.close();
    await stopServer();
  }
});

// --- Conformance -------------------------------------------------------------------------

function createClock() {
  const clock = () => clock.ms;
  clock.ms = Date.now();
  clock.advance = delta => { clock.ms += delta; };
  return clock;
}

runCacheStoreConformanceTests({
  name: MARQUE_NODE_REDIS_MODULE ? "a real server through node-redis" : "a real server",
  supportsCoherency: true,
  supportsSyncStats: false,
  supportsExactCounts: false,
  async createHarness() {
    const keyPrefix = nextPrefix();
    const clock = createClock();
    const connections = [];
    const open = async () => {
      const connection = await connect(target);
      connections.push(connection);
      return createRedisCacheStore({ ...connection.options, keyPrefix, now: clock, operationTimeoutMs: 10_000 });
    };
    return {
      store: await open(),
      createSecondStore: open,
      clock,
      cleanup: async () => { for (const connection of connections) await connection.close(); },
    };
  },
});

// --- What only a real server can show ----------------------------------------------------

const URL_A = "https://example.com/pricing";
const NO_CACHE = Object.freeze({ "cache-control": "no-cache" });
const LANGUAGE = Object.freeze({ vary: "Accept-Language" });
const [EN, FR] = ["en", "fr"].map(language => Object.freeze({ "accept-language": language }));

/** A public page. `headers` override; null removes. */
const page = (version, headers = {}) => new Response(`full ${version}`, {
  headers: Object.entries({ "content-type": "text/html", "cache-control": "public, max-age=600", etag: `"${version}"`, ...headers }).filter(([, value]) => value !== null),
});
const transform = async response => (response.status === 200
  ? { response: new Response((await response.text()).replace("full ", ""), { headers: response.headers }), rewritten: true }
  : { response, rewritten: false });

/** The same in the other format when asked to, with one action, as core reports it. */
const transformTo = format => async upstream => {
  const { response, rewritten } = await transform(upstream);
  if (!rewritten) return { response, rewritten };
  response.headers.set("content-type", `text/${format}; charset=utf-8`);
  if (format === "markdown") response.headers.set("x-content-type-options", "nosniff");
  return { response, rewritten, deliveredActions: [{ endpoint: "/api/check", format }] };
};

/**
 * One server instance with its own connection. `origin.answer` makes the response of every fetch, `view` what the
 * instance sees of its store, and `last` is what resolve() returned last.
 */
async function createInstance(t, origin, {
  keyPrefix, store: storeOptions = {}, open = connect, transform: ownTransform = transform, view = store => store, ...cacheOptions
}) {
  const connection = await open(target);
  t.after(() => connection.close());
  const failures = [];
  const instance = { last: null };
  const cache = createCompactHtmlCache({
    storeTimeoutMs: 10_000, onStoreError: ({ op, reason }) => { failures.push(`${op} ${reason}`); }, ...cacheOptions,
    store: view(createRedisCacheStore({ keyPrefix, operationTimeoutMs: 5_000, ...storeOptions, ...connection.options })),
  });
  const get = async (headers = {}, url = URL_A) => {
    const result = await cache.resolve({
      request: new Request(url, { headers }),
      fetchUpstream: async () => { origin.fetches++; return origin.answer(url); },
      transform: ownTransform,
    });
    instance.last = result;
    return `${result.cacheStatus} ${await result.response.text()}`;
  };
  return Object.assign(instance, { cache, get, failures });
}

const createOrigin = () => ({ fetches: 0, answer: () => page("v1") });

/** Send a request whose answer is on its way until the returned function is called. */
async function startSlow(instance, origin, answer, headers) {
  let arrive;
  origin.answer = () => new Promise(resolve => { arrive = () => resolve(answer); });
  const result = instance.get(headers);
  while (!arrive) await delay(1);
  return () => { arrive(); return result; };
}

/** What another instance does while an older page is on its way: the origin's answer to it, or a purge. */
const NEWER = {
  "new-public": one => one.get(),
  "new-variant": (one, origin) => { origin.answer = () => page("new", LANGUAGE); return one.get(); },
  ...Object.fromEntries(["no-cache", "private", "no-store", "no-transform"].map(directive =>
    [directive, (one, origin) => { origin.answer = () => page("new", { "cache-control": directive }); return one.get(); }])),
  "page-gone": (one, origin) => { origin.answer = () => new Response("gone", { status: 404 }); return one.get(); },
  "a reader's no-store": one => one.get({ "cache-control": "no-store" }),
  purge: one => one.cache.invalidate(URL_A),
};

/** The only generation key and page key under a prefix. */
async function onlyKeys(keyPrefix) {
  const keys = await keysOf(keyPrefix);
  const [generation, ...otherGenerations] = keys.filter(key => key.endsWith("}:g"));
  const [stored, ...otherPages] = keys.filter(key => key.includes("}:u:"));
  assert.deepEqual([otherGenerations, otherPages], [[], []]);
  return { generation, stored };
}

/** Every key under a prefix with its fields, to show that nothing was written. */
async function dump(keyPrefix) {
  const keys = (await keysOf(keyPrefix)).sort();
  return Promise.all(keys.map(async key => [key, await admin.sendCommand(["HGETALL", key])]));
}

/** For createInstance(): a connection whose commands fail while `link.isDown`. `link.sent` gets the size of each. */
function createLink() {
  const link = { isDown: false, sent: [] };
  link.open = async to => {
    const connection = await connect(to);
    const { client, sendCommand = args => client.sendCommand(args) } = connection.options;
    return {
      options: {
        sendCommand: async args => {
          if (link.isDown) throw new Error("Connection closed");
          link.sent.push(Buffer.byteLength(args.join("")));
          return sendCommand(args);
        },
      },
      close: () => connection.close(),
    };
  };
  return link;
}

for (const frontCache of [false, true]) {
  describe(`on a real server${frontCache ? ", with a front cache" : ""}`, () => {
    test(`a slow page is not stored after the newer one was evicted`, async t => {
      for (const [action, act] of Object.entries(NEWER)) {
        const keyPrefix = nextPrefix();
        const clock = createClock();
        const origin = createOrigin();
        const open = () => createInstance(t, origin, { keyPrefix, frontCache, now: clock, store: { now: clock } });
        const [one, two, three] = [await open(), await open(), await open()];
        const finish = await startSlow(one, origin, page("old"));
        origin.answer = () => page("new");
        await act(two, origin);
        for (const key of (await keysOf(keyPrefix)).filter(name => name.includes("}:u:"))) await admin.sendCommand(["DEL", key]);
        assert.equal(await finish(), "miss old", action);
        origin.answer = () => page("current");
        assert.deepEqual([await three.get(), await two.get(), await one.get()], ["miss current", "hit current", "hit current"], action);
        assert.deepEqual([one.failures, two.failures, three.failures], [[], [], []]);
      }
    });

    test(`nor after another variant has brought its key back`, async t => {
      const keyPrefix = nextPrefix();
      const clock = createClock();
      const origin = createOrigin();
      const open = () => createInstance(t, origin, { keyPrefix, frontCache, now: clock, store: { now: clock } });
      const [one, two, three, four] = [await open(), await open(), await open(), await open()];
      const finish = await startSlow(one, origin, page("en-old", LANGUAGE), EN);
      origin.answer = () => page("en-new", LANGUAGE);
      assert.equal(await two.get(EN), "miss en-new");
      for (const key of (await keysOf(keyPrefix)).filter(name => name.includes("}:u:"))) await admin.sendCommand(["DEL", key]);
      origin.answer = () => page("fr-new", LANGUAGE);
      assert.equal(await four.get(FR), "miss fr-new");
      assert.equal(await finish(), "miss en-old");
      assert.equal(await three.get(FR), "hit fr-new");
      origin.answer = () => page("en-current", LANGUAGE);
      assert.deepEqual([await three.get(EN), await one.get(EN), await one.get(FR)], ["miss en-current", "hit en-current", "hit fr-new"]);
    });

    test(`nor after the newer one expired while another variant stayed`, async t => {
      const keyPrefix = nextPrefix();
      const clock = createClock();
      const origin = createOrigin();
      const open = () => createInstance(t, origin, { keyPrefix, frontCache, now: clock, store: { now: clock } });
      const [one, two, three, four] = [await open(), await open(), await open(), await open()];
      const finish = await startSlow(one, origin, page("en-old", LANGUAGE), EN);
      origin.answer = () => page("en-new", { ...LANGUAGE, etag: null, "cache-control": "public, max-age=1" });
      assert.equal(await two.get(EN), "miss en-new");
      origin.answer = () => page("fr-v1", LANGUAGE);
      assert.equal(await two.get(FR), "miss fr-v1");
      clock.advance(1_001);
      assert.equal(await four.get(FR), "hit fr-v1", "this read removes the expired one");
      assert.equal(four.cache.stats().evicted, 1);
      assert.equal(await finish(), "miss en-old");
      assert.equal(await three.get(FR), "hit fr-v1");
      origin.answer = () => page("en-current", LANGUAGE);
      assert.deepEqual([await three.get(EN), await one.get(EN), await one.get(FR)], ["miss en-current", "hit en-current", "hit fr-v1"]);
    });

    test(`variants fetched side by side are both stored, whichever comes first`, async t => {
      const keyPrefix = nextPrefix();
      const clock = createClock();
      const origin = createOrigin();
      const open = () => createInstance(t, origin, { keyPrefix, frontCache, now: clock, store: { now: clock } });
      const [one, two, three] = [await open(), await open(), await open()];
      const finish = await startSlow(one, origin, page("en", LANGUAGE), EN);
      origin.answer = () => page("fr", LANGUAGE);
      assert.equal(await two.get(FR), "miss fr");
      assert.equal(await finish(), "miss en");
      for (const instance of [three, two, one]) assert.deepEqual([await instance.get(EN), await instance.get(FR)], ["hit en", "hit fr"]);
      assert.equal(origin.fetches, 2);
    });

    test("when the generation key is evicted, its pages and the writes under way are refused, and caching goes on", async t => {
      const keyPrefix = nextPrefix();
      const origin = createOrigin();
      const [one, two] = [await createInstance(t, origin, { keyPrefix, frontCache }), await createInstance(t, origin, { keyPrefix, frontCache })];
      assert.deepEqual([await one.get(), await two.get(), await one.get()], ["miss v1", "hit v1", "hit v1"]);
      const { generation, stored } = await onlyKeys(keyPrefix);
      const oldSeed = await admin.sendCommand(["HGET", generation, "seed"]);

      const finish = await startSlow(two, origin, page("slow"), NO_CACHE);
      assert.equal(await admin.sendCommand(["DEL", generation]), 1);
      assert.equal(await admin.sendCommand(["EXISTS", stored]), 1);
      origin.answer = () => page("private", { "cache-control": "private" });
      assert.equal(await one.get(), "miss private", "the orphaned page is not served");
      assert.equal(await admin.sendCommand(["EXISTS", stored]), 0, "but deleted");
      assert.equal(await finish(), "miss slow");
      origin.answer = () => page("v2");
      assert.equal(await one.get(), "miss v2", "the page fetched before the eviction was not stored");
      assert.deepEqual([await two.get(), await one.get(), await two.get()], ["hit v2", "hit v2", "hit v2"]);
      const newSeed = await admin.sendCommand(["HGET", generation, "seed"]);
      assert.match(newSeed, /^[0-9a-f]{16}$/);
      assert.notEqual(newSeed, oldSeed);
      assert.deepEqual([one.failures, two.failures], [[], []]);
    });

    test("a page deleted or expired in the store is gone for every instance, and nobody puts it back", async t => {
      const keyPrefix = nextPrefix();
      const origin = createOrigin();
      const instances = [await createInstance(t, origin, { keyPrefix, frontCache }), await createInstance(t, origin, { keyPrefix, frontCache })];
      const [one, two] = instances;
      const lose = {
        deleted: async key => { assert.equal(await admin.sendCommand(["DEL", key]), 1); },
        expired: async key => {
          assert.equal(await admin.sendCommand(["PEXPIRE", key, "50"]), 1);
          await delay(80);
        },
      };
      for (const [label, loseKey] of Object.entries(lose)) {
        origin.answer = () => page(label);
        await one.cache.clear();
        assert.equal(await one.get(), `miss ${label}`);
        for (const instance of [two, one, two, one]) assert.equal(await instance.get(), `hit ${label}`);
        const { stored } = await onlyKeys(keyPrefix);
        await loseKey(stored);
        origin.answer = () => page("private", { "cache-control": "private" });
        for (const instance of [one, two, one]) {
          assert.equal(await instance.get(), "miss private", label);
          assert.equal(await admin.sendCommand(["EXISTS", stored]), 0, `${label}: not put back`);
        }
      }
      assert.equal(one.cache.stats().frontHits > 0, frontCache);
      assert.deepEqual([one.failures, two.failures], [[], []]);
    });

    test("no v1 after an outage in which it was withdrawn", async t => {
      const keyPrefix = nextPrefix();
      const origin = createOrigin();
      const link = { connection: await connect(target) };
      t.after(() => link.connection.close());
      const open = async () => ({ options: { sendCommand: args => link.connection.sendCommand(args) }, close: () => {} });
      const one = await createInstance(t, origin, { keyPrefix, frontCache, open });
      assert.deepEqual([await one.get(), await one.get()], ["miss v1", "hit v1"]);

      await link.connection.close();
      origin.answer = () => page("v2", { "cache-control": "private, no-store" });
      assert.equal(await one.get(NO_CACHE), "miss v2");
      assert.ok(one.failures.length > 0, "the store was down");
      await assert.rejects(one.cache.invalidate(URL_A), { name: "RedisCacheStoreError", code: "unavailable" });

      link.connection = await connect(target);
      const { stored } = await onlyKeys(keyPrefix);
      assert.equal(await admin.sendCommand(["EXISTS", stored]), 1, "the server still holds v1");
      origin.answer = () => page("v3");
      assert.deepEqual([await one.get(), await one.get()], ["miss v3", "hit v3"]);
    });

    test("a purge that failed is made up for, also when the writer's clock is ahead and the page's lifetime is over here", async t => {
      const keyPrefix = nextPrefix();
      const clock = createClock();
      const ahead = () => clock() + 2_000;
      const origin = createOrigin();
      const link = createLink();
      const limits = { keyPrefix, frontCache, maxTtlMs: 60_000, maxStaleRevalidateMs: 0 };
      const one = await createInstance(t, origin, { ...limits, now: clock, store: { now: clock }, open: link.open });
      const two = await createInstance(t, origin, { ...limits, now: ahead, store: { now: ahead } });
      assert.deepEqual([await two.get(), await two.get()], ["miss v1", "hit v1"]);

      link.isDown = true;
      await assert.rejects(one.cache.invalidate(URL_A), { code: "unavailable" });
      clock.advance(60_500); // v1 is fresh for another 1.5 s
      link.isDown = false;
      origin.answer = () => page("v2");
      assert.equal(await one.get(), "miss v2");
      assert.equal(await two.get(), "hit v2");
    });

    test("a purged path is made up for on every origin, also for pages that another instance keeps for longer", async t => {
      const keyPrefix = nextPrefix();
      const clock = createClock();
      const other = "https://other.example/pricing";
      const origin = createOrigin();
      const link = createLink();
      const open = (maxTtlMs, more) => createInstance(t, origin, { keyPrefix, frontCache, maxTtlMs, maxStaleRevalidateMs: 0, now: clock, store: { now: clock }, ...more });
      const [one, two] = [await open(60_000, { open: link.open }), await open(3_600_000)];
      origin.answer = () => page("v1", { "cache-control": "public, max-age=3600" });
      assert.deepEqual([await two.get({}, other), await two.get({}, other)], ["miss v1", "hit v1"]);

      link.isDown = true;
      await assert.rejects(one.cache.invalidatePath("/pricing"), { code: "unavailable" });
      clock.advance(61_000);
      link.isDown = false;
      origin.answer = () => page("v2");
      assert.equal(await one.get(), "miss v2");
      assert.equal(await two.get({}, other), "miss v2");
    });

    test("an answer from before the generation was evicted does not remove what is stored since", async t => {
      const answers = {
        page: () => page("slow"),
        "too large": () => page("x".repeat(600_000)),
        "not fresh": () => page("slow", { "cache-control": "public, max-age=0", etag: null }),
        private: () => page("slow", { "cache-control": "private" }),
      };
      for (const [label, answer] of Object.entries(answers)) {
        const keyPrefix = nextPrefix();
        const origin = createOrigin();
        const open = () => createInstance(t, origin, { keyPrefix, frontCache });
        const [one, two, three] = [await open(), await open(), await open()];
        for (let i = 0; i < 5; i++) await one.get({ "cache-control": "no-store" }); // so that the old orders are above the new ones
        const finishOld = await startSlow(one, origin, answer());
        assert.equal(await admin.sendCommand(["DEL", (await keysOf(keyPrefix)).find(key => key.endsWith("}:g"))]), 1);
        const finishNew = await startSlow(two, origin, page("v2-again"));
        origin.answer = () => page("v2");
        assert.equal(await three.get(), "miss v2", label);
        const stored = await dump(keyPrefix);
        assert.equal(stored.length, 2);
        await finishOld();
        assert.deepEqual(await dump(keyPrefix), stored, label);
        assert.equal(await three.get(), "hit v2", label);
        assert.equal(await finishNew(), "miss v2-again");
        assert.match(await three.get(), /^hit v2/, label);
        assert.deepEqual([one.failures, two.failures, three.failures], [[], [], []]);
      }
    });

    test("a fetch that ends after its page was purged leaves no key", async t => {
      for (const isLocal of [true, false]) {
        const keyPrefix = nextPrefix();
        const origin = createOrigin();
        const [one, two] = [await createInstance(t, origin, { keyPrefix, frontCache }), await createInstance(t, origin, { keyPrefix, frontCache })];
        const finish = await startSlow(one, origin, page("old"));
        await (isLocal ? one : two).cache.invalidate(URL_A);
        assert.equal(await finish(), "miss old");
        assert.equal((await onlyKeys(keyPrefix)).stored, undefined, `local: ${isLocal}`);
        assert.deepEqual(one.failures, []);
      }
    });

    test("a 304 renews a large page without sending its body, and leaves every byte of it", async t => {
      const keyPrefix = nextPrefix();
      const clock = createClock();
      const origin = createOrigin();
      const link = createLink();
      const open = more => createInstance(t, origin, { keyPrefix, frontCache, now: clock, store: { now: clock }, ...more });
      const [one, two] = [await open({ open: link.open }), await open()];
      const body = Array.from({ length: 32_768 }, (_, i) => `\u00fc${String(i).padStart(6, "0")}`).join(""); // 256 KiB
      assert.equal(Buffer.byteLength(body), 262_144);
      origin.answer = () => page(body, { "cache-control": "public, max-age=1", etag: '"v1"' });
      assert.ok(await one.get() === `miss ${body}`);
      clock.advance(1_001);
      const { stored } = await onlyKeys(keyPrefix);
      const bodyField = (await admin.sendCommand(["HKEYS", stored])).find(field => field.startsWith("b:"));
      const encoded = await admin.sendCommand(["HGET", stored, bodyField]);
      link.sent.length = 0;
      origin.answer = () => new Response(null, { status: 304, headers: { "cache-control": "public, max-age=600", etag: '"v1"' } });
      assert.ok(await one.get() === `revalidated ${body}`);
      assert.ok(Math.max(...link.sent) < 16_384, `at most ${Math.max(...link.sent)} bytes in a command, scripts included`);
      assert.ok(await admin.sendCommand(["HGET", stored, bodyField]) === encoded);
      for (const instance of [two, one, two]) assert.ok(await instance.get() === `hit ${body}`);
      assert.equal(origin.fetches, 2);
      assert.deepEqual([one.failures, two.failures], [[], []]);
    });
  });
}

/** What an entry of version 1 consists of, in the order it is written. */
const V1_FIELDS = [
  "formatVersion", "key", "canonicalUrl", "pathname", "varySignature", "variantKey", "splitting", "absent", "variant", "etag", "initialAgeMs", "responseTimeMs",
  "freshUntilMs", "staleUntilMs", "requiresRevalidation", "cdnHeaders", "replayHeaders", "compactVary", "order", "lineageId", "htmlBytesBefore", "htmlBytesAfter", "sizeBytes",
];
/** The store as a release that knows version 1 alone sees it: any other entry is invalid to it. */
const asOlderRelease = store => ({
  ...store,
  getUrl: async (...args) => {
    const found = await store.getUrl(...args);
    return { ...found, entries: found.entries.map(entry => (entry.formatVersion === 1 ? entry : null)) };
  },
});

test("on a real server, older and newer instances use each other's plain pages during a deploy, and never misread any other", async t => {
  const keyPrefix = nextPrefix();
  const origin = createOrigin();
  const [plain, newer] = [await createInstance(t, origin, { keyPrefix }), await createInstance(t, origin, { keyPrefix, transform: transformTo("html") })];
  const older = await createInstance(t, origin, { keyPrefix, view: asOlderRelease });
  const metaOf = async () => {
    const { stored } = await onlyKeys(keyPrefix);
    const field = (await admin.sendCommand(["HKEYS", stored])).find(name => name.startsWith("m:"));
    return JSON.parse(await admin.sendCommand(["HGET", stored, field]));
  };
  assert.deepEqual([await plain.get(), await older.get(), await newer.get()], ["miss v1", "hit v1", "hit v1"]);
  assert.deepEqual(Object.keys(await metaOf()), V1_FIELDS);
  origin.answer = () => page("v2");
  assert.deepEqual([await newer.get(NO_CACHE), (await metaOf()).formatVersion, await plain.get()], ["miss v2", 2, "hit v2"]);
  assert.deepEqual(plain.last.deliveredActions, [{ endpoint: "/api/check", format: "html" }]);
  origin.answer = () => page("v3");
  assert.deepEqual([await older.get(), (await metaOf()).formatVersion, await newer.get(), await plain.get()], ["miss v3", 1, "hit v3", "hit v3"]);
  assert.deepEqual([older.failures, newer.failures, plain.failures], [["getUrl invalid_entry"], [], []]);
});

test("on a real server, pages cannot be exported or imported, with a front cache or without", async t => {
  const keyPrefix = nextPrefix();
  for (const options of [{}, { frontCache: true }, { representation: "markdown" }]) {
    const { cache } = await createInstance(t, createOrigin(), { keyPrefix, ...options });
    for (const ask of [() => cache.exportPreload(URL_A), () => cache.importPreload({})]) {
      await assert.rejects(ask, { name: "TypeError", message: "marque: cache preload is only supported on in-memory caches" });
    }
  }
  assert.deepEqual(await keysOf(keyPrefix), []);
});

for (const format of ["html", "markdown"]) {
  test(`on a real server, a cache of ${format} keeps format and actions through a renewal, and refuses what someone changed`, async t => {
    const keyPrefix = nextPrefix();
    const origin = createOrigin();
    const options = { keyPrefix, representation: format, transform: transformTo(format) };
    const [one, two] = [await createInstance(t, origin, options), await createInstance(t, origin, options)];
    const expectPage = ({ last }, label) => {
      assert.deepEqual([last.deliveredActions, last.response.headers.get("content-type")], [[{ endpoint: "/api/check", format }], `text/${format}; charset=utf-8`], label);
      assert.equal(last.response.headers.get("x-content-type-options"), format === "markdown" ? "nosniff" : null, label);
    };
    const filler = "\u00e9\u{1f600}".repeat(20_000);
    origin.answer = () => page(`v1${filler}`, { etag: '"v1"' });
    assert.equal(await one.get(), `miss v1${filler}`);
    assert.equal(await two.get(), `hit v1${filler}`);
    expectPage(two, "from the other instance");
    origin.answer = () => new Response(null, { status: 304, headers: { "cache-control": "public, max-age=600", etag: '"v1"', "x-robots-tag": "noindex" } });
    if (format === "html") {
      assert.equal(await two.get(NO_CACHE), `revalidated v1${filler}`);
      expectPage(two, "renewed");
      assert.equal(await one.get(), `hit v1${filler}`);
      assert.equal(one.last.response.headers.get("x-robots-tag"), "noindex");
    } else {
      // The transform had a say in that header, so a new value for it means a new page.
      const { answer } = origin;
      origin.answer = () => { origin.answer = () => page("v1", { "x-robots-tag": "noindex" }); return answer(); };
      assert.deepEqual([await two.get(NO_CACHE), origin.fetches], ["miss v1", 3]);
      origin.answer = () => new Response(null, { status: 304, headers: { "cache-control": "public, max-age=600", etag: '"v1"', "x-robots-tag": "noindex" } });
      assert.equal(await one.get(NO_CACHE), "revalidated v1");
    }
    expectPage(one, "after the renewal");

    const { stored } = await onlyKeys(keyPrefix);
    const fields = await admin.sendCommand(["HKEYS", stored]);
    const field = fields.find(name => name.startsWith("m:"));
    const meta = JSON.parse(await admin.sendCommand(["HGET", stored, field]));
    assert.deepEqual([meta.formatVersion, meta.representation, meta.deliveredActions], [2, format, [{ endpoint: "/api/check", format }]]);
    meta.deliveredActions[0].endpoint = "https://b.example/api";
    await admin.sendCommand(["HSET", stored, field, JSON.stringify(meta)]);
    origin.answer = () => page("v2");
    assert.deepEqual([await one.get(), await two.get()], ["miss v2", "hit v2"]);
    assert.deepEqual([one.failures, two.failures], [["getUrl invalid_entry"], []]);
    expectPage(two, "made again");
  });
}

test("on a real server, a page that expired on its way after the generation was evicted changes nothing", async t => {
  const keyPrefix = nextPrefix();
  const clock = createClock();
  const connection = await connect(target);
  t.after(() => connection.close());
  const store = createRedisCacheStore({ ...connection.options, keyPrefix, now: clock, operationTimeoutMs: 5_000 });
  const origin = createOrigin();
  origin.answer = () => page("v1", { etag: null, "cache-control": "public, max-age=2" });
  const one = await createInstance(t, origin, { keyPrefix, now: clock, store: { now: clock } });
  for (let i = 0; i < 5; i++) await store.beginFetch(URL_A);
  assert.equal(await one.get(), "miss v1");
  const { entries: [entry], token } = await store.getUrl(URL_A);
  const { varySignature, variantKey, order } = entry;
  assert.equal(await admin.sendCommand(["DEL", (await onlyKeys(keyPrefix)).generation]), 1);
  clock.advance(2_001);
  origin.answer = () => page("v2");
  assert.equal(await one.get(), "miss v2");
  const stored = await dump(keyPrefix);
  assert.deepEqual(await store.put(entry, { token }), { stored: false, reason: "invalidated", evicted: 0, invalidated: 0 });
  assert.deepEqual(await store.supersede(URL_A, { varySignature, variantKey, etag: null, order, token }), { invalidated: 0 });
  assert.equal(await store.invalidateUrl(URL_A, { token }), 0);
  assert.deepEqual(await dump(keyPrefix), stored);
  assert.equal(await one.get(), "hit v2");
});

test("on a real server, keys stay few and small and all expire, however much is purged", async t => {
  const keyPrefix = nextPrefix();
  const origin = createOrigin();
  const [maxTtlMs, generationTtlMs] = [600_000, 900_000];
  const one = await createInstance(t, origin, { keyPrefix, store: { maxTtlMs, generationTtlMs } });
  const urls = Array.from({ length: 300 }, (_, i) => `https://example.com/page-${i}`);
  await Promise.all(urls.map(url => one.get({}, url)));
  assert.equal((await keysOf(keyPrefix)).length, 301);

  async function assertBounded() {
    for (const key of await keysOf(keyPrefix)) {
      const ttlMs = await admin.sendCommand(["PTTL", key]);
      const isGeneration = key.endsWith("}:g");
      assert.ok(ttlMs > 0 && ttlMs <= (isGeneration ? generationTtlMs : maxTtlMs), `${key} expires in ${ttlMs} ms`);
      if (isGeneration) assert.ok(await admin.sendCommand(["HLEN", key]) <= 3 + 3 * 256);
    }
  }
  await assertBounded();
  // An answer that is not stored leaves a floor, which must expire too.
  await Promise.all(urls.slice(0, 50).map(url => one.get({ "cache-control": "no-store" }, `${url}/unseen`)));
  await assertBounded();
  await Promise.all(urls.map((url, i) => (i % 2 ? one.cache.invalidate(url) : one.cache.invalidatePath(new URL(url).pathname))));
  await Promise.all(urls.map(url => one.cache.invalidatePath(`${new URL(url).pathname}/more`)));
  await assertBounded();
  const { generation } = Object.fromEntries((await keysOf(keyPrefix)).filter(key => key.endsWith("}:g")).map(key => ["generation", key]));
  assert.ok(await admin.sendCommand(["HLEN", generation]) > 512, "the counters were in use");
  assert.equal(await one.get({}, urls[0]), "miss v1");
  const before = await admin.sendCommand(["HGETALL", generation]);
  assert.equal(await one.get({}, urls[0]), "hit v1");
  assert.deepEqual(await admin.sendCommand(["HGETALL", generation]), before, "a hit changes nothing there");
  assert.deepEqual(one.failures, []);
});

test("on a real server, the last variant to expire or be deleted takes the key along", async t => {
  const keyPrefix = nextPrefix();
  const clock = createClock();
  const connection = await connect(target);
  t.after(() => connection.close());
  const store = createRedisCacheStore({ ...connection.options, keyPrefix, now: clock, operationTimeoutMs: 5_000 });
  const origin = createOrigin();
  origin.answer = () => page("v1", { etag: null, "cache-control": "public, max-age=30" });
  const one = await createInstance(t, origin, { keyPrefix, now: clock, store: { now: clock } });
  const pageKeys = async () => (await keysOf(keyPrefix)).filter(key => key.includes("}:u:"));
  for (const remove of [
    async () => { clock.advance(30_001); assert.equal((await store.getUrl(URL_A)).evicted, 1); },
    async () => { assert.equal(await store.deleteEntry(URL_A, "\x1f"), true); },
  ]) {
    assert.equal(await one.get(), "miss v1");
    assert.equal((await pageKeys()).length, 1);
    await remove();
    assert.deepEqual(await pageKeys(), []);
  }
});
