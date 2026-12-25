// Offline tests for ./postgres.mjs. The stateful ones run its SQL on a small
// evaluator below, which knows only the statements and expressions the driver may
// use. It is no proof that a real Postgres accepts them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import {
  classifyPostgresError, createPostgresAgentObservationMigrationSql, createPostgresForwarder, createPostgresGrantsSql, createPostgresQueue,
  createPostgresSchemaSql, isValidPostgresIdentifier, POSTGRES_DELIVERY_STATES, POSTGRES_QUEUE_DEFAULTS,
} from "./postgres.mjs";
import { createHttpSink } from "./http.mjs";
import { createQueueDeliverer, createQueueSink, parseQueueEnvelope, QUEUE_PRODUCER_REASONS } from "./queue.mjs";

const START = Date.UTC(2026, 11, 21, 17, 51, 16);
const HOUR = 3_600_000;
const TARGET = '"marque_analytics"."events"';
const KEY = "stored-key-1";
const SECRET = "postgres://user:s3cr3t@10.0.0.9:5432/db";
const TOKEN = "lease-token-1";

const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});
const line = overrides => JSON.stringify(event(overrides));
const sha256 = text => createHash("sha256").update(text).digest("hex");
const envelope = (overrides, idempotencyKey = KEY) => ({ schema: "marque.queue.v1", idempotencyKey, enqueuedAt: "2026-12-21T17:51:16Z", event: event(overrides) });
const boom = () => { throw new Error(`boom ${SECRET}`); };
const squash = text => text.replace(/\s+/g, " ").trim();
const refusal = (reason, retryable = false) => ({ ok: false, reason, retryable });
const failure = (reason, retryable = false) => ({ status: "failed", reason, retryable });
const noSecret = (...values) => assert.ok(!inspect(values, { showHidden: true, depth: 10 }).includes("s3cr3t"));
const held = (id = "7", overrides = {}) => ({ id, body: "{}", deliveryCount: 1, receipt: { id, consumer: "w1", leaseToken: TOKEN, deliveryCount: 1 }, ...overrides });

/** Run `make` and return the message of its TypeError. */
function refuse(make, pattern = /^marque: Postgres /) {
  let error;
  try {
    make();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof TypeError, `accepted, or threw ${inspect(error)}`);
  assert.match(error.message, pattern);
  noSecret(error);
}

/** A driver over scripted replies, recording each call. The last reply repeats. */
function scripted(replies, options = {}) {
  const calls = [];
  const steps = Array.isArray(replies) ? replies : [replies];
  const queue = createPostgresQueue({
    query: async (text, params, extra) => {
      calls.push({ text: squash(text), params, extra });
      const step = steps[Math.min(calls.length, steps.length) - 1];
      return typeof step === "function" ? step(text, params) : step;
    },
    consumer: "w1",
    generateLeaseToken: () => TOKEN,
    ...options,
  });
  return { queue, calls };
}
const rows = (...list) => ({ rows: list, rowCount: list.length });

// --- A small Postgres ------------------------------------------------------------

