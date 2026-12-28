// Site-configured actions where a page is loaded per request: createHandler() on its own, createHandleRequest() with
// the routing rules in front of it, and createMiddleware(). What core makes of an action is for core's own tests; here
// it counts who gets it, in which format, with which headers, and that the page cache never sees it. Offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { validateAnalyticsEvent } from "../../analytics/index.mjs";
import { compareActionContracts, parseMarkdownActions } from "../../core/actions.mjs";
import { extractActions, htmlToMarkdown, optimizeHtml, prepareActions } from "../../core/index.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { createCompactHtmlCache, createMemoryCacheStore } from "../../cache/index.mjs";
import { DEFAULT_MIDDLEWARE_PATH, MIDDLEWARE_NEXT_HEADER, createHandleRequest, createHandler, createMiddleware } from "./index.mjs";

const SITE_ORIGIN = "https://example.com";
/** Where requests go. It is not the site's origin, so a request's host in an answer would show. */
const BASE = "https://preview.example";
const PATH = "/products";
const OTHER = "/pricing";
const PATHS = [PATH, OTHER];
const ENDPOINT = "/api/availability";
const TITLE = "Check availability";
const BOOLS = [false, true];

const ACTION = {
  path: PATH,
  title: TITLE,
  endpoint: ENDPOINT,
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
  ],
};
const ACTIONS = [ACTION];

/** The form a person would write for ACTION. Only its contract counts, not its markup. */
const expectedAction = (origin, endpoint) => extractActions(`<form action="${endpoint}" method="get" aria-label="${TITLE}">
<label>Product <select name="sku" required><option value="desk">Desk</option><option value="chair">Chair</option></select></label>
<label>Store <select name="store" required><option value="north">North</option><option value="south">South</option></select></label>
<button type="submit">${TITLE}</button></form>`, { url: origin + PATH }).actions[0];

