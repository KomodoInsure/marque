// The `actions` option of overlayBuildOutput(), its command line and buildNativeStaticOutput(). Everything runs offline on
// synthetic folders under the system's temporary directory; built folders are served through createOutputRouter.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compareActionContracts, extractActions, parseMarkdownActions, toDeclaredActionContracts } from "../../core/actions.mjs";
import { prepareActions } from "../../core/index.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { buildNativeStaticOutput, main, overlayBuildOutput } from "./overlay.mjs";
import { assertPortableBundle, estimateCompressedBytes } from "./prebuilt-bundle.mjs";
import { DEFAULT_MIDDLEWARE_PATH } from "./prebuilt-runtime.mjs";
import { createOutputRouter } from "./prebuilt.mjs";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const READER_UA = USER_AGENTS.readers["Claude-User"];
const BROWSER_UA = USER_AGENTS.browsers.Chrome;
const ORIGIN = "https://shop.example";
const PAGE = "/products";
const OTHER = "/about";
const ENDPOINT = "/api/availability";
const ACTION = {
  path: PAGE,
  title: "Check availability",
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

/** What Framer publishes, in small. */
const framerPage = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><!-- Built with Framer -->
<title>${title}</title><meta name="generator" content="Framer 0a1b2c3"><meta name="description" content="${title} for home and office.">
<style data-framer-css-ssr-minified>${Array.from({ length: 60 }, (_, i) => `.framer-${i}x9k2{--token-${i}:rgb(${i},0,0);display:flex;gap:${i}px}`).join("")}</style>
</head><body><div id="main" data-framer-hydrate-v2="{}"><div class="framer-1x9k2" data-framer-name="Desktop"><main class="framer-2x9k2">
<div class="framer-3x9k2" data-framer-component-type="RichTextContainer"><h1 class="framer-text" style="--font-selector:SW50ZXI=">${title}</h1></div>
${body}</main></div></div><script type="module" src="/sites/script_main.mjs"></script></body></html>
`;
const FEATURES = ["Oak desk from $420 with free delivery", "Office chair with a 12 year guarantee", "Standing desk in three heights", "Spare parts for every model", "Returns within 60 days"];
const PRODUCTS = framerPage("Products", `<ul class="framer-5x9k2 framer-list">${FEATURES.map((text) => `<li class="framer-6x9k2 framer-list-item" data-preset-tag="p"><span class="framer-text framer-styles-preset-1abc">${text}</span></li>`).join("")}</ul>`);
const ABOUT = framerPage("About us", '<p class="framer-text">We make desks and chairs that last.</p>');
const plainPage = (head) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Products</title>${head}</head><body><h1>Products</h1><p>Every desk and chair ships from the nearest store.</p></body></html>`;
/** Marque saves a few bytes here, far fewer than any form needs. */
const SMALL_PAGE = plainPage("<!-- build 41 -->");
/** Escaping a punctuation-heavy description makes the Markdown larger than the HTML with the same action. */
const HTML_ONLY_PAGE = plainPage(`<script>${"window.state = 1;".repeat(300)}</script>`);
const HTML_ONLY_ACTIONS = [{ ...ACTION, description: "[]".repeat(150), fields: [{ name: "count", label: "Count", type: "number", required: true }], endpoint: "/api/lookup" }];

const SELECTS = '<label>Product <select name="sku" required><option value="desk">Desk</option><option value="chair">Chair</option></select></label><label>Store <select name="store" required><option value="north">North</option><option value="south">South</option></select></label>';
/** The same lookup as a person would write it on the page, for either action below. */
const nativeForm = ({ endpoint, title }, name = "desk-form") => `<form class="${name}" action="${endpoint}" method="get" aria-label="${title}">${SELECTS}
<label>Quantity <input type="number" name="quantity" required min="1" max="1000" step="1" value="2"></label>
<label><input type="checkbox" name="pickup" value="true"> In-store pickup only</label><button type="submit">${title}</button></form>`;
const SHIPPING = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
const styledPage = (css, ...forms) => PRODUCTS.replace("</head>", () => `<style>${css}</style></head>`).replace("</main>", () => `${forms.join("")}</main>`);
const NARROW = "@media (max-width: 600px)";
/** Pages whose own form for the lookup core cannot call visible, and the actions they are built with. */
const UNCLEAR_PAGES = {
  "the only action": [styledPage(`${NARROW} { .desk-form { display: none; } }`, nativeForm(ACTION)), ACTIONS],
  "beside one that is added": [styledPage(`${NARROW} { .desk-form { display: none; } }`, nativeForm(ACTION)), [SHIPPING, ACTION]],
  "beside one that is added, with a rule for every form": [styledPage(`${NARROW} { form { display: none } }`, nativeForm(ACTION)), [SHIPPING, ACTION]],
};
const UNCLEAR = /^Error: marque: the compact page for \/products does not carry its action as configured \(form_visibility_unclear\)$/;
/** Pages that carry their actions whatever their styles say, and how many usable forms their compact HTML has. */
const CLEAR_PAGES = {
  "one shown form and one added action": [styledPage(`${NARROW} { .menu { display: none } }`, nativeForm(ACTION)), [ACTION, SHIPPING], 2],
  "an added action under an old rule for every form": [styledPage(`${NARROW} { form { display: none; } }`), ACTIONS, 1],
  "an added action beside a hidden form": [styledPage(".old { display: none }", nativeForm(ACTION, "old")), ACTIONS, 2],
};

// ---------------------------------------------------------------- helpers

const work = mkdtempSync(path.join(tmpdir(), "marque-overlay-lookups-")); // no "action" in it: tests look for that in messages
after(() => rmSync(work, { recursive: true, force: true }));
let counter = 0;
const freshDir = (label) => path.join(work, `${label}-${++counter}`);

function writeTree(root, files) {
  for (const [rel, data] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), data);
  }
  return root;
}