/** Evaluate one SQL expression, or a list of assignments, for a row. Timestamps are epoch milliseconds. */
function createEvaluator(text, { row, params, now }) {
  const tokens = [...text.matchAll(/\$\d+|::\w+(?:\[\])?|'[^']*'|[A-Za-z_][\w.]*|\d+|<=|>=|<>|\S/g)].map(match => match[0]);
  let at = 0;
  const take = token => (tokens[at] === token ? (at += 1, true) : false);
  const need = token => assert.ok(take(token), `expected ${token} at "${tokens.slice(at).join(" ")}"`);
  const list = () => {
    const values = [];
    need("(");
    do values.push(or()); while (take(","));
    need(")");
    return values;
  };
  const cast = (value, type) => {
    if (type === "::bigint") return value === null ? null : Number(value);
    if (type === "::timestamptz") return Date.parse(value);
    assert.equal(type, "::bigint[]");
    return value.slice(1, -1).split(",").filter(Boolean).map(Number);
  };
  const primary = () => {
    const token = tokens[at++];
    if (token === "(") {
      const value = or();
      need(")");
      return value;
    }
    if (/^\$/.test(token)) {
      const value = params[Number(token.slice(1)) - 1];
      assert.notEqual(value, undefined, `${token} is not bound`);
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1);
    if (/^\d/.test(token)) return Number(token);
    if (token === "NULL") return null;
    if (token === "TRUE" || token === "FALSE") return token === "TRUE";
    if (token === "now") { need("("); need(")"); return now; }
    if (token === "COALESCE") return list().find(value => value !== null) ?? null;
    if (token === "GREATEST") return Math.max(...list());
    if (token === "interval") { assert.equal(tokens[at++], "'1 millisecond'"); return 1; }
    const column = token.replace(/^e\./, "");
    assert.ok(Object.hasOwn(row, column), `unknown column ${token}`);
    return row[column];
  };
  const unary = () => {
    let value = primary();
    while (tokens[at]?.startsWith("::")) value = cast(value, tokens[at++]);
    return value;
  };
  const times = () => { let value = unary(); while (take("*")) value *= unary(); return value; };
  const sum = () => { let value = times(); for (;;) { if (take("+")) value += times(); else if (take("-")) value -= times(); else return value; } };
  const compare = () => {
    const left = sum();
    if (take("IN")) return left === null ? null : list().includes(left);
    const operator = ["=", "<>", "<=", ">=", "<", ">"].find(take);
    if (!operator) return left;
    if (take("ANY")) return list()[0].includes(left);
    const right = sum();
    if (left === null || right === null) return null;
    assert.equal(typeof left, typeof right, `${operator} compares ${typeof left} with ${typeof right}`);
    return { "=": left === right, "<>": left !== right, "<=": left <= right, ">=": left >= right, "<": left < right, ">": left > right }[operator];
  };
  const not = () => { if (!take("NOT")) return compare(); const value = not(); return value === null ? null : !value; };
  const and = () => { let value = not(); while (take("AND")) { const next = not(); value = value && next; } return value; };
  const or = () => { let value = and(); while (take("OR")) { const next = and(); value = value || next; } return value; };
  const done = value => { assert.equal(at, tokens.length, `left over: ${tokens.slice(at).join(" ")}`); return value; };
  return {
    expression: () => done(or()),
    assignments() {
      const changes = {};
      do {
        const column = tokens[at++];
        assert.ok(Object.hasOwn(row, column) && !Object.hasOwn(changes, column), `cannot set ${column}`);
        need("=");
        changes[column] = sum();
      } while (take(","));
      return done(changes);
    },
  };
}

/** One events table with its state constraint, on a fake clock. `query` is a node-postgres style function. */
function createFakePostgres() {
  const table = new Map();
  const locked = new Set(); // rows another transaction holds
  const log = [];
  let now = START;
  let sequence = 0;

  const toText = ms => (ms === null ? null : `${new Date(ms).toISOString().slice(0, 19)}Z`);
  const evaluate = (text, row, params) => createEvaluator(text, { row, params, now }).expression();
  const matching = (where, params) => [...table.values()].filter(row => evaluate(where, row, params) === true);
  const write = (row, changes) => {
    const next = { ...row, ...changes };
    const isNull = Object.fromEntries(["lease_owner", "lease_token", "lease_expires_at", "delivered_at", "dead_lettered_at"].map(name => [name, next[name] === null]));
    const unleased = isNull.lease_owner && isNull.lease_token && isNull.lease_expires_at;
    const isValid = {
      pending: unleased && isNull.delivered_at && isNull.dead_lettered_at,
      leased: !isNull.lease_owner && !isNull.lease_token && !isNull.lease_expires_at && next.delivery_count >= 1 && isNull.delivered_at && isNull.dead_lettered_at,
      delivered: !isNull.delivered_at && unleased && isNull.dead_lettered_at,
      dead_letter: !isNull.dead_lettered_at && unleased && isNull.delivered_at,
    }[next.delivery_state];
    if (!isValid) throw Object.assign(new Error("violates check constraint"), { code: "23514" });
    table.set(next.id, next);
    return next;
  };
  const insert = values => {
    if ([...table.values()].some(row => row.idempotency_key === values.idempotency_key)) return null;
    sequence += 1;
    return write({
      id: sequence, received_at: now, delivery_state: "pending", delivery_count: 0, available_at: now, lease_owner: null, lease_token: null,
      lease_expires_at: null, delivered_at: null, dead_lettered_at: null, last_error_reason: null, last_error_status: null,
      dead_letter_poison: false, dead_letter_exhausted: false, updated_at: now, ...values,
    }, {});
  };
  /** The rows a CTE picks: `where`, then `order` and `limit`. Each one says SKIP LOCKED. */
  const pick = (where, order, limit, params) => {
    const key = row => order.map(text => evaluate(text, row, params));
    return matching(where, params).filter(row => !locked.has(row.id))
      .sort((a, b) => key(a).reduce((sign, value, i) => sign || value - key(b)[i], 0)).slice(0, evaluate(limit, {}, params));
  };

  const T = TARGET.replaceAll(".", "\\.");
  const statements = [
    [`^INSERT INTO ${T} \\((.+)\\) VALUES \\((.+)\\) ON CONFLICT \\(idempotency_key\\) DO NOTHING RETURNING id$`, ([columns, values], params) => {
      assert.deepEqual(values.split(", "), params.map((_, i) => `$${i + 1}`));
      const row = insert(Object.fromEntries(columns.split(", ").map((name, i) => [name, params[i]])));
      return row ? [{ id: String(row.id) }] : [];
    }],
    [`^SELECT id, payload_sha256 FROM ${T} WHERE (.+) LIMIT 1$`, ([where], params) =>
      matching(where, params).slice(0, 1).map(row => ({ id: String(row.id), payload_sha256: row.payload_sha256 }))],
    [`^SELECT 1 FROM ${T} WHERE (.+) OFFSET (\\$\\d+) LIMIT 1$`, ([where, offset], params) =>
      matching(where, params).slice(evaluate(offset, {}, params)).slice(0, 1).map(() => ({ "?column?": 1 }))],
    [`^WITH candidates AS \\( SELECT id FROM ${T} WHERE (.+) ORDER BY (.+) ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT (\\$\\d+) \\) UPDATE ${T} AS e SET (.+) FROM candidates WHERE e\\.id = candidates\\.id RETURNING (.+)$`,
      ([where, order, limit, set, returning], params) => pick(where, [order, "id"], limit, params).map(row => {
        const next = write(row, createEvaluator(set, { row, params, now }).assignments());
        if (returning === "e.id") return { id: String(next.id) };
        assert.equal(returning, `e.id, e.idempotency_key, e.canonical_event, e.delivery_count, to_char(e.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS received_at`);
        return {
          id: String(next.id), idempotency_key: next.idempotency_key, canonical_event: next.canonical_event, delivery_count: next.delivery_count,
          received_at: toText(next.received_at),
        };
      })],
    [`^UPDATE ${T} SET (.+) WHERE (.+) RETURNING id$`, ([set, where], params) => matching(where, params).map(row => {
      write(row, createEvaluator(set, { row, params, now }).assignments());
      return { id: String(row.id) };
    })],
    [`^WITH doomed AS \\( SELECT id FROM ${T} WHERE (.+) ORDER BY received_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT (\\$\\d+) \\) DELETE FROM ${T} AS e USING doomed WHERE e\\.id = doomed\\.id AND (.+) RETURNING e\\.id$`,
      ([where, limit, recheck], params) => {
        const doomed = pick(where, ["received_at", "id"], limit, params);
        fake.betweenPruneSteps?.();
        return doomed.map(({ id }) => table.get(id)).filter(row => evaluate(recheck, row, params) === true).map(row => { table.delete(row.id); return { id: String(row.id) }; });
      }],
    [`^SELECT (count.+) AS last_delivered_at FROM ${T}(?: WHERE (.+))?$`, ([columns, where], params) => {
      const scope = where ? matching(where, params) : [...table.values()];
      const counts = [...columns.matchAll(/count\(\*\) FILTER \(WHERE (.+?)\) AS (\w+)/g)]
        .map(([, filter, name]) => [name, String(scope.filter(row => evaluate(filter, row, params) === true).length)]);
      const waiting = scope.filter(row => ["pending", "leased"].includes(row.delivery_state)).map(row => row.received_at);
      const delivered = scope.map(row => row.delivered_at).filter(at => at !== null);
      return [{
        ...Object.fromEntries(counts), oldest_undelivered_age_ms: waiting.length ? String(now - Math.min(...waiting)) : null,
        last_delivered_at: delivered.length ? toText(Math.max(...delivered)) : null,
      }];
    }],
  ];

  const fake = {
    table, locked, log, insert,
    row: id => table.get(Number(id)),
    states: () => Object.fromEntries([...table.values()].map(row => [row.id, row.delivery_state])),
    advance: ms => { now += ms; },
    now: () => now,
    /** A row as `commit` would store it, with other columns on top. */
    seed: (key, overrides = {}, columns = {}) => {
      const stored = event(overrides);
      return insert({
        idempotency_key: key, payload_sha256: sha256(JSON.stringify(stored)), environment: stored.environment, canonical_event: JSON.stringify(stored), ...columns,
      });
    },
    async query(text, params, extra) {
      const statement = squash(text);
      log.push({ text: statement, params, extra });
      const used = new Set([...statement.matchAll(/\$(\d+)/g)].map(([, n]) => Number(n)));
      assert.deepEqual([...used].sort((a, b) => a - b), params.map((_, i) => i + 1), "parameters are used and contiguous");
      for (const [pattern, run] of statements) {
        const match = new RegExp(pattern).exec(statement);
        if (match) {
          const result = run(match.slice(1), params);
          return { rows: result, rowCount: result.length };
        }
      }
      throw new assert.AssertionError({ message: `unexpected statement: ${statement}` });
    },
  };
  return fake;
}

/** A fake database and a queue on it. */
function setup(options = {}) {
  const db = createFakePostgres();
  return { db, queue: createPostgresQueue({ query: db.query, consumer: "w1", ...options }) };
}

const commit = (queue, key, overrides) => queue.commit(key, line(overrides), event(overrides));

// --- Portability ---------------------------------------------------------------

test("the driver imports only schema and queue, on Web APIs only", () => {
  const source = readFileSync(new URL("./postgres.mjs", import.meta.url), "utf8");
  assert.deepEqual([...source.matchAll(/\bfrom\s+"([^"]+)"/g)].map(match => match[1]), ["./schema.mjs", "./queue.mjs"]);
  for (const text of ["node:", "process.", "Buffer", "require(", "import(", "__dirname", "__filename", "global."]) assert.ok(!source.includes(text), text);
});

// --- Configuration -------------------------------------------------------------

test("defaults, states and identifiers", () => {
  assert.deepEqual(POSTGRES_QUEUE_DEFAULTS, { schema: "marque_analytics", table: "events", consumer: null, environment: null, leaseMs: 30_000, maxPending: null });
  assert.deepEqual(POSTGRES_DELIVERY_STATES, ["pending", "leased", "delivered", "dead_letter"]);
  assert.ok(Object.isFrozen(POSTGRES_QUEUE_DEFAULTS) && Object.isFrozen(POSTGRES_DELIVERY_STATES));
  for (const value of ["a", "_", "events_2", "a".repeat(63)]) assert.equal(isValidPostgresIdentifier(value), true, value);
  for (const value of ["", "1a", "Events", "a-b", "a.b", 'a"b', "a b", "a\n", "é", "a".repeat(64), null, undefined, 7, ["a"]]) assert.equal(isValidPostgresIdentifier(value), false, inspect(value));
});

test("queue options are checked, without quoting values", () => {
  const query = async () => [];
  for (const options of [undefined, null, SECRET, {}, { client: null }, { client: {} }, { client: { query: SECRET } }, { query: SECRET }, { query: SECRET, client: { query } }]) {
    refuse(() => createPostgresQueue(options));
  }
  for (const [name, values] of Object.entries({
    schema: ["", "s3cr3t;", "Public", 7, 'a"b', "a".repeat(64)], table: ["", "a.b", 7, "s3cr3t x"], consumer: ["", "a b", "é", "a".repeat(129), 7],
    environment: ["", "prod", "staging", 7, true], leaseMs: [0, -1, 1.5, 86_400_001, "30000", null, NaN], maxPending: [0, -1, 1.5, "s3cr3t", 2 ** 53],
    generateLeaseToken: [SECRET, 7],
  })) for (const value of values) refuse(() => createPostgresQueue({ query, [name]: value }), new RegExp(`^marque: Postgres queue option "${name}|^marque: Postgres schema option "${name}`));
  const isPublic = /^marque: Postgres schema must not be "public"; use a private schema$/;
  for (const make of [
    createPostgresSchemaSql, createPostgresGrantsSql, createPostgresAgentObservationMigrationSql, options => createPostgresQueue({ query, ...options }),
  ]) refuse(() => make({ schema: "public" }), isPublic);

  const queue = createPostgresQueue({ query });
  assert.ok(Object.isFrozen(queue));
  assert.deepEqual(Object.entries(queue).filter(([, value]) => typeof value !== "function"), [
    ["name", "postgres"], ["schema", "marque_analytics"], ["table", "events"], ["consumer", null], ["environment", null], ["leaseMs", 30_000],
  ]);
  assert.deepEqual(Object.keys(queue).filter(name => typeof queue[name] === "function"), [
    "commit", "enqueue", "receive", "claimPending", "ack", "nack", "release", "deadLetter", "inspect", "replayDeadLetters", "pruneDelivered",
  ]);
});

// --- Schema and grants -----------------------------------------------------------

test("the schema is private, idempotent and keeps the contract", () => {
  const sql = createPostgresSchemaSql();
  const flat = squash(sql);
  assert.equal(createPostgresSchemaSql({}), sql);
  for (const part of [
    'CREATE SCHEMA IF NOT EXISTS "marque_analytics";', `CREATE TABLE IF NOT EXISTS ${TARGET} (`,
    'REVOKE ALL ON SCHEMA "marque_analytics" FROM PUBLIC;', `REVOKE ALL ON TABLE ${TARGET} FROM PUBLIC;`,
    ...["anon", "authenticated"].flatMap(role => [
      `IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${role}') THEN REVOKE ALL ON SCHEMA "marque_analytics" FROM "${role}"; REVOKE ALL ON TABLE ${TARGET} FROM "${role}"; END IF;`,
    ]),
    "id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,",
    "idempotency_key TEXT NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9._-]{8,128}$'),",
    "payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),",
    "received_at TIMESTAMPTZ NOT NULL DEFAULT now(),",
    "schema_version TEXT NOT NULL CHECK (schema_version = 'marque.response.v1'),",
    "event_ts TIMESTAMPTZ NOT NULL,",
    "environment TEXT NOT NULL CHECK (environment IN ('production', 'test')),",
    "adapter TEXT NOT NULL CHECK (adapter IN ('cloudflare', 'vercel', 'aws', 'static', 'custom')),",
    "page TEXT NOT NULL CHECK (char_length(page) BETWEEN 1 AND 255),",
    "reader TEXT NOT NULL CHECK (reader IN ('ChatGPT-User', 'Claude-User', 'Perplexity-User')),",
    "result TEXT NOT NULL CHECK (result IN ('compact', 'original', 'error')),",
    "reason TEXT NOT NULL CHECK (reason ~ '^[a-z][a-z0-9_]{0,63}$'),",
    "html_bytes_before BIGINT NULL CHECK (html_bytes_before IS NULL OR (result <> 'error' AND html_bytes_before >= 0)),",
    "html_bytes_after BIGINT NULL CHECK (html_bytes_after IS NULL OR (result <> 'error' AND html_bytes_after >= 0)),",
    "canonical_event TEXT NOT NULL CHECK (octet_length(canonical_event) BETWEEN 2 AND 4096),",
    "delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN ('pending', 'leased', 'delivered', 'dead_letter')),",
    "delivery_count INTEGER NOT NULL DEFAULT 0 CHECK (delivery_count >= 0),",
    "available_at TIMESTAMPTZ NOT NULL DEFAULT now(),",
    "lease_owner TEXT NULL CHECK (lease_owner IS NULL OR char_length(lease_owner) BETWEEN 1 AND 128),",
    "lease_token TEXT NULL CHECK (lease_token IS NULL OR char_length(lease_token) BETWEEN 8 AND 128),",
    "lease_expires_at TIMESTAMPTZ NULL,", "delivered_at TIMESTAMPTZ NULL,", "dead_lettered_at TIMESTAMPTZ NULL,",
    "last_error_reason TEXT NULL CHECK (last_error_reason IS NULL OR last_error_reason ~ '^[a-z][a-z0-9_]{0,63}$'),",
    "last_error_status SMALLINT NULL CHECK (last_error_status IS NULL OR last_error_status BETWEEN 100 AND 599),",
    "dead_letter_poison BOOLEAN NOT NULL DEFAULT FALSE,", "dead_letter_exhausted BOOLEAN NOT NULL DEFAULT FALSE,",
    "updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),",
    "(delivery_state = 'leased' AND lease_owner IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND delivery_count >= 1 AND delivered_at IS NULL AND dead_lettered_at IS NULL)",
    "OR (delivery_state = 'pending' AND lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL AND delivered_at IS NULL AND dead_lettered_at IS NULL)",
    "OR (delivery_state = 'delivered' AND delivered_at IS NOT NULL AND lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL AND dead_lettered_at IS NULL)",
    "OR (delivery_state = 'dead_letter' AND dead_lettered_at IS NOT NULL AND lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL AND delivered_at IS NULL)",
    "(environment, available_at, id) WHERE delivery_state = 'pending' AND delivery_count = 0;",
    "(available_at, id) WHERE delivery_state = 'pending' AND delivery_count = 0;",
    "(available_at, id) WHERE delivery_state = 'pending' AND delivery_count > 0;",
    "(lease_expires_at, id) WHERE delivery_state = 'leased';", "(dead_lettered_at, id) WHERE delivery_state = 'dead_letter';",
    "(environment, event_ts DESC);", "(delivery_state, received_at);",
  ]) assert.ok(flat.includes(part), part);
  assert.doesNotMatch(sql, /\bGRANT\b|\bPOLICY\b|ROW LEVEL SECURITY|\bDROP\b|\bTRUNCATE\b|"public"/);
  assert.doesNotMatch(sql, /CREATE (?:SCHEMA|TABLE|INDEX) (?!IF NOT EXISTS)/);
  // The table exists by the time its privileges are revoked.
  assert.ok(sql.indexOf("CREATE TABLE") < sql.indexOf("REVOKE ALL ON TABLE"));
  // Balanced, so that no constraint or block is left open.
  assert.equal(sql.split("(").length, sql.split(")").length);
  assert.equal(sql.split("$$").length, 3);
});

test("names are quoted, and index names fit and stay apart", () => {
  const custom = createPostgresSchemaSql({ schema: "private_1", table: "log" });
  assert.ok(custom.includes('"private_1"."log"') && custom.includes('"log_reporting_idx"') && !custom.includes("marque_analytics"));
  const names = table => [...createPostgresSchemaSql({ table }).matchAll(/INDEX IF NOT EXISTS "([^"]+)"/g)].map(match => match[1]);
  const [a, b] = [names(`${"t".repeat(62)}a`), names(`${"t".repeat(62)}b`)];
  assert.equal(new Set([...a, ...b, ...names("events")]).size, 21);
  for (const name of [...a, ...b, ...names("events")]) assert.ok(isValidPostgresIdentifier(name), name);
  for (const make of [createPostgresSchemaSql, createPostgresGrantsSql, createPostgresAgentObservationMigrationSql]) {
    for (const options of [null, SECRET, { schema: "s3cr3t;" }, { schema: 'x" CASCADE' }, { table: "A" }, { table: 7 }]) refuse(() => make(options));
  }
});

test("grants are column-scoped, and only for private roles", () => {
  const flat = squash(createPostgresGrantsSql());
  const grants = sql => [...sql.matchAll(/GRANT [^;]+;/g)].map(match => match[0]);
  assert.deepEqual(grants(flat), [
    'GRANT USAGE ON SCHEMA "marque_analytics" TO "marque_analytics_ingress";',
    `GRANT INSERT (idempotency_key, payload_sha256, schema_version, event_ts, environment, adapter, page, reader, result, reason, html_bytes_before, html_bytes_after, canonical_event) ON TABLE ${TARGET} TO "marque_analytics_ingress";`,
    `GRANT SELECT (id, idempotency_key, payload_sha256) ON TABLE ${TARGET} TO "marque_analytics_ingress";`,
    'GRANT USAGE ON SCHEMA "marque_analytics" TO "marque_analytics_worker";',
    `GRANT SELECT ON TABLE ${TARGET} TO "marque_analytics_worker";`,
    `GRANT UPDATE (delivery_state, delivery_count, available_at, lease_owner, lease_token, lease_expires_at, delivered_at, dead_lettered_at, last_error_reason, last_error_status, dead_letter_poison, dead_letter_exhausted, updated_at) ON TABLE ${TARGET} TO "marque_analytics_worker";`,
  ]);
  for (const role of ["PUBLIC", '"anon"', '"authenticated"']) assert.ok(flat.includes(`REVOKE ALL ON TABLE ${TARGET} FROM ${role};`), role);
  assert.doesNotMatch(flat, /GRANT (?:ALL|DELETE)|TO (?:PUBLIC|"public"|"anon"|"authenticated")|ON (?:ALL )?SEQUENCE/i);

  const custom = squash(createPostgresGrantsSql({ schema: "s", table: "t", ingressRole: null, workerRole: null, readerRole: "bi" }));
  assert.deepEqual(grants(custom), ['GRANT USAGE ON SCHEMA "s" TO "bi";', 'GRANT SELECT ON TABLE "s"."t" TO "bi";']);
  assert.deepEqual(grants(squash(createPostgresGrantsSql({ ingressRole: null, workerRole: null }))), []);
  // Postgres reads a quoted "public" as everyone too.
  for (const name of ["ingressRole", "workerRole", "readerRole"]) for (const role of ["", 's3cr3t"', 7, "public", "anon", "authenticated"]) refuse(() => createPostgresGrantsSql({ [name]: role }));
});

test("the example's SQL files are what the generators print", () => {
  const read = name => readFileSync(new URL(`../examples/analytics-postgres/${name}`, import.meta.url), "utf8");
  const holdsOnce = (text, sql, label) => assert.equal(text.split(sql).length, 2, label);
  holdsOnce(read("schema.sql"), createPostgresSchemaSql(), "schema.sql");
  const roles = read("roles.sql");
  holdsOnce(roles, createPostgresGrantsSql({ readerRole: "marque_analytics_reader" }), "production grants");
  holdsOnce(roles, createPostgresGrantsSql({
    schema: "marque_analytics_test", ingressRole: "marque_analytics_test_ingress", workerRole: "marque_analytics_test_worker",
  }), "test grants");
});

// --- Errors --------------------------------------------------------------------

test("errors become fixed reasons, by code and name alone", async () => {
  const cases = [
    ["queue_timeout", true, ["57014", "ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "CONNECT_TIMEOUT"]],
    ["queue_overloaded", true, ["53000", "53100", "53200", "53300", "53400", "55P03", "40001", "40P01"]],
    ["queue_auth_failed", false, ["28000", "28P01", "42501"]],
    ["queue_misconfigured", false, ["3D000", "3F000", "42P01", "42703", "42883", "42601", "0A000"]],
    ["queue_rejected", false, ["22001", "22P02", "23502", "23505", "23514"]],
    ["queue_unavailable", true, [
      "08000", "08006", "08P01", "58000", "58030", "XX000", "57P01", "57P02", "57P03", "ECONNREFUSED", "ECONNRESET", "ECONNABORTED", "EAI_AGAIN",
      "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET", "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED",
    ]],
    ["queue_error", true, ["42P07", "25006", "s3cr3t", "22", "08", "080060", "", 22001, null, undefined]],
  ];
  for (const [reason, retryable, codes] of cases) {
    assert.ok(QUEUE_PRODUCER_REASONS.includes(reason));
    for (const code of codes) {
      const error = Object.assign(new Error(`boom ${SECRET}`), { code, detail: SECRET, hint: SECRET, where: SECRET, query: SECRET });
      const result = classifyPostgresError(error);
      assert.deepEqual(result, refusal(reason, retryable), String(code));
      assert.ok(Object.isFrozen(result));
      const { queue } = scripted(() => { throw error; });
      const results = [
        await queue.commit(KEY, line(), event()), await queue.enqueue({ envelope: envelope() }), await queue.ack(held()), await queue.nack(held()),
        await queue.release(held()), await queue.deadLetter(held(), {}), await queue.replayDeadLetters(), await queue.pruneDelivered({ before: "2020-01-01" }),
      ];
      assert.deepEqual(results, [failure(reason, retryable), ...Array(7).fill(refusal(reason, retryable))]);
      for (const run of [queue.receive, queue.claimPending, queue.inspect]) {
        const thrown = await run().catch(caught => caught);
        assert.deepEqual([thrown.name, thrown.code, thrown.message, thrown.cause], ["PostgresQueueError", reason, "marque: Postgres queue query failed", undefined]);
        noSecret(thrown);
      }
      noSecret(results);
    }
  }
  for (const name of ["AbortError", "TimeoutError"]) assert.equal(classifyPostgresError(new DOMException(SECRET, name)).reason, "queue_timeout");
  // A client can also resolve to its error.
  assert.deepEqual(await scripted(() => Object.assign(new Error(SECRET), { code: "42501" })).queue.ack(held()), refusal("queue_auth_failed"));
});

test("only an error's code and name are read, and a hostile one is contained", () => {
  const touched = new Set();
  const spy = new Proxy({}, { get(_, name) { touched.add(name); return undefined; } });
  assert.equal(classifyPostgresError(spy).reason, "queue_error");
  assert.deepEqual([...touched].sort(), ["code", "name"]);
  const hostile = new Proxy({}, { get: boom });
  for (const error of [hostile, null, undefined, "57014", 7, SECRET]) assert.deepEqual(classifyPostgresError(error), refusal("queue_error", true));
});

// --- Clients ---------------------------------------------------------------------

test("every kind of client gets the same statements, with its own receiver", async () => {
  const exercise = async options => {
    const db = createFakePostgres();
    const queue = createPostgresQueue({ consumer: "w1", generateLeaseToken: () => TOKEN, ...options(db) });
    assert.deepEqual(await queue.enqueue({ body: JSON.stringify(envelope()) }), { ok: true, messageId: "1" });
    const [message] = await queue.receive();
    assert.deepEqual(await queue.ack(message), { ok: true, ackedCount: 1 });
    assert.equal((await queue.inspect()).deliveredCount, 1);
    return db.log.map(({ text, params }) => [text, params]);
  };
  const reference = await exercise(db => ({ query: db.query }));
  assert.equal(reference.length, 4);
  const pg = db => ({ client: { query(...args) { assert.equal(this.isPg, true); assert.equal(args.length, 2); return db.query(...args); }, isPg: true } });
  const asFunction = (method, rowsOnly) => db => {
    const client = Object.assign(() => boom(), {
      [method]: function run(...args) { assert.equal(this, client); assert.equal(args.length, 2); return db.query(...args).then(result => (rowsOnly ? result.rows : result)); },
    });
    return { client };
  };
  for (const options of [pg, asFunction("unsafe", true), asFunction("query", true)]) assert.deepEqual(await exercise(options), reference);
  assert.deepEqual(await exercise(db => ({ client: { query: db.query, unsafe: boom } })), reference, "Neon has both");

  const { signal } = new AbortController();
  const { queue, calls } = scripted(rows());
  await queue.receive({ signal });
  assert.deepEqual(calls[0].extra, { signal });
});

test("statements are single, unnamed and free of session state", async () => {
  const { db, queue } = setup({ maxPending: 5, environment: "production" });
  await commit(queue, KEY);
  await commit(queue, KEY);
  await queue.release((await queue.receive())[0]);
  await queue.nack((await queue.receive())[0]);
  await queue.deadLetter((await queue.claimPending())[0], {});
  await queue.replayDeadLetters();
  await queue.ack((await queue.receive())[0]);
  await queue.inspect();
  db.advance(2 * HOUR);
  await queue.pruneDelivered({ before: Date.now() - HOUR });
  assert.equal(db.log.length, 16);
  for (const { text, params } of db.log) {
    assert.doesNotMatch(text, /;|--|\b(?:BEGIN|COMMIT|ROLLBACK|PREPARE|EXECUTE|LISTEN|NOTIFY|DISCARD)\b|advisory|^SET|set_config/i);
    assert.ok(text.includes(TARGET));
    // Values travel as parameters only.
    for (const value of [KEY, "/pricing", "w1"]) assert.ok(!text.includes(value));
    for (const param of params) assert.ok(param === null || ["string", "number", "boolean"].includes(typeof param), inspect(param));
  }
});

// --- Producer ----------------------------------------------------------------------

test("commit stores an event once, with its digest and columns", async () => {
  const { db, queue } = setup();
  assert.deepEqual(await commit(queue, KEY), { status: "created", id: "1" });
  assert.deepEqual(db.log[0].params, [
    KEY, sha256(line()), "marque.response.v1", "2026-12-21T17:51:16Z", "production", "cloudflare", "/pricing", "Claude-User", "compact", "optimized", 6412, 2345, line(),
  ]);
  assert.equal(db.log.length, 1, "a new event takes one statement");
  assert.deepEqual(await commit(queue, KEY), { status: "duplicate", id: "1" });
  assert.deepEqual(db.log.slice(1).map(({ text }) => text.split(" ")[0]), ["INSERT", "SELECT"]);
  assert.deepEqual(await commit(queue, KEY, { page: "/other" }), { status: "conflict" });

  // A key stays taken after delivery.
  const [message] = await queue.receive();
  assert.equal((await queue.ack(message)).ok, true);
  assert.deepEqual(await commit(queue, KEY), { status: "duplicate", id: "1" });
  assert.deepEqual(await commit(queue, KEY, { page: "/other" }), { status: "conflict" });
  assert.equal(db.row(1).delivery_state, "delivered");
  assert.equal(db.table.size, 1);
});

test("the same event in another key order, or without its line, is the same event", async () => {
  const { db, queue } = setup();
  const shuffled = Object.fromEntries(Object.entries(event()).reverse());
  assert.equal((await queue.commit(KEY, JSON.stringify(shuffled), shuffled)).status, "created");
  assert.equal(db.row(1).canonical_event, line());
  for (const given of [undefined, null, line()]) assert.equal((await queue.commit(KEY, given, event())).status, "duplicate");
});

test("commit refuses what is not a valid event, and never rejects", async () => {
  const { db, queue } = setup({ environment: "production" });
  const invalid = failure("invalid_event");
  for (const [key, given, value] of [
    ["short", line(), event()], [undefined, line(), event()], [`${KEY}\n`, line(), event()], [KEY, line(), null], [KEY, line(), { ...event(), extra: SECRET }],
    [KEY, line({ page: "/other" }), event()], [KEY, "{", event()], [KEY, SECRET, event()], [KEY, 7, event()], [KEY, "", event()], [KEY, null, new Proxy(event(), { get: boom })],
  ]) assert.deepEqual(await queue.commit(key, given, value), invalid);
  assert.deepEqual(await commit(queue, KEY, { environment: "test" }), failure("environment_mismatch"));
  assert.deepEqual(await queue.enqueue({ envelope: envelope({ environment: "test" }) }), refusal("queue_rejected"));
  assert.equal(db.log.length, 0, "nothing was sent");
  assert.equal((await queue.commit(KEY, line(), event(), null)).status, "created");
});

test("an insert that lost a race looks again in a statement of its own", async () => {
  for (const [stored, want] of [[line(), { status: "duplicate", id: "41" }], [line({ page: "/other" }), { status: "conflict" }]]) {
    const { queue, calls } = scripted([rows(), rows({ id: "41", payload_sha256: sha256(stored) })]);
    assert.deepEqual(await queue.commit(KEY, line(), event()), want);
    assert.match(calls[0].text, /^INSERT .* ON CONFLICT \(idempotency_key\) DO NOTHING RETURNING id$/);
    assert.deepEqual([calls[1].text, calls[1].params], [`SELECT id, payload_sha256 FROM ${TARGET} WHERE idempotency_key = $1 LIMIT 1`, [KEY]]);
    assert.equal(calls.length, 2);
  }
  assert.deepEqual(await scripted(rows()).queue.commit(KEY, line(), event()), failure("queue_error", true), "pruned in between");
});

test("only a readable row confirms that an event was stored", async () => {
  const unconfirmed = failure("queue_unconfirmed_ack");
  for (const reply of [undefined, null, "OK", 1, {}, { rowCount: 1 }, { rows: null }, rows({}), rows(null), rows({ id: "x" }), rows({ id: 0 }), rows({ id: -1 }), rows({ id: 1.5 }), rows({ id: 2 ** 60 })]) {
    assert.deepEqual(await scripted(() => reply).queue.commit(KEY, line(), event()), unconfirmed, inspect(reply));
  }
  for (const id of [5, 5n, "5"]) assert.deepEqual(await scripted([[{ id }]]).queue.commit(KEY, line(), event()), { status: "created", id: "5" });
  // A client that renames columns must not turn a repeat into a conflict.
  assert.deepEqual(await scripted([rows(), rows({ id: "1", payloadSha256: sha256(line()) })]).queue.commit(KEY, line(), event()), unconfirmed);
});

test("maxPending refuses new events, but still recognizes stored ones", async () => {
  const { db, queue } = setup({ maxPending: 2 });
  assert.equal((await commit(queue, "event-key-1")).status, "created");
  assert.equal((await commit(queue, "event-key-2")).status, "created");
  assert.deepEqual(await commit(queue, "event-key-3"), failure("queue_overloaded", true));
  assert.deepEqual(await commit(queue, "event-key-1"), { status: "duplicate", id: "1" });
  assert.deepEqual(await commit(queue, "event-key-1", { page: "/other" }), { status: "conflict" });
  assert.deepEqual(await queue.enqueue({ envelope: envelope({}, "event-key-3") }), refusal("queue_overloaded", true));

  const [message] = await queue.receive({ maxMessages: 1 });
  assert.equal((await commit(queue, "event-key-3")).status, "failed", "a leased event still counts");
  await queue.ack(message);
  assert.equal((await commit(queue, "event-key-3")).status, "created");
  assert.equal(db.table.size, 3);

  // A pinned queue counts its own environment.
  const pinned = setup({ maxPending: 1, environment: "production" });
  pinned.db.seed("test-key-1", { environment: "test" });
  assert.equal((await commit(pinned.queue, KEY)).status, "created");
  assert.equal(pinned.db.log[0].text, `SELECT 1 FROM ${TARGET} WHERE delivery_state IN ('pending', 'leased') AND environment = $2 OFFSET $1 LIMIT 1`);
});

test("enqueue works behind createQueueSink", async () => {
  const { db, queue } = setup();
  const sink = createQueueSink({ queue });
  const first = await sink(event(), { idempotencyKey: KEY });
  assert.deepEqual([first.ok, first.reason, first.messageId, first.driver], [true, "enqueued", "1", "postgres"]);
  assert.equal((await sink(event(), { idempotencyKey: KEY })).ok, true);
  const conflict = await sink(event({ page: "/other" }), { idempotencyKey: KEY });
  assert.deepEqual([conflict.ok, conflict.reason, conflict.retryable], [false, "queue_rejected", false]);
  assert.equal(db.table.size, 1);

  assert.deepEqual(await queue.enqueue({ body: JSON.stringify(envelope()) }), { ok: true, messageId: "1", duplicate: true });
  assert.deepEqual(await queue.enqueue({ envelope: envelope({}, "event-key-2") }), { ok: true, messageId: "2" });
  for (const item of [undefined, null, {}, { body: "{" }, { body: line() }, { envelope: {} }, { envelope: { ...envelope(), extra: 1 } }, new Proxy({}, { get: boom })]) {
    assert.deepEqual(await queue.enqueue(item), refusal("invalid_event"));
  }
  const refusing = createQueueSink({ queue: createPostgresQueue({ query: boom }) });
  noSecret(await refusing(event()));
});

test("an aborted signal ends the call, even when the client hangs", async () => {
  const { queue, calls } = scripted(rows({ id: "1" }));
  assert.deepEqual(await queue.commit(KEY, line(), event(), { signal: AbortSignal.abort() }), failure("queue_timeout", true));
  assert.equal(calls.length, 0);
  const hung = scripted(() => new Promise(() => {})).queue;
  const run = method => { const controller = new AbortController(); setTimeout(() => controller.abort(new Error(SECRET)), 5); return method({ signal: controller.signal }); };
  assert.deepEqual(await run(options => hung.enqueue({ envelope: envelope() }, options)), refusal("queue_timeout", true));
  assert.deepEqual(await run(options => hung.ack(held(), options)), refusal("queue_timeout", true));
  await assert.rejects(run(options => hung.receive(options)), { name: "PostgresQueueError", code: "queue_timeout" });
});

// --- Consumer ----------------------------------------------------------------------

test("receive leases new events in one statement, and rebuilds their envelopes", async () => {
  const { db, queue } = setup({ generateLeaseToken: () => TOKEN, leaseMs: 40_000 });
  await commit(queue, KEY);
  db.advance(1_500);
  const [message, ...rest] = await queue.receive();
  assert.equal(rest.length, 0);
  assert.deepEqual(message, {
    id: "1", body: JSON.stringify(envelope()), deliveryCount: 1, receipt: { id: "1", consumer: "w1", leaseToken: TOKEN, deliveryCount: 1 },
    reclaimed: false, idempotencyKey: KEY, enqueuedAt: "2026-12-21T17:51:16Z", event: event(),
  });
  assert.ok(Object.isFrozen(message) && Object.isFrozen(message.receipt));
  assert.equal(parseQueueEnvelope(message.body).ok, true);
  const { text, params } = db.log.at(-1);
  assert.deepEqual(params, [10, "w1", TOKEN, 40_000]);
  assert.match(text, /^WITH candidates AS \( SELECT id FROM .+ WHERE delivery_state = 'pending' AND delivery_count = 0 AND available_at <= now\(\) ORDER BY available_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT \$1 \) UPDATE /);
  const row = db.row(1);
  assert.deepEqual([row.delivery_state, row.lease_owner, row.lease_token, row.lease_expires_at], ["leased", "w1", TOKEN, db.now() + 40_000]);
  assert.deepEqual(await queue.receive({ waitTimeMs: 60_000 }), [], "it does not wait");
});

test("new events and retries are taken by different calls, each due one once", async () => {
  const { db, queue } = setup();
  for (let i = 1; i <= 4; i++) await commit(queue, `event-key-${i}`);
  const [first, second] = await queue.receive({ maxMessages: 2 });
  assert.deepEqual([first.id, second.id], ["1", "2"], "oldest first");
  assert.deepEqual(await queue.claimPending(), [], "leases have not ended");
  assert.deepEqual(await queue.nack(first, { delayMs: 60_001 }), { ok: true });

  db.locked.add(3); // another worker is taking it
  assert.deepEqual((await queue.receive()).map(m => m.id), ["4"]);
  db.locked.clear();
  db.advance(30_000); // the end of the leases of 2 and 4
  const reclaimed = await queue.claimPending();
  assert.deepEqual(reclaimed.map(m => [m.id, m.deliveryCount, m.reclaimed]), [["2", 2, true], ["4", 2, true]]);
  assert.notEqual(reclaimed[0].receipt.leaseToken, second.receipt.leaseToken);
  assert.match(db.log.at(-1).text, /WHERE \(\(delivery_state = 'leased' AND lease_expires_at <= now\(\)\) OR \(delivery_state = 'pending' AND delivery_count > 0 AND available_at <= now\(\)\)\) ORDER BY COALESCE\(lease_expires_at, available_at\) ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT \$1/);

  // The worker that lost the lease cannot settle it, though it has the same name.
  assert.deepEqual(await queue.ack(second), refusal("queue_lease_lost"));
  assert.deepEqual(await queue.ack(reclaimed[0]), { ok: true, ackedCount: 1 });
  assert.deepEqual(await queue.claimPending(), [], "the retry is not due");
  assert.deepEqual((await queue.receive()).map(m => m.id), ["3"], "a retry is not a new event");
  db.advance(30_001);
  assert.deepEqual((await queue.claimPending({ maxMessages: 1 })).map(m => m.id), ["3"], "the longest overdue comes first");
  assert.deepEqual((await queue.claimPending()).map(m => m.id).sort(), ["1", "4"]);
});

test("only a consumer can receive, and its options are checked", async () => {
  const producer = scripted(rows(), { consumer: null });
  for (const run of [producer.queue.receive, producer.queue.claimPending]) {
    await assert.rejects(run(), { name: "TypeError", code: "queue_misconfigured", message: 'marque: Postgres queue option "consumer" is required to receive messages' });
  }
  const { queue, calls } = scripted(rows());
  for (const maxMessages of [0, 1001, 1.5, "10", null]) for (const run of [queue.receive, queue.claimPending]) await assert.rejects(run({ maxMessages }), TypeError);
  for (const value of [-1, 0.5, "0"]) {
    await assert.rejects(queue.receive({ waitTimeMs: value }), TypeError);
    await assert.rejects(queue.claimPending({ minIdleMs: value }), TypeError);
  }
  assert.equal(producer.calls.length + calls.length, 0);
});

test("each call gets a lease token of its own, and a bad one leases nothing", async () => {
  const { db, queue } = setup();
  await queue.receive();
  await queue.receive();
  const tokens = db.log.map(({ params }) => params[2]);
  assert.notEqual(tokens[0], tokens[1]);
  for (const token of tokens) assert.match(token, /^[0-9a-f-]{36}$/);
  for (const generateLeaseToken of [() => "short", () => "a".repeat(129), () => "with a space", () => null, async () => TOKEN, boom]) {
    const bad = scripted(rows(), { generateLeaseToken });
    const error = await bad.queue.receive().catch(caught => caught);
    assert.deepEqual([error.name, error.code, bad.calls.length], ["PostgresQueueError", "queue_misconfigured", 0]);
    noSecret(error);
  }
});

test("a pinned queue never touches the other environment", async () => {
  const { db, queue } = setup({ environment: "test", generateLeaseToken: () => TOKEN });
  db.seed("prod-key-1");
  db.seed("test-key-1", { environment: "test" });
  const messages = await queue.receive();
  assert.deepEqual(messages.map(m => [m.id, m.event.environment]), [["2", "test"]]);
  assert.match(db.log.at(-1).text, /available_at <= now\(\) AND environment = \$5 ORDER BY/);

  // Not even with a receipt from a queue without a pin.
  const [other] = await createPostgresQueue({ query: db.query, consumer: "w1", generateLeaseToken: () => TOKEN }).receive();
  assert.equal(other.id, "1");
  for (const run of [queue.ack, queue.nack, queue.release, m => queue.deadLetter(m, {})]) assert.deepEqual(await run(other), refusal("queue_lease_lost"));
  db.advance(30_000);
  assert.deepEqual((await queue.claimPending()).map(m => m.id), ["2"]);
  assert.equal(db.row(1).delivery_count, 1);
});

test("a corrupt row is dead-lettered without losing the batch", async () => {
  const { db, queue } = setup({ environment: "production" });
  db.seed("event-key-1", {}, { canonical_event: "{broken" });
  db.seed("event-key-2", {}, { canonical_event: null });
  db.seed("event-key-3", {}, { canonical_event: line({ environment: "test" }) }); // the column says production
  db.seed("event-key-4");
  const messages = await queue.receive();
  assert.deepEqual(messages.map(m => [m.id, m.body]).slice(0, 3), [["1", "{broken"], ["2", ""], ["3", line({ environment: "test" })]]);
  assert.deepEqual(Object.keys(messages[0]), ["id", "body", "deliveryCount", "receipt", "reclaimed"]);

  const delivered = [];
  const { deliverBatch } = createQueueDeliverer({
    sink: async (value, { idempotencyKey }) => { delivered.push(value); return { ok: true, reason: "ack", status: 201, idempotencyKey }; },
  });
  const summary = await deliverBatch(messages, { onAck: m => queue.ack(m), onDeadLetter: (m, _, info) => queue.deadLetter(m, info) });
  assert.deepEqual([summary.delivered, summary.deadLettered, summary.failed], [1, 3, 0]);
  assert.deepEqual(delivered, [event()]);
  assert.deepEqual(db.states(), { 1: "dead_letter", 2: "dead_letter", 3: "dead_letter", 4: "delivered" });
  assert.deepEqual([db.row(1).last_error_reason, db.row(1).dead_letter_poison], ["invalid_json", true]);
});

test("a reply that cannot be read is an error, not an empty queue", async () => {
  for (const reply of [undefined, null, "OK", {}]) await assert.rejects(scripted(() => reply).queue.receive(), { code: "queue_error" });
  for (const row of [null, {}, { id: "1", deliveryCount: 1, canonicalEvent: line() }, { id: "1", delivery_count: 0, canonical_event: line() }, { id: "1", delivery_count: 1 }]) {
    await assert.rejects(scripted(rows(row)).queue.receive(), { code: "queue_misconfigured" });
  }
  // A missing or renamed column is a mistake in the setup: the event is not poison, and its time is not now.
  const good = { id: "1", delivery_count: 1, canonical_event: line(), idempotency_key: KEY, received_at: "2026-12-21T17:51:16Z" };
  assert.equal((await scripted(rows(good)).queue.receive())[0].enqueuedAt, good.received_at);
  const { idempotency_key, received_at, ...rest } = good;
  for (const row of [
    { ...rest, received_at }, { ...rest, received_at, idempotencyKey: KEY }, { ...good, idempotency_key: null },
    { ...rest, idempotency_key }, { ...rest, idempotency_key, receivedAt: received_at },
    ...[null, "", "yesterday", "2026-12-21 17:51:16", new Date(NaN), NaN, {}].map(value => ({ ...good, received_at: value })),
  ]) {
    for (const take of ["receive", "claimPending"]) {
      await assert.rejects(scripted(rows(good, row)).queue[take](), { name: "PostgresQueueError", code: "queue_misconfigured" }, inspect(row));
    }
  }
  // Clients parse timestamps and integers differently.
  for (const received_at of ["2026-12-21T17:51:16Z", new Date(START)]) {
    const [message] = await scripted([[{ id: 9n, idempotency_key: KEY, canonical_event: line(), delivery_count: "1", received_at }]]).queue.receive();
    assert.deepEqual([message.id, message.deliveryCount, message.body], ["9", 1, JSON.stringify(envelope())]);
  }
});

// --- Settling ------------------------------------------------------------------------

test("ack, nack, release and deadLetter change only a row that is still held", async () => {
  const fence = "WHERE id = $1::bigint AND delivery_state = 'leased' AND lease_owner = $2 AND lease_token = $3 AND delivery_count = $4";
  const cleared = "lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = now()";
  const { queue, calls } = scripted(rows({ id: "7" }));
  const message = held("7", { receipt: { id: "7", consumer: "w9", leaseToken: TOKEN, deliveryCount: 4 } });
  assert.deepEqual(await queue.ack(message), { ok: true, ackedCount: 1 });
  assert.deepEqual(await queue.nack(message, { delayMs: 7_000, reason: "server_error", status: 503, action: "retry" }), { ok: true });
  assert.deepEqual(await queue.deadLetter(message, { reason: "client_error", status: 409, poison: true, exhausted: false }), { ok: true, messageId: "7", acked: true });
  assert.deepEqual(await queue.release(message, { delayMs: 7_000, reason: "aborted", status: 503, action: "release" }), { ok: true });
  assert.deepEqual(calls.map(({ text }) => text), [
    `UPDATE ${TARGET} SET delivery_state = 'delivered', delivered_at = now(), last_error_reason = NULL, last_error_status = NULL, ${cleared} ${fence} RETURNING id`,
    `UPDATE ${TARGET} SET delivery_state = 'pending', available_at = now() + ($5::bigint * interval '1 millisecond'), last_error_reason = $6, last_error_status = $7, ${cleared} ${fence} RETURNING id`,
    `UPDATE ${TARGET} SET delivery_state = 'dead_letter', dead_lettered_at = now(), last_error_reason = $5, last_error_status = $6, dead_letter_poison = $7, dead_letter_exhausted = $8, ${cleared} ${fence} RETURNING id`,
    `UPDATE ${TARGET} SET delivery_state = 'pending', delivery_count = GREATEST(0, delivery_count - 1), available_at = now() + ($5::bigint * interval '1 millisecond'), ${cleared} ${fence} RETURNING id`,
  ]);
  const held4 = ["7", "w9", TOKEN, 4];
  assert.deepEqual(calls.map(({ params }) => params), [held4, [...held4, 7_000, "server_error", 503], [...held4, "client_error", 409, true, false], [...held4, 7_000]]);

  const lost = scripted(rows()).queue;
  for (const run of [lost.ack, lost.nack, lost.release, m => lost.deadLetter(m, {})]) assert.deepEqual(await run(message), refusal("queue_lease_lost"));
  for (const reply of [undefined, null, {}, "OK", rows({}), rows({ id: "8" })]) {
    assert.deepEqual(await scripted(() => reply).queue.ack(message), refusal("queue_unconfirmed_ack"), inspect(reply));
  }
});

test("a receipt that is not one of ours settles nothing", async () => {
  const { queue, calls } = scripted(rows({ id: "7" }));
  const receipt = overrides => held("7", { receipt: { ...held().receipt, ...overrides } });
  for (const message of [
    null, undefined, {}, { id: "7" }, held("7", { receipt: null }), held("7", { receipt: "7" }), held("8", { receipt: held("7").receipt }), held("x"), held("0"), held("-1"),
    held(7), receipt({ consumer: null }), receipt({ consumer: "a b" }), receipt({ leaseToken: "short" }), receipt({ leaseToken: undefined }), receipt({ deliveryCount: 0 }),
    receipt({ deliveryCount: "1" }), new Proxy({}, { get: boom }),
  ]) for (const run of [queue.ack, queue.nack, queue.release, m => queue.deadLetter(m, {})]) assert.deepEqual(await run(message), refusal("queue_rejected"), inspect(message));
  assert.equal(calls.length, 0);
  for (const run of [queue.ack, queue.nack, queue.release]) assert.equal((await run(held(), null)).ok, true);
  assert.equal((await queue.deadLetter(held(), null, null)).ok, true);
});

test("what a retry or dead letter stores is a code, a status or nothing", async () => {
  for (const [delayMs, want] of [[undefined, 0], [null, 0], [NaN, 0], [-5, 0], [0.5, 1], [1e12, 12 * HOUR], [Infinity, 0], ["9", 0]]) {
    const { queue, calls } = scripted(rows({ id: "7" }));
    await queue.nack(held(), { delayMs });
    await queue.release(held(), { delayMs });
    assert.deepEqual(calls.map(({ params }) => params[4]), [want, want], inspect(delayMs));
  }
  for (const [reason, status] of [[SECRET, 99], ["Upper", 600], [7, "503"], ["a".repeat(65), 200.5], [undefined, undefined]]) {
    const { queue, calls } = scripted(rows({ id: "7" }));
    await queue.nack(held(), { reason, status });
    await queue.deadLetter(held(), { reason, status, poison: 1, exhausted: "true" });
    assert.deepEqual([calls[0].params.slice(5), calls[1].params.slice(4)], [[null, null], [null, null, false, false]]);
  }
  const { queue, calls } = scripted(rows({ id: "7" }));
  await queue.deadLetter(held(), new Proxy({}, { get: boom }));
  assert.deepEqual(calls[0].params.slice(4), [null, null, false, false]);
});

test("a finished row stays, with why and when", async () => {
  const { db, queue } = setup();
  for (const key of ["event-key-1", "event-key-2"]) await commit(queue, key);
  const [first, second] = await queue.receive();
  await queue.nack(first, { reason: "server_error", status: 503 });
  assert.deepEqual([db.row(1).last_error_reason, db.row(1).last_error_status], ["server_error", 503]);
  const [again] = await queue.claimPending();
  assert.equal(again.deliveryCount, 2);
  await queue.ack(again);
  const { delivery_state, delivered_at, last_error_reason, canonical_event } = db.row(1);
  assert.deepEqual([delivery_state, delivered_at, last_error_reason, canonical_event], ["delivered", START, null, line()]);
  assert.deepEqual(await queue.ack(again), refusal("queue_lease_lost"), "settled once");
  assert.deepEqual(await queue.deadLetter(second, { reason: "client_error", status: 400, poison: true }), { ok: true, messageId: "2", acked: true });
  assert.deepEqual([db.row(2).delivery_state, db.row(2).last_error_status, db.row(2).dead_letter_poison], ["dead_letter", 400, true]);
});

test("release takes back the delivery, keeps the last error, and stays fenced", async () => {
  const { db, queue } = setup();
  await commit(queue, KEY);
  const [first] = await queue.receive();
  assert.deepEqual(await queue.release(first, { delayMs: 5_000 }), { ok: true });
  const { delivery_state, delivery_count, available_at, lease_owner, lease_token, lease_expires_at } = db.row(1);
  assert.deepEqual([delivery_state, delivery_count, available_at, lease_owner, lease_token, lease_expires_at], ["pending", 0, db.now() + 5_000, null, null, null]);
  assert.deepEqual(await queue.release(first), refusal("queue_lease_lost"), "released once");
  assert.deepEqual([await queue.receive(), await queue.claimPending()], [[], []], "not due yet");

  // It is new again. The count repeats, but the old receipt still settles nothing.
  db.advance(5_000);
  const [second] = await queue.receive();
  assert.deepEqual([second.id, second.deliveryCount], ["1", first.deliveryCount]);
  for (const run of [queue.ack, queue.nack, queue.release, m => queue.deadLetter(m, {})]) assert.deepEqual(await run(first), refusal("queue_lease_lost"));

  await queue.nack(second, { reason: "server_error", status: 503 });
  const [third] = await queue.claimPending();
  assert.deepEqual(await queue.release(third), { ok: true });
  assert.deepEqual([db.row(1).delivery_count, db.row(1).last_error_reason, db.row(1).last_error_status], [1, "server_error", 503]);
  assert.deepEqual((await queue.claimPending()).map(m => m.deliveryCount), [2]);
});

// --- Operations --------------------------------------------------------------------------

/** Five production rows, one for each state and one for a retry, and a poisoned test row. */
async function populate(options) {
  const { db, queue } = setup(options);
  const all = createPostgresQueue({ query: db.query, consumer: "w1", leaseMs: 1_000 });
  for (let i = 1; i <= 4; i++) db.seed(`event-key-${i}`);
  db.seed("test-key-5", { environment: "test" });
  const [delivered, exhausted, retried, leased, poisoned] = await all.receive();
  db.advance(500);
  await all.ack(delivered);
  await all.deadLetter(exhausted, { reason: "server_error", status: 503, exhausted: true });
  await all.nack(retried, { delayMs: 60_000 });
  await all.deadLetter(poisoned, { reason: "client_error", status: 400, poison: true });
  db.seed("event-key-6");
  db.log.length = 0;
  return { db, queue, all, leased };
}

test("inspect counts by state and environment", async () => {
  const { db, queue } = await populate();
  db.advance(1_000);
  const counts = {
    schema: "marque_analytics", table: "events", environment: null, pendingCount: 2, readyCount: 1, leasedCount: 1, expiredLeaseCount: 1, deliveredCount: 1,
    deadLetterCount: 2, poisonDeadLetterCount: 1, exhaustedDeadLetterCount: 1, oldestUndeliveredAgeMs: 1_500, lastDeliveredAt: "2026-12-21T17:51:16Z",
  };
  const all = await queue.inspect();
  assert.deepEqual(all, counts);
  assert.ok(Object.isFrozen(all));
  assert.deepEqual(db.log[0].params, []);
  assert.deepEqual(await queue.inspect({ environment: "production" }), { ...counts, environment: "production", deadLetterCount: 1, poisonDeadLetterCount: 0 });
  assert.match(db.log[1].text, /WHERE environment = \$1$/);

  const pinned = createPostgresQueue({ query: db.query, environment: "test" });
  const own = await pinned.inspect();
  assert.deepEqual([own.environment, own.deadLetterCount, own.pendingCount, own.oldestUndeliveredAgeMs, own.lastDeliveredAt], ["test", 1, 0, null, null]);
  assert.deepEqual(await pinned.inspect({ environment: "test" }), own);
  await assert.rejects(pinned.inspect({ environment: "production" }), TypeError);
  await assert.rejects(queue.inspect({ environment: "staging" }), TypeError);
  for (const reply of [rows(), rows({}), undefined]) await assert.rejects(scripted(() => reply).queue.inspect(), { code: "queue_error" });
});

test("replay skips poison unless told to, and starts the count again", async () => {
  const { db, queue } = await populate();
  assert.deepEqual(await queue.replayDeadLetters(), { ok: true, replayedCount: 1, replayedIds: ["2"] });
  assert.match(db.log[0].text, /WHERE delivery_state = 'dead_letter' AND NOT dead_letter_poison ORDER BY dead_lettered_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT \$1/);
  const row = db.row(2);
  assert.deepEqual(
    [row.delivery_state, row.delivery_count, row.available_at, row.last_error_reason, row.last_error_status, row.dead_letter_exhausted],
    ["pending", 0, db.now(), null, null, false],
  );
  assert.deepEqual(await queue.replayDeadLetters({ includePoison: true, environment: "production" }), { ok: true, replayedCount: 0, replayedIds: [] });
  const replayed = await queue.replayDeadLetters({ includePoison: true });
  assert.deepEqual(replayed, { ok: true, replayedCount: 1, replayedIds: ["5"] });
  assert.ok(Object.isFrozen(replayed) && Object.isFrozen(replayed.replayedIds));
  assert.deepEqual((await queue.receive()).map(m => [m.id, m.deliveryCount]), [["6", 1], ["2", 1], ["5", 1]].sort(([a], [b]) => a - b));
});

test("replay takes chosen rows, up to a limit, and only in its environment", async () => {
  const { db, queue } = setup({ environment: "production" });
  for (let i = 1; i <= 4; i++) db.seed(`event-key-${i}`);
  db.seed("test-key-5", { environment: "test" });
  for (const row of [...db.table.values()]) db.table.set(row.id, { ...row, delivery_state: "dead_letter", dead_lettered_at: START + row.id });
  assert.deepEqual((await queue.replayDeadLetters({ ids: [] })).replayedIds, [], "an empty list is not every row");
  assert.deepEqual((await queue.replayDeadLetters({ ids: ["3", "5"] })).replayedIds, ["3"]);
  assert.deepEqual(db.log.at(-1).params, [100, "production", "{3,5}"]);
  assert.deepEqual((await queue.replayDeadLetters({ limit: 1 })).replayedIds, ["1"]);
  db.log.length = 0;
  for (const options of [
    null, { environment: "test" }, { environment: "staging" }, { limit: 0 }, { limit: 1001 }, { includePoison: 1 }, { ids: "1" }, { ids: [1] }, { ids: ["1; s3cr3t"] },
    { ids: ["0"] }, { ids: Array(1001).fill("1") },
  ]) assert.deepEqual(await queue.replayDeadLetters(options), refusal("queue_rejected"), inspect(options));
  assert.equal(db.log.length, 0);
  assert.equal(db.row(5).delivery_state, "dead_letter");
});

test("prune deletes only old finished events", async () => {
  const { db, queue } = await populate();
  // The driver compares `before` with the real clock.
  const shift = Date.now() - 3 * HOUR - START;
  const times = ["received_at", "available_at", "lease_expires_at", "delivered_at", "dead_lettered_at"];
  for (const row of [...db.table.values()]) {
    db.table.set(row.id, { ...row, ...Object.fromEntries(times.map(name => [name, row[name] === null ? null : row[name] + shift])) });
  }
  db.advance(shift + 3 * HOUR);
  const before = Date.now() - HOUR - 1_000;
  const deleted = await queue.pruneDelivered({ before });
  assert.deepEqual(deleted, { ok: true, deletedCount: 1 });
  assert.ok(Object.isFrozen(deleted));
  assert.deepEqual(db.log[0].params, [new Date(before).toISOString(), 1_000]);
  assert.deepEqual(db.states(), { 2: "dead_letter", 3: "pending", 4: "leased", 5: "dead_letter", 6: "pending" });

  assert.deepEqual(await queue.pruneDelivered({ before: Date.UTC(2020, 0), includeDeadLetter: true }), { ok: true, deletedCount: 0 });
  assert.deepEqual(await queue.pruneDelivered({ before, includeDeadLetter: true, environment: "test" }), { ok: true, deletedCount: 1 });
  // A dead letter replayed while the statement runs is kept.
  db.betweenPruneSteps = () => db.table.set(2, { ...db.row(2), delivery_state: "pending", dead_lettered_at: null });
  assert.deepEqual(await queue.pruneDelivered({ before: new Date(before), includeDeadLetter: true, limit: 5 }), { ok: true, deletedCount: 0 });
  assert.deepEqual(db.states(), { 2: "pending", 3: "pending", 4: "leased", 6: "pending" });
});

test("prune skips rows that another prune holds", async () => {
  const { db, queue } = setup();
  for (let i = 1; i <= 4; i++) {
    db.seed(`event-key-${i}`);
    db.table.set(i, { ...db.row(i), delivery_state: "delivered", delivered_at: Date.UTC(2020, 0, i), received_at: Date.UTC(2020, 0, i) });
  }
  db.locked.add(1).add(2);
  assert.deepEqual(await queue.pruneDelivered({ before: "2021-01-01", limit: 2 }), { ok: true, deletedCount: 2 }, "a full batch, from the rows that are free");
  assert.deepEqual(Object.keys(db.states()), ["1", "2"]);
  assert.match(db.log.at(-1).text, /ORDER BY received_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT \$2 \) DELETE FROM /);
});

test("prune honors its limit, and refuses a recent or unreadable cutoff", async () => {
  const { db, queue } = setup({ environment: "production" });
  for (let i = 1; i <= 3; i++) {
    db.seed(`event-key-${i}`);
    db.table.set(i, { ...db.row(i), delivery_state: "delivered", delivered_at: Date.UTC(2020, 0, i), received_at: Date.UTC(2020, 0, i) });
  }
  assert.deepEqual(await queue.pruneDelivered({ before: "2021-01-01", limit: 2 }), { ok: true, deletedCount: 2 });
  assert.deepEqual(Object.keys(db.states()), ["3"], "oldest first");
  db.log.length = 0;
  for (const options of [
    undefined, null, {}, { before: null }, { before: SECRET }, { before: "yesterday" }, { before: "2021-01-01T00:00:00" }, { before: NaN }, { before: Infinity }, { before: new Date(NaN) },
    { before: Date.now() }, { before: Date.now() - HOUR + 5_000 }, { before: Date.now() + HOUR, minAgeMs: 0 }, { before: "2021-01-01", minAgeMs: -1 },
    { before: "2021-01-01", minAgeMs: 366 * 24 * HOUR }, { before: "2021-01-01", limit: 0 }, { before: "2021-01-01", limit: 10_001 },
    { before: "2021-01-01", includeDeadLetter: "yes" }, { before: "2021-01-01", environment: "test" },
  ]) assert.deepEqual(await queue.pruneDelivered(options), refusal("queue_rejected"), inspect(options));
  assert.equal(db.log.length, 0);
  assert.equal((await queue.pruneDelivered({ before: Date.now(), minAgeMs: 0 })).deletedCount, 1);
});

// --- Forwarder -----------------------------------------------------------------------------

const acked = async (_, { idempotencyKey }) => ({ ok: true, outcome: "delivered", reason: "ack", status: 201, retryable: false, idempotencyKey });
const answer = fields => async (_, { idempotencyKey }) => ({ ok: false, outcome: "failed", retryable: false, idempotencyKey, ...fields });

/** `count` stored events, and a forwarder over them. */
function forwarding(count, options = {}, queueOptions = {}) {
  const { db, queue } = setup({ environment: "production", ...queueOptions });
  for (let i = 1; i <= count; i++) db.seed(`event-key-${i}`);
  return { db, queue, forwarder: createPostgresForwarder({ queue, sink: acked, environment: "production", ...options }) };
}
const zeros = { received: 0, reclaimed: 0, delivered: 0, retried: 0, deferred: 0, deadLettered: 0, failed: 0, driverErrors: 0, queueStats: null };
const withoutTime = ({ durationMs, ...rest }) => { assert.ok(Number.isInteger(durationMs) && durationMs >= 0); return rest; };

test("forwarder options are checked, and environments cannot be crossed", () => {
  const { queue } = setup({ environment: "production" });
  const good = { queue, sink: acked, environment: "production" };
  const { runOnce, environment } = createPostgresForwarder(good);
  assert.deepEqual([typeof runOnce, environment], ["function", "production"]);
  const pattern = /^marque: Postgres forwarder option/;
  for (const options of [undefined, null, SECRET]) refuse(() => createPostgresForwarder(options));
  for (const [name, values] of Object.entries({
    queue: [
      undefined, null, SECRET, {}, { ...queue, receive: null }, { ...queue, ack: undefined }, { ...queue, leaseMs: undefined }, { ...queue, leaseMs: 1.5 },
      { ...queue, consumer: null }, { ...queue, consumer: "" }, { ...queue, consumer: "has space" },
    ],
    sink: [undefined, null, SECRET], environment: [undefined, null, "staging", "test"],
    sinkMaxTotalMs: [0, 600_001, 1.5, null, 30_000, 40_000], maxBatches: [0, 101], batchSize: [0, 1001], concurrency: [0, 33], maxDurationMs: [0, 900_001],
    shutdownGraceMs: [-1, 60_001], maxDeliveries: [0, 1001, "5"], defaultRetryDelayMs: [-1, 43_200_001], maxRetryDelayMs: [-1, 43_200_001], deferDelayMs: [-1, 3_600_001],
    stopOnDefer: [null, 1], includeInspect: ["yes"], onBatch: [SECRET], onDelivery: [7], onError: [{}], now: [7],
  })) for (const value of values) refuse(() => createPostgresForwarder({ ...good, [name]: value }), pattern);
  createPostgresForwarder({ ...good, sinkMaxTotalMs: 29_999, maxDeliveries: null });

  for (const pinned of [null, "test"]) refuse(() => createPostgresForwarder({ ...good, queue: setup({ environment: pinned }).queue }), pattern);
  refuse(() => createPostgresForwarder({ ...good, queue: setup({ environment: "test" }).queue, environment: "production" }), pattern);
  // Real Postgres queue without consumer fails fast at forwarder construction; ingress still works without consumer.
  const ingressOnly = createPostgresQueue({ query: () => ({ rows: [] }), environment: "production" });
  assert.equal(ingressOnly.consumer, null);
  refuse(() => createPostgresForwarder({ ...good, queue: ingressOnly }), pattern);
});

test("a run delivers everything there is, in bounded batches", async () => {
  const calls = [];
  const batches = [];
  const { db, forwarder } = forwarding(5, {
    batchSize: 2, onBatch: batch => batches.push(batch.total),
    sink: async (value, options) => { calls.push([value, options]); return acked(value, options); },
  });
  const summary = await forwarder.runOnce();
  assert.ok(Object.isFrozen(summary));
  assert.deepEqual(withoutTime(summary), { ...zeros, ok: true, environment: "production", stopReason: "drained", batches: 3, received: 5, delivered: 5 });
  assert.deepEqual(batches, [2, 2, 1]);
  assert.ok(Object.values(db.states()).every(state => state === "delivered"));
  assert.deepEqual(calls.map(([, { idempotencyKey }]) => idempotencyKey).sort(), [1, 2, 3, 4, 5].map(i => `event-key-${i}`));
  for (const [value, options] of calls) {
    assert.deepEqual([value, Object.keys(options)], [event(), ["idempotencyKey", "signal"]]);
    assert.ok(options.signal instanceof AbortSignal && !options.signal.aborted);
  }
  assert.deepEqual(withoutTime(await forwarder.runOnce()), { ...zeros, ok: true, environment: "production", stopReason: "drained", batches: 1 });
});

test("a run stops at maxBatches, and a call can lower it", async () => {
  const { db, forwarder } = forwarding(6, { batchSize: 2, maxBatches: 2 });
  assert.deepEqual([(await forwarder.runOnce({ maxBatches: 1 })), (await forwarder.runOnce())].map(run => [run.stopReason, run.batches, run.delivered]), [["max_batches", 1, 2], ["max_batches", 2, 4]]);
  assert.ok(Object.values(db.states()).every(state => state === "delivered"));
  for (const options of [null, { maxBatches: 0 }, { maxDurationMs: 0 }, { includeInspect: 1 }, { signal: {} }]) await assert.rejects(forwarder.runOnce(options), TypeError);
});

test("a run stops when the collector refuses every event, and they wait", async () => {
  const { db, forwarder } = forwarding(4, { batchSize: 2, concurrency: 1, sink: answer({ reason: "auth_failed", status: 401 }) });
  const summary = await forwarder.runOnce();
  assert.deepEqual([summary.stopReason, summary.ok, summary.batches, summary.deferred, summary.delivered], ["deferred", true, 1, 1, 0]);
  const row = db.row(1);
  assert.deepEqual([row.delivery_state, row.available_at, row.last_error_reason, row.last_error_status], ["pending", db.now() + 60_000, "auth_failed", 401]);

  assert.equal(db.row(2).delivery_state, "pending");

  const patient = forwarding(4, { batchSize: 2, stopOnDefer: false, sink: answer({ reason: "auth_failed", status: 401 }) });
  assert.deepEqual([(await patient.forwarder.runOnce())].map(run => [run.stopReason, run.batches, run.deferred]), [["drained", 3, 4]]);
});

test("events that a refusing collector never saw are handed back, uncounted", async () => {
  let sink = answer({ reason: "auth_failed", status: 401 });
  const { db, queue, forwarder } = forwarding(5, { concurrency: 1, stopOnDefer: true, sink: (...args) => sink(...args) });
  const { stopReason, ok, deferred, retried, failed } = await forwarder.runOnce();
  assert.deepEqual({ stopReason, ok, deferred, retried, failed }, { stopReason: "deferred", ok: true, deferred: 1, retried: 0, failed: 5 });
  assert.deepEqual([db.row(1).delivery_state, db.row(1).delivery_count], ["pending", 1]);
  for (const id of [2, 3, 4, 5]) {
    const { delivery_state, delivery_count, available_at, lease_owner, last_error_reason } = db.row(id);
    assert.deepEqual([delivery_state, delivery_count, available_at, lease_owner, last_error_reason], ["pending", 0, db.now() + 60_000, null, null]);
  }
  db.advance(30_000);
  assert.deepEqual([(await queue.inspect()).expiredLeaseCount, (await forwarder.runOnce()).received], [0, 0], "the lease is over, but they still wait");
  db.advance(30_000);
  sink = acked;
  const healthy = await forwarder.runOnce();
  assert.deepEqual([healthy.received, healthy.reclaimed, healthy.delivered], [4, 1, 5]);
});

test("events whose release fails stay leased, and count as retried", async () => {
  const lost = new Set(["3", "4"]);
  const db = createFakePostgres();
  const query = (text, params, extra) => {
    if (text.includes("GREATEST(0, delivery_count - 1)") && lost.has(params[0])) throw Object.assign(new Error(SECRET), { code: "08006" });
    return db.query(text, params, extra);
  };
  const queue = createPostgresQueue({ query, consumer: "w1", environment: "production" });
  for (let i = 1; i <= 5; i++) db.seed(`event-key-${i}`);
  const forwarder = createPostgresForwarder({
    queue, environment: "production", concurrency: 1, stopOnDefer: true, sink: answer({ reason: "auth_failed", status: 401 }),
  });
  const summary = await forwarder.runOnce();
  const { stopReason, delivered, deferred, retried, failed } = summary;
  assert.deepEqual({ stopReason, delivered, deferred, retried, failed }, { stopReason: "deferred", delivered: 0, deferred: 1, retried: 2, failed: 5 });
  assert.deepEqual(db.states(), { 1: "pending", 2: "pending", 3: "leased", 4: "leased", 5: "pending" });
  assert.deepEqual([1, 2, 3, 4, 5].map(id => db.row(id).delivery_count), [1, 0, 1, 1, 0]);
  noSecret(summary);

  // Their leases end, and the next deliveries count as the second ones.
  lost.clear();
  db.advance(60_000);
  const seen = [];
  const next = createPostgresForwarder({ queue, sink: acked, environment: "production", onDelivery: ({ id, deliveryCount }) => seen.push([id, deliveryCount]) });
  assert.equal((await next.runOnce()).delivered, 5);
  assert.deepEqual(seen.sort(), [["1", 2], ["2", 1], ["3", 2], ["4", 2], ["5", 1]]);
});

test("a temporary failure is retried when due, and dead-lettered in the end", async () => {
  const { db, forwarder } = forwarding(1, { maxDeliveries: 2, sink: answer({ reason: "server_error", status: 503, retryable: true }) });
  const first = await forwarder.runOnce();
  assert.deepEqual([first.retried, first.stopReason, first.ok], [1, "drained", true]);
  assert.deepEqual([db.row(1).available_at, db.row(1).last_error_reason, db.row(1).last_error_status], [db.now() + 60_000, "server_error", 503]);
  assert.equal((await forwarder.runOnce()).reclaimed, 0);
  db.advance(60_000);
  const last = await forwarder.runOnce();
  assert.deepEqual([last.reclaimed, last.deadLettered], [1, 1]);
  assert.deepEqual([db.row(1).delivery_state, db.row(1).last_error_status, db.row(1).dead_letter_exhausted, db.row(1).dead_letter_poison], ["dead_letter", 503, true, false]);
});

test("a driver error ends the run, and shows only its reason", async () => {
  const problems = [];
  const queue = createPostgresQueue({ query: async () => { throw Object.assign(new Error(SECRET), { code: "28P01", detail: SECRET }); }, consumer: "w1", environment: "production" });
  const forwarder = createPostgresForwarder({ queue, sink: acked, environment: "production", includeInspect: true, onError: problem => problems.push(problem) });
  const summary = await forwarder.runOnce();
  assert.deepEqual(withoutTime(summary), { ...zeros, ok: false, environment: "production", stopReason: "driver_error", batches: 1, driverErrors: 2 });
  assert.deepEqual(problems, [{ ok: false, operation: "claim", reason: "queue_auth_failed" }, { ok: false, operation: "receive", reason: "queue_auth_failed" }]);
  noSecret(summary, problems);
});

/** A sink that hangs until its signal aborts, or for good. */
const hanging = (respectsSignal, onStart = () => {}) => (_, { idempotencyKey, signal }) => new Promise(resolve => {
  onStart();
  if (respectsSignal) signal.addEventListener("abort", () => resolve({ ok: false, reason: "timeout", retryable: true, idempotencyKey }), { once: true });
});

/** A sink that takes `ms`, unless its signal aborts first. */
const slow = ms => (_, { idempotencyKey, signal }) => new Promise(resolve => {
  const timer = setTimeout(() => resolve(acked(_, { idempotencyKey })), ms);
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    resolve({ ok: false, outcome: "failed", reason: "aborted", status: null, retryable: true, idempotencyKey });
  }, { once: true });
});

test("a delivery in flight at the deadline can finish, and is never dead-lettered for being cut off", async () => {
  const once = async options => {
    const { db, forwarder } = forwarding(0, { maxDeliveries: 2, maxDurationMs: 40, ...options });
    db.seed(KEY, {}, { delivery_count: 1 });
    const { ok, stopReason, delivered, retried, deadLettered } = await forwarder.runOnce();
    return { summary: { ok, stopReason, delivered, retried, deadLettered }, row: db.row(1) };
  };
  const finished = await once({ shutdownGraceMs: 500, sink: slow(80) });
  assert.deepEqual(finished.summary, { ok: true, stopReason: "deadline_exceeded", delivered: 1, retried: 0, deadLettered: 0 });
  assert.equal(finished.row.delivery_state, "delivered");

  const cut = await once({ shutdownGraceMs: 60, sink: slow(500) });
  assert.deepEqual(cut.summary, { ok: true, stopReason: "deadline_exceeded", delivered: 0, retried: 1, deadLettered: 0 });
  assert.deepEqual([cut.row.delivery_state, cut.row.delivery_count, cut.row.available_at, cut.row.last_error_reason], ["pending", 1, START, null], "as before the run");
});

test("a run that gives up reports the events it had settled", async () => {
  for (const [respectsSignal, state] of [[true, "pending"], [false, "leased"]]) {
    const last = respectsSignal ? slow(5_000) : hanging(false);
    const { db, forwarder } = forwarding(3, {
      concurrency: 1, maxDurationMs: 30, shutdownGraceMs: 40, sink: (value, options) => (options.idempotencyKey === "event-key-3" ? last : acked)(value, options),
    });
    const { ok, stopReason, received, delivered, failed } = await forwarder.runOnce();
    assert.deepEqual({ ok, stopReason, received, delivered, failed }, { ok: respectsSignal, stopReason: "deadline_exceeded", received: 3, delivered: 2, failed: 1 });
    assert.deepEqual(db.states(), { 1: "delivered", 2: "delivered", 3: state });
  }
});

test("the sink's signal aborts only near the end of the grace period, or at once without one", async () => {
  for (const [shutdownGraceMs, least] of [[200, 150], [0, 0]]) {
    const controller = new AbortController();
    let [stoppedAt, abortedAt] = [null, null];
    const sink = (_, { idempotencyKey, signal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => { abortedAt = performance.now(); resolve({ ok: false, reason: "aborted", retryable: true, idempotencyKey }); }, { once: true });
      setTimeout(() => { stoppedAt = performance.now(); controller.abort(); }, 5);
    });
    const { forwarder } = forwarding(1, { shutdownGraceMs, sink });
    assert.equal((await forwarder.runOnce({ signal: controller.signal })).stopReason, "aborted");
    assert.ok(abortedAt !== null && abortedAt - stoppedAt >= least, `after ${abortedAt - stoppedAt} ms`);
  }
});

