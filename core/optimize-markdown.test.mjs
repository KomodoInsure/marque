// The opt-in `markdown`, `markdownByAccept`, `onProcessingStart` and `onTimings` options of optimize().
// Behaviour without them is covered by optimize.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { htmlToMarkdown, optimize, optimizeHtml } from "./index.mjs";
import { parseMarkdownActions } from "./actions.mjs";
import { renderPlanFitForm } from "../examples/agent-discovery/pages.mjs";
import { formatCanonicalLink, hasCanonicalLinkHeader, mergeRobotsTag } from "./optimize.mjs";

const URL_ = "https://aster.example/pricing";
const PATHS = ["/pricing"];
const MARKDOWN = "text/markdown";
const FACTS = `<main><h1>Pricing €</h1><table><tr><th>Plan</th><th>Price</th></tr><tr><td>Starter</td><td>19 € per seat</td></tr></table>
<p>Only the Team plan supports <a href="/guides/migration">custom fields</a>.</p></main>`;
const html = (head = "", body = FACTS) =>
  `<!doctype html><html lang="en"><head><title>Pricing</title>${head}</head><body class="page">${body}</body></html>`;
// Something to strip, so that compact HTML differs from the original.
const HEAVY = '<link rel="stylesheet" href="/a.css"><style>h1 { color: navy }</style><script src="/app.js"></script>';
const PAGE = html(HEAVY);
const CLEAN = html();
// Many short relative links, which grow when they are resolved.
const LINKS = `<main><p>Every page of the Aster documentation is listed below.</p>${"<a href=/x>y</a> ".repeat(60)}</main>`;

const utf8Bytes = s => new TextEncoder().encode(s).byteLength;

function request({ agent = "ChatGPT-User/1.0", accept = MARKDOWN, path = "/pricing", method = "GET", input = {} } = {}) {
  const headers = new Headers({ "User-Agent": agent, ...input });
  if (accept !== null) headers.set("Accept", accept);
  return new Request("https://aster.example" + path, { method, headers });
}

function page(body = PAGE, output = {}, status = 200) {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "public, max-age=60",
    Vary: "Accept-Encoding",
  });
  for (const [name, value] of Object.entries(output)) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  return new Response(body, { status, statusText: "Fine", headers });
}

/** Run optimize() with `markdown: true` and a recorder; exactly one snapshot. */
async function decide(req, res, options = {}) {
  const decisions = [];
  const result = await optimize(req, res, PATHS, { markdown: true, ...options, onDecision: d => decisions.push(d) });
  assert.equal(decisions.length, 1, "onDecision is called exactly once");
  return { result, decision: decisions[0] };
}

async function assertUntouched(req, res, expected, label) {
  const { result, decision } = await decide(req, res);
  assert.equal(result, res, `${label}: the original Response object`);
  assert.deepEqual(decision, { ...expected, format: null }, label);
}

async function assertCompact(req, res, original, label = "") {
  const type = res.headers.get("content-type");
  const { result, decision } = await decide(req, res);
  assert.notEqual(result, res, label);
  const out = await result.text();
  assert.equal(out, optimizeHtml(original), label);
  assert.equal(result.headers.get("content-type"), type, label);
  assert.equal(result.headers.get("cache-control"), "private, no-store", label);
  assert.equal(result.headers.get("vary"), "Accept-Encoding, Accept, User-Agent", label);
  assert.deepEqual(decision, {
    outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(original), bytesAfter: utf8Bytes(out), format: "html",
  }, label);
}

test("without markdown: true, Accept is ignored and the snapshot keeps four keys", async () => {
  for (const options of [{}, { markdown: undefined }, { markdown: false }, { markdown: "true" }, { markdown: 1 }, { markdown: {} }]) {
    const label = JSON.stringify(options);
    const decisions = [];
    const result = await optimize(request(), page(), PATHS, { ...options, onDecision: d => decisions.push(d) });
    const out = await result.text();
    assert.equal(out, optimizeHtml(PAGE), label);
    assert.equal(result.headers.get("content-type"), "text/html; charset=utf-8", label);
    assert.equal(result.headers.get("vary"), "Accept-Encoding, User-Agent", label);
    assert.deepEqual(decisions, [
      { outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(PAGE), bytesAfter: utf8Bytes(out) },
    ], label);

    const clean = page(CLEAN);
    assert.equal(await optimize(request(), clean, PATHS, { ...options, onDecision: d => decisions.push(d) }), clean, label);
    assert.deepEqual(Object.keys(decisions[1]), ["outcome", "reason", "bytesBefore", "bytesAfter"], label);
  }
  const plain = await optimize(request(), page(), PATHS);
  assert.equal(plain.headers.get("content-type"), "text/html; charset=utf-8");
});