const NATIVE_FORM = '<form action="/search" method="get" aria-label="Search guides"><label>Topic <input name="q" required></label><button type="submit">Search</button></form>';
const CANONICAL = `<link rel="canonical" href="${SITE_ORIGIN}${PATH}">`;
const pageOf = (head, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Products</title>${head}</head><body><main>${body}</main></body></html>`;
const TEXT = "<h1>Products</h1><p>Standing desks and task chairs ship within two business days.</p>";
const LARGE_SCRIPT = `<script>${"window.state = 1;".repeat(300)}</script>`;

/** Marque removes far more here than an action needs. */
const HTML = pageOf(`${CANONICAL}<meta name="robots" content="noindex, follow"><style>.a{color:red}</style>${LARGE_SCRIPT}`, TEXT + NATIVE_FORM);
const OTHER_HTML = pageOf(LARGE_SCRIPT, "<h1>Pricing</h1><p>Starter is $19 per seat per month, billed monthly.</p>");
/** Marque saves few bytes here in either format, far fewer than any action needs. */
const SMALL_HTML = pageOf("<!-- build 41 -->", TEXT);
/** Two descriptions with escaped brackets make Markdown larger than compact HTML with the same actions. */
const HTML_ONLY = pageOf(LARGE_SCRIPT, TEXT);
const LONG_ACTIONS = ["stock", "quotes"].map((name) => ({
  path: PATH, title: `Find ${name}`, description: "[]".repeat(145), endpoint: `/api/${name}`,
  fields: [{ name: "count", label: "Count", type: "number", required: true }],
}));
/** Compact HTML is no problem here, but core cannot tell whether the price has cents or a footnote, so there is no Markdown. */
const NO_MARKDOWN = pageOf(LARGE_SCRIPT, `${TEXT}<p>Chairs start at $19<sup>99</sup> each.</p>`);
/** Nothing here can be removed, but as Markdown it is smaller: by far, or by less than an action needs. */
const CLEAN_LONG = pageOf("", `${TEXT}<ul>${Array.from({ length: 300 }, (_, i) => `<li>Chair model number ${i}</li>`).join("")}</ul>`);
const CLEAN_SMALL = pageOf("", TEXT);

const bytesOf = (text) => Buffer.byteLength(text);

const MD = { accept: "text/markdown" };
const READER = { "user-agent": "Claude-User/1.0", accept: "text/html" };
const READER_MD = { ...READER, ...MD };
const CURL = { "user-agent": "curl/8.0", ...MD };
const BROWSER = { "user-agent": USER_AGENTS.browsers.Chrome, accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", etag: '"v1"', "last-modified": "Wed, 23 Dec 2026 08:00:00 GMT",
  "vercel-cdn-cache-control": "max-age=60", "x-vercel-cache": "HIT", "x-page": "own",
};
const publicPage = (html, headers = {}) => new Response(html, { headers: { ...PAGE_HEADERS, ...headers } });
/** The site: `html` on the page with the action, and an ordinary page beside it. */
const site = (html = HTML, headers) => (request) =>
  (new URL(request.url).pathname === OTHER ? publicPage(OTHER_HTML) : publicPage(html, headers));

/** Each entry point as `{ send(request), calls }`. `calls` has the request for each time a page was loaded. */
const ENTRIES = {
  handler: (options, page) => {
    const calls = [];
    const upstream = async (request) => { calls.push(request); return page(request); };
    const handlers = createHandler({ paths: PATHS, upstream, ...options });
    return { calls, send: (request) => handlers[request.method](new Request(request.url.replace(BASE, `${BASE}/api/marque`), request)) };
  },
  route: (options, page) => {
    const calls = [];
    const upstream = async (request) => { calls.push(request); return page(request); };
    return { calls, send: createHandleRequest({ paths: PATHS, upstream, ...options }) };
  },
  middleware: (options, page) => {
    const calls = [];
    return { calls, send: createMiddleware({ paths: PATHS, loadPage: async (path, request) => { calls.push(request); return page(request); }, ...options }) };
  },
};
const NAMES = Object.keys(ENTRIES);
const HANDLERS = ["handler", "route"];
const each = (title, fn, names = NAMES) => {
  for (const name of names) test(`${name}: ${title}`, () => fn(name));
};

function rig(name, { page = site(), ...options } = {}) {
  const events = [];
  const { calls, send } = ENTRIES[name]({ analytics: (event) => { events.push(event); }, siteOrigin: SITE_ORIGIN, ...options }, page);
  return {
    calls,
    events,
    /** The answer, as "markdown", "compact" or "original", and the event it sent, if any. */
    async get(headers, { method = "GET", path = PATH, query = "" } = {}) {
      const seen = events.length;
      const response = await send(new Request(BASE + path + query, { method, headers }));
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
const configured = (name, options) => rig(name, { actions: ACTIONS, ...options });

/** The site's own page, with its own headers. The middleware lets the static file answer. */
function assertOriginal(result, label, html = HTML) {
  assert.equal(result.kind, "original", label);
  if (result.isNext) return;
  assert.equal(result.body, html, label);
  assert.deepEqual(Object.fromEntries(result.headers), PAGE_HEADERS, label);
}

/** A rewritten page carries nothing that describes the original, and nothing a shared cache could use. */
function assertPrivate({ status, headers }, { variesOnAccept }, label) {
  assert.equal(status, 200, label);
  assert.equal(headers.get("cache-control"), "private, no-store", label);
  assert.deepEqual(headers.get("vary").split(", ").sort(), variesOnAccept ? ["Accept", "User-Agent"] : ["User-Agent"], label);
  for (const name of ["etag", "last-modified", "vercel-cdn-cache-control", "x-vercel-cache"]) assert.equal(headers.has(name), false, `${label}: ${name}`);
  assert.equal(headers.get("x-page"), "own", label);
}

/** Exactly one of `actions` is the configured one, with its whole contract, on the site's own origin. */
function assertAction(actions, label, { endpoint = ENDPOINT, origin = SITE_ORIGIN } = {}) {
  const found = actions.filter((action) => action.endpoint === origin + endpoint);
  assert.equal(found.length, 1, `${label}: the action, once`);
  assert.equal(compareActionContracts(expectedAction(origin, endpoint), found[0]), null, label);
  assert.equal(found[0].title, TITLE, label);
}

function assertCompact(result, label, { original = HTML, native = true, variesOnAccept = false, ...action } = {}) {
  assert.equal(result.kind, "compact", label);
  assert.match(result.headers.get("content-type"), /^text\/html\b/, label);
  assertPrivate(result, { variesOnAccept }, label);
  assert.ok(bytesOf(result.body) < bytesOf(original), `${label}: smaller than the original`);
  assert.ok(!result.body.includes(new URL(BASE).host), `${label}: never the request's host`);
  const { actions, rejected } = extractActions(result.body, { url: (action.origin ?? SITE_ORIGIN) + PATH });
  assert.deepEqual(rejected, [], label);
  assertAction(actions, label, action);
  assert.equal(actions.length, native ? 2 : 1, `${label}: with the page's own form`);
}

function assertMarkdown(result, label, { original = HTML, native = true, ...action } = {}) {
  assert.equal(result.kind, "markdown", label);
  assert.equal(result.headers.get("content-type"), "text/markdown; charset=utf-8", label);
  assert.equal(result.headers.get("x-content-type-options"), "nosniff", label);
  assertPrivate(result, { variesOnAccept: true }, label);
  assert.ok(bytesOf(result.body) < bytesOf(original), `${label}: smaller than the original`);
  assert.ok(!result.body.includes(new URL(BASE).host), `${label}: never the request's host`);
  const actions = parseMarkdownActions(result.body);
  assertAction(actions, label, action);
  assert.equal(actions.length, native ? 2 : 1, `${label}: with the page's own form`);
  const sections = result.body.split("\n## Actions\n");
  assert.equal(sections.length, native ? 3 : 2, `${label}: only the page's own form gets a second section`);
  const [intro, leading, own = ""] = sections;
  assert.ok(intro.trimEnd().endsWith("<!-- Start of actions -->"), `${label}: leading section opens with start marker`);
  const [configured, prose] = leading.split("<!-- End of actions -->");
  assert.match(prose, /Standing desks and task chairs/, label);
  assert.equal(own.includes("/search"), native, label);
  for (const text of [TITLE, "Store", "North"]) {
    assert.ok(configured.includes(text), `${label}: "${text}" is in the leading section`);
    assert.ok(![intro, prose, own].some(part => part.includes(text)), `${label}: "${text}" is in that section only`);
  }
}

const hasAction = ({ body }) => body !== null && (body.includes(ENDPOINT) || body.includes(TITLE));
/** What an answer is, without what differs between two equal ones. */
const comparable = ({ kind, status, headers, body, event }) => ({ kind, status, headers: [...headers], body, event: event && { ...event, ts: null } });