test("the deadline aborts deliveries in flight, which are then retried", async () => {
  const { db, forwarder } = forwarding(3, { batchSize: 3, concurrency: 1, maxDurationMs: 20, shutdownGraceMs: 60, sink: hanging(true) });
  const summary = await forwarder.runOnce();
  assert.deepEqual([summary.stopReason, summary.ok, summary.batches, summary.delivered], ["deadline_exceeded", true, 1, 0]);
  // The one in flight got its answer recorded. Those never started are as they were.
  assert.deepEqual(db.states(), { 1: "pending", 2: "pending", 3: "pending" });
  assert.deepEqual([1, 2, 3].map(id => db.row(id).delivery_count), [1, 0, 0]);
  assert.equal(db.row(1).last_error_reason, "timeout");
});

test("the deadline also ends a run between batches", async () => {
  let clock = START;
  const { forwarder } = forwarding(4, { batchSize: 1, maxDurationMs: 10_000, now: () => clock, sink: (...args) => { clock += 6_000; return acked(...args); } });
  const summary = await forwarder.runOnce();
  assert.deepEqual([summary.stopReason, summary.batches, summary.delivered, summary.durationMs], ["deadline_exceeded", 2, 2, 12_000]);
});

test("a caller can abort, and a sink that ignores it is abandoned", async () => {
  const early = forwarding(1);
  assert.deepEqual(withoutTime(await early.forwarder.runOnce({ signal: AbortSignal.abort(new Error(SECRET)), includeInspect: true })), {
    ...zeros, ok: true, environment: "production", stopReason: "aborted", batches: 0,
  });
  assert.equal(early.db.log.length, 0);

  const controller = new AbortController();
  const { db, forwarder } = forwarding(1, { shutdownGraceMs: 10, sink: hanging(false, () => setTimeout(() => controller.abort(), 5)) });
  const summary = await forwarder.runOnce({ signal: controller.signal });
  assert.deepEqual([summary.stopReason, summary.ok, summary.failed, summary.delivered], ["aborted", false, 1, 0]);
  assert.equal(db.row(1).delivery_state, "leased", "taken again when its lease ends");
});

