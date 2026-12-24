// Tests for `marque report` (cli/report.mjs) on real marque.response.v1 events:
// metric math, test separation, bounds, untrusted input, deterministic output,
// the CLI surface and the analytics demo. Offline; temp files live under
// os.tmpdir() and are removed in after().
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AGENT_OBSERVATION_EXTRA_REASONS, AGENT_OBSERVATION_REASONS_BY_RESULT, AGENT_OBSERVATION_SCHEMA, EVENT_AGENT_SCHEMA, EVENT_METRICS_SCHEMA,
  EVENT_REASONS_BY_RESULT, EVENT_SCHEMA, MAX_PROCESSING_US, READER_FAMILIES, createEvent, serializeAnalyticsEvent, serializeEvent,
} from "../analytics/schema.mjs";
import { runCli } from "../cli/check.mjs";
import {
  DEFAULT_LIMITS,
  REPORT_ENVIRONMENTS,
  REPORT_EXIT_CODES,
  aggregateStream,
  createReportAggregator,
  formatReportHuman,
  formatReportJson,
  parseReportArgs,
  quantileExact,
  runReport,
  streamBoundedLines,
} from "../cli/report.mjs";
import { runAnalyticsDemo } from "./analytics-demo.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHECK = join(ROOT, "cli", "check.mjs");
const REPORT = join(ROOT, "cli", "report.mjs");
const DEMO = join(ROOT, "integration", "analytics-demo.mjs");

const compact = (over = {}) =>
  createEvent({
    ts: "2026-12-01T09:00:00Z",
    adapter: "cloudflare",
    page: "/pricing",
    reader: "Claude-User",
    result: "compact",
    reason: "optimized",
    htmlBytesBefore: 1000,
    htmlBytesAfter: 400,
    ...over,
  });
const original = (reason, over = {}) => compact({ result: "original", reason, htmlBytesBefore: 500, htmlBytesAfter: 500, ...over });
const failure = (reason, over = {}) => compact({ result: "error", reason, ...over });

/** One valid line. Throws on an event the contract rejects, so no test passes on a bad fixture. */
function line(event) {
  const text = serializeEvent(event);
  assert.notEqual(text, null, "fixture is a valid event");
  return text;
}

const aggregate = (events, options) =>
  aggregateStream([events.map(e => `${typeof e === "string" ? e : line(e)}\n`).join("")], options);

/** Run streamBoundedLines over literal chunks. */
async function readLines(chunks, limits = {}) {
  const lines = [];
  const stats = await streamBoundedLines(chunks, limits, l => lines.push(l));
  return { lines, stats };
}

/** In-process CLI run. */
async function report(argv, { stdin, entry = runReport } = {}) {
  let out = "";
  let err = "";
  const io = { stdin, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } };
  const code = await entry(argv, io);
  return { code, out, err };
}

function node(args, input = "") {
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", input, timeout: 20_000 });
  if (r.error) throw r.error;
  return { code: r.status, out: r.stdout, err: r.stderr };
}

let dir;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "marque-report-test-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

describe("metrics", () => {
  test("compact share is compact / (compact + original) with errors outside", async () => {
    const r = await aggregate([
      compact(),
      compact(),
      original("html_shell"),
      original("cache_control_forbidden"),
      original("no_change"),
      original("no_change"),
      failure("upstream_5xx"),
      failure("upstream_5xx"),
      failure("upstream_timeout"),
    ]);
    const t = r.totals;
    assert.deepEqual([t.requests, t.delivered, t.compact, t.original, t.errors], [9, 6, 2, 4, 3]);
    assert.equal(t.compactShare, 0.3333);
    assert.deepEqual(Object.entries(t.reasons.original), [["no_change", 2], ["cache_control_forbidden", 1], ["html_shell", 1]]);
    assert.deepEqual(Object.entries(t.reasons.error), [["upstream_5xx", 2], ["upstream_timeout", 1]]);
    assert.deepEqual(t.overflowReasons, { original: 0, error: 0 });
    assert.equal(r.compactShareFormula, "compact / (compact + original)");
    assert.equal(r.schemaVersion, 1);
    assert.equal(r.eventSchema, EVENT_SCHEMA);
    assert.equal(r.environment, "production");
    assert.equal(r.input.validEvents, 9);
    assert.equal(r.input.countedEvents, 9);
  });

  test("routes and configured page aliases get their own page and family rows", async () => {
    const page = "pricing-page";
    const r = await aggregate([
      compact(),
      original("html_shell"),
      failure("upstream_error"),
      compact({ page }),
      compact({ page, reader: "ChatGPT-User" }),
      compact({ page, reader: "ChatGPT-User" }),
      original("no_change", { page, reader: "ChatGPT-User" }),
      failure("upstream_4xx", { page, reader: "ChatGPT-User" }),
      compact({ page: "Plans_v2.1", reader: "Perplexity-User" }),
    ]);
    const row = x => [x.compact, x.original, x.errors, x.compactShare];
    assert.deepEqual(r.byPage.map(x => [x.page, ...row(x)]), [
      ["pricing-page", 3, 1, 1, 0.75],
      ["/pricing", 1, 1, 1, 0.5],
      ["Plans_v2.1", 1, 0, 0, 1],
    ]);
    assert.deepEqual(r.byFamily.map(x => [x.family, ...row(x)]), [
      ["ChatGPT-User", 2, 1, 1, 0.6667],
      ["Claude-User", 2, 1, 1, 0.6667],
      ["Perplexity-User", 1, 0, 0, 1],
    ]);
    assert.deepEqual(r.byPageFamily.map(x => [x.page, x.family, ...row(x)]), [
      ["pricing-page", "ChatGPT-User", 2, 1, 1, 0.6667],
      ["/pricing", "Claude-User", 1, 1, 1, 0.5],
      ["Plans_v2.1", "Perplexity-User", 1, 0, 0, 1],
      ["pricing-page", "Claude-User", 1, 0, 0, 1],
    ]);
  });

  test("nothing delivered: share is null, not 0 or NaN", async () => {
    const r = await aggregate([failure("upstream_timeout")]);
    assert.equal(r.totals.delivered, 0);
    assert.equal(r.totals.compactShare, null);
    assert.equal(r.totals.bytes.percentSaved, null);
    assert.match(formatReportHuman(r), /share +n\/a/);
    assert.equal((await aggregate([])).totals.compactShare, null);
  });

  test("only paired byte counts are summed; other delivered events are unmeasured", async () => {
    const r = await aggregate([
      compact(),
      original("no_change", { htmlBytesBefore: 300, htmlBytesAfter: 300 }),
      original("html_shell", { htmlBytesBefore: 200, htmlBytesAfter: 200 }),
      original("cache_control_forbidden", { htmlBytesBefore: null, htmlBytesAfter: null }),
      original("too_large", { htmlBytesBefore: 9999, htmlBytesAfter: null }),
      failure("upstream_5xx"),
    ]);
    assert.deepEqual(r.totals.bytes, { before: 1500, after: 900, saved: 600, percentSaved: 40, measured: 3, unmeasured: 2 });
    assert.match(formatReportHuman(r), /^ {2}decoded bytes +1,500 -> 900 \(40% saved\), 3 measured, 2 unmeasured$/m);
  });

  test("human output is a family table, then a page table with at most two reasons per row", async () => {
    const human = formatReportHuman(
      await aggregate([
        original("no_change"),
        original("no_change"),
        failure("upstream_5xx"),
        failure("upstream_5xx"),
        failure("upstream_5xx"),
        original("html_shell"),
        failure("upstream_4xx"),
        compact({ page: "pricing-page" }),
      ]),
    );
    assert.match(human, /^marque report \(environment: production\)\n/);
    assert.deepEqual(human.match(/^By .*$/gm), ["By family", "By page and family"]);
    assert.match(human, /^ {2}page +family +compact +original +errors +share +decoded bytes +top reasons$/m);
    assert.match(human, /^ {2}\/pricing .* upstream_5xx 3, no_change 2, \+2 more$/m);
    assert.match(human, /^ {2}pricing-page .* -$/m);
    assert.match(human, /^ {2}original +no_change 2, html_shell 1$/m);
    assert.match(human, /^ {2}error +upstream_5xx 3, upstream_4xx 1$/m);
    assert.match(human, /not site-wide analytics/);
    assert.match(human, /User-Agent, an unverified hint/);
  });

  test("the family table rolls up every page and matches byFamily", async () => {
    const chatgpt = { reader: "ChatGPT-User" };
    const r = await aggregate([
      compact(),
      compact({ page: "/guides" }),
      original("no_change", { page: "/docs" }),
      failure("upstream_5xx"),
      compact({ ...chatgpt, page: "/guides" }),
      original("html_shell", chatgpt),
      failure("upstream_4xx", { reader: "Perplexity-User" }),
    ]);
    const human = formatReportHuman(r);
    const rows = human.match(/\nBy family\n([^]*?)\n\nBy page and family\n/)[1].split("\n").map(l => l.trim().split(/ {2,}/));
    assert.deepEqual(rows, [
      ["family", "compact", "original", "errors", "share"],
      ["Claude-User", "2", "1", "1", "66.67%"],
      ["ChatGPT-User", "1", "1", "0", "50.00%"],
      ["Perplexity-User", "0", "0", "1", "n/a"],
    ]);
    assert.equal(READER_FAMILIES.length, 3);
    assert.deepEqual(
      rows.slice(1),
      r.byFamily.map(x => [x.family, `${x.compact}`, `${x.original}`, `${x.errors}`, x.compactShare === null ? "n/a" : `${(x.compactShare * 100).toFixed(2)}%`]),
    );
    assert.doesNotMatch(formatReportHuman(await aggregate([])), /^By /m);
  });
});

