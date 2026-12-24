// A PostHog dashboard for the events ./posthog.mjs sends, as plain data: one
// dashboard and twelve SQL insights for one site and environment. Pure functions
// on standard Web APIs. Nothing here talks to PostHog;
// examples/analytics-posthog/provision-dashboard.mjs does that.
import { EVENT_ENVIRONMENTS, READER_FAMILIES } from "./schema.mjs";
import { POSTHOG_EVENTS, isValidSiteId } from "./posthog.mjs";

export const POSTHOG_DASHBOARD_SCHEMA = "marque.posthog_dashboard.v1";

export const POSTHOG_DASHBOARD_PANEL_KEYS = Object.freeze([
  "reader_requests_over_time",
  "top_pages",
  "compact_rate_over_time",
  "original_reasons",
  "bytes_saved",
  "serving_errors",
  "delivery_health",
  "serving_latency_over_time",
  "serving_latency_by_scope",
  "telemetry_coverage_by_version",
  "estimated_compressed_savings_totals",
  "estimated_compressed_savings_by_page",
]);

const DEFAULT_DAYS = 14;
const MAX_DAYS = 365;
const MAX_TITLE_LENGTH = 120;
const PROJECT_ID = /^[1-9]\d{0,15}$/;
// Control, format and separator characters. An invisible one would make two titles look the same.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
// HogQL cuts a query without a LIMIT at 100 rows, which would drop the newest days of a long range.
const MAX_DAY_ROWS = 1_000;
const MAX_TABLE_ROWS = 50;

/** The messages are fixed and never quote a value. */
const fail = (name, rule) => {
  throw new TypeError(`marque: PostHog dashboard option "${name}" must be ${rule}`);
};

const isUnset = value => value === undefined || value === null;

/** Only these two values are written into SQL. Neither can hold a quote, backslash or space. */
function checkScope(siteId, environment) {
  if (!isValidSiteId(siteId)) fail("siteId", "a site ID");
  if (!EVENT_ENVIRONMENTS.includes(environment)) fail("environment", '"production" or "test"');
}

function checkTitle(value) {
  const isTitle = typeof value === "string" && value !== "" && value.length <= MAX_TITLE_LENGTH &&
    value === value.trim() && !UNPRINTABLE.test(value);
  if (!isTitle) fail("title", `1 to ${MAX_TITLE_LENGTH} printable characters without spaces around them`);
  return value;
}

function normalizeProjectId(value) {
  if (isUnset(value)) return null;
  const isId = typeof value === "number" ? Number.isSafeInteger(value) && value > 0 : typeof value === "string" && PROJECT_ID.test(value);
  if (!isId) fail("projectId", "a positive integer");
  return String(value);
}

/**
 * The title a dashboard gets when you do not choose one.
 * @param {string} siteId
 * @param {"production" | "test"} [environment]
 * @returns {string}
 */
export function defaultDashboardTitle(siteId, environment = "production") {
  checkScope(siteId, environment);
  return `Marque AI Reader Delivery — ${siteId} (${environment})`;
}

// --- SQL -----------------------------------------------------------------------

