// The Postgres event log and outbox on a real PostgreSQL server, with the real ingress, forwarder
// and PostHog sink. Opt-in: `npm test` does not find this file, because its name does not end in
// .test.mjs. It needs the PostgreSQL server binaries and no npm package:
//
//   MARQUE_PG_BIN=/path/to/postgresql/bin node --test examples/analytics-postgres/postgres.live.mjs
//
// MARQUE_PG_BIN defaults to Homebrew's postgresql@17 when that is installed, else to the PATH.
//
// The server is started here, in a new temp directory, and listens on a Unix socket in it and on no
// TCP port. Both are removed at the end. No other Postgres is contacted. PostHog is a local stand-in.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createHttpSink } from "../../analytics/http.mjs";
import { createAnalyticsIngressHandler } from "../../analytics/ingress.mjs";
import {
  classifyPostgresError, createPostgresAgentObservationMigrationSql, createPostgresForwarder, createPostgresGrantsSql, createPostgresQueue, createPostgresSchemaSql,
} from "../../analytics/postgres.mjs";
import { createPostHogSink, derivePostHogEventUuid } from "../../analytics/posthog.mjs";
import { createAgentObservationEvent, createEvent, serializeAnalyticsEvent, serializeEvent } from "../../analytics/schema.mjs";
import { REPORT_SQL } from "./maintenance.mjs";

const TIMEOUT = { timeout: 60_000 };
const noop = () => undefined;

const OWNER = "pgadmin";
const INGRESS = "marque_analytics_ingress";
const WORKER = "marque_analytics_worker";
const READER = "marque_analytics_reader";
const TEST_INGRESS = "marque_analytics_test_ingress";
const TEST_WORKER = "marque_analytics_test_worker";
const OUTSIDERS = ["anon", "authenticated", "outsider"];

const PRODUCTION = { schema: "marque_analytics", ingressRole: INGRESS, workerRole: WORKER, readerRole: READER };
const TEST = { schema: "marque_analytics_test", ingressRole: TEST_INGRESS, workerRole: TEST_WORKER, readerRole: null };
const EVENTS = `${PRODUCTION.schema}.events`;
const TEST_EVENTS = `${TEST.schema}.events`;

// --- Scratch server ----------------------------------------------------------------

const HOMEBREW_BIN = "/opt/homebrew/opt/postgresql@17/bin";
const PG_BIN = process.env.MARQUE_PG_BIN || (existsSync(HOMEBREW_BIN) ? HOMEBREW_BIN : "");
const pgBinary = name => (PG_BIN ? join(PG_BIN, name) : name);
// Without the caller's PG* variables, which could name another server, port or data directory.
const PG_ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PG"))),
  LC_ALL: "C",
};

// A short prefix: the path of a Unix socket has a limit of about 104 bytes on macOS.
const DIR = mkdtempSync(join(tmpdir(), "mqpg-"));
const DATA = join(DIR, "data");
const LOG = join(DIR, "pg.log");
const SOCKET = join(DIR, ".s.PGSQL.5432");

function runPg(name, args, options) {
  return spawnSync(pgBinary(name), args, { env: PG_ENV, stdio: "ignore", timeout: 60_000, ...options });
}

function startServer() {
  assert.ok(Buffer.byteLength(SOCKET) < 95, `the socket path is too long for a Unix socket: ${SOCKET}`);
  const init = runPg(
    "initdb", ["-D", DATA, "--auth=trust", "--no-locale", "--encoding=UTF8", "-U", OWNER],
    { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
  );
  assert.equal(init.status, 0, `initdb failed (${init.error?.code ?? init.status}). Set MARQUE_PG_BIN.\n${init.stderr ?? ""}`);
  // pg_ctl passes these through a shell. Its output is ignored: the server would keep a pipe open.
  const flags = `-c listen_addresses='' -k '${DIR}' -p 5432 -c fsync=off -c max_connections=50`;
  const start = runPg("pg_ctl", ["-D", DATA, "-l", LOG, "-w", "-o", flags, "start"]);
  assert.equal(start.status, 0, `pg_ctl start failed\n${existsSync(LOG) ? readFileSync(LOG, "utf8") : ""}`);
}

/** The server's process, found by its unique data directory, and its children. */
function serverPids() {
  const { stdout } = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const processes = (stdout ?? "").split("\n").map(line => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean)
    .map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
  const roots = processes.filter(({ command }) => command.includes(DATA)).map(({ pid }) => pid);
  return processes.filter(({ pid, ppid }) => roots.includes(pid) || roots.includes(ppid)).map(({ pid }) => pid);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

/**
 * What the guard process runs once its input ends, which is when this process is gone. It tries
 * more than once, because an initdb or pg_ctl that was orphaned may still be at work.
 */
const GUARD_SCRIPT = `
const { spawnSync } = require("node:child_process");
const { existsSync, rmSync } = require("node:fs");
const { GUARD_PG_CTL, GUARD_DIR } = process.env;
let left = 5;
function sweep() {
  if (existsSync(GUARD_DIR + "/data/postmaster.pid")) {
    spawnSync(GUARD_PG_CTL, ["-D", GUARD_DIR + "/data", "-m", "immediate", "-w", "stop"], { stdio: "ignore", timeout: 60000 });
  }
  try { rmSync(GUARD_DIR, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  if (--left > 0) setTimeout(sweep, 500);
}
process.stdin.on("end", sweep).resume();
`;
// The handlers below never run when this process is killed outright, or if it dies while startServer()
// blocks it. The guard has its own session, so that Ctrl-C does not reach it.
const guard = spawn(process.execPath, ["-e", GUARD_SCRIPT], {
  cwd: tmpdir(), detached: true, stdio: ["pipe", "ignore", "ignore"], env: { ...PG_ENV, GUARD_PG_CTL: pgBinary("pg_ctl"), GUARD_DIR: DIR },
});
guard.stdin.on("error", noop);
guard.stdin.unref();
guard.unref();

let cleaned = false;
/** Also runs when a test run is interrupted, so that no server or file outlives it. */
function cleanUp() {
  if (cleaned) return;
  cleaned = true;
  if (existsSync(join(DATA, "postmaster.pid"))) runPg("pg_ctl", ["-D", DATA, "-m", "immediate", "-w", "stop"]);
  // Only if pg_ctl could not stop it.
  for (const pid of serverPids()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  rmSync(DIR, { recursive: true, force: true, maxRetries: 5 });
  guard.kill("SIGKILL"); // last: until here it is still needed
}
process.on("exit", cleanUp);
for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(name, () => process.exit(code));

// --- Client ------------------------------------------------------------------------
// The least of the version 3 protocol that `pg` and postgres.js use too: text values, and an
// unnamed statement and portal for each query.

const PROTOCOL_VERSION = 196_608; // 3.0
const OID = { bool: 16, int8: 20, int2: 21, int4: 23 };

const int16 = value => { const bytes = Buffer.alloc(2); bytes.writeUInt16BE(value); return bytes; };
const int32 = value => { const bytes = Buffer.alloc(4); bytes.writeInt32BE(value); return bytes; };
const cstring = text => Buffer.from(`${text}\0`, "utf8");

/** One message. The startup message is the only one without a type. */
function frame(type, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from(type, "latin1"), int32(body.length + 4), body]);
}

function encodeParam(value) {
  if (value === null || value === undefined) return int32(-1);
  if (!(value instanceof Date) && !["boolean", "number", "bigint", "string"].includes(typeof value)) {
    throw new TypeError("unsupported query parameter");
  }
  const bytes = Buffer.from(value instanceof Date ? value.toISOString() : String(value), "utf8");
  return Buffer.concat([int32(bytes.length), bytes]);
}

function encodeQuery(sql, params) {
  return Buffer.concat([
    frame("P", cstring(""), cstring(sql), int16(0)), // no parameter types: the server infers them
    frame("B", cstring(""), cstring(""), int16(0), int16(params.length), ...params.map(encodeParam), int16(0)),
    frame("D", Buffer.from("P"), cstring("")),
    frame("E", cstring(""), int32(0)),
    frame("S"),
  ]);
}

/** int8 stays text, as in `pg` and postgres.js: a JavaScript number cannot hold them all. */
function decodeValue(oid, text) {
  if (oid === OID.bool) return text === "t";
  return oid === OID.int2 || oid === OID.int4 ? Number(text) : text;
}

function parseFields(body) {
  const fields = [];
  let at = 2;
  for (let left = body.readUInt16BE(0); left > 0; left -= 1) {
    const end = body.indexOf(0, at);
    fields.push({ name: body.toString("utf8", at, end), oid: body.readUInt32BE(end + 7) });
    at = end + 19;
  }
  return fields;
}

function parseRow(body, fields) {
  const row = {};
  let at = 2;
  for (const { name, oid } of fields) {
    const length = body.readInt32BE(at);
    at += 4;
    row[name] = length === -1 ? null : decodeValue(oid, body.toString("utf8", at, at + length));
    at += Math.max(0, length);
  }
  return row;
}

function parseError(body) {
  const fields = Object.fromEntries(body.toString("utf8").split("\0").filter(Boolean).map(field => [field[0], field.slice(1)]));
  return Object.assign(new Error(fields.M), { name: "PostgresError", severity: fields.V ?? fields.S, code: fields.C, detail: fields.D });
}

/** One session. Its queries run one after another, and an error leaves it usable. */
async function openConnection({ user, database = "postgres" }) {
  const socket = createConnection({ path: SOCKET });
  const closed = new Promise(resolve => { socket.once("close", resolve); });
  let buffered = Buffer.alloc(0);
  let active = null; // the command that waits for ReadyForQuery
  let lastError = null; // why the session ended
  let backendPid = null;

  const handlers = {
    R(body) {
      if (body.readInt32BE(0) !== 0) throw new Error("the server asks for a password");
    },
    K(body) { backendPid = body.readInt32BE(0); },
    T(body) { active.fields = parseFields(body); },
    D(body) { active.rows.push(parseRow(body, active.fields)); },
    C(body) {
      const tag = body.toString("utf8", 0, body.length - 1);
      active.results.push({ command: tag.split(" ")[0], rowCount: Number(/\d+$/.exec(tag)?.[0] ?? 0), rows: active.rows });
      Object.assign(active, { fields: [], rows: [] });
    },
    E(body) {
      const error = parseError(body);
      if (active) active.error ??= error;
      else lastError ??= error;
    },
    Z() {
      const { resolve, reject, error, results } = active;
      active = null;
      if (error) reject(error);
      else resolve(results);
    },
  };
  // Nothing to do for: parse, bind, no data, empty query, parameter status, notice, notification.
  for (const type of ["1", "2", "n", "I", "S", "N", "A"]) handlers[type] = noop;

  socket.on("data", chunk => {
    try {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 5 && buffered.length >= buffered.readInt32BE(1) + 1) {
        const end = buffered.readInt32BE(1) + 1;
        const [type, body] = [String.fromCharCode(buffered[0]), buffered.subarray(5, end)];
        buffered = buffered.subarray(end);
        if (!handlers[type]) throw new Error(`unexpected message ${type}`);
        handlers[type](body);
      }
    } catch (error) {
      socket.destroy(error);
    }
  });
  socket.on("error", error => { lastError ??= error; });
  const endedError = () => lastError ?? Object.assign(new Error("the connection is closed"), { code: "ECONNRESET" });
  socket.on("close", () => {
    active?.reject(active.error ?? endedError());
    active = null;
  });

  const roundTrip = bytes => new Promise((resolve, reject) => {
    if (socket.destroyed || socket.writableEnded) return reject(endedError());
    active = { resolve, reject, error: null, results: [], fields: [], rows: [] };
    return socket.write(bytes);
  });
  let previous = Promise.resolve();
  const send = bytes => {
    const next = previous.then(() => roundTrip(bytes));
    previous = next.catch(noop);
    return next;
  };

  const settings = { user, database, client_encoding: "UTF8", TimeZone: "UTC" };
  await send(frame("", int32(PROTOCOL_VERSION), ...Object.entries(settings).flat().map(cstring), Buffer.alloc(1)));
  return {
    backendPid,
    /** One parameterized statement. Resolves to `{ command, rowCount, rows }`, like `pg`. */
    async query(sql, params = []) {
      const results = await send(encodeQuery(sql, params));
      return results[0] ?? { command: "", rowCount: 0, rows: [] };
    },
    /** Any number of statements, without parameters. Resolves to a result for each. */
    exec: async sql => send(frame("Q", cstring(sql))),
    async close() {
      if (!socket.destroyed) socket.end(frame("X"));
      await closed;
    },
  };
}