describe("serving metrics", () => {
  const timed = (processingUs, over) => compact({ processingUs, ...over });
  const NO_COMPRESSION = { before: 0, after: 0, saved: 0, percentSaved: null, measured: 0 };

  test("base events alone: metrics are unreported, never guessed, and the text stays short", async () => {
    const r = await aggregate([compact(), original("no_change"), failure("upstream_5xx")]);
    assert.deepEqual([r.input.baseV1Events, r.input.extendedV1Events], [3, 0]);
    assert.deepEqual(r.totals.formats, { html: 0, markdown: 0, unreported: 3 });
    assert.deepEqual(r.totals.latency, { measured: 0, unmeasured: 3, zeroUsSamples: 0, p50Us: null, p95Us: null, p50Ms: null, p95Ms: null });
    assert.deepEqual(r.totals.estimatedCompressedBytes, { br: NO_COMPRESSION, gzip: NO_COMPRESSION, unmeasured: 2 });
    assert.deepEqual(r.byFormat.map(x => [x.format, x.requests]), [["(unreported)", 3]]);
    assert.deepEqual(r.byRegion.map(x => [x.region, x.overflow, x.requests]), [["(unreported)", false, 3]]);
    const human = formatReportHuman(r);
    assert.doesNotMatch(human, /formats|latency|compressed|By format|By region|html bytes/i);
    assert.match(human, /^Decoded bytes: .*HTML or Markdown.*not wire bytes\.$/m);
  });

  test("a mixed log counts both kinds and keeps every base metric", async () => {
    const extra = { processingUs: 900, region: "iad1" };
    const base = [compact(), original("no_change"), compact(), failure("upstream_5xx")];
    const mixed = [compact(), original("no_change"), compact({ ...extra, format: "markdown" }), failure("upstream_5xx", extra)];
    const [plain, r] = [await aggregate(base), await aggregate(mixed)];
    assert.deepEqual([r.input.baseV1Events, r.input.extendedV1Events, r.input.countedEvents, r.input.invalidLines], [2, 2, 4, 0]);
    assert.equal(r.latencyPercentileMethod, "clickhouse_quantile_exact");
    assert.deepEqual(r.totals.formats, { html: 0, markdown: 1, unreported: 3 });
    for (const key of ["requests", "delivered", "compact", "original", "compactShare", "errors", "bytes", "reasons", "overflowReasons"]) {
      assert.deepEqual(r.totals[key], plain.totals[key], key);
    }
    // Excluded events count in neither, and do not turn the metric lines on.
    const excluded = await aggregate([compact(), compact({ ...extra, environment: "test" })]);
    assert.deepEqual([excluded.input.baseV1Events, excluded.input.extendedV1Events, excluded.input.validEvents], [1, 0, 2]);
    assert.deepEqual(excluded.byRegion.map(x => x.region), ["(unreported)"]);
    assert.doesNotMatch(formatReportHuman(excluded), /latency/);
  });

  test("quantileExact picks sorted[floor(p * n)], as ClickHouse does", () => {
    const cases = [
      [[], null, null],
      [[7], 7, 7],
      [[1, 2], 2, 2],
      [[1, 2, 3], 2, 3],
      [[0, 100, 200, 800], 200, 800], // checked against live HogQL
      [Array.from({ length: 20 }, (_, i) => i), 10, 19],
      [Array.from({ length: 100 }, (_, i) => i), 50, 95],
    ];
    for (const [sorted, p50, p95] of cases) {
      assert.deepEqual([quantileExact(sorted, 0.5), quantileExact(sorted, 0.95)], [p50, p95], `n = ${sorted.length}`);
    }
    assert.equal(quantileExact([1, 2], 1), 2);
  });

  test("latency: 0 us is a sample, null is not", async () => {
    // Out of order, and 1000 before 200 would betray a text sort.
    const r = await aggregate([timed(800), timed(null), timed(0), timed(200), timed(100)]);
    assert.deepEqual(r.totals.latency, { measured: 4, unmeasured: 1, zeroUsSamples: 1, p50Us: 200, p95Us: 800, p50Ms: 0.2, p95Ms: 0.8 });
    assert.match(formatReportHuman(r), /^ {2}latency +p50 0\.20 ms \(200 us\), p95 0\.80 ms \(800 us\), 4 measured \(1 at 0 us\), 1 unmeasured$/m);
    const numeric = await aggregate([timed(1000), timed(9), timed(200)]);
    assert.deepEqual([numeric.totals.latency.p50Us, numeric.totals.latency.p95Us], [200, 1000]);
    const zeros = (await aggregate([timed(0), timed(0)])).totals.latency;
    assert.deepEqual([zeros.measured, zeros.zeroUsSamples, zeros.p50Us, zeros.p50Ms], [2, 2, 0, 0]);
    const none = await aggregate([timed(null), compact()]);
    assert.deepEqual([none.totals.latency.unmeasured, none.totals.latency.p50Us, none.totals.latency.p95Ms], [2, null, null]);
    assert.match(formatReportHuman(none), /^ {2}latency +p50 n\/a, p95 n\/a, 0 measured/m);
  });

  test("latency keeps the longest time exact, over many samples and repeated finalize()", () => {
    const aggregator = createReportAggregator();
    for (let i = 0; i < 1000; i++) aggregator.add(timed(MAX_PROCESSING_US - ((i * 7) % 1000)));
    const first = aggregator.finalize();
    assert.deepEqual([first.totals.latency.p50Us, first.totals.latency.p95Us], [MAX_PROCESSING_US - 499, MAX_PROCESSING_US - 49]);
    assert.deepEqual([first.totals.latency.measured, first.totals.latency.p95Ms], [1000, 3_599_999.95]);
    assert.deepEqual(aggregator.finalize(), first);
    aggregator.add(timed(1));
    assert.equal(aggregator.finalize().totals.latency.measured, 1001);
  });

  test("bypasses and errors count in latency and regions, without a format or sizes", async () => {
    const r = await aggregate([
      timed(100, { region: "iad1", format: "html" }),
      original("query_string", { processingUs: 300, region: "iad1", htmlBytesBefore: null, htmlBytesAfter: null }),
      failure("upstream_timeout", { processingUs: 9000, region: "iad1", format: "html", compression: "br", compressedBytesBefore: 2, compressedBytesAfter: 1 }),
    ]);
    assert.equal(r.input.invalidLines, 0);
    const [iad1, ...otherRegions] = r.byRegion;
    assert.deepEqual(otherRegions, []);
    assert.deepEqual([iad1.region, iad1.requests, iad1.errors, iad1.latency.measured, iad1.latency.p50Us, iad1.latency.p95Us], ["iad1", 3, 1, 3, 300, 9000]);
    assert.deepEqual(iad1.formats, { html: 1, markdown: 0, unreported: 2 });
    assert.deepEqual(r.byScopeFormatRegion.map(x => [x.adapter, x.result, x.format, x.region, x.overflow, x.latency.p50Us]), [
      ["cloudflare", "compact", "html", "iad1", false, 100],
      ["cloudflare", "error", "(unreported)", "iad1", false, 9000],
      ["cloudflare", "original", "(unreported)", "iad1", false, 300],
    ]);
    for (const row of r.byScopeFormatRegion.slice(1)) {
      assert.deepEqual([row.bytes.measured, row.bytes.percentSaved], [0, null]);
      assert.deepEqual([row.estimatedCompressedBytes.br, row.estimatedCompressedBytes.gzip], [NO_COMPRESSION, NO_COMPRESSION]);
    }
    assert.equal(r.totals.estimatedCompressedBytes.unmeasured, 2, "errors deliver nothing to estimate");
  });

  test("estimated compressed bytes are per codec, signed, and never guessed", async () => {
    const compressed = (compression, compressedBytesBefore, compressedBytesAfter) =>
      compact({ compression, compressedBytesBefore, compressedBytesAfter });
    const r = await aggregate([
      compressed("br", 1000, 300),
      compressed("br", 2000, 900),
      compressed("gzip", 100, 150), // grew
      timed(5),
      compact(),
      failure("upstream_5xx"),
    ]);
    assert.deepEqual(r.totals.estimatedCompressedBytes, {
      br: { before: 3000, after: 1200, saved: 1800, percentSaved: 60, measured: 2 },
      gzip: { before: 100, after: 150, saved: -50, percentSaved: -50, measured: 1 },
      unmeasured: 2,
    });
    const human = formatReportHuman(r);
    assert.match(human, /^ {2}est\. compressed +br 3,000 -> 1,200 \(60% saved\), 2 estimated; gzip 100 -> 150 \(-50% saved\), 1 estimated; 2 unestimated$/m);
    assert.match(human, /modeled at build time, per codec, not observed wire bytes/);
    const none = await aggregate([timed(5)]);
    assert.match(formatReportHuman(none), /^ {2}est\. compressed +n\/a; 1 unestimated$/m);
    const empty = (await aggregate([compressed("br", 0, 0)])).totals.estimatedCompressedBytes.br;
    assert.deepEqual([empty.measured, empty.percentSaved], [1, null]);
  });

  test("format, region and scope rows add up to the totals, in both outputs", async () => {
    const r = await aggregate([
      timed(1500, { format: "html", region: "iad1" }),
      timed(2500, { format: "markdown", region: "iad1" }),
      timed(3500, { format: "markdown", region: "sfo1", adapter: "vercel" }),
      original("no_change", { region: "fra1" }),
      compact(),
      compact(),
    ]);
    assert.deepEqual(r.byFormat.map(x => [x.format, x.requests, x.latency.p50Us]), [["(unreported)", 3, null], ["markdown", 2, 3500], ["html", 1, 1500]]);
    assert.deepEqual(r.byRegion.map(x => [x.region, x.requests]), [["(unreported)", 2], ["iad1", 2], ["fra1", 1], ["sfo1", 1]]);
    assert.deepEqual(r.byScopeFormatRegion.map(x => [x.adapter, x.result, x.format, x.region, x.requests]), [
      ["cloudflare", "compact", "(unreported)", "(unreported)", 2],
      ["cloudflare", "compact", "html", "iad1", 1],
      ["cloudflare", "compact", "markdown", "iad1", 1],
      ["cloudflare", "original", "(unreported)", "fra1", 1],
      ["vercel", "compact", "markdown", "sfo1", 1],
    ]);
    for (const rows of [r.byFormat, r.byRegion, r.byScopeFormatRegion]) {
      assert.equal(rows.reduce((sum, x) => sum + x.requests, 0), r.totals.requests);
      assert.equal(rows.reduce((sum, x) => sum + x.latency.measured, 0), r.totals.latency.measured);
    }
    const human = formatReportHuman(r);
    assert.deepEqual(human.match(/^By .*$/gm), ["By family", "By format", "By region", "By page and family"]);
    assert.match(human, /^ {2}formats +html 1, markdown 2, unreported 3$/m);
    assert.match(human, /^ {2}format +compact +original +errors +decoded bytes +timed +p50 ms +p95 ms$/m);
    assert.match(human, /^ {2}markdown +2 +0 +0 +2,000 -> 800 +2 +3\.50 +3\.50$/m);
    assert.match(human, /^ {2}region +compact +original +errors +share +timed +p50 ms +p95 ms$/m);
    assert.match(human, /^ {2}fra1 +0 +1 +0 +0\.00% +0 +n\/a +n\/a$/m);
    assert.match(human, /without TTFB or delivery/);
    assert.doesNotMatch(human, /html bytes/i);
  });

  test("a region named unreported is not merged with events that have none", async () => {
    const r = await aggregate([
      timed(10, { region: "unreported", format: "html" }),
      timed(30, { region: "unreported", format: "html" }),
      timed(500),
      compact(),
      compact(),
    ]);
    assert.equal(r.input.invalidLines, 0);
    assert.deepEqual(r.byRegion.map(x => [x.region, x.overflow, x.requests, x.latency.measured, x.latency.p50Us]), [
      ["(unreported)", false, 3, 1, 500],
      ["unreported", false, 2, 2, 30],
    ]);
    assert.deepEqual(r.byScopeFormatRegion.map(x => [x.format, x.region, x.requests]), [["(unreported)", "(unreported)", 3], ["html", "unreported", 2]]);
    assert.deepEqual(r.totals.formats, { html: 2, markdown: 0, unreported: 3 });
    const human = formatReportHuman(r);
    assert.match(human, /^ {2}\(unreported\) +3 +0 +0 +100\.00% +1 /m);
    assert.match(human, /^ {2}unreported +2 +0 +0 +100\.00% +2 /m);
    // The literal name takes a region slot like any other, and events without a region still take none.
    const capped = await aggregate([compact({ region: "iad1" }), compact({ region: "unreported" }), compact()], { limits: { maxRegions: 1 } });
    assert.deepEqual(capped.byRegion.map(x => [x.region, x.requests]), [["(unreported)", 1], ["iad1", 1], ["(other)", 1]]);
  });
});

describe("time span", () => {
  const at = (ts, over) => compact({ ts, ...over });
  const FIRST = "2025-12-31T23:59:59Z";
  const LAST = "2026-12-01T10:00:00Z";
  const jsonSpan = r => JSON.parse(formatReportJson(r)).timeSpan;

  test("is the earliest and latest timestamp in any input order, errors included", async () => {
    const events = [at("2026-02-01T00:00:00Z"), failure("upstream_5xx", { ts: LAST }), at(FIRST), at("2026-12-01T09:59:59Z")];
    for (const input of [events, [...events].reverse()]) {
      const r = await aggregate(input);
      assert.deepEqual(jsonSpan(r), { first: FIRST, last: LAST });
      assert.match(formatReportHuman(r), /^ {2}timestamps {7}2025-12-31T23:59:59Z \.\. 2026-12-01T10:00:00Z$/m);
    }
  });

  test("ignores excluded and invalid events", async () => {
    const before = "2020-01-01T00:00:00Z";
    const after = "2030-01-01T00:00:00Z";
    const probe = { environment: "test" };
    const invalid = ts => JSON.stringify({ ...compact(), ts, reason: "bogus" });
    const events = [at(before, probe), invalid("2019-01-01T00:00:00Z"), at(LAST), at(FIRST), at(after, probe), invalid("2031-01-01T00:00:00Z")];
    const r = await aggregate(events);
    assert.deepEqual([r.input.excludedByEnvironment, r.input.invalidLines], [2, 2]);
    assert.deepEqual(jsonSpan(r), { first: FIRST, last: LAST });
    assert.doesNotMatch(formatReportHuman(r), /20(19|20|30|31)-/);
    for (const environment of ["test", "all"]) {
      assert.deepEqual(jsonSpan(await aggregate(events, { environment })), { first: before, last: after });
    }
  });

  test("is null and not printed when nothing is counted", async () => {
    for (const events of [[], [at(FIRST, { environment: "test" }), at(LAST, { environment: "test" })]]) {
      const r = await aggregate(events);
      assert.equal(r.input.countedEvents, 0);
      assert.equal(jsonSpan(r), null);
      assert.doesNotMatch(formatReportHuman(r), /timestamps/);
    }
  });

  test("a single timestamp is printed once", async () => {
    const r = await aggregate([at(FIRST)]);
    assert.deepEqual(jsonSpan(r), { first: FIRST, last: FIRST });
    assert.match(formatReportHuman(r), /^ {2}timestamps {7}2025-12-31T23:59:59Z$/m);
  });
});

