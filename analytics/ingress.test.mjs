import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { inspect } from "node:util";
import { createHttpSink } from "./http.mjs";
import { createAnalyticsIngressHandler, createNodeIngressHandler, INGRESS_DEFAULTS } from "./ingress.mjs";
import {
  AGENT_OBSERVATION_EXTENDED_KEYS, AGENT_OBSERVATION_KEYS, EVENT_AGENT_KEYS, EVENT_EXTENDED_KEYS, EVENT_KEYS, EVENT_METRICS_KEYS, serializeAnalyticsEvent,
  serializeEvent, validateAnalyticsEvent,
} from "./schema.mjs";

const URL_OK = "https://ingress.example/v1/events?secret-query=1";
const TOKEN = "ingest-token-1";
const NEXT_TOKEN = "ingest-token-2";
const KEY = "key-0000-0001";
const SECRET_PAGE = "/secret-launch";
const LOG_KEYS = ["method", "status", "outcome", "error", "reason", "storageReason", "durationMs"];

const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const never = () => new Promise(() => {});
const boom = () => { throw new Error(`boom ${TOKEN}`); };
const bytes = text => new TextEncoder().encode(text);

/** A store that keeps events in memory. `script` holds commits that answer instead, one per call. */
function memoryStore(script = []) {
  const steps = [...script];
  const lines = new Map();
  const calls = [];
  return {
    lines,
    calls,
    async commit(...args) {
      calls.push(args);
      if (steps.length > 0) return steps.shift()(...args);
      const [key, line] = args;
      if (lines.has(key)) return { status: lines.get(key) === line ? "duplicate" : "conflict" };
      lines.set(key, line);
      return { status: "created" };
    },
  };
}

const baseOptions = overrides => ({
  store: memoryStore(),
  token: TOKEN,
  allowedEnvironments: ["production"],
  allowedAdapters: ["cloudflare"],
  allowedPages: ["/pricing"],
  ...overrides,
});

function setup(overrides = {}) {
  const logs = [];
  const options = baseOptions({ onLog: entry => { logs.push(entry); }, ...overrides });
  return { store: options.store, logs, options, handler: createAnalyticsIngressHandler(options) };
}

/** A POST that passes every check. A header set to null is left out. */
function post({ body = JSON.stringify(event()), headers = {}, ...init } = {}) {
  const all = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json; charset=utf-8", "Idempotency-Key": KEY, ...headers };
  return new Request(URL_OK, {
    method: "POST", body, duplex: "half", headers: Object.entries(all).filter(([, value]) => value !== null), ...init,
  });
}

const FIXED_HEADERS = {
  "cache-control": "no-store", "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff",
};

/** Assert the whole response: status, every header and the exact body. */
async function assertResponse(response, status, body, headers = {}) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  assert.deepEqual(Object.fromEntries(response.headers), { ...FIXED_HEADERS, ...headers });
  assert.equal(text, JSON.stringify(body));
}

/** Assert that one request is refused with this answer and never reaches the store. */
async function assertRefused(request, status, error, { reason, headers, options } = {}) {
  const { handler, store, logs } = setup(options);
  await assertResponse(await handler(request), status, { ok: false, error, ...(reason && { reason }) }, headers);
  assert.equal(store.calls.length, 0, "commit() is not called");
  assert.equal(logs.length, 1);
  const { method, durationMs, ...rest } = logs[0];
  assert.deepEqual(rest, { status, outcome: status >= 500 ? "failed" : "rejected", error, reason: reason ?? null, storageReason: null });
}

async function withoutUnhandledRejections(fn) {
  const seen = [];
  const listener = reason => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await fn();
    await delay(10);
  } finally {
    process.off("unhandledRejection", listener);
  }
  assert.deepEqual(seen, []);
}

// --- Portability and options -----------------------------------------------------

test("the module uses Web APIs only and imports only schema and http", () => {
  const source = readFileSync(new URL("./ingress.mjs", import.meta.url), "utf8");
  const specifiers = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map(match => match[1]);
  assert.deepEqual(specifiers, ["./schema.mjs", "./http.mjs"]);
  for (const text of ['"node:', "process.", " Buffer", "require(", "import(", ".arrayBuffer(", "request.text(", "request.json("]) {
    assert.ok(!source.includes(text), text);
  }
});

test("defaults are frozen", () => {
  assert.deepEqual(INGRESS_DEFAULTS, { maxBodyBytes: 4096, requestTimeoutMs: 5000, commitTimeoutMs: 2000 });
  assert.ok(Object.isFrozen(INGRESS_DEFAULTS));
});

test("both factories refuse bad options with a TypeError that quotes no value", () => {
  const secret = "sec ret";
  const bad = {
    store: [undefined, null, {}, { commit: secret }, () => ({ status: "created" })],
    token: [undefined, null, "", secret, 1, {}, [], [TOKEN, secret], [TOKEN, ""], Array(17).fill(TOKEN), new Set([TOKEN])],
    allowedEnvironments: [undefined, null, [], new Set(), "production", ["production", secret], new Set([secret]), [undefined], { 0: "test" }],
    allowedAdapters: [undefined, null, [], new Set(), "aws", ["aws", secret], new Map([["aws", "aws"]])],
    allowedPages: [undefined, null, [], new Set(), "/pricing", ["/pricing", secret], ["/a?sec"], ["/a/../sec"], ["/sec*"], [1], new Map()],
    maxBodyBytes: [0, -1, 1.5, "4096", NaN, null, 1_048_577],
    requestTimeoutMs: [0, 60_001, "5", Infinity],
    commitTimeoutMs: [0, 60_001, "5", null],
    onLog: [secret, {}, 1],
  };
  for (const create of [createAnalyticsIngressHandler, createNodeIngressHandler]) {
    for (const options of [undefined, null, secret, 1]) {
      assert.throws(() => create(options), { name: "TypeError", message: "marque: ingress options must be an object" });
    }
    for (const [name, values] of Object.entries(bad)) {
      for (const value of values) {
        assert.throws(() => create(baseOptions({ [name]: value })), error => {
          assert.ok(error instanceof TypeError, `${name}: ${inspect(value)}`);
          assert.ok(error.message.startsWith(`marque: ingress option "${name}" must be `), error.message);
          assert.doesNotMatch(inspect(error).split("\n    at ")[0], /sec|ingest-token|\/pricing/);
          return true;
        });
      }
    }
  }
});

test("valid options are accepted, and allowlists are copied", async () => {
  for (const options of [
    { token: Array(16).fill(TOKEN) }, { token: () => undefined }, { onLog: undefined },
    { allowedEnvironments: new Set(["test", "production"]), allowedAdapters: new Set(["custom"]), allowedPages: new Set(["home", "/"]) },
    { maxBodyBytes: 1, requestTimeoutMs: 1, commitTimeoutMs: 1 },
    { maxBodyBytes: 1_048_576, requestTimeoutMs: 60_000, commitTimeoutMs: 60_000 },
  ]) {
    assert.equal(typeof createAnalyticsIngressHandler(baseOptions(options)), "function");
  }
  const allowedPages = ["/pricing"];
  const { handler } = setup({ allowedPages });
  allowedPages.push("/late");
  assert.equal((await handler(post({ body: JSON.stringify(event({ page: "/late" })) }))).status, 403);
});

// --- Authentication ----------------------------------------------------------------

test("only POST is allowed", async () => {
  for (const method of ["GET", "HEAD", "PUT", "DELETE", "OPTIONS", "PATCH"]) {
    const { handler, store, logs } = setup();
    const response = await handler(new Request(URL_OK, { method }));
    await assertResponse(response, 405, { ok: false, error: "method_not_allowed" }, { allow: "POST" });
    assert.equal(store.calls.length, 0);
    assert.equal(logs[0].method, "OTHER");
  }
});

test("a missing, malformed, wrong or repeated Authorization is a 401", async () => {
  const headers = { "www-authenticate": "Bearer" };
  const repeated = post();
  repeated.headers.append("Authorization", `Bearer ${TOKEN}`);
  const wrong = [
    null, "", "Bearer", TOKEN, `Basic ${TOKEN}`, `Bearer  ${TOKEN}`, `Bearer ${TOKEN} x`, `Bearer ${TOKEN}x`,
    `Bearer ${TOKEN.slice(0, -1)}`, `Bearer ${TOKEN.toUpperCase()}`, `Bearer ${"a".repeat(4097)}`, `Bearer ${TOKEN},${TOKEN}`,
  ];
  for (const request of [repeated, ...wrong.map(Authorization => post({ headers: { Authorization } }))]) {
    await assertRefused(request, 401, "unauthorized", { headers });
  }
  assert.equal((await setup().handler(post({ headers: { Authorization: `bearer ${TOKEN}` } }))).status, 201, "the scheme ignores case");
});

