#!/usr/bin/env node
// `marque report`: summarize one local marque.response.v1 JSONL log (stdin or a
// file). The event contract and its validation live in analytics/schema.mjs.
//
// Bounded by construction: input is streamed, each line, the total input, the
// number of pages and the number of reason codes are capped, and every cap that
// is hit is reported. Input is untrusted: an event is either fully valid or
// counted as invalid, and rejected values are never stored or echoed.
import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { EVENT_ENVIRONMENTS, EVENT_SCHEMA, READER_FAMILIES, parseEventLine, validateEvent } from "../analytics/schema.mjs";
import { formatJson, sanitize } from "./format.mjs";

export const DEFAULT_LIMITS = Object.freeze({
  maxLineBytes: 8_192,
  maxLines: 1_000_000,
  maxBytes: 256 * 1024 * 1024,
  maxPages: 200,
  maxReasons: 32,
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

Exit codes:
  0 ok   4 error   5 usage
`;

const TOOL = "marque report";
const SCHEMA_VERSION = 1;
const OVERFLOW_PAGE = "(other)"; // Cannot collide: no valid page ID starts with "(".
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
const isReportable = event =>
  (event.htmlBytesBefore ?? 0) <= MAX_EVENT_BYTES && (event.htmlBytesAfter ?? 0) <= MAX_EVENT_BYTES;

function newBucket() {
  return {
    compact: 0,
    original: 0,
    error: 0,
    before: 0,
    after: 0,
    measured: 0,
    reasons: { original: new Map(), error: new Map() },
    overflowReasons: { original: 0, error: 0 },
  };
}

function addToBucket(bucket, { result, reason, htmlBytesBefore, htmlBytesAfter }, maxReasons) {
  bucket[result]++;
  if (result !== "compact") {
    const reasons = bucket.reasons[result];
    if (reasons.has(reason) || reasons.size < maxReasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    else bucket.overflowReasons[result]++;
  }
  // The contract already forces null byte counts on errors.
  if (htmlBytesBefore !== null && htmlBytesAfter !== null) {
    bucket.before += htmlBytesBefore;
    bucket.after += htmlBytesAfter;
    bucket.measured++;
  }
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const byCount = (a, b) => b[1] - a[1] || compareText(a[0], b[0]);
const sortedReasons = map => Object.fromEntries([...map].sort(byCount));

function bucketMetrics(b) {
  const delivered = b.compact + b.original;
  const saved = b.before - b.after;
  return {
    requests: delivered + b.error,
    delivered,
    compact: b.compact,
    original: b.original,
    compactShare: delivered > 0 ? Math.round((b.compact / delivered) * 10_000) / 10_000 : null,
    errors: b.error,
    bytes: {
      before: b.before,
      after: b.after,
      saved,
      percentSaved: b.before > 0 ? Math.round((saved / b.before) * 1000) / 10 : null,
      measured: b.measured,
      unmeasured: delivered - b.measured,
    },
    reasons: { original: sortedReasons(b.reasons.original), error: sortedReasons(b.reasons.error) },
    overflowReasons: { ...b.overflowReasons },
  };
}

function compareRows(a, b) {
  return (
    Number(a.overflow ?? false) - Number(b.overflow ?? false) ||
    b.requests - a.requests ||
    compareText(a.page ?? "", b.page ?? "") ||
    compareText(a.family ?? "", b.family ?? "")
  );
}

/**
 * Accumulates marque.response.v1 events from one environment, or from "all".
 * The first maxPages distinct pages (and maxReasons reasons) seen get their own
 * row; later ones are folded into an overflow count and their names dropped.
 */
export function createReportAggregator({
  environment = DEFAULT_ENVIRONMENT,
  maxPages = DEFAULT_LIMITS.maxPages,
  maxReasons = DEFAULT_LIMITS.maxReasons,
} = {}) {
  if (!REPORT_ENVIRONMENTS.includes(environment)) throw new TypeError("unknown environment");
  const totals = newBucket();
  const pages = new Map(); // page -> { bucket, families: Map<family, bucket> }
  const familyBuckets = new Map();
  const newPage = () => ({ bucket: newBucket(), families: new Map() });
  const overflow = newPage();
  const environments = Object.fromEntries(EVENT_ENVIRONMENTS.map(name => [name, 0]));
  let excludedByEnvironment = 0;
  let overflowPageEvents = 0;
  // Counted events only. The contract fixes ts to YYYY-MM-DDTHH:MM:SSZ, so text order is time order.
  let firstTs = null;
  let lastTs = null;

  const familyBucket = (map, family) => {
    if (!map.has(family)) map.set(family, newBucket());
    return map.get(family);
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
    for (const bucket of [totals, page.bucket, familyBucket(page.families, event.reader), familyBucket(familyBuckets, event.reader)]) {
      addToBucket(bucket, event, maxReasons);
    }
    return true;
  };

  return {
    /** True if the event is valid, counted or excluded; false (and no state change) if not. */
    add(event) {
      return validateEvent(event).ok && accept(event);
    },

    /** add() for one line of JSON. */
    addLine(line) {
      const event = parseEventLine(line);
      return event !== null && accept(event);
    },

    finalize({ invalidLines = 0, ...inputStats } = {}) {
      const pageRows = [...pages].map(([page, entry]) => ({ page, overflow: false, entry }));
      if (overflowPageEvents > 0) pageRows.push({ page: OVERFLOW_PAGE, overflow: true, entry: overflow });
      const validEvents = Object.values(environments).reduce((sum, n) => sum + n, 0);
      return {
        tool: TOOL,
        schemaVersion: SCHEMA_VERSION,
        eventSchema: EVENT_SCHEMA,
        environment,
        scope: "recognized_assistant_get_on_configured_page",
        compactShareFormula: "compact / (compact + original)",
        input: {
          ...inputStats,
          invalidLines,
          validEvents,
          countedEvents: validEvents - excludedByEnvironment,
          excludedByEnvironment,
          environments: { ...environments },
          pagesTruncated: overflowPageEvents > 0,
          overflowPageEvents,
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
      };
    },
  };
}

/** Stream marque.response.v1 JSONL into a finalized report. */
export async function aggregateStream(readable, { environment, limits } = {}) {
  const { maxPages, maxReasons, ...bounds } = { ...DEFAULT_LIMITS, ...limits };
  const aggregator = createReportAggregator({ environment, maxPages, maxReasons });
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
  { name: "html bytes", get: r => fmtBytes(r.bytes) },
  { name: "top reasons", get: topReasons, left: true },
];

const FAMILY_COLUMNS = COLUMNS.filter(c => ["family", "compact", "original", "errors", "share"].includes(c.name));

function table(title, rows, columns) {
  if (rows.length === 0) return [];
  const cells = [columns.map(c => c.name), ...rows.map(r => columns.map(c => sanitize(c.get(r))))];
  const widths = columns.map((_, i) => cells.reduce((max, row) => Math.max(max, row[i].length), 0));
  const pad = (cell, i) => (columns[i].left ? cell.padEnd(widths[i]) : cell.padStart(widths[i]));
  return ["", title, ...cells.map(row => `  ${row.map(pad).join("  ")}`.trimEnd())];
}

/** Human-readable plain-text summary. */
export function formatReportHuman(report) {
  const { input, timeSpan, totals } = report;
  const { bytes } = totals;
  const excluded = EVENT_ENVIRONMENTS.filter(name => name !== report.environment).join(", ");
  const lines = [
    `${TOOL} (environment: ${report.environment})`,
    `  input       ${fmtInt(input.lines)} lines: ${fmtInt(input.countedEvents)} counted, ` +
      (input.excludedByEnvironment > 0 ? `${fmtInt(input.excludedByEnvironment)} excluded (environment: ${excluded}), ` : "") +
      `${fmtInt(input.invalidLines)} invalid (${fmtInt(input.oversizedLines)} oversized)`,
  ];
  if (timeSpan !== null) {
    const { first, last } = timeSpan;
    lines.push(`  timestamps  ${first === last ? first : `${first} .. ${last}`}`);
  }
  if (input.truncated) lines.push(`  truncated   yes (${sanitize(input.truncatedReason)}): later input was not read`);
  if (input.pagesTruncated) {
    lines.push(`  pages       truncated: ${fmtInt(input.overflowPageEvents)} events on further pages are grouped as ${OVERFLOW_PAGE}`);
  }
  lines.push(
    `  compact     ${fmtInt(totals.compact)}`,
    `  original    ${fmtInt(totals.original)}`,
    `  errors      ${fmtInt(totals.errors)} (separate, not in share)`,
    `  share       ${fmtShare(totals.compactShare)} = ${report.compactShareFormula}`,
    `  html bytes  ${fmtBytes(bytes)}${bytes.percentSaved === null ? "" : ` (${bytes.percentSaved}% saved)`}, ` +
      `${fmtInt(bytes.measured)} measured, ${fmtInt(bytes.unmeasured)} unmeasured`,
    ...table("By family", report.byFamily, FAMILY_COLUMNS), // One row per READER_FAMILIES entry at most.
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