test("eligible readers that prefer Markdown get it, with exact byte counts", async () => {
  for (const agent of ["ChatGPT-User/1.0", "Claude-User", "Mozilla/5.0 (compatible; Perplexity-User/1.0)"]) {
    const res = page();
    const { result, decision } = await decide(request({ agent }), res);
    assert.notEqual(result, res, agent);
    assert.equal(result.status, 200);
    assert.equal(result.statusText, "Fine");
    assert.equal(result.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.equal(result.headers.get("vary"), "Accept-Encoding, Accept, User-Agent");
    assert.equal(result.headers.get("x-robots-tag"), null);
    const wire = new Uint8Array(await result.arrayBuffer());
    const out = new TextDecoder().decode(wire);
    assert.equal(out, htmlToMarkdown(optimizeHtml(PAGE), { url: URL_ }));
    assert.ok(out.includes("# Pricing €") && out.includes("19 € per seat"), out);
    assert.ok(out.includes("(https://aster.example/guides/migration)"), "links resolve against the request URL");
    assert.ok(wire.byteLength > out.length, "bytes, not code units");
    assert.deepEqual(Object.keys(decision), ["outcome", "reason", "bytesBefore", "bytesAfter", "format"]);
    assert.deepEqual(decision, {
      outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(PAGE), bytesAfter: wire.byteLength, format: "markdown",
    });
  }
});

test("a Markdown response drops stale headers and keeps the rest", async () => {
  const stale = {
    "Content-Length": String(utf8Bytes(PAGE)), "Content-Encoding": "gzip", ETag: '"v1"',
    "Last-Modified": "Wed, 01 Jul 2026 00:00:00 GMT", "Accept-Ranges": "bytes", "Content-MD5": "x", Digest: "x",
    "Content-Digest": "x", "Repr-Digest": "x", "CDN-Cache-Control": "max-age=60", "Cloudflare-CDN-Cache-Control": "max-age=60",
    "Vercel-CDN-Cache-Control": "max-age=60", "Surrogate-Control": "max-age=60", "Edge-Control": "max-age=60",
    Expires: "Wed, 01 Jul 2026 00:00:00 GMT", Age: "5", "CF-Cache-Status": "HIT", Pragma: "x",
  };
  const kept = { Link: '<https://aster.example/pricing>; rel="canonical"', "Content-Language": "en", "X-Robots-Tag": "NoArchive, max-snippet:5" };
  const { result, decision } = await decide(request(), page(PAGE, { ...stale, ...kept }));
  assert.equal(decision.format, "markdown");
  for (const name of Object.keys(stale)) assert.equal(result.headers.get(name), null, name);
  for (const [name, value] of Object.entries(kept)) assert.equal(result.headers.get(name), value, name);
});

test("a page with nothing to strip is still served as smaller Markdown", async () => {
  assert.equal(optimizeHtml(CLEAN), CLEAN);
  const { result, decision } = await decide(request(), page(CLEAN));
  const out = await result.text();
  assert.equal(out, htmlToMarkdown(CLEAN, { url: URL_ }));
  assert.deepEqual(decision, {
    outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(CLEAN), bytesAfter: utf8Bytes(out), format: "markdown",
  });

  // The same page without a Markdown preference is left alone.
  const res = page(CLEAN);
  await assertUntouched(request({ accept: "text/html" }), res,
    { outcome: "unchanged", reason: "no_change", bytesBefore: utf8Bytes(CLEAN), bytesAfter: utf8Bytes(CLEAN) }, "clean");
  assert.equal(res.bodyUsed, false);
  assert.equal(await res.text(), CLEAN);
});

test("Accept values that do not prefer Markdown get compact HTML that varies on Accept", async () => {
  for (const accept of [
    "text/html", "*/*", "text/*", "text/markdown, text/html", "text/markdown;q=0.5, text/html;q=0.9", "text/markdown;q=0",
    "text/markdown;q=2", 'text/markdown, "', "markdown", "", null,
  ]) await assertCompact(request({ accept }), page(), PAGE, String(accept));
  // Accept is negotiated by q, not by order.
  for (const accept of ["text/html;q=0.9, text/markdown", "text/markdown, */*;q=0.1"]) {
    assert.equal((await decide(request({ accept }), page())).decision.format, "markdown", accept);
  }
});

test("Markdown that is not the smallest version falls back to HTML", async () => {
  // Larger than the compact HTML, though smaller than the original.
  const styled = html(`<style>${"h1 { color: navy } ".repeat(400)}</style>`, LINKS);
  const size = utf8Bytes(htmlToMarkdown(optimizeHtml(styled), { url: URL_ }));
  assert.ok(size > utf8Bytes(optimizeHtml(styled)) && size < utf8Bytes(styled));
  await assertCompact(request(), page(styled), styled);

  // Larger than an original with nothing to strip.
  const clean = html("", LINKS);
  assert.equal(optimizeHtml(clean), clean);
  assert.ok(utf8Bytes(htmlToMarkdown(clean, { url: URL_ })) > utf8Bytes(clean));
  const res = page(clean);
  await assertUntouched(request(), res,
    { outcome: "unchanged", reason: "no_change", bytesBefore: utf8Bytes(clean), bytesAfter: utf8Bytes(clean) }, "clean");
  assert.equal(await res.text(), clean);
});

test("a page that cannot be converted falls back to HTML", async () => {
  const hidden = '<div aria-hidden="true"><p>A paragraph that assistive technology never sees at all.</p></div>';
  assert.equal(htmlToMarkdown(html("", hidden), { url: URL_ }), null);
  const styled = html(HEAVY, hidden);
  await assertCompact(request(), page(styled), styled);
  const clean = html("", hidden);
  await assertUntouched(request(), page(clean),
    { outcome: "unchanged", reason: "no_change", bytesBefore: utf8Bytes(clean), bytesAfter: utf8Bytes(clean) }, "clean");
});

test("maxBytes and minTextLength apply to Markdown pages too", async () => {
  const size = utf8Bytes(PAGE);
  const small = page();
  assert.equal((await decide(request(), small, { maxBytes: size - 1 })).result, small);
  assert.equal((await decide(request(), page(), { maxBytes: size })).decision.format, "markdown");
  const { result, decision } = await decide(request(), page(html("", "<p>Hi there</p>")), { minTextLength: 5 });
  assert.equal(decision.format, "markdown");
  assert.ok((await result.text()).includes("Hi there"));
});

test("Vary gains Accept and User-Agent once each, on Markdown and compact HTML", async () => {
  for (const [vary, expected] of [
    [null, "Accept, User-Agent"],
    ["*", "*"],
    ["Accept", "Accept, User-Agent"],
    ["accept, USER-AGENT", "accept, USER-AGENT"],
    ["Accept-Encoding", "Accept-Encoding, Accept, User-Agent"],
    ["Accept-Encoding, User-Agent", "Accept-Encoding, User-Agent, Accept"],
  ]) {
    for (const [accept, format] of [[MARKDOWN, "markdown"], ["text/html", "html"]]) {
      const { result, decision } = await decide(request({ accept }), page(PAGE, { Vary: vary }));
      assert.equal(decision.format, format);
      assert.equal(result.headers.get("vary"), expected, `${vary} (${format})`);
    }
  }
});

test("restrictive robots meta directives move to X-Robots-Tag on Markdown only", async () => {
  const robots = async (content, existing, accept = MARKDOWN) => {
    const body = html(`${HEAVY}<meta name="robots" content="${content}">`);
    const { result, decision } = await decide(request({ accept }), page(body, { "X-Robots-Tag": existing }));
    assert.equal(decision.format, accept === MARKDOWN ? "markdown" : "html");
    return result.headers.get("x-robots-tag");
  };
  assert.equal(await robots("noindex, follow", null), "noindex, follow");
  assert.equal(await robots("noindex, follow", "noarchive"), "noarchive, noindex, follow");
  assert.equal(await robots("noindex, nofollow", "NoIndex"), "NoIndex, nofollow");
  assert.equal(await robots("noindex", "noindex, noarchive"), "noindex, noarchive");
  assert.equal(await robots("index, follow", null), null);
  assert.equal(await robots("index, follow", "noarchive"), "noarchive");
  // Compact HTML keeps its own <meta>, so its header is left alone.
  assert.equal(await robots("noindex", null, "text/html"), null);
  assert.equal(await robots("noindex", "noarchive", "text/html"), "noarchive");
});

/** Markdown (or, with another Accept, HTML) response headers for a page with this <head>. */
async function headersFor(head, output = {}, accept = MARKDOWN) {
  const { result, decision } = await decide(request({ accept }), page(html(HEAVY + head), output));
  assert.equal(decision.format, accept === MARKDOWN ? "markdown" : "html");
  return result.headers;
}
const robotsMeta = content => `<meta name="robots" content="${content}">`;
const canonical = href => `<link rel="canonical" href="${href}">`;
const CANONICAL = "https://www.example.com/pricing";

test("page robots rules and the canonical URL reach a Markdown response with a crawler-specific X-Robots-Tag", async () => {
  const headers = await headersFor(canonical(CANONICAL) + robotsMeta("noindex, noai, max-snippet:0"), { "X-Robots-Tag": "googlebot: noarchive" });
  assert.equal(headers.get("x-robots-tag"), "noindex, noai, max-snippet:0, googlebot: noarchive");
  assert.equal(headers.get("link"), `<${CANONICAL}>; rel="canonical"`);
});

/** [the site's X-Robots-Tag, the page's robots meta, X-Robots-Tag on Markdown] */
const ROBOTS_CASES = [
  // The site's restriction and the page's permission.
  ["nofollow", "noindex, follow", "nofollow, noindex"],
  ["none", "noarchive, index, follow", "none, noarchive"],
  ["noindex", "index, nofollow", "noindex, nofollow"],
  ["noindex", "all, noarchive", "noindex, noarchive"],
  ["NOFOLLOW", "noindex, follow", "NOFOLLOW, noindex"],
  ["NoIndex", "INDEX, NOFOLLOW", "NoIndex, nofollow"],
  // The other way round.
  ["all", "nofollow", "nofollow"],
  ["ALL", "NOFOLLOW", "nofollow"],
  ["all", "NOINDEX", "noindex"],
  ["index, follow", "none", "none"],
  // Both in the page, or in the site's header.
  [null, "all, nofollow", "nofollow"],
  ["all, nofollow", "noarchive", "nofollow, noarchive"],
  // What does not contradict stays.
  [null, "noindex, follow", "noindex, follow"],
  ["follow", "noindex", "follow, noindex"],
  ["nosnippet, unavailable_after: 2030-01-01", "none, noai, max-snippet:0", "nosnippet, unavailable_after: 2030-01-01, none, noai, max-snippet:0"],
  // Rules for one crawler are kept as they are, and are nobody else's.
  ["nofollow, googlebot: follow", "noindex, follow", "nofollow, noindex, googlebot: follow"],
  ["googlebot: follow", "none", "none, googlebot: follow"],
  ["none, googlebot: index, follow, all", "noarchive, follow", "none, noarchive, googlebot: index, follow, all"],
  ["googlebot: nofollow", "noindex, follow", "noindex, follow, googlebot: nofollow"],
  ["googlebot: noindex", "index, noarchive", "index, noarchive, googlebot: noindex"],
  ["googlebot: noarchive, none", "all, noarchive", "all, noarchive, googlebot: noarchive, none"],
];

test("a Markdown response never both restricts and permits the same thing to all crawlers", async () => {
  for (const [existing, meta, expected] of ROBOTS_CASES) {
    const headers = await headersFor(robotsMeta(meta), { "X-Robots-Tag": existing });
    assert.equal(headers.get("x-robots-tag"), expected, `${existing} + ${meta}`);
  }
});

test("X-Robots-Tag merging drops contradicted general rules and never widens or narrows a crawler's", async () => {
  for (const [meta, existing, expected] of [
    ["noindex", "index, follow", "follow, noindex"],
    ["noindex", "all", "noindex"],
    ["nofollow", "index, follow", "index, nofollow"],
    ["none", "Index, Follow, noarchive", "noarchive, none"],
    ["noindex", "index, googlebot: index, follow", "noindex, googlebot: index, follow"],
    ["noindex", "googlebot: noindex", "noindex, googlebot: noindex"],
    ["noindex", "max-snippet:5, otherbot : nofollow", "max-snippet:5, noindex, otherbot : nofollow"],
    ["noindex, max-snippet:0", "Max-Snippet: 0", "Max-Snippet: 0, noindex"],
    ["index, follow", "googlebot: noarchive", "googlebot: noarchive"],
  ]) {
    assert.equal((await headersFor(robotsMeta(meta), { "X-Robots-Tag": existing })).get("x-robots-tag"), expected, `${meta} + ${existing}`);
  }
});

test("AI and valued robots rules are preserved on Markdown", async () => {
  for (const rule of ["noai", "noimageai", "max-snippet:0", "max-image-preview:none", "max-video-preview:0", "unavailable_after:2030-01-01"]) {
    const value = (await headersFor(robotsMeta(`noindex, ${rule}`))).get("x-robots-tag");
    assert.ok(value.replace(/:\s+/g, ":").split(", ").includes(rule), `${rule}: ${value}`);
  }
});

test("the canonical Link header is added once, and only to Markdown", async () => {
  const link = `<${CANONICAL}>; rel="canonical"`;
  const next = '<https://www.example.com/pricing?page=2>; rel="next"';
  const linkFor = async (head, existing = null, accept) => (await headersFor(head, { Link: existing }, accept)).get("link");
  assert.equal(await linkFor(canonical(CANONICAL)), link);
  assert.equal(await linkFor(canonical(CANONICAL), next), `${next}, ${link}`);
  // A canonical in a title or a target is not a relation.
  const decoy = '<https://a.example/?rel=canonical>; rel="next"; title="x, <y>; rel=canonical"';
  assert.equal(await linkFor(canonical(CANONICAL), decoy), `${decoy}, ${link}`);
  for (const existing of [
    '<https://other.example/>; rel="canonical"', "<https://other.example/>; rel=canonical",
    '<https://other.example/>; REL="canonical alternate"', `${next}, <https://other.example/>; title="a, b"; rel="Canonical"`,
  ]) assert.equal(await linkFor(canonical(CANONICAL), existing), existing);

  assert.equal(await linkFor(""), null);
  assert.equal(await linkFor(canonical("https://site.invalid/pricing")), null, ".invalid host");
  assert.equal(await linkFor(canonical(CANONICAL) + canonical("https://www.example.com/other")), null, "conflicting canonicals");
  assert.equal(await linkFor(canonical(CANONICAL) + canonical(CANONICAL)), link, "repeated canonical");

  assert.equal(await linkFor(canonical(CANONICAL), null, "text/html"), null, "compact HTML");
  assert.equal(await linkFor(canonical(CANONICAL), next, "text/html"), next, "compact HTML");
  const res = page(html(HEAVY + canonical(CANONICAL)));
  assert.equal((await decide(request({ agent: "Mozilla/5.0" }), res)).result, res);
  assert.equal(res.headers.get("link"), null, "bypass");
});

test("Markdown is always sent with nosniff; HTML and untouched responses keep the origin's value", async () => {
  for (const origin of [null, "nosniff", "none", "sniff, nosniff"]) {
    const output = { "X-Content-Type-Options": origin };
    const sent = async (req, body, format, options) => {
      const { result, decision } = await decide(req, page(body, output), options);
      assert.equal(decision.format ?? null, format);
      return result.headers.get("x-content-type-options");
    };
    const label = String(origin);
    assert.equal(await sent(request(), PAGE, "markdown"), "nosniff", label);
    assert.equal(await sent(request(), CLEAN, "markdown"), "nosniff", label);
    assert.equal(await sent(request({ accept: "text/html" }), PAGE, "html"), origin, label);
    assert.equal(await sent(request(), PAGE, null, { markdown: false }), origin, label); // compact HTML, option off
    assert.equal(await sent(request({ accept: "text/html" }), CLEAN, null), origin, label); // unchanged
    assert.equal(await sent(request({ agent: "Mozilla/5.0" }), PAGE, null), origin, label); // bypass
    assert.equal(await sent(request(), `${PAGE}<script>unclosed(`, null), origin, label); // fallback
  }
});

test("ineligible requests are never rewritten, whatever they accept", async () => {
  const cases = [
    ...["Mozilla/5.0 (Macintosh) Chrome/140.0", "OAI-SearchBot/1.0", "Claude-SearchBot/1.0", "PerplexityBot/1.0", "Googlebot/2.1"]
      .map(agent => [{ agent }, "not_reader"]),
    [{ path: "/pricing?plan=team" }, "query_string"],
    [{ path: "/account" }, "path_not_enrolled"],
    [{ method: "HEAD" }, "method_not_get"],
    [{ input: { Cookie: "session=1" } }, "unsafe_request_header"],
    [{ input: { "Cache-Control": "no-transform" } }, "request_no_transform"],
  ];
  for (const [input, reason] of cases) {
    const res = page();
    await assertUntouched(request(input), res, { outcome: "bypass", reason, bytesBefore: null, bytesAfter: null }, JSON.stringify(input));
    assert.equal(res.bodyUsed, false);
    assert.equal(await res.text(), PAGE);
  }
});

test("ineligible responses are never rewritten, whatever the request accepts", async () => {
  for (const [output, reason, status] of [
    [{ "Set-Cookie": "a=1" }, "response_set_cookie"],
    [{ "Cache-Control": "private" }, "cache_control_forbidden"],
    [{ "Cache-Control": "no-store" }, "cache_control_forbidden"],
    [{ "Cache-Control": "public, no-transform" }, "cache_control_forbidden"],
    [{ "Content-Type": "application/json" }, "not_html"],
    [{}, "status_not_200", 404],
  ]) {
    const res = page(PAGE, output, status);
    await assertUntouched(request(), res, { outcome: "bypass", reason, bytesBefore: null, bytesAfter: null }, reason);
    assert.equal(res.bodyUsed, false);
    assert.equal(await res.text(), PAGE);
  }
});

test("bodies that fail the HTML checks are never rewritten", async () => {
  const suspense = html("", '<main><h1>Pricing</h1><p>Compare plans and pick the right one.</p><template id="B:0"></template><p>Loading…</p></main>' +
    '<div hidden id="S:0"><p>Team: $49</p></div><script>$RC("B:0","S:0")</script>');
  for (const [body, reason] of [
    ['<div id="root"></div><script src="/bundle.js"></script>', "html_shell"],
    [suspense, "streamed_suspense"],
    [`${PAGE}<script>unclosed(`, "malformed_html"],
  ]) {
    const res = page(body);
    const size = utf8Bytes(body);
    await assertUntouched(request(), res, { outcome: "fallback", reason, bytesBefore: size, bytesAfter: size }, reason);
    assert.equal(res.bodyUsed, false);
    assert.equal(await res.text(), body);
  }
  const gzip = gzipSync(PAGE);
  const res = page(gzip);
  await assertUntouched(request(), res,
    { outcome: "fallback", reason: "binary_body", bytesBefore: gzip.byteLength, bytesAfter: null }, "binary");
  assert.equal(res.bodyUsed, false);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), new Uint8Array(gzip));
});

