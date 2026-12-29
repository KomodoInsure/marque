// Tests for adapters/cloudflare/verify.mjs: the offline simulation, CLI argument and
// URL validation (with zero leakage of rejected values), real loopback HTTP staging
// phases against the real Worker, and honest edge-cache (cdnCacheProof) reporting.
// Node 22+ built-ins only. No external network: every HTTP request goes to 127.0.0.1.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ENROLLED_PATHS, fetchOrigin } from "./site/origin.mjs";
import { USER_AGENTS } from "./fixtures/cases.mjs";
import { createWorker } from "../adapters/cloudflare/index.mjs";
import { inspectWranglerConfig, main, parseArgs, runOfflineVerify, runStagingVerify } from "../adapters/cloudflare/verify.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, "..");
const SCRIPT = join(ROOT, "adapters", "cloudflare", "verify.mjs");
const BROWSER_UA = USER_AGENTS.browsers.Chrome;
const READER_CHECK = "compact private reader HTML equal to core.optimize(browser HTML)";
const b1Bytes = (report) => report.observations.find((o) => o.label === "browser1").bytes;

// Async child process (never spawnSync: the loopback server lives in this process).
function runCli(args, { timeout = 30_000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [SCRIPT, ...args], { cwd: ROOT, timeout, encoding: "utf8" }, (error, stdout, stderr) => {
      resolvePromise({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
    });
  });
}

// In-memory stream stand-ins for main().
function sink() {
  let text = "";
  return { write(chunk) { text += chunk; return true; }, get text() { return text; } };
}

// ---------------------------------------------------------------- loopback server

/**
 * Which verify.mjs probe a request is, by the same inputs verify.mjs varies: plain
 * GETs on an enrolled path are "browser" (browser1/browser2) or "reader"
 * (reader1/reader2); the others match the observation labels ("head",
 * "headBrowser", "query", "queryBrowser", "excluded", "excludedBrowser", "cookie",
 * "cookieBrowser", "rsc", "rscBrowser").
 * @param {Request} request
 */
function probeKind(request) {
  const url = new URL(request.url);
  const isReader = Object.values(USER_AGENTS.readers).includes(request.headers.get("user-agent") || "");
  const base =
    request.headers.has("rsc") ? "rsc"
      : request.headers.has("cookie") ? "cookie"
        : request.method === "HEAD" ? "head"
          : url.search ? "query"
            : !ENROLLED_PATHS.includes(url.pathname) ? "excluded"
              : null;
  if (base === null) return isReader ? "reader" : "browser";
  return isReader ? base : `${base}Browser`;
}

/**
 * A real node:http server on 127.0.0.1:0 wrapping the real Worker and offline
 * Kestrel origin. `mode` switches between "disabled" and "active" on the same
 * server; `cfCacheStatus` optionally sets that header on successive plain browser
 * responses; `fault(kind)` injects failures for specific probes (see probeKind);
 * `mutate(kind, headers)` edits the real Worker response's headers, like a
 * misconfigured edge rule would; `editOrigin(html)` rewrites the origin's HTML
 * before the Worker sees it, like a content deploy would. `state.order` records
 * every request's { kind, ua } in arrival order.
 */
async function startLoopback(t, { mode = "disabled", cfCacheStatus = null, fault = null, mutate = null, editOrigin = null } = {}) {
  const state = { mode, cfCacheStatus, fault, mutate, editOrigin, browserCount: 0, requests: 0, order: [] };
  const upstream = async (request) => {
    const origin = await fetchOrigin(request);
    if (!state.editOrigin || !(origin.headers.get("content-type") || "").startsWith("text/html")) return origin;
    const headers = new Headers(origin.headers);
    headers.delete("content-length");
    headers.delete("etag");
    const body = request.method === "HEAD" ? null : state.editOrigin(await origin.text());
    return new Response(body, { status: origin.status, headers });
  };
  const active = createWorker({ paths: ENROLLED_PATHS, upstream });
  const disabled = createWorker({ paths: [], upstream });
  const ctx = { waitUntil() {}, passThroughOnException() {} };

  const server = createServer(async (req, res) => {
    state.requests += 1;
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const request = new Request(`https://kestrel.example${req.url}`, { method: req.method, headers });
      const kind = probeKind(request);
      // Actual arrival order as seen on the wire (kind and user-agent only).
      state.order.push({ kind, ua: request.headers.get("user-agent") || "" });

      let response;
      const injected = state.fault?.(kind);
      if (injected) {
        response = injected;
      } else {
        const w = state.mode === "active" ? active : disabled;
        response = await w.fetch(request, {}, ctx);
      }

      const out = new Headers(response.headers);
      state.mutate?.(kind, out);
      if (kind === "browser" && state.cfCacheStatus) {
        const value = state.cfCacheStatus[state.browserCount++];
        if (value) out.set("cf-cache-status", value);
      }
      const body = response.body ? Buffer.from(await response.arrayBuffer()) : null;
      // Reframe like an edge would: drop transfer framing, set a true length.
      out.delete("transfer-encoding");
      if (body && !out.has("content-length")) out.set("content-length", String(body.length));
      res.writeHead(response.status, Object.fromEntries(out));
      res.end(req.method === "HEAD" ? undefined : body ?? undefined);
    } catch {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("loopback error");
    }
  });
  server.keepAliveTimeout = 1;
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const { port } = server.address();
  return { state, port, baseUrl: `http://127.0.0.1:${port}` };
}

// No trace of the loopback host or port anywhere the operator can see.
function assertRedacted(port, ...outputs) {
  for (const text of outputs) {
    assert.ok(!text.includes("127.0.0.1"), "loopback host leaked");
    assert.ok(!text.includes("localhost"), "localhost leaked");
    assert.ok(!text.includes(`:${port}`), "loopback port leaked");
    assert.ok(!text.includes("http://"), "a URL leaked");
  }
}

// Same for a JSON report: no string field may carry the host or port.
function assertNoPortInJson(report, port) {
  assertRedacted(port, JSON.stringify(report));
  const walk = (v, key) => {
    if (typeof v === "string") assert.ok(!v.includes(String(port)), `${key} contains the port`);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, k);
  };
  walk(report, "root");
}

// ---------------------------------------------------------------- 1. offline

describe("edge verify: offline simulation API", () => {
  test("runOfflineVerify() passes every check and reports all groups", async () => {
    const report = await runOfflineVerify();
    assert.equal(report.mode, "offline-simulation");
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.total, report.checks.length);
    assert.ok(report.summary.passed > 30);
    assert.match(report.note, /Not live Cloudflare CDN evidence/);
    const groups = new Set(report.checks.map((c) => c.group));
    for (const g of ["cache-isolation", "content", "bypass", "rollback", "config"]) assert.ok(groups.has(g), `group ${g}`);
    assert.ok(report.checks.every((c) => c.ok));
  });

  test("evidence.transitions proves active -> disabled on one cache never reuses compact HTML", async () => {
    const { evidence, checks } = await runOfflineVerify();
    assert.ok(Array.isArray(evidence.transitions) && evidence.transitions.length >= 4);
    const disables = new Set(evidence.transitions.map((t) => t.disable));
    assert.ok(disables.has('env.MARQUE_PATHS="off"'));
    assert.ok(disables.has("createWorker({ paths: [] })"));
    const pages = new Set(evidence.transitions.map((t) => t.page));
    assert.ok(pages.has("/pricing"));
    assert.ok([...pages].some((p) => p.startsWith("synthetic ")));

    for (const t of evidence.transitions) {
      assert.equal(t.steps.length, 4);
      const [aBrowser, aReader, dReader, dBrowser] = t.steps.map((s) => {
        const [who, cache, bytes] = s.split(":");
        return { who, cache, bytes: Number.parseInt(bytes, 10) };
      });
      assert.deepEqual([aBrowser.who, aReader.who, dReader.who, dBrowser.who], ["activeBrowser", "activeReader", "disabledReader", "disabledBrowser"]);
      assert.equal(aBrowser.cache, "MISS");
      for (const s of [aReader, dReader, dBrowser]) assert.equal(s.cache, "HIT", "same shared cache throughout");
      assert.ok(aReader.bytes < aBrowser.bytes, "active reader got compact HTML");
      assert.equal(dReader.bytes, aBrowser.bytes, "disabled reader gets full origin bytes (compact never reused)");
      assert.equal(dBrowser.bytes, aBrowser.bytes);
    }
    const rollbackChecks = checks.filter((c) => c.group === "rollback");
    for (const phrase of ["shared cache holds only the single origin entry", "facts and form action consistent across states", "fresh reader and browser get byte-identical origin HTML"]) {
      const matching = rollbackChecks.filter((c) => c.id.endsWith(phrase));
      assert.ok(matching.length >= 4, phrase);
      assert.ok(matching.every((c) => c.ok), phrase);
    }
    assert.equal(evidence.emptyMarquePathsIsRollback, false, 'MARQUE_PATHS="" falls back to defaults, it is not a rollback');
  });
});

describe("edge verify: offline CLI", () => {
  test("`node verify.mjs` exits 0 and reports offline-simulation", async () => {
    const { code, stdout, stderr } = await runCli([]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /^mode: offline-simulation/);
    assert.match(stdout, /Not live Cloudflare CDN evidence/);
    assert.match(stdout, /\nOK: (\d+)\/\1 checks passed\n?$/);
    assert.doesNotMatch(stdout, /\bFAIL\b/);
    for (const g of ["cache-isolation", "content", "bypass", "rollback", "config", "evidence"]) assert.ok(stdout.includes(`[${g}]`), g);
    assert.equal(stderr, "");
  });

  test("`node verify.mjs --json` exits 0 and prints valid JSON", async () => {
    const { code, stdout, stderr } = await runCli(["--json"]);
    assert.equal(code, 0, stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.mode, "offline-simulation");
    assert.equal(report.ok, true);
    assert.equal(report.summary.failed, 0);
    assert.ok(Array.isArray(report.evidence.transitions));
    assert.equal(stderr, "");
  });

  test("main() accepts injected streams and --help prints usage", async () => {
    const out = sink();
    const err = sink();
    assert.equal(await main(["--help"], { stdout: out, stderr: err }), 0);
    assert.match(out.text, /^usage: verify\.mjs/);
    assert.equal(err.text, "");
  });
});

// ---------------------------------------------------------------- 2. validation

