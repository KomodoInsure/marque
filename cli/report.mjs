#!/usr/bin/env node
// `marque report`: summarize one local JSONL log (stdin or a file) of
// marque.response.v1, marque.agent_observation.v1 and marque.action.v1 events,
// which are never added together. The event contract and its validation live in
// analytics/schema.mjs.
//
// Bounded by construction: input is streamed, each line, the total input, the
// number of pages, actions, regions and reason codes are capped, and every cap
// that is hit is reported. Input is untrusted: an event is either fully valid or
// counted as invalid, and rejected values are never stored or echoed.
import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  ACTION_EVENT_OUTCOMES, ACTION_EVENT_SCHEMA, ACTION_EVENT_STAGES, AGENT_OBSERVATION_SCHEMA, AGENT_VERIFICATIONS, EVENT_AGENT_SCHEMA,
  EVENT_COMPRESSIONS, EVENT_ENVIRONMENTS, EVENT_FORMATS, EVENT_METRICS_SCHEMA, EVENT_SCHEMA, READER_FAMILIES,
  canonicalizeAnalyticsEvent, parseAnalyticsEventLine,
} from "../analytics/schema.mjs";
import { formatJson, sanitize } from "./format.mjs";

export const DEFAULT_LIMITS = Object.freeze({
  maxLineBytes: 8_192,
  maxLines: 1_000_000,
  maxBytes: 256 * 1024 * 1024,
  maxPages: 200,
  maxActions: 200,
  maxReasons: 64, // Fits every reason in the contract, so only a lower limit ever folds one.
  maxRegions: 64,
});

/** Accepted --environment values. */
export const REPORT_ENVIRONMENTS = Object.freeze([...EVENT_ENVIRONMENTS, "all"]);

const DEFAULT_ENVIRONMENT = "production";

export const REPORT_EXIT_CODES = Object.freeze({ ok: 0, error: 4, usage: 5 });

export const REPORT_HELP = `Usage:
  marque report [file] [--json] [--environment <${REPORT_ENVIRONMENTS.join("|")}>]
  marque report --help

Summarizes ${EVENT_SCHEMA} events (one JSON object per line) from one local
regular file, or from stdin when no file or "-" is given. Read-only and offline.

Options:
  --json                 JSON report on stdout instead of the text summary
  --environment <name>   ${REPORT_ENVIRONMENTS.join(", ")} (default ${DEFAULT_ENVIRONMENT})
  -h, --help             Show this help

Compact share is compact / (compact + original). Errors are counted separately,
outside it. Events from the other environment are excluded and counted.
Covers ${READER_FAMILIES.join(", ")} GETs on configured pages.

Decoded bytes are the UTF-8 size of the original HTML -> what was served, HTML or
Markdown. They are not bytes on the wire.

Events with the optional ${EVENT_METRICS_SCHEMA} fields add format, region, handler
processing time (exact p50 and p95) and estimated compressed sizes per codec.
Missing values are counted apart, never guessed.

${AGENT_OBSERVATION_SCHEMA} events (other agents and Markdown requests) are
accepted too, and summarized separately: they never enter the reader totals above.
Reader events with the optional ${EVENT_AGENT_SCHEMA} fields stay in those totals.

${ACTION_EVENT_SCHEMA} events (opt-in, for site-configured actions) are accepted
too. When present, they are summarized separately by action identifier, page,
exposure format, reader, stage and outcome. They never enter the reader totals,
and no conversion ratios are derived from them.

Exit codes:
  0 ok   4 error   5 usage
`;

const TOOL = "marque report";
const SCHEMA_VERSION = 1;
// Row names that cannot collide: no valid page ID, action, agent family, format or region starts with "(".
const OVERFLOW = "(other)";
const UNREPORTED = "(unreported)";
const UNKNOWN_FAMILY = "(unknown)";
const UNREPORTED_COUNT = "unreported"; // The key for null in `formats` (not an action's) and an action's `readers`.
// With maxLines this keeps every byte sum a safe integer.
const MAX_EVENT_BYTES = 1_073_741_824;

// ---------------------------------------------------------------------------
// Bounded line reader

function toBuffer(chunk) {
  if (typeof chunk === "string") return Buffer.from(chunk, "utf8");
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new TypeError("input chunks must be strings or bytes");
}

/**
 * Stream lines from `readable`, calling onLine(text) for each non-blank, valid
 * UTF-8 line of at most maxLineBytes (line ending excluded). Holds one line at
 * most. A line cut off by maxBytes is dropped, not parsed.
 */
export async function streamBoundedLines(readable, limits, onLine) {
  const { maxLineBytes, maxLines, maxBytes } = { ...DEFAULT_LIMITS, ...limits };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const stats = {
    bytesRead: 0,
    lines: 0,
    blankLines: 0,
    oversizedLines: 0,
    invalidLines: 0,
    truncated: false,
    truncatedReason: null,
  };
  const line = Buffer.allocUnsafe(maxLineBytes + 1); // +1 leaves room for a trailing \r
  let length = 0;
  let discarding = false;
  let lineStart = 0; // Input offset of the current line.

  const stop = reason => {
    stats.truncated = true;
    stats.truncatedReason = reason;
    if (reason === "max_lines") stats.bytesRead = lineStart;
    return stats;
  };
  /** Count one non-blank line; false when it is past maxLines. */
  const admit = () => {
    if (stats.lines >= maxLines) return false;
    stats.lines++;
    return true;
  };
  const rejectOversized = () => {
    if (!admit()) return false;
    stats.oversizedLines++;
    stats.invalidLines++;
    return true;
  };
  const endLine = () => {
    const end = length > 0 && line[length - 1] === 0x0d ? length - 1 : length;
    length = 0;
    if (end > maxLineBytes) return rejectOversized();
    let text;
    try {
      text = decoder.decode(line.subarray(0, end));
    } catch {
      if (!admit()) return false;
      stats.invalidLines++;
      return true;
    }
    if (text.trim() === "") {
      stats.blankLines++;
      return true;
    }
    if (!admit()) return false;
    onLine(text);
    return true;
  };

  for await (const chunk of readable) {
    const whole = toBuffer(chunk);
    const base = stats.bytesRead;
    const bytes = whole.subarray(0, maxBytes - base);
    let pos = 0;
    while (pos < bytes.length) {
      const newline = bytes.indexOf(0x0a, pos);
      const end = newline === -1 ? bytes.length : newline;
      if (!discarding) {
        if (length + (end - pos) > line.length) {
          if (!rejectOversized()) return stop("max_lines");
          discarding = true;
          length = 0;
        } else {
          bytes.copy(line, length, pos, end);
          length += end - pos;
        }
      }
      if (newline === -1) break;
      if (!discarding && !endLine()) return stop("max_lines");
      discarding = false;
      pos = newline + 1;
      lineStart = base + pos;
    }
    stats.bytesRead = base + bytes.length;
    if (bytes.length < whole.length) return stop("max_bytes");
  }
  if (length > 0 && !endLine()) return stop("max_lines");
  return stats;
}

