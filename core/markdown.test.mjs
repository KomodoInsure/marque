import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlToMarkdown, inspectMarkdown } from "./markdown.mjs";
import { parseMarkdownActions } from "./actions.mjs";
import { optimizeHtml } from "./html.mjs";
import { renderPlanFitForm } from "../examples/agent-discovery/pages.mjs";

const URL_ = "https://aster.example/pricing/";
// Enough visible text that the shell heuristic never interferes.
const FILLER = "Starter costs $19 per seat each month.";
const page = (body, head = "<title>Pricing</title>") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

/** Markdown of `body`, between a fixed heading and a fixed last paragraph. */
function md(body, options = { url: URL_ }) {
  const out = htmlToMarkdown(page(`<h1>Top</h1>${body}<p>${FILLER}</p>`), options);
  assert.equal(typeof out, "string", inspectMarkdown(page(`<h1>Top</h1>${body}<p>${FILLER}</p>`), options).reason);
  const start = out.indexOf("# Top\n\n") + "# Top\n\n".length;
  const end = out.lastIndexOf(FILLER);
  return out.slice(start, end).trimEnd();
}
const eq = (body, expected, options) => assert.equal(md(body, options), expected, body);
const doc = (body, head, options = { url: URL_ }) => htmlToMarkdown(page(`${body}<p>${FILLER}</p>`, head), options);

// ---------------------------------------------------------------------------
// API

test("API: two formal parameters, string or null, options are optional", () => {
  assert.equal(htmlToMarkdown.length, 2);
  assert.equal(inspectMarkdown.length, 2);
  const html = page(`<h1>Top</h1><p>${FILLER}</p>`);
  assert.equal(htmlToMarkdown(html), `# Top\n\n${FILLER}\n`);
  for (const options of [undefined, null, {}, { url: null }, { maxBytes: -1, minTextLength: "x" }]) {
    assert.equal(htmlToMarkdown(html, options), `# Top\n\n${FILLER}\n`);
  }
  assert.deepEqual(inspectMarkdown(html), {
    markdown: `# Top\n\n${FILLER}\n`,
    reason: "ok",
    robots: null,
    robotsDirectives: [],
    canonical: null,
    ambiguousCanonical: false,
    stats: { visibleCharsBefore: 34, visibleCharsAfter: 34, headings: 1, links: 0, tables: 0, hasCanonical: false },
  });
});

test("compact and original pages convert to the same Markdown, deterministically", () => {
  const html = page(
    `<style>p{color:red}</style><script>track()</script><h1 style="color:red">Top</h1><!-- note --><p>${FILLER} <a href="/a">More</a></p>`,
    '<title>Pricing</title><link rel="stylesheet" href="/a.css"><link rel="canonical" href="https://aster.example/pricing/">',
  );
  const compact = optimizeHtml(html);
  assert.notEqual(compact, html);
  const first = htmlToMarkdown(compact, { url: URL_ });
  assert.equal(htmlToMarkdown(html, { url: URL_ }), first);
  for (let i = 0; i < 5; i++) assert.equal(htmlToMarkdown(compact, { url: URL_ }), first);
  assert.equal(htmlToMarkdown(compact, { url: new URL(URL_) }), first);
});

// Characters are counted as in html.mjs: letters, digits and currency signs.
test("stats count headings, links, tables and the canonical", () => {
  const { stats, reason } = inspectMarkdown(
    page(
      `<h1>Top</h1><h2>Two</h2><p><a href="/a">A</a> <a href="javascript:x()">B</a> ${FILLER}</p><table><tr><th>K</th><th>V</th></tr><tr><td>1</td><td>2</td></tr></table>`,
      '<link rel="canonical" href="/pricing/">',
    ),
    { url: URL_ },
  );
  assert.equal(reason, "ok");
  assert.deepEqual(stats, { visibleCharsBefore: 43, visibleCharsAfter: 43, headings: 2, links: 1, tables: 1, hasCanonical: true });
});

// ---------------------------------------------------------------------------
// Headings, title and provenance

test("headings h1 to h6, on one line", () => {
  eq(
    "<h2>Two</h2><h3>Three\n  lines<br>long</h3><h4>Four</h4><h5>Five</h5><h6>Six</h6>",
    "## Two\n\n### Three lines long\n\n#### Four\n\n##### Five\n\n###### Six",
  );
  eq('<h3><a href="/a"> Title </a></h3>', "### [Title](https://aster.example/a)");
  eq('<a href="/a"><h3>Title</h3></a>', "### [Title](https://aster.example/a)");
  eq("<h2></h2><h2><span> </span></h2><p>x</p>", "x");
  eq("<h2>Issue #</h2><h2>C#</h2><h2>Notes ##</h2>", "## Issue \\#\n\n## C#\n\n## Notes \\##");
  eq("<h2>Unclosed<h3>Next</h3>", "## Unclosed\n\n### Next");
});

test("<title> stands in for a missing h1, and is never repeated", () => {
  assert.equal(doc("<h2>Plans</h2>", "<title> Aster &amp; Co\n Pricing </title>", {}), `# Aster & Co Pricing\n\n## Plans\n\n${FILLER}\n`);
  assert.equal(doc("<h1>Plans</h1>", "<title>Aster Pricing</title>", {}), `# Plans\n\n${FILLER}\n`);
  assert.equal(doc("<h1><svg><title>Logo</title></svg></h1>", "<title>Aster</title>", {}), `# Aster\n\n${FILLER}\n`);
  assert.equal(doc("<h2>Plans</h2>", "", {}), `## Plans\n\n${FILLER}\n`);
  assert.equal(doc("", "<title>&lt;script&gt;x&lt;/script&gt;</title>", {}), `# \\<script>x\\</script>\n\n${FILLER}\n`);
});

test("provenance: source and canonical at the top", () => {
  const head = href => `<title>T</title><link rel="canonical" href="${href}">`;
  const top = (href, options) => doc("<h1>Top</h1>", href === null ? "" : head(href), options).split("\n\n# Top")[0];
  assert.equal(top("https://aster.example/pricing/", { url: URL_ }), "Canonical: https://aster.example/pricing/");
  assert.equal(top("https://aster.example/plans", { url: URL_ }), `Source: ${URL_}\nCanonical: https://aster.example/plans`);
  assert.equal(top("/plans", { url: URL_ }), `Source: ${URL_}\nCanonical: https://aster.example/plans`);
  assert.equal(top("/plans", {}), "Canonical: /plans");
  assert.equal(top("https://aster.example", {}), "Canonical: https://aster.example");
  assert.equal(top(null, { url: `${URL_}#plans` }), `Source: ${URL_}`);
  assert.equal(top(null, {}), `# Top\n\n${FILLER}\n`);
  // Never invented, and never taken from an unusable declaration.
  for (const bad of ["javascript:alert(1)", "plans", "", "https://user:pw@aster.example/", "#x"]) {
    assert.equal(top(bad, {}), `# Top\n\n${FILLER}\n`, bad);
  }
  assert.equal(top("https://aster.example/?a=1&sectionNum=2&amp;part=3", {}), "Canonical: https://aster.example/?a=1&sectionNum=2&part=3");
});

test("provenance follows a title that stands in for the h1", () => {
  assert.equal(
    doc("<h2>Plans</h2>", '<title>Aster</title><link rel="canonical" href="/pricing/">'),
    `# Aster\n\nCanonical: ${URL_}\n\n## Plans\n\n${FILLER}\n`,
  );
});

test("canonical: one declared URL is used, several different ones are ambiguous and none is guessed", () => {
  const link = href => `<link rel="canonical" href="${href}">`;
  const inspect = (head, body = "", options = { url: URL_ }) => {
    const result = inspectMarkdown(page(`<h1>Top</h1><p>${FILLER}</p>${body}`, head), options);
    assert.equal(result.reason, "ok");
    assert.equal(result.stats.hasCanonical, result.canonical !== null);
    assert.equal(/^Canonical: (.*)$/m.exec(result.markdown)?.[1] ?? null, result.canonical);
    return [result.canonical, result.ambiguousCanonical];
  };
  const good = "https://aster.example/good";
  assert.deepEqual(inspect(""), [null, false]);
  assert.deepEqual(inspect(link(good)), [good, false]);
  assert.deepEqual(inspect(link("/good")), [good, false]);
  assert.deepEqual(inspect(link("/good"), "", {}), ["/good", false]);
  assert.deepEqual(inspect('<LINK REL="alternate Canonical" HREF="/good">'), [good, false]);
  // The same URL, however it is written, is one canonical: the first spelling is kept.
  assert.deepEqual(inspect(link(good) + link("/good") + link("HTTPS://ASTER.example:443/good")), [good, false]);
  assert.deepEqual(inspect(link("https://aster.example") + link("https://aster.example/")), ["https://aster.example", false]);
  // Unusable declarations are no candidates.
  assert.deepEqual(inspect(link("data:x") + link("") + link("https://u:p@aster.example/") + link(good) + '<link rel="canonical">'), [good, false]);
  assert.deepEqual(inspect(link("javascript:x")), [null, false]);
  // Different URLs, wherever they are declared.
  const conflicts = [
    [link(good) + link("https://aster.example/later")],
    [link(good) + link(`${good}/`)],
    [link(good), link("https://other.example/")],
    ["", link("/a") + `<div>${link("/b")}</div>`],
  ];
  for (const [head, body] of conflicts) {
    assert.deepEqual(inspect(head, body), [null, true]);
    assert.ok(doc(body ?? "", head).startsWith(`Source: ${URL_}\n\n`));
  }
  assert.deepEqual(inspect(link("/good") + link(good), "", {}), [null, true]); // cannot be compared without a base URL
  // <body> counts; inert, foreign and unscripted content does not.
  assert.deepEqual(inspect("", link(good)), [good, false]);
  assert.deepEqual(inspect('<noscript><img src="/pixel.gif" alt="pixel"></noscript>' + link(good)), [good, false]);
  for (const other of [`<template>${link("/no")}</template>`, `<noscript>${link("/no")}</noscript>`, `<svg>${link("/no")}</svg>`, `<!-- ${link("/no")} -->`]) {
    assert.deepEqual(inspect(link(good), other), [good, false], other);
    assert.deepEqual(inspect("", other), [null, false], other);
  }
});

test("an invalid page URL is ignored rather than guessed", () => {
  for (const url of ["not a url", "ftp://aster.example/", "javascript:alert(1)", "https://user:pw@aster.example/", 42, {}]) {
    const out = doc('<h1>Top</h1><p><a href="rel/x">rel</a> <a href="/root">root</a></p>', "", { url });
    assert.equal(out, `# Top\n\nrel [root](/root)\n\n${FILLER}\n`, String(url));
  }
});

test("a cross-domain canonical never resolves relative links", () => {
  const out = doc('<p><a href="/a">A</a> <a href="b">B</a></p>', '<link rel="canonical" href="https://other.example/x/">');
  assert.ok(out.includes("[A](https://aster.example/a) [B](https://aster.example/pricing/b)"));
  assert.equal(out.match(/other\.example/g).length, 1);
  assert.ok(out.includes(`Source: ${URL_}\nCanonical: https://other.example/x/`));
});

test("<base href> applies to links, as in a browser, but not to the source", () => {
  const body = '<p><a href="a">A</a></p>';
  assert.ok(doc(body, '<base href="/docs/">').includes("[A](https://aster.example/docs/a)"));
  assert.ok(doc(body, '<base href="https://cdn.example/x/">').includes("[A](https://cdn.example/x/a)"));
  assert.ok(doc(body, '<base href="https://cdn.example/x/">', {}).includes("[A](https://cdn.example/x/a)"));
  assert.ok(doc(body, '<base href="javascript:x">').includes("[A](https://aster.example/pricing/a)"));
  assert.ok(doc(body, '<base href="/docs/">').includes(`Source: ${URL_}`));
});

const robotsMeta = content => `<meta name="robots" content="${content}">`;
function robotsOf(head, body = "") {
  const { reason, robots, robotsDirectives } = inspectMarkdown(page(`<h1>Top</h1><p>${FILLER}</p>${body}`, head));
  assert.equal(reason, "ok");
  assert.equal(robots, robotsDirectives.join(", ") || null);
  return robotsDirectives;
}

