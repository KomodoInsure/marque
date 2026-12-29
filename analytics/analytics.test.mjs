import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyAgent } from "../core/agents.mjs";
import { DEFAULT_MAX_BYTES, optimize, shouldOptimize } from "../core/index.mjs";
import { requestEligibility } from "../core/policy.mjs";
import * as analytics from "./index.mjs";
import * as schema from "./schema.mjs";
import * as sinks from "./sinks.mjs";

const {
  ACTION_EVENT_KEYS, ACTION_EVENT_OUTCOMES, ACTION_EVENT_STAGES, buildActionTable, canonicalizeActionEvent, createActionEvent, createActionEventSink,
  createActionExposureRecorder, createActionPublisher, emitActionEvent, isSafeActionAlias, parseActionEventLine, serializeActionEvent, validateActionEvent,
  AGENT_FAMILIES, AGENT_OBSERVATION_EXTENDED_KEYS, AGENT_OBSERVATION_EXTRA_REASONS, AGENT_OBSERVATION_KEYS,
  AGENT_OBSERVATION_REASONS, AGENT_OBSERVATION_REASONS_BY_RESULT, canonicalizeAgentObservationEvent, canonicalizeAnalyticsEvent,
  ANALYTICS_ENGINE_AGENT_OBSERVATION_BLOBS, ANALYTICS_ENGINE_AGENT_OBSERVATION_DOUBLES, createAgentObservationAnalyticsEngineSink,
  toAgentObservationAnalyticsEngineDataPoint, createAgentObservationEvent, EVENT_AGENT_KEYS, isReasonForAgentObservationResult, normalizeAgentObservationReason,
  parseAnalyticsEventLine, serializeAnalyticsEvent, validateAgentObservationEvent, validateAnalyticsEvent,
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
test("the runtime closure is analytics plus core's agents, negotiation, reader and policy, on Web APIs only", () => {
  const graph = runtimeGraph();
  assert.deepEqual([...graph.keys()].sort(), [
    "analytics/index.mjs", "analytics/schema.mjs", "analytics/sinks.mjs",
    "core/agents.mjs", "core/negotiation.mjs", "core/policy.mjs", "core/reader.mjs",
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
    [page({ headers: { "Content-Length": String(DEFAULT_MAX_BYTES + 1) } }), "too_large", null],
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

// --- Agent schemas -------------------------------------------------------------

const UNKNOWN_AGENT = Object.freeze({ family: null, kind: "unknown", verification: "unknown", prefersMarkdown: false });
const ASKS_MARKDOWN = Object.freeze({ ...UNKNOWN_AGENT, prefersMarkdown: true });
const CLAUDE = Object.freeze({ family: "Claude-User", kind: "reader", verification: "claimed", prefersMarkdown: false });
const GPTBOT = Object.freeze({ family: "GPTBot", kind: "training", verification: "claimed", prefersMarkdown: false });

/** The agent object in an event; overrides are applied verbatim, valid or not. */
const agentIn = (classification = CLAUDE, overrides = {}) => ({ schema: "marque.agent.v1", ...classification, ...overrides });

/** A valid agent observation; overrides are applied verbatim, valid or not. */
const observation = (overrides = {}) => ({
  schema: "marque.agent_observation.v1", ts: TS, environment: "production", adapter: "cloudflare", page: "/pricing", agent: agentIn(GPTBOT),
  result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: 6412, htmlBytesAfter: 2345, ...overrides,
});
const OBSERVED = {
  compact: observation(),
  original: observation({ result: "original", reason: "crawler_not_eligible", format: null, htmlBytesBefore: null, htmlBytesAfter: null }),
  error: observation({ result: "error", reason: "upstream_5xx", format: null, htmlBytesBefore: null, htmlBytesAfter: null }),
};
const reversed = value => Object.fromEntries(Object.entries(value).reverse()
  .map(([key, v]) => [key, v !== null && typeof v === "object" ? reversed(v) : v]));

/** Every way an agent object can break its contract, with the code for it. */
const BAD_AGENTS = [
  ...[null, undefined, "GPTBot", 7, [], new Map(), Object.create(null), Object.assign(Object.create({}), agentIn(GPTBOT))].map(v => [v, "invalid_agent"]),
  [{}, "invalid_agent_keys"],
  [GPTBOT, "invalid_agent_keys"],
  [agentIn(GPTBOT, { userAgent: "GPTBot/1.1" }), "invalid_agent_keys"],
  [{ ...agentIn(GPTBOT), [Symbol("x")]: 1 }, "invalid_agent_keys"],
  [Object.defineProperty(agentIn(GPTBOT), "kind", { enumerable: false }), "invalid_agent_keys"],
  ...["marque.agent.v2", "marque.metrics.v1", null].map(schema => [agentIn(GPTBOT, { schema }), "invalid_agent_schema"]),
  ...["EvilBot", "gptbot", "Google-NotebookLM", "", undefined, 1, ["GPTBot"]].map(family => [agentIn(GPTBOT, { family }), "invalid_agent_family"]),
  ...["crawler", "Training", null, undefined].map(kind => [agentIn(GPTBOT, { kind }), "invalid_agent_kind"]),
  ...["trusted", true, null, undefined].map(verification => [agentIn(GPTBOT, { verification }), "invalid_agent_verification"]),
  ...["true", 1, null, undefined].map(prefersMarkdown => [agentIn(GPTBOT, { prefersMarkdown }), "invalid_agent_prefers_markdown"]),
  // Known values that contradict each other.
  [agentIn(GPTBOT, { kind: "search" }), "invalid_agent"],
  [agentIn(GPTBOT, { kind: "unknown" }), "invalid_agent"],
  [agentIn(GPTBOT, { verification: "unknown" }), "invalid_agent"],
  [agentIn(GPTBOT, { family: null }), "invalid_agent"],
  [agentIn(ASKS_MARKDOWN, { verification: "verified" }), "invalid_agent"],
  [agentIn(ASKS_MARKDOWN, { kind: "reader" }), "invalid_agent"],
];

test("the agent contracts are frozen, bounded and leave the legacy ones alone", () => {
  assert.equal(schema.EVENT_AGENT_SCHEMA, "marque.agent.v1");
  assert.deepEqual(EVENT_AGENT_KEYS, ["schema", "family", "kind", "verification", "prefersMarkdown"]);
  assert.equal(schema.AGENT_OBSERVATION_SCHEMA, "marque.agent_observation.v1");
  assert.deepEqual(AGENT_OBSERVATION_KEYS, [
    "schema", "ts", "environment", "adapter", "page", "agent", "result", "reason", "format", "htmlBytesBefore", "htmlBytesAfter",
  ]);
  assert.deepEqual(AGENT_OBSERVATION_EXTENDED_KEYS, [...AGENT_OBSERVATION_KEYS, "metrics"]);
  assert.deepEqual(AGENT_OBSERVATION_EXTRA_REASONS, [
    "markdown_unavailable", "markdown_not_preferred", "ambiguous_agent", "interactive_agent", "signed_browser_hint", "navigation_request",
    "crawler_not_eligible",
  ]);
  assert.deepEqual(AGENT_OBSERVATION_REASONS, [...EVENT_REASONS, ...AGENT_OBSERVATION_EXTRA_REASONS]);
  assert.ok(Object.isFrozen(AGENT_OBSERVATION_REASONS_BY_RESULT));
  for (const list of Object.values(AGENT_OBSERVATION_REASONS_BY_RESULT)) assert.ok(Object.isFrozen(list));
  assert.equal(AGENT_OBSERVATION_REASONS_BY_RESULT.compact, EVENT_REASONS_BY_RESULT.compact);
  assert.equal(AGENT_OBSERVATION_REASONS_BY_RESULT.error, EVENT_REASONS_BY_RESULT.error);
  assert.deepEqual(AGENT_OBSERVATION_REASONS_BY_RESULT.original, [...EVENT_REASONS_BY_RESULT.original, ...AGENT_OBSERVATION_EXTRA_REASONS]);
  for (const reason of AGENT_OBSERVATION_EXTRA_REASONS) {
    assert.match(reason, /^[a-z_]+$/);
    assert.deepEqual(schema.EVENT_RESULTS.filter(result => isReasonForAgentObservationResult(reason, result)), ["original"]);
    assert.deepEqual(schema.EVENT_RESULTS.filter(result => isReasonForResult(reason, result)), [], "never a legacy reason");
  }
});

test("observation reasons normalize like legacy ones, plus core's own on an original", () => {
  for (const [result, fallback] of [["compact", "optimized"], ["original", "not_optimized"], ["error", "adapter_error"], ["?", "adapter_error"]]) {
    const allowed = AGENT_OBSERVATION_REASONS_BY_RESULT[result] ?? [];
    for (const v of AGENT_OBSERVATION_REASONS) {
      assert.equal(normalizeAgentObservationReason(v, result), allowed.includes(v) ? v : fallback, `${result}/${v}`);
    }
    for (const v of [undefined, null, "not_reader", "Error: s3cr3t", {}, "toString"]) assert.equal(normalizeAgentObservationReason(v, result), fallback);
  }
  for (const result of [undefined, null, "toString", "__proto__", ["original"]]) {
    assert.equal(isReasonForAgentObservationResult("not_optimized", result), false, String(result));
  }
});

test("a legacy event can carry a closed agent, alone or after metrics", () => {
  for (const base of Object.values(BASES)) {
    for (const agent of [CLAUDE, { ...CLAUDE, verification: "verified", prefersMarkdown: true }, ASKS_MARKDOWN, UNKNOWN_AGENT]) {
      for (const [extra, keys] of [
        [{}, [...EVENT_KEYS, "agent", "format"]], [{ metrics: metrics({ region: "iad1" }) }, [...EVENT_KEYS, "metrics", "agent", "format"]],
      ]) {
        const want = { ...base, ...extra, agent: agentIn(agent), format: null };
        // A classification from core, or a finished agent object, in any key order.
        for (const given of [agent, agentIn(agent), reversed(agentIn(agent)), { ...agent, userAgent: "dropped" }]) {
          const made = createEvent({ ...base, ...extra, agent: given });
          assert.equal(JSON.stringify(made), JSON.stringify(want));
          assert.deepEqual(Object.keys(made), keys);
          assert.deepEqual(Object.keys(made.agent), EVENT_AGENT_KEYS);
          assert.notEqual(made.agent, given);
        }
        assert.deepEqual(validateEvent(want), { ok: true });
        assert.deepEqual(validateAnalyticsEvent(want), { ok: true });
        const shuffled = reversed(want);
        assert.deepEqual(validateEvent(shuffled), { ok: true });
        for (const [serialize, parse] of [[serializeEvent, parseEventLine], [serializeAnalyticsEvent, parseAnalyticsEventLine]]) {
          assert.equal(serialize(shuffled), JSON.stringify(want));
          assert.deepEqual(parse(JSON.stringify(shuffled)), want);
        }
        assert.notEqual(canonicalizeEvent(want).agent, want.agent);
        assert.deepEqual(toAnalyticsEngineDataPoint(want), toAnalyticsEngineDataPoint(base), "no column for the agent");
      }
    }
  }
});

test("createEvent never adds an agent by itself and refuses an invalid one", () => {
  for (const agent of [null, undefined]) assert.deepEqual(Object.keys(createEvent(event({ agent }))), EVENT_KEYS);
  for (const agent of [
    {}, "GPTBot", 7, [], true, { ...GPTBOT, family: "EvilBot" }, { ...GPTBOT, kind: "search" }, { ...GPTBOT, verification: "unknown" },
    { ...GPTBOT, prefersMarkdown: "yes" }, { ...GPTBOT, prefersMarkdown: undefined }, { ...UNKNOWN_AGENT, verification: "verified" },
    Object.assign(throwing("family"), { kind: "training", verification: "claimed", prefersMarkdown: false }),
  ]) {
    assert.equal(createEvent(event({ agent })), null, JSON.stringify(typeof agent));
    assert.equal(createAgentObservationEvent(observation({ agent })), null);
  }
});

test("every other agent value is rejected with a fixed reason, by both schemas", () => {
  for (const [agent, reason] of BAD_AGENTS) {
    for (const [bad, validate, canonicalize] of [
      [event({ agent, format: null }), validateEvent, canonicalizeEvent],
      [event({ metrics: metrics(), agent, format: null }), validateEvent, canonicalizeEvent],
      [observation({ agent }), validateAgentObservationEvent, canonicalizeAgentObservationEvent],
    ]) {
      assert.deepEqual(validate(bad), { ok: false, reason }, `${reason} ${JSON.stringify(agent)}`);
      assert.deepEqual(validateAnalyticsEvent(bad), { ok: false, reason });
      for (const serialize of [canonicalize, canonicalizeAnalyticsEvent, serializeAnalyticsEvent]) assert.equal(serialize(bad), null);
    }
  }
  const { reader: _, ...unread } = event({ agent: agentIn(), format: null });
  for (const bad of [
    event({ agent: agentIn(), format: null, extra: 1 }), event({ metrics: metrics(), agent: agentIn(), format: null, extra: 1 }), unread,
    // An agent and the format come together or not at all.
    event({ agent: agentIn() }), event({ metrics: metrics(), agent: agentIn() }), event({ format: "html" }), event({ metrics: metrics(), format: null }),
  ]) {
    assert.deepEqual(validateEvent(bad), { ok: false, reason: "invalid_keys" });
  }
});

test("observations round-trip, with and without metrics, for every reason a result can carry", () => {
  const valid = [
    ...Object.values(OBSERVED),
    observation({ agent: agentIn(ASKS_MARKDOWN), format: "html", page: "pricing-page" }),
    observation({ agent: agentIn({ family: "ChatGPT-Agent", kind: "browser", verification: "verified", prefersMarkdown: false }), format: null }),
    observation({ metrics: metrics(MEASURED) }),
    observation({ format: null, metrics: metrics() }),
    { ...OBSERVED.original, metrics: metrics({ processingUs: 4 }) },
    { ...OBSERVED.original, format: "html", metrics: metrics({ format: "html" }) },
    { ...OBSERVED.error, metrics: metrics({ region: "iad1" }) },
    ...schema.EVENT_RESULTS.flatMap(result => AGENT_OBSERVATION_REASONS_BY_RESULT[result].map(reason => ({ ...OBSERVED[result], reason }))),
  ];
  for (const e of valid) {
    const line = JSON.stringify(e);
    assert.deepEqual(validateAgentObservationEvent(e), { ok: true }, line);
    assert.deepEqual(validateAnalyticsEvent(e), { ok: true });
    for (const given of [e, Object.freeze(reversed(e))]) {
      for (const canonicalize of [canonicalizeAgentObservationEvent, canonicalizeAnalyticsEvent]) {
        const copy = canonicalize(given);
        assert.equal(JSON.stringify(copy), line);
        assert.notEqual(copy.agent, given.agent);
      }
      assert.equal(serializeAnalyticsEvent(given), line);
      assert.deepEqual(parseAnalyticsEventLine(JSON.stringify(given)), e);
    }
    assert.equal(JSON.stringify(createAgentObservationEvent(e)), line, "a finished event is rebuilt as it is");
    // Nothing that counts reader visits takes it.
    assert.equal(validateEvent(e).ok, false);
    for (const legacy of [canonicalizeEvent, serializeEvent, toAnalyticsEngineDataPoint]) assert.equal(legacy(e), null);
    assert.equal(parseEventLine(line), null);
  }
});

test("validateAgentObservationEvent rejects everything else with a fixed reason", () => {
  const { format: _, ...missing } = observation();
  const { compact, original, error } = OBSERVED;
  for (const [bad, reason] of [
    [missing, "invalid_keys"], [observation({ extra: 1 }), "invalid_keys"], [observation({ reader: null }), "invalid_keys"],
    [observation({ metrics: metrics({ format: "markdown" }), extra: 1 }), "invalid_keys"], [event(), "invalid_keys"],
    [event({ schema: "marque.agent_observation.v1" }), "invalid_keys"],
    [observation({ schema: "marque.agent_observation.v2" }), "invalid_schema"], [observation({ schema: "marque.response.v1" }), "invalid_schema"],
    [observation({ ts: "2026-02-30T00:00:00Z" }), "invalid_ts"], [observation({ environment: "prod" }), "invalid_environment"],
    [observation({ adapter: "fly" }), "invalid_adapter"], [observation({ page: "/a?token=s3cr3t" }), "invalid_page"],
    [observation({ agent: agentIn(UNKNOWN_AGENT) }), "agent_no_signal"],
    ...["not_optimized", "query_string", "request_bypass", "interactive_agent", "s3cr3t"].map(reason =>
      [{ ...original, agent: agentIn(UNKNOWN_AGENT), reason }, "agent_no_signal"]),
    ...[compact, error].flatMap(e => [e, { ...e, reason: "ambiguous_agent" }]).map(e => [{ ...e, agent: agentIn(UNKNOWN_AGENT) }, "agent_no_signal"]),
    [observation({ result: "ok" }), "invalid_result"], [observation({ reason: "s3cr3t" }), "invalid_reason"],
    [{ ...original, reason: "not_reader" }, "invalid_reason"], [{ ...compact, reason: "markdown_unavailable" }, "invalid_reason"],
    [{ ...error, reason: "ambiguous_agent" }, "invalid_reason"],
    ...["HTML", "", undefined, 1].map(format => [observation({ format }), "invalid_format"]),
    [{ ...original, format: "markdown" }, "invalid_format"], [{ ...error, format: "html" }, "invalid_format"],
    [observation({ htmlBytesBefore: -1 }), "invalid_html_bytes_before"], [{ ...error, htmlBytesAfter: 1 }, "invalid_html_bytes_after"],
    [observation({ metrics: null }), "invalid_metrics"], [observation({ metrics: {} }), "invalid_metrics_keys"],
    [observation({ metrics: metrics({ format: "markdown", region: "IAD1" }) }), "invalid_region"],
    // The two formats must agree, whichever is missing.
    [observation({ metrics: metrics({ format: "html" }) }), "invalid_format"],
    [observation({ metrics: metrics() }), "invalid_format"],
    [observation({ format: null, metrics: metrics({ format: "markdown" }) }), "invalid_format"],
    ...[[], null, undefined, "x", Object.assign(Object.create(null), observation())].map(v => [v, "not_plain_object"]),
    [Object.defineProperty(observation(), "page", { get() { throw new Error("x"); } }), "not_plain_object"],
  ]) {
    assert.deepEqual(validateAgentObservationEvent(bad), { ok: false, reason });
    assert.equal(validateAnalyticsEvent(bad).ok, validateEvent(bad).ok, "only the legacy event is valid under its own schema");
    assert.equal(canonicalizeAgentObservationEvent(bad), null);
  }
  const hostile = [
    Object.defineProperty(observation(), "schema", { enumerable: true, get() { throw new Error("s3cr3t"); } }),
    new Proxy({}, { getPrototypeOf() { throw new Error("s3cr3t"); } }),
  ];
  for (const bad of hostile) {
    assert.deepEqual(validateAnalyticsEvent(bad), { ok: false, reason: "not_plain_object" });
    assert.equal(canonicalizeAnalyticsEvent(bad), null);
    assert.equal(serializeAnalyticsEvent(bad), null);
  }
  for (const line of ["", "{", "null", undefined, 7, observation(), '{"__proto__":{}}']) assert.equal(parseAnalyticsEventLine(line), null);
});

test("createAgentObservationEvent needs a page, a result and an agent with a signal", () => {
  for (const bad of [
    { result: "ok" }, { page: "/a?b" }, { page: null }, { agent: undefined }, { agent: null }, { agent: UNKNOWN_AGENT },
  ]) assert.equal(createAgentObservationEvent(observation(bad)), null, JSON.stringify(bad));
  for (const input of [null, undefined, "x", 1]) assert.equal(createAgentObservationEvent(input), null);
  const made = createAgentObservationEvent({ page: "/pricing", result: "original", agent: GPTBOT, reader: "Claude-User", userAgent: "s3cr3t", url: "s3cr3t" });
  assert.deepEqual(Object.keys(made), AGENT_OBSERVATION_KEYS);
  assert.deepEqual({ ...made, ts: TS }, {
    ...OBSERVED.original, ts: TS, adapter: "custom", reason: "not_optimized",
  });
  const failed = createAgentObservationEvent({ ...OBSERVED.error, format: "html", htmlBytesBefore: 9, htmlBytesAfter: 3 });
  assert.deepEqual(failed, OBSERVED.error);
});

test("an observation's format is its own, and metrics only repeat it", () => {
  const make = overrides => createAgentObservationEvent(observation({ format: undefined, ...overrides }));
  for (const [result, allowed] of [["compact", ["html", "markdown"]], ["original", ["html"]], ["error", []]]) {
    for (const format of ["html", "markdown", null, undefined, "HTML", 1]) {
      const bare = createAgentObservationEvent({ ...OBSERVED[result], format });
      assert.equal(bare.format, allowed.includes(format) ? format : null, `${result}/${format}`);
      assert.equal("metrics" in bare, false, "a format alone adds no metrics");
      const measured = createAgentObservationEvent({ ...OBSERVED[result], format, processingUs: 5 });
      assert.deepEqual([measured.format, measured.metrics], [bare.format, metrics({ format: bare.format, processingUs: 5 })]);
      assert.deepEqual(Object.keys(measured.metrics), EVENT_METRICS_KEYS);
      assert.deepEqual(validateAgentObservationEvent(measured), { ok: true });
    }
  }
  for (const key of Object.keys(MEASURED).filter(k => k !== "format")) {
    assert.deepEqual(make({ [key]: null }).metrics, metrics(), key);
    assert.equal("metrics" in make({ [key]: undefined, metrics: null }), false);
  }
  assert.deepEqual([make({ metrics: MEASURED }).format, make({ metrics: MEASURED }).metrics], ["markdown", metrics(MEASURED)], "taken from metrics");
  const direct = make({ format: "html", metrics: MEASURED });
  assert.deepEqual([direct.format, direct.metrics.format], ["html", "html"], "a direct format wins");
  assert.deepEqual(make({ metrics: {} }).metrics, metrics());
  const hostile = make({ metrics: throwing("format") });
  assert.deepEqual([hostile.format, hostile.metrics], [null, metrics()]);
});

test("a getter that changes or throws after validation never reaches a copy with an agent", () => {
  const shifting = (target, key, first, then, reads) => {
    let count = 0;
    return Object.defineProperty(target, key, { enumerable: true, get: () => (count++ < reads ? first : then()) });
  };
  let caught = 0;
  let copied = 0;
  for (const then of [() => "https://s3cr3t.example", () => { throw new Error("s3cr3t"); }]) {
    for (let reads = 0; reads < 10; reads += 1) {
      for (const make of [
        () => event({ agent: shifting(agentIn(), "family", "Claude-User", then, reads), format: null }),
        () => shifting(event({ agent: null, format: null }), "agent", agentIn(), then, reads),
        () => shifting(event({ agent: agentIn(), format: null }), "format", "html", then, reads),
        () => event({ metrics: shifting(metrics(), "format", "html", then, reads), agent: agentIn(), format: "html" }),
        () => observation({ agent: shifting(agentIn(GPTBOT), "family", "GPTBot", then, reads) }),
        () => observation({ agent: shifting(agentIn(GPTBOT), "verification", "claimed", then, reads) }),
        () => shifting(observation({ agent: null }), "agent", agentIn(GPTBOT), then, reads),
        () => shifting(observation(), "schema", "marque.agent_observation.v1", then, reads),
        () => shifting(observation(), "format", "markdown", then, reads),
        () => observation({ metrics: shifting(metrics(), "format", "markdown", then, reads) }),
      ]) {
        const copy = canonicalizeAnalyticsEvent(make());
        const line = serializeAnalyticsEvent(make());
        if (copy === null) caught += 1;
        else {
          copied += 1;
          assert.deepEqual(validateAnalyticsEvent(copy), { ok: true });
        }
        assert.ok(line === null || (parseAnalyticsEventLine(line) && !line.includes("s3cr3t")));
      }
    }
  }
  assert.ok(caught > 0 && copied > 0);
});

// --- Agent events in sinks -----------------------------------------------------

test("the JSON sink writes both schemas, and Analytics Engine takes reader events only", () => {
  const lines = [];
  const points = [];
  const both = createCompositeSink([
    createJsonLineSink(line => { lines.push(line); }), createAnalyticsEngineSink({ writeDataPoint: p => { points.push(p); } }),
  ]);
  const legacy = [event(), event({ agent: agentIn(), format: "html" }), event({ metrics: metrics(MEASURED), agent: agentIn(), format: "markdown" })];
  const observed = [observation(), observation({ metrics: metrics(MEASURED) })];
  for (const e of [...legacy, ...observed, event({ agent: null, format: null }), observation({ agent: agentIn(UNKNOWN_AGENT) })]) both(e);
  assert.deepEqual(lines, [...legacy, ...observed].map(e => JSON.stringify(e)));
  assert.deepEqual(points, legacy.map(() => toAnalyticsEngineDataPoint(event())));
});

test("no sink can change the agent the caller or a sibling sees", async () => {
  for (const make of [() => event({ metrics: metrics(MEASURED), agent: agentIn(), format: "markdown" }), () => observation({ metrics: metrics(MEASURED) })]) {
    const seen = [];
    const mutate = e => { seen.push(structuredClone(e)); e.agent.family = "hacked"; e.agent.extra = 1; e.metrics.region = "hacked"; };
    const nested = createCompositeSink([mutate, createCallbackSink(mutate)]);
    for (const [sink, calls] of [
      [createCallbackSink(mutate), 1], [createCompositeSink([mutate]), 1], [createCompositeSink([mutate, createCallbackSink(mutate), nested]), 4],
    ]) {
      seen.length = 0;
      const original = make();
      await sink(original);
      assert.deepEqual(seen, Array(calls).fill(make()));
      assert.deepEqual(original, make());
    }
  }
});

// --- Agent observation in the collector ----------------------------------------

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const WANTS_MARKDOWN = { Accept: "text/markdown" };
const observing = (options = {}) => setup({ observeAgents: true, ...options });
const markdownPage = () => page({ body: "# Pricing", headers: { "Content-Type": "text/markdown; charset=utf-8" } });

test("agents are not observed unless observeAgents is exactly true", () => {
  for (const options of [{}, ...[false, undefined, null, "true", 1, {}, [], () => true].map(observeAgents => ({ observeAgents }))]) {
    const label = String(options.observeAgents);
    const { collector, events } = setup({ ...options, getAgentEvidence: () => assert.fail("asked for evidence") });
    assert.equal(collector.observeAgents, false, label);
    for (const agent of [null, CHROME, "GPTBot/1.1", "OAI-SearchBot/1.0", "FirecrawlAgent/1.0", "Claude-Agent/1.0", "curl/8.7.1"]) {
      for (const headers of [{}, WANTS_MARKDOWN]) assert.equal(collector.startRequest(request({ agent, headers })), null, `${label} ${agent}`);
    }
    const evidence = { get host() { return assert.fail("evidence was read"); } };
    for (const reader of READER_FAMILIES) {
      const tracker = collector.startRequest(request({ agent: `${reader}/1.0`, headers: WANTS_MARKDOWN }), { agentEvidence: evidence });
      assert.deepEqual([tracker.reader, tracker.agent, tracker.page], [reader, null, "/pricing"]);
      tracker.recordResponse(markdownPage(), { rewritten: true });
      collector.startRequest(request({ agent: `${reader}/1.0` })).recordResponse(page(), { rewritten: true, format: "markdown" });
      collector.startRequest(request({ agent: `${reader}/1.0` })).recordError(new Error("x"));
    }
    assert.deepEqual(events.map(e => Object.keys(e)), READER_FAMILIES.flatMap(() => [EVENT_KEYS, EVENT_EXTENDED_KEYS, EVENT_KEYS]), label);
  }
  // The option is not even read when it has no use.
  const options = { paths: PATHS, onEvent() {}, get getAgentEvidence() { return assert.fail("option was read"); } };
  assert.ok(createAnalyticsCollector(options).startRequest(request()));
  assert.equal(observing().collector.observeAgents, true);
  assert.equal(createAnalyticsCollector({ observeAgents: true }).startRequest(request({ agent: "GPTBot/1.1" })), null, "still off without a sink");
});

test("a named reader gives one legacy event with its agent and the format served", async () => {
  for (const reader of READER_FAMILIES) {
    for (const markdown of [false, true]) {
      const { collector, events } = observing();
      const req = request({ agent: `Mozilla/5.0 (compatible; ${reader.toLowerCase()}/1.0)`, headers: markdown ? WANTS_MARKDOWN : {} });
      const tracker = collector.startRequest(req);
      const agent = { family: reader, kind: "reader", verification: "claimed", prefersMarkdown: markdown };
      assert.deepEqual([tracker.reader, tracker.agent], [reader, agent]);
      assert.ok(Object.isFrozen(tracker.agent));
      const res = await optimize(req, page(), PATHS, { markdown, onDecision: tracker.observeDecision });
      const emitted = tracker.recordResponse(res);
      assert.equal(tracker.recordError(new Error("x")), null);
      assert.deepEqual(events, [emitted]);
      assert.equal(JSON.stringify(emitted), JSON.stringify(event({
        adapter: "custom", reader, htmlBytesBefore: utf8(html), htmlBytesAfter: utf8(await res.text()),
        agent: agentIn(agent), format: markdown ? "markdown" : "html",
      })));
      assert.deepEqual(validateEvent(emitted), { ok: true });
    }
  }
});

test("every other known agent gives one observation and never a legacy event", () => {
  const { collector, events } = observing();
  const others = AGENT_FAMILIES.filter(family => !READER_FAMILIES.includes(family));
  assert.ok(others.length > 15);
  for (const [token, family] of [...others.map(name => [name, name]), ["Google-NotebookLM", "Google-GeminiNotebook"]]) {
    const req = request({ agent: `Mozilla/5.0 (compatible; ${token}/1.0; +https://bot.example)` });
    const tracker = collector.startRequest(req);
    const { kind } = classifyAgent(req);
    assert.deepEqual([tracker.reader, tracker.agent, tracker.page, tracker.emitted],
      [null, { family, kind, verification: "claimed", prefersMarkdown: false }, "/pricing", false], token);
    const emitted = tracker.recordBypassResponse(page(), req, PATHS, { reason: "crawler_not_eligible" });
    assert.equal(tracker.recordResponse(page()), null);
    assert.deepEqual(events.splice(0), [emitted]);
    assert.equal(JSON.stringify(emitted), JSON.stringify({ ...OBSERVED.original, adapter: "custom", agent: agentIn(tracker.agent) }));
  }
});

test("a client that asks for Markdown is observed without a name", () => {
  for (const agent of [null, CHROME, "curl/8.7.1", "axios/1.7"]) {
    const { collector, events } = observing();
    const tracker = collector.startRequest(request({ agent, headers: { Accept: "text/markdown, text/html;q=0.8" } }));
    assert.deepEqual([tracker.reader, tracker.agent], [null, ASKS_MARKDOWN]);
    tracker.recordResponse(markdownPage(), { rewritten: true, htmlBytesBefore: 900, htmlBytesAfter: 300 });
    assert.equal(JSON.stringify(events), JSON.stringify([
      observation({ adapter: "custom", agent: agentIn(ASKS_MARKDOWN), htmlBytesBefore: 900, htmlBytesAfter: 300 }),
    ]));
  }
});

test("traffic that is not an observed agent gives nothing, and only visits to enrolled pages are classified", () => {
  let asked = 0;
  const { collector, events } = observing({
    internalHeaders: ["x-internal"], isInternalSubrequest: r => r.headers.has("x-probe"), getAgentEvidence: () => { asked += 1; return {}; },
  });
  const browsing = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  for (const spec of [
    { agent: CHROME, headers: { Accept: browsing } }, { agent: CHROME }, { agent: "curl/8.7.1", headers: { Accept: "*/*" } }, { agent: null }, { agent: "" },
    { agent: "NotGPTBot/1.0" }, { agent: "GPTBotPreview" }, { agent: CHROME, headers: { Accept: "text/markdown;q=0.5, text/html" } },
    // Malformed, but it names no agent.
    { agent: "caf\u00e9 \u00ff;;((" }, { agent: "x".repeat(5000) }, { agent: CHROME, headers: { "Signature-Agent": "not a signature agent" } },
  ]) assert.equal(collector.startRequest(request(spec)), null, JSON.stringify(spec));
  assert.equal(asked, 11);

  const evidence = { get host() { return assert.fail("evidence was read"); } };
  for (const agent of ["GPTBot/1.1", "Claude-User/1.0", CHROME]) {
    for (const spec of [
      ...["HEAD", "POST", "OPTIONS"].map(method => ({ method })),
      ...["/", "/careers", "/pricing/", "/constructor"].map(path => ({ path })),
      ...["x-marque-bypass", "x-marque-origin-fetch", "x-middleware-subrequest", "x-internal", "x-probe"].map(name => ({ headers: { [name]: "1" } })),
    ]) {
      const req = request({ agent, ...spec, headers: { ...WANTS_MARKDOWN, ...spec.headers } });
      for (const reqOptions of [undefined, { agentEvidence: evidence }]) assert.equal(collector.startRequest(req, reqOptions), null, JSON.stringify(spec));
    }
  }
  for (const bad of [null, undefined, {}, { method: "GET" }, { method: "GET", headers: {} }, "x"]) assert.equal(collector.startRequest(bad), null);
  assert.equal(asked, 11, "evidence is asked for enrolled GET requests only");
  assert.deepEqual(events, []);
  assert.equal(collector.startRequest(request({ agent: "GPTBot/1.1", path: "/api/x" }), { path: "/pricing" }).page, "/pricing");
});

const SIGNED = {
  "Signature-Agent": '"https://chatgpt.com"', "Signature-Input": 'sig1=("@authority");tag="web-bot-auth"', Signature: "sig1=:dGVzdA==:",
};

test("trusted evidence, from the hook or per request, verifies an agent", () => {
  const range = { GPTBot: { prefixes: [{ ipv4Prefix: "203.0.113.0/24" }] } };
  for (const [spec, evidence, family] of [
    [{ agent: "GPTBot/1.1" }, { host: { verified: true, family: "GPTBot" } }, "GPTBot"],
    [{ agent: CHROME }, { host: { verified: true, family: "Google-Agent" } }, "Google-Agent"],
    [{ agent: "GPTBot/1.1" }, { clientIp: "203.0.113.9", ipRanges: range }, "GPTBot"],
    [{ agent: CHROME, headers: SIGNED }, { verifiedSignature: { verified: true, family: "ChatGPT-Agent" } }, "ChatGPT-Agent"],
    [{ agent: CHROME, headers: SIGNED }, { verifySignature: () => ({ verified: true, signatureAgent: "https://chatgpt.com" }) }, "ChatGPT-Agent"],
    [{ agent: "Claude-User/1.0" }, { host: { verified: true, family: "Claude-User" } }, "Claude-User"],
  ]) {
    const req = request(spec);
    const seen = [];
    const hooked = observing({ getAgentEvidence: r => { seen.push(r); return evidence; } });
    const perRequest = observing({ getAgentEvidence: () => assert.fail("the request's own evidence comes first") });
    for (const [{ collector, events }, reqOptions] of [[hooked, undefined], [perRequest, { agentEvidence: evidence }]]) {
      const tracker = collector.startRequest(req, reqOptions);
      assert.deepEqual([tracker.agent.family, tracker.agent.verification], [family, "verified"]);
      tracker.recordResponse(page());
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].agent, agentIn(tracker.agent));
      assert.equal(events[0].schema, READER_FAMILIES.includes(family) ? "marque.response.v1" : "marque.agent_observation.v1");
      assert.deepEqual(validateAnalyticsEvent(events[0]), { ok: true });
    }
    assert.deepEqual(seen, [req], "asked once, with the request itself");
  }
  // null is an answer: no evidence.
  const { collector } = observing({ getAgentEvidence: () => assert.fail("asked anyway") });
  assert.equal(collector.startRequest(request(), { agentEvidence: null }).agent.verification, "claimed");
});

test("bad evidence never throws, leaks, verifies or loses an event", () => withoutUnhandledRejections(async () => {
  const CANARY = "c4n4ry";
  const verified = { host: { verified: true, family: "GPTBot" } };
  const hostileProxy = new Proxy({}, new Proxy({}, { get() { throw new Error(CANARY); } }));
  const bad = [
    () => ({ host: { verified: true } }),
    () => ({ host: { verified: true, family: "EvilBot" } }),
    () => ({ host: { verified: "true", family: "GPTBot" } }),
    () => ({ host: { verified: true, family: CANARY, kind: CANARY, verification: CANARY }, kind: CANARY, verification: "verified" }),
    () => ({ family: "GPTBot", kind: "admin", verification: "verified" }),
    () => ({ clientIp: `10.0.0.1 ${CANARY}`, ipRanges: { GPTBot: [CANARY, "0.0.0.0/0"] } }),
    () => ({ userAgent: CANARY, headers: { "x-forwarded-for": CANARY }, url: CANARY }),
    () => ({ verifiedSignature: { verified: true, signatureAgent: `https://${CANARY}.example` } }),
    () => ({ verifySignature() { throw new Error(CANARY); } }),
    () => ({ verifySignature: async () => { throw new Error(CANARY); } }),
    () => { throw new Error(CANARY); },
    () => throwing("host"), () => ({ host: throwing("verified") }), () => ({ host: throwing("family") }), () => hostileProxy,
    () => throwing("then"),
    async () => verified,
    () => Promise.reject(new Error(CANARY)),
    // An async helper inside the answer.
    ...["host", "clientIp", "ipRanges", "verifiedSignature", "verifySignature", "other"].map(key => () => ({ [key]: Promise.reject(new Error(CANARY)) })),
    () => ({ host: Promise.resolve(verified.host) }),
    () => ({ host: { then() { throw new Error(CANARY); } }, clientIp: { then(_, no) { no(new Error(CANARY)); } } }),
    () => Object.assign(throwing("clientIp"), { host: Promise.reject(new Error(CANARY)) }),
    () => new Proxy({}, { ownKeys() { throw new Error(CANARY); } }),
    () => ({ ...verified, then() { throw new Error(CANARY); } }),
    () => ({ ...verified, then(_, no) { no(new Error(CANARY)); } }),
    ...[null, undefined, true, 7, CANARY, [], [verified], Symbol(CANARY), () => verified].map(value => () => value),
  ];
  for (const [i, getAgentEvidence] of bad.entries()) {
    const ways = [
      () => [observing({ getAgentEvidence })],
      () => [observing(), { get agentEvidence() { return getAgentEvidence(); } }],
    ];
    for (const way of ways) {
      const [{ collector, events }, reqOptions] = way();
      for (const agent of ["GPTBot/1.1", "Claude-User/1.0"]) collector.startRequest(request({ agent }), reqOptions).recordResponse(page());
      assert.deepEqual(events.map(e => e.agent), [agentIn(GPTBOT), agentIn(CLAUDE)], `${i} ${getAgentEvidence}`);
      for (const e of events) assert.deepEqual(validateAnalyticsEvent(e), { ok: true });
      assert.equal(collector.startRequest(request({ agent: CHROME }), reqOptions), null, "nothing makes a browser an agent");
      assert.ok(!JSON.stringify(events).includes(CANARY));
    }
  }
  for (const getAgentEvidence of [null, "x", {}, verified]) {
    assert.equal(observing({ getAgentEvidence }).collector.startRequest(request({ agent: "GPTBot/1.1" })).agent.verification, "claimed");
  }
}));

test("conflicting signals keep a named reader's visit and name nobody", () => {
  const { collector, events } = observing({ getAgentEvidence: () => ({ host: { verified: true, family: "GPTBot" } }) });
  const tracker = collector.startRequest(request());
  assert.deepEqual([tracker.reader, tracker.agent], ["Claude-User", UNKNOWN_AGENT]);
  tracker.recordResponse(page(), { rewritten: true });
  assert.deepEqual(events, [event({
    adapter: "custom", htmlBytesBefore: null, htmlBytesAfter: null, agent: agentIn(UNKNOWN_AGENT), format: "html",
  })]);
  assert.deepEqual(validateEvent(events[0]), { ok: true });
  assert.deepEqual(collector.startRequest(request({ agent: "ClaudeBot/1.0" })).agent, UNKNOWN_AGENT);
  assert.deepEqual(collector.startRequest(request({ agent: "ClaudeBot/1.0", headers: WANTS_MARKDOWN })).agent, ASKS_MARKDOWN);
});

test("the recorded format is what was served, from the adapter, core or the media type", () => {
  const optimized = format => ({ outcome: "optimized", reason: "optimized", bytesBefore: 10, bytesAfter: 4, format });
  const typed = type => page({ headers: { "Content-Type": type } });
  for (const [response, meta, decision, result, format] of [
    // Rewritten: the media type decides when nobody else does.
    [page(), { rewritten: true }, null, "compact", "html"],
    [markdownPage(), { rewritten: true }, null, "compact", "markdown"],
    [typed("Text/Markdown"), { rewritten: true }, null, "compact", "markdown"],
    [typed("text/markdown ; charset=utf-8"), { rewritten: true }, null, "compact", "markdown"],
    [typed("text/markdown-x"), { rewritten: true }, null, "compact", "html"],
    [typed("text/plain; x=text/markdown"), { rewritten: true }, null, "compact", "html"],
    [{ status: 200 }, { rewritten: true }, null, "compact", "html"],
    [page(), {}, optimized("markdown"), "compact", "markdown"],
    [markdownPage(), {}, optimized("html"), "compact", "html"],
    [markdownPage(), {}, optimized(undefined), "compact", "markdown"],
    [page(), { format: "markdown" }, optimized("html"), "compact", "markdown"],
    [markdownPage(), { rewritten: true, format: null }, null, "compact", null],
    [markdownPage(), { rewritten: true, format: "text/markdown" }, null, "compact", null],
    // Served as it was: unknown unless someone says that it was HTML.
    [page(), {}, null, "original", null],
    [markdownPage(), {}, null, "original", null],
    [page(), { format: "html" }, null, "original", "html"],
    [page(), { format: "markdown" }, null, "original", null],
    [page(), {}, { outcome: "unchanged", reason: "no_change", bytesBefore: 9, bytesAfter: 9, format: "html" }, "original", "html"],
    [page(), { rewritten: false }, optimized("markdown"), "original", null],
    // Nothing was delivered.
    [page({ status: 500 }), { rewritten: true, format: "html" }, optimized("html"), "error", null],
    [null, {}, optimized("markdown"), "error", null],
  ]) {
    const label = JSON.stringify([meta, decision, result, format]);
    for (const agent of ["Claude-User/1.0", "GPTBot/1.1"]) {
      const { collector } = observing();
      const [bare, measured] = [meta, { ...meta, processingUs: 5 }].map(m => {
        const tracker = collector.startRequest(request({ agent }));
        if (decision) tracker.observeDecision(decision);
        return tracker.recordResponse(response, m);
      });
      assert.equal(bare.result, result, label);
      for (const e of [bare, measured]) assert.deepEqual(validateAnalyticsEvent(e), { ok: true }, label);
      assert.deepEqual([bare.format, measured.format], [format, format], label);
      assert.equal("metrics" in bare, false, label);
      assert.deepEqual(measured.metrics, metrics({ format, processingUs: 5 }), label);
    }
  }
});

test("every record method works for both kinds of tracker, once", () => {
  for (const [name, record] of Object.entries(RECORDERS)) {
    for (const agent of ["Claude-User/1.0", "GPTBot/1.1"]) {
      const { collector, events } = observing();
      const trackers = [undefined, { metrics: MEASURED }, { ...MEASURED, format: "html" }].map(meta => {
        const tracker = collector.startRequest(request({ agent }));
        record(tracker, meta);
        assert.equal(record(tracker, meta), null);
        return tracker;
      });
      assert.ok(trackers.every(t => t.emitted));
      assert.equal(events.length, 3, name);
      const measured = name === "error" ? { processingUs: 1840, region: "iad1" } : { ...MEASURED, format: null };
      assert.deepEqual(events[1].metrics, metrics(measured), "nested metrics count too");
      assert.deepEqual(events[2].metrics, metrics(name === "error" ? measured : { ...MEASURED, format: "html" }), name);
      for (const e of events) assert.deepEqual(validateAnalyticsEvent(e), { ok: true });
    }
  }
});

test("bypasses keep core's reasons on an observation and only legacy ones on a reader event", () => {
  const { collector } = observing();
  const bypass = (agent, meta, req = request({ agent })) => collector.startRequest(request({ agent })).recordBypassResponse(page(), req, PATHS, meta).reason;
  for (const reason of AGENT_OBSERVATION_EXTRA_REASONS) {
    assert.equal(bypass("GPTBot/1.1", { reason }), reason);
    const legacy = reason === "markdown_unavailable" ? "not_optimized" : "request_bypass";
    assert.equal(bypass("Claude-User/1.0", { reason }), legacy, reason);
    assert.equal(bypass("GPTBot/1.1", { reason }, null), reason, "an explicit reason needs no request");
    // Core's reason reaches the event through its decision as well.
    for (const [agent, want] of [["GPTBot/1.1", reason], ["Claude-User/1.0", legacy]]) {
      const tracker = collector.startRequest(request({ agent }));
      tracker.observeDecision({ outcome: "bypass", reason, bytesBefore: null, bytesAfter: null, format: null });
      assert.deepEqual(pick(tracker.recordResponse(page())), ["original", want, null, null]);
    }
  }
  for (const agent of ["GPTBot/1.1", "Claude-User/1.0"]) {
    for (const [reason, want] of [["not_reader", "not_optimized"], ["s3cr3t", "not_optimized"], ["optimized", "not_optimized"], ["query_string", "query_string"]]) {
      assert.equal(bypass(agent, { reason }), want);
    }
    assert.equal(collector.startRequest(request({ agent })).recordBypassResponse(page({ status: 503 }), request(), PATHS, { reason: "interactive_agent" }).reason, "upstream_5xx");
  }
});

test("a bypass without a reason asks core, with the adapter's eligibility options when it gives them", () => {
  const { collector } = observing();
  const reasonFor = (req, meta) => collector.startRequest(req).recordBypassResponse(page(), req, PATHS, meta).reason;
  const requests = [
    request(), request({ agent: "GPTBot/1.1" }), request({ agent: CHROME, headers: WANTS_MARKDOWN }), request({ agent: "Claude-Agent/1.0", headers: WANTS_MARKDOWN }),
    request({ agent: "GPTBot/1.1", path: "/pricing?a=1" }), request({ agent: "GPTBot/1.1", headers: { Cookie: "a=b" } }),
  ];
  // What core says is core's to decide; the event has to repeat it.
  const expected = (req, fallback, ...options) => {
    const check = requestEligibility(req, PATHS, ...options);
    const normalize = analytics.readerFamily(req.headers.get("user-agent")) === null ? normalizeAgentObservationReason : normalizeReason;
    return normalize(check.ok ? fallback : check.reason, "original");
  };
  const options = Object.freeze({ markdown: true, markdownByAccept: true });
  for (const req of requests) {
    assert.equal(reasonFor(req), expected(req, "request_bypass"));
    assert.equal(reasonFor(req, { eligibilityOptions: options }), expected(req, "request_bypass", options));
    assert.equal(reasonFor(req, { eligibilityOptions: options, fallbackReason: "markdown_unavailable" }), expected(req, "markdown_unavailable", options));
    assert.equal(reasonFor(req, { eligibilityOptions: options, reason: "request_bypass" }), "request_bypass");
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const junk of [null, "x", 7, [options], new Map(), Promise.resolve(options), revoked.proxy]) {
      assert.equal(reasonFor(req, { eligibilityOptions: junk }), expected(req, "request_bypass"));
    }
    assert.equal(reasonFor(req, throwing("eligibilityOptions")), expected(req, "request_bypass"));
  }
  assert.deepEqual(requests.map(req => reasonFor(req, { eligibilityOptions: options })), [
    "request_bypass", "markdown_not_preferred", "request_bypass", "interactive_agent", "query_string", "unsafe_request_header",
  ]);
  assert.deepEqual(requests.map(req => reasonFor(req)), [
    "request_bypass", "not_optimized", "not_optimized", "not_optimized", "query_string", "unsafe_request_header",
  ]);
});

test("an observed page left alone says that its Markdown was unavailable", () => {
  const { collector, events } = observing();
  const tracker = collector.startRequest(request({ agent: CHROME, headers: WANTS_MARKDOWN }));
  tracker.observeDecision({ outcome: "fallback", reason: "markdown_unavailable", bytesBefore: 900, bytesAfter: 900, format: null });
  tracker.recordResponse(page());
  assert.deepEqual(events, [observation({
    adapter: "custom", agent: agentIn(ASKS_MARKDOWN), result: "original", reason: "markdown_unavailable", format: null, htmlBytesBefore: 900, htmlBytesAfter: 900,
  })]);
});

test("an observing collector sends each sink what it can hold", () => {
  const lines = [];
  const points = [];
  const { collector, events } = observing({
    sink: e => { e.agent.family = "hacked"; }, jsonLog: l => { lines.push(l); }, analyticsEngine: { writeDataPoint: p => { points.push(p); } },
  });
  const [reader, crawler] = ["Claude-User/1.0", "GPTBot/1.1"].map(agent => collector.startRequest(request({ agent })).recordResponse(page()));
  assert.deepEqual([reader.agent.family, crawler.agent.family], ["Claude-User", "GPTBot"]);
  assert.deepEqual(events, [reader, crawler]);
  assert.deepEqual(lines.map(parseAnalyticsEventLine), [reader, crawler]);
  assert.deepEqual(points, [toAnalyticsEngineDataPoint(reader)]);
});

test("no request, response, evidence or error text reaches any sink while agents are observed", async () => {
  const CANARY = "c4n4ry";
  const out = { events: [], lines: [], points: [] };
  const { collector } = observing({
    adapter: CANARY, environment: CANARY, pageAliases: { "/pricing": `https://${CANARY}.example/` },
    getAgentEvidence: r => ({
      host: { verified: true, family: CANARY, name: CANARY }, clientIp: "203.0.113.77", ipRanges: { GPTBot: [CANARY] },
      verifySignature: () => ({ verified: true, signatureAgent: `https://${CANARY}.example` }), userAgent: r.headers.get("user-agent"),
    }),
    onEvent: e => { out.events.push(e); }, jsonLog: l => { out.lines.push(l); }, analyticsEngine: { writeDataPoint: p => { out.points.push(p); } },
  });
  const origin = `https://${CANARY}.example`;
  const error = Object.assign(new Error(CANARY, { cause: new Error(CANARY) }), { name: CANARY, code: CANARY });
  const agents = ["Claude-User/1.0", "GPTBot/1.1", "Google-NotebookLM", CHROME].map(name => `${name} (${CANARY})`);
  for (const agent of agents) {
    const headers = { ...WANTS_MARKDOWN, "X-Forwarded-For": "203.0.113.77", "X-Trace": CANARY };
    const plain = request({ agent, origin, headers });
    const query = request({ agent, origin, headers, path: `/pricing?q=${CANARY}` });
    const secret = request({ agent, origin, headers: { ...headers, Cookie: CANARY, Authorization: CANARY } });
    const start = req => collector.startRequest(req);
    const tracker = start(plain);
    tracker.observeDecision({ outcome: CANARY, reason: CANARY, format: CANARY, bytesBefore: CANARY });
    tracker.recordResponse(page({ body: CANARY, headers: { "X-Trace": CANARY } }));
    start(plain).recordResponse(page({ headers: { "Content-Type": `text/markdown; x=${CANARY}` } }), { rewritten: true });
    start(plain).recordResponse(page(), { rewritten: true, reason: CANARY, htmlBytesBefore: CANARY, ...Object.fromEntries(Object.keys(MEASURED).map(k => [k, origin])) });
    start(plain).recordResponse(page({ status: 500 }), { reason: CANARY, metrics: { region: origin, format: CANARY } });
    start(query).recordBypassResponse(page(), query, PATHS);
    start(secret).recordBypassResponse(page(), secret, PATHS, { eligibilityOptions: { markdown: true, url: CANARY } });
    start(plain).recordBypassResponse(page(), plain, PATHS, { reason: CANARY });
    start(plain).recordError(error);
    start(plain).recordError(error, { reason: CANARY });
  }
  assert.deepEqual([out.events.length, out.lines.length, out.points.length], [36, 36, 9]);
  const text = JSON.stringify(out);
  for (const leak of [CANARY, "203.0.113", "Mozilla", "Chrome", "NotebookLM", '"verified"']) assert.ok(!text.includes(leak), leak);
  for (const e of out.events) assert.deepEqual(validateAnalyticsEvent(e), { ok: true });
  for (const line of out.lines) assert.ok(parseAnalyticsEventLine(line));
});

// --- Agent observations in Workers Analytics Engine ----------------------------

test("agent observations have a data point layout of their own", () => {
  assert.deepEqual(ANALYTICS_ENGINE_AGENT_OBSERVATION_BLOBS, [
    "page", "agentFamily", "agentKind", "agentVerification", "format", "result", "reason", "environment", "adapter", "schema",
  ]);
  assert.deepEqual(ANALYTICS_ENGINE_AGENT_OBSERVATION_DOUBLES, [
    "count", "compact", "original", "error", "prefersMarkdown", "htmlBytesMeasured", "htmlBytesBefore", "htmlBytesAfter", "htmlBytesSaved",
  ]);
  for (const list of [ANALYTICS_ENGINE_AGENT_OBSERVATION_BLOBS, ANALYTICS_ENGINE_AGENT_OBSERVATION_DOUBLES]) {
    assert.ok(Object.isFrozen(list) && list.length <= 20);
  }
  const tail = ["production", "cloudflare", "marque.agent_observation.v1"];
  for (const [e, index, blobs, doubles] of [
    [OBSERVED.compact, "GPTBot", ["GPTBot", "training", "claimed", "markdown", "compact", "optimized"], [1, 1, 0, 0, 0, 1, 6412, 2345, 4067]],
    [OBSERVED.original, "GPTBot", ["GPTBot", "training", "claimed", "", "original", "crawler_not_eligible"], [1, 0, 1, 0, 0, 0, 0, 0, 0]],
    [OBSERVED.error, "GPTBot", ["GPTBot", "training", "claimed", "", "error", "upstream_5xx"], [1, 0, 0, 1, 0, 0, 0, 0, 0]],
    [observation({ agent: agentIn(ASKS_MARKDOWN), htmlBytesBefore: 10, htmlBytesAfter: 12 }),
      "unknown", ["", "unknown", "unknown", "markdown", "compact", "optimized"], [1, 1, 0, 0, 1, 1, 10, 12, -2]],
    [observation({ htmlBytesAfter: null }), "GPTBot", ["GPTBot", "training", "claimed", "markdown", "compact", "optimized"], [1, 1, 0, 0, 0, 0, 0, 0, 0]],
  ]) {
    const point = toAgentObservationAnalyticsEngineDataPoint(e);
    assert.deepEqual(point, { indexes: [index], blobs: ["/pricing", ...blobs, ...tail], doubles });
    assert.deepEqual([point.blobs.length, point.doubles.length],
      [ANALYTICS_ENGINE_AGENT_OBSERVATION_BLOBS.length, ANALYTICS_ENGINE_AGENT_OBSERVATION_DOUBLES.length]);
    const measured = createAgentObservationEvent({ ...e, region: "iad1" });
    assert.deepEqual(toAgentObservationAnalyticsEngineDataPoint(measured), point, "no column for metrics");
  }
  for (const family of AGENT_FAMILIES) {
    const agent = agentIn({ family, kind: classifyAgent(request({ agent: family })).kind, verification: "verified", prefersMarkdown: true });
    const point = toAgentObservationAnalyticsEngineDataPoint(observation({ agent }));
    assert.deepEqual([point.indexes, point.blobs[3], point.doubles[4]], [[family], "verified", 1]);
    assert.ok(utf8(family) <= schema.ANALYTICS_ENGINE_MAX_INDEX_BYTES);
  }
  for (const bad of [
    ...Object.values(BASES), event({ metrics: metrics(MEASURED), agent: agentIn() }), observation({ agent: agentIn(UNKNOWN_AGENT) }),
    observation({ extra: 1 }), event({ agent: agentIn(), format: null }), throwing("schema"), null, undefined, "x", {},
  ]) assert.equal(toAgentObservationAnalyticsEngineDataPoint(bad), null);
});

test("the agent observation Analytics Engine sink takes valid observations only", () => withoutUnhandledRejections(async () => {
  for (const bad of [undefined, null, "x", {}, { writeDataPoint: 1 }, () => {}]) assert.equal(createAgentObservationAnalyticsEngineSink(bad), null);
  const dataset = { points: [], writeDataPoint(p) { this.points.push(p); } };
  const sink = createAgentObservationAnalyticsEngineSink(dataset);
  assert.equal(createCompositeSink([sink]), sink, "isolated already");
  for (const e of [observation(), event(), event({ agent: agentIn() }), observation({ extra: 1 }), null]) sink(e);
  assert.deepEqual(dataset.points, [toAgentObservationAnalyticsEngineDataPoint(observation())]);
  const waited = [];
  for (const writeDataPoint of [boom, reject]) {
    await createAgentObservationAnalyticsEngineSink({ writeDataPoint })(observation(), { waitUntil: p => { waited.push(p); } });
  }
  assert.equal(waited.length, 1);
}));

test("a request is tracked only if a configured sink can hold its event", () => {
  const dataset = points => ({ writeDataPoint: p => { points.push(p); } });
  const [reader, crawler] = ["Claude-User/1.0", "GPTBot/1.1"];
  const cases = [
    // [sinks, observeAgents, reader tracked, crawler tracked]
    [["analyticsEngine"], false, true, false],
    [["analyticsEngine"], true, true, false],
    [["agentAnalyticsEngine"], false, false, false],
    [["agentAnalyticsEngine"], "true", false, false],
    [["agentAnalyticsEngine"], true, false, true],
    [["analyticsEngine", "agentAnalyticsEngine"], false, true, false],
    [["analyticsEngine", "agentAnalyticsEngine"], true, true, true],
    [["onEvent"], false, true, false],
    ...["sink", "onEvent", "jsonLog"].map(name => [[name], true, true, true]),
    [["onEvent", "analyticsEngine"], true, true, true],
    [["onEvent", "agentAnalyticsEngine"], true, true, true],
    [["onEvent", "analyticsEngine", "agentAnalyticsEngine"], true, true, true],
  ];
  for (const [names, observeAgents, readers, crawlers] of cases) {
    const label = `${names} ${observeAgents}`;
    const got = Object.fromEntries(names.map(name => [name, []]));
    const collector = createAnalyticsCollector({
      paths: PATHS, now: () => TS, observeAgents,
      ...Object.fromEntries(names.map(name => [name, name.endsWith("Engine") ? dataset(got[name]) : e => { got[name].push(e); }])),
    });
    assert.equal(collector.enabled, readers || crawlers, label);
    const emitted = [reader, crawler].map(agent => collector.startRequest(request({ agent }))?.recordResponse(page()) ?? null);
    assert.deepEqual(emitted.map(e => e !== null), [readers, crawlers], label);
    // Whatever was emitted reached every sink that can hold it, and at least one can.
    const [legacy, observed] = emitted;
    for (const name of names) {
      const want = name === "analyticsEngine" ? [legacy && toAnalyticsEngineDataPoint(legacy)]
        : name === "agentAnalyticsEngine" ? [observed && toAgentObservationAnalyticsEngineDataPoint(observed)]
        : name === "jsonLog" ? emitted.map(e => e && JSON.stringify(e)) : emitted;
      assert.deepEqual(got[name], want.filter(Boolean), `${label} ${name}`);
    }
  }
  for (const agentAnalyticsEngine of [null, "x", {}, { writeDataPoint: 1 }]) {
    assert.equal(createAnalyticsCollector({ paths: PATHS, observeAgents: true, agentAnalyticsEngine }).enabled, false);
  }
  // No sink can hold the event, so nobody is asked about the agent either.
  const getAgentEvidence = () => assert.fail("asked for evidence");
  assert.equal(createAnalyticsCollector({ paths: PATHS, observeAgents: true, getAgentEvidence, analyticsEngine: dataset([]) }).startRequest(request({ agent: crawler })), null);
  assert.equal(createAnalyticsCollector({ paths: PATHS, observeAgents: true, getAgentEvidence, agentAnalyticsEngine: dataset([]) }).startRequest(request()), null);
  const unread = { paths: PATHS, onEvent() {}, get agentAnalyticsEngine() { return assert.fail("option was read"); } };
  assert.equal(createAnalyticsCollector(unread).enabled, true);
});

test("a format nested in metrics is the adapter's word, like a direct one", () => {
  const optimized = { outcome: "optimized", reason: "optimized", bytesBefore: 10, bytesAfter: 4, format: "html" };
  for (const [i, [meta, decision, format]] of [
    [{ rewritten: true, metrics: { format: "markdown" } }, null, "markdown"],
    [{ rewritten: true, metrics: { format: "markdown" } }, optimized, "markdown"],
    [{ rewritten: true, metrics: { format: null } }, optimized, null],
    [{ rewritten: true, metrics: { format: "s3cr3t" } }, optimized, null],
    [{ metrics: { format: "html" } }, null, "html"],
    [{ metrics: { format: "markdown" } }, null, null],
    [{ rewritten: true, format: "html", metrics: { format: "markdown" } }, null, "html"],
    // Nothing nested says anything about the format, so it is found as usual.
    [{ rewritten: true, metrics: {} }, null, "html"],
    [{ rewritten: true, metrics: { format: undefined } }, optimized, "html"],
    [{ rewritten: true, metrics: throwing("format") }, null, "html"],
    [{ rewritten: true, metrics: "x" }, null, "html"],
  ].entries()) {
    for (const agent of ["Claude-User/1.0", "GPTBot/1.1"]) {
      const { collector } = observing();
      const start = () => {
        const tracker = collector.startRequest(request({ agent }));
        if (decision) tracker.observeDecision(decision);
        return tracker;
      };
      const emitted = start().recordResponse(page(), meta);
      assert.deepEqual(validateAnalyticsEvent(emitted), { ok: true });
      assert.deepEqual(emitted.metrics, metrics({ format }), `case ${i}`);
      assert.equal(emitted.format, format);
      assert.equal(start().recordResponse(page({ status: 500 }), meta).metrics.format, null, "nothing was delivered");
    }
  }
  const bypassed = observing().collector.startRequest(request()).recordBypassResponse(page(), request(), PATHS, { metrics: { format: "html" } });
  assert.equal(bypassed.metrics.format, "html");
});

// --- Reader and agent, vetoes, conflicts and the event's own format -------------

test("a reader event never names another agent", () => {
  const named = family => ({ family, kind: classifyAgent(request({ agent: family })).kind, verification: "verified", prefersMarkdown: false });
  for (const reader of READER_FAMILIES) {
    for (const family of AGENT_FAMILIES) {
      const agrees = family === reader;
      for (const extra of [{}, { metrics: metrics({ region: "iad1" }) }]) {
        const e = event({ reader, ...extra, agent: agentIn(named(family)), format: null });
        assert.deepEqual(validateEvent(e), agrees ? { ok: true } : { ok: false, reason: "invalid_agent" }, `${reader} ${family}`);
        assert.deepEqual(createEvent(e), agrees ? e : null);
        assert.equal(serializeAnalyticsEvent(e) !== null, agrees);
        assert.equal(toAnalyticsEngineDataPoint(e) !== null, agrees);
      }
    }
    for (const agent of [UNKNOWN_AGENT, ASKS_MARKDOWN]) assert.ok(createEvent(event({ reader, agent })), "an agent without a name is no contradiction");
  }
  // An observation has no reader, so it can name any agent, a reader's name that only the host knows included.
  const { collector, events } = observing();
  const tracker = collector.startRequest(request({ agent: CHROME }), { agentEvidence: { host: { verified: true, family: "Claude-User" } } });
  assert.deepEqual([tracker.reader, tracker.agent.family], [null, "Claude-User"]);
  tracker.recordResponse(page());
  assert.deepEqual(events.map(validateAgentObservationEvent), [{ ok: true }]);
  // Two readers in one User-Agent: the event keeps the first and vouches for neither.
  const both = collector.startRequest(request({ agent: "Claude-User/1.0 ChatGPT-User/1.0" }));
  assert.deepEqual([both.reader, both.agent], ["Claude-User", UNKNOWN_AGENT]);
  assert.deepEqual(validateEvent(both.recordResponse(page())), { ok: true });
});

test("a request that core turned down is a neutral bypass on a legacy event", () => {
  const vetoes = AGENT_OBSERVATION_EXTRA_REASONS.filter(reason => reason !== "markdown_unavailable");
  assert.equal(vetoes.length, 6);
  for (const reason of vetoes) {
    assert.deepEqual(["original", "compact", "error", "?"].map(result => normalizeReason(reason, result)),
      ["request_bypass", "optimized", "adapter_error", "adapter_error"], reason);
    assert.equal(normalizeAgentObservationReason(reason, "original"), reason);
    assert.equal(createEvent({ ...BASES.original, reason }).reason, "request_bypass");
    assert.deepEqual(validateEvent({ ...BASES.original, reason }), { ok: false, reason: "invalid_reason" });
    assert.equal(createEvent({ ...BASES.original, reason, agent: CLAUDE }).reason, "request_bypass");
  }
  for (const reason of ["markdown_unavailable", "not_reader", "path_not_enrolled", "s3cr3t", {}]) {
    assert.equal(normalizeReason(reason, "original"), "not_optimized");
  }
  // End to end, with and without agents observed: core refuses a reader that navigates like a browser.
  const req = request({ headers: { "Sec-Fetch-Mode": "navigate" } });
  assert.deepEqual(requestEligibility(req, PATHS), { ok: false, reason: "navigation_request" });
  for (const { collector } of [setup(), observing()]) {
    assert.equal(collector.startRequest(req).recordBypassResponse(page(), req, PATHS).reason, "request_bypass");
  }
});

test("agents that contradict each other are one ambiguous observation, without a name", () => {
  for (const [spec, reqOptions] of [
    [{ agent: "ExaUser/1.0 MistralAI-User/1.0" }],
    [{ agent: "GPTBot/1.1 ClaudeBot/1.0" }],
    [{ agent: "GPTBot/1.1", headers: SIGNED }],
    [{ agent: "GPTBot/1.0" }, { agentEvidence: { host: { verified: true, family: "OAI-SearchBot" } } }],
  ]) {
    const label = JSON.stringify([spec, reqOptions]);
    const want = { ...OBSERVED.original, adapter: "custom", agent: agentIn(UNKNOWN_AGENT), reason: "ambiguous_agent" };
    const req = request(spec);
    for (const record of [
      t => t.recordBypassResponse(page(), req, PATHS),
      t => t.recordBypassResponse(page(), req, PATHS, { reason: "not_reader" }),
      t => t.recordBypassResponse(page(), req, PATHS, { eligibilityOptions: { markdown: true, markdownByAccept: true } }),
      t => t.recordBypassResponse(page(), request({ path: "/pricing?a=1" }), PATHS),
      t => t.recordResponse(page()),
      t => t.recordResponse(page(), { rewritten: false, reason: "variant_unavailable" }),
    ]) {
      const { collector, events } = observing();
      const tracker = collector.startRequest(req, reqOptions);
      assert.deepEqual([tracker.reader, tracker.agent, Object.isFrozen(tracker.agent)], [null, UNKNOWN_AGENT, true], label);
      assert.equal(JSON.stringify(record(tracker)), JSON.stringify(want), label);
      assert.deepEqual(events, [want]);
      assert.deepEqual(validateAnalyticsEvent(events[0]), { ok: true });
    }
    // An error or a rewrite is not that observation, and nothing is made up instead.
    for (const record of [
      t => t.recordError(new Error("x")), t => t.recordResponse(page({ status: 500 })), t => t.recordResponse(page(), { rewritten: true }),
    ]) {
      const { collector, events } = observing();
      assert.equal(record(collector.startRequest(req, reqOptions)), null);
      assert.deepEqual(events, []);
    }
    assert.equal(setup().collector.startRequest(req, reqOptions), null, "not without observeAgents");
  }
  const ambiguous = { ...OBSERVED.original, agent: agentIn(UNKNOWN_AGENT), reason: "ambiguous_agent" };
  for (const e of [ambiguous, { ...ambiguous, metrics: metrics({ region: "iad1" }) }]) {
    assert.deepEqual(validateAgentObservationEvent(e), { ok: true });
    assert.deepEqual(createAgentObservationEvent(e), e);
    assert.equal(serializeAnalyticsEvent(reversed(e)), JSON.stringify(e));
  }
  assert.deepEqual(toAgentObservationAnalyticsEngineDataPoint(ambiguous).indexes, ["unknown"]);
  for (const forged of [
    { reason: "not_optimized" }, { reason: "query_string" }, { reason: undefined }, { result: "compact" }, { result: "error" },
  ]) assert.equal(createAgentObservationEvent({ ...ambiguous, ...forged }), null, JSON.stringify(forged));
});

test("an observed reader event says what was served without claiming any metrics", () => {
  const { collector, events } = observing();
  const start = () => collector.startRequest(request());
  start().recordResponse(page(), { rewritten: true });
  start().recordResponse(markdownPage(), { rewritten: true });
  start().recordResponse(page(), { rewritten: false, format: "html" });
  start().recordResponse(page());
  start().recordError(new Error("x"));
  assert.deepEqual(events.map(e => e.format), ["html", "markdown", "html", null, null]);
  for (const e of events) assert.deepEqual(Object.keys(e), [...EVENT_KEYS, "agent", "format"]);
  const measured = start().recordResponse(page(), { rewritten: true, processingUs: 7 });
  assert.deepEqual(Object.keys(measured), [...EVENT_KEYS, "metrics", "agent", "format"]);
  assert.deepEqual([measured.format, measured.metrics], ["html", metrics({ format: "html", processingUs: 7 })]);
  // Without agents a format still is a metric, as before.
  const legacy = setup().collector.startRequest(request()).recordResponse(page(), { rewritten: true, format: "html" });
  assert.deepEqual([Object.keys(legacy), legacy.metrics], [EVENT_EXTENDED_KEYS, metrics({ format: "html" })]);
});

test("a reader event's own format is valid for its result and repeated by its metrics", () => {
  for (const [result, allowed] of [["compact", ["html", "markdown"]], ["original", ["html"]], ["error", []]]) {
    for (const format of ["html", "markdown", null, undefined, "HTML", 1]) {
      const kept = allowed.includes(format) ? format : null;
      const base = { ...BASES[result], agent: agentIn(), format };
      assert.equal(JSON.stringify(createEvent(base)), JSON.stringify({ ...base, format: kept }), `${result}/${format}`);
      assert.deepEqual(createEvent({ ...base, region: "iad1" }).metrics, metrics({ format: kept, region: "iad1" }));
      assert.deepEqual(validateEvent(base), kept === format ? { ok: true } : { ok: false, reason: "invalid_format" });
    }
  }
  const nested = createEvent(event({ agent: CLAUDE, metrics: MEASURED }));
  assert.deepEqual([nested.format, nested.metrics], ["markdown", metrics(MEASURED)]);
  assert.equal(createEvent(event({ agent: CLAUDE, format: "html", metrics: MEASURED })).metrics.format, "html");
  for (const [own, repeated] of [["html", "markdown"], ["html", null], [null, "html"]]) {
    const bad = event({ metrics: metrics({ format: repeated }), agent: agentIn(), format: own });
    assert.deepEqual(validateEvent(bad), { ok: false, reason: "invalid_format" });
    for (const reads of [canonicalizeEvent, serializeEvent, serializeAnalyticsEvent, toAnalyticsEngineDataPoint]) assert.equal(reads(bad), null);
  }
});

test("one claim that is disproved or unreadable is nobody, not a conflict", () => {
  const disproved = { agentEvidence: { host: { verified: false, family: "GPTBot" } } };
  const rejected = { agentEvidence: { verifiedSignature: { verified: false } } };
  for (const [headers, reqOptions] of [
    [{}, disproved], [{ Signature: "sig1=:dGVzdA==:" }, rejected], [{ "Signature-Agent": "malformed" }, undefined],
  ]) {
    const label = JSON.stringify([headers, reqOptions]);
    const { collector, events } = observing();
    const start = Accept => collector.startRequest(request({ agent: "GPTBot/1.2", headers: { ...headers, Accept } }), reqOptions);
    assert.equal(start("text/html"), null, label);
    assert.equal(start("*/*"), null, label);
    assert.deepEqual(events, [], label);
    // It still asks for Markdown, whoever it is.
    const tracker = start("text/markdown");
    assert.deepEqual([tracker.reader, tracker.agent], [null, ASKS_MARKDOWN], label);
    tracker.recordResponse(page());
    assert.deepEqual(events, [{ ...OBSERVED.original, adapter: "custom", agent: agentIn(ASKS_MARKDOWN), reason: "not_optimized" }], label);
  }
});

test("an observed reader event keeps the metrics an adapter reports, measured or not, and gains none for a format", () => {
  const { format: _, ...measured } = MEASURED;
  const { format: __, ...unmeasured } = UNMEASURED;
  const { collector } = observing();
  const recordError = (tracker, meta) => tracker.recordError(new Error("x"), meta);
  const failed = (tracker, meta) => tracker.recordResponse(page({ status: 503 }), meta);
  const respond = (response, rewritten) => (tracker, meta) => tracker.recordResponse(response(), { ...meta, rewritten });
  const bypass = (tracker, meta) => tracker.recordBypassResponse(page(), request({ path: "/pricing?a=1" }), PATHS, meta);
  for (const [name, record, meta, result, format] of [
    ["compact HTML, inferred", respond(page, true), {}, "compact", "html"],
    ["compact HTML", respond(page, true), { format: "html" }, "compact", "html"],
    ["compact Markdown, inferred", respond(markdownPage, true), {}, "compact", "markdown"],
    ["compact Markdown", respond(page, true), { format: "markdown" }, "compact", "markdown"],
    ["passthrough", respond(page, false), {}, "original", null],
    ["HTML passthrough", respond(page, false), { format: "html" }, "original", "html"],
    ["bypass", bypass, {}, "original", null],
    ["HTML bypass", bypass, { format: "html" }, "original", "html"],
    ["upstream error", failed, { format: "html" }, "error", null],
    ["thrown error", recordError, {}, "error", null],
  ]) {
    const emit = fields => {
      const e = record(collector.startRequest(request()), { ...meta, ...fields });
      assert.deepEqual([e.schema, e.reader, e.result, e.format], ["marque.response.v1", "Claude-User", result, format], name);
      assert.deepEqual(validateEvent(e), { ok: true }, name);
      assert.equal(serializeEvent(e), JSON.stringify(e), name);
      return e;
    };
    assert.deepEqual(Object.keys(emit({})), [...EVENT_KEYS, "agent", "format"], name);
    const sent = result === "error" ? { processingUs: measured.processingUs, region: measured.region } : measured;
    for (const [fields, want] of [
      [measured, sent],
      [unmeasured, {}], // an adapter that measures, but could not this time
      ...Object.keys(unmeasured).map(key => [{ [key]: null }, {}]),
      [{ processingUs: 5 }, { processingUs: 5 }],
    ]) {
      const e = emit(fields);
      assert.deepEqual(Object.keys(e), [...EVENT_KEYS, "metrics", "agent", "format"], name);
      assert.deepEqual(e.metrics, metrics({ ...want, format }), name);
    }
  }
});

// --- Action schema -------------------------------------------------------------

/** A valid action event; overrides are applied verbatim, valid or not. */
const actionEvent = (overrides = {}) => ({
  schema: "marque.action.v1", ts: TS, environment: "production", adapter: "cloudflare", page: "/pricing", action: "check-stock",
  stage: "exposure", reader: "Claude-User", format: "html", outcome: null, ...overrides,
});
const STAGED = {
  exposure: actionEvent(),
  invocation: actionEvent({ stage: "invocation", format: null }),
  outcome: actionEvent({ stage: "outcome", format: null, outcome: "success" }),
  conversion: actionEvent({ stage: "conversion", format: null }),
};
/** Every stage with every format or outcome it can have, for every reader and none. */
const ACTION_EVENTS = [
  ...schema.EVENT_FORMATS.map(format => actionEvent({ format })), STAGED.invocation, STAGED.conversion,
  ...ACTION_EVENT_OUTCOMES.map(outcome => ({ ...STAGED.outcome, outcome })),
].flatMap(e => [...READER_FAMILIES, null].map(reader => ({ ...e, reader })));

/** `target` with a getter for `key` that throws. */
const withThrowing = (target, key) => Object.defineProperties(target, Object.getOwnPropertyDescriptors(throwing(key)));

/** `target` with `key` giving `first` for `reads` reads, then `then()`. */
function shiftingKey(target, key, first, then, reads) {
  let count = 0;
  return Object.defineProperty(target, key, { enumerable: true, get: () => (count++ < reads ? first : then()) });
}

/** Objects that throw at one kind of look, or at every one. */
const hostileObjects = () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return [proxy, ...["get", "ownKeys", "getPrototypeOf", "getOwnPropertyDescriptor"].map(trap => new Proxy({}, { [trap]: boom }))];
};

/** An object that records every look at it: a throw alone would be contained unseen. */
function watched() {
  const looks = [];
  const traps = ["get", "has", "ownKeys", "getPrototypeOf", "getOwnPropertyDescriptor"];
  return { looks, object: new Proxy({}, Object.fromEntries(traps.map(name => [name, () => { looks.push(name); throw new Error("inspected"); }]))) };
}

/** Assert that `ts` is the current time, given the time before it was made. */
function assertNow(ts, before) {
  assert.match(ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.ok(Date.parse(ts) >= Math.floor(before / 1000) * 1000 && Date.parse(ts) <= Date.now(), ts);
}

test("the action contract is frozen and in order", () => {
  assert.equal(schema.ACTION_EVENT_SCHEMA, "marque.action.v1");
  assert.deepEqual(ACTION_EVENT_KEYS, [
    "schema", "ts", "environment", "adapter", "page", "action", "stage", "reader", "format", "outcome",
  ]);
  assert.deepEqual(ACTION_EVENT_STAGES, ["exposure", "invocation", "outcome", "conversion"]);
  assert.deepEqual(ACTION_EVENT_OUTCOMES, ["success", "unavailable", "invalid", "error"]);
  for (const list of [ACTION_EVENT_KEYS, ACTION_EVENT_STAGES, ACTION_EVENT_OUTCOMES]) {
    assert.ok(Object.isFrozen(list));
    assert.equal(new Set(list).size, list.length);
  }
});

test("action aliases are short lowercase ASCII, letter first", () => {
  for (const ok of ["a", `a${"b".repeat(63)}`, "check-stock", "check_stock", "a1", "a-", "a_", "q4-2026_v2"]) assert.equal(isSafeActionAlias(ok), true, ok);
  for (const bad of [
    "", "A", "checkStock", "1check", "_check", "-check", `a${"b".repeat(64)}`, "/api/stock", "check/stock", "check.stock", "check stock", " check",
    "check?a=1", "check#a", "check%20a", "check\n", "\ncheck", "check\u0000", "me@x.example", "https://x.example", "précio", "価格", "check\u{1f600}",
    "\u212aheck", "ｃheck", null, undefined, 1, true, {}, ["check"], new String("check"), { toString: () => "check" },
  ]) assert.equal(isSafeActionAlias(bad), false, JSON.stringify(bad));
});

test("buildActionTable keeps only valid endpoints with valid aliases", () => {
  const valid = [["/api/stock", "check-stock"], ["/api/quote/", "get_quote"], ["/", "root"]];
  const invalid = [
    ...["https://x.example/api", "/api?q=1", "/api#a", "/a//b", "//x.example/api", "/a/../b", "/api/*", "/api%20a", "api/stock", "", " /api"].map(endpoint => [endpoint, "a"]),
    ...["CheckStock", "/api/stock", "", 123, null, undefined, {}, ["a"], "https://x.example"].map((alias, i) => [`/bad/${i}`, alias]),
  ];
  const entries = [...invalid.slice(0, 5), ...valid, ...invalid.slice(5)];
  for (const given of [Object.fromEntries(entries), new Map([...entries, [7, "a"], [null, "a"]]), Object.assign(Object.create(null), Object.fromEntries(entries))]) {
    const table = buildActionTable(given);
    assert.ok(table instanceof Map);
    assert.deepEqual(new Map([...table].sort()), new Map([...valid].sort()));
  }
  const given = new Map(valid);
  const table = buildActionTable(given);
  given.set("/late", "late");
  assert.equal(table.has("/late"), false, "a table of its own");
});

test("buildActionTable ignores the prototype and never throws", () => {
  assert.equal(buildActionTable(Object.create({ "/api/a": "a" })).size, 0);
  const odd = JSON.parse('{"__proto__":"a","constructor":"b","toString":"c","/api/a":"a"}');
  const table = buildActionTable(odd);
  assert.deepEqual([...table], [["/api/a", "a"]]);
  for (const key of ["__proto__", "constructor", "toString"]) assert.equal(table.get(key), undefined);
  assert.deepEqual([...buildActionTable({ "/api/a": "a", get "/api/b"() { throw new Error("x"); }, "/api/c": "c" })], [["/api/a", "a"], ["/api/c", "c"]]);
  for (const bad of [
    undefined, null, 1, "x", "/api/a", true, Symbol("x"), () => {}, [], [["/api/a", "a"]], {}, new Map(), ...hostileObjects(),
    Object.assign(new Map([["/api/a", "a"]]), { [Symbol.iterator]: boom }), new Map([["/api/a", undefined]]),
  ]) {
    const empty = buildActionTable(bad);
    assert.ok(empty instanceof Map);
    assert.equal(empty.size, 0);
  }
});

test("createActionEvent builds a plain event with exactly the contract keys, for every stage and reader", () => {
  assert.equal(ACTION_EVENTS.length, 32);
  for (const want of ACTION_EVENTS) {
    const { schema: _, ...input } = want;
    const unset = Object.fromEntries(Object.entries(input).map(([key, value]) => [key, value ?? undefined]));
    const omitted = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== null));
    // A finished event, its fields, and null, undefined or nothing for what does not apply.
    for (const given of [want, Object.freeze(reversed(want)), input, unset, omitted]) {
      const made = createActionEvent(given);
      assert.equal(JSON.stringify(made), JSON.stringify(want));
      assert.equal(Object.getPrototypeOf(made), Object.prototype);
      assert.deepEqual(Object.keys(made), ACTION_EVENT_KEYS);
      assert.notEqual(made, given);
      assert.deepEqual(validateActionEvent(made), { ok: true });
    }
  }
});

