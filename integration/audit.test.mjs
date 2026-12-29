// End-to-end tests for `marque audit` (cli/audit.mjs).
//
// Offline only: temp files, an injected fetch() and one loopback 127.0.0.1:0
// server. runAudit() runs in-process, and the real CLI runs as a child process
// where the process itself matters: exit codes, stdin and the stdout/stderr split.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { AUDIT_HELP, MAX_MAX_URLS, MAX_SITEMAP_BYTES, MAX_URL_LIST_BYTES, parseSitemap, runAudit } from "../cli/audit.mjs";
import { DEFAULT_USER_AGENT, EXIT_CODES, HELP, runCheck, runCli } from "../cli/check.mjs";
import { DEFAULT_MAX_BYTES } from "../core/policy.mjs";
import * as F from "./check-fixtures/pages.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SITE = "https://site.example";
const ANSI_OR_CONTROL = /[\u001b\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
const PASS_HTML = F.PRICING_HTML;
const REVIEW_HTML = F.LV_ADVERTISED_HTML;
const BYPASS_HTML = F.EMPTY_MOUNT_HTML;

const STOCK_ACTION = {
  path: "/products", title: "Check stock", endpoint: "/api/stock",
  fields: [{ name: "sku", label: "sku", type: "select", required: true, options: [{ value: "desk", label: "desk" }] }],
};

const dir = await mkdtemp(join(tmpdir(), "marque-audit-test-"));
after(() => rm(dir, { recursive: true, force: true }));
let fileN = 0;

async function tempFile(text, name = "input.txt") {
  const path = join(dir, `${++fileN}-${name}`);
  await writeFile(path, text);
  return path;
}

/** A static build: { "a/index.html": html }. */
async function site(files) {
  const root = join(dir, `site-${++fileN}`);
  await mkdir(root);
  for (const [name, html] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), html);
  }
  return root;
}

async function audit(argv, io = {}) {
  let out = "";
  let err = "";
  const code = await runAudit(argv, { ...io, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } });
  return { code, out, err, report: argv.includes("--json") ? JSON.parse(out) : null };
}

const noFetch = () => assert.fail("nothing may be fetched");

/** Run the real CLI, async so that the loopback server keeps serving. */
function cli(args, { input = "", script = "check.mjs" } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/proxy|^NODE_OPTIONS$|^FORCE_COLOR$/i.test(k)));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, "cli", script), ...args], { cwd: ROOT, env: { ...env, NO_COLOR: "1" } });
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", d => (out += d));
    child.stderr.setEncoding("utf8").on("data", d => (err += d));
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
    child.stdin.end(input);
  });
}

/** Undo word wrapping, to match text that may span lines. */
const flat = text => text.replace(/\s+/g, " ");

