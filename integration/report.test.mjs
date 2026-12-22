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

import { EVENT_REASONS_BY_RESULT, EVENT_SCHEMA, READER_FAMILIES, createEvent, serializeEvent } from "../analytics/schema.mjs";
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
    assert.match(formatReportHuman(r), /1,500 -> 900 \(40% saved\), 3 measured, 2 unmeasured/);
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
    assert.match(human, /^ {2}page +family +compact +original +errors +share +html bytes +top reasons$/m);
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
      assert.match(formatReportHuman(r), /^ {2}timestamps {2}2025-12-31T23:59:59Z \.\. 2026-12-01T10:00:00Z$/m);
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
    assert.match(formatReportHuman(r), /^ {2}timestamps {2}2025-12-31T23:59:59Z$/m);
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
    assert.deepEqual([r.byPage, r.byFamily, r.byPageFamily], [[], [], []]);
    for (const page of ["/", "/.well-known/a..b", "pricing", "Plans_v2.1"]) assert.equal(aggregator.add(compact({ page })), true, page);
    assert.equal(aggregator.add(compact({ htmlBytesBefore: 1_073_741_824, htmlBytesAfter: 0 })), true);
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
  // Fixed permutations: reversed, and a stride coprime to the length.
  for (const shuffled of [[...lines].reverse(), lines.map((_, i) => lines[(i * 17) % lines.length])]) {
    const r = await aggregate(shuffled);
    assert.equal(formatReportJson(r), formatReportJson(expected));
    assert.equal(formatReportHuman(r), formatReportHuman(expected));
  }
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
