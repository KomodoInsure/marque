// `marque check --accept` and `--markdown-by-accept`: the local agent
// diagnostics, and Markdown for clients that are not named readers.
//
// Offline only: temp files and an injected fetch(). The global fetch() is
// replaced, so an accidental live request fails instead of being sent.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { inspectHtml } from "../core/html.mjs";
import { inspectMarkdown } from "../core/markdown.mjs";
import { EXIT_CODES, HELP, check, runCheck } from "../cli/check.mjs";
import { formatHuman, sanitize } from "../cli/format.mjs";
import { fetchTarget } from "../cli/transport.mjs";

const TARGET = "https://kestrel.example/pricing";
const PUBLIC = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };
const BY_ACCEPT = ["--markdown", "--markdown-by-accept"];
const SECRET = "s3cr3t-sentinel";
const AGENT_KEYS = [
  "family", "kind", "verification", "prefersMarkdown", "deliveryMode", "allowCompactHtml", "allowMarkdown", "deliveryReason",
  "simulatedRequestHeaders", "acceptSource", "browserSignalsSimulated",
];

const page = (wrap = 0) => `<!doctype html><html lang="en"><head><title>Kestrel pricing</title>
<style>body{font:16px sans-serif}</style><script src="/app.js"></script></head><body>${"<div>".repeat(wrap)}<main><h1>Pricing</h1>
<p>The team plan costs <strong>$15</strong> per seat per month, billed annually. Every plan includes audit logs,
single sign-on and priority support, and you can <a href="/docs/cancel">cancel at any time</a>.</p>
</main>${"</div>".repeat(wrap)}</body></html>`;
const PAGE = page();
const TOO_DEEP = page(140); // compact HTML works, Markdown conversion refuses
// Smaller as compact HTML, but its Source line makes the Markdown larger than the page.
const LONG_TARGET = `https://kestrel.example/${"plans/".repeat(120)}`;

const realFetch = globalThis.fetch;
globalThis.fetch = () => assert.fail("no live request");
const dir = await mkdtemp(join(tmpdir(), "marque-check-agents-"));
after(async () => {
  globalThis.fetch = realFetch;
  await rm(dir, { recursive: true, force: true });
});

let fileN = 0;
const exists = path => stat(path).then(() => true, () => false);
const flat = text => text.replace(/\s+/g, " ");
const compactOf = html => inspectHtml(html).html;
const markdownOf = html => inspectMarkdown(compactOf(html), { url: TARGET }).markdown;

async function capture(argv, fetch = () => assert.fail("no request")) {
  let out = "";
  let err = "";
  const code = await runCheck(argv, { fetch, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } });
  return { code, out, err, report: argv.includes("--json") ? JSON.parse(out) : null };
}

/** File mode as a labelled public simulation. */
async function runFile(html, args, url = TARGET) {
  const path = join(dir, `page-${++fileN}.html`);
  await writeFile(path, html);
  return capture(["check", "--file", path, "--public", "--url", url, ...args]);
}

const json = (html, args, url) => runFile(html, ["--json", ...args], url);
const agentOf = async args => (await json(PAGE, args)).report.agent;

/** Bypassed in JSON and human form, with nothing printed or written as a preview. */
async function assertBypass(html, args, reason, url) {
  const target = join(dir, `bypass-${++fileN}.md`);
  const { code, report } = await json(html, [...args, "--preview-out", target], url);
  assert.equal(code, EXIT_CODES.bypass);
  assert.equal(report.verdict, "bypass");
  assert.equal(report.decision.reason, reason);
  assert.equal(report.optimizedHeaders, null);
  assert.equal(await exists(target), false, "nothing is written");
  assert.ok(report.nextAction.endsWith(`[${reason}]`), report.nextAction);
  assert.doesNotMatch(report.nextAction, /Skipped by core/, "has its own guidance");
  const human = await runFile(html, [...args, "--preview"], url);
  assert.equal(human.code, EXIT_CODES.bypass);
  assert.equal(human.out, "", "nothing is printed");
  return report;
}

describe("defaults are unchanged", () => {
  for (const args of [[], ["--markdown"], ["--user-agent", "curl/8.7.1"], ["--user-agent", "curl/8.7.1", "--markdown"]]) {
    test(`no agent diagnostics for: ${args.join(" ") || "(no options)"}`, async () => {
      const { report } = await json(PAGE, args);
      assert.ok(!("agent" in report));
      for (const extra of [[], ["--verbose"]]) {
        assert.doesNotMatch((await runFile(PAGE, [...args, ...extra])).out, /^Agent|Markdown pref|^ {2}Delivery/m);
      }
    });
  }

  test("a client that is not a reader is still bypassed with the same guidance", async () => {
    for (const extra of [[], ["--markdown"]]) {
      const report = await assertBypass(PAGE, ["--user-agent", "curl/8.7.1", ...extra], "not_reader");
      assert.equal(
        report.nextAction,
        "Skipped by policy: --user-agent is not a recognized reader (ChatGPT-User, Claude-User, Perplexity-User); re-run with one. [not_reader]",
      );
    }
  });

  test("a reader gets the same decision and output with the new options", async () => {
    const { report: before } = await json(PAGE, ["--markdown"]);
    const { report } = await json(PAGE, BY_ACCEPT);
    const { agent, ...rest } = report;
    assert.deepEqual(rest, before);
    assert.deepEqual(agent, {
      family: "Claude-User", kind: "reader", verification: "claimed", prefersMarkdown: true,
      deliveryMode: "reader", allowCompactHtml: true, allowMarkdown: true, deliveryReason: null,
      simulatedRequestHeaders: ["user-agent", "accept"], acceptSource: "implied_markdown", browserSignalsSimulated: false,
    });
  });
});

