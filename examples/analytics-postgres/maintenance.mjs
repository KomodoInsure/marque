#!/usr/bin/env node
// Operator commands for the event log: look, replay dead letters, delete old events, and print SQL.
// Import the functions instead to run them from a job of your own. Never deploy this as a function.
//
//   node maintenance.mjs inspect
//   node maintenance.mjs replay [--limit 100] [--id <row id> ...] [--include-poison]
//   node maintenance.mjs prune --older-than-days 90 [--include-dead-letters] [--limit 1000]
//   node maintenance.mjs schema-sql | grants-sql | report-sql
//
// Environment: MARQUE_ANALYTICS_ENV ("production" or "test") and MARQUE_PG_CA_CERT, as for
// forwarder.mjs. `inspect` and `replay` use MARQUE_ANALYTICS_PG_WORKER_URL. `prune` needs DELETE, so it
// uses MARQUE_ANALYTICS_PG_MAINTENANCE_URL, of the owner or the maintenance role. The SQL commands
// connect to nothing.
//
// Exit codes: 0 ok, 4 error, 5 usage. The output holds only counts, row IDs, fixed codes and SQL.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createPostgresGrantsSql, createPostgresQueue, createPostgresSchemaSql } from "../../analytics/postgres.mjs";
import { createVerifiedPool, readTarget } from "./forwarder.mjs";

const DAY_MS = 86_400_000;

/**
 * Counts by state, the age of the oldest event that still waits, and the last delivery. Reads no event.
 * @param {object} queue from createPostgresQueue()
 * @returns {Promise<object>}
 */
export const inspectOutbox = queue => queue.inspect();

/**
 * Queue dead letters again, oldest first and at most `limit`. Fix the cause first. The events that ran
 * out of deliveries are replayed. Those the destination refused for their content are not, unless
 * `includePoison` is set: they would fail again. Each row keeps its idempotency key.
 * @param {object} queue
 * @param {{ limit?: number, ids?: string[], includePoison?: boolean }} [options]
 * @returns {Promise<object>} `{ ok: true, replayedCount, replayedIds }` or `{ ok: false, reason, retryable }`
 */
export const replayExhaustedDeadLetters = (queue, { limit = 100, ids, includePoison = false } = {}) =>
  queue.replayDeadLetters({ limit, ids, includePoison });

/**
 * Delete delivered events that were received and finished at least `olderThanDays` ago, in small
 * statements. Needs a role with DELETE. Never deletes a pending or leased event. Refuses less than one
 * day: a deleted idempotency key no longer recognizes a repeat.
 * @param {object} queue
 * @param {object} [options]
 * @param {number} [options.olderThanDays]
 * @param {boolean} [options.includeDeadLetter]
 * @param {number} [options.limit] rows for each statement, up to 10000
 * @param {number} [options.maxStatements]
 * @returns {Promise<object>} `{ ok, deletedCount, isComplete }`, and `reason` and `retryable` after a failure
 */
export async function pruneOldDelivered(queue, { olderThanDays = 90, includeDeadLetter = false, limit = 1_000, maxStatements = 100 } = {}) {
  const before = Date.now() - olderThanDays * DAY_MS; // fixed, so that the loop cannot catch up with new rows
  let deletedCount = 0;
  for (let i = 0; i < maxStatements; i += 1) {
    const result = await queue.pruneDelivered({ before, includeDeadLetter, limit, minAgeMs: DAY_MS });
    if (!result.ok) return { ...result, deletedCount, isComplete: false };
    deletedCount += result.deletedCount;
    if (result.deletedCount < limit) return { ok: true, deletedCount, isComplete: true };
  }
  return { ok: true, deletedCount, isComplete: false };
}

const RECENT_PRODUCTION = `FROM "marque_analytics"."events"
WHERE environment = 'production' AND event_ts >= now() - interval '30 days'`;

/** One field of an event's optional `metrics`, as text. NULL when it is null, or when the event has none. */
const metric = name => `(canonical_event::jsonb->'metrics'->>'${name}')`;

/**
 * The order statistic at 0-based index min(n - 1, floor(p * n)), as ClickHouse's quantileExact takes it.
 * PostgreSQL counts array elements from 1. percentile_disc would take the lower median of an even count.
 */
const processingQuantile = p =>
  `(array_agg(processing_us ORDER BY processing_us))[LEAST(count(*), floor(${p} * count(*))::bigint + 1)]`;

const COMPRESSED_BYTES = `sum(compressed_before) AS estimated_bytes_before,
  sum(compressed_after) AS estimated_bytes_after,
  sum(compressed_before - compressed_after) AS estimated_bytes_saved`;

