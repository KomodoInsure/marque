import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { brotliCompressSync, brotliDecompressSync, gzipSync } from "node:zlib";
import { optimize } from "./index.mjs";

const PATHS = ["/pricing", "/guides/migration"];

// Fixture shared with examples/agent-edge/worker.test.mjs.
const facts = `<main><h1>Pricing</h1><table><tr><th>Starter</th><td>$19 per seat</td></tr></table>
<p>Only the Team plan supports custom fields.</p><a href="/guides/migration">Check compatibility</a></main>`;
const schema = '<script type="application/ld+json">{"@type":"Product","name":"Aster"}</script>';
const html = `<!doctype html><html><head><title>Pricing</title>${schema}
<link rel="canonical" href="https://aster.example/pricing"><link rel="stylesheet" href="/style.css">
<link rel="preload" href="/app.js" as="script"><style>h1 { color: navy }</style></head>
<body><!-- layout -->${facts}<script src="/app.js"></script><script type="application/json">{"state":123}</script></body></html>`;

function request({ agent = "ChatGPT-User/1.0", path = "/pricing", method = "GET", input = {} } = {}) {
  return new Request("https://aster.example" + path, { method, headers: { "User-Agent": agent, ...input } });
}

function page({ status = 200, output = {}, body = html } = {}) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      Vary: "Accept-Encoding",
      "X-Robots-Tag": "noarchive",
      ETag: '"v1"',
      ...output,
    },
  });
}

function run(opts = {}, options) {
  return optimize(request(opts), page(opts), opts.paths ?? PATHS, options);
}

/** Assert optimize() handed back the very same, still unread Response. */
async function assertPassthrough(req, res, expectedBody, paths = PATHS, options) {
  const result = await optimize(req, res, paths, options);
  assert.equal(result, res, "must return the original Response object");
  assert.equal(result.bodyUsed, false, "original body must be unread");
  assert.equal(await result.text(), expectedBody);
}

function streamResponse(chunks, headers = {}) {
  const encoder = new TextEncoder();
  let n = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (n < chunks.length) {
        const c = chunks[n++];
        controller.enqueue(typeof c === "string" ? encoder.encode(c) : c);
      } else controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60", ...headers },
  });
}

// --- Behaviour carried over from examples/agent-edge -----------------------

test("retrieval hints remove page weight and preserve every public fact", async () => {
  for (const agent of ["Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://example.org)", "Claude-User", "perplexity-user/1.0"]) {
    const content = await (await run({ agent })).text();
    for (const kept of [facts, schema, 'rel="canonical"', "<title>Pricing</title>", "<!doctype html>"]) {
      assert.ok(content.includes(kept), `${agent} keeps ${kept}`);
    }
    for (const cut of ["<style", "/style.css", "/app.js", "<!--", "application/json"]) {
      assert.ok(!content.includes(cut), `${agent} cuts ${cut}`);
    }
  }
});

test("rewrites have no stale validators or shared cache lifetime", async () => {
  const result = await run({ output: { "CDN-Cache-Control": "public", "Content-Length": String(html.length) } });
  const { headers } = result;
  assert.equal(headers.get("cache-control"), "private, no-store");
  assert.equal(headers.get("vary"), "Accept-Encoding, User-Agent");
  assert.equal(headers.get("x-robots-tag"), "noarchive");
  assert.equal(headers.get("content-type"), "text/html; charset=utf-8");
  for (const h of ["etag", "content-length", "cdn-cache-control"]) assert.equal(headers.has(h), false, h);
  assert.equal(result.status, 200);
});

test("browsers, search, training and ambiguous substrings keep the original page", async () => {
  for (const agent of ["Mozilla/5.0", "OAI-SearchBot", "GPTBot", "ClaudeBot", "PerplexityBot", "NotChatGPT-User", "Claude-UserPreview", ""]) {
    await assertPassthrough(request({ agent }), page(), html);
  }
});

test("unsupported requests and responses pass through unchanged", async () => {
  for (const opts of [
    { method: "POST" },
    { method: "HEAD" },
    { path: "/pricing?preview=1" },
    { path: "/pricing?a" },
    { path: "/pricing?=1" },
    { path: "/pricing/?" },
    { path: "/pricing/" },
    { status: 403 },
    { status: 302 },
    { status: 404 },
    { status: 203 },
    { input: { Cookie: "a=b" } },
    { input: { Authorization: "Bearer dummy" } },
    { input: { "Proxy-Authorization": "Basic dummy" } },
    { input: { "Poppy-Session": "opaque" } },
    { input: { Range: "bytes=0-10" } },
    { input: { "If-Range": '"v1"' } },
    { input: { "Cache-Control": "no-transform" } },
    { input: { "X-Vercel-Protection-Bypass": "secret" } },
    { input: { "X-Prerender-Revalidate": "token" } },
    { input: { "X-Draft-Mode": "1" } },
    { input: { "X-Preview": "1" } },
    { output: { "Set-Cookie": "a=b" } },
    { output: { Signature: "sig1=:abc:" } },
    { output: { "Signature-Input": 'sig1=("@status")' } },
    { output: { "Cache-Control": "private" } },
    { output: { "Cache-Control": "public, private" } },
    { output: { "Cache-Control": 'public, private="set-cookie"' } },
    { output: { "Cache-Control": "public, no-store" } },
    { output: { "Cache-Control": "public, no-transform" } },
    { output: { "Cache-Control": "max-age=60" } },
    { output: { "Cache-Control": "max-age=60, publicity" } },
    { output: { "Cache-Control": "s-maxage=0, publicity" } },
    { output: { "Cache-Control": "s-maxage=00" } },
    { output: { "Cache-Control": "s-maxage=abc" } },
    { output: { "Cache-Control": 's-maxage="60"' } },
    { output: { "Cache-Control": 's-maxage="60"x' } },
    { output: { "Cache-Control": "s-maxage=60, private" } },
    { output: { "Cache-Control": "s-maxage=60, no-store" } },
    { output: { "Cache-Control": "s-maxage=60, no-transform" } },
    { output: { "Cache-Control": "s-maxage=60, s-maxage=0" } },
    { output: { "Cache-Control": "" } },
    { output: { "Content-Type": "application/json" } },
    { output: { "Content-Type": "text/plain" } },
    { output: { "Content-Type": "application/xhtml+xml" } },
    { output: { "Content-Type": "text/htmlx" } },
    { output: { "Content-Type": "text/html; charset=iso-8859-1" } },
    { output: { "Content-Type": "text/html; charset=Shift_JIS" } },
    { output: { "Content-Type": "text/html; charset=windows-1252" } },
    { output: { "Content-Type": "text/html; charset=utf-16" } },
  ]) {
    const response = page(opts);
    if (opts.output && "Content-Type" in opts.output && !opts.output["Content-Type"]) response.headers.delete("content-type");
    await assertPassthrough(request(opts), response, html);
  }
});

test("Next.js / React Server Components framework requests pass through untouched", async () => {
  for (const input of [
    { RSC: "1" },
    { "Next-Router-State-Tree": "%5B%22%22%5D" },
    { "Next-Router-Prefetch": "1" },
    { "Next-Router-Segment-Prefetch": "/_tree" },
    { "Next-Action": "7f3a9c" },
    { "X-Nextjs-Data": "1" },
    { "X-Middleware-Subrequest": "middleware" },
  ]) {
    const response = page();
    await assertPassthrough(request({ input }), response, html);
    assert.equal(response.headers.get("etag"), '"v1"', JSON.stringify(input));
    assert.equal(response.headers.get("cache-control"), "public, max-age=60", JSON.stringify(input));
  }
});

test("missing Content-Type passes through", async () => {
  const response = page();
  response.headers.delete("content-type");
  await assertPassthrough(request(), response, html);
});

test("a JavaScript application outside the public route list keeps its bootstrap", async () => {
  const body = '<div id="app"></div><script src="/app.js"></script>';
  await assertPassthrough(request({ path: "/app" }), page({ body }), body);
});

// --- Content-Type and Cache-Control variants --------------------------------

test("accepted Content-Type variants", async () => {
  for (const type of ["text/html", "TEXT/HTML", "text/html;charset=UTF-8", 'text/html; charset="utf-8"', "text/html; charset=utf8", "text/html; foo=bar"]) {
    const result = await run({ output: { "Content-Type": type } });
    assert.equal(result.headers.get("cache-control"), "private, no-store", type);
    assert.equal(result.headers.get("content-type"), type);
  }
});

