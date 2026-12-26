// Content contracts use the same reader path and visible text as marque check.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../cli/check.mjs";
import { PRICING_HTML } from "./check-fixtures/pages.mjs";

const dir = await mkdtemp(join(tmpdir(), "marque-contracts-"));
after(() => rm(dir, { recursive: true, force: true }));
let serial = 0;
async function temp(content) {
  const path = join(dir, `secret-filename-${++serial}`);
  await writeFile(path, typeof content === "string" || Buffer.isBuffer(content) ? content : JSON.stringify(content));
  return path;
}

const url = "https://site.example/pricing";
const page = body => PRICING_HTML.replace("</body>", body + "</body>");
const price = { context: "Pro costs", text: "$49/month" };
const contract = { path: "/pricing", facts: [price], forbidden: ["Guaranteed approval"] };

async function run(args, fetch) {
  let out = "";
  let err = "";
  const code = await runCli(args, { fetch, stdout: { write: s => (out += s) }, stderr: { write: s => (err += s) } });
  return { code, out, err, report: args.includes("--json") ? JSON.parse(out) : null };
}

async function check(body, rule = contract, options = ["--markdown", "--json"]) {
  const file = await temp(page(body));
  const config = await temp([rule]);
  return run(["check", "--file", file, "--public", "--url", url, "--contracts", config, ...options]);
}

test("context and visible text survive inline formatting in HTML and Markdown, plus ordinary assertions", async () => {
  const body = "<p>Pro\n costs:&nbsp;<strong>$49/month</strong>.</p><p hidden>Guaranteed approval</p>";
  const { code, report } = await check(body, contract, ["--markdown", "--expect-text", "Pro costs", "--json"]);
  assert.equal(code, 0);
  assert.equal(report.markdown.served, true);
  assert.deepEqual(report.assertions.map(a => [a.kind, a.target, a.ok]), [
    ["expect-text", "Pro costs", true],
    ["contract-fact", "html [0].facts[0]", true],
    ["contract-forbidden", "html [0].forbidden[0]", true],
    ["contract-fact", "markdown [0].facts[0]", true],
    ["contract-forbidden", "markdown [0].forbidden[0]", true],
  ]);
});

test("a price under a different plan or in a separate block/cell is not evidence", async () => {
  for (const body of [
    "<p>Basic costs $49/month, Pro costs $99/month.</p>",
    "<p>Pro costs</p><p>$49/month</p>",
    "<p>Pro costs<br>$49/month</p>",
    "<p>Pro costs an additional $49/month</p>",
    "<table><tr><th>A</th><th>B</th></tr><tr><td>Pro costs</td><td>$49/month</td></tr></table>",
  ]) {
    const { code, report } = await check(body);
    assert.equal(code, 1, body);
    assert.deepEqual(report.assertions.filter(a => !a.ok).map(a => a.reason), ["context_missing", "context_missing"], body);
  }
});

test("embedded words and amounts, URLs, hidden text and scripts cannot satisfy a fact", async () => {
  const rule = { path: "/pricing", facts: ["$89", "Tech", "firm", "operator-secret", "acme.*"].map(text => ({ text })) };
  const body = [
    "<p>Teché $899 or $89.95 or −$89 prefirm acme123.</p>",
    '<p hidden>operator-secret</p><script>const label = "operator-secret";</script>',
    '<a href="/operator-secret">See details</a>',
  ].join("");
  const { code, report, out } = await check(body, rule);
  assert.equal(code, 1);
  assert.equal(report.assertions.length, 10);
  assert.ok(report.assertions.every(a => !a.ok && a.reason === "fact_missing"));
  assert.doesNotMatch(out, /operator-secret|secret-filename|acme/);
  const human = await check(body, rule, ["--verbose"]);
  assert.doesNotMatch(human.out + human.err, /operator-secret|secret-filename|acme/);
  assert.match(human.out, /contract-fact/);
});