describe("usage", () => {
  test("help lists both options", () => {
    assert.match(HELP, /^ {2}--markdown-by-accept {2,}\S/m);
    assert.match(HELP, /^ {2}--accept <value> {2,}\(file\) /m);
  });

  const bad = [
    ["--accept with a URL", ["check", TARGET, "--accept", `text/${SECRET}`], /--accept is only allowed with --file/],
    ["--accept= with a URL", ["check", TARGET, `--accept=text/${SECRET}`], /--accept is only allowed with --file/],
    ["empty --accept", ["check", "--file", "x.html", "--accept", ""], /--accept must be/],
    ["blank --accept", ["check", "--file", "x.html", "--accept", "  "], /--accept must be/],
    ["missing --accept value", ["check", "--file", "x.html", "--accept"], /--accept requires a value/],
    ["long --accept", ["check", "--file", "x.html", "--accept", SECRET.padEnd(1025, "x")], /--accept must be/],
    ["repeated --accept", ["check", "--file", "x.html", "--accept", SECRET, "--accept", SECRET], /--accept given more than once/],
    ["--markdown-by-accept with a value", ["check", TARGET, "--markdown-by-accept=1"], /--markdown-by-accept takes no value/],
    ...["\r", "\n", "\0", "\t", "\u001b", "\u007f", "\u0085", "\u2028"].map(c => [
      `--accept with ${JSON.stringify(c)}`, ["check", "--file", "x.html", "--accept", `text/html${c}${SECRET}`], /--accept must be/,
    ]),
  ];
  for (const [name, argv, message] of bad) {
    test(`${name} -> exit 5 without echoing the value`, async () => {
      const human = await capture(argv);
      assert.equal(human.code, EXIT_CODES.usage);
      assert.equal(human.out, "");
      assert.match(human.err, message);
      const machine = await capture([...argv.slice(0, 1), "--json", ...argv.slice(1)]);
      assert.equal(machine.code, EXIT_CODES.usage);
      assert.match(machine.report.error.message, message);
      for (const text of [human.err, machine.out]) assert.ok(!text.includes(SECRET), text);
    });
  }

  test("--accept takes up to 1024 characters", async () => {
    const { code } = await json(PAGE, ["--accept", "text/html".padEnd(1024, ",")]);
    assert.equal(code, EXIT_CODES.pass);
  });
});

describe("local classification", () => {
  const cases = [
    ["Claude-User/1.0", "Claude-User", "reader"],
    ["Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://openai.com/bot)", "ChatGPT-User", "reader"],
    ["Perplexity-User/1.0", "Perplexity-User", "reader"],
    ["Google-GeminiNotebook/1.0", "Google-GeminiNotebook", "fetcher"],
    ["Google-NotebookLM", "Google-GeminiNotebook", "fetcher"],
    ["MistralAI-User/1.0", "MistralAI-User", "fetcher"],
    ["Claude-Agent/1.0", "Claude-Agent", "browser"],
    ["OAI-SearchBot/1.0", "OAI-SearchBot", "search"],
    ["GPTBot/1.2", "GPTBot", "training"],
    ["curl/8.7.1", null, "unknown"],
    ["Google-GeminiNotebook/1.0 MistralAI-User/1.0", null, "unknown"],
    ["GPTBot/1.2 OAI-SearchBot/1.0", null, "unknown"],
  ];
  for (const [userAgent, family, kind] of cases) {
    test(`${userAgent} -> ${family} (${kind})`, async () => {
      const agent = await agentOf(["--user-agent", userAgent, "--accept", "text/markdown"]);
      assert.deepEqual(Object.keys(agent), AGENT_KEYS);
      assert.equal(agent.family, family);
      assert.equal(agent.kind, kind);
      assert.equal(agent.verification, family === null ? "unknown" : "claimed", "headers alone never verify");
    });
  }

  for (const [accept, expected] of [
    ["text/markdown", true],
    ["text/markdown;q=0.9, text/html;q=0.8", true],
    ["text/markdown, */*", true],
    ["text/html, text/markdown", false],
    ["text/html", false],
    ["*/*", false],
    ["text/markdown;q=0", false],
    ["text/markdown;q=2", false],
    ['text/markdown, "', false],
  ]) {
    test(`Accept: ${accept} -> prefersMarkdown ${expected}`, async () => {
      assert.equal((await agentOf(["--accept", accept])).prefersMarkdown, expected);
      const { report } = await json(PAGE, [...BY_ACCEPT, "--user-agent", "curl/8.7.1", "--accept", accept]);
      assert.equal(report.agent.prefersMarkdown, expected);
      assert.equal(report.verdict, expected ? "pass" : "bypass");
    });
  }

  test("--accept alone reports the agent but enables nothing", async () => {
    const reader = await json(PAGE, ["--accept", "text/markdown"]);
    assert.equal(reader.code, EXIT_CODES.pass);
    assert.ok(!("markdown" in reader.report) && !("format" in reader.report.decision));
    assert.deepEqual([reader.report.agent.deliveryMode, reader.report.agent.allowMarkdown], ["reader", false]);
    const other = await assertBypass(PAGE, ["--accept", "text/markdown", "--user-agent", "curl/8.7.1"], "not_reader");
    assert.deepEqual([other.agent.deliveryMode, other.agent.deliveryReason], ["none", "not_reader"]);
    assert.doesNotMatch(other.nextAction, /--markdown-by-accept/);
  });

  test("a reader whose Accept prefers HTML gets compact HTML, for that reason", async () => {
    for (const html of [PAGE, TOO_DEEP]) {
      const { code, report } = await json(html, ["--markdown", "--accept", "text/html"]);
      assert.equal(code, EXIT_CODES.review);
      assert.equal(report.decision.format, "html");
      assert.equal(report.markdown.fallbackReason, "markdown_not_preferred");
    }
    const { out } = await runFile(PAGE, ["--markdown", "--accept", "text/html"]);
    assert.match(flat(out), /Delivery reader: compact HTML Response/);
    assert.match(flat(out), /Accept does not prefer Markdown, so it gets compact HTML\./);
    assert.doesNotMatch(out, /conversion fell back/);
  });
});

