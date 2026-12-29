import { test } from "node:test";
import assert from "node:assert/strict";
import { optimize, optimizeHtml } from "./index.mjs";
import { inspectHtml, parseTag, transformHtml } from "./html.mjs";

// Enough visible text that the shell heuristic never interferes with the
// tokenizer cases below.
const BODY = "<main><h1>Pricing</h1><p>Starter costs $19 per seat each month.</p></main>";
const wrap = inner => `<!doctype html><html><head><title>Pricing</title></head><body>${inner}${BODY}</body></html>`;

test("removes scripts, styles, heavy links and comments; keeps the rest", () => {
  const input = wrap(
    '<link rel="stylesheet" href="/a.css"><link rel="preload" href="/f.woff2" as="font"><link rel="modulepreload" href="/m.js">' +
      '<link rel="canonical" href="https://aster.example/pricing"><meta name="robots" content="noindex">' +
      '<style>p{}</style><!-- note --><script>alert(1)</script><script src="/x.js"></script>',
  );
  assert.equal(
    optimizeHtml(input),
    wrap('<link rel="canonical" href="https://aster.example/pricing"><meta name="robots" content="noindex">'),
  );
});

test("JSON-LD is preserved verbatim, including markup-like strings", () => {
  for (const json of [
    '{"@type":"Product","name":"Aster"}',
    '{"description":"<!-- not a comment -->"}',
    '{"description":"<style>h1{}</style> stays"}',
    '{"description":"</style> and <style> and <link rel=stylesheet>"}',
    '{"description":"<!--<script>x</script>-->"}',
    // Valid JSON-LD escapes "</script>" in strings; both escapes stay verbatim.
    '{"a":"<\\/script> ok","b":"<script>x<\\/script>"}',
    '{"a":"\\u003c/script\\u003e ok"}',
  ]) {
    const schema = `<script type="application/ld+json">${json}</script>`;
    const out = optimizeHtml(wrap(schema + "<script>drop()</script>"));
    assert.ok(out.includes(schema), json);
    assert.ok(!out.includes("drop()"), json);
  }
});

test("JSON-LD type matching is case-insensitive, trimmed and allows parameters", () => {
  for (const attr of [
    'type="application/ld+json"',
    "type='APPLICATION/LD+JSON'",
    'TYPE=" application/ld+json "',
    'type="application/ld+json; charset=utf-8"',
    "type=application/ld+json",
  ]) {
    const schema = `<script ${attr}>{"@type":"Thing"}</script>`;
    assert.ok(optimizeHtml(wrap(schema + "<script>x()</script>")).includes(schema), attr);
  }
  for (const attr of ['type="application/json"', 'type="text/ld+json"', 'type="module"', 'data-type="application/ld+json"', ""]) {
    const script = `<script ${attr}>{"@type":"Thing"}</script>`;
    assert.ok(!optimizeHtml(wrap(script)).includes("@type"), attr);
  }
});

test("comment-like text in title, textarea and attributes is untouched", () => {
  const input = wrap(
    '<textarea name="q"><!-- keep --> <script>also kept</script></textarea>' +
      '<a href="/x" title="<!-- attr -->" data-x="<script>">Link</a>' +
      "<xmp><!-- xmp keeps --></xmp>",
  ).replace("<title>Pricing</title>", "<title>Plans <!-- and --> prices</title>");
  const out = optimizeHtml(input);
  assert.ok(out.includes("<title>Plans <!-- and --> prices</title>"));
  assert.ok(out.includes('<textarea name="q"><!-- keep --> <script>also kept</script></textarea>'));
  assert.ok(out.includes('<a href="/x" title="<!-- attr -->" data-x="<script>">Link</a>'));
  assert.ok(out.includes("<xmp><!-- xmp keeps --></xmp>"));
});

test("tags and attributes are case-insensitive", () => {
  const input = wrap('<SCRIPT SRC="/a.js"></SCRIPT><Style>p{}</STYLE><LINK REL="StyleSheet" HREF="/a.css"><Script>x</script >');
  assert.equal(optimizeHtml(input), wrap(""));
});

test("rel is a whitespace-separated token list", () => {
  for (const rel of ["alternate stylesheet", "Alternate  StyleSheet", "preload\tstylesheet", " modulepreload ", "stylesheet\nalternate"]) {
    assert.equal(optimizeHtml(wrap(`<link rel="${rel}" href="/a.css">`)), wrap(""), rel);
  }
  for (const rel of ["canonical", "alternate", "icon", "stylesheets", "preloaded", "prefetch", "dns-prefetch"]) {
    const link = `<link rel="${rel}" href="/a">`;
    assert.equal(optimizeHtml(wrap(link)), wrap(link), rel);
  }
});

test("quoted > inside attributes does not end the tag", () => {
  const input = wrap('<script data-x="a>b" src="/a.js"></script><a href="/p" title="1 > 0">ok</a>');
  assert.equal(optimizeHtml(input), wrap('<a href="/p" title="1 > 0">ok</a>'));
});

test("script data escape states follow the HTML tokenizer", () => {
  // Inside <!-- <script> ... the first </script> does not close the element.
  const tricky = '<script><!--<script>a()</script>b()--></script>';
  assert.equal(optimizeHtml(wrap(tricky + "<p>after</p>")), wrap("<p>after</p>"));
  const simple = "<script>if (a < b && c > d) { s = '</scrip' + 't>'; }</script>";
  assert.equal(optimizeHtml(wrap(simple + "<p>after</p>")), wrap("<p>after</p>"));
});

test("comment forms", () => {
  for (const comment of ["<!---->", "<!-->", "<!--->", "<!-- a -- b -->", "<!-- x --!>", "<!--[if IE]><p>old</p><![endif]-->"]) {
    assert.equal(optimizeHtml(wrap(comment + "<p>after</p>")), wrap("<p>after</p>"), comment);
  }
});

test("doctype, processing-instruction-like and bogus markup are kept verbatim", () => {
  const input = wrap("<?xml-stylesheet x?><p>a</p></ x><![CDATA[ y ]]>");
  assert.equal(optimizeHtml(input), input);
});

test("stray < and > in text are content, not markup", () => {
  const input = wrap("<p>Seats: < 5 seats or > $100 per month; 3<4 and a <= b; x < y > z</p>");
  assert.equal(optimizeHtml(input), input); // nothing to remove: identical
  const withScript = input.replace("<body>", '<body><script src="/a.js"></script>');
  assert.equal(optimizeHtml(withScript), input);
});

test("svg content and CDATA are handled", () => {
  const svg = '<svg viewBox="0 0 1 1"><title>Chart</title><style>.a{}</style><script/><text>Revenue</text><![CDATA[ <!-- x --> ]]></svg>';
  const out = optimizeHtml(wrap(svg));
  assert.ok(out.includes("<title>Chart</title>"));
  assert.ok(out.includes("<![CDATA[ <!-- x --> ]]>"));
  assert.ok(!out.includes("<style>"));
  assert.ok(!out.includes("<script/>"));
});

test("noscript content stays and counts as content only when real", () => {
  const input = wrap('<noscript><img src="/pixel.gif" alt=""><!-- c --></noscript>');
  assert.equal(optimizeHtml(input), wrap('<noscript><img src="/pixel.gif" alt=""></noscript>'));
});

test("plaintext swallows the rest of the document as text", () => {
  const input = wrap("") + "<plaintext><script>kept as text</script>";
  assert.equal(optimizeHtml(input.replace(BODY, BODY + "<!-- c -->")), input);
});

test("output is deterministic and idempotent", () => {
  const input = wrap('<script>x</script><!-- y --><style>z</style><link rel=stylesheet href=/a.css>');
  const once = optimizeHtml(input);
  assert.equal(optimizeHtml(input), once);
  assert.equal(optimizeHtml(once), once);
});

test("malformed input falls back to the original string", () => {
  for (const tail of [
    "<script>never closed",
    '<script type="application/ld+json">{"a":1}',
    "<style>p{}",
    "<!-- never closed",
    '<link rel="stylesheet" href="/a.css"',
    '<a href="/x',
    "<title>open",
    "<textarea>open",
    "<!DOCTYPE html",
    "<script>x</script",
    "<a",
    "</a",
  ]) {
    const input = wrap('<script src="/a.js"></script>') + tail;
    assert.equal(optimizeHtml(input), input, tail);
  }
});

test("a trailing stray < or </ is just text", () => {
  const input = wrap('<script src="/a.js"></script>') + "1 < ";
  assert.equal(optimizeHtml(input), wrap("") + "1 < ");
  const input2 = wrap('<script src="/a.js"></script>') + "</";
  assert.equal(optimizeHtml(input2), wrap("") + "</");
});

test("binary, NUL, non-HTML text and non-string inputs", () => {
  const nul = wrap("<script>x</script>\u0000");
  assert.equal(optimizeHtml(nul), nul);
  const plain = "Starter costs $19 per seat each month. Team costs $49.";
  assert.equal(optimizeHtml(plain), plain);
  const json = '{"price":19,"currency":"USD","plan":"Starter plan for teams"}';
  assert.equal(optimizeHtml(json), json);
  assert.equal(optimizeHtml(""), "");
  for (const value of [undefined, null, 42, {}, ["<p>"]]) assert.equal(optimizeHtml(value), value);
});

test("maxBytes caps the input size in UTF-8 bytes", () => {
  const input = wrap("<script>x</script>");
  const bytes = new TextEncoder().encode(input).length;
  assert.equal(optimizeHtml(input, { maxBytes: bytes - 1 }), input);
  assert.equal(optimizeHtml(input, { maxBytes: bytes }), wrap(""));
  const euro = wrap("<script>x</script><p>€€€€€€€€</p>");
  const euroBytes = new TextEncoder().encode(euro).length;
  assert.ok(euroBytes > euro.length);
  assert.equal(optimizeHtml(euro, { maxBytes: euro.length }), euro); // fits in code units, not in bytes
  assert.notEqual(optimizeHtml(euro, { maxBytes: euroBytes }), euro);
  const overOneMib = wrap("<script>x</script>" + "a".repeat(1_500_000));
  assert.equal(optimizeHtml(overOneMib), wrap("a".repeat(1_500_000)));
  const big = wrap("<script>x</script>" + "a".repeat(2_097_152));
  assert.equal(optimizeHtml(big), big);
});

test("JavaScript shells are returned unchanged", () => {
  for (const shell of [
    '<div id="root"></div><script src="/bundle.js"></script>',
    '<!doctype html><html><head><title>React App with a long title text</title></head><body><div id="root"></div><script src="/static/js/main.js"></script></body></html>',
    '<html><body><div id="__next"></div><noscript>You need to enable JavaScript to run this app.</noscript><script src="/_next/main.js"></script></body></html>',
    '<html><body><noscript><p>Please turn on JavaScript to view pricing and plans for your whole team.</p></noscript><div id="app"></div><script src="/a.js"></script></body></html>',
    '<html><body><p>JavaScript is required.</p><script src="/a.js"></script></body></html>',
    '<html><body><div id="app">Loading…</div><script src="/a.js"></script></body></html>',
    "<html><head><style>p{}</style></head><body><!-- nothing --></body></html>",
  ]) assert.equal(optimizeHtml(shell), shell, shell);
});

test("concise real pages are not mistaken for shells", () => {
  const facts = `<main><h1>Pricing</h1><table><tr><th>Starter</th><td>$19 per seat</td></tr></table>
<p>Only the Team plan supports custom fields.</p><a href="/guides/migration">Check compatibility</a></main>`;
  const input = `<!doctype html><title>Pricing</title><body>${facts}<script src="/app.js"></script>`;
  assert.equal(optimizeHtml(input), `<!doctype html><title>Pricing</title><body>${facts}`);

  const withNotice = `<body>${facts}<noscript>Enable JavaScript for live chat.</noscript><script src="/chat.js"></script>`;
  assert.equal(optimizeHtml(withNotice), `<body>${facts}<noscript>Enable JavaScript for live chat.</noscript>`);
});

