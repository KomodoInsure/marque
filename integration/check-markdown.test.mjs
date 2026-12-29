// `marque check --markdown` and the `marque measure` dispatcher.
//
// Offline only: temp files, an injected fetch() and one loopback 127.0.0.1:0
// server. Everything is removed or closed afterwards.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { inspectHtml } from "../core/html.mjs";
import { inspectMarkdown } from "../core/markdown.mjs";
import { analyzeHtml, analyzeMarkdownAssertions, compareMarkdownActions } from "../cli/analyze.mjs";
import { EXIT_CODES, HELP, check, runCheck, runCli } from "../cli/check.mjs";
import { formatHuman } from "../cli/format.mjs";
import { extractSafeHeaders } from "../cli/headers.mjs";
import * as F from "./check-fixtures/pages.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SITE = "https://kestrel.example";
const TARGET = `${SITE}/pricing`;
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const PUBLIC = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };
const ANSI_OR_CONTROL = /[\u001b\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

const BANNER = "All systems degraded";
const page = ({ head = "", body = "", wrap = 0, canonical = `${TARGET}` } = {}) => `<!doctype html><html lang="en"><head>
<title>Kestrel pricing</title>${canonical ? `<link rel="canonical" href="${canonical}">` : ""}
<style>body{font:16px sans-serif}</style><script src="/app.js"></script>${head}</head><body>${"<div>".repeat(wrap)}
<div hidden>${BANNER}</div><main><h1>Pricing</h1>
<p>The <b>team</b> plan costs <strong>$15</strong> per seat per month, billed annually. Every plan includes audit logs,
single sign-on &amp; priority support, and you can <a href="/docs/cancel_(eu)?ref=secret-ref">cancel at any time</a>.</p>
<ul><li>5 * 3 users</li><li><code>kestrel_api</code> access</li></ul>${body}</main>${"</div>".repeat(wrap)}</body></html>`;
const PAGE = page();
const FORM = '<form action="/quote" method="get" toolname="get_quote"><label for="s">Seat count</label><input id="s" name="s"><button type="submit">Quote</button></form>';
const TOO_DEEP = page({ wrap: 140 });

// Top-level await, not before(): Node 22.0.0 starts tests before an async root hook settles.
const dir = await mkdtemp(join(tmpdir(), "marque-check-markdown-"));
let fileN = 0;
after(() => rm(dir, { recursive: true, force: true }));

const exists = path => stat(path).then(() => true, () => false);
const flat = text => text.replace(/\s+/g, " ");
const bytes = s => Buffer.byteLength(s, "utf8");
const finding = (report, code) => report.findings.find(f => f.code === code);
const compactOf = html => inspectHtml(html).html;
const markdownOf = (html, url = TARGET) => inspectMarkdown(compactOf(html), { url }).markdown;

async function capture(run, argv, fetch) {
  let out = "";
  let err = "";
  const code = await run(argv, { fetch, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } });
  return { code, out, err, report: argv.includes("--json") ? JSON.parse(out) : null };
}

/** File mode with --markdown. */
async function runFile(html, args = ["--json"], { url = TARGET, isPublic = true } = {}) {
  const path = join(dir, `page-${++fileN}.html`);
  await writeFile(path, html);
  return capture(runCheck, ["check", "--file", path, "--url", url, "--markdown", ...(isPublic ? ["--public"] : []), ...args]);
}

const runUrl = (html, args = ["--json"], headers = PUBLIC, url = TARGET) =>
  capture(runCheck, ["check", url, "--markdown", ...args], async () => new Response(html, { headers }));

/** `kind target` -> [ok, reason] */
const results = report => Object.fromEntries(report.assertions.map(a => [`${a.kind} ${a.target}`, [a.ok, a.reason]]));

