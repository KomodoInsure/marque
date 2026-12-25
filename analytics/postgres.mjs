// A Postgres event log and outbox for ./queue.mjs. Standard Web APIs only: you
// bring the client. Needs Postgres 10 or later, such as Neon, Supabase or RDS.
//
// Every operation is an unnamed, parameterized statement, or a few that need no
// shared transaction. There is no session state, so any connection pooler works.
// One row is both the stored event and its delivery state. An acknowledged row
// stays, so its idempotency key keeps rejecting repeats until you prune it.
//
// The columns hold the fields that every event has. An event's optional `metrics` and `agent`
// are only in `canonical_event`, which is what the digest covers and what a worker gets back.
// Such an event has the same `schema_version`, so a table made before they existed needs no change.
//
// A marque.agent_observation.v1 event has another `schema_version` and no reader. Only a table
// made with `includeAgentObservations`, or upgraded with the SQL that
// createPostgresAgentObservationMigrationSql() returns, takes one.
//
// No table takes a marque.action.v1 event, which has no `result` or `reason` for the columns
// and the reports. `commit` refuses it as `unsupported_event` and `enqueue` as `queue_rejected`,
// both for good and before any statement is sent. The same goes for any schema added later.
//
// A message's receipt names the consumer, lease token and delivery count that hold
// it. Every ack, nack, release and dead letter checks all three in the statement that makes
// the change, so a worker that stalled past its lease cannot touch the row once
// another has claimed it, even one with the same consumer name.
// A Postgres error is reduced to a fixed reason by its code and name. Its other
// fields are never read: they can hold addresses, SQL and row data.
import {
  AGENT_OBSERVATION_SCHEMA, canonicalizeAnalyticsEvent, EVENT_ADAPTERS, EVENT_ENVIRONMENTS, EVENT_RESULTS, EVENT_SCHEMA,
  formatTimestamp, parseAnalyticsEventLine, READER_FAMILIES, serializeAnalyticsEvent,
} from "./schema.mjs";
import {
  createQueueWorker, isValidIdempotencyKey, parseQueueEnvelope, QUEUE_ENVELOPE_SCHEMA, QUEUE_PRODUCER_REASONS, serializeQueueEnvelope,
} from "./queue.mjs";

export const POSTGRES_QUEUE_DEFAULTS = Object.freeze({
  schema: "marque_analytics",
  table: "events",
  consumer: null,
  environment: null,
  leaseMs: 30_000,
  maxPending: null,
});

export const POSTGRES_DELIVERY_STATES = Object.freeze(["pending", "leased", "delivered", "dead_letter"]);

const FORWARDER_DEFAULTS = Object.freeze({
  sinkMaxTotalMs: 5_000,
  maxBatches: 5,
  batchSize: 25,
  concurrency: 4,
  maxDurationMs: 20_000,
  shutdownGraceMs: 5_500, // more than sinkMaxTotalMs, so that a healthy delivery can finish
  maxDeliveries: 20,
  defaultRetryDelayMs: 60_000,
  maxRetryDelayMs: 3_600_000,
  deferDelayMs: 60_000,
});

const HOUR_MS = 3_600_000;
const MAX_LEASE_MS = 24 * HOUR_MS;
const MAX_DELAY_MS = 12 * HOUR_MS;
const MAX_MESSAGES = 1_000;
const MAX_PRUNE = 10_000;
const MAX_PRUNE_AGE_MS = 365 * 24 * HOUR_MS;

/** Inclusive bounds of each forwarder option. */
const FORWARDER_LIMITS = Object.freeze({
  sinkMaxTotalMs: [1, 600_000],
  maxBatches: [1, 100],
  batchSize: [1, MAX_MESSAGES],
  concurrency: [1, 32],
  maxDurationMs: [1, 900_000],
  shutdownGraceMs: [0, 60_000],
  maxDeliveries: [1, 1_000],
  defaultRetryDelayMs: [0, MAX_DELAY_MS],
  maxRetryDelayMs: [0, MAX_DELAY_MS],
  deferDelayMs: [0, HOUR_MS],
});

/** The schemas that the table has columns for. Any other valid event is refused, never stored in part. */
const SUPPORTED_SCHEMAS = new Set([EVENT_SCHEMA, AGENT_OBSERVATION_SCHEMA]);

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_IDENTIFIER_LENGTH = 63;
const CONSUMER = /^[\x21-\x7e]{1,128}$/;
const LEASE_TOKEN = /^[\x21-\x7e]{8,128}$/;
const ROW_ID = /^[1-9]\d{0,18}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
// A date alone (UTC by definition) or a date-time with an explicit offset. An
// offset-less date-time would be read in the host's local zone.
const ISO_INPUT = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/** Roles a grant must never name. Postgres reads even a quoted "public" as everyone. */
const PUBLIC_ROLES = Object.freeze(["public", "anon", "authenticated"]);

const ABORTED = Symbol("aborted");

// --- Helpers -------------------------------------------------------------------

/** Read one property of an untrusted value. */
function read(value, name) {
  try {
    return value?.[name];
  } catch {
    return undefined;
  }
}

/** Settle with `pending`, or with ABORTED as soon as `signal` aborts. A late rejection is contained. */
function orAborted(pending, signal) {
  if (typeof read(signal, "addEventListener") !== "function") return pending;
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(pending).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** A non-negative integer, which clients return as a number, text or a BigInt; null for anything else. */
function toCount(value) {
  const count = typeof value === "number" || typeof value === "bigint" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : NaN;
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/** A row ID as decimal text; null for anything else. */
function toRowId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  const id = ["number", "bigint", "string"].includes(typeof value) ? String(value) : "";
  return ROW_ID.test(id) ? id : null;
}

const toReasonCode = value => (typeof value === "string" && REASON_CODE.test(value) ? value : null);
const toStatus = value => (Number.isInteger(value) && value >= 100 && value <= 599 ? value : null);

/** Epoch milliseconds of a Date, a number or an ISO 8601 string with an offset; NaN for anything else. */
function toEpochMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return ISO_INPUT.test(value) ? Date.parse(value) : NaN;
  return typeof value === "number" ? new Date(value).getTime() : NaN;
}

/** An event of any schema in the contract's key order, and its JSON line. Null when it is invalid. */
function canonicalize(event) {
  const canonical = canonicalizeAnalyticsEvent(event);
  return canonical === null ? null : { event: canonical, line: JSON.stringify(canonical) };
}

/** Freeze an event of our own, and its `metrics` and `agent` when it has them. */
function freezeEvent(event) {
  if (event.metrics) Object.freeze(event.metrics);
  if (event.agent) Object.freeze(event.agent);
  return Object.freeze(event);
}

const toHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");