test("minTextLength is configurable", () => {
  const input = '<p>Plans</p><script src="/a.js"></script>';
  assert.equal(optimizeHtml(input), input);
  assert.equal(optimizeHtml(input, { minTextLength: 3 }), "<p>Plans</p>");
});

test("JavaScript notices only trigger the shell fallback when a script was removed", () => {
  const staticPage = "<!doctype html><title>Plans</title><style>p{}</style><h1>Plans</h1><p>Starter costs $19/seat. Static HTML; no JavaScript is required.</p>";
  assert.equal(optimizeHtml(staticPage), staticPage.replace("<style>p{}</style>", ""));
  for (const phrase of ["Works without JavaScript.", "Not JavaScript needed here.", "Never any JavaScript is necessary."]) {
    const page = `<h1>Plans</h1><p>Starter costs $19/seat. ${phrase}</p><style>p{}</style>`;
    assert.equal(optimizeHtml(page), page.replace("<style>p{}</style>", ""), phrase);
  }
  // Notice without a removed script: not a shell (there is no script to need).
  const noticeOnly = "<h1>Plans</h1><p>Please enable JavaScript. Starter costs $19.</p><style>p{}</style>";
  assert.equal(optimizeHtml(noticeOnly), noticeOnly.replace("<style>p{}</style>", ""));
  // Real shells still fall back.
  for (const shell of [
    '<html><body><p>JavaScript is required.</p><script src="/a.js"></script></body></html>',
    '<html><body><p>Please enable JavaScript to see our pricing plans today.</p><script src="/a.js"></script></body></html>',
    '<div id="root"></div><script src="/bundle.js"></script>',
  ]) assert.equal(optimizeHtml(shell), shell, shell);
});

test("optimized !== html if and only if transformed", () => {
  const input = wrap("<script>x</script>");
  assert.notEqual(optimizeHtml(input), input);
  for (const same of [wrap(""), '<div id="root"></div><script src="/b.js"></script>', "<p>unclosed <style>"]) {
    assert.equal(optimizeHtml(same), same);
  }
});

test("inert <template> content is kept verbatim and is not page text", () => {
  const snippet =
    '<template id="snippet"><!-- embed --><link rel="stylesheet" href="/w.css"><style>.w{color:navy}</style><div class="w"></div><script src="/w.js"></script></template>';
  const input = wrap(snippet + '<script src="/a.js"></script><!-- c -->');
  assert.equal(optimizeHtml(input), wrap(snippet));
  // Raw-text boundaries are still honoured inside the template.
  const tricky = '<template><script>if (a < b) "</template>"; </script><style>p::after{content:"</template>"}</style></template>';
  assert.equal(optimizeHtml(wrap(tricky + "<script>x()</script>")), wrap(tricky));
});

test("text inside an inert <template> does not stop shell detection", () => {
  const shell =
    '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><template id="pricing-tpl"><h2>Team Plan</h2><p>$49/seat/mo billed annually.</p></template><script src="/app.js"></script></body></html>';
  assert.equal(optimizeHtml(shell), shell);
  const nested = '<div id="root"></div><template><template><p>Team plan costs $49 per seat per month.</p></template><p>Starter costs $19 per seat.</p></template><script src="/a.js"></script>';
  assert.equal(optimizeHtml(nested), nested);
  // A Declarative Shadow DOM template is inert inside a plain template.
  const dsdInInert = '<div id="root"></div><template><div><template shadowrootmode="open"><p>Team plan costs $49 per seat per month.</p></template></div></template><script src="/a.js"></script>';
  assert.equal(optimizeHtml(dsdInInert), dsdInInert);
});

test("an unclosed <template> falls back", () => {
  for (const tail of ["<template><p>x</p>", "<template><template><p>x</p></template>", '<template><plaintext>x', "<template><svg><p>x</template>"]) {
    const input = wrap('<script src="/a.js"></script>') + tail;
    assert.equal(optimizeHtml(input), input, tail);
  }
});

test("Declarative Shadow DOM content renders without script and counts as real content", () => {
  const dsd = '<pricing-card><template shadowrootmode="open"><style>:host{display:block}</style><h2>Team</h2><p>Team plan costs $49 per seat per month.</p></template></pricing-card>';
  const input = `<div id="root">${dsd}</div><script src="/a.js"></script>`;
  assert.equal(optimizeHtml(input), `<div id="root">${dsd.replace("<style>:host{display:block}</style>", "")}</div>`);
  const closed = input.replace('shadowrootmode="open"', 'shadowrootmode="closed"');
  assert.notEqual(optimizeHtml(closed), closed);
});

test("CDATA inside foreign <style>/<script> never closes the element early", () => {
  const style = '<svg><style><![CDATA[ .note::after { content: "</style>"; } ]]></style><text>Price $49</text></svg>';
  assert.equal(optimizeHtml(wrap(style)), wrap("<svg><text>Price $49</text></svg>"));
  const script = '<svg><script><![CDATA[ var s = "</script>"; ]]></script><text>Price $49</text></svg>';
  assert.equal(optimizeHtml(wrap(script)), wrap("<svg><text>Price $49</text></svg>"));
  const mathStyle = '<math><style><!-- </style> --></style><mi>x</mi></math>';
  assert.equal(optimizeHtml(wrap(mathStyle)), wrap("<math><mi>x</mi></math>"));
  for (const open of [
    "<svg><style><![CDATA[ .a{} </style><text>Price $49</text></svg>",
    '<svg><script><![CDATA[ var s = "</script>"; </script><text>Price $49</text></svg>',
    "<svg><style><!-- </style>",
  ]) {
    const input = wrap(open);
    assert.equal(optimizeHtml(input), input, open);
  }
});

test("negated JavaScript requirements on short real pages are not shell notices", () => {
  for (const phrase of [
    "This pricing page does not require JavaScript.",
    "You do not need to enable JavaScript to read prices.",
    "This page doesn't require JavaScript.",
    "You don\u2019t need to turn on JavaScript here.",
    "There is no need to enable JavaScript.",
    "It works without JavaScript.",
  ]) {
    const page = `<h1>Plans</h1><p>Starter costs $19/seat. ${phrase}</p><script src="/analytics.js"></script>`;
    assert.equal(optimizeHtml(page), page.replace('<script src="/analytics.js"></script>', ""), phrase);
  }
  for (const shell of [
    '<html><body><p>JavaScript is required.</p><script src="/a.js"></script></body></html>',
    '<html><body><p>Please enable JavaScript to see our pricing plans today.</p><script src="/a.js"></script></body></html>',
    '<html><body><p>This page does not work; please enable JavaScript to view prices.</p><script src="/a.js"></script></body></html>',
  ]) assert.equal(optimizeHtml(shell), shell, shell);
});

test("<template shadowrootmode> with a value other than open/closed is an inert template", () => {
  const repro = '<!doctype html><html><body><div id="root"></div><template shadowrootmode="invalid"><p>Starter costs $29 per seat per month.</p></template><script src="/bundle.js"></script></body></html>';
  assert.equal(optimizeHtml(repro), repro, "JS shell fallback: invalid mode is not Declarative Shadow DOM");

  for (const mode of ['shadowrootmode=""', 'shadowrootmode=" open "', "shadowrootmode", 'shadowrootmode="invalid"', 'shadowrootmode="opened"']) {
    const shell = `<div id="root"></div><template ${mode}><p>Team plan costs $49 per seat per month.</p></template><script src="/a.js"></script>`;
    assert.equal(optimizeHtml(shell), shell, `${mode}: not counted as visible text`);
    const tpl = `<template ${mode}><style>.x{}</style><!-- c --><script src="/t.js"></script><p>x</p></template>`;
    const input = wrap(tpl + '<script src="/a.js"></script>');
    assert.equal(optimizeHtml(input), wrap(tpl), `${mode}: contents preserved verbatim`);
  }
});

test("<template shadowrootmode> open, OPEN and closed render without JS", () => {
  for (const mode of ['shadowrootmode="open"', 'shadowrootmode="OPEN"', 'shadowrootmode="closed"', "shadowrootmode='Closed'"]) {
    const input = `<div id="root"><x-card><template ${mode}><style>:host{display:block}</style><p>Team plan costs $49 per seat per month.</p></template></x-card></div><script src="/a.js"></script>`;
    assert.equal(
      optimizeHtml(input),
      `<div id="root"><x-card><template ${mode}><p>Team plan costs $49 per seat per month.</p></template></x-card></div>`,
      mode,
    );
  }
});

// ---------------------------------------------------------------------------
// OPT-02: partial app shells and hidden text masking a shell.

const CHROME_HEADER =
  '<header><a href="/">Aster</a><p>The workspace for modern teams who plan, write and ship together every day.</p></header>' +
  '<nav><a href="/product">Product overview</a> <a href="/pricing">Pricing and plans</a> <a href="/customers">Customer stories</a> <a href="/docs">Documentation</a> <a href="/blog">Company blog</a></nav>';
const CHROME_FOOTER =
  '<footer><p>Aster Inc. builds collaborative planning software for distributed teams around the world.</p><a href="/privacy">Privacy policy</a> <a href="/terms">Terms of service</a> <a href="/security">Security</a></footer>';
const NEXT_DATA = '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"plan":"Team","price":49}}}</script>';

function assertFallback(html, reason) {
  assert.equal(optimizeHtml(html), html, reason);
  assert.equal(transformHtml(html), null, reason);
  const r = inspectHtml(html);
  assert.equal(r.reason, reason, html);
  assert.equal(r.html, null);
  assert.equal(r.changed, false);
}

test("partial app shell: chrome + closed dialog + empty <main><div id=root>", () => {
  const html =
    `<!doctype html><html><head><title>Pricing</title></head><body>${CHROME_HEADER}` +
    "<dialog><h2>Cookie preferences</h2><p>We use cookies to improve your experience and measure traffic on our site.</p></dialog>" +
    `<main><div id="root"></div></main>${CHROME_FOOTER}${NEXT_DATA}<script src="/_next/static/chunks/main.js"></script></body></html>`;
  assertFallback(html, "html_shell");
  const { stats } = inspectHtml(html);
  assert.ok(stats.visibleChars >= 200, "chrome alone is substantial");
  assert.equal(stats.nonChromeChars, 0);
  assert.equal(stats.droppedScripts, 2);
});

test("partial app shell without <main>: nav + empty #__next + hidden text + footer", () => {
  const html =
    `<!doctype html><html><body>${CHROME_HEADER}<div id="__next"></div>` +
    "<div hidden><p>Choose a plan that fits your team. Starter $19, Team $49, Enterprise contact sales.</p></div>" +
    `${CHROME_FOOTER}${NEXT_DATA}<script src="/_next/static/chunks/main.js"></script></body></html>`;
  assertFallback(html, "html_shell");
});

test("hidden or closed-dialog text never masks an empty app shell", () => {
  for (const masked of [
    '<div id="root"></div><div hidden><h2>Cookie settings</h2><p>We use cookies to personalise content and analyse traffic across our websites.</p></div><script src="/app.js"></script>',
    '<div id="root"></div><dialog><h2>Subscribe</h2><p>Get product updates and pricing news delivered every single week to your inbox.</p></dialog><script src="/app.js"></script>',
    '<div id="root"></div><div HIDDEN="hidden"><p>Long cookie consent modal text explaining every tracking category in detail.</p></div><script src="/app.js"></script>',
    '<div id="app"></div><section hidden><div><div><p>Pricing is loaded by the app; Starter $19, Team $49 per seat.</p></div></div></section><script src="/app.js"></script>',
  ]) {
    assertFallback(masked, "html_shell");
    assert.equal(inspectHtml(masked).stats.visibleChars, 0, masked);
  }
});

test("hidden=until-found text is visible", () => {
  const page = '<div hidden="until-found"><p>Starter costs $19 per seat each month, billed annually.</p></div><script src="/app.js"></script>';
  assert.equal(optimizeHtml(page), page.replace('<script src="/app.js"></script>', ""));
  const upper = page.replace("until-found", "UNTIL-FOUND");
  assert.equal(optimizeHtml(upper), upper.replace('<script src="/app.js"></script>', ""));
});

