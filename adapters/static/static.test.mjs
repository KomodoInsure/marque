// Static adapter: shared Kestrel acceptance suite plus install-path, pruning,
// fallback and snippet-parity checks. Every filesystem test works in
// os.tmpdir() and removes its folder in `finally`.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { EVENT_EXTENDED_KEYS, parseEventLine, validateAnalyticsEvent, validateEvent } from "../../analytics/index.mjs";
import { aggregateStream } from "../../cli/report.mjs";
import * as core from "../../core/index.mjs";
import { AGENT_PATTERN_SOURCE } from "../../core/agents.mjs";
import { inspectHtml } from "../../core/html.mjs";
import { READER_PATTERN_FLAGS, READER_PATTERN_SOURCE, UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";
import { makeRequest, registerAcceptanceSuite } from "../../integration/acceptance/harness.mjs";
import { ENROLLED_PAGES, NON_READER_USER_AGENTS, STALE_HEADERS, USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import { MIGRATION_HTML, PRICING_HTML, APP_HTML } from "../../integration/site/pages.mjs";
import {
  CONDITIONAL_HEADERS, buildVariants, createDirHandler, createHandleRequest, generateStaticDir, isSiteOrigin, markdownVariantPath,
  selectVariant, variantPath, variantResponse,
} from "./index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// Independent of core and index.mjs: the snippets and selectVariant must refuse
// every one of these (core's UNSAFE_REQUEST_HEADERS carries them at runtime).
const FRAMEWORK_HEADERS = [
  "rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch",
  "next-action", "x-nextjs-data", "x-middleware-subrequest",
];
const BUILD = path.join(HERE, "build.mjs");
const run = promisify(execFile);
const READER_UA = USER_AGENTS.readers["Claude-User"];
const BROWSER_UA = USER_AGENTS.browsers.Chrome;

const OLD_LIMIT = "Plan limit: SSO and audit logs are available on Team and above only.";
const NEW_LIMIT = "Plan limit: SSO is available on Starter and above; audit logs require Team.";

// ---------------------------------------------------------------------------
// 1. Shared acceptance suite

registerAcceptanceSuite({
  name: "static",
  // The build reads each enrolled page from the site's own URL, as a real deploy would.
  createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream, origin: ORIGIN_URL }),
  checkUpstreamResponses: false,
  prebuilt: true,
});

// ---------------------------------------------------------------------------
// helpers

async function withTmp(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "marque-static-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function cli(dist, paths, flags = []) {
  try {
    const { stdout, stderr } = await run(process.execPath, [BUILD, "--dist", dist, "--paths", paths.join(","), ...flags]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function put(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, "utf8");
}

function jsonLd(html) {
  return [...html.matchAll(/<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => JSON.parse(m[1]));
}

function assertVariantFacts(html, p, { planLimits = ENROLLED_PAGES[p].planLimits } = {}) {
  const page = ENROLLED_PAGES[p];
  for (const text of [page.title, page.canonical, ...page.facts, ...planLimits, ...page.links]) {
    assert.ok(html.includes(text), `${p} kept: ${text}`);
  }
  for (const text of page.bloat) assert.ok(!html.includes(text), `${p} removed: ${text}`);
  assert.doesNotMatch(html, /<style\b/i);
  assert.deepEqual(jsonLd(html), [page.jsonLd]);
}

const req = (p, ua, headers = {}, method = "GET") =>
  new Request(ORIGIN_URL + p, { method, headers: { ...(ua === undefined ? {} : { "user-agent": ua }), ...headers } });

async function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) out.push(path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join("/"));
  }
  return out.sort();
}

function assertVariantHeaders(response, { type = "text/html", vary = "Accept-Encoding, User-Agent", robots = "noindex" } = {}) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), `${type}; charset=utf-8`);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("vary"), vary);
  assert.equal(response.headers.get("x-robots-tag"), robots);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  for (const name of [...STALE_HEADERS, "vercel-cdn-cache-control", "set-cookie"]) {
    assert.equal(response.headers.has(name), false, `stale header ${name}`);
  }
}

// ---------------------------------------------------------------------------
// 2. Install path: real CLI, twice, against a tmp dist/

describe("static: install path with the Kestrel source pages", () => {
  test("run 1 generates; run 2 rewrites the changed restriction and deletes the removed path", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      const pricingSrc = path.join(dist, "pricing", "index.html");
      await put(pricingSrc, PRICING_HTML);
      await put(path.join(dist, "guides", "migration.html"), MIGRATION_HTML); // the <path>.html layout
      await put(path.join(dist, "app", "index.html"), APP_HTML); // not enrolled: must never be touched

      // Run 1
      const r1 = await cli(dist, ENROLLED_PATHS);
      assert.equal(r1.code, 0, r1.stderr);
      assert.match(r1.stdout, /2 generated, 0 pruned, 0 errors/);
      assert.deepEqual(await listFiles(path.join(dist, "_marque")), ["guides/migration/index.html", "pricing/index.html"]);

      const pricing1 = await readFile(path.join(dist, "_marque/pricing/index.html"), "utf8");
      assertVariantFacts(pricing1, "/pricing");
      assert.ok(pricing1.includes(OLD_LIMIT));
      assert.ok(pricing1.includes('<link rel="canonical" href="https://kestrel.example/pricing">'));
      for (const price of ["$0/mo", "$19/seat/mo", "$49/seat/mo"]) assert.ok(pricing1.includes(price), price);
      assert.ok(!pricing1.includes("$15/seat/mo"), "stale commented price stays out");
      assertVariantFacts(await readFile(path.join(dist, "_marque/guides/migration/index.html"), "utf8"), "/guides/migration");
      assert.equal(await readFile(path.join(dist, "app/index.html"), "utf8"), APP_HTML);
      assert.equal(await readFile(pricingSrc, "utf8"), PRICING_HTML, "source untouched");

      // Run 2: changed plan restriction, /guides/migration un-enrolled.
      assert.equal(PRICING_HTML.split(OLD_LIMIT).length, 2, "fixture has the restriction once");
      await put(pricingSrc, PRICING_HTML.replace(OLD_LIMIT, NEW_LIMIT));
      const r2 = await cli(dist, ["/pricing"]);
      assert.equal(r2.code, 0, r2.stderr);
      assert.match(r2.stdout, /pruned\s+\/guides\/migration/);
      assert.match(r2.stdout, /1 generated, 1 pruned, 0 errors/);

      const pricing2 = await readFile(path.join(dist, "_marque/pricing/index.html"), "utf8");
      assert.ok(pricing2.includes(NEW_LIMIT), "new restriction written");
      assert.ok(!pricing2.includes(OLD_LIMIT), "old restriction gone");
      assertVariantFacts(pricing2, "/pricing", { planLimits: [NEW_LIMIT] });
      assert.equal(existsSync(path.join(dist, "_marque/guides/migration/index.html")), false, "removed variant deleted");
      assert.equal(existsSync(path.join(dist, "_marque/guides")), false, "empty folder pruned");
      assert.deepEqual(await listFiles(path.join(dist, "_marque")), ["pricing/index.html"]);
      assert.ok(existsSync(path.join(dist, "guides/migration.html")), "original page untouched");

      // Served the way nginx/Caddy would serve it.
      const serve = createDirHandler({ distDir: dist, paths: ["/pricing"] });
      const reader = await serve(req("/pricing", READER_UA));
      assertVariantHeaders(reader);
      const readerHtml = await reader.text();
      assert.ok(readerHtml.includes(NEW_LIMIT) && !readerHtml.includes(OLD_LIMIT));
      const browser = await serve(req("/pricing", BROWSER_UA));
      assert.equal(browser.headers.get("cache-control"), "public, max-age=300");
      assert.equal(await browser.text(), PRICING_HTML.replace(OLD_LIMIT, NEW_LIMIT));
      const migration = await serve(req("/guides/migration", READER_UA));
      assert.equal(await migration.text(), MIGRATION_HTML, "un-enrolled path: original page");
      assert.equal((await serve(req("/_marque/pricing/index.html", READER_UA))).status, 404, "no public variant URL");
    });
  });

  test("run 2 with a broken source deletes the old variant, exits 1, and readers get the original", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      await put(path.join(dist, "guides", "migration", "index.html"), MIGRATION_HTML);
      assert.equal((await cli(dist, ENROLLED_PATHS)).code, 0);
      assert.ok(existsSync(path.join(dist, "_marque/guides/migration/index.html")));

      // Unoptimizable source (unterminated <script>: core refuses to transform it).
      const broken = MIGRATION_HTML.replace("</body>", "<script>var x = 1;");
      assert.equal(core.optimizeHtml(broken), broken, "fixture: core cannot optimize it");
      await put(path.join(dist, "guides", "migration", "index.html"), broken);
      const r2 = await cli(dist, ENROLLED_PATHS);
      assert.equal(r2.code, 1);
      assert.match(r2.stderr, /error\s+\/guides\/migration/);
      assert.equal(existsSync(path.join(dist, "_marque/guides/migration/index.html")), false, "stale variant deleted");
      assert.ok(existsSync(path.join(dist, "_marque/pricing/index.html")), "healthy page still built");

      const serve = createDirHandler({ distDir: dist, paths: ENROLLED_PATHS });
      const res = await serve(req("/guides/migration", READER_UA));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "public, max-age=300", "original page, not a variant");
      assert.equal(await res.text(), broken);

      // Missing source: same guarantee.
      await rm(path.join(dist, "pricing"), { recursive: true });
      const r3 = await cli(dist, ENROLLED_PATHS);
      assert.equal(r3.code, 1);
      assert.match(r3.stderr, /\/pricing: source page is missing/);
      assert.deepEqual(await listFiles(path.join(dist, "_marque")), []);
      assert.equal(existsSync(path.join(dist, "_marque")), false, "empty _marque removed");
      assert.equal((await serve(req("/pricing", READER_UA))).status, 404, "no page, no variant");
    });
  });

  test("a variant deleted on disk falls back to the original page, never a 404", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      const result = await generateStaticDir({ distDir: dist, paths: ["/pricing"] });
      assert.deepEqual(result.errors, []);
      await rm(path.join(dist, "_marque"), { recursive: true });
      const res = await createDirHandler({ distDir: dist, paths: ["/pricing"] })(req("/pricing", READER_UA));
      assert.equal(res.status, 200);
      assert.equal(await res.text(), PRICING_HTML);
    });
  });

  test("stray and temp files under _marque are removed; non-enrolled files are never read or written", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing.html"), PRICING_HTML);
      await put(path.join(dist, "_marque/old-page/index.html"), "<p>stale</p>");
      await put(path.join(dist, "_marque/pricing/index.html.marque-tmp-1-2"), "partial");
      await put(path.join(dist, "_marque/notes.txt"), "stray");
      const result = await generateStaticDir({ distDir: dist, paths: ["/pricing"] });
      assert.deepEqual(result.generated, ["/pricing"]);
      assert.ok(result.pruned.includes("/old-page"));
      assert.deepEqual(await listFiles(path.join(dist, "_marque")), ["pricing/index.html"]);
    });
  });

  test("direct /_marque/** requests are 404, including private and enrolled names", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      await put(path.join(dist, "account", "index.html"), "<p>private</p>");
      assert.deepEqual((await generateStaticDir({ distDir: dist, paths: ["/pricing"] })).errors, []);
      // A file sitting where a variant for a private page would be must still not be reachable.
      await put(path.join(dist, "_marque/account/index.html"), "<p>private</p>");
      const serve = createDirHandler({ distDir: dist, paths: ["/pricing"] });
      for (const p of ["/_marque", "/_marque/", "/_marque/account", "/_marque/account/index.html",
        "/_marque/pricing", "/_marque/pricing/index.html",
        // Case variants reach the same folder on macOS/Windows filesystems; dot and
        // double-slash forms normalise to it. Live Caddy served the variant for
        // //_marque/, /./_marque/ and /x/../_marque/ before the path matcher fix.
        "/_MARQUE/pricing", "/_Marque/pricing/index.html", "/_MARQUE/account",
        "//_marque/pricing/index.html", "/x/../_marque/pricing/index.html", "/./_marque/pricing"]) {
        for (const ua of [READER_UA, BROWSER_UA]) {
          const res = await serve(req(p, ua));
          assert.equal(res.status, 404, `${p} ${ua}`);
          assert.ok(!(await res.text()).includes("private"));
        }
      }
    });
    assert.match(nginx, /location \^~ \/_marque\/ \{[^}]*\binternal;/, "nginx: internal");
    assert.match(nginx, /location ~\* \^\/_marque\(\?:\/\|\$\) \{\s*return 404;\s*\}/, "nginx: case-insensitive 404");
    // Caddy's path matcher is case-insensitive and cleans the path; startsWith on
    // orig_uri.path was neither, and live Caddy served //_marque/... publicly.
    assert.match(caddy, /@marque_direct path \/_marque \/_marque\/\*/);
    assert.ok(!caddy.includes("startsWith"), "caddy: no raw-prefix /_marque check");
    assert.match(caddy, /route \{[\s\S]*?respond @marque_direct 404[\s\S]*?rewrite @marque /, "caddy: 404 before rewrite");
  });

  test("non-UTF-8 source is rejected and its previous variant removed", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      const src = path.join(dist, "pricing", "index.html");
      await put(src, PRICING_HTML);
      assert.deepEqual((await generateStaticDir({ distDir: dist, paths: ["/pricing"] })).generated, ["/pricing"]);
      assert.ok(existsSync(path.join(dist, "_marque/pricing/index.html")));

      // Latin-1 bytes (0xA3 = £) are invalid UTF-8.
      const latin1 = Buffer.from(PRICING_HTML.replace("$19", "\u00a319"), "latin1");
      assert.ok(latin1.includes(0xa3));
      await writeFile(src, latin1);
      const result = await generateStaticDir({ distDir: dist, paths: ["/pricing"] });
      assert.deepEqual(result.generated, []);
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0].reason, /not valid UTF-8/);
      assert.equal(existsSync(path.join(dist, "_marque/pricing/index.html")), false, "stale variant removed");
      assert.equal(existsSync(path.join(dist, "_marque")), false);
      const res = await createDirHandler({ distDir: dist, paths: ["/pricing"] })(req("/pricing", READER_UA));
      assert.equal(res.headers.get("cache-control"), "public, max-age=300", "original page");
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), latin1);
    });
  });

  test("CLI rejects bad arguments and unsafe paths", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing.html"), PRICING_HTML);
      const missingDist = await run(process.execPath, [BUILD, "--paths", "/pricing"]).catch((e) => e);
      assert.equal(missingDist.code, 2);
      const bad = await cli(dist, ["/pricing", "/../etc/passwd", "/_marque/x", "pricing", "/a?b=1"]);
      assert.equal(bad.code, 1);
      assert.match(bad.stdout, /1 generated, 0 pruned, 4 errors/);
      assert.deepEqual(await listFiles(path.join(dist, "_marque")), ["pricing/index.html"]);
    });
  });
});

describe("static: CLI entry point through symlinks", () => {
  async function pricingDist(tmp) {
    const dist = path.join(tmp, "dist");
    await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
    return dist;
  }

  function node(args, cwd) {
    return spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
  }

  async function assertPricingBuilt(r, dist) {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /generated \/pricing/);
    assert.match(r.stdout, /1 generated, 0 pruned, 0 errors/);
    assert.deepEqual(await listFiles(path.join(dist, "_marque")), ["pricing/index.html"]);
    const html = await readFile(path.join(dist, "_marque/pricing/index.html"), "utf8");
    assertVariantFacts(html, "/pricing");
    // Same bytes as the CLI run directly by its real path.
    const directDist = path.join(path.dirname(dist), "direct-dist");
    await put(path.join(directDist, "pricing", "index.html"), PRICING_HTML);
    const direct = node([BUILD, "--dist", directDist, "--paths", "/pricing"], path.dirname(dist));
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(html, await readFile(path.join(directDist, "_marque/pricing/index.html"), "utf8"));
  }

  test("a symlink to build.mjs runs the build", async () => {
    await withTmp(async (tmp) => {
      const dist = await pricingDist(tmp);
      const link = path.join(tmp, "marque-build.mjs");
      symlinkSync(BUILD, link);
      await assertPricingBuilt(node([link, "--dist", dist, "--paths", "/pricing"], tmp), dist);
    });
  });

  test("build.mjs inside a symlinked directory runs the build", async () => {
    await withTmp(async (tmp) => {
      const dist = await pricingDist(tmp);
      const dirLink = path.join(tmp, "static-link");
      symlinkSync(HERE, dirLink, "dir");
      await assertPricingBuilt(node([path.join(dirLink, "build.mjs"), "--dist", dist, "--paths", "/pricing"], tmp), dist);
    });
  });

  test("importing build.mjs does not run main()", async () => {
    const mod = await import(pathToFileURL(BUILD).href);
    assert.equal(typeof mod.main, "function");
    assert.equal(mod.isMainModule(), false, "this test file is the entry point, not build.mjs");
    await withTmp(async (tmp) => {
      const dist = await pricingDist(tmp);
      const importer = path.join(tmp, "importer.mjs");
      await writeFile(importer, `const m = await import(${JSON.stringify(pathToFileURL(BUILD).href)});\n` +
        "console.log(typeof m.main, m.isMainModule());\n", "utf8");
      const r = node([importer, "--dist", dist, "--paths", "/pricing"], tmp);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, "function false\n", "no build output");
      assert.equal(existsSync(path.join(dist, "_marque")), false, "nothing generated");

      // node -e has no process.argv[1]: importing must neither throw nor build.
      const e = node(["-e", `import(${JSON.stringify(pathToFileURL(BUILD).href)}).then((m) => console.log(m.isMainModule()))`], tmp);
      assert.equal(e.status, 0, e.stderr);
      assert.equal(e.stdout, "false\n");
      assert.equal(existsSync(path.join(dist, "_marque")), false, "nothing generated");
    });
  });
});

// ---------------------------------------------------------------------------
// 3. buildVariants and createHandleRequest safety

describe("static: build validation and fallback", () => {
  test("buildVariants rejects missing/non-200/ineligible/unoptimizable pages and prunes their old variants", async () => {
    const store = new Map([["/pricing", "old"], ["/guides/migration", "old"], ["/gone", "old"], ["/broken", "old"], ["/private", "old"], ["/404", "old"]]);
    const sources = {
      "/pricing": () => fetchOrigin(makeRequest({ path: "/pricing" })),
      "/guides/migration": () => MIGRATION_HTML,
      "/broken": () => "<p>unterminated <script>",
      "/private": () => fetchOrigin(makeRequest({ path: "/account" })),
      "/404": () => fetchOrigin(makeRequest({ path: "/nope" })),
    };
    const result = await buildVariants({
      paths: ["/pricing", "/guides/migration", "/broken", "/private", "/404"],
      read: async (p) => (sources[p] ? sources[p]() : null),
      write: (p, html) => store.set(p, html),
      remove: (p) => store.delete(p),
      listExisting: () => [...store.keys()],
    });
    assert.deepEqual(result.generated, ["/pricing", "/guides/migration"]);
    assert.deepEqual(result.errors.map((e) => e.path), ["/broken", "/private", "/404"]);
    assert.match(result.errors[2].reason, /404/);
    assert.deepEqual(result.pruned, ["/gone"]);
    assert.deepEqual([...store.keys()].sort(), ["/guides/migration", "/pricing"]);
    assertVariantFacts(store.get("/pricing"), "/pricing");
  });

  test("buildVariants removes the old variant when the write fails", async () => {
    const store = new Map([["/pricing", "old"]]);
    const result = await buildVariants({
      paths: ["/pricing"],
      read: async () => PRICING_HTML,
      write: () => { throw new Error("disk full"); },
      remove: (p) => store.delete(p),
      listExisting: () => [...store.keys()],
    });
    assert.deepEqual(result.generated, []);
    assert.match(result.errors[0].reason, /disk full/);
    assert.equal(store.size, 0);
  });

  test("createHandleRequest drops a variant whose build failed and serves the origin", async () => {
    let failMigration = true;
    const upstream = async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/guides/migration" && failMigration) return new Response("boom", { status: 500 });
      return fetchOrigin(request);
    };
    const handle = await createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    failMigration = false; // origin recovers after the build: still no variant until the next build
    assert.deepEqual([...handle.variants.keys()], ["/pricing"]);
    assert.equal(handle.errors[0].path, "/guides/migration");

    const res = await handle(req("/guides/migration", READER_UA));
    const expected = await fetchOrigin(req("/guides/migration", READER_UA));
    assert.equal(res.headers.get("cache-control"), expected.headers.get("cache-control"));
    assert.equal(await res.text(), await expected.text());

    const ok = await handle(req("/pricing", READER_UA));
    assertVariantHeaders(ok);
    assertVariantFacts(await ok.text(), "/pricing");
  });

  test("createHandleRequest never serves a variant when the build sees only ineligible pages", async () => {
    const upstream = async (request) => {
      const r = await fetchOrigin(request);
      const headers = new Headers(r.headers);
      headers.set("set-cookie", "a=b");
      return new Response(await r.text(), { status: r.status, headers });
    };
    const handle = await createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    assert.equal(handle.variants.size, 0);
    const res = await handle(req("/pricing", READER_UA));
    assert.ok(res.headers.has("set-cookie"), "passthrough");
  });
});