test("robots: every valid rule of a restrictive page is reported, in lowercase and once", () => {
  for (const [content, expected] of [
    ["noindex", ["noindex"]],
    ["noindex, noarchive", ["noindex", "noarchive"]],
    ["NOFOLLOW ,noindex,NoIndex", ["nofollow", "noindex"]],
    ["none,nosnippet,noimageindex,notranslate", ["none", "nosnippet", "noimageindex", "notranslate"]],
    ["noai, noimageai", ["noai", "noimageai"]],
    ["nositelinkssearchbox", ["nositelinkssearchbox"]],
    ["noindex, indexifembedded", ["noindex", "indexifembedded"]],
    ["max-snippet:0", ["max-snippet:0"]],
    ["max-snippet : -1, max-image-preview: none, max-video-preview :10", ["max-snippet:-1", "max-image-preview:none", "max-video-preview:10"]],
    ["max-image-preview:none, max-image-preview: none", ["max-image-preview:none"]],
    ["unavailable_after: 2030-01-01", ["unavailable_after: 2030-01-01"]],
    ["unavailable_after: Wed, 03 Dec 2025 16:30:00 EST", ["unavailable_after: 03 dec 2025 16:30:00 est"]],
    ["noai, Unavailable_After : Friday, 25-Aug-07 15:00:00 EST, nosnippet", ["noai", "unavailable_after: 25-aug-07 15:00:00 est", "nosnippet"]],
    ["noindex,\n  noai&#44; nosnippet", ["noindex", "noai", "nosnippet"]],
  ]) {
    assert.deepEqual(robotsOf(robotsMeta(content)), expected, content);
  }
  assert.deepEqual(robotsOf('<META NAME=" Robots " CONTENT="noindex">'), ["noindex"]);
  assert.deepEqual(robotsOf(robotsMeta("nofollow") + robotsMeta("noindex, nofollow")), ["nofollow", "noindex"]);
});

test("robots: overruled rules are dropped, and a page with only permissive ones reports none", () => {
  for (const content of ["index, follow", "all", "INDEX", "index, follow, indexifembedded", "", "bogus, index"]) assert.deepEqual(robotsOf(robotsMeta(content)), [], content);
  assert.deepEqual(robotsOf(""), []);
  assert.deepEqual(robotsOf(robotsMeta("index, noindex")), ["noindex"]);
  assert.deepEqual(robotsOf(robotsMeta("index, follow") + robotsMeta("noindex")), ["follow", "noindex"]);
  assert.deepEqual(robotsOf(robotsMeta("noindex, follow")), ["noindex", "follow"]);
  assert.deepEqual(robotsOf(robotsMeta("all, nofollow")), ["nofollow"]);
  assert.deepEqual(robotsOf(robotsMeta("all") + robotsMeta("NOFOLLOW")), ["nofollow"]);
  assert.deepEqual(robotsOf(robotsMeta("all, follow, nofollow")), ["nofollow"]);
  assert.deepEqual(robotsOf(robotsMeta("all, index, nofollow")), ["index", "nofollow"]);
  assert.deepEqual(robotsOf(robotsMeta("all, noindex, follow")), ["noindex", "follow"]);
  assert.deepEqual(robotsOf(robotsMeta("index, follow, all, none")), ["none"]);
  assert.deepEqual(robotsOf(robotsMeta("none, index, follow, all")), ["none"]);
  assert.deepEqual(robotsOf(robotsMeta("all, noarchive, nofollow, noai, max-snippet:5")), ["noarchive", "nofollow", "noai", "max-snippet:5"]);
  assert.deepEqual(robotsOf(robotsMeta("all, noarchive")), ["all", "noarchive"]);
  assert.deepEqual(robotsOf(robotsMeta("index, follow, max-snippet:-1")), ["index", "follow", "max-snippet:-1"]);
});

test("robots: anything that is not a valid rule is ignored", () => {
  for (const content of [
    "noindexing", "no index", "googlebot: noindex", "max-snippet:noindex", "max-snippet:-2", "max-snippet", "max-snippet:12345678901", "max-image-preview:huge",
    "unavailable_after: soon", "unavailable_after:", "noindex;nofollow", "noindex\u00e9", "unavailable_after: 2030&quot;&lt;x&gt;", `unavailable_after: 2030${"-01".repeat(20)}`,
  ]) {
    assert.deepEqual(robotsOf(robotsMeta(content)), [], content);
  }
  assert.deepEqual(robotsOf('<meta name="description" content="noindex"><meta name="googlebot" content="noindex"><meta content="noindex"><meta name="robots">'), []);
});

test("robots: a tag counts outside <head> too, except in inert, unscripted or foreign content", () => {
  const meta = robotsMeta("noindex");
  assert.deepEqual(robotsOf("", meta), ["noindex"]);
  assert.deepEqual(robotsOf("", `<div><ul><li>x${meta}</ul></div>`), ["noindex"]);
  assert.deepEqual(robotsOf(robotsMeta("noai"), meta), ["noai", "noindex"]);
  assert.deepEqual(robotsOf(`<noscript><img src="/pixel.gif"></noscript>${meta}`), ["noindex"]);
  for (const other of [`<template>${meta}</template>`, `<noscript>${meta}</noscript>`, `<svg>${meta}</svg>`, `<!-- ${meta} -->`, `<script>"${meta}"</script>`]) {
    assert.deepEqual(robotsOf(other), [], other);
    assert.deepEqual(robotsOf("", other), [], other);
  }
});

test("page metadata counts in hidden elements, as for crawlers, though their text does not", () => {
  const metadata = `${robotsMeta("noindex")}<link rel="canonical" href="/pricing/">`;
  const inspect = body => {
    const { markdown, robotsDirectives, canonical } = inspectMarkdown(page(`<h1>Top</h1><p>${FILLER}</p>${body}`), { url: URL_ });
    assert.doesNotMatch(markdown, /LEAK/, body);
    return [robotsDirectives, canonical];
  };
  assert.deepEqual(robotsOf("", `<div hidden>${robotsMeta("noindex")}</div>`), ["noindex"]);
  for (const attrs of ["hidden", "inert", 'aria-hidden="true"', 'style="display:none"', 'style="visibility:hidden"']) {
    assert.deepEqual(inspect(`<div ${attrs}><p>LEAK${metadata}LEAK</p></div>`), [["noindex"], URL_], attrs);
  }
  assert.deepEqual(inspect(`<dialog>LEAK${metadata}</dialog>`), [["noindex"], URL_]);
  assert.deepEqual(inspect(`<button hidden>LEAK${metadata}</button>`), [["noindex"], URL_]);
  assert.deepEqual(inspect('<div hidden><base href="/docs/"><link rel="canonical" href="a"></div>'), [[], "https://aster.example/docs/a"]);
  assert.equal(inspectMarkdown(page(`<link rel="canonical" href="/a"><div hidden><link rel="canonical" href="/b"></div><p>${FILLER}</p>`), { url: URL_ }).ambiguousCanonical, true);
  // Inert, unscripted and foreign content says nothing about the page, hidden or not.
  for (const other of [
    `<template>${metadata}</template>`, `<template shadowrootmode="open">${metadata}</template>`, `<noscript>${metadata}</noscript>`,
    `<svg>${metadata}</svg>`, `<svg><path/>${metadata}${metadata}<text>LEAK</text></svg>`, `<svg><desc>${metadata}</desc></svg>`, `<math>${metadata}</math>`,
  ]) {
    assert.deepEqual(inspect(other), [[], null], other);
    assert.deepEqual(inspect(`<div hidden>${other}</div>`), [[], null], other);
    assert.deepEqual(inspect(`${other}${metadata}`), [["noindex"], URL_], other);
  }
});

test("page metadata is reported when the conversion itself fails, and empty when the page was not read", () => {
  const head = `${robotsMeta("noindex, noai")}<link rel="canonical" href="/pricing/">`;
  const failed = inspectMarkdown(page(`<p aria-hidden="true">${FILLER}</p>`, head), { url: URL_ });
  assert.deepEqual(
    [failed.markdown, failed.reason, failed.robots, failed.robotsDirectives, failed.canonical, failed.ambiguousCanonical],
    [null, "poor_conversion", "noindex, noai", ["noindex", "noai"], URL_, false],
  );
  const unread = inspectMarkdown(page(`<p>${FILLER}\u0000</p>`, head), { url: URL_ });
  assert.deepEqual([unread.reason, unread.robots, unread.robotsDirectives, unread.canonical, unread.ambiguousCanonical], ["nul_byte", null, [], null, false]);
});

// ---------------------------------------------------------------------------
// Links and images

test("links resolve against the page URL", () => {
  for (const [href, expected] of [
    ["/a/b?x=1#y", "https://aster.example/a/b?x=1#y"],
    ["sub", "https://aster.example/pricing/sub"],
    ["../up", "https://aster.example/up"],
    ["?q=1", "https://aster.example/pricing/?q=1"],
    ["//cdn.example/x", "https://cdn.example/x"],
    ["https://other.example", "https://other.example"], // absolute URLs stay as declared
    ["HTTPS://Other.example/A", "HTTPS://Other.example/A"],
    ["#plans", "https://aster.example/pricing/#plans"],
    ["#caf\u00e9", "https://aster.example/pricing/#caf%C3%A9"],
    ["mailto:hi@aster.example", "mailto:hi@aster.example"],
    ["tel:+1-555-0100", "tel:+1-555-0100"],
    [" \n/a\t ", "https://aster.example/a"],
    ["/a b(c)<d>", "https://aster.example/a%20b%28c%29%3Cd%3E"],
    ["https://x.example/w_(d)", "https://x.example/w_%28d%29"],
    ["/caf\u00e9", "https://aster.example/caf%C3%A9"],
    ["/a|b`c", "https://aster.example/a%7Cb%60c"],
  ]) {
    eq(`<p><a href="${href}">go</a></p>`, `[go](${expected})`);
  }
});

test("without a page URL only absolute and root-relative links are known", () => {
  for (const [href, expected] of [
    ["/a?b=(1)", "[go](/a?b=%281%29)"],
    ["/a b", "[go](/a%20b)"],
    ["https://x.example/", "[go](https://x.example/)"],
    ["#plans", "[go](#plans)"],
    ["//evil.example/x", "go"],
    ["/\\evil.example", "go"],
    ["sub/page", "go"],
    ["./a", "go"],
    ["../b", "go"],
    ["?x=1", "go"],
  ]) {
    eq(`<p><a href="${href}">go</a></p>`, expected, {});
  }
});

test("fragments resolve against the page, or a valid <base href>, and stay as they are without either", () => {
  const link = (head, options, href = "#r-tail") => /\[go\]\(([^)]*)\)/.exec(doc(`<p><a href="${href}">go</a></p>`, head, options))?.[1];
  assert.equal(link("", { url: URL_ }), `${URL_}#r-tail`);
  assert.equal(link("", { url: `${URL_}?a=1#old` }), `${URL_}?a=1#r-tail`);
  assert.equal(link('<base href="/docs/">', { url: URL_ }), "https://aster.example/docs/#r-tail");
  assert.equal(link('<base href="https://cdn.example/x/">', {}), "https://cdn.example/x/#r-tail");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "https://u:p@evil.example/", "ftp://x.example/", "https://"]) {
    assert.equal(link(`<base href="${bad}">`, { url: URL_ }), `${URL_}#r-tail`, bad);
    assert.equal(link(`<base href="${bad}">`, {}), "#r-tail", bad);
  }
  assert.equal(link("", {}), "#r-tail");
  assert.equal(link("", { url: "not a url" }), "#r-tail");
  // A canonical names the page elsewhere: it is no base.
  assert.equal(link('<link rel="canonical" href="https://other.example/">', { url: URL_ }), `${URL_}#r-tail`);
  assert.equal(link("", { url: URL_ }, "#a b"), undefined);
  // Paired footnotes are references, not links.
  const notes = '<p>Limits vary<sup><a href="#fn1">1</a></sup>, see <a href="#fn1">the note</a>.</p><ol><li id="fn1">By state. <a href="#fnref1">\u21a9</a></li></ol>';
  assert.ok(doc(notes, "").includes(`Limits vary[^1], see [the note](${URL_}#fn1).`));
  assert.ok(doc(notes, "").endsWith("\n\n[^1]: By state.\n"));
  assert.ok(doc(notes, "", {}).includes("Limits vary[^1], see [the note](#fn1)."));
});