test("nested same-name elements inside hidden/mount scopes close on the right end tag", () => {
  const pricing = "<p>Starter costs $19 per seat each month.</p>";
  const hiddenNested = `<div hidden><div>cookie</div><div><div>modal</div></div></div><main>${pricing}</main><script src="/a.js"></script>`;
  const r = inspectHtml(hiddenNested);
  assert.equal(r.reason, "optimized");
  assert.equal(r.html, hiddenNested.replace('<script src="/a.js"></script>', ""));
  assert.ok(!r.html.includes("<script"));
  assert.equal(r.stats.visibleChars, 31); // only the pricing paragraph

  const mountNested = `<div id="__next"><div><p>Team</p></div><div><p>$49/seat per month, billed yearly for teams.</p></div></div><script src="/a.js"></script>`;
  assert.equal(inspectHtml(mountNested).reason, "optimized");

  // A hidden void element opens no scope; a self-closing <div hidden/> does (HTML ignores the slash).
  const voids = `<img hidden src="/x.png" alt=""><br hidden><input hidden name="q"><main>${pricing}</main><script src="/a.js"></script>`;
  assert.equal(inspectHtml(voids).reason, "optimized");
  const selfClosing = `<div hidden/><main>${pricing}</main><script src="/a.js"></script>`;
  assert.equal(inspectHtml(selfClosing).reason, "html_shell");
  // A tracked ancestor's end tag closes a hidden descendant that was never closed.
  const unclosed = `<div id="root"><p hidden>cookie</div><main>${pricing}</main><script src="/a.js"></script>`;
  assert.equal(inspectHtml(unclosed).reason, "optimized");
  // Untracked ancestors are not followed (no tree builder): the hidden scope
  // stays open, which only ever hides more text and falls back, never rewrites.
  const untracked = `<section><div hidden>cookie</section><main>${pricing}</main><script src="/a.js"></script>`;
  assert.equal(inspectHtml(untracked).reason, "html_shell");
});

test("<dialog open> and a hidden cookie modal next to real pricing optimize", () => {
  const pricing = "<main><h1>Pricing</h1><p>Starter costs $19 per seat each month. Team costs $49.</p></main>";
  const open = `<dialog open><p>Welcome back! Prices below are in USD.</p></dialog>${pricing}<script src="/a.js"></script>`;
  const r = inspectHtml(open);
  assert.equal(r.reason, "optimized");
  assert.equal(r.html, open.replace('<script src="/a.js"></script>', ""));
  assert.ok(r.stats.visibleChars > countLetters(pricing));

  const dialogOnly = '<dialog open><p>Starter costs $19 per seat each month.</p></dialog><script src="/a.js"></script>';
  assert.equal(inspectHtml(dialogOnly).reason, "optimized");

  const cookie = `<div hidden id="cookie-banner"><p>We use cookies. Accept all or manage your preferences.</p></div>${pricing}<script src="/a.js"></script>`;
  const out = optimizeHtml(cookie);
  assert.equal(out, cookie.replace('<script src="/a.js"></script>', ""));
  assert.ok(out.includes('<div hidden id="cookie-banner">'), "hidden elements are kept verbatim");
});

function countLetters(html) {
  return (html.replace(/<[^>]*>/g, "").match(/[\p{L}\p{N}\p{Sc}]/gu) || []).length;
}

test("<main hidden> is not an empty <main>", () => {
  const page = '<main hidden></main><article><h1>Pricing</h1><p>Starter costs $19 per seat each month.</p></article><script src="/a.js"></script>';
  assert.equal(inspectHtml(page).reason, "optimized");
  // A <main> inside a hidden subtree is not counted either.
  const nested = '<div hidden><main></main></div><article><p>Starter costs $19 per seat each month.</p></article><script src="/a.js"></script>';
  assert.equal(inspectHtml(nested).reason, "optimized");
});

test("long chrome around a short 'enable JavaScript' notice is a shell", () => {
  const html = `<!doctype html><body>${CHROME_HEADER}<main><p>Please enable JavaScript to view pricing</p></main>${CHROME_FOOTER}<script src="/app.js"></script></body>`;
  const r = inspectHtml(html);
  assert.ok(r.stats.visibleChars >= 200);
  assert.ok(r.stats.nonChromeChars < 200);
  assertFallback(html, "html_shell");
  // Without a removed script it is a static page and optimizes.
  const noScript = html.replace('<script src="/app.js"></script>', "<style>p{}</style>");
  assert.equal(inspectHtml(noScript).reason, "optimized");
});

test("partial-shell checks never fire on script-free static pages", () => {
  for (const page of [
    `${CHROME_HEADER}<main></main>${CHROME_FOOTER}<!-- c -->`,
    `${CHROME_HEADER}<div id="root"></div>${CHROME_FOOTER}<style>p{}</style>`,
    `${CHROME_HEADER}<main><p>Please enable JavaScript to view pricing</p></main>${CHROME_FOOTER}<!-- c -->`,
  ]) assert.equal(inspectHtml(page).reason, "optimized", page);
});

test("a mount with little text is fine when real content sits beside it", () => {
  const page = '<div id="root"></div><article><h1>Pricing</h1><p>Starter costs $19 per seat each month.</p></article><script src="/a.js"></script>';
  assert.equal(inspectHtml(page).reason, "optimized");
  // Content only in the chrome, beside an empty mount: shell.
  const chromeOnly = `${CHROME_HEADER}<div id="app"></div>${CHROME_FOOTER}<script src="/a.js"></script>`;
  assert.equal(inspectHtml(chromeOnly).reason, "html_shell");
  // Mount ids are exact matches.
  const other = `${CHROME_HEADER}<div id="root-portal"></div><div id="App"></div>${CHROME_FOOTER}<script src="/a.js"></script>`;
  assert.equal(inspectHtml(other).reason, "optimized");
});

test("a complete server-rendered React page optimizes", () => {
  const html =
    '<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><title>Pricing | Aster</title>' +
    '<link rel="preload" href="/_next/static/media/font.woff2" as="font"/><link rel="stylesheet" href="/_next/static/css/app.css"/>' +
    '<script src="/_next/static/chunks/webpack.js" defer=""></script></head><body>' +
    '<div id="__next"><header><nav><a href="/">Aster</a><a href="/pricing">Pricing</a></nav></header>' +
    '<main><h1>Pricing</h1><section><h2>Starter</h2><p>$<!-- -->19<!-- --> per seat / month</p></section>' +
    '<section><h2>Team</h2><p>$<!-- -->49<!-- --> per seat / month</p><!--$--><p>Includes SSO and audit logs.</p><!--/$--></section></main>' +
    "<footer><p>© 2026 Aster Inc.</p></footer></div>" +
    '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"price":49}},"page":"/pricing"}</script>' +
    '<script>self.__next_f=self.__next_f||[];self.__next_f.push([0]);self.__next_f.push([1,"1:HL[\\"/_next/static/css/app.css\\",\\"style\\"]\\n"])</script>' +
    '<script src="/_next/static/chunks/main-app.js" async=""></script></body></html>';
  const r = inspectHtml(html);
  assert.equal(r.reason, "optimized");
  assert.equal(r.changed, true);
  assert.ok(r.html.includes("<p>$19 per seat / month</p>"));
  assert.ok(r.html.includes("<p>$49 per seat / month</p>"));
  assert.ok(!r.html.includes("<script"));
  assert.ok(!r.html.includes("__next_f"));
  assert.ok(!r.html.includes("<!--"));
  assert.ok(r.html.includes('<div id="__next">'));
  assert.equal(r.stats.droppedScripts, 4);
  assert.equal(r.stats.keptJsonLd, 0);
  assert.equal(r.stats.droppedLinks, 2);
  assert.equal(r.stats.droppedComments, 6);
});

// ---------------------------------------------------------------------------
// OPT-03: unresolved streamed React Suspense boundaries.

const SUSPENSE_CHROME = "<header><h1>Aster pricing</h1><p>Plans for every team, from solo makers to large companies.</p></header>";
const streamed = (swap, { template = "B:0", segment = "S:0" } = {}) =>
  `<!doctype html><html><body>${SUSPENSE_CHROME}<main><h2>Plans</h2><p>Compare plans and pick the right one for your team.</p><!--$?--><template id="${template}"></template><p>Loading pricing…</p><!--/$--></main>` +
  `<div hidden id="${segment}"><p>Team: $49/seat/mo</p></div><script>${swap}</script></body></html>`;

test("an unresolved streamed Suspense boundary falls back", () => {
  const html = streamed('$RC("B:0","S:0")');
  assertFallback(html, "streamed_suspense");
  const { stats } = inspectHtml(html);
  assert.equal(stats.droppedScripts, 1);
  // Without the swap call the same page would optimize: the hidden segment
  // is kept verbatim but its text never counts as visible.
  const plain = inspectHtml(html.replace('$RC("B:0","S:0")', "x()"));
  assert.equal(plain.reason, "optimized");
  assert.ok(plain.html.includes('<div hidden id="S:0"><p>Team: $49/seat/mo</p></div>'));
  assert.equal(plain.stats.visibleChars, stats.visibleChars);
});

test("Suspense swap helpers: inline definitions, $RS, $RX, quotes and custom prefixes", () => {
  for (const [swap, ids] of [
    ["$RC('B:0','S:0')", undefined],
    ['$RC=function(b,c,e){c=document.getElementById(c);c.parentNode.removeChild(c)};$RC("B:0","S:0")', undefined],
    ['$RC = function (b, c) {};\n$RC( "B:0" , "S:0" );', undefined],
    ['$RS("S:0","P:0")', undefined],
    ['$RX("B:0","Something went wrong")', undefined],
    ['$RX("B:0")', undefined],
    ['$RC("app:B:0","app:S:0")', { template: "app:B:0", segment: "app:S:0" }],
    ['$RC("B:7","app:S:0")', { segment: "app:S:0" }], // the hidden segment id alone is enough
    ['$RC("B:0","S:9")', undefined], // the template id alone is enough
  ]) {
    assertFallback(streamed(swap, ids), "streamed_suspense");
  }
});

test("Suspense-like markup without a matching removed swap script optimizes", () => {
  const unrelatedHidden = `${SUSPENSE_CHROME}<main><p>Starter $19, Team $49 per seat.</p></main><div hidden id="S:0"><p>Survey</p></div><script src="/a.js"></script>`;
  assert.equal(inspectHtml(unrelatedHidden).reason, "optimized");
  const unrelatedTemplate = `${SUSPENSE_CHROME}<main><p>Starter $19, Team $49 per seat.</p><template id="B:0"><p>row</p></template></main><script src="/a.js"></script>`;
  assert.equal(inspectHtml(unrelatedTemplate).reason, "optimized");
  // Prose and code that discuss the helper are text, not a removed script.
  const prose = streamed("analytics()").replace("<h2>Plans</h2>", '<h2>Plans</h2><p>React calls <code>$RC("B:0","S:0")</code> to reveal a boundary.</p>');
  assert.equal(inspectHtml(prose).reason, "optimized");
  // Different ids: no overlap.
  assert.equal(inspectHtml(streamed('$RC("B:5","S:5")')).reason, "optimized");
  // Identifier characters before $RC mean another function.
  assert.equal(inspectHtml(streamed('x$RC("B:0","S:0");my_$RS("S:0","P:0")')).reason, "optimized");
  // A swap call inside a kept JSON-LD script or an inert template is not removed code.
  const jsonLd = streamed("x()").replace("<script>x()</script>", '<script type="application/ld+json">{"a":"$RC(\\"B:0\\",\\"S:0\\")"}</script><script>x()</script>');
  assert.equal(inspectHtml(jsonLd).reason, "optimized");
  const inTemplate = streamed("x()").replace("<script>x()</script>", '<template><script>$RC("B:0","S:0")</script></template><script>x()</script>');
  assert.equal(inspectHtml(inTemplate).reason, "optimized");
  // Completed boundaries carry no swap script.
  const completed = `${SUSPENSE_CHROME}<main><h2>Plans</h2><!--$--><p>Team: $49/seat/mo, billed annually</p><!--/$--></main><script src="/a.js"></script>`;
  const r = inspectHtml(completed);
  assert.equal(r.reason, "optimized");
  assert.ok(r.html.includes("<main><h2>Plans</h2><p>Team: $49/seat/mo, billed annually</p></main>"));
});

