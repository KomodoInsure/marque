// Tests for `marque measure` (cli/measure.mjs) against real local HTTP servers with
// really compressed bodies: byte counts, header rules, classifications, broken
// responses, privacy and the CLI surface. Offline: loopback only.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import zlib, { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";

import {
  DEFAULT_BROWSER_USER_AGENT,
  DEFAULT_MAX_WIRE_BYTES,
  DEFAULT_READER_USER_AGENT,
  DEFAULT_ROUNDS,
  DEFAULT_TIMEOUT_MS,
  MAX_MAX_WIRE_BYTES,
  MAX_ROUNDS,
  MAX_TIMEOUT_MS,
  MEASURE_EXIT_CODES,
  MEASURE_HELP,
  MIN_MAX_WIRE_BYTES,
  MIN_TIMEOUT_MS,
  runMeasure,
} from "../cli/measure.mjs";

const MEASURE = fileURLToPath(new URL("../cli/measure.mjs", import.meta.url));

// ---------------------------------------------------------------------------
// Fixtures

const row = i => `<li><a href="/plans/${i}">Plan ${i}</a> costs $${(i * 7919) % 997} per month with ${(i * 104729) % 9973} seats</li>`;
const rows = Array.from({ length: 200 }, (_, i) => row(i)).join("\n");
const ORIGINAL = Buffer.from(`<!doctype html><html><head><title>Plans</title><style>${Array.from({ length: 300 }, (_, i) => `.c${i}{margin:${(i * 31) % 97}px}`).join("")}</style></head><body><ul>${rows}</ul><script>${"track('é');".repeat(300)}</script></body></html>`);
const COMPACT = Buffer.from(`<!doctype html><html><head><title>Plans</title></head><body><ul>${rows}</ul></body></html>`);
const MD = Buffer.from(Array.from({ length: 200 }, (_, i) => `- [Plan ${i}](/plans/${i}) $${(i * 7919) % 997}`).join("\n"));

const ENCODE = { br: brotliCompressSync, gzip: gzipSync, identity: bytes => bytes };

const PUBLIC = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };
const PRIVATE_HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "User-Agent, Accept" };
const PRIVATE_MD = { ...PRIVATE_HTML, "content-type": "text/markdown; charset=utf-8" };
const PUBLIC_MD = { "content-type": "text/markdown", "cache-control": "public, max-age=300", vary: "Accept" };

/** A response: `body` compressed for real with `encoding`. A null header value removes that header. */
function page(body, headers, encoding = "br") {
  const wire = ENCODE[encoding](body);
  const all = { ...headers, ...(encoding === "identity" ? {} : { "content-encoding": encoding }), "content-length": wire.length };
  return { wire, headers: Object.fromEntries(Object.entries(all).filter(([, value]) => value !== null)) };
}

const original = (over, encoding) => page(ORIGINAL, { ...PUBLIC, ...over }, encoding);
const compact = (over, encoding) => page(COMPACT, { ...PRIVATE_HTML, ...over }, encoding);
const markdown = (over, encoding) => page(MD, { ...PRIVATE_MD, ...over }, encoding);

/** Which of the three probes a request is. */
function probeOf(req) {
  if (req.headers["user-agent"] === DEFAULT_BROWSER_USER_AGENT) return "browser";
  return req.headers.accept === "text/markdown" ? "readerMarkdown" : "readerHtml";
}

const servers = new Set();
after(() => {
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
});

