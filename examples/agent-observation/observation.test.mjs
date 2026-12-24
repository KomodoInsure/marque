// Offline tests of the lab: records, the handler in memory, and the server on
// loopback with files in a temporary directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../../core/agents.mjs";
import { createObservationHandler, NEGOTIATED_VARY, normalizeHostHeader, parseRoutesTable } from "./handler.mjs";
import * as schema from "./schema.mjs";
import {
  formatSummary, generateTrialRun, loadHostAllowlistFile, startLabServer, summarizeObservations,
} from "./server.mjs";

const HOST = "lab.example.test";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const WANTS_MARKDOWN = "text/markdown, text/html;q=0.9";
const READER = { "user-agent": "ChatGPT-User/1.0", accept: WANTS_MARKDOWN };
const MARKER = /M-[A-Z0-9]{6}/;
const WEAK_ETAG = /^W\/"lab-(html|md)-M-[A-Z0-9]{6}"$/;

const TOKENS = {
  html: "html-token-0000001", browser: "browser-token-0001", md: "markdown-token-001", cache: "cache-token-000001",
  negotiable: "negotiable-token-1", noProbe: "no-probe-token-001",
};
const ROUTES = {
  [TOKENS.html]: { trialId: "t-html", condition: "html_only", jsProbe: true, allowMarkdown: true },
  [TOKENS.browser]: { trialId: "t-browser", condition: "browser_control", jsProbe: true, allowMarkdown: true },
  [TOKENS.md]: { trialId: "t-md", condition: "opt_in_markdown", jsProbe: true },
  [TOKENS.cache]: { trialId: "t-cache", condition: "cached_repeat" },
  [TOKENS.negotiable]: { trialId: "t-negotiable", condition: "cached_repeat", allowMarkdown: true },
  [TOKENS.noProbe]: { trialId: "t-no-probe", condition: "html_only" },
};

/** A handler in memory with everything it recorded. */
function lab(options = {}) {
  const lines = [];
  const handle = createObservationHandler({
    routes: ROUTES, allowedHosts: [HOST], onRecord: (record, line) => lines.push(line), ...options,
  });
  return {
    lines,
    last: () => schema.parseRecordLine(lines.at(-1)),
    get: (path, headers = {}, method = "GET") =>
      handle(new Request(`https://${HOST}${path}`, { method, headers: { host: HOST, ...headers } })),
  };
}

const validRecord = (changes = {}) => schema.createRecord({
  ts: "2026-01-31T09:30:00Z",
  environment: "local_test",
  trialId: "t-1",
  condition: "html_only",
  requestType: "document",
  method: "GET",
  responseMarker: "M-ABC234",
  classification: { family: null, kind: "unknown", verification: "unknown", prefersMarkdown: false },
  signals: {
    uaClass: "other", acceptClass: "missing", secFetchMode: "absent", secChUaPresent: false,
    acceptLanguagePresent: false, httpSignaturePresent: false, signatureAgentPresent: false,
  },
  delivery: {
    status: 200, servedFormat: "html_original", eligibilityReason: "markdown_disabled", cacheState: "no_store",
    bytesServed: 10, conditionalRequest: false,
  },
  ...changes,
});

// ---------------------------------------------------------------------------