// Byte properties are left out of an event unless both sizes were measured, and
// PostHog may type them as text or as numbers. toString() makes both safe to parse.
const count = property => `toInt64OrZero(toString(properties.${property}))`;
// A heartbeat leaves out a gauge it could not read. That is unknown, never 0.
const gauge = property => `toInt64OrNull(toString(properties.${property}))`;
// argMax() skips NULL and would show an older heartbeat's value. In a tuple the newest one wins, NULL included.
const latestGauge = property => `argMax(tuple(${gauge(property)}), timestamp).1`;
const IS_MEASURED = "coalesce(toString(properties.marque_bytes_measured), 'false') = 'true'";
const IS_DELIVERED = "properties.marque_result IN ('compact', 'original')";
const sumMeasured = property => `sumIf(${count(property)}, ${IS_MEASURED})`;
const HAS_LATENCY = "coalesce(toString(properties.marque_processing_measured), 'false') = 'true'";
const IS_COMPRESSED_ESTIMATED = "coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') = 'true'";
const NOT_COMPRESSED_ESTIMATED = "coalesce(toString(properties.marque_compressed_bytes_estimated), 'false') != 'true'";
const sumEstimated = property => `sumIf(${count(property)}, ${IS_COMPRESSED_ESTIMATED})`;
/** A property that not every event has. The label for a missing one is in parentheses, which no region or format can have. */
const orElse = (property, missing) => `coalesce(nullIf(toString(properties.${property}), ''), '(${missing})')`;
const PROCESSING_US = gauge("marque_processing_us");
// The flag alone is not enough: another sender's event could have it without a usable time.
const LATENCY_CONDITIONS = [HAS_LATENCY, `${PROCESSING_US} IS NOT NULL`, `${PROCESSING_US} >= 0`];
const IS_LATENCY_MEASURED = LATENCY_CONDITIONS.join(" AND ");
const COUNT_LATENCY_MEASURED = `countIf(${IS_LATENCY_MEASURED}) AS latency_measured`;
// The rest, by subtraction, so that the two always add up to the requests.
const COUNT_LATENCY_UNMEASURED = `count() - countIf(${IS_LATENCY_MEASURED}) AS latency_unmeasured`;
// HogQL has quantileExact, but not its -If, Low or Inclusive forms. So this belongs in WHERE: a quantile must never see
// an event without a measurement, and must never take a missing one for 0.
const WHERE_LATENCY = LATENCY_CONDITIONS.join("\n  AND ");
// ClickHouse takes the sample at index floor(level * n). For p50 of an even count that is the upper of the two middle ones.
const latency = level => `quantileExact(${level})(${PROCESSING_US})`;
const LATENCY_MS = [["0.5", "p50"], ["0.95", "p95"]].map(([level, name]) => `round(${latency(level)} / 1000.0, 2) AS ${name}_processing_ms`);
const LATENCY_US = [["0.5", "p50"], ["0.95", "p95"]].map(([level, name]) => `${latency(level)} AS ${name}_processing_us`);
const ZERO_US_SAMPLES = `countIf(${PROCESSING_US} = 0) AS zero_us_samples`;
const countResult = result => `countIf(properties.marque_result = '${result}')`;
/** Errors are in neither part of the ratio. */
const COMPACT_RATE = `round(100.0 * ${countResult("compact")} / nullIf(countIf(${IS_DELIVERED}), 0), 1)`;
const DAY = "toStartOfDay(timestamp) AS day";

/** "ChatGPT-User" as the column name chatgpt_user. */
const readerColumn = reader => reader.toLowerCase().replaceAll("-", "_");

const lineSettings = columns => ({ xAxis: { column: "day" }, yAxis: columns.map(column => ({ column })) });
const daily = { groupBy: "day", orderBy: "day ASC", limit: MAX_DAY_ROWS };

/**
 * What each panel shows, without its site, environment and time range. Descriptions
 * fit PostHog's 400 characters. A panel that gets a new title keeps the old one in
 * `legacyTitles`, so that its insight is found and renamed instead of made again.
 */