async function listen(server) {
  servers.add(server);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}/pricing`;
}

/**
 * Serve { browser, readerHtml, readerMarkdown }. Each is a response from page(), a function of the
 * 1-based round returning one, or a (req, res) handler marked with `raw`.
 */
async function serve(site) {
  const requests = [];
  const seen = { browser: 0, readerHtml: 0, readerMarkdown: 0 };
  const url = await listen(createServer((req, res) => {
    const probe = probeOf(req);
    requests.push({ probe, method: req.method, url: req.url, headers: req.headers });
    const round = ++seen[probe];
    const spec = site[probe];
    if (spec.raw) return spec.raw(req, res);
    const { status = 200, wire, headers } = typeof spec === "function" ? spec(round) : spec;
    res.writeHead(status, headers);
    res.end(wire);
  }));
  return { url, requests };
}

const raw = handler => ({ raw: handler });
const status = (code, headers = {}) => ({ status: code, wire: Buffer.from("nope"), headers });

async function run(argv) {
  let stdout = "";
  let stderr = "";
  const code = await runMeasure(argv, { stdout: { write: s => (stdout += s) }, stderr: { write: s => (stderr += s) } });
  return { code, stdout, stderr };
}

/** Measure a site with --json and return the parsed report with its exit code checked. */
async function measure(site, args = [], expectedCode = 0) {
  const { url, requests } = await serve(site);
  const { code, stdout, stderr } = await run([url, "--json", ...args]);
  assert.equal(stderr, "");
  assert.equal(code, expectedCode, stdout);
  const report = JSON.parse(stdout);
  assert.equal(report.exitCode, code);
  assert.equal(report.verdict, code === 0 ? "ok" : "error");
  return { report, requests, url, ...report.probes, ...report.comparisons };
}

function cli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MEASURE, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => (stdout += chunk));
    child.stderr.on("data", chunk => (stderr += chunk));
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

const percent = (before, after) => Math.round(((before - after) / before) * 1000) / 10;

// The plain-language labels of the text summary. Two codes never reach a report:
// a malformed Content-Length is an error before any header is checked.
const ISSUE_LABELS = {
  baseline_set_cookie: "browser page has Set-Cookie",
  baseline_signed: "browser page is signed",
  baseline_empty_body: "browser page is empty",
  baseline_cache_control_malformed: "malformed browser Cache-Control",
  baseline_forbids_shared_cache: "browser Cache-Control forbids shared caching",
  baseline_cdn_cache_control_malformed: "malformed browser CDN cache header",
  baseline_cdn_cache_control_forbidden: "browser CDN cache header forbids shared caching",
  variant_set_cookie: "reader response has Set-Cookie",
  variant_signed: "reader response is signed",
  variant_empty_body: "reader response is empty",
  variant_cache_control_missing: "missing Cache-Control",
  variant_cache_control_malformed: "malformed Cache-Control",
  variant_contradictory_cache_control: "contradictory Cache-Control",
  variant_not_private_no_store: "missing Cache-Control: private, no-store",
  variant_cdn_cache_override: "CDN cache header overrides Cache-Control",
  variant_cdn_cache_control_malformed: "malformed CDN cache header",
  variant_missing_vary_user_agent: "missing Vary: User-Agent",
  variant_missing_vary_accept: "missing Vary: Accept",
  variant_served_from_shared_cache: "served from shared cache",
};
const REASON_LABELS = {
  auth_required: "401 authentication required",
  access_denied: "403 access denied",
  markdown_not_acceptable: "406 Markdown not acceptable",
  redirect: "redirect not followed",
  http_4xx: "4xx client error",
  http_5xx: "5xx server error",
  status_not_200: "status is not 200",
  network_error: "network error",
  timeout: "request timed out",
  invalid_http_response: "response is not valid HTTP",
  truncated_response: "connection closed before the full body arrived",
  content_length_mismatch: "body size differs from Content-Length",
  content_length_malformed: "malformed Content-Length",
  wire_body_too_large: "transferred body exceeds --max-bytes",
  decoded_body_too_large: "decoded body exceeds the size limit",
  malformed_content_encoding: "malformed Content-Encoding",
  unsupported_content_encoding: "unsupported Content-Encoding",
  content_decoding_failed: "body does not decode as its Content-Encoding",
  undeclared_compression: "body has undeclared compression",
};

const TITLES = { readerHtmlVsBrowser: "Reader HTML vs Browser", readerMarkdownVsBrowser: "Reader Markdown vs Browser", readerMarkdownVsReaderHtml: "Reader Markdown vs Reader HTML" };
const num = n => n.toLocaleString("en-US");
const unwrap = text => text.replace(/\s+/g, " ");

/**
 * Run the text summary and check what holds for every one: 80 columns, no control characters, address or
 * code names, and "saved" or "smaller" only under a verified result. Returns each section on one line.
 */
async function summarize(url, args = [], expectedCode = 0) {
  const { code, stdout, stderr } = await run([url, ...args]);
  assert.equal(code, expectedCode, stdout);
  assert.equal(stderr, "");
  for (const line of stdout.split("\n")) assert.ok(line.length <= 80, `${line.length}: ${line}`);
  assert.doesNotMatch(stdout, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]|127\.0\.0\.1|https?:/);
  assert.doesNotMatch(stdout, /[a-z0-9]_[a-z0-9]/i, "code names belong in JSON");
  const blocks = stdout.trimEnd().split("\n\n");
  const section = title => unwrap(blocks.find(block => block.startsWith(`${title}\n`)) ?? "");
  const sections = Object.fromEntries(Object.entries(TITLES).map(([key, title]) => [key, section(title)]));
  for (const text of Object.values(sections)) {
    assert.equal(/\b(saved|smaller)\b/i.test(text), text.includes("Result Verified savings (fewer bytes transferred)"), text);
  }
  return { stdout, probes: unwrap(blocks[1]), ...sections };
}

/** The byte row expected for a comparison from --json, e.g. "4,207 -> 3,008 (-1,199 bytes, -28.5%, label)". */
function signedRow(title, { baseline, variant, saved, percentSaved }, label) {
  const sign = saved > 0 ? "-" : "+";
  const change = saved === 0 ? ["0 bytes"] : [`${sign}${num(Math.abs(saved))} bytes`, `${sign}${Math.abs(percentSaved)}%`];
  return `${title} ${num(baseline)} -> ${num(variant)} (${[...change, ...(label ? [label] : [])].join(", ")})`;
}

const includes = (text, ...parts) => {
  for (const part of parts) assert.ok(text.includes(part), `missing "${part}" in:\n${text}`);
};

// ---------------------------------------------------------------------------

describe("measured bytes", () => {
  for (const encoding of ["br", "gzip", "identity"]) {
    test(`${encoding}: wire and decoded sizes are the real ones and savings are claimed`, async () => {
      const m = await measure({ browser: original({}, encoding), readerHtml: compact({}, encoding), readerMarkdown: markdown({}, encoding) });
      const wire = body => ENCODE[encoding](body).length;
      for (const [probe, body] of [[m.browser, ORIGINAL], [m.readerHtml, COMPACT], [m.readerMarkdown, MD]]) {
        assert.equal(probe.wireBytes.p50, wire(body));
        assert.equal(probe.decodedBytes.p50, body.length);
        assert.deepEqual(probe.encoding, { declared: encoding, codings: encoding === "identity" ? [] : [encoding], verified: true });
        if (encoding !== "identity") assert.ok(probe.wireBytes.p50 < probe.decodedBytes.p50);
      }
      for (const [comparison, before, body] of [
        [m.readerHtmlVsBrowser, ORIGINAL, COMPACT],
        [m.readerMarkdownVsBrowser, ORIGINAL, MD],
        [m.readerMarkdownVsReaderHtml, COMPACT, MD],
      ]) {
        assert.equal(comparison.classification, "served_savings");
        assert.equal(comparison.savingsClaimed, true);
        assert.equal(comparison.encodingMatch, true);
        assert.deepEqual(comparison.wireBytes, {
          baseline: wire(before), variant: wire(body), saved: wire(before) - wire(body), percentSaved: percent(wire(before), wire(body)),
        });
        assert.equal(comparison.decodedBytes.saved, before.length - body.length);
        assert.deepEqual(comparison.cacheValidation, { valid: true, issues: [], baselineIssues: [], variantIssues: [], isolation: "private_no_store" });
      }
      assert.equal(m.readerMarkdown.mediaType, "text/markdown");
      assert.equal(m.readerMarkdown.rounds[0].headers["content-type"], "text/markdown; charset=utf-8");
      assert.equal(m.readerMarkdownVsBrowser.markdownServed, true);
      assert.equal(m.readerMarkdownVsBrowser.markdownFallback, false);
    });
  }

  test("stacked codings are undone last first, and x-gzip and identity are understood", async () => {
    const wire = brotliCompressSync(gzipSync(COMPACT));
    const m = await measure({
      browser: original({ "content-encoding": "identity" }, "identity"),
      readerHtml: { wire, headers: { ...PRIVATE_HTML, "content-encoding": "x-gzip, br" } },
      readerMarkdown: { wire: gzipSync(MD), headers: { ...PRIVATE_MD, "content-encoding": "identity, GZIP" } },
    });
    assert.deepEqual(m.readerHtml.encoding, { declared: "gzip, br", codings: ["gzip", "br"], verified: true });
    assert.equal(m.readerHtml.wireBytes.p50, wire.length);
    assert.equal(m.readerHtml.decodedBytes.p50, COMPACT.length);
    assert.equal(m.readerMarkdown.encoding.declared, "gzip");
    assert.equal(m.browser.encoding.declared, "identity");
  });

  test("a chunked body counts its content, not the chunk framing", async () => {
    const wire = brotliCompressSync(COMPACT);
    const m = await measure({
      browser: original(),
      readerHtml: raw((req, res) => {
        res.writeHead(200, { ...PRIVATE_HTML, "content-encoding": "br" });
        res.write(wire.subarray(0, 100));
        res.end(wire.subarray(100));
      }),
      readerMarkdown: markdown(),
    });
    assert.equal(m.readerHtml.wireBytes.p50, wire.length);
    assert.equal(m.readerHtmlVsBrowser.classification, "served_savings");
  });

  test("sends three plain GETs per round, in order, without credentials", async () => {
    const { requests, report } = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: markdown() }, ["--rounds", "2", "--user-agent", "ChatGPT-User/2.0"]);
    const order = ["browser", "readerHtml", "readerMarkdown"];
    assert.deepEqual(requests.map(r => r.probe), [...order, ...order]);
    assert.deepEqual(requests.slice(0, 3).map(r => r.headers.accept), [
      "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "text/html", "text/markdown",
    ]);
    for (const { method, url, headers, probe } of requests) {
      assert.equal(method, "GET");
      assert.equal(url, "/pricing");
      assert.equal(headers["user-agent"], probe === "browser" ? DEFAULT_BROWSER_USER_AGENT : "ChatGPT-User/2.0");
      assert.equal(headers["accept-encoding"], "br, gzip");
      assert.deepEqual(Object.keys(headers).sort(), ["accept", "accept-encoding", "connection", "host", "user-agent"]);
    }
    assert.equal(report.probeContext.readerFamily, "ChatGPT-User");
    assert.equal(report.probeContext.authenticatedReader, false);
  });
});

describe("classifications", () => {
  test("Markdown request answered with the compact HTML page is unserved", async () => {
    const m = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: compact() });
    const c = m.readerMarkdownVsBrowser;
    assert.equal(c.classification, "unserved");
    assert.equal(c.markdownServed, false);
    assert.equal(c.markdownFallback, true);
    assert.equal(c.fallbackTarget, "reader_html");
    assert.equal(c.savingsClaimed, false);
    assert.equal(c.wireBytes.saved, brotliCompressSync(ORIGINAL).length - brotliCompressSync(COMPACT).length);
    assert.notEqual(c.latencyMs, null);
    assert.equal(m.readerHtmlVsBrowser.classification, "served_savings");
    assert.equal(m.readerMarkdownVsReaderHtml.classification, "unserved");
  });

  test("Markdown request answered with the original or another HTML page is unserved", async () => {
    const same = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: original() });
    assert.equal(same.readerMarkdownVsBrowser.classification, "unserved");
    assert.equal(same.readerMarkdownVsBrowser.fallbackTarget, "original_passthrough");
    const other = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: page(Buffer.from("<p>third page</p>"), PRIVATE_HTML) });
    assert.equal(other.readerMarkdownVsBrowser.fallbackTarget, "other_html");
  });

  test("406 for Markdown is a status error and leaves the HTML comparison intact", async () => {
    const m = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: status(406) }, [], 4);
    assert.equal(m.readerMarkdownVsBrowser.classification, "status_error");
    assert.equal(m.readerMarkdownVsBrowser.reason, "markdown_not_acceptable");
    assert.equal(m.readerMarkdownVsBrowser.wireBytes, null);
    assert.equal(m.readerMarkdownVsReaderHtml, null);
    assert.equal(m.readerHtmlVsBrowser.classification, "served_savings");
    assert.equal(m.readerHtmlVsBrowser.savingsClaimed, true);
  });

  test("the same decoded body is a passthrough even when the encoding differs", async () => {
    const m = await measure({ browser: original({}, "br"), readerHtml: original({}, "gzip"), readerMarkdown: markdown() });
    const c = m.readerHtmlVsBrowser;
    assert.equal(c.classification, "passthrough");
    assert.equal(c.savingsClaimed, false);
    assert.equal(c.encodingMatch, false);
    assert.deepEqual(c.encodings, { baseline: "br", variant: "gzip" });
    assert.equal(c.decodedBytes.saved, 0);
    assert.equal(c.wireBytes.saved, brotliCompressSync(ORIGINAL).length - gzipSync(ORIGINAL).length);
    assert.equal(m.readerMarkdownVsReaderHtml.classification, "served_savings");
  });

  test("public Markdown needs Vary: Accept before savings are claimed", async () => {
    const site = over => ({ browser: original(), readerHtml: original(), readerMarkdown: page(MD, { ...PUBLIC_MD, ...over }) });
    const good = await measure(site({}));
    assert.equal(good.readerMarkdownVsBrowser.classification, "served_savings");
    assert.equal(good.readerMarkdownVsBrowser.cacheValidation.isolation, "public_vary_accept");
    // A shared copy is fine here, because it is keyed on Accept.
    assert.equal((await measure(site({ age: "42", "x-cache": "HIT" }))).readerMarkdownVsBrowser.classification, "served_savings");
    for (const [vary, issues] of [
      [null, ["variant_missing_vary_accept"]],
      ["Accept-Encoding", ["variant_missing_vary_accept"]],
      ["User-Agent", ["variant_missing_vary_accept", "variant_not_private_no_store"]],
    ]) {
      const bad = await measure(site({ vary }));
      assert.equal(bad.readerMarkdownVsBrowser.classification, "unknown");
      assert.equal(bad.readerMarkdownVsBrowser.savingsClaimed, false);
      assert.deepEqual(bad.readerMarkdownVsBrowser.cacheValidation.issues, issues);
      assert.equal(bad.readerMarkdownVsBrowser.cacheValidation.isolation, null);
      assert.ok(bad.readerMarkdownVsBrowser.wireBytes.saved > 0, "observed bytes are still shown");
    }
  });

  test("smaller HTML that lost its compression is a loss", async () => {
    const m = await measure({ browser: original({}, "br"), readerHtml: compact({}, "identity"), readerMarkdown: markdown() });
    const c = m.readerHtmlVsBrowser;
    assert.equal(c.classification, "loss");
    assert.equal(c.savingsClaimed, false);
    assert.equal(c.encodingMatch, false);
    assert.ok(c.decodedBytes.saved > 0);
    assert.equal(c.wireBytes.saved, brotliCompressSync(ORIGINAL).length - COMPACT.length);
    assert.ok(c.wireBytes.saved < 0 && c.wireBytes.percentSaved < 0);
  });

  test("Markdown with more compressed bytes than the page is a loss, and an equal count is no savings", async () => {
    const small = Buffer.from("<!doctype html><title>t</title><p>small page</p>");
    const bigger = Buffer.from(rows.replaceAll(/<[^>]+>/g, ""));
    const loss = await measure({ browser: page(small, PUBLIC), readerHtml: page(small, PUBLIC), readerMarkdown: page(bigger, PRIVATE_MD) });
    assert.equal(loss.readerMarkdownVsBrowser.classification, "loss");
    assert.equal(loss.readerMarkdownVsBrowser.encodingMatch, true);
    const equal = await measure({
      browser: page(small, PUBLIC, "identity"),
      readerHtml: page(Buffer.from(small.toString().replace("small", "other")), PRIVATE_HTML, "identity"),
      readerMarkdown: markdown(),
    });
    assert.equal(equal.readerHtmlVsBrowser.classification, "no_savings");
    assert.equal(equal.readerHtmlVsBrowser.wireBytes.saved, 0);
    assert.equal(equal.readerHtmlVsBrowser.savingsClaimed, false);
  });

  test("a browser response that is not HTML skips the comparisons", async () => {
    const m = await measure({ browser: original({ "content-type": "application/json" }), readerHtml: compact(), readerMarkdown: markdown() });
    for (const c of [m.readerHtmlVsBrowser, m.readerMarkdownVsBrowser]) {
      assert.equal(c.classification, "skipped");
      assert.equal(c.reason, "baseline_not_html");
      assert.equal(c.wireBytes, null);
      assert.equal(c.savingsClaimed, false);
    }
  });

  test("a failed browser response skips the comparisons and exits 4", async () => {
    const m = await measure({ browser: status(500), readerHtml: compact(), readerMarkdown: markdown() }, [], 4);
    assert.equal(m.readerHtmlVsBrowser.classification, "skipped");
    assert.equal(m.readerHtmlVsBrowser.reason, "baseline_failed");
    assert.equal(m.readerMarkdownVsReaderHtml.classification, "served_savings");
  });

  test("an unexpected media type is a mismatch", async () => {
    const json = { "content-type": "application/json" };
    const m = await measure({ browser: original(), readerHtml: compact(json), readerMarkdown: markdown(json) });
    assert.equal(m.readerHtmlVsBrowser.classification, "mismatch");
    assert.equal(m.readerMarkdownVsBrowser.classification, "mismatch");
    assert.equal(m.readerMarkdownVsBrowser.reason, "unexpected_media_type");
    assert.equal(m.readerMarkdownVsReaderHtml, null);
    const swapped = await measure({ browser: original(), readerHtml: markdown(), readerMarkdown: markdown({ "content-type": "text/plain" }) });
    assert.equal(swapped.readerHtmlVsBrowser.classification, "mismatch");
    assert.equal(swapped.readerMarkdownVsBrowser.classification, "mismatch");
  });

  test("the original HTML labelled as Markdown is a mismatch, not savings", async () => {
    const m = await measure({ browser: original({}, "identity"), readerHtml: compact(), readerMarkdown: page(ORIGINAL, PRIVATE_MD, "br") });
    assert.equal(m.readerMarkdownVsBrowser.classification, "mismatch");
    assert.equal(m.readerMarkdownVsBrowser.savingsClaimed, false);
  });

  test("responses that change between rounds are a mismatch", async () => {
    const m = await measure(
      { browser: original(), readerHtml: round => (round === 1 ? compact() : original()), readerMarkdown: round => (round === 1 ? markdown() : compact()) },
      ["--rounds", "2"],
    );
    for (const c of [m.readerHtmlVsBrowser, m.readerMarkdownVsBrowser]) {
      assert.equal(c.classification, "mismatch");
      assert.equal(c.reason, "inconsistent_rounds");
      assert.equal(c.wireBytes, null);
      assert.equal(c.savingsClaimed, false);
    }
    assert.equal(m.readerHtml.consistent, false);
    assert.equal(m.readerHtml.okSamples, 2);

    const flipped = await measure({ browser: original(), readerHtml: round => (round === 1 ? compact() : status(503)), readerMarkdown: markdown() }, ["--rounds", "2"], 4);
    assert.equal(flipped.readerHtmlVsBrowser.classification, "mismatch");
    assert.deepEqual(flipped.readerHtml.statuses, [200, 503]);
  });
});

describe("header rules", () => {
  /** [what, header changes, expected issues]; the page is otherwise valid. */
  const HTML_VARIANT = [
    ["no Vary", { vary: null }, ["variant_missing_vary_user_agent"]],
    ["Vary without User-Agent", { vary: "Accept, X-User-Agent" }, ["variant_missing_vary_user_agent"]],
    ["public", { "cache-control": "public, max-age=300" }, ["variant_not_private_no_store"]],
    ["private alone", { "cache-control": "private" }, ["variant_not_private_no_store"]],
    ["contradictory", { "cache-control": "private, no-store, s-maxage=60" }, ["variant_contradictory_cache_control"]],
    ["missing Cache-Control", { "cache-control": null }, ["variant_cache_control_missing"]],
    ["malformed Cache-Control", { "cache-control": 'private, no-store, x="' }, ["variant_cache_control_malformed"]],
    ["x-vercel-cache HIT", { "x-vercel-cache": "HIT" }, ["variant_served_from_shared_cache"]],
    ["cf-cache-status REVALIDATED", { "cf-cache-status": "REVALIDATED" }, ["variant_served_from_shared_cache"]],
    ["CloudFront refresh hit", { "x-cache": "RefreshHit from cloudfront" }, ["variant_served_from_shared_cache"]],
    ["non-zero Age", { age: "42" }, ["variant_served_from_shared_cache"]],
    ["malformed Age", { age: "soon" }, ["variant_served_from_shared_cache"]],
    ["CDN override", { "cdn-cache-control": "max-age=60" }, ["variant_cdn_cache_override"]],
    ["Set-Cookie", { "set-cookie": "a=b" }, ["variant_set_cookie"]],
    ["signed", { "signature-input": "sig1=()" }, ["variant_signed"]],
    ["zero Age and a miss", { age: "0", "x-vercel-cache": "MISS", "x-cache": "Miss from cloudfront" }, []],
    ["Vary: *", { vary: "*" }, []],
  ];
  const MARKDOWN_VARIANT = [
    ["contradictory", { "cache-control": "public, no-store" }, ["variant_contradictory_cache_control", "variant_not_private_no_store"]],
    ["missing Cache-Control", { "cache-control": null }, ["variant_cache_control_missing"]],
    ["private from a shared cache", { age: "7" }, ["variant_served_from_shared_cache"]],
    ["private with a CDN override", { "surrogate-control": "max-age=60" }, ["variant_cdn_cache_override"]],
    ["malformed CDN header", { "cache-control": "public", "cdn-cache-control": "=" }, ["variant_cdn_cache_control_malformed", "variant_not_private_no_store"]],
    ["Set-Cookie", { "set-cookie": "a=b" }, ["variant_set_cookie"]],
    ["signed", { signature: "sig1=:AA==:" }, ["variant_signed"]],
  ];
  const BASELINE = [
    ["private", { "cache-control": "private, no-store" }, ["baseline_forbids_shared_cache"]],
    ["malformed Cache-Control", { "cache-control": "public, =" }, ["baseline_cache_control_malformed"]],
    ["Set-Cookie", { "set-cookie": "a=b" }, ["baseline_set_cookie"]],
    ["signed", { signature: "sig1=:AA==:" }, ["baseline_signed"]],
    ["CDN no-store", { "vercel-cdn-cache-control": "no-store" }, ["baseline_cdn_cache_control_forbidden"]],
    ["malformed CDN header", { "edge-control": '"' }, ["baseline_cdn_cache_control_malformed"]],
  ];

  const check = async (m, key, side, issues) => {
    const comparison = m[key];
    assert.equal(comparison.classification, issues.length ? "unknown" : "served_savings");
    assert.equal(comparison.savingsClaimed, issues.length === 0);
    assert.deepEqual(comparison.cacheValidation[side], issues);
    assert.deepEqual(comparison.cacheValidation.issues, issues);
    assert.ok(comparison.wireBytes.saved > 0, "observed bytes are still shown");
    const text = (await summarize(m.url))[key];
    includes(text, `Header checks ${issues.length ? `failed: ${issues.map(code => ISSUE_LABELS[code]).join("; ")}` : "passed"}`);
    if (issues.length) includes(text, "Result Unverified (header checks failed; no savings claimed)", signedRow("Wire bytes", comparison.wireBytes, "unverified"));
  };
  for (const [name, over, issues] of HTML_VARIANT) {
    test(`compact HTML, ${name}: ${issues.join(", ") || "valid"}`, async () => {
      await check(await measure({ browser: original(), readerHtml: compact(over), readerMarkdown: markdown() }), "readerHtmlVsBrowser", "variantIssues", issues);
    });
  }
  for (const [name, over, issues] of MARKDOWN_VARIANT) {
    test(`Markdown, ${name}: ${issues.join(", ")}`, async () => {
      await check(await measure({ browser: original(), readerHtml: compact(), readerMarkdown: markdown(over) }), "readerMarkdownVsBrowser", "variantIssues", issues);
    });
  }
  for (const [name, over, issues] of BASELINE) {
    test(`browser page, ${name}: ${issues.join(", ")}`, async () => {
      const m = await measure({ browser: original(over), readerHtml: compact(), readerMarkdown: markdown() });
      await check(m, "readerHtmlVsBrowser", "baselineIssues", issues);
      await check(m, "readerMarkdownVsBrowser", "baselineIssues", issues);
    });
  }

  test("an empty variant never counts as savings", async () => {
    const m = await measure({ browser: original(), readerHtml: page(Buffer.alloc(0), PRIVATE_HTML, "identity"), readerMarkdown: markdown() });
    assert.equal(m.readerHtmlVsBrowser.classification, "unknown");
    assert.deepEqual(m.readerHtmlVsBrowser.cacheValidation.issues, ["variant_empty_body"]);
    includes((await summarize(m.url)).readerHtmlVsBrowser, ISSUE_LABELS.variant_empty_body);
    const empty = await measure({ browser: page(Buffer.alloc(0), PUBLIC, "identity"), readerHtml: compact(), readerMarkdown: markdown() });
    assert.deepEqual(empty.readerHtmlVsBrowser.cacheValidation.issues, ["baseline_empty_body"]);
    assert.equal(empty.readerHtmlVsBrowser.wireBytes.percentSaved, null);
    const wire = num(compact().wire.length);
    includes((await summarize(empty.url)).readerHtmlVsBrowser, ISSUE_LABELS.baseline_empty_body, `Wire bytes 0 -> ${wire} (+${wire} bytes, unverified)`);
  });
});

describe("roles come from the probe", () => {
  const COMPARISONS = Object.keys(TITLES);
  const PASSTHROUGH_PRIVATE = { "cache-control": "private, no-store", vary: "User-Agent, Accept" };

  test("a private copy of the original page for the HTML reader is a valid variant", async () => {
    const m = await measure({ browser: original(), readerHtml: original(PASSTHROUGH_PRIVATE), readerMarkdown: markdown({ vary: "Accept" }) });
    assert.deepEqual(m.browser.rounds[0].cacheValidation, { role: "baseline", valid: true, issues: [], isolation: null });
    assert.deepEqual(m.readerHtml.rounds[0].cacheValidation, { role: "variant", valid: true, issues: [], isolation: null });
    assert.deepEqual(m.readerMarkdown.rounds[0].cacheValidation, { role: "variant", valid: true, issues: [], isolation: "private_no_store" });
    assert.equal(m.readerHtmlVsBrowser.classification, "passthrough");
    for (const key of ["readerMarkdownVsReaderHtml", "readerMarkdownVsBrowser"]) {
      assert.equal(m[key].classification, "served_savings");
      assert.equal(m[key].savingsClaimed, true);
    }
    const text = await summarize(m.url);
    for (const key of COMPARISONS) assert.match(text[key], /Header checks passed$/);
  });

  for (const [name, over, issues] of [
    ["public", {}, []],
    ["Set-Cookie", { "set-cookie": "a=b" }, ["variant_set_cookie"]],
    ["signed", { signature: "sig1=:AA==:" }, ["variant_signed"]],
    ["malformed Cache-Control", { "cache-control": "public, =" }, ["variant_cache_control_malformed"]],
    ["malformed CDN header", { "cdn-cache-control": "=" }, ["variant_cdn_cache_control_malformed"]],
    ["contradictory", { "cache-control": "public, no-store" }, ["variant_contradictory_cache_control"]],
    ["private with a CDN override", { ...PASSTHROUGH_PRIVATE, "cdn-cache-control": "max-age=60" }, ["variant_cdn_cache_override"]],
    ["private from a shared cache", { ...PASSTHROUGH_PRIVATE, age: "7" }, ["variant_served_from_shared_cache"]],
  ]) {
    test(`the original page sent to a reader, ${name}: ${issues.join(", ") || "valid"}, never blamed on the browser`, async () => {
      const m = await measure({ browser: original(), readerHtml: original(over), readerMarkdown: original(over) });
      const text = await summarize(m.url);
      for (const probe of [m.readerHtml, m.readerMarkdown]) {
        assert.deepEqual(probe.rounds[0].cacheValidation, { role: "variant", valid: issues.length === 0, issues, isolation: null });
      }
      for (const [key, classification] of [["readerHtmlVsBrowser", "passthrough"], ["readerMarkdownVsBrowser", "unserved"]]) {
        assert.equal(m[key].classification, classification);
        assert.deepEqual(m[key].cacheValidation.baselineIssues, []);
        assert.deepEqual(m[key].cacheValidation.variantIssues, issues);
      }
      for (const key of COMPARISONS) {
        includes(text[key], `Header checks ${issues.length ? `failed: ${issues.map(code => ISSUE_LABELS[code]).join("; ")}` : "passed"}`);
        assert.doesNotMatch(text[key], /browser page|browser Cache-Control|browser CDN/);
      }
    });
  }

  const publicMarkdown = over => page(MD, { ...PUBLIC_MD, ...over });
  const NOTE = "The browser request received Markdown instead of HTML";

  test("a browser that gets Markdown is not checked and no comparison claims anything", async () => {
    const m = await measure({ browser: publicMarkdown({ vary: null }), readerHtml: compact(), readerMarkdown: markdown() });
    assert.deepEqual(m.browser.rounds[0].cacheValidation, { role: null, valid: null, issues: [], isolation: null });
    assert.deepEqual(m.browser.cacheValidation, { valid: null, issues: [], isolation: null });
    const text = await summarize(m.url);
    for (const key of COMPARISONS) {
      const c = m[key];
      assert.equal(c.classification, "skipped");
      assert.equal(c.reason, "baseline_returned_markdown");
      assert.equal(c.savingsClaimed, false);
      assert.deepEqual([c.wireBytes, c.decodedBytes, c.latencyMs], [null, null, null]);
      assert.deepEqual(c.cacheValidation.baselineIssues, []);
      includes(text[key], "Result Skipped (browser received Markdown instead of HTML)");
    }
    assert.equal(m.readerMarkdownVsReaderHtml.markdownServed, true);
    assert.doesNotMatch(text.stdout, /verified savings|observed savings|saved/i);
    includes(unwrap(text.stdout), NOTE);
  });

  test("a browser that gets Markdown in only some rounds claims nothing either", async () => {
    for (const markdownRound of [0, 1]) {
      const m = await measure(
        { browser: round => (round % 2 === markdownRound ? publicMarkdown() : original()), readerHtml: compact(), readerMarkdown: markdown() },
        ["--rounds", "2"],
      );
      for (const key of ["readerHtmlVsBrowser", "readerMarkdownVsBrowser"]) {
        assert.equal(m[key].classification, "mismatch");
        assert.equal(m[key].reason, "inconsistent_rounds");
        assert.deepEqual(m[key].inconsistencies, ["media_type", "body", "header_checks"]);
      }
      assert.equal(m.readerMarkdownVsReaderHtml.classification, "skipped");
      assert.equal(m.readerMarkdownVsReaderHtml.reason, "baseline_returned_markdown");
      for (const key of COMPARISONS) {
        assert.equal(m[key].savingsClaimed, false);
        assert.equal(m[key].wireBytes, null);
      }
      const text = await summarize(m.url, ["--rounds", "2"]);
      assert.doesNotMatch(text.stdout, /verified savings|observed savings|saved/i);
      includes(unwrap(text.stdout), NOTE, "Varies: Browser: media type, body, header checks changed between rounds");
    }
  });

  test("a browser that gets Markdown once and fails once claims nothing either", async () => {
    const m = await measure({ browser: round => (round % 2 ? publicMarkdown() : status(500)), readerHtml: compact(), readerMarkdown: markdown() }, ["--rounds", "2"], 4);
    assert.deepEqual(COMPARISONS.map(key => m[key].reason), ["baseline_failed", "baseline_failed", "baseline_returned_markdown"]);
    for (const key of COMPARISONS) assert.equal(m[key].savingsClaimed, false);
  });

  const NOT_PRIVATE = ["variant_not_private_no_store"];
  for (const [name, site, issues] of [
    ["public, Vary: User-Agent, Accept", { readerMarkdown: publicMarkdown({ vary: "User-Agent, Accept" }) }, NOT_PRIVATE],
    ["public, Vary: *", { readerMarkdown: publicMarkdown({ vary: "*" }) }, NOT_PRIVATE],
    ["public, reader HTML differs from the browser's", { readerHtml: compact(), readerMarkdown: publicMarkdown() }, NOT_PRIVATE],
    ["public, browser page has Vary: User-Agent", { browser: original({ vary: "User-Agent" }), readerMarkdown: publicMarkdown() }, NOT_PRIVATE],
    ["public, browser page has Vary: *", { browser: original({ vary: "*" }), readerMarkdown: publicMarkdown() }, NOT_PRIVATE],
    ["public, reader HTML has Vary: User-Agent", { readerHtml: original({ vary: "Accept, user-agent" }), readerMarkdown: publicMarkdown() }, NOT_PRIVATE],
    ["private alone", { readerMarkdown: publicMarkdown({ "cache-control": "private" }) }, NOT_PRIVATE],
    ["no-store alone", { readerMarkdown: publicMarkdown({ "cache-control": "no-store" }) }, NOT_PRIVATE],
    ["no known caching directive", { readerMarkdown: publicMarkdown({ "cache-control": "foo=bar" }) }, NOT_PRIVATE],
    ...[",", ", , ", "", null].map(value => [`Cache-Control ${JSON.stringify(value)}`, { readerMarkdown: publicMarkdown({ "cache-control": value }) }, ["variant_cache_control_missing"]]),
    ...["=", 'private, x="'].map(value => [`Cache-Control ${value}`, { readerMarkdown: publicMarkdown({ "cache-control": value }) }, ["variant_cache_control_malformed"]]),
  ]) {
    test(`Markdown, ${name}: ${issues.join(", ")}`, async () => {
      const m = await measure({ browser: original(), readerHtml: original(), ...site });
      assert.deepEqual(m.readerMarkdown.cacheValidation, { valid: false, issues, isolation: null });
      const text = await summarize(m.url);
      for (const key of ["readerMarkdownVsBrowser", "readerMarkdownVsReaderHtml"]) {
        assert.equal(m[key].classification, "unknown");
        assert.equal(m[key].savingsClaimed, false);
        assert.deepEqual(m[key].cacheValidation.variantIssues, issues);
        includes(text[key], `Header checks failed: ${issues.map(code => ISSUE_LABELS[code]).join("; ")}`);
      }
    });
  }

  for (const [value, issue] of [
    ...[",", ", , ", "", null].map(value => [value, "variant_cache_control_missing"]),
    ...["=", 'private, x="'].map(value => [value, "variant_cache_control_malformed"]),
  ]) {
    test(`compact HTML, Cache-Control ${JSON.stringify(value)}: ${issue}`, async () => {
      const m = await measure({ browser: original(), readerHtml: compact({ "cache-control": value, vary: "User-Agent" }), readerMarkdown: markdown() });
      assert.deepEqual(m.readerHtml.cacheValidation, { valid: false, issues: [issue], isolation: null });
      assert.equal(m.readerHtmlVsBrowser.classification, "unknown");
      assert.equal(m.readerHtmlVsBrowser.savingsClaimed, false);
    });
  }

  test("public Markdown savings are reported as observed, with the assumption they rest on", async () => {
    for (const value of ["public", "max-age=60", "s-maxage=60", "no-cache"]) {
      const m = await measure({ browser: original(), readerHtml: original(), readerMarkdown: publicMarkdown({ "cache-control": value }) });
      const text = await summarize(m.url);
      for (const key of ["readerMarkdownVsBrowser", "readerMarkdownVsReaderHtml"]) {
        assert.equal(m[key].classification, "served_savings");
        assert.equal(m[key].savingsClaimed, true);
        assert.equal(m[key].cacheValidation.isolation, "public_vary_accept");
        includes(
          text[key],
          "Result Observed savings (public Vary: Accept; assumes Accept-only delivery)",
          signedRow("Wire bytes", m[key].wireBytes, "public Vary: Accept"),
          signedRow("Decoded bytes", m[key].decodedBytes),
          "Header checks passed (public Vary: Accept; assumes not gated by User-Agent)",
        );
      }
      assert.doesNotMatch(text.stdout, /verified savings|saved|smaller/i);
      includes(unwrap(text.stdout), "Public Markdown with Vary: Accept was requested only with a reader User-Agent. It is safe for shared caches only if delivery does not depend on User-Agent.");
    }
  });
});

describe("changes between rounds", () => {
  const TWO = ["--rounds", "2"];
  const MARKDOWN_COMPARISONS = ["readerMarkdownVsBrowser", "readerMarkdownVsReaderHtml"];

  test("consistent rounds list no changes", async () => {
    const m = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: markdown() }, TWO);
    for (const group of [m.browser, m.readerHtml, m.readerMarkdown]) assert.deepEqual([group.consistent, group.inconsistencies], [true, []]);
    for (const key of Object.keys(TITLES)) assert.deepEqual(m[key].inconsistencies, []);
    assert.doesNotMatch((await summarize(m.url, TWO)).stdout, /varies/i);
  });

  test("cache isolation that alternates on the same Markdown is a named mismatch", async () => {
    const m = await measure(
      { browser: original(), readerHtml: original(), readerMarkdown: round => (round % 2 ? markdown({ vary: "Accept" }) : page(MD, { ...PUBLIC_MD, "content-type": PRIVATE_MD["content-type"] })) },
      TWO,
    );
    assert.deepEqual(m.readerMarkdown.rounds.map(r => r.cacheValidation.isolation), ["private_no_store", "public_vary_accept"]);
    assert.equal(m.readerMarkdown.consistent, false);
    assert.deepEqual(m.readerMarkdown.inconsistencies, ["cache_isolation"]);
    assert.deepEqual(m.readerMarkdown.cacheValidation, { valid: true, issues: [], isolation: null });
    const text = await summarize(m.url, TWO);
    for (const key of MARKDOWN_COMPARISONS) {
      assert.equal(m[key].classification, "mismatch");
      assert.equal(m[key].reason, "inconsistent_rounds");
      assert.deepEqual(m[key].inconsistencies, ["cache_isolation"]);
      assert.equal(m[key].savingsClaimed, false);
      assert.equal(m[key].wireBytes, null);
      includes(text[key], "Result Mismatch (changed between rounds: cache isolation)", "Header checks varies between rounds (cache isolation changed)");
      assert.doesNotMatch(text[key], /passed/);
    }
    includes(text.probes, "Varies: Reader Markdown: cache isolation changed between rounds");
    // Only the row that changed says so.
    assert.match(text.stdout, /\n {2}Media type {5}text\/html {12}text\/html {12}text\/markdown\n/);
    assert.match(text.stdout, /\n {2}Encoding {7}br \(verified\) {8}br \(verified\) {8}br \(verified\)\n/);
    assert.match(text.stdout, /\n {2}Header checks {2}passed {15}passed {15}varies\n/);
  });

  test("every kind of change is named, in a fixed order, and still fits 80 columns", async () => {
    const m = await measure(
      { browser: original(), readerHtml: round => (round % 2 ? compact() : { wire: COMPACT, headers: { "content-encoding": "zstd" } }), readerMarkdown: round => (round % 2 ? markdown() : status(503)) },
      TWO,
      4,
    );
    assert.deepEqual(m.readerHtml.inconsistencies, ["error", "media_type", "encoding", "body", "header_checks", "cache_isolation"]);
    assert.deepEqual(m.readerMarkdown.inconsistencies, ["status", "media_type", "encoding", "body", "header_checks", "cache_isolation"]);
    const text = await summarize(m.url, TWO, 4);
    includes(
      text.probes,
      "Varies: Reader HTML: error, media type, encoding, body, header checks, cache isolation changed between rounds",
      "Varies: Reader Markdown: status, media type, encoding, body, header checks, cache isolation changed between rounds",
    );
    includes(text.readerMarkdownVsBrowser, "Header checks varies between rounds (header checks, cache isolation changed)");
  });

  test("a changed encoding alone is a mismatch", async () => {
    const m = await measure({ browser: original(), readerHtml: round => compact({}, round % 2 ? "br" : "gzip"), readerMarkdown: markdown() }, TWO);
    assert.deepEqual(m.readerHtml.inconsistencies, ["encoding"]);
    assert.equal(m.readerHtmlVsBrowser.reason, "inconsistent_rounds");
    includes((await summarize(m.url, TWO)).readerHtmlVsBrowser, "Result Mismatch (changed between rounds: encoding)", "Header checks passed");
  });

  test("an HTML fallback that alternates between pages has no single target", async () => {
    const m = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: round => (round % 2 ? compact() : original()) }, TWO);
    const text = await summarize(m.url, TWO);
    for (const key of MARKDOWN_COMPARISONS) {
      assert.equal(m[key].classification, "mismatch");
      assert.equal(m[key].reason, "inconsistent_rounds");
      assert.equal(m[key].markdownFallback, true);
      assert.equal(m[key].fallbackTarget, "inconsistent");
      includes(text[key], "Markdown Actual HTML fallback (changed between rounds)");
    }
    assert.doesNotMatch(text.stdout, /different HTML page/);
  });

  test("Markdown in one round and HTML in the next is neither served nor a fallback", async () => {
    const m = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: round => (round % 2 ? markdown() : compact()) }, TWO);
    for (const key of MARKDOWN_COMPARISONS) {
      const { classification, markdownServed, markdownFallback, fallbackTarget, inconsistencies } = m[key];
      assert.deepEqual({ classification, markdownServed, markdownFallback, fallbackTarget }, { classification: "mismatch", markdownServed: false, markdownFallback: false, fallbackTarget: null });
      assert.deepEqual(inconsistencies, ["media_type", "body"]);
    }
  });

  for (const [name, site, target, label] of [
    ["both baselines failed", { browser: status(500), readerHtml: status(500), readerMarkdown: compact() }, "unknown", "baseline unavailable to compare"],
    ["browser failed, no match", { browser: status(500), readerHtml: compact(), readerMarkdown: original() }, "unknown", "baseline unavailable to compare"],
    ["reader HTML failed, no match", { browser: original(), readerHtml: status(500), readerMarkdown: compact() }, "unknown", "baseline unavailable to compare"],
    ["browser failed, reader HTML matches", { browser: status(500), readerHtml: compact(), readerMarkdown: compact() }, "reader_html", "matches Reader HTML"],
  ]) {
    test(`fallback target, ${name}: ${target}`, async () => {
      const m = await measure(site, [], 4);
      assert.equal(m.readerMarkdownVsBrowser.markdownFallback, true);
      assert.equal(m.readerMarkdownVsBrowser.fallbackTarget, target);
      const text = await summarize(m.url, [], 4);
      includes(text.readerMarkdownVsBrowser, `Markdown Actual HTML fallback (${label})`);
      assert.doesNotMatch(text.stdout, /different HTML page/);
    });
  }

  test("baselines that change between rounds cannot prove a different page", async () => {
    const third = page(Buffer.from("<p>third page</p>"), PRIVATE_HTML);
    const m = await measure({ browser: original(), readerHtml: round => (round % 2 ? compact() : original()), readerMarkdown: third }, TWO);
    assert.equal(m.readerMarkdownVsBrowser.fallbackTarget, "unknown");
  });
});

describe("broken responses", () => {
  const withEncoding = (wire, encoding) => ({ wire, headers: { ...PRIVATE_HTML, ...(encoding === undefined ? {} : { "content-encoding": encoding }) } });
  const corrupt = wire => Buffer.concat([wire.subarray(0, 40), Buffer.alloc(40, 0xff), wire.subarray(80)]);

  const CASES = [
    ["corrupt gzip", withEncoding(corrupt(gzipSync(COMPACT)), "gzip"), "content_decoding_failed"],
    ["corrupt br", withEncoding(corrupt(brotliCompressSync(COMPACT)), "br"), "content_decoding_failed"],
    ["cut-off gzip", withEncoding(gzipSync(COMPACT).subarray(0, -20), "gzip"), "content_decoding_failed"],
    ["plain HTML declared as br", withEncoding(COMPACT, "br"), "content_decoding_failed"],
    ["empty gzip body", withEncoding(Buffer.alloc(0), "gzip"), "content_decoding_failed"],
    ["deflate", withEncoding(deflateSync(COMPACT), "deflate"), "unsupported_content_encoding"],
    ["zstd", withEncoding(COMPACT, "zstd"), "unsupported_content_encoding"],
    ["five codings", withEncoding(COMPACT, "identity, identity, identity, identity, identity"), "unsupported_content_encoding"],
    ["blank Content-Encoding", withEncoding(COMPACT, ""), "malformed_content_encoding"],
    ["empty coding", withEncoding(gzipSync(COMPACT), ", gzip"), "malformed_content_encoding"],
    ["undeclared gzip", withEncoding(gzipSync(COMPACT)), "undeclared_compression"],
    ["gzip applied twice, declared once", withEncoding(gzipSync(gzipSync(COMPACT)), "gzip"), "undeclared_compression"],
  ];
  // Node 22.15 and later.
  if (zlib.zstdCompressSync) CASES.push(["undeclared zstd", withEncoding(zlib.zstdCompressSync(COMPACT)), "undeclared_compression"]);

  for (const [name, response, code] of CASES) {
    test(`${name}: ${code}`, async () => {
      const m = await measure({ browser: original(), readerHtml: response, readerMarkdown: markdown() }, [], 4);
      assert.equal(m.readerHtml.rounds[0].error.code, code);
      assert.equal(m.readerHtml.rounds[0].status, 200);
      assert.equal(m.readerHtml.encoding.verified, false);
      assert.equal(m.readerHtml.rounds[0].bytes.wire, response.wire.length);
      assert.equal(m.readerHtml.rounds[0].bytes.decoded, null);
      assert.equal(m.readerHtml.wireBytes, null);
      assert.equal(m.readerHtmlVsBrowser.classification, "error");
      assert.equal(m.readerHtmlVsBrowser.reason, code);
      assert.equal(m.readerHtmlVsBrowser.wireBytes, null);
      assert.equal(m.readerMarkdownVsBrowser.classification, "served_savings", "the other comparison still works");
      const text = await summarize(m.url, [], 4);
      includes(text.readerHtmlVsBrowser, `Result Error (${REASON_LABELS[code]})`);
      includes(text.probes, `Problem: Reader HTML: ${REASON_LABELS[code]}`);
    });
  }

  /** Answer every request with these exact bytes, then close. */
  const rawServer = text =>
    listen(net.createServer(socket => {
      socket.on("error", () => {});
      socket.once("data", () => socket.end(text));
    }));
  for (const [name, text, code] of [
    ["fewer bytes than Content-Length", "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 50\r\n\r\nhello", "truncated_response"],
    ["an unfinished chunked body", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n", "truncated_response"],
    ["more bytes than Content-Length", "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 5\r\n\r\nhelloWORLD", "content_length_mismatch"],
    ["malformed Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: secret-abc\r\n\r\nhello", "content_length_malformed"],
    ["not HTTP", "secret greeting\r\n\r\n", "invalid_http_response"],
  ]) {
    test(`${name}: ${code}`, async () => {
      const url = await rawServer(text);
      const { code: exit, stdout } = await run([url, "--json"]);
      assert.equal(exit, 4);
      for (const probe of Object.values(JSON.parse(stdout).probes)) assert.deepEqual(probe.problems, [code]);
      assert.doesNotMatch(stdout, /secret|hello/);
      const summary = await summarize(url, [], 4);
      assert.doesNotMatch(summary.stdout, /secret|hello/);
      includes(summary.probes, `Problem: Browser: ${REASON_LABELS[code]}`);
    });
  }

  test("a refused connection is a network error without the address", async () => {
    const server = net.createServer();
    const url = await listen(server);
    await new Promise(resolve => server.close(resolve));
    const { code, stdout } = await run([url, "--json"]);
    assert.equal(code, 4);
    const report = JSON.parse(stdout);
    assert.deepEqual(report.probes.browser.rounds[0].error, { code: "network_error", message: "network error (ECONNREFUSED)" });
    assert.deepEqual(report.probes.browser.statuses, [null]);
    assert.doesNotMatch(stdout, /127\.0\.0\.1/);
    includes((await summarize(url, [], 4)).readerHtmlVsBrowser, `Result Error (${REASON_LABELS.network_error})`);
  });

  test("a body over --max-bytes is refused, declared or streamed", async () => {
    let written = 0;
    const m = await measure({
      browser: original({}, "identity"), // over the limit by Content-Length
      readerHtml: raw((req, res) => {
        res.writeHead(200, PRIVATE_HTML);
        const timer = setInterval(() => {
          written += 1000;
          res.write("x".repeat(1000));
        }, 2);
        res.on("close", () => clearInterval(timer));
      }),
      readerMarkdown: page(Buffer.from("# ok"), PRIVATE_MD),
    }, ["--max-bytes", "4096"], 4);
    for (const probe of [m.browser, m.readerHtml]) {
      assert.deepEqual(probe.problems, ["wire_body_too_large"]);
      assert.deepEqual(probe.statuses, [200]);
      assert.equal(probe.mediaType, "text/html");
    }
    assert.equal(m.browser.rounds[0].bytes.wire, null, "refused before reading");
    assert.ok(m.readerHtml.rounds[0].bytes.wire > 4096);
    assert.ok(written < 1_000_000, "the endless body was cut off");
    assert.equal(m.readerMarkdown.okSamples, 1);
    includes((await summarize(m.url, ["--max-bytes", "4096"], 4)).probes, `Problem: Browser: ${REASON_LABELS.wire_body_too_large}`);
  });

  test("a small body that inflates past the decoded limit is refused", async () => {
    const zeros = Buffer.alloc(4096 * 4 + 1);
    const m = await measure({
      browser: page(zeros, PUBLIC, "gzip"),
      readerHtml: page(zeros, PRIVATE_HTML, "br"),
      readerMarkdown: page(zeros.subarray(1), PRIVATE_MD, "gzip"), // exactly at the limit
    }, ["--max-bytes", "4096"], 4);
    assert.equal(m.report.limits.maxDecodedBytes, 16_384);
    assert.deepEqual(m.browser.problems, ["decoded_body_too_large"]);
    assert.deepEqual(m.readerHtml.problems, ["decoded_body_too_large"]);
    assert.equal(m.readerMarkdown.decodedBytes.p50, 16_384);
    includes((await summarize(m.url, ["--max-bytes", "4096"], 4)).probes, `Problem: Browser: ${REASON_LABELS.decoded_body_too_large}`);
  });

  test("a redirect is reported, not followed, and its target never shown", async () => {
    for (const code of [301, 302, 308]) {
      const redirect = status(code, { location: "/secret-target?token=abc" });
      const m = await measure({ browser: original(), readerHtml: redirect, readerMarkdown: redirect }, [], 4);
      assert.equal(m.readerHtmlVsBrowser.classification, "status_error");
      assert.equal(m.readerHtmlVsBrowser.reason, "redirect");
      assert.deepEqual(m.readerHtml.statuses, [code]);
      assert.equal(m.requests.length, 3);
      includes((await summarize(m.url, [], 4)).readerHtmlVsBrowser, `Result Status error (${REASON_LABELS.redirect})`);
      assert.doesNotMatch(JSON.stringify(m.report), /secret-target|token=/);
    }
  });

  test("status errors keep refusals apart from missing pages and server failures", async () => {
    for (const [code, reason] of [[401, "auth_required"], [403, "access_denied"], [404, "http_4xx"], [406, "http_4xx"], [500, "http_5xx"], [204, "status_not_200"]]) {
      const m = await measure({ browser: original(), readerHtml: { ...status(code), wire: undefined }, readerMarkdown: markdown() }, [], 4);
      assert.equal(m.readerHtmlVsBrowser.classification, "status_error");
      assert.equal(m.readerHtmlVsBrowser.reason, reason);
      const text = await summarize(m.url, [], 4);
      includes(text.readerHtmlVsBrowser, `Result Status error (${REASON_LABELS[reason]})`);
      includes(text.probes, `Problem: Reader HTML: ${REASON_LABELS[reason]}`);
      assert.equal(m.report.notes.some(note => note.startsWith("A 401 or 403")), code === 401 || code === 403);
    }
  });

  test("a slow response times out before or during the body", async () => {
    let closed = 0;
    const m = await measure({
      browser: original(),
      readerHtml: raw((req, res) => { res.on("close", () => closed++); }),
      readerMarkdown: raw((req, res) => {
        res.on("close", () => closed++);
        res.writeHead(200, PRIVATE_MD);
        res.write("# partial");
      }),
    }, ["--timeout-ms", "150"], 4);
    assert.deepEqual(m.readerHtml.problems, ["timeout"]);
    assert.deepEqual(m.readerHtml.statuses, [null]);
    assert.deepEqual(m.readerMarkdown.problems, ["timeout"]);
    assert.deepEqual(m.readerMarkdown.statuses, [200]);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(closed, 2, "both connections were closed");
    includes((await summarize(m.url, ["--timeout-ms", "150"], 4)).readerHtmlVsBrowser, `Result Error (${REASON_LABELS.timeout})`);
  });
});

describe("rounds and timing", () => {
  test("p50, p95 and deltas come from the measured samples", async () => {
    // Headers after `first` ms, the body `rest` ms later.
    const delayed = ({ wire, headers }, first, rest) => raw((req, res) => {
      setTimeout(() => {
        res.writeHead(200, headers);
        res.flushHeaders();
        setTimeout(() => res.end(wire), rest);
      }, first);
    });
    const m = await measure({ browser: delayed(original(), 80, 60), readerHtml: compact(), readerMarkdown: markdown() }, ["--rounds", "3"]);
    for (const probe of [m.browser, m.readerHtml, m.readerMarkdown]) {
      assert.equal(probe.samples, 3);
      assert.equal(probe.okSamples, 3);
      assert.equal(probe.consistent, true);
      for (const key of ["ttfbMs", "totalMs"]) {
        const [min, median, max] = probe.rounds.map(r => r[key]).sort((a, b) => a - b);
        assert.deepEqual(probe[key], { p50: median, p95: max, min, max });
      }
      for (const { ttfbMs, totalMs } of probe.rounds) {
        assert.ok(totalMs >= ttfbMs && ttfbMs > 0);
        assert.equal(ttfbMs, Math.round(ttfbMs * 100) / 100);
      }
    }
    // Timers may fire about 1 ms early.
    assert.ok(m.browser.ttfbMs.min >= 78 && m.browser.totalMs.min >= 136, JSON.stringify(m.browser.totalMs));
    const { latencyMs } = m.readerHtmlVsBrowser;
    const delta = (key, p) => Math.round((m.readerHtml[key][p] - m.browser[key][p]) * 100) / 100;
    assert.deepEqual(latencyMs, {
      ttfbDeltaP50: delta("ttfbMs", "p50"), ttfbDeltaP95: delta("ttfbMs", "p95"),
      totalDeltaP50: delta("totalMs", "p50"), totalDeltaP95: delta("totalMs", "p95"),
    });
    assert.ok(latencyMs.ttfbDeltaP50 < 0 && latencyMs.totalDeltaP50 < 0);
    assert.ok(!m.report.notes.some(note => note.startsWith("One round")));
  });

  test("with two rounds p50 is the mean and p95 the larger sample; one round is noted", async () => {
    const site = { browser: original(), readerHtml: compact(), readerMarkdown: markdown() };
    const { browser } = await measure(site, ["--rounds=2"]);
    const [a, b] = browser.rounds.map(r => r.totalMs);
    assert.equal(browser.totalMs.p95, Math.max(a, b));
    assert.ok(Math.abs(browser.totalMs.p50 - (a + b) / 2) <= 0.0051);
    const one = await measure(site);
    assert.equal(one.browser.totalMs.p50, one.browser.totalMs.p95);
    assert.ok(one.report.notes.some(note => note.startsWith("One round")));
  });
});

describe("privacy", () => {
  test("neither output holds hosts, raw header values, bodies or control characters", async () => {
    const SECRET = "s3ntinel";
    const secretHeaders = {
      "set-cookie": `session=${SECRET}-cookie`, location: `https://${SECRET}.example/`, etag: `"${SECRET}-etag"`, server: `${SECRET}-server`,
      "x-request-id": `${SECRET}-request`, "cf-ray": `${SECRET}-ray`, "x-vercel-id": `${SECRET}-vercel`, "x-custom-secret": `${SECRET}-custom`,
      vary: `User-Agent, X-${SECRET}`, "cache-control": `private, no-store, x-${SECRET}="${SECRET}"`, "x-cache": `HIT ${SECRET}`, age: SECRET,
    };
    const body = Buffer.from(`<p>\u001b[31m${SECRET}-body</p>`);
    const site = {
      browser: page(Buffer.concat([ORIGINAL, body]), { ...PUBLIC, ...secretHeaders, "content-type": `text/html; charset=${SECRET}` }),
      readerHtml: page(body, { ...PRIVATE_HTML, ...secretHeaders }),
      readerMarkdown: page(body, { ...PRIVATE_MD, ...secretHeaders, "content-type": `text/markdown; charset=${SECRET}; x=${SECRET}` }),
    };
    const failing = {
      browser: { ...site.browser, status: 302 },
      readerHtml: { wire: body, headers: { ...secretHeaders, "content-encoding": SECRET } },
      readerMarkdown: { wire: body, headers: { ...secretHeaders, "content-type": SECRET, "content-encoding": "gzip" } },
    };
    for (const [pages, expected] of [[site, 0], [failing, 4]]) {
      const { url } = await serve(pages);
      const { host, port } = new URL(url);
      for (const args of [[url], [url, "--json"], [url, "--user-agent", `Claude-User/1.0 (${SECRET})`]]) {
        const { code, stdout, stderr } = await run(args);
        assert.equal(code, expected);
        const text = stdout + stderr;
        for (const banned of [SECRET, host, `:${port}`, "127.0.0.1", "http://", "https://"]) assert.ok(!text.includes(banned), `${banned} leaked:\n${text}`);
        assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
        assert.ok(text.includes("/pricing"));
      }
    }
    const { report } = await measure(site);
    assert.equal(report.probes.browser.rounds[0].headers["set-cookie"], "present");
    assert.equal(report.probes.readerMarkdown.rounds[0].headers["content-type"], "text/markdown; charset=unsupported");
  });

  test("token-like path segments are redacted", async () => {
    const token = "0123456789abcdef0123456789abcdef";
    const { url } = await serve({ browser: original(), readerHtml: compact(), readerMarkdown: markdown() });
    for (const args of [[], ["--json"]]) {
      const { code, stdout } = await run([`${url}/${token}/page`, ...args]);
      assert.equal(code, 0);
      assert.ok(!stdout.includes(token));
      assert.ok(stdout.includes("/pricing/:redacted/page"));
    }
  });

  test("a refused URL is never repeated", async () => {
    for (const url of [
      "http://user:secretpass@127.0.0.1:9/a", "http://secretpass@127.0.0.1:9/a", "http://@127.0.0.1:9/secretpass",
      "http://127.0.0.1:9/a?token=secretpass", "http://127.0.0.1:9/secretpass?", "http://127.0.0.1:9/a#secretpass", "http://127.0.0.1:9/secretpass#",
      "http://127.0.0.1:9\\secretpass", "http://127.0.0.1:9/secretpass a", " http://127.0.0.1:9/secretpass", "http://127.0.0.1:9/\u001b[31msecretpass",
      "http:127.0.0.1:9/secretpass", "http:///secretpass", "ftp://127.0.0.1/secretpass", "file:///secretpass", "javascript:secretpass", "secretpass", "http://",
    ]) {
      for (const json of [false, true]) {
        const { code, stdout, stderr } = await run(json ? [url, "--json"] : [url]);
        assert.equal(code, 5, JSON.stringify(url));
        assert.doesNotMatch(stdout + stderr, /secretpass|127\.0\.0\.1|token=|\u001b/);
        if (json) {
          assert.equal(stderr, "");
          assert.equal(JSON.parse(stdout).error.code, "usage");
        } else {
          assert.equal(stdout, "");
          assert.match(stderr, /^marque measure: usage error: /);
        }
      }
    }
  });
});