test("runtime errors return the original response unread", async () => {
  const expected = { outcome: "fallback", reason: "runtime_error", bytesBefore: null, bytesAfter: null };
  const decisions = [];
  const hostile = { onDecision: d => decisions.push(d), get markdown() { throw new Error("s3cr3t"); } };
  const res = page();
  assert.equal(await optimize(request(), res, PATHS, hostile), res);
  assert.equal(res.bodyUsed, false);
  assert.equal(await res.text(), PAGE);
  assert.deepEqual(decisions, [expected], "the option was never read, so there is no format");

  // A failure while the Markdown response is being built.
  const broken = page();
  Object.defineProperty(broken, "statusText", { get() { throw new Error("s3cr3t"); } });
  await assertUntouched(request(), broken, expected, "broken");
  assert.equal(broken.bodyUsed, false);
  assert.equal(await broken.text(), PAGE);
});

test("options.url replaces request.url in Markdown, and null or an invalid value never reveals it", async () => {
  const markdown = async options => {
    const { result, decision } = await decide(request(), page(), options);
    assert.equal(decision.format, "markdown");
    return result.text();
  };
  for (const options of [{}, { url: undefined }]) {
    const out = await markdown(options);
    assert.ok(out.includes(`Source: ${URL_}`));
    assert.ok(out.includes("(https://aster.example/guides/migration)"));
  }
  for (const url of ["https://public.example/pricing", new URL("https://public.example/pricing")]) {
    const out = await markdown({ url });
    assert.ok(out.includes("Source: https://public.example/pricing"));
    assert.ok(out.includes("(https://public.example/guides/migration)"));
    assert.ok(!out.includes("aster.example"));
  }
  for (const url of [null, "", "/pricing", "not a url", "ftp://public.example/", "https://user:s3cr3t@public.example/", 7, {}]) {
    const out = await markdown({ url });
    assert.ok(out.includes("(/guides/migration)"), `${url}: ${out}`);
    assert.doesNotMatch(out, /Source:|aster\.example|s3cr3t/, String(url));
  }
  // It has no effect on HTML, and never changes which requests are eligible.
  const { result } = await decide(request({ accept: "text/html" }), page(), { url: "https://public.example/other" });
  assert.equal(await result.text(), optimizeHtml(PAGE));
});

test("mergeRobotsTag, hasCanonicalLinkHeader and formatCanonicalLink", () => {
  for (const [existing, meta, expected] of [
    [null, [], null], [undefined, null, null], ["", [], null],
    ["googlebot: noarchive", [], "googlebot: noarchive"],
    [null, ["noindex", "noai"], "noindex, noai"],
    ["googlebot: noarchive", ["noindex", "noai", "max-snippet:0"], "noindex, noai, max-snippet:0, googlebot: noarchive"],
    ["index, follow", ["noindex"], "follow, noindex"],
    ["index, follow, all", ["none"], "none"],
    ["index, follow", ["nofollow"], "index, nofollow"],
    ["NoIndex, max-snippet : 0", ["noindex", "max-snippet:0"], "NoIndex, max-snippet : 0"],
    // Rules that contradict one another, given as they are.
    ["", ["all", "nofollow"], "nofollow"], ["", ["index", "noindex"], "noindex"], ["", ["follow", "nofollow"], "nofollow"],
    ["", ["none", "index", "follow", "all"], "none"], ["", [" All ", "NoFollow", "nofollow"], "NoFollow"],
    ["all, nofollow", ["noarchive"], "nofollow, noarchive"],
    ["googlebot: nofollow", ["all"], "all, googlebot: nofollow"],
    // Nothing from the page: the site's value, untouched.
    ["all, nofollow", [], "all, nofollow"], ["all, nofollow", null, "all, nofollow"], ["Index,NoIndex", ["", " "], "Index,NoIndex"],
  ]) assert.equal(mergeRobotsTag(existing, meta), expected, `${existing} + ${meta}`);
  for (const [existing, meta, expected] of ROBOTS_CASES) assert.equal(mergeRobotsTag(existing, meta.split(", ")).toLowerCase(), expected.toLowerCase(), `${existing} + ${meta}`);

  for (const [value, expected] of [
    [null, false], [undefined, false], ["", false], [7, false],
    ['<https://a.example/>; rel="canonical"', true],
    ["<https://a.example/>; Rel = Canonical", true],
    ['<https://a.example/>; rel="alternate canonical"', true],
    ['<https://a.example/a,b;c>; title="x; \\"y\\", z"; rel=canonical', true],
    ['<https://a.example/>; rel="next", <https://a.example/b>; rel="canonical"', true],
    ['<https://a.example/>; rel="next"; rel="canonical"', false],
    ['<https://a.example/>; rel="next"; title="rel=canonical"', false],
    ['<https://a.example/>; rel="noncanonical"', false],
    ["rel=canonical", false],
    // Unclosed: no entry can be read, or added, after it.
    ["<https://a.example/", true], ['<https://a.example/>; rel="next', true], ['<https://a.example/>; title="a\\"', true],
  ]) assert.equal(hasCanonicalLinkHeader(value), expected, String(value));
  const started = process.cpuUsage();
  for (const value of ["<".repeat(65_536), `"${'\\"'.repeat(32_768)}`]) assert.equal(hasCanonicalLinkHeader(value), true);
  assert.ok(process.cpuUsage(started).user < 400_000, "linear");

  for (const [value, expected] of [
    ["https://a.example/pricing", '<https://a.example/pricing>; rel="canonical"'],
    ["HTTP://A.example", '<http://a.example/>; rel="canonical"'],
    ['https://a.example/a b"<c>', '<https://a.example/a%20b%22%3Cc%3E>; rel="canonical"'],
    ["https://a.example/\r\nSet-Cookie:x", '<https://a.example/Set-Cookie:x>; rel="canonical"'],
    ["https://notinvalid.example/", '<https://notinvalid.example/>; rel="canonical"'],
    ["https://site.invalid/", null], ["https://invalid/", null], ["https://site.invalid./", null],
    ["https://user@a.example/", null], ["https://user:pw@a.example/", null],
    ["ftp://a.example/", null], ["javascript:alert(1)", null], ["/pricing", null], ["", null], [null, null],
  ]) assert.equal(formatCanonicalLink(value), expected, String(value));
});

// --- onProcessingStart -------------------------------------------------------

const SHELL = '<div id="root"></div><script src="/bundle.js"></script>';

function streamed(pull, headers = {}) {
  return page(new ReadableStream({ pull }), headers);
}

test("onProcessingStart fires once the whole body has arrived, not while it downloads", async () => {
  const bytes = new TextEncoder().encode(PAGE);
  const half = bytes.length >> 1;
  const log = [];
  let n = 0;
  const res = streamed(async controller => {
    if (n === 2) return controller.close();
    if (n === 1) await new Promise(resolve => setTimeout(resolve, 40));
    log.push(`chunk ${++n}`);
    controller.enqueue(n === 1 ? bytes.slice(0, half) : bytes.slice(half));
  });
  const args = [];
  const { decision } = await decide(request(), res, { onProcessingStart: (...a) => { args.push(a); log.push("start"); } });
  assert.equal(decision.format, "markdown");
  assert.deepEqual(log, ["chunk 1", "chunk 2", "start"]);
  assert.deepEqual(args, [[]]);
});