const urlset = (urls, attrs = 'xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"') =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset ${attrs}>\n${urls.map(u => `<url><loc>${u}</loc><priority>0.5</priority></url>`).join("\n")}\n</urlset>\n`;

const verdicts = report => Object.fromEntries(report.pages.map(p => [p.path, p.verdict]));
const pageOf = (report, path) => report.pages.find(p => p.path === path);

// ---------------------------------------------------------------------------
// Loopback origin

const PUBLIC = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" };
const SECRET = "header-secret-91bc";
const requests = [];
const sitemaps = new Map();
let base;
let active = 0;
let peak = 0;

const server = createServer((req, res) => {
  requests.push({ method: req.method, url: req.url, headers: req.headers });
  const send = (status, headers, body) => {
    res.writeHead(status, headers);
    res.end(body);
  };
  if (sitemaps.has(req.url)) return send(200, { "content-type": "application/xml" }, sitemaps.get(req.url));
  if (req.url.startsWith("/slow/")) {
    peak = Math.max(peak, ++active);
    setTimeout(() => {
      active--;
      send(200, PUBLIC, PASS_HTML);
    }, 40);
    return;
  }
  switch (req.url) {
    case "/pass": case "/pass-2": return send(200, { ...PUBLIC, "x-internal-token": SECRET }, PASS_HTML);
    case "/review": return send(200, PUBLIC, REVIEW_HTML);
    case "/private": return send(200, { ...PUBLIC, "cache-control": "private", "set-cookie": `s=${SECRET}` }, PASS_HTML);
    case "/moved": case "/moved.xml": return send(301, { location: `${base}/pass?token=${SECRET}` }, "");
    case "/hang": return;
    default: return send(404, PUBLIC, "missing");
  }
});

before(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  return new Promise(resolve => server.close(resolve));
});

// ---------------------------------------------------------------------------

describe("--dir", () => {
  test("maps files to paths, ranks them and recommends only passing ones", async () => {
    const root = await site({
      "index.html": PASS_HTML,
      "pricing/index.html": F.SSR_REACT_HTML,
      "pricing.html": BYPASS_HTML, // pricing/index.html wins
      "docs/a b%.html": PASS_HTML,
      "tool.html": REVIEW_HTML,
      "mount.html": BYPASS_HTML,
      "404.html": PASS_HTML,
      "_not-found.html": PASS_HTML,
      "_error/index.html": PASS_HTML,
      "_next/static/x.html": PASS_HTML,
      "docs/_next/x.html": PASS_HTML,
      "notes.txt": "x",
      "_marque/pricing/index.html": PASS_HTML,
      "node_modules/x/index.html": PASS_HTML,
      ".cache/index.html": PASS_HTML,
    });
    await symlink(join(root, "index.html"), join(root, "linked.html"));
    const { code, report } = await audit(["--dir", root, "--public", "--json"], { fetch: noFetch });
    assert.equal(code, EXIT_CODES.pass);
    assert.deepEqual([report.tool, report.verdict, report.mode, report.simulated], ["marque audit", "pass", "dir", true]);
    assert.deepEqual(verdicts(report), { "/": "pass", "/docs/a%20b%25": "pass", "/mount": "bypass", "/pricing": "pass", "/tool": "review" });
    assert.deepEqual(report.counts, { pass: 3, review: 1, blocked: 0, bypass: 1, error: 0 });
    assert.deepEqual(report.recommendedPaths, ["/", "/docs/a%20b%25", "/pricing"]);
    assert.deepEqual([report.input.found, report.input.audited, report.input.duplicates], [9, 5, 1]);
    assert.deepEqual([report.input.skipped.errorPages, report.input.skipped.symlinks], [3, 1]);
    const saved = report.pages.map(p => p.html?.bytesSaved ?? -1);
    assert.deepEqual(saved, [...saved].sort((a, b) => b - a), "most bytes saved first");
    assert.deepEqual([pageOf(report, "/mount").reason, pageOf(report, "/mount").html], ["html_shell", null]);
    assert.equal(pageOf(report, "/tool").topFinding, "js_action_registration_hint");
  });

  test("agrees with marque check on every number", async () => {
    const root = await site({ "pricing.html": PASS_HTML });
    const { report } = await audit(["--dir", root, "--public", "--json", "--markdown"]);
    let out = "";
    await runCheck(["check", "--file", join(root, "pricing.html"), "--public", "--url", "https://example.invalid/pricing", "--markdown", "--json"], { stdout: { write: s => (out += s) } });
    const single = JSON.parse(out);
    const [page] = report.pages;
    assert.equal(page.bytesBefore, single.decision.bytesBefore);
    assert.equal(page.html.bytesAfter, single.markdown.htmlBytesAfter);
    assert.deepEqual([page.markdown.served, page.markdown.bytesAfter, page.markdown.percentSaved], [true, single.markdown.bytesAfter, single.markdown.percentSaved]);
    for (const group of ["rewritten", "passing"]) {
      assert.equal(report.totals[group].html.bytesAfter, page.html.bytesAfter);
      assert.equal(report.totals[group].markdown.bytesAfter, page.markdown.bytesAfter);
    }
  });

  test("the summary has verdicts, totals, findings, pages and a paste-ready block", async () => {
    const root = await site({ "index.html": PASS_HTML, "tool.html": REVIEW_HTML, "mount.html": BYPASS_HTML });
    const { code, out, err } = await audit(["--dir", root, "--public", "--markdown"]);
    assert.deepEqual([code, err], [0, ""]);
    assert.match(out, /^marque audit: PASS \(exit 0\)$/m);
    assert.match(out, /^ {2}pass 1 {3}review 1 {3}blocked 0 {3}bypass 1 {3}error 0$/m);
    assert.match(out, /^ {2}HTML, rewritten .* -> .*% smaller, 2 pages\)$/m);
    assert.match(out, /^ {2}Markdown, passing .* -> .*% smaller, 1 page\)$/m);
    assert.match(out, /^ {2}1 page {5}review {2}js_action_registration_hint$/m);
    assert.match(out, /^ {2}Verdict {2}HTML {5}Markdown {2}Path$/m);
    assert.match(out, /^ {2}bypass {3}- {8}- {9}\/mount \(html_shell\)$/m);
    const block = /^Recommended enrolled paths \(1\)\n(\[[^\]]*\])$/m.exec(out)[1];
    assert.deepEqual(JSON.parse(block), ["/"]);
    assert.match(out, /simulated/);
    assert.ok(out.split("\n").every(line => line.length <= 80), out);
    const plain = (await audit(["--dir", root, "--public"])).out;
    assert.doesNotMatch(plain, /Markdown/);
  });

  test("input errors have fixed codes and no file names", async () => {
    const file = await tempFile("x");
    const empty = await site({ "private-name.txt": "x" });
    for (const [path, expected] of [[join(dir, "private-name"), "dir_not_found"], [file, "dir_not_directory"], [empty, "no_pages"]]) {
      const { code, out, report } = await audit(["--dir", path, "--public", "--json"]);
      assert.deepEqual([code, report.verdict, report.error.code], [4, "error", expected]);
      assert.doesNotMatch(out, /private-name|marque-audit-test/);
    }
  });
});

describe("--urls", () => {
  test("checks a list against a live server with one plain GET each", async () => {
    requests.length = 0;
    const list = await tempFile(`\ufeff# pages\r\n${base}/pass\r\n\r\n  ${base}/review  \n${base}/private\n${base}/moved\n${base}/gone\n${base}/pass\n${base}/pass?x=${SECRET}\n${base}/pass#top\n`);
    const { code, report, out } = await audit(["--urls", list, "--json"]);
    assert.equal(code, 0);
    assert.deepEqual([report.mode, report.simulated], ["urls", false]);
    assert.deepEqual(verdicts(report), { "/pass": "pass", "/review": "review", "/private": "bypass", "/moved": "bypass", "/gone": "bypass" });
    assert.deepEqual(report.recommendedPaths, ["/pass"]);
    const { found, audited, duplicates, skipped } = report.input;
    assert.deepEqual([found, audited, duplicates, skipped.query, skipped.fragment], [8, 5, 1, 1, 1]);
    assert.deepEqual([pageOf(report, "/moved").status, pageOf(report, "/gone").status], [301, 404]);
    assert.deepEqual(requests.map(r => r.url).sort(), ["/gone", "/moved", "/pass", "/private", "/review"], "no redirect is followed and nothing is asked twice");
    for (const { method, headers } of requests) {
      assert.deepEqual([method, headers["user-agent"]], ["GET", DEFAULT_USER_AGENT]);
      assert.deepEqual([headers.cookie, headers.authorization, headers.referer], [undefined, undefined, undefined]);
    }
    assert.ok(!out.includes(base) && !out.includes(SECRET) && !out.includes("127.0.0.1"), out);
  });

  test("one unusable line refuses the list before any request, and is never repeated", async () => {
    for (const [line, message] of [
      [`https://user:${SECRET}@site.example/a`, /line 2: credentials/],
      [`ftp://${SECRET}.example/a`, /line 2: unsupported URL scheme/],
      [`${SECRET}`, /line 2: invalid URL/],
      [`${SITE}/a ${SITE}/${SECRET}`, /line 2: .*whitespace/],
      [`${SITE}/\u001b[31m${SECRET}`, /line 2: .*control/],
    ]) {
      const list = await tempFile(`${SITE}/ok\n${line}\n`);
      const { code, report, out } = await audit(["--urls", list, "--json"], { fetch: noFetch });
      assert.deepEqual([code, report.error.code], [4, "invalid_url_list"]);
      assert.match(report.error.message, message);
      assert.ok(!out.includes(SECRET), out);
    }
  });

  test("missing, oversized, binary and empty lists are input errors", async () => {
    for (const [path, expected] of [
      [join(dir, "nope"), "url_list_not_found"],
      [dir, "url_list_not_regular"],
      [await tempFile("#".repeat(MAX_URL_LIST_BYTES + 1)), "url_list_too_large"],
      [await tempFile(Buffer.from([0xff, 0xfe, 0x00])), "url_list_read_error"],
      [await tempFile("# nothing\n"), "no_pages"],
      [await tempFile(`${SITE}/a?b=1\n`), "no_pages"],
    ]) {
      const { code, report } = await audit(["--urls", path, "--json"], { fetch: noFetch });
      assert.deepEqual([code, report.error.code], [4, expected]);
    }
  });

  test("reads stdin, bounded", async () => {
    const chunks = async function* (...parts) {
      yield* parts;
    };
    const ok = await audit(["--urls", "-", "--json"], { stdin: chunks(`${base}/pa`, Buffer.from("ss\n")) });
    assert.deepEqual([ok.code, ok.report.recommendedPaths], [0, ["/pass"]]);
    const big = await audit(["--urls", "-", "--json"], { stdin: chunks("#".repeat(MAX_URL_LIST_BYTES), "##"), fetch: noFetch });
    assert.deepEqual([big.code, big.report.error.code], [4, "url_list_too_large"]);
  });

  test("a path that fails on one origin is not recommended", async () => {
    const list = await tempFile(`https://a.example/x\nhttps://b.example/x\nhttps://a.example/y\n`);
    const fetch = async href => new Response(PASS_HTML, { headers: href.startsWith("https://b.") ? { ...PUBLIC, "cache-control": "private" } : PUBLIC });
    const { report } = await audit(["--urls", list, "--json"], { fetch });
    assert.deepEqual([report.counts.pass, report.input.origins, report.recommendedPaths], [2, 2, ["/y"]]);
  });

  test("a path on an origin that --max-urls left out is not recommended", async () => {
    const list = await tempFile("https://a.example/x\nhttps://a.example/y\nhttps://b.example/x\nhttps://b.example/z\n");
    const io = { fetch: async () => new Response(PASS_HTML, { headers: PUBLIC }) };
    const args = ["--urls", list, "--max-urls", "2"];
    const { report } = await audit([...args, "--json"], io);
    assert.deepEqual([report.counts.pass, report.recommendedPaths, report.uncheckedPaths, report.withheldPaths], [2, ["/y"], 1, 0]);
    assert.deepEqual([report.input.origins, report.input.overLimit], [2, 2]);
    assert.match(flat((await audit(args, io)).out), /1 passing path left out: also listed on another origin/);
    const emitted = await audit([...args, "--emit-paths"], io);
    assert.deepEqual(JSON.parse(emitted.out), ["/y"]);
    assert.match(emitted.err, /1 left out \(not checked on every origin\)/);
    const only = await audit(["--urls", list, "--max-urls", "1", "--json"], io);
    assert.deepEqual([only.report.recommendedPaths, only.report.uncheckedPaths], [[], 1]);
    assert.match(only.report.nextAction, /raise --max-urls/);
    const all = await audit(["--urls", list, "--json"], io);
    assert.deepEqual([all.report.recommendedPaths, all.report.uncheckedPaths], [["/x", "/y", "/z"], 0]);
  });

  test("paths no adapter can enroll and embedded URLs are withheld, and the URL's host is masked", async () => {
    const io = { fetch: async () => new Response(PASS_HTML, { headers: PUBLIC }) };
    const paths = ["/ok%20page", "/a*b", "/%zz", "/100%", "/proxy/https://private-host.example/x", "/proxy/https%3A%2F%2Fprivate-host.example%2Fx"];
    const list = await tempFile(paths.map(p => SITE + p).join("\n"));
    const { report, out } = await audit(["--urls", list, "--json"], io);
    assert.deepEqual([report.counts.pass, report.recommendedPaths, report.withheldPaths], [6, ["/ok%20page"], 5]);
    assert.deepEqual(report.pages.map(p => p.path).filter(p => p.startsWith("/proxy")).sort(), ["/proxy/:redacted", "/proxy/:redacted/x"]);
    assert.ok(!(out + (await audit(["--urls", list], io)).out).includes("private-host"));
  });

  test("an audit counts every independent blocker once per page", async () => {
    const list = await tempFile([SITE + "/one", SITE + "/two"].join("\n"));
    const io = { fetch: async () => new Response(PASS_HTML, { headers: { "content-type": "text/html", "set-cookie": SECRET } }) };
    const { report, out } = await audit(["--urls", list, "--json"], io);
    assert.equal(report.counts.bypass, 2);
    assert.ok(!out.includes(SECRET));
    for (const page of report.pages) {
      assert.equal(page.reason, "response_set_cookie");
      assert.deepEqual(page.blockers, ["response_set_cookie", "cache_control_not_public"]);
    }
    for (const code of report.pages[0].blockers) assert.equal(report.topFindings.find(f => f.code === code)?.pages, 2);
    const human = await audit(["--urls", list], io);
    assert.match(flat(human.out), /\/one \(response_set_cookie, cache_control_not_public\)/);
  });

  test("token-like, long and malformed paths are withheld", async () => {
    const token = "0123456789abcdef0123456789abcdef";
    const list = await tempFile([`/ok`, `/share/${token}`, `/${"long-".repeat(40)}`, `/a//b`].map(p => SITE + p).join("\n"));
    const io = { fetch: async () => new Response(PASS_HTML, { headers: PUBLIC }) };
    const { report, out } = await audit(["--urls", list, "--json"], io);
    assert.deepEqual([report.counts.pass, report.recommendedPaths, report.withheldPaths], [4, ["/ok"], 3]);
    assert.ok(!out.includes(token));
    const human = await audit(["--urls", list], io);
    assert.match(human.out, /3 passing paths withheld/);
    assert.ok(!human.out.includes(token));
  });
});