describe("text summary", () => {
  test("verified savings are the only bytes called saved", async () => {
    const m = await measure({ browser: original(), readerHtml: compact(), readerMarkdown: markdown() });
    const text = await summarize(m.url);
    for (const key of Object.keys(TITLES)) {
      const { savingsClaimed, wireBytes: w, decodedBytes } = m[key];
      assert.equal(savingsClaimed, true);
      includes(
        text[key],
        "Result Verified savings (fewer bytes transferred)",
        `Wire bytes ${num(w.baseline)} -> ${num(w.variant)} (${w.percentSaved}% smaller, saved ${num(w.saved)} bytes)`,
        signedRow("Decoded bytes", decodedBytes),
        "Header checks passed",
      );
      assert.equal(text[key].match(/saved|smaller/g).length, 2, "decoded bytes claim nothing");
    }
  });

  const third = Buffer.from(`<!doctype html><title>Other</title><ul>${rows.slice(0, 4000)}</ul>`);
  for (const [target, response, label] of [
    ["reader_html", compact(), "matches Reader HTML"],
    ["original_passthrough", original({}, "gzip"), "matches Browser original HTML"],
    ["other_html", page(third, PRIVATE_HTML), "different HTML page"],
  ]) {
    test(`a Markdown fallback (${target}) never reads as savings`, async () => {
      // The uncompressed browser page makes every fallback transfer fewer bytes than the browser did.
      const m = await measure({ browser: original({}, "identity"), readerHtml: compact(), readerMarkdown: response });
      const text = await summarize(m.url);
      for (const key of ["readerMarkdownVsBrowser", "readerMarkdownVsReaderHtml"]) {
        const c = m[key];
        assert.equal(c.classification, "unserved");
        assert.equal(c.reason, "markdown_not_served");
        assert.equal(c.markdownFallback, true);
        assert.equal(c.fallbackTarget, target);
        assert.equal(c.savingsClaimed, false);
        assert.equal(c.wireBytes.saved, c.wireBytes.baseline - c.wireBytes.variant);
        assert.equal(typeof c.wireBytes.percentSaved, "number");
        assert.doesNotMatch(text[key], /saved|smaller/i);
        includes(
          text[key],
          "Result Markdown not served (actual HTML fallback)",
          `Markdown Actual HTML fallback (${label})`,
          signedRow("Wire bytes", c.wireBytes, "actual HTML fallback"),
          signedRow("Decoded bytes", c.decodedBytes, "actual HTML fallback"),
        );
      }
      assert.ok(m.readerMarkdownVsBrowser.wireBytes.saved > 0);
      assert.match(text.readerMarkdownVsBrowser, /Wire bytes [\d,]+ -> [\d,]+ \(-[\d,]+ bytes, -[\d.]+%, actual HTML fallback\)/);
      assert.ok(!text.stdout.includes(target));
    });
  }

  const smallPage = Buffer.from("<!doctype html><title>t</title><p>small page</p>");
  const otherSmallPage = Buffer.from(smallPage.toString().replace("small", "other"));
  /** [classification, site, comparison, Result, wire label, decoded label, sign of wire saved, sign of decoded saved] */
  for (const [name, site, key, result, wireLabel, decodedLabel, wireSign, decodedSign] of [
    ["unknown", { browser: original(), readerHtml: compact({ vary: null }), readerMarkdown: markdown() },
      "readerHtmlVsBrowser", "Unverified (header checks failed; no savings claimed)", "unverified", "unverified", 1, 1],
    ["passthrough", { browser: original({}, "gzip"), readerHtml: original({}, "br"), readerMarkdown: markdown() },
      "readerHtmlVsBrowser", "Original passthrough (same HTML as browser)", "original passthrough", null, 1, 0],
    ["mismatch", { browser: original({}, "gzip"), readerHtml: compact(), readerMarkdown: page(ORIGINAL, PRIVATE_MD, "br") },
      "readerMarkdownVsBrowser", "Mismatch (HTML page labeled as Markdown)", "unverified mismatch", null, 1, 0],
    ["mismatch", { browser: original(), readerHtml: compact({ "content-type": "application/json" }), readerMarkdown: markdown() },
      "readerHtmlVsBrowser", "Mismatch (unexpected media type)", "unverified mismatch", "unverified mismatch", 1, 1],
    ["loss", { browser: original({}, "br"), readerHtml: compact({}, "identity"), readerMarkdown: markdown() },
      "readerHtmlVsBrowser", "Transfer loss (more bytes transferred)", "transfer loss", null, -1, 1],
    ["no_savings", { browser: page(smallPage, PUBLIC, "identity"), readerHtml: page(otherSmallPage, PRIVATE_HTML, "identity"), readerMarkdown: markdown() },
      "readerHtmlVsBrowser", "No savings (same transferred byte count)", null, null, 0, 0],
  ]) {
    test(`${name} shows signed differences and claims nothing: ${result}`, async () => {
      const m = await measure(site);
      const c = m[key];
      assert.equal(c.classification, name);
      assert.equal(c.savingsClaimed, false);
      assert.deepEqual([Math.sign(c.wireBytes.saved), Math.sign(c.decodedBytes.saved)], [wireSign, decodedSign]);
      const text = (await summarize(m.url))[key];
      assert.doesNotMatch(text, /saved|smaller/i);
      includes(text, `Result ${result}`, signedRow("Wire bytes", c.wireBytes, wireLabel), signedRow("Decoded bytes", c.decodedBytes, decodedLabel));
    });
  }

  test("results without byte counts are explained in plain words", async () => {
    const cases = [
      [{ browser: original({ "content-type": "application/json" }), readerHtml: compact(), readerMarkdown: markdown() }, [], 0, "readerHtmlVsBrowser", "Skipped (browser response is not HTML)"],
      [{ browser: status(500), readerHtml: compact(), readerMarkdown: markdown() }, [], 4, "readerHtmlVsBrowser", "Skipped (browser request failed)"],
      [{ browser: original(), readerHtml: round => (round % 2 ? compact() : original()), readerMarkdown: markdown() }, ["--rounds", "2"], 0, "readerHtmlVsBrowser", "Mismatch (changed between rounds: body, cache isolation)"],
      [{ browser: original(), readerHtml: compact(), readerMarkdown: status(406) }, [], 4, "readerMarkdownVsBrowser", `Status error (${REASON_LABELS.markdown_not_acceptable})`],
    ];
    for (const [site, args, code, key, result] of cases) {
      const { url } = await serve(site);
      const text = await summarize(url, args, code);
      includes(text[key], `Result ${result}`);
      assert.doesNotMatch(text[key], /Wire bytes|Decoded bytes/);
    }
  });

  test("many failed checks and problems still wrap to 80 columns", async () => {
    const over = { "set-cookie": "a=s3ntinel", signature: "s3ntinel", vary: null, age: "9", "cdn-cache-control": "max-age=60", "cache-control": "public" };
    const checks = await serve({ browser: original({ "set-cookie": "a=s3ntinel", "cache-control": "private" }), readerHtml: compact(over), readerMarkdown: markdown(over) });
    const text = await summarize(checks.url);
    includes(text.readerHtmlVsBrowser, "missing Vary: User-Agent; served from shared cache");
    assert.ok(!text.stdout.includes("s3ntinel"));

    const failures = [status(401), status(403), { wire: COMPACT, headers: { "content-encoding": "br" } }, { wire: COMPACT, headers: { "content-encoding": "zstd" } }];
    const problems = await serve({ browser: original(), readerHtml: round => failures[(round - 1) % 4], readerMarkdown: markdown() });
    includes(
      (await summarize(problems.url, ["--rounds", "4"], 4)).probes,
      "Problem: Reader HTML: 401 authentication required; 403 access denied; body does not decode as its Content-Encoding; unsupported Content-Encoding",
    );
  });
});