describe("schema", () => {
  const record = validRecord();
  const invalid = (value, name) => {
    assert.equal(schema.validateRecord(value).ok, false, name);
    assert.equal(schema.serializeRecord(value), null, name);
  };

  test("marque.lab.v1 has exactly these keys and round-trips", () => {
    assert.deepEqual(Object.keys(record), [
      "schema", "ts", "environment", "trialId", "condition", "requestType", "method", "responseMarker",
      "classification", "signals", "delivery",
    ]);
    assert.equal(record.schema, "marque.lab.v1");
    const line = schema.serializeRecord(record);
    assert.doesNotMatch(line, /\n/);
    assert.deepEqual(schema.parseRecordLine(line), record);
    for (const bad of ["", "{", "null", `${line}x`, " ".repeat(5000)]) assert.equal(schema.parseRecordLine(bad), null);
  });

  test("agent enums are core's own", () => {
    for (const name of ["AGENT_FAMILIES", "AGENT_KINDS", "AGENT_VERIFICATIONS"]) assert.equal(schema[name], core[name]);
    for (const family of core.AGENT_FAMILIES) {
      const kind = core.agentKindForFamily(family);
      assert.ok(schema.isValidFamily(family));
      assert.ok(validRecord({ classification: { family, kind, verification: "claimed", prefersMarkdown: true } }));
    }
    assert.ok(schema.isValidFamily(null));
    assert.ok(!schema.isValidFamily("curl"));
  });

  test("rejects production, unknown keys and raw request text", () => {
    invalid({ ...record, environment: "production" });
    invalid({ ...record, ip: "203.0.113.9" });
    invalid({ ...record, signals: { ...record.signals, userAgent: CHROME } });
    invalid({ ...record, trialId: "203.0.113.9" });
    invalid({ ...record, trialId: CHROME });
    invalid({ ...record, signals: { ...record.signals, uaClass: CHROME } });
    invalid({ ...record, classification: { ...record.classification, family: CHROME } });
    invalid({ ...record, delivery: { ...record.delivery, eligibilityReason: "203.0.113.9" } });
  });

  test("rejects inconsistent identities, 304s and probes", () => {
    for (const [family, kind, verification] of [
      ["ChatGPT-User", "browser", "claimed"], ["ChatGPT-User", "unknown", "claimed"],
      ["ChatGPT-User", "reader", "unknown"], [null, "reader", "unknown"], [null, "unknown", "claimed"],
    ]) invalid({ ...record, classification: { family, kind, verification, prefersMarkdown: false } }, `${family} ${kind}`);

    const { delivery } = record;
    invalid({ ...record, delivery: { ...delivery, status: 304 } });
    const notModified = { ...delivery, status: 304, servedFormat: "not_modified", cacheState: "revalidated", bytesServed: 0 };
    assert.ok(schema.validateRecord({ ...record, responseMarker: null, delivery: notModified }).ok);
    invalid({ ...record, delivery: notModified }, "marker on a 304");
    invalid({ ...record, responseMarker: null, delivery: { ...notModified, bytesServed: 1 } });
    invalid({ ...record, requestType: "js_probe" });
    invalid({ ...record, requestType: "js_probe", delivery: { ...delivery, servedFormat: "json_probe" } }, "marker on a probe");
  });

  test("signals are closed enums and ignore forwarding headers", () => {
    const signals = headers =>
      schema.extractSignals(new Request("https://x.test/", { headers }), { family: null, prefersMarkdown: false });
    assert.deepEqual(signals({}), {
      uaClass: "missing", acceptClass: "missing", secFetchMode: "absent", secChUaPresent: false,
      acceptLanguagePresent: false, httpSignaturePresent: false, signatureAgentPresent: false,
    });
    for (const [ua, uaClass] of [
      ["curl/8.7.1", "cli_or_http_lib"], ["node", "cli_or_http_lib"], [CHROME, "browser_ua"],
      [CHROME.replace("Chrome/", "HeadlessChrome/"), "headless_marker"], ["SomethingElse/1", "other"],
    ]) assert.equal(signals({ "user-agent": ua }).uaClass, uaClass);
    for (const [accept, acceptClass] of [
      ["*/*", "wildcard_only"], ["text/html", "html_explicit"], ["application/json", "other"],
      ["text/html, text/markdown;q=0.5", "mentions_markdown_not_preferred"],
    ]) assert.equal(signals({ accept }).acceptClass, acceptClass);
    assert.equal(signals({ "sec-fetch-mode": "canary" }).secFetchMode, "other");
    assert.deepEqual(
      signals({ "x-forwarded-for": "203.0.113.9", forwarded: "for=203.0.113.9", "cf-connecting-ip": "203.0.113.9" }),
      signals({}),
    );
  });
});