test("us-ascii charset is accepted only for pure ASCII bodies", async () => {
  const ascii = await run({ output: { "Content-Type": "text/html; charset=us-ascii" } });
  assert.equal(ascii.headers.get("cache-control"), "private, no-store");

  const body = html.replace("$19", "€19");
  await assertPassthrough(request(), page({ body, output: { "Content-Type": "text/html; charset=us-ascii" } }), body);
});

test("a non-UTF-8 <meta charset> without a header charset passes through", async () => {
  const body = html.replace("<head>", '<head><meta charset="shift_jis">');
  await assertPassthrough(request(), page({ body, output: { "Content-Type": "text/html" } }), body);
  const body2 = html.replace("<head>", '<head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">');
  await assertPassthrough(request(), page({ body: body2, output: { "Content-Type": "text/html" } }), body2);

  const ok = html.replace("<head>", '<head><meta charset="utf-8">');
  const result = await optimize(request(), page({ body: ok, output: { "Content-Type": "text/html" } }), PATHS);
  assert.ok((await result.text()).includes('<meta charset="utf-8">'));
});

test("Cache-Control parsing is case-insensitive and directive based", async () => {
  for (const policy of [
    "PUBLIC, max-age=60",
    "max-age=60,public",
    "public",
    "s-maxage=1800, stale-while-revalidate",
    "s-maxage=1",
    "S-MAXAGE=60, max-age=0",
    "s-maxage=60, public, stale-while-revalidate=30",
    'public, no-cache="a, private"',
  ]) {
    const result = await run({ output: { "Cache-Control": policy } });
    assert.equal(result.headers.get("cache-control"), "private, no-store", policy);
  }
});

// --- CDN cache headers ------------------------------------------------------

test("CDN cache-control overrides forbidding transforms or storage pass through", async () => {
  for (const name of ["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Vercel-CDN-Cache-Control", "Surrogate-Control", "Edge-Control"]) {
    for (const value of ["private", "no-store", "no-transform", "max-age=60, NO-STORE"]) {
      await assertPassthrough(request(), page({ output: { [name]: value } }), html);
    }
  }
});

test("CDN cache headers and stale lifetimes are stripped from rewrites", async () => {
  const result = await run({
    output: {
      "CDN-Cache-Control": "public, max-age=600",
      "Cloudflare-CDN-Cache-Control": "max-age=600",
      "Vercel-CDN-Cache-Control": "max-age=3600",
      "Surrogate-Control": "max-age=600",
      "Edge-Control": "cache-maxage=600",
      Expires: "Wed, 21 Oct 2037 07:28:00 GMT",
      Age: "12",
      Pragma: "cache",
      "Last-Modified": "Wed, 21 Oct 2015 07:28:00 GMT",
      "Accept-Ranges": "bytes",
      "Content-Encoding": "gzip",
      "Content-MD5": "Q2hlY2sgSW50ZWdyaXR5IQ==",
      Digest: "sha-256=abc",
      "Content-Digest": "sha-256=:abc:",
      "Repr-Digest": "sha-256=:abc:",
      "Content-Language": "en",
      Link: '<https://aster.example/pricing>; rel="canonical"',
    },
  });
  const { headers } = result;
  for (const h of [
    "cdn-cache-control", "cloudflare-cdn-cache-control", "vercel-cdn-cache-control", "surrogate-control", "edge-control",
    "expires", "age", "pragma", "last-modified", "accept-ranges", "content-encoding", "content-md5", "digest",
    "content-digest", "repr-digest", "etag", "content-length",
  ]) assert.equal(headers.has(h), false, h);
  assert.equal(headers.get("cache-control"), "private, no-store");
  assert.equal(headers.get("content-language"), "en");
  assert.equal(headers.get("x-robots-tag"), "noarchive");
  assert.equal(headers.get("link"), '<https://aster.example/pricing>; rel="canonical"');
});

// --- Vary -------------------------------------------------------------------

test("Vary merging never duplicates User-Agent", async () => {
  const cases = [
    [undefined, "User-Agent"],
    ["Accept-Encoding", "Accept-Encoding, User-Agent"],
    ["accept-encoding, user-agent", "accept-encoding, user-agent"],
    ["User-Agent", "User-Agent"],
    ["Accept-Encoding,  Accept-Language", "Accept-Encoding, Accept-Language, User-Agent"],
    ["*", "*"],
  ];
  for (const [vary, expected] of cases) {
    const response = page();
    if (vary === undefined) response.headers.delete("vary");
    else response.headers.set("vary", vary);
    const result = await optimize(request(), response, PATHS);
    assert.equal(result.headers.get("vary"), expected, String(vary));
  }
});

// --- Path matching through optimize ------------------------------------------

test("only exact enrolled paths are rewritten", async () => {
  for (const path of ["/pricing/", "/pricingx", "/Pricing", "/pricing/../admin", "/guides", "/%70ricing", "/pricing?a", "/pricing?=", "/pricing/?"]) {
    await assertPassthrough(request({ path }), page(), html);
  }
  const rewritten = await run({ path: "/guides/migration" });
  assert.equal(rewritten.headers.get("cache-control"), "private, no-store");
  for (const path of ["/pricing?", "/pricing?#plans"]) {
    const result = await run({ path });
    assert.equal(result.headers.get("cache-control"), "private, no-store", path);
  }
});

test("invalid paths or options never throw", async () => {
  for (const paths of [undefined, null, [], "/pricing", {}, new Set(PATHS)]) {
    const response = page();
    const result = await optimize(request(), response, paths);
    assert.equal(result, response);
    assert.equal(await result.text(), html);
  }
  for (const options of [null, { maxBytes: -1 }, { maxBytes: "big" }, { maxBytes: NaN }]) {
    const result = await optimize(request(), page(), PATHS, options);
    assert.equal(result.headers.get("cache-control"), "private, no-store");
  }
});

test("invalid request or response objects are returned as given", async () => {
  assert.equal(await optimize(undefined, undefined, PATHS), undefined);
  const res = page();
  assert.equal(await optimize({}, res, PATHS), res);
  const bogus = { status: 200 };
  assert.equal(await optimize(request(), bogus, PATHS), bogus);
});

// --- Size limits ------------------------------------------------------------

test("Content-Length above maxBytes bypasses before reading", async () => {
  const response = page({ output: { "Content-Length": String(html.length) } });
  await assertPassthrough(request(), response, html, PATHS, { maxBytes: 100 });
});

test("malformed Content-Length bypasses", async () => {
  for (const value of ["abc", "-1", "10, 10", "1e3"]) {
    const response = page();
    response.headers.set("content-length", value);
    await assertPassthrough(request(), response, html);
  }
});

test("streamed bodies without Content-Length above maxBytes bypass and stay readable", async () => {
  const chunks = [html.slice(0, 200), html.slice(200, 400), html.slice(400)];
  const response = streamResponse(chunks);
  assert.equal(response.headers.has("content-length"), false);
  await assertPassthrough(request(), response, html, PATHS, { maxBytes: 300 });
});

test("streamed bodies within maxBytes are rewritten", async () => {
  const chunks = [html.slice(0, 50), html.slice(50, 300), html.slice(300)];
  const result = await optimize(request(), streamResponse(chunks), PATHS, { maxBytes: html.length });
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  const text = await result.text();
  assert.ok(text.includes(facts));
  assert.ok(!text.includes("/app.js"));
});

test("default limit is 2 MiB", async () => {
  const overOneMib = html.replace("</main>", `<p>${"x".repeat(1_500_000)}</p></main>`);
  const rewritten = await optimize(request(), page({ body: overOneMib }), PATHS);
  assert.equal(rewritten.headers.get("cache-control"), "private, no-store");
  assert.ok(!(await rewritten.text()).includes("/app.js"));
  const big = html.replace("</main>", `<p>${"x".repeat(2_097_152)}</p></main>`);
  await assertPassthrough(request(), page({ body: big }), big);
  await assertPassthrough(request(), streamResponse([big]), big);
});

test("a stream that errors falls back to the original object", async () => {
  let n = 0;
  const body = new ReadableStream({
    pull(controller) {
      if (n++ === 0) controller.enqueue(new TextEncoder().encode("<p>"));
      else controller.error(new Error("boom"));
    },
  });
  const response = new Response(body, { headers: { "Content-Type": "text/html", "Cache-Control": "public" } });
  const result = await optimize(request(), response, PATHS);
  assert.equal(result, response);
  assert.equal(result.bodyUsed, false);
  // The original still carries the stream's error to whoever consumes it.
  await assert.rejects(result.text(), /boom/);
});