test("createActionEvent formats the time, normalizes the origin and drops everything else", () => {
  const ms = Date.UTC(2026, 11, 21, 17, 51, 16, 987);
  for (const ts of [ms, new Date(ms), "2026-12-21T17:51:16.987Z", "2026-12-21T12:51:16-05:00", TS]) assert.equal(createActionEvent(actionEvent({ ts })).ts, TS);
  for (const ts of [undefined, null, NaN, "nope", "2026-12-21T17:51:16", new Date(NaN), {}, Promise.resolve(TS)]) {
    const before = Date.now();
    assertNow(createActionEvent(actionEvent({ ts })).ts, before);
  }
  const { ts: _, ...timeless } = actionEvent();
  assertNow(createActionEvent(timeless).ts, Date.now() - 1000);

  for (const environment of [undefined, null, "", "production"]) assert.equal(createActionEvent(actionEvent({ environment })).environment, "production");
  for (const environment of ["test", "prod", "staging s3cr3t", 0, {}]) assert.equal(createActionEvent(actionEvent({ environment })).environment, "test");
  for (const adapter of schema.EVENT_ADAPTERS) assert.equal(createActionEvent(actionEvent({ adapter })).adapter, adapter);
  for (const adapter of [undefined, null, "AWS", "s3cr3t", {}]) assert.equal(createActionEvent(actionEvent({ adapter })).adapter, "custom");

  const extra = {
    endpoint: "/api/s3cr3t", url: "https://s3cr3t.example", headers: { cookie: "s3cr3t" }, params: { q: "s3cr3t" }, userId: "s3cr3t",
    email: "s3cr3t@x.example", lead: { name: "s3cr3t" }, extra: "s3cr3t", metrics: metrics(), agent: agentIn(),
  };
  for (const want of Object.values(STAGED)) {
    assert.equal(JSON.stringify(createActionEvent({ ...want, ...extra })), JSON.stringify(want));
    for (const key of ["schema", ...Object.keys(extra)]) assert.deepEqual(createActionEvent(withThrowing({ ...want }, key)), want, `${key} is not read`);
  }
});