async function sha256Hex(text) {
  return toHex(new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}

/** Null without a cryptographic source. Never Math.random(): a token must not repeat. */
function randomLeaseToken() {
  const source = globalThis.crypto;
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  return typeof source?.getRandomValues === "function" ? toHex(source.getRandomValues(new Uint8Array(16))) : null;
}

/** Checked access to options. The messages are fixed and never quote a value. */
function optionReader(label, options) {
  if (options === null || typeof options !== "object") throw new TypeError(`marque: ${label} options must be an object`);
  const fail = (name, rule) => {
    throw new TypeError(`marque: ${label} option "${name}" must be ${rule}`);
  };
  const valueOf = (name, fallback) => (options[name] === undefined ? fallback : options[name]);
  const integer = (name, [min, max], fallback) => {
    const value = valueOf(name, fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) fail(name, `an integer from ${min} to ${max}`);
    return value;
  };
  const identifier = (name, fallback) => {
    const value = options[name] ?? fallback;
    if (!isValidPostgresIdentifier(value)) fail(name, "1 to 63 lowercase letters, digits or underscores, not starting with a digit");
    return value;
  };
  return {
    fail,
    integer,
    identifier,
    nullableInteger: (name, limits, fallback) => (valueOf(name, fallback) === null ? null : integer(name, limits, fallback)),
    schema() {
      const value = identifier("schema", POSTGRES_QUEUE_DEFAULTS.schema);
      if (value === "public") throw new TypeError('marque: Postgres schema must not be "public"; use a private schema');
      return value;
    },
    /** A role to grant to, or null for none. */
    role(name, fallback) {
      if (valueOf(name, fallback) === null) return null;
      const value = identifier(name, fallback);
      if (PUBLIC_ROLES.includes(value)) fail(name, "a private role");
      return value;
    },
    boolean(name, fallback) {
      const value = valueOf(name, fallback);
      if (typeof value !== "boolean") fail(name, "a boolean");
      return value;
    },
    function(name) {
      const value = options[name] ?? undefined;
      if (value !== undefined && typeof value !== "function") fail(name, "a function");
      return value;
    },
    signal(name) {
      const value = options[name] ?? undefined;
      if (value !== undefined && !(value instanceof AbortSignal)) fail(name, "an AbortSignal");
      return value;
    },
  };
}

/**
 * A name that is safe between double quotes in SQL, and the same without them.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidPostgresIdentifier(value) {
  return typeof value === "string" && IDENTIFIER.test(value);
}

// --- Errors --------------------------------------------------------------------

/** Reasons by SQLSTATE or client code, before those by SQLSTATE class. */
const REASON_BY_CODE = new Map([
  ...["57014", "ETIMEDOUT", "ESOCKETTIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "CONNECT_TIMEOUT"]
    .map(code => [code, "queue_timeout"]),
  ...["53000", "53100", "53200", "53300", "53400", "55P03", "40001", "40P01"].map(code => [code, "queue_overloaded"]),
  ...["28000", "28P01", "42501"].map(code => [code, "queue_auth_failed"]),
  ...["3D000", "3F000", "42P01", "42703", "42883", "42601", "0A000"].map(code => [code, "queue_misconfigured"]),
  ...[
    "57P01", "57P02", "57P03",
    "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EPIPE", "UND_ERR_SOCKET",
    "CONNECTION_CLOSED", "CONNECTION_DESTROYED", "CONNECTION_ENDED", // postgres.js
  ].map(code => [code, "queue_unavailable"]),
]);
const REASON_BY_CLASS = new Map([
  ["22", "queue_rejected"], ["23", "queue_rejected"],
  ["08", "queue_unavailable"], ["58", "queue_unavailable"], ["XX", "queue_unavailable"],
]);
const SQLSTATE = /^[0-9A-Z]{5}$/;

const RETRYABLE_REASONS = new Set(["queue_timeout", "queue_overloaded", "queue_unavailable", "queue_error"]);

const refused = (reason, retryable = RETRYABLE_REASONS.has(reason)) => Object.freeze({ ok: false, reason, retryable });

/**
 * A fixed reason for a client's error, from its `code` and `name` alone. Nothing
 * else about it is read.
 * @param {unknown} error
 * @returns {{ ok: false, reason: string, retryable: boolean }} the reason is one of QUEUE_PRODUCER_REASONS
 */
export function classifyPostgresError(error) {
  const [code, name] = [read(error, "code"), read(error, "name")];
  const known = REASON_BY_CODE.get(code);
  if (known !== undefined) return refused(known);
  if (name === "AbortError" || name === "TimeoutError") return refused("queue_timeout");
  const byClass = typeof code === "string" && SQLSTATE.test(code) ? REASON_BY_CLASS.get(code.slice(0, 2)) : undefined;
  return refused(byClass ?? "queue_error");
}

/** An error that only says which fixed reason applies. The worker reads its `code`. */
function driverError(reason) {
  const error = new Error("marque: Postgres queue query failed");
  error.name = "PostgresQueueError";
  error.code = reason;
  return error;
}

// --- Schema --------------------------------------------------------------------
// Every interpolated name has passed isValidPostgresIdentifier(). The other lists
// are constants of the event contract.

const sqlList = values => values.map(value => `'${value}'`).join(", ");

/**
 * An index name of at most 63 characters. Postgres would cut a longer one, and two
 * tables could then share it, so that IF NOT EXISTS would skip the second index.
 */
function indexName(table, suffix) {
  const name = `${table}_${suffix}`;
  if (name.length <= MAX_IDENTIFIER_LENGTH) return name;
  let hash = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < table.length; i++) hash = Math.imul(hash ^ table.charCodeAt(i), 0x01000193) >>> 0;
  const tail = `_${hash.toString(16).padStart(8, "0")}_${suffix}`;
  return `${table.slice(0, MAX_IDENTIFIER_LENGTH - tail.length)}${tail}`;
}

/** Take back what PUBLIC and Supabase's API roles may have been given. The table must exist. */
const revokeSql = (schema, table) => `REVOKE ALL ON SCHEMA "${schema}" FROM PUBLIC;
REVOKE ALL ON TABLE "${schema}"."${table}" FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON SCHEMA "${schema}" FROM "anon";
    REVOKE ALL ON TABLE "${schema}"."${table}" FROM "anon";
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON SCHEMA "${schema}" FROM "authenticated";
    REVOKE ALL ON TABLE "${schema}"."${table}" FROM "authenticated";
  END IF;
END
$$;`;

const SCHEMA_FIELDS_CONSTRAINT = "marque_event_schema_fields";

/**
 * Which `reader` goes with which `schema_version`, in a table that holds both schemas. The
 * IS NOT NULL is needed: `NULL IN (...)` is NULL, and a CHECK accepts whatever is not false.
 */
const SCHEMA_FIELDS_SQL = `CONSTRAINT "${SCHEMA_FIELDS_CONSTRAINT}" CHECK (` +
  `(schema_version = '${EVENT_SCHEMA}' AND reader IS NOT NULL AND reader IN (${sqlList(READER_FAMILIES)})) ` +
  `OR (schema_version = '${AGENT_OBSERVATION_SCHEMA}' AND reader IS NULL))`;

/**
 * SQL that creates the private schema, table and indexes. Run it once as the
 * owner, with psql or your migration tool: it has several statements. It is safe
 * to repeat, but does not alter a table that already exists: for that, see
 * createPostgresAgentObservationMigrationSql().
 * @param {object} [options]
 * @param {string} [options.schema] never "public", which hosted APIs can expose
 * @param {string} [options.table]
 * @param {boolean} [options.includeAgentObservations] also take marque.agent_observation.v1
 *   events, whose `reader` is NULL. By default the table refuses them
 * @returns {string}
 */
export function createPostgresSchemaSql(options = {}) {
  const option = optionReader("Postgres schema", options);
  const schema = option.schema();
  const table = option.identifier("table", POSTGRES_QUEUE_DEFAULTS.table);
  const includeAgentObservations = option.boolean("includeAgentObservations", false);
  const target = `"${schema}"."${table}"`;
  const schemaVersionCheck = includeAgentObservations
    ? `schema_version IN (${sqlList([EVENT_SCHEMA, AGENT_OBSERVATION_SCHEMA])})`
    : `schema_version = '${EVENT_SCHEMA}'`;
  const readerColumn = includeAgentObservations ? "TEXT NULL" : `TEXT NOT NULL CHECK (reader IN (${sqlList(READER_FAMILIES)}))`;
  const index = (suffix, columns, where) =>
    `CREATE INDEX IF NOT EXISTS "${indexName(table, suffix)}" ON ${target} (${columns})${where ? ` WHERE ${where}` : ""};`;
  return `-- Marque analytics event log and outbox. Private: reachable only by the roles you grant.
CREATE SCHEMA IF NOT EXISTS "${schema}";

CREATE TABLE IF NOT EXISTS ${target} (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9._-]{8,128}$'),
  payload_sha256 TEXT NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  schema_version TEXT NOT NULL CHECK (${schemaVersionCheck}),
  event_ts TIMESTAMPTZ NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN (${sqlList(EVENT_ENVIRONMENTS)})),
  adapter TEXT NOT NULL CHECK (adapter IN (${sqlList(EVENT_ADAPTERS)})),
  page TEXT NOT NULL CHECK (char_length(page) BETWEEN 1 AND 255),
  reader ${readerColumn},
  result TEXT NOT NULL CHECK (result IN (${sqlList(EVENT_RESULTS)})),
  reason TEXT NOT NULL CHECK (reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  html_bytes_before BIGINT NULL CHECK (html_bytes_before IS NULL OR (result <> 'error' AND html_bytes_before >= 0)),
  html_bytes_after BIGINT NULL CHECK (html_bytes_after IS NULL OR (result <> 'error' AND html_bytes_after >= 0)),
  canonical_event TEXT NOT NULL CHECK (octet_length(canonical_event) BETWEEN 2 AND 4096),
  delivery_state TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_state IN (${sqlList(POSTGRES_DELIVERY_STATES)})),
  delivery_count INTEGER NOT NULL DEFAULT 0 CHECK (delivery_count >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_owner TEXT NULL CHECK (lease_owner IS NULL OR char_length(lease_owner) BETWEEN 1 AND 128),
  lease_token TEXT NULL CHECK (lease_token IS NULL OR char_length(lease_token) BETWEEN 8 AND 128),
  lease_expires_at TIMESTAMPTZ NULL,
  delivered_at TIMESTAMPTZ NULL,
  dead_lettered_at TIMESTAMPTZ NULL,
  last_error_reason TEXT NULL CHECK (last_error_reason IS NULL OR last_error_reason ~ '^[a-z][a-z0-9_]{0,63}$'),
  last_error_status SMALLINT NULL CHECK (last_error_status IS NULL OR last_error_status BETWEEN 100 AND 599),
  dead_letter_poison BOOLEAN NOT NULL DEFAULT FALSE,
  dead_letter_exhausted BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "marque_delivery_state_fields" CHECK (
    (delivery_state = 'leased' AND lease_owner IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL
      AND delivery_count >= 1 AND delivered_at IS NULL AND dead_lettered_at IS NULL)
    OR (delivery_state = 'pending' AND lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL
      AND delivered_at IS NULL AND dead_lettered_at IS NULL)
    OR (delivery_state = 'delivered' AND delivered_at IS NOT NULL AND lease_owner IS NULL AND lease_token IS NULL
      AND lease_expires_at IS NULL AND dead_lettered_at IS NULL)
    OR (delivery_state = 'dead_letter' AND dead_lettered_at IS NOT NULL AND lease_owner IS NULL AND lease_token IS NULL
      AND lease_expires_at IS NULL AND delivered_at IS NULL)
  )${includeAgentObservations ? `,\n  ${SCHEMA_FIELDS_SQL}` : ""}
);

${revokeSql(schema, table)}

${index("pending_fresh_idx", "available_at, id", "delivery_state = 'pending' AND delivery_count = 0")}
${index("pending_env_idx", "environment, available_at, id", "delivery_state = 'pending' AND delivery_count = 0")}
${index("pending_retry_idx", "available_at, id", "delivery_state = 'pending' AND delivery_count > 0")}
${index("leased_expiry_idx", "lease_expires_at, id", "delivery_state = 'leased'")}
${index("dead_letter_idx", "dead_lettered_at, id", "delivery_state = 'dead_letter'")}
${index("reporting_idx", "environment, event_ts DESC")}
${index("retention_idx", "delivery_state, received_at")}
`;
}

/**
 * The name Postgres gives to an unnamed CHECK on one column. It shortens the longer
 * of the two names until the result fits.
 */
function columnCheckName(table, column) {
  const names = [table, column];
  while (`${names.join("_")}_check`.length > MAX_IDENTIFIER_LENGTH) {
    const longer = names[0].length > names[1].length ? 0 : 1;
    names[longer] = names[longer].slice(0, -1);
  }
  return `${names.join("_")}_check`;
}

const sqlText = value => `'${value.replaceAll("'", "''")}'`;

// The constraints above as pg_get_constraintdef() prints them. The migration compares
// against these, so they must change with the constraints.
const READER_LIST_DEFINITION = `(reader = ANY (ARRAY[${READER_FAMILIES.map(family => `'${family}'::text`).join(", ")}]))`;
const V1_CHECK_DEFINITIONS = Object.freeze({
  schema_version: `CHECK ((schema_version = '${EVENT_SCHEMA}'::text))`,
  reader: `CHECK (${READER_LIST_DEFINITION})`,
});
const SCHEMA_FIELDS_DEFINITION = `CHECK ((((schema_version = '${EVENT_SCHEMA}'::text) AND (reader IS NOT NULL) AND ${READER_LIST_DEFINITION}) ` +
  `OR ((schema_version = '${AGENT_OBSERVATION_SCHEMA}'::text) AND (reader IS NULL))))`;

/**
 * SQL that lets a table made by createPostgresSchemaSql() without
 * `includeAgentObservations` take marque.agent_observation.v1 events. It is only text:
 * nothing in Marque runs it. Review it, then run it as the owner of the table.
 *
 * It is one statement, so it applies in full or not at all, and is safe to repeat. It
 * drops the two CHECK constraints that createPostgresSchemaSql() put on `schema_version`
 * and `reader`, each only if both its name and its definition are Marque's, and adds
 * one that covers both columns. Rows, every other constraint, indexes and grants stay
 * as they are. A table that is not as expected raises an exception and is not changed.
 * The table is locked while its rows are checked.
 * @param {object} [options]
 * @param {string} [options.schema] never "public"
 * @param {string} [options.table]
 * @returns {string}
 */
export function createPostgresAgentObservationMigrationSql(options = {}) {
  const option = optionReader("Postgres migration", options);
  const schema = option.schema();
  const table = option.identifier("table", POSTGRES_QUEUE_DEFAULTS.table);
  const target = `"${schema}"."${table}"`;
  const dropV1Check = column => {
    const name = columnCheckName(table, column);
    return `  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = target AND contype = 'c' AND conname = '${name}'
      AND pg_get_constraintdef(oid) = ${sqlText(V1_CHECK_DEFINITIONS[column])}
  ) THEN
    ALTER TABLE ${target} DROP CONSTRAINT "${name}";
  ELSIF fields_definition IS NULL THEN
    RAISE EXCEPTION 'marque: ${target} has no constraint "${name}" with the definition Marque gave it; nothing was changed';
  END IF;`;
  };
  return `-- Let an existing Marque analytics table take ${AGENT_OBSERVATION_SCHEMA} events.
-- Upgrade every worker and collector first: an older one refuses or dead-letters them.
DO $$
DECLARE
  target CONSTANT REGCLASS := to_regclass('${target}');
  fields_definition TEXT;
BEGIN
  IF target IS NULL THEN
    RAISE EXCEPTION 'marque: table ${target} does not exist';
  END IF;
  LOCK TABLE ${target} IN ACCESS EXCLUSIVE MODE;
  IF (
    SELECT count(*) FROM pg_catalog.pg_attribute
    WHERE attrelid = target AND attname IN ('schema_version', 'reader') AND atttypid = 'text'::regtype AND NOT attisdropped
  ) <> 2 THEN
    RAISE EXCEPTION 'marque: ${target} must have the text columns schema_version and reader; nothing was changed';
  END IF;
  -- NULL the first time. After that there is nothing left to do.
  SELECT pg_get_constraintdef(oid) INTO fields_definition FROM pg_catalog.pg_constraint
    WHERE conrelid = target AND conname = '${SCHEMA_FIELDS_CONSTRAINT}';
  IF fields_definition <> ${sqlText(SCHEMA_FIELDS_DEFINITION)} THEN
    RAISE EXCEPTION 'marque: ${target} has another constraint named "${SCHEMA_FIELDS_CONSTRAINT}"; nothing was changed';
  END IF;

${dropV1Check("schema_version")}
${dropV1Check("reader")}
  ALTER TABLE ${target} ALTER COLUMN reader DROP NOT NULL;
  IF fields_definition IS NULL THEN
    ALTER TABLE ${target} ADD ${SCHEMA_FIELDS_SQL};
  END IF;
END
$$;
`;
}

const INGRESS_INSERT_COLUMNS = Object.freeze([
  "idempotency_key", "payload_sha256", "schema_version", "event_ts", "environment", "adapter", "page", "reader", "result", "reason",
  "html_bytes_before", "html_bytes_after", "canonical_event",
]);
const WORKER_UPDATE_COLUMNS = Object.freeze([
  "delivery_state", "delivery_count", "available_at", "lease_owner", "lease_token", "lease_expires_at", "delivered_at", "dead_lettered_at",
  "last_error_reason", "last_error_status", "dead_letter_poison", "dead_letter_exhausted", "updated_at",
]);

/**
 * SQL that gives each role what its job needs and no more. The roles and the
 * table must exist. Safe to repeat. Null leaves a role out.
 *
 * - The ingress role can `commit` and `enqueue`. It cannot read events back. With
 *   `maxPending` it also needs `SELECT (delivery_state, environment)`, which this
 *   does not grant.
 * - The worker role can receive, settle, inspect and replay.
 * - No role can delete. Run `pruneDelivered` as the owner, or as a role of its own
 *   with SELECT, DELETE and UPDATE (updated_at): it locks the rows it picks, and Postgres
 *   asks for UPDATE on some column to do that.
 * @param {object} [options]
 * @param {string} [options.schema]
 * @param {string} [options.table]
 * @param {string | null} [options.ingressRole]
 * @param {string | null} [options.workerRole]
 * @param {string | null} [options.readerRole] for reports; default none
 * @returns {string}
 */
export function createPostgresGrantsSql(options = {}) {
  const option = optionReader("Postgres grants", options);
  const schema = option.schema();
  const table = option.identifier("table", POSTGRES_QUEUE_DEFAULTS.table);
  const ingressRole = option.role("ingressRole", "marque_analytics_ingress");
  const workerRole = option.role("workerRole", "marque_analytics_worker");
  const readerRole = option.role("readerRole", null);
  const target = `"${schema}"."${table}"`;
  const sections = [`-- Marque analytics grants. Nothing here is for PUBLIC or an API role.\n${revokeSql(schema, table)}`];
  if (ingressRole !== null) {
    sections.push(`-- Ingress: store an event, and recognize a repeat. The id column is GENERATED ALWAYS AS
-- IDENTITY, so an INSERT needs no privilege on its sequence.
GRANT USAGE ON SCHEMA "${schema}" TO "${ingressRole}";
GRANT INSERT (${INGRESS_INSERT_COLUMNS.join(", ")}) ON TABLE ${target} TO "${ingressRole}";
GRANT SELECT (id, idempotency_key, payload_sha256) ON TABLE ${target} TO "${ingressRole}";`);
  }
  if (workerRole !== null) {
    sections.push(`-- Worker: lease and settle events. It cannot insert, delete or change what was stored.
GRANT USAGE ON SCHEMA "${schema}" TO "${workerRole}";
GRANT SELECT ON TABLE ${target} TO "${workerRole}";
GRANT UPDATE (${WORKER_UPDATE_COLUMNS.join(", ")}) ON TABLE ${target} TO "${workerRole}";`);
  }
  if (readerRole !== null) {
    sections.push(`-- Reader: reports.
GRANT USAGE ON SCHEMA "${schema}" TO "${readerRole}";
GRANT SELECT ON TABLE ${target} TO "${readerRole}";`);
  }
  return `${sections.join("\n\n")}\n`;
}

// --- Queue ---------------------------------------------------------------------

/** One way to run a statement, whichever client was given: `(text, params, signal)`. */
function resolveQuery({ query, client }) {
  if (typeof query === "function") return (text, params, signal) => query(text, params, { signal });
  // A postgres.js or Neon client is itself a function.
  if (query == null && client !== null && (typeof client === "object" || typeof client === "function")) {
    if (typeof client.query === "function") return (text, params) => client.query(text, params);
    if (typeof client.unsafe === "function") return (text, params) => client.unsafe(text, params);
  }
  throw new TypeError('marque: Postgres queue needs a "query" function, or a "client" with query or unsafe');
}

/** The rows of a result: an array, or `{ rows }`. Null for anything else. */
function rowsOf(result) {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.rows) ? result.rows : null;
}