const PANELS = Object.freeze({
  reader_requests_over_time: {
    title: "Reader Requests Over Time",
    description: "Daily GET requests on enrolled pages by assistant, with the total. The assistant comes from the User-Agent, " +
      "which anyone can send. Requests a CDN answered from its cache are not seen.",
    display: "ActionsLineGraph",
    chartSettings: lineSettings(READER_FAMILIES.map(readerColumn)),
    columns: [
      DAY,
      ...READER_FAMILIES.map(reader => `countIf(properties.marque_reader = '${reader}') AS ${readerColumn(reader)}`),
      "count() AS total_requests",
    ],
    ...daily,
  },
  top_pages: {
    title: "Top Enrolled Pages",
    description: "Enrolled pages by assistant requests. Delivered is compact plus original. Compact rate is compact / delivered, " +
      "so errors are left out. Bytes saved are decoded UTF-8 bytes, original HTML minus the HTML or Markdown served, not wire " +
      "bytes, and only where both sizes were measured. Events without metrics are in latency_unmeasured and in neither format.",
    display: "ActionsTable",
    columns: [
      "properties.marque_page AS page",
      "count() AS requests",
      `countIf(${IS_DELIVERED}) AS delivered`,
      `${countResult("compact")} AS compact`,
      `${countResult("original")} AS original`,
      `${countResult("error")} AS errors`,
      `${COMPACT_RATE} AS compact_rate_pct`,
      `${sumMeasured("marque_html_bytes_saved")} AS bytes_saved`,
      "countIf(properties.marque_result = 'compact' AND properties.marque_format = 'html') AS compact_html",
      "countIf(properties.marque_result = 'compact' AND properties.marque_format = 'markdown') AS compact_markdown",
      COUNT_LATENCY_MEASURED,
      COUNT_LATENCY_UNMEASURED,
    ],
    groupBy: "page",
    orderBy: "requests DESC, page ASC",
    limit: MAX_TABLE_ROWS,
  },
  compact_rate_over_time: {
    title: "Compact Share Over Time",
    description: "Daily share of delivered pages that were compact: compact / (compact + original). Errors are left out and have " +
      "their own panel. A day with no delivered page has no value.",
    display: "ActionsLineGraph",
    chartSettings: lineSettings(["compact_rate_pct"]),
    columns: [
      DAY,
      `${COMPACT_RATE} AS compact_rate_pct`,
      `${countResult("compact")} AS compact`,
      `${countResult("original")} AS original`,
      `countIf(${IS_DELIVERED}) AS delivered`,
    ],
    ...daily,
  },
  original_reasons: {
    title: "Original Responses & Reasons",
    description: "Why assistants got the original page instead of a compact one, by fixed reason code. An original response is a " +
      "safe fallback, not an error.",
    display: "ActionsTable",
    columns: [
      "properties.marque_reason AS reason",
      "count() AS requests",
      "uniqExact(properties.marque_page) AS pages_affected",
      "uniqExact(properties.marque_reader) AS readers_affected",
      "max(timestamp) AS last_seen",
    ],
    where: "properties.marque_result = 'original'",
    groupBy: "reason",
    orderBy: "requests DESC, reason ASC",
    limit: MAX_TABLE_ROWS,
  },
  bytes_saved: {
    title: "Decoded Representation Bytes Saved",
    legacyTitles: ["Decoded HTML Bytes Saved"],
    description: "Daily decoded UTF-8 bytes saved: the original HTML (bytes_before) minus the representation served (bytes_after, " +
      "HTML or Markdown), not compressed bytes on the wire. Negative when the served one is larger. Responses without both " +
      "sizes are counted in unmeasured_delivered and never guessed.",
    display: "ActionsBar",
    chartSettings: lineSettings(["bytes_saved"]),
    columns: [
      DAY,
      `${sumMeasured("marque_html_bytes_saved")} AS bytes_saved`,
      `${sumMeasured("marque_html_bytes_before")} AS bytes_before`,
      `${sumMeasured("marque_html_bytes_after")} AS bytes_after`,
      `round(100.0 * ${sumMeasured("marque_html_bytes_saved")} / nullIf(${sumMeasured("marque_html_bytes_before")}, 0), 1) AS percent_saved`,
      `countIf(${IS_MEASURED}) AS measured_responses`,
      `countIf(${IS_DELIVERED} AND coalesce(toString(properties.marque_bytes_measured), 'false') != 'true') AS unmeasured_delivered`,
    ],
    ...daily,
  },
  serving_errors: {
    title: "Reader Serving Errors by Reason",
    description: "Errors the origin or the adapter returned to an assistant, by reason, page and adapter. These are failed page " +
      "requests. Problems delivering analytics events are in the outbox worker panel.",
    display: "ActionsTable",
    columns: [
      "properties.marque_reason AS reason",
      "properties.marque_page AS page",
      "properties.marque_adapter AS adapter",
      "count() AS errors",
      "max(timestamp) AS last_seen",
    ],
    where: "properties.marque_result = 'error'",
    groupBy: "reason, page, adapter",
    orderBy: "errors DESC, reason ASC, page ASC",
    limit: MAX_TABLE_ROWS,
  },
  delivery_health: {
    title: "Outbox Worker Health & Delivery Issues",
    description: "The heartbeats each outbox worker sent. An empty gauge is unknown, not 0. WARNING: PostHog cannot see events that never arrive, or a worker that " +
      "cannot reach PostHog, so an empty or old row is not health. Pair this with an external monitor on the Postgres outbox's " +
      "depth and oldest age, and on failed or missed cron and worker runs.",
    display: "ActionsTable",
    event: POSTHOG_EVENTS.workerHealth,
    columns: [
      "properties.marque_worker_id AS worker_id",
      "max(timestamp) AS last_heartbeat",
      "dateDiff('minute', max(timestamp), now()) AS minutes_since_heartbeat",
      "argMax(properties.marque_worker_status, timestamp) AS latest_status",
      `${latestGauge("marque_outbox_pending")} AS latest_outbox_pending`,
      `${latestGauge("marque_outbox_dead_letter")} AS latest_dead_letters`,
      `${latestGauge("marque_outbox_oldest_age_seconds")} AS latest_oldest_age_sec`,
      `max(${gauge("marque_outbox_oldest_age_seconds")}) AS max_oldest_age_sec`,
      `sum(${count("marque_batch_delivered")}) AS total_delivered`,
      `sum(${count("marque_batch_retried")}) AS total_retried`,
      `sum(${count("marque_batch_deferred")}) AS total_deferred`,
      `sum(${count("marque_batch_dead_lettered")}) AS total_dead_lettered`,
      "argMaxIf(properties.marque_last_error_reason, timestamp, properties.marque_last_error_reason IS NOT NULL " +
        "AND properties.marque_last_error_reason != '') AS last_error_reason",
    ],
    groupBy: "worker_id",
    orderBy: "last_heartbeat DESC, worker_id ASC",
    limit: MAX_TABLE_ROWS,
  },
  serving_latency_over_time: {
    title: "Processing Time Over Time",
    description: "Exact daily p50 and p95 of handler processing time (ClickHouse quantileExact, the upper median when the count is " +
      "even), over measured events only. Missing or legacy values are left out, never 0. Excludes TTFB and analytics delivery. " +
      "zero_us_samples counts 0 us readings, below the timer's resolution. Cloudflare's clock only advances on I/O.",
    display: "ActionsLineGraph",
    chartSettings: lineSettings(["p50_processing_ms", "p95_processing_ms"]),
    columns: [DAY, ...LATENCY_MS, ...LATENCY_US, "count() AS measured_requests", ZERO_US_SAMPLES],
    where: WHERE_LATENCY,
    ...daily,
  },
  serving_latency_by_scope: {
    title: "Processing Time by Adapter, Result, Format & Region",
    description: "Exact p50 and p95 processing time by adapter, scope (compact, original or error), format and region, over measured " +
      "events only (ClickHouse quantileExact, the upper median when the count is even). Compare within an adapter: each times its own " +
      "span, and Cloudflare's clock only advances on I/O. zero_us_samples counts 0 us readings, below the timer's resolution.",
    display: "ActionsTable",
    columns: [
      "properties.marque_adapter AS adapter",
      "properties.marque_result AS scope",
      `${orElse("marque_format", "unreported")} AS format`,
      `${orElse("marque_region", "unreported")} AS region`,
      "count() AS measured_requests",
      ZERO_US_SAMPLES,
      ...LATENCY_MS,
      ...LATENCY_US,
    ],
    where: WHERE_LATENCY,
    groupBy: "adapter, scope, format, region",
    orderBy: "measured_requests DESC, adapter ASC, scope ASC, format ASC, region ASC",
    limit: MAX_TABLE_ROWS,
  },
  telemetry_coverage_by_version: {
    title: "Telemetry Coverage by Event Version",
    description: "Which events carry metrics. Separates base_v1 events, sent without them, from v1+metrics events by adapter, scope, " +
      "format and region, and counts latency_measured, latency_unmeasured, compressed_estimated and compressed_unestimated. " +
      "Errors have no size to estimate. Missing telemetry is counted here and never treated as 0.",
    display: "ActionsTable",
    columns: [
      "if(coalesce(toString(properties.marque_metrics_schema), '') = 'marque.metrics.v1', 'v1+metrics', 'base_v1') AS event_version",
      "properties.marque_adapter AS adapter",
      "properties.marque_result AS scope",
      `${orElse("marque_format", "unreported")} AS format`,
      `${orElse("marque_region", "unreported")} AS region`,
      "count() AS requests",
      COUNT_LATENCY_MEASURED,
      COUNT_LATENCY_UNMEASURED,
      `countIf(${IS_DELIVERED} AND ${IS_COMPRESSED_ESTIMATED}) AS compressed_estimated`,
      `countIf(${IS_DELIVERED}) - countIf(${IS_DELIVERED} AND ${IS_COMPRESSED_ESTIMATED}) AS compressed_unestimated`,
    ],
    groupBy: "event_version, adapter, scope, format, region",
    orderBy: "requests DESC, event_version ASC, adapter ASC, scope ASC, format ASC, region ASC",
    limit: MAX_TABLE_ROWS,
  },
  estimated_compressed_savings_totals: {
    title: "Estimated Compressed Savings by Encoding",
    description: "Modeled savings by encoding (br or gzip) and format served (HTML or Markdown): both sizes estimated at build time " +
      "with the same codec, NOT bytes observed on the wire. Delivered responses without an estimate (no supported " +
      "Accept-Encoding, an adapter that makes none, or a legacy v1 event) are apart, as encoding (unestimated).",
    display: "ActionsTable",
    columns: [
      `${orElse("marque_compression", "unestimated")} AS encoding`,
      `${orElse("marque_format", "unreported")} AS format`,
      "count() AS delivered_responses",
      `countIf(${IS_COMPRESSED_ESTIMATED}) AS estimated_responses`,
      `countIf(${NOT_COMPRESSED_ESTIMATED}) AS unestimated_responses`,
      `${sumEstimated("marque_compressed_bytes_before")} AS est_compressed_bytes_before`,
      `${sumEstimated("marque_compressed_bytes_after")} AS est_compressed_bytes_after`,
      `${sumEstimated("marque_compressed_bytes_saved")} AS est_compressed_bytes_saved`,
      `round(100.0 * ${sumEstimated("marque_compressed_bytes_saved")} / nullIf(${sumEstimated("marque_compressed_bytes_before")}, 0), 1) AS est_percent_saved`,
    ],
    where: IS_DELIVERED,
    groupBy: "encoding, format",
    orderBy: "est_compressed_bytes_saved DESC, encoding ASC, format ASC",
    limit: MAX_TABLE_ROWS,
  },
  estimated_compressed_savings_by_page: {
    title: "Estimated Compressed Savings by Page",
    description: "Modeled savings per page by encoding (br or gzip) and format served (HTML or Markdown): both sizes estimated at " +
      "build time with the same codec, NOT bytes observed on the wire. Only responses with both estimates are included. " +
      "Negative when the representation served compresses to more bytes.",
    display: "ActionsTable",
    columns: [
      "properties.marque_page AS page",
      "properties.marque_compression AS encoding",
      `${orElse("marque_format", "unreported")} AS format`,
      "count() AS estimated_responses",
      `sum(${count("marque_compressed_bytes_before")}) AS est_compressed_bytes_before`,
      `sum(${count("marque_compressed_bytes_after")}) AS est_compressed_bytes_after`,
      `sum(${count("marque_compressed_bytes_saved")}) AS est_compressed_bytes_saved`,
      `round(100.0 * sum(${count("marque_compressed_bytes_saved")}) / nullIf(sum(${count("marque_compressed_bytes_before")}), 0), 1) AS est_percent_saved`,
    ],
    where: `${IS_COMPRESSED_ESTIMATED}\n  AND properties.marque_compression IN ('br', 'gzip')`,
    groupBy: "page, encoding, format",
    orderBy: "est_compressed_bytes_saved DESC, page ASC, encoding ASC, format ASC",
    limit: MAX_TABLE_ROWS,
  },
});