// ---------------------------------------------------------------------------
// Preservation: agent-facing metadata, forms and links survive; imperative tool scripts go.

test("an eligible page keeps JSON-LD, agent metadata, forms and canonical links", () => {
  const head =
    '<title>Aster pricing</title><meta name="description" content="Aster plans and prices">' +
    '<meta name="agent:search" content="/search?q={query}"><meta name="agent:tools" content="search-plans">' +
    '<link rel="canonical" href="https://aster.example/pricing"><link rel="alternate" type="text/markdown" href="/pricing.md">' +
    '<link rel="help" href="/docs/agents"><link rel="stylesheet" href="/a.css">' +
    '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Aster Team","offers":{"@type":"Offer","price":"49","priceCurrency":"USD"}}</script>';
  const body =
    "<main><h1>Pricing</h1><p>Starter costs $19 per seat each month. Team costs $49 per seat each month.</p>" +
    '<form method="GET" action="/search"><label>Search plans <input name="q" type="search"></label><button>Search</button></form>' +
    '<form toolname="search-plans" tooldescription="Search Aster plans by feature" toolautosubmit action="/search" method="get"><input name="q" toolparamdescription="Feature to look for"></form>' +
    '<a href="/docs/pricing-api">Pricing API docs</a></main>';
  const html = `<!doctype html><html><head>${head}</head><body>${body}<script src="/assets/tools.js" defer></script></body></html>`;
  const r = inspectHtml(html);
  assert.equal(r.reason, "optimized");
  assert.equal(r.html, html.replace('<link rel="stylesheet" href="/a.css">', "").replace('<script src="/assets/tools.js" defer></script>', ""));
  assert.equal(r.stats.keptJsonLd, 1);
  assert.equal(r.stats.droppedScripts, 1);
  assert.equal(r.stats.droppedLinks, 1);
});

test("a mandatory-JavaScript tools shell stays untouched", () => {
  const html =
    '<!doctype html><html><head><title>Aster</title><meta name="agent:tools" content="search-plans"></head>' +
    '<body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript><script src="/assets/tools.js" defer></script></body></html>';
  assertFallback(html, "html_shell");
});

// ---------------------------------------------------------------------------
// inspectHtml: reasons, stats and the onToken observer.

test("inspectHtml reports exact reasons", () => {
  const page = wrap('<script src="/a.js"></script><style>p{}</style><link rel="stylesheet" href="/a.css"><!-- c --><script type="application/ld+json">{}</script>');
  const optimized = inspectHtml(page);
  assert.deepEqual(optimized, {
    html: wrap('<script type="application/ld+json">{}</script>'),
    changed: true,
    reason: "optimized",
    stats: { visibleChars: 38, nonChromeChars: 38, droppedScripts: 1, keptJsonLd: 1, droppedStyles: 1, droppedLinks: 1, droppedComments: 1 },
  });

  const clean = wrap("");
  const same = inspectHtml(clean);
  assert.equal(same.reason, "no_change");
  assert.equal(same.html, clean);
  assert.equal(same.changed, false);
  assert.equal(same.stats.visibleChars, 38);

  for (const value of ["", undefined, null, 42, {}]) {
    const r = inspectHtml(value);
    assert.equal(r.reason, "empty_body");
    assert.equal(r.html, null);
    assert.equal(r.stats.droppedScripts, 0);
  }
  assert.equal(inspectHtml(page, { maxBytes: 10 }).reason, "too_large");
  assert.equal(inspectHtml(page + "\u0000").reason, "nul_byte");
  const malformed = inspectHtml(wrap("<!-- c -->") + "<script>never closed");
  assert.equal(malformed.reason, "malformed_html");
  assert.equal(malformed.html, null);
  assert.equal(malformed.stats.droppedComments, 1, "drop counters cover the input read before the error");
  assert.equal(inspectHtml('<div id="root"></div><script src="/b.js"></script>').reason, "html_shell");
  assert.equal(inspectHtml(streamed('$RC("B:0","S:0")')).reason, "streamed_suspense");
  assert.equal(inspectHtml("<p>Plans</p>", { minTextLength: 3 }).reason, "no_change");
});

test("transformHtml and optimizeHtml agree with inspectHtml", () => {
  for (const html of [wrap("<script>x</script>"), wrap(""), '<div id="root"></div><script src="/b.js"></script>', streamed('$RC("B:0","S:0")'), ""]) {
    const r = inspectHtml(html);
    assert.equal(transformHtml(html), r.html);
    assert.equal(optimizeHtml(html), r.html === null ? html : r.html);
    assert.equal(r.changed, r.reason === "optimized");
  }
  assert.equal(optimizeHtml.length, 2);
  // onToken passed to transformHtml is ignored (no observer on the runtime path).
  let calls = 0;
  transformHtml(wrap("<script>x</script>"), { onToken: () => calls++ });
  assert.equal(calls, 0);
});

test("onToken observes scripts, styles, links, comments, tags and text", () => {
  const tokens = [];
  const html =
    '<!doctype html><html><head><title>Plans</title><link rel="stylesheet" href="/a.css"><link rel="canonical" href="/p">' +
    '<style media="screen">p{}</style><script type="application/ld+json">{"@type":"Thing"}</script></head>' +
    '<body><header><a href="/">Aster</a></header><main><p class="lead">Starter costs $19 per seat.</p></main>' +
    '<div hidden id="m"><p>modal</p></div><!-- c --><script src="/app.js"></script>' +
    '<template id="t"><script>inert()</script><p>tpl</p></template><svg><script/></svg></body></html>';
  const r = inspectHtml(html, { onToken: token => tokens.push(token) });
  assert.equal(r.reason, "optimized");
  assert.equal(r.html, optimizeHtml(html), "the observer does not change the result");

  const of = kind => tokens.filter(t => t.kind === kind);
  assert.deepEqual(of("script"), [
    { kind: "script", dropped: false, jsonLd: true, inert: false, attrs: { type: "application/ld+json" }, content: '{"@type":"Thing"}' },
    { kind: "script", dropped: true, jsonLd: false, inert: false, attrs: { src: "/app.js" }, content: "" },
    { kind: "script", dropped: false, jsonLd: false, inert: true, attrs: {}, content: "inert()" },
    { kind: "script", dropped: true, jsonLd: false, inert: false, attrs: {}, content: "" },
  ]);
  assert.deepEqual(of("style"), [{ kind: "style", dropped: true, inert: false, attrs: { media: "screen" }, content: "p{}" }]);
  assert.deepEqual(of("link"), [
    { kind: "link", dropped: true, inert: false, attrs: { rel: "stylesheet", href: "/a.css" } },
    { kind: "link", dropped: false, inert: false, attrs: { rel: "canonical", href: "/p" } },
  ]);
  assert.deepEqual(of("comment"), [{ kind: "comment", dropped: true, inert: false }]);

  const tag = (name, end = false) => tokens.find(t => t.kind === "tag" && t.name === name && t.end === end);
  assert.deepEqual(tag("p"), { kind: "tag", name: "p", end: false, selfClosing: false, attrs: { class: "lead" }, inert: false, hidden: false });
  assert.deepEqual(tag("div"), { kind: "tag", name: "div", end: false, selfClosing: false, attrs: { hidden: "", id: "m" }, inert: false, hidden: true });
  assert.deepEqual(tag("div", true), { kind: "tag", name: "div", end: true, selfClosing: false, attrs: {}, inert: false, hidden: true });
  assert.equal(tag("template").inert, true);
  assert.equal(tag("title").end, false);
  assert.equal(tag("title", true).end, true);

  const texts = of("text");
  assert.ok(texts.some(t => t.text === "Plans" && !t.visible), "title text is not page text");
  assert.ok(texts.some(t => t.text === "Aster" && t.visible && !t.nonChrome), "header text is chrome");
  assert.ok(texts.some(t => t.text === "Starter costs $19 per seat." && t.visible && t.nonChrome));
  assert.ok(texts.some(t => t.text === "modal" && !t.visible), "hidden text");
  assert.ok(texts.some(t => t.text === "tpl" && !t.visible), "inert template text");
  for (const t of tokens) assert.equal(Object.getPrototypeOf(t), Object.prototype, "plain objects");
});

test("a throwing onToken never breaks inspectHtml", () => {
  const html = wrap('<script src="/a.js"></script><!-- c -->');
  const expected = inspectHtml(html);
  let calls = 0;
  const r = inspectHtml(html, {
    onToken() {
      calls++;
      throw new Error("observer failure");
    },
  });
  assert.ok(calls > 5);
  assert.deepEqual(r, expected);
  // Non-function observers are ignored.
  for (const onToken of [null, 1, "x", {}]) assert.deepEqual(inspectHtml(html, { onToken }), expected);
});

test("onToken also sees the tokens of pages that fall back", () => {
  const kinds = new Set();
  const r = inspectHtml('<div id="root"></div><script src="/b.js"></script>', { onToken: t => kinds.add(t.kind) });
  assert.equal(r.reason, "html_shell");
  assert.deepEqual([...kinds].sort(), ["script", "tag"]);
});

// ---------------------------------------------------------------------------
// Review refinements: a short <main> beside real content, and onToken flags.

test("a short <main> is a shell only when nothing else carries the page", () => {
  // Empty <main> and no other non-chrome text: shell.
  const emptyMain = `${CHROME_HEADER}<main></main>${CHROME_FOOTER}<script id="__NEXT_DATA__">{"props":{"price":49}}</script>`;
  assertFallback(emptyMain, "html_shell");
  // Empty app mount inside <main>, even with an aside: shell.
  const emptyMount = `${CHROME_HEADER}<main><div id="root"></div></main><aside>Sidebar links and help text here</aside>${CHROME_FOOTER}<script src="/app.js"></script>`;
  assert.ok(inspectHtml(emptyMount).stats.nonChromeChars >= 20);
  assertFallback(emptyMount, "html_shell");
  // A heading-only <main> beside a real <section>: a page.
  const sibling = '<main><h1>Pricing</h1></main><section><p>Starter costs $19/seat/mo, Team costs $49/seat/mo.</p></section><script src="/analytics.js"></script>';
  const r = inspectHtml(sibling);
  assert.equal(r.reason, "optimized");
  assert.equal(r.html, sibling.replace('<script src="/analytics.js"></script>', ""));
  const article = `${CHROME_HEADER}<main><h1>Pricing</h1></main><article><p>Starter costs $19 per seat each month.</p></article>${CHROME_FOOTER}<script src="/a.js"></script>`;
  assert.equal(inspectHtml(article).reason, "optimized");
});

test("a complete SSR page with hydration, closed dialog, hidden modal and an unrelated empty root optimizes", () => {
  const html =
    '<!doctype html><html><head><title>Pricing</title></head><body>' +
    `${CHROME_HEADER}<dialog><p>Cookie preferences</p></dialog><div hidden><p>modal</p></div><div id="modal-root"></div>` +
    "<main><h1>Pricing</h1><p>Starter costs $<!-- -->19 per seat each month. Team costs $<!-- -->49 per seat each month.</p></main>" +
    `${CHROME_FOOTER}${NEXT_DATA}<script>self.__next_f=self.__next_f||[];self.__next_f.push([1,"0:[]"])</script>` +
    '<script src="/_next/chunk.js" async=""></script></body></html>';
  const r = inspectHtml(html);
  assert.equal(r.reason, "optimized");
  assert.ok(!r.html.includes("<script"));
  assert.ok(r.html.includes("<dialog><p>Cookie preferences</p></dialog><div hidden><p>modal</p></div><div id=\"modal-root\"></div>"));
  assert.ok(r.html.includes("Starter costs $19 per seat each month. Team costs $49 per seat each month."));
  assert.equal(r.stats.droppedScripts, 3);
});