describe("edge verify: CLI argument and URL validation (exit 2, zero leakage)", () => {
  const SECRETS = ["secretuser", "secretpass", "staging.example", "/etc/passwd", "example.com", "evil.example"];
  const cases = {
    "unknown flag": ["--frobnicate"],
    "unknown flag with value": ["--token=secretpass"],
    "missing value for --base-url": ["--base-url"],
    "missing value (next is a flag)": ["--base-url", "--json"],
    "missing value for --phase": ["--base-url", "https://staging.example", "--phase"],
    "--json with a value": ["--json=secretpass"],
    "--phase on without --base-url": ["--phase", "on"],
    "--path without --base-url": ["--path", "/pricing"],
    "--excluded-path without --base-url": ["--excluded-path=/app"],
    "file: URL": ["--base-url", "file:///etc/passwd", "--phase", "before"],
    "ftp: URL": ["--base-url", "ftp://example.com", "--phase", "before"],
    "javascript: URL": ["--base-url", "javascript:alert(1)", "--phase", "before"],
    "not a URL": ["--base-url", "staging.example", "--phase", "before"],
    "credentials in URL": ["--base-url", "https://secretuser:secretpass@staging.example", "--phase", "on"],
    "username only in URL": ["--base-url", "https://secretuser@staging.example", "--phase", "on"],
    "path in --base-url": ["--base-url", "https://staging.example/pricing", "--phase", "on"],
    "query in --base-url": ["--base-url", "https://staging.example?x=1", "--phase", "on"],
    "fragment in --base-url": ["--base-url", "https://staging.example/#secretpass", "--phase", "on"],
    "missing --phase": ["--base-url", "https://staging.example"],
    "invalid --phase": ["--base-url", "https://staging.example", "--phase", "secretpass"],
    "--path wildcard": ["--base-url", "https://staging.example", "--phase", "on", "--path", "/pricing*"],
    "--path whitespace": ["--base-url", "https://staging.example", "--phase", "on", "--path", "/pri cing"],
    "--path protocol-relative //": ["--base-url", "https://staging.example", "--phase", "on", "--path", "//evil.example/x"],
    "--path relative": ["--base-url", "https://staging.example", "--phase", "on", "--path", "pricing"],
    "--path with query": ["--base-url", "https://staging.example", "--phase", "on", "--path", "/pricing?secretpass=1"],
    "--path backslash": ["--base-url", "https://staging.example", "--phase", "on", "--path", "/\\evil.example"],
    "--excluded-path wildcard": ["--base-url", "https://staging.example", "--phase", "on", "--excluded-path", "/app/*"],
    "--excluded-path whitespace": ["--base-url", "https://staging.example", "--phase", "on", "--excluded-path", "/a pp"],
    "--excluded-path //": ["--base-url", "https://staging.example", "--phase", "on", "--excluded-path", "//evil.example"],
  };

  for (const [label, args] of Object.entries(cases)) {
    test(`${label}: exit 2, no echo of values`, async () => {
      // In-process first (fast, and proves no fetch is attempted).
      let fetched = 0;
      const out = sink();
      const err = sink();
      const code = await main(args, { stdout: out, stderr: err, fetchImpl: async () => { fetched += 1; throw new Error("no"); } });
      assert.equal(code, 2);
      assert.equal(fetched, 0, "no request made");
      assert.equal(out.text, "");
      assert.match(err.text, /^verify: /);
      assert.match(err.text, /usage: verify\.mjs/);
      for (const secret of SECRETS) {
        assert.ok(!err.text.includes(secret) && !out.text.includes(secret), `${secret} leaked`);
      }
    });
  }

  test("real CLI: credentials, non-http(s) and path-bearing URLs exit 2 without leaking", async () => {
    for (const args of [
      ["--base-url", "https://secretuser:secretpass@staging.example", "--phase", "on"],
      ["--base-url", "file:///etc/passwd", "--phase", "before"],
      ["--base-url", "ftp://example.com", "--phase", "before"],
      ["--base-url", "https://staging.example/pricing", "--phase", "on"],
      ["--base-url", "https://staging.example?x=1", "--phase", "on"],
      ["--phase", "on"],
      ["--path", "/pricing"],
      ["--bogus"],
      ["--base-url", "https://staging.example", "--phase", "on", "--path", "//evil.example"],
    ]) {
      const { code, stdout, stderr } = await runCli(args);
      assert.equal(code, 2, args.join(" "));
      assert.equal(stdout, "");
      for (const secret of SECRETS) assert.ok(!stderr.includes(secret) && !stdout.includes(secret), `${secret} leaked for ${args.join(" ")}`);
    }
  });

  test("parseArgs keeps offline mode without --base-url and normalises the origin", () => {
    assert.equal(parseArgs([]).mode, "offline");
    assert.equal(parseArgs(["--json"]).json, true);
    const opts = parseArgs(["--base-url=https://staging.example/", "--phase=rollback", "--path", "/guides/migration"]);
    assert.equal(opts.mode, "remote");
    assert.equal(opts.baseUrl, "https://staging.example");
    assert.equal(opts.phase, "rollback");
    assert.equal(opts.path, "/guides/migration");
    assert.equal(opts.excludedPath, "/app");
  });

  test("runStagingVerify rejects bad input before calling fetchImpl, without echoing it", async () => {
    let fetched = 0;
    const fetchImpl = async () => { fetched += 1; throw new Error("no"); };
    const bad = [
      { baseUrl: "https://secretuser:secretpass@staging.example", phase: "on" },
      { baseUrl: "file:///etc/passwd", phase: "before" },
      { baseUrl: "ftp://example.com", phase: "before" },
      { baseUrl: "https://staging.example/pricing", phase: "on" },
      { baseUrl: "https://staging.example", phase: "secretpass" },
      { baseUrl: "https://staging.example", phase: "on", path: "//evil.example" },
      { baseUrl: "https://staging.example", phase: "on", path: "/pricing*" },
      { baseUrl: "https://staging.example", phase: "on", path: "/pri cing" },
      { baseUrl: "https://staging.example", phase: "on", excludedPath: "app" },
      { baseUrl: undefined, phase: "on" },
    ];
    for (const input of bad) {
      await assert.rejects(runStagingVerify({ ...input, fetchImpl }), (error) => {
        for (const secret of SECRETS) assert.ok(!error.message.includes(secret), `${secret} in error`);
        return true;
      }, JSON.stringify(input.phase));
    }
    assert.equal(fetched, 0);
  });
});

// ---------------------------------------------------------------- 3. loopback staging

describe("edge verify: real loopback HTTP staging phases", () => {
  test("--phase before against a disabled Worker: exit 0, remote-http, origin redacted", async (t) => {
    const lb = await startLoopback(t, { mode: "disabled" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "before", "--json"]);
    assert.equal(code, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.mode, "remote-http");
    assert.equal(report.phase, "before");
    assert.equal(report.ok, true);
    assert.equal(report.originRedacted, true);
    assert.equal(report.cdnCacheProof, undefined);
    assertNoPortInJson(report, lb.port);
    assertRedacted(lb.port, stdout, stderr);
    assert.ok(lb.state.requests >= 2);
  });

  test("--phase on against an active Worker: exit 0, cdnCacheProof unobserved, host and port never printed", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    for (const json of [true, false]) {
      const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", ...(json ? ["--json"] : [])]);
      assert.equal(code, 0, stdout + stderr);
      assertRedacted(lb.port, stdout, stderr);
      assert.equal(stderr, "");
      if (json) {
        const report = JSON.parse(stdout);
        assert.equal(report.mode, "remote-http");
        assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
        assert.equal(report.originRedacted, true);
        assert.equal(report.cdnCacheProof, "unobserved");
        assertNoPortInJson(report, lb.port);
        const labels = report.observations.map((o) => o.label);
        assert.deepEqual(labels, [
          "browser1", "reader1", "browser2", "reader2", "head", "headBrowser", "query", "queryBrowser",
          "excluded", "excludedBrowser", "cookie", "cookieBrowser", "rsc", "rscBrowser",
        ]);
        assert.ok(report.checks.length > 0 && report.checks.every((c) => c.ok));
        assert.match(report.baseline.sha256, /^[0-9a-f]{64}$/);
        assert.equal(report.baseline.bytes, b1Bytes(report));
        for (const o of report.observations) assert.equal(o.cfCacheStatus, null);
        const r1 = report.observations.find((o) => o.label === "reader1");
        const b1 = report.observations.find((o) => o.label === "browser1");
        assert.equal(r1.cacheControl, "private, no-store");
        assert.ok(r1.bytes < b1.bytes);
      } else {
        assert.match(stdout, /^mode: remote-http \(phase: on, origin redacted\)/);
        assert.match(stdout, /cdnCacheProof: unobserved/);
        assert.match(stdout, /\nOK: /);
      }
    }
  });

  test("--phase rollback after switching active -> disabled on the same server: exit 0, identical origin HTML", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const on = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--json"]);
    assert.equal(on.code, 0, on.stdout);
    lb.state.mode = "disabled";
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "rollback", "--path", "/guides/migration", "--json"]);
    assert.equal(code, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.phase, "rollback");
    const [browser, reader] = report.observations;
    assert.equal(browser.bytes, reader.bytes);
    assert.equal(reader.cacheControl, "public, max-age=300");
    assert.ok(report.checks.find((c) => c.id === "browser and reader bodies identical").ok);
    assertRedacted(lb.port, stdout, stderr);

    // Same thing in-process with the real global fetch over loopback, rollback on /pricing.
    const direct = await runStagingVerify({ baseUrl: lb.baseUrl, phase: "rollback" });
    assert.equal(direct.ok, true);
    assertNoPortInJson(direct, lb.port);
  });

  test("--phase on against a disabled Worker fails (exit 1)", async (t) => {
    const lb = await startLoopback(t, { mode: "disabled" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--json"]);
    assert.equal(code, 1);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, false);
    assert.ok(report.checks.some((c) => !c.ok && /reader1: compact private reader HTML/.test(c.id)));
    assertRedacted(lb.port, stdout, stderr);
  });

  test("--phase rollback against a still-active Worker fails (exit 1)", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "rollback", "--json"]);
    assert.equal(code, 1);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, false);
    assert.ok(report.checks.some((c) => !c.ok && c.id === "browser and reader bodies identical"));
    assert.ok(report.checks.some((c) => !c.ok && c.id === "browser public optimizable cache-control; reader not private/no-store and the same"));
    assertRedacted(lb.port, stdout, stderr);
  });

  test("--phase before against a still-active Worker fails (exit 1)", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const report = await runStagingVerify({ baseUrl: lb.baseUrl, phase: "before" });
    assert.equal(report.ok, false);
  });

  const serverError = () => new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html", "cache-control": "no-store" } });
  const faults = {
    "500 on RSC": { kind: "rsc", respond: serverError, failing: /^rsc bypass: same as browser/ },
    "500 on excluded path": { kind: "excluded", respond: serverError, failing: /^excluded path: same 2xx\/3xx response as a browser/ },
    "empty 200 on reader": {
      kind: "reader",
      respond: () => new Response("", { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "User-Agent" } }),
      failing: /^reader[12]: compact private reader HTML equal to core\.optimize\(browser HTML\)$/,
    },
    "500 on cookie bypass": { kind: "cookie", respond: serverError, failing: /^cookie bypass: same as browser/ },
    "500 on HEAD": { kind: "head", respond: serverError, failing: /^HEAD: / },
  };
  for (const [label, f] of Object.entries(faults)) {
    test(`--phase on with injected ${label}: ok false`, async (t) => {
      const lb = await startLoopback(t, { mode: "active", fault: (kind) => (kind === f.kind ? f.respond() : null) });
      const report = await runStagingVerify({ baseUrl: lb.baseUrl, phase: "on" });
      assert.equal(report.ok, false);
      const failed = report.checks.filter((c) => !c.ok).map((c) => c.id);
      assert.ok(failed.some((id) => f.failing.test(id)), failed.join(" | "));
      assertNoPortInJson(report, lb.port);
    });
  }

  test("--excluded-path /old-pricing: the 301 is recorded, never followed off-origin", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--excluded-path", "/old-pricing", "--json"]);
    assert.equal(code, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    const excluded = report.observations.find((o) => o.label === "excluded");
    assert.equal(excluded.status, 301);
    assert.equal(excluded.error, undefined);
    assert.equal(excluded.cacheControl, "public, max-age=86400");
    assert.ok(!stdout.includes("kestrel.example"), "redirect target not reported");
    assertNoPortInJson(report, lb.port);
    assertRedacted(lb.port, stdout, stderr);
  });

  // Realistic edge misconfigurations that rewrite the real Worker's reader response.
  const misconfigs = {
    "Browser Cache TTL override rewrites reader cache-control": {
      mutate: (h) => h.set("cache-control", "public, max-age=14400"),
      evidence: (e) => assert.equal(e.cacheControl, "public, max-age=14400"),
    },
    "stale vercel-cdn-cache-control left on reader": {
      mutate: (h) => h.set("vercel-cdn-cache-control", "max-age=3600"),
      evidence: (e) => assert.deepEqual(e.staleHeadersPresent, ["vercel-cdn-cache-control"]),
    },
    "stale edge-control left on reader": {
      mutate: (h) => h.set("edge-control", "cache-maxage=3600"),
      evidence: (e) => assert.deepEqual(e.staleHeadersPresent, ["edge-control"]),
    },
  };
  for (const [label, m] of Object.entries(misconfigs)) {
    test(`--phase on with ${label}: ok false, reader1 and reader2 fail`, async (t) => {
      const lb = await startLoopback(t, { mode: "active", mutate: (kind, h) => { if (kind === "reader") m.mutate(h); } });
      const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--json"]);
      assert.equal(code, 1, stderr);
      const report = JSON.parse(stdout);
      assert.equal(report.ok, false);
      for (const r of ["reader1", "reader2"]) {
        const c = report.checks.find((x) => x.id === `${r}: ${READER_CHECK}`);
        assert.equal(c.ok, false, r);
        m.evidence(c.evidence);
      }
      // Only the reader checks fail: browsers and bypasses are unaffected.
      assert.deepEqual(report.checks.filter((c) => !c.ok).map((c) => c.id),
        [`reader1: ${READER_CHECK}`, `reader2: ${READER_CHECK}`]);
      assertNoPortInJson(report, lb.port);
      assertRedacted(lb.port, stdout, stderr);
    });
  }

  test("injected 500 on RSC also fails through the CLI (exit 1)", async (t) => {
    const lb = await startLoopback(t, { mode: "active", fault: (kind) => (kind === "rsc" ? serverError() : null) });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on"]);
    assert.equal(code, 1);
    assert.match(stdout, /FAIL rsc bypass: same as browser with RSC: 1/);
    assert.match(stdout, /\nFAILED: /);
    assertRedacted(lb.port, stdout, stderr);
  });

  test("an unreachable origin reports an error code, never the URL", async () => {
    // Bind and release a loopback port so it refuses connections.
    const dead = createServer();
    await new Promise((r) => dead.listen(0, "127.0.0.1", r));
    const { port } = dead.address();
    await new Promise((r) => dead.close(r));
    const report = await runStagingVerify({ baseUrl: `http://127.0.0.1:${port}`, phase: "before", timeoutMs: 2000 });
    assert.equal(report.ok, false);
    for (const o of report.observations) assert.ok(typeof o.error === "string" && o.error.length > 0);
    assertNoPortInJson(report, port);
  });
});