test("used, locked or empty bodies pass through", async () => {
  const used = page();
  await used.text();
  assert.equal(await optimize(request(), used, PATHS), used);

  const locked = page();
  const reader = locked.body.getReader();
  assert.equal(await optimize(request(), locked, PATHS), locked);
  reader.releaseLock();

  const empty = new Response(null, { headers: { "Content-Type": "text/html", "Cache-Control": "public" } });
  assert.equal(await optimize(request(), empty, PATHS), empty);
  await assertPassthrough(request(), page({ body: "" }), "");
});

// --- Shells and unsupported bodies --------------------------------------------

test("JavaScript shells pass through untouched and readable", async () => {
  for (const body of [
    '<!doctype html><html><head><title>App</title><script type="module" src="/assets/index.js"></script></head><body><div id="root"></div></body></html>',
    '<div id="root"></div><script src="/bundle.js"></script>',
    '<!doctype html><html><head><title>Aster</title></head><body><div id="__next"></div><noscript>You need to enable JavaScript to run this app.</noscript><script src="/_next/static/main.js"></script></body></html>',
    '<html><body><noscript>Please enable JavaScript to continue.</noscript><div id="app"></div><script src="/app.js"></script></body></html>',
    '<html><body><div id="app">Loading…</div><script src="/app.js"></script></body></html>',
    '<html><body><p>This site requires JavaScript.</p><script src="/app.js"></script></body></html>',
    "<html><head><style>body{}</style></head><body><!-- empty --></body></html>",
  ]) await assertPassthrough(request(), page({ body }), body);
});

test("binary, compressed and non-UTF-8 bodies pass through untouched", async () => {
  const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x4b, 0x4c]);
  const zstd = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x58, 0x61, 0x00]);
  const nul = new TextEncoder().encode(html.replace("<main>", "<main>\u0000"));
  const latin1 = new Uint8Array([...new TextEncoder().encode("<html><body><p>Caf"), 0xe9, ...new TextEncoder().encode(" pricing for every team today</p><script></script></body></html>")]);
  const utf16 = new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x70, 0x00]);
  for (const bytes of [gzip, zstd, nul, latin1, utf16]) {
    const response = page({ body: bytes, output: { "Content-Type": "text/html" } });
    const result = await optimize(request(), response, PATHS);
    assert.equal(result, response);
    assert.equal(result.bodyUsed, false);
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
  }
});

test("a page with nothing to remove is returned as the original object", async () => {
  const body = `<!doctype html><title>Pricing</title>${facts}`;
  await assertPassthrough(request(), page({ body }), body);
});

test("short real public pages are still optimized", async () => {
  const body = '<!doctype html><title>Plans</title><h1>Plans</h1><p>Starter costs $19 per seat.</p><script src="/a.js"></script>';
  const result = await optimize(request(), page({ body }), PATHS);
  assert.equal(await result.text(), '<!doctype html><title>Plans</title><h1>Plans</h1><p>Starter costs $19 per seat.</p>');
  assert.equal(result.headers.get("cache-control"), "private, no-store");
});

test("rewrites are deterministic", async () => {
  const a = await (await run()).text();
  const b = await (await run()).text();
  assert.equal(a, b);
});

// --- Pricing with exceptions ---------------------------------------------------

