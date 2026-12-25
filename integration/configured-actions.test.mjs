// Site-configured actions: a site operator lists same-site, read-only GET destinations, and Marque describes them on
// the enrolled page to the clients it rewrites that page for. One configuration must mean the same on every host.
//
// Offline. What a page must be without Marque comes from the origin, never from the adapter under test, and what an
// action must be comes from the plain form in referenceForm(). Validation in full, and each host's own options and
// flags, are for the suites in core/ and adapters/.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { createDefaultViewerRequestRouter } from "../adapters/aws/cloudfront-viewer-request.mjs";
import { createHandler as createAws } from "../adapters/aws/handler.mjs";
import { createOacSignedEvent } from "../adapters/aws/lambda-url-v2.fixtures.mjs";
import { createHandleRequest as createCloudflare } from "../adapters/cloudflare/index.mjs";
import { main as staticMain } from "../adapters/static/build.mjs";
import { createDirHandler, createHandleRequest as createStatic, generateStaticDir } from "../adapters/static/index.mjs";
import { createCompactHtmlCache, createHandleRequest as createVercel, createHandler as createVercelHandler } from "../adapters/vercel/index.mjs";
import { createMiddleware as createVercelMiddleware } from "../adapters/vercel/middleware.mjs";
import { overlayBuildOutput } from "../adapters/vercel/overlay.mjs";
import { buildStaticOutput, createOutputRouter } from "../adapters/vercel/prebuilt.mjs";
import { validateActionEvent, validateEvent } from "../analytics/schema.mjs";
import { runCli } from "../cli/check.mjs";
import { compareActionContracts, extractActions, parseMarkdownActions } from "../core/actions.mjs";
import { htmlToMarkdown, optimize, optimizeHtml, prepareActions, previewActions } from "../core/index.mjs";
import { makeRequest } from "./acceptance/harness.mjs";
import { ENROLLED_PAGES, STALE_HEADERS, USER_AGENTS } from "./fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "./site/origin.mjs";
import { PRICING_HTML } from "./site/pages.mjs";
import { createSharedCache, isSharedCacheable } from "./test-helpers/shared-cache.mjs";

const PAGE = "/pricing";
const UNCONFIGURED = "/guides/migration";
const PAGE_URL = ORIGIN_URL + PAGE;
const ENDPOINT = "/api/availability";
const READER = USER_AGENTS.readers["ChatGPT-User"];
const CHROME = USER_AGENTS.browsers.Chrome;
const UNKNOWN_AGENT = "CustomAgent/1.0";

const ACTION = {
  path: PAGE, title: "Check availability", endpoint: ENDPOINT,
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
  ],
};
const ACTIONS = [ACTION];
const COLLISION = [{ ...ACTION, endpoint: UNCONFIGURED }]; // the endpoint is itself an enrolled page

/** The form a person would write for an action. Only its contract and wording count, not its markup. */
const referenceForm = ({ title, endpoint, fields }) => `<form action="${endpoint}" method="get" aria-label="${title}">${fields.map(({ name, label, type, options }) => {
  const choices = options?.map((option) => `<option value="${option.value}">${option.label}</option>`).join("");
  return `<label>${label} ${choices ? `<select name="${name}" required><option value="" disabled selected>Select…</option>${choices}</select>` : `<input type="${type}" name="${name}" required>`}</label>`;
}).join("")}<button type="submit">${title}</button></form>`;

const read = (spec) => ({ path: PAGE, ua: READER, headers: { accept: "text/html" }, ...spec });
const readMarkdown = (spec) => read({ headers: { accept: "text/markdown" }, ...spec });
const bytes = (text) => Buffer.byteLength(text, "utf8");

/** Kestrel's pricing page with 2 KB more to remove. As it is, it saves fewer bytes than a form with two selects needs. */
const BLOATED_PRICING_HTML = PRICING_HTML.replace("</head>", `<style>${".k-card{margin:0 auto}".repeat(45)}</style><script>${"window.k = 1;".repeat(80)}</script></head>`);