/** One panel's query. `timeFilter` is {filters}, which PostHog fills in, or a fixed interval. */
function renderSql({ event = POSTHOG_EVENTS.response, columns, where, groupBy, orderBy, limit }, siteId, environment, timeFilter) {
  const conditions = [
    `event = '${event}'`,
    `properties.marque_site = '${siteId}'`,
    `properties.marque_environment = '${environment}'`,
    ...(where ? [where] : []),
    timeFilter,
  ];
  return [
    "SELECT",
    columns.map(column => `  ${column}`).join(",\n"),
    "FROM events",
    `WHERE ${conditions.join("\n  AND ")}`,
    `GROUP BY ${groupBy}`,
    `ORDER BY ${orderBy}`,
    `LIMIT ${limit}`,
  ].join("\n");
}

// --- Blueprint -----------------------------------------------------------------

/**
 * The dashboard and its panels as plain JSON data. The same options always give
 * the same result. The names and tags identify what Marque manages, so that a
 * second run updates it instead of adding another. Each panel has its SQL twice:
 * in `query` with PostHog's {filters}, and as `standaloneSql` with a fixed range.
 * `legacyNames` is only on a panel that was renamed: the names its insight may
 * still have in PostHog.
 *
 * Invalid options throw a TypeError with a fixed message that never quotes them.
 * @param {object} options
 * @param {string} options.siteId the site ID your sink sends
 * @param {"production" | "test"} [options.environment]
 * @param {string} [options.title] up to 120 characters; see defaultDashboardTitle()
 * @param {number} [options.days] the default time range, from 1 to 365
 * @param {number | string | null} [options.projectId] the PostHog project this is meant for
 * @returns {{ schema: string, siteId: string, environment: string, days: number, projectId: string | null,
 *   dashboard: { name: string, description: string, tags: string[], filters: object },
 *   panels: { key: string, name: string, legacyNames?: string[], description: string, tags: string[], query: object, standaloneSql: string }[] }}
 */
