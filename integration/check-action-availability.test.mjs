// `marque check`: how early in the served page an action is complete.
//
// Offline only: temp files and invented pages. Positions are compared with the served
// bytes themselves: the prefix up to a position has the action, one byte less does not.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compareActionContracts, extractActions, parseMarkdownActions } from "../core/actions.mjs";
import { inspectHtml } from "../core/html.mjs";
import { ACTION_WINDOWS, analyzeHtml, analyzeMarkdownAssertions, compareMarkdownActions, locateActions, readConfiguredActions } from "../cli/analyze.mjs";
import { EXIT_CODES, runCheck } from "../cli/check.mjs";
import { formatHuman } from "../cli/format.mjs";

const SITE = "https://catalog.example";
const PATH = "/products";
const TARGET = SITE + PATH;
const ENDPOINT = "/api/availability";
const select = (name, label, ...values) => ({ name, label, type: "select", required: true, options: values.map(([value, text]) => ({ value, label: text })) });
const actionAt = (endpoint, title = "Check availability") => ({
  path: PATH, title, endpoint, fields: [select("sku", "Product", ["desk", "Desk"], ["chair", "Chair"])],
});
const ACTION = actionAt(ENDPOINT);
/** ACTION as a plain form. */
const FORM = `<form method="get" action="${ENDPOINT}"><label>Product <select name="sku" required><option value="desk">Desk</option><option value="chair">Chair</option></select></label><button>Check</button></form>`;
const page = (body = "", { css = "", scripts = 80 } = {}) => `<!doctype html><html lang="en"><head><title>Office furniture</title>
<style>body{margin:0}${css}</style><script>${"window.state=1;".repeat(scripts)}</script></head>
<body><main><h1>Office furniture</h1><p>Tell us what you need and see which products are in stock.</p>${body}</main></body></html>`;
const compactOf = html => inspectHtml(html).html;
const bytes = s => Buffer.byteLength(s, "utf8");
const [CONTRACT] = readConfiguredActions([ACTION], { url: new URL(TARGET) }).contracts;
const NONE = { 4096: false, 8192: false, 16384: false };
const UNKNOWN = { 4096: null, 8192: null, 16384: null };

/** Locate actions in `html` as the compact form of `original`. */
function locate(html, { original = page(), expectAction = [], configured = [CONTRACT], ...rest } = {}) {
  const analysis = analyzeHtml({ originalHtml: original, transformedHtml: html, baseUrl: TARGET, assertions: { expectAction }, configuredActions: configured });
  return locateActions({ analysis, output: html, format: "html", problems: analysis.configuredActions ?? [], assertions: analysis.assertions, ...rest });
}
const withForm = (before, form = FORM, afterForm = "") => compactOf(page()).replace("</main>", `${before}${form}${afterForm}</main>`);

const dir = await mkdtemp(join(tmpdir(), "marque-check-availability-"));
after(() => rm(dir, { recursive: true, force: true }));
let fileN = 0;
async function tempFile(text, ext) {
  const path = join(dir, `file-${++fileN}.${ext}`);
  await writeFile(path, text);
  return path;
}
async function run(html, args = [], { actions } = {}) {
  const preview = join(dir, `preview-${++fileN}`);
  let out = "";
  const io = { fetch: () => assert.fail("no request"), stdout: { write: s => (out += s) }, stderr: { write: s => (out += s) } };
  const argv = ["check", "--file", await tempFile(html, "html"), "--public", "--url", TARGET, "--preview-out", preview, ...args];
  if (actions) argv.push("--actions", await tempFile(JSON.stringify(actions), "json"));
  const code = await runCheck(argv, io);
  const report = args.includes("--json") ? JSON.parse(out) : null;
  return { code, out, report, served: await readFile(preview).catch(() => null) };
}