const FILESYSTEM = { handle: "filesystem" };
const ROUTES = [
  { src: "^/(.*)\\.html$", headers: { Location: "/$1" }, status: 308 },
  { src: "^/catalog$", headers: { Location: "/products" }, status: 301 },
  { src: "^(?:/(.*))$", headers: { "X-Content-Type-Options": "nosniff" }, continue: true },
];
const OVERRIDES = { "products.html": { path: "products" }, "about.html": { path: "about" } };

/** A finished `vercel build`, with a function that answers the lookup unless `files` says otherwise. */
function writeOutput({ routes = ROUTES, files = {}, omit = [] } = {}) {
  const dir = freshDir("site");
  const all = {
    "static/products.html": PRODUCTS, "static/about.html": ABOUT, "static/site.css": "body{margin:0}\n",
    "functions/api/availability.func/.vc-config.json": '{"runtime":"nodejs22.x","handler":"index.js","launcherType":"Nodejs"}',
    ...files, "config.json": JSON.stringify({ version: 3, routes: [...routes, FILESYSTEM], overrides: OVERRIDES }, null, 1),
  };
  for (const rel of omit) delete all[rel];
  return { dir, out: writeTree(path.join(dir, ".vercel", "output"), all) };
}
const cloneOf = ({ dir }) => {
  const copy = freshDir("clone");
  cpSync(dir, copy, { recursive: true });
  return { dir: copy, out: path.join(copy, ".vercel", "output") };
};

/** Every entry below `root` with its content. `stats` adds what rewriting the same bytes would change. */
const capture = (root, { stats = false } = {}) => readdirSync(root, { recursive: true }).sort().map((rel) => {
  const file = path.join(root, rel);
  const stat = lstatSync(file);
  return [rel, stat.isDirectory() ? null : readFileSync(file, "latin1"), ...(stats ? [stat.mtimeMs, stat.ino] : [])];
});

const overlay = ({ out }, options = {}) => overlayBuildOutput({ outputDir: out, paths: [PAGE, OTHER], siteOrigin: ORIGIN, quiet: true, ...options });

/** The run must fail with `pattern`, and leave every byte and timestamp of the project folder as it was. */
async function refuses(site, options, pattern, label) {
  const previous = capture(site.dir, { stats: true });
  await assert.rejects(overlay(site, options), pattern, label);
  assert.deepEqual(capture(site.dir, { stats: true }), previous, `${label}: nothing changed`);
}

const functionDir = (out) => path.join(out, "functions", `${DEFAULT_MIDDLEWARE_PATH}.func`);
const pagesOf = async (out) => (await import(`${pathToFileURL(path.join(functionDir(out), "pages.js")).href}?${++counter}`)).PAGES;
const bundleOf = (out) => new Map(capture(functionDir(out)).filter(([, text]) => text !== null).map(([rel]) => [rel, readFileSync(path.join(functionDir(out), rel), "utf8")]));

const ACCEPT = { html: "text/html", markdown: "text/markdown, text/html;q=0.5" };
async function ask(router, pathname, { ua = READER_UA, accept = ACCEPT.html } = {}) {
  const before = router.middlewareCalls;
  const response = await router(new Request(ORIGIN + pathname, { headers: { "user-agent": ua, accept } }));
  return { status: response.status, type: response.headers.get("content-type"), text: await response.text(), calls: router.middlewareCalls - before };
}

function assertActions(found, actions = ACTIONS) {
  const expected = toDeclaredActionContracts(prepareActions(actions), PAGE, ORIGIN + PAGE);
  assert.equal(found.length, expected.length);
  expected.forEach((action, i) => assert.equal(compareActionContracts(action, found[i]), null));
}
const assertHtmlAction = (html, actions) => assertActions(extractActions(html, { url: ORIGIN + PAGE }).actions, actions);

