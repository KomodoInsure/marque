// Offline tests for access-log.mjs. The fixtures are lines captured from real
// nginx 1.31.11 and Caddy v2.11.4 running nginx-analytics.conf and
// Caddyfile.analytics, so no server is needed to run them.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseEventLine, validateEvent } from "../../analytics/schema.mjs";
import { aggregateStream } from "../../cli/report.mjs";
import {
  ACCESS_LOG_HELP,
  MAX_LINE_BYTES,
  normalizeAccessLogLine,
  normalizeAccessLogRecord,
  runAccessLog,
} from "./access-log.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "access-log.mjs");

const NGINX = {
  compact: '{"schema":"marque.response.v1","ts":"2026-12-21T18:15:00-06:00","environment":"production","adapter":"static","page":"/pricing","reader":"ChatGPT-User","result":"compact","reason":"prebuilt","htmlBytesBefore":null,"htmlBytesAfter":null}',
  bypass: '{"schema":"marque.response.v1","ts":"2026-12-21T18:15:00-06:00","environment":"production","adapter":"static","page":"/pricing","reader":"Claude-User","result":"original","reason":"request_bypass","htmlBytesBefore":null,"htmlBytesAfter":null}',
  fallback: '{"schema":"marque.response.v1","ts":"2026-12-21T18:15:01-06:00","environment":"production","adapter":"static","page":"/pricing","reader":"Claude-User","result":"original","reason":"variant_unavailable","htmlBytesBefore":null,"htmlBytesAfter":null}',
  notFound: '{"schema":"marque.response.v1","ts":"2026-12-21T18:15:01-06:00","environment":"production","adapter":"static","page":"/pricing","reader":"Claude-User","result":"error","reason":"upstream_4xx","htmlBytesBefore":null,"htmlBytesAfter":null}',
  utcAlias503: '{"schema":"marque.response.v1","ts":"2026-12-22T00:15:08+00:00","environment":"production","adapter":"static","page":"pricing","reader":"Claude-User","result":"error","reason":"upstream_5xx","htmlBytesBefore":null,"htmlBytesAfter":null}',
};
const CADDY = {
  compact: '{"ts":"2026-12-22T00:15:03Z","status":200,"htmlBytesAfter":null,"htmlBytesBefore":null,"reason":"prebuilt","result":"compact","reader":"ChatGPT-User","page":"/pricing","adapter":"static","environment":"production","schema":"marque.response.v1"}',
  bypass: '{"ts":"2026-12-22T00:15:03Z","status":200,"htmlBytesAfter":null,"htmlBytesBefore":null,"reason":"request_bypass","result":"original","reader":"Claude-User","page":"/pricing","adapter":"static","environment":"production","schema":"marque.response.v1"}',
  fallback: '{"ts":"2026-12-22T00:15:04Z","status":200,"htmlBytesAfter":null,"htmlBytesBefore":null,"reason":"variant_unavailable","result":"original","reader":"Claude-User","page":"/pricing","adapter":"static","environment":"production","schema":"marque.response.v1"}',
  notFound: '{"ts":"2026-12-22T00:15:04Z","status":404,"htmlBytesAfter":null,"htmlBytesBefore":null,"reason":"variant_unavailable","result":"original","reader":"Claude-User","page":"/pricing","adapter":"static","environment":"production","schema":"marque.response.v1"}',
  badGateway: '{"ts":"2026-12-22T00:15:07Z","status":502,"htmlBytesAfter":null,"htmlBytesBefore":null,"reason":"request_bypass","result":"original","reader":"Claude-User","page":"/pricing","adapter":"static","environment":"production","schema":"marque.response.v1"}',
  // The site also ran: log_append sess {http.request.cookie.sid}
  siteField: '{"ts":"2026-12-22T00:15:07Z","status":200,"htmlBytesAfter":null,"htmlBytesBefore":null,"reason":"request_bypass","result":"original","reader":"Claude-User","page":"/pricing","adapter":"static","environment":"production","schema":"marque.response.v1","sess":"leak2"}',
  // The site also ran: log_append page /leak1
  repeatedKey: '{"ts":"2026-12-22T00:15:07Z","status":200,"htmlBytesAfter":null,"htmlBytesBefore":null,"reason":"prebuilt","result":"compact","reader":"Claude-User","page":"/pricing","adapter":"static","environment":"production","schema":"marque.response.v1","page":"/leak1"}',
};
const VALID = [
  NGINX.compact, NGINX.bypass, NGINX.fallback, NGINX.notFound, NGINX.utcAlias503,
  CADDY.compact, CADDY.bypass, CADDY.fallback, CADDY.notFound, CADDY.badGateway,
];
const jsonl = lines => lines.map(line => `${line}\n`).join("");

