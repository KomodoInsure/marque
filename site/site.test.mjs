// Offline checks of the site: node --test site/site.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { normalizePaths } from "../adapters/cloudflare/index.mjs";
import { validateBuildPublicPaths } from "../adapters/aws/scripts/build.mjs";
import { isEnrollablePath } from "../adapters/static/index.mjs";
import { marqueRewrites } from "../adapters/vercel/rewrites.mjs";
import { validateAnalyticsEvent } from "../analytics/index.mjs";
import { parseMarkdownActions } from "../core/actions.mjs";
import { extractActions, prepareActions } from "../core/index.mjs";
import { ENROLLED_PATHS, isPublicAsset } from "./app.mjs";
import { buildSite } from "./build.mjs";
import { listAssets } from "./files.mjs";
import { planEstimate } from "./lib/plan-estimate.mjs";
import { PRESETS } from "./lib/presets.mjs";
import { describeRemoval, markAddition } from "./lib/removed.mjs";
import { PAGES } from "./lib/render.mjs";
import { FORMATS, HOSTS, SINKS, buildPlan, choicesFromQuery, defaultFormat, isOrigin, isPath, normalize, planAsText, queryFromChoices, unavailable } from "./lib/setup-plan.mjs";
import { CLIENTS, actionsAfterEdit, inspectPage, readActions, serve } from "./lib/simulate.mjs";
import { createListener, startServer } from "./server.mjs";
import worker from "./worker.mjs";

const run = promisify(execFile);
const REPO = fileURLToPath(new URL("..", import.meta.url));
const ESTIMATE = "/api/plan-estimate";
/** The enrolled pages that carry the configured action. /setup is enrolled without one. */
const ACTION_PATHS = JSON.parse(readFileSync(new URL("./actions.json", import.meta.url), "utf8")).map(({ path }) => path);