/**
 * A client like `pg`'s that has a new session for each query, and ends it afterwards. Nothing
 * survives from one statement to the next, which is the least a transaction pooler promises.
 */
function createPoolerClient({ user, database }) {
  const backendPids = [];
  return {
    backendPids,
    async query(sql, params) {
      const connection = await openConnection({ user, database });
      backendPids.push(connection.backendPid);
      try {
        return await connection.query(sql, params);
      } finally {
        await connection.close();
      }
    },
  };
}

/** The same with postgres.js's method, which resolves to a bare array of rows. */
function createUnsafeClient(options) {
  const pooler = createPoolerClient(options);
  return { backendPids: pooler.backendPids, unsafe: async (sql, params) => (await pooler.query(sql, params)).rows };
}

// --- Helpers -----------------------------------------------------------------------

/** The owner's session, for setup and for looking at what is really stored. */
let admin;

/** Create or repeat everything the owner runs once. */
async function install() {
  for (const { schema, ...roles } of [PRODUCTION, TEST]) {
    await admin.exec(createPostgresSchemaSql({ schema }));
    await admin.exec(createPostgresGrantsSql({ schema, ...roles }));
  }
}

/** Installed and empty, so that each test can also run alone. */
async function reset() {
  await install();
  await admin.exec(`TRUNCATE ${EVENTS}, ${TEST_EVENTS}`);
}

const makeKey = () => `live-${randomUUID()}`;

const makeEvent = (fields = {}) => createEvent({
  ts: "2026-12-23T10:00:00Z", environment: "production", adapter: "vercel", page: "/pricing", reader: "ChatGPT-User",
  result: "compact", reason: "optimized", htmlBytesBefore: 120_000, htmlBytesAfter: 30_000, ...fields,
});

const commit = (queue, key, event = makeEvent()) => queue.commit(key, serializeEvent(event), event);

/** Store new events in order. Resolves to `{ key, id, event }` for each. */
async function commitAll(queue, events) {
  const stored = [];
  for (const event of events) {
    const key = makeKey();
    const { status, id } = await commit(queue, key, event);
    assert.equal(status, "created");
    stored.push({ key, id, event });
  }
  return stored;
}

const productionQueue = (user, options) =>
  createPostgresQueue({ client: createPoolerClient({ user }), environment: "production", ...options });

async function rowOf(key, table = EVENTS) {
  const { rows } = await admin.query(`SELECT * FROM ${table} WHERE idempotency_key = $1`, [key]);
  assert.equal(rows.length, 1, "one row for each key");
  return rows[0];
}

async function countRows(table = EVENTS) {
  return Number((await admin.query(`SELECT count(*) AS n FROM ${table}`)).rows[0].n);
}

/** Only the listed fields of an object. */
const pick = (object, expected) => Object.fromEntries(Object.keys(expected).map(name => [name, object[name]]));
const assertFields = (object, expected, message) => assert.deepEqual(pick(object, expected), expected, message);

const refusal = (reason, retryable = false) => ({ ok: false, reason, retryable });
/** deepEqual that also accepts a frozen object. */
const assertResult = (actual, expected, message) => assert.deepEqual({ ...actual }, expected, message);

async function assertDenied(client, sql, params) {
  const outcome = await client.query(sql, params).then(() => "allowed", error => error.code);
  assert.equal(outcome, "42501", `must be denied: ${sql}`);
}

/** Wait until a session really waits for a lock that `pid` holds. */
async function waitForBlockedBy(pid) {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline; await delay(5)) {
    const { rows } = await admin.query("SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [pid]);
    if (rows.length > 0) return;
  }
  assert.fail("no session waits for the open transaction");
}

/** A stand-in for PostHog's capture endpoint. `script` gives a page the statuses to answer first, then 200. */
async function startPostHog(script) {
  const requests = [];
  const remaining = new Map(Object.entries(script).map(([page, statuses]) => [page, [...statuses]]));
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req.setEncoding("utf8")) text += chunk;
    const body = JSON.parse(text);
    const page = body.properties.marque_page;
    const status = remaining.get(page)?.shift() ?? 200;
    requests.push({ method: req.method, url: req.url, page, status, body });
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { status: 1 } : { type: status === 400 ? "validation_error" : "server_error" }));
  });
  await new Promise((resolve, reject) => { server.once("error", reject).listen(0, "127.0.0.1", resolve); });
  return {
    host: `http://127.0.0.1:${server.address().port}`,
    requests,
    uuidsFor: page => requests.filter(request => request.page === page).map(({ body }) => body.uuid),
    async close() {
      const done = new Promise(resolve => { server.close(resolve); });
      server.closeAllConnections();
      await done;
    },
  };
}

// --- Lifecycle ---------------------------------------------------------------------

before(async () => {
  startServer();
  admin = await openConnection({ user: OWNER });
  const roles = [INGRESS, WORKER, READER, TEST_INGRESS, TEST_WORKER, ...OUTSIDERS];
  await admin.exec(roles.map(role => `CREATE ROLE ${role} LOGIN;`).join("\n"));
}, TIMEOUT);

after(async () => {
  await admin?.close();
  const pids = serverPids();
  cleanUp();
  assert.deepEqual(pids.filter(isAlive), [], "no server process is left");
  assert.deepEqual(serverPids(), [], "no server process is left");
  assert.equal(existsSync(DIR), false, "no file is left");
  if (guard.exitCode === null && guard.signalCode === null) await once(guard, "exit");
  assert.equal(isAlive(guard.pid), false, "the guard is gone too");
}, TIMEOUT);

// --- Tests -------------------------------------------------------------------------

test("the harness: a private socket, typed values, and a session that survives errors", TIMEOUT, async t => {
  const { rows: [server] } = await admin.query(
    "SELECT current_setting('server_version') AS version, current_setting('listen_addresses') AS tcp, current_setting('unix_socket_directories') AS dir",
  );
  t.diagnostic(`PostgreSQL ${server.version}`);
  assertFields(server, { tcp: "", dir: DIR }, "no TCP port");

  const connection = await openConnection({ user: "outsider" });
  try {
    const values = "SELECT $1::text AS t, $2::text AS n, $3::bool AS yes, $4::bool AS no, $5::int4 AS i, $6::int8 AS big, $7::timestamptz AS at, $8::numeric AS dec, $9::int2 AS small";
    const params = ["naïve ✓ 'quoted'", null, true, false, -7, 9007199254740993n, new Date("2026-12-23T10:00:00.250Z"), 1.5, 503];
    assert.deepEqual((await connection.query(values, params)).rows, [{
      t: "naïve ✓ 'quoted'", n: null, yes: true, no: false, i: -7, big: "9007199254740993", at: "2026-12-23 10:00:00.25+00", dec: "1.5", small: 503,
    }]);
    // The next replies must still belong to their own queries after an error in either protocol.
    await assert.rejects(connection.query("SELECT 1 / $1::int", [0]), { code: "22012" });
    await assert.rejects(connection.exec("SELECT 1; SELECT nope; SELECT 3"), { code: "42703" });
    const both = await Promise.all([connection.query("SELECT 'a' AS x"), connection.query("SELECT 'b' AS x")]);
    assert.deepEqual(both.map(({ rows }) => rows[0].x), ["a", "b"]);
    assert.deepEqual((await connection.exec("SELECT 1 AS x; SELECT 2 AS x")).map(({ rows }) => rows[0].x), [1, 2]);
  } finally {
    await connection.close();
  }
  await assert.rejects(openConnection({ user: "nobody_here" }), { code: "28000" });

  const pooler = createPoolerClient({ user: "outsider" });
  await pooler.query("SET application_name = 'sticky'");
  assert.notEqual((await pooler.query("SELECT current_setting('application_name') AS name")).rows[0].name, "sticky");
  assert.equal(new Set(pooler.backendPids).size, 2, "a new session for each query");
});

