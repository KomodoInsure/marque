#!/usr/bin/env node
// Turns the JSON lines written by nginx-analytics.conf and Caddyfile.analytics
// into strict marque.response.v1 events, one per line, for `marque report`.
//
//   node adapters/static/access-log.mjs marque.jsonl | node cli/check.mjs report
//
// The two servers differ from the contract in one way each: nginx writes `ts`
// with a local UTC offset, and Caddy adds the HTTP `status` because it cannot
// name an error itself. A line with anything else in it is dropped and counted,
// never printed: a field a site logs for itself may hold personal data.
import { once } from "node:events";
import { constants, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { EVENT_KEYS, EVENT_SCHEMA, formatTimestamp, serializeEvent, validateEvent } from "../../analytics/schema.mjs";
import { DEFAULT_LIMITS, streamBoundedLines } from "../../cli/report.mjs";

export const MAX_LINE_BYTES = DEFAULT_LIMITS.maxLineBytes;

export const ACCESS_LOG_EXIT_CODES = Object.freeze({ ok: 0, error: 4, usage: 5 });

export const ACCESS_LOG_HELP = `Usage:
  node adapters/static/access-log.mjs [file]
  node adapters/static/access-log.mjs --help

Converts the log written by nginx-analytics.conf or Caddyfile.analytics to
${EVENT_SCHEMA} JSON lines on stdout. Reads one regular file, or stdin
when no file or "-" is given. Offline. Lines that are not valid are dropped, and
their number is printed on stderr.

Exit codes:
  0 ok   4 error   5 usage
`;

const KNOWN_KEYS = new Set([...EVENT_KEYS, "status"]);
const LOG_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * The contract's UTC form of a date-time with an explicit offset, or null.
 * formatTimestamp() alone would turn a bad value into the current time.
 */
function toEventTime(value) {
  const local = typeof value === "string" ? LOG_TIME.exec(value)?.[1] : undefined;
  if (local === undefined) return null;
  // Date rolls February 30 and 24:00 over to the next day; the round trip shows it.
  const wallClock = new Date(`${local}Z`);
  if (Number.isNaN(wallClock.getTime()) || wallClock.toISOString().slice(0, 19) !== local) return null;
  // The offset can still move the year out of 0..9999, where formatTimestamp() gives up.
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) return null;
  const expected = `${instant.toISOString().slice(0, 19)}Z`;
  return formatTimestamp(value) === expected ? expected : null;
}

/**
 * One parsed log record as a strict marque.response.v1 event, or null. Accepts
 * exactly the contract's keys, plus an optional HTTP `status`. Never throws.
 * @param {unknown} value
 * @returns {object | null}
 */
export function normalizeAccessLogRecord(value) {
  try {
    if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return null;
    if (!Reflect.ownKeys(value).every(key => KNOWN_KEYS.has(key))) return null;
    if (!EVENT_KEYS.every(key => Object.hasOwn(value, key))) return null;

    const event = Object.fromEntries(EVENT_KEYS.map(key => [key, value[key]]));
    event.ts = toEventTime(event.ts);
    if (Object.hasOwn(value, "status")) {
      const { status } = value;
      if (!Number.isInteger(status) || status < 100 || status > 599) return null;
      if (status >= 400) {
        event.result = "error";
        event.reason = status >= 500 ? "upstream_5xx" : "upstream_4xx";
        event.htmlBytesBefore = null;
        event.htmlBytesAfter = null;
      }
    }
    return validateEvent(event).ok ? event : null;
  } catch {
    return null;
  }
}

/**
 * Keys written in the text of a flat JSON object, repeats included. Matches whole
 * string tokens, so a colon or an escaped quote inside a value is not a key.
 */
function countKeys(json) {
  let keys = 0;
  for (const [, colon] of json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) if (colon) keys++;
  return keys;
}

/**
 * One log line as a serialized event without a newline, or null.
 * @param {unknown} line
 * @returns {string | null}
 */