describe("--sitemap", () => {
  test("a fetched sitemap may only list its own origin", async () => {
    sitemaps.set("/sitemap.xml", urlset([`${base}/pass`, `${base}/review`, `${base}/pass?a=1&amp;b=2`, `${base}/pass#x`, "https://other.example/pass", "not a url", `${base}/pass`]));
    requests.length = 0;
    const { code, report, out } = await audit(["--sitemap", `${base}/sitemap.xml`, "--json"]);
    assert.equal(code, 0);
    assert.deepEqual(verdicts(report), { "/pass": "pass", "/review": "review" });
    const { found, audited, duplicates, skipped } = report.input;
    assert.deepEqual([found, audited, duplicates], [7, 2, 1]);
    assert.deepEqual([skipped.query, skipped.fragment, skipped.crossOrigin, skipped.invalid], [1, 1, 1, 1]);
    assert.deepEqual(requests.map(r => r.url).sort(), ["/pass", "/review", "/sitemap.xml"]);
    assert.ok(requests.every(r => r.method === "GET" && r.headers["user-agent"] === DEFAULT_USER_AGENT));
    assert.ok(!out.includes("other.example") && !out.includes(base));
    const human = await audit(["--sitemap", `${base}/sitemap.xml`]);
    assert.match(human.out.replace(/\s+/g, " "), /Skipped 1 with a query string, 1 with a fragment, 1 on another origin, 1 not usable/);
  });

  test("a local sitemap file works offline", async () => {
    const file = await tempFile(urlset([`${SITE}/a`, `${SITE}/b`]), "sitemap.xml");
    const { code, report } = await audit(["--sitemap", file, "--json"], { fetch: async () => new Response(PASS_HTML, { headers: PUBLIC }) });
    assert.deepEqual([code, report.mode, report.recommendedPaths], [0, "sitemap", ["/a", "/b"]]);
  });

  test("fetch failures are input errors, and redirects are not followed", async () => {
    sitemaps.set("/index.xml", '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://x.example/a.xml</loc></sitemap></sitemapindex>');
    requests.length = 0;
    for (const [path, expected] of [["/moved.xml", "sitemap_redirect"], ["/none.xml", "sitemap_status"], ["/index.xml", "sitemap_index"], ["/hang", "timeout"]]) {
      const query = path === "/none.xml" ? `?k=${SECRET}` : "";
      const timeout = path === "/hang" ? ["--timeout-ms", "300"] : [];
      const { code, report, out } = await audit(["--sitemap", `${base}${path}${query}`, ...timeout, "--json"]);
      assert.deepEqual([code, report.error.code], [4, expected]);
      assert.ok(!out.includes(SECRET) && !out.includes(base));
    }
    assert.equal(requests.length, 4);
    const endless = new ReadableStream({ pull: c => c.enqueue(new Uint8Array(1024 * 1024)) });
    const big = await audit(["--sitemap", `${SITE}/sitemap.xml`, "--json"], { fetch: async () => new Response(endless) });
    assert.deepEqual([big.code, big.report.error.code], [4, "sitemap_too_large"]);
    const file = await tempFile(" ".repeat(MAX_SITEMAP_BYTES + 1), "big.xml");
    assert.equal((await audit(["--sitemap", file, "--json"])).report.error.code, "sitemap_too_large");
  });

  test("parseSitemap reads only the page locations", () => {
    assert.deepEqual(parseSitemap(urlset(["https://x.example/a?b=1&amp;c=2", "\n <![CDATA[https://x.example/<d>]]> ", "https://x.example/<!-- c -->e"])), [
      "https://x.example/a?b=1&c=2", "https://x.example/<d>", "https://x.example/e",
    ]);
    assert.deepEqual(parseSitemap('<!-- <loc>no</loc> --><s:urlset xmlns:s="x>y"><s:url><s:loc>https://x.example/a</s:loc><i:image><i:loc>https://x.example/a.png</i:loc></i:image><i:loc>no</i:loc></s:url><s:url/></s:urlset>'), ["https://x.example/a"]);
    assert.deepEqual(parseSitemap("<urlset/>"), []);
  });

  test("parseSitemap refuses malformed, truncated and DTD documents", () => {
    for (const text of [
      "", "plain text", "<urlset>", "<urlset></url>", "<urlset><url><loc>https://x.example/a", "<urlset><url><loc>a<b>c</b></loc></url></urlset>",
      "<urlset/><urlset/>", "<urlset/>x", "<urlset><url a=b></url></urlset>", "<urlset><!-- </urlset>", "<html><body></body></html>",
      '<!DOCTYPE urlset [<!ENTITY a "b">]><urlset/>', `<urlset ${" ".repeat(1e6)}`, `<urlset ${'a="b" '.repeat(1e5)}`,
    ]) {
      assert.throws(() => parseSitemap(text), { code: "sitemap_invalid" }, text.slice(0, 60));
    }
  });
});