const nginxRecord = over => ({ ...JSON.parse(NGINX.compact), ...over });
const caddyRecord = over => ({ ...JSON.parse(CADDY.compact), ...over });

function assertRejected(record, label) {
  assert.equal(normalizeAccessLogRecord(record), null, label);
  assert.equal(normalizeAccessLogLine(JSON.stringify(record)), null, label);
}

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "marque-access-log-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const cli = (args, input = "") => spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: "utf8", timeout: 20_000 });

/** Run in-process with captured output. */
async function runInProcess(argv, { stdin, limits, stdout } = {}) {
  let out = "";
  let err = "";
  const sink = stdout ?? new Writable({ write(chunk, _enc, done) { out += chunk; done(); } });
  const code = await runAccessLog(argv, { stdin, stdout: sink, stderr: { write: s => { err += s; } } }, { limits });
  return { code, out, err };
}

describe("access-log: captured server lines", () => {
  test("nginx: only the timestamp changes, from the local offset to UTC", () => {
    for (const [name, line] of Object.entries(NGINX)) {
      assert.equal(parseEventLine(line), null, `${name}: the raw line is not a v1 event yet`);
      const expected = { ...JSON.parse(line), ts: `${new Date(JSON.parse(line).ts).toISOString().slice(0, 19)}Z` };
      assert.deepEqual(normalizeAccessLogRecord(JSON.parse(line)), expected, name);
      assert.deepEqual(parseEventLine(normalizeAccessLogLine(line)), expected, name);
    }
    assert.equal(normalizeAccessLogRecord(JSON.parse(NGINX.compact)).ts, "2026-12-22T00:15:00Z");
    assert.equal(normalizeAccessLogRecord(JSON.parse(NGINX.utcAlias503)).ts, "2026-12-22T00:15:08Z");
  });

  test("Caddy below 400: only `status` is dropped", () => {
    for (const name of ["compact", "bypass", "fallback"]) {
      const { status, ...expected } = JSON.parse(CADDY[name]);
      assert.equal(status, 200);
      assert.equal(parseEventLine(CADDY[name]), null, `${name}: the raw line is not a v1 event yet`);
      assert.deepEqual(normalizeAccessLogRecord(JSON.parse(CADDY[name])), expected, name);
    }
  });

  test("Caddy 4xx and 5xx become error events, whatever Caddy guessed", () => {
    for (const [record, reason] of [
      [JSON.parse(CADDY.notFound), "upstream_4xx"],
      [JSON.parse(CADDY.badGateway), "upstream_5xx"],
      [caddyRecord({ status: 400 }), "upstream_4xx"],
      [caddyRecord({ status: 499 }), "upstream_4xx"],
      [caddyRecord({ status: 500 }), "upstream_5xx"],
      [caddyRecord({ status: 503, htmlBytesBefore: 10, htmlBytesAfter: 5 }), "upstream_5xx"],
      [caddyRecord({ status: 599 }), "upstream_5xx"],
    ]) {
      const { status, ...rest } = record;
      assert.deepEqual(
        normalizeAccessLogRecord(record),
        { ...rest, result: "error", reason, htmlBytesBefore: null, htmlBytesAfter: null },
        `status ${status}`,
      );
    }
  });

  test("page aliases and colon routes are valid page IDs", () => {
    for (const line of [NGINX.compact, NGINX.bypass, NGINX.notFound, CADDY.compact, CADDY.bypass, CADDY.notFound]) {
      for (const page of ["pricing", "/wiki/Help:Pricing", "/"]) {
        const normalized = normalizeAccessLogLine(line.replace('"page":"/pricing"', `"page":"${page}"`));
        const { page: _, ...rest } = parseEventLine(normalizeAccessLogLine(line));
        assert.deepEqual(parseEventLine(normalized), { ...rest, page }, `${page} ${line}`);
      }
    }
  });

  test("a v1 event passes through unchanged, so running the tool twice is harmless", () => {
    for (const line of VALID) {
      const once = normalizeAccessLogLine(line);
      assert.ok(validateEvent(JSON.parse(once)).ok);
      assert.equal(normalizeAccessLogLine(once), once);
    }
  });

  test("the input record is not modified", () => {
    const record = Object.freeze(JSON.parse(CADDY.notFound));
    assert.ok(normalizeAccessLogRecord(record));
    assert.equal(record.status, 404);
  });
});