test("onToken flags inert and hidden subtrees on every token kind", () => {
  const tokens = [];
  const html =
    "<main><p>Starter costs $19 per seat each month.</p></main>" +
    '<div hidden><div><p>nested-hidden</p></div><p>after-inner</p></div><p>after-outer</p>' +
    "<dialog><p>closed-dialog</p></dialog><dialog open><p>open-dialog</p></dialog>" +
    '<template><p>inert-text</p><script>inert()</script><style>.i{}</style><link rel="stylesheet" href="/i.css"><!-- ic --></template>' +
    '<x-card><template shadowrootmode="open"><p>shadow-text</p><style>.s{}</style></template></x-card>' +
    "<noscript><p>noscript-text</p></noscript>" +
    '<div hidden><script>hidden()</script><template><p>inert-hidden</p></template></div><!-- live --><script src="/a.js"></script>';
  const r = inspectHtml(html, { onToken: t => tokens.push(t) });
  assert.equal(r.reason, "optimized");

  const text = value => {
    const t = tokens.find(x => x.kind === "text" && x.text === value);
    assert.ok(t, value);
    return { visible: t.visible, inert: t.inert, hidden: t.hidden };
  };
  assert.deepEqual(text("nested-hidden"), { visible: false, inert: false, hidden: true });
  assert.deepEqual(text("after-inner"), { visible: false, inert: false, hidden: true }, "inner </div> keeps the outer hidden scope");
  assert.deepEqual(text("after-outer"), { visible: true, inert: false, hidden: false }, "outer </div> ends it");
  assert.deepEqual(text("closed-dialog"), { visible: false, inert: false, hidden: true });
  assert.deepEqual(text("open-dialog"), { visible: true, inert: false, hidden: false });
  assert.deepEqual(text("inert-text"), { visible: false, inert: true, hidden: false });
  assert.deepEqual(text("shadow-text"), { visible: true, inert: false, hidden: false });
  assert.deepEqual(text("noscript-text"), { visible: false, inert: false, hidden: false });
  assert.deepEqual(text("inert-hidden"), { visible: false, inert: true, hidden: true });

  const scripts = tokens.filter(t => t.kind === "script").map(({ dropped, inert, content }) => ({ dropped, inert, content }));
  assert.deepEqual(scripts, [
    { dropped: false, inert: true, content: "inert()" },
    { dropped: true, inert: false, content: "hidden()" },
    { dropped: true, inert: false, content: "" },
  ]);
  assert.deepEqual(
    tokens.filter(t => t.kind === "style").map(({ dropped, inert }) => ({ dropped, inert })),
    [{ dropped: false, inert: true }, { dropped: true, inert: false }],
  );
  assert.deepEqual(tokens.filter(t => t.kind === "link").map(({ dropped, inert }) => ({ dropped, inert })), [{ dropped: false, inert: true }]);
  assert.deepEqual(tokens.filter(t => t.kind === "comment"), [
    { kind: "comment", dropped: false, inert: true },
    { kind: "comment", dropped: true, inert: false },
  ]);
  const dialogs = tokens.filter(t => t.kind === "tag" && t.name === "dialog" && !t.end).map(t => t.hidden);
  assert.deepEqual(dialogs, [true, false]);
  const templates = tokens.filter(t => t.kind === "tag" && t.name === "template" && !t.end).map(t => t.inert);
  assert.deepEqual(templates, [true, false, true]);
});

// ---------------------------------------------------------------------------
// Wave 2: chrome nested inside an app mount, hidden mounts, raw-text hidden flags.

const NEXT_CHROME_SHELL = mount =>
  `<div id="${mount}"><header><nav>Long site navigation with many links for products docs pricing</nav></header>` +
  "<dialog>Cookie preferences dialog text here</dialog><div class=\"page\"></div>" +
  "<footer>Copyright Example Corp. Terms Privacy Security Status</footer></div>" +
  '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"price":49}}}</script><script src="/app.js"></script>';

test("chrome nested inside #__next/#root/#app never fills the mount (OPT-02)", () => {
  for (const mount of ["__next", "root", "app"]) {
    const html = NEXT_CHROME_SHELL(mount);
    assertFallback(html, "html_shell");
    const { stats } = inspectHtml(html);
    assert.equal(stats.nonChromeChars, 0, mount);
    assert.ok(stats.visibleChars >= 20, mount);
  }
});

test("optimize(): a chrome-in-#__next shell falls back for readers and bypasses for browsers", async () => {
  const html = NEXT_CHROME_SHELL("__next");
  const bytes = new TextEncoder().encode(html).byteLength;
  const page = () => new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60" } });
  const req = agent => new Request("https://aster.example/pricing", { headers: { "User-Agent": agent } });
  for (const [agent, expected] of [
    ["Claude-User/1.0", { outcome: "fallback", reason: "html_shell", bytesBefore: bytes, bytesAfter: bytes }],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36", { outcome: "bypass", reason: "not_reader", bytesBefore: null, bytesAfter: null }],
  ]) {
    const response = page();
    const decisions = [];
    const result = await optimize(req(agent), response, ["/pricing"], { onDecision: d => decisions.push(d) });
    assert.equal(result, response, agent);
    assert.equal(response.bodyUsed, false, agent);
    assert.equal(decisions.length, 1, agent);
    assert.deepEqual({ ...decisions[0] }, expected, agent);
    assert.equal(await result.text(), html, agent);
  }
});

test("a complete SSR page with chrome inside #__next and real body copy optimizes", () => {
  const html =
    '<!doctype html><html><head><title>Pricing</title></head><body><div id="__next">' +
    `${CHROME_HEADER}<dialog><p>Cookie preferences</p></dialog>` +
    '<div class="page"><h1>Pricing</h1><p>Starter costs $19 per seat each month. Team costs $49 per seat each month.</p></div>' +
    `${CHROME_FOOTER}</div>${NEXT_DATA}<script src="/_next/static/chunks/main.js"></script></body></html>`;
  const r = inspectHtml(html);
  assert.equal(r.reason, "optimized");
  assert.ok(!r.html.includes("<script"));
  assert.ok(r.html.includes("Starter costs $19 per seat each month. Team costs $49 per seat each month."));
  assert.ok(r.html.includes("<dialog><p>Cookie preferences</p></dialog>"));
  assert.equal(r.stats.droppedScripts, 2);
});

test("hidden app mounts mark a shell without counting their text", () => {
  for (const html of [
    `${CHROME_HEADER}<div hidden id="root"></div>${CHROME_FOOTER}<script src="/app.js"></script>`,
    `${CHROME_HEADER}<div hidden=""><div id="__next"></div></div>${CHROME_FOOTER}<script src="/app.js"></script>`,
    `${CHROME_HEADER}<div hidden="hidden" id="app"><p>Hidden price $49 per seat each month for teams</p></div>${CHROME_FOOTER}<script src="/app.js"></script>`,
    '<div hidden id="__next"><p>Hidden price $49</p></div><script src="/app.js"></script>',
  ]) {
    assertFallback(html, "html_shell");
    assert.equal(inspectHtml(html).stats.nonChromeChars, 0, html);
  }
  // hidden="until-found" is rendered: the mount is visible and its text counts.
  const untilFound = `${CHROME_HEADER}<div hidden="until-found" id="root"><p>Starter costs $19 per seat each month.</p></div>${CHROME_FOOTER}<script src="/app.js"></script>`;
  assert.equal(inspectHtml(untilFound).reason, "optimized");
  const emptyUntilFound = `${CHROME_HEADER}<div hidden="until-found" id="root"></div>${CHROME_FOOTER}<script src="/app.js"></script>`;
  assertFallback(emptyUntilFound, "html_shell");
});

test("a hidden decoy mount never vetoes a useful page", () => {
  for (const html of [
    '<main><h1>Pricing</h1><p>Starter $19/seat/mo, Team $49/seat/mo, Enterprise custom.</p></main><div hidden id="root"></div><script src="/analytics.js"></script>',
    '<section><p>Starter $19/seat/mo, Team $49/seat/mo, Enterprise custom.</p></section><div hidden id="app"></div><script src="/analytics.js"></script>',
    '<main><h1>Pricing</h1></main><section><p>Starter $19/seat/mo, Team $49/seat/mo, Enterprise custom.</p></section><div hidden id="app"></div><script src="/analytics.js"></script>',
    '<main><h1>Pricing</h1></main><section><p>Starter $19/seat/mo, Team $49/seat/mo, Enterprise custom.</p></section><div hidden><div id="root"></div></div><script src="/analytics.js"></script>',
  ]) {
    const r = inspectHtml(html);
    assert.equal(r.reason, "optimized", html);
    assert.equal(r.html, html.replace('<script src="/analytics.js"></script>', ""));
  }
});

test("onToken text flags match the enclosing raw-text tag's hidden flag", () => {
  const flags = html => {
    const tokens = [];
    inspectHtml(wrap(html), { onToken: t => tokens.push(t) });
    return value => {
      const t = tokens.find(x => x.kind === "text" && x.text === value);
      assert.ok(t, value);
      const open = tokens[tokens.indexOf(t) - 1];
      assert.equal(open.kind, "tag", value);
      assert.equal(open.hidden, t.hidden, `${value}: text.hidden matches its tag`);
      return { visible: t.visible, hidden: t.hidden };
    };
  };
  const raw = flags('<title hidden>title-hidden</title><textarea>ta-ok</textarea><textarea hidden>ta-secret</textarea><xmp hidden>xmp-secret</xmp>');
  assert.deepEqual(raw("title-hidden"), { visible: false, hidden: true });
  assert.deepEqual(raw("ta-ok"), { visible: true, hidden: false });
  assert.deepEqual(raw("ta-secret"), { visible: false, hidden: true });
  assert.deepEqual(raw("xmp-secret"), { visible: false, hidden: true });
  // wrap() puts a plain <title>Pricing</title> in <head>.
  assert.deepEqual(raw("Pricing"), { visible: false, hidden: false });

  const tokens = [];
  inspectHtml(`${BODY}<plaintext hidden>pt-secret`, { onToken: t => tokens.push(t) });
  const pt = tokens.find(x => x.kind === "text" && x.text === "pt-secret");
  assert.deepEqual({ visible: pt.visible, hidden: pt.hidden }, { visible: false, hidden: true });
  assert.equal(tokens[tokens.indexOf(pt) - 1].hidden, true);
  const shown = [];
  inspectHtml(`${BODY}<plaintext>pt-ok`, { onToken: t => shown.push(t) });
  const ok = shown.find(x => x.kind === "text" && x.text === "pt-ok");
  assert.deepEqual({ visible: ok.visible, hidden: ok.hidden }, { visible: true, hidden: false });
});

// ---------------------------------------------------------------------------
// Inline style attributes: presentation goes, anything that hides, reveals,
// strikes or generates content (or that cannot be read with certainty) stays.

/** The transform of `inner`, placed after enough visible text to never be a shell. */
const strip = inner => {
  const { html, reason } = inspectHtml(BODY + inner);
  assert.ok(html?.startsWith(BODY), `${reason}: ${inner}`);
  return html.slice(BODY.length);
};
const attr = css => (css.includes('"') ? `style='${css}'` : `style="${css}"`);
const assertDropped = css => assert.equal(strip(`<p class="a" ${attr(css)} id="b">x</p>`), '<p class="a" id="b">x</p>', css);
const assertKept = css => {
  const html = wrap(`<p class="a" ${attr(css)} id="b">x</p>`);
  const r = inspectHtml(html);
  assert.equal(r.reason, "no_change", css);
  assert.equal(r.html, html, css);
};