/** Both formats of a built page must have every one of `actions`, and the HTML `count` usable forms. */
async function assertDelivers(out, actions, count, label) {
  const router = await createOutputRouter(out);
  const forms = extractActions((await ask(router, PAGE)).text, { url: ORIGIN + PAGE }).actions;
  const markdown = await ask(router, PAGE, { accept: ACCEPT.markdown });
  assert.equal(markdown.type, "text/markdown; charset=utf-8", label);
  const entries = parseMarkdownActions(markdown.text);
  assert.deepEqual([forms.length, entries.length], [count, actions.length], label);
  for (const action of toDeclaredActionContracts(prepareActions(actions), PAGE, ORIGIN + PAGE)) {
    for (const found of [forms, entries]) assert.ok(found.some((entry) => compareActionContracts(action, entry) === null), `${label}: ${action.endpoint}`);
  }
}

async function runMain(...argv) {
  const out = { log: [], error: [] };
  const code = await main(argv, { log: (line) => out.log.push(line), error: (line) => out.error.push(line) });
  return { code, stdout: out.log.join("\n"), stderr: out.error.join("\n") };
}

const writeFile = (name, data) => path.join(writeTree(freshDir("file"), { [name]: data }), name);

const INVALID = { null: null, false: false, true: true, "an object": {}, "a string": JSON.stringify(ACTIONS), "an empty item": [{}], "another site": [{ ...ACTION, endpoint: "https://other.example/find" }] };

// ---------------------------------------------------------------- tests

describe("vercel overlay actions: off", () => {
  test("undefined and [] change neither the output nor the summary", async () => {
    for (const options of [{}, { markdown: true, analytics: true, metrics: true }]) {
      const site = writeOutput();
      const summary = await overlay(site, options);
      assert.equal("actions" in summary, false);
      const built = capture(site.dir, { stats: true });
      for (const actions of [undefined, []]) {
        assert.deepEqual(await overlay(site, { ...options, actions }), { ...summary, changed: false, routesBefore: summary.routesAfter });
        assert.deepEqual(capture(site.dir, { stats: true }), built);
      }
    }
  });

  test("a run repeated is up to date, and one with other actions or none is not", async () => {
    const site = writeOutput();
    const original = capture(site.dir);
    await overlay(site, { markdown: true });
    const plain = capture(site.dir);
    assert.equal((await overlay(site, { markdown: true, actions: ACTIONS })).changed, true);
    const built = capture(site.dir, { stats: true });
    assert.equal((await overlay(site, { markdown: true, actions: prepareActions(ACTIONS) })).changed, false);
    assert.deepEqual(capture(site.dir, { stats: true }), built);
    assert.equal((await overlay(site, { markdown: true, actions: [{ ...ACTION, title: "Check stock" }] })).changed, true);
    assert.equal((await overlay(site, { markdown: true })).changed, true);
    assert.deepEqual(capture(site.dir), plain, "removing the action leaves nothing behind");
    await overlay(site, { actions: ACTIONS });
    const summary = await overlay(site, { enabled: false, paths: [], siteOrigin: null, actions: ACTIONS });
    assert.equal(summary.changed, true);
    assert.equal("actions" in summary, false);
    assert.deepEqual(capture(site.dir), original, "the original output, byte for byte");
  });
});

