// Tests for the self-hosted reference collector (examples/analytics-collector)
// against the real HTTP sink, real files and real loopback sockets. Offline.
// Temp files live under os.tmpdir() and are removed in after(). Overlap and
// faults are driven by injected hooks, not by timing.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setImmediate as immediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createHttpSink, isValidBearerToken, isValidIdempotencyKey } from "../analytics/http.mjs";
import { createAnalyticsCollector } from "../analytics/index.mjs";
import { createEvent, serializeAnalyticsEvent, serializeEvent } from "../analytics/schema.mjs";
import { runReport } from "../cli/report.mjs";
import {
  CollectorError,
  DEFAULT_COLLECTOR_OPTIONS,
  createCollectorServer,
  createCollectorStore,
  parseCollectorArgs,
  readTokenFile,
  runCollector,
} from "../examples/analytics-collector/collector.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHECK = join(ROOT, "cli", "check.mjs");
const COLLECTOR = join(ROOT, "examples", "analytics-collector", "collector.mjs");
const TOKEN = "ingest-only-token-0123456789";

const TMP = mkdtempSync(join(tmpdir(), "marque-collector-"));
after(() => rmSync(TMP, { recursive: true, force: true }));
let dirs = 0;
/** A path that does not exist yet. */
const freshPath = () => join(TMP, `d${++dirs}`);
const freshDir = () => {
  const dir = freshPath();
  mkdirSync(dir);
  return dir;
};

// Every test runs under this: nothing in this file may leave a rejection unhandled.
const unhandled = [];
process.on("unhandledRejection", reason => unhandled.push(reason));
after(() => assert.deepEqual(unhandled, []));

// --- Helpers -------------------------------------------------------------------

const event = (over = {}) => {
  const made = createEvent({
    ts: "2026-12-21T17:51:16Z", adapter: "vercel", page: "/pricing", reader: "Claude-User",
    result: "compact", reason: "optimized", htmlBytesBefore: 1000, htmlBytesAfter: 400, ...over,
  });
  assert.notEqual(serializeEvent(made), null, "fixture is a valid event");
  return made;
};
const line = over => serializeEvent(event(over));
const record = (key, over) => `{"k":"${key}","e":${line(over)}}`;
const key = n => `key-${String(n).padStart(6, "0")}`;

const journalOf = dir => join(dir, "journal.jsonl");
const eventsOf = dir => join(dir, "events.jsonl");
const lockOf = dir => join(dir, ".collector.lock");
const read = path => (existsSync(path) ? readFileSync(path, "utf8") : null);
const linesOf = path => (read(path) ?? "").split("\n").slice(0, -1);

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

/** fsOps that record every sync, and run `before[name]` first. A throw there is an fsync failure. */
function instrumentedFs(before = {}) {
  const syncs = [];
  const sync = name => async handle => {
    await before[name]?.();
    await handle.sync();
    syncs.push(name);
  };
  return { syncs, fsOps: { syncJournal: sync("journal"), syncEvents: sync("events") } };
}

/** Throws on the first `times` calls. */
const failing = times => () => {
  if (times-- > 0) throw Object.assign(new Error("EIO: canary-io-detail"), { code: "EIO" });
};

const running = new Set();
after(() => Promise.all([...running].map(c => c.close())));

async function startCollector(options = {}) {
  const dataDir = options.dataDir ?? freshPath();
  const logs = [];
  const collector = createCollectorServer({ token: TOKEN, port: 0, onLog: entry => logs.push(entry), ...options, dataDir });
  const listening = await collector.listen();
  running.add(collector);
  return { ...collector, ...listening, dataDir, logs };
}

async function withCollector(options, fn) {
  const collector = await startCollector(options);
  try {
    return await fn(collector);
  } finally {
    await collector.close();
  }
}

const AUTH = { Authorization: `Bearer ${TOKEN}` };
const POST_HEADERS = { ...AUTH, "Content-Type": "application/json", "Idempotency-Key": key(1) };

/** One request on its own connection. A header set to undefined is left out. */
function send(url, { method = "POST", headers = {}, body, defaults = POST_HEADERS } = {}) {
  return new Promise((resolve, reject) => {
    const merged = Object.fromEntries(Object.entries({ ...defaults, ...headers }).filter(([, v]) => v !== undefined));
    const req = httpRequest(url, { method, headers: merged, agent: false });
    req.on("response", res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, headers: res.headers, text, json: text === "" ? null : JSON.parse(text) });
      });
    });
    req.on("error", reject);
    if (typeof body === "function") body(req);
    else req.end(body);
  });
}

const post = (url, body, headers) => send(url, { body, headers });
const postEvent = (url, n, over) => post(url, line(over), { "Idempotency-Key": key(n) });

/** Write raw bytes and resolve to everything received before the server closes. */
function raw(port, bytes) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
    const chunks = [];
    socket.on("data", chunk => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function assertSafeHeaders(res) {
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.headers["x-content-type-options"], "nosniff");
  assert.equal(res.headers["content-type"], "application/json; charset=utf-8");
}

/** Not an ACK: the status and error are as given, and there is no key for the sink to match. */
function assertRefused(res, status, error, extra = {}) {
  assert.deepEqual([res.status, res.json], [status, { ok: false, error, ...extra }]);
  assert.equal(res.headers["idempotency-key"], undefined);
  assertSafeHeaders(res);
}

function assertAck(res, status, idempotencyKey) {
  assert.deepEqual([res.status, res.json], [status, { ok: true, duplicate: status === 200 }]);
  assert.equal(res.headers["idempotency-key"], idempotencyKey);
  assertSafeHeaders(res);
}

function assertNothingStored({ dataDir }) {
  assert.equal(read(journalOf(dataDir)), "");
  assert.equal(read(eventsOf(dataDir)), "");
}

/** A real sink on real fetch. Its waits are recorded and skipped. */
function sinkTo(url, options = {}) {
  const sleeps = [];
  const sink = createHttpSink({ url, token: TOKEN, allowLoopbackHttp: true, sleep: async ms => { sleeps.push(ms); }, ...options });
  return Object.assign(sink, { sleeps });
}
const outcome = ({ ok, reason, status, attempts, retryable }) => ({ ok, reason, status, attempts, retryable });

/**
 * A loopback proxy in front of a collector. `script` holds one step per attempt,
 * and the last repeats: "forward", "lose-ack" (forward, then cut the client off
 * once the collector has answered), "drop", "hang", or [status, headers].
 */
async function startProxy(target, script) {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      const step = script[Math.min(seen.length, script.length - 1)];
      const attempt = { key: req.headers["idempotency-key"], step, upstream: null };
      seen.push(attempt);
      if (step === "hang") return;
      if (step === "drop") return void req.socket.destroy();
      if (Array.isArray(step)) return void res.writeHead(...step).end("{}");
      attempt.upstream = await send(target, { headers: req.headers, body: Buffer.concat(chunks), defaults: {} });
      if (step === "lose-ack") return void req.socket.destroy();
      const { status, headers, text } = attempt.upstream;
      res.writeHead(status, headers).end(text);
    });
  });
  await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve); });
  return {
    seen,
    url: `http://127.0.0.1:${server.address().port}/v1/events`,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

const capture = () => {
  const out = { text: "", write: s => { out.text += s; } };
  return out;
};

async function cli(argv, env = {}, signal = AbortSignal.abort()) {
  const [stdout, stderr] = [capture(), capture()];
  const code = await runCollector(argv, { env, stdout, stderr, signal });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/** The collector as its own process. */
async function spawnCollector(dataDir, args = []) {
  const child = spawn(process.execPath, [COLLECTOR, "--data-dir", dataDir, "--port", "0", ...args], {
    env: { ...process.env, MARQUE_COLLECTOR_TOKEN: TOKEN }, stdio: ["ignore", "pipe", "pipe"],
  });
  after(() => child.kill("SIGKILL"));
  const output = { stdout: "", stderr: "" };
  child.stderr.on("data", chunk => { output.stderr += chunk; });
  const exited = new Promise(resolve => { child.on("close", (code, signal) => resolve({ code, signal })); });
  const url = await new Promise((resolve, reject) => {
    child.stdout.on("data", chunk => {
      output.stdout += chunk;
      const found = /listening on (\S+) with/.exec(output.stdout);
      if (found) resolve(found[1]);
    });
    exited.then(() => reject(new Error(`exited early: ${output.stderr}`)));
  });
  return { url, output, stop: signal => { child.kill(signal); return exited; } };
}

const failsWith = code => error => error instanceof CollectorError && error.code === code;

// --- Startup and CLI -------------------------------------------------------------

describe("startup and CLI", () => {
  test("defaults are frozen and loopback-only", () => {
    assert.ok(Object.isFrozen(DEFAULT_COLLECTOR_OPTIONS));
    assert.deepEqual(DEFAULT_COLLECTOR_OPTIONS, {
      host: "127.0.0.1", port: 8787, ingestPath: "/v1/events", healthPath: "/healthz", maxBodyBytes: 4096, requestTimeoutMs: 5000,
      observeAgents: false, includeActions: false,
    });
  });

  test("--help prints usage and exits 0", async () => {
    for (const flag of ["--help", "-h"]) {
      const { code, stdout, stderr } = await cli([flag]);
      assert.deepEqual([code, stderr], [0, ""]);
      assert.match(stdout, /^Usage:/);
    }
  });

  test("usage errors exit 5 with a fixed message that never echoes the argument", async () => {
    const env = { MARQUE_COLLECTOR_TOKEN: "canary-env-token" };
    const cases = [
      [[], env, /--data-dir/],
      [["--data-dir", "x"], {}, /MARQUE_COLLECTOR_TOKEN or --token-file/],
      [["--data-dir", "x", "--token-file", "canary-file"], env, /not both/],
      [["--data-dir", "x", "--token", "canary-token"], {}, /command line/],
      [["--data-dir", "x", "--token=canary-token"], {}, /command line/],
      [["--canary-unknown"], env, /unknown option/],
      [["canary-positional"], env, /unknown option/],
      [["--data-dir"], env, /missing its value/],
      [["--data-dir", "--host"], env, /missing its value/],
      [["--data-dir="], env, /missing its value/],
      [["--data-dir", "x", "--port", "canary"], env, /port must be/],
      [["--data-dir", "x", "--port", "65536"], env, /port must be/],
      [["--data-dir", "x", "--path", "/canary?x"], env, /--path must be/],
      [["--data-dir", "x", "--path", "/healthz"], env, /--path must be/],
      [["--data-dir", "x", "--max-body-bytes", "0"], env, /--max-body-bytes must be/],
    ];
    for (const [argv, caseEnv, expected] of cases) {
      const { code, stdout, stderr } = await cli(argv, caseEnv);
      assert.deepEqual([code, stdout], [5, ""], argv.join(" "));
      assert.match(stderr, expected);
      assert.doesNotMatch(stderr, /canary/, argv.join(" "));
    }
  });

  test("options come from flags first, then the environment, then the defaults", () => {
    const env = {
      MARQUE_COLLECTOR_TOKEN: TOKEN, MARQUE_COLLECTOR_DATA_DIR: "env-dir",
      MARQUE_COLLECTOR_HOST: "::1", MARQUE_COLLECTOR_PORT: "9000",
    };
    assert.deepEqual(parseCollectorArgs([], env), {
      help: false, dataDir: "env-dir", token: TOKEN, tokenFile: null, host: "::1", port: 9000, ingestPath: "/v1/events", maxBodyBytes: 4096,
      observeAgents: false, includeActions: false,
    });
    assert.deepEqual(
      parseCollectorArgs(["--data-dir=d", "--host", "0.0.0.0", "--port=0", "--path", "/in", "--max-body-bytes", "999"], env),
      {
        help: false, dataDir: "d", token: TOKEN, tokenFile: null, host: "0.0.0.0", port: 0, ingestPath: "/in", maxBodyBytes: 999,
        observeAgents: false, includeActions: false,
      },
    );
  });

  test("invalid server options are refused with fixed codes", () => {
    const make = over => () => createCollectorServer({ dataDir: freshPath(), token: TOKEN, ...over });
    for (const token of [undefined, "", "has space", "a\r\nb", "a".repeat(4097)]) assert.throws(make({ token }), failsWith("invalid_token"));
    assert.throws(make({ dataDir: undefined }), failsWith("missing_data_dir"));
    for (const bad of [
      { port: -1 }, { port: "80" }, { host: "" }, { ingestPath: "events" }, { ingestPath: "/healthz" }, { healthPath: "/a?b" },
      { maxBodyBytes: 0 }, { requestTimeoutMs: 0 }, { onLog: "yes" },
    ]) assert.throws(make(bad), failsWith("invalid_options"), JSON.stringify(bad));
  });

  test("a token file works with one trailing line ending, and is refused when unsafe", async () => {
    const dir = freshDir();
    const file = (name, content) => {
      writeFileSync(join(dir, name), content);
      return join(dir, name);
    };
    const run = tokenFile => cli(["--data-dir", freshPath(), "--port", "0", "--token-file", tokenFile]);
    for (const [name, content] of [["lf", `${TOKEN}\n`], ["crlf", `${TOKEN}\r\n`], ["none", TOKEN], ["longest", `${"a".repeat(4096)}\r\n`]]) {
      const { code, stdout, stderr } = await run(file(name, content));
      assert.deepEqual([code, stderr], [0, ""], name);
      assert.match(stdout, /listening on http:\/\/127\.0\.0\.1:\d+\/v1\/events with 0 stored events/);
      assert.ok(!stdout.includes(TOKEN));
    }
    for (const [name, content] of [["two", "canary\n\n"], ["space", "canary token"], ["empty", ""], ["long", "a".repeat(5000)]]) {
      const { code, stderr } = await run(file(name, content));
      assert.equal(code, 4, name);
      assert.match(stderr, /invalid_token/);
      assert.doesNotMatch(stderr, /canary/);
    }
    symlinkSync(join(dir, "lf"), join(dir, "canary-link"));
    for (const path of [join(dir, "canary-link"), join(dir, "canary-missing"), dir]) {
      const { code, stderr } = await run(path);
      assert.equal(code, 4);
      assert.match(stderr, /token_file_error/);
      assert.ok(!stderr.includes("canary") && !stderr.includes(dir));
    }
  });

  test("a symlinked or non-directory data dir is refused, also with a trailing slash", async () => {
    const real = freshDir();
    const link = freshPath();
    symlinkSync(real, link);
    const file = freshPath();
    writeFileSync(file, "keep");
    for (const dataDir of [link, `${link}/`, file]) {
      const { code, stderr } = await cli(["--data-dir", dataDir, "--port", "0"], { MARQUE_COLLECTOR_TOKEN: TOKEN });
      assert.equal(code, 4);
      assert.match(stderr, /unsafe_data_dir/);
      assert.ok(!stderr.includes(TMP));
    }
    assert.equal(read(file), "keep");
    assert.equal(existsSync(journalOf(real)), false);
  });

  test("symlinked and non-regular data files are refused before anything is written", async () => {
    for (const pathOf of [journalOf, eventsOf]) {
      for (const place of [p => symlinkSync(join(TMP, "victim"), p), p => mkdirSync(p)]) {
        writeFileSync(join(TMP, "victim"), "keep");
        const dataDir = freshDir();
        place(pathOf(dataDir));
        await assert.rejects(createCollectorStore({ dataDir }).open(), failsWith("unsafe_data_file"));
        assert.equal(read(join(TMP, "victim")), "keep");
        const other = pathOf === journalOf ? eventsOf(dataDir) : journalOf(dataDir);
        assert.equal(existsSync(other), false);
      }
    }
  });

  test("a dangling symlink is refused, not created through", async () => {
    const dataDir = freshDir();
    const target = freshPath();
    symlinkSync(target, journalOf(dataDir));
    await assert.rejects(createCollectorStore({ dataDir }).open(), failsWith("unsafe_data_file"));
    assert.equal(existsSync(target), false);
  });

  test("data files are private to the user", { skip: process.platform === "win32" }, () => withCollector({}, ({ dataDir }) => {
    for (const path of [journalOf(dataDir), eventsOf(dataDir)]) assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  }));

  test("a port in use fails with a fixed code", () => withCollector({}, async ({ port }) => {
    const { code, stderr } = await cli(["--data-dir", freshPath(), "--port", String(port)], { MARQUE_COLLECTOR_TOKEN: TOKEN });
    assert.equal(code, 4);
    assert.match(stderr, /listen_failed/);
  }));

  test("there are two routes and no way to read events remotely", () => withCollector({}, async ({ origin, url }) => {
    const health = await send(`${origin}/healthz`, { method: "GET", defaults: {} });
    assert.deepEqual([health.status, health.text], [200, '{"ok":true}']);
    assertSafeHeaders(health);

    for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) {
      const res = await send(url, { method, defaults: AUTH });
      assertRefused(res, 405, "method_not_allowed");
      assert.equal(res.headers.allow, "POST");
    }
    const wrongHealth = await send(`${origin}/healthz`, { body: "{}" });
    assertRefused(wrongHealth, 405, "method_not_allowed");
    assert.equal(wrongHealth.headers.allow, "GET");

    for (const path of ["/v1/events.jsonl", "/v1/events/", "/events.jsonl", "/journal.jsonl", "/"]) {
      for (const method of ["GET", "POST"]) assertRefused(await send(origin + path, { method }), 404, "not_found");
    }
  }));

  test("healthPath: null removes the health check", () => withCollector({ healthPath: null }, async ({ origin }) => {
    assertRefused(await send(`${origin}/healthz`, { method: "GET" }), 404, "not_found");
  }));

  test("the real process serves, stops on SIGTERM and exits 0", { skip: process.platform === "win32" }, async () => {
    const dataDir = freshPath();
    const { url, output, stop } = await spawnCollector(dataDir);
    assertAck(await postEvent(url, 1), 201, key(1));
    assertRefused(await post(url, line(), { Authorization: "Bearer canary-wrong" }), 401, "unauthorized");
    assert.deepEqual(await stop("SIGTERM"), { code: 0, signal: null });
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
    assert.deepEqual(readdirSync(dataDir).sort(), ["events.jsonl", "journal.jsonl"], "the lock is released");
    assert.match(output.stderr, /"error":"unauthorized"/, "failed requests are logged");
    assert.doesNotMatch(output.stdout + output.stderr, new RegExp(`${TOKEN}|canary`));
  });
});

// --- One writer per directory -------------------------------------------------------

describe("one writer per data directory", () => {
  test("a second collector in this process is refused, and the first keeps working", () => withCollector({}, async collector => {
    const { url, dataDir } = collector;
    assertAck(await postEvent(url, 1), 201, key(1));
    const alias = freshPath(); // The same directory through a symlinked parent.
    symlinkSync(dirname(dataDir), alias);
    for (const path of [dataDir, join(alias, basename(dataDir))]) {
      await assert.rejects(createCollectorStore({ dataDir: path }).open(), failsWith("data_dir_locked"));
      await assert.rejects(createCollectorServer({ dataDir: path, token: TOKEN, port: 0 }).listen(), failsWith("data_dir_locked"));
    }
    await assert.rejects(collector.listen(), failsWith("data_dir_locked"));
    assertAck(await postEvent(url, 1), 200, key(1));
    assertAck(await postEvent(url, 2), 201, key(2));
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line(), line()]);
  }));

  test("a second process is refused with exit 4, and the first keeps working", () => withCollector({}, async ({ url, dataDir }) => {
    assertAck(await postEvent(url, 1), 201, key(1));
    const second = spawnSync(process.execPath, [COLLECTOR, "--data-dir", dataDir, "--port", "0"], {
      encoding: "utf8", env: { ...process.env, MARQUE_COLLECTOR_TOKEN: TOKEN },
    });
    assert.deepEqual([second.status, second.stdout], [4, ""]);
    assert.match(second.stderr, /data_dir_locked/);
    assertAck(await postEvent(url, 2), 201, key(2));
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line(), line()]);
  }));

  test("a killed process's lock is reclaimed, and recovery proceeds", { skip: process.platform === "win32" }, async () => {
    const dataDir = freshPath();
    const { url, stop } = await spawnCollector(dataDir);
    assertAck(await postEvent(url, 1), 201, key(1));
    await stop("SIGKILL");
    const { pid } = JSON.parse(read(lockOf(dataDir)));
    appendFileSync(journalOf(dataDir), '{"k":"torn');
    await withCollector({ dataDir }, async ({ url: restarted, recovery }) => {
      assert.deepEqual([recovery.events, recovery.journalTruncatedBytes], [1, 10]);
      assert.notEqual(JSON.parse(read(lockOf(dataDir))).pid, pid);
      assertAck(await postEvent(restarted, 1), 200, key(1));
    });
    assert.deepEqual(readdirSync(dataDir).sort(), ["events.jsonl", "journal.jsonl"]);
  });

  test("a lock that is not provably stale is kept, and no data file is touched", async () => {
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    const lock = over => JSON.stringify({ pid: deadPid, hostname: hostname(), instanceId: "canary", ...over });
    const cases = [
      [lock({ pid: process.ppid })], [lock({ pid: process.pid })], [lock({ pid: 0 })], [lock({ pid: "1" })],
      [lock({ hostname: "canary.example" })], ["canary"], [""], ["null"], [" ".repeat(2000) + lock()],
      [lock(), ".collector.lock.reclaim"], // Another process is reclaiming it.
    ];
    for (const [content, extra] of cases) {
      const dataDir = freshDir();
      const files = { "journal.jsonl": `${record(key(1))}\n{"torn`, "events.jsonl": "", ".collector.lock": content, ...(extra && { [extra]: "" }) };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dataDir, name), text);
      const { code, stderr } = await cli(["--data-dir", dataDir, "--port", "0"], { MARQUE_COLLECTOR_TOKEN: TOKEN });
      assert.equal(code, 4, content);
      assert.match(stderr, /data_dir_locked/);
      assert.doesNotMatch(stderr, /canary/);
      assert.deepEqual(Object.fromEntries(readdirSync(dataDir).map(name => [name, read(join(dataDir, name))])), files);
    }
  });

  test("a symlinked lock is refused", async () => {
    const dataDir = freshDir();
    symlinkSync(join(TMP, "victim"), lockOf(dataDir));
    await assert.rejects(createCollectorStore({ dataDir }).open(), failsWith("unsafe_data_file"));
    assert.deepEqual(readdirSync(dataDir), [".collector.lock"]);
  });

  test("close() releases its own lock only", async () => {
    const dataDir = freshPath();
    const store = createCollectorStore({ dataDir });
    for (let i = 0; i < 2; i++) { // Released, so the second open() works at once.
      await store.open();
      assert.equal(JSON.parse(read(lockOf(dataDir))).pid, process.pid);
      await store.close();
      assert.equal(existsSync(lockOf(dataDir)), false);
    }
    await store.open();
    writeFileSync(lockOf(dataDir), '{"instanceId":"other"}');
    await store.close();
    assert.equal(read(lockOf(dataDir)), '{"instanceId":"other"}');
  });

  test("a file changed by someone else is never written over", async () => {
    for (const pathOf of [journalOf, eventsOf]) {
      await withCollector({}, async ({ url, dataDir }) => {
        assertAck(await postEvent(url, 1), 201, key(1));
        appendFileSync(pathOf(dataDir), "foreign\n");
        const changed = read(pathOf(dataDir));
        assertRefused(await postEvent(url, 2), 503, "storage_unavailable");
        assertRefused(await postEvent(url, 2), 503, "storage_unavailable");
        assert.equal(read(pathOf(dataDir)), changed);
      });
    }
  });
});