test("presentation-only inline styles are removed", () => {
  for (const css of [
    "color:red",
    "COLOR: Red; Margin: 0",
    "color:#112233;background:#fff;border:1px solid rgb(0, 0, 0)",
    "color:rgb(0, 0, 0)",
    "color:rgba(0, 0, 0, 0.8);color:hsl(0 0% 0% / 50%)",
    "color:#1230ff;color:#123;color:#1234",
    "position:absolute;top:0;left:0;right:0;bottom:0;inset:0",
    "top:0px;left:0%;inset:0 0 0 0",
    "top:0em;right:0rem;bottom:0.0;left:+0;left:.0;inset:0 0;inset:0px 0px 0px 0px;left:0 !important",
    "margin:0 auto 8px;margin-left:+4px;z-index:2;min-height:0;min-width:fit-content",
    "width:100%;height:320px;max-width:1200px;min-height:0;line-height:1.5;font-size:16px",
    "width:1px;height:20px",
    "width:300px;height:200px;overflow:hidden",
    "height:fit-content;width:max-content;max-width:none;height:auto",
    "transform:none;will-change:transform",
    "position:relative;flex-direction:column;flex-direction:row;white-space:normal;white-space:nowrap",
    "overflow:auto hidden;text-overflow:ellipsis;line-height:normal",
    "color:currentcolor;color:oklch(0.5 0.1 20 / 0.4)",
    "font-family:&quot;Inter Display&quot;, sans-serif",
    "font-family:&#34;Inter&#34;, &#x22;A;b:c&#X22;, &QUOT;C&QUOT;",
    "font-family:&apos;Inter&apos;, &#39;A&#39;, &#x27;B&#X27;",
    "font-family:'a{b}@c!d;e'",
    "grid-template-columns:1fr auto;grid-template-rows:repeat(2, minmax(0, 1fr))",
    "background-color:var(--token-1, rgb(255, 255, 255));border-color:var(--line, rgba(0, 0, 0, 0))",
    "padding:var(--p);gap:var(--g);border-radius:var(--r)",
    "color:red !important;margin:0 ! IMPORTANT",
    "opacity:0.8;opacity:.5;opacity:1;opacity:100%",
    ...["flex", "block", "grid", "contents", "inline-block", "table-cell", "list-item"].map(d => `display:${d}`),
    "--framer-font-size:16px;--Mixed_Case-1:initial;--extracted:var(--token, var(--other))",
    "--framer-text-decoration:none;--framer-text-transform:none",
    "",
    "  \t\n ",
    ";;;",
    "color:red;\n\tmargin:0;\r\n",
  ]) assertDropped(css);
  assert.equal(strip('<p style class="a">x</p>'), '<p class="a">x</p>');
});

test("removing inline styles leaves every other attribute, link, form and word alone", () => {
  const S = ' style="padding:4px;color:#333"';
  const inner =
    `<section class="card" id="team" data-plan="team" aria-labelledby="t" role="region"${S}><h2 id="t"${S}>Team</h2>` +
    `<p${S}>Costs $49 &amp; up; < 5 seats excluded.</p><a href="/docs?a=1&b=2"${S} rel="nofollow">Docs</a>` +
    `<img src="/c.png"${S} alt="a > b"/><form action="/q" method="get" toolname="quote" tooldescription="Get a quote"${S}>` +
    `<label for="s"${S}>Seats</label><input id="s" name="s" required${S}><button${S}>Go</button></form>` +
    `<table${S}><tr${S}><th scope="col"${S}>Plan</th></tr></table></section>` +
    `<script type="application/ld+json">{"html":"<p style=\\"color:red\\">"}</script>`;
  assert.equal(strip(inner), inner.split(S).join(""));
});

test("inline styles that hide, or might hide, content are preserved", () => {
  for (const css of [
    "display:none", "DISPLAY : NONE", "color:red;display:none !important;margin:0", "display:var(--d)", "display:unset", "display:initial", "display:revert", "display:-webkit-box",
    "visibility:hidden", "visibility:collapse", "visibility:visible", "content-visibility:hidden", "content-visibility:auto",
    "opacity:0", "opacity:0.0", "opacity:.0", "opacity:0%", "opacity:0.001", "opacity:0.05", "opacity:1e-5", "opacity:-1", "opacity:var(--o)", "opacity:calc(1 - 1)",
    "clip:rect(0, 0, 0, 0)", "clip-path:inset(50%)", "-webkit-clip-path:circle(0)",
    "height:0;overflow:hidden", "width:0", "max-height:0px", "inline-size:0.0em", "height:0e3px", "font-size:0", "font-size:0px", "line-height:0", "font:0/0 a", "width:var(--w)",
    "width:1px;height:1px;overflow:hidden", "overflow-x:clip;max-width:0.5px", "overflow:auto clip;height:0.01em", "width:calc(0px)", "height:calc(1px - 1px)", "height:-1px", "width:inherit",
    "transform:scale(0)", "transform:scaleX(0.0)", "transform:rotate(3deg) scale3d(1, 0, 1)", "transform:var(--t)", "transform:matrix(0, 0, 0, 0, 0, 0)", "transform:translateX(-24px)", "transform:rotate(180deg)", "transform:scale(1.05)", "transform:none none", "-webkit-transform:scale(0)", "scale:1 0", "zoom:0",
    "transform:translateX(-9999px)", "transform:translate(0, -100em)", "transform:translate3d(-300%, 0, 0)", "transform:translateX(calc(-9999px))", "translate:-9999px",
    "left:-9999px", "left:-999em", "right:-200vw", "top:-500px", "left:-1px", "margin:-8px 0 0", "margin-top:calc(-1 * 9999px)", "z-index:-1", "inset:0 0 0 -9999px", "margin:0 0 0 -9999px", "margin-inline-start:-9999px",
    "left:9999px", "right:100%", "left:20px", "top:50%", "bottom:1px", "left:0.01px", "left:auto", "top:calc(0px)", "left:var(--x)", "left:0e3px", "left:0 0",
    "inset:10px", "inset:0 0 0 100%", "inset:0 auto", "inset:0 0 0 0 0", "inset:var(--i)",
    "text-indent:-9999px", "text-indent:-99pt", "text-indent:100%",
    "color:transparent", "color:rgba(0, 0, 0, 0)", "color:rgb(0 0 0 / 0)", "color:rgb(0 0 0 / 0%)", "color:hsla(0, 0%, 0%, 0.0)", "color:#0000", "color:#FFFFFF00", "color:var(--c, transparent)", "color:var(--c, rgba(0, 0, 0, 0))", "color:rgba(var(--rgb), 0)", "color:rgba(0, 0, 0, var(--a))", "color:rgb(0 0 0 / var(--a))", "color:rgb(0 0 0 / none)", "color:rgb(0 0 0 / calc(0))", "color:var(--c, #0000)",
    "color:var(--ink, black)", "color:var(--ink, rgb(0, 0, 0))", "color:var(--hsl)", "color:rgb(0, 0, 0) var(--x)", "color:var(--x) rgb(0, 0, 0)", "color:rgb(0, 0, 0) rgb(0, 0, 0)", "color:calc(1)", "color:#ff000000", "color:rgba(0,0,0,0)",
    "color:color-mix(in srgb, red 0%, var(--c))", "-webkit-text-fill-color:transparent",
    "filter:opacity(0)", "-webkit-filter:blur(9px)", "mask:url(#m)", "-webkit-mask-image:linear-gradient(red, blue)", "mask-size:0", "-webkit-text-security:disc",
    "background-image:url(/price.png)", "background:URL ('/price.png')", "background:url(a'b);display:none;x:'c'", "--bg:url(/price.png)",
    'content:"Sale"', "all:unset", "direction:rtl", "unicode-bidi:bidi-override", "writing-mode:vertical-rl", "-webkit-line-clamp:2", "line-clamp:2", "contain:strict", "counter-reset:a", "speak:none", "voice-volume:silent",
  ]) assertKept(css);
});

test("inline styles that carry meaning are preserved", () => {
  for (const css of [
    "text-decoration:line-through", "text-decoration-line:line-through", "text-decoration:red line-through !important", "text-decoration:var(--td)", "text-decoration:inherit",
    "text-decoration:none", "text-decoration-line:none", "-webkit-text-decoration:none",
    "vertical-align:super", "vertical-align:sub", "vertical-align:0.4em",
    "white-space:pre", "white-space:pre-wrap", "white-space:pre-line", "white-space:break-spaces",
    "order:-1", "order:2", "grid-row:1", "grid-column:2 / 3", "grid-area:price", "flex-direction:row-reverse", "flex-direction:column-reverse",
    "--framer-text-decoration:line-through", "--framer-text-decoration:var(--td)", "--display:none", "--visibility:hidden", "--opacity:0", "--is-hidden:1", "--state:collapse", "--v:hidden",
  ]) assertKept(css);
});

test("only allowlisted properties are removed: unknown, future and interaction CSS stays", () => {
  for (const css of [
    "interactivity:inert", "reading-flow:grid-order", "unknown-prop:1", "color:red;foo:bar", "-webkit-color:red", "toString:1", "constructor:1",
    "font:400 16px Arial", "text-indent:1em", "scale:1", "translate:0", "zoom:1", "pointer-events:none", "\u00a0color:red",
  ]) assertKept(css);
  for (const kept of [
    '<a href="/buy" style="pointer-events:none">Buy</a>',
    '<button style="color:red;pointer-events:none">Buy</button>',
    '<del style="text-decoration:none">$49</del>',
    '<s style="text-decoration:none">$49</s>',
  ]) assert.equal(strip(kept), kept);
});