test("onProcessingStart fires once, before onDecision, for every body that is processed", async () => {
  for (const [req, body, expected] of [
    [request({ accept: "text/html" }), PAGE, "optimized"],
    [request(), PAGE, "optimized"],
    [request({ accept: "text/html" }), CLEAN, "no_change"],
    [request(), `${PAGE}<script>unclosed(`, "malformed_html"],
    [request(), SHELL, "html_shell"],
    [request(), new Uint8Array([0x3c, 0x70, 0x3e, 0xc3, 0x28]), "invalid_utf8"],
  ]) {
    for (const markdown of [true, false]) {
      const log = [];
      await optimize(req, page(body), PATHS, {
        markdown, onProcessingStart: () => log.push("start"), onDecision: d => log.push(d.reason),
      });
      assert.deepEqual(log, ["start", expected]);
    }
  }
});

test("onProcessingStart never fires when there is no complete body to process", async () => {
  const encoder = new TextEncoder();
  for (const [req, res, reason, options] of [
    [request({ agent: "Mozilla/5.0" }), page(), "not_reader"],
    [request({ path: "/pricing?a=1" }), page(), "query_string"],
    [request(), page(PAGE, { "Set-Cookie": "a=1" }), "response_set_cookie"],
    [request(), page(PAGE, {}, 404), "status_not_200"],
    [request(), streamed(controller => controller.enqueue(encoder.encode("<p>words</p>"))), "too_large", { maxBytes: 50 }],
    [request(), page(gzipSync(PAGE)), "binary_body"],
    [request(), streamed(controller => controller.error(new Error("boom"))), "stream_error"],
    [request(), page(""), "empty_body"],
  ]) {
    let calls = 0;
    const { result, decision } = await decide(req, res, { ...options, onProcessingStart: () => { calls++; } });
    assert.equal(decision.reason, reason);
    assert.equal(result, res, reason);
    assert.equal(calls, 0, reason);
  }
});

test("a failing or unusable onProcessingStart changes nothing and leaves no unhandled rejection", async () => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    const run = async (accept, options) => {
      const { result, decision } = await decide(request({ accept }), page(), options);
      return { decision, headers: [...result.headers], body: await result.text() };
    };
    let calls = 0;
    const failing = [
      () => { calls++; throw new Error("sync"); },
      async () => { calls++; throw new Error("async"); },
      () => { calls++; return { then() { throw new Error("then"); } }; },
      () => { calls++; return { get then() { throw new Error("getter"); } }; },
    ];
    for (const accept of [MARKDOWN, "text/html"]) {
      const want = await run(accept, {});
      for (const onProcessingStart of [...failing, () => {}, null, undefined, 1, "fn", {}, true]) {
        assert.deepEqual(await run(accept, { onProcessingStart }), want, String(onProcessingStart));
      }
    }
    assert.equal(calls, failing.length * 2);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a throwing onProcessingStart getter reports runtime_error and leaves the response unread", async () => {
  const decisions = [];
  const options = { onDecision: d => decisions.push(d), get onProcessingStart() { throw new Error("s3cr3t"); } };
  const res = page();
  assert.equal(await optimize(request(), res, PATHS, options), res);
  assert.equal(res.bodyUsed, false);
  assert.equal(await res.text(), PAGE);
  assert.deepEqual(decisions, [{ outcome: "fallback", reason: "runtime_error", bytesBefore: null, bytesAfter: null }]);
});

// --- onTimings ---------------------------------------------------------------

const TIMING_KEYS = ["compactUs", "cssUs", "actionsUs", "markdownUs"];
const UNTIMED = { compactUs: null, cssUs: null, actionsUs: null, markdownUs: null };
const NON_FUNCTIONS = [undefined, null, 1, "fn", {}, true];

/** Run work() while every access to globalThis.performance calls get(). */
async function withPerformance(get, work) {
  const own = Object.getOwnPropertyDescriptor(globalThis, "performance");
  Object.defineProperty(globalThis, "performance", { configurable: true, get });
  try {
    return await work();
  } finally {
    Object.defineProperty(globalThis, "performance", own);
  }
}

/** A clock whose nth reading is read(n). Like a browser's, its now() works only as a method. */
function fakeClock(read) {
  const clock = {
    reads: 0,
    now() {
      if (this !== clock) throw new TypeError("Illegal invocation");
      return read(++clock.reads);
    },
  };
  return clock;
}

/** Exactly one snapshot, and what else optimize() did, against a clock. By default each reading is twice the last. */
async function time(req, body, options = {}, read = n => 2 ** n) {
  const clock = fakeClock(read);
  const calls = [];
  let applied;
  const res = body instanceof Response ? body : page(body);
  const { result, decision } = await withPerformance(() => clock, () => decide(req, res, { ...options, onActions: a => { ({ applied } = a); }, onTimings: (...args) => calls.push(args) }));
  assert.equal(calls.length, 1, "onTimings is called exactly once");
  assert.equal(calls[0].length, 1);
  const [timings] = calls[0];
  assert.equal(Object.getPrototypeOf(timings), Object.prototype);
  assert.deepEqual(Object.keys(timings), TIMING_KEYS);
  for (const [key, value] of Object.entries(timings)) assert.ok(value === null || (Number.isSafeInteger(value) && value >= 1), key + ": " + value);
  return { timings, reads: clock.reads, result, res, decision, applied };
}

/**
 * The stage each span between two readings of the doubling clock was counted for, in order, or null for none.
 * Every span has its own power of two, so a stage's total says exactly which spans are in it.
 */
function spansOf({ timings, reads }) {
  const spans = Array.from({ length: Math.max(0, reads - 1) }, (_, k) => {
    const owners = TIMING_KEYS.filter(key => Math.floor(timings[key] / 1000 / 2 ** (k + 1)) % 2 === 1);
    assert.ok(owners.length <= 1, "span " + k + " is counted for " + owners);
    return owners[0]?.slice(0, -2) ?? null;
  });
  const counted = spans.reduce((sum, stage, k) => sum + (stage === null ? 0 : 1000 * 2 ** (k + 1)), 0);
  assert.equal(TIMING_KEYS.reduce((sum, key) => sum + timings[key], 0), counted, "the four times add up to the spans");
  return spans;
}

const CHECK = { path: "/pricing", title: "Check a plan", endpoint: "/api/check", fields: [{ name: "annual", label: "Annual", type: "checkbox" }] };
const LONG_CHECK = {
  ...CHECK, fields: [{ name: "plan", label: "Plan", type: "select", options: Array.from({ length: 50 }, (_, i) => ({ value: "plan-" + i, label: "A plan with a long name " + "x".repeat(60) })) }],
};
const DECLARED = { actions: [CHECK], url: URL_ };
const FILLER = "<p>Every plan includes support, exports and a full audit log for your team.</p>".repeat(4);
const SPACERS = "<div class='spacer-element-with-a-long-name'></div>".repeat(20);
const BULK = ".card{margin:0;padding:24px}".repeat(30); // leaves room for a declared action in compact HTML
const NATIVE_FORM = '<form action="/search"><input name="q"><button>Go</button></form>';
const formPage = (css = ".hide{display:none}", form = NATIVE_FORM) => html(HEAVY + "<style>" + BULK + css + "</style>", "<main><h1>Plans</h1>" + FILLER + form + "</main>" + SPACERS);
const FORM_PAGE = formPage();
const PLAIN_PAGE = formPage(undefined, "");
const byAccept = () => request({ agent: "curl/8.7.1" });
const forHtml = () => request({ accept: "text/html" });

test("onTimings splits the work into stages that never share time", async () => {
  // After the compact stage come the declared actions, then the conversion, with nothing timed in between.
  const start = ["compact", null];
  const native = ["actions", "css", "actions"];
  for (const [label, req, body, options, format, applied, spans] of [
    ["HTML", forHtml(), PAGE, {}, "html", 0, ["compact"]],
    ["HTML without the markdown option", request(), FORM_PAGE, { markdown: false }, undefined, 0, ["compact"]],
    ["HTML with a form, no declared actions", forHtml(), FORM_PAGE, {}, "html", 0, ["compact"]],
    ["unchanged HTML", forHtml(), CLEAN, {}, null, 0, ["compact"]],
    ["declared actions beside a form", forHtml(), FORM_PAGE, DECLARED, "html", 1, [...start, ...native]],
    ["declared actions without a form: reading the result back is no CSS stage", forHtml(), PLAIN_PAGE, DECLARED, "html", 1, [...start, "actions"]],
    ["declared actions for another path", forHtml(), FORM_PAGE, { ...DECLARED, actions: [{ ...CHECK, path: "/other" }] }, "html", 0, [...start, "actions"]],
    ["Markdown without forms or actions", request(), PLAIN_PAGE, {}, "markdown", 0, [...start, "markdown"]],
    ["Markdown with a form", request(), FORM_PAGE, {}, "markdown", 0, [...start, "markdown", ...native, "markdown"]],
    ["Markdown with a form for another client", byAccept(), FORM_PAGE, BY_ACCEPT, "markdown", 0, [...start, "markdown", ...native, "markdown"]],
    ["Markdown with declared actions, no form", request(), PLAIN_PAGE, DECLARED, "markdown", 1, [...start, "actions", null, "markdown", "actions", "markdown", "actions", "markdown"]],
    // For a reader the page's own forms are read for the compact HTML, and not again.
    ["Markdown with declared actions and a form", request(), FORM_PAGE, DECLARED, "markdown", 1, [...start, ...native, null, "markdown", "actions", "markdown", "actions", "markdown"]],
    ["the same for another client", byAccept(), FORM_PAGE, { ...BY_ACCEPT, ...DECLARED }, "markdown", 1,
      [...start, "actions", null, "markdown", "actions", "markdown", ...native, "markdown"]],
    ["a second conversion, as the actions did not fit", byAccept(), FORM_PAGE, { ...BY_ACCEPT, ...DECLARED, actions: [LONG_CHECK] }, "markdown", 0,
      [...start, "actions", null, "markdown", "actions", "markdown", ...native, "markdown", "actions", "markdown"]],
  ]) {
    const run = await time(req, body, options);
    assert.deepEqual([run.decision.format, run.applied], [format, applied], label);
    assert.deepEqual(spansOf(run), spans, label);
  }
});

test("onTimings: the exact total of every stage, each without the stages inside it", async () => {
  // Readings: compact 1-2, Markdown 3-8, in it actions 4-7, and in those CSS 5-6.
  const at = [0, 10, 11, 13, 16.5, 20.25, 27, 40];
  const { timings, reads } = await time(request(), FORM_PAGE, {}, n => at[n - 1]);
  assert.equal(reads, at.length);
  assert.deepEqual(timings, { compactUs: 10_000, cssUs: 3_750, actionsUs: 3_500 + 6_750, markdownUs: 2_000 + 13_000 });
  assert.equal(TIMING_KEYS.reduce((sum, key) => sum + timings[key], 0), (at[7] - 1) * 1000, "all but the millisecond between two stages");
});

