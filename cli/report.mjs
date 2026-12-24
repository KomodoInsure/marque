#!/usr/bin/env node
// `marque report`: summarize one local marque.response.v1 JSONL log (stdin or a
// file). The event contract and its validation live in analytics/schema.mjs.
//
// Bounded by construction: input is streamed, each line, the total input, the
// number of pages, regions and reason codes are capped, and every cap that is
// hit is reported. Input is untrusted: an event is either fully valid or
// counted as invalid, and rejected values are never stored or echoed.
import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  EVENT_COMPRESSIONS, EVENT_ENVIRONMENTS, EVENT_FORMATS, EVENT_METRICS_SCHEMA, EVENT_SCHEMA, READER_FAMILIES,
  canonicalizeEvent, parseEventLine,
} from "../analytics/schema.mjs";
import { formatJson, sanitize } from "./format.mjs";

export const DEFAULT_LIMITS = Object.freeze({
  maxLineBytes: 8_192,
  maxLines: 1_000_000,
  maxBytes: 256 * 1024 * 1024,
  maxPages: 200,
  maxReasons: 32,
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

Exit codes:
  0 ok   4 error   5 usage
`;

const TOOL = "marque report";
const SCHEMA_VERSION = 1;
// Row names that cannot collide: no valid page ID, format or region starts with "(".
const OVERFLOW = "(other)";
const UNREPORTED = "(unreported)";
const UNREPORTED_COUNT = "unreported"; // The key in `formats`, next to EVENT_FORMATS.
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

/** The byte cap on top of the event contract, for an event that satisfies it. */
const isReportable = ({ htmlBytesBefore, htmlBytesAfter, metrics }) =>
  [htmlBytesBefore, htmlBytesAfter, metrics?.compressedBytesBefore, metrics?.compressedBytesAfter]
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
  };
}

function addToBucket(bucket, { result, reason, htmlBytesBefore, htmlBytesAfter, metrics }, maxReasons) {
  bucket[result]++;
  if (result !== "compact") {
    const reasons = bucket.reasons[result];
    if (reasons.has(reason) || reasons.size < maxReasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    else bucket.overflowReasons[result]++;
  }
  // The contract already forces null byte counts on errors.
  if (htmlBytesBefore !== null && htmlBytesAfter !== null) addBytes(bucket.bytes, htmlBytesBefore, htmlBytesAfter);
  bucket.formats[metrics?.format ?? UNREPORTED_COUNT]++;
  if (metrics === undefined) return;
  if (metrics.processingUs !== null) bucket.processingUs.push(metrics.processingUs);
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

const ROW_NAMES = ["page", "family", "adapter", "result", "format", "region"];

/** Overflow rows last, then most requests first, then by name. */
function compareRows(a, b) {
  const order = Number(a.overflow ?? false) - Number(b.overflow ?? false) || b.requests - a.requests;
  return ROW_NAMES.reduce((sofar, key) => sofar || compareText(a[key] ?? "", b[key] ?? ""), order);
}

/** The bucket for `key`, created on first use. */
function bucketFor(map, key) {
  if (!map.has(key)) map.set(key, newBucket());
  return map.get(key);
}

/**
 * Accumulates marque.response.v1 events from one environment, or from "all".
 * The first maxPages distinct pages (and maxRegions regions, maxReasons reasons)
 * seen get their own row; later ones are folded into an overflow count and their
 * names dropped.
 */
export function createReportAggregator({
  environment = DEFAULT_ENVIRONMENT,
  maxPages = DEFAULT_LIMITS.maxPages,
  maxReasons = DEFAULT_LIMITS.maxReasons,
  maxRegions = DEFAULT_LIMITS.maxRegions,
} = {}) {
  if (!REPORT_ENVIRONMENTS.includes(environment)) throw new TypeError("unknown environment");
  const totals = newBucket();
  const pages = new Map(); // page -> { bucket, families: Map<family, bucket> }
  const familyBuckets = new Map();
  const formatBuckets = new Map();
  const regionBuckets = new Map();
  const scopes = new Map(); // JSON key -> { row, bucket }. Bounded: all but the region are closed enums.
  const regionNames = new Set(); // Regions with a row of their own.
  const newPage = () => ({ bucket: newBucket(), families: new Map() });
  const overflow = newPage();
  const environments = Object.fromEntries(EVENT_ENVIRONMENTS.map(name => [name, 0]));
  let excludedByEnvironment = 0;
  let overflowPageEvents = 0;
  let overflowRegionEvents = 0;
  let extendedV1Events = 0;
  // Counted events only. The contract fixes ts to YYYY-MM-DDTHH:MM:SSZ, so text order is time order.
  let firstTs = null;
  let lastTs = null;

  /** The row for an event's region. An event without one takes no region slot. */
  const regionRow = region => {
    if (region === UNREPORTED || regionNames.has(region)) return region;
    if (regionNames.size >= maxRegions) {
      overflowRegionEvents++;
      return OVERFLOW;
    }
    regionNames.add(region);
    return region;
  };

  const scopeBucket = row => {
    const key = JSON.stringify(Object.values(row));
    if (!scopes.has(key)) scopes.set(key, { row, bucket: newBucket() });
    return scopes.get(key).bucket;
  };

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
    let page = pages.get(event.page);
    if (!page && pages.size < maxPages) {
      page = newPage();
      pages.set(event.page, page);
    }
    if (!page) {
      page = overflow;
      overflowPageEvents++;
    }
    if (event.metrics) extendedV1Events++;
    const { adapter, result, reader } = event;
    const format = event.metrics?.format ?? UNREPORTED;
    const region = regionRow(event.metrics?.region ?? UNREPORTED);
    const buckets = [
      totals,
      page.bucket,
      bucketFor(page.families, reader),
      bucketFor(familyBuckets, reader),
      bucketFor(formatBuckets, format),
      bucketFor(regionBuckets, region),
      scopeBucket({ adapter, result, format, region }),
    ];
    for (const bucket of buckets) addToBucket(bucket, event, maxReasons);
    return true;
  };

  return {
    /** True if the event is valid, counted or excluded; false (and no state change) if not. */
    add(event) {
      const copy = canonicalizeEvent(event); // Counts what was checked, whatever a getter returns next.
      return copy !== null && accept(copy);
    },

    /** add() for one line of JSON. */
    addLine(line) {
      const event = parseEventLine(line);
      return event !== null && accept(event);
    },

    finalize({ invalidLines = 0, ...inputStats } = {}) {
      const pageRows = [...pages].map(([page, entry]) => ({ page, overflow: false, entry }));
      if (overflowPageEvents > 0) pageRows.push({ page: OVERFLOW, overflow: true, entry: overflow });
      const validEvents = Object.values(environments).reduce((sum, n) => sum + n, 0);
      const countedEvents = validEvents - excludedByEnvironment;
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
          validEvents,
          countedEvents,
          // Counted events without and with `metrics`.
          baseV1Events: countedEvents - extendedV1Events,
          extendedV1Events,
          excludedByEnvironment,
          environments: { ...environments },
          pagesTruncated: overflowPageEvents > 0,
          overflowPageEvents,
          regionsTruncated: overflowRegionEvents > 0,
          overflowRegionEvents,
        },
        timeSpan: firstTs === null ? null : { first: firstTs, last: lastTs },
        totals: bucketMetrics(totals),
        byPage: pageRows.map(({ page, overflow, entry }) => ({ page, overflow, ...bucketMetrics(entry.bucket) })).sort(compareRows),
        byFamily: [...familyBuckets].map(([family, b]) => ({ family, ...bucketMetrics(b) })).sort(compareRows),
        byPageFamily: pageRows
          .flatMap(({ page, overflow, entry }) =>
            [...entry.families].map(([family, b]) => ({ page, overflow, family, ...bucketMetrics(b) })),
          )
          .sort(compareRows),
        byFormat: [...formatBuckets].map(([format, b]) => ({ format, ...bucketMetrics(b) })).sort(compareRows),
        byRegion: [...regionBuckets]
          .map(([region, b]) => ({ region, overflow: region === OVERFLOW, ...bucketMetrics(b) }))
          .sort(compareRows),
        byScopeFormatRegion: [...scopes.values()]
          .map(({ row, bucket }) => ({ ...row, overflow: row.region === OVERFLOW, ...bucketMetrics(bucket) }))
          .sort(compareRows),
      };
    },
  };
}

/** Stream marque.response.v1 JSONL into a finalized report. */
export async function aggregateStream(readable, { environment, limits } = {}) {
  const { maxPages, maxReasons, maxRegions, ...bounds } = { ...DEFAULT_LIMITS, ...limits };
  const aggregator = createReportAggregator({ environment, maxPages, maxReasons, maxRegions });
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
  { name: "compact", get: r => fmtInt(r.compact) },
  { name: "original", get: r => fmtInt(r.original) },
  { name: "errors", get: r => fmtInt(r.errors) },
  { name: "share", get: r => fmtShare(r.compactShare) },
  { name: "decoded bytes", get: r => fmtBytes(r.bytes) },
  { name: "top reasons", get: topReasons, left: true },
];

const pickColumns = (...names) => COLUMNS.filter(c => names.includes(c.name));

const FAMILY_COLUMNS = pickColumns("family", "compact", "original", "errors", "share");

const LATENCY_COLUMNS = [
  { name: "timed", get: r => fmtInt(r.latency.measured) },
  { name: "p50 ms", get: r => fmtMs(r.latency.p50Ms) },
  { name: "p95 ms", get: r => fmtMs(r.latency.p95Ms) },
];

// No share per format: most originals report none, so it would look too high.
const FORMAT_COLUMNS = [
  { name: "format", get: r => r.format, left: true },
  ...pickColumns("compact", "original", "errors", "decoded bytes"),
  ...LATENCY_COLUMNS,
];

const REGION_COLUMNS = [
  { name: "region", get: r => r.region, left: true },
  ...pickColumns("compact", "original", "errors", "share"),
  ...LATENCY_COLUMNS,
];

function table(title, rows, columns) {
  if (rows.length === 0) return [];
  const cells = [columns.map(c => c.name), ...rows.map(r => columns.map(c => sanitize(c.get(r))))];
  const widths = columns.map((_, i) => cells.reduce((max, row) => Math.max(max, row[i].length), 0));
  const pad = (cell, i) => (columns[i].left ? cell.padEnd(widths[i]) : cell.padStart(widths[i]));
  return ["", title, ...cells.map(row => `  ${row.map(pad).join("  ")}`.trimEnd())];
}

const summaryLine = (label, text) => `  ${label.padEnd(15)}  ${text}`;

/** The summary lines for `metrics`, for a log that has any. */
function servingMetricLines({ formats, latency, estimatedCompressedBytes: { unmeasured, ...codecs } }) {
  const estimates = Object.entries(codecs)
    .filter(([, sum]) => sum.measured > 0)
    .map(([codec, sum]) => `${codec} ${fmtBytes(sum)}${fmtSaved(sum)}, ${fmtInt(sum.measured)} estimated`);
  return [
    summaryLine("formats", Object.entries(formats).map(([format, n]) => `${format} ${fmtInt(n)}`).join(", ")),
    summaryLine("latency", `p50 ${fmtLatency(latency.p50Ms, latency.p50Us)}, p95 ${fmtLatency(latency.p95Ms, latency.p95Us)}, ` +
      `${fmtInt(latency.measured)} measured (${fmtInt(latency.zeroUsSamples)} at 0 us), ${fmtInt(latency.unmeasured)} unmeasured`),
    summaryLine("est. compressed", [...(estimates.length ? estimates : ["n/a"]), `${fmtInt(unmeasured)} unestimated`].join("; ")),
  ];
}

/** Human-readable plain-text summary. */
export function formatReportHuman(report) {
  const { input, timeSpan, totals } = report;
  const { bytes } = totals;
  const extended = input.extendedV1Events > 0;
  const excluded = EVENT_ENVIRONMENTS.filter(name => name !== report.environment).join(", ");
  const lines = [
    `${TOOL} (environment: ${report.environment})`,
    summaryLine("input", `${fmtInt(input.lines)} lines: ${fmtInt(input.countedEvents)} counted, ` +
      (input.excludedByEnvironment > 0 ? `${fmtInt(input.excludedByEnvironment)} excluded (environment: ${excluded}), ` : "") +
      `${fmtInt(input.invalidLines)} invalid (${fmtInt(input.oversizedLines)} oversized)`),
  ];
  if (timeSpan !== null) {
    const { first, last } = timeSpan;
    lines.push(summaryLine("timestamps", first === last ? first : `${first} .. ${last}`));
  }
  if (input.truncated) lines.push(summaryLine("truncated", `yes (${sanitize(input.truncatedReason)}): later input was not read`));
  if (input.pagesTruncated) {
    lines.push(summaryLine("pages", `truncated: ${fmtInt(input.overflowPageEvents)} events on further pages are grouped as ${OVERFLOW}`));
  }
  if (input.regionsTruncated) {
    lines.push(summaryLine("regions", `truncated: ${fmtInt(input.overflowRegionEvents)} events in further regions are grouped as ${OVERFLOW}`));
  }
  lines.push(
    summaryLine("compact", fmtInt(totals.compact)),
    summaryLine("original", fmtInt(totals.original)),
    summaryLine("errors", `${fmtInt(totals.errors)} (separate, not in share)`),
    summaryLine("share", `${fmtShare(totals.compactShare)} = ${report.compactShareFormula}`),
    summaryLine("decoded bytes", `${fmtBytes(bytes)}${fmtSaved(bytes)}, ${fmtInt(bytes.measured)} measured, ${fmtInt(bytes.unmeasured)} unmeasured`),
    ...(extended ? servingMetricLines(totals) : []),
    ...table("By family", report.byFamily, FAMILY_COLUMNS), // One row per READER_FAMILIES entry at most.
    ...(extended ? table("By format", report.byFormat, FORMAT_COLUMNS) : []),
    ...(extended ? table("By region", report.byRegion, REGION_COLUMNS) : []),
    ...table("By page and family", report.byPageFamily, COLUMNS),
  );

  const reasonLines = Object.entries(totals.reasons).flatMap(([result, reasons]) => {
    const parts = Object.entries(reasons).map(([reason, n]) => `${reason} ${fmtInt(n)}`);
    const more = totals.overflowReasons[result];
    if (more > 0) parts.push(`(other reasons) ${fmtInt(more)}`);
    return parts.length ? [`  ${result.padEnd(10)}  ${parts.join(", ")}`] : [];
  });
  if (reasonLines.length) lines.push("", "Reasons", ...reasonLines);

  lines.push(
    "",
    "Scope: recognized assistant GETs on configured pages only, not site-wide analytics.",
    "The assistant family comes from the User-Agent, an unverified hint.",
    "Decoded bytes: UTF-8 size of the original HTML -> what was served (HTML or Markdown), not wire bytes.",
  );
  if (extended) {
    lines.push(
      "Latency: handler processing time of measured events, without TTFB or delivery. p50 and p95 are",
      "exact order statistics, not interpolated: the median of an even count is the upper middle value.",
      "Est. compressed: sizes modeled at build time, per codec, not observed wire bytes.",
    );
  }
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