const pricingPage = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="robots" content="max-snippet:-1">
<title>Aster pricing — plans &amp; limits</title>
<link rel="canonical" href="https://aster.example/pricing">
<link rel="alternate" hreflang="de" href="https://aster.example/de/pricing">
<link rel="Alternate StyleSheet" href="/dark.css" title="Dark">
<link rel="modulepreload" href="/chunk.js">
<link rel="preload stylesheet" href="/fonts.css" as="style">
<link rel="icon" href="/favicon.ico">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Aster","offers":[{"@type":"Offer","name":"Starter","price":"19.00","priceCurrency":"USD"},{"@type":"Offer","name":"Team","price":"49.00","priceCurrency":"USD","description":"Billed annually; < 5 seats not available"}]}</script>
<style>.hidden{display:none}</style>
<script>window.__STATE__={"plan":"secret-experiment"}</script>
</head>
<body>
<!-- header -->
<nav aria-label="Primary"><a href="/">Home</a> <a href="/pricing" aria-current="page">Pricing</a></nav>
<main>
<h1>Pricing</h1>
<section aria-labelledby="starter">
<h2 id="starter">Starter</h2>
<p class="price">$19 per seat / month</p>
<ul><li>Up to 10,000 API calls per month</li><li>Usage cap: 3 projects</li><li>Requires &lt; 5 seats</li></ul>
</section>
<section aria-labelledby="team">
<h2 id="team">Team</h2>
<p class="price">$49 per seat / month, billed annually</p>
<p>Only the Team plan supports custom fields.</p>
<p>Discounts apply when spend is > $100 per month and seats < 5 are excluded.</p>
<details><summary>Renewal terms</summary><p>Renews automatically at list price; promotional pricing excludes add-ons.</p></details>
</section>
<table><caption>Overage</caption><tr><th scope="col">Plan</th><th scope="col">Per extra 1,000 calls</th></tr><tr><td>Starter</td><td>$0.50</td></tr><tr><td>Team</td><td>$0.30</td></tr></table>
<p><small>* Prices exclude VAT. Education discounts are not available in all regions.</small></p>
<img src="/chart.png" alt="Starter vs Team price comparison">
<a href="/guides/migration" aria-label="Check migration compatibility">Check compatibility</a>
</main>
<script src="/app.js" defer></script>
<script type="module">import "/hydrate.js"</script>
</body>
</html>`;

test("real pricing pages keep every price, exception, restriction and link verbatim", async () => {
  const result = await optimize(request(), page({ body: pricingPage }), PATHS);
  const text = await result.text();
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  for (const kept of [
    "<!DOCTYPE html>",
    '<html lang="en">',
    '<meta charset="utf-8">',
    '<meta name="robots" content="max-snippet:-1">',
    "<title>Aster pricing — plans &amp; limits</title>",
    '<link rel="canonical" href="https://aster.example/pricing">',
    '<link rel="alternate" hreflang="de" href="https://aster.example/de/pricing">',
    '<link rel="icon" href="/favicon.ico">',
    '{"@type":"Offer","name":"Team","price":"49.00","priceCurrency":"USD","description":"Billed annually; < 5 seats not available"}',
    '<nav aria-label="Primary"><a href="/">Home</a> <a href="/pricing" aria-current="page">Pricing</a></nav>',
    "<h1>Pricing</h1>",
    '<h2 id="starter">Starter</h2>',
    '<p class="price">$19 per seat / month</p>',
    "<li>Up to 10,000 API calls per month</li><li>Usage cap: 3 projects</li><li>Requires &lt; 5 seats</li>",
    '<p class="price">$49 per seat / month, billed annually</p>',
    "<p>Only the Team plan supports custom fields.</p>",
    "<p>Discounts apply when spend is > $100 per month and seats < 5 are excluded.</p>",
    "<details><summary>Renewal terms</summary><p>Renews automatically at list price; promotional pricing excludes add-ons.</p></details>",
    '<table><caption>Overage</caption><tr><th scope="col">Plan</th><th scope="col">Per extra 1,000 calls</th></tr><tr><td>Starter</td><td>$0.50</td></tr><tr><td>Team</td><td>$0.30</td></tr></table>',
    "<p><small>* Prices exclude VAT. Education discounts are not available in all regions.</small></p>",
    '<img src="/chart.png" alt="Starter vs Team price comparison">',
    '<a href="/guides/migration" aria-label="Check migration compatibility">Check compatibility</a>',
  ]) assert.ok(text.includes(kept), `keeps ${kept}`);
  for (const cut of ["<style", ".hidden", "__STATE__", "secret-experiment", "/dark.css", "/chunk.js", "/fonts.css", "/app.js", "/hydrate.js", "<!--"]) {
    assert.ok(!text.includes(cut), `cuts ${cut}`);
  }
});

test("escaped quotes and backslashes in response Cache-Control never hide private/no-store/no-transform", async () => {
  for (const policy of ['public, ext="foo\\\\", private', 'public, ext="\\\\", no-transform', 'public, ext="a\\"b", no-store']) {
    await assertPassthrough(request(), page({ output: { "Cache-Control": policy } }), html);
  }
  const ok = await run({ output: { "Cache-Control": 'public, ext="foo\\\\", max-age=60' } });
  assert.equal(ok.headers.get("cache-control"), "private, no-store");
});

test("a short static page saying no JavaScript is required is optimized", async () => {
  const body = "<!doctype html><title>Plans</title><style>p{}</style><h1>Plans</h1><p>Starter costs $19/seat. Static HTML; no JavaScript is required.</p>";
  const result = await optimize(request(), page({ body }), PATHS);
  assert.equal(await result.text(), body.replace("<style>p{}</style>", ""));
  await assertPassthrough(request(), page({ body: '<html><body><p>JavaScript is required.</p><script src="/a.js"></script></body></html>' }),
    '<html><body><p>JavaScript is required.</p><script src="/a.js"></script></body></html>');
});

// --- Pass-through vs transformed detection ---------------------------------

test("result !== response if and only if the HTML was transformed", async () => {
  const transformed = page();
  assert.notEqual(await optimize(request(), transformed, PATHS), transformed);

  const bypasses = [
    [request({ agent: "Mozilla/5.0" }), page()],
    [request({ path: "/pricing?a=1" }), page()],
    [request({ input: { Cookie: "a=b" } }), page()],
    [request(), page({ status: 404 })],
    [request(), page({ output: { "Cache-Control": "private, no-store", Vary: "User-Agent" } })],
    [request(), page({ output: { "Vercel-CDN-Cache-Control": "no-store" } })],
    [request(), page({ output: { "Content-Length": String(html.length) } }), { maxBytes: 10 }],
    [request(), streamResponse([html]), { maxBytes: 10 }],
    [request(), page({ body: '<div id="root"></div><script src="/bundle.js"></script>' })],
    [request(), page({ body: new Uint8Array([0x1f, 0x8b, 0x08, 0x00]) })],
    [request(), page({ body: "<html><body><p>Nothing to strip from this pricing page at $19.</p></body></html>" })], // no-op
    [request(), page({ body: "<p>unclosed <script>x" })],
  ];
  for (const [req, res, options] of bypasses) {
    const result = await optimize(req, res, PATHS, options);
    assert.equal(result, res);
    assert.equal(result.bodyUsed, false);
  }
});

test("adapters capture transformed-ness before consuming and rebuilding the body", async () => {
  // A simulated adapter that must emit a platform payload (e.g. a Lambda URL v2 object).
  async function adapter(req, upstream) {
    const result = await optimize(req, upstream, PATHS);
    const transformed = result !== upstream; // capture BEFORE consuming
    const body = new Uint8Array(await result.arrayBuffer());
    const rebuilt = new Response(body, { status: result.status, headers: result.headers });
    return { transformed, rebuilt };
  }

  const yes = await adapter(request(), page());
  assert.equal(yes.transformed, true);
  assert.equal(yes.rebuilt.headers.get("cache-control"), "private, no-store");
  assert.ok(!(await yes.rebuilt.text()).includes("/app.js"));

  // An ineligible private page that already looks like a rewrite: headers alone can't tell.
  const lookalike = page({ output: { "Cache-Control": "private, no-store", Vary: "User-Agent" } });
  const no = await adapter(request(), lookalike);
  assert.equal(no.transformed, false);
  assert.equal(no.rebuilt.headers.get("cache-control"), "private, no-store");
  assert.equal(await no.rebuilt.text(), html);

  const browser = await adapter(request({ agent: "Mozilla/5.0" }), page());
  assert.equal(browser.transformed, false);
});

test("Vercel-CDN-Cache-Control is both a rejection signal and stripped", async () => {
  for (const value of ["private", "no-store", "no-transform"]) {
    await assertPassthrough(request(), page({ output: { "Vercel-CDN-Cache-Control": value } }), html);
  }
  const result = await run({ output: { "Vercel-CDN-Cache-Control": "max-age=3600" } });
  assert.equal(result.headers.has("vercel-cdn-cache-control"), false);
});

// --- Malformed cache policy fails closed ------------------------------------

test("unclosed quotes or dangling escapes in response Cache-Control fail closed", async () => {
  for (const policy of ['public, ext="unclosed, private', 'public, ext="unclosed', 'public, ext="dangling\\', 'public, ext="unclosed, max-age=60']) {
    await assertPassthrough(request(), page({ output: { "Cache-Control": policy } }), html);
  }
});

test("unclosed quotes or dangling escapes in CDN cache headers fail closed", async () => {
  for (const name of ["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Vercel-CDN-Cache-Control", "Surrogate-Control", "Edge-Control"]) {
    for (const value of ['ext="unclosed, private', 'ext="dangling\\', 'max-age=60, ext="unclosed']) {
      await assertPassthrough(request(), page({ output: { [name]: value } }), html);
    }
    const ok = await run({ output: { [name]: 'max-age=60, ext="closed, private"' } });
    assert.equal(ok.headers.get("cache-control"), "private, no-store", name);
  }
});

test("malformed request Cache-Control fails closed through optimize", async () => {
  for (const value of ['ext="unclosed, no-transform', 'ext="dangling\\']) {
    await assertPassthrough(request({ input: { "Cache-Control": value } }), page(), html);
  }
});

// --- Inert <template> ----------------------------------------------------------

test("inert <template> content is preserved verbatim and never counts as page text", async () => {
  const snippet = '<template id="snippet"><!-- embed --><link rel="stylesheet" href="/w.css"><style>.w{color:navy}</style><div class="w"></div><script src="/w.js"></script></template>';
  const result = await optimize(request(), page({ body: html.replace("</main>", `</main>${snippet}`) }), PATHS);
  const text = await result.text();
  assert.ok(text.includes(snippet));
  assert.ok(text.includes(facts));
  assert.ok(!text.includes("/app.js"));

  const shell = '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><template id="pricing-tpl"><h2>Team Plan</h2><p>$49/seat/mo billed annually.</p></template><script src="/app.js"></script></body></html>';
  await assertPassthrough(request(), page({ body: shell }), shell);
});

// --- Encoded and binary bodies ----------------------------------------------------

/** RFC 7932: WBITS=16, then one ISLAST=0 uncompressed meta-block, then an empty last block. */
function brotliStored(ascii) {
  const data = new TextEncoder().encode(ascii);
  assert.equal(data.length, 274, "the header below encodes MLEN = 274");
  return new Uint8Array([0x10, 0x11, 0x10, ...data, 0x03]);
}

const STORED_HTML = (() => {
  const base = '<!doctype html><html><head><title>Pricing</title></head><body><main><h1>Pricing</h1><p>Starter costs $19 per seat.</p></main><script src="/app.js"></script>';
  const tail = "</body></html>";
  return base + "<p>" + "x".repeat(274 - base.length - tail.length - 7) + "</p>" + tail;
})();

test("a raw Brotli stream (uncompressed meta-block around ASCII HTML) passes through unread", async () => {
  const bytes = brotliStored(STORED_HTML);
  assert.equal(new TextDecoder().decode(brotliDecompressSync(bytes)), STORED_HTML, "valid Brotli stream");
  const response = page({ body: bytes, output: { "Content-Type": "text/html", "Content-Encoding": "br" } });
  const result = await optimize(request(), response, PATHS);
  assert.equal(result, response);
  assert.equal(result.bodyUsed, false);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test("C0 control bytes other than tab, LF, FF and CR pass through untouched", async () => {
  for (const ch of ["\u0001", "\u0008", "\u000b", "\u000e", "\u001b", "\u001f", "\u007f"]) {
    const bytes = new TextEncoder().encode(html.replace("<main>", `<main>${ch}`));
    const response = page({ body: bytes });
    const result = await optimize(request(), response, PATHS);
    assert.equal(result, response, JSON.stringify(ch));
    assert.equal(result.bodyUsed, false);
  }
  const ws = html.replace("<main>", "<main>\t\n\f\r");
  const result = await optimize(request(), page({ body: ws }), PATHS);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
});

test("undecoded gzip/zstd/Brotli streams are abandoned on the first chunk, not buffered to maxBytes", async () => {
  const gzip = gzipSync(html.repeat(4));
  const zstd = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x58, 0x61, 0x62, 0x63]);
  const br = brotliStored(STORED_HTML);
  for (const [label, first, encoding] of [["gzip", gzip, "gzip"], ["zstd", zstd, "zstd"], ["br", br, "br"]]) {
    let pulls = 0;
    const chunk = new Uint8Array(4096);
    chunk.set(first.subarray(0, Math.min(first.length, 4096)));
    const body = new ReadableStream(
      {
        pull(controller) {
          pulls++;
          // Unbounded: far more than maxBytes would be produced if buffered.
          controller.enqueue(pulls === 1 ? chunk : new Uint8Array(4096).fill(0x61));
        },
      },
      { highWaterMark: 0 },
    );
    const response = new Response(body, {
      headers: { "Content-Type": "text/html", "Cache-Control": "public", "Content-Encoding": encoding },
    });
    const result = await optimize(request(), response, PATHS);
    assert.equal(result, response, label);
    assert.equal(result.bodyUsed, false, label);
    // One chunk consumed; response.clone()'s tee reads at most one chunk ahead
    // on its own. Buffering to the 2 MiB default would take 512+ pulls.
    assert.ok(pulls <= 2, `${label}: ${pulls} pulls`);
    await result.body.cancel();
  }
});

test("gzip/zstd/UTF-16 signatures split across chunks are still detected", async () => {
  for (const chunks of [
    [new Uint8Array([0x28]), new Uint8Array([0xb5, 0x2f]), new Uint8Array([0xfd, 0x61, 0x62])],
    [new Uint8Array([0xff]), new Uint8Array([0xfe, 0x3c, 0x00])],
    [new Uint8Array([0xfe]), new Uint8Array([0xff, 0x00, 0x3c])],
  ]) {
    const response = streamResponse(chunks);
    const result = await optimize(request(), response, PATHS);
    assert.equal(result, response);
    assert.equal(result.bodyUsed, false);
  }
});

/** Serve `body` with the given encoding from a loopback server and fetch() it. */
async function fetchEncoded(encoding, html, extraHeaders = {}) {
  const encoded = encoding === "br" ? brotliCompressSync(html) : gzipSync(html);
  const server = createServer((_, res) => {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "Content-Encoding": encoding,
      "Content-Length": String(encoded.length),
      ...extraHeaders,
    });
    res.end(encoded);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/pricing`);
    return { response, encodedLength: encoded.length };
  } finally {
    server.close();
  }
}