describe("test separation", () => {
  const probe = { environment: "test" };
  const events = [compact(), original("no_change"), compact(probe), compact({ ...probe, page: "/probe" }), failure("upstream_5xx", probe)];

  test("the default counts production only and surfaces the excluded test events", async () => {
    const r = await aggregate(events);
    assert.equal(r.environment, "production");
    assert.deepEqual(r.input.environments, { production: 2, test: 3 });
    assert.equal(r.input.validEvents, 5);
    assert.equal(r.input.countedEvents, 2);
    assert.equal(r.input.excludedByEnvironment, 3);
    assert.deepEqual([r.totals.compact, r.totals.original, r.totals.errors, r.totals.compactShare], [1, 1, 0, 0.5]);
    assert.deepEqual(r.byPage.map(x => x.page), ["/pricing"]);
    assert.deepEqual([r.byFamily[0].requests, r.byPageFamily.length], [2, 1]);
    assert.match(formatReportHuman(r), /5 lines: 2 counted, 3 excluded \(environment: test\), 0 invalid/);
  });

  test("test and all select their events; excluded pages take no page slot", async () => {
    const only = await aggregate(events, { environment: "test" });
    assert.deepEqual([only.totals.compact, only.totals.original, only.totals.errors], [2, 0, 1]);
    assert.equal(only.input.excludedByEnvironment, 2);
    assert.match(formatReportHuman(only), /2 excluded \(environment: production\)/);
    const all = await aggregate(events, { environment: "all" });
    assert.deepEqual([all.totals.compact, all.totals.original, all.totals.errors], [3, 1, 1]);
    assert.equal(all.input.excludedByEnvironment, 0);
    assert.doesNotMatch(formatReportHuman(all), /excluded/);
    const capped = await aggregate([...events].reverse(), { limits: { maxPages: 1 } });
    assert.equal(capped.input.pagesTruncated, false);
    assert.throws(() => createReportAggregator({ environment: "staging" }), TypeError);
  });
});

describe("bounded streaming", () => {
  test("every chunk size gives the same lines and stats", async () => {
    const input = Buffer.from('{"a":1}\r\n\r\n  \ncaf\u00e9 \u{1f600}\r\nlast');
    for (let size = 1; size <= input.length; size++) {
      const chunks = [];
      for (let i = 0; i < input.length; i += size) chunks.push(new Uint8Array(input.subarray(i, i + size)));
      const { lines, stats } = await readLines(chunks);
      assert.deepEqual(lines, ['{"a":1}', "caf\u00e9 \u{1f600}", "last"], `chunk size ${size}`);
      assert.deepEqual(stats, {
        bytesRead: input.length,
        lines: 3,
        blankLines: 2,
        oversizedLines: 0,
        invalidLines: 0,
        truncated: false,
        truncatedReason: null,
      });
    }
  });

  test("oversized lines are discarded and the next line still parses", async () => {
    const input = `12345678\r\n123456789\n${"x".repeat(50)}\r\nok\n123456789\r\nend`;
    for (const size of [1, 3, 7, 1000]) {
      const chunks = input.match(new RegExp(`[^]{1,${size}}`, "g"));
      const { lines, stats } = await readLines(chunks, { maxLineBytes: 8 });
      assert.deepEqual(lines, ["12345678", "ok", "end"], `chunk size ${size}`);
      assert.equal(stats.oversizedLines, 3);
      assert.equal(stats.invalidLines, 3);
      assert.equal(stats.lines, 6);
    }
  });

  test("a huge line without a newline is not buffered", async () => {
    const chunk = Buffer.alloc(1024 * 1024, 0x78);
    async function* endless() {
      for (let i = 0; i < 64; i++) yield chunk;
      yield Buffer.from("\nok\n");
    }
    globalThis.gc?.();
    const start = process.memoryUsage().arrayBuffers;
    const { lines, stats } = await readLines(endless());
    assert.ok(process.memoryUsage().arrayBuffers - start < 16 * 1024 * 1024, "64 MiB line was not retained");
    assert.deepEqual(lines, ["ok"]);
    assert.equal(stats.oversizedLines, 1);
  });

  test("invalid UTF-8 is counted, not thrown", async () => {
    const { lines, stats } = await readLines([Buffer.from([0x61, 0xff, 0x0a, 0x62, 0x0a])]);
    assert.deepEqual(lines, ["b"]);
    assert.equal(stats.invalidLines, 1);
    assert.equal(stats.oversizedLines, 0);
  });

  test("maxLines counts non-blank lines and flags only real truncation", async () => {
    const exact = await readLines(["a\n\nb\n\n"], { maxLines: 2 });
    assert.equal(exact.stats.truncated, false);
    for (const chunks of [["a\n\nb\n\nc\nd\n"], [..."a\n\nb\n\nc\nd\n"]]) {
      const { lines, stats } = await readLines(chunks, { maxLines: 2 });
      assert.deepEqual(lines, ["a", "b"]);
      assert.equal(stats.lines, 2);
      assert.equal(stats.truncated, true);
      assert.equal(stats.truncatedReason, "max_lines");
      assert.equal(stats.bytesRead, 6);
    }
  });

  test("maxBytes stops the read and drops the cut line", async () => {
    const exact = await readLines(["aa\nbb\n"], { maxBytes: 6 });
    assert.equal(exact.stats.truncated, false);
    let pulled = 0;
    async function* source() {
      for (;;) {
        pulled++;
        yield "aa\nbb\n";
      }
    }
    const { lines, stats } = await readLines(source(), { maxBytes: 10 });
    assert.deepEqual(lines, ["aa", "bb", "aa"]);
    assert.equal(stats.bytesRead, 10);
    assert.equal(stats.truncatedReason, "max_bytes");
    assert.equal(pulled, 2, "stopped pulling input at the limit");
  });

  test("truncation is visible in both outputs", async () => {
    const r = await aggregate([compact(), compact()], { limits: { maxLines: 1 } });
    assert.equal(r.totals.requests, 1);
    assert.equal(JSON.parse(formatReportJson(r)).input.truncatedReason, "max_lines");
    assert.match(formatReportHuman(r), /truncated +yes \(max_lines\)/);
  });
});

describe("bounded cardinality", () => {
  test("pages past maxPages fold into (other), listed last", async () => {
    const events = [compact({ page: "/a" }), compact({ page: "b" })];
    for (let i = 0; i < 50; i++) events.push(compact({ page: `/dropped-${i}` }));
    events.push(compact({ page: "/a" }));
    const r = await aggregate(events, { limits: { maxPages: 2 } });
    assert.deepEqual(r.byPage.map(x => [x.page, x.overflow, x.requests]), [["/a", false, 2], ["b", false, 1], ["(other)", true, 50]]);
    assert.equal(r.byPageFamily.at(-1).page, "(other)");
    assert.equal(r.input.pagesTruncated, true);
    assert.equal(r.input.overflowPageEvents, 50);
    assert.equal(r.totals.requests, 53);
    const human = formatReportHuman(r);
    assert.match(human, /50 events on further pages/);
    assert.ok(!(human + formatReportJson(r)).includes("dropped-"));
  });

  test("regions past maxRegions fold into (other), listed last; events without one take no slot", async () => {
    const events = [compact(), compact({ region: "iad1" }), compact({ region: "sfo1" })];
    for (let i = 0; i < 50; i++) events.push(compact({ region: `dropped-${i}`, processingUs: i }));
    events.push(compact({ region: "iad1" }));
    const r = await aggregate(events, { limits: { maxRegions: 2 } });
    assert.deepEqual(r.byRegion.map(x => [x.region, x.overflow, x.requests]), [
      ["iad1", false, 2],
      ["(unreported)", false, 1],
      ["sfo1", false, 1],
      ["(other)", true, 50],
    ]);
    assert.equal(r.byRegion.at(-1).latency.p50Us, 25);
    assert.deepEqual([r.byScopeFormatRegion.length, r.byScopeFormatRegion.at(-1).region, r.byScopeFormatRegion.at(-1).overflow], [4, "(other)", true]);
    assert.deepEqual([r.input.regionsTruncated, r.input.overflowRegionEvents, r.totals.requests], [true, 50, 54]);
    const human = formatReportHuman(r);
    assert.match(human, /50 events in further regions are grouped as \(other\)/);
    assert.ok(!(human + formatReportJson(r)).includes("dropped-"));

    assert.equal(DEFAULT_LIMITS.maxRegions, 64);
    const many = n => aggregate(Array.from({ length: n }, (_, i) => compact({ region: `r-${i}` })));
    const [full, over] = [await many(64), await many(65)];
    assert.deepEqual([full.input.regionsTruncated, full.byRegion.length], [false, 64]);
    assert.deepEqual([over.input.overflowRegionEvents, over.byRegion.length], [1, 65]);
  });

  test("reasons past maxReasons become a count, per result", async () => {
    const errorReasons = EVENT_REASONS_BY_RESULT.error;
    const events = errorReasons.map(reason => failure(reason));
    events.push(failure(errorReasons[0]), original("no_change"));
    const r = await aggregate(events, { limits: { maxReasons: 3 } });
    assert.equal(Object.keys(r.totals.reasons.error).length, 3);
    assert.equal(r.totals.reasons.error[errorReasons[0]], 2);
    assert.deepEqual(r.totals.overflowReasons, { original: 0, error: 4 });
    assert.deepEqual(r.totals.reasons.original, { no_change: 1 });
    assert.match(formatReportHuman(r), /\(other reasons\) 4/);
  });
});