describe("--markdown --markdown-by-accept: clients that are not named readers", () => {
  for (const userAgent of ["curl/8.7.1", "CustomAgent/1.0", "Google-GeminiNotebook/1.0"]) {
    const args = [...BY_ACCEPT, "--user-agent", userAgent];

    test(`${userAgent} that prefers Markdown -> pass, Markdown`, async () => {
      for (const accept of [[], ["--accept", "text/markdown"], ["--accept", "text/markdown;q=0.9, text/html;q=0.8"]]) {
        const { code, report } = await json(PAGE, [...args, ...accept]);
        assert.equal(code, EXIT_CODES.pass);
        assert.equal(report.decision.format, "markdown");
        assert.equal(report.markdown.served, true);
        assert.equal(report.optimizedHeaders["content-type"], "text/markdown; charset=utf-8");
        assert.deepEqual(
          [report.agent.deliveryMode, report.agent.allowCompactHtml, report.agent.allowMarkdown, report.agent.deliveryReason],
          ["markdown_only", false, true, null],
        );
      }
      const target = join(dir, `served-${++fileN}.md`);
      const { out } = await runFile(PAGE, [...args, "--preview", "--preview-out", target]);
      assert.equal(out, markdownOf(PAGE));
      assert.equal(await readFile(target, "utf8"), out);
    });

    test(`${userAgent} that does not prefer Markdown -> bypass`, async () => {
      for (const accept of ["text/html", "text/html, text/markdown", "*/*", "text/markdown;;"]) {
        const report = await assertBypass(PAGE, [...args, "--accept", accept], "markdown_not_preferred");
        assert.equal(report.agent.deliveryMode, "none");
        assert.equal(report.agent.deliveryReason, "markdown_not_preferred");
      }
    });

    test(`${userAgent} never gets compact HTML when Markdown is not possible`, async () => {
      for (const [html, url, reason, outcome, guidance] of [
        [TOO_DEEP, TARGET, "markdown_unavailable", "fallback", /original HTML, never to compact HTML/],
        [PAGE, LONG_TARGET, "no_change", "unchanged", /Markdown would not shrink this page.*never gets compact HTML/],
      ]) {
        assert.ok(compactOf(html).length < html.length, "compact HTML was possible");
        const report = await assertBypass(html, args, reason, url);
        assert.equal(report.agent.deliveryMode, "markdown_only");
        assert.equal(report.decision.outcome, outcome);
        assert.equal(report.decision.format, null);
        assert.equal(report.markdown.served, false);
        assert.equal(report.markdown.fallbackReason, reason);
        assert.match(report.nextAction, guidance);
      }
    });
  }

  test("check() hands back no output on a fallback", async () => {
    const plan = {
      mode: "url", url: new URL(TARGET), headers: [], simulated: false, userAgent: "curl/8.7.1", timeoutMs: 1000, maxBytes: 1 << 20,
      markdown: true, markdownByAccept: true,
      assertions: { expectText: [], forbidText: [], expectLink: [], expectCanonical: [], expectForm: [], expectTool: [], verifiedEquivalents: [] },
    };
    const { report, transformedOutput } = await check(plan, { fetch: async () => new Response(TOO_DEEP, { headers: PUBLIC }) });
    assert.equal(report.decision.reason, "markdown_unavailable");
    assert.equal(transformedOutput, null);
  });

  for (const [userAgent, reason] of [
    ["Claude-Agent/1.0", "interactive_agent"],
    ["ChatGPT-Agent/1.0", "interactive_agent"],
    ["OAI-SearchBot/1.0", "crawler_not_eligible"],
    ["GPTBot/1.2", "crawler_not_eligible"],
    ["Google-GeminiNotebook/1.0 MistralAI-User/1.0", "ambiguous_agent"],
  ]) {
    test(`${userAgent} -> bypass, ${reason}`, async () => {
      const report = await assertBypass(PAGE, [...BY_ACCEPT, "--user-agent", userAgent, "--accept", "text/markdown"], reason);
      assert.deepEqual(
        [report.agent.deliveryMode, report.agent.allowCompactHtml, report.agent.allowMarkdown, report.agent.deliveryReason],
        ["none", false, false, reason],
      );
    });
  }

  test("without --markdown it changes nothing, and says what is missing", async () => {
    const args = ["--markdown-by-accept", "--user-agent", "curl/8.7.1", "--accept", "text/markdown"];
    const report = await assertBypass(PAGE, args, "not_reader");
    assert.ok(!("markdown" in report));
    assert.deepEqual([report.agent.prefersMarkdown, report.agent.deliveryMode, report.agent.deliveryReason], [true, "none", "not_reader"]);
    assert.match(report.nextAction, /--markdown-by-accept has no effect without --markdown/);
    assert.match(flat((await runFile(PAGE, args)).out), /add --markdown to check Markdown/);
    assert.equal((await json(PAGE, ["--markdown-by-accept"])).report.decision.outcome, "optimized", "readers are unaffected");
  });
});