describe("access-log: rejected records", () => {
  test("any other key: a site's own Caddy log_append must not get through", () => {
    assert.equal(normalizeAccessLogLine(CADDY.siteField), null);
    for (const extra of [{ sess: "leak" }, { request: { remote_ip: "203.0.113.9" } }, { user_id: "" }, { msg: "handled request" }, { Status: 200 }]) {
      assertRejected(nginxRecord(extra), JSON.stringify(extra));
      assertRejected(caddyRecord(extra), JSON.stringify(extra));
    }
    assert.equal(normalizeAccessLogLine(NGINX.compact.replace("{", '{"__proto__":{"a":1},')), null);
    assert.equal(normalizeAccessLogRecord({ ...nginxRecord(), [Symbol("x")]: 1 }), null);
  });

  test("serving metrics: no server log measures them, so a line that has them is not ours", () => {
    const metrics = {
      schema: "marque.metrics.v1", format: "html", processingUs: 12, region: null,
      compression: null, compressedBytesBefore: null, compressedBytesAfter: null,
    };
    for (const extra of [{ metrics }, { metrics: null }, ...Object.entries(metrics).slice(1).map(([key, value]) => ({ [key]: value }))]) {
      assertRejected(nginxRecord(extra), JSON.stringify(extra));
      assertRejected(caddyRecord(extra), JSON.stringify(extra));
    }
  });

  test("agent observation: neither server log can do it, so other agents and agent fields are not ours", () => {
    for (const reader of ["Claude-Agent", "Google-Agent", "ChatGPT-Agent", "MistralAI-User", "Google-GeminiNotebook", "GPTBot", "Googlebot", "unknown"]) {
      assertRejected(nginxRecord({ reader }), reader);
      assertRejected(caddyRecord({ reader }), reader);
    }
    const agent = { family: "GPTBot", kind: "training", verification: "claimed", prefersMarkdown: false };
    for (const extra of [{ agent }, { agent: null }, ...Object.entries(agent).map(([key, value]) => ({ [key]: value }))]) {
      assertRejected(nginxRecord(extra), JSON.stringify(extra));
      assertRejected(caddyRecord(extra), JSON.stringify(extra));
    }
  });

  test("a repeated key: a site field named like ours would replace the value", () => {
    assert.equal(JSON.parse(CADDY.repeatedKey).page, "/leak1", "JSON.parse keeps the last one");
    assert.equal(normalizeAccessLogLine(CADDY.repeatedKey), null);
    assert.ok(normalizeAccessLogLine(`  ${CADDY.compact.replaceAll(",", ", ")}\r`), "extra whitespace is not a repeated key");

    // Lengths alone cannot find it: writing 1e15 out in full adds exactly the 12
    // characters that dropping the repeated key removes.
    const scientific = NGINX.compact.replace('"htmlBytesBefore":null', '"htmlBytesBefore":1e15');
    const disguised = scientific.replace("{", '{"page":"/a",');
    assert.equal(JSON.stringify(JSON.parse(disguised)).length, disguised.length);
    assert.equal(normalizeAccessLogLine(disguised), null);
    assert.equal(JSON.parse(normalizeAccessLogLine(scientific)).htmlBytesBefore, 1e15, "the notation itself is fine");

    for (const repeat of ['"page":"/pricing"', '"page" : "/pricing"', '"p\\u0061ge":"/pricing"', '"status":200', '"ts":"\\":"']) {
      assert.equal(normalizeAccessLogLine(CADDY.compact.replace("{", `{${repeat},`)), null, repeat);
    }
  });

  test("a missing key", () => {
    for (const key of Object.keys(nginxRecord())) {
      const record = caddyRecord();
      delete record[key];
      assertRejected(record, key);
    }
  });

  test("a bad timestamp never becomes the current time", () => {
    for (const ts of [
      undefined, null, "", 0, 1797897840.65, Date.now(), "now", "2026-12-21", "2026-12-21T18:03Z",
      "2026-12-21T18:03:02", "2026-12-21 18:03:02Z", "21/Dec/2026:18:03:02 -0600", "2026-12-21T18:03:02-0600",
      "2026-02-30T10:00:00Z", "2026-02-29T10:00:00-06:00", "2026-04-31T00:00:00Z", "2026-13-01T00:00:00Z", "2026-00-10T00:00:00Z",
      "2026-12-21T24:00:00Z", "2026-12-21T25:00:00Z", "2026-12-21T18:60:00Z", "2026-12-21T18:03:60Z",
      "2026-12-21T18:03:02+24:00", "2026-12-21T18:03:02+05:60", "2026-12-21T18:03:02Z\n", " 2026-12-21T18:03:02Z",
      // The offset moves these outside years 0..9999.
      "0000-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00",
    ]) {
      assertRejected(nginxRecord({ ts }), `nginx ${ts}`);
      assertRejected(caddyRecord({ ts }), `caddy ${ts}`);
    }
    for (const [ts, expected] of [
      ["2028-02-29T23:30:00-06:00", "2028-03-01T05:30:00Z"],
      ["2027-01-01T00:15:00+05:45", "2026-12-31T18:30:00Z"],
      ["2026-12-21T18:03:02.987Z", "2026-12-21T18:03:02Z"],
    ]) assert.equal(normalizeAccessLogRecord(nginxRecord({ ts })).ts, expected);
  });

  test("a status that is not an integer from 100 to 599", () => {
    for (const status of [undefined, null, "200", "404", 0, 99, 600, -200, 200.5, NaN, Infinity, true, [200], {}]) {
      assert.equal(normalizeAccessLogRecord(caddyRecord({ status })), null, String(status));
    }
    for (const status of ['"404"', "0", "99", "600", "404.5", "null", "1e999"]) {
      assert.equal(normalizeAccessLogLine(CADDY.compact.replace('"status":200', `"status":${status}`)), null, status);
    }
    for (const status of [100, 200, 304, 399]) assert.equal(normalizeAccessLogRecord(caddyRecord({ status })).result, "compact");
  });

  test("values outside the contract", () => {
    for (const over of [
      { page: "/pricing?secret=leak1" }, { page: "/pricing#x" }, { page: "/../etc/passwd" }, { page: "//evil" }, { page: "/a b" },
      { page: "https://example.com/pricing" }, { page: "/pri%63ing" }, { page: "" }, { page: null },
      { reader: "Claude-User/1.0 (secret-org-leak4)" }, { reader: "claude-user" }, { reader: "GPTBot" }, { reader: "" }, { reader: null },
      { result: "optimized" }, { reason: "because leak" }, { environment: "staging" }, { adapter: "nginx" }, { schema: "marque.response.v2" },
      { htmlBytesBefore: "1024" }, { htmlBytesAfter: -1 }, { htmlBytesAfter: 1.5 },
    ]) {
      assertRejected(nginxRecord(over), JSON.stringify(over));
      assertRejected(caddyRecord({ ...over, status: 404, ...("result" in over || "reason" in over || "htmlBytesBefore" in over || "htmlBytesAfter" in over ? { status: 200 } : {}) }), JSON.stringify(over));
    }
  });

  test("anything that is not a plain object or a JSON line, without throwing", () => {
    class Custom {}
    const throwing = Object.defineProperty(nginxRecord(), "page", { enumerable: true, get() { throw new Error("leak"); } });
    const hostile = new Proxy({}, { ownKeys() { throw new Error("leak"); }, getPrototypeOf: () => Object.prototype });
    for (const value of [null, undefined, 1, "x", true, [], [nginxRecord()], () => {}, Object.assign(new Custom(), nginxRecord()), Object.assign(Object.create(null), nginxRecord()), throwing, hostile]) {
      assert.equal(normalizeAccessLogRecord(value), null);
    }
    for (const line of [undefined, null, 1, {}, "", "{", "null", "[]", `[${NGINX.compact}]`, `${NGINX.compact}${NGINX.compact}`, '203.0.113.9 - - "GET /pricing?secret=leak1 HTTP/1.1" 200']) {
      assert.equal(normalizeAccessLogLine(line), null);
    }
  });

  test("a line over the byte limit", () => {
    assert.equal(MAX_LINE_BYTES, 8192);
    const pad = n => NGINX.compact + " ".repeat(n - NGINX.compact.length);
    assert.ok(normalizeAccessLogLine(pad(8192)));
    assert.equal(normalizeAccessLogLine(pad(8193)), null);
    assert.equal(normalizeAccessLogLine(`${NGINX.compact}${"\u2003".repeat(2700)}`), null, "bytes are counted, not characters");
  });
});

