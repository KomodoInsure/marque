// Content-risk findings of `marque check`: responsive_duplicate_content and
// possible_counter_placeholder. Every page here is synthetic and offline.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeHtml, extractDocument } from "../cli/analyze.mjs";
import { inspectHtml } from "../core/html.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DUP = "responsive_duplicate_content";
const ZERO = "possible_counter_placeholder";
const UNPARSED = "unparsed_inline_hiding_css";

const FILLER = "<p>Juniper Harbor keeps a small fleet of blue sailing boats.</p>";
const JS = "<script>document.title += '!'</script>";
const JSON_LD = '<script type="application/ld+json">{"@type":"Thing"}</script>';
const page = ({ css = "", body = "", js = "" }) =>
  `<!DOCTYPE html><html><head><title>Juniper</title>${css && `<style>${css}</style>`}</head><body>${FILLER}${body}${js}</body></html>`;

/** Findings after the real core transform. */
function analyze(html, assertions) {
  const { html: out } = inspectHtml(html);
  assert.equal(typeof out, "string", "core must accept the fixture");
  return analyzeHtml({ originalHtml: html, transformedHtml: out, assertions });
}
const all = (r, code) => r.findings.filter((f) => f.code === code);
function one(r, code) {
  const found = all(r, code);
  assert.equal(found.length, 1, `expected exactly one ${code}`);
  assert.equal(found[0].severity, "review");
  assert.deepEqual(Object.keys(found[0]).sort(), ["code", "message", "severity"]);
  assert.equal(r.status, "review");
  return found[0].message;
}
const none = (html, code) => assert.deepEqual(all(analyze(html), code), []);
function noLeak(message, words) {
  for (const w of words) assert.ok(!message.toLowerCase().includes(w.toLowerCase()), `leaked ${w}`);
}

// ---------------------------------------------------------------------------

const TWO = "@media (max-width: 700px) { .zq-wide { display: none } } @media (min-width: 701px) { .zq-slim { display: none !important } }";
const two = (inner, other = inner) => `<div class="zq-wide">${inner}</div><div class="zq-slim">${other}</div>`;
const H = "<h2>Marigold lanterns glow</h2>";
const LONG = "<p>Every evening the harbour crew lights forty paper lanterns along the old pier.</p>";

