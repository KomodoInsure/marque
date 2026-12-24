import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { optimize, shouldOptimize } from "../core/index.mjs";
import * as analytics from "./index.mjs";
import * as schema from "./schema.mjs";
import * as sinks from "./sinks.mjs";

const {
  buildPageTable, canonicalizeEvent, classifyErrorReason, createAnalyticsCollector, createAnalyticsEngineSink, createCallbackSink,
  createCompositeSink, createEvent, createJsonLineSink, dispatchToSink, EVENT_EXTENDED_KEYS, EVENT_KEYS,
  EVENT_METRICS_KEYS, EVENT_REASONS, EVENT_REASONS_BY_RESULT,
  formatTimestamp, isInternalSubrequest, isReasonForResult, isSafePageAlias, isSafeRoutePath, isValidProcessingUs,
  isValidRegion, MAX_PROCESSING_US, normalizeAdapter, normalizeEnvironment, normalizeReason, normalizeRegion,
  parseEventLine, READER_FAMILIES, resolvePageId, serializeEvent, toAnalyticsEngineDataPoint, validateEvent,
} = analytics;

const PATHS = ["/pricing", "/guides/migration"];
const TS = "2026-12-21T17:51:16Z";
const facts = "<main><h1>Pricing</h1><p>Starter costs $19 per seat each month.</p></main>";
const html = `<!doctype html><html><head><title>Pricing €</title><style>h1{color:navy}</style></head><body>${facts}<script src="/app.js"></script></body></html>`;
const utf8 = s => new TextEncoder().encode(s).byteLength;
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

function request({ agent = "Claude-User/1.0", path = "/pricing", method = "GET", headers = {}, origin = "https://aster.example" } = {}) {
  return new Request(origin + path, { method, headers: { ...(agent === null ? {} : { "User-Agent": agent }), ...headers } });
}

function page({ status = 200, body = html, headers = {} } = {}) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60", ...headers },
  });
}

/** Known reasons that contradict the result they are paired with. */
const CONTRADICTIONS = [
  ["compact", "upstream_error"], ["compact", "too_large"], ["compact", "no_change"],
  ["original", "optimized"], ["original", "prebuilt"], ["original", "upstream_5xx"], ["original", "invalid_response"],
  ["error", "optimized"], ["error", "prebuilt"], ["error", "no_change"], ["error", "query_string"],
];

/** A valid event; overrides are applied verbatim, valid or not. */
const event = (overrides = {}) => ({
  schema: "marque.response.v1", ts: TS, environment: "production", adapter: "cloudflare", page: "/pricing",
  reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});

/** The metrics fields as an adapter passes them. */
const MEASURED = Object.freeze({
  format: "markdown", processingUs: 1840, region: "iad1", compression: "br", compressedBytesBefore: 2100, compressedBytesAfter: 700,
});
const UNMEASURED = Object.freeze({
  format: null, processingUs: null, region: null, compression: null, compressedBytesBefore: null, compressedBytesAfter: null,
});
const NO_COMPRESSION = { compression: null, compressedBytesBefore: null, compressedBytesAfter: null };

/** A metrics object with every value null; overrides are applied verbatim, valid or not. */
const metrics = (overrides = {}) => ({ schema: "marque.metrics.v1", ...UNMEASURED, ...overrides });

/** An event of each result that is valid without metrics. */
const BASES = {
  compact: event(),
  original: event({ result: "original", reason: "no_change", htmlBytesAfter: 6412 }),
  error: event({ result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null }),
};

const throwing = key => Object.defineProperty({}, key, { enumerable: true, get() { throw new Error("getter boom"); } });

function setup(options = {}) {
  const events = [];
  const collector = createAnalyticsCollector({
    paths: PATHS, adapter: "custom", now: () => TS, onEvent: e => { events.push(e); }, ...options,
  });
  return { events, collector };
}

/** What an adapter does: bypass or optimize, then record the response served. */
async function serve(collector, req, origin, { paths = PATHS, reqOptions } = {}) {
  const tracker = collector.startRequest(req, reqOptions);
  if (!shouldOptimize(req, paths)) {
    tracker?.recordBypassResponse(origin, req, paths);
    return origin;
  }
  const result = await optimize(req, origin, paths, { onDecision: tracker?.observeDecision });
  tracker?.recordResponse(result);
  return result;
}

const pick = ({ result, reason, htmlBytesBefore, htmlBytesAfter }) => [result, reason, htmlBytesBefore, htmlBytesAfter];

// --- Portability ---------------------------------------------------------------

// Static import/export statements at the start of a line (comments are ignored).
const IMPORT_RE = /^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm;