describe("untrusted input", () => {
  const SECRET = "hunter2-secret";
  const forged = over => ({ ...compact(), ...over });
  const { reason: _, ...withoutReason } = compact();
  const extended = compact({ format: "html", processingUs: 5, region: "iad1", compression: "br", compressedBytesBefore: 10, compressedBytesAfter: 5 });
  const forgedMetrics = over => ({ ...extended, metrics: { ...extended.metrics, ...over } });
  const { region: __, ...metricsWithoutRegion } = extended.metrics;
  const BAD_EVENTS = {
    "wrong schema": forged({ schema: `marque.response.v2-${SECRET}` }),
    "extra key": forged({ cookie: SECRET }),
    "missing key": withoutReason,
    "invalid timestamp": forged({ ts: "2026-02-30T00:00:00Z" }),
    "timestamp text": forged({ ts: SECRET }),
    "unknown environment": forged({ environment: SECRET }),
    "unknown adapter": forged({ adapter: SECRET }),
    "full URL": forged({ page: `https://example.com/${SECRET}` }),
    "query string": forged({ page: `/pricing?token=${SECRET}` }),
    "dot segment": forged({ page: `/a/../${SECRET}` }),
    "HTML in page": forged({ page: `/<b>${SECRET}</b>` }),
    "quote in page": forged({ page: `/"${SECRET}` }),
    "backtick in page": forged({ page: `/\`${SECRET}` }),
    "ANSI escape in page": forged({ page: `/\u001b[31m${SECRET}` }),
    "C1 control in page": forged({ page: `/\u009b31m${SECRET}` }),
    "bidi override in page": forged({ page: `/\u202e${SECRET}` }),
    "bidi isolate in page": forged({ page: `/\u2066${SECRET}` }),
    "long page": forged({ page: `/${SECRET}${"a".repeat(300)}` }),
    "non-string page": forged({ page: [`/${SECRET}`] }),
    "unknown reader": forged({ reader: SECRET }),
    "prototype reader": forged({ reader: "__proto__" }),
    "unknown result": forged({ result: SECRET }),
    "unknown reason": forged({ reason: `session=${SECRET}` }),
    "__proto__ reason": forged({ reason: "__proto__" }),
    "constructor reason": forged({ reason: "constructor" }),
    "compact with error reason": forged({ result: "compact", reason: "upstream_error" }),
    "error with compact reason": { ...failure("upstream_5xx"), reason: "optimized" },
    "negative bytes": forged({ htmlBytesBefore: -1 }),
    "fractional bytes": forged({ htmlBytesAfter: 1.5 }),
    "string bytes": forged({ htmlBytesAfter: "400" }),
    "too many bytes": forged({ htmlBytesBefore: 1_073_741_825 }),
    "error with bytes": { ...failure("upstream_5xx"), htmlBytesBefore: 1, htmlBytesAfter: 1 },
    "null metrics": { ...extended, metrics: null },
    "text metrics": { ...extended, metrics: SECRET },
    "wrong metrics schema": forgedMetrics({ schema: `marque.metrics.v2-${SECRET}` }),
    "extra metrics key": forgedMetrics({ cookie: SECRET }),
    "missing metrics key": { ...extended, metrics: metricsWithoutRegion },
    "unknown format": forgedMetrics({ format: SECRET }),
    "Markdown original": { ...original("no_change", { format: "html" }), metrics: { ...extended.metrics, format: "markdown" } },
    "negative processing time": forgedMetrics({ processingUs: -1 }),
    "fractional processing time": forgedMetrics({ processingUs: 1.5 }),
    "processing time over the limit": forgedMetrics({ processingUs: MAX_PROCESSING_US + 1 }),
    "region that looks like overflow": forgedMetrics({ region: "(other)" }),
    "uppercase region": forgedMetrics({ region: SECRET.toUpperCase() }),
    "ANSI escape in region": forgedMetrics({ region: `\u001b[31m${SECRET}` }),
    "unknown compression": forgedMetrics({ compression: SECRET }),
    "sizes without a codec": forgedMetrics({ compression: null }),
    "codec without a size": forgedMetrics({ compressedBytesAfter: null }),
    "too many compressed bytes before": forgedMetrics({ compressedBytesBefore: 1_073_741_825 }),
    "too many compressed bytes after": forgedMetrics({ compressedBytesAfter: 1_073_741_825 }),
    "error with compressed bytes": { ...failure("upstream_5xx"), metrics: { ...extended.metrics, format: null } },
    null: null,
    array: [SECRET],
    string: SECRET,
  };

  test("the aggregator rejects each bad event without changing state", () => {
    const aggregator = createReportAggregator({ environment: "all" });
    for (const [name, event] of Object.entries(BAD_EVENTS)) {
      assert.equal(aggregator.add(event), false, name);
      assert.equal(aggregator.addLine(JSON.stringify(event)), false, name);
    }
    const r = aggregator.finalize();
    assert.equal(r.input.validEvents, 0);
    assert.equal(r.totals.requests, 0);
    assert.deepEqual([r.byPage, r.byFamily, r.byPageFamily, r.byFormat, r.byRegion, r.byScopeFormatRegion], [[], [], [], [], [], []]);
    assert.deepEqual([r.input.baseV1Events, r.input.extendedV1Events, r.totals.latency.measured], [0, 0, 0]);
    for (const page of ["/", "/.well-known/a..b", "pricing", "Plans_v2.1"]) assert.equal(aggregator.add(compact({ page })), true, page);
    assert.equal(aggregator.add(compact({ htmlBytesBefore: 1_073_741_824, htmlBytesAfter: 0 })), true);
    assert.equal(aggregator.add(extended), true);
    assert.equal(aggregator.add(forgedMetrics({ compressedBytesBefore: 1_073_741_824, compressedBytesAfter: 1_073_741_824 })), true);
    assert.equal(aggregator.finalize().totals.estimatedCompressedBytes.br.before, 1_073_741_834);
  });

  test("a getter that changes its answer after validation cannot change the counts", () => {
    /** `source` with `key` read as each of `values` in turn, then as the last one. */
    const shifting = (source, key, values) => {
      let reads = 0;
      return Object.defineProperty({ ...source }, key, { enumerable: true, get: () => values[Math.min(reads++, values.length - 1)] });
    };
    const inMetrics = (key, values) => ({ ...extended, metrics: shifting(extended.metrics, key, values) });
    const aggregator = createReportAggregator();
    assert.equal(aggregator.add(extended), true);
    const before = aggregator.finalize();
    for (const [name, event] of Object.entries({
      processingUs: inMetrics("processingUs", [5, NaN]),
      region: inMetrics("region", ["iad1", `(${SECRET})`]),
      format: inMetrics("format", ["html", "__proto__"]),
      compression: inMetrics("compression", ["br", null]),
      compressedBytesAfter: inMetrics("compressedBytesAfter", [5, "5"]),
      htmlBytesBefore: shifting(extended, "htmlBytesBefore", [1000, "1000"]),
      result: shifting(extended, "result", ["compact", "constructor"]),
      metrics: shifting(extended, "metrics", [extended.metrics, null]),
    })) {
      assert.equal(aggregator.add(event), false, name);
      assert.deepEqual(aggregator.finalize(), before, name);
    }

    // Whenever the value turns bad, the event is either refused or counted with the good one.
    for (let good = 1; good <= 12; good++) {
      const fresh = createReportAggregator();
      const added = fresh.add(inMetrics("processingUs", [...Array(good).fill(5), NaN]));
      const { requests, latency } = fresh.finalize().totals;
      assert.deepEqual([requests, latency.measured, latency.p50Us], added ? [1, 1, 5] : [0, 0, null], `${good} good reads`);
      if (good === 12) assert.equal(added, true);
    }
  });

  test("rejected lines are counted and never echoed", async () => {
    const own = JSON.stringify(compact()).slice(1);
    const lines = [
      ...Object.values(BAD_EVENTS).map(event => JSON.stringify(event)),
      `{"broken": "${SECRET}`,
      `<html>${SECRET}</html>`,
      `{"__proto__":{"polluted":"${SECRET}"},${own}`,
      `{"constructor":{"prototype":{"polluted":"${SECRET}"}},${own}`,
      `{"x":"${SECRET}${"x".repeat(DEFAULT_LIMITS.maxLineBytes)}"}`,
      Buffer.concat([Buffer.from(`{"page":"${SECRET}`), Buffer.from([0xff]), Buffer.from('"}')]),
    ];
    const stdin = () => [...lines, line(compact())].flatMap(l => [l, "\n"]);
    const json = await report(["--json"], { stdin: stdin() });
    const human = await report(["-"], { stdin: stdin() });
    assert.equal(json.code, 0);
    assert.equal(human.code, 0);
    const { input, totals } = JSON.parse(json.out);
    assert.equal(input.invalidLines, lines.length);
    assert.equal(input.oversizedLines, 1);
    assert.equal(input.validEvents, 1);
    assert.equal(input.lines, lines.length + 1);
    assert.equal(totals.requests, 1);
    for (const text of [json.out, json.err, human.out, human.err]) {
      assert.doesNotMatch(text, /hunter2|polluted|__proto__|constructor|<\w/);
      assert.doesNotMatch(text, /[^\n\x20-\x7e]/);
    }
    assert.equal({}.polluted, undefined);
  });
});

test("output does not depend on input order", async () => {
  const lines = [];
  // Each result walks its own reason list, so the reason does not depend on the result selector.
  const { original: originalReasons, error: errorReasons } = EVENT_REASONS_BY_RESULT;
  let originalIdx = 0;
  let errorIdx = 0;
  const builders = [
    compact,
    over => original(originalReasons[originalIdx++ % originalReasons.length], over),
    over => failure(errorReasons[errorIdx++ % errorReasons.length], over),
  ];
  for (let i = 0; i < 60; i++) {
    const over = { ts: `2026-12-01T09:00:${String((i * 7) % 60).padStart(2, "0")}Z`, page: `/p${i % 7}`, reader: READER_FAMILIES[i % 3], environment: i % 11 === 0 ? "test" : "production" };
    if (i % 5 > 1) {
      // Repeated and distinct times, so ties and both quantiles are covered.
      Object.assign(over, { processingUs: i % 5 === 2 ? null : (i * 37) % 23, region: ["iad1", "sfo1", null][i % 3], format: i % 2 ? "markdown" : "html" });
      if (i % 4 === 0) Object.assign(over, { compression: i % 8 ? "br" : "gzip", compressedBytesBefore: 100 + i, compressedBytesAfter: 120 - i });
    }
    lines.push(line(builders[(i % 4) % 3](over)));
  }
  lines.push("not json");
  const expected = await aggregate(lines);
  // Guard the fixture: a reason invalid for its result would collapse to a default.
  for (const result of ["original", "error"]) {
    const reasons = Object.keys(expected.totals.reasons[result]);
    assert.ok(reasons.length >= 4, `${result} has several distinct reasons`);
    for (const reason of reasons) assert.ok(EVENT_REASONS_BY_RESULT[result].includes(reason), `${result}/${reason}`);
  }
  assert.ok(expected.input.baseV1Events > 0 && expected.input.extendedV1Events > 0 && expected.totals.latency.measured > 10);
  assert.ok(expected.totals.estimatedCompressedBytes.br.measured > 0 && expected.totals.estimatedCompressedBytes.gzip.measured > 0);
  // Fixed permutations: reversed, and a stride coprime to the length.
  for (const shuffled of [[...lines].reverse(), lines.map((_, i) => lines[(i * 17) % lines.length])]) {
    const r = await aggregate(shuffled);
    assert.equal(formatReportJson(r), formatReportJson(expected));
    assert.equal(formatReportHuman(r), formatReportHuman(expected));
  }
});