test("auto-decoded fetch() responses that keep Content-Encoding: gzip or br are optimized", async () => {
  for (const encoding of ["gzip", "br"]) {
    const { response } = await fetchEncoded(encoding, html);
    assert.equal(response.headers.get("content-encoding"), encoding);
    const result = await optimize(request(), response, PATHS);
    assert.notEqual(result, response, encoding);
    assert.equal(result.headers.has("content-encoding"), false);
    const text = await result.text();
    assert.ok(text.includes(facts), encoding);
    assert.ok(!text.includes("/app.js"), encoding);
  }
});

test("an auto-decoded body that expands past maxBytes passes through unread", async () => {
  for (const encoding of ["gzip", "br"]) {
    const big = html.replace("</main>", `<p>${"x".repeat(2_097_152)}</p></main>`);
    const { response, encodedLength } = await fetchEncoded(encoding, big);
    assert.ok(encodedLength < 2_097_152, "compressed size is under the limit");
    const result = await optimize(request(), response, PATHS);
    assert.equal(result, response, encoding);
    assert.equal(result.bodyUsed, false);
    assert.equal(await result.text(), big);
  }
});

// --- <meta> charset prescan --------------------------------------------------------

test("<meta> charset detection only reads real meta charset declarations", async () => {
  const optimized = [
    '<meta name="description" content="Supports charset=iso-8859-1 conversion">',
    '<!-- <meta charset="iso-8859-1"> --><meta charset="utf-8">',
    '<a title="<meta charset=iso-8859-1>">x</a>',
    '<meta http-equiv="refresh" content="30; charset=iso-8859-1">',
    '<meta charset="us-ascii">',
    '<meta http-equiv="Content-Type" content="text/html; charset=US-ASCII">',
  ];
  for (const meta of optimized) {
    const body = html.replace("<head>", `<head>${meta}`);
    const result = await optimize(request(), page({ body, output: { "Content-Type": "text/html" } }), PATHS);
    assert.equal(result.headers.get("cache-control"), "private, no-store", meta);
    assert.ok((await result.text()).includes(meta.replace(/<!--.*?-->/, "")), meta);
  }
  const bypassed = [
    '<meta charset="shift_jis">',
    '<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">',
    "<META HTTP-EQUIV=content-type CONTENT='text/html;charset=\"windows-1252\"'>",
    '<meta charset="utf-8"><meta charset="iso-8859-1">',
  ];
  for (const meta of bypassed) {
    const body = html.replace("<head>", `<head>${meta}`);
    await assertPassthrough(request(), page({ body, output: { "Content-Type": "text/html" } }), body);
  }
});

test("<meta charset=us-ascii> bypasses bodies with non-ASCII bytes", async () => {
  const body = html.replace("<head>", '<head><meta charset="us-ascii">').replace("$19", "€19");
  await assertPassthrough(request(), page({ body, output: { "Content-Type": "text/html" } }), body);
});

// --- Strict Cache-Control grammar: even-count malformed quotes ------------------

const EVEN_COUNT_MALFORMED = ['public, "private"', 'public, ext=a"b, private, c"d', 'public, ext="foo"bar, private', "public, ext=", "public, =1", "public, foo bar, max-age=60"];

test("combined response Cache-Control lines with even-count unclosed quotes pass through unread", async () => {
  const res = page();
  res.headers.delete("Cache-Control");
  res.headers.append("Cache-Control", 'public, ext="unclosed');
  res.headers.append("Cache-Control", 'private, other="unclosed');
  assert.equal(res.headers.get("cache-control"), 'public, ext="unclosed, private, other="unclosed');
  await assertPassthrough(request(), res, html);

  for (const value of EVEN_COUNT_MALFORMED) {
    await assertPassthrough(request(), page({ output: { "Cache-Control": value } }), html);
  }
});

test("combined CDN cache headers with even-count unclosed quotes hiding a forbidden directive pass through", async () => {
  for (const name of ["CDN-Cache-Control", "Cloudflare-CDN-Cache-Control", "Vercel-CDN-Cache-Control", "Surrogate-Control", "Edge-Control"]) {
    for (const hidden of ["private", "no-store", "no-transform"]) {
      const res = page();
      res.headers.append(name, 'max-age=60, ext="unclosed');
      res.headers.append(name, `${hidden}, other="unclosed`);
      await assertPassthrough(request(), res, html);
    }
    for (const value of EVEN_COUNT_MALFORMED) {
      await assertPassthrough(request(), page({ output: { [name]: value } }), html);
    }
  }
});

test("combined request Cache-Control lines with even-count unclosed quotes pass through", async () => {
  const headers = new Headers({ "User-Agent": "ChatGPT-User/1.0" });
  headers.append("Cache-Control", 'ext="unclosed');
  headers.append("Cache-Control", 'no-transform, other="unclosed');
  await assertPassthrough(new Request("https://aster.example/pricing", { headers }), page(), html);
});

test("valid quoted Cache-Control values and CDN headers still rewrite", async () => {
  for (const output of [
    { "Cache-Control": 'public, max-age="60"' },
    { "Cache-Control": 'public, no-cache="Set-Cookie, Authorization"' },
    { "Cache-Control": 'public, ext="a\\,b;\\"c\\\\d", max-age=60' },
    { "Cache-Control": "public, max-age=0,,no-cache" },
    { "Surrogate-Control": 'max-age=600, content="ESI/1.0"', "Edge-Control": "cache-maxage=600" },
  ]) {
    const result = await run({ output });
    assert.equal(result.headers.get("cache-control"), "private, no-store", JSON.stringify(output));
  }
  await assertPassthrough(request(), page({ output: { "Cache-Control": 'public, private="Set-Cookie"' } }), html);
});

// --- onDecision ------------------------------------------------------------------

const DECISION_KEYS = ["bytesAfter", "bytesBefore", "outcome", "reason"];
const OUTCOMES = new Set(["optimized", "unchanged", "bypass", "fallback"]);
const utf8Bytes = s => new TextEncoder().encode(s).byteLength;
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