const pageOf = (head) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Catalog</title>${head}</head><body><h1>Catalog</h1><p>Every desk and chair ships from regional stores.</p></body></html>`;
const SMALL_PAGE = pageOf("<!-- build 41 -->"); // Marque saves a few bytes, far fewer than any form needs
const CLEAN_PAGE = pageOf(""); // nothing to remove at all
/**
 * Ample room for compact HTML with forms. Markdown alone has to escape all the brackets in the descriptions.
 */
const HTML_ONLY_PAGE = pageOf(`<script>${"window.state = 1;".repeat(300)}</script>`);
const LONG_PREFIX = "/api/find-";
const HTML_ONLY_ACTIONS = ["desks", "chairs"].map((name) => (
  { path: PAGE, title: `Find ${name}`, description: "[]".repeat(145), endpoint: LONG_PREFIX + name, fields: [{ name: "quantity", label: "Quantity", type: "number", required: true }] }));
/**
 * Pages whose compact HTML cannot carry ACTION, by the reason core gives, while their Markdown can. With the action, that
 * Markdown is smaller than the page but larger than the compact HTML without it.
 */
const styleOf = (rules) => `<style>${".k-card{margin:0 auto}".repeat(rules)}</style>`;
const HTML_BLOCKED_PAGES = {
  over_budget: pageOf(styleOf(20)), // room for the action as Markdown, but not as a form
  unsafe_document_structure: pageOf(styleOf(100)).replace("</body>", '<form action="/search"><input name="q"></body>'), // a form left open
};

/** The Kestrel site with this pricing page. */
const siteWith = (html) => async (request) => {
  const response = await fetchOrigin(request);
  if (new URL(request.url).pathname !== PAGE) return response;
  const headers = { ...Object.fromEntries(response.headers), "content-length": String(bytes(html)) };
  return new Response(html, { status: response.status, headers });
};
const SITE = siteWith(BLOATED_PRICING_HTML);

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "marque-configured-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** `value` as a JSON file in `dir`. */
function writeJson(dir, name, value) {
  writeFileSync(join(dir, name), JSON.stringify(value));
  return join(dir, name);
}

/** A site's pages as files in `dir`, as a static site generator leaves them. */
async function writePages(dir, site) {
  for (const path of [...ENROLLED_PATHS, "/app"]) {
    mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, path, "index.html"), await (await site(new Request(ORIGIN_URL + path))).text());
  }
  return dir;
}

/** A finished Build Output API folder without Marque. */
async function writeOutput(t, site) {
  const out = join(tempDir(t), ".vercel", "output");
  await writePages(join(out, "static"), site);
  writeJson(out, "config.json", { version: 3, routes: [{ handle: "filesystem" }] });
  return out;
}

/** AWS as deployed: the CloudFront function sends readers to the Lambda and everyone else to the site. */
function openAws({ upstream, ...options }) {
  const route = createDefaultViewerRequestRouter({ publicPaths: ENROLLED_PATHS, ...(options.markdownByAccept && { markdownByAccept: true }) });
  const lambda = createAws({ originBaseUrl: ORIGIN_URL, paths: ENROLLED_PATHS, fetch: (url, init) => upstream(new Request(url, init)), ...options });
  const valued = (entries) => Object.fromEntries([...entries].map(([name, value]) => [name, { value }]));
  return async (request) => {
    const { pathname: uri, searchParams } = new URL(request.url);
    const { cookie, ...headers } = Object.fromEntries(request.headers);
    const viewer = { method: request.method, uri, querystring: valued(searchParams), headers: valued(Object.entries(headers)), cookies: valued(cookie ? [cookie.split("=")] : []) };
    let toLambda = false;
    const routed = route({ request: viewer }, { selectRequestOriginById() { toLambda = true; } });
    if (!toLambda) return upstream(request);
    const sent = Object.fromEntries(Object.entries(routed.headers).map(([name, { value }]) => [name, value]));
    const result = await lambda(createOacSignedEvent({ method: request.method, rawPath: uri, userAgent: headers["user-agent"], headers: sent }));
    return new Response(result.isBase64Encoded ? Buffer.from(result.body, "base64") : result.body, { status: result.statusCode, headers: result.headers });
  };
}

/** Each opens the host's request handler, with the host's own options besides `t`, `site` and `upstream`. */
const HOSTS = {
  core: ({ upstream, siteOrigin, ...options }) => async (request) => {
    const url = siteOrigin && siteOrigin + new URL(request.url).pathname;
    return optimize(request, await upstream(request), ENROLLED_PATHS, { ...options, ...(url && { url }) });
  },
  cloudflare: (options) => createCloudflare({ paths: ENROLLED_PATHS, ...options }),
  "vercel dynamic": (options) => createVercel({ paths: ENROLLED_PATHS, ...options }),
  aws: openAws,
  static: (options) => createStatic({ paths: ENROLLED_PATHS, origin: ORIGIN_URL, ...options }),
  async "vercel overlay"({ t, site, upstream, ...options }) {
    const outputDir = await writeOutput(t, site);
    await overlayBuildOutput({ outputDir, paths: ENROLLED_PATHS, quiet: true, ...options });
    return createOutputRouter(outputDir, { baseUrl: ORIGIN_URL });
  },
};
const NAMES = Object.keys(HOSTS);
const RUNTIME = ["core", "cloudflare", "vercel dynamic", "aws"];
const OVERLAY = "vercel overlay"; // its originals are files in the build, so it has no upstream

/** One host: `visit(spec)` answers a request and `original(spec)` is the site's own answer. `spec` is makeRequest()'s. */
async function openHost(t, name, { site = SITE, upstream = site, ...options } = {}) {
  const handle = await HOSTS[name]({ upstream, ...(name === OVERLAY && { t, site }), ...options });
  const original = name === OVERLAY ? await createOutputRouter(await writeOutput(t, site), { baseUrl: ORIGIN_URL }) : site;
  return { handle, visit: (spec) => handle(makeRequest(spec)), original: (spec) => original(makeRequest(spec)) };
}

const configured = (options) => ({ actions: ACTIONS, siteOrigin: ORIGIN_URL, ...options });

const isMarkdown = (response) => response.headers.get("content-type") === "text/markdown; charset=utf-8";
const snapshot = async (response) => ({ status: response.status, headers: [...response.headers], body: await response.text() });

/** `actions` are the configured ones, each with its title, labels, defaults and whole contract. */
function assertActions(actions, label, configuredActions = ACTIONS) {
  assert.equal(actions.length, configuredActions.length, `${label}: exactly the configured actions`);
  const words = ({ title, fields }) => [title, fields.map((field) => [field.label, field.defaultValue, field.options?.map((option) => option.label)])];
  configuredActions.forEach((action, i) => {
    const [expected] = extractActions(referenceForm(action), { url: PAGE_URL }).actions;
    assert.equal(compareActionContracts(expected, actions[i]), null, `${label}: keeps the contract`);
    assert.deepEqual(words(actions[i]), words(expected), `${label}: keeps the title, labels and defaults`);
  });
}

function assertHtmlActions(html, label, configuredActions) {
  const { actions, rejected } = extractActions(html, { url: PAGE_URL });
  assert.deepEqual(rejected, [], label);
  assertActions(actions, label, configuredActions);
}

/** Compact HTML that is smaller than BLOATED_PRICING_HTML, with every Kestrel fact and none of the bloat. */
function assertCompactPricing(html, label) {
  const page = ENROLLED_PAGES[PAGE];
  assert.ok(bytes(html) < bytes(BLOATED_PRICING_HTML), `${label}: smaller than the original`);
  for (const text of [page.title, page.canonical, ...page.facts, ...page.planLimits, ...page.links]) assert.ok(html.includes(text), `${label}: kept ${text}`);
  for (const text of [...page.bloat, "k-card", "window.k", "<style"]) assert.ok(!html.includes(text), `${label}: removed ${text}`);
  assert.equal(html.match(/<tr\b/g).length, page.tableRows, label);
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>(.*?)<\/script>/gs)].map(([, json]) => JSON.parse(json)), [page.jsonLd], label);
}

/** What every rewritten response needs, whatever its format. */
function assertPrivate(response, { markdown }, label) {
  assert.deepEqual([response.status, response.headers.get("cache-control"), isSharedCacheable(response)], [200, "private, no-store", false], label);
  const vary = response.headers.get("vary").toLowerCase().split(/\s*,\s*/);
  assert.deepEqual([vary.includes("user-agent"), vary.includes("accept")], [true, markdown], `${label}: Vary`);
  assert.deepEqual(STALE_HEADERS.filter((name) => response.headers.has(name)), [], label);
}

// No test may reach the network, not even through a host that hides the error.
const networkCalls = [];
const { fetch: realFetch } = globalThis;
before(() => { globalThis.fetch = async (input) => { networkCalls.push(String(input?.url ?? input)); throw new Error("unexpected network call"); }; });
after(() => { globalThis.fetch = realFetch; assert.deepEqual(networkCalls, []); });

for (const name of NAMES) {
  describe(name, () => {
    // 1. Parity. The host a request names is never the site's.
    test("HTML and Markdown carry the configured action, on the configured site", async (t) => {
      for (const markdown of [false, true]) {
        const { handle } = await openHost(t, name, configured({ markdown, markdownByAccept: markdown }));
        const visit = async (accept, ua = READER) => {
          const response = await handle(new Request(`https://internal.example${PAGE}`, { headers: { "user-agent": ua, accept } }));
          assertPrivate(response, { markdown }, ua);
          assert.equal(isMarkdown(response), markdown && accept === "text/markdown", ua);
          const body = await response.text();
          assert.ok(!body.includes("internal.example"), ua);
          return body;
        };
        const html = await visit("text/html");
        assertCompactPricing(html, name);
        assertHtmlActions(html, name);
        if (!markdown) assert.equal(await visit("text/markdown"), html, "the same HTML while Markdown is off");
        for (const ua of markdown ? [READER, UNKNOWN_AGENT] : []) {
          const body = await visit("text/markdown", ua);
          assertActions(parseMarkdownActions(body), ua);
          assert.ok(bytes(body) < bytes(html), `${ua}: smaller than the compact HTML`);
        }
      }
    });

    test("a reader limited to the first 4 KiB can use the entire configured action", async (t) => {
      // Keep enough real text to push a trailing action past even a 16 KiB window in both formats.
      const intro = "Available in all stores. ".repeat(800);
      const source = BLOATED_PRICING_HTML.replace("<body>", `<body><p>${intro}</p>`);
      const host = await openHost(t, name, configured({ site: siteWith(source), markdown: true, markdownByAccept: true }));
      for (const spec of [read(), readMarkdown(), readMarkdown({ ua: UNKNOWN_AGENT })]) {
        const response = await host.visit(spec);
        const markdown = spec.headers.accept === "text/markdown";
        assert.equal(isMarkdown(response), markdown);
        const body = await response.text();
        assert.ok(bytes(body) > 16 * 1024 && body.includes(intro.trim()), "the rest of the page is preserved");
        const prefix = Buffer.from(body).subarray(0, 4096).toString();
        if (markdown) assertActions(parseMarkdownActions(prefix), name);
        else assertHtmlActions(prefix, name);
      }
      const browser = await host.visit(read({ ua: CHROME }));
      assert.equal(await browser.text(), source);
    });

    // 2. Originals and shared caches
    test("everyone else gets the site's own response, and a shared cache behind the host holds nothing else", async (t) => {
      const cache = createSharedCache(SITE);
      const host = await openHost(t, name, configured({ upstream: cache.fetch, markdown: true, markdownByAccept: true }));
      const visitors = {
        browser: { ua: CHROME }, crawler: { ua: USER_AGENTS.searchCrawlers.Googlebot }, "not enrolled": { path: "/app" }, query: { path: `${PAGE}?plan=team` },
        cookie: { headers: { cookie: "kestrel_session=abc" } }, POST: { method: "POST", body: "plan=team" }, "browser again": { ua: CHROME },
      };
      for (const [label, visitor] of Object.entries(visitors)) {
        const spec = { path: PAGE, ua: READER, ...visitor };
        assertHtmlActions(await (await host.visit(read())).text(), `the reader before ${label}`);
        assert.deepEqual(await snapshot(await host.visit(spec)), await snapshot(await host.original(spec)), label);
      }
      const stored = new Set(cache.stored(PAGE_URL).map(({ text }) => text));
      assert.deepEqual([...stored], name === OVERLAY ? [] : [BLOATED_PRICING_HTML]);
    });

    // 3. Nothing else changes
    test("no actions, and a page without one, are as without the option", async (t) => {
      const options = { markdown: true, siteOrigin: ORIGIN_URL };
      const baseline = await openHost(t, name, options);
      for (const [actions, path] of [[undefined, PAGE], [[], PAGE], [ACTIONS, UNCONFIGURED]]) {
        const host = await openHost(t, name, { ...options, actions });
        for (const spec of [read({ path }), readMarkdown({ path }), { path, ua: CHROME }]) {
          assert.deepEqual(await snapshot(await host.visit(spec)), await snapshot(await baseline.visit(spec)), `${JSON.stringify(actions)} ${path}`);
        }
      }
    });

    test("events keep their schema and never describe the action", { skip: ["core", OVERLAY].includes(name) && "no analytics option" }, async (t) => {
      const [baseline, events] = [[], []];
      for (const [seen, options] of [[baseline, {}], [events, { actions: ACTIONS }]]) {
        const host = await openHost(t, name, { markdown: true, siteOrigin: ORIGIN_URL, ...options, analytics: (event) => { seen.push(event); } });
        for (const spec of [read(), readMarkdown(), { path: PAGE, ua: CHROME }]) await (await host.visit(spec)).text();
      }
      assert.equal(events.length, 2, "both reader visits, and not the browser's");
      const facts = ({ ts, htmlBytesAfter, ...event }) => event;
      events.forEach((event, i) => {
        assert.deepEqual(validateEvent(event), { ok: true });
        assert.equal(event.schema, "marque.response.v1");
        assert.deepEqual(Object.keys(event), Object.keys(baseline[i]));
        assert.deepEqual(facts(event), facts(baseline[i]));
        assert.doesNotMatch(JSON.stringify(event), /availability|Check availability/);
      });
    });

    // 4. Size gates
    test("a small page retains its lookup when only the long explanation would overflow", async (t) => {
      const full = previewActions(ACTIONS, PAGE, { url: PAGE_URL }).html;
      const short = full.replace(/ Full address[^<]*/, "").replace("<p data-marque-action>", "<p data-marque-path>");
      for (const [budget, hasUrl] of [[bytes(full), true], [bytes(short) + 1, false]]) {
        const source = pageOf(`<!--${"x".repeat(budget - 7)}-->`);
        const host = await openHost(t, name, configured({ site: siteWith(source), markdown: true }));
        const html = await (await host.visit(read())).text();
        assertHtmlActions(html, name);
        assert.ok(bytes(html) < bytes(source));
        assert.match(html, /via GET \/api\/availability with required sku \(Product\) = desk or chair, required store = north or south/);
        assert.equal(html.includes(ORIGIN_URL + ENDPOINT + "?sku={desk|chair}&amp;store={north|south}"), hasUrl);
        const md = await (await host.visit(readMarkdown())).text();
        assertActions(parseMarkdownActions(md), name);
        assert.doesNotMatch(md, /via GET/);
        assert.equal(await (await host.visit(read({ ua: CHROME }))).text(), source);
      }
    });

    test("an action that does not fit leaves ordinary compact HTML", { skip: !RUNTIME.includes(name) && "the build fails instead" }, async (t) => {
      for (const [html, isCompacted] of [[SMALL_PAGE, true], [CLEAN_PAGE, false]]) {
        const options = { site: siteWith(html), siteOrigin: ORIGIN_URL };
        const [plain, host] = [await openHost(t, name, options), await openHost(t, name, configured(options))];
        const page = await snapshot(await host.visit(read()));
        assert.deepEqual(page, await snapshot(await plain.visit(read())));
        assert.equal(page.body !== html, isCompacted, "the original only when compact HTML is no smaller");
        const withMarkdown = await openHost(t, name, configured({ ...options, markdown: true }));
        const body = await (await withMarkdown.visit(readMarkdown())).text();
        assert.ok(bytes(body) < bytes(html) && !body.includes(ENDPOINT), "never larger, and without the action");
      }
    });

    for (const [reason, html] of Object.entries(HTML_BLOCKED_PAGES)) {
      test(`when compact HTML cannot carry the action (${reason}), a reader's Markdown still does, as an unknown client's does`, { skip: !RUNTIME.includes(name) && "the build fails instead" }, async (t) => {
        const reports = [];
        const host = await openHost(t, name, configured({
          site: siteWith(html), markdown: true, markdownByAccept: true, ...(name === "core" && { onActions: (report) => { reports.push(report); } }),
        }));
        const page = await host.visit(read());
        assertPrivate(page, { markdown: true }, "HTML");
        const compact = await page.text();
        assert.equal(compact, optimizeHtml(html), "ordinary compact HTML");
        assert.ok(bytes(compact) < bytes(html) && !compact.includes(ENDPOINT));
        if (name === "core") assert.deepEqual(reports.map((report) => [report.status, report.reason]), [["skipped", reason]]);
        // The unknown client first: it shows that the Markdown fits, whatever the reader gets.
        for (const ua of [UNKNOWN_AGENT, READER]) {
          const response = await host.visit(readMarkdown({ ua }));
          assertPrivate(response, { markdown: true }, ua);
          assert.ok(isMarkdown(response), ua);
          const body = await response.text();
          assertActions(parseMarkdownActions(body), ua);
          assert.ok(bytes(body) < bytes(html) && bytes(body) >= bytes(compact), `${ua}: between the compact HTML and the original`);
          if (name === "core") assert.deepEqual([reports.at(-1).status, reports.at(-1).format], ["applied", "markdown"], ua);
        }
      });
    }

    test("when only Markdown is too large, a reader gets HTML with the actions and an unknown client never does", async (t) => {
      const host = await openHost(t, name, configured({ site: siteWith(HTML_ONLY_PAGE), markdown: true, markdownByAccept: true, actions: HTML_ONLY_ACTIONS }));
      const response = await host.visit(readMarkdown());
      assertPrivate(response, { markdown: true }, name);
      assert.match(response.headers.get("content-type"), /^text\/html\b/);
      const html = await response.text();
      assert.ok(bytes(html) < bytes(HTML_ONLY_PAGE));
      assertHtmlActions(html, name, HTML_ONLY_ACTIONS);
      // Markdown competes only with the original here: this client may not have compact HTML.
      const unknown = await host.visit(readMarkdown({ ua: UNKNOWN_AGENT }));
      const body = await unknown.text();
      if (!isMarkdown(unknown)) assert.equal(body, HTML_ONLY_PAGE);
      else assert.ok(bytes(body) < bytes(HTML_ONLY_PAGE));
      if (body.includes(LONG_PREFIX)) assertActions(parseMarkdownActions(body), name, HTML_ONLY_ACTIONS);
    });

    // 5. Setup
    test("an invalid configuration is refused at setup", { skip: name === "core" && "core has no setup" }, async (t) => {
      for (const actions of [null, COLLISION]) await assert.rejects(async () => openHost(t, name, configured({ actions })), /action/i);
    });
  });
}

