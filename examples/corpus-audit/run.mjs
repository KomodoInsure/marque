#!/usr/bin/env node
// Runs every page of the corpus through core and `marque check`, and compares
// the result with what the page says it should be.
//
//   node examples/corpus-audit/run.mjs [--json] [--page <id>] [--show]
//
// Offline and dependency-free. Exits with 1 when a page does not match, and with
// 2 for bad arguments. --show prints the Markdown of the pages it ran.
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeMarkdownAssertions, extractDocument, normalizeText } from "../../cli/analyze.mjs";
import { runCheck } from "../../cli/check.mjs";
import { extractActions, htmlToMarkdown, optimize, optimizeHtml } from "../../core/index.mjs";
import { inspectMarkdown } from "../../core/markdown.mjs";
import { PAGES } from "./pages/index.mjs";

const bytes = text => Buffer.byteLength(text, "utf8");
const percent = (before, after) => (before === 0 ? 0 : Math.round((1 - after / before) * 1000) / 10);
const sorted = list => [...list].sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** What a named reader gets for the page: core's decision and the body. */
async function serve(page, accept) {
  let decision;
  const request = new Request(page.url, { headers: { "user-agent": "Claude-User/1.0", accept } });
  const response = new Response(page.html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
  const served = await optimize(request, response, [new URL(page.url).pathname], { markdown: true, onDecision: d => (decision = d) });
  return { ...decision, body: await served.text() };
}

/** `marque check` on the page, with its facts and links as assertions. */
async function check(page, file, markdown) {
  const args = ["check", "--file", file, "--public", "--url", page.url, "--json"];
  if (markdown) args.push("--markdown");
  for (const text of page.facts ?? []) args.push("--expect-text", text);
  for (const text of page.forbid ?? []) args.push("--forbid-text", text);
  for (const href of page.links ?? []) args.push("--expect-link", href);
  for (const endpoint of page.actions ?? []) args.push("--expect-action", `GET:${endpoint}`);
  let out = "";
  await runCheck(args, { stdout: { write: s => (out += s) }, stderr: { write: () => {} } });
  const report = JSON.parse(out);
  return {
    verdict: report.verdict,
    reason: report.decision?.reason ?? null,
    review: sorted(report.findings.filter(f => f.severity === "review").map(f => f.code)),
    blocks: sorted(report.findings.filter(f => f.severity === "block").map(f => f.code)),
    failed: report.assertions.filter(a => a.ok === false).map(({ kind, target, reason }) => `${kind} ${target} (${reason})`),
  };
}

/** Audit one page. `problems` lists every difference from what the page expects. */
export async function auditPage(page, dir) {
  const problems = [];
  const expect = (ok, problem) => ok || problems.push(problem);
  const file = join(dir, `${page.id}.html`);
  await writeFile(file, page.html);

  const html = await serve(page, "text/html");
  const compact = optimizeHtml(page.html);
  const forms = extractActions(page.html, { url: page.url });
  const result = {
    id: page.id, stack: page.stack, bytes: bytes(page.html),
    decision: html.reason, html: null, markdown: null, facts: { expected: 0, html: 0, markdown: 0 },
    actions: forms.actions.length, rejected: forms.rejected.map(form => form.reason), gaps: page.gaps ?? [], problems,
  };
  expect(html.reason === (page.decision ?? "optimized"), `core decided ${html.reason}`);
  if (html.reason !== "optimized") {
    expect(html.body === page.html && compact === page.html, "the original was changed");
    const checked = await check(page, file, false);
    expect(checked.verdict === "bypass" && checked.reason === html.reason, `marque check: ${checked.verdict} ${checked.reason}`);
    return result;
  }
  expect(html.body === compact, "optimize and optimizeHtml differ");
  expect(optimizeHtml(compact) === compact, "a second rewrite changes the page");
  expect(same(forms.actions.map(a => a.endpoint), page.actions ?? []), `actions: ${forms.actions.map(a => a.endpoint).join(", ") || "none"}`);
  expect(same(result.rejected, page.rejected ?? []), `rejected forms: ${result.rejected.join(", ") || "none"}`);

  const options = { url: page.url, originalHtml: page.html };
  const converted = inspectMarkdown(compact, options);
  const served = await serve(page, "text/markdown");
  const reason = converted.reason === "ok" && served.format !== "markdown" ? "not_smaller" : converted.reason;
  expect(reason === (page.markdown ?? "ok"), `Markdown: ${reason}`);
  expect(htmlToMarkdown(compact, options) === converted.markdown, "htmlToMarkdown is not deterministic");
  if (served.format === "markdown") expect(served.body === converted.markdown, "optimize and htmlToMarkdown differ");

  // Facts, in what each format shows.
  const markdown = served.format === "markdown" ? served.body : null;
  const shownHtml = extractDocument(compact, { baseUrl: page.url }).text;
  const inMarkdown = text => markdown !== null && analyzeMarkdownAssertions({ markdown, baseUrl: page.url, assertions: { expectText: [text] } })[0].ok;
  for (const text of page.facts ?? []) {
    result.facts.expected++;
    if (shownHtml.includes(normalizeText(text))) result.facts.html++;
    else problems.push(`HTML lost: ${text}`);
    if (markdown === null) continue;
    if (inMarkdown(text)) result.facts.markdown++;
    else problems.push(`Markdown lost: ${text}`);
  }
  if (markdown !== null) for (const line of page.lines ?? []) expect(markdown.includes(line), `Markdown lacks: ${line}`);
  for (const { text } of result.gaps) expect(!inMarkdown(text), `no longer a gap: ${text}`);

  const review = page.findings ?? [];
  for (const [name, checked, codes] of [
    ["check", await check(page, file, false), review],
    ["check --markdown", await check(page, file, true), markdown === null ? [...review, "markdown_fallback_to_html"] : review],
  ]) {
    const noise = checked.review.filter(code => !codes.includes(code));
    const missed = codes.filter(code => !checked.review.includes(code));
    expect(noise.length === 0, `${name}: unexpected ${noise.join(", ")}`);
    expect(missed.length === 0, `${name}: missed ${missed.join(", ")}`);
    expect(checked.blocks.length === 0, `${name}: blocks ${checked.blocks.join(", ")}`);
    for (const failure of checked.failed) problems.push(`${name}: ${failure}`);
    result[name === "check" ? "html" : "markdown"] = { verdict: checked.verdict, review: checked.review };
  }
  result.html = { bytes: html.bytesAfter, saved: percent(html.bytesBefore, html.bytesAfter), ...result.html };
  result.markdown = {
    reason, bytes: markdown === null ? null : served.bytesAfter, saved: markdown === null ? null : percent(served.bytesBefore, served.bytesAfter), ...result.markdown,
  };
  Object.defineProperty(result, "text", { value: markdown, enumerable: false }); // for --show only
  return result;
}

const count = list => Object.fromEntries(sorted(new Set(list)).map(key => [key, list.filter(x => x === key).length]));
const sum = (list, of) => list.reduce((total, x) => total + of(x), 0);

/** Totals over audited pages. Byte savings cover only the pages each format was served for. */
export function summarize(results) {
  const rewritten = results.filter(r => r.html !== null);
  const converted = rewritten.filter(r => r.markdown.bytes !== null);
  const saved = (list, format) => ({
    pages: list.length, before: sum(list, r => r.bytes), after: sum(list, r => r[format].bytes), saved: percent(sum(list, r => r.bytes), sum(list, r => r[format].bytes)),
  });
  return {
    pages: results.length,
    decisions: count(results.map(r => r.decision)),
    html: saved(rewritten, "html"),
    markdown: { ...saved(converted, "markdown"), reasons: count(rewritten.map(r => r.markdown.reason)) },
    verdicts: { html: count(rewritten.map(r => r.html.verdict)), markdown: count(rewritten.map(r => r.markdown.verdict)) },
    review: count(rewritten.flatMap(r => r.html.review)),
    facts: {
      html: `${sum(rewritten, r => r.facts.html)}/${sum(rewritten, r => r.facts.expected)}`,
      markdown: `${sum(converted, r => r.facts.markdown)}/${sum(converted, r => r.facts.expected)}`,
    },
    gaps: sum(results, r => r.gaps.length),
    problems: sum(results, r => r.problems.length),
  };
}

function print(results, summary) {
  const line = cells => cells.map((cell, i) => String(cell).padEnd([30, 9, 9, 28, 9, 9][i])).join(" ").trimEnd();
  const out = [line(["page", "HTML", "Markdown", "result", "check", "check --markdown"])];
  for (const r of results) {
    const saved = format => (r[format]?.saved == null ? "-" : `-${r[format].saved}%`);
    const outcome = r.html === null ? r.decision : r.markdown.reason;
    out.push(line([r.id, saved("html"), saved("markdown"), outcome, r.html?.verdict ?? "bypass", r.markdown?.verdict ?? "bypass"]));
    for (const problem of r.problems) out.push(`    PROBLEM  ${problem}`);
    for (const gap of r.gaps) out.push(`    gap      ${gap.text}: ${gap.why}`);
  }
  const list = counts => Object.entries(counts).map(([key, n]) => `${key} ${n}`).join(", ") || "none";
  const size = ({ pages, before, after, saved }) => `${before} -> ${after} bytes (-${saved}%) on ${pages} pages`;
  out.push(
    "", `Pages        ${summary.pages} (${list(summary.decisions)})`,
    `Compact HTML ${size(summary.html)}`, `Markdown     ${size(summary.markdown)}; ${list(summary.markdown.reasons)}`,
    `Facts kept   HTML ${summary.facts.html}, Markdown ${summary.facts.markdown}; ${summary.gaps} known gaps`,
    `Verdicts     HTML: ${list(summary.verdicts.html)}; Markdown: ${list(summary.verdicts.markdown)}`,
    `Review       ${list(summary.review)}`, `Problems     ${summary.problems}`, "",
  );
  return out.join("\n");
}

async function main(argv) {
  const id = argv.includes("--page") ? argv[argv.indexOf("--page") + 1] : null;
  const unknown = argv.filter(arg => !["--json", "--show", "--page"].includes(arg) && arg !== id);
  const pages = PAGES.filter(page => id === null || page.id === id);
  if (unknown.length > 0 || pages.length === 0) {
    process.stderr.write("usage: node examples/corpus-audit/run.mjs [--json] [--page <id>] [--show]\n");
    return 2;
  }
  const dir = await mkdtemp(join(tmpdir(), "marque-corpus-"));
  try {
    const results = [];
    for (const page of pages) results.push(await auditPage(page, dir));
    const summary = summarize(results);
    process.stdout.write(argv.includes("--json") ? `${JSON.stringify({ summary, pages: results }, null, 2)}\n` : print(results, summary));
    if (argv.includes("--show")) for (const { id: name, text } of results) if (text) process.stdout.write(`\n===== ${name}\n${text}`);
    return summary.problems === 0 ? 0 : 1;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Importing auditPage() or summarize() runs nothing.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main(process.argv.slice(2));
