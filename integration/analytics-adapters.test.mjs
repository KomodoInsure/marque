// Portability and separation across every adapter in adapters/, offline. Each one serves from
// the operator's own origin with analytics off, and any analytics destination can be swapped
// or broken without changing a response. Each reader request is counted once, and one
// `marque report` reads every adapter's events. CONTRIBUTING.md states the principle.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createHandler as createAws } from "../adapters/aws/handler.mjs";
import { createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { createHandleRequest as createCloudflare } from "../adapters/cloudflare/index.mjs";
import { createHandleRequest as createStatic } from "../adapters/static/index.mjs";
import { createHandleRequest as createVercel } from "../adapters/vercel/index.mjs";
import { EVENT_EXTENDED_KEYS, EVENT_KEYS, READER_FAMILIES, createEvent, serializeEvent, validateEvent } from "../analytics/schema.mjs";
import { aggregateStream } from "../cli/report.mjs";
import { optimize } from "../core/index.mjs";
import { readerFamily } from "../core/reader.mjs";
import { BROWSER_UA, READER_UA } from "./demo.mjs";
import { ENROLLED_PATHS, fetchOrigin, ORIGIN_URL } from "./site/origin.mjs";

const ADAPTERS_DIR = fileURLToPath(new URL("../adapters", import.meta.url));

// The two ways an adapter's host shows through. An adapter in neither set is held to the defaults.
/** Serves pages built ahead of time, so its events carry null byte counts. */
const PREBUILT_UNMEASURED = new Set(["static"]);
/** Its CDN sends it readers only. It serves a stray browser the original page, uncached. */
const READER_PARTITION_ONLY = new Set(["aws"]);

const web = handle => async userAgent => {
  const response = await handle(new Request(`${ORIGIN_URL}/pricing`, { headers: { "user-agent": userAgent } }));
  return { status: response.status, headers: [...response.headers].sort(), body: await response.text() };
};

// Each entry sends one /pricing visit and resolves to the complete response, ready to compare.
// This is the one place to register an adapter: every test below runs whatever it returns.
async function buildAdapters(analytics, upstream = fetchOrigin, extra = {}) {
  const options = { paths: ENROLLED_PATHS, upstream, analytics, ...extra };
  const aws = createAws({
    originBaseUrl: ORIGIN_URL,
    paths: ENROLLED_PATHS,
    fetch: (url, init) => upstream(new Request(url, init)),
    analytics,
    ...extra,
  });
  return {
    static: web(await createStatic({ ...options, origin: ORIGIN_URL })),
    vercel: web(createVercel(options)),
    cloudflare: web(createCloudflare(options)),
    aws: userAgent => aws(createOacSignedEvent({ rawPath: "/pricing", userAgent })),
  };
}

/** Make global fetch throw, and count calls because an adapter may catch the error. Undone after the test. */
function trapFetch(t) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = input => {
    calls.push(String(input?.url ?? input));
    throw new Error("unexpected implicit network call");
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

/** Remove ambient Marque and hosting-provider settings from process.env until the test ends. */
function clearAmbientEnv(t) {
  const saved = Object.entries(process.env).filter(([name]) => /^(MARQUE|AWS|CLOUDFLARE|VERCEL)_/.test(name));
  for (const [name] of saved) delete process.env[name];
  t.after(() => { Object.assign(process.env, Object.fromEntries(saved)); });
}

function trackUnhandled(t) {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  return unhandled;
}

/** The directories directly under adapters/, leaving out hidden ones, dependencies and build output. */
const adapterDirs = () => readdirSync(ADAPTERS_DIR, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && !entry.name.startsWith(".") && !["node_modules", "dist"].includes(entry.name))
  .map(entry => entry.name);

/** A JavaScript adapter keeps at least one non-test .mjs or .js file at the top of its directory. */
const hasEntrypoint = name => readdirSync(join(ADAPTERS_DIR, name), { withFileTypes: true })
  .some(entry => entry.isFile() && /\.m?js$/.test(entry.name) && !/\.test\.m?js$/.test(entry.name));

test("every JavaScript adapter in adapters/ is registered in buildAdapters", async () => {
  const dirs = adapterDirs();
  const registered = Object.keys(await buildAdapters());
  const help = "Update buildAdapters() in integration/analytics-adapters.test.mjs. See \"Adding an adapter\" in CONTRIBUTING.md.";

  const unregistered = dirs.filter(name => !registered.includes(name) && hasEntrypoint(name));
  assert.deepEqual(unregistered, [], `adapters/ has adapters that skip these tests: ${unregistered.join(", ")}. ${help}`);
  const missing = registered.filter(name => !dirs.includes(name));
  assert.deepEqual(missing, [], `buildAdapters() names adapters with no directory: ${missing.join(", ")}. ${help}`);
});

test("core and every adapter serve from an injected origin with no network, credentials or telemetry", async t => {
  const fetches = trapFetch(t);
  clearAmbientEnv(t);
  const log = t.mock.method(console, "log", () => {});
  // The AWS adapter writes its events straight to stdout. This spy still lets every write through.
  const stdout = t.mock.method(process.stdout, "write");

  const servers = {
    core: web(async request => optimize(request, await fetchOrigin(request), ENROLLED_PATHS)),
    ...(await buildAdapters()),
  };
  const originHtml = await (await fetchOrigin(new Request(`${ORIGIN_URL}/pricing`))).text();

  for (const [name, visit] of Object.entries(servers)) {
    const reader = await visit(READER_UA);
    const readerHeaders = new Headers(reader.headers);
    assert.equal(reader.status ?? reader.statusCode, 200, name);
    assert.match(readerHeaders.get("cache-control"), /\bprivate\b/, name);
    assert.match(readerHeaders.get("cache-control"), /\bno-store\b/, name);
    assert.match(readerHeaders.get("vary"), /\bUser-Agent\b/i, name);
    assert.ok(Buffer.byteLength(reader.body) < Buffer.byteLength(originHtml), `${name} serves a smaller page`);
    assert.ok(reader.body.includes("<td>Team</td><td>$49/seat/mo</td>"), `${name} keeps the pricing facts`);
    for (const bloat of ["<style", "kestrel-analytics.js"]) assert.ok(!reader.body.includes(bloat), `${name} removes ${bloat}`);

    const browser = await visit(BROWSER_UA);
    const browserCache = new Headers(browser.headers).get("cache-control");
    assert.equal(browser.status ?? browser.statusCode, 200, name);
    assert.equal(browser.body, originHtml, `${name} leaves the browser page alone`);
    if (READER_PARTITION_ONLY.has(name)) assert.equal(browserCache, "private, no-store", name);
    else assert.match(browserCache, /\bpublic\b/, name);
  }
  await settle();

  assert.deepEqual(fetches, [], "no implicit network calls");
  assert.equal(log.mock.callCount(), 0, "no telemetry on console.log by default");
  const events = stdout.mock.calls.filter(call => String(call.arguments[0]).includes("marque.response.v1"));
  assert.equal(events.length, 0, "no telemetry on stdout by default");
});

test("analytics records each reader visit once, and no destination changes a response", { timeout: 10_000 }, async t => {
  const fetches = trapFetch(t);
  const unhandled = trackUnhandled(t);
  const pageAliases = { "/pricing": "pricing" };
  const everyVisitor = [...READER_FAMILIES.map(family => `${family}/1.0`), BROWSER_UA];

  const disabled = await buildAdapters();
  const adapters = Object.keys(disabled);
  /** Send each visitor through each adapter and expect exactly the response served with analytics off. */
  const assertUnchanged = async (label, enabled, userAgents) => {
    for (const adapter of adapters) {
      for (const userAgent of userAgents) {
        const expected = await disabled[adapter](userAgent);
        assert.equal(expected.status ?? expected.statusCode, 200, `${adapter} ${userAgent}`);
        assert.deepEqual(await enabled[adapter](userAgent), expected, `${label}: ${adapter} ${userAgent}`);
      }
    }
  };

  // JSON lines, next to two sinks that fail on every event.
  const lines = [];
  const failed = { sync: 0, async: 0 };
  const logged = await buildAdapters({
    pageAliases,
    jsonLog: line => lines.push(line),
    sinks: [
      () => { failed.sync++; throw new Error("sync sink failure"); },
      async () => { failed.async++; throw new Error("async sink failure"); },
    ],
  });
  assert.equal(lines.length, 0, "build-time reads are not visits");
  await assertUnchanged("JSON lines", logged, everyVisitor);

  // One event per reader visit: nothing from browsers, self-fetches or origin fetches.
  const events = lines.map(line => JSON.parse(line));
  const visits = adapters.length * READER_FAMILIES.length;
  assert.deepEqual(
    events.map(event => [event.adapter, event.reader]),
    adapters.flatMap(adapter => READER_FAMILIES.map(family => [adapter, family])),
  );
  assert.deepEqual(failed, { sync: visits, async: visits }, "both failing sinks really ran");
  for (const { adapter, htmlBytesBefore: before, htmlBytesAfter: after } of events) {
    if (PREBUILT_UNMEASURED.has(adapter)) assert.deepEqual([before, after], [null, null], `${adapter} is not measured`);
    else assert.ok(Number.isInteger(before) && Number.isInteger(after) && after > 0 && after < before, adapter);
  }

  // One report reads every adapter's events.
  const { input, totals, byPage, byFamily } = await aggregateStream([lines.map(line => `${line}\n`).join("")]);
  assert.deepEqual([input.validEvents, input.invalidLines], [visits, 0]);
  const { requests, compact, original, errors, compactShare, bytes } = totals;
  assert.deepEqual(
    { requests, compact, original, errors, compactShare },
    { requests: visits, compact: visits, original: 0, errors: 0, compactShare: 1 },
  );
  assert.deepEqual(byPage.map(row => [row.page, row.compact]), [["pricing", visits]]);
  assert.deepEqual(
    byFamily.map(row => [row.family, row.compact]).sort(),
    READER_FAMILIES.map(family => [family, adapters.length]).sort(),
  );
  const unmeasured = adapters.filter(adapter => PREBUILT_UNMEASURED.has(adapter)).length * READER_FAMILIES.length;
  assert.deepEqual([bytes.measured, bytes.unmeasured], [visits - unmeasured, unmeasured]);
  assert.ok(bytes.after < bytes.before && bytes.saved > 0);

  // Move the same adapters to a callback. Only the analytics option changes.
  const received = [];
  const swapped = await buildAdapters({ pageAliases, onEvent: event => received.push(event) });
  await assertUnchanged("callback", swapped, [READER_UA, BROWSER_UA]);
  for (const event of received) assert.deepEqual(validateEvent(event), { ok: true }, event.adapter);
  // Everything but the timestamp, which can differ between the two runs.
  const facts = ({ ts, ...event }) => event;
  const sameVisits = events.filter(event => event.reader === readerFamily(READER_UA));
  assert.deepEqual(received.map(facts), sameVisits.map(facts));

  // Lose the destination in every way at once.
  const broken = { throws: 0, rejects: 0, hangs: 0, binding: 0 };
  const unavailable = await buildAdapters({
    pageAliases,
    sinks: [
      () => { broken.throws++; throw new Error("destination down"); },
      async () => { broken.rejects++; throw new Error("destination rejected"); },
      () => { broken.hangs++; return new Promise(() => {}); },
      null,
    ],
    analyticsEngine: { writeDataPoint() { broken.binding++; throw new Error("binding unavailable"); } },
  });
  await assertUnchanged("unavailable", unavailable, [READER_UA, BROWSER_UA]);
  const each = adapters.length;
  assert.deepEqual(broken, { throws: each, rejects: each, hangs: each, binding: each }, "every broken destination really ran");

  await settle();
  await settle();
  assert.deepEqual(unhandled, []);
  assert.deepEqual(fetches, [], "no implicit network calls");
});

test("every adapter strips presentation-only inline styles for readers and leaves browsers the original", async () => {
  // Synthetic, in the shape Framer exports: inline styles are the only thing core can remove.
  const original = `<!doctype html>
<html lang="en"><head><title>Kestrel pricing</title><link rel="canonical" href="https://kestrel.example/pricing"></head>
<body class="framer-body" style="--framer-canvas-bg:rgb(250, 250, 252);background-color:rgb(250, 250, 252)">
<main class="framer-card" data-framer-name="PlanCard" style="padding:32px;border-radius:16px;box-shadow:0px 4px 16px rgba(20, 22, 40, 0.06)">
<p class="framer-price" data-framer-name="TeamPrice" style="--framer-text-color:rgb(38, 70, 220);color:rgb(38, 70, 220)">Team plan: $49/seat/mo</p>
<p class="framer-retired" style="display:none">Legacy plan $15/seat/mo</p>
<p class="framer-text" style="color:rgb(82, 86, 110)">Annual billing for teams over 10 seats. 30-day cancellation notice.</p>
<a class="framer-cta" data-framer-name="TermsLink" href="/docs/terms" style="padding:12px 20px;border-radius:10px">Read the terms</a>
<form class="framer-form" method="GET" action="/quote" style="padding:24px"><input name="company" aria-label="Company" style="border-radius:10px"><button type="submit" style="background-color:rgb(38, 70, 220)">Request quote</button></form>
</main></body></html>
`;
  const expected = original.replace(/ style="(?!display:none")[^"]*"/g, "");
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };
  const styleOrigin = async request =>
    new URL(request.url).pathname === "/pricing" ? new Response(original, { status: 200, headers }) : fetchOrigin(request);

  const events = [];
  const adapters = await buildAdapters({ onEvent: event => events.push(event) }, styleOrigin);
  assert.equal(events.length, 0, "build-time reads are not visits");
  for (const [name, visit] of Object.entries(adapters)) {
    const reader = await visit(READER_UA);
    assert.deepEqual([reader.status ?? reader.statusCode, reader.body], [200, expected], `${name} reader`);
    const browser = await visit(BROWSER_UA);
    assert.deepEqual([browser.status ?? browser.statusCode, browser.body], [200, original], `${name} browser`);
  }
  assert.equal(events.length, Object.keys(adapters).length, "one event per reader visit");
  for (const event of events) {
    assert.deepEqual([validateEvent(event), event.result], [{ ok: true }, "compact"], event.adapter);
    const bytes = PREBUILT_UNMEASURED.has(event.adapter) ? [null, null] : [Buffer.byteLength(original), Buffer.byteLength(expected)];
    assert.deepEqual([event.htmlBytesBefore, event.htmlBytesAfter], bytes, event.adapter);
  }
});

test("events have metrics only where a site opts in, neither kind changes a response, and one report reads both", { timeout: 10_000 }, async t => {
  const fetches = trapFetch(t);
  const unhandled = trackUnhandled(t);
  clearAmbientEnv(t);
  const optIn = { metrics: true, region: "us-east-1" }; // only `aws` has a `region` option
  const off = await buildAdapters();
  const adapters = Object.keys(off);
  const assertUnchanged = async (label, enabled) => {
    for (const adapter of adapters) {
      for (const userAgent of [READER_UA, BROWSER_UA]) {
        assert.deepEqual(await enabled[adapter](userAgent), await off[adapter](userAgent), `${label}: ${adapter} ${userAgent}`);
      }
    }
  };
  /** One reader visit to each adapter, as JSON lines, next to a sink that fails. */
  const record = async (label, extra) => {
    const lines = [];
    let failures = 0;
    const failing = () => { failures++; throw new Error("sink failure"); };
    await assertUnchanged(label, await buildAdapters({ jsonLog: line => lines.push(line), sinks: [failing] }, undefined, extra));
    assert.equal(failures, adapters.length, `${label}: the failing sink really ran`);
    assert.equal(lines.length, adapters.length, label);
    return lines;
  };

  // Base events are the default, and metrics add to them without changing any other field.
  const baseLines = await record("default");
  const extendedLines = await record("metrics", optIn);
  const withoutTime = ({ ts, metrics, ...facts }) => facts;
  for (const [i, adapter] of adapters.entries()) {
    const [base, extended] = [baseLines[i], extendedLines[i]].map(line => JSON.parse(line));
    assert.deepEqual([base.adapter, base.schema, validateEvent(base)], [adapter, "marque.response.v1", { ok: true }]);
    assert.deepEqual(Object.keys(base), EVENT_KEYS, `${adapter} sends base events by default`);
    assert.deepEqual(validateEvent(extended), { ok: true }, adapter);
    assert.deepEqual(Object.keys(extended), EVENT_EXTENDED_KEYS, adapter);
    assert.deepEqual(withoutTime(extended), withoutTime(base), adapter);
    const { processingUs, ...metrics } = extended.metrics;
    assert.ok(processingUs === null || Number.isSafeInteger(processingUs), adapter); // null on a clock that did not move
    assert.deepEqual(metrics, {
      schema: "marque.metrics.v1", format: "html", region: adapter === "aws" ? "us-east-1" : null,
      compression: null, compressedBytesBefore: null, compressedBytesAfter: null,
    }, adapter);
  }

  // Swap the destination, then lose it, with metrics on.
  const received = [];
  await assertUnchanged("callback", await buildAdapters({ onEvent: event => received.push(event) }, undefined, optIn));
  assert.deepEqual(received.map(withoutTime), baseLines.map(line => withoutTime(JSON.parse(line))));
  await assertUnchanged("unavailable", await buildAdapters({
    sinks: [() => { throw new Error("destination down"); }, async () => { throw new Error("destination rejected"); }, () => new Promise(() => {})],
  }, undefined, optIn));

  // One log with every adapter's events, and one with every metric set, as the Vercel overlay sends it.
  const full = serializeEvent(createEvent({
    adapter: "vercel", page: "/pricing", reader: "Claude-User", result: "compact", reason: "prebuilt", htmlBytesBefore: 6_000, htmlBytesAfter: 1_500,
    metrics: { format: "markdown", processingUs: 420, region: "sfo1", compression: "br", compressedBytesBefore: 1_800, compressedBytesAfter: 600 },
  }));
  const lines = [...baseLines, full, ...extendedLines];
  const report = await aggregateStream([lines.map(line => `${line}\n`).join("")]);
  const { validEvents, invalidLines, baseV1Events, extendedV1Events } = report.input;
  assert.deepEqual({ validEvents, invalidLines, baseV1Events, extendedV1Events }, {
    validEvents: lines.length, invalidLines: 0, baseV1Events: adapters.length, extendedV1Events: adapters.length + 1,
  });
  assert.deepEqual([report.totals.requests, report.totals.compact, report.totals.compactShare], [lines.length, lines.length, 1]);
  assert.deepEqual(report.totals.formats, { html: adapters.length, markdown: 1, unreported: adapters.length });
  assert.deepEqual(
    Object.fromEntries(report.byRegion.map(row => [row.region, row.requests])),
    { "us-east-1": 1, sfo1: 1, "(unreported)": lines.length - 2 },
  );
  const { br, gzip, unmeasured } = report.totals.estimatedCompressedBytes;
  assert.deepEqual([br.before, br.after, br.measured, gzip.measured, unmeasured], [1_800, 600, 1, 0, lines.length - 1]);

  await settle();
  await settle();
  assert.deepEqual(unhandled, []);
  assert.deepEqual(fetches, [], "no implicit network calls");
});