// --- Authentication ----------------------------------------------------------------

test("only the exact bearer token is accepted, and nothing else is stored", () => withCollector({}, async collector => {
  const { url, port } = collector;
  const bad = [
    undefined, "", "Bearer", "Bearer ", TOKEN, `Basic ${TOKEN}`, `Bearer  ${TOKEN}`, `Bearer ${TOKEN} x`, `Bearer\t${TOKEN}`,
    `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, `Bearer ${TOKEN.toUpperCase()}`, `Bearer ${"a".repeat(4097)}`,
  ];
  for (const authorization of bad) {
    const res = await post(url, line(), { Authorization: authorization });
    assertRefused(res, 401, "unauthorized");
    assert.equal(res.headers["www-authenticate"], "Bearer");
  }
  // Checked first: a request wrong in every way learns nothing else.
  const hopeless = { "Content-Type": undefined, "Content-Encoding": "gzip", "Idempotency-Key": "x", Authorization: undefined };
  assertRefused(await post(url, "x".repeat(5000), hopeless), 401, "unauthorized");
  // Two headers, even two correct ones, are ambiguous.
  const twice = await raw(port,
    `POST /v1/events HTTP/1.1\r\nHost: x\r\nConnection: close\r\nAuthorization: Bearer ${TOKEN}\r\nAuthorization: Bearer ${TOKEN}\r\n` +
    `Content-Type: application/json\r\nIdempotency-Key: ${key(1)}\r\nContent-Length: ${line().length}\r\n\r\n${line()}`);
  assert.match(twice, /^HTTP\/1\.1 401 /);
  assertNothingStored(collector);

  // The scheme is case-insensitive (RFC 9110), the token is not.
  assertAck(await post(url, line(), { Authorization: `bearer ${TOKEN}` }), 201, key(1));
}));

test("authentication is decided before the body arrives", () => withCollector({}, async ({ url }) => {
  // The body is never sent, so an answer proves nobody waited for it.
  const res = await send(url, { headers: { Authorization: "Bearer wrong", "Content-Length": "100" }, body: req => req.flushHeaders() });
  assertRefused(res, 401, "unauthorized");
}));

// --- Headers, size and body ----------------------------------------------------------

describe("request validation", () => {
  test("Content-Type must be JSON in UTF-8", () => withCollector({}, async collector => {
    const { url } = collector;
    for (const type of [
      undefined, "text/plain", "application/jsonp", "application/x-ndjson", "application/json; charset=latin1",
      "application/json; charset=utf-8; x=1", "application/json; x=1", 'application/json; charset="utf-8', "application/json, text/plain",
    ]) assertRefused(await post(url, line(), { "Content-Type": type }), 415, "unsupported_media_type");
    assertNothingStored(collector);

    const accepted = ["application/json", "APPLICATION/JSON", "application/json; charset=utf-8", 'application/json;charset="UTF-8"', "application/json ; Charset = utf-8 "];
    for (const [i, type] of accepted.entries()) {
      assertAck(await post(url, line(), { "Content-Type": type, "Idempotency-Key": key(i) }), 201, key(i));
    }
  }));

  test("only identity Content-Encoding is accepted", () => withCollector({}, async collector => {
    for (const encoding of ["gzip", "br", "identity, gzip"]) {
      assertRefused(await post(collector.url, line(), { "Content-Encoding": encoding }), 415, "unsupported_content_encoding");
    }
    assertNothingStored(collector);
    assertAck(await post(collector.url, line(), { "Content-Encoding": "Identity" }), 201, key(1));
  }));

  test("Idempotency-Key must be one valid key", () => withCollector({}, async collector => {
    for (const bad of [undefined, "", "short", "has space1", "a".repeat(129), "key/with/slash", [key(1), key(2)]]) {
      assertRefused(await post(collector.url, line(), { "Idempotency-Key": bad }), 400, "invalid_idempotency_key");
    }
    assertNothingStored(collector);
  }));

  test("a bad Content-Length is a 400 with the same safe headers", () => withCollector({}, async collector => {
    for (const length of ["canary", "-1", "1.5", "0x10"]) {
      const text = await raw(collector.port, `POST /v1/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: ${length}\r\n\r\n`);
      assert.match(text, /^HTTP\/1\.1 400 Bad Request\r\n/, length);
      assert.match(text, /\r\nCache-Control: no-store\r\n/);
      assert.match(text, /\r\nX-Content-Type-Options: nosniff\r\n/);
      assert.ok(text.endsWith('\r\n\r\n{"ok":false,"error":"invalid_content_length"}'), text);
      assert.doesNotMatch(text, /canary|idempotency/i);
    }
    const garbage = await raw(collector.port, "canary garbage\r\n\r\n");
    assert.ok(garbage.startsWith("HTTP/1.1 400 ") && garbage.endsWith('{"ok":false,"error":"bad_request"}'), garbage);
    assertNothingStored(collector);
  }));

  test("a declared oversized body is refused before it is sent", () => withCollector({}, async collector => {
    for (const length of ["4097", "999999999999"]) {
      const res = await send(collector.url, { headers: { "Content-Length": length }, body: req => req.flushHeaders() });
      assertRefused(res, 413, "payload_too_large");
      assert.equal(res.headers.connection, "close");
    }
    assertNothingStored(collector);
  }));

  test("an oversized streamed body is refused as soon as it passes the limit", () => withCollector({ maxBodyBytes: 1000 }, async collector => {
    // The request is never ended, so an answer proves the collector stopped at the limit.
    const res = await send(collector.url, { body: req => { req.write("x".repeat(600)); req.write("x".repeat(600)); } });
    assertRefused(res, 413, "payload_too_large");
    assert.equal(res.headers.connection, "close");
    assertNothingStored(collector);
  }));

  test("a body of exactly the limit is accepted, declared or streamed", () => withCollector({ maxBodyBytes: line().length }, async ({ url }) => {
    assertAck(await post(url, line(), { "Content-Length": String(line().length) }), 201, key(1));
    const streamed = await send(url, {
      headers: { "Idempotency-Key": key(2) },
      body: req => { req.write(line().slice(0, 10)); req.end(line().slice(10)); },
    });
    assertAck(streamed, 201, key(2));
    const padded = await post(url, `${line()} `, { "Idempotency-Key": key(3) });
    assertRefused(padded, 413, "payload_too_large");
  }));

  test("a body that stalls times out", () => withCollector({ requestTimeoutMs: 50 }, async collector => {
    const res = await send(collector.url, { headers: { "Content-Length": "100" }, body: req => req.write("{") });
    assertRefused(res, 408, "request_timeout");
    assert.equal(res.headers.connection, "close");
    assertNothingStored(collector);
  }));

  test("a client that leaves mid-body stores nothing and harms nothing", async () => {
    const aborted = deferred();
    await withCollector({ onLog: entry => { if (entry.outcome === "aborted") aborted.resolve(entry); } }, async collector => {
      const socket = connect(collector.port, "127.0.0.1");
      const head = Object.entries({ Host: "x", ...POST_HEADERS, "Content-Length": line().length }).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      socket.write(`POST /v1/events HTTP/1.1\r\n${head}\r\n${line().slice(0, 50)}`);
      await new Promise(resolve => { collector.server.once("request", resolve); });
      socket.destroy();
      const { status, error, route } = await aborted.promise;
      assert.deepEqual([status, error, route], [null, null, "ingest"]);
      assertNothingStored(collector);
      assertAck(await postEvent(collector.url, 1), 201, key(1));
    });
  });

  test("the body must be strict UTF-8 JSON", () => withCollector({}, async collector => {
    const invalidUtf8 = Buffer.from(line());
    invalidUtf8[invalidUtf8.indexOf("pricing")] = 0xff;
    for (const body of [invalidUtf8, "", "{", "canary", `${line()}\n${line()}`, `${line()},`, Buffer.from(line(), "utf16le")]) {
      assertRefused(await post(collector.url, body), 400, "invalid_json");
    }
    assertNothingStored(collector);
  }));

  test("only events that satisfy the contract are stored, and refusals name a fixed code", () => withCollector({}, async collector => {
    const cases = [
      [{ ...event(), ip: "canary" }, "invalid_keys"],
      [{ event: event() }, "invalid_keys"],
      [[event()], "not_plain_object"],
      [null, "not_plain_object"],
      ["canary", "not_plain_object"],
      [{ ...event(), schema: "canary" }, "invalid_schema"],
      [{ ...event(), ts: "2026-02-30T00:00:00Z" }, "invalid_ts"],
      [{ ...event(), environment: "canary" }, "invalid_environment"],
      [{ ...event(), adapter: "canary" }, "invalid_adapter"],
      [{ ...event(), page: "https://canary.example/pricing" }, "invalid_page"],
      [{ ...event(), page: "/pricing?canary=1" }, "invalid_page"],
      [{ ...event(), reader: "canary" }, "invalid_reader"],
      [{ ...event(), result: "canary" }, "invalid_result"],
      [{ ...event(), reason: "canary" }, "invalid_reason"],
      [{ ...event(), reason: "no_change" }, "invalid_reason"],
      [{ ...event(), result: "error", reason: "upstream_5xx" }, "invalid_html_bytes_before"],
      [{ ...event(), htmlBytesAfter: -1 }, "invalid_html_bytes_after"],
    ];
    for (const [body, reason] of cases) {
      const res = await post(collector.url, JSON.stringify(body));
      assertRefused(res, 400, "invalid_event", { reason });
      assert.doesNotMatch(res.text, /canary/);
    }
    // JSON.parse makes __proto__ an own key, so it is one key too many.
    const proto = await post(collector.url, line().replace("{", '{"__proto__":{"x":"canary"},'));
    assertRefused(proto, 400, "invalid_event", { reason: "invalid_keys" });
    assertNothingStored(collector);
  }));
});

// --- Durability -----------------------------------------------------------------------

describe("durable commit before the ACK", () => {
  test("201 is sent only after both files are written and synced", async () => {
    const gates = { journal: deferred(), events: deferred() };
    const reached = { journal: deferred(), events: deferred() };
    const waitAt = name => () => { reached[name].resolve(); return gates[name].promise; };
    const { syncs, fsOps } = instrumentedFs({ journal: waitAt("journal"), events: waitAt("events") });
    await withCollector({ fsOps }, async ({ url, dataDir }) => {
      let answered = false;
      const response = postEvent(url, 1).then(res => { answered = true; return res; });

      await reached.journal.promise;
      assert.equal(read(journalOf(dataDir)), `${record(key(1))}\n`);
      assert.equal(read(eventsOf(dataDir)), "", "events.jsonl waits for the journal sync");
      // The health check is a full round trip on the same loop: an early ACK would have arrived by now.
      await send(url.replace("/v1/events", "/healthz"), { method: "GET", defaults: {} });
      assert.equal(answered, false);

      gates.journal.resolve();
      await reached.events.promise;
      assert.deepEqual(syncs, ["journal"]);
      assert.equal(read(eventsOf(dataDir)), `${line()}\n`);
      await send(url.replace("/v1/events", "/healthz"), { method: "GET", defaults: {} });
      assert.equal(answered, false);

      gates.events.resolve();
      assertAck(await response, 201, key(1));
      assert.deepEqual(syncs, ["journal", "events"]);
    });
  });

  test("a journal sync failure is a 503 that stores nothing, and a retry stores it once", async () => {
    const { fsOps } = instrumentedFs({ journal: failing(1) });
    await withCollector({ fsOps }, async collector => {
      const res = await postEvent(collector.url, 1);
      assertRefused(res, 503, "storage_unavailable");
      assert.doesNotMatch(res.text, /EIO|canary/);
      assertNothingStored(collector);
      assertAck(await postEvent(collector.url, 1), 201, key(1));
    });
  });

  for (const file of ["journal", "events"]) {
    test(`createHttpSink recovers from one ${file} sync failure with one line in each file`, async () => {
      const { fsOps } = instrumentedFs({ [file]: failing(1) });
      await withCollector({ fsOps }, async ({ url, dataDir, logs }) => {
        const result = await sinkTo(url)(event());
        assert.deepEqual(outcome(result), { ok: true, reason: "ack", status: 201, attempts: 2, retryable: false });
        assert.deepEqual(logs.map(entry => entry.status), [503, 201]);
        assert.deepEqual(linesOf(journalOf(dataDir)), [record(result.idempotencyKey)]);
        assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
      });
    });
  }

  test("an event stuck between the files is not acknowledged, and is projected first and in order later", async () => {
    const { fsOps } = instrumentedFs({ events: failing(1) });
    await withCollector({ fsOps }, async ({ url, dataDir }) => {
      assertRefused(await postEvent(url, 1, { page: "/a" }), 503, "storage_unavailable");
      assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1), { page: "/a" })]);
      assert.equal(read(eventsOf(dataDir)), "");

      assertAck(await postEvent(url, 2, { page: "/b" }), 201, key(2));
      assert.deepEqual(linesOf(eventsOf(dataDir)), [line({ page: "/a" }), line({ page: "/b" })]);
      assertAck(await postEvent(url, 1, { page: "/a" }), 200, key(1));
      assert.equal(linesOf(journalOf(dataDir)).length, 2);
    });
  });

  test("a different event under a key stuck between the files is a conflict", async () => {
    const { fsOps } = instrumentedFs({ events: failing(1) });
    await withCollector({ fsOps }, async ({ url, dataDir }) => {
      assertRefused(await postEvent(url, 1, { page: "/a" }), 503, "storage_unavailable");
      assertRefused(await postEvent(url, 1, { page: "/b" }), 409, "idempotency_conflict");
      assert.equal(read(eventsOf(dataDir)), "", "refused without touching the disk");

      assertAck(await postEvent(url, 1, { page: "/a" }), 201, key(1));
      assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1), { page: "/a" })]);
      assert.deepEqual(linesOf(eventsOf(dataDir)), [line({ page: "/a" })]);
    });
  });

  /** Key 1 is journaled with page /a but not projected, and the next events.jsonl sync waits for `gate`. */
  async function withStuckEvent(t, fn) {
    const [gate, reached] = [deferred(), deferred()];
    t.after(gate.resolve); // Lets everything finish if a test times out at the gate.
    let onSync = failing(1);
    const { fsOps } = instrumentedFs({ events: () => onSync() });
    await withCollector({ fsOps }, async collector => {
      assertRefused(await postEvent(collector.url, 1, { page: "/a" }), 503, "storage_unavailable");
      assert.deepEqual(linesOf(journalOf(collector.dataDir)), [record(key(1), { page: "/a" })]);
      assert.equal(read(eventsOf(collector.dataDir)), "");
      onSync = () => { reached.resolve(); return gate.promise; };
      await fn({ ...collector, gate, reached });
    });
  }

  /** Send key 1 with page /a. Resolves once commit() has it, with the response still pending. */
  async function startRetry({ url, server }) {
    const received = new Promise(resolve => { server.once("request", req => req.once("end", resolve)); });
    const response = postEvent(url, 1, { page: "/a" });
    await received;
    await immediate(); // The handler reaches commit() in the microtasks after "end".
    return { response };
  }

  test("a conflicting event cannot take a stuck key from the retries of the journaled one", { timeout: 10_000 }, t => withStuckEvent(t, async collector => {
    const { url, dataDir, gate, reached } = collector;
    // Answered while the gate is shut, so it neither waits for the disk nor leads the key.
    assertRefused(await postEvent(url, 1, { page: "/b" }), 409, "idempotency_conflict");
    const repair = await startRetry(collector);
    await reached.promise;
    assertRefused(await postEvent(url, 1, { page: "/b" }), 409, "idempotency_conflict");
    const follower = await startRetry(collector);
    gate.resolve();
    assertAck(await repair.response, 201, key(1));
    assertAck(await follower.response, 200, key(1));
    assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1), { page: "/a" })]);
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line({ page: "/a" })]);
  }));

  test("the same holds while another key's commit is projecting the stuck event", { timeout: 10_000 }, t => withStuckEvent(t, async collector => {
    const { url, dataDir, gate, reached } = collector;
    const other = postEvent(url, 2, { page: "/c" });
    await reached.promise;
    assertRefused(await postEvent(url, 1, { page: "/b" }), 409, "idempotency_conflict");
    const retry = await startRetry(collector);
    gate.resolve();
    assertAck(await other, 201, key(2));
    assertAck(await retry.response, 200, key(1));
    assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1), { page: "/a" }), record(key(2), { page: "/c" })]);
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line({ page: "/a" }), line({ page: "/c" })]);
  }));

  test("restarting while an event is stuck between the files restores it once", async () => {
    const dataDir = freshPath();
    const { fsOps } = instrumentedFs({ events: failing(Infinity) });
    await withCollector({ dataDir, fsOps }, async ({ url }) => {
      assertRefused(await postEvent(url, 1), 503, "storage_unavailable");
    });
    await withCollector({ dataDir }, async ({ url, recovery }) => {
      assert.equal(recovery.events, 1);
      assertAck(await postEvent(url, 1), 200, key(1));
      assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1))]);
      assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
    });
  });

  test("a short write and a failed rollback leave no stray bytes behind", async () => {
    for (const file of ["Journal", "Events"]) {
      const { fsOps } = instrumentedFs();
      let writes = 0;
      fsOps[`write${file}`] = async (handle, bytes, position) => {
        const torn = ++writes === 1;
        await handle.write(bytes, 0, torn ? 40 : bytes.byteLength, position);
        if (!torn) return;
        handle.truncate = async () => { delete handle.truncate; throw new Error("EIO"); }; // The rollback fails once.
        throw new Error("ENOSPC");
      };
      await withCollector({ fsOps }, async ({ url, dataDir }) => {
        assertRefused(await postEvent(url, 1), 503, "storage_unavailable");
        assertAck(await postEvent(url, 1), 201, key(1));
        assert.equal(read(journalOf(dataDir)), `${record(key(1))}\n`);
        assert.equal(read(eventsOf(dataDir)), `${line()}\n`);
      });
    }
  });

  test("a store that is not open confirms nothing", async () => {
    const store = createCollectorStore({ dataDir: freshPath() });
    await assert.rejects(store.commit(key(1), line()), failsWith("storage_error"));
    await store.open();
    const queued = store.commit(key(1), line());
    await store.close();
    assert.deepEqual(await queued, { status: "created" }, "close() finishes queued commits");
    await assert.rejects(store.commit(key(2), line()), failsWith("storage_error"));
  });
});

describe("malformed bytes on a socket with an unanswered request", () => {
  const POST = `POST /v1/events HTTP/1.1\r\nHost: x\r\n${
    Object.entries({ ...POST_HEADERS, "Content-Length": line().length }).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n${line()}`;

  /**
   * Send `head` and one POST on one socket, then garbage while the POST's journal
   * sync is held. Resolves to everything the socket received.
   */
  async function interrupt(t, head, expectedRequests) {
    const [gate, reached] = [deferred(), deferred()];
    t.after(gate.resolve); // Lets everything finish if a test times out at the gate.
    const { fsOps } = instrumentedFs({ journal: () => { reached.resolve(); return gate.promise; } });
    return withCollector({ fsOps }, async ({ url, port, server, dataDir, logs }) => {
      const closed = []; // Every request's close, and every response's except the held POST's.
      server.on("request", (req, res) => {
        closed.push(new Promise(resolve => { req.once("close", resolve); }));
        if (req.method === "GET") closed.push(new Promise(resolve => { res.once("close", resolve); }));
      });
      const parserFailed = new Promise(resolve => { server.once("clientError", resolve); });
      const socket = connect(port, "127.0.0.1");
      let received = "";
      socket.on("data", chunk => { received += chunk; });
      socket.on("error", () => {}); // A reset is as good as a close.
      const socketClosed = new Promise(resolve => { socket.once("close", resolve); });

      socket.write(head + POST);
      await reached.promise;
      await Promise.all(closed);
      assert.equal(closed.length, expectedRequests);
      socket.write("canary garbage\r\n\r\n");
      await parserFailed;
      await socketClosed;
      assert.equal(read(eventsOf(dataDir)), "", "the POST is still being stored");

      gate.resolve();
      assertAck(await postEvent(url, 1), 200, key(1));
      assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1))]);
      assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
      assert.deepEqual(logs.filter(entry => entry.route === "ingest").map(entry => entry.outcome), ["created", "duplicate"]);
      return received;
    });
  }

  test("a fully received POST gets no stray 400, and its event is stored", { timeout: 10_000 }, async t => {
    assert.equal(await interrupt(t, "", 1), "");
  });

  test("an answered request before it on the socket does not end its protection", { timeout: 10_000 }, async t => {
    const received = await interrupt(t, "GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n", 3);
    assert.match(received, /^HTTP\/1\.1 200 OK\r\n/);
    assert.ok(received.endsWith('\r\n\r\n{"ok":true}'), received);
    assert.equal(received.match(/HTTP\/1\.1/g).length, 1);
  });

  test("once every request is answered, the socket gets the 400 again", { timeout: 10_000 }, () => withCollector({}, async ({ port, server }) => {
    const idle = new Promise(resolve => { server.once("request", (req, res) => res.once("close", () => req.destroyed ? resolve() : req.once("close", resolve))); });
    const socket = connect(port, "127.0.0.1");
    let received = "";
    socket.on("data", chunk => { received += chunk; });
    const socketClosed = new Promise(resolve => { socket.once("close", resolve); });
    socket.write("GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n");
    await idle;
    socket.write("canary garbage\r\n\r\n");
    await socketClosed;
    assert.deepEqual(received.match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 200", "HTTP/1.1 400"]);
  }));

  test("a request refused before its body arrives gets one response, also when the body never comes", () => withCollector({ requestTimeoutMs: 50 }, async ({ port }) => {
    const received = await raw(port, "POST /v1/events HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\n");
    assert.deepEqual(received.match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 401"]);
  }));
});

test("a lost ACK is retried with the same key, confirmed as a duplicate and stored once", () => withCollector({}, async ({ url, dataDir }) => {
  const proxy = await startProxy(url, ["lose-ack", "forward"]);
  try {
    const result = await sinkTo(proxy.url)(event());
    assert.deepEqual(outcome(result), { ok: true, reason: "ack", status: 200, attempts: 2, retryable: false });
    const [first, second] = proxy.seen;
    assertAck(first.upstream, 201, result.idempotencyKey);
    assertAck(second.upstream, 200, result.idempotencyKey);
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
    assert.deepEqual(linesOf(journalOf(dataDir)), [record(result.idempotencyKey)]);
  } finally {
    await proxy.close();
  }
}));

test("the README's durable queue survives an outage, a worker crash before its ACK and a restart, and counts each item once", async () => {
  // Two identical visits, so only the keys tell them apart.
  const queue = [event(), event()].map(e => JSON.stringify({ idempotencyKey: randomUUID(), event: e }));
  const enqueued = [...queue];
  const keys = queue.map(item => JSON.parse(item).idempotencyKey);
  assert.notEqual(keys[0], keys[1]);
  for (const item of queue) {
    assert.equal(serializeEvent(JSON.parse(item).event), line());
    assert.ok(!item.includes(TOKEN) && !/https?:|127\.0\.0\.1/.test(item), "no collector URL or token on an item");
  }

  /** Deliver the head of the queue as the recipe does. A crash comes after the result and before the queue's ACK. */
  const work = async (sink, { crash = false } = {}) => {
    const item = JSON.parse(queue[0]);
    const result = await sink(item.event, { idempotencyKey: item.idempotencyKey });
    assert.equal(result.idempotencyKey, item.idempotencyKey);
    if (result.ok && !crash) queue.shift();
    return outcome(result);
  };
  // Each worker gets a new sink that reads its settings at runtime.
  const workerSink = collector => sinkTo(() => collector.url, { token: () => TOKEN });
  const ack = status => ({ ok: true, reason: "ack", status, attempts: 1, retryable: false });

  const dataDir = freshPath();
  const stopped = await startCollector({ dataDir });
  await stopped.close();
  assert.deepEqual(await work(workerSink(stopped)), { ok: false, reason: "network_error", status: null, attempts: 3, retryable: true });
  assert.deepEqual(queue, enqueued, "kept for redelivery, with the same key");
  assertNothingStored({ dataDir });

  await withCollector({ dataDir }, async collector => {
    assert.deepEqual(await work(workerSink(collector), { crash: true }), ack(201));
    assert.deepEqual(queue, enqueued, "stored, but never acknowledged to the queue");
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
  });

  await withCollector({ dataDir }, async collector => {
    const sink = workerSink(collector);
    // The sink accepts a 200 only when the collector echoes the item's key.
    assert.deepEqual(await work(sink), ack(200));
    assert.deepEqual(queue, [enqueued[1]]);
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line()], "the redelivery added no line");

    assert.deepEqual(await work(sink), ack(201));
    assert.deepEqual(queue, []);
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line(), line()]);
    assert.deepEqual(linesOf(journalOf(dataDir)), keys.map(k => record(k)));

    const [stdout, stderr] = [capture(), capture()];
    assert.equal(await runReport([collector.eventsPath, "--json"], { stdout, stderr }), 0);
    const { validEvents, countedEvents, invalidLines } = JSON.parse(stdout.text).input;
    assert.deepEqual({ validEvents, countedEvents, invalidLines }, { validEvents: 2, countedEvents: 2, invalidLines: 0 });
  });
});

// --- Deduplication -----------------------------------------------------------------------

describe("deduplication", () => {
  /** Send `n` identical requests that all wait behind one held journal sync. */
  async function overlap(n, afterHold) {
    const gate = deferred();
    const { syncs, fsOps } = instrumentedFs({ journal: async () => { await gate.promise; afterHold?.(); } });
    const collector = await startCollector({ fsOps });
    try {
      let received = 0;
      const allReceived = deferred();
      collector.server.on("request", req => req.on("end", () => { if (++received === n) allReceived.resolve(); }));
      const responses = Array.from({ length: n }, () => postEvent(collector.url, 1));
      await allReceived.promise;
      await immediate(); // The handlers reach commit() in the microtasks after "end".
      gate.resolve();
      return { responses: await Promise.all(responses), syncs, dataDir: collector.dataDir };
    } finally {
      gate.resolve();
      await collector.close();
    }
  }

  test("6 overlapping retries give one 201, five 200s and one line", async () => {
    const { responses, syncs, dataDir } = await overlap(6);
    assert.deepEqual(responses.map(res => res.status).sort(), [200, 200, 200, 200, 200, 201]);
    for (const res of responses) assertAck(res, res.status, key(1));
    assert.deepEqual(syncs, ["journal", "events"], "only the leader touched the disk");
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
    assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1))]);
  });

  test("when the leader's sync fails, every overlapping retry fails with it", async () => {
    // Only the leader's sync fails. A follower that went to disk alone would succeed and show up as a 201.
    const { responses, dataDir } = await overlap(6, failing(1));
    for (const res of responses) assertRefused(res, 503, "storage_unavailable");
    assertNothingStored({ dataDir });
  });

  test("overlapping commits with different events for one key conflict, and different keys all land", async () => {
    const dataDir = freshPath();
    const store = createCollectorStore({ dataDir });
    await store.open();
    const statuses = await Promise.all([
      store.commit(key(1), line({ page: "/a" })),
      store.commit(key(1), line({ page: "/b" })),
      store.commit(key(2), line({ page: "/c" })),
      store.commit(key(1), line({ page: "/a" })),
      store.commit(key(3), line({ page: "/d" })),
    ]);
    await store.close();
    assert.deepEqual(statuses.map(s => s.status), ["created", "conflict", "created", "duplicate", "created"]);
    assert.deepEqual(linesOf(eventsOf(dataDir)), ["/a", "/c", "/d"].map(page => line({ page })));
  });

  test("a key reused for a different event is a 409 and changes nothing", () => withCollector({}, async ({ url, dataDir }) => {
    assertAck(await postEvent(url, 1), 201, key(1));
    assertRefused(await postEvent(url, 1, { page: "/other" }), 409, "idempotency_conflict");
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
    assert.deepEqual(linesOf(journalOf(dataDir)), [record(key(1))]);
  }));

  test("deduplication survives a restart", async () => {
    const dataDir = freshPath();
    await withCollector({ dataDir }, async ({ url }) => assertAck(await postEvent(url, 1), 201, key(1)));
    await withCollector({ dataDir }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { events: 1, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 });
      assertAck(await postEvent(url, 1), 200, key(1));
      assertRefused(await postEvent(url, 1, { page: "/other" }), 409, "idempotency_conflict");
      assertAck(await postEvent(url, 2), 201, key(2));
      assert.deepEqual(linesOf(eventsOf(dataDir)), [line(), line()]);
    });
  });

  test("two identical events in the same second are two events", () => withCollector({}, async ({ url, dataDir }) => {
    const sink = sinkTo(url);
    const results = await Promise.all([sink(event()), sink(event())]);
    for (const result of results) {
      assert.deepEqual(outcome(result), { ok: true, reason: "ack", status: 201, attempts: 1, retryable: false });
      assert.ok(isValidIdempotencyKey(result.idempotencyKey));
    }
    assert.notEqual(results[0].idempotencyKey, results[1].idempotencyKey);
    assert.deepEqual(linesOf(eventsOf(dataDir)), [line(), line()]);
  }));
});

// --- Custom store ---------------------------------------------------------------------------

describe("custom store", () => {
  /** A store whose commit() is `answer`, with every call recorded. */
  function fakeStore(answer = () => ({ status: "created" }), rest = {}) {
    const calls = [];
    return { calls, store: { commit: async (...args) => { calls.push(args); return answer(...args); }, ...rest } };
  }

  async function withStore(store, fn) {
    const logs = [];
    const collector = createCollectorServer({ token: TOKEN, port: 0, store, onLog: entry => logs.push(entry) });
    const listening = await collector.listen();
    try {
      return await fn({ ...collector, ...listening, logs });
    } finally {
      await collector.close();
    }
  }

  test("created, duplicate and conflict map to 201, 200 and 409", async () => {
    let status;
    await withStore(fakeStore(() => ({ status })).store, async ({ url, logs }) => {
      status = "created";
      assertAck(await postEvent(url, 1), 201, key(1));
      status = "duplicate";
      assertAck(await postEvent(url, 2), 200, key(2));
      status = "conflict";
      assertRefused(await postEvent(url, 3), 409, "idempotency_conflict");
      assert.deepEqual(logs.map(entry => entry.outcome), ["created", "duplicate", "rejected"]);
    });
  });

  test("any other result is a 503 without a key, also to the real sink", async () => {
    const results = [
      undefined, null, true, "created", 201, {}, [], { ok: true }, { status: undefined }, { status: null }, { status: true }, { status: 201 },
      { status: "" }, { status: "accepted" }, { status: "failed" }, { status: "unknown" }, { status: "Created" }, { status: "created " },
      { status: ["created"] }, { get status() { throw new Error("canary"); } },
    ];
    let result;
    await withStore(fakeStore(() => result).store, async ({ url, logs }) => {
      for (result of results) assertRefused(await postEvent(url, 1), 503, "storage_unavailable");
      assert.ok(logs.every(entry => entry.outcome === "failed" && entry.error === "storage_unavailable"));
      result = { status: "accepted" };
      assert.deepEqual(outcome(await sinkTo(url)(event())), { ok: false, reason: "server_error", status: 503, attempts: 3, retryable: true });
    });
  });

  test("a commit that throws is a 503 that reveals nothing, and the next one works", async () => {
    const error = Object.assign(new Error(`canary https://queue.example/?token=${TOKEN}`), { code: "canary", status: "created" });
    const failures = [
      () => { throw error; }, // synchronous
      async () => { throw error; },
      async () => { throw undefined; },
      async () => { throw new CollectorError("data_dir_locked"); },
    ];
    let commit;
    await withStore({ commit: (...args) => commit(...args) }, async ({ url, logs }) => {
      for (commit of failures) {
        const res = await postEvent(url, 1);
        assertRefused(res, 503, "storage_unavailable");
        assert.doesNotMatch(JSON.stringify(res.headers), /canary|queue/);
      }
      commit = async () => ({ status: "created" });
      assertAck(await postEvent(url, 1), 201, key(1));
      assert.doesNotMatch(JSON.stringify(logs), new RegExp(`canary|queue|pricing|${TOKEN}`));
    });
  });

  test("the ACK waits for commit() to resolve", async () => {
    const [gate, reached] = [deferred(), deferred()];
    await withStore(fakeStore(() => { reached.resolve(); return gate.promise; }).store, async ({ url, origin }) => {
      let answered = false;
      const response = postEvent(url, 1).then(res => { answered = true; return res; });
      await reached.promise;
      await send(`${origin}/healthz`, { method: "GET", defaults: {} });
      assert.equal(answered, false);
      gate.resolve({ status: "created" });
      assertAck(await response, 201, key(1));
    });
  });

  test("commit() gets the key, the canonical line and the event, only after every check", async () => {
    const { calls, store } = fakeStore();
    await withStore(store, async ({ url }) => {
      const refusals = [
        [401, "unauthorized", line(), { Authorization: undefined }],
        [401, "unauthorized", line(), { Authorization: "Bearer wrong" }],
        [415, "unsupported_media_type", line(), { "Content-Type": "text/plain" }],
        [415, "unsupported_content_encoding", line(), { "Content-Encoding": "gzip" }],
        [400, "invalid_idempotency_key", line(), { "Idempotency-Key": undefined }],
        [400, "invalid_idempotency_key", line(), { "Idempotency-Key": "short" }],
        [413, "payload_too_large", line() + " ".repeat(4096)],
        [400, "invalid_json", "{"],
        [400, "invalid_json", Buffer.from([0x22, 0xff, 0x22])],
        [400, "invalid_event", JSON.stringify({ ...event(), ip: "canary" }), {}, { reason: "invalid_keys" }],
      ];
      for (const [status, error, body, headers, extra] of refusals) assertRefused(await post(url, body, headers), status, error, extra);
      assert.deepEqual(calls, []);

      // Sent with other spacing, so this is the serialized line and not the raw body.
      assertAck(await post(url, JSON.stringify(event(), null, 1)), 201, key(1));
      assert.deepEqual(calls, [[key(1), line(), event()]]);
    });
  });

  test("commit(), open() and close() keep their `this`", async () => {
    class Store {
      #calls = [];
      get calls() { return this.#calls; }
      async open() { this.#calls.push("open"); }
      async commit() { this.#calls.push("commit"); return { status: "created" }; }
      async close() { this.#calls.push("close"); }
    }
    const store = new Store();
    await withStore(store, async ({ url }) => assertAck(await postEvent(url, 1), 201, key(1)));
    assert.deepEqual(store.calls, ["open", "commit", "close"]);
  });

  test("open() runs before listening, and close() once, after the requests in progress", async () => {
    const [gate, reached] = [deferred(), deferred()];
    const order = [];
    const recovery = { events: 7 };
    const collector = createCollectorServer({
      token: TOKEN, port: 0, store: {
        journalPath: "j", eventsPath: "e",
        open: async () => { order.push(["open", collector.server.listening]); return recovery; },
        commit: async () => { reached.resolve(); await gate.promise; order.push(["commit"]); return { status: "created" }; },
        close: async () => { order.push(["close", collector.server.listening]); },
      },
    });
    assert.deepEqual([collector.journalPath, collector.eventsPath, order], ["j", "e", []]);
    const listening = await collector.listen();
    assert.equal(listening.recovery, recovery);
    const response = postEvent(listening.url, 1);
    await reached.promise;
    const closed = Promise.all([collector.close(), collector.close()]);
    gate.resolve();
    assertAck(await response, 201, key(1));
    await closed;
    assert.deepEqual(order, [["open", false], ["commit"], ["close", false]]);
  });

  test("open(), close() and the paths are optional", () => withStore(fakeStore().store, ({ journalPath, eventsPath, recovery }) => {
    assert.deepEqual([journalPath, eventsPath], [null, null]);
    assert.deepEqual(recovery, { events: 0, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 });
  }));

  test("a failing open() or close() gives a fixed error, and a failed listen() closes the store", async () => {
    const fail = async () => { throw new Error("canary"); };
    const make = (rest, port = 0) => createCollectorServer({ token: TOKEN, port, store: fakeStore(undefined, rest).store });
    const isFixed = error => failsWith("storage_error")(error) && !/canary/.test(error.stack) && error.cause === undefined;

    const unopened = make({ open: fail });
    await assert.rejects(unopened.listen(), isFixed);
    assert.equal(unopened.server.listening, false);

    const unclosed = make({ close: fail });
    await unclosed.listen();
    await assert.rejects(unclosed.close(), isFixed);
    assert.equal(unclosed.server.listening, false);

    await withStore(fakeStore().store, async ({ port }) => {
      let closes = 0;
      await assert.rejects(make({ close: async () => { closes++; } }, port).listen(), failsWith("listen_failed"));
      assert.equal(closes, 1);
      await assert.rejects(make({ close: fail }, port).listen(), failsWith("listen_failed"));
    });
  });

  test("a bad store, or a store next to a dataDir, is refused", () => {
    const commit = async () => ({ status: "created" });
    const make = options => () => createCollectorServer({ token: TOKEN, ...options });
    for (const store of [
      null, false, "store", 1, commit, {}, [], { commit: "commit" }, { commit, open: true }, { commit, open: null }, { commit, close: {} },
    ]) assert.throws(make({ store }), failsWith("invalid_options"), String(store));

    const dataDir = freshPath();
    assert.throws(make({ store: { commit }, dataDir }), failsWith("invalid_options"));
    assert.throws(make({ store: null, dataDir }), failsWith("invalid_options"), "never falls back to files");
    assert.equal(existsSync(dataDir), false);
    assert.throws(make({}), failsWith("missing_data_dir"));
    assert.throws(make({ store: undefined }), failsWith("missing_data_dir"));
    assert.throws(make({ store: { commit }, token: "" }), failsWith("invalid_token"));
  });
});

test("readTokenFile reads a regular file only, and leaves an oversized one invalid", async () => {
  const dir = freshDir();
  const path = join(dir, "token");
  writeFileSync(path, `${TOKEN}\n`);
  assert.equal(await readTokenFile(path), TOKEN);

  symlinkSync(path, join(dir, "canary-link"));
  for (const bad of [join(dir, "canary-link"), join(dir, "canary-missing"), dir, undefined]) {
    await assert.rejects(readTokenFile(bad), error => failsWith("token_file_error")(error) && !/canary/.test(error.message));
  }

  writeFileSync(path, "a".repeat(100_000));
  const oversized = await readTokenFile(path);
  assert.ok(oversized.length < 5000, "not read in full");
  assert.equal(isValidBearerToken(oversized), false);
});

// --- Outages --------------------------------------------------------------------------------

describe("outages, from a served request to the stored event", () => {
  /** Serve one request with analytics. Resolves with the response, without waiting for its delivery. */
  function serve(sink) {
    const pending = [];
    const analytics = createAnalyticsCollector({ paths: ["/pricing"], adapter: "vercel", onEvent: sink, now: () => Date.UTC(2026, 11, 21, 17, 51, 16) });
    const request = new Request("https://site.example/pricing", { headers: { "User-Agent": "Mozilla/5.0; compatible; Claude-User/1.0" } });
    const tracker = analytics.startRequest(request, { waitUntil: promise => pending.push(promise) });
    assert.notEqual(tracker, null, "the request is counted");
    const response = new Response("<h1>Pricing</h1>", { status: 200 });
    tracker.recordResponse(response, { rewritten: true, htmlBytesBefore: 1000, htmlBytesAfter: 400 });
    return { response, pending };
  }

  async function withProxy(script, fn) {
    await withCollector({}, async collector => {
      const proxy = await startProxy(collector.url, script);
      try {
        await fn(proxy, collector);
      } finally {
        await proxy.close();
      }
    });
  }

  test("the response does not wait for a hanging collector", () => withProxy(["hang"], async (proxy, collector) => {
    const results = [];
    const { response, pending } = serve(sinkTo(proxy.url, { timeoutMs: 100, maxRetries: 0, onResult: r => results.push(r) }));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<h1>Pricing</h1>");
    assert.deepEqual([pending.length, results.length], [1, 0], "served while the delivery is pending");
    await Promise.all(pending);
    assert.deepEqual(results.map(outcome), [{ ok: false, reason: "timeout", status: null, attempts: 1, retryable: true }]);
    assertNothingStored(collector);
  }));

  test("a short outage is ridden out and the event is stored once", () => withProxy(
    ["drop", [503, {}], [429, { "Retry-After": "1" }], "forward"],
    async (proxy, { dataDir }) => {
      const results = [];
      const sink = sinkTo(proxy.url, { maxRetries: 3, random: () => 1, onResult: r => results.push(r) });
      const { response, pending } = serve(sink);
      assert.equal(response.status, 200);
      await Promise.all(pending);
      assert.deepEqual(results.map(outcome), [{ ok: true, reason: "ack", status: 201, attempts: 4, retryable: false }]);
      assert.deepEqual(sink.sleeps, [200, 400, 1000], "backoff, backoff, then Retry-After");
      assert.equal(new Set(proxy.seen.map(attempt => attempt.key)).size, 1);
      assert.deepEqual(linesOf(eventsOf(dataDir)), [line()]);
    },
  ));

  test("an outage past the budget loses the event with a sanitized diagnostic, and nothing else", async () => {
    const cases = [
      [["drop"], { ok: false, reason: "network_error", status: null, attempts: 3, retryable: true }],
      [[[503, {}]], { ok: false, reason: "server_error", status: 503, attempts: 3, retryable: true }],
      [[[503, { "Retry-After": "3600" }]], { ok: false, reason: "retry_after_exceeds_budget", status: 503, attempts: 1, retryable: true }],
    ];
    for (const [script, expected] of cases) {
      await withProxy(script, async (proxy, collector) => {
        const results = [];
        const { response, pending } = serve(sinkTo(proxy.url, { onError: r => results.push(r) }));
        assert.equal(response.status, 200);
        await Promise.all(pending);
        assert.deepEqual(results.map(outcome), [expected]);
        assert.doesNotMatch(JSON.stringify(results), new RegExp(`${TOKEN}|127\\.0\\.0\\.1|pricing`));
        assertNothingStored(collector);
      });
    }
  });

  test("a stopped collector is a refused connection, and the response is unaffected", async () => {
    const { url, close } = await startCollector();
    await close();
    const results = [];
    const { response, pending } = serve(sinkTo(url, { onError: r => results.push(r) }));
    assert.equal(response.status, 200);
    await Promise.all(pending);
    assert.deepEqual(results.map(outcome), [{ ok: false, reason: "network_error", status: null, attempts: 3, retryable: true }]);
  });
});

// --- Recovery ----------------------------------------------------------------------------------

describe("startup recovery", () => {
  const PAGES = ["/a", "/b", "/c"];
  const JOURNAL = PAGES.map((page, i) => `${record(key(i), { page })}\n`);
  const EVENTS = PAGES.map(page => `${line({ page })}\n`);

  function seed(journal, events) {
    const dataDir = freshDir();
    if (journal !== null) writeFileSync(journalOf(dataDir), journal);
    if (events !== null) writeFileSync(eventsOf(dataDir), events);
    return dataDir;
  }

  test("a torn last journal record is dropped, and only that", async () => {
    for (const torn of ['{"k":"key-0000', JOURNAL[2].slice(0, -1), "\u0000\u0000\u0000"]) {
      const dataDir = seed(JOURNAL[0] + JOURNAL[1] + torn, EVENTS[0] + EVENTS[1]);
      await withCollector({ dataDir }, async ({ url, recovery }) => {
        assert.deepEqual(recovery, { events: 2, journalTruncatedBytes: Buffer.byteLength(torn), eventsTruncatedBytes: 0, eventsReplayed: 0 });
        assert.equal(read(journalOf(dataDir)), JOURNAL[0] + JOURNAL[1]);
        assertAck(await postEvent(url, 0, { page: "/a" }), 200, key(0));
        assertAck(await postEvent(url, 1, { page: "/b" }), 200, key(1));
        assertAck(await postEvent(url, 2, { page: "/c" }), 201, key(2));
      });
      assert.equal(read(journalOf(dataDir)), JOURNAL.join(""));
      assert.equal(read(eventsOf(dataDir)), EVENTS.join(""));
    }
  });

  test("events missing from events.jsonl are restored from the journal in order", async () => {
    const cases = [
      [EVENTS[0] + EVENTS[1].slice(0, 30), 30, 2],
      [EVENTS[0] + EVENTS[1].slice(0, -1), EVENTS[1].length - 1, 2],
      [EVENTS[0], 0, 2],
      ["", 0, 3],
      [null, 0, 3],
    ];
    for (const [events, eventsTruncatedBytes, eventsReplayed] of cases) {
      const dataDir = seed(JOURNAL.join(""), events);
      await withCollector({ dataDir }, async ({ url, recovery }) => {
        assert.deepEqual(recovery, { events: 3, journalTruncatedBytes: 0, eventsTruncatedBytes, eventsReplayed });
        assert.equal(read(eventsOf(dataDir)), EVENTS.join(""));
        assertAck(await postEvent(url, 2, { page: "/c" }), 200, key(2));
        assertAck(await postEvent(url, 9), 201, key(9));
      });
      assert.equal(read(eventsOf(dataDir)), `${EVENTS.join("")}${line()}\n`);
      assert.equal(read(journalOf(dataDir)), `${JOURNAL.join("")}${record(key(9))}\n`);
    }
  });

  test("a repeated identical journal record counts once", async () => {
    const dataDir = seed(JOURNAL[0] + JOURNAL[0] + JOURNAL[1], null);
    await withCollector({ dataDir }, ({ recovery }) => assert.equal(recovery.events, 2));
    assert.equal(read(eventsOf(dataDir)), EVENTS[0] + EVENTS[1]);
  });

  async function assertFailsClosed(journal, events, code) {
    const dataDir = seed(journal, events);
    const before = [journalOf(dataDir), eventsOf(dataDir)].map(path => (existsSync(path) ? readFileSync(path) : null));
    await assert.rejects(createCollectorServer({ dataDir, token: TOKEN, port: 0 }).listen(), failsWith(code));
    const { code: exitCode, stderr } = await cli(["--data-dir", dataDir, "--port", "0"], { MARQUE_COLLECTOR_TOKEN: TOKEN });
    assert.equal(exitCode, 4);
    assert.match(stderr, new RegExp(code));
    assert.ok(!stderr.includes("canary") && !stderr.includes(dataDir));
    assert.deepEqual([journalOf(dataDir), eventsOf(dataDir)].map(path => (existsSync(path) ? readFileSync(path) : null)), before);
  }

  test("any other journal damage stops startup and leaves both files untouched", async () => {
    const invalidUtf8 = Buffer.from(JOURNAL[1]);
    invalidUtf8[invalidUtf8.indexOf("/b")] = 0xff;
    const damaged = [
      "canary\n",
      "\n",
      invalidUtf8,
      "null\n",
      `{"k":"${key(1)}"}\n`,
      `{"k":"short","e":${line()}}\n`,
      `{"k":"${key(1)}","e":${line()},"x":"canary"}\n`,
      `{"k":"${key(1)}","e":${line().replace("/pricing", "/a?canary")}}\n`,
      record(key(0), { page: "/canary" }) + "\n", // the first record's key with another event
      JOURNAL[1].slice(0, 40) + JOURNAL[2], // two records run together
    ];
    for (const bad of damaged) {
      // First, in the middle, and last: a newline means it is not a torn write.
      for (const parts of [[bad, JOURNAL[0]], [JOURNAL[0], bad, JOURNAL[2]], [JOURNAL[0], bad]]) {
        await assertFailsClosed(Buffer.concat(parts.map(part => Buffer.from(part))), EVENTS[0], "corrupt_journal");
      }
    }
    await assertFailsClosed(`canary\n${JOURNAL[0]}{"torn`, `${EVENTS[0]}{"torn`, "corrupt_journal");
  });

  test("events.jsonl that differs from the journal stops startup and leaves both files untouched", async () => {
    const journal = JOURNAL.join("");
    for (const events of [
      `canary\n${EVENTS[1]}`, // damaged first line
      `${EVENTS[0]}canary\n${EVENTS[2]}`, // damaged middle line
      `${EVENTS[0]}${EVENTS[1]}canary\n`, // damaged last line
      `${EVENTS[0]}\n${EVENTS[1]}`, // blank line
      EVENTS[1] + EVENTS[0], // reordered
      EVENTS[0] + EVENTS[2], // one deleted
      EVENTS[0].replace("400", "401") + EVENTS[1], // valid, but not the stored event
      `${EVENTS.join("")}${line()}\n`, // one more than the journal has
      `canary\n${EVENTS[1].slice(0, 30)}`, // damaged and torn
    ]) await assertFailsClosed(journal, events, "corrupt_events");

    // A torn journal is not trimmed either when events.jsonl is damaged.
    await assertFailsClosed(`${JOURNAL[0]}{"torn`, "canary\n", "corrupt_events");
    // Without a journal nothing explains the events, not even an unterminated one.
    await assertFailsClosed(null, EVENTS[0], "corrupt_events");
    await assertFailsClosed(null, "canary, not ours", "corrupt_events");
    await assertFailsClosed("", EVENTS[0], "corrupt_events");
  });

  describe("files from before events had one key order", () => {
    /** The same base event as line(over), with its keys as an older collector kept them. */
    const legacyLine = over => JSON.stringify(Object.fromEntries(Object.entries(event(over)).reverse()));
    const legacyRecord = (n, over) => `{"k":"${key(n)}","e":${legacyLine(over)}}\n`;
    const OLD_JOURNAL = [legacyRecord(0, { page: "/a" }), JOURNAL[1], legacyRecord(2, { page: "/c" })];
    const OLD_EVENTS = [`${legacyLine({ page: "/a" })}\n`, EVENTS[1], `${legacyLine({ page: "/c" })}\n`];

    test("they open unchanged, also when events.jsonl is behind, and keep deduplicating", async () => {
      assert.notEqual(OLD_JOURNAL[0], JOURNAL[0]);
      const cases = [
        [OLD_EVENTS.join(""), 0, 0],
        [OLD_EVENTS[0] + OLD_EVENTS[1], 0, 1],
        [OLD_EVENTS[0].slice(0, 30), 30, 3],
        [null, 0, 3],
      ];
      for (const [events, eventsTruncatedBytes, eventsReplayed] of cases) {
        const dataDir = seed(OLD_JOURNAL.join(""), events);
        await withCollector({ dataDir }, async ({ url, recovery }) => {
          assert.deepEqual(recovery, { events: 3, journalTruncatedBytes: 0, eventsTruncatedBytes, eventsReplayed });
          assert.equal(read(eventsOf(dataDir)), OLD_EVENTS.join(""), "restored in the journal's own bytes");
          for (const [i, page] of PAGES.entries()) {
            assertAck(await postEvent(url, i, { page }), 200, key(i));
            assertAck(await post(url, legacyLine({ page }), { "Idempotency-Key": key(i) }), 200, key(i));
            assertRefused(await postEvent(url, i, { page, htmlBytesAfter: 401 }), 409, "idempotency_conflict");
          }
          assertAck(await post(url, legacyLine(), { "Idempotency-Key": key(9) }), 201, key(9));
        });
        // New lines are canonical, old ones stay as they were, and the mix opens again.
        const [journal, stored] = [`${OLD_JOURNAL.join("")}${record(key(9))}\n`, `${OLD_EVENTS.join("")}${line()}\n`];
        assert.deepEqual([read(journalOf(dataDir)), read(eventsOf(dataDir))], [journal, stored]);
        await withCollector({ dataDir }, ({ recovery }) =>
          assert.deepEqual(recovery, { events: 4, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 }));
        assert.deepEqual([read(journalOf(dataDir)), read(eventsOf(dataDir))], [journal, stored]);
      }
    });

    test("one event under one key in both orders counts once", async () => {
      const dataDir = seed(OLD_JOURNAL[0] + JOURNAL[0], null);
      await withCollector({ dataDir }, ({ recovery }) => assert.equal(recovery.events, 1));
      assert.equal(read(eventsOf(dataDir)), OLD_EVENTS[0]);
    });

    test("only the key order of a base event may differ", async () => {
      const [old] = OLD_JOURNAL;
      const metrics = createEvent({ ...event(), region: "iad1" }).metrics;
      const extended = JSON.stringify({ metrics, ...event() });
      assert.notEqual(serializeEvent(JSON.parse(extended)), null, "valid but for its order");
      for (const bad of [
        old.replace('{"htmlBytesAfter"', '{"ip":"canary","htmlBytesAfter"'),
        old.replace('{"htmlBytesAfter"', '{"htmlBytesAfter":1,"htmlBytesAfter"'), // a repeated key
        old.replace('","', '", "'),
        old.replace("}}\n", "}}\r\n"),
        old.replace('"htmlBytesAfter":400', '"htmlBytesAfter":4e2'),
        old.replace('"/a"', '"\\u002fa"'),
        old.replace('"/a"', '"/a?canary"'),
        `{"e":${legacyLine()},"k":"${key(0)}"}\n`,
        `\ufeff${old}`,
        `{"k":"${key(0)}","e":${extended}}\n`,
      ]) {
        assert.notEqual(bad, old);
        await assertFailsClosed(bad, null, "corrupt_journal");
        await assertFailsClosed(OLD_JOURNAL[2] + bad, OLD_EVENTS[2], "corrupt_journal");
      }
      // events.jsonl still has to match the journal byte for byte.
      await assertFailsClosed(old, EVENTS[0], "corrupt_events");
      await assertFailsClosed(JOURNAL[0], OLD_EVENTS[0], "corrupt_events");
    });
  });

  test("the CLI says what it recovered", async () => {
    const dataDir = seed(JOURNAL.join(""), EVENTS[0]);
    appendFileSync(journalOf(dataDir), "torn-canary");
    const { code, stdout, stderr } = await cli(["--data-dir", dataDir, "--port", "0"], { MARQUE_COLLECTOR_TOKEN: TOKEN });
    assert.equal(code, 0);
    assert.match(stdout, /with 3 stored events/);
    assert.match(stderr, /dropped 11 journal and 0 events bytes, restored 2 events/);
    assert.doesNotMatch(stderr, /canary/);
  });
});

// --- Privacy --------------------------------------------------------------------------------------

test("no secret or request detail reaches a file, a response or a log entry", async () => {
  const token = "canary-token-0123456789";
  const authorization = `Bearer ${token}`;
  await withCollector({ token, fsOps: { ...instrumentedFs({ journal: failing(2) }).fsOps } }, async ({ url, origin, port, dataDir, logs }) => {
    const headers = { Authorization: authorization, "X-Canary": "canary-header", "User-Agent": "canary-agent", Cookie: "canary=1", Referer: "https://canary.example/" };
    const query = `${url}?token=canary-query`;
    const texts = [];
    const expect = async (status, target, options) => {
      const res = await send(target, { ...options, headers: { ...headers, ...options.headers } });
      assert.equal(res.status, status);
      texts.push(JSON.stringify(res.headers), res.text);
    };
    await expect(503, query, { body: line() });
    await expect(201, query, { body: line() });
    await expect(200, query, { body: line() });
    await expect(409, query, { body: line({ page: "/other" }) });
    // Only the parsed event is stored, so a value hidden behind a repeated key is lost.
    await expect(201, query, { body: line().replace("{", '{"page":"/canary-repeated",'), headers: { "Idempotency-Key": key(2) } });
    await expect(401, query, { body: "canary-body", headers: { Authorization: "Bearer canary-wrong" } });
    await expect(415, query, { body: "canary-body", headers: { "Content-Type": "text/canary" } });
    await expect(400, query, { body: "canary-body", headers: { "Idempotency-Key": "canary key" } });
    await expect(400, query, { body: '{"canary-body' });
    await expect(400, query, { body: JSON.stringify({ ...event(), "canary-field": "canary-value" }) });
    await expect(400, query, { body: JSON.stringify({ ...event(), page: "https://canary.example/?canary" }) });
    await expect(413, query, { body: "canary".repeat(1000) });
    await expect(405, query, { method: "GET" });
    await expect(404, `${origin}/canary-path?canary`, { method: "GET" });
    await expect(200, `${origin}/healthz?canary`, { method: "GET" });
    texts.push(await raw(port, "GET /canary HTTP/9.9\r\nX: canary\r\n\r\n"));

    const written = [read(journalOf(dataDir)), read(eventsOf(dataDir)), JSON.stringify(logs), ...texts];
    for (const text of written) assert.doesNotMatch(text, /canary/i);
    assert.equal(linesOf(eventsOf(dataDir)).length, 2);

    assert.equal(logs.length, 16);
    for (const entry of logs) {
      assert.deepEqual(Object.keys(entry), ["method", "route", "status", "outcome", "error", "reason", "durationMs"]);
      assert.ok(["GET", "POST", "OTHER", null].includes(entry.method));
      assert.ok(["ingest", "health", "unknown"].includes(entry.route));
      assert.ok(Number.isSafeInteger(entry.durationMs) && entry.durationMs >= 0);
      assert.doesNotMatch(JSON.stringify(entry), /127\.0\.0\.1|::1|key-0/);
    }
  });
});

test("a logger that throws or rejects changes nothing", async () => {
  for (const onLog of [() => { throw new Error("log"); }, async () => { throw new Error("log"); }]) {
    await withCollector({ onLog }, async ({ url }) => assertAck(await postEvent(url, 1), 201, key(1)));
  }
});

test("errors carry fixed text, whatever code they are given", () => {
  assert.deepEqual([new CollectorError("canary").code, new CollectorError("canary").message], ["internal_error", "internal error"]);
  assert.equal(new CollectorError("toString").code, "internal_error");
});

// --- The report --------------------------------------------------------------------------------------

test("marque report reads events.jsonl directly, with exact numbers after retries and a restart", async () => {
  const dataDir = freshPath();
  const compact = { htmlBytesBefore: 1000, htmlBytesAfter: 400 };
  let replay;

  await withCollector({ dataDir }, async ({ url }) => {
    const sink = sinkTo(url);
    const delivered = async (over, status = 201, via = sink) => {
      const result = await via(event(over));
      assert.deepEqual([result.ok, result.status], [true, status]);
      return result;
    };
    // Two identical visits in the same second.
    await delivered(compact);
    replay = await delivered(compact);
    await delivered({ page: "/docs", reader: "ChatGPT-User", htmlBytesBefore: 5000, htmlBytesAfter: 1500 });
    await delivered({ result: "original", reason: "no_change", htmlBytesBefore: 300, htmlBytesAfter: 300 });
    await delivered({ result: "error", reason: "upstream_5xx" });
    await delivered({ environment: "test", htmlBytesBefore: 77_777, htmlBytesAfter: 7 });
    await delivered({ environment: "test", result: "original", reason: "not_html", htmlBytesBefore: null, htmlBytesAfter: null });
    // A lost ACK: stored by the first attempt, confirmed by the second.
    const proxy = await startProxy(url, ["lose-ack", "forward"]);
    try {
      await delivered({ page: "/docs", reader: "Perplexity-User", htmlBytesBefore: 2000, htmlBytesAfter: 700 }, 200, sinkTo(proxy.url));
    } finally {
      await proxy.close();
    }
  });

  await withCollector({ dataDir }, async ({ url }) => {
    const again = await sinkTo(url, { generateIdempotencyKey: () => replay.idempotencyKey })(event(compact));
    assert.deepEqual(outcome(again), { ok: true, reason: "ack", status: 200, attempts: 1, retryable: false });

    const file = eventsOf(dataDir);
    const [stdout, stderr] = [capture(), capture()];
    assert.equal(await runReport([file, "--json"], { stdout, stderr }), 0);
    assert.equal(stderr.text, "");
    const child = spawnSync(process.execPath, [CHECK, "report", file, "--json"], { encoding: "utf8" });
    assert.deepEqual([child.status, child.stderr], [0, ""]);

    for (const { input, totals } of [stdout.text, child.stdout].map(text => JSON.parse(text))) {
      assert.deepEqual([input.lines, input.validEvents, input.invalidLines, input.truncated], [8, 8, 0, false]);
      assert.deepEqual([input.countedEvents, input.excludedByEnvironment, input.environments], [6, 2, { production: 6, test: 2 }]);
      assert.deepEqual([totals.compact, totals.original, totals.errors, totals.compactShare], [4, 1, 1, 0.8]);
      assert.deepEqual(totals.bytes, {
        before: 1000 + 1000 + 5000 + 300 + 2000, after: 400 + 400 + 1500 + 300 + 700, saved: 6000, percentSaved: 64.5, measured: 5, unmeasured: 0,
      });
    }
  });
});

// --- The metrics extension ---------------------------------------------------------------------

describe("events with metrics", () => {
  const metrics = (over = {}) => ({
    schema: "marque.metrics.v1", format: "markdown", processingUs: 1834, region: "us-east-1", compression: "br",
    compressedBytesBefore: 420, compressedBytesAfter: 170, ...over,
  });
  const NONE = { format: null, compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
  const reversed = value => (value === null || typeof value !== "object" ? value
    : Object.fromEntries(Object.entries(value).reverse().map(([name, inner]) => [name, reversed(inner)])));
  /** Base and extended events, as an upgraded and a not yet upgraded site send them to one collector. */
  const MIXED = [
    {}, { metrics: metrics() }, { page: "/docs" }, { page: "/docs", metrics: metrics({ format: "html", processingUs: 0, compression: "gzip" }) },
    { result: "original", reason: "query_string", htmlBytesBefore: null, htmlBytesAfter: null, metrics: metrics(NONE) },
    { result: "error", reason: "upstream_5xx", metrics: metrics({ ...NONE, region: null }) },
  ];
  const JOURNAL = MIXED.map((over, i) => `${record(key(i), over)}\n`);
  const EVENTS = MIXED.map(over => `${line(over)}\n`);
  const seed = (journal, events) => {
    const dataDir = freshDir();
    writeFileSync(journalOf(dataDir), journal);
    writeFileSync(eventsOf(dataDir), events);
    return dataDir;
  };

  test("mixed events are stored whole, deduplicated across key order and a restart, and reported", async () => {
    const dataDir = freshPath();
    await withCollector({ dataDir }, async ({ url }) => {
      for (const [i, over] of MIXED.entries()) {
        assertAck(await post(url, JSON.stringify(reversed(event(over))), { "Idempotency-Key": key(i) }), 201, key(i));
      }
    });
    await withCollector({ dataDir }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { events: MIXED.length, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 });
      for (const [i, over] of MIXED.entries()) {
        assertAck(await postEvent(url, i, over), 200, key(i));
        assertAck(await post(url, JSON.stringify({ ...event(over), ...(over.metrics && { metrics: reversed(over.metrics) }) }), { "Idempotency-Key": key(i) }), 200, key(i));
      }
      // The metrics are part of the event that owns the key.
      for (const [i, over] of [[1, { metrics: metrics({ processingUs: 1835 }) }], [1, { metrics: metrics({ region: null }) }], [1, {}], [0, { metrics: metrics() }]]) {
        assertRefused(await postEvent(url, i, over), 409, "idempotency_conflict");
      }
    });
    assert.deepEqual([read(journalOf(dataDir)), read(eventsOf(dataDir))], [JOURNAL.join(""), EVENTS.join("")]);

    const [stdout, stderr] = [capture(), capture()];
    assert.equal(await runReport([eventsOf(dataDir), "--json"], { stdout, stderr }), 0);
    const { input, totals } = JSON.parse(stdout.text);
    assert.deepEqual([input.lines, input.validEvents, input.invalidLines, stderr.text], [MIXED.length, MIXED.length, 0, ""]);
    assert.deepEqual([totals.compact, totals.original, totals.errors], [4, 1, 1]);
    assert.deepEqual([totals.bytes.before, totals.bytes.after], [4000, 1600]);
  });

  test("a crash between or inside mixed lines is recovered without losing metrics", async () => {
    const last = MIXED.length - 1;
    // events.jsonl is behind, with a torn line inside an extended event's metrics.
    const torn = EVENTS[1].slice(0, EVENTS[1].indexOf("processingUs"));
    const behind = seed(JOURNAL.join(""), EVENTS[0] + torn);
    await withCollector({ dataDir: behind }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { events: MIXED.length, journalTruncatedBytes: 0, eventsTruncatedBytes: torn.length, eventsReplayed: last });
      assertAck(await postEvent(url, 1, MIXED[1]), 200, key(1));
    });
    assert.equal(read(eventsOf(behind)), EVENTS.join(""));

    // The journal itself was cut off inside the metrics: that event was never confirmed.
    const cut = JOURNAL[last].slice(0, JOURNAL[last].indexOf("region"));
    const unfinished = seed(JOURNAL.slice(0, last).join("") + cut, EVENTS.slice(0, last).join(""));
    await withCollector({ dataDir: unfinished }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { events: last, journalTruncatedBytes: cut.length, eventsTruncatedBytes: 0, eventsReplayed: 0 });
      assertAck(await postEvent(url, last, MIXED[last]), 201, key(last));
    });
    assert.deepEqual([read(journalOf(unfinished)), read(eventsOf(unfinished))], [JOURNAL.join(""), EVENTS.join("")]);
  });

  test("a journal or events file whose metrics were edited stops startup", async () => {
    const reordered = `{"k":"${key(1)}","e":${JSON.stringify({ ...event(), metrics: reversed(metrics()) })}}\n`;
    const invalid = JOURNAL[1].replace("us-east-1", "canary region");
    const stripped = JOURNAL[1] + JOURNAL[0].replace(key(0), key(1)); // one key, with and without metrics
    for (const [journal, events, code] of [
      [JOURNAL[0] + reordered, EVENTS[0], "corrupt_journal"], [JOURNAL[0] + invalid, EVENTS[0], "corrupt_journal"], [stripped, "", "corrupt_journal"],
      [JOURNAL[1], EVENTS[1].replace("1834", "1835"), "corrupt_events"], [JOURNAL[1], EVENTS[0], "corrupt_events"],
    ]) {
      const dataDir = seed(journal, events);
      await assert.rejects(createCollectorServer({ dataDir, token: TOKEN, port: 0 }).listen(), failsWith(code));
      assert.deepEqual([read(journalOf(dataDir)), read(eventsOf(dataDir))], [journal, events], "nothing was changed");
    }
  });

  test("malformed metrics are a 400 with a fixed code, and nothing is stored without them", () => withCollector({}, async collector => {
    for (const [value, reason] of [
      [null, "invalid_metrics"], ["canary", "invalid_metrics"], [{}, "invalid_metrics_keys"], [metrics({ canary: 1 }), "invalid_metrics_keys"],
      [metrics({ schema: "canary" }), "invalid_metrics_schema"], [metrics({ format: "canary" }), "invalid_format"],
      [metrics({ processingUs: 1.5 }), "invalid_processing_us"], [metrics({ region: "canary region" }), "invalid_region"],
      [metrics({ compression: "canary" }), "invalid_compression"], [metrics({ compressedBytesBefore: null }), "invalid_compressed_bytes_before"],
      [metrics({ compressedBytesAfter: -1 }), "invalid_compressed_bytes_after"],
    ]) {
      const res = await post(collector.url, JSON.stringify({ ...event(), metrics: value }));
      assertRefused(res, 400, "invalid_event", { reason });
      assert.doesNotMatch(res.text, /canary/);
    }
    assert.doesNotMatch(JSON.stringify(collector.logs), /canary/);
    assertNothingStored(collector);
  }));

  test("a custom store gets the line and the event in the same canonical order", async () => {
    const calls = [];
    const store = { commit: async (...args) => { calls.push(args); return { status: "created" }; } };
    const collector = createCollectorServer({ token: TOKEN, port: 0, store });
    const { url } = await collector.listen();
    try {
      for (const [i, over] of MIXED.entries()) {
        assertAck(await post(url, JSON.stringify(reversed(event(over)), null, 1), { "Idempotency-Key": key(i) }), 201, key(i));
      }
    } finally {
      await collector.close();
    }
    assert.deepEqual(calls.map(([k, text, given]) => [k, text, JSON.stringify(given)]), MIXED.map((over, i) => [key(i), line(over), line(over)]));
  });
});