/** A timestamp column as text in the event contract's format, whatever the client parses. */
const utcText = expression => `to_char(${expression} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

const CLEAR_LEASE = "lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL";

/**
 * A durable event log and queue driver on one Postgres table, for
 * createQueueSink(), createQueueWorker() and createPostgresForwarder(). It throws
 * on a bad configuration, with a fixed message. Create the table first, with
 * createPostgresSchemaSql().
 *
 * `commit`, `enqueue`, `ack`, `nack`, `release`, `deadLetter`, `replayDeadLetters`
 * and `pruneDelivered` never reject: a refusal has a fixed `reason`. The others throw
 * an error whose `code` is the reason. A message settled with a stale receipt fails
 * as `queue_lease_lost` and changes nothing.
 *
 * - Pass a `pg` or Neon pool or client, or a postgres.js instance, as `client`. Do
 *   not pass a bound `pool.query` as `query`: its third argument is a callback.
 * - Set a `statement_timeout` on the role. Aborting a signal stops the wait for a
 *   statement, but only your own `query` can cancel it in the server.
 * - `receive` never blocks, so give a worker that runs all the time a
 *   longer `emptyPollDelayMs`.
 * - Leave column names alone: a client that renames them fails as `queue_misconfigured`
 *   or `queue_unconfirmed_ack`.
 * @param {object} options
 * @param {(text: string, params: unknown[], options: { signal?: AbortSignal }) => Promise<unknown>} [options.query]
 *   resolves to an array of rows, or to an object with `rows`
 * @param {object | Function} [options.client] instead of query
 * @param {string} [options.schema]
 * @param {string} [options.table]
 * @param {string | null} [options.consumer] required to receive, not to enqueue
 * @param {"production" | "test" | null} [options.environment] refuse, and never touch, events of
 *   the other environment; null for no restriction
 * @param {number} [options.leaseMs] how long a received message is held
 * @param {number | null} [options.maxPending] refuse new events while this many wait for
 *   delivery. Concurrent inserts can pass it by a few. Each insert then reads up to that
 *   many index entries first
 * @param {() => string} [options.generateLeaseToken] unique for each call, 8 to 128 visible ASCII characters
 * @returns {object}
 */
export function createPostgresQueue(options) {
  const option = optionReader("Postgres queue", options);
  const send = resolveQuery(options);
  const schema = option.schema();
  const table = option.identifier("table", POSTGRES_QUEUE_DEFAULTS.table);
  const consumer = options.consumer ?? null;
  if (consumer !== null && (typeof consumer !== "string" || !CONSUMER.test(consumer))) option.fail("consumer", "1 to 128 visible ASCII characters");
  const environment = options.environment ?? null;
  if (environment !== null && !EVENT_ENVIRONMENTS.includes(environment)) option.fail("environment", '"production", "test" or null');
  const leaseMs = option.integer("leaseMs", [1, MAX_LEASE_MS], POSTGRES_QUEUE_DEFAULTS.leaseMs);
  const maxPending = option.nullableInteger("maxPending", [1, Number.MAX_SAFE_INTEGER], POSTGRES_QUEUE_DEFAULTS.maxPending);
  const generateLeaseToken = option.function("generateLeaseToken") ?? randomLeaseToken;
  const target = `"${schema}"."${table}"`;

  /**
   * Run one statement. Resolves to `{ rows }`, where null rows mean an unreadable
   * reply, or to `{ failure }`. Never rejects.
   */
  async function run(text, params, signal) {
    if (read(signal, "aborted") === true) return { failure: refused("queue_timeout") };
    try {
      const result = await orAborted(send(text, params, signal), signal);
      if (result === ABORTED) return { failure: refused("queue_timeout") };
      return result instanceof Error ? { failure: classifyPostgresError(result) } : { rows: rowsOf(result) };
    } catch (error) {
      return { failure: classifyPostgresError(error) };
    }
  }

  /** Like run(), for methods that throw. */
  async function fetchRows(text, params, signal) {
    const { rows, failure } = await run(text, params, signal);
    if (failure || rows === null) throw driverError(failure?.reason ?? "queue_error");
    return rows;
  }

  /** A condition that keeps a statement to one environment, or nothing. Adds its parameter. */
  const scope = (params, only = environment, column = "environment") => (only === null ? "" : ` AND ${column} = $${params.push(only)}`);

  /** The environment a call is for. Another one than the driver's is a mistake, never a filter. */
  function resolveEnvironment(call, given) {
    if (given == null) return environment;
    if (!EVENT_ENVIRONMENTS.includes(given)) call.fail("environment", '"production" or "test"');
    if (environment !== null && given !== environment) call.fail("environment", "the environment of the queue");
    return given;
  }

  // --- Producer

  const failed = ({ reason, retryable }) => Object.freeze({ status: "failed", reason, retryable });

  /** What is stored under a key: a duplicate, a conflict, or null for nothing. */
  async function findStored(idempotencyKey, digest, signal) {
    const { rows, failure } = await run(`SELECT id, payload_sha256 FROM ${target} WHERE idempotency_key = $1 LIMIT 1`, [idempotencyKey], signal);
    if (failure) return failed(failure);
    if (rows?.length === 0) return null;
    const [id, stored] = [toRowId(read(rows?.[0], "id")), read(rows?.[0], "payload_sha256")];
    if (id === null || typeof stored !== "string" || !SHA256_HEX.test(stored)) return failed(refused("queue_unconfirmed_ack"));
    return Object.freeze(stored === digest ? { status: "duplicate", id } : { status: "conflict" });
  }

  async function store(idempotencyKey, { event, line }, signal) {
    const digest = await sha256Hex(line);
    if (maxPending !== null) {
      // Skips all but the last allowed row, so a row means that the queue is full.
      const params = [maxPending - 1];
      const { rows, failure } = await run(
        `SELECT 1 FROM ${target} WHERE delivery_state IN ('pending', 'leased')${scope(params)} OFFSET $1 LIMIT 1`, params, signal,
      );
      if (failure) return failed(failure);
      if (rows === null) return failed(refused("queue_unconfirmed_ack"));
      // A repeat takes no space, so a full queue still recognizes it.
      if (rows.length > 0) return await findStored(idempotencyKey, digest, signal) ?? failed(refused("queue_overloaded"));
    }
    const { rows, failure } = await run(
      `INSERT INTO ${target} (${INGRESS_INSERT_COLUMNS.join(", ")})