// 5. Counting. One map of aliases must mean the same on every adapter. Core has no analytics, and nginx and Caddy serve
// the files of `static` without any code of Marque's.
const ACTION_IDS = { [ENDPOINT]: "check_stock" };
const EXPOSURE_KEYS = ["schema", "ts", "environment", "adapter", "page", "action", "stage", "reader", "format", "outcome"];

/** The adapters that can count, each opened with the `site`, a `keep` for its events, and its own options. */
const COUNTING = {
  ...Object.fromEntries(["cloudflare", "vercel dynamic", "aws", "static"].map((name) => [
    name, (t, { site, keep, ...options }) => HOSTS[name]({ upstream: site, analytics: keep, ...options }),
  ])),
  "vercel middleware": (t, { site, keep, ...options }) => {
    const middleware = createVercelMiddleware({ paths: ENROLLED_PATHS, loadPage: (path) => site(new Request(ORIGIN_URL + path)), analytics: keep, ...options });
    return async (request) => (await middleware(request)) ?? site(request);
  },
  async "static folder"(t, { site, keep, actions, siteOrigin, actionIds, ...options }) {
    const distDir = await writePages(tempDir(t), site);
    await generateStaticDir({ distDir, paths: ENROLLED_PATHS, actions, siteOrigin, markdown: options.markdown });
    return createDirHandler({ distDir, paths: ENROLLED_PATHS, analytics: keep, actionIds, ...options });
  },
  async "vercel overlay"(t, { site, keep, ...options }) {
    const outputDir = await writeOutput(t, site);
    await overlayBuildOutput({ outputDir, paths: ENROLLED_PATHS, quiet: true, analytics: true, ...options });
    return withLoggedEvents(await createOutputRouter(outputDir, { baseUrl: ORIGIN_URL }), keep);
  },
  async "vercel prebuilt"(t, { site, keep, ...options }) {
    const [staticDir, outDir] = [await writePages(tempDir(t), site), join(tempDir(t), "out")];
    const { outputDir } = await buildStaticOutput({ staticDir, outDir, paths: ENROLLED_PATHS, quiet: true, analytics: true, ...options });
    return withLoggedEvents(await createOutputRouter(outputDir, { baseUrl: ORIGIN_URL }), keep);
  },
};
const ADAPTER_OF = (name) => name.split(" ")[0];