describe("agent observations and enriched reader events", () => {
  const HEADING = "Agent observations (marque.agent_observation.v1, separate from historical reader totals)";
  const agent = (family, kind, verification, prefersMarkdown) =>
    ({ schema: EVENT_AGENT_SCHEMA, family, kind, verification, prefersMarkdown });
  const GPTBOT = agent("GPTBot", "training", "claimed", false);
  const GOOGLE = agent("Google-Agent", "browser", "verified", true);
  const FIRECRAWL = agent("FirecrawlAgent", "fetcher", "claimed", true);
  const ANONYMOUS = agent(null, "unknown", "unknown", true);
  const metrics = over => ({
    schema: EVENT_METRICS_SCHEMA,
    format: null,
    processingUs: null,
    region: null,
    compression: null,
    compressedBytesBefore: null,
    compressedBytesAfter: null,
    ...over,
  });
  const observed = (over = {}) => ({
    schema: AGENT_OBSERVATION_SCHEMA,
    ts: "2026-12-01T09:00:00Z",
    environment: "production",
    adapter: "vercel",
    page: "/pricing",
    agent: FIRECRAWL,
    result: "compact",
    reason: "optimized",
    format: "markdown",
    htmlBytesBefore: 1000,
    htmlBytesAfter: 100,
    ...over,
  });
  const observedOriginal = (reason, over = {}) =>
    observed({ result: "original", reason, format: "html", htmlBytesBefore: 700, htmlBytesAfter: 700, ...over });
  const observedError = (reason, over = {}) =>
    observed({ result: "error", reason, format: null, htmlBytesBefore: null, htmlBytesAfter: null, ...over });
  /** A reader event with `agent` and the `format` it then needs, which any `metrics` must repeat. */
  const enriched = (event, verification, prefersMarkdown, format = event.metrics ? event.metrics.format : event.result === "error" ? null : "html") =>
    ({ ...event, agent: agent(event.reader, "reader", verification, prefersMarkdown), format });
  /** The same reader event as a log without agents has it. */
  const unenriched = ({ agent: _agent, format: _format, ...event }) => event;

  /** line() for either schema. */
  function anyLine(event) {
    const text = serializeAnalyticsEvent(event);
    assert.notEqual(text, null, "fixture is a valid event");
    return text;
  }
  const aggregateAny = (events, options) => aggregate(events.map(anyLine), options);

  const READER_TABLES = ["byPage", "byFamily", "byPageFamily", "byFormat", "byRegion", "byScopeFormatRegion"];
  const OBSERVATION_TABLES = ["byAgent", "byKind", "byVerification", "byPage", "byPageAgent", "byFormat", "byRegion"];
  const readerPart = r => Object.fromEntries(["totals", ...READER_TABLES].map(key => [key, r[key]]));
  const marks = ({ requested, notRequested }) => [requested, notRequested];
  const counts = x => [x.compact, x.original, x.errors];
  /** The cells of one human table. */
  const cells = (human, title) => {
    const lines = human.split("\n");
    const start = lines.indexOf(title);
    assert.notEqual(start, -1, title);
    return lines.slice(start + 1, lines.indexOf("", start)).map(l => l.trim().split(/ {2,}/));
  };

  // All four shapes of marque.response.v1. The /docs event has a format and no `metrics`.
  const timing = { processingUs: 900, region: "iad1", format: "html" };
  const readers = [
    compact(),
    original("no_change", { ...timing, reader: "ChatGPT-User" }),
    enriched(compact({ page: "/docs" }), "claimed", false),
    enriched(compact({ ...timing, processingUs: 1100, format: "markdown" }), "verified", true),
    failure("upstream_5xx"),
  ];
  // Both shapes of marque.agent_observation.v1.
  const observations = [
    observed(),
    observed({ agent: GOOGLE, metrics: metrics({ format: "markdown", processingUs: 200, region: "sfo1", compression: "br", compressedBytesBefore: 300, compressedBytesAfter: 60 }) }),
    observedOriginal("crawler_not_eligible", { agent: GPTBOT }),
    observedOriginal("crawler_not_eligible", { agent: GPTBOT, page: "/docs", format: null, htmlBytesBefore: null, htmlBytesAfter: null }),
    observedOriginal("markdown_unavailable", { agent: ANONYMOUS, metrics: metrics({ format: "html", processingUs: 400 }) }),
    observedError("upstream_timeout", { agent: GPTBOT }),
  ];

  test("a mixed log keeps every historical reader number", async () => {
    const [plain, r] = [await aggregateAny(readers.map(unenriched)), await aggregateAny([...observations, ...readers])];
    assert.equal(r.input.invalidLines, 0);
    // Observations change nothing at all in the reader part.
    assert.deepEqual(readerPart(r), readerPart(await aggregateAny(readers)));
    // The `agent` fields change only which formats are known.
    const withoutFormats = ({ byFormat: _byFormat, byScopeFormatRegion: _byScope, ...part }) =>
      JSON.parse(JSON.stringify(part, (key, value) => (key === "formats" ? undefined : value)));
    assert.deepEqual(withoutFormats(readerPart(r)), withoutFormats(readerPart(plain)));
    assert.deepEqual(plain.totals.formats, { html: 1, markdown: 1, unreported: 3 });
    assert.deepEqual(r.totals.formats, { html: 2, markdown: 1, unreported: 2 });
    assert.deepEqual(plain.byFormat.map(x => [x.format, ...counts(x)]), [["(unreported)", 2, 0, 1], ["html", 0, 1, 0], ["markdown", 1, 0, 0]]);
    assert.deepEqual(r.byFormat.map(x => [x.format, ...counts(x)]), [["(unreported)", 1, 0, 1], ["html", 1, 1, 0], ["markdown", 1, 0, 0]]);
    assert.deepEqual([...counts(r.totals), r.totals.compactShare], [3, 1, 1, 0.75]);
    assert.deepEqual(r.byPage.map(x => [x.page, x.requests]), [["/pricing", 4], ["/docs", 1]]);
    assert.deepEqual(r.byFamily.map(x => [x.family, x.requests]), [["Claude-User", 4], ["ChatGPT-User", 1]]);
    assert.equal(r.eventSchema, EVENT_SCHEMA);

    const { input } = r;
    assert.deepEqual([input.lines, input.validEvents, input.countedEvents], [11, 11, 11]);
    assert.deepEqual([input.readerEvents, input.agentObservationEvents, input.agentEnrichedReaderEvents], [5, 6, 2]);
    assert.deepEqual([input.baseV1Events, input.extendedV1Events, input.agentObservationMetricsEvents], [3, 2, 2]);
    assert.deepEqual(r.readerAgentSignals, {
      events: 2,
      prefersMarkdown: { requested: 1, notRequested: 1 },
      verifications: { verified: 1, claimed: 1, unknown: 0 },
    });
  });

  test("a reader event with conflicting agent signals keeps its reader and counts as unknown", async () => {
    const r = await aggregateAny([{ ...compact(), agent: agent(null, "unknown", "unknown", false), format: "html" }]);
    assert.deepEqual([r.input.invalidLines, r.input.agentEnrichedReaderEvents, r.input.agentObservationEvents], [0, 1, 0]);
    assert.deepEqual(r.byFamily.map(x => [x.family, x.requests]), [["Claude-User", 1]]);
    assert.deepEqual(r.readerAgentSignals.verifications, { verified: 0, claimed: 0, unknown: 1 });
  });

  test("a reader event with a format and no metrics reports the format and claims no measurement", async () => {
    const { schema: _schema, ...claude } = agent("Claude-User", "reader", "claimed", true);
    // As createEvent() builds them: the format alone adds no `metrics`.
    const events = [
      compact({ agent: claude, format: "markdown" }),
      compact({ agent: claude, format: "markdown" }),
      original("no_change", { agent: claude, format: "html" }),
      failure("upstream_5xx", { agent: claude, format: null }),
    ];
    for (const event of events) assert.deepEqual([Object.hasOwn(event, "metrics"), Object.hasOwn(event, "format")], [false, true]);
    const r = await aggregateAny(events);
    const { input } = r;
    assert.deepEqual([input.validEvents, input.invalidLines, input.readerEvents, input.agentEnrichedReaderEvents], [4, 0, 4, 4]);
    assert.deepEqual([input.baseV1Events, input.extendedV1Events], [4, 0]);
    assert.deepEqual(input.metricsCoverage, { eventsWithMetrics: 0, formatReported: 3, latencyMeasured: 0, regionReported: 0, compressedEstimated: 0 });
    assert.deepEqual(r.totals.formats, { html: 1, markdown: 2, unreported: 1 });
    assert.deepEqual(r.byFormat.map(x => [x.format, ...counts(x)]), [["markdown", 2, 0, 0], ["(unreported)", 0, 0, 1], ["html", 0, 1, 0]]);
    assert.deepEqual(r.byScopeFormatRegion.map(x => [x.adapter, x.result, x.format, x.region, x.requests]), [
      ["cloudflare", "compact", "markdown", "(unreported)", 2],
      ["cloudflare", "error", "(unreported)", "(unreported)", 1],
      ["cloudflare", "original", "html", "(unreported)", 1],
    ]);

    // Next to the text without agents there are two more lines, and no empty measurements.
    const human = formatReportHuman(r);
    const added = "  formats          html 1, markdown 2, unreported 1\n" +
      "  reader signals   4 events; prefers Markdown: requested 4, not requested 0; verification: verified 0, claimed 4, unknown 0\n";
    assert.ok(human.includes(added));
    assert.equal(human.replace(added, ""), formatReportHuman(await aggregateAny(events.map(unenriched))));
    assert.doesNotMatch(human, /latency|est\. compressed|metrics coverage|^By region$|p50/im);
  });

  test("a reader event has a format exactly when it has an agent, and metrics repeat it", async () => {
    const both = enriched({ ...compact(), metrics: metrics({ format: "markdown" }) }, "claimed", true);
    const r = await aggregateAny([both]);
    assert.deepEqual([r.input.validEvents, r.input.baseV1Events, r.input.extendedV1Events], [1, 0, 1]);
    assert.deepEqual(r.totals.formats, { html: 0, markdown: 1, unreported: 0 }); // Counted once.

    const { format: _format, ...noFormat } = both;
    const { agent: _agent, ...noAgent } = both;
    const noMetrics = enriched(compact(), "claimed", true);
    const forged = {
      "metrics with another format": { ...both, format: "html" },
      "a format only in metrics": { ...both, format: null },
      "a format missing in metrics": { ...both, metrics: metrics() },
      "no format": noFormat,
      "no format and no metrics": { ...compact(), agent: both.agent },
      "no agent": noAgent,
      "no agent and no metrics": { ...compact(), format: "html" },
    };
    assert.equal(createReportAggregator().add(noMetrics), true);
    for (const [name, event] of Object.entries(forged)) {
      const rejected = await aggregate([JSON.stringify(event)]);
      assert.deepEqual([rejected.input.invalidLines, rejected.input.validEvents, rejected.totals.requests], [1, 0, 0], name);
      assert.equal(createReportAggregator().add(event), false, name);
    }
  });

  test("an observation with conflicting agents is counted as unknown", async () => {
    const AMBIGUOUS = agent(null, "unknown", "unknown", false);
    const r = await aggregateAny([observedOriginal("ambiguous_agent", { agent: AMBIGUOUS }), compact()]);
    assert.deepEqual([r.input.invalidLines, r.input.agentObservationEvents, r.input.readerEvents, r.totals.requests], [0, 1, 1, 1]);
    const { totals, byAgent } = r.agentObservations;
    assert.deepEqual(counts(totals), [0, 1, 0]);
    assert.deepEqual(marks(totals.prefersMarkdown), [0, 1]);
    assert.deepEqual(totals.verifications, { verified: 0, claimed: 0, unknown: 1 });
    assert.deepEqual(totals.reasons.original, { ambiguous_agent: 1 });
    assert.deepEqual(byAgent.map(x => [x.family, x.kind, x.verification, x.requests]), [["(unknown)", "unknown", "unknown", 1]]);
    assert.deepEqual(cells(formatReportHuman(r), "Observed reasons"), [["original", "ambiguous_agent 1"]]);
    // Only that reason, on an original, needs no signal.
    assert.equal(createReportAggregator().add(observedOriginal("crawler_not_eligible", { agent: AMBIGUOUS })), false);
    assert.equal(createReportAggregator().add(observed({ agent: AMBIGUOUS, reason: "ambiguous_agent" })), false);
  });

  test("observation totals and tables are exact", async () => {
    const { agentObservations } = await aggregateAny([...readers, ...observations]);
    const { schema, totals, ...tables } = agentObservations;
    assert.equal(schema, AGENT_OBSERVATION_SCHEMA);
    assert.deepEqual(totals, {
      prefersMarkdown: { requested: 3, notRequested: 3 },
      requests: 6,
      delivered: 5,
      compact: 2,
      original: 3,
      compactShare: 0.4,
      errors: 1,
      bytes: { before: 3400, after: 1600, saved: 1800, percentSaved: 52.9, measured: 4, unmeasured: 1 },
      formats: { html: 2, markdown: 2, unreported: 2 },
      latency: { measured: 2, unmeasured: 4, zeroUsSamples: 0, p50Us: 400, p95Us: 400, p50Ms: 0.4, p95Ms: 0.4 },
      estimatedCompressedBytes: {
        br: { before: 300, after: 60, saved: 240, percentSaved: 80, measured: 1 },
        gzip: { before: 0, after: 0, saved: 0, percentSaved: null, measured: 0 },
        unmeasured: 4,
      },
      reasons: { original: { crawler_not_eligible: 2, markdown_unavailable: 1 }, error: { upstream_timeout: 1 } },
      overflowReasons: { original: 0, error: 0 },
      verifications: { verified: 1, claimed: 4, unknown: 1 },
    });

    const { byAgent, byKind, byVerification, byPage, byPageAgent, byFormat, byRegion } = tables;
    assert.deepEqual(Object.keys(tables), OBSERVATION_TABLES);
    assert.deepEqual(byAgent.map(x => [x.family, x.kind, x.verification, ...marks(x.prefersMarkdown), ...counts(x)]), [
      ["GPTBot", "training", "claimed", 0, 3, 0, 2, 1],
      ["(unknown)", "unknown", "unknown", 1, 0, 0, 1, 0],
      ["FirecrawlAgent", "fetcher", "claimed", 1, 0, 1, 0, 0],
      ["Google-Agent", "browser", "verified", 1, 0, 1, 0, 0],
    ]);
    assert.deepEqual(byKind.map(x => [x.kind, ...marks(x.prefersMarkdown), x.requests]), [
      ["training", 0, 3, 3],
      ["browser", 1, 0, 1],
      ["fetcher", 1, 0, 1],
      ["unknown", 1, 0, 1],
    ]);
    assert.deepEqual(byVerification.map(x => [x.verification, ...marks(x.prefersMarkdown), x.requests]), [
      ["claimed", 1, 3, 4],
      ["unknown", 1, 0, 1],
      ["verified", 1, 0, 1],
    ]);
    assert.deepEqual(byPage.map(x => [x.page, x.overflow, x.requests]), [["/pricing", false, 5], ["/docs", false, 1]]);
    assert.deepEqual(byPageAgent.map(x => [x.page, x.overflow, x.family, x.kind, x.verification, x.requests]), [
      ["/pricing", false, "GPTBot", "training", "claimed", 2],
      ["/docs", false, "GPTBot", "training", "claimed", 1],
      ["/pricing", false, "(unknown)", "unknown", "unknown", 1],
      ["/pricing", false, "FirecrawlAgent", "fetcher", "claimed", 1],
      ["/pricing", false, "Google-Agent", "browser", "verified", 1],
    ]);
    assert.deepEqual(byFormat.map(x => [x.format, x.requests]), [["(unreported)", 2], ["html", 2], ["markdown", 2]]);
    assert.deepEqual(byRegion.map(x => [x.region, x.overflow, x.requests]), [["(unreported)", false, 5], ["sfo1", false, 1]]);
    for (const [name, rows] of Object.entries(tables)) {
      assert.equal(rows.reduce((sum, x) => sum + x.requests, 0), totals.requests, name);
    }
  });

  test("one family is split by verification", async () => {
    const claimed = { ...GOOGLE, verification: "claimed", prefersMarkdown: false };
    const { agentObservations } = await aggregateAny([observed({ agent: GOOGLE }), observed({ agent: claimed }), observed({ agent: { ...GOOGLE, prefersMarkdown: false } })]);
    assert.deepEqual(agentObservations.byAgent.map(x => [x.family, x.verification, ...marks(x.prefersMarkdown)]), [
      ["Google-Agent", "verified", 1, 1],
      ["Google-Agent", "claimed", 0, 1],
    ]);
  });

  test("a log of observations alone leaves the reader report empty", async () => {
    const late = "2026-12-02T00:00:00Z";
    const r = await aggregateAny([observed({ ts: late }), observed()]);
    assert.deepEqual([r.totals.requests, r.totals.compactShare, r.input.readerEvents, r.input.baseV1Events], [0, null, 0, 0]);
    for (const table of READER_TABLES) assert.deepEqual(r[table], [], table);
    assert.deepEqual([r.agentObservations.totals.requests, r.agentObservations.totals.compactShare], [2, 1]);
    assert.deepEqual(r.timeSpan, { first: "2026-12-01T09:00:00Z", last: late });
    const human = formatReportHuman(r);
    assert.match(human, /^ {2}timestamps +2026-12-01T09:00:00Z \.\. 2026-12-02T00:00:00Z$/m);
    assert.match(human, /^ {2}share +n\/a = /m);
    assert.doesNotMatch(human, /^By |^Observed reasons|latency|est\. compressed/m);
    assert.ok(human.includes(`\n${HEADING}\n`));
  });

  test("a log of reader events alone has empty observations and signals", async () => {
    const r = await aggregateAny([compact(), original("no_change", timing), failure("upstream_5xx")]);
    assert.equal(r.agentObservations.totals.requests, 0);
    for (const table of OBSERVATION_TABLES) assert.deepEqual(r.agentObservations[table], [], table);
    assert.deepEqual(r.readerAgentSignals, {
      events: 0,
      prefersMarkdown: { requested: 0, notRequested: 0 },
      verifications: { verified: 0, claimed: 0, unknown: 0 },
    });
    assert.deepEqual([r.input.readerEvents, r.input.baseV1Events, r.input.extendedV1Events], [3, 2, 1]);
  });

  test("the environment filter covers observations; excluded ones take no slot", async () => {
    const probe = over => observed({ environment: "test", ts: "2020-01-01T00:00:00Z", ...over });
    const events = [
      probe({ page: "/probe", metrics: metrics({ format: "markdown", region: "test-1" }) }),
      probe(),
      compact(),
      observed({ metrics: metrics({ format: "markdown", region: "iad1" }) }),
    ];
    const r = await aggregateAny(events, { limits: { maxPages: 1, maxRegions: 1 } });
    assert.deepEqual(r.input.environments, { production: 2, test: 2 });
    assert.deepEqual([r.input.validEvents, r.input.countedEvents, r.input.excludedByEnvironment], [4, 2, 2]);
    assert.deepEqual([r.input.agentObservationEvents, r.input.agentObservationMetricsEvents], [1, 1]);
    assert.deepEqual([r.input.agentObservationPagesTruncated, r.input.agentObservationRegionsTruncated], [false, false]);
    assert.deepEqual(r.agentObservations.byPage.map(x => x.page), ["/pricing"]);
    assert.deepEqual(r.agentObservations.byRegion.map(x => x.region), ["iad1"]);
    assert.equal(r.timeSpan.first, "2026-12-01T09:00:00Z");

    const only = await aggregateAny(events, { environment: "test" });
    assert.deepEqual([only.totals.requests, only.agentObservations.totals.requests, only.input.excludedByEnvironment], [0, 2, 2]);
    const all = await aggregateAny(events, { environment: "all" });
    assert.deepEqual([all.totals.requests, all.agentObservations.totals.requests, all.input.excludedByEnvironment], [1, 3, 0]);

    const none = await aggregateAny([compact(), probe()]);
    assert.deepEqual([none.input.agentObservationEvents, none.input.excludedByEnvironment], [0, 1]);
    assert.doesNotMatch(formatReportHuman(none), /observ/i);
  });

  test("observation pages, regions and reasons are bounded apart from reader ones", async () => {
    const at = (name, over) => observed({ page: `/${name}`, metrics: metrics({ format: "markdown", region: name }), ...over });
    const events = [at("a1"), at("b1")];
    for (let i = 0; i < 50; i++) events.push(at(`dropped-${i}`));
    events.push(at("a1"), compact({ page: "/r1", region: "r1" }), compact({ page: "/r2", region: "r2" }));
    const r = await aggregateAny(events, { limits: { maxPages: 2, maxRegions: 2 } });
    const { byPage, byPageAgent, byRegion } = r.agentObservations;
    assert.deepEqual(byPage.map(x => [x.page, x.overflow, x.requests]), [["/a1", false, 2], ["/b1", false, 1], ["(other)", true, 50]]);
    assert.deepEqual(byRegion.map(x => [x.region, x.overflow, x.requests]), [["a1", false, 2], ["b1", false, 1], ["(other)", true, 50]]);
    assert.deepEqual([byPageAgent.length, byPageAgent.at(-1).page, byPageAgent.at(-1).overflow], [3, "(other)", true]);
    const { input } = r;
    assert.deepEqual([input.agentObservationPagesTruncated, input.agentObservationOverflowPageEvents], [true, 50]);
    assert.deepEqual([input.agentObservationRegionsTruncated, input.agentObservationOverflowRegionEvents], [true, 50]);
    assert.deepEqual([input.pagesTruncated, input.overflowPageEvents, input.regionsTruncated, input.overflowRegionEvents], [false, 0, false, 0]);
    assert.deepEqual([r.byPage.map(x => x.page), r.byRegion.map(x => x.region)], [["/r1", "/r2"], ["r1", "r2"]]);
    const human = formatReportHuman(r);
    const [readerText, observationText] = human.split(HEADING);
    assert.doesNotMatch(readerText, /truncated/);
    assert.match(observationText, /50 events on further pages/);
    assert.match(observationText, /50 events in further regions/);
    assert.ok(!(human + formatReportJson(r)).includes("dropped-"));

    // The other way round: a reader overflow does not touch the observation tables.
    const reversed = await aggregateAny([compact({ page: "/r1" }), compact({ page: "/r2" }), observed({ page: "/a" })], { limits: { maxPages: 1 } });
    assert.deepEqual([reversed.input.overflowPageEvents, reversed.input.agentObservationOverflowPageEvents], [1, 0]);

    const reasons = await aggregateAny(AGENT_OBSERVATION_EXTRA_REASONS.map(reason => observedOriginal(reason)), { limits: { maxReasons: 3 } });
    assert.equal(Object.keys(reasons.agentObservations.totals.reasons.original).length, 3);
    assert.deepEqual(reasons.agentObservations.totals.overflowReasons, { original: AGENT_OBSERVATION_EXTRA_REASONS.length - 3, error: 0 });
    assert.deepEqual(reasons.totals.overflowReasons, { original: 0, error: 0 });
    assert.match(formatReportHuman(reasons), /^Observed reasons\n {2}original .*\(other reasons\) 4$/m);
  });

  test("every reason in the contract has its own count under the default limits", async () => {
    const all = AGENT_OBSERVATION_REASONS_BY_RESULT.original;
    assert.ok(all.includes("crawler_not_eligible") && AGENT_OBSERVATION_EXTRA_REASONS.every(reason => all.includes(reason)));
    assert.equal(DEFAULT_LIMITS.maxReasons, 64);
    for (const reasons of Object.values(AGENT_OBSERVATION_REASONS_BY_RESULT)) assert.ok(DEFAULT_LIMITS.maxReasons >= reasons.length);

    const events = all.map(reason => observedOriginal(reason));
    const { agentObservations: { totals } } = await aggregateAny(events);
    assert.deepEqual(totals.reasons.original, Object.fromEntries(all.map(reason => [reason, 1])));
    assert.equal(totals.overflowReasons.original, 0);

    const { agentObservations: { totals: capped } } = await aggregateAny(events, { limits: { maxReasons: 5 } });
    assert.deepEqual(Object.keys(capped.reasons.original).sort(), all.slice(0, 5).sort());
    assert.equal(capped.overflowReasons.original, all.length - 5);
  });

  describe("metrics coverage", () => {
    const coverage = (eventsWithMetrics, formatReported, latencyMeasured, regionReported, compressedEstimated) =>
      ({ eventsWithMetrics, formatReported, latencyMeasured, regionReported, compressedEstimated });
    // `metrics` with a format or null, and nothing measured.
    const formatOnly = [
      enriched({ ...compact(), metrics: metrics({ format: "html" }) }, "claimed", false),
      enriched({ ...compact(), metrics: metrics({ format: "markdown" }) }, "claimed", true),
      enriched({ ...original("no_change"), metrics: metrics() }, "claimed", false),
    ];
    const sizes = { compression: "br", compressedBytesBefore: 300, compressedBytesAfter: 60 };
    const timed = observed({ metrics: metrics({ format: "markdown", processingUs: 200, region: "sfo1", ...sizes }) });
    const NOISE = /latency|n\/a, p95|est\. compressed|p50 ms|timed +p50|^By region$|^Latency: |^Est\. compressed/m;
    const split = r => formatReportHuman(r).split(`\n${HEADING}\n`);

    test("format-only metrics print the formats and their coverage, not empty measurements", async () => {
      const r = await aggregateAny([...formatOnly, observed(), observedOriginal("crawler_not_eligible")]);
      assert.deepEqual(r.input.metricsCoverage, coverage(3, 2, 0, 0, 0));
      assert.deepEqual(r.input.agentObservationMetricsCoverage, coverage(0, 2, 0, 0, 0));
      assert.deepEqual(JSON.parse(formatReportJson(r)).input.metricsCoverage, r.input.metricsCoverage);
      assert.deepEqual([r.input.baseV1Events, r.input.extendedV1Events], [0, 3]);
      assert.deepEqual([r.totals.latency.unmeasured, r.byRegion.map(x => x.region)], [3, ["(unreported)"]]);

      const human = formatReportHuman(r);
      const [readerText, observationText] = split(r);
      assert.match(readerText, /^ {2}formats +html 1, markdown 1, unreported 1$/m);
      assert.match(readerText, /^ {2}metrics coverage +format only \(2\/3 with format, 0 timed, 0 with region, 0 compressed\)$/m);
      assert.deepEqual(cells(human, "By format"), [
        ["format", "compact", "original", "errors", "decoded bytes"],
        ["(unreported)", "0", "1", "0", "500 -> 500"],
        ["html", "1", "0", "0", "1,000 -> 400"],
        ["markdown", "1", "0", "0", "1,000 -> 400"],
      ]);
      assert.doesNotMatch(human, NOISE);
      assert.match(observationText, /^ {2}formats +html 1, markdown 1, unreported 0$/m);
      assert.doesNotMatch(observationText, /metrics coverage/);
    });

    test("observations with format-only or region-only metrics print their coverage alone", async () => {
      const plain = await aggregateAny([observed({ metrics: metrics({ format: "markdown" }) }), observed()]);
      assert.deepEqual(plain.input.agentObservationMetricsCoverage, coverage(1, 2, 0, 0, 0));
      assert.match(split(plain)[1], /^ {2}metrics coverage +format only \(2\/2 with format, 0 timed, 0 with region, 0 compressed\)$/m);
      assert.doesNotMatch(formatReportHuman(plain), NOISE);

      const regional = await aggregateAny([observed({ metrics: metrics({ format: "markdown", region: "iad1" }) }), observed()]);
      assert.deepEqual(regional.input.agentObservationMetricsCoverage, coverage(1, 2, 0, 1, 0));
      assert.match(split(regional)[1], /^ {2}metrics coverage +1\/2 with metrics, 0\/2 timed, 1\/2 with region, 0\/2 compressed$/m);
      assert.doesNotMatch(formatReportHuman(regional), NOISE);
    });

    test("timed observations next to format-only readers print measurements and notes in their own section", async () => {
      const r = await aggregateAny([...formatOnly, timed, observed()]);
      assert.deepEqual(r.input.metricsCoverage, coverage(3, 2, 0, 0, 0));
      assert.deepEqual(r.input.agentObservationMetricsCoverage, coverage(1, 2, 1, 1, 1));
      const [readerText, observationText] = split(r);
      assert.doesNotMatch(readerText, NOISE);
      assert.match(observationText, /^ {2}metrics coverage +1\/2 with metrics, 1\/2 timed, 1\/2 with region, 1\/2 compressed$/m);
      assert.match(observationText, /^ {2}latency +p50 0\.20 ms \(200 us\), .* 1 measured \(0 at 0 us\), 1 unmeasured$/m);
      assert.match(observationText, /^ {2}est\. compressed +br 300 -> 60 \(80% saved\), 1 estimated; 1 unestimated$/m);
      assert.equal(observationText.match(/^Latency: /gm).length, 1);

      // Fully measured observations have nothing missing to report.
      assert.doesNotMatch(split(await aggregateAny([timed]))[1], /metrics coverage/);
    });

    test("partly measured readers print real measurements and exact coverage", async () => {
      const r = await aggregateAny([
        ...formatOnly,
        enriched({ ...compact(), metrics: metrics({ format: "markdown", processingUs: 900, region: "iad1", ...sizes }) }, "verified", true),
        enriched({ ...original("no_change"), metrics: metrics({ format: "html", processingUs: 1100 }) }, "claimed", false),
        compact(),
        // Excluded events are not covered.
        compact({ environment: "test", processingUs: 5, region: "iad1", format: "html" }),
      ]);
      assert.deepEqual(r.input.metricsCoverage, coverage(5, 4, 2, 1, 1));
      assert.deepEqual(r.input.agentObservationMetricsCoverage, coverage(0, 0, 0, 0, 0));
      const human = formatReportHuman(r);
      assert.match(human, /^ {2}metrics coverage +5\/6 with metrics, 2\/6 timed, 1\/6 with region, 1\/6 compressed$/m);
      assert.match(human, /^ {2}latency +p50 1\.10 ms \(1,100 us\), .* 2 measured \(0 at 0 us\), 4 unmeasured$/m);
      assert.match(human, /^ {2}est\. compressed +br 300 -> 60 \(80% saved\), 1 estimated; 5 unestimated$/m);
      assert.deepEqual(cells(human, "By format")[0].slice(-3), ["timed", "p50 ms", "p95 ms"]);
      assert.deepEqual(cells(human, "By region").slice(1).map(row => row[0]), ["(unreported)", "iad1"]);
      assert.equal(human.match(/^Latency: /gm).length, 1);
    });

    test("a log without agent fields keeps its empty measurements and gets no coverage line", async () => {
      const r = await aggregateAny(formatOnly.map(unenriched));
      assert.deepEqual(r.input.metricsCoverage, coverage(3, 2, 0, 0, 0));
      const human = formatReportHuman(r);
      assert.match(human, /^ {2}latency +p50 n\/a, p95 n\/a, 0 measured/m);
      assert.doesNotMatch(human, /metrics coverage/);
    });
  });

  const SECRET = "hunter2-secret";
  const measured = observed({ metrics: metrics({ format: "markdown", processingUs: 5, region: "iad1", compression: "br", compressedBytesBefore: 10, compressedBytesAfter: 5 }) });
  const { agent: _, ...withoutAgent } = observed();
  const FORGED = {
    "no agent signal": observed({ agent: agent(null, "unknown", "unknown", false) }),
    "missing agent": withoutAgent,
    "null agent": observed({ agent: null }),
    "extra key": observed({ cookie: SECRET }),
    "reader key": observed({ reader: "Claude-User" }),
    "extra agent key": observed({ agent: { ...FIRECRAWL, userAgent: SECRET } }),
    "wrong agent schema": observed({ agent: { ...FIRECRAWL, schema: SECRET } }),
    "unknown family": observed({ agent: { ...FIRECRAWL, family: SECRET } }),
    "prototype family": observed({ agent: { ...FIRECRAWL, family: "__proto__" } }),
    "unknown kind": observed({ agent: { ...FIRECRAWL, kind: SECRET } }),
    "unknown verification": observed({ agent: { ...FIRECRAWL, verification: SECRET } }),
    "text preference": observed({ agent: { ...FIRECRAWL, prefersMarkdown: "true" } }),
    "unknown format": observed({ format: SECRET }),
    "Markdown original": observedOriginal("no_change", { format: "markdown" }),
    "error with a format": observedError("upstream_5xx", { format: "html" }),
    "formats that disagree": { ...measured, format: "html" },
    "format only in metrics": { ...measured, format: null },
    "extra reason on a compact event": observed({ reason: "markdown_unavailable" }),
    "unknown reason": observedOriginal(SECRET),
    "unsafe page": observed({ page: `/pricing?token=${SECRET}` }),
    "too many bytes before": observed({ htmlBytesBefore: 1_073_741_825 }),
    "too many bytes after": observed({ htmlBytesAfter: 1_073_741_825 }),
    "too many compressed bytes": { ...measured, metrics: { ...measured.metrics, compressedBytesBefore: 1_073_741_825 } },
    "reader event with an extra reason": { ...original("no_change"), reason: "crawler_not_eligible" },
    "reader event with a bad agent": { ...compact(), agent: { ...FIRECRAWL, family: SECRET }, format: "html" },
    "reader event with a null agent": { ...compact(), agent: null, format: "html" },
    "reader event with another agent": { ...compact(), agent: FIRECRAWL, format: "html" },
    "reader event with an unknown format": enriched(compact(), "claimed", true, SECRET),
    "reader event with formats that disagree": enriched(compact({ format: "markdown" }), "claimed", true, "html"),
    "reader event with an agent and no format": { ...compact(), agent: agent("Claude-User", "reader", "claimed", true) },
    "reader event with a format and no agent": { ...compact(), format: "html" },
    "Markdown original for a reader": enriched(original("no_change"), "claimed", true, "markdown"),
    "reader error with a format": enriched(failure("upstream_5xx"), "claimed", true, "html"),
  };

  test("forged events are rejected without a trace", async () => {
    const aggregator = createReportAggregator({ environment: "all" });
    assert.equal(aggregator.add(measured), true);
    const before = aggregator.finalize();
    for (const [name, event] of Object.entries(FORGED)) {
      assert.equal(aggregator.add(event), false, name);
      assert.equal(aggregator.addLine(JSON.stringify(event)), false, name);
      assert.deepEqual(aggregator.finalize(), before, name);
    }
    assert.equal(aggregator.add(observed({ htmlBytesBefore: 1_073_741_824, htmlBytesAfter: 1_073_741_824 })), true);

    const lines = Object.values(FORGED).map(event => JSON.stringify(event));
    const stdin = () => [...lines, anyLine(measured)].map(l => `${l}\n`);
    const [json, human] = [await report(["--json"], { stdin: stdin() }), await report([], { stdin: stdin() })];
    const { input } = JSON.parse(json.out);
    assert.deepEqual([input.invalidLines, input.validEvents, input.agentObservationEvents], [lines.length, 1, 1]);
    for (const text of [json.out, json.err, human.out, human.err]) assert.doesNotMatch(text, /hunter2|__proto__|[^\n\x20-\x7e]/);
  });

  test("a getter that changes its answer cannot change the counts", () => {
    /** `source` with `key` read as `good` for the first `reads` times, then as `bad`. */
    const shifting = (source, key, bad, reads) => {
      const good = source[key];
      return Object.defineProperty({ ...source }, key, { enumerable: true, get: () => (reads-- > 0 ? good : bad) });
    };
    const inside = (parent, key, bad) => reads => ({ ...measured, [parent]: shifting(measured[parent], key, bad, reads) });
    const cases = {
      agent: reads => shifting(measured, "agent", { ...FIRECRAWL, family: SECRET }, reads),
      family: inside("agent", "family", SECRET),
      kind: inside("agent", "kind", "__proto__"),
      verification: inside("agent", "verification", "constructor"),
      prefersMarkdown: inside("agent", "prefersMarkdown", SECRET),
      format: reads => shifting(measured, "format", "__proto__", reads),
      metrics: reads => shifting(measured, "metrics", { ...measured.metrics, region: `(${SECRET})` }, reads),
      region: inside("metrics", "region", `(${SECRET})`),
      schema: reads => shifting(measured, "schema", EVENT_SCHEMA, reads),
      "reader agent": reads => shifting(enriched(compact(), "claimed", true), "agent", { ...FIRECRAWL, family: SECRET }, reads),
      "reader format": reads => shifting(enriched(compact(), "claimed", true), "format", SECRET, reads),
      "reader format with metrics": reads => shifting(enriched(compact(timing), "claimed", true), "format", "markdown", reads),
    };
    const empty = createReportAggregator().finalize();
    for (const [name, build] of Object.entries(cases)) {
      const reference = createReportAggregator();
      assert.equal(reference.add(build(Infinity)), true, name);
      const counted = reference.finalize();
      const outcomes = new Set();
      // Whenever the value turns bad, the event is either refused or counted with the good one.
      for (let reads = 0; reads <= 40; reads++) {
        const aggregator = createReportAggregator();
        const added = aggregator.add(build(reads));
        assert.deepEqual(aggregator.finalize(), added ? counted : empty, `${name}, ${reads} good reads`);
        outcomes.add(added);
      }
      assert.ok(outcomes.has(false), `${name} is refused when it turns bad early`);
    }
    const hostile = Object.defineProperty({ ...measured }, "agent", { enumerable: true, get: () => { throw new Error(SECRET); } });
    assert.equal(createReportAggregator().add(hostile), false);
  });

  test("a mixed log gives the same output in any order", async () => {
    const agents = [GPTBOT, GOOGLE, FIRECRAWL, ANONYMOUS, { ...GOOGLE, verification: "claimed" }];
    const lines = [];
    for (let i = 0; i < 60; i++) {
      const page = `/p${i % 7}`;
      const ts = `2026-12-01T09:00:${String((i * 7) % 60).padStart(2, "0")}Z`;
      const environment = i % 11 === 0 ? "test" : "production";
      if (i % 3 === 0) {
        const event = compact({ page, ts, environment, reader: READER_FAMILIES[i % 9 / 3], ...(i % 2 && { processingUs: i, region: "iad1" }) });
        lines.push(anyLine(i % 4 ? enriched(event, i % 8 > 3 ? "claimed" : "verified", i % 5 > 2) : event));
        continue;
      }
      const over = { page, ts, environment, agent: agents[i % agents.length] };
      const event = i % 4 === 1 ? observedOriginal(AGENT_OBSERVATION_EXTRA_REASONS[i % 7], over)
        : i % 4 === 3 ? observedError(EVENT_REASONS_BY_RESULT.error[i % 7], over)
        : observed({ ...over, format: i % 8 > 3 ? "html" : "markdown" });
      if (i % 5 > 1) event.metrics = metrics({ format: event.format, processingUs: (i * 37) % 23, region: ["iad1", "sfo1", null][i % 7 % 3] });
      lines.push(anyLine(event));
    }
    lines.push("not json");
    const expected = await aggregate(lines);
    const { input, agentObservations } = expected;
    // Guard the fixture: every kind of event is there.
    assert.ok([input.baseV1Events, input.extendedV1Events, input.agentEnrichedReaderEvents, input.agentObservationMetricsEvents].every(n => n > 0));
    assert.ok(counts(agentObservations.totals).every(n => n > 0));
    assert.equal(agentObservations.byAgent.length, agents.length);
    for (const shuffled of [[...lines].reverse(), lines.map((_line, i) => lines[(i * 17) % lines.length])]) {
      const r = await aggregate(shuffled);
      assert.equal(formatReportJson(r), formatReportJson(expected));
      assert.equal(formatReportHuman(r), formatReportHuman(expected));
    }
  });

  test("the text of a log with reader events alone is unchanged", async () => {
    const human = formatReportHuman(await aggregateAny([compact(), original("no_change")]));
    assert.equal(human, [
      "marque report (environment: production)",
      "  input            2 lines: 2 counted, 0 invalid (0 oversized)",
      "  timestamps       2026-12-01T09:00:00Z",
      "  compact          1",
      "  original         1",
      "  errors           0 (separate, not in share)",
      "  share            50.00% = compact / (compact + original)",
      "  decoded bytes    1,500 -> 900 (40% saved), 2 measured, 0 unmeasured",
      "",
      "By family",
      "  family       compact  original  errors   share",
      "  Claude-User        1         1       0  50.00%",
      "",
      "By page and family",
      "  page      family       compact  original  errors   share  decoded bytes  top reasons",
      "  /pricing  Claude-User        1         1       0  50.00%   1,500 -> 900  no_change 1",
      "",
      "Reasons",
      "  original    no_change 1",
      "",
      "Scope: recognized assistant GETs on configured pages only, not site-wide analytics.",
      "The assistant family comes from the User-Agent, an unverified hint.",
      "Decoded bytes: UTF-8 size of the original HTML -> what was served (HTML or Markdown), not wire bytes.",
      "",
    ].join("\n"));
  });

  test("enriched reader events add one line to the text, and the formats they report", async () => {
    const texts = async events => [formatReportHuman(await aggregateAny(events.map(unenriched))), formatReportHuman(await aggregateAny(events))];
    // Formats that `metrics` already had: one more line and nothing else.
    const [measuredPlain, measuredHuman] = await texts(readers.filter(event => !event.agent || event.metrics));
    const one = "  reader signals   1 events; prefers Markdown: requested 1, not requested 0; verification: verified 1, claimed 0, unknown 0\n";
    assert.ok(measuredHuman.includes(one));
    assert.equal(measuredHuman.replace(one, ""), measuredPlain);

    // A format without `metrics` also moves its event in the formats line and table.
    const [plain, human] = await texts(readers);
    const signals = "  reader signals   2 events; prefers Markdown: requested 1, not requested 1; verification: verified 1, claimed 1, unknown 0\n";
    assert.ok(human.includes(signals));
    assert.match(plain, /^ {2}formats +html 1, markdown 1, unreported 3$/m);
    assert.match(human, /^ {2}formats +html 2, markdown 1, unreported 2$/m);
    assert.deepEqual(cells(human, "By format").slice(1).map(row => row.slice(0, 4)), [
      ["(unreported)", "1", "0", "1"],
      ["html", "1", "1", "0"],
      ["markdown", "1", "0", "0"],
    ]);
    const withoutFormats = text => text.replace(/^ {2}formats .*\n/m, "").replace(/^By format\n(?: {2}.*\n)+/m, "");
    assert.equal(withoutFormats(human.replace(signals, "")), withoutFormats(plain));
  });

  test("observations get a section of their own after the reader report", async () => {
    const human = formatReportHuman(await aggregateAny([...readers, ...observations]));
    const [readerText, text] = human.split(`\n${HEADING}\n`);
    assert.match(human, /11 lines: 11 counted, 0 invalid/);
    assert.match(readerText, /^ {2}counted +5 reader events, 6 agent observations/m);
    // Apart from the input lines, the reader part is what the reader events alone give.
    const body = value => value.slice(value.indexOf("  compact  "));
    assert.equal(body(readerText), body(formatReportHuman(await aggregateAny(readers))));

    assert.match(text, /^ {2}observed +6$/m);
    assert.match(text, /^ {2}compact +2$/m);
    assert.match(text, /^ {2}original +3$/m);
    assert.match(text, /^ {2}errors +1 \(separate, not in share\)$/m);
    assert.match(text, /^ {2}share +40\.00% = /m);
    assert.match(text, /^ {2}prefers md +requested 3, not requested 3$/m);
    assert.match(text, /^ {2}verification +verified 1, claimed 4, unknown 1$/m);
    assert.match(text, /^ {2}formats +html 2, markdown 2, unreported 2$/m);
    assert.match(text, /^ {2}decoded bytes +3,400 -> 1,600 \(52\.9% saved\), 4 measured, 1 unmeasured$/m);
    assert.match(text, /^ {2}latency +p50 0\.40 ms \(400 us\), .* 2 measured \(0 at 0 us\), 4 unmeasured$/m);
    assert.match(text, /^ {2}est\. compressed +br 300 -> 60 \(80% saved\), 1 estimated; 4 unestimated$/m);
    assert.deepEqual(cells(human, "Observed by agent"), [
      ["family", "kind", "verification", "prefers md", "compact", "original", "errors"],
      ["GPTBot", "training", "claimed", "0", "0", "2", "1"],
      ["(unknown)", "unknown", "unknown", "1", "0", "1", "0"],
      ["FirecrawlAgent", "fetcher", "claimed", "1", "1", "0", "0"],
      ["Google-Agent", "browser", "verified", "1", "1", "0", "0"],
    ]);
    assert.deepEqual(cells(human, "Observed by page"), [
      ["page", "compact", "original", "errors", "decoded bytes", "top reasons"],
      ["/pricing", "2", "2", "1", "3,400 -> 1,600", "crawler_not_eligible 1, markdown_unavailable 1, +1 more"],
      ["/docs", "0", "1", "0", "n/a", "crawler_not_eligible 1"],
    ]);
    assert.deepEqual(cells(human, "Observed reasons"), [
      ["original", "crawler_not_eligible 2, markdown_unavailable 1"],
      ["error", "upstream_timeout 1"],
    ]);
    assert.match(text, /never part of the historical reader totals/);
    assert.match(text, /verified is an identity confirmed by host, IP range or signature; claimed is only/);
    assert.equal(human.match(/^Latency: /gm).length, 1, "the metric notes are printed once");
    const alone = formatReportHuman(await aggregateAny(observations));
    assert.equal(alone.match(/^Latency: /gm).length, 1);
  });

  test("the help names the observation schema", async () => {
    const { out } = await report(["--help"]);
    assert.ok(out.includes(AGENT_OBSERVATION_SCHEMA) && out.includes(EVENT_AGENT_SCHEMA));
    assert.match(out, /summarized separately/);
  });
});