test("schema and grants repeat without errors and keep both schemas private", TIMEOUT, async () => {
  await install();
  await install();

  const schemas = [PRODUCTION.schema, TEST.schema];
  const { rows: tables } = await admin.query(
    "SELECT schemaname, tablename, rowsecurity FROM pg_tables WHERE schemaname IN ($1, $2) ORDER BY schemaname", schemas,
  );
  assert.deepEqual(tables, schemas.map(schemaname => ({ schemaname, tablename: "events", rowsecurity: false })));
  assert.deepEqual((await admin.query("SELECT * FROM pg_policies WHERE schemaname IN ($1, $2)", schemas)).rows, []);

  const assertPrivate = async () => {
    for (const role of OUTSIDERS) {
      const client = createPoolerClient({ user: role });
      for (const [schema, table] of [[PRODUCTION.schema, EVENTS], [TEST.schema, TEST_EVENTS]]) {
        await assertDenied(client, `SELECT * FROM ${table}`);
        await assertDenied(client, `INSERT INTO ${table} DEFAULT VALUES`);
        await assertDenied(client, `UPDATE ${table} SET updated_at = now()`);
        await assertDenied(client, `DELETE FROM ${table}`);
        // Refused by the schema above, so check that the table itself grants nothing either.
        const { rows: [granted] } = await admin.query(
          `SELECT has_schema_privilege($1::text, $2::text, 'USAGE, CREATE') AS on_schema,
             has_table_privilege($1::text, $3::text, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') AS on_table,
             has_any_column_privilege($1::text, $3::text, 'SELECT, INSERT, UPDATE, REFERENCES') AS on_column`,
          [role, schema, table],
        );
        assert.deepEqual(granted, { on_schema: false, on_table: false, on_column: false }, `${role} on ${table}`);
      }
    }
  };
  await assertPrivate();

  // A host's default privileges can open a new table. Repeating the grants closes it again.
  for (const [schema, table] of [[PRODUCTION.schema, EVENTS], [TEST.schema, TEST_EVENTS]]) {
    await admin.exec(`GRANT ALL ON SCHEMA ${schema} TO PUBLIC, anon, authenticated; GRANT ALL ON TABLE ${table} TO PUBLIC, anon, authenticated;`);
  }
  assert.deepEqual((await createPoolerClient({ user: "outsider" }).query(`SELECT * FROM ${EVENTS}`)).rows, [], "open before the repair");
  await install();
  await assertPrivate();
});

const INGRESS_COLUMNS = [
  "idempotency_key", "payload_sha256", "schema_version", "event_ts", "environment", "adapter", "page", "reader", "result", "reason",
  "html_bytes_before", "html_bytes_after", "canonical_event",
];
const IMMUTABLE_COLUMNS = [...INGRESS_COLUMNS, "received_at"];
/** What the ingress role must not set, with a value that a forger would choose. */
const FORGED_VALUES = {
  received_at: "now() - interval '1 year'",
  delivery_state: "'delivered'",
  delivery_count: "1",
  available_at: "now() + interval '1 year'",
  lease_owner: "'forger'",
  lease_token: "'forged-token'",
  lease_expires_at: "now() + interval '1 year'",
  delivered_at: "now()",
  dead_lettered_at: "now()",
  last_error_reason: "'forged'",
  last_error_status: "500",
  dead_letter_poison: "TRUE",
  dead_letter_exhausted: "TRUE",
  updated_at: "now()",
};

test("each role can do its own job and nothing else", TIMEOUT, async t => {
  await reset();
  const { rows } = await admin.query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'events'", [PRODUCTION.schema],
  );
  assert.deepEqual(
    rows.map(row => row.column_name).sort(), ["id", ...INGRESS_COLUMNS, ...Object.keys(FORGED_VALUES)].sort(),
    "every column of the table is covered below",
  );

  await t.test("ingress stores events and cannot read, change, forge or delete them", async () => {
    const client = createPoolerClient({ user: INGRESS });
    const queue = createPostgresQueue({ client, environment: "production" });
    const [{ key, id }] = await commitAll(queue, [makeEvent()]);
    assertFields(await rowOf(key), { id, delivery_state: "pending", delivery_count: 0, canonical_event: serializeEvent(makeEvent()) });

    const insert = (extra = "", value = "") => {
      const values = [
        makeKey(), "a".repeat(64), "marque.response.v1", "2026-12-23T10:00:00Z", "production", "vercel", "/pricing", "ChatGPT-User",
        "compact", "optimized", 2, 1, "{}",
      ];
      const columns = [...INGRESS_COLUMNS, ...(extra ? [extra] : [])].join(", ");
      const placeholders = [...values.map((_, i) => `$${i + 1}`), ...(value ? [value] : [])].join(", ");
      return [`INSERT INTO ${EVENTS} (${columns}) ${extra === "id" ? "OVERRIDING SYSTEM VALUE " : ""}VALUES (${placeholders})`, values];
    };
    assert.equal((await client.query(...insert())).rowCount, 1, "the same INSERT is allowed without a forged column");
    for (const [column, value] of Object.entries({ id: "999", ...FORGED_VALUES })) await assertDenied(client, ...insert(column, value));

    await assertDenied(client, `UPDATE ${EVENTS} SET delivery_state = 'delivered'`);
    await assertDenied(client, `DELETE FROM ${EVENTS}`);
    await assertDenied(client, `TRUNCATE ${EVENTS}`);
    await assertDenied(client, `SELECT canonical_event FROM ${EVENTS}`);
    await assertDenied(client, `SELECT * FROM ${EVENTS}`);
    await assertDenied(client, `SELECT id FROM ${TEST_EVENTS}`);
    await assertDenied(client, `INSERT INTO ${TEST_EVENTS} (idempotency_key) VALUES ('forged-key')`);
    const elsewhere = createPostgresQueue({ client, schema: TEST.schema, environment: "test" });
    assertResult(
      await commit(elsewhere, makeKey(), makeEvent({ environment: "test" })),
      { status: "failed", reason: "queue_auth_failed", retryable: false },
    );
    assert.equal(await countRows(), 2);
    assert.equal(await countRows(TEST_EVENTS), 0);
  });

  await t.test("worker leases and settles events and cannot change or delete them", async () => {
    await reset();
    const [first, second] = await commitAll(productionQueue(INGRESS), [makeEvent(), makeEvent({ page: "/docs" })]);
    const stored = await rowOf(first.key);
    const client = createPoolerClient({ user: WORKER });
    const queue = createPostgresQueue({ client, consumer: "worker-a", environment: "production" });

    const [message] = await queue.receive({ maxMessages: 1 });
    assertFields(message, { id: first.id, idempotencyKey: first.key, deliveryCount: 1, reclaimed: false });
    assert.deepEqual({ ...message.event }, first.event);
    assertResult(await queue.nack(message, { delayMs: 0, reason: "server_error", status: 503 }), { ok: true });
    const [again] = await queue.claimPending({ maxMessages: 1 });
    assertFields(again, { id: first.id, deliveryCount: 2, reclaimed: true });
    assertResult(await queue.ack(again), { ok: true, ackedCount: 1 });
    const [other] = await queue.receive();
    assertResult(
      await queue.deadLetter(other, { reason: "server_error", status: 503, exhausted: true }), { ok: true, messageId: second.id, acked: true },
    );
    assertFields(await queue.inspect(), { pendingCount: 0, leasedCount: 0, deliveredCount: 1, deadLetterCount: 1, exhaustedDeadLetterCount: 1 });
    assertResult(await queue.replayDeadLetters(), { ok: true, replayedCount: 1, replayedIds: [second.id] });
    assertFields(await rowOf(second.key), { delivery_state: "pending", delivery_count: 0 });

    await assertDenied(client, `INSERT INTO ${EVENTS} (idempotency_key) VALUES ('forged-key')`);
    await assertDenied(client, `DELETE FROM ${EVENTS}`);
    await assertDenied(client, `TRUNCATE ${EVENTS}`);
    for (const column of IMMUTABLE_COLUMNS) await assertDenied(client, `UPDATE ${EVENTS} SET ${column} = ${column}`);
    await assertDenied(client, `UPDATE ${EVENTS} SET id = DEFAULT`);
    const lastWeek = new Date(Date.now() - 7 * 86_400_000);
    assertResult(await queue.pruneDelivered({ before: lastWeek }), refusal("queue_auth_failed"));
    await assertDenied(client, `SELECT * FROM ${TEST_EVENTS}`);
    await assertDenied(client, `UPDATE ${TEST_EVENTS} SET delivery_state = 'pending'`);
    assertFields(await rowOf(first.key), pick(stored, Object.fromEntries(IMMUTABLE_COLUMNS.map(name => [name, null]))));
    assert.equal(new Set(client.backendPids).size, client.backendPids.length, "no two statements shared a session");
  });

  await t.test("reader only reads", async () => {
    const client = createPoolerClient({ user: READER });
    const queue = createPostgresQueue({ client, environment: "production" });
    assertFields(await queue.inspect(), { pendingCount: 1, deliveredCount: 1 });
    assert.equal((await client.query(`SELECT page, canonical_event FROM ${EVENTS}`)).rows.length, 2);
    await assertDenied(client, `INSERT INTO ${EVENTS} (idempotency_key) VALUES ('forged-key')`);
    await assertDenied(client, `UPDATE ${EVENTS} SET delivery_state = 'pending'`);
    await assertDenied(client, `DELETE FROM ${EVENTS}`);
    await assertDenied(client, `SELECT * FROM ${TEST_EVENTS}`);
  });

  await t.test("the test roles work on the test schema only", async () => {
    const [ingress, worker] = [TEST_INGRESS, TEST_WORKER].map(user => createPoolerClient({ user }));
    const options = { schema: TEST.schema, environment: "test" };
    const [{ key, id }] = await commitAll(createPostgresQueue({ client: ingress, ...options }), [makeEvent({ environment: "test" })]);
    const queue = createPostgresQueue({ client: worker, consumer: "test-worker", ...options });
    const [message] = await queue.receive();
    assert.equal(message.id, id);
    assertResult(await queue.ack(message), { ok: true, ackedCount: 1 });
    assert.equal((await rowOf(key, TEST_EVENTS)).delivery_state, "delivered");

    for (const client of [ingress, worker]) {
      await assertDenied(client, `SELECT id FROM ${EVENTS}`);
      await assertDenied(client, `INSERT INTO ${EVENTS} (idempotency_key) VALUES ('forged-key')`);
      await assertDenied(client, `UPDATE ${EVENTS} SET delivery_state = 'pending'`);
      await assertDenied(client, `DELETE FROM ${EVENTS}`);
    }
  });
});

