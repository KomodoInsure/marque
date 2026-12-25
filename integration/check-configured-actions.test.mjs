// `marque check`: forms that only work with script, and the site's own configured
// actions (--actions).
//
// Offline only: temp files, an injected fetch() and one loopback 127.0.0.1:0
// server. Pages are invented. Where a test needs a page core has added an action
// to, it writes the plain form itself, so what is tested is the check, not core.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectHtml } from "../core/html.mjs";
import { optimize, previewActions } from "../core/index.mjs";
import { inspectMarkdown } from "../core/markdown.mjs";
import { analyzeHtml, compareMarkdownActions, readConfiguredActions } from "../cli/analyze.mjs";
import { DEFAULT_TIMEOUT_MS, DEFAULT_USER_AGENT, EXIT_CODES, HELP, check, runCheck } from "../cli/check.mjs";
import { formatHuman } from "../cli/format.mjs";
import { TransportError, loadActionsFile } from "../cli/transport.mjs";

const SITE = "https://catalog.example";
const PATH = "/products";
const TARGET = SITE + PATH;
const ENDPOINT = "/api/availability";
const PUBLIC = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };
const ANSI_OR_CONTROL = /[\u001b\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

const select = (name, label, ...values) => ({ name, label, type: "select", required: true, options: values.map(([value, text]) => ({ value, label: text })) });
const ACTION = {
  path: PATH,
  title: "Check availability",
  endpoint: ENDPOINT,
  fields: [
    select("sku", "Product", ["desk", "Desk"], ["chair", "Chair"]),
    select("store", "Store", ["north", "North"], ["south", "South"]),
  ],
};
/** ACTION as a plain form. */
const ACTION_FORM = `<form method="get" action="${ENDPOINT}"><h3>Check availability</h3>
<label>Product <select name="sku" required><option value="desk">Desk</option><option value="chair">Chair</option></select></label>
<label>Store <select name="store" required><option value="north">North</option><option value="south">South</option></select></label><button type="submit">Check</button></form>`;

/** What a page builder leaves of a form that script takes over: no action, no method and no names. */
const scriptForm = ({ attrs = "", submit = "<button>Continue</button>" } = {}) => `<form aria-label="Check availability"${attrs}>
<label><input type="checkbox"> Desk</label><label><input type="checkbox"> Chair</label>
<select id="store"><option>North</option><option>South</option></select>${submit}</form>`;
const DISABLED = '<button type="submit" disabled>Continue</button>';

const page = (body = "", css = "") => `<!doctype html><html lang="en"><head><title>Office furniture</title>
<style>body{font:16px sans-serif}${css}</style><script src="/app.js"></script><script>${"window.state=1;".repeat(80)}</script></head>
<body><main class="page-layout page-layout--wide"><h1>Office furniture</h1><p class="lead-paragraph">Tell us what you need and see which products are in stock at <b>your</b> store.</p>${body}</main></body></html>`;
const compactOf = html => inspectHtml(html).html;
/** The page as core leaves it, with `form` added at its end. */
const compactWith = (html, form) => compactOf(html).replace("</main>", `${form}</main>`);
const FORM_ON_PAGE = page(ACTION_FORM);

const dir = await mkdtemp(join(tmpdir(), "marque-check-actions-"));
after(() => rm(dir, { recursive: true, force: true }));
let fileN = 0;
async function tempFile(text, ext = "json") {
  const path = join(dir, `file-${++fileN}.${ext}`);
  await writeFile(path, text);
  return path;
}
const actionsFile = config => tempFile(JSON.stringify(config));

async function run(argv, fetch = () => assert.fail("no request")) {
  let out = "";
  let err = "";
  const code = await runCheck(["check", ...argv], { fetch, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } });
  return { code, out, err, report: argv.includes("--json") ? JSON.parse(out) : null };
}
/** File mode with a labelled simulation of a public page. */
const runFile = async (html, args = ["--json"], url = TARGET) =>
  run(["--file", await tempFile(html, "html"), "--public", ...(url === null ? [] : ["--url", url]), ...args]);

const finding = (report, code) => report.findings.find(f => f.code === code);
const reasons = report => report.assertions.map(a => [a.ok, a.reason]);
const flat = text => text.replace(/\s+/g, " ");