/** A built function writes its events with console.log, one JSON line each. */
const withLoggedEvents = (router, keep) => async (request) => {
  const { log } = console;
  console.log = (line) => { keep(JSON.parse(line)); };
  try {
    const response = await router(request);
    return new Response(await response.text(), { status: response.status, headers: response.headers });
  } finally {
    console.log = log;
  }
};

for (const [name, open] of Object.entries(COUNTING)) {
  describe(`${name}: exposures`, () => {
    /** Every visit's answer, and what was recorded for all of them. */
    async function visitAll(t, options, specs) {
      const events = [];
      const { site = SITE, ...rest } = options;
      const handle = await open(t, { ...configured({ markdown: true, markdownByAccept: true }), site, keep: (event) => { events.push(event); }, ...rest });
      const answers = [];
      for (const spec of specs) answers.push(await snapshot(await handle(makeRequest(spec))));
      return { answers, events, exposures: events.filter(({ schema }) => schema === "marque.action.v1"), others: events.filter(({ schema }) => schema !== "marque.action.v1") };
    }

    test("each served page with the mapped action is one event by alias, and nothing else changes", async (t) => {
      const specs = [
        read(), readMarkdown(), readMarkdown({ ua: UNKNOWN_AGENT }),
        // None of these gets a page that Marque added the action to.
        read({ path: UNCONFIGURED }), { path: PAGE, ua: CHROME }, read({ path: `${PAGE}?plan=team` }), read({ headers: { accept: "text/html", cookie: "kestrel_session=abc" } }), read({ method: "HEAD" }),
      ];
      const off = await visitAll(t, {}, specs);
      const on = await visitAll(t, { actionIds: ACTION_IDS }, specs);
      assert.deepEqual(off.exposures, []);
      assert.deepEqual(on.answers, off.answers, "the same responses");
      const facts = ({ ts, ...event }) => event;
      assert.deepEqual(on.others.map(facts), off.others.map(facts), "the same other events");
      assert.deepEqual(on.exposures.map(facts), [["ChatGPT-User", "html"], ["ChatGPT-User", "markdown"], [null, "markdown"]].map(([reader, format]) => ({
        schema: "marque.action.v1", environment: "production", adapter: ADAPTER_OF(name), page: PAGE, action: "check_stock", stage: "exposure", reader, format, outcome: null,
      })));
      for (const event of on.exposures) {
        assert.deepEqual(Object.keys(event), EXPOSURE_KEYS);
        assert.deepEqual(validateActionEvent(event), { ok: true });
        assert.doesNotMatch(JSON.stringify(event), /api|availability|https?:|kestrel|sku/i);
      }
      // A response and its exposure have one time.
      assert.equal(on.exposures[0].ts, on.others[0].ts);
    });

    test("an empty map, an unmapped action and a form of the page's own count nothing", async (t) => {
      const own = siteWith(BLOATED_PRICING_HTML.replace("</body>", `${referenceForm(ACTION)}</body>`));
      for (const options of [{ actionIds: {} }, { actionIds: { "/api/other": "other" } }, { actions: undefined, actionIds: ACTION_IDS }, { site: own, actionIds: ACTION_IDS }]) {
        const { answers, exposures, others } = await visitAll(t, options, [read(), readMarkdown()]);
        assert.deepEqual(exposures, []);
        assert.equal(others.length, 2, "the visits themselves are counted");
        if (options.actions !== undefined || !("actions" in options)) for (const { body } of answers) assert.ok(body.includes(ENDPOINT));
      }
    });
  });
}

