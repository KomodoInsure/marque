// A PostHog dashboard for the events ./posthog.mjs sends, as plain data: one
// dashboard and twelve SQL insights for one site and environment, or eleven
// without the one for outbox workers, and four more each about other agents and
// about actions if you ask for them. Pure functions on standard Web APIs. Nothing here talks to PostHog;
// examples/analytics-posthog/provision-dashboard.mjs does that.
import { AGENT_KINDS, EVENT_ENVIRONMENTS, READER_FAMILIES } from "./schema.mjs";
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

/** The panels that `includeAgentObservations` adds, after the others. */
export const POSTHOG_AGENT_OBSERVATION_PANEL_KEYS = Object.freeze([
  "agent_observations_over_time",
  "agent_visits_by_family_and_verification",
  "agent_requested_vs_actual_format",
  "agent_observations_by_page",
]);

/**
 * The panels that `includeActions` adds, after all others. One per stage, because
 * nothing joins two stages: no panel compares, divides or connects them.
 */
export const POSTHOG_ACTION_PANEL_KEYS = Object.freeze([
  "action_exposures_by_format",
  "action_invocations",
  "action_outcomes_by_result",
  "action_conversions",
]);

/** The one panel that reads worker heartbeats, which direct delivery never sends. */
const WORKER_PANEL_KEY = "delivery_health";

const DEFAULT_DAYS = 14;
const MAX_DAYS = 365;
const MAX_TITLE_LENGTH = 120;
const PROJECT_ID = /^[1-9]\d{0,15}$/;
// Control, format and separator characters. An invisible one would make two titles look the same.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
// HogQL cuts a query without a LIMIT at 100 rows, which would drop the newest days of a long range.
const MAX_DAY_ROWS = 1_000;
const MAX_TABLE_ROWS = 50;
// A site can show 64 actions, each with up to four outcomes. A row that is cut would be a total that nobody sees.
const MAX_ACTION_ROWS = 1_000;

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
// Every detected visit: those of the named readers, which stay reader responses, and those of all other agents. Each is one
// event. Only events with an `agent` count, so reader responses sent without agent observation are not in these panels.
const DETECTED_VISITS = Object.freeze({
  events: Object.freeze([POSTHOG_EVENTS.response, POSTHOG_EVENTS.agentObservation]),
  where: "properties.marque_agent_schema = 'marque.agent.v1'",
});
const PREFERS_MARKDOWN = "coalesce(toString(properties.marque_prefers_markdown), 'false') = 'true'";
const IS_VERIFIED = "properties.marque_agent_verification = 'verified'";
const FAMILY = `${orElse("marque_agent_family", "unidentified")} AS family`;
/** Action events of one stage. A panel never holds two, so that nobody reads one as a share of the other. */
const actionStage = stage => ({ event: POSTHOG_EVENTS.action, where: `properties.marque_action_stage = '${stage}'` });
const ACTION = "properties.marque_action AS action";
const daily = { groupBy: "day", orderBy: "day ASC", limit: MAX_DAY_ROWS };

/**
 * What each panel shows, without its site, environment and time range. A
 * description is one sentence, within PostHog's 400 characters. `legacyTitles` are
 * the titles earlier versions gave the panel, newest first, so that its insight is
 * found and renamed instead of made again. They were written `Marque [site/env] title`.
 * `directDescription` replaces the description on a dashboard without the worker panel.
 */