function assertPrivate(text) {
  assert.doesNotMatch(text, /https?:\/\//i);
  assert.doesNotMatch(text, ANSI_OR_CONTROL);
  for (const secret of ["billed annually", "secret-ref", "**", "](", "## ", "kestrel.example", BANNER]) {
    assert.ok(!text.includes(secret), `output leaks ${JSON.stringify(secret)}`);
  }
}

describe("--markdown: served", () => {
  test("file mode --json reports Markdown and compact HTML sizes", async () => {
    const { code, report, out } = await runFile(PAGE);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(report.verdict, "pass");
    const [before, html, md] = [bytes(PAGE), bytes(compactOf(PAGE)), bytes(markdownOf(PAGE))];
    assert.ok(md < html && html < before);
    const percent = after => Math.round(((before - after) / before) * 1000) / 10;
    assert.deepEqual(report.decision, {
      outcome: "optimized", reason: "optimized", bytesBefore: before, bytesAfter: md, source: "core",
      bytesSaved: before - md, percentSaved: percent(md), format: "markdown",
    });
    assert.deepEqual(report.markdown, {
      requested: true, served: true, fallbackReason: null,
      htmlBytesAfter: html, htmlBytesSaved: before - html, htmlPercentSaved: percent(html),
      bytesAfter: md, bytesSaved: before - md, percentSaved: percent(md),
    });
    assert.deepEqual(report.optimizedHeaders, {
      "content-type": "text/markdown; charset=utf-8", "cache-control": "private, no-store", vary: "accept, user-agent",
    });
    assert.equal(report.removedAssets.scripts.length, 1);
    assertPrivate(out);
  });

  test("human output shows the format, both sizes and the local rewrite headers", async () => {
    const { report } = await runFile(PAGE);
    const { code, out, err } = await runFile(PAGE, []);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(err, "");
    const n = v => v.toLocaleString("en-US");
    const { decision: d, markdown: m } = report;
    assert.match(out, /^Rewrite \(Markdown\)$/m);
    assert.match(out, /^ {2}Format +text\/markdown$/m);
    assert.ok(flat(out).includes(`Markdown bytes ${n(d.bytesBefore)} -> ${n(d.bytesAfter)} (${d.percentSaved}% smaller, saved ${n(d.bytesSaved)})`), out);
    assert.ok(flat(out).includes(`Compact HTML ${n(m.htmlBytesAfter)} (${m.htmlPercentSaved}% smaller)`), out);
    assert.doesNotMatch(out, /HTML bytes/);
    assertPrivate(out);

    const verbose = (await runFile(PAGE, ["--verbose"])).out;
    assert.match(flat(verbose), /Local rewrite headers \(simulated preview, not deployed\) Content-Type text\/markdown; charset=utf-8 Cache-Control private, no-store Vary accept, user-agent/);
    assertPrivate(verbose);
    for (const line of verbose.split("\n")) assert.ok(line.length <= 80, `too wide: ${line}`);
  });

  test("loopback URL: the origin still sees one GET with only a User-Agent", async t => {
    const seen = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method, url: req.url, accept: req.headers.accept, ua: req.headers["user-agent"], cookie: req.headers.cookie });
      res.writeHead(200, { ...PUBLIC, vary: "Accept-Encoding" }).end(PAGE);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const url = `http://127.0.0.1:${server.address().port}/pricing`;
    const { code, report, out } = await capture(runCheck, ["check", url, "--markdown", "--json"]);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, "GET");
    assert.equal(seen[0].ua, "Claude-User/1.0");
    assert.equal(seen[0].cookie, undefined);
    assert.ok(!String(seen[0].accept ?? "").includes("markdown"), "Accept: text/markdown is never sent");
    assert.equal(report.mode, "url");
    assert.equal(report.decision.format, "markdown");
    assert.equal(report.decision.bytesAfter, bytes(markdownOf(PAGE, url)));
    assert.equal(report.optimizedHeaders.vary, "accept-encoding, accept, user-agent");
    assertPrivate(out);
    assertPrivate((await capture(runCheck, ["check", url, "--markdown"])).out);
  });

  test("a page with nothing to remove can still be served as smaller Markdown", async () => {
    const html = compactOf(PAGE);
    assert.equal(inspectHtml(html).changed, false);
    const { code, report } = await runFile(html);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(report.decision.format, "markdown");
    assert.deepEqual([report.markdown.htmlBytesAfter, report.markdown.htmlBytesSaved], [bytes(html), 0]);
  });

  test("a leading BOM is counted in the compact HTML size", async () => {
    const plain = (await runFile(PAGE)).report.markdown;
    const bom = (await runFile(`\ufeff${PAGE}`)).report.markdown;
    assert.equal(bom.served, true);
    assert.equal(bom.htmlBytesAfter, plain.htmlBytesAfter + 3);
  });

  test("HTML findings are kept", async () => {
    const hidden = await runFile(page({ head: "<style>.old{display:none}</style>", body: '<p class="old">Was $9 per seat</p>' }));
    assert.equal(hidden.code, EXIT_CODES.review);
    assert.equal(hidden.report.decision.format, "markdown");
    assert.ok(finding(hidden.report, "css_hidden_content_revealed"));
    assert.equal(finding(hidden.report, "markdown_fallback_to_html"), undefined);

    const tools = await runFile(page({ head: '<script src="/assets/tools.js"></script>' }), ["--public"]);
    assert.equal(tools.code, EXIT_CODES.review);
    assert.match(flat(tools.out), /Removed scripts appear to register in-page tools/);
    assert.match(flat(tools.out), /Next Inspect with --preview-out page\.md\./);
  });
});

