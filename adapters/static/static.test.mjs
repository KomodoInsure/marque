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

import { parseEventLine, validateEvent } from "../../analytics/index.mjs";
import { aggregateStream } from "../../cli/report.mjs";
import * as core from "../../core/index.mjs";
import { READER_PATTERN_FLAGS, READER_PATTERN_SOURCE, UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";
import { makeRequest, registerAcceptanceSuite } from "../../integration/acceptance/harness.mjs";
import { ENROLLED_PAGES, NON_READER_USER_AGENTS, STALE_HEADERS, USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import { MIGRATION_HTML, PRICING_HTML, APP_HTML } from "../../integration/site/pages.mjs";
import {
  CONDITIONAL_HEADERS, buildVariants, createDirHandler, createHandleRequest, generateStaticDir, selectVariant,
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

async function cli(dist, paths) {
  try {
    const { stdout, stderr } = await run(process.execPath, [BUILD, "--dist", dist, "--paths", paths.join(",")]);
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

function assertVariantHeaders(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("vary"), "Accept-Encoding, User-Agent");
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

describe("static: nginx.conf and Caddyfile agree with core", () => {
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

  const required = [...UNSAFE_REQUEST_HEADERS, ...FRAMEWORK_HEADERS, ...CONDITIONAL_HEADERS, "cache-control"];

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

  test("emulated nginx maps pick the same variant as selectVariant", () => {
    const key = nginx.match(/map "([^"]+)" \$marque \{/)[1];
    const ua = nginxRegex();
    const variants = variantEntries();
    const emulate = (request) => {
      const url = new URL(request.url);
      // nginx $args is the text after "?": "" for /pricing? (checked live on nginx 1.31.7),
      // which is what WHATWG URL.search gives too.
      const args = url.search.replace(/^\?/, "");
      const k = key.replace(/\$[a-z_]+/g, (v) => {
        if (v === "$marque_ua") return ua.test(request.headers.get("user-agent") ?? "") ? "1" : "0";
        if (v === "$request_method") return request.method;
        if (v === "$args") return args;
        return request.headers.get(v.slice("$http_".length).replaceAll("_", "-")) ?? "";
      });
      const marque = k === "1:GET::" ? 1 : 0;
      return variants.find(([variantKey]) => nginxKeyMatches(variantKey, `${marque}:${url.pathname}`))?.[1] ?? null;
    };
    const headerSets = [{}, ...required.map((h) => ({ [h]: BYPASS_HEADERS[h] ?? "1" })),
      { "cache-control": 'ext="unclosed, no-transform' }, { accept: "text/html" }];
    let checked = 0;
    for (const p of ["/pricing", "/pricing?", "/pricing?plan=team", "/guides/migration", "/app", "/account", "/pricing-estimator",
      "/PRICING", "/Pricing", "/pricing/", "/guides/MIGRATION"]) {
      for (const agent of [READER_UA, BROWSER_UA, "ChatGPT-User/1.0", "foo-Claude-User/1.0"]) {
        for (const method of ["GET", "HEAD"]) {
          for (const headers of headerSets) {
            const request = req(p, agent, headers, method);
            assert.equal(emulate(request), selectVariant(request, ENROLLED_PATHS), `${method} ${p} ${agent} ${JSON.stringify(headers)}`);
            checked++;
          }
        }
      }
    }
    assert.ok(checked > 1000);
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