describe("the simulated local request is spelled out", () => {
  const LIMITS = "Limits No Sec-Fetch-* or Signature-* headers simulated; only listed crawlers are excluded by User-Agent alone.";
  const IMPLIED = "Local headers User-Agent, Accept (implied text/markdown by --markdown)";
  const EXPLICIT = "Local headers User-Agent, Accept (from --accept)";
  const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

  for (const [name, userAgent] of [
    ["a browser-like User-Agent", CHROME],
    ["an unlisted crawler", "Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)"],
  ]) {
    test(`${name} is not rejected on its User-Agent alone`, async () => {
      const args = [...BY_ACCEPT, "--user-agent", userAgent];
      const acceptValue = "text/markdown;q=0.9, text/plain;q=0.123";
      for (const [accept, source, shown] of [[[], "implied_markdown", IMPLIED], [["--accept", acceptValue], "explicit", EXPLICIT]]) {
        const { code, out, report } = await json(PAGE, [...args, ...accept]);
        assert.equal(code, EXIT_CODES.pass);
        assert.equal(report.verdict, "pass");
        assert.equal(report.decision.format, "markdown");
        assert.equal(report.agent.deliveryMode, "markdown_only");
        assert.deepEqual(report.agent.simulatedRequestHeaders, ["user-agent", "accept"]);
        assert.equal(report.agent.acceptSource, source);
        assert.equal(report.agent.browserSignalsSimulated, false);
        assert.match(report.nextAction, /anonymous non-navigating Markdown request \(User-Agent and Accept only, without browser Sec-Fetch-\* headers\)/);
        const outputs = [out];
        for (const extra of [[], ["--verbose"]]) {
          const human = await runFile(PAGE, [...args, ...accept, ...extra]);
          assert.equal(human.code, EXIT_CODES.pass);
          for (const text of [shown, LIMITS, "anonymous non-navigating Markdown request"]) assert.ok(flat(human.out).includes(text), human.out);
          for (const line of human.out.split("\n")) assert.ok(line.length <= 80, `too wide: ${line}`);
          outputs.push(human.out);
        }
        for (const text of outputs) assert.doesNotMatch(text, /Mozilla|Chrome|Yandex|0\.123|text\/plain/);
      }
    });
  }

  test("without an Accept header only the User-Agent is listed", async () => {
    const args = ["--markdown-by-accept"];
    const agent = await agentOf(args);
    assert.deepEqual(agent.simulatedRequestHeaders, ["user-agent"]);
    assert.equal(agent.acceptSource, "none");
    assert.equal(agent.browserSignalsSimulated, false);
    assert.match(flat((await runFile(PAGE, args)).out), /Local headers User-Agent only Identity/);
  });

  test("the limits and the next-step note are for markdown_only clients", async () => {
    for (const args of [BY_ACCEPT, ["--accept", "text/markdown"], [...BY_ACCEPT, "--user-agent", "GPTBot/1.2"]]) {
      const { out } = await runFile(PAGE, args);
      assert.match(out, /^ {2}Local headers/m);
      assert.doesNotMatch(out, /^ {2}Limits|non-navigating/m);
    }
  });
});