describe(DUP, () => {
  test("two variants: counts distinct heading groups and keeps the unparsed CSS finding", () => {
    const inner = "<h1>Marigold lanterns glow</h1><h2>Copper kettles</h2><h3>Velvet otters nap</h3>";
    const r = analyze(page({ css: TWO, body: two(inner) }));
    const msg = one(r, DUP);
    assert.equal(msg, "3 headings may repeat across screen sizes without CSS (3 extra copies).");
    one(r, UNPARSED);
    noLeak(msg, ["marigold", "copper", "velvet", "zq-", "max-width", "<"]);
  });

  test("three variants with combined wrapper classes; copies differ in case, spacing and markup", () => {
    const css =
      "@media (min-width: 1200px) { .zq-a { display: none } }" +
      "@media (min-width: 800px) and (max-width: 1199px) { .zq-b { visibility: hidden } }" +
      "@media (max-width: 799px) { div.zq-c { display: none } }";
    const body =
      '<div class="zq-b zq-c"><h2>Marigold lanterns glow</h2></div>' +
      '<div class="zq-a zq-c"><h2>Marigold  <em>Lanterns</em>\n glow</h2></div>' +
      '<div class="zq-a zq-b"><h3>Marigold lanterns&nbsp;glow</h3></div>';
    assert.equal(one(analyze(page({ css, body })), DUP), "1 heading may repeat across screen sizes without CSS (2 extra copies).");
  });

  test("escaped class selectors", () => {
    const css =
      "@media (min-width: 768px) { .md\\:hidden { display: none } } @media (max-width: 767px) { .sm\\:hidden { display: none } }";
    const msg = one(analyze(page({ css, body: `<div class="md:hidden">${H}</div><div class="sm:hidden">${H}</div>` })), DUP);
    assert.equal(msg, "1 heading may repeat across screen sizes without CSS (1 extra copy).");
    noLeak(msg, ["md:hidden", "sm:hidden"]);
  });

  test("escaped selectors: numeric escapes match, long escape runs stay fast", () => {
    const css = "@media (min-width: 768px) { .\\32 xl-off { display: none } } @media (max-width: 767px) { #zq-one { display: none } }";
    one(analyze(page({ css, body: `<div class="2xl-off">${H}</div><div id="zq-one">${H}</div>` })), DUP);
    const hostile = `@media screen { .${"\\abcdef".repeat(20_000)}! { display: none } }`;
    const started = performance.now();
    none(page({ css: hostile, body: two(H) }), DUP);
    assert.ok(performance.now() - started < 2000);
  });

  test("hidden by default, shown at a breakpoint, next to a default copy", () => {
    const css = ".zq-pocket { display: none } @media (max-width: 767px) { .zq-pocket { display: block } }";
    one(analyze(page({ css, body: `<div>${H}</div><div class="zq-pocket">${H}</div>` })), DUP);
  });

  test("hidden by one class, shown at a breakpoint by another", () => {
    const css = ".hidden{display:none} @media (min-width: 768px) { .md\\:hidden { display: none } .md\\:block { display: block } }";
    const wide = `<div class="hidden md:block">${H}</div>`;
    const msg = "1 heading may repeat across screen sizes without CSS (1 extra copy).";
    assert.equal(one(analyze(page({ css, body: `<div class="md:hidden">${H}</div>${wide}` })), DUP), msg);
    assert.equal(one(analyze(page({ css, body: `<div>${H}</div>${wide}` })), DUP), msg);
    // A showing rule means nothing on an element that is visible by default.
    none(page({ css, body: `<div>${H}</div><div class="md:block">${H}</div>` }), DUP);
  });

  test("falls back to repeated text blocks, counting nested blocks once", () => {
    const msg = one(analyze(page({ css: TWO, body: two(`<ul><li>${LONG}</li></ul>`) })), DUP);
    assert.equal(msg, "1 text block may repeat across screen sizes without CSS (1 extra copy).");
    noLeak(msg, ["harbour", "lanterns", "zq-"]);
    const plural = analyze(page({ css: TWO, body: two(LONG + LONG.replace("forty", "fifty")) }));
    assert.equal(one(plural, DUP), "2 text blocks may repeat across screen sizes without CSS (2 extra copies).");
    // With a repeated heading, only headings are reported.
    assert.match(one(analyze(page({ css: TWO, body: two(H + LONG) })), DUP), /^1 heading may repeat /);
  });

  test("a later rule in the same @media block wins", () => {
    const css =
      "@media (max-width: 700px) { .zq-wide { display: none } .zq-wide { display: block } } @media (min-width: 701px) { .zq-slim { display: none } }";
    none(page({ css, body: two(H) }), DUP);
  });

  const hidingTop = `${TWO} .zq-old { display: none }`;
  for (const [name, html] of Object.entries({
    "no @media hiding CSS": page({ css: ".zq-wide { color: red } @media (max-width: 9px) { .zq-slim { color: blue } }", body: two(H + LONG) }),
    "both copies in the same variant": page({ css: TWO, body: `<div class="zq-wide">${H}${LONG}${H}${LONG}</div>` }),
    "same condition, comma list": page({ css: "@media (max-width: 800px) { .zq-wide, .zq-slim { display: none } }", body: two(H) }),
    "same condition, two rules": page({
      css: "@media (max-width: 800px) { .zq-wide { display: none } .zq-slim { display: none } }",
      body: two(H),
    }),
    "same condition, two blocks": page({
      css: "@media (max-width: 800px) { .zq-wide { display: none } } @media(MAX-WIDTH:800px){ .zq-slim { display: none } }",
      body: two(H),
    }),
    "one variant plus an always-visible copy": page({ css: TWO, body: `${H}<div class="zq-wide">${H}</div>` }),
    "different headings per variant": page({ css: TWO, body: two(H, "<h2>Copper kettles sing</h2>") }),
    "header chrome": page({ css: TWO, body: `<header>${two(H + LONG)}</header>` }),
    "nav chrome": page({ css: TWO, body: `<nav>${two(H + LONG)}</nav>` }),
    "footer chrome": page({ css: TWO, body: `<footer>${two(H + LONG)}</footer>` }),
    "short labels": page({ css: TWO, body: two("<h2>FAQ</h2><h3>More</h3><h3>Buy</h3><p>Read more</p>") }),
    "button, link and form text": page({ css: TWO, body: two(`<a href="/x">${LONG}</a><form action="/y">${LONG}</form>`) }),
    "hidden attribute": page({ css: TWO, body: two(H, `<div hidden>${H}</div>`) }),
    "inline display:none": page({ css: TWO, body: two(H, `<div style="display:none">${H}</div>`) }),
    "aria-hidden": page({ css: TWO, body: two(H, `<div aria-hidden="true">${H}</div>`) }),
    "top-level retired rule": page({ css: hidingTop, body: two(H, `<div class="zq-old">${H}</div>`) }),
    "retired rule inside a shown variant": page({
      css: ".zq-pocket, .zq-old { display: none } @media (max-width: 767px) { .zq-pocket { display: block } }",
      body: `${H}<div class="zq-pocket"><div class="zq-old">${H}</div></div>`,
    }),
    "inert template": page({ css: TWO, body: two(H, `<template>${H}</template>`) }),
    "print and speech media": page({
      css: "@media print { .zq-wide { display: none } } @media only print and (color), speech { .zq-slim { display: none } }",
      body: two(H),
    }),
  })) test(`silent: ${name}`, () => none(html, DUP));

  test("silent when the style block was not removed", () => {
    const html = page({ css: TWO, body: two(H) });
    assert.deepEqual(all(analyzeHtml({ originalHtml: html, transformedHtml: html }), DUP), []);
    // Another style went away, but the responsive rules are still there.
    const more = html.replace("</head>", "<style>.b{color:red}</style></head>");
    assert.deepEqual(all(analyzeHtml({ originalHtml: more, transformedHtml: html }), DUP), []);
  });

  test("a retired heading is reported as revealed text, and text assertions still work", () => {
    const body = `<div class="zq-wide">${H}</div><div class="zq-old">${H}<p>Rustier copper kettles</p></div>${counter("0K")}`;
    const r = analyze(page({ css: `${TWO} .zq-old { display: none }`, body, js: JS }), {
      expectText: ["Marigold lanterns glow", "0K"],
      forbidText: ["Rustier copper kettles", "Velvet otters"],
    });
    assert.deepEqual(r.findings.map((f) => f.code), ["css_hidden_content_revealed", UNPARSED, ZERO]);
    assert.match(r.findings[0].message, /\(\.zq-old \(40 chars\)\)/);
    assert.equal(r.stats.visibleCharsAfter - r.stats.visibleCharsBefore, 40);
    assert.deepEqual(r.assertions.map((x) => x.reason), [
      "found_in_visible_text", "found_in_visible_text", "revealed_by_style_removal", "absent_from_visible_text",
    ]);
    assert.equal(r.status, "blocked");
  });

  test("extractDocument still works without the responsive options", () => {
    const doc = extractDocument(page({ css: TWO, body: two(H) }));
    assert.ok(doc.text.includes("Marigold lanterns glow"));
    assert.deepEqual(doc.headings, []);
  });
});