test("unsafe and unusable targets leave plain text", () => {
  for (const href of [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "java&#10;script:alert(1)",
    "javascript&colon;alert(1)", "&#106;avascript:alert(1)", "&#x01;javascript:alert(1)", "vbscript:x", "data:text/html,x", "file:///etc/passwd",
    "blob:https://aster.example/1", "https://user:pw@aster.example/", "//user@aster.example/", "https://", "", " ", "# a", "mailto:", "mailto:a b", "/a\u0007b",
  ]) {
    for (const options of [{ url: URL_ }, {}]) {
      const out = md(`<p>See <a href="${href}">go</a>.</p>`, options);
      assert.equal(out, "See go.", `${href} ${JSON.stringify(options)}`);
    }
  }
  eq("<p><a>no href</a> <a name=x>anchor</a></p>", "no href anchor");
});

test("character references in href: decoded once, and only with a semicolon", () => {
  const legal = "https://leginfo.example/faces/codes?lawCode=INS&sectionNum=11580.&part=2&title=x&chapter=1";
  eq(`<p><a href="${legal}">Code</a></p>`, `[Code](${legal})`);
  eq(`<p><a href="${legal.replaceAll("&", "&amp;")}">Code</a></p>`, `[Code](${legal})`);
  eq(`<p><a href="${legal.replaceAll("&", "&#38;")}">Code</a></p>`, `[Code](${legal})`);
  eq(`<p><a href="${legal.replaceAll("&", "&#x26;")}">Code</a></p>`, `[Code](${legal})`);
});

test("link text is one line with escaped brackets", () => {
  eq('<p><a href="/a">a [b] c</a></p>', "[a \\[b\\] c](https://aster.example/a)");
  eq('<p><a href="/a">\n  many\n\n  lines<br>here  </a></p>', "[many lines here](https://aster.example/a)");
  eq(
    '<a class="tile" href="/a"><div>Guide</div><div><h3>Title</h3><p>First.</p><p>Second.</p></div></a>',
    "[Guide Title First. Second.](https://aster.example/a)",
  );
  eq('<p>wow!<a href="/a">x</a></p>', "wow\\![x](https://aster.example/a)");
  eq('<a href="/a"><svg><text>v.</text></svg></a><p>x</p>', "x");
  eq('<p><a href="/a"><code>fn()</code></a> <code><a href="/b">g()</a></code></p>', "[`fn()`](https://aster.example/a) [`g()`](https://aster.example/b)");
});

test("a second <a> ends an unclosed one", () => {
  eq('<p><a href="/a">A <a href="/b">B</a> c</p>', "[A](https://aster.example/a) [B](https://aster.example/b) c");
  const out = md('<a href="/a">A<div>one</div><div><a href="/b">B</a> two</div>');
  assert.ok(out.includes("[B](https://aster.example/b) two"), out);
  assert.ok(!out.includes("example/a"), out);
});

test("images: alt text, decorative and unsafe sources", () => {
  eq('<p><img src="/a.png" alt="Aster [logo]"></p>', "![Aster \\[logo\\]](https://aster.example/a.png)");
  eq('<p>x <img src="/a.png" alt=""> <img src="/a.png" alt="  "> <img src="/a.png"> y</p>', "x y");
  eq('<p><img src="/a (1).png" alt="A"></p>', "![A](/a%20%281%29.png)", {});
  for (const src of ["data:image/png;base64,AAAA", "javascript:alert(1)", "mailto:a@b.example", "#x", "", "https://u:p@x.example/a.png"]) {
    eq(`<p><img src="${src}" alt="Chart *one*"></p>`, "Chart \\*one\\*");
  }
  eq('<p><img alt="No source"></p>', "No source");
  eq('<p><img src="rel.png" alt="Rel"> <img src="//cdn.example/a.png" alt="Cdn"></p>', "Rel Cdn", {});
  eq('<p><img src="/a.png" alt="A" hidden><img src="/a.png" alt="B" aria-hidden="true">x</p>', "x");
  eq('<a href="/home"><img src="/a.png" alt="Home"></a>', "[![Home](https://aster.example/a.png)](https://aster.example/home)");
  eq('<p><img src="/a.png" alt="Brett">Brett</p>', "![Brett](https://aster.example/a.png) Brett");
});

// ---------------------------------------------------------------------------
// Inline content

test("a link that shows only an icon keeps its accessible name", () => {
  eq('<a href="/start" aria-label="Get started"><svg viewBox="0 0 24 24"><path d="M0 0h1"/></svg></a>', "[Get started](https://aster.example/start)");
  eq('<a href="/demo" aria-label="Book a demo"></a>', "[Book a demo](https://aster.example/demo)");
  eq(
    '<p>Follow us<a href="/x" aria-label=" On\n X "><svg aria-hidden="true"></svg></a><a href="/in" aria-label="LinkedIn"><img src="/in.png" alt=""></a>.</p>',
    "Follow us [On X](https://aster.example/x) [LinkedIn](https://aster.example/in).",
  );
  eq('<a href="/y" aria-label="Guides"><div><i class="icon"></i></div></a>', "[Guides](https://aster.example/y)");
  assert.equal(doc('<h1><a href="/" aria-label="Aster"><svg></svg></a></h1>', "", {}), `# [Aster](/)\n\n${FILLER}\n`);
  // Visible content wins, and so does the picture's own text.
  eq('<a href="/x" aria-label="Longer">Click</a>', "[Click](https://aster.example/x)");
  eq('<a href="/x" aria-label="Longer"><img src="/a.png" alt="Aster"></a>', "[![Aster](https://aster.example/a.png)](https://aster.example/x)");
  eq('<a href="/x"><svg role="img" aria-label="On X"></svg></a>', "[On X](https://aster.example/x)");
  // No usable link, no name.
  eq('<a href="javascript:x()" aria-label="LEAK"></a><a aria-label="LEAK"></a><a href="/x" aria-label=" "></a><a href="/x" title="LEAK"></a>x', "x");
  eq('<a href="rel" aria-label="LEAK"></a>x', "x", {});
});

test('role="img" keeps its accessible name, so a feature table keeps its answers', () => {
  eq(
    `<table><thead><tr><th>Feature</th><th>Starter</th><th>Team</th></tr></thead><tbody>
      <tr><td>SSO</td><td><svg role="img" aria-label="Not included"><rect width="8"/></svg></td><td><svg role="img" aria-label="Included"><rect width="8"/></svg></td></tr>
      <tr><td>API</td><td><span role="img" aria-label="Included"></span></td><td><i role="img" aria-label="Included | beta" class="icon"></i></td></tr>
      <tr><td>SLA</td><td><svg aria-hidden="true"><text>LEAK</text></svg></td><td role="img" aria-label="Included"></td></tr></tbody></table>`,
    "| Feature | Starter | Team |\n| --- | --- | --- |\n| SSO | Not included | Included |\n| API | Included | Included \\| beta |\n| SLA |  | Included |",
  );
  eq('<p>SSO<svg role="img" aria-label="Included"/>Unlimited seats</p>', "SSO Included Unlimited seats");
  eq('<div role="img" aria-label="# of claims by year"><div class="bar"></div></div>', "\\# of claims by year");
  eq('<ul role="img" aria-label="4.5 of 5 stars"><li><svg></svg></li></ul>', "4.5 of 5 stars");
  eq('<img role="img" src="/a.png" aria-label="Included">', "Included");
  eq('<p><span role="img" aria-label="Warning">\u26a0</span> Read this</p>', "\u26a0 Read this"); // visible content wins
  // An <svg> may name itself with its own first <title> instead.
  eq('<p><svg role="img"><title>Claims &amp; <!-- c -->losses</title><g><title>LEAK</title></g><title>LEAK</title><text>LEAK</text></svg></p>', "Claims & losses");
  eq('<p><svg role="img" aria-label="Label"><title>LEAK</title></svg></p>', "Label");
  eq('<p><svg role="img" aria-label=""><title hidden>LEAK</title></svg>x</p>', "x");
});

test("accessible names are never read from hidden elements, live regions or unmarked graphics", () => {
  for (const attrs of [
    "hidden", "inert", 'aria-hidden="true"', 'style="display:none"', 'style="visibility:hidden"',
    'aria-live="polite"', 'aria-live="assertive"',
  ]) {
    for (const element of [
      `<a href="/x" aria-label="LEAK" ${attrs}></a>`,
      `<svg role="img" aria-label="LEAK" ${attrs}><title>LEAK</title></svg>`,
      `<span role="img" aria-label="LEAK" ${attrs}></span>`,
      `<div ${attrs}><a href="/x" aria-label="LEAK"></a><svg role="img" aria-label="LEAK"/></div>`,
    ]) {
      eq(`${element}<p>shown</p>`, "shown");
    }
  }
  for (const role of ["status", "alert", "log", "timer"]) {
    eq(`<div role="${role}" aria-label="LEAK"><svg role="img" aria-label="LEAK"></svg><a href="/x" aria-label="LEAK"></a></div>shown`, "shown");
  }
  eq('<svg aria-label="LEAK"><title>LEAK</title></svg><svg role="presentation" aria-label="LEAK"/><span aria-label="LEAK"></span><button aria-label="LEAK"></button>shown', "shown");
  eq('<p><a href="/"><span><svg aria-hidden="true"><text>v.</text></svg></span>Aster</a></p>', "[Aster](https://aster.example/)");
  eq('<pre>npm i marque<svg role="img" aria-label="LEAK"></svg></pre><p><code>npm i<svg role="img" aria-label="LEAK"></svg></code></p>', "```\nnpm i marque\n```\n\n`npm i`");
});

test("accessible names are escaped like any text, and count on both sides of the quality check", () => {
  eq('<a href="/x" aria-label="&lt;script&gt;alert(1)&lt;/script&gt; [x](y)"></a>', "[\\<script>alert(1)\\</script> \\[x\\](y)](https://aster.example/x)");
  eq('<p><svg role="img" aria-label="<img src=x onerror=alert(1)>\u202e &amp;lt;"></svg></p>', "\\<img src=x onerror=alert(1)> \\&lt;");
  const { stats } = inspectMarkdown(page(`<h1>Top</h1><p>${FILLER}</p><a href="/demo" aria-label="Book a demo"></a><svg role="img" aria-label="Included"></svg>`), { url: URL_ });
  assert.deepEqual([stats.visibleCharsBefore, stats.visibleCharsAfter, stats.links], [51, 51, 1]);
});

test("emphasis, strong and strikethrough", () => {
  eq("<p><em>a</em> <i>b</i> <strong>c</strong> <b>d</b> <del>$29</del> <s>e</s></p>", "*a* *b* **c** **d** ~~$29~~ ~~e~~");
  eq("<p>x<strong> foo </strong>y</p>", "x **foo** y");
  eq("<p><strong>two\nlines<br>here</strong></p>", "**two lines here**");
  eq("<p><b></b><i> </i><strong><em></em></strong>x</p>", "x");
  eq("<p><b><strong>a</strong></b> <strong><em>b</em></strong></p>", "**a** ***b***");
  eq("<p><b>a</b><b>b</b></p>", "**ab**");
  // Delimiters that CommonMark would print literally are left out; the text stays.
  eq("<p><b>Note:</b>text and only<b>$19</b></p>", "Note:text and only$19");
  eq("<p><i>a</i><b>b</b></p>", "*a*b");
});

test("spaces separate glued links and spans, but never words or punctuation", () => {
  eq("<p><a href='/a'>What is insurance?</a><span>on coverage.example</span></p>", "[What is insurance?](https://aster.example/a) on coverage.example");
  eq("<p><a href='/a'> A </a><a href='/b'> B </a></p>", "[A](https://aster.example/a) [B](https://aster.example/b)");
  eq("<p><a href='/a'>A</a><a href='/b'>B</a></p>", "[A](https://aster.example/a) [B](https://aster.example/b)");
  eq("<p><span>Professional Liability</span><span>Cyber</span></p>", "Professional Liability Cyber");
  eq("<p><b>0</b>K policies</p>", "**0**K policies");
  eq("<p>Read <a href='/a'>about</a>.</p>", "Read [about](https://aster.example/a).");
  eq("<p>(<a href='/a'>about</a><span>)</span></p>", "([about](https://aster.example/a))");
  eq("<p><a href='/a'>policy</a>holders</p>", "[policy](https://aster.example/a)holders");
  eq("<p><span>$</span><span>19</span><span>/mo</span> <span>99</span><span>%</span> <span>500</span><span>+</span></p>", "$19/mo 99% 500+");
});