// ---------------------------------------------------------------- 4. cdnCacheProof honesty

// In-process fetchImpl: the real Worker answers. Only the plain browser1/browser2
// GETs on /pricing get a scripted cf-cache-status, in order; headBrowser,
// queryBrowser, excludedBrowser, cookieBrowser and rscBrowser never consume the
// sequence. `readers` optionally scripts reader1/reader2 the same way.
function scriptedFetch(sequence, { readers = [] } = {}) {
  const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
  const counts = { browser: 0, reader: 0 };
  const scripts = { browser: sequence, reader: readers };
  return async (target, init) => {
    const url = new URL(target);
    const request = new Request(`https://kestrel.example${url.pathname}${url.search}`, init);
    const kind = probeKind(request);
    const response = await w.fetch(request, {}, {});
    if ((kind !== "browser" && kind !== "reader") || url.pathname !== "/pricing") return response;
    const value = scripts[kind][counts[kind]++];
    if (value === undefined || value === null) return response;
    const headers = new Headers(response.headers);
    headers.set("cf-cache-status", value);
    return new Response(response.body, { status: response.status, headers });
  };
}

describe("edge verify: cdnCacheProof distinguishes the edge cache from Worker responses", () => {
  test("scriptedFetch scripts only browser1/browser2, never the browser-side bypass probes", async () => {
    const report = await runStagingVerify({ baseUrl: "https://staging.example", phase: "on", fetchImpl: scriptedFetch(["MISS", "HIT", "STALE", "STALE"]) });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    const status = Object.fromEntries(report.observations.map((o) => [o.label, o.cfCacheStatus]));
    assert.equal(status.browser1, "MISS");
    assert.equal(status.browser2, "HIT");
    for (const label of ["headBrowser", "queryBrowser", "excludedBrowser", "cookieBrowser", "rscBrowser", "reader1", "reader2"])
      assert.equal(status[label], null, label);
    assert.equal(report.cdnCacheProof, "observed-hit");
  });

  const table = [
    [["MISS", "HIT"], "observed-hit"],
    [["EXPIRED", "HIT"], "observed-hit"],
    [["NONE", "HIT"], "observed-hit"],
    [["REVALIDATED", "HIT"], "observed-hit"],
    [["miss", "hit"], "observed-hit"],
    [[null, null], "unobserved"],
    [["NONE", "NONE"], "unobserved"],
    [["UNKNOWN", "UNKNOWN"], "unobserved"],
    [["NONE", "UNKNOWN"], "unobserved"],
    [[null, "NONE"], "unobserved"],
    [["UNKNOWN", null], "unobserved"],
    [["DYNAMIC", "DYNAMIC"], "observed-no-hit"],
    [["MISS", "MISS"], "observed-no-hit"],
    [["NONE", "DYNAMIC"], "observed-no-hit"],
    [["HIT", "MISS"], "observed-no-hit"],
    [["BYPASS", "BYPASS"], "observed-no-hit"],
  ];
  for (const [[s1, s2], expected] of table) {
    test(`${s1 ?? "absent"} -> ${s2 ?? "absent"} => ${expected}`, async () => {
      const report = await runStagingVerify({ baseUrl: "https://staging.example", phase: "on", fetchImpl: scriptedFetch([s1, s2]) });
      assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
      assert.equal(report.cdnCacheProof, expected);
      const [b1, , b2] = report.observations;
      assert.equal(b1.cfCacheStatus, s1);
      assert.equal(b2.cfCacheStatus, s2);
      assert.ok(!JSON.stringify(report).includes("staging.example"), "origin redacted");
    });
  }

  test("report.note separates Cloudflare's edge cache from Worker-generated responses", async () => {
    const report = await runStagingVerify({ baseUrl: "https://staging.example", phase: "on", fetchImpl: scriptedFetch([null, null]) });
    assert.match(report.note, /edge cache/i);
    assert.match(report.note, /not the Worker/);
    assert.match(report.note, /Worker-generated response/);
    assert.match(report.note, /NONE\/UNKNOWN/);
    assert.match(report.note, /fetch\(\) subrequest/);
    assert.match(report.note, /cf-cache-status: HIT/);
    assert.match(report.note, /"unobserved"/);
    assert.match(report.note, /Repeated requests alone do not prove warm edge caching/);
    assert.match(report.note, /browser1\/browser2/);
    assert.match(report.note, /Reader responses fail conservatively on a visible cache hit \(cf-cache-status HIT\/REVALIDATED\/STALE\)/);
    assert.match(report.note, /absent, NONE or UNKNOWN status is not proof that no reader variant was cached/);
  });

  test("before/rollback phases make no edge-cache claim", async () => {
    for (const phase of ["before", "rollback"]) {
      const w = createWorker({ paths: [], upstream: fetchOrigin });
      const fetchImpl = async (target, init) => w.fetch(new Request(`https://kestrel.example${new URL(target).pathname}`, init), {}, {});
      const report = await runStagingVerify({ baseUrl: "https://staging.example", phase, fetchImpl });
      assert.equal(report.ok, true);
      assert.equal("cdnCacheProof" in report, false);
      assert.doesNotMatch(report.note, /Reader responses fail conservatively/);
    }
  });

  test("loopback: MISS -> HIT headers over real HTTP report observed-hit; NONE -> UNKNOWN stays unobserved", async (t) => {
    const hit = await startLoopback(t, { mode: "active", cfCacheStatus: ["MISS", "HIT"] });
    const a = await runCli(["--base-url", hit.baseUrl, "--phase", "on", "--json"]);
    assert.equal(a.code, 0, a.stdout + a.stderr);
    assert.equal(JSON.parse(a.stdout).cdnCacheProof, "observed-hit");
    assertRedacted(hit.port, a.stdout, a.stderr);

    const silent = await startLoopback(t, { mode: "active", cfCacheStatus: ["NONE", "UNKNOWN"] });
    const b = await runCli(["--base-url", silent.baseUrl, "--phase", "on", "--json"]);
    assert.equal(b.code, 0, b.stdout + b.stderr);
    assert.equal(JSON.parse(b.stdout).cdnCacheProof, "unobserved");
    assertRedacted(silent.port, b.stdout, b.stderr);
  });
});

// ---------------------------------------------------------------- 5. misconfiguration regressions

// In-process fetchImpl over the real Worker (active or disabled) and offline origin.
// `respond({ kind, n, request, real })` may return a replacement Response for the
// n-th request of a probeKind; returning undefined serves the real Worker response.
function stagedFetch({ mode = "active", respond = null } = {}) {
  const worker = createWorker({ paths: mode === "active" ? ENROLLED_PATHS : [], upstream: fetchOrigin });
  const seen = {};
  return async (target, init) => {
    const url = new URL(target);
    const request = new Request(`https://kestrel.example${url.pathname}${url.search}`, init);
    const kind = probeKind(request);
    const n = (seen[kind] = (seen[kind] ?? 0) + 1);
    const real = () => worker.fetch(request, {}, {});
    return (await respond?.({ kind, n, request, real })) ?? real();
  };
}

// The same response with headers replaced (body and status kept).
async function withHeaders(responsePromise, set) {
  const response = await responsePromise;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(set)) headers.set(name, value);
  return new Response(response.body, { status: response.status, headers });
}

// main() in-process with --json: the CLI's exit code and report, no child process.
async function runMain(fetchImpl, args) {
  const out = sink();
  const err = sink();
  const code = await main(["--base-url", "https://staging.example", ...args, "--json"], { stdout: out, stderr: err, fetchImpl });
  return { code, report: out.text ? JSON.parse(out.text) : null, stdout: out.text, stderr: err.text };
}

const failedIds = (report) => report.checks.filter((c) => !c.ok).map((c) => c.id);
const okOf = (report, id) => report.checks.find((c) => c.id === id)?.ok;

// Real Worker output for a reader on /pricing: the compact optimized HTML.
async function compactPricing() {
  const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
  const ua = USER_AGENTS.readers["ChatGPT-User"];
  return (await w.fetch(new Request("https://kestrel.example/pricing", { headers: { "user-agent": ua } }), {}, {})).text();
}
const publicHtml = (body) => new Response(body, {
  status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
});

describe("edge verify: cached reader responses fail --phase on", () => {
  for (const status of ["HIT", "REVALIDATED", "STALE", "hit"]) {
    for (const which of ["reader1", "reader2"]) {
      test(`${which} cf-cache-status: ${status} fails even with browser MISS -> HIT (exit 1)`, async () => {
        const readers = which === "reader1" ? [status, null] : [null, status];
        const { code, report } = await runMain(scriptedFetch(["MISS", "HIT"], { readers }), ["--phase", "on"]);
        assert.equal(code, 1);
        assert.equal(report.ok, false);
        assert.equal(report.cdnCacheProof, "observed-hit");
        const failed = failedIds(report);
        assert.ok(failed.includes(`${which}: not a visible edge cache hit (HIT/REVALIDATED/STALE)`), failed.join(" | "));
        assert.ok(failed.includes(`${which}: ${READER_CHECK}`), failed.join(" | "));
        assert.ok(failed.every((id) => id.startsWith(`${which}:`)), "only the cached reader fails");
      });
    }
  }

  for (const status of [null, "NONE", "UNKNOWN", "DYNAMIC", "none"]) {
    test(`readers with cf-cache-status ${status ?? "absent"} still pass (exit 0, observed-hit)`, async () => {
      const { code, report } = await runMain(scriptedFetch(["MISS", "HIT"], { readers: [status, status] }), ["--phase", "on"]);
      assert.equal(code, 0, JSON.stringify(report.checks.filter((c) => !c.ok)));
      assert.equal(report.ok, true);
      assert.equal(report.cdnCacheProof, "observed-hit");
      for (const r of ["reader1", "reader2"]) assert.equal(report.observations.find((o) => o.label === r).cfCacheStatus, status);
    });
  }
});