// ---------------------------------------------------------------------------

const REVEAL = "opacity:0;transform:translateY(16px)";
const TAB = "font-variant-numeric:tabular-nums";
const counter = (zero, label = "customers and counting") =>
  `<div style="${REVEAL}"><p style="${TAB}">${zero}</p><p>${label}</p></div>`;

describe(ZERO, () => {
  test("animated 0<!-- -->K", () => {
    const msg = one(analyze(page({ body: counter("0<!-- -->K", "zebra customers and counting"), js: JS })), ZERO);
    assert.equal(msg, "An animated counter may read 0K without JavaScript.");
    noLeak(msg, ["zebra", "customers", "counting", "translate", "tabular"]);
  });

  for (const [name, body, label] of [
    ["0M+ with tabular-nums", `<div><span style="${TAB}">0M+</span><span>parcels</span></div>`, "0M+"],
    ["plain 0 with a target attribute", '<div><span data-target="50000">0</span><span>parcels</span></div>', "0"],
    ["counter class on an ancestor", '<div class="stat-counter"><div><b>0+</b><i>parcels</i></div></div>', "0+"],
    ["0 and suffix in separate elements", `<div style="${TAB}"><b>0</b><i>k</i></div>`, "0K"],
    ["reveal animation with a metric word", '<div style="opacity: 0"><b>0.0B</b><i>downloads</i></div>', "0B"],
    ["plain 0, tabular-nums and a metric word", `<div><span style="${TAB}">0</span><span>teams</span></div>`, "0"],
  ]) {
    test(`fires: ${name}`, () => {
      assert.equal(one(analyze(page({ body, js: JS })), ZERO), `An animated counter may read ${label} without JavaScript.`);
    });
  }

  test("several counters make one finding", () => {
    const body = counter("0K") + counter("0M+", "requests served") + counter("0K", "teams");
    const msg = one(analyze(page({ body, js: '<script src="/app.js"></script>' })), ZERO);
    assert.equal(msg, "3 animated counters may read 0K, 0M+ without JavaScript.");
    const same = analyze(page({ body: counter("0K") + counter("0K", "teams"), js: JS }));
    assert.equal(one(same, ZERO), "2 animated counters may read 0K without JavaScript.");
  });

  test("silent when the zero does not survive in the compact page", () => {
    const html = page({ body: counter("0K"), js: JS });
    const transformedHtml = inspectHtml(html).html.replace("0K", "52K");
    assert.deepEqual(all(analyzeHtml({ originalHtml: html, transformedHtml }), ZERO), []);
  });

  for (const zero of ["$0", "€0", "$0/mo", "0%", "0% APR", "0px", "0ms", "0:00", "0-100", "52K", "<span>$</span><span>0</span>", "<span>0</span><span>%</span>"]) {
    test(`silent: ${zero} in a fully animated counter`, () => none(page({ body: counter(zero), js: JS }), ZERO));
  }

  const strong = counter("0K");
  for (const [name, html] of Object.entries({
    "Free plan": page({ body: counter("$0", "Free plan") + counter("0", "Free plan"), js: JS }),
    "no script": page({ css: "p{color:red}", body: strong }),
    "JSON-LD only": page({ css: "p{color:red}", body: strong, js: JSON_LD }),
    "bare 0K": page({ body: "<div><span>0K</span></div>", js: JS }),
    "zero in prose": page({ body: `<div style="${REVEAL};${TAB}"><p>Absolute zero is 0K</p><p>Error 0K</p><p>Absolute zero is <b>0K</b></p></div>`, js: JS }),
    "table cell": page({ body: "<table><tr><td>Teams</td><td>0</td></tr></table>", js: JS }),
    "badges": page({ body: `<span>0</span><p style="${TAB}"><b>0</b> items in cart</p><p style="${TAB}"><b>0</b> unread</p>`, js: JS }),
    "tab panel target that is not a number": page({ body: '<div data-target="#panel-2"><span>0</span> <i>notes</i></div>', js: JS }),
    "hidden attribute": page({ body: `<div hidden>${strong}</div>`, js: JS }),
    "inline display:none": page({ body: `<div style="display:none">${strong}</div>`, js: JS }),
    "aria-hidden": page({ body: `<div aria-hidden="true">${strong}</div>`, js: JS }),
    "hidden by a removed top-level rule": page({ css: ".zq-old{display:none}", body: `<div class="zq-old">${strong}</div>`, js: JS }),
    "template": page({ body: `<template>${strong}</template>`, js: JS }),
    "textarea": page({ body: `<div style="${REVEAL};${TAB}"><span><textarea>0K</textarea></span></div>`, js: JS }),
    "code": page({ body: `<div style="${REVEAL};${TAB}"><code><span>0K</span></code></div>`, js: JS }),
    "pre": page({ body: `<div style="${REVEAL};${TAB}"><pre><span>0K</span></pre></div>`, js: JS }),
    "header": page({ body: `<header>${strong}</header>`, js: JS }),
    "nav": page({ body: `<nav>${strong}</nav>`, js: JS }),
    "footer": page({ body: `<footer>${strong}</footer>`, js: JS }),
  })) test(`silent: ${name}`, () => none(html, ZERO));
});