const BROWSER = { "user-agent": CLIENTS.browser.userAgent, accept: CLIENTS.browser.accept, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
const READER = { "user-agent": "Claude-User/1.0", accept: "*/*" };
const CHATGPT_READER = { "user-agent": "ChatGPT-User/1.0", accept: "text/html,application/xhtml+xml" };
const READER_HTML_ONLY = { "user-agent": "Claude-User/1.0", accept: "text/html, text/markdown;q=0" };
const READER_MARKDOWN = { "user-agent": "Claude-User/1.0", accept: "text/markdown, text/html;q=0.9" };

let site;
let temp;
/** A request with exactly these headers: fetch() would add some of its own. */
const get = (path, headers = {}, method = "GET") => new Promise((resolve, reject) => {
  const request = http.request(`${site.url}${path}`, { method, headers }, response => {
    const chunks = [];
    response.on("data", chunk => chunks.push(chunk));
    response.on("end", () => { const bytes = Buffer.concat(chunks); resolve({ status: response.statusCode, headers: response.headers, bytes: bytes.length, body: bytes.toString("utf8") }); });
  });
  request.on("error", reject);
  request.end();
});

before(async () => {
  site = await startServer();
  temp = await mkdtemp(join(tmpdir(), "marque-site-"));
});
after(async () => {
  await site.close();
  await rm(temp, { recursive: true, force: true });
});

describe("what each client gets", () => {
  test("a browser gets the whole page with ordinary headers", async () => {
    for (const path of Object.keys(PAGES)) {
      const page = await get(path, BROWSER);
      assert.equal(page.status, 200, path);
      assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(page.headers["cache-control"], "public, max-age=0, must-revalidate");
      assert.equal(page.headers["x-content-type-options"], "nosniff");
      assert.match(page.body, /<style>/, path);
      assert.match(page.body, /<script type="module"/, path);
      assert.match(page.body, /<\/html>\s*$/, path);
      assert.doesNotMatch(page.body, /\{\{/, path);
      assert.equal(extractActions(page.body, { url: `${site.url}${path}` }).actions.length, 0, `${path} shows a browser no action form`);
    }
  });

  for (const path of ENROLLED_PATHS) {
    const hasAction = ACTION_PATHS.includes(path);
    test(`Claude-User and ChatGPT-User get strictly smaller Markdown on ${path}, and compact HTML when refusing Markdown, ${hasAction ? "with the action" : "and no action"}`, async () => {
      const original = await get(path, BROWSER);

      const compact = await get(path, READER_HTML_ONLY);
      assert.equal(compact.status, 200);
      assert.equal(compact.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(compact.headers["cache-control"], "private, no-store");
      assert.match(compact.headers.vary, /user-agent/i);
      assert.ok(compact.bytes < original.bytes, `${compact.bytes} < ${original.bytes}`);
      assert.doesNotMatch(compact.body, /<style|<script(?! type="application\/ld)/);
      assert.deepEqual(extractActions(compact.body, { url: `${site.url}${path}` }).actions.map(({ endpoint, method }) => [method, endpoint]), hasAction ? [["GET", `${site.url}${ESTIMATE}`]] : []);

      for (const readerHeaders of [READER, CHATGPT_READER, READER_MARKDOWN]) {
        const markdown = await get(path, readerHeaders);
        assert.equal(markdown.status, 200);
        assert.equal(markdown.headers["content-type"], "text/markdown; charset=utf-8");
        assert.equal(markdown.headers["cache-control"], "private, no-store");
        assert.ok(markdown.bytes < compact.bytes, `${markdown.bytes} < ${compact.bytes}`);
        const actions = parseMarkdownActions(markdown.body);
        assert.equal(actions.length, hasAction ? 1 : 0);
        if (!hasAction) continue;
        assert.equal(actions[0].title, "Estimate a Kestrel plan");
        assert.equal(actions[0].endpoint, `${site.url}${ESTIMATE}`);
      }
    });
  }

  test("markdownByAccept gives an unnamed client Markdown, and listed crawlers and browsers the original", async () => {
    const original = await get("/", BROWSER);
    const unnamed = await get("/", { "user-agent": "example-fetcher/1.0", accept: "text/markdown" });
    assert.equal(unnamed.headers["content-type"], "text/markdown; charset=utf-8");
    for (const headers of [
      { "user-agent": "GPTBot/1.2", accept: "text/markdown" },
      { "user-agent": "example-fetcher/1.0", accept: "*/*" },
      { ...BROWSER, accept: "text/markdown" },
      { ...READER, cookie: "session=1" },
    ]) assert.equal((await get("/", headers)).body, original.body, JSON.stringify(headers));
    assert.equal((await get("/?utm=1", READER)).body, original.body, "a query means the original");
  });

  test("a page that isn't enrolled is never rewritten", async () => {
    assert.equal((await get("/playground", READER_MARKDOWN)).body, (await get("/playground", BROWSER)).body);
  });

  test("the action is only where it has to do with the page", () => {
    assert.deepEqual(ACTION_PATHS, ["/", "/pricing-demo"]);
    assert.ok(ENROLLED_PATHS.includes("/setup"));
  });

  test("the assistant's view on the home page is what its byte count counts, action included", async () => {
    const html = (await get("/", BROWSER)).body;
    const actions = JSON.parse((await get("/actions.json")).body);
    const stated = Number(html.match(/data-compact="([\d,]+)"/)[1].replaceAll(",", ""));
    const { body } = await serve({ html, url: `${site.url}/`, client: CLIENTS.reader, markdown: true, actions });
    const original = describeRemoval(html).segments;
    const options = { actions, url: `${site.url}/` };
    const segments = markAddition(original, body, options);
    assert.ok(segments);
    assert.equal(markAddition(original, body.replace("via GET", "via POST"), options), null);
    const shown = segments.filter(({ kind }) => kind === null || kind === "added").map(({ text }) => text).join("");
    assert.equal(shown, body);
    assert.equal(Buffer.byteLength(shown), stated);
    const added = segments.filter(({ kind }) => kind === "added");
    assert.equal(added.length, 2);
    assert.ok(added[0].text.includes("<form"));
    assert.ok(added[1].text.includes(`via GET ${ESTIMATE}`));
    assert.ok(added[0].text.startsWith("<") && added[0].text.includes(ESTIMATE), added[0].text.slice(0, 80));
    assert.equal(segments.filter(({ kind }) => kind !== "added").map(({ text }) => text).join(""), html);
  });

  test("the sample events on the home page are ones Marque's own schema accepts", async () => {
    const { body } = await get("/", BROWSER);
    const samples = [...body.matchAll(/<pre[^>]*>(\{"schema"[^<]+)<\/pre>/g)].map(([, text]) => JSON.parse(text.replaceAll("&quot;", '"')));
    assert.deepEqual(samples.map(({ schema }) => schema), ["marque.response.v1", "marque.agent_observation.v1"]);
    for (const event of samples) assert.deepEqual(validateAnalyticsEvent(event).ok, true, JSON.stringify(validateAnalyticsEvent(event)));
  });

  test("the verification commands use the site origin and survive both conversions", async () => {
    for (const headers of [BROWSER, READER, READER_MARKDOWN]) {
      const { body } = await get("/", headers);
      assert.ok(body.includes(`marque measure ${site.url}/`));
      assert.ok(body.includes(`curl '${site.url}${ESTIMATE}?plan=team`));
      assert.ok(body.includes(`${site.url}/ -A 'Claude-User/1.0' -H 'Accept: text/markdown' | wc -c`));
      assert.ok(body.includes("Ten seats cost $490 a month before tax."));
    }
  });

  test("the assistant prompt, action and buyer handoff survive every reading", async () => {
    const { body: html } = await get("/", BROWSER);
    const prompt = html.match(/<p id="prompt">([^<]+)<\/p>/)[1];
    assert.ok(html.indexOf(prompt) < html.indexOf("<details"));
    assert.ok(prompt.includes(`${site.url}/pricing-demo`));
    assert.match(prompt, /18 Team seats billed annually/);
    assert.doesNotMatch(prompt, /plan-estimate|8,?820/);
    const config = html.match(/<code id="action-config">([^<]+)<\/code>/)[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&");
    const actions = JSON.parse((await get("/actions.json")).body);
    assert.deepEqual(JSON.parse(config), actions.filter(action => action.path === "/pricing-demo"));
    for (const headers of [BROWSER, READER, READER_MARKDOWN]) {
      const { body } = await get("/", headers);
      assert.ok(body.includes(prompt));
      assert.ok(body.includes("Marque never calls your endpoint."));
      assert.ok(body.includes("Markdown gets this query template and parameter table."));
      assert.ok(body.includes("$8,820 per year"));
      assert.ok(body.replaceAll("&amp;", "&").includes(`${ESTIMATE}?plan=team&seats=18&billing=annual`));
      assert.match(body, /Marque serves the enrolled page.*The agent calls your read-only GET.*checkout outside Marque.*explicitly confirms with a separate POST.*before counting a conversion/s);
      assert.ok(body.includes("exposure, invocation, outcome and conversion independently"));
      assert.ok(body.includes("marque rehearse"));
    }
  });

  test("only the assistant demo describes the lookup, and its annual quote matches the prompt", async () => {
    const browser = await get("/pricing-demo", BROWSER);
    assert.doesNotMatch(browser.body, /<form|<input|<select|plan-estimate|calculator|estimator/i);
    assert.doesNotMatch((await get("/js/demo.mjs")).body, /plan-estimate|fetch\(|<form|<input|<select/);
    const compact = await get("/pricing-demo", READER_HTML_ONLY);
    assert.ok(compact.body.includes(`${site.url}${ESTIMATE}?plan={free|starter|team}`));
    const markdown = await get("/pricing-demo", READER);
    assert.equal(markdown.headers["content-type"], "text/markdown; charset=utf-8");
    const [action] = parseMarkdownActions(markdown.body);
    assert.equal(action.endpoint, `${site.url}${ESTIMATE}`);
    const quote = await get(`${ESTIMATE}?plan=team&seats=18&billing=annual`);
    assert.equal(quote.status, 200);
    const { currency, dueEachPeriod, totalPerYear } = JSON.parse(quote.body);
    assert.deepEqual([currency, dueEachPeriod, totalPerYear], ["USD", 8820, 8820]);
  });

  test("the home page states the sizes it is really served at", async () => {
    const original = await get("/", BROWSER);
    const stated = name => Number(original.body.match(new RegExp(`data-${name}="([\\d,]+)"`))[1].replaceAll(",", ""));
    assert.equal(stated("original"), original.bytes);
    assert.equal(stated("compact"), (await get("/", READER_HTML_ONLY)).bytes);
    assert.equal(stated("markdown"), (await get("/", READER)).bytes);
    const demo = await Promise.all([BROWSER, READER_HTML_ONLY, READER].map(headers => get("/pricing-demo", headers)));
    const savings = (before, after) => Math.round(100 * (1 - after / before));
    assert.ok(original.body.includes(`<strong>${savings(original.bytes, stated("markdown"))}% smaller</strong>`));
    assert.match(original.body, /id="tab-readerMarkdown"[^>]*aria-selected="true"/);
    assert.ok(original.body.includes(`${savings(demo[0].bytes, demo[2].bytes)}% smaller ·`));
    for (const { bytes } of demo) assert.ok(original.body.includes(bytes.toLocaleString("en-US")), `the page names ${bytes}`);
  });
});

describe("starting the server", () => {
  const listenerFor = async (options, run) => {
    const server = http.createServer(createListener({ origin: "http://127.0.0.1", ...options }));
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const ask = method => new Promise((resolve, reject) => http.request({ port: server.address().port, host: "127.0.0.1", path: "/", method }, response => { response.resume(); response.on("end", () => resolve(response.statusCode)); }).on("error", reject).end());
    try { await run(ask); } finally { server.close(); server.closeAllConnections(); }
  };

  test("a bad or missing public origin stops it before it listens", async () => {
    for (const origin of ["https://marque.example/", "marque.example", "https://marque.example/site", "ftp://marque.example", ""]) await assert.rejects(startServer({ origin }), /SITE_ORIGIN must be an exact origin/, origin);
    for (const host of ["0.0.0.0", "::", "192.0.2.1", "marque.example"]) await assert.rejects(startServer({ host }), /SITE_ORIGIN is required/, host);
    await assert.rejects(startServer({ port: Number("80a") }), /PORT must be/);
    const { stderr, code } = await run(process.execPath, [join(REPO, "site/server.mjs")], { env: { ...process.env, HOST: "0.0.0.0", PORT: "0", SITE_ORIGIN: "" }, timeout: 20_000 }).then(() => assert.fail("it started"), error => error);
    assert.equal(code, 1);
    assert.match(stderr, /^site: SITE_ORIGIN is required[^\n]*\n$/);
  });

  test("the pages carry the given origin", async () => {
    const server = await startServer({ origin: "https://marque.example" });
    try {
      const body = await (await fetch(server.url)).text();
      assert.match(body, /<link rel="canonical" href="https:\/\/marque\.example\/">/);
      assert.ok(!body.includes(server.url));
    } finally { await server.close(); }
  });

  test("no request is answered before the pages are ready", async () => {
    // Take a free port, so that the address is known before the server is.
    const probe = http.createServer();
    await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    let isStarted = false;
    const starting = startServer({ port }).then(server => { isStarted = true; return server; });
    const statuses = [];
    while (!isStarted) {
      await fetch(`http://127.0.0.1:${port}/`).then(response => { statuses.push(response.status); return response.text(); }, () => {});
      await new Promise(resolve => setImmediate(resolve));
    }
    const server = await starting;
    try {
      statuses.push((await fetch(server.url)).status);
      assert.ok(statuses.every(status => status === 200), statuses.join(" "));
    } finally { await server.close(); }
  });

  test("400 is for a request that can't be read, and a TypeError of the site's own is a 500 that gets reported", async () => {
    const reported = [];
    const broken = new TypeError("a bug");
    await listenerFor({ handle: async () => { throw broken; }, onError: error => reported.push(error) }, async ask => {
      assert.equal(await ask("GET"), 500);
      assert.deepEqual(reported, [broken]);
      assert.equal(await ask("TRACE"), 400); // no Web Request may have this method
      assert.equal(reported.length, 1);
    });
  });
});

describe("GET /api/plan-estimate", () => {
  const ask = async (query, method) => { const answer = await get(`${ESTIMATE}?${query}`, READER, method); return { ...answer, json: answer.body ? JSON.parse(answer.body) : null }; };

  test("prices a plan from the query alone", async () => {
    const answer = await ask("plan=team&seats=10");
    assert.equal(answer.status, 200);
    assert.equal(answer.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(answer.headers["cache-control"], "no-store");
    assert.equal(answer.headers["set-cookie"], undefined);
    assert.deepEqual([answer.json.available, answer.json.dueEachPeriod, answer.json.totalPerYear], [true, 490, 5880]);
    assert.deepEqual((await ask("plan=team&seats=10")).json, answer.json, "the same question has the same answer");
    assert.equal((await ask("plan=team&seats=10&billing=annual")).json.dueEachPeriod, 4900);
    const tooMany = (await ask("plan=starter&seats=26")).json;
    assert.deepEqual([tooMany.available, tooMany.totalPerYear], [false, null]);
  });

  test("refuses anything else", async () => {
    for (const query of ["", "plan=team", "plan=gold&seats=1", "plan=team&seats=0", "plan=team&seats=501", "plan=team&seats=1e2", "plan=team&seats=1&seats=2", "plan=team&seats=1&x=1", "plan=__proto__&seats=1", "plan=team&seats=1&billing=constructor"]) {
      const answer = await ask(query);
      assert.equal(answer.status, 400, query);
      assert.equal(answer.json.error, "invalid_query");
    }
    const post = await ask("plan=team&seats=10", "POST");
    assert.deepEqual([post.status, post.headers.allow], [405, "GET, HEAD"]);
    assert.equal((await get(`${ESTIMATE}?plan=team&seats=10`, READER, "HEAD")).bytes, 0);
  });

  test("accepts what the configured action offers", async () => {
    const [{ endpoint, fields }] = JSON.parse(await readFile(new URL("./actions.json", import.meta.url), "utf8"));
    assert.equal(endpoint, ESTIMATE);
    const { options } = fields.find(({ name }) => name === "plan");
    for (const { value } of options) for (const billing of fields.find(({ name }) => name === "billing").options) {
      assert.equal(planEstimate(new URLSearchParams({ plan: value, seats: "1", billing: billing.value })).status, 200);
    }
    const seats = fields.find(({ name }) => name === "seats");
    for (const value of [seats.min, seats.max]) assert.equal(planEstimate(new URLSearchParams({ plan: "team", seats: String(value) })).status, 200);
  });
});

describe("files over HTTP", () => {
  const referencesIn = (path, body) => {
    const found = path.endsWith(".mjs")
      ? [...body.matchAll(/^\s*(?:import|export)\b[^"'`;]*?from\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)|^\s*import\s*["']([^"']+)["']/gm)].map(match => match[1] ?? match[2] ?? match[3])
      : [
          ...[...body.matchAll(/<(?:script|img|iframe)\b[^>]*?\ssrc="([^"]+)"/g), ...body.matchAll(/<(?:link|a)\b[^>]*?\shref="([^"]+)"/g), ...body.matchAll(/url\("?([^")]+)"?\)/g)].map(match => match[1]),
        ];
    return found.map(name => new URL(name.replaceAll("&amp;", "&"), `${site.url}${path}`)).filter(url => url.origin === site.url).map(url => url.pathname + url.search);
  };

  test("every module, icon, font and link a page needs resolves", async () => {
    const seen = new Set();
    const queue = Object.keys(PAGES);
    while (queue.length > 0) {
      const path = queue.shift();
      if (seen.has(path)) continue;
      seen.add(path);
      const answer = await get(path, { ...BROWSER, "sec-fetch-mode": "cors" });
      assert.equal(answer.status, 200, path);
      if (path.endsWith(".mjs")) assert.equal(answer.headers["content-type"], "text/javascript; charset=utf-8", path);
      if (path.endsWith(".mjs")) assert.doesNotMatch(answer.body, /from\s*["']node:/, `${path} runs in a browser`);
      if (path.endsWith(".mjs") || Object.hasOwn(PAGES, path)) queue.push(...referencesIn(path, answer.body));
    }
    for (const path of ["/js/home.mjs", "/js/playground.mjs", "/js/setup.mjs", "/js/demo.mjs", "/core/index.mjs", "/core/html.mjs", "/core/actions.mjs", "/cli/analyze.mjs", "/lib/simulate.mjs"]) assert.ok(seen.has(path), `${path} is reached from a page`);
    assert.equal([...seen].filter(path => path.startsWith("/assets/hosts/")).length, 7);
  });

  test("the modules served are core's own files", async () => {
    assert.equal((await get("/core/index.mjs")).body, await readFile(join(REPO, "core/index.mjs"), "utf8"));
  });

  test("nothing else in the repository is public", async () => {
    for (const path of ["/server.mjs", "/app.mjs", "/site.test.mjs", "/index.html", "/styles/site.css", "/package.json", "/core/core.test.mjs", "/core/README.md", "/cli/check.mjs", "/lib/../server.mjs", "/lib/%2e%2e/server.mjs", "/core/..%2fpackage.json", "//example.com/", "/.git/config", "/nope"]) {
      assert.equal((await get(path)).status, 404, path);
    }
    assert.equal((await get("/setup/")).headers.location, "/setup");
    assert.equal((await get("/", BROWSER, "POST")).status, 405);
    assert.ok((await listAssets()).every(isPublicAsset));
  });
});

describe("the playground", () => {
  test("a buyer can see which form was withheld and what to ask before checkout", async () => {
    const html = `<!doctype html><html><head><title>Shop</title><style>${"p{margin:0}".repeat(120)}</style></head>
      <body><main><h1>Order a desk</h1><p>We deliver the desk to your home. Delivery fees apply.</p>
      <form method="post" action="/orders" aria-label="Buy a desk"><button>Place order</button></form></main></body></html>`;
    const preview = await inspectPage({ html, url: "https://example.com/shop", markdown: true });
    assert.equal(preview.served.decision.omittedForms, 1);
    assert.match(preview.served.body, /Markdown omits form 1 \(Buy a desk\)/);
    assert.deepEqual(preview.questions.map(q => q.code), ["order_total", "mandatory_charges", "safe_retry"]);
  });

  test("core does with each sample what the sample says", async () => {
    assert.ok(PRESETS.length >= 5);
    for (const { id, html, url, path, actions, expect } of PRESETS) {
      const list = actions.length > 0 ? readActions(JSON.stringify(actions), { path, url }) : { ok: true, prepared: undefined };
      assert.ok(list.ok, id);
      const result = await inspectPage({ html, url, markdown: true, markdownByAccept: false, client: "reader", actions: list.prepared });
      assert.equal(result.removal.reason, expect.reason, id);
      assert.equal(result.served.decision.outcome, expect.outcome, id);
      assert.equal(result.removal.exact, true, id);
      if (expect.finding) assert.ok(result.findings.some(({ code }) => code === expect.finding), `${id}: ${result.findings.map(({ code }) => code)}`);
      if (expect.nativeActions) assert.equal(result.native.actions.length, expect.nativeActions, id);
      if (expect.outcome === "optimized") assert.ok(result.compactBytes < result.removal.bytesBefore && result.markdownBytes < result.removal.bytesBefore, id);
      else assert.equal(result.served.isOriginal, true, id);
    }
  });

  test("the marked source adds up: kept parts are the compact page, all parts are the original", () => {
    for (const { id, html } of PRESETS) {
      const { segments, compact, bytesBefore, bytesAfter, removed } = describeRemoval(html);
      assert.equal(segments.map(({ text }) => text).join(""), html, id);
      if (compact !== null) assert.equal(segments.filter(({ kind }) => kind === null).map(({ text }) => text).join(""), compact, id);
      assert.equal(Object.values(removed).reduce((sum, { bytes }) => sum + bytes, 0), bytesBefore - bytesAfter, id);
    }
  });

  test("finding inline styles takes linear time", () => {
    const page = tag => `<!doctype html><html><head><title>x</title><style>a{}</style></head><body><main>${tag}<p>Team costs $49 per seat, per month.</p></main></body></html>`;
    const spaces = " ".repeat(200_000);
    for (const tag of [`<p${spaces}>`, `<p title="${spaces}">`, `<p${"/ ".repeat(100_000)}class="a">`, `<p style${spaces}>`]) {
      const started = performance.now();
      const { segments } = describeRemoval(page(tag));
      assert.equal(segments.map(({ text }) => text).join(""), page(tag));
      assert.ok(performance.now() - started < 2_000, `${Math.round(performance.now() - started)} ms`); // quadratic: minutes
    }
    const { exact, removed } = describeRemoval(page('<p class="a"   style="color:red"  id="b"><b style="color:red">x</b>'));
    assert.deepEqual([exact, removed.attribute.count], [true, 2]);
  });

  test("an untouched sample action leaves with the sample page and follows the address", () => {
    const sample = JSON.stringify(PRESETS.find(({ actions }) => actions.length > 0).actions, null, 2);
    const moved = actionsAfterEdit({ text: sample, sample, edited: "url", pathname: "/plans" });
    assert.equal(readActions(sample, { path: "/plans", url: "https://kestrel.example/plans" }).ok, false);
    assert.equal(readActions(moved, { path: "/plans", url: "https://kestrel.example/plans" }).ok, true);
    assert.equal(actionsAfterEdit({ text: sample, sample, edited: "html" }), "");
    for (const edited of ["html", "url"]) {
      assert.equal(actionsAfterEdit({ text: "[my own]", sample, edited, pathname: "/plans" }), "[my own]", "a changed list stays");
      assert.equal(actionsAfterEdit({ text: sample, sample: null, edited, pathname: "/plans" }), sample, "so does one asked for later");
    }
  });

  test("a bad action list is explained, not thrown", () => {
    const at = { path: "/pricing", url: "https://kestrel.example/pricing" };
    assert.match(readActions("{oops", at).error, /^Not valid JSON/);
    assert.match(readActions('[{"path":"/pricing"}]', at).error, /actions/);
    assert.deepEqual([readActions("", at).ok, readActions("", at).error], [true, null]);
  });
});

describe("the setup configurator", () => {
  const plans = [];
  for (const host of HOSTS) for (const format of FORMATS) for (const sink of SINKS) for (const actions of [false, true]) {
    if (unavailable(host.id, "format", format.id) || unavailable(host.id, "sink", sink.id)) continue;
    plans.push(buildPlan({ host: host.id, format: format.id, sink: sink.id, actions, path: "/pricing", origin: "https://www.example.com" }));
  }
  const label = ({ choices }) => [choices.host, choices.format, choices.sink, choices.actions ? "actions" : ""].join(" ");
  const js = plans.flatMap(plan => plan.files.filter(({ lang }) => lang === "js").map(file => ({ plan, file })));
  const read = path => readFile(join(REPO, path), "utf8");

  test("covers every host and sink, and keeps unavailable choices out", () => {
    assert.equal(new Set(plans.map(({ choices }) => choices.host)).size, 8);
    assert.equal(new Set(plans.map(({ choices }) => choices.sink)).size, 7);
    assert.deepEqual([normalize({ host: "nginx", format: "accept", sink: "posthog" }).format, normalize({ host: "nginx", format: "accept", sink: "posthog" }).sink], ["html", "jsonl"]);
    assert.equal(normalize({ host: "aws", sink: "http" }).sink, "aws");
    assert.equal(normalize().format, "markdown");
    assert.equal(normalize({ actions: true }).format, "markdown");
    assert.equal(normalize({ host: "cloudflare", format: "html" }).format, "html");
    for (const host of ["nginx", "caddy"]) {
      assert.equal(defaultFormat(host), "html");
      const fallback = normalize({ host });
      assert.deepEqual([fallback.format, fallback.adjusted], ["html", []], host);
    }
    for (const plan of plans) assert.ok(plan.caveats.length > 0 && plan.rollback && planAsText(plan).includes(plan.guide.url), label(plan));
  });

  test("query parameters default to Markdown where supported and round-trip cleanly", async () => {
    const fromQuery = search => {
      const plan = buildPlan(choicesFromQuery(search));
      return { choices: plan.choices, serialized: queryFromChoices(plan.choices).toString() };
    };
    const empty = fromQuery("");
    assert.deepEqual([empty.choices.host, empty.choices.format, empty.choices.actions, empty.choices.adjusted, empty.serialized], ["cloudflare", "markdown", false, [], ""]);
    const actionsOnly = fromQuery("?actions=on");
    assert.deepEqual([actionsOnly.choices.host, actionsOnly.choices.format, actionsOnly.choices.actions, actionsOnly.choices.adjusted, actionsOnly.serialized], ["cloudflare", "markdown", true, [], "actions=on"]);
    const htmlOnly = fromQuery("?format=html");
    assert.deepEqual([htmlOnly.choices.format, htmlOnly.choices.adjusted, htmlOnly.serialized], ["html", [], "format=html"]);
    const vercelAccept = fromQuery("?host=vercel&format=accept&actions=on");
    assert.deepEqual([vercelAccept.choices.host, vercelAccept.choices.format, vercelAccept.choices.actions, vercelAccept.choices.adjusted, vercelAccept.serialized], ["vercel", "accept", true, [], "host=vercel&format=accept&actions=on"]);
    const nginxDefault = fromQuery("?host=nginx");
    assert.deepEqual([nginxDefault.choices.host, nginxDefault.choices.format, nginxDefault.choices.adjusted, nginxDefault.serialized], ["nginx", "html", [], "host=nginx"]);
    const nginxMarkdown = fromQuery("?host=nginx&format=markdown");
    assert.equal(nginxMarkdown.choices.format, "html");
    assert.equal(nginxMarkdown.choices.adjusted.length, 1);
    assert.equal(nginxMarkdown.serialized, "host=nginx");
    const setupPage = await get("/setup", BROWSER);
    assert.match(setupPage.body, /<h2 id="plan-title"[^>]*>Cloudflare Workers, Markdown \+ compact HTML<\/h2>/);
    assert.ok(setupPage.body.includes("MARQUE_MARKDOWN = &quot;true&quot;"));
  });

  test("odd input never reaches a snippet", () => {
    for (const path of ["pricing", "/a b", "/a*", "/a?b", "/'; rm -rf /", "/../x", "/a/../b", "/api/x", "//x", "/$(id)", '/"', "/`x`", 5]) assert.equal(isPath(path), false, String(path));
    for (const origin of ["example.com", "http://example.com", "https://example.com/", "https://a@example.com", "https://x.invalid", "https://exa'mple.com", "https://localhost"]) assert.equal(isOrigin(origin), false, origin);
    for (const path of ["//", "/pricing//", "/a//b/", "/../", "/./", "/a/../", "/api/", "/a /"]) assert.equal(isPath(path), false, path);
    assert.ok(isPath("/") && isPath("/guides/migration.html") && isPath("/pricing/") && isPath("/guides/migration/") && isOrigin("https://www.example.com"));
    assert.equal(normalize({ path: "/$(id)" }).path, "/pricing");
  });

  test("whatever a plan has instead of what was asked for, it says", () => {
    assert.deepEqual(normalize().adjusted, []);
    for (const { choices } of plans) assert.deepEqual(choices.adjusted, [], choices.host);
    const evil = "<img src=x>";
    for (const key of ["host", "format", "sink", "path", "origin"]) {
      const { adjusted } = normalize({ [key]: evil });
      assert.equal(adjusted.length, 1, key);
      assert.ok(!adjusted[0].includes(evil), "a link can't put its own words on the page");
    }
    const moved = normalize({ host: "nginx", format: "markdown", sink: "http", path: "/pricing/" });
    assert.deepEqual([moved.format, moved.sink, moved.path, moved.adjusted.length], ["html", "jsonl", "/pricing", 3]);
    for (const { id: host } of HOSTS) {
      const reason = unavailable(host, "sink", "aws");
      if (host === "nextjs") assert.ok(!/edge/i.test(reason), "its route runs on Node.js");
      assert.equal(reason === null, ["aws", "node", "custom"].includes(host), host);
    }
  });

  test("a page at /pricing/ gets a plan its host accepts", () => {
    for (const { id: host } of HOSTS) {
      const plan = buildPlan({ host, actions: true, path: "/pricing/" });
      const { path, adjusted } = plan.choices;
      const isStatic = ["nginx", "caddy", "node"].includes(host);
      assert.deepEqual([path, adjusted.length], isStatic ? ["/pricing", 1] : ["/pricing/", 0], host);
      const text = planAsText(plan);
      assert.ok(!text.includes("/pricing//"), host);
      if (host === "vercel") assert.match(text, /--paths \/pricing\/ /);
      if (host === "aws") assert.ok(text.includes(`--public-paths '["/pricing/"]'`));
      if (host === "cloudflare") assert.ok(text.includes('MARQUE_PATHS = "/pricing/"') && text.includes('pattern = "example.com/pricing/"'));
      if (host === "nextjs") assert.match(text, /trailingSlash: true,/);
      assert.equal(prepareActions(JSON.parse(plan.files.find(({ lang }) => lang === "json").code), { paths: [path] }).actions.length, 1, host);
    }
    // The hosts' own rules, which the plans above rely on.
    assert.deepEqual(normalizePaths("/pricing/"), ["/pricing/"]);
    assert.deepEqual(validateBuildPublicPaths(["/pricing/"]), ["/pricing/"]);
    assert.equal(marqueRewrites(["/pricing/"])[0].source, "/pricing/");
    assert.deepEqual([isEnrollablePath("/pricing/"), isEnrollablePath("/pricing")], [false, true]);
    assert.doesNotMatch(planAsText(buildPlan({ host: "nextjs" })), /trailingSlash/);
    assert.doesNotMatch(planAsText(buildPlan({ host: "nextjs", path: "/" })), /trailingSlash/);
  });

  test("the limits say what this host does when a page can't carry its action", () => {
    for (const plan of plans) {
      const { host, format, actions } = plan.choices;
      const text = plan.caveats.join("\n");
      const isBuilt = ["vercel", "nginx", "caddy", "node"].includes(host);
      assert.equal(/may be larger than the compact page/.test(text), actions && format !== "html" && !isBuilt, label(plan));
      assert.equal(/The build fails if a page's compact HTML can't carry its action/.test(text), actions && isBuilt, label(plan));
    }
  });

  test("a queue comes with everything that empties it, in the order that works", async () => {
    const titles = plan => plan.run.map(({ title }) => title);
    for (const plan of plans) {
      const { host, sink } = plan.choices;
      const text = planAsText(plan);
      if (sink === "postgres") {
        const order = ["Create the table", "Create the roles", "Grant each role its part"].map(title => titles(plan).indexOf(title));
        assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], label(plan));
        assert.ok(text.includes("examples/analytics-postgres/roles.sql"));
      }
      if (["node", "custom"].includes(host)) {
        const names = plan.files.map(({ name }) => name);
        assert.equal(names.includes("forward.mjs") && titles(plan).includes("Run the forwarder from cron"), sink === "postgres", label(plan));
        assert.equal(names.includes("consumer.mjs") && titles(plan).includes("Deploy the consumer") && /ReportBatchItemFailures/.test(text) && /RawMessageDelivery=true/.test(text), sink === "aws", label(plan));
      }
      if (sink === "redis") {
        const viaHttp = ["cloudflare", "nextjs", "vercel"].includes(host);
        const [ingress, worker] = ["Run the ingress", "Run the worker"].map(title => plan.run.find(step => step.title === title));
        assert.equal(ingress !== undefined, viaHttp, label(plan));
        if (viaHttp) {
          assert.match(ingress.note, /TLS proxy.*\/v1\/events/);
          assert.match(worker.note, /Never use the ingress token for both/);
          const token = step => step.code.match(/--token-file (\S+)/)[1];
          assert.notEqual(token(ingress), token(worker));
        }
      }
    }
    // The steps print the SQL that the example files hold.
    for (const { code } of buildPlan({ host: "node", sink: "postgres" }).run.filter(step => /createPostgres/.test(step.code))) {
      const { stdout } = await run("sh", ["-c", code.split(/ [>|] /)[0]], { cwd: REPO });
      const file = await read(`examples/analytics-postgres/${code.includes("Schema") ? "schema" : "roles"}.sql`);
      const statements = stdout.split("\n").filter(line => /^(?:CREATE|GRANT)/.test(line));
      assert.ok(statements.length > 0);
      for (const line of statements) assert.ok(file.includes(line), line);
    }
  });

  test("every command's path resolves from the folder the plan names", async () => {
    // Each plan's folder as it describes it, with this checkout as the Marque in it.
    const inside = name => async dir => { await mkdir(dirname(join(dir, name)), { recursive: true }); await symlink(REPO, join(dir, name)); };
    const layouts = { nginx: inside("marque"), caddy: inside("marque"), node: inside("marque"), nextjs: inside("../marque"), vercel: inside("node_modules/@komodoinsure/marque"), custom: inside("node_modules/@komodoinsure/marque") };
    const folders = {};
    for (const { id: host } of HOSTS) {
      if (!layouts[host]) { folders[host] = REPO; continue; }
      folders[host] = join(temp, "places", host, "app");
      await mkdir(folders[host], { recursive: true });
      await layouts[host](folders[host]);
    }
    const { bin } = JSON.parse(await read("package.json"));
    let looked = 0;
    for (const plan of plans) {
      const { host } = plan.choices;
      assert.match(plan.folder, { nextjs: /\.\.\/marque/, vercel: /package installed/, custom: /package installed/, cloudflare: /root of a Marque checkout/, aws: /root of a Marque checkout/ }[host] ?? /\.\/marque/);
      const made = plan.files.map(({ name }) => name);
      for (const step of [...plan.run, ...plan.verify]) {
        let dir = step.at === "checkout" ? REPO : folders[host];
        if (step.at === "checkout") assert.match(step.note, /^From the root of a Marque checkout/, `${step.title} says where it runs`);
        for (const line of step.code.replaceAll("\\\n", " ").split("\n")) {
          const into = line.match(/^cd (\S+)$/);
          if (into) { dir = join(dir, into[1]); assert.ok(existsSync(dir), `${label(plan)}: ${line}`); continue; }
          for (const [, path] of line.matchAll(/(?:^|\s)(?:node|cp|cp -R) (?:--\S+ )*((?:\.\.\/)?[\w@.-]+(?:\/[\w@.-]+)*)/g)) {
            if (path.startsWith("-") || made.includes(path)) continue;
            assert.ok(existsSync(join(dir, path)), `${label(plan)}: ${path} from ${plan.folder}`);
            looked++;
          }
          if (line.startsWith("npx marque ")) { assert.ok(existsSync(join(dir, "node_modules/@komodoinsure/marque", bin.marque)), label(plan)); looked++; }
        }
      }
      const listed = plan.verify[0].code.match(/--actions (\S+)/)?.[1];
      if (listed) assert.ok(made.includes(listed), `${label(plan)}: ${listed}`);
      assert.ok(/^(?:npx marque|node (?:\.\.\/)?(?:marque\/)?cli\/check\.mjs) check /.test(plan.verify[0].code), label(plan));
    }
    assert.ok(looked > 200, String(looked));
  });

  test("every import names a real export", async () => {
    const { exports: published } = JSON.parse(await read("package.json"));
    const external = new Set(["next/server", "redis", "pg", "cloudflare:workers"]);
    const resolved = name => {
      if (name === "@komodoinsure/marque" || name.startsWith("@komodoinsure/marque/")) return published[name.replace(/^@komodoinsure\/marque/, ".")];
      if (name.includes("lib/marque/")) return name.split("lib/marque/")[1];
      if (name.startsWith("./marque/")) return name.slice("./marque/".length);
      return name.startsWith("../../analytics/") ? name.slice("../../".length) : undefined;
    };
    const checked = new Set();
    for (const { plan, file } of js) for (const [, names, from] of file.code.matchAll(/^import (.+?) from "([^"]+)"/gm)) {
      if (external.has(from) || /^\.\/(?:sink|actions)\.mjs$/.test(from) || from.endsWith("/marque-config.mjs")) continue;
      const target = resolved(from);
      assert.ok(target, `${label(plan)}: ${from}`);
      const module = await import(pathToFileURL(join(REPO, target)));
      for (const name of names.replace(/[{}]/g, "").split(",").map(part => part.trim()).filter(Boolean)) assert.ok(name in module, `${label(plan)}: ${name} from ${from}`);
      checked.add(from);
    }
    assert.ok(checked.size >= 10, [...checked].join(", "));
  });

  test("every JavaScript file parses", async () => {
    const dir = join(temp, "syntax");
    await mkdir(dir);
    const unique = [...new Set(js.map(({ file }) => file.code))];
    await Promise.all(unique.map(async (code, i) => {
      const file = join(dir, `${i}.mjs`);
      await writeFile(file, code);
      await run(process.execPath, ["--check", file]);
    }));
  });

  test("every actions list is one core accepts, and every file a command names exists", async () => {
    for (const plan of plans) {
      for (const { lang, code } of plan.files) {
        const inline = lang === "json" ? code : code.match(/^MARQUE_ACTIONS = '(.+)'$/m)?.[1];
        if (inline) assert.equal(prepareActions(JSON.parse(inline), { paths: ["/pricing"] }).actions.length, 1, label(plan));
      }
      for (const { code } of [...plan.run, ...plan.verify]) for (const [, path] of code.matchAll(/(?:^|[\s/])((?:adapters|cli|examples|analytics|integration)\/[\w./-]+\.(?:mjs|md|conf))/g)) {
        assert.ok(existsSync(join(REPO, path)), `${label(plan)}: ${path}`);
      }
      assert.ok(existsSync(join(REPO, plan.guide.path)));
    }
  });

  test("every flag, variable and parameter exists where it is used", async () => {
    const help = async file => (await run(process.execPath, [join(REPO, file), "--help"])).stdout;
    const known = {
      check: await help("cli/check.mjs"), vercel: await help("adapters/vercel/overlay.mjs"), static: await read("adapters/static/build.mjs"),
      cloudflare: await read("adapters/cloudflare/index.mjs"), aws: await read("adapters/aws/template.yaml"),
      awsBuild: (await Promise.all((await readdir(join(REPO, "adapters/aws/scripts"))).filter(name => name.endsWith(".mjs")).map(name => read(`adapters/aws/scripts/${name}`)))).join("\n"),
    };
    const flags = text => [...text.matchAll(/(?<=\s)--([a-z][a-z-]+)/g)].map(match => match[1]);
    const measure = (await run(process.execPath, [join(REPO, "cli/check.mjs"), "measure", "--help"])).stdout;
    for (const plan of plans) {
      const { host } = plan.choices;
      const [check, live] = plan.verify;
      for (const flag of flags(check.code)) assert.ok(known.check.includes(`--${flag}`), `check --${flag}`);
      for (const flag of flags(live.code)) assert.ok(measure.includes(`--${flag}`), `measure --${flag}`);
      const code = plan.run.map(step => step.code).join("\n");
      if (host === "vercel") for (const flag of flags(code.match(/overlay\.mjs[^\n]*(?:\\\n[^\n]*)*/)[0])) assert.ok(known.vercel.includes(`--${flag}`), `overlay --${flag}`);
      if (["nginx", "caddy", "node"].includes(host)) for (const flag of flags(code.match(/static\/build\.mjs[^\n]*(?:\\\n[^\n]*)*/)[0])) assert.ok(known.static.includes(flag), `static --${flag}`);
      if (host === "cloudflare") for (const [, name] of plan.files[0].code.matchAll(/^(MARQUE_\w+) = /gm)) assert.ok(known.cloudflare.includes(name.replace("MARQUE_", "")), name);
      if (host === "aws") {
        for (const [, name] of code.matchAll(/^ {4}['"](\w+)=/gm)) assert.match(known.aws, new RegExp(`^  ${name}:`, "m"), name);
        for (const flag of flags(code.match(/npm run build -- [^\n]*/)[0].replace("build --", "build"))) assert.ok(known.awsBuild.includes(flag), `aws build --${flag}`);
      }
    }
    const lastLine = known.cloudflare.trimEnd().split("\n").at(-1);
    assert.match(lastLine, /^export default createWorker\(/, "the Worker's last line is the one the snippet replaces");
  });

  test("the custom, Node.js and Next.js files run", async () => {
    // Real files in a project that has Marque where each plan says it is.
    const page = `<!doctype html><html><head><title>Kestrel pricing</title><style>${".a{color:red}".repeat(200)}</style></head><body><main><h1>Pricing</h1><p>Team costs $49 per seat, per month, with SSO and audit logs for everyone.</p></main></body></html>`;
    const ask = headers => new Request("https://www.example.com/pricing", { headers });
    const builds = new Map(); // a static build depends on the format and the actions, not on the sink
    let tried = 0;
    for (const plan of plans) {
      const { host, format, sink, actions } = plan.choices;
      if (!["custom", "node", "nextjs"].includes(host)) continue;
      const dir = join(temp, `run-${tried++}`);
      const put = async (name, text) => { const file = join(dir, name); await mkdir(dirname(file), { recursive: true }); await writeFile(file, text); };
      await put("package.json", '{"type":"module"}');
      await mkdir(join(dir, "node_modules/next"), { recursive: true });
      await writeFile(join(dir, "node_modules/next/package.json"), '{"name":"next","type":"module","exports":{"./server":"./server.js"}}');
      await writeFile(join(dir, "node_modules/next/server.js"), "export const after = () => {};");
      // Stand-ins for the clients a site brings itself: enough to load, and nothing to connect to.
      await put("node_modules/redis/package.json", '{"name":"redis","type":"module","exports":"./index.js"}');
      await put("node_modules/redis/index.js", "export const createClient = () => ({ on() {}, async connect() {}, async sendCommand() { return null; } });");
      await put("node_modules/pg/package.json", '{"name":"pg","type":"module","exports":"./index.js"}');
      await put("node_modules/pg/index.js", "export default { Pool: class { on() {} async query() { return { rows: [], rowCount: 0 }; } async end() {} } };");
      // The Node.js plan only says ./marque, so nothing there may count on an installed package.
      if (host !== "node") {
        await mkdir(join(dir, "node_modules/@komodoinsure"), { recursive: true });
        await symlink(REPO, join(dir, "node_modules/@komodoinsure/marque"));
      }
      for (const { name, code } of plan.files) await put(name, code);

      let handle;
      if (host === "custom") {
        const { createHandler } = await import(pathToFileURL(join(dir, "handler.mjs")));
        handle = createHandler(async () => new Response(page, { headers: { "content-type": "text/html", "cache-control": "public, max-age=60" } }));
      } else if (host === "node") {
        await symlink(REPO, join(dir, "marque"));
        await put("dist/pricing.html", page);
        const command = plan.run[0].code;
        if (builds.has(command)) await cp(builds.get(command), join(dir, "dist"), { recursive: true });
        else {
          const [, ...args] = command.replaceAll("\\\n", " ").split(/\s+/);
          await run(process.execPath, args, { cwd: dir });
          builds.set(command, join(dir, "dist"));
        }
        const cwd = process.cwd();
        process.chdir(dir);
        try { ({ handle } = await import(pathToFileURL(join(dir, "handle.mjs")))); } finally { process.chdir(cwd); }
      } else {
        await symlink(REPO, join(dir, "lib/marque"));
        const config = (await import(pathToFileURL(join(dir, "next.config.mjs")))).default;
        assert.ok((await config.rewrites()).beforeFiles.length > 0);
        const route = await import(pathToFileURL(join(dir, "app/api/marque/[...path]/route.js")));
        assert.equal(typeof route.GET, "function", label(plan));
        continue; // its request needs a running site to fetch from
      }
      for (const name of ["forward.mjs", "consumer.mjs"]) if (plan.files.some(file => file.name === name)) {
        const module = await import(pathToFileURL(join(dir, name)));
        if (name === "consumer.mjs") assert.deepEqual(await module.handler({ Records: [] }), { batchItemFailures: [] });
      }
      assert.ok(!process.exitCode, `${label(plan)}: the forwarder's run failed`);
      if (sink !== "off") continue; // a request would log or send an event
      const compact = await (await handle(ask(READER))).text();
      assert.ok(compact.includes("$49") && !compact.includes("<style"), label(plan));
      assert.equal(compact.includes("/api/availability"), actions, label(plan));
      const markdown = await handle(ask(READER_MARKDOWN));
      assert.equal(markdown.headers.get("content-type").startsWith("text/markdown"), format !== "html", label(plan));
      const unnamed = await handle(ask({ "user-agent": "example-fetcher/1.0", accept: "text/markdown" }));
      assert.equal(unnamed.headers.get("content-type").startsWith("text/markdown"), format === "accept", label(plan));
      assert.ok((await (await handle(ask(BROWSER))).text()).includes("<style"), label(plan));
    }
    assert.ok(tried >= 80, String(tried));
  });

  test("the consumer's archive holds everything it imports", async () => {
    const plan = buildPlan({ host: "node", sink: "aws" });
    const [, listed] = plan.run.find(({ title }) => title === "Deploy the consumer").code.match(/^zip -qr consumer\.zip (.+)$/m);
    const dir = join(temp, "consumer");
    for (const name of listed.split(" ")) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      if (name === "consumer.mjs") await writeFile(join(dir, name), plan.files.find(file => file.name === name).code);
      else await cp(join(REPO, name.replace(/^marque\//, "")), join(dir, name), { recursive: true });
    }
    const { stdout } = await run(process.execPath, ["--input-type=module", "-e", 'import { handler } from "./consumer.mjs"; console.log(typeof handler);'], { cwd: dir });
    assert.equal(stdout, "function\n");
  });
});

test("CI runs these tests, in a step that passes where site/ is absent", async () => {
  const yml = await readFile(join(REPO, ".github/workflows/ci.yml"), "utf8");
  const command = yml.match(/^\s*run: (.*node --test site\/site\.test\.mjs.*)$/m)?.[1];
  assert.ok(command && yml.indexOf(command) < yml.indexOf("tar -xzf"));
  const bare = join(temp, "no-site");
  await mkdir(bare);
  await run("bash", ["-e", "-c", command], { cwd: bare });
});

test("the README and wrangler.toml put the site on its own domain", async () => {
  const text = await readFile(new URL("./README.md", import.meta.url), "utf8");
  assert.match(text, /vercel domains add marque\.example[^\n]*\nvercel deploy --prebuilt --prod\n/);
  assert.match(await readFile(new URL("./wrangler.toml", import.meta.url), "utf8"), /^# routes = \[\{ pattern = "marque\.example", custom_domain = true \}\]$/m);
});

describe("the static build", () => {
  let built;
  before(async () => { built = await buildSite({ siteOrigin: "https://marque.example", outDir: join(temp, "build"), vercel: true }); });
  const fromDisk = path => readFile(join(built.publicDir, path)).catch(() => null);

  test("holds every page and every file the pages load", async () => {
    for (const file of ["index.html", "playground.html", "setup.html", "pricing-demo.html", "core/index.mjs", "js/playground.mjs", "cli/analyze.mjs", "assets/hosts/aws.svg", "assets/fonts/OFL.txt"]) assert.ok(await fromDisk(file), file);
    for (const path of await listAssets()) assert.ok(await fromDisk(path), path);
    const home = (await fromDisk("index.html")).toString("utf8");
    assert.match(home, /<link rel="canonical" href="https:\/\/marque\.example\/">/);
    assert.doesNotMatch(home, /127\.0\.0\.1/);
    assert.ok(!built.files.some(file => /test|server|build/.test(file)));
  });

  test("the Worker serves it as the Node server does", async () => {
    const asked = [];
    const env = { ASSETS: { fetch: async request => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      const body = await fromDisk(pathname);
      return body === null ? new Response(null, { status: 404 }) : new Response(body);
    } } };
    const ask = (path, headers) => worker.fetch(new Request(`https://marque.example${path}`, { headers }), env);
    const original = await (await ask("/", { "user-agent": BROWSER["user-agent"], accept: BROWSER.accept })).text();
    assert.equal(original, (await fromDisk("index.html")).toString("utf8"));
    const compact = await (await ask("/", READER_HTML_ONLY)).text();
    assert.ok(compact.length < original.length && compact.includes(ESTIMATE));
    const directMarkdown = await ask("/", READER);
    assert.equal(directMarkdown.headers.get("content-type"), "text/markdown; charset=utf-8");
    const markdown = await ask("/pricing-demo", READER_MARKDOWN);
    assert.equal(markdown.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.match(await markdown.text(), /https:\/\/marque\.example\/api\/plan-estimate/);
    assert.equal((await (await ask(`${ESTIMATE}?plan=free&seats=1`, READER)).json()).available, true);
    assert.equal((await ask("/core/index.mjs", {})).headers.get("content-type"), "text/javascript; charset=utf-8");
    for (const path of ["/site.json", "/index.html", "/nope"]) assert.equal((await ask(path, {})).status, 404, path);
    assert.ok(asked.includes("/pricing-demo.html"));
    await assert.rejects(async () => {
      const fresh = await import("./worker.mjs?empty");
      await fresh.default.fetch(new Request("https://marque.example/"), { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } });
    }, /Run node site\/build\.mjs first/);
  });

  test("the Vercel output has Marque, markdownForReaders, the action's function and clean paths", async () => {
    assert.deepEqual(built.overlay.paths, [...ENROLLED_PATHS]);
    assert.ok(built.overlay.markdown && built.overlay.markdownForReaders && built.overlay.markdownByAccept);
    assert.deepEqual(built.overlay.actions.map(({ endpointStatus }) => endpointStatus), ACTION_PATHS.map(() => "function"));
    for (const { path, rawBytes, compactBytes, markdownBytes } of built.overlay.enrolledSummary) assert.ok(markdownBytes < compactBytes && compactBytes < rawBytes, path);
    const output = join(built.vercelDir, ".vercel/output");
    const config = JSON.parse(await readFile(join(output, "config.json"), "utf8"));
    assert.equal(config.overrides["pricing-demo.html"].path, "pricing-demo");
    const { default: estimate } = await import(pathToFileURL(join(output, "functions/api/plan-estimate.func/index.js")));
    assert.equal((await (estimate(new Request(`https://marque.example${ESTIMATE}?plan=team&seats=10`))).json()).dueEachPeriod, 490);
  });

  test("the Vercel output supports opt-in PostHog telemetry, observeAgents, metrics, and action invocation/outcome events", async () => {
    const phOut = join(temp, "build-posthog");
    const phBuilt = await buildSite({
      siteOrigin: "https://komodo-marque.vercel.app",
      outDir: phOut,
      vercel: true,
      analyticsPostHog: { siteId: "komodo-marque.vercel.app", host: "us", tokenEnv: "POSTHOG_PROJECT_TOKEN" },
      analyticsEnv: "production",
    });
    assert.equal(phBuilt.overlay.markdownForReaders, true);
    assert.equal(phBuilt.overlay.observeAgents, true);
    assert.equal(phBuilt.overlay.trustVercelVerifiedBot, true);
    assert.equal(phBuilt.overlay.metrics, true);
    assert.deepEqual(phBuilt.overlay.analyticsPostHog, {
      siteId: "komodo-marque.vercel.app",
      host: "https://us.i.posthog.com",
      hostEnv: null,
      tokenEnv: "POSTHOG_PROJECT_TOKEN",
    });
    assert.deepEqual(phBuilt.overlay.actionIds, { [ESTIMATE]: "kestrel_plan_estimate" });

    const entryPath = join(phBuilt.vercelDir, ".vercel/output/functions/api/plan-estimate.func/index.js");
    const { default: handleEstimate } = await import(`${pathToFileURL(entryPath).href}?t=${Date.now()}`);

    const captured = [];
    const origFetch = globalThis.fetch;
    const origToken = process.env.POSTHOG_PROJECT_TOKEN;
    const origEnv = process.env.VERCEL_ENV;
    globalThis.fetch = async (url, init) => {
      captured.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ status: 1 }), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      // Non-production preview sends nothing for a production build.
      process.env.POSTHOG_PROJECT_TOKEN = "phc_test_token_1234567890";
      process.env.VERCEL_ENV = "preview";
      const pendingPreview = [];
      const previewRes = handleEstimate(
        new Request(`https://komodo-marque.vercel.app${ESTIMATE}?plan=team&seats=18&billing=annual`, { headers: { "user-agent": "Claude-User/1.0" } }),
        { waitUntil: p => pendingPreview.push(p) },
      );
      assert.equal(previewRes.status, 200);
      await Promise.all(pendingPreview);
      assert.equal(captured.length, 0);

      // Production emits invocation + outcome ("success", "unavailable", "invalid").
      process.env.VERCEL_ENV = "production";
      const pending = [];
      const okRes = handleEstimate(
        new Request(`https://komodo-marque.vercel.app${ESTIMATE}?plan=team&seats=18&billing=annual`, { headers: { "user-agent": "Claude-User/1.0" } }),
        { waitUntil: p => pending.push(p) },
      );
      assert.equal(okRes.status, 200);
      assert.equal((await okRes.json()).totalPerYear, 8820);

      const unavailRes = handleEstimate(
        new Request(`https://komodo-marque.vercel.app${ESTIMATE}?plan=starter&seats=50`, { headers: { "user-agent": "ChatGPT-User/1.0" } }),
        { waitUntil: p => pending.push(p) },
      );
      assert.equal(unavailRes.status, 200);
      assert.equal((await unavailRes.json()).available, false);

      const invalidRes = handleEstimate(
        new Request(`https://komodo-marque.vercel.app${ESTIMATE}?plan=bad&seats=0`),
        { waitUntil: p => pending.push(p) },
      );
      assert.equal(invalidRes.status, 400);

      await Promise.all(pending);
      assert.equal(captured.length, 6);
      for (const item of captured) {
        assert.equal(item.url, "https://us.i.posthog.com/i/v0/e/");
        assert.equal(item.body.event, "marque_action");
        assert.equal(item.body.properties.$process_person_profile, false);
        assert.equal(item.body.properties.marque_site, "komodo-marque.vercel.app");
        assert.equal(item.body.properties.marque_action, "kestrel_plan_estimate");
        assert.equal(item.body.properties.marque_page, "/pricing-demo");
        assert.equal(item.body.properties.marque_adapter, "vercel");
      }
      const stages = captured.map(({ body: { properties: p } }) => [p.marque_action_stage, p.marque_reader ?? null, p.marque_action_outcome ?? null]);
      assert.deepEqual(stages, [
        ["invocation", "Claude-User", null],
        ["outcome", "Claude-User", "success"],
        ["invocation", "ChatGPT-User", null],
        ["outcome", "ChatGPT-User", "unavailable"],
        ["invocation", null, null],
        ["outcome", null, "invalid"],
      ]);
    } finally {
      globalThis.fetch = origFetch;
      if (origToken === undefined) delete process.env.POSTHOG_PROJECT_TOKEN; else process.env.POSTHOG_PROJECT_TOKEN = origToken;
      if (origEnv === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = origEnv;
    }
  });

  test("replaces only its own folder, and needs an exact origin", async () => {
    await buildSite({ siteOrigin: "https://marque.example", outDir: join(temp, "build") });
    assert.equal(existsSync(built.vercelDir), false, "a build without --vercel leaves no old Vercel output");
    const foreign = join(temp, "foreign");
    await mkdir(join(foreign, "public"), { recursive: true });
    await assert.rejects(buildSite({ siteOrigin: "https://marque.example", outDir: foreign }), /holds files this build didn't write/);
    for (const siteOrigin of ["https://marque.example/", "marque.example", "ftp://marque.example"]) await assert.rejects(buildSite({ siteOrigin, outDir: join(temp, "x") }), /exact origin/);
  });
});