describe("options", () => {
  test("--max-urls caps the audit and says what is left", async () => {
    const list = await tempFile(Array.from({ length: 60 }, (_, i) => `${SITE}/p${i}`).join("\n"));
    let calls = 0;
    const fetch = async () => (calls++, new Response(PASS_HTML, { headers: PUBLIC }));
    const first = await audit(["--urls", list, "--json"], { fetch });
    assert.deepEqual([calls, first.report.input.audited, first.report.input.overLimit], [50, 50, 10]);
    calls = 0;
    const second = await audit(["--urls", list, "--max-urls=2"], { fetch });
    assert.equal(calls, 2);
    assert.match(second.out, /Not audited +58 over the --max-urls limit/);
    assert.match(second.out, /\[\n {2}"\/p0",\n {2}"\/p1"\n\]/);
    const root = await site({ "a.html": PASS_HTML, "b.html": PASS_HTML });
    const files = await audit(["--dir", root, "--public", "--max-urls", "1", "--json"]);
    assert.deepEqual([files.report.recommendedPaths, files.report.input.overLimit], [["/a"], 1]);
  });

  test("--concurrency bounds simultaneous requests and never changes the report", async () => {
    const list = await tempFile(Array.from({ length: 12 }, (_, i) => `${base}/slow/${i}`).join("\n"));
    const reports = [];
    for (const limit of [1, 3]) {
      peak = 0;
      const { report } = await audit(["--urls", list, "--concurrency", String(limit), "--json"]);
      assert.ok(limit === 1 ? peak === 1 : peak > 1 && peak <= limit, `at most ${limit}, got ${peak}`);
      delete report.options;
      reports.push(report);
    }
    assert.equal(reports[0].counts.pass, 12);
    assert.deepEqual(reports[1], reports[0]);
  });

  test("--actions is read once, applied by path and checked before any request", async () => {
    const action = STOCK_ACTION;
    const actions = await tempFile(JSON.stringify([action]), "actions.json");
    const root = await site({ "products.html": PASS_HTML, "other.html": PASS_HTML });
    const { code, report } = await audit(["--dir", root, "--public", "--url-origin", SITE, "--actions", actions, "--markdown", "--json"]);
    assert.equal(code, 0);
    assert.deepEqual(pageOf(report, "/products").configuredActions, { matched: 1, deliveredHtml: 1, deliveredMarkdown: 1 });
    assert.equal(pageOf(report, "/other").configuredActions.matched, 0);
    assert.equal(report.topFindings.at(-1).severity, "info");
    assert.doesNotMatch((await audit(["--dir", root, "--public", "--url-origin", SITE, "--actions", actions])).out, /configured_actions_no_match/);

    const list = await tempFile(`${SITE}/products\n${SITE}/api/stock\n`);
    const fetched = [];
    const live = await audit(["--urls", list, "--actions", actions, "--json"], { fetch: async href => (fetched.push(href), new Response(PASS_HTML, { headers: PUBLIC })) });
    assert.deepEqual([live.code, verdicts(live.report)], [4, { "/products": "pass", "/api/stock": "error" }]);
    assert.deepEqual(fetched, [`${SITE}/products`], "an action's endpoint is never requested");
    assert.equal(pageOf(live.report, "/api/stock").reason, "page_is_action_endpoint");

    for (const [config, expected] of [["{", "invalid_actions_config"], [JSON.stringify([{ ...action, title: "", secret: SECRET }]), "invalid_actions_config"]]) {
      const bad = await audit(["--sitemap", `${SITE}/sitemap.xml`, "--actions", await tempFile(config), "--json"], { fetch: noFetch });
      assert.deepEqual([bad.code, bad.report.error.code], [4, expected]);
      assert.ok(!bad.out.includes(SECRET));
    }
    assert.equal((await audit(["--urls", list, "--actions", join(dir, "nope"), "--json"], { fetch: noFetch })).report.error.code, "actions_file_not_found");
  });

  test("--actions leaves pages alone whose path no action can name", async () => {
    const actions = await tempFile(JSON.stringify([STOCK_ACTION]));
    const root = await site({ "products.html": PASS_HTML, "my page.html": PASS_HTML, "caf\u00e9.html": PASS_HTML });
    const { code, report } = await audit(["--dir", root, "--public", "--url-origin", SITE, "--actions", actions, "--json"]);
    assert.equal(code, 0);
    assert.deepEqual(report.recommendedPaths, ["/caf%C3%A9", "/my%20page", "/products"]);
    assert.equal(pageOf(report, "/my%20page").configuredActions.matched, 0);
    const list = await tempFile(`${SITE}/${"long/".repeat(60)}x\n`);
    const long = await audit(["--urls", list, "--actions", actions, "--json"], { fetch: async () => new Response(PASS_HTML, { headers: PUBLIC }) });
    assert.deepEqual([long.code, long.report.withheldPaths], [0, 1]);
  });

  test("--actions counts the entries that match no audited page, by position only", async () => {
    const other = { ...STOCK_ACTION, path: `/${SECRET}` };
    const actions = await tempFile(JSON.stringify([STOCK_ACTION, other, { ...other, endpoint: "/api/other" }]));
    const args = ["--dir", await site({ "products.html": PASS_HTML }), "--public", "--url-origin", SITE, "--actions", actions];
    const json = await audit([...args, "--json"]);
    assert.deepEqual([json.code, json.report.configuredActions], [0, { total: 3, unmatched: [1, 2] }]);
    const human = await audit(args);
    assert.match(flat(human.out), /Actions 2 of 3 configured actions matched no audited page \(counting from 0: 1, 2\)/);
    const emitted = await audit([...args, "--emit-paths"]);
    assert.match(emitted.err, /2 of 3 configured actions matched no audited page/);
    assert.ok(!(json.out + human.out + emitted.out + emitted.err).includes(SECRET));
    const all = await audit([...args.slice(0, -1), await tempFile(JSON.stringify([STOCK_ACTION])), "--json"]);
    assert.deepEqual(all.report.configuredActions, { total: 1, unmatched: [] });
    assert.equal((await audit([...args.slice(0, -2), "--json"])).report.configuredActions, undefined);
  });

  test("--actions needs https, except on a loopback host", async () => {
    const actions = await tempFile(JSON.stringify([STOCK_ACTION]));
    const dirArgs = ["--dir", await site({ "products.html": PASS_HTML }), "--public", "--json"];
    const refused = await audit([...dirArgs, "--url-origin", "http://site.example", "--actions", join(dir, "never-read")]);
    assert.deepEqual([refused.code, refused.report.verdict], [EXIT_CODES.usage, "usage"]);
    assert.match(refused.report.error.message, /https/);
    assert.equal((await audit([...dirArgs, "--url-origin", "http://site.example"])).code, 0);
    assert.equal((await audit([...dirArgs, "--url-origin", "http://127.0.0.1:8080", "--actions", actions])).code, 0);
    const list = await tempFile("http://site.example/products\nhttp://site.example/other\n");
    const live = await audit(["--urls", list, "--actions", actions, "--json"], { fetch: async () => new Response(PASS_HTML, { headers: PUBLIC }) });
    assert.deepEqual([live.code, pageOf(live.report, "/products").reason, live.report.recommendedPaths], [4, "actions_need_https", ["/other"]]);
  });

  test("--user-agent, --markdown-by-accept, --max-bytes and --timeout-ms reach every check", async () => {
    const root = await site({ "a.html": PASS_HTML });
    const args = ["--dir", root, "--public", "--json"];
    const other = await audit([...args, "--user-agent", `Agent/${SECRET}`]);
    assert.deepEqual([other.code, other.report.pages[0].verdict], [3, "bypass"]);
    assert.ok(!other.out.includes(SECRET));
    const byAccept = await audit([...args, "--user-agent", "MyAgent/1.0", "--markdown", "--markdown-by-accept"]);
    assert.deepEqual([byAccept.code, byAccept.report.pages[0].markdown.served], [0, true]);
    assert.equal((await audit([...args, "--max-bytes", "100"])).report.pages[0].reason, "body_too_large");
    const slow = await audit(["--urls", await tempFile(`${base}/hang`), "--timeout-ms", "150", "--json"]);
    assert.deepEqual([slow.code, slow.report.pages[0].reason], [4, "timeout"]);
  });

  test("--emit-paths prints only the array, and nothing when the input fails", async () => {
    const root = await site({ "a.html": PASS_HTML, "b.html": REVIEW_HTML });
    const { code, out, err } = await audit(["--dir", root, "--public", "--emit-paths"]);
    assert.deepEqual([code, JSON.parse(out)], [0, ["/a"]]);
    assert.match(err, /^marque audit: PASS \(exit 0\): 1 of 2 pages passed, simulated public responses\n$/);
    const both = await audit(["--dir", root, "--public", "--emit-paths", "--json"]);
    assert.deepEqual([both.report.tool, both.report.recommendedPaths, both.err], ["marque audit", ["/a"], ""]);
    const none = await audit(["--dir", await site({ "b.html": REVIEW_HTML }), "--public", "--emit-paths"]);
    assert.deepEqual([none.code, JSON.parse(none.out)], [2, []]);
    const failed = await audit(["--dir", join(dir, "nope"), "--public", "--emit-paths"]);
    assert.deepEqual([failed.code, failed.out], [4, ""]);
    assert.match(failed.err, /dir_not_found/);
  });
});