// ---------------------------------------------------------------------------

describe("marque check --file", () => {
  let dir;
  let file;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "marque-content-test-"));
    file = join(dir, "page.html");
    await writeFile(file, page({ css: TWO, body: two(H) + counter("0<!-- -->K", "zebra customers and counting"), js: JS }));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  const run = (...args) =>
    spawnSync(process.execPath, ["cli/check.mjs", "check", "--file", file, "--public", "--url", "https://juniper.example/", ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });

  test("--json reports both findings and exits 2", () => {
    const { status, stdout } = run("--json");
    assert.equal(status, 2);
    const report = JSON.parse(stdout);
    assert.equal(report.verdict, "review");
    for (const code of [DUP, ZERO, UNPARSED]) assert.equal(all(report, code).length, 1, code);
    for (const code of [DUP, ZERO]) noLeak(all(report, code)[0].message, ["marigold", "zebra", "counting", "zq-"]);
  });

  test("human output reports both findings and exits 2", () => {
    const { status, stdout } = run();
    assert.equal(status, 2);
    const text = stdout.replace(/\s+/g, " ");
    assert.ok(text.includes("1 heading may repeat across screen sizes without CSS (1 extra copy)."));
    assert.ok(text.includes("An animated counter may read 0K without JavaScript."));
    noLeak(text, ["marigold", "zebra", "zq-"]);
  });
});