test("authentication comes before every other check, and refusals never read the body", async () => {
  const body = new ReadableStream({ pull: () => { throw new Error("read"); } }, { highWaterMark: 0 });
  const headers = { "Content-Type": "text/plain", "Idempotency-Key": "x", "Content-Encoding": "gzip" };
  const anonymous = post({ body, headers: { ...headers, Authorization: null } });
  await assertRefused(anonymous, 401, "unauthorized", { headers: { "www-authenticate": "Bearer" } });
  assert.equal(anonymous.bodyUsed, false);
  const authorized = post({ body: new ReadableStream({ pull: boom }, { highWaterMark: 0 }), headers });
  await assertRefused(authorized, 415, "unsupported_media_type");
  assert.equal(authorized.bodyUsed, false);
});

test("every token of a rotation is accepted, and no other", async () => {
  for (const token of [[TOKEN, NEXT_TOKEN], () => [NEXT_TOKEN, TOKEN]]) {
    const { handler } = setup({ token });
    const send = value => handler(post({ headers: { Authorization: `Bearer ${value}` } }));
    assert.deepEqual([(await send(TOKEN)).status, (await send(NEXT_TOKEN)).status, (await send(TOKEN)).status], [201, 200, 200]);
    assert.equal((await send("ingest-token-3")).status, 401);
  }
});

test("a token function is read for each request, so a revoked token stops working", async () => {
  let token = TOKEN;
  const { handler } = setup({ token: () => token });
  assert.equal((await handler(post())).status, 201);
  token = NEXT_TOKEN;
  assert.equal((await handler(post())).status, 401);
  assert.equal((await handler(post({ headers: { Authorization: `Bearer ${NEXT_TOKEN}` } }))).status, 200);
});

test("a token function without a usable token fails closed", async () => {
  await withoutUnhandledRejections(async () => {
    for (const [token, reason] of [
      [() => undefined, "missing_token"], [() => null, "missing_token"], [() => "", "missing_token"], [() => [], "missing_token"],
      [boom, "invalid_token"], [async () => TOKEN, "invalid_token"], [() => Promise.reject(new Error("late")), "invalid_token"],
      [() => "two words", "invalid_token"], [() => [TOKEN, undefined], "invalid_token"], [() => Array(17).fill(TOKEN), "invalid_token"],
      [() => ({ toString: () => TOKEN }), "invalid_token"],
    ]) {
      const { handler, store, logs } = setup({ token });
      await assertResponse(await handler(post()), 503, { ok: false, error: "service_unavailable" });
      assert.equal(store.calls.length, 0);
      const { status, outcome, error, reason: logged } = logs[0];
      assert.deepEqual([status, outcome, error, logged], [503, "failed", "service_unavailable", reason]);
    }
  });
});

// --- Headers -------------------------------------------------------------------------

test("Content-Type must be UTF-8 JSON", async () => {
  for (const type of [
    null, "", "text/plain", "application/json, application/json", "application/jsonp", "application/problem+json",
    "application/json; charset=latin1", "application/json; charset=utf-8; x=1",
  ]) {
    await assertRefused(post({ body: bytes("{}"), headers: { "Content-Type": type } }), 415, "unsupported_media_type");
  }
  for (const type of ["application/json", "APPLICATION/JSON;charset=UTF-8", 'application/json ; charset = "utf-8" ']) {
    assert.equal((await setup().handler(post({ headers: { "Content-Type": type } }))).status, 201, type);
  }
});

test("Content-Encoding must be absent or identity", async () => {
  for (const encoding of ["gzip", "", "identity, identity", "identity, gzip", "br"]) {
    await assertRefused(post({ headers: { "Content-Encoding": encoding } }), 415, "unsupported_content_encoding");
  }
  assert.equal((await setup().handler(post({ headers: { "Content-Encoding": " Identity " } }))).status, 201);
});

test("Idempotency-Key is required exactly once and in shape", async () => {
  for (const key of [null, "", "short", "has space 1", "a".repeat(129), `${KEY}, ${KEY}`, "semi;colon"]) {
    await assertRefused(post({ headers: { "Idempotency-Key": key } }), 400, "invalid_idempotency_key");
  }
});

test("a declared Content-Length must be a plain number within the limit", async () => {
  for (const length of ["", "-1", "1.5", "1e3", "0x10", "12, 12", "abc"]) {
    await assertRefused(post({ headers: { "Content-Length": length } }), 400, "invalid_content_length");
  }
  for (const length of ["4097", "9".repeat(400)]) {
    const request = post({ headers: { "Content-Length": length } });
    await assertRefused(request, 413, "payload_too_large");
    assert.equal(request.bodyUsed, false);
  }
});

// --- Bodies ----------------------------------------------------------------------------

test("a streamed body stops at the limit, whatever length it declared", async () => {
  for (const headers of [{}, { "Content-Length": "10" }]) {
    let pulls = 0;
    let cancelled = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024).fill(0x20));
      },
      cancel() {
        cancelled += 1;
        return never(); // Nothing may wait for this.
      },
    }, { highWaterMark: 0 });
    await assertRefused(post({ body, headers }), 413, "payload_too_large");
    assert.equal(pulls, 5, "four chunks fit and the fifth does not");
    assert.equal(cancelled, 1);
  }
});

test("the limit counts bytes and is inclusive", async () => {
  const text = JSON.stringify(event());
  assert.equal((await setup({ maxBodyBytes: text.length }).handler(post())).status, 201);
  await assertRefused(post(), 413, "payload_too_large", { options: { maxBodyBytes: text.length - 1 } });
  // 3 bytes per character: within the limit only if characters were counted.
  await assertRefused(post({ body: "€".repeat(20) }), 413, "payload_too_large", { options: { maxBodyBytes: 40 } });
});

test("a body in many chunks, even split or reused ones, is put back together", async () => {
  const all = bytes(JSON.stringify(event()));
  const reused = new Uint8Array(1);
  let offset = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (offset === all.length) return controller.close();
      if (offset % 50 === 0) controller.enqueue(new Uint8Array(0));
      reused[0] = all[offset++];
      return controller.enqueue(reused);
    },
  }, { highWaterMark: 0 });
  const { handler, store } = setup();
  assert.equal((await handler(post({ body }))).status, 201);
  assert.equal(store.lines.get(KEY), serializeEvent(event()));
});

test("a slow or hanging body is a 408, and its stream is cancelled", async () => {
  await withoutUnhandledRejections(async () => {
    const options = { requestTimeoutMs: 25 };
    let cancelled = 0;
    const hanging = new ReadableStream({ pull: never, cancel: () => { cancelled += 1; return Promise.reject(new Error("late")); } });
    await assertRefused(post({ body: hanging }), 408, "request_timeout", { options });
    const trickling = new ReadableStream({
      async pull(controller) { await delay(5); controller.enqueue(bytes(" ")); },
      cancel: () => { cancelled += 1; },
    });
    await assertRefused(post({ body: trickling }), 408, "request_timeout", { options });
    // Never lets a timer run, and never grows.
    const busy = new ReadableStream({ pull: c => c.enqueue(new Uint8Array(0)), cancel: () => { cancelled += 1; } });
    await assertRefused(post({ body: busy }), 408, "request_timeout", { options });
    assert.equal(cancelled, 3);
  });
});

test("a body that breaks off is logged as aborted and stores nothing", async () => {
  const { handler, store, logs } = setup();
  const body = new ReadableStream({ pull: c => c.error(new Error(`reset ${TOKEN}`)) });
  await assertResponse(await handler(post({ body })), 408, { ok: false, error: "request_aborted" });
  assert.equal(store.calls.length, 0);
  assert.deepEqual({ ...logs[0], durationMs: 0 }, {
    method: "POST", status: null, outcome: "aborted", error: null, reason: null, storageReason: null, durationMs: 0,
  });
});

test("the body must be strict UTF-8 and JSON", async () => {
  const broken = bytes(JSON.stringify(event()));
  broken[broken.indexOf(0x2f)] = 0xff; // the "/" of the page
  for (const body of [null, "", "{", "undefined", `${JSON.stringify(event())}x`, broken, new Uint8Array([0xc3])]) {
    await assertRefused(post({ body }), 400, "invalid_json");
  }
});

test("an unexpected failure is a 500 without details, and the handler never throws", async () => {
  const consumed = post();
  await consumed.text();
  const chunks = new ReadableStream({ pull: c => c.enqueue({ byteLength: 0 }) });
  for (const request of [consumed, post({ body: chunks })]) await assertRefused(request, 500, "internal_error");
  for (const request of [undefined, null, {}, { method: "POST" }, { get method() { return boom(); } }]) {
    const { handler, store } = setup();
    const response = await handler(request);
    assert.equal(response.status, request && !("method" in request) ? 405 : 500);
    assert.doesNotMatch(await response.text(), /boom|ingest/);
    assert.equal(store.calls.length, 0);
  }
});