describe("edge verify: reader body must equal core.optimize(browser HTML)", () => {
  test("loopback: tiny broken reader stub with private, no-store and Vary: User-Agent fails (exit 1)", async (t) => {
    const stub = () => new Response("<html><body>broken stub</body></html>", {
      status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "User-Agent" },
    });
    const lb = await startLoopback(t, { mode: "active", fault: (kind) => (kind === "reader" ? stub() : null) });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--json"]);
    assert.equal(code, 1, stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, false);
    assert.deepEqual(failedIds(report), [`reader1: ${READER_CHECK}`, `reader2: ${READER_CHECK}`]);
    const r1 = report.checks.find((c) => c.id === `reader1: ${READER_CHECK}`).evidence;
    assert.equal(r1.cacheControl, "private, no-store");
    assert.ok(r1.bytes < r1.expectedBytes);
    assert.ok(!stdout.includes("broken stub"), "body text never reported");
    assertRedacted(lb.port, stdout, stderr);
  });

  test("reader2 slightly different from a valid reader1 fails reader1/reader2 byte-identical (exit 1)", async () => {
    const fetchImpl = stagedFetch({
      respond: async ({ kind, n, real }) => {
        if (kind !== "reader" || n !== 2) return undefined;
        const response = await real();
        const html = (await response.text()).replace("</body>", "<p>.</p></body>");
        return new Response(html, { status: response.status, headers: response.headers });
      },
    });
    const { code, report } = await runMain(fetchImpl, ["--phase", "on"]);
    assert.equal(code, 1);
    assert.equal(report.ok, false);
    const failed = failedIds(report);
    assert.ok(failed.includes("reader1 and reader2 byte-identical"), failed.join(" | "));
    assert.ok(failed.includes(`reader2: ${READER_CHECK}`));
    assert.equal(okOf(report, `reader1: ${READER_CHECK}`), true, "reader1 itself is valid");
  });
});

describe("edge verify: directive-aware Cache-Control (reordered, extended, partial, malformed)", () => {
  const FORBIDDEN = ["no-store, private", "private, no-store, max-age=0", "private", "no-store", 'public, ext="unclosed'];
  const targets = {
    "browser1 (--phase on)": {
      phase: "on", mode: "active", kinds: (kind, n) => kind === "browser" && n === 1,
      failing: (ids) => ids.includes("browser1: 200 HTML, public optimizable cache-control"),
    },
    "before (browser and reader)": {
      phase: "before", mode: "disabled", kinds: (kind) => kind === "browser" || kind === "reader",
      failing: (ids) => ids.includes("browser public optimizable cache-control; reader not private/no-store and the same"),
    },
    "rollback (browser and reader)": {
      phase: "rollback", mode: "disabled", kinds: (kind) => kind === "browser" || kind === "reader",
      failing: (ids) => ids.includes("browser public optimizable cache-control; reader not private/no-store and the same"),
    },
    "query and queryBrowser (--phase on)": {
      phase: "on", mode: "active", kinds: (kind) => kind === "query" || kind === "queryBrowser",
      failing: (ids) => ids.includes("query bypass: same as browser with the same query, not private/no-store"),
    },
    "HEAD and headBrowser (--phase on)": {
      phase: "on", mode: "active", kinds: (kind) => kind === "head" || kind === "headBrowser",
      failing: (ids) => ids.some((id) => id.startsWith("HEAD: ")),
    },
  };
  for (const [label, target] of Object.entries(targets)) {
    for (const cc of FORBIDDEN) {
      test(`${label} with Cache-Control ${JSON.stringify(cc)}: ok false (exit 1)`, async () => {
        const fetchImpl = stagedFetch({
          mode: target.mode,
          respond: ({ kind, n, real }) => (target.kinds(kind, n) ? withHeaders(real(), { "cache-control": cc }) : undefined),
        });
        const { code, report } = await runMain(fetchImpl, ["--phase", target.phase]);
        assert.equal(code, 1);
        assert.equal(report.ok, false);
        assert.ok(target.failing(failedIds(report)), failedIds(report).join(" | "));
      });
    }
  }

  for (const cc of ["public, private, no-store", "private, no-store, s-maxage=3600"]) {
    test(`readers with Cache-Control ${JSON.stringify(cc)} (shared-cache grant): ok false (exit 1)`, async () => {
      const fetchImpl = stagedFetch({ respond: ({ kind, real }) => (kind === "reader" ? withHeaders(real(), { "cache-control": cc }) : undefined) });
      const { code, report } = await runMain(fetchImpl, ["--phase", "on"]);
      assert.equal(code, 1);
      assert.equal(report.ok, false);
      assert.deepEqual(failedIds(report), [`reader1: ${READER_CHECK}`, `reader2: ${READER_CHECK}`]);
    });
  }

  test('readers with reordered "no-store, private" and the exact optimized body pass (exit 0)', async () => {
    const fetchImpl = stagedFetch({ respond: ({ kind, real }) => (kind === "reader" ? withHeaders(real(), { "cache-control": "no-store, private" }) : undefined) });
    const { code, report } = await runMain(fetchImpl, ["--phase", "on"]);
    assert.equal(code, 0, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.equal(report.ok, true);
    assert.equal(report.observations.find((o) => o.label === "reader1").cacheControl, "no-store, private");
  });

  test('origin sending positive s-maxage without public passes --phase on (exit 0), while s-maxage=0 fails', async () => {
    const okFetch = stagedFetch({
      respond: ({ kind, real }) => (kind !== "reader" && kind !== "readerMarkdown"
        ? withHeaders(real(), { "cache-control": "s-maxage=1800, stale-while-revalidate" })
        : undefined),
    });
    const ok = await runMain(okFetch, ["--phase", "on"]);
    assert.equal(ok.code, 0, JSON.stringify(ok.report.checks.filter((c) => !c.ok)));
    assert.equal(ok.report.ok, true);

    const zeroFetch = stagedFetch({
      respond: ({ kind, n, real }) => (kind === "browser" && n === 1
        ? withHeaders(real(), { "cache-control": "s-maxage=0" })
        : undefined),
    });
    const zero = await runMain(zeroFetch, ["--phase", "on"]);
    assert.equal(zero.code, 1);
    assert.equal(zero.report.ok, false);
    assert.ok(failedIds(zero.report).includes("browser1: 200 HTML, public optimizable cache-control"), failedIds(zero.report).join(" | "));
  });

  test('loopback: "no-store, private" on the origin fails --phase rollback through the CLI (exit 1)', async (t) => {
    const lb = await startLoopback(t, {
      mode: "disabled",
      mutate: (kind, h) => { if (kind === "browser" || kind === "reader") h.set("cache-control", "no-store, private"); },
    });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "rollback", "--json"]);
    assert.equal(code, 1, stderr);
    const report = JSON.parse(stdout);
    assert.equal(okOf(report, "browser public optimizable cache-control; reader not private/no-store and the same"), false);
    assertRedacted(lb.port, stdout, stderr);
  });
});