test("a finished run leaves no timer or listener behind", async () => {
  const { forwarder } = forwarding(3, { batchSize: 1 });
  const { signal } = new AbortController();
  const timers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;
  const before = timers();
  await forwarder.runOnce({ signal, includeInspect: true });
  assert.deepEqual([getEventListeners(signal, "abort").length, timers()], [0, before]);

  // Neither does one that was stopped, long before its grace period is over.
  const controller = new AbortController();
  const stopped = forwarding(1, { shutdownGraceMs: 60_000, sink: async (...args) => { controller.abort(); return acked(...args); } });
  assert.deepEqual([(await stopped.forwarder.runOnce({ signal: controller.signal })).delivered, timers()], [1, before]);
  await forwarding(1, { shutdownGraceMs: 60_000 }).forwarder.runOnce({ signal: AbortSignal.abort() });
  assert.deepEqual([getEventListeners(controller.signal, "abort").length, timers()], [0, before]);
});

test("no delivery starts too late in its lease to finish", async () => {
  let clock = START;
  const started = [];
  const { db, forwarder } = forwarding(3, {
    batchSize: 3, concurrency: 1, sinkMaxTotalMs: 5_000, now: () => clock,
    sink: (...args) => { started.push(args[1].idempotencyKey); clock += 4_000; return acked(...args); },
  }, { leaseMs: 12_000 });
  await forwarder.runOnce({ maxBatches: 1 });
  // At 8 s, less than 5 s of the 12 s lease are left.
  assert.deepEqual(started, ["event-key-1", "event-key-2"]);
  assert.deepEqual([db.row(3).delivery_state, db.row(3).delivery_count, db.row(3).available_at], ["pending", 0, db.now()]);
});

