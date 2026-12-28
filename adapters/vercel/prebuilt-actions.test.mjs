// The `actions` option of prebuilt.mjs, and what prebuilt-bundle.mjs does with it for one page. Everything runs offline
// on synthetic folders under the system's temporary directory; built folders are served through createOutputRouter.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

import { createActionExposureRecorder, createAnalyticsCollector, parseEventLine, validateAnalyticsEvent } from "../../analytics/index.mjs";
import { compareActionContracts, extractActions, parseMarkdownActions, toDeclaredActionContracts } from "../../core/actions.mjs";
import { optimize, prepareActions } from "../../core/index.mjs";
import { htmlToMarkdown } from "../../core/markdown.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { assertPortableBundle, estimateCompressedBytes, optimizeEnrolledHtml } from "./prebuilt-bundle.mjs";
import { DEFAULT_MIDDLEWARE_PATH, compilePage, createPrebuiltMiddleware } from "./prebuilt-runtime.mjs";
import { buildStaticOutput, createOutputRouter, main } from "./prebuilt.mjs";

const READER_UA = USER_AGENTS.readers["Claude-User"];
const BROWSER_UA = USER_AGENTS.browsers.Chrome;
const ORIGIN = "https://shop.example";
const PAGE = "/products/";
const PAGE_URL = ORIGIN + PAGE;
const OTHER = "/about/";
const ENDPOINT = "/api/availability";
const ACTION = {
  path: PAGE,
  title: "Check availability",
  description: "Shows whether a store has a product in stock",
  endpoint: ENDPOINT,
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
    { name: "quantity", label: "Quantity", type: "number", required: true, min: 1, max: 1000, step: 1, default: 2 },
    { name: "pickup", label: "In-store pickup only", type: "checkbox", value: "true", checked: false },
  ],
  submit: "Check availability",
};
const ACTIONS = [ACTION];
/** The same lookup as a person would write it on the page. */
const NATIVE_FORM = `<form action="${ENDPOINT}" method="get" aria-label="Check availability">
<label>Product <select name="sku" required><option value="desk">Desk</option><option value="chair">Chair</option></select></label>
<label>Store <select name="store" required><option value="north">North</option><option value="south">South</option></select></label>
<label>Quantity <input type="number" name="quantity" required min="1" max="1000" step="1" value="2"></label>
<label><input type="checkbox" name="pickup" value="true"> In-store pickup only</label>
<button type="submit">Check availability</button></form>`;

// ---------------------------------------------------------------- pages

/** What Framer publishes, in small: inline styles, nested wrappers with generated classes, and a script that hydrates it. */
const framerPage = (title, body, head = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><!-- Built with Framer -->
<title>${title}</title><meta name="generator" content="Framer 0a1b2c3"><meta name="description" content="${title} for home and office.">${head}
<style data-framer-css-ssr-minified>${Array.from({ length: 60 }, (_, i) => `.framer-${i}x9k2{--token-${i}:rgb(${i},0,0);display:flex;flex-direction:column;gap:${i}px}`).join("")}</style>
</head><body><div id="main" data-framer-hydrate-v2="{}"><div class="framer-1x9k2" data-framer-name="Desktop"><main class="framer-2x9k2">
<div class="framer-3x9k2" data-framer-component-type="RichTextContainer"><h1 class="framer-text" style="--font-selector:SW50ZXI=">${title}</h1></div>
${body}</main></div></div><script type="module" src="/sites/script_main.mjs"></script></body></html>
`;
const FEATURES = ["Oak desk from $420 with free delivery", "Office chair with a 12 year guarantee", "Standing desk in three heights", "Spare parts for every model", "Returns within 60 days"];
const PROSE = `<div class="framer-4x9k2" data-framer-component-type="RichTextContainer"><p class="framer-text">Desks and chairs, made to order.</p></div>
<ul class="framer-5x9k2 framer-list">${FEATURES.map((text) => `<li class="framer-6x9k2 framer-list-item" data-preset-tag="p"><span class="framer-text framer-styles-preset-1abc">${text}</span></li>`).join("")}</ul>`;
const PRODUCTS = framerPage("Products", PROSE);
const ABOUT = framerPage("About us", "<p class=\"framer-text\">We make desks and chairs that last.</p>");
const plainPage = (head, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Products</title>${head}</head><body>${body}</body></html>`;
const SHORT_BODY = "<h1>Products</h1><p>Every desk and chair ships from the nearest store.</p>";

/** Escaping a punctuation-heavy description makes the Markdown larger than the HTML with the same action. */
const HTML_ONLY_PAGE = plainPage(`<script>${"window.state = 1;".repeat(300)}</script>`, SHORT_BODY);
const HTML_ONLY_ACTIONS = [{ ...ACTION, description: "[]".repeat(150), fields: [{ name: "count", label: "Count", type: "number", required: true }], endpoint: "/api/lookup" }];

/** Pages that cannot be compact HTML with the action, by why. */
const UNDELIVERABLE = {
  "a page with too little to remove": plainPage("<!-- build 41 -->", SHORT_BODY),
  "a page with nothing to remove": plainPage("", SHORT_BODY),
  "an application shell": '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>',
  "a page whose <base> is another site": framerPage("Products", PROSE, '<base href="https://other.example/">'),
  "a page with an unclosed form": framerPage("Products", `${PROSE}<form action="/search" method="get"><input name="q"><button>Search</button>`),
};

// ---------------------------------------------------------------- helpers

const work = mkdtempSync(path.join(tmpdir(), "marque-prebuilt-lookups-")); // no "action" in it: tests look for that in messages
after(() => rmSync(work, { recursive: true, force: true }));
let counter = 0;
const freshDir = (label) => path.join(work, `${label}-${++counter}`);

function writeSite(files = {}) {
  const dir = freshDir("site");
  for (const [rel, data] of Object.entries({ "products/index.html": PRODUCTS, "about/index.html": ABOUT, "site.css": "body{margin:0}\n", ...files })) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), data);
  }
  return dir;
}

/** Every file below `root` with a digest of its bytes. */
const digest = (root) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
  .map((entry) => path.join(entry.parentPath, entry.name)).sort()
  .map((file) => [path.relative(root, file), createHash("sha256").update(readFileSync(file)).digest("hex")]);

const staticDir = writeSite();
const BASE = { paths: [PAGE, OTHER], siteOrigin: ORIGIN, trailingSlash: true, quiet: true };
async function build(options = {}, dir = freshDir("out")) {
  const summary = await buildStaticOutput({ staticDir, outDir: dir, ...BASE, ...options });
  return { dir, summary };
}