test("a grouped price or spaced percentage cannot stand in for a smaller number", async () => {
  const body = "<p>$89\u202f000 and $79’000 per year. Save 29 % on a second seat.</p>";
  const facts = ["$89", "$79", "29"].map(text => ({ text }));
  const { code, report } = await check(body, { path: "/pricing", facts });
  assert.equal(code, 1);
  assert.equal(report.assertions.length, 6);
  assert.ok(report.assertions.every(a => a.reason === "fact_missing"));
});

test("forbidden phrases are checked across blocks and neither rule values nor matches are printed", async () => {
  const { code, report, out } = await check("<p>Guaranteed</p><p>approval</p>", { path: "/pricing", forbidden: contract.forbidden });
  assert.equal(code, 1);
  assert.deepEqual(report.assertions.map(a => a.reason), ["forbidden_text_found", "forbidden_text_found"]);
  assert.doesNotMatch(out, /Guaranteed|approval/);
});

test("withdrawn facts cannot qualify, but forbidden phrases still include them", async () => {
  for (const tag of ["del", "s", "strike"]) {
    const body = `<p>Northline excludes <${tag}><strong>flood damage</strong></${tag}> <ins>fire damage</ins>.</p>`;
    const facts = ["flood damage", "fire damage"].map(text => ({ context: "Northline excludes", text }));
    const forbidden = ["flood damage", "Northline excludes fire damage"];
    const { code, report } = await check(body, { path: "/pricing", facts, forbidden });
    assert.equal(code, 1, tag);
    const reasons = ["fact_missing", "fact_found", "forbidden_text_found", "forbidden_text_found"];
    assert.deepEqual(report.assertions.map(a => a.reason), [...reasons, ...reasons], tag);
  }
});

test("current prices and literal tildes remain evidence beside a withdrawn price", async () => {
  const body = "<p>Pro costs <del>$99/month</del><ins>$49/month</ins>.</p><p>~~Keep~~ <code>~~these~~</code></p>";
  const { code, report } = await check(body, { ...contract, facts: [price, { text: "~~Keep~~ ~~these~~" }] });
  assert.equal(code, 0);
  assert.equal(report.markdown.served, true);
  assert.ok(report.assertions.every(a => a.ok));
});

test("a deletion neither joins digits nor disrupts later strikes on a line", async () => {
  const body = "<p>$4<del>5</del>9/month</p><p><s>https://old.example</s> then <s>Retired plan</s></p>";
  const facts = ["$49/month", "https://old.example", "Retired plan"].map(text => ({ text }));
  const { code, report } = await check(body, { path: "/pricing", facts });
  assert.equal(code, 1);
  assert.equal(report.assertions.length, 6);
  assert.ok(report.assertions.every(a => a.reason === "fact_missing"));
});

test("a missing Markdown option blocks even when the HTML retains it", async () => {
  const body = '<form method="post"><select name="q"><option>Walnut</option></select><button>Buy</button></form>';
  const { code, report } = await check(body, { path: "/pricing", facts: [{ text: "Walnut" }] });
  assert.equal(code, 1);
  assert.deepEqual(report.assertions.map(a => [a.target, a.ok]), [
    ["html [0].facts[0]", true], ["markdown [0].facts[0]", false],
  ]);
});

test("a required title found only in Markdown cannot mask its absence in visible HTML", async () => {
  const file = await temp(page("").replace(/<title>.*?<\/title>/, "<title>Only a title</title>").replace(/<h1>.*?<\/h1>/, ""));
  const config = await temp([{ path: "/pricing", facts: [{ text: "Only a title" }] }]);
  const result = await run(["check", "--file", file, "--public", "--url", url, "--contracts", config, "--markdown", "--json"]);
  assert.equal(result.code, 1);
  assert.deepEqual(result.report.assertions.map(a => a.ok), [false, true]);
});