test("an event of another environment is set aside, never delivered", async () => {
  const { db } = setup();
  db.seed(KEY, { environment: "test" });
  const unpinned = createPostgresQueue({ query: db.query, consumer: "w1" });
  const forwarder = createPostgresForwarder({ queue: { ...unpinned, environment: "production" }, sink: boom, environment: "production" });
  const summary = await forwarder.runOnce();
  assert.deepEqual([summary.deadLettered, summary.stopReason], [1, "drained"]);
  assert.deepEqual([db.row(1).delivery_state, db.row(1).last_error_reason, db.row(1).dead_letter_poison], ["dead_letter", "client_error", true]);
});

test("the queue's counts are optional, and cannot break a run", async () => {
  const { queue, forwarder } = forwarding(2, { includeInspect: true });
  const summary = await forwarder.runOnce();
  assert.deepEqual([summary.queueStats.deliveredCount, summary.queueStats.environment], [2, "production"]);
  assert.equal((await forwarder.runOnce({ includeInspect: false })).queueStats, null);
  for (const [inspectQueue, stopReason] of [[boom, "drained"], [undefined, "drained"], [() => new Promise(() => {}), "drained"]]) {
    const run = await createPostgresForwarder({ queue: { ...queue, inspect: inspectQueue }, sink: acked, environment: "production" }).runOnce({ includeInspect: true, maxDurationMs: 20 });
    assert.deepEqual([run.ok, run.queueStats, run.stopReason], [true, null, stopReason]);
  }
});