const PANELS = Object.freeze({
  reader_requests_over_time: {
    label: "Requests by assistant",
    legacyTitles: ["Reader Requests Over Time"],
    description: "Daily GET requests on enrolled pages by assistant, going by a User-Agent that anyone can send and without the requests " +
      "a CDN answered from its cache.",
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
    label: "Top pages",
    legacyTitles: ["Top Enrolled Pages"],
    description: "Enrolled pages by assistant requests, with the compact share of delivered pages and the measured decoded bytes saved " +
      "(original HTML minus the HTML or Markdown served, not wire bytes).",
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
    label: "Compact responses",
    legacyTitles: ["Compact Share Over Time"],
    description: "Daily percentage of delivered pages that were compact instead of original, leaving out errors.",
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
    label: "Why readers got the original",
    legacyTitles: ["Original Responses & Reasons"],
    description: "Why assistants got the original page instead of a compact one, which is a safe fallback and not an error.",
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
    label: "Decoded bytes saved",
    legacyTitles: ["Decoded Representation Bytes Saved", "Decoded HTML Bytes Saved"],
    description: "Daily decoded UTF-8 bytes saved (original HTML minus the HTML or Markdown served, not compressed wire bytes), only where " +
      "both sizes were measured.",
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
    label: "Serving errors",
    legacyTitles: ["Reader Serving Errors by Reason"],
    description: "Failed page requests by reason, page and adapter, not analytics delivery failures, which appear in runtime error logs " +
      "or, with a queue or outbox worker, in Queue health.",
    directDescription: "Failed page requests by reason, page and adapter, not analytics delivery failures, which appear in your host's runtime " +
      "error logs.",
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
    label: "Queue health",
    legacyTitles: ["Outbox Worker Health & Delivery Issues"],
    description: "For queue or outbox workers only, so empty on direct delivery: the latest heartbeat, backlog and delivery totals, where a " +
      "blank gauge is unknown, not 0, and an empty or old row is not proof of health.",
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
    label: "Processing time",
    legacyTitles: ["Processing Time Over Time"],
    description: "Daily p50 and p95 handler processing time over measured requests only, not including TTFB or analytics delivery.",
    display: "ActionsLineGraph",
    chartSettings: lineSettings(["p50_processing_ms", "p95_processing_ms"]),
    columns: [DAY, ...LATENCY_MS, ...LATENCY_US, "count() AS measured_requests", ZERO_US_SAMPLES],
    where: WHERE_LATENCY,
    ...daily,
  },
  serving_latency_by_scope: {
    label: "Latency by region",
    legacyTitles: ["Processing Time by Adapter, Result, Format & Region"],
    description: "The p50 and p95 handler processing time by adapter, result, format and region over measured requests only, to compare " +
      "within one adapter because each has its own clock and span.",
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
    label: "Measurement coverage",
    legacyTitles: ["Telemetry Coverage by Event Version"],
    description: "How many requests have a processing time and a compressed-size estimate, by event version, adapter, result, format and " +
      "region, with missing ones counted as such and never as 0.",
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
    label: "Savings by format",
    legacyTitles: ["Estimated Compressed Savings by Encoding"],
    description: "Modeled compressed savings by encoding (br or gzip) and format (HTML or Markdown), estimated at build time and not observed " +
      "on the wire, with responses that have no estimate as (unestimated).",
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
    label: "Savings by page",
    legacyTitles: ["Estimated Compressed Savings by Page"],
    description: "Modeled compressed savings per page by encoding (br or gzip) and format (HTML or Markdown), estimated at build time and not " +
      "observed on the wire, only for responses with both estimates.",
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
  agent_observations_over_time: {
    ...DETECTED_VISITS,
    label: "Agent visits over time",
    legacyTitles: [],
    description: "Daily detected agent visits on enrolled pages by kind, with the named assistants as reader and clients that asked for " +
      "Markdown or sent conflicting names as unknown.",
    display: "ActionsLineGraph",
    chartSettings: lineSettings(AGENT_KINDS),
    columns: [
      DAY,
      ...AGENT_KINDS.map(kind => `countIf(properties.marque_agent_kind = '${kind}') AS ${kind}`),
      `countIf(event = '${POSTHOG_EVENTS.response}') AS reader_response_events`,
      `countIf(event = '${POSTHOG_EVENTS.agentObservation}') AS agent_observation_events`,
      "count() AS total_visits",
    ],
    ...daily,
  },
  agent_visits_by_family_and_verification: {
    ...DETECTED_VISITS,
    label: "Detected agents and verification",
    legacyTitles: [],
    description: "Detected agents by family, kind and verification, where claimed is a name that anyone can send and verified is one your host " +
      "or a signature check confirmed.",
    display: "ActionsTable",
    columns: [
      FAMILY,
      "properties.marque_agent_kind AS kind",
      "properties.marque_agent_verification AS verification",
      "event AS event_stream",
      "count() AS requests",
      `countIf(${PREFERS_MARKDOWN}) AS prefers_markdown`,
      `${countResult("compact")} AS compact`,
      `${countResult("original")} AS original`,
      `${countResult("error")} AS errors`,
      "uniqExact(properties.marque_page) AS pages_seen",
      "max(timestamp) AS last_seen",
    ],
    groupBy: "family, kind, verification, event_stream",
    orderBy: "requests DESC, family ASC, kind ASC, verification ASC, event_stream ASC",
    limit: MAX_TABLE_ROWS,
  },
  agent_requested_vs_actual_format: {
    ...DETECTED_VISITS,
    label: "Requested vs actual format",
    legacyTitles: [],
    description: "Whether each agent asked for Markdown and what it got, with the reason, where (passthrough/unknown) means that no format was " +
      "reported.",
    display: "ActionsTable",
    columns: [
      FAMILY,
      "properties.marque_agent_kind AS kind",
      `if(${PREFERS_MARKDOWN}, 'markdown', 'default') AS requested_format`,
      "properties.marque_result AS actual_result",
      `${orElse("marque_format", "passthrough/unknown")} AS actual_format`,
      "properties.marque_reason AS reason",
      "count() AS requests",
      `countIf(${IS_VERIFIED}) AS verified_requests`,
      "uniqExact(properties.marque_page) AS pages_affected",
      "max(timestamp) AS last_seen",
    ],
    groupBy: "family, kind, requested_format, actual_result, actual_format, reason",
    orderBy: "requests DESC, family ASC, kind ASC, requested_format ASC, actual_result ASC, actual_format ASC, reason ASC",
    limit: MAX_TABLE_ROWS,
  },
  agent_observations_by_page: {
    ...DETECTED_VISITS,
    label: "Agent visits by page",
    legacyTitles: [],
    description: "Enrolled pages by detected agent visits, with how many asked for Markdown and how many got Markdown, compact HTML or the " +
      "original page.",
    display: "ActionsTable",
    columns: [
      "properties.marque_page AS page",
      "count() AS requests",
      "uniqExact(nullIf(toString(properties.marque_agent_family), '')) AS identified_families", // uniqExact skips NULL
      `countIf(${IS_VERIFIED}) AS verified_requests`,
      `countIf(${PREFERS_MARKDOWN}) AS markdown_requested`,
      "countIf(properties.marque_result = 'compact' AND properties.marque_format = 'markdown') AS served_markdown",
      "countIf(properties.marque_result = 'compact' AND properties.marque_format = 'html') AS served_compact_html",
      `${countResult("original")} AS passthrough_original`,
      `${countResult("error")} AS errors`,
    ],
    groupBy: "page",
    orderBy: "requests DESC, page ASC",
    limit: MAX_TABLE_ROWS,
  },
  action_exposures_by_format: {
    ...actionStage("exposure"),
    label: "Actions shown",
    legacyTitles: [],
    description: "How often a compact page showed each configured action, by alias and format, which is a total of its own and does not say " +
      "that anyone used the action.",
    display: "ActionsTable",
    columns: [
      ACTION,
      "properties.marque_format AS format",
      "count() AS exposures",
      "uniqExact(properties.marque_page) AS pages",
      "max(timestamp) AS last_seen",
    ],
    groupBy: "action, format",
    orderBy: "exposures DESC, action ASC, format ASC",
    limit: MAX_ACTION_ROWS,
  },
  action_invocations: {
    ...actionStage("invocation"),
    label: "Action calls",
    legacyTitles: [],
    description: "How often your endpoint reported a call of each action, by alias, from any client and not only from readers that Marque " +
      "showed it to.",
    display: "ActionsTable",
    columns: [ACTION, "count() AS invocations", "max(timestamp) AS last_seen"],
    groupBy: "action",
    orderBy: "invocations DESC, action ASC",
    limit: MAX_ACTION_ROWS,
  },
  action_outcomes_by_result: {
    ...actionStage("outcome"),
    label: "Action results",
    legacyTitles: [],
    description: "The results that your site reported for each action, by alias and outcome, which is a total of its own and not a share of " +
      "the calls.",
    display: "ActionsTable",
    columns: [ACTION, "properties.marque_action_outcome AS outcome", "count() AS outcomes", "max(timestamp) AS last_seen"],
    groupBy: "action, outcome",
    orderBy: "outcomes DESC, action ASC, outcome ASC",
    limit: MAX_ACTION_ROWS,
  },
  action_conversions: {
    ...actionStage("conversion"),
    label: "Action conversions",
    legacyTitles: [],
    description: "The conversions that your site reported for each action, by alias, which is a total of its own and does not show that an " +
      "assistant led to them.",
    display: "ActionsTable",
    columns: [ACTION, "count() AS conversions", "max(timestamp) AS last_seen"],
    groupBy: "action",
    orderBy: "conversions DESC, action ASC",
    limit: MAX_ACTION_ROWS,
  },
});

/** One panel's query, over its one `event` or any of its `events`. `timeFilter` is {filters}, which PostHog fills in, or a fixed interval. */
function renderSql({ event = POSTHOG_EVENTS.response, events, columns, where, groupBy, orderBy, limit }, siteId, environment, timeFilter) {
  const conditions = [
    events ? `event IN (${events.map(name => `'${name}'`).join(", ")})` : `event = '${event}'`,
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
 * `legacyNames` are the names a panel's insight may still have in PostHog from an
 * earlier version.
 *
 * Invalid options throw a TypeError with a fixed message that never quotes them.
 * @param {object} options
 * @param {string} options.siteId the site ID your sink sends
 * @param {"production" | "test"} [options.environment]
 * @param {string} [options.title] up to 120 characters; see defaultDashboardTitle()
 * @param {number} [options.days] the default time range, from 1 to 365
 * @param {number | string | null} [options.projectId] the PostHog project this is meant for
 * @param {boolean} [options.includeWorkerHealth] false leaves out the delivery_health panel, for direct delivery
 *   without an outbox worker (default true)
 * @param {boolean} [options.includeAgentObservations] true adds the POSTHOG_AGENT_OBSERVATION_PANEL_KEYS panels at the
 *   end, for a collector with `observeAgents` (default false)
 * @param {boolean} [options.includeActions] true adds the POSTHOG_ACTION_PANEL_KEYS panels after those, for a site that
 *   sends marque.action.v1 events (default false)
 * @returns {{ schema: string, siteId: string, environment: string, days: number, projectId: string | null,
 *   dashboard: { name: string, description: string, tags: string[], filters: object },
 *   panels: { key: string, name: string, legacyNames: string[], description: string, tags: string[], query: object, standaloneSql: string }[] }}
 */
export function buildPostHogDashboardBlueprint(options) {
  if (options === null || typeof options !== "object") throw new TypeError("marque: PostHog dashboard options must be an object");
  const {
    siteId, environment = "production", title, days = DEFAULT_DAYS, projectId, includeWorkerHealth = true, includeAgentObservations = false,
    includeActions = false,
  } = options;
  checkScope(siteId, environment);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_DAYS) fail("days", `an integer from 1 to ${MAX_DAYS}`);
  const project = normalizeProjectId(projectId);
  if (typeof includeWorkerHealth !== "boolean") fail("includeWorkerHealth", "true or false");
  if (typeof includeAgentObservations !== "boolean") fail("includeAgentObservations", "true or false");
  if (typeof includeActions !== "boolean") fail("includeActions", "true or false");
  const name = title === undefined ? defaultDashboardTitle(siteId, environment) : checkTitle(title);
  const tags = ["marque:managed", "marque:dashboard:reader-delivery:v1", `marque:site:${siteId}`, `marque:env:${environment}`];
  const panelKeys = [
    ...POSTHOG_DASHBOARD_PANEL_KEYS.filter(key => includeWorkerHealth || key !== WORKER_PANEL_KEY),
    ...(includeAgentObservations ? POSTHOG_AGENT_OBSERVATION_PANEL_KEYS : []),
    ...(includeActions ? POSTHOG_ACTION_PANEL_KEYS : []),
  ];
  const pairWith = includeWorkerHealth
    ? "runtime error log alerts and, if you run a queue or outbox worker, an external monitor on it"
    : "runtime error log alerts and periodic live checks";

  return {
    schema: POSTHOG_DASHBOARD_SCHEMA,
    siteId,
    environment,
    days,
    projectId: project,
    dashboard: {
      name,
      description: `GET requests from ${READER_FAMILIES.join(", ")} on the enrolled pages of ${siteId} (${environment}), going by a ` +
        "User-Agent that anyone can send and without the requests a CDN answered from its cache. PostHog cannot see events that " +
        `never arrive: pair this dashboard with ${pairWith}.`,
      tags,
      filters: {
        date_from: `-${days}d`,
        properties: [
          { type: "event", key: "marque_site", value: [siteId], operator: "exact" },
          { type: "event", key: "marque_environment", value: [environment], operator: "exact" },
        ],
      },
    },
    panels: panelKeys.map(key => {
      const panel = PANELS[key];
      return {
        key,
        name: `${panel.label} · ${siteId} (${environment})`, // what it shows comes first, where a narrow tile cuts the rest
        legacyNames: panel.legacyTitles.map(title => `Marque [${siteId}/${environment}] ${title}`),
        description: includeWorkerHealth ? panel.description : panel.directDescription ?? panel.description,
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