const functionDir = (dir) => path.join(dir, ".vercel", "output", "functions", `${DEFAULT_MIDDLEWARE_PATH}.func`);
const bundleOf = (dir) => new Map(digest(functionDir(dir)).map(([rel]) => [rel, readFileSync(path.join(functionDir(dir), rel), "utf8")]));
const pagesOf = async (dir) => (await import(pathToFileURL(path.join(functionDir(dir), "pages.js")).href)).PAGES;

const ACCEPT = { html: "text/html", markdown: "text/markdown, text/html;q=0.5" };
/** Ask a router, with console output kept, and say whether the function ran. */
async function ask(router, pathname, { ua = READER_UA, accept = ACCEPT.html, ...headers } = {}) {
  const before = router.middlewareCalls;
  const lines = [];
  const { log } = console;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    const response = await router(new Request(ORIGIN + pathname, { headers: { "user-agent": ua, accept, ...headers } }));
    const text = await response.text();
    await new Promise((resolve) => setImmediate(resolve)); // asynchronous sinks
    return { status: response.status, headers: Object.fromEntries(response.headers), text, calls: router.middlewareCalls - before, lines };
  } finally {
    console.log = log;
  }
}

const expectedActions = (actions = ACTIONS, pagePath = PAGE) => toDeclaredActionContracts(prepareActions(actions), pagePath, ORIGIN + pagePath);
function assertActions(found, actions = ACTIONS) {
  const expected = expectedActions(actions);
  assert.equal(found.length, expected.length);
  expected.forEach((action, i) => assert.equal(compareActionContracts(action, found[i]), null));
}
function assertHtmlAction(html, actions) {
  const { actions: found, rejected } = extractActions(html, { url: PAGE_URL });
  assert.deepEqual(rejected, []);
  assertActions(found, actions);
}

/** The build must fail with `pattern`, and leave an earlier build as it was. */
async function refuses(options, pattern, label) {
  const dir = freshDir("refused");
  await assert.rejects(build(options, dir), pattern, label);
  assert.throws(() => readdirSync(dir), { code: "ENOENT" }, `${label}: nothing was written`);
}

async function runMain(...argv) {
  const out = { log: [], error: [] };
  const code = await main(argv, { log: (line) => out.log.push(line), error: (line) => out.error.push(line) });
  return { code, stdout: out.log.join("\n"), stderr: out.error.join("\n") };
}

