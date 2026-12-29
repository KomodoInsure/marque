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

/** Findings after the real core transform (default or unpruned). */
function analyze(html, assertions, options = {}) {
  const pruneResponsiveHidden = options.pruneResponsiveHidden;
  const { html: out } = inspectHtml(html, { pruneResponsiveHidden });
  assert.equal(typeof out, "string", "core must accept the fixture");
  return analyzeHtml({ originalHtml: html, transformedHtml: out, assertions, pruneResponsiveHidden });
}
const analyzeUnpruned = (html, assertions) => analyze(html, assertions, { pruneResponsiveHidden: false });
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
  test("two variants: counts distinct heading groups and keeps the unparsed CSS finding when unpruned", () => {
    const inner = "<h1>Marigold lanterns glow</h1><h2>Copper kettles</h2><h3>Velvet otters nap</h3>";
    const r = analyzeUnpruned(page({ css: TWO, body: two(inner) }));
    const msg = one(r, DUP);
    assert.equal(msg, "3 headings may repeat across screen sizes without CSS (3 extra copies).");
    one(r, UNPARSED);
    noLeak(msg, ["marigold", "copper", "velvet", "zq-", "max-width", "<"]);
  });

  test("three variants with combined wrapper classes; copies differ in case, spacing and markup (unpruned)", () => {
    const css =
      "@media (min-width: 1200px) { .zq-a { display: none } }" +
      "@media (min-width: 800px) and (max-width: 1199px) { .zq-b { visibility: hidden } }" +
      "@media (max-width: 799px) { div.zq-c { display: none } }";
    const body =
      '<div class="zq-b zq-c"><h2>Marigold lanterns glow</h2></div>' +
      '<div class="zq-a zq-c"><h2>Marigold  <em>Lanterns</em>\n glow</h2></div>' +
      '<div class="zq-a zq-b"><h3>Marigold lanterns&nbsp;glow</h3></div>';
    assert.equal(one(analyzeUnpruned(page({ css, body })), DUP), "1 heading may repeat across screen sizes without CSS (2 extra copies).");
  });

  test("escaped class selectors (unpruned)", () => {
    const css =
      "@media (min-width: 768px) { .md\\:hidden { display: none } } @media (max-width: 767px) { .sm\\:hidden { display: none } }";
    const msg = one(analyzeUnpruned(page({ css, body: `<div class="md:hidden">${H}</div><div class="sm:hidden">${H}</div>` })), DUP);
    assert.equal(msg, "1 heading may repeat across screen sizes without CSS (1 extra copy).");
    noLeak(msg, ["md:hidden", "sm:hidden"]);
  });

  test("escaped selectors: numeric escapes match, long escape runs stay fast (unpruned)", () => {
    const css = "@media (min-width: 768px) { .\\32 xl-off { display: none } } @media (max-width: 767px) { #zq-one { display: none } }";
    one(analyzeUnpruned(page({ css, body: `<div class="2xl-off">${H}</div><div id="zq-one">${H}</div>` })), DUP);
    const hostile = `@media screen { .${"\\abcdef".repeat(20_000)}! { display: none } }`;
    const started = performance.now();
    none(page({ css: hostile, body: two(H) }), DUP);
    assert.ok(performance.now() - started < 2000);
  });

  test("hidden by default, shown at a breakpoint, next to a default copy", () => {
    const css = ".zq-pocket { display: none } @media (max-width: 767px) { .zq-pocket { display: block } }";
    one(analyze(page({ css, body: `<div>${H}</div><div class="zq-pocket">${H}</div>` })), DUP);
  });

  test("hidden by one class, shown at a breakpoint by another (unpruned)", () => {
    const css = ".hidden{display:none} @media (min-width: 768px) { .md\\:hidden { display: none } .md\\:block { display: block } }";
    const wide = `<div class="hidden md:block">${H}</div>`;
    const msg = "1 heading may repeat across screen sizes without CSS (1 extra copy).";
    assert.equal(one(analyzeUnpruned(page({ css, body: `<div class="md:hidden">${H}</div>${wide}` })), DUP), msg);
    assert.equal(one(analyzeUnpruned(page({ css, body: `<div>${H}</div>${wide}` })), DUP), msg);
    // A showing rule means nothing on an element that is visible by default.
    none(page({ css, body: `<div>${H}</div><div class="md:block">${H}</div>` }), DUP);
  });

  test("falls back to repeated text blocks, counting nested blocks once (unpruned)", () => {
    const msg = one(analyzeUnpruned(page({ css: TWO, body: two(`<ul><li>${LONG}</li></ul>`) })), DUP);
    assert.equal(msg, "1 text block may repeat across screen sizes without CSS (1 extra copy).");
    noLeak(msg, ["harbour", "lanterns", "zq-"]);
    const plural = analyzeUnpruned(page({ css: TWO, body: two(LONG + LONG.replace("forty", "fifty")) }));
    assert.equal(one(plural, DUP), "2 text blocks may repeat across screen sizes without CSS (2 extra copies).");
    // With a repeated heading, only headings are reported.
    assert.match(one(analyzeUnpruned(page({ css: TWO, body: two(H + LONG) })), DUP), /^1 heading may repeat /);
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
    assert.deepEqual(r.findings.map((f) => f.code), ["css_hidden_content_revealed", ZERO]);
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

describe(UNPARSED, () => {
  const BODY = '<div class="card"><p class="note" wire:loading>Oslo is open.</p><p class="status:after">Bergen is closed.</p></div><details><summary>More</summary><p>Text</p></details>';
  const labels = (css, body = BODY) => all(analyze(page({ css, body })), UNPARSED).map((f) => f.message);

  for (const [name, css] of Object.entries({
    "a scrollbar": ".rail::-webkit-scrollbar { display: none }",
    "a summary marker": "summary::-webkit-details-marker { display: none }",
    "generated content": ".card:hover::before, .card:after { visibility: hidden }",
    "Tailwind's [hidden] reset": '[hidden]:where(:not([hidden="until-found"])) { display: none !important }',
    "an element the page does not have": ".modal .backdrop.is-closed { display: none }",
    "an escaped class the page does not have": ".modal .md\\:flex { display: none }",
    "absent elements in an at-rule": "@media (max-width: 9px) { .drawer { display: none } @supports (gap: 1px) { #menu a.drawer { display: none } } }",
    "a nested rule for an absent element": ".drawer { color: red; @media (min-width: 9px) { display: none } }",
    "an escaped attribute the page does not have": ".card [wire\\:offline] { display: none }",
    "braces in a string": '@media (gap) { .drawer::before { content: "}{"; display: none } .drawer { display: none } }',
    "print rules in a layer": "@layer base { @media print { .card { display: none } } }",
  })) test(`silent: ${name}`, () => assert.deepEqual(labels(css), []));

  for (const [name, css] of Object.entries({
    "a descendant of an absent class": "body.dark .note { display: none }",
    "a class of the page in a non-width at-rule": "@media (hover: hover) { .drawer { display: none } .note { display: none } }",
    "a complex selector inside a width at-rule": "@media (max-width: 9px) { .card .note { display: none } }",
    "visibility:hidden inside a width at-rule": "@media (max-width: 9px) { .note { visibility: hidden } }",
    "a nested at-rule": "@layer base { @supports (gap: 1px) { .card { visibility: hidden } } }",
    "a nested rule": ".card { & > p { display: none } }",
    "the declarations of a nested block": "@layer a { .card { @media (min-width: 9px) { display: none } } }",
    "a type selector in a non-width at-rule": "@media (prefers-color-scheme: dark) { p { display: none } }",
    "an alternative in parentheses": "div :is(.absent, .note) { display: none }",
    "a negation": ".card > :not(.absent) { display: none }",
    "a class next to a matching one": ".card .note.is-closed { display: none }",
    "the class in other letters": "div .NOTE { display: none }",
    "an escaped class": "div .\\6e ote { display: none }",
    "an attribute of the page": "div [class~='note'] { display: none }",
    "an escaped attribute": "[wire\\:loading] { display: none }",
    "an attribute in a namespace": "[*|note] { display: none }",
    "an escaped colon": ".card .status\\:after { display: none }",
    "a parenthesis in a string": '[data-x="("], .card .note { display: none }',
    "a parenthesis in a string after one": '[data-x=")"], .card .note { display: none }',
    "an unclosed parenthesis": ".absent:is(.x, .card .note { display: none }",
    "a brace in a string": '@media (gap) { .absent::before { content: "}" } .note { display: none } }',
    "a quote in a comment": "/* don't */ .card .note { display: none } /* can't */",
    "the content of <details>": "details::details-content { display: none }",
    "nesting too deep to read": `${"@layer a {".repeat(12)} .absent { display: none } ${"}".repeat(12)}`,
  })) test(`reported: ${name}`, () => assert.equal(labels(css).length, 1));

  test("a class or id with an unknown character reference may be any", () => {
    for (const attr of ["class", "id"]) {
      const body = `<div class="card"><p ${attr}="a&UnderBar;b">Oslo is open.</p></div>`;
      assert.equal(labels(".card .a_b { display: none }", body).length, 1, attr);
      assert.equal(labels("@media (gap) { .drawer { display: none } }", body).length, 1, attr);
      assert.equal(labels(".drawer::before { display: none }", body).length, 0, attr);
    }
  });

  test("hostile selectors are read in linear time", () => {
    const cost = (css) => {
      let least = Infinity;
      for (let run = 0; run < 3; run++) {
        const before = process.cpuUsage();
        labels(css);
        const { user, system } = process.cpuUsage(before);
        least = Math.min(least, user + system);
      }
      return least;
    };
    for (const css of [
      (n) => `a${":before".repeat(n)}! { display: none }`, (n) => `${".a ".repeat(n)} { display: none }`, (n) => `a${"[b ".repeat(n)} { display: none }`,
      (n) => `${"@layer a {".repeat(n)} .b { display: none }`, (n) => `@media (gap) { ${".a .b { display: none } ".repeat(n)} }`,
      (n) => `@media (gap) { ${`.a [${"\\aaaaaaaa".repeat(90)}! { display: none } `.repeat(n / 100)} }`,
      (n) => `${'"\\"'.repeat(n)} .a { display: none }`, (n) => `${"/*".repeat(n)} .a { display: none }`, (n) => `${"url(".repeat(n)} .a { display: none }`,
    ]) {
      cost(css(2_000)); // warm up
      // Eight times the input: some 8 times the work, or 64 times when it is quadratic. Small times are noise.
      const [small, large] = [cost(css(5_000)), cost(css(40_000))];
      assert.ok(large < 30 * Math.max(small, 2_000), `${css(2).slice(0, 40)}: ${small} and ${large} \u00b5s`);
    }
  });
});

describe("css_hidden_content_revealed", () => {
  const revealed = (css, attrs) => all(analyze(page({ css, body: `<p ${attrs}>Oslo is open.</p>` })), "css_hidden_content_revealed").length === 1;
  const TABS = ".pane { display: none } .active { display: block }";

  test("rules that match one element compete as in a browser", () => {
    assert.equal(revealed(TABS, 'class="pane"'), true);
    assert.equal(revealed(TABS, 'class="pane active"'), false);
    assert.equal(revealed(TABS, 'class="active pane"'), false, "the order of the classes means nothing");
    assert.equal(revealed(".active { display: block } .pane { display: none }", 'class="pane active"'), true, "the later rule wins");
    assert.equal(revealed("p.pane { display: none } .active { display: block }", 'class="pane active"'), true, "the more specific rule wins");
    assert.equal(revealed("#x { display: none } p.active { display: block }", 'id="x" class="active"'), true);
    assert.equal(revealed(".pane { display: none !important } #x { display: block }", 'id="x" class="pane"'), true, "!important wins");
    assert.equal(revealed(".pane { visibility: hidden } .active { display: block }", 'class="pane active"'), true, "display does not undo visibility");
    assert.equal(revealed(".pane { display: none !important; display: block }", 'class="pane"'), true);
    for (const display of ["var(--d, none)", "var(--d)", "bogus", "block bogus", "revert-layer", "-ms-flexbox"]) {
      assert.equal(revealed(`.pane { display: none } .active { display: ${display} }`, 'class="pane active"'), true, display);
      assert.equal(revealed(`.pane { display: none; display: ${display} }`, 'class="pane"'), true, display);
    }
    for (const display of ["flex", "INLINE-GRID", "inline  flow-root", "block list-item", "contents", "-webkit-box", "unset"]) {
      assert.equal(revealed(`.pane { display: none } .active { display: ${display} }`, 'class="pane active"'), false, display);
    }
    assert.equal(revealed("@media (min-width: 9px) { .active { display: block } } .pane { display: none }", 'class="pane active"'), true, "conditional rules show nothing");
  });

  test("a link in the open tab can be asserted, one in a closed tab cannot", () => {
    const html = page({ css: TABS, body: '<div class="pane active"><a href="/yearly">Yearly</a></div><div class="pane"><a href="/monthly">Monthly</a></div>' });
    const { assertions } = analyze(html, { expectLink: ["/yearly", "/monthly"] });
    assert.deepEqual(assertions.map((a) => a.ok), [true, false]);
  });
});

test("text assertions know every character reference", () => {
  const html = page({ body: "<p>Caf&eacute; in &Oslash;stfold &check; 5&nbsp;&frac12; &hearts; &amp;eacute; &rarr; &#8364;20</p>" });
  const expectText = ["Café in Østfold ✓ 5 ½ ♥ &eacute; → €20"];
  assert.deepEqual(analyze(html, { expectText }).assertions.map((a) => a.ok), [true]);
});

describe("<base href>", () => {
  const baseUrl = "https://juniper.example/shop/list";
  const form = '<form action="search"><input name="q"><button>Go</button></form>';
  const check = (base, assertions, body = `<a href="terms">Terms</a>${form}`) => {
    const html = `<!DOCTYPE html><html><head><title>Juniper</title>${base}<link rel="canonical" href="boats"><style>p{color:red}</style></head><body>${FILLER}${body}</body></html>`;
    return analyzeHtml({ originalHtml: html, transformedHtml: inspectHtml(html).html, baseUrl, assertions }).assertions.map((a) => a.ok);
  };
  const at = (dir) => ({ expectLink: [`${dir}terms`], expectCanonical: [`${dir}boats`], expectForm: [`GET:${dir}search`] });
  const ALL = [true, true, true];
  const NONE = [false, false, false];

  test("links, the canonical and forms resolve against it, as in a browser", () => {
    assert.deepEqual(check('<base href="/en/">', at("/en/")), ALL);
    assert.deepEqual(check('<base href="/en/">', at("/shop/")), NONE);
    assert.deepEqual(check('<base href="&#47;en/"><base href="/no/">', at("/en/")), ALL, "the first one counts");
    assert.deepEqual(check('<base target="_blank"><base href="/en/">', at("/en/")), ALL);
    assert.deepEqual(check('<base href="https://cdn.example/">', at("/")), NONE, "another origin");
    assert.deepEqual(check('<base href="https://cdn.example/">', at("https://cdn.example/")), ALL);
  });

  test("one that does not count leaves the page's own address", () => {
    for (const base of [
      "", '<base href="data:text/html,x">', '<base href="javascript:x()">', '<base href="https://[">',
      '<template><base href="/no/"></template>', '<noscript><base href="/no/"></noscript>', '<svg><base href="/no/"></base></svg>',
    ]) assert.deepEqual(check(base, at("/shop/")), ALL, base);
  });

  test("with one that cannot be read, only absolute addresses match", () => {
    assert.deepEqual(check('<base href="/&UnderBar;/">', { expectLink: ["/shop/terms", "/_/terms"] }), [false, false]);
    assert.deepEqual(check('<base href="/&UnderBar;/">', { expectLink: ["/terms"] }, '<a href="https://juniper.example/terms">Terms</a>'), [true]);
  });

  test("a form without an action still goes to the page itself", () => {
    const own = check('<base href="/en/">', { expectForm: ["GET:/en/"] }, '<form><input name="q"><button>Go</button></form>');
    assert.deepEqual(own, [false]);
  });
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

  test("--json with --no-prune-responsive-hidden reports all three findings and exits 2", () => {
    const { status, stdout } = run("--json", "--no-prune-responsive-hidden");
    assert.equal(status, 2);
    const report = JSON.parse(stdout);
    assert.equal(report.verdict, "review");
    for (const code of [DUP, ZERO, UNPARSED]) assert.equal(all(report, code).length, 1, code);
    for (const code of [DUP, ZERO]) noLeak(all(report, code)[0].message, ["marigold", "zebra", "counting", "zq-"]);
  });

  test("human output with --no-prune-responsive-hidden reports both findings and exits 2", () => {
    const { status, stdout } = run("--no-prune-responsive-hidden");
    assert.equal(status, 2);
    const text = stdout.replace(/\s+/g, " ");
    assert.ok(text.includes("1 heading may repeat across screen sizes without CSS (1 extra copy)."));
    assert.ok(text.includes("An animated counter may read 0K without JavaScript."));
    noLeak(text, ["marigold", "zebra", "zq-"]);
  });

  test("default pruning removes pure width @media duplicates and reports responsiveHiddenCount", () => {
    const { status, stdout } = run("--json");
    assert.equal(status, 2);
    const report = JSON.parse(stdout);
    assert.equal(report.removedAssets.responsiveHiddenCount, 1);
    assert.deepEqual(report.findings.map((f) => f.code), [ZERO]);
  });

  test("responsive_pruned_unique_content warns when pruned mobile block has unique price, link, or substantial prose", async () => {
    const uniquePrice = page({
      css: TWO,
      body: `<div class="zq-wide">${H}<p>Standard plan is $49/mo.</p></div><div class="zq-slim">${H}<p>Mobile-only promo is $15/mo.</p></div>`,
    });
    const rPrice = analyze(uniquePrice);
    const msgPrice = one(rPrice, "responsive_pruned_unique_content");
    assert.match(msgPrice, /1 price\/figure/);
    noLeak(msgPrice, ["$15", "promo", "zq-"]);

    const uniqueLink = page({
      css: TWO,
      body: `<div class="zq-wide">${H}<a href="/pricing">Pricing</a></div><div class="zq-slim">${H}<a href="/mobile-offer">Mobile deal</a></div>`,
    });
    const msgLink = one(analyze(uniqueLink), "responsive_pruned_unique_content");
    assert.match(msgLink, /1 link/);
    noLeak(msgLink, ["/mobile-offer", "Mobile deal"]);

    const uniqueProse = page({
      css: TWO,
      body: `<div class="zq-wide">${H}</div><div class="zq-slim">${H}<p>Mobile customers also receive complimentary onboarding and dedicated phone support every weekday.</p></div>`,
    });
    const msgProse = one(analyze(uniqueProse), "responsive_pruned_unique_content");
    assert.match(msgProse, /chars of text/);
    noLeak(msgProse, ["onboarding", "weekday"]);

    // Pure duplicate + mobile nav "Menu" label stays clean (pass).
    const cleanFramer = page({
      css: TWO,
      body: `<div class="zq-wide"><nav><a href="/pricing">Pricing</a></nav>${H}${LONG}</div><div class="zq-slim"><nav><span>Menu</span><a href="/pricing">Pricing</a></nav>${H}${LONG}</div>`,
    });
    const rClean = analyze(cleanFramer);
    assert.equal(rClean.status, "pass");
    assert.equal(rClean.removedAssets.responsiveHiddenCount, 1);
    assert.deepEqual(rClean.findings, []);
  });
});