/** Overrides of each stage that no action event can have, with the code for each. */
const BAD_ACTIONS = [
  ...Object.keys(STAGED).flatMap(stage => [
    ...["", "/a?token=s3cr3t", "https://x.example/", "/a/../b", "a:b", null, undefined, 7].map(page => [stage, { page }, "invalid_page"]),
    ...["", "CheckStock", "/api/stock", "check stock", "1check", `a${"b".repeat(64)}`, null, undefined, 7, ["check"]]
      .map(action => [stage, { action }, "invalid_action"]),
    ...["GPTBot", "claude-user", "", 0, false, undefined, "Mozilla/5.0 (compatible; Claude-User/1.0)", ["Claude-User"]]
      .map(reader => [stage, { reader }, "invalid_reader"]),
  ]),
  ...["", "Exposure", "view", null, undefined, 7, ["exposure"], "toString"].map(stage => ["exposure", { stage }, "invalid_stage"]),
  ...[undefined, null, "", "HTML", "text/html", "json", 1, ["html"]].map(format => ["exposure", { format }, "invalid_format"]),
  ...["invocation", "outcome", "conversion"].flatMap(stage =>
    ["html", "markdown", "", false, 0, 1, undefined].map(format => [stage, { format }, "invalid_format"])),
  ...[undefined, null, "", "ok", "Success", "timeout", 1, ["success"]].map(outcome => ["outcome", { outcome }, "invalid_outcome"]),
  ...["exposure", "invocation", "conversion"].flatMap(stage =>
    [...ACTION_EVENT_OUTCOMES, "", 0, false, undefined].map(outcome => [stage, { outcome }, "invalid_outcome"])),
];