export function normalizeAccessLogLine(line) {
  if (typeof line !== "string" || Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) return null;
  let value;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const event = normalizeAccessLogRecord(value);
  if (event === null) return null;
  // Caddy writes a key twice when the site logs a field of the same name, and
  // JSON.parse keeps only the last one.
  if (countKeys(line) !== Object.keys(value).length) return null;
  return serializeEvent(event);
}

// ---------------------------------------------------------------------------
// CLI

/** An expected failure whose message is a fixed string, safe to print. */
class AccessLogError extends Error {
  constructor(message, exitCode = ACCESS_LOG_EXIT_CODES.error) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseArgs(argv) {
  if (argv.includes("--help") || argv.includes("-h")) return { help: true };
  const usage = message => new AccessLogError(message, ACCESS_LOG_EXIT_CODES.usage);
  if (argv.length > 1) throw usage("expected at most one file");
  const [file = "-"] = argv;
  if (file === "") throw usage("file must not be empty");
  if (file.startsWith("-") && file !== "-") throw usage("unknown option (supported: --help)");
  return { file };
}

async function openRegularFile(file) {
  let handle;
  try {
    // O_NONBLOCK: opening a FIFO must be refused below, not wait for a writer.
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw new AccessLogError("could not open input file");
  }
  const regular = await handle.stat().then(stat => stat.isFile(), () => false);
  if (regular) return handle;
  await handle.close().catch(() => {});
  throw new AccessLogError("input is not a regular file");
}

async function* readChunks(handle) {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
  }
}

/** Convert `input` to event lines on `stdout`, reading no faster than it is written. */
async function convert(input, stdout, limits) {
  const outputFailed = () => new AccessLogError("could not write output");
  let failed = false;
  let blocked = false;
  const onError = () => {
    failed = true;
  };
  stdout.on("error", onError);

  async function* paced() {
    for await (const chunk of input) {
      yield chunk; // Resumes once every line completed by this chunk is written.
      if (failed) throw outputFailed();
      if (blocked) {
        blocked = false;
        await once(stdout, "drain").catch(() => {
          throw outputFailed();
        });
      }
    }
  }

  let written = 0;
  let rejected = 0;
  try {
    const stats = await streamBoundedLines(paced(), limits, text => {
      const line = normalizeAccessLogLine(text);
      if (line === null) rejected++;
      else {
        written++;
        if (!stdout.write(`${line}\n`)) blocked = true;
      }
    });
    await new Promise((resolve, reject) => stdout.write("", err => (err || failed ? reject(outputFailed()) : resolve())));
    return { written, rejected: rejected + stats.invalidLines, truncated: stats.truncated };
  } catch (err) {
    throw err instanceof AccessLogError ? err : new AccessLogError("could not read input");
  } finally {
    // Keep listening after a failure: a late EPIPE must not crash the process.
    if (!failed) stdout.off("error", onError);
  }
}

/**
 * CLI entry usable in-process.
 * @param {string[]} argv
 * @param {{ stdin?: AsyncIterable<Uint8Array | string>, stdout?: import("node:stream").Writable, stderr?: { write(s: string): unknown } }} [io]
 * @param {{ limits?: Partial<typeof DEFAULT_LIMITS> }} [options]
 * @returns {Promise<number>} exit code
 */
export async function runAccessLog(argv, io = {}, options = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const say = message => stderr.write(`access-log: ${message}\n`);
  let handle;
  try {
    const { help, file } = parseArgs(argv);
    if (help) {
      stdout.write(ACCESS_LOG_HELP);
      return ACCESS_LOG_EXIT_CODES.ok;
    }
    if (file !== "-") handle = await openRegularFile(file);
    const input = handle ? readChunks(handle) : (io.stdin ?? process.stdin);
    const { written, rejected, truncated } = await convert(input, stdout, options.limits);
    if (rejected > 0) say(`${written} events written, ${rejected} invalid lines dropped`);
    if (truncated) say("input limit reached, later lines were not read");
    return ACCESS_LOG_EXIT_CODES.ok;
  } catch (err) {
    const known = err instanceof AccessLogError;
    say(known ? err.message : "internal error");
    return known ? err.exitCode : ACCESS_LOG_EXIT_CODES.error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await runAccessLog(process.argv.slice(2));