export function buildPostHogDashboardBlueprint(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: PostHog dashboard options must be an object");
  const { siteId, environment = "production", title, days = DEFAULT_DAYS, projectId } = options;
  checkScope(siteId, environment);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) fail("days", `an integer from 1 to ${MAX_DAYS}`);
  const project = normalizeProjectId(projectId);
  const name = title === undefined ? defaultDashboardTitle(siteId, environment) : checkTitle(title);
  const tags = ["marque:managed", "marque:dashboard:reader-delivery:v1", `marque:site:${siteId}`, `marque:env:${environment}`];

  return {
    schema: POSTHOG_DASHBOARD_SCHEMA,
    siteId,
    environment,
    days,
    projectId: project,
    dashboard: {
      name,
      description: `GET requests from ${READER_FAMILIES.join(", ")} on the enrolled pages of ${siteId} (${environment}). ` +
        "The assistant is a hint from the User-Agent, which anyone can send. Requests a CDN answers from its cache never reach " +
        "Marque and are not counted. PostHog telemetry cannot see events that never arrive: pair this dashboard with an external " +
        "monitor on the Postgres outbox and its worker.",
      tags,
      filters: {
        date_from: `-${days}d`,
        properties: [
          { type: "event", key: "marque_site", value: [siteId], operator: "exact" },
          { type: "event", key: "marque_environment", value: [environment], operator: "exact" },
        ],
      },
    },
    panels: POSTHOG_DASHBOARD_PANEL_KEYS.map(key => {
      const panel = PANELS[key];
      const nameOf = panelTitle => `Marque [${siteId}/${environment}] ${panelTitle}`;
      return {
        key,
        name: nameOf(panel.title),
        ...(panel.legacyTitles ? { legacyNames: panel.legacyTitles.map(nameOf) } : {}),
        description: panel.description,
        tags: [...tags, `marque:panel:${key}`],
        query: {
          kind: "DataVisualizationNode",
          source: { kind: "HogQLQuery", query: renderSql(panel, siteId, environment, "{filters}") },
          display: panel.display,
          chartSettings: structuredClone(panel.chartSettings ?? {}),
        },
        standaloneSql: renderSql(panel, siteId, environment, `timestamp >= now() - INTERVAL ${days} DAY`),
      };
    }),
  };
}

/**
 * All standalone queries as one commented SQL document. PostHog runs one
 * statement at a time.
 * @param {ReturnType<typeof buildPostHogDashboardBlueprint>} blueprint
 * @returns {string}
 */
export function renderStandaloneQueriesSql(blueprint) {
  const { siteId, environment, days, panels } = blueprint;
  const header = [
    "-- Marque reader delivery: standalone HogQL queries",
    `-- Site: ${siteId}   Environment: ${environment}   Range: last ${days} days`,
    `-- Generated from ${POSTHOG_DASHBOARD_SCHEMA} by examples/analytics-posthog/provision-dashboard.mjs. Do not edit.`,
    "-- Run one statement at a time, with `hog query check` or `hog query run`.",
  ].join("\n");
  const statements = panels.map(({ key, name, standaloneSql }) => `-- ${key}\n-- ${name}\n${standaloneSql};`);
  return `${[header, ...statements].join("\n\n")}\n`;
}