test("createActionEvent returns null for anything that is not a whole action event, and never throws", () => {
  for (const input of [null, undefined, "x", 1, true, () => {}, [], {}, new Map(), ...hostileObjects()]) assert.equal(createActionEvent(input), null);
  for (const [stage, bad] of BAD_ACTIONS) {
    const [[key, value]] = Object.entries(bad);
    // Unset is null here, which is right wherever a finished event has null.
    const want = value === undefined && STAGED[stage][key] === null ? STAGED[stage]
      : value === undefined && key === "reader" ? { ...STAGED[stage], reader: null } : null;
    assert.deepEqual(createActionEvent({ ...STAGED[stage], ...bad }), want, `${stage} ${key} ${JSON.stringify(value)}`);
  }
  for (const key of ["page", "action", "stage"]) {
    const { [key]: _, ...missing } = actionEvent();
    assert.equal(createActionEvent(missing), null, key);
  }
  for (const base of Object.values(STAGED)) {
    for (const key of ACTION_EVENT_KEYS.slice(1)) assert.equal(createActionEvent(withThrowing({ ...base }, key)), null, `${base.stage} ${key}`);
  }
});

test("validateActionEvent accepts every valid combination", () => {
  for (const e of [
    ...ACTION_EVENTS,
    ...schema.EVENT_ENVIRONMENTS.flatMap(environment => schema.EVENT_ADAPTERS.map(adapter => actionEvent({ environment, adapter }))),
    ...["/", "/guides/migration", "pricing-page", "Plans_v2.1", "/a.b/c-d_e"].map(p => actionEvent({ page: p })),
    ...["a", "get_quote", `a${"b".repeat(63)}`].map(action => actionEvent({ action })),
  ]) {
    for (const given of [e, Object.freeze(reversed(e))]) {
      assert.deepEqual(validateActionEvent(given), { ok: true }, JSON.stringify(e));
      assert.deepEqual(validateAnalyticsEvent(given), { ok: true });
    }
  }
});