describe("command line", () => {
  const URL_ARG = "http://127.0.0.1:9/x";
  for (const args of [
    [], ["--json"], [""], [URL_ARG, ""], [URL_ARG, URL_ARG], ["--", URL_ARG, "--json"], ["-"],
    [URL_ARG, "--secret-flag"], [URL_ARG, "-x"], [URL_ARG, "--json=true"], [URL_ARG, "--help=1"], [URL_ARG, "--constructor"],
    [URL_ARG, "--rounds", "1", "--rounds", "1"], [URL_ARG, "--rounds=1", "--rounds=2"], [URL_ARG, "--timeout-ms"], [URL_ARG, "--rounds="],
    ...["0", "6", "1.5", "-1", "1e0", "0x1", " 1", "two"].map(n => [URL_ARG, "--rounds", n]),
    ...["10", "60001", "99999999999999999999"].map(n => [URL_ARG, "--timeout-ms", n]),
    ...["100", "16777217"].map(n => [URL_ARG, "--max-bytes", n]),
    ...["Mozilla/5.0", "", "NotClaude-User/1.0", "Claude-User/1.0\r\nX: y", "Claude-User/1.0 é", `Claude-User/1.0 ${"a".repeat(256)}`].map(ua => [URL_ARG, "--user-agent", ua]),
  ]) {
    test(`refuses ${JSON.stringify(args).slice(0, 90)}`, async () => {
      const { code, stdout, stderr } = await run(args);
      assert.equal(code, 5);
      assert.doesNotMatch(stdout + stderr, /secret-flag|127\.0\.0\.1|Mozilla/);
      assert.ok((stdout === "") !== (stderr === ""), "exactly one stream is used");
    });
  }

  test("accepts --opt value, --opt=value, any order and --", async () => {
    const { url } = await serve({ browser: original(), readerHtml: compact(), readerMarkdown: markdown() });
    const args = ["--rounds=1", "--json", "--timeout-ms", "60000", "--max-bytes=16777216", "--user-agent=Perplexity-User/1.0", "--", url];
    const { code, stdout } = await run(args);
    assert.equal(code, 0);
    const report = JSON.parse(stdout);
    assert.deepEqual(report.limits, { timeoutMs: 60_000, maxWireBytes: 16_777_216, maxDecodedBytes: 16_777_216 });
    assert.equal(report.probeContext.readerFamily, "Perplexity-User");
  });

  test("exports the documented defaults and prints help", async () => {
    assert.deepEqual(MEASURE_EXIT_CODES, { ok: 0, error: 4, usage: 5 });
    assert.deepEqual([DEFAULT_ROUNDS, MAX_ROUNDS, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS], [1, 5, 10_000, 100, 60_000]);
    assert.deepEqual([DEFAULT_MAX_WIRE_BYTES, MIN_MAX_WIRE_BYTES, MAX_MAX_WIRE_BYTES], [2_097_152, 1024, 16_777_216]);
    assert.equal(DEFAULT_READER_USER_AGENT, "Claude-User/1.0");
    for (const args of [["--help"], ["-h"], [URL_ARG, "--help"]]) assert.deepEqual(await run(args), { code: 0, stdout: MEASURE_HELP, stderr: "" });
    assert.ok(MEASURE_HELP.split("\n").every(line => line.length <= 80));
  });

  test("the text summary fits 80 columns and says what was found", async () => {
    const { url } = await serve({ browser: original({}, "br"), readerHtml: compact({}, "identity"), readerMarkdown: compact({ vary: null }) });
    const { code, stdout } = await run([url]);
    assert.equal(code, 0);
    for (const line of stdout.split("\n")) assert.ok(line.length <= 80, `${line.length}: ${line}`);
    assert.match(stdout, /^marque measure: OK \(exit 0\) {2}\/pricing\n/);
    assert.match(stdout, /Reader HTML vs Browser\n {2}Result {9}Transfer loss \(more bytes transferred\)\n/);
    assert.match(stdout, /Wire bytes .*\(\+[\d,.]+ bytes, \+[\d.]+%, transfer loss\)/);
    assert.match(stdout, /br -> identity \(different\)/);
    assert.match(stdout, /Markdown not served \(actual HTML fallback\)\n {2}Markdown {7}Actual HTML fallback \(matches Reader HTML\)/);
    assert.match(stdout, /failed: missing Vary: User-Agent\n/);
    assert.match(stdout, /no credentials/);

    const failing = await serve({ browser: original(), readerHtml: status(401), readerMarkdown: { wire: COMPACT, headers: { "content-encoding": "zstd, br, gzip" } } });
    const failed = await run([failing.url, "--rounds", "2"]);
    assert.equal(failed.code, 4);
    for (const line of failed.stdout.split("\n")) assert.ok(line.length <= 80, `${line.length}: ${line}`);
    assert.match(failed.stdout, /^marque measure: ERROR \(exit 4\)/);
    assert.match(failed.stdout, /Problem: Reader HTML: 401 authentication required\n/);
    assert.match(failed.stdout, /Problem: Reader Markdown: unsupported Content-Encoding\n/);
  });

  test("runs directly with the same exit codes and streams", async () => {
    const good = await serve({ browser: original(), readerHtml: compact(), readerMarkdown: markdown() });
    const json = await cli([good.url, "--json"]);
    assert.equal(json.code, 0, json.stderr);
    assert.equal(json.stderr, "");
    assert.equal(JSON.parse(json.stdout).comparisons.readerHtmlVsBrowser.classification, "served_savings");
    const text = await cli([good.url]);
    assert.equal(text.code, 0);
    assert.match(text.stdout, /Verified savings/);

    const bad = await serve({ browser: original(), readerHtml: compact(), readerMarkdown: raw((req, res) => { res.on("close", () => {}); }) });
    const failed = await cli([bad.url, "--timeout-ms", "150", "--json"]);
    assert.equal(failed.code, 4);
    assert.equal(failed.stderr, "");
    assert.deepEqual(JSON.parse(failed.stdout).probes.readerMarkdown.problems, ["timeout"]);

    const usage = await cli(["http://user:secretpass@127.0.0.1:9/"]);
    assert.equal(usage.code, 5);
    assert.equal(usage.stdout, "");
    assert.equal(usage.stderr, "marque measure: usage error: credentials in URL are not allowed\nRun `marque measure --help` for usage.\n");
    assert.deepEqual(await cli(["--help"]), { code: 0, stdout: MEASURE_HELP, stderr: "" });
  });
});