describe("forms and tools for a client that only gets Markdown", () => {
  const FORM = '<form action="/quote" method="get" toolname="get_quote"><label for="s">Seats</label><input id="s" name="s"><button type="submit">Quote</button></form>';
  // Core never lists a POST form as a Markdown action, so this one is always left out.
  const POST_FORM = '<form action="/order" method="post"><label for="p">Plan</label><input id="p" name="p"><button type="submit">Order</button></form>';
  const withForms = (html, ...forms) => html.replace("</main>", `${forms.join("")}</main>`);
  // So small that Markdown, with its Actions section, is larger than the compact HTML.
  const FORM_PAGE = withForms(PAGE, FORM);
  // Enough markup that Markdown is the smallest, so named readers get it too.
  const GET_PAGE = withForms(page(40), FORM);
  const MIXED_PAGE = withForms(page(40), FORM, POST_FORM);
  const MARKDOWN_ONLY = [...BY_ACCEPT, "--user-agent", "curl/8.7.1"];
  const EXPECT_FORM = ["--expect-form", "GET:/quote"];
  const EXPECT_TOOL = ["--expect-tool", "get_quote"];
  const EXPECT_ACTIONS = ["--expect-action", "GET:/quote", "--expect-action", "get_quote"];
  const READER = ["--markdown", "--user-agent", "Claude-User/1.0"];
  const VERIFIED = ["--verified-equivalent", "get_quote"];
  const LINK = ["--expect-link", "/docs/cancel"];
  const formFails = { kind: "expect-form", target: "GET:/quote", ok: false, reason: "form_not_in_markdown" };
  const tool = (ok, reason) => ({ kind: "expect-tool", target: "get_quote", ok, reason });
  const link = (target, ok, reason) => ({ kind: "expect-link", target, ok, reason });
  const actionsPass = ["GET:/quote", "get_quote"].map(target => (
    { kind: "expect-action", target, ok: true, reason: "action_contract_kept_in_markdown" }));
  const omitsForms = report => report.findings.find(f => f.code === "markdown_omits_forms");
  const blocks = report => report.findings.filter(f => f.severity === "block").map(f => f.code);

  for (const [name, args, assertions, blocked] of [
    ["--expect-form fails", EXPECT_FORM, [formFails], ["missing_required_form"]],
    ["--expect-tool fails", EXPECT_TOOL, [tool(false, "tool_not_in_markdown")], ["missing_required_tool"]],
    ["a passing link alone does not verify a tool", [...EXPECT_TOOL, ...LINK],
      [link("/docs/cancel", true, "markdown_link_found"), tool(false, "tool_not_in_markdown")], ["missing_required_tool"]],
    ["a verified equivalent for another tool does not count", [...EXPECT_TOOL, ...LINK, "--verified-equivalent", "other"],
      [link("/docs/cancel", true, "markdown_link_found"), tool(false, "tool_not_in_markdown")], ["missing_required_tool"]],
    ["a form is not an equivalent", [...EXPECT_FORM, ...EXPECT_TOOL, ...VERIFIED],
      [formFails, tool(false, "equivalent_not_present")], ["missing_required_form", "missing_required_tool"]],
    ["a missing link is not an equivalent", [...EXPECT_TOOL, ...VERIFIED, "--expect-link", "/gone"],
      [link("/gone", false, "no_markdown_link"), tool(false, "equivalent_not_present")], ["missing_required_tool"]],
  ]) {
    test(`${name} -> blocked`, async () => {
      const { code, report } = await json(FORM_PAGE, [...MARKDOWN_ONLY, ...args]);
      assert.equal(code, EXIT_CODES.blocked);
      assert.equal(report.verdict, "blocked");
      assert.equal(report.decision.format, "markdown");
      assert.deepEqual(report.assertions, assertions);
      assert.deepEqual(blocks(report), blocked);
      for (const f of report.findings) {
        if (f.severity === "block") assert.match(f.message, /Markdown omits forms.*markdown_only clients never receive compact HTML/);
      }
      const human = await runFile(FORM_PAGE, [...MARKDOWN_ONLY, ...args]);
      assert.equal(human.code, EXIT_CODES.blocked);
      assert.match(flat(human.out), /Blocked - Required (?:form|tool) /);
    });
  }

  test("a verified equivalent with a passing Markdown link satisfies the tool", async () => {
    const { code, report } = await json(FORM_PAGE, [...MARKDOWN_ONLY, ...EXPECT_TOOL, ...VERIFIED, ...LINK]);
    assert.equal(code, EXIT_CODES.pass);
    assert.deepEqual(report.assertions, [link("/docs/cancel", true, "markdown_link_found"), tool(true, "verified_plain_html_equivalent")]);
    assert.deepEqual(blocks(report), []);
  });

  test("a tool the page never had passes through its verified link too", async () => {
    const { code, report } = await json(PAGE, [...MARKDOWN_ONLY, ...EXPECT_TOOL, "--expect-tool", "other", ...VERIFIED, ...LINK]);
    assert.equal(code, EXIT_CODES.blocked);
    assert.deepEqual(report.assertions.slice(1).map(a => [a.target, a.reason]), [
      ["get_quote", "verified_plain_html_equivalent"], ["other", "tool_not_in_markdown"],
    ]);
    assert.deepEqual(blocks(report), ["missing_required_tool"]);
  });

  test("findings never describe compact HTML the client cannot get", async () => {
    const { report } = await json(FORM_PAGE, [...MARKDOWN_ONLY, ...EXPECT_TOOL]);
    assert.equal(
      report.findings.find(f => f.code === "markdown_omits_forms")?.message,
      "Markdown has no forms, and markdown_only clients never receive compact HTML.",
    );
    assert.ok(!report.findings.some(f => f.code === "declarative_tool_result_unverified"));
  });

  test("a known reader can still fetch compact HTML, so the same checks pass", async () => {
    const args = [...READER, ...EXPECT_FORM, ...EXPECT_TOOL];
    const { code, report } = await json(MIXED_PAGE, args);
    const byAccept = await json(MIXED_PAGE, [...args, "--markdown-by-accept"]);
    assert.deepEqual([report.decision.format, byAccept.report.decision.format], ["markdown", "markdown"]);
    assert.deepEqual([code, byAccept.code], [EXIT_CODES.pass, EXIT_CODES.pass]);
    assert.deepEqual(report.assertions.map(a => [a.ok, a.reason]), [[true, "visible_form_found"], [true, "declarative_form_tool"]]);
    assert.deepEqual(byAccept.report.assertions, report.assertions);
    assert.deepEqual(byAccept.report.findings, report.findings);
    assert.match(report.findings.find(f => f.code === "markdown_omits_forms").message, /describe the compact HTML only/);
  });

  for (const [name, html] of [["a small page", FORM_PAGE], ["a larger page", GET_PAGE]]) {
    test(`--expect-action passes for a GET form that Markdown lists as an action, on ${name}`, async () => {
      const { code, report } = await json(html, [...MARKDOWN_ONLY, ...EXPECT_ACTIONS]);
      assert.equal(code, EXIT_CODES.pass);
      assert.deepEqual([report.verdict, report.decision.format, report.agent.deliveryMode], ["pass", "markdown", "markdown_only"]);
      assert.deepEqual(report.assertions, actionsPass);
      assert.deepEqual(report.findings.filter(f => f.severity !== "info"), []);
    });
  }

  test("a GET form listed as an action is a form for a named reader, but only an action for markdown_only", async () => {
    const args = [...EXPECT_ACTIONS, ...EXPECT_FORM, ...EXPECT_TOOL];
    const reader = await json(GET_PAGE, [...READER, ...args]);
    assert.equal(reader.code, EXIT_CODES.pass);
    assert.equal(reader.report.decision.format, "markdown");
    assert.deepEqual(reader.report.assertions, [
      { kind: "expect-form", target: "GET:/quote", ok: true, reason: "visible_form_found" },
      tool(true, "declarative_form_tool"),
      ...actionsPass,
    ]);
    assert.equal(omitsForms(reader.report), undefined, "Markdown leaves no form out");

    const { code, report } = await json(GET_PAGE, [...MARKDOWN_ONLY, ...args]);
    assert.equal(code, EXIT_CODES.blocked);
    assert.deepEqual([report.decision.format, report.agent.deliveryMode], ["markdown", "markdown_only"]);
    assert.deepEqual(report.assertions, [formFails, tool(false, "tool_not_in_markdown"), ...actionsPass]);
    assert.deepEqual(blocks(report), ["missing_required_form", "missing_required_tool"]);
    assert.match(report.findings.find(f => f.code === "missing_required_form").message, /use --expect-action instead/);
  });

  test("a POST form has no action in Markdown, and markdown_only clients are told so", async () => {
    const kept = await json(MIXED_PAGE, [...MARKDOWN_ONLY, ...EXPECT_ACTIONS]);
    assert.equal(kept.code, EXIT_CODES.pass);
    assert.equal(kept.report.decision.format, "markdown");
    assert.deepEqual(kept.report.assertions, actionsPass, "the GET form next to it is unaffected");
    const { severity, message } = omitsForms(kept.report);
    assert.equal(severity, "info");
    assert.match(message, /^Markdown has no forms, and markdown_only clients never receive compact HTML\. It offers no action for 1 visible form that /);
    assert.doesNotMatch(message, /describe the compact HTML only/);

    for (const target of ["POST:/order", "/order"]) {
      const { code, report } = await json(MIXED_PAGE, [...MARKDOWN_ONLY, "--expect-action", target]);
      assert.equal(code, EXIT_CODES.blocked);
      assert.deepEqual([report.verdict, report.decision.format], ["blocked", "markdown"]);
      assert.deepEqual(report.assertions, [{ kind: "expect-action", target, ok: false, reason: "action_unsupported_method" }]);
    }
  });

  test("on a tiny page Markdown only has to beat the original for markdown_only, but the compact HTML for a reader", async () => {
    const [original, compact, markdown] = [FORM_PAGE, compactOf(FORM_PAGE), markdownOf(FORM_PAGE)].map(text => Buffer.byteLength(text));
    assert.ok(compact < markdown && markdown < original, `${compact} < ${markdown} < ${original}`);

    const only = await json(FORM_PAGE, [...MARKDOWN_ONLY, "--expect-action", "GET:/quote"]);
    assert.equal(only.code, EXIT_CODES.pass);
    assert.deepEqual([only.report.decision.format, only.report.decision.bytesBefore, only.report.decision.bytesAfter], ["markdown", original, markdown]);
    assert.deepEqual([only.report.markdown.served, only.report.markdown.htmlBytesAfter], [true, compact]);
    assert.deepEqual(only.report.assertions, actionsPass.slice(0, 1));

    const reader = await json(FORM_PAGE, [...READER, "--expect-action", "GET:/quote"]);
    assert.equal(reader.code, EXIT_CODES.review);
    assert.deepEqual([reader.report.decision.format, reader.report.decision.bytesBefore, reader.report.decision.bytesAfter], ["html", original, compact]);
    assert.deepEqual([reader.report.markdown.served, reader.report.markdown.fallbackReason], [false, "not_smaller"]);
    assert.deepEqual(reader.report.findings.filter(f => f.severity !== "info").map(f => [f.code, f.severity]), [["markdown_fallback_to_html", "review"]]);
    assert.deepEqual(reader.report.assertions, [{ kind: "expect-action", target: "GET:/quote", ok: true, reason: "action_contract_kept" }]);
  });
});