test("validateActionEvent rejects everything else with a fixed reason", () => {
  class Custom {}
  const { outcome: _, ...missing } = actionEvent();
  const cases = [
    ...[null, undefined, "x", 1, true, [], new Map(), Object.create(null), Object.assign(Object.create(null), actionEvent()),
      Object.assign(new Custom(), actionEvent()), Object.assign(Object.create({}), actionEvent()),
      new Proxy({}, { getPrototypeOf: boom }), new Proxy({}, { ownKeys: boom }),
      ...ACTION_EVENT_KEYS.map(key => withThrowing(actionEvent(), key))].map(value => [value, "not_plain_object"]),
    ...ACTION_EVENT_KEYS.map(key => [Object.fromEntries(Object.entries(actionEvent()).filter(([k]) => k !== key)), "invalid_keys"]),
    ...ACTION_EVENT_KEYS.map(key => [Object.defineProperty(actionEvent(), key, { enumerable: false }), "invalid_keys"]),
    [{}, "invalid_keys"], [actionEvent({ extra: 1 }), "invalid_keys"], [{ ...missing, endpoint: "/api/stock" }, "invalid_keys"],
    [actionEvent({ metrics: metrics() }), "invalid_keys"], [actionEvent({ metrics: null }), "invalid_keys"], [actionEvent({ agent: agentIn() }), "invalid_keys"],
    [{ ...actionEvent(), [Symbol("x")]: 1 }, "invalid_keys"], [Object.defineProperty(actionEvent(), "hidden", { value: 1 }), "invalid_keys"],
    ...["marque.action.v2", "marque.response.v1", "marque.agent_observation.v1", "", null, undefined].map(value => [actionEvent({ schema: value }), "invalid_schema"]),
    ...["2026-12-21T17:51:16.000Z", "2026-02-30T00:00:00Z", "2026-12-21", `${TS}\n`, Date.parse(TS), new Date(TS), null].map(ts => [actionEvent({ ts }), "invalid_ts"]),
    ...["prod", "", null, undefined].map(environment => [actionEvent({ environment }), "invalid_environment"]),
    ...["fly", "AWS", "", null, undefined].map(adapter => [actionEvent({ adapter }), "invalid_adapter"]),
    ...BAD_ACTIONS.map(([stage, bad, reason]) => [{ ...STAGED[stage], ...bad }, reason]),
  ];
  for (const [value, reason] of cases) {
    const label = `${reason} ${cases.findIndex(([v]) => v === value)}`;
    assert.deepEqual(validateActionEvent(value), { ok: false, reason }, label);
    assert.equal(validateAnalyticsEvent(value).ok, false, label);
    for (const read of [canonicalizeActionEvent, serializeActionEvent, canonicalizeAnalyticsEvent, serializeAnalyticsEvent]) assert.equal(read(value), null, label);
  }
  for (const bad of hostileObjects()) assert.equal(validateActionEvent(bad).ok, false);
  assert.deepEqual(new Set(cases.map(([, reason]) => reason)), new Set([
    "not_plain_object", "invalid_keys", "invalid_schema", "invalid_ts", "invalid_environment", "invalid_adapter", "invalid_page", "invalid_action",
    "invalid_stage", "invalid_reader", "invalid_format", "invalid_outcome",
  ]));
});

test("validateActionEvent reads each field once, so no getter can answer its checks differently", () => {
  for (const base of ACTION_EVENTS) {
    const reads = Object.fromEntries(ACTION_EVENT_KEYS.map(key => [key, 0]));
    const counted = Object.defineProperties({}, Object.fromEntries(ACTION_EVENT_KEYS.map(key =>
      [key, { enumerable: true, get() { reads[key] += 1; return base[key]; } }])));
    assert.deepEqual(validateActionEvent(counted), { ok: true });
    assert.deepEqual(Object.values(reads), ACTION_EVENT_KEYS.map(() => 1));
  }
  // The first answer decides, and a second one that would fit the other fields does not help.
  for (const [base, key, first, second, reason] of [
    [STAGED.exposure, "stage", "invocation", "exposure", "invalid_format"],
    [STAGED.outcome, "stage", "conversion", "outcome", "invalid_outcome"],
    [STAGED.exposure, "format", "HTML", "html", "invalid_format"],
    [STAGED.invocation, "format", "html", null, "invalid_format"],
    [STAGED.outcome, "outcome", "s3cr3t", "success", "invalid_outcome"],
    [STAGED.conversion, "outcome", "success", null, "invalid_outcome"],
  ]) {
    assert.deepEqual(validateActionEvent(shiftingKey({ ...base }, key, first, () => second, 1)), { ok: false, reason }, `${key} ${first}`);
    // Valid at first, then not: the copy is checked again and refused.
    const turned = () => shiftingKey({ ...base }, key, second, () => first, 1);
    assert.deepEqual(validateActionEvent(turned()), { ok: true });
    assert.equal(canonicalizeActionEvent(turned()), null);
    assert.equal(serializeActionEvent(turned()), null);
  }
});