const MAKERS = {
  createHandler: (options) => createHandler({ paths: PATHS, siteOrigin: SITE_ORIGIN, ...options }),
  createHandleRequest: (options) => createHandleRequest({ paths: PATHS, upstream: site(), siteOrigin: SITE_ORIGIN, ...options }),
  createMiddleware: (options) => createMiddleware({ paths: PATHS, loadPage: () => null, siteOrigin: SITE_ORIGIN, ...options }),
};
const eachMaker = (title, fn) => {
  for (const [name, make] of Object.entries(MAKERS)) test(`${name}: ${title}`, () => fn(make, name));
};

describe("fixtures", () => {
  test("each page has the room it is there for", () => {
    assert.ok(optimizeHtml(SMALL_HTML) !== null && bytesOf(SMALL_HTML) - bytesOf(optimizeHtml(SMALL_HTML)) < 50);
    assert.equal(htmlToMarkdown(optimizeHtml(NO_MARKDOWN)), null);
    for (const html of [HTML, HTML_ONLY, NO_MARKDOWN]) assert.ok(bytesOf(html) - bytesOf(optimizeHtml(html)) > 4000);
    for (const html of [CLEAN_LONG, CLEAN_SMALL]) {
      assert.equal(optimizeHtml(html), html, "nothing to remove");
      assert.ok(bytesOf(htmlToMarkdown(html, { url: SITE_ORIGIN + PATH })) < bytesOf(html));
    }
  });
});

