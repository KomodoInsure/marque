import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { inspectHtml } from "./html.mjs";
import { htmlToMarkdown, optimize, optimizeHtml } from "./index.mjs";
import { DESKTOP_VIEWPORT_PX, evalWidthMedia, isEvaluatedWidthMediaBlock, parseSingleSelector } from "./responsive.mjs";

const page = (css, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Test</title>${css ? `<style>${css}</style>` : ""}</head><body>${body}</body></html>`;

const makeReq = (accept = "text/html") =>
  new Request("https://example.com/pricing", { headers: { "user-agent": "Claude-User/1.0", accept } });

const makeRes = html =>
  new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });

// ---------------------------------------------------------------------------
// 1. Pure viewport-width @media evaluator

describe("evalWidthMedia", () => {
  test("canonical desktop width is 1440px", () => {
    assert.equal(DESKTOP_VIEWPORT_PX, 1440);
  });

  test("evaluates valid pure viewport-width conditions accurately", () => {
    for (const [cond, expected] of [
      ["(min-width: 1200px)", true],
      ["(min-width: 1440px)", true],
      ["(min-width: 1440.01px)", false],
      ["(min-width: 810px) and (max-width: 1199.98px)", false],
      ["(max-width: 809.98px)", false],
      ["(min-width: 1050px) and (max-width: 1439.98px)", false],
      ["(min-width: 480px) and (max-width: 1049.98px)", false],
      ["(max-width: 479.98px)", false],
      ["(min-width: 768px)", true],
      ["(min-width: 48rem)", true], // 768px
      ["(min-width: 64rem)", true], // 1024px
      ["(min-width: 90rem)", true], // 1440px
      ["(min-width: 90.0625rem)", false], // 1441px
      ["(max-width: 89.99em)", false],
      ["(min-width: 0)", true],
      ["(max-width: 0)", false],
      ["screen and (min-width: 1200px)", true],
      ["all and (min-width: 1200px) and (max-width: 2000px)", true],
      ["(max-width: 600px), (min-width: 1200px)", true],
      ["(max-width: 600px), (max-width: 1000px)", false],
    ]) {
      assert.equal(evalWidthMedia(cond), expected, cond);
    }
  });

  test("fails closed (null) on unsupported, non-width, or ambiguous conditions", () => {
    for (const cond of [
      "",
      "   ",
      "screen",
      "all",
      "print",
      "only screen and (min-width: 1200px)",
      "not screen and (max-width: 800px)",
      "not all and (max-width: 800px)",
      "(prefers-color-scheme: dark)",
      "(min-width: 1200px) and (prefers-color-scheme: dark)",
      "(hover: hover)",
      "(pointer: coarse)",
      "(orientation: landscape)",
      "(width >= 768px)",
      "(768px <= width <= 1440px)",
      "(min-width: -10px)",
      "(min-width: 100vw)",
      "(min-width: 100)",
      "(min-width: 1200px), (hover: hover)",
      "(min-width: 1200px), print",
      "(min-width: 1200px), ",
      "(min-width: calc(1000px + 200px))",
      "(min-height: 500px)",
    ]) {
      assert.equal(evalWidthMedia(cond), null, cond);
    }
  });
});

describe("parseSingleSelector", () => {
  test("accepts simple single .class, #id, and tag selectors only", () => {
    assert.deepEqual(parseSingleSelector(".hidden-72rtr7")?.kind, "class");
    assert.deepEqual(parseSingleSelector("#mobile-nav")?.kind, "id");
    assert.deepEqual(parseSingleSelector("aside")?.kind, "tag");
    for (const complex of [
      "div.hidden-72rtr7",
      "div#mobile-nav",
      ".a.b",
      ".a .b",
      ".a > .b",
      ".a + .b",
      ".a ~ .b",
      ".world-shell[data-mode=\"game\"]",
      "[hidden]",
      ".a:hover",
      ".a::before",
      ":not(.a)",
      "*",
      "& .a",
      "",
    ]) {
      assert.equal(parseSingleSelector(complex), null, complex);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Framer 3-breakpoint & 4-breakpoint and Tailwind patterns

describe("responsive pruning: Framer and Tailwind patterns", () => {
  test("Framer 3-breakpoint pattern prunes tablet/mobile duplicates in HTML and Markdown", async () => {
    const css =
      "@media(min-width: 1200px){.hidden-72rtr7{display:none!important}}" +
      "@media(min-width: 810px) and (max-width: 1199.98px){.hidden-qc6nev{display:none!important}}" +
      "@media(max-width: 809.98px){.hidden-1auyum5{display:none!important}}";
    const body =
      '<div class="ssr-variant hidden-qc6nev hidden-1auyum5"><h1>Welcome offer: $0 for 12 months</h1><p>Desktop edition with full feature comparison.</p></div>' +
      '<div class="ssr-variant hidden-72rtr7 hidden-1auyum5"><h1>Welcome offer: $0 for 12 months</h1><p>Tablet edition with full feature comparison.</p></div>' +
      '<div class="ssr-variant hidden-72rtr7 hidden-qc6nev"><h1>Welcome offer: $0 for 12 months</h1><p>Mobile edition with full feature comparison.</p></div>';
    const html = page(css, body);

    const inspected = inspectHtml(html);
    assert.equal(inspected.reason, "optimized");
    assert.equal(inspected.stats.droppedResponsiveHidden, 2);
    assert.ok(inspected.html.includes("Desktop edition"));
    assert.ok(!inspected.html.includes("Tablet edition"));
    assert.ok(!inspected.html.includes("Mobile edition"));

    // Standalone htmlToMarkdown on raw HTML also prunes by default.
    const mdRaw = htmlToMarkdown(html, { url: "https://example.com/pricing" });
    assert.equal(mdRaw.match(/Welcome offer: \$0 for 12 months/g)?.length, 1);
    assert.ok(mdRaw.includes("Desktop edition"));
    assert.ok(!mdRaw.includes("Tablet edition"));
    assert.ok(!mdRaw.includes("Mobile edition"));

    // optimize() forwards pruning for both HTML and Markdown.
    const optHtml = await (await optimize(makeReq("text/html"), makeRes(html), ["/pricing"])).text();
    assert.equal(optHtml, inspected.html);
    const optMd = await (await optimize(makeReq("text/markdown"), makeRes(html), ["/pricing"], { markdown: true })).text();
    assert.equal(optMd, mdRaw);
  });

  test("Framer 4-breakpoint pattern (1440px / 1050-1439.98 / 480-1049.98 / <=479.98) keeps only 1440px desktop", () => {
    const css =
      "@media(min-width: 1440px){.hidden-h9ll4t{display:none!important}}" +
      "@media(min-width: 1050px) and (max-width: 1439.98px){.hidden-173tn8n{display:none!important}}" +
      "@media(min-width: 480px) and (max-width: 1049.98px){.hidden-zh2i17{display:none!important}}" +
      "@media(max-width: 479.98px){.hidden-1pvrh33{display:none!important}}";
    const body =
      '<div class="ssr-variant hidden-173tn8n hidden-zh2i17 hidden-1pvrh33"><h1>The notetaker that works your deals</h1><p>Wide desktop copy for sales teams.</p></div>' +
      '<div class="ssr-variant hidden-h9ll4t hidden-zh2i17 hidden-1pvrh33"><h1>The notetaker that works your deals</h1><p>Laptop copy for sales teams.</p></div>' +
      '<div class="ssr-variant hidden-h9ll4t hidden-173tn8n hidden-1pvrh33"><h1>The notetaker that works your deals</h1><p>Tablet copy for sales teams.</p></div>' +
      '<div class="ssr-variant hidden-h9ll4t hidden-173tn8n hidden-zh2i17"><h1>The notetaker that works your deals</h1><p>Phone copy for sales teams.</p></div>';
    const html = page(css, body);

    const out = optimizeHtml(html);
    assert.equal(out.match(/The notetaker that works your deals/g)?.length, 1);
    assert.ok(out.includes("Wide desktop copy"));
    assert.ok(!out.includes("Laptop copy") && !out.includes("Tablet copy") && !out.includes("Phone copy"));

    const md = htmlToMarkdown(html);
    assert.equal(md.match(/The notetaker that works your deals/g)?.length, 1);
  });

  test("Tailwind md:hidden / lg:hidden with px and rem units prunes mobile copies", () => {
    const css =
      "@media (min-width: 768px) { .md\\:hidden { display: none } }" +
      "@media (min-width: 64rem) { .lg\\:hidden { display: none } }" +
      "[hidden] { display: none }";
    const body =
      '<main><h1>Pricing</h1><p>Team costs $49 per seat, per month.</p>' +
      '<div class="md:hidden"><p>Mobile duplicate card for Team $49.</p></div>' +
      '<div class="lg:hidden"><p>Tablet duplicate card for Team $49.</p></div></main>';
    const html = page(css, body);

    const out = optimizeHtml(html);
    assert.ok(out.includes("Team costs $49"));
    assert.ok(!out.includes("Mobile duplicate card"));
    assert.ok(!out.includes("Tablet duplicate card"));

    const md = htmlToMarkdown(html);
    assert.ok(md.includes("Team costs $49"));
    assert.ok(!md.includes("Mobile duplicate card"));
    assert.ok(!md.includes("Tablet duplicate card"));
  });

  test("opt-out pruneResponsiveHidden: false preserves unpruned output across all entry points", async () => {
    const css = "@media(min-width: 1200px){.hidden-72rtr7{display:none!important}}";
    const body = '<main><h1>Plans</h1><p>Desktop plans cost $49/mo.</p><div class="hidden-72rtr7"><p>Mobile plans cost $49/mo.</p></div></main>';
    const html = page(css, body);

    const compact = optimizeHtml(html, { pruneResponsiveHidden: false });
    assert.ok(compact.includes("Mobile plans cost $49/mo."));
    assert.equal(inspectHtml(html, { pruneResponsiveHidden: false }).stats.droppedResponsiveHidden, undefined);

    const md = htmlToMarkdown(html, { pruneResponsiveHidden: false });
    assert.ok(md.includes("Mobile plans cost $49/mo."));

    const optHtml = await (await optimize(makeReq("text/html"), makeRes(html), ["/pricing"], { pruneResponsiveHidden: false })).text();
    assert.ok(optHtml.includes("Mobile plans cost $49/mo."));
    const optMd = await (await optimize(makeReq("text/markdown"), makeRes(html), ["/pricing"], { markdown: true, pruneResponsiveHidden: false })).text();
    assert.ok(optMd.includes("Mobile plans cost $49/mo."));
  });
});

// ---------------------------------------------------------------------------
// 3. Fail-closed safety rules: non-width @media, complex selectors, unconditional CSS, cascade

describe("responsive pruning: fail-closed and cascade safety", () => {
  test("never prunes unconditional CSS, non-width @media, complex selectors, @supports, @layer, or nested rules", () => {
    const body =
      '<main><h1>Pricing</h1><p>Current plan is $49 per month for everyone.</p>' +
      '<div class="retired-plan"><p>Retired plan $15/mo</p></div>' +
      '<div class="dark-hidden"><p>Dark mode hidden</p></div>' +
      '<div class="print-hidden"><p>Print hidden</p></div>' +
      '<div class="hover-hidden"><p>Hover hidden</p></div>' +
      '<div class="only-hidden"><p>Only screen hidden</p></div>' +
      '<div class="not-hidden"><p>Not screen hidden</p></div>' +
      '<div class="range-hidden"><p>Range syntax hidden</p></div>' +
      '<div class="world-shell" data-mode="game"><p>Complex attr hidden</p></div>' +
      '<div class="compound"><p class="inner">Descendant hidden</p></div>' +
      '<div class="supports-hidden"><p>Supports hidden</p></div>' +
      '<div class="layer-hidden"><p>Layer hidden</p></div>' +
      '<div class="nested-hidden"><p>Nested hidden</p></div>' +
      '<div class="vis-hidden"><p>Visibility hidden</p></div></main>';
    const css = [
      ".retired-plan { display: none }",
      "@media (prefers-color-scheme: dark) { .dark-hidden { display: none !important } }",
      "@media print { .print-hidden { display: none !important } }",
      "@media (hover: hover) { .hover-hidden { display: none !important } }",
      "@media only screen and (min-width: 1200px) { .only-hidden { display: none !important } }",
      "@media not screen and (max-width: 800px) { .not-hidden { display: none !important } }",
      "@media (width >= 768px) { .range-hidden { display: none !important } }",
      '@media (min-width: 1200px) { .world-shell[data-mode="game"] { display: none !important } }',
      "@media (min-width: 1200px) { .compound .inner { display: none !important } }",
      "@supports (display: grid) { .supports-hidden { display: none !important } }",
      "@layer utilities { @media (min-width: 1200px) { .layer-hidden { display: none !important } } }",
      "@media (min-width: 1200px) { .nested-hidden { & { display: none !important } } }",
      "@media (min-width: 1200px) { .vis-hidden { visibility: hidden !important } }",
    ].join("\n");

    const out = optimizeHtml(page(css, body));
    for (const kept of [
      "Retired plan $15/mo",
      "Dark mode hidden",
      "Print hidden",
      "Hover hidden",
      "Only screen hidden",
      "Not screen hidden",
      "Range syntax hidden",
      "Complex attr hidden",
      "Descendant hidden",
      "Supports hidden",
      "Layer hidden",
      "Nested hidden",
      "Visibility hidden",
    ]) {
      assert.ok(out.includes(kept), `must not prune: ${kept}`);
    }
  });

  test("cascade overrides: later display:block, !important, inline style, and unclear overrides", () => {
    const base = "<main><h1>Pricing</h1><p>Keep this visible desktop content here.</p>";

    // Later unconditional display:block overrides non-important width @media display:none.
    const overriddenLater = page(
      "@media (min-width: 768px) { .mob { display: none } } .mob { display: block }",
      `${base}<div class="mob"><p>Shown by later rule</p></div></main>`,
    );
    assert.ok(optimizeHtml(overriddenLater).includes("Shown by later rule"));

    // Earlier unconditional display:flex is beaten by later width @media display:none.
    const overriddenEarlier = page(
      ".mob { display: flex } @media (min-width: 768px) { .mob { display: none } }",
      `${base}<div class="mob"><p>Hidden by later media rule</p></div></main>`,
    );
    assert.ok(!optimizeHtml(overriddenEarlier).includes("Hidden by later media rule"));

    // Higher-specificity #id display:block beats .class display:none.
    const higherSpec = page(
      "#keep { display: block } @media (min-width: 768px) { .mob { display: none } }",
      `${base}<div id="keep" class="mob"><p>Shown by id specificity</p></div></main>`,
    );
    assert.ok(optimizeHtml(higherSpec).includes("Shown by id specificity"));

    // !important display:none beats non-important #id display:block and non-important inline style="display:flex".
    const importantWins = page(
      "#keep { display: block } @media (min-width: 1200px) { .mob { display: none !important } }",
      `${base}<div id="keep" class="mob" style="display: flex"><p>Beaten by important</p></div></main>`,
    );
    assert.ok(!optimizeHtml(importantWins).includes("Beaten by important"));

    // Inline style="display: block" beats non-important width @media display:none.
    const inlineWins = page(
      "@media (min-width: 768px) { .mob { display: none } }",
      `${base}<div class="mob" style="display: block"><p>Inline beats normal</p></div></main>`,
    );
    assert.ok(optimizeHtml(inlineWins).includes("Inline beats normal"));

    // Inline style="display: block !important" beats width @media display:none !important.
    const inlineImportantWins = page(
      "@media (min-width: 1200px) { .mob { display: none !important } }",
      `${base}<div class="mob" style="display: block !important"><p>Inline important wins</p></div></main>`,
    );
    assert.ok(optimizeHtml(inlineImportantWins).includes("Inline important wins"));

    // Unclear @media display:block blocks non-important pruning, but non-important unclear does not beat !important.
    const unclearShow = page(
      "@media (min-width: 768px) { .mob { display: none } } @media (hover: hover) { .mob { display: block } }",
      `${base}<div class="mob"><p>Unclear show blocks normal</p></div></main>`,
    );
    assert.ok(optimizeHtml(unclearShow).includes("Unclear show blocks normal"));

    const unclearImportantShow = page(
      "@media (min-width: 1200px) { .mob { display: none !important } } @media (hover: hover) { .mob { display: block !important } }",
      `${base}<div class="mob"><p>Unclear important blocks important</p></div></main>`,
    );
    assert.ok(optimizeHtml(unclearImportantShow).includes("Unclear important blocks important"));

    // @layer !important display:block beats unlayered display:none !important.
    const layerImportantShow = page(
      "@media (min-width: 1200px) { .mob { display: none !important } } @layer overrides { .mob { display: block !important } }",
      `${base}<div class="mob"><p>Layered important blocks</p></div></main>`,
    );
    assert.ok(optimizeHtml(layerImportantShow).includes("Layered important blocks"));

    // Unconditional display:none + width @media display:none on the same element stays unpruned (keeps css_hidden_content_revealed intact).
    const bothUnconditionalAndMedia = page(
      ".retired { display: none } @media (min-width: 1200px) { .mob { display: none !important } }",
      `${base}<div class="retired mob"><p>Retired and mobile</p></div></main>`,
    );
    assert.ok(optimizeHtml(bothUnconditionalAndMedia).includes("Retired and mobile"));
  });

  test("never prunes html/head/body/main, inert templates, DSD, JSON-LD, canonical, or empties page below minTextLength", () => {
    const css = "@media (min-width: 1200px) { html, head, body, main, .mob { display: none !important } }";
    const protectedDoc = page(
      css,
      '<main class="mob"><h1>Main content stays</h1><p>Plenty of ordinary text inside main.</p></main>' +
      '<template><div class="mob">Inert template stays</div></template>' +
      '<div class="mob"><script type="application/ld+json">{"@type":"Product"}</script>Keep JSON-LD block</div>' +
      '<div class="mob"><link rel="canonical" href="https://example.com/p">Keep canonical block</div>',
    );
    const out = optimizeHtml(protectedDoc);
    assert.ok(out.includes("Main content stays"));
    assert.ok(out.includes("Inert template stays"));
    assert.ok(out.includes("Keep JSON-LD block"));
    assert.ok(out.includes("Keep canonical block"));

    // Mobile-only page where pruning would drop visible text below minTextLength fails closed (keeps text).
    const mobileOnly = page(
      "@media (min-width: 1200px) { .mob { display: none !important } }",
      '<div class="mob"><h1>Mobile only page</h1><p>All of the content is in this block.</p></div>',
    );
    const mobileOut = optimizeHtml(mobileOnly);
    assert.ok(mobileOut.includes("All of the content is in this block."));
  });

  test("handles malformed/misnested HTML and stray < / & boundaries safely", () => {
    const css = "@media (min-width: 1200px) { .mob { display: none !important } }";
    const filler = "<main><h1>Title</h1><p>Plenty of visible desktop content on this page.</p>";

    // Implicitly closed <p class="mob"> before <div> drops only <p>, leaving <div> intact.
    const implied = optimizeHtml(page(css, `${filler}<p class="mob">Mobile para<div>Desktop div</div></main>`));
    assert.ok(!implied.includes("Mobile para"));
    assert.ok(implied.includes("<div>Desktop div</div>"));

    // Misnested formatting tag <b><div class="mob">x</b>y</div> fails closed (never drops </b> leaving <b> open).
    const misnested = optimizeHtml(page(css, `${filler}<b><div class="mob">Misnested mobile</b>still inside</div></main>`));
    assert.ok(misnested.includes("Misnested mobile"));

    // Unclosed at EOF fails closed.
    const unclosed = optimizeHtml(page(css, `${filler}<div class="mob">Unclosed mobile tail`));
    assert.ok(unclosed.includes("Unclosed mobile tail"));

    // Stray `<` before pruned element must not join with following text to forge markup.
    const strayLt = optimizeHtml(page(css, `${filler}<<div class="mob">mobile</div>img evil></main>`));
    assert.ok(!strayLt.includes("<img evil>"));

    // Stray `&` before pruned element must not join into a character reference.
    const strayAmp = optimizeHtml(page(css, `${filler}<p>&<span class="mob">mobile</span>lt;img evil></p></main>`));
    assert.ok(!strayAmp.includes("&lt;img evil>"));
  });

  test("isEvaluatedWidthMediaBlock accepts pure width simple display:none and rejects complex/non-width/visibility", () => {
    assert.equal(isEvaluatedWidthMediaBlock("@media(min-width: 1200px)", ".hidden-72rtr7{display:none!important}"), true);
    assert.equal(isEvaluatedWidthMediaBlock("@media(min-width: 810px) and (max-width: 1199.98px)", ".hidden-qc6nev{display:none!important}"), true);
    assert.equal(isEvaluatedWidthMediaBlock("@media(min-width: 60.0625rem)", ".js .step-figure[data-astro-cid-x]{display:none}"), false);
    assert.equal(isEvaluatedWidthMediaBlock("@media(min-width: 1200px)", ".a{visibility:hidden}"), false);
    assert.equal(isEvaluatedWidthMediaBlock("@media(prefers-color-scheme: dark)", ".a{display:none}"), false);
    assert.equal(isEvaluatedWidthMediaBlock("@media(min-width: 1200px)", ".a{& .b{display:none}}"), false);
  });

  test("hostile 2 MiB CSS stays linear-time and fails closed cleanly", () => {
    const filler = "<main><h1>Title</h1><p>Plenty of ordinary visible desktop copy here.</p>";
    const cases = [
      `@media (min-width: 1200px) { ${".a{display:none}".repeat(25_000)} }`,
      `@media (min-width: 1200px) { ${"a,".repeat(100_000)}a { display: none } }`,
      `@media (min-width: 1200px) { ${"@layer x { ".repeat(5_000)} .mob { display: none } ${"}".repeat(5_000)} }`,
    ];
    for (const css of cases) {
      const html = page(css, `${filler}<div class="mob">Keep when over limit</div></main>`);
      const start = process.cpuUsage();
      const out = optimizeHtml(html);
      const ms = process.cpuUsage(start).user / 1000;
      assert.ok(ms < 1000, `too slow: ${ms.toFixed(1)} ms`);
      assert.ok(out.includes("Keep when over limit"), "must fail closed over CSS limits");
    }
  });
});