VALUES (${INGRESS_INSERT_COLUMNS.map((_, i) => `$${i + 1}`).join(", ")})
ON CONFLICT (idempotency_key) DO NOTHING RETURNING id`,
      [
        idempotencyKey, digest, event.schema, event.ts, event.environment, event.adapter, event.page, event.reader ?? null, event.result, event.reason,
        event.htmlBytesBefore, event.htmlBytesAfter, line,
      ],
      signal,
    );
    if (failure) return failed(failure);
    if (rows?.length === 0) {
      // A statement of its own: only a new snapshot is sure to show a row that was
      // committed while the INSERT waited for it. If it is gone, it was just pruned.
      return await findStored(idempotencyKey, digest, signal) ?? failed(refused("queue_error"));
    }
    const id = toRowId(read(rows?.[0], "id"));
    return id === null ? failed(refused("queue_unconfirmed_ack")) : Object.freeze({ status: "created", id });
  }

  /**
   * Store one event under its idempotency key. After a failure, call it again with
   * the same key: an event that was stored after all is then a duplicate.
   *
   * Only marque.response.v1 and marque.agent_observation.v1 can be stored. A valid event of
   * another schema, such as marque.action.v1, fails as `unsupported_event`, which is not
   * retryable, and no statement is sent. enqueue() reports that as `queue_rejected`.
   * @param {string} idempotencyKey
   * @param {string | null | undefined} canonicalLine the event as JSON; checked against `event` when given
   * @param {object} event a valid event of one of those two schemas. A marque.agent_observation.v1 needs a table that takes it
   * @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<{ status: "created" | "duplicate", id: string } | { status: "conflict" } |
   *   { status: "failed", reason: string, retryable: boolean }>}
   */
  async function commit(idempotencyKey, canonicalLine, event, callOptions) {
    try {
      const canonical = canonicalize(event);
      const isSame = canonicalLine == null || canonicalize(parseAnalyticsEventLine(canonicalLine))?.line === canonical?.line;
      if (!isValidIdempotencyKey(idempotencyKey) || canonical === null || !isSame) return failed(refused("invalid_event"));
      if (!SUPPORTED_SCHEMAS.has(canonical.event.schema)) return failed(refused("unsupported_event"));
      if (environment !== null && canonical.event.environment !== environment) return failed(refused("environment_mismatch"));
      return await store(idempotencyKey, canonical, read(callOptions, "signal"));
    } catch (error) {
      return failed(classifyPostgresError(error));
    }
  }

  /**
   * Store one envelope. The row's `received_at` replaces its `enqueuedAt`.
   * @param {{ envelope?: object, body?: string }} item from createQueueSink()
   * @param {{ signal?: AbortSignal }} [callOptions]
   * @returns {Promise<{ ok: true, messageId: string, duplicate?: true } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function enqueue(item, callOptions) {
    const parsed = parseQueueEnvelope(read(item, "body") ?? read(item, "envelope"));
    if (!parsed.ok) return refused("invalid_event");
    const { idempotencyKey, event } = parsed.envelope;
    const result = await commit(idempotencyKey, serializeAnalyticsEvent(event), event, callOptions);
    if (result.status === "created") return Object.freeze({ ok: true, messageId: result.id });
    if (result.status === "duplicate") return Object.freeze({ ok: true, messageId: result.id, duplicate: true });
    if (result.status === "conflict" || !QUEUE_PRODUCER_REASONS.includes(result.reason)) return refused("queue_rejected");
    return refused(result.reason, result.retryable);
  }

  // --- Consumer

  /**
   * A queue message for a leased row. A row whose event cannot be read, has a schema
   * that commit() refuses, or is for another environment, keeps its stored text as the
   * body: the deliverer then dead-letters it, and the rest of the batch goes on. A
   * column that is missing, for example because the client renames it, says nothing
   * about the event: that throws.
   */
  function createMessage(row, leaseToken, reclaimed) {
    const [id, deliveryCount] = [toRowId(read(row, "id")), toCount(read(row, "delivery_count"))];
    const [stored, idempotencyKey, receivedAt] = ["canonical_event", "idempotency_key", "received_at"].map(name => read(row, name));
    if (id === null || deliveryCount === null || deliveryCount < 1 || stored === undefined) throw driverError("queue_misconfigured");
    // formatTimestamp() would turn an unreadable time into the current one.
    if (idempotencyKey == null || !Number.isFinite(toEpochMs(receivedAt))) throw driverError("queue_misconfigured");
    const receipt = Object.freeze({ id, consumer, leaseToken, deliveryCount });
    const [enqueuedAt, event] = [formatTimestamp(receivedAt), parseAnalyticsEventLine(stored)];
    const body = serializeQueueEnvelope({ schema: QUEUE_ENVELOPE_SCHEMA, idempotencyKey, enqueuedAt, event });
    if (body === null || !SUPPORTED_SCHEMAS.has(event.schema) || (environment !== null && event.environment !== environment)) {
      return Object.freeze({ id, body: stored ?? "", deliveryCount, receipt, reclaimed });
    }
    return Object.freeze({ id, body, deliveryCount, receipt, reclaimed, idempotencyKey, enqueuedAt, event: freezeEvent(event) });
  }

  /**
   * Lease up to `maxMessages` rows that match `ready`, in one statement. SKIP LOCKED
   * lets workers take different rows without waiting for each other.
   */
  async function lease(ready, order, { maxMessages, signal, reclaimed }) {
    if (consumer === null) {
      const error = new TypeError('marque: Postgres queue option "consumer" is required to receive messages');
      error.code = "queue_misconfigured";
      throw error;
    }
    let leaseToken;
    try {
      leaseToken = generateLeaseToken();
    } catch {
      // Reported below: the hook's own error could say anything.
    }
    if (typeof leaseToken !== "string" || !LEASE_TOKEN.test(leaseToken)) throw driverError("queue_misconfigured");
    const params = [maxMessages, consumer, leaseToken, leaseMs];
    const rows = await fetchRows(
      `WITH candidates AS (
  SELECT id FROM ${target} WHERE ${ready}${scope(params)}
  ORDER BY ${order} ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT $1
)
UPDATE ${target} AS e SET delivery_state = 'leased', delivery_count = e.delivery_count + 1, lease_owner = $2, lease_token = $3,
  lease_expires_at = now() + ($4::bigint * interval '1 millisecond'), updated_at = now()