// --- Schema and policy --------------------------------------------------------------------

test("an event outside the contract is a 400 with the schema's reason", async () => {
  for (const [value, reason] of [
    [null, "not_plain_object"], [[event()], "not_plain_object"], [{}, "invalid_keys"], [{ ...event(), ip: "192.0.2.1" }, "invalid_keys"],
    [event({ schema: "marque.response.v2" }), "invalid_schema"], [event({ ts: "2026-02-30T00:00:00Z" }), "invalid_ts"],
    [event({ environment: "staging" }), "invalid_environment"], [event({ adapter: "nginx" }), "invalid_adapter"],
    [event({ page: "/pricing?utm=1" }), "invalid_page"], [event({ reader: "curl" }), "invalid_reader"],
    [event({ result: "ok" }), "invalid_result"], [event({ reason: "upstream_5xx" }), "invalid_reason"],
    [event({ htmlBytesBefore: -1 }), "invalid_html_bytes_before"], [event({ htmlBytesAfter: "1" }), "invalid_html_bytes_after"],
  ]) {
    await assertRefused(post({ body: JSON.stringify(value) }), 400, "invalid_event", { reason });
  }
});

test("only listed environments, adapters and pages are stored", async () => {
  for (const [overrides, reason] of [
    [{ environment: "test" }, "environment_not_allowed"], [{ adapter: "vercel" }, "adapter_not_allowed"],
    [{ page: "/other" }, "page_not_allowed"], [{ page: "/pricing/" }, "page_not_allowed"], [{ page: "/Pricing" }, "page_not_allowed"],
    [{ page: "pricing" }, "page_not_allowed"], [{ environment: "test", adapter: "aws", page: "/x" }, "environment_not_allowed"],
  ]) {
    await assertRefused(post({ body: JSON.stringify(event(overrides)) }), 403, "forbidden", { reason });
  }
  // The same rule keeps production events out of a test ingress.
  const options = { allowedEnvironments: ["test"] };
  await assertRefused(post(), 403, "forbidden", { reason: "environment_not_allowed", options });
  assert.equal((await setup(options).handler(post({ body: JSON.stringify(event({ environment: "test" })) }))).status, 201);
});

// --- Commit ---------------------------------------------------------------------------------

test("a first commit is 201, a retry 200 and a different event under the same key 409", async () => {
  const { handler, store, logs } = setup();
  const ack = { "idempotency-key": KEY };
  await assertResponse(await handler(post()), 201, { ok: true, duplicate: false }, ack);
  await assertResponse(await handler(post()), 200, { ok: true, duplicate: true }, ack);
  const other = post({ body: JSON.stringify(event({ htmlBytesAfter: 1 })) });
  await assertResponse(await handler(other), 409, { ok: false, error: "idempotency_conflict" });
  await assertResponse(await handler(post()), 200, { ok: true, duplicate: true }, ack);
  assert.deepEqual([...store.lines], [[KEY, serializeEvent(event())]]);
  assert.deepEqual(logs.map(({ status, outcome, error }) => [status, outcome, error]), [
    [201, "created", null], [200, "duplicate", null], [409, "rejected", "idempotency_conflict"], [200, "duplicate", null],
  ]);
});

test("a retry whose JSON orders its keys differently is a duplicate, not a conflict", async () => {
  const { handler, store } = setup();
  const reversed = Object.fromEntries(Object.entries(event()).reverse());
  assert.notEqual(JSON.stringify(reversed), JSON.stringify(event()));
  const ack = { "idempotency-key": KEY };
  await assertResponse(await handler(post()), 201, { ok: true, duplicate: false }, ack);
  await assertResponse(await handler(post({ body: JSON.stringify(reversed) })), 200, { ok: true, duplicate: true }, ack);
  assert.equal(store.calls.length, 2);
  for (const [, line, given] of store.calls) {
    assert.equal(line, serializeEvent(event()));
    assert.deepEqual(Object.keys(given), EVENT_KEYS);
    assert.deepEqual(given, event());
  }
});

test("commit() gets the key, canonical line, event, signal and limit, once and as a method", async () => {
  const calls = [];
  const store = { commit(...args) { calls.push([this, ...args]); return { status: "created" }; } };
  const { handler } = setup({ store, commitTimeoutMs: 1234 });
  assert.equal((await handler(post({ body: JSON.stringify(event(), null, 2) }))).status, 201);
  assert.equal(calls.length, 1);
  const [self, key, line, given, { signal, timeoutMs }] = calls[0];
  assert.equal(self, store);
  assert.deepEqual([key, line, given, timeoutMs], [KEY, serializeEvent(event()), event(), 1234]);
  assert.ok(signal instanceof AbortSignal && !signal.aborted);
});

test("anything but a known status is a 503 without an ACK, and only the log says why", async () => {
  await withoutUnhandledRejections(async () => {
    for (const [commit, storageReason] of [
      [() => undefined, "invalid_result"], [() => null, "invalid_result"], [() => true, "invalid_result"], [() => "created", "invalid_result"],
      [() => ({ status: "CREATED" }), "invalid_result"], [() => ({ status: "failed" }), "commit_failed"],
      [() => ({ status: "failed", reason: "db_unavailable" }), "db_unavailable"],
      [() => ({ status: "failed", reason: `postgres://u:${TOKEN}@db/x` }), "commit_failed"],
      [() => ({ status: "failed", reason: "a".repeat(65) }), "commit_failed"], [() => ({ status: "failed", reason: { x: 1 } }), "commit_failed"],
      [boom, "commit_error"], [async () => boom(), "commit_error"], [() => ({ get status() { return boom(); } }), "commit_error"],
    ]) {
      const { handler, logs } = setup({ store: { commit } });
      await assertResponse(await handler(post()), 503, { ok: false, error: "storage_unavailable" });
      assert.deepEqual({ ...logs[0], durationMs: 0 }, {
        method: "POST", status: 503, outcome: "failed", error: "storage_unavailable", reason: null, storageReason, durationMs: 0,
      });
    }
  });
});

test("a commit that hangs is a 503 in time, its signal aborts, and a late result is contained", async () => {
  await withoutUnhandledRejections(async () => {
    const late = [
      never,
      (...args) => delay(60).then(() => boom(args)),
      () => delay(60).then(() => ({ status: "created" })),
      (_key, _line, _event, { signal }) => new Promise((_, fail) => { signal.addEventListener("abort", () => fail(signal.reason)); }),
    ];
    for (const commit of late) {
      let signal;
      const store = { commit: (...args) => { signal = args[3].signal; return commit(...args); } };
      const { handler, logs } = setup({ store, commitTimeoutMs: 20 });
      const startedAt = performance.now();
      await assertResponse(await handler(post()), 503, { ok: false, error: "storage_unavailable" });
      assert.ok(performance.now() - startedAt < 1000);
      assert.equal(logs[0].storageReason, "commit_timeout");
      assert.equal(signal.aborted, true);
    }
    await delay(60);
  });
});

// --- Logs and redaction -----------------------------------------------------------------------

test("a log callback that throws or rejects changes nothing", async () => {
  await withoutUnhandledRejections(async () => {
    for (const onLog of [boom, async () => boom(), () => ({ get then() { return boom(); } })]) {
      assert.equal((await setup({ onLog }).handler(post())).status, 201);
    }
  });
});

test("no response or log entry carries request data, configuration or error text", async () => {
  const secrets = [
    TOKEN, NEXT_TOKEN, "stolen-token", KEY, SECRET_PAGE, "secret", "/pricing", "ingress.example", "192.0.2.1", "SecretAgent", "boom", "at ",
  ];
  const headers = { "User-Agent": "SecretAgent/1", "X-Forwarded-For": "192.0.2.1", Cookie: "secret=1" };
  const options = { token: [TOKEN, NEXT_TOKEN], allowedPages: ["/pricing", SECRET_PAGE] };
  const failing = { store: { commit: boom } };
  const cases = [
    [post({ headers }), {}],
    [new Request(URL_OK, { headers }), {}],
    [post({ headers: { ...headers, Authorization: "Bearer stolen-token" } }), {}],
    [post({ headers: { ...headers, "Content-Type": "text/secret" } }), {}],
    [post({ headers: { ...headers, "Content-Encoding": "secret" } }), {}],
    [post({ headers: { ...headers, "Idempotency-Key": "secret key" } }), {}],
    [post({ headers: { ...headers, "Content-Length": "secret" } }), {}],
    [post({ headers, body: `secret ${SECRET_PAGE}` }), {}],
    [post({ headers, body: JSON.stringify(event({ page: "/secret?x" })) }), {}],
    [post({ headers, body: JSON.stringify(event({ page: "/secret-other" })) }), {}],
    [post({ headers, body: new ReadableStream({ pull: boom }) }), {}],
    [post({ headers }), failing],
    [post({ headers }), { token: boom }],
    [post({ headers }), { store: { commit: () => ({ status: "failed", reason: `Error: ${TOKEN}` }) } }],
  ];
  for (const [request, overrides] of cases) {
    const { handler, logs } = setup({ ...options, ...overrides });
    const response = await handler(request);
    const isAck = response.ok;
    assert.equal(response.headers.has("Idempotency-Key"), isAck);
    response.headers.delete("Idempotency-Key");
    const output = `${inspect(Object.fromEntries(response.headers))}${await response.text()}${inspect(logs)}`;
    for (const secret of secrets) assert.ok(!output.includes(secret), `${secret} in ${output}`);
    assert.equal(logs.length, 1);
    assert.deepEqual(Object.keys(logs[0]), LOG_KEYS);
    assert.ok(Object.isFrozen(logs[0]));
    assert.ok(Number.isSafeInteger(logs[0].durationMs) && logs[0].durationMs >= 0);
  }
});