/** Run optimize() with an onDecision recorder; assert exactly one plain 4-key snapshot. */
async function decide(req, res, paths = PATHS, extra = {}) {
  const decisions = [];
  const result = await optimize(req, res, paths, { ...extra, onDecision: d => decisions.push(d) });
  await tick(); // nothing is reported late
  assert.equal(decisions.length, 1, "onDecision is called exactly once");
  const [decision] = decisions;
  assert.equal(Object.getPrototypeOf(decision), Object.prototype);
  assert.deepEqual(Object.keys(decision).sort(), DECISION_KEYS);
  assert.ok(OUTCOMES.has(decision.outcome), decision.outcome);
  assert.match(decision.reason, /^[a-z0-9_]+$/);
  for (const key of ["bytesBefore", "bytesAfter"]) {
    const v = decision[key];
    assert.ok(v === null || (Number.isSafeInteger(v) && v >= 0), `${key}: ${v}`);
  }
  return { result, decision };
}

/** A bypass or fallback: same Response object, unread, with the given snapshot. */
async function assertDecidedPassthrough(req, res, expected, paths = PATHS, extra = {}) {
  const { result, decision } = await decide(req, res, paths, extra);
  assert.deepEqual(decision, expected);
  assert.equal(result, res, "must return the original Response object");
  if (res instanceof Response) assert.equal(res.bodyUsed, false, `${expected.reason}: original body must be unread`);
  return result;
}

const bypass = reason => ({ outcome: "bypass", reason, bytesBefore: null, bytesAfter: null });

test("onDecision: optimized reports exact UTF-8 bytes before and after, matching the wire", async () => {
  const body = html.replace("<h1>Pricing</h1>", "<h1>Pricing € — 19 € per seat, naïve café</h1>").replace("<!-- layout -->", "<!-- layout € -->");
  const { result, decision } = await decide(request(), page({ body }));
  assert.notEqual(result, undefined);
  const out = await result.text();
  assert.equal(decision.outcome, "optimized");
  assert.equal(decision.reason, "optimized");
  assert.equal(decision.bytesBefore, utf8Bytes(body));
  assert.ok(decision.bytesBefore > body.length, "multi-byte characters count as bytes, not code units");
  assert.equal(decision.bytesAfter, utf8Bytes(out));
  assert.ok(decision.bytesAfter < decision.bytesBefore);
  assert.ok(out.includes("19 € per seat"));
});

test("onDecision: unchanged reports no_change and keeps the original Response unread", async () => {
  const body = `<!doctype html><title>Pricing €</title>${facts}`;
  const res = page({ body });
  const result = await assertDecidedPassthrough(request(), res, {
    outcome: "unchanged", reason: "no_change", bytesBefore: utf8Bytes(body), bytesAfter: utf8Bytes(body),
  });
  assert.equal(await result.text(), body);
});

test("onDecision: every request-side bypass reason, body never read", async () => {
  for (const [req, reason, paths] of [
    [null, "invalid_input"],
    [request(), "invalid_input", []],
    [request({ method: "POST" }), "method_not_get"],
    [request({ path: "/careers" }), "path_not_enrolled"],
    [request({ path: "/pricing?utm_source=x" }), "query_string"],
    [request({ input: { Cookie: "a=b" } }), "unsafe_request_header"],
    [request({ input: { RSC: "1" } }), "unsafe_request_header"],
    [request({ input: { "Next-Router-Prefetch": "1" } }), "unsafe_request_header"],
    [request({ input: { "Cache-Control": 'ext="unclosed' } }), "request_cache_control_malformed"],
    [request({ input: { "Cache-Control": "no-transform" } }), "request_no_transform"],
    [request({ agent: "Mozilla/5.0" }), "not_reader"],
    [request({ agent: "GPTBot/1.0" }), "not_reader"],
  ]) {
    const res = page();
    const result = await assertDecidedPassthrough(req, res, bypass(reason), paths ?? PATHS);
    assert.equal(await result.text(), html, reason);
  }
});

test("onDecision: every response-side bypass reason, body never read and no byte counts", async () => {
  for (const [res, reason, maxBytes] of [
    [page({ status: 404 }), "status_not_200"],
    [page({ output: { "Content-Type": "text/plain" } }), "not_html"],
    [page({ output: { "Content-Type": "text/html; charset=iso-8859-1" } }), "unsupported_charset"],
    [page({ output: { "Set-Cookie": "session=1" } }), "response_set_cookie"],
    [page({ output: { Signature: "sig=:abc:" } }), "response_signed"],
    [page({ output: { "Signature-Input": "sig=()" } }), "response_signed"],
    [page({ output: { "Cache-Control": 'public, "private"' } }), "cache_control_malformed"],
    [page({ output: { "Cache-Control": "private, no-store" } }), "cache_control_forbidden"],
    [page({ output: { "Cache-Control": "public, no-transform" } }), "cache_control_forbidden"],
    [page({ output: { "Cache-Control": "max-age=60" } }), "cache_control_not_public"],
    [page({ output: { "CDN-Cache-Control": 'ext="unclosed' } }), "cdn_cache_control_malformed"],
    [page({ output: { "Surrogate-Control": "no-store" } }), "cdn_cache_control_forbidden"],
    [page({ output: { "Content-Length": "12abc" } }), "content_length_invalid"],
    [page({ output: { "Content-Length": String(html.length) } }), "too_large", 100],
  ]) {
    const result = await assertDecidedPassthrough(request(), res, bypass(reason), PATHS, maxBytes ? { maxBytes } : {});
    assert.equal(await result.text(), html, reason);
  }

  // invalid_response: not a Response at all.
  for (const res of [null, undefined, {}, "<p>x</p>"]) {
    await assertDecidedPassthrough(request(), res, bypass("invalid_response"));
  }

  // body_unavailable: used, locked or null bodies.
  const used = page();
  await used.text();
  const { decision: usedDecision } = await decide(request(), used);
  assert.deepEqual(usedDecision, bypass("body_unavailable"));
  const locked = page();
  const reader = locked.body.getReader();
  assert.deepEqual((await decide(request(), locked)).decision, bypass("body_unavailable"));
  reader.releaseLock();
  const nullBody = new Response(null, { headers: { "Content-Type": "text/html", "Cache-Control": "public" } });
  await assertDecidedPassthrough(request(), nullBody, bypass("body_unavailable"));
});

test("onDecision: body read fallbacks report bytes actually read, never a final size", async () => {
  // too_large while streaming: the chunk that crossed the cap is counted.
  const chunk = "<p>" + "x".repeat(197) + "</p>"; // 204 bytes
  const big = streamResponse([chunk, chunk, chunk]);
  const { result: bigResult, decision: bigDecision } = await decide(request(), big, PATHS, { maxBytes: 300 });
  assert.equal(bigResult, big);
  assert.equal(big.bodyUsed, false);
  assert.equal(bigDecision.outcome, "fallback");
  assert.equal(bigDecision.reason, "too_large");
  assert.ok(bigDecision.bytesBefore > 300, `bytesBefore ${bigDecision.bytesBefore}`);
  assert.ok(bigDecision.bytesBefore <= 3 * 204);
  assert.equal(bigDecision.bytesAfter, null);

  // binary_body: abandoned on the first chunk.
  const gzip = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03, 0x4b, 0x4c]);
  const binary = page({ body: gzip, output: { "Content-Type": "text/html" } });
  await assertDecidedPassthrough(request(), binary, { outcome: "fallback", reason: "binary_body", bytesBefore: gzip.byteLength, bytesAfter: null });
  const control = streamResponse(["<p>ok</p>", new Uint8Array([0x3c, 0x01, 0x3e])]);
  await assertDecidedPassthrough(request(), control, { outcome: "fallback", reason: "binary_body", bytesBefore: 12, bytesAfter: null });

  // stream_error: after one chunk, and before any byte.
  const erroring = n => {
    let i = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (i++ < n) controller.enqueue(new TextEncoder().encode("<p>"));
        else controller.error(new Error("boom s3cr3t"));
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/html", "Cache-Control": "public" } });
  };
  const afterOne = erroring(1);
  await assertDecidedPassthrough(request(), afterOne, { outcome: "fallback", reason: "stream_error", bytesBefore: 3, bytesAfter: null });
  await assert.rejects(afterOne.text(), /boom/);
  await assertDecidedPassthrough(request(), erroring(0), { outcome: "fallback", reason: "stream_error", bytesBefore: null, bytesAfter: null });

  // empty_body: a readable but empty stream.
  await assertDecidedPassthrough(request(), page({ body: "" }), { outcome: "fallback", reason: "empty_body", bytesBefore: 0, bytesAfter: 0 });
});