/** Source of every module reachable from analytics/index.mjs, keyed by repository path. */
function runtimeGraph(url = new URL("./index.mjs", import.meta.url), seen = new Map()) {
  const name = url.href.slice(new URL("..", import.meta.url).href.length);
  if (seen.has(name)) return seen;
  const source = readFileSync(url, "utf8");
  seen.set(name, source);
  for (const [, spec] of source.matchAll(IMPORT_RE)) {
    assert.match(spec, /^\.\.?\//, `${name} imports ${spec}`);
    runtimeGraph(new URL(spec, url), seen);
  }
  return seen;
}

// Only the runtime closure has to be portable: Node tools may share this directory.
test("the runtime closure is analytics plus core's reader and policy, on Web APIs only", () => {
  const graph = runtimeGraph();
  assert.deepEqual([...graph.keys()].sort(), [
    "analytics/index.mjs", "analytics/schema.mjs", "analytics/sinks.mjs", "core/policy.mjs", "core/reader.mjs",
  ]);
  for (const [name, source] of graph) {
    assert.doesNotMatch(source, /\bimport\s*\(/, `${name} uses dynamic import()`);
    assert.doesNotMatch(source, /["']node:/, `${name} references node:*`);
    assert.doesNotMatch(source, /\brequire\s*\(/, `${name} uses require()`);
    for (const nodeOnly of ["process.", "Buffer", "__dirname", "__filename", "global."]) {
      assert.ok(!source.includes(nodeOnly), `${name} uses Node-only ${nodeOnly}`);
    }
  }
});

test("index re-exports every schema and sink export", () => {
  for (const module of [schema, sinks]) {
    for (const [name, value] of Object.entries(module)) assert.equal(analytics[name], value, name);
  }
  assert.equal(analytics.readerFamily("claude-user"), "Claude-User");
});

// --- Schema --------------------------------------------------------------------

test("enums are frozen, unique and in contract order", () => {
  assert.equal(schema.EVENT_SCHEMA, "marque.response.v1");
  assert.deepEqual(EVENT_KEYS, [
    "schema", "ts", "environment", "adapter", "page", "reader", "result", "reason", "htmlBytesBefore", "htmlBytesAfter",
  ]);
  assert.deepEqual(schema.EVENT_ENVIRONMENTS, ["production", "test"]);
  assert.deepEqual(schema.EVENT_ADAPTERS, ["cloudflare", "vercel", "aws", "static", "custom"]);
  assert.deepEqual(schema.EVENT_RESULTS, ["compact", "original", "error"]);
  assert.deepEqual(READER_FAMILIES, ["ChatGPT-User", "Claude-User", "Perplexity-User"]);
  assert.deepEqual(schema.INTERNAL_SUBREQUEST_HEADERS, ["x-marque-bypass", "x-marque-origin-fetch", "x-middleware-subrequest"]);
  assert.deepEqual(EVENT_REASONS, [
    "optimized", "prebuilt", "no_change",
    "query_string", "unsafe_request_header", "request_cache_control_malformed", "request_no_transform", "request_bypass",
    "status_not_200", "not_html", "unsupported_charset", "response_set_cookie", "response_signed", "cache_control_malformed",
    "cache_control_forbidden", "cache_control_not_public", "cdn_cache_control_malformed", "cdn_cache_control_forbidden",
    "content_length_invalid", "too_large", "body_unavailable",
    "binary_body", "stream_error", "empty_body", "invalid_utf8", "malformed_html", "html_shell", "streamed_suspense",
    "nul_byte", "runtime_error", "variant_unavailable", "not_optimized",
    "upstream_4xx", "upstream_5xx", "upstream_error", "upstream_timeout", "invalid_response", "adapter_error",
  ]);
  for (const list of Object.values(schema).filter(Array.isArray)) {
    assert.ok(Object.isFrozen(list));
    assert.equal(new Set(list).size, list.length);
  }
  for (const reason of EVENT_REASONS) assert.match(reason, /^[a-z0-9_]+$/);
});

test("reasons by result are frozen, cover EVENT_REASONS exactly and share only too_large", () => {
  assert.ok(Object.isFrozen(EVENT_REASONS_BY_RESULT));
  assert.deepEqual(Object.keys(EVENT_REASONS_BY_RESULT), schema.EVENT_RESULTS);
  for (const list of Object.values(EVENT_REASONS_BY_RESULT)) {
    assert.ok(Object.isFrozen(list));
    assert.equal(new Set(list).size, list.length);
  }
  assert.equal(EVENT_REASONS.length, 38);
  assert.deepEqual(new Set(Object.values(EVENT_REASONS_BY_RESULT).flat()), new Set(EVENT_REASONS));
  const resultsFor = reason => schema.EVENT_RESULTS.filter(result => isReasonForResult(reason, result));
  assert.deepEqual(EVENT_REASONS.filter(reason => resultsFor(reason).length !== 1), ["too_large"]);
  assert.deepEqual(resultsFor("too_large"), ["original", "error"]);
  for (const result of [undefined, null, "ok", "toString", "__proto__", ["compact"]]) {
    assert.equal(isReasonForResult("optimized", result), false, String(result));
  }
});

test("createEvent builds a plain event with exactly the contract keys, in order", () => {
  const { schema: _, ...input } = event();
  const made = createEvent({ ...input, extra: "dropped", url: "https://x.example" });
  assert.equal(Object.getPrototypeOf(made), Object.prototype);
  assert.deepEqual(Object.keys(made), EVENT_KEYS);
  assert.deepEqual(made, event());
  assert.deepEqual(validateEvent(made), { ok: true });
});

test("createEvent rejects unknown readers, results and pages, and coerces the rest", () => {
  for (const bad of [
    { reader: "claude-user" }, { reader: "GPTBot" }, { reader: undefined }, { result: "ok" }, { result: undefined },
    { page: "https://x.example/pricing" }, { page: "/pricing?a=1" }, { page: null }, { page: "" },
  ]) assert.equal(createEvent(event(bad)), null, JSON.stringify(bad));
  for (const input of [null, undefined, "x", 1]) assert.equal(createEvent(input), null);

  for (const bytes of [-1, 1.5, NaN, Infinity, 2 ** 53, "12", undefined]) {
    const made = createEvent(event({ htmlBytesBefore: bytes, htmlBytesAfter: bytes }));
    assert.deepEqual([made.htmlBytesBefore, made.htmlBytesAfter], [null, null], String(bytes));
  }
  assert.equal(createEvent(event({ htmlBytesBefore: 0 })).htmlBytesBefore, 0);
  assert.deepEqual(pick(createEvent(event({ result: "error", reason: "upstream_5xx" }))), ["error", "upstream_5xx", null, null]);
});

test("a reason that contradicts its result becomes the default in createEvent and is rejected everywhere else", () => {
  const defaults = { compact: "optimized", original: "not_optimized", error: "adapter_error" };
  for (const [result, reason] of CONTRADICTIONS) {
    const bytes = result === "error" ? { htmlBytesBefore: null, htmlBytesAfter: null } : {};
    const bad = event({ result, reason, ...bytes });
    const label = `${result}/${reason}`;
    const made = createEvent(bad);
    assert.deepEqual(made, { ...bad, reason: defaults[result] }, label);
    assert.deepEqual(validateEvent(made), { ok: true }, label);
    assert.deepEqual(validateEvent(bad), { ok: false, reason: "invalid_reason" }, label);
    assert.equal(serializeEvent(bad), null, label);
    assert.equal(parseEventLine(JSON.stringify(bad)), null, label);
    assert.equal(toAnalyticsEngineDataPoint(bad), null, label);
  }
});

test("route paths and aliases accept only safe page IDs", () => {
  for (const ok of ["/", "/pricing", "/pricing/", "/a.b/c-d_e", "/.well-known/x", "/a..b", `/${"a".repeat(254)}`]) {
    assert.equal(isSafeRoutePath(ok), true, ok);
  }
  const unsafe = [
    "", "/a//b", "//host/x", "/a/*", "/a?b=1", "/a#b", "/a%20b", "/a\\b", "/a b", "/a\n", "/a\u0000", "/a\u001f",
    "/a\u007f", "/a\u0085", "/a\u00a0", "/a<b", "/a>b", '/a"b', "/a`b", "/précios", "/价格", "/a\u{1f600}", "/a\uffff", "/..", "/../a", "/a/../b", "/a/.", "/./a", null, undefined, 1, {}, ["/a"],
  ];
  for (const bad of [...unsafe, "pricing", "https://x.example/a", `/${"a".repeat(255)}`]) {
    assert.equal(isSafeRoutePath(bad), false, JSON.stringify(bad));
  }
  for (const ok of ["pricing", "/pricing", "Plans_v2.1", "-x", "a/b", "a".repeat(128)]) assert.equal(isSafePageAlias(ok), true, ok);
  for (const bad of [...unsafe, ".hidden", "a:b", "https://x.example", "me@x.example", "précios", "a".repeat(129)]) {
    assert.equal(isSafePageAlias(bad), false, JSON.stringify(bad));
  }
});

test("buildPageTable enrolls only valid routes and falls back from invalid aliases", () => {
  const table = buildPageTable(
    ["/pricing", "/guides/*", "/a?b", "/a#b", "/a/../b", "/a//b", "/a\u0000", "docs", 7, "/plans"],
    { "/pricing": "pricing-page", "/plans": "https://x.example/?token=1", "/secret": "secret" },
  );
  assert.deepEqual([...table], [["/pricing", "pricing-page"], ["/plans", "/plans"]]);
  assert.deepEqual([...buildPageTable(" /pricing, /plans ,,/bad*", new Map([["/plans", "plans"], ["/x", "x"]]))],
    [["/pricing", "/pricing"], ["/plans", "plans"]]);
  for (const paths of [undefined, null, 1, {}, "", []]) assert.equal(buildPageTable(paths, { "/a": "a" }).size, 0);
  for (const aliases of [null, "x", 1, { "/pricing": 7 }]) assert.equal(buildPageTable(["/pricing"], aliases).get("/pricing"), "/pricing");
});

test("prototype keys never match a route or an alias", () => {
  const table = buildPageTable(["/pricing", "__proto__", "constructor", "/constructor"], {});
  for (const key of ["__proto__", "constructor", "toString"]) {
    assert.equal(table.get(key), undefined);
    assert.equal(resolvePageId(request(), table, key), null);
  }
  const inherited = Object.create({ "/pricing": "inherited" });
  assert.equal(buildPageTable(["/pricing"], inherited).get("/pricing"), "/pricing");
});

test("normalizers never echo unrecognised input", () => {
  for (const v of [undefined, null, "", "production"]) assert.equal(normalizeEnvironment(v), "production");
  for (const v of ["test", "prod", "Production", "staging s3cr3t", 0, {}, []]) assert.equal(normalizeEnvironment(v), "test");
  for (const v of schema.EVENT_ADAPTERS) assert.equal(normalizeAdapter(v), v);
  for (const v of [undefined, "AWS", "s3cr3t", {}]) assert.equal(normalizeAdapter(v), "custom");
  for (const [result, fallback] of [["compact", "optimized"], ["original", "not_optimized"], ["error", "adapter_error"], ["?", "adapter_error"]]) {
    const allowed = EVENT_REASONS_BY_RESULT[result] ?? [];
    for (const v of EVENT_REASONS) assert.equal(normalizeReason(v, result), allowed.includes(v) ? v : fallback, `${result}/${v}`);
    for (const v of [undefined, null, "fetch https://x.example failed", {}, "toString"]) assert.equal(normalizeReason(v, result), fallback);
  }
  for (const [result, reason, want] of [
    ["compact", "upstream_error", "optimized"], ["original", "optimized", "not_optimized"], ["error", "optimized", "adapter_error"],
    ["compact", "too_large", "optimized"], ["original", "too_large", "too_large"], ["error", "too_large", "too_large"],
  ]) assert.equal(normalizeReason(reason, result), want, `${result}/${reason}`);
});

test("formatTimestamp gives UTC seconds and falls back to now", () => {
  const ms = Date.UTC(2026, 11, 21, 17, 51, 16, 987);
  for (const input of [ms, new Date(ms), "2026-12-21T17:51:16.987Z", TS, "2026-12-21T12:51:16-05:00"]) {
    assert.equal(formatTimestamp(input), TS);
  }
  assert.equal(formatTimestamp(0), "1970-01-01T00:00:00Z");
  assert.equal(formatTimestamp("2026-12-21"), "2026-12-21T00:00:00Z");
  // An offset-less date-time is ambiguous, and years past 9999 do not fit the format.
  for (const bad of [undefined, null, NaN, Infinity, "nope", "2026-12-21T17:51:16", new Date(NaN), 9e14, {}, true]) {
    const before = Math.floor(Date.now() / 1000) * 1000;
    const out = formatTimestamp(bad);
    assert.match(out, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(Date.parse(out) >= before && Date.parse(out) <= Date.now(), `${String(bad)} -> ${out}`);
  }
});

test("validate, serialize and parse round-trip valid events", () => {
  for (const valid of [
    event(),
    event({ page: "pricing-page", environment: "test", htmlBytesBefore: null, htmlBytesAfter: null }),
    event({ result: "original", reason: "too_large", htmlBytesBefore: 0, htmlBytesAfter: null }),
    event({ result: "error", reason: "upstream_timeout", htmlBytesBefore: null, htmlBytesAfter: null }),
  ]) {
    assert.deepEqual(validateEvent(valid), { ok: true });
    const line = serializeEvent(valid);
    assert.equal(line, JSON.stringify(valid));
    assert.ok(!line.includes("\n"));
    assert.deepEqual(parseEventLine(line), valid);
    assert.deepEqual(parseEventLine(`${line}\n`), valid);
  }
});

test("validate, serialize and parse reject everything else, with a fixed reason", () => {
  const { ts: _, ...missing } = event();
  const cases = [
    [missing, "invalid_keys"],
    [event({ extra: 1 }), "invalid_keys"],
    [{ ...missing, url: "x" }, "invalid_keys"],
    [event({ schema: "marque.response.v2" }), "invalid_schema"],
    ...["2026-12-21T17:51:16.000Z", "2026-12-21 17:51:16Z", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", `${TS}\n`, 1, null]
      .map(ts => [event({ ts }), "invalid_ts"]),
    [event({ environment: "prod" }), "invalid_environment"],
    [event({ adapter: "fly" }), "invalid_adapter"],
    ...["/a?token=s3cr3t", "https://x.example/", "/a/../b", "", null].map(p => [event({ page: p }), "invalid_page"]),
    [event({ reader: "GPTBot" }), "invalid_reader"],
    [event({ result: "ok" }), "invalid_result"],
    [event({ reason: "s3cr3t" }), "invalid_reason"],
    ...[-1, 1.5, "1"].map(n => [event({ htmlBytesBefore: n }), "invalid_html_bytes_before"]),
    [event({ htmlBytesAfter: -1 }), "invalid_html_bytes_after"],
    [event({ result: "error", reason: "upstream_5xx", htmlBytesAfter: null }), "invalid_html_bytes_before"],
    [event({ result: "error", reason: "upstream_5xx", htmlBytesBefore: null }), "invalid_html_bytes_after"],
    [[], "not_plain_object"], [null, "not_plain_object"], ["x", "not_plain_object"],
  ];
  for (const [value, reason] of cases) {
    assert.deepEqual(validateEvent(value), { ok: false, reason }, JSON.stringify(value));
    assert.equal(serializeEvent(value), null);
    assert.equal(toAnalyticsEngineDataPoint(value), null);
    assert.equal(parseEventLine(JSON.stringify(value)), null);
  }
  class Custom {}
  assert.equal(validateEvent(Object.assign(new Custom(), event())).ok, false);
  assert.equal(validateEvent(Object.assign(Object.create(null), event())).ok, false);
  assert.equal(validateEvent({ ...event(), [Symbol("x")]: 1 }).ok, false);
  assert.equal(validateEvent(Object.defineProperty(event(), "page", { get() { throw new Error("x"); } })).ok, false);
  for (const line of ["", "{", "null", "[]", undefined, null, 7, event(), serializeEvent(event()).replace("{", '{"__proto__":{},')]) {
    assert.equal(parseEventLine(line), null);
  }
});

// --- Metrics extension ---------------------------------------------------------

test("the metrics contract is frozen and extends the base keys", () => {
  assert.equal(schema.EVENT_METRICS_SCHEMA, "marque.metrics.v1");
  assert.deepEqual(EVENT_METRICS_KEYS, [
    "schema", "format", "processingUs", "region", "compression", "compressedBytesBefore", "compressedBytesAfter",
  ]);
  assert.deepEqual(EVENT_EXTENDED_KEYS, [...EVENT_KEYS, "metrics"]);
  assert.deepEqual(schema.EVENT_FORMATS, ["html", "markdown"]);
  assert.deepEqual(schema.EVENT_COMPRESSIONS, ["br", "gzip"]);
  for (const list of [EVENT_METRICS_KEYS, EVENT_EXTENDED_KEYS, schema.EVENT_FORMATS, schema.EVENT_COMPRESSIONS]) assert.ok(Object.isFrozen(list));
  assert.equal(MAX_PROCESSING_US, 3_600_000_000);
  assert.ok(Number.isSafeInteger(MAX_PROCESSING_US * 1_000_000));
});

test("region codes are short lowercase ASCII, normalized by trimming and lowercasing only", () => {
  for (const ok of ["iad1", "sfo1", "us-east-1", "ap-southeast-2", "europe-west4", "lhr", "weur", "ab", "a".repeat(32)]) {
    assert.equal(isValidRegion(ok), true, ok);
    assert.equal(normalizeRegion(ok), ok);
    assert.equal(normalizeRegion(` \t${ok.toUpperCase()}\t `), ok);
  }
  for (const almost of ["IAD", "Us-East-1", " iad1", "iad1 ", "iad1\t"]) {
    assert.equal(isValidRegion(almost), false, JSON.stringify(almost));
    assert.ok(isValidRegion(normalizeRegion(almost)), JSON.stringify(almost));
  }
  for (const bad of [
    "", " ", "a", "1", "a".repeat(33), "us--east", "-iad", "iad-", "1iad", "us east", "us_east_1", "iad1\n", "\niad1", "iad1\r", "iad1\u0000",
    "\u00a0iad1", "https://iad1.example/", "iad1.example.com", "10.0.0.1", "2001:db8::1", "iad1::abcde-1700000000000-0123456789ab",
    "iad1:sfo1", "/iad1", "x-vercel-id: iad1", "iad1,sfo1", "iad1;", "iad1'--", '"iad1"', "iad1%20", "iàd1", "\u212aix1", "ｉad1",
    `iad1${" ".repeat(100_000)}x`,
    null, undefined, 7, true, {}, ["iad1"], new String("iad1"), { toString: () => "iad1" },
  ]) {
    const label = String(bad).slice(0, 40);
    assert.equal(isValidRegion(bad), false, label);
    assert.equal(normalizeRegion(bad), null, label);
  }
});

const BAD_PROCESSING_US = [-1, 1.5, NaN, Infinity, -Infinity, MAX_PROCESSING_US + 1, 2 ** 53, "12", 12n, true, {}, [5]];

test("processing time is whole microseconds up to an hour", () => {
  for (const ok of [0, 1, 1840, MAX_PROCESSING_US]) assert.equal(isValidProcessingUs(ok), true, String(ok));
  for (const bad of [...BAD_PROCESSING_US, null, undefined]) assert.equal(isValidProcessingUs(bad), false, String(bad));
});

test("createEvent without a metrics field gives the unchanged base event", () => {
  const unset = Object.fromEntries([...Object.keys(MEASURED), "metrics"].map(key => [key, undefined]));
  for (const base of Object.values(BASES)) {
    for (const input of [base, { ...base, ...unset }, { ...base, metrics: null }, { ...base, ...unset, metrics: null }]) {
      const made = createEvent(input);
      assert.deepEqual(Object.keys(made), EVENT_KEYS);
      assert.equal(JSON.stringify(made), JSON.stringify(base));
    }
    // An object opts in, even an empty one. In a finished event a null is still refused.
    const extended = createEvent({ ...base, metrics: {} });
    assert.deepEqual(Object.keys(extended), EVENT_EXTENDED_KEYS);
    assert.deepEqual(extended, { ...base, metrics: metrics() });
    assert.deepEqual(validateEvent({ ...base, metrics: null }), { ok: false, reason: "invalid_metrics" });
  }
});

test("createEvent takes metrics fields directly, nested or both, in contract order", () => {
  const want = event({ metrics: metrics(MEASURED) });
  const reversed = Object.fromEntries(Object.entries(MEASURED).reverse());
  for (const input of [event(MEASURED), event({ metrics: MEASURED }), event({ metrics: { ...reversed, url: "dropped" } }), want]) {
    const made = createEvent(input);
    assert.deepEqual(Object.keys(made), EVENT_EXTENDED_KEYS);
    assert.deepEqual(Object.keys(made.metrics), EVENT_METRICS_KEYS);
    assert.deepEqual(made, want);
    assert.notEqual(made.metrics, input.metrics);
    assert.deepEqual(validateEvent(made), { ok: true });
  }
  // A direct field wins, even a null or invalid one; an undefined one does not.
  const both = createEvent(event({ region: "sfo1", format: null, processingUs: undefined, metrics: MEASURED }));
  assert.deepEqual(both.metrics, metrics({ ...MEASURED, region: "sfo1", format: null }));
});

test("any single metrics field adds the whole extension, with null for what was not measured", () => {
  for (const [key, value] of Object.entries({ format: "html", processingUs: 0, region: "iad1" })) {
    assert.deepEqual(createEvent(event({ [key]: value })).metrics, metrics({ [key]: value }), key);
    assert.deepEqual(createEvent(event({ [key]: value, metrics: null })).metrics, metrics({ [key]: value }), key);
  }
  for (const key of Object.keys(MEASURED)) assert.deepEqual(createEvent(event({ [key]: null })).metrics, metrics(), key);
  for (const nested of [{}, "x", 7, []]) assert.deepEqual(createEvent(event({ metrics: nested })).metrics, metrics(), String(nested));
});

test("createEvent keeps only the format each result can have", () => {
  for (const [result, allowed] of [["compact", ["html", "markdown"]], ["original", ["html"]], ["error", []]]) {
    for (const format of ["html", "markdown", null, "HTML", "text/html", 1, ["html"]]) {
      const made = createEvent({ ...BASES[result], format });
      assert.equal(made.metrics.format, allowed.includes(format) ? format : null, `${result}/${format}`);
      assert.deepEqual(validateEvent(made), { ok: true });
    }
  }
});

test("an error keeps its processing time and region and nothing else", () => {
  const made = createEvent({ ...BASES.error, ...MEASURED, htmlBytesBefore: 9, htmlBytesAfter: 3 });
  assert.deepEqual(made, { ...BASES.error, metrics: metrics({ processingUs: 1840, region: "iad1" }) });
});

test("compression is kept only as a complete, valid triple", () => {
  const triple = { compression: "gzip", compressedBytesBefore: 0, compressedBytesAfter: 12 };
  for (const compression of ["br", "gzip"]) {
    for (const result of ["compact", "original"]) {
      assert.deepEqual(createEvent({ ...BASES[result], ...triple, compression }).metrics, metrics({ ...triple, compression }));
    }
  }
  const bytes = ["compressedBytesBefore", "compressedBytesAfter"].flatMap(key =>
    [undefined, null, -1, 1.5, NaN, Infinity, 2 ** 53, "12"].map(value => ({ [key]: value })));
  for (const bad of [...bytes, ...[undefined, null, "zstd", "BR", "identity", "", 1].map(compression => ({ compression }))]) {
    const made = createEvent(event({ region: "iad1", ...triple, ...bad }));
    assert.deepEqual(made.metrics, metrics({ region: "iad1" }), JSON.stringify(bad));
  }
});

test("bad metrics never lose the event", () => {
  for (const processingUs of BAD_PROCESSING_US) {
    assert.deepEqual(createEvent(event({ processingUs, region: "iad1" })), event({ metrics: metrics({ region: "iad1" }) }), String(processingUs));
  }
  const junk = Object.fromEntries(Object.keys(MEASURED).map(key => [key, { s3cr3t: key }]));
  assert.deepEqual(createEvent(event(junk)), event({ metrics: metrics() }));
  assert.deepEqual(createEvent(event({ metrics: junk })), event({ metrics: metrics() }));
  for (const key of Object.keys(MEASURED)) {
    const hostile = throwing(key);
    assert.deepEqual(createEvent(event({ metrics: hostile })), event({ metrics: metrics() }), key);
    assert.deepEqual(createEvent(Object.defineProperties(event(), Object.getOwnPropertyDescriptors(hostile))), event(), key);
  }
});

test("extended events round-trip, in canonical order whatever order they came in", () => {
  const reverse = value => Object.fromEntries(Object.entries(value).reverse());
  for (const valid of [
    event({ metrics: metrics(MEASURED) }),
    event({ metrics: metrics() }),
    event({ metrics: metrics({ format: "html", processingUs: 0 }) }),
    event({ metrics: metrics({ processingUs: MAX_PROCESSING_US, compression: "gzip", compressedBytesBefore: 0, compressedBytesAfter: 0 }) }),
    { ...BASES.original, metrics: metrics({ ...MEASURED, format: "html" }) },
    { ...BASES.original, metrics: metrics() },
    { ...BASES.error, metrics: metrics({ processingUs: 7, region: "us-east-1" }) },
    ...Object.values(BASES),
  ]) {
    const line = JSON.stringify(valid);
    const shuffled = reverse(valid);
    if (valid.metrics) shuffled.metrics = reverse(valid.metrics);
    assert.notEqual(JSON.stringify(shuffled), line);
    for (const given of [valid, Object.freeze(shuffled)]) {
      assert.deepEqual(validateEvent(given), { ok: true });
      assert.equal(serializeEvent(given), line);
      const canonical = canonicalizeEvent(given);
      assert.equal(JSON.stringify(canonical), line);
      assert.notEqual(canonical, given);
      if (given.metrics) assert.notEqual(canonical.metrics, given.metrics);
      assert.deepEqual(parseEventLine(JSON.stringify(given)), valid);
    }
  }
});

test("validateEvent rejects every other metrics value with a fixed reason", () => {
  const { region: _, ...missing } = metrics();
  const triple = { compression: "br", compressedBytesBefore: 9, compressedBytesAfter: 3 };
  const cases = [
    ...[null, undefined, "x", 7, [], new Map(), Object.create(null), Object.assign(Object.create({}), metrics())]
      .map(value => ["compact", value, "invalid_metrics"]),
    ["compact", {}, "invalid_metrics_keys"],
    ["compact", missing, "invalid_metrics_keys"],
    ["compact", { ...missing, url: "x" }, "invalid_metrics_keys"],
    ["compact", metrics({ extra: null }), "invalid_metrics_keys"],
    ["compact", { ...metrics(), [Symbol("x")]: 1 }, "invalid_metrics_keys"],
    ["compact", Object.defineProperty(metrics(), "region", { enumerable: false }), "invalid_metrics_keys"],
    ...["marque.metrics.v2", "marque.response.v1", null].map(value => ["compact", metrics({ schema: value }), "invalid_metrics_schema"]),
    ...["HTML", "json", "", undefined, 1].map(format => ["compact", metrics({ format }), "invalid_format"]),
    ["original", metrics({ format: "markdown" }), "invalid_format"],
    ["error", metrics({ format: "html" }), "invalid_format"],
    ["error", metrics({ format: "markdown" }), "invalid_format"],
    ...[...BAD_PROCESSING_US, undefined].map(processingUs => ["compact", metrics({ processingUs }), "invalid_processing_us"]),
    ...["IAD1", " iad1", "iad1\n", "10.0.0.1", "https://x.example", "iad1::abc-123", "x-vercel-id: iad1", "a", "us--east", "", undefined, 1]
      .map(region => ["error", metrics({ region }), "invalid_region"]),
    ...["zstd", "BR", "", undefined, 1].map(compression => ["compact", metrics({ ...triple, compression }), "invalid_compression"]),
    ...[-1, 1.5, "9", undefined].flatMap(n => [
      ["compact", metrics({ ...triple, compressedBytesBefore: n }), "invalid_compressed_bytes_before"],
      ["original", metrics({ ...triple, compressedBytesAfter: n }), "invalid_compressed_bytes_after"],
    ]),
    // Every way to half-fill the triple.
    ["compact", metrics({ ...triple, compression: null }), "invalid_compression"],
    ["compact", metrics({ compressedBytesBefore: 9 }), "invalid_compression"],
    ["compact", metrics({ compressedBytesAfter: 3 }), "invalid_compression"],
    ["compact", metrics({ ...triple, compressedBytesBefore: null }), "invalid_compressed_bytes_before"],
    ["compact", metrics({ ...triple, compressedBytesAfter: null }), "invalid_compressed_bytes_after"],
    ["compact", metrics({ compression: "br" }), "invalid_compressed_bytes_before"],
    // Nothing was delivered, so nothing was compressed.
    ["error", metrics(triple), "invalid_compression"],
    ["error", metrics({ compressedBytesBefore: 9 }), "invalid_compressed_bytes_before"],
    ["error", metrics({ compressedBytesAfter: 3 }), "invalid_compressed_bytes_after"],
  ];
  for (const [result, value, reason] of cases) {
    const bad = { ...BASES[result], metrics: value };
    assert.deepEqual(validateEvent(bad), { ok: false, reason }, `${result} ${String(JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? `${v}n` : v)))}`);
    assert.equal(canonicalizeEvent(bad), null);
    assert.equal(serializeEvent(bad), null);
    assert.equal(toAnalyticsEngineDataPoint(bad), null);
  }
  const extended = event({ metrics: metrics() });
  assert.deepEqual(validateEvent({ ...extended, extra: 1 }), { ok: false, reason: "invalid_keys" });
  assert.deepEqual(validateEvent({ ...event(), region: "iad1" }), { ok: false, reason: "invalid_keys" });
  assert.deepEqual(validateEvent({ ...extended, schema: "marque.response.v2" }), { ok: false, reason: "invalid_schema" });
  assert.equal(parseEventLine(JSON.stringify({ ...event(), metrics: null })), null);
  assert.equal(parseEventLine(serializeEvent(extended).replace('"metrics":{', '"metrics":{"__proto__":{},')), null);
});

test("a getter that changes or throws after validation never reaches the copy", () => {
  /** `target` with `key` giving `first` for `reads` reads, then `then()`. */
  const shifting = (target, key, first, then, reads) => {
    let count = 0;
    return Object.defineProperty(target, key, { enumerable: true, get: () => (count++ < reads ? first : then()) });
  };
  let caught = 0;
  for (const then of [() => "https://s3cr3t.example", () => { throw new Error("s3cr3t"); }]) {
    for (let reads = 0; reads < 8; reads += 1) {
      for (const make of [
        () => shifting(event(), "page", "/pricing", then, reads),
        () => event({ metrics: shifting(metrics(), "region", "iad1", then, reads) }),
        () => shifting(event({ metrics: null }), "metrics", metrics({ region: "iad1" }), then, reads),
      ]) {
        const canonical = canonicalizeEvent(make());
        const line = serializeEvent(make());
        if (canonical === null) caught += 1;
        else assert.deepEqual(validateEvent(canonical), { ok: true });
        assert.ok(line === null || (parseEventLine(line) && !line.includes("s3cr3t")));
      }
    }
  }
  assert.ok(caught > 0);
  for (const junk of [null, undefined, "x", 1, [], {}, event({ extra: 1 })]) assert.equal(canonicalizeEvent(junk), null);
});

// --- Workers Analytics Engine --------------------------------------------------

test("data points have the documented index, blob and double order", () => {
  assert.deepEqual(schema.ANALYTICS_ENGINE_BLOBS, ["page", "reader", "result", "reason", "environment", "adapter", "schema"]);
  assert.deepEqual(schema.ANALYTICS_ENGINE_DOUBLES,
    ["count", "compact", "original", "error", "htmlBytesMeasured", "htmlBytesBefore", "htmlBytesAfter", "htmlBytesSaved"]);
  for (const reader of READER_FAMILIES) {
    const point = toAnalyticsEngineDataPoint(event({ reader }));
    assert.deepEqual(point, {
      indexes: [reader],
      blobs: ["/pricing", reader, "compact", "optimized", "production", "cloudflare", "marque.response.v1"],
      doubles: [1, 1, 0, 0, 1, 6412, 2345, 4067],
    });
    assert.ok(utf8(point.indexes[0]) <= 15 && schema.ANALYTICS_ENGINE_MAX_INDEX_BYTES === 96);
  }
  const doubles = overrides => toAnalyticsEngineDataPoint(event(overrides)).doubles;
  assert.deepEqual(doubles({ result: "original", reason: "no_change", htmlBytesAfter: 6412 }), [1, 0, 1, 0, 1, 6412, 6412, 0]);
  assert.deepEqual(doubles({ result: "original", reason: "not_html", htmlBytesBefore: null, htmlBytesAfter: null }), [1, 0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(doubles({ result: "error", reason: "upstream_5xx", htmlBytesBefore: null, htmlBytesAfter: null }), [1, 0, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual(doubles({ htmlBytesAfter: null }), [1, 1, 0, 0, 0, 0, 0, 0], "a half-measured event adds no bytes");
  assert.deepEqual(doubles({ htmlBytesBefore: 10, htmlBytesAfter: 12 }), [1, 1, 0, 0, 1, 10, 12, -2], "savings are signed, not clamped to 0");
});

test("metrics leave the data point layout as it was", () => {
  for (const base of Object.values(BASES)) {
    const point = toAnalyticsEngineDataPoint(createEvent({ ...base, ...MEASURED }));
    assert.deepEqual(point, toAnalyticsEngineDataPoint(base));
    assert.deepEqual([point.blobs.length, point.doubles.length], [7, 8]);
  }
});

test("sample-weighted sums give the compact share and measured byte totals", () => {
  const none = { htmlBytesBefore: null, htmlBytesAfter: null };
  const rows = [
    [1, event({ htmlBytesBefore: 1000, htmlBytesAfter: 400 })],
    [10, event({ htmlBytesBefore: 2000, htmlBytesAfter: 500 })],
    [10, event({ htmlBytesBefore: 100, htmlBytesAfter: 150 })], // the HTML grew
    [1, event({ result: "original", reason: "no_change", htmlBytesBefore: 300, htmlBytesAfter: 300 })],
    [10, event({ result: "original", reason: "query_string", ...none })],
    [10, event({ result: "error", reason: "upstream_5xx", ...none })],
    [1, event({ result: "error", reason: "upstream_timeout", ...none })],
  ].map(([interval, e]) => ({ _sample_interval: interval, doubles: toAnalyticsEngineDataPoint(e).doubles }));
  const sum = name => {
    const i = schema.ANALYTICS_ENGINE_DOUBLES.indexOf(name);
    return rows.reduce((total, row) => total + row._sample_interval * row.doubles[i], 0);
  };
  assert.equal(sum("count"), 43);
  assert.deepEqual([sum("compact"), sum("original"), sum("error")], [21, 11, 11]);
  assert.equal(sum("compact") / (sum("compact") + sum("original")), 21 / 32, "errors are outside the denominator");
  assert.equal(sum("htmlBytesMeasured"), 22);
  assert.equal(sum("htmlBytesBefore"), 1000 + 20000 + 1000 + 300);
  assert.equal(sum("htmlBytesAfter"), 400 + 5000 + 1500 + 300);
  assert.equal(sum("htmlBytesSaved"), 600 + 15000 - 500);
  assert.equal(sum("htmlBytesBefore") - sum("htmlBytesAfter"), sum("htmlBytesSaved"));
});

// --- Sinks ---------------------------------------------------------------------

/** Run `fn`, let rejections surface, and assert none went unhandled. */
async function withoutUnhandledRejections(fn) {
  const seen = [];
  const listener = reason => seen.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await fn();
    await tick();
    await tick();
  } finally {
    process.off("unhandledRejection", listener);
  }
  assert.deepEqual(seen, []);
}

const boom = () => { throw new Error("boom"); };
const reject = () => Promise.reject(new Error("boom"));

test("sink factories return null for unusable input", () => {
  for (const bad of [undefined, null, 1, "x", {}]) assert.equal(createCallbackSink(bad), null);
  for (const bad of [null, 1, "x", {}, true]) assert.equal(createJsonLineSink(bad), null);
  assert.equal(typeof createJsonLineSink(), "function");
  for (const bad of [undefined, null, "x", {}, { writeDataPoint: 1 }, () => {}]) assert.equal(createAnalyticsEngineSink(bad), null);
  for (const bad of [undefined, null, {}, [], [null, undefined, 1]]) assert.equal(createCompositeSink(bad), null);
});

test("a composite of one wraps a raw function and returns an isolated sink as it is", () => {
  const isolated = [
    createCallbackSink(() => {}),
    createJsonLineSink(() => {}),
    createAnalyticsEngineSink({ writeDataPoint() {} }),
    createCompositeSink([() => {}]),
    createCompositeSink([() => {}, () => {}]),
  ];
  for (const iso of isolated) assert.equal(createCompositeSink([null, iso]), iso);
  const raw = () => {};
  for (const sink of [createCompositeSink([raw]), createCompositeSink([null, raw, undefined])]) {
    assert.equal(typeof sink, "function");
    assert.notEqual(sink, raw);
    assert.equal(createCompositeSink([sink]), sink, "wrapped once only");
  }
});

/** Both ways to compose a single raw function. */
const singles = fn => [createCompositeSink([fn]), createCompositeSink([null, fn, undefined])];

test("a composite of one raw function gives it a copy of the event", () => {
  const seen = [];
  for (const sink of singles(e => { e.page = "/hacked"; e.extra = 1; seen.push(e); })) {
    const original = event();
    sink(original);
    dispatchToSink(sink, original);
    assert.deepEqual(original, event());
  }
  assert.deepEqual(seen, Array(4).fill({ ...event(), page: "/hacked", extra: 1 }));
});

test("a composite of one raw function hands waitUntil its pending work only", async () => {
  for (const index of [0, 1]) {
    for (const viaDispatch of [false, true]) {
      let release;
      let done = false;
      const gate = new Promise(resolve => { release = resolve; });
      const waited = [];
      const waitUntil = p => { waited.push(p); };
      const send = sink => viaDispatch ? dispatchToSink(sink, event(), waitUntil) : sink(event(), { waitUntil });

      send(singles(async () => { await gate; done = true; throw new Error("late"); })[index]);
      assert.equal(waited.length, 1);
      assert.ok(waited[0] instanceof Promise);
      assert.equal(await Promise.race([waited[0].then(() => "settled"), tick().then(() => "pending")]), "pending");
      release();
      assert.equal(await waited[0], undefined);
      assert.equal(done, true);

      send(singles(() => 1)[index]);
      send(singles(boom)[index]);
      assert.equal(waited.length, 1, "synchronous work leaves nothing to wait for");
    }
  }
});

test("a composite copies the event once per child, whoever built the child", () => {
  let copies = 0;
  const counted = new Proxy(event(), { ownKeys(target) { copies += 1; return Reflect.ownKeys(target); } });
  const seen = [];
  const mutate = e => { seen.push(e.page); e.page = "/hacked"; };
  const nested = createCompositeSink([mutate, createCallbackSink(mutate)]);
  createCompositeSink([mutate, createCallbackSink(mutate), nested])(counted);
  assert.equal(copies, 4);
  assert.deepEqual(seen, Array(4).fill("/pricing"));
  assert.equal(counted.page, "/pricing");
});

test("every sink contains sync throws, rejections and odd thenables", () => withoutUnhandledRejections(async () => {
  const failures = [
    boom, reject, async () => boom(),
    () => ({ then() { throw new Error("then boom"); } }),
    () => ({ then(_, no) { no(new Error("then rejects")); } }),
    () => ({ get then() { throw new Error("getter boom"); } }),
  ];
  const waits = [undefined, boom, reject, () => {}, "not a function"];
  for (const fail of failures) {
    const all = [
      createCallbackSink(fail),
      createJsonLineSink(fail),
      createAnalyticsEngineSink({ writeDataPoint: fail }),
      createCompositeSink([fail, fail]),
      ...singles(fail),
    ];
    for (const waitUntil of waits) {
      assert.equal(dispatchToSink(fail, event(), waitUntil), undefined);
      for (const sink of all) {
        dispatchToSink(sink, event(), waitUntil);
        const ret = sink(event(), { waitUntil }); // called directly, without dispatchToSink
        assert.ok(ret === undefined || ret instanceof Promise);
        await ret;
        sink(event(), null);
      }
    }
  }
  assert.doesNotThrow(() => dispatchToSink(null, event()));
}));

test("dispatch hands waitUntil one promise that fulfils after the sink settles, and never waits itself", async () => {
  let release;
  let done = false;
  const pending = new Promise(resolve => { release = resolve; }).then(() => { done = true; throw new Error("late"); });
  const waited = [];
  dispatchToSink(createCompositeSink([() => pending, async () => {}]), event(), p => { waited.push(p); });
  assert.equal(done, false);
  assert.equal(waited.length, 1);
  release();
  assert.equal(await waited[0], undefined);
  assert.equal(done, true);
  dispatchToSink(() => 1, event(), p => { waited.push(p); });
  assert.equal(waited.length, 1, "synchronous sinks leave nothing to wait for");
});

test("one failing composite child never starves or corrupts its siblings", () => withoutUnhandledRejections(async () => {
  for (const first of [boom, reject, e => { e.page = "/hacked"; e.extra = 1; }]) {
    const seen = [];
    const original = event();
    await createCompositeSink([first, e => { seen.push(e); }, async e => { seen.push(e); }])(original);
    assert.deepEqual(seen, [event(), event()]);
    assert.deepEqual(original, event());
  }
  const original = event();
  createCallbackSink(e => { e.page = "/hacked"; })(original);
  assert.deepEqual(original, event());
}));

test("no sink can change the metrics the caller or a sibling sees", async () => {
  const extended = () => event({ metrics: metrics(MEASURED) });
  const seen = [];
  const mutate = e => { seen.push(structuredClone(e)); e.metrics.region = "hacked"; e.metrics.extra = 1; };
  const nested = createCompositeSink([mutate, createCallbackSink(mutate)]);
  for (const [sink, calls] of [
    [createCallbackSink(mutate), 1], [createCompositeSink([mutate]), 1], [createCompositeSink([mutate, createCallbackSink(mutate), nested]), 4],
  ]) {
    seen.length = 0;
    const original = extended();
    await sink(original);
    assert.deepEqual(seen, Array(calls).fill(extended()));
    assert.deepEqual(original, extended());
  }
  const lines = [];
  createJsonLineSink(line => { lines.push(line); })(extended());
  assert.deepEqual(lines, [JSON.stringify(extended())]);
});

test("the JSON sink writes one line per valid event, to console.log by default", t => {
  const lines = [];
  const sink = createJsonLineSink(line => { lines.push(line); });
  sink(event());
  sink(event({ extra: 1 }));
  assert.deepEqual(lines, [JSON.stringify(event())]);
  const log = t.mock.method(console, "log", () => {});
  createJsonLineSink()(event());
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [[JSON.stringify(event())]]);
});

test("the Analytics Engine sink writes valid points with the binding as receiver", () => {
  const dataset = { points: [], writeDataPoint(p) { this.points.push(p); } };
  const sink = createAnalyticsEngineSink(dataset);
  sink(event());
  sink(event({ reader: "x" }));
  assert.deepEqual(dataset.points, [toAnalyticsEngineDataPoint(event())]);
});

// --- Collector -----------------------------------------------------------------

test("the collector is off without a valid sink or a valid path", () => {
  for (const options of [
    undefined, null, {}, { paths: PATHS }, { paths: PATHS, sink: 1, sinks: [null], onEvent: "x", jsonLog: false, analyticsEngine: {} },
    { paths: PATHS, jsonLog: "true" }, { onEvent() {} }, { paths: [], onEvent() {} }, { paths: ["/bad*"], onEvent() {} },
  ]) {
    const collector = createAnalyticsCollector(options);
    assert.equal(collector.enabled, false);
    const untouchable = new Proxy({}, { get() { throw new Error("request was inspected"); } });
    assert.equal(collector.startRequest(untouchable), null);
  }
});

test("every sink option enables the collector and receives the event", async t => {
  const got = { sink: [], sinks: [], onEvent: [], jsonLog: [], analyticsEngine: [] };
  const push = name => e => { got[name].push(e); };
  const options = {
    sink: push("sink"), sinks: [push("sinks"), null], onEvent: push("onEvent"), jsonLog: push("jsonLog"),
    analyticsEngine: { writeDataPoint: push("analyticsEngine") },
  };
  for (const [name, value] of Object.entries(options)) {
    assert.equal(createAnalyticsCollector({ paths: PATHS, [name]: value }).enabled, true, name);
  }
  const collector = createAnalyticsCollector({ paths: PATHS.join(","), adapter: "aws", environment: "tset", now: () => TS, ...options });
  assert.deepEqual([collector.adapter, collector.environment, collector.pageTable.size], ["aws", "test", 2]);
  const emitted = collector.startRequest(request()).recordResponse(page(), { rewritten: true });
  for (const name of ["sink", "sinks", "onEvent"]) assert.deepEqual(got[name], [emitted], name);
  assert.deepEqual(got.jsonLog, [JSON.stringify(emitted)]);
  assert.deepEqual(got.analyticsEngine, [toAnalyticsEngineDataPoint(emitted)]);

  const log = t.mock.method(console, "log", () => {});
  createAnalyticsCollector({ paths: PATHS, jsonLog: true, now: () => TS }).startRequest(request()).recordResponse(page());
  assert.equal(log.mock.callCount(), 1);
});

test("a sink that mutates its event cannot change what the caller or other sinks see", () => {
  const { collector, events } = setup({ sink: e => { e.page = "/hacked"; } });
  const emitted = collector.startRequest(request()).recordResponse(page());
  assert.equal(emitted.page, "/pricing");
  assert.equal(events[0].page, "/pricing");
  const alone = createAnalyticsCollector({ paths: PATHS, sink: e => { e.page = "/hacked"; } });
  assert.equal(alone.startRequest(request()).recordResponse(page()).page, "/pricing");
});

test("only GET requests from readers to enrolled pages are tracked", () => {
  const { collector } = setup({ internalHeaders: ["bad header name", "X-Internal"], isInternalSubrequest: r => r.headers.has("x-probe") });
  for (const agent of [null, "Mozilla/5.0", "OAI-SearchBot/1.0", "GPTBot/1.1", "ClaudeBot/1.0", "PerplexityBot/1.0", "NotClaude-User/1.0", "Claude-UserPreview"]) {
    assert.equal(collector.startRequest(request({ agent })), null, String(agent));
  }
  for (const method of ["HEAD", "POST", "PUT", "OPTIONS"]) assert.equal(collector.startRequest(request({ method })), null, method);
  for (const path of ["/", "/careers", "/pricing/", "/PRICING", "/pricing/x", "/constructor"]) {
    assert.equal(collector.startRequest(request({ path })), null, path);
  }
  for (const name of ["x-marque-bypass", "x-marque-origin-fetch", "x-middleware-subrequest", "x-internal", "x-probe"]) {
    assert.equal(collector.startRequest(request({ headers: { [name]: "1" } })), null, name);
  }
  for (const bad of [null, undefined, {}, { method: "GET" }, { method: "GET", headers: {} }, "x"]) assert.equal(collector.startRequest(bad), null);
  for (const reader of READER_FAMILIES) {
    const tracker = collector.startRequest(request({ agent: `Mozilla/5.0 (compatible; ${reader.toLowerCase()}/1.0)` }));
    assert.deepEqual([tracker.reader, tracker.page, tracker.emitted], [reader, "/pricing", false]);
  }
  // A failing predicate cannot break serving, and does not hide the visit.
  assert.ok(setup({ isInternalSubrequest: boom }).collector.startRequest(request()));
});

test("other traffic is dismissed before its URL is read", () => {
  const { collector } = setup();
  const headers = new Headers({ "User-Agent": "Mozilla/5.0" });
  assert.equal(collector.startRequest({ method: "GET", headers, get url() { return assert.fail("url was read"); } }), null);
});

test("isInternalSubrequest and resolvePageId never throw or echo the request", () => {
  for (const bad of [null, undefined, {}, { headers: null }, { headers: { has: boom } }]) assert.equal(isInternalSubrequest(bad, ["x"]), false);
  assert.equal(isInternalSubrequest(request({ headers: { "X-Marque-Bypass": "1" } })), true);
  const table = buildPageTable(PATHS, { "/pricing": "plans" });
  assert.equal(resolvePageId(request({ path: "/pricing?q=1" }), table), "plans");
  assert.equal(resolvePageId(request({ path: "/api/lambda" }), table, "/pricing"), "plans");
  assert.equal(resolvePageId(request(), table, "/careers"), null);
  assert.equal(resolvePageId({ url: "not a url" }, table), null);
  assert.equal(resolvePageId(null, table), null);
  assert.equal(resolvePageId(request(), null), null);
});

test("an explicit path and alias name the page", () => {
  const { collector, events } = setup({ pageAliases: { "/pricing": "plans" } });
  collector.startRequest(request({ path: "/api/marque" }), { path: "/pricing" }).recordResponse(page());
  assert.equal(events[0].page, "plans");
  assert.equal(collector.startRequest(request(), { path: "/careers" }), null);
  assert.ok(collector.startRequest(request(), null));
});

test("a tracker emits at most once, whichever method comes first", () => {
  const calls = [
    t => t.recordResponse(page()), t => t.recordError(new Error("x")), t => t.recordBypassResponse(page(), request(), PATHS),
  ];
  for (const first of calls) {
    const { collector, events } = setup();
    const tracker = collector.startRequest(request());
    assert.ok(first(tracker));
    assert.equal(tracker.emitted, true);
    for (const again of calls) assert.equal(again(tracker), null);
    assert.equal(events.length, 1);
  }
});

test("sink, clock and waitUntil failures never reach the caller", () => withoutUnhandledRejections(async () => {
  for (const onEvent of [boom, reject]) {
    for (const waitUntil of [undefined, boom, reject]) {
      const { collector } = setup({ onEvent, now: boom });
      const emitted = collector.startRequest(request(), { waitUntil }).recordResponse(page());
      assert.equal(validateEvent(emitted).ok, true);
    }
  }
  const waited = [];
  setup({ onEvent: reject }).collector.startRequest(request(), { waitUntil: p => { waited.push(p); } }).recordResponse(page());
  assert.equal(waited.length, 1);
  assert.equal(await waited[0], undefined);
}));

test("an async clock is contained and the event gets the current UTC time", () => withoutUnhandledRejections(async () => {
  const hostile = () => ({ then() { throw new Error("then"); } });
  for (const now of [reject, async () => TS, hostile]) {
    const { collector, events } = setup({ now });
    const before = Math.floor(Date.now() / 1000) * 1000;
    collector.startRequest(request()).recordResponse(page());
    assert.equal(events.length, 1);
    assert.deepEqual(validateEvent(events[0]), { ok: true });
    const ts = Date.parse(events[0].ts);
    assert.ok(ts >= before && ts <= Date.now(), events[0].ts);
  }
}));

test("an async isInternalSubrequest is contained and never hides a visit", () => withoutUnhandledRejections(async () => {
  const hostile = () => ({ then() { throw new Error("then"); } });
  for (const isInternal of [reject, async () => true, async () => false, hostile]) {
    const { collector, events } = setup({ isInternalSubrequest: isInternal, now: reject });
    const before = Math.floor(Date.now() / 1000) * 1000;
    const tracker = collector.startRequest(request());
    assert.ok(tracker);
    tracker.recordResponse(page());
    assert.equal(events.length, 1);
    assert.deepEqual(validateEvent(events[0]), { ok: true });
    const ts = Date.parse(events[0].ts);
    assert.ok(ts >= before && ts <= Date.now(), events[0].ts);
  }
  // Only an exact true marks a request as internal.
  assert.equal(setup({ isInternalSubrequest: () => true }).collector.startRequest(request()), null);
  for (const value of [false, undefined, null, 0, 1, "true", {}]) {
    assert.ok(setup({ isInternalSubrequest: () => value }).collector.startRequest(request()), String(value));
  }
}));

test("end to end: optimized and unchanged pages carry decoded HTML bytes", async () => {
  const { collector, events } = setup();
  const res = await serve(collector, request(), page());
  const body = await res.text();
  assert.ok(utf8(html) > html.length, "fixture has multi-byte text");
  assert.deepEqual(events[0], {
    schema: "marque.response.v1", ts: TS, environment: "production", adapter: "custom", page: "/pricing", reader: "Claude-User",
    result: "compact", reason: "optimized", htmlBytesBefore: utf8(html), htmlBytesAfter: utf8(body),
  });
  assert.ok(events[0].htmlBytesAfter < events[0].htmlBytesBefore);

  const plain = `<!doctype html><title>Pricing</title>${facts}`;
  await serve(collector, request(), page({ body: plain }));
  assert.deepEqual(pick(events[1]), ["original", "no_change", utf8(plain), utf8(plain)]);
});

test("end to end: responses that stay original report why, with bytes only for decoded HTML", async () => {
  const malformed = `<!doctype html>${facts}<script>unclosed(`;
  const shell = '<div id="root"></div><script src="/bundle.js"></script>';
  const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0]);
  const latin1 = new Uint8Array([...new TextEncoder().encode("<p>Caf"), 0xe9, ...new TextEncoder().encode(" pricing</p>")]);
  for (const [origin, reason, bytes] of [
    [page({ headers: { "Cache-Control": "private" } }), "cache_control_forbidden", null],
    [page({ headers: { "Set-Cookie": "a=b" } }), "response_set_cookie", null],
    [page({ headers: { "Content-Type": "application/json" } }), "not_html", null],
    [page({ status: 301, headers: { Location: "/plans" } }), "status_not_200", null],
    [page({ headers: { "Content-Length": "2000000" } }), "too_large", null],
    [page({ body: malformed }), "malformed_html", utf8(malformed)],
    [page({ body: shell }), "html_shell", utf8(shell)],
    [page({ body: "" }), "empty_body", 0],
    [page({ body: gzip }), "binary_body", null],
    [page({ body: latin1 }), "invalid_utf8", null],
    [page({ headers: { "Content-Type": "text/html; charset=us-ascii" } }), "unsupported_charset", null],
  ]) {
    const { collector, events } = setup();
    assert.equal(await serve(collector, request(), origin), origin);
    assert.equal(origin.bodyUsed, false);
    assert.deepEqual(events.map(pick), [["original", reason, bytes, bytes]], reason);
  }
});

test("end to end: request bypasses report core's reason", async () => {
  for (const [req, reason] of [
    [request({ path: "/pricing?utm_source=x" }), "query_string"],
    [request({ headers: { Cookie: "a=b" } }), "unsafe_request_header"],
    [request({ headers: { "Cache-Control": "no-transform" } }), "request_no_transform"],
    [request({ headers: { "Cache-Control": 'ext="unclosed' } }), "request_cache_control_malformed"],
  ]) {
    const { collector, events } = setup();
    await serve(collector, req, page());
    assert.deepEqual(events.map(pick), [["original", reason, null, null]], reason);
  }
});

test("bypass reasons: explicit, adapter fallback, default and never outside the enum", () => {
  const record = (...args) => pick(setup().collector.startRequest(request()).recordBypassResponse(...args))[1];
  assert.equal(record(page(), request(), PATHS), "request_bypass");
  assert.equal(record(page(), request(), PATHS, { fallbackReason: "variant_unavailable" }), "variant_unavailable");
  assert.equal(record(page(), request({ path: "/pricing?a=1" }), PATHS, { reason: "request_bypass" }), "request_bypass");
  assert.equal(record(page(), request({ path: "/pricing?a=1" }), undefined), "query_string", "defaults to the enrolled pages");
  assert.equal(record(page(), request({ path: "/other" }), PATHS), "not_optimized", "path_not_enrolled is not an event reason");
  assert.equal(record(page(), null, PATHS), "not_optimized");
});

test("4xx and 5xx responses are errors without bytes, whatever Marque did", async () => {
  for (const [status, reason] of [[400, "upstream_4xx"], [404, "upstream_4xx"], [499, "upstream_4xx"], [500, "upstream_5xx"], [503, "upstream_5xx"]]) {
    const { collector, events } = setup();
    await serve(collector, request(), page({ status }));
    await serve(collector, request({ path: "/pricing?a=1" }), page({ status }));
    collector.startRequest(request()).recordResponse(page({ status }), { rewritten: true, reason: "optimized", htmlBytesBefore: 9, htmlBytesAfter: 3 });
    assert.deepEqual(events.map(pick), Array(3).fill(["error", reason, null, null]), String(status));
  }
  const { collector } = setup();
  assert.equal(collector.startRequest(request()).recordResponse(page({ status: 504 }), { reason: "upstream_timeout" }).reason, "upstream_timeout");
});

test("a missing or unusable response is invalid_response", () => {
  for (const bad of [null, undefined, "x", {}, { status: "200" }, { get status() { throw new Error("x"); } }]) {
    const { collector, events } = setup();
    collector.startRequest(request()).recordResponse(bad, null);
    assert.deepEqual(events.map(pick), [["error", "invalid_response", null, null]]);
  }
});

test("a network error or an impossible status is invalid_response, never a delivered page", () => {
  const record = (response, meta) => {
    const { collector, events } = setup();
    collector.startRequest(request()).recordResponse(response, meta);
    collector.startRequest(request()).recordBypassResponse(response, request({ path: "/pricing?a=1" }), PATHS, meta);
    return events.map(pick);
  };
  const statuses = [0, -1, 99, 600, NaN, Infinity, -Infinity, 200.5, 404.5];
  for (const bad of [Response.error(), { status: 200, type: "error" }, ...statuses.map(status => ({ status }))]) {
    for (const meta of [undefined, { rewritten: true, reason: "optimized", htmlBytesBefore: 9, htmlBytesAfter: 3 }]) {
      assert.deepEqual(record(bad, meta), Array(2).fill(["error", "invalid_response", null, null]), `${bad.type} ${bad.status}`);
    }
  }

  const bodiless = status => new Response(null, { status });
  for (const [response, direct, bypass, meta] of [
    [{ status: 100 }, ["original", "status_not_200"], ["original", "query_string"]],
    [page({ status: 206 }), ["original", "status_not_200"], ["original", "query_string"]],
    [bodiless(301), ["original", "status_not_200"], ["original", "query_string"]],
    [bodiless(304), ["original", "status_not_200"], ["original", "query_string"]],
    [{ status: 399 }, ["original", "status_not_200"], ["original", "query_string"]],
    [page({ status: 404 }), ["error", "upstream_4xx"], ["error", "upstream_4xx"]],
    [page({ status: 500 }), ["error", "upstream_5xx"], ["error", "upstream_5xx"]],
    [page({ status: 599 }), ["error", "upstream_5xx"], ["error", "upstream_5xx"]],
    [page({ status: 502 }), ["error", "too_large"], ["error", "too_large"], { reason: "too_large" }],
  ]) {
    assert.deepEqual(record(response, meta), [[...direct, null, null], [...bypass, null, null]], String(response.status));
  }
});

test("thrown errors are classified by name, never by message", () => {
  const named = (name, extra) => Object.assign(new Error("timeout s3cr3t"), { name }, extra);
  for (const [error, reason] of [
    [new Error("timeout"), "upstream_error"], [new TypeError("fetch failed"), "upstream_error"], [undefined, "upstream_error"], ["x", "upstream_error"],
    [new DOMException("x", "TimeoutError"), "upstream_timeout"], [new DOMException("x", "AbortError"), "upstream_timeout"],
    [named("TypeError", { cause: named("TimeoutError") }), "upstream_timeout"],
    [{ get name() { throw new Error("x"); } }, "upstream_error"],
  ]) {
    assert.equal(classifyErrorReason(error), reason);
    assert.deepEqual(pick(setup().collector.startRequest(request()).recordError(error)), ["error", reason, null, null]);
  }
  const unread = { name: "Error", get message() { return assert.fail("message read"); }, get stack() { return assert.fail("stack read"); } };
  assert.equal(classifyErrorReason(unread), "upstream_error");
  assert.equal(classifyErrorReason(null, "adapter_error"), "adapter_error");
  assert.equal(classifyErrorReason(null, "s3cr3t"), "adapter_error");
  const { collector } = setup();
  assert.equal(collector.startRequest(request()).recordError(new Error("x"), { reason: "adapter_error" }).reason, "adapter_error");
  assert.equal(collector.startRequest(request()).recordError(new Error("x"), { reason: "s3cr3t" }).reason, "adapter_error");
});

test("static adapters record prebuilt and unavailable variants from meta", () => {
  const { collector, events } = setup({ adapter: "static" });
  const start = () => collector.startRequest(request());
  start().recordResponse(page(), { rewritten: true, reason: "prebuilt", htmlBytesBefore: 900, htmlBytesAfter: 300 });
  start().recordResponse(page(), { rewritten: false, reason: "variant_unavailable" });
  start().recordResponse(page(), { rewritten: false, reason: "request_bypass" });
  start().recordResponse(page(), { rewritten: true, reason: "prebuilt", htmlBytesBefore: 900, htmlBytesAfter: -1 });
  start().recordResponse(page());
  assert.deepEqual(events.map(pick), [
    ["compact", "prebuilt", 900, 300], ["original", "variant_unavailable", null, null], ["original", "request_bypass", null, null],
    ["compact", "prebuilt", 900, null], ["original", "not_optimized", null, null],
  ]);
});

test("a rewrite the adapter discarded is original, without the saving it never delivered", async () => {
  const { collector } = setup();
  const tracker = collector.startRequest(request());
  await optimize(request(), page(), PATHS, { onDecision: tracker.observeDecision });
  assert.deepEqual(pick(tracker.recordResponse(page(), { rewritten: false })), ["original", "not_optimized", null, null]);
});

test("observeDecision copies safely and ignores junk", () => {
  const { collector } = setup();
  const tracker = collector.startRequest(request());
  const snapshot = Object.freeze({ outcome: "optimized", reason: "optimized", bytesBefore: 10, bytesAfter: 4 });
  tracker.observeDecision(snapshot);
  for (const junk of [null, undefined, "x", 1, { get outcome() { throw new Error("x"); } }]) tracker.observeDecision(junk);
  assert.deepEqual(pick(tracker.recordResponse(page())), ["compact", "optimized", 10, 4]);
  const odd = collector.startRequest(request());
  odd.observeDecision({ outcome: "fallback", reason: "Error: s3cr3t", bytesBefore: "9", bytesAfter: -1 });
  assert.deepEqual(pick(odd.recordResponse(page())), ["original", "not_optimized", null, null]);
});

test("overlapping requests on one collector never mix state", async () => {
  const { collector, events } = setup();
  const jobs = Array.from({ length: 30 }, (_, i) => ({
    reader: READER_FAMILIES[i % 3],
    path: PATHS[i % 2],
    body: i % 5 === 0 ? `<!doctype html><title>${i}</title>${facts}${"y".repeat(i)}` : html.replace("Starter", "x".repeat(i + 1)),
    unchanged: i % 5 === 0,
    delay: (i * 7) % 11,
  }));
  const emitted = await Promise.all(jobs.map(async job => {
    const req = request({ agent: `${job.reader}/1.0`, path: job.path });
    const tracker = collector.startRequest(req);
    await new Promise(resolve => setTimeout(resolve, job.delay));
    const res = await optimize(req, page({ body: job.body }), PATHS, { onDecision: tracker.observeDecision });
    await new Promise(resolve => setTimeout(resolve, 11 - job.delay));
    const e = tracker.recordResponse(res);
    return [e, utf8(await res.text())];
  }));
  assert.equal(events.length, jobs.length);
  emitted.forEach(([e, served], i) => {
    const job = jobs[i];
    assert.deepEqual([e.reader, e.page, ...pick(e)], [
      job.reader, job.path, job.unchanged ? "original" : "compact", job.unchanged ? "no_change" : "optimized", utf8(job.body), served,
    ]);
  });
});

test("no request, response or error text reaches any sink", async () => {
  const CANARY = "c4n4ry";
  const out = { events: [], lines: [], points: [] };
  const { collector } = setup({
    adapter: `adapter-${CANARY}`, environment: `env-${CANARY}`, pageAliases: { "/pricing": `https://${CANARY}.example/` },
    onEvent: e => { out.events.push(e); }, jsonLog: l => { out.lines.push(l); }, analyticsEngine: { writeDataPoint: p => { out.points.push(p); } },
  });
  const agent = `Claude-User/1.0 (${CANARY})`;
  const origin = `https://${CANARY}.example`;
  const body = html.replace("Starter", CANARY);
  const secret = { Cookie: `s=${CANARY}`, Authorization: `Bearer ${CANARY}` };
  const error = Object.assign(new Error(CANARY, { cause: new Error(CANARY) }), { name: CANARY, code: CANARY });
  await serve(collector, request({ agent, origin }), page({ body }));
  await serve(collector, request({ agent, origin, path: `/pricing?q=${CANARY}` }), page({ body }));
  await serve(collector, request({ agent, origin, headers: secret }), page({ body, headers: { "Set-Cookie": CANARY, "X-Trace": CANARY } }));
  await serve(collector, request({ agent, origin }), page({ body, headers: { "Set-Cookie": CANARY } }));
  await serve(collector, request({ agent, origin }), page({ body: CANARY, status: 500 }));
  collector.startRequest(request({ agent, origin })).recordError(error);
  collector.startRequest(request({ agent, origin })).recordError(error, { reason: CANARY });
  collector.startRequest(request({ agent, origin })).recordResponse(page({ body }), { reason: CANARY, htmlBytesBefore: CANARY });
  collector.startRequest(request({ agent, origin })).recordBypassResponse(page({ body }), request(), PATHS, { fallbackReason: CANARY });
  for (const [name, list] of Object.entries(out)) assert.equal(list.length, 9, name);
  assert.ok(!JSON.stringify(out).includes(CANARY));
  for (const e of out.events) assert.deepEqual(validateEvent(e), { ok: true });
  for (const line of out.lines) assert.ok(parseEventLine(line));
});

// --- Collector metrics ---------------------------------------------------------

/** Record one response, bypass or error with this meta, through a fresh tracker. */
const RECORDERS = {
  response: (tracker, meta, response = page()) => tracker.recordResponse(response, meta),
  bypass: (tracker, meta, response = page()) => tracker.recordBypassResponse(response, request({ path: "/pricing?a=1" }), PATHS, meta),
  error: (tracker, meta) => tracker.recordError(new Error("x"), meta),
};

test("events stay base events unless an adapter sets a metrics field", () => {
  for (const [name, record] of Object.entries(RECORDERS)) {
    for (const meta of [undefined, null, {}, { region: undefined, format: undefined }, { metrics: MEASURED }]) {
      const { collector, events } = setup();
      const emitted = record(collector.startRequest(request()), meta);
      assert.deepEqual(Object.keys(emitted), EVENT_KEYS, name);
      assert.deepEqual(events, [emitted]);
    }
  }
});

test("every record method carries the metrics fields its result allows", () => {
  const delivered = metrics({ ...MEASURED, format: "html" });
  const failed = metrics({ processingUs: 1840, region: "iad1" });
  const { collector, events } = setup();
  const start = () => collector.startRequest(request());
  const meta = { ...MEASURED, format: "html", region: " IAD1 " };
  RECORDERS.response(start(), { ...meta, rewritten: true, format: "markdown", htmlBytesBefore: 900, htmlBytesAfter: 300 });
  RECORDERS.response(start(), { ...meta, rewritten: false });
  RECORDERS.bypass(start(), meta);
  RECORDERS.bypass(start(), { ...meta, reason: "request_bypass", format: "markdown" });
  RECORDERS.error(start(), { ...meta, reason: "adapter_error" });
  assert.deepEqual(events.map(e => [...pick(e), e.metrics]), [
    ["compact", "optimized", 900, 300, metrics(MEASURED)],
    ["original", "not_optimized", null, null, delivered],
    ["original", "query_string", null, null, delivered],
    ["original", "request_bypass", null, null, { ...delivered, format: null }],
    ["error", "adapter_error", null, null, failed],
  ]);
  for (const e of events) assert.deepEqual(validateEvent(e), { ok: true });
});

test("failed and unusable responses keep processing time and region only", () => {
  const meta = { ...MEASURED, rewritten: true, htmlBytesBefore: 9, htmlBytesAfter: 3 };
  for (const [response, reason] of [
    [page({ status: 404 }), "upstream_4xx"], [page({ status: 503 }), "upstream_5xx"], [Response.error(), "invalid_response"],
    [null, "invalid_response"], [{ status: 0 }, "invalid_response"],
  ]) {
    for (const record of [RECORDERS.response, RECORDERS.bypass]) {
      const tracker = setup().collector.startRequest(request());
      tracker.observeDecision({ outcome: "optimized", reason: "optimized", bytesBefore: 10, bytesAfter: 4, format: "markdown" });
      const emitted = record(tracker, meta, response);
      assert.deepEqual([...pick(emitted), emitted.metrics], ["error", reason, null, null, metrics({ processingUs: 1840, region: "iad1" })]);
    }
  }
});

test("the observed format describes the page only if it was served", () => {
  const record = (decision, meta, response = page()) => {
    const tracker = setup().collector.startRequest(request());
    tracker.observeDecision({ reason: decision.outcome === "optimized" ? "optimized" : "no_change", bytesBefore: 10, bytesAfter: 4, ...decision });
    return tracker.recordResponse(response, meta);
  };
  for (const format of ["html", "markdown"]) {
    const served = record({ outcome: "optimized", format });
    assert.deepEqual([...pick(served), served.metrics], ["compact", "optimized", 10, 4, metrics({ format })]);
    const discarded = record({ outcome: "optimized", format }, { rewritten: false });
    assert.deepEqual([...pick(discarded), Object.keys(discarded)], ["original", "not_optimized", null, null, EVENT_KEYS]);
    assert.deepEqual(record({ outcome: "optimized", format }, { rewritten: false, region: "iad1" }).metrics, metrics({ region: "iad1" }));
    assert.equal("metrics" in record({ outcome: "optimized", format }, undefined, page({ status: 500 })), false);
  }
  assert.equal(record({ outcome: "optimized", format: "html" }, { format: "markdown" }).metrics.format, "markdown", "meta wins");
  assert.equal(record({ outcome: "unchanged", format: "html" }).metrics.format, "html");
  assert.equal("metrics" in record({ outcome: "optimized" }), false);
  // An unreadable format costs the format, not the decision.
  const tracker = setup().collector.startRequest(request());
  tracker.observeDecision(Object.assign(throwing("format"), { outcome: "optimized", reason: "optimized", bytesBefore: 10, bytesAfter: 4 }));
  assert.deepEqual(pick(tracker.recordResponse(page())), ["compact", "optimized", 10, 4]);
});

test("bad metrics from an adapter never throw, leak or lose the event", () => {
  const CANARY = "c4n4ry";
  const fields = Object.keys(MEASURED);
  for (const [name, record] of Object.entries(RECORDERS)) {
    for (const junk of [`https://${CANARY}.example/`, -1, NaN, { CANARY }, [CANARY], Symbol(CANARY), () => CANARY]) {
      const { collector, events } = setup();
      record(collector.startRequest(request()), Object.fromEntries(fields.map(key => [key, junk])));
      assert.deepEqual(events.map(e => e.metrics), [metrics()], name);
      assert.ok(!JSON.stringify(events).includes(CANARY));
    }
    for (const key of fields) {
      const { collector, events } = setup();
      record(collector.startRequest(request()), Object.assign(throwing(key), key === "processingUs" ? { region: "iad1" } : { processingUs: 5 }));
      assert.deepEqual(events.map(e => e.metrics), [metrics(key === "processingUs" ? { region: "iad1" } : { processingUs: 5 })], `${name} ${key}`);
    }
  }
});