test("nothing a sink says reaches the summary, the callbacks or the table", async () => {
  const seen = [];
  const record = value => { seen.push(value); };
  for (const sink of [boom, async () => ({ ok: false, reason: SECRET, status: SECRET, retryable: true, body: SECRET }), async () => SECRET]) {
    const { db, forwarder } = forwarding(1, { sink, onBatch: record, onDelivery: record, onError: record });
    seen.push(await forwarder.runOnce(), [...db.table.values()]);
  }
  assert.ok(seen.length > 6);
  noSecret(seen);
});

test("the HTTP sink delivers with the stored key, end to end", async () => {
  const requests = [];
  const fetch = async (url, init) => {
    requests.push([init.headers, init.body]);
    const key = new Headers(init.headers).get("idempotency-key");
    return new Response(null, { status: 201, headers: { "Idempotency-Key": key } });
  };
  const { db, queue } = setup({ environment: "production" });
  await createQueueSink({ queue })(event(), { idempotencyKey: KEY });
  const sink = createHttpSink({ url: "https://collector.example/", token: "s3cr3t", fetch });
  const summary = await createPostgresForwarder({ queue, sink, environment: "production" }).runOnce({ includeInspect: true });
  assert.deepEqual([summary.delivered, summary.stopReason], [1, "drained"]);
  assert.deepEqual([requests.length, requests[0][1], new Headers(requests[0][0]).get("idempotency-key")], [1, line(), KEY]);
  assert.equal(db.row(1).delivery_state, "delivered");
  noSecret(summary);
});

test("createPostgresForwarder cancels a slow createHttpSink cleanly and keeps settled counts", async () => {
  let aborted3 = false;
  let fetches = 0;
  const fetch = async (_url, init) => {
    fetches += 1;
    const key = new Headers(init.headers).get("idempotency-key");
    if (key !== "event-key-3") return new Response(null, { status: 201, headers: { "Idempotency-Key": key } });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(new Response(null, { status: 201, headers: { "Idempotency-Key": key } })), 250);
      init.signal.addEventListener("abort", () => {
        aborted3 = true;
        clearTimeout(timer);
        reject(init.signal.reason ?? new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
  };
  const { db, queue } = setup({ environment: "production" });
  for (let i = 1; i <= 3; i++) db.seed(`event-key-${i}`);
  const sink = createHttpSink({ url: "https://collector.example/", token: "s3cr3t", fetch, maxRetries: 0 });
  const summary = await createPostgresForwarder({ queue, sink, environment: "production", concurrency: 1, maxDurationMs: 40, shutdownGraceMs: 50 }).runOnce();
  assert.deepEqual(
    { ok: summary.ok, stopReason: summary.stopReason, delivered: summary.delivered, failed: summary.failed, deadLettered: summary.deadLettered },
    { ok: true, stopReason: "deadline_exceeded", delivered: 2, failed: 1, deadLettered: 0 },
  );
  assert.equal(fetches, 3);
  assert.equal(aborted3, true);
  assert.deepEqual(db.states(), { 1: "delivered", 2: "delivered", 3: "pending" });
  assert.equal(db.row(3).delivery_count, 0);
});

// --- Events with metrics -------------------------------------------------------------------

const metrics = (overrides = {}) => ({
  schema: "marque.metrics.v1", format: "markdown", processingUs: 412, region: "us-east-1", compression: "br",
  compressedBytesBefore: 1800, compressedBytesAfter: 640, ...overrides,
});
const UNCOMPRESSED = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
/** One event of each kind that adapters send: without metrics, and with all or some of them. */
const MIXED = [
  {},
  { page: "/html", metrics: metrics({ format: "html", processingUs: 0, compression: "gzip" }) },
  { page: "/markdown", metrics: metrics() },
  { page: "/bypass", result: "original", reason: "query_string", htmlBytesBefore: null, htmlBytesAfter: null, metrics: metrics({ format: null, ...UNCOMPRESSED }) },
  { page: "/error", result: "error", reason: "upstream_timeout", htmlBytesBefore: null, htmlBytesAfter: null, metrics: metrics({ format: null, processingUs: 9_000_000, ...UNCOMPRESSED }) },
  { page: "/unmeasured", metrics: metrics({ format: "html", processingUs: null, region: null, ...UNCOMPRESSED }) },
];
const mixedKey = i => `mixed-key-${i + 1}`;
const backwards = object => Object.fromEntries(Object.entries(object).reverse());

/** Each message carries exactly what was stored under its ID, in its event and its body, and is frozen. */
function assertIntact(messages, ids = MIXED.map((_, i) => String(i + 1))) {
  assert.deepEqual(messages.map(({ id }) => id).sort(), ids);
  for (const { id, event: received, body, idempotencyKey } of messages) {
    const want = MIXED[id - 1];
    assert.equal(JSON.stringify(received), line(want));
    assert.equal(JSON.stringify(parseQueueEnvelope(body).envelope.event), line(want), "the body is what a worker delivers");
    assert.equal(idempotencyKey, mixedKey(id - 1));
    assert.ok(Object.isFrozen(received));
    assert.equal(Object.hasOwn(received, "metrics"), want.metrics !== undefined);
    if (want.metrics) assert.ok(Object.isFrozen(received.metrics));
  }
}

/** A queue that holds MIXED. */
async function storeMixed(options) {
  const { db, queue } = setup({ environment: "production", ...options });
  for (const [i, overrides] of MIXED.entries()) assert.equal((await commit(queue, mixedKey(i), overrides)).status, "created");
  return { db, queue };
}

test("an event without metrics is stored in the same bytes as ever", async () => {
  const { db, queue } = setup();
  const legacy = '{"schema":"marque.response.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"cloudflare","page":"/pricing","reader":"Claude-User","result":"compact","reason":"optimized","htmlBytesBefore":6412,"htmlBytesAfter":2345}';
  await queue.commit(KEY, null, event());
  await queue.enqueue({ envelope: envelope({}, "event-key-2") });
  for (const [i, key] of [KEY, "event-key-2"].entries()) {
    assert.deepEqual(db.log[i].params, [
      key, "0045ed555c1428152abae6063a641c1d1f3a79dcd17551b9c0092b5bc4724d7c", "marque.response.v1", "2026-12-21T17:51:16Z", "production", "cloudflare", "/pricing", "Claude-User",
      "compact", "optimized", 6412, 2345, legacy,
    ]);
  }
});

test("metrics are stored in the event and its digest, and in no column of their own", async () => {
  for (const store of [
    (queue, overrides) => commit(queue, KEY, overrides),
    (queue, overrides) => queue.enqueue({ envelope: envelope(overrides) }),
    (queue, overrides) => queue.enqueue({ body: JSON.stringify(envelope(overrides)) }),
    (queue, overrides) => createQueueSink({ queue })(event(overrides), { idempotencyKey: KEY }),
  ]) {
    for (const overrides of MIXED) {
      const { db, queue } = setup();
      const base = setup();
      const { status, ok } = await store(queue, overrides);
      assert.ok(status === "created" || ok === true);
      const { metrics: _, ...withoutMetrics } = overrides;
      await store(base.queue, withoutMetrics);

      const [sent, sentBase] = [db.log[0], base.db.log[0]];
      assert.equal(sent.text, sentBase.text, "the same statement and columns");
      const differs = overrides.metrics ? [1, 12] : [];
      assert.deepEqual(sent.params.flatMap((value, i) => (value === sentBase.params[i] ? [] : [i])), differs, "only the digest and the event differ");
      const { canonical_event, payload_sha256, schema_version, html_bytes_before, html_bytes_after } = db.row(1);
      const stored = event(overrides);
      assert.deepEqual(
        [canonical_event, payload_sha256, schema_version, html_bytes_before, html_bytes_after],
        [line(overrides), sha256(line(overrides)), "marque.response.v1", stored.htmlBytesBefore, stored.htmlBytesAfter],
      );
      assert.ok(Buffer.byteLength(canonical_event) <= 4096);
    }
  }
});

test("the longest event with metrics fits its column", async () => {
  const { db, queue } = setup();
  const most = Number.MAX_SAFE_INTEGER;
  const { status } = await commit(queue, KEY, {
    page: `/${"p".repeat(254)}`, reader: "Perplexity-User", result: "original", reason: "request_cache_control_malformed", htmlBytesBefore: most, htmlBytesAfter: most,
    metrics: metrics({ format: "html", processingUs: 3_600_000_000, region: "r".repeat(32), compression: "gzip", compressedBytesBefore: most, compressedBytesAfter: most }),
  });
  assert.equal(status, "created");
  assert.ok(Buffer.byteLength(db.row(1).canonical_event) < 1024);
});

test("reordered metrics are a repeat, and different ones are a conflict", async () => {
  const { db, queue } = setup();
  const given = { metrics: metrics() };
  assert.deepEqual(await commit(queue, KEY, given), { status: "created", id: "1" });
  const row = db.row(1);

  for (const again of [event({ metrics: backwards(metrics()) }), backwards(event(given)), backwards(event({ metrics: backwards(metrics()) }))]) {
    assert.notEqual(JSON.stringify(again), line(given));
    for (const text of [undefined, line(given), JSON.stringify(again)]) assert.deepEqual(await queue.commit(KEY, text, again), { status: "duplicate", id: "1" });
    assert.deepEqual(await queue.enqueue({ envelope: { ...envelope(), event: again } }), { ok: true, messageId: "1", duplicate: true });
  }
  for (const other of [
    {}, ...[{ format: "html" }, { processingUs: 413 }, { processingUs: 0 }, { processingUs: null }, { region: "us-east-2" }, { region: null }, { compression: "gzip" }, { compressedBytesBefore: 1801 }, { compressedBytesAfter: 641 }, UNCOMPRESSED]
      .map(changed => ({ metrics: metrics(changed) })),
  ]) {
    assert.deepEqual(await commit(queue, KEY, other), { status: "conflict" }, inspect(other));
    assert.deepEqual(await queue.enqueue({ envelope: envelope(other) }), refusal("queue_rejected"));
  }
  assert.deepEqual([db.table.size, db.row(1)], [1, row], "the stored row did not change");

  // Nor can an event gain metrics under the key of one without them.
  await commit(queue, "event-key-2");
  assert.deepEqual(await commit(queue, "event-key-2", given), { status: "conflict" });

  // A full queue still tells them apart.
  const full = createPostgresQueue({ query: db.query, maxPending: 1 });
  assert.equal((await full.commit(KEY, null, event({ metrics: backwards(metrics()) }))).status, "duplicate");
  assert.equal((await commit(full, KEY, { metrics: metrics({ processingUs: 1 }) })).status, "conflict");
});

test("malformed metrics are refused before anything is sent", async () => {
  const { db, queue } = setup();
  const { region, ...incomplete } = metrics();
  const malformed = [
    null, undefined, "s3cr3t", 7, [], {}, incomplete, { ...metrics(), extra: SECRET },
    ...[
      { schema: "marque.metrics.v2" }, { format: "pdf" }, { processingUs: -1 }, { processingUs: 1.5 }, { processingUs: "412" }, { processingUs: 3_600_000_001 },
      { region: SECRET }, { region: "US-EAST-1" }, { region: "" }, { compression: "zstd" }, { compression: null }, { compressedBytesBefore: null }, { compressedBytesAfter: -1 },
    ].map(changed => metrics(changed)),
  ].map(value => ({ metrics: value }));
  const errorFields = { result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null };
  malformed.push(
    { ...errorFields, metrics: metrics() }, { ...errorFields, metrics: metrics({ format: "html", ...UNCOMPRESSED }) },
    { result: "original", reason: "no_change", metrics: metrics({ format: "markdown", ...UNCOMPRESSED }) },
  );
  for (const overrides of malformed) {
    assert.deepEqual(await queue.commit(KEY, null, event(overrides)), failure("invalid_event"), inspect(overrides));
    assert.deepEqual(await queue.commit(KEY, line(overrides), event(overrides)), failure("invalid_event"), inspect(overrides));
    assert.deepEqual(await queue.enqueue({ envelope: envelope(overrides) }), refusal("invalid_event"), inspect(overrides));
  }
  // A line and an event that differ only in their metrics are not the same event.
  for (const [text, value] of [[line(), event({ metrics: metrics() })], [line({ metrics: metrics() }), event()], [line({ metrics: metrics({ processingUs: 1 }) }), event({ metrics: metrics() })]]) {
    assert.deepEqual(await queue.commit(KEY, text, value), failure("invalid_event"));
  }
  assert.deepEqual(await queue.commit(KEY, null, event({ metrics: new Proxy(metrics(), { get: boom }) })), failure("invalid_event"));
  assert.equal(db.log.length, 0);

  // One that is in the table all the same is dead-lettered, and the rest of the batch goes on.
  const stored = await storeMixed();
  stored.db.seed("broken-key-1", { metrics: metrics({ region: "NOT A REGION" }) });
  const seen = [];
  const summary = await createPostgresForwarder({
    queue: stored.queue, environment: "production", sink: async (value, options) => { seen.push(value.page); return acked(value, options); },
  }).runOnce();
  assert.deepEqual([summary.delivered, summary.deadLettered, seen.length], [MIXED.length, 1, MIXED.length]);
  assert.deepEqual([stored.db.row(7).delivery_state, stored.db.row(7).dead_letter_poison], ["dead_letter", true]);
});

test("metrics survive every way through the queue", async () => {
  const { db, queue } = await storeMixed();
  const before = [...db.table.values()].map(({ canonical_event, payload_sha256 }) => [canonical_event, payload_sha256]);
  const settleAll = async (messages, settle) => { for (const message of messages) assert.equal((await settle(message)).ok, true); };

  const received = await queue.receive();
  assertIntact(received);
  assert.throws(() => { received.find(({ id }) => id === "3").event.metrics.processingUs = 1; }, TypeError);

  await settleAll(received, message => queue.release(message));
  const released = await queue.receive();
  assertIntact(released);

  await settleAll(released, message => queue.nack(message, { delayMs: 1_000, reason: "server_error", status: 503 }));
  db.advance(1_000);
  const retried = await queue.claimPending();
  assertIntact(retried);

  db.advance(30_000); // the worker crashed
  const reclaimed = await queue.claimPending();
  assertIntact(reclaimed);
  assert.ok(reclaimed.every(message => message.reclaimed && message.deliveryCount === 3));

  await settleAll(reclaimed, message => queue.deadLetter(message, { reason: "client_error", status: 400, poison: Number(message.id) % 2 === 0, exhausted: Number(message.id) % 2 === 1 }));
  assert.deepEqual((await queue.replayDeadLetters()).replayedIds, ["1", "3", "5"]);
  assertIntact(await queue.receive(), ["1", "3", "5"]);
  assert.deepEqual((await queue.replayDeadLetters({ includePoison: true })).replayedIds, ["2", "4", "6"]);
  const last = await queue.receive();
  assertIntact(last, ["2", "4", "6"]);
  await settleAll(last, message => queue.ack(message));

  assert.deepEqual([...db.table.values()].map(({ canonical_event, payload_sha256 }) => [canonical_event, payload_sha256]), before, "what was stored never changed");
  assert.equal((await queue.commit(mixedKey(3), null, event({ ...MIXED[3], metrics: backwards(MIXED[3].metrics) }))).status, "duplicate", "also after delivery");
});

test("the forwarder delivers metrics, also after retries and a replay", async () => {
  const { db, queue } = await storeMixed();
  const seen = [];
  let respond = answer({ reason: "server_error", status: 503, retryable: true });
  const forwarder = createPostgresForwarder({
    queue, environment: "production", maxDeliveries: 2, defaultRetryDelayMs: 1_000, maxRetryDelayMs: 1_000,
    sink: async (value, options) => { seen.push([options.idempotencyKey, JSON.stringify(value)]); return respond(value, options); },
  });
  const all = MIXED.map((overrides, i) => [mixedKey(i), line(overrides)]);
  const run = async expected => {
    seen.length = 0;
    const summary = await forwarder.runOnce();
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(name => [name, summary[name]])), expected);
    assert.deepEqual(seen.sort(([a], [b]) => (a < b ? -1 : 1)), all);
  };
  await run({ ok: true, received: 6, retried: 6 });
  db.advance(1_000);
  await run({ ok: true, reclaimed: 6, deadLettered: 6 });
  assert.equal((await queue.replayDeadLetters()).replayedCount, 6);
  respond = acked;
  await run({ ok: true, received: 6, delivered: 6 });

  // The HTTP sink sends the stored bytes.
  const bodies = [];
  const http = await storeMixed();
  const sink = createHttpSink({
    url: "https://collector.example/", token: "s3cr3t",
    fetch: async (_url, init) => {
      bodies.push(init.body);
      return new Response(null, { status: 201, headers: { "Idempotency-Key": new Headers(init.headers).get("idempotency-key") } });
    },
  });
  assert.equal((await createPostgresForwarder({ queue: http.queue, sink, environment: "production" }).runOnce()).delivered, 6);
  assert.deepEqual(bodies.sort(), [...http.db.table.values()].map(row => row.canonical_event).sort());
});