FROM candidates WHERE e.id = candidates.id
RETURNING e.id, e.idempotency_key, e.canonical_event, e.delivery_count, ${utcText("e.received_at")} AS received_at`,
      params,
      signal,
    );
    return rows.map(row => createMessage(row, leaseToken, reclaimed));
  }

  /** The checked `maxMessages` and `signal` of a call that takes messages. */
  function readTake(callOptions, waitOption) {
    const call = optionReader("Postgres queue", callOptions);
    call.integer(waitOption, [0, Number.MAX_SAFE_INTEGER], 0);
    return { maxMessages: call.integer("maxMessages", [1, MAX_MESSAGES], 10), signal: read(callOptions, "signal") };
  }

  /**
   * Take new messages. Never waits for one, whatever `waitTimeMs` says: a pooled
   * connection must not be held.
   * @param {{ maxMessages?: number, waitTimeMs?: number, signal?: AbortSignal }} [callOptions]
   * @returns {Promise<object[]>}
   */
  async function receive(callOptions = {}) {
    const ready = "delivery_state = 'pending' AND delivery_count = 0 AND available_at <= now()";
    return lease(ready, "available_at", { ...readTake(callOptions, "waitTimeMs"), reclaimed: false });
  }

  /**
   * Claim messages whose scheduled retry is due, and those whose lease has ended,
   * for example because their worker crashed.
   * @param {{ maxMessages?: number, minIdleMs?: number, signal?: AbortSignal }} [callOptions]
   *   `minIdleMs` is only checked: the lease stored with each row decides
   * @returns {Promise<object[]>}
   */
  async function claimPending(callOptions = {}) {
    const ready = "((delivery_state = 'leased' AND lease_expires_at <= now()) OR (delivery_state = 'pending' AND delivery_count > 0 AND available_at <= now()))";
    return lease(ready, "COALESCE(lease_expires_at, available_at)", { ...readTake(callOptions, "minIdleMs"), reclaimed: true });
  }

  /** The parameters that prove a message is still held, or null without a usable receipt. */
  function fenceOf(message) {
    const receipt = read(message, "receipt");
    const [id, owner, leaseToken, deliveryCount] = ["id", "consumer", "leaseToken", "deliveryCount"].map(name => read(receipt, name));
    const isUsable = typeof id === "string" && ROW_ID.test(id) && id === read(message, "id") &&
      typeof owner === "string" && CONSUMER.test(owner) && typeof leaseToken === "string" && LEASE_TOKEN.test(leaseToken) &&
      Number.isSafeInteger(deliveryCount) && deliveryCount >= 1;
    return isUsable ? [id, owner, leaseToken, deliveryCount] : null;
  }

  /** End a lease that is still held. `values` are $5 and up. Resolves to `{ id }` or to the `{ failure }` to report. */
  async function settle(message, assignments, values, signal) {
    const fence = fenceOf(message);
    if (fence === null) return { failure: refused("queue_rejected") };
    const params = [...fence, ...values];
    const { rows, failure } = await run(
      `UPDATE ${target} SET ${assignments}, ${CLEAR_LEASE}, updated_at = now()