// --- With createHttpSink -------------------------------------------------------------------------

const pick = ({ ok, reason, status, attempts }) => [ok, reason, status, attempts];

function sinkFor(handler, options = {}) {
  return createHttpSink({
    url: URL_OK, token: TOKEN, sleep: async () => {}, fetch: (url, init) => handler(new Request(url, init)), ...options,
  });
}

test("createHttpSink confirms 201 and 200, and retries a 503 under the same key", async () => {
  const { handler, store } = setup();
  const sink = sinkFor(handler);
  assert.deepEqual(pick(await sink(event(), { idempotencyKey: KEY })), [true, "ack", 201, 1]);
  assert.deepEqual(pick(await sink(event(), { idempotencyKey: KEY })), [true, "ack", 200, 1]);

  const flaky = memoryStore([boom, () => ({ status: "failed", reason: "db_unavailable" })]);
  assert.deepEqual(pick(await sinkFor(setup({ store: flaky }).handler)(event())), [true, "ack", 201, 3]);
  assert.equal(new Set(flaky.calls.map(([key]) => key)).size, 1);
  assert.equal(store.lines.size, 1);
});

test("an event whose ACK was lost is stored once", async () => {
  const { handler, store } = setup();
  let sent = 0;
  const fetch = async (url, init) => {
    const response = await handler(new Request(url, init));
    if (++sent === 1) throw new TypeError("connection reset");
    return response;
  };
  assert.deepEqual(pick(await sinkFor(handler, { fetch })(event())), [true, "ack", 200, 2]);
  assert.equal(store.lines.size, 1);
});

test("createHttpSink does not retry 400, 401, 403 or 409", async () => {
  const { handler, logs } = setup({ maxBodyBytes: 4096 });
  await sinkFor(handler)(event(), { idempotencyKey: KEY });
  const badRequest = (url, init) => handler(new Request(url, { ...init, body: "{" }));
  assert.deepEqual(pick(await sinkFor(handler, { fetch: badRequest })(event())), [false, "client_error", 400, 1]);
  assert.deepEqual(pick(await sinkFor(handler, { token: "wrong" })(event())), [false, "auth_failed", 401, 1]);
  assert.deepEqual(pick(await sinkFor(handler)(event({ page: "/other" }))), [false, "auth_failed", 403, 1]);
  const conflict = sinkFor(handler)(event({ htmlBytesAfter: 9 }), { idempotencyKey: KEY });
  assert.deepEqual(pick(await conflict), [false, "client_error", 409, 1]);
  assert.deepEqual(logs.map(entry => entry.status), [201, 400, 401, 403, 409]);
});

// --- Node ----------------------------------------------------------------------------------------------

/** A loopback server around the Node handler, closed after `fn`. `wrap` can change what the handler gets. */
async function withServer(overrides, fn, wrap = (handler, req, res) => handler(req, res)) {
  const logs = [];
  const errors = [];
  const options = baseOptions({ onLog: entry => { logs.push(entry); }, ...overrides });
  const handler = createNodeIngressHandler(options);
  const server = createServer((req, res) => { Promise.resolve(wrap(handler, req, res)).catch(error => errors.push(error)); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await fn({ port, url: `http://127.0.0.1:${port}/v1/events`, store: options.store, logs, server });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => { server.close(resolve); });
  }
  assert.deepEqual(errors, []);
}

/** `headers` is a flat [name, value, ...] list, so that names can repeat. */
const nodeHeaders = (body, ...extra) => [
  "Host", "ingress.example", "Authorization", `Bearer ${TOKEN}`, "Content-Type", "application/json", "Idempotency-Key", KEY,
  ...(body === null ? [] : ["Content-Length", String(Buffer.byteLength(body))]), ...extra,
];

function send(port, { body = JSON.stringify(event()), headers = nodeHeaders(body), method = "POST" } = {}) {
  return new Promise((resolve, fail) => {
    const req = httpRequest({ port, host: "127.0.0.1", method, headers, agent: false }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() });
    });
    req.on("error", fail);
    req.end(body);
  });
}

/** Write raw bytes, then collect what the server answers until it closes the connection. */
async function sendRaw(port, ...parts) {
  const socket = connect(port, "127.0.0.1");
  let text = "";
  socket.on("data", chunk => { text += chunk; });
  socket.on("error", () => {});
  const closed = once(socket, "close").then(() => text);
  for (const part of parts) {
    socket.write(part);
    await delay(10);
  }
  return { socket, closed, text: () => text };
}

const rawHead = (...lines) =>
  [`POST /v1/events HTTP/1.1`, "Host: x", `Authorization: Bearer ${TOKEN}`, "Content-Type: application/json", `Idempotency-Key: ${KEY}`, ...lines, "", ""].join("\r\n");

test("Node: a valid POST, its retry and a conflict", async () => {
  await withServer({}, async ({ port, store }) => {
    const first = await send(port);
    assert.equal(first.status, 201);
    assert.equal(first.text, '{"ok":true,"duplicate":false}');
    assert.equal(first.headers["content-length"], String(first.text.length));
    for (const [name, value] of Object.entries({ ...FIXED_HEADERS, "idempotency-key": KEY })) assert.equal(first.headers[name], value);
    const retry = await send(port);
    assert.deepEqual([retry.status, retry.text, retry.headers["idempotency-key"]], [200, '{"ok":true,"duplicate":true}', KEY]);
    const conflict = await send(port, { body: JSON.stringify(event({ htmlBytesAfter: 1 })) });
    assert.deepEqual([conflict.status, conflict.text], [409, '{"ok":false,"error":"idempotency_conflict"}']);
    assert.equal(conflict.headers["idempotency-key"], undefined);
    assert.equal(store.lines.size, 1);
  });
});

test("Node: delivery from createHttpSink over real HTTP", async () => {
  await withServer({ store: memoryStore([boom]) }, async ({ url, store, logs }) => {
    const sink = createHttpSink({ url, token: TOKEN, allowLoopbackHttp: true, baseDelayMs: 1 });
    assert.deepEqual(pick(await sink(event(), { idempotencyKey: KEY })), [true, "ack", 201, 2]);
    assert.deepEqual(pick(await sink(event(), { idempotencyKey: KEY })), [true, "ack", 200, 1]);
    assert.deepEqual(pick(await sink(event({ page: "/other" }))), [false, "auth_failed", 403, 1]);
    assert.equal(store.lines.size, 1);
    assert.deepEqual(logs.map(entry => entry.status), [503, 201, 200, 403]);
  });
});

test("Node: a repeated header is refused, even with equal values", async () => {
  await withServer({}, async ({ port, store }) => {
    const body = JSON.stringify(event());
    for (const [name, value, status, error] of [
      ["authorization", `Bearer ${TOKEN}`, 401, "unauthorized"],
      ["Authorization", "Bearer other", 401, "unauthorized"],
      ["Content-Type", "application/json", 415, "unsupported_media_type"],
      ["Idempotency-Key", KEY, 400, "invalid_idempotency_key"],
    ]) {
      const response = await send(port, { headers: nodeHeaders(body, name, value) });
      assert.deepEqual([response.status, response.text], [status, JSON.stringify({ ok: false, error })], name);
    }
    const encoded = await send(port, { headers: nodeHeaders(body, "Content-Encoding", "identity", "Content-Encoding", "identity") });
    assert.deepEqual([encoded.status, encoded.text], [415, '{"ok":false,"error":"unsupported_content_encoding"}']);
    assert.equal(store.calls.length, 0);
  });
});

test("Node: a repeated Content-Length that got past the parser is refused", async () => {
  // Node's own parser refuses this, but a host that builds its own requests may not.
  await withServer({}, async ({ port, store }) => {
    const response = await send(port);
    assert.deepEqual([response.status, response.text], [400, '{"ok":false,"error":"invalid_content_length"}']);
    assert.equal(store.calls.length, 0);
  }, (handler, req, res) => {
    const length = req.headers["content-length"];
    Object.defineProperty(req, "headersDistinct", { value: { ...req.headersDistinct, "content-length": [length, length] } });
    return handler(req, res);
  });
});