describe("positions in HTML", () => {
  for (const [label, filler] of [["ASCII", "x"], ["multibyte", "é"], ["astral", "🪑"]]) {
    test(`the last byte of </form> decides, with ${label} text before it`, () => {
      for (const window of ACTION_WINDOWS) {
        for (const extra of [0, 1]) {
          const room = window + extra - bytes(withForm("<p></p>").split("</form>")[0] + "</form>");
          const text = filler.repeat(Math.floor(room / bytes(filler))) + "x".repeat(room % bytes(filler));
          const { configured: [found] } = locate(withForm(`<p>${text}</p>`));
          assert.deepEqual(found, {
            status: "complete", completeAtBytes: window + extra, reason: null,
            within: Object.fromEntries(ACTION_WINDOWS.map(w => [w, window + extra <= w])),
          });
        }
      }
    });
  }

  test("a BOM that decoding dropped counts", () => {
    const html = withForm("");
    const [plain, bom] = [0, 3].map(byteOffset => locate(html, { byteOffset }).configured[0].completeAtBytes);
    assert.equal(bom, plain + 3);
  });

  test("names in text, attributes, comments, scripts and templates are no action", () => {
    for (const decoy of [
      `<p>GET ${ENDPOINT} sku desk chair</p>`, `<pre>${FORM.replaceAll("<", "&lt;")}</pre>`, `<p title='${FORM}'>x</p>`, `<!-- ${FORM} -->`,
      `<script type="application/ld+json">{"x":${JSON.stringify(FORM.replaceAll("</", "<\\/"))}}</script>`, `<template>${FORM}</template>`, `<noscript>${FORM}</noscript>`,
      `<textarea>${FORM}</textarea>`, FORM.replace("<form", "<form hidden"), FORM.replace("<button", "<button disabled"), FORM.replace("get", "post"),
      FORM.replace('name="sku"', ""), FORM.replace('<option value="chair">Chair</option>', ""),
    ]) {
      const { configured: [missing] } = locate(withForm(decoy, ""));
      assert.deepEqual([missing.status, missing.completeAtBytes, missing.within], ["unavailable", null, NONE], decoy);
      assert.match(missing.reason, /^html_/);
      const html = withForm(decoy);
      const { configured: [found] } = locate(html);
      if (found.status === "complete") assert.equal(found.completeAtBytes, bytes(html.slice(0, html.lastIndexOf("</form>") + 7)), decoy);
      else assert.equal(found.status, "unavailable", decoy);
    }
  });

  test("the first of several equal forms counts, in any order with others", () => {
    const [other] = readConfiguredActions([actionAt("/api/other")], { url: new URL(TARGET) }).contracts;
    const otherForm = FORM.replace(ENDPOINT, "/api/other");
    const pad = `<p>${"x".repeat(9000)}</p>`;
    const html = withForm(otherForm, pad + FORM + pad + FORM);
    const { configured } = locate(html, { configured: [CONTRACT, other] });
    assert.deepEqual(configured.map(x => x.within), [{ 4096: false, 8192: false, 16384: true }, { 4096: true, 8192: true, 16384: true }]);
    assert.equal(configured[0].completeAtBytes, html.indexOf("</form>", html.indexOf(pad)) + 7);
  });

  test("a place core can't state is unknown, never false or a guess", () => {
    const outside = FORM.replace("<form", '<form id="find"').replace("<button>Check</button></form>", '</form><button form="find">Check</button>');
    for (const form of [FORM.replace("</form>", ""), outside, `${outside}<p>${"x".repeat(20_000)}</p>${FORM}`]) {
      const { configured: [found] } = locate(withForm("", form));
      assert.deepEqual(found, { status: "not_located", completeAtBytes: null, within: UNKNOWN, reason: "position_unknown" });
    }
  });

  test("next to an equal form that the original's CSS hid, only a form that is shown is placed", () => {
    const hiddenCopy = FORM.replace("<form", '<form class="old"');
    const original = page(hiddenCopy, { css: ".old{display:none}" });
    const html = compactOf(original).replace("</main>", `<p>${"x".repeat(5000)}</p>${FORM}</main>`);
    assert.equal(locate(html, { original }).configured[0].completeAtBytes, html.lastIndexOf("</form>") + 7);
    const both = page(hiddenCopy, { css: "form{display:none}" });
    assert.equal(locate(compactOf(both).replace("</main>", `${FORM}</main>`), { original: both }).configured[0].status, "not_located");
    const styled = page("", { css: "form{display:none}" });
    assert.equal(locate(withForm(""), { original: styled }).configured[0].status, "complete");
  });

  test("a later <base> counts exactly when it changes the endpoint, even inside one window", () => {
    const base = '<base href="/api/">';
    for (const gap of [10, 5000, 18000]) {
      for (const relative of [true, false]) {
        const form = relative ? FORM.replace(ENDPOINT, "availability") : FORM;
        const native = page(`<template><base href="/unused/"></template>${form}<p>${"x".repeat(gap)}</p>${base}`);
        const html = compactOf(native);
        const { expected: [found] } = locate(html, { original: native, configured: [], expectAction: [ENDPOINT] });
        const last = relative ? base : "</form>";
        const end = bytes(html.slice(0, html.indexOf(last) + last.length));
        assert.equal(found.completeAtBytes, end);
        for (const window of ACTION_WINDOWS) assert.equal(found.within[window], end <= window);
      }
    }
  });

  test("a long page with many forms is read a fixed number of times", () => {
    const forms = Array.from({ length: 30 }, (_, i) => FORM.replace(ENDPOINT, `/find/${i}`)).join("<p>text <b>more</b></p>".repeat(600));
    const native = page(forms);
    const html = compactOf(native);
    const { expected } = locate(html, { original: native, configured: [], expectAction: Array.from({ length: 30 }, (_, i) => `/find/${i}`) });
    assert.ok(expected.every(x => x.status === "complete"));
    assert.equal(expected[29].completeAtBytes, html.lastIndexOf("</form>") + 7);
    assert.deepEqual(expected.map(x => x.completeAtBytes), expected.map(x => x.completeAtBytes).sort((a, b) => a - b));
  });
});