// --- Action serialization and the three schemas --------------------------------

test("action events round-trip, in canonical order whatever order they came in", () => {
  for (const e of ACTION_EVENTS) {
    const line = JSON.stringify(e);
    const shuffled = Object.freeze(reversed(e));
    assert.notEqual(JSON.stringify(shuffled), line);
    for (const given of [e, shuffled]) {
      for (const canonicalize of [canonicalizeActionEvent, canonicalizeAnalyticsEvent]) {
        const copy = canonicalize(given);
        assert.deepEqual(Object.keys(copy), ACTION_EVENT_KEYS);
        assert.equal(JSON.stringify(copy), line);
        assert.notEqual(copy, given);
        assert.equal(Object.isFrozen(copy), false);
      }
      for (const serialize of [serializeActionEvent, serializeAnalyticsEvent]) assert.equal(serialize(given), line);
      for (const parse of [parseActionEventLine, parseAnalyticsEventLine]) {
        assert.deepEqual(parse(JSON.stringify(given)), e);
        assert.deepEqual(parse(`${line}\n`), e);
      }
    }
    assert.ok(!line.includes("\n"));
  }
});

test("a line that is not one valid action event is null", () => {
  const line = serializeActionEvent(actionEvent());
  for (const bad of [
    "", "{", "null", "[]", "7", '"x"', "{}", '{"__proto__":{}}', line.replace("{", '{"__proto__":{},'), line.replace("{", '{"__proto__":{"stage":"outcome"},'),
    `[${line}]`, `${line}${line}`, line.slice(0, -1), line.replace("}", ',"endpoint":"/api/stock"}'), line.replace("marque.action.v1", "marque.action.v2"),
    ...BAD_ACTIONS.map(([stage, overrides]) => JSON.stringify({ ...STAGED[stage], ...overrides })),
    undefined, null, 7, {}, actionEvent(), [line], new String(line),
  ]) {
    for (const parse of [parseActionEventLine, parseAnalyticsEventLine]) assert.equal(parse(bad), null, String(bad));
  }
});

test("a getter that changes or throws after validation never reaches a copy of an action event", () => {
  const CANARY = "s3cr3t";
  const readers = [
    [canonicalizeActionEvent, validateActionEvent], [canonicalizeAnalyticsEvent, validateAnalyticsEvent],
    [e => { const line = serializeActionEvent(e); return line && parseActionEventLine(line); }, validateActionEvent],
    [e => { const line = serializeAnalyticsEvent(e); return line && parseAnalyticsEventLine(line); }, validateAnalyticsEvent],
  ];
  const later = [() => `https://${CANARY}.example`, () => ({ toJSON: () => CANARY }), () => { throw new Error(CANARY); }];
  let [caught, copied] = [0, 0];
  for (const base of Object.values(STAGED)) {
    for (const key of ["schema", "page", "action", "stage", "reader", "format", "outcome"]) {
      for (const then of later) {
        for (let reads = 0; reads < 10; reads += 1) {
          for (const [read, validate] of readers) {
            const copy = read(shiftingKey({ ...base }, key, base[key], then, reads));
            if (copy === null) caught += 1;
            else {
              copied += 1;
              assert.deepEqual(copy, base);
              assert.deepEqual(validate(copy), { ok: true });
            }
          }
          for (const serialize of [serializeActionEvent, serializeAnalyticsEvent]) {
            const line = serialize(shiftingKey({ ...base }, key, base[key], then, reads));
            assert.ok(line === null || line === JSON.stringify(base), `${key} ${reads}`);
          }
        }
      }
    }
  }
  assert.ok(caught > 0 && copied > 0);
});

/** Valid events of each schema. */
const BY_SCHEMA = {
  "marque.response.v1": [
    ...Object.values(BASES), event({ metrics: metrics(MEASURED) }), event({ metrics: metrics(MEASURED), agent: agentIn(), format: "markdown" }),
  ],
  "marque.agent_observation.v1": [...Object.values(OBSERVED), observation({ metrics: metrics(MEASURED) })],
  "marque.action.v1": ACTION_EVENTS,
};

test("the shared functions take events of all three schemas", () => {
  for (const [name, events] of Object.entries(BY_SCHEMA)) {
    for (const e of events) {
      const line = JSON.stringify(e);
      for (const given of [e, Object.freeze(reversed(e))]) {
        assert.deepEqual(validateAnalyticsEvent(given), { ok: true }, line);
        assert.equal(JSON.stringify(canonicalizeAnalyticsEvent(given)), line);
        assert.equal(serializeAnalyticsEvent(given), line);
        assert.deepEqual(parseAnalyticsEventLine(JSON.stringify(given)), e);
      }
      // A schema that changes or throws between reads selects nothing that the event is not.
      for (const other of [...Object.keys(BY_SCHEMA), "marque.action.v2", undefined].filter(value => value !== name)) {
        for (const then of [() => other, boom]) {
          for (let reads = 0; reads < 10; reads += 1) {
            const shifty = () => shiftingKey({ ...e }, "schema", name, then, reads);
            const copy = canonicalizeAnalyticsEvent(shifty());
            assert.ok(copy === null || JSON.stringify(copy) === line);
            const written = serializeAnalyticsEvent(shifty());
            assert.ok(written === null || written === line);
            assert.equal(typeof validateAnalyticsEvent(shifty()).ok, "boolean");
          }
        }
        // The first answer names a schema whose keys the event does not have.
        if (Object.hasOwn(BY_SCHEMA, other)) {
          assert.equal(canonicalizeAnalyticsEvent(shiftingKey({ ...e }, "schema", other, () => name, 1)), null);
        }
      }
    }
  }
});

test("nothing that counts responses or agents takes an action event", () => {
  for (const e of ACTION_EVENTS) {
    assert.deepEqual(validateEvent(e), { ok: false, reason: "invalid_keys" });
    assert.deepEqual(validateAgentObservationEvent(e), { ok: false, reason: "invalid_keys" });
    for (const legacy of [
      canonicalizeEvent, serializeEvent, toAnalyticsEngineDataPoint, canonicalizeAgentObservationEvent, toAgentObservationAnalyticsEngineDataPoint,
      createEvent, createAgentObservationEvent,
    ]) assert.equal(legacy(e), null, legacy.name);
    assert.equal(parseEventLine(JSON.stringify(e)), null);
  }
  for (const name of ["marque.response.v1", "marque.agent_observation.v1"]) {
    for (const e of BY_SCHEMA[name]) {
      assert.deepEqual(validateActionEvent(e), { ok: false, reason: "invalid_keys" });
      for (const read of [canonicalizeActionEvent, serializeActionEvent, createActionEvent]) assert.equal(read(e), null, read.name);
      assert.equal(parseActionEventLine(JSON.stringify(e)), null);
    }
  }
});

test("an event under another event's schema, or an unknown one, is nobody's", () => {
  const names = Object.keys(BY_SCHEMA);
  for (const name of names) {
    for (const wrong of [...names, "marque.action.v2", "marque.action", "MARQUE.ACTION.V1", "", null, undefined, ["marque.action.v1"]].filter(value => value !== name)) {
      for (const e of BY_SCHEMA[name]) {
        const bad = { ...e, schema: wrong };
        const label = `${name} as ${String(wrong)}`;
        for (const validate of [validateEvent, validateAgentObservationEvent, validateActionEvent, validateAnalyticsEvent]) assert.equal(validate(bad).ok, false, label);
        for (const read of [
          canonicalizeEvent, canonicalizeAgentObservationEvent, canonicalizeActionEvent, canonicalizeAnalyticsEvent, serializeEvent, serializeActionEvent,
          serializeAnalyticsEvent, toAnalyticsEngineDataPoint, toAgentObservationAnalyticsEngineDataPoint,
        ]) assert.equal(read(bad), null, `${label} ${read.name}`);
        for (const parse of [parseEventLine, parseActionEventLine, parseAnalyticsEventLine]) assert.equal(parse(JSON.stringify(bad)), null, label);
      }
    }
  }
  assert.deepEqual(validateAnalyticsEvent(event({ schema: "marque.action.v1" })), { ok: false, reason: "invalid_keys" });
  assert.deepEqual(validateActionEvent(actionEvent({ schema: "marque.response.v1" })), { ok: false, reason: "invalid_schema" });
});

// --- Action events in sinks ----------------------------------------------------

test("the action sink passes on a canonical copy of each action event and nothing else", () => {
  for (const bad of [undefined, null, 1, "x", {}, []]) assert.equal(createActionEventSink(bad), null);
  const seen = [];
  const sink = createActionEventSink(e => { seen.push(e); });
  assert.equal(createCompositeSink([sink]), sink, "isolated already");
  for (const e of ACTION_EVENTS) {
    for (const given of [e, Object.freeze(reversed(e))]) {
      seen.length = 0;
      assert.equal(sink(given), undefined);
      assert.equal(seen.length, 1);
      assert.equal(JSON.stringify(seen[0]), JSON.stringify(e));
      assert.notEqual(seen[0], given);
    }
  }
  seen.length = 0;
  for (const other of [
    ...BY_SCHEMA["marque.response.v1"], ...BY_SCHEMA["marque.agent_observation.v1"], ...BAD_ACTIONS.map(([stage, bad]) => ({ ...STAGED[stage], ...bad })),
    actionEvent({ extra: 1 }), event({ schema: "marque.action.v1" }), null, undefined, "x", 7, [], {}, ...hostileObjects(),
    ...ACTION_EVENT_KEYS.map(key => withThrowing(actionEvent(), key)),
    shiftingKey(actionEvent(), "action", "check-stock", () => "https://s3cr3t.example", 1),
    shiftingKey(actionEvent(), "page", "/pricing", boom, 1),
  ]) assert.equal(sink(other), undefined);
  assert.deepEqual(seen, []);
});

test("no sink can change the action event the caller or a sibling sees", async () => {
  const seen = [];
  const mutate = e => { seen.push({ ...e }); e.action = "hacked"; e.extra = 1; delete e.stage; };
  const nested = createCompositeSink([mutate, createActionEventSink(mutate)]);
  for (const [sink, calls] of [
    [createCallbackSink(mutate), 1], [createActionEventSink(mutate), 1], ...singles(mutate).map(single => [single, 1]),
    [createCompositeSink([mutate, createCallbackSink(mutate), createActionEventSink(mutate), nested]), 5],
  ]) {
    seen.length = 0;
    const original = actionEvent();
    await sink(original);
    assert.deepEqual(seen, Array(calls).fill(actionEvent()));
    assert.deepEqual(original, actionEvent());
  }
});

const FAILURES = [
  boom, reject, async () => boom(),
  () => ({ then() { throw new Error("then boom"); } }),
  () => ({ then(_, no) { no(new Error("then rejects")); } }),
  () => ({ get then() { throw new Error("getter boom"); } }),
];
const WAITS = [undefined, null, boom, reject, () => {}, "not a function"];

test("sinks contain every failure with an action event and starve no sibling", () => withoutUnhandledRejections(async () => {
  for (const fail of FAILURES) {
    for (const waitUntil of WAITS) {
      const seen = [];
      const siblings = createCompositeSink([
        createActionEventSink(fail), fail, createActionEventSink(e => { seen.push(e); }), createJsonLineSink(line => { seen.push(JSON.parse(line)); }), async e => { seen.push(e); },
      ]);
      for (const sink of [createActionEventSink(fail), createCallbackSink(fail), createJsonLineSink(fail), siblings]) {
        assert.equal(dispatchToSink(sink, actionEvent(), waitUntil), undefined);
        const ret = sink(actionEvent(), { waitUntil });
        assert.ok(ret === undefined || ret instanceof Promise);
        assert.equal(await ret, undefined);
        sink(actionEvent(), null);
      }
      assert.deepEqual(seen, Array(9).fill(actionEvent()));
    }
  }
}));

test("the action sink hands waitUntil its pending work only", async () => {
  let release;
  let done = false;
  const gate = new Promise(resolve => { release = resolve; });
  const waited = [];
  const waitUntil = p => { waited.push(p); };
  const sink = createActionEventSink(async () => { await gate; done = true; throw new Error("late"); });
  const ret = sink(actionEvent(), { waitUntil });
  assert.deepEqual(waited, [ret]);
  assert.equal(await Promise.race([ret.then(() => "settled"), tick().then(() => "pending")]), "pending");
  release();
  assert.equal(await waited[0], undefined);
  assert.equal(done, true);
  createActionEventSink(() => 1)(actionEvent(), { waitUntil });
  createActionEventSink(boom)(actionEvent(), { waitUntil });
  sink(event(), { waitUntil });
  assert.equal(waited.length, 1, "synchronous work and dropped events leave nothing to wait for");
});

test("the JSON sink writes all three schemas, and Analytics Engine takes no action event", () => {
  const lines = [];
  const points = { response: [], observation: [] };
  const all = createCompositeSink([
    createJsonLineSink(line => { lines.push(line); }),
    createAnalyticsEngineSink({ writeDataPoint: p => { points.response.push(p); } }),
    createAgentObservationAnalyticsEngineSink({ writeDataPoint: p => { points.observation.push(p); } }),
  ]);
  for (const e of ACTION_EVENTS) all(e);
  assert.deepEqual(lines, ACTION_EVENTS.map(e => JSON.stringify(e)));
  assert.deepEqual(points, { response: [], observation: [] });

  lines.length = 0;
  for (const e of [
    event(), reversed(observation()), reversed(actionEvent()), event({ extra: 1 }), observation({ extra: 1 }), actionEvent({ extra: 1 }),
    actionEvent({ format: null }), event({ schema: "marque.action.v1" }), null, withThrowing(actionEvent(), "schema"),
  ]) all(e);
  assert.deepEqual(lines, [event(), observation(), actionEvent()].map(e => JSON.stringify(e)));
  assert.deepEqual(points, {
    response: [toAnalyticsEngineDataPoint(event())], observation: [toAgentObservationAnalyticsEngineDataPoint(observation())],
  });
});

// --- Action publisher ----------------------------------------------------------

const ACTION_IDS = { "/api/stock": "check-stock", "/api/quote": "get-quote" };

/** What a site passes to record each stage, without the page, the action and the reader. */
const STAGE_INPUTS = { exposure: { format: "html" }, invocation: {}, outcome: { outcome: "success" }, conversion: {} };
const RECORD = { exposure: "recordExposure", invocation: "recordInvocation", outcome: "recordOutcome", conversion: "recordConversion" };

function publishing(options = {}) {
  const events = [];
  const publisher = createActionPublisher({ adapter: "cloudflare", now: () => TS, onEvent: e => { events.push(e); }, ...options });
  return { events, publisher };
}

test("emitActionEvent sends a canonical event to any kind of sink", () => {
  const [seen, lines] = [[], []];
  const push = e => { seen.push(e); };
  const write = line => { lines.push(line); };
  for (const [sink, events, written] of [
    [push, 1, 0], [createCallbackSink(push), 1, 0], [createActionEventSink(push), 1, 0], [createJsonLineSink(write), 0, 1],
    [createCompositeSink([push, createActionEventSink(push), createJsonLineSink(write)]), 2, 1],
  ]) {
    for (const want of ACTION_EVENTS) {
      seen.length = lines.length = 0;
      const emitted = emitActionEvent(sink, { ...reversed(want), endpoint: "/api/s3cr3t" });
      assert.equal(JSON.stringify(emitted), JSON.stringify(want));
      assert.deepEqual(seen, Array(events).fill(want));
      assert.deepEqual(lines, Array(written).fill(JSON.stringify(want)));
    }
  }
  const mutate = e => { e.action = "hacked"; e.extra = 1; };
  for (const sink of [mutate, createCallbackSink(mutate), createActionEventSink(mutate), createCompositeSink([mutate, mutate])]) {
    assert.deepEqual(emitActionEvent(sink, actionEvent()), actionEvent());
  }
});

test("emitActionEvent does nothing without a sink or a valid input", () => {
  for (const sink of [undefined, null, 1, "x", {}, [], { sink() {} }]) {
    const { looks, object } = watched();
    assert.equal(emitActionEvent(sink, object, object), null);
    assert.deepEqual(looks, []);
  }
  let calls = 0;
  const count = () => { calls += 1; };
  for (const input of [
    undefined, null, "x", 1, [], {}, ...hostileObjects(), actionEvent({ action: "/api/stock" }), actionEvent({ page: "/a?b" }),
    actionEvent({ format: null }), actionEvent({ reader: "GPTBot" }), ...ACTION_EVENT_KEYS.slice(1).map(key => withThrowing(actionEvent(), key)),
  ]) {
    for (const sink of [count, createActionEventSink(count), createJsonLineSink(count)]) assert.equal(emitActionEvent(sink, input), null);
  }
  assert.equal(calls, 0);
});

test("emitActionEvent contains every failure and hands pending work to waitUntil", () => withoutUnhandledRejections(async () => {
  const optionsList = [undefined, null, "x", throwing("waitUntil"), ...hostileObjects(), ...WAITS.map(waitUntil => ({ waitUntil }))];
  for (const fail of FAILURES) {
    for (const sink of [fail, createCallbackSink(fail), createActionEventSink(fail), createJsonLineSink(fail), createCompositeSink([fail, fail])]) {
      for (const options of optionsList) assert.deepEqual(emitActionEvent(sink, actionEvent(), options), actionEvent());
    }
  }
  for (const sink of [reject, createActionEventSink(reject), createCompositeSink([reject, async () => {}])]) {
    const waited = [];
    emitActionEvent(sink, actionEvent(), { waitUntil: p => { waited.push(p); } });
    assert.equal(waited.length, 1);
    assert.equal(await waited[0], undefined);
    emitActionEvent(() => 1, actionEvent(), { waitUntil: p => { waited.push(p); } });
    emitActionEvent(sink, {}, { waitUntil: p => { waited.push(p); } });
    assert.equal(waited.length, 1);
  }
}));