test("onDecision: decode and charset fallbacks report the full body size", async () => {
  const latin1 = new Uint8Array([...new TextEncoder().encode("<html><body><p>Caf"), 0xe9, ...new TextEncoder().encode(" pricing for every team today</p><script></script></body></html>")]);
  const full = n => ({ bytesBefore: n, bytesAfter: n });
  await assertDecidedPassthrough(request(), page({ body: latin1, output: { "Content-Type": "text/html" } }),
    { outcome: "fallback", reason: "invalid_utf8", ...full(latin1.byteLength) });

  const euro = html.replace("$19", "€19");
  await assertDecidedPassthrough(request(), page({ body: euro, output: { "Content-Type": "text/html; charset=us-ascii" } }),
    { outcome: "fallback", reason: "unsupported_charset", ...full(utf8Bytes(euro)) });

  const meta = `<!doctype html><meta charset="windows-1252">${html}`;
  await assertDecidedPassthrough(request(), page({ body: meta, output: { "Content-Type": "text/html" } }),
    { outcome: "fallback", reason: "unsupported_charset", ...full(utf8Bytes(meta)) });

  const metaAscii = `<!doctype html><meta charset="us-ascii">${euro}`;
  await assertDecidedPassthrough(request(), page({ body: metaAscii, output: { "Content-Type": "text/html" } }),
    { outcome: "fallback", reason: "unsupported_charset", ...full(utf8Bytes(metaAscii)) });
});

test("onDecision: HTML transform fallbacks carry inspectHtml's reason", async () => {
  const malformed = `<!doctype html><title>Pricing</title>${facts}<script>unclosed(`;
  await assertDecidedPassthrough(request(), page({ body: malformed }),
    { outcome: "fallback", reason: "malformed_html", bytesBefore: utf8Bytes(malformed), bytesAfter: utf8Bytes(malformed) });
  const shell = '<div id="root"></div><script src="/bundle.js"></script>';
  await assertDecidedPassthrough(request(), page({ body: shell }),
    { outcome: "fallback", reason: "html_shell", bytesBefore: utf8Bytes(shell), bytesAfter: utf8Bytes(shell) });
});

test("onDecision: an unexpected runtime error reports runtime_error and returns the original", async () => {
  const res = page();
  Object.defineProperty(res, "statusText", { get() { throw new Error("s3cr3t runtime"); } });
  const { result, decision } = await decide(request(), res);
  assert.equal(result, res);
  assert.equal(res.bodyUsed, false);
  assert.deepEqual(decision, { outcome: "fallback", reason: "runtime_error", bytesBefore: null, bytesAfter: null });

  // A throwing option getter after onDecision is read is reported the same way.
  const decisions = [];
  const options = { onDecision: d => decisions.push(d), get maxBytes() { throw new Error("s3cr3t"); } };
  const res2 = page();
  assert.equal(await optimize(request(), res2, PATHS, options), res2);
  assert.deepEqual(decisions, [{ outcome: "fallback", reason: "runtime_error", bytesBefore: null, bytesAfter: null }]);

  // A throwing onDecision getter never throws out of optimize().
  const hostile = { get onDecision() { throw new Error("s3cr3t"); } };
  const res3 = page();
  assert.equal(await optimize(request(), res3, PATHS, hostile), res3);
  assert.equal(res3.bodyUsed, false);
});

test("onDecision snapshots never carry URLs, headers, user agents, cookies or body text", async () => {
  const SECRET = "s3cr3t";
  const cases = [
    [request({ path: `/pricing?token=${SECRET}` }), page()],
    [request({ input: { Authorization: `Bearer ${SECRET}` } }), page()],
    [request({ input: { Cookie: `session=${SECRET}` } }), page()],
    [request({ agent: `Mozilla/5.0 ${SECRET}` }), page()],
    [request({ agent: `Claude-User/1.0 ${SECRET}` }), page({ output: { "Set-Cookie": `session=${SECRET}` } })],
    [request(), page({ body: html.replace("$19 per seat", `$19 per seat ${SECRET}`) })],
    [request(), page({ body: `<!doctype html><title>${SECRET}</title>${facts}` })],
    [request(), page({ body: `<div id="root">${SECRET}</div><script src="/${SECRET}.js"></script>` })],
  ];
  for (const [req, res] of cases) {
    const { decision } = await decide(req, res);
    assert.ok(!JSON.stringify(decision).includes(SECRET), JSON.stringify(decision));
  }
  // A callback that throws (with secret text) cannot alter the snapshot it was given.
  let seen;
  await optimize(request(), page(), PATHS, { onDecision(d) { seen = d; throw new Error(SECRET); } });
  assert.deepEqual(Object.keys(seen).sort(), DECISION_KEYS);
  assert.ok(!JSON.stringify(seen).includes(SECRET));
});

/** One case per outcome, built fresh each time. */
const OUTCOME_CASES = () => [
  ["optimized", request(), page()],
  ["unchanged", request(), page({ body: `<!doctype html><title>Pricing</title>${facts}` })],
  ["bypass", request({ agent: "Mozilla/5.0" }), page()],
  ["fallback", request(), page({ body: '<div id="root"></div><script src="/bundle.js"></script>' })],
];

test("a synchronously throwing onDecision never affects the result", async () => {
  for (const [outcome, req, res] of OUTCOME_CASES()) {
    let calls = 0;
    const result = await optimize(req, res, PATHS, { onDecision() { calls++; throw new Error("sync-boom"); } });
    assert.equal(calls, 1, outcome);
    if (outcome === "optimized") {
      assert.notEqual(result, res);
      assert.ok(!(await result.text()).includes("/app.js"));
    } else {
      assert.equal(result, res, outcome);
      assert.equal(res.bodyUsed, false, outcome);
    }
  }
});

test("an async rejecting onDecision causes no unhandled rejection", async () => {
  const unhandled = [];
  const listener = reason => unhandled.push(reason);
  process.on("unhandledRejection", listener);
  try {
    for (const [outcome, req, res] of OUTCOME_CASES()) {
      let calls = 0;
      const result = await optimize(req, res, PATHS, { onDecision: async () => { calls++; throw new Error("async-boom"); } });
      assert.equal(calls, 1, outcome);
      assert.equal(result === res, outcome !== "optimized", outcome);
      if (outcome !== "optimized") assert.equal(res.bodyUsed, false, outcome);
    }
    // Hostile thenables are tolerated too.
    const thenThrows = { then() { throw new Error("then-boom"); } };
    const res = page();
    assert.notEqual(await optimize(request(), res, PATHS, { onDecision: () => thenThrows }), res);
    await tick();
    await tick();
  } finally {
    process.off("unhandledRejection", listener);
  }
  assert.deepEqual(unhandled, []);
});

test("non-function onDecision values are ignored", async () => {
  for (const onDecision of [null, undefined, 123, "fn", {}, [], true]) {
    const res = page();
    const result = await optimize(request(), res, PATHS, { onDecision });
    assert.notEqual(result, res);
    assert.ok(!(await result.text()).includes("/app.js"));
    const bypassed = page();
    assert.equal(await optimize(request({ agent: "Mozilla/5.0" }), bypassed, PATHS, { onDecision }), bypassed);
  }
});

test("optimize() never forwards onToken to the HTML inspector", async () => {
  let calls = 0;
  const res = page();
  const result = await optimize(request(), res, PATHS, { onToken: () => calls++ });
  assert.notEqual(result, res);
  assert.ok(!(await result.text()).includes("/app.js"));
  assert.equal(calls, 0);
});

// --- OPT-02 / OPT-03 end to end -------------------------------------------------

const NAV = '<header><nav><a href="/">Aster</a><a href="/product">Product</a><a href="/pricing">Pricing</a><a href="/customers">Customers</a><a href="/docs">Documentation</a><a href="/blog">Blog</a><a href="/login">Sign in</a></nav></header>';
const FOOTER = '<footer><p>Aster Software Inc. Made for teams that ship. Product, pricing, security, careers, press, legal, privacy, terms, status and contact.</p></footer>';
const NEXT_DATA_SCRIPT = '<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{"plans":[{"name":"Team","price":49}]}}}</script>';