// ---------------------------------------------------------------------------

describe("handler refusals", () => {
  test("only allowlisted hosts are answered, and forwarding headers do not count", async () => {
    const path = `/t/${TOKENS.html}`;
    for (const [options, headers] of [
      [{ allowedHosts: [] }, {}],
      [{ allowedHosts: undefined }, {}],
      [{}, { host: "other.test" }],
      [{}, { host: "other.test", "x-forwarded-host": HOST, forwarded: `host=${HOST}` }],
      [{ getAllowedHosts() { throw new Error("unavailable"); } }, {}],
    ]) {
      const { get, lines } = lab(options);
      assert.equal((await get(path, headers)).status, 404);
      assert.equal((await get(path, headers, "POST")).status, 404, "the host is checked before the method");
      assert.equal(lines.length, 0);
    }
    assert.equal((await lab().get(path, { host: `${HOST.toUpperCase()}:8443` })).status, 200);
    for (const bad of ["", "a b", "a,b", "user@host", "host/path", "host:99999", "-a.test", null]) {
      assert.equal(normalizeHostHeader(bad), null);
    }
  });

  test("other methods, queries and paths are refused without a record", async () => {
    const { get, lines } = lab();
    for (const method of ["POST", "HEAD", "PUT"]) {
      const response = await get(`/t/${TOKENS.html}`, {}, method);
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "GET");
    }
    for (const path of [
      `/t/${TOKENS.html}?x=1`, "/", "/robots.txt", "/healthz", "/t/unknown-token-00001", `/t/${TOKENS.html}/`,
      `/t/${TOKENS.noProbe}/probe.json`,
    ]) {
      const response = await get(path);
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
    }
    assert.equal(lines.length, 0);
  });

  test("routes drop invalid entries and default to a locked repeat path", () => {
    const allowed = condition => [undefined, true, false].map(allowMarkdown =>
      parseRoutesTable({ [TOKENS.html]: { trialId: "t", condition, allowMarkdown } }).get(TOKENS.html).allowMarkdown);
    assert.deepEqual(allowed("html_only"), [false, false, false]);
    assert.deepEqual(allowed("browser_control"), [false, false, false]);
    assert.deepEqual(allowed("opt_in_markdown"), [true, true, false]);
    assert.deepEqual(allowed("cached_repeat"), [false, true, false]);
    const entry = { trialId: "t", condition: "html_only" };
    assert.equal(parseRoutesTable({ short: entry, [TOKENS.md]: { ...entry, condition: "x" }, [TOKENS.html]: null }).size, 0);
  });
});

// ---------------------------------------------------------------------------

