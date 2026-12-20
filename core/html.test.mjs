import { test } from "node:test";
import assert from "node:assert/strict";
import { optimizeHtml } from "./index.mjs";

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