describe("CLI", () => {
  test("defaults are frozen", () => {
    for (const value of [DEFAULT_LIMITS, REPORT_ENVIRONMENTS, REPORT_EXIT_CODES]) assert.ok(Object.isFrozen(value));
  });

  test("marque report and the script itself print help, also through a symlink", () => {
    const link = join(dir, "marque-report");
    symlinkSync(REPORT, link);
    for (const args of [[CHECK, "report", "--help"], [REPORT, "--help"], [REPORT, "-h"], [link, "--help"]]) {
      const r = node(args);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /^Usage:\n {2}marque report/);
      assert.equal(r.err, "");
    }
  });

  test("marque check is unchanged and does not load the reporter", () => {
    const help = node([CHECK, "--help"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /^Usage:\n {2}marque check/);
    assert.match(help.out, /marque report --help/);
    assert.doesNotMatch(readFileSync(CHECK, "utf8"), /^import .*report\.mjs/m);
  });

  test("bad arguments exit 5 without echoing them", async () => {
    assert.deepEqual(parseReportArgs(["-", "--json"]), { file: "-", json: true, environment: "production", help: false });
    for (const environment of REPORT_ENVIRONMENTS) {
      assert.equal(parseReportArgs(["--environment", environment]).environment, environment);
      assert.equal(parseReportArgs([`--environment=${environment}`, "f"]).environment, environment);
    }
    const bad = [["--hunter2"], ["--json=hunter2"], ["-x"], ["hunter2", "b"], [""], ["--help", "--hunter2"]];
    bad.push(["--environment", "hunter2"], ["--environment=hunter2"], ["--environment="], ["--environment"], ["--environment", "__proto__"]);
    for (const argv of bad) {
      const human = await report(argv);
      assert.equal(human.code, 5, argv.join(" "));
      assert.equal(human.out, "");
      assert.match(human.err, /^marque report: usage error: /);
      const json = await report([...argv, "--json"]);
      assert.equal(json.code, 5);
      assert.equal(json.err, "");
      assert.equal(JSON.parse(json.out).error.code, "usage");
      assert.doesNotMatch(human.err + json.out, /hunter2|__proto__/);
    }
  });

  test("missing files and non-regular files exit 4 without leaking the path", async () => {
    const cases = [[join(dir, "missing.jsonl"), "file_not_found"], [dir, "file_not_regular"]];
    if (process.platform !== "win32") {
      const fifo = join(dir, "fifo");
      assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
      cases.push([fifo, "file_not_regular"]);
    }
    for (const [path, code] of cases) {
      const human = node([CHECK, "report", path]);
      assert.equal(human.code, 4, human.err);
      assert.equal(human.out, "");
      assert.ok(human.err.startsWith(`marque report: ${code}: `), human.err);
      const json = node([REPORT, path, "--json"]);
      assert.equal(json.code, 4);
      assert.equal(json.err, "");
      const body = JSON.parse(json.out);
      assert.equal(body.error.code, code);
      assert.equal(body.exitCode, 4);
      assert.doesNotMatch(human.err + json.out, /marque-report-test|ENOENT|EISDIR/);
    }
  });

  test("file and stdin input give the same report through every entry point", async () => {
    const text = `${line(compact())}\n${line(original("no_change"))}\n${line(compact({ environment: "test" }))}\n`;
    const file = join(dir, "events.jsonl");
    writeFileSync(file, text);
    const fromStdin = await report(["report", "--json"], { stdin: [text], entry: runCli });
    assert.equal(fromStdin.code, 0);
    assert.equal(JSON.parse(fromStdin.out).totals.compactShare, 0.5);
    for (const r of [node([CHECK, "report", file, "--json"]), node([REPORT, "--json"], text), node([REPORT, "-", "--json"], text)]) {
      assert.deepEqual(r, { code: 0, out: fromStdin.out, err: "" });
    }
    const all = node([CHECK, "report", "--environment=all", "--json", file]);
    assert.equal(JSON.parse(all.out).totals.compactShare, 0.6667);
  });

  test("a failing stdin exits 4 without the raw error", async () => {
    async function* broken() {
      yield "x";
      throw new Error("hunter2");
    }
    const r = await report([], { stdin: broken() });
    assert.equal(r.code, 4);
    assert.equal(r.err, "marque report: stdin_read_error: could not read stdin\n");
  });
});