describe("--markdown: assertions", () => {
  test("text, links and canonical are checked in the Markdown", async () => {
    const { code, report } = await runFile(PAGE, [
      "--json", "--expect-text", "The team plan costs $15 per seat", "--expect-text", "single sign-on & priority support",
      "--expect-text", "5 * 3 users", "--expect-text", "kestrel_api access",
      "--forbid-text", BANNER, "--forbid-text", "/docs/", "--forbid-text", "kestrel.example",
      "--expect-link", "/docs/cancel_(eu)", "--expect-link", `${SITE}/docs/cancel_%28eu%29?x=1`, "--expect-canonical", "/pricing",
    ]);
    assert.equal(code, EXIT_CODES.pass);
    assert.deepEqual(report.assertions.map(a => a.reason), [
      ...Array(4).fill("found_in_markdown_text"), ...Array(3).fill("absent_from_markdown_text"),
      "markdown_link_found", "markdown_link_found", "canonical_matches",
    ]);
    assert.equal(report.assertions[8].target, "/docs/cancel_%28eu%29"); // no origin or query
  });

  test("visible button text and links remain readable in Markdown", async () => {
    const args = ["--expect-text", "Get a quote", "--expect-link", "/inside-button"];
    const html = page({ body: '<button type="button">Get a quote <a href="/inside-button">now</a></button>' });
    const plain = await capture(runCheck, ["check", TARGET, "--json", ...args], async () => new Response(html, { headers: PUBLIC }));
    assert.equal(plain.code, EXIT_CODES.pass, "both survive in the compact HTML");
    const { code, report } = await runUrl(html, ["--json", ...args]);
    assert.equal(code, EXIT_CODES.pass);
    assert.deepEqual(results(report), {
      "expect-text Get a quote": [true, "found_in_markdown_text"],
      "expect-link /inside-button": [true, "markdown_link_found"],
    });
  });

  test("hidden text never counts, forbidden text is caught", async () => {
    const { code, report } = await runFile(PAGE, ["--json", "--expect-text", BANNER, "--forbid-text", "$15 per seat"]);
    assert.equal(code, EXIT_CODES.blocked);
    assert.deepEqual(results(report), {
      [`expect-text ${BANNER}`]: [false, "not_in_markdown_text"],
      "forbid-text $15 per seat": [false, "present_in_markdown_text"],
    });
  });

  test("visible labels and button text survive without control values or hidden status text", async () => {
    const label = "Attach your policy or contract (PDF, DOC, or TXT \u2014 4 MB max)";
    const status = "Upload failed, try again";
    const html = page({
      body: `<form action="/upload" method="post"><label>${label} <input name="ref" value="secret-value"><textarea name="note">draft</textarea></label>
<p role="status" hidden>${status}</p><button type="submit">Send file</button></form>`,
    });
    const args = ["--expect-text", label, "--expect-text", "Send file", ...["secret-value", "draft", status].flatMap(text => ["--forbid-text", text])];
    const { code, report } = await runFile(html, ["--json", ...args]);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(report.decision.format, "markdown");
    assert.deepEqual(report.assertions.map(a => a.reason), ["found_in_markdown_text", "found_in_markdown_text", ...Array(3).fill("absent_from_markdown_text")]);
    const { out } = await runFile(html, ["--preview"]);
    assert.ok(out.includes(label));
    assert.ok(out.includes("Send file"));
    for (const text of ["secret-value", "draft", status]) assert.ok(!out.includes(text), `preview leaks ${text}`);
  });

  test("a publisher sees the omitted form count by default, without form details", async () => {
    const body = '<form method="post" action="/private-order"><button>Buy this item</button></form>';
    for (const n of [1, 2]) {
      const html = page({ body: body.repeat(n) });
      const text = await runFile(html, []);
      assert.equal(text.code, EXIT_CODES.pass, text.out);
      assert.ok(flat(text.out).includes(`${n} visible form${n === 1 ? "" : "s"} in Markdown`));
      const json = await runFile(html);
      assert.equal(json.report.decision.omittedForms, n);
      // The existing HTML inventory reports the form path. The new decision contains only the count.
      assert.doesNotMatch(text.out + JSON.stringify(json.report.decision), /private-order|Buy this item/);
      assert.doesNotMatch(json.out, /Buy this item/);
      const preview = await runFile(html, ["--preview"]);
      assert.ok(preview.out.includes("Markdown omits form 1 (Buy this item)"));
    }
  });

  test("wrong or missing canonical", async () => {
    const differs = await runFile(PAGE, ["--json", "--expect-canonical", `${SITE}/plans`]);
    assert.equal(differs.code, EXIT_CODES.blocked);
    assert.deepEqual(results(differs.report), { "expect-canonical /plans": [false, "canonical_differs"] });
    const none = await runFile(page({ canonical: "" }), ["--json", "--expect-canonical", "/pricing"]);
    assert.deepEqual(results(none.report), { "expect-canonical /pricing": [false, "no_canonical"] });
  });

  test("forms and tools are still checked in the compact HTML, and a note says when Markdown omits a form", async () => {
    const args = ["--json", "--expect-form", "GET:/quote", "--expect-tool", "get_quote"];
    const { code, report } = await runFile(page({ body: FORM }), args);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(report.decision.format, "markdown");
    assert.deepEqual(report.assertions.map(a => a.reason), ["visible_form_found", "declarative_form_tool"]);
    assert.equal(finding(report, "markdown_omits_forms"), undefined, "the only form is listed as an action");

    for (const other of [
      FORM.replace('"get"', '"post"'),
      FORM.replace('type="submit"', 'type="button"'),
      '<form><input name="q"><button>Go</button></form>',
      FORM.replace("<label", '<input type="hidden" name="csrf_token" value="x"><label'),
    ]) {
      const mixed = await runFile(page({ body: FORM + other, wrap: 14 }), args);
      assert.equal(mixed.code, EXIT_CODES.pass);
      assert.equal(finding(mixed.report, "markdown_omits_forms")?.severity, "info", other);
      assert.match(finding(mixed.report, "markdown_omits_forms").message, /leaves out 1 visible form that/);
      assertPrivate(mixed.out);
    }
    const hidden = await runFile(page({ body: `${FORM}<div hidden>${FORM.replace('"get"', '"post"')}</div>` }));
    assert.equal(finding(hidden.report, "markdown_omits_forms"), undefined, "nobody could use a hidden form anyway");

    const missing = await runFile(PAGE, ["--json", "--expect-tool", "get_quote"]);
    assert.equal(missing.code, EXIT_CODES.blocked);
    assert.ok(finding(missing.report, "missing_required_tool"));
    assert.equal(finding(missing.report, "markdown_omits_forms"), undefined);
  });

  test("--expect-action follows the contract into the Markdown", async () => {
    const lv = await runFile(F.LV_PLAIN_FORM_HTML, ["--json", "--expect-action", "GET:/plan-fit/result", "--expect-action", "/plan-fit/result"], { url: `${F.LV_ORIGIN}/plan-fit` });
    assert.equal(lv.report.decision.format, "markdown");
    assert.deepEqual(results(lv.report), {
      "expect-action GET:/plan-fit/result": [true, "action_contract_kept_in_markdown"],
      "expect-action /plan-fit/result": [true, "action_contract_kept_in_markdown"],
    });
    assert.notEqual(lv.code, EXIT_CODES.blocked);

    const tool = await runFile(page({ body: FORM }), ["--json", "--expect-action", "get_quote", "--expect-action", `GET:${SITE}/quote?k=secret-ref`]);
    assert.equal(tool.code, EXIT_CODES.pass);
    assert.deepEqual(tool.report.assertions.map(a => [a.target, a.ok]), [["get_quote", true], ["GET:/quote", true]]);
    assertPrivate(tool.out);

    const fallback = await runFile(page({ wrap: 140, body: FORM }), ["--json", "--expect-action", "/quote"]);
    assert.equal(fallback.report.decision.format, "html");
    assert.equal(fallback.report.assertions[0].ok, false, "core gives up on forms nested this deep too");

    // Encoded query characters in action attributes must never leak into CLI JSON reports.
    const canary = "SESSION_CANARY_98765";
    const encodedQuery = page({ body: `<form action="/go&quest;session=${canary}"><input name="q"><button>Go</button></form>` });
    const leakCheck = await runFile(encodedQuery, ["--json"]);
    assert.ok(!leakCheck.out.includes(canary), "CLI JSON must not leak encoded query parameters");
    assert.ok(!leakCheck.out.includes("session="), "CLI JSON must not leak encoded query keys");

    // Original ambiguous_form_ownership caused by a stripped <style id=f> is reported as unsafe, not damaged.
    const dupIdHtml = page({ body: `<style id="f">p{color:black}</style><form id="f" action="/go"><input form="f" name="q"><button>Go</button></form>` });
    const dupIdAnalysis = analyzeHtml({ originalHtml: dupIdHtml, transformedHtml: compactOf(dupIdHtml), baseUrl: TARGET });
    const dupIdMd = inspectMarkdown(compactOf(dupIdHtml), { url: TARGET, originalHtml: dupIdHtml }).markdown;
    const dupIdCmp = compareMarkdownActions({ analysis: dupIdAnalysis, markdown: dupIdMd });
    assert.deepEqual(dupIdCmp.omissions, { unsafe: 1, limit: 0, damaged: 0 });
    const dupIdCli = await runFile(dupIdHtml, ["--json"]);
    assert.match(finding(dupIdCli.report, "markdown_omits_forms")?.message ?? "", /safely submit/);
    assert.doesNotMatch(finding(dupIdCli.report, "markdown_omits_forms")?.message ?? "", /missing or changed/);
  });

  test("a client that only gets Markdown can rely on --expect-action, but not on --expect-form or --expect-tool", async () => {
    const run = (body, args) => runFile(page({ body }), ["--json", "--markdown-by-accept", "--user-agent", "curl/8.7.1", ...args]);
    const post = FORM.replace('"get"', '"post"').replace("/quote", "/order");
    const actions = ["--expect-action", "GET:/quote", "--expect-action", "get_quote"];

    const kept = await run(FORM + post, actions);
    assert.equal(kept.code, EXIT_CODES.pass);
    assert.deepEqual([kept.report.agent.deliveryMode, kept.report.decision.format], ["markdown_only", "markdown"]);
    assert.deepEqual(results(kept.report), {
      "expect-action GET:/quote": [true, "action_contract_kept_in_markdown"],
      "expect-action get_quote": [true, "action_contract_kept_in_markdown"],
    });
    const { severity, message } = finding(kept.report, "markdown_omits_forms");
    assert.equal(severity, "info");
    assert.match(message, /markdown_only clients never receive compact HTML\. It offers no action for 1 visible form that /);
    assertPrivate(kept.out);

    const mixed = await run(FORM, [...actions, "--expect-form", "GET:/quote", "--expect-tool", "get_quote", "--verified-equivalent", "get_quote"]);
    assert.equal(mixed.code, EXIT_CODES.blocked);
    assert.deepEqual(mixed.report.assertions.map(a => [a.kind, a.ok, a.reason]), [
      ["expect-form", false, "form_not_in_markdown"],
      ["expect-tool", false, "equivalent_not_present"],
      ["expect-action", true, "action_contract_kept_in_markdown"],
      ["expect-action", true, "action_contract_kept_in_markdown"],
    ]);

    const unsafe = await run(post, ["--expect-action", "/order"]);
    assert.equal(unsafe.code, EXIT_CODES.blocked);
    assert.deepEqual(results(unsafe.report), { "expect-action /order": [false, "action_unsupported_method"] });
    assert.equal(finding(await run("", []).then(r => r.report), "markdown_omits_forms"), undefined);
  });

  test("a contract that changes on the way to Markdown is blocked", () => {
    const html = page({
      body: `<form action="/quote" toolname="get_quote"><input name="seats" required><select name="plan"><option value="a">A</option><option value="unknown">Unknown</option></select>
<input type="checkbox" name="t" value="1"><input type="checkbox" name="t" value="2"><button>Quote</button></form>`,
    });
    const analysis = analyzeHtml({ originalHtml: html, transformedHtml: compactOf(html), baseUrl: TARGET, assertions: { expectAction: ["/quote"] } });
    const markdown = markdownOf(html);
    const run = (from, to) => {
      assert.ok(markdown.includes(from), from);
      return compareMarkdownActions({ analysis, markdown: markdown.replace(from, to) });
    };
    assert.deepEqual(run("## Actions", "## Actions"), {
      omittedForms: 0,
      assertions: [{ kind: "expect-action", target: "/quote", ok: true, reason: "action_contract_kept_in_markdown" }],
    });
    for (const [from, to, reason] of [
      ["## Actions", "## Other", "markdown_action_missing"],
      ["Endpoint: `GET https://kestrel.example/quote`", "Endpoint: `GET https://kestrel.example/other`", "markdown_endpoint_changed"],
      ["Endpoint: `GET", "Endpoint: `POST", "markdown_method_changed"],
      ["| `plan` |", "| `plans` |", "markdown_field_dropped"],
      ["`unknown`: Unknown", "`other`: Unknown", "markdown_values_changed"],
      ["| text | yes |", "| text | no |", "markdown_required_changed"],
      ["checkbox, repeated", "checkbox", "markdown_repeated_changed"],
      ["(`get_quote`)", "", "markdown_toolname_changed"],
    ]) {
      const { omittedForms, omissions, assertions } = run(from, to);
      assert.deepEqual([omittedForms, assertions[0].ok, assertions[0].reason], [1, false, reason]);
      assert.deepEqual(omissions, { unsafe: 0, limit: 0, damaged: 1 });
    }
  });

  test("a query template or a repeated control that changes on the way to Markdown is blocked", () => {
    const body = `<form action="/quote"><input name="seats" required><input name="who" required><input name="who" required><input name="who" required>
<input type="hidden" name="src" value="web"><input type="hidden" name="src" value="web"><input type="hidden" name="src" value="web"><button>Quote</button></form>`;
    const html = page({ body });
    const run = markdown => {
      const analysis = analyzeHtml({ originalHtml: html, transformedHtml: compactOf(html), baseUrl: TARGET, assertions: { expectAction: ["/quote"] } });
      return compareMarkdownActions({ analysis, markdown }).assertions[0];
    };
    const markdown = markdownOf(html);
    const template = "Query template: `GET https://kestrel.example/quote?seats={seats}&src=web&src=web&src=web{&who*}`";
    assert.ok(markdown.includes(template), markdown);
    assert.deepEqual([run(markdown).ok, run(markdown).reason], [true, "action_contract_kept_in_markdown"]);
    for (const [from, to, reason] of [
      [`${template}\n`, "", "markdown_template_changed"],
      ["template: `GET", "template: `POST", "markdown_template_changed"],
      ["template: `GET https://kestrel.example", "template: `GET https://other.example", "markdown_template_changed"],
      ["?seats={seats}&", "?", "markdown_template_changed"],
      ["&src=web&src=web&src=web", "&src=web&src=web", "markdown_template_changed"],
      ["&src=web{", "&src=evil{", "markdown_template_changed"],
      ["repeated 3 times", "repeated 2 times", "markdown_repeated_changed"],
      ["`web`, `web`, `web`", "`web`, `web`", "markdown_values_changed"],
    ]) {
      assert.ok(markdown.includes(from), from);
      const { ok, reason: actual } = run(markdown.replace(from, to));
      assert.deepEqual([ok, actual], [false, reason], from);
    }
  });

  test("a form that CSS hides is in neither the served Markdown nor the note about omitted forms", async () => {
    for (const [css, attrs, reason, isVisible] of [
      [".hide{display:none}", 'class="hide"', "action_form_hidden", false],
      ["", 'style="display: /* c */ none"', "action_form_hidden", false],
      ["@media (max-width:600px){.hide{display:none}}", 'class="hide"', "action_form_visibility_unclear", true],
    ]) {
      const html = page({ head: `<style>${css}</style>`, body: FORM.replace("<form", `<form ${attrs}`) });
      const preview = await runFile(html, ["--preview"]);
      assert.match(preview.out, /^# Pricing$/m);
      assert.doesNotMatch(preview.out, /## Actions|\/quote/, "the served page itself");
      const { code, report } = await runFile(html, ["--json", "--expect-action", "/quote"]);
      assert.deepEqual([code, report.decision.format, report.assertions[0].reason], [EXIT_CODES.blocked, "markdown", reason]);
      assert.equal(Boolean(finding(report, "markdown_omits_forms")), isVisible, css);
      const served = inspectMarkdown(compactOf(html), { url: TARGET, originalHtml: html });
      assert.equal(report.decision.bytesAfter, bytes(served.markdown), "what is served is what is checked");
      assert.doesNotMatch(served.markdown, /## Actions|kestrel\.example\/quote/);
    }
  });

  test("forms that native submission would refuse are never offered", async () => {
    for (const [body, reason] of [
      [FORM.replace('<button type="submit">Quote</button>', '<input type="submit ">'), "action_missing_native_submit"],
      [FORM.replace('<button type="submit">Quote</button>', "<datalist><button>Quote</button></datalist>"), "action_missing_native_submit"],
      [FORM.replace("<button", '<input type="checkbox" name="ok" required hidden><button'), "action_required_field_hidden"],
      [FORM.replace("<button", '<select name="p" required><option disabled>None</option></select><button'), "action_required_field_unsatisfiable"],
      [FORM.replace("<button", '<button type="bogus" formaction="/other">x</button><button'), "action_unsupported_submitter_override"],
      [FORM.replace("<button", '<input type="checkbox" name="t" value="1" required><input type="checkbox" name="t" value="2"><button'), "action_ambiguous_required"],
    ]) {
      const { code, report } = await runFile(page({ body }), ["--json", "--expect-action", "/quote"]);
      assert.deepEqual([code, report.decision.format, report.assertions[0].reason], [EXIT_CODES.blocked, "markdown", reason]);
      assert.doesNotMatch(inspectMarkdown(compactOf(page({ body })), { url: TARGET, originalHtml: page({ body }) }).markdown, /## Actions/);
    }
  });

  test("the note about omitted forms names every cause", async () => {
    const many = FORM.repeat(33) + FORM.replace('"get"', '"post"');
    const { report } = await runFile(page({ body: many }));
    assert.match(finding(report, "markdown_omits_forms").message,
      /^Markdown leaves out 2 visible forms that a reader can't safely submit with GET and no JavaScript \(1\) or that went over a limit of core's form reader \(1\), so /);
    const html = page({ body: FORM });
    const analysis = analyzeHtml({ originalHtml: html, transformedHtml: compactOf(html), baseUrl: TARGET });
    assert.deepEqual(compareMarkdownActions({ analysis, markdown: "# Nothing" }), { omittedForms: 1, omissions: { unsafe: 0, limit: 0, damaged: 1 }, assertions: [] });
  });

  test("a verified equivalent link still satisfies a tool", async () => {
    const args = ["--json", "--expect-link", "/docs/cancel_(eu)", "--expect-tool", "cancel", "--verified-equivalent", "cancel"];
    const { code, report } = await runFile(PAGE, args);
    assert.equal(code, EXIT_CODES.pass);
    assert.deepEqual(report.assertions.map(a => a.reason), ["markdown_link_found", "verified_plain_html_equivalent"]);
  });

  test("Markdown syntax is read back as the text it shows", () => {
    const html = `<!doctype html><title>Notes *v2*</title><main><h2>1. Setup #</h2>
<p>- dash<br># hash<br>1. one<br>&gt; quote<br>---<br>| pipe</p>
<p>a_b, _x_, ~~no~~, *lit*, [1], [z](/fake) C:\\dir \`tick\` &amp;amp; &lt;b&gt; https://ex.example/a_b</p>
<table><tr><th>A|b</th><th>B</th></tr><tr><td><em>one</em></td><td><code>x|y</code></td></tr></table>
<blockquote><p>quoted</p><pre><code class="language-js">- a > b
> [c](/code)
\`\`\`
**raw** \\*</code></pre></blockquote>
<ol start="4"><li>four<ul><li><del>five</del></li></ul></li></ol><p><img src="/pic.png" alt="Chart [1]"> <a href="/real"><img src="/icon.png" alt="Icon"></a></p>
<p><code>\`a\`</code> then <code>b*c*</code>. ${"Plain words to fill the page. ".repeat(4)}</p></main>`;
    const markdown = inspectMarkdown(html, { url: TARGET }).markdown;
    const read = assertions => analyzeMarkdownAssertions({ markdown, assertions, baseUrl: TARGET });
    const shown = [
      "Notes *v2* 1. Setup # - dash # hash 1. one > quote --- | pipe a_b, _x_, ~~no~~, *lit*, [1], [z](/fake) C:\\dir `tick` &amp; <b> https://ex.example/a_b",
      "A|b B", "one x|y", "quoted - a > b > [c](/code) ``` **raw** \\*", "four five Chart [1] Icon `a` then b*c*. Plain words",
    ];
    for (const r of read({ expectText: shown })) assert.ok(r.ok, `${r.target}\n${markdown}`);
    assert.ok(read({ forbidText: ["Source:", "kestrel.example", "/pic.png", "/real", "language", "js -"] }).every(r => r.ok));
    assert.deepEqual(
      read({ expectLink: ["/real", "/fake", "/code", "/pic.png", "/icon.png", "#top", "javascript:void(0)"] }).map(r => r.ok),
      [true, false, false, false, false, false, false],
    );
  });

  test("only the provenance lines are dropped, not page text that looks like them", () => {
    const body = "Canonical: https://other.example/x\n\nBilling terms apply to every plan.\n";
    const read = (markdown, assertions) => analyzeMarkdownAssertions({ markdown, assertions, baseUrl: TARGET })[0];
    for (const head of [`Source: ${TARGET}\n\n# Pricing\n\n`, `# Pricing\n\nSource: ${TARGET}\n\n`]) {
      assert.equal(read(head + body, { expectCanonical: ["https://other.example/x"] }).reason, "no_canonical");
      assert.equal(read(head + body, { expectText: ["Canonical: https://other.example/x Billing"] }).ok, true);
    }
    assert.equal(read(`Source: ${TARGET}?a\nCanonical: ${TARGET}\n\n${body}`, { expectCanonical: ["/pricing"] }).ok, true);
  });
});

describe("--markdown: fallback to compact HTML", () => {
  const LONG = `${SITE}/${"plans/".repeat(120)}`;
  const cases = [
    ["conversion refused", TOO_DEEP, TARGET, "too_deep"],
    ["ambiguous price superscript", page({ body: "<p>Starter costs $19<sup>99</sup> per month.</p>" }), TARGET, "ambiguous_price_superscript"],
    ["Markdown not smaller", page({ canonical: "" }), LONG, "not_smaller"], // the Source line outweighs the tags
  ];
  for (const [name, html, url, reason] of cases) {
    test(`${name} -> review (exit 2), ${reason}`, async () => {
      const { code, report, out } = await runFile(html, ["--json", "--expect-text", "The team plan"], { url });
      assert.equal(code, EXIT_CODES.review);
      assert.equal(report.decision.format, "html");
      const { bytesBefore, bytesAfter, bytesSaved, percentSaved } = report.decision;
      assert.equal(bytesAfter, bytes(compactOf(html)));
      assert.ok(bytesAfter < bytesBefore);
      assert.deepEqual(report.markdown, {
        requested: true, served: false, fallbackReason: reason,
        htmlBytesAfter: bytesAfter, htmlBytesSaved: bytesSaved, htmlPercentSaved: percentSaved,
        bytesAfter: null, bytesSaved: null, percentSaved: null,
      });
      assert.deepEqual(finding(report, "markdown_fallback_to_html"), {
        code: "markdown_fallback_to_html", severity: "review", message: `Markdown conversion fell back to compact HTML (${reason}).`,
      });
      assert.equal(report.assertions[0].reason, "found_in_visible_text");
      assert.equal(report.optimizedHeaders["content-type"], "text/html; charset=utf-8");
      assert.equal(report.optimizedHeaders.vary, "accept, user-agent");
      assert.match(report.nextAction, /confirm compact HTML is enough where Markdown was expected/);
      assertPrivate(out);
    });
  }

  test("human output and --preview show the compact HTML", async () => {
    const { code, out, err } = await runFile(TOO_DEEP, ["--preview"]);
    assert.equal(code, EXIT_CODES.review);
    assert.equal(out, compactOf(TOO_DEEP));
    assert.match(err, /^Rewrite$/m);
    assert.match(err, /^ {2}Format +text\/html \(Markdown fallback\)$/m);
    assert.match(err, /^ {2}HTML bytes /m);
    assert.doesNotMatch(err, /Markdown bytes|Compact HTML /);
    assert.match(flat(err), /Needs review - Markdown conversion fell back to compact HTML \(too deep\)\. Next Inspect with --preview-out page\.html\. Confirm/);
    assertPrivate(err);
  });

  test("a failed assertion still blocks", async () => {
    const { code } = await runFile(TOO_DEEP, ["--json", "--expect-text", "not on the page"]);
    assert.equal(code, EXIT_CODES.blocked);
  });
});

describe("--markdown: preview", () => {
  test("--preview prints the exact Markdown on stdout and the summary on stderr", async () => {
    const { code, out, err } = await runFile(PAGE, ["--preview"]);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal(out, markdownOf(PAGE));
    assert.ok(!out.includes(BANNER));
    assert.match(err, /^marque check: PASS/);
    assertPrivate(err);
  });

  test("--preview-out writes Markdown and overwrites only with --force", async () => {
    const target = join(dir, "out.md");
    const first = await runFile(PAGE, ["--json", "--preview-out", target]);
    assert.equal(first.code, EXIT_CODES.pass);
    assert.equal(await readFile(target, "utf8"), markdownOf(PAGE));

    const other = page({ body: "<p>Second version</p>" });
    const refused = await runFile(other, ["--json", "--preview-out", target]);
    assert.equal(refused.code, EXIT_CODES.error);
    assert.equal(refused.report.error.code, "preview_out_exists");
    assert.equal(refused.report.markdown.served, false);
    assert.equal(await readFile(target, "utf8"), markdownOf(PAGE));

    assert.equal((await runFile(other, ["--json", "--preview-out", target, "--force"])).code, EXIT_CODES.pass);
    assert.equal(await readFile(target, "utf8"), markdownOf(other));
  });
});

describe("--markdown: bypass and errors", () => {
  const withHeaders = extra => ({ ...PUBLIC, ...extra });
  const cases = [
    ["Set-Cookie", PAGE, withHeaders({ "set-cookie": "session=secret-ref" }), [], "response_set_cookie"],
    ["private", PAGE, withHeaders({ "cache-control": "private, max-age=60" }), [], "cache_control_forbidden"],
    ["no-store", PAGE, withHeaders({ "cache-control": "no-store" }), [], "cache_control_forbidden"],
    ["Markdown origin", PAGE, withHeaders({ "content-type": "text/markdown; charset=utf-8" }), [], "not_html"],
    ["browser User-Agent", PAGE, PUBLIC, ["--user-agent", BROWSER_UA], "not_reader"],
    ["shell", F.EMPTY_MOUNT_HTML, PUBLIC, [], "html_shell"],
    ["malformed HTML", `${PAGE}<!-- never closed`, PUBLIC, [], "malformed_html"],
  ];
  async function assertBypass(run, reason) {
    const target = join(dir, `bypass-${++fileN}.md`);
    const json = await run(["--json", "--preview-out", target, "--expect-text", "The team plan"]);
    assert.equal(json.code, EXIT_CODES.bypass);
    assert.equal(json.report.decision.reason, reason);
    assert.equal(json.report.decision.format, null);
    assert.deepEqual(json.report.markdown, {
      requested: true, served: false, fallbackReason: reason, htmlBytesAfter: null, htmlBytesSaved: null, htmlPercentSaved: null,
      bytesAfter: null, bytesSaved: null, percentSaved: null,
    });
    assert.equal(json.report.optimizedHeaders, null);
    assert.equal(json.report.assertions[0].ok, null);
    assert.equal(await exists(target), false);
    assertPrivate(json.out);
    const human = await run(["--preview"]);
    assert.equal(human.code, EXIT_CODES.bypass);
    assert.equal(human.out, "");
    assert.doesNotMatch(human.err, /^ {2}(?:Format|Markdown bytes|Compact HTML) /m);
    assertPrivate(human.err);
  }
  for (const [name, html, headers, args, reason] of cases) {
    test(`${name} -> bypass (exit 3), no preview`, () => assertBypass(extra => runUrl(html, [...args, ...extra], headers), reason));
  }
  test("a file without --public -> bypass (exit 3), no preview", () =>
    assertBypass(extra => runFile(PAGE, extra, { isPublic: false }), "cache_control_not_public"));

  test("a network error reports no format", async () => {
    const { code, report } = await capture(runCheck, ["check", TARGET, "--markdown", "--json"], async () => {
      throw new Error(`boom ${TARGET}`);
    });
    assert.equal(code, EXIT_CODES.error);
    assert.equal(report.decision, null);
    assert.equal(report.markdown.served, false);
    assert.equal(report.markdown.fallbackReason, "network_error");
  });

  test("usage errors", async () => {
    for (const args of [["--markdown=true"], ["--markdown="], ["--markdown", "--preview", "--json"]]) {
      const { code } = await capture(runCheck, ["check", TARGET, ...args], () => assert.fail("no request"));
      assert.equal(code, EXIT_CODES.usage, args.join(" "));
    }
  });
});

describe("--markdown: privacy and compatibility", () => {
  test("control characters and URLs on the page never reach either report", async () => {
    const html = page({ body: `<p>See https://private.example/token \u009b31m and &#27;[31mred.</p><form action="https://api.example/q?k=1"><button>Go</button></form>` });
    for (const args of [["--json"], ["--verbose"], []]) {
      const { report, out } = await runUrl(html, args);
      if (report) assert.equal(report.decision.format, "markdown");
      assertPrivate(out);
      assert.ok(!out.includes("private.example") && !out.includes("api.example"));
    }
  });

  test("without --markdown nothing changes", async () => {
    const run = args => capture(runCheck, ["check", TARGET, ...args], async () => new Response(PAGE, { headers: PUBLIC }));
    const { report } = await run(["--json"]);
    assert.ok(!("markdown" in report) && !("format" in report.decision));
    assert.deepEqual(report.optimizedHeaders, {
      "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store", vary: "user-agent",
    });
    assert.equal((await run(["--preview"])).out, compactOf(PAGE));
    const human = (await run(["--verbose"])).out;
    assert.doesNotMatch(human, /markdown|^ {2}Format/im);
  });

  test("the fallback joins other review guidance, and its reason is sanitized", async () => {
    const { report } = await runFile(page({ wrap: 140, head: '<style>.old{display:none}</style><script src="/assets/tools.js"></script>', body: '<p class="old">Was $9</p>' }));
    const codes = report.findings.filter(f => f.severity === "review").map(f => f.code);
    assert.deepEqual(codes, ["js_action_registration_hint", "css_hidden_content_revealed", "markdown_fallback_to_html"]);
    assert.match(report.nextAction, /--verified-equivalent <name>; .*--forbid-text.*; confirm compact HTML is enough/);
    assert.ok(!report.nextAction.includes("other review findings") && !report.nextAction.endsWith("…"));
    const out = formatHuman({ ...report, markdown: { ...report.markdown, fallbackReason: "\u001b[31mbad <b> https://x.example" } });
    assert.doesNotMatch(out, ANSI_OR_CONTROL);
    assert.doesNotMatch(out, /https?:|<b>/);
  });

  test("check() returns the output it served", async () => {
    const plan = {
      mode: "url", url: new URL(TARGET), headers: [], simulated: false, userAgent: "Claude-User/1.0", timeoutMs: 1000, maxBytes: 1 << 20, markdown: true,
      assertions: { expectText: [], forbidText: [], expectLink: [], expectCanonical: [], expectForm: [], expectTool: [], verifiedEquivalents: [] },
    };
    const { transformedOutput } = await check(plan, { fetch: async () => new Response(PAGE, { headers: PUBLIC }) });
    assert.equal(transformedOutput, markdownOf(PAGE));
  });
});

test("extractSafeHeaders normalizes text/markdown like text/html", () => {
  const type = value => extractSafeHeaders(new Headers([["content-type", value]]))["content-type"];
  for (const [value, expected] of [
    ["text/markdown", "text/markdown"],
    ["text/markdown; charset=utf-8", "text/markdown; charset=utf-8"],
    ['Text/Markdown ; variant=secret; Charset="UTF8"', "text/markdown; charset=utf-8"],
    ["text/markdown; charset=iso-8859-1", "text/markdown; charset=unsupported"],
    ["text/markdown; charset=secret", "text/markdown; charset=unsupported"],
    ["text/markdown-secret", "other"],
    ["text/html; charset=utf-8", "text/html; charset=utf-8"],
  ]) assert.equal(type(value), expected, value);
});

describe("marque measure dispatcher", () => {
  test("help names the command, its options and its guide", () => {
    assert.match(HELP, /^ {2}marque measure <url> \[--rounds N\] \[--json\] .*3 requests\/round; see cli\/MEASURE\.md/m);
    assert.match(HELP, /^ {2}--markdown /m);
  });

  test("measure.mjs is loaded only for `measure`, with the remaining arguments and its exit code", async () => {
    // A copy of the CLI with a stand-in measure.mjs, so no request is ever sent.
    const copy = join(dir, "dispatch");
    await mkdir(join(copy, "cli"), { recursive: true });
    await mkdir(join(copy, "core"));
    await writeFile(join(copy, "package.json"), '{"type":"module"}');
    for (const f of ["check", "analyze", "format", "headers", "transport"]) await copyFile(join(ROOT, `cli/${f}.mjs`), join(copy, `cli/${f}.mjs`));
    for (const f of ["index", "reader", "agents", "policy", "optimize", "html", "responsive", "actions", "markdown", "negotiation"]) {
      await copyFile(join(ROOT, `core/${f}.mjs`), join(copy, `core/${f}.mjs`));
    }
    const html = join(copy, "page.html");
    await writeFile(html, PAGE);
    const cli = (...args) => spawnSync(process.execPath, [join(copy, "cli/check.mjs"), ...args], { encoding: "utf8", timeout: 20_000 });

    // Absent: every other command works.
    assert.equal(cli("--help").status, 0);
    assert.equal(cli("check", "--file", html, "--public", "--url", TARGET, "--markdown").status, 0);
    assert.equal(cli("measure", TARGET).status, EXIT_CODES.error);

    await writeFile(
      join(copy, "cli/measure.mjs"),
      `console.log("LOADED"); export async function runMeasure(argv, io) { console.log(JSON.stringify([argv, typeof io])); return 4; }`,
    );
    assert.ok(!cli("--help").stdout.includes("LOADED"));
    assert.ok(!cli("check", "--file", html, "--public").stdout.includes("LOADED"));
    const measured = cli("measure", TARGET, "--rounds", "2", "--json");
    assert.equal(measured.status, 4);
    assert.equal(measured.stdout, `LOADED\n${JSON.stringify([[TARGET, "--rounds", "2", "--json"], "object"])}\n`);
  });

  test("the real command gets the given io", async () => {
    const help = await capture(runCli, ["measure", "--help"]);
    assert.equal(help.code, 0);
    assert.match(help.out, /marque measure/);
    const usage = await capture(runCli, ["measure"]);
    assert.equal(usage.code, EXIT_CODES.usage);
    assert.equal(usage.out, "");
  });
});