test("onTimings records null, never 0, for a clock that did not advance or cannot be trusted", async () => {
  // The same eight readings as above.
  const all = { compactUs: 1_000, cssUs: 1_000, actionsUs: 2_000, markdownUs: 2_000 };
  for (const [label, at, expected] of [
    ["steady", [1, 2, 3, 4, 5, 6, 7, 8], all],
    ["standing still", [5, 5, 5, 5, 5, 5, 5, 5], UNTIMED],
    ["standing still during one stage", [1, 2, 3, 4, 5, 5, 6, 7], { ...all, cssUs: null }],
    ["any time that passed is at least 1", [0, 0.0001, 1, 1, 1, 1.0001, 1.0001, 1.0001], { ...UNTIMED, compactUs: 1, cssUs: 1 }],
    ["rounded once, after adding up", [0, 0, 0, 0, 0.0004, 0.0004, 0.0008, 0.0008], { ...UNTIMED, actionsUs: 1 }],
    ["whole microseconds", [0, 0.0014, 1, 1, 1, 1.0016, 1.0016, 1.0016], { ...UNTIMED, compactUs: 1, cssUs: 2 }],
    ["backwards during compact", [2, 1, 3, 4, 5, 6, 7, 8], { ...all, compactUs: null }],
    ["backwards during CSS", [1, 2, 3, 4, 5, 4.5, 5.5, 6.5], { ...all, cssUs: null }],
    ["backwards into CSS", [1, 2, 3, 4, 3, 4, 5, 6], { ...all, actionsUs: null }],
    ["backwards after CSS, although it makes up for it", [1, 2, 3, 4, 5, 6, 5, 60], { ...all, actionsUs: null, markdownUs: 56_000 }],
    ["backwards between two stages", [100, 101, 3, 4, 5, 6, 7, 8], all],
    ["not a number while two stages meet", [1, 2, 3, 4, NaN, 6, 7, 8], { ...all, cssUs: null, actionsUs: null }],
    ["infinite", [1, Infinity, 3, 4, 5, 6, 7, 8], { ...all, compactUs: null }],
    ["infinite at the start", [-Infinity, 2, 3, 4, 5, 6, 7, 8], { ...all, compactUs: null }],
    ["throwing at the end", [1, 2, 3, 4, 5, 6, 7, new Error("s3cr3t")], { ...all, markdownUs: null }],
    ["no number at all", ["1", "2", 3n, null, {}, undefined, "7", 8], UNTIMED],
    ["more than a safe integer", [0, 1e300, 1e300, 1e300, 1e300, 1e300, 1e300, 1e300], UNTIMED],
  ]) {
    const { timings, reads, decision } = await time(request(), FORM_PAGE, {}, n => {
      if (at[n - 1] instanceof Error) throw at[n - 1];
      return at[n - 1];
    });
    assert.equal(decision.format, "markdown", label);
    assert.equal(reads, at.length, label);
    assert.deepEqual(timings, expected, label);
  }
});

test("without a usable clock, onTimings gets nulls and the same page is served", async () => {
  const snapshot = async options => {
    const { result, decision } = await decide(request(), page(FORM_PAGE), { ...DECLARED, ...options });
    return { decision, headers: [...result.headers], body: await result.text() };
  };
  const want = await snapshot({});
  assert.equal(want.decision.format, "markdown");
  for (const [label, get] of [
    ["no performance", () => undefined], ["null", () => null], ["no now()", () => ({})], ["now is no function", () => ({ now: 5 })],
    ["performance throws", () => { throw new Error("s3cr3t"); }], ["reading now throws", () => ({ get now() { throw new Error("s3cr3t"); } })],
    ["now() throws", () => ({ now() { throw new Error("s3cr3t"); } })], ["NaN", () => ({ now: () => NaN })], ["Infinity", () => ({ now: () => Infinity })],
    ["now() returns nothing", () => ({ now() {} })],
  ]) {
    const seen = [];
    assert.deepEqual(await withPerformance(get, () => snapshot({ onTimings: t => seen.push(t) })), want, label);
    assert.deepEqual(seen, [UNTIMED], label);
  }
});

test("onTimings measures with the real clock", async () => {
  const seen = [];
  await decide(request(), page(FORM_PAGE), { ...DECLARED, onTimings: t => seen.push(t) });
  assert.equal(seen.length, 1);
  for (const key of TIMING_KEYS) assert.ok(Number.isSafeInteger(seen[0][key]) && seen[0][key] >= 1, key + ": " + seen[0][key]);
});

test("without an onTimings function the clock is never touched", async () => {
  let touched = 0;
  const performance = globalThis.performance;
  const get = () => {
    touched++;
    return performance;
  };
  const cases = [
    [forHtml, PAGE, {}], [forHtml, FORM_PAGE, DECLARED], [request, FORM_PAGE, {}], [request, FORM_PAGE, DECLARED], [byAccept, FORM_PAGE, { ...BY_ACCEPT, ...DECLARED, actions: [LONG_CHECK] }],
  ];
  await withPerformance(get, async () => {
    for (const [req, body, options] of cases) {
      for (const extra of [{}, ...NON_FUNCTIONS.map(onTimings => ({ onTimings }))]) {
        const { decision } = await decide(req(), page(body), { ...options, ...extra });
        assert.equal(decision.outcome, "optimized");
        assert.equal(touched, 0, String(extra.onTimings));
      }
    }
    await decide(forHtml(), page(), { onTimings: () => {} });
  });
  assert.ok(touched > 0, "the spy works");
});

test("onTimings gets four nulls, without a look at the clock, when no stage was reached", async () => {
  const encoder = new TextEncoder();
  for (const [req, res, reason, options] of [
    [request({ agent: "Mozilla/5.0" }), page(), "not_reader"],
    [request({ path: "/pricing?a=1" }), page(), "query_string"],
    [request(), page(PAGE, { "Set-Cookie": "a=1" }), "response_set_cookie"],
    [request(), page(PAGE, {}, 404), "status_not_200"],
    [request(), page(PAGE, { "Content-Length": "999" }), "too_large", { maxBytes: 50 }],
    [request(), streamed(controller => controller.enqueue(encoder.encode("<p>words</p>"))), "too_large", { maxBytes: 50 }],
    [request(), page(gzipSync(PAGE)), "binary_body"],
    [request(), streamed(controller => controller.error(new Error("boom"))), "stream_error"],
    [request(), page(""), "empty_body"],
    [request(), page(new Uint8Array([0x3c, 0x70, 0x3e, 0xc3, 0x28])), "invalid_utf8"],
    [request(), page(PAGE, { "Content-Type": "text/html; charset=us-ascii" }), "unsupported_charset"],
    [request(), page(html('<meta charset="shift_jis">'), { "Content-Type": "text/html" }), "unsupported_charset"],
  ]) {
    for (const extra of [{}, DECLARED]) {
      let touched = 0;
      const seen = [];
      const response = res.clone();
      const { result, decision } = await withPerformance(() => { touched++; }, () => decide(req, response, { ...options, ...extra, onTimings: t => seen.push(t) }));
      assert.equal(decision.reason, reason);
      assert.equal(result, response, reason);
      assert.deepEqual(seen, [UNTIMED], reason);
      assert.equal(touched, 0, reason);
    }
  }
});

test("onTimings keeps the time of work that ended in a fallback, an error or a limit", async () => {
  const suspense = html("", '<main><h1>Pricing</h1><p>Compare plans and pick the right one.</p><template id="B:0"></template><p>Loading…</p></main>' +
    '<div hidden id="S:0"><p>Team: $49</p></div><script>$RC("B:0","S:0")</script>');
  const compact = ["compact"];
  for (const [body, reason] of [[PAGE + "<script>unclosed(", "malformed_html"], [SHELL, "html_shell"], [suspense, "streamed_suspense"]]) {
    for (const [req, options] of [[forHtml(), {}], [request(), DECLARED], [byAccept(), { ...BY_ACCEPT, ...DECLARED }]]) {
      const run = await time(req, body, options);
      assert.deepEqual([run.decision.outcome, run.decision.reason, run.result === run.res], ["fallback", reason, true]);
      assert.deepEqual(spansOf(run), compact, reason);
    }
  }

  // Too little of the text would survive the conversion.
  const lost = html(HEAVY, HIDDEN);
  const converted = [...compact, null, "markdown"];
  const refused = await time(byAccept(), lost, BY_ACCEPT);
  assert.equal(refused.decision.reason, "markdown_unavailable");
  assert.deepEqual(spansOf(refused), converted);
  const compacted = await time(request(), lost, BY_ACCEPT);
  assert.equal(compacted.decision.format, "html");
  assert.deepEqual(spansOf(compacted), converted);

  // Resolved links make the Markdown larger than maxBytes.
  const links = html(HEAVY, LINKS);
  const large = await time(request(), links, { maxBytes: utf8Bytes(links) });
  assert.equal(large.decision.format, "html");
  assert.deepEqual(spansOf(large), converted);

  // Too many CSS rules to inventory the forms safely. Keep the HTML.
  const styled = formPage(".z{display:none}".repeat(20_001));
  const stages = ["compact", null, "markdown", "actions", "css", "actions", "markdown"];
  const limited = await time(request(), styled);
  assert.equal(limited.decision.format, "html");
  assert.match(await limited.result.text(), /<form/);
  assert.deepEqual(spansOf(limited), stages);
  const declared = await time(forHtml(), styled, DECLARED);
  assert.equal(declared.decision.format, "html");
  assert.deepEqual(spansOf(declared), ["compact", null, "actions", "css", "actions"]);

  // An error while the response is built, after every stage has ended.
  const broken = page(FORM_PAGE);
  Object.defineProperty(broken, "statusText", { get() { throw new Error("s3cr3t"); } });
  const failed = await time(request(), broken);
  assert.deepEqual([failed.decision.reason, failed.result === broken, broken.bodyUsed], ["runtime_error", true, false]);
  assert.deepEqual(spansOf(failed), stages);

  // An error inside a stage. The options are passed as they are, since copying them would run the getter.
  const seen = [];
  const options = { onTimings: t => seen.push(t), get minTextLength() { throw new Error("s3cr3t"); } };
  const original = page();
  const clock = fakeClock(n => n);
  assert.equal(await withPerformance(() => clock, () => optimize(request(), original, PATHS, options)), original);
  assert.deepEqual(seen, [{ ...UNTIMED, compactUs: 1_000 }]);
});