test("the action publisher is off without a sink, or with an allowlist that allows nothing, and then looks at nothing", () => {
  let calls = 0;
  const onEvent = () => { calls += 1; };
  for (const options of [
    undefined, null, 1, "x", true, () => {}, [], {}, ...hostileObjects(), { actionIds: ACTION_IDS, paths: PATHS },
    { sink: 1, sinks: [null, "x"], onEvent: {}, jsonLog: false }, { jsonLog: "true" }, { sinks: onEvent }, { analyticsEngine: { writeDataPoint: onEvent } },
    withThrowing({}, "onEvent"),
    ...[[], "", ["/bad*", "/a?b", "docs", 7], null, {}, 7].map(paths => ({ onEvent, paths })),
    ...[{}, new Map(), { "/api?q=1": "a" }, { "/api/a": "/api/a" }, { "/api/a": "CheckStock" }, null, [], "x", ...hostileObjects()]
      .map(actionIds => ({ onEvent, actionIds })),
    { onEvent, paths: PATHS, actionIds: {} }, { onEvent, paths: [], actionIds: ACTION_IDS },
    // An allowlist that cannot be read allows nothing, rather than everything.
    withThrowing({ onEvent }, "paths"), withThrowing({ onEvent }, "actionIds"), withThrowing({ onEvent, paths: PATHS }, "actionIds"),
    withThrowing({ onEvent, actionIds: ACTION_IDS }, "paths"),
  ]) {
    const publisher = createActionPublisher(options);
    assert.equal(publisher.enabled, false);
    const { looks, object } = watched();
    for (const name of ["build", "emit", ...Object.values(RECORD)]) assert.equal(publisher[name](object, object), null, name);
    assert.equal(publisher.createDeliveryCallback(object), undefined);
    assert.deepEqual(looks, []);
    for (const [stage, input] of Object.entries(STAGE_INPUTS)) {
      assert.equal(publisher.emit({ page: "/pricing", action: "check-stock", stage, ...input }), null);
    }
  }
  assert.equal(calls, 0);
});

test("without allowlists the publisher takes any safe page and action, and never an endpoint", () => {
  const { publisher, events } = publishing({ pageAliases: { "/pricing": "unused" } });
  assert.deepEqual([publisher.enabled, publisher.adapter, publisher.environment, publisher.pageTable.size, publisher.actionTable.size], [true, "cloudflare", "production", 0, 0]);
  const input = { page: "/pricing", action: "check-stock", stage: "invocation" };
  for (const p of ["/pricing", "/anything/else", "pricing-page"]) assert.equal(publisher.emit({ ...input, page: p }).page, p);
  for (const action of ["a", "never_configured"]) assert.equal(publisher.emit({ ...input, action }).action, action);
  assert.equal(events.length, 5);
  for (const bad of [
    ...["/a?b=1", "https://x.example/", "", null, undefined, 7, ["/pricing"]].map(p => ({ page: p })),
    ...["/api/stock", "CheckStock", "", null, undefined, 7].map(action => ({ action })),
    ...["/api/stock", "check-stock", "", 7, {}].flatMap(endpoint => [{ endpoint }, { endpoint, action: undefined }, { endpoint, action: null }]),
  ]) assert.equal(publisher.emit({ ...input, ...bad }), null, JSON.stringify(bad));
  assert.equal(events.length, 5);
  for (const unset of [null, undefined]) assert.equal(publisher.build({ ...input, endpoint: unset }).action, "check-stock");
  assert.equal(publisher.resolveActionId("/api/stock"), null);
  const odd = createActionPublisher({ onEvent() {}, adapter: "s3cr3t", environment: "s3cr3t" });
  assert.deepEqual([odd.adapter, odd.environment], ["custom", "test"]);
  assert.deepEqual([odd.build(input).adapter, odd.build({ ...input, adapter: "aws", environment: "production" }).environment], ["custom", "test"], "never the input's");
});

test("with paths, only enrolled pages are recorded, under their aliases", () => {
  const input = { action: "check-stock", stage: "conversion" };
  for (const pageAliases of [{ "/pricing": "plans" }, new Map([["/pricing", "plans"]])]) {
    for (const paths of [PATHS, PATHS.join(",")]) {
      const { publisher, events } = publishing({ paths, pageAliases });
      assert.deepEqual([...publisher.pageTable], [["/pricing", "plans"], ["/guides/migration", "/guides/migration"]]);
      for (const [given, want] of [["/pricing", "plans"], ["plans", "plans"], ["/guides/migration", "/guides/migration"]]) {
        assert.equal(publisher.emit({ ...input, page: given }).page, want);
      }
      for (const bad of ["/careers", "careers", "/pricing/", "/pricing?a=1", "https://aster.example/pricing", "pricing", "/plans", "", "__proto__", "constructor", null, undefined, 7, ["/pricing"]]) {
        assert.equal(publisher.emit({ ...input, page: bad }), null, String(bad));
      }
      assert.equal(events.length, 3);
    }
  }
  assert.equal(publishing({ paths: PATHS, pageAliases: { "/pricing": "https://x.example" } }).publisher.build({ ...input, page: "/pricing" }).page, "/pricing");
  assert.equal(createActionPublisher(withThrowing({ paths: PATHS, onEvent() {} }, "pageAliases")).build({ ...input, page: "/pricing" }).page, "/pricing");
});

test("with actionIds, only configured endpoints and aliases are recorded, by alias", () => {
  const input = { page: "/pricing", stage: "invocation" };
  for (const actionIds of [ACTION_IDS, new Map(Object.entries(ACTION_IDS)), { ...ACTION_IDS, "/api/bad": "/api/bad", "/api?q": "a" }]) {
    const { publisher, events } = publishing({ actionIds });
    assert.deepEqual([...publisher.actionTable], Object.entries(ACTION_IDS));
    for (const [endpoint, action] of Object.entries(ACTION_IDS)) {
      const { resolveActionId } = publisher;
      assert.equal(resolveActionId(endpoint), action);
      for (const given of [{ endpoint }, { action }, { endpoint, action }, { endpoint, action: null }, { endpoint: null, action }]) {
        assert.equal(JSON.stringify(publisher.emit({ ...input, ...given })), JSON.stringify({ ...STAGED.invocation, action, reader: null }));
      }
    }
    assert.equal(events.length, 10);
    const unknown = ["/api/other", "/api/bad", "/api/stock/", "/API/stock", "/api/stock?sku=1", "/api/stock#a", "https://aster.example/api/stock", "check-stock", "", "__proto__", "toString", 7, {}, ["/api/stock"]];
    for (const endpoint of [...unknown, null, undefined]) assert.equal(publisher.resolveActionId(endpoint), null, String(endpoint));
    for (const bad of [
      {}, ...unknown.flatMap(endpoint => [{ endpoint }, { endpoint, action: "check-stock" }]),
      ...["other", "/api/stock", "CheckStock", "", 7].flatMap(action => [{ action }, { action, endpoint: "/api/stock" }]),
      { endpoint: "/api/stock", action: "get-quote" }, { endpoint: "/api/quote", action: "check-stock" },
    ]) assert.equal(publisher.emit({ ...input, ...bad }), null, JSON.stringify(bad));
    assert.equal(events.length, 10);
  }
});

test("build makes the event without sending it, and each stage method sends its own stage", () => {
  const { publisher, events } = publishing({ paths: PATHS, actionIds: ACTION_IDS });
  for (const [stage, extra] of Object.entries(STAGE_INPUTS)) {
    const input = { page: "/pricing", endpoint: "/api/stock", reader: "Claude-User", ...extra };
    const { build, emit, [RECORD[stage]]: record } = publisher; // each works by itself
    const text = JSON.stringify(STAGED[stage]);
    events.length = 0;
    assert.equal(JSON.stringify(build({ ...input, stage })), text);
    assert.equal(build(input), null, "build has no stage of its own");
    assert.deepEqual(events, []);
    for (const send of [() => emit({ ...input, stage }), () => record(input), () => record({ ...input, stage }), () => record({ ...input, stage: undefined })]) {
      assert.equal(JSON.stringify(send()), text);
      assert.equal(JSON.stringify(events.pop()), text);
    }
    assert.equal(emit(input), null);
    for (const other of [...ACTION_EVENT_STAGES.filter(name => name !== stage), null, "", "s3cr3t"]) assert.equal(record({ ...input, stage: other }), null, `${stage} ${other}`);
    for (const bad of [undefined, null, "x", 7, () => {}, [], {}, ...hostileObjects(), ...["page", "endpoint", "action", "stage", "reader", "ts"].map(key => withThrowing({ ...input }, key))]) {
      for (const send of [record, emit, build]) assert.equal(send(bad), null);
    }
    assert.deepEqual(events, []);
  }
  const { recordExposure, recordOutcome, recordInvocation } = publisher;
  const input = { page: "/pricing", action: "check-stock" };
  for (const [send, bad] of [
    [recordExposure, {}], [recordExposure, { format: "text/html" }], [recordExposure, { format: "html", outcome: "success" }], [recordOutcome, {}],
    [recordOutcome, { outcome: "ok" }], [recordOutcome, { outcome: "error", format: "html" }], [recordInvocation, { format: "html" }], [recordInvocation, { reader: "GPTBot" }],
  ]) assert.equal(send({ ...input, ...bad }), null, JSON.stringify(bad));
  assert.deepEqual(events, []);
});

test("every sink option enables the publisher and receives the event", t => {
  const got = { sink: [], sinks: [], onEvent: [], jsonLog: [] };
  const push = name => e => { got[name].push(e); };
  const options = { sink: push("sink"), sinks: [push("sinks"), null], onEvent: push("onEvent"), jsonLog: push("jsonLog") };
  const input = { page: "/pricing", action: "check-stock", format: "html", reader: "Claude-User" };
  for (const [name, value] of Object.entries(options)) {
    const publisher = createActionPublisher({ [name]: value });
    assert.equal(publisher.enabled, true, name);
    assert.ok(publisher.recordExposure(input));
    assert.equal(got[name].length, 1, name);
    assert.equal(createActionPublisher(withThrowing({ [name]: value }, name === "sink" ? "onEvent" : "sink")).enabled, true, "an unreadable sink costs only itself");
    got[name].length = 0;
  }
  const emitted = createActionPublisher({ adapter: "cloudflare", now: () => TS, ...options }).recordExposure(input);
  assert.deepEqual(got, { sink: [actionEvent()], sinks: [actionEvent()], onEvent: [actionEvent()], jsonLog: [JSON.stringify(actionEvent())] });
  assert.deepEqual(emitted, actionEvent());

  const log = t.mock.method(console, "log", () => {});
  createActionPublisher({ adapter: "cloudflare", now: () => TS, jsonLog: true }).recordExposure(input);
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [[JSON.stringify(actionEvent())]]);
});

test("the publisher's clock is synchronous, contained and second to an explicit time", () => withoutUnhandledRejections(async () => {
  const input = { page: "/pricing", action: "check-stock" };
  const ms = Date.parse(TS);
  for (const now of [() => TS, () => ms + 987, () => new Date(ms)]) assert.equal(publishing({ now }).publisher.recordInvocation(input).ts, TS);
  const hostile = () => ({ then() { throw new Error("then"); } });
  for (const now of [undefined, null, TS, boom, reject, async () => TS, hostile, () => "s3cr3t", () => null]) {
    const { publisher, events } = publishing({ now });
    const before = Date.now();
    publisher.recordInvocation(input);
    assert.equal(events.length, 1);
    assertNow(events[0].ts, before);
    assert.equal(publisher.recordInvocation({ ...input, ts: TS }).ts, TS);
  }
  let asked = 0;
  const { publisher } = publishing({ now: () => { asked += 1; return 0; } });
  assert.equal(publisher.recordInvocation({ ...input, ts: "2026-12-21T12:51:16-05:00" }).ts, TS);
  assert.equal(asked, 0);
  assert.equal(publisher.recordInvocation(input).ts, "1970-01-01T00:00:00Z");
}));

test("publisher sinks fail alone, and none can change what the caller or another sees", () => withoutUnhandledRejections(async () => {
  const input = { page: "/pricing", action: "check-stock", reader: "Claude-User", format: "html" };
  const mutate = e => { e.action = "hacked"; e.extra = 1; };
  for (const bad of [mutate, ...FAILURES]) {
    for (const emitOptions of [undefined, null, throwing("waitUntil"), ...WAITS.map(waitUntil => ({ waitUntil }))]) {
      const lines = [];
      const { publisher, events } = publishing({ sink: bad, sinks: [bad, createActionEventSink(bad)], jsonLog: line => { lines.push(line); } });
      assert.deepEqual(publisher.recordExposure(input, emitOptions), actionEvent());
      assert.deepEqual(events, [actionEvent()]);
      assert.deepEqual(lines, [JSON.stringify(actionEvent())]);
      assert.deepEqual(createActionPublisher({ sink: bad, adapter: "cloudflare", now: () => TS }).recordExposure(input, emitOptions), actionEvent());
    }
  }
  const waited = [];
  const waitUntil = p => { waited.push(p); };
  const { publisher } = publishing({ sink: reject, sinks: [async () => {}] });
  publisher.recordExposure(input, { waitUntil });
  publisher.emit({ ...input, stage: "exposure" }, { waitUntil });
  assert.equal(waited.length, 2, "one promise for each event");
  assert.deepEqual(await Promise.all(waited), [undefined, undefined]);
  publisher.build({ ...input, stage: "exposure" }, { waitUntil });
  publisher.recordExposure({ ...input, page: null }, { waitUntil });
  publishing().publisher.recordExposure(input, { waitUntil });
  assert.equal(waited.length, 2);
}));

test("there is a delivery callback only when an exposure could be recorded", () => {
  const both = { paths: PATHS, pageAliases: { "/pricing": "plans" }, actionIds: ACTION_IDS };
  const { publisher } = publishing(both);
  for (const context of [
    undefined, null, 1, "x", "/pricing", [], {}, ...hostileObjects(), ...["page", "reader", "waitUntil"].map(key => withThrowing({ page: "/pricing" }, key)),
    ...["/careers", "/pricing?a=1", "https://aster.example/pricing", "", null, 7].map(p => ({ page: p, reader: "Claude-User" })),
    ...["GPTBot", "claude-user", "", 0, false, "Claude-User/1.0", ["Claude-User"]].map(reader => ({ page: "/pricing", reader })),
  ]) assert.equal(publisher.createDeliveryCallback(context), undefined);
  assert.equal(publishing({ paths: PATHS }).publisher.createDeliveryCallback({ page: "/pricing" }), undefined, "no alias for any endpoint");
  assert.equal(createActionPublisher(both).createDeliveryCallback({ page: "/pricing" }), undefined, "no sink");
  const open = publishing({ actionIds: ACTION_IDS }).publisher;
  assert.equal(open.createDeliveryCallback({ page: "/a?b" }), undefined);
  assert.equal(typeof open.createDeliveryCallback({ page: "/anything" }), "function");
});

test("the delivery callback records an exposure of each configured endpoint", () => withoutUnhandledRejections(async () => {
  const { publisher, events } = publishing({ paths: PATHS, pageAliases: { "/pricing": "plans" }, actionIds: ACTION_IDS });
  const { createDeliveryCallback } = publisher;
  for (const context of [...READER_FAMILIES, null].map(reader => ({ page: "/pricing", reader })).concat({ page: "plans" }, { page: "/pricing", reader: undefined })) {
    const deliver = createDeliveryCallback(context);
    for (const format of schema.EVENT_FORMATS) {
      for (const [endpoint, action] of Object.entries(ACTION_IDS)) {
        const want = actionEvent({ page: "plans", action, reader: context.reader ?? null, format });
        assert.deepEqual(deliver(Object.freeze({ endpoint, format })), want);
        assert.deepEqual(events.splice(0), [want]);
      }
    }
    for (const bad of [
      undefined, null, "x", 7, [], {}, ...hostileObjects(), throwing("endpoint"), withThrowing({ endpoint: "/api/stock" }, "format"), withThrowing({ format: "html" }, "endpoint"),
      ...["/api/other", "/api/stock?a=1", "https://aster.example/api/stock", "check-stock", "", null, 7].map(endpoint => ({ endpoint, format: "html" })),
      { action: "check-stock", format: "html" }, ...["HTML", "text/html", "", null, undefined].map(format => ({ endpoint: "/api/stock", format })),
    ]) assert.equal(deliver(bad), null);
    assert.deepEqual(events, []);
  }

  const waited = [];
  const waitUntil = p => { waited.push(p); };
  for (const sink of [reject, async () => {}]) {
    publishing({ actionIds: ACTION_IDS, sink }).publisher.createDeliveryCallback({ page: "/pricing", waitUntil })({ endpoint: "/api/stock", format: "html" });
  }
  assert.equal(waited.length, 2);
  assert.deepEqual(await Promise.all(waited), [undefined, undefined]);
  for (const sink of FAILURES) {
    for (const wait of WAITS) {
      const deliver = publishing({ actionIds: ACTION_IDS, sink }).publisher.createDeliveryCallback({ page: "/pricing", waitUntil: wait });
      assert.equal(deliver({ endpoint: "/api/stock", format: "markdown" }).format, "markdown");
    }
  }
}));

// --- Action exposures, end to end ----------------------------------------------

const declaredAction = (endpoint, title, value) => ({
  path: "/pricing", title, endpoint, fields: [{ name: "sku", label: "Product", type: "select", required: true, options: [{ value, label: "Desk" }] }],
});
const DECLARED = [declaredAction("/api/stock", "Check stock", "desk"), declaredAction("/api/unmapped", "Compare plans", "chair")];
/** The page's own form for the first of them. */
const OWN_FORM = '<form action="/api/stock"><label>Product <select name="sku" required><option value="desk">Desk</option></select></label><button>Check stock</button></form>';
const BLOATED = html.replace("</style>", `${".card{margin:0;padding:24px}".repeat(200)}</style>`);
const actionIds = { "/api/stock": "check-stock", "/api/never-declared": "never-declared" };

/** Serve through optimize() with declared actions, recording what became of them when `publisher` is given. */
async function serveActions({ publisher, context, body = BLOATED, status, headers, accept = "text/html", path, options } = {}) {
  const req = request({ path, headers: { Accept: accept } });
  const origin = page({ status, body, headers });
  let applied = 0;
  const onActionDelivery = publisher?.createDeliveryCallback({ page: "/pricing", reader: analytics.readerFamily(req.headers.get("user-agent")), ...context });
  const res = await optimize(req, origin, PATHS, {
    actions: DECLARED, url: "https://aster.example/pricing", markdown: true, onActions: a => { applied = a.applied; }, onActionDelivery, ...options,
  });
  return { applied, untouched: res === origin, status: res.status, headers: [...res.headers], text: await res.text() };
}