describe("URL mode (injected fetch)", () => {
  test("sends one GET with only the User-Agent, and reads an eligible body", async () => {
    for (const userAgent of ["curl/8.7.1", "Claude-User/1.0"]) {
      const calls = [];
      const { code, report } = await capture(["check", TARGET, "--json", ...BY_ACCEPT, "--user-agent", userAgent], async (...call) => {
        calls.push(call);
        return new Response(PAGE, { headers: PUBLIC });
      });
      assert.equal(code, EXIT_CODES.pass);
      assert.equal(report.decision.format, "markdown");
      assert.equal(calls.length, 1);
      const [[url, init]] = calls;
      assert.equal(url, TARGET);
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "manual");
      assert.deepEqual(init.headers, { "user-agent": userAgent });
    }
  });

  test("the body of a request that is not eligible is never read", async () => {
    for (const [args, userAgent, reason] of [
      [["--markdown-by-accept"], "curl/8.7.1", "not_reader"],
      [["--markdown"], "curl/8.7.1", "not_reader"],
      [BY_ACCEPT, "GPTBot/1.2", "crawler_not_eligible"],
    ]) {
      let pulled = 0;
      const body = new ReadableStream({ pull() { pulled++; } }, { highWaterMark: 0 });
      const { code, report } = await capture(["check", TARGET, "--json", ...args, "--user-agent", userAgent], async () => new Response(body, { headers: PUBLIC }));
      assert.equal(code, EXIT_CODES.bypass);
      assert.equal(report.decision.reason, reason);
      assert.equal(pulled, 0);
    }
  });

  test("fetchTarget() without eligibilityOptions keeps the reader-only gate", async () => {
    const request = new Request(TARGET, { headers: { "user-agent": "curl/8.7.1", accept: "text/markdown" } });
    const opts = {
      request, paths: ["/pricing"], userAgent: "curl/8.7.1", timeoutMs: 1000, maxBytes: 1 << 20,
      fetch: async () => new Response(PAGE, { headers: PUBLIC }),
    };
    assert.equal((await fetchTarget(new URL(TARGET), opts)).kind, "ineligible");
    const eligibilityOptions = { markdown: true, markdownByAccept: true };
    assert.equal((await fetchTarget(new URL(TARGET), { ...opts, eligibilityOptions })).kind, "eligible");
  });

  test("a network error still reports the local classification", async () => {
    const { code, report } = await capture(["check", TARGET, "--json", ...BY_ACCEPT], async () => { throw new Error(SECRET); });
    assert.equal(code, EXIT_CODES.error);
    assert.equal(report.agent.family, "Claude-User");
  });
});

