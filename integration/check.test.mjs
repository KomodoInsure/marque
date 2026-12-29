// End-to-end tests for `marque check` (cli/check.mjs).
//
// Fixtures live in integration/check-fixtures/. Everything is offline: local
// temp files and a loopback 127.0.0.1:0 HTTP server. Every temp dir is removed
// and every server closed in after()/t.after().
//
// Two drivers:
//   - runCheck(argv) in-process, for the verdict matrix (fast, exact JSON)
//   - `node cli/check.mjs ...` as a child process, for the real CLI surface:
//     exit codes, stdout/stderr split, preview files, leakage and symlinks.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_CODES, runCheck } from "../cli/check.mjs";
import { analyzeHtml } from "../cli/analyze.mjs";
import { DEFAULT_MAX_BYTES, optimizeHtml } from "../core/index.mjs";
import { formatHuman, formatJson } from "../cli/format.mjs";
import { MAX_MAX_BYTES, suggestMaxBytes } from "../cli/transport.mjs";
import * as F from "./check-fixtures/pages.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CHECK = join(ROOT, "cli", "check.mjs");
const KESTREL = "https://kestrel.example";
const LV = F.LV_ORIGIN;
const TOOL = F.TOOL_NAME;

const ANSI_OR_CONTROL = /[\u001b\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

// ---------------------------------------------------------------------------
// Helpers

// Top-level await, not before(): Node 22.0.0 starts tests before an async root hook settles.
const workDir = await mkdtemp(join(tmpdir(), "marque-check-test-"));
let fixtureN = 0;

after(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

async function fixtureFile(html, name = "page") {
  const path = join(workDir, `${name}-${++fixtureN}.html`);
  await writeFile(path, html, "utf8");
  return path;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** In-process run. Returns { code, out, err, report } (report parsed when --json). */
async function check(argv, io = {}) {
  let out = "";
  let err = "";
  const code = await runCheck(argv, { ...io, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } });
  let report = null;
  if (argv.includes("--json")) report = JSON.parse(out);
  return { code, out, err, report };
}

/** File-mode run with a labelled --public simulation and --json. */
async function checkFile(html, url, args = []) {
  const path = await fixtureFile(html);
  return check(["check", "--file", path, "--public", "--url", url, "--json", ...args]);
}

const CHILD_ENV = (() => {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/proxy|^NODE_OPTIONS$|^FORCE_COLOR$/i.test(k)) delete env[k];
  return { ...env, NO_COLOR: "1" };
})();

/** Run the real CLI as a child process (async, so the loopback server keeps serving). */
function cli(args, { script = CHECK, timeoutMs = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { cwd: ROOT, env: CHILD_ENV, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", d => (out += d));
    child.stderr.setEncoding("utf8").on("data", d => (err += d));
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", e => {
      clearTimeout(killer);
      reject(e);
    });
    child.on("close", code => {
      clearTimeout(killer);
      let report = null;
      if (args.includes("--json")) {
        try {
          report = JSON.parse(out);
        } catch {
          report = null;
        }
      }
      resolve({ code, out, err, report });
    });
  });
}

/** Undo word wrapping, to match text that may span lines. */
const flat = text => text.replace(/\s+/g, " ");

const finding = (report, code) => report.findings.find(f => f.code === code);
const assertionOf = (report, kind) => report.assertions.filter(a => a.kind === kind);

function assertCoreOptimized(report) {
  assert.equal(report.decision.source, "core");
  assert.equal(report.decision.outcome, "optimized");
  assert.ok(report.decision.bytesAfter < report.decision.bytesBefore, "rewrite must be strictly smaller");
  assert.ok(report.decision.bytesSaved > 0);
}

function assertNeverPass(result) {
  assert.notEqual(result.code, EXIT_CODES.pass);
  if (result.report) assert.notEqual(result.report.verdict, "pass");
}

// ---------------------------------------------------------------------------
// Loopback origin

const SECRET_COOKIE = "session=cookie-secret-7f3a";
const PUBLIC_HTML = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };

let server;
let base;
const pendingTimers = new Set();

function hugeDeclared(res, headers) {
  res.on("error", () => {});
  res.writeHead(200, { ...headers, "content-length": "5000000" });
  res.write("<!doctype html>");
}