function writeFile(name, data) {
  const file = path.join(freshDir("file"), name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

// ---------------------------------------------------------------- tests

describe("vercel prebuilt actions: off", () => {
  test("undefined and [] build the same files, bundle and summary as no option at all", async () => {
    for (const options of [{}, { markdown: true, analytics: true, metrics: true }, { enabled: false }]) {
      const baseline = await build(options);
      assert.equal("actions" in baseline.summary, false);
      for (const actions of [undefined, []]) {
        const { dir, summary } = await build({ ...options, actions });
        assert.deepEqual(digest(dir), digest(baseline.dir));
        assert.deepEqual({ ...summary, outputDir: null }, { ...baseline.summary, outputDir: null });
      }
    }
  });

  test("they need no siteOrigin either", async () => {
    for (const actions of [undefined, []]) await build({ actions, siteOrigin: null });
  });
});

describe("vercel prebuilt actions: what is refused before anything is written", () => {
  test("anything but a valid configuration, with Marque on or off", async () => {
    const invalid = { null: null, false: false, true: true, "an object": {}, "a string": JSON.stringify(ACTIONS), "an empty item": [{}], "a null item": [null], "another site": [{ ...ACTION, endpoint: "https://other.example/find" }] };
    for (const [label, actions] of Object.entries(invalid)) {
      for (const enabled of [true, false]) await refuses({ actions, enabled }, TypeError, `${label}, enabled ${enabled}`);
    }
  });

  test("with Marque off a valid one is accepted and changes nothing, whatever the paths and the origin", async () => {
    const baseline = await build({ enabled: false });
    const { dir, summary } = await build({ enabled: false, actions: ACTIONS, paths: [], siteOrigin: null });
    assert.deepEqual(digest(dir), digest(baseline.dir));
    assert.equal("actions" in summary, false);
  });

  test("a missing or untrustworthy siteOrigin, without --markdown too", async () => {
    for (const markdown of [false, true]) {
      await refuses({ actions: ACTIONS, markdown, siteOrigin: null }, /^TypeError: marque: actions need siteOrigin/, "missing");
      await refuses({ actions: ACTIONS, markdown, siteOrigin: "http://shop.example" }, /^TypeError: marque: actions need an https: siteOrigin/, "http");
      await refuses({ actions: ACTIONS, markdown, siteOrigin: "https://site.invalid" }, /^TypeError: marque: siteOrigin must be/, ".invalid");
    }
  });

  test("http: is fine on a loopback host", async () => {
    for (const siteOrigin of ["http://localhost:4321", "http://app.localhost", "http://127.0.0.1:3000", "http://[::1]:3000"]) {
      const { dir } = await build({ actions: ACTIONS, siteOrigin });
      const { text } = await ask(await createOutputRouter(dir), PAGE);
      assert.deepEqual(extractActions(text, { url: siteOrigin + PAGE }).actions.map(({ endpoint }) => endpoint), [siteOrigin + ENDPOINT]);
    }
  });

  test("a page that is not enrolled exactly as written", async () => {
    for (const pagePath of ["/contact/", "/products", "/Products/"]) await refuses({ actions: [{ ...ACTION, path: pagePath }] }, TypeError, pagePath);
  });

  test("an endpoint that is an enrolled page, directly, but for its slash, or after this build's own redirects", async () => {
    for (const endpoint of [PAGE, OTHER, "/products", "/about"]) {
      for (const trailingSlash of [true, false]) await refuses({ actions: [{ ...ACTION, endpoint }], trailingSlash }, TypeError, endpoint);
    }
    for (const endpoint of ["/about.html", "/about/index.html"]) {
      await refuses({ actions: [{ ...ACTION, endpoint }], cleanUrls: true }, /redirects to the enrolled page \/about\//, endpoint);
    }
  });

  test("an endpoint under the function's own path, however it is spelled", async () => {
    for (const endpoint of [`/${DEFAULT_MIDDLEWARE_PATH}`, `/${DEFAULT_MIDDLEWARE_PATH}/find`, `/${DEFAULT_MIDDLEWARE_PATH.toUpperCase()}/find`]) {
      await refuses({ actions: [{ ...ACTION, endpoint }] }, /reserved for the middleware function/, endpoint);
    }
    await refuses({ actions: [{ ...ACTION, endpoint: "/mw/find" }], middlewarePath: "mw" }, /reserved for the middleware function/, "a name of its own");
  });

  test("an endpoint that nothing in the build answers, or that is a file or redirects elsewhere, is not refused", async () => {
    const site = writeSite({ "data/options.json": "{}" });
    for (const endpoint of [ENDPOINT, "/data/options.json", `/${DEFAULT_MIDDLEWARE_PATH}s/find`, "/about/search"]) {
      const { summary } = await build({ staticDir: site, actions: [{ ...ACTION, endpoint }], trailingSlash: true });
      assert.deepEqual(summary.actions, [{ path: PAGE, endpoint }]);
    }
  });

  test("a Content-Security-Policy that forbids every form on the page, and no other", async () => {
    const rule = (value, src = "^/(.*)$") => ({ headerRules: [{ src, headers: { "Content-Security-Policy": value } }] });
    const forbidden = ["form-action 'none'", "default-src 'self'; FORM-ACTION 'NONE' ;", "form-action", "script-src 'self', form-action 'none'", "sandbox", "sandbox allow-scripts", "form-action 'none'; form-action 'self'"];
    for (const value of forbidden) await refuses({ actions: ACTIONS, ...rule(value) }, /cannot carry its action: the site's Content-Security-Policy/, value);
    const allowed = ["default-src 'none'", "form-action 'self'", "form-action 'self'; form-action 'none'", "form-action 'none' 'self'", "sandbox allow-forms", "script-src 'self'; report-uri /form-action-none"];
    for (const value of allowed) assert.equal((await ask(await createOutputRouter((await build({ actions: ACTIONS, ...rule(value) })).dir), PAGE)).headers["content-security-policy"], value);
    await build({ actions: ACTIONS, ...rule("form-action 'none'", "^/about/$") }); // a page without an action
    await build(rule("form-action 'none'")); // and a build without any
  });
});

describe("vercel prebuilt actions: serving", () => {
  test("HTML and Markdown carry the same action, with the site's own origin, and nobody else sees it", async () => {
    const { dir } = await build({ actions: ACTIONS, markdown: true });
    const router = await createOutputRouter(dir);
    const html = await ask(router, PAGE);
    assert.deepEqual([html.status, html.calls, html.headers["cache-control"]], [200, 1, "private, no-store"]);
    assertHtmlAction(html.text);
    const markdown = await ask(router, PAGE, { accept: ACCEPT.markdown });
    assert.deepEqual([markdown.status, markdown.headers["content-type"]], [200, "text/markdown; charset=utf-8"]);
    assertActions(parseMarkdownActions(markdown.text));
    assert.equal(markdown.text.match(/^## Actions$/gm).length, 1);
    assert.ok(Buffer.byteLength(markdown.text) < Buffer.byteLength(html.text));
    for (const { text } of [html, markdown]) {
      assert.doesNotMatch(text, /marque\.invalid/);
      for (const fact of FEATURES) assert.ok(text.includes(fact), fact);
    }

    for (const accept of Object.values(ACCEPT)) {
      for (const [pathname, options] of [[PAGE, { ua: BROWSER_UA }], [`${PAGE}?sku=desk`, {}], [PAGE, { cookie: "session=1" }]]) {
        const original = await ask(router, pathname, { accept, ...options });
        assert.deepEqual([original.text, original.calls], [PRODUCTS, options.ua ? 0 : original.calls], pathname);
      }
    }
  });

  test("without Markdown the compact HTML still has it", async () => {
    const { dir, summary } = await build({ actions: ACTIONS });
    const router = await createOutputRouter(dir);
    for (const accept of Object.values(ACCEPT)) assertHtmlAction((await ask(router, PAGE, { accept })).text);
    assert.deepEqual(summary.actions, [{ path: PAGE, endpoint: ENDPOINT }]);
    assert.equal(summary.enrolledSummary.some((page) => "markdownSkippedReason" in page), false);
  });

  test("the lookup itself never reaches the function", async () => {
    const { dir } = await build({ actions: ACTIONS, markdown: true, markdownByAccept: true, trailingSlash: false });
    const router = await createOutputRouter(dir);
    for (const accept of Object.values(ACCEPT)) assert.equal((await ask(router, `${ENDPOINT}?sku=desk&store=north`, { accept })).calls, 0);
  });

  test("static files, routes and pages without an action are byte for byte as without the option", async () => {
    const options = { markdown: true, analytics: true, metrics: true };
    const [plain, declared] = [await build(options), await build({ ...options, actions: ACTIONS })];
    const outside = ({ dir }) => digest(dir).filter(([rel]) => !rel.endsWith("pages.js"));
    assert.deepEqual(outside(declared), outside(plain));
    const [before, now] = [await pagesOf(plain.dir), await pagesOf(declared.dir)];
    assert.deepEqual(now[OTHER], before[OTHER]);
    assert.notEqual(now[PAGE].html, before[PAGE].html);
    assert.deepEqual(Object.keys(now[PAGE]), Object.keys(before[PAGE]), "no new field in pages.js");
    assert.deepEqual(declared.summary.enrolledSummary[1], plain.summary.enrolledSummary[1]);
  });

  test("a page's own forms stay, in both formats", async () => {
    const search = '<form action="/search" method="get" aria-label="Search the site"><label>Words <input name="q" required></label><button>Search</button></form>';
    const site = writeSite({ "products/index.html": framerPage("Products", PROSE + search) });
    const router = await createOutputRouter((await build({ staticDir: site, actions: ACTIONS, markdown: true })).dir);
    const endpoints = [`${ORIGIN}/search`, ORIGIN + ENDPOINT];
    const { actions } = extractActions((await ask(router, PAGE)).text, { url: PAGE_URL });
    assert.deepEqual(actions.map(({ endpoint }) => endpoint).sort(), [...endpoints].sort());
    const markdown = await ask(router, PAGE, { accept: ACCEPT.markdown });
    assert.equal(markdown.headers["content-type"], "text/markdown; charset=utf-8");
    assert.deepEqual(parseMarkdownActions(markdown.text).map(({ endpoint }) => endpoint).sort(), [...endpoints].sort());
  });

  test("a page that already has one of its two actions gets the other", async () => {
    const shipping = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
    const actions = [ACTION, shipping];
    const site = writeSite({ "products/index.html": framerPage("Products", PROSE + NATIVE_FORM) });
    const router = await createOutputRouter((await build({ staticDir: site, actions, markdown: true })).dir);
    // The new lookup comes first. The existing form stays with the page.
    assertHtmlAction((await ask(router, PAGE)).text, [shipping, ACTION]);
    assertActions(parseMarkdownActions((await ask(router, PAGE, { accept: ACCEPT.markdown })).text), [shipping, ACTION]);
  });

  test("a form of the page's own that uses the endpoint in another way is refused", async () => {
    const other = `<form action="${ENDPOINT}" method="get"><label>Words <input name="q"></label><button>Search</button></form>`;
    const site = writeSite({ "products/index.html": framerPage("Products", PROSE + other) });
    await refuses({ staticDir: site, actions: ACTIONS }, /the compact page for \/products\/ does not carry its action as configured/, "another contract");
  });

  test("a page that already has the same form keeps the one it has", async () => {
    const site = writeSite({ "products/index.html": framerPage("Products", PROSE + NATIVE_FORM) });
    const router = await createOutputRouter((await build({ staticDir: site, actions: ACTIONS, markdown: true })).dir);
    assertHtmlAction((await ask(router, PAGE)).text);
    assertActions(parseMarkdownActions((await ask(router, PAGE, { accept: ACCEPT.markdown })).text));
  });
});

describe("vercel prebuilt actions: a page whose own styles may hide its form", () => {
  const SHIPPING = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
  const SHIPPING_FORM = NATIVE_FORM.replaceAll(ENDPOINT, SHIPPING.endpoint).replaceAll("Check availability", SHIPPING.title);
  const withClass = (form, name) => form.replace("<form ", `<form class="${name}" `);
  const DESK_FORM = withClass(NATIVE_FORM, "desk-form");
  const NARROW = "@media (max-width: 600px)";
  const pageWith = (css, ...forms) => framerPage("Products", PROSE + forms.join(""), `<style>${css}</style>`);
  const optimizePage = (html, options) => optimizeEnrolledHtml(Buffer.from(html), PAGE, "products/index.html", { siteOrigin: ORIGIN, actions: ACTIONS, ...options });
  const UNCLEAR = /^Error: marque: the compact page for \/products\/ does not carry its action as configured \(form_visibility_unclear\)$/;

  /** One page, by itself and as a build over an earlier one, must be refused for either format. */
  async function refusesPage(html, actions, label) {
    const { dir } = await build();
    const previous = digest(dir);
    const site = writeSite({ "products/index.html": html });
    const original = digest(site);
    for (const markdown of [false, true]) {
      await assert.rejects(optimizePage(html, { actions, markdown }), UNCLEAR, label);
      await refuses({ staticDir: site, actions, markdown }, UNCLEAR, label);
      await assert.rejects(build({ staticDir: site, actions, markdown }, dir), UNCLEAR, label);
    }
    assert.deepEqual([digest(dir), digest(site)], [previous, original], label);
    assert.equal((await ask(await createOutputRouter(dir), PAGE, { ua: BROWSER_UA })).text, PRODUCTS, label);
  }

  /** The build must succeed with every action in both formats, of which core added `added` and left the rest to the page's own forms. */
  async function delivers(html, actions, { added, htmlForms = actions.length }) {
    const { dir, summary } = await build({ staticDir: writeSite({ "products/index.html": html }), actions, markdown: true });
    const [page] = summary.enrolledSummary;
    assert.equal(typeof page.markdownBytes, "number", page.markdownSkippedReason);
    const router = await createOutputRouter(dir);
    const found = extractActions((await ask(router, PAGE)).text, { url: PAGE_URL }).actions;
    assert.equal(found.length, htmlForms);
    for (const action of expectedActions(actions)) assert.ok(found.some((form) => compareActionContracts(action, form) === null), action.endpoint);
    const entries = parseMarkdownActions((await ask(router, PAGE, { accept: ACCEPT.markdown })).text);
    assert.equal(entries.length, actions.length);
    for (const action of expectedActions(actions)) assert.ok(entries.some((entry) => compareActionContracts(action, entry) === null), action.endpoint);

    let snapshot;
    const probe = new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
    await optimize(new Request(PAGE_URL, { headers: { "user-agent": READER_UA } }), probe, [PAGE], { actions, url: PAGE_URL, onActions: (value) => { snapshot = value; } });
    assert.deepEqual([snapshot.applied, snapshot.skippedDuplicate], [added, actions.length - added], "fixture sanity: which actions core added");
  }

  test("a matching form that is hidden only sometimes, or that core cannot judge, is refused", async () => {
    const styles = {
      "a media query": `${NARROW} { .desk-form { display: none; } }`,
      "a media query for every form": `${NARROW} { form { display: none; } }`,
      "a descendant selector": ".wrap .desk-form { display: none; }",
      "one of its controls": `${NARROW} { .desk-form select { display: none; } }`,
    };
    for (const [label, css] of Object.entries(styles)) {
      const html = pageWith(css, DESK_FORM);
      const { actions, rejected } = extractActions(html, { url: PAGE_URL });
      assert.deepEqual([actions.length, rejected.map(({ reason }) => reason)], [0, ["form_visibility_unclear"]], `fixture sanity: ${label}`);
      await refusesPage(html, ACTIONS, label);
    }
  });

  test("so it is beside an action that was added", async () => {
    for (const selector of [".desk-form", "form"]) {
      const html = pageWith(`${NARROW} { ${selector} { display: none } }`, DESK_FORM);
      for (const actions of [[SHIPPING, ACTION], [ACTION, SHIPPING]]) await refusesPage(html, actions, selector);
    }
  });

  test("a form that is always shown counts, beside an action that was added", async () => {
    await delivers(pageWith(`${NARROW} { .menu { display: none } }`, NATIVE_FORM), [ACTION, SHIPPING], { added: 1 });
    await delivers(pageWith("", NATIVE_FORM, SHIPPING_FORM), [ACTION, SHIPPING], { added: 0 });
  });

  test("old styles never count against an action that was added", async () => {
    await delivers(pageWith(`${NARROW} { form { display: none; } }`), ACTIONS, { added: 1 });
    await delivers(pageWith("form { display: none; }"), [ACTION, SHIPPING], { added: 2 });
    // The page's hidden form is in its compact HTML too, which has no styles.
    await delivers(pageWith(".old { display: none }", withClass(NATIVE_FORM, "old")), ACTIONS, { added: 1, htmlForms: 2 });
  });
});

describe("vercel prebuilt actions: sizes, bundle and events", () => {
  test("every reported size is that of the bytes served", async () => {
    const { dir, summary } = await build({ actions: ACTIONS, markdown: true, analytics: true, metrics: true });
    const router = await createOutputRouter(dir);
    const [html, markdown] = [(await ask(router, PAGE)).text, (await ask(router, PAGE, { accept: ACCEPT.markdown })).text].map((text) => Buffer.from(text));
    const [page] = summary.enrolledSummary;
    assert.deepEqual([page.rawBytes, page.compactBytes, page.markdownBytes], [Buffer.byteLength(PRODUCTS), html.length, markdown.length]);
    assert.ok(page.compactBytes < page.rawBytes);
    const compressed = { raw: estimateCompressedBytes(Buffer.from(PRODUCTS)), html: estimateCompressedBytes(html), markdown: estimateCompressedBytes(markdown) };
    assert.deepEqual(page.compressed, compressed);
    const entry = (await pagesOf(dir))[PAGE];
    assert.deepEqual([entry.bytesBefore, entry.bytesAfter, entry.markdownBytesAfter, entry.compressed], [page.rawBytes, html.length, markdown.length, compressed]);

    const files = bundleOf(dir);
    assert.equal(summary.funcBytes, [...files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0));
    assert.ok(summary.funcGzipBytes > (await build({ markdown: true, analytics: true, metrics: true })).summary.funcGzipBytes);
    for (const name of ["core/actions.js", "core/markdown.js", "core/index.js"]) assert.equal(files.has(name), false, name);
    assertPortableBundle(files, { markdown: true, analytics: true, metrics: true });
  });

  test("events have the fields they always had, and say nothing about the action", async () => {
    const eventsOf = async (options) => {
      const router = await createOutputRouter((await build({ markdown: true, analytics: true, metrics: true, ...options })).dir);
      const events = [];
      for (const accept of Object.values(ACCEPT)) events.push(...(await ask(router, PAGE, { accept })).lines);
      return events;
    };
    const [plain, declared] = [await eventsOf({}), await eventsOf({ actions: ACTIONS })];
    assert.equal(declared.length, 2);
    declared.forEach((line, i) => {
      assert.ok(parseEventLine(line));
      assert.deepEqual(Object.keys(JSON.parse(line)), Object.keys(JSON.parse(plain[i])));
      assert.doesNotMatch(line, /api\/availability|Check availability|quantity/);
    });
  });
});

describe("vercel prebuilt actions: a page that cannot carry its action", () => {
  for (const [label, html] of Object.entries(UNDELIVERABLE)) {
    test(`${label}: the build fails, says why, and keeps the previous output`, async () => {
      const { dir } = await build();
      const previous = digest(dir);
      const site = writeSite({ "products/index.html": html });
      for (const markdown of [false, true]) {
        await assert.rejects(build({ staticDir: site, actions: ACTIONS, markdown }, dir), /^Error: marque: .*\/products\/ .*its action.* \([a-z_, ]+\)/, label);
        assert.deepEqual(digest(dir), previous);
      }
    });
  }

  test("Markdown that would not be smaller is left out, with the reason, and the HTML still has the action", async () => {
    const site = writeSite({ "products/index.html": HTML_ONLY_PAGE });
    const options = { staticDir: site, markdown: true, markdownByAccept: true };
    assert.equal(typeof (await build(options)).summary.enrolledSummary[0].markdownBytes, "number", "fixture sanity: Markdown without the action");
    const { dir, summary } = await build({ ...options, actions: HTML_ONLY_ACTIONS });
    const [page, other] = summary.enrolledSummary;
    assert.deepEqual([page.markdownBytes, page.markdownSkippedReason], [null, "not_smaller"]);
    assert.equal("markdownSkippedReason" in other, false);
    assert.equal("markdown" in (await pagesOf(dir))[PAGE], false);

    const router = await createOutputRouter(dir);
    const reader = await ask(router, PAGE, { accept: ACCEPT.markdown });
    assert.match(reader.headers["content-type"], /^text\/html/);
    assertHtmlAction(reader.text, HTML_ONLY_ACTIONS);
    const unknown = await ask(router, PAGE, { ua: "CustomAgent/1.0", accept: "text/markdown" });
    assert.deepEqual([unknown.text, unknown.calls], [HTML_ONLY_PAGE, 1], "a client that is no known reader gets the original");
  });
});

describe("optimizeEnrolledHtml: actions", () => {
  const bytes = Buffer.from(PRODUCTS);
  const optimizeWith = (convert, options) => optimizeEnrolledHtml(bytes, PAGE, "products/index.html", { markdown: true, siteOrigin: ORIGIN, actions: ACTIONS, htmlToMarkdown: convert, ...options });

  test("takes a config or prepared actions, and needs the origin only for the action's own page", async () => {
    const expected = await optimizeWith();
    assert.deepEqual(await optimizeWith(undefined, { actions: prepareActions(ACTIONS) }), expected);
    assert.equal(compilePage(() => expected.page).state, "ready");
    await assert.rejects(optimizeWith(undefined, { siteOrigin: null }), /actions need siteOrigin/);
    const about = (options) => optimizeEnrolledHtml(Buffer.from(ABOUT), OTHER, "about/index.html", { markdown: true, ...options });
    assert.deepEqual(await about({ actions: ACTIONS }), await about());
    await assert.rejects(optimizeWith(undefined, { actions: null }), TypeError);
  });

  test("a converter of one's own gets what core's needs, and its Markdown is kept when the action is there", async () => {
    let received;
    const { page } = await optimizeWith((html, options) => { received = options; return htmlToMarkdown(html, options); });
    assert.deepEqual([received.url, received.path, received.originalHtml], [PAGE_URL, PAGE, PRODUCTS]);
    assert.deepEqual(received.actions.paths, [PAGE]);
    assert.equal(page.markdown, (await optimizeWith()).page.markdown);
    assertActions(parseMarkdownActions(page.markdown));
  });

  test("a page without an action gives it only what it always had", async () => {
    let received;
    await optimizeEnrolledHtml(Buffer.from(ABOUT), OTHER, "about/index.html", { markdown: true, siteOrigin: ORIGIN, actions: ACTIONS, htmlToMarkdown: (_, options) => { received = options; return null; } });
    assert.deepEqual(received, { url: ORIGIN + OTHER, originalHtml: ABOUT });
  });

  test("Markdown that fails, or that drops or changes the action, is left out and the HTML kept", async () => {
    const good = (await optimizeWith()).page;
    const broken = {
      "it throws": [() => { throw new Error("no"); }, "conversion_error"],
      "it gives nothing": [() => null, "conversion_error"],
      "it gives an empty page": [() => " \n", "conversion_error"],
      "it drops the action": [() => good.markdown.slice(0, good.markdown.indexOf("## Actions")), "action_missing"],
      "it changes the endpoint": [() => good.markdown.replaceAll(ENDPOINT, "/api/other"), /./],
      "it renames a field": [() => good.markdown.replaceAll("quantity", "amount"), /./],
      "it is too large": [() => good.markdown.replace("<!-- Start of actions -->", `${"More words. ".repeat(1000)}\n\n<!-- Start of actions -->`), "not_smaller"],
    };
    for (const [label, [convert, reason]] of Object.entries(broken)) {
      const { page, summary } = await optimizeWith(convert);
      assert.deepEqual([page.html, "markdown" in page, "markdownBytesAfter" in page, summary.markdownBytes], [good.html, false, false, null], label);
      if (typeof reason === "string") assert.equal(summary.markdownSkippedReason, reason, label);
      else assert.match(summary.markdownSkippedReason, reason, label);
    }
  });
});

describe("vercel prebuilt actions: command line", () => {
  const args = (dir) => ["--static-dir", staticDir, "--out-dir", dir, "--paths", `${PAGE},${OTHER}`, "--trailing-slash"];
  const good = writeFile("lookups.json", JSON.stringify(ACTIONS));

  test("--actions builds what the option does, and the report says so", async () => {
    const dir = freshDir("cli");
    const { result, lines } = await (async () => {
      const captured = [];
      const { log } = console;
      console.log = (line) => captured.push(line);
      try {
        return { result: await runMain(...args(dir), "--site-origin", ORIGIN, "--markdown", "--actions", good), lines: captured.join("\n") };
      } finally {
        console.log = log;
      }
    })();
    assert.deepEqual([result.code, result.stderr], [0, ""]);
    assert.ok(lines.includes(`action        ${PAGE}  GET ${ORIGIN}${ENDPOINT}, not checked by this build`), lines);
    assert.deepEqual(digest(dir), digest((await build({ actions: ACTIONS, markdown: true })).dir));
  });

  test("an empty name is a bad argument, and a file that cannot be used is refused, with --off too", async () => {
    const unreadable = /^marque: --actions is not a readable JSON file$/;
    const files = [
      [path.join(work, "missing.json"), unreadable], [writeFile("a.json", "[{"), unreadable], [writeFile("b.json", ""), unreadable],
      [writeFile("c.json", Buffer.from([0x5b, 0x22, 0xff, 0x22, 0x5d])), unreadable],
      [writeFile("d.json", "null"), /action/i], [writeFile("e.json", "{}"), /action/i], [writeFile("f.json", "[{}]"), /action/i],
    ];
    for (const extra of [[], ["--off"]]) {
      const dir = freshDir("cli-refused");
      const empty = await runMain(...args(dir), "--site-origin", ORIGIN, "--actions", "", ...extra);
      assert.equal(empty.code, 2);
      assert.match(empty.stderr, /^marque: --actions needs a file\nusage: /);
      for (const [file, pattern] of files) {
        const { code, stderr } = await runMain(...args(dir), "--site-origin", ORIGIN, "--actions", file, ...extra);
        assert.equal(code, 1, file);
        assert.match(stderr, pattern);
      }
      assert.throws(() => readdirSync(dir), { code: "ENOENT" });
    }
    const off = await runMain(...args(freshDir("cli-off")), "--off", "--quiet", "--actions", good);
    assert.deepEqual([off.code, off.stderr], [0, ""]);
  });

  test("it needs --site-origin, and --help names it", async () => {
    const { code, stderr } = await runMain(...args(freshDir("cli-origin")), "--actions", good);
    assert.equal(code, 1);
    assert.match(stderr, /--site-origin/);
    assert.match((await runMain("--help")).stdout, /^ {2}--actions <file> /m);
  });
});

describe("vercel prebuilt actions: exposures", () => {
  const IDS = Object.freeze({ [ENDPOINT]: "check_stock" });
  const COUNTED = Object.freeze({ actions: ACTIONS, actionIds: IDS, analytics: true, markdown: true, markdownByAccept: true });
  const CURL = { ua: "curl/8", accept: "text/markdown" };
  const parse = ({ lines }) => lines.map((line) => JSON.parse(line));
  const isAction = (event) => event.schema === "marque.action.v1";
  const exposuresOf = (answer) => parse(answer).filter(isAction).map(({ ts, ...event }) => event);
  const exposure = (overrides = {}) => ({
    schema: "marque.action.v1", environment: "production", adapter: "vercel", page: PAGE, action: "check_stock",
    stage: "exposure", reader: "Claude-User", format: "html", outcome: null, ...overrides,
  });
  const withoutDir = ({ outputDir, ...summary }) => summary;

  test("one exposure follows the response event, in the format served, and the page is the same bytes", async () => {
    for (const options of [{}, { observeAgents: true }, { metrics: true }, { profile: true }]) {
      const [counted, plain] = await Promise.all([build({ ...COUNTED, ...options }), build({ ...COUNTED, ...options, actionIds: undefined })]);
      assert.deepEqual(counted.summary.actionIds, IDS);
      const [router, baseline] = [await createOutputRouter(counted.dir), await createOutputRouter(plain.dir)];
      for (const [about, format, reader] of [[{}, "html", "Claude-User"], [{ accept: ACCEPT.markdown }, "markdown", "Claude-User"], [CURL, "markdown", null]]) {
        const [answer, expected] = [await ask(router, PAGE, about), await ask(baseline, PAGE, about)];
        assert.equal(answer.text, expected.text);
        assert.deepEqual(exposuresOf(answer), [exposure({ format, reader })]);
        const events = parse(answer);
        for (const event of events) assert.deepEqual(validateAnalyticsEvent(event), { ok: true });
        // A client that only its Accept names has no other event until agents are observed.
        assert.deepEqual(events.map(isAction), reader === null && !options.observeAgents ? [true] : [false, true]);
        if (events.length === 2) assert.equal(events[0].ts, events[1].ts);
        assert.equal(expected.lines.length, events.length - 1);
        assert.ok(!answer.lines.join("").includes(ENDPOINT));
      }
      for (const [pathname, about] of [[OTHER, {}], [PAGE, { ua: BROWSER_UA }], [`${PAGE}?a=1`, {}], [PAGE, { cookie: "a=b" }], [PAGE, { "if-none-match": '"x"' }], [PAGE, { "x-marque-bypass": "1" }]]) {
        assert.deepEqual(exposuresOf(await ask(router, pathname, about)), [], `${pathname} ${JSON.stringify(about)}`);
      }
    }
  });

  test("without anything to count, the output and the summary are those of no option at all", async () => {
    const other = { "/api/other": "other" };
    for (const [options, idsList] of [
      [{ actions: ACTIONS, markdown: true, analytics: true, metrics: true }, [undefined, null, {}, new Map(), other]],
      [{ actions: ACTIONS, markdown: true }, [IDS]], // analytics is off
      [{ analytics: true }, [IDS]], // no actions
      [{ actions: ACTIONS, analytics: true, enabled: false }, [IDS]],
    ]) {
      const baseline = await build(options);
      assert.equal("actionIds" in baseline.summary, false);
      for (const actionIds of idsList) {
        const { dir, summary } = await build({ ...options, actionIds });
        assert.deepEqual(digest(dir), digest(baseline.dir));
        assert.deepEqual(withoutDir(summary), withoutDir(baseline.summary));
      }
      for (const [name, text] of baseline.summary.enabled ? bundleOf(baseline.dir) : []) {
        if (["index.js", "pages.js"].includes(name)) assert.doesNotMatch(text, /ACTION_IDS|DELIVERED_ACTIONS|ExposureRecorder/);
      }
    }
  });

  test("only index.js and pages.js differ, and an endpoint or alias that counts nothing is not written", async () => {
    const [counted, plain] = await Promise.all([build({ ...COUNTED, actionIds: new Map([...Object.entries(IDS), ["/api/unused", "unused_alias"]]) }), build({ ...COUNTED, actionIds: undefined })]);
    const [bundle, baseline] = [bundleOf(counted.dir), bundleOf(plain.dir)];
    assert.deepEqual([...bundle.keys()], [...baseline.keys()]);
    assert.deepEqual([...bundle].filter(([name, text]) => baseline.get(name) !== text).map(([name]) => name), ["index.js", "pages.js"]);
    assert.ok(![...bundle.values()].join("").includes("unused_alias"));
    assert.ok(bundle.get("pages.js").startsWith(baseline.get("pages.js")));
    assertPortableBundle(bundle, { analytics: true, markdown: true, markdownByAccept: true });
    assert.deepEqual(counted.summary.actionIds, IDS);
    const { ACTION_IDS, DELIVERED_ACTIONS } = await import(pathToFileURL(path.join(functionDir(counted.dir), "pages.js")).href);
    assert.deepEqual([ACTION_IDS, DELIVERED_ACTIONS], [IDS, { [PAGE]: [ENDPOINT] }]);
  });

  test("an action that the page's own form already is counts nothing, and one beside it does", async () => {
    const shipping = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
    const dir = writeSite({ "products/index.html": framerPage("Products", PROSE + NATIVE_FORM) });
    const actionIds = { ...IDS, "/api/shipping": "check-shipping" };
    const alone = await build({ ...COUNTED, staticDir: dir, actionIds });
    assert.equal("actionIds" in alone.summary, false);
    const { dir: out, summary } = await build({ ...COUNTED, staticDir: dir, actions: [ACTION, shipping], actionIds });
    assert.deepEqual(summary.actionIds, { "/api/shipping": "check-shipping" });
    const router = await createOutputRouter(out);
    for (const accept of Object.values(ACCEPT)) {
      assert.deepEqual(exposuresOf(await ask(router, PAGE, { accept })).map((event) => event.action), ["check-shipping"]);
    }
  });

  test("the HTTP sink gets the event too, on waitUntil, and a failing one changes nothing", async () => {
    const { dir } = await build({ ...COUNTED, analytics: false, analyticsHttp: true, analyticsEnv: "test" });
    const { default: middleware } = await import(pathToFileURL(path.join(functionDir(dir), "index.js")).href);
    const { fetch } = globalThis;
    const { MARQUE_ANALYTICS_URL: url, MARQUE_ANALYTICS_TOKEN: token } = process.env;
    const { error } = console;
    Object.assign(process.env, { MARQUE_ANALYTICS_URL: "https://collector.example/events", MARQUE_ANALYTICS_TOKEN: "t0ken" });
    console.error = () => {};
    try {
      const bodies = [];
      const texts = [];
      for (const answer of [async () => new Response(null, { status: 204 }), async () => { throw new Error("down"); }]) {
        bodies.length = 0;
        globalThis.fetch = async (target, init) => { bodies.push(JSON.parse(await new Response(init.body).text())); return answer(); };
        const waited = [];
        const response = await middleware(new Request(PAGE_URL, { headers: { "user-agent": READER_UA, accept: ACCEPT.html } }), { waitUntil: (promise) => { waited.push(promise); } });
        texts.push(await response.text());
        assert.equal(waited.length, 2);
        await Promise.all(waited);
        const events = bodies.flat(); // a failed delivery is tried again
        assert.deepEqual(new Set(events.map((event) => event.schema)), new Set(["marque.response.v1", "marque.action.v1"]));
        assert.deepEqual(new Set(events.filter(isAction).map(({ action, environment }) => `${action} ${environment}`)), new Set(["check_stock test"]));
      }
      assert.equal(texts[0], texts[1]);
    } finally {
      globalThis.fetch = fetch;
      console.error = error;
      for (const [name, value] of Object.entries({ MARQUE_ANALYTICS_URL: url, MARQUE_ANALYTICS_TOKEN: token })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("invalid aliases are refused before anything is written, without repeating them", async () => {
    const CANARY = "s3cret";
    const invalid = {
      "a string": JSON.stringify(IDS), "an array": [IDS], "a number": 1, "a full URL": { [`https://${CANARY}.example/api`]: "a" }, "a query": { [`/api/x?${CANARY}`]: "a" },
      "a relative path": { [CANARY]: "a" }, "upper case": { [ENDPOINT]: `S${CANARY}` }, "an empty alias": { [ENDPOINT]: "" }, "a long alias": { [ENDPOINT]: "a".repeat(65) },
      "a URL as alias": { [ENDPOINT]: `https://${CANARY}.example` }, "null as alias": { [ENDPOINT]: null }, "one bad entry": { ...IDS, "/api/x": "Not Safe" },
    };
    for (const [label, actionIds] of Object.entries(invalid)) {
      for (const options of [{}, { enabled: false }, { analytics: false }, { actions: undefined }]) {
        await refuses({ ...COUNTED, ...options, actionIds }, (error) => error instanceof TypeError && /actionIds/.test(error.message) && !error.message.includes(CANARY), label);
      }
    }
  });

  describe("command line", () => {
    const file = writeFile("lookups.json", JSON.stringify(ACTIONS));
    const args = (...more) => ["--static-dir", staticDir, "--paths", `${PAGE},${OTHER}`, "--trailing-slash", "--site-origin", ORIGIN, "--actions", file, ...more];
    /** main(), with what the build itself prints. */
    async function run(...more) {
      const printed = [];
      const { log } = console;
      console.log = (line) => printed.push(line);
      try {
        return { ...await runMain(...args(...more)), printed: printed.join("\n") };
      } finally {
        console.log = log;
      }
    }

    test("--action-ids takes a JSON object or a file, does what the option does, and the report says so", async () => {
      const expected = digest((await build({ actions: ACTIONS, analytics: true, actionIds: IDS })).dir);
      for (const value of [JSON.stringify(IDS), ` ${JSON.stringify(IDS)}\n`, writeFile("ids.json", JSON.stringify(IDS))]) {
        const dir = freshDir("cli");
        const { code, stderr, printed } = await run("--out-dir", dir, "--analytics-json", "--action-ids", value);
        assert.deepEqual([code, stderr], [0, ""]);
        assert.match(printed, /^ {2}counted {7}\/api\/availability as check_stock, once for each page served with it, in analytics events only$/m);
        assert.doesNotMatch(printed, /not counted/);
        assert.deepEqual(digest(dir), expected);
      }
    });

    test("the report says when an alias counts nothing, and why", async () => {
      const off = await run("--out-dir", freshDir("cli"), "--action-ids", JSON.stringify(IDS));
      assert.match(off.printed, /^ {2}not counted {3}\/api\/availability: analytics is off/m);
      const unused = await run("--out-dir", freshDir("cli"), "--analytics-json", "--action-ids", JSON.stringify({ ...IDS, "/api/typo": "typo" }));
      assert.equal(unused.code, 0);
      assert.match(unused.printed, /^ {2}not counted {3}\/api\/typo: no enrolled page was given an action with this endpoint$/m);
      assert.doesNotMatch((await run("--out-dir", freshDir("cli"), "--analytics-json")).printed, /counted/);
    });

    test("an empty value is a bad argument, and one that cannot be used is refused, with --off too", async () => {
      const unreadable = /^marque: --action-ids is neither a JSON object nor a readable JSON file$/;
      for (const extra of [[], ["--off"]]) {
        const dir = freshDir("cli-refused");
        for (const value of ["", "  "]) {
          const { code, stderr } = await run("--out-dir", dir, "--action-ids", value, ...extra);
          assert.equal(code, 2);
          assert.match(stderr, /^marque: --action-ids needs a file or a JSON object\nusage: /);
        }
        for (const [value, pattern] of [
          ["{", unreadable], [path.join(work, "missing.json"), unreadable], [writeFile("bad.json", "{"), unreadable], [writeFile("list.json", "[]"), /actionIds must be an object/],
          [writeFile("null.json", "null"), /^marque: actionIds must be an object/],
          ['{"/api/x":"Not Safe"}', /actionIds alias/], ['{"https://x.example/":"a"}', /actionIds key/],
        ]) {
          const { code, stderr } = await run("--out-dir", dir, "--action-ids", value, ...extra);
          assert.equal(code, 1, value);
          assert.match(stderr, pattern);
        }
        assert.throws(() => readdirSync(dir), { code: "ENOENT" });
      }
      assert.match((await runMain("--help")).stdout, /^ {2}--action-ids <file\|json> /m);
    });
  });
});

describe("createPrebuiltMiddleware: exposures", () => {
  const pages = { [PAGE]: { html: "<p>€</p>", bytesBefore: 100, bytesAfter: 10 } };
  const OPTIONS = { paths: [PAGE], pages, createCollector: createAnalyticsCollector, createExposureRecorder: createActionExposureRecorder, deliveredActions: { [PAGE]: [ENDPOINT] } };
  const request = (headers = {}) => new Request(PAGE_URL, { headers: { "user-agent": READER_UA, ...headers } });
  const actionsIn = (events) => events.flatMap((event) => (event.schema === "marque.action.v1" ? [event.action] : []));

  test("analytics for one request gets that request's exposures", async () => {
    const seen = [];
    const middleware = createPrebuiltMiddleware({
      ...OPTIONS, actionIds: { [ENDPOINT]: "check_stock" },
      analyticsForRequest: ({ headers }) => ({ sink: (event) => { seen.push([headers.get("x-request"), event.schema]); } }),
    });
    await Promise.all(["a", "b"].map((id) => middleware(request({ "x-request": id }))));
    assert.deepEqual(seen.sort(), ["a", "b"].flatMap((id) => [[id, "marque.action.v1"], [id, "marque.response.v1"]]));
  });

  test("its own aliases replace those of analytics, custom internal requests do not count, and bad options cost only the events", async () => {
    const run = async (options, headers) => {
      const events = [];
      const { analytics, ...rest } = options;
      const response = await createPrebuiltMiddleware({ ...OPTIONS, ...rest, analytics: { onEvent: (event) => { events.push(event); }, ...analytics } })(request(headers));
      assert.equal(await response.text(), "<p>€</p>");
      return actionsIn(events);
    };
    const nested = { actionIds: { [ENDPOINT]: "nested" } };
    assert.deepEqual(await run({ analytics: nested }), ["nested"]);
    assert.deepEqual(await run({ analytics: nested, actionIds: { [ENDPOINT]: "own" } }), ["own"]);
    assert.deepEqual(await run({ analytics: nested, actionIds: {} }), []);
    assert.deepEqual(await run({ analytics: { ...nested, internalHeaders: ["x-own"] } }, { "x-own": "1" }), []);
    for (const broken of [
      { deliveredActions: undefined }, { deliveredActions: null }, { deliveredActions: { [PAGE]: "x" } }, { deliveredActions: { [PAGE]: [null, 1] } },
      { createExposureRecorder: undefined }, { createExposureRecorder: () => { throw new Error("x"); } }, { createExposureRecorder: () => ({}) }, { actionIds: "x" },
    ]) assert.deepEqual(await run({ analytics: nested, ...broken }), []);
  });
});