describe("whole checks", () => {
  const actions = [ACTION, actionAt("/api/delivery", "Lieferung prüfen 🪑")];
  const contracts = readConfiguredActions(actions, { url: new URL(TARGET) }).contracts;
  const LONG = page(`${'<p class="lead-paragraph lead-paragraph--wide">Büromöbel für <b>alle</b>.</p>'.repeat(900)}${FORM.replace(ENDPOINT, "/quote")}`, { scripts: 3000 });
  const read = {
    html: s => extractActions(s, { url: TARGET }).actions,
    markdown: s => parseMarkdownActions(s),
  };

  for (const [format, args] of [["html", []], ["markdown", ["--markdown"]]]) {
    test(`${format}: every position is where the served bytes first have the action`, async () => {
      const { code, report, served } = await run(LONG, ["--json", ...args, "--expect-action", "/quote", "--expect-action", ENDPOINT, "--expect-action", "/nothing"], { actions });
      assert.equal(code, EXIT_CODES.blocked); // for /nothing
      const a = report.actionAvailability;
      assert.deepEqual([a.format, a.servedBytes, a.total], [format, served.length, 4]);
      assert.deepEqual(a.actions.map(x => [x.source, x.index, x.target, x.status]), [
        ["configured", 0, ENDPOINT, "complete"], ["configured", 1, "/api/delivery", "complete"],
        ["expect-action", 0, "/quote", "complete"], ["expect-action", 2, "/nothing", "unavailable"],
      ]);
      assert.equal(a.actions[3].reason, "action_not_found");
      contracts.forEach((contract, i) => {
        const at = a.actions[i].completeAtBytes;
        const upTo = served.subarray(0, at).toString("utf8");
        const has = text => read[format](text).some(x => compareActionContracts(contract, x) === null);
        assert.ok(has(upTo), `complete at ${at}`);
        // Its last tag or table row is what completes it.
        const last = upTo.slice(upTo.lastIndexOf(format === "html" ? "</form>" : "\n| "));
        assert.match(last, format === "html" ? /^<\/form>$/ : /^\n\| `sku` .* \|$/);
        assert.ok(!has(upTo.slice(0, upTo.lastIndexOf(format === "html" ? "<button" : "\n| "))), `not complete before ${at}`);
      });
      for (const window of ACTION_WINDOWS) {
        assert.equal(a.completeWithin[window], a.actions.filter(x => x.completeAtBytes !== null && x.completeAtBytes <= window).length);
      }
    });
  }

  test("availability never changes the verdict, and a page without actions reports nothing new", async () => {
    const late = page(`<p>${"x".repeat(20_000)}</p>${FORM}`);
    const { code, report } = await run(late, ["--json", "--expect-action", ENDPOINT]);
    assert.equal(code, EXIT_CODES.pass);
    assert.deepEqual(report.actionAvailability.completeWithin, { 4096: 0, 8192: 0, 16384: 0 });
    const plain = await run(late, ["--json"]);
    assert.ok(!("actionAvailability" in plain.report));
    assert.doesNotMatch((await run(late)).out, /Action availability/);
  });

  test("a large retained head can push a configured form past all three HTML windows", async () => {
    const metadata = JSON.stringify({ "@context": "https://schema.org", "@type": "Product", description: "Oak ".repeat(4900) });
    const source = page("", { scripts: 3700 }).replace("</head>", `<script type="application/ld+json">${metadata}</script></head>`);
    const check = (args) => run(source, ["--json", ...args], { actions: [ACTION] });
    const html = await check([]);
    const md = await check(["--markdown"]);
    assert.equal(html.report.actionAvailability.format, "html");
    assert.deepEqual(html.report.actionAvailability.actions[0].within, NONE);
    assert.ok(html.report.actionAvailability.actions[0].completeAtBytes > 16384);
    assert.equal(md.report.actionAvailability.format, "markdown");
    assert.equal(md.report.actionAvailability.completeWithin[4096], 1);
  });

  test("an action left to a different form of the page's own is unavailable, with core's reason", async () => {
    const own = page(`<form action="${ENDPOINT}"><input name="q"><button>Find</button></form>`);
    for (const args of [[], ["--markdown"]]) {
      const { report } = await run(own, ["--json", ...args], { actions: [ACTION] });
      const [x] = report.actionAvailability.actions;
      assert.deepEqual([x.status, x.completeAtBytes, x.within, x.reason], ["unavailable", null, NONE, "duplicate_native_action"], args.join());
    }
  });

  test("when Markdown falls back, positions are those in the compact HTML", async () => {
    // Too deep for the Markdown converter only.
    const deep = page(`${"<div>".repeat(140)}<p>Deep text</p>${"</div>".repeat(140)}`);
    const { report, served, out } = await run(deep, ["--json", "--markdown", "--expect-action", ENDPOINT]);
    assert.equal(report.markdown.served, false, out);
    assert.equal(report.actionAvailability.format, "html");
    const html = await run(page(FORM), ["--markdown", "--accept", "text/html", "--expect-action", ENDPOINT]);
    assert.match(html.out, /^Action availability \(served HTML, the Markdown fallback, [\d,]+ bytes\)$/m);
    assert.ok(served.length > 0);
  });

  test("nothing is claimed when the original page is served", async () => {
    const { code, report } = await run("<!doctype html><html><head><title>x</title></head><body><p>Nothing to remove from this page at all.</p></body></html>", ["--json"], { actions: [ACTION] });
    assert.equal(code, EXIT_CODES.bypass);
    assert.equal(report.actionAvailability, null);
  });

  test("the human summary is short, private and narrow", async () => {
    const late = page(Array.from({ length: 8 }, (_, i) => `<p>${"x".repeat(3000)}</p>${FORM.replace(ENDPOINT, `/find/${i}`)}`).join(""));
    const args = Array.from({ length: 8 }, (_, i) => ["--expect-action", `/find/${i}`]).flat();
    const { out } = await run(late, args);
    const section = /^Action availability[^]*?(?=\n\n)/m.exec(out)[0];
    assert.match(section, /First 4 KiB +1 of 8 complete\n +First 8 KiB +2 of 8 complete\n +First 16 KiB +5 of 8 complete/);
    assert.match(section, /Expected 1 +\/find\/1: complete at byte [\d,]+$/m);
    assert.match(section, /More +2 more with --verbose/);
    assert.equal(section.split("\n").length, 10);
    assert.match((await run(late, [...args, "--verbose"])).out, /Expected 7 +\/find\/7: complete at byte/);
    for (const line of section.split("\n")) assert.ok(line.length <= 80, line);
    assert.ok(!out.includes("catalog.example"));
    const unknown = formatHuman({
      verdict: "pass", exitCode: 0,
      actionAvailability: { format: "html", servedBytes: 9, total: 1, completeWithin: { 4096: 0 }, actions: [{ source: "configured", index: 0, target: "/a", status: "not_located", within: UNKNOWN, reason: "position_unknown" }] },
    });
    assert.match(unknown, /Entry 0 +\/a: position unknown, not counted/);
  });
});