function startServer() {
  const routes = {
    "/pricing": (req, res) => res.writeHead(200, PUBLIC_HTML).end(F.PRICING_HTML),
    "/guides/migration": (req, res) => res.writeHead(200, PUBLIC_HTML).end(F.MIGRATION_HTML),
    "/old-pricing": (req, res) => res.writeHead(301, { location: "/pricing", "cache-control": "public, max-age=300" }).end(),
    "/private": (req, res) => res.writeHead(200, { ...PUBLIC_HTML, "cache-control": "private, max-age=60" }).end(F.PRICING_HTML),
    "/no-store": (req, res) => res.writeHead(200, { ...PUBLIC_HTML, "cache-control": "no-store" }).end(F.PRICING_HTML),
    "/no-cache-control": (req, res) => res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(F.PRICING_HTML),
    "/cookie": (req, res) => res.writeHead(200, { ...PUBLIC_HTML, "set-cookie": SECRET_COOKIE }).end(F.PRICING_HTML),
    "/missing": (req, res) => res.writeHead(404, PUBLIC_HTML).end("<!doctype html><title>Not found</title><p>Not found</p>"),
    "/api": (req, res) =>
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300" }).end('{"price":"$19"}'),
    "/slow": (req, res) => {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (!res.destroyed) res.writeHead(200, PUBLIC_HTML).end(F.PRICING_HTML);
      }, 5_000);
      pendingTimers.add(timer);
    },
    // RFC 9111 quoted-string Cache-Control values (Wave 2 P1-3).
    "/cc-quoted-no-cache": (req, res) =>
      res.writeHead(200, { ...PUBLIC_HTML, "cache-control": 'public, no-cache="Set-Cookie, private, Authorization"' }).end(F.PRICING_HTML),
    "/cc-quoted-ext": (req, res) =>
      res.writeHead(200, { ...PUBLIC_HTML, "cache-control": 'public, ext="a, no-store, b"' }).end(F.PRICING_HTML),
    "/cc-public-arg": (req, res) =>
      res.writeHead(200, { ...PUBLIC_HTML, "cache-control": "public=1, max-age=300" }).end(F.PRICING_HTML),
    // Declared 5 MB bodies (Wave 2 P2-2). Headers plus a few bytes, then the
    // response stays open until the client cancels or stopServer() closes it.
    "/huge-no-store": (req, res) => hugeDeclared(res, { ...PUBLIC_HTML, "cache-control": "no-store" }),
    "/huge-pdf": (req, res) =>
      hugeDeclared(res, { "content-type": "application/pdf", "cache-control": "public, max-age=300" }),
    "/huge-eligible": (req, res) => hugeDeclared(res, PUBLIC_HTML),
    "/big-stream": (req, res) => {
      // No Content-Length: the cap must be enforced while streaming.
      res.on("error", () => {});
      res.writeHead(200, PUBLIC_HTML);
      res.write("<!doctype html><html><head><title>Big</title></head><body>");
      const chunk = `<p>${"Kestrel plan details. ".repeat(200)}</p>\n`;
      for (let i = 0; i < 40 && !res.destroyed; i++) res.write(chunk);
      res.end("</body></html>");
    },
  };
  server = createServer((req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    const route = routes[path];
    if (route) route(req, res);
    else res.writeHead(404, { "content-type": "text/plain" }).end("nope");
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

async function stopServer() {
  for (const t of pendingTimers) clearTimeout(t);
  pendingTimers.clear();
  if (!server) return;
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(() => resolve()));
}

// ===========================================================================
// 1. Positive checks

describe("positive: Kestrel pricing/docs and a complete SSR React page", () => {
  const pricingArgs = [
    "--expect-text", "$19/seat/mo",
    "--expect-text", "Plan limit: SSO and audit logs are available on Team and above only.",
    "--forbid-text", "$15/seat/mo",
    "--expect-link", "/guides/migration",
    "--expect-canonical", `${KESTREL}/pricing`,
  ];

  test("Kestrel /pricing --file --public passes with every assertion, core decision, smaller bytes", async () => {
    const { code, report } = await checkFile(F.PRICING_HTML, `${KESTREL}/pricing`, pricingArgs);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(report.verdict, "pass");
    assert.equal(report.simulated, true);
    assert.deepEqual(report.simulatedHeaders, ["cache-control"]);
    assert.deepEqual(report.target, { type: "file", path: "/pricing" });
    assertCoreOptimized(report);
    assert.equal(report.assertions.length, 5);
    assert.ok(report.assertions.every(a => a.ok === true), JSON.stringify(report.assertions));
    assert.equal(assertionOf(report, "forbid-text")[0].reason, "absent_from_visible_text");
    assert.equal(assertionOf(report, "expect-canonical")[0].reason, "canonical_matches");
    assert.equal(finding(report, "structural_check_only")?.severity, "info");
    assert.ok(report.findings.every(f => f.severity === "info"));
    assert.ok(report.removedAssets.scripts.includes("script[src=/assets/kestrel-analytics.js]"));
    assert.match(report.nextAction, /simulation/);
  });

  test("Kestrel /guides/migration passes with its pricing link", async () => {
    const { code, report } = await checkFile(F.MIGRATION_HTML, `${KESTREL}/guides/migration`, [
      "--expect-text", "Plan limit: bulk import on Starter is capped at 10,000 records per job.",
      "--expect-link", "/pricing",
      "--expect-canonical", `${KESTREL}/guides/migration`,
    ]);
    assert.equal(code, EXIT_CODES.pass);
    assertCoreOptimized(report);
    assert.ok(finding(report, "structural_check_only"));
  });

  test("complete SSR React page: price + guest restriction + source link + quote form pass", async () => {
    const { code, report } = await checkFile(F.SSR_REACT_HTML, "https://ledger.example/pricing", [
      "--expect-text", F.SSR_PRICE,
      "--expect-text", F.SSR_GUEST_RESTRICTION,
      "--expect-link", F.SSR_SOURCE_LINK,
      "--expect-form", F.SSR_QUOTE_FORM,
      "--expect-canonical", "https://ledger.example/pricing",
    ]);
    assert.equal(code, EXIT_CODES.pass, JSON.stringify(report.findings));
    assert.equal(report.verdict, "pass");
    assertCoreOptimized(report);
    assert.ok(report.assertions.every(a => a.ok === true));
    assert.equal(assertionOf(report, "expect-form")[0].target, "GET:/quote");
    assert.equal(assertionOf(report, "expect-form")[0].reason, "visible_form_found");
    assert.ok(finding(report, "structural_check_only"), "structural note when link/form assertions pass");
    assert.ok(!finding(report, "partial_hydration_empty_mount"), "a filled mount is not a partial hydration");
    assert.ok(report.actions.forms.some(f => f.method === "GET" && f.action === "/quote"));
  });

  test("no structural_check_only note when only text assertions are given", async () => {
    const { code, report } = await checkFile(F.PRICING_HTML, `${KESTREL}/pricing`, ["--expect-text", "$49/seat/mo"]);
    assert.equal(code, EXIT_CODES.pass);
    assert.ok(!finding(report, "structural_check_only"));
  });
});

// ===========================================================================
// 2. OPT-01: JS-only actions and verified equivalents

describe("OPT-01: required JS-only action and verified equivalents", () => {
  test("Linden Vale advertised: removed tools.js -> review (exit 2), listed in --json and human summary", async () => {
    const json = await checkFile(F.LV_ADVERTISED_HTML, `${LV}/`);
    assert.equal(json.code, EXIT_CODES.review);
    assert.equal(json.report.verdict, "review");
    assertCoreOptimized(json.report);
    const hint = finding(json.report, "js_action_registration_hint");
    assert.equal(hint?.severity, "review");
    assert.match(hint.message, /script\[src=\/assets\/tools\.js\]/);
    assert.ok(json.report.removedAssets.scripts.includes("script[src=/assets/tools.js]"));
    assert.match(json.report.nextAction, /--verified-equivalent/);

    const path = await fixtureFile(F.LV_ADVERTISED_HTML, "lv-advertised");
    const human = await check(["check", "--file", path, "--public", "--url", `${LV}/`]);
    assert.equal(human.code, EXIT_CODES.review);
    assert.match(human.out, /^marque check: REVIEW \(exit 2\)/);
    assert.match(human.out, /^Needs review\n {2}- Removed scripts appear to register in-page tools/m);
    assert.match(flat(human.out), /--expect-tool <name> --verified-equivalent <name>/);
    assert.ok(!human.out.includes("tools.js") && !human.out.includes("js_action_registration_hint"));
    const verbose = formatHuman(json.report, { verbose: true });
    assert.match(verbose, /^ {2}Scripts +script\[src=\/assets\/tools\.js\]$/m);
    assert.match(verbose, /^ {2}\[review\] js_action_registration_hint$/m);
  });

  test("Linden Vale advertised + --expect-tool check_compatibility -> blocked (exit 1)", async () => {
    const { code, report } = await checkFile(F.LV_ADVERTISED_HTML, `${LV}/`, ["--expect-tool", TOOL]);
    assert.equal(code, EXIT_CODES.blocked);
    assert.equal(report.verdict, "blocked");
    assert.equal(finding(report, "missing_required_tool")?.severity, "block");
    assert.deepEqual(assertionOf(report, "expect-tool")[0], {
      kind: "expect-tool", target: TOOL, ok: false, reason: "tool_not_in_transformed_html",
    });
  });

  test("Linden Vale visible + --expect-tool WITHOUT --verified-equivalent -> blocked (never auto-approved)", async () => {
    const { code, report } = await checkFile(F.LV_VISIBLE_HTML, `${LV}/plan-fit`, [
      "--expect-tool", TOOL,
      "--expect-form", "GET:/plan-fit/result",
    ]);
    assert.equal(code, EXIT_CODES.blocked);
    assert.equal(assertionOf(report, "expect-form")[0].ok, true, "the form itself survives");
    assert.equal(assertionOf(report, "expect-tool")[0].ok, false, "but the tool is not inferred from it");
    assert.ok(finding(report, "missing_required_tool"));
  });

  test("Linden Vale visible + form + --verified-equivalent -> tool passes, script hint still review (exit 2)", async () => {
    const { code, report } = await checkFile(F.LV_VISIBLE_HTML, `${LV}/plan-fit`, [
      "--expect-form", "GET:/plan-fit/result",
      "--expect-tool", TOOL,
      "--verified-equivalent", TOOL,
    ]);
    assert.equal(code, EXIT_CODES.review);
    assert.equal(report.verdict, "review");
    assert.deepEqual(assertionOf(report, "expect-tool")[0], {
      kind: "expect-tool", target: TOOL, ok: true, reason: "verified_plain_html_equivalent",
    });
    assert.ok(finding(report, "js_action_registration_hint"));
    assert.ok(finding(report, "structural_check_only"));
    assert.ok(!finding(report, "missing_required_tool"));
  });

  test("--verified-equivalent alone, with no passing form/link, does not satisfy the tool", async () => {
    const { code, report } = await checkFile(F.LV_VISIBLE_HTML, `${LV}/plan-fit`, [
      "--expect-tool", TOOL,
      "--verified-equivalent", TOOL,
    ]);
    assert.equal(code, EXIT_CODES.blocked);
    assert.equal(assertionOf(report, "expect-tool")[0].reason, "equivalent_not_present");
  });

  test("clean plain-HTML equivalents (no registration script) -> pass (exit 0)", async () => {
    const lv = await checkFile(F.LV_PLAIN_FORM_HTML, `${LV}/plan-fit`, [
      "--expect-form", "GET:/plan-fit/result",
      "--expect-tool", TOOL,
      "--verified-equivalent", TOOL,
    ]);
    assert.equal(lv.code, EXIT_CODES.pass, JSON.stringify(lv.report.findings));
    assertCoreOptimized(lv.report);

    const plain = await checkFile(F.PLAIN_EQUIVALENT_HTML, `${KESTREL}/plan-fit`, [
      "--expect-form", "GET:/plan-fit/result",
      "--expect-link", "/plan-fit",
      "--expect-tool", TOOL,
      "--verified-equivalent", TOOL,
    ]);
    assert.equal(plain.code, EXIT_CODES.pass);
    assert.equal(assertionOf(plain.report, "expect-tool")[0].reason, "verified_plain_html_equivalent");
    assert.ok(finding(plain.report, "structural_check_only"));
  });

  test("declarative <form toolname> survives -> pass, with result-unverified info note", async () => {
    const { code, report } = await checkFile(F.DECLARATIVE_TOOL_HTML, `${KESTREL}/plan-fit`, ["--expect-tool", TOOL]);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(assertionOf(report, "expect-tool")[0].reason, "declarative_form_tool");
    assert.deepEqual(report.actions.declarativeTools, [TOOL]);
    assert.equal(finding(report, "declarative_tool_result_unverified")?.severity, "info");
  });

  const unusable = [
    ["disabled submit button", "disabledButton", "tool_form_controls_disabled", "form_controls_disabled"],
    ["<fieldset disabled>", "disabledFieldset", "tool_form_controls_disabled", "form_controls_disabled"],
    ["<form hidden>", "hiddenForm", "tool_form_hidden", "form_hidden"],
    ["style=display:none form", "displayNoneForm", "tool_form_hidden", "form_hidden"],
    ["javascript:/# links", "inertLinks", "tool_not_in_transformed_html", "no_matching_form"],
    ["inert text naming the tool and /plan-fit", "inertText", "tool_not_in_transformed_html", "no_matching_form"],
  ];
  for (const [label, key, toolReason, formReason] of unusable) {
    test(`unusable action (${label}) -> blocked, with and without --verified-equivalent`, async () => {
      const html = F.UNUSABLE_ACTIONS[key];
      const bare = await checkFile(html, `${KESTREL}/plan-fit`, ["--expect-tool", TOOL]);
      assert.equal(bare.code, EXIT_CODES.blocked);
      assert.equal(assertionOf(bare.report, "expect-tool")[0].reason, toolReason);
      assert.deepEqual(bare.report.actions.declarativeTools, []);
      assertCoreOptimized(bare.report);

      const claimed = await checkFile(html, `${KESTREL}/plan-fit`, [
        "--expect-form", "GET:/plan-fit/result",
        "--expect-link", "/plan-fit",
        "--expect-tool", TOOL,
        "--verified-equivalent", TOOL,
      ]);
      assert.equal(claimed.code, EXIT_CODES.blocked, "--verified-equivalent must not rescue an unusable control");
      assert.equal(claimed.report.verdict, "blocked");
      assert.equal(assertionOf(claimed.report, "expect-form")[0].ok, false);
      assert.equal(assertionOf(claimed.report, "expect-form")[0].reason, formReason);
      assert.equal(assertionOf(claimed.report, "expect-link")[0].ok, false);
      assert.equal(assertionOf(claimed.report, "expect-tool")[0].ok, false);
      assert.ok(finding(claimed.report, "missing_required_tool"));
      assert.ok(!finding(claimed.report, "structural_check_only"), "nothing structural passed");
    });
  }

  test("javascript:/# hrefs are rejected even when asked for literally", async () => {
    const { code, report } = await checkFile(F.UNUSABLE_ACTIONS.inertLinks, `${KESTREL}/plan-fit`, [
      "--expect-link", "javascript:void(0)",
      "--expect-link", "#",
    ]);
    assert.equal(code, EXIT_CODES.blocked);
    assert.ok(assertionOf(report, "expect-link").every(a => a.ok === false && a.reason === "link_not_usable"));
    assert.equal(assertionOf(report, "expect-link")[0].target, "[javascript-url]");
  });
});

// ===========================================================================
// 3. OPT-02: partial hydration / hidden modal

describe("OPT-02: empty mount with chrome, price only in __NEXT_DATA__ or a closed dialog", () => {
  for (const [label, html] of [
    ["empty mount", F.EMPTY_MOUNT_HTML],
    ["hidden dialog", F.HIDDEN_DIALOG_HTML],
  ]) {
    test(`${label}: CLI never passes (core html_shell bypass)`, async () => {
      for (const args of [[], ["--expect-text", F.HIDDEN_PRICE]]) {
        const result = await checkFile(html, "https://ledger.example/pricing", args);
        assertNeverPass(result);
        assert.equal(result.code, EXIT_CODES.bypass);
        assert.equal(result.report.decision.source, "core");
        assert.equal(result.report.decision.outcome, "fallback");
        assert.equal(result.report.decision.reason, "html_shell");
        assert.ok(result.report.assertions.every(a => a.ok === null));
      }
    });

    test(`${label}: analyzeHtml flags partial_hydration_empty_mount and blocks the hidden price`, () => {
      const stripped = html.replace(/<script\b[\s\S]*?<\/script>/g, "").replace(/<style\b[\s\S]*?<\/style>/g, "");
      for (const transformedHtml of [html, stripped]) {
        const noAssert = analyzeHtml({ originalHtml: html, transformedHtml });
        assert.equal(noAssert.status, "review");
        assert.equal(noAssert.findings.find(f => f.code === "partial_hydration_empty_mount")?.severity, "review");

        const r = analyzeHtml({ originalHtml: html, transformedHtml, assertions: { expectText: [F.HIDDEN_PRICE] } });
        assert.equal(r.status, "blocked");
        assert.equal(r.assertions[0].ok, false);
        assert.ok(["not_in_visible_text", "only_in_hidden_content"].includes(r.assertions[0].reason));
      }
    });
  }

  test("hidden dialog price is reported as only_in_hidden_content", () => {
    const r = analyzeHtml({
      originalHtml: F.HIDDEN_DIALOG_HTML,
      transformedHtml: F.HIDDEN_DIALOG_HTML,
      assertions: { expectText: [F.HIDDEN_PRICE] },
    });
    assert.equal(r.assertions[0].reason, "only_in_hidden_content");
  });
});

// ===========================================================================
// 4. OPT-03: unfinished streamed Suspense

describe("OPT-03: unfinished streamed React Suspense", () => {
  test("CLI never passes (core streamed_suspense bypass)", async () => {
    const result = await checkFile(F.SUSPENSE_HTML, "https://ledger.example/pricing", ["--expect-text", F.HIDDEN_PRICE]);
    assertNeverPass(result);
    assert.equal(result.code, EXIT_CODES.bypass);
    assert.equal(result.report.decision.source, "core");
    assert.equal(result.report.decision.reason, "streamed_suspense");
  });

  test("analyzeHtml blocks: unfinished_suspense_stream and the hidden S:0 price fails", () => {
    const stripped = F.SUSPENSE_HTML.replace(/<script\b[\s\S]*?<\/script>/g, "");
    for (const transformedHtml of [F.SUSPENSE_HTML, stripped]) {
      const r = analyzeHtml({ originalHtml: F.SUSPENSE_HTML, transformedHtml, assertions: { expectText: [F.HIDDEN_PRICE] } });
      assert.equal(r.status, "blocked");
      assert.equal(r.findings.find(f => f.code === "unfinished_suspense_stream")?.severity, "block");
      assert.deepEqual(r.assertions[0], { kind: "expect-text", target: F.HIDDEN_PRICE, ok: false, reason: "only_in_hidden_content" });
    }
  });
});

// ===========================================================================
// 5. OPT-04: conflicting CSS-hidden prices

describe("OPT-04: Kestrel /pricing-estimator CSS-hidden prices", () => {
  const url = `${KESTREL}/pricing-estimator`;

  test("no assertions -> review (exit 2) with css_hidden_content_revealed", async () => {
    const { code, report } = await checkFile(F.ESTIMATOR_HTML, url);
    assert.equal(code, EXIT_CODES.review);
    assertCoreOptimized(report);
    const f = finding(report, "css_hidden_content_revealed");
    assert.equal(f?.severity, "review");
    assert.match(f.message, /annual-only/);
    assert.match(f.message, /legacy-tier/);
  });

  for (const text of ["$99/seat/mo", "$190/seat/yr"]) {
    test(`--forbid-text "${text}" -> blocked (exit 1), revealed_by_style_removal`, async () => {
      const { code, report } = await checkFile(F.ESTIMATOR_HTML, url, ["--forbid-text", text]);
      assert.equal(code, EXIT_CODES.blocked);
      assert.deepEqual(assertionOf(report, "forbid-text")[0], {
        kind: "forbid-text", target: text, ok: false, reason: "revealed_by_style_removal",
      });
    });
  }
});

// ===========================================================================
// 6. Decoy markup

describe("decoy markup never satisfies an assertion", () => {
  test("price/link/form only in script, JSON-LD, comment, meta, data-*, noscript, template, aria-hidden, display:none, closed dialog", async () => {
    const { code, report } = await checkFile(F.DECOY_HTML, "https://ledger.example/plans", [
      "--expect-text", F.DECOY_PRICE,
      "--expect-link", F.DECOY_LINK,
      "--expect-form", F.DECOY_FORM,
    ]);
    assert.equal(code, EXIT_CODES.blocked);
    assertCoreOptimized(report);
    const [text] = assertionOf(report, "expect-text");
    const [link] = assertionOf(report, "expect-link");
    const [form] = assertionOf(report, "expect-form");
    assert.equal(text.ok, false);
    assert.equal(link.ok, false);
    assert.equal(form.ok, false);
    assert.ok(!report.actions.forms.some(f => f.action === "/decoy-quote"));
    assert.ok(!finding(report, "structural_check_only"));
  });

  test("the same page with no assertions is a clean pass (decoys alone are not a finding)", async () => {
    const { code } = await checkFile(F.DECOY_HTML, "https://ledger.example/plans");
    assert.equal(code, EXIT_CODES.pass);
  });

  test("analyzeHtml directly: each decoy location individually fails --expect-text", () => {
    const shell = inner => `<!doctype html><html><head><title>t</title></head><body><main><p>Visible copy for the plans page.</p>${inner}</main></body></html>`;
    const P = F.DECOY_PRICE;
    for (const inner of [
      `<script>var p = "${P}";</script>`,
      `<script type="application/ld+json">{"price":"${P}"}</script>`,
      `<!-- ${P} -->`,
      `<div data-price="${P}"></div>`,
      `<noscript>${P}</noscript>`,
      `<template><p>${P}</p></template>`,
      `<div aria-hidden="true">${P}</div>`,
      `<div style="display:none">${P}</div>`,
      `<dialog>${P}</dialog>`,
      `<p hidden>${P}</p>`,
    ]) {
      const html = shell(inner);
      const r = analyzeHtml({ originalHtml: html, transformedHtml: html, assertions: { expectText: [P] } });
      assert.equal(r.assertions[0].ok, false, inner);
      assert.equal(r.status, "blocked", inner);
    }
    const meta = `<!doctype html><html><head><title>t</title><meta name="description" content="${P}"></head><body><p>Visible.</p></body></html>`;
    assert.equal(analyzeHtml({ originalHtml: meta, transformedHtml: meta, assertions: { expectText: [P] } }).assertions[0].ok, false);
  });
});

// ===========================================================================
// 7. End-to-end CLI subprocess tests against a loopback origin

describe("CLI subprocess: URL mode against a loopback origin", () => {
  before(startServer);
  after(stopServer);

  test("eligible public /pricing -> pass (exit 0), human summary and --json", async () => {
    const args = [
      "check", `${base}/pricing`,
      "--expect-text", "$19/seat/mo",
      "--forbid-text", "$15/seat/mo",
      "--expect-link", "/guides/migration",
      "--expect-canonical", `${KESTREL}/pricing`,
    ];
    const human = await cli(args);
    assert.equal(human.code, 0, human.out + human.err);
    assert.match(human.out, /^marque check: PASS \(exit 0\)/);
    assert.match(human.out, /^marque check: PASS \(exit 0\) {2}\/pricing\n/);
    assert.match(human.out, /^Response \(live URL\)\n {2}Status +200, text\/html; charset=utf-8\n/m);
    assert.match(human.out, /^Assertions \(4\/4 passed\)$/m);
    assert.ok(!human.out.includes("structural_check_only"), "info notes stay out of the default summary");
    assert.ok(!human.out.includes("Needs review"));
    assert.equal(human.err, "");

    const json = await cli([...args, "--json"]);
    assert.equal(json.code, 0);
    assert.equal(json.report.verdict, "pass");
    assert.equal(json.report.mode, "url");
    assert.equal(json.report.simulated, false);
    assert.equal(json.report.status, 200);
    assert.deepEqual(json.report.target, { type: "url", path: "/pricing" });
    assertCoreOptimized(json.report);
    assert.ok(finding(json.report, "structural_check_only"));
    assert.match(formatHuman(json.report, { verbose: true }), /^ {2}\[info\] structural_check_only$/m);
    assert.match(json.report.nextAction, /\(\/pricing\)/);
    assert.match(json.report.nextAction, /markup only/);
    assert.match(json.report.nextAction, /cache isolation|staging/);
    assert.ok(!json.report.nextAction.includes("Safe to enroll"), "a pass is never unqualified enrollment advice");
  });

  test("eligible public /guides/migration -> pass", async () => {
    const r = await cli(["check", `${base}/guides/migration`, "--expect-link", "/pricing", "--json"]);
    assert.equal(r.code, 0);
    assertCoreOptimized(r.report);
  });

  const bypasses = [
    ["301 redirect is not followed", "/old-pricing", "status_not_200", 301],
    ["Cache-Control: private", "/private", "cache_control_forbidden", 200],
    ["Cache-Control: no-store", "/no-store", "cache_control_forbidden", 200],
    ["missing Cache-Control", "/no-cache-control", "cache_control_not_public", 200],
    ["Set-Cookie", "/cookie", "response_set_cookie", 200],
    ["404", "/missing", "status_not_200", 404],
    ["application/json", "/api", "not_html", 200],
    ["query string", "/pricing?secret=xyz", "query_string", 200],
  ];
  for (const [label, path, reason, status] of bypasses) {
    test(`${label} -> bypass (exit 3), core decision ${reason}`, async () => {
      const r = await cli(["check", `${base}${path}`, "--expect-text", "$19/seat/mo", "--json"]);
      assert.equal(r.code, EXIT_CODES.bypass, r.out + r.err);
      assert.equal(r.report.verdict, "bypass");
      assert.equal(r.report.status, status);
      assert.equal(r.report.decision.source, "core");
      assert.equal(r.report.decision.outcome, "bypass");
      assert.equal(r.report.decision.reason, reason);
      assert.equal(r.report.findings.length, 0);
      assert.deepEqual(r.report.assertions.map(a => a.ok), [null]);
      assert.equal(r.report.target.path, path.split("?")[0]);
      assert.match(r.report.nextAction, /^Skipped by policy: /, "nextAction is specific to the core reason");
    });
  }

  test("non-reader --user-agent -> bypass (exit 3), core not_reader", async () => {
    const r = await cli(["check", `${base}/pricing`, "--user-agent", "Mozilla/5.0", "--json"]);
    assert.equal(r.code, EXIT_CODES.bypass);
    assert.equal(r.report.decision.source, "core");
    assert.equal(r.report.decision.reason, "not_reader");
    assert.match(r.report.nextAction, /not a recognized reader/);
  });

  test("slow route with --timeout-ms 150 -> error (exit 4), timeout", async () => {
    const started = Date.now();
    const r = await cli(["check", `${base}/slow`, "--timeout-ms", "150", "--json"]);
    assert.equal(r.code, EXIT_CODES.error);
    assert.equal(r.report.verdict, "error");
    assert.equal(r.report.error.code, "timeout");
    assert.equal(r.report.decision, null);
    assert.ok(Date.now() - started < 4_000, "gave up well before the server answered");
  });

  test("declared body over --max-bytes -> error (exit 4), body_too_large", async () => {
    const r = await cli(["check", `${base}/pricing`, "--max-bytes", "1000", "--json"]);
    assert.equal(r.code, EXIT_CODES.error);
    assert.equal(r.report.error.code, "body_too_large");
  });

  test("streamed body (no Content-Length) over --max-bytes -> error (exit 4), body_too_large", async () => {
    const r = await cli(["check", `${base}/big-stream`, "--max-bytes", "4096", "--json"]);
    assert.equal(r.code, EXIT_CODES.error);
    assert.equal(r.report.error.code, "body_too_large");
  });

  test("--preview / --preview-out on private, Set-Cookie and redirect write zero bytes and no file", async t => {
    const dir = await mkdtemp(join(tmpdir(), "marque-check-preview-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const path of ["/private", "/cookie", "/old-pricing", "/no-cache-control"]) {
      const preview = await cli(["check", `${base}${path}`, "--preview"]);
      assert.equal(preview.code, EXIT_CODES.bypass, path);
      assert.equal(preview.out, "", `no HTML on stdout for ${path}`);
      assert.match(preview.err, /BYPASS \(exit 3\)/);
      assert.match(preview.err, /^ {2}Preview +not printed/m);

      const out = join(dir, `out${path.replace(/\W/g, "-")}.html`);
      const written = await cli(["check", `${base}${path}`, "--preview-out", out, "--json"]);
      assert.equal(written.code, EXIT_CODES.bypass, path);
      assert.match(written.report.preview, /^not written/);
      assert.equal(await exists(out), false, `no file for ${path}`);
    }
  });

  test("zero leakage: no body, query secret, cookie, credentials, origin or ANSI in output", async () => {
    const runs = [
      await cli(["check", `${base}/pricing?secret=topsecret`]),
      await cli(["check", `${base}/pricing?secret=topsecret`, "--json"]),
      await cli(["check", `${base}/cookie`]),
      await cli(["check", `${base}/cookie`, "--json"]),
      await cli(["check", `${base}/pricing`, "--expect-text", "\u001b[31m$19/seat/mo\u001b[0m", "--expect-link", "/guides/migration?token=topsecret"]),
      await cli(["check", `${base}/pricing`, "--json", "--expect-text", "\u001b]0;title\u0007x", "--expect-form", "GET:/quote?secret=topsecret"]),
      await cli(["check", `http://user:hunter2@127.0.0.1:${server.address().port}/pricing`]),
      await cli(["check", `http://user:hunter2@127.0.0.1:${server.address().port}/pricing`, "--json"]),
      await cli(["check", `${base}/slow`, "--timeout-ms", "150"]),
    ];
    for (const r of runs) {
      const all = r.out + r.err;
      assert.ok(!all.includes("topsecret"), "query secret leaked");
      assert.ok(!all.includes("cookie-secret"), "Set-Cookie leaked");
      assert.ok(!all.includes("hunter2") && !all.includes("user:"), "credentials leaked");
      assert.ok(!all.includes(`127.0.0.1:${server.address().port}`), "origin leaked");
      assert.ok(!/<!doctype|<html|<table|<script/i.test(all), "raw HTML leaked");
      assert.ok(!all.includes("dataLayer") && !all.includes("Kestrel pricing</h1>"), "body excerpt leaked");
      assert.ok(!ANSI_OR_CONTROL.test(all.replace(/\n/g, "")), "ANSI/control characters in output");
    }
    assert.equal(runs[6].code, EXIT_CODES.usage);
  });
});

describe("CLI subprocess: file mode", () => {
  let pricingPath;
  before(async () => {
    pricingPath = await fixtureFile(F.PRICING_HTML, "pricing");
  });

  test("--file without --public -> bypass (exit 3), cache_control_not_public, suggests --public", async () => {
    const r = await cli(["check", "--file", pricingPath, "--json"]);
    assert.equal(r.code, EXIT_CODES.bypass);
    assert.equal(r.report.simulated, false);
    assert.equal(r.report.decision.source, "core");
    assert.equal(r.report.decision.reason, "cache_control_not_public");
    assert.match(r.report.nextAction, /--public/);

    const human = await cli(["check", "--file", pricingPath]);
    assert.equal(human.code, EXIT_CODES.bypass);
    assert.match(human.out, /^Response \(local file\)$/m);
    assert.match(human.out, /^ {2}Cache-Control +\(missing\)$/m);
    assert.match(human.out, /^Next\n(?: {2}.*\n)*.*--public/m);
  });

  test("--file --public -> pass (exit 0), simulated: true", async () => {
    const r = await cli(["check", "--file", pricingPath, "--public", "--url", `${KESTREL}/pricing`, "--expect-canonical", `${KESTREL}/pricing`, "--json"]);
    assert.equal(r.code, EXIT_CODES.pass);
    assert.equal(r.report.simulated, true);
    assert.equal(r.report.mode, "file");
    assertCoreOptimized(r.report);

    const human = await cli(["check", "--file", pricingPath, "--public"]);
    assert.equal(human.code, 0);
    assert.match(human.out, /^Response \(local file, simulated: cache-control\)$/m);
  });

  test("--file with simulated public Cache-Control + Set-Cookie -> bypass (exit 3), response_set_cookie", async () => {
    const r = await cli([
      "check", "--file", pricingPath,
      "--header", "Cache-Control: public, max-age=300",
      "--header", "Set-Cookie: s=1",
      "--json",
    ]);
    assert.equal(r.code, EXIT_CODES.bypass);
    assert.equal(r.report.simulated, true);
    assert.deepEqual(r.report.simulatedHeaders.sort(), ["cache-control", "set-cookie"]);
    assert.equal(r.report.decision.source, "core");
    assert.equal(r.report.decision.reason, "response_set_cookie");
  });

  test("--file shells: core html_shell / streamed_suspense decisions come from core", async () => {
    for (const [html, reason] of [
      [F.EMPTY_MOUNT_HTML, "html_shell"],
      [F.SUSPENSE_HTML, "streamed_suspense"],
    ]) {
      const path = await fixtureFile(html, reason);
      const r = await cli(["check", "--file", path, "--public", "--json"]);
      assert.equal(r.code, EXIT_CODES.bypass);
      assert.equal(r.report.decision.source, "core");
      assert.equal(r.report.decision.outcome, "fallback");
      assert.equal(r.report.decision.reason, reason);
    }
  });

  test("OPT-01 flagship via subprocess: advertised review (2), required tool blocked (1)", async () => {
    const path = await fixtureFile(F.LV_ADVERTISED_HTML, "lv-adv");
    const review = await cli(["check", "--file", path, "--public", "--url", `${LV}/`]);
    assert.equal(review.code, EXIT_CODES.review);
    assert.match(review.out, /^Needs review$/m);
    const verbose = await cli(["check", "--file", path, "--public", "--url", `${LV}/`, "--verbose"]);
    assert.equal(verbose.code, EXIT_CODES.review);
    assert.match(verbose.out, /^ {2}Scripts +script\[src=\/assets\/tools\.js\]$/m);
    const blocked = await cli(["check", "--file", path, "--public", "--url", `${LV}/`, "--expect-tool", TOOL]);
    assert.equal(blocked.code, EXIT_CODES.blocked);
    assert.match(blocked.out, /^ {2}FAIL {2}expect-tool "check_compatibility" \(tool not in transformed HTML\)$/m);
    assert.match(blocked.out, /^Blocked\n {2}- Required tool "check_compatibility"/m);
  });

  test("missing file -> error (exit 4), file_not_found", async () => {
    const r = await cli(["check", "--file", join(workDir, "does-not-exist.html"), "--public", "--json"]);
    assert.equal(r.code, EXIT_CODES.error);
    assert.equal(r.report.error.code, "file_not_found");
  });
});

describe("CLI subprocess: preview safety", () => {
  test("--preview-out writes the rewrite, refuses to clobber without --force, --force overwrites", async t => {
    const dir = await mkdtemp(join(tmpdir(), "marque-check-preview-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = await fixtureFile(F.PRICING_HTML, "preview");
    const out = join(dir, "out.html");

    const first = await cli(["check", "--file", input, "--public", "--preview-out", out, "--json"]);
    assert.equal(first.code, EXIT_CODES.pass);
    assert.match(first.report.preview, /^written to /);
    const written = await readFile(out, "utf8");
    assert.ok(written.length > 0 && written.length < F.PRICING_HTML.length);
    assert.ok(written.includes("$19/seat/mo"));
    assert.ok(!written.includes("kestrel-analytics.js"), "scripts are removed in the preview");

    await writeFile(out, "SENTINEL", "utf8");
    const again = await cli(["check", "--file", input, "--public", "--preview-out", out, "--json"]);
    assert.equal(again.code, EXIT_CODES.error);
    assert.equal(again.report.error.code, "preview_out_exists");
    assert.equal(await readFile(out, "utf8"), "SENTINEL", "existing file untouched");

    const forced = await cli(["check", "--file", input, "--public", "--preview-out", out, "--force"]);
    assert.equal(forced.code, EXIT_CODES.pass);
    assert.equal(await readFile(out, "utf8"), written);
  });

  test("--preview prints the rewrite on stdout and the summary on stderr", async () => {
    const input = await fixtureFile(F.PRICING_HTML, "preview-stdout");
    const r = await cli(["check", "--file", input, "--public", "--expect-text", "$19/seat/mo", "--preview"]);
    assert.equal(r.code, EXIT_CODES.pass);
    assert.match(r.out, /^<!doctype html>/i);
    assert.ok(!r.out.includes("marque check:"));
    assert.match(r.err, /^marque check: PASS \(exit 0\)/);
  });

  test("--preview and --preview-out on file bypass (no --public, Set-Cookie) write zero bytes and no file", async t => {
    const dir = await mkdtemp(join(tmpdir(), "marque-check-preview-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = await fixtureFile(F.PRICING_HTML, "preview-bypass");
    for (const extra of [[], ["--header", "Cache-Control: public, max-age=300", "--header", "Set-Cookie: s=1"], ["--header", "Cache-Control: private"]]) {
      const p = await cli(["check", "--file", input, ...extra, "--preview"]);
      assert.equal(p.code, EXIT_CODES.bypass);
      assert.equal(p.out, "");
      const out = join(dir, `bypass-${extra.length}.html`);
      const w = await cli(["check", "--file", input, ...extra, "--preview-out", out]);
      assert.equal(w.code, EXIT_CODES.bypass);
      assert.equal(await exists(out), false);
    }
  });
});

describe("CLI subprocess: usage and safety", () => {
  test("--help exits 0 and prints usage", async () => {
    const r = await cli(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.out, /^Usage:\n {2}marque check/);
    const sub = await cli(["check", "--help"]);
    assert.equal(sub.code, 0);
  });

  const usage = [
    ["file:// URL", ["check", "file:///etc/passwd"]],
    ["ftp:// URL", ["check", "ftp://127.0.0.1/pricing"]],
    ["credentials in URL", ["check", "http://user:pass@127.0.0.1/pricing"]],
    ["--public with a URL", ["check", "http://127.0.0.1/pricing", "--public"]],
    ["--header with a URL", ["check", "http://127.0.0.1/pricing", "--header", "Cache-Control: public"]],
    ["--preview with --json", ["check", "--file", "x.html", "--public", "--preview", "--json"]],
    ["--force without --preview-out", ["check", "--file", "x.html", "--force"]],
    ["missing target", ["check"]],
    ["unknown option", ["check", "http://127.0.0.1/pricing", "--nope"]],
    ["--timeout-ms out of range", ["check", "http://127.0.0.1/pricing", "--timeout-ms", "5"]],
  ];
  for (const [label, args] of usage) {
    test(`${label} -> usage (exit 5)`, async () => {
      if (!args.includes("--json")) {
        const r = await cli(args);
        assert.equal(r.code, EXIT_CODES.usage, r.out + r.err);
        assert.equal(r.out, "");
        assert.match(r.err, /usage error/);
        assert.ok(!r.err.includes("pass@") && !r.err.includes("/etc/passwd"), "usage error echoes no URL");
      }
      // With --json anywhere in argv the usage error is a JSON report on stdout.
      const json = await cli(args.includes("--json") ? args : [...args, "--json"]);
      assert.equal(json.code, EXIT_CODES.usage);
      assert.equal(json.report?.verdict, "usage");
      assert.ok(!json.out.includes("pass@") && !json.out.includes("/etc/passwd"));
    });
  }

  test("usage --json report is machine-readable", async () => {
    const r = await cli(["check", "ftp://127.0.0.1/pricing", "--json"]);
    assert.equal(r.code, EXIT_CODES.usage);
    assert.equal(r.report.verdict, "usage");
    assert.equal(r.report.error.code, "usage");
  });

  test("invoking cli/check.mjs through a temp symlink works", async t => {
    const dir = await mkdtemp(join(tmpdir(), "marque-check-link-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const link = join(dir, "marque-check");
    await symlink(CHECK, link);
    const help = await cli(["--help"], { script: link });
    assert.equal(help.code, 0);
    assert.match(help.out, /^Usage:/);
    const input = await fixtureFile(F.PRICING_HTML, "symlink");
    const r = await cli(["check", "--file", input, "--public", "--json"], { script: link });
    assert.equal(r.code, EXIT_CODES.pass);
    assert.equal(r.report.verdict, "pass");
  });
});

// ===========================================================================
// 8. Native submit controls (regression for formBlocker), via the real CLI

describe("CLI subprocess: forms need a visible, enabled native submit control", () => {
  async function run(html, url, args) {
    const path = await fixtureFile(html, "submit");
    return cli(["check", "--file", path, "--public", "--url", url, "--json", ...args]);
  }
  const formOf = r => assertionOf(r.report, "expect-form")[0];
  const S = F.SUBMIT_CONTROLS;

  test("Linden Vale /plan-fit with its submit button deleted -> blocked, form_missing_native_submit", async () => {
    assert.ok(!F.LV_NO_SUBMIT_HTML.includes('type="submit"'));
    const r = await run(F.LV_NO_SUBMIT_HTML, `${LV}/plan-fit`, ["--expect-form", "GET:/plan-fit/result"]);
    assert.equal(r.code, EXIT_CODES.blocked, r.out + r.err);
    assert.equal(r.report.verdict, "blocked");
    assert.deepEqual(formOf(r), { kind: "expect-form", target: "GET:/plan-fit/result", ok: false, reason: "form_missing_native_submit" });

    const intact = await run(F.LV_PLAIN_FORM_HTML, `${LV}/plan-fit`, ["--expect-form", "GET:/plan-fit/result"]);
    assert.equal(intact.code, EXIT_CODES.pass, "the unmodified page still passes");
  });

  test('only <button type="button" onclick> -> blocked, also with --verified-equivalent', async () => {
    const r = await run(S.jsOnlyButton, `${KESTREL}/quote-page`, ["--expect-form", "GET:/quote"]);
    assert.equal(r.code, EXIT_CODES.blocked);
    assert.equal(formOf(r).reason, "form_missing_native_submit");

    const claimed = await run(S.jsOnlyButton, `${KESTREL}/quote-page`, [
      "--expect-form", "GET:/quote",
      "--expect-tool", TOOL,
      "--verified-equivalent", TOOL,
    ]);
    assert.equal(claimed.code, EXIT_CODES.blocked);
    assert.equal(formOf(claimed).reason, "form_missing_native_submit");
    assert.deepEqual(assertionOf(claimed.report, "expect-tool")[0], {
      kind: "expect-tool", target: TOOL, ok: false, reason: "equivalent_not_present",
    });
    assert.ok(finding(claimed.report, "missing_required_tool"));
  });

  for (const [label, html] of [
    ["<button> with default submit type", S.defaultButton],
    ['<input type="submit">', S.inputSubmit],
    ['<button type="submit" form="pf"> outside <form id="pf">', S.associatedSubmit],
  ]) {
    test(`${label} -> pass (exit 0)`, async () => {
      const r = await run(html, `${KESTREL}/quote-page`, ["--expect-form", "GET:/quote"]);
      assert.equal(r.code, EXIT_CODES.pass, JSON.stringify(r.report?.assertions));
      assert.deepEqual(formOf(r), { kind: "expect-form", target: "GET:/quote", ok: true, reason: "visible_form_found" });
      assert.ok(finding(r.report, "structural_check_only"));
      assertCoreOptimized(r.report);
    });
  }

  for (const [label, html] of [
    ["detached unrelated submit button", S.detachedSubmit],
    ['detached submit with form="other"', S.detachedOtherForm],
  ]) {
    test(`${label} -> blocked, form_missing_native_submit`, async () => {
      const r = await run(html, `${KESTREL}/quote-page`, ["--expect-form", "GET:/quote"]);
      assert.equal(r.code, EXIT_CODES.blocked);
      assert.equal(formOf(r).reason, "form_missing_native_submit");
    });
  }

  test('<button type="submit" hidden> -> blocked, form_submit_hidden', async () => {
    const r = await run(S.hiddenSubmit, `${KESTREL}/quote-page`, ["--expect-form", "GET:/quote"]);
    assert.equal(r.code, EXIT_CODES.blocked);
    assert.equal(formOf(r).reason, "form_submit_hidden");
  });

  test("declarative <form toolname> without a native submit -> blocked, tool_form_missing_native_submit", async () => {
    const r = await run(F.DECLARATIVE_NO_SUBMIT_HTML, `${KESTREL}/plan-fit`, ["--expect-tool", TOOL]);
    assert.equal(r.code, EXIT_CODES.blocked);
    assert.deepEqual(assertionOf(r.report, "expect-tool")[0], {
      kind: "expect-tool", target: TOOL, ok: false, reason: "tool_form_missing_native_submit",
    });
    assert.deepEqual(r.report.actions.declarativeTools, []);
    assert.ok(finding(r.report, "missing_required_tool"));
  });

  test("intact declarative <form toolname> -> pass with the empty-output ([]) / navigation note", async () => {
    const r = await run(F.DECLARATIVE_TOOL_HTML, `${KESTREL}/plan-fit`, ["--expect-tool", TOOL]);
    assert.equal(r.code, EXIT_CODES.pass);
    assert.equal(assertionOf(r.report, "expect-tool")[0].reason, "declarative_form_tool");
    const note = finding(r.report, "declarative_tool_result_unverified");
    assert.equal(note?.severity, "info");
    assert.match(note.message, /empty output \(\[\]\)/);
    assert.match(note.message, /navigate to an HTML result page/);
  });
});

// ===========================================================================
// 9. Wave 2 regressions, via the real CLI subprocess

describe("Wave 2 regressions (CLI subprocess)", () => {
  before(startServer);
  after(stopServer);

  async function fileCli(html, args, name = "wave2") {
    const path = await fixtureFile(html, name);
    return cli(["check", "--file", path, ...args]);
  }
  const reviewCodes = report => report.findings.filter(f => f.severity === "review").map(f => f.code);

  // ---- P1-1: inline <style> hiding the checker cannot evaluate
  for (const { label, selector, html } of F.UNPARSED_HIDING_CSS) {
    test(`P1-1 ${label} (${selector}) -> review (exit 2), unparsed_inline_hiding_css`, async () => {
      const r = await fileCli(html, ["--public", "--json"]);
      assert.equal(r.code, EXIT_CODES.review, r.out + r.err);
      assert.equal(r.report.verdict, "review");
      assertCoreOptimized(r.report);
      const f = finding(r.report, "unparsed_inline_hiding_css");
      assert.equal(f?.severity, "review", JSON.stringify(r.report.findings));
      assert.ok(f.message.includes(selector), `selector intact in: ${f.message}`);
    });
  }

  for (const [label, html] of Object.entries(F.SHORT_REVEALED_HTML)) {
    test(`P1-1 short non-price copy revealed (${label}) -> review (exit 2), css_hidden_content_revealed`, async () => {
      const r = await fileCli(html, ["--public", "--json"]);
      assert.equal(r.code, EXIT_CODES.review, r.out + r.err);
      const f = finding(r.report, "css_hidden_content_revealed");
      assert.equal(f?.severity, "review", JSON.stringify(r.report.findings));
      assert.match(f.message, /\.retired/);
    });
  }

  test("P1-1 control: ordinary layout/print/[hidden] CSS + external stylesheet -> pass (exit 0)", async () => {
    const r = await fileCli(F.ORDINARY_CSS_HTML, ["--public", "--json"]);
    assert.equal(r.code, EXIT_CODES.pass, JSON.stringify(r.report?.findings));
    assert.equal(r.report.verdict, "pass");
    assertCoreOptimized(r.report);
    assert.deepEqual(reviewCodes(r.report), []);
    assert.deepEqual(r.report.findings.map(f => f.code), ["external_css_not_evaluated"]);
    assert.equal(r.err, "");
  });

  // ---- P1-2: declarative <form toolname action="javascript:...">
  test("P1-2 declarative tool form with javascript: action -> blocked (exit 1), tool_form_inert_action", async () => {
    const r = await fileCli(F.DECLARATIVE_INERT_ACTION_HTML, ["--public", "--expect-tool", TOOL, "--json"]);
    assert.equal(r.code, EXIT_CODES.blocked, r.out + r.err);
    assert.equal(r.report.verdict, "blocked");
    assert.deepEqual(assertionOf(r.report, "expect-tool")[0], {
      kind: "expect-tool", target: TOOL, ok: false, reason: "tool_form_inert_action",
    });
    assert.equal(finding(r.report, "missing_required_tool")?.severity, "block");
    assert.ok(!r.report.actions.declarativeTools.includes(TOOL));
    assert.ok(!r.out.includes("javascript:"), "the inert URL is not echoed");
  });

  // ---- P1-3: RFC 9111 quoted Cache-Control in URL mode
  for (const path of ["/cc-quoted-no-cache", "/cc-quoted-ext", "/cc-public-arg"]) {
    test(`P1-3 ${path}: quoted/argument Cache-Control -> pass (exit 0), valid --json, no stderr`, async () => {
      const r = await cli(["check", `${base}${path}`, "--json"]);
      assert.equal(r.err, "");
      assert.ok(r.report, `stdout is valid JSON: ${r.out.slice(0, 200)}`);
      assert.equal(r.code, EXIT_CODES.pass, r.out);
      assert.equal(r.report.verdict, "pass");
      assertCoreOptimized(r.report);
    });
  }

  // ---- P2-1: finding-specific nextAction
  test("P2-1 CSS review (Kestrel /pricing-estimator) -> CSS/--forbid-text guidance, no --verified-equivalent", async () => {
    const r = await fileCli(F.ESTIMATOR_HTML, ["--public", "--url", `${KESTREL}/pricing-estimator`, "--json"]);
    assert.equal(r.code, EXIT_CODES.review);
    assert.match(r.report.nextAction, /CSS/);
    assert.match(r.report.nextAction, /--forbid-text/);
    assert.ok(!r.report.nextAction.includes("--verified-equivalent"), r.report.nextAction);
  });

  test("P2-1 Linden Vale advertised (JS action hint, nothing verified) -> suggests --verified-equivalent", async () => {
    const r = await fileCli(F.LV_ADVERTISED_HTML, ["--public", "--url", `${LV}/`, "--json"]);
    assert.equal(r.code, EXIT_CODES.review);
    assert.match(r.report.nextAction, /--verified-equivalent/);
  });

  test("P2-1 Linden Vale visible with the equivalent verified -> review (exit 2), no --verified-equivalent loop", async () => {
    const r = await fileCli(F.LV_VISIBLE_HTML, [
      "--public", "--url", `${LV}/plan-fit`,
      "--expect-form", "GET:/plan-fit/result",
      "--expect-tool", TOOL,
      "--verified-equivalent", TOOL,
      "--json",
    ]);
    assert.equal(r.code, EXIT_CODES.review, r.out + r.err);
    assert.equal(assertionOf(r.report, "expect-tool")[0].reason, "verified_plain_html_equivalent");
    assert.match(r.report.nextAction, /already verified/);
    assert.ok(!r.report.nextAction.includes("--verified-equivalent"), r.report.nextAction);
  });

  test("P2-1 pass nextAction is qualified (markup only) in URL and file mode", async () => {
    const live = await cli(["check", `${base}/pricing`, "--json"]);
    const file = await fileCli(F.PRICING_HTML, ["--public", "--json"]);
    for (const r of [live, file]) {
      assert.equal(r.code, EXIT_CODES.pass);
      assert.ok(!r.report.nextAction.includes("Safe to enroll"), r.report.nextAction);
      assert.match(r.report.nextAction, /markup only/);
    }
  });

  for (const [label, args, reason] of [
    ["no-store", ["/no-store"], "cache_control_forbidden"],
    ["Set-Cookie", ["/cookie"], "response_set_cookie"],
    ["non-reader UA", ["/pricing", "--user-agent", "Mozilla/5.0"], "not_reader"],
  ]) {
    test(`P2-1 bypass (${label}) nextAction carries [${reason}]`, async () => {
      const [path, ...rest] = args;
      const r = await cli(["check", `${base}${path}`, ...rest, "--json"]);
      assert.equal(r.code, EXIT_CODES.bypass);
      assert.equal(r.report.decision.reason, reason);
      assert.ok(r.report.nextAction.includes(`[${reason}]`), r.report.nextAction);
    });
  }

  // ---- P2-2: oversized responses core would bypass anyway are bypass, not error
  for (const [path, reason] of [
    ["/huge-no-store", "cache_control_forbidden"],
    ["/huge-pdf", "not_html"],
  ]) {
    test(`P2-2 ${path} (declared 5 MB, --max-bytes 4096) -> bypass (exit 3), ${reason}`, async () => {
      const r = await cli(["check", `${base}${path}`, "--max-bytes", "4096", "--json"]);
      assert.equal(r.code, EXIT_CODES.bypass, r.out + r.err);
      assert.equal(r.report.verdict, "bypass");
      assert.equal(r.report.error ?? null, null);
      assert.equal(r.report.decision.source, "core");
      assert.equal(r.report.decision.reason, reason);
    });
  }

  test("P2-2 eligible oversized bodies (declared and streamed) still error (exit 4), body_too_large", async () => {
    for (const path of ["/huge-eligible", "/big-stream"]) {
      const r = await cli(["check", `${base}${path}`, "--max-bytes", "4096", "--json"]);
      assert.equal(r.code, EXIT_CODES.error, path);
      assert.equal(r.report.error.code, "body_too_large", path);
    }
  });

  // ---- P3-1: built-in finding messages are never truncated
  test("P3-1 partial_hydration_empty_mount message is complete in analyzeHtml, formatJson and formatHuman", () => {
    for (const html of [F.EMPTY_MOUNT_HTML, F.HIDDEN_DIALOG_HTML]) {
      const f = analyzeHtml({ originalHtml: html, transformedHtml: html }).findings.find(
        x => x.code === "partial_hydration_empty_mount",
      );
      assert.ok(f, "finding present");
      assert.ok(!f.message.endsWith("…"), f.message);
      assert.match(f.message, /does not make it complete\.$/);

      const report = {
        verdict: "review", exitCode: EXIT_CODES.review, mode: "file", simulated: false,
        target: { type: "file", path: "/pricing" }, decision: null, assertions: [], findings: [f],
        nextAction: "Before enrolling: check it.",
      };
      const json = JSON.parse(formatJson(report));
      assert.equal(json.findings[0].message, f.message);
      const human = formatHuman(report, { verbose: true });
      assert.ok(flat(human).includes(`[review] partial_hydration_empty_mount ${f.message} Next`), human);
      assert.ok(!human.includes("…"));
    }
  });

  // ---- Output safety: findings never echo raw HTML tags or absolute URLs
  const RAW_TAG = /<\/?(html|head|body|main|form|link|script|meta|input|button|a|style)[\s>]/i;
  const ABS_URL = /https?:\/\//i;
  for (const [label, html, url, args, code, exit] of [
    ["missing_required_tool", F.LV_ADVERTISED_HTML, `${LV}/`, ["--expect-tool", TOOL], "missing_required_tool", EXIT_CODES.blocked],
    ["declarative_tool_result_unverified", F.DECLARATIVE_TOOL_HTML, `${KESTREL}/plan-fit`, ["--expect-tool", TOOL], "declarative_tool_result_unverified", EXIT_CODES.pass],
    ["css_hidden_content_revealed", F.ESTIMATOR_HTML, `${KESTREL}/pricing-estimator`, [], "css_hidden_content_revealed", EXIT_CODES.review],
    ["unparsed_inline_hiding_css (adversarial selectors)", F.ADVERSARIAL_SELECTOR_HTML, null, [], "unparsed_inline_hiding_css", EXIT_CODES.review],
  ]) {
    test(`output safety: ${label} emits no raw HTML tags or http(s):// URLs (--json and human)`, async () => {
      const common = ["--public", ...(url ? ["--url", url] : []), ...args];
      const json = await fileCli(html, [...common, "--json"], "safety");
      const human = await fileCli(html, common, "safety");
      const verbose = await fileCli(html, [...common, "--verbose"], "safety");
      assert.equal(json.code, exit, json.out + json.err);
      assert.equal(human.code, exit);
      assert.equal(verbose.code, exit);
      assert.ok(finding(json.report, code), `${code} present`);
      assert.ok(!human.out.includes(code), "no finding codes by default");
      assert.match(verbose.out, new RegExp(`\\] ${code}$`, "m"));
      for (const r of [json, human, verbose]) {
        const all = r.out + r.err;
        assert.ok(!RAW_TAG.test(all), `raw HTML tag in output: ${all.match(RAW_TAG)?.[0]}`);
        assert.ok(!ABS_URL.test(all), `absolute URL in output: ${all.match(ABS_URL)?.[0]}`);
      }
    });
  }

  // ---- P3-2: repeated --header combines in file mode
  for (const [label, args, reason] of [
    ["no-store then public", ["--header", "Cache-Control: no-store", "--header", "Cache-Control: public, max-age=300"], "cache_control_forbidden"],
    ["--public plus no-store", ["--public", "--header", "Cache-Control: no-store"], "cache_control_forbidden"],
    ["--public plus Content-Type: application/json", ["--public", "--header", "Content-Type: application/json"], "not_html"],
  ]) {
    test(`P3-2 file mode ${label} -> bypass (exit 3), ${reason}`, async () => {
      const r = await fileCli(F.PRICING_HTML, [...args, "--json"]);
      assert.equal(r.code, EXIT_CODES.bypass, r.out + r.err);
      assert.equal(r.report.simulated, true);
      assert.equal(r.report.decision.source, "core");
      assert.equal(r.report.decision.reason, reason);
    });
  }
});

// ===========================================================================
// 10. Wave 3 regressions, via the real CLI subprocess

describe("Wave 3 regressions (CLI subprocess)", () => {
  async function fileCli(html, args, name = "wave3") {
    const path = await fixtureFile(html, name);
    return cli(["check", "--file", path, "--public", "--json", ...args]);
  }
  const reviewCodes = report => report.findings.filter(f => f.severity === "review").map(f => f.code);

  test("#__next chrome + empty div + closed dialog + outside banner -> review (exit 2), partial_hydration_empty_mount", async () => {
    const r = await fileCli(F.NEXT_CHROME_DIALOG_HTML, []);
    assert.equal(r.code, EXIT_CODES.review, r.out + r.err);
    assert.equal(r.report.verdict, "review");
    assert.equal(r.report.decision.source, "core");
    assert.equal(r.report.decision.outcome, "optimized");
    assert.equal(finding(r.report, "partial_hydration_empty_mount")?.severity, "review");
  });

  test('#__next repro + --expect-text "$49" -> blocked (exit 1), only_in_hidden_content', async () => {
    const r = await fileCli(F.NEXT_CHROME_DIALOG_HTML, ["--expect-text", "$49"]);
    assert.equal(r.code, EXIT_CODES.blocked, r.out + r.err);
    assert.deepEqual(assertionOf(r.report, "expect-text")[0], {
      kind: "expect-text", target: "$49", ok: false, reason: "only_in_hidden_content",
    });
    assert.ok(finding(r.report, "partial_hydration_empty_mount"));
  });

  for (const [id, label, script, code] of [
    ["__nuxt", "__NUXT_DATA__", F.NUXT_DATA_SCRIPT, "partial_hydration_empty_mount"],
    ["___gatsby", "app bundle", F.APP_BUNDLE_SCRIPT, "empty_app_mount"],
  ]) {
    test(`#${id} chrome + empty div + closed dialog + ${label} -> review (exit 2), ${code}`, async () => {
      const r = await fileCli(F.chromeDialogMount(id, script), []);
      assert.equal(r.code, EXIT_CODES.review, JSON.stringify(r.report?.findings));
      assert.equal(r.report.decision.outcome, "optimized");
      assert.equal(finding(r.report, code)?.severity, "review");
    });
  }

  test("control: filled #__next with chrome plus an unrelated empty #app -> pass (exit 0), no review findings", async () => {
    const r = await fileCli(F.SSR_WITH_EMPTY_APP_HTML, []);
    assert.equal(r.code, EXIT_CODES.pass, JSON.stringify(r.report?.findings));
    assertCoreOptimized(r.report);
    assert.deepEqual(reviewCodes(r.report), []);
    assert.ok(r.report.removedAssets.scripts.includes("script[src=/assets/app.js]"), "the JS bundle path is exercised");
  });

  test("--expect-form GET:javascript:void(0) -> blocked (exit 1), form_inert_action, target redacted, never echoed", async () => {
    const r = await fileCli(F.INERT_FORM_ACTION_HTML, ["--expect-form", "GET:javascript:void(0)"]);
    assert.equal(r.code, EXIT_CODES.blocked, r.out + r.err);
    assert.deepEqual(assertionOf(r.report, "expect-form")[0], {
      kind: "expect-form", target: "GET:[javascript-url]", ok: false, reason: "form_inert_action",
    });
    assert.ok(!(r.out + r.err).includes("javascript:"));
    const path = await fixtureFile(F.INERT_FORM_ACTION_HTML, "wave3-human");
    const human = await cli(["check", "--file", path, "--public", "--expect-form", "GET:javascript:void(0)"]);
    assert.equal(human.code, EXIT_CODES.blocked);
    assert.ok(!(human.out + human.err).includes("javascript:"));
  });

  test("hex Suspense ids B:a / S:a without $RC -> blocked (exit 1), unfinished_suspense_stream", async () => {
    const r = await fileCli(F.HEX_SUSPENSE_HTML, []);
    assert.equal(r.code, EXIT_CODES.blocked, r.out + r.err);
    assert.equal(finding(r.report, "unfinished_suspense_stream")?.severity, "block");
  });

  test("control: non-hex B:banner / S:summary ids -> pass (exit 0), no unfinished_suspense_stream", async () => {
    const r = await fileCli(F.NON_HEX_SUSPENSE_HTML, []);
    assert.equal(r.code, EXIT_CODES.pass, JSON.stringify(r.report?.findings));
    assert.ok(!finding(r.report, "unfinished_suspense_stream"));
  });
});

// ===========================================================================
// 11. Inline style attribute reporting and summary-first output

describe("inline style attribute reporting", () => {
  // Any tag except the literal <url> placeholder in the CLI's next-step text.
  const RAW_TAG = /<!doctype|<\/?(?!url>)[a-z][a-z0-9-]*(?:[\s>]|\/>)/i;
  const BODY_STYLE = ' style="background:#abcdef; padding:17px"';
  const P_STYLE = ' style="margin:9px"';
  const page = (body, head = "", bodyStyle = BODY_STYLE) =>
    `<!doctype html><html lang="en"><head><title>Osprey plans</title>${head}</head><body${bodyStyle}><main><h1>Osprey Pro</h1>${body}</main></body></html>`;
  const PRICE = `<p${P_STYLE}>Pro costs $49 per month.</p>`;

  function assertNoLeak(...outputs) {
    for (const output of outputs) {
      assert.doesNotMatch(output, RAW_TAG);
      for (const value of ["#abcdef", "padding:17px", "margin:9px", "display:none"]) assert.ok(!output.includes(value), `leaks ${value}`);
    }
  }

  test("style attributes are counted apart from <style> blocks, and their values never appear", async () => {
    const file = await fixtureFile(page(`${PRICE}<p style="display:none">Hidden secret tier</p>`), "style-only");
    const args = ["check", "--file", file, "--public"];
    const human = await cli(args);
    assert.equal(human.code, EXIT_CODES.pass, human.out + human.err);
    assert.match(human.out, /^ {2}Removed +2 style attributes$/m);
    const json = await cli([...args, "--json", "--expect-text", "Hidden secret tier"]);
    assert.equal(json.report.removedAssets.stylesCount, 0);
    assert.equal(json.report.removedAssets.inlineStyleAttrsCount, 2);
    assert.equal(assertionOf(json.report, "expect-text")[0].reason, "only_in_hidden_content");
    assertNoLeak(human.out, human.err, json.out, json.err);
    assert.match((await cli([...args, "--preview"])).out, /<p style="display:none">Hidden secret tier/);

    // Attributes on dropped elements are not inline styles.
    const head = '<style style="color:red">h1 { color: red }</style><link rel="stylesheet" style="color:red" href="/a.css"><script style="color:red">window.osprey = 1;</script>';
    const control = await checkFile(page("<p>Pro costs $49 per month.</p>", head, ""), `${KESTREL}/plans`);
    assert.equal(control.report.removedAssets.stylesCount, 1);
    assert.equal(control.report.removedAssets.inlineStyleAttrsCount, 0);
    assert.doesNotMatch(formatHuman(control.report), /style attribute/);
  });

  test("CLI output is summary-only unless a preview flag asks for the HTML", async () => {
    const file = await fixtureFile(page(PRICE, "<style>h1 { color: #123456 }</style><script>window.osprey = 1;</script>"), "summary");
    const out = join(workDir, "summary-preview.html");
    const run = (...flags) => cli(["check", "--file", file, "--public", ...flags]);
    const [plain, json, saved, piped] = [await run(), await run("--json"), await run("--preview-out", out), await run("--preview")];
    for (const r of [plain, json, saved, piped]) assert.equal(r.code, EXIT_CODES.pass, r.err);
    for (const r of [plain, saved]) {
      assert.match(r.out, /^marque check: PASS/);
      assert.equal(r.err, "");
    }
    assert.match(plain.out, /^ {2}Removed +1 script, 1 style block, 2 style attributes$/m);
    assert.equal(json.report.verdict, "pass");
    assert.equal(json.report.removedAssets.stylesCount, 1);
    assert.equal(json.report.removedAssets.inlineStyleAttrsCount, 2);
    assert.match(piped.err, /^marque check: PASS/);
    assertNoLeak(plain.out, json.out, saved.out, piped.err);

    const html = await readFile(out, "utf8");
    assert.match(html, /^<!doctype html>.*Pro costs \$49 per month\./s);
    assert.doesNotMatch(html, /<style|<script/);
    assert.equal(piped.out.trimEnd(), html.trimEnd());
  });

  test("CLI still asks for review when a removed non-width @media rule hid content", async () => {
    const head = "<style>@media (prefers-color-scheme: dark) { .mobile-only { display: none } }</style>";
    const file = await fixtureFile(page(`${PRICE}<p class="mobile-only">Tap to compare plans.</p>`, head), "summary-risk");
    const r = await cli(["check", "--file", file, "--public"]);
    assert.equal(r.code, EXIT_CODES.review, r.out + r.err);
    assert.match(r.out, /^marque check: REVIEW \(exit 2\)/);
    assert.match(r.out, /^ {2}Removed +1 style block, 2 style attributes$/m);
    assert.match(flat(r.out), /Needs review - Removed style blocks contain CSS hiding rules Marque can't evaluate\./);
    assert.match(flat(r.out), /Next Inspect with --preview-out page\.html\. Guard retired copy with --forbid-text\./);
    const verbose = await cli(["check", "--file", file, "--public", "--verbose"]);
    assert.match(verbose.out, /^ {2}\[review\] unparsed_inline_hiding_css$/m);
    assertNoLeak(r.out, r.err, verbose.out, verbose.err);
  });

  test("CLI prunes pure width @media display:none by default and keeps it under --no-prune-responsive-hidden", async () => {
    const head = "<style>@media (min-width: 600px) { .mobile-only { display: none } }</style>";
    const file = await fixtureFile(page(`${PRICE}<p class="mobile-only">Pro costs $49 per month.</p>`, head), "summary-width-media");
    const pruned = await cli(["check", "--file", file, "--public"]);
    assert.equal(pruned.code, EXIT_CODES.pass, pruned.out + pruned.err);
    assert.match(pruned.out, /1 responsive hidden element/);

    const optOut = await cli(["check", "--file", file, "--public", "--no-prune-responsive-hidden"]);
    assert.equal(optOut.code, EXIT_CODES.review, optOut.out + optOut.err);
    assert.match(optOut.out, /^marque check: REVIEW \(exit 2\)/);
    assert.doesNotMatch(optOut.out, /responsive hidden element/);
    const verbose = await cli(["check", "--file", file, "--public", "--no-prune-responsive-hidden", "--verbose"]);
    assert.match(verbose.out, /^ {2}\[review\] unparsed_inline_hiding_css$/m);
  });
});

// ===========================================================================
// 12. Human summary layout: default, verbose and privacy

describe("formatHuman layout", () => {
  const FINDINGS = [
    {
      code: "unparsed_inline_hiding_css", severity: "review",
      message: "Marque can't evaluate these CSS rules in the removed style blocks (@media(min-width: 1200px), @media(min-width: 810px) and (max-width: 1199.98px), @media(max-width: 809.98px) +2 more). Readers may see text those rules hid.",
    },
    {
      code: "responsive_duplicate_content", severity: "review",
      message: "3 headings repeat across CSS layout variants (5 extra copies).",
    },
    {
      code: "possible_counter_placeholder", severity: "review",
      message: 'An animated counter starts at a zero placeholder ("0K").',
    },
  ];
  const makeReport = (overrides = {}) => ({
    tool: "marque check", verdict: "review", exitCode: 2, mode: "url", simulated: false, simulatedHeaders: [],
    target: { type: "url", path: "/plans" },
    status: 200,
    responseHeaders: {
      "x-vercel-cache": "HIT", "content-type": "text/html", "content-encoding": "br", "content-length": "45799",
      "cache-control": "public, max-age=0, must-revalidate", vary: "accept-encoding, accept", age: "12",
    },
    optimizedHeaders: { "cache-control": "private, no-store", vary: "Accept-Encoding, Accept, User-Agent" },
    decision: { outcome: "optimized", reason: "optimized", bytesBefore: 561285, bytesAfter: 168325, bytesSaved: 392960, percentSaved: 70, source: "core" },
    assertions: [], findings: FINDINGS,
    actions: { forms: [], declarativeTools: [], linksCount: 60, hasCanonical: true, jsonLdCount: 1, hasAgentSearchMeta: false },
    removedAssets: {
      scripts: Array.from({ length: 14 }, (_, i) => `script[src=/assets/chunk-${i + 1}.js]`),
      stylesCount: 5, inlineStyleAttrsCount: 1515, stylesheetLinks: [], preloadLinksCount: 15,
    },
    stats: { visibleCharsBefore: 6094, visibleCharsAfter: 6094 },
    nextAction: "Before enrolling: check the page. Otherwise leave the path unenrolled; re-run after any change.",
    ...overrides,
  });
  const bypass = (reason, overrides = {}) =>
    makeReport({
      verdict: "bypass", exitCode: 3, findings: [], actions: null, removedAssets: null, stats: null, optimizedHeaders: null,
      decision: { outcome: "bypass", reason, bytesBefore: null, bytesAfter: null, bytesSaved: null, percentSaved: null, source: "core" },
      nextAction: "Skipped by policy.",
      ...overrides,
    });
  const narrow = text => text.split("\n").forEach(line => assert.ok(line.length <= 80, `too wide: ${line}`));

  test("default: decisions first in 24 lines, encoded length apart from decoded bytes", () => {
    const out = formatHuman(makeReport());
    narrow(out);
    assert.ok(out.trimEnd().split("\n").length <= 24, out);
    assert.equal(out, `marque check: REVIEW (exit 2)  /plans

Response (live URL)
  Status         200, text/html
  Cache-Control  public, max-age=0, must-revalidate
  Vary           accept-encoding, accept
  Transfer       br, 45,799 bytes encoded (Content-Length)

Rewrite (decoded HTML)
  HTML bytes     561,285 -> 168,325 (70% smaller, saved 392,960)
  Text length    6,094 chars (unchanged)
  Kept           60 links, canonical, 1 JSON-LD
  Removed        14 scripts, 5 style blocks, 1,515 style attributes, 15 preloads

Needs review
  - 3 headings repeat across CSS layout variants (5 extra copies).
  - An animated counter starts at a zero placeholder ("0K").

Next
  Inspect with --preview-out page.html. Render each section once and put final
  counts in the initial HTML.

Use --verbose for more headers, removed scripts, and finding codes.
`);
    const saved = formatHuman(makeReport({ preview: "written to page.html" }));
    assert.match(flat(saved), /Next Read the saved compact HTML\. Render each section once and put final counts in the initial HTML\. Use --verbose/);
    const shorter = formatHuman(makeReport({ stats: { visibleCharsBefore: 500, visibleCharsAfter: 400 } }));
    assert.match(shorter, /^ {2}Text length {4}500 -> 400 chars$/m);
    const noHeaders = formatHuman(makeReport({ responseHeaders: null }));
    assert.match(noHeaders, /\nUse --verbose for removed scripts and finding codes\.\n$/);
  });

  test("verbose: aligned recorded headers, labelled local rewrite headers, intact labels, every finding", () => {
    const report = makeReport();
    const longPath = `/sites/${"a".repeat(120)}/main.mjs`;
    report.removedAssets.scripts.push(`script[src=${longPath}] (module)`);
    report.responseHeaders["cloudflare-cdn-cache-control"] = "max-age=60";
    report.responseHeaders["cdn-cache-control"] = "max-age=30";
    report.responseHeaders["cf-cache-status"] = "HIT";
    const out = formatHuman(report, { verbose: true });
    for (const [label, value] of [
      ["Status", "200"], ["Content-Encoding", "br"], ["Content-Length", "45,799 bytes encoded"],
      ["Cache-Control", "public, max-age=0, must-revalidate"], ["CDN-Cache-Control", "max-age=30"],
      ["X-Vercel-Cache", "HIT"], ["CF-Cache-Status", "HIT"],
    ]) assert.ok(out.includes(`\n  ${label.padEnd(19)}${value}\n`), label);
    assert.match(out, /^ {2}Cloudflare-CDN-Cache-Control\n {21}max-age=60$/m);
    assert.match(out, /\n\nLocal rewrite headers \(simulated preview, not deployed\)\n {2}Cache-Control +private, no-store\n/);
    for (const label of report.removedAssets.scripts) assert.ok(flat(out).includes(label), label);
    assert.ok(out.includes(longPath) && !out.includes("…"));
    for (const f of FINDINGS) assert.ok(flat(out).includes(`[review] ${f.code} ${f.message}`), f.code);
    assert.ok(!out.includes("--verbose"));
    assert.match(formatHuman(makeReport(), { verbose: true }), /^ {2}Content-Encoding {2}br$/m);
  });

  test("finding combinations: short text per code, specific CSS findings win, unknown codes show their message", () => {
    const only = (...codes) => flat(formatHuman(makeReport({
      stats: { visibleCharsBefore: 6094, visibleCharsAfter: 5000 },
      findings: codes.map(code => FINDINGS.find(f => f.code === code) ?? { code, severity: "review", message: `Message for ${code.replaceAll("_", " ")}.` }),
    })));
    const unparsed = only("unparsed_inline_hiding_css");
    assert.match(unparsed, /Needs review - Removed style blocks contain CSS hiding rules Marque can't evaluate\. Next .*--forbid-text/);
    assert.ok(!unparsed.includes("@media"));
    for (const other of ["css_hidden_content_revealed", "responsive_duplicate_content"]) {
      assert.ok(!only("unparsed_inline_hiding_css", other).includes("can't evaluate"), other);
    }
    assert.match(only("css_hidden_content_revealed"), /- Text hidden by removed style blocks becomes visible\. Add --forbid-text for retired copy\. Next/);
    const mounts = only("partial_hydration_empty_mount", "empty_app_mount");
    assert.equal(mounts.match(/App mount is empty/g).length, 1);
    assert.match(mounts, /Next .*--expect-text/);
    assert.match(only("visible_text_reduced"), /- Visible text shrank \(6,094 -> 5,000 chars\)\./);
    assert.match(only("future_check"), /Needs review - Message for future check\. Next Inspect with --preview-out page\.html\. Use --verbose/);
    assert.match(
      only("responsive_duplicate_content", "possible_counter_placeholder", "visible_text_reduced"),
      /Render each section once, put final counts in the initial HTML, and find the missing text\./,
    );
    const info = formatHuman(makeReport({ findings: [{ code: "structural_check_only", severity: "info", message: "Only markup." }] }));
    assert.ok(!info.includes("Only markup."));
  });

  test("bypass: Next explains the skip once, reason codes stay in verbose", () => {
    const nextAction = "Skipped by policy: only 200 responses are rewritten; leave this path unenrolled. [status_not_200]";
    const report = bypass("status_not_200", { status: 301, responseHeaders: { "content-encoding": "gzip" }, nextAction });
    const redirect = formatHuman(report);
    assert.match(redirect, /^ {2}Status +301\n {2}Transfer +gzip$/m);
    assert.match(flat(redirect), /Next Skipped by policy: only 200 responses are rewritten; leave this path unenrolled\. Use --verbose/);
    assert.ok(!/^Result$|Outcome|status_not_200/m.test(redirect), redirect);
    assert.match(redirect, /\nUse --verbose for more headers and details\.\n$/);
    const verbose = formatHuman(report, { verbose: true });
    assert.match(verbose, /^Result\n {2}Outcome +bypass \(status_not_200\)$/m);
    assert.ok(flat(verbose).includes(nextAction));
    assert.match(formatHuman({ ...report, nextAction: null }), /^ {2}Outcome +bypass \(status_not_200\)$/m);

    const missing = formatHuman(bypass("cache_control_not_public", { responseHeaders: { "content-type": "text/html", "content-length": "1200" } }));
    assert.match(missing, /^ {2}Cache-Control +\(missing\)$/m);
    assert.match(missing, /^ {2}Transfer +1,200 bytes declared \(Content-Length\)$/m);

    const headers = { "cdn-cache-control": "no-store", "surrogate-control": "max-age=1" };
    const cdn = formatHuman(bypass("cdn_cache_control_forbidden", { responseHeaders: headers }));
    assert.match(cdn, /^ {2}Status +200\n {2}CDN-Cache-Control {2}no-store\n {2}Surrogate-Control {2}max-age=1$/m);
    assert.ok(!formatHuman(makeReport({ responseHeaders: headers })).includes("CDN-Cache-Control"));

    const larger = formatHuman(bypass("not_smaller", { decision: { outcome: "optimized", reason: "not_smaller", bytesBefore: 1000, bytesAfter: 1001 } }));
    assert.match(larger, /^Result\n {2}HTML bytes +1,000 -> 1,001$/m);
  });

  test("reports without header fields still format, and empty sections are omitted", () => {
    const out = formatHuman(bypass("no_change", { status: undefined, responseHeaders: undefined, optimizedHeaders: undefined }), { verbose: true });
    for (const title of ["Response", "Local rewrite headers", "Assertions", "Findings", "Needs review"]) assert.ok(!out.includes(title), title);
    const usage = formatHuman({ verdict: "usage", exitCode: 5, error: { code: "usage", message: "missing target" }, nextAction: "Fix it." });
    assert.equal(usage, "marque check: USAGE (exit 5)\n\nError\n  usage: missing target\n\nNext\n  Fix it.\n");
  });

  test("assertions: failures explained by default, exact reasons in verbose, one line when not evaluated", () => {
    const assertions = [
      { kind: "expect-text", target: "$49", ok: true, reason: "found_in_visible_text" },
      { kind: "expect-tool", target: "quote", ok: true, reason: "verified_plain_html_equivalent" },
      { kind: "forbid-text", target: "$99", ok: false, reason: "revealed_by_style_removal" },
      { kind: "expect-tool", target: "plan", ok: false, reason: "tool_form_inert_action" },
    ];
    const findings = [{ code: "missing_required_tool", severity: "block", message: 'Required tool "plan" is missing.' }];
    const report = makeReport({ verdict: "blocked", exitCode: 1, assertions, findings });
    const out = formatHuman(report);
    assert.match(out, /^Assertions \(2\/4 passed, 2 failed\)\n {2}ok {4}expect-text "\$49"\n {2}ok {4}expect-tool "quote" \(verified plain HTML equivalent\)$/m);
    assert.match(out, /^ {2}FAIL {2}forbid-text "\$99" \(revealed by style removal\)$/m);
    assert.match(out, /^ {2}FAIL {2}expect-tool "plan" \(tool form inert action\)$/m);
    assert.match(out, /^Blocked\n {2}- Required tool "plan" is missing\.$/m);
    assert.match(formatHuman(report, { verbose: true }), /^ {2}FAIL {2}forbid-text "\$99" - revealed_by_style_removal$/m);

    const skipped = bypass("no_change", { assertions: [{ kind: "expect-text", target: "$49", ok: null, reason: "not evaluated: no rewrite" }] });
    assert.match(formatHuman(skipped), /^Assertions \(not evaluated\)\n {2}1 assertion skipped because the page was not rewritten$/m);
    assert.match(formatHuman(skipped, { verbose: true }), /^ {2}-- {4}expect-text "\$49" - not evaluated: no rewrite$/m);
  });

  test("privacy: secrets, tags, URLs and control characters never reach either view", () => {
    const evil = '\u001b[31m<script src="https://evil.example/x?k=topsecret">\u0007\u009b';
    const headers = {
      "set-cookie": "session=topsecret", cookie: "topsecret", authorization: "Bearer topsecret",
      "proxy-authorization": "Basic topsecret", "content-type": evil, [`x-${evil}`]: "v", vary: "<style>",
    };
    const report = makeReport({
      target: { type: "url", path: `/p${evil}` }, responseHeaders: headers, optimizedHeaders: headers,
      error: { code: "e", message: evil }, preview: evil, nextAction: evil, verdict: "blocked", exitCode: 1,
      assertions: [{ kind: "expect-text", target: evil, ok: false, reason: evil }],
      findings: [{ code: evil, severity: "block", message: evil }, { code: evil, severity: "review", message: `${evil} </style> <script` }],
      removedAssets: { scripts: [evil], stylesheetLinks: [evil], stylesCount: 1 },
    });
    for (const verbose of [false, true]) {
      const out = formatHuman(report, { verbose });
      assert.ok(!out.includes("topsecret"), out);
      assert.ok(!ANSI_OR_CONTROL.test(out.replace(/\n/g, "")));
      assert.doesNotMatch(out, /<\/?(?:script|style)|https?:\/\//i);
      if (verbose) for (const name of ["Set-Cookie", "Cookie", "Authorization"]) assert.match(out, new RegExp(`^ {2}${name} +\\[redacted\\]$`, "m"));
    }
    assert.match(formatHuman(makeReport({ responseHeaders: { "set-cookie": "present" } }), { verbose: true }), /^ {2}Set-Cookie +present$/m);
  });
});

// ===========================================================================
// --expect-action: forms a reader can submit without JavaScript

describe("--expect-action", () => {
  const PAGE_URL = `${KESTREL}/plan-fit`;
  const actionOf = r => assertionOf(r.report, "expect-action").map(a => [a.target, a.ok, a.reason]);
  const FORM = `<form action="/plan-fit/result" toolname="check_plan_fit_form"><input name="seats" type="number" required>
<select name="plan"><option value="a">A</option><option value="unknown">Unknown</option></select>
<input type="checkbox" name="t" value="1"><input type="checkbox" name="t" value="2"><button>Check</button></form>`;
  const pageWith = body => `<!doctype html><title>Plan fit</title><script src="/a.js"></script><main><h1>Plan fit</h1><p>Check which plan fits your team before you buy.</p>${body}</main>`;

  test("method and path, path, full URL and tool name all pass", async () => {
    const r = await checkFile(pageWith(FORM), PAGE_URL, [
      "--expect-action", "GET:/plan-fit/result", "--expect-action", "/plan-fit/result",
      "--expect-action", `${KESTREL}/plan-fit/result?token=topsecret`, "--expect-action=check_plan_fit_form",
    ]);
    assert.equal(r.code, EXIT_CODES.pass, r.out);
    assert.deepEqual(actionOf(r), [
      ["GET:/plan-fit/result", true, "action_contract_kept"], ["/plan-fit/result", true, "action_contract_kept"],
      ["/plan-fit/result", true, "action_contract_kept"], ["check_plan_fit_form", true, "action_contract_kept"],
    ]);
    assert.ok(finding(r.report, "structural_check_only"));
    assert.doesNotMatch(r.out, /topsecret|https?:|kestrel\.example/);
    const lv = await checkFile(F.LV_PLAIN_FORM_HTML, `${LV}/plan-fit`, ["--expect-action", "GET:/plan-fit/result"]);
    assert.equal(lv.code, EXIT_CODES.pass);
  });

  for (const [label, body, spec, reason] of [
    ["no such form", "", "/plan-fit/result", "action_not_found"],
    ["another path", FORM, "/other", "action_not_found"],
    ["an unusable target", FORM, "GET:javascript:void(0)", "action_not_found"],
    ["another method", FORM, "POST:/plan-fit/result", "action_method_mismatch"],
    ["a POST form", FORM.replace("<form", '<form method="post"'), "/plan-fit/result", "action_unsupported_method"],
    ["a script-only button", FORM.replace("<button>", '<button type="button">'), "check_plan_fit_form", "action_missing_native_submit"],
    ["a script-only form", "<form><input name=q><button>Go</button></form>", "/plan-fit", "action_missing_action"],
    ["a token field", FORM.replace("<button>", '<input type="hidden" name="csrf_token" value="hunter2"><button>'), "/plan-fit/result", "action_sensitive_input"],
    ["a hidden form", `<div hidden>${FORM}</div>`, "/plan-fit/result", "action_form_hidden"],
    ["a form hidden by CSS", `<style>.old{display:none}</style><div class="old">${FORM}</div>`, "/plan-fit/result", "action_form_hidden"],
    ["another origin", FORM.replace('"/plan-fit', '"https://user:hunter2@api.example/plan-fit'), "check_plan_fit_form", "action_credentialed_action"],
  ]) {
    test(`${label} -> blocked, ${reason}`, async () => {
      for (const extra of [[], ["--markdown"]]) {
        const r = await checkFile(pageWith(body), PAGE_URL, ["--expect-action", spec, ...extra]);
        assert.equal(r.code, EXIT_CODES.blocked, r.out);
        assert.deepEqual(actionOf(r).map(a => a.slice(1)), [[false, reason]]);
        assert.doesNotMatch(r.out, /hunter2|https?:|api\.example|void\(0\)/);
      }
    });
  }

  test("a contract that changes in the compact HTML is blocked", () => {
    const original = pageWith(FORM);
    const run = (from, to, spec = "/plan-fit/result") => {
      assert.ok(original.includes(from), from);
      return analyzeHtml({ originalHtml: original, transformedHtml: original.replace(from, to), baseUrl: PAGE_URL, assertions: { expectAction: [spec] } });
    };
    for (const [from, to, reason] of [
      [FORM, "", "html_action_missing"],
      ['"/plan-fit/result"', '"/plan-fit/other"', "html_endpoint_changed"],
      ["<button>", "<button disabled>", "html_action_missing"],
      ['name="seats"', 'name="seat"', "html_field_dropped"],
      ["<button>", "<input name=more><button>", "html_field_added"],
      [" required", "", "html_required_changed"],
      ['<input type="checkbox" name="t" value="2">', "", "html_repeated_changed"],
      ['<option value="unknown">Unknown</option>', "", "html_values_changed"],
    ]) {
      const { status, assertions } = run(from, to);
      assert.deepEqual([status, assertions[0].ok, assertions[0].reason], ["blocked", false, reason]);
    }
    assert.equal(run('"/plan-fit/result"', '"/x"', "check_plan_fit_form").assertions[0].reason, "html_endpoint_changed");
  });

  test("the original page's CSS and ids decide for the compact HTML too, and the result keeps contracts to itself", () => {
    const run = body => {
      const originalHtml = pageWith(body);
      return analyzeHtml({ originalHtml, transformedHtml: optimizeHtml(originalHtml), baseUrl: PAGE_URL, assertions: { expectAction: ["/plan-fit/result"] } });
    };
    assert.equal(run(`<script id="f"></script>${FORM.replace("<form", '<form id="f"').replace("</form>", '</form><button form="f">Go</button>')}`).assertions[0].reason, "action_ambiguous_form_ownership");
    assert.equal(run(`<style>${"b{display:none}".repeat(20_001)}</style>${FORM}`).assertions[0].reason, "action_too_many_css_rules");
    const analysis = run(FORM.replace("<button>", '<input type="hidden" name="ref" value="hidden-default"><button>'));
    assert.equal(analysis.assertions[0].ok, true);
    assert.doesNotMatch(JSON.stringify(analysis), /hidden-default|https?:|kestrel/);
    assert.deepEqual(Object.keys(analysis).sort(), Object.keys(analyzeHtml({ originalHtml: 1, transformedHtml: 1 })).sort());
  });

  test("not evaluated, unreadable and empty targets", async () => {
    const path = await fixtureFile(pageWith(FORM));
    const spec = `GET:${KESTREL}/plan-fit/result?k=topsecret`;
    const bypass = await check(["check", "--file", path, "--json", "--expect-action", spec]);
    assert.equal(bypass.code, EXIT_CODES.bypass);
    assert.deepEqual(actionOf(bypass), [["GET:/plan-fit/result", null, "not evaluated: no rewrite"]]);
    const { assertions } = analyzeHtml({ originalHtml: "<!--", transformedHtml: "x", assertions: { expectAction: [spec] } });
    assert.deepEqual(assertions, [{ kind: "expect-action", target: "GET:/plan-fit/result", ok: false, reason: "analysis_incomplete" }]);
    assert.equal((await check(["check", "--file", path, "--expect-action", " "])).code, EXIT_CODES.usage);
    const human = await check(["check", "--file", path, "--public", "--url", PAGE_URL, "--expect-action", "POST:/plan-fit/result"]);
    assert.match(human.out, /FAIL {2}expect-action "POST:\/plan-fit\/result" \(action method mismatch\)/);
  });
});

describe("2 MiB default cap and body_too_large / too_large diagnostics", () => {
  test("suggestMaxBytes computes valid retry caps and returns null above the CLI maximum", () => {
    assert.equal(suggestMaxBytes(1_824_522, 1_048_576, { exact: true }), 2_097_152);
    assert.equal(suggestMaxBytes(2_500_000, 2_097_152, { exact: true }), 3_145_728);
    assert.equal(suggestMaxBytes(5_000, 1_000, { exact: true }), 5_000);
    assert.equal(suggestMaxBytes(MAX_MAX_BYTES + 1, 2_097_152, { exact: true }), null);
    assert.equal(suggestMaxBytes(2_113_536, 2_097_152, { exact: false }), 4_194_304);
    assert.equal(suggestMaxBytes(1_200, 1_000, { exact: false }), 2_000);
    assert.equal(suggestMaxBytes(MAX_MAX_BYTES + 1, MAX_MAX_BYTES, { exact: false }), null);
  });

  test("1.8 MB page passes by default (2 MiB cap), while > 2 MiB file reports size, cap and --max-bytes hint", async () => {
    assert.equal(DEFAULT_MAX_BYTES, 2_097_152);
    const mediumHtml = F.PRICING_HTML.replace("</body>", `<script>/*${"x".repeat(1_850_000)}*/</script></body>`);
    const mediumFile = await fixtureFile(mediumHtml, "medium.html");
    const passed = await check(["check", "--file", mediumFile, "--public", "--json"]);
    assert.equal(passed.code, EXIT_CODES.pass);
    assert.equal(passed.report.verdict, "pass");
    assert.ok(passed.report.decision.bytesBefore > 1_800_000);

    const overHtml = F.PRICING_HTML.replace("</body>", `<script>/*${"x".repeat(2_300_000)}*/</script></body>`);
    const overBytes = Buffer.byteLength(overHtml, "utf8");
    const overFile = await fixtureFile(overHtml, "over-2mib.html");
    const failed = await check(["check", "--file", overFile, "--public", "--json"]);
    assert.equal(failed.code, EXIT_CODES.error);
    assert.equal(failed.report.error.code, "body_too_large");
    assert.equal(failed.report.error.maxBytes, 2_097_152);
    assert.equal(failed.report.error.actualBytes, overBytes);
    assert.equal(failed.report.error.suggestedMaxBytes, 3_145_728);
    assert.match(failed.report.error.message, /2,097,152 bytes/);
    assert.match(failed.report.error.message, /--max-bytes 3145728/);
    assert.match(failed.report.nextAction, /--max-bytes 3145728/);
    assert.ok(!failed.out.includes("over-2mib.html"), "file path never leaks");

    const human = await check(["check", "--file", overFile, "--public"]);
    assert.equal(human.code, EXIT_CODES.error);
    assert.match(flat(human.out), /body_too_large: file size \(2,\d{3},\d{3} bytes\) exceeds --max-bytes \(2,097,152 bytes\); retry with --max-bytes 3145728/);
    assert.match(flat(human.out), /re-run with --max-bytes 3145728/);
  });

  test("URL declared Content-Length and streamed body_too_large include cap, size/bytes read and retry hint without leaking", async () => {
    const secret = "SECRET-BODY-TOKEN-991";
    const declaredFetch = async () =>
      new Response(`<p>${secret}</p>`, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=300",
          "content-length": "2500000",
          "x-internal": secret,
        },
      });
    const declared = await check(["check", `${KESTREL}/pricing`, "--json"], { fetch: declaredFetch });
    assert.equal(declared.code, EXIT_CODES.error);
    assert.equal(declared.report.error.code, "body_too_large");
    assert.equal(declared.report.error.maxBytes, 2_097_152);
    assert.equal(declared.report.error.actualBytes, 2_500_000);
    assert.equal(declared.report.error.suggestedMaxBytes, 3_145_728);
    assert.match(declared.report.error.message, /declared Content-Length \(2,500,000 bytes\) exceeds --max-bytes \(2,097,152 bytes\); retry with --max-bytes 3145728/);
    assert.match(declared.report.nextAction, /--max-bytes 3145728/);
    assert.ok(!declared.out.includes(secret));

    const overCliMaxFetch = async () =>
      new Response("<p>x</p>", {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=300",
          "content-length": String(MAX_MAX_BYTES + 1024),
        },
      });
    const huge = await check(["check", `${KESTREL}/pricing`, "--json"], { fetch: overCliMaxFetch });
    assert.equal(huge.code, EXIT_CODES.error);
    assert.equal(huge.report.error.code, "body_too_large");
    assert.equal(huge.report.error.suggestedMaxBytes, undefined);
    assert.match(huge.report.error.message, /CLI maximum/);
    assert.doesNotMatch(huge.report.error.message, /retry with --max-bytes/);

    const streamedFetch = async () => {
      let chunks = 0;
      const body = new ReadableStream({
        pull(c) {
          chunks++;
          c.enqueue(new TextEncoder().encode(chunks === 1 ? `<p>${secret}</p>` + "a".repeat(600) : "b".repeat(600)));
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
      });
    };
    const streamed = await check(["check", `${KESTREL}/pricing`, "--max-bytes", "1000", "--json"], { fetch: streamedFetch });
    assert.equal(streamed.code, EXIT_CODES.error);
    assert.equal(streamed.report.error.code, "body_too_large");
    assert.equal(streamed.report.error.maxBytes, 1000);
    assert.equal(streamed.report.error.actualBytes, undefined);
    assert.ok(streamed.report.error.bytesRead > 1000);
    assert.equal(streamed.report.error.suggestedMaxBytes, 2000);
    assert.match(streamed.report.error.message, /body exceeded --max-bytes \(1,000 bytes\) after reading 1,\d{3} bytes; retry with --max-bytes 2000/);
    assert.ok(!streamed.out.includes(secret));
  });

  test("simulated file bypass with too_large Content-Length reports cap, declared length and retry hint", async () => {
    const path = await fixtureFile(F.PRICING_HTML, "small-with-cl.html");
    const r = await check(["check", "--file", path, "--public", "--header", "Content-Length: 5000000", "--json"]);
    assert.equal(r.code, EXIT_CODES.bypass);
    assert.equal(r.report.decision.reason, "too_large");
    assert.equal(r.report.decision.maxBytes, 2_097_152);
    assert.match(r.report.nextAction, /declared Content-Length \(5,000,000 bytes\) exceeds --max-bytes \(2,097,152 bytes\); retry with --max-bytes 5242880/);
    assert.match(r.report.nextAction, /\[too_large\]$/);
  });
});