// --- Agents --------------------------------------------------------------------------------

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

/** Events of both schemas, as `observeAgents` sends them. */
const OBSERVED = [
  readerEvent({ page: "/reader" }),
  readerEvent({ page: "/reader-metrics", metrics: metrics(), agent: readerAgent({ verification: "verified" }) }),
  observation({ page: "/observed" }),
  observation({ page: "/observed-metrics", metrics: metrics() }),
  observation({ page: "/crawler", agent: agent({ family: "GPTBot", kind: "training", prefersMarkdown: false }), result: "original", reason: "crawler_not_eligible", format: null }),
  observation({ page: "/error", result: "error", reason: "upstream_5xx", format: null, htmlBytesBefore: null, htmlBytesAfter: null }),
  { ...ambiguous(), page: "/ambiguous" },
];
const agentKey = i => `agent-key-${i + 1}`;
const envelopeOf = (value, idempotencyKey = KEY) => ({ ...envelope({}, idempotencyKey), event: value });
/** The same event with its own keys and those of its nested objects the other way round. */
const allBackwards = value => backwards(Object.fromEntries(Object.entries(value).map(([key, inner]) => [
  key, inner !== null && typeof inner === "object" ? backwards(inner) : inner,
])));

async function storeObserved(options) {
  const { db, queue } = setup({ environment: "production", ...options });
  for (const [i, value] of OBSERVED.entries()) assert.equal((await queue.commit(agentKey(i), null, value)).status, "created");
  return { db, queue };
}

const FIELDS_CONSTRAINT = 'CONSTRAINT "marque_event_schema_fields" CHECK (' +
  "(schema_version = 'marque.response.v1' AND reader IS NOT NULL AND reader IN ('ChatGPT-User', 'Claude-User', 'Perplexity-User')) " +
  "OR (schema_version = 'marque.agent_observation.v1' AND reader IS NULL))";

test("only on request does the schema take observations, and nothing else about it changes", () => {
  const sql = createPostgresSchemaSql({ includeAgentObservations: true });
  const plain = createPostgresSchemaSql();
  assert.equal(createPostgresSchemaSql({ includeAgentObservations: false }), plain);
  assert.equal(createPostgresSchemaSql({ includeAgentObservations: undefined }), plain);
  assert.ok(!plain.includes("agent_observation") && !plain.includes("marque_event_schema_fields"));

  // Three edits turn one into the other, so every other line is the one tested above.
  const edits = [
    ["CHECK (schema_version = 'marque.response.v1'),", "CHECK (schema_version IN ('marque.response.v1', 'marque.agent_observation.v1')),"],
    ["  reader TEXT NOT NULL CHECK (reader IN ('ChatGPT-User', 'Claude-User', 'Perplexity-User')),", "  reader TEXT NULL,"],
    ["AND delivered_at IS NULL)\n  )\n);", `AND delivered_at IS NULL)\n  ),\n  ${FIELDS_CONSTRAINT}\n);`],
  ];
  assert.equal(edits.reduce((text, [from, to]) => {
    assert.equal(text.split(from).length, 2, from);
    return text.replace(from, () => to);
  }, plain), sql);
  assert.doesNotMatch(sql, /\bGRANT\b|\bDROP\b|"public"/);
  assert.equal(sql.split("(").length, sql.split(")").length);
  assert.equal(sql.split("$$").length, 3);

  const custom = createPostgresSchemaSql({ schema: "private_1", table: "log", includeAgentObservations: true });
  assert.ok(custom.includes('"private_1"."log"') && custom.includes(FIELDS_CONSTRAINT) && !custom.includes("marque_analytics"));
  for (const value of [null, 1, 0, "true", "s3cr3t", {}]) refuse(() => createPostgresSchemaSql({ includeAgentObservations: value }), /option "includeAgentObservations" must be a boolean$/);
});

// What pg_get_constraintdef() prints on PostgreSQL 17. examples/analytics-postgres/postgres.live.mjs checks it there.
const V1_CHECKS = {
  events_schema_version_check: "CHECK ((schema_version = 'marque.response.v1'::text))",
  events_reader_check: "CHECK ((reader = ANY (ARRAY['ChatGPT-User'::text, 'Claude-User'::text, 'Perplexity-User'::text])))",
};
const FIELDS_DEFINITION = "CHECK ((((schema_version = 'marque.response.v1'::text) AND " +
  "(reader IS NOT NULL) AND (reader = ANY (ARRAY['ChatGPT-User'::text, 'Claude-User'::text, 'Perplexity-User'::text]))) OR " +
  "((schema_version = 'marque.agent_observation.v1'::text) AND (reader IS NULL))))";
const quoted = text => `'${text.replaceAll("'", "''")}'`;