// ---------------------------------------------------------------------------
// Aggregation

/** The byte cap on top of the event contract, for an event that satisfies it. Action events have no byte counts. */
const isReportable = ({ schema, htmlBytesBefore, htmlBytesAfter, metrics }) =>
  schema === ACTION_EVENT_SCHEMA || [htmlBytesBefore, htmlBytesAfter, metrics?.compressedBytesBefore, metrics?.compressedBytesAfter]
    .every(bytes => (bytes ?? 0) <= MAX_EVENT_BYTES);

/**
 * A growable list of processing times. MAX_PROCESSING_US fits in 32 bits, so the
 * values are exact, and maxLines bounds each list to a few megabytes.
 */
class Samples {
  #data = new Uint32Array(0);
  #length = 0;

  push(value) {
    if (this.#length === this.#data.length) {
      const grown = new Uint32Array(Math.max(16, this.#length * 2));
      grown.set(this.#data);
      this.#data = grown;
    }
    this.#data[this.#length++] = value;
  }

  get length() {
    return this.#length;
  }

  /** A sorted copy, trimmed to the values stored. */
  sorted() {
    return this.#data.slice(0, this.#length).sort();
  }
}

/**
 * ClickHouse's quantileExact(p), which PostHog runs, so both give the same
 * value: always a measured one, and the upper middle one for the median of an
 * even count.
 * @param {ArrayLike<number>} sorted ascending
 * @param {number} p from 0 to 1
 * @returns {number | null} null when there are no values
 */
export function quantileExact(sorted, p) {
  return sorted.length === 0 ? null : sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}

const newByteSum = () => ({ before: 0, after: 0, measured: 0 });

function addBytes(sum, before, after) {
  sum.before += before;
  sum.after += after;
  sum.measured++;
}

function byteMetrics({ before, after, measured }) {
  const saved = before - after;
  return { before, after, saved, percentSaved: before > 0 ? Math.round((saved / before) * 1000) / 10 : null, measured };
}

function newBucket() {
  return {
    compact: 0,
    original: 0,
    error: 0,
    bytes: newByteSum(),
    formats: Object.fromEntries([...EVENT_FORMATS, UNREPORTED_COUNT].map(format => [format, 0])),
    processingUs: new Samples(),
    compressed: Object.fromEntries(EVENT_COMPRESSIONS.map(codec => [codec, newByteSum()])),
    reasons: { original: new Map(), error: new Map() },
    overflowReasons: { original: 0, error: 0 },
    metricsEvents: 0,
    regionEvents: 0,
    // Events with `agent` only: every observation, and enriched reader events.
    prefersMarkdown: { requested: 0, notRequested: 0 },
    verifications: Object.fromEntries(AGENT_VERIFICATIONS.map(name => [name, 0])),
  };
}

/** The format served, or null. An event with `agent` has it as its own `format`, others only in `metrics`. */
const formatOf = ({ format, metrics }) => format ?? metrics?.format ?? null;

function addToBucket(bucket, event, maxReasons) {
  const { result, reason, htmlBytesBefore, htmlBytesAfter, metrics, agent } = event;
  bucket[result]++;
  if (result !== "compact") {
    const reasons = bucket.reasons[result];
    if (reasons.has(reason) || reasons.size < maxReasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    else bucket.overflowReasons[result]++;
  }
  // The contract already forces null byte counts on errors.
  if (htmlBytesBefore !== null && htmlBytesAfter !== null) addBytes(bucket.bytes, htmlBytesBefore, htmlBytesAfter);
  bucket.formats[formatOf(event) ?? UNREPORTED_COUNT]++;
  if (agent !== undefined) {
    bucket.prefersMarkdown[agent.prefersMarkdown ? "requested" : "notRequested"]++;
    bucket.verifications[agent.verification]++;
  }
  if (metrics === undefined) return;
  bucket.metricsEvents++;
  if (metrics.processingUs !== null) bucket.processingUs.push(metrics.processingUs);
  if (metrics.region !== null) bucket.regionEvents++;
  // The contract has the codec and both sizes together, or none of them.
  if (metrics.compression !== null) {
    addBytes(bucket.compressed[metrics.compression], metrics.compressedBytesBefore, metrics.compressedBytesAfter);
  }
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const byCount = (a, b) => b[1] - a[1] || compareText(a[0], b[0]);
const sortedReasons = map => Object.fromEntries([...map].sort(byCount));

const toMs = us => (us === null ? null : Math.round((us / 1000) * 100) / 100);

/** Events without a processing time are counted as unmeasured, never as 0. */
function latencyMetrics(samples, requests) {
  const sorted = samples.sorted();
  const firstAboveZero = sorted.findIndex(us => us > 0);
  const p50Us = quantileExact(sorted, 0.5);
  const p95Us = quantileExact(sorted, 0.95);
  return {
    measured: sorted.length,
    unmeasured: requests - sorted.length,
    zeroUsSamples: firstAboveZero === -1 ? sorted.length : firstAboveZero,
    p50Us,
    p95Us,
    p50Ms: toMs(p50Us),
    p95Ms: toMs(p95Us),
  };
}

function bucketMetrics(b) {
  const delivered = b.compact + b.original;
  const requests = delivered + b.error;
  const compressed = Object.fromEntries(Object.entries(b.compressed).map(([codec, sum]) => [codec, byteMetrics(sum)]));
  const estimated = Object.values(b.compressed).reduce((sum, { measured }) => sum + measured, 0);
  return {
    requests,
    delivered,
    compact: b.compact,
    original: b.original,
    compactShare: delivered > 0 ? Math.round((b.compact / delivered) * 10_000) / 10_000 : null,
    errors: b.error,
    bytes: { ...byteMetrics(b.bytes), unmeasured: delivered - b.bytes.measured },
    formats: { ...b.formats },
    latency: latencyMetrics(b.processingUs, requests),
    // Modeled sizes from the build, never observed transfers. Codecs are never added together.
    estimatedCompressedBytes: { ...compressed, unmeasured: delivered - estimated },
    reasons: { original: sortedReasons(b.reasons.original), error: sortedReasons(b.reasons.error) },
    overflowReasons: { ...b.overflowReasons },
  };
}

/**
 * How many events have each optional measurement. `formatReported` can exceed
 * `eventsWithMetrics`: an event with `agent` reports its format without `metrics`.
 */
function metricsCoverage(b) {
  return {
    eventsWithMetrics: b.metricsEvents,
    formatReported: EVENT_FORMATS.reduce((sum, format) => sum + b.formats[format], 0),
    latencyMeasured: b.processingUs.length,
    regionReported: b.regionEvents,
    compressedEstimated: Object.values(b.compressed).reduce((sum, { measured }) => sum + measured, 0),
  };
}

const ROW_NAMES = ["page", "family", "kind", "verification", "adapter", "result", "format", "region"];

/** Overflow rows last, then most requests first, then by name. */
function compareRows(a, b) {
  const order = Number(a.overflow ?? false) - Number(b.overflow ?? false) || b.requests - a.requests;
  return ROW_NAMES.reduce((sofar, key) => sofar || compareText(a[key] ?? "", b[key] ?? ""), order);
}

/** Gives the first `max` distinct names a row each. Later ones share an overflow row, and their names are dropped. */
class RowSlots {
  #names = new Set();
  #max;
  overflowEvents = 0;

  constructor(max) {
    this.#max = max;
  }

  /** The row name for one event. */
  place(name) {
    if (this.#names.has(name)) return name;
    if (this.#names.size >= this.#max) {
      this.overflowEvents++;
      return OVERFLOW;
    }
    this.#names.add(name);
    return name;
  }
}

/**
 * Totals and tables over one kind of event. Each instance has page and region
 * slots of its own, so one kind of event cannot take up the rows of another.
 */
class Summary {
  totals = newBucket();
  pages;
  regions;
  #maxReasons;
  #extraRows;
  #tables = new Map(); // table name -> Map<key, { row, bucket }>

  /**
   * @param {{ maxPages: number, maxReasons: number, maxRegions: number }} limits
   * @param {(event: object, shared: { page: object, format: string, region: object }) => Record<string, object>} extraRows
   *   the row an event belongs to in each table besides byPage, byFormat and byRegion. Every
   *   field must be a shared one or from a closed enum: that is what bounds the tables.
   */
  constructor({ maxPages, maxReasons, maxRegions }, extraRows) {
    this.pages = new RowSlots(maxPages);
    this.regions = new RowSlots(maxRegions);
    this.#maxReasons = maxReasons;
    this.#extraRows = extraRows;
  }

  add(event) {
    const page = this.pages.place(event.page);
    // An event without a region takes no region slot.
    const region = event.metrics?.region ? this.regions.place(event.metrics.region) : UNREPORTED;
    const shared = {
      page: { page, overflow: page === OVERFLOW },
      format: formatOf(event) ?? UNREPORTED,
      region: { region, overflow: region === OVERFLOW },
    };
    const rows = { byPage: shared.page, byFormat: { format: shared.format }, byRegion: shared.region, ...this.#extraRows(event, shared) };
    addToBucket(this.totals, event, this.#maxReasons);
    for (const [table, row] of Object.entries(rows)) addToBucket(this.#bucket(table, row), event, this.#maxReasons);
  }

  /** The bucket for `row`, created on first use. */
  #bucket(table, row) {
    if (!this.#tables.has(table)) this.#tables.set(table, new Map());
    const buckets = this.#tables.get(table);
    const key = Object.values(row).join(" "); // Unambiguous: no field can contain a space.
    if (!buckets.has(key)) buckets.set(key, { row, bucket: newBucket() });
    return buckets.get(key).bucket;
  }

  /** The sorted rows of one table, with the fields `metrics` reads from each bucket. */
  rows(table, metrics) {
    return [...(this.#tables.get(table)?.values() ?? [])].map(({ row, bucket }) => ({ ...row, ...metrics(bucket) })).sort(compareRows);
  }
}

const readerRows = ({ reader: family, adapter, result }, { page, format, region }) => ({
  byFamily: { family },
  byPageFamily: { ...page, family },
  byScopeFormatRegion: { adapter, result, format, ...region },
});

function observationRows({ agent }, { page }) {
  const { kind, verification } = agent;
  const identity = { family: agent.family ?? UNKNOWN_FAMILY, kind, verification };
  return { byAgent: identity, byKind: { kind }, byVerification: { verification }, byPageAgent: { ...page, ...identity } };
}

const observationMetrics = bucket => ({ prefersMarkdown: { ...bucket.prefersMarkdown }, ...bucketMetrics(bucket) });

const zeroCounts = names => Object.fromEntries(names.map(name => [name, 0]));

const newActionBucket = () => ({
  events: 0,
  stages: zeroCounts(ACTION_EVENT_STAGES),
  outcomes: zeroCounts(ACTION_EVENT_OUTCOMES),
  formats: zeroCounts(EVENT_FORMATS), // Exposure events only, as `outcomes` is outcome events only.
  readers: zeroCounts([...READER_FAMILIES, UNREPORTED_COUNT]),
});

function addToActionBucket(bucket, { stage, outcome, format, reader }) {
  bucket.events++;
  bucket.stages[stage]++;
  if (outcome !== null) bucket.outcomes[outcome]++;
  if (format !== null) bucket.formats[format]++;
  bucket.readers[reader ?? UNREPORTED_COUNT]++;
}

/** Counts only. The stages are independent, so no ratio between them means anything. */
const actionBucketMetrics = ({ events, stages, outcomes, formats, readers }) =>
  ({ events, stages: { ...stages }, outcomes: { ...outcomes }, formats: { ...formats }, readers: { ...readers } });

const ACTION_ROW_NAMES = ["action", "page", "stage", "format", "reader"];

/** Overflow rows last, then most events first, then by name. */
function compareActionRows(a, b) {
  const order = Number(a.overflow ?? false) - Number(b.overflow ?? false) || b.events - a.events;
  return ACTION_ROW_NAMES.reduce((sofar, key) => sofar || compareText(a[key] ?? "", b[key] ?? ""), order);
}

/** Totals and tables over action events, with action and page slots of their own. */
class ActionSummary {
  totals = newActionBucket();
  actions;
  pages;
  #tables = { byAction: new Map(), byPage: new Map(), byActionPage: new Map(), byFormat: new Map(), byReader: new Map(), byStage: new Map() };

  constructor({ maxActions, maxPages }) {
    this.actions = new RowSlots(maxActions);
    this.pages = new RowSlots(maxPages);
  }

  add(event) {
    const action = this.actions.place(event.action);
    const page = this.pages.place(event.page);
    const rows = {
      byAction: { action, overflow: action === OVERFLOW },
      byPage: { page, overflow: page === OVERFLOW },
      byActionPage: { action, page, overflow: action === OVERFLOW || page === OVERFLOW },
      ...(event.format !== null && { byFormat: { format: event.format } }), // Exposure events only.
      byReader: { reader: event.reader ?? UNREPORTED },
      byStage: { stage: event.stage },
    };
    addToActionBucket(this.totals, event);
    for (const [table, row] of Object.entries(rows)) {
      const buckets = this.#tables[table];
      const key = Object.values(row).join(" "); // Unambiguous: no field can contain a space.
      if (!buckets.has(key)) buckets.set(key, { row, bucket: newActionBucket() });
      addToActionBucket(buckets.get(key).bucket, event);
    }
  }

  /** The sorted rows of one table. */
  rows(table) {
    return [...this.#tables[table].values()].map(({ row, bucket }) => ({ ...row, ...actionBucketMetrics(bucket) })).sort(compareActionRows);
  }
}

/**
 * Accumulates events from one environment, or from "all". Reader events
 * (marque.response.v1), agent observations (marque.agent_observation.v1) and
 * action events (marque.action.v1) are summarized apart. In each, the first
 * maxPages distinct pages (and maxRegions regions, maxReasons reasons or
 * maxActions actions) seen get their own row; later ones are folded into an
 * overflow count and their names dropped.
 */
export function createReportAggregator({
  environment = DEFAULT_ENVIRONMENT,
  maxPages = DEFAULT_LIMITS.maxPages,
  maxActions = DEFAULT_LIMITS.maxActions,
  maxReasons = DEFAULT_LIMITS.maxReasons,
  maxRegions = DEFAULT_LIMITS.maxRegions,
} = {}) {
  if (!REPORT_ENVIRONMENTS.includes(environment)) throw new TypeError("unknown environment");
  const limits = { maxPages, maxReasons, maxRegions };
  const readers = new Summary(limits, readerRows);
  const observations = new Summary(limits, observationRows);
  const actions = new ActionSummary({ maxActions, maxPages });
  const environments = Object.fromEntries(EVENT_ENVIRONMENTS.map(name => [name, 0]));
  let excludedByEnvironment = 0;
  // Counted events only. The contract fixes ts to YYYY-MM-DDTHH:MM:SSZ, so text order is time order.
  let firstTs = null;
  let lastTs = null;

  /** Count an event that already satisfies the contract. */
  const accept = event => {
    if (!isReportable(event)) return false;
    environments[event.environment]++;
    if (environment !== "all" && event.environment !== environment) {
      excludedByEnvironment++;
      return true;
    }
    if (firstTs === null || event.ts < firstTs) firstTs = event.ts;
    if (lastTs === null || event.ts > lastTs) lastTs = event.ts;
    if (event.schema === ACTION_EVENT_SCHEMA) actions.add(event);
    else (event.schema === AGENT_OBSERVATION_SCHEMA ? observations : readers).add(event);
    return true;
  };

  return {
    /** True if the event is valid, counted or excluded; false (and no state change) if not. */
    add(event) {
      const copy = canonicalizeAnalyticsEvent(event); // Counts what was checked, whatever a getter returns next.
      return copy !== null && accept(copy);
    },

    /** add() for one line of JSON. */
    addLine(line) {
      const event = parseAnalyticsEventLine(line);
      return event !== null && accept(event);
    },

    finalize({ invalidLines = 0, ...inputStats } = {}) {
      const validEvents = Object.values(environments).reduce((sum, n) => sum + n, 0);
      const totals = bucketMetrics(readers.totals);
      const observed = observationMetrics(observations.totals);
      const readerSignals = readers.totals.prefersMarkdown;
      const agentEnrichedReaderEvents = readerSignals.requested + readerSignals.notRequested;
      const readerTable = table => readers.rows(table, bucketMetrics);
      const observationTable = table => observations.rows(table, observationMetrics);
      const actionEvents = actions.totals.events; // At 0 the report has no action keys at all.
      return {
        tool: TOOL,
        schemaVersion: SCHEMA_VERSION,
        eventSchema: EVENT_SCHEMA,
        environment,
        scope: "recognized_assistant_get_on_configured_page",
        compactShareFormula: "compact / (compact + original)",
        latencyPercentileMethod: "clickhouse_quantile_exact",
        input: {
          ...inputStats,
          invalidLines,
          // Every kind of event.
          validEvents,
          countedEvents: validEvents - excludedByEnvironment,
          // Counted events by kind.
          readerEvents: totals.requests,
          agentObservationEvents: observed.requests,
          // Counted reader events with `agent`, then without and with `metrics`.
          agentEnrichedReaderEvents,
          baseV1Events: totals.requests - readers.totals.metricsEvents,
          extendedV1Events: readers.totals.metricsEvents,
          agentObservationMetricsEvents: observations.totals.metricsEvents,
          // Which measurements those `metrics` have, for reader events and then for observations.
          metricsCoverage: metricsCoverage(readers.totals),
          agentObservationMetricsCoverage: metricsCoverage(observations.totals),
          excludedByEnvironment,
          environments: { ...environments },
          pagesTruncated: readers.pages.overflowEvents > 0,
          overflowPageEvents: readers.pages.overflowEvents,
          regionsTruncated: readers.regions.overflowEvents > 0,
          overflowRegionEvents: readers.regions.overflowEvents,
          agentObservationPagesTruncated: observations.pages.overflowEvents > 0,
          agentObservationOverflowPageEvents: observations.pages.overflowEvents,
          agentObservationRegionsTruncated: observations.regions.overflowEvents > 0,
          agentObservationOverflowRegionEvents: observations.regions.overflowEvents,
          ...(actionEvents > 0 && {
            actionEvents,
            actionsTruncated: actions.actions.overflowEvents > 0,
            overflowActionEvents: actions.actions.overflowEvents,
            actionPagesTruncated: actions.pages.overflowEvents > 0,
            actionOverflowPageEvents: actions.pages.overflowEvents,
          }),
        },
        timeSpan: firstTs === null ? null : { first: firstTs, last: lastTs },
        // Reader events only, here and in the tables up to readerAgentSignals.
        totals,
        byPage: readerTable("byPage"),
        byFamily: readerTable("byFamily"),
        byPageFamily: readerTable("byPageFamily"),
        byFormat: readerTable("byFormat"),
        byRegion: readerTable("byRegion"),
        byScopeFormatRegion: readerTable("byScopeFormatRegion"),
        readerAgentSignals: {
          events: agentEnrichedReaderEvents,
          prefersMarkdown: { ...readerSignals },
          verifications: { ...readers.totals.verifications },
        },
        agentObservations: {
          schema: AGENT_OBSERVATION_SCHEMA,
          totals: { ...observed, verifications: { ...observations.totals.verifications } },
          byAgent: observationTable("byAgent"),
          byKind: observationTable("byKind"),
          byVerification: observationTable("byVerification"),
          byPage: observationTable("byPage"),
          byPageAgent: observationTable("byPageAgent"),
          byFormat: observationTable("byFormat"),
          byRegion: observationTable("byRegion"),
        },
        ...(actionEvents > 0 && {
          actions: {
            schema: ACTION_EVENT_SCHEMA,
            totals: actionBucketMetrics(actions.totals),
            byAction: actions.rows("byAction"),
            byPage: actions.rows("byPage"),
            byActionPage: actions.rows("byActionPage"),
            byFormat: actions.rows("byFormat"),
            byReader: actions.rows("byReader"),
            byStage: actions.rows("byStage"),
          },
        }),
      };
    },
  };
}

/** Stream JSONL events into a finalized report. */
export async function aggregateStream(readable, { environment, limits } = {}) {
  const { maxPages, maxActions, maxReasons, maxRegions, ...bounds } = { ...DEFAULT_LIMITS, ...limits };
  const aggregator = createReportAggregator({ environment, maxPages, maxActions, maxReasons, maxRegions });
  let rejected = 0;
  const stats = await streamBoundedLines(readable, bounds, text => {
    if (!aggregator.addLine(text)) rejected++;
  });
  return aggregator.finalize({ ...stats, invalidLines: stats.invalidLines + rejected });
}

// ---------------------------------------------------------------------------
// Output

export function formatReportJson(report) {
  return formatJson(report); // Sanitizes every string.
}

const fmtInt = n => n.toLocaleString("en-US");
const fmtShare = share => (share === null ? "n/a" : `${(share * 100).toFixed(2)}%`);
const fmtBytes = b => (b.measured > 0 ? `${fmtInt(b.before)} -> ${fmtInt(b.after)}` : "n/a");
const fmtSaved = b => (b.percentSaved === null ? "" : ` (${b.percentSaved}% saved)`);
const fmtMs = ms => (ms === null ? "n/a" : ms.toFixed(2));
const fmtLatency = (ms, us) => (us === null ? "n/a" : `${fmtMs(ms)} ms (${fmtInt(us)} us)`);

/** The two most frequent non-compact reasons; "+n more" counts the other events. */
function topReasons(row) {
  const counts = new Map();
  for (const [reason, n] of Object.values(row.reasons).flatMap(Object.entries)) counts.set(reason, (counts.get(reason) ?? 0) + n);
  const top = [...counts].sort(byCount).slice(0, 2);
  const more = row.original + row.errors - top.reduce((sum, [, n]) => sum + n, 0);
  const parts = top.map(([reason, n]) => `${reason} ${fmtInt(n)}`);
  if (more > 0) parts.push(`+${fmtInt(more)} more`);
  return parts.join(", ") || "-";
}

const COLUMNS = [
  { name: "page", get: r => r.page, left: true },
  { name: "family", get: r => r.family, left: true },
  { name: "kind", get: r => r.kind, left: true },
  { name: "verification", get: r => r.verification, left: true },
  { name: "prefers md", get: r => fmtInt(r.prefersMarkdown.requested) },
  { name: "compact", get: r => fmtInt(r.compact) },
  { name: "original", get: r => fmtInt(r.original) },
  { name: "errors", get: r => fmtInt(r.errors) },
  { name: "share", get: r => fmtShare(r.compactShare) },
  { name: "decoded bytes", get: r => fmtBytes(r.bytes) },
  { name: "top reasons", get: topReasons, left: true },
];

const pickColumns = (...names) => COLUMNS.filter(c => names.includes(c.name));

const FAMILY_COLUMNS = pickColumns("family", "compact", "original", "errors", "share");

const PAGE_FAMILY_COLUMNS = pickColumns("page", "family", "compact", "original", "errors", "share", "decoded bytes", "top reasons");

const OBSERVED_AGENT_COLUMNS = pickColumns("family", "kind", "verification", "prefers md", "compact", "original", "errors");

const OBSERVED_PAGE_COLUMNS = pickColumns("page", "compact", "original", "errors", "decoded bytes", "top reasons");

const LATENCY_COLUMNS = [
  { name: "timed", get: r => fmtInt(r.latency.measured) },
  { name: "p50 ms", get: r => fmtMs(r.latency.p50Ms) },
  { name: "p95 ms", get: r => fmtMs(r.latency.p95Ms) },
];

// No share per format: most originals report none, so it would look too high.
const FORMAT_ONLY_COLUMNS = [
  { name: "format", get: r => r.format, left: true },
  ...pickColumns("compact", "original", "errors", "decoded bytes"),
];

const FORMAT_COLUMNS = [...FORMAT_ONLY_COLUMNS, ...LATENCY_COLUMNS];

const REGION_COLUMNS = [
  { name: "region", get: r => r.region, left: true },
  ...pickColumns("compact", "original", "errors", "share"),
  ...LATENCY_COLUMNS,
];

const ACTION_COUNT_COLUMNS = [
  { name: "events", get: r => fmtInt(r.events) },
  ...ACTION_EVENT_STAGES.map(stage => ({ name: stage, get: r => fmtInt(r.stages[stage]) })),
];

const ACTION_OUTCOMES_COLUMN = {
  name: "outcomes",
  get: r => fmtCounts(nonZero(r.outcomes)) || "-",
  left: true,
};

const actionColumns = (...names) => [
  ...names.map(name => ({ name, get: r => r[name], left: true })),
  ...ACTION_COUNT_COLUMNS,
  ACTION_OUTCOMES_COLUMN,
];

// Every event in a format row is an exposure, so the other stages have no columns.
const EXPOSURE_FORMAT_COLUMNS = [
  { name: "format", get: r => r.format, left: true },
  { name: "exposures", get: r => fmtInt(r.events) },
  { name: "readers", get: r => fmtActionReaders(nonZero(r.readers)) || "-", left: true },
];

const ACTION_READER_COLUMNS = [
  { name: "reader", get: r => (r.reader === UNREPORTED ? `(${UNKNOWN_READER})` : r.reader), left: true },
  ...ACTION_COUNT_COLUMNS,
];

function table(title, rows, columns) {
  if (rows.length === 0) return [];
  const cells = [columns.map(c => c.name), ...rows.map(r => columns.map(c => sanitize(c.get(r))))];
  const widths = columns.map((_, i) => cells.reduce((max, row) => Math.max(max, row[i].length), 0));
  const pad = (cell, i) => (columns[i].left ? cell.padEnd(widths[i]) : cell.padStart(widths[i]));
  return ["", title, ...cells.map(row => `  ${row.map(pad).join("  ")}`.trimEnd())];
}

const summaryLine = (label, text) => `  ${label.padEnd(15)}  ${text}`;

/** "name 1, other 2" for an object of counts. */
const fmtCounts = counts => Object.entries(counts).map(([name, n]) => `${name} ${fmtInt(n)}`).join(", ");
const nonZero = counts => Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));

const UNKNOWN_READER = "unknown/unreported"; // How the text names an action event's null reader.
const fmtActionReaders = readers =>
  fmtCounts(Object.fromEntries(Object.entries(readers).map(([name, n]) => [name === UNREPORTED_COUNT ? UNKNOWN_READER : name, n])));

const fmtPrefersMarkdown = ({ requested, notRequested }) => `requested ${fmtInt(requested)}, not requested ${fmtInt(notRequested)}`;

const formatsLine = ({ formats }) => summaryLine("formats", fmtCounts(formats));

/** The summary lines for the timings and sizes in `metrics`, for a log that has any. */
function servingMetricLines({ latency, estimatedCompressedBytes: { unmeasured, ...codecs } }) {
  const estimates = Object.entries(codecs)
    .filter(([, sum]) => sum.measured > 0)
    .map(([codec, sum]) => `${codec} ${fmtBytes(sum)}${fmtSaved(sum)}, ${fmtInt(sum.measured)} estimated`);
  return [
    summaryLine("latency", `p50 ${fmtLatency(latency.p50Ms, latency.p50Us)}, p95 ${fmtLatency(latency.p95Ms, latency.p95Us)}, ` +
      `${fmtInt(latency.measured)} measured (${fmtInt(latency.zeroUsSamples)} at 0 us), ${fmtInt(latency.unmeasured)} unmeasured`),
    summaryLine("est. compressed", [...(estimates.length ? estimates : ["n/a"]), `${fmtInt(unmeasured)} unestimated`].join("; ")),
  ];
}

/** Whether any event has a measurement besides its format. */
const hasServingMetrics = c => c.latencyMeasured > 0 || c.regionReported > 0 || c.compressedEstimated > 0;

function coverageLine(coverage, events) {
  const { eventsWithMetrics, formatReported, latencyMeasured, regionReported, compressedEstimated } = coverage;
  const of = n => `${fmtInt(n)}/${fmtInt(events)}`;
  return summaryLine("metrics coverage", hasServingMetrics(coverage)
    ? `${of(eventsWithMetrics)} with metrics, ${of(latencyMeasured)} timed, ${of(regionReported)} with region, ${of(compressedEstimated)} compressed`
    : `format only (${of(formatReported)} with format, 0 timed, 0 with region, 0 compressed)`);
}

const SERVING_METRIC_NOTES = [
  "Latency: handler processing time of measured events, without TTFB or delivery. p50 and p95 are",
  "exact order statistics, not interpolated: the median of an even count is the upper middle value.",
  "Est. compressed: sizes modeled at build time, per codec, not observed wire bytes.",
];

function truncationLines(pageEvents, regionEvents) {
  const lines = [];
  if (pageEvents > 0) lines.push(summaryLine("pages", `truncated: ${fmtInt(pageEvents)} events on further pages are grouped as ${OVERFLOW}`));
  if (regionEvents > 0) {
    lines.push(summaryLine("regions", `truncated: ${fmtInt(regionEvents)} events in further regions are grouped as ${OVERFLOW}`));
  }
  return lines;
}

const resultLines = (totals, report) => [
  summaryLine("compact", fmtInt(totals.compact)),
  summaryLine("original", fmtInt(totals.original)),
  summaryLine("errors", `${fmtInt(totals.errors)} (separate, not in share)`),
  summaryLine("share", `${fmtShare(totals.compactShare)} = ${report.compactShareFormula}`),
];

const decodedBytesLine = ({ bytes }) =>
  summaryLine("decoded bytes", `${fmtBytes(bytes)}${fmtSaved(bytes)}, ${fmtInt(bytes.measured)} measured, ${fmtInt(bytes.unmeasured)} unmeasured`);

/** Every non-compact reason by result, or nothing when there are none. */
function reasonSection(title, { reasons, overflowReasons }) {
  const lines = Object.entries(reasons).flatMap(([result, counts]) => {
    const parts = Object.entries(counts).map(([reason, n]) => `${reason} ${fmtInt(n)}`);
    const more = overflowReasons[result];
    if (more > 0) parts.push(`(other reasons) ${fmtInt(more)}`);
    return parts.length ? [`  ${result.padEnd(10)}  ${parts.join(", ")}`] : [];
  });
  return lines.length ? ["", title, ...lines] : [];
}

/**
 * How much of the reader metrics to print. `formats`: the formats line, `byFormat`:
 * the format table, `serving`: timings, sizes and regions, `showCoverage`: their coverage.
 */
function readerMetricsView({ input: { metricsCoverage: coverage }, readerAgentSignals: signals }) {
  const extended = coverage.eventsWithMetrics > 0;
  // In a log with `agent`, `metrics` that hold a format at most say nothing the formats do not.
  // Without `agent`, an adapter asked for serving metrics, so missing ones are shown as such.
  const formatOnly = extended && signals.events > 0 && !hasServingMetrics(coverage);
  // Events without `metrics`, and compact ones without sizes, already show in the "unmeasured"
  // and "unestimated" counts. What those do not explain is `metrics` without a time or region.
  const partial = signals.events > 0 && Math.min(coverage.latencyMeasured, coverage.regionReported) < coverage.eventsWithMetrics;
  return {
    formats: extended || signals.events > 0, // Events with `agent` report a format without `metrics`.
    byFormat: extended,
    serving: extended && !formatOnly,
    showCoverage: formatOnly || partial,
  };
}

/** The section for agent observations, for a log that has any. `notesPrinted`: the reader section has the metric notes. */
function observationSection(report, notesPrinted) {
  const { input, agentObservations: { totals, byAgent, byPage } } = report;
  const coverage = input.agentObservationMetricsCoverage;
  const measured = coverage.latencyMeasured > 0 || coverage.compressedEstimated > 0;
  const partial = coverage.eventsWithMetrics > 0 &&
    Math.min(coverage.latencyMeasured, coverage.regionReported, coverage.compressedEstimated) < totals.requests;
  return [
    "",
    `Agent observations (${AGENT_OBSERVATION_SCHEMA}, separate from historical reader totals)`,
    summaryLine("observed", fmtInt(totals.requests)),
    ...truncationLines(input.agentObservationOverflowPageEvents, input.agentObservationOverflowRegionEvents),
    ...resultLines(totals, report),
    summaryLine("prefers md", fmtPrefersMarkdown(totals.prefersMarkdown)),
    summaryLine("verification", fmtCounts(totals.verifications)),
    formatsLine(totals),
    decodedBytesLine(totals),
    ...(partial ? [coverageLine(coverage, totals.requests)] : []),
    ...(measured ? servingMetricLines(totals) : []),
    ...table("Observed by agent", byAgent, OBSERVED_AGENT_COLUMNS),
    ...table("Observed by page", byPage, OBSERVED_PAGE_COLUMNS),
    ...reasonSection("Observed reasons", totals),
    "",
    "Agent observations are other agents and Markdown requests, never part of the historical reader totals.",
    "Verification: verified is an identity confirmed by host, IP range or signature; claimed is only a",
    "User-Agent or similar hint that anyone can send; unknown is a client that was not identified.",
    "Prefers md: requests whose Accept header prefers Markdown, whatever was served.",
    ...(measured && !notesPrinted ? SERVING_METRIC_NOTES : []),
  ];
}

const actionSummaryLine = (label, text) => `  ${label.padEnd(16)}  ${text}`;

/** The section for action events, for a log that has any. */
function actionSection({ input, actions: { totals, byAction, byPage, byActionPage, byFormat, byReader } }) {
  const truncated = (label, events, where) =>
    events > 0 ? [actionSummaryLine(label, `truncated: ${fmtInt(events)} events ${where} are grouped as ${OVERFLOW}`)] : [];
  return [
    "",
    `Action events (${ACTION_EVENT_SCHEMA}, separate from reader totals)`,
    actionSummaryLine("events", fmtInt(totals.events)),
    ...truncated("actions", input.overflowActionEvents, "for further actions"),
    ...truncated("pages", input.actionOverflowPageEvents, "on further pages"),
    actionSummaryLine("stages", fmtCounts(totals.stages)),
    actionSummaryLine("outcomes", fmtCounts(totals.outcomes)),
    actionSummaryLine("exposure formats", fmtCounts(totals.formats)),
    actionSummaryLine("readers", fmtActionReaders(totals.readers)),
    ...table("By action", byAction, actionColumns("action")),
    ...table("By page", byPage, actionColumns("page")),
    ...table("By action and page", byActionPage, actionColumns("action", "page")),
    ...table("Exposure formats", byFormat, EXPOSURE_FORMAT_COLUMNS),
    ...table("By reader", byReader, ACTION_READER_COLUMNS),
    "",
    "Action events are independent opt-in counts per stage, never part of reader totals.",
    "No conversion ratios, attribution or user/session joining is derived from these counts.",
    "Format is recorded on exposure events only; outcome is recorded on outcome events only.",
    `Reader is optional: ${UNKNOWN_READER} counts events with no identified reader.`,
  ];
}

/** Human-readable plain-text summary. */
export function formatReportHuman(report) {
  const { input, timeSpan, totals, readerAgentSignals: signals } = report;
  const { formats, byFormat, serving, showCoverage } = readerMetricsView(report);
  const observed = input.agentObservationEvents > 0;
  const hasActions = (input.actionEvents ?? 0) > 0 && report.actions != null;
  const actionsOnly = hasActions && input.readerEvents === 0 && !observed;
  const excluded = EVENT_ENVIRONMENTS.filter(name => name !== report.environment).join(", ");
  const lines = [
    `${TOOL} (environment: ${report.environment})`,
    summaryLine("input", `${fmtInt(input.lines)} lines: ${fmtInt(input.countedEvents)} counted, ` +
      (input.excludedByEnvironment > 0 ? `${fmtInt(input.excludedByEnvironment)} excluded (environment: ${excluded}), ` : "") +
      `${fmtInt(input.invalidLines)} invalid (${fmtInt(input.oversizedLines)} oversized)`),
  ];
  if (observed || hasActions) {
    const kinds = [
      `${fmtInt(input.readerEvents)} reader events`,
      ...(observed ? [`${fmtInt(input.agentObservationEvents)} agent observations`] : []),
      ...(hasActions ? [`${fmtInt(input.actionEvents)} action events`] : []),
    ];
    lines.push(summaryLine("counted", `${kinds.join(", ")}${actionsOnly ? "" : " (summarized separately below)"}`));
  }
  if (timeSpan !== null) {
    const { first, last } = timeSpan;
    lines.push(summaryLine("timestamps", first === last ? first : `${first} .. ${last}`));
  }
  if (input.truncated) lines.push(summaryLine("truncated", `yes (${sanitize(input.truncatedReason)}): later input was not read`));
  // Without reader events or observations, the reader section would be zeros and notes about them.
  if (actionsOnly) return `${[...lines, ...actionSection(report)].join("\n")}\n`;
  lines.push(
    ...truncationLines(input.overflowPageEvents, input.overflowRegionEvents),
    ...resultLines(totals, report),
    decodedBytesLine(totals),
    ...(formats ? [formatsLine(totals)] : []),
    ...(showCoverage ? [coverageLine(input.metricsCoverage, input.readerEvents)] : []),
    ...(serving ? servingMetricLines(totals) : []),
  );
  if (signals.events > 0) {
    lines.push(summaryLine("reader signals", `${fmtInt(signals.events)} events; prefers Markdown: ` +
      `${fmtPrefersMarkdown(signals.prefersMarkdown)}; verification: ${fmtCounts(signals.verifications)}`));
  }
  lines.push(
    ...table("By family", report.byFamily, FAMILY_COLUMNS), // One row per READER_FAMILIES entry at most.
    ...(byFormat ? table("By format", report.byFormat, serving ? FORMAT_COLUMNS : FORMAT_ONLY_COLUMNS) : []),
    ...(serving ? table("By region", report.byRegion, REGION_COLUMNS) : []),
    ...table("By page and family", report.byPageFamily, PAGE_FAMILY_COLUMNS),
    ...reasonSection("Reasons", totals),
    "",
    `Scope${hasActions ? " (reader totals above)" : ""}: recognized assistant GETs on configured pages only, not site-wide analytics.`,
    "The assistant family comes from the User-Agent, an unverified hint.",
    "Decoded bytes: UTF-8 size of the original HTML -> what was served (HTML or Markdown), not wire bytes.",
    ...(serving ? SERVING_METRIC_NOTES : []),
    ...(observed ? observationSection(report, serving) : []),
    ...(hasActions ? actionSection(report) : []),
  );
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// CLI

/** An expected failure whose code and message are fixed strings, safe to print. */
class ReportError extends Error {
  constructor(code, message, exitCode = REPORT_EXIT_CODES.error) {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
  }
}

const usageError = message => new ReportError("usage", message, REPORT_EXIT_CODES.usage);

/** Parse argv after "report". Messages never repeat the offending argument. */
export function parseReportArgs(argv) {
  const opts = { file: null, json: false, environment: DEFAULT_ENVIRONMENT, help: false };
  const setEnvironment = value => {
    if (!REPORT_ENVIRONMENTS.includes(value)) throw usageError(`--environment must be one of: ${REPORT_ENVIRONMENTS.join(", ")}`);
    opts.environment = value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--environment") setEnvironment(argv[++i]);
    else if (arg.startsWith("--environment=")) setEnvironment(arg.slice("--environment=".length));
    else if (arg.startsWith("-") && arg !== "-") throw usageError("unknown option (supported: --json, --environment, --help)");
    else if (arg === "") throw usageError("file must not be empty");
    else if (opts.file !== null) throw usageError("expected at most one file");
    else opts.file = arg;
  }
  return opts;
}

const notRegular = () => new ReportError("file_not_regular", "input is not a regular file");

function fileError(err) {
  if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return new ReportError("file_not_found", "input file not found");
  if (err?.code === "EACCES" || err?.code === "EPERM") return new ReportError("file_access_denied", "input file is not readable");
  if (err?.code === "EISDIR" || err?.code === "ENXIO" || err?.code === "EOPNOTSUPP") return notRegular();
  return new ReportError("file_read_error", "could not read input file");
}

async function openRegularFile(path) {
  let handle;
  try {
    // O_NONBLOCK: opening a FIFO must be refused below, not wait for a writer.
    handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!(await handle.stat()).isFile()) throw notRegular();
    return handle;
  } catch (err) {
    await handle?.close().catch(() => {});
    throw err instanceof ReportError ? err : fileError(err);
  }
}

async function* readChunks(handle) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
  }
}

async function buildReport({ file, environment }, stdin, limits) {
  const handle = file === null || file === "-" ? null : await openRegularFile(file);
  try {
    return await aggregateStream(handle ? readChunks(handle) : (stdin ?? process.stdin), { environment, limits });
  } catch {
    throw handle
      ? new ReportError("file_read_error", "could not read input file")
      : new ReportError("stdin_read_error", "could not read stdin");
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * CLI entry usable in-process. argv excludes the "report" command itself.
 * @param {string[]} argv
 * @param {{ stdin?: AsyncIterable<Uint8Array | string>, stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown } }} [io]
 * @param {{ limits?: Partial<typeof DEFAULT_LIMITS> }} [options]
 * @returns {Promise<number>} exit code
 */
export async function runReport(argv, io = {}, options = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  try {
    const opts = parseReportArgs(argv);
    if (opts.help) {
      stdout.write(REPORT_HELP);
      return REPORT_EXIT_CODES.ok;
    }
    const report = await buildReport(opts, io.stdin, options.limits);
    stdout.write(opts.json ? formatReportJson(report) : formatReportHuman(report));
    return REPORT_EXIT_CODES.ok;
  } catch (err) {
    const { code, message, exitCode } = err instanceof ReportError ? err : new ReportError("internal_error", "internal error");
    if (argv.includes("--json")) {
      stdout.write(formatReportJson({ tool: TOOL, schemaVersion: SCHEMA_VERSION, exitCode, error: { code, message } }));
    } else {
      const hint = code === "usage" ? "Run `marque report --help` for usage.\n" : "";
      stderr.write(`${TOOL}: ${code === "usage" ? "usage error" : code}: ${message}\n${hint}`);
    }
    return exitCode;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await runReport(process.argv.slice(2));