function assertPrivate(text, secrets = []) {
  assert.doesNotMatch(text, /https?:\/\//i);
  assert.doesNotMatch(text, ANSI_OR_CONTROL);
  for (const secret of ["catalog.example", "<form", "<select", "## Actions", "see which products", dir, ...secrets]) {
    assert.ok(!text.includes(secret), `output leaks ${JSON.stringify(secret)}`);
  }
}
const assertNarrow = text => text.split("\n").forEach(line => assert.ok(line.length <= 80, `too wide: ${line}`));

describe("a form that only works with script", () => {
  for (const [label, form, issues, formReason, actionReason, spec] of [
    ["enabled submit", scriptForm(), ["missing_action", "missing_method", "unnamed_controls"], "form_missing_action", "action_missing_action", PATH],
    ["disabled submit", scriptForm({ submit: DISABLED }), ["missing_action", "missing_method", "unnamed_controls", "controls_disabled"], "form_controls_disabled", "action_missing_action", PATH],
    ["no submit", scriptForm({ submit: "" }), ["missing_action", "missing_method", "unnamed_controls", "missing_native_submit"], "form_missing_native_submit", "action_missing_action", PATH],
    ["an action, but no names", scriptForm({ attrs: ' action="/search"' }), ["missing_method", "unnamed_controls"], "form_unnamed_controls", "action_unnamed_controls", "/search"],
    ["an action and method, but empty names", scriptForm({ attrs: ' action="/search" method="get"' }).replaceAll("<input", '<input name=""'), ["unnamed_controls"], "form_unnamed_controls", "action_unnamed_controls", "/search"],
    ["blank action and method", scriptForm({ attrs: ' action=" " method=""' }), ["missing_action", "missing_method", "unnamed_controls"], "form_missing_action", "action_missing_action", PATH],
    ["a placeholder action", scriptForm({ attrs: ' action="#" method="get"' }), ["inert_action", "unnamed_controls"], "form_inert_action", "action_inert_action", PATH],
  ]) {
    test(label, async () => {
      const html = page(form);
      for (const extra of [[], ["--markdown"]]) {
        const { code, report, out } = await runFile(html, ["--json", ...extra]);
        assert.equal(code, EXIT_CODES.review);
        assert.deepEqual(report.actions.forms, [{ method: "GET", action: spec, toolname: null, usable: false, issues }]);
        assert.equal(finding(report, "js_only_form").severity, "review");
        assert.match(report.nextAction, /script-only form/);
        assert.ok(!("configuredActions" in report));
        assertPrivate(out);
      }
      const human = await runFile(html, []);
      assert.match(human.out, /^ {2}Kept +1 form \(not submittable without JS\)$/m);
      assert.match(flat(human.out), /Needs review - 1 visible form depends on JavaScript, so a reader can't use it as a GET lookup: /);
      const verbose = await runFile(html, ["--verbose"]);
      assert.match(verbose.out, /^ {2}\[review\] js_only_form$/m);
      for (const { out } of [human, verbose]) {
        assertPrivate(out);
        assertNarrow(out);
      }

      const asserted = await runFile(html, ["--json", "--expect-form", `GET:${spec}`, "--expect-action", `GET:${spec}`]);
      assert.equal(asserted.code, EXIT_CODES.blocked);
      assert.deepEqual(reasons(asserted.report), [[false, formReason], [false, actionReason]]);
    });
  }

  test("the message says what is missing", async () => {
    const { report } = await runFile(page(scriptForm({ submit: DISABLED })));
    assert.equal(
      finding(report, "js_only_form").message,
      "1 visible form depends on JavaScript, so a reader can't use it as a GET lookup: /products (no action, no method, no named fields, disabled controls).",
    );
  });

  test("a working form next to it stays usable, and the summary says how many need JavaScript", async () => {
    const html = page(ACTION_FORM + scriptForm() + scriptForm());
    const { code, report } = await runFile(html, ["--json", "--expect-form", ENDPOINT, "--expect-action", ENDPOINT]);
    assert.equal(code, EXIT_CODES.review);
    assert.deepEqual(reasons(report), [[true, "visible_form_found"], [true, "action_contract_kept"]]);
    assert.deepEqual(report.actions.forms[0], { method: "GET", action: ENDPOINT, toolname: null });
    assert.match((await runFile(html, [])).out, /^ {2}Kept +3 forms \(2 require JavaScript\)$/m);
  });

  test("a POST form next to it is not called a GET form or usable", async () => {
    const html = page(`<form action="/quote" method="post"><input name="seats"><button>Quote</button></form>${scriptForm()}`);
    for (const [args, label] of [[[], "Kept"], [["--markdown"], "Kept in HTML"]]) {
      const { code, out } = await runFile(html, args);
      assert.equal(code, EXIT_CODES.review);
      assert.match(out, new RegExp(`^ {2}${label} +2 forms \\(1 requires JavaScript\\)$`, "m"));
      assert.doesNotMatch(flat(out), /GET forms?\b|\busable\b/i);
      assertPrivate(out);
      assertNarrow(out);
    }
    assert.match((await runFile(page('<form action="/quote" method="post"><input name="seats"><button>Quote</button></form>'), [])).out, /^ {2}Kept +1 form$/m);
    assert.match((await runFile(page(scriptForm() + scriptForm()), [])).out, /^ {2}Kept +2 forms \(not submittable without JS\)$/m);
  });

  test("only a form without any named field is reported", async () => {
    for (const form of [
      '<form><input name="q"><button>Go</button></form>',
      '<form action="/go"><button>Go</button></form>',
      '<form action="/go"><input name="q"><input type="checkbox"><button>Go</button></form>',
      '<form action="/go" method="post"><input type="hidden" name="k" value="v"><button>Go</button></form>',
      `<div hidden>${scriptForm()}</div>`,
    ]) {
      const { code, report } = await runFile(page(form));
      assert.equal(code, EXIT_CODES.pass, form);
      assert.equal(finding(report, "js_only_form"), undefined, form);
    }
  });

  test("two forms at one address: the one whose fields have names still counts", async () => {
    const unnamed = scriptForm({ attrs: ` action="${ENDPOINT}"` });
    for (const body of [unnamed + ACTION_FORM, ACTION_FORM + unnamed, `<form action="${ENDPOINT}"><button>All</button></form>${unnamed}`]) {
      assert.deepEqual(reasons((await runFile(page(body), ["--json", "--expect-action", ENDPOINT])).report), [[true, "action_contract_kept"]]);
    }
    assert.deepEqual(reasons((await runFile(page(unnamed + unnamed), ["--json", "--expect-action", ENDPOINT])).report), [[false, "action_unnamed_controls"]]);
  });

  test("a declarative tool without named fields is not usable", async () => {
    const { report } = await runFile(page(scriptForm({ attrs: ' action="/search" toolname="find"' })), ["--json", "--expect-tool", "find"]);
    assert.deepEqual(reasons(report), [[false, "tool_form_unnamed_controls"]]);
    assert.deepEqual(report.actions.declarativeTools, []);
  });

  test("the advice fits next to all other review advice", async () => {
    const { report } = await runFile(page(scriptForm()));
    const codes = [
      "js_action_registration_hint", "css_hidden_content_revealed", "partial_hydration_empty_mount", "responsive_duplicate_content",
      "possible_counter_placeholder", "js_only_form",
    ];
    const html = `<!doctype html><title>Plans</title><style>.old{display:none}@media (max-width:799px){.wide{display:none}}@media (min-width:800px){.narrow{display:none}}</style>
<header>${"Furniture for small companies. ".repeat(6)}</header><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">{"a":1}</script>
<script>navigator.modelContext.registerTool({})</script><div class="wide"><h2>Plans for growing teams</h2></div><div class="narrow"><h2>Plans for growing teams</h2></div>
<p class="old">Old offer</p><div><span data-target="120">0K</span> <span>invoices processed</span></div>${scriptForm()}`;
    const all = await runFile(html);
    assert.deepEqual(codes.filter(code => !finding(all.report, code)), []);
    for (const { nextAction } of [report, all.report]) {
      assert.ok(nextAction.includes("--actions") && nextAction.length <= 600 && !nextAction.includes("…"), `${nextAction.length}: ${nextAction}`);
      assert.match(nextAction, /re-run after any change\.$/);
    }
  });
});

describe("--actions: command line", () => {
  test("help and usage errors", async () => {
    assert.match(HELP, /^ {2}--actions <file> {2,}\S/m);
    const file = await actionsFile([ACTION]);
    for (const [args, message] of [
      [["--actions"], /requires a value/],
      [["--actions", ""], /--actions requires a path/],
      [["--actions= "], /--actions requires a path/],
      [["--actions", file, "--actions", file], /more than once/],
    ]) {
      const { code, err } = await run([TARGET, ...args]);
      assert.equal(code, EXIT_CODES.usage, args.join(" "));
      assert.match(err, message);
    }
  });

  test("file mode needs the page's real --url as soon as there is an action", async () => {
    const file = await actionsFile([ACTION]);
    for (const url of [null, "https://example.invalid/products", "https://INVALID./products", "https://invalid/products"]) {
      const json = await runFile(FORM_ON_PAGE, ["--json", "--actions", file], url);
      assert.deepEqual([json.code, json.report.verdict, json.report.error.code], [EXIT_CODES.usage, "usage", "usage"], String(url));
      const human = await runFile(FORM_ON_PAGE, ["--preview", "--actions", file], url);
      assert.deepEqual([human.code, human.out], [EXIT_CODES.usage, ""]);
      assert.match(human.err, /^marque check: usage error: --actions with --file needs --url/);
    }
    for (const url of [`http://127.0.0.1:8080${PATH}`, `http://localhost${PATH}`, `http://[::1]:3000${PATH}`, `http://site.localhost${PATH}`]) {
      const { code, report } = await runFile(FORM_ON_PAGE, ["--json", "--actions", file], url);
      assert.equal(code, EXIT_CODES.pass, url);
      assert.equal(report.configuredActions.deliveredHtml, 1);
    }
  });

  test("an empty list adds nothing and needs no --url", async () => {
    const file = await actionsFile([]);
    for (const url of [null, TARGET]) {
      const { code, report } = await runFile(FORM_ON_PAGE, ["--json", "--actions", file], url);
      assert.equal(code, EXIT_CODES.pass);
      assert.deepEqual(report.configuredActions, { total: 0, matched: 0, deliveredHtml: null, deliveredMarkdown: null, entries: [] });
      const { configuredActions, ...rest } = report;
      assert.deepEqual(rest, (await runFile(FORM_ON_PAGE, ["--json"], url)).report, "otherwise the same report");
    }
  });

  test("a site-wide file without an entry for this path says so and changes nothing else", async () => {
    const file = await actionsFile([{ ...ACTION, path: "/a" }, { ...ACTION, path: "/products/" }]);
    const { code, report, out } = await runFile(FORM_ON_PAGE, ["--json", "--actions", file]);
    assert.equal(code, EXIT_CODES.pass);
    const { severity, message } = finding(report, "configured_actions_no_match");
    assert.equal(severity, "info");
    assert.match(message, /has 2 actions, but none for this exact path \(\/products\)/);
    assert.deepEqual([report.configuredActions.total, report.configuredActions.matched, report.configuredActions.deliveredHtml], [2, 0, null]);
    assert.deepEqual(report.configuredActions.entries[0], { index: 0, path: "/a", endpoint: ENDPOINT, toolname: null, status: "not_matched", reason: null });
    assertPrivate(out);
    assert.match((await runFile(FORM_ON_PAGE, ["--actions", file])).out, /^Configured actions\n {2}In the file +2 actions, 0 for this path$/m);
  });

  test("a page whose path no action can name has none, and an embedded URL is masked", async () => {
    const file = await actionsFile([ACTION]);
    for (const [path, shown] of [["/my%20page.html", "/my%20page.html"], ["/go/https://evil.example/x", "/go/:redacted/x"]]) {
      const { code, report, out } = await runFile(FORM_ON_PAGE, ["--json", "--actions", file], `https://catalog.example${path}`);
      assert.equal(code, EXIT_CODES.pass, path);
      assert.deepEqual([report.configuredActions.total, report.configuredActions.matched], [1, 0]);
      assert.ok(finding(report, "configured_actions_no_match").message.includes(`(${shown})`), path);
      assertPrivate(out, ["evil.example"]);
    }
  });
});

describe("--actions: a refused configuration never causes a request", () => {
  const field = change => ({ ...ACTION, fields: [{ ...ACTION.fields[0], ...change }] });
  const text = (name, change) => ({ ...ACTION, fields: [{ name, label: "Hunter2 label", type: "number", ...change }] });
  const SECRETS = ["hunter2", "Hunter2", "topsecret", "evil.example"];

  for (const [label, config, where] of [
    ["null", null, "it"],
    ["an object", { actions: [ACTION] }, "it"],
    ["a string", "topsecret", "it"],
    ["a number", 5, "it"],
    ["false", false, "it"],
    ["an entry that is null", [null], "actions[0]"],
    ["an entry that is a list", [[ACTION]], "actions[0]"],
    ["an unknown key", [{ ...ACTION, hunter2: 1 }], "actions[0]"],
    ["a method", [{ ...ACTION, method: "POST" }], "actions[0]"],
    ["no path", [{ ...ACTION, path: undefined }], "actions[0].path"],
    ["a path with a query", [{ ...ACTION, path: "/products?token=topsecret" }], "actions[0].path"],
    ["a path with a fragment", [{ ...ACTION, path: "/products#topsecret" }], "actions[0].path"],
    ["a path with dot segments", [{ ...ACTION, path: "/a/../products" }], "actions[0].path"],
    ["a path on another host", [{ ...ACTION, path: "//evil.example/x" }], "actions[0].path"],
    ["a full URL as the path", [{ ...ACTION, path: "https://evil.example/x" }], "actions[0].path"],
    ["no title", [{ ...ACTION, title: " " }], "actions[0].title"],
    ["an ANSI title", [{ ...ACTION, title: "\u001b[31mhunter2" }], "actions[0].title"],
    ["no endpoint", [{ ...ACTION, endpoint: undefined }], "actions[0].endpoint"],
    ["a javascript: endpoint", [{ ...ACTION, endpoint: "javascript:topsecret" }], "actions[0].endpoint"],
    ["a scheme-relative endpoint", [{ ...ACTION, endpoint: "//evil.example/x" }], "actions[0].endpoint"],
    ["another origin", [{ ...ACTION, endpoint: "https://evil.example/find" }], "actions[0].endpoint"],
    ["http on a site with https", [{ ...ACTION, endpoint: "http://catalog.example/find" }], "actions[0].endpoint"],
    ["credentials", [{ ...ACTION, endpoint: "https://user:hunter2@catalog.example/find" }], "actions[0].endpoint"],
    ["an endpoint with a query", [{ ...ACTION, endpoint: "/find?key=topsecret" }], "actions[0].endpoint"],
    ["an endpoint with a fragment", [{ ...ACTION, endpoint: "/find#topsecret" }], "actions[0].endpoint"],
    ["fields that are no list", [{ ...ACTION, fields: {} }], "actions[0].fields"],
    ["a CSRF token", [text("csrf_token")], "actions[0].fields[0].name"],
    ["a camel-case API key", [text("userApiKey")], "actions[0].fields[0].name"],
    ["a name for a password", [text("password")], "actions[0].fields[0].name"],
    ["a password field", [text("p", { type: "password" })], "actions[0].fields[0].type"],
    ["a file field", [text("doc", { type: "file" })], "actions[0].fields[0].type"],
    ["an unknown type", [text("doc", { type: "hunter2" })], "actions[0].fields[0].type"],
    ["the same field twice", [{ ...ACTION, fields: [ACTION.fields[0], ACTION.fields[0]] }], "actions[0].fields[1].name"],
    ["a select without options", [field({ options: undefined })], "actions[0].fields[0].options"],
    ["a default that is no option", [field({ default: "hunter2" })], "actions[0].fields[0].default"],
    ["the page itself", [{ ...ACTION, endpoint: PATH }], "actions[0].endpoint"],
    ["another entry's page", [{ ...ACTION, endpoint: "/b" }, { ...ACTION, path: "/b" }], "actions[0].endpoint"],
    ["the checked page, for another path", [{ ...ACTION, path: "/a" }, { ...ACTION, path: "/b", endpoint: PATH }], "actions[1].endpoint"],
    ["the same action twice", [ACTION, ACTION], "actions[1].endpoint"],
    ["an unsafe entry for another path only", [ACTION, { ...ACTION, path: "/b", method: "DELETE" }], "actions[1]"],
  ]) {
    test(label, async () => {
      const file = await actionsFile(config);
      const spec = ["--actions", file, "--expect-action", ENDPOINT];
      const { code, report, out } = await run([TARGET, "--json", ...spec]);
      assert.equal(code, EXIT_CODES.error);
      assert.equal(report.error.code, "invalid_actions_config");
      assert.ok(report.error.message.startsWith(`the --actions configuration is refused: ${where} `), report.error.message);
      assert.deepEqual([report.status, report.decision, report.assertions[0].ok], [null, null, null]);
      const [, index, at] = /^actions\[(\d)\](?:\.fields\[(\d)\])?/.exec(where) ?? [];
      assert.deepEqual(report.configuredActions, {
        total: Array.isArray(config) ? config.length : null, matched: null, deliveredHtml: null, deliveredMarkdown: null,
        entries: index === undefined ? [] : [{
          index: Number(index), path: null, endpoint: null, toolname: null, status: "refused", reason: "invalid_action", ...(at !== undefined && { field: Number(at) }),
        }],
      });
      assertPrivate(out, SECRETS);
      for (const extra of [["--preview"], ["--preview", "--verbose"]]) {
        const human = await run([TARGET, ...spec, ...extra]);
        assert.deepEqual([human.code, human.out], [EXIT_CODES.error, ""]);
        assert.match(flat(human.err), /the --actions configuration is refused/);
        assertPrivate(human.err, SECRETS);
        assertNarrow(human.err);
      }
      const { report: fromFile } = await runFile(FORM_ON_PAGE, ["--json", ...spec]);
      assert.deepEqual([fromFile.error, fromFile.configuredActions], [report.error, report.configuredActions], "the same in file mode");
    });
  }

  test("files that cannot be read or are not JSON", async () => {
    for (const [path, code] of [
      [join(dir, "hunter2.json"), "actions_file_not_found"],
      [dir, "actions_file_not_regular"],
      [await tempFile(" ".repeat(1024 * 1024 + 1)), "actions_file_too_large"],
      [await tempFile(Buffer.from([0x22, 0xff, 0x22])), "actions_file_read_error"],
      [await tempFile('[{"topsecret": '), "invalid_actions_config"],
      [await tempFile(""), "invalid_actions_config"],
    ]) {
      const { code: exit, report, out } = await run([TARGET, "--json", "--actions", path]);
      assert.deepEqual([exit, report.error.code], [EXIT_CODES.error, code]);
      assertPrivate(out, SECRETS);
      assertPrivate((await run([TARGET, "--actions", path])).out, SECRETS);
    }
    await assert.rejects(loadActionsFile(await tempFile("[1]"), { maxBytes: 2 }), error => error instanceof TransportError && error.code === "actions_file_too_large");
    assert.equal(await loadActionsFile(await tempFile("\ufeff[]")), "[]");
  });

  test("a site that is not real or not secure", async () => {
    const file = await actionsFile([ACTION]);
    for (const url of ["https://example.invalid/products", "http://catalog.example/products"]) {
      const { code, report } = await run([url, "--json", "--actions", file]);
      assert.deepEqual([code, report.error.code], [EXIT_CODES.error, "invalid_actions_config"], url);
      assert.match(report.error.message, /the page's address must be its public https URL/);
    }
  });
});

describe("configured actions in compact HTML and Markdown", () => {
  const contractsOf = config => readConfiguredActions(config, { url: new URL(TARGET) }).contracts;
  const [CONTRACT] = contractsOf([ACTION]);
  const analyze = (originalHtml, transformedHtml, expectAction = [], configuredActions = [CONTRACT]) =>
    analyzeHtml({ originalHtml, transformedHtml, baseUrl: TARGET, assertions: { expectAction }, configuredActions });
  const codesOf = ({ findings }) => findings.filter(f => f.severity !== "info").map(f => f.code);
  const PLAIN = page();

  test("an exact form is verified", () => {
    const analysis = analyze(PLAIN, compactWith(PLAIN, ACTION_FORM), [ENDPOINT, `GET:${ENDPOINT}`, `POST:${ENDPOINT}`, "/other"]);
    assert.deepEqual(analysis.configuredActions, [null]);
    assert.deepEqual(codesOf(analysis), []);
    assert.deepEqual(reasons(analysis), [
      [true, "configured_action_contract_kept"], [true, "configured_action_contract_kept"], [false, "action_method_mismatch"], [false, "action_not_found"],
    ]);
    assert.doesNotMatch(JSON.stringify(analysis), /catalog|https?:/);
  });

  test("anything else blocks, also without --expect-action", () => {
    for (const [from, to, reason] of [
      [ACTION_FORM, "", "html_action_missing"],
      [ENDPOINT, "/api/other", "html_action_missing"],
      ['method="get"', 'method="post"', "html_action_missing"],
      ["<form", "<form hidden", "html_action_missing"],
      ['<button type="submit">', "<button disabled>", "html_action_missing"],
      ['name="store"', "", "html_action_missing"], // required, but never sent
      ['<label>Store <select name="store" required><option value="north">North</option><option value="south">South</option></select></label>', "", "html_field_dropped"],
      ["<button", '<input name="more"><button', "html_field_added"],
      ['<option value="chair">Chair</option>', "", "html_values_changed"],
      ['name="sku" required', 'name="sku"', "html_required_changed"],
      ['name="sku" required', 'name="sku" required multiple', "html_repeated_changed"],
      ["<form", '<form toolname="x"', "html_toolname_changed"],
    ]) {
      assert.ok(ACTION_FORM.includes(from), from);
      const analysis = analyze(PLAIN, compactWith(PLAIN, ACTION_FORM.replace(from, to)), [ENDPOINT]);
      assert.deepEqual([analysis.status, analysis.configuredActions], ["blocked", [reason]], to);
      assert.deepEqual(reasons(analysis), [[false, reason]], to);
      assert.equal(finding(analysis, "configured_action_not_delivered").message, `Configured action ${ENDPOINT} is missing or changed in the compact HTML (${reason}).`);
      assert.equal(analyze(PLAIN, compactWith(PLAIN, ACTION_FORM.replace(from, to))).status, "blocked");
    }
  });

  const markdownOf = html => inspectMarkdown(html, { url: TARGET }).markdown;
  test("the Markdown must keep it too", () => {
    const html = compactWith(PLAIN, ACTION_FORM);
    const analysis = analyze(PLAIN, html, [ENDPOINT]);
    const markdown = markdownOf(html);
    const kept = compareMarkdownActions({ analysis, markdown });
    assert.deepEqual(kept, {
      omittedForms: 0, assertions: [{ kind: "expect-action", target: ENDPOINT, ok: true, reason: "configured_action_contract_kept_in_markdown" }],
      configuredActions: [null], findings: [],
    });
    for (const [from, to, reason] of [
      ["## Actions", "## Other", "markdown_action_missing"],
      [`- Endpoint: \`GET ${SITE}${ENDPOINT}\``, `- Endpoint: \`GET ${SITE}/api/other\``, "markdown_action_missing"],
      ["| `sku` |", "| `skus` |", "markdown_field_dropped"],
      [", `chair`: Chair", "", "markdown_values_changed"],
      ["| select | yes |", "| select | no |", "markdown_required_changed"],
      ["?sku={sku}&", "?", "markdown_template_changed"],
    ]) {
      assert.ok(markdown.includes(from), from);
      const { omittedForms, assertions, configuredActions, findings } = compareMarkdownActions({ analysis, markdown: markdown.replace(from, to) });
      assert.deepEqual([omittedForms, assertions[0].ok, assertions[0].reason, configuredActions], [0, false, reason, [reason]], from);
      assert.deepEqual(findings.map(f => [f.code, f.severity]), [["configured_action_not_in_markdown", "block"]]);
      assert.ok(findings[0].message.includes(reason));
    }
  });

  test("the page's own form and a configured action are both checked", () => {
    const own = '<form action="/quote" toolname="get_quote"><input name="seats"><button>Quote</button></form>';
    const original = page(own);
    const html = compactWith(original, ACTION_FORM);
    const analysis = analyze(original, html, ["get_quote", ENDPOINT]);
    assert.deepEqual(reasons(analysis), [[true, "action_contract_kept"], [true, "configured_action_contract_kept"]]);
    const compared = compareMarkdownActions({ analysis, markdown: markdownOf(html) });
    assert.deepEqual(compared.assertions.map(a => a.reason), ["action_contract_kept_in_markdown", "configured_action_contract_kept_in_markdown"]);
    const lost = compareMarkdownActions({ analysis, markdown: markdownOf(compactWith(page(), ACTION_FORM)) });
    assert.deepEqual([lost.omittedForms, lost.omissions, lost.configuredActions], [1, { unsafe: 0, limit: 0, damaged: 1 }, [null]]);
    assert.deepEqual(reasons(analyze(original, compactWith(page(), ACTION_FORM), ["get_quote", ENDPOINT])), [
      [false, "html_action_missing"], [true, "configured_action_contract_kept"],
    ]);

    // One spec for two contracts: the page's own form at that address is there, the configured one is not.
    const other = page(`<form action="${ENDPOINT}"><input name="q"><button>Find</button></form>`);
    assert.deepEqual(reasons(analyze(other, compactOf(other), [ENDPOINT])), [[false, "html_field_dropped"]]);
    assert.deepEqual(reasons(analyze(other, compactWith(other, ACTION_FORM), [ENDPOINT])), [[true, "action_contract_kept"]]);
  });

  test("a script-only form is still reported next to a configured action", () => {
    const original = page(scriptForm({ submit: DISABLED }));
    const html = compactWith(original, ACTION_FORM);
    const analysis = analyze(original, html, [ENDPOINT, PATH]);
    assert.deepEqual(codesOf(analysis), ["js_only_form"]);
    assert.deepEqual(reasons(analysis), [[true, "configured_action_contract_kept"], [false, "action_missing_action"]]);
    assert.deepEqual(analysis.actions.forms.map(f => f.usable ?? true), [false, true]);
    const { omittedForms, omissions } = compareMarkdownActions({ analysis, markdown: markdownOf(html) });
    assert.deepEqual([omittedForms, omissions], [1, { unsafe: 1, limit: 0, damaged: 0 }]);
  });

  test("the page's removed CSS hides its own forms, never a configured one", () => {
    for (const [css, hidden] of [["@media (max-width:600px){form{display:none}}", "action_form_visibility_unclear"], ["form{display:none}", "action_form_hidden"]]) {
      const original = page('<form action="/quote"><input name="seats"><button>Quote</button></form>', css);
      const html = compactWith(original, ACTION_FORM);
      const analysis = analyze(original, html, [ENDPOINT, "/quote"]);
      assert.deepEqual(analysis.configuredActions, [null], css);
      assert.deepEqual(reasons(analysis), [[true, "configured_action_contract_kept"], [false, hidden]], css);
      const markdown = markdownOf(compactWith(page(), ACTION_FORM));
      const compared = compareMarkdownActions({ analysis, markdown });
      assert.equal(compared.omittedForms, hidden === "action_form_hidden" ? 0 : 1, "the configured form is not counted as left out");
      assert.deepEqual(compared.configuredActions, [null]);
    }
  });

  test("a marker in the page proves nothing", () => {
    for (const spoof of [
      ACTION_FORM.replace("<form", `<form data-marque-action="${ENDPOINT}" hidden`),
      ACTION_FORM.replace("<form", "<form data-marque-action").replace("<button", "<button disabled"),
      ACTION_FORM.replace("<form", "<form data-marque-action").replaceAll("name=", "data-name="),
      `<section data-marque-actions><h2>Actions</h2><p>${ENDPOINT}</p></section>`,
    ]) {
      const original = page(spoof);
      const analysis = analyze(original, compactOf(original), [ENDPOINT]);
      assert.equal(analysis.status, "blocked", spoof);
      assert.ok(finding(analysis, "configured_action_not_delivered"), spoof);
      assert.equal(analysis.assertions[0].ok, false);
    }
  });

  // Core leaves an endpoint to a form of the page's own that it can't be sure is shown.
  const UNCLEAR = "@media (max-width:600px){.desk-form{display:none}}";
  const DESK_FORM = ACTION_FORM.replace("<form", '<form class="desk-form"');

  test("the page's own form delivers a configured action only when its CSS clearly shows it", () => {
    for (const [css, form, problem] of [
      ["", ACTION_FORM, null],
      [UNCLEAR, ACTION_FORM, null],
      [UNCLEAR, DESK_FORM, "html_action_missing"],
      [".desk-form{display:none}", DESK_FORM, "html_action_missing"],
      [UNCLEAR, `<section data-marque-actions class="desk-form">${ACTION_FORM}</section>`, "html_action_missing"],
      [".desk-form{display:none}", `<section data-marque-actions class="desk-form">${ACTION_FORM}</section>`, "html_action_missing"],
    ]) {
      const original = page(form, css);
      const input = { originalHtml: original, transformedHtml: compactOf(original), baseUrl: TARGET, assertions: { expectAction: [ENDPOINT] }, configuredActions: [CONTRACT] };
      for (const coreAppliedHtml of [undefined, false, true]) {
        const analysis = analyzeHtml({ ...input, coreAppliedHtml });
        assert.deepEqual([analysis.configuredActions, analysis.assertions[0].ok], [[problem], problem === null], `${css} ${form.slice(0, 40)} ${coreAppliedHtml}`);
      }
    }
  });

  test("a generated form needs matching visible instructions, including next to a hidden copy", () => {
    for (const original of [PLAIN, page(DESK_FORM, ".desk-form{display:none}")]) {
      const input = { originalHtml: original, transformedHtml: compactWith(original, ACTION_FORM), baseUrl: TARGET, configuredActions: [CONTRACT] };
      const results = [undefined, true, false].map(coreAppliedHtml => analyzeHtml({ ...input, coreAppliedHtml }).configuredActions);
      assert.deepEqual(results, [[null], ["html_instruction_mismatch"], ["html_action_missing"]]);
      const { html } = previewActions([ACTION], PATH, { url: TARGET });
      const run = text => analyzeHtml({ ...input, transformedHtml: compactWith(original, text), coreAppliedHtml: true, assertions: { expectAction: [ENDPOINT] } });
      assert.deepEqual(run(html).configuredActions, [null]);
      for (const changed of [
        html.replace("desk or chair", "desk or stool"), html.replace("via GET", "via POST"),
        html.replace("data-marque-action>", "data-marque-action hidden>"),
        html.replace("required sku", "optional sku"), html.replace(" via GET /api/", " via GET /old/"),
      ]) {
        assert.notEqual(changed, html);
        const analysis = run(changed);
        assert.deepEqual(analysis.configuredActions, ["html_instruction_mismatch"]);
        assert.equal(analysis.assertions[0].ok, false);
      }
    }
  });

  test("a form of the page's own that equals a configured action is still the page's own when Markdown lacks it", () => {
    const analysis = analyze(FORM_ON_PAGE, compactOf(FORM_ON_PAGE), [ENDPOINT]);
    const { omittedForms, omissions, assertions } = compareMarkdownActions({ analysis, markdown: "# Office furniture" });
    assert.deepEqual([omittedForms, omissions, assertions[0].reason], [1, { unsafe: 0, limit: 0, damaged: 1 }, "markdown_action_missing"]);
  });

  test("--expect-action needs only the Markdown to have a configured action, but both to have the page's own", () => {
    const markdown = markdownOf(compactWith(PLAIN, ACTION_FORM));
    const lacking = analyze(PLAIN, compactOf(PLAIN), [ENDPOINT, "/other"]);
    assert.deepEqual(reasons(lacking), [[false, "html_action_missing"], [false, "action_not_found"]]);
    assert.deepEqual(reasons(compareMarkdownActions({ analysis: lacking, markdown })), [
      [true, "configured_action_contract_kept_in_markdown"], [false, "action_not_found"],
    ]);
    assert.deepEqual(reasons(compareMarkdownActions({ analysis: lacking, markdown: markdown.replace("| `sku` |", "| `skus` |") }))[0], [false, "markdown_field_dropped"]);

    // Both at one address: the page's own is judged in the HTML as before.
    const other = page(`<form action="${ENDPOINT}"><input name="q"><button>Find</button></form>`);
    const both = markdownOf(compactWith(other, ACTION_FORM));
    const compared = html => reasons(compareMarkdownActions({ analysis: analyze(other, html, [ENDPOINT]), markdown: both }));
    assert.deepEqual(compared(compactOf(other)), [[true, "action_contract_kept_in_markdown"]]);
    assert.deepEqual(compared(compactWith(PLAIN, ACTION_FORM)), [[false, "html_field_dropped"]]);
    assert.deepEqual(reasons(compareMarkdownActions({ analysis: analyze(other, compactOf(other), [ENDPOINT]), markdown: markdownOf(compactOf(other)) })), [
      [false, "markdown_field_dropped"],
    ]);
  });

  test("without configured actions the result has no new field", () => {
    const analysis = analyzeHtml({ originalHtml: PLAIN, transformedHtml: compactOf(PLAIN), baseUrl: TARGET });
    assert.deepEqual(analyze(PLAIN, compactOf(PLAIN), [], []), analysis);
    assert.ok(!("configuredActions" in analysis));
    assert.deepEqual(compareMarkdownActions({ analysis, markdown: "# x" }), { omittedForms: 0, assertions: [] });
  });
});

describe("--actions: whole checks", () => {
  // The page has the very form already, so the action is in both formats however core treats the configuration.
  test("a loopback page: one GET for the page, and the endpoint is never requested", async t => {
    const seen = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(200, PUBLIC).end(FORM_ON_PAGE);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    const url = `http://127.0.0.1:${server.address().port}${PATH}`;
    const args = ["--actions", await actionsFile([{ ...ACTION, path: "/other" }, ACTION]), "--expect-action", ENDPOINT, "--markdown"];
    const { code, report, out } = await run([url, "--json", ...args], globalThis.fetch);
    assert.equal(code, EXIT_CODES.pass, out);
    assert.deepEqual(seen, [`GET ${PATH}`]);
    assert.equal(report.decision.format, "markdown");
    assert.deepEqual(report.configuredActions, {
      total: 2, matched: 1, deliveredHtml: 1, deliveredMarkdown: 1,
      entries: [
        { index: 0, path: "/other", endpoint: ENDPOINT, toolname: null, status: "not_matched", reason: null },
        { index: 1, path: PATH, endpoint: ENDPOINT, toolname: null, status: "delivered", reason: null },
      ],
    });
    assertPrivate(out);
    for (const extra of [[], ["--verbose"]]) {
      const human = await run([url, ...args, ...extra], globalThis.fetch);
      assert.match(human.out, /^Configured actions\n {2}In the file +2 actions, 1 for this path\n {2}Compact HTML +1 of 1 kept\n {2}Markdown +1 of 1 kept$/m);
      assertPrivate(human.out);
      assertNarrow(human.out);
    }
  });

  test("plan.actions works like the file", async () => {
    const plan = {
      mode: "url", url: new URL(TARGET), headers: [], simulated: false, userAgent: DEFAULT_USER_AGENT, timeoutMs: DEFAULT_TIMEOUT_MS, maxBytes: 1 << 20, assertions: {},
    };
    const io = { fetch: async () => new Response(FORM_ON_PAGE, { headers: PUBLIC }) };
    const plain = (await check(plan, io)).report;
    assert.deepEqual((await check({ ...plan, actions: undefined }, io)).report, plain);
    assert.ok(!("configuredActions" in plain));
    const { report } = await check({ ...plan, actions: [ACTION] }, io);
    assert.deepEqual([report.verdict, report.configuredActions.deliveredHtml, report.configuredActions.deliveredMarkdown], ["pass", 1, null]);
    for (const actions of [null, "x", [{}]]) {
      const refused = await check({ ...plan, actions }, { fetch: () => assert.fail("no request") });
      assert.deepEqual([refused.report.error.code, refused.transformedOutput], ["invalid_actions_config", null]);
    }
    const usage = await check({ ...plan, mode: "file", file: join(dir, "none.html"), actions: [ACTION] });
    assert.deepEqual([usage.report.verdict, usage.transformedOutput], ["usage", null]);
  });

  /** The script-only page, large enough for the action to be added to it. */
  const SCRIPT_PAGE = page(scriptForm({ submit: DISABLED }) + "<p>We deliver furniture to companies of every size.</p>".repeat(20));

  test("an action for a script-only form is added to both formats, and the form is still reported", async () => {
    const fields = [
      { ...ACTION.fields[0], default: "desk" },
      { name: "quantity", label: "Quantity", type: "number", min: 1, max: 50, step: 1, default: 5 },
      { name: "assembly", label: "With assembly", type: "checkbox", value: "yes" },
    ];
    const args = ["--actions", await actionsFile([{ ...ACTION, description: "Which stores have it.", submit: "Check", fields }]), "--expect-action", `GET:${ENDPOINT}`];
    for (const format of ["html", "markdown"]) {
      const extra = format === "markdown" ? ["--markdown"] : [];
      const { code, report, out } = await runFile(SCRIPT_PAGE, ["--json", ...args, ...extra]);
      assert.equal(code, EXIT_CODES.review, out);
      assert.equal(report.decision.format ?? "html", format);
      assert.deepEqual([report.configuredActions.deliveredHtml, report.configuredActions.deliveredMarkdown], [1, format === "markdown" ? 1 : null]);
      assert.deepEqual(reasons(report), [[true, `configured_action_contract_kept${format === "markdown" ? "_in_markdown" : ""}`]]);
      assert.ok(finding(report, "js_only_form"));
      assert.match(report.nextAction, /confirm the configured actions cover the script-only form/);
      assertPrivate(out);

      // The preview is byte for byte what core serves.
      const preview = await runFile(SCRIPT_PAGE, ["--preview", ...args, ...extra]);
      assert.equal(Buffer.byteLength(preview.out), report.decision.bytesAfter);
      assert.match(preview.out, format === "markdown" ? /^## Actions$/m : /<form method="get" action="\/api\/availability">/);
      assertPrivate(preview.err);
      assertNarrow(preview.err);
    }
    const plain = await runFile(SCRIPT_PAGE, ["--json", "--expect-action", ENDPOINT]);
    assert.deepEqual(reasons(plain.report), [[false, "action_not_found"]], "nothing without --actions");
  });

  test("the summary counts the added form and the script-only one together", async () => {
    const args = ["--actions", await actionsFile([ACTION])];
    for (const [extra, label] of [[[], "Kept"], [["--markdown"], "Kept in HTML"]]) {
      const { out } = await runFile(SCRIPT_PAGE, [...args, ...extra]);
      assert.match(out, new RegExp(`^ {2}${label} +2 forms \\(1 requires JavaScript\\)$`, "m"));
      assertPrivate(out);
      assertNarrow(out);
    }
    assert.match((await runFile(SCRIPT_PAGE, [])).out, /^ {2}Kept +1 form \(not submittable without JS\)$/m);
  });

  test("reported sizes are those of the previews, and removing --actions is noticed", async () => {
    const measure = async (args, code) => {
      const sizes = {};
      for (const [format, extra] of [["html", []], ["markdown", ["--markdown"]]]) {
        const { report, code: exit } = await runFile(SCRIPT_PAGE, ["--json", ...args, ...extra]);
        const preview = await runFile(SCRIPT_PAGE, ["--preview", ...args, ...extra]);
        assert.deepEqual([exit, preview.code], [code, code]);
        assert.equal(report.decision.format ?? "html", format);
        assert.equal(report.decision.bytesAfter, Buffer.byteLength(preview.out), format);
        sizes[format] = { report, bytes: report.decision.bytesAfter, preview: preview.out };
      }
      assert.equal(sizes.markdown.report.markdown.htmlBytesAfter, sizes.html.bytes);
      assert.equal(sizes.markdown.report.markdown.bytesAfter, sizes.markdown.bytes);
      return sizes;
    };
    const expected = ["--expect-action", `GET:${ENDPOINT}`];
    const configured = await measure(["--actions", await actionsFile([ACTION]), ...expected], EXIT_CODES.review);
    const { deliveredHtml, deliveredMarkdown } = configured.markdown.report.configuredActions;
    assert.deepEqual([deliveredHtml, deliveredMarkdown], [1, 1]);

    const removed = await measure(expected, EXIT_CODES.blocked);
    for (const format of ["html", "markdown"]) {
      assert.ok(removed[format].bytes < configured[format].bytes, format);
      assert.ok(configured[format].preview.includes(ENDPOINT) && !removed[format].preview.includes(ENDPOINT), format);
      assert.deepEqual(reasons(removed[format].report), [[false, "action_not_found"]]);
      assert.ok(!("configuredActions" in removed[format].report));
    }
    assert.equal(removed.html.preview, compactOf(SCRIPT_PAGE));
  });

  test("when only the Markdown has no room for the action, the fallback says so", async () => {
    // Short relative links make Markdown, which has full URLs, almost as large as the HTML.
    const links = n => `<p>${'<a href="/a">a</a> '.repeat(n)}</p>`;
    const html = page(links(60)).replace("window.state=1;".repeat(80), "x".repeat(840));
    const args = ["--markdown", "--max-bytes", String(Buffer.byteLength(html)), "--actions", await actionsFile([ACTION])];
    const { code, report } = await runFile(html, ["--json", ...args]);
    assert.equal(code, EXIT_CODES.review);
    assert.deepEqual([report.decision.format, report.markdown.served, report.markdown.fallbackReason], ["html", false, "over_budget"]);
    assert.deepEqual([report.configuredActions.deliveredHtml, report.configuredActions.deliveredMarkdown], [1, null]);
    assert.match(finding(report, "markdown_fallback_to_html").message, /\(over_budget\)/);
  });

  for (const [label, html, reason, guidance] of [
    ["the page has too little weight for it", page(scriptForm()).replace("window.state=1;".repeat(80), ""), "over_budget", /would not stay smaller than the original.*shorten the actions or remove them/],
    ["a different form on the page uses its endpoint", page(`<form action="${ENDPOINT}"><input name="q"><button>Find</button></form>`), "duplicate_native_action", /A form on the page already uses/],
    ["a <base> leads elsewhere", page().replace("<head>", '<head><base href="https://cdn.example/">'), "unsafe_document_base", /<base href>/],
  ]) {
    test(`blocked, with core's reason: ${label}`, async () => {
      const args = ["--actions", await actionsFile([ACTION])];
      const { code, report, out } = await runFile(html, ["--json", ...args]);
      assert.equal(code, EXIT_CODES.blocked, out);
      assert.equal(finding(report, "configured_action_not_delivered").severity, "block");
      assert.deepEqual([report.configuredActions.entries[0].status, report.configuredActions.entries[0].reason], ["not_delivered", reason]);
      assert.match(report.nextAction, guidance);
      assert.ok(report.nextAction.length <= 600);
      const human = await runFile(html, args);
      assert.match(flat(human.out), /Entry 0 MISSING: \/products -> \/api\/availability/);
      for (const text of [out, human.out]) assertPrivate(text, ["cdn.example"]);
      assertNarrow(human.out);
    });
  }

  // Checks as they run, where the compact HTML and the Markdown differ in what they can carry.
  const MARKDOWN_ONLY = ["--markdown", "--markdown-by-accept", "--user-agent", "CustomAgent/1.0"];
  const EXPECT = ["--expect-action", ENDPOINT];
  const KEPT_IN_MARKDOWN = [true, "configured_action_contract_kept_in_markdown"];
  const seriousCodes = ({ findings }) => findings.filter(f => f.severity !== "info").map(f => f.code).sort();
  const deliveredIn = ({ configuredActions: c }) => [c.deliveredHtml, c.deliveredMarkdown];
  const entryOf = ({ configuredActions: c }, i = 0) => [c.entries[i].status, c.entries[i].reason];
  /** Both human summaries, checked for width and privacy. */
  async function summaries(html, args) {
    const texts = [];
    for (const extra of [[], ["--verbose"]]) {
      const { out } = await runFile(html, [...args, ...extra]);
      assertPrivate(out);
      assertNarrow(out);
      texts.push(out);
    }
    return texts;
  }
  /** A form that is never closed leaves no safe place for another one. */
  const UNCLOSED = page().replace("<main", '<form action="/newsletter"><main');
  /** Markup that core keeps in HTML and Markdown has no use for, which makes room for an action in the Markdown. */
  const HTML_ONLY_WEIGHT = `<div class="${"decoration ".repeat(100)}"></div>`;
  /** Nothing to remove, but much markup that Markdown writes shorter. */
  const cleanPage = (body = "") => `<!doctype html><html lang="en"><head><title>Office furniture</title></head><body><main><h1>Office furniture</h1>${body}
<table><thead><tr><th>Item</th><th>Stock</th></tr></thead><tbody>${"<tr><td>Chair</td><td>High</td></tr>".repeat(60)}</tbody></table></main></body></html>`;

  test("a client that only gets Markdown is judged by the Markdown alone", async () => {
    const args = [...MARKDOWN_ONLY, "--actions", await actionsFile([ACTION]), ...EXPECT];
    const { code, report, out } = await runFile(UNCLOSED, ["--json", ...args]);
    assert.deepEqual([code, report.verdict, report.markdown.served], [EXIT_CODES.pass, "pass", true], out);
    assert.deepEqual([report.agent.deliveryMode, deliveredIn(report), entryOf(report)], ["markdown_only", [0, 1], ["delivered", null]]);
    assert.deepEqual([reasons(report), seriousCodes(report)], [[KEPT_IN_MARKDOWN], []]);
    assert.equal(report.findings.filter(f => f.code === "structural_check_only").length, 1);
    assertPrivate(out);
    for (const text of await summaries(UNCLOSED, args)) {
      assert.match(text, /^marque check: PASS/);
      assert.match(text, /^ {2}Compact HTML +not served to markdown_only\n {2}Markdown +1 of 1 kept\n {2}Entry 0 +kept: /m);
      assert.doesNotMatch(text, /MISSING|0 of 1/);
    }

    for (const [form, reason] of [
      [ACTION_FORM.replace("<form", '<form class="desk-form"'), "markdown_action_missing"],
      [`<form action="${ENDPOINT}"><input name="q"><button>Find</button></form>`, "markdown_field_dropped"],
    ]) {
      const lost = await runFile(page(form, "@media (max-width:600px){.desk-form{display:none}}"), ["--json", ...args]);
      assert.deepEqual([lost.code, lost.report.markdown.served, deliveredIn(lost.report)], [EXIT_CODES.blocked, true, [0, 0]]);
      assert.deepEqual([entryOf(lost.report), reasons(lost.report)], [["not_delivered", reason], [[false, reason]]]);
      assert.equal(finding(lost.report, "configured_action_not_in_markdown").severity, "block");
      assert.equal(finding(lost.report, "configured_action_not_delivered"), undefined);
    }
  });

  for (const [label, html, reason] of [["the HTML has nothing to remove", cleanPage(), "no_change"], ["the HTML has no place for it", UNCLOSED.replace("</main>", `${HTML_ONLY_WEIGHT}</main>`), "unsafe_document_structure"]]) {
    test(`a reader's Markdown has the action, but ${label}: review`, async () => {
      const args = ["--markdown", "--actions", await actionsFile([ACTION]), ...EXPECT];
      const { code, report, out } = await runFile(html, ["--json", ...args]);
      assert.deepEqual([code, report.verdict, report.markdown.served], [EXIT_CODES.review, "review", true], out);
      assert.deepEqual([deliveredIn(report), entryOf(report)], [[0, 1], ["markdown_only", reason]]);
      if (reason === "no_change") assert.deepEqual([report.markdown.htmlBytesAfter, report.markdown.htmlBytesSaved], [Buffer.byteLength(html), 0]);
      assert.deepEqual([reasons(report), seriousCodes(report)], [[KEPT_IN_MARKDOWN], ["configured_action_html_unavailable"]]);
      assert.equal(report.findings.filter(f => f.code === "structural_check_only").length, 1);
      const { severity, message } = finding(report, "configured_action_html_unavailable");
      assert.equal(severity, "review");
      assert.equal(message, `Markdown delivers configured action ${ENDPOINT}, but the HTML a reader gets without Accept: text/markdown does not (${reason}).`);
      assert.match(report.nextAction, /confirm only Markdown readers need the configured action/);
      assert.ok(report.nextAction.length <= 600);
      assertPrivate(out);
      const [brief] = await summaries(html, args);
      assert.match(brief, /^ {2}Compact HTML +0 of 1 kept\n {2}Markdown +1 of 1 kept\n {2}Entry 0 +Markdown only: /m);
      assert.match(flat(brief), /Confirm only Markdown readers need the configured action\./);
    });
  }

  test("a reader's Markdown without the action still blocks when the HTML lacks it too", async () => {
    const html = cleanPage(`<form action="${ENDPOINT}"><input name="q"><button>Find</button></form>`);
    const { code, report } = await runFile(html, ["--json", "--markdown", "--actions", await actionsFile([ACTION]), ...EXPECT]);
    assert.deepEqual([code, report.markdown.served, deliveredIn(report)], [EXIT_CODES.blocked, true, [0, 0]]);
    assert.deepEqual([seriousCodes(report), reasons(report)], [["configured_action_not_delivered", "configured_action_not_in_markdown"], [[false, "markdown_field_dropped"]]]);
    assert.equal(entryOf(report)[0], "not_delivered");
  });

  test("the advice for an action only Markdown has fits next to all other review advice", async () => {
    const html = `<!doctype html><title>Plans</title><style>.old{display:none}@media (max-width:799px){.wide{display:none}}@media (min-width:800px){.narrow{display:none}}</style>
<header>${"Furniture for small companies. ".repeat(6)}</header><div id="__next"></div><script id="__NEXT_DATA__" type="application/json">{"a":1}</script>
<script>navigator.modelContext.registerTool({})</script><div class="wide"><h2>Plans for growing teams</h2></div><div class="narrow"><h2>Plans for growing teams</h2></div>
<p class="old">Old offer</p><div><span data-target="120">0K</span> <span>invoices processed</span></div>${HTML_ONLY_WEIGHT}${scriptForm()}<form action="/newsletter">`;
    const { report } = await runFile(html, ["--json", "--markdown", "--actions", await actionsFile([ACTION])]);
    assert.deepEqual(seriousCodes(report), [
      "configured_action_html_unavailable", "css_hidden_content_revealed", "js_action_registration_hint", "js_only_form", "partial_hydration_empty_mount",
      "possible_counter_placeholder", "responsive_duplicate_content", "unparsed_inline_hiding_css",
    ]);
    assert.match(report.nextAction, /confirm the Markdown-only actions cover the script-only form;.*re-run after any change\.$/);
    // The one piece of advice this page doesn't get would fit too.
    assert.ok(report.nextAction.length + "; check why visible text shrank".length <= 600, `${report.nextAction.length}`);
  });

  test("an HTTP charset of US-ASCII counts in the compact HTML that Markdown is compared with", async () => {
    const actions = [{ path: PATH, title: "Prüfen — €100 Übersicht", endpoint: ENDPOINT, fields: [select("region", "Region", ["at", "Österreich & Süd"])] }];
    const file = await actionsFile(actions);
    // Without a <meta charset>, only the header says that added text must be escaped.
    const body = "<main><h1>Regionen</h1><p>Wir zeigen Tische und Regale in jeder Region.</p></main>";
    // The smallest layout still includes every field, value and label.
    // Give it one byte of headroom in UTF-8, too little for the ASCII escapes.
    const { html: full } = previewActions(actions, PATH, { url: TARGET });
    const budget = Buffer.byteLength(full.replace("<p data-marque-action>", "<p data-marque-path>").replace(/ Full address[^<]*/, "")) + 1;
    const html = `<!doctype html><html lang="en"><head><title>Regionen</title><style>/*${"x".repeat(budget - 19)}*/</style></head><body>${body}</body></html>`;
    assert.equal(Buffer.byteLength(html) - Buffer.byteLength(compactOf(html)), budget);
    const headers = { "content-type": "text/html; charset=us-ascii", "cache-control": "public, max-age=300" };
    const viaFile = args => runFile(html, ["--header", "Content-Type: text/html; charset=us-ascii", "--json", "--actions", file, ...args]);
    const viaUrl = args => run([TARGET, "--json", "--actions", file, ...args], async () => new Response(html, { headers }));
    const serve = async (extra, options) => {
      const response = await optimize(new Request(TARGET, { headers: { "user-agent": DEFAULT_USER_AGENT, ...extra } }), new Response(html, { headers }), [PATH], { url: TARGET, actions, ...options });
      return response.text();
    };
    const expectedHtml = await serve({}, {});
    const expectedMarkdown = await serve({ accept: "text/markdown" }, { markdown: true });
    const inUtf8 = (await runFile(html, ["--json", "--actions", file])).report;
    assert.equal(inUtf8.configuredActions.deliveredHtml, 1, "unescaped, the action would fit");

    for (const check of [viaFile, viaUrl]) {
      const { report: compact } = await check([]);
      assert.equal(compact.decision.bytesAfter, Buffer.byteLength(expectedHtml));
      assert.deepEqual([compact.configuredActions.deliveredHtml, entryOf(compact)], [0, ["not_delivered", "over_budget"]]);

      const { report } = await check(["--markdown"]);
      const delivered = Number(expectedMarkdown.includes(ENDPOINT));
      assert.deepEqual([report.markdown.served, report.decision.bytesAfter], [true, Buffer.byteLength(expectedMarkdown)]);
      assert.equal(report.markdown.htmlBytesAfter, compact.decision.bytesAfter);
      assert.notEqual(report.markdown.htmlBytesAfter, inUtf8.decision.bytesAfter);
      assert.deepEqual([deliveredIn(report), entryOf(report)], [[0, delivered], [delivered ? "markdown_only" : "not_delivered", "over_budget"]]);

      // Markdown only has to beat the original for a client without HTML, so there is room for the action.
      if (check === viaUrl) continue;
      const only = await check([...MARKDOWN_ONLY, ...EXPECT]);
      assert.deepEqual([only.code, deliveredIn(only.report), entryOf(only.report)], [EXIT_CODES.pass, [0, 1], ["delivered", null]]);
      assert.equal(only.report.markdown.htmlBytesAfter, compact.decision.bytesAfter);
    }
  });

  describe("a form of the page's own that equals the action, but that CSS may hide", () => {
    const UNCLEAR = "@media (max-width:600px){.desk-form{display:none}}";
    const DESK_FORM = ACTION_FORM.replace("<form", '<form class="desk-form"');
    const SPOOF = `<section data-marque-actions class="desk-form">${ACTION_FORM}</section>`;
    const OTHER = { ...ACTION, endpoint: "/api/other" };

    for (const extra of [[], ["--markdown"]]) {
      const format = extra[0] ?? "compact HTML";
      const count = n => [n, extra.length ? n : null];

      for (const [label, form] of [["the form", DESK_FORM], ["a section that claims to be Marque's", SPOOF]]) {
        test(`${format}: ${label} is no delivery`, async () => {
          const html = page(form, UNCLEAR);
          const args = [...extra, "--actions", await actionsFile([ACTION]), ...EXPECT];
          const { code, report, out } = await runFile(html, ["--json", ...args]);
          assert.deepEqual([code, deliveredIn(report)], [EXIT_CODES.blocked, count(0)], out);
          assert.equal(finding(report, "configured_action_not_delivered").severity, "block");
          assert.deepEqual([entryOf(report), report.assertions[0].ok], [["not_delivered", "duplicate_native_action"], false]);
          assert.match(report.nextAction, /A form on the page already uses/);
          assertPrivate(out);
          await summaries(html, args);
        });
      }

      test(`${format}: nor is it one when core adds another action`, async () => {
        const args = [...extra, "--actions", await actionsFile([ACTION, OTHER]), ...EXPECT, "--expect-action", OTHER.endpoint];
        const { code, report } = await runFile(page(DESK_FORM, UNCLEAR), ["--json", ...args]);
        assert.deepEqual([code, deliveredIn(report)], [EXIT_CODES.blocked, count(1)]);
        assert.deepEqual([entryOf(report, 0), entryOf(report, 1)], [["not_delivered", "duplicate_native_action"], ["delivered", null]]);
        assert.deepEqual(report.assertions.map(a => a.ok), [false, true]);
        assert.deepEqual(report.findings.filter(f => f.severity === "block").map(f => f.message.includes(ENDPOINT)), extra.length ? [true, true] : [true]);
      });

      test(`${format}: a form that is clearly shown, and one that core adds, are delivered`, async () => {
        const quote = '<form action="/quote"><input name="seats"><button>Quote</button></form>';
        for (const html of [page(ACTION_FORM, UNCLEAR), page(quote, "@media (max-width:600px){form{display:none}}")]) {
          const { report, out } = await runFile(html, ["--json", ...extra, "--actions", await actionsFile([ACTION]), ...EXPECT]);
          assert.deepEqual([deliveredIn(report), entryOf(report), report.assertions[0].ok], [count(1), ["delivered", null], true], out);
          assert.ok(!report.findings.some(f => f.code.startsWith("configured_action")));
        }
      });
    }
  });

  test("a page that cannot stay smaller keeps its original, without a preview", async () => {
    const html = compactOf(FORM_ON_PAGE);
    const args = ["--actions", await actionsFile([ACTION]), "--expect-action", ENDPOINT];
    const target = join(dir, "never.html");
    const { code, report } = await runFile(html, ["--json", "--preview-out", target, ...args]);
    assert.equal(code, EXIT_CODES.bypass);
    await assert.rejects(stat(target));
    assert.match(report.nextAction, /^Kept original: with the configured actions added, the rewrite would not stay smaller/);
    const { matched, deliveredHtml, entries } = report.configuredActions;
    assert.deepEqual([matched, deliveredHtml, entries[0].status, entries[0].reason], [1, null, "not_evaluated", report.decision.reason]);
    assert.equal(report.assertions[0].ok, null);
    const human = await runFile(html, ["--preview", ...args]);
    assert.equal(human.out, "");
    assert.match(human.err, /^ {2}Added +none, because the original page is kept$/m);
    assertPrivate(human.err);
    assertNarrow(human.err);
  });

  test("when Markdown falls back, the preview is the compact HTML and the report says what it has", async () => {
    const html = page(`${ACTION_FORM}<p>Starter costs $19<sup>99</sup> per month.</p>`);
    const args = ["--markdown", "--actions", await actionsFile([ACTION]), "--expect-action", ENDPOINT];
    const { code, report } = await runFile(html, ["--json", ...args]);
    assert.equal(code, EXIT_CODES.review);
    assert.equal(report.decision.format, "html");
    assert.deepEqual([report.configuredActions.deliveredHtml, report.configuredActions.deliveredMarkdown], [1, null]);
    assert.match(finding(report, "markdown_fallback_to_html").message, /The compact HTML has all configured actions for this path\.$/);
    const human = await runFile(html, ["--preview", ...args]);
    assert.match(human.out, /^<!doctype html>/);
    assert.ok(human.out.includes(ENDPOINT));
    assert.match(human.err, /^ {2}Compact HTML +1 of 1 kept\n {2}Markdown +not served; readers get the compact HTML$/m);
    assertPrivate(human.err);
  });

  test("a policy bypass or failed request says that nothing was checked", async () => {
    const args = [TARGET, "--json", "--preview-out", join(dir, "none.html"), "--actions", await actionsFile([ACTION])];
    const bypass = await run(args, async () => new Response(FORM_ON_PAGE, { headers: { ...PUBLIC, "cache-control": "no-store" } }));
    assert.deepEqual([bypass.code, bypass.report.configuredActions.entries[0].reason], [EXIT_CODES.bypass, "cache_control_forbidden"]);
    assert.doesNotMatch(bypass.report.nextAction, /configured actions/);
    const failed = await run(args, async () => { throw new Error(`boom ${TARGET}`); });
    assert.deepEqual([failed.code, failed.report.configuredActions.entries[0].reason], [EXIT_CODES.error, "network_error"]);
    assertPrivate(failed.out);
    await assert.rejects(stat(join(dir, "none.html")));
  });

  test("the human summary cleans whatever it is given", () => {
    const evil = "\u001b[31m<b>https://evil.example/x?token=1";
    const out = formatHuman({
      verdict: "blocked", exitCode: 1,
      configuredActions: { total: 1, matched: 1, deliveredHtml: 0, deliveredMarkdown: null, entries: [{ index: 0, path: evil, endpoint: evil, toolname: evil, status: evil, reason: evil }] },
    }, { verbose: true });
    assert.doesNotMatch(out, ANSI_OR_CONTROL);
    assert.doesNotMatch(out, /https?:|<b>|token=/);
  });
});