test("inline custom properties stay, page-wide, while a kept inline style may read them", () => {
  const drops = ' style="background-color:var(--hsl);border-color:var(--line);padding:var(--p)"'; // removable whatever happens to custom properties
  const plain = '<i style="--size:14px">x</i>'; // a custom property nothing reads: still kept, conservatively
  for (const [parent, reader] of [
    ["--state:none", '<p style="display:var(--state,block)">Retired</p>'],
    ["--alpha:0", '<p style="opacity:var(--alpha,1)">Retired</p>'],
    ["--alpha:0", '<p style="color:rgba(0,0,0,var(--alpha))">Retired</p>'],
    ["--alpha:0", '<p style="color:rgb(0 0 0 / var(--alpha))">Retired</p>'],
    ["--c:rgba(0,0,0,0)", '<p style="color:var(--c, transparent)">Retired</p>'],
    // A var() text color is never resolved, so its fallback proves nothing.
    ["--ink:transparent", '<p style="color:var(--ink, black)">Retired price</p>'],
    ["--ink:#ff000000", '<p style="color:var(--ink, black)">Retired price</p>'],
    ["--hsl:transparent", '<p style="color:var(--hsl)">Retired</p>'],
    ["--x:0", '<p style="color:rgb(0, 0, 0) var(--x)">Retired</p>'],
    ["--v:none", '<p style="VISIBILITY:VAR(--v)">Retired</p>'],
    ["--w:0", '<p style="width:var(--w)">Retired</p>'],
    ["--td:underline", '<p style="text-decoration:var(--td)">Retired</p>'],
    ["--bar:none", '<p style="foo:var(--bar)">Retired</p>'],
    ["--x:none", '<p style="--display:var(--x)">Retired</p>'],
    ["--d:block", '<div hidden style="display:var(--d)">Shown</div>'],
    ["--a:none", '<div style="--b:var(--a)"><p style="display:var(--b)">Retired</p></div>'],
    // A later declaration, after one that already keeps the style.
    ["--state:none", '<p style="pointer-events:none;color:red;display:var(--state)">Retired</p>'],
    ["--state:none", '<p style="mask:url(/a.png);display:var(--state)">Retired</p>'],
    ["--state:none", '<p style="color:red" style="display:var(--state)">Retired</p>'],
    // Styles the scanner cannot read may hide a var().
    ["--state:none", '<p style="\\64 isplay:var(--state)">Retired</p>'],
    ["--state:none", '<p style="display:v\\61 r(--state)">Retired</p>'],
    ["--state:none", '<p style="display:var(/**/--state)">Retired</p>'],
    ["--state:none", '<p style="display:var&#40;--state)">Retired</p>'],
    ["--state:none", '<p style="font-family:\'a&#039;;display:var(--state);b:\'c\'">Retired</p>'],
    ["--state:none", '<p style="color:red;}display:var(--state)">Retired</p>'],
    // Foreign content always keeps its styles.
    ["--a:0", '<svg style="opacity:var(--a)"><text>Retired</text></svg>'],
    ["--a:0", '<svg><text style="opacity:VAR(--a)">Retired</text></svg>'],
    ["--a:0", '<math style="opacity:v\\61 r(--a)"><mi>x</mi></math>'],
    ["--a:0", '<svg style="opacity:var&lpar;--a)"><text>Retired</text></svg>'],
    // So do presentation attributes that can hide or reveal it.
    ["--fade:0", '<svg><text opacity="var(--fade)">Retired price</text></svg>'],
    ["--state:none", '<svg><g display="var(--state)"><text>Retired price</text></g></svg>'],
    ["--state:none", '<svg display="var(--state)"><text>Retired</text></svg>'],
    ...["display", "visibility", "opacity", "clip-path", "mask", "filter", "fill-opacity", "stroke-opacity"].flatMap(name =>
      ["var(--a)", "VAR(--a)", "v\\61 r(--a)", "var&#40;--a)", "var&lpar;--a)"].flatMap(value => [
        ["--a:0", `<svg><text ${name}="${value}">Retired</text></svg>`],
        ["--a:0", `<math><mi ${name.toUpperCase()}="${value}">x</mi></math>`],
      ]),
    ),
  ]) {
    const kept = `${plain}<div style="${parent}">${reader}</div>${plain}`;
    const r = inspectHtml(wrap(kept));
    assert.equal(r.reason, "no_change", reader);
    assert.equal(r.html, wrap(kept), reader);
    // Everything else is still removed, before, between and after.
    for (const extra of ["<script>x</script>", "<!-- c -->", `<b${drops}>y</b>`]) {
      const out = strip(extra + kept + extra);
      const left = extra.startsWith("<b") ? "<b>y</b>" : "";
      assert.equal(out, left + kept + left, reader);
      assert.equal(strip(out), out, reader);
    }
  }
  for (const ink of ["transparent", "#ff000000"]) {
    const section = `<section style="--ink:${ink}"><p style="color:var(--ink, black)">Retired price</p></section>`;
    assert.equal(strip(section), section);
  }
  for (const section of [
    '<section style="--fade:0"><svg><text opacity="var(--fade)">Retired price</text></svg></section>',
    '<section style="--state:none"><svg><g display="var(--state)"><text>Retired price</text></g></svg></section>',
  ]) assert.equal(strip(section), section);
  // All removed spans of a tag come back together, custom property or not.
  const duplicate = '<div class=a style="color:red"style="--state:none" id="b" style="margin:0"><p style="display:var(--state)">Retired</p></div>';
  assert.equal(strip(duplicate), duplicate);
  assert.equal(strip(`<script>x</script>${duplicate}`), duplicate);
});

test("custom properties are removed when only decoration, or removed styles, read them", () => {
  const S = ' style="--tok:red;--state:none"';
  for (const reader of [
    "<p>x</p>",
    '<p style="display:none">x</p>',
    '<p style="background-color:var(--tok);opacity:0">x</p>',
    '<p style="opacity:0;background-color:var(--tok)">x</p>',
    '<p style="--b:var(--tok);pointer-events:none">x</p>',
    "<p style=\"mask:url('/m.png?width=132&amp;height=48')\">x</p>",
    "<p style=\"mask:url('/m.png?width=132&height=48');background-color:var(--tok)\">x</p>",
    '<svg style="fill:red"><path style="mask:url(&quot;/m.png?a=1&amp;b=2&quot;)"/></svg>',
    '<template><p style="display:var(--state)">x</p></template>',
    '<svg><path stroke="var(--c)" stroke-width="var(--w)" fill="var(--tok)"/></svg>',
    '<svg><text opacity="0.5" display="none" clip-path="url(#c)" mask="url(&quot;#m&quot;)">x</text></svg>',
    '<template><svg><text opacity="var(--tok)">x</text></svg></template>',
  ]) assert.equal(strip(`<div${S}>${reader}</div>`), `<div>${reader}</div>`, reader);
  for (const css of ["background-color:var(--tok)", "border-color:var(--tok);padding:var(--p)", "background-color:var(--ink, rgb(0, 0, 0));--b:var(--tok)"]) {
    assert.equal(strip(`<div${S}><p style="${css}">x</p></div>`), "<div><p>x</p></div>", css);
  }
});

test("inline styles that cannot be read with certainty are preserved", () => {
  for (const css of [
    "dis/*x*/play:none", "color:red/*", "*/color:red", "\\64 isplay:none", "color:r\\65 d",
    "&#100;isplay:none", "display&#58;none", "color:red&#59;display:none", "color:red&amp;", "font-family:&amp;quot;A&amp;quot;", "font-family:'a&#039;;display:none;b:'c'", "font-family:'a&amp;b'", "font-family:'a&b'", "font-family:&quot A", "color:red&nbsp;",
    "font-family:'Inter", "font-family:&quot;Inter", "font-family:'a\n;display:none;x:'", "color:rgb(0,0,0", "color:rgb(0,0,0))", "width:calc((1px)", "grid-area:[a)", "grid-area:(a]", "grid-template-columns:[start] 1fr [end]",
    "color", "color red;margin:0", "color:", "color:;margin:0", ":red", "color:!important", "co lor:red", "1color:red",
    "{color:red}", "color:red}", "@media print{color:red}", "color:red !x", "color:red ! important !important", "!important color:red", "color:red !important blue",
  ]) assertKept(css);
});

test("duplicate style attributes are dropped together or not at all", () => {
  for (const kept of [
    '<div style="color:red" style="display:none">x</div>',
    '<div style="display:none" style="color:red">x</div>',
    '<div style="color:red" id="a" STYLE="display:none">x</div>',
  ]) assert.equal(strip(kept), kept);
  assert.equal(strip('<div style="color:red" style="margin:0">x</div>'), "<div>x</div>");
  assert.equal(strip('<div style="color:red" class="a" style="margin:0">x</div>'), '<div class="a">x</div>');
  assert.equal(strip('<div class=a style="color:red"style="margin:0"id="b">x</div>'), '<div class=a id="b">x</div>');
  assert.equal(strip('<div class=a style="color:red" style="margin:0"/>x</div>'), "<div class=a />x</div>");
});

test("neighbouring attributes never merge when a style attribute is removed", () => {
  for (const [input, expected] of [
    ['<div class="a"style="color:red"id="b">', '<div class="a"id="b">'],
    ['<div class=a style="color:red"id="b">', '<div class=a id="b">'],
    ['<div hidden style="color:red"id="b">', '<div hidden id="b">'],
    ['<div class=a style="color:red"/>', "<div class=a />"],
    ['<div style="color:red"id="b">', '<div id="b">'],
    ['<div style="color:red"/>', "<div />"],
    ['<div style="color:red"  >', "<div  >"],
    ['<div/style="color:red">', "<div>"],
    ['<div style id="b">', '<div id="b">'],
    ["<div style>", "<div>"],
    ["<div id=b style=color:red>", "<div id=b>"],
    ["<div style = 'color:red' id=b>", "<div id=b>"],
    ['<DIV STYLE="color:red" Style="margin:0" Class="a">', '<DIV Class="a">'],
    ['<div\n\tstyle="color:red;\n\tmargin:0"\n\tid="b"\n>', '<div\n\tid="b"\n>'],
    ['<div title="a>b" style="font-family:\'>\'" data-x=\'>\'>', "<div title=\"a>b\" data-x='>'>"],
    ['<img src="/a.png" style="width:100%" />', '<img src="/a.png" />'],
    // Not a style attribute, or not one that can be removed safely.
    ['<div style= class="x">', '<div style= class="x">'],
    ['<div data-style="color:red" xstyle="color:red">', '<div data-style="color:red" xstyle="color:red">'],
    ['<div a style="color:red" ="x">', '<div a style="color:red" ="x">'],
    ['<div a style="color:red"="x">', '<div a style="color:red"="x">'],
  ]) assert.equal(strip(input), expected, input);
});

test("style removal changes no other parsed attribute, for every small attribute sequence", () => {
  const parts = ["hidden", "class=a", 'id="b"', 'style="color:red"', "style='display:none'", "style", '="x"'];
  const seps = [" ", "", "/", "\n "];
  let changed = 0;
  for (const a of parts) for (const b of parts) for (const c of parts) for (const s1 of seps) for (const s2 of seps) for (const tail of ["", " ", "/"]) {
    const input = `<p ${a}${s1}${b}${s2}${c}${tail}>`;
    const out = strip(input);
    const before = parseTag(input, 0);
    const after = parseTag(out, 0);
    assert.equal(after.next, out.length, input);
    if (out !== input) {
      changed++;
      before.attrs.delete("style");
    }
    assert.deepEqual([...after.attrs], [...before.attrs], `${input} -> ${out}`);
    assert.equal(strip(out), out, input);
  }
  assert.ok(changed > 1000);
});

test("inline styles in foreign content, raw text and inert templates are untouched", () => {
  for (const kept of [
    '<svg style="width:100%"><path style="fill:red"/><foreignObject><p style="color:red">x</p></foreignObject></svg>',
    '<math style="color:red"><mi style="color:red">x</mi></math>',
    '<svg><![CDATA[<div style="color:red">]]></svg>',
    '<textarea><b style="color:red">x</b></textarea>',
    '<xmp><b style="color:red">x</b></xmp>',
    '<iframe><b style="color:red">x</b></iframe>',
    '<title><b style="color:red"></title>',
    '<template style="color:red"><p style="color:red">x</p></template>',
    '<link rel="icon" href="/i" style="color:red">',
    '</p style="color:red">',
  ]) assert.equal(strip(kept), kept);

  assert.equal(strip('<svg><path style="fill:red"/></svg><p style="color:red">x</p>'), '<svg><path style="fill:red"/></svg><p>x</p>');
  const inner = '<b style="color:red">x</b>';
  assert.equal(strip(`<textarea style="padding:4px" name="q">${inner}</textarea>`), `<textarea name="q">${inner}</textarea>`);
  assert.equal(strip(`<xmp style="color:red">${inner}</xmp>`), `<xmp>${inner}</xmp>`);
  assert.equal(optimizeHtml(`${BODY}<plaintext style="color:red">${inner}`), `${BODY}<plaintext>${inner}`);
  assert.equal(
    strip('<x-card><template shadowrootmode="open" style="color:red"><p style="color:red">x</p></template></x-card>'),
    '<x-card><template shadowrootmode="open" style="color:red"><p>x</p></template></x-card>',
  );
});

test("hidden subtrees lose decoration but stay exactly as hidden", () => {
  const S = ' style="color:red"';
  const html = wrap(
    `<div hidden id="m"${S}><p${S}>modal</p><p style="display:none">x</p></div><dialog${S}><p${S}>closed</p></dialog><dialog open${S}>open</dialog>`,
  );
  const r = inspectHtml(html);
  assert.equal(r.html, html.split(S).join(""));
  assert.deepEqual(r.stats, inspectHtml(r.html).stats);
  // Author display overrides the hidden attribute and a closed <dialog>.
  for (const kept of ['<div hidden style="display:block">x</div>', '<dialog style="color:red;DISPLAY:flex">x</dialog>']) assert.equal(strip(kept), kept);
  assert.equal(strip('<div hidden="until-found" style="display:block">x</div>'), '<div hidden="until-found">x</div>');
  assert.equal(strip(`<div hidden style="font-family:'Inter Display'">x</div>`), "<div hidden>x</div>");
});