test("line breaks", () => {
  eq("<p>12 Main St<br>Springfield<br/>\n USA</p>", "12 Main St\nSpringfield\nUSA");
  eq("<p>a<br><br><br>b<br></p>", "a\n\nb");
  eq("<p>a</br>b</p>", "a\nb");
});

test("superscripts keep their meaning", () => {
  eq("<p>10<sup>2</sup> m<sup>2</sup> x<sup>n</sup> 1<sup>st</sup> Aster<sup>TM</sup> H<sub>2</sub>O</p>", "10^2 m^2 x^n 1st AsterTM H2O");
  eq('<p>Rates vary<sup><a href="/notes">1</a></sup>.</p>', "Rates vary[1](https://aster.example/notes).");
  eq('<p>Rates vary<sup><a href="#missing">1</a></sup>.</p>', "Rates vary[1](https://aster.example/pricing/#missing).");
  eq("<p><sup>1</sup>As of June.</p>", "1 As of June.");
});

test("a number raised after a price is cents or a footnote: no Markdown instead of a guess", () => {
  const reason = body => {
    const result = inspectMarkdown(page(`<h1>Top</h1><p>${FILLER}</p><p>Costs ${body} today.</p>`), { url: URL_ });
    assert.equal(result.markdown === null, result.reason !== "ok");
    return result.reason;
  };
  for (const price of [
    "$23<sup>99</sup>", "\u20ac19<sup>95</sup>", "\u00a31,200<sup>1</sup>", "$3m<sup>1</sup>", "$4.5B<sup>1</sup>", "$4.5 billion<sup>1</sup>", "$23.<sup>99</sup>",
    "100 USD<sup>1</sup>", "50 EUR<sup>1</sup>", "25 GBP<sup>1</sup>", "USD 100<sup>1</sup>", "19\u20ac<sup>1</sup>", "23$<sup>99</sup>", "19&nbsp;&euro;<sup>1</sup>",
    "$10\u2013$20<sup>1</sup>", "$19/mo<sup>1</sup>", "$<sup>19</sup>",
    // However the markup splits it up.
    "<b>$23</b><sup>99</sup>", "$23<b><sup>99</sup></b>", "$23<sup><span> 99 </span></sup>", "$23<sup>99/mo</sup>", "$23<sup>1,2</sup>", "$23 <sup>99</sup>",
    "<sup>$</sup>23<sup>99</sup>", "<span>$</span><span>23</span><span><sup>99</sup></span>", "<code>$23</code><sup>99</sup>",
    '<a href="/buy">$23<sup>99</sup></a>', '<a href="/buy">$23</a><sup>99</sup>', "$23<sup><a>99</a></sup>",
  ]) {
    assert.equal(reason(price), "ambiguous_price_superscript", price);
    assert.equal(htmlToMarkdown(page(`<p>${FILLER} ${price}</p>`)), null, price);
  }
  // Also in the other places text is rendered.
  for (const body of ["<h2>$23<sup>99</sup></h2>", "<table><tr><td>$23<sup>99</sup></td><td>x</td></tr></table>", "<ul><li>$23<sup>99</sup></li></ul>", "<dl><dt>Price</dt><dd>$23<sup>99</sup></dd></dl>"]) {
    assert.equal(inspectMarkdown(page(`<p>${FILLER}</p>${body}`)).reason, "ambiguous_price_superscript", body);
  }
});

test("math, real footnotes and marks after a price still convert", () => {
  eq("<p>10<sup>6</sup> m<sup>2</sup> x<sup>n</sup> 2<sup>-3</sup> 10<sup><i>2</i></sup></p>", "10^6 m^2 x^n 2^-3 10^2");
  eq("<p>$5 \u00d7 10<sup>6</sup>, $19/m<sup>2</sup>, 29 CFR<sup>1</sup>, 2 m<sup>2</sup> for $19</p>", "$5 \u00d7 10^6, $19/m^2, 29 CFR^1, 2 m^2 for $19");
  eq("<p>$19<sup>*</sup> $19<sup>\u2020</sup> $19<sup>[1]</sup> $19<sup>.99</sup> $3<sup>rd</sup></p>", "$19\\* $19\u2020 $19[1] $19.99 $3rd");
  eq('<p>$3m<sup><a href="/notes">1</a></sup> $3m<a href="/notes"><sup>1</sup></a></p>', "$3m[1](https://aster.example/notes) $3m[1](https://aster.example/notes)");
  eq("<p>$3m<br><sup>1</sup>As of June.</p>", "$3m\n1 As of June.");
  const out = doc('<p>Raised $3m<sup><a href="#fn1">1</a></sup>.</p><ol><li id="fn1">Series A.</li></ol>', "", {});
  assert.equal(out, `Raised $3m[^1].\n\n${FILLER}\n\n[^1]: Series A.\n`);
});

test("inline code", () => {
  eq("<p><code>a_b*c</code> <kbd>Ctrl</kbd> <samp>&lt;b&gt;</samp></p>", "`a_b*c` `Ctrl` `<b>`");
  eq("<p><code>a `tick` b</code></p>", "``a `tick` b``");
  eq("<p><code>`x`</code> <code>``</code></p>", "`` `x` `` ``` `` ```");
  eq("<p>x <code> a\n b </code> y<code></code></p>", "x `a b` y");
  eq("<p><kbd> </kbd></p>", "` `");
  // Touching code spans would merge and release their content as HTML.
  eq("<p><code>a</code><code>&lt;!-- b --&gt;</code></p>", "`a` `<!-- b -->`");
  eq("<p><i><code>a.</code></i><small><code>b</code></small></p>", "*`a.`*`b`");
});

test("quotes drawn by the browser are kept", () => {
  eq("<p>They said <q>no claim</q>.</p>", 'They said "no claim".');
});

// ---------------------------------------------------------------------------
// Blocks

test("paragraph-like blocks, address, figure and rule", () => {
  eq("<section><div>one</div>two<article>three</article></section>", "one\n\ntwo\n\nthree");
  eq('<figure><img src="/c.png" alt="Chart"><figcaption>Growth in 2026</figcaption></figure>', "![Chart](https://aster.example/c.png)\n\nGrowth in 2026");
  eq("<header>h</header><nav>n</nav><aside>s</aside><address>d</address><footer>f</footer>", "h\n\nn\n\ns\n\nd\n\nf");
  eq("text<hr>more", "text\n\n---\n\nmore"); // never a Setext heading
  eq("<strong><p>a</p><p>b</p></strong>", "a\n\nb");
});

test("a leading rule never opens front matter", () => {
  assert.equal(doc("<hr><p>x</p><hr>", "", {}), `x\n\n---\n\n${FILLER}\n`);
});

test("<details> is content, open or closed", () => {
  const details = open => `<details${open}><summary>Can I <b>cancel</b>?</summary><p>Any time.</p></details>`;
  eq(details(" open") + details(""), "**Can I cancel?**\n\nAny time.\n\n**Can I cancel?**\n\nAny time.");
  eq("<details><summary><h3>Refunds</h3></summary>30 days</details>", "### Refunds\n\n30 days");
});

test("fenced code keeps whitespace, and its fence outgrows the content", () => {
  eq('<pre><code class="hljs language-js">if (a) {\n\tb();\n\n\n\n  c &lt; d;\n}\n</code></pre>', "```js\nif (a) {\n\tb();\n\n\n\n  c < d;\n}\n```");
  eq("<pre>\nfirst newline ignored\n</pre>", "```\nfirst newline ignored\n```");
  eq("<pre><code>```js\nx\n```</code></pre>", "````\n```js\nx\n```\n````");
  eq('<pre class="lang-c++"><code>x</code></pre><pre data-language="python"><code>y</code></pre>', "```c++\nx\n```\n\n```python\ny\n```");
  eq('<pre><code class="language-a`b">x</code></pre><pre><code class="language-">y</code></pre>', "```\nx\n```\n\n```\ny\n```");
  eq("<pre><code><div>a</div><div>b</div><span>c</span><br>d</code></pre>", "```\na\nb\nc\nd\n```");
  eq("<pre>  # not a heading\r\n&nbsp;x</pre>", "```\n  # not a heading\n x\n```");
  eq("<pre> \n </pre>x", "x");
});

test("lists: nesting, numbering and several paragraphs per item", () => {
  eq("<ul><li>a</li><li>b<ul><li>c<ul><li>d</li></ul></li></ul></li></ul>", "- a\n- b\n  - c\n    - d");
  eq('<ol start="3"><li>c</li><li>d<ul><li>x</li></ul></li></ol>', "3. c\n4. d\n   - x");
  eq('<ol start="9"><li>i</li><li>j<ul><li>x</li></ul></li></ol>', "9. i\n10. j\n    - x");
  for (const start of ["0x1", "-4", "x", ""]) eq(`<ol start="${start}"><li>a</li></ol>`, "1. a");
  eq('<ol><li>a</li><li value="7">b</li><li>c</li></ol><ol reversed><li>x</li><li>y</li></ol>', "1. a\n7. b\n8. c\n\n2. x\n1. y");
  eq("<ol><li><p>one</p><p>two</p></li><li><p>three</p></li></ol>", "1. one\n\n   two\n\n2. three");
  eq("<ul><li>a<pre>x\n\ny</pre></li></ul>", "- a\n\n  ```\n  x\n\n  y\n  ```");
  eq("<ul><li>a<li>b</ul>", "- a\n- b"); // implied end tags
  eq("<ul><li>a</li><ul><li>b</li></ul></ul>", "- a\n  - b");
  eq("<ul><li></li><li><svg></svg></li><li>a</li></ul>", "- a");
  eq("<ul><div><li>a</li></div>stray</ul>", "- a\n- stray");
  eq("<ul><li><hr>a</li></ul>", "- a"); // "- ---" would be a rule
  eq('<ul><li>a<ol start="3"><li>b</li></ol></li></ul>', "- a\n\n  3. b"); // only "1." may interrupt a paragraph
});

test("definition lists, also with <div> groups", () => {
  eq("<dl><div><dt>Court</dt><dd>S.D.N.Y.</dd></div> <div><dt>Case no.</dt><dd>1:19-cv-03508</dd></div></dl>", "- **Court:** S.D.N.Y.\n- **Case no.:** 1:19-cv-03508");
  eq("<dl><dt>A<dt>B<dd>both<dt>Why?<dd>because</dl>", "- **A, B:** both\n- **Why?** because");
  eq("<dl><dt>Term</dt><dd>one</dd><dd>two</dd></dl>", "- **Term:**\n  - one\n  - two");
  eq("<dl><dt>Term</dt><dd><p>one</p><p>two</p></dd></dl>", "- **Term:** one\n\n  two");
  eq("<dl><dt>Term</dt><dd><ul><li>x</li></ul></dd><dt>Alone</dt></dl>", "- **Term:**\n  - x\n- **Alone**");
  eq('<dl><dt><b><a href="/t">Term</a></b></dt><dd>x</dd></dl>', "- **[Term](https://aster.example/t):** x");
});

test("blockquotes: nested, with lists and links", () => {
  eq("<blockquote>a<br>b</blockquote>", "> a\n> b");
  eq(
    '<blockquote><p>one</p><ul><li>x</li><li><a href="/y">y</a></li></ul><blockquote><p>in</p><p>ner</p></blockquote></blockquote>',
    "> one\n>\n> - x\n> - [y](https://aster.example/y)\n>\n> > in\n> >\n> > ner",
  );
  eq("<ul><li>a<blockquote>q</blockquote></li></ul>", "- a\n\n  > q");
});

// ---------------------------------------------------------------------------
// Tables

test("table with <thead>, alignment, an empty corner, formatting and pipes", () => {
  eq(
    `<table><caption>Plans <b>2026</b></caption>
      <thead><tr><th></th><th align="left">Starter</th><th align="center">Team</th><th align="right">Cost</th></tr></thead>
      <tbody><tr><td>Seats</td><td>1 | 2</td><td><a href="/t?a|b">ten</a></td><td><code>a|b</code></td></tr>
      <tr><td>Notes</td><td>two<br>lines</td><td><p>p1</p><ul><li>l1</li></ul></td><td><em>$19</em></td></tr></tbody></table>`,
    "Plans **2026**\n\n" +
      "|  | Starter | Team | Cost |\n| --- | :--- | :---: | ---: |\n" +
      "| Seats | 1 \\| 2 | [ten](https://aster.example/t?a%7Cb) | `a\\|b` |\n" +
      "| Notes | two lines | p1 l1 | *$19* |",
  );
});