describe("exit codes and usage", () => {
  test("without a pass, the exit code is that of the closest page; an error always wins", async () => {
    const pages = { p: PASS_HTML, r: REVIEW_HTML, s: BYPASS_HTML };
    // The page's own form uses the configured endpoint differently, so core leaves the action out, which blocks.
    const native = PASS_HTML.replace("</body>", '<form method="get" action="/api/stock"><label>Q <input name="q"></label><button type="submit">Go</button></form></body>');
    assert.notEqual(native, PASS_HTML);
    const actions = await tempFile(JSON.stringify([{ path: "/x", title: "Check stock", endpoint: "/api/stock", fields: [{ name: "sku", label: "sku", type: "select", required: true, options: [{ value: "a", label: "a" }] }] }]));
    const run = async files => (await audit(["--dir", await site(files), "--public", "--url-origin", SITE, "--actions", actions, "--json"])).report;
    const cases = [
      [{ "a.html": pages.p, "b.html": pages.r, "x.html": native }, "pass"],
      [{ "b.html": pages.r, "c.html": pages.s, "x.html": native }, "blocked"],
      [{ "b.html": pages.r, "c.html": pages.s }, "review"],
      [{ "c.html": pages.s }, "bypass"],
      [{ "a.html": pages.p, "big.html": `${pages.p}${" ".repeat(DEFAULT_MAX_BYTES)}` }, "error"],
    ];
    for (const [files, verdict] of cases) {
      const report = await run(files);
      assert.deepEqual([report.verdict, report.exitCode], [verdict, EXIT_CODES[verdict]], JSON.stringify(report.counts));
      assert.ok(report.recommendedPaths.every(path => pageOf(report, path).verdict === "pass"));
    }
    assert.deepEqual((await run(cases[4][0])).recommendedPaths, ["/a"], "passing paths are still listed after an error");
  });

  test("bad arguments are usage errors that repeat nothing private", async () => {
    const dirArgs = ["--dir", dir, "--public"];
    for (const args of [
      [], ["--urls", "a", "--dir", "b", "--public"], ["--urls", "a", "--sitemap", "b"], ["--dir", dir], ["--urls", "a", "--public"],
      ["--sitemap", "a", "--url-origin", SITE], ["--urls"], ["--urls="], ["--urls", "a", "--urls", "b"], ["--json=1", "--urls", "a"],
      [`--${SECRET}`], [`https://site.example/${SECRET}`], ["--sitemap", `https://u:${SECRET}@site.example/s.xml`], ["--sitemap", `ftp://${SECRET}/s.xml`],
      [...dirArgs, "--url-origin", `${SITE}/${SECRET}`], [...dirArgs, "--url-origin", `${SITE}?`], [...dirArgs, "--url-origin", `https://u:${SECRET}@site.example`],
      [...dirArgs, "--actions", "a.json"], [...dirArgs, "--actions", "a.json", "--url-origin", "https://x.invalid"],
      ...["0", "9", "x", "1.5", "-1"].map(n => [...dirArgs, "--concurrency", n]),
      ...["0", String(MAX_MAX_URLS + 1), "1e2"].map(n => [...dirArgs, "--max-urls", n]),
      [...dirArgs, "--timeout-ms", "1"], [...dirArgs, "--max-bytes", "0"], [...dirArgs, "--user-agent", `a\n${SECRET}`],
      [...dirArgs, "--expect-text", "x"],
    ]) {
      const human = await audit(args, { fetch: noFetch });
      assert.deepEqual([human.code, human.out], [EXIT_CODES.usage, ""], args.join(" "));
      assert.match(human.err, /^marque audit: usage error: /);
      const json = await audit(["--json", ...args], { fetch: noFetch });
      assert.deepEqual([json.code, json.report.verdict, json.report.exitCode], [5, "usage", 5], args.join(" "));
      assert.ok(!(human.err + json.out).includes(SECRET), args.join(" "));
    }
  });

  test("help is reachable from marque and marque audit", async () => {
    assert.match(HELP, /^ {2}marque audit --urls/m);
    let out = "";
    assert.equal(await runCli(["audit", "--help"], { stdout: { write: s => (out += s) } }), 0);
    assert.equal(out, AUDIT_HELP);
    for (const option of ["--urls", "--sitemap", "--dir", "--public", "--url-origin", "--markdown", "--markdown-for-readers", "--markdown-by-accept", "--actions", "--no-prune-responsive-hidden", "--user-agent", "--concurrency", "--max-urls", "--timeout-ms", "--max-bytes", "--json", "--emit-paths"]) {
      assert.match(out, new RegExp(`^ {2}${option}\\b`, "m"));
    }
  });

  test("--no-prune-responsive-hidden disables desktop responsive pruning across audited pages", async () => {
    const framer =
      '<!doctype html><html><head><title>Pricing</title><style>@media(min-width:1200px){.hidden-d{display:none!important}}@media(max-width:1199px){.hidden-m{display:none!important}}</style></head>' +
      '<body><div class="hidden-m"><h1>Plans for growing teams</h1><p>Starter costs $19 per seat, per month.</p></div>' +
      '<div class="hidden-d"><h1>Plans for growing teams</h1><p>Starter costs $19 per seat, per month.</p></div></body></html>';
    const root = await site({ "pricing.html": framer });
    const pruned = await audit(["--dir", root, "--public", "--json"]);
    assert.deepEqual([pruned.code, pruned.report.verdict, pruned.report.recommendedPaths], [0, "pass", ["/pricing"]]);
    const unpruned = await audit(["--dir", root, "--public", "--no-prune-responsive-hidden", "--json"]);
    assert.deepEqual([unpruned.code, unpruned.report.verdict, unpruned.report.recommendedPaths], [2, "review", []]);
  });
});