test("onTimings fires once, synchronously, after every other observer", async () => {
  for (const [req, body, options, expected] of [
    [forHtml(), FORM_PAGE, DECLARED, ["start", "original", "decision", "actions", "delivery", "timings"]],
    [request(), FORM_PAGE, DECLARED, ["start", "decision", "actions", "delivery", "timings"]],
    [request(), PAGE, {}, ["start", "decision", "actions", "timings"]],
    [request({ accept: "text/html" }), CLEAN, {}, ["start", "decision", "actions", "timings"]],
    [request({ agent: "GPTBot/1.0" }), PAGE, DECLARED, ["decision", "actions", "timings"]],
    [request(), SHELL, {}, ["start", "decision", "actions", "timings"]],
    [request(), "", {}, ["decision", "actions", "timings"]],
  ]) {
    const log = [];
    const note = name => () => {
      // Runs after everything that happens in this turn. A failed assertion in an observer would go unnoticed.
      if (name === "decision") queueMicrotask(() => log.push("next turn"));
      log.push(name);
    };
    await optimize(req, page(body), PATHS, {
      markdown: true, ...options, onTimings: note("timings"), onActionDelivery: note("delivery"), onActions: note("actions"), onDecision: note("decision"),
      onOriginalHtml: note("original"), onProcessingStart: note("start"),
    }).then(() => log.push("returned"));
    assert.deepEqual(log, [...expected, "next turn", "returned"]);
  }
});

test("onTimings says nothing about the page, the request or an error", async () => {
  const secret = "s3cr3t";
  const body = formPage("." + secret + "{display:none}", '<form action="/' + secret + '"><input name="' + secret + '"><button>Go</button></form><p>' + secret + "</p>");
  const options = { actions: [{ ...CHECK, title: secret, endpoint: "/api/" + secret }], url: URL_ };
  for (const [req, res] of [
    [request({ input: { "X-Note": secret } }), page(body, { "X-Note": secret })],
    [request({ path: "/pricing?" + secret }), page(body)],
    [request(), streamed(controller => controller.error(new Error(secret)))],
  ]) {
    const seen = [];
    await decide(req, res, { ...options, onTimings: (...args) => seen.push(...args) });
    assert.equal(seen.length, 1);
    assert.match(JSON.stringify(seen[0]), /^\{"compactUs":(?:null|[1-9]\d*),"cssUs":(?:null|[1-9]\d*),"actionsUs":(?:null|[1-9]\d*),"markdownUs":(?:null|[1-9]\d*)\}$/);
  }
});

test("each call of onTimings gets an object of its own", async () => {
  const seen = [];
  const given = new Set();
  const onTimings = timings => {
    seen.push({ ...timings });
    given.add(timings);
    for (const key of TIMING_KEYS) timings[key] = "changed";
    timings.extra = true;
  };
  for (let run = 0; run < 2; run++) {
    await decide(request({ agent: "GPTBot/1.0" }), page(), { onTimings });
    const clock = fakeClock(n => n);
    await withPerformance(() => clock, () => decide(forHtml(), page(), { onTimings }));
  }
  assert.deepEqual(seen, [UNTIMED, { ...UNTIMED, compactUs: 1_000 }, UNTIMED, { ...UNTIMED, compactUs: 1_000 }]);
  assert.equal(given.size, 4);
  for (const timings of given) assert.deepEqual([timings.compactUs, timings.extra], ["changed", true], "an ordinary object");
});

test("a failing or unusable onTimings changes nothing and leaves no unhandled rejection", async () => {
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    const run = async (make, options) => {
      const observed = [];
      const [req, res] = make();
      const { result, decision } = await decide(req, res, { ...DECLARED, onActions: a => observed.push(a), onActionDelivery: d => observed.push(d), ...options });
      return { decision, observed, untouched: result === res, status: result.status, statusText: result.statusText, headers: [...result.headers], body: await result.text() };
    };
    let calls = 0;
    const failing = [
      () => { calls++; throw new Error("sync"); },
      async () => { calls++; throw new Error("async"); },
      () => { calls++; return { then() { throw new Error("then"); } }; },
      () => { calls++; return { get then() { throw new Error("getter"); } }; },
      () => { calls++; return { then(_, reject) { reject(new Error("rejected")); } }; },
    ];
    const cases = [
      () => [request(), page(FORM_PAGE)], () => [forHtml(), page(FORM_PAGE)], () => [forHtml(), page(CLEAN)], () => [request(), page(SHELL)], () => [request({ agent: "GPTBot/1.0" }), page()],
    ];
    for (const make of cases) {
      const want = await run(make, {});
      for (const onTimings of [...failing, () => {}, ...NON_FUNCTIONS]) assert.deepEqual(await run(make, { onTimings }), want, String(onTimings));
    }
    assert.equal(calls, failing.length * cases.length);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a throwing onTimings getter reports runtime_error and leaves the response unread", async () => {
  const decisions = [];
  const options = { onDecision: d => decisions.push(d), get onTimings() { throw new Error("s3cr3t"); } };
  const res = page();
  assert.equal(await optimize(request(), res, PATHS, options), res);
  assert.equal(res.bodyUsed, false);
  assert.equal(await res.text(), PAGE);
  assert.deepEqual(decisions, [{ outcome: "fallback", reason: "runtime_error", bytesBefore: null, bytesAfter: null }]);

  // It is read before the options that may fail, so their errors are reported to it as well.
  for (const name of ["actions", "onProcessingStart", "markdown", "maxBytes"]) {
    const seen = [];
    const original = page();
    const hostile = Object.defineProperty({ onTimings: t => seen.push(t) }, name, { get() { throw new Error("s3cr3t"); } });
    assert.equal(await optimize(request(), original, PATHS, hostile), original, name);
    assert.deepEqual(seen, [UNTIMED], name);
  }
});

test("a GET form reaches Markdown readers as an action, in fewer bytes than the compact HTML", async () => {
  const source = renderPlanFitForm({ agentHead: true, origin: "https://aster.example" });
  let decision;
  const served = await optimize(request(), page(source), PATHS, { markdown: true, onDecision: d => (decision = d) });
  assert.equal(served.headers.get("content-type"), "text/markdown; charset=utf-8");
  const markdown = await served.text();
  assert.deepEqual([decision.format, decision.bytesAfter], ["markdown", utf8Bytes(markdown)]);
  assert.ok(decision.bytesAfter < utf8Bytes(optimizeHtml(source)));
  const [action] = parseMarkdownActions(markdown);
  assert.equal(action.endpoint, "https://aster.example/plan-fit/result");
  assert.deepEqual(action.fields.map(f => f.name), ["employees", "guests", "identity", "require_guest_idp", "scim", "guest_provisioning"]);

  const relative = await optimize(request(), page(source), PATHS, { markdown: true, url: null });
  assert.equal(parseMarkdownActions(await relative.text())[0].endpoint, "/plan-fit/result");
});