// ---------------------------------------------------------------------------
// 4. Serving-time edge paths: every branch a request can take after the build

describe("static: createDirHandler serving paths", () => {
  const VARIANT = "_marque/pricing/index.html";

  // A built dist/ with /pricing enrolled, plus its handler.
  async function withDist(fn) {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      assert.deepEqual((await generateStaticDir({ distDir: dist, paths: ["/pricing"] })).errors, []);
      await fn({ dist, variant: path.join(dist, VARIANT), serve: createDirHandler({ distDir: dist, paths: ["/pricing"] }) });
    });
  }

  async function assertOriginal(res, label, body = PRICING_HTML) {
    assert.equal(res.status, 200, label);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8", label);
    assert.equal(res.headers.get("cache-control"), "public, max-age=300", label);
    assert.equal(res.headers.has("x-robots-tag"), false, label);
    assert.equal(await res.text(), body, label);
  }

  test("missing variant, original present: 200 original", async () => {
    await withDist(async ({ variant, serve }) => {
      assertVariantHeaders(await serve(req("/pricing", READER_UA)));
      await rm(variant);
      await assertOriginal(await serve(req("/pricing", READER_UA)), "variant file missing");
      await rm(path.dirname(variant), { recursive: true });
      await assertOriginal(await serve(req("/pricing", READER_UA)), "variant folder missing");
    });
  });

  test("variant path is a directory: 200 original", async () => {
    await withDist(async ({ variant, serve }) => {
      await rm(variant);
      await mkdir(variant);
      await assertOriginal(await serve(req("/pricing", READER_UA)), "directory");
    });
  });

  // Root and Windows ignore mode bits, so the read would succeed there.
  const noModeBits = process.platform === "win32" || process.getuid?.() === 0;

  test("variant exists but cannot be read: 200 original", { skip: noModeBits }, async () => {
    await withDist(async ({ variant, serve }) => {
      await chmod(variant, 0o000);
      await assert.rejects(readFile(variant), { code: "EACCES" });
      await assertOriginal(await serve(req("/pricing", READER_UA)), "EACCES");
    });
  });

  test("original exists but cannot be read: the read error rejects, it is not turned into a 404", { skip: noModeBits }, async () => {
    await withDist(async ({ dist, variant, serve }) => {
      await rm(variant);
      await chmod(path.join(dist, "pricing", "index.html"), 0o000);
      await assert.rejects(serve(req("/pricing", READER_UA)), { code: "EACCES" });
    });
  });

  test("missing variant and missing original: 404 for readers and browsers", async () => {
    await withDist(async ({ dist, serve }) => {
      await rm(path.join(dist, "_marque"), { recursive: true });
      await rm(path.join(dist, "pricing"), { recursive: true });
      for (const ua of [READER_UA, BROWSER_UA]) {
        const res = await serve(req("/pricing", ua));
        assert.equal(res.status, 404, ua);
        assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8", ua);
        assert.equal(await res.text(), "Not found", ua);
      }
    });
  });

  test("reader HEAD: 200 with the original's headers and no body, never the variant", async () => {
    await withDist(async ({ serve }) => {
      const res = await serve(req("/pricing", READER_UA, {}, "HEAD"));
      assert.equal(res.body, null);
      await assertOriginal(res, "HEAD", "");
    });
  });

  test("reader GET with a query, credentials, Cache-Control or a conditional: 200 original while the variant exists", async () => {
    await withDist(async ({ variant, serve }) => {
      for (const [p, headers] of [
        ["/pricing?plan=team", {}],
        ["/pricing", { cookie: "kestrel_session=abc" }],
        ["/pricing", { cookie: "" }], // present but empty still counts
        ["/pricing", { "cache-control": "no-cache" }],
        ["/pricing", { "cache-control": "no-transform" }],
        ["/pricing", { "if-none-match": '"pricing-v3"' }],
      ]) {
        await assertOriginal(await serve(req(p, READER_UA, headers)), `${p} ${JSON.stringify(headers)}`);
      }
      assert.ok(existsSync(variant));
      assertVariantHeaders(await serve(req("/pricing", READER_UA)));
    });
  });
});

describe("static: createHandleRequest keeps building and serving separate", () => {
  test("a configured path without a variant gets the upstream Response for the same Request, untouched", async () => {
    let building = true;
    const served = [];
    const upstream = async (request) => {
      if (building) return new URL(request.url).pathname === "/pricing" ? fetchOrigin(request) : new Response("boom", { status: 500 });
      const response = await fetchOrigin(request);
      served.push({ request, response });
      return response;
    };
    const handle = await createHandleRequest({ paths: ENROLLED_PATHS, upstream, origin: ORIGIN_URL });
    building = false;
    assert.equal(handle.variants.has("/guides/migration"), false);
    assert.deepEqual(handle.errors.map((e) => e.path), ["/guides/migration"]);

    const request = req("/guides/migration", READER_UA);
    assert.equal(core.shouldOptimize(request, ENROLLED_PATHS), true, "fixture: eligible, only the variant is missing");
    const res = await handle(request);
    assert.equal(served.length, 1);
    assert.equal(served[0].request, request, "the reader's own Request object");
    assert.equal(res, served[0].response, "the upstream's own Response object");
    assert.equal(await res.text(), MIGRATION_HTML);
  });

  test("the build reads each path once, before the handler exists, and never as a reader", async () => {
    const calls = [];
    const upstream = async (request) => {
      calls.push(request);
      return fetchOrigin(request);
    };
    const handle = await createHandleRequest({ paths: ENROLLED_PATHS, upstream, origin: ORIGIN_URL });
    assert.deepEqual(calls.map((r) => r.url), ENROLLED_PATHS.map((p) => ORIGIN_URL + p));
    for (const r of calls) assert.equal(core.isReader(r.headers.get("user-agent")), false, "a build fetch must not look like reader traffic");

    calls.length = 0;
    for (const p of ENROLLED_PATHS) assertVariantHeaders(await handle(req(p, READER_UA)));
    assert.equal(calls.length, 0, "variants are served without upstream");
    await (await handle(req("/pricing", BROWSER_UA))).text();
    assert.equal(calls.length, 1, "a passthrough costs exactly one upstream call and no rebuild");
  });

  test("an upstream failure while serving rejects with the same error", async () => {
    const boom = new Error("origin down");
    let down = false;
    const handle = await createHandleRequest({
      paths: ENROLLED_PATHS,
      upstream: async (request) => { if (down) throw boom; return fetchOrigin(request); },
    });
    down = true;
    await assert.rejects(handle(req("/pricing?plan=team", READER_UA)), (e) => e === boom);
    assertVariantHeaders(await handle(req("/pricing", READER_UA)));
  });

  test("serving from dist/ never builds: requests leave the folder exactly as they found it", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      const serve = createDirHandler({ distDir: dist, paths: ["/pricing"] });
      for (let i = 0; i < 2; i++) assert.equal(await (await serve(req("/pricing", READER_UA))).text(), PRICING_HTML);
      assert.deepEqual(await listFiles(dist), ["pricing/index.html"], "no variant written on request");

      await generateStaticDir({ distDir: dist, paths: ["/pricing"] });
      const changed = PRICING_HTML.replace(OLD_LIMIT, NEW_LIMIT);
      await put(path.join(dist, "pricing", "index.html"), changed);
      assert.ok((await (await serve(req("/pricing", READER_UA))).text()).includes(OLD_LIMIT), "variant changes only when the build runs");
      await generateStaticDir({ distDir: dist, paths: ["/pricing"] });
      assert.ok((await (await serve(req("/pricing", READER_UA))).text()).includes(NEW_LIMIT));
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Request bypasses: viewer credentials, Poppy, preview, framework/RSC

const BYPASS_HEADERS = {
  cookie: "kestrel_session=abc",
  authorization: "Bearer t",
  "proxy-authorization": "Basic dA==",
  range: "bytes=0-10",
  "if-range": '"pricing-v3"',
  "poppy-session": "opaque",
  "x-preview": "1",
  "x-preview-token": "t",
  "x-draft-mode": "1",
  "x-vercel-protection-bypass": "t",
  "x-prerender-revalidate": "t",
  "cf-access-jwt-assertion": "jwt",
  rsc: "1",
  "next-router-state-tree": "%5B%5D",
  "next-router-prefetch": "1",
  "next-action": "abc",
  "x-nextjs-data": "1",
  "x-middleware-subrequest": "middleware",
  "cache-control": "max-age=0",
  // Conditionals: live nginx and Caddy answered `If-None-Match: *` with 304 and
  // `If-Match` with 412 against the variant file. The original must answer them.
  "if-none-match": "*",
  "if-match": '"x"',
  "if-modified-since": "Sun, 20 Dec 2037 23:00:00 GMT",
  "if-unmodified-since": "Sun, 20 Dec 2000 23:00:00 GMT",
};

describe("static: bypass headers fall back to the origin", () => {
  let handle;
  const handler = async () => (handle ??= await createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin }));

  test("selectVariant baseline", () => {
    assert.equal(selectVariant(req("/pricing", READER_UA), ENROLLED_PATHS), "/_marque/pricing/index.html");
    assert.equal(selectVariant(req("/guides/migration", READER_UA), ENROLLED_PATHS), "/_marque/guides/migration/index.html");
    assert.equal(selectVariant(req("/pricing", BROWSER_UA), ENROLLED_PATHS), null);
    assert.equal(selectVariant(req("/pricing?x=1", READER_UA), ENROLLED_PATHS), null);
    assert.equal(selectVariant(req("/pricing", READER_UA, {}, "HEAD"), ENROLLED_PATHS), null);
    assert.equal(selectVariant(req("/app", READER_UA), ENROLLED_PATHS), null);
    assert.equal(selectVariant(null, ENROLLED_PATHS), null);
  });

  test("every core.UNSAFE_REQUEST_HEADERS entry disables selectVariant and the handler", async () => {
    assert.ok(UNSAFE_REQUEST_HEADERS.length > 0);
    for (const name of UNSAFE_REQUEST_HEADERS) {
      const request = req("/pricing", READER_UA, { [name]: "1" });
      assert.equal(selectVariant(request, ENROLLED_PATHS), null, name);
      const res = await (await handler())(request);
      assert.equal(res.headers.get("cache-control"), "public, max-age=300", name);
      assert.equal(await res.text(), PRICING_HTML, name);
    }
  });

  test("every CONDITIONAL_HEADERS entry disables selectVariant and the dir handler", async () => {
    assert.deepEqual([...CONDITIONAL_HEADERS].sort(), ["if-match", "if-modified-since", "if-none-match", "if-unmodified-since"]);
    for (const name of CONDITIONAL_HEADERS) assert.ok(name in BYPASS_HEADERS, name);
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      assert.deepEqual((await generateStaticDir({ distDir: dist, paths: ["/pricing"] })).errors, []);
      const serve = createDirHandler({ distDir: dist, paths: ["/pricing"] });
      for (const name of CONDITIONAL_HEADERS) {
        const request = req("/pricing", READER_UA, { [name]: BYPASS_HEADERS[name] });
        assert.equal(selectVariant(request, ["/pricing"]), null, name);
        const res = await serve(request);
        assert.equal(res.headers.get("cache-control"), "public, max-age=300", name);
        assert.equal(await res.text(), PRICING_HTML, name);
      }
    });
  });

  test("malformed quoted Cache-Control still bypasses (nginx and Caddy check presence only)", async () => {
    const value = 'ext="unclosed, no-transform';
    assert.equal(selectVariant(req("/pricing", READER_UA, { "cache-control": value }), ENROLLED_PATHS), null);
    const res = await (await handler())(req("/pricing", READER_UA, { "cache-control": value }));
    assert.equal(await res.text(), PRICING_HTML);
  });

  test("bare ? is no query (variant); ?plan=team passes through", async () => {
    const bare = req("/pricing?", READER_UA);
    assert.equal(new URL(bare.url).search, "", "fixture: WHATWG URL drops the bare ?");
    assert.equal(selectVariant(bare, ENROLLED_PATHS), "/_marque/pricing/index.html");
    const variant = await (await handler())(req("/pricing?", READER_UA));
    assertVariantHeaders(variant);
    assertVariantFacts(await variant.text(), "/pricing");

    const withQuery = req("/pricing?plan=team", READER_UA);
    assert.equal(selectVariant(withQuery, ENROLLED_PATHS), null);
    const res = await (await handler())(withQuery);
    const expected = await fetchOrigin(req("/pricing?plan=team", READER_UA));
    assert.deepEqual([...res.headers], [...expected.headers]);
    assert.equal(await res.text(), await expected.text());
  });

  for (const [name, value] of Object.entries(BYPASS_HEADERS)) {
    test(name, async () => {
      const request = req("/pricing", READER_UA, { [name]: value });
      assert.equal(selectVariant(request, ENROLLED_PATHS), null);
      const res = await (await handler())(request);
      const expected = await fetchOrigin(req("/pricing", READER_UA, { [name]: value }));
      assert.deepEqual([...res.headers], [...expected.headers]);
      assert.equal(await res.text(), await expected.text());
    });
  }
});

// ---------------------------------------------------------------------------
// 6. Snippet parity with core

const nginx = await readFile(path.join(HERE, "nginx.conf"), "utf8");
const caddy = await readFile(path.join(HERE, "Caddyfile"), "utf8");
const caddyAnalytics = await readFile(path.join(HERE, "Caddyfile.analytics"), "utf8");

function nginxRegex() {
  const m = nginx.match(/map \$http_user_agent \$marque_ua \{[^}]*?"~\*([^"]+)"\s+1;/);
  assert.ok(m, "nginx.conf has the reader map");
  return new RegExp(m[1], "i");
}

function caddyRegex() {
  const m = caddy.match(/header_regexp User-Agent `\(\?i\)([^`]+)`/);
  assert.ok(m, "Caddyfile has the reader header_regexp");
  return new RegExp(m[1], "i");
}

/** A PCRE from nginx.conf as a RegExp: \\z is JS $ without the m flag. */
const pcre = (source, flags) => new RegExp(source.replace(/\\z$/, "$"), flags);

/** The [regex, value] pairs of an nginx map, in order. Its source must be `from`. */
function nginxMap(from, name) {
  const start = nginx.indexOf(`map ${from} $${name} {`);
  assert.ok(start >= 0, `nginx.conf maps ${from} to $${name}`);
  const block = nginx.slice(start, nginx.indexOf("\n}", start));
  return [...block.matchAll(/^\s*"~\*([^"]+)"\s+("")?(\d*);$/gm)].map((m) => [pcre(m[1], "i"), m[3]]);
}

/** Whether the request conditions of a Caddyfile's @marque match, as Caddy reads them. An unknown line fails. */
function caddyMatcher(text, start, end) {
  const from = text.indexOf(start) + start.length;
  const lines = text.slice(from, text.indexOf(end, from)).split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const checks = lines.flatMap((line) => {
    let m;
    if (line.startsWith("file ")) return [];
    if (line === "method GET") return [(request) => request.method === "GET"];
    if (line.startsWith("expression ")) {
      const paths = [...line.matchAll(/orig_uri\.path\} == "([^"]+)"/g)].map((p) => p[1]);
      return [(request) => paths.includes(new URL(request.url).pathname) && new URL(request.url).search === ""];
    }
    if ((m = /^not header ([\w-]+) (\*|"")$/.exec(line))) return [({ headers }) => (m[2] === "*" ? !headers.has(m[1]) : headers.get(m[1]) !== "")];
    if ((m = /^(not )?header_regexp User-Agent `\(\?i\)([^`]+)`$/.exec(line))) {
      const regex = new RegExp(m[2], "i");
      return [({ headers }) => regex.test(headers.get("user-agent") ?? "") !== Boolean(m[1])];
    }
    if ((m = /^not expression `!\{http\.request\.header\.([\w-]+)\}\.matches\("\(\?i\)([^"\\]+)"\)`$/.exec(line))) {
      const regex = new RegExp(m[2], "i");
      return [({ headers }) => regex.test(headers.get(m[1]) ?? "")];
    }
    return assert.fail(`unexpected matcher line: ${line}`);
  });
  assert.ok(checks.length > 30);
  // Caddy adds up `not` lines, but keeps only the last of several `expression` lines.
  assert.equal(lines.filter((line) => line.startsWith("expression ")).length, 1);
  return (request) => (checks.every((check) => check(request)) ? variantPath(new URL(request.url).pathname) : null);
}

// Listed here and not taken from core, so that a change to core's list shows up as a parity failure.
const BROWSER_HEADERS = ["signature", "signature-input", "signature-agent", "sec-fetch-user", "upgrade-insecure-requests", "sec-purpose", "purpose"];