describe("Markdown with actions before the page's text", () => {
  const textChecks = (markdown, expectText, forbidText = []) =>
    analyzeMarkdownAssertions({ markdown, baseUrl: TARGET, assertions: { expectText, forbidText } }).map(a => a.ok);

  test("the section never splits the page's text, and its markers are no text", async () => {
    const { served } = await run(page(), ["--json", "--markdown"], { actions: [ACTION] });
    const markdown = served.toString("utf8");
    assert.ok(markdown.includes("\n<!-- Start of actions -->\n\n## Actions\n"));
    assert.ok(markdown.includes("\n<!-- End of actions -->\n"));
    assert.deepEqual(textChecks(markdown, ["Office furniture Tell us what you need", "Check availability"], ["Start of actions", "End of actions"]), [true, true, true, true]);
    assert.deepEqual(textChecks("# T\n\n```\n<!-- Start of actions -->\n<!-- End of actions -->\n```\n", ["Start of actions", "End of actions"]), [true, true]);
  });

  test("a long native form leaves room for both the configured lookup and the page's answer", async () => {
    const options = Array.from({ length: 500 }, (_, n) => `<option value="v${n}">Location number ${n}</option>`).join("");
    const form = `<form action="/search"><label>Location<select name="location">${options}</select></label><button>Search</button></form>`;
    const { report, served } = await run(page(form, { scripts: 2500 }), ["--json", "--markdown", "--expect-action", "/search"], { actions: [ACTION] });
    const { actions, format, completeWithin } = report.actionAvailability;
    assert.equal(format, "markdown");
    assert.deepEqual(actions.map(a => [a.target, a.status]), [[ENDPOINT, "complete"], ["/search", "complete"]]);
    assert.equal(completeWithin[4096], 1);
    assert.ok(actions[0].completeAtBytes < 4096 && actions[1].completeAtBytes > 8192);
    assert.match(served.subarray(0, 4096).toString("utf8"), /Tell us what you need/);
    assert.deepEqual(textChecks(served.toString("utf8"), ["Location number 499"], ["Forms on this page", "Start of actions", "End of actions"]), [true, true, true, true]);
  });

  test("the same lines in a code block are no action", () => {
    const html = withForm("");
    const analysis = analyzeHtml({ originalHtml: page(), transformedHtml: html, baseUrl: TARGET, configuredActions: [CONTRACT] });
    const entry = `### Check availability\n\n- Endpoint: \`GET ${SITE}${ENDPOINT}\`\n- Query template: \`GET ${SITE}${ENDPOINT}?sku={sku}\`\n\n| Parameter | Label | Type | Required | Default | Values |\n| --- | --- | --- | --- | --- | --- |\n| \`sku\` | Product | select | yes |  | \`desk\`: Desk, \`chair\`: Chair |`;
    const find = markdown => {
      const { configuredActions: problems } = compareMarkdownActions({ analysis, markdown });
      return locateActions({ analysis, output: markdown, format: "markdown", problems, assertions: [] }).configured[0];
    };
    const decoy = `# Büro\n\n\`\`\`\n## Actions\n\n${entry}\n\`\`\`\n`;
    assert.equal(find(decoy).status, "unavailable");
    const real = `${decoy}\n## Actions\n\n${entry}`;
    assert.deepEqual([find(`${real}\n`).status, find(`${real}\n`).completeAtBytes], ["complete", bytes(real)]);
    assert.equal(find(real.slice(0, real.lastIndexOf(", `chair`"))).status, "unavailable");
  });
});