test("OPT-02: a partial app shell falls back through optimize() with html_shell", async () => {
  const body =
    `<!doctype html><html><head><title>Pricing</title></head><body>${NAV}` +
    "<dialog><h2>Cookie preferences</h2><p>We use cookies to improve your experience and measure traffic on our site.</p></dialog>" +
    `<main><div id="root"></div></main>${FOOTER}${NEXT_DATA_SCRIPT}<script src="/_next/static/chunks/main.js"></script></body></html>`;
  const res = page({ body });
  const result = await assertDecidedPassthrough(request(), res,
    { outcome: "fallback", reason: "html_shell", bytesBefore: utf8Bytes(body), bytesAfter: utf8Bytes(body) });
  assert.equal(await result.text(), body);
});

test("OPT-03: an unresolved streamed Suspense boundary falls back through optimize()", async () => {
  const body =
    "<!doctype html><html><body><header><h1>Aster pricing</h1><p>Plans for every team, from solo makers to large companies.</p></header>" +
    '<main><h2>Plans</h2><p>Compare plans and pick the right one for your team.</p><!--$?--><template id="B:0"></template><p>Loading pricing…</p><!--/$--></main>' +
    '<div hidden id="S:0"><p>Team: $49/seat/mo</p></div><script>$RC("B:0","S:0")</script></body></html>';
  const res = page({ body });
  const result = await assertDecidedPassthrough(request(), res,
    { outcome: "fallback", reason: "streamed_suspense", bytesBefore: utf8Bytes(body), bytesAfter: utf8Bytes(body) });
  assert.equal(await result.text(), body);
});

test("a complete SSR React page with hidden dialog and empty modal root is optimized", async () => {
  const jsonLd = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Aster","offers":{"@type":"Offer","price":"49","priceCurrency":"USD"}}</script>';
  const agentMeta = '<meta name="agent:pricing" content="/pricing"><meta name="agent:search" content="/search?q={query}">';
  const searchForm = '<form role="search" action="/search" method="get"><label for="q">Search docs</label><input id="q" name="q" type="search"><button type="submit">Search</button></form>';
  const contactForm = '<form action="/contact" method="post"><input name="email" type="email" required><button>Talk to sales</button></form>';
  const body =
    `<!doctype html><html lang="en"><head><title>Pricing</title>${agentMeta}${jsonLd}` +
    '<link rel="search" type="application/opensearchdescription+xml" href="/opensearch.xml" title="Aster">' +
    '<link rel="stylesheet" href="/assets/app.css"></head><body>' +
    `<div id="__next">${NAV}<main><h1>Pricing</h1><p>Starter $<!-- -->19<!-- -->/seat/mo. Team $<!-- -->49<!-- -->/seat/mo.</p>` +
    `<p>Annual billing saves 20%. <a href="/guides/migration">Migration guide</a></p>${searchForm}${contactForm}</main>${FOOTER}` +
    '<dialog id="newsletter"><p>Subscribe to our newsletter for product updates every week.</p></dialog></div>' +
    '<div id="modal-root"></div>' +
    `${NEXT_DATA_SCRIPT}<script src="/assets/tools.js" defer></script><script>self.__next_f.push([1,"hydrate"])</script></body></html>`;
  const res = page({ body });
  const { result, decision } = await decide(request(), res);
  assert.notEqual(result, res);
  const out = await result.text();
  assert.deepEqual(decision, { outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(body), bytesAfter: utf8Bytes(out) });
  for (const kept of [jsonLd, agentMeta, searchForm, contactForm, '<link rel="search"', 'href="/guides/migration"',
    "Starter $19/seat/mo", "Team $49/seat/mo", '<dialog id="newsletter">', '<div id="modal-root"></div>']) {
    assert.ok(out.includes(kept), `keeps ${kept}`);
  }
  for (const cut of ["/assets/tools.js", "/assets/app.css", "__NEXT_DATA__", "__next_f", "<!--"]) {
    assert.ok(!out.includes(cut), `cuts ${cut}`);
  }
});

// --- CF-Cache-Status (live Cloudflare OPT-07 rehearsal) ----------------------
// Cloudflare's edge cache stamps the original HTML with CF-Cache-Status. It
// describes how that cached representation was served, not a freshly generated
// private, no-store reader body, so rewrites drop it; every non-rewrite keeps it.

test("CF-Cache-Status is stripped from rewrites and reported as optimized", async () => {
  for (const status of ["HIT", "MISS"]) {
    const output = { "CF-Cache-Status": status, Age: "42", "Content-Length": String(utf8Bytes(html)) };
    const { result, decision } = await decide(request(), page({ output }));
    assert.equal(decision.outcome, "optimized", status);
    assert.equal(decision.reason, "optimized", status);
    const { headers } = result;
    assert.equal(headers.has("cf-cache-status"), false, status);
    for (const h of ["age", "etag", "content-length"]) assert.equal(headers.has(h), false, `${status}: ${h}`);
    assert.equal(headers.get("cache-control"), "private, no-store");
    assert.match(headers.get("vary"), /\bUser-Agent\b/);
    const body = await result.text();
    assert.ok(utf8Bytes(body) < utf8Bytes(html), `${status}: rewrite is smaller`);
    assert.equal(decision.bytesAfter, utf8Bytes(body));
    for (const kept of [facts, schema, "<title>Pricing</title>"]) assert.ok(body.includes(kept), `${status}: keeps ${kept}`);
  }
});

test("CF-Cache-Status is kept verbatim on every response optimize() does not rewrite", async () => {
  const noop = `<!doctype html><title>Pricing</title>${facts}`;
  const malformed = `<!doctype html><title>Pricing</title>${facts}<script>unclosed(`;
  for (const status of ["HIT", "MISS"]) {
    const cf = { "CF-Cache-Status": status };
    for (const [req, res, body, expected] of [
      [request({ agent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" }), page({ output: cf }), html, bypass("not_reader")],
      [request({ input: { "Cache-Control": "no-transform" } }), page({ output: cf }), html, bypass("request_no_transform")],
      [request(), page({ output: { ...cf, "Cache-Control": "public, no-transform" } }), html, bypass("cache_control_forbidden")],
      [request(), page({ output: cf, body: noop }), noop,
        { outcome: "unchanged", reason: "no_change", bytesBefore: utf8Bytes(noop), bytesAfter: utf8Bytes(noop) }],
      [request(), page({ output: cf, body: malformed }), malformed,
        { outcome: "fallback", reason: "malformed_html", bytesBefore: utf8Bytes(malformed), bytesAfter: utf8Bytes(malformed) }],
    ]) {
      const label = `${status} ${expected.reason}`;
      const result = await assertDecidedPassthrough(req, res, expected);
      assert.equal(result, res, label);
      assert.equal(result.bodyUsed, false, label);
      assert.equal(result.headers.get("cf-cache-status"), status, label);
      assert.equal(await result.text(), body, label);
    }
  }
});

// --- Inline style attributes ---------------------------------------------------

test("presentation-only inline styles are optimized end to end; hiding ones are left alone", async () => {
  const S = ' style="padding:32px;color:rgb(20, 22, 40)"';
  const body = (style, extra = "") =>
    `<!doctype html><title>Pricing</title><main${style}><h1${style}>Pricing</h1><p class="price"${style}>Team €49 per seat</p>${extra}</main>`;
  const retired = '<p style="display:none">Legacy $15 per seat</p>';

  const { result, decision } = await decide(request(), page({ body: body(S, retired) }));
  const out = await result.text();
  assert.equal(out, body("", retired));
  assert.deepEqual(decision, {
    outcome: "optimized", reason: "optimized", bytesBefore: utf8Bytes(body(S, retired)), bytesAfter: utf8Bytes(out),
  });
  assert.ok(decision.bytesAfter < decision.bytesBefore);
  assert.equal(result.headers.get("cache-control"), "private, no-store");
  assert.equal(result.headers.get("vary"), "Accept-Encoding, User-Agent");
  assert.equal(result.headers.has("etag"), false);

  const kept = body("", retired);
  await assertDecidedPassthrough(request(), page({ body: kept }), {
    outcome: "unchanged", reason: "no_change", bytesBefore: utf8Bytes(kept), bytesAfter: utf8Bytes(kept),
  });
  const shell = `<div id="root"${S}></div><script src="/bundle.js"></script>`;
  const original = await assertDecidedPassthrough(request(), page({ body: shell }), {
    outcome: "fallback", reason: "html_shell", bytesBefore: utf8Bytes(shell), bytesAfter: utf8Bytes(shell),
  });
  assert.equal(await original.text(), shell);
});