test("table header detection", () => {
  eq("<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>", "| A | B |\n| --- | --- |\n| 1 | 2 |");
  eq(
    '<table><tbody><tr><th scope="row">Record</th><td>X v. Y</td></tr><tr><th scope="row">Forum</th><td>11th Cir.</td></tr></tbody></table>',
    "|  |  |\n| --- | --- |\n| **Record** | X v. Y |\n| **Forum** | 11th Cir. |",
  );
  eq('<table><tr><th scope="row">A</th><th scope="row">B</th></tr></table>', "|  |  |\n| --- | --- |\n| **A** | **B** |");
  eq("<table><tr><td>1</td><td>2</td></tr></table>", "|  |  |\n| --- | --- |\n| 1 | 2 |");
  eq('<table><tr><td align="right">1</td><td style="text-align:center">2</td></tr></table>', "|  |  |\n| ---: | :---: |\n| 1 | 2 |");
});

test("table spans, ragged rows, sections and implied end tags", () => {
  eq("<table><tr><th colspan=2>A</th><th>B</th></tr><tr><td>1<td>2<td>3<tr><td>4</table>", "| A |  | B |\n| --- | --- | --- |\n| 1 | 2 | 3 |\n| 4 |  |  |");
  eq(
    "<table><tr><th>A</th><th>B</th></tr><tr><td rowspan=2>x</td><td>1</td></tr><tr><td>2</td></tr></table>",
    "| A | B |\n| --- | --- |\n| x | 1 |\n|  | 2 |",
  );
  eq("<table><tr><th>A<th>B<tfoot><tr><td>sum<td>3<tbody><tr><td>x<td>3</table>", "| A | B |\n| --- | --- |\n| x | 3 |\n| sum | 3 |");
  const wide = md('<table><tr><td colspan="100000">x</td><td>y</td></tr></table>');
  assert.equal(wide.split("\n")[0], `|${"  |".repeat(33)}`); // colspan is capped at 32
});

test("nested, empty, layout and malformed tables degrade cleanly", () => {
  eq("<table><tr><th>A</th><th>B</th></tr><tr><td><table><tr><td>in 1</td><td>in 2</td></tr></table></td><td>out</td></tr></table>", "| A | B |\n| --- | --- |\n| in 1 in 2 | out |");
  eq("<table></table><table><tr></tr></table><table><tr><td></td><td> </td></tr></table>x", "x");
  eq('<table role="presentation"><tr><td><h2>Left</h2></td><td><p>Right</p></td></tr></table>', "## Left\n\nRight");
  eq("<table><tr><td><h2>Only</h2><p>cell</p></td></tr></table>", "## Only\n\ncell");
  eq("<table>stray<tr><td>1</td><td>2</td></tr></table>", "stray\n\n|  |  |\n| --- | --- |\n| 1 | 2 |");
  eq("<table><constructor>odd</constructor><tr><td>1</td><td>2</td></tr></table>", "odd\n\n|  |  |\n| --- | --- |\n| 1 | 2 |");
  eq("<table><tr><td><code>a\\|b</code></td><td>2</td></tr></table>", "|  |  |\n| --- | --- |\n| a\\\\\\|b | 2 |"); // not expressible as code
});

// ---------------------------------------------------------------------------
// Footnotes

test("footnotes: references and definitions, without their backlinks", () => {
  const out = htmlToMarkdown(
    page(`<h1>Top</h1><p>Limits vary<sup><a href="#fn1" id="fnref1">1</a></sup> by state<a role="doc-noteref" href="#n2">[b]</a>. ${FILLER}</p>
      <section role="doc-endnotes"><h2>Footnotes</h2><ol>
        <li id="fn1"><p>First <em>note</em>. <a href="#fnref1">\u21a9</a></p><p>More.</p></li>
        <li id="n2">Second. <a role="doc-backlink" href="#r2">Back to text</a></li></ol></section><footer>Foot</footer>`),
  );
  assert.equal(out, `# Top\n\nLimits vary[^1] by state[^b]. ${FILLER}\n\nFoot\n\n[^1]: First *note*.\n\n    More.\n\n[^b]: Second.\n`);
});

test("footnotes: repeated labels stay distinct, other list items stay in place", () => {
  const out = md(
    '<p>a<sup><a href="#fn-a">*</a></sup> b<sup><a href="#fn-b">1</a></sup> c<sup><a href="#fn-c">1</a></sup> d<sup><a href="#fn-c">1</a></sup></p><ol><li>kept</li><li id="fn-a">A</li><li id="fn-b">B</li><li id="fn-c">C</li></ol>',
  );
  assert.equal(out, "a[^1] b[^1-2] c[^1-3] d[^1-3]\n\n1. kept");
  const unreferenced = md('<ol><li id="fn1">Not referenced</li></ol><p>x<sup><a href="#fn9">9</a></sup></p>');
  assert.equal(unreferenced, "1. Not referenced\n\nx[9](https://aster.example/pricing/#fn9)");
  eq('<p>[^1]: not a note, see [^1]</p>', "\\[^1]: not a note, see \\[^1]");
});

// ---------------------------------------------------------------------------
// Character references and escaping

test("character references: named, decimal, hex, decoded exactly once", () => {
  eq("<p>&ldquo;A&rdquo; &mdash; &lsquo;b&rsquo;&hellip; &copy; &sect;&nbsp;5 &euro;1 &frac12; &rarr; &le;</p>", "\u201cA\u201d \u2014 \u2018b\u2019\u2026 \u00a9 \u00a7 5 \u20ac1 \u00bd \u2192 \u2264");
  eq("<p>&#34;x&#39;s&#34; &#9679; &#x26; &#x2019; &#X1F600; &Eacute;&eacute; &AMP;</p>", "\"x's\" \u25cf & \u2019 \u{1f600} \u00c9\u00e9 &");
  eq("<p>D&O, E&O, AT&T &unknown; &sectionNum=1 &copy 2026</p>", "D&O, E&O, AT&T \\&unknown; &sectionNum=1 &copy 2026");
  eq("<p>&#150;&#151;&#146;</p>", "\u2013\u2014\u2019"); // windows-1252, as in browsers
  eq("<p>a&#0;b&#xD800;c&#x110000;d&#99999999999;</p>", "a\ufffdb\ufffdc\ufffdd\ufffd");
  // "&amp;lt;" is the text "&lt;": escaped, so Markdown does not decode it again.
  eq("<p>Write &amp;lt;b&amp;gt; and &amp;amp;.</p>", "Write \\&lt;b\\&gt; and \\&amp;.");
  eq("<p><code>&amp;lt;b&amp;gt;</code></p>", "`&lt;b&gt;`");
  eq("<p>a&nbsp;&nbsp;b&#160;c</p>", "a b c");
});

test("decoded text never becomes active HTML", () => {
  const out = md(
    "<p>&lt;script&gt;alert(1)&lt;/script&gt; &lt;img src=x onerror=alert(1)&gt; &lt;!-- c --&gt; &lt;?x &lt;https://x.example&gt;</p><p>&lt;<span>b</span>&gt; a &lt; b, 5 &lt;6</p>",
  );
  assert.equal(out, "\\<script>alert(1)\\</script> \\<img src=x onerror=alert(1)> \\<!-- c --> \\<?x \\<https://x.example>\n\n\\<b> a < b, 5 <6");
  assert.doesNotMatch(out, /(?<!\\)<[a-z/!?]/i);
  eq('<p><a href="/a">&lt;b&gt;x</a> <img src="/i" alt="&lt;b&gt;"></p>', "[\\<b>x](https://aster.example/a) ![\\<b>](https://aster.example/i)");
});

test("text that spells Markdown stays text", () => {
  for (const [text, expected] of [
    ["### not a heading", "\\### not a heading"],
    ["&gt; not a quote", "\\> not a quote"],
    ["---", "\\---"],
    ["===", "\\==="],
    ["* * *", "\\* * *"],
    ["- item", "\\- item"],
    ["+ item", "\\+ item"],
    ["1. item", "1\\. item"],
    ["2026) item", "2026\\) item"],
    ["```js", "\\`\\`\\`js"],
    ["~~~", "\\~\\~\\~"],
    ["| a | b |", "\\| a | b |"],
    ["---|:--", "\\---|:--"],
    ["[a]: https://x.example", "\\[a]: https://x.example"],
    ["*a* _b_ **c** ~~d~~", "\\*a\\* \\_b\\_ \\*\\*c\\*\\* \\~\\~d\\~\\~"],
    ["[x](javascript:alert(1))", "[x\\](javascript:alert(1))"],
    ["![x](https://x.example/a.png)", "\\![x\\](https://x.example/a.png)"],
    ["a\\*b", "a\\\\\\*b"],
  ]) {
    eq(`<p>${text}</p>`, expected);
  }
  eq("<p>a<br>---<br># b<br>---:</p>", "a\n\\---\n\\# b\n\\---:");
  eq("<p>1<b>.</b> x</p>", "1\\. x");
});

test("ordinary prose is not cluttered with escapes", () => {
  for (const text of [
    "$19/mo, $2.5 million, US$5", "5 * 3 = 15", "snake_case_name", "~5 to ~10", "#1 choice", "-5 degrees", "+1 555 0100", "3.5 stars", "[sic] and $[x] per claim",
    "https://x.example/_a_/b_c~d", "C:\\dir", "a > b", "wow! (yes)", "A | B", "2026 was long.",
  ]) {
    eq(`<p>${text}</p>`, text);
  }
});

test("control and bidi override characters are removed", () => {
  eq("<p>a\u0007b\u007f\u202ec\u2066d&#x202e;e&#8;f\u200fg</p>", "abcdef\u200fg");
  eq("<pre>x\u202e = 1;\u001b[0m</pre>", "```\nx = 1;[0m\n```");
});

// ---------------------------------------------------------------------------
// Exclusion

test("scripts, JSON-LD, styles, comments and non-prose elements never leak", () => {
  const out = md(`
    <script>LEAK()</script><script type="application/ld+json">{"@context":"LEAK"}</script><script type="application/json">{"LEAK":1}</script>
    <style>.LEAK{}</style><!-- LEAK --><noscript><p>LEAK</p></noscript><template><p>LEAK</p></template>
    <svg aria-hidden="true"><text>LEAK</text><style>LEAK</style></svg><svg><title>LEAK</title><text>LEAK</text></svg><math><mi>LEAK</mi></math>
    <iframe>LEAK</iframe><object>LEAK</object><canvas>LEAK</canvas><audio>LEAK</audio><video><p>LEAK</p></video><noembed>LEAK</noembed><noframes>LEAK</noframes><xmp>LEAK</xmp><map><area alt="LEAK"></map>
    <p>kept</p>`);
  assert.equal(out, "kept");
});

test("hidden subtrees never leak", () => {
  for (const attrs of [
    "hidden", 'hidden=""', 'hidden="hidden"', "inert", 'aria-hidden="true"', 'aria-hidden=" TRUE "', 'style="display:none"', 'style="color:red; DISPLAY : none !important"',
    'style="visibility:hidden"', 'style="visibility: collapse"',
  ]) {
    eq(`<div ${attrs}>LEAK<div><p>LEAK</p></div>LEAK</div><p>kept <span ${attrs}>LEAK</span>text</p>`, "kept text");
  }
  eq("<dialog><p>LEAK</p></dialog><p>kept</p><dialog open>shown</dialog>", "kept\n\nshown");
  for (const attrs of ['hidden="until-found"', 'hidden="UNTIL-FOUND"', 'aria-hidden="false"', 'style="display:block"', 'style="--x:display:none"']) {
    eq(`<div ${attrs}>shown</div>`, "shown");
  }
});

test("implied end tags keep an unclosed hidden element from hiding its siblings", () => {
  // The prose comes first because the shell check in html.mjs stops counting
  // text at an unclosed hidden element.
  const after = (body, expected) => eq(`<p>${FILLER}</p>${body}`, `${FILLER}\n\n${expected}`);
  after("<p hidden>LEAK<p>shown", "shown");
  after("<p hidden>LEAK<div>shown</div>", "shown");
  after("<ul><li hidden>LEAK<li>shown</ul>", "- shown");
  after("<dl><dt hidden>LEAK<dt>Term<dd hidden>LEAK<dd>shown</dl>", "- **Term:** shown");
  after("<table><tr hidden><td>LEAK<td>LEAK<tr><td>a<td hidden>LEAK<td>b</table>", "|  |  |\n| --- | --- |\n| a | b |");
  // ...and a stray end tag from ending a hidden one early.
  eq("<b><div hidden>LEAK</b>LEAK</div>shown", "shown");
  eq("<div hidden>LEAK</span></p></li></td>LEAK</div>shown", "shown");
});