test("inline styles alone decide optimized or no_change, idempotently, and fallbacks keep them", () => {
  const S = ' style="color:red"';
  const mixed = wrap(`<p${S}>a</p><p style="display:none">b</p><script>x</script><i${S}>c</i>`);
  const once = optimizeHtml(mixed);
  assert.equal(once, wrap('<p>a</p><p style="display:none">b</p><i>c</i>'));
  assert.equal(optimizeHtml(once), once);
  assert.equal(inspectHtml(once).reason, "no_change");
  assert.equal(inspectHtml(wrap(`<p${S}>a</p>`)).reason, "optimized");

  assertFallback(wrap(`<p${S}>a</p>`) + "<script>never closed", "malformed_html");
  assertFallback(wrap(`<p${S}>a</p>`) + `<textarea${S}>never closed`, "malformed_html");
  assertFallback(`<div id="root"${S}></div><script src="/a.js"></script>`, "html_shell");
  assertFallback(wrap(`<p${S}>\u0000</p>`), "nul_byte");
  const page = wrap(`<p${S}>a</p>`);
  assert.equal(inspectHtml(page, { maxBytes: 10 }).reason, "too_large");
  assert.equal(optimizeHtml(page, { maxBytes: 10 }), page);
});

test("observers see input style attributes; stats and parseTag keep their shapes", () => {
  const tokens = [];
  const html = wrap('<p style="color:red" id="b">x</p><textarea style="padding:0">y</textarea><p style="display:none">z</p>');
  const r = inspectHtml(html, { onToken: t => tokens.push(t) });
  assert.equal(r.html, optimizeHtml(html));
  assert.deepEqual(tokens.filter(t => t.attrs?.style !== undefined).map(t => t.attrs), [
    { style: "color:red", id: "b" },
    { style: "padding:0" },
    { style: "display:none" },
  ]);
  assert.deepEqual(Object.keys(tokens.find(t => t.name === "p")), ["kind", "name", "end", "selfClosing", "attrs", "inert", "hidden"]);
  assert.deepEqual(Object.keys(r.stats), [
    "visibleChars", "nonChromeChars", "droppedScripts", "keptJsonLd", "droppedStyles", "droppedLinks", "droppedComments",
  ]);
  assert.equal(r.stats.droppedStyles, 0, "counts <style> elements only");
  assert.deepEqual(parseTag('<p style="color:red" b />', 0), {
    name: "p", end: false, attrs: new Map([["style", "color:red"], ["b", ""]]), selfClosing: true, next: 25,
  });
  assert.equal(parseTag("<p style", 0), null);
});

test("hostile inline styles are classified in linear time", () => {
  const n = 200_000;
  const started = process.cpuUsage();
  for (const css of [
    `color:${" ".repeat(n)}x`, `color:${"!".repeat(n)}`, `width:${"0".repeat(n)}!`, `width:${"1".repeat(n)}_`, `transform:${"scale(".repeat(n / 10)}`,
    `transform:${"scale(1 ".repeat(n / 10)}${")".repeat(n / 10)}`, `transform:${"a".repeat(n)}`, `color:${"(".repeat(n / 2)}${")".repeat(n / 2)}`,
    `color:${"var ".repeat(n / 4)}`, ";".repeat(n), "a:b;".repeat(n / 4), `--${"-hidden".repeat(n / 10)}x:y`, "&quot;".repeat(n / 6),
    `color:${"var(--a,".repeat(n / 10)}${")".repeat(n / 10)}`, `color:${"a".repeat(n)} b()`, `color:var(${"rgb(0,0,0)".repeat(n / 10)})`,
    "display:none;color:var(--a);".repeat(n / 20), "&a".repeat(n / 2), `&${"a".repeat(n)}`, `width:0${".0".repeat(n / 2)}`, "url ".repeat(n / 4) + "(",
  ]) strip(`<p style="${css}">x</p>`);
  strip(`<p${" style".repeat(n / 10)}>x</p>`);
  strip(`<p a${" ".repeat(n)}b>x</p>`);
  const many = '<p style="--state:none">x</p>'.repeat(n / 20) + '<p style="display:var(--state)">x</p>'.repeat(n / 20);
  assert.equal(strip(many), many);
  const { user, system } = process.cpuUsage(started);
  assert.ok((user + system) / 1000 < 5000, `CPU time: ${(user + system) / 1000} ms`);
});

test("removing a node never turns the text around it into markup", () => {
  for (const body of [
    "<<!---->img src=x onerror=alert(1)>", "<<script></script>script>alert(1)</script>", "<<style></style>img src=x>", "<<link rel=stylesheet href=x>img src=x>",
    "<<!----><!---->img src=x>", "<<!---->/p>", "<<!---->!doctype x>", "<<!---->?x>",
    "&<!---->lt;b", "&<!---->#60;b", "&#6<!---->0;b", "&l<!----><!---->t;b",
  ]) assert.equal(optimizeHtml(wrap(body)), wrap(body), body);
  // Where nothing can join, the node still goes.
  for (const [body, expected] of [
    ["1 < <!---->2", "1 < 2"], ["1 <<!----> 2", "1 < 2"], ["a & <!---->b", "a & b"], ["&<!----> b", "& b"], ["&lt;<!---->b", "&lt;b"], ["a<!---->b", "ab"], ["<<!----><b>x</b>", "<<b>x</b>"],
  ]) assert.equal(optimizeHtml(wrap(body)), wrap(expected), body);
});

test("raw text in and around <svg> and <math> ends where a browser ends it", () => {
  for (const [body, expected = body] of [
    // In doubt: the page stays as it is.
    ['<svg><style><a title="</style><img src=x onerror=alert(1)>"></a></style></svg>'],
    ['<svg><p><title><!--</title><img title="--></title><img src=x onerror=alert(1)>">'],
    ["<svg><foreignObject><div></svg></div></foreignObject><style><!--</style><img src=x onerror=alert(1)>--></style></svg>"],
    ["<select><svg><style><!--</style></svg></select><img src=x>--></style>"],
    // HTML inside <foreignObject> and <mtext>: the first </style> ends it, comment or not.
    ['<svg><foreignObject><style><!--</style><img title="--></style><img src=x>"></foreignObject></svg>', '<svg><foreignObject><img title="--></style><img src=x>"></foreignObject></svg>'],
    ['<math><mtext><table><mglyph><style><!--</style><img title="--></style><img src=x>">', '<math><mtext><table><mglyph><img title="--></style><img src=x>">'],
    // In an HTML element, <![CDATA[ is a bogus comment, and ends at the first ">".
    ["<svg><foreignObject><p><![CDATA[><!-- x --></p></foreignObject></svg>", "<svg><foreignObject><p><![CDATA[></p></foreignObject></svg>"],
    ["<svg><![CDATA[><!-- x -->]]></svg>"],
    // Ordinary foreign content.
    ["<svg><style>a>b{}</style><title>x</title><path/></svg>", "<svg><title>x</title><path/></svg>"],
  ]) assert.equal(optimizeHtml(wrap(body)), wrap(expected), body);
  const nested = n => wrap(`<svg>${"<g>".repeat(n)}${"</g>".repeat(n)}</svg><!-- x -->`);
  assert.notEqual(optimizeHtml(nested(255)), nested(255));
  assert.equal(optimizeHtml(nested(256)), nested(256));
});

test("nothing in <noscript> may reach past the end tag that a scripting browser sees", () => {
  for (const body of [
    '<noscript><!--</noscript><img title="--></noscript><img src=x onerror=alert(1)>">', '<noscript><a title="</noscript><!-- x -->"></a></noscript>',
    "<noscript><style></noscript><!-- x --></style></noscript>",
  ]) assert.equal(optimizeHtml(wrap(body)), wrap(body), body);
  assert.equal(optimizeHtml(wrap("<noscript><style>a{}</style><p>x</p></noscript><!-- x -->")), wrap("<noscript><p>x</p></noscript>"));
});

test("an SVG or MathML end tag that closes nothing changes nothing", () => {
  const stray = '<svg><path d="M0"/></path></svg>';
  assert.equal(optimizeHtml(wrap(`${stray}<script>for(var i=0;i<n;i++){a()}</script>`)), wrap(stray));
  for (const rest of ['<script type="application/ld+json">{"text":"<p>Yes</p>"}</script>', "<x-a><template shadowrootmode=open><b>x</b></template></x-a>"]) {
    assert.equal(optimizeHtml(wrap(`${stray}${rest}<!-- x -->`)), wrap(stray + rest), rest);
  }
  assert.equal(optimizeHtml(wrap("<math></mrow><mi>x</mi></math><style>a>b{}</style>")), wrap("<math></mrow><mi>x</mi></math>"));
  // An HTML element may have that name too, and HTML end tags reach further.
  for (const body of ["<path><svg></path><style><!--</style><img src=x>--></style></svg>", "<div><svg></div><style><!--</style><img src=x>--></style></svg>", "<table><tr><td><svg></tr><style><!--</style><img src=x>--></style></svg></table>"]) {
    assert.equal(optimizeHtml(wrap(body)), wrap(body), body);
  }
});

test("only its own end tag closes a <select>", () => {
  const rest = "<style><!--</style></select><img src=x onerror=alert(1)>--></style>";
  for (const body of [
    `<select><template></select></template>${rest}`, `<select><template><template></select></template></select></template>${rest}`, `<select><template shadowrootmode=open></select></template>${rest}`,
    `<select><svg><select></select></svg>${rest}`, `<select><svg><foreignObject><select></select></foreignObject></svg>${rest}`,
  ]) assert.equal(optimizeHtml(wrap(body)), wrap(body), body);
  for (const [body, expected] of [
    ["<select></select><style>a{}/*<b>*/</style>", "<select></select>"], ["<template><select></select></template><style>a{}/*<b>*/</style>", "<template><select></select></template>"],
    ["<template><select></template><style>a{}/*<b>*/</style>", "<template><select></template>"],
    ["<svg><foreignObject><select></select></foreignObject></svg><style>a{}/*<b>*/</style>", "<svg><foreignObject><select></select></foreignObject></svg>"],
  ]) assert.equal(optimizeHtml(wrap(body)), wrap(expected), body);
});

test("a <frameset> page stays as it is", () => {
  for (const before of ["", "<svg><foreignObject>"]) {
    const page = `${before}<frameset>${BODY}<style><!--</style><frame onload=alert(1)>--></style></frameset>`;
    assert.equal(optimizeHtml(page), page);
  }
  assert.equal(optimizeHtml(wrap("<template><frameset></template><!-- x -->")), wrap("<template><frameset></template>"));
});

test("an HTML <template> inside <svg> or <math> is inert too", () => {
  const inside = "<template><script>1</script><!-- x --><style>a{}</style><p style=color:red>x<li>y</template>";
  for (const [open, close] of [["<svg><foreignObject>", "</foreignObject></svg>"], ["<math><mtext>", "</mtext></math>"], ["<svg><foreignObject><div>", "</div></foreignObject></svg>"]]) {
    assert.equal(optimizeHtml(wrap(`${open}${inside}${close}<!-- x -->`)), wrap(open + inside + close), open);
  }
  // An SVG element of that name is not.
  assert.equal(optimizeHtml(wrap("<svg><template><!-- x --></template></svg>")), wrap("<svg><template></template></svg>"));
  assert.equal(optimizeHtml(wrap("<template><svg><template></template></svg><!-- x --></template><!-- y -->")), wrap("<template><svg><template></template></svg><!-- x --></template>"));
  for (const body of ["<svg><foreignObject><template></foreignObject></svg><!-- x --></template>", "<svg><foreignObject><template><svg></template></foreignObject></svg><!-- x -->"]) {
    assert.equal(optimizeHtml(wrap(body)), wrap(body), body);
  }
});

test("unclosed and repeated tags near the size cap take linear time", () => {
  const started = process.cpuUsage();
  for (const unit of ["<main>", "<p hidden>", "<nav>", "<p hidden></b><i hidden>", "<noscript>", "<noscript></noscript>", "&a<!---->", "<svg>"]) {
    optimizeHtml(`${BODY}${unit.repeat(1_000_000 / unit.length)}`);
  }
  optimizeHtml(`${BODY}<svg>${"<g>".repeat(250)}${"</x>".repeat(250_000)}`);
  optimizeHtml(`${BODY}<svg><foreignObject><template>${"<g>".repeat(250)}${"<b></b>".repeat(140_000)}`);
  assert.ok(process.cpuUsage(started).user < 8_000_000);
});