WHERE id = $1::bigint AND delivery_state = 'leased' AND lease_owner = $2 AND lease_token = $3 AND delivery_count = $4${scope(params)}
RETURNING id`,
      params,
      signal,
    );
    if (failure) return { failure };
    if (rows?.length === 0) return { failure: refused("queue_lease_lost") };
    const id = toRowId(read(rows?.[0], "id"));
    return id === fence[0] ? { id } : { failure: refused("queue_unconfirmed_ack") };
  }

  /**
   * Mark a message as delivered. Its row stays, for reports and to recognize repeats.
   * @returns {Promise<{ ok: true, ackedCount: 1 } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function ack(message, callOptions) {
    const assignments = "delivery_state = 'delivered', delivered_at = now(), last_error_reason = NULL, last_error_status = NULL";
    const { failure } = await settle(message, assignments, [], read(callOptions, "signal"));
    return failure ?? Object.freeze({ ok: true, ackedCount: 1 });
  }

  /** A delay in whole milliseconds, up to MAX_DELAY_MS. Anything unusable is no delay. */
  const toDelay = ms => (Number.isFinite(ms) ? Math.min(MAX_DELAY_MS, Math.max(0, Math.ceil(ms))) : 0);

  /**
   * Schedule a retry. No worker can claim the message before it is due.
   * @param {object} message
   * @param {{ delayMs?: number, reason?: string, status?: number, action?: string, signal?: AbortSignal }} [callOptions]
   *   `reason` and `status` are stored when they are a code and an HTTP status
   * @returns {Promise<{ ok: true } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function nack(message, callOptions) {
    const assignments = "delivery_state = 'pending', available_at = now() + ($5::bigint * interval '1 millisecond'), last_error_reason = $6, last_error_status = $7";
    const values = [toDelay(read(callOptions, "delayMs")), toReasonCode(read(callOptions, "reason")), toStatus(read(callOptions, "status"))];
    const { failure } = await settle(message, assignments, values, read(callOptions, "signal"));
    return failure ?? Object.freeze({ ok: true });
  }

  /**
   * Hand back a message that the collector gave no answer for, as if it had not been
   * taken: the delivery is not counted, and the last recorded error stays. The count can
   * then repeat, but not the lease token, so an older receipt is still refused.
   * @param {object} message
   * @param {{ delayMs?: number, signal?: AbortSignal }} [callOptions]
   * @returns {Promise<{ ok: true } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function release(message, callOptions) {
    const assignments = "delivery_state = 'pending', delivery_count = GREATEST(0, delivery_count - 1), available_at = now() + ($5::bigint * interval '1 millisecond')";
    const { failure } = await settle(message, assignments, [toDelay(read(callOptions, "delayMs"))], read(callOptions, "signal"));
    return failure ?? Object.freeze({ ok: true });
  }

  /**
   * Set a message aside, in its own row, until replayDeadLetters() or a prune.
   * @returns {Promise<{ ok: true, messageId: string, acked: true } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function deadLetter(message, info, callOptions) {
    const assignments = "delivery_state = 'dead_letter', dead_lettered_at = now(), last_error_reason = $5, last_error_status = $6, dead_letter_poison = $7, dead_letter_exhausted = $8";
    const values = [toReasonCode(read(info, "reason")), toStatus(read(info, "status")), read(info, "poison") === true, read(info, "exhausted") === true];
    const { id, failure } = await settle(message, assignments, values, read(callOptions, "signal"));
    return failure ?? Object.freeze({ ok: true, messageId: id, acked: true });
  }

  // --- Operations

  /**
   * Counts by state, for monitoring. Reads the whole table, or one environment of it.
   * @param {{ environment?: "production" | "test", signal?: AbortSignal }} [callOptions]
   * @returns {Promise<object>} frozen; the age and the last delivery are null when there is none
   */
  async function inspect(callOptions = {}) {
    const only = resolveEnvironment(optionReader("Postgres queue", callOptions), callOptions.environment);
    const count = (where, name) => `count(*) FILTER (WHERE ${where}) AS ${name}`;
    const params = [];
    const where = only === null ? "" : ` WHERE environment = $${params.push(only)}`;
    const [row] = await fetchRows(
      `SELECT ${[
        count("delivery_state = 'pending'", "pending_count"),
        count("delivery_state = 'pending' AND available_at <= now()", "ready_count"),
        count("delivery_state = 'leased'", "leased_count"),
        count("delivery_state = 'leased' AND lease_expires_at <= now()", "expired_lease_count"),
        count("delivery_state = 'delivered'", "delivered_count"),
        count("delivery_state = 'dead_letter'", "dead_letter_count"),
        count("delivery_state = 'dead_letter' AND dead_letter_poison", "poison_dead_letter_count"),
        count("delivery_state = 'dead_letter' AND dead_letter_exhausted", "exhausted_dead_letter_count"),
        "floor(extract(epoch FROM now() - min(received_at) FILTER (WHERE delivery_state IN ('pending', 'leased'))) * 1000)::bigint AS oldest_undelivered_age_ms",
        `${utcText("max(delivered_at)")} AS last_delivered_at`,
      ].join(",\n  ")}\nFROM ${target}${where}`,
      params,
      callOptions.signal,
    );
    const number = name => {
      const value = toCount(read(row, name));
      if (value === null) throw driverError("queue_error");
      return value;
    };
    const [age, lastDeliveredAt] = [read(row, "oldest_undelivered_age_ms"), read(row, "last_delivered_at")];
    return Object.freeze({
      schema,
      table,
      environment: only,
      pendingCount: number("pending_count"),
      readyCount: number("ready_count"),
      leasedCount: number("leased_count"),
      expiredLeaseCount: number("expired_lease_count"),
      deliveredCount: number("delivered_count"),
      deadLetterCount: number("dead_letter_count"),
      poisonDeadLetterCount: number("poison_dead_letter_count"),
      exhaustedDeadLetterCount: number("exhausted_dead_letter_count"),
      // Just below 0 when the oldest event arrived after this statement began.
      oldestUndeliveredAgeMs: age == null ? null : toCount(age) ?? 0,
      lastDeliveredAt: lastDeliveredAt == null ? null : formatTimestamp(lastDeliveredAt),
    });
  }

  /** Run an operator's call that never rejects. A bad option refuses it as `queue_rejected`. */
  async function operate(callOptions, prepare, summarize) {
    let statement;
    try {
      statement = prepare(optionReader("Postgres queue", callOptions));
    } catch {
      return refused("queue_rejected");
    }
    const { rows, failure } = await run(statement.text, statement.params, read(callOptions, "signal"));
    if (failure) return failure;
    return rows === null ? refused("queue_unconfirmed_ack") : Object.freeze({ ok: true, ...summarize(rows) });
  }

  /**
   * Queue dead letters again, oldest first, as if they were new. Fix the cause first.
   * @param {object} [callOptions]
   * @param {"production" | "test"} [callOptions.environment]
   * @param {string[]} [callOptions.ids] only these rows, up to `limit`; an empty list is none
   * @param {boolean} [callOptions.includePoison] also those that were refused for their content
   * @param {number} [callOptions.limit]
   * @param {AbortSignal} [callOptions.signal]
   * @returns {Promise<{ ok: true, replayedCount: number, replayedIds: string[] } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function replayDeadLetters(callOptions = {}) {
    return operate(callOptions, call => {
      const only = resolveEnvironment(call, callOptions.environment);
      const params = [call.integer("limit", [1, MAX_MESSAGES], 100)];
      const { ids } = callOptions;
      if (ids != null && (!Array.isArray(ids) || ids.length > MAX_MESSAGES || !ids.every(id => typeof id === "string" && ROW_ID.test(id)))) {
        call.fail("ids", `an array of up to ${MAX_MESSAGES} message IDs`);
      }
      const conditions = [
        "delivery_state = 'dead_letter'",
        call.boolean("includePoison", false) ? "" : " AND NOT dead_letter_poison",
        scope(params, only),
        // An array literal, because clients do not agree on how to send a JavaScript array.
        ids == null ? "" : ` AND id = ANY($${params.push(`{${ids.join(",")}}`)}::bigint[])`,
      ].join("");
      return {
        params,
        text: `WITH candidates AS (
  SELECT id FROM ${target} WHERE ${conditions}
  ORDER BY dead_lettered_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT $1
)
UPDATE ${target} AS e SET delivery_state = 'pending', delivery_count = 0, available_at = now(), dead_lettered_at = NULL,
  dead_letter_poison = FALSE, dead_letter_exhausted = FALSE, last_error_reason = NULL, last_error_status = NULL, updated_at = now()