describe("vercel dynamic actions: options", () => {
  each("undefined and [] are exactly the same as no option", async (name) => {
    const requests = [READER, READER_MD, CURL, BROWSER].flatMap((headers) => PATHS.map((path) => [headers, { path }]));
    for (const options of [{}, { siteOrigin: null }, { markdown: true, markdownByAccept: true, observeAgents: true }, { siteOrigin: "http://example.com", markdown: true }]) {
      const withCache = name === "middleware" ? options : { ...options, cache: true };
      const baseline = rig(name, withCache);
      const rigs = [undefined, []].map((actions) => rig(name, { ...withCache, actions }));
      for (const [headers, spec] of [...requests, ...requests]) {
        const expected = comparable(await baseline.get(headers, spec));
        for (const r of rigs) assert.deepEqual(comparable(await r.get(headers, spec)), expected);
      }
      for (const r of rigs) assert.equal(r.calls.length, baseline.calls.length);
    }
  });

  each("a page without an action is not touched by another page's", async (name) => {
    for (const options of [{}, { markdown: true, markdownByAccept: true, observeAgents: true }]) {
      const [r, baseline] = [configured(name, options), rig(name, options)];
      for (const headers of [READER, READER_MD, CURL, BROWSER]) {
        assert.deepEqual(comparable(await r.get(headers, { path: OTHER })), comparable(await baseline.get(headers, { path: OTHER })));
      }
    }
  });

  eachMaker("an invalid configuration throws a TypeError that repeats nothing of it", (make, name) => {
    const SECRET = "hunter2";
    const invalid = {
      null: null,
      object: { [SECRET]: ACTIONS },
      string: JSON.stringify([{ ...ACTION, title: SECRET }]),
      "entry that is null": [null],
      "entry without an endpoint": [{ path: PATH, title: SECRET, fields: [] }],
      "path that is not enrolled": [{ ...ACTION, path: `/${SECRET}` }],
      "endpoint that is the page": [{ ...ACTION, title: SECRET, endpoint: PATH }],
      "endpoint that is another enrolled page": [{ ...ACTION, title: SECRET, endpoint: OTHER }],
      "endpoint on another site": [{ ...ACTION, endpoint: `https://${SECRET}.example/find` }],
      "scheme-relative endpoint": [{ ...ACTION, endpoint: `//${SECRET}.example/find` }],
    };
    for (const [what, actions] of Object.entries(invalid)) {
      assert.throws(() => make({ actions }), (error) => {
        assert.ok(error instanceof TypeError, `${name}: ${what}`);
        assert.match(error.message, /action/i, `${name}: ${what}`);
        assert.ok(!error.message.includes(SECRET), `${name}: ${what}`);
        return true;
      }, `${name}: ${what}`);
    }
  });

  test("an endpoint may not be Marque's own path, or be below it", () => {
    const refused = /^TypeError: marque: an action's endpoint must not be under the path reserved for Marque itself$/;
    const at = (endpoint) => ({ actions: [{ ...ACTION, endpoint }] });
    const { createHandler: handler, createHandleRequest: route, createMiddleware: middleware } = MAKERS;
    for (const make of [handler, route]) {
      for (const endpoint of ["/api/marque", "/api/marque/products"]) {
        assert.throws(() => make(at(endpoint)), refused);
        make({ ...at(endpoint), prefix: "/internal/reader" });
      }
      assert.throws(() => make({ ...at("/internal/reader/x"), prefix: "/internal/reader" }), refused);
      assert.throws(() => make(at("/api/%6darque/x")), TypeError, "however it is spelled");
      make(at("/api/marque-products")); // only looks alike
    }
    for (const endpoint of [`/${DEFAULT_MIDDLEWARE_PATH}`, `/${DEFAULT_MIDDLEWARE_PATH}/x`]) {
      assert.throws(() => middleware(at(endpoint)), refused);
      middleware({ ...at(endpoint), internalPath: "/_own" });
    }
    assert.throws(() => middleware({ ...at("/_own/x"), internalPath: "/_own" }), refused);
    middleware(at("/api/marque/products")); // the handler's path means nothing here
  });

  eachMaker("siteOrigin is required and trusted: https, or http on this machine", (make) => {
    for (const markdown of BOOLS) {
      for (const siteOrigin of [undefined, null]) {
        assert.throws(() => make({ actions: ACTIONS, markdown, siteOrigin }), /^TypeError: marque: siteOrigin is required when actions are configured$/);
      }
      for (const siteOrigin of ["http://example.com", "http://127.0.0.1.example.com", "http://192.168.0.1:3000", "http://notlocalhost"]) {
        assert.throws(() => make({ actions: ACTIONS, markdown, siteOrigin }), /^TypeError: marque: siteOrigin must use https when actions are configured, except on a loopback host$/);
        make({ markdown, siteOrigin }); // still good without actions
      }
      for (const siteOrigin of ["https://site.invalid", "http://site.invalid", "https://user:pw@example.com", "https://example.com/a", "example.com"]) {
        assert.throws(() => make({ actions: ACTIONS, markdown, siteOrigin }), (error) => error instanceof TypeError && !error.message.includes("pw"));
      }
      for (const siteOrigin of [SITE_ORIGIN, `${SITE_ORIGIN}/`, "http://127.0.0.1:3000", "http://localhost:3000", "http://[::1]:3000", "http://shop.localhost:3000"]) {
        make({ actions: ACTIONS, markdown, siteOrigin });
      }
    }
  });

  each("the configuration is read once, and core's prepared actions are as good", async (name) => {
    const mutable = structuredClone(ACTIONS);
    const r = rig(name, { actions: mutable });
    mutable[0].endpoint = "/api/changed";
    mutable.length = 0;
    assertCompact(await r.get(READER), "changed later");
    assertCompact(await rig(name, { actions: prepareActions(ACTIONS, { paths: PATHS }) }).get(READER), "prepared");
  });

  test("the modules use Web APIs only", () => {
    for (const name of ["handler", "middleware", "index"]) {
      assert.ok(!/["']node:/.test(readFileSync(new URL(`./${name}.mjs`, import.meta.url), "utf8")), name);
    }
  });
});

describe("vercel dynamic actions: who gets what", () => {
  each("readers get compact HTML with the action, also with Markdown off", async (name) => {
    for (const markdown of BOOLS) {
      const r = configured(name, { markdown });
      for (const [reader, ua] of Object.entries(USER_AGENTS.readers)) {
        assertCompact(await r.get({ "user-agent": ua, accept: "text/html" }), reader, { variesOnAccept: markdown });
      }
      if (!markdown) assertCompact(await r.get(READER_MD), "Markdown is off");
    }
  });

  each("with Markdown on, a reader that prefers it gets the configured action before the prose and the head's rules as headers", async (name) => {
    const result = await configured(name, { markdown: true }).get(READER_MD);
    assertMarkdown(result, name);
    assert.equal(result.headers.get("link"), `<${SITE_ORIGIN}${PATH}>; rel="canonical"`);
    assert.equal(result.headers.get("x-robots-tag"), "noindex, follow");
  });

  each("Markdown names the page's own URL when the page names no canonical one, and none when it names several", async (name) => {
    for (const [head, link] of [["", `<${SITE_ORIGIN}${PATH}>; rel="canonical"`], ['<link rel="canonical" href="/a"><link rel="canonical" href="/b">', null]]) {
      const page = site(HTML.replace(CANONICAL, head));
      for (const headers of [READER_MD, CURL]) {
        const result = await configured(name, { markdown: true, markdownByAccept: true, page }).get(headers);
        assertMarkdown(result, head);
        assert.equal(result.headers.get("link"), link, head);
      }
      const compact = await configured(name, { markdown: true, page }).get(READER);
      assert.equal(compact.headers.get("link"), null, "compact HTML still says it in its head");
    }
  });

  each("a client that is not a reader gets the same Markdown, and only when it asks", async (name) => {
    const r = configured(name, { markdown: true, markdownByAccept: true });
    const [unknown, reader] = [await r.get(CURL), await r.get(READER_MD)];
    assertMarkdown(unknown, name);
    assert.equal(unknown.body, reader.body);
    assertOriginal(await r.get({ "user-agent": "curl/8.0" }), "without the wish");
    assertOriginal(await configured(name, { markdown: true }).get(CURL), "without the option");
  });

  each("everyone else gets the site's own page", async (name) => {
    const r = configured(name, { markdown: true, markdownByAccept: true });
    for (const [label, headers, spec] of [
      ["browser", BROWSER], ["browser asking for Markdown", { ...BROWSER, ...MD, "sec-fetch-mode": "navigate" }],
      ["crawler", { "user-agent": USER_AGENTS.searchCrawlers.Googlebot, ...MD }], ["query", READER, { query: "?sku=desk" }],
      ["cookie", { ...READER, cookie: "a=b" }], ["HEAD", READER, { method: "HEAD" }],
    ]) assertOriginal(await r.get(headers, spec), label);
  });

  each("a conditional request is still for the site to answer", async (name) => {
    const page = () => new Response(null, { status: 304, headers: { etag: '"v1"' } });
    const r = configured(name, { markdown: true, page });
    for (const headers of [READER, READER_MD]) {
      const result = await r.get({ ...headers, "if-none-match": '"v1"' });
      assert.equal(result.kind, "original");
      if (!result.isNext) assert.equal(result.status, 304);
    }
  });

  each("a loopback siteOrigin works for a test on this machine", async (name) => {
    const origin = "http://127.0.0.1:3000";
    const page = site(HTML.replace(CANONICAL, ""));
    const r = configured(name, { markdown: true, siteOrigin: origin, page });
    assertCompact(await r.get(READER), "HTML", { origin, variesOnAccept: true });
    assertMarkdown(await r.get(READER_MD), "Markdown", { origin });
  });

  test("middleware: the site's own headers stay, with what the page's head says merged in", async () => {
    const responseHeaders = { "x-robots-tag": "noarchive", link: "</a.css>; rel=preload", "x-content-type-options": "off", "content-security-policy": "default-src 'self'" };
    const r = configured("middleware", { markdown: true, markdownByAccept: true, responseHeaders, page: site(HTML, { "x-robots-tag": "noai" }) });
    for (const headers of [READER_MD, CURL]) {
      const { vary, ...rest } = Object.fromEntries((await r.get(headers)).headers);
      assert.deepEqual(rest, {
        "content-type": "text/markdown; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "x-page": "own",
        "content-security-policy": "default-src 'self'", "x-robots-tag": "noarchive, noindex, follow",
        link: `</a.css>; rel=preload, <${SITE_ORIGIN}${PATH}>; rel="canonical"`,
      });
    }
    const compact = await r.get(READER);
    assertCompact(compact, "HTML", { variesOnAccept: true });
    for (const [key, value] of Object.entries(responseHeaders)) assert.equal(compact.headers.get(key), value, key);
  });
});

describe("vercel dynamic actions: size", () => {
  each("actions that fit only in HTML: a reader gets that, and any other client never does", async (name) => {
    const options = { markdown: true, markdownByAccept: true, page: site(HTML_ONLY) };
    assert.equal((await rig(name, options).get(READER_MD)).kind, "markdown", "fixture sanity: Markdown without the actions");
    const r = rig(name, { ...options, actions: LONG_ACTIONS });
    const result = await r.get(READER_MD);
    assert.equal(result.kind, "compact", "never Markdown without them");
    assertPrivate(result, { variesOnAccept: true }, name);
    assert.ok(bytesOf(result.body) < bytesOf(HTML_ONLY));
    const { actions } = extractActions(result.body, { url: SITE_ORIGIN + PATH });
    assert.deepEqual(actions.map(({ endpoint }) => endpoint), LONG_ACTIONS.map(({ endpoint }) => SITE_ORIGIN + endpoint));
    assert.equal(result.event.metrics.format, "html");
    // What this client may have is up to core, as long as it is no compact HTML and no larger than the original.
    const unknown = await r.get(CURL);
    assert.notEqual(unknown.kind, "compact");
    if (unknown.kind === "original") assertOriginal(unknown, name, HTML_ONLY);
    else assert.ok(bytesOf(unknown.body) < bytesOf(HTML_ONLY));
  });

  each("a page without usable Markdown: a reader gets HTML with the action, any other client the original", async (name) => {
    const r = configured(name, { markdown: true, markdownByAccept: true, page: site(NO_MARKDOWN) });
    assertCompact(await r.get(READER_MD), name, { original: NO_MARKDOWN, native: false, variesOnAccept: true });
    assertOriginal(await r.get(CURL), name, NO_MARKDOWN);
  });

  each("an action that fits nowhere is left out, and everyone gets what they got without it", async (name) => {
    for (const html of [SMALL_HTML, CLEAN_SMALL]) {
      for (const markdown of BOOLS) {
        const options = { markdown, markdownByAccept: true, page: site(html) };
        const [r, plain] = [configured(name, options), rig(name, options)];
        for (const headers of [READER, READER_MD, CURL]) {
          const [result, expected] = [await r.get(headers), await plain.get(headers)];
          assert.deepEqual([result.kind, result.body], [expected.kind, expected.body]);
          assert.equal(hasAction(result), false);
          assert.deepEqual([result.event?.result, result.event?.reason], [expected.event?.result, expected.event?.reason]);
        }
        assert.equal((await r.get(READER)).kind, html === SMALL_HTML ? "compact" : "original");
      }
    }
  });

  each("a page with nothing to remove gets its action in Markdown, where there is room", async (name) => {
    const r = configured(name, { markdown: true, markdownByAccept: true, page: site(CLEAN_LONG) });
    for (const headers of [READER_MD, CURL]) assertMarkdown(await r.get(headers), name, { original: CLEAN_LONG, native: false });
    assertOriginal(await r.get(READER), "HTML would grow", CLEAN_LONG);
  });

  each("a page core refuses stays the site's own", async (name) => {
    const r = configured(name, { markdown: true, markdownByAccept: true, page: site(HTML, { "cache-control": "private" }) });
    for (const headers of [READER, READER_MD, CURL]) {
      const result = await r.get(headers);
      assert.equal(result.kind, "original");
      if (!result.isNext) assert.equal(result.body, HTML);
    }
  });
});

describe("vercel dynamic actions: the site's own converter and negotiation", () => {
  each("htmlToMarkdown is not called for a page with an action, and still is for the others", async (name) => {
    const seen = [];
    const htmlToMarkdown = (html) => { seen.push(html); return "# Own Markdown, without any action"; };
    const r = configured(name, { markdown: true, markdownByAccept: true, htmlToMarkdown });
    for (const headers of [READER_MD, CURL]) assertMarkdown(await r.get(headers), name);
    assertCompact(await r.get(READER), name, { variesOnAccept: true });
    assert.deepEqual(seen, []);
    for (const headers of [READER_MD, CURL]) assert.equal((await r.get(headers, { path: OTHER })).body, "# Own Markdown, without any action");
    assert.equal(seen.length, 2);
  });

  each("prefersMarkdown has the last word for a reader, both ways", async (name) => {
    for (const accept of ["text/html", "*/*", undefined]) {
      const headers = { "user-agent": READER["user-agent"], ...(accept && { accept }) };
      assertMarkdown(await configured(name, { markdown: true, prefersMarkdown: () => true }).get(headers), `yes to ${accept}`);
      assertCompact(await configured(name, { markdown: false, prefersMarkdown: () => true }).get(headers), "Markdown is off");
    }
    for (const prefersMarkdown of [() => false, () => { throw new Error("no"); }]) {
      const r = configured(name, { markdown: true, markdownByAccept: true, prefersMarkdown });
      assertCompact(await r.get(READER_MD), "no", { variesOnAccept: true });
      assertOriginal(await r.get(CURL), "no, and not a reader");
    }
    // It cannot give Markdown to a client that is no reader and does not ask for it.
    assertOriginal(await configured(name, { markdown: true, markdownByAccept: true, prefersMarkdown: () => true }).get({ "user-agent": "curl/8.0" }));
  });

  each("the evidence is about the request as it came, and is asked for once", async (name) => {
    const asked = [];
    const verified = [];
    const getAgentEvidence = (request) => {
      asked.push(request.headers.get("accept"));
      return { verifySignature: (signed) => { verified.push(signed.headers.get("accept")); return null; } };
    };
    const r = configured(name, { markdown: true, prefersMarkdown: () => true, getAgentEvidence });
    assertMarkdown(await r.get({ ...READER, accept: "text/html" }), name);
    assert.deepEqual(asked, ["text/html"]);
    assert.ok(verified.length <= 1 && verified.every((accept) => accept === "text/html"));
  });
});

const STORE_METHODS = ["getUrl", "put", "invalidateUrl", "invalidatePath", "clear", "beginFetch", "renew", "supersede", "validate", "deleteEntry"];

/** A store several instances can share: asynchronous, and only copies of data cross over. `calls` names each use. */
function sharedStore() {
  const memory = createMemoryCacheStore();
  const calls = [];
  const store = Object.fromEntries(STORE_METHODS.map((method) => [method, async (...args) => {
    calls.push(method);
    return structuredClone(await memory[method](...structuredClone(args)));
  }]));
  return { store, calls };
}

const PATIENT = 30_000; // no store operation may time out, even on a busy machine
const CACHES = {
  memory: () => ({ calls: [], cache: createCompactHtmlCache() }),
  "shared store": () => {
    const { store, calls } = sharedStore();
    return { calls, cache: createCompactHtmlCache({ store, storeTimeoutMs: PATIENT }) };
  },
  frontCache: () => {
    const { store, calls } = sharedStore();
    return { calls, cache: createCompactHtmlCache({ store, frontCache: true, storeTimeoutMs: PATIENT }) };
  },
};

describe("vercel dynamic actions: the page cache", () => {
  for (const [kind, open] of Object.entries(CACHES)) {
    each(`${kind}: a page with an action neither reads nor changes it, and a rollback needs no purge`, async (name) => {
      const { cache, calls } = open();
      const plain = rig(name, { cache });
      const first = await plain.get(READER);
      assert.equal((await plain.get(READER)).body, first.body);
      assert.deepEqual([first.kind, hasAction(first), plain.calls.length, cache.stats().hits], ["compact", false, 1, 1], "fixture sanity: the page is in the cache");

      const r = configured(name, { cache, markdown: true, markdownByAccept: true });
      const before = [cache.stats(), calls.length];
      for (const headers of [READER, READER, { ...READER, "cache-control": "no-store" }, { ...READER, "cache-control": "no-cache" }]) {
        assertCompact(await r.get(headers), kind, { variesOnAccept: true });
      }
      for (const headers of [READER_MD, CURL]) assertMarkdown(await r.get(headers), kind);
      assert.equal(r.calls.length, 6, "each visit loads the page");
      assert.deepEqual([cache.stats(), calls.length], before, "no activity at all");

      const loads = r.calls.length;
      const others = [await r.get(READER, { path: OTHER }), await r.get(READER, { path: OTHER })];
      assert.equal(others[0].body, others[1].body);
      assert.deepEqual([r.calls.length - loads, cache.stats().hits], [1, 2], "a page without an action is still cached");

      const rolledBack = rig(name, { cache });
      assert.equal((await rolledBack.get(READER)).body, first.body);
      assert.deepEqual([rolledBack.calls.length, cache.stats().hits], [0, 3], "the entry from before is as good as ever");
    }, HANDLERS);
  }

  each("an empty cache stays empty", async (name) => {
    const cache = createCompactHtmlCache();
    const r = configured(name, { cache, analytics: null }); // get() expects its own event, and these overlap
    await Promise.all([r.get(READER), r.get(READER), r.get(READER)]);
    assert.equal(r.calls.length, 3, "nobody waits for anyone");
    assert.deepEqual(cache.stats(), createCompactHtmlCache().stats());
  }, HANDLERS);

  each("loadPage still comes first, and null still falls back to the app", async (name) => {
    const cache = createCompactHtmlCache();
    const loaded = [];
    let answer = () => publicPage(HTML);
    const r = configured(name, { cache, markdown: true, loadPage: (path) => { loaded.push(path); return answer(); } });
    assertCompact(await r.get(READER), "loadPage", { variesOnAccept: true });
    assertMarkdown(await r.get(READER_MD), "loadPage");
    assert.deepEqual([loaded, r.calls.length], [[PATH, PATH], 0]);
    answer = () => null;
    assertCompact(await r.get(READER), "the app", { variesOnAccept: true });
    assert.deepEqual([loaded.length, r.calls.length], [3, 1]);
    assert.deepEqual(cache.stats(), createCompactHtmlCache().stats());
  }, HANDLERS);
});

describe("vercel dynamic actions: events", () => {
  each("the same fields as without actions, the right sizes, and nothing about the action", async (name) => {
    let ms = 0;
    for (const extra of [{}, { observeAgents: true }, { metrics: true, nowMs: () => (ms += 1), readRegion: () => "iad1" }]) {
      for (const markdown of BOOLS) {
        const options = { markdown, markdownByAccept: true, ...extra };
        const [r, baseline] = [configured(name, options), rig(name, options)];
        for (const headers of [READER, READER_MD, CURL, BROWSER]) {
          const [result, plain] = [await r.get(headers), await baseline.get(headers)];
          const label = JSON.stringify([options, headers]);
          assert.equal(result.kind, plain.kind, label);
          assert.equal(result.event === null, plain.event === null, label);
          if (result.event === null) continue;
          const facts = ({ ts, htmlBytesAfter, metrics, ...event }) => ({ ...event, metrics: metrics && [metrics.format, Object.keys(metrics)] });
          assert.deepEqual(facts(result.event), facts(plain.event), label);
          if (result.kind !== "original") {
            assert.equal(result.event.htmlBytesBefore, bytesOf(HTML), label);
            assert.equal(result.event.htmlBytesAfter, bytesOf(result.body), label);
          }
          const text = JSON.stringify(result.event);
          for (const secret of [ENDPOINT, TITLE, "store", "Desk", "action"]) assert.ok(!text.includes(secret), `${label}: ${secret}`);
        }
      }
    }
  });
});

describe("vercel dynamic actions: exposures", () => {
  const IDS = Object.freeze({ [ENDPOINT]: "check_stock" });
  const TS = "2026-12-24T12:00:00Z";
  const exposure = (overrides = {}) => ({
    schema: "marque.action.v1", ts: TS, environment: "production", adapter: "vercel", page: PATH, action: "check_stock",
    stage: "exposure", reader: "Claude-User", format: "html", outcome: null, ...overrides,
  });
  const isAction = (event) => event.schema === "marque.action.v1";

  /** The site with ACTION on it and aliases for it. `ask()` gives the answer's text or null, its headers, and its events. */
  function counted(name, { page = site(), analytics = {}, ...options } = {}) {
    const events = [];
    const collector = analytics && { now: () => TS, onEvent: (event) => { events.push(event); }, ...analytics };
    const { send, calls } = ENTRIES[name]({ siteOrigin: SITE_ORIGIN, actions: ACTIONS, actionIds: IDS, ...options, analytics: collector }, page);
    return {
      events, calls,
      async ask(headers = READER, { method = "GET", path = PATH, query = "" } = {}) {
        events.length = 0;
        const response = await send(new Request(BASE + path + query, { method, headers }));
        const isNext = response.headers.get(MIDDLEWARE_NEXT_HEADER) === "1";
        return { body: isNext ? null : await response.text(), headers: Object.fromEntries(response.headers), all: [...events], exposures: events.filter(isAction) };
      },
    };
  }

  each("one exposure follows the response event, in the format served", async (name) => {
    for (const options of [{}, { observeAgents: true }, { metrics: true }]) {
      const r = counted(name, { markdown: true, markdownByAccept: true, ...options });
      for (const [headers, format, reader] of [[READER, "html", "Claude-User"], [READER_MD, "markdown", "Claude-User"], [CURL, "markdown", null]]) {
        const { body, all, exposures } = await r.ask(headers);
        assert.ok(body.includes(ENDPOINT));
        assert.deepEqual(exposures, [exposure({ format, reader })]);
        assert.deepEqual(validateAnalyticsEvent(exposures[0]), { ok: true });
        // The client that only its Accept names has no other event until agents are observed.
        assert.deepEqual(all.map(isAction), reader === null && !options.observeAgents ? [true] : [false, true]);
      }
    }
  });

  each("without actionIds, analytics or actions, everything is as it was", async (name) => {
    const plain = await counted(name, { actionIds: undefined }).ask();
    assert.equal(plain.all.length, 1);
    for (const actionIds of [null, {}, new Map(), [], "check_stock", { [ENDPOINT]: "Check Stock" }, { [SITE_ORIGIN + ENDPOINT]: "check_stock" }, { "/api/other": "other" }]) {
      assert.deepEqual(await counted(name, { actionIds }).ask(), plain, JSON.stringify(actionIds));
    }
    const on = await counted(name).ask();
    assert.deepEqual([on.body, on.headers, on.all.filter((event) => !isAction(event))], [plain.body, plain.headers, plain.all]);
    assert.equal(on.exposures.length, 1);
    for (const analytics of [null, { onEvent: undefined }, { onEvent: undefined, analyticsEngine: { writeDataPoint() { assert.fail("not for this event"); } }, isInternalSubrequest: () => true }]) {
      const off = await counted(name, { analytics }).ask();
      assert.deepEqual([off.body, off.headers, off.all], [plain.body, plain.headers, []]);
    }
    assert.deepEqual((await counted(name, { actions: undefined }).ask()).exposures, []);
  });

  each("the adapter's own option replaces the one in analytics, also when it is empty", async (name) => {
    for (const [actionIds, want] of [[undefined, ["nested"]], [IDS, ["check_stock"]], [new Map([[ENDPOINT, "from-map"]]), ["from-map"]], [{}, []], [null, []]]) {
      const { exposures } = await counted(name, { actionIds, analytics: { actionIds: { [ENDPOINT]: "nested" } } }).ask();
      assert.deepEqual(exposures.map((event) => event.action), want);
    }
  });

  each("page aliases, the environment and several actions carry over", async (name) => {
    const second = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
    const { all, exposures } = await counted(name, {
      actions: [ACTION, second, { ...second, endpoint: "/api/unnamed" }], actionIds: { ...IDS, "/api/shipping": "check-shipping" },
      analytics: { environment: "staging", pageAliases: { [PATH]: "catalog" }, now: undefined },
    }).ask();
    assert.deepEqual(exposures.map(({ page, environment, action }) => [page, environment, action]), [["catalog", "test", "check_stock"], ["catalog", "test", "check-shipping"]]);
    assert.equal(new Set(all.map((event) => event.ts)).size, 1, "one time for the whole request");
  });

  each("only an answer that has the action counts", async (name) => {
    const cases = {
      "no room": [{ page: site(SMALL_HTML) }, READER],
      "an own form for the endpoint": [{ page: site(HTML.replace("/search", ENDPOINT)) }, READER],
      "not cacheable": [{ page: site(HTML, { "cache-control": "private" }) }, READER],
      browser: [{}, BROWSER],
      crawler: [{}, { "user-agent": "Googlebot/2.1", accept: "text/html" }],
      query: [{}, READER, { query: "?a=1" }],
      cookie: [{}, { ...READER, cookie: "a=b" }],
      conditional: [name === "middleware" ? {} : { page: () => new Response(null, { status: 304 }) }, { ...READER, "if-none-match": '"v1"' }],
      HEAD: [{}, READER, { method: "HEAD" }],
      "another page": [{}, READER, { path: OTHER }],
    };
    for (const [what, [options, headers, about]] of Object.entries(cases)) {
      const { exposures } = await counted(name, { markdown: true, markdownByAccept: true, ...options }).ask(headers, about);
      assert.deepEqual(exposures, [], what);
    }
    const down = counted(name, { page: () => { throw new Error("down"); } });
    if (name === "middleware") await down.ask();
    else await assert.rejects(down.ask());
    assert.deepEqual(down.events.map((event) => event.result), ["error"]);
  });

  each("internal requests are not counted, whoever makes them", async (name) => {
    const r = counted(name, { markdown: true, markdownByAccept: true, analytics: { internalHeaders: ["x-own"], isInternalSubrequest: (request) => request.headers.has("x-custom") } });
    for (const header of ["x-own", "x-custom", "x-marque-origin-fetch"]) {
      for (const headers of [READER, CURL]) assert.deepEqual((await r.ask({ ...headers, [header]: "1" })).all, [], header);
    }
  });

  each("waitUntil gets the delivery, and no failure reaches the answer", async (name) => {
    const plain = await counted(name, { actionIds: undefined }).ask();
    const waited = [];
    await counted(name, { waitUntil: (promise) => { waited.push(promise); }, analytics: { onEvent: async () => {} } }).ask();
    assert.equal(waited.length, 2);
    await Promise.all(waited);
    const throws = () => { throw new Error("sink"); };
    for (const options of [
      { analytics: { onEvent: throws } }, { analytics: { onEvent: async () => throws() }, waitUntil: throws },
      { actionIds: { get [ENDPOINT]() { return throws(); } } }, { analytics: { now: throws } }, { analytics: { isInternalSubrequest: throws } },
    ]) {
      const { body, headers } = await counted(name, options).ask();
      assert.deepEqual([body, headers], [plain.body, plain.headers]);
    }
    await new Promise((resolve) => setTimeout(resolve, 5)); // an unhandled rejection would fail this file
  });

  test("middleware: the platform's own waitUntil is used", async () => {
    const waited = [];
    const middleware = createMiddleware({
      paths: PATHS, loadPage: () => publicPage(HTML), siteOrigin: SITE_ORIGIN, actions: ACTIONS, actionIds: IDS, analytics: async () => {},
    });
    await middleware(new Request(BASE + PATH, { headers: READER }), { waitUntil: (promise) => { waited.push(promise); } });
    assert.equal(waited.length, 2);
  });

  each("no endpoint, host, label or header reaches an event", async (name) => {
    const { all } = await counted(name, { markdown: true }).ask({ ...READER_MD, "x-trace": "c4n4ry" });
    assert.equal(all.length, 2);
    for (const secret of [ENDPOINT, TITLE, "example", "c4n4ry", "Desk"]) assert.ok(!JSON.stringify(all).includes(secret), secret);
  });
});