/**
 * Read-only reports on the last 30 days of production, for the reader role. Those on `metrics` read
 * them from the stored event, so they need no column of their own. An event without a metric is left
 * out or counted apart, never taken as 0.
 */
export const REPORT_SQL = Object.freeze({
  "Compact share by page. Errors are counted apart": `SELECT page,
  count(*) FILTER (WHERE result = 'compact') AS compact,
  count(*) FILTER (WHERE result = 'original') AS original,
  count(*) FILTER (WHERE result = 'error') AS errors,
  round(count(*) FILTER (WHERE result = 'compact')::numeric
    / NULLIF(count(*) FILTER (WHERE result IN ('compact', 'original')), 0), 4) AS compact_share
${RECENT_PRODUCTION}
GROUP BY page ORDER BY count(*) DESC, page;`,

  "Decoded bytes saved, where both sizes were measured": `-- html_bytes_before is the original HTML. html_bytes_after is what was served, HTML or Markdown.
-- Both are decoded UTF-8 bytes, not bytes on the wire.
SELECT page, count(*) AS measured,
  sum(html_bytes_before) AS bytes_before,
  sum(html_bytes_after) AS bytes_after,
  sum(html_bytes_before - html_bytes_after) AS bytes_saved
${RECENT_PRODUCTION}
  AND result = 'compact' AND html_bytes_before IS NOT NULL AND html_bytes_after IS NOT NULL
GROUP BY page ORDER BY bytes_saved DESC, page;`,

  "Visits by reader": `SELECT reader, result, count(*) AS visits
${RECENT_PRODUCTION}
GROUP BY reader, result ORDER BY visits DESC, reader, result;`,

  "Top reasons for an original page or an error": `SELECT result, reason, count(*) AS visits
${RECENT_PRODUCTION}
  AND result <> 'compact'
GROUP BY result, reason ORDER BY visits DESC, reason LIMIT 20;`,

  "Processing latency by adapter, result, format and region, where it was measured": `-- p50 and p95 are exact order statistics: the measured value at index floor(p * n), counted from 0. That is
-- the upper median when n is even, the same as ClickHouse's quantileExact in PostHog and as marque report.
-- Never interpolated. Events without a time are left out.
-- zero_us_samples were measured as 0, below the resolution of the clock on the host. If there are
-- many, the percentiles can be too low. What the time covers depends on the adapter: do not compare adapters.
SELECT adapter, result, format, region,
  count(*) AS measured_requests,
  count(*) FILTER (WHERE processing_us = 0) AS zero_us_samples,
  ${processingQuantile(0.5)} AS p50_processing_us,
  ${processingQuantile(0.95)} AS p95_processing_us,
  round(${processingQuantile(0.5)}::numeric / 1000.0, 2) AS p50_processing_ms,
  round(${processingQuantile(0.95)}::numeric / 1000.0, 2) AS p95_processing_ms
FROM (SELECT adapter, result,
  ${metric("format")} AS format,
  ${metric("region")} AS region,
  ${metric("processingUs")}::bigint AS processing_us
${RECENT_PRODUCTION}
  AND ${metric("processingUs")} IS NOT NULL
) AS measured
GROUP BY adapter, result, format, region ORDER BY measured_requests DESC, adapter, result, format, region;`,

  "Estimated same-codec compressed bytes saved, by encoding and format": `-- A model, not bytes on the wire: both sizes were computed at build time with the same codec, for the
-- original HTML and for the version served. The host may compress differently, or not at all.
SELECT compression, format, count(*) AS estimated_requests,
  ${COMPRESSED_BYTES},
  round(sum(compressed_before - compressed_after) / NULLIF(sum(compressed_before), 0), 4) AS estimated_saved_share
FROM (SELECT
  ${metric("compression")} AS compression,
  ${metric("format")} AS format,
  ${metric("compressedBytesBefore")}::bigint AS compressed_before,
  ${metric("compressedBytesAfter")}::bigint AS compressed_after
${RECENT_PRODUCTION}
  AND result = 'compact' AND ${metric("compression")} IS NOT NULL
) AS estimated
GROUP BY compression, format ORDER BY estimated_bytes_saved DESC, compression, format;`,

  "Estimated same-codec compressed bytes saved, by page, with the compact visits that have no estimate": `-- The same model. The sums cover estimated_requests only, and are NULL for a page that has none.
SELECT page,
  count(compression) AS estimated_requests,
  count(*) - count(compression) AS unestimated_requests,
  ${COMPRESSED_BYTES}
FROM (SELECT page,
  ${metric("compression")} AS compression,
  ${metric("compressedBytesBefore")}::bigint AS compressed_before,
  ${metric("compressedBytesAfter")}::bigint AS compressed_after
${RECENT_PRODUCTION}
  AND result = 'compact'
) AS compact
GROUP BY page ORDER BY estimated_bytes_saved DESC NULLS LAST, page;`,
});