describe("handler formats", () => {
  /** Asserts the original HTML, script included, and the recorded reason. */
  async function assertHtml({ get, last }, token, headers, reason) {
    const response = await get(`/t/${token}`, headers);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
    assert.match(body, /^<!DOCTYPE html>[^]*<style>[^]*<script>[^]*<\/html>\n$/);
    assert.equal(last().delivery.servedFormat, "html_original");
    assert.equal(last().delivery.eligibilityReason, reason);
    assert.equal(last().responseMarker, MARKER.exec(body)[0]);
    return response;
  }

  test("html_only and browser_control ignore a request for Markdown", async () => {
    for (const token of [TOKENS.html, TOKENS.browser]) {
      const response = await assertHtml(lab(), token, READER, "markdown_disabled");
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("vary"), null);
    }
  });

  test("a known reader that prefers Markdown gets core's", async () => {
    const { get, last } = lab();
    const response = await get(`/t/${TOKENS.md}`, READER);
    const body = await response.text();
    assert.equal(response.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("vary"), NEGOTIATED_VARY);
    assert.match(body, /Tide height/);
    assert.doesNotMatch(body, /<script|fetch\(|Source:|observation\.invalid/);
    assert.equal(last().responseMarker, MARKER.exec(body)[0]);
    assert.equal(last().delivery.servedFormat, "markdown");
    assert.equal(last().delivery.eligibilityReason, "eligible_markdown");
    assert.equal(last().delivery.bytesServed, Buffer.byteLength(body));
  });

  test("a known reader that does not prefer Markdown gets the original, not compact HTML", async () => {
    for (const accept of ["*/*", "text/html", "text/html, text/markdown"]) {
      await assertHtml(lab(), TOKENS.md, { ...READER, accept }, "markdown_not_preferred");
    }
  });

  test("interactive agents always get the original HTML", async () => {
    for (const family of ["Claude-Agent", "Google-Agent", "ChatGPT-Agent"]) {
      const site = lab();
      await assertHtml(site, TOKENS.md, { "user-agent": `${family}/1.0`, accept: "text/markdown" }, "interactive_agent");
      assert.equal(site.last().classification.family, family);
    }
  });

  test("core's safety rules keep the original HTML", async () => {
    for (const [name, value, reason] of [
      ["cookie", "a=b", "unsafe_request_header"],
      ["authorization", "Bearer x", "unsafe_request_header"],
      ["range", "bytes=0-1", "unsafe_request_header"],
      ["rsc", "1", "unsafe_request_header"],
      ["cache-control", "no-transform", "request_no_transform"],
      ["cache-control", 'max-age="', "request_cache_control_malformed"],
    ]) await assertHtml(lab(), TOKENS.md, { ...READER, [name]: value }, reason);
  });

  test("an unnamed client that prefers Markdown gets it", async () => {
    const { get, last } = lab();
    const response = await get(`/t/${TOKENS.md}`, { "user-agent": "curl/8.7.1", accept: WANTS_MARKDOWN });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(last().delivery.servedFormat, "markdown");
    assert.equal(last().delivery.eligibilityReason, "eligible_markdown");
    assert.deepEqual(last().classification, {
      family: null, kind: "unknown", verification: "unknown", prefersMarkdown: true,
    });
  });

  test("core refuses Markdown to browsers, crawlers and unclear identities", async () => {
    const navigation = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "upgrade-insecure-requests": "1" };
    const signature = { signature: "sig1=:dGVzdA==:", "signature-input": 'sig1=("@authority");tag="web-bot-auth"' };
    for (const [userAgent, headers, reason, family] of [
      [CHROME, navigation, "navigation_request", null],
      [CHROME, signature, "signed_browser_hint", null],
      ["GPTBot/1.0", {}, "crawler_not_eligible", "GPTBot"],
      ["Googlebot/2.1", {}, "crawler_not_eligible", "Googlebot"],
      // This authority belongs to ChatGPT-Agent, so the conflict may hide an interactive agent.
      ["ChatGPT-User/1.0", { "signature-agent": '"https://chatgpt.com"' }, "interactive_agent", null],
      ["ExaUser/1.0 MistralAI-User/1.0", {}, "ambiguous_agent", null],
    ]) {
      const site = lab();
      await assertHtml(site, TOKENS.md, { "user-agent": userAgent, accept: WANTS_MARKDOWN, ...headers }, reason);
      assert.equal(site.last().classification.family, family);
    }
  });

  test("Vary names every header the choice of format inspects, Sec-Fetch-Site included", async () => {
    assert.deepEqual(NEGOTIATED_VARY.split(", "), [
      "Accept", "User-Agent", "Sec-Fetch-Mode", "Sec-Fetch-Dest", "Sec-Fetch-Site", "Sec-Fetch-User",
      "Upgrade-Insecure-Requests", "Sec-Purpose", "Purpose", "Signature", "Signature-Input", "Signature-Agent",
    ]);
    // "none" marks a navigation the user typed; it alone must rule out Markdown.
    const headers = { "user-agent": "curl/8.7.1", accept: "text/markdown", "sec-fetch-site": "none" };
    const response = await assertHtml(lab(), TOKENS.md, headers, "navigation_request");
    assert.match(response.headers.get("vary"), /\bSec-Fetch-Site\b/);
  });

  test("a classifier that fails or leaves the enums never leads to Markdown", async () => {
    for (const classifyAgent of [
      () => { throw new Error("broken"); },
      () => ({ family: "Made-Up", kind: "reader", verification: "claimed", prefersMarkdown: true }),
    ]) {
      const site = lab({ classifyAgent });
      await assertHtml(site, TOKENS.md, READER, "ambiguous_agent");
      assert.equal(site.last().classification.family, null);
    }
  });

  test("request headers never make an identity verified", async () => {
    const { get, last } = lab();
    for (const ua of ["ChatGPT-User/1.0", "ChatGPT-Agent/1.0", CHROME]) {
      await get(`/t/${TOKENS.html}`, {
        "user-agent": ua, signature: "sig1=:dGVzdA==:", "signature-input": 'sig1=("@authority");tag="web-bot-auth"',
        "signature-agent": '"https://chatgpt.com"', "x-verified-bot": "true",
      });
      assert.notEqual(last().classification.verification, "verified");
      assert.equal(last().signals.httpSignaturePresent, true);
    }
  });

  test("the probe answers with JSON and has no marker", async () => {
    const { get, last } = lab();
    const response = await get(`/t/${TOKENS.html}/probe.json`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(last().requestType, "js_probe");
    assert.equal(last().delivery.servedFormat, "json_probe");
    assert.equal(last().responseMarker, null);
  });
});