describe("privacy and formatting", () => {
  test("User-Agent and Accept values never reach any output", async () => {
    for (const userAgent of [`${SECRET}/1.0`, `Claude-User/1.0 (${SECRET})`, `Claude-Agent/${SECRET}`, `GPTBot/1.0 MistralAI-User/${SECRET}`]) {
      for (const accept of ["text/markdown", "text/html", "not an accept"]) {
        for (const html of [PAGE, TOO_DEEP]) {
          for (const mode of [["--json"], [], ["--verbose"], ["--preview"]]) {
            const args = [...BY_ACCEPT, "--user-agent", userAgent, "--accept", `${accept};note=${SECRET}`, ...mode];
            const { out, err } = await runFile(html, args);
            assert.ok(!`${out}${err}`.includes(SECRET), `leak: ${args.join(" ")}\n${out}${err}`);
          }
        }
      }
    }
  });

  test("the Agent section shows identity, preference and delivery within 80 columns", async () => {
    for (const [userAgent, accept, html, expected] of [
      ["curl/8.7.1", "text/markdown", PAGE, "Identity unknown (unknown, unknown) Markdown pref yes Delivery markdown_only: Markdown or original HTML, never compact HTML"],
      ["Google-NotebookLM", "text/markdown", TOO_DEEP, "Identity Google-GeminiNotebook (fetcher, claimed) Markdown pref yes Delivery markdown_only:"],
      ["Claude-User/1.0", "text/markdown", PAGE, "Identity Claude-User (reader, claimed) Markdown pref yes Delivery reader: Markdown if it converts"],
      ["curl/8.7.1", "text/html", PAGE, "Markdown pref no Delivery none: original HTML (markdown_not_preferred)"],
      ["Claude-Agent/1.0", "text/markdown", PAGE, "Identity Claude-Agent (browser, claimed) Markdown pref yes Delivery none: original HTML (interactive_agent)"],
    ]) {
      for (const extra of [[], ["--verbose"]]) {
        const { out } = await runFile(html, [...BY_ACCEPT, "--user-agent", userAgent, "--accept", accept, ...extra]);
        assert.match(out, /^Agent \(local classification\)$/m);
        assert.ok(flat(out).includes(expected), out);
        for (const line of out.split("\n")) assert.ok(line.length <= 80, `too wide: ${line}`);
      }
    }
  });

  test("the Agent section is sanitized", async () => {
    const { report } = await json(PAGE, ["--user-agent", "curl/8.7.1", "--accept", "text/html"]);
    const hostile = "\u001b[31mx\u0007<b>https://evil.example/a";
    const out = formatHuman({ ...report, agent: { ...report.agent, family: hostile, kind: hostile, verification: hostile, deliveryReason: hostile } });
    assert.doesNotMatch(out, /[\u001b\u0000-\u0008\u000b-\u001f\u007f-\u009f]|https?:|<b>/);
  });

  test("page text in a report cannot reorder or split its line", () => {
    assert.equal(sanitize("a\u202eb\u2066c\u200fd\u061ce\u2028f\u2029\n\tg"), "abcde f g");
    assert.equal(sanitize("\u05e9\u05dc\u05d5\u05dd caf\u00e9 \u{1f600}"), "\u05e9\u05dc\u05d5\u05dd caf\u00e9 \u{1f600}");
  });
});