describe("vercel overlay actions: what is refused", () => {
  const site = writeOutput();

  test("anything but a valid configuration, with Marque on or off", async () => {
    const added = cloneOf(site);
    await overlay(added);
    for (const [label, actions] of Object.entries(INVALID)) {
      await refuses(site, { actions }, TypeError, label);
      await refuses(added, { actions, enabled: false }, TypeError, `${label}, off`);
    }
  });

  test("a missing or untrustworthy siteOrigin, and a page that is not enrolled exactly as written", async () => {
    await refuses(site, { actions: ACTIONS, siteOrigin: null }, /^TypeError: marque: actions need siteOrigin/, "missing");
    await refuses(site, { actions: ACTIONS, siteOrigin: "http://shop.example" }, /^TypeError: marque: actions need an https: siteOrigin/, "http");
    await refuses(site, { actions: ACTIONS, siteOrigin: "https://site.invalid" }, /^TypeError: marque: siteOrigin must be/, ".invalid");
    await refuses(site, { actions: [{ ...ACTION, path: `${PAGE}/` }] }, TypeError, "a trailing slash");
    await refuses(site, { actions: ACTIONS, paths: [OTHER] }, TypeError, "not enrolled");
    assert.equal((await overlay(cloneOf(site), { actions: ACTIONS, siteOrigin: "http://localhost:3000" })).changed, true);
  });

  test("an endpoint that is certain to be answered with an enrolled page or by the function", async () => {
    for (const endpoint of [PAGE, OTHER, "/products/", "/about/"]) await refuses(site, { actions: [{ ...ACTION, endpoint }] }, TypeError, endpoint);
    for (const endpoint of ["/about.html", "/catalog"]) await refuses(site, { actions: [{ ...ACTION, endpoint }] }, /redirects to the enrolled page/, endpoint);
    for (const endpoint of [`/${DEFAULT_MIDDLEWARE_PATH}`, `/${DEFAULT_MIDDLEWARE_PATH.toUpperCase()}/find`]) {
      await refuses(site, { actions: [{ ...ACTION, endpoint }] }, /reserved for the middleware function/, endpoint);
    }
  });

  test("but not one that only some requests are redirected from, that goes elsewhere, or that is rewritten", async () => {
    const to = (location, more = {}) => ({ src: `^${ENDPOINT}$`, headers: { Location: location }, status: 308, ...more });
    const routes = {
      "for another host": to(PAGE, { has: [{ type: "host", value: "www.shop.example" }] }),
      "for POST": to(PAGE, { methods: ["POST"] }),
      "to another site": to(`https://other.example${PAGE}`),
      "to another page": to("/api/availability/"),
      "a loop": to(ENDPOINT),
      "a rewrite": { src: `^${ENDPOINT}$`, dest: "/api/find" },
    };
    for (const [label, route] of Object.entries(routes)) {
      const redirecting = writeOutput({ routes: [route, ...ROUTES] });
      assert.equal((await overlay(redirecting, { actions: ACTIONS })).changed, true, label);
    }
  });

  test("a Content-Security-Policy that forbids every form on the action's page", async () => {
    const withCsp = (src, value) => writeOutput({ routes: [...ROUTES, { src, headers: { "content-security-policy": value }, continue: true }] });
    await refuses(withCsp("^/.*$", "default-src 'self'; form-action 'none'"), { actions: ACTIONS }, /cannot carry its action: the site's Content-Security-Policy/, "none");
    await refuses(withCsp("^/products$", "sandbox allow-scripts"), { actions: ACTIONS }, /sandbox without allow-forms/, "sandbox");
    await overlay(withCsp("^/.*$", "default-src 'none'; form-action 'self'"), { actions: ACTIONS });
    await overlay(withCsp("^/about$", "form-action 'none'"), { actions: ACTIONS });
    await overlay(withCsp("^/.*$", "form-action 'none'"));
  });

  test("a page that would not get smaller with its action, also over an earlier overlay", async () => {
    const small = writeOutput({ files: { "static/products.html": SMALL_PAGE } });
    const pattern = /^Error: marque: \/products cannot be optimized with its action \(over_budget\)/;
    await refuses(small, { actions: ACTIONS, markdown: true }, pattern, "a first run");
    await overlay(small);
    await refuses(small, { actions: ACTIONS, markdown: true }, pattern, "a second run");
  });
});

describe("vercel overlay actions: a page whose own styles may hide its form", () => {
  for (const [label, [html, actions]] of Object.entries(UNCLEAR_PAGES)) {
    test(`refused: ${label}`, async () => {
      const site = writeOutput({ files: { "static/products.html": html } });
      for (const markdown of [false, true]) await refuses(site, { actions, markdown }, UNCLEAR, "a first run");
      await overlay(site);
      for (const markdown of [false, true]) await refuses(site, { actions, markdown }, UNCLEAR, "over an earlier overlay");
      assert.equal((await ask(await createOutputRouter(site.out), PAGE, { ua: BROWSER_UA })).text, html);
    });
  }

  for (const [label, [html, actions, count]] of Object.entries(CLEAR_PAGES)) {
    test(`built: ${label}`, async () => {
      const site = writeOutput({ files: { "static/products.html": html } });
      await overlay(site, { actions, markdown: true });
      await assertDelivers(site.out, actions, count, label);
    });
  }
});

describe("vercel overlay actions: what is built", () => {
  test("readers get the action in both formats, and everyone else the original", async () => {
    const site = writeOutput();
    const summary = await overlay(site, { actions: ACTIONS, markdown: true });
    assert.deepEqual(summary.actions, [{ path: PAGE, endpoint: ENDPOINT, endpointStatus: "function" }]);
    const router = await createOutputRouter(site.out);
    const html = await ask(router, PAGE);
    const markdown = await ask(router, PAGE, { accept: ACCEPT.markdown });
    assert.deepEqual([html.type, markdown.type], ["text/html; charset=utf-8", "text/markdown; charset=utf-8"]);
    assertHtmlAction(html.text);
    assertActions(parseMarkdownActions(markdown.text));
    for (const { text } of [html, markdown]) assert.doesNotMatch(text, /marque\.invalid/);
    for (const accept of Object.values(ACCEPT)) {
      const browser = await ask(router, PAGE, { ua: BROWSER_UA, accept });
      assert.deepEqual([browser.text, browser.calls], [PRODUCTS, 0]);
      assert.equal((await ask(router, `${PAGE}?sku=desk`, { accept })).text, PRODUCTS);
      assert.equal((await ask(router, `${ENDPOINT}?sku=desk&store=north`, { accept })).calls, 0, "the lookup never reaches the function");
    }
  });

  test("an endpoint without a function in the output is only reported", async () => {
    const site = writeOutput({ omit: ["functions/api/availability.func/.vc-config.json"] });
    assert.deepEqual((await overlay(site, { actions: ACTIONS })).actions, [{ path: PAGE, endpoint: ENDPOINT, endpointStatus: "unverified" }]);
  });

  test("only the action's own page and its sizes change, and the bundle has no new module", async () => {
    const options = { markdown: true, analytics: true, metrics: true };
    const [plain, declared] = [writeOutput(), writeOutput()];
    const [before, now] = [await overlay(plain, options), await overlay(declared, { ...options, actions: ACTIONS })];
    const outside = ({ dir }) => capture(dir).filter(([rel]) => !rel.endsWith("pages.js"));
    assert.deepEqual(outside(declared), outside(plain), "config.json, the state file and the rest of the bundle");
    const [pagesBefore, pages] = [await pagesOf(plain.out), await pagesOf(declared.out)];
    assert.deepEqual(pages[OTHER], pagesBefore[OTHER]);
    assert.deepEqual(now.enrolledSummary[1], before.enrolledSummary[1]);

    const [page] = now.enrolledSummary;
    const [html, markdown] = [pages[PAGE].html, pages[PAGE].markdown].map((text) => Buffer.from(text));
    assert.deepEqual([page.compactBytes, page.markdownBytes], [html.length, markdown.length]);
    assert.deepEqual([page.compressed.html, page.compressed.markdown], [estimateCompressedBytes(html), estimateCompressedBytes(markdown)]);
    const files = bundleOf(declared.out);
    assert.equal(now.funcBytes, [...files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0));
    assert.equal(files.has("core/actions.js"), false);
    assertPortableBundle(files, options);
  });

  test("Markdown that cannot carry the action is left out, and the HTML has it", async () => {
    const site = writeOutput({ files: { "static/products.html": HTML_ONLY_PAGE } });
    const { enrolledSummary: [page] } = await overlay(site, { actions: HTML_ONLY_ACTIONS, markdown: true, markdownByAccept: true });
    assert.deepEqual([page.markdownBytes, page.markdownSkippedReason], [null, "not_smaller"]);
    const router = await createOutputRouter(site.out);
    const reader = await ask(router, PAGE, { accept: ACCEPT.markdown });
    assert.match(reader.type, /^text\/html/);
    assertHtmlAction(reader.text, HTML_ONLY_ACTIONS);
    assert.equal((await ask(router, PAGE, { ua: "CustomAgent/1.0", accept: "text/markdown" })).text, HTML_ONLY_PAGE);
  });
});

describe("vercel overlay actions: command line", () => {
  const good = writeFile("lookups.json", JSON.stringify(ACTIONS));
  const args = ({ out }) => ["--output-dir", out, "--paths", `${PAGE},${OTHER}`];

  test("--actions does what the option does, and the report names the lookup", async () => {
    const [expected, site] = [writeOutput(), writeOutput()];
    await overlay(expected, { actions: ACTIONS, markdown: true });
    const { code, stdout, stderr } = await runMain(...args(site), "--markdown", "--site-origin", ORIGIN, "--actions", good);
    assert.deepEqual([code, stderr], [0, ""]);
    assert.ok(stdout.includes(`action        ${PAGE}  GET ${ORIGIN}${ENDPOINT}, a function in this output`), stdout);
    assert.deepEqual(capture(site.dir), capture(expected.dir));

    const skipped = await runMain(...args(writeOutput({ files: { "static/products.html": HTML_ONLY_PAGE } })),
      "--markdown", "--site-origin", ORIGIN, "--actions", writeFile("long.json", JSON.stringify(HTML_ONLY_ACTIONS)));
    assert.equal(skipped.code, 0, skipped.stderr);
    assert.match(skipped.stdout, /no Markdown {3}\/products {2}its Markdown cannot carry the action \(not_smaller\)/);
    assert.match((await runMain("--help")).stdout, /^ {2}--actions <file> /m);
  });

  test("a file that cannot be used is refused and changes nothing, with --off too", async () => {
    const unreadable = /^marque: --actions is not a readable JSON file$/;
    const files = [
      [path.join(work, "missing.json"), unreadable], [writeFile("a.json", "[{"), unreadable], [writeFile("b.json", Buffer.from([0x5b, 0x22, 0xff, 0x22, 0x5d])), unreadable],
      ...Object.entries(INVALID).map(([label, actions], i) => [writeFile(`bad-${i}.json`, JSON.stringify(actions)), /action/i, label]),
    ];
    const site = writeOutput();
    const original = capture(site.dir);
    await overlay(site, { actions: ACTIONS });
    const built = capture(site.dir, { stats: true });
    for (const extra of [[], ["--off"]]) {
      const empty = await runMain(...args(site), "--site-origin", ORIGIN, ...extra, "--actions", "");
      assert.equal(empty.code, 2);
      assert.match(empty.stderr, /^marque: --actions needs a file\nusage: /);
      for (const [file, pattern] of files) {
        const { code, stderr } = await runMain(...args(site), "--site-origin", ORIGIN, "--actions", file, ...extra);
        assert.equal(code, 1, file);
        assert.match(stderr, pattern);
      }
      assert.deepEqual(capture(site.dir, { stats: true }), built);
    }
    const off = await runMain("--output-dir", site.out, "--off", "--actions", good);
    assert.deepEqual([off.code, off.stderr], [0, ""]);
    assert.deepEqual(capture(site.dir), original);
  });

  test("it works from the files an npm install has", async () => {
    const site = writeOutput();
    const installed = path.join(site.dir, "node_modules", "@komodoinsure", "marque");
    const { files } = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const isShipped = (rel) => files.includes(rel) || files.includes(`${path.posix.dirname(rel)}/*.mjs`);
    for (const dir of ["core", "analytics", "adapters/vercel"]) {
      for (const name of readdirSync(path.join(REPO_ROOT, dir))) {
        const rel = `${dir}/${name}`;
        if (/\.mjs$/.test(name) && !name.endsWith(".test.mjs") && isShipped(rel)) writeTree(installed, { [rel]: readFileSync(path.join(REPO_ROOT, rel)) });
      }
    }
    assert.equal(existsSync(path.join(installed, "adapters/vercel/prebuilt.mjs")), false, "fixture sanity: only what is shipped");
    const expected = writeOutput();
    await overlay(expected, { actions: ACTIONS, markdown: true, analytics: true, actionIds: { [ENDPOINT]: "check_stock" } });
    const argv = ["node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs", "--output-dir", ".vercel/output", "--paths", `${PAGE},${OTHER}`, "--markdown", "--site-origin", ORIGIN, "--actions", good,
      "--analytics-json", "--action-ids", JSON.stringify({ [ENDPOINT]: "check_stock" })];
    const child = spawnSync(process.execPath, argv, { cwd: site.dir, encoding: "utf8" });
    assert.deepEqual([child.status, child.stderr], [0, ""]);
    assert.deepEqual(capture(path.join(site.dir, ".vercel")), capture(path.join(expected.dir, ".vercel")));
  });
});

describe("vercel native static output: actions", () => {
  const FILES = { "products.html": PRODUCTS, "about.html": ABOUT };
  function nativeSite(files = {}) {
    const dir = writeTree(freshDir("native"), Object.fromEntries(Object.entries({ ...FILES, ...files }).map(([rel, text]) => [`dist/${rel}`, text])));
    return { dir, out: path.join(dir, ".vercel", "output") };
  }
  const buildNative = ({ dir }, options = {}) => buildNativeStaticOutput({
    siteDir: dir, staticDir: path.join(dir, "dist"), paths: [PAGE, OTHER], siteOrigin: ORIGIN, quiet: true, ...options,
  });

  test("readers get the action, and undefined, [] and no option build the same", async () => {
    const site = nativeSite();
    const plain = await buildNative(site, { markdown: true });
    const baseline = capture(site.dir);
    for (const actions of [undefined, []]) {
      assert.deepEqual(await buildNative(site, { markdown: true, actions }), plain);
      assert.deepEqual(capture(site.dir), baseline);
    }
    const summary = await buildNative(site, { markdown: true, actions: ACTIONS });
    assert.deepEqual(summary.actions, [{ path: PAGE, endpoint: ENDPOINT, endpointStatus: "unverified" }]);
    const router = await createOutputRouter(site.out);
    assertHtmlAction((await ask(router, PAGE)).text);
    assertActions(parseMarkdownActions((await ask(router, PAGE, { accept: ACCEPT.markdown })).text));
    assert.equal((await ask(router, PAGE, { ua: BROWSER_UA })).text, PRODUCTS);
    const changed = capture(site.dir).filter(([rel, text], i) => text !== baseline[i][1]).map(([rel]) => path.basename(rel));
    assert.deepEqual(changed, ["pages.js"]);
    await buildNative(site, { markdown: true });
    assert.deepEqual(capture(site.dir), baseline);
  });

  test("a refused build writes nothing, or keeps the previous output", async () => {
    const cases = [
      ...Object.entries(INVALID).flatMap(([label, actions]) => [[label, { actions }], [`${label}, off`, { actions, enabled: false }]]),
      ["no origin", { actions: ACTIONS, siteOrigin: null }],
      ["its own page", { actions: [{ ...ACTION, endpoint: `${PAGE}/` }] }],
      ["form-action 'none'", { actions: ACTIONS, headerRules: [{ src: "^/(.*)$", headers: { "Content-Security-Policy": "form-action 'none'" } }] }],
    ];
    const [fresh, built, small] = [nativeSite(), nativeSite(), nativeSite({ "products.html": SMALL_PAGE })];
    await buildNative(built, { actions: ACTIONS });
    const states = [fresh, built, small].map(({ dir }) => capture(dir));
    for (const [label, options] of cases) {
      for (const site of [fresh, built]) await assert.rejects(buildNative(site, options), /action/i, label);
    }
    await assert.rejects(buildNative(small, { actions: ACTIONS }), /cannot be optimized with its action \(over_budget\)/);
    assert.deepEqual([fresh, built, small].map(({ dir }) => capture(dir)), states);
    assert.equal(existsSync(path.join(fresh.dir, ".vercel")), false);
  });

  test("a page's own form that its styles may hide is refused, and nothing else is", async () => {
    for (const [label, [html, actions]] of Object.entries(UNCLEAR_PAGES)) {
      const [fresh, built] = [nativeSite({ "products.html": html }), nativeSite({ "products.html": html })];
      await buildNative(built);
      const states = [fresh, built].map(({ dir }) => capture(dir));
      for (const markdown of [false, true]) {
        for (const site of [fresh, built]) await assert.rejects(buildNative(site, { actions, markdown }), UNCLEAR, label);
      }
      assert.deepEqual([fresh, built].map(({ dir }) => capture(dir)), states, label);
      assert.equal((await ask(await createOutputRouter(built.out), PAGE, { ua: BROWSER_UA })).text, html);
    }
    for (const [label, [html, actions, count]] of Object.entries(CLEAR_PAGES)) {
      const site = nativeSite({ "products.html": html });
      await buildNative(site, { actions, markdown: true });
      await assertDelivers(site.out, actions, count, label);
    }
  });

  test("with Marque off valid actions change nothing", async () => {
    const site = nativeSite();
    const original = capture(site.dir);
    await buildNative(site, { actions: ACTIONS });
    const summary = await buildNative(site, { enabled: false, paths: [], siteOrigin: null, actions: ACTIONS });
    assert.deepEqual([summary.cleaned, "actions" in summary], [true, false]);
    assert.deepEqual(capture(site.dir), original);
  });
});

describe("vercel overlay actions: exposures", () => {
  const IDS = Object.freeze({ [ENDPOINT]: "check_stock" });
  const COUNTED = Object.freeze({ actions: ACTIONS, actionIds: IDS, analytics: true, markdown: true });
  /** The answer to one request, and the events it logged. */
  async function askCounted(router, pathname, about) {
    const lines = [];
    const { log } = console;
    console.log = (line) => { lines.push(JSON.parse(line)); };
    try {
      const answer = await ask(router, pathname, about);
      return { ...answer, lines, exposures: lines.filter((event) => event.schema === "marque.action.v1").map(({ ts, ...event }) => event) };
    } finally {
      console.log = log;
    }
  }
  const exposure = (format) => ({
    schema: "marque.action.v1", environment: "production", adapter: "vercel", page: PAGE, action: "check_stock",
    stage: "exposure", reader: "Claude-User", format, outcome: null,
  });
  async function assertCounts(out) {
    const router = await createOutputRouter(out);
    for (const [format, accept] of Object.entries(ACCEPT)) {
      const answer = await askCounted(router, PAGE, { accept });
      assert.deepEqual(answer.lines.map((event) => event.schema), ["marque.response.v1", "marque.action.v1"]);
      assert.deepEqual(answer.exposures, [exposure(format)]);
    }
    assert.deepEqual((await askCounted(router, OTHER)).lines.map((event) => event.schema), ["marque.response.v1"]);
    assert.deepEqual((await askCounted(router, PAGE, { ua: BROWSER_UA })).lines, []);
  }

  test("each page served with the action adds one event, a repeated run is up to date, and removing the aliases leaves nothing", async () => {
    const site = writeOutput();
    const original = capture(site.dir);
    await overlay(site, { ...COUNTED, actionIds: undefined });
    const plain = capture(site.dir);
    const summary = await overlay(site, COUNTED);
    assert.deepEqual([summary.changed, summary.actionIds], [true, IDS]);
    const changed = capture(site.dir).filter(([, text], i) => text !== plain[i][1]).map(([rel]) => path.basename(rel));
    assert.deepEqual(changed, ["index.js", "pages.js"]);
    assertPortableBundle(bundleOf(site.out), { analytics: true, markdown: true });
    await assertCounts(site.out);
    assert.equal((await overlay(site, { ...COUNTED, actionIds: new Map(Object.entries(IDS)) })).changed, false);
    await overlay(site, { ...COUNTED, actionIds: undefined });
    assert.deepEqual(capture(site.dir), plain);
    await overlay(site, COUNTED);
    await overlay(site, { enabled: false, paths: [], actionIds: IDS });
    assert.deepEqual(capture(site.dir), original);
  });

  test("without anything to count, the output and the summary are those of no option at all", async () => {
    for (const [options, idsList] of [
      [{ actions: ACTIONS, analytics: true }, [undefined, null, {}, new Map(), { "/api/other": "other" }]],
      [{ actions: ACTIONS }, [IDS]],
      [{ analytics: true }, [IDS]],
    ]) {
      const site = writeOutput();
      const summary = await overlay(site, options);
      assert.equal("actionIds" in summary, false);
      const built = capture(site.dir, { stats: true });
      for (const actionIds of idsList) {
        assert.deepEqual(await overlay(site, { ...options, actionIds }), { ...summary, changed: false, routesBefore: summary.routesAfter });
        assert.deepEqual(capture(site.dir, { stats: true }), built);
      }
    }
  });

  test("a protected preview's own collector gets them, with that request's token", async () => {
    const site = writeOutput();
    await overlay(site, { ...COUNTED, analytics: false, analyticsHttp: true, analyticsEnv: "test", previewOidcSelfAccess: true });
    const index = readFileSync(path.join(functionDir(site.out), "index.js"), "utf8");
    assert.match(index, /analyticsForRequest: \(request\)/);
    const { default: middleware } = await import(`${pathToFileURL(path.join(functionDir(site.out), "index.js")).href}?${++counter}`);
    const { fetch } = globalThis;
    const names = { MARQUE_ANALYTICS_URL: "https://collector.example/events", MARQUE_ANALYTICS_TOKEN: "t0ken" };
    const before = Object.fromEntries(Object.keys(names).map((name) => [name, process.env[name]]));
    const sent = [];
    globalThis.fetch = async (target, init) => { sent.push(JSON.parse(await new Response(init.body).text())); return new Response(null, { status: 204 }); };
    Object.assign(process.env, names);
    try {
      const waited = [];
      await middleware(new Request(ORIGIN + PAGE, { headers: { "user-agent": READER_UA } }), { waitUntil: (promise) => { waited.push(promise); } });
      await Promise.all(waited);
    } finally {
      globalThis.fetch = fetch;
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    assert.deepEqual(sent.flat().map(({ schema, environment }) => [schema, environment]), [["marque.response.v1", "test"], ["marque.action.v1", "test"]]);
  });

  test("invalid aliases are refused and change nothing, with Marque off too", async () => {
    const site = writeOutput();
    await overlay(site, { actions: ACTIONS });
    for (const actionIds of [JSON.stringify(IDS), [IDS], { [ENDPOINT]: "Not Safe" }, { [ORIGIN + ENDPOINT]: "check_stock" }, { [`${ENDPOINT}?sku=desk`]: "check_stock" }]) {
      for (const options of [{}, { enabled: false }]) await refuses(site, { ...COUNTED, ...options, actionIds }, TypeError, JSON.stringify(actionIds));
    }
  });

  test("--action-ids takes a JSON object or a file, and the report says what is counted", async () => {
    const actionsFile = writeFile("lookups.json", JSON.stringify(ACTIONS));
    const expected = writeOutput();
    await overlay(expected, { actions: ACTIONS, analytics: true, actionIds: IDS });
    const run = (site, ...more) => runMain("--output-dir", site.out, "--paths", `${PAGE},${OTHER}`, "--site-origin", ORIGIN, "--actions", actionsFile, ...more);
    for (const value of [JSON.stringify(IDS), writeFile("ids.json", JSON.stringify(IDS))]) {
      const site = writeOutput();
      const { code, stdout, stderr } = await run(site, "--analytics-json", "--action-ids", value);
      assert.deepEqual([code, stderr], [0, ""]);
      assert.match(stdout, /^ {2}counted {7}\/api\/availability as check_stock, /m);
      assert.deepEqual(capture(site.dir), capture(expected.dir));
    }
    const site = writeOutput();
    assert.match((await run(site, "--action-ids", JSON.stringify(IDS))).stdout, /^ {2}not counted {3}\/api\/availability: analytics is off/m);
    const built = capture(site.dir, { stats: true });
    for (const [value, code, pattern] of [["", 2, /^marque: --action-ids needs a file or a JSON object\nusage: /], ["{", 1, /^marque: --action-ids is neither a JSON object nor a readable JSON file$/], [writeFile("null.json", "null"), 1, /^marque: actionIds must be an object/], ["{\"/a\":\"B\"}", 1, /actionIds alias/]]) {
      for (const extra of [[], ["--off"]]) {
        const result = await run(site, "--action-ids", value, ...extra);
        assert.equal(result.code, code);
        assert.match(result.stderr, pattern);
      }
    }
    assert.deepEqual(capture(site.dir, { stats: true }), built);
    assert.match((await runMain("--help")).stdout, /^ {2}--action-ids <file\|json> /m);
  });

  test("buildNativeStaticOutput() counts them the same way", async () => {
    const native = () => {
      const dir = writeTree(freshDir("native"), { "dist/products.html": PRODUCTS, "dist/about.html": ABOUT });
      return { dir, out: path.join(dir, ".vercel", "output") };
    };
    const buildNative = ({ dir }, options) => buildNativeStaticOutput({ siteDir: dir, staticDir: path.join(dir, "dist"), paths: [PAGE, OTHER], siteOrigin: ORIGIN, quiet: true, ...options });
    const site = native();
    const plain = await buildNative(site, { ...COUNTED, actionIds: undefined });
    const baseline = capture(site.dir);
    assert.deepEqual(await buildNative(site, { ...COUNTED, actionIds: {} }), plain);
    assert.deepEqual(capture(site.dir), baseline);
    assert.deepEqual((await buildNative(site, COUNTED)).actionIds, IDS);
    await assertCounts(site.out);
    const built = capture(site.dir);
    for (const enabled of [true, false]) await assert.rejects(buildNative(site, { ...COUNTED, enabled, actionIds: { [ENDPOINT]: "Not Safe" } }), /actionIds alias/);
    assert.deepEqual(capture(site.dir), built);
  });
});