// ---------------------------------------------------------------------------

describe("handler caching", () => {
  test("a repeat path is locked to one public HTML variant", async () => {
    const { get, last } = lab();
    const path = `/t/${TOKENS.cache}`;
    const first = await get(path);
    assert.equal(last().delivery.cacheState, "miss");
    assert.equal(first.headers.get("cache-control"), "public, max-age=300, no-transform");
    const body = await first.text();

    const second = await get(path, READER);
    assert.equal(await second.text(), body, "even for a reader that prefers Markdown");
    assert.equal(second.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(last().delivery.cacheState, "hit");
    assert.equal(last().responseMarker, MARKER.exec(body)[0]);

    const etag = first.headers.get("etag");
    assert.match(etag, WEAK_ETAG, "weak, and without the trial ID");
    const third = await get(path, { "if-none-match": etag });
    assert.equal(third.status, 304);
    assert.equal(third.headers.get("etag"), etag);
    assert.equal(await third.text(), "");
    assert.deepEqual(last().delivery, {
      status: 304, servedFormat: "not_modified", eligibilityReason: "not_modified", cacheState: "revalidated",
      bytesServed: 0, conditionalRequest: true,
    });
    assert.equal(last().responseMarker, null);
  });

  test("If-None-Match uses weak comparison", async () => {
    const { get } = lab();
    const path = `/t/${TOKENS.cache}`;
    const weak = (await get(path)).headers.get("etag");
    const strong = weak.slice(2);
    for (const [ifNoneMatch, status] of [
      [weak, 304], [strong, 304], [`"other", ${weak}`, 304], [`W/"other",${strong} , "more"`, 304], ["*", 304],
      ['"other"', 200], ['W/"other", "more"', 200], [strong.slice(1, -1), 200],
    ]) assert.equal((await get(path, { "if-none-match": ifNoneMatch })).status, status, ifNoneMatch);
  });

  test("a negotiable repeat path is private, varies fully and keeps its variants apart", async () => {
    const { get, last } = lab();
    const path = `/t/${TOKENS.negotiable}`;
    const html = await get(path);
    const markdown = await get(path, READER);
    assert.equal(last().delivery.cacheState, "miss");
    assert.equal(last().delivery.servedFormat, "markdown");
    assert.notEqual(html.headers.get("etag"), markdown.headers.get("etag"));
    const crossed = await get(path, { ...READER, "if-none-match": html.headers.get("etag") });
    assert.equal(crossed.status, 200, "one variant's ETag never validates the other");
    const revalidated = await get(path, { ...READER, "if-none-match": markdown.headers.get("etag") });
    assert.equal(revalidated.status, 304);
    for (const { headers } of [html, markdown, crossed, revalidated]) {
      assert.equal(headers.get("cache-control"), "private, max-age=300, no-transform");
      assert.match(headers.get("etag"), WEAK_ETAG);
      assert.equal(headers.get("vary"), NEGOTIATED_VARY);
    }
  });

  test("a negotiable repeat path never validates a typed navigation against Markdown", async () => {
    const { get, last } = lab();
    const path = `/t/${TOKENS.negotiable}`;
    const client = { "user-agent": "curl/8.7.1", accept: "text/markdown" };
    const navigation = { ...client, "sec-fetch-site": "none" };

    const markdown = await get(path, client);
    assert.equal(markdown.status, 200);
    assert.equal(markdown.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(last().delivery.servedFormat, "markdown");
    const etag = markdown.headers.get("etag");

    const html = await get(path, navigation);
    const crossed = await get(path, { ...navigation, "if-none-match": etag });
    for (const response of [html, crossed]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
      assert.match(await response.text(), /^<!DOCTYPE html>/);
      assert.notEqual(response.headers.get("etag"), etag);
    }
    assert.equal(last().delivery.servedFormat, "html_original");
    assert.equal(last().delivery.eligibilityReason, "navigation_request");
    for (const { headers } of [markdown, html, crossed]) {
      assert.equal(headers.get("cache-control"), "private, max-age=300, no-transform");
      assert.match(headers.get("etag"), WEAK_ETAG);
      assert.match(headers.get("vary"), /\bSec-Fetch-Site\b/);
    }
  });
});

// ---------------------------------------------------------------------------

describe("handler privacy", () => {
  test("nothing a client sends comes back or is recorded", async () => {
    const headers = {
      "user-agent": "canary-ua ChatGPT-User/1.0", accept: `${WANTS_MARKDOWN}, canary/accept;q=0.1`,
      "x-forwarded-for": "canary-xff", "x-forwarded-host": "canary-xfh", forwarded: "for=canary-fwd",
      cookie: "a=canary-cookie", authorization: "Bearer canary-auth", referer: "https://canary-referer.test/",
      "accept-language": "canary-lang", signature: "canary-sig", "signature-input": "canary-input",
      "signature-agent": '"https://canary-agent.test"', "cf-connecting-ip": "canary-ip", "if-none-match": '"canary-tag"',
      "sec-fetch-mode": "canary-mode",
    };
    const { get, lines } = lab();
    for (const path of [...Object.values(TOKENS).map(t => `/t/${t}`), `/t/${TOKENS.md}/probe.json`, "/canary-path"]) {
      const response = await get(path, headers);
      assert.doesNotMatch(await response.text(), /canary/);
      assert.doesNotMatch(JSON.stringify([...response.headers]), /canary/);
    }
    assert.equal(lines.length, 7);
    assert.doesNotMatch(lines.join("\n"), /canary/);
    for (const token of Object.values(TOKENS)) assert.ok(!lines.join("\n").includes(token));
  });

  test("a failing sink never affects serving", async () => {
    for (const onRecord of [() => { throw new Error("full"); }, () => Promise.reject(new Error("full"))]) {
      assert.equal((await lab({ onRecord }).get(`/t/${TOKENS.html}`)).status, 200);
    }
  });
});

// ---------------------------------------------------------------------------

describe("server", () => {
  let dir, files, manifest, out, server;
  const pathOf = trialId => manifest.trials.find(t => t.trialId === trialId).path;
  const lineCount = () => readFileSync(out, "utf8").split("\n").filter(Boolean).length;

  /** The status for a raw request target, which fetch() would normalize. */
  async function status(path, { host = HOST, method = "GET", headers = {} } = {}) {
    const request = httpRequest({ host: "127.0.0.1", port: server.port, path, method, headers: { host, ...headers }, agent: false });
    request.end();
    const [response] = await once(request, "response");
    response.resume();
    await once(response, "end");
    return response.statusCode;
  }

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "marque-obs-test-"));
    files = generateTrialRun({ outDir: join(dir, "run"), host: HOST });
    manifest = JSON.parse(readFileSync(files.manifestPath, "utf8"));
    out = join(dir, "events", "events.ndjson");
    server = await startLabServer({ routesPath: files.routesPath, out, hostFile: files.hostFilePath });
  });
  after(async () => {
    await server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("init writes 29 random routes in private files, blind to the expected harness", () => {
    assert.equal(files.routeCount, 29);
    assert.equal(new Set(manifest.trials.map(t => t.token)).size, 29);
    assert.equal(statSync(files.outDir).mode & 0o777, 0o700);
    for (const path of [files.manifestPath, files.routesPath, files.hostFilePath, files.promptsPath]) {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    for (const t of manifest.trials) {
      assert.match(t.token, /^[0-9a-f]{32}$/);
      assert.equal(t.url, `https://${HOST}/t/${t.token}`);
      if (t.condition === "cached_repeat") assert.equal(t.allowMarkdown, false);
    }
    const source = readFileSync(files.routesPath, "utf8");
    assert.doesNotMatch(source, /harness/i);
    for (const route of Object.values(JSON.parse(source))) {
      assert.deepEqual(Object.keys(route), ["trialId", "condition", "jsProbe", "allowMarkdown"]);
    }
  });

  test("the prompt says nothing about formats or the experiment", () => {
    const [, prompt] = /```text\n([^]*?)```/.exec(readFileSync(files.promptsPath, "utf8"));
    assert.match(prompt, /tide height/);
    assert.doesNotMatch(prompt, /markdown|html|format|detect|measur|test|trial|experiment|agent|script/i);
  });

  test("init refuses a linked directory, an earlier run and a bad host", () => {
    const link = join(dir, "link");
    symlinkSync(files.outDir, link);
    assert.throws(() => generateTrialRun({ outDir: link }), /real directory/);
    assert.throws(() => generateTrialRun({ outDir: `${link}/` }), /real directory/);
    assert.throws(() => generateTrialRun({ outDir: files.outDir }), { code: "EEXIST" });
    assert.throws(() => generateTrialRun({ outDir: join(dir, "bad"), host: "https://x.test" }), /plain hostname/);
  });

  test("the host file is read again when it changes, and never when others could edit it", async t => {
    const path = pathOf("ctrl-curl-html");
    const host = "added-words.trycloudflare.com";
    assert.equal(await status(path, { host }), 404);
    appendFileSync(files.hostFilePath, `\n# a comment\nnot a host\n${host.toUpperCase()}\n`);
    assert.deepEqual([...loadHostAllowlistFile(files.hostFilePath)], [HOST, host]);
    assert.equal(await status(path, { host }), 200);

    const errors = t.mock.method(console, "error", () => {});
    for (const mode of [0o620, 0o602]) {
      chmodSync(files.hostFilePath, mode);
      assert.equal(await status(path, { host }), 404);
    }
    chmodSync(files.hostFilePath, 0o600);
    assert.equal(await status(path, { host }), 200);

    const link = join(dir, "hosts-link");
    symlinkSync(files.hostFilePath, link);
    assert.equal(loadHostAllowlistFile(link).size, 0);
    assert.equal(loadHostAllowlistFile(join(dir, "missing")).size, 0);
    const logged = errors.mock.calls.map(call => call.arguments.join(" "));
    assert.deepEqual(logged.map(line => JSON.parse(line).code), [
      "host_file_writable_by_others", "host_file_not_regular", "host_file_unreadable",
    ]);
    assert.ok(!logged.join().includes(dir));
  });

  test("raw targets and other methods are refused without a record", async () => {
    const path = pathOf("ctrl-curl-html");
    const token = path.slice(3);
    const count = lineCount();
    for (const target of [
      "/", "/robots.txt", "/healthz", "/t/invalid", `/t/foo/../${token}`, `/t/./${token}`, `/${path}`, `${path}?`,
      `${path}?q=1`, `${path}%2Fprobe.json`, `${path}/`, `${path}/../${token}`, `http://${HOST}${path}`,
    ]) assert.equal(await status(target), 404, target);
    for (const method of ["POST", "HEAD", "PUT", "TRACE"]) {
      assert.equal(await status(path, { method }), 405, method);
      assert.equal(await status(path, { method, host: "evil.example" }), 404, method);
    }
    assert.equal(await status(path, { host: "evil.example", headers: { "x-forwarded-host": HOST } }), 404);
    assert.equal(lineCount(), count);
  });

  test("a proxy stays the observed requester of the harness that was run", async () => {
    const path = pathOf("hermes-web-extract-html");
    assert.equal(await status(path, { headers: { "user-agent": "FirecrawlAgent/1.0" } }), 200);
    assert.equal(await status(`${path}/probe.json`, { headers: { "user-agent": "FirecrawlAgent/1.0" } }), 200);
    assert.equal(statSync(out).mode & 0o777, 0o600);

    const stray = schema.serializeRecord(validRecord({ trialId: "unknown-trial" }));
    const events = `${readFileSync(out, "utf8")}${stray}\nnot json secret\n`;
    const summary = summarizeObservations({ manifest, events });
    const row = summary.trials.find(t => t.trialId === "hermes-web-extract-html");
    assert.equal(row.executedHarness, "hermes-web-extract");
    assert.deepEqual(row.observedFamily, ["FirecrawlAgent"]);
    assert.deepEqual(row.kind, ["fetcher"]);
    assert.deepEqual([row.hits, row.jsProbeHits, row.markers.distinct], [1, 1, 1]);
    assert.equal(summary.invalidLines, 1);
    assert.deepEqual(summary.unmatched, { "unknown-trial": 1 });

    const report = formatSummary(summary);
    assert.match(report, /\| hermes-web-extract-html \| hermes-web-extract \| html_only \| 1 \| FirecrawlAgent \| fetcher \|/);
    assert.match(report, /Invalid lines: 1\. Records of unknown trials: unknown-trial ×1\./);
    assert.match(report, /never an inferred parent harness/);
    assert.doesNotMatch(report, /secret/);
  });

  test("the command line serves a manifest, prints one ready line and stops on SIGTERM", async () => {
    const script = fileURLToPath(new URL("./server.mjs", import.meta.url));
    const child = spawn(process.execPath, [
      script, "serve", "--routes", files.manifestPath, "--out", join(dir, "cli.ndjson"), "--host", HOST, "--env", "lab_tunnel",
    ], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const [chunk] = await once(child.stdout, "data");
      const ready = JSON.parse(chunk);
      assert.deepEqual(ready, {
        event: "ready", url: `http://127.0.0.1:${ready.port}`, port: ready.port, environment: "lab_tunnel", routeCount: 29,
      });
    } finally {
      child.kill("SIGTERM");
    }
    assert.deepEqual(await once(child, "exit"), [0, null]);
  });

  test("startup fails on unusable routes without quoting them", async () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "secret-token{");
    const start = () => startLabServer({ routesPath: bad, out: join(dir, "unused.ndjson") });
    await assert.rejects(start, { message: "--routes is not valid JSON" });
    writeFileSync(bad, "{}");
    await assert.rejects(start, /no valid route/);
  });
});