test("an unclosed <svg> ends where HTML begins", () => {
  eq("<svg><path><p>shown</p>", "shown");
  eq("<svg><foreignObject><p>LEAK</p></foreignObject></svg>shown", "shown");
});

test("a hidden body fails closed", () => {
  assert.equal(inspectMarkdown(`<body style="display:none"><h1>Top</h1><p>${FILLER}</p></body>`).reason, "poor_conversion");
});

test("labels, buttons, headings and prose stay without exposing input values", () => {
  eq(
    `<form action="/LEAK"><h2>Ask</h2><label for="q">Your question</label><textarea id="q" placeholder="LEAK">LEAK</textarea><label for="f">
        Attach your policy or contract (PDF, DOC, or TXT \u2014 4&nbsp;MB max)
      </label> <input id="f" type="file" name="LEAK"><label>Plan <input value="LEAK"></label><label hidden>LEAK</label><label aria-hidden="true">LEAK</label>
      <select><optgroup label="LEAK"><option>LEAK<option>LEAK</optgroup></select><datalist><option>LEAK</datalist><button value="LEAK"><span>Ask now</span></button>
      <p>No mailing list.</p></form><p>after</p>`,
    "## Ask\n\nYour question Attach your policy or contract (PDF, DOC, or TXT \u2014 4 MB max) Plan Ask now\n\nNo mailing list.\n\nafter",
  );
  for (const attrs of ["hidden", "inert", 'aria-hidden="true"', 'style="display:none"', 'style="visibility:hidden"']) {
    eq(`<form><label ${attrs}>LEAK</label><div ${attrs}><label>LEAK</label></div><p>shown</p></form>`, "shown");
  }
});

test("a label keeps its own text and never what was entered, chosen or suggested in its control", () => {
  const label =
    '<label>Email <input type="email" value="entered@secret.example" placeholder="you@example.com"><textarea>typed draft</textarea>' +
    "<select><option selected>Chosen option</option></select><span hidden>hidden hint</span></label>";
  for (const body of [`<form>${label}</form>`, label, `<table><tr><td>${label}</td><td>x</td></tr></table>`]) {
    const out = md(body);
    assert.match(out, /\bEmail\b/);
    assert.doesNotMatch(out, /entered|secret|you@|typed|draft|Chosen|option|hidden|hint/i, body);
  }
  eq(`<form>${label}</form>`, "Email");
});

test("a control between two texts keeps them apart", () => {
  eq('<form><label>First</label><input><label>Last</label><textarea></textarea><label>Plan<select><option>LEAK</select></label><label>Seats</label></form>', "First Last Plan Seats");
  eq("<label>Yes</label><label>No</label>", "Yes No");
  eq("<form>Name<input>Email<input>, optional<button>Save</button></form>", "Name Email, optional Save");
  eq('<p>un<input type="hidden" value="LEAK">split, un<input hidden>split</p>', "unsplit, unsplit");
  eq("<ol><li>a</li><input><li>b</li></ol>", "1. a\n2. b");
  eq('<a href="/x"><h3>Title</h3><button>Details</button></a>', "[Title Details](https://aster.example/x)");
});

test("visually hidden text and Declarative Shadow DOM are content", () => {
  assert.equal(
    doc('<h1><span class="sr-only">Who can sue you</span> <span aria-hidden="true">v. You</span></h1>', "", {}),
    `# Who can sue you\n\n${FILLER}\n`,
  );
  eq('<x-card><template shadowrootmode="open"><h2>Shadow</h2><p>shown</p></template></x-card>', "## Shadow\n\nshown");
  eq('<x-card><template shadowrootmode="CLOSED">shown</template></x-card><template shadowrootmode="">LEAK</template>', "shown");
  eq('<template><template shadowrootmode="open">LEAK</template></template>shown', "shown");
  // An end tag never closes past the template.
  eq('<div><template shadowrootmode="open">a</div>b</template>c</div>', "abc");
});

// ---------------------------------------------------------------------------
// Actions

const SEARCH = '<form action="/search"><label>Query <input name="q" required></label><select name="in"><option value="">All</option><option>unknown</option></select><button>Search</button></form>';

test("a form a reader can submit is listed after the page, and its prose stays in place", () => {
  assert.equal(
    doc(`<h1>Top</h1>${SEARCH}`, "", { url: URL_ }),
    `Source: ${URL_}

# Top

Query Search

${FILLER}

## Actions

### Search

- Endpoint: \`GET https://aster.example/search\`
- Query template: \`GET https://aster.example/search?q={q}&in={in}\`

| Parameter | Label | Type | Required | Default | Values |
| --- | --- | --- | --- | --- | --- |
| \`q\` | Query | text | yes |  |  |
| \`in\` |  | select | no | \`""\` | \`""\`: All, \`unknown\` |
`,
  );
});

test("Linden Vale's plan-fit form survives Markdown and stays smaller than compact HTML", () => {
  const compact = optimizeHtml(renderPlanFitForm());
  const url = "https://linden.example/plan-fit";
  const { markdown, reason, actions, rejectedActions } = inspectMarkdown(compact, { url });
  assert.equal(reason, "ok");
  assert.deepEqual([actions.length, actions[0].fields.length, rejectedActions], [1, 6, undefined]);
  assert.deepEqual(parseMarkdownActions(markdown), actions);
  assert.ok(new TextEncoder().encode(markdown).length < new TextEncoder().encode(compact).length);
  assert.equal(htmlToMarkdown(compact, { url }), markdown);
});