FROM candidates WHERE e.id = candidates.id
RETURNING e.id`,
      };
    }, rows => ({ replayedCount: rows.length, replayedIds: Object.freeze(rows.map(row => toRowId(read(row, "id"))).filter(id => id !== null)) }));
  }

  /**
   * Delete old finished events, oldest first. Never one that still waits for
   * delivery. A pruned key is forgotten, so a producer that retries it later stores
   * the event again: keep rows for longer than any retry can take.
   * @param {object} callOptions
   * @param {Date | number | string} callOptions.before delete what was received and finished before this
   * @param {"production" | "test"} [callOptions.environment]
   * @param {boolean} [callOptions.includeDeadLetter]
   * @param {number} [callOptions.limit] rows for each call; repeat it until fewer are deleted
   * @param {number} [callOptions.minAgeMs] refuse a more recent `before`
   * @param {AbortSignal} [callOptions.signal]
   * @returns {Promise<{ ok: true, deletedCount: number } | { ok: false, reason: string, retryable: boolean }>}
   */
  async function pruneDelivered(callOptions) {
    return operate(callOptions, call => {
      const only = resolveEnvironment(call, callOptions.environment);
      const minAgeMs = call.integer("minAgeMs", [0, MAX_PRUNE_AGE_MS], HOUR_MS);
      const cutoffMs = toEpochMs(callOptions.before);
      if (!(Date.now() - cutoffMs >= minAgeMs)) call.fail("before", 'a timestamp at least "minAgeMs" ago');
      const params = [new Date(cutoffMs).toISOString(), call.integer("limit", [1, MAX_PRUNE], 1_000)];
      const states = call.boolean("includeDeadLetter", false) ? "IN ('delivered', 'dead_letter')" : "= 'delivered'";
      const environmentParam = only === null ? null : `$${params.push(only)}`;
      const doomed = (prefix = "") => [
        `${prefix}delivery_state ${states}`,
        `${prefix}received_at < $1::timestamptz`,
        `COALESCE(${prefix}delivered_at, ${prefix}dead_lettered_at) < $1::timestamptz`,
        ...(environmentParam === null ? [] : [`${prefix}environment = ${environmentParam}`]),
      ].join(" AND ");
      // SKIP LOCKED lets overlapping calls delete different rows. The conditions are checked
      // again on the row itself: a dead letter could be replayed in between.
      return {
        params,
        text: `WITH doomed AS (
  SELECT id FROM ${target} WHERE ${doomed()}
  ORDER BY received_at ASC, id ASC FOR UPDATE SKIP LOCKED LIMIT $2
)
DELETE FROM ${target} AS e USING doomed WHERE e.id = doomed.id AND ${doomed("e.")}
RETURNING e.id`,
      };
    }, rows => ({ deletedCount: rows.length }));
  }

  return Object.freeze({
    name: "postgres", schema, table, consumer, environment, leaseMs,
    commit, enqueue, receive, claimPending, ack, nack, release, deadLetter, inspect, replayDeadLetters, pruneDelivered,
  });
}

// --- Forwarder -----------------------------------------------------------------

const RUN_COUNTS = Object.freeze(["received", "reclaimed", "delivered", "retried", "deferred", "deadLettered", "failed"]);

/**
 * Forwards stored events to a sink in short, bounded runs, for a cron job or a
 * scheduled function. Each run is a createQueueWorker() that ends by itself.
 *
 * It throws on a bad configuration, with a fixed message. The forwarder and its
 * queue must name the same environment, so test events cannot reach a production
 * collector. No delivery starts later than `sinkMaxTotalMs` before its lease ends.
 * Overlapping runs are safe: each takes different events.
 * @param {object} options
 * @param {object} options.queue from createPostgresQueue(), with `consumer` and `environment`
 * @param {(event: object, options: { idempotencyKey: string, signal: AbortSignal }) => Promise<object>} options.sink
 *   resolves to a diagnostic like createHttpSink()'s. The signal aborts only near the end of
 *   the grace period. A sink that then answers `{ ok: false, reason: "aborted", retryable: true }`
 *   hands the event back without counting the delivery
 * @param {"production" | "test"} options.environment
 * @param {number} [options.sinkMaxTotalMs] longest time one sink call takes; less than the queue's `leaseMs`
 * @param {number} [options.maxBatches] for each run
 * @param {number} [options.batchSize]
 * @param {number} [options.concurrency] deliveries at once
 * @param {number} [options.maxDurationMs] then a run starts nothing more
 * @param {number} [options.shutdownGraceMs] how much longer a stopped run can take, for deliveries
 *   in flight. Keep it above `sinkMaxTotalMs`, or healthy ones are cut off
 * @param {number | null} [options.maxDeliveries] dead-letter a temporary failure at this delivery count
 * @param {number} [options.defaultRetryDelayMs] first retry delay, doubled for each delivery
 * @param {number} [options.maxRetryDelayMs]
 * @param {number} [options.deferDelayMs] delay of an event the collector's setup refused
 * @param {boolean} [options.stopOnDefer] end the run after such an event
 * @param {boolean} [options.includeInspect] add the queue's counts to the summary
 * @param {(batch: object) => unknown} [options.onBatch]
 * @param {(decision: object) => unknown} [options.onDelivery]
 * @param {(problem: object) => unknown} [options.onError]
 * @param {() => number} [options.now] epoch milliseconds
 * @returns {{ environment: string, runOnce: Function }}
 */
export function createPostgresForwarder(options) {
  const option = optionReader("Postgres forwarder", options);
  const { queue, sink, environment } = options;
  if (queue === null || typeof queue !== "object" || typeof queue.receive !== "function" || typeof queue.ack !== "function") {
    option.fail("queue", "an object with receive and ack functions");
  }
  if (("consumer" in queue || queue.name === "postgres") && (typeof queue.consumer !== "string" || !CONSUMER.test(queue.consumer))) {
    option.fail("queue", 'an object with a non-empty "consumer" name');
  }
  if (typeof sink !== "function") option.fail("sink", "a function");
  if (!EVENT_ENVIRONMENTS.includes(environment)) option.fail("environment", '"production" or "test"');
  if (queue.environment !== environment) option.fail("environment", "the environment of the queue");
  const { leaseMs } = queue;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > MAX_LEASE_MS) option.fail("queue", "an object with a valid leaseMs");

  const integer = name => option.integer(name, FORWARDER_LIMITS[name], FORWARDER_DEFAULTS[name]);
  const sinkMaxTotalMs = integer("sinkMaxTotalMs");
  if (leaseMs <= sinkMaxTotalMs) option.fail("sinkMaxTotalMs", "less than the leaseMs of the queue");
  const maxBatches = integer("maxBatches");
  const maxDurationMs = integer("maxDurationMs");
  const shutdownGraceMs = integer("shutdownGraceMs");
  const batchSize = integer("batchSize");
  const stopOnDefer = option.boolean("stopOnDefer", true);
  const includeInspect = option.boolean("includeInspect", false);
  const now = option.function("now");
  const settings = {
    queue,
    batchSize,
    concurrency: integer("concurrency"),
    waitTimeMs: 0,
    claimIdleMs: leaseMs,
    leaseMs: Math.max(1, leaseMs - sinkMaxTotalMs),
    maxDeliveries: option.nullableInteger("maxDeliveries", FORWARDER_LIMITS.maxDeliveries, FORWARDER_DEFAULTS.maxDeliveries),
    defaultRetryDelayMs: integer("defaultRetryDelayMs"),
    maxRetryDelayMs: integer("maxRetryDelayMs"),
    deferDelayMs: integer("deferDelayMs"),
    stopOnDefer,
    onBatch: option.function("onBatch"),
    onDelivery: option.function("onDelivery"),
    onError: option.function("onError"),
    now,
  };

  const clock = () => {
    let ms;
    try {
      ms = now?.();
    } catch {
      // A broken clock hook means the system's.
    }
    return Number.isFinite(ms) ? ms : Date.now();
  };

  /** Deliver one event, but never one of another environment. That one is dead-lettered, as if refused with a 400. */
  const createDelivery = signal => (event, { idempotencyKey }) => (event.environment === environment
    ? sink(event, { idempotencyKey, signal })
    : { ok: false, outcome: "failed", reason: "client_error", status: 400, attempts: 0, retries: 0, retryable: false, idempotencyKey });

  /**
   * Forward up to `maxBatches` batches. Rejects only for a bad option.
   *
   * `stopReason` is "drained", "deferred", "driver_error", "deadline_exceeded",
   * "aborted" or "max_batches". `ok` is about the run: false after a driver error,
   * or when deliveries in flight had to be abandoned. What was not settled by then
   * counts as failed, and is taken again when its lease ends. An event that was
   * delivered but not acknowledged is then sent again with the same key.
   * @param {object} [runOptions]
   * @param {AbortSignal} [runOptions.signal] stops the run like `maxDurationMs`, with the same grace period
   * @param {number} [runOptions.maxBatches]
   * @param {number} [runOptions.maxDurationMs]
   * @param {boolean} [runOptions.includeInspect]
   * @returns {Promise<object>} a frozen summary
   */
  async function runOnce(runOptions = {}) {
    const call = optionReader("Postgres forwarder run", runOptions);
    const batchLimit = call.integer("maxBatches", FORWARDER_LIMITS.maxBatches, maxBatches);
    const durationLimit = call.integer("maxDurationMs", FORWARDER_LIMITS.maxDurationMs, maxDurationMs);
    const withStats = call.boolean("includeInspect", includeInspect);
    const callerSignal = call.signal("signal");

    const startedAt = clock();
    const elapsedMs = () => Math.max(0, clock() - startedAt);
    // `soft` starts nothing more. `hard` also cancels the deliveries in flight.
    const [soft, hard] = [new AbortController(), new AbortController()];
    const { signal } = soft;
    const worker = createQueueWorker({ ...settings, sink: createDelivery(hard.signal) });
    const totals = Object.fromEntries(RUN_COUNTS.map(name => [name, 0]));
    let [batches, driverErrors, queueStats, stopReason, stopping] = [0, 0, null, null, null];

    let cancelTimer;
    /**
     * End the run for the first reason given. Deliveries in flight get the grace period.
     * They are cancelled just before it ends, so that a sink that listens can still
     * answer, and its event is handed back instead of abandoned.
     */
    const stopRun = reason => {
      if (signal.aborted) return;
      stopReason = reason;
      soft.abort();
      stopping = worker.stop({ timeoutMs: shutdownGraceMs });
      if (shutdownGraceMs === 0) return hard.abort();
      const unwindMs = Math.min(25, Math.max(5, Math.floor(shutdownGraceMs / 4)));
      cancelTimer = setTimeout(() => hard.abort(), Math.max(0, shutdownGraceMs - unwindMs));
    };
    const onCallerAbort = () => stopRun("aborted");
    const timer = setTimeout(() => stopRun("deadline_exceeded"), durationLimit);
    if (callerSignal?.aborted) {
      onCallerAbort();
      hard.abort();
    } else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

    let isClean = true;
    try {
      while (stopReason === null) {
        const batch = await worker.drainOnce({ includePending: true, maxMessages: batchSize, waitTimeMs: 0, signal });
        batches += 1;
        driverErrors += batch.errors.length;
        for (const name of RUN_COUNTS) totals[name] += batch[name];
        if (signal.aborted) break;
        if (!batch.ok) stopReason = "driver_error";
        else if (stopOnDefer && batch.deferred > 0) stopReason = "deferred";
        else if (batch.total < batchSize) stopReason = "drained";
        else if (batches >= batchLimit) stopReason = "max_batches";
        else if (elapsedMs() >= durationLimit) stopRun("deadline_exceeded");
      }
      if (withStats && !signal.aborted && typeof queue.inspect === "function") {
        const why = stopReason;
        try {
          const stats = await orAborted(queue.inspect({ signal }), signal);
          if (stats !== ABORTED) queueStats = stats ?? null;
        } catch {
          // The counts are extra: without them the run is still reported.
        }
        stopReason = why; // the events were done, even if the time then ran out
      }
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
      isClean = (await (stopping ?? worker.stop({ timeoutMs: shutdownGraceMs }))).ok;
      clearTimeout(cancelTimer);
    }
    return Object.freeze({
      ok: driverErrors === 0 && isClean,
      environment,
      stopReason,
      batches,
      ...totals,
      driverErrors,
      durationMs: Math.round(elapsedMs()),
      queueStats,
    });
  }

  return Object.freeze({ environment, runOnce });
}