test("vercel: the compact page cache is only for pages without an action", async () => {
  let loads = 0;
  const cache = createCompactHtmlCache();
  const visitTwice = async (options, path) => {
    loads = 0;
    const { GET } = createVercelHandler({ paths: ENROLLED_PATHS, siteOrigin: ORIGIN_URL, cache, upstream: (request) => { loads++; return SITE(request); }, ...options });
    const visit = async () => (await GET(makeRequest(read({ path: `/api/marque${path}` })))).text();
    const [html, again] = [await visit(), await visit()];
    assert.equal(again, html);
    return { html, loads };
  };
  const plain = await visitTwice({}, PAGE);
  const page = await visitTwice({ actions: ACTIONS }, PAGE);
  assertHtmlActions(page.html, "a cache filled without the action");
  assert.deepEqual([plain.loads, page.loads], [1, 2], "only the page with an action is loaded for every visit");
  assert.equal((await visitTwice({ actions: ACTIONS }, UNCONFIGURED)).loads, 1, "a page without one is still cached");
  assert.deepEqual(await visitTwice({}, PAGE), { html: plain.html, loads: 0 }, "the action never entered the cache");
});

test("static: a page that cannot carry its action fails, and one whose Markdown cannot keeps its HTML", async (t) => {
  const blocked = [SMALL_PAGE, ...Object.values(HTML_BLOCKED_PAGES)].map((page) => [page, ACTIONS, false]);
  for (const [page, actions, isBuilt] of [...blocked, [HTML_ONLY_PAGE, HTML_ONLY_ACTIONS, true]]) {
    const options = { distDir: await writePages(tempDir(t), siteWith(page)), paths: ENROLLED_PATHS, markdown: true, siteOrigin: ORIGIN_URL };
    const [html, markdown] = ["index.html", "index.md"].map((file) => join(options.distDir, "_marque", PAGE, file));
    await generateStaticDir(options);
    assert.ok(existsSync(html) && existsSync(markdown), "fixture sanity: both are built without the action");
    const { errors, markdownSkipped } = await generateStaticDir({ ...options, actions });
    assert.deepEqual([existsSync(html), existsSync(markdown)], [isBuilt, false], "and no earlier variant is left");
    const [problem] = isBuilt ? markdownSkipped : errors;
    assert.deepEqual([problem.path, errors.length], [PAGE, isBuilt ? 0 : 1]);
    assert.ok(problem.reason);
    if (isBuilt) assertHtmlActions(readFileSync(html, "utf8"), "index.html", actions);
    const lines = [];
    const argv = ["--dist", options.distDir, "--paths", ENROLLED_PATHS.join(","), "--markdown", "--site-origin", ORIGIN_URL, "--actions", writeJson(tempDir(t), "site.json", actions)];
    assert.equal(await staticMain(argv, { log() {}, error: (line) => lines.push(line) }) === 0, isBuilt, "build.mjs");
    if (!isBuilt) assert.match(lines.join("\n"), /\/pricing.*action/i);
  }
});