describe("static: nginx.conf and Caddyfile agree with core", () => {
  const caddyMatchers = [
    ["Caddyfile", caddyMatcher(caddy, "\t@marque {\n", "\n\t}\n")],
    ["Caddyfile.analytics", caddyMatcher(caddyAnalytics, "(marque_conditions) {\n", "\n}\n")],
  ];
  const extra = [
    "foo-Claude-User/1.0", "Claude-User-beta/1.0", "Mozilla/5.0 (Claude-User)", "x;ChatGPT-User;y",
    "claude-user/2", "Perplexity-User", "Perplexity-Users/1", "ChatGPT-User\t1", "(ChatGPT-User/1.0",
  ];
  const all = [
    ...Object.values(USER_AGENTS).flatMap((group) => Object.entries(group)),
    ...extra.map((ua) => [ua, ua]),
  ];

  for (const [label, getRe] of [["nginx.conf", nginxRegex], ["Caddyfile", caddyRegex]]) {
    test(`${label} UA regex matches core.isReader for every USER_AGENTS entry`, () => {
      const re = getRe();
      for (const [name, ua] of all) assert.equal(re.test(ua), core.isReader(ua), `${label}: ${name || "empty"}`);
    });
  }

  test("snippet regexes are core READER_PATTERN_SOURCE with consuming suffix groups", () => {
    const fromCore = READER_PATTERN_SOURCE.replace("(?=\\/|[\\s;)]|$)", "(?:[/\\s;)]|$)");
    assert.notEqual(fromCore, READER_PATTERN_SOURCE, "core pattern shape changed: update the snippets");
    assert.equal(READER_PATTERN_FLAGS, "i");
    assert.equal(nginxRegex().source, new RegExp(fromCore).source);
    assert.equal(caddyRegex().source, new RegExp(fromCore).source);
  });

  test("the snippets refuse exactly the other agents that core knows, by the same token rules", () => {
    const readers = Object.keys(USER_AGENTS.readers);
    const [, tokens] = /\(\?:([\w|-]+)\)\(\?=/.exec(AGENT_PATTERN_SOURCE);
    const others = tokens.split("|").filter((token) => !readers.includes(token));
    for (const name of [...core.AGENT_FAMILIES.filter((family) => !readers.includes(family)), "Google-NotebookLM"]) assert.ok(others.includes(name), name);
    const source = `(?:^|[\\s(;])(?:${others.join("|")})(?:[/\\s;)]|$)`;
    for (const [name, text] of [["Caddyfile", caddy], ["Caddyfile.analytics", caddyAnalytics]]) {
      assert.deepEqual([...text.matchAll(/^\s*not header_regexp User-Agent `\(\?i\)([^`]+)`$/gm)].map((m) => m[1]), [source], name);
    }
    const map = nginxMap("$http_user_agent", "marque_ua");
    assert.deepEqual(map.map(([regex, value]) => [regex.source, value]), [[new RegExp(source).source, "0"], [nginxRegex().source, "1"]], "nginx.conf: first match wins");
  });

  const required = [...UNSAFE_REQUEST_HEADERS, ...FRAMEWORK_HEADERS, ...CONDITIONAL_HEADERS, "cache-control", ...BROWSER_HEADERS];

  test("nginx.conf bypasses every unsafe, framework and Cache-Control header", () => {
    const key = nginx.match(/map "([^"]+)" \$marque \{/)[1];
    for (const h of required) assert.ok(key.includes(`$http_${h.replaceAll("-", "_")}`), h);
    assert.match(key, /^\$marque_ua:\$request_method:\$args:/);
    assert.ok(!nginx.includes("$is_args"), "bare ? must not count as a query");
    assert.match(nginx, /"1:GET::" 1;/);
  });

  test("Caddyfile bypasses every unsafe, framework and Cache-Control header", () => {
    const negated = new Set([...caddy.matchAll(/^\s*not header ([A-Za-z-]+) \*$/gm)].map((m) => m[1].toLowerCase()));
    for (const h of required) assert.ok(negated.has(h), h);
    assert.match(caddy, /method GET/);
    assert.match(caddy, /\{http\.request\.orig_uri\.query\} == ""/);
    assert.match(caddy, /file \/_marque\{http\.request\.orig_uri\.path\}\/index\.html/, "missing variant -> no match -> original page");
  });

  const MULTI_AGENT_UAS = [
    "ChatGPT-User/1.0 Claude-Agent/1.0", "Claude-User/1.0 GPTBot/1.0", "Claude-User/1.0 Google-NotebookLM/1.0", "gptbot claude-user",
    "Mozilla/5.0 (compatible; Googlebot/2.1; Claude-User/1.0)", "ExaUser/1.0 Perplexity-User/1.0",
  ];
  // Sec-Fetch-* headers, and whether a programmatic fetch() sends them.
  const FETCH_METADATA = [
    [{ "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "sec-fetch-site": "cross-site" }, true],
    ...["cors", "no-cors", "same-origin", "websocket", "CORS", " cors "].map((mode) => [{ "sec-fetch-mode": mode }, true]),
    ...["same-origin", "same-site", "cross-site", "Same-Site"].map((site) => [{ "sec-fetch-site": site }, true]),
    [{ "sec-fetch-dest": "Empty" }, true],
    ...["navigate", "nested-navigate", "bogus", "cors, navigate", "cors;x", "cors|empty", "|", "corsx", "xcors", "1"].map((mode) => [{ "sec-fetch-mode": mode }, false]),
    ...["document", "iframe", "image", "bogus", "empty, document", "empty|"].map((dest) => [{ "sec-fetch-dest": dest }, false]),
    ...["none", "bogus", "cross-site, none", "|cross-site"].map((site) => [{ "sec-fetch-site": site }, false]),
    [{ "sec-fetch-mode": "cors", "sec-fetch-dest": "document", "sec-fetch-site": "cross-site" }, false],
    [{ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document", "sec-fetch-site": "none", "sec-fetch-user": "?1", "upgrade-insecure-requests": "1" }, false],
  ];

  // $marque_variant as [key, file] pairs, without its volatile and default lines.
  const variantEntries = () => {
    const block = nginx.match(/^map "\$marque:\$uri" \$marque_variant \{\n([\s\S]*?)^\}/m)[1];
    const entries = block.split("\n").map((l) => l.trim()).filter((l) => l && !/^(?:#|volatile;|default "";)/.test(l));
    return entries.map((l) => l.match(/^"([^"]+)"\s+(\S+);$/)?.slice(1) ?? assert.fail(`unexpected map line: ${l}`));
  };

  // nginx: a plain key ignores case, "~" is a case-sensitive regex, "~*" is not.
  const nginxKeyMatches = (key, value) => {
    if (!key.startsWith("~")) return key.toLowerCase() === value.toLowerCase();
    const source = key.replace(/^~\*?/, "").replace(/\\z$/, "$"); // PCRE \z is JS $ without the m flag
    return new RegExp(source, key.startsWith("~*") ? "i" : "").test(value);
  };

  test("nginx.conf enrolls paths with case-sensitive, anchored keys only", () => {
    assert.deepEqual(variantEntries().map(([key]) => key), ENROLLED_PATHS.map((p) => `~^1:${p}\\z`));
    // The emulation tells the three kinds of key apart, so the next test would catch a plain one.
    assert.ok(nginxKeyMatches("1:/pricing", "1:/PRICING"));
    assert.ok(nginxKeyMatches("~*^1:/pricing\\z", "1:/PRICING"));
    assert.ok(!nginxKeyMatches("~^1:/pricing\\z", "1:/PRICING"));
  });

  test("emulated nginx maps and Caddy matchers pick the same variant as selectVariant", () => {
    const key = nginx.match(/map "([^"]+)" \$marque \{/)[1];
    const uaMap = nginxMap("$http_user_agent", "marque_ua");
    const navigationMap = nginxMap('"$http_sec_fetch_mode|$http_sec_fetch_dest|$http_sec_fetch_site"', "marque_navigation");
    const lookup = (map, value, fallback) => (map.find(([regex]) => regex.test(value)) ?? [null, fallback])[1];
    const variants = variantEntries();
    const emulate = (request) => {
      const url = new URL(request.url);
      // nginx $args is the text after "?": "" for /pricing? (checked live on nginx 1.31.7),
      // which is what WHATWG URL.search gives too.
      const args = url.search.replace(/^\?/, "");
      const k = key.replace(/\$[a-z_]+/g, (v) => {
        if (v === "$marque_ua") return lookup(uaMap, request.headers.get("user-agent") ?? "", "0");
        if (v === "$marque_navigation") {
          return lookup(navigationMap, ["mode", "dest", "site"].map((name) => request.headers.get(`sec-fetch-${name}`) ?? "").join("|"), "1");
        }
        if (v === "$request_method") return request.method;
        if (v === "$args") return args;
        return request.headers.get(v.slice("$http_".length).replaceAll("_", "-")) ?? "";
      });
      const marque = k === "1:GET::" ? 1 : 0;
      return variants.find(([variantKey]) => nginxKeyMatches(variantKey, `${marque}:${url.pathname}`))?.[1] ?? null;
    };
    const headerSets = [{}, ...required.map((h) => ({ [h]: BYPASS_HEADERS[h] ?? "1" })),
      { "cache-control": 'ext="unclosed, no-transform' }, { accept: "text/html" }, ...FETCH_METADATA.map(([headers]) => headers)];
    let checked = 0;
    for (const p of ["/pricing", "/pricing?", "/pricing?plan=team", "/guides/migration", "/app", "/account", "/pricing-estimator",
      "/PRICING", "/Pricing", "/pricing/", "/guides/MIGRATION"]) {
      for (const agent of [READER_UA, BROWSER_UA, "ChatGPT-User/1.0", "foo-Claude-User/1.0", "Claude-User/1.0 ChatGPT-User/1.0", ...MULTI_AGENT_UAS]) {
        for (const method of ["GET", "HEAD"]) {
          for (const headers of headerSets) {
            const request = req(p, agent, headers, method);
            const want = selectVariant(request, ENROLLED_PATHS);
            const label = `${method} ${p} ${agent} ${JSON.stringify(headers)}`;
            assert.equal(emulate(request), want, `nginx.conf ${label}`);
            for (const [name, match] of caddyMatchers) assert.equal(match(request), want, `${name} ${label}`);
            checked++;
          }
        }
      }
    }
    assert.ok(checked > 1000);

    // What the shared answer is, for the cases above that name a reader and still look like someone else.
    const variant = variantPath("/pricing");
    for (const h of BROWSER_HEADERS) assert.equal(selectVariant(req("/pricing", READER_UA, { [h]: "1" }), ENROLLED_PATHS), null, h);
    for (const ua of MULTI_AGENT_UAS) assert.equal(selectVariant(req("/pricing", ua), ENROLLED_PATHS), null, ua);
    for (const [headers, isProgrammatic] of FETCH_METADATA) {
      assert.equal(selectVariant(req("/pricing", READER_UA, headers), ENROLLED_PATHS), isProgrammatic ? variant : null, JSON.stringify(headers));
    }
    // nginx cannot see an empty header. Caddy can.
    for (const name of ["sec-fetch-mode", "sec-fetch-dest", "sec-fetch-site", ...BROWSER_HEADERS]) {
      const request = req("/pricing", READER_UA, { [name]: "" });
      assert.equal(selectVariant(request, ENROLLED_PATHS), null, name);
      for (const [file, match] of caddyMatchers) assert.equal(match(request), null, `${file} empty ${name}`);
    }
  });

  test("snippets: exact paths, internal variants, private no-store, Vary, no ETag", () => {
    for (const p of ENROLLED_PATHS) {
      assert.ok(variantEntries().some(([key, file]) => key === `~^1:${p}\\z` && file === `/_marque${p}/index.html`), `nginx exact ${p}`);
      assert.ok(caddy.includes(`{http.request.orig_uri.path} == "${p}"`), `caddy exact ${p}`);
    }
    // No per-path location: a `location = /pricing` serves browsers itself and drops
    // the site's own location-level headers (live nginx lost Cache-Control on /pricing).
    assert.ok(!/location\s*=/.test(nginx), "nginx: no exact-path locations");
    assert.match(nginx, /map "\$marque:\$uri" \$marque_variant \{\s*volatile;\s*default "";/);
    assert.match(nginx, /set \$marque_from "";\s*if \(\$marque_variant\) \{\s*set \$marque_from \$uri;\s*rewrite \^ \$marque_variant last;\s*\}/);
    assert.match(nginx, /location \^~ \/_marque\/ \{[^}]*\binternal;/);
    assert.match(nginx, /try_files \$uri @marque_original;/);
    // Live nginx returned 404 when the variant vanished between try_files' stat and the open.
    assert.match(nginx, /location \^~ \/_marque\/ \{[^}]*error_page 404 = @marque_original;/);
    assert.match(nginx, /location @marque_original \{\s*if \(\$marque_from = ""\) \{ return 404; \}[^\n]*\n\s*rewrite \^ \$marque_from\? last;\s*\}/);
    assert.match(nginx, /add_header Last-Modified "" always;/, "nginx: no Last-Modified on the variant");
    assert.match(nginx, /max_ranges 0;/);
    assert.match(nginx, /location \^~ \/_marque\/ \{[^}]*\bexpires off;/, "nginx: server-level expires must not reach the variant");
    assert.match(nginx, /add_header Cache-Control "private, no-store" always;/);
    assert.match(nginx, /add_header Vary "User-Agent" always;/);
    assert.match(nginx, /etag off;/);
    assert.match(caddy, /respond @marque_direct 404/);
    assert.match(caddy, /Cache-Control "private, no-store"/);
    assert.match(caddy, /Vary User-Agent/);
    assert.match(caddy, /-ETag/);
  });
});

describe("static: shared-cache headers and docs", () => {
  test("Caddyfile strips site-level CDN/shared-cache headers from the variant (deferred)", () => {
    const block = caddy.match(/header @marque \{([\s\S]*?)\n\t\t\}/);
    assert.ok(block, "header @marque block");
    const deleted = new Set([...block[1].matchAll(/^\s*-([A-Za-z-]+)\s*$/gm)].map((m) => m[1].toLowerCase()));
    for (const h of ["etag", "last-modified", "accept-ranges", "cdn-cache-control", "cloudflare-cdn-cache-control",
      "vercel-cdn-cache-control", "surrogate-control", "edge-control", "expires", "pragma"]) {
      assert.ok(deleted.has(h), `Caddyfile deletes ${h}`);
    }
    assert.match(block[1], /^\s*defer\s*$/m);
    assert.ok(!block[1].includes("+"), "no header is appended to the variant");
  });

  test("every selectVariant bypass list covers the independent framework list", () => {
    for (const h of FRAMEWORK_HEADERS) {
      assert.ok(UNSAFE_REQUEST_HEADERS.includes(h), `core lists ${h}`);
      assert.equal(selectVariant(req("/pricing", READER_UA, { [h]: "1" }), ENROLLED_PATHS), null, h);
    }
  });

  test("README never checks the variant with curl -I / --head (that sends HEAD, which Marque skips)", async () => {
    const readme = await readFile(path.join(HERE, "README.md"), "utf8");
    const curls = readme.split("\n").filter((line) => /^\s*curl\s/.test(line));
    assert.ok(curls.length >= 3, "README has curl checks");
    for (const line of curls) {
      assert.ok(!/\s(?:-[a-zA-Z]*I[a-zA-Z]*|--head)(?=\s|$)/.test(line), `HEAD-based curl: ${line}`);
    }
    assert.ok(curls.some((line) => /-A "Claude-User\/1\.0"/.test(line) && /-D -/.test(line)), "reader header check uses GET with -D -");
  });
});

// ---------------------------------------------------------------------------
// 7. Opt-in response analytics

describe("static: opt-in response analytics", () => {
  const TS = "2026-12-21T17:51:16Z";
  // Root and Windows ignore mode bits, so an unreadable file cannot be staged there.
  const noModeBits = process.platform === "win32" || process.getuid?.() === 0;

  const event = (fields = {}) => ({
    schema: "marque.response.v1", ts: TS, environment: "production", adapter: "static", page: "/pricing", reader: "Claude-User",
    result: "compact", reason: "prebuilt", htmlBytesBefore: null, htmlBytesAfter: null, ...fields,
  });
  const recorder = () => {
    const events = [];
    return { events, analytics: { onEvent: (e) => { events.push(e); }, now: () => TS } };
  };
  const snapshot = async (response) => ({
    status: response.status,
    headers: [...response.headers],
    body: Buffer.from(await response.arrayBuffer()).toString("hex"),
  });

  // The two request handlers over the same pages. Both have a /pricing variant, and
  // a /guides/migration page whose variant is missing.
  async function withHandlers(fn, { paths = ENROLLED_PATHS } = {}) {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      await put(path.join(dist, "guides", "migration", "index.html"), MIGRATION_HTML);
      await generateStaticDir({ distDir: dist, paths: ["/pricing"] });
      const dir = async (analytics) => createDirHandler({ distDir: dist, paths, analytics });
      const prebuilt = async (analytics, serve = fetchOrigin) => {
        let building = true;
        const upstream = async (request) => {
          if (!building) return serve(request);
          return request.url.endsWith("/pricing") ? fetchOrigin(request) : new Response("boom", { status: 500 });
        };
        const handle = await createHandleRequest({ paths, upstream, origin: ORIGIN_URL, analytics });
        building = false;
        return handle;
      };
      await fn({ dist, dir, prebuilt, both: [["createDirHandler", dir], ["createHandleRequest", prebuilt]] });
    });
  }

  const BYPASSES = [
    ["/pricing?plan=team", {}, "query_string"],
    ["/pricing", { cookie: "a=b" }, "unsafe_request_header"],
    ["/pricing", { rsc: "1" }, "unsafe_request_header"],
    ["/pricing", { "cache-control": "no-transform" }, "request_no_transform"],
    ["/pricing", { "cache-control": 'ext="unclosed' }, "request_cache_control_malformed"],
    // Core would allow these. Only the static rules bypass them.
    ["/pricing", { "cache-control": "max-age=0" }, "request_bypass"],
    ...CONDITIONAL_HEADERS.map((h) => ["/pricing", { [h]: BYPASS_HEADERS[h] }, "request_bypass"]),
    // Bypassed by the request, so its missing variant is not the reason.
    ["/guides/migration", { cookie: "a=b" }, "unsafe_request_header"],
  ];

  test("off by default: nothing logged, and responses identical with analytics on", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    await withHandlers(async ({ both }) => {
      const run = async (handle) => {
        const out = [];
        for (const request of [
          req("/pricing", READER_UA), req("/guides/migration", READER_UA), req("/pricing", BROWSER_UA), req("/pricing", READER_UA, {}, "HEAD"),
          req("/nope", READER_UA), ...BYPASSES.map(([p, headers]) => req(p, READER_UA, headers)),
        ]) out.push(await snapshot(await handle(request)));
        return out;
      };
      for (const [name, make] of both) {
        const want = await run(await make());
        for (const analytics of [null, false, true, 1, "log", {}, { environment: "test" }]) assert.deepEqual(await run(await make(analytics)), want, name);
        assert.equal(log.mock.callCount(), 0, name);
        const { events, analytics } = recorder();
        assert.deepEqual(await run(await make(analytics)), want, `${name}: analytics on changes no response`);
        assert.equal(events.length, 2 + BYPASSES.length, name);
      }
    });
  });

  test("compact/prebuilt, original/variant_unavailable and every bypass reason: one event each", async () => {
    await withHandlers(async ({ both }) => {
      for (const [name, make] of both) {
        const { events, analytics } = recorder();
        const handle = await make(analytics);
        assert.deepEqual(events, [], `${name}: nothing before the first request`);
        for (const [reader, ua] of Object.entries(USER_AGENTS.readers)) {
          assertVariantHeaders(await handle(req("/pricing", ua)));
          assert.deepEqual(events.splice(0), [event({ reader })], name);
        }
        const res = await handle(req("/guides/migration", READER_UA));
        assert.equal(await res.text(), MIGRATION_HTML);
        const [missing] = events.splice(0);
        assert.deepEqual(missing, event({ page: "/guides/migration", result: "original", reason: "variant_unavailable" }), name);
        assert.deepEqual(validateEvent(missing), { ok: true });

        for (const [p, headers, reason] of BYPASSES) {
          const label = `${name} ${p} ${JSON.stringify(headers)}`;
          assert.equal((await handle(req(p, READER_UA, headers))).headers.get("cache-control"), "public, max-age=300", label);
          assert.deepEqual(events.splice(0), [event({ page: p.split("?")[0], result: "original", reason })], label);
        }
      }
    });
  });

  test("not counted: non-readers, HEAD, POST, unenrolled paths and internal subrequests", async () => {
    await withHandlers(async ({ both }) => {
      for (const [name, make] of both) {
        const { events, analytics } = recorder();
        const handle = await make(analytics);
        for (const ua of Object.values(NON_READER_USER_AGENTS)) await handle(req("/pricing", ua));
        for (const method of ["HEAD", "POST"]) await handle(req("/pricing", READER_UA, {}, method));
        for (const p of ["/account", "/PRICING", "/pricing/", "/pricing-estimator", "/nope"]) await handle(req(p, READER_UA));
        for (const h of ["x-marque-bypass", "x-marque-origin-fetch", "x-middleware-subrequest"]) await handle(req("/pricing", READER_UA, { [h]: "1" }));
        assert.deepEqual(events, [], name);
      }
    });
  });

  test("direct /_marque requests are 404 with no event, even when that path is configured", async () => {
    await withHandlers(async ({ dir }) => {
      const { events, analytics } = recorder();
      const handle = await dir(analytics);
      for (const p of ["/_marque", "/_marque/pricing", "/_marque/pricing/index.html", "/_MARQUE/pricing"]) {
        assert.equal((await handle(req(p, READER_UA))).status, 404, p);
      }
      assert.deepEqual(events, []);
    }, { paths: ["/pricing", "/_marque", "/_marque/pricing", "/_marque/pricing/index.html", "/_MARQUE/pricing"] });
  });

  test("configured paths that can never have a variant are not counted; enrollable ones without a variant still are", async () => {
    const paths = ["/", "/pricing", "/guides/migration", "/pricing/", "/_marque/x", "/a/../b"];
    await withHandlers(async ({ dist, dir, prebuilt }) => {
      await put(path.join(dist, "index.html"), MIGRATION_HTML);
      const page = (status) => async () => new Response("page", { status, headers: { "content-type": "text/html" } });
      const site = async (request) => (new URL(request.url).pathname === "/" ? page(200)() : fetchOrigin(request));
      for (const [name, make, status] of [
        ["createDirHandler", dir, 404],
        ["createHandleRequest, upstream 200", (a) => prebuilt(a, page(200)), 200],
        ["createHandleRequest, upstream 404", (a) => prebuilt(a, page(404)), 404],
      ]) {
        const { events, analytics } = recorder();
        const handle = await make(analytics);
        for (const p of ["/pricing/", "/pricing/?a=1", "/_marque/x", "/a/../b"]) {
          assert.equal((await handle(req(p, READER_UA))).status, status, `${name} ${p}`);
        }
        assert.deepEqual(events, [], name);
      }

      for (const [name, make] of [["createDirHandler", dir], ["createHandleRequest", (a) => prebuilt(a, site)]]) {
        const { events, analytics } = recorder();
        const handle = await make(analytics);
        for (const p of ["/pricing", "/guides/migration", "/"]) assert.equal((await handle(req(p, READER_UA))).status, 200, `${name} ${p}`);
        assert.deepEqual(events, [
          event(),
          event({ page: "/guides/migration", result: "original", reason: "variant_unavailable" }),
          event({ page: "/", result: "original", reason: "variant_unavailable" }),
        ], name);
      }

      // A variant deleted after the build, then its original too.
      const { events, analytics } = recorder();
      const handle = await dir(analytics);
      await rm(path.join(dist, "_marque"), { recursive: true });
      assert.equal((await handle(req("/pricing", READER_UA))).status, 200);
      await rm(path.join(dist, "pricing"), { recursive: true });
      assert.equal((await handle(req("/pricing", READER_UA))).status, 404);
      assert.deepEqual(events, [
        event({ result: "original", reason: "variant_unavailable" }), event({ result: "error", reason: "upstream_4xx" }),
      ]);
    }, { paths });
  });

  test("the build emits nothing, and its fetches and probes are not reader visits", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const { events, analytics } = recorder();
    const options = { ...analytics, jsonLog: true };
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      await generateStaticDir({ distDir: dist, paths: ENROLLED_PATHS, analytics: options });
      await buildVariants({ paths: ENROLLED_PATHS, read: (p) => fetchOrigin(req(p, READER_UA)), analytics: options });
    });
    // The site being built may itself be a counting handler.
    const site = await createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: options });
    await createHandleRequest({ paths: ENROLLED_PATHS, upstream: site, origin: ORIGIN_URL, analytics: options });
    assert.deepEqual(events, []);
    assert.equal(log.mock.callCount(), 0);
  });

  test("createDirHandler: unusable variants, a missing original and an unreadable original", async (t) => {
    await withHandlers(async ({ dist, dir }) => {
      const { events, analytics } = recorder();
      const handle = await dir(analytics);
      const variant = path.join(dist, "_marque", "pricing", "index.html");
      const source = path.join(dist, "pricing", "index.html");
      const unavailable = event({ result: "original", reason: "variant_unavailable" });
      if (!noModeBits) {
        await chmod(variant, 0o000);
        assert.equal(await (await handle(req("/pricing", READER_UA))).text(), PRICING_HTML);
        assert.deepEqual(events.splice(0), [unavailable], "unreadable variant");
      }
      await rm(variant, { force: true });
      await mkdir(variant);
      assert.equal(await (await handle(req("/pricing", READER_UA))).text(), PRICING_HTML);
      assert.deepEqual(events.splice(0), [unavailable], "variant path is a directory");

      if (!noModeBits) {
        await chmod(source, 0o000);
        for (const p of ["/pricing", "/pricing?plan=team"]) {
          await assert.rejects(handle(req(p, READER_UA)), { code: "EACCES" }, p);
          assert.deepEqual(events.splice(0), [event({ result: "error", reason: "adapter_error" })], p);
        }
      }
      await rm(source, { force: true });
      for (const p of ["/pricing", "/pricing?plan=team"]) {
        assert.equal((await handle(req(p, READER_UA))).status, 404, p);
        assert.deepEqual(events.splice(0), [event({ result: "error", reason: "upstream_4xx" })], p);
      }
      if (noModeBits) t.diagnostic("unreadable-file cases need a non-root POSIX user");
    });
  });

  test("createHandleRequest: upstream statuses and failures, for missing variants and bypassed requests", async () => {
    await withHandlers(async ({ prebuilt }) => {
      const boom = new Error("connect ECONNREFUSED");
      const timeout = new DOMException("timed out", "TimeoutError");
      for (const [p, page] of [["/guides/migration", "/guides/migration"], ["/pricing?plan=team", "/pricing"]]) {
        for (const [status, reason] of [[404, "upstream_4xx"], [503, "upstream_5xx"]]) {
          const { events, analytics } = recorder();
          const own = new Response("x", { status });
          assert.equal(await (await prebuilt(analytics, async () => own))(req(p, READER_UA)), own, "the upstream's own Response");
          assert.deepEqual(events, [event({ page, result: "error", reason })], `${p} ${status}`);
        }
        for (const [fail, error, reason] of [
          [async () => { throw boom; }, boom, "upstream_error"],
          [() => { throw boom; }, boom, "upstream_error"],
          [async () => { throw timeout; }, timeout, "upstream_timeout"],
        ]) {
          const { events, analytics } = recorder();
          const handle = await prebuilt(analytics, fail);
          await assert.rejects(handle(req(p, READER_UA)), (e) => e === error, p);
          assert.deepEqual(events, [event({ page, result: "error", reason })], p);
          assertVariantHeaders(await handle(req("/pricing", READER_UA)));
        }
      }
    });
  });

  test("a function works as the option, labels are configurable, and paths and adapter are fixed", async () => {
    await withHandlers(async ({ both }) => {
      for (const [name, make] of both) {
        const events = [];
        await (await make((e) => { events.push(e); }))(req("/pricing", READER_UA));
        await (await make({
          sink: (e) => { events.push(e); }, environment: "staging", pageAliases: { "/pricing": "plans" }, paths: ["/account"], adapter: "aws",
        }))(req("/pricing", READER_UA));
        assert.deepEqual(events.map((e) => [e.page, e.environment, e.adapter]), [["/pricing", "production", "static"], ["plans", "test", "static"]], name);
      }
    });
  });

  test("a sink that throws, rejects or never settles cannot change or delay a response", async (t) => {
    const rejections = [];
    const listener = (reason) => rejections.push(reason);
    process.on("unhandledRejection", listener);
    t.after(() => process.off("unhandledRejection", listener));
    await withHandlers(async ({ both }) => {
      for (const [name, make] of both) {
        const plain = await make();
        for (const sink of [() => { throw new Error("sink"); }, async () => { throw new Error("sink"); }, () => new Promise(() => {})]) {
          for (const analytics of [sink, { sink, onEvent: sink, sinks: [sink], jsonLog: sink, now: () => { throw new Error("now"); } }]) {
            const handle = await make(analytics);
            for (const p of ["/pricing", "/guides/migration", "/pricing?plan=team"]) {
              assert.deepEqual(await snapshot(await handle(req(p, READER_UA))), await snapshot(await plain(req(p, READER_UA))), `${name} ${p}`);
            }
          }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(rejections, []);
  });

  test("redaction: no request, page, file path or error text reaches an event", async () => {
    const CANARY = "canary7f3a";
    const lines = [];
    const analytics = { jsonLog: (line) => { lines.push(line); } };
    const headers = { referer: `https://x.example/${CANARY}`, "x-forwarded-for": CANARY };
    const ua = `${READER_UA} ${CANARY}`;
    await withHandlers(async ({ dist, dir, prebuilt }) => {
      const failing = await prebuilt(analytics, async () => { throw Object.assign(new Error(CANARY), { stack: CANARY }); });
      for (const handle of [await dir(analytics), await prebuilt(analytics, async () => new Response(CANARY, { headers: { etag: `"${CANARY}"` } }))]) {
        await handle(req("/pricing", ua, headers));
        await handle(req("/guides/migration", ua, headers));
        await handle(req(`/pricing?token=${CANARY}`, ua, headers));
        await handle(req("/pricing", ua, { ...headers, cookie: CANARY, authorization: CANARY, "if-none-match": CANARY }));
      }
      await assert.rejects(failing(req("/pricing?a=1", ua, headers)));
      assert.equal(lines.length, 9);
      for (const line of lines) {
        assert.ok(parseEventLine(line), line);
        assert.ok(![CANARY, dist, "kestrel.example"].some((s) => line.includes(s)), line);
      }
    });
  });

  test("end to end: jsonLog lines aggregate in `marque report`", async (t) => {
    const lines = [];
    t.mock.method(console, "log", (line) => { lines.push(line); });
    await withHandlers(async ({ dist, dir, prebuilt }) => {
      const handle = await dir({ jsonLog: true });
      await handle(req("/pricing", READER_UA));
      await handle(req("/pricing", USER_AGENTS.readers["ChatGPT-User"]));
      await handle(req("/pricing", BROWSER_UA));
      await handle(req("/pricing", READER_UA, { cookie: "a=b" }));
      await handle(req("/guides/migration", READER_UA));
      await rm(path.join(dist, "guides"), { recursive: true });
      await handle(req("/guides/migration", READER_UA));
      await (await prebuilt({ jsonLog: true, environment: "test" }))(req("/pricing", READER_UA));
    });
    assert.equal(lines.length, 6);
    const report = await aggregateStream(Readable.from(lines.map((l) => l + "\n")));
    const { requests, compact, original, errors, compactShare, reasons } = report.totals;
    assert.deepEqual({ requests, compact, original, errors, compactShare }, { requests: 5, compact: 2, original: 2, errors: 1, compactShare: 0.5 });
    assert.deepEqual([report.input.invalidLines, report.input.excludedByEnvironment], [0, 1]);
    assert.deepEqual({ ...reasons.original }, { unsafe_request_header: 1, variant_unavailable: 1 });
    assert.deepEqual({ ...reasons.error }, { upstream_4xx: 1 });
    assert.deepEqual(report.byPage.map((p) => [p.page, p.requests]), [["/pricing", 3], ["/guides/migration", 2]]);
  });
});

// ---------------------------------------------------------------------------
// 8. Opt-in Markdown variants and serving metrics

describe("static: opt-in Markdown and metrics", () => {
  const MD_ACCEPT = { accept: "text/markdown" };
  const NEGOTIATED = "Accept-Encoding, User-Agent, Accept";
  // Core owns both contracts and tests them. These stand-ins only follow their shape,
  // so the adapter's own behavior is tested whatever core's output looks like.
  const prefersMarkdown = (accept) => accept === MD_ACCEPT.accept;
  const MARK = "<!-- test markdown -->";
  const htmlToMarkdown = (html, { url } = {}) => `${MARK}\n# ${/<title>([^<]*)/.exec(html)[1]}\n${url ?? "no url"}\n`;
  const assertMarkdown = async (res, label) => {
    assertVariantHeaders(res, { type: "text/markdown", vary: NEGOTIATED });
    const text = await res.text();
    assert.ok(text.startsWith(MARK), label);
    return text;
  };
  const assertCompactHtml = async (res, p = "/pricing") => {
    assertVariantHeaders(res, { vary: NEGOTIATED });
    assertVariantFacts(await res.text(), p);
  };
  const md = (dist, p = "/pricing") => path.join(dist, "_marque", ...p.slice(1).split("/"), "index.md");

  async function withDist(fn) {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      await put(path.join(dist, "guides", "migration.html"), MIGRATION_HTML);
      await fn(dist);
    });
  }

  /** Both request handlers over the same pages, built with `options`. */
  async function withHandlers(options, fn) {
    await withDist(async (dist) => {
      await generateStaticDir({ distDir: dist, paths: ENROLLED_PATHS, htmlToMarkdown, ...options });
      const all = { paths: ENROLLED_PATHS, prefersMarkdown, htmlToMarkdown, ...options };
      await fn([
        ["createDirHandler", (more) => createDirHandler({ distDir: dist, ...all, ...more })],
        ["createHandleRequest", (more) => createHandleRequest({ upstream: fetchOrigin, origin: ORIGIN_URL, ...all, ...more })],
      ], dist);
    });
  }

  test("paths and headers of each variant", () => {
    assert.equal(markdownVariantPath("/"), "/_marque/index.md");
    assert.equal(markdownVariantPath("/guides/migration"), "/_marque/guides/migration/index.md");
    assert.equal(markdownVariantPath("/pricing", "out"), "/out/pricing/index.md");
    assertVariantHeaders(variantResponse("x"));
    assertVariantHeaders(variantResponse("x", "GET", { format: "html" }));
    assertVariantHeaders(variantResponse("x", "GET", { markdown: true }), { vary: NEGOTIATED });
    assertVariantHeaders(variantResponse("x", "GET", { markdown: true, format: "html" }), { vary: NEGOTIATED });
    assertVariantHeaders(variantResponse("x", "GET", { format: "markdown" }), { type: "text/markdown", vary: NEGOTIATED });
    assert.equal(variantResponse("x", "HEAD", { format: "markdown" }).body, null);
  });

  test("selectVariant: Markdown only when it is on, preferred and the request is eligible", () => {
    const on = { markdown: true, prefersMarkdown };
    const pick = (headers, options, p = "/pricing", ua = READER_UA) => selectVariant(req(p, ua, headers), ENROLLED_PATHS, options);
    assert.equal(pick(MD_ACCEPT, on), markdownVariantPath("/pricing"));
    assert.equal(pick({}, on), variantPath("/pricing"));
    assert.equal(pick({ accept: "text/html" }, on), variantPath("/pricing"));
    for (const off of [undefined, null, {}, { prefersMarkdown }, { ...on, markdown: false }, { ...on, markdown: "true" }]) {
      assert.equal(pick(MD_ACCEPT, off), variantPath("/pricing"), JSON.stringify(off));
    }
    // Accept widens nothing: each bypass still means the original page.
    assert.equal(pick(MD_ACCEPT, on, "/pricing?a=1"), null);
    assert.equal(pick(MD_ACCEPT, on, "/pricing", BROWSER_UA), null);
    for (const [name, value] of Object.entries(BYPASS_HEADERS)) assert.equal(pick({ ...MD_ACCEPT, [name]: value }, on), null, name);
    // Anything but a clear yes is HTML.
    for (const unsure of [() => "yes", () => 1, async () => true, () => { throw new Error("prefers"); }, "text/markdown"]) {
      assert.equal(pick(MD_ACCEPT, { markdown: true, prefersMarkdown: unsure }), variantPath("/pricing"));
    }
    let seen;
    pick({}, { markdown: true, prefersMarkdown: (accept) => { seen = accept; } });
    assert.equal(seen, null, "a missing Accept header is null");
  });

  // By default core reads Accept, by the rules of RFC 9110, and converts the pages.
  const ASKS_FOR_MARKDOWN = ["text/markdown", "text/markdown;q=1, text/html;q=0.5", "text/markdown, */*;q=0.1", "TEXT/Markdown; charset=utf-8"];
  const TAKES_HTML = [
    undefined, "text/html", "text/html, text/markdown", "text/markdown, text/html", "text/html, text/markdown;q=0.5", "*/*", "text/*", "text/markdown;q=0",
    "text/markdown;q=2", "text/markdown;;", 'text/markdown, "', "text/markdown text/html", `text/markdown;x=${"x".repeat(5000)}`, // malformed or oversized
  ];
  const accepting = (accept) => (accept === undefined ? {} : { accept });

  test("core's own Accept rules pick the variant without an override", () => {
    const pick = (accept) => selectVariant(req("/pricing", READER_UA, accepting(accept)), ENROLLED_PATHS, { markdown: true });
    for (const accept of ASKS_FOR_MARKDOWN) assert.equal(pick(accept), markdownVariantPath("/pricing"), accept);
    for (const accept of TAKES_HTML) assert.equal(pick(accept), variantPath("/pricing"), accept);
  });

  test("both handlers serve core's Markdown by core's Accept rules without an override, and their events are valid", async () => {
    await withHandlers({ markdown: true, siteOrigin: ORIGIN_URL, prefersMarkdown: undefined, htmlToMarkdown: undefined }, async (handlers) => {
      for (const [name, make] of handlers) {
        const events = [];
        const handle = await make({ metrics: true, analytics: (event) => { events.push(event); } });
        for (const p of ENROLLED_PATHS) {
          for (const [accepts, format] of [[ASKS_FOR_MARKDOWN, "markdown"], [TAKES_HTML, "html"]]) {
            for (const accept of accepts) {
              const label = `${name} ${p} ${accept}`;
              const res = await handle(req(p, READER_UA, accepting(accept)));
              if (format === "markdown") {
                assertVariantHeaders(res, { type: "text/markdown", vary: NEGOTIATED });
                const text = await res.text();
                assert.match(text, /^# \S/m, label);
                assert.ok(text.includes(ORIGIN_URL + p), `${label}: names its source`);
                assert.doesNotMatch(text, /<(?:script|style|html|div)\b/i, label);
                for (const fact of p === "/pricing" ? ["$49", OLD_LIMIT] : []) assert.ok(text.includes(fact), `${label}: ${fact}`);
              } else {
                await assertCompactHtml(res, p);
              }
              const [event, ...more] = events.splice(0);
              assert.equal(more.length, 0, label);
              assert.deepEqual(validateEvent(event), { ok: true }, label);
              assert.deepEqual(Object.keys(event), [...EVENT_EXTENDED_KEYS], label);
              assert.deepEqual([event.adapter, event.result, event.metrics.schema, event.metrics.format], ["static", "compact", "marque.metrics.v1", format], label);
            }
          }
        }
      }
    });
  });

  test("the build writes index.md beside index.html, and prunes it when removed, failed, not converted or turned off", async () => {
    await withDist(async (dist) => {
      const build = (options) => generateStaticDir({ distDir: dist, paths: ENROLLED_PATHS, markdown: true, htmlToMarkdown, ...options });
      const files = () => listFiles(path.join(dist, "_marque"));
      // Both Kestrel pages name a canonical URL, which Markdown can only say in a header.
      const variantFiles = (p) => [`${p}/index.html`, `${p}/index.md`, `${p}/index.md.json`];
      const BOTH = [...variantFiles("guides/migration"), ...variantFiles("pricing")];

      const first = await build({ siteOrigin: "https://kestrel.example/" });
      assert.deepEqual([first.errors, first.markdownSkipped, first.generated], [[], [], ENROLLED_PATHS]);
      assert.deepEqual(await files(), BOTH);
      assert.deepEqual(first.markdownFiles, { "/pricing": md(dist), "/guides/migration": md(dist, "/guides/migration") });
      assert.match(await readFile(md(dist), "utf8"), /\nhttps:\/\/kestrel\.example\/pricing\n$/, "the page URL, for links");
      const html = await readFile(first.files["/pricing"], "utf8");

      await build();
      assert.match(await readFile(md(dist), "utf8"), /\nno url\n$/, "no site origin: no invented URL");

      // Not converted: compact HTML stays, stale Markdown goes, and it is not a build error.
      for (const convert of [() => null, () => "", () => " \n", () => undefined, () => 7, () => { throw new Error("nope"); }, async () => { throw new Error("nope"); }, "not a function"]) {
        await build();
        assert.deepEqual(await files(), BOTH);
        const r = await build({ htmlToMarkdown: (page, options) => (options.url, page.includes("Migrat") ? htmlToMarkdown(page) : convert(page)) });
        assert.deepEqual([r.errors, r.pruned, r.generated], [[], [], ENROLLED_PATHS]);
        assert.deepEqual(r.markdownSkipped.map((e) => e.path), ["/pricing"]);
        assert.deepEqual(await files(), BOTH.filter((f) => !f.startsWith("pricing/index.md")));
        assert.equal(await readFile(first.files["/pricing"], "utf8"), html, "same compact HTML");
      }

      // Removed from --paths: both files go.
      await build();
      const removed = await build({ paths: ["/pricing"] });
      assert.deepEqual(removed.pruned, ["/guides/migration"]);
      assert.deepEqual(await files(), variantFiles("pricing"));

      // Source failed: both go.
      await put(path.join(dist, "pricing", "index.html"), "<p>unterminated <script>");
      assert.deepEqual((await build({ paths: ["/pricing"] })).errors.map((e) => e.path), ["/pricing"]);
      assert.deepEqual(await files(), []);
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);

      // Turned off: only HTML is left, and nothing calls the converter.
      await build();
      const off = await build({ markdown: false, htmlToMarkdown: () => assert.fail("converter called") });
      assert.deepEqual([off.errors, off.pruned, off.markdownFiles], [[], [], {}]);
      assert.deepEqual(await files(), BOTH.filter((f) => f.endsWith(".html")));

      const before = await files();
      await assert.rejects(build({ siteOrigin: "kestrel.example" }), /^TypeError: generateStaticDir: siteOrigin must be an exact http\(s\) origin/);
      assert.deepEqual(await files(), before);
    });
  });

  test("buildVariants: Markdown hooks, and a failed Markdown write or listing is an error that keeps the HTML", async () => {
    const html = new Map();
    const text = new Map([["/pricing", "old"], ["/gone", "old"]]);
    const build = (options) => buildVariants({
      paths: ["/pricing"],
      read: async () => PRICING_HTML,
      write: (p, body) => html.set(p, body),
      markdown: true,
      htmlToMarkdown,
      writeMarkdown: (p, body) => text.set(p, body),
      removeMarkdown: (p) => text.delete(p),
      listExistingMarkdown: () => [...text.keys()],
      ...options,
    });
    const built = await build();
    assert.deepEqual(built.errors, []);
    assert.deepEqual([...text], [...built.markdownVariants]);
    assert.deepEqual([...text.keys()], ["/pricing"], "the un-enrolled page is pruned");

    const failed = await build({ writeMarkdown: () => { throw new Error("disk full"); } });
    assert.match(failed.errors[0].reason, /could not write Markdown variant: disk full/);
    assert.deepEqual([[...failed.variants.keys()], failed.markdownVariants.size, text.size], [["/pricing"], 0, 0]);
    assert.ok(html.has("/pricing"));

    const unlisted = await build({ listExistingMarkdown: () => { throw new Error("denied"); } });
    assert.deepEqual(unlisted.errors, [{ path: "*", reason: "could not list existing Markdown variants: denied" }]);

    await build();
    await build({ write: () => { throw new Error("disk full"); } });
    assert.equal(text.size, 0, "no Markdown without its HTML");
  });

  test("CLI: --markdown and --site-origin, and a build without them removes stale .md files", async () => {
    await withDist(async (dist) => {
      const files = () => listFiles(path.join(dist, "_marque"));
      const HTML = ["guides/migration/index.html", "pricing/index.html"];

      const on = await cli(dist, ENROLLED_PATHS, ["--markdown", "--site-origin", "https://kestrel.example"]);
      assert.equal(on.code, 0, on.stderr);
      assert.match(await readFile(md(dist), "utf8"), /^Canonical: https:\/\/kestrel\.example\/pricing\n[^]*\[migration guide\]\(https:\/\/kestrel\.example\/guides\/migration\)/);
      assert.match(on.stdout, /2 generated, 0 pruned, 0 errors/);
      const MARKDOWN = ["guides/migration", "pricing"].flatMap((p) => [`${p}/index.md`, `${p}/index.md.json`]);
      assert.deepEqual(await files(), [...HTML, ...MARKDOWN].sort());
      assert.match(on.stdout, /markdown\s+\/pricing/);
      assert.equal(on.stderr, "");

      const stale = () => Promise.all([md(dist), md(dist, "/gone")].flatMap((file) => [put(file, "stale"), put(`${file}.json`, "stale")]));
      await stale();
      const off = await cli(dist, ENROLLED_PATHS);
      assert.equal(off.code, 0, off.stderr);
      assert.match(off.stdout, /2 generated, 0 pruned, 0 errors/);
      assert.deepEqual(await files(), HTML, "turned off");

      await stale();
      await put(path.join(dist, "pricing", "index.html"), "<p>unterminated <script>");
      const failed = await cli(dist, ["/pricing"], ["--markdown"]);
      assert.equal(failed.code, 1);
      assert.deepEqual(await files(), [], "failed and removed pages lose their Markdown too");

      for (const flags of [
        ["--site-origin"], ["--site-origin", "kestrel.example"], ["--site-origin=file:///x"], ["--site-origin=https://kestrel.example/?a=1"],
        ["--site-origin=https://kestrel.example/sub"], ["--site-origin=https://marque.invalid"], ["--origin", "https://kestrel.example"], ["--markdown=yes"],
      ]) {
        const bad = await cli(dist, ENROLLED_PATHS, flags);
        assert.equal(bad.code, 2, flags.join(" "));
        assert.match(bad.stderr, /usage: .*\[--markdown\] \[--site-origin /);
      }
    });
  });

  test("mixed readers of one URL each get their format, and everyone else the original", async () => {
    await withHandlers({ markdown: true, siteOrigin: ORIGIN_URL }, async (handlers) => {
      for (const [name, make] of handlers) {
        const handle = await make();
        for (let round = 0; round < 2; round++) {
          for (const p of ENROLLED_PATHS) {
            const text = await assertMarkdown(await handle(req(p, READER_UA, MD_ACCEPT)), `${name} ${p}`);
            assert.ok(text.includes(`\n${ORIGIN_URL}${p}\n`), `${name} ${p}: converted with its own URL`);
            await assertCompactHtml(await handle(req(p, READER_UA)), p);
            await assertCompactHtml(await handle(req(p, READER_UA, { accept: "text/html" })), p);
          }
          for (const request of [
            req("/pricing", BROWSER_UA, MD_ACCEPT), req("/pricing", READER_UA, { ...MD_ACCEPT, cookie: "a=b" }),
            req("/pricing?a=1", READER_UA, MD_ACCEPT), req("/pricing", READER_UA, { ...MD_ACCEPT, "if-none-match": "*" }),
          ]) {
            const res = await handle(request);
            assert.equal(res.headers.get("cache-control"), "public, max-age=300", name);
            assert.equal(await res.text(), PRICING_HTML, name);
          }
        }
      }
    });
  });

  test("isSiteOrigin: an exact http or https origin and nothing else, refused everywhere even with Markdown off", async () => {
    for (const good of ["https://kestrel.example", "https://kestrel.example/", "http://kestrel.example", "http://127.0.0.1:8080", "https://notinvalid.example"]) {
      assert.equal(isSiteOrigin(good), true, good);
    }
    const bad = [
      "", "kestrel.example", "//kestrel.example", "ftp://kestrel.example", "file:///x", "https://kestrel.example/sub", "https://kestrel.example//",
      "https://user:pw@kestrel.example", "https://kestrel.example?a=1", "https://kestrel.example#x", "https://kestrel.example?", " https://kestrel.example",
      "https://kestrel.example ", "https://kestrel.example\n", "https://KESTREL.example", "https://marque.invalid", "https://marque.invalid.", "https://invalid",
      1, true, {}, ["https://kestrel.example"], new URL("https://kestrel.example"),
    ];
    for (const value of [...bad, undefined, null]) assert.equal(isSiteOrigin(value), false, String(value));
    await withDist(async (dist) => {
      const never = async () => assert.fail("nothing is read before the options are checked");
      for (const siteOrigin of bad) {
        for (const markdown of [false, true]) {
          for (const [name, build] of Object.entries({
            buildVariants: () => buildVariants({ paths: ["/pricing"], read: never, markdown, siteOrigin }),
            generateStaticDir: () => generateStaticDir({ distDir: dist, paths: ["/pricing"], markdown, siteOrigin }),
            createHandleRequest: () => createHandleRequest({ paths: ["/pricing"], upstream: never, markdown, siteOrigin }),
          })) {
            await assert.rejects(build(), {
              name: "TypeError", message: `${name}: siteOrigin must be an exact http(s) origin without a path, query, fragment or credentials`,
            }, `${name} ${String(siteOrigin)}`);
          }
        }
      }
      assert.deepEqual(await listFiles(path.join(dist, "_marque")), []);
    });
  });

  test("createHandleRequest fetches from `origin` and never names it, or its placeholder, in Markdown", async () => {
    const PRIVATE = "https://origin.private.example";
    const withoutCanonical = (html) => html.replace(/<link rel="canonical"[^>]*>/, "");
    for (const [edit, origin, siteOrigin, provenance, link] of [
      [withoutCanonical, PRIVATE, undefined, null, "/guides/migration"],
      [withoutCanonical, undefined, undefined, null, "/guides/migration"], // the placeholder
      [withoutCanonical, PRIVATE, null, null, "/guides/migration"],
      [(html) => html, PRIVATE, undefined, "Canonical: https://kestrel.example/pricing", "/guides/migration"],
      [withoutCanonical, PRIVATE, "https://kestrel.example", "Source: https://kestrel.example/pricing", "https://kestrel.example/guides/migration"],
      [withoutCanonical, `${PRIVATE}/`, "https://kestrel.example/", "Source: https://kestrel.example/pricing", "https://kestrel.example/guides/migration"],
      [(html) => html, PRIVATE, "https://kestrel.example", "Canonical: https://kestrel.example/pricing", "https://kestrel.example/guides/migration"],
    ]) {
      const fetched = [];
      const upstream = async (request) => {
        fetched.push(request.url);
        const response = await fetchOrigin(new Request(ORIGIN_URL + new URL(request.url).pathname, request));
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        return new Response(edit(await response.text()), { status: response.status, headers });
      };
      const handle = await createHandleRequest({ paths: ["/pricing"], upstream, origin, siteOrigin, markdown: true });
      assert.deepEqual([handle.errors, handle.markdownSkipped], [[], []]);
      assert.deepEqual(fetched, [origin === undefined ? "https://marque.invalid/pricing" : `${PRIVATE}/pricing`]);
      const res = await handle(req("/pricing", READER_UA, MD_ACCEPT));
      assertVariantHeaders(res, { type: "text/markdown", vary: NEGOTIATED });
      const text = await res.text();
      assert.ok(text.startsWith(provenance === null ? "# Kestrel pricing" : `${provenance}\n\n# Kestrel pricing`), text);
      assert.ok(text.includes(`[migration guide](${link})`), text);
      assert.doesNotMatch(text, /private\.example|marque\.invalid/);
      assert.doesNotMatch(text, provenance?.startsWith("Source") ? /^Canonical:/m : /^Source:/m);
      assert.equal(fetched.length, 1, "served from the build");
    }
  });

  test("Markdown that is not smaller than the compact HTML in UTF-8 bytes is skipped, and the HTML is served", async () => {
    await withDist(async (dist) => {
      const compact = core.optimizeHtml(PRICING_HTML);
      const bytes = Buffer.byteLength(compact);
      for (const [markdown, isKept] of [
        ["x".repeat(bytes - 1), true], ["x".repeat(bytes), false], ["x".repeat(bytes + 1), false],
        ["\u20ac".repeat(Math.ceil(bytes / 3)), false], // fewer characters, but not fewer bytes
      ]) {
        const options = { paths: ["/pricing"], markdown: true, prefersMarkdown, htmlToMarkdown: () => markdown };
        await put(md(dist), "stale");
        const built = await generateStaticDir({ distDir: dist, ...options });
        const prebuilt = await createHandleRequest({ upstream: fetchOrigin, origin: ORIGIN_URL, ...options });
        const skipped = isKept ? [] : [{ path: "/pricing", reason: "the Markdown is not smaller than the compact HTML" }];
        assert.deepEqual([built.errors, built.markdownSkipped, prebuilt.errors, prebuilt.markdownSkipped], [[], skipped, [], skipped]);
        assert.equal(existsSync(md(dist)), isKept, "no stale file either");
        for (const handle of [createDirHandler({ distDir: dist, ...options }), prebuilt]) {
          const res = await handle(req("/pricing", READER_UA, MD_ACCEPT));
          assertVariantHeaders(res, { type: isKept ? "text/markdown" : "text/html", vary: NEGOTIATED });
          assert.equal(await res.text(), isKept ? markdown : compact);
        }
      }
    });
  });

  // What a page's <head> says about robots and its canonical URL, which Markdown can only say in headers.
  const CANONICAL = "https://kestrel.example/pricing";
  const canonicalTag = (href) => `<link rel="canonical" href="${href}">`;
  const robotsMeta = (content) => `<meta name="robots" content="${content}">`;
  const STRICT = "noarchive, noai, max-snippet:0, unavailable_after: 2026-12-31";
  const pageWith = (head, body = "<p>Team costs $49 per month for ten seats.</p>".repeat(5)) =>
    `<!doctype html><html lang="en"><head><title>Pricing</title><style>p{color:red}</style>${head}</head><body><h1>Pricing</h1>${body}</body></html>`;

  /** One page built and served both ways, by core's own converter unless `options` has another. */
  async function withPage(html, options, fn) {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), html);
      const all = { paths: ["/pricing"], markdown: true, ...options };
      const built = await generateStaticDir({ distDir: dist, ...all });
      const upstream = async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
      const prebuilt = await createHandleRequest({ upstream, ...all });
      assert.deepEqual([built.errors, prebuilt.errors], [[], []]);
      await fn({ dist, built, prebuilt, files: () => listFiles(path.join(dist, "_marque")), handlers: [["createDirHandler", createDirHandler({ distDir: dist, ...all })], ["createHandleRequest", prebuilt]] });
    });
  }

  test("a page's robots rules and canonical URL become headers of its Markdown in both handlers", async () => {
    const link = `<${CANONICAL}>; rel="canonical"`;
    for (const [head, robots, wantLink] of [
      [robotsMeta(STRICT) + canonicalTag(CANONICAL), `noindex, ${STRICT}`, link],
      [robotsMeta("noindex, noimageai") + robotsMeta("max-image-preview:none"), "noindex, noimageai, max-image-preview:none", null],
      [robotsMeta("index, follow") + canonicalTag(CANONICAL), "noindex", link],
      [canonicalTag(CANONICAL) + canonicalTag(CANONICAL), "noindex", link],
      [canonicalTag(CANONICAL) + canonicalTag("https://kestrel.example/plans"), "noindex", null], // which one?
      [robotsMeta("noai") + canonicalTag(CANONICAL) + canonicalTag("https://kestrel.example/plans"), "noindex, noai", null],
      ["", "noindex", null],
    ]) {
      // A custom converter cannot lose them: core reads the <head> whoever wrote the text.
      for (const convert of [undefined, htmlToMarkdown]) {
        await withPage(pageWith(head), { htmlToMarkdown: convert }, async ({ dist, built, prebuilt, files, handlers }) => {
          assert.deepEqual([built.markdownSkipped, prebuilt.markdownSkipped], [[], []]);
          const want = { ...(robots === "noindex" ? {} : { "x-robots-tag": robots }), ...(wantLink === null ? {} : { link: wantLink }) };
          const hasHeaders = Object.keys(want).length > 0;
          assert.deepEqual(await files(), ["pricing/index.html", "pricing/index.md", ...(hasHeaders ? ["pricing/index.md.json"] : [])], head);
          if (hasHeaders) assert.deepEqual(JSON.parse(await readFile(`${md(dist)}.json`, "utf8")), want);
          for (const [name, handle] of handlers) {
            const res = await handle(req("/pricing", READER_UA, MD_ACCEPT));
            assertVariantHeaders(res, { type: "text/markdown", vary: NEGOTIATED, robots });
            assert.equal(res.headers.get("link"), wantLink, `${name} ${head}`);
            const html = await handle(req("/pricing", READER_UA));
            assertVariantHeaders(html, { vary: NEGOTIATED });
            assert.equal(html.headers.get("link"), null, "compact HTML says it in its own <head>");
            assert.ok((await html.text()).includes(head), name);
          }
        });
      }
    }
  });

  test("a relative canonical URL needs a site origin", async () => {
    for (const [siteOrigin, link] of [[undefined, null], ["https://kestrel.example", `<${CANONICAL}>; rel="canonical"`]]) {
      await withPage(pageWith(canonicalTag("/pricing")), { siteOrigin }, async ({ handlers }) => {
        for (const [name, handle] of handlers) assert.equal((await handle(req("/pricing", READER_UA, MD_ACCEPT))).headers.get("link"), link, name);
      });
    }
  });

  test("a page whose <head> core cannot read gets no Markdown from a custom converter either", async () => {
    const deep = pageWith(robotsMeta("noai"), "<div>".repeat(3000) + "Team costs $49 per month." + "</div>".repeat(3000));
    await withPage(deep, { htmlToMarkdown }, async ({ built, prebuilt, files, handlers }) => {
      const skipped = [{ path: "/pricing", reason: "this page's robots rules could not be read" }];
      assert.deepEqual([built.markdownSkipped, prebuilt.markdownSkipped], [skipped, skipped]);
      assert.deepEqual(await files(), ["pricing/index.html"]);
      for (const [, handle] of handlers) assertVariantHeaders(await handle(req("/pricing", READER_UA, MD_ACCEPT)), { vary: NEGOTIATED });
    });
  });

  test("an index.md.json that is corrupt or not what the build writes means compact HTML, never unrestricted Markdown", async () => {
    await withPage(pageWith(robotsMeta(STRICT)), {}, async ({ dist, handlers: [[, handle]] }) => {
      const file = `${md(dist)}.json`;
      const get = () => handle(req("/pricing", READER_UA, MD_ACCEPT));
      for (const text of [
        "", "{", "null", "[]", "7", '"noai"', "{}", '{"link":""}', '{"link":7}', '{"link":null}', '{"X-Robots-Tag":"noindex, noai"}',
        '{"x-robots-tag":"noindex, noai","set-cookie":"a=b"}', '{"__proto__":{"link":"x"}}',
        ...["a\nb", "a\rb", "a\u0000b", "a\u20acb", " "].flatMap((bad) => [`{"x-robots-tag":"${bad}"}`, `{"link":"${bad}"}`]),
      ]) {
        await put(file, text);
        const res = await get();
        assertVariantHeaders(res, { vary: NEGOTIATED });
        assert.equal(res.headers.get("link"), null);
        assert.ok((await res.text()).includes(robotsMeta(STRICT)), text);
      }
      // A usable file never makes the variant indexable.
      for (const [value, robots] of [["noai", "noai, noindex"], ["index, noai", "noai, noindex"], ["googlebot: noai", "noindex, googlebot: noai"]]) {
        await put(file, JSON.stringify({ "x-robots-tag": value }));
        assertVariantHeaders(await get(), { type: "text/markdown", vary: NEGOTIATED, robots });
      }
      await rm(file);
      assertVariantHeaders(await get(), { type: "text/markdown", vary: NEGOTIATED });
      await mkdir(file); // there, but not readable
      assertVariantHeaders(await get(), { vary: NEGOTIATED });
    });
  });

  test("variantResponse: page headers go on Markdown only, and only the two it knows", () => {
    const headers = { "x-robots-tag": "noindex, noai", link: `<${CANONICAL}>; rel="canonical"`, "cache-control": "public", "x-other": "1" };
    const res = variantResponse("x", "GET", { format: "markdown", headers });
    assertVariantHeaders(res, { type: "text/markdown", vary: NEGOTIATED, robots: "noindex, noai" });
    assert.deepEqual([res.headers.get("link"), res.headers.get("x-other")], [headers.link, null]);
    for (const none of [undefined, null, {}, { "x-robots-tag": "", link: undefined }]) {
      const plain = variantResponse("x", "GET", { format: "markdown", headers: none });
      assert.deepEqual([...plain.headers], [...variantResponse("x", "GET", { format: "markdown" }).headers]);
    }
    const html = variantResponse("x", "GET", { markdown: true, format: "html", headers });
    assertVariantHeaders(html, { vary: NEGOTIATED });
    assert.equal(html.headers.get("link"), null);
  });

  test("the build prunes index.md.json with its Markdown, and when the page has nothing left to say", async () => {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      const source = path.join(dist, "pricing", "index.html");
      const restricted = pageWith(robotsMeta("noai"));
      const HTML = "pricing/index.html";
      const ALL = [HTML, "pricing/index.md", "pricing/index.md.json"];
      const files = () => listFiles(path.join(dist, "_marque"));
      const build = (options) => generateStaticDir({ distDir: dist, paths: ["/pricing"], markdown: true, ...options });
      for (const [html, options, want] of [
        [pageWith(""), {}, ALL.slice(0, 2)],
        [restricted, { markdown: false }, [HTML]],
        [restricted, { htmlToMarkdown: () => null }, [HTML]],
        ["<p>unterminated <script>", {}, []],
        [restricted, { paths: [] }, []],
      ]) {
        await put(source, restricted);
        assert.deepEqual((await build()).errors, []);
        assert.deepEqual(await files(), ALL);
        await put(`${md(dist, "/gone")}.json`, "{}"); // left alone by an interrupted build
        await put(source, html);
        const { pruned } = await build(options);
        assert.deepEqual(await files(), want);
        assert.deepEqual(pruned, options.paths ? ["/pricing"] : [], "only pages are listed as pruned");
      }
    });
  });

  test("buildVariants: Markdown is never stored without its headers", async () => {
    const store = new Map();
    const calls = [];
    const hook = (name, fn) => (p, value) => { calls.push(`${name} ${p}`); return fn(p, value); };
    const build = (options) => buildVariants({
      paths: ["/pricing"],
      read: async () => pageWith(robotsMeta("noai")),
      markdown: true,
      writeMarkdown: hook("write", (p, text) => store.set(p, text)),
      removeMarkdown: hook("remove", (p) => store.delete(p)),
      listExistingMarkdown: () => [...store.keys()].filter((p) => !p.endsWith("#headers")),
      writeMarkdownHeaders: hook("write headers", (p, headers) => store.set(`${p}#headers`, headers)),
      removeMarkdownHeaders: hook("remove headers", (p) => store.delete(`${p}#headers`)),
      listExistingMarkdownHeaders: () => [...store.keys()].filter((p) => p.endsWith("#headers")).map((p) => p.replace("#headers", "")),
      ...options,
    });
    const steps = () => calls.splice(0);
    const fail = () => { throw new Error("disk full"); };

    const built = await build();
    assert.deepEqual([...built.markdownHeaders], [["/pricing", { "x-robots-tag": "noindex, noai" }]]);
    assert.deepEqual(store.get("/pricing#headers"), { "x-robots-tag": "noindex, noai" });
    assert.deepEqual(steps(), ["write headers /pricing", "write /pricing"]);

    await build({ read: async () => pageWith("") });
    assert.deepEqual(steps(), ["write /pricing", "remove headers /pricing"]);

    for (const broken of [{ writeMarkdownHeaders: fail }, { writeMarkdown: fail }]) {
      const failed = await build(broken);
      assert.deepEqual(failed.errors, [{ path: "/pricing", reason: "could not write Markdown variant: disk full" }]);
      assert.deepEqual([failed.markdownVariants.size, failed.markdownHeaders.size, store.size], [0, 0, 0]);
    }
    await build();

    steps();
    const kept = await build({ markdown: false, removeMarkdown: fail });
    assert.ok(kept.errors.every((e) => e.reason === "could not remove stale Markdown variant: disk full") && kept.errors.length > 0);
    assert.deepEqual([...store.keys()].sort(), ["/pricing", "/pricing#headers"], "Markdown that stays keeps its headers");
    assert.deepEqual(steps(), []);

    const off = await build({ markdown: false });
    assert.deepEqual([off.errors, off.markdownHeaders.size, store.size], [[], 0, 0]);
    assert.deepEqual(steps(), ["remove /pricing", "remove headers /pricing"]);
  });

  test("core's Markdown that is larger than the page, as a page full of short links, is skipped", async () => {
    const html = pageWith("", `<p>${"<a href=/x>y</a> ".repeat(60)}</p>`);
    await withPage(html, { siteOrigin: "https://kestrel.example" }, async ({ built, prebuilt, files, handlers }) => {
      const markdown = core.htmlToMarkdown(core.optimizeHtml(html), { url: CANONICAL });
      assert.ok(Buffer.byteLength(markdown) > Buffer.byteLength(html), "it converts, but grows");
      const skipped = [{ path: "/pricing", reason: "the Markdown is not smaller than the compact HTML" }];
      assert.deepEqual([built.markdownSkipped, prebuilt.markdownSkipped], [skipped, skipped]);
      assert.deepEqual(await files(), ["pricing/index.html"]);
      for (const [, handle] of handlers) {
        const res = await handle(req("/pricing", READER_UA, MD_ACCEPT));
        assertVariantHeaders(res, { vary: NEGOTIATED });
        assert.equal(await res.text(), core.optimizeHtml(html));
      }
    });
  });

  describe("a clean page, with nothing to remove", () => {
    const SITE = "https://prices.example";
    const FACTS = "Basic costs $10 and Team costs $49 per month, with support included. ".repeat(2).trim();
    const TINY = `<div><main><h1>Options</h1><p>${FACTS}</p></main></div>`; // its tags weigh about as much as a source line
    const CLEAN = `<div class="page"><main id="content"><h1>Options</h1><p>${FACTS}</p></main></div>`;
    const HEADED = `<!doctype html><html lang="en"><head><title>Options</title>${robotsMeta("noai")}${canonicalTag(`${SITE}/options`)}</head><body>${CLEAN}</body></html>`;
    const LINKS = `<div><main><h1>Options</h1><p>${"<a href=/x>y</a> ".repeat(60)}</p></main></div>`; // longer with absolute links
    const DEEP = `${"<div>".repeat(3000)}Team costs $49 per month for ten seats.${"</div>".repeat(3000)}`; // beyond the converter
    const PUBLIC = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=120" };
    const respond = (body, { status = 200, ...headers } = {}) => new Response(body, { status, headers: { ...PUBLIC, ...headers } });
    const NOT_OPTIMIZED = "core could not optimize this page (unsupported or nothing to remove)";
    const NOT_ELIGIBLE = "source response is not eligible (needs public text/html without Set-Cookie) or could not be optimized";
    const SOURCES = [["string", (html) => html, NOT_OPTIMIZED], ["Response", (html) => respond(html), NOT_ELIGIBLE]];
    const opts = { paths: ["/options"], markdown: true, siteOrigin: SITE };

    /** buildVariants over in-memory stores that hold an earlier build of every kind of file. */
    async function buildOver(source, options) {
      const stores = { html: new Map([["/options", "old"]]), text: new Map([["/options", "old"]]), headers: new Map([["/options", "old"]]) };
      const hooks = (store) => [(p, value) => store.set(p, value), (p) => store.delete(p), () => [...store.keys()]];
      const [write, remove, listExisting] = hooks(stores.html);
      const [writeMarkdown, removeMarkdown, listExistingMarkdown] = hooks(stores.text);
      const [writeMarkdownHeaders, removeMarkdownHeaders, listExistingMarkdownHeaders] = hooks(stores.headers);
      const result = await buildVariants({
        read: async () => source, write, remove, listExisting, writeMarkdown, removeMarkdown, listExistingMarkdown,
        writeMarkdownHeaders, removeMarkdownHeaders, listExistingMarkdownHeaders, ...opts, ...options,
      });
      return { result, stores };
    }

    function assertNothingBuilt({ result, stores }, reason, label) {
      assert.deepEqual(result.errors, [{ path: "/options", reason }], label);
      assert.deepEqual([result.generated, result.pruned, result.markdownSkipped], [[], [], []], label);
      assert.deepEqual([result.variants, result.markdownVariants, result.markdownHeaders].map((m) => m.size), [0, 0, 0], label);
      assert.deepEqual(Object.values(stores).map((m) => m.size), [0, 0, 0], `${label}: earlier files are gone`);
    }

    test("the fixtures are clean pages", () => {
      for (const html of [TINY, CLEAN, HEADED, LINKS, DEEP]) assert.equal(inspectHtml(html).reason, "no_change");
    });

    test("buildVariants makes Markdown only, from a string or a Response, and removes earlier compact HTML", async () => {
      for (const [kind, from] of SOURCES) {
        for (const [html, headers] of [
          [CLEAN, null],
          [HEADED, { "x-robots-tag": "noindex, noai", link: `<${SITE}/options>; rel="canonical"` }],
        ]) {
          const { result, stores } = await buildOver(from(html));
          assert.deepEqual([result.errors, result.markdownSkipped, result.generated, result.pruned], [[], [], [], []], kind);
          assert.deepEqual([result.variants.size, stores.html.size], [0, 0], `${kind}: no HTML variant`);
          const markdown = result.markdownVariants.get("/options");
          assert.equal(markdown, core.htmlToMarkdown(html, { url: `${SITE}/options` }));
          assert.ok(Buffer.byteLength(markdown) < Buffer.byteLength(html));
          assert.deepEqual([...stores.text], [["/options", markdown]]);
          assert.deepEqual([...stores.headers], headers ? [["/options", headers]] : []);
        }
      }
    });

    test("without markdown: true it is still an error", async () => {
      for (const [kind, from, reason] of SOURCES) {
        for (const markdown of [undefined, false, "true", 1]) {
          assertNothingBuilt(await buildOver(from(CLEAN), { markdown }), reason, `${kind} ${markdown}`);
        }
      }
    });

    test("without smaller Markdown it is an error, and nothing is written", async () => {
      for (const [kind, from] of SOURCES) {
        for (const [html, options, reason] of [
          [LINKS, {}, "the Markdown is not smaller than the compact HTML"],
          [CLEAN, { htmlToMarkdown: () => "x".repeat(Buffer.byteLength(CLEAN)) }, "the Markdown is not smaller than the compact HTML"],
          [DEEP, {}, "this page could not be converted to Markdown"],
          [CLEAN, { htmlToMarkdown: () => null }, "this page could not be converted to Markdown"],
          [CLEAN, { writeMarkdown: () => { throw new Error("disk full"); } }, "could not write Markdown variant: disk full"],
        ]) {
          assertNothingBuilt(await buildOver(from(html), options), reason, `${kind} ${reason}`);
        }
      }
    });

    test("earlier compact HTML that cannot be removed is an error, whether or not there is Markdown", async () => {
      const remove = () => { throw new Error("denied"); };
      const stuck = (await buildOver(CLEAN, { remove })).result;
      assert.ok(stuck.errors.length > 0 && stuck.errors.every((e) => e.reason === "could not remove stale variant: denied"));
      assert.deepEqual([...stuck.markdownVariants.keys()], ["/options"]);
      const neither = (await buildOver(CLEAN, { remove, htmlToMarkdown: () => null })).result;
      assert.ok(neither.errors.some((e) => e.reason === "this page could not be converted to Markdown"));
      assert.deepEqual(neither.markdownSkipped, []);
    });

    test("a page core refuses never gets Markdown, not even from a custom converter", async () => {
      const convert = { htmlToMarkdown: () => assert.fail("converter called") };
      const refused = {
        html_shell: "<div id=\"root\"></div>",
        streamed_suspense: `${CLEAN}<template id="B:0"></template><div hidden id="S:0"><p>Late price $99</p></div><script>$RC("B:0","S:0")</script>`,
        malformed_html: `${CLEAN}<p>unterminated <script>`,
        nul_byte: `${CLEAN}\u0000`,
        too_large: CLEAN + "x".repeat(core.DEFAULT_MAX_BYTES),
      };
      for (const [reason, html] of Object.entries(refused)) {
        assert.equal(inspectHtml(html).reason, reason);
        for (const [kind, from, message] of SOURCES) assertNothingBuilt(await buildOver(from(html), convert), message, `${kind} ${reason}`);
      }
      assertNothingBuilt(await buildOver("", convert), "source page is empty", "empty string");
      for (const [label, response, message = NOT_ELIGIBLE] of [
        ["private", respond(CLEAN, { "cache-control": "private" })],
        ["no-store", respond(CLEAN, { "cache-control": "no-store" })],
        ["Set-Cookie", respond(CLEAN, { "set-cookie": "session=1" })],
        ["text/plain", respond(CLEAN, { "content-type": "text/plain" })],
        ["other charset", respond(CLEAN, { "content-type": "text/html; charset=iso-8859-1" })],
        ["meta charset", respond(`<meta charset="windows-1252">${CLEAN}`, { "content-type": "text/html" })],
        ["invalid UTF-8", respond(new Uint8Array([...Buffer.from(CLEAN), 0xff]))],
        ["empty", respond("")],
        ["404", respond(CLEAN, { status: 404 }), "source responded 404, not 200"],
      ]) {
        assertNothingBuilt(await buildOver(response, convert), message, label);
      }
    });

    /** Markdown for readers that prefer it, and the untouched original for every other request. */
    async function assertServed(handle, html, cacheControl, { robots, link } = {}, label = "") {
      const markdown = await handle(req("/options", READER_UA, MD_ACCEPT));
      assertVariantHeaders(markdown, { type: "text/markdown", vary: NEGOTIATED, robots });
      assert.equal(markdown.headers.get("link"), link ?? null, label);
      assert.equal(await markdown.text(), core.htmlToMarkdown(html, { url: `${SITE}/options` }), label);
      for (const [p, ua, headers] of [
        ["/options", READER_UA, {}],
        ["/options", READER_UA, { accept: "text/html" }],
        ["/options", BROWSER_UA, {}],
        ["/options", BROWSER_UA, MD_ACCEPT],
        ["/options?a=1", READER_UA, MD_ACCEPT],
        ["/options", READER_UA, { ...MD_ACCEPT, cookie: "a=b" }],
        ["/options", READER_UA, { ...MD_ACCEPT, "if-none-match": "*" }],
      ]) {
        const res = await handle(req(p, ua, headers));
        const at = `${label} ${p} ${ua} ${JSON.stringify(headers)}`;
        assert.equal(res.status, 200, at);
        assert.equal(res.headers.get("content-type"), PUBLIC["content-type"], at);
        assert.equal(res.headers.get("cache-control"), cacheControl, at);
        for (const name of ["vary", "x-robots-tag", "link"]) assert.equal(res.headers.get(name), null, at);
        assert.equal(await res.text(), html, at);
      }
    }

    test("both handlers serve its Markdown, and the original to everyone else", async () => {
      for (const [html, head] of [[CLEAN, {}], [HEADED, { robots: "noindex, noai", link: `<${SITE}/options>; rel="canonical"` }]]) {
        const prebuilt = await createHandleRequest({ upstream: async () => respond(html), ...opts });
        assert.deepEqual([prebuilt.errors, prebuilt.markdownSkipped, prebuilt.variants.size], [[], [], 0]);
        await assertServed(prebuilt, html, PUBLIC["cache-control"], head, "createHandleRequest");

        await withTmp(async (dist) => {
          await put(path.join(dist, "options.html"), html);
          const built = await generateStaticDir({ distDir: dist, ...opts });
          assert.deepEqual([built.errors, built.markdownSkipped, built.generated, built.files], [[], [], [], {}]);
          assert.deepEqual(built.markdownFiles, { "/options": md(dist, "/options") });
          assert.deepEqual(await listFiles(path.join(dist, "_marque")), ["options/index.md", ...(head.link ? ["options/index.md.json"] : [])]);
          await assertServed(createDirHandler({ distDir: dist, ...opts }), html, "public, max-age=300", head, "createDirHandler");
        });
      }
    });

    test("the source line counts: a tiny page gets Markdown only while that is still smaller", async () => {
      for (const [p, siteOrigin, isBuilt] of [["/options", null, true], ["/", SITE, true], ["/options", SITE, false]]) {
        const label = `${p} ${siteOrigin}`;
        const markdown = core.htmlToMarkdown(TINY, siteOrigin ? { url: siteOrigin + p } : {});
        assert.equal(Buffer.byteLength(markdown) < Buffer.byteLength(TINY), isBuilt, label);
        const options = { ...opts, paths: [p], siteOrigin };
        const prebuilt = await createHandleRequest({ upstream: async () => respond(TINY), ...options });
        await withTmp(async (dist) => {
          await put(path.join(dist, ...p.slice(1).split("/"), "index.html"), TINY);
          const built = await generateStaticDir({ distDir: dist, ...options });
          const errors = isBuilt ? [] : [{ path: p, reason: "the Markdown is not smaller than the compact HTML" }];
          assert.deepEqual([built.errors, prebuilt.errors, built.files, prebuilt.variants.size], [errors, errors, {}, 0], label);
          assert.deepEqual(await listFiles(path.join(dist, "_marque")), isBuilt ? [markdownVariantPath(p).slice("/_marque/".length)] : [], label);
          for (const handle of [prebuilt, createDirHandler({ distDir: dist, ...options })]) {
            const res = await handle(req(p, READER_UA, MD_ACCEPT));
            assert.equal(res.headers.get("content-type"), `text/${isBuilt ? "markdown" : "html"}; charset=utf-8`, label);
            assert.equal(await res.text(), isBuilt ? markdown : TINY, label);
            assert.equal(await (await handle(req(p, READER_UA))).text(), TINY, label);
          }
        });
      }
    });

    test("createHandleRequest serves the original of a clean page without Markdown", async () => {
      for (const [body, options, headers] of [[CLEAN, { markdown: false }], [LINKS, {}], [CLEAN, {}, { "cache-control": "private" }], [CLEAN, {}, { "set-cookie": "a=b" }]]) {
        const handle = await createHandleRequest({ upstream: async () => respond(body, headers), ...opts, ...options });
        assert.deepEqual([handle.errors.length, handle.variants.size, handle.markdownVariants.size], [1, 0, 0]);
        const res = await handle(req("/options", READER_UA, MD_ACCEPT));
        assert.equal(res.headers.get("cache-control"), headers?.["cache-control"] ?? PUBLIC["cache-control"]);
        assert.equal(await res.text(), body);
      }
    });

    test("CLI: builds index.md alone, drops it without --markdown, and exits 1 when there is nothing to write", async () => {
      await withTmp(async (dist) => {
        const source = path.join(dist, "options", "index.html");
        const files = () => listFiles(path.join(dist, "_marque"));
        const flags = ["--markdown", "--site-origin", SITE];
        const MARKDOWN = ["options/index.md", "options/index.md.json"];

        // A page that used to have something to remove loses its compact HTML.
        await put(source, HEADED.replace("</head>", "<style>p{color:red}</style></head>"));
        assert.equal((await cli(dist, ["/options"], flags)).code, 0);
        assert.deepEqual(await files(), ["options/index.html", ...MARKDOWN]);

        await put(source, HEADED);
        const on = await cli(dist, ["/options"], flags);
        assert.deepEqual([on.code, on.stderr], [0, ""]);
        assert.match(on.stdout, /markdown\s+\/options\n/);
        assert.doesNotMatch(on.stdout, /generated \/options/);
        assert.deepEqual(await files(), MARKDOWN);

        const off = await cli(dist, ["/options"]);
        assert.equal(off.code, 1);
        assert.match(off.stderr, /error\s+\/options: core could not optimize this page/);
        assert.deepEqual(await files(), [], "turned off");

        assert.equal((await cli(dist, ["/options"], flags)).code, 0);
        await put(source, LINKS);
        const larger = await cli(dist, ["/options"], flags);
        assert.equal(larger.code, 1);
        assert.match(larger.stderr, /^marque: error\s+\/options: the Markdown is not smaller than the compact HTML\n$/);
        assert.deepEqual(await files(), []);
        assert.equal(await readFile(source, "utf8"), LINKS, "the original is never touched");
      });
    });
  });

  test("no Markdown for a page: compact HTML with the same Vary, then the original", async () => {
    await withHandlers({ markdown: true, htmlToMarkdown: () => null }, async (handlers) => {
      for (const [, make] of handlers) await assertCompactHtml(await (await make())(req("/pricing", READER_UA, MD_ACCEPT)));
    });
    await withHandlers({ markdown: true }, async ([[, makeDir], [, makePrebuilt]], dist) => {
      const handle = await makeDir();
      await assertMarkdown(await handle(req("/pricing", READER_UA, MD_ACCEPT)));
      await rm(md(dist));
      await assertCompactHtml(await handle(req("/pricing", READER_UA, MD_ACCEPT)));
      await mkdir(md(dist));
      await assertCompactHtml(await handle(req("/pricing", READER_UA, MD_ACCEPT)));
      await rm(path.join(dist, "_marque"), { recursive: true });
      assert.equal(await (await handle(req("/pricing", READER_UA, MD_ACCEPT))).text(), PRICING_HTML);

      const prebuilt = await makePrebuilt();
      prebuilt.markdownVariants.delete("/pricing");
      await assertCompactHtml(await prebuilt(req("/pricing", READER_UA, MD_ACCEPT)));
      prebuilt.variants.delete("/pricing");
      assert.equal(await (await prebuilt(req("/pricing", READER_UA, MD_ACCEPT))).text(), PRICING_HTML);
    });
  });

  test("an unreadable .md file falls back to compact HTML", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
    await withHandlers({ markdown: true }, async ([[, makeDir]], dist) => {
      await chmod(md(dist), 0o000);
      await assertCompactHtml(await (await makeDir())(req("/pricing", READER_UA, MD_ACCEPT)));
    });
  });

  test("off by default: Accept changes nothing, even with .md files on disk", async () => {
    await withHandlers({ markdown: true }, async (handlers) => {
      for (const [name, make] of handlers) {
        const handle = await make({ markdown: undefined });
        const [plain, asked] = [await handle(req("/pricing", READER_UA)), await handle(req("/pricing", READER_UA, MD_ACCEPT))];
        assertVariantHeaders(asked);
        assert.deepEqual([...asked.headers], [...plain.headers], name);
        assert.equal(await asked.text(), await plain.text(), name);
      }
    });
  });

  test("direct requests for a .md variant or its headers file are 404 in any case", async () => {
    await withHandlers({ markdown: true }, async (handlers) => {
      for (const [name, make] of handlers) {
        const handle = await make();
        const files = ["/_marque/pricing/index.md", "/_MARQUE/pricing/index.md", "/_marque/index.md", "//_marque/pricing/index.md"];
        for (const p of files.flatMap((file) => [file, `${file}.json`, `${file}.JSON`])) {
          for (const ua of [READER_UA, BROWSER_UA]) {
            const res = await handle(req(p, ua, MD_ACCEPT));
            assert.equal(res.status, 404, `${name} ${p}`);
            const text = await res.text();
            assert.ok(!text.includes(MARK) && !text.includes("canonical"), `${name} ${p}`);
          }
        }
      }
    });
  });

  const METRICS = {
    schema: "marque.metrics.v1", format: null, processingUs: null, region: null,
    compression: null, compressedBytesBefore: null, compressedBytesAfter: null,
  };

  test("metrics: format and a positive processing time for variants, nothing measured for originals", async () => {
    await withHandlers({ markdown: true }, async (handlers) => {
      for (const [name, make] of handlers) {
        const events = [];
        const handle = await make({ metrics: true, analytics: (e) => { events.push(e); } });
        const last = async (request) => {
          await handle(request);
          assert.equal(events.length, 1, name);
          const [event] = events.splice(0);
          assert.deepEqual(validateEvent(event), { ok: true }, name);
          assert.deepEqual([event.htmlBytesBefore, event.htmlBytesAfter], [null, null], name);
          return event;
        };
        // Headers a CDN might add must not become the region.
        const geo = { "cf-ray": "8f0-DFW", "x-vercel-id": "iad1::x", "x-amz-cf-pop": "IAD89" };
        for (const [accept, format] of [[MD_ACCEPT, "markdown"], [{}, "html"]]) {
          const { result, reason, metrics } = await last(req("/pricing", READER_UA, { ...accept, ...geo }));
          assert.deepEqual([result, reason], ["compact", "prebuilt"], name);
          assert.ok(Number.isSafeInteger(metrics.processingUs) && metrics.processingUs >= 1, `${name}: ${metrics.processingUs}`);
          assert.deepEqual({ ...metrics, processingUs: null }, { ...METRICS, format }, name);
        }
        const bypass = await last(req("/pricing", READER_UA, { ...MD_ACCEPT, cookie: "a=b" }));
        assert.deepEqual([bypass.result, bypass.reason, bypass.metrics], ["original", "unsafe_request_header", METRICS], name);
      }

      // A missing variant, a missing page and a failing upstream.
      const events = [];
      const options = { metrics: true, analytics: (e) => { events.push(e); } };
      const prebuilt = await handlers[1][1](options);
      prebuilt.variants.clear();
      prebuilt.markdownVariants.clear();
      await prebuilt(req("/pricing", READER_UA, MD_ACCEPT));
      let down = false;
      const failing = await handlers[1][1]({ ...options, upstream: async (r) => { if (down) throw new Error("down"); return fetchOrigin(r); } });
      down = true;
      await assert.rejects(failing(req("/pricing?a=1", READER_UA)));
      assert.deepEqual(events.map((e) => [e.result, e.reason, e.metrics]), [
        ["original", "variant_unavailable", METRICS], ["error", "upstream_error", METRICS],
      ]);
    });
  });

  test("processing time rounds to whole microseconds, and a clock that did not move is null, not 0", async (t) => {
    await withHandlers({ metrics: true }, async (handlers) => {
      for (const [name, make] of handlers) {
        const events = [];
        const handle = await make({ analytics: (e) => { events.push(e); } });
        let now;
        let step;
        const clock = t.mock.method(process.hrtime, "bigint", () => (now += step));
        try {
          for (const [ns, us] of [[1n, 1], [499n, 1], [500n, 1], [1499n, 1], [1500n, 2], [2_000_000n, 2000], [0n, null], [-5n, null]]) {
            [now, step] = [10n ** 9n, ns];
            await handle(req("/pricing", READER_UA));
            assert.equal(events.pop().metrics.processingUs, us, `${name} ${ns}ns`);
          }
        } finally {
          clock.mock.restore();
        }
      }
    });
  });

  test("Markdown without metrics records only the format; metrics off or without analytics never reads the clock", async (t) => {
    await withHandlers({ markdown: true }, async (handlers) => {
      for (const [name, make] of handlers) {
        const events = [];
        const analytics = (e) => { events.push(e); };
        const snapshot = async (handle) => {
          const out = [];
          for (const headers of [MD_ACCEPT, {}, { cookie: "a=b" }]) {
            const res = await handle(req("/pricing", READER_UA, headers));
            out.push([res.status, [...res.headers], await res.text()]);
          }
          return out;
        };
        const plain = await make();
        const quiet = await make({ metrics: true });
        const formatOnly = await make({ analytics });
        const measured = await make({ analytics, metrics: true });
        const clock = t.mock.method(process.hrtime, "bigint");
        const want = await snapshot(plain);
        assert.deepEqual(await snapshot(quiet), want, `${name}: metrics without analytics`);
        assert.deepEqual(events, []);
        assert.deepEqual(await snapshot(formatOnly), want, `${name}: analytics on`);
        assert.equal(clock.mock.callCount(), 0, name);
        clock.mock.restore();
        assert.deepEqual(events.splice(0).map((e) => e.metrics), [{ ...METRICS, format: "markdown" }, { ...METRICS, format: "html" }, undefined], name);
        assert.deepEqual(await snapshot(measured), want, `${name}: metrics on`);
      }
    });
  });

  test("README and snippets: nginx and Caddy serve compact HTML only", async () => {
    for (const snippet of [nginx, caddy]) assert.doesNotMatch(snippet, /markdown|index\.md|http_accept\b|header(?:_regexp)? Accept\b/i);
    const readme = await readFile(path.join(HERE, "README.md"), "utf8");
    assert.match(readme, /--markdown/);
    assert.match(readme, /metrics: true/);
    assert.match(readme, /`nginx\.conf` and `Caddyfile` serve compact HTML only/);
  });
});

