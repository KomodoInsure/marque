// Agent observation and Markdown by Accept where a page is loaded per request: createHandler() on its own,
// createHandleRequest() with the routing rules in front of it, and createMiddleware(). The builds that
// optimize ahead of time are in agent-observation.test.mjs. Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { validateAnalyticsEvent } from "../../analytics/index.mjs";
import { htmlToMarkdown, optimizeHtml } from "../../core/index.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { bypassReason } from "./handler.mjs";
import { BYPASS_HEADER, MIDDLEWARE_NEXT_HEADER, createHandleRequest, createHandler, createMiddleware } from "./index.mjs";

const SITE_ORIGIN = "https://example.com";
/** Where requests go. It is not the site's origin, so a request's host in an answer would show. */
const BASE = "https://preview.example";
const PATH = "/pricing";
const RESPONSE = "marque.response.v1";
const OBSERVATION = "marque.agent_observation.v1";
const BOOLS = [false, true];

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Pricing</title>
<link rel="canonical" href="${SITE_ORIGIN}/pricing"><meta name="robots" content="noindex, follow"><style>.a{color:red}</style><script>track()</script></head>
<body><main><h1>Plans</h1><p>Starter is $19 per seat per month \u2014 billed monthly. <a href="/guides">Guides</a></p></main></body></html>`;
/** Its asterisks have to be escaped, so its Markdown is larger than the page, while its HTML still gets smaller. */
const STARS_HTML = `<!doctype html><html><head><title>Stars</title><style>.a{}</style></head><body><p>Ratings of all our plans: ${"*a*".repeat(400)}</p></body></html>`;
const bytesOf = (text) => Buffer.byteLength(text);
const COMPACT = optimizeHtml(HTML);
const MARKDOWN = htmlToMarkdown(COMPACT, { url: SITE_ORIGIN + PATH });
assert.ok(bytesOf(MARKDOWN) < bytesOf(COMPACT) && bytesOf(COMPACT) < bytesOf(HTML));
assert.ok(optimizeHtml(STARS_HTML) !== null && bytesOf(htmlToMarkdown(optimizeHtml(STARS_HTML))) >= bytesOf(STARS_HTML));

const MD = { accept: "text/markdown" };
const NAVIGATION = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-user": "?1", "upgrade-insecure-requests": "1" };
const CHROME = USER_AGENTS.browsers.Chrome;
const BROWSER = { "user-agent": CHROME, accept: "text/html,application/xhtml+xml,*/*;q=0.8" };
const READER = { "user-agent": "Claude-User/1.0" };
const CURL = { "user-agent": "curl/8.0", ...MD };
const CHATGPT_AGENT = { "user-agent": CHROME, "signature-agent": '"https://chatgpt.com"' };
const verifiedBot = (name) => ({ "x-vercel-verified-bot": "true", "x-vercel-bot-status": "verified", "x-vercel-bot-name": name });
const bot = (token) => ({ "user-agent": `Mozilla/5.0 (compatible; ${token}/1.0)` });

const publicPage = (html = HTML, headers = {}) =>
  new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", "x-page": "own", ...headers } });

/** Each entry point as `{ send(request), calls }`. `calls` has the request for each time the page was loaded. */
const ENTRIES = {
  handler: (options, page) => {
    const calls = [];
    const upstream = async (request) => { calls.push(request); return page(request); };
    const handlers = createHandler({ paths: [PATH], upstream, ...options });
    return { calls, send: (request) => handlers[request.method](new Request(request.url.replace(BASE, `${BASE}/api/marque`), request)) };
  },
  route: (options, page) => {
    const calls = [];
    const upstream = async (request) => { calls.push(request); return page(request); };
    return { calls, send: createHandleRequest({ paths: [PATH], upstream, ...options }) };
  },
  middleware: (options, page) => {
    const calls = [];
    return { calls, send: createMiddleware({ paths: [PATH], loadPage: async (path, request) => { calls.push(request); return page(request); }, ...options }) };
  },
};
const NAMES = Object.keys(ENTRIES);

function rig(name, { page = () => publicPage(), ...options } = {}) {
  const events = [];
  const { calls, send } = ENTRIES[name]({ analytics: (event) => { events.push(event); }, siteOrigin: SITE_ORIGIN, ...options }, page);
  return {
    calls,
    events,
    /** The answer, as "markdown", "compact" or "original", and the event it sent, if any. */
    async get(headers, { method = "GET", query = "" } = {}) {
      const seen = events.length;
      const response = await send(new Request(BASE + PATH + query, { method, headers }));
      const isNext = response.headers.get(MIDDLEWARE_NEXT_HEADER) === "1";
      const body = isNext ? null : await response.text();
      const isRewritten = response.headers.get("cache-control") === "private, no-store";
      const kind = !isRewritten ? "original" : /^text\/markdown/.test(response.headers.get("content-type")) ? "markdown" : "compact";
      const added = events.slice(seen);
      assert.ok(added.length <= 1, "at most one event");
      for (const event of added) assert.deepEqual(validateAnalyticsEvent(event), { ok: true });
      return { kind, isNext, status: response.status, headers: response.headers, body, event: added[0] ?? null };
    },
  };
}

function assertOriginal(result, label, html = HTML) {
  assert.equal(result.kind, "original", label);
  assert.equal(result.status, 200, label);
  if (result.isNext) return;
  assert.equal(result.body, html, label);
  assert.deepEqual(Object.fromEntries(result.headers), { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", "x-page": "own" }, label);
}

function assertMarkdown(result, label, body = MARKDOWN) {
  assert.equal(result.kind, "markdown", label);
  assert.equal(result.body, body, label);
  const { vary, ...headers } = Object.fromEntries(result.headers);
  assert.deepEqual(vary.split(", ").sort(), ["Accept", "User-Agent"], label);
  assert.deepEqual(headers, {
    "content-type": "text/markdown; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "x-page": "own",
    link: `<${SITE_ORIGIN}/pricing>; rel="canonical"`, "x-robots-tag": "noindex, follow",
  }, label);
}

const agentOf = (family, kind, verification, prefersMarkdown) => ({ schema: "marque.agent.v1", family, kind, verification, prefersMarkdown });
const UNKNOWN = agentOf(null, "unknown", "unknown", true);

/** The whole observation. The middleware never sees the page of a request it refuses, so it knows no format. */
function assertObserved({ event }, { agent, ...expected }, label) {
  assert.ok(event, `${label}: one event`);
  const { ts, ...rest } = event;
  assert.deepEqual(rest, {
    schema: OBSERVATION, environment: "production", adapter: "vercel", page: PATH, agent, result: "original", format: "html",
    htmlBytesBefore: null, htmlBytesAfter: null, ...expected,
  }, label);
}

const each = (title, fn) => {
  for (const name of NAMES) test(`${name}: ${title}`, () => fn(name));
};
const BY_ACCEPT = { markdown: true, markdownByAccept: true };

/** Clients that never get anything but the original, with the agent and the reason an event has for them. */
const REFUSED = [
  ["GPTBot", bot("GPTBot"), "GPTBot", "training", "crawler_not_eligible"],
  ["OAI-SearchBot", bot("OAI-SearchBot"), "OAI-SearchBot", "search", "crawler_not_eligible"],
  ["Googlebot", bot("Googlebot"), "Googlebot", "search", "crawler_not_eligible"],
  ["ChatGPT-Agent by signature", CHATGPT_AGENT, "ChatGPT-Agent", "browser", "interactive_agent"],
  ["ChatGPT-Agent by User-Agent", bot("ChatGPT-Agent"), "ChatGPT-Agent", "browser", "interactive_agent"],
];

describe("vercel dynamic: options", () => {
  test("only booleans, whether or not an option has something to do", () => {
    for (const make of [
      (options) => createHandler({ paths: [PATH], ...options }),
      (options) => createHandleRequest({ paths: [PATH], upstream: async () => publicPage(), ...options }),
      (options) => createMiddleware({ paths: [PATH], loadPage: () => null, ...options }),
    ]) {
      for (const name of ["markdown", "markdownByAccept", "observeAgents", "trustVercelVerifiedBot"]) {
        for (const value of [null, 1, "true", {}]) assert.throws(() => make({ [name]: value }), new RegExp(`^TypeError: marque: ${name} must be true or false$`));
      }
      for (const markdown of BOOLS) for (const markdownByAccept of BOOLS) for (const observeAgents of BOOLS) for (const trustVercelVerifiedBot of BOOLS) {
        make({ markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot });
      }
    }
  });

  each("by default only the three readers are served and counted, with the events of v0.3", async (name) => {
    for (const options of [{}, { markdown: false, markdownByAccept: true }, { trustVercelVerifiedBot: true }]) {
      const r = rig(name, options);
      for (const [reader, ua] of Object.entries(USER_AGENTS.readers)) {
        const result = await r.get({ "user-agent": ua, ...MD });
        assert.equal(result.kind, "compact");
        assert.equal(result.body, COMPACT);
        const { ts, ...event } = result.event;
        assert.deepEqual(event, {
          schema: RESPONSE, environment: "production", adapter: "vercel", page: PATH, reader, result: "compact", reason: "optimized",
          htmlBytesBefore: bytesOf(HTML), htmlBytesAfter: bytesOf(COMPACT),
        });
      }
      for (const [label, headers] of [...REFUSED, ["browser", BROWSER], ["unknown", CURL], ["fetcher", bot("ExaUser")]]) {
        const result = await r.get({ ...headers, ...verifiedBot("gptbot"), ...MD });
        assertOriginal(result, label);
        assert.equal(result.event, null, label);
      }
    }
  });
});

describe("vercel dynamic: Markdown by Accept", () => {
  each("unknown clients and fetchers get Markdown, and no event without observeAgents", async (name) => {
    const r = rig(name, BY_ACCEPT);
    for (const headers of [CURL, MD, { ...bot("ExaUser"), ...MD }, { ...bot("FirecrawlAgent"), ...MD }]) assertMarkdown(await r.get(headers), JSON.stringify(headers));
    assert.deepEqual(r.events, []);
    // The option of the analytics itself does not get around that.
    const asked = [];
    const other = rig(name, { ...BY_ACCEPT, analytics: { onEvent: (event) => { asked.push(event); }, observeAgents: true } });
    assertMarkdown(await other.get(CURL));
    assert.equal((await other.get({ "user-agent": USER_AGENTS.readers["Claude-User"] })).kind, "compact");
    assert.deepEqual(asked.map((event) => [event.schema, "agent" in event]), [[RESPONSE, false]]);
  });

  each("the same Markdown and headers as a reader gets, whatever the page's head says", async (name) => {
    const canonical = (href) => `<link rel="canonical" href="${href}">`;
    for (const siteOrigin of [SITE_ORIGIN, null]) {
      for (const head of ["", canonical("/other"), canonical("https://elsewhere.example/a"), canonical("/a") + canonical("/b"), '<meta name="robots" content="none">']) {
        for (const link of [undefined, "</a.css>; rel=preload", `<${SITE_ORIGIN}/x>; rel="canonical"`]) {
          for (const custom of BOOLS) {
            const html = HTML.replace(/<link.*?><meta name="robots".*?>/, head);
            const r = rig(name, {
              ...BY_ACCEPT, siteOrigin, page: () => publicPage(html, link && { link }), ...(custom && { htmlToMarkdown: (text, options) => htmlToMarkdown(text, options) }),
            });
            const reader = await r.get({ "user-agent": "Claude-User/1.0", ...MD });
            const unknown = await r.get(CURL);
            const label = JSON.stringify({ siteOrigin, head, link, custom });
            assert.deepEqual([reader.kind, unknown.kind], ["markdown", "markdown"], label);
            assert.equal(unknown.body, reader.body, label);
            const headers = (result) => ({ ...Object.fromEntries(result.headers), vary: result.headers.get("vary").split(", ").sort() });
            assert.deepEqual(headers(unknown), headers(reader), label);
          }
        }
      }
    }
  });

  each("without usable Markdown the original answers, never compact HTML", async (name) => {
    const cases = [
      ["null", () => null, "markdown_unavailable"], ["blank", () => " \n", "markdown_unavailable"], ["not text", () => 1, "markdown_unavailable"],
      ["NUL", () => "a\0", "markdown_unavailable"], ["lone surrogate", () => "\ud800", "markdown_unavailable"],
      ["throws", () => { throw new Error("no"); }, "markdown_unavailable"], ["rejects", async () => { throw new Error("no"); }, "markdown_unavailable"],
      ["exactly as large", () => "x".repeat(bytesOf(HTML)), "no_change"],
    ];
    for (const observeAgents of BOOLS) {
      for (const [label, convert, reason] of cases) {
        const r = rig(name, { ...BY_ACCEPT, observeAgents, htmlToMarkdown: convert });
        const result = await r.get(CURL);
        assertOriginal(result, label);
        if (observeAgents) assertObserved(result, { agent: UNKNOWN, reason, htmlBytesBefore: bytesOf(HTML), htmlBytesAfter: bytesOf(HTML) }, label);
        else assert.equal(result.event, null, label);
        assert.equal((await r.get({ "user-agent": "Claude-User/1.0", ...MD })).kind, "compact", `${label}: a reader still gets compact HTML`);
      }
      const r = rig(name, { ...BY_ACCEPT, observeAgents, page: () => publicPage(STARS_HTML) });
      const result = await r.get(CURL);
      assertOriginal(result, "core's own Markdown is larger", STARS_HTML);
      if (observeAgents) assertObserved(result, { agent: UNKNOWN, reason: "no_change", htmlBytesBefore: bytesOf(STARS_HTML), htmlBytesAfter: bytesOf(STARS_HTML) });
      assert.equal((await r.get({ "user-agent": "Claude-User/1.0", ...MD })).kind, "compact");
    }
    // Smaller than the original is enough: what a reader could have had instead does not matter here.
    const text = "x".repeat(bytesOf(HTML) - 1);
    const r = rig(name, { ...BY_ACCEPT, htmlToMarkdown: () => text });
    assertMarkdown(await r.get(CURL), "one byte less", text);
  });

  each("a page core refuses is never converted, by either converter", async (name) => {
    const seen = [];
    const pages = [
      [() => publicPage(HTML, { "cache-control": "private" }), "cache_control_forbidden"],
      [() => publicPage(HTML, { "set-cookie": "a=b" }), "response_set_cookie"],
      [() => publicPage(HTML, { signature: "s" }), "response_signed"],
      [() => publicPage(HTML, { "cdn-cache-control": "no-store" }), "cdn_cache_control_forbidden"],
      [() => publicPage(HTML, { "content-type": "text/html; charset=latin1" }), "unsupported_charset"],
      [() => publicPage(HTML, { "content-type": "application/json" }), "not_html"],
      [() => publicPage(new Uint8Array([0x3c, 0xff, 0xfe])), "invalid_utf8"],
      [() => publicPage(""), "empty_body"],
      [() => new Response(HTML, { status: 203, headers: { "content-type": "text/html" } }), "status_not_200"],
      [() => new Response(null, { status: 304 }), "status_not_200"],
    ];
    for (const htmlToMarkdown of [undefined, (html) => { seen.push(html); return "x"; }]) {
      for (const [page, reason] of pages) {
        const result = await rig(name, { ...BY_ACCEPT, observeAgents: true, htmlToMarkdown, page }).get(CURL);
        assert.equal(result.kind, "original", reason);
        assert.deepEqual([result.event.result, result.event.reason], ["original", reason]);
        const own = page();
        if (!result.isNext) assert.deepEqual([result.status, result.body], [own.status, await own.text()], `${reason}: with its own body`);
        assert.equal(result.event.format, reason === "not_html" || own.status === 304 ? null : "html", reason);
      }
    }
    assert.deepEqual(seen, []);
  });

  each("browsers, browser agents and crawlers get the original", async (name) => {
    for (const observeAgents of BOOLS) {
      const r = rig(name, { ...BY_ACCEPT, observeAgents });
      for (const [label, headers] of [["navigation", { "user-agent": CHROME, ...NAVIGATION }], ...Object.entries(NAVIGATION).map(([key, value]) => [key, { [key]: value }]), ...REFUSED]) {
        assertOriginal(await r.get({ ...headers, ...MD }), label);
      }
      assertOriginal(await r.get(BROWSER), "browser");
    }
  });

  each("a site's own prefersMarkdown has the last word", async (name) => {
    for (const prefersMarkdown of [() => false, () => { throw new Error("no"); }]) {
      const result = await rig(name, { ...BY_ACCEPT, observeAgents: true, prefersMarkdown }).get(CURL);
      assertOriginal(result);
      assertObserved(result, { agent: UNKNOWN, reason: "markdown_not_preferred", format: name === "middleware" ? null : "html" });
    }
    // It cannot give Markdown to a client whose Accept header does not prefer it.
    assertOriginal(await rig(name, { ...BY_ACCEPT, prefersMarkdown: () => true }).get({ "user-agent": "curl/8.0" }));
  });

  test("middleware: the site's own headers stay, with what the page's head says merged in", async () => {
    const responseHeaders = { "x-robots-tag": "noarchive", link: "</a.css>; rel=preload", "x-content-type-options": "off", "content-security-policy": "default-src 'self'" };
    for (const htmlToMarkdown of [undefined, () => "x"]) {
      const page = () => publicPage(HTML, { "vercel-cdn-cache-control": "max-age=60", "x-vercel-cache": "HIT", "x-middleware-rewrite": "/x", etag: '"1"', "x-robots-tag": "noai" });
      const { headers } = await rig("middleware", { ...BY_ACCEPT, responseHeaders, htmlToMarkdown, page }).get(CURL);
      const { vary, ...rest } = Object.fromEntries(headers);
      assert.deepEqual(rest, {
        "content-type": "text/markdown; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "x-page": "own",
        "content-security-policy": "default-src 'self'", "x-robots-tag": "noarchive, noindex, follow", link: `</a.css>; rel=preload, <${SITE_ORIGIN}/pricing>; rel="canonical"`,
      });
    }
  });

  test("handler: loadPage answers these clients too, but not a conditional request or one Marque refuses", async () => {
    const loaded = [];
    const upstream = [];
    const { GET } = createHandler({
      ...BY_ACCEPT, paths: [PATH], loadPage: (path) => { loaded.push(path); return publicPage(); },
      upstream: async (request) => { upstream.push(request.headers.get("if-none-match")); return new Response(null, { status: 304 }); },
    });
    const get = (headers) => GET(new Request(`${BASE}/api/marque${PATH}`, { headers }));
    assert.match((await get(CURL)).headers.get("content-type"), /^text\/markdown/);
    assert.deepEqual([loaded, upstream], [[PATH], []]);
    assert.equal((await get({ ...CURL, "if-none-match": '"1"' })).status, 304);
    await get({ ...bot("GPTBot"), ...MD });
    await get({ ...CURL, "cf-access-other": "x" });
    assert.deepEqual([loaded, upstream], [[PATH], ['"1"', null, null]]);
  });
});

describe("vercel dynamic: agent observation", () => {
  each("readers keep one marque.response.v1 event, now with the agent", async (name) => {
    for (const options of [{}, BY_ACCEPT]) {
      const r = rig(name, { observeAgents: true, ...options });
      for (const [reader, ua] of Object.entries(USER_AGENTS.readers)) {
        for (const wants of BOOLS) {
          const { kind, event } = await r.get({ "user-agent": ua, ...(wants && MD) });
          assert.equal(kind, wants && options.markdown ? "markdown" : "compact");
          assert.deepEqual([event.schema, event.reader, event.result, event.reason], [RESPONSE, reader, "compact", "optimized"]);
          assert.deepEqual(event.agent, agentOf(reader, "reader", "claimed", wants));
          assert.equal(event.format, kind === "markdown" ? "markdown" : "html");
          assert.equal(event.metrics, undefined, "nothing was measured");
        }
      }
    }
  });

  each("other agents get the original and one observation, with the exact reason", async (name) => {
    const format = name === "middleware" ? null : "html";
    for (const byAccept of BOOLS) {
      const r = rig(name, { observeAgents: true, ...(byAccept && BY_ACCEPT) });
      for (const [label, headers, family, kind, reason] of REFUSED) {
        for (const wants of BOOLS) {
          const result = await r.get({ ...headers, ...(wants && MD) });
          assertOriginal(result, label);
          // "not_reader" has no name in an event. Without Markdown by Accept, core says no more than that.
          const expected = !byAccept ? "not_optimized" : wants ? reason : "markdown_not_preferred";
          assertObserved(result, { agent: agentOf(family, kind, "claimed", wants), reason: expected, format }, label);
        }
      }
      const fetcher = await r.get({ "user-agent": "Mozilla/5.0 (compatible; Google-NotebookLM)" });
      assertOriginal(fetcher);
      assertObserved(fetcher, { agent: agentOf("Google-GeminiNotebook", "fetcher", "claimed", false), reason: byAccept ? "markdown_not_preferred" : "not_optimized", format });
      if (name === "route") assert.ok(r.calls.every((request) => request.headers.has(BYPASS_HEADER)), "the routes brought all of them to the handler");
    }
  });

  each("unknown clients that ask for Markdown", async (name) => {
    const format = name === "middleware" ? null : "html";
    const off = await rig(name, { observeAgents: true }).get(CURL);
    assertOriginal(off);
    assertObserved(off, { agent: UNKNOWN, reason: "not_optimized", format });
    const r = rig(name, { observeAgents: true, ...BY_ACCEPT });
    const on = await r.get(CURL);
    assertMarkdown(on);
    assertObserved(on, { agent: UNKNOWN, result: "compact", reason: "optimized", format: "markdown", htmlBytesBefore: bytesOf(HTML), htmlBytesAfter: bytesOf(MARKDOWN) });
    for (const [headers, reason, query = "", agent = UNKNOWN] of [
      [NAVIGATION, "navigation_request"], [{ signature: "s" }, "signed_browser_hint"], [{ "signature-agent": "bad" }, "ambiguous_agent"],
      [{}, "query_string", "?a=1"], [{ range: "bytes=0-1" }, "unsafe_request_header"], [{ "cf-access-other": "x" }, "unsafe_request_header"],
      [{ "cache-control": "no-transform" }, "request_no_transform"],
    ]) {
      const result = await r.get({ ...CURL, ...headers }, { query });
      assertOriginal(result, reason);
      assertObserved(result, { agent, reason, format }, reason);
    }
    assert.equal((await r.get(CURL, { method: "HEAD" })).event, null, "only GET is counted");
  });

  each("an ordinary browser is untouched, and never counted", async (name) => {
    for (const byAccept of BOOLS) {
      const r = rig(name, { observeAgents: true, trustVercelVerifiedBot: true, metrics: true, ...(byAccept && BY_ACCEPT) });
      const result = await r.get(BROWSER);
      assertOriginal(result);
      assert.equal(result.event, null);
      assert.equal(r.calls.length, name === "middleware" ? 0 : 1);
      if (name === "route") assert.equal(r.calls[0].headers.has(BYPASS_HEADER), false, "it did not reach the handler");
    }
  });

  each("a reader with evidence against it gets the original, as a bypass", async (name) => {
    for (const observeAgents of BOOLS) {
      const r = rig(name, { observeAgents, ...BY_ACCEPT });
      for (const headers of [{ "signature-agent": '"https://chatgpt.com"' }, { "signature-agent": "bad" }, { signature: "s" }, NAVIGATION, { "user-agent": "Claude-User/1.0 GPTBot/1.0" }]) {
        const result = await r.get({ "user-agent": "Claude-User/1.0", ...headers });
        assertOriginal(result);
        assert.deepEqual([result.event.schema, result.event.reader, result.event.reason], [RESPONSE, "Claude-User", "request_bypass"]);
      }
      assert.equal((await r.get({ "user-agent": "Claude-User/1.0" }, { query: "?a=1" })).event.reason, "query_string", "a reason that has a name keeps it");
    }
  });

  test("middleware: a conditional request is a bypass, for every client", async () => {
    const r = rig("middleware", { observeAgents: true, ...BY_ACCEPT });
    for (const headers of [CURL, { "user-agent": "Claude-User/1.0" }]) {
      const result = await r.get({ ...headers, "if-none-match": '"1"' });
      assertOriginal(result);
      assert.equal(result.event.reason, "request_bypass");
    }
    assert.equal((await r.get({ ...bot("GPTBot"), ...MD, "if-none-match": '"1"' })).event.reason, "crawler_not_eligible", "it was refused before that");
    assert.equal(r.calls.length, 0);
  });

  test("bypassReason", () => {
    const reader = { reader: "Claude-User" };
    const other = { reader: null };
    assert.equal(bypassReason("interactive_agent", reader), "request_bypass");
    assert.equal(bypassReason("query_string", reader), "query_string");
    for (const tracker of [other, null]) assert.equal(bypassReason("interactive_agent", tracker), "interactive_agent");
    for (const tracker of [reader, other, null]) {
      for (const reason of [null, "interactive_agent", "crawler_not_eligible"]) assert.equal(bypassReason(reason, tracker, true), "unsafe_request_header");
    }
    for (const reason of ["invalid_input", "method_not_get", "path_not_enrolled", "query_string"]) assert.equal(bypassReason(reason, other, true), reason);
    assert.equal(bypassReason("query_string", reader, true), "query_string");
  });

  each("a cf-access-* header core does not list hides who asks, but not a query", async (name) => {
    const access = { "cf-access-other": "x" };
    for (const options of [{}, { observeAgents: true }, { observeAgents: true, ...BY_ACCEPT }]) {
      const r = rig(name, options);
      const reasonOf = async (headers, query) => {
        const result = await r.get({ ...headers, ...access }, { query });
        assertOriginal(result);
        return result.event?.reason;
      };
      assert.equal(await reasonOf(READER, "?a=1"), "query_string");
      assert.equal(await reasonOf(READER), "unsafe_request_header");
      assert.equal(await reasonOf({ ...bot("GPTBot"), ...MD }, "?a=1"), options.observeAgents && "query_string");
      assert.equal(await reasonOf({ ...bot("GPTBot"), ...MD }), options.observeAgents && "unsafe_request_header");
    }
  });
});

describe("vercel dynamic: Vercel's verified bots", () => {
  each("believed only when both options are on, and only for exactly verified, known bots", async (name) => {
    const TRUST = { observeAgents: true, trustVercelVerifiedBot: true };
    const verificationOf = async (options, headers) => (await rig(name, options).get({ ...bot("GPTBot"), ...headers })).event?.agent.verification;
    assert.equal(await verificationOf(TRUST, verifiedBot("gptbot")), "verified");
    assert.equal(await verificationOf(TRUST, verifiedBot("GPTBot")), "verified");
    assert.equal(await verificationOf({ observeAgents: true }, verifiedBot("gptbot")), "claimed", "off by default");
    assert.equal(await verificationOf({ trustVercelVerifiedBot: true }, verifiedBot("gptbot")), undefined, "nothing without observeAgents");
    const { "x-vercel-bot-status": status, ...withoutStatus } = verifiedBot("gptbot");
    const { "x-vercel-verified-bot": flag, ...withoutFlag } = verifiedBot("gptbot");
    const { "x-vercel-bot-name": botName, ...withoutName } = verifiedBot("gptbot");
    for (const headers of [
      withoutStatus, withoutFlag, withoutName, { ...withoutName, "x-vercel-claimed-bot-name": "gptbot" }, verifiedBot("some-bot"), verifiedBot("constructor"),
      { ...verifiedBot("gptbot"), "x-vercel-bot-status": "impersonation" }, { ...verifiedBot("gptbot"), "x-vercel-verified-bot": "true, true" },
    ]) assert.equal(await verificationOf(TRUST, headers), "claimed", JSON.stringify(headers));
  });

  each("a verified identity alone gets nobody a rewritten page", async (name) => {
    for (const byAccept of BOOLS) {
      const r = rig(name, { observeAgents: true, trustVercelVerifiedBot: true, ...(byAccept && BY_ACCEPT) });
      for (const [botName, family, kind] of [["gptbot", "GPTBot", "training"], ["claude-user", "Claude-User", "reader"], ["exauser", "ExaUser", "fetcher"]]) {
        const result = await r.get({ ...BROWSER, ...verifiedBot(botName) });
        assertOriginal(result, botName);
        assertObserved(result, {
          agent: agentOf(family, kind, "verified", false), reason: byAccept ? "markdown_not_preferred" : "not_optimized", format: name === "middleware" ? null : "html",
        }, botName);
      }
    }
  });

  each("evidence can refuse a reader, and an unknown client Markdown", async (name) => {
    for (const byAccept of BOOLS) {
      const r = rig(name, { observeAgents: true, trustVercelVerifiedBot: true, ...(byAccept && BY_ACCEPT) });
      for (const headers of [verifiedBot("gptbot"), verifiedBot("chatgpt-agent"), { "signature-agent": '"https://chatgpt.com"' }]) {
        const result = await r.get({ "user-agent": "Claude-User/1.0", ...headers });
        assertOriginal(result);
        assert.deepEqual([result.event.schema, result.event.reason, result.event.agent.family], [RESPONSE, "request_bypass", null]);
      }
      assert.equal((await r.get({ "user-agent": "Claude-User/1.0", ...verifiedBot("claude-user") })).event.agent.verification, "verified");
    }
    const r = rig(name, { observeAgents: true, trustVercelVerifiedBot: true, ...BY_ACCEPT });
    const refused = await r.get({ ...CURL, ...verifiedBot("gptbot") });
    assertOriginal(refused);
    assert.equal(refused.event.reason, "crawler_not_eligible");
    // The same headers mean nothing where nobody has said that Vercel sets them.
    assertMarkdown(await rig(name, { observeAgents: true, ...BY_ACCEPT }).get({ ...CURL, ...verifiedBot("gptbot") }));
  });

  each("what Vercel says of one request is not passed on with another, and no client address is read", async (name) => {
    const names = [];
    const { get, has } = Headers.prototype;
    Headers.prototype.get = function spiedGet(header) { names.push(String(header).toLowerCase()); return get.call(this, header); };
    Headers.prototype.has = function spiedHas(header) { names.push(String(header).toLowerCase()); return has.call(this, header); };
    const r = rig(name, { observeAgents: true, trustVercelVerifiedBot: true, metrics: true, ...BY_ACCEPT });
    try {
      for (const headers of [CURL, bot("GPTBot"), { "user-agent": "Claude-User/1.0" }]) {
        await r.get({ ...headers, ...verifiedBot("gptbot"), "x-forwarded-for": "192.0.2.1", "x-vercel-forwarded-for": "192.0.2.1" });
      }
    } finally {
      Object.assign(Headers.prototype, { get, has });
    }
    assert.ok(names.includes("x-vercel-bot-name"));
    assert.deepEqual(names.filter((header) => header.includes("forwarded")), []);
    if (name !== "middleware") for (const request of r.calls) assert.deepEqual([...request.headers.keys()].filter((key) => /^x-vercel-(?:verified-)?bot/.test(key)), []);
    for (const file of ["handler.mjs", "middleware.mjs"]) assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), "utf8"), /forwarded-for|ClientIp/i);
  });
});

describe("vercel dynamic: the site's own evidence", () => {
  const hostIs = (family, verified = true) => ({ host: { verified, family } });

  test("only a function, null or nothing", () => {
    for (const make of [
      (options) => createHandler({ paths: [PATH], ...options }),
      (options) => createHandleRequest({ paths: [PATH], upstream: async () => publicPage(), ...options }),
      (options) => createMiddleware({ paths: [PATH], loadPage: () => null, ...options }),
    ]) {
      for (const getAgentEvidence of [false, true, 0, "x", {}, []]) assert.throws(() => make({ getAgentEvidence }), /^TypeError: marque: getAgentEvidence must be a function$/);
      for (const getAgentEvidence of [undefined, null, () => undefined]) make({ getAgentEvidence });
    }
  });

  each("asked exactly once for each GET, about the public URL, whatever it answers", async (name) => {
    const unhandled = [];
    const onUnhandled = (error) => { unhandled.push(error); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const answers = [
        () => undefined, () => null, () => { throw new Error("no"); }, async () => { throw new Error("no"); }, async () => hostIs("GPTBot"), () => [hostIs("GPTBot")], () => "GPTBot",
        () => ({ then: (resolve, reject) => { reject(new Error("no")); } }), () => ({ host: Promise.reject(new Error("no")) }), () => ({ get host() { throw new Error("no"); } }),
        () => ({}), () => hostIs("Claude-User"),
      ];
      for (const [i, answer] of answers.entries()) {
        for (const options of [{ analytics: false }, {}, { observeAgents: true }, { observeAgents: true, trustVercelVerifiedBot: true, metrics: true, ...BY_ACCEPT }, { cache: true }]) {
          if (name === "middleware" && options.cache) continue;
          const asked = [];
          const r = rig(name, { ...options, getAgentEvidence: (request) => { asked.push([request.method, request.url]); return answer(); } });
          const label = JSON.stringify([i, options]);
          const result = await r.get(READER);
          assert.equal(result.kind, "compact", label);
          assert.deepEqual(asked, [["GET", BASE + PATH]], label);
          if (options.observeAgents) assert.equal(result.event.agent.verification, i === answers.length - 1 ? "verified" : "claimed", label);
          await r.get(READER, { query: "?a=1" });
          assert.deepEqual(asked.slice(1), [["GET", `${BASE}${PATH}?a=1`]], label);
          await r.get(READER, { method: "HEAD" });
          assert.equal(asked.length, 2, "nobody has to know who sent a HEAD");
        }
      }
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  each("it can refuse a reader whatever the other options say", async (name) => {
    for (const family of ["GPTBot", "ChatGPT-Agent"]) {
      for (const options of [{}, { markdown: true }, BY_ACCEPT]) {
        for (const observeAgents of BOOLS) {
          const label = JSON.stringify([family, options, observeAgents]);
          for (const headers of [READER, { ...READER, ...MD }]) {
            const evidence = { ...options, observeAgents, getAgentEvidence: () => hostIs(family) };
            const counted = await rig(name, evidence).get(headers);
            assertOriginal(counted, label);
            assert.deepEqual([counted.event.schema, counted.event.reader, counted.event.result, counted.event.reason], [RESPONSE, "Claude-User", "original", "request_bypass"], label);
            if (observeAgents) assert.deepEqual(counted.event.agent, agentOf(null, "unknown", "unknown", "accept" in headers), label);
            else assert.equal("agent" in counted.event, false, label);
            const silent = await rig(name, { ...evidence, analytics: false }).get(headers);
            assertOriginal(silent, label);
            assert.equal(silent.event, null, label);
          }
        }
      }
    }
    // Disproving the claim refuses it, too. A client that is not a reader never gains anything.
    assertOriginal(await rig(name, { getAgentEvidence: () => hostIs("Claude-User", false) }).get(READER));
    assertOriginal(await rig(name, { getAgentEvidence: () => hostIs("Claude-User") }).get(BROWSER));
    assertOriginal(await rig(name, { ...BY_ACCEPT, analytics: false, getAgentEvidence: () => hostIs("GPTBot") }).get(CURL));
  });

  each("it is evidence only: it cannot set an option of core", async (name) => {
    const hooks = [];
    const getAgentEvidence = () => ({
      markdown: true, markdownByAccept: true, maxBytes: 1, minTextLength: 1e6, onDecision: () => { hooks.push("decision"); }, onProcessingStart: () => { hooks.push("start"); },
    });
    for (const observeAgents of BOOLS) {
      const r = rig(name, { observeAgents, getAgentEvidence });
      const result = await r.get({ ...READER, ...MD });
      assert.deepEqual([result.kind, result.body], ["compact", COMPACT]);
      assertOriginal(await r.get(CURL));
    }
    assert.deepEqual(hooks, []);
  });

  each("Vercel's evidence and the site's own are both used", async (name) => {
    const both = { observeAgents: true, trustVercelVerifiedBot: true };
    // The site knows something else, or nothing it can use: what Vercel says stands.
    for (const answer of [{ verifiedSignature: { verified: true, family: "Claude-User" } }, { host: undefined }, { host: Promise.resolve(null) }, undefined]) {
      assertOriginal(await rig(name, { ...both, getAgentEvidence: () => answer }).get({ ...READER, ...verifiedBot("gptbot") }));
    }
    assertOriginal(await rig(name, { ...both, getAgentEvidence: () => ({ verifiedSignature: { verified: true, family: "GPTBot" } }) }).get({ ...READER, ...verifiedBot("claude-user") }));
    // Vercel's headers still mean nothing unless both options are on.
    for (const options of [{ observeAgents: true }, { trustVercelVerifiedBot: true }]) {
      assert.equal((await rig(name, { ...options, getAgentEvidence: () => undefined }).get({ ...READER, ...verifiedBot("gptbot") })).kind, "compact");
    }
  });

  each("the evidence of the analytics is for events alone", async (name) => {
    for (const options of [{}, BY_ACCEPT]) {
      for (const [family, headers, kind] of [["GPTBot", READER, "compact"], ["ChatGPT-Agent", READER, "compact"], ["GPTBot", CURL, options.markdown ? "markdown" : "original"]]) {
        const asked = [];
        const seen = [];
        const analytics = { onEvent: (event) => { seen.push(event); }, getAgentEvidence: (request) => { asked.push(request.url); return hostIs(family); } };
        const result = await rig(name, { ...options, observeAgents: true, analytics }).get(headers);
        const plain = await rig(name, { ...options, observeAgents: true }).get(headers);
        assert.equal(result.kind, kind);
        assert.deepEqual([result.body, [...result.headers]], [plain.body, [...plain.headers]], "the same response as without it");
        assert.deepEqual(asked, [BASE + PATH], "asked once, about the public URL");
        assert.equal(seen.length, 1);
        assert.deepEqual(seen[0].agent, headers === READER ? agentOf(null, "unknown", "unknown", false) : agentOf(family, "training", "verified", true));
        // Without observeAgents it has nothing to do.
        assert.equal((await rig(name, { ...options, analytics }).get(headers)).kind, kind);
        assert.equal(asked.length, 1);
      }
    }
  });

  each("with both, each is asked once: one for the response, the other for the event", async (name) => {
    for (const [forServing, forEvents, kind, verification] of [["Claude-User", "GPTBot", "compact", "unknown"], ["GPTBot", "Claude-User", "original", "verified"]]) {
      const asked = [];
      const seen = [];
      const result = await rig(name, {
        observeAgents: true,
        getAgentEvidence: (request) => { asked.push(["serving", request.url]); return hostIs(forServing); },
        analytics: { onEvent: (event) => { seen.push(event); }, getAgentEvidence: (request) => { asked.push(["events", request.url]); return hostIs(forEvents); } },
      }).get(READER);
      assert.equal(result.kind, kind);
      assert.deepEqual(asked, [["serving", BASE + PATH], ["events", BASE + PATH]]);
      assert.equal(seen[0].agent.verification, verification);
    }
  });
});

describe("vercel dynamic: a signature is checked once, and a hook that fails stops only Markdown by Accept", () => {
  const ALL = { observeAgents: true, ...BY_ACCEPT };
  const SECRET = "sentinel-evidence";
  const SIGNED = { "signature-agent": '"https://api.firecrawl.dev"', "signature-input": 'sig1=("@authority");keyid="k";tag="web-bot-auth"', signature: "sig1=:AAAA:" };
  const FETCHER = { "user-agent": "FirecrawlAgent/1.0", ...SIGNED, ...MD };
  const CURL_8 = { "user-agent": "curl/8.7.1", ...MD };
  const hostIs = (family) => ({ host: { verified: true, family } });
  const originalFormat = (name) => (name === "middleware" ? null : "html");

  /** Fails the test for a promise nobody caught. */
  async function withoutUnhandled(fn) {
    const unhandled = [];
    const onUnhandled = (error) => { unhandled.push(error); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await fn();
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }

  /** A check that accepts each signature once, as one that remembers nonces does. `urls` has every call. */
  function replayProtected(family) {
    const urls = [];
    const evidence = {
      verifySignature(request) {
        assert.equal(this, evidence, "called as a method of the evidence");
        urls.push(request.url);
        return urls.length === 1 ? { verified: true, family } : { verified: false };
      },
    };
    return { urls, getAgentEvidence: () => evidence };
  }

  each("a check that refuses replays accepts the one signature, for the page and for the event", async (name) => {
    for (const htmlToMarkdownOption of [{}, { htmlToMarkdown: (html, options) => htmlToMarkdown(html, options) }]) {
      const { urls, getAgentEvidence } = replayProtected("FirecrawlAgent");
      const result = await rig(name, { ...ALL, ...htmlToMarkdownOption, getAgentEvidence }).get(FETCHER);
      assert.deepEqual(urls, [BASE + PATH], "once, about the public URL");
      assert.equal(result.status, 200);
      assertMarkdown(result);
      assertObserved(result, {
        agent: agentOf("FirecrawlAgent", "fetcher", "verified", true), result: "compact", reason: "optimized", format: "markdown",
        htmlBytesBefore: bytesOf(HTML), htmlBytesAfter: bytesOf(MARKDOWN),
      });
    }
  });

  each("the same for a reader, with HTML, Markdown and a cache", async (name) => {
    for (const [headers, kind] of [[READER, "compact"], [{ ...READER, ...MD }, "markdown"]]) {
      for (const cache of name === "middleware" ? [{}] : [{}, { cache: true }]) {
        const { urls, getAgentEvidence } = replayProtected("Claude-User");
        const { kind: served, event } = await rig(name, { ...ALL, ...cache, getAgentEvidence }).get(headers);
        assert.deepEqual([served, event.result, event.agent.verification, urls], [kind, "compact", "verified", [BASE + PATH]]);
      }
    }
  });

  each("a signature that contradicts a reader refuses it, after one check", async (name) => {
    // Signature headers alone already refuse a reader. Without them only the check does.
    for (const signed of [{}, SIGNED]) {
      for (const accept of [{}, MD]) {
        const { urls, getAgentEvidence } = replayProtected("ChatGPT-Agent");
        const result = await rig(name, { ...ALL, getAgentEvidence }).get({ "user-agent": "Claude-User/1.0", ...signed, ...accept });
        assertOriginal(result);
        assert.deepEqual(urls, [BASE + PATH]);
        const { schema, reader, result: outcome, reason, agent } = result.event;
        assert.deepEqual([schema, reader, outcome, reason, agent.family], [RESPONSE, "Claude-User", "original", "request_bypass", null]);
      }
    }
  });

  each("a check that throws or answers late proves nothing, and is not asked again", async (name) => {
    await withoutUnhandled(async () => {
      for (const answer of [
        () => { throw new Error(SECRET); }, () => Promise.reject(new Error(SECRET)), async () => ({ verified: true, family: "GPTBot" }), () => ({ get then() { throw new Error(SECRET); } }),
      ]) {
        for (const [headers, family, kind] of [[FETCHER, "FirecrawlAgent", "markdown"], [READER, "Claude-User", "compact"]]) {
          let calls = 0;
          const result = await rig(name, { ...ALL, getAgentEvidence: () => ({ verifySignature: () => { calls++; return answer(); } }) }).get(headers);
          assert.deepEqual([result.kind, calls], [kind, 1], String(answer));
          assert.deepEqual([result.event.agent.family, result.event.agent.verification], [family, "claimed"], String(answer));
          assert.ok(!JSON.stringify([result.body, result.event, [...result.headers]]).includes(SECRET));
        }
      }
    });
  });

  /** As BAD_HOOKS in integration/agent-observation.test.mjs. */
  const BAD_HOOKS = {
    throws: { answer: () => { throw new Error(SECRET); }, hasFailed: true },
    rejects: { answer: () => Promise.reject(new Error(SECRET)), hasFailed: true },
    "returns a promise": { answer: async () => hostIs("GPTBot"), hasFailed: true },
    "returns null": { answer: () => null },
    "returns a string": { answer: () => SECRET },
    "returns a number": { answer: () => 1 },
    "returns an array": { answer: () => [hostIs("GPTBot")] },
  };

  each("a hook that fails stops Markdown by Accept, and nothing for a reader", async (name) => {
    await withoutUnhandled(async () => {
      for (const [failure, { answer, hasFailed = false }] of Object.entries(BAD_HOOKS)) {
        for (const trustVercelVerifiedBot of BOOLS) {
          const label = `a hook that ${failure}, ${trustVercelVerifiedBot}`;
          const r = rig(name, { ...ALL, trustVercelVerifiedBot, getAgentEvidence: answer });
          const results = [];
          const curl = await r.get(CURL_8);
          results.push(curl);
          if (hasFailed) {
            assertOriginal(curl, label);
            assertObserved(curl, { agent: UNKNOWN, reason: "not_optimized", format: originalFormat(name) }, label);
          } else {
            assertMarkdown(curl, label);
            assert.deepEqual([curl.event.result, curl.event.format], ["compact", "markdown"], label);
          }
          for (const [reader, ua] of Object.entries(USER_AGENTS.readers)) {
            const html = await r.get({ "user-agent": ua });
            assert.deepEqual([html.kind, html.body], ["compact", COMPACT], `${reader}, ${label}`);
            const markdown = await r.get({ "user-agent": ua, ...MD });
            assertMarkdown(markdown, `${reader}, ${label}`);
            results.push(html, markdown);
            for (const { event } of [html, markdown]) assert.deepEqual([event.reader, event.result, event.agent.verification], [reader, "compact", "claimed"], label);
          }
          for (const { body, event, headers } of results) assert.ok(!JSON.stringify([body, event, [...headers]]).includes(SECRET), label);
        }
        assert.equal((await rig(name, { ...BY_ACCEPT, analytics: false, getAgentEvidence: answer }).get(CURL_8)).kind, hasFailed ? "original" : "markdown", `${failure}, without analytics`);
      }
    });
  });

  each("a failing hook does not take away what Vercel says", async (name) => {
    const result = await rig(name, { ...ALL, trustVercelVerifiedBot: true, getAgentEvidence: () => { throw new Error(SECRET); } }).get({ ...READER, ...verifiedBot("gptbot") });
    assertOriginal(result);
    assert.equal(result.event.reason, "request_bypass");
  });

  each("whatever the hook of the analytics does, the response stays the same", async (name) => {
    const answers = {
      ...Object.fromEntries(Object.entries(BAD_HOOKS).map(([failure, { answer }]) => [failure, answer])),
      "contradicts the client": () => hostIs("GPTBot"),
      "has a check that throws": () => ({ verifySignature: () => { throw new Error(SECRET); } }),
      "changes the request": (request) => { request.headers.set("user-agent", "GPTBot/1.0"); request.headers.set("cookie", "a=b"); return undefined; },
    };
    await withoutUnhandled(async () => {
      for (const [what, answer] of Object.entries(answers)) {
        for (const serving of [{}, { getAgentEvidence: () => undefined }]) {
          let asked = 0;
          const seen = [];
          const analytics = { onEvent: (event) => { seen.push(event); }, getAgentEvidence: (request) => { asked++; return answer(request); } };
          const r = rig(name, { ...ALL, ...serving, analytics });
          assertMarkdown(await r.get(CURL_8), what);
          const reader = await r.get(READER);
          assert.deepEqual([reader.kind, reader.body], ["compact", COMPACT], what);
          assert.deepEqual([asked, seen.length], [2, 2], what);
          assert.ok(!JSON.stringify(seen).includes(SECRET), what);
        }
      }
    });
  });
});

describe("vercel dynamic: the cache", () => {
  for (const name of ["handler", "route"]) {
    test(`${name}: only a reader's request for HTML touches it`, async () => {
      const others = [bot("GPTBot"), { ...bot("GPTBot"), ...MD }, { ...CHATGPT_AGENT, ...MD }, CURL, { ...bot("ExaUser"), ...MD }, BROWSER, { "user-agent": "Claude-User/1.0", ...MD }];
      for (const byAccept of BOOLS) {
        let version = 1;
        const page = () => publicPage(HTML.replace("Plans", `Plans ${version}`), { etag: `"${version}"` });
        const r = rig(name, { observeAgents: true, trustVercelVerifiedBot: true, cache: true, page, ...(byAccept && BY_ACCEPT) });
        const reader = { "user-agent": "Claude-User/1.0" };
        for (const headers of others.slice(0, -1)) await r.get(headers); // these store nothing
        const cold = await r.get(reader);
        assert.deepEqual([cold.kind, r.calls.length], ["compact", others.length], "a miss, although others came first");
        version = 2; // what the others are given now would replace what the cache holds
        for (const headers of others) {
          if (!byAccept && headers.accept === MD.accept && headers["user-agent"] === reader["user-agent"]) continue; // without Markdown an ordinary hit
          const before = r.calls.length;
          const result = await r.get(headers);
          assert.notEqual(result.kind, "compact");
          assert.match(result.body, /Plans 2/, "not from the cache");
          assert.equal(r.calls.length, before + 1);
          const warm = await r.get(reader);
          assert.deepEqual([warm.kind, warm.body, r.calls.length], ["compact", cold.body, before + 1], "still a hit");
        }
      }
    });
  }
});