describe("edge verify: RSC and cookie bypass parity", () => {
  const FLIGHT = '0:["$","div",null,{"children":"Kestrel pricing"}]\n';
  const flight = () => new Response(FLIGHT, {
    status: 200, headers: { "content-type": "text/x-component", "cache-control": "public, max-age=300", vary: "RSC" },
  });

  test("RSC: 1 returning a 200 text/x-component Flight payload to both rsc and rscBrowser passes (exit 0)", async () => {
    const fetchImpl = stagedFetch({ respond: ({ kind }) => (kind === "rsc" || kind === "rscBrowser" ? flight() : undefined) });
    const { code, report } = await runMain(fetchImpl, ["--phase", "on"]);
    assert.equal(code, 0, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.equal(report.ok, true);
    for (const label of ["rsc", "rscBrowser"]) {
      const o = report.observations.find((x) => x.label === label);
      assert.equal(o.status, 200, label);
      assert.equal(o.contentType, "text/x-component", label);
    }
    assert.equal(okOf(report, "rsc bypass: same as browser with RSC: 1 (status, content-type, body, cache-control)"), true);
  });

  test("a Worker that optimizes a cookied reader request while cookieBrowser gets the origin fails (exit 1)", async () => {
    // Misconfigured: the cookie probe is answered as if it were a plain reader GET.
    const misconfigured = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    const fetchImpl = stagedFetch({
      respond: ({ kind, request }) => {
        if (kind !== "cookie") return undefined;
        const headers = new Headers(request.headers);
        headers.delete("cookie");
        return misconfigured.fetch(new Request(request.url, { method: request.method, headers }), {}, {});
      },
    });
    const { code, report } = await runMain(fetchImpl, ["--phase", "on"]);
    assert.equal(code, 1);
    assert.equal(report.ok, false);
    assert.deepEqual(failedIds(report), ["cookie bypass: same as browser with the same cookie"]);
    const cookie = report.observations.find((o) => o.label === "cookie");
    const cookieBrowser = report.observations.find((o) => o.label === "cookieBrowser");
    assert.equal(cookie.cacheControl, "private, no-store");
    assert.ok(cookie.bytes < cookieBrowser.bytes, "reader got the compact page");
  });

  test("an origin answering cookied requests with Cache-Control: private and identical bodies passes (exit 0)", async () => {
    const fetchImpl = stagedFetch({
      respond: ({ kind, real }) => (kind === "cookie" || kind === "cookieBrowser" ? withHeaders(real(), { "cache-control": "private" }) : undefined),
    });
    const { code, report } = await runMain(fetchImpl, ["--phase", "on"]);
    assert.equal(code, 0, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.equal(report.ok, true);
    for (const label of ["cookie", "cookieBrowser"]) assert.equal(report.observations.find((o) => o.label === label).cacheControl, "private", label);
    assert.equal(okOf(report, "cookie bypass: same as browser with the same cookie"), true);
  });
});

describe("edge verify: --excluded-path compares against a same-input browser probe", () => {
  test("loopback: --excluded-path /account (private + Set-Cookie) passes (exit 0)", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--excluded-path", "/account", "--json"]);
    assert.equal(code, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    const excluded = report.observations.find((o) => o.label === "excluded");
    assert.equal(excluded.status, 200);
    assert.match(excluded.cacheControl, /private/);
    assert.ok(!stdout.includes("kestrel_session"), "Set-Cookie value never reported");
    assertNoPortInJson(report, lb.port);
    assertRedacted(lb.port, stdout, stderr);
  });

  test("loopback: --excluded-path /old-pricing (301 not followed) passes with zero URL leak", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--excluded-path", "/old-pricing", "--json"]);
    assert.equal(code, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    for (const label of ["excluded", "excludedBrowser"]) assert.equal(report.observations.find((o) => o.label === label).status, 301);
    assert.equal(okOf(report, "excluded path: same 2xx/3xx response as a browser (status, body, cache-control, redirect target)"), true);
    assert.ok(!stdout.includes("kestrel.example"), "redirect target not reported");
    assert.ok(!/"_?location"\s*:/i.test(stdout), "no Location value reported");
    assertNoPortInJson(report, lb.port);
    assertRedacted(lb.port, stdout, stderr);
  });

  test("loopback: excluded 301 to a different target than the browser's fails (sameLocation false), zero URL leak", async (t) => {
    // Same status and cache-control as the real /old-pricing 301, different target.
    const evil = () => new Response(null, {
      status: 301, headers: { location: "https://evil.example/other", "cache-control": "public, max-age=86400" },
    });
    const lb = await startLoopback(t, { mode: "active", fault: (kind) => (kind === "excluded" ? evil() : null) });
    const browser = await fetchOrigin(new Request("https://kestrel.example/old-pricing"));
    assert.equal(browser.status, 301);
    assert.equal(browser.headers.get("location"), "https://kestrel.example/pricing", "fixture: real redirect target");
    for (const json of [true, false]) {
      const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--excluded-path", "/old-pricing", ...(json ? ["--json"] : [])]);
      assert.equal(code, 1, stderr);
      for (const leak of ["evil.example", "kestrel.example"]) assert.ok(!stdout.includes(leak) && !stderr.includes(leak), `${leak} leaked`);
      assertRedacted(lb.port, stdout, stderr);
      if (!json) continue;
      const report = JSON.parse(stdout);
      assert.equal(report.ok, false);
      const id = "excluded path: same 2xx/3xx response as a browser (status, body, cache-control, redirect target)";
      assert.deepEqual(failedIds(report), [id]);
      const c = report.checks.find((x) => x.id === id);
      assert.equal(c.evidence.sameLocation, false);
      assert.equal(c.evidence.status, 301);
      assert.equal(c.evidence.refStatus, 301);
      assertNoPortInJson(report, lb.port);
    }
  });

  test("loopback: --excluded-path /does-not-exist (404) fails (exit 1)", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--excluded-path", "/does-not-exist", "--json"]);
    assert.equal(code, 1, stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, false);
    assert.equal(report.observations.find((o) => o.label === "excluded").status, 404);
    assert.deepEqual(failedIds(report), ["excluded path: same 2xx/3xx response as a browser (status, body, cache-control, redirect target)"]);
    assertRedacted(lb.port, stdout, stderr);
  });

  for (const cc of ["private, no-store", "no-store, private"]) {
    test(`loopback: excluded /app accidentally optimized for readers (${cc}) fails (exit 1)`, async (t) => {
      const shell = await (await fetchOrigin(new Request("https://kestrel.example/app"))).text();
      const compact = shell.replace(/<script\b[\s\S]*?<\/script>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
      assert.ok(compact.length < shell.length, "fixture: compact /app is smaller");
      const optimizedApp = () => new Response(compact, {
        status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": cc, vary: "Accept-Encoding, User-Agent" },
      });
      const lb = await startLoopback(t, { mode: "active", fault: (kind) => (kind === "excluded" ? optimizedApp() : null) });
      const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--excluded-path", "/app", "--json"]);
      assert.equal(code, 1, stderr);
      const report = JSON.parse(stdout);
      assert.equal(report.ok, false);
      assert.deepEqual(failedIds(report), ["excluded path: same 2xx/3xx response as a browser (status, body, cache-control, redirect target)"]);
      assertRedacted(lb.port, stdout, stderr);
    });
  }
});

describe("edge verify: poisoned caches and --baseline-sha256", () => {
  const POISON_CHECK = "browser is optimizable original HTML (not already stripped/poisoned)";

  for (const phase of ["rollback", "before"]) {
    test(`poisoned shared cache (compact HTML, public) to browser and reader fails --phase ${phase} without a baseline`, async () => {
      const compact = await compactPricing();
      const fetchImpl = stagedFetch({ mode: "disabled", respond: ({ kind }) => (kind === "browser" || kind === "reader" ? publicHtml(compact) : undefined) });
      const { code, report } = await runMain(fetchImpl, ["--phase", phase]);
      assert.equal(code, 1);
      assert.equal(report.ok, false);
      assert.deepEqual(failedIds(report), [POISON_CHECK], "identical bodies and public headers alone do not pass");
    });
  }

  test("loopback: poisoned shared cache fails --phase rollback through the CLI (exit 1)", async (t) => {
    const compact = await compactPricing();
    const lb = await startLoopback(t, { mode: "disabled", fault: (kind) => (kind === "browser" || kind === "reader" ? publicHtml(compact) : null) });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "rollback", "--json"]);
    assert.equal(code, 1, stderr);
    assert.deepEqual(failedIds(JSON.parse(stdout)), [POISON_CHECK]);
    assertRedacted(lb.port, stdout, stderr);
  });

  test("--phase on where the browser already gets a stripped stub fails", async () => {
    const compact = await compactPricing();
    const fetchImpl = stagedFetch({ respond: ({ kind }) => (kind === "browser" ? publicHtml(compact) : undefined) });
    const { code, report } = await runMain(fetchImpl, ["--phase", "on"]);
    assert.equal(code, 1);
    assert.equal(report.ok, false);
    assert.ok(failedIds(report).includes("browser origin page is optimizable and shrinks under core.optimize()"), failedIds(report).join(" | "));
  });

  test("loopback: baseline.sha256 from --phase before pins rollback and on; an origin change fails", async (t) => {
    const lb = await startLoopback(t, { mode: "disabled" });
    const before = await runStagingVerify({ baseUrl: lb.baseUrl, phase: "before" });
    assert.equal(before.ok, true);
    const sha = before.baseline.sha256;
    assert.match(sha, /^[0-9a-f]{64}$/);
    assert.ok(before.baseline.bytes > 0);

    // Pinned rollback: lowercase and uppercase both pass.
    for (const pin of [sha, sha.toUpperCase()]) {
      const r = await runStagingVerify({ baseUrl: lb.baseUrl, phase: "rollback", baselineSha256: pin });
      assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
      assert.equal(okOf(r, "browser: body matches --baseline-sha256"), true);
    }
    const cli = await runCli(["--base-url", lb.baseUrl, "--phase", "rollback", "--baseline-sha256", sha.toUpperCase(), "--json"]);
    assert.equal(cli.code, 0, cli.stdout + cli.stderr);
    assertRedacted(lb.port, cli.stdout, cli.stderr);

    // Pinned --phase on against the active Worker.
    lb.state.mode = "active";
    const on = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--baseline-sha256", sha, "--json"]);
    assert.equal(on.code, 0, on.stdout + on.stderr);
    assert.equal(okOf(JSON.parse(on.stdout), "browser1: body matches --baseline-sha256"), true);

    // The origin HTML changes but is still optimizable: only the pin catches it.
    lb.state.editOrigin = (html) => html.replace("</body>", "<p>Annual billing is now available on every plan.</p></body>");
    const changedOn = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--baseline-sha256", sha, "--json"]);
    assert.equal(changedOn.code, 1);
    const changedOnReport = JSON.parse(changedOn.stdout);
    assert.deepEqual(failedIds(changedOnReport), ["browser1: body matches --baseline-sha256"]);
    assert.notEqual(changedOnReport.baseline.sha256, sha);

    lb.state.mode = "disabled";
    const changed = await runCli(["--base-url", lb.baseUrl, "--phase", "rollback", "--baseline-sha256", sha, "--json"]);
    assert.equal(changed.code, 1);
    const changedReport = JSON.parse(changed.stdout);
    assert.equal(changedReport.ok, false);
    assert.deepEqual(failedIds(changedReport), ["browser: body matches --baseline-sha256"]);
    assert.equal(okOf(changedReport, POISON_CHECK), true, "still optimizable, so only the pin detects the change");
    const unpinned = await runStagingVerify({ baseUrl: lb.baseUrl, phase: "rollback" });
    assert.equal(unpinned.ok, true, "without a pin the changed page still passes");
    assertRedacted(lb.port, changed.stdout, changed.stderr, changedOn.stdout, changedOn.stderr);
  });

  const VALID = "deadbeef".repeat(8);
  const INVALID = {
    "too short (63)": VALID.slice(1),
    "too long (65)": `${VALID}0`,
    "non-hex": `${"deadbeef".repeat(7)}secretzz`,
    "word": "secretpass",
  };
  for (const [label, value] of Object.entries(INVALID)) {
    test(`--baseline-sha256 ${label}: exit 2 and runStagingVerify rejects, zero echo`, async () => {
      let fetched = 0;
      const fetchImpl = async () => { fetched += 1; throw new Error("no"); };
      for (const args of [
        ["--base-url", "https://staging.example", "--phase", "rollback", "--baseline-sha256", value],
        ["--base-url", "https://staging.example", "--phase", "on", `--baseline-sha256=${value}`],
      ]) {
        const out = sink();
        const err = sink();
        assert.equal(await main(args, { stdout: out, stderr: err, fetchImpl }), 2);
        assert.equal(out.text, "");
        assert.match(err.text, /--baseline-sha256 must be exactly 64 hex characters/);
        for (const leak of [value, "deadbeef", "secret", "staging.example"]) assert.ok(!err.text.includes(leak), `${leak} leaked`);
      }
      await assert.rejects(runStagingVerify({ baseUrl: "https://staging.example", phase: "rollback", baselineSha256: value, fetchImpl }), (error) => {
        for (const leak of [value, "deadbeef", "secret"]) assert.ok(!error.message.includes(leak), `${leak} in error`);
        return true;
      });
      assert.equal(fetched, 0);
    });
  }

  test("--baseline-sha256 without --base-url: exit 2 with zero echo (in-process and real CLI)", async () => {
    const out = sink();
    const err = sink();
    assert.equal(await main(["--baseline-sha256", VALID], { stdout: out, stderr: err }), 2);
    assert.equal(out.text, "");
    assert.match(err.text, /need --base-url/);
    assert.ok(!err.text.includes(VALID) && !err.text.includes("deadbeef"));
    for (const args of [["--baseline-sha256", VALID], ["--base-url", "https://staging.example", "--phase", "on", "--baseline-sha256", "secretpass"]]) {
      const { code, stdout, stderr } = await runCli(args);
      assert.equal(code, 2, args.join(" "));
      assert.equal(stdout, "");
      for (const leak of [VALID, "deadbeef", "secretpass", "staging.example"]) assert.ok(!stderr.includes(leak), `${leak} leaked`);
    }
  });
});

describe("edge verify: inspectWranglerConfig", () => {
  const VALID_TOML = readFileSync(join(ROOT, "adapters", "cloudflare", "wrangler.toml"), "utf8");
  const ROUTES_BLOCK = /routes = \[[\s\S]*?\n\]\n/;

  test("the shipped wrangler.toml passes every check", () => {
    assert.ok(ROUTES_BLOCK.test(VALID_TOML), "fixture: routes block present");
    const r = inspectWranglerConfig(VALID_TOML);
    assert.equal(r.ok, true, JSON.stringify(r.checks));
    assert.ok(Object.values(r.checks).every(Boolean));
    assert.equal(r.main, "index.mjs");
  });

  const rejects = {
    'singular route = "kestrel.example/*"': {
      toml: `${VALID_TOML}\nroute = "kestrel.example/*"\n`, failing: ["noSingularRoute", "noWildcard"],
    },
    'singular route = { pattern = "kestrel.example/pricing" }': {
      toml: VALID_TOML.replace(ROUTES_BLOCK, 'route = { pattern = "kestrel.example/pricing", zone_name = "kestrel.example" }\n'), failing: ["noSingularRoute"],
    },
    "double-quoted bare string routes": {
      toml: VALID_TOML.replace(ROUTES_BLOCK, 'routes = ["kestrel.example/pricing", "kestrel.example/guides/migration"]\n'), failing: ["noBareStringRoutes"],
    },
    "single-quoted bare string routes": {
      toml: VALID_TOML.replace(ROUTES_BLOCK, "routes = ['kestrel.example/pricing', 'kestrel.example/guides/migration']\n"), failing: ["noBareStringRoutes"],
    },
    "wildcard in a live route pattern": {
      toml: VALID_TOML.replace('pattern = "kestrel.example/pricing"', 'pattern = "kestrel.example/pricing*"'), failing: ["noWildcard"],
    },
    "wildcard in MARQUE_PATHS": {
      toml: `${VALID_TOML}\n[vars]\nMARQUE_PATHS = "/pricing,/guides/*"\n`, failing: ["marquePathsNoWildcard", "noWildcard"],
    },
    "missing main": {
      toml: VALID_TOML.replace(/^main = .*\n/m, ""), failing: ["mainExists"],
    },
    "main pointing at a missing file": {
      toml: VALID_TOML.replace(/^main = .*$/m, 'main = "missing.mjs"'), failing: ["mainExists"],
    },
    "invalid compatibility_date 2026-02-30": {
      toml: VALID_TOML.replace(/^compatibility_date = .*$/m, 'compatibility_date = "2026-02-30"'), failing: ["compatibilityDateValid"],
    },
  };
  for (const [label, { toml, failing }] of Object.entries(rejects)) {
    test(`rejects ${label}`, () => {
      assert.notEqual(toml, VALID_TOML, "fixture edit applied");
      const r = inspectWranglerConfig(toml);
      assert.equal(r.ok, false);
      for (const key of failing) assert.equal(r.checks[key], false, key);
    });
  }

  test("ignores * inside full-line and inline # comments", () => {
    const toml = VALID_TOML
      .replace("workers_dev = false", 'workers_dev = false # never "*" or kestrel.example/*')
      .concat("\n# routes = [\"kestrel.example/*\"]\n#   route = \"*\"\n");
    assert.notEqual(toml, VALID_TOML);
    const r = inspectWranglerConfig(toml);
    assert.equal(r.ok, true, JSON.stringify(r.checks));
  });
});