test("Node: methods, tokens and headers are checked before the body arrives", async () => {
  await withServer({}, async ({ port, store }) => {
    const get = await send(port, { method: "GET", body: "", headers: ["Host", "x"] });
    assert.deepEqual([get.status, get.headers.allow, get.text], [405, "POST", '{"ok":false,"error":"method_not_allowed"}']);
    // None of these bodies is ever sent.
    for (const [head, status] of [
      [rawHead("Content-Length: 4097"), 413],
      [rawHead("Content-Length: 100").replace(TOKEN, "wrong"), 401],
      [rawHead("Transfer-Encoding: chunked").replace("application/json", "text/plain"), 415],
    ]) {
      const { socket, text } = await sendRaw(port, head);
      await delay(30);
      assert.ok(text().startsWith(`HTTP/1.1 ${status} `), text());
      socket.destroy();
    }
    assert.equal(store.calls.length, 0);
  });
});

test("Node: a chunked body without an end is cut off at the limit", async () => {
  await withServer({}, async ({ port, store, logs }) => {
    const chunk = `800\r\n${" ".repeat(0x800)}\r\n`; // 2 KiB
    const { closed } = await sendRaw(port, rawHead("Transfer-Encoding: chunked"), chunk, chunk, chunk);
    const text = await closed; // The server answers and closes by itself, well before the time limit.
    assert.ok(text.startsWith("HTTP/1.1 413 "), text);
    assert.match(text, /\r\nConnection: close\r\n/);
    assert.ok(text.endsWith('{"ok":false,"error":"payload_too_large"}'), text);
    assert.equal(store.calls.length, 0);
    assert.equal(logs[0].status, 413);
    assert.ok(logs[0].durationMs < INGRESS_DEFAULTS.requestTimeoutMs);
  });
});

test("Node: a stalled body is a 408 and the connection closes", async () => {
  await withServer({ requestTimeoutMs: 40 }, async ({ port, store }) => {
    const text = await (await sendRaw(port, rawHead("Content-Length: 100"), "{")).closed;
    assert.ok(text.startsWith("HTTP/1.1 408 "), text);
    assert.ok(text.endsWith('{"ok":false,"error":"request_timeout"}'), text);
    assert.equal(store.calls.length, 0);
  });
});

test("Node: a client that disconnects mid-body is logged as aborted, and leaves no listener", async () => {
  let seen;
  await withServer({}, async ({ port, store, logs }) => {
    const { socket } = await sendRaw(port, rawHead("Content-Length: 100"), "{");
    socket.destroy();
    while (logs.length === 0) await delay(5);
    assert.deepEqual([logs[0].status, logs[0].outcome, logs[0].error], [null, "aborted", null]);
    assert.equal(store.calls.length, 0);
    for (const name of ["data", "end"]) assert.equal(seen.listenerCount(name), 0, name);
    assert.equal((await send(port)).status, 201, "the server still works");
  }, (handler, req, res) => {
    seen ??= req;
    return handler(req, res);
  });
});

test("Node: a client that disconnects while the commit runs changes nothing", async () => {
  let release;
  const store = { commit: () => new Promise(resolve => { release = () => resolve({ status: "created" }); }) };
  await withServer({ store }, async ({ port, logs }) => {
    const body = JSON.stringify(event());
    const { socket } = await sendRaw(port, rawHead(`Content-Length: ${body.length}`), body);
    socket.destroy();
    await delay(20);
    release();
    while (logs.length === 0) await delay(5);
    assert.deepEqual([logs[0].status, logs[0].outcome], [201, "created"]);
  });
});