describe("vercel dynamic: metrics and sinks", () => {
  each("metrics repeat the event's format, with the time and the region", async (name) => {
    let ms = 0;
    const r = rig(name, { observeAgents: true, metrics: true, nowMs: () => (ms += 1), readRegion: () => "iad1", ...BY_ACCEPT });
    for (const [headers, schema, format] of [
      [{ "user-agent": "Claude-User/1.0" }, RESPONSE, "html"], [{ "user-agent": "Claude-User/1.0", ...MD }, RESPONSE, "markdown"], [CURL, OBSERVATION, "markdown"],
      [bot("GPTBot"), OBSERVATION, name === "middleware" ? null : "html"],
    ]) {
      const { event } = await r.get(headers);
      assert.equal(event.schema, schema);
      if (schema === OBSERVATION) assert.equal(event.format, format);
      const { processingUs, ...metrics } = event.metrics;
      assert.ok(Number.isInteger(processingUs) && processingUs > 0);
      assert.deepEqual(metrics, { schema: "marque.metrics.v1", format, region: "iad1", compression: null, compressedBytesBefore: null, compressedBytesAfter: null });
    }
  });

  const CLOCKS = [
    ["a clock and a region", () => { let ms = 0; return { nowMs: () => (ms += 1), readRegion: () => "iad1" }; }, (us) => Number.isInteger(us) && us > 0, "iad1"],
    ["neither", () => ({ nowMs: () => undefined, readRegion: () => undefined }), (us) => us === null, null],
  ];

  each("a reader's event with an agent keeps its metrics, for every outcome", async (name) => {
    const isMiddleware = name === "middleware";
    for (const [clock, makeClock, isTime, region] of CLOCKS) {
      for (const markdown of BOOLS) {
        for (const [outcome, headers, result, format, options = {}] of [
          ["compact", READER, "compact", "html"],
          ["prefers Markdown", { ...READER, ...MD }, "compact", markdown ? "markdown" : "html"],
          ["bypass", { ...READER, "cache-control": "no-transform" }, "original", isMiddleware ? null : "html"],
          ["refused by evidence", READER, "original", isMiddleware ? null : "html", { getAgentEvidence: () => ({ host: { verified: true, family: "GPTBot" } }) }],
          ["passthrough of HTML", READER, "original", "html", { page: () => publicPage(HTML, { "cache-control": "private" }) }],
          ["passthrough of unknown type", READER, "original", null, { page: () => publicPage(HTML, { "content-type": "application/json" }) }],
          ["server error", READER, "error", null, { page: () => new Response("no", { status: 500, headers: { "content-type": "text/html" } }) }],
          ["load error", READER, "error", null, { page: () => { throw new Error("no"); } }],
        ]) {
          const label = JSON.stringify([clock, markdown, outcome]);
          const r = rig(name, { observeAgents: true, metrics: true, markdown, ...makeClock(), ...options });
          await r.get(headers).catch(() => {});
          assert.equal(r.events.length, 1, label);
          const [event] = r.events;
          assert.deepEqual([event.schema, event.reader, event.result, event.format], [RESPONSE, "Claude-User", result, format], label);
          assert.equal(event.agent.schema, "marque.agent.v1", label);
          assert.ok(event.metrics, label);
          const { processingUs, ...metrics } = event.metrics;
          assert.ok(isTime(processingUs), `${label}: ${processingUs}`);
          assert.deepEqual(metrics, { schema: "marque.metrics.v1", format, region, compression: null, compressedBytesBefore: null, compressedBytesAfter: null }, label);
          // Without `metrics` the format is all there is.
          const plain = rig(name, { observeAgents: true, metrics: false, markdown, ...makeClock(), ...options });
          await plain.get(headers).catch(() => {});
          assert.equal(plain.events[0].format, format, label);
          assert.equal("metrics" in plain.events[0], false, label);
        }
      }
    }
  });

  each("a sink that fails costs nobody the page", async (name) => {
    let count = 0;
    for (const analytics of [() => { count++; throw new Error("down"); }, async () => { count++; throw new Error("down"); }]) {
      const r = rig(name, { observeAgents: true, metrics: true, analytics, ...BY_ACCEPT });
      assert.equal((await r.get({ "user-agent": "Claude-User/1.0" })).kind, "compact");
      assertMarkdown(await r.get(CURL));
      assertOriginal(await r.get(bot("GPTBot")));
    }
    assert.equal(count, 6);
  });

  each("a page that cannot be loaded is one error", async (name) => {
    const r = rig(name, { observeAgents: true, page: () => { throw new Error("secret"); }, ...BY_ACCEPT });
    const send = r.get(CURL);
    if (name === "middleware") assertOriginal(await send);
    else await assert.rejects(send, /secret/);
    const [{ schema, result, reason, format }, ...more] = r.events;
    assert.deepEqual([schema, result, reason, format, more], [OBSERVATION, "error", name === "middleware" ? "adapter_error" : "upstream_error", null, []]);
  });
});