test("a fallback checks just the served HTML, a bypass checks nothing", async () => {
  const body = "<p>Pro costs: $49/month.</p>";
  const fallback = await check(body, contract, ["--accept", "text/html", "--markdown", "--json"]);
  assert.equal(fallback.code, 2);
  assert.equal(fallback.report.markdown.served, false);
  assert.equal(fallback.report.assertions.length, 2);
  const bypass = await check(body, contract, ["--header", "Cache-Control: private", "--json"]);
  assert.equal(bypass.code, 3);
  assert.deepEqual(bypass.report.assertions, []);
});

test("both commands refuse bad rules before any network access", async () => {
  let calls = 0;
  const fetch = () => { calls++; };
  for (const invalid of [
    "not json", Buffer.from([255]), " ".repeat(65537), [], {}, [contract, contract],
    [{ ...contract, path: "/offer/../pricing" }], [{ ...contract, path: "/*" }], [{ ...contract, path: "/pricing?" }],
    [{ ...contract, path: "//other.example/secret" }], [{ ...contract, facts: [price], typo: "secret" }],
    [{ path: "/pricing" }], [{ ...contract, facts: [{}] }], [{ ...contract, facts: [{ ...price, context: 5 }] }],
    [{ ...contract, forbidden: [null] }], [{ ...contract, forbidden: ["  "] }], [{ ...contract, forbidden: ["a".repeat(257)] }],
    [{ ...contract, facts: Array(33).fill(price) }],
  ]) {
    const file = await temp(invalid);
    for (const args of [["check", url], ["audit", "--sitemap", url]]) {
      const { code, out } = await run([...args, "--contracts", file, "--json"], fetch);
      assert.equal(code, 4, out);
      assert.doesNotMatch(out, /secret|approval|other\.example/);
    }
  }
  const config = await temp([contract]);
  assert.equal((await run(["check", url + "/", "--contracts", config], fetch)).code, 4);
  assert.equal((await run(["check", "--file", "a.html", "--contracts", config], fetch)).code, 5);
  assert.equal(calls, 0);
});

test("mixed audit fails for broken or missing contracts but lists independent passing paths", async () => {
  const root = join(dir, "dist");
  await mkdir(root);
  await writeFile(join(root, "pricing.html"), page("<p>Pro costs $99/month</p>"));
  await writeFile(join(root, "about.html"), PRICING_HTML);
  const config = await temp([contract, { ...contract, path: "/missing-secret" }]);
  const args = ["audit", "--dir", root, "--public", "--contracts", config, "--markdown"];
  const { code, report, out } = await run([...args, "--json"]);
  assert.equal(code, 1);
  assert.deepEqual(report.recommendedPaths, ["/about"]);
  assert.deepEqual(report.contracts, { total: 2, unmet: [0, 1] });
  assert.ok(report.topFindings.some(f => f.code === "content_contract_failed"));
  assert.doesNotMatch(out, /missing-secret|approval|secret-filename|Pro costs/);
  const emitted = await run([...args, "--emit-paths"]);
  assert.equal(emitted.code, 1);
  assert.deepEqual(JSON.parse(emitted.out), ["/about"]);
  assert.match(emitted.err, /2 of 2/);
});

test("one GET per listed origin, truncation and a single violation both block a shared path", async () => {
  const urls = await temp([url, "https://second.example/pricing"].join("\n"));
  const args = ["audit", "--urls", urls, "--contracts", await temp([contract]), "--markdown", "--json"];
  for (const scenario of ["ok", "truncated", "changed"]) {
    let hits = 0;
    const { code, report } = await run(scenario === "truncated" ? [...args, "--max-urls", "1"] : args, async target => {
      hits++;
      const body = scenario === "changed" && String(target).includes("second") ? "" : "<p>Pro costs $49/month</p>";
      return new Response(page(body), { headers: { "Cache-Control": "public", "Content-Type": "text/html" } });
    });
    assert.equal(hits, scenario === "truncated" ? 1 : 2);
    assert.equal(code, scenario === "ok" ? 0 : 1);
    assert.deepEqual(report.recommendedPaths, scenario === "ok" ? ["/pricing"] : []);
    assert.deepEqual(report.contracts.unmet, scenario === "ok" ? [] : [0]);
  }
});