// --- Command line ----------------------------------------------------------------

const USAGE = `usage: maintenance.mjs inspect | replay | prune --older-than-days <n> | schema-sql | grants-sql | report-sql

Operator commands for the Postgres analytics event log and outbox.

Commands:
  inspect                        Show counts by delivery state and lag
  replay [--limit <n>] [--id <id> ...] [--include-poison]
                                 Re-queue dead-lettered rows (skips poison by default)
  prune --older-than-days <n> [--include-dead-letters] [--limit <n>]
                                 Delete old finished rows (requires maintenance role)
  schema-sql                     Print idempotent private schema SQL
  grants-sql                     Print least-privilege role grants SQL
  report-sql                     Print read-only SQL reporting queries
  -h, --help                     Show this help
`;
const OPTIONS = {
  help: { type: "boolean", short: "h", default: false },
  limit: { type: "string" },
  id: { type: "string", multiple: true },
  "include-poison": { type: "boolean", default: false },
  "older-than-days": { type: "string" },
  "include-dead-letters": { type: "boolean", default: false },
};

/** The command and its checked options, or null for a usage error. */
function parseCommand(args) {
  try {
    const { values, positionals: [command, ...rest] } = parseArgs({ args, options: OPTIONS, allowPositionals: true });
    if (values.help) return { help: true };
    const integer = name => {
      if (values[name] === undefined) return undefined;
      if (!/^[1-9]\d{0,5}$/.test(values[name])) throw new TypeError("not a positive integer");
      return Number(values[name]);
    };
    const [limit, olderThanDays] = [integer("limit"), integer("older-than-days")];
    const isKnown = command !== undefined && (Object.hasOwn(SQL_COMMANDS, command) || Object.hasOwn(QUEUE_COMMANDS, command));
    if (!isKnown || rest.length > 0 || (command === "prune" && olderThanDays === undefined)) return null;
    return { help: false, command, limit, olderThanDays, ids: values.id, includePoison: values["include-poison"], includeDeadLetter: values["include-dead-letters"] };
  } catch {
    return null;
  }
}

/** The commands that only print SQL. */
const SQL_COMMANDS = {
  "schema-sql": env => createPostgresSchemaSql({ schema: readTarget(env).schema }),
  "grants-sql": env => {
    const { environment, schema } = readTarget(env);
    const readerRole = environment === "production" ? `${schema}_reader` : null;
    return createPostgresGrantsSql({ schema, ingressRole: `${schema}_ingress`, workerRole: `${schema}_worker`, readerRole });
  },
  "report-sql": () => `${Object.entries(REPORT_SQL).map(([title, sql]) => `-- ${title}.\n${sql}`).join("\n\n")}\n`,
};
const QUEUE_COMMANDS = { inspect: inspectOutbox, replay: replayExhaustedDeadLetters, prune: pruneOldDelivered };

async function main(args, env) {
  const options = parseCommand(args);
  if (options === null) {
    console.error(USAGE);
    return 5;
  }
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const { command } = options;
  let pool;
  try {
    if (Object.hasOwn(SQL_COMMANDS, command)) {
      process.stdout.write(SQL_COMMANDS[command](env));
      return 0;
    }
    const { environment, schema } = readTarget(env);
    const isPrune = command === "prune";
    pool = await createVerifiedPool({
      connectionString: isPrune ? env.MARQUE_ANALYTICS_PG_MAINTENANCE_URL : env.MARQUE_ANALYTICS_PG_WORKER_URL,
      ca: env.MARQUE_PG_CA_CERT,
      allowAdmin: isPrune,
    });
    const queue = createPostgresQueue({ client: pool, schema, environment });
    const result = await QUEUE_COMMANDS[command](queue, options);
    console.log(JSON.stringify(result, null, 2));
    return result.ok === false ? 4 : 0;
  } catch (error) {
    // The driver's errors and the settings' errors have a fixed code. Any other text could hold a URL.
    const code = error?.setupCode ?? (error?.name === "PostgresQueueError" ? error.code : "unexpected_error");
    console.error(JSON.stringify({ marque: "analytics_maintenance", error: code }));
    return 4;
  } finally {
    await pool?.end().catch(() => undefined);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