test("the migration is one repeatable statement that checks the table before it changes it", () => {
  const sql = createPostgresAgentObservationMigrationSql();
  assert.equal(createPostgresAgentObservationMigrationSql({}), sql);
  const code = squash(sql.replace(/^\s*--.*$/gm, ""));
  assert.match(code, /^DO \$\$ DECLARE .+ BEGIN .+ END \$\$;$/, "one statement, so all of it applies or nothing");

  // In this order: what must hold, then the changes, each under its own condition.
  const steps = [
    `target CONSTANT REGCLASS := to_regclass('${TARGET}');`,
    `IF target IS NULL THEN RAISE EXCEPTION 'marque: table ${TARGET} does not exist'; END IF;`,
    `LOCK TABLE ${TARGET} IN ACCESS EXCLUSIVE MODE;`,
    "WHERE attrelid = target AND attname IN ('schema_version', 'reader') AND atttypid = 'text'::regtype AND NOT attisdropped ) <> 2 THEN RAISE EXCEPTION",
    "SELECT pg_get_constraintdef(oid) INTO fields_definition FROM pg_catalog.pg_constraint WHERE conrelid = target AND conname = 'marque_event_schema_fields';",
    `IF fields_definition <> ${quoted(FIELDS_DEFINITION)} THEN RAISE EXCEPTION`,
    ...Object.entries(V1_CHECKS).map(([name, definition]) =>
      `IF EXISTS ( SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = target AND contype = 'c' AND conname = '${name}' AND pg_get_constraintdef(oid) = ${quoted(definition)} ) ` +
      `THEN ALTER TABLE ${TARGET} DROP CONSTRAINT "${name}"; ELSIF fields_definition IS NULL THEN RAISE EXCEPTION`),
    `ALTER TABLE ${TARGET} ALTER COLUMN reader DROP NOT NULL;`,
    `IF fields_definition IS NULL THEN ALTER TABLE ${TARGET} ADD ${FIELDS_CONSTRAINT}; END IF; END $$;`,
  ];
  let at = 0;
  for (const step of steps) {
    const found = code.indexOf(step, at);
    assert.ok(found >= at, step);
    assert.equal(code.split(step).length, 2, step);
    at = found + step.length;
  }
  // It ends with the constraint that a new table has.
  assert.ok(createPostgresSchemaSql({ includeAgentObservations: true }).includes(FIELDS_CONSTRAINT));

  // Constraints are dropped by fixed names only, so one of your own is never found by its column.
  assert.deepEqual([...code.matchAll(/DROP CONSTRAINT (\S+);/g)].map(match => match[1]), Object.keys(V1_CHECKS).map(name => `"${name}"`));
  assert.doesNotMatch(code, /\b(?:conkey|LIKE|EXECUTE|LOOP|CASCADE|GRANT|REVOKE|DELETE|UPDATE|INSERT|TRUNCATE|COMMIT)\b|DROP (?:TABLE|COLUMN|SCHEMA|INDEX)|public/i);
  assert.equal(code.match(/ALTER TABLE/g).length, 4);
  assert.equal(code.match(/RAISE EXCEPTION 'marque: [^'%]+';/g).length, 5, "fixed messages, without a placeholder");
  // Balanced, so that no string or block is left open.
  assert.equal(sql.split("(").length, sql.split(")").length);
  assert.equal(sql.split("'").length % 2, 1);
  assert.equal(sql.split("$$").length, 3);
  assert.equal(code.match(/\bTHEN\b/g).length, code.match(/\bEND IF;/g).length + code.match(/\bELSIF\b/g).length);
});

test("the migration's names are quoted, checked, and cut as Postgres cuts them", () => {
  const custom = createPostgresAgentObservationMigrationSql({ schema: "private_1", table: "log" });
  assert.equal(custom, createPostgresAgentObservationMigrationSql()
    .replaceAll(TARGET, '"private_1"."log"').replaceAll("events_schema_version_check", "log_schema_version_check").replaceAll("events_reader_check", "log_reader_check"));

  const dropped = table => [...createPostgresAgentObservationMigrationSql({ table }).matchAll(/DROP CONSTRAINT "([^"]+)";/g)].map(match => match[1]);
  assert.deepEqual(dropped("t".repeat(42)), [`${"t".repeat(42)}_schema_version_check`, `${"t".repeat(42)}_reader_check`]);
  assert.deepEqual(dropped("t".repeat(43)), [`${"t".repeat(42)}_schema_version_check`, `${"t".repeat(43)}_reader_check`]);
  assert.deepEqual(dropped("t".repeat(63)), [`${"t".repeat(42)}_schema_version_check`, `${"t".repeat(50)}_reader_check`]);

  for (const options of [
    { schema: "public" }, { schema: "" }, { schema: "Private" }, { schema: "a.b" }, { schema: "s3cr3t'; DROP TABLE x; --" }, { schema: "a".repeat(64) },
    { table: 's3cr3t"' }, { table: "s3cr3t$$" }, { table: "" }, { table: 7 }, null, SECRET,
  ]) refuse(() => createPostgresAgentObservationMigrationSql(options));
});

test("observations are stored with a null reader, and both schemas with their whole event and digest", async () => {
  for (const store of [
    (queue, value) => queue.commit(KEY, null, value),
    (queue, value) => queue.commit(KEY, JSON.stringify(allBackwards(value)), allBackwards(value)),
    (queue, value) => queue.enqueue({ envelope: envelopeOf(allBackwards(value)) }),
    (queue, value) => queue.enqueue({ body: JSON.stringify(envelopeOf(value)) }),
    (queue, value) => createQueueSink({ queue })(value, { idempotencyKey: KEY }),
  ]) {
    for (const value of OBSERVED) {
      const { db, queue } = setup();
      const { status, ok } = await store(queue, value);
      assert.ok(status === "created" || ok === true);
      const text = JSON.stringify(value);
      assert.deepEqual(db.log[0].params, [
        KEY, sha256(text), value.schema, value.ts, "production", "cloudflare", value.page, value.schema === "marque.response.v1" ? "Claude-User" : null,
        value.result, value.reason, value.htmlBytesBefore, value.htmlBytesAfter, text,
      ]);
      assert.match(db.log[0].text, /adapter, page, reader, result/);
    }
  }
});

test("a reordered agent is a repeat, and a different one, or the other schema, is a conflict", async () => {
  const { db, queue } = setup();
  const original = observation({ metrics: metrics() });
  assert.deepEqual(await queue.commit(KEY, null, original), { status: "created", id: "1" });
  const row = db.row(1);
  for (const text of [undefined, JSON.stringify(original), JSON.stringify(allBackwards(original))]) {
    assert.deepEqual(await queue.commit(KEY, text, allBackwards(original)), { status: "duplicate", id: "1" });
  }
  for (const other of [
    observation(), observation({ metrics: metrics(), agent: agent({ verification: "verified" }) }), observation({ metrics: metrics(), agent: agent({ prefersMarkdown: false }) }),
    observation({ metrics: metrics(), agent: agent({ family: "ExaUser" }) }), readerEvent({ metrics: metrics() }), event(),
  ]) {
    assert.deepEqual(await queue.commit(KEY, null, other), { status: "conflict" }, inspect(other));
    assert.deepEqual(await queue.enqueue({ envelope: envelopeOf(other) }), refusal("queue_rejected"));
  }
  assert.deepEqual([db.table.size, db.row(1)], [1, row], "the stored row did not change");

  await commit(queue, "event-key-2");
  assert.deepEqual(await queue.commit("event-key-2", null, readerEvent()), { status: "conflict" }, "an event cannot gain an agent");
});

test("malformed agents and observations without a signal are refused before anything is sent", async () => {
  const { db, queue } = setup();
  const malformed = [
    observation({ agent: NO_SIGNAL }), observation({ agent: undefined }), observation({ agent: null }), observation({ reader: "Claude-User" }), observation({ reader: null }),
    observation({ agent: agent({ family: "s3cr3t" }) }), observation({ agent: agent({ kind: "browser" }) }), observation({ agent: agent({ verification: "unknown" }) }),
    observation({ agent: { ...agent(), ip: "10.0.0.9" } }), observation({ format: "pdf" }), observation({ metrics: metrics({ format: "html" }) }),
    observation({ metrics: metrics({ format: null, ...UNCOMPRESSED }) }), observation({ agent: new Proxy(agent(), { get: boom }) }),
    { ...ambiguous(), reason: "not_optimized" }, { ...ambiguous(), reason: "crawler_not_eligible" },
    readerEvent({ agent: readerAgent({ family: "Perplexity-User" }) }), readerEvent({ agent: agent() }), event({ agent: readerAgent() }),
    readerEvent({ metrics: metrics({ format: "html" }) }), readerEvent({ agent: agent({ kind: "reader" }) }), readerEvent({ agent: null }), readerEvent({ reader: null }),
  ];
  for (const value of malformed) {
    assert.deepEqual(await queue.commit(KEY, null, value), failure("invalid_event"), inspect(value));
    assert.deepEqual(await queue.enqueue({ envelope: envelopeOf(value) }), refusal("invalid_event"), inspect(value));
  }
  // A line and an event that are not the same event.
  for (const [text, value] of [
    [JSON.stringify(observation()), event()], [line(), observation()], [JSON.stringify(observation({ metrics: metrics() })), observation()],
    [JSON.stringify(observation({ agent: agent({ verification: "verified" }) })), observation()], [JSON.stringify(observation({ agent: NO_SIGNAL })), observation()],
  ]) assert.deepEqual(await queue.commit(KEY, text, value), failure("invalid_event"));
  assert.equal(db.log.length, 0);
});

test("a table that was not upgraded refuses an observation for good, and still takes responses", async () => {
  const { db } = setup();
  const query = async (text, params, extra) => {
    if (params[2] === "marque.agent_observation.v1") throw Object.assign(new Error(`violates check constraint ${SECRET}`), { code: "23514" });
    return db.query(text, params, extra);
  };
  const queue = createPostgresQueue({ query });
  assert.deepEqual(await queue.commit(KEY, null, observation()), failure("queue_rejected"));
  assert.deepEqual(await queue.enqueue({ envelope: envelopeOf(observation()) }), refusal("queue_rejected"));
  assert.equal((await queue.commit(KEY, null, OBSERVED[0])).status, "created");
});

test("agent events survive every way through the queue, frozen and unchanged", async () => {
  const { db, queue } = await storeObserved();
  const before = [...db.table.values()].map(({ canonical_event, payload_sha256 }) => [canonical_event, payload_sha256]);
  const check = (messages, ids = OBSERVED.map((_, i) => String(i + 1))) => {
    assert.deepEqual(messages.map(({ id }) => id).sort(), ids);
    for (const { id, event: received, body, idempotencyKey } of messages) {
      const want = JSON.stringify(OBSERVED[id - 1]);
      assert.deepEqual([JSON.stringify(received), JSON.stringify(parseQueueEnvelope(body).envelope.event), idempotencyKey], [want, want, agentKey(id - 1)]);
      assert.ok(Object.isFrozen(received) && Object.isFrozen(received.agent) && (!received.metrics || Object.isFrozen(received.metrics)));
    }
    return messages;
  };
  const settleAll = async (messages, settle) => { for (const message of messages) assert.equal((await settle(message)).ok, true); };

  await settleAll(check(await queue.receive()), message => queue.release(message));
  await settleAll(check(await queue.receive()), message => queue.nack(message, { delayMs: 1_000, reason: "server_error", status: 503 }));
  db.advance(1_000);
  check(await queue.claimPending());
  db.advance(30_000); // the worker crashed
  const reclaimed = check(await queue.claimPending());
  await settleAll(reclaimed, message => queue.deadLetter(message, { reason: "server_error", status: 503, exhausted: true, poison: message.id === "4" }));
  assert.deepEqual((await queue.replayDeadLetters()).replayedIds, ["1", "2", "3", "5", "6", "7"]);
  await settleAll(check(await queue.receive(), ["1", "2", "3", "5", "6", "7"]), message => queue.ack(message));
  assert.deepEqual((await queue.replayDeadLetters({ ids: ["4"], includePoison: true })).replayedIds, ["4"]);
  await settleAll(check(await queue.receive(), ["4"]), message => queue.ack(message));

  assert.deepEqual([...db.table.values()].map(({ canonical_event, payload_sha256 }) => [canonical_event, payload_sha256]), before, "what was stored never changed");
  assert.equal((await queue.commit(agentKey(3), null, allBackwards(OBSERVED[3]))).status, "duplicate", "also after delivery");
});

test("the forwarder delivers both schemas, retries them, and delivers a replayed observation under its own key", async () => {
  const { db, queue } = await storeObserved();
  const seen = [];
  let respond = answer({ reason: "server_error", status: 503, retryable: true });
  const forwarder = createPostgresForwarder({
    queue, environment: "production", maxDeliveries: 2, defaultRetryDelayMs: 1_000, maxRetryDelayMs: 1_000,
    sink: async (value, options) => { seen.push([options.idempotencyKey, JSON.stringify(value)]); return respond(value, options); },
  });
  const all = OBSERVED.map((value, i) => [agentKey(i), JSON.stringify(value)]);
  const run = async () => { seen.length = 0; return forwarder.runOnce(); };
  assert.equal((await run()).retried, OBSERVED.length);
  assert.deepEqual([...seen].sort(), all);
  db.advance(1_000);
  assert.equal((await run()).deadLettered, OBSERVED.length);
  assert.ok([...db.table.values()].every(row => row.dead_letter_exhausted && !row.dead_letter_poison));

  respond = acked;
  assert.equal((await queue.replayDeadLetters()).replayedCount, OBSERVED.length);
  assert.equal((await run()).delivered, OBSERVED.length);
  assert.deepEqual([...seen].sort(), all);
});

test("an observation never crosses environments, and one that is invalid in the table is dead-lettered", async () => {
  const { db } = setup();
  const production = createPostgresQueue({ query: db.query, consumer: "w1", environment: "production" });
  const other = createPostgresQueue({ query: db.query, consumer: "w2", environment: "test" });
  const staged = observation({ environment: "test" });
  assert.deepEqual(await production.commit(KEY, null, staged), failure("environment_mismatch"));
  assert.deepEqual(await production.enqueue({ envelope: envelopeOf(staged) }), refusal("queue_rejected"));
  assert.equal(db.log.length, 0);
  assert.equal((await other.commit("test-key-1", null, staged)).status, "created");
  assert.equal((await production.commit("prod-key-1", null, observation())).status, "created");
  const put = (key, value) => db.insert({ idempotency_key: key, payload_sha256: sha256(JSON.stringify(value)), environment: "production", canonical_event: JSON.stringify(value) });
  put("broken-key-1", observation({ agent: NO_SIGNAL }));
  put("broken-key-2", staged); // the column says production

  const run = async (queue, environment) => {
    const delivered = [];
    const summary = await createPostgresForwarder({
      queue, environment, sink: async (value, options) => { delivered.push([options.idempotencyKey, value.environment]); return acked(value, options); },
    }).runOnce();
    return [delivered, summary.deadLettered];
  };
  assert.deepEqual(await run(production, "production"), [[["prod-key-1", "production"]], 2]);
  assert.deepEqual(db.states(), { 1: "pending", 2: "delivered", 3: "dead_letter", 4: "dead_letter" });
  assert.ok(db.row(3).dead_letter_poison && db.row(4).dead_letter_poison);
  assert.deepEqual(await run(other, "test"), [[["test-key-1", "test"]], 0]);
});

// --- Actions: refused, never stored --------------------------------------------------------

/** An alias that must not reach a result, a log or the database. */
const ACTION_ALIAS = "s3cr3t_quote";
const action = (overrides = {}) => ({
  schema: "marque.action.v1", ts: "2026-12-21T17:51:16Z", environment: "production", adapter: "cloudflare", page: "/pricing",
  action: ACTION_ALIAS, stage: "invocation", reader: "Claude-User", format: null, outcome: null, ...overrides,
});
/** Every stage, with a named reader and without one. */
const ACTIONS = ["Claude-User", null].flatMap(reader => [
  action({ reader, stage: "exposure", format: "html" }),
  action({ reader, stage: "exposure", format: "markdown" }),
  action({ reader }),
  ...["success", "unavailable", "invalid", "error"].map(outcome => action({ reader, stage: "outcome", outcome })),
  action({ reader, stage: "conversion" }),
]);

test("a valid action event is refused for good by every producer, before anything is sent", async () => {
  // The refusal does not depend on the queue's options: maxPending would otherwise read first.
  for (const options of [{}, { environment: "production" }, { environment: "test" }, { maxPending: 1 }]) {
    const { db, queue } = setup(options);
    const diagnostics = [];
    const sink = createQueueSink({ queue, maxRetries: 3, onError: diagnostic => { diagnostics.push(diagnostic); } });
    for (const value of ACTIONS) {
      // The contract accepts it, so this is the driver's own refusal.
      assert.equal(parseQueueEnvelope(envelopeOf(value)).ok, true, inspect(value));
      for (const given of [undefined, null, JSON.stringify(value), JSON.stringify(backwards(value))]) {
        for (const same of [value, backwards(value)]) {
          const result = await queue.commit(KEY, given, same);
          assert.deepEqual(result, failure("unsupported_event"), inspect(value));
          assert.ok(Object.isFrozen(result));
          noSecret(result);
        }
      }
      for (const item of [{ envelope: envelopeOf(value) }, { body: JSON.stringify(envelopeOf(value)) }]) {
        const result = await queue.enqueue(item);
        assert.deepEqual(result, refusal("queue_rejected"), inspect(value));
        noSecret(result);
      }
      const { ok, outcome, reason, retryable, attempts, messageId } = await sink(value, { idempotencyKey: KEY });
      assert.deepEqual([ok, outcome, reason, retryable, attempts], [false, "failed", "queue_rejected", false, 1]);
      assert.equal(messageId ?? null, null);
    }
    assert.equal(diagnostics.length, ACTIONS.length);
    noSecret(diagnostics);
    assert.equal(db.log.length, 0, "nothing was sent");
    assert.equal(db.table.size, 0);
  }
});

test("an action event that is malformed, or not the same as its line, is invalid before it is unsupported", async () => {
  const { db, queue } = setup();
  const invalid = failure("invalid_event");
  const { outcome: _, ...withoutOutcome } = action();
  for (const value of [
    action({ action: "S3cr3t Quote" }), action({ action: null }), action({ stage: "click" }), action({ reader: "s3cr3t" }), action({ page: "/a?s3cr3t" }),
    action({ stage: "exposure" }), action({ format: "html" }), action({ stage: "outcome" }), action({ outcome: "success" }), action({ result: "compact" }),
    action({ schema: "marque.action.v2" }), withoutOutcome, new Proxy(action(), { get: boom }),
  ]) {
    assert.deepEqual(await queue.commit(KEY, null, value), invalid);
    assert.deepEqual(await queue.enqueue({ envelope: envelopeOf(value) }), refusal("invalid_event"));
  }
  for (const [given, value] of [
    [JSON.stringify(action({ stage: "conversion" })), action()], [JSON.stringify(action({ reader: null })), action()],
    [line(), action()], [JSON.stringify(action()), event()], [JSON.stringify(observation()), action()], [SECRET, action()], ["", action()], [7, action()],
  ]) assert.deepEqual(await queue.commit(KEY, given, value), invalid);
  assert.deepEqual(await queue.commit("short", null, action()), invalid);
  assert.equal(db.log.length, 0);
});

test("responses and observations are stored and forwarded as before, also after a refused action", async () => {
  const { db, queue } = setup({ environment: "production" });
  const stored = [event(), ...OBSERVED];
  for (const [i, value] of stored.entries()) {
    // The refused action does not take the key either.
    assert.deepEqual(await queue.commit(agentKey(i), null, action()), failure("unsupported_event"));
    assert.deepEqual(await queue.commit(agentKey(i), JSON.stringify(value), value), { status: "created", id: String(i + 1) });
    assert.deepEqual(await queue.enqueue({ envelope: envelopeOf(value, agentKey(i)) }), { ok: true, messageId: String(i + 1), duplicate: true });
  }
  assert.deepEqual([...db.table.values()].map(row => row.canonical_event), stored.map(value => JSON.stringify(value)));
  noSecret(db.log, [...db.table.values()]);

  const seen = [];
  const summary = await createPostgresForwarder({
    queue, environment: "production",
    sink: async (value, options) => { seen.push([options.idempotencyKey, JSON.stringify(value)]); return acked(value, options); },
  }).runOnce();
  assert.deepEqual([summary.ok, summary.delivered, summary.deadLettered], [true, stored.length, 0]);
  assert.deepEqual(seen.sort(), stored.map((value, i) => [agentKey(i), JSON.stringify(value)]));
});

test("an action row that something else put in the table is dead-lettered as poison, never forwarded", async () => {
  const { db, queue } = setup({ environment: "production" });
  for (const [i, value] of ACTIONS.entries()) {
    const text = JSON.stringify(value);
    db.insert({ idempotency_key: `action-key-${i + 1}`, payload_sha256: sha256(text), environment: "production", canonical_event: text });
  }
  db.seed("event-key-1");

  const messages = await queue.receive({ maxMessages: ACTIONS.length + 1 });
  for (const [i, value] of ACTIONS.entries()) {
    assert.equal(messages[i].body, JSON.stringify(value), "the stored text, not an envelope");
    assert.deepEqual(Object.keys(messages[i]), ["id", "body", "deliveryCount", "receipt", "reclaimed"]);
  }
  for (const message of messages) assert.equal((await queue.release(message)).ok, true);

  const [delivered, diagnostics] = [[], []];
  const summary = await createPostgresForwarder({
    queue, environment: "production", onDelivery: decision => { diagnostics.push(decision); }, onError: problem => { diagnostics.push(problem); },
    sink: async (value, options) => { delivered.push(value); return acked(value, options); },
  }).runOnce();
  assert.deepEqual([summary.ok, summary.delivered, summary.deadLettered, summary.failed], [true, 1, ACTIONS.length, 0]);
  assert.deepEqual(delivered, [event()]);
  noSecret(summary, diagnostics);
  for (const row of db.table.values()) {
    const isAction = row.idempotency_key.startsWith("action-key-");
    assert.deepEqual([row.delivery_state, row.dead_letter_poison, row.dead_letter_exhausted], [isAction ? "dead_letter" : "delivered", isAction, false]);
  }
  assert.equal((await queue.replayDeadLetters()).replayedCount, 0, "a replay leaves poison out");
});

test("no generated SQL mentions actions: the table stays as it is", () => {
  for (const sql of [
    createPostgresSchemaSql(), createPostgresSchemaSql({ includeAgentObservations: true }), createPostgresAgentObservationMigrationSql(), createPostgresGrantsSql(),
  ]) assert.doesNotMatch(sql, /marque\.action/);
});