test("a page whose actions outweigh its tags is served as compact HTML, with the form itself", async () => {
  const body = `<main><h1>Find</h1><p>Search every guide we publish here.</p><form action="/s"><input name=q><button>Go</button></form></main>`;
  const served = await optimize(request(), page(html(HEAVY, body)), PATHS, { markdown: true });
  assert.equal(served.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(await served.text(), /<form action="\/s">/);
});

test("a form that CSS hides never reaches text/markdown", async () => {
  const filler = "<p>Every plan includes support, exports and a full audit log for your team.</p>".repeat(4);
  const form = attrs => `<form action="/secret-form" ${attrs}><input name="q"><button>Go</button></form>`;
  const cases = [
    ["", "", true],
    [".hide{display:none}", 'class="hide"', false],
    ["", 'style="display: /* c */ none"', false],
    ["@media (max-width:600px){.hide{display:none}}", 'class="hide"', false],
    ["main>form{display:none}", "", false],
  ];
  for (const [css, attrs, isListed] of cases) {
    const source = html(`${HEAVY}<style>${css}</style>`, `<main><h1>Plans</h1>${filler}${form(attrs)}</main>${"<div class='spacer-element-with-a-long-name'></div>".repeat(20)}`);
    for (const url of [undefined, null]) {
      const served = await optimize(request(), page(source), PATHS, { markdown: true, ...(url === null && { url }) });
      assert.equal(served.headers.get("content-type"), "text/markdown; charset=utf-8");
      assert.equal(/## Actions|secret-form/.test(await served.text()), isListed, css);
    }
  }
});

test("onOriginalHtml gets the page that a compact result was made from, and cannot disturb serving", async () => {
  const seen = [];
  const compact = await optimize(request({ accept: "text/html" }), page(PAGE), PATHS, { onOriginalHtml: (...args) => seen.push(args) });
  assert.deepEqual(seen, [[PAGE]]);
  assert.equal(await compact.text(), optimizeHtml(PAGE));
  const failing = await optimize(request({ accept: "text/html" }), page(PAGE), PATHS, { onOriginalHtml: () => { throw new Error("no"); } });
  assert.equal(await failing.text(), optimizeHtml(PAGE));
  await optimize(request(), page(PAGE), PATHS, { markdown: true, onOriginalHtml: () => assert.fail("Markdown was served") });
});

// --- markdownByAccept ----------------------------------------------------------

const BY_ACCEPT = { markdown: true, markdownByAccept: true };
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const HIDDEN = '<div aria-hidden="true"><p>A paragraph that assistive technology never sees at all.</p></div>';

/** request() for a client that is not a reader; agent: null sends no User-Agent. */
function clientRequest({ agent = CHROME, ...rest } = {}) {
  const req = request({ agent: agent ?? "", ...rest });
  if (agent === null) req.headers.delete("user-agent");
  return req;
}

/** The original Response comes back with its body unread, and processing starts only on a fallback or no change. */
async function assertOriginal(req, res, body, expected, label, options = BY_ACCEPT) {
  let starts = 0;
  const { result, decision } = await decide(req, res, { ...options, onProcessingStart: () => { starts++; } });
  assert.equal(result, res, `${label}: the original Response object`);
  assert.deepEqual(decision, { ...expected, format: null }, label);
  assert.equal(starts, expected.outcome === "bypass" || expected.reason === "too_large" ? 0 : 1, `${label}: onProcessingStart`);
  assert.equal(res.bodyUsed, false, `${label}: unread`);
  assert.equal(await res.text(), body, label);
}

const bypass = reason => ({ outcome: "bypass", reason, bytesBefore: null, bytesAfter: null });
const kept = (outcome, reason, body) => ({ outcome, reason, bytesBefore: utf8Bytes(body), bytesAfter: utf8Bytes(body) });

test("markdownByAccept without markdown: true, or not exactly true, leaves non-readers alone", async () => {
  for (const [options, keys] of [
    [{ markdownByAccept: true }, 4], [{ markdown: false, markdownByAccept: true }, 4], [{ markdown: 1, markdownByAccept: true }, 4],
    [{ markdown: "true", markdownByAccept: true }, 4],
    // With markdown: true every snapshot has a format.
    [{ markdown: true }, 5], [{ markdown: true, markdownByAccept: "true" }, 5], [{ markdown: true, markdownByAccept: 1 }, 5],
  ]) {
    for (const agent of [CHROME, "curl/8.7.1", "ExaUser/1.0", null]) {
      const label = `${JSON.stringify(options)} ${agent}`;
      const decisions = [];
      const res = page();
      assert.equal(await optimize(clientRequest({ agent }), res, PATHS, { ...options, onDecision: d => decisions.push(d) }), res, label);
      assert.deepEqual(decisions, [keys === 4 ? bypass("not_reader") : { ...bypass("not_reader"), format: null }], label);
      assert.equal(res.bodyUsed, false, label);
      assert.equal(await res.text(), PAGE, label);
    }
  }
});

test("markdownByAccept serves Markdown to unnamed clients and known fetchers that prefer it", async () => {
  const body = html(`${HEAVY}${robotsMeta("noindex, noai")}${canonical(CANONICAL)}`);
  const want = htmlToMarkdown(optimizeHtml(body), { url: URL_ });
  for (const agent of [
    CHROME, "curl/8.7.1", null, "Google-GeminiNotebook", "Google-NotebookLM", "MistralAI-User/1.0", "ExaUser/1.0", "FirecrawlAgent/1.0",
    "Shap-User/1.0", "DuckAssistBot/1.0",
  ]) {
    const label = String(agent);
    const { result, decision } = await decide(clientRequest({ agent }), page(body, { "X-Robots-Tag": "noarchive", ETag: '"v1"' }), BY_ACCEPT);
    assert.equal(await result.text(), want, label);
    for (const [name, value] of [
      ["content-type", "text/markdown; charset=utf-8"], ["x-content-type-options", "nosniff"], ["cache-control", "private, no-store"],
      ["vary", "Accept-Encoding, Accept, User-Agent"], ["x-robots-tag", "noarchive, noindex, noai"],
      ["link", `<${CANONICAL}>; rel="canonical"`], ["etag", null],
    ]) assert.equal(result.headers.get(name), value, `${label}: ${name}`);
    assert.deepEqual(decision, {
      outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(body), bytesAfter: utf8Bytes(want), format: "markdown",
    }, label);
  }
});

test("a price or question lost in a footnote keeps HTML at the delivery boundary", async () => {
  const fixture = label => html(HEAVY, `<main><p>${"Review the terms before booking. ".repeat(160)}</p>
    <a role="doc-noteref" href="#terms"><button>${label}</button></a>
    <p role="doc-footnote" id="terms">Rental conditions</p></main>`);
  for (const label of ["$45", "9 kg", "Can I cancel?", "有効ですか？", "متاح؟"]) {
    const body = fixture(label);
    const { decision, result } = await decide(request(), page(body), BY_ACCEPT);
    assert.equal(decision.format, "html", label);
    assert.match(result.headers.get("content-type"), /^text\/html\b/);
    const text = await result.text();
    assert.ok(text.includes(`<button>${label}</button>`), label);
    assert.ok(utf8Bytes(text) < utf8Bytes(body));
    await assertOriginal(clientRequest(), page(body), body, kept("fallback", "markdown_unavailable", body), label);
  }
  const control = await decide(request(), page(fixture("Details")), BY_ACCEPT);
  assert.equal(control.decision.format, "markdown");
});

test("a non-reader gets the original, never compact HTML, when a page has no Markdown", async () => {
  const body = html(HEAVY, HIDDEN);
  assert.ok(utf8Bytes(optimizeHtml(body)) < utf8Bytes(body), "compact HTML would be smaller");
  for (const agent of [CHROME, "ExaUser/1.0"]) {
    await assertOriginal(clientRequest({ agent }), page(body), body, kept("fallback", "markdown_unavailable", body), agent);
  }
  const { result, decision } = await decide(request(), page(body), BY_ACCEPT);
  assert.equal(decision.format, "html");
  assert.equal(await result.text(), optimizeHtml(body), "a reader still gets compact HTML");
});

test("a non-reader gets the original, never compact HTML, when Markdown is not smaller", async () => {
  // One has nothing to strip; the other would be served to a reader as compact HTML.
  for (const [body, format] of [[html("", LINKS), null], [html(HEAVY, LINKS), "html"]]) {
    assert.ok(utf8Bytes(htmlToMarkdown(optimizeHtml(body), { url: URL_ })) >= utf8Bytes(body));
    await assertOriginal(clientRequest(), page(body), body, kept("unchanged", "no_change", body), String(format));
    assert.equal((await decide(request(), page(body), BY_ACCEPT)).decision.format, format);
  }
});

test("a non-reader gets Markdown that is smaller than the original, even if compact HTML is smaller still", async () => {
  const body = html(`${HEAVY}<style>${"h1 { color: navy } ".repeat(400)}</style>`, LINKS);
  const markdown = htmlToMarkdown(optimizeHtml(body), { url: URL_ });
  assert.ok(utf8Bytes(optimizeHtml(body)) < utf8Bytes(markdown) && utf8Bytes(markdown) < utf8Bytes(body));
  const { result, decision } = await decide(clientRequest(), page(body), BY_ACCEPT);
  assert.equal(await result.text(), markdown);
  assert.deepEqual(decision, {
    outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(body), bytesAfter: utf8Bytes(markdown), format: "markdown",
  });
  assert.equal((await decide(request(), page(body), BY_ACCEPT)).decision.format, "html", "a reader gets the smallest version");
});

test("excluded non-readers get the original response unread, before any processing", async () => {
  for (const [reason, input, options] of [
    ["interactive_agent", { agent: "Claude-Agent/1.0" }],
    ["interactive_agent", { agent: "Google-Agent/1.0" }],
    ["interactive_agent", { input: { "Signature-Agent": '"https://chatgpt.com"' } }],
    ["interactive_agent", {}, { host: { verified: true, family: "ChatGPT-Agent" } }],
    ["signed_browser_hint", { input: { Signature: "sig1=:YQ==:" } }],
    ["signed_browser_hint", { input: { "Signature-Input": 'sig1=("@authority")' } }],
    ["navigation_request", { input: { "Sec-Fetch-Mode": "navigate" } }],
    ["navigation_request", { input: { "Sec-Fetch-Dest": "document" } }],
    ["navigation_request", { input: { "Sec-Fetch-User": "?1" } }],
    ["navigation_request", { input: { "Upgrade-Insecure-Requests": "1" } }],
    ["crawler_not_eligible", { agent: "GPTBot/1.0" }],
    ["crawler_not_eligible", { agent: "OAI-SearchBot/1.0" }],
    ["ambiguous_agent", { agent: "FirecrawlAgent ExaUser" }],
    ["markdown_not_preferred", { accept: "text/markdown, text/html" }],
  ]) {
    const label = `${reason} ${JSON.stringify(input)}`;
    await assertOriginal(clientRequest(input), page(), PAGE, bypass(reason), label, { ...BY_ACCEPT, ...options });
  }
});

test("a reader token beside a browser, crawler, fetcher or navigation gets the original, with or without markdownByAccept", async () => {
  for (const [reason, input] of [
    ["interactive_agent", { agent: "ChatGPT-User/1.0 Claude-Agent/1.0" }],
    ["crawler_not_eligible", { agent: "ChatGPT-User/1.0 GPTBot/1.0" }],
    ["interactive_agent", { input: { "Signature-Agent": '"https://chatgpt.com"' } }],
    ["ambiguous_agent", { agent: "ChatGPT-User/1.0 ExaUser/1.0" }],
    ["navigation_request", { agent: "Claude-User/1.0", input: { "Sec-Fetch-Mode": "navigate" } }],
    ["navigation_request", { agent: "ChatGPT-User/1.0", input: { "Sec-Fetch-Dest": "document" } }],
    ["navigation_request", { agent: "Perplexity-User/1.0", input: { "Sec-Fetch-User": "?1" } }],
    ["navigation_request", { agent: "Claude-User/1.0", input: { "Upgrade-Insecure-Requests": "1" } }],
  ]) {
    for (const markdownByAccept of [undefined, false, true]) {
      for (const accept of [MARKDOWN, "text/html"]) {
        await assertOriginal(request({ ...input, accept }), page(), PAGE, bypass(reason),
          `${JSON.stringify(input)} ${markdownByAccept} ${accept}`, { markdown: true, markdownByAccept });
      }
    }
  }
});

test("a reader the host disproves gets the original unread; a failed check on an unsigned reader changes nothing", async () => {
  const claude = () => request({ agent: "Claude-User/1.0" });
  const host = { verified: false, family: "Claude-User" };
  const verifySignature = () => ({ verified: false });
  for (const options of [{}, BY_ACCEPT]) {
    const label = JSON.stringify(options);
    await assertOriginal(claude(), page(), PAGE, bypass("ambiguous_agent"), label, { ...options, host });
    const { result, decision } = await decide(claude(), page(), { ...options, verifySignature });
    assert.equal(decision.format, "markdown", label);
    assert.equal(await result.text(), htmlToMarkdown(optimizeHtml(PAGE), { url: URL_ }), label);
  }
  // The same without the markdown option.
  const res = page();
  assert.equal(await optimize(claude(), res, PATHS, { host }), res);
  assert.equal(res.bodyUsed, false);
  assert.equal(await (await optimize(claude(), page(), PATHS, { verifySignature })).text(), optimizeHtml(PAGE));
});

test("request and response safety guards apply to non-readers", async () => {
  for (const [reason, input, output] of [
    ["unsafe_request_header", { input: { Cookie: "session=1" } }],
    ["query_string", { path: "/pricing?plan=team" }],
    ["path_not_enrolled", { path: "/account" }],
    ["response_set_cookie", {}, { "Set-Cookie": "a=1" }],
    ["cache_control_forbidden", {}, { "Cache-Control": "private" }],
    ["cache_control_forbidden", {}, { "Cache-Control": "no-store" }],
  ]) await assertOriginal(clientRequest(input), page(PAGE, output), PAGE, bypass(reason), `${reason} ${JSON.stringify(output)}`);

  const suspense = html("", '<main><h1>Pricing</h1><p>Compare plans and pick the right one.</p><template id="B:0"></template><p>Loading…</p></main>' +
    '<div hidden id="S:0"><p>Team: $49</p></div><script>$RC("B:0","S:0")</script>');
  for (const [body, reason] of [[SHELL, "html_shell"], [suspense, "streamed_suspense"], [`${PAGE}<script>unclosed(`, "malformed_html"]]) {
    await assertOriginal(clientRequest(), page(body), body, kept("fallback", reason, body), reason);
  }

  const size = utf8Bytes(PAGE);
  await assertOriginal(clientRequest(), page(), PAGE, { outcome: "fallback", reason: "too_large", bytesBefore: size, bytesAfter: null },
    "maxBytes", { ...BY_ACCEPT, maxBytes: size - 1 });
});

test("options.url works for non-readers, and does not change which paths are enrolled", async () => {
  const markdown = async url => (await decide(clientRequest(), page(), { ...BY_ACCEPT, url })).result.text();
  const out = await markdown("https://public.example/pricing");
  assert.ok(out.includes("Source: https://public.example/pricing") && out.includes("(https://public.example/guides/migration)"));
  assert.ok(!out.includes("aster.example"));
  const anonymous = await markdown(null);
  assert.ok(anonymous.includes("(/guides/migration)"));
  assert.doesNotMatch(anonymous, /Source:|aster\.example/);
  await assertOriginal(clientRequest({ path: "/account" }), page(), PAGE, bypass("path_not_enrolled"), "url",
    { ...BY_ACCEPT, url: URL_ });
});

test("a throwing markdownByAccept getter reports runtime_error and leaves the response unread", async () => {
  for (const req of [clientRequest(), request()]) {
    const decisions = [];
    const options = { markdown: true, onDecision: d => decisions.push(d), get markdownByAccept() { throw new Error("s3cr3t"); } };
    const res = page();
    assert.equal(await optimize(req, res, PATHS, options), res);
    assert.equal(res.bodyUsed, false);
    assert.equal(await res.text(), PAGE);
    assert.deepEqual(decisions, [{ outcome: "fallback", reason: "runtime_error", bytesBefore: null, bytesAfter: null, format: null }]);
  }
});

test("markdownByAccept clients get form actions in Markdown or the original page, and never trigger onOriginalHtml", async () => {
  let calls = 0; // optimize() swallows what the callback throws, so count instead
  const options = { ...BY_ACCEPT, onOriginalHtml: () => { calls++; } };
  const markdown = async (body, url) => {
    const { result, decision } = await decide(clientRequest({ agent: null }), page(body), { ...options, url });
    assert.equal(decision.format, "markdown");
    return result.text();
  };
  const source = renderPlanFitForm({ agentHead: true, origin: "https://aster.example" });
  for (const [url, endpoint] of [
    [undefined, "https://aster.example/plan-fit/result"], ["https://public.example/plan-fit", "https://public.example/plan-fit/result"],
    [null, "/plan-fit/result"],
  ]) assert.deepEqual(parseMarkdownActions(await markdown(source, url)).map(a => a.endpoint), [endpoint]);

  // Only the original HTML still has the stylesheet that hides the form.
  const filler = "<p>Every plan includes support, exports and a full audit log for your team.</p>".repeat(4);
  const withForm = css => html(`${HEAVY}<style>${css}</style>`,
    `<main><h1>Plans</h1>${filler}<form action="/secret-form" class="hide"><input name="q"><button>Go</button></form></main>${"<div class='spacer-element-with-a-long-name'></div>".repeat(20)}`);
  for (const [css, isListed] of [["", true], [".hide{display:none}", false]]) {
    for (const url of [undefined, null]) assert.equal(/## Actions|secret-form/.test(await markdown(withForm(css), url)), isListed, css);
  }

  const large = html(HEAVY, `<main><h1>Find</h1><p>Search every guide we publish here.</p>${[1, 2, 3, 4].map(n => `<form action=/s${n}><input name=q><button>Go</button></form>`).join("")}</main>`);
  const compact = optimizeHtml(large);
  const projected = htmlToMarkdown(compact, { url: URL_, originalHtml: large });
  assert.equal(parseMarkdownActions(projected).length, 4);
  assert.ok(utf8Bytes(compact) < utf8Bytes(large) && utf8Bytes(large) < utf8Bytes(projected));
  assert.ok(utf8Bytes(projected.split("## Actions")[0]) < utf8Bytes(large), "the actions alone make it larger");
  await assertOriginal(clientRequest({ agent: null }), page(large), large, kept("unchanged", "no_change", large), "large actions", options);
  assert.equal(calls, 0, "onOriginalHtml");
});

// --- markdownForReaders ------------------------------------------------------

const FOR_READERS = { markdown: true, markdownForReaders: true };

test("markdownForReaders: serves Markdown directly to named readers with text/html, */*, or missing Accept", async () => {
  for (const [agent, accept] of [
    ["ChatGPT-User/1.0", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"],
    ["ChatGPT-User/1.0", "text/html"],
    ["Claude-User/1.0", "*/*"],
    ["Perplexity-User/1.0", undefined],
    ["Claude-User/1.0", ""],
    ["Claude-User/1.0", "text/markdown"],
  ]) {
    const { result, decision } = await decide(request({ agent, accept }), page(), FOR_READERS);
    assert.equal(decision.outcome, "optimized", `${agent} ${accept}`);
    assert.equal(decision.format, "markdown", `${agent} ${accept}`);
    assert.equal(result.headers.get("content-type"), "text/markdown; charset=utf-8", `${agent} ${accept}`);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
    assert.ok(result.headers.get("vary").includes("Accept") && result.headers.get("vary").includes("User-Agent"));
    assert.equal(await result.text(), htmlToMarkdown(optimizeHtml(PAGE), { url: URL_, originalHtml: PAGE }));
  }
});

test("markdownForReaders: off by default and does nothing when markdown is off", async () => {
  for (const options of [
    { markdown: true },
    { markdown: true, markdownForReaders: false },
    { markdown: true, markdownForReaders: "true" },
    { markdown: false, markdownForReaders: true },
    { markdown: undefined, markdownForReaders: true },
  ]) {
    const decisions = [];
    const req = request({ agent: "ChatGPT-User/1.0", accept: "text/html" });
    const res = page();
    const result = await optimize(req, res, PATHS, { ...options, onDecision: d => decisions.push(d) });
    const [decision] = decisions;
    assert.equal(decision.outcome, "optimized", JSON.stringify(options));
    assert.match(result.headers.get("content-type"), /^text\/html/, JSON.stringify(options));
    if (options.markdown === true) assert.equal(decision.format, "html");
    else assert.equal("format" in decision, false);
  }
});

test("markdownForReaders: respects explicit Markdown refusal (q=0) and malformed Accept by falling back to compact HTML", async () => {
  for (const accept of [
    "text/markdown;q=0",
    "text/markdown;q=0, */*",
    "text/markdown;charset=utf-8;q=0",
    "text/*;q=0",
    "text/html, */*;q=0",
    "text/markdown;;",
    'text/html; a="unclosed',
  ]) {
    const { result, decision } = await decide(request({ agent: "Claude-User/1.0", accept }), page(), FOR_READERS);
    assert.equal(decision.outcome, "optimized", accept);
    assert.equal(decision.format, "html", accept);
    assert.match(result.headers.get("content-type"), /^text\/html/, accept);
    assert.ok(result.headers.get("vary").includes("Accept") && result.headers.get("vary").includes("User-Agent"));
  }
});

test("markdownForReaders: never applies to browsers, crawlers, navigation requests, or unnamed markdownByAccept clients", async () => {
  const BOTH = { markdown: true, markdownForReaders: true, markdownByAccept: true };
  for (const [req, reason] of [
    [request({ agent: "Mozilla/5.0", accept: "*/*" }), "markdown_not_preferred"],
    [request({ agent: "curl/8.7.1", accept: "*/*" }), "markdown_not_preferred"],
    [request({ agent: "curl/8.7.1", accept: "text/html" }), "markdown_not_preferred"],
    [request({ agent: "GPTBot/1.0", accept: "*/*" }), "markdown_not_preferred"],
    [request({ agent: "GPTBot/1.0", accept: "text/markdown" }), "crawler_not_eligible"],
    [request({ agent: "Claude-Agent/1.0", accept: "text/markdown" }), "interactive_agent"],
    [request({ agent: "Claude-User/1.0", accept: "*/*", input: { "Sec-Fetch-Mode": "navigate" } }), "navigation_request"],
    [request({ agent: "Claude-User/1.0", accept: "*/*", input: { Cookie: "s=1" } }), "unsafe_request_header"],
  ]) {
    await assertOriginal(req, page(), PAGE, bypass(reason), reason, BOTH);
  }
  // Unnamed client with explicit Accept: text/markdown still works under markdownByAccept.
  const { decision } = await decide(request({ agent: "curl/8.7.1", accept: "text/markdown" }), page(), BOTH);
  assert.equal(decision.format, "markdown");
});

test("markdownForReaders: falls back to compact HTML when Markdown cannot convert or is not smaller", async () => {
  const lost = html(HEAVY, HIDDEN);
  const { result, decision } = await decide(request({ agent: "ChatGPT-User/1.0", accept: "text/html" }), page(lost), FOR_READERS);
  assert.equal(decision.outcome, "optimized");
  assert.equal(decision.format, "html");
  assert.match(result.headers.get("content-type"), /^text\/html/);
});

test("a throwing markdownForReaders getter reports runtime_error and leaves the response unread", async () => {
  const decisions = [];
  const options = { markdown: true, onDecision: d => decisions.push(d), get markdownForReaders() { throw new Error("s3cr3t"); } };
  const res = page();
  assert.equal(await optimize(request({ agent: "Claude-User/1.0", accept: "*/*" }), res, PATHS, options), res);
  assert.equal(res.bodyUsed, false);
  assert.equal(await res.text(), PAGE);
  assert.deepEqual(decisions, [{ outcome: "fallback", reason: "runtime_error", bytesBefore: null, bytesAfter: null, format: null }]);
});