test("Node: a connection is kept after an answer that read or can skip the body", async () => {
  await withServer({}, async ({ port }) => {
    const body = JSON.stringify(event());
    const good = rawHead(`Content-Length: ${body.length}`) + body;
    const { socket, text } = await sendRaw(port, good, good.replace(TOKEN, "wrong"), good);
    await delay(30);
    assert.deepEqual(text().match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 201", "HTTP/1.1 401", "HTTP/1.1 200"]);
    socket.destroy();
  });
});

/** Send one request whose body is read before the handler runs, which then finds `props` on it. A function is a getter. */
async function sendConsumed(props, { options, stored = event(), ...request } = {}) {
  let result;
  await withServer({ ...options }, async ({ port, store }) => {
    // Declares no length by default, so that only what the framework left can be too large.
    const { status, text } = await send(port, { headers: nodeHeaders(null, "Transfer-Encoding", "chunked"), ...request });
    const { error, reason } = JSON.parse(text);
    assert.equal(store.lines.size, status === 201 ? 1 : 0);
    if (status === 201) assert.equal(store.lines.get(KEY), serializeAnalyticsEvent(stored));
    result = [status, error, reason].filter(value => value !== undefined);
  }, async (handler, req, res) => {
    for await (const chunk of req) void chunk;
    assert.equal(req.readableEnded, true);
    for (const [name, value] of Object.entries(props)) {
      Object.defineProperty(req, name, typeof value === "function" ? { get: value } : { value });
    }
    return handler(req, res);
  });
  return result;
}

const NOT_AN_EVENT = [400, "invalid_event", "not_plain_object"];

test("Node: a body that a framework already read is still checked", async () => {
  const text = JSON.stringify(event());
  const circular = {};
  circular.self = circular;
  for (const [body, expected, options] of [
    [event(), [201]], [Buffer.from(text), [201]], [bytes(text), [201]], [Buffer.alloc(0), [400, "invalid_json"]],
    [boom, [400, "invalid_json"]], [event({ page: "/other" }), [403, "forbidden", "page_not_allowed"]],
    ...[null, 1, true, [event()], Symbol("x"), 1n, circular].map(value => [value, NOT_AN_EVENT]),
    ...[event(), Buffer.from(text), text].map(value => [value, [413, "payload_too_large"], { maxBodyBytes: 100 }]),
  ]) {
    assert.deepEqual(await sendConsumed({ body }, { options }), expected, inspect(body));
  }
});

test("Node: a parsed JSON string is not parsed a second time", async () => {
  const text = JSON.stringify(event());
  const body = JSON.stringify(text); // What the client sent. A framework's parser leaves `text`.
  assert.deepEqual(await sendConsumed({ body: JSON.parse(body) }, { body }), NOT_AN_EVENT);
  assert.deepEqual(await sendConsumed({ body: "" }), NOT_AN_EVENT);
  await withServer({}, async ({ port }) => {
    assert.equal((await send(port, { body })).status, 400, "the same as without a framework");
  });
});

test("Node: an empty body that a framework already read is a 400, and a lost one a 500", async () => {
  const empty = { body: "", headers: nodeHeaders("") };
  assert.deepEqual(await sendConsumed({}, empty), [400, "invalid_json"]);
  assert.deepEqual(await sendConsumed({ body: undefined }, empty), [400, "invalid_json"]);
  const text = JSON.stringify(event());
  for (const headers of [nodeHeaders(text), nodeHeaders(null, "Transfer-Encoding", "chunked")]) {
    assert.deepEqual(await sendConsumed({ body: undefined }, { headers }), [500, "internal_error"]);
  }
});

test("Node: req.rawBody is the unparsed body, and comes before req.body", async () => {
  const text = JSON.stringify(event());
  for (const [props, expected, options] of [
    [{ rawBody: text }, [201]], [{ rawBody: Buffer.from(text) }, [201]],
    [{ rawBody: text, body: boom }, [201]], [{ rawBody: Buffer.from(text), body: event({ page: "/other" }) }, [201]],
    [{ rawBody: "" }, [400, "invalid_json"]], [{ rawBody: Buffer.alloc(0), body: {} }, [400, "invalid_json"]],
    [{ rawBody: "{" }, [400, "invalid_json"]], [{ rawBody: JSON.stringify(text) }, NOT_AN_EVENT],
    [{ rawBody: text }, [413, "payload_too_large"], { maxBodyBytes: text.length - 1 }],
    [{ rawBody: Buffer.from(text) }, [413, "payload_too_large"], { maxBodyBytes: text.length - 1 }],
    // Anything else there is not a body.
    ...[undefined, null, true, event(), boom].map(rawBody => [{ rawBody, body: event() }, [201]]),
    [{ rawBody: boom }, [500, "internal_error"]],
  ]) {
    assert.deepEqual(await sendConsumed(props, { options }), expected, inspect(props));
  }
});

test("Node: a response that was already sent is left alone, and broken arguments do not throw", async () => {
  await withServer({}, async ({ port }) => {
    assert.deepEqual((await send(port)).text, "mine");
  }, (handler, req, res) => {
    res.end("mine");
    return handler(req, res);
  });
  const { options } = setup();
  assert.equal(await createNodeIngressHandler(options)(undefined, undefined), undefined);
});

test("Node: no response or log entry carries request data", async () => {
  await withServer({ store: { commit: boom }, allowedPages: ["/pricing", SECRET_PAGE] }, async ({ port, logs }) => {
    const failed = await send(port);
    const refused = await send(port, { body: JSON.stringify(event({ page: "/secret-other" })) });
    assert.deepEqual([failed.status, refused.status], [503, 403]);
    const output = inspect([failed, refused, logs]);
    for (const secret of [TOKEN, KEY, "secret", "/pricing", "boom", "ingress.example", "127.0.0.1"]) assert.ok(!output.includes(secret), secret);
  });
});

// --- The metrics extension -----------------------------------------------------------------------

/** The optional extension of an event, fully measured. */
const metrics = (overrides = {}) => ({
  schema: "marque.metrics.v1", format: "markdown", processingUs: 1834, region: "us-east-1", compression: "br",
  compressedBytesBefore: 2101, compressedBytesAfter: 913, ...overrides,
});
/** The same object with its keys the other way round, nested ones too. */
const reversed = value => (value === null || typeof value !== "object" ? value
  : Object.fromEntries(Object.entries(value).reverse().map(([key, inner]) => [key, reversed(inner)])));

const UNCOMPRESSED = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
const NO_BYTES = { htmlBytesBefore: null, htmlBytesAfter: null };
const EXTENDED_EVENTS = {
  "Markdown with br": event({ metrics: metrics() }),
  "HTML with gzip in no measurable time": event({ metrics: metrics({ format: "html", processingUs: 0, compression: "gzip" }) }),
  "nothing measured": event({ metrics: metrics({ format: null, processingUs: null, region: null, ...UNCOMPRESSED }) }),
  "a bypass": event({ result: "original", reason: "query_string", ...NO_BYTES, metrics: metrics({ format: null, ...UNCOMPRESSED }) }),
  "an error": event({ result: "error", reason: "upstream_5xx", ...NO_BYTES, metrics: metrics({ format: null, processingUs: 5_000_000, ...UNCOMPRESSED }) }),
};
const { region: _, ...WITHOUT_REGION } = metrics();
const SECRET = "secret-metric";
/** Events whose `metrics` are not in the contract, each with the schema's code for it. */
const MALFORMED = [
  ...[null, SECRET, 7, [metrics()]].map(value => [event({ metrics: value }), "invalid_metrics"]),
  ...[{}, WITHOUT_REGION, metrics({ [SECRET]: 1 })].map(value => [event({ metrics: value }), "invalid_metrics_keys"]),
  ...[
    [{ schema: SECRET }, "invalid_metrics_schema"], [{ format: SECRET }, "invalid_format"],
    ...[-1, 1.5, "1", 3_600_000_001].map(processingUs => [{ processingUs }, "invalid_processing_us"]),
    ...[SECRET.toUpperCase(), `${SECRET} `, "", 1].map(region => [{ region }, "invalid_region"]),
    [{ compression: SECRET }, "invalid_compression"], [{ compression: null }, "invalid_compression"],
    ...[-1, null].map(compressedBytesBefore => [{ compressedBytesBefore }, "invalid_compressed_bytes_before"]),
    ...["1", null].map(compressedBytesAfter => [{ compressedBytesAfter }, "invalid_compressed_bytes_after"]),
  ].map(([overrides, reason]) => [event({ metrics: metrics(overrides) }), reason]),
  [event({ result: "original", reason: "no_change", metrics: metrics() }), "invalid_format"],
  [event({ result: "error", reason: "upstream_5xx", ...NO_BYTES, metrics: metrics() }), "invalid_format"],
  [event({ result: "error", reason: "upstream_5xx", ...NO_BYTES, metrics: metrics({ format: null }) }), "invalid_compression"],
  [{ ...event({ metrics: metrics() }), [SECRET]: 1 }, "invalid_keys"],
];

/** Send each body to the same kind of ingress, over Web requests or a Node socket: `[status, text]` for each. */
const TRANSPORTS = {
  async Web(bodies, overrides) {
    const { handler, store, logs } = setup(overrides);
    const answers = [];
    for (const [key, body] of bodies) {
      const response = await handler(post({ body, headers: { "Idempotency-Key": key } }));
      answers.push([response.status, await response.text()]);
    }
    return { answers, store, logs };
  },
  async Node(bodies, overrides) {
    const answers = [];
    let state;
    await withServer(overrides, async ({ port, store, logs }) => {
      for (const [key, body] of bodies) {
        const headers = nodeHeaders(body).map(value => (value === KEY ? key : value));
        const { status, text } = await send(port, { body, headers });
        answers.push([status, text]);
      }
      state = { store, logs };
    });
    return { answers, ...state };
  },
};
const CREATED = [201, '{"ok":true,"duplicate":false}'];
const DUPLICATE = [200, '{"ok":true,"duplicate":true}'];
const CONFLICT = [409, '{"ok":false,"error":"idempotency_conflict"}'];

for (const [name, sendAll] of Object.entries(TRANSPORTS)) {
  test(`${name}: base and extended events reach the store whole and in canonical order`, async () => {
    const events = [event(), ...Object.values(EXTENDED_EVENTS)];
    const { answers, store } = await sendAll(events.map((value, i) => [`mixed-key-${i}`, JSON.stringify(reversed(value))]));
    assert.deepEqual(answers, events.map(() => CREATED));
    assert.deepEqual(store.calls.map(([key, line, given]) => [key, line, JSON.stringify(given)]), events.map((value, i) => {
      const line = JSON.stringify(value);
      return [`mixed-key-${i}`, line, line];
    }));
    const [[, , base], [, , extended]] = store.calls;
    assert.deepEqual([Object.keys(base), Object.keys(extended)], [EVENT_KEYS, EVENT_EXTENDED_KEYS]);
    assert.deepEqual(Object.keys(extended.metrics), EVENT_METRICS_KEYS);
  });

  test(`${name}: reordered metrics are a duplicate, and changed, added or removed ones a conflict`, async () => {
    const original = event({ metrics: metrics() });
    const { answers, store } = await sendAll([
      original, { ...original, metrics: reversed(original.metrics) }, reversed(original),
      event({ metrics: metrics({ processingUs: 1835 }) }), event({ metrics: metrics({ region: null }) }), event(), original,
    ].map(value => [KEY, JSON.stringify(value)]));
    assert.deepEqual(answers, [CREATED, DUPLICATE, DUPLICATE, CONFLICT, CONFLICT, CONFLICT, DUPLICATE]);
    assert.deepEqual([...store.lines], [[KEY, JSON.stringify(original)]]);

    const upgraded = await sendAll([event(), original].map(value => [KEY, JSON.stringify(value)]));
    assert.deepEqual(upgraded.answers, [CREATED, CONFLICT], "a key keeps the event it was first used for");
  });

  test(`${name}: malformed metrics are a 400 with a fixed code, and reveal nothing`, async () => {
    const { answers, store, logs } = await sendAll(MALFORMED.map(([value]) => [KEY, JSON.stringify(value)]));
    assert.deepEqual(answers, MALFORMED.map(([, reason]) => [400, JSON.stringify({ ok: false, error: "invalid_event", reason })]));
    assert.deepEqual(logs.map(entry => entry.reason), MALFORMED.map(([, reason]) => reason));
    assert.equal(store.calls.length, 0);
    assert.doesNotMatch(inspect([answers, logs]), new RegExp(SECRET, "i"));
  });
}

test("Node: an extended body that a framework already parsed keeps its metrics", async () => {
  const stored = event({ metrics: metrics() });
  assert.deepEqual(await sendConsumed({ body: reversed(stored) }, { stored }), [201]);
  const malformed = event({ metrics: metrics({ format: SECRET }) });
  assert.deepEqual(await sendConsumed({ body: malformed }), [400, "invalid_event", "invalid_format"]);
});

test("a lost ACK of an extended event is retried to a duplicate with the same bytes", async () => {
  const { handler, store } = setup();
  let sent = 0;
  const fetch = async (url, init) => {
    const response = await handler(new Request(url, init));
    if (++sent === 1) throw new TypeError("connection reset");
    return response;
  };
  const extended = event({ metrics: metrics() });
  assert.deepEqual(pick(await sinkFor(handler, { fetch })(reversed(extended))), [true, "ack", 200, 2]);
  assert.deepEqual(store.calls.map(([, line]) => line), Array(2).fill(JSON.stringify(extended)));
});

// --- Agents ---------------------------------------------------------------------------------------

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

const ERROR_FIELDS = { result: "error", reason: "upstream_5xx", format: null, ...NO_BYTES };
const AGENT_EVENTS = {
  "a reader": readerEvent(),
  "a reader without a signal of its own": readerEvent({ agent: NO_SIGNAL }),
  "a verified reader, measured": readerEvent({ metrics: metrics(), agent: readerAgent({ verification: "verified" }) }),
  "an observation": observation(),
  "an observation, measured": observation({ metrics: metrics() }),
  "a crawler": observation({ agent: agent({ family: "GPTBot", kind: "training", prefersMarkdown: false }), result: "original", reason: "crawler_not_eligible", format: null }),
  "an unknown client": observation({ agent: agent({ family: null, kind: "unknown", verification: "unknown" }), result: "original", reason: "markdown_unavailable", format: "html" }),
  "a failed observation": observation(ERROR_FIELDS),
  "agents that contradict each other": ambiguous(),
};
/** Events whose agent or observation is not in the contract, each with the schema's code for it. */
const MALFORMED_AGENTS = [
  ...[null, SECRET, 7, [agent()]].map(value => [observation({ agent: value }), "invalid_agent"]),
  ...[{}, agent({ [SECRET]: 1 })].map(value => [observation({ agent: value }), "invalid_agent_keys"]),
  ...[
    [{ schema: SECRET }, "invalid_agent_schema"], [{ family: SECRET }, "invalid_agent_family"], [{ kind: SECRET }, "invalid_agent_kind"],
    [{ verification: SECRET }, "invalid_agent_verification"], [{ prefersMarkdown: SECRET }, "invalid_agent_prefers_markdown"],
    // Each value is known, but together they are not a classification.
    [{ kind: "reader" }, "invalid_agent"], [{ verification: "unknown" }, "invalid_agent"], [{ family: null }, "invalid_agent"],
  ].flatMap(([overrides, reason]) => [observation({ agent: agent(overrides) }), readerEvent({ agent: agent(overrides) })].map(value => [value, reason])),
  [observation({ agent: NO_SIGNAL }), "agent_no_signal"], [{ ...ambiguous(), reason: "not_optimized" }, "agent_no_signal"],
  // An agent that is not the reader the event names.
  ...[readerAgent({ family: "Perplexity-User" }), agent()].map(value => [readerEvent({ agent: value }), "invalid_agent"]),
  [event({ agent: readerAgent() }), "invalid_keys"], [readerEvent({ format: SECRET }), "invalid_format"],
  [readerEvent({ metrics: metrics({ format: "html" }) }), "invalid_format"],
  [observation({ reader: "Claude-User" }), "invalid_keys"], [observation({ [SECRET]: 1 }), "invalid_keys"],
  [event({ format: "markdown" }), "invalid_keys"], [observation({ schema: SECRET }), "invalid_keys"],
  [observation({ format: SECRET }), "invalid_format"], [observation({ ...ERROR_FIELDS, format: "html" }), "invalid_format"],
  [observation({ result: "original", reason: "no_change" }), "invalid_format"],
  [observation({ metrics: metrics({ format: "html" }) }), "invalid_format"], [observation({ metrics: metrics({ region: SECRET.toUpperCase() }) }), "invalid_region"],
  [observation({ reason: SECRET }), "invalid_reason"], [observation({ reason: "interactive_agent" }), "invalid_reason"],
  [event({ result: "original", reason: "interactive_agent" }), "invalid_reason"], [observation({ page: `/${SECRET}?q=1` }), "invalid_page"],
];
const without = (value, key) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

for (const [name, sendAll] of Object.entries(TRANSPORTS)) {
  test(`${name}: events of both schemas reach the store whole and in canonical order`, async () => {
    const events = Object.values(AGENT_EVENTS);
    const { answers, store } = await sendAll(events.map((value, i) => [`agent-key-${i}`, JSON.stringify(reversed(value))]));
    assert.deepEqual(answers, events.map(() => CREATED));
    assert.deepEqual(store.calls.map(([key, line, given]) => [key, line, JSON.stringify(given)]), events.map((value, i) => {
      const line = JSON.stringify(value);
      return [`agent-key-${i}`, line, line];
    }));
    const [reader, , , observed, measured] = store.calls.map(([, , given]) => given);
    assert.deepEqual([Object.keys(reader), Object.keys(observed), Object.keys(measured)], [[...EVENT_KEYS, "agent", "format"], AGENT_OBSERVATION_KEYS, AGENT_OBSERVATION_EXTENDED_KEYS]);
    for (const given of [reader, observed, measured]) assert.deepEqual(Object.keys(given.agent), EVENT_AGENT_KEYS);
  });

  test(`${name}: a reordered agent is a duplicate, and another agent, format or schema a conflict`, async () => {
    const original = observation({ metrics: metrics() });
    const { answers, store } = await sendAll([
      original, { ...original, agent: reversed(original.agent) }, reversed(original),
      observation({ metrics: metrics(), agent: agent({ verification: "verified" }) }), observation({ metrics: metrics(), agent: agent({ prefersMarkdown: false }) }),
      observation(), observation({ format: "html", metrics: metrics({ format: "html" }) }), readerEvent({ metrics: metrics() }), original,
    ].map(value => [KEY, JSON.stringify(value)]));
    assert.deepEqual(answers, [CREATED, DUPLICATE, DUPLICATE, CONFLICT, CONFLICT, CONFLICT, CONFLICT, CONFLICT, DUPLICATE]);
    assert.deepEqual([...store.lines], [[KEY, JSON.stringify(original)]]);

    const upgraded = await sendAll([event(), readerEvent()].map(value => [KEY, JSON.stringify(value)]));
    assert.deepEqual(upgraded.answers, [CREATED, CONFLICT], "a key keeps the event it was first used for");
  });

  test(`${name}: observations pass the same allowlists as responses`, async () => {
    const cases = [
      [{ environment: "test" }, "environment_not_allowed"], [{ adapter: "vercel" }, "adapter_not_allowed"], [{ page: SECRET_PAGE }, "page_not_allowed"],
    ].flatMap(([overrides, reason]) => [observation(overrides), readerEvent({ ...overrides })].map(value => [value, reason]));
    const { answers, store, logs } = await sendAll(cases.map(([value]) => [KEY, JSON.stringify(value)]));
    assert.deepEqual(answers, cases.map(([, reason]) => [403, JSON.stringify({ ok: false, error: "forbidden", reason })]));
    assert.equal(store.calls.length, 0);
    assert.ok(!inspect([answers, logs]).includes(SECRET_PAGE));
  });

  test(`${name}: a malformed agent, or an observation without a signal, is a 400 with a fixed code, and reveals nothing`, async () => {
    const { answers, store, logs } = await sendAll(MALFORMED_AGENTS.map(([value]) => [KEY, JSON.stringify(value)]));
    assert.deepEqual(answers, MALFORMED_AGENTS.map(([, reason]) => [400, JSON.stringify({ ok: false, error: "invalid_event", reason })]));
    assert.deepEqual(logs.map(entry => entry.reason), MALFORMED_AGENTS.map(([, reason]) => reason));
    assert.equal(store.calls.length, 0);
    assert.doesNotMatch(inspect([answers, logs]), new RegExp(`${SECRET}|Firecrawl|Claude`, "i"));

    const incomplete = await sendAll(AGENT_OBSERVATION_KEYS.map(key => [KEY, JSON.stringify(without(observation(), key))]));
    assert.deepEqual(incomplete.answers, AGENT_OBSERVATION_KEYS.map(() => [400, '{"ok":false,"error":"invalid_event","reason":"invalid_keys"}']));
  });
}

test("Node: an observation that a framework already parsed is stored whole", async () => {
  const stored = observation({ metrics: metrics() });
  assert.deepEqual(await sendConsumed({ body: reversed(stored) }, { stored }), [201]);
  assert.deepEqual(await sendConsumed({ body: observation({ agent: NO_SIGNAL }) }), [400, "invalid_event", "agent_no_signal"]);
});

test("createHttpSink delivers an observation, and a lost ACK is retried to a duplicate", async () => {
  const { handler, store } = setup();
  let sent = 0;
  const fetch = async (url, init) => {
    const response = await handler(new Request(url, init));
    if (++sent === 1) throw new TypeError("connection reset");
    return response;
  };
  assert.deepEqual(pick(await sinkFor(handler, { fetch })(reversed(observation()))), [true, "ack", 200, 2]);
  assert.deepEqual(store.calls.map(([, line]) => line), Array(2).fill(JSON.stringify(observation())));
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
/** Every way an action event can be invalid. Neither SECRET nor an endpoint must ever come back. */
const MALFORMED_ACTION_EVENTS = [
  // An alias is never an endpoint, a URL or free text.
  ...["/api/availability", `https://${SECRET}.example/`, `${SECRET} text`, "Check_availability", "1check", "", "a".repeat(65), null, 7]
    .map(alias => action({ action: alias })),
  ...[SECRET, "Exposure", "", null].map(stage => action({ stage })),
  ...["invocation", "conversion"].map(stage => action({ stage, format: "html" })), action({ stage: "outcome", outcome: "success", format: "markdown" }),
  action({ stage: "exposure" }), action({ stage: "exposure", format: SECRET }),
  ...["invocation", "conversion"].map(stage => action({ stage, outcome: "success" })), action({ stage: "exposure", format: "html", outcome: "success" }),
  action({ stage: "outcome" }), action({ stage: "outcome", outcome: SECRET }),
  ...[SECRET, "GPTBot", "", undefined].map(reader => action({ reader })),
  action({ [SECRET]: 1 }), action({ metrics: metrics() }), action({ agent: agent() }), action({ result: "compact", reason: "optimized" }),
  action({ page: `/pricing?${SECRET}=1` }), action({ environment: SECRET }), action({ adapter: SECRET }), action({ ts: SECRET }),
  // One schema's fields under another's name.
  action({ schema: "marque.action.v2" }), action({ schema: "marque.response.v1" }), action({ schema: "marque.agent_observation.v1" }),
  action({ schema: "marque.queue.v1" }), event({ schema: "marque.action.v1" }), observation({ schema: "marque.action.v1" }),
  ...Object.keys(action()).map(key => Object.fromEntries(Object.entries(action()).filter(([name]) => name !== key))),
];
const ACTION_KEYS = ["schema", "ts", "environment", "adapter", "page", "action", "stage", "reader", "format", "outcome"];
/** What an answer or a log entry must never hold. */
const ACTION_TEXT = new RegExp(`${SECRET}|${SECRET_PAGE}|${TOKEN}|availability|ChatGPT|Claude`, "i");

for (const [name, sendAll] of Object.entries(TRANSPORTS)) {
  test(`${name}: action events reach the store whole and in canonical order, next to both other schemas`, async () => {
    const events = [event(), ...ACTION_EVENTS, observation(), readerEvent({ metrics: metrics() })];
    const { answers, store, logs } = await sendAll(events.map((value, i) => [`action-key-${i}`, JSON.stringify(reversed(value))]));
    assert.deepEqual(answers, events.map(() => CREATED));
    assert.deepEqual(store.calls.map(([key, line, given]) => [key, line, JSON.stringify(given)]), events.map((value, i) => {
      const line = JSON.stringify(value);
      return [`action-key-${i}`, line, line];
    }));
    const actions = store.calls.map(([, , given]) => given).filter(({ schema }) => schema === "marque.action.v1");
    assert.equal(actions.length, ACTION_EVENTS.length);
    for (const given of actions) assert.deepEqual(Object.keys(given), ACTION_KEYS);
    assert.doesNotMatch(inspect([answers, logs]), ACTION_TEXT);
  });

  test(`${name}: a reordered action is a duplicate, and another action, stage, reader, format, outcome or schema a conflict`, async () => {
    const exposure = action({ stage: "exposure", format: "html" });
    const outcome = action({ stage: "outcome", outcome: "success" });
    for (const [original, changed] of [
      [exposure, [
        { ...exposure, action: "book_demo" }, action(), { ...exposure, reader: null }, { ...exposure, reader: "ChatGPT-User" },
        { ...exposure, format: "markdown" }, event(), observation(),
      ]],
      [outcome, [{ ...outcome, outcome: "unavailable" }, action({ stage: "conversion" }), { ...outcome, reader: null }, event()]],
      [event(), [exposure, outcome]],
    ]) {
      const { answers, store } = await sendAll([original, reversed(original), ...changed, original].map(value => [KEY, JSON.stringify(value)]));
      assert.deepEqual(answers, [CREATED, DUPLICATE, ...changed.map(() => CONFLICT), DUPLICATE]);
      assert.deepEqual([...store.lines], [[KEY, JSON.stringify(original)]]);
    }
  });

  test(`${name}: actions pass the same allowlists as responses`, async () => {
    const cases = [
      [{ environment: "test" }, "environment_not_allowed"], [{ adapter: "vercel" }, "adapter_not_allowed"], [{ page: SECRET_PAGE }, "page_not_allowed"],
      [{ environment: "test", adapter: "aws", page: SECRET_PAGE }, "environment_not_allowed"],
    ].flatMap(([overrides, reason]) => ACTION_STEPS.map(step => [action({ ...step, ...overrides }), reason]));
    const { answers, store, logs } = await sendAll(cases.map(([value]) => [KEY, JSON.stringify(value)]));
    assert.deepEqual(answers, cases.map(([, reason]) => [403, JSON.stringify({ ok: false, error: "forbidden", reason })]));
    assert.deepEqual(logs.map(entry => entry.reason), cases.map(([, reason]) => reason));
    assert.equal(store.calls.length, 0);
    assert.doesNotMatch(inspect([answers, logs]), ACTION_TEXT);

    const options = { allowedEnvironments: ["test"], allowedAdapters: ["vercel"], allowedPages: [SECRET_PAGE] };
    const listed = action({ environment: "test", adapter: "vercel", page: SECRET_PAGE });
    assert.deepEqual((await sendAll([[KEY, JSON.stringify(listed)]], options)).answers, [CREATED]);
  });

  test(`${name}: a malformed action is a 400 with the schema's own code, and reveals nothing`, async () => {
    const lines = MALFORMED_ACTION_EVENTS.map(value => JSON.stringify(value));
    const reasons = lines.map(line => validateAnalyticsEvent(JSON.parse(line)).reason);
    for (const reason of reasons) assert.match(reason, /^[a-z][a-z0-9_]{0,63}$/);
    const { answers, store, logs } = await sendAll(lines.map(line => [KEY, line]));
    assert.deepEqual(answers, reasons.map(reason => [400, JSON.stringify({ ok: false, error: "invalid_event", reason })]));
    assert.deepEqual(logs.map(entry => entry.reason), reasons);
    assert.equal(store.calls.length, 0);
    assert.doesNotMatch(inspect([answers, logs]), ACTION_TEXT);
  });

  test(`${name}: a store that does not take actions is a 503, and only the log says why`, async () => {
    // As createPostgresQueue() answers.
    const kept = [];
    const store = {
      async commit(_key, line, given) {
        if (given.schema === "marque.action.v1") return { status: "failed", reason: "unsupported_event", retryable: false };
        kept.push(line);
        return { status: "created" };
      },
    };
    const events = [event(), ...ACTION_EVENTS];
    const { answers, logs } = await sendAll(events.map(value => [KEY, JSON.stringify(value)]), { store });
    assert.deepEqual(answers, [CREATED, ...ACTION_EVENTS.map(() => [503, '{"ok":false,"error":"storage_unavailable"}'])]);
    assert.deepEqual(logs.slice(1).map(entry => ({ ...entry, durationMs: 0 })), ACTION_EVENTS.map(() => ({
      method: "POST", status: 503, outcome: "failed", error: "storage_unavailable", reason: null, storageReason: "unsupported_event", durationMs: 0,
    })));
    assert.deepEqual(kept, [JSON.stringify(event())], "the other schemas are stored as usual");
    assert.doesNotMatch(inspect([answers, logs]), ACTION_TEXT);
  });
}

test("Node: an action that a framework already parsed is stored whole", async () => {
  for (const stored of ACTION_EVENTS) assert.deepEqual(await sendConsumed({ body: reversed(stored) }, { stored }), [201]);
  const malformed = action({ action: "/api/availability" });
  assert.deepEqual(await sendConsumed({ body: malformed }), [400, "invalid_event", validateAnalyticsEvent(malformed).reason]);
});

test("createHttpSink delivers actions over both transports, and a lost ACK is retried to a duplicate", async () => {
  const losingFirst = deliver => {
    let sent = 0;
    return async (url, init) => {
      const response = await deliver(url, init);
      if (++sent % 2 === 1) throw new TypeError("connection reset");
      return response;
    };
  };
  const check = async (sink, store) => {
    for (const each of ACTION_EVENTS) assert.deepEqual(pick(await sink(reversed(each))), [true, "ack", 200, 2]);
    assert.deepEqual(store.calls.map(([, line]) => line), ACTION_EVENTS.flatMap(each => Array(2).fill(JSON.stringify(each))));
    assert.equal(store.lines.size, ACTION_EVENTS.length);
  };
  const { handler, store } = setup();
  await check(sinkFor(handler, { fetch: losingFirst((url, init) => handler(new Request(url, init))) }), store);
  await withServer({}, async ({ url, store: nodeStore }) => {
    const options = { url, token: TOKEN, allowLoopbackHttp: true, sleep: async () => {}, fetch: losingFirst((target, init) => fetch(target, init)) };
    await check(createHttpSink(options), nodeStore);
  });
});

test("createHttpSink gives up on a store that does not take actions, without reporting success", async () => {
  const store = memoryStore(Array(3).fill(() => ({ status: "failed", reason: "unsupported_event", retryable: false })));
  const { handler } = setup({ store });
  assert.deepEqual(pick(await sinkFor(handler)(action())), [false, "server_error", 503, 3]);
  assert.equal(store.lines.size, 0);
});