test("vercel overlay and prebuilt: such a page stops the build, which writes nothing", async (t) => {
  for (const page of [SMALL_PAGE, ...Object.values(HTML_BLOCKED_PAGES)]) {
    const outputDir = await writeOutput(t, siteWith(page));
    const options = configured({ paths: ENROLLED_PATHS, quiet: true });
    const files = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).sort() : []);
    const state = () => [files(dirname(outputDir)), readFileSync(join(outputDir, "config.json"), "utf8")];
    const untouched = state();
    await assert.rejects(overlayBuildOutput({ outputDir, ...options }), /action/i);
    assert.deepEqual(state(), untouched);
    const outDir = join(tempDir(t), "out");
    await assert.rejects(buildStaticOutput({ staticDir: join(outputDir, "static"), outDir, ...options }), /action/i);
    assert.deepEqual(files(outDir), []);
  }
});

test("prepareActions() refuses what is invalid, and previewActions() shows both formats", () => {
  for (const none of [undefined, []]) assert.deepEqual([prepareActions(none).actions, prepareActions(none).paths], [[], []]);
  for (const actions of [null, { actions: ACTIONS }, [{ ...ACTION, path: "/app" }], COLLISION]) {
    assert.throws(() => prepareActions(actions, { paths: ENROLLED_PATHS }), TypeError, JSON.stringify(actions));
  }
  const [, preview] = [ACTIONS, HTML_ONLY_ACTIONS].map((actions) => {
    const shown = previewActions(prepareActions(actions, { paths: ENROLLED_PATHS }), PAGE, { url: PAGE_URL });
    assert.ok(shown.ok && Object.isFrozen(shown));
    assertHtmlActions(shown.html, "HTML", actions);
    assertActions(parseMarkdownActions(shown.markdown), "Markdown", actions);
    return shown;
  });
  const html = optimizeHtml(HTML_ONLY_PAGE);
  const markdown = htmlToMarkdown(html, { url: PAGE_URL, originalHtml: HTML_ONLY_PAGE });
  assert.ok(bytes(markdown) < bytes(html), "fixture sanity: HTML_ONLY_ACTIONS make the Markdown too large, by a clear margin");
  assert.ok(bytes(markdown + preview.markdown) > bytes(html + preview.html) + 100);
});