test("a form that the page's CSS hides is in no Markdown variant, whatever read() returns", async () => {
  const form = (name, attrs = "") => `<form action="/${name}" ${attrs}><input name="q"><button>Go</button></form>`;
  const html = `<!doctype html><html><head><title>Plans</title><style>.hide{display:none}</style><script src="/a.js"></script></head><body><main><h1>Plans</h1>
${"<p>Every plan includes support, exports and an audit log.</p>".repeat(5)}${form("shown")}${form("concealed", 'class="hide"')}${"<div class='decorative-spacer-with-a-long-name'></div>".repeat(20)}</main></body></html>`;
  const respond = () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
  for (const read of [() => html, respond]) {
    const { markdownVariants, errors, markdownSkipped } = await buildVariants({ paths: ["/plans"], read, markdown: true, siteOrigin: "https://example.com" });
    assert.deepEqual([errors, markdownSkipped], [[], []]);
    assert.match(markdownVariants.get("/plans"), /## Actions[^]*\/shown/);
    assert.doesNotMatch(markdownVariants.get("/plans"), /concealed/);
  }
});

// ---------------------------------------------------------------------------
// 9. Opt-in agent observation and Markdown for clients core has no name for

/**
 * index.mjs on the real core and analytics, with a note taken of what it passes
 * to each: core's `calls` as argument lists, and the collectors' `configs`.
 */
async function loadWithSpies() {
  return withTmp(async (tmp) => {
    const real = (file) => JSON.stringify(new URL(`../../${file}`, import.meta.url).href);
    for (const name of ["actions", "html", "markdown", "negotiation", "optimize"]) {
      await put(path.join(tmp, "core", `${name}.mjs`), `export * from ${real(`core/${name}.mjs`)};\n`);
    }
    await put(path.join(tmp, "core", "index.mjs"), `
      import { inspectRequestDelivery as inspect } from ${real("core/index.mjs")};
      export * from ${real("core/index.mjs")};
      export const calls = [];
      export function inspectRequestDelivery(...args) { calls.push(args); return inspect(...args); }
    `);
    await put(path.join(tmp, "analytics", "index.mjs"), `
      import { createAnalyticsCollector as create } from ${real("analytics/index.mjs")};
      export * from ${real("analytics/index.mjs")};
      export const configs = [];
      export function createAnalyticsCollector(options) { configs.push(options); return create(options); }
    `);
    await put(path.join(tmp, "adapters", "static", "index.mjs"), await readFile(path.join(HERE, "index.mjs"), "utf8"));
    const load = (file) => import(pathToFileURL(path.join(tmp, file)).href);
    const adapter = await load("adapters/static/index.mjs");
    return { adapter, calls: (await load("core/index.mjs")).calls, configs: (await load("analytics/index.mjs")).configs };
  });
}

describe("static: opt-in agent observation and markdownByAccept", () => {
  const MD = { accept: "text/markdown" };
  const NEGOTIATED = "Accept-Encoding, User-Agent, Accept";
  const UNNAMED_UA = "ExampleFetcher/1.0";
  const INTERACTIVE_UAS = ["Claude-Agent", "Google-Agent", "ChatGPT-Agent"].map((name) => `Mozilla/5.0 (compatible; ${name}/1.0)`);
  const CRAWLER_UAS = ["GPTBot/1.2", "ClaudeBot/1.0", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"];
  const BOTH_ON = { markdown: true, markdownByAccept: true };
  const spied = loadWithSpies();
  const installed = { createDirHandler, createHandleRequest };

  const snapshot = async (response) => ({ status: response.status, headers: [...response.headers], body: await response.text() });
  const file = (dist, name) => path.join(dist, "_marque", "pricing", name);
  const get = (ua, headers = MD, p = "/pricing") => req(p, ua, headers);
  const ORIGINAL = "public, max-age=300";

  /** Both handlers of `adapter` over the same pages, with compact HTML and Markdown for each. */
  async function withHandlers(adapter, fn) {
    await withTmp(async (tmp) => {
      const dist = path.join(tmp, "dist");
      await put(path.join(dist, "pricing", "index.html"), PRICING_HTML);
      await put(path.join(dist, "guides", "migration", "index.html"), MIGRATION_HTML);
      await generateStaticDir({ distDir: dist, paths: ENROLLED_PATHS, markdown: true });
      assert.ok(existsSync(file(dist, "index.md")) && existsSync(file(dist, "index.html")));
      await fn({
        dist,
        dir: async (options) => adapter.createDirHandler({ distDir: dist, paths: ENROLLED_PATHS, ...options }),
        prebuilt: (options) => adapter.createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, origin: ORIGIN_URL, ...options }),
      });
    });
  }
  const each = ({ dir, prebuilt }) => [["createDirHandler", dir], ["createHandleRequest", prebuilt]];

  async function assertOriginal(handle, request, label) {
    const response = await handle(request);
    assert.equal(response.headers.get("cache-control"), ORIGINAL, label);
    assert.equal(await response.text(), PRICING_HTML, label);
  }

  test("off by default: no option, or a value other than true, changes any response or core call", async () => {
    const { adapter, calls } = await spied;
    await withHandlers(adapter, async (handlers) => {
      const requests = () => [
        get(READER_UA), get(READER_UA, {}), get(READER_UA, { ...MD, cookie: "a=b" }), get(UNNAMED_UA), get(BROWSER_UA),
        ...[...INTERACTIVE_UAS, ...CRAWLER_UAS].map((ua) => get(ua)), req("/nope", UNNAMED_UA, MD), req("/pricing", UNNAMED_UA, MD, "HEAD"),
      ];
      const responses = async (handle) => {
        const out = [];
        for (const request of requests()) out.push(await snapshot(await handle(request)));
        return out;
      };
      for (const [name, make] of each(handlers)) {
        for (const markdown of [false, true]) {
          const want = await responses(await make({ markdown }));
          for (const options of [
            { markdownByAccept: false, observeAgents: false }, { markdownByAccept: "true" }, { markdownByAccept: 1 }, { observeAgents: true },
            { observeAgents: true, analytics: () => {} }, { analytics: { onEvent() {}, observeAgents: true, getAgentEvidence: () => ({ host: { verified: true, family: "GPTBot" } }) } },
          ]) {
            calls.length = 0;
            assert.deepEqual(await responses(await make({ markdown, ...options })), want, `${name} ${JSON.stringify(options)}`);
            assert.ok(calls.length > 0 && calls.every((call) => call.length === 2), "core gets no options");
          }
        }
        // Accept alone turns nothing on while Markdown is off.
        const off = await responses(await make({ markdown: false }));
        for (const markdown of [false, undefined, "true", 1]) {
          assert.deepEqual(await responses(await make({ markdown, markdownByAccept: true })), off, `${name}: markdown ${markdown}`);
        }
      }
    });
    assert.equal(adapter.selectVariant(get(UNNAMED_UA), ENROLLED_PATHS, { markdownByAccept: true }), null);
    assert.equal(adapter.selectVariant(get(READER_UA), ENROLLED_PATHS, { markdownByAccept: true }), variantPath("/pricing"));
  });

  test("an unnamed client that prefers Markdown gets Markdown, and nobody else's answer changes", async () => {
    await withHandlers(installed, async (handlers) => {
      for (const [name, make] of each(handlers)) {
        const handle = await make(BOTH_ON);
        for (const ua of [READER_UA, UNNAMED_UA]) assertVariantHeaders(await handle(get(ua)), { type: "text/markdown", vary: NEGOTIATED });
        assertVariantHeaders(await handle(get(READER_UA, {})), { vary: NEGOTIATED });
        for (const accept of ["text/html", "*/*", "text/html, text/markdown", "text/markdown;q=0", "text/markdown;;"]) {
          await assertOriginal(handle, get(UNNAMED_UA, { accept }), `${name} ${accept}`);
        }
        await assertOriginal(handle, get(UNNAMED_UA, {}), name);
        for (const ua of [...INTERACTIVE_UAS, ...CRAWLER_UAS]) await assertOriginal(handle, get(ua), `${name} ${ua}`);
        await assertOriginal(handle, get(BROWSER_UA, { ...MD, "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }), `${name} navigation`);
        for (const [header, value] of Object.entries(BYPASS_HEADERS)) {
          await assertOriginal(handle, get(UNNAMED_UA, { ...MD, [header]: value }), `${name} ${header}`);
        }
      }
    });
  });

  test("selectVariant: Markdown path or null for an unnamed client, never the compact HTML path", async () => {
    assert.equal(selectVariant(get(UNNAMED_UA), ENROLLED_PATHS, BOTH_ON), markdownVariantPath("/pricing"));
    assert.equal(selectVariant(get(UNNAMED_UA, {}), ENROLLED_PATHS, BOTH_ON), null);
    assert.equal(selectVariant(get(UNNAMED_UA), ENROLLED_PATHS, { ...BOTH_ON, prefersMarkdown: () => false }), null);
    assert.equal(selectVariant(get(UNNAMED_UA, {}), ENROLLED_PATHS, { ...BOTH_ON, prefersMarkdown: () => true }), null);
    assert.equal(selectVariant(get(UNNAMED_UA, MD, "/pricing?a=1"), ENROLLED_PATHS, BOTH_ON), null);
    assert.equal(selectVariant(get(READER_UA, {}), ENROLLED_PATHS, BOTH_ON), variantPath("/pricing"));
    for (const ua of [...INTERACTIVE_UAS, ...CRAWLER_UAS]) assert.equal(selectVariant(get(ua), ENROLLED_PATHS, BOTH_ON), null, ua);
  });

  test("without usable Markdown a named reader gets compact HTML, and an unnamed client the original", async () => {
    await withHandlers(installed, async ({ dist, dir, prebuilt }) => {
      const handle = await dir(BOTH_ON);
      const markdown = await readFile(file(dist, "index.md"), "utf8");
      const check = async (label) => {
        assertVariantHeaders(await handle(get(READER_UA)), { vary: NEGOTIATED });
        await assertOriginal(handle, get(UNNAMED_UA), label);
      };
      for (const text of ["", "{", "null", '{"link":""}', '{"set-cookie":"a=b"}']) {
        await put(file(dist, "index.md.json"), text);
        await check(`index.md.json ${text}`);
      }
      await rm(file(dist, "index.md.json"));
      assertVariantHeaders(await handle(get(UNNAMED_UA)), { type: "text/markdown", vary: NEGOTIATED });
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        await chmod(file(dist, "index.md"), 0o000);
        await check("unreadable index.md");
      }
      await rm(file(dist, "index.md"));
      await check("missing index.md");
      await rm(file(dist, "index.html"));
      for (const ua of [READER_UA, UNNAMED_UA]) await assertOriginal(handle, get(ua), "no variant at all");
      await put(file(dist, "index.md"), markdown);
      assertVariantHeaders(await handle(get(UNNAMED_UA)), { type: "text/markdown", vary: NEGOTIATED });

      // Skipped by the build, rather than lost afterwards.
      const skipped = await prebuilt({ ...BOTH_ON, htmlToMarkdown: () => null });
      assert.equal(skipped.markdownVariants.size, 0);
      assertVariantHeaders(await skipped(get(READER_UA)), { vary: NEGOTIATED });
      await assertOriginal(skipped, get(UNNAMED_UA), "not converted");
    });
  });

  test("verified evidence keeps the original for an interactive agent that does not name itself", async () => {
    const evidence = (value) => selectVariant(get(UNNAMED_UA), ENROLLED_PATHS, { ...BOTH_ON, getAgentEvidence: () => value });
    assert.equal(evidence({ host: { verified: true, family: "ChatGPT-Agent" } }), null);
    for (const nothing of [null, undefined]) assert.equal(evidence(nothing), markdownVariantPath("/pricing"));
  });

  test("headers are never evidence, and core gets only evidence from the hook", async () => {
    const { adapter, calls } = await spied;
    const pick = (options, headers = {}) => {
      calls.length = 0;
      return [adapter.selectVariant(get(UNNAMED_UA, { ...MD, ...headers }), ENROLLED_PATHS, { ...BOTH_ON, ...options }), calls.map((call) => call[2])];
    };
    const plain = { markdown: true, markdownByAccept: true };
    const claims = { "x-verified-bot": "true", "cf-verified-bot": "true", "x-vercel-verified-bot": "1", forwarded: "for=192.0.2.1" };
    assert.deepEqual(pick({}, claims), [markdownVariantPath("/pricing"), [plain]]);
    // Core reads this one itself, and only to turn a request down.
    assert.deepEqual(pick({}, { "signature-agent": '"https://chatgpt.com"' }), [null, [plain]]);
    assert.deepEqual(pick({ getAgentEvidence: { host: { verified: true } } }), [markdownVariantPath("/pricing"), [plain]], "only a function is a hook");
    const host = { verified: true, family: "Google-Agent" };
    const answer = { host, markdown: false, markdownByAccept: false, verified: true, clientIp: "192.0.2.1" };
    assert.deepEqual(pick({ getAgentEvidence: () => answer }), [null, [{ ...plain, host, clientIp: "192.0.2.1" }]], "evidence sets no other option");
  });

  test("the hook's evidence reaches core without markdownByAccept, and only for a request that could be rewritten", async () => {
    const { adapter, calls } = await spied;
    const host = { verified: true, family: "GPTBot" };
    let asked = 0;
    const getAgentEvidence = () => { asked++; return { host }; };
    for (const options of [{}, { markdown: true }, { markdownByAccept: true }, { markdown: true, markdownByAccept: false }]) {
      const label = JSON.stringify(options);
      calls.length = asked = 0;
      assert.equal(adapter.selectVariant(get(READER_UA), ENROLLED_PATHS, { ...options, getAgentEvidence }), null, label);
      assert.deepEqual(calls.at(-1)[2], { host, markdown: options.markdown === true, markdownByAccept: false }, label);
      assert.equal(asked, 1, label);
      for (const request of [get(BROWSER_UA), get(UNNAMED_UA), req("/nope", READER_UA), get(READER_UA, { cookie: "a=b" })]) {
        assert.equal(adapter.selectVariant(request, ENROLLED_PATHS, { ...options, getAgentEvidence }), null, label);
      }
      assert.equal(asked, 1, `${label}: evidence cannot change a refusal`);
      // A failed hook leaves a named reader as it is without one.
      const failed = () => { throw new Error("leak"); };
      assert.equal(adapter.selectVariant(get(READER_UA, {}), ENROLLED_PATHS, { ...options, getAgentEvidence: failed }), variantPath("/pricing"), label);
      assert.equal(calls.at(-1).length, 2, label);
    }
  });

  test("a hook that throws or returns a promise means the original for unnamed clients, and changes nothing for readers", async () => {
    const { adapter } = await spied;
    await withHandlers(adapter, async (handlers) => {
      for (const [name, make] of each(handlers)) {
        for (const getAgentEvidence of [() => { throw new Error("leak"); }, async () => null, () => Promise.reject(new Error("leak"))]) {
          const events = [];
          const handle = await make({ ...BOTH_ON, observeAgents: true, analytics: (event) => { events.push(event); }, getAgentEvidence });
          await assertOriginal(handle, get(UNNAMED_UA), name);
          assertVariantHeaders(await handle(get(READER_UA)), { type: "text/markdown", vary: NEGOTIATED });
          assert.equal(events.length, 2, `${name}: both are still recorded`);
        }
      }
    });
  });

  test("the collector gets observeAgents and the hook, which is asked once per request", async () => {
    const { adapter, configs } = await spied;
    const evidence = { host: { verified: true, family: "MistralAI-User" } };
    await withHandlers(adapter, async (handlers) => {
      for (const [name, make] of each(handlers)) {
        const configOf = async (options) => {
          configs.length = 0;
          const handle = await make(options);
          assert.equal(configs.length, 1, name);
          return { config: configs[0], handle };
        };
        const onEvent = () => {};
        for (const [options, want] of [
          [{ analytics: onEvent }, false], [{ analytics: { onEvent } }, false], [{ analytics: onEvent, observeAgents: "true" }, false],
          [{ analytics: onEvent, observeAgents: true }, true], [{ analytics: { onEvent, observeAgents: true } }, true],
          [{ analytics: onEvent, ...BOTH_ON }, false], // Markdown by Accept counts nobody new
        ]) {
          const { config } = await configOf(options);
          assert.equal(config.observeAgents, want, `${name} ${JSON.stringify(options)}`);
          assert.ok(!("getAgentEvidence" in config), "no evidence source by default");
          assert.equal(config.adapter, "static");
        }

        const asked = [];
        const getAgentEvidence = (request) => { asked.push(request); return evidence; };
        const { config, handle } = await configOf({ ...BOTH_ON, analytics: onEvent, observeAgents: true, getAgentEvidence });
        const request = get(UNNAMED_UA);
        assertVariantHeaders(await handle(request), { type: "text/markdown", vary: NEGOTIATED });
        assert.deepEqual(config.getAgentEvidence(request), evidence);
        assert.deepEqual([asked.length, asked[0] === request], [1, true], name);

        // Given to analytics only, it informs events and never picks a page.
        const own = () => ({ host: { verified: true, family: "ChatGPT-Agent" } });
        const forEvents = await configOf({ ...BOTH_ON, analytics: { onEvent, observeAgents: true, getAgentEvidence: own } });
        assert.equal(forEvents.config.getAgentEvidence, own);
        assertVariantHeaders(await forEvents.handle(get(UNNAMED_UA)), { type: "text/markdown", vary: NEGOTIATED });
      }
    });
  });

  describe("real core and analytics, end to end", () => {
    const TS = "2026-12-21T17:51:16Z";
    const SIGNED = { "signature-agent": '"https://chatgpt.com"', "signature-input": 'sig1=("@authority");created=1797768000', signature: "sig1=:dGVzdA==:" };
    const AGENTS = [
      ["Claude-Agent/1.0", MD, "Claude-Agent", "browser", "interactive_agent"],
      ["ChatGPT-Agent/1.0", { ...MD, ...SIGNED }, "ChatGPT-Agent", "browser", "interactive_agent"],
      [BROWSER_UA, { ...MD, ...SIGNED }, "ChatGPT-Agent", "browser", "interactive_agent"], // only the signature names it
      ["GPTBot/1.2", MD, "GPTBot", "training", "crawler_not_eligible"],
    ];
    const agent = (family, kind, verification, prefersMarkdown = true) =>
      ({ schema: "marque.agent.v1", family, kind, verification, prefersMarkdown });
    const UNNAMED = agent(null, "unknown", "unknown");
    const bytes = { htmlBytesBefore: null, htmlBytesAfter: null };
    const origin = { ts: TS, environment: "production", adapter: "static", page: "/pricing" };
    const observation = (who, result, reason, format = null) =>
      ({ schema: "marque.agent_observation.v1", ...origin, agent: who, result, reason, format, ...bytes });
    /** A reader's event without its `metrics`, which has its own tests above. */
    const visit = (who, result, reason, format = null) =>
      ({ schema: "marque.response.v1", ...origin, reader: "Claude-User", result, reason, ...bytes, ...(who && { agent: who, format }) });

    /** Run `fn(name, open, dist)` for each handler; `open(options)` gives a handler and `take()`, its valid events so far. */
    async function withObserved(fn) {
      await withHandlers(installed, async (handlers) => {
        for (const [name, make] of each(handlers)) {
          const open = async (options) => {
            const events = [];
            const handle = await make({ observeAgents: true, analytics: { onEvent: (event) => { events.push(event); }, now: () => TS }, ...options });
            const take = () => events.splice(0).map((event) => {
              assert.deepEqual(validateAnalyticsEvent(event), { ok: true }, `${name}: ${JSON.stringify(event)}`);
              return event;
            });
            return { handle, take };
          };
          await fn(name, open, handlers.dist);
        }
      });
    }
    const withoutMetrics = (events) => events.map(({ metrics, ...event }) => event);

    test("a named reader keeps its schema and gains `agent`: claimed, and verified only by the hook", async () => {
      await withObserved(async (name, open) => {
        const forged = { "x-verified-bot": "true", "cf-verified-bot": "true" };
        for (const [getAgentEvidence, verification] of [
          [undefined, "claimed"], [() => null, "claimed"], [() => ({ verified: true }), "claimed"], [async () => ({ host: { verified: true, family: "Claude-User" } }), "claimed"],
          [() => ({ host: { verified: true, family: "Claude-User" } }), "verified"],
        ]) {
          for (const flags of [{}, BOTH_ON]) {
            const { handle, take } = await open({ ...flags, getAgentEvidence });
            const format = flags.markdown === true ? "markdown" : "html";
            assertVariantHeaders(await handle(get(READER_UA, { ...MD, ...forged })), format === "markdown" ? { type: "text/markdown", vary: NEGOTIATED } : {});
            assert.deepEqual(take(), [visit(agent("Claude-User", "reader", verification), "compact", "prebuilt", format)], `${name} ${verification}`);
          }
        }
      });
    });

    test("interactive agents and crawlers: the untouched original and one observation with core's reason", async () => {
      await withObserved(async (name, open) => {
        const plain = await open({ analytics: undefined, observeAgents: false });
        for (const [flags, reasonFor] of [
          [BOTH_ON, (reason) => reason], [{ markdown: true }, () => "not_optimized"], [{}, () => "not_optimized"],
        ]) {
          const { handle, take } = await open(flags);
          for (const [ua, headers, family, kind, reason] of AGENTS) {
            const label = `${name} ${JSON.stringify(flags)} ${family}`;
            const response = await snapshot(await handle(get(ua, headers)));
            assert.deepEqual(response, await snapshot(await plain.handle(get(ua, headers))), label);
            assert.equal(response.body, PRICING_HTML, label);
            assert.deepEqual(take(), [observation(agent(family, kind, "claimed"), "original", reasonFor(reason))], label);
          }
        }
      });
    });

    test("an unnamed client that prefers Markdown: Markdown, or the original and variant_unavailable without it", async () => {
      await withObserved(async (name, open, dist) => {
        const { handle, take } = await open(BOTH_ON);
        const isDir = name === "createDirHandler";
        assertVariantHeaders(await handle(get(UNNAMED_UA)), { type: "text/markdown", vary: NEGOTIATED });
        assert.deepEqual(take(), [observation(UNNAMED, "compact", "prebuilt", "markdown")], name);

        const lost = async (serve, events, label) => {
          await assertOriginal(serve, get(UNNAMED_UA), label);
          assert.deepEqual(events(), [observation(UNNAMED, "original", "variant_unavailable")], label);
        };
        if (isDir) {
          await put(file(dist, "index.md.json"), "{");
          await lost(handle, take, "corrupt index.md.json");
          await rm(file(dist, "index.md.json"));
          const markdown = await readFile(file(dist, "index.md"), "utf8");
          await rm(file(dist, "index.md"));
          await lost(handle, take, "missing index.md");
          await put(file(dist, "index.md"), markdown);
        } else {
          handle.markdownVariants.delete("/pricing");
          await lost(handle, take, "missing Markdown");
          const skipped = await open({ ...BOTH_ON, htmlToMarkdown: () => null });
          await lost(skipped.handle, skipped.take, "skipped by the build");
        }

        // This adapter's own rules, and core's.
        for (const [headers, reason] of [
          [{ "cache-control": "max-age=0" }, "request_bypass"], [{ "if-none-match": "*" }, "request_bypass"], [{ cookie: "a=b" }, "unsafe_request_header"],
          [{ "sec-fetch-mode": "navigate" }, "navigation_request"],
        ]) {
          await assertOriginal(handle, get(UNNAMED_UA, { ...MD, ...headers }), `${name} ${reason}`);
          assert.deepEqual(take(), [observation(UNNAMED, "original", reason)], `${name} ${JSON.stringify(headers)}`);
        }
      });
    });

    test("a reader event with an agent has `format` itself, and keeps `metrics` only when they are on", async () => {
      await withObserved(async (name, open) => {
        for (const metrics of [true, false]) {
          for (const [flags, accept, format] of [
            [{}, {}, "html"], [{ markdown: true }, {}, "html"], [{ markdown: true }, MD, "markdown"], [BOTH_ON, MD, "markdown"],
          ]) {
            const label = `${name} metrics ${metrics} ${JSON.stringify(flags)} ${format}`;
            const { handle, take } = await open({ ...flags, metrics });
            await handle(get(READER_UA, accept));
            const [event] = take();
            assert.deepEqual([event.schema, event.format], ["marque.response.v1", format], label);
            assert.deepEqual(event.agent, agent("Claude-User", "reader", "claimed", accept === MD), label);
            assert.equal("metrics" in event, metrics, label);
            if (metrics) assert.deepEqual([event.metrics.format, event.metrics.processingUs > 0], [format, true], label);

            // Without observeAgents nothing about the event is new.
            const legacy = await open({ ...flags, metrics, observeAgents: false });
            await legacy.handle(get(READER_UA, accept));
            const [old] = legacy.take();
            assert.ok(!("agent" in old) && !("format" in old), label);
            assert.equal(old.metrics?.format, metrics || flags.markdown ? format : undefined, label);
          }
        }
      });
    });

    test("`metrics` appears on an observation only when it is on", async () => {
      await withObserved(async (name, open) => {
        const { handle, take } = await open({ ...BOTH_ON, metrics: true });
        await handle(get(UNNAMED_UA));
        const [{ metrics, ...event }] = take();
        assert.deepEqual(event, observation(UNNAMED, "compact", "prebuilt", "markdown"), name);
        assert.deepEqual([metrics.format, metrics.processingUs > 0], ["markdown", true], name);
      });
    });

    test("an ordinary browser gets the original and is not recorded", async () => {
      await withObserved(async (name, open) => {
        const { handle, take } = await open(BOTH_ON);
        for (const headers of [{ accept: "text/html" }, {}, { accept: "text/html", "sec-fetch-mode": "navigate" }]) {
          await assertOriginal(handle, get(BROWSER_UA, headers), name);
        }
        assert.deepEqual(take(), [], name);
      });
    });

    test("a named reader with conflicting signals gets the original, as request_bypass", async () => {
      await withObserved(async (name, open) => {
        for (const flags of [{}, { markdown: true }, { markdownByAccept: true }, BOTH_ON]) {
          for (const family of ["GPTBot", "ChatGPT-Agent"]) {
            const label = `${name} ${JSON.stringify(flags)} ${family}`;
            const byHook = await open({ ...flags, getAgentEvidence: () => ({ host: { verified: true, family } }) });
            for (const headers of [MD, {}]) {
              await assertOriginal(byHook.handle, get(READER_UA, headers), label);
              const who = agent(null, "unknown", "unknown", headers === MD);
              assert.deepEqual(byHook.take(), [visit(who, "original", "request_bypass")], label);
            }
            // The evidence keeps the page whether or not agents are observed, or anything is recorded.
            await assertOriginal((await open({ ...flags, observeAgents: false, analytics: undefined, getAgentEvidence: () => ({ host: { verified: true, family } }) })).handle, get(READER_UA), label);
          }
        }
        // The request's own signature headers conflict too, whatever the options.
        for (const [flags, who] of [[{}, UNNAMED], [{ observeAgents: false }, null]]) {
          const { handle, take } = await open(flags);
          await assertOriginal(handle, get(READER_UA, { ...MD, ...SIGNED }), `${name} signature`);
          assert.deepEqual(withoutMetrics(take()), [visit(who, "original", "request_bypass")], `${name} signature`);
        }
      });
    });

    test("verifySignature runs at most once per request, for serving and events together", async () => {
      await withObserved(async (name, open) => {
        for (const flags of [{}, BOTH_ON]) {
          for (const ua of [READER_UA, UNNAMED_UA]) {
            const label = `${name} ${JSON.stringify(flags)} ${ua}`;
            // Replay protected: the same signature is good once.
            const seen = new Map();
            const evidence = {
              marker: "this",
              verifySignature(request) {
                assert.equal(this.marker, "this");
                seen.set(request, (seen.get(request) ?? 0) + 1);
                return seen.get(request) === 1 ? { verified: true, family: "ChatGPT-Agent" } : { verified: false };
              },
            };
            const { handle, take } = await open({ ...flags, getAgentEvidence: () => evidence });
            const requests = [get(ua), get(ua)];
            for (const request of requests) {
              await assertOriginal(handle, request, label);
              const [event] = take();
              if (ua === UNNAMED_UA) assert.deepEqual(event.agent, agent("ChatGPT-Agent", "browser", "verified"), label);
              else assert.equal(event.reason, "request_bypass", label);
            }
            assert.deepEqual([...seen.values()], [1, 1], label);

            let calls = 0;
            const failing = await open({ ...flags, getAgentEvidence: () => ({ verifySignature() { calls++; throw new Error("leak"); } }) });
            await failing.handle(get(ua));
            assert.deepEqual([calls, failing.take().length], [1, 1], `${label}: a failed check is not repeated`);
          }
        }
        // Nothing to decide and nothing to record: the check never runs.
        let idleCalls = 0;
        const idle = await open({ observeAgents: false, getAgentEvidence: () => ({ verifySignature() { idleCalls++; return null; } }) });
        await assertOriginal(idle.handle, get(BROWSER_UA, {}), name);
        assert.equal(idleCalls, 0, name);
      });
    });

    test("without observeAgents only named readers are counted, even when markdownByAccept serves others", async () => {
      await withObserved(async (name, open) => {
        const { handle, take } = await open({ ...BOTH_ON, observeAgents: false });
        assertVariantHeaders(await handle(get(UNNAMED_UA)), { type: "text/markdown", vary: NEGOTIATED });
        for (const [ua, headers] of AGENTS) await assertOriginal(handle, get(ua, headers), name);
        assert.deepEqual(take(), [], name);
        await handle(get(READER_UA));
        const events = take();
        assert.deepEqual(withoutMetrics(events), [visit(null, "compact", "prebuilt")], name);
        assert.deepEqual(Object.keys(events[0]), [...EVENT_EXTENDED_KEYS], name);
      });
    });
  });

  test("nginx and Caddy have neither option, and the README says why", async () => {
    for (const name of ["nginx.conf", "nginx-analytics.conf", "Caddyfile", "Caddyfile.analytics"]) {
      const text = await readFile(path.join(HERE, name), "utf8");
      assert.match(text, /named readers only/i, name);
      const code = text.split("\n").filter((line) => !/^\s*#/.test(line)).join("\n");
      assert.doesNotMatch(code, /http_accept\b|header(?:_regexp)? (?:\w+ )?Accept\b|verified|markdown/i, name);
    }
    const readme = await readFile(path.join(HERE, "README.md"), "utf8");
    for (const text of ["markdownByAccept", "observeAgents", "getAgentEvidence", "RFC 9110", "work only with the Node handlers", "never compact HTML"]) {
      assert.ok(readme.includes(text), text);
    }
  });

  test("markdownForReaders: named readers get Markdown for text/html and */*, compact HTML for q=0/malformed, unnamed clients stay bypassed", async () => {
    const FOR_READERS = { markdown: true, markdownForReaders: true };
    // selectVariant unit checks
    assert.equal(selectVariant(get(USER_AGENTS.readers["ChatGPT-User"], { accept: "text/html" }), ENROLLED_PATHS, FOR_READERS), markdownVariantPath("/pricing"));
    assert.equal(selectVariant(get(USER_AGENTS.readers["Claude-User"], { accept: "*/*" }), ENROLLED_PATHS, FOR_READERS), markdownVariantPath("/pricing"));
    assert.equal(selectVariant(get(USER_AGENTS.readers["Perplexity-User"], {}), ENROLLED_PATHS, FOR_READERS), markdownVariantPath("/pricing"));
    assert.equal(selectVariant(get(USER_AGENTS.readers["Claude-User"], { accept: "text/markdown;q=0" }), ENROLLED_PATHS, FOR_READERS), variantPath("/pricing"));
    assert.equal(selectVariant(get(USER_AGENTS.readers["Claude-User"], { accept: "text/markdown;;" }), ENROLLED_PATHS, FOR_READERS), variantPath("/pricing"));
    assert.equal(selectVariant(get(UNNAMED_UA, { accept: "*/*" }), ENROLLED_PATHS, { ...FOR_READERS, markdownByAccept: true }), null);
    assert.equal(selectVariant(get(USER_AGENTS.readers["Claude-User"], { accept: "*/*", "sec-fetch-mode": "navigate" }), ENROLLED_PATHS, FOR_READERS), null);
    assert.equal(selectVariant(get(USER_AGENTS.readers["ChatGPT-User"], { accept: "text/html" }), ENROLLED_PATHS, { markdown: false, markdownForReaders: true }), variantPath("/pricing"));

    // createDirHandler & createHandleRequest end-to-end
    await withHandlers(installed, async (handlers) => {
      for (const [name, make] of each(handlers)) {
        const handle = await make({ ...FOR_READERS, markdownByAccept: true });
        for (const [ua, headers] of [
          [USER_AGENTS.readers["ChatGPT-User"], { accept: "text/html" }],
          [USER_AGENTS.readers["Claude-User"], { accept: "*/*" }],
          [USER_AGENTS.readers["Perplexity-User"], {}],
        ]) {
          assertVariantHeaders(await handle(get(ua, headers)), { type: "text/markdown", vary: NEGOTIATED });
        }
        for (const accept of ["text/markdown;q=0", "text/markdown;;"]) {
          assertVariantHeaders(await handle(get(USER_AGENTS.readers["Claude-User"], { accept })), { vary: NEGOTIATED });
        }
        await assertOriginal(handle, get(UNNAMED_UA, { accept: "*/*" }), `${name}: unnamed */*`);
        await assertOriginal(handle, get(USER_AGENTS.readers["Claude-User"], { accept: "*/*", "sec-fetch-mode": "navigate" }), `${name}: nav`);
      }
      // Missing .md file falls back to compact HTML.
      await rm(file(handlers.dist, "index.md"));
      const dirHandle = await handlers.dir(FOR_READERS);
      assertVariantHeaders(await dirHandle(get(USER_AGENTS.readers["ChatGPT-User"], { accept: "text/html" })), { vary: NEGOTIATED });
    });
  });
});