test("each omitted visible form points back to HTML without publishing an endpoint", () => {
  const form = (attrs, body = "<input name=q><button>Go</button>") => `<form ${attrs}>${body}</form>`;
  for (const [html, reason] of [
    [form('action="/x" method="post"'), "unsupported_method"],
    [form(""), "missing_action"],
    [form('action="/x"', "<input name=q><button type=button>Go</button>"), "missing_native_submit"],
    [form('action="/x"', '<input type=hidden name=csrf_token value=LEAK><button>Go</button>'), "sensitive_input"],
    [form('action="https://other.example/x"'), "cross_origin_action"],
    [form('action="/x" hidden'), "form_hidden"],
  ]) {
    const result = inspectMarkdown(page(`<h1>Top</h1>${html}<p>${FILLER}</p>`), { url: URL_ });
    if (reason === "form_hidden") {
      assert.equal(result.markdown, `Source: ${URL_}\n\n# Top\n\n${FILLER}\n`);
      assert.equal(result.omittedForms, undefined);
    } else {
      assert.equal(result.omittedForms, 1, reason);
      assert.ok(result.markdown.includes(`[original HTML page](${URL_})`), reason);
      assert.match(result.markdown, /Markdown omits form 1/);
      assert.doesNotMatch(result.markdown, /LEAK|\/x\b|other\.example|csrf_token|## Actions/);
    }
    assert.deepEqual([result.actions, result.rejectedActions.map(r => r.reason)], [undefined, [reason]]);
  }
});

test("actions change neither the stats nor the quality check, and count towards maxBytes", () => {
  const html = body => page(`<h1>Top</h1><p>${FILLER}</p>${body}`);
  const { stats } = inspectMarkdown(html(SEARCH), { url: URL_ });
  assert.deepEqual(stats, { visibleCharsBefore: 45, visibleCharsAfter: 45, headings: 1, links: 0, tables: 0, hasCanonical: false });
  assert.equal(inspectMarkdown(page(`<div inert>${FILLER}</div>${SEARCH}`), { url: URL_ }).reason, "poor_conversion");
  const input = html(SEARCH);
  assert.equal(inspectMarkdown(input, { url: `${URL_}${"x".repeat(100)}`, maxBytes: input.length }).reason, "output_too_large");
});

test("one notice names each unavailable form and leads to the source, without suggesting a submission", () => {
  const body = [
    SEARCH,
    '<form method="post" action="/secret"><h2>Review &amp; order</h2><input type="hidden" name="token" value="SECRET"><button>Buy</button></form>',
    '<form hidden method="post" aria-label="Hidden signup"><button>Subscribe</button></form>',
    '<form action="https://other.example/submit" aria-label="Choose [plan]"><button>Next</button></form>',
    '<form method="post" toolname="private_tool" action="/submit"><input type="submit" value="private_value"></form>',
  ].join("");
  const html = page(`<p>${FILLER}</p>${body}`, '<title>Plans</title><link rel="canonical" href="https://other.example/canonical">');
  const result = inspectMarkdown(html, { url: "https://aster.example/plans(1)#here" });
  assert.equal(result.omittedForms, 3);
  assert.equal(result.actions.length, 1);
  assert.deepEqual(parseMarkdownActions(result.markdown), result.actions);
  assert.ok(result.markdown.includes("Markdown omits form 1 (Review & order), form 2 (Choose \\[plan\\]), form 3."));
  assert.ok(result.markdown.includes("[original HTML page](https://aster.example/plans%281%29)"));
  assert.ok(result.markdown.indexOf("Markdown omits") < result.markdown.indexOf(FILLER));
  assert.doesNotMatch(result.markdown, /\/secret|\/submit|SECRET|Subscribe|Hidden signup|private_tool|private_value|token|POST/);
  const anonymous = inspectMarkdown(page(`<p>${FILLER}</p><form method="post"><button>Order</button></form>`));
  assert.match(anonymous.markdown, /omits form 1 \(Order\).*Open the original HTML page/);
  assert.doesNotMatch(anonymous.markdown, /https?:|undefined|null/);
});

test("forms that CSS hides never reach the Markdown, from the original or the compact page", () => {
  const visible = page(`<h1>Top</h1>${SEARCH}<p>${FILLER}</p>`);
  assert.match(htmlToMarkdown(visible, { url: URL_ }), /## Actions/);
  for (const [css, attrs, reason] of [
    [".hide{display:none}", 'class="hide"', "form_hidden"],
    ["", 'style="display: /* c */ none"', "form_hidden"],
    ["@media (max-width:600px){.hide{display:none}}", 'class="hide"', "form_visibility_unclear"],
    ["main .hide{visibility:hidden}", 'class="hide"', "form_visibility_unclear"],
  ]) {
    const original = page(`<style>${css}</style><h1>Top</h1>${SEARCH.replace("<form", `<form ${attrs}`)}<p>${FILLER}</p>`);
    for (const [html, options] of [[original, {}], [optimizeHtml(original), { originalHtml: original }]]) {
      const { markdown, actions, rejectedActions } = inspectMarkdown(html, { url: URL_, ...options });
      assert.doesNotMatch(markdown, /## Actions|\/search/, css);
      assert.deepEqual([actions, rejectedActions.map(r => r.reason)], [undefined, [reason]]);
      assert.equal(htmlToMarkdown(html, { url: URL_, ...options }), markdown);
    }
  }
});

test("the original page also says what else has a form's id", () => {
  const original = page(`<script id="f"></script><h1>Top</h1><p>${FILLER}</p><form id="f" action="/x"><input name="q"></form><button form="f">Go</button>`);
  const { actions, rejectedActions } = inspectMarkdown(optimizeHtml(original), { url: URL_, originalHtml: original });
  assert.deepEqual([actions, rejectedActions.map(r => r.reason)], [undefined, ["ambiguous_form_ownership"]]);
});

// ---------------------------------------------------------------------------
// Fail closed

test("fallback reasons of the tokenizer are passed on", () => {
  const cases = [
    [undefined, "empty_body"],
    [null, "empty_body"],
    [42, "empty_body"],
    ["", "empty_body"],
    [page(`<p>${FILLER}\u0000</p>`), "nul_byte"],
    [page(`<p>${FILLER}</p><script>`), "malformed_html"],
    [page(`<p>${FILLER}</p><!-- `), "malformed_html"],
    [`<!doctype html><body><p>${FILLER}</p><div`, "malformed_html"],
    [page(`<p>${FILLER}</p><template>`), "malformed_html"],
    [page('<div id="root"></div><script src="/app.js"></script>'), "html_shell"],
    [page("<p>Hi</p>"), "html_shell"],
    [page(`<template id="B:0"></template><p>${FILLER}</p><div hidden id="S:0">x</div><script>$RC("B:0","S:0")</script>`), "streamed_suspense"],
  ];
  for (const [html, reason] of cases) {
    const result = inspectMarkdown(html, { url: URL_ });
    assert.deepEqual([result.markdown, result.reason, result.robots], [null, reason, null], reason);
    assert.equal(result.stats.visibleCharsAfter, 0);
    assert.equal(htmlToMarkdown(html, { url: URL_ }), null);
  }
});

test("size limits: input, output, depth and tokens", () => {
  const html = page(`<h1>Top</h1><p>${FILLER}</p>`);
  assert.equal(inspectMarkdown(html, { maxBytes: 50 }).reason, "too_large");
  assert.equal(inspectMarkdown(html, { maxBytes: html.length }).reason, "ok");
  // Resolved links can make the output larger than the input.
  const links = page(`<p>${FILLER}</p>${"<a href=/x>y</a>".repeat(200)}`);
  assert.equal(inspectMarkdown(links, { url: `https://aster.example/${"d/".repeat(20)}`, maxBytes: links.length }).reason, "output_too_large");
  const quotes = page(`<p>${FILLER}</p>${"<blockquote>".repeat(100)}${"x<br>".repeat(500)}`);
  assert.equal(inspectMarkdown(quotes, { maxBytes: quotes.length }).reason, "output_too_large");
  // Bytes, not UTF-16 code units.
  const wide = page(`<h1>Top</h1><p>${"&mdash;".repeat(4000)}${FILLER}</p>`);
  assert.equal(inspectMarkdown(wide, { maxBytes: wide.length }).reason, "ok");

  const nested = n => page(`<p>${FILLER}</p>${"<div>".repeat(n)}x${"</div>".repeat(n)}`);
  assert.equal(inspectMarkdown(nested(120)).reason, "ok");
  assert.equal(inspectMarkdown(nested(200)).reason, "too_deep");
  assert.equal(inspectMarkdown(nested(50_000)).reason, "too_deep");
  assert.equal(inspectMarkdown(page(`<p>${FILLER}</p>${"<br>".repeat(200_001)}`)).reason, "too_many_tokens");
});

test("poor_conversion: too little of the page is left", () => {
  for (const body of [`<div aria-hidden="true">${FILLER}</div>`, `<div inert>${FILLER}</div><p>Hi</p>`, `<form><textarea>${FILLER}</textarea></form>`, `<svg><text>${FILLER}</text></svg>`]) {
    const result = inspectMarkdown(page(body), { url: URL_ });
    assert.deepEqual([result.markdown, result.reason], [null, "poor_conversion"], body);
  }
  const short = page('<p>Two words</p><p aria-hidden="true">Two words</p>');
  assert.equal(inspectMarkdown(short, { minTextLength: 12 }).reason, "poor_conversion");
  assert.equal(inspectMarkdown(short, { minTextLength: 8 }).reason, "ok");
});

test("link targets, provenance and the title do not count as converted text", () => {
  const body = `<p><a href="/${"long".repeat(20)}">Hi</a></p><p aria-hidden="true">${FILLER}</p>`;
  const result = inspectMarkdown(page(body, "<title>A title that is long enough by itself</title>"), { url: URL_ });
  assert.deepEqual([result.reason, result.stats.visibleCharsAfter], ["poor_conversion", 2]);
  // Text that merely looks like a link target does count.
  const literal = inspectMarkdown(page("<p>[a](https://aster.example/a/long/path/in/plain/text)</p>"));
  assert.equal(literal.stats.visibleCharsAfter, literal.stats.visibleCharsBefore);
});

test("link and image targets are not counted, and emphasis beside an emoji does not throw", () => {
  const target = "/".padEnd(200, "x");
  const { reason, stats } = inspectMarkdown(page(`<h1>Top</h1><p>${FILLER} <a href="${target}">Link</a> <img src="${target}" alt="Pic"></p>`), { url: URL_ });
  assert.deepEqual([reason, stats.visibleCharsBefore, stats.visibleCharsAfter], ["ok", 41, 41]);
  eq("<p><b>\u{1f600}</b>x <i>ok\u{1f600}</i> x</p>", "\u{1f600}x *ok\u{1f600}* x");
});

test("never throws", () => {
  const hostile = {
    get url() {
      throw new Error("no");
    },
  };
  assert.deepEqual([inspectMarkdown(page(`<p>${FILLER}</p>`), hostile).reason, htmlToMarkdown(page(`<p>${FILLER}</p>`), hostile)], ["conversion_error", null]);
  for (const body of ["</p></div></table></li></br>", "<table><table><table>", "<li><dt><td><tr>", "<a><a><a>", "</template>", "<select><option><p>", "<p \ud800=\udfff>\ud800<a href='/\ud800'>x</a>"]) {
    assert.equal(typeof htmlToMarkdown(page(`<p>${FILLER}</p>${body}`), { url: URL_ }), "string", body);
  }
});

test("hostile input near the size cap converts in linear time", () => {
  const started = performance.now();
  const fill = (s, n = 300_000) => s.repeat(Math.floor(n / s.length));
  for (const body of [
    fill("*a "), fill("_ "), fill("`` "), fill("]("), fill("&#"), fill("[a]: <br>"), `<b>x${fill("<br>")}</b>`, fill("<b>x</b>.<i>y</i>"), `<p>${"-".repeat(300_000)}x`,
    `<h2>${fill(" #")}x</h2>`, `a${" ".repeat(300_000)}b`, `<ul><li>a</li>${fill("<ul><li>x</ul>")}`, `<table>${fill("<tr><td rowspan=99999>x<td>y")}`, fill("<td>x"),
    `<pre>${fill("<div>x</div>")}</pre>`, `${fill('<sup><a href="#fn1">1</a></sup>')}<li id="fn1">note`, `<p style="${fill(";  ")}">x`,
  ]) {
    assert.notEqual(inspectMarkdown(page(`<p>${FILLER}</p>${body}`), { url: URL_ }).reason, "conversion_error", body.slice(0, 40));
  }
  assert.ok(performance.now() - started < 10_000);
});

test("gaps, rules, footnote boxes and nested inline elements take linear time, or stop at a limit", () => {
  const started = process.cpuUsage();
  const reason = body => inspectMarkdown(page(`<p>${FILLER}</p>${body}`), { url: URL_ }).reason;
  assert.equal(reason(`a${"<input>".repeat(140_000)}`), "ok");
  assert.equal(htmlToMarkdown(page(`${"<hr>".repeat(190_000)}<p>${FILLER}</p>`, "")), `${FILLER}\n`);
  const note = `<p><a role="doc-noteref" href="#n">1</a></p>${"<div class=footnotes>".repeat(120)}<p id=n role=doc-footnote>note</p>`;
  assert.notEqual(reason(`${note}<p>${"lorem ".repeat(160_000)}</p>`), "conversion_error");
  assert.equal(reason(`${"<span>".repeat(110)}${"<b>1</b>".repeat(60_000)}`), "too_deep");
  assert.equal(reason(`${"<sup>".repeat(110)}${"<b>1</b>".repeat(60_000)}<a href=/x>1</a>`), "too_deep");
  assert.equal(reason(`${"<span>".repeat(110)}${"<b>1</b>".repeat(1_000)}`), "ok");
  assert.ok(process.cpuUsage(started).user < 8_000_000);
});

// ---------------------------------------------------------------------------
// Markup that real site builders and component libraries send

test("a struck price stays struck and apart from the current one", () => {
  eq("<p><span>$24</span><s>$30</s><span>per user</span></p>", "$24 ~~$30~~ per user");
  eq("<p>Was<s>$29</s>, now $19</p>", "Was ~~$29~~, now $19");
  eq('<p><a href="/x"><del>$30</del><span>$20</span></a></p>', "[~~$30~~ $20](https://aster.example/x)");
  eq("<p>(<strike>$5</strike>)</p>", "(~~$5~~)");
  eq("<p><span>19</span><s>29</s></p>", "19 ~~29~~");
  eq("<p><del>$30</del><ins>$20</ins></p>", "~~$30~~ $20");
  eq("<p><s>30\u20ac</s>20\u20ac</p>", "~~30\u20ac~~ 20\u20ac");
});

test("a change inside a word or number stays in one piece", () => {
  eq("<p>un<del>der</del>stand</p>", "un~~der~~stand");
  eq("<p>$1<del>5</del><ins>9</ins>,000</p>", "$1~~5~~9,000");
  eq("<p>Up to 1<s>0</s>5 seats</p>", "Up to 1~~0~~5 seats");
  eq("<p><del>10</del><sup>6</sup></p>", "~~10~~^6");
  eq("<p><del>5%</del><sup>2</sup></p>", "~~5%~~^2");
});

test("button text also survives beside other labels and headings", () => {
  eq('<h3><button aria-expanded="false">Can I <b>cancel</b>?</button></h3><p>Yes.</p>', "### Can I **cancel**?\n\nYes.");
  eq('<dl><dt><button aria-controls="a"><span>Refunds?</span></button></dt><dd>30 days</dd></dl>', "- **Refunds?** 30 days");
  eq("<h3>Plans <button>From $15</button></h3>", "### Plans From $15");
  eq('<p>Menu: <button aria-expanded="false">Trial</button> none</p>', "Menu: Trial none");
  eq('<h3>Filters <button aria-expanded="false" aria-controls="f">Show</button></h3>', "### Filters Show");
  eq('<h3><button aria-expanded="false">Show</button><span>Filters</span></h3>', "### Show Filters");
  eq('<dl><dt>Size<button aria-controls="a">Details</button>in cm</dt><dd>12</dd></dl>', "- **Size Details in cm:** 12");
  eq('<h3>01 <button aria-expanded="false">Can I cancel?</button></h3>', "### 01 Can I cancel?"); // a number is no title
  eq('<h3><button aria-expanded="true" hidden>LEAK</button></h3><p>x</p>', "x");
});

test("visible buttons carry prices, codes, add-on names and table labels", () => {
  eq('<button type="button" name="hidden_key" value="LEAK" onclick="LEAK()"><b>$39</b>/month</button> per team', "**$39**/month per team");
  eq('<p>Card<button><code>0000 0000 0000 0001</code></button>declined</p>', "Card `0000 0000 0000 0001` declined");
  eq('<button>Archive<span hidden>LEAK</span></button>+$9', "Archive +$9");
  eq('<table><tr><th>Feature<th>Limit<tr><td><button>Packages</button><td>2 GB</table>', "| Feature | Limit |\n| --- | --- |\n| Packages | 2 GB |");
  for (const attrs of ["hidden", "inert", 'aria-hidden="true"', 'style="display:none"', 'style="visibility:hidden"']) {
    eq(`<button ${attrs}>$987?</button><button>Apply</button>`, "Apply");
  }
});

test("a short, lost price, number or question still vetoes Markdown on a long page", () => {
  // Footnote references are normally replaced by the note number.
  const input = label => page(`<p>${FILLER.repeat(200)}</p><a role="doc-noteref" href="#n"><button>${label}</button></a><p role="doc-footnote" id="n">Conditions</p>`);
  for (const label of ["$45", "9 kg", "Can I cancel?", "有効ですか？", "متاح؟"]) {
    const result = inspectMarkdown(input(label), { url: URL_ });
    assert.equal(result.reason, "poor_conversion", label);
    assert.equal(result.markdown, null);
    assert.ok(result.stats.visibleCharsAfter > result.stats.visibleCharsBefore * 0.99);
  }
  assert.equal(inspectMarkdown(input("Details"), { url: URL_ }).reason, "ok");
  const repeated = input("$45").replace("<p>", '<p>Another plan also costs $45. <a href="/$45">Details</a> ');
  assert.equal(inspectMarkdown(repeated, { url: URL_ }).reason, "poor_conversion");
  const nested = page(`<p>${FILLER}</p><button>Plan <button>Save $45</button></button>`);
  assert.equal(inspectMarkdown(nested, { url: URL_ }).reason, "poor_conversion");
});

test("an <svg> that names itself fills a table cell only when the cell would be empty", () => {
  const cell = (html, attrs = "") => md(`<table><tr><th>a<th>b<tr><td>x<td${attrs}>${html}</table>`).split("\n").at(-1);
  assert.equal(cell('<svg aria-label="Not included"></svg>'), "| x | Not included |");
  assert.equal(cell("<span><svg><title>Included</title><path/></svg></span>"), "| x | Included |");
  for (const html of [
    '<svg aria-label="LEAK" aria-hidden="true"></svg>', '<svg aria-label="LEAK" role="presentation"></svg>', '<svg aria-label="LEAK" hidden></svg>',
    '<span hidden><svg aria-label="LEAK"></svg></span>', '<output><svg aria-label="LEAK"></svg></output>', "<svg><path/></svg>",
  ]) assert.equal(cell(html), "| x |  |", html);
  assert.equal(cell('<svg aria-label="LEAK"></svg>', " aria-live=polite"), "| x |  |");
  assert.equal(cell('10 <svg aria-label="LEAK"></svg>'), "| x | 10 |");
  eq('<p>Fast <svg aria-label="LEAK"></svg></p>', "Fast");
  // CSS shows one of the two, and nothing says which.
  assert.equal(cell('<svg aria-label="Included"></svg><svg aria-label="Not included"></svg>'), "| x |  |");
});

test("a leading SVG can carry the only exclusion or warning on a page", () => {
  const item = '<ul><li><svg aria-label="Not included"><path/></svg>SCIM provisioning</li></ul>';
  const warning = '<div data-callout-type="warning"><div><svg aria-label="Warning"/></div><p>Amounts are in cents.</p></div>';
  const original = page(`<h1>Top</h1>${item}${warning}<p>${FILLER}</p><script>setup()</script>`);
  const compact = optimizeHtml(original);
  assert.notEqual(compact, original);
  assert.match(compact, /aria-label="Not included"/);
  assert.match(compact, /aria-label="Warning"/);
  for (const html of [original, compact]) {
    const { markdown, stats } = inspectMarkdown(html);
    assert.equal(markdown, `# Top\n\n- Not included SCIM provisioning\n\nWarning\n\nAmounts are in cents.\n\n${FILLER}\n`);
    assert.equal(stats.visibleCharsBefore, stats.visibleCharsAfter);
  }
  eq("<ul><li><span><svg><title>Exclu</title></svg></span>Support</li></ul>", "- Exclu Support");
  eq('<ul><li><svg aria-label="&lt;img&gt;"/>Sync</li></ul>', "- \\<img> Sync");
});

test("leading qualifiers respect hidden, repeated and conflicting labels", () => {
  const item = icon => `<ul><li>${icon}Sync</li></ul>`;
  for (const attrs of [
    "hidden", "inert", 'aria-hidden="true"', 'style="display:none"', 'aria-live="polite"',
    'role="presentation"', 'role="none"', 'aria-labelledby="elsewhere"',
  ]) eq(item(`<svg aria-label="LEAK" ${attrs}/>`), "- Sync");
  eq(item('<span hidden><svg aria-label="LEAK"/></span>'), "- Sync");
  eq(item('<span role="status"><svg aria-label="LEAK"/></span>'), "- Sync");
  eq('<div data-callout-type="warning"><svg/><p>Read this.</p></div>', "Read this.");
  eq('<div data-callout-type="warning"><svg aria-label="Warning"/><strong>Warning:</strong> Read this.</div>', "**Warning:** Read this.");
  eq('<ul><li>Sync<svg aria-label="LEAK"/></li></ul>', "- Sync");
  eq('<ul><li><svg aria-label="No"/>Notifications</li></ul>', "- No Notifications");
  eq(item('<svg aria-label="Excluded"/><svg aria-label="Excluded"/>'), "- Excluded Sync");
  eq('<ul><li><span><svg aria-label="Not included"/>Flood damage</span></li></ul>', "- Not included Flood damage");
  eq('<ul><li><div><svg aria-label="Not included"/><span>Flood damage</span></div></li></ul>', "- Not included Flood damage");
  const both = '<svg aria-label="Included"/><svg aria-label="Not included"/>';
  for (const icons of [both, `<span>${both}</span>`, both.replaceAll("<svg ", '<svg role="img" ')]) {
    assert.equal(inspectMarkdown(page(`${item(icons)}<p>${FILLER}</p>`)).reason, "poor_conversion");
  }
});

test("the link sign of a heading is left out, any other link to the page stays", () => {
  eq('<h2 id="a">A<a href="#a" aria-label="Direct link to A">\u200b</a></h2>', "## A");
  eq('<section id="s"><h2>S<a class="anchor" href="#s">\u00b6</a></h2></section>', "## S");
  eq('<h2 id="b"><a href="#b">B</a></h2>', "## [B](https://aster.example/pricing/#b)");
  eq('<a href="#z" aria-label="Jump to plans"><svg></svg></a>', "[Jump to plans](https://aster.example/pricing/#z)");
  eq('<div id="f"><a href="#f"><img src="/i.png" alt="Chart"></a></div>', "[![Chart](https://aster.example/i.png)](https://aster.example/pricing/#f)");
});

test("link signs below an element with a long id take linear time", () => {
  const cost = n => {
    const html = page(`<div id="${"&amp;".repeat(n * 5)}"><p>${FILLER}</p>${'<a href="#x"></a>'.repeat(n)}</div>`);
    let least = Infinity;
    for (let run = 0; run < 3; run++) {
      const before = process.cpuUsage();
      assert.equal(inspectMarkdown(html, { url: URL_ }).reason, "ok");
      const { user, system } = process.cpuUsage(before);
      least = Math.min(least, user + system);
    }
    return least;
  };
  cost(500); // warm up
  // Eight times the input: some 8 times the work, or 64 times when every link reads the id again.
  assert.ok(cost(8_000) < 30 * cost(1_000));
});

test("a digit raised after a price is a note only when the page writes that note out", () => {
  const note = "<p><sup>1</sup> Billed yearly</p>";
  eq(`<p>$49<sup>1</sup></p>${note}`, "$49[1]\n\n1 Billed yearly");
  eq("<p>$49<sup>2</sup></p><div><small><sup>1</sup>Net<br><sup>2</sup>Per seat</small></div>", "$49[2]\n\n1 Net\n2 Per seat");
  for (const body of [
    "<p>$49<sup>1</sup></p>", `<p>$23<sup>99</sup></p>${note}`, `<p>$49<sup>2</sup></p>${note}`, // no such note
    "<p>$49<sup>2</sup></p><p><sup>2</sup> Billed yearly</p>", // the notes do not start at 1
    `<p>$49<sup>1</sup></p><p>See <sup>1</sup> above</p>`, `<p>$49<sup>1</sup></p><p><sup>1</sup></p>`, // not a note
    `<p>$49<sup>1</sup></p><div hidden>${note}</div>`,
    `<div><div>$49</div><sup>1</sup><span>/mo</span></div><p>$49<sup>1</sup></p>`, // a price of its own
    `<div><div>$49</div><sup>1</sup> per month</div><p>$49<sup>1</sup></p>`,
    `<p>$10<sup>2</sup></p>${note}<p><sup>2</sup> Net</p>`, `<p>$3m<sup>2</sup></p>${note}<p><sup>2</sup> Net</p>`, // maybe a power
  ]) assert.equal(inspectMarkdown(page(`<h1>Top</h1>${body}<p>${FILLER}</p>`), { url: URL_ }).reason, "ambiguous_price_superscript", body);
});

test("a raised digit that has a note still is none in a power, a fraction, a longer number or a fuel price", () => {
  const notes = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => `<p><sup>${n}</sup> Note</p>`).join("");
  const first = price => {
    const { markdown, reason } = inspectMarkdown(page(`<h1>Top</h1><p>${price}</p>${notes}<p>${FILLER}</p>`), { url: URL_ });
    return markdown?.split("\n")[4] ?? reason;
  };
  for (const price of [
    "$2<sup>1</sup>/<sub>2</sub>", "$2<sup>1</sup>\u2044<sub>2</sub>", "$2<sup>1</sup> / 2", "$12/meter<sup>2</sup>", "$3/foot<sup>2</sup>", "$3/foot<sup>3</sup>",
    "$49<sup>1</sup><sup>5</sup>", "$49<sup>1</sup> <sup>2</sup>", "$49<sup>1</sup>, <sup>2</sup>", "$49<sup>1</sup>5", "$49<sup>1</sup><span>5</span>", "$49<sup>1</sup>.50",
    "$3.45<sup>9</sup>", "$3.45<sup>9</sup>/gal",
  ]) assert.equal(first(price), "ambiguous_price_superscript", price);
  assert.equal(first("$49<sup>1</sup>/mo"), "$49[1]/mo");
  assert.equal(first("$49/mo<sup>2</sup>, billed yearly"), "$49/mo[2], billed yearly");
  assert.equal(first("$49/user/month<sup>3</sup>"), "$49/user/month[3]");
  assert.equal(first("$49<sup>1</sup> or $9<sup>4</sup> 5 seats"), "$49[1] or $9[4] 5 seats");
});

test("a table of code beside its line numbers is a code block without the numbers", () => {
  eq("<table><tr><td><pre>1\n2</pre></td><td><pre><code>if (a) {\n  b()</code></pre></td></tr></table>", "```\nif (a) {\n  b()\n```");
  eq("<table><tr><td><pre>a</pre></td><td><pre>b</pre></td></tr></table>", "|  |  |\n| --- | --- |\n| `a` | `b` |");
  eq("<table><tr><td>Example</td><td><pre>a\nb</pre></td></tr></table>", "|  |  |\n| --- | --- |\n| Example | `a b` |");
  const pair = (a, b, attrs = "") => md(`<table><tr><td${attrs}><pre>${a}</pre></td><td><pre>${b}</pre></td></tr></table>`);
  assert.equal(pair("7\n8", "a\nb\n", " class=lntd"), "```\na\nb\n```");
  // Numbers that may be data stay.
  assert.equal(pair("x = 6\nx * 7", "42"), "```\nx = 6\nx * 7\n```\n\n```\n42\n```");
  assert.equal(pair("for n in 1, 2, 3:\n  print(n)", "1\n2\n3"), "```\nfor n in 1, 2, 3:\n  print(n)\n```\n\n```\n1\n2\n3\n```");
  assert.equal(pair("a\nb\nc", "1\n2\n3"), "```\na\nb\nc\n```\n\n```\n1\n2\n3\n```");
  for (const numbers of ["42", "1\n2\n3", "1\n3", "7\n8"]) assert.equal(pair(numbers, "a\nb"), `\`\`\`\n${numbers}\n\`\`\`\n\n\`\`\`\na\nb\n\`\`\``);
});

// ---------------------------------------------------------------------------
// A whole page

test("a representative page", () => {
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Cyber vs tech E&amp;O | Aster</title>
<link rel="canonical" href="https://aster.example/pricing/"><meta name="robots" content="index, follow">
<script type="application/ld+json">{"@context":"https://schema.org"}</script><style>.x{display:none}</style></head>
<body> <a class="skip-link" href="#main">Skip to content</a> <header><a href="/"><span><svg aria-hidden="true"><text>v.</text></svg></span>Aster</a>
<nav> <a href="/coverage/"> Coverage </a><a href="/guides/"> Guides </a> </nav></header>
<main id="main"><h1>Cyber vs tech E&amp;O</h1><p>By <a href="/team/"> Team </a> <time datetime="2026-07-19">July 19, 2026</time></p>
<p><strong>Tech E&#x26;O answers for your
work.</strong> A client says it failed.</p>
<table><thead><tr><th></th><th>Tech E&#x26;O</th></tr></thead><tbody><tr><td>Trigger</td><td>Your product</td></tr></tbody></table>
<div id="ask-thanks" hidden>Thanks!</div><hr><ol><li><a href="https://naic.example/x">NAIC</a><span> — framing</span></li></ol>
<ul><li><a href="https://sister.example/q">Do I need it?</a><span>on sister.example</span></li></ul></main>
<footer><p>Published by <a href="https://aster.example">Aster, Inc.</a></p></footer></body></html>`;
  assert.equal(
    htmlToMarkdown(optimizeHtml(html), { url: URL_ }),
    `Canonical: https://aster.example/pricing/

[Skip to content](https://aster.example/pricing/#main)

[Aster](https://aster.example/)

[Coverage](https://aster.example/coverage/) [Guides](https://aster.example/guides/)

# Cyber vs tech E&O

By [Team](https://aster.example/team/) July 19, 2026

**Tech E&O answers for your work.** A client says it failed.

|  | Tech E&O |
| --- | --- |
| Trigger | Your product |

---

1. [NAIC](https://naic.example/x) — framing

- [Do I need it?](https://sister.example/q) on sister.example

Published by [Aster, Inc.](https://aster.example)
`,
  );
});