test("the real CLI: stdin, exit codes and streams", async () => {
  const piped = await cli(["audit", "--urls", "-", "--emit-paths"], { input: `${base}/pass\n${base}/review\n` });
  assert.deepEqual([piped.code, JSON.parse(piped.out)], [0, ["/pass"]]);
  assert.match(piped.err, /1 of 2 pages passed/);
  const direct = await cli(["--urls", "-", "--json"], { input: `${base}/private\n`, script: "audit.mjs" });
  assert.deepEqual([direct.code, JSON.parse(direct.out).verdict, direct.err], [3, "bypass", ""]);
  const usage = await cli(["audit"]);
  assert.deepEqual([usage.code, usage.out], [5, ""]);
  const missing = await cli(["audit", "--sitemap", join(dir, "nope.xml")]);
  assert.deepEqual([missing.code, missing.out], [4, ""]);
  assert.match(missing.err, /sitemap_not_found/);
});

test("nothing from the page, its headers or its address leaks, and output is plain text", async () => {
  const html = PASS_HTML.replace("<title>", `<title>${SECRET}`);
  const list = await tempFile(`https://private-host.example/pricing\nhttps://private-host.example/down\n`);
  const fetch = async href => {
    if (href.endsWith("/down")) throw new TypeError(`connect failed ${SECRET} ${href}`);
    return new Response(html, { headers: { ...PUBLIC, "x-debug": SECRET } });
  };
  for (const extra of [[], ["--json"], ["--emit-paths"]]) {
    const { code, out, err } = await audit(["--urls", list, "--markdown", ...extra], { fetch });
    assert.equal(code, 4);
    const text = out + err;
    assert.ok(text.includes("/pricing"));
    for (const secret of [SECRET, "private-host", "https://", DEFAULT_USER_AGENT, "<title>"]) assert.ok(!text.includes(secret), `${secret}\n${text}`);
    assert.doesNotMatch(text, ANSI_OR_CONTROL);
  }
  const root = await site({ "a\u001b[31m\tb.html": PASS_HTML });
  const { out } = await audit(["--dir", root, "--public"]);
  assert.match(out, /^ {2}"\/a%1B\[31m%09b"$/m);
  assert.doesNotMatch(out, ANSI_OR_CONTROL);
});