test("ingress acknowledges, recognizes repeats after delivery, and refuses conflicts", TIMEOUT, async t => {
  await reset();
  const queue = productionQueue(INGRESS); // without a consumer

  await t.test("over HTTP", async () => {
    await assert.rejects(queue.receive(), { code: "queue_misconfigured" });
    const token = "live-ingress-token-4f1d";
    const handler = createAnalyticsIngressHandler({
      store: queue, token, allowedEnvironments: ["production"], allowedAdapters: ["vercel"], allowedPages: ["/pricing"],
    });
    const responses = [];
    const send = async (event, key, bearer = token) => {
      const sink = createHttpSink({
        url: "https://ingest.example.com/events", token: bearer, maxRetries: 0,
        async fetch(url, init) {
          const response = await handler(new Request(url, init));
          responses.push({ status: response.status, echoed: response.headers.get("Idempotency-Key") });
          return response;
        },
      });
      const { ok, reason } = await sink(event, { idempotencyKey: key });
      return { ok, reason, ...responses.at(-1) };
    };

    const [key, event] = [makeKey(), makeEvent()];
    const other = makeEvent({ htmlBytesAfter: 29_999 });
    const [created, duplicate] = [201, 200].map(status => ({ ok: true, reason: "ack", status, echoed: key }));
    const conflict = { ok: false, reason: "client_error", status: 409, echoed: null };
    assert.deepEqual(await send(event, key, "wrong-token"), { ok: false, reason: "auth_failed", status: 401, echoed: null });
    assert.equal(await countRows(), 0, "nothing is stored for a caller without the token");
    assert.deepEqual(await send(event, key), created);
    assert.deepEqual(await send(event, key), duplicate);
    assert.deepEqual(await send(other, key), conflict);

    const worker = productionQueue(WORKER, { consumer: "worker-a" });
    const [message] = await worker.receive();
    assert.equal(message.idempotencyKey, key);
    assertResult(await worker.ack(message), { ok: true, ackedCount: 1 });
    const delivered = await rowOf(key);
    assert.equal(delivered.delivery_state, "delivered");

    assert.deepEqual(await send(event, key), duplicate);
    assert.deepEqual(await send(other, key), conflict);
    assert.deepEqual(await rowOf(key), delivered, "neither changed the row");
    assert.deepEqual(await worker.receive(), []);
    assert.deepEqual(await worker.claimPending(), []);
    assert.equal(await countRows(), 1);
  });

  // The first transaction stays open while a second session stores the same key.
  const races = [
    ["the same event", { end: "COMMIT", event: makeEvent(), expect: id => ({ status: "duplicate", id }) }],
    ["another event", { end: "COMMIT", event: makeEvent({ htmlBytesAfter: 1 }), expect: () => ({ status: "conflict" }) }],
    ["an event that is rolled back", { end: "ROLLBACK", event: makeEvent({ htmlBytesAfter: 1 }), expect: (_, id) => ({ status: "created", id }) }],
  ];
  for (const [name, { end, event, expect }] of races) {
    await t.test(`while an open transaction holds the key: ${name}`, async () => {
      const key = makeKey();
      const holder = await openConnection({ user: INGRESS });
      try {
        await holder.exec("BEGIN");
        const first = await commit(createPostgresQueue({ client: holder, environment: "production" }), key);
        assert.equal(first.status, "created");
        let settled = false;
        const pending = commit(queue, key, event).finally(() => { settled = true; });
        await waitForBlockedBy(holder.backendPid);
        await delay(40);
        assert.equal(settled, false, "waits for the open transaction");
        await holder.exec(end);
        const second = await pending;
        const row = await rowOf(key);
        assertResult(second, expect(first.id, row.id));
        assert.equal(row.canonical_event, serializeEvent(end === "COMMIT" ? makeEvent() : event));
      } finally {
        await holder.close();
      }
    });
  }

  await t.test("eight at once", async () => {
    const key = makeKey();
    const results = await Promise.all(Array.from({ length: 8 }, () => commit(queue, key)));
    assert.deepEqual(results.map(({ status }) => status).sort(), ["created", ...Array(7).fill("duplicate")]);
    assert.deepEqual([...new Set(results.map(({ id }) => id))], [(await rowOf(key)).id]);
  });
});

test("workers take different events, and a stale worker cannot settle a reclaimed one", TIMEOUT, async t => {
  const [a, b] = ["worker-a", "worker-b"].map(consumer => productionQueue(WORKER, { consumer }));
  const ids = messages => messages.map(({ id }) => id);
  const byNumber = (x, y) => Number(x) - Number(y);

  await t.test("two receive at once", async () => {
    await reset();
    const stored = await commitAll(productionQueue(INGRESS), Array(6).fill(makeEvent()));
    const batches = await Promise.all([a, b].map(queue => queue.receive({ maxMessages: 3 })));
    assert.deepEqual(batches.map(batch => batch.length), [3, 3]);
    assert.deepEqual(batches.flatMap(ids).sort(byNumber), ids(stored));
  });

  await t.test("one receives while the other's transaction is still open", async () => {
    await reset();
    const stored = await commitAll(productionQueue(INGRESS), Array(6).fill(makeEvent()));
    const holder = await openConnection({ user: WORKER });
    try {
      await holder.exec("BEGIN");
      const held = await createPostgresQueue({ client: holder, consumer: "worker-a", environment: "production" }).receive({ maxMessages: 3 });
      // Without SKIP LOCKED this would wait for the COMMIT below, which comes only after it.
      const free = await b.receive({ maxMessages: 6, signal: AbortSignal.timeout(5_000) });
      await holder.exec("COMMIT");
      assert.deepEqual([held, free].map(batch => ids(batch).sort(byNumber)), [ids(stored).slice(0, 3), ids(stored).slice(3)]);
    } finally {
      await holder.close();
    }
  });

  for (const [name, claimer] of [["another worker", "worker-b"], ["a worker of the same name", "worker-a"]]) {
    await t.test(`${name} reclaims an expired lease`, async () => {
      await reset();
      const [{ key, id }] = await commitAll(productionQueue(INGRESS), [makeEvent()]);
      const crashed = productionQueue(WORKER, { consumer: "worker-a", leaseMs: 120 });
      const next = productionQueue(WORKER, { consumer: claimer });
      const [stale] = await crashed.receive();
      assert.deepEqual(await next.claimPending(), [], "the lease is still valid");
      await delay(180);
      assert.equal((await next.inspect()).expiredLeaseCount, 1);
      const [reclaimed] = await next.claimPending();
      assertFields(reclaimed, { id, idempotencyKey: key, deliveryCount: 2, reclaimed: true });
      assert.notEqual(reclaimed.receipt.leaseToken, stale.receipt.leaseToken);

      const held = await rowOf(key);
      assertFields(held, { delivery_state: "leased", lease_owner: claimer, lease_token: reclaimed.receipt.leaseToken });
      for (const settle of [() => crashed.ack(stale), () => crashed.nack(stale), () => crashed.deadLetter(stale, {})]) {
        assertResult(await settle(), refusal("queue_lease_lost"));
      }
      assert.deepEqual(await rowOf(key), held, "the stale worker changed nothing");
      assertResult(await next.ack(reclaimed), { ok: true, ackedCount: 1 });
      assert.equal((await rowOf(key)).delivery_state, "delivered");
    });
  }
});