describe("--markdown-for-readers", () => {
  const FOR_READERS = ["--markdown", "--markdown-for-readers"];

  test("help lists --markdown-for-readers and rejects a value", async () => {
    assert.match(HELP, /^ {2}--markdown-for-readers {2,}\S/m);
    const bad = await capture(["check", TARGET, "--markdown-for-readers=1"]);
    assert.equal(bad.code, EXIT_CODES.usage);
    assert.match(bad.err, /--markdown-for-readers takes no value/);
  });

  test("ChatGPT-User (Accept: text/html), Claude-User (Accept: */*), and default reader without Accept get Markdown", async () => {
    for (const [ua, extra] of [
      ["ChatGPT-User/1.0", ["--accept", "text/html,application/xhtml+xml"]],
      ["Claude-User/1.0", ["--accept", "*/*"]],
      ["Perplexity-User/1.0", []],
    ]) {
      const { code, report } = await json(PAGE, [...FOR_READERS, "--user-agent", ua, ...extra]);
      assert.equal(code, EXIT_CODES.pass, `${ua} ${extra.join(" ")}`);
      assert.equal(report.decision.format, "markdown");
      assert.equal(report.markdown.served, true);
      assert.equal(report.optimizedHeaders["content-type"], "text/markdown; charset=utf-8");
      assert.equal(report.agent.markdownForReaders, true);
      assert.equal(report.agent.rejectsMarkdown, false);
      assert.equal(report.agent.prefersMarkdown, false);
      if (extra.length === 0) assert.equal(report.agent.acceptSource, "none");
      const human = await runFile(PAGE, [...FOR_READERS, "--user-agent", ua, ...extra]);
      assert.match(flat(human.out), /Delivery reader: Markdown if it converts and is smaller, else compact HTML/);
    }
  });

  test("Claude-User with Accept: text/markdown;q=0 or malformed Accept falls back to compact HTML", async () => {
    for (const accept of ["text/markdown;q=0", "text/markdown;;"]) {
      const { code, report } = await json(PAGE, [...FOR_READERS, "--user-agent", "Claude-User/1.0", "--accept", accept]);
      assert.equal(code, EXIT_CODES.review, accept);
      assert.equal(report.decision.format, "html", accept);
      assert.equal(report.markdown.served, false, accept);
      assert.equal(report.markdown.fallbackReason, "markdown_not_preferred", accept);
      assert.equal(report.agent.markdownForReaders, true);
      assert.equal(report.agent.rejectsMarkdown, true);
    }
  });

  test("conversion failure with Accept: text/html reports the real conversion failure reason, not markdown_not_preferred", async () => {
    const { code, report } = await json(TOO_DEEP, [...FOR_READERS, "--user-agent", "ChatGPT-User/1.0", "--accept", "text/html"]);
    assert.equal(code, EXIT_CODES.review);
    assert.equal(report.decision.format, "html");
    assert.equal(report.markdown.served, false);
    assert.notEqual(report.markdown.fallbackReason, "markdown_not_preferred");
  });

  test("unnamed client with Accept: */* is still bypassed even with --markdown-by-accept", async () => {
    const report = await assertBypass(
      PAGE,
      [...FOR_READERS, "--markdown-by-accept", "--user-agent", "curl/8.7.1", "--accept", "*/*"],
      "markdown_not_preferred",
    );
    assert.equal(report.agent.deliveryMode, "none");
  });

  test("without --markdown, --markdown-for-readers serves compact HTML", async () => {
    const { code, report } = await json(PAGE, ["--markdown-for-readers", "--user-agent", "ChatGPT-User/1.0", "--accept", "text/html"]);
    assert.equal(code, EXIT_CODES.pass);
    assert.equal("markdown" in report, false);
    assert.equal(report.agent.allowMarkdown, false);
  });
});