describe("analytics demo", () => {
  test("emits valid events for enrolled assistant GETs only", async () => {
    const demo = await runAnalyticsDemo();
    assert.deepEqual([demo.requests, demo.controls, demo.controlEvents], [16, 4, 0]);
    const events = demo.lines.map(text => JSON.parse(text));
    for (const [i, event] of events.entries()) assert.equal(serializeEvent(event), demo.lines[i]);
    const outcomes = events.map(e => [e.environment, e.page, e.reader, e.result, e.reason, e.htmlBytesBefore !== null].join(" "));
    assert.deepEqual(outcomes, [
      "production /pricing Claude-User compact optimized true",
      "production /pricing ChatGPT-User compact optimized true",
      "production /pricing Perplexity-User compact optimized true",
      "production /guides/migration Claude-User compact optimized true",
      "production /guides/migration ChatGPT-User compact optimized true",
      "production /guides/migration Perplexity-User compact optimized true",
      "production /pricing Claude-User original cache_control_forbidden false",
      "production /pricing ChatGPT-User original html_shell true",
      "production /guides/migration Perplexity-User original no_change true",
      "production /pricing ChatGPT-User error upstream_5xx false",
      "production /pricing Claude-User error upstream_error false",
      "test /pricing Claude-User compact optimized true",
    ]);
    for (const e of events.filter(e => e.result === "compact")) assert.ok(e.htmlBytesAfter < e.htmlBytesBefore);
  });

  test("the default run prints the report and --jsonl pipes into marque report", () => {
    const demo = node([DEMO]);
    assert.equal(demo.code, 0, demo.err);
    assert.equal(demo.err, "");
    assert.match(demo.out, /^marque report \(environment: production\)$/m);
    assert.match(demo.out, /share +66\.67%/);

    const jsonl = node([DEMO, "--jsonl"]);
    assert.equal(jsonl.code, 0);
    assert.equal(jsonl.err, "");
    const production = JSON.parse(node([CHECK, "report", "--json"], jsonl.out).out);
    const { input, totals } = production;
    assert.deepEqual([input.lines, input.countedEvents, input.excludedByEnvironment, input.invalidLines], [12, 11, 1, 0]);
    assert.deepEqual([totals.compact, totals.original, totals.errors, totals.compactShare], [6, 3, 2, 0.6667]);
    assert.deepEqual([totals.bytes.measured, totals.bytes.unmeasured], [8, 1]);
    assert.deepEqual(totals.reasons, {
      original: { cache_control_forbidden: 1, html_shell: 1, no_change: 1 },
      error: { upstream_5xx: 1, upstream_error: 1 },
    });
    const probe = JSON.parse(node([CHECK, "report", "--json", "--environment", "test"], jsonl.out).out);
    assert.deepEqual([probe.totals.requests, probe.totals.compact, probe.input.excludedByEnvironment], [1, 1, 11]);

    const bad = node([DEMO, "--hunter2"]);
    assert.equal(bad.code, 5);
    assert.doesNotMatch(bad.err, /hunter2/);
  });
});