describe("access-log: command line", () => {
  const MIXED = [
    ...VALID, "", CADDY.siteField, CADDY.repeatedKey,
    JSON.stringify(nginxRecord({ page: "/pricing?secret=leak1" })),
    '203.0.113.9 - - [21/Dec/2026:18:03:02 -0600] "GET /pricing?secret=leak1 HTTP/1.1" 200 1716 "-" "Claude-User/1.0"',
    `{"leak3":"${"x".repeat(9000)}"}`,
  ];
  const DROPPED = 5;

  test("stdin, \"-\" and a file give the same events, and dropped lines are only counted", async () => {
    await withTmp(async dir => {
      const file = path.join(dir, "marque.jsonl");
      await writeFile(file, jsonl(MIXED));
      const expected = jsonl(VALID.map(normalizeAccessLogLine));
      for (const [args, input] of [[[], jsonl(MIXED)], [["-"], jsonl(MIXED)], [[file], ""]]) {
        const r = cli(args, input);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, expected);
        assert.equal(r.stderr, `access-log: ${VALID.length} events written, ${DROPPED} invalid lines dropped\n`);
      }
    });
  });

  test("clean input is silent on stderr; empty input is fine; a last line needs no newline", () => {
    assert.deepEqual([cli([], jsonl(VALID)).stderr, cli([], jsonl(VALID)).status], ["", 0]);
    const empty = cli([], "");
    assert.deepEqual([empty.stdout, empty.stderr, empty.status], ["", "", 0]);
    assert.equal(cli([], CADDY.compact).stdout, `${normalizeAccessLogLine(CADDY.compact)}\n`);
  });

  test("--help exits 0, bad arguments exit 5 without repeating them", () => {
    for (const flag of ["--help", "-h"]) assert.deepEqual([cli([flag]).stdout, cli([flag]).status], [ACCESS_LOG_HELP, 0]);
    for (const args of [["--leak"], ["a", "leak"], [""]]) {
      const r = cli(args);
      assert.deepEqual([r.status, r.stdout], [5, ""]);
      assert.match(r.stderr, /^access-log: [^\n]+\n$/);
      assert.doesNotMatch(r.stderr, /leak/);
    }
  });

  test("a directory or a missing file exits 4 without printing the path", async () => {
    await withTmp(async dir => {
      for (const target of [dir, path.join(dir, "leak.jsonl")]) {
        const r = cli([target]);
        assert.deepEqual([r.status, r.stdout], [4, ""]);
        assert.match(r.stderr, /^access-log: (?:input is not a regular file|could not open input file)\n$/);
      }
    });
  });

  test("a FIFO is refused instead of waiting for a writer", { skip: process.platform === "win32" }, async t => {
    await withTmp(async dir => {
      const fifo = path.join(dir, "fifo");
      if (spawnSync("mkfifo", [fifo]).status !== 0) return t.skip("mkfifo is not available");
      const r = cli([fifo]);
      assert.deepEqual([r.status, r.stderr], [4, "access-log: input is not a regular file\n"]);
    });
  });

  test("runs through a symlink", { skip: process.platform === "win32" }, async () => {
    await withTmp(async dir => {
      const link = path.join(dir, "access-log.mjs");
      await symlink(SCRIPT, link);
      const r = spawnSync(process.execPath, [link], { input: jsonl([NGINX.compact]), encoding: "utf8" });
      assert.equal(r.stdout, `${normalizeAccessLogLine(NGINX.compact)}\n`);
    });
  });

  test("total input is bounded and the cut is reported", async () => {
    const stdin = () => Readable.from([Buffer.from(jsonl(VALID))]);
    const byLines = await runInProcess([], { stdin: stdin(), limits: { maxLines: 2 } });
    assert.deepEqual([byLines.code, byLines.out.trim().split("\n").length], [0, 2]);
    assert.equal(byLines.err, "access-log: input limit reached, later lines were not read\n");
    const byBytes = await runInProcess([], { stdin: stdin(), limits: { maxBytes: Buffer.byteLength(VALID[0]) + 10 } });
    assert.deepEqual([byBytes.code, byBytes.out.trim().split("\n").length], [0, 1]);
  });

  test("a read error exits 4 without the error text", async () => {
    const broken = (async function* () {
      yield Buffer.from(jsonl([NGINX.compact]));
      throw new Error("leak");
    })();
    const r = await runInProcess([], { stdin: broken });
    assert.deepEqual([r.code, r.err], [4, "access-log: could not read input\n"]);
  });

  test("a slow reader slows the input down instead of filling memory", async () => {
    const stdout = new PassThrough({ highWaterMark: 1024 });
    let pulled = 0;
    const stdin = (async function* () {
      for (; pulled < 200; pulled++) yield Buffer.from(jsonl(VALID));
    })();
    const done = runInProcess([], { stdin, stdout });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(pulled < 5, `read ${pulled} chunks while nobody consumed the output`);
    let bytes = 0;
    stdout.on("data", chunk => { bytes += chunk.length; });
    assert.deepEqual([(await done).code, pulled], [0, 200]);
    assert.equal(bytes, 200 * Buffer.byteLength(jsonl(VALID.map(normalizeAccessLogLine))));
  });

  test("a closed output pipe exits 4 with a fixed message, not a stack trace", { skip: process.platform === "win32" }, async () => {
    const child = spawn(process.execPath, [SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdin.on("error", () => {});
    child.stdout.destroy();
    const chunk = jsonl(Array.from({ length: 200 }, () => NGINX.compact));
    const feed = setInterval(() => child.stdin.write(chunk), 5);
    const code = await new Promise(resolve => child.on("close", resolve));
    clearInterval(feed);
    assert.deepEqual([code, stderr], [4, "access-log: could not write output\n"]);
  });
});

describe("access-log: into marque report", () => {
  test("nginx and Caddy lines summarize to the same numbers", async () => {
    for (const [name, lines, errors] of [
      ["nginx", [NGINX.compact, NGINX.bypass, NGINX.fallback, NGINX.notFound], { upstream_4xx: 1 }],
      ["caddy", [CADDY.compact, CADDY.bypass, CADDY.fallback, CADDY.notFound], { upstream_4xx: 1 }],
    ]) {
      const { stdout, status } = cli([], jsonl(lines));
      assert.equal(status, 0);
      const report = await aggregateStream(Readable.from([Buffer.from(stdout)]));
      assert.deepEqual([report.input.validEvents, report.input.countedEvents, report.input.invalidLines], [4, 4, 0], name);
      const { compact, original, compactShare, reasons } = report.totals;
      assert.deepEqual([compact, original, report.totals.errors, compactShare], [1, 2, 1, 0.3333], name);
      assert.deepEqual(reasons, { original: { request_bypass: 1, variant_unavailable: 1 }, error: errors }, name);
      assert.deepEqual(report.byFamily.map(f => [f.family, f.requests]), [["Claude-User", 3], ["ChatGPT-User", 1]], name);
      assert.deepEqual(report.byPage.map(p => p.page), ["/pricing"], name);
    }
  });

  test("the raw logs need the normalizer: the report counts every raw line as invalid", async () => {
    const report = await aggregateStream(Readable.from([Buffer.from(jsonl(VALID))]));
    assert.deepEqual([report.input.validEvents, report.input.invalidLines], [0, VALID.length]);
  });
});

// The opt-in configs repeat rules from the default ones.
describe("access-log: companion configs stay in step with the defaults", () => {
  const file = name => path.join(HERE, name);
  const code = text => text.split("\n").map(line => line.replace(/\s+#.*$/, "").trim()).filter(line => line && !line.startsWith("#"));

  test("nginx-analytics.conf logs exactly the paths nginx.conf enrolls", async () => {
    const base = await readFile(file("nginx.conf"), "utf8");
    const analytics = await readFile(file("nginx-analytics.conf"), "utf8");
    const enrolled = [...base.matchAll(/^\s*"~\^1:(\/[^"]*)\\z"\s+\S+;$/gm)].map(m => m[1]);
    const logged = [...analytics.matchAll(/^\s*"~\^GET:(\/[^"]*)\\z"\s+(\S+);$/gm)];
    assert.ok(enrolled.length > 0);
    assert.deepEqual(logged.map(m => m[1]), enrolled);
    assert.deepEqual(logged.map(m => m[2]), enrolled);
    // Plain and "~*" keys ignore case: one file would then match paths the other does not.
    assert.doesNotMatch(base, /^\s*"(?:~\*\^?)?1:\//m);
    assert.doesNotMatch(analytics, /^\s*"(?:~\*\^?)?GET:\//m);
    const format = JSON.parse(/log_format marque escape=json '(.*)';/.exec(analytics)[1]);
    assert.deepEqual(Object.keys(format), Object.keys(nginxRecord()));
    assert.ok(analytics.indexOf("set $marque_seen") < analytics.indexOf("access_log /"));
  });

  test("nginx-analytics.conf logs aliases and colon routes, and never an internal subrequest", async () => {
    const analytics = await readFile(file("nginx-analytics.conf"), "utf8");
    const map = /^map "([^"]+)" \$marque_log \{\n\s*default 0;\n\s*"~([^"]+)" 1;\n\}/m.exec(analytics);
    assert.ok(map, "$marque_log is a default of 0 and one pattern");
    const [, key, pattern] = map;
    assert.equal(key, "$marque_reader?$marque_page?$http_x_marque_bypass$http_x_marque_origin_fetch$http_x_middleware_subrequest");
    assert.equal(pattern, String.raw`^[^?]+\?[^?]+\?\z`);

    // Run the file's own key and pattern. PCRE \z is JS $ without the m flag.
    const regex = new RegExp(pattern.replace(/\\z$/, "$"));
    const headers = ["http_x_marque_bypass", "http_x_marque_origin_fetch", "http_x_middleware_subrequest"];
    const known = ["marque_reader", "marque_page", ...headers];
    const logged = vars => regex.test(key.replace(/\$([a-z_]+)/g, (_, name) => {
      assert.ok(known.includes(name), `unknown variable $${name}`);
      return vars[name] ?? "";
    }));
    for (const marque_page of ["/", "/pricing", "/guides/migration", "pricing", "/wiki/Help:Pricing"]) {
      for (const marque_reader of ["ChatGPT-User", "Claude-User", "Perplexity-User"]) {
        const request = { marque_reader, marque_page };
        assert.ok(logged(request), `${marque_reader} ${marque_page}`);
        for (const header of headers) {
          for (const value of ["1", "0", "?", "??", "a?b", "m", ":", " ", "\n", "1\n", "/pricing?"]) {
            assert.ok(!logged({ ...request, [header]: value }), `${marque_page} ${header}: ${JSON.stringify(value)}`);
          }
        }
      }
      assert.ok(!logged({ marque_reader: "", marque_page }), `no reader, ${marque_page}`);
    }
    assert.ok(!logged({ marque_reader: "Claude-User", marque_page: "" }), "not an enrolled page");
    assert.ok(!logged({}), "neither");
  });

  test("Caddyfile.analytics serves with the same matcher and route as Caddyfile", async () => {
    const base = await readFile(file("Caddyfile"), "utf8");
    const analytics = await readFile(file("Caddyfile.analytics"), "utf8");
    const block = (text, start, end) => code(text.slice(text.indexOf(start) + start.length, text.indexOf(end, text.indexOf(start))));
    const matcher = block(base, "\t@marque {\n", "\n\t}\n");
    assert.deepEqual([...block(analytics, "(marque_conditions) {\n", "\n}\n"), matcher.at(-1)], matcher);
    assert.deepEqual(block(analytics, "\t@marque {\n", "\n\t}\n"), ["import marque_conditions", matcher.at(-1)]);
    const route = block(base, "\troute {\n", "\n\t}\n").join("\n");
    assert.ok(route.includes("rewrite @marque ") && code(analytics).join("\n").includes(route));
    const paths = [...matcher[0].matchAll(/== "(\/[^"]*)"/g)].map(m => m[1]);
    const pages = block(analytics, "{marque_page} {\n", "\n\t\t}\n").filter(line => line.startsWith("/"));
    assert.deepEqual(pages, paths.map(p => `${p} ${p}`));
  });

  test("Caddyfile.analytics turns on one access log only, and it holds no raw request data", async () => {
    const lines = code(await readFile(file("Caddyfile.analytics"), "utf8"));
    // Caddy accepts global options only as the first block. Without the exclude,
    // sibling sites and unknown hosts on the same port reach the default log.
    assert.deepEqual(lines.slice(0, 5), ["{", "log default {", "exclude http.log.access", "}", "}"]);
    // `log default` is that global logger, so `log marque` is the only site access log.
    assert.deepEqual(lines.filter(line => /^log(\s|$)/.test(line)), ["log default {", "log marque {"]);
    assert.deepEqual(lines.filter(line => line.startsWith("output ")), ["output file /var/log/caddy/marque.jsonl"]);
    for (const line of ["no_hostname", "format filter {", "request delete", "resp_headers delete", "user_id delete"]) {
      assert.equal(lines.filter(l => l === line).length, 1, line);
    }
    // The blocks around each line: a directive only works in the right one.
    const open = [];
    const blocks = lines.map(line => {
      if (line === "}") open.pop();
      const around = [...open];
      if (line.endsWith("{")) open.push(line);
      return around;
    });
    const site = ["example.com {"];
    const log = [...site, "log marque {"];
    for (const [line, around] of [
      ["log marque {", site],
      ["no_hostname", log],
      ["output file /var/log/caddy/marque.jsonl", log],
      ["format filter {", log],
      ...["request", "resp_headers", "user_id"].map(name => [`${name} delete`, [...log, "format filter {", "fields {"]]),
      ["log_name @marque_log marque", site],
      ['@marque_unlogged vars {http.vars.marque_result} ""', site],
      ["log_skip @marque_unlogged", site],
      ["route {", site],
    ]) {
      assert.deepEqual(blocks[lines.indexOf(line)], around, line);
    }

    // log_skip keeps this site's other requests out of every access log.
    const start = lines.indexOf("log_name @marque_log marque");
    assert.deepEqual(lines.slice(start, start + 3), [
      "log_name @marque_log marque",
      '@marque_unlogged vars {http.vars.marque_result} ""',
      "log_skip @marque_unlogged",
    ]);
    assert.equal(lines.filter(line => /^log_(name|skip)\b/.test(line)).length, 2);
    // Inside `route` it would miss what `redir` or `basic_auth` answer first.
    assert.ok(start > 0 && start + 2 < lines.indexOf("route {"), "logging stays at site level");
  });
});