test("end to end: an exposure for each mapped action that was served, in the format served", async () => {
  for (const [accept, type, format] of [["text/html", "text/html", "html"], ["text/markdown", "text/markdown", "markdown"]]) {
    const { publisher, events } = publishing({ paths: PATHS, actionIds });
    const served = await serveActions({ publisher, accept });
    assert.equal(served.applied, 2, "the unmapped action was served too");
    for (const { endpoint } of DECLARED) assert.ok(served.text.includes(endpoint), endpoint);
    assert.ok(new Headers(served.headers).get("content-type").startsWith(type));
    assert.deepEqual(events, [actionEvent({ format })]);
    assert.deepEqual(validateActionEvent(events[0]), { ok: true });
    assert.deepEqual(served, await serveActions({ accept }), "observing changes nothing");
  }
});

test("end to end: no exposure of an action that was not added or not served", async () => {
  for (const accept of ["text/html", "text/markdown"]) {
    for (const [spec, applied] of [
      [{ body: BLOATED.replace("</main>", `${OWN_FORM}</main>`) }, 1], // the page has the mapped one already
      [{ options: { actions: DECLARED.slice(1) } }, 1], // only the unmapped one is declared
      [{ options: { actions: undefined } }, 0], [{ options: { actions: DECLARED.map(a => ({ ...a, path: "/guides/migration" })) } }, 0],
      [{ options: { url: undefined } }, 0], [{ path: "/pricing?a=1" }, 0], [{ status: 500 }, 0],
      [{ headers: { "Set-Cookie": "a=b" } }, 0], [{ headers: { "Cache-Control": "private" } }, 0], [{ headers: { "Content-Type": "application/json" } }, 0],
      [{ options: { maxBytes: 100 } }, 0], [{ body: "" }, 0],
    ]) {
      const { publisher, events } = publishing({ paths: PATHS, actionIds });
      const served = await serveActions({ publisher, accept, ...spec });
      const label = `${accept} ${JSON.stringify(spec).slice(0, 80)}`;
      assert.equal(served.applied, applied, label);
      assert.deepEqual(events, [], label);
    }
  }
  const { publisher, events } = publishing({ paths: PATHS, actionIds });
  assert.equal((await serveActions({ publisher, body: `<!doctype html><title>Pricing</title>${facts}` })).untouched, true);
  assert.equal((await serveActions({ publisher, context: { page: "/careers" } })).applied, 2, "served, but the page is not enrolled");
  assert.deepEqual(events, []);
});

test("end to end: no sink failure changes the response, and pending work goes to waitUntil", () => withoutUnhandledRejections(async () => {
  for (const accept of ["text/html", "text/markdown"]) {
    const want = await serveActions({ accept });
    assert.equal(want.untouched, false);
    for (const sink of FAILURES) {
      for (const waitUntil of WAITS) {
        const { publisher, events } = publishing({ actionIds, sink });
        assert.deepEqual(await serveActions({ publisher, accept, context: { waitUntil } }), want);
        assert.equal(events.length, 1);
      }
    }
    const waited = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { publisher } = publishing({ actionIds, sink: () => gate });
    assert.deepEqual(await serveActions({ publisher, accept, context: { waitUntil: p => { waited.push(p); } } }), want, "served before the sink is done");
    assert.equal(waited.length, 1);
    release();
    assert.equal(await waited[0], undefined);
  }
}));

test("the publisher and the collector leave each other alone", async () => {
  const run = async withPublisher => {
    const lines = [];
    const { collector, events } = setup({ observeAgents: true, jsonLog: line => { lines.push(line); } });
    const { publisher, events: actions } = publishing({ actionIds });
    const tracker = collector.startRequest(request());
    const onActionDelivery = withPublisher ? publisher.createDeliveryCallback(tracker) : undefined;
    const options = { actions: DECLARED, url: "https://aster.example/pricing", onDecision: tracker.observeDecision, onActionDelivery };
    tracker.recordResponse(await optimize(request(), page({ body: BLOATED }), PATHS, options));
    collector.startRequest(request({ agent: "GPTBot/1.1" })).recordBypassResponse(page(), request({ agent: "GPTBot/1.1" }), PATHS);
    return { events, lines, actions };
  };
  const [alone, together] = [await run(false), await run(true)];
  assert.deepEqual(together.events, alone.events);
  assert.deepEqual(together.lines, alone.lines);
  assert.deepEqual(together.events.map(e => e.schema), ["marque.response.v1", "marque.agent_observation.v1"]);
  assert.deepEqual([alone.actions, together.actions], [[], [actionEvent()]], "a tracker names the page and the reader");
});

/** The page each collector and publisher method records for `given`, by name. A page ID that is no path has no response. */
function recordedPages({ paths, pageAliases }, given, format) {
  const { publisher, events: actions } = publishing({ paths, pageAliases, actionIds: { "/api/stock": "check_stock" } });
  const input = { page: given, endpoint: "/api/stock", reader: "Claude-User", format };
  const sent = {
    emit: () => publisher.emit({ ...input, stage: "exposure" }),
    recordExposure: () => publisher.recordExposure(input),
    createDeliveryCallback: () => publisher.createDeliveryCallback({ page: given, reader: "Claude-User" })({ endpoint: "/api/stock", format }),
  };
  const pages = { build: publisher.build({ ...input, stage: "exposure" }).page };
  for (const [name, send] of Object.entries(sent)) {
    const returned = send();
    assert.deepEqual(actions.splice(0), [returned], name);
    assert.deepEqual(returned, actionEvent({ page: returned.page, action: "check_stock", format }), name);
    pages[name] = returned.page;
  }
  if (paths.includes(given)) {
    const { collector, events } = setup({ paths, pageAliases });
    collector.startRequest(request({ path: given })).recordResponse(page(), { rewritten: true });
    assert.deepEqual(events.map(e => e.schema), ["marque.response.v1"]);
    pages.collector = events[0].page;
  }
  return pages;
}

const CHAINED = { paths: ["/pricing", "/plans"], pageAliases: { "/pricing": "/plans", "/plans": "plans-page" } };
const CYCLIC = { paths: ["/a", "/b"], pageAliases: { "/a": "/b", "/b": "/a" } };

// --- Exposure recorder, for adapters -------------------------------------------

function recording(options = {}) {
  const events = [];
  const recorder = createActionExposureRecorder({
    adapter: "cloudflare", environment: "production", now: () => TS, paths: PATHS, actionIds: ACTION_IDS, onEvent: e => { events.push(e); }, ...options,
  });
  return { events, recorder };
}
const STOCK = { endpoint: "/api/stock", format: "html" };
const QUOTE = { endpoint: "/api/quote", format: "html" };

test("the exposure recorder is null when nothing could be recorded, and never throws", () => {
  for (const options of [
    undefined, null, "x", {}, { paths: PATHS, actionIds: ACTION_IDS }, { paths: PATHS, onEvent() {} }, { actionIds: ACTION_IDS, onEvent() {} },
  ]) assert.equal(createActionExposureRecorder(options), null);
  for (const options of [
    { onEvent: undefined }, { actionIds: undefined }, { actionIds: null }, { actionIds: {} }, { actionIds: { "/api/stock": "Not An Alias", "https://x.example/a": "a" } },
    { paths: undefined }, { paths: [] }, { paths: ["pricing"] },
    // A dataset with fixed columns takes no action events.
    { onEvent: undefined, analyticsEngine: { writeDataPoint() {} } }, { onEvent: undefined, agentAnalyticsEngine: { writeDataPoint() {} } },
  ]) assert.equal(recording(options).recorder, null, JSON.stringify(options));
  for (const key of ["paths", "actionIds"]) {
    assert.equal(createActionExposureRecorder(withThrowing({ paths: PATHS, actionIds: ACTION_IDS, onEvent() {} }, key)), null, key);
  }
  for (const options of [{ onEvent: undefined, jsonLog() {} }, { onEvent: undefined, sink() {} }, { onEvent: undefined, sinks: [() => {}] }, { actionIds: new Map(Object.entries(ACTION_IDS)) }]) {
    assert.notEqual(recording(options).recorder, null);
  }
});

test("record() emits one exposure per mapped endpoint, with the format served and the time of the response event", () => {
  const { events, recorder } = recording();
  const returned = recorder.record(request(), [STOCK, { ...STOCK }, { endpoint: "/api/unmapped", format: "html" }, QUOTE], { event: { ts: "2026-01-02T03:04:05Z" } });
  assert.deepEqual(events, returned);
  assert.deepEqual(events, ["check-stock", "get-quote"].map(action => actionEvent({ action, format: "html", ts: "2026-01-02T03:04:05Z" })));
  for (const e of events) assert.deepEqual(validateActionEvent(e), { ok: true });

  // Without a response event, all still share one time.
  let calls = 0;
  const ticking = recording({ now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, calls++)) });
  ticking.recorder.record(request(), [STOCK, QUOTE]);
  assert.deepEqual(ticking.events.map(e => e.ts), ["2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"]);

  // No page can have more than eight.
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`/api/n${i}`, `n${i}`]));
  assert.equal(recording({ actionIds: many }).recorder.record(request(), Object.keys(many).map(endpoint => ({ endpoint, format: "html" }))).length, 8);
});

test("record() goes by the enrolled page and its alias, and by the reader or none", () => {
  const { events, recorder } = recording({ pageAliases: { "/pricing": "/plans" } });
  recorder.record(request(), [STOCK]);
  recorder.record(request({ path: "/api/marque/pricing" }), [STOCK], { path: "/pricing" });
  recorder.record(request({ agent: "CustomAgent/1.0" }), [STOCK]);
  recorder.record(request({ agent: null }), [STOCK]);
  assert.deepEqual(events.map(e => [e.page, e.reader]), [["/plans", "Claude-User"], ["/plans", "Claude-User"], ["/plans", null], ["/plans", null]]);
  for (const path of ["/plans", "/careers", "/pricing/"]) assert.deepEqual(recorder.record(request({ path }), [STOCK]), [], path);
  assert.equal(events.length, 4);
});

test("record() leaves out an internal subrequest, unless its tracker already counted it", () => {
  const internal = request({ headers: { "x-marque-bypass": "1" } });
  const own = request({ headers: { "x-own": "1" } });
  const { recorder } = recording({ isInternalSubrequest: r => r.headers.has("x-own") });
  for (const r of [internal, own]) {
    assert.deepEqual(recorder.record(r, [STOCK]), []);
    assert.deepEqual(recorder.record(r, [STOCK], { event: null }), []);
    assert.equal(recorder.record(r, [STOCK], { event: { ts: TS } }).length, 1);
  }
  assert.equal(recording({ isInternalSubrequest: boom }).recorder.record(request(), [STOCK]).length, 1, "a broken check says nothing");
});

test("record() contains every failure and hands pending work to waitUntil", () => withoutUnhandledRejections(async () => {
  const { recorder, events } = recording();
  for (const bad of [undefined, null, 7, {}, [null, undefined, "x", {}, throwing("endpoint")], [{ endpoint: "/api/stock", format: "pdf" }]]) {
    assert.deepEqual(recorder.record(request(), bad), []);
  }
  for (const bad of [undefined, null, {}, { url: "not a url" }, throwing("url")]) assert.deepEqual(recorder.record(bad, [STOCK]), []);
  assert.deepEqual(events, []);
  for (const context of ["path", "event", "waitUntil"].map(key => withThrowing({ path: "/pricing" }, key))) {
    assert.doesNotThrow(() => recorder.record(request(), [STOCK], context));
  }
  for (const sink of FAILURES) for (const waitUntil of WAITS) assert.equal(recording({ sink }).recorder.record(request(), [STOCK], { waitUntil }).length, 1);

  const waited = [];
  recording({ onEvent: async () => { await tick(); } }).recorder.record(request(), [STOCK, QUOTE], { waitUntil: p => { waited.push(p); } });
  assert.equal(waited.length, 2);
  assert.deepEqual(await Promise.all(waited), [undefined, undefined]);
}));

test("an alias that is itself an enrolled path is resolved once, by the collector and every publisher method alike", () => {
  for (const [config, given, want] of [
    [CHAINED, "/pricing", "/plans"], [CHAINED, "/plans", "plans-page"], [CHAINED, "plans-page", "plans-page"],
    [CYCLIC, "/a", "/b"], [CYCLIC, "/b", "/a"],
  ]) {
    for (const format of schema.EVENT_FORMATS) {
      const expected = { build: want, emit: want, recordExposure: want, createDeliveryCallback: want };
      if (config.paths.includes(given)) expected.collector = want;
      assert.deepEqual(recordedPages(config, given, format), expected, `${given} ${format}`);
    }
  }
});

test("end to end: a response and its action exposures name the same page when aliases chain or cycle", async () => {
  for (const [config, path, want] of [
    [CHAINED, "/pricing", "/plans"], [CHAINED, "/plans", "plans-page"], [CYCLIC, "/a", "/b"], [CYCLIC, "/b", "/a"],
  ]) {
    for (const [accept, format] of [["text/html", "html"], ["text/markdown", "markdown"]]) {
      const { collector, events } = setup(config);
      const { publisher, events: actions } = publishing({ ...config, actionIds: { "/api/stock": "check_stock" } });
      const req = request({ path, headers: { Accept: accept } });
      const tracker = collector.startRequest(req);
      const res = await optimize(req, page({ body: BLOATED }), config.paths, {
        actions: [{ ...DECLARED[0], path }], url: req.url, markdown: true, onDecision: tracker.observeDecision,
        onActionDelivery: publisher.createDeliveryCallback({ page: path, reader: tracker.reader }),
      });
      tracker.recordResponse(res);
      assert.deepEqual([...events, ...actions].map(e => [e.schema, e.page]), [["marque.response.v1", want], ["marque.action.v1", want]], `${path} ${format}`);
      assert.deepEqual(actions, [actionEvent({ page: want, action: "check_stock", format })]);
    }
  }
});

test("no request, response, endpoint or error text reaches any action event", () => withoutUnhandledRejections(async () => {
  const CANARY = "c4n4ry";
  const out = { events: [], lines: [], returned: [] };
  const keep = e => { out.events.push(e); };
  const write = line => { out.lines.push(line); };
  const endpoint = `/api/${CANARY}/stock`;
  const url = `https://${CANARY}.example/pricing?q=${CANARY}`;
  const agent = `Claude-User/1.0 (${CANARY})`;
  const error = Object.assign(new Error(CANARY, { cause: new Error(CANARY) }), { name: CANARY, code: CANARY });
  const junk = {
    adapter: `adapter-${CANARY}`, environment: `env-${CANARY}`, ts: CANARY, url, query: CANARY, params: { q: CANARY }, headers: { cookie: CANARY }, userAgent: agent,
    userId: CANARY, email: `${CANARY}@x.example`, lead: { name: CANARY }, error, message: CANARY, request: request({ agent, origin: `https://${CANARY}.example` }),
  };
  const valid = Object.values(STAGED).map(e => ({ ...e, ...junk }));
  const invalid = Object.values(STAGED).flatMap(e => [
    { page: url }, { page: `/pricing?q=${CANARY}` }, { action: endpoint }, { action: url }, { action: `${CANARY}@x.example` }, { stage: CANARY },
    { reader: agent }, { reader: CANARY }, { format: CANARY }, { outcome: CANARY }, { outcome: error },
  ].map(bad => ({ ...e, ...junk, ...bad })));
  const sinkSet = [createActionEventSink(keep), createJsonLineSink(write)];

  // The event itself, and sinks that are given events nobody checked.
  for (const input of valid) out.returned.push(createActionEvent(input), emitActionEvent(createCompositeSink(sinkSet), { ...input, endpoint }));
  for (const input of invalid) {
    assert.equal(createActionEvent(input), null);
    assert.equal(emitActionEvent(createCompositeSink(sinkSet), input), null);
  }
  for (const raw of [...valid, ...invalid]) for (const sink of sinkSet) sink(raw);
  assert.deepEqual([out.returned.length, out.events.length, out.lines.length], [8, 4, 4]);

  // A publisher whose configuration and input are both full of them.
  const publisher = createActionPublisher({
    adapter: junk.adapter, environment: junk.environment, now: () => CANARY, paths: PATHS, pageAliases: { "/pricing": url },
    actionIds: { [endpoint]: "check-stock", "/api/other": url }, sinks: [createActionEventSink(keep), () => { throw error; }, () => Promise.reject(error)], jsonLog: write,
  });
  for (const [stage, extra] of Object.entries(STAGE_INPUTS)) {
    out.returned.push(publisher[RECORD[stage]]({ ...junk, page: "/pricing", endpoint, ...extra }));
    for (const bad of [
      { page: `/${CANARY}` }, { page: CANARY }, { page: url }, { action: CANARY }, { endpoint: `/api/${CANARY}` }, { endpoint: undefined, action: CANARY },
      { endpoint: url }, { endpoint: "/api/other" }, { reader: agent }, { format: CANARY }, { outcome: CANARY }, { stage: CANARY },
    ]) assert.equal(publisher[RECORD[stage]]({ ...junk, page: "/pricing", endpoint, ...extra, ...bad }), null, JSON.stringify(bad));
  }
  const context = { ...junk, page: "/pricing", reader: "Claude-User" };
  const deliver = publisher.createDeliveryCallback(context);
  out.returned.push(deliver({ ...junk, endpoint, format: "html" }));
  for (const bad of [{ endpoint: url }, { endpoint: `/api/${CANARY}` }, { format: CANARY }]) assert.equal(deliver({ endpoint, format: "html", ...bad }), null);
  for (const bad of [{ reader: agent }, { reader: CANARY }, { page: url }, { page: CANARY }]) assert.equal(publisher.createDeliveryCallback({ ...context, ...bad }), undefined);
  const served = await serveActions({
    publisher, context, body: BLOATED.replace("Starter", CANARY), headers: { "X-Trace": CANARY }, options: { actions: [declaredAction(endpoint, `Check ${CANARY}`, CANARY)] },
  });
  assert.ok(served.text.includes(endpoint));

  assert.deepEqual([out.returned.length, out.events.length, out.lines.length], [13, 10, 10]);
  assert.ok(!JSON.stringify(out).includes(CANARY));
  for (const e of [...out.returned, ...out.events, ...out.lines.map(parseActionEventLine)]) {
    assert.deepEqual(validateActionEvent(e), { ok: true });
    assert.deepEqual([e.adapter, e.environment, e.page, e.action], ["custom", "test", "/pricing", "check-stock"]);
  }
}));