test("optimize() never throws: it serves the page without the action and says why", async () => {
  for (const [actions, html, reason] of [[{ actions: ACTIONS }, BLOATED_PRICING_HTML, "invalid_actions"], [COLLISION, BLOATED_PRICING_HTML, "invalid_actions"], [ACTIONS, SMALL_PAGE, "over_budget"]]) {
    let report = null;
    const request = makeRequest(read());
    const response = await optimize(request, await siteWith(html)(request), ENROLLED_PATHS, { actions, url: PAGE_URL, onActions: (value) => { report = value; } });
    assert.deepEqual([report?.status, report?.reason], ["skipped", reason], JSON.stringify(actions));
    assert.equal(await response.text(), optimizeHtml(html));
  }
});

test("marque check --actions previews the action of the page in --url, from a file for several pages", async (t) => {
  const page = join(tempDir(t), "pricing.html");
  writeFileSync(page, BLOATED_PRICING_HTML);
  const check = async (actions, ...flags) => {
    const out = { stdout: "", stderr: "" };
    const [stdout, stderr] = Object.keys(out).map((name) => ({ write: (text) => { out[name] += text; } }));
    return { code: await runCli(["check", "--file", page, "--public", "--url", PAGE_URL, "--preview", "--actions", writeJson(tempDir(t), "site.json", actions), ...flags], { stdout, stderr }), ...out };
  };
  const several = [{ ...ACTION, path: "/products", title: "Check inventory", endpoint: "/api/inventory" }, ACTION];
  const [html, markdown] = [await check(several), await check(several, "--markdown")];
  assert.deepEqual([html.code, markdown.code], [0, 0], html.stderr + markdown.stderr);
  assertHtmlActions(html.stdout, "HTML");
  assertActions(parseMarkdownActions(markdown.stdout), "Markdown");
  for (const invalid of [null, [{ ...ACTION, endpoint: "https://other.example/find" }]]) {
    const { code, stdout, stderr } = await check(invalid);
    assert.ok(code !== 0 && stdout === "", "fails, and shows no page");
    assert.match(stderr, /action/i);
  }
});
