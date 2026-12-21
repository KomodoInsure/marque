import { test } from "node:test";
import assert from "node:assert/strict";
import { optimize, optimizeHtml } from "./index.mjs";
import { inspectHtml, transformHtml } from "./html.mjs";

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
  const big = wrap("<script>x</script>" + "a".repeat(1_048_576));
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
