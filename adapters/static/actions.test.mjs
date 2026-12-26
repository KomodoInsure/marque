// Static adapter: actions an operator declares for exact paths (the `actions`
// option and build.mjs --actions). Core owns what a declared action may say and
// how it is written. These tests cover what the adapter adds: checking options
// before any I/O, failing a page rather than serving it without its action,
// pruning, and serving both formats. Filesystem tests work in os.tmpdir().
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { INTERNAL_SUBREQUEST_HEADERS, validateAnalyticsEvent, validateEvent } from "../../analytics/index.mjs";
import { compareActionContracts, parseMarkdownActions } from "../../core/actions.mjs";
import { extractActions, htmlToMarkdown, optimizeHtml, prepareActions } from "../../core/index.mjs";
import { main, parseArgs } from "./build.mjs";
import { buildVariants, createDirHandler, createHandleRequest, generateStaticDir, selectVariant } from "./index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = "https://shop.example";
const PAGE = "/products";
const OTHER = "/pricing";
const PATHS = [PAGE, OTHER];
const ENDPOINT = "/api/availability";
const READER = "Claude-User/1.0";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const UNNAMED = "CustomAgent/1.0";
const MARKDOWN = { accept: "text/markdown" };

const ACTION = {
  path: PAGE,
  title: "Check availability",
  description: "Shows current stock by store.",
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

/** The form a person would write for ACTION. Only its contract counts, not its markup. */
const referenceForm = (endpoint = ENDPOINT) => `<form action="${endpoint}" method="get" aria-label="Check availability">
<label>Product <select name="sku" required><option value="desk">Desk</option><option value="chair">Chair</option></select></label>
<label>Store <select name="store" required><option value="north">North</option><option value="south">South</option></select></label>
<label>Quantity <input type="number" name="quantity" required min="1" max="1000" step="1" value="2"></label>
<label><input type="checkbox" name="pickup" value="true"> In-store pickup only</label>
<button type="submit">Check availability</button></form>`;
const expectedAction = (endpoint, origin = ORIGIN) => extractActions(referenceForm(endpoint), { url: origin + PAGE }).actions[0];

const PROSE = "<p>Compare desks and chairs for your office. Each listing includes sizes, materials and delivery times.</p>";
/** A page as Framer publishes it: much style, script and nested markup around little text. */
const framer = ({ head = "", body = PROSE, title = "Products" } = {}) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta name="generator" content="Framer 7d1a2c">
<style data-framer-css-ssr>${Array.from({ length: 64 }, (_, i) => `.framer-${i}{display:flex;padding:${i}px}`).join("")}</style>${head}
<script type="module" src="https://framerusercontent.com/sites/x/script_main.mjs"></script></head>
<body><div id="main" data-framer-hydrate-v2="{}"><main class="framer-72rtr7" data-framer-root=""><h1 class="framer-text framer-styles-preset-1x">${title}</h1>${body}
${"<div class=\"framer-1spacer-container\" data-framer-name=\"Spacer\"><div class=\"framer-1spacer\"></div></div>".repeat(12)}</main></div>
<script>window.__framer_events=[${"\"load\",".repeat(60)}0]</script></body></html>`;
const PAGES = { [PAGE]: framer(), [OTHER]: framer({ title: "Pricing", body: "<p>Every plan costs $20 per seat each month, billed once a year.</p>" }) };

/** Marque saves a few bytes here, far fewer than any form needs. */
const SMALL = `<!doctype html><html><head><title>Products</title><!-- build 41 --></head><body><h1>Products</h1>${PROSE}</body></html>`;
const CLEAN = SMALL.replace("<!-- build 41 -->", "");
/** The description needs extra escaping in Markdown, making it larger than the HTML with the form. */
const HTML_ONLY = `<!doctype html><html><head><title>Products</title><script>${"window.state = 1;".repeat(400)}</script></head><body><h1>Products</h1>${PROSE}</body></html>`;
const LONG_ENDPOINT = "/api/lookup"; // short, because HTML names it once more than Markdown
const LONG = [{ ...ACTION, description: "[]".repeat(150), endpoint: LONG_ENDPOINT, fields: [ACTION.fields[2]] }];
function assertLongForm(html, label) {
  const expected = expectedAction(LONG_ENDPOINT);
  const { actions, rejected } = extractActions(html, { url: ORIGIN + PAGE });
  assert.deepEqual([actions.length, rejected, actions[0]?.endpoint, actions[0]?.fields], [1, [], expected.endpoint, [expected.fields[2]]], label);
}

const bytes = (text) => Buffer.byteLength(text, "utf8");
const request = (p, ua = READER, headers = {}) => new Request(ORIGIN + p, { headers: { "user-agent": ua, ...headers } });
const respond = (html) => new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
const options = (more) => ({ paths: PATHS, siteOrigin: ORIGIN, actions: ACTIONS, ...more });

function assertAction(actions, label, endpoint = ENDPOINT, origin = ORIGIN) {
  assert.equal(actions.length, 1, `${label}: exactly the configured action`);
  assert.equal(compareActionContracts(expectedAction(endpoint, origin), actions[0]), null, label);
  assert.equal(actions[0].title, ACTION.title, label);
}
const assertHtml = (html, label, endpoint, origin = ORIGIN) => {
  const { actions, rejected } = extractActions(html, { url: origin + PAGE });
  assert.deepEqual(rejected, [], label);
  assertAction(actions, label, endpoint, origin);
};
const assertMarkdown = (markdown, label, endpoint, origin) => assertAction(parseMarkdownActions(markdown), label, endpoint, origin);

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "marque-static-declared-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function put(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

/** A dist folder with `pages`. `files()` holds everything under _marque with its content. */
async function withDist(pages, fn) {
  await withTmp(async (tmp) => {
    const dist = path.join(tmp, "dist");
    const write = (p, html) => put(path.join(dist, ...p.slice(1).split("/"), "index.html"), html);
    for (const [p, html] of Object.entries(pages)) await write(p, html);
    const files = async () => {
      const root = path.join(dist, "_marque");
      if (!existsSync(root)) return {};
      const found = (await readdir(root, { withFileTypes: true, recursive: true })).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).sort();
      return Object.fromEntries(await Promise.all(found.map(async (file) => [path.relative(root, file).split(path.sep).join("/"), await readFile(file, "utf8")])));
    };
    await fn({ tmp, dist, write, files });
  });
}

async function cli(...argv) {
  const out = { log: [], error: [] };
  const code = await main(argv.flat(), { log: (line) => out.log.push(line), error: (line) => out.error.push(line) });
  return { code, stdout: out.log.join("\n"), stderr: out.error.join("\n") };
}

/** Both Node handlers over the same pages, built with `opts`. */
async function withHandlers(pages, opts, fn) {
  await withDist(pages, async ({ dist }) => {
    const { siteOrigin, actions, htmlToMarkdown: _, ...serving } = opts;
    await generateStaticDir({ distDir: dist, paths: opts.paths, markdown: opts.markdown, siteOrigin, actions, htmlToMarkdown: opts.htmlToMarkdown });
    const upstream = async (r) => {
      const html = pages[new URL(r.url).pathname];
      return html === undefined ? new Response("live results", { headers: { "content-type": "text/plain" } }) : respond(html);
    };
    await fn("createDirHandler", createDirHandler({ distDir: dist, ...serving }));
    await fn("createHandleRequest", await createHandleRequest({ upstream, origin: "http://10.0.0.5:8080", ...opts }));
  });
}

const sources = (html) => [["string", async () => html], ["Response", async () => respond(html)]];

// ---------------------------------------------------------------------------

describe("static actions: off", () => {
  test("undefined and [] build and serve exactly what a build without the option does", async () => {
    for (const markdown of [false, true]) {
      for (const siteOrigin of [undefined, ORIGIN]) {
        const built = [];
        for (const more of [{}, { actions: undefined }, { actions: [] }, { actions: prepareActions([]) }]) {
          await withDist({ ...PAGES, "/clean": CLEAN }, async ({ dist, files }) => {
            const { errors, generated, pruned, markdownSkipped } = await generateStaticDir({ distDir: dist, paths: [...PATHS, "/clean", "/bad/"], markdown, siteOrigin, ...more });
            const handle = await createHandleRequest({ paths: PATHS, upstream: async (r) => respond(PAGES[new URL(r.url).pathname]), markdown, siteOrigin, ...more });
            const served = await Promise.all([{}, MARKDOWN].map(async (headers) => {
              const res = await handle(request(PAGE, READER, headers));
              return [[...res.headers], await res.text()];
            }));
            built.push({ files: await files(), errors, generated, pruned, markdownSkipped, served });
          });
        }
        assert.ok(built[0].errors.some(({ path: p }) => p === "/bad/"), "a path that cannot be enrolled is still only an error of its own");
        for (const other of built.slice(1)) assert.deepEqual(other, built[0]);
      }
    }
  });

  test("a page without an action, beside one that has it, is byte for byte what it was", async () => {
    await withDist(PAGES, async ({ dist, files }) => {
      const build = { distDir: dist, paths: PATHS, markdown: true, siteOrigin: ORIGIN };
      await generateStaticDir(build);
      const before = await files();
      await generateStaticDir({ ...build, actions: ACTIONS });
      const after = await files();
      assert.deepEqual(Object.keys(after), Object.keys(before));
      for (const file of ["pricing/index.html", "pricing/index.md"]) assert.equal(after[file], before[file], file);
      for (const file of ["products/index.html", "products/index.md"]) assert.notEqual(after[file], before[file], file);
    });
    for (const [kind, read] of [["string", async (p) => PAGES[p]], ["Response", async (p) => respond(PAGES[p])]]) {
      const [plain, added] = [await buildVariants(options({ read, markdown: true, actions: undefined })), await buildVariants(options({ read, markdown: true }))];
      for (const key of ["variants", "markdownVariants", "markdownHeaders"]) assert.deepEqual(added[key].get(OTHER), plain[key].get(OTHER), `${kind} ${key}`);
    }
  });
});

describe("static actions: options are checked before any I/O", () => {
  const BAD = {
    null: { actions: null },
    false: { actions: false },
    true: { actions: true },
    "an object": { actions: {} },
    "a string": { actions: JSON.stringify(ACTIONS) },
    "a bad entry": { actions: [{ path: PAGE }] },
    "an unknown key": { actions: [{ ...ACTION, method: "POST" }] },
    "null without any paths": { actions: null, paths: [] },
    "a page that is not enrolled": { actions: [{ ...ACTION, path: "/catalog" }] },
    "a page that cannot be enrolled": { actions: [{ ...ACTION, path: "/catalog/" }], paths: [...PATHS, "/catalog/"] },
    "the page's own path as endpoint": { actions: [{ ...ACTION, endpoint: PAGE }] },
    "another enrolled page as endpoint": { actions: [{ ...ACTION, endpoint: OTHER }] },
    "an endpoint on another site": { actions: [{ ...ACTION, endpoint: "https://other.example/find" }] },
    "an endpoint among the variants": { actions: [{ ...ACTION, endpoint: "/_marque/find" }] },
    "the variant folder in another case": { actions: [{ ...ACTION, endpoint: "/_MARQUE" }] },
    "no siteOrigin": { siteOrigin: undefined },
    "a null siteOrigin": { siteOrigin: null },
    "a public http: siteOrigin": { siteOrigin: "http://shop.example" },
    "a host that only looks local": { siteOrigin: "http://localhost.example" },
    "a siteOrigin with a path": { siteOrigin: `${ORIGIN}/site` },
    "an .invalid siteOrigin": { siteOrigin: "https://marque.invalid" },
  };

  test("a bad configuration throws a TypeError, with Markdown on or off, and leaves the last build alone", async () => {
    const never = async () => assert.fail("nothing is read, fetched, written or removed");
    await withDist(PAGES, async ({ dist, files }) => {
      await generateStaticDir(options({ distDir: dist, markdown: true }));
      const before = await files();
      for (const [what, bad] of Object.entries(BAD)) {
        for (const markdown of [false, true]) {
          const all = options({ markdown, ...bad });
          for (const [name, build] of Object.entries({
            buildVariants: () => buildVariants({ read: never, write: never, remove: never, listExisting: never, removeMarkdown: never, listExistingMarkdown: never, ...all }),
            createHandleRequest: () => createHandleRequest({ upstream: never, ...all }),
            generateStaticDir: () => generateStaticDir({ distDir: dist, ...all }),
          })) {
            await assert.rejects(build(), { name: "TypeError" }, `${name}: ${what}`);
          }
        }
        assert.deepEqual(await files(), before, what);
      }
    });
  });

  test("generateStaticDir also keeps endpoints out of its own output folder", async () => {
    await withDist(PAGES, async ({ dist, files }) => {
      for (const endpoint of ["/compact/find", "/COMPACT", "/_marque/find"]) {
        await assert.rejects(generateStaticDir(options({ distDir: dist, outDir: "compact", actions: [{ ...ACTION, endpoint }] })), /action's endpoint/, endpoint);
      }
      assert.deepEqual(await files(), {});
      const { errors } = await generateStaticDir(options({ distDir: dist, outDir: "compact", actions: [{ ...ACTION, endpoint: "/compacted" }] }));
      assert.deepEqual(errors, [], "only the folder itself");
    });
  });

  test("a loopback http: origin works, for previews", async () => {
    for (const siteOrigin of ["http://localhost:3000", "http://app.localhost:3000", "http://127.0.0.1:8080", "http://[::1]:8080"]) {
      const { variants, markdownVariants, errors, markdownSkipped } = await buildVariants(options({ read: async (p) => PAGES[p], siteOrigin, markdown: true }));
      assert.deepEqual([errors, markdownSkipped], [[], []], siteOrigin);
      assertHtml(variants.get(PAGE), siteOrigin, ENDPOINT, siteOrigin);
      assertMarkdown(markdownVariants.get(PAGE), siteOrigin, ENDPOINT, siteOrigin);
    }
  });

  test("prepared actions work as the option, and later changes to the caller's list do nothing", async () => {
    const mine = structuredClone(ACTIONS);
    const read = async (p) => {
      mine[0].endpoint = "/changed";
      return PAGES[p];
    };
    assertHtml((await buildVariants(options({ read, actions: mine }))).variants.get(PAGE), "changed after the call");
    assertHtml((await buildVariants(options({ read, actions: prepareActions(ACTIONS) }))).variants.get(PAGE), "prepared");
  });
});

describe("static actions: delivery", () => {
  test("both handlers serve the action in both formats, and the site's own page to everyone else", async () => {
    await withHandlers(PAGES, options({ markdown: true, markdownByAccept: true }), async (name, handle) => {
      const html = await handle(request(PAGE));
      assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8", name);
      assert.equal(html.headers.get("cache-control"), "private, no-store", name);
      const page = await html.text();
      assertHtml(page, name);
      assert.doesNotMatch(page, /<style|<script|10\.0\.0\.5|marque\.invalid/, name);
      assert.ok(bytes(page) < bytes(PAGES[PAGE]), name);

      for (const ua of [READER, UNNAMED]) {
        const res = await handle(request(PAGE, ua, MARKDOWN));
        assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8", `${name} ${ua}`);
        const text = await res.text();
        assertMarkdown(text, `${name} ${ua}`);
        assert.equal(text.match(/^## Actions$/gm).length, 1, name);
        assert.doesNotMatch(text, /10\.0\.0\.5|marque\.invalid/, name);
        assert.ok(bytes(text) < bytes(page), name);
      }

      for (const [what, r] of Object.entries({
        browser: request(PAGE, CHROME),
        "browser asking for Markdown": request(PAGE, CHROME, { ...MARKDOWN, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }),
        crawler: request(PAGE, "Googlebot/2.1"),
        "reader with a query": request(`${PAGE}?sku=desk`),
        "reader with an empty value": request(`${PAGE}?sku=`),
        "reader with a cookie": request(PAGE, READER, { cookie: "a=b" }),
      })) {
        const body = await (await handle(r)).text();
        assert.equal(body, PAGES[PAGE], `${name}: ${what}`);
      }
      assertNoAction(await (await handle(request(OTHER))).text(), name);
    });
  });

  const assertNoAction = (text, label) => assert.ok(!text.includes(ENDPOINT), label);

  test("a filled-in form goes to the endpoint, never to Marque", async () => {
    const url = `${ENDPOINT}?sku=desk&store=north&quantity=2&pickup=true`;
    for (const headers of [{}, MARKDOWN]) assert.equal(selectVariant(request(url, READER, headers), PATHS, { markdown: true, markdownByAccept: true }), null);
    const seen = [];
    const handle = await createHandleRequest(options({
      markdown: true,
      upstream: async (r) => {
        const { pathname, search } = new URL(r.url);
        if (pathname !== ENDPOINT) return respond(PAGES[pathname]);
        seen.push(search);
        return Response.json({ inStock: 3 });
      },
    }));
    assert.deepEqual(await (await handle(request(url))).json(), { inStock: 3 });
    assert.deepEqual(seen, ["?sku=desk&store=north&quantity=2&pickup=true"]);
  });

  test("compact HTML has the action with Markdown off, from a string or a Response", async () => {
    for (const [kind, read] of sources(PAGES[PAGE])) {
      const { variants, markdownVariants, errors } = await buildVariants(options({ paths: [PAGE], read }));
      assert.deepEqual(errors, [], kind);
      assert.equal(markdownVariants.size, 0, kind);
      assertHtml(variants.get(PAGE), kind);
    }
  });

  test("the page's CSS cannot hide the action, and the forms it does hide stay out of Markdown", async () => {
    const hidden = '<form class="old" action="/old-search" method="get"><input name="q"><button>Search</button></form>';
    for (const css of ["form{display:none}", "@media(max-width:600px){form{display:none}}", "main form{visibility:hidden}", ".old,input,select,button{display:none}"]) {
      for (const [kind, read] of sources(framer({ head: `<style>${css}</style>`, body: PROSE + hidden }))) {
        const { variants, markdownVariants, errors, markdownSkipped } = await buildVariants(options({ paths: [PAGE], read, markdown: true }));
        assert.deepEqual([errors, markdownSkipped], [[], []], `${css} ${kind}`);
        assertMarkdown(markdownVariants.get(PAGE), `${css} ${kind}`);
        const { actions } = extractActions(variants.get(PAGE), { url: ORIGIN + PAGE });
        assert.ok(actions.some((action) => compareActionContracts(expectedAction(), action) === null), `${css} ${kind}`);
      }
    }
  });

  test("a page with a form of its own keeps it, and Markdown lists both once", async () => {
    const own = '<form action="/search" method="get" aria-label="Search"><label>Query <input name="q" required></label><button>Search</button></form>';
    for (const [kind, read] of sources(framer({ body: PROSE + own }))) {
      const { variants, markdownVariants, errors } = await buildVariants(options({ paths: [PAGE], read, markdown: true }));
      assert.deepEqual(errors, [], kind);
      const endpoints = (actions) => actions.map(({ endpoint }) => endpoint).sort();
      const both = [`${ORIGIN}${ENDPOINT}`, `${ORIGIN}/search`];
      assert.deepEqual(endpoints(extractActions(variants.get(PAGE), { url: ORIGIN + PAGE }).actions), both, kind);
      assert.deepEqual(endpoints(parseMarkdownActions(markdownVariants.get(PAGE))), both, kind);
    }
  });

  test("a page that already has the same form is delivered with that one form", async () => {
    for (const [kind, read] of sources(framer({ body: PROSE + referenceForm() }))) {
      const { variants, markdownVariants, errors, markdownSkipped } = await buildVariants(options({ paths: [PAGE], read, markdown: true }));
      assert.deepEqual([errors, markdownSkipped], [[], []], kind);
      assertHtml(variants.get(PAGE), kind);
      assertMarkdown(markdownVariants.get(PAGE), kind);
    }
  });

  test("a form of the page that shares the endpoint but asks for something else is a conflict, not a delivery", async () => {
    const other = `<form action="${ENDPOINT}" method="get"><input name="q"><button>Go</button></form>`;
    for (const native of [other, other.replace('method="get"', 'method="post"')]) {
      for (const [kind, read] of sources(framer({ body: PROSE + native }))) {
        const { variants, markdownVariants, errors } = await buildVariants(options({ paths: [PAGE], read, markdown: true }));
        assert.deepEqual([variants.size, markdownVariants.size, errors.length], [0, 0, 1], kind);
        assert.match(errors[0].reason, /configured actions in compact HTML \(\w+\)/);
      }
    }
  });

  test("a page that has one of its two actions already is given the other", async () => {
    const second = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
    for (const [kind, read] of sources(framer({ body: PROSE + referenceForm() }))) {
      const { variants, markdownVariants, errors, markdownSkipped } = await buildVariants(options({ paths: [PAGE], read, actions: [ACTION, second], markdown: true }));
      assert.deepEqual([errors, markdownSkipped], [[], []], kind);
      for (const actions of [extractActions(variants.get(PAGE), { url: ORIGIN + PAGE }).actions, parseMarkdownActions(markdownVariants.get(PAGE))]) {
        assert.deepEqual(actions.map(({ endpoint }) => endpoint).sort(), [`${ORIGIN}${ENDPOINT}`, `${ORIGIN}/api/shipping`], kind);
      }
    }
  });

  test("every action of a page is delivered", async () => {
    const second = { path: PAGE, title: "Check shipping", endpoint: "/api/shipping", fields: [{ name: "region", label: "Region", type: "select", required: true, options: [{ value: "east", label: "East" }] }] };
    const { variants, markdownVariants, errors } = await buildVariants(options({ read: async (p) => PAGES[p], actions: [ACTION, second], markdown: true }));
    assert.deepEqual(errors, []);
    for (const actions of [extractActions(variants.get(PAGE), { url: ORIGIN + PAGE }).actions, parseMarkdownActions(markdownVariants.get(PAGE))]) {
      assert.deepEqual(actions.map(({ title }) => title).sort(), ["Check availability", "Check shipping"]);
    }
  });

  test("analytics events are the same with and without actions", async () => {
    const collect = async (actions) => {
      const all = {};
      await withHandlers(PAGES, options({ actions, markdown: true, analytics: (event) => events.push(event) }), async (name, handle) => {
        for (const headers of [{}, MARKDOWN, { cookie: "a=b" }]) await handle(request(PAGE, READER, headers));
        await handle(request(PAGE, CHROME));
        all[name] = events.splice(0).map(({ ts, ...event }) => event);
      });
      return all;
    };
    const events = [];
    const [without, added] = [await collect(undefined), await collect(ACTIONS)];
    for (const list of Object.values(added)) {
      assert.equal(list.length, 3);
      for (const event of list) assert.deepEqual(validateEvent({ ts: "2026-12-24T12:00:00Z", ...event }), { ok: true });
    }
    assert.deepEqual(added, without);
  });
});

describe("static actions: a page that cannot have its action", () => {
  const FAILING = {
    "no longer smaller with it": SMALL,
    "a clean page": CLEAN,
    "a page core refuses": '<!doctype html><html><head><title>App</title></head><body><div id="root"></div><script src="/a.js"></script></body></html>',
  };

  test("is an error without any variant, and readers get the original", async () => {
    for (const [what, html] of Object.entries(FAILING)) {
      for (const markdown of [false, true]) {
        for (const [kind, read] of sources(html)) {
          const label = `${what}, ${kind}, markdown: ${markdown}`;
          const removed = [];
          const result = await buildVariants(options({
            paths: [PAGE], read, markdown,
            write: () => assert.fail(label), writeMarkdown: () => assert.fail(label),
            remove: (p) => removed.push(p), removeMarkdown: (p) => removed.push(`${p}.md`),
          }));
          assert.deepEqual(result.errors.map(({ path: p }) => p), [PAGE], label);
          assert.match(result.errors[0].reason, /configured actions in compact HTML \([\w: ]+\)$/, label);
          assert.deepEqual([result.variants.size, result.markdownVariants.size, result.markdownSkipped], [0, 0, []], label);
          assert.deepEqual(removed, [PAGE, `${PAGE}.md`], label);
        }
        const handle = await createHandleRequest(options({ paths: [PAGE], markdown, markdownByAccept: true, upstream: async () => respond(html) }));
        for (const headers of [{}, MARKDOWN]) assert.equal(await (await handle(request(PAGE, READER, headers))).text(), html, what);
        assert.equal(handle.errors.length, 1);
      }
    }
  });

  test("a <base> on another site or a missing page fails the same way", async () => {
    const based = framer({ head: '<base href="https://cdn.example/site/">' });
    for (const [kind, read] of sources(based)) {
      const { variants, errors } = await buildVariants(options({ paths: [PAGE], read }));
      // Core may refuse the page or write an absolute endpoint. It must not send the form elsewhere.
      if (errors.length === 0) assertHtml(variants.get(PAGE), kind);
      else assert.deepEqual([errors[0].path, variants.size], [PAGE, 0], kind);
    }
    const { errors, variants } = await buildVariants(options({ paths: [PAGE], read: async () => null }));
    assert.deepEqual([errors, variants.size], [[{ path: PAGE, reason: "source page is missing" }], 0]);
    const blocked = await buildVariants(options({ paths: [PAGE], read: async () => new Response(PAGES[PAGE], { headers: { "content-type": "text/html", "cache-control": "public", "set-cookie": "a=b" } }) }));
    assert.match(blocked.errors[0].reason, /configured actions/);
  });

  test("the size limit counts the file's real bytes, with the action and in UTF-8", async () => {
    // Only the original retains this comment. Give each instruction layout
    // exactly one byte of savings, then take that byte away.
    const pageWith = (length) => `<!doctype html><html><head><title>Produits</title><!--${"x".repeat(length)}--></head><body><h1>Produits</h1><p>Comparez nos bureaux et chaises — €20 par livraison, sans frais cachés.</p></body></html>`;
    const compact = (await buildVariants(options({ paths: [PAGE], read: async () => pageWith(9000) }))).variants.get(PAGE);
    const short = compact.replace("<p data-marque-action>", "<p data-marque-url>")
      .replace("Full address, with one value for each field and optional parts in [ ]:", "Optional parts in [ ]:");
    const pathOnly = compact.replace("<p data-marque-action>", "<p data-marque-path>").replace(/ Full address[^<]*/, "");
    assert.ok(bytes(pathOnly) < bytes(short) && bytes(short) < bytes(compact));
    for (const read of [(html) => html, respond]) {
      const build = (length) => buildVariants(options({ paths: [PAGE], read: async () => read(pageWith(length)) }));
      for (const [wanted, fallback] of [[compact, short], [short, pathOnly], [pathOnly, undefined]]) {
        const equal = bytes(wanted) - bytes(pageWith(0));
        assert.equal(bytes(pageWith(equal)), bytes(wanted), "fixture sanity");
        const tight = await build(equal);
        assert.equal(tight.variants.get(PAGE), fallback, "equal is not smaller");
        assert.equal(tight.errors.length, fallback ? 0 : 1);
        assert.equal((await build(equal + 1)).variants.get(PAGE), wanted, "one byte smaller is");
      }
    }
  });

  describe("a form of its own that the page's CSS might hide", () => {
    const SECOND = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
    const own = (className, endpoint) => referenceForm(endpoint).replace("<form", `<form class="${className}"`);
    const styled = (css, forms) => framer({ head: `<style>${css}</style>`, body: PROSE + forms });
    const NARROW = "@media (max-width: 600px)";
    const endpointsOf = (actions) => actions.map(({ endpoint }) => endpoint).sort();

    /** The page fails from every source and in both modes, and an earlier build of it leaves nothing behind. */
    async function assertRefused(html, actions, reason) {
      for (const markdown of [false, true]) {
        for (const [kind, read] of sources(html)) {
          const label = `${reason}, ${kind}, markdown: ${markdown}`;
          const never = () => assert.fail(label);
          const { variants, markdownVariants, errors, markdownSkipped } = await buildVariants(options({ paths: [PAGE], read, actions, markdown, write: never, writeMarkdown: never }));
          assert.deepEqual([variants.size, markdownVariants.size, markdownSkipped], [0, 0, []], label);
          assert.deepEqual(errors, [{ path: PAGE, reason: `could not deliver the configured actions in compact HTML (${reason})` }], label);
        }
        await withDist(PAGES, async ({ dist, write, files }) => {
          const build = () => generateStaticDir(options({ distDir: dist, actions, markdown }));
          assert.deepEqual((await build()).errors, []);
          assert.ok((await files())["products/index.html"], "fixture sanity: an earlier variant");
          await write(PAGE, html);
          assert.deepEqual((await build()).errors.map(({ path: p }) => p), [PAGE]);
          assert.deepEqual(Object.keys(await files()).filter((file) => file.startsWith("products")), []);
          const handle = createDirHandler({ distDir: dist, paths: PATHS, markdown });
          for (const r of [request(PAGE, CHROME), request(PAGE), request(PAGE, READER, MARKDOWN)]) assert.equal(await (await handle(r)).text(), html);
        });
      }
    }

    /** Both formats list exactly these endpoints of the site. */
    async function assertDelivered(html, actions, endpoints, htmlEndpoints = endpoints) {
      for (const [kind, read] of sources(html)) {
        const { variants, markdownVariants, errors, markdownSkipped } = await buildVariants(options({ paths: [PAGE], read, actions, markdown: true }));
        assert.deepEqual([errors, markdownSkipped], [[], []], kind);
        const full = (list) => list.map((endpoint) => ORIGIN + endpoint).sort();
        assert.deepEqual(endpointsOf(extractActions(variants.get(PAGE), { url: ORIGIN + PAGE }).actions), full(htmlEndpoints), kind);
        assert.deepEqual(endpointsOf(parseMarkdownActions(markdownVariants.get(PAGE))), full(endpoints), kind);
      }
    }

    test("is not a delivery, although compact HTML no longer has that CSS", async () => {
      for (const [css, reason] of [
        [`${NARROW}{.desk-form{display:none}}`, "form_visibility_unclear"],
        [".wrap .desk-form{display:none}", "form_visibility_unclear"],
        [`${NARROW}{form{display:none}}`, "form_visibility_unclear"],
        ["select{display:none}", "required_changed"], // core lists the form, but not as one that needs the hidden control
      ]) await assertRefused(styled(css, own("desk-form")), ACTIONS, reason);
    });

    test("fails the page also when another action was added", async () => {
      for (const css of [`${NARROW}{.desk-form{display:none}}`, `${NARROW}{form{display:none}}`]) {
        await assertRefused(styled(css, own("desk-form", SECOND.endpoint)), [ACTION, SECOND], "form_visibility_unclear");
      }
    });

    test("does not matter beside a visible form and an added action", async () => {
      const css = `${NARROW}{.newsletter{display:none}}`;
      await assertDelivered(styled(css, own("desk-form")), [ACTION, SECOND], [ENDPOINT, SECOND.endpoint]);
    });

    test("old rules never count against an action that Marque added", async () => {
      await assertDelivered(styled(`${NARROW}{form{display:none}}`, ""), ACTIONS, [ENDPOINT]);
      await assertDelivered(styled("form{display:none}", ""), [ACTION, SECOND], [ENDPOINT, SECOND.endpoint]);
      // Certainly hidden, so core adds the action. The page's own form stays in the HTML, as without actions.
      await assertDelivered(styled(".old{display:none}", own("old")), ACTIONS, [ENDPOINT], [ENDPOINT, ENDPOINT]);
    });
  });

  test("earlier variants go, other pages still build, and a fixed page comes back", async () => {
    await withDist(PAGES, async ({ dist, write, files }) => {
      const build = (more) => generateStaticDir(options({ distDir: dist, markdown: true, ...more }));
      const ALL = ["pricing/index.html", "pricing/index.md", "products/index.html", "products/index.md"];
      await build();
      assert.deepEqual(Object.keys(await files()), ALL);
      for (const html of [SMALL, "<p>unterminated <script>"]) {
        await write(PAGE, html);
        const { errors, generated } = await build();
        assert.deepEqual([errors.map(({ path: p }) => p), generated], [[PAGE], [OTHER]]);
        assert.deepEqual(Object.keys(await files()), ALL.slice(0, 2));
        await write(PAGE, PAGES[PAGE]);
        await build();
        assert.deepEqual(Object.keys(await files()), ALL);
      }
    });
  });

  test("actions are not sticky: a build without them is as if they never were", async () => {
    await withDist(PAGES, async ({ dist, files }) => {
      const build = (more) => generateStaticDir(options({ distDir: dist, markdown: true, ...more }));
      await build({ actions: undefined });
      const plain = await files();
      for (const actions of [undefined, []]) {
        await build();
        assertHtml((await files())["products/index.html"], "added");
        await build({ actions });
        assert.deepEqual(await files(), plain);
      }
      await build();
      await build({ paths: [OTHER], actions: [] });
      assert.deepEqual(Object.keys(await files()), ["pricing/index.html", "pricing/index.md"], "no longer enrolled");
    });
  });
});

describe("static actions: Markdown that cannot have the action", () => {
  test("too large: the HTML with the action stays, and the earlier Markdown goes", async () => {
    await withDist({ ...PAGES, [PAGE]: HTML_ONLY }, async ({ dist, files }) => {
      const build = { distDir: dist, paths: PATHS, markdown: true, siteOrigin: ORIGIN };
      await generateStaticDir(build);
      assert.ok((await files())["products/index.md"], "fixture sanity: Markdown without the action");
      await put(path.join(dist, "_marque", PAGE, "index.md.json"), "{}");
      const { errors, generated, markdownSkipped } = await generateStaticDir({ ...build, actions: LONG });
      assert.deepEqual([errors, generated], [[], PATHS]);
      assert.deepEqual(markdownSkipped, [{ path: PAGE, reason: "the Markdown is not smaller than the compact HTML" }]);
      const after = await files();
      assert.deepEqual(Object.keys(after), ["pricing/index.html", "pricing/index.md", "products/index.html"]);
      assertLongForm(after["products/index.html"], "kept");
    });
    await withHandlers({ ...PAGES, [PAGE]: HTML_ONLY }, options({ actions: LONG, markdown: true, markdownByAccept: true }), async (name, handle) => {
      assertLongForm(await (await handle(request(PAGE, READER, MARKDOWN))).text(), name);
      assert.equal(await (await handle(request(PAGE, UNNAMED, MARKDOWN))).text(), HTML_ONLY, `${name}: never compact HTML`);
    });
  });

  test("a custom converter must keep the action: passing its options on to core's does", async () => {
    const seen = [];
    const wrapped = (html, opts) => {
      seen.push([Object.keys(opts).sort(), opts.url]);
      return htmlToMarkdown(html, opts);
    };
    for (const [kind, read] of sources(PAGES[PAGE])) {
      const { markdownVariants, markdownSkipped } = await buildVariants(options({ paths: [PAGE], read, markdown: true, htmlToMarkdown: wrapped }));
      assert.deepEqual(markdownSkipped, [], kind);
      assertMarkdown(markdownVariants.get(PAGE), kind);
    }
    await buildVariants(options({ paths: [OTHER, PAGE], read: async (p) => PAGES[p], markdown: true, htmlToMarkdown: wrapped }));
    const declared = [["actions", "originalHtml", "path", "url"], ORIGIN + PAGE];
    assert.deepEqual(seen, [declared, declared, [["originalHtml", "url"], ORIGIN + OTHER], declared]);
  });

  test("a converter that drops or changes it gets no Markdown served, new or old", async () => {
    const changed = (from, to) => (html, opts) => {
      const markdown = htmlToMarkdown(html, opts);
      const result = markdown.replaceAll(from, to);
      if (opts.actions) assert.notEqual(result, markdown, "fixture sanity");
      return result;
    };
    const CONVERTERS = {
      "drops it": () => "# Products\n\nCompare desks and chairs.\n",
      "ignores the option": (html, { url, originalHtml }) => htmlToMarkdown(optimizeHtml(originalHtml), { url, originalHtml }),
      "changes the endpoint": changed("/api/availability", "/api/other"),
      "changes a value": changed("`chair`", "`stool`"),
      "changes a field name": changed("quantity", "amount"),
    };
    await withDist(PAGES, async ({ dist, files }) => {
      for (const [what, convert] of Object.entries(CONVERTERS)) {
        await generateStaticDir(options({ distDir: dist, markdown: true }));
        const { errors, markdownSkipped } = await generateStaticDir(options({ distDir: dist, markdown: true, htmlToMarkdown: (html, opts) => (opts.actions ? convert(html, opts) : htmlToMarkdown(html, opts)) }));
        assert.deepEqual([errors, markdownSkipped.map(({ path: p }) => p)], [[], [PAGE]], what);
        assert.match(markdownSkipped[0].reason, /does not have the configured actions unchanged \(\w+\)/, what);
        const after = await files();
        assert.deepEqual(Object.keys(after), ["pricing/index.html", "pricing/index.md", "products/index.html"], what);
        assertHtml(after["products/index.html"], what);
      }
    });
  });
});

describe("static actions: build.mjs", () => {
  test("--actions <file> and --actions=<file> write both formats", async () => {
    await withDist(PAGES, async ({ tmp, dist, files }) => {
      const file = path.join(tmp, "actions.json");
      await put(file, `\ufeff${JSON.stringify(ACTIONS)}`);
      const args = ["--dist", dist, "--paths", PATHS.join(","), "--site-origin", ORIGIN];
      for (const flags of [["--markdown", "--actions", file], ["--markdown", `--actions=${file}`]]) {
        const { code, stdout, stderr } = await cli(args, flags);
        assert.deepEqual([code, stderr], [0, ""]);
        assert.match(stdout, /2 generated, 0 pruned, 0 errors/);
        const built = await files();
        assertHtml(built["products/index.html"], flags.join(" "));
        assertMarkdown(built["products/index.md"], flags.join(" "));
      }
      assert.equal((await cli(args, "--actions", file)).code, 0);
      assert.deepEqual(Object.keys(await files()), ["pricing/index.html", "products/index.html"], "without --markdown");
      assertHtml((await files())["products/index.html"], "without --markdown");

      await put(file, "[]");
      assert.equal((await cli("--dist", dist, "--paths", PATHS.join(","), "--actions", file)).code, 0, "an empty list needs no origin");
      assert.ok(!(await files())["products/index.html"].includes(ENDPOINT), "an empty list turns them off");
    });
  });

  test("a wrong command line exits 2 and a file that cannot be used exits 1, and dist stays as it is", async () => {
    await withDist(PAGES, async ({ tmp, dist, files }) => {
      const good = path.join(tmp, "good.json");
      await put(good, JSON.stringify(ACTIONS));
      const base = ["--dist", dist, "--paths", PATHS.join(",")];
      const args = [...base, "--site-origin", ORIGIN];
      assert.equal((await cli(args, "--markdown", "--actions", good)).code, 0);
      const before = await files();
      const refused = async (code, message, ...argv) => {
        const result = await cli(...argv);
        assert.equal(result.code, code, argv.flat().join(" "));
        assert.match(result.stderr, message);
        assert.deepEqual(await files(), before);
        return result.stderr;
      };

      for (const flags of [["--actions"], ["--actions", ""], ["--actions="], ["--actions", "--markdown"]]) {
        assert.match(await refused(2, /--actions needs a JSON file/, args, flags), /usage: .*\[--actions <file>\]/);
      }
      await refused(2, /unknown argument --action$/m, args, "--action", good);
      await refused(2, /unknown argument --action=x\.json$/m, args, "--action=x.json");

      const CONTENTS = {
        "not JSON": "[{", "empty": "", "not UTF-8": Buffer.from([0x5b, 0xff, 0x5d]), null: "null", "an object": "{}", "a string": '"x"',
        "a bad entry": "[{}]", "a page that is not enrolled": JSON.stringify([{ ...ACTION, path: "/catalog" }]),
        "an enrolled endpoint": JSON.stringify([{ ...ACTION, endpoint: OTHER }]),
      };
      for (const [what, content] of Object.entries(CONTENTS)) {
        const file = path.join(tmp, "bad.json");
        await put(file, content);
        assert.doesNotMatch(await refused(1, /action/i, args, "--actions", file), /^\s+at /m, what);
      }
      await refused(1, /cannot read the --actions file .*ENOENT/, args, "--actions", path.join(tmp, "missing.json"));
      await refused(1, /--site-origin/, base, "--actions", good);
      await refused(1, /https:/, base, "--site-origin", "http://shop.example", "--actions", good);

      const secret = path.join(tmp, "secret.env");
      await put(secret, "TOKEN=s3cret");
      assert.doesNotMatch(await refused(1, /not valid JSON/, args, "--actions", secret), /s3cret|TOKEN/);
    });
  });

  test("a page that cannot have its action exits 1 and says why", async () => {
    await withDist({ ...PAGES, [PAGE]: SMALL }, async ({ tmp, dist, files }) => {
      const file = path.join(tmp, "actions.json");
      await put(file, JSON.stringify(ACTIONS));
      const args = ["--dist", dist, "--paths", PATHS.join(","), "--site-origin", ORIGIN];
      assert.equal((await cli(args)).code, 0);
      const { code, stderr } = await cli(args, "--actions", file);
      assert.equal(code, 1);
      assert.match(stderr, /error\s+\/products: could not deliver the configured actions in compact HTML \(over_budget\)/);
      assert.deepEqual(Object.keys(await files()), ["pricing/index.html"]);
    });
  });

  test("parseArgs only names the file", () => {
    assert.equal(parseArgs(["--dist", "d", "--paths", "/a", "--actions", "a.json"]).actionsFile, "a.json");
    assert.equal(parseArgs(["--dist", "d", "--paths", "/a"]).actionsFile, undefined);
  });
});

test("README documents actions, and what nginx and Caddy do with them", async () => {
  const readme = await readFile(path.join(HERE, "README.md"), "utf8");
  const section = /^## Opt-in actions$([^]*?)^## /m.exec(readme)?.[1] ?? "";
  for (const text of ["--actions", "--site-origin", "exits `1`", "exits `2`", "htmlToMarkdown", "nginx", "Caddy", "compact HTML only"]) assert.ok(section.includes(text), text);
  const [json] = /```json\n([^]*?)```/.exec(section).slice(1);
  const example = JSON.parse(json);
  assert.deepEqual(prepareActions(example, { paths: PATHS }).paths, [PAGE]);
  assert.deepEqual(example.map(({ title, endpoint, fields }) => [title, endpoint, fields.map(({ name }) => name)]), [[ACTION.title, ENDPOINT, ["sku", "store"]]]);
  assert.ok(section.includes(`--paths ${PATHS.join(",")} `) && section.includes(`${ENDPOINT}?sku=desk&store=north`), "the commands match the example");

  assert.deepEqual(example[0].fields, ACTION.fields.slice(0, 2), "the documented fields are the two selects tested here");
  for (const [, target] of section.matchAll(/\]\(([^)#]+)[^)]*\)/g)) assert.ok(existsSync(path.resolve(HERE, target)), `${target} exists`);
});

describe("static actions: exposures", () => {
  const IDS = Object.freeze({ [ENDPOINT]: "check_stock" });
  const TS = "2026-12-24T12:00:00Z";
  const SHIPPING = { ...ACTION, title: "Check shipping", endpoint: "/api/shipping" };
  const exposure = (more) => ({
    schema: "marque.action.v1", ts: TS, environment: "production", adapter: "static", page: PAGE, action: "check_stock",
    stage: "exposure", reader: "Claude-User", format: "html", outcome: null, ...more,
  });
  const isAction = (event) => event.schema === "marque.action.v1";
  const NEGOTIATED = { markdown: true, markdownByAccept: true };

  /** Both handlers over `pages`. `ask()` gives the answer and the events it caused. */
  async function withCounted(pages, { analytics = {}, ...more }, fn) {
    const events = [];
    const collector = analytics && { now: () => TS, onEvent: (event) => { events.push(event); }, ...analytics };
    await withHandlers(pages, options({ actionIds: IDS, ...more, analytics: collector }), async (name, handle) => {
      const ask = async (r) => {
        events.length = 0;
        const res = await handle(r);
        return { text: await res.text(), headers: Object.fromEntries(res.headers), all: [...events], exposures: events.filter(isAction) };
      };
      await fn(name, ask, handle);
    });
  }

  test("both handlers count one exposure after the response event, in the format served", async () => {
    for (const more of [{}, { observeAgents: true }, { metrics: true }]) {
      await withCounted(PAGES, { ...NEGOTIATED, ...more }, async (name, ask) => {
        for (const [r, format, reader] of [[request(PAGE), "html", "Claude-User"], [request(PAGE, READER, MARKDOWN), "markdown", "Claude-User"], [request(PAGE, UNNAMED, MARKDOWN), "markdown", null]]) {
          for (const repeat of [r, r.clone()]) {
            const { text, all, exposures } = await ask(repeat);
            assert.ok(text.includes(ENDPOINT), name);
            assert.deepEqual(exposures, [exposure({ format, reader })], name);
            assert.deepEqual(validateAnalyticsEvent(exposures[0]), { ok: true });
            // A client that only its Accept names has no other event until agents are observed.
            assert.deepEqual(all.map(isAction), reader === null && !more.observeAgents ? [true] : [false, true], name);
          }
        }
      });
    }
  });

  test("without actionIds, analytics or actions everything is as it was", async () => {
    const collect = async (more) => {
      const found = {};
      await withCounted(PAGES, { ...NEGOTIATED, ...more }, async (name, ask) => {
        found[name] = [await ask(request(PAGE)), await ask(request(PAGE, READER, MARKDOWN))];
      });
      return found;
    };
    const plain = await collect({ actionIds: undefined });
    for (const actionIds of [null, {}, new Map(), [], "check_stock", { [ENDPOINT]: "Check Stock" }, { [ORIGIN + ENDPOINT]: "check_stock" }, { "/api/other": "other" }]) {
      assert.deepEqual(await collect({ actionIds }), plain, JSON.stringify(actionIds));
    }
    const pages = (found) => Object.values(found).flat().map(({ text, headers }) => [text, headers]);
    const on = await collect({});
    assert.deepEqual(pages(on), pages(plain));
    for (const [i, { all, exposures }] of Object.values(on).flat().entries()) {
      assert.equal(exposures.length, 1);
      assert.deepEqual(all.filter((event) => !isAction(event)), Object.values(plain).flat()[i].all);
    }
    for (const analytics of [null, { onEvent: undefined }]) {
      const off = await collect({ analytics });
      assert.deepEqual(pages(off), pages(plain));
      assert.ok(Object.values(off).flat().every(({ all }) => all.length === 0));
    }
    for (const actions of [undefined, []]) {
      assert.ok(Object.values(await collect({ actions })).flat().every(({ exposures }) => exposures.length === 0));
    }
  });

  test("the handler's own option replaces the one in analytics, also when it is empty", async () => {
    for (const [actionIds, want] of [[undefined, ["nested"]], [IDS, ["check_stock"]], [new Map([[ENDPOINT, "from-map"]]), ["from-map"]], [{}, []], [null, []]]) {
      await withCounted(PAGES, { actionIds, analytics: { actionIds: { [ENDPOINT]: "nested" } } }, async (name, ask) => {
        assert.deepEqual((await ask(request(PAGE))).exposures.map((event) => event.action), want, name);
      });
    }
  });

  test("only the actions Marque added count, never a form of the page's own", async () => {
    const actionIds = { ...IDS, "/api/shipping": "check-shipping", "/search": "search" };
    const own = '<form action="/search" method="get" aria-label="Search"><label>Query <input name="q" required></label><button>Search</button></form>';
    const relative = referenceForm().replace(`action="${ENDPOINT}"`, 'action="api/availability"');
    const absolute = referenceForm().replace(`action="${ENDPOINT}"`, `action="${ORIGIN}${ENDPOINT}"`);
    const cases = [
      [PROSE + own, ACTIONS, ["check_stock"]],
      [PROSE + own, [ACTION, SHIPPING], ["check-shipping", "check_stock"]],
      ...[referenceForm(), relative, absolute].flatMap((form) => [[PROSE + form, ACTIONS, []], [PROSE + form, [ACTION, SHIPPING], ["check-shipping"]]]),
    ];
    for (const [body, actions, want] of cases) {
      await withCounted({ ...PAGES, [PAGE]: framer({ body }) }, { ...NEGOTIATED, actions, actionIds }, async (name, ask) => {
        for (const headers of [{}, MARKDOWN]) {
          const { text, exposures } = await ask(request(PAGE, READER, headers));
          assert.ok(text.includes("api/availability"));
          assert.deepEqual(exposures.map((event) => event.action).sort(), want, `${name} ${body.slice(-400)}`);
        }
      });
    }
  });

  test("a <base>, page aliases and the environment change nothing about what counts", async () => {
    await withCounted({ ...PAGES, [PAGE]: framer({ head: `<base href="${ORIGIN}/">` }) }, { ...NEGOTIATED, analytics: { environment: "staging", pageAliases: { [PAGE]: "catalog" } } }, async (name, ask) => {
      for (const [headers, format] of [[{}, "html"], [MARKDOWN, "markdown"]]) {
        assert.deepEqual((await ask(request(PAGE, READER, headers))).exposures, [exposure({ page: "catalog", environment: "test", format })], name);
      }
    });
  });

  test("the original page never counts", async () => {
    await withCounted(PAGES, NEGOTIATED, async (name, ask) => {
      for (const r of [
        request(PAGE, CHROME), request(PAGE, "Googlebot/2.1"), request(`${PAGE}?a=1`), request(PAGE, READER, { cookie: "a=b" }), request(PAGE, READER, { "if-none-match": "*" }),
        request(PAGE, READER, { "cache-control": "no-cache" }), request(OTHER), new Request(ORIGIN + PAGE, { method: "HEAD", headers: { "user-agent": READER } }),
      ]) assert.deepEqual((await ask(r)).exposures, [], name);
    });
    await withCounted({ ...PAGES, [PAGE]: SMALL }, NEGOTIATED, async (name, ask) => {
      const { text, all } = await ask(request(PAGE));
      assert.equal(text, SMALL, name);
      assert.deepEqual(all.map(isAction), [false], name);
    });
  });

  test("internal requests are not counted, whoever makes them", async () => {
    const analytics = { internalHeaders: ["x-own"], isInternalSubrequest: (r) => r.headers.has("x-custom") };
    await withCounted(PAGES, { ...NEGOTIATED, analytics }, async (name, ask) => {
      for (const header of [...INTERNAL_SUBREQUEST_HEADERS, "x-own", "x-custom"]) {
        for (const r of [request(PAGE, READER, { [header]: "1" }), request(PAGE, UNNAMED, { ...MARKDOWN, [header]: "1" })]) assert.deepEqual((await ask(r)).all, [], `${name} ${header}`);
      }
    });
  });

  test("createDirHandler: a rebuilt folder is read again, and one it cannot judge counts nothing", async () => {
    await withDist(PAGES, async ({ dist, write }) => {
      const events = [];
      const build = (more) => generateStaticDir({ distDir: dist, ...options({ markdown: true, ...more }) });
      const handle = createDirHandler({ distDir: dist, paths: PATHS, ...NEGOTIATED, actionIds: { ...IDS, "/api/shipping": "check-shipping" }, analytics: (event) => { events.push(event); } });
      const counted = async (headers = {}) => {
        events.length = 0;
        const text = await (await handle(request(PAGE, READER, headers))).text();
        return [text, events.filter(isAction).map((event) => event.action).sort()];
      };
      const both = async () => [(await counted())[1], (await counted(MARKDOWN))[1]];
      await build();
      assert.deepEqual(await both(), [["check_stock"], ["check_stock"]]);
      await build({ actions: [ACTION, SHIPPING] });
      assert.deepEqual(await both(), [["check-shipping", "check_stock"], ["check-shipping", "check_stock"]]);
      await build({ actions: undefined });
      assert.deepEqual(await both(), [[], []]);

      // The page itself has such a section, so nothing tells whose the forms are.
      await write(PAGE, framer({ body: `${PROSE}<section data-marque-actions><h2>Actions</h2>${referenceForm()}</section>` }));
      await build({ actions: [ACTION, SHIPPING] });
      const [text] = await counted();
      assert.ok(text.includes("/api/shipping"));
      assert.deepEqual(await both(), [[], []]);

      // Without the original, the variant is served as before and not counted.
      await write(PAGE, PAGES[PAGE]);
      await build();
      const [before] = await counted();
      await rm(path.join(dist, PAGE.slice(1), "index.html"));
      const fresh = createDirHandler({ distDir: dist, paths: PATHS, actionIds: IDS, analytics: (event) => { events.push(event); } });
      events.length = 0;
      assert.equal(await (await fresh(request(PAGE))).text(), before);
      assert.deepEqual(events.map((event) => event.schema), ["marque.response.v1"]);
    });
  });

  test("createDirHandler: a file that cannot be read costs only that request, not every later one", async () => {
    await withDist(PAGES, async ({ dist, write }) => {
      const expected = { ...IDS, "/api/shipping": "check-shipping" };
      await generateStaticDir({ distDir: dist, ...options({ markdown: true, actions: [ACTION, SHIPPING] }) });
      const events = [];
      const handle = createDirHandler({ distDir: dist, paths: PATHS, ...NEGOTIATED, actionIds: expected, analytics: (event) => { events.push(event); } });
      const visit = async (headers) => {
        events.length = 0;
        const text = await (await handle(request(PAGE, READER, headers))).text();
        return { text, schemas: events.map((event) => event.schema), actions: events.filter(isAction).map((event) => event.action).sort() };
      };
      const formats = [{}, MARKDOWN];
      await rm(path.join(dist, PAGE.slice(1), "index.html"));
      const missing = [];
      for (const headers of formats) missing.push(await visit(headers));
      for (const { schemas } of missing) assert.deepEqual(schemas, ["marque.response.v1"], "served, and not counted");

      await write(PAGE, PAGES[PAGE]);
      for (const [i, headers] of formats.entries()) {
        const { text, actions } = await visit(headers);
        assert.equal(text, missing[i].text);
        assert.deepEqual(actions, Object.values(expected).sort(), "the same handler counts again");
      }
    });
  });

  test("createDirHandler: processingUs has no part of the work that finds which actions to count", async (t) => {
    await withDist(PAGES, async ({ dist }) => {
      await generateStaticDir({ distDir: dist, ...options() });
      const original = path.join(dist, PAGE.slice(1), "index.html");
      const events = [];
      const handle = createDirHandler({ distDir: dist, paths: PATHS, metrics: true, actionIds: IDS, analytics: (event) => { events.push(event); } });
      // A clock that moves 1 ms each time it is read, and 1 s when the original page is.
      let now = 10n ** 9n;
      let lookups = 0;
      const real = fsPromises.readFile;
      const clock = t.mock.method(process.hrtime, "bigint", () => (now += 1_000_000n));
      const reads = t.mock.method(fsPromises, "readFile", (file, ...rest) => {
        if (file === original) {
          lookups++;
          now += 10n ** 9n;
        }
        return real(file, ...rest);
      });
      syncBuiltinESMExports();
      try {
        await handle(request(PAGE));
        await handle(request(PAGE));
      } finally {
        reads.mock.restore();
        clock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(lookups, 1, "the original is read for the first visit only");
      assert.deepEqual(events.filter((event) => !isAction(event)).map((event) => event.metrics.processingUs), [1000, 1000]);
      assert.equal(events.filter(isAction).length, 2);
    });
  });

  test("no failure reaches the answer, and no endpoint, host or label reaches an event", async () => {
    const answers = [];
    await withCounted(PAGES, { ...NEGOTIATED, actionIds: undefined }, async (name, ask) => {
      const { text, headers } = await ask(request(PAGE));
      answers.push([text, headers]);
    });
    const throws = () => { throw new Error("sink"); };
    for (const more of [
      { analytics: { onEvent: throws } }, { analytics: { onEvent: async () => throws() } }, { analytics: { now: throws } },
      { analytics: { isInternalSubrequest: throws } }, { actionIds: { get [ENDPOINT]() { return throws(); } } },
    ]) {
      let i = 0;
      await withCounted(PAGES, { ...NEGOTIATED, ...more }, async (name, ask) => {
        const { text, headers } = await ask(request(PAGE));
        assert.deepEqual([text, headers], answers[i++], name);
      });
    }
    await withCounted(PAGES, NEGOTIATED, async (name, ask) => {
      const { all } = await ask(request(PAGE, READER, { ...MARKDOWN, "x-trace": "c4n4ry" }));
      assert.equal(all.length, 2);
      for (const secret of [ENDPOINT, ACTION.title, "shop.example", "c4n4ry", "Desk"]) assert.ok(!JSON.stringify(all).includes(secret), `${name} ${secret}`);
    });
  });

  test("buildVariants names the actions it added, by page", async () => {
    const read = async (p) => PAGES[p];
    assert.deepEqual((await buildVariants(options({ read, actions: [ACTION, SHIPPING] }))).deliveredActions, new Map([[PAGE, [ENDPOINT, "/api/shipping"]]]));
    assert.deepEqual((await buildVariants(options({ read, actions: undefined }))).deliveredActions, new Map());
  });
});