// --- Agents ----------------------------------------------------------------------------------------

describe("events with agents", () => {
  const agent = (over = {}) => ({
    schema: "marque.agent.v1", family: "FirecrawlAgent", kind: "fetcher", verification: "claimed", prefersMarkdown: true, ...over,
  });
  const readerAgent = (over = {}) => agent({ family: "Claude-User", kind: "reader", ...over });
  /** Neither a known family nor a preference for Markdown: only valid in an observation of agents that contradict each other. */
  const NO_SIGNAL = agent({ family: null, kind: "unknown", verification: "unknown", prefersMarkdown: false });
  const metrics = (over = {}) => ({
    schema: "marque.metrics.v1", format: "markdown", processingUs: 1834, region: "us-east-1", compression: "br",
    compressedBytesBefore: 420, compressedBytesAfter: 170, ...over,
  });
  const observation = (over = {}) => ({
    schema: "marque.agent_observation.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "vercel", page: "/pricing",
    agent: agent(), result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: 1000, htmlBytesAfter: 400, ...over,
  });
  const reader = over => event({ agent: readerAgent(), format: "markdown", ...over });
  const text = value => {
    const canonical = serializeAnalyticsEvent(value);
    assert.equal(canonical, JSON.stringify(value), "fixture is a valid event in canonical order");
    return canonical;
  };
  const reversed = value => (value === null || typeof value !== "object" ? value
    : Object.fromEntries(Object.entries(value).reverse().map(([name, inner]) => [name, reversed(inner)])));

  const READER = reader();
  const OBSERVED = observation();
  const AMBIGUOUS = observation({ agent: NO_SIGNAL, result: "original", reason: "ambiguous_agent", format: null });
  /** What one site sends: both schemas, with and without metrics, in turn. */
  const MIXED = [
    event(), OBSERVED, READER, observation({ page: "/docs", metrics: metrics() }),
    reader({ page: "/docs", metrics: metrics(), agent: readerAgent({ verification: "verified" }) }), AMBIGUOUS,
  ];
  const isObservation = value => value.schema === "marque.agent_observation.v1";
  const journalLine = (value, i) => `{"k":"${key(i)}","e":${text(value)}}\n`;
  const JOURNAL = MIXED.map(journalLine);
  const RESPONSES = MIXED.filter(value => !isObservation(value)).map(value => `${text(value)}\n`);
  const OBSERVATIONS = MIXED.filter(isObservation).map(value => `${text(value)}\n`);
  const CLEAN = { events: MIXED.length, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0, observationsTruncatedBytes: 0, observationsReplayed: 0 };

  const observationsOf = dir => join(dir, "agent-observations.jsonl");
  const filesOf = dir => [journalOf, eventsOf, observationsOf].map(pathOf => read(pathOf(dir)));
  const WHOLE = [JOURNAL, RESPONSES, OBSERVATIONS].map(lines => lines.join(""));
  /** A data directory with these files. One that is null does not exist. */
  const seed = (...contents) => {
    const dataDir = freshDir();
    for (const [i, pathOf] of [journalOf, eventsOf, observationsOf].entries()) {
      if (typeof contents[i] === "string") writeFileSync(pathOf(dataDir), contents[i]);
    }
    return dataDir;
  };
  const observing = (options, fn) => withCollector({ observeAgents: true, ...options }, fn);
  const postValue = (url, n, value) => post(url, JSON.stringify(value), { "Idempotency-Key": key(n) });
  const report = async file => {
    const [stdout, stderr] = [capture(), capture()];
    assert.equal(await runReport([file, "--json"], { stdout, stderr }), 0);
    assert.equal(stderr.text, "");
    return JSON.parse(stdout.text);
  };
  /** Startup fails with `code`, and leaves the three files as they were. */
  async function failsClosed(dataDir, code, options = { observeAgents: true }, message) {
    const before = [filesOf(dataDir), readdirSync(dataDir).sort()];
    await assert.rejects(createCollectorServer({ dataDir, token: TOKEN, port: 0, ...options }).listen(), error => {
      assert.ok(failsWith(code)(error), `${error.code} is not ${code}`);
      if (message !== undefined) assert.match(error.message, message);
      return true;
    });
    assert.deepEqual([filesOf(dataDir), readdirSync(dataDir).sort()], before, "nothing was changed");
  }

  test("by default an observation is a 400, and a response with an agent is stored in events.jsonl", () => withCollector({}, async collector => {
    const { url, dataDir, recovery } = collector;
    assert.equal(collector.observationsPath, null);
    assert.deepEqual(recovery, { events: 0, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 });
    for (const value of MIXED.filter(isObservation)) {
      assertRefused(await postValue(url, 1, value), 400, "invalid_event", { reason: "invalid_keys" });
      assert.deepEqual(outcome(await sinkTo(url)(value)), { ok: false, reason: "client_error", status: 400, attempts: 1, retryable: false });
    }
    assertNothingStored(collector);

    assertAck(await postValue(url, 1, reversed(READER)), 201, key(1));
    assertAck(await postValue(url, 1, READER), 200, key(1));
    assert.deepEqual(filesOf(dataDir), [journalLine(READER, 1), `${text(READER)}\n`, null]);
  }));

  test("observeAgents is a boolean and nothing else", async () => {
    for (const observeAgents of ["true", 1, 0, null, {}, []]) {
      assert.throws(() => createCollectorServer({ dataDir: freshPath(), token: TOKEN, observeAgents }), failsWith("invalid_options"));
      assert.throws(() => createCollectorServer({ store: { commit() {} }, token: TOKEN, observeAgents }), failsWith("invalid_options"));
      assert.throws(() => createCollectorStore({ dataDir: freshPath(), observeAgents }), failsWith("invalid_options"));
    }
    const dataDir = freshPath();
    assert.equal(createCollectorStore({ dataDir }).observationsPath, null);
    assert.equal(createCollectorStore({ dataDir, observeAgents: true }).observationsPath, observationsOf(dataDir));
    assert.equal(createCollectorServer({ dataDir, token: TOKEN, observeAgents: true }).observationsPath, observationsOf(dataDir));
  });

  test("--observe-agents is a flag without a value", async () => {
    const env = { MARQUE_COLLECTOR_TOKEN: TOKEN };
    assert.equal(parseCollectorArgs(["--data-dir", "d"], env).observeAgents, false);
    assert.equal(parseCollectorArgs(["--observe-agents", "--data-dir", "d"], env).observeAgents, true);
    assert.equal(parseCollectorArgs(["--data-dir", "d", "--observe-agents", "--port", "0"], env).port, 0);
    for (const argv of [["--observe-agents=true"], ["--observe-agents=canary"], ["--observe-agents", "canary"]]) {
      const { code, stderr } = await cli(["--data-dir", "d", ...argv], env);
      assert.equal(code, 5);
      assert.match(stderr, /unknown option/);
      assert.doesNotMatch(stderr, /canary/);
    }
    assert.match((await cli(["--help"])).stdout, /--observe-agents/);
  });

  test("the collector process takes both schemas with --observe-agents, and not without it", async () => {
    const dataDir = freshPath();
    const observingProcess = await spawnCollector(dataDir, ["--observe-agents"]);
    for (const [i, value] of MIXED.entries()) assertAck(await postValue(observingProcess.url, i, value), 201, key(i));
    await observingProcess.stop("SIGKILL");
    assert.deepEqual(filesOf(dataDir), WHOLE);

    const { code, stdout, stderr } = await cli(["--data-dir", dataDir, "--port", "0"], { MARQUE_COLLECTOR_TOKEN: TOKEN });
    assert.deepEqual([code, stdout], [4, ""]);
    assert.match(stderr, /journal\.jsonl has an invalid line; nothing was changed/);
    assert.deepEqual(filesOf(dataDir), WHOLE);

    appendFileSync(observationsOf(dataDir), "torn-canary");
    const again = await cli(["--data-dir", dataDir, "--port", "0", "--observe-agents"], { MARQUE_COLLECTOR_TOKEN: TOKEN });
    assert.equal(again.code, 0);
    assert.match(again.stdout, new RegExp(`with ${MIXED.length} stored events`));
    assert.match(again.stderr, /11/);
    assert.doesNotMatch(again.stderr, /canary/);
    assert.deepEqual(filesOf(dataDir), WHOLE);
  });

  test("the HTTP sink delivers both schemas, each to its own file, and events.jsonl stays clean for the report", () => observing({}, async ({ url, dataDir, recovery, eventsPath, observationsPath }) => {
    assert.deepEqual(recovery, { ...CLEAN, events: 0 });
    const keys = [];
    const sink = sinkTo(url);
    for (const value of MIXED) {
      const result = await sink(value);
      assert.deepEqual(outcome(result), { ok: true, reason: "ack", status: 201, attempts: 1, retryable: false });
      keys.push(result.idempotencyKey);
    }
    assert.deepEqual([read(eventsPath), read(observationsPath)], [WHOLE[1], WHOLE[2]]);
    assert.deepEqual(linesOf(journalOf(dataDir)), MIXED.map((value, i) => `{"k":"${keys[i]}","e":${text(value)}}`));

    const { input, totals, agentObservations } = await report(eventsPath);
    assert.deepEqual([input.lines, input.validEvents, input.invalidLines], [RESPONSES.length, RESPONSES.length, 0]);
    assert.deepEqual([totals.compact, totals.original, totals.errors], [3, 0, 0]);
    assert.ok(!agentObservations?.totals.compact);
    // The other file is readable by the same command, and counts no reader.
    const observed = await report(observationsPath);
    assert.deepEqual([observed.input.lines, observed.input.invalidLines, observed.totals.compact], [OBSERVATIONS.length, 0, 0]);
    assert.deepEqual([observed.agentObservations.totals.compact, observed.agentObservations.totals.original], [2, 1]);
  }));

  test("a key is one event across both schemas, whatever the key order, also after a restart", async () => {
    const dataDir = freshPath();
    await observing({ dataDir }, async ({ url }) => {
      for (const [i, value] of MIXED.entries()) assertAck(await postValue(url, i, reversed(value)), 201, key(i));
    });
    assert.deepEqual(filesOf(dataDir), WHOLE);
    for (let restart = 0; restart < 2; restart++) {
      await observing({ dataDir }, async ({ url, recovery }) => {
        assert.deepEqual(recovery, CLEAN);
        for (const [i, value] of MIXED.entries()) {
          assertAck(await postValue(url, i, value), 200, key(i));
          assertAck(await postValue(url, i, reversed(value)), 200, key(i));
        }
        for (const [i, value] of [
          [0, OBSERVED], [0, READER], [1, event()], [1, READER], [2, event()], [2, OBSERVED],
          [1, observation({ agent: agent({ verification: "verified" }) })], [1, observation({ metrics: metrics() })],
          [2, reader({ format: "html" })], [2, reader({ agent: NO_SIGNAL })], [5, OBSERVED],
        ]) assertRefused(await postValue(url, i, value), 409, "idempotency_conflict");
      });
      assert.deepEqual(filesOf(dataDir), WHOLE);
    }
  });

  test("an agent or observation outside the contract is a 400 with a fixed code, in either mode", async () => {
    // Refused by the shared rules for marque.response.v1, so in both modes.
    const responses = [
      [reader({ page: "/x" }), { agent: readerAgent({ family: "Perplexity-User" }) }, "invalid_agent"], // not the event's reader
      [READER, { agent: agent() }, "invalid_agent"],
      [READER, { agent: null }, "invalid_agent"], [READER, { agent: readerAgent({ canary: 1 }) }, "invalid_agent_keys"],
      [READER, { agent: readerAgent({ family: "canary" }) }, "invalid_agent_family"],
      [READER, { format: "canary" }, "invalid_format"], [reader({ metrics: metrics() }), { format: "html" }, "invalid_format"],
      [event(), { agent: readerAgent() }, "invalid_keys"], [event(), { format: "markdown" }, "invalid_keys"],
      [event({ result: "original", reason: "no_change" }), { reason: "interactive_agent" }, "invalid_reason"],
    ];
    const observations = [
      [OBSERVED, { agent: NO_SIGNAL }, "agent_no_signal"], [AMBIGUOUS, { reason: "not_optimized" }, "agent_no_signal"],
      [OBSERVED, { agent: agent({ kind: "reader" }) }, "invalid_agent"], [OBSERVED, { agent: agent({ kind: "canary" }) }, "invalid_agent_kind"],
      [OBSERVED, { reader: "Claude-User" }, "invalid_keys"], [OBSERVED, { ip: "canary" }, "invalid_keys"], [OBSERVED, { schema: "canary" }, "invalid_keys"],
      [OBSERVED, { page: "/a?canary" }, "invalid_page"], [OBSERVED, { reason: "canary" }, "invalid_reason"],
      [OBSERVED, { result: "original", reason: "no_change" }, "invalid_format"], [OBSERVED, { metrics: metrics({ region: "canary region" }) }, "invalid_region"],
    ];
    for (const [observeAgents, cases] of [[false, responses], [true, [...responses, ...observations]]]) {
      await withCollector({ observeAgents }, async collector => {
        for (const [base, over, reason] of cases) {
          const res = await postValue(collector.url, 1, { ...base, ...over });
          assertRefused(res, 400, "invalid_event", { reason });
          assert.doesNotMatch(res.text, /canary/);
        }
        assert.doesNotMatch(JSON.stringify(collector.logs), /canary/);
        assertNothingStored(collector);
        assert.equal(read(observationsOf(collector.dataDir)), observeAgents ? "" : null);
      });
    }
  });

  test("a crash leaves either projection behind the journal, and startup completes both", async () => {
    const cut = (lines, count, partial = 0) => lines.slice(0, count).join("") + (partial > 0 ? lines[count].slice(0, partial) : "");
    for (const [events, observations, expected] of [
      [WHOLE[1], WHOLE[2], {}],
      [WHOLE[1], null, { observationsReplayed: 3 }],
      [WHOLE[1], "", { observationsReplayed: 3 }],
      [WHOLE[1], cut(OBSERVATIONS, 1), { observationsReplayed: 2 }],
      [WHOLE[1], cut(OBSERVATIONS, 1, 40), { observationsTruncatedBytes: 40, observationsReplayed: 2 }],
      [WHOLE[1], `${WHOLE[2]}{"schema"`, { observationsTruncatedBytes: 9 }],
      [cut(RESPONSES, 1, 30), cut(OBSERVATIONS, 2, 50), { eventsTruncatedBytes: 30, eventsReplayed: 2, observationsTruncatedBytes: 50, observationsReplayed: 1 }],
      [null, null, { eventsReplayed: 3, observationsReplayed: 3 }],
    ]) {
      const dataDir = seed(WHOLE[0], events, observations);
      await observing({ dataDir }, async ({ url, recovery }) => {
        assert.deepEqual(recovery, { ...CLEAN, ...expected });
        assert.deepEqual(filesOf(dataDir), WHOLE);
        for (const [i, value] of MIXED.entries()) assertAck(await postValue(url, i, value), 200, key(i));
      });
      assert.deepEqual(filesOf(dataDir), WHOLE);
    }

    // The journal itself was cut off inside an observation: that one was never confirmed.
    const torn = JOURNAL[5].slice(0, JOURNAL[5].indexOf("ambiguous"));
    const dataDir = seed(JOURNAL.slice(0, 5).join("") + torn, WHOLE[1], cut(OBSERVATIONS, 2));
    await observing({ dataDir }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { ...CLEAN, events: 5, journalTruncatedBytes: torn.length });
      assertAck(await postValue(url, 5, AMBIGUOUS), 201, key(5));
    });
    assert.deepEqual(filesOf(dataDir), WHOLE);
  });

  test("an observation is confirmed only once all its writes are durable, and a retry stores it once", async () => {
    const io = () => { throw Object.assign(new Error("EIO: canary-io-detail"), { code: "EIO" }); };
    for (const op of ["writeJournal", "syncJournal", "writeObservations", "syncObservations"]) {
      let broken = true;
      const real = op.startsWith("sync")
        ? handle => handle.sync()
        : async (handle, bytes, position) => { await handle.write(bytes, 0, bytes.byteLength, position); };
      const partial = async (handle, bytes, position) => { await handle.write(bytes, 0, 20, position); io(); };
      const fsOps = { [op]: (...args) => (broken ? (op.startsWith("sync") ? io() : partial(...args)) : real(...args)) };
      await observing({ fsOps }, async ({ url, dataDir, logs }) => {
        assertRefused(await postValue(url, 1, OBSERVED), 503, "storage_unavailable");
        assert.equal(read(eventsOf(dataDir)), "", op);
        const journaled = op.endsWith("Observations");
        // Once journaled, the observation owns its key even before it is confirmed.
        if (journaled) assertRefused(await postValue(url, 1, READER), 409, "idempotency_conflict");
        broken = false;
        assertAck(await postValue(url, 1, OBSERVED), 201, key(1));
        assertAck(await postValue(url, 1, OBSERVED), 200, key(1));
        assertAck(await postValue(url, 2, READER), 201, key(2));
        assert.deepEqual(filesOf(dataDir), [journalLine(OBSERVED, 1) + journalLine(READER, 2), `${text(READER)}\n`, `${text(OBSERVED)}\n`], op);
        assert.doesNotMatch(JSON.stringify(logs), /canary/);
      });
    }
  });

  test("an observation waits for its own fsyncs, after the journal's", async () => {
    const order = [];
    const { fsOps } = instrumentedFs({ journal: () => { order.push("journal"); }, events: () => { order.push("events"); } });
    const syncObservations = async handle => { await handle.sync(); order.push("observations"); };
    await observing({ fsOps: { ...fsOps, syncObservations } }, async ({ url }) => {
      assertAck(await postValue(url, 1, OBSERVED), 201, key(1));
      assert.deepEqual(order.splice(0), ["journal", "observations"]);
      assertAck(await postValue(url, 2, READER), 201, key(2));
      assert.deepEqual(order, ["journal", "events"]);
    });
  });

  test("a data directory from before observations is upgraded in place, and refuses to go back once it holds one", async () => {
    const dataDir = freshPath();
    const before = [event(), event({ page: "/docs", metrics: metrics() })];
    await withCollector({ dataDir }, async ({ url }) => {
      for (const [i, value] of before.entries()) assertAck(await postValue(url, i, value), 201, key(i));
    });
    const old = filesOf(dataDir);
    assert.equal(old[2], null);

    // Turned on, with nothing observed yet: the old files are as they were, and it can still be turned off.
    await observing({ dataDir }, ({ recovery }) => assert.deepEqual(recovery, { ...CLEAN, events: 2 }));
    assert.deepEqual(filesOf(dataDir), [old[0], old[1], ""]);
    await withCollector({ dataDir }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { events: 2, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 });
      assertAck(await postValue(url, 0, before[0]), 200, key(0));
      assertAck(await postValue(url, 2, READER), 201, key(2));
    });

    await observing({ dataDir }, async ({ url }) => {
      for (const [i, value] of [...before, READER].entries()) assertAck(await postValue(url, i, value), 200, key(i));
      assertAck(await postValue(url, 3, OBSERVED), 201, key(3));
    });
    assert.deepEqual(filesOf(dataDir), [
      old[0] + journalLine(READER, 2) + journalLine(OBSERVED, 3), `${old[1]}${text(READER)}\n`, `${text(OBSERVED)}\n`,
    ]);
    await failsClosed(dataDir, "corrupt_journal", { observeAgents: false });
    await failsClosed(dataDir, "corrupt_journal", {});
    await observing({ dataDir }, ({ recovery }) => assert.deepEqual(recovery, { ...CLEAN, events: 4 }));
  });

  test("a refused downgrade does not repair anything either", async () => {
    const dataDir = seed(`${WHOLE[0]}{"k":"torn`, RESPONSES[0] + RESPONSES[1].slice(0, 20), OBSERVATIONS[0].slice(0, 20));
    await failsClosed(dataDir, "corrupt_journal", { observeAgents: false });
    await observing({ dataDir }, () => assert.deepEqual(filesOf(dataDir), WHOLE));
  });

  test("a damaged agent-observations.jsonl stops startup, and says which file it is", async () => {
    const message = /^agent-observations\.jsonl does not match journal\.jsonl; nothing was changed$/;
    for (const observations of [
      OBSERVATIONS[1], // not the first
      OBSERVATIONS[0] + OBSERVATIONS[2], // one is missing
      OBSERVATIONS[0].replace("1000", "1001"),
      `${WHOLE[2]}${OBSERVATIONS[0]}`, // more than the journal has
      OBSERVATIONS[0] + RESPONSES[0],
      `${JSON.stringify(reversed(OBSERVED))}\n`,
      "canary\n",
    ]) {
      // With damage that could be repaired in the other files, which must stay too.
      await failsClosed(seed(`${WHOLE[0]}torn`, RESPONSES[0], observations), "corrupt_events", undefined, message);
    }
    await failsClosed(seed(null, null, OBSERVATIONS[0]), "corrupt_events", undefined, message);
    // An observation in events.jsonl is damage to that file.
    await failsClosed(seed(WHOLE[0], OBSERVATIONS[0], WHOLE[2]), "corrupt_events", undefined, /^events\.jsonl /);

    const linked = seed(WHOLE[0], WHOLE[1]);
    writeFileSync(join(linked, "elsewhere"), WHOLE[2]);
    symlinkSync(join(linked, "elsewhere"), observationsOf(linked));
    await failsClosed(linked, "unsafe_data_file");
  });

  test("only base events may have another key order in the journal", async () => {
    const line = (value, k = key(0)) => `{"k":"${k}","e":${JSON.stringify(value)}}\n`;
    for (const value of [OBSERVED, READER, MIXED[3], MIXED[4]]) {
      for (const changed of [reversed(value), { ...value, agent: reversed(value.agent) }]) await failsClosed(seed(line(changed)), "corrupt_journal");
      await failsClosed(seed(line(value).replace('"agent":{', '"agent":{"canary":1,')), "corrupt_journal");
    }
    // One key for two events, across the schemas.
    await failsClosed(seed(line(OBSERVED) + line(READER)), "corrupt_journal");
    await observing({ dataDir: seed(line(reversed(event())) + line(OBSERVED, key(1))) }, async ({ url, recovery }) => {
      assert.deepEqual([recovery.eventsReplayed, recovery.observationsReplayed], [1, 1]);
      assertAck(await postValue(url, 0, event()), 200, key(0));
    });
  });

  test("a default store refuses an observation, which would leave a journal it cannot open", async () => {
    const dataDir = freshPath();
    const store = createCollectorStore({ dataDir });
    await store.open();
    try {
      await assert.rejects(store.commit(key(1), text(OBSERVED)), failsWith("storage_error"));
      assert.deepEqual(await store.commit(key(1), text(READER)), { status: "created" });
    } finally {
      await store.close();
    }
    assert.deepEqual(filesOf(dataDir), [journalLine(READER, 1), `${text(READER)}\n`, null]);
  });

  test("a custom store gets both schemas only with observeAgents", async () => {
    for (const observeAgents of [false, true]) {
      const calls = [];
      const store = { observationsPath: "elsewhere", commit: async (...args) => { calls.push(args); return { status: "created" }; } };
      const collector = createCollectorServer({ token: TOKEN, port: 0, store, observeAgents });
      assert.equal(collector.observationsPath, "elsewhere");
      const { url } = await collector.listen();
      try {
        for (const [i, value] of MIXED.entries()) {
          const res = await postValue(url, i, reversed(value));
          if (observeAgents || !isObservation(value)) assertAck(res, 201, key(i));
          else assertRefused(res, 400, "invalid_event", { reason: "invalid_keys" });
        }
      } finally {
        await collector.close();
      }
      const expected = MIXED.map((value, i) => [key(i), text(value), text(value)]).filter((_, i) => observeAgents || !isObservation(MIXED[i]));
      assert.deepEqual(calls.map(([k, canonical, given]) => [k, canonical, JSON.stringify(given)]), expected);
    }
    assert.equal(createCollectorServer({ token: TOKEN, store: { commit() {} } }).observationsPath, null);
  });
});