test("audit reports 2 MiB default cap and body_too_large sizes with --max-bytes retry hint", async () => {
  const medium = PASS_HTML.replace("</body>", `<script>/*${"x".repeat(1_800_000)}*/</script></body>`);
  const root = await site({ "medium.html": medium });
  const okRun = await audit(["--dir", root, "--public", "--json"], { fetch: noFetch });
  assert.deepEqual([okRun.code, okRun.report.verdict, okRun.report.options.maxBytes], [0, "pass", DEFAULT_MAX_BYTES]);

  const list = await tempFile(`${SITE}/pass\n${SITE}/big-declared\n${SITE}/big-stream\n`);
  const fetch = async href => {
    if (href.endsWith("/pass")) return new Response(PASS_HTML, { headers: PUBLIC });
    if (href.endsWith("/big-declared")) {
      return new Response("<p>x</p>", { headers: { ...PUBLIC, "content-length": "2500000" } });
    }
    const body = new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(600_000).fill(0x61));
      },
    });
    return new Response(body, { headers: PUBLIC });
  };
  const json = await audit(["--urls", list, "--json"], { fetch });
  assert.equal(json.code, EXIT_CODES.error);
  assert.equal(json.report.options.maxBytes, 2_097_152);
  assert.deepEqual(pageOf(json.report, "/big-declared").tooLarge, {
    maxBytes: 2_097_152,
    actualBytes: 2_500_000,
    suggestedMaxBytes: 3_145_728,
  });
  const streamed = pageOf(json.report, "/big-stream").tooLarge;
  assert.equal(streamed.maxBytes, 2_097_152);
  assert.ok(streamed.bytesRead > 2_097_152);
  assert.equal(streamed.suggestedMaxBytes, 4_194_304);
  assert.match(json.report.nextAction, /2 pages exceeded --max-bytes \(2,097,152 bytes\); retry with --max-bytes 4194304\./);

  const human = await audit(["--urls", list], { fetch });
  assert.equal(human.code, EXIT_CODES.error);
  assert.ok(human.out.split("\n").every(line => line.length <= 80), human.out);
  assert.match(flat(human.out), /\/big-declared \(body_too_large, 2,500,000 bytes > 2,097,152\)/);
  assert.match(flat(human.out), /\/big-stream \(body_too_large, read 2,\d{3},\d{3}\+ bytes > 2,097,152\)/);
  assert.match(flat(human.out), /2 pages exceeded --max-bytes \(2,097,152 bytes\); retry with --max-bytes 4194304\./);
});

test("--markdown-for-readers reaches every check and is recorded in options", async () => {
  const root = await site({ "pricing.html": PASS_HTML });
  const res = await audit(["--dir", root, "--public", "--markdown", "--markdown-for-readers", "--user-agent", "ChatGPT-User/1.0", "--json"]);
  assert.equal(res.code, 0);
  assert.equal(res.report.options.markdown, true);
  assert.equal(res.report.options.markdownForReaders, true);
  assert.equal(res.report.pages[0].markdown.served, true);
});
