import { expect, test } from "bun:test";
import { forReader } from "./worker.mjs";

const facts = `<main><h1>Pricing</h1><table><tr><th>Starter</th><td>$19 per seat</td></tr></table>
<p>Only the Team plan supports custom fields.</p><a href="/guides/migration">Check compatibility</a></main>`;
const schema = '<script type="application/ld+json">{"@type":"Product","name":"Aster"}</script>';
const html = `<!doctype html><html><head><title>Pricing</title>${schema}
<link rel="canonical" href="https://aster.example/pricing"><link rel="stylesheet" href="/style.css">
<link rel="preload" href="/app.js" as="script"><style>h1 { color: navy }</style></head>
<body><!-- layout -->${facts}<script src="/app.js"></script><script type="application/json">{"state":123}</script></body></html>`;

function run({ agent = "ChatGPT-User/1.0", path = "/pricing", method = "GET", status = 200,
               input = {}, output = {}, body = html } = {}) {
  const request = new Request("https://aster.example" + path, {
    method, headers: { "User-Agent": agent, ...input },
  });
  const page = new Response(body, { status, headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=60",
    "Vary": "Accept-Encoding", "X-Robots-Tag": "noarchive", "ETag": '"v1"', ...output,
  }});
  return forReader(request, page);
}

test("retrieval hints remove page weight and preserve every public fact", async () => {
  for (const agent of ["Mozilla/5.0 (compatible; ChatGPT-User/1.0; +https://example.org)",
                       "Claude-User", "perplexity-user/1.0"]) {
    const content = await run({ agent }).text();
    for (const kept of [facts, schema, 'rel="canonical"', "<title>Pricing</title>"]) expect(content).toContain(kept);
    for (const cut of ["<style", "/style.css", "/app.js", "<!--", "application/json"]) expect(content).not.toContain(cut);
  }
});

test("rewrites have no stale validators or shared cache lifetime", () => {
  const { headers } = run({ output: { "CDN-Cache-Control": "public", "Content-Length": String(html.length) } });
  expect(headers.get("cache-control")).toBe("private, no-store");
  expect(headers.get("vary")).toBe("Accept-Encoding, User-Agent");
  expect(headers.get("x-robots-tag")).toBe("noarchive");
  for (const h of ["etag", "content-length", "cdn-cache-control"]) expect(headers.has(h)).toBe(false);
});

test("browsers, search, training and ambiguous substrings keep the original page", async () => {
  for (const agent of ["Mozilla/5.0", "OAI-SearchBot", "GPTBot", "ClaudeBot", "PerplexityBot",
                       "NotChatGPT-User", "Claude-UserPreview", ""]) {
    expect(await run({ agent }).text()).toBe(html);
  }
});

test("unsupported requests and responses pass through unchanged", async () => {
  for (const options of [
    { method: "POST" }, { path: "/pricing?preview=1" }, { status: 403 }, { status: 302 },
    { input: { Cookie: "a=b" } }, { input: { Authorization: "Bearer dummy" } },
    { input: { "Poppy-Session": "opaque" } }, { input: { Range: "bytes=0-10" } },
    { input: { "Cache-Control": "no-transform" } }, { output: { "Set-Cookie": "a=b" } },
    { output: { "Cache-Control": "private" } }, { output: { "Cache-Control": "public, no-transform" } },
    { output: { "Content-Type": "application/json" } }, { output: { "Cache-Control": "" } },
  ]) expect(await run(options).text()).toBe(html);
});

test("a JavaScript application outside the public route list keeps its bootstrap", async () => {
  const body = '<div id="app"></div><script src="/app.js"></script>';
  expect(await run({ path: "/app", body }).text()).toBe(body);
});