for (const [name, createClient] of [["pg-style query()", createPoolerClient], ["postgres.js-style unsafe()", createUnsafeClient]]) {
  test(`the forwarder retries, dead-letters, replays and prunes through a ${name} client`, TIMEOUT, async t => {
    await reset();
    const open = (user, options) => createPostgresQueue({ client: createClient({ user }), environment: "production", ...options });
    const posthog = await startPostHog({ "/flaky": [503], "/exhausted": [503, 503], "/poison": [400] });
    try {
      const ingress = open(INGRESS);
      const worker = open(WORKER, { consumer: "worker-a", leaseMs: 10_000 });
      const forwarderOptions = {
        sink: createPostHogSink({
          host: posthog.host, token: "phc_live_harness", siteId: "example.com", environment: "production", allowLoopbackHttp: true, maxRetries: 0,
        }),
        environment: "production", maxDeliveries: 2, defaultRetryDelayMs: 50, maxRetryDelayMs: 100, includeInspect: true,
      };
      assert.throws(() => createPostgresForwarder({ ...forwarderOptions, queue: open(WORKER) }), { name: "TypeError", message: /"consumer"/ });
      const forwarder = createPostgresForwarder({ ...forwarderOptions, queue: worker });

      const [flaky, exhausted, poison] = await commitAll(ingress, ["/flaky", "/exhausted", "/poison"].map(page => makeEvent({ page })));
      const assertStats = async (stats, expected) => {
        const all = {
          pendingCount: 0, readyCount: 0, leasedCount: 0, expiredLeaseCount: 0, deliveredCount: 0, deadLetterCount: 0,
          poisonDeadLetterCount: 0, exhaustedDeadLetterCount: 0, ...expected,
        };
        assertFields(stats, all);
        assertFields(await worker.inspect(), all);
      };

      await t.test("a first 503 is scheduled again and a 400 is set aside", async () => {
        assertFields(await forwarder.runOnce({ includeInspect: false }), { ok: true, stopReason: "drained", received: 3, delivered: 0, retried: 2, deadLettered: 1 });
        for (const { key } of [flaky, exhausted]) {
          assertFields(await rowOf(key), {
            delivery_state: "pending", delivery_count: 1, last_error_reason: "server_error", last_error_status: 503, lease_token: null, delivered_at: null,
          });
        }
        const { rows } = await admin.query(`SELECT extract(epoch FROM available_at - updated_at)::float8 AS s FROM ${EVENTS} WHERE delivery_state = 'pending'`);
        assert.deepEqual(rows.map(({ s }) => Number(s)), [0.05, 0.05], "due after the retry delay");
        assertFields(await rowOf(poison.key), {
          delivery_state: "dead_letter", dead_letter_poison: true, dead_letter_exhausted: false, last_error_reason: "client_error", last_error_status: 400,
        });
      });

      await t.test("the second attempt delivers one and exhausts the other", async () => {
        await delay(60);
        const summary = await forwarder.runOnce();
        assertFields(summary, { ok: true, received: 0, reclaimed: 2, delivered: 1, retried: 0, deadLettered: 1 });
        const row = await rowOf(flaky.key);
        assertFields(row, { delivery_state: "delivered", delivery_count: 2, last_error_reason: null, last_error_status: null, lease_token: null });
        assert.notEqual(row.delivered_at, null);
        assertFields(await rowOf(exhausted.key), {
          delivery_state: "dead_letter", delivery_count: 2, dead_letter_exhausted: true, dead_letter_poison: false,
          last_error_reason: "server_error", last_error_status: 503,
        });
        await assertStats(summary.queueStats, { deliveredCount: 1, deadLetterCount: 2, poisonDeadLetterCount: 1, exhaustedDeadLetterCount: 1 });
        assert.equal(summary.queueStats.oldestUndeliveredAgeMs, null);
        assert.match(summary.queueStats.lastDeliveredAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      });

      await t.test("a replay skips the poison event and keeps the key and UUID", async () => {
        assertResult(await worker.replayDeadLetters(), { ok: true, replayedCount: 1, replayedIds: [exhausted.id] });
        assertFields(await rowOf(exhausted.key), {
          id: exhausted.id, delivery_state: "pending", delivery_count: 0, dead_lettered_at: null, dead_letter_exhausted: false, last_error_status: null,
        });
        assert.equal((await rowOf(poison.key)).delivery_state, "dead_letter");
        const summary = await forwarder.runOnce();
        assertFields(summary, { ok: true, received: 1, reclaimed: 0, delivered: 1 });
        await assertStats(summary.queueStats, { deliveredCount: 2, deadLetterCount: 1, poisonDeadLetterCount: 1 });

        for (const [{ key, event }, attempts] of [[flaky, 2], [exhausted, 3], [poison, 1]]) {
          assert.deepEqual(posthog.uuidsFor(event.page), Array(attempts).fill(await derivePostHogEventUuid(key)), event.page);
        }
        for (const { method, url, body } of posthog.requests) {
          assert.deepEqual([method, url, body.api_key], ["POST", "/i/v0/e/", "phc_live_harness"]);
          assertFields(body.properties, { $process_person_profile: false, marque_site: "example.com", marque_environment: "production" });
        }
      });

      await t.test("a prune by the owner deletes only old delivered events", async () => {
        const [leased] = await commitAll(ingress, [makeEvent({ page: "/leased" })]);
        assert.deepEqual((await worker.receive()).map(({ id }) => id), [leased.id]);
        const [pending] = await commitAll(ingress, [makeEvent({ page: "/pending" })]);
        const left = async () => (await admin.query(`SELECT id FROM ${EVENTS} ORDER BY id`)).rows.map(({ id }) => id);
        const all = [flaky, exhausted, poison, leased, pending].map(({ id }) => id);
        const owner = open(OWNER);

        assertResult(await owner.pruneDelivered({ before: new Date() }), refusal("queue_rejected"));
        const yesterday = new Date(Date.now() - 86_400_000);
        assertResult(await owner.pruneDelivered({ before: yesterday }), { ok: true, deletedCount: 0 });
        assert.deepEqual(await left(), all);

        // Everything arrived long ago, but "/exhausted" was delivered only now.
        await admin.exec(`UPDATE ${EVENTS} SET received_at = now() - interval '10 days', dead_lettered_at = dead_lettered_at - interval '9 days'`);
        await admin.query(`UPDATE ${EVENTS} SET delivered_at = now() - interval '9 days' WHERE id = $1`, [flaky.id]);
        assertResult(await owner.pruneDelivered({ before: yesterday }), { ok: true, deletedCount: 1 });
        assert.deepEqual(await left(), all.slice(1));
        assertResult(await owner.pruneDelivered({ before: yesterday, includeDeadLetter: true }), { ok: true, deletedCount: 1 });
        assert.deepEqual(await left(), [exhausted, leased, pending].map(({ id }) => id), "undelivered events always stay");
        assert.equal((await rowOf(leased.key)).delivery_state, "leased");
        assert.equal((await rowOf(pending.key)).delivery_state, "pending");
      });
    } finally {
      await posthog.close();
    }
  });
}

test("a real statement timeout is a temporary queue_timeout", TIMEOUT, async () => {
  await reset();
  const client = createPoolerClient({ user: INGRESS });
  const queue = createPostgresQueue({ client, environment: "production" });
  const holder = await openConnection({ user: INGRESS });
  await admin.exec(`ALTER ROLE ${INGRESS} SET statement_timeout = '50ms'`);
  try {
    const error = await client.query("SELECT pg_sleep(0.2)").then(() => assert.fail("must time out"), reason => reason);
    assert.equal(error.code, "57014");
    assertResult(classifyPostgresError(error), refusal("queue_timeout", true));

    // The same through commit(), which waits here for a key that an open transaction holds.
    const key = makeKey();
    await holder.exec("BEGIN");
    assert.equal((await commit(createPostgresQueue({ client: holder, environment: "production" }), key)).status, "created");
    assertResult(await commit(queue, key), { status: "failed", reason: "queue_timeout", retryable: true });
    await holder.exec("COMMIT");
    assert.equal((await commit(queue, key)).status, "duplicate", "a retry with the same key is safe");
  } finally {
    await holder.close();
    await admin.exec(`ALTER ROLE ${INGRESS} RESET statement_timeout`);
  }
});

// --- Events with metrics --------------------------------------------------------------

/** Both schemas from nothing, with the files that an owner runs: only the passwords are filled in. */
async function installFromFiles() {
  const read = name => readFileSync(new URL(name, import.meta.url), "utf8");
  const roles = read("./roles.sql").replaceAll("'<REPLACE_WITH_STRONG_RANDOM_PASSWORD>'", () => `'${randomBytes(32).toString("hex")}'`);
  const owner = await openConnection({ user: OWNER });
  try {
    await owner.exec(`DROP SCHEMA IF EXISTS ${PRODUCTION.schema}, ${TEST.schema} CASCADE`);
    await owner.exec(read("./schema.sql"));
    await owner.exec(createPostgresSchemaSql({ schema: TEST.schema })); // as the end of schema.sql says
    await owner.exec(roles);
  } finally {
    await owner.close();
  }
}

/** A table's columns, constraints, indexes and grants. */
async function describeTable(table = EVENTS) {
  const { rows } = await admin.query(
    `SELECT 'column' AS kind, attname::text AS name, concat_ws(' ', format_type(atttypid, atttypmod), attnotnull, attacl) AS definition
       FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0
     UNION ALL SELECT 'constraint', conname, pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::regclass
     UNION ALL SELECT 'index', indexrelid::regclass::text, pg_get_indexdef(indexrelid) FROM pg_index WHERE indrelid = $1::regclass
     UNION ALL SELECT 'grants', relname, relacl::text FROM pg_class WHERE oid = $1::regclass
     ORDER BY kind, name`, [table],
  );
  return rows;
}

const UNCOMPRESSED = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
const makeMetrics = (fields = {}) => ({
  format: "markdown", processingUs: 412, region: "us-east-1", compression: "br", compressedBytesBefore: 20_000, compressedBytesAfter: 5_000, ...fields,
});
const BYPASS = { result: "original", reason: "query_string", htmlBytesBefore: null, htmlBytesAfter: null };
const FAILURE = { result: "error", reason: "upstream_timeout", htmlBytesBefore: null, htmlBytesAfter: null };
const backwards = object => Object.fromEntries(Object.entries(object).reverse());

/** One of each kind, each on its own page. */
const mixedEvents = () => [
  makeEvent({ page: "/base" }),
  makeEvent({ page: "/html", metrics: makeMetrics({ format: "html", processingUs: 0, compression: "gzip" }) }),
  makeEvent({ page: "/markdown-br", htmlBytesAfter: 9_000, metrics: makeMetrics() }),
  makeEvent({ page: "/markdown-gzip", htmlBytesAfter: 9_000, metrics: makeMetrics({ compression: "gzip" }) }),
  makeEvent({ page: "/bypass", ...BYPASS, metrics: makeMetrics({ format: null, processingUs: 35, ...UNCOMPRESSED }) }),
  makeEvent({ page: "/error", ...FAILURE, metrics: makeMetrics({ format: null, processingUs: 5_000_000, ...UNCOMPRESSED }) }),
];

/** The `metrics` that a PostHog capture describes, or undefined. */
function metricsOf(properties) {
  if (properties.marque_metrics_schema === undefined) return undefined;
  const { marque_processing_us: processingUs = null, marque_compressed_bytes_before: compressedBytesBefore = null } = properties;
  assert.equal(properties.marque_processing_measured, processingUs !== null);
  assert.equal(properties.marque_compressed_bytes_estimated, compressedBytesBefore !== null);
  return {
    schema: properties.marque_metrics_schema, format: properties.marque_format ?? null, processingUs, region: properties.marque_region ?? null,
    compression: properties.marque_compression ?? null, compressedBytesBefore, compressedBytesAfter: properties.marque_compressed_bytes_after ?? null,
  };
}

test("events with metrics need no change to the installed table or roles", TIMEOUT, async t => {
  await installFromFiles();
  const installed = await describeTable();
  assert.ok(installed.some(({ kind, definition }) => kind === "constraint" && definition === "CHECK ((schema_version = 'marque.response.v1'::text))"));
  const ingress = productionQueue(INGRESS);
  const immutable = async () => (await admin.query(`SELECT id, ${IMMUTABLE_COLUMNS.join(", ")} FROM ${EVENTS} ORDER BY id`)).rows;
  let stored;

  try {
    await t.test("ingress stores them next to events without metrics", async () => {
      stored = await commitAll(ingress, mixedEvents());
      for (const { key, event } of stored) {
        const line = serializeEvent(event);
        const { htmlBytesBefore: before, htmlBytesAfter: after } = event;
        assertFields(await rowOf(key), {
          schema_version: "marque.response.v1", canonical_event: line, payload_sha256: createHash("sha256").update(line).digest("hex"),
          page: event.page, result: event.result, html_bytes_before: before === null ? null : String(before), html_bytes_after: after === null ? null : String(after),
        });
      }
      assert.deepEqual(stored.map(({ event }) => Object.hasOwn(event, "metrics")), [false, true, true, true, true, true]);
    });

    await t.test("ingress recognizes reordered metrics and refuses different ones", async () => {
      const before = await immutable();
      const { key, id, event } = stored[2];
      const reordered = backwards({ ...event, metrics: backwards(event.metrics) });
      const changed = { ...event, metrics: { ...event.metrics, processingUs: event.metrics.processingUs + 1 } };
      const { metrics, ...without } = event;
      assert.notEqual(JSON.stringify(reordered), JSON.stringify(event));
      assertResult(await ingress.commit(key, JSON.stringify(reordered), reordered), { status: "duplicate", id });
      for (const other of [changed, without]) assertResult(await commit(ingress, key, other), { status: "conflict" });
      assertResult(await commit(ingress, key, { ...event, metrics: { ...metrics, region: "Not A Region" } }), { status: "failed", reason: "invalid_event", retryable: false });

      // The same over HTTP, as a sender's own JSON.
      const token = "live-ingress-token-4f1d";
      const handler = createAnalyticsIngressHandler({
        store: ingress, token, allowedEnvironments: ["production"], allowedAdapters: ["vercel"], allowedPages: stored.map(row => row.event.page),
      });
      const post = async (value, idempotencyKey) => (await handler(new Request("https://ingest.example.com/events", {
        method: "POST", body: JSON.stringify(value),
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      }))).status;
      assert.deepEqual([await post(event, key), await post(reordered, key), await post(changed, key), await post(without, key)], [200, 200, 409, 409]);
      const newKey = makeKey();
      assert.equal(await post(reordered, newKey), 201);
      assert.equal((await rowOf(newKey)).canonical_event, serializeEvent(event), "in canonical order");
      await admin.query(`DELETE FROM ${EVENTS} WHERE idempotency_key = $1`, [newKey]);
      assert.deepEqual(await immutable(), before);
    });

    await t.test("the README's rollback check counts what an older forwarder could not read", async () => {
      const [, sql] = /```sql\n(SELECT delivery_state, count.+?)```/s.exec(readFileSync(new URL("./README.md", import.meta.url), "utf8"));
      const check = async () => (await createPoolerClient({ user: READER }).query(sql)).rows;
      assert.deepEqual(await check(), [{ delivery_state: "pending", count: "5" }]);
      await admin.exec(`UPDATE ${EVENTS} SET delivery_state = 'delivered', delivered_at = now()`);
      assert.deepEqual(await check(), []);
      await admin.exec(`UPDATE ${EVENTS} SET delivery_state = 'pending', delivered_at = NULL`);
    });

    await t.test("a worker gets them back whole from every state", async () => {
      const before = await immutable();
      const worker = productionQueue(WORKER, { consumer: "worker-a" });
      const hasty = productionQueue(WORKER, { consumer: "worker-b", leaseMs: 1 });
      const assertWhole = messages => {
        assert.deepEqual(messages.map(({ idempotencyKey }) => idempotencyKey).sort(), stored.map(({ key }) => key).sort());
        for (const message of messages) {
          const { event } = stored.find(({ key }) => key === message.idempotencyKey);
          assert.equal(JSON.stringify(message.event), serializeEvent(event));
          assert.deepEqual(JSON.parse(message.body).event, event);
          assert.ok(Object.isFrozen(message.event) && Object.isFrozen(message.event.metrics ?? message.event));
        }
        return messages;
      };
      const settle = async (messages, run) => { for (const message of messages) assert.equal((await run(message)).ok, true); };

      await settle(assertWhole(await worker.receive()), message => worker.release(message));
      await settle(assertWhole(await worker.receive()), message => worker.nack(message, { reason: "server_error", status: 503 }));
      assertWhole(await hasty.claimPending());
      await delay(20);
      const reclaimed = assertWhole(await worker.claimPending());
      assert.ok(reclaimed.every(({ deliveryCount }) => deliveryCount === 3));
      await settle(reclaimed, message => worker.deadLetter(message, { reason: "server_error", status: 503, exhausted: true }));
      assert.equal((await worker.replayDeadLetters()).replayedCount, stored.length);
      await settle(assertWhole(await worker.receive()), message => worker.release(message));
      assert.deepEqual(await immutable(), before, "what was stored never changed");
    });

    await t.test("the forwarder sends them to PostHog, also after a retry and a replay", async () => {
      const posthog = await startPostHog({ "/markdown-br": [503], "/error": [503, 503], "/bypass": [400] });
      try {
        const worker = productionQueue(WORKER, { consumer: "worker-a", leaseMs: 10_000 });
        const forwarder = createPostgresForwarder({
          queue: worker, environment: "production", maxDeliveries: 2, defaultRetryDelayMs: 50, maxRetryDelayMs: 50,
          sink: createPostHogSink({
            host: posthog.host, token: "phc_live_harness", siteId: "example.com", environment: "production", allowLoopbackHttp: true, maxRetries: 0,
          }),
        });
        assertFields(await forwarder.runOnce(), { ok: true, received: 6, delivered: 3, retried: 2, deadLettered: 1 });
        await delay(60);
        assertFields(await forwarder.runOnce(), { ok: true, reclaimed: 2, delivered: 1, deadLettered: 1 });
        assert.equal((await worker.replayDeadLetters({ includePoison: true })).replayedCount, 2);
        assertFields(await forwarder.runOnce(), { ok: true, received: 2, delivered: 2 });
        assertFields(await worker.inspect(), { pendingCount: 0, leasedCount: 0, deliveredCount: 6, deadLetterCount: 0 });

        for (const [{ key, event }, attempts] of stored.map((row, i) => [row, [1, 1, 2, 1, 2, 3][i]])) {
          const sent = posthog.requests.filter(({ page }) => page === event.page);
          assert.equal(sent.length, attempts, event.page);
          for (const { body } of sent) {
            assert.equal(body.uuid, await derivePostHogEventUuid(key));
            assertFields(body.properties, { marque_schema: "marque.response.v1", marque_result: event.result, marque_reason: event.reason });
            assert.deepEqual(metricsOf(body.properties), event.metrics, event.page);
          }
        }
      } finally {
        await posthog.close();
      }
    });

    await t.test("every report runs as the reader, with and without metrics in the table", async () => {
      const reader = createPoolerClient({ user: READER });
      const report = async () => {
        const results = {};
        for (const [title, sql] of Object.entries(REPORT_SQL)) results[title] = (await reader.query(sql)).rows;
        return results;
      };
      const titles = {
        share: "Compact share by page. Errors are counted apart",
        decoded: "Decoded bytes saved, where both sizes were measured",
        readers: "Visits by reader",
        reasons: "Top reasons for an original page or an error",
        latency: "Processing latency by adapter, result, format and region, where it was measured",
        encodings: "Estimated same-codec compressed bytes saved, by encoding and format",
        pages: "Estimated same-codec compressed bytes saved, by page, with the compact visits that have no estimate",
      };
      assert.deepEqual(Object.keys(REPORT_SQL), Object.values(titles), "every report is checked below");
      const assertReports = async expected => {
        const results = await report();
        for (const [name, rows] of Object.entries(expected)) assert.deepEqual(results[titles[name]], rows, name);
      };

      await admin.exec(`TRUNCATE ${EVENTS}`);
      await assertReports({ share: [], decoded: [], readers: [], reasons: [], latency: [], encodings: [], pages: [] });

      // The reports cover 30 days up to now.
      const now = Date.now() - 60_000;
      const recent = fields => makeEvent({ ts: now, page: "/docs", ...fields });
      await commitAll(ingress, [recent({ page: "/base" }), recent({ page: "/base", htmlBytesAfter: 40_000 })]);
      const noEstimate = { estimated_bytes_before: null, estimated_bytes_after: null, estimated_bytes_saved: null };
      await assertReports({
        decoded: [{ page: "/base", measured: "2", bytes_before: "240000", bytes_after: "70000", bytes_saved: "170000" }],
        latency: [], encodings: [], pages: [{ page: "/base", estimated_requests: "0", unestimated_requests: "2", ...noEstimate }],
      });

      const markdown = (processingUs, fields) => recent({ htmlBytesAfter: 10_000, metrics: makeMetrics({ processingUs, ...fields }) });
      const html = { format: "html", compression: "gzip", compressedBytesBefore: 30_000, compressedBytesAfter: 12_000 };
      await commitAll(ingress, [
        // Out of order, and with an even count: the lower median would be 200, an interpolated one 550.
        markdown(900), markdown(100), markdown(1_501), markdown(200, { compression: "gzip", compressedBytesBefore: 24_000, compressedBytesAfter: 6_000 }),
        recent({ page: "/pricing", metrics: makeMetrics({ ...html, processingUs: 0 }) }),
        recent({ page: "/pricing", metrics: makeMetrics({ ...html, processingUs: 2_500, compressedBytesAfter: 31_000 }) }), // larger than the original
        recent({ adapter: "aws", metrics: makeMetrics({ format: "html", processingUs: null, region: null, ...UNCOMPRESSED }) }),
        recent({ ...BYPASS, metrics: makeMetrics({ format: null, processingUs: 35, region: "eu-west-1", ...UNCOMPRESSED }) }),
        recent({ ...BYPASS, reader: "Claude-User" }),
        recent({ ...FAILURE, metrics: makeMetrics({ format: null, processingUs: 5_000_000, ...UNCOMPRESSED }) }),
        // Too old to count.
        recent({ ts: now - 31 * 86_400_000, metrics: makeMetrics({ processingUs: 77 }) }),
      ]);
      // Of the other environment, which only a queue without a pin would store here.
      await commitAll(createPostgresQueue({ client: createPoolerClient({ user: INGRESS }) }), [recent({ environment: "test", metrics: makeMetrics({ processingUs: 88 }) })]);

      const latency = (result, format, region, measured, zeros, [p50, p50ms], [p95, p95ms]) => ({
        adapter: "vercel", result, format, region, measured_requests: measured, zero_us_samples: zeros,
        p50_processing_us: p50, p95_processing_us: p95, p50_processing_ms: p50ms, p95_processing_ms: p95ms,
      });
      await assertReports({
        share: [
          { page: "/docs", compact: "5", original: "2", errors: "1", compact_share: "0.7143" },
          { page: "/base", compact: "2", original: "0", errors: "0", compact_share: "1.0000" },
          { page: "/pricing", compact: "2", original: "0", errors: "0", compact_share: "1.0000" },
        ],
        decoded: [
          { page: "/docs", measured: "5", bytes_before: "600000", bytes_after: "70000", bytes_saved: "530000" },
          { page: "/pricing", measured: "2", bytes_before: "240000", bytes_after: "60000", bytes_saved: "180000" },
          { page: "/base", measured: "2", bytes_before: "240000", bytes_after: "70000", bytes_saved: "170000" },
        ],
        readers: [
          { reader: "ChatGPT-User", result: "compact", visits: "9" },
          { reader: "ChatGPT-User", result: "error", visits: "1" },
          { reader: "ChatGPT-User", result: "original", visits: "1" },
          { reader: "Claude-User", result: "original", visits: "1" },
        ],
        reasons: [{ result: "original", reason: "query_string", visits: "2" }, { result: "error", reason: "upstream_timeout", visits: "1" }],
        latency: [
          latency("compact", "markdown", "us-east-1", "4", "0", ["900", "0.90"], ["1501", "1.50"]),
          latency("compact", "html", "us-east-1", "2", "1", ["2500", "2.50"], ["2500", "2.50"]),
          latency("error", null, "us-east-1", "1", "0", ["5000000", "5000.00"], ["5000000", "5000.00"]),
          latency("original", null, "eu-west-1", "1", "0", ["35", "0.04"], ["35", "0.04"]),
        ],
        encodings: [
          { compression: "br", format: "markdown", estimated_requests: "3", estimated_bytes_before: "60000", estimated_bytes_after: "15000", estimated_bytes_saved: "45000", estimated_saved_share: "0.7500" },
          { compression: "gzip", format: "markdown", estimated_requests: "1", estimated_bytes_before: "24000", estimated_bytes_after: "6000", estimated_bytes_saved: "18000", estimated_saved_share: "0.7500" },
          { compression: "gzip", format: "html", estimated_requests: "2", estimated_bytes_before: "60000", estimated_bytes_after: "43000", estimated_bytes_saved: "17000", estimated_saved_share: "0.2833" },
        ],
        pages: [
          { page: "/docs", estimated_requests: "4", unestimated_requests: "1", estimated_bytes_before: "84000", estimated_bytes_after: "21000", estimated_bytes_saved: "63000" },
          { page: "/pricing", estimated_requests: "2", unestimated_requests: "0", estimated_bytes_before: "60000", estimated_bytes_after: "43000", estimated_bytes_saved: "17000" },
          { page: "/base", estimated_requests: "0", unestimated_requests: "2", ...noEstimate },
        ],
      });

      // The vector that integration/report.test.mjs uses: marque report and PostHog's quantileExact give the same.
      await admin.exec(`TRUNCATE ${EVENTS}`);
      await commitAll(ingress, [800, 0, null, 200, 100].map(processingUs => markdown(processingUs)));
      const [row, ...others] = (await report())[titles.latency];
      assert.deepEqual(others, []);
      const { p50_processing_us, p95_processing_us, p50_processing_ms, p95_processing_ms, measured_requests, zero_us_samples } =
        Object.fromEntries(Object.entries(row).map(([name, value]) => [name, Number(value)]));
      assert.equal(p50_processing_us, 200);
      assert.equal(p95_processing_us, 800);
      assert.equal(p50_processing_ms, 0.2);
      assert.equal(p95_processing_ms, 0.8);
      assert.equal(measured_requests, 4);
      assert.equal(zero_us_samples, 1);
    });

    assert.deepEqual(await describeTable(), installed, "no column, constraint, index or grant changed");
  } finally {
    // roles.sql gave them timeouts and passwords. The other tests set their own.
    await admin.exec([INGRESS, WORKER, READER, TEST_INGRESS, TEST_WORKER].map(role => `ALTER ROLE ${role} RESET ALL;`).join("\n"));
  }
});

// --- Agent observations ----------------------------------------------------------------

const FETCHER = { family: "FirecrawlAgent", kind: "fetcher", verification: "claimed", prefersMarkdown: true };
const CHATGPT = { family: "ChatGPT-User", kind: "reader", verification: "verified", prefersMarkdown: false };
const UNKNOWN = { family: null, kind: "unknown", verification: "unknown", prefersMarkdown: false };

const makeObservation = (fields = {}) => createAgentObservationEvent({
  ts: "2026-12-23T10:00:00Z", environment: "production", adapter: "vercel", page: "/pricing", agent: FETCHER,
  result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: 120_000, htmlBytesAfter: 9_000, ...fields,
});

/** One of each kind, each on its own page. */
const agentEvents = () => [
  makeEvent({ page: "/base" }),
  makeEvent({ page: "/reader", agent: CHATGPT, format: "html" }),
  makeEvent({ page: "/reader-metrics", agent: CHATGPT, metrics: makeMetrics(), format: "markdown", htmlBytesAfter: 9_000 }),
  makeObservation({ page: "/fetcher", metrics: makeMetrics() }),
  makeObservation({ page: "/any-client", agent: { ...UNKNOWN, prefersMarkdown: true } }),
  makeObservation({ page: "/ambiguous", agent: UNKNOWN, ...BYPASS, reason: "ambiguous_agent", format: null }),
];

const FIELDS_DEFINITION = "CHECK ((((schema_version = 'marque.response.v1'::text) AND " +
  "(reader IS NOT NULL) AND (reader = ANY (ARRAY['ChatGPT-User'::text, 'Claude-User'::text, 'Perplexity-User'::text]))) OR " +
  "((schema_version = 'marque.agent_observation.v1'::text) AND (reader IS NULL))))";

/** What the migration makes of a table: two checks and one NOT NULL less, and one check more. Nothing else. */
function afterMigration(description, table = "events") {
  const replaced = ["schema_version", "reader"].map(column => `${table}_${column}_check`);
  const kept = description.filter(({ kind, name }) => kind !== "constraint" || !replaced.includes(name));
  assert.equal(kept.length, description.length - 2);
  return sorted([
    ...kept.map(row => (row.kind === "column" && row.name === "reader" ? { ...row, definition: row.definition.replace(/^text t/, "text f") } : row)),
    { kind: "constraint", name: "marque_event_schema_fields", definition: FIELDS_DEFINITION },
  ]);
}
const sorted = rows => rows.map(row => JSON.stringify(row)).sort();

test("a table from before agent observations is migrated in place, and then carries both schemas", TIMEOUT, async t => {
  await installFromFiles();
  const ingress = productionQueue(INGRESS);
  const migrate = options => admin.exec(createPostgresAgentObservationMigrationSql(options));
  try {
    await t.test("the migration replaces Marque's two checks, keeps everything else, and repeats", async () => {
      const [legacy] = await commitAll(ingress, [makeEvent({ page: "/legacy" })]);
      const row = await rowOf(legacy.key);
      assertResult(await ingress.commit(makeKey(), null, makeObservation()), { status: "failed", reason: "queue_rejected", retryable: false }, "refused until then");
      // One with a name and one that Postgres names, right next to Marque's own.
      await admin.exec(`
        ALTER TABLE ${EVENTS} ADD CONSTRAINT customer_schema_version CHECK (char_length(schema_version) > 0);
        ALTER TABLE ${EVENTS} ADD CHECK (reader IS NULL OR char_length(reader) > 0);`);
      const before = await describeTable();
      assert.ok(before.some(({ name }) => name === "events_reader_check1"));

      const worker = await openConnection({ user: WORKER });
      await assert.rejects(worker.exec(createPostgresAgentObservationMigrationSql()), { code: "42501" }, "only for the owner");
      await worker.close();
      assert.deepEqual(await describeTable(), before);

      await migrate();
      const migrated = await describeTable();
      assert.deepEqual(sorted(migrated), afterMigration(before));
      for (const [name, definition] of [["customer_schema_version", "CHECK ((char_length(schema_version) > 0))"], ["events_reader_check1", "CHECK (((reader IS NULL) OR (char_length(reader) > 0)))"]]) {
        assert.equal(migrated.find(constraint => constraint.name === name)?.definition, definition, "a constraint of your own stays");
      }
      await migrate();
      assert.deepEqual(await describeTable(), migrated, "a repeat changes nothing");

      // A constraint added since then can get the name that Marque's own had. It is not Marque's.
      await admin.exec(`ALTER TABLE ${EVENTS} ADD CHECK (reader <> 'x')`);
      const extended = await describeTable();
      assert.ok(extended.some(({ name, definition }) => name === "events_reader_check" && definition === "CHECK ((reader <> 'x'::text))"));
      await migrate();
      assert.deepEqual(await describeTable(), extended);

      assert.deepEqual(await rowOf(legacy.key), row, "the stored event did not change");
      assertResult(await commit(ingress, legacy.key, legacy.event), { status: "duplicate", id: legacy.id });
    });

    await t.test("a table made for both schemas, and one with the longest name, are migrated too", async () => {
      const schema = "marque_migration";
      const long = "t".repeat(63);
      await admin.exec(createPostgresSchemaSql({ schema, table: "both", includeAgentObservations: true }));
      const both = await describeTable(`${schema}.both`);
      assert.equal(both.find(({ name }) => name === "marque_event_schema_fields").definition, FIELDS_DEFINITION);
      await migrate({ schema, table: "both" });
      assert.deepEqual(await describeTable(`${schema}.both`), both, "nothing left to do");

      await admin.exec(createPostgresSchemaSql({ schema, table: long }));
      for (let i = 0; i < 2; i++) await migrate({ schema, table: long });
      const checks = (await describeTable(`${schema}.${long}`)).filter(({ kind, definition }) => kind === "constraint" && /schema_version|reader/.test(definition));
      assert.deepEqual(checks.map(({ name }) => name), ["marque_event_schema_fields"]);
    });

    await t.test("a table that is not as expected raises an exception and keeps every constraint", async () => {
      const schema = "marque_migration";
      await assert.rejects(migrate({ schema, table: "missing" }), { code: "P0001", message: 'marque: table "marque_migration"."missing" does not exist' });
      await assert.rejects(migrate({ schema: "marque_nowhere" }), { code: "P0001", message: /does not exist$/ });
      const cases = {
        conflict: ["ADD CONSTRAINT marque_event_schema_fields CHECK (reader <> 'customer')", /has another constraint named "marque_event_schema_fields"/],
        // It accepts a reader event without a reader, so it must not count as the migration's own.
        loose: [`ADD ${createPostgresAgentObservationMigrationSql().match(/ADD (CONSTRAINT .+);/)[1].replace(" AND reader IS NOT NULL", "")}`, /has another constraint named "marque_event_schema_fields"/],
        unvalidated: [`ADD ${createPostgresAgentObservationMigrationSql().match(/ADD (CONSTRAINT .+);/)[1]} NOT VALID`, /has another constraint named "marque_event_schema_fields"/],
        changed: [
          "DROP CONSTRAINT changed_schema_version_check, ADD CONSTRAINT changed_schema_version_check CHECK (schema_version IN ('marque.response.v1', 'customer'))",
          /has no constraint "changed_schema_version_check" with the definition Marque gave it/,
        ],
        // The first check is Marque's own and would be dropped before the second is found to be missing.
        renamed: ["RENAME CONSTRAINT renamed_reader_check TO customer_reader", /has no constraint "renamed_reader_check"/],
        retyped: ["ALTER COLUMN reader TYPE varchar(64)", /must have the text columns schema_version and reader/],
        dropped: ["DROP COLUMN reader", /must have the text columns schema_version and reader/],
      };
      for (const [table, [alteration, message]] of Object.entries(cases)) {
        await admin.exec(createPostgresSchemaSql({ schema, table }));
        await admin.exec(`ALTER TABLE ${schema}.${table} ADD CONSTRAINT customer CHECK (char_length(schema_version) > 0); ALTER TABLE ${schema}.${table} ${alteration};`);
        const before = await describeTable(`${schema}.${table}`);
        await assert.rejects(migrate({ schema, table }), { code: "P0001", message }, table);
        assert.deepEqual(await describeTable(`${schema}.${table}`), before, `${table}: nothing changed`);
      }
    });

    let stored;
    await t.test("the ingress role stores both schemas over HTTP, and nothing that is not in the contract", async () => {
      await admin.exec(`TRUNCATE ${EVENTS}`);
      const token = "live-ingress-token-4f1d";
      const events = agentEvents();
      const handler = createAnalyticsIngressHandler({
        store: ingress, token, allowedEnvironments: ["production"], allowedAdapters: ["vercel"], allowedPages: events.map(({ page }) => page),
      });
      const sink = createHttpSink({
        url: "https://ingest.example.com/events", token, maxRetries: 0, fetch: async (url, init) => handler(new Request(url, init)),
      });
      const post = async (key, value) => {
        const response = await handler(new Request("https://ingest.example.com/events", {
          method: "POST", body: JSON.stringify(value), headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": key },
        }));
        return [response.status, (await response.json()).reason];
      };

      stored = [];
      for (const event of events) {
        const key = makeKey();
        assertFields(await sink(event, { idempotencyKey: key }), { ok: true, status: 201 }, event.page);
        const line = serializeAnalyticsEvent(event);
        const row = await rowOf(key);
        assertFields(row, {
          schema_version: event.schema, reader: event.reader ?? null, page: event.page, result: event.result, reason: event.reason,
          canonical_event: line, payload_sha256: createHash("sha256").update(line).digest("hex"), delivery_state: "pending",
        });
        stored.push({ key, id: row.id, event });
      }
      assert.deepEqual(stored.map(({ event }) => [event.schema, event.reader ?? null]), [
        ...Array(3).fill(["marque.response.v1", "ChatGPT-User"]), ...Array(3).fill(["marque.agent_observation.v1", null]),
      ]);
      for (const { key, event } of stored) {
        assert.deepEqual(await post(key, backwards({ ...event, ...(event.agent && { agent: backwards(event.agent) }) })), [200, undefined], "a repeat in another key order");
        assert.deepEqual(await post(key, { ...event, page: events.find(({ page }) => page !== event.page).page }), [409, undefined]);
      }

      const [, reader, , fetcher, , ambiguous] = events;
      for (const [value, reason] of [
        [{ ...reader, agent: { ...reader.agent, family: "Claude-User" } }, /^[a-z_]+$/], // not the reader it says it is
        [{ ...ambiguous, reason: "not_optimized" }, /^agent_no_signal$/],
        [{ ...fetcher, reader: "ChatGPT-User" }, /^invalid_keys$/],
      ]) {
        const [status, given] = await post(makeKey(), value);
        assert.equal(status, 400);
        assert.match(given, reason);
        assertResult(await ingress.commit(makeKey(), null, value), { status: "failed", reason: "invalid_event", retryable: false });
      }
      assert.equal(await countRows(), events.length);

      // The table itself also keeps the two schemas apart, whoever writes to it.
      await migrate();
      const migrated = await describeTable();
      await migrate();
      assert.deepEqual(await describeTable(), migrated, "a repeat with both schemas stored changes nothing");
      await admin.exec(createPostgresSchemaSql({ schema: "marque_migration", table: "direct", includeAgentObservations: true }));
      const client = createPoolerClient({ user: INGRESS });
      const insert = (by, table, schemaVersion, reader) => by.query(
        `INSERT INTO ${table} (${INGRESS_COLUMNS.join(", ")}) VALUES (${INGRESS_COLUMNS.map((_, i) => `$${i + 1}`).join(", ")})`,
        [makeKey(), "a".repeat(64), schemaVersion, "2026-12-23T10:00:00Z", "production", "vercel", "/x", reader, "compact", "optimized", 2, 1, "{}"],
      );
      // Migrated and written to by the ingress role, and made for both schemas from the start.
      for (const [by, table] of [[client, EVENTS], [admin, "marque_migration.direct"]]) {
        const before = await countRows(table);
        for (const [schemaVersion, reader] of [
          ["marque.response.v1", null], // `NULL IN (...)` alone would let this one through
          ["marque.agent_observation.v1", "Claude-User"], ["marque.response.v1", "GPTBot"], ["marque.response.v2", null], ["marque.response.v2", "Claude-User"],
        ]) {
          await assert.rejects(insert(by, table, schemaVersion, reader), {
            // An unknown schema can also fail the check that a new table has on that column alone.
            code: "23514", message: schemaVersion === "marque.response.v2" ? /check constraint/ : /check constraint "marque_event_schema_fields"/,
          }, `${table}: ${schemaVersion} from ${reader}`);
        }
        assert.equal(await countRows(table), before);
      }
      // The same statement is accepted when the two fields go together.
      await insert(admin, "marque_migration.direct", "marque.response.v1", "Claude-User");
      await insert(admin, "marque_migration.direct", "marque.agent_observation.v1", null);
      assert.equal(await countRows("marque_migration.direct"), 2);
    });

    await t.test("the worker role leases, retries, sets aside, replays and forwards them unchanged", async () => {
      const immutable = async () => (await admin.query(`SELECT id, ${IMMUTABLE_COLUMNS.join(", ")} FROM ${EVENTS} ORDER BY id`)).rows;
      const before = await immutable();
      const worker = productionQueue(WORKER, { consumer: "worker-a", leaseMs: 10_000 });
      const intact = messages => {
        assert.deepEqual(messages.map(({ idempotencyKey, event }) => [idempotencyKey, JSON.stringify(event)]).sort(),
          stored.map(({ key, event }) => [key, serializeAnalyticsEvent(event)]).sort());
        return messages;
      };
      for (const message of intact(await worker.receive())) assertResult(await worker.nack(message, { delayMs: 0, reason: "server_error", status: 503 }), { ok: true });
      for (const message of intact(await worker.claimPending())) {
        assert.equal((await worker.deadLetter(message, { reason: "server_error", status: 503, exhausted: true })).ok, true);
      }
      assertFields(await worker.inspect(), { deadLetterCount: stored.length, exhaustedDeadLetterCount: stored.length, pendingCount: 0 });
      assert.equal((await worker.replayDeadLetters()).replayedCount, stored.length);

      const delivered = [];
      const forwarder = createPostgresForwarder({
        queue: worker, environment: "production",
        sink: async (event, { idempotencyKey }) => {
          delivered.push({ idempotencyKey, event });
          return { ok: true, outcome: "delivered", reason: "ack", status: 201, retryable: false, idempotencyKey };
        },
      });
      assertFields(await forwarder.runOnce(), { ok: true, received: stored.length, delivered: stored.length, deadLettered: 0 });
      intact(delivered);
      assertFields(await worker.inspect(), { deliveredCount: stored.length, deadLetterCount: 0, pendingCount: 0 });
      assert.deepEqual(await immutable(), before, "what was stored never changed");
    });
  } finally {
    // The other tests set their own roles, and install the table as it is by default.
    await admin.exec([INGRESS, WORKER, READER, TEST_INGRESS, TEST_WORKER].map(role => `ALTER ROLE ${role} RESET ALL;`).join("\n"));
    await admin.exec(`DROP SCHEMA IF EXISTS ${PRODUCTION.schema}, marque_migration CASCADE`);
  }
});