// ---------------------------------------------------------------- 8. --reader-first and --require-cache-hit

const READER_UA = USER_AGENTS.readers["ChatGPT-User"];
const HIT_CHECK = "browser2: genuine repeat browser 200 HTML with cf-cache-status: HIT (--require-cache-hit)";
const FIRST_FOUR_DEFAULT = ["browser1", "reader1", "browser2", "reader2"];
const FIRST_FOUR_READER_FIRST = ["reader1", "browser1", "browser2", "reader2"];
const labelsOf = (report) => report.observations.map((o) => o.label);

// Wraps a fetchImpl and records { kind, ua } for every call, in call order.
function recordingFetch(inner) {
  const order = [];
  const fetchImpl = async (target, init) => {
    const url = new URL(target);
    const request = new Request(`https://kestrel.example${url.pathname}${url.search}`, init);
    order.push({ kind: probeKind(request), ua: request.headers.get("user-agent") || "" });
    return inner(target, init);
  };
  return { order, fetchImpl };
}

describe("edge verify: --reader-first changes only the network order of the first two samples", () => {
  test("unit fetchImpl: default order is browser, reader, browser, reader (browser UA first)", async () => {
    const { order, fetchImpl } = recordingFetch(scriptedFetch([null, null]));
    const report = await runStagingVerify({ baseUrl: "https://staging.example", phase: "on", fetchImpl });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.deepEqual(order.slice(0, 4).map((o) => o.kind), ["browser", "reader", "browser", "reader"]);
    assert.equal(order[0].ua, BROWSER_UA);
    assert.deepEqual(labelsOf(report).slice(0, 4), FIRST_FOUR_DEFAULT);
    assert.equal(order.length, report.observations.length, "one request per observation");
  });

  test("unit fetchImpl: --reader-first order is reader, browser, browser, reader (reader UA first)", async () => {
    const { order, fetchImpl } = recordingFetch(scriptedFetch([null, null]));
    const report = await runStagingVerify({ baseUrl: "https://staging.example", phase: "on", readerFirst: true, fetchImpl });
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.deepEqual(order.slice(0, 4).map((o) => o.kind), ["reader", "browser", "browser", "reader"]);
    assert.equal(order[0].ua, READER_UA);
    assert.match(order[0].ua, /ChatGPT-User/);
    assert.deepEqual(labelsOf(report).slice(0, 4), FIRST_FOUR_READER_FIRST);
    // The remainder is identical to the default order.
    assert.deepEqual(labelsOf(report).slice(4), [
      "head", "headBrowser", "query", "queryBrowser", "excluded", "excludedBrowser", "cookie", "cookieBrowser", "rsc", "rscBrowser",
    ]);
    // Same set of checks as the default run (no extra check without --require-cache-hit).
    const def = await runStagingVerify({ baseUrl: "https://staging.example", phase: "on", fetchImpl: scriptedFetch([null, null]) });
    assert.deepEqual(report.checks.map((c) => c.id), def.checks.map((c) => c.id));
  });

  test("loopback CLI: default --phase on hits the server browser, reader, browser, reader", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--json"]);
    assert.equal(code, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.deepEqual(lb.state.order.slice(0, 4).map((o) => o.kind), ["browser", "reader", "browser", "reader"]);
    assert.equal(lb.state.order[0].ua, BROWSER_UA);
    assert.match(lb.state.order[0].ua, /Chrome\//);
    assert.deepEqual(labelsOf(report).slice(0, 4), FIRST_FOUR_DEFAULT);
    assert.equal(lb.state.order.length, report.observations.length);
    assertNoPortInJson(report, lb.port);
    assertRedacted(lb.port, stdout, stderr);
  });

  test("loopback CLI: --phase on --reader-first hits the server reader, browser, browser, reader", async (t) => {
    const lb = await startLoopback(t, { mode: "active" });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--reader-first", "--json"]);
    assert.equal(code, 0, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
    assert.deepEqual(lb.state.order.slice(0, 4).map((o) => o.kind), ["reader", "browser", "browser", "reader"]);
    assert.equal(lb.state.order[0].ua, READER_UA);
    assert.match(lb.state.order[0].ua, /ChatGPT-User/);
    assert.deepEqual(labelsOf(report).slice(0, 4), FIRST_FOUR_READER_FIRST);
    assert.equal(lb.state.order.length, report.observations.length);
    assertNoPortInJson(report, lb.port);
    assertRedacted(lb.port, stdout, stderr);
  });

  for (const [statuses, proof] of [[null, "unobserved"], [["DYNAMIC", "DYNAMIC"], "observed-no-hit"], [["MISS", "MISS"], "observed-no-hit"]]) {
    test(`without --require-cache-hit, ${proof} (${statuses?.join(" -> ") ?? "absent"}) passes and omits the HIT check`, async () => {
      const { code, report } = await runMain(scriptedFetch(statuses ?? [null, null]), ["--phase", "on"]);
      assert.equal(code, 0, JSON.stringify(report.checks.filter((c) => !c.ok)));
      assert.equal(report.ok, true);
      assert.equal(report.cdnCacheProof, proof);
      assert.equal(report.checks.some((c) => /--require-cache-hit/.test(c.id)), false);
      assert.equal(okOf(report, HIT_CHECK), undefined);
    });
  }

  test("loopback CLI without --require-cache-hit: observed-no-hit still exits 0 and prints no HIT check", async (t) => {
    const lb = await startLoopback(t, { mode: "active", cfCacheStatus: ["DYNAMIC", "DYNAMIC"] });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on"]);
    assert.equal(code, 0, stdout + stderr);
    assert.match(stdout, /cdnCacheProof: observed-no-hit/);
    assert.ok(!stdout.includes("--require-cache-hit"), "no HIT check line");
    assertRedacted(lb.port, stdout, stderr);
  });
});

describe("edge verify: --reader-first / --require-cache-hit fail closed (exit 2, zero echo, zero requests)", () => {
  const SECRETS = ["secretpass", "staging.example"];
  const S = ["--base-url", "https://staging.example"];
  const cases = {
    "--reader-first offline": ["--reader-first"],
    "--require-cache-hit offline": ["--require-cache-hit"],
    "both offline": ["--reader-first", "--require-cache-hit"],
    "--reader-first offline --json": ["--json", "--reader-first"],
    "--reader-first --phase before": [...S, "--phase", "before", "--reader-first"],
    "--require-cache-hit --phase before": [...S, "--phase", "before", "--require-cache-hit"],
    "both --phase before": [...S, "--phase", "before", "--reader-first", "--require-cache-hit"],
    "--reader-first --phase rollback": [...S, "--phase", "rollback", "--reader-first"],
    "--require-cache-hit --phase rollback": [...S, "--phase", "rollback", "--require-cache-hit"],
    "both --phase rollback": [...S, "--phase", "rollback", "--require-cache-hit", "--reader-first"],
    "--reader-first=secretpass": [...S, "--phase", "on", "--reader-first=secretpass"],
    "--require-cache-hit=secretpass": [...S, "--phase", "on", "--require-cache-hit=secretpass"],
    "--reader-first=secretpass offline": ["--reader-first=secretpass"],
    "--require-cache-hit= (empty)": [...S, "--phase", "on", "--require-cache-hit="],
    "--reader-first without --phase": [...S, "--reader-first"],
  };

  for (const [label, args] of Object.entries(cases)) {
    test(`main(): ${label} exits 2 with zero echo and no request`, async () => {
      let fetched = 0;
      const out = sink();
      const err = sink();
      const code = await main(args, { stdout: out, stderr: err, fetchImpl: async () => { fetched += 1; throw new Error("no"); } });
      assert.equal(code, 2);
      assert.equal(fetched, 0, "no request made");
      assert.equal(out.text, "");
      assert.match(err.text, /^verify: /);
      assert.match(err.text, /usage: verify\.mjs/);
      for (const secret of SECRETS) assert.ok(!err.text.includes(secret), `${secret} leaked`);
    });
  }

  test("parseArgs rejects every case with a CliError that never echoes the value", () => {
    for (const args of Object.values(cases)) {
      assert.throws(() => parseArgs(args), (error) => {
        for (const secret of SECRETS) assert.ok(!error.message.includes(secret), `${secret} in ${args.join(" ")}`);
        return true;
      }, args.join(" "));
    }
  });

  test("error messages name the constraint", async () => {
    const msg = async (args) => { const err = sink(); await main(args, { stdout: sink(), stderr: err }); return err.text; };
    assert.match(await msg(["--reader-first"]), /need --base-url and --phase on/);
    assert.match(await msg(["--require-cache-hit"]), /need --base-url and --phase on/);
    assert.match(await msg([...S, "--phase", "before", "--reader-first"]), /only valid with --phase on/);
    assert.match(await msg([...S, "--phase", "rollback", "--require-cache-hit"]), /only valid with --phase on/);
    assert.match(await msg([...S, "--phase", "on", "--reader-first=secretpass"]), /--reader-first takes no value/);
    assert.match(await msg([...S, "--phase", "on", "--require-cache-hit=secretpass"]), /--require-cache-hit takes no value/);
  });

  test("real CLI: offline, before/rollback and valued flags exit 2 with empty stdout and zero echo", async () => {
    for (const args of [
      ["--reader-first"],
      ["--require-cache-hit"],
      ["--reader-first", "--require-cache-hit"],
      [...S, "--phase", "before", "--reader-first"],
      [...S, "--phase", "before", "--require-cache-hit"],
      [...S, "--phase", "before", "--reader-first", "--require-cache-hit"],
      [...S, "--phase", "rollback", "--reader-first"],
      [...S, "--phase", "rollback", "--require-cache-hit"],
      [...S, "--phase", "rollback", "--reader-first", "--require-cache-hit"],
      [...S, "--phase", "on", "--reader-first=secretpass"],
      [...S, "--phase", "on", "--require-cache-hit=secretpass"],
    ]) {
      const { code, stdout, stderr } = await runCli(args);
      assert.equal(code, 2, args.join(" "));
      assert.equal(stdout, "");
      assert.match(stderr, /^verify: /);
      for (const secret of SECRETS) assert.ok(!stderr.includes(secret), `${secret} leaked for ${args.join(" ")}`);
    }
  });

  test("real CLI over loopback: before/rollback with the flags exit 2 and the server sees zero requests", async (t) => {
    const lb = await startLoopback(t, { mode: "disabled" });
    for (const phase of ["before", "rollback"]) {
      for (const flags of [["--reader-first"], ["--require-cache-hit"], ["--reader-first", "--require-cache-hit"]]) {
        const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", phase, ...flags]);
        assert.equal(code, 2, `${phase} ${flags.join(" ")}`);
        assert.equal(stdout, "");
        assertRedacted(lb.port, stdout, stderr);
      }
    }
    assert.equal(lb.state.requests, 0);
    assert.deepEqual(lb.state.order, []);
  });

  test("runStagingVerify rejects the flags outside --phase on before calling fetchImpl", async () => {
    let fetched = 0;
    const fetchImpl = async () => { fetched += 1; throw new Error("no"); };
    for (const phase of ["before", "rollback"]) {
      for (const flags of [{ readerFirst: true }, { requireCacheHit: true }, { readerFirst: true, requireCacheHit: true }]) {
        await assert.rejects(runStagingVerify({ baseUrl: "https://staging.example", phase, ...flags, fetchImpl }), (error) => {
          assert.match(error.message, /only valid with --phase on/);
          assert.ok(!error.message.includes("staging.example"));
          return true;
        }, `${phase} ${JSON.stringify(flags)}`);
      }
    }
    assert.equal(fetched, 0);
  });

  test("runStagingVerify rejects non-boolean flag values before calling fetchImpl, zero echo", async () => {
    let fetched = 0;
    const fetchImpl = async () => { fetched += 1; throw new Error("no"); };
    const bad = [
      [{ readerFirst: "secretpass" }, /--reader-first must be a boolean flag/],
      [{ readerFirst: 1 }, /--reader-first must be a boolean flag/],
      [{ readerFirst: "true" }, /--reader-first must be a boolean flag/],
      [{ readerFirst: null }, /--reader-first must be a boolean flag/],
      [{ requireCacheHit: 1 }, /--require-cache-hit must be a boolean flag/],
      [{ requireCacheHit: "secretpass" }, /--require-cache-hit must be a boolean flag/],
      [{ requireCacheHit: {} }, /--require-cache-hit must be a boolean flag/],
    ];
    for (const phase of ["on", "before", "rollback"]) {
      for (const [flags, message] of bad) {
        await assert.rejects(runStagingVerify({ baseUrl: "https://staging.example", phase, ...flags, fetchImpl }), (error) => {
          assert.match(error.message, message);
          for (const secret of SECRETS) assert.ok(!error.message.includes(secret), `${secret} in error`);
          return true;
        }, `${phase} ${JSON.stringify(flags)}`);
      }
    }
    assert.equal(fetched, 0);
  });

  test("parseArgs: both flags with --phase on are true; defaults are false", () => {
    const both = parseArgs([...S, "--phase", "on", "--reader-first", "--require-cache-hit"]);
    assert.equal(both.mode, "remote");
    assert.equal(both.readerFirst, true);
    assert.equal(both.requireCacheHit, true);
    const def = parseArgs([...S, "--phase", "on"]);
    assert.equal(def.readerFirst, false);
    assert.equal(def.requireCacheHit, false);
    const offline = parseArgs([]);
    assert.equal(offline.readerFirst, false);
    assert.equal(offline.requireCacheHit, false);
    for (const phase of ["before", "rollback"]) {
      const p = parseArgs([...S, "--phase", phase]);
      assert.equal(p.readerFirst, false);
      assert.equal(p.requireCacheHit, false);
    }
    const onlyReader = parseArgs([...S, "--reader-first", "--phase=on"]);
    assert.deepEqual([onlyReader.readerFirst, onlyReader.requireCacheHit], [true, false]);
    const onlyHit = parseArgs([...S, "--require-cache-hit", "--phase", "on"]);
    assert.deepEqual([onlyHit.readerFirst, onlyHit.requireCacheHit], [false, true]);
  });
});

describe("edge verify: --require-cache-hit pass and fail-closed matrix", () => {
  const PASS = [["MISS", "HIT"], ["HIT", "HIT"], ["REVALIDATED", "HIT"], ["EXPIRED", "HIT"], ["NONE", "HIT"], ["miss", "hit"]];
  const FAIL = [
    [[null, null], "unobserved"],
    [["NONE", "NONE"], "unobserved"],
    [["UNKNOWN", "UNKNOWN"], "unobserved"],
    [["DYNAMIC", "DYNAMIC"], "observed-no-hit"],
    [["MISS", "MISS"], "observed-no-hit"],
    [["BYPASS", "BYPASS"], "observed-no-hit"],
    [["HIT", "MISS"], "observed-no-hit"],
    [["MISS", "REVALIDATED"], "observed-no-hit"],
    [["MISS", "STALE"], "observed-no-hit"],
  ];
  const ORDERS = { default: [], "--reader-first": ["--reader-first"] };

  for (const [orderLabel, extra] of Object.entries(ORDERS)) {
    for (const [s1, s2] of PASS) {
      test(`${orderLabel}: ${s1} -> ${s2} passes --require-cache-hit (exit 0, observed-hit)`, async () => {
        const { code, report } = await runMain(scriptedFetch([s1, s2]), ["--phase", "on", ...extra, "--require-cache-hit"]);
        assert.equal(code, 0, JSON.stringify(report.checks.filter((c) => !c.ok)));
        assert.equal(report.ok, true);
        assert.equal(report.cdnCacheProof, "observed-hit");
        const c = report.checks.find((x) => x.id === HIT_CHECK);
        assert.equal(c.ok, true);
        assert.deepEqual(c.evidence, { browser1CfCacheStatus: s1, browser2CfCacheStatus: s2, cdnCacheProof: "observed-hit" });
        assert.deepEqual(labelsOf(report).slice(0, 4), extra.length ? FIRST_FOUR_READER_FIRST : FIRST_FOUR_DEFAULT);
      });
    }
    for (const [[s1, s2], proof] of FAIL) {
      test(`${orderLabel}: ${s1 ?? "absent"} -> ${s2 ?? "absent"} (${proof}) fails --require-cache-hit (exit 1)`, async () => {
        const { code, report } = await runMain(scriptedFetch([s1, s2]), ["--phase", "on", ...extra, "--require-cache-hit"]);
        assert.equal(code, 1);
        assert.equal(report.ok, false);
        assert.equal(report.cdnCacheProof, proof);
        assert.equal(okOf(report, HIT_CHECK), false);
        assert.deepEqual(failedIds(report), [HIT_CHECK], "only the HIT check fails");
      });
    }
  }

  // Poisoned browser2 that nevertheless carries cf-cache-status: HIT.
  const poisoned = {
    "different body bytes": async (real) => {
      const r = await real();
      const headers = new Headers(r.headers);
      headers.set("cf-cache-status", "HIT");
      headers.delete("content-length");
      return new Response((await r.text()).replace("</body>", "<!-- poisoned --></body>"), { status: r.status, headers });
    },
    "Cache-Control: private, no-store": (real) => withHeaders(real(), { "cache-control": "private, no-store", "cf-cache-status": "HIT" }),
  };
  for (const [orderLabel, extra] of Object.entries(ORDERS)) {
    for (const [label, make] of Object.entries(poisoned)) {
      test(`${orderLabel}: poisoned browser2 (${label}) with HIT fails overall AND the --require-cache-hit check`, async () => {
        const fetchImpl = stagedFetch({
          respond: ({ kind, n, real }) => {
            if (kind !== "browser") return undefined;
            if (n === 1) return withHeaders(real(), { "cf-cache-status": "MISS" });
            if (n === 2) return make(real);
            return undefined;
          },
        });
        const { code, report } = await runMain(fetchImpl, ["--phase", "on", ...extra, "--require-cache-hit"]);
        assert.equal(code, 1);
        assert.equal(report.ok, false);
        assert.equal(report.cdnCacheProof, "observed-hit", "the header alone says HIT");
        assert.equal(okOf(report, HIT_CHECK), false, "HIT on a poisoned browser2 is not accepted");
        const failed = failedIds(report);
        assert.ok(failed.length > 1, failed.join(" | "));
        if (label === "different body bytes") assert.ok(failed.includes("browser1 and browser2 byte-identical (no poisoning)"), failed.join(" | "));
        else assert.ok(failed.includes("browser2: 200 HTML, public optimizable cache-control"), failed.join(" | "));
      });
    }
  }

  for (const status of ["HIT", "REVALIDATED", "STALE"]) {
    for (const which of ["reader1", "reader2"]) {
      test(`--reader-first --require-cache-hit: ${which} ${status} fails even with browser MISS -> HIT (exit 1)`, async () => {
        const readers = which === "reader1" ? [status, null] : [null, status];
        const { code, report } = await runMain(scriptedFetch(["MISS", "HIT"], { readers }), ["--phase", "on", "--reader-first", "--require-cache-hit"]);
        assert.equal(code, 1);
        assert.equal(report.ok, false);
        assert.equal(report.cdnCacheProof, "observed-hit");
        assert.equal(okOf(report, HIT_CHECK), true, "the browser HIT itself is genuine");
        assert.equal(report.observations.find((o) => o.label === which).cfCacheStatus, status);
        const failed = failedIds(report);
        assert.ok(failed.includes(`${which}: not a visible edge cache hit (HIT/REVALIDATED/STALE)`), failed.join(" | "));
        assert.ok(failed.every((id) => id.startsWith(`${which}:`)), "only the cached reader fails");
      });
    }
  }

  test("loopback CLI: pass matrix over real HTTP, default order and --reader-first", async (t) => {
    for (const [s1, s2] of PASS) {
      for (const extra of Object.values(ORDERS)) {
        const lb = await startLoopback(t, { mode: "active", cfCacheStatus: [s1, s2] });
        const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", ...extra, "--require-cache-hit", "--json"]);
        assert.equal(code, 0, `${s1}->${s2} ${extra.join(" ")}: ${stdout}${stderr}`);
        const report = JSON.parse(stdout);
        assert.equal(report.cdnCacheProof, "observed-hit");
        assert.equal(okOf(report, HIT_CHECK), true);
        assert.equal(lb.state.order[0].kind, extra.length ? "reader" : "browser");
        assertNoPortInJson(report, lb.port);
        assertRedacted(lb.port, stdout, stderr);
      }
    }
  });

  test("loopback CLI: fail matrix over real HTTP, default order and --reader-first (exit 1)", async (t) => {
    for (const [[s1, s2], proof] of FAIL) {
      for (const extra of Object.values(ORDERS)) {
        const lb = await startLoopback(t, { mode: "active", cfCacheStatus: [s1, s2] });
        const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", ...extra, "--require-cache-hit", "--json"]);
        assert.equal(code, 1, `${s1}->${s2} ${extra.join(" ")}: ${stdout}${stderr}`);
        const report = JSON.parse(stdout);
        assert.equal(report.cdnCacheProof, proof);
        assert.deepEqual(failedIds(report), [HIT_CHECK]);
        assertNoPortInJson(report, lb.port);
        assertRedacted(lb.port, stdout, stderr);
      }
    }
  });

  test("loopback CLI: poisoned browser2 with HIT fails --reader-first --require-cache-hit (exit 1)", async (t) => {
    const lb = await startLoopback(t, {
      mode: "active",
      cfCacheStatus: ["MISS", "HIT"],
      mutate: (kind, h) => { if (kind === "browser" && lb.state.browserCount === 1) h.set("cache-control", "private, no-store"); },
    });
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--reader-first", "--require-cache-hit", "--json"]);
    assert.equal(code, 1, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.observations.find((o) => o.label === "browser2").cfCacheStatus, "HIT");
    assert.equal(report.observations.find((o) => o.label === "browser2").cacheControl, "private, no-store");
    assert.equal(okOf(report, HIT_CHECK), false);
    assert.ok(failedIds(report).includes("browser2: 200 HTML, public optimizable cache-control"));
    assertRedacted(lb.port, stdout, stderr);
  });
});

describe("edge verify: --reader-first --require-cache-hit end-to-end loopback rehearsal", () => {
  test("before -> on (--reader-first --require-cache-hit --baseline-sha256) -> rollback over 127.0.0.1:0", async (t) => {
    const lb = await startLoopback(t, { mode: "disabled" });
    const before = await runCli(["--base-url", lb.baseUrl, "--phase", "before", "--json"]);
    assert.equal(before.code, 0, before.stdout + before.stderr);
    const beforeReport = JSON.parse(before.stdout);
    assert.equal(beforeReport.ok, true);
    const sha = beforeReport.baseline.sha256;
    assert.match(sha, /^[0-9a-f]{64}$/);
    assertNoPortInJson(beforeReport, lb.port);
    assertRedacted(lb.port, before.stdout, before.stderr);

    lb.state.mode = "active";
    lb.state.cfCacheStatus = ["MISS", "HIT"];
    for (const json of [true, false]) {
      lb.state.browserCount = 0;
      lb.state.order = [];
      const args = ["--base-url", lb.baseUrl, "--phase", "on", "--reader-first", "--require-cache-hit", "--baseline-sha256", sha, ...(json ? ["--json"] : [])];
      const { code, stdout, stderr } = await runCli(args);
      assert.equal(code, 0, stdout + stderr);
      assert.equal(stderr, "");
      assert.equal(lb.state.order[0].kind, "reader");
      assert.equal(lb.state.order[0].ua, READER_UA);
      assert.deepEqual(lb.state.order.slice(0, 4).map((o) => o.kind), ["reader", "browser", "browser", "reader"]);
      assertRedacted(lb.port, stdout, stderr);
      if (json) {
        const report = JSON.parse(stdout);
        assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
        assert.equal(report.phase, "on");
        assert.deepEqual(labelsOf(report).slice(0, 4), FIRST_FOUR_READER_FIRST);
        assert.equal(report.cdnCacheProof, "observed-hit");
        assert.equal(okOf(report, HIT_CHECK), true);
        assert.equal(okOf(report, "browser1: body matches --baseline-sha256"), true);
        assert.equal(report.baseline.sha256, sha);
        assert.match(report.note, /HIT alone is not cold-cache proof/);
        assertNoPortInJson(report, lb.port);
      } else {
        assert.match(stdout, /^mode: remote-http \(phase: on, origin redacted\)/);
        assert.match(stdout, /PASS browser2: genuine repeat browser 200 HTML with cf-cache-status: HIT \(--require-cache-hit\)/);
        assert.match(stdout, /PASS browser1: body matches --baseline-sha256/);
        assert.match(stdout, /\[observations\]\n {2}reader1 GET: .*\n {2}browser1 GET: .*\n {2}browser2 GET: .*cf-cache-status=HIT/);
        assert.match(stdout, /cdnCacheProof: observed-hit/);
        assert.match(stdout, /HIT alone is not cold-cache proof/);
        assert.match(stdout, /\nOK: (\d+)\/\1 checks passed\n?$/);
      }
    }

    lb.state.mode = "disabled";
    lb.state.cfCacheStatus = null;
    for (const json of [true, false]) {
      const rb = await runCli(["--base-url", lb.baseUrl, "--phase", "rollback", "--baseline-sha256", sha, ...(json ? ["--json"] : [])]);
      assert.equal(rb.code, 0, rb.stdout + rb.stderr);
      assertRedacted(lb.port, rb.stdout, rb.stderr);
      if (json) {
        const report = JSON.parse(rb.stdout);
        assert.equal(report.ok, true);
        assert.equal(okOf(report, "browser: body matches --baseline-sha256"), true);
        assert.equal("cdnCacheProof" in report, false);
        assertNoPortInJson(report, lb.port);
      } else {
        assert.match(rb.stdout, /PASS browser: body matches --baseline-sha256/);
      }
    }
  });

  for (const [label, cfCacheStatus, proof] of [["absent cf-cache-status", null, "unobserved"], ["DYNAMIC -> DYNAMIC", ["DYNAMIC", "DYNAMIC"], "observed-no-hit"]]) {
    test(`loopback CLI: ${label} fails --reader-first --require-cache-hit (exit 1, ${proof}, redacted)`, async (t) => {
      const lb = await startLoopback(t, { mode: "active", cfCacheStatus });
      for (const json of [true, false]) {
        lb.state.browserCount = 0;
        lb.state.order = [];
        const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--reader-first", "--require-cache-hit", ...(json ? ["--json"] : [])]);
        assert.equal(code, 1, stdout + stderr);
        assert.equal(lb.state.order[0].kind, "reader");
        assertRedacted(lb.port, stdout, stderr);
        if (json) {
          const report = JSON.parse(stdout);
          assert.equal(report.cdnCacheProof, proof);
          assert.deepEqual(failedIds(report), [HIT_CHECK]);
          assertNoPortInJson(report, lb.port);
        } else {
          assert.match(stdout, /FAIL browser2: genuine repeat browser 200 HTML with cf-cache-status: HIT \(--require-cache-hit\)/);
          assert.match(stdout, new RegExp(`cdnCacheProof: ${proof}`));
          assert.match(stdout, /\nFAILED: /);
        }
      }
    });
  }

  test("loopback CLI: --baseline-sha256 mismatch after an origin edit fails --reader-first --require-cache-hit (exit 1)", async (t) => {
    const lb = await startLoopback(t, { mode: "disabled" });
    const before = await runStagingVerify({ baseUrl: lb.baseUrl, phase: "before" });
    assert.equal(before.ok, true);
    const sha = before.baseline.sha256;
    lb.state.mode = "active";
    lb.state.cfCacheStatus = ["MISS", "HIT"];
    lb.state.editOrigin = (html) => html.replace("</body>", "<p>Annual billing is now available on every plan.</p></body>");
    lb.state.browserCount = 0;
    lb.state.order = [];
    const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--reader-first", "--require-cache-hit", "--baseline-sha256", sha, "--json"]);
    assert.equal(code, 1, stdout + stderr);
    const report = JSON.parse(stdout);
    assert.equal(report.cdnCacheProof, "observed-hit");
    assert.equal(okOf(report, HIT_CHECK), true);
    assert.deepEqual(failedIds(report), ["browser1: body matches --baseline-sha256"]);
    assert.notEqual(report.baseline.sha256, sha);
    assert.equal(lb.state.order[0].kind, "reader");
    assertNoPortInJson(report, lb.port);
    assertRedacted(lb.port, stdout, stderr);
  });

  const serverError = () => new Response("<html>boom</html>", { status: 500, headers: { "content-type": "text/html", "cache-control": "no-store" } });
  for (const [kind, failing] of [["rsc", /^rsc bypass: same as browser/], ["cookie", /^cookie bypass: same as browser/]]) {
    test(`loopback CLI: 500 on ${kind} fails --reader-first --require-cache-hit even with MISS -> HIT (exit 1)`, async (t) => {
      const lb = await startLoopback(t, { mode: "active", cfCacheStatus: ["MISS", "HIT"], fault: (k) => (k === kind ? serverError() : null) });
      for (const json of [true, false]) {
        lb.state.browserCount = 0;
        const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--reader-first", "--require-cache-hit", ...(json ? ["--json"] : [])]);
        assert.equal(code, 1, stdout + stderr);
        assertRedacted(lb.port, stdout, stderr);
        if (json) {
          const report = JSON.parse(stdout);
          assert.equal(report.cdnCacheProof, "observed-hit");
          assert.equal(okOf(report, HIT_CHECK), true);
          const failed = failedIds(report);
          assert.ok(failed.some((id) => failing.test(id)), failed.join(" | "));
          assertNoPortInJson(report, lb.port);
        } else {
          assert.match(stdout, /\nFAILED: /);
        }
      }
    });
  }

  test("loopback CLI: reader1 poisons the shared cache so browser1/browser2 get compact HTML as HIT -> HIT: fails with and without --baseline-sha256", async (t) => {
    const compact = await compactPricing();
    // Misconfigured edge: once a reader has been served while the Worker is active, the
    // compact reader HTML sits in the shared cache and every plain browser GET gets it
    // back as public, cacheable HTML (cf-cache-status set to HIT by cfCacheStatus).
    let poisoned = false;
    const lb = await startLoopback(t, {
      mode: "disabled",
      fault: (kind) => {
        if (lb.state.mode !== "active") return null;
        if (kind === "reader") poisoned = true;
        return kind === "browser" && poisoned ? publicHtml(compact) : null;
      },
    });

    const before = await runCli(["--base-url", lb.baseUrl, "--phase", "before", "--json"]);
    assert.equal(before.code, 0, before.stdout + before.stderr);
    const sha = JSON.parse(before.stdout).baseline.sha256;
    assert.match(sha, /^[0-9a-f]{64}$/);

    lb.state.mode = "active";
    lb.state.cfCacheStatus = ["HIT", "HIT"];
    for (const pin of [[], ["--baseline-sha256", sha]]) {
      poisoned = false;
      lb.state.browserCount = 0;
      lb.state.order = [];
      const { code, stdout, stderr } = await runCli(["--base-url", lb.baseUrl, "--phase", "on", "--reader-first", "--require-cache-hit", ...pin, "--json"]);
      assert.equal(code, 1, stdout + stderr);
      const report = JSON.parse(stdout);
      assert.equal(report.ok, false);
      assert.equal(lb.state.order[0].kind, "reader");
      assert.deepEqual(labelsOf(report).slice(0, 4), FIRST_FOUR_READER_FIRST);

      const obs = Object.fromEntries(report.observations.map((o) => [o.label, o]));
      for (const b of ["browser1", "browser2"]) {
        assert.equal(obs[b].cfCacheStatus, "HIT", b);
        assert.equal(obs[b].cacheControl, "public, max-age=300", b);
        assert.equal(obs[b].bytes, Buffer.byteLength(compact), `${b} got the compact reader HTML`);
      }
      assert.equal(report.cdnCacheProof, "observed-hit");
      // browser1 and browser2 are byte-identical HITs, so the byte-identity and
      // --require-cache-hit checks are satisfied: only the optimizability check
      // (and the baseline pin, when given) catches the poisoning.
      assert.equal(okOf(report, "browser1 and browser2 byte-identical (no poisoning)"), true);
      assert.equal(okOf(report, HIT_CHECK), true, "the HIT header alone cannot detect poisoning");
      const failed = failedIds(report);
      assert.ok(failed.includes("browser origin page is optimizable and shrinks under core.optimize()"), failed.join(" | "));
      if (pin.length) {
        assert.ok(failed.includes("browser1: body matches --baseline-sha256"), failed.join(" | "));
        assert.notEqual(report.baseline.sha256, sha);
      } else {
        assert.equal(report.checks.some((c) => /--baseline-sha256/.test(c.id)), false);
      }
      assertNoPortInJson(report, lb.port);
      assertRedacted(lb.port, stdout, stderr);
    }
  });

  test("report.note states HIT alone is not cold-cache proof (default and --reader-first --require-cache-hit)", async () => {
    for (const flags of [{}, { readerFirst: true, requireCacheHit: true }]) {
      const report = await runStagingVerify({ baseUrl: "https://staging.example", phase: "on", ...flags, fetchImpl: scriptedFetch(["MISS", "HIT"]) });
      assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
      assert.match(report.note, /HIT alone is not cold-cache proof/);
      assert.match(report.note, /not a cold-cache start/);
    }
  });
});