// --- Actions ---------------------------------------------------------------------------------------

describe("action events (--include-actions)", () => {
  const action = (stage, over = {}) => ({
    schema: "marque.action.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "vercel", page: "/pricing",
    action: "check_availability", stage, reader: "Claude-User", format: stage === "exposure" ? "markdown" : null,
    outcome: stage === "outcome" ? "success" : null, ...over,
  });
  const observation = (over = {}) => ({
    schema: "marque.agent_observation.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "vercel", page: "/pricing",
    agent: { schema: "marque.agent.v1", family: "FirecrawlAgent", kind: "fetcher", verification: "claimed", prefersMarkdown: true },
    result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: 1000, htmlBytesAfter: 400, ...over,
  });
  const text = value => {
    const canonical = serializeAnalyticsEvent(value);
    assert.equal(canonical, JSON.stringify(value), "fixture is a valid event in canonical order");
    return canonical;
  };
  const reversed = value => (value === null || typeof value !== "object" ? value
    : Object.fromEntries(Object.entries(value).reverse().map(([name, inner]) => [name, reversed(inner)])));

  const OBSERVED = observation();
  const EXPOSED = action("exposure");
  const SUCCEEDED = action("outcome");
  /** What one site sends: all three schemas, in turn. */
  const MIXED = [
    event(), EXPOSED, OBSERVED, action("invocation", { reader: null }), event({ page: "/docs", result: "original", reason: "no_change" }), SUCCEEDED,
    observation({ page: "/docs" }), action("conversion", { action: "book_demo", page: "/docs", reader: "ChatGPT-User" }),
  ];
  const isResponse = value => value.schema === "marque.response.v1";
  const isObservation = value => value.schema === "marque.agent_observation.v1";
  const isAction = value => value.schema === "marque.action.v1";
  const journalLine = (value, i) => `{"k":"${key(i)}","e":${text(value)}}\n`;
  const JOURNAL = MIXED.map(journalLine);
  const linesFor = isKind => MIXED.filter(isKind).map(value => `${text(value)}\n`);
  const [RESPONSES, OBSERVATIONS, ACTIONS] = [isResponse, isObservation, isAction].map(linesFor);
  const WHOLE = [JOURNAL, RESPONSES, OBSERVATIONS, ACTIONS].map(lines => lines.join(""));

  const BASE = { events: 0, journalTruncatedBytes: 0, eventsTruncatedBytes: 0, eventsReplayed: 0 };
  const NO_ACTIONS_RESTORED = { actionsTruncatedBytes: 0, actionsReplayed: 0 };
  const CLEAN = { ...BASE, events: MIXED.length, observationsTruncatedBytes: 0, observationsReplayed: 0, ...NO_ACTIONS_RESTORED };
  const ALL = { observeAgents: true, includeActions: true };

  const observationsOf = dir => join(dir, "agent-observations.jsonl");
  const actionsOf = dir => join(dir, "actions.jsonl");
  const PATHS = [journalOf, eventsOf, observationsOf, actionsOf];
  const filesOf = dir => PATHS.map(pathOf => read(pathOf(dir)));
  /** A data directory with these files. One that is null does not exist. */
  const seed = (...contents) => {
    const dataDir = freshDir();
    for (const [i, pathOf] of PATHS.entries()) {
      if (typeof contents[i] === "string") writeFileSync(pathOf(dataDir), contents[i]);
    }
    return dataDir;
  };
  const including = (options, fn) => withCollector({ ...ALL, ...options }, fn);
  const postValue = (url, n, value) => post(url, JSON.stringify(value), { "Idempotency-Key": key(n) });
  const report = async file => {
    const [stdout, stderr] = [capture(), capture()];
    assert.equal(await runReport([file, "--json"], { stdout, stderr }), 0);
    assert.equal(stderr.text, "");
    return JSON.parse(stdout.text);
  };
  /** Startup fails with `code`, and leaves every file as it was. */
  async function failsClosed(dataDir, code, options = ALL, message) {
    const before = [filesOf(dataDir), readdirSync(dataDir).sort()];
    await assert.rejects(createCollectorServer({ dataDir, token: TOKEN, port: 0, ...options }).listen(), error => {
      assert.ok(failsWith(code)(error), `${error.code} is not ${code}`);
      if (message !== undefined) assert.equal(error.message, message);
      return true;
    });
    assert.deepEqual([filesOf(dataDir), readdirSync(dataDir).sort()], before, "nothing was changed");
  }

  test("by default an action is a 400, with and without observeAgents, and reaches no file", async () => {
    for (const options of [{}, { observeAgents: false }, { observeAgents: true }, { observeAgents: true, includeActions: false }]) {
      await withCollector(options, async collector => {
        const { url, dataDir, recovery } = collector;
        assert.equal(collector.actionsPath, null);
        assert.ok(!Object.keys(recovery).some(name => name.startsWith("actions")));
        for (const value of MIXED.filter(isAction)) {
          assertRefused(await postValue(url, 1, value), 400, "invalid_event", { reason: "invalid_keys" });
          assert.deepEqual(outcome(await sinkTo(url)(value)), { ok: false, reason: "client_error", status: 400, attempts: 1, retryable: false });
        }
        assert.deepEqual(filesOf(dataDir), ["", "", options.observeAgents ? "" : null, null]);
        assertAck(await postValue(url, 1, event()), 201, key(1)); // The key was not used up.
      });
    }
  });

  test("the two options are independent: each adds one schema and one file", async () => {
    for (const observeAgents of [false, true]) {
      for (const includeActions of [false, true]) {
        const isTaken = value => isResponse(value) || (observeAgents && isObservation(value)) || (includeActions && isAction(value));
        await withCollector({ observeAgents, includeActions }, async ({ url, dataDir, recovery }) => {
          assert.deepEqual(recovery, {
            ...BASE,
            ...(observeAgents && { observationsTruncatedBytes: 0, observationsReplayed: 0 }),
            ...(includeActions && NO_ACTIONS_RESTORED),
          });
          for (const [i, value] of MIXED.entries()) {
            const res = await postValue(url, i, value);
            if (isTaken(value)) assertAck(res, 201, key(i));
            else assertRefused(res, 400, "invalid_event", { reason: "invalid_keys" });
          }
          assert.deepEqual(filesOf(dataDir), [
            JOURNAL.filter((_, i) => isTaken(MIXED[i])).join(""), WHOLE[1], observeAgents ? WHOLE[2] : null, includeActions ? WHOLE[3] : null,
          ]);
        });
      }
    }
  });

  test("includeActions is a boolean and nothing else, and sets actionsPath", () => {
    for (const includeActions of ["true", 1, 0, null, {}, []]) {
      assert.throws(() => createCollectorServer({ dataDir: freshPath(), token: TOKEN, includeActions }), failsWith("invalid_options"));
      assert.throws(() => createCollectorServer({ store: { commit() {} }, token: TOKEN, includeActions }), failsWith("invalid_options"));
      assert.throws(() => createCollectorStore({ dataDir: freshPath(), includeActions }), failsWith("invalid_options"));
    }
    const dataDir = freshPath();
    for (const rest of [{}, { includeActions: false }, { observeAgents: true }]) {
      assert.equal(createCollectorStore({ dataDir, ...rest }).actionsPath, null);
      assert.equal(createCollectorServer({ dataDir, token: TOKEN, ...rest }).actionsPath, null);
    }
    assert.equal(createCollectorStore({ dataDir, includeActions: true }).actionsPath, actionsOf(dataDir));
    const collector = createCollectorServer({ dataDir, token: TOKEN, includeActions: true });
    assert.deepEqual([collector.actionsPath, collector.observationsPath], [actionsOf(dataDir), null]);
  });

  test("--include-actions is a flag without a value", async () => {
    const env = { MARQUE_COLLECTOR_TOKEN: TOKEN };
    const flags = argv => {
      const { observeAgents, includeActions, port } = parseCollectorArgs(["--data-dir", "d", ...argv], env);
      return [observeAgents, includeActions, port];
    };
    assert.deepEqual(flags([]), [false, false, 8787]);
    assert.deepEqual(flags(["--include-actions", "--port", "0"]), [false, true, 0]);
    assert.deepEqual(flags(["--observe-agents"]), [true, false, 8787]);
    assert.deepEqual(flags(["--observe-agents", "--include-actions"]), [true, true, 8787]);
    assert.deepEqual(flags(["--include-actions", "--observe-agents"]), [true, true, 8787]);
    for (const argv of [["--include-actions=true"], ["--include-actions=canary"], ["--include-actions", "canary"]]) {
      const { code, stdout, stderr } = await cli(["--data-dir", "d", ...argv], env);
      assert.deepEqual([code, stdout], [5, ""]);
      assert.match(stderr, /unknown option/);
      assert.doesNotMatch(stderr, /canary/);
    }
    assert.match((await cli(["--help"])).stdout, /--include-actions[^-]*marque\.action\.v1[^-]*actions\.jsonl/);
  });

  test("the collector process keeps actions through a SIGKILL, and does not start without the option", { skip: process.platform === "win32" }, async () => {
    for (const args of [["--include-actions"], ["--observe-agents", "--include-actions"]]) {
      const observeAgents = args.includes("--observe-agents");
      const sent = [...MIXED.entries()].filter(([, value]) => observeAgents || !isObservation(value));
      const expected = [sent.map(([i]) => JOURNAL[i]).join(""), WHOLE[1], observeAgents ? WHOLE[2] : null, WHOLE[3]];
      const dataDir = freshPath();
      const child = await spawnCollector(dataDir, args);
      for (const [i, value] of sent) assertAck(await postValue(child.url, i, value), 201, key(i));
      await child.stop("SIGKILL");
      assert.deepEqual(filesOf(dataDir), expected);

      const start = rest => cli(["--data-dir", dataDir, "--port", "0", ...rest], { MARQUE_COLLECTOR_TOKEN: TOKEN });
      const refused = await start(args.filter(arg => arg !== "--include-actions"));
      assert.deepEqual([refused.code, refused.stdout], [4, ""]);
      assert.match(refused.stderr, /corrupt_journal: journal\.jsonl has an invalid line; nothing was changed/);
      assert.deepEqual(filesOf(dataDir), expected);

      appendFileSync(actionsOf(dataDir), "torn-canary");
      const again = await start(args);
      assert.equal(again.code, 0);
      assert.match(again.stdout, new RegExp(`with ${sent.length} stored events`));
      assert.match(again.stderr, /restored 0 events; dropped 11 actions bytes, restored 0\n$/);
      assert.doesNotMatch(again.stderr, /canary|agent-observations/);
      assert.deepEqual(filesOf(dataDir), expected);
      assert.equal((await start(args)).stderr, "", "nothing left to recover");
    }
  });

  test("the recovery notice names every file it restored", async () => {
    const dataDir = seed(WHOLE[0], WHOLE[1], null, ACTIONS[0]);
    const { code, stderr } = await cli(["--data-dir", dataDir, "--port", "0", "--observe-agents", "--include-actions"], { MARQUE_COLLECTOR_TOKEN: TOKEN });
    assert.equal(code, 0);
    assert.match(stderr, /restored 0 events; dropped 0 agent-observations bytes, restored 2; dropped 0 actions bytes, restored 3\n$/);
    assert.deepEqual(filesOf(dataDir), WHOLE);
  });

  test("the HTTP sink delivers all three schemas, each to its own file and its own report", () => including({}, async ({ url, dataDir, eventsPath, observationsPath, actionsPath }) => {
    const keys = [];
    const sink = sinkTo(url);
    for (const value of MIXED) {
      const result = await sink(value);
      assert.deepEqual(outcome(result), { ok: true, reason: "ack", status: 201, attempts: 1, retryable: false });
      keys.push(result.idempotencyKey);
    }
    assert.deepEqual([read(eventsPath), read(observationsPath), read(actionsPath)], WHOLE.slice(1));
    assert.deepEqual(linesOf(journalOf(dataDir)), MIXED.map((value, i) => `{"k":"${keys[i]}","e":${text(value)}}`));

    const responses = await report(eventsPath);
    assert.deepEqual([responses.input.lines, responses.input.readerEvents, responses.input.invalidLines], [2, 2, 0]);
    assert.deepEqual([responses.totals.compact, responses.totals.original, responses.agentObservations.totals.requests], [1, 1, 0]);
    assert.equal(responses.actions, undefined);

    const observed = await report(observationsPath);
    assert.deepEqual([observed.input.lines, observed.input.agentObservationEvents, observed.input.invalidLines], [2, 2, 0]);
    assert.deepEqual([observed.totals.requests, observed.agentObservations.totals.compact], [0, 2]);
    assert.equal(observed.actions, undefined);

    const { input, totals, agentObservations, actions } = await report(actionsPath);
    assert.deepEqual([input.lines, input.countedEvents, input.actionEvents, input.invalidLines], [4, 4, 4, 0]);
    assert.deepEqual([input.readerEvents, input.agentObservationEvents, totals.requests, agentObservations.totals.requests], [0, 0, 0, 0]);
    const counts = (rows, name) => Object.fromEntries(rows.map(row => [row[name], row.events]));
    assert.equal(actions.totals.events, 4);
    assert.deepEqual(counts(actions.byAction, "action"), { check_availability: 3, book_demo: 1 });
    assert.deepEqual(counts(actions.byStage, "stage"), { exposure: 1, invocation: 1, outcome: 1, conversion: 1 });
    assert.deepEqual(counts(actions.byFormat, "format"), { markdown: 1 });
    assert.deepEqual(counts(actions.byReader, "reader"), { "(unreported)": 1, "ChatGPT-User": 1, "Claude-User": 2 });
  }));

  test("a key is one event across all three schemas, whatever the key order, also after a restart", async () => {
    const dataDir = freshPath();
    await including({ dataDir }, async ({ url }) => {
      for (const [i, value] of MIXED.entries()) assertAck(await postValue(url, i, reversed(value)), 201, key(i));
    });
    assert.deepEqual(filesOf(dataDir), WHOLE);
    for (let restart = 0; restart < 2; restart++) {
      await including({ dataDir }, async ({ url, recovery }) => {
        assert.deepEqual(recovery, CLEAN);
        for (const [i, value] of MIXED.entries()) {
          assertAck(await postValue(url, i, value), 200, key(i));
          assertAck(await postValue(url, i, reversed(value)), 200, key(i));
        }
        for (const [i, value] of [
          [0, EXPOSED], [0, OBSERVED], [1, event()], [1, OBSERVED], [2, event()], [2, EXPOSED], [5, EXPOSED], [1, SUCCEEDED],
          [1, action("exposure", { format: "html" })], [1, action("exposure", { reader: null })], [1, action("exposure", { action: "book_demo" })],
          [1, action("exposure", { page: "/docs" })], [1, action("exposure", { environment: "test" })], [5, action("outcome", { outcome: "error" })],
        ]) assertRefused(await postValue(url, i, value), 409, "idempotency_conflict");
      });
      assert.deepEqual(filesOf(dataDir), WHOLE);
    }
  });

  test("an action outside the contract is a 400 with a fixed code that reveals nothing", () => including({}, async collector => {
    for (const [base, over, reason] of [
      [EXPOSED, { canary: 1 }, "invalid_keys"], [EXPOSED, { endpoint: "/api/canary-endpoint" }, "invalid_keys"], [EXPOSED, { schema: "canary" }, "invalid_keys"],
      [EXPOSED, { action: "/api/canary-endpoint" }, "invalid_action"], [EXPOSED, { action: "Canary" }, "invalid_action"], [EXPOSED, { action: null }, "invalid_action"],
      [EXPOSED, { stage: "canary" }, "invalid_stage"], [EXPOSED, { reader: "canary" }, "invalid_reader"], [EXPOSED, { page: "/a?canary" }, "invalid_page"],
      [EXPOSED, { format: null }, "invalid_format"], [EXPOSED, { format: "canary" }, "invalid_format"], [EXPOSED, { outcome: "success" }, "invalid_outcome"],
      [SUCCEEDED, { outcome: "canary" }, "invalid_outcome"], [SUCCEEDED, { outcome: null }, "invalid_outcome"], [SUCCEEDED, { format: "html" }, "invalid_format"],
    ]) {
      const res = await postValue(collector.url, 1, { ...base, ...over });
      assertRefused(res, 400, "invalid_event", { reason });
      assert.doesNotMatch(res.text + JSON.stringify(res.headers), /canary|endpoint/i);
    }
    const { outcome: _, ...incomplete } = EXPOSED;
    assertRefused(await postValue(collector.url, 1, incomplete), 400, "invalid_event", { reason: "invalid_keys" });
    assert.doesNotMatch(JSON.stringify(collector.logs), /canary|endpoint/i);
    assert.deepEqual(filesOf(collector.dataDir), ["", "", "", ""]);
  }));

  test("a crash leaves any projection behind the journal, and startup completes them all", async () => {
    const cut = (lines, count, partial = 0) => lines.slice(0, count).join("") + (partial > 0 ? lines[count].slice(0, partial) : "");
    for (const [events, observations, actions, expected] of [
      [WHOLE[1], WHOLE[2], WHOLE[3], {}],
      [WHOLE[1], WHOLE[2], null, { actionsReplayed: 4 }],
      [WHOLE[1], WHOLE[2], "", { actionsReplayed: 4 }],
      [WHOLE[1], WHOLE[2], cut(ACTIONS, 1), { actionsReplayed: 3 }],
      [WHOLE[1], WHOLE[2], cut(ACTIONS, 1, 40), { actionsTruncatedBytes: 40, actionsReplayed: 3 }],
      [WHOLE[1], WHOLE[2], `${WHOLE[3]}{"schema"`, { actionsTruncatedBytes: 9 }],
      [cut(RESPONSES, 1, 30), cut(OBSERVATIONS, 1, 50), cut(ACTIONS, 2, 60), {
        eventsTruncatedBytes: 30, eventsReplayed: 1, observationsTruncatedBytes: 50, observationsReplayed: 1, actionsTruncatedBytes: 60, actionsReplayed: 2,
      }],
      [null, null, null, { eventsReplayed: 2, observationsReplayed: 2, actionsReplayed: 4 }],
    ]) {
      const dataDir = seed(WHOLE[0], events, observations, actions);
      await including({ dataDir }, async ({ url, recovery }) => {
        assert.deepEqual(recovery, { ...CLEAN, ...expected });
        assert.deepEqual(filesOf(dataDir), WHOLE);
        for (const [i, value] of MIXED.entries()) assertAck(await postValue(url, i, value), 200, key(i));
      });
      assert.deepEqual(filesOf(dataDir), WHOLE);
    }

    // The journal itself was cut off inside an action: that one was never confirmed.
    const last = MIXED.length - 1;
    const torn = JOURNAL[last].slice(0, JOURNAL[last].indexOf("book_demo"));
    const dataDir = seed(JOURNAL.slice(0, last).join("") + torn, WHOLE[1], WHOLE[2], cut(ACTIONS, 3));
    await including({ dataDir }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { ...CLEAN, events: last, journalTruncatedBytes: torn.length });
      assertAck(await postValue(url, last, MIXED[last]), 201, key(last));
    });
    assert.deepEqual(filesOf(dataDir), WHOLE);
  });

  test("an action is confirmed only once all its writes are durable, and a retry stores it once", async () => {
    const io = () => { throw Object.assign(new Error("EIO: canary-io-detail"), { code: "EIO" }); };
    for (const op of ["writeJournal", "syncJournal", "writeActions", "syncActions"]) {
      let broken = true;
      const isSync = op.startsWith("sync");
      const real = isSync
        ? handle => handle.sync()
        : async (handle, bytes, position) => { await handle.write(bytes, 0, bytes.byteLength, position); };
      const partial = async (handle, bytes, position) => { await handle.write(bytes, 0, 20, position); io(); };
      const fsOps = { [op]: (...args) => (broken ? (isSync ? io() : partial(...args)) : real(...args)) };
      await including({ fsOps }, async ({ url, dataDir, logs }) => {
        assertRefused(await postValue(url, 1, EXPOSED), 503, "storage_unavailable");
        assert.deepEqual([read(eventsOf(dataDir)), read(observationsOf(dataDir))], ["", ""], op);
        // Once journaled, the action owns its key even before it is confirmed.
        if (op.endsWith("Actions")) {
          for (const other of [event(), OBSERVED, SUCCEEDED]) assertRefused(await postValue(url, 1, other), 409, "idempotency_conflict");
        }
        broken = false;
        assertAck(await postValue(url, 1, EXPOSED), 201, key(1));
        assertAck(await postValue(url, 1, EXPOSED), 200, key(1));
        assertAck(await postValue(url, 2, event()), 201, key(2));
        assertAck(await postValue(url, 3, OBSERVED), 201, key(3));
        assert.deepEqual(filesOf(dataDir), [
          journalLine(EXPOSED, 1) + journalLine(event(), 2) + journalLine(OBSERVED, 3), `${line()}\n`, `${text(OBSERVED)}\n`, `${text(EXPOSED)}\n`,
        ], op);
        assert.doesNotMatch(JSON.stringify(logs), /canary/);
      });
    }
  });

  test("an action waits for its own fsyncs, after the journal's", async () => {
    const order = [];
    const sync = name => async handle => { await handle.sync(); order.push(name); };
    const fsOps = {
      syncJournal: sync("journal"), syncEvents: sync("events"), syncObservations: sync("observations"), syncActions: sync("actions"),
    };
    await including({ fsOps }, async ({ url }) => {
      for (const [n, value, file] of [[1, EXPOSED, "actions"], [2, event(), "events"], [3, OBSERVED, "observations"], [4, SUCCEEDED, "actions"]]) {
        assertAck(await postValue(url, n, value), 201, key(n));
        assert.deepEqual(order.splice(0), ["journal", file]);
      }
    });
  });

  test("a data directory from before actions is upgraded in place, and refuses to go back once it holds one", async () => {
    const dataDir = freshPath();
    const before = [event(), OBSERVED];
    await withCollector({ dataDir, observeAgents: true }, async ({ url }) => {
      for (const [i, value] of before.entries()) assertAck(await postValue(url, i, value), 201, key(i));
    });
    const old = filesOf(dataDir);
    assert.equal(old[3], null);

    // Turned on, with no action yet: the old files are as they were, and it can still be turned off.
    await including({ dataDir }, ({ recovery }) => assert.deepEqual(recovery, { ...CLEAN, events: 2 }));
    assert.deepEqual(filesOf(dataDir), [old[0], old[1], old[2], ""]);
    await withCollector({ dataDir, observeAgents: true }, async ({ url, recovery }) => {
      assert.deepEqual(recovery, { ...BASE, events: 2, observationsTruncatedBytes: 0, observationsReplayed: 0 });
      assertAck(await postValue(url, 0, before[0]), 200, key(0));
      assertRefused(await postValue(url, 2, EXPOSED), 400, "invalid_event", { reason: "invalid_keys" });
    });

    await including({ dataDir }, async ({ url }) => {
      for (const [i, value] of before.entries()) assertAck(await postValue(url, i, value), 200, key(i));
      assertAck(await postValue(url, 2, EXPOSED), 201, key(2));
    });
    const upgraded = [old[0] + journalLine(EXPOSED, 2), old[1], old[2], `${text(EXPOSED)}\n`];
    assert.deepEqual(filesOf(dataDir), upgraded);
    // Each option is needed for what the journal holds.
    for (const options of [{}, { observeAgents: true }, { observeAgents: true, includeActions: false }, { includeActions: true }]) {
      await failsClosed(dataDir, "corrupt_journal", options);
    }
    await including({ dataDir }, ({ recovery }) => assert.deepEqual(recovery, { ...CLEAN, events: 3 }));
    assert.deepEqual(filesOf(dataDir), upgraded);
  });

  test("a refused downgrade does not repair anything either", async () => {
    const dataDir = seed(`${WHOLE[0]}{"k":"torn`, RESPONSES[0].slice(0, 20), OBSERVATIONS[0].slice(0, 20), ACTIONS[0].slice(0, 20));
    await failsClosed(dataDir, "corrupt_journal", { observeAgents: true });
    await including({ dataDir }, () => assert.deepEqual(filesOf(dataDir), WHOLE));
  });

  test("a damaged actions.jsonl stops startup, and says which file it is", async () => {
    const message = "actions.jsonl does not match journal.jsonl; nothing was changed";
    for (const actions of [
      ACTIONS[1], // not the first
      ACTIONS[0] + ACTIONS[2], // one is missing
      ACTIONS[0].replace("markdown", "html"),
      `${WHOLE[3]}${ACTIONS[0]}`, // more than the journal has
      ACTIONS[0] + RESPONSES[0],
      ACTIONS[0] + OBSERVATIONS[0],
      `${JSON.stringify(reversed(EXPOSED))}\n`,
      "canary\n",
    ]) {
      // With damage that could be repaired in the other files, which must stay too.
      await failsClosed(seed(`${WHOLE[0]}torn`, RESPONSES[0], OBSERVATIONS[0].slice(0, 20), actions), "corrupt_events", ALL, message);
    }
    await failsClosed(seed(null, null, null, ACTIONS[0]), "corrupt_events", ALL, message);
    // An action in another projection is damage to that file.
    await failsClosed(seed(WHOLE[0], ACTIONS[0], WHOLE[2], WHOLE[3]), "corrupt_events", ALL, "events.jsonl does not match journal.jsonl; nothing was changed");
    await failsClosed(
      seed(WHOLE[0], WHOLE[1], ACTIONS[0], WHOLE[3]), "corrupt_events", ALL, "agent-observations.jsonl does not match journal.jsonl; nothing was changed",
    );

    const linked = seed(WHOLE[0], WHOLE[1], WHOLE[2]);
    writeFileSync(join(linked, "elsewhere"), WHOLE[3]);
    symlinkSync(join(linked, "elsewhere"), actionsOf(linked));
    await failsClosed(linked, "unsafe_data_file");
  });

  test("an action in the journal must be exactly as the collector writes it", async () => {
    const stored = (value, k = key(0)) => `{"k":"${k}","e":${JSON.stringify(value)}}\n`;
    for (const value of MIXED.filter(isAction)) await failsClosed(seed(stored(reversed(value))), "corrupt_journal");
    await failsClosed(seed(stored({ ...EXPOSED, canary: 1 })), "corrupt_journal");
    await failsClosed(seed(stored({ ...EXPOSED, action: "/api/canary" })), "corrupt_journal");
    // One key for two events, across the schemas.
    await failsClosed(seed(stored(EXPOSED) + stored(event())), "corrupt_journal");
    await failsClosed(seed(stored(OBSERVED) + stored(EXPOSED)), "corrupt_journal");
    // An old base event next to it may still have another key order.
    await including({ dataDir: seed(stored(reversed(event())) + stored(EXPOSED, key(1))) }, async ({ url, recovery }) => {
      assert.deepEqual([recovery.eventsReplayed, recovery.actionsReplayed], [1, 1]);
      assertAck(await postValue(url, 0, event()), 200, key(0));
    });
  });

  test("a store refuses an action without includeActions, and stores it with it", async () => {
    for (const [options, expected] of [
      [{}, ["", "", null, null]],
      [{ observeAgents: true }, ["", "", "", null]],
      [{ includeActions: true }, [journalLine(EXPOSED, 1), "", null, `${text(EXPOSED)}\n`]],
    ]) {
      const dataDir = freshPath();
      const store = createCollectorStore({ dataDir, ...options });
      await store.open();
      try {
        const commit = store.commit(key(1), text(EXPOSED));
        if (options.includeActions) {
          assert.deepEqual(await commit, { status: "created" });
          await assert.rejects(store.commit(key(2), text(OBSERVED)), failsWith("storage_error"));
        } else {
          await assert.rejects(commit, failsWith("storage_error"));
        }
      } finally {
        await store.close();
      }
      assert.deepEqual(filesOf(dataDir), expected);
    }
  });

  test("a custom store gets actions only with includeActions, whatever observeAgents is", async () => {
    for (const observeAgents of [false, true]) {
      for (const includeActions of [false, true]) {
        const isTaken = value => isResponse(value) || (observeAgents && isObservation(value)) || (includeActions && isAction(value));
        const calls = [];
        const store = { actionsPath: "elsewhere", commit: async (...args) => { calls.push(args); return { status: "created" }; } };
        const collector = createCollectorServer({ token: TOKEN, port: 0, store, observeAgents, includeActions });
        assert.equal(collector.actionsPath, "elsewhere");
        const { url } = await collector.listen();
        try {
          for (const [i, value] of MIXED.entries()) {
            const res = await postValue(url, i, reversed(value));
            if (isTaken(value)) assertAck(res, 201, key(i));
            else assertRefused(res, 400, "invalid_event", { reason: "invalid_keys" });
          }
        } finally {
          await collector.close();
        }
        const expected = MIXED.map((value, i) => [key(i), text(value), text(value)]).filter((_, i) => isTaken(MIXED[i]));
        assert.deepEqual(calls.map(([k, canonical, given]) => [k, canonical, JSON.stringify(given)]), expected);
      }
    }
    assert.equal(createCollectorServer({ token: TOKEN, store: { commit() {} }, includeActions: true }).actionsPath, null);
  });
});
