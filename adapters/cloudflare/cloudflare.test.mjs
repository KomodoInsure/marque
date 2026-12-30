import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

import * as analytics from "../../analytics/index.mjs";
import * as core from "../../core/index.mjs";
import {
  assertOptimized, assertPassthrough, makeRequest, registerAcceptanceSuite,
} from "../../integration/acceptance/harness.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { ENROLLED_PATHS, fetchOrigin } from "../../integration/site/origin.mjs";
import { createSharedCache } from "../../integration/test-helpers/shared-cache.mjs";
import worker, {
  DEFAULT_PATHS, assertSiteOrigin, createHandleRequest, createWorker, isTrustedActionOrigin, normalizePaths, parseSiteOrigin,
} from "./index.mjs";
import { inspectWranglerConfig, main as verifyMain, runOfflineVerify, runStagingVerify } from "./verify.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// Independent copy of the 7 framework navigation headers, in core's order. The adapter
// relies on core.UNSAFE_REQUEST_HEADERS for these; this list guards against drift.
const FRAMEWORK_HEADERS = Object.freeze([
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-action",
  "x-nextjs-data",
  "x-middleware-subrequest",
]);
const READER_UA = USER_AGENTS.readers["Claude-User"];
const BROWSER_UA = USER_AGENTS.browsers.Chrome;

// 1. The shared Kestrel acceptance suite, against real core.
registerAcceptanceSuite({
  name: "cloudflare",
  createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream }),
  core,
});

// Upstream that records every call and returns the origin response object as-is.
function recordingUpstream(respond = fetchOrigin) {
  const calls = [];
  const returned = [];
  const upstream = async (request) => {
    calls.push(request);
    const response = await respond(request);
    returned.push(response);
    return response;
  };
  return { upstream, calls, returned };
}

// Collect unhandled rejections for the duration of one test, after letting
// microtasks and a macrotask turn settle.
function trackRejections(t) {
  const seen = [];
  const listener = (reason) => seen.push(reason);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  return async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setTimeout(r, 5));
    return seen;
  };
}

describe("cloudflare: install path (default Worker export, wrangler.toml)", () => {
  test("DEFAULT_PATHS equals the Kestrel enrolled paths", () => {
    assert.deepEqual([...DEFAULT_PATHS], ENROLLED_PATHS);
    assert.ok(Object.isFrozen(DEFAULT_PATHS));
  });

  test("default export { fetch } optimizes Kestrel /pricing for a reader via global fetch", async (t) => {
    const original = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (request) => {
      seen.push(request.url);
      return fetchOrigin(request);
    };
    t.after(() => { globalThis.fetch = original; });

    assert.equal(typeof worker.fetch, "function");
    const ctx = { waitUntil() {}, passThroughOnException() {} };
    const response = await worker.fetch(makeRequest({ path: "/pricing", ua: READER_UA }), {}, ctx);
    await assertOptimized(response, "/pricing");
    assert.deepEqual(seen, ["https://kestrel.example/pricing"], "exactly one origin subrequest");

    for (const ua of [BROWSER_UA, USER_AGENTS.trainingBots.GPTBot]) {
      const spec = { path: "/pricing", ua };
      await assertPassthrough(await worker.fetch(makeRequest(spec), {}, ctx), spec);
    }
  });

  // Live workerd (wrangler 4.176.0, workerd 1.20261216.1) hands the Worker an incoming
  // Request with redirect "manual", so fetch(request) returns the origin's 301 instead of
  // following it. The default upstream must pass that Request object through unchanged.
  test("default export hands the incoming Request (redirect: manual) to global fetch as-is", async (t) => {
    const original = globalThis.fetch;
    const seen = [];
    globalThis.fetch = async (request) => {
      seen.push(request);
      return fetchOrigin(request);
    };
    t.after(() => { globalThis.fetch = original; });

    const ctx = { waitUntil() {}, passThroughOnException() {} };
    for (const ua of [READER_UA, BROWSER_UA]) {
      const request = new Request("https://kestrel.example/old-pricing", { headers: { "user-agent": ua }, redirect: "manual" });
      const response = await worker.fetch(request, {}, ctx);
      assert.equal(response.status, 301);
      assert.equal(response.headers.get("location"), "https://kestrel.example/pricing");
      assert.equal(seen.at(-1), request, "same Request object, so its redirect mode is kept");
      assert.equal(seen.at(-1).redirect, "manual");
    }
  });

  test("default export calls ctx.passThroughOnException() first, and works without ctx", async (t) => {
    const original = globalThis.fetch;
    globalThis.fetch = async (request) => fetchOrigin(request);
    t.after(() => { globalThis.fetch = original; });

    let calls = 0;
    const ctx = { waitUntil() {}, passThroughOnException() { calls += 1; } };
    await assertOptimized(await worker.fetch(makeRequest({ path: "/pricing", ua: READER_UA }), {}, ctx), "/pricing");
    assert.equal(calls, 1);
    const browser = { path: "/pricing", ua: BROWSER_UA };
    await assertPassthrough(await worker.fetch(makeRequest(browser), { MARQUE_PATHS: "/pricing" }, ctx), browser);
    assert.equal(calls, 2, "also called on the env override path");

    // Called before anything else: set even when the upstream throws.
    let seen = 0;
    const throwing = createWorker({ paths: ENROLLED_PATHS, upstream: async () => { throw new Error("boom"); } });
    await assert.rejects(throwing.fetch(makeRequest({ path: "/pricing", ua: READER_UA }), {}, { passThroughOnException() { seen += 1; } }));
    assert.equal(seen, 1);

    // No ctx, a ctx without the method, or one whose method throws: the request still works.
    for (const c of [undefined, null, {}, { passThroughOnException: 1 }, { passThroughOnException() { throw new Error("x"); } }]) {
      await assertOptimized(await worker.fetch(makeRequest({ path: "/pricing", ua: READER_UA }), {}, c), "/pricing");
    }
    await assertOptimized(await worker.fetch(makeRequest({ path: "/pricing", ua: READER_UA })), "/pricing");
  });

  test("README: reader checks use GET, never curl -I / HEAD", () => {
    const readme = readFileSync(join(here, "README.md"), "utf8");
    // Commands in sh blocks, plus inline `curl ...` spans in prose (the explicit "Never use `curl -I`" warning aside).
    const blockLines = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)].flatMap((m) => m[1].split("\n"));
    const inline = [...readme.matchAll(/`(curl [^`]*)`/g)].map((m) => m[1]).filter((c) => c !== "curl -I");
    const lines = [...blockLines, ...inline].filter((l) => /\bcurl\b/.test(l));
    assert.ok(lines.length >= 8);
    for (const line of lines) assert.doesNotMatch(line, /(?:^|[\s`])curl\s+-[a-zA-Z]*I\b|\s-I\b|--head\b/, line);
    assert.match(readme, /curl -s -o \/dev\/null -D - -A "Claude-User\/1\.0" "\$URL"/);
  });

  test("README: every `wrangler dev` command sets --local-upstream (never proxies to the live route host)", () => {
    const readme = readFileSync(join(here, "README.md"), "utf8");
    const blocks = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\\\n\s*/g, " "));
    const devCommands = blocks.flatMap((b) => b.split("\n")).filter((line) => /\bwrangler\s+dev\b/.test(line));
    assert.ok(devCommands.length > 0, "README documents a local wrangler dev run");
    for (const line of devCommands) assert.match(line, /--local-upstream\s+127\.0\.0\.1:\d+/, line);
    assert.match(readme, /wrangler deploy --dry-run/);
  });

  test("createWorker({ paths, upstream }) serves both enrolled pages", async () => {
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    for (const path of ENROLLED_PATHS) {
      await assertOptimized(await w.fetch(makeRequest({ path, ua: READER_UA }), {}, {}), path);
    }
  });

  test("env.MARQUE_PATHS overrides the enrolled paths, exact only", async () => {
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    const env = { MARQUE_PATHS: " /guides/migration " };
    await assertOptimized(await w.fetch(makeRequest({ path: "/guides/migration", ua: READER_UA }), env), "/guides/migration");
    const spec = { path: "/pricing", ua: READER_UA };
    await assertPassthrough(await w.fetch(makeRequest(spec), env), spec);

    // Wildcards and prefixes are dropped, never widened.
    for (const MARQUE_PATHS of ["/pricing*", "*", "/*", "pricing", "/pricing?x=1"]) {
      await assertPassthrough(await w.fetch(makeRequest(spec), { MARQUE_PATHS }), spec);
    }
    // Empty override falls back to the configured paths.
    await assertOptimized(await w.fetch(makeRequest(spec), { MARQUE_PATHS: "" }), "/pricing");
  });

  test("normalizePaths keeps exact paths and drops everything else", () => {
    assert.deepEqual(normalizePaths("/pricing, /guides/migration,/pricing"), ["/pricing", "/guides/migration"]);
    assert.deepEqual(normalizePaths(["/a*", "*", "b", "/c d", "/e#f", 7, null, "/ok"]), ["/ok"]);
    assert.deepEqual(normalizePaths(undefined), []);
  });

  test("wrangler.toml routes equal ENROLLED_PATHS exactly, with no wildcards", () => {
    const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
    const code = toml.split("\n").map((line) => line.replace(/#.*$/, "")).join("\n");
    assert.ok(!code.includes("*"), "no wildcard anywhere in wrangler.toml");
    assert.match(code, /^\s*main\s*=\s*"index\.mjs"\s*$/m);
    assert.match(code, /^\s*compatibility_date\s*=\s*"\d{4}-\d{2}-\d{2}"\s*$/m);

    const routesBlock = code.match(/^\s*routes\s*=\s*\[([\s\S]*?)^\s*\]/m);
    assert.ok(routesBlock, "routes array present");
    const routes = [...routesBlock[1].matchAll(/\{\s*pattern\s*=\s*"([^"]+)"\s*,\s*zone_name\s*=\s*"([^"]+)"\s*\}/g)]
      .map(([, pattern, zone]) => ({ pattern, zone }));
    assert.equal(routes.length, ENROLLED_PATHS.length);
    for (const { pattern, zone } of routes) {
      assert.ok(pattern.startsWith(zone + "/"), `${pattern} is on ${zone}`);
      assert.ok(!pattern.includes("*"));
    }
    assert.deepEqual(routes.map(({ pattern, zone }) => pattern.slice(zone.length)), ENROLLED_PATHS);
  });
});

describe("cloudflare: bypasses (reader UA on /pricing)", () => {
  const cases = {
    "viewer credentials": {
      authorization: "Bearer t",
      "proxy-authorization": "Basic dTpw",
      cookie: "kestrel_session=abc",
      "cf-access-jwt-assertion": "eyJ.x.y",
    },
    poppy: { "poppy-session": "s-123" },
    previews: {
      "x-preview": "1",
      "x-draft-mode": "1",
      "x-prerender-revalidate": "token",
      "x-vercel-protection-bypass": "secret",
    },
    "framework/RSC": {
      rsc: "1",
      "next-router-prefetch": "1",
      "next-router-state-tree": "%5B%22%22%5D",
      "next-router-segment-prefetch": "/_tree",
      "next-action": "abc123",
      "x-nextjs-data": "1",
      "x-middleware-subrequest": "middleware",
    },
  };
  for (const [group, headers] of Object.entries(cases)) {
    for (const [name, value] of Object.entries(headers)) {
      test(`${group}: ${name}`, async () => {
        const rec = recordingUpstream();
        const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
        const spec = { path: "/pricing", ua: READER_UA, headers: { [name]: value } };
        const response = await handle(makeRequest(spec));
        assert.equal(rec.calls.length, 1);
        assert.equal(response, rec.returned[0], "the origin Response object itself: no buffering, no copy");
        await assertPassthrough(response, spec);
      });
    }
  }

  test("every framework header is covered, and core lists all 7 in order", () => {
    assert.deepEqual(Object.keys(cases["framework/RSC"]).sort(), [...FRAMEWORK_HEADERS].sort());
    assert.deepEqual(core.UNSAFE_REQUEST_HEADERS.filter((h) => FRAMEWORK_HEADERS.includes(h)), [...FRAMEWORK_HEADERS]);
  });

  test("the adapter keeps no framework header list of its own (core is the single source)", () => {
    const source = readFileSync(join(here, "index.mjs"), "utf8").replace(/\/\/.*$/gm, "");
    for (const h of FRAMEWORK_HEADERS) assert.ok(!source.includes(`"${h}"`), `index.mjs hard-codes ${h}`);
  });

  test('malformed request Cache-Control: ext="unclosed, no-transform returns the origin Response object', async () => {
    const rec = recordingUpstream();
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    const spec = { path: "/pricing", ua: READER_UA, headers: { "cache-control": 'ext="unclosed, no-transform' } };
    const response = await handle(makeRequest(spec));
    assert.equal(rec.calls.length, 1);
    assert.equal(response, rec.returned[0], "the origin Response object itself: no buffering, no copy");
    assert.equal(response.bodyUsed, false);
    await assertPassthrough(response, spec);
  });

  test("browsers get the origin Response object untouched (zero buffering)", async () => {
    const rec = recordingUpstream();
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    const response = await handle(makeRequest({ path: "/pricing", ua: BROWSER_UA }));
    assert.equal(response, rec.returned[0]);
    assert.equal(response.bodyUsed, false);
  });
});

// Kestrel origin response for the request, with headers edited.
function editedOrigin({ set = {}, remove = [] } = {}) {
  return async (request) => {
    const origin = await fetchOrigin(request);
    const headers = new Headers(origin.headers);
    for (const n of remove) headers.delete(n);
    for (const [n, v] of Object.entries(set)) headers.set(n, v);
    return new Response(origin.body, { status: origin.status, headers });
  };
}

describe("cloudflare: every core.UNSAFE_REQUEST_HEADERS entry bypasses unbuffered", () => {
  test("core exports a non-empty frozen list", () => {
    assert.ok(Array.isArray(core.UNSAFE_REQUEST_HEADERS) && core.UNSAFE_REQUEST_HEADERS.length > 0);
    assert.ok(Object.isFrozen(core.UNSAFE_REQUEST_HEADERS));
    for (const required of ["proxy-authorization", "if-range", "poppy-session", "cf-access-client-id",
      "cf-access-client-secret", "cf-access-jwt-assertion", "x-preview", "x-draft-mode",
      "x-prerender-revalidate", "x-vercel-protection-bypass"]) {
      assert.ok(core.UNSAFE_REQUEST_HEADERS.includes(required), required);
    }
  });

  const VALUES = { range: "bytes=0-99", "if-range": '"etag-1"', cookie: "kestrel_session=abc", authorization: "Bearer t" };
  for (const name of core.UNSAFE_REQUEST_HEADERS) {
    test(name, async () => {
      const rec = recordingUpstream();
      const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
      const spec = { path: "/pricing", ua: READER_UA, headers: { [name]: VALUES[name] ?? "1" } };
      const response = await handle(makeRequest(spec));
      assert.equal(rec.calls.length, 1);
      assert.equal(response, rec.returned[0], "the origin Response object itself");
      assert.equal(response.bodyUsed, false);
      await assertPassthrough(response, spec);
    });
  }
});

describe("cloudflare: core handoff edge cases", () => {
  const STRIP = {
    "edge-control": "cache-maxage=3600",
    "vercel-cdn-cache-control": "public, max-age=3600",
    expires: "Wed, 21 Oct 2026 07:28:00 GMT",
    age: "120",
    pragma: "cache",
  };

  test("Edge-Control, Vercel-CDN-Cache-Control, Expires, Age, Pragma are stripped for readers", async () => {
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: editedOrigin({ set: STRIP }) });
    const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
    await assertOptimized(response, "/pricing");
    for (const name of Object.keys(STRIP)) assert.equal(response.headers.has(name), false, name);
  });

  test("...and kept, untouched, for browsers", async () => {
    const rec = recordingUpstream(editedOrigin({ set: STRIP }));
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    const response = await handle(makeRequest({ path: "/pricing", ua: BROWSER_UA }));
    assert.equal(response, rec.returned[0]);
    for (const [name, value] of Object.entries(STRIP)) assert.equal(response.headers.get(name), value, name);
  });

  const UNTRANSFORMED = {
    "Edge-Control: private": { set: { "edge-control": "private" } },
    "Edge-Control: no-store": { set: { "edge-control": "no-store" } },
    "Vercel-CDN-Cache-Control: private": { set: { "vercel-cdn-cache-control": "private" } },
    "charset=iso-8859-1": { set: { "content-type": "text/html; charset=iso-8859-1" } },
  };
  for (const [id, edit] of Object.entries(UNTRANSFORMED)) {
    test(`${id} passes through as the origin Response object`, async () => {
      const rec = recordingUpstream(editedOrigin(edit));
      const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
      const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
      assert.equal(response, rec.returned[0]);
      assert.match(await response.text(), /<style\b/, "original bytes");
    });
  }

  test("bare `?` (/pricing?) is optimized for readers", async () => {
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    await assertOptimized(await handle(makeRequest({ path: "/pricing?", ua: READER_UA })), "/pricing");
  });

  test("/pricing?a=1 passes through as the origin Response object", async () => {
    const rec = recordingUpstream();
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    const spec = { path: "/pricing?a=1", ua: READER_UA };
    const response = await handle(makeRequest(spec));
    assert.equal(response, rec.returned[0]);
    await assertPassthrough(response, spec);
  });

  test("/account is not routed in wrangler.toml", () => {
    const code = readFileSync(join(here, "wrangler.toml"), "utf8").replace(/#.*$/gm, "");
    assert.ok(!code.includes("/account"));
    assert.ok(!normalizePaths(DEFAULT_PATHS).includes("/account"));
  });

  test("/account sent straight to worker.fetch passes through untouched", async (t) => {
    const original = globalThis.fetch;
    const returned = [];
    globalThis.fetch = async (request) => {
      const r = await fetchOrigin(request);
      returned.push(r);
      return r;
    };
    t.after(() => { globalThis.fetch = original; });
    const spec = { path: "/account", ua: READER_UA };
    const response = await worker.fetch(makeRequest(spec), {}, {});
    assert.equal(response, returned[0]);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.ok(response.headers.has("set-cookie"));
    await assertPassthrough(response, spec);
  });
});

describe("cloudflare: shared-cache override headers", () => {
  const withCdnHeaders = async (request) => {
    const origin = await fetchOrigin(request);
    const headers = new Headers(origin.headers);
    headers.set("vercel-cdn-cache-control", "public, max-age=3600");
    headers.set("cloudflare-cdn-cache-control", "public, max-age=3600");
    headers.set("cdn-cache-control", "public, max-age=3600");
    return new Response(origin.body, { status: origin.status, headers });
  };

  test("stale Vercel-CDN-Cache-Control (and siblings) are removed from the reader variant", async () => {
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: withCdnHeaders });
    const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
    for (const name of ["vercel-cdn-cache-control", "cloudflare-cdn-cache-control", "cdn-cache-control"]) {
      assert.equal(response.headers.has(name), false, name);
    }
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.ok((await response.text()).includes("<td>Team</td><td>$49/seat/mo</td>"));
  });

  test("browsers keep the origin's CDN headers", async () => {
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: withCdnHeaders });
    const response = await handle(makeRequest({ path: "/pricing", ua: BROWSER_UA }));
    assert.equal(response.headers.get("vercel-cdn-cache-control"), "public, max-age=3600");
  });
});

describe("cloudflare: fail-safe", () => {
  test("a broken request object passes through", async () => {
    const rec = recordingUpstream(async () => new Response("ok"));
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    const broken = { url: "https://kestrel.example/pricing", method: "GET", headers: { has() { throw new Error("x"); }, get() { throw new Error("x"); } } };
    const response = await handle(broken);
    assert.equal(response, rec.returned[0]);
  });

  test("an unreadable origin response is returned as-is", async () => {
    const weird = {
      status: 200,
      headers: new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" }),
      body: new ReadableStream(),
      bodyUsed: false,
      clone() { throw new Error("boom"); },
    };
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: async () => weird });
    assert.equal(await handle(makeRequest({ path: "/pricing", ua: READER_UA })), weird);
  });

  test("an origin body that errors mid-stream yields the origin response", async () => {
    const upstream = async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("<html>")); c.error(new Error("reset")); },
    }), { headers: { "content-type": "text/html", "cache-control": "public" } });
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream });
    const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
    assert.equal(response.headers.get("cache-control"), "public");
  });

  test("empty path list never optimizes", async () => {
    const handle = createHandleRequest({ paths: [], upstream: fetchOrigin });
    const spec = { path: "/pricing", ua: READER_UA };
    await assertPassthrough(await handle(makeRequest(spec)), spec);
  });
});

// Static import graph from adapters/cloudflare/index.mjs, following relative imports into core.
const IMPORT_RE = /^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"']+)["']/gm;
function runtimeGraph(file, seen = new Set()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  for (const m of source.matchAll(IMPORT_RE)) {
    assert.ok(m[1].startsWith("./") || m[1].startsWith("../"), `${file} imports ${m[1]}`);
    runtimeGraph(resolve(dirname(file), m[1]), seen);
  }
  return seen;
}

describe("cloudflare: Workers runtime portability", () => {
  const entry = join(here, "index.mjs");
  const graph = [...runtimeGraph(entry)];

  test("the Worker's whole import graph uses Web APIs only", () => {
    const root = join(here, "..", "..");
    const files = graph.map((f) => f.slice(root.length + 1).replaceAll("\\", "/")).sort();
    assert.deepEqual(files, [
      "adapters/cloudflare/index.mjs",
      "analytics/index.mjs", "analytics/schema.mjs", "analytics/sinks.mjs",
      "core/actions.mjs", "core/agents.mjs", "core/html.mjs", "core/index.mjs", "core/markdown.mjs", "core/negotiation.mjs", "core/optimize.mjs", "core/policy.mjs", "core/reader.mjs", "core/responsive.mjs",
    ]);
    assert.equal(files.length, 14);
    for (const file of graph) {
      const source = readFileSync(file, "utf8");
      // A JSDoc line may name a type as import("./x.mjs").T, which loads nothing.
      assert.doesNotMatch(source.replace(/^\s*\*.*$/gm, ""), /\bimport\s*\(/, `${file} uses dynamic import()`);
      assert.doesNotMatch(source, /["']node:/, `${file} references node:*`);
      assert.doesNotMatch(source, /\brequire\s*\(/, `${file} uses require()`);
      for (const nodeOnly of ["process.", "Buffer", "__dirname", "__filename", "global."]) {
        assert.ok(!source.includes(nodeOnly), `${file} uses Node-only ${nodeOnly}`);
      }
    }
  });

  test("the adapter does not duplicate core's optimizer or policy", () => {
    const source = readFileSync(entry, "utf8");
    assert.match(source, /from\s+["']\.\.\/\.\.\/core\/index\.mjs["']/);
    for (const marker of ["transformHtml", "responseEligibility", "UNSAFE_REQUEST_HEADERS", "isReader", "<style", "ld+json"]) {
      assert.ok(!source.includes(marker), `adapter reimplements ${marker}`);
    }
  });

  const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
  test("the default Worker runs under Bun against Kestrel /pricing", { skip: bun.status !== 0 && "bun not installed" }, () => {
    const script = `
      import worker from ${JSON.stringify(entry)};
      import { fetchOrigin } from ${JSON.stringify(join(here, "..", "..", "integration", "site", "origin.mjs"))};
      globalThis.fetch = fetchOrigin;
      const mk = (ua) => new Request("https://kestrel.example/pricing", { headers: { "user-agent": ua } });
      const origin = await (await fetchOrigin(mk("x"))).text();
      const r = await worker.fetch(mk(${JSON.stringify(READER_UA)}), {}, {});
      const html = await r.text();
      const b = await worker.fetch(mk(${JSON.stringify(BROWSER_UA)}), {}, {});
      console.log(JSON.stringify({
        cc: r.headers.get("cache-control"), vary: r.headers.get("vary"),
        smaller: html.length < origin.length, team: html.includes("<td>Team</td><td>$49/seat/mo</td>"),
        noStyle: !/<style/i.test(html), browserSame: (await b.text()) === origin,
      }));
    `;
    const run = spawnSync("bun", ["-e", script], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").pop()), {
      cc: "private, no-store", vary: "Accept-Encoding, User-Agent",
      smaller: true, team: true, noStyle: true, browserSame: true,
    });
  });
});

// 2. The optional onDecision observer: off by default, and never able to change,
// delay or break what is served.
describe("cloudflare: optional onDecision hook", () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const snapshot = async (response) => ({
    status: response.status,
    headers: [...response.headers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    body: Buffer.from(await response.arrayBuffer()).toString("hex"),
  });

  const OBSERVERS = {
    "sync throw": () => { throw new Error("observer sync"); },
    "async reject": async () => { throw new Error("observer async"); },
    "rejected promise": () => Promise.reject(new Error("observer rejected")),
    "non-function 123": 123,
    "non-function string": "log",
    "non-function object": { onDecision() {} },
  };

  test("without onDecision: default export and createHandleRequest add no headers beyond core's", async (t) => {
    const original = globalThis.fetch;
    globalThis.fetch = async (request) => fetchOrigin(request);
    t.after(() => { globalThis.fetch = original; });

    for (const path of ENROLLED_PATHS) {
      const viaCore = await snapshot(await core.optimize(
        makeRequest({ path, ua: READER_UA }), await fetchOrigin(makeRequest({ path, ua: READER_UA })), ENROLLED_PATHS));
      const viaDefault = await snapshot(await worker.fetch(makeRequest({ path, ua: READER_UA }), {}, ctx));
      const viaHandle = await snapshot(await createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin })(makeRequest({ path, ua: READER_UA })));
      assert.deepEqual(viaDefault, viaCore, `${path}: default export equals core.optimize exactly`);
      assert.deepEqual(viaHandle, viaCore, `${path}: createHandleRequest equals core.optimize exactly`);
      assert.ok(viaDefault.headers.every(([name]) => !/marque|decision|debug/i.test(name)), "no diagnostic headers");

      const browser = { path, ua: BROWSER_UA };
      await assertPassthrough(await worker.fetch(makeRequest(browser), {}, ctx), browser);
    }
  });

  test("without onDecision: no diagnostic routes; unknown paths return the upstream response object", async () => {
    const rec = recordingUpstream();
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    for (const path of ["/__marque", "/__marque/decision", "/.well-known/marque", "/marque/debug", "/_decision"]) {
      for (const ua of [READER_UA, BROWSER_UA]) {
        const a = await handle(makeRequest({ path, ua }));
        assert.equal(a, rec.returned.at(-1), `${path}: createHandleRequest returns the origin object`);
        assert.equal(a.status, 404);
        const b = await w.fetch(makeRequest({ path, ua }), {}, ctx);
        assert.equal(b, rec.returned.at(-1), `${path}: createWorker returns the origin object`);
      }
    }
  });

  for (const [label, onDecision] of Object.entries(OBSERVERS)) {
    test(`onDecision ${label}: createHandleRequest serves byte-identical responses, no unhandled rejections`, async (t) => {
      const settle = trackRejections(t);
      const plain = createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
      const observed = createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, onDecision });
      for (const path of ENROLLED_PATHS) {
        for (const ua of [READER_UA, BROWSER_UA, ...Object.values(USER_AGENTS.readers)]) {
          const want = await snapshot(await plain(makeRequest({ path, ua })));
          const got = await snapshot(await observed(makeRequest({ path, ua })));
          assert.deepEqual(got, want, `${path} ${ua}`);
        }
        await assertOptimized(await observed(makeRequest({ path, ua: READER_UA })), path);
      }
      assert.deepEqual(await settle(), []);
    });

    test(`onDecision ${label}: createWorker (default and env.MARQUE_PATHS) serves byte-identical responses`, async (t) => {
      const settle = trackRejections(t);
      const plain = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
      const observed = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, onDecision });
      const envs = [{}, undefined, { MARQUE_PATHS: "/pricing" }, { MARQUE_PATHS: "/guides/migration,/pricing" }, { MARQUE_PATHS: "off" }];
      for (const env of envs) {
        for (const path of ENROLLED_PATHS) {
          for (const ua of [READER_UA, BROWSER_UA]) {
            const want = await snapshot(await plain.fetch(makeRequest({ path, ua }), env, ctx));
            const got = await snapshot(await observed.fetch(makeRequest({ path, ua }), env, ctx));
            assert.deepEqual(got, want, `${JSON.stringify(env)} ${path} ${ua}`);
          }
        }
      }
      await assertOptimized(await observed.fetch(makeRequest({ path: "/pricing", ua: READER_UA }), { MARQUE_PATHS: "/pricing" }, ctx), "/pricing");
      assert.deepEqual(await settle(), []);
    });
  }

  test("ineligible requests return the exact origin Response, unbuffered, without calling onDecision", async (t) => {
    const settle = trackRejections(t);
    let calls = 0;
    const onDecision = () => { calls += 1; throw new Error("must not run"); };
    const rec = recordingUpstream();
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream, onDecision });
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream, onDecision });
    const cases = [
      { path: "/pricing", ua: BROWSER_UA },
      { path: "/pricing", ua: READER_UA, headers: { cookie: "kestrel_session=abc" } },
      { path: "/app", ua: READER_UA },
      { path: "/pricing-estimator", ua: READER_UA },
    ];
    for (const spec of cases) {
      for (const [name, run] of [
        ["createHandleRequest", (req) => handle(req)],
        ["createWorker", (req) => w.fetch(req, {}, ctx)],
        ["createWorker env override", (req) => w.fetch(req, { MARQUE_PATHS: "/pricing" }, ctx)],
      ]) {
        const response = await run(makeRequest(spec));
        assert.equal(response, rec.returned.at(-1), `${name} ${spec.path}: same object`);
        assert.equal(response.bodyUsed, false, `${name} ${spec.path}: body not read`);
      }
    }
    assert.equal(calls, 0, "onDecision never invoked for ineligible requests");
    assert.deepEqual(await settle(), []);
  });

  // Happy path: a normal spy receives exactly one plain core snapshot per eligible
  // request, across all four core outcomes, with no URL, body or header text.
  const SNAPSHOT_KEYS = ["bytesAfter", "bytesBefore", "outcome", "reason"];
  function assertSnapshot(seen, label) {
    assert.equal(seen.length, 1, `${label}: exactly one decision`);
    const d = seen[0];
    assert.equal(Object.getPrototypeOf(d), Object.prototype, `${label}: plain object`);
    assert.deepEqual(Object.keys(d).sort(), SNAPSHOT_KEYS, `${label}: exact keys`);
    assert.equal(typeof d.outcome, "string");
    assert.match(d.reason, /^[a-z0-9]+(?:_[a-z0-9]+)*$/, `${label}: snake_case reason`);
    const text = JSON.stringify(d);
    for (const leak of ["http", "kestrel", "/pricing", "<", "cache-control", "set-cookie", "Kestrel", "Starter"])
      assert.ok(!text.includes(leak), `${label}: snapshot leaks ${leak}`);
    return d;
  }
  // Every way to reach the spy: createHandleRequest, createWorker default, and env override.
  function spiedHandlers(upstream) {
    const runs = [];
    const make = (label, build) => {
      const seen = [];
      runs.push({ label, seen, handle: build((d) => { seen.push(d); }) });
    };
    make("createHandleRequest", (onDecision) => createHandleRequest({ paths: ENROLLED_PATHS, upstream, onDecision }));
    make("createWorker default", (onDecision) => {
      const w = createWorker({ paths: ENROLLED_PATHS, upstream, onDecision });
      return (request) => w.fetch(request, {}, ctx);
    });
    make('createWorker env.MARQUE_PATHS="/pricing"', (onDecision) => {
      const w = createWorker({ paths: [], upstream, onDecision });
      return (request) => w.fetch(request, { MARQUE_PATHS: "/pricing" }, ctx);
    });
    return runs;
  }
  const editedOrigin = ({ status, set = {} }) => async (request) => {
    const origin = await fetchOrigin(new Request(request.url, { method: request.method }));
    const headers = new Headers(origin.headers);
    for (const [n, v] of Object.entries(set)) headers.set(n, v);
    return new Response(origin.body, { status: status ?? origin.status, headers });
  };
  const htmlResponse = (body) => new Response(body, {
    status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
  });

  test("onDecision spy: optimized /pricing yields one 4-key snapshot (handleRequest, Worker default, env.MARQUE_PATHS)", async () => {
    for (const { label, seen, handle } of spiedHandlers(fetchOrigin)) {
      const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
      await assertOptimized(response, "/pricing");
      const d = assertSnapshot(seen, label);
      assert.equal(d.outcome, "optimized", label);
      assert.equal(d.reason, "optimized", label);
      assert.ok(Number.isInteger(d.bytesAfter) && d.bytesAfter > 0, label);
      assert.ok(Number.isInteger(d.bytesBefore) && d.bytesBefore > d.bytesAfter, label);
    }
  });

  test("onDecision spy: minimal public HTML with nothing to strip yields unchanged/no_change", async () => {
    const MINIMAL = "<!doctype html><html><head><title>Kestrel pricing</title></head><body><h1>Pricing</h1><p>Starter is $19 per seat per month, billed monthly on every plan.</p></body></html>";
    const responses = [];
    const upstream = async () => { const r = htmlResponse(MINIMAL); responses.push(r); return r; };
    for (const { label, seen, handle } of spiedHandlers(upstream)) {
      const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
      assert.equal(response, responses.at(-1), `${label}: exact origin Response`);
      const d = assertSnapshot(seen, label);
      assert.equal(d.outcome, "unchanged", label);
      assert.equal(d.reason, "no_change", label);
      assert.ok(Number.isInteger(d.bytesBefore) && d.bytesBefore > 0, label);
      assert.equal(d.bytesAfter, d.bytesBefore, label);
    }
  });

  const responseBypasses = {
    "origin Cache-Control: private": editedOrigin({ set: { "cache-control": "private" } }),
    "origin 404": editedOrigin({ status: 404 }),
    "origin Set-Cookie": editedOrigin({ set: { "set-cookie": "kestrel_session=abc; Path=/" } }),
  };
  for (const [name, respond] of Object.entries(responseBypasses)) {
    test(`onDecision spy: ${name} yields one bypass snapshot and the exact origin Response`, async () => {
      const rec = recordingUpstream(respond);
      for (const { label, seen, handle } of spiedHandlers(rec.upstream)) {
        const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
        assert.equal(response, rec.returned.at(-1), `${label}: exact origin Response`);
        const d = assertSnapshot(seen, label);
        assert.equal(d.outcome, "bypass", label);
        assert.ok(d.reason.length > 0, label);
        assert.equal(d.bytesBefore, null, label);
        assert.equal(d.bytesAfter, null, label);
      }
    });
  }

  const fallbacks = {
    "malformed unclosed <script>": '<!doctype html><html><head><title>Kestrel pricing</title></head><body><p>Starter is $19/seat/mo on every plan.</p><script>var unclosed = "',
    "empty 200 text/html body": "",
  };
  assert.equal(Buffer.byteLength(fallbacks["empty 200 text/html body"]), 0);
  for (const [name, body] of Object.entries(fallbacks)) {
    test(`onDecision spy: ${name} yields one fallback snapshot and the exact origin Response`, async () => {
      const rec = recordingUpstream(async () => htmlResponse(body));
      for (const { label, seen, handle } of spiedHandlers(rec.upstream)) {
        const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
        assert.equal(response, rec.returned.at(-1), `${label}: exact origin Response`);
        const d = assertSnapshot(seen, label);
        assert.equal(d.outcome, "fallback", label);
        assert.ok(d.reason.length > 0, label);
        const expectedBytes = Buffer.byteLength(body);
        assert.equal(d.bytesBefore, expectedBytes, `${label}: bytesBefore`);
        assert.equal(d.bytesAfter, expectedBytes, `${label}: bytesAfter`);
      }
    });
  }

  test("source contract: onDecision is isolated, optional, and adds no node:*, routes or headers", () => {
    const source = readFileSync(join(here, "index.mjs"), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/.*$/gm, "$1");

    // Wrapped with error isolation: sync throw caught, async rejection swallowed.
    const wrap = code.match(/function\s+wrapOnDecision\s*\(\s*onDecision\s*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(wrap, "wrapOnDecision helper present");
    assert.match(wrap[1], /typeof\s+onDecision\s*!==\s*["']function["']\s*\)\s*return\s+undefined/);
    assert.match(wrap[1], /try\s*\{[\s\S]*Promise\.resolve\(\s*onDecision\(/);
    assert.match(wrap[1], /\.catch\(\s*\(\)\s*=>\s*\{\s*\}\s*\)/);
    assert.match(wrap[1], /\}\s*catch\s*\{/);

    // The observer is wrapped before use, and the raw one never reaches core.
    assert.match(code, /const\s+safeOnDecision\s*=\s*wrapOnDecision\(\s*onDecision\s*\)/);
    const optimizeCalls = [...code.matchAll(/\boptimize\(([^)]*)\)/g)].map((m) => m[1].split(",").map((a) => a.trim()));
    assert.ok(optimizeCalls.length >= 2, "both optimize calls present");
    const withOptions = optimizeCalls.filter((args) => args.length === 4);
    const withoutOptions = optimizeCalls.filter((args) => args.length === 3);
    assert.equal(withOptions.length, 1, "exactly one optimize call passes a 4th argument");
    assert.equal(withoutOptions.length, 1, "a plain 3-argument optimize call remains");
    assert.equal(withOptions[0][3], "options");
    assert.match(code, /observer\s*\|\|\s*markdown\s*\|\|\s*hasPolicyOptions\s*\|\|\s*activeActions\s*!==\s*null\s*\?\s*optimize\(request,\s*originResponse,\s*enrolled,\s*options\)\s*:\s*optimize\(request,\s*originResponse,\s*enrolled\)/);
    // Core always gets the request that came in, and the public URL only as an option.
    assert.doesNotMatch(code, /publicRequest|coreRequest/);
    // The one copy of a request goes to the origin, never to core, and only for an eligible request with the option on.
    const forHtml = code.match(/function\s+requestForHtml\s*\([^)]*\)\s*\{([\s\S]*?)\n\}/);
    assert.ok(forHtml, "requestForHtml helper present");
    assert.equal(code.split("new Request(").length - 1, 1);
    assert.ok(forHtml[1].includes('return new Request(request, { headers, redirect: request.redirect ?? "manual" });'));
    assert.ok(code.includes("await upstream(eligible && fetchHtmlForActions && activeActions !== null ? requestForHtml(request, activeActions) : request);"));
    assert.equal(code.split("requestForHtml(").length - 1, 2, "defined once and called once");
    assert.ok(code.includes("const pathnameOf = (request) => new URL(request.url).pathname;"), "only the path is read from the request's URL");
    assert.equal(code.split("request.url").length - 1, 1);
    // Those options are only ever the isolated observer, the policy below, the public URL for Markdown and actions, the prepared actions and, when timed, a hook that reads the clock.
    assert.match(code, /const\s+options\s*=\s*\{\s*\.\.\.\(observer\s*\?\s*\{\s*onDecision:\s*observer\s*\}\s*:\s*\{\}\),\s*\.\.\.policy,\s*\.\.\.\(markdown\s*\|\|\s*activeActions\s*!==\s*null\s*\?\s*\{\s*url:\s*siteOrigin\s*\+\s*pathnameOf\(request\)\s*\}\s*:\s*\{\}\),\s*\.\.\.\(activeActions\s*!==\s*null\s*\?\s*\{\s*actions:\s*activeActions\s*\}\s*:\s*\{\}\),\s*\.\.\.\(recordExposures\s*!==\s*null\s*\?\s*\{\s*onActionDelivery:\s*\(delivery\)\s*=>\s*\{\s*delivered\.push\(delivery\);\s*\}\s*\}\s*:\s*\{\}\),\s*\.\.\.\(isTimed\s*\?\s*\{\s*onProcessingStart:\s*\(\)\s*=>\s*\{\s*startedAt\s*=\s*monotonicNow\(\);\s*\}\s*\}\s*:\s*\{\}\),?\s*\};/);
    // Actions need a trusted site origin, and never reach the policy.
    assert.ok(code.includes("const activeActions = actions !== null && actions.actions.length > 0 && isTrustedActionOrigin(siteOrigin) ? actions : null;"));
    // markdownByAccept needs Markdown, which needs a site origin, and its evidence comes from the original request.
    assert.match(code, /const\s+markdown\s*=\s*isMarkdownOn\s*&&\s*siteOrigin\s*!==\s*null;/);
    assert.ok(code.includes("const evidence = enrolled.length > 0 ? servingEvidence(request) : null;"));
    assert.ok(code.includes("const byAccept = markdown && markdownByAccept && evidence !== null;"));
    assert.ok(code.includes("const defensive = pickSet(evidence, SERVING_EVIDENCE_KEYS);"));
    assert.ok(code.includes("const policy = { ...(markdown ? { markdown: true } : {}), ...(forReaders ? { markdownForReaders: true } : {}), ...(byAccept ? { markdownByAccept: true } : {}), ...defensive };"));
    assert.match(code, /hasPolicyOptions\s*\?\s*shouldOptimize\(request,\s*enrolled,\s*policy\)\s*:\s*shouldOptimize\(request,\s*enrolled\)/);
    assert.match(code, /if\s*\(\s*!observeAgents\s*&&\s*readerFamily\([^\n]*===\s*null\s*\)\s*return\s+null;/, "legacy counting stays reader-only");
    assert.match(code, /const\s+isTimed\s*=\s*metrics\s*&&\s*tracker\s*!==\s*null;/);
    assert.doesNotMatch(code, /\boptions(?:\.\w+|\[[^\]]*\])\s*=[^=]/, "and never changed afterwards");
    assert.doesNotMatch(code, /optimize\([^)]*\bonDecision\s*[,)]/, "raw onDecision never passed to core");
    // The observer is only ever the isolated one, the tracker's own, or both in that order.
    const observeDecision = code.match(/const\s+observeDecision\s*=([\s\S]*?);\n\s*const\s+observer\b/);
    assert.ok(observeDecision, "the tracker's own observer present");
    assert.match(observeDecision[1], /^\s*tracker\s*\?[\s\S]*tracker\.observeDecision\(markdown\s*\|\|\s*metrics\s*\?\s*snapshot\s*:\s*withoutFormat\(snapshot\)\);\s*\}\s*:\s*undefined$/);
    assert.doesNotMatch(observeDecision[1], /\b(?:onDecision|safeOnDecision)\b/, "user code is never part of it");
    const observer = code.match(/const\s+observer\s*=([\s\S]*?);\n\s*const\s+isTimed\b/);
    assert.ok(observer, "composed observer present");
    assert.match(observer[1], /safeOnDecision\s*&&\s*tracker\s*\?/);
    assert.match(observer[1], /\bobserveDecision\(snapshot\);\s*safeOnDecision\(snapshot\);/);
    assert.match(observer[1], /safeOnDecision\s*\?\?\s*observeDecision/);
    assert.doesNotMatch(observer[1], /\bonDecision\b/, "raw onDecision never composed");

    // Only core and analytics are imported, and requests analytics does not track keep the plain path.
    assert.deepEqual([...source.matchAll(IMPORT_RE)].map((m) => m[1]), ["../../core/index.mjs", "../../analytics/index.mjs"]);
    assert.match(code, /if\s*\(\s*!eligible\s*&&\s*!tracker\s*\)\s*return\s+upstream\(request\);/);

    // No Node built-ins, diagnostic routes or headers. The copied origin request, checked above, sets only Accept.
    assert.doesNotMatch(source, /["']node:/);
    assert.deepEqual(forHtml[1].match(/headers\.\w+\([^)]*\)/g).filter((call) => !/^headers\.(?:get|has)\(/.test(call)), ['headers.set("accept", "text/html")']);
    const serving = code.replace(forHtml[0], "");
    for (const marker of ["headers.append", "new Response", "new Headers", "x-marque", "/__marque", ".well-known", "console."]) {
      assert.ok(!serving.includes(marker), `index.mjs must not contain ${marker}`);
    }

    // The single header write is the opt-in, gated Cache-Control on generated reader output.
    assert.equal(serving.split("headers.set").length - 1, 1, "headers.set appears exactly once");
    assert.match(code,
      /if\s*\(\s*readerNoTransform\s*&&\s*result\s*!==\s*originResponse\s*\)\s*\{\s*try\s*\{\s*result\.headers\.set\(\s*"cache-control"\s*,\s*"private, no-store, no-transform"\s*\)\s*;\s*\}/,
      "headers.set is only the gated reader Cache-Control assignment");
    const setCalls = [...code.matchAll(/(\w+)\.headers\.set\(([^)]*)\)/g)];
    assert.equal(setCalls.length, 1);
    assert.equal(setCalls[0][1], "result");
    assert.equal(setCalls[0][2], '"cache-control", "private, no-store, no-transform"');
    assert.match(code, /env\.MARQUE_READER_NO_TRANSFORM\s*===\s*"true"/, "strict string check");
    assert.doesNotMatch(code, /MARQUE_READER_NO_TRANSFORM\s*==\s*[^=]/, "no loose equality");
    // The per-env handler cache stays keyed by the MARQUE_PATHS override only.
    const byEnvKeys = [...code.matchAll(/byEnv\.(?:get|set|has)\(\s*([^,)]+)/g)].map((m) => m[1].trim());
    assert.ok(byEnvKeys.length >= 2, "byEnv is read and written");
    for (const key of byEnvKeys) assert.equal(key, "override", "byEnv keyed only by override");
    assert.doesNotMatch(code, /byEnv\.[a-z]+\([^)]*readerNoTransform/);

    // The two serving options: exact strings from env, and nothing about them from the request.
    assert.match(code, /value\s*===\s*"true"\s*\|\|\s*\(value\s*!==\s*"false"\s*&&\s*fallback\)/);
    for (const name of ["MARKDOWN", "METRICS"]) {
      assert.match(code, new RegExp(`envFlag\\(env\\?\\.MARQUE_${name}, ${name.toLowerCase()} === true\\)`));
    }
    assert.ok(code.includes("envFlag(env?.MARQUE_MARKDOWN_BY_ACCEPT, markdownByAccept === true)"));
    assert.ok(code.includes("envFlag(env?.MARQUE_OBSERVE_AGENTS, codeObserveAgents)"));
    // The list of headers that keep a request as it came is the one place that names a signature.
    const withoutKeepList = code.replace(/const KEEP_ACCEPT_HEADERS = \[[^\]]*\];/, "");
    assert.notEqual(withoutKeepList, code);
    assert.doesNotMatch(withoutKeepList, /signature-agent|verified-?bot|signedAgent|botManagement/i, "no platform flag or header is taken as evidence");
    assert.doesNotMatch(serving, /cf-ray|cf-ipcountry|request\.cf|colo|forwarded|\baccept\b/i);
  });
});

// Live Cloudflare OPT-07 rehearsal: fetch(request) for an enrolled page returns the
// edge-cached (HIT) or freshly fetched (MISS) original HTML stamped with CF-Cache-Status.
// That status describes the cached original, so reader rewrites must drop it; every
// response the Worker does not rewrite must keep it, as the same unread Response object.
describe("cloudflare: CF-Cache-Status on edge-cached origin HTML", () => {
  const originBytes = async (path) => Buffer.byteLength(await (await fetchOrigin(makeRequest({ path }))).text());

  // Synthetic offline /pricing body that is not the Kestrel page.
  function syntheticOrigin(body, status) {
    return async () => new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "public, max-age=300",
        etag: '"synthetic-v1"',
        "cf-cache-status": status,
      },
    });
  }

  for (const status of ["HIT", "MISS"]) {
    test(`${status}: reader rewrite strips CF-Cache-Status and stale cache metadata`, async () => {
      const rec = recordingUpstream(editedOrigin({ set: { "cf-cache-status": status, age: "17" } }));
      for (const handler of [
        createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream }),
        createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream }).fetch,
      ]) {
        const response = await handler(makeRequest({ path: "/pricing", ua: READER_UA }), {}, {});
        assert.notEqual(response, rec.returned.at(-1), "a new reader Response");
        assert.equal(rec.returned.at(-1).headers.get("cf-cache-status"), status, "fixture sanity");
        for (const name of ["cf-cache-status", "age", "etag", "cdn-cache-control"]) {
          assert.equal(response.headers.has(name), false, name);
        }
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.match(response.headers.get("vary") || "", /\buser-agent\b/i);
        const out = await response.clone().text();
        assert.ok(Buffer.byteLength(out) < await originBytes("/pricing"), "reader bytes shrink");
        await assertOptimized(response, "/pricing");
      }
    });

    test(`${status}: browsers get the original Response with CF-Cache-Status verbatim`, async () => {
      const rec = recordingUpstream(editedOrigin({ set: { "cf-cache-status": status } }));
      const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
      const spec = { path: "/pricing", ua: BROWSER_UA };
      const response = await handle(makeRequest(spec));
      assert.equal(response, rec.returned[0]);
      assert.equal(response.bodyUsed, false);
      assert.equal(response.headers.get("cf-cache-status"), status);
      assert.equal(response.headers.get("cache-control"), "public, max-age=300");
      assert.equal(response.headers.get("etag"), '"pricing-v3"');
      await assertPassthrough(response, spec, ["cf-cache-status"]);
    });

    test(`${status}: no-transform and Cookie pass-throughs keep CF-Cache-Status verbatim`, async () => {
      for (const [label, set, headers] of [
        ["request no-transform", {}, { "cache-control": "no-transform" }],
        ["response no-transform", { "cache-control": "public, no-transform" }, {}],
        ["cookie", {}, { cookie: "kestrel_session=abc" }],
      ]) {
        const rec = recordingUpstream(editedOrigin({ set: { "cf-cache-status": status, ...set } }));
        const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
        const spec = { path: "/pricing", ua: READER_UA, headers };
        const response = await handle(makeRequest(spec));
        assert.equal(response, rec.returned[0], label);
        assert.equal(response.bodyUsed, false, label);
        assert.equal(response.headers.get("cf-cache-status"), status, label);
        await assertPassthrough(response, spec, ["cf-cache-status", "cache-control"]);
      }
    });

    test(`${status}: no-op and malformed HTML keep the original Response and CF-Cache-Status`, async () => {
      for (const [label, body] of [
        ["no-op", "<!doctype html><title>Pricing</title><main><h1>Pricing</h1><p>Starter costs $19 per seat.</p></main>"],
        ["malformed", "<!doctype html><title>Pricing</title><main><h1>Pricing</h1><p>Starter costs $19 per seat.</p></main><script>unclosed("],
      ]) {
        const rec = recordingUpstream(syntheticOrigin(body, status));
        const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: rec.upstream });
        const response = await handle(makeRequest({ path: "/pricing", ua: READER_UA }));
        assert.equal(response, rec.returned[0], label);
        assert.equal(response.bodyUsed, false, label);
        assert.equal(response.headers.get("cf-cache-status"), status, label);
        assert.equal(response.headers.get("etag"), '"synthetic-v1"', label);
        assert.equal(await response.text(), body, label);
      }
    });
  }
});

// 3. Opt-in env.MARQUE_READER_NO_TRANSFORM: the exact string "true" adds no-transform
// to generated reader output only. Every pass-through stays the untouched origin object.
describe("cloudflare: opt-in MARQUE_READER_NO_TRANSFORM", () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const ON = { MARQUE_READER_NO_TRANSFORM: "true" };
  const NO_TRANSFORM = "private, no-store, no-transform";
  const DEFAULT_CC = "private, no-store";
  const STALE = { "cf-cache-status": "HIT", age: "17", "cdn-cache-control": "max-age=3600" };
  const reader = (path = "/pricing", headers = {}) => makeRequest({ path, ua: READER_UA, headers });

  // Kestrel origin (fetched without the request's credentials), with headers or status edited.
  const originWith = ({ status, set = {} } = {}) => async (request) => {
    const origin = await fetchOrigin(new Request(request.url, { method: request.method }));
    const headers = new Headers(origin.headers);
    for (const [n, v] of Object.entries(set)) headers.set(n, v);
    return new Response(origin.body, { status: status ?? origin.status, headers });
  };
  const htmlOrigin = (body) => async () => new Response(body, {
    status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
  });
  const defaultRewrite = async (path) =>
    (await createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin }).fetch(reader(path), {}, ctx)).text();
  const withGlobalFetch = (t, respond) => {
    const original = globalThis.fetch;
    const returned = [];
    globalThis.fetch = async (request) => { const r = await respond(request); returned.push(r); return r; };
    t.after(() => { globalThis.fetch = original; });
    return returned;
  };
  function assertUntouchedOrigin(response, rec, cc, label) {
    assert.equal(response, rec.returned.at(-1), `${label}: exact origin Response`);
    assert.equal(response.bodyUsed, false, `${label}: body not read`);
    assert.equal(response.headers.get("cache-control"), cc, `${label}: Cache-Control untouched`);
  }

  test("default / opt-out (undefined, {}, \"false\") keeps exact private, no-store", async (t) => {
    withGlobalFetch(t, fetchOrigin);
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    for (const env of [undefined, {}, { MARQUE_READER_NO_TRANSFORM: "false" }]) {
      for (const [label, run] of [["createWorker", (r) => w.fetch(r, env, ctx)], ["default export", (r) => worker.fetch(r, env, ctx)]]) {
        const response = await run(reader());
        assert.equal(response.headers.get("cache-control"), DEFAULT_CC, `${label} ${JSON.stringify(env)}`);
        await assertOptimized(response, "/pricing");
      }
    }
  });

  test('"true" on default paths, env.MARQUE_PATHS override and default export adds no-transform to reader output', async (t) => {
    const globalReturned = withGlobalFetch(t, originWith({ set: STALE }));
    const rec = recordingUpstream(originWith({ set: STALE }));
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    const wOverride = createWorker({ paths: [], upstream: rec.upstream });
    const runs = [
      ["createWorker default paths", "/pricing", (r) => w.fetch(r, ON, ctx), rec.returned],
      ["createWorker default paths", "/guides/migration", (r) => w.fetch(r, ON, ctx), rec.returned],
      ["env.MARQUE_PATHS override", "/guides/migration", (r) => wOverride.fetch(r, { ...ON, MARQUE_PATHS: "/guides/migration" }, ctx), rec.returned],
      ["default export", "/pricing", (r) => worker.fetch(r, ON, ctx), globalReturned],
    ];
    for (const [label, path, run, returned] of runs) {
      const response = await run(reader(path));
      const origin = returned.at(-1);
      assert.notEqual(response, origin, `${label}: a new reader Response`);
      assert.equal(response.headers.get("cache-control"), NO_TRANSFORM, label);
      assert.match(response.headers.get("vary") || "", /\buser-agent\b/i, label);
      assert.ok([...response.headers].every(([name]) => !/marque|decision|debug/i.test(name)), `${label}: no diagnostic headers`);
      for (const name of [...Object.keys(STALE), "etag", "vercel-cdn-cache-control"]) {
        assert.equal(response.headers.has(name), false, `${label}: ${name} removed`);
      }
      assert.equal(await response.clone().text(), await defaultRewrite(path), `${label}: body identical to default rewrite`);
      assert.equal(origin.headers.get("cache-control"), "public, max-age=300", `${label}: origin never mutated`);
      assert.equal(origin.headers.get("cf-cache-status"), "HIT", `${label}: origin never mutated`);
    }
    // The override still passes non-enrolled paths through untouched.
    const response = await wOverride.fetch(reader("/pricing"), { ...ON, MARQUE_PATHS: "/guides/migration" }, ctx);
    assertUntouchedOrigin(response, rec, "public, max-age=300", "override non-enrolled");
  });

  test("only the exact string \"true\" enables it", async () => {
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    for (const value of [true, "TRUE", "True", " true ", "1", 1, "yes", "", null, {}]) {
      const response = await w.fetch(reader(), { MARQUE_READER_NO_TRANSFORM: value }, ctx);
      assert.equal(response.headers.get("cache-control"), DEFAULT_CC, JSON.stringify(value));
      await assertOptimized(response, "/pricing");
    }
  });

  test('disabled enrollment with "true" returns the exact origin Response', async () => {
    const rec = recordingUpstream();
    const none = createWorker({ paths: [], upstream: rec.upstream });
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    for (const [label, run] of [
      ["paths: []", (r) => none.fetch(r, ON, ctx)],
      ['MARQUE_PATHS: "off"', (r) => w.fetch(r, { ...ON, MARQUE_PATHS: "off" }, ctx)],
    ]) {
      assertUntouchedOrigin(await run(reader()), rec, "public, max-age=300", label);
    }
  });

  test('browsers and excluded paths with "true" get the exact, untouched origin Response', async () => {
    const rec = recordingUpstream();
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream });
    for (const spec of [
      { path: "/pricing", ua: BROWSER_UA },
      { path: "/app", ua: READER_UA },
      { path: "/account", ua: READER_UA },
      { path: "/pricing-estimator", ua: READER_UA },
    ]) {
      const response = await w.fetch(makeRequest(spec), ON, ctx);
      const fresh = await fetchOrigin(makeRequest(spec));
      assertUntouchedOrigin(response, rec, fresh.headers.get("cache-control"), `${spec.path} ${spec.ua}`);
      assert.deepEqual([...response.headers], [...fresh.headers], `${spec.path}: headers untouched`);
    }
  });

  test('incoming no-transform (request or response) with "true" returns the exact origin Response', async () => {
    const reqRec = recordingUpstream();
    const reqW = createWorker({ paths: ENROLLED_PATHS, upstream: reqRec.upstream });
    assertUntouchedOrigin(await reqW.fetch(reader("/pricing", { "cache-control": "no-transform" }), ON, ctx),
      reqRec, "public, max-age=300", "request no-transform");

    const resRec = recordingUpstream(originWith({ set: { "cache-control": "public, no-transform" } }));
    const resW = createWorker({ paths: ENROLLED_PATHS, upstream: resRec.upstream });
    assertUntouchedOrigin(await resW.fetch(reader(), ON, ctx), resRec, "public, no-transform", "response no-transform");
  });

  test('already-private or ineligible upstream with "true" is never overwritten', async () => {
    for (const [label, respond, cc] of [
      ["Cache-Control: private", originWith({ set: { "cache-control": "private" } }), "private"],
      ["Cache-Control: no-store", originWith({ set: { "cache-control": "no-store" } }), "no-store"],
      ["Set-Cookie", originWith({ set: { "set-cookie": "kestrel_session=abc; Path=/" } }), "public, max-age=300"],
      ["404", originWith({ status: 404 }), "public, max-age=300"],
    ]) {
      const rec = recordingUpstream(respond);
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream });
      assertUntouchedOrigin(await w.fetch(reader(), ON, ctx), rec, cc, label);
    }
  });

  test('malformed HTML and no-op with "true" return the exact origin Response', async () => {
    for (const [label, body] of [
      ["no-op", "<!doctype html><title>Pricing</title><main><h1>Pricing</h1><p>Starter costs $19 per seat.</p></main>"],
      ["malformed", "<!doctype html><title>Pricing</title><main><h1>Pricing</h1><p>Starter costs $19 per seat.</p></main><script>unclosed("],
    ]) {
      const rec = recordingUpstream(htmlOrigin(body));
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream });
      const response = await w.fetch(reader(), ON, ctx);
      assertUntouchedOrigin(response, rec, "public, max-age=300", label);
      assert.equal(await response.text(), body, label);
    }
  });

  test("concurrent mixed-flag requests on one Worker instance never leak the flag", async () => {
    const CASES = [
      { label: '"true"', env: ON, ua: READER_UA, cc: NO_TRANSFORM },
      { label: "{}", env: {}, ua: READER_UA, cc: DEFAULT_CC },
      { label: '"false"', env: { MARQUE_READER_NO_TRANSFORM: "false" }, ua: READER_UA, cc: DEFAULT_CC },
      { label: '"TRUE"', env: { MARQUE_READER_NO_TRANSFORM: "TRUE" }, ua: READER_UA, cc: DEFAULT_CC },
      { label: 'override + "true"', env: { ...ON, MARQUE_PATHS: "/pricing" }, ua: READER_UA, cc: NO_TRANSFORM },
      { label: "override + default", env: { MARQUE_PATHS: "/pricing" }, ua: READER_UA, cc: DEFAULT_CC },
      { label: 'browser "true"', env: ON, ua: BROWSER_UA, cc: "public, max-age=300" },
    ];
    // Barrier: no upstream answers until every request is in flight; then answer in reverse.
    const pending = [];
    let release;
    const allIn = new Promise((r) => { release = r; });
    const upstream = (request) => new Promise((resolveUpstream) => {
      pending.push(() => resolveUpstream(fetchOrigin(request)));
      if (pending.length === CASES.length) release();
    });
    const w = createWorker({ paths: ENROLLED_PATHS, upstream });
    const inFlight = CASES.map(({ env, ua }) => w.fetch(makeRequest({ path: "/pricing", ua }), env, ctx));
    await allIn;
    for (const answer of [...pending].reverse()) answer();
    const responses = await Promise.all(inFlight);

    const rewritten = await defaultRewrite("/pricing");
    const originBody = await (await fetchOrigin(makeRequest({ path: "/pricing" }))).text();
    for (const [i, { label, ua, cc }] of CASES.entries()) {
      assert.equal(responses[i].headers.get("cache-control"), cc, label);
      assert.equal(await responses[i].text(), ua === BROWSER_UA ? originBody : rewritten, `${label}: body`);
    }
  });

  test('onDecision spy with "true": exact counts and 4-key snapshots', async () => {
    const MINIMAL = "<!doctype html><html><head><title>Kestrel pricing</title></head><body><h1>Pricing</h1><p>Starter is $19 per seat per month, billed monthly on every plan.</p></body></html>";
    const MALFORMED = '<!doctype html><html><head><title>Kestrel pricing</title></head><body><p>Starter is $19/seat/mo on every plan.</p><script>var unclosed = "';
    for (const [label, upstream, spec, count, outcome, cc] of [
      ["optimized", fetchOrigin, { ua: READER_UA }, 1, "optimized", NO_TRANSFORM],
      ["bypass", originWith({ set: { "cache-control": "private" } }), { ua: READER_UA }, 1, "bypass", "private"],
      ["unchanged", htmlOrigin(MINIMAL), { ua: READER_UA }, 1, "unchanged", "public, max-age=300"],
      ["fallback", htmlOrigin(MALFORMED), { ua: READER_UA }, 1, "fallback", "public, max-age=300"],
      ["browser", fetchOrigin, { ua: BROWSER_UA }, 0, null, "public, max-age=300"],
      ["cookie", fetchOrigin, { ua: READER_UA, headers: { cookie: "kestrel_session=abc" } }, 0, null, "public, max-age=300"],
    ]) {
      const seen = [];
      const w = createWorker({ paths: ENROLLED_PATHS, upstream, onDecision: (d) => { seen.push(d); } });
      const response = await w.fetch(makeRequest({ path: "/pricing", ...spec }), ON, ctx);
      assert.equal(response.headers.get("cache-control"), cc, label);
      assert.equal(seen.length, count, `${label}: decision count`);
      if (count) {
        assert.deepEqual(Object.keys(seen[0]).sort(), ["bytesAfter", "bytesBefore", "outcome", "reason"], label);
        assert.equal(seen[0].outcome, outcome, label);
      }
    }
  });

  for (const [label, onDecision] of [
    ["sync throw", () => { throw new Error("observer sync"); }],
    ["async reject", async () => { throw new Error("observer async"); }],
  ]) {
    test(`onDecision ${label} with "true" still serves no-transform reader output`, async (t) => {
      const settle = trackRejections(t);
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, onDecision });
      for (const env of [ON, { ...ON, MARQUE_PATHS: "/pricing" }]) {
        const response = await w.fetch(reader(), env, ctx);
        assert.equal(response.headers.get("cache-control"), NO_TRANSFORM, JSON.stringify(env));
        assert.equal(await response.clone().text(), await defaultRewrite("/pricing"));
      }
      assert.deepEqual(await settle(), []);
    });
  }

  test("wrangler.toml lists MARQUE_READER_NO_TRANSFORM only as a commented option", () => {
    const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
    assert.match(toml, /^\s*#\s*MARQUE_READER_NO_TRANSFORM\s*=\s*"true"\s*$/m, "documented as a comment");
    const live = toml.split("\n").map((line) => line.replace(/#.*$/, "")).join("\n");
    assert.ok(!live.includes("MARQUE_READER_NO_TRANSFORM"), "absent from live config");
  });
});

// 4. Opt-in response analytics: at most one event per counted reader request, sent
// only where the programmatic option or that request's own env asks, and never able
// to change what is served.
describe("cloudflare: opt-in response analytics", () => {
  const TS = "2026-12-21T17:51:16Z";
  const READERS = USER_AGENTS.readers;
  const FACTS = "<h1>Pricing</h1><p>Starter is $19 per seat per month, billed monthly on every plan.</p>";
  const MINIMAL = `<!doctype html><html><head><title>Kestrel pricing €</title></head><body>${FACTS}</body></html>`;
  const MALFORMED = `<!doctype html><html><head><title>Kestrel pricing</title></head><body>${FACTS}<script>var unclosed = "`;
  const SHELL = '<!doctype html><html><head><title>Kestrel</title></head><body><div id="root"></div><script src="/assets/app.js"></script></body></html>';

  const byteLength = (text) => Buffer.byteLength(text);
  const reader = (path = "/pricing", headers = {}, ua = READER_UA) => makeRequest({ path, ua, headers });
  // The Kestrel origin without the request's own headers, optionally edited.
  const origin = ({ status, set = {} } = {}) => async (request) => {
    const response = await fetchOrigin(new Request(request.url));
    const headers = new Headers(response.headers);
    for (const [n, v] of Object.entries(set)) headers.set(n, v);
    return new Response(response.body, { status: status ?? response.status, headers });
  };
  const htmlOrigin = (body) => async () => new Response(body, {
    status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
  });
  const failing = (error) => async () => { throw error; };
  const goodCtx = () => ({ waitUntil() {}, passThroughOnException() {} });

  const snapshot = async (response) => ({
    status: response.status,
    headers: [...response.headers],
    body: Buffer.from(await response.arrayBuffer()).toString("hex"),
  });

  // Stands in for a Workers Analytics Engine binding, including its receiver check.
  class FakeDataset {
    points = [];
    writeDataPoint(point) {
      assert.ok(this instanceof FakeDataset, "called with the binding as receiver");
      this.points.push(point);
    }
  }
  // Independent copy of the documented layout, so a reordering fails here.
  function fromPoint({ indexes, blobs, doubles, ...rest }) {
    assert.deepEqual(rest, {});
    const [page, family, result, reason, environment, adapter, schema] = blobs;
    const [count, compact, original, error, measured, before, after, saved] = doubles;
    assert.equal(blobs.length, 7);
    assert.equal(doubles.length, 8);
    assert.deepEqual(indexes, [family]);
    assert.ok(byteLength(indexes[0]) <= 15);
    assert.deepEqual([adapter, schema, count], ["cloudflare", "marque.response.v1", 1]);
    assert.deepEqual([compact, original, error], ["compact", "original", "error"].map((r) => Number(r === result)));
    assert.equal(saved, before - after);
    if (!measured) assert.deepEqual([before, after], [0, 0]);
    return { page, reader: family, result, reason, environment, htmlBytesBefore: measured ? before : null, htmlBytesAfter: measured ? after : null };
  }
  function fromEvent(event) {
    assert.deepEqual(analytics.validateEvent(event), { ok: true });
    const { schema, ts, adapter, ...rest } = event;
    assert.equal(adapter, "cloudflare");
    return rest;
  }
  const fromLine = (line) => fromEvent(JSON.parse(line));

  function captureConsole(t) {
    const lines = [];
    t.mock.method(console, "log", (line) => { lines.push(line); });
    return lines;
  }

  const expected = (overrides = {}) => ({
    page: "/pricing", reader: "Claude-User", result: "compact", reason: "optimized", environment: "production",
    htmlBytesBefore: null, htmlBytesAfter: null, ...overrides,
  });

  // Every way to turn analytics on. Each records normalised events in `seen`, the
  // origin Response objects in `returned`, and calls in order in `log`.
  function everyWay(t, respond) {
    const consoleLines = captureConsole(t);
    const originalFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = originalFetch; });
    const way = (label, build) => {
      const log = [];
      const rec = recordingUpstream((request) => { log.push("upstream"); return respond(request); });
      const ctx = { waitUntil() { log.push("waitUntil"); }, passThroughOnException() { log.push("passThrough"); } };
      return { label, log, returned: rec.returned, ...build(rec.upstream, ctx) };
    };
    const callback = (make) => (upstream, ctx) => {
      const events = [];
      return { send: make(upstream, ctx, (e) => { events.push(e); }), seen: () => events.map(fromEvent) };
    };
    const dataset = (make) => (upstream, ctx) => {
      const binding = new FakeDataset();
      return { send: make(upstream, ctx, binding), seen: () => binding.points.map(fromPoint) };
    };
    const paths = ENROLLED_PATHS;
    return [
      way("createHandleRequest analytics: fn", callback((upstream, ctx, fn) =>
        createHandleRequest({ paths, upstream, analytics: fn }))),
      way("createWorker analytics: fn", callback((upstream, ctx, fn) => {
        const w = createWorker({ paths, upstream, analytics: fn });
        return (request, env = {}) => w.fetch(request, env, ctx);
      })),
      way("createWorker analytics: { onEvent }, env.MARQUE_PATHS", callback((upstream, ctx, onEvent) => {
        const w = createWorker({ paths: [], upstream, analytics: { onEvent } });
        return (request, env = {}) => w.fetch(request, { MARQUE_PATHS: paths.join(","), ...env }, ctx);
      })),
      way("createWorker env.MARQUE_ANALYTICS", dataset((upstream, ctx, MARQUE_ANALYTICS) => {
        const w = createWorker({ paths, upstream });
        return (request, env = {}) => w.fetch(request, { MARQUE_ANALYTICS, ...env }, ctx);
      })),
      way("default export env.MARQUE_ANALYTICS", dataset((upstream, ctx, MARQUE_ANALYTICS) => (request, env = {}) => {
        globalThis.fetch = upstream;
        return worker.fetch(request, { MARQUE_ANALYTICS, ...env }, ctx);
      })),
      way('createWorker env.MARQUE_ANALYTICS_JSON="true"', (upstream, ctx) => {
        const w = createWorker({ paths, upstream });
        const own = [];
        return {
          seen: () => own.map(fromLine),
          async send(request, env = {}) {
            const from = consoleLines.length;
            try {
              return await w.fetch(request, { MARQUE_ANALYTICS_JSON: "true", ...env }, ctx);
            } finally {
              own.push(...consoleLines.slice(from));
            }
          },
        };
      }),
      way("createWorker analytics: { jsonLog: fn }", (upstream, ctx) => {
        const lines = [];
        const w = createWorker({ paths, upstream, analytics: { jsonLog: (line) => { lines.push(line); } } });
        return { send: (request, env = {}) => w.fetch(request, env, ctx), seen: () => lines.map(fromLine) };
      }),
    ];
  }

  describe("default off", () => {
    test("no env opt-in and no option: no events, and responses identical to core's", async (t) => {
      const lines = captureConsole(t);
      const originalFetch = globalThis.fetch;
      globalThis.fetch = fetchOrigin;
      t.after(() => { globalThis.fetch = originalFetch; });
      const ctx = { passThroughOnException() {}, waitUntil() { assert.fail("waitUntil called"); } };
      const workers = [worker, ...[undefined, null, false, true, 1, "log"].map((option) =>
        createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: option }))];
      for (const path of ENROLLED_PATHS) {
        const want = await snapshot(await core.optimize(reader(path), await fetchOrigin(reader(path)), ENROLLED_PATHS));
        for (const w of workers) {
          for (const env of [undefined, null, {}, { MARQUE_ANALYTICS_ENV: "test", MARQUE_ANALYTICS_PAGE_ALIASES: '{"/pricing":"p"}', MARQUE_ANALYTICS_ENABLED: "true" }]) {
            assert.deepEqual(await snapshot(await w.fetch(reader(path), env, ctx)), want);
            const browser = { path, ua: BROWSER_UA };
            await assertPassthrough(await w.fetch(makeRequest(browser), env, ctx), browser);
          }
        }
      }
      assert.deepEqual(lines, []);
    });

    test("wrangler.toml documents every analytics setting, all commented out", () => {
      const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
      const live = toml.replace(/#.*$/gm, "");
      assert.doesNotMatch(live, /analytics|\[env\b|\[vars\]/i);
      for (const setting of [
        /^# \[\[analytics_engine_datasets\]\]\n# binding = "MARQUE_ANALYTICS"\n# dataset = "marque_analytics"$/m,
        /^# MARQUE_ANALYTICS_ENV = "production"$/m,
        /^# MARQUE_ANALYTICS_JSON = "true"$/m,
        /^# MARQUE_ANALYTICS_PAGE_ALIASES = '\{"\/pricing":"pricing"/m,
        /^# \[env\.staging\]\n# routes = \[$/m,
        /^# \[env\.staging\.vars\]\n# MARQUE_ANALYTICS_ENV = "test"$/m,
        /^# \[\[env\.staging\.analytics_engine_datasets\]\]\n# binding = "MARQUE_ANALYTICS"\n# dataset = "marque_analytics_test"$/m,
      ]) assert.match(toml, setting);
    });

    test("wrangler.toml keeps the analytics kill switch out of the opt-in [vars] block", () => {
      const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
      const paragraphs = toml.split(/\n{2,}/);
      const optIn = paragraphs.filter((p) => /^# \[vars\]$/m.test(p));
      assert.equal(optIn.length, 1);
      assert.match(optIn[0], /^# MARQUE_ANALYTICS_JSON = "true"$/m);
      assert.doesNotMatch(optIn[0], /MARQUE_ANALYTICS_ENABLED/);

      const killSwitch = paragraphs.filter((p) => p.includes("MARQUE_ANALYTICS_ENABLED"));
      assert.equal(killSwitch.length, 1);
      assert.match(killSwitch[0], /^# Kill switch\b[\s\S]*Keep commented while collecting[\s\S]*\n# MARQUE_ANALYTICS_ENABLED = "false"$/);
      // Uncommented where it stands, it must still land in [vars], not in the dataset table.
      const at = (text) => toml.indexOf(text);
      assert.ok(at("# [vars]") < at(killSwitch[0]) && at(killSwitch[0]) < at("# [[analytics_engine_datasets]]"));
    });
  });

  // [label, request, respond, expected event fields, body whose bytes are reported as both counts]
  const OUTCOMES = [
    ["no_change", {}, htmlOrigin(MINIMAL), { result: "original", reason: "no_change" }, MINIMAL],
    ["private", {}, origin({ set: { "cache-control": "private" } }), { result: "original", reason: "cache_control_forbidden" }],
    ["Set-Cookie", {}, origin({ set: { "set-cookie": "a=b" } }), { result: "original", reason: "response_set_cookie" }],
    ["JSON", {}, origin({ set: { "content-type": "application/json" } }), { result: "original", reason: "not_html" }],
    ["301", {}, async () => new Response(null, { status: 301, headers: { location: "/x" } }), { result: "original", reason: "status_not_200" }],
    ["malformed HTML", {}, htmlOrigin(MALFORMED), { result: "original", reason: "malformed_html" }, MALFORMED],
    ["SPA shell", {}, htmlOrigin(SHELL), { result: "original", reason: "html_shell" }, SHELL],
    ["empty body", {}, htmlOrigin(""), { result: "original", reason: "empty_body" }, ""],
    ["raw gzip", {}, htmlOrigin(gzipSync(MINIMAL)), { result: "original", reason: "binary_body" }],
    ["query string", { path: "/pricing?plan=team" }, origin(), { result: "original", reason: "query_string" }],
    ["Cookie", { headers: { cookie: "a=b" } }, origin(), { result: "original", reason: "unsafe_request_header" }],
    ["Authorization", { headers: { authorization: "Bearer t" } }, origin(), { result: "original", reason: "unsafe_request_header" }],
    ["RSC", { headers: { rsc: "1" } }, origin(), { result: "original", reason: "unsafe_request_header" }],
    ["request no-transform", { headers: { "cache-control": "no-transform" } }, origin(), { result: "original", reason: "request_no_transform" }],
    ["malformed request Cache-Control", { headers: { "cache-control": 'ext="unclosed, no-transform' } }, origin(),
      { result: "original", reason: "request_cache_control_malformed" }],
    ["404", {}, origin({ status: 404 }), { result: "error", reason: "upstream_4xx" }],
    ["500", {}, origin({ status: 500 }), { result: "error", reason: "upstream_5xx" }],
    ["404 on a bypassed request", { headers: { cookie: "a=b" } }, origin({ status: 404 }), { result: "error", reason: "upstream_4xx" }],
    ["500 on a bypassed request", { path: "/pricing?a=1" }, origin({ status: 500 }), { result: "error", reason: "upstream_5xx" }],
  ];

  describe("one event per counted request", () => {
    for (const env of [{}, { MARQUE_READER_NO_TRANSFORM: "true" }]) {
      test(`compact/optimized with exact HTML bytes, for every reader and page ${JSON.stringify(env)}`, async (t) => {
        for (const { label, send, seen, log } of everyWay(t, fetchOrigin)) {
          const want = [];
          for (const path of ENROLLED_PATHS) {
            const before = byteLength(await (await fetchOrigin(reader(path))).text());
            for (const [family, ua] of Object.entries(READERS)) {
              const response = await send(reader(path, {}, ua), env);
              const noTransform = env.MARQUE_READER_NO_TRANSFORM && !label.startsWith("createHandleRequest");
              assert.equal(response.headers.get("cache-control"), noTransform ? "private, no-store, no-transform" : "private, no-store", label);
              assert.ok([...response.headers].every(([name]) => !/marque|analytics|decision/i.test(name)), label);
              const after = byteLength(await response.text());
              assert.ok(before > after && after > 0);
              want.push(expected({ page: path, reader: family, htmlBytesBefore: before, htmlBytesAfter: after }));
            }
          }
          assert.deepEqual(seen(), want, label);
          assert.ok(!log.includes("waitUntil"), `${label}: synchronous sinks need no waitUntil`);
        }
      });
    }

    for (const [name, spec, respond, fields, body] of OUTCOMES) {
      test(`${fields.result}/${fields.reason}: ${name} returns the exact origin Response`, async (t) => {
        const bytes = body === undefined ? null : byteLength(body);
        for (const { label, send, seen, returned } of everyWay(t, respond)) {
          const response = await send(makeRequest({ path: "/pricing", ua: READER_UA, ...spec }));
          assert.equal(returned.length, 1, label);
          assert.equal(response, returned[0], label);
          assert.equal(response.bodyUsed, false, label);
          assert.deepEqual(seen(), [expected({ ...fields, htmlBytesBefore: bytes, htmlBytesAfter: bytes })], label);
        }
      });
    }

    for (const [name, error, reason] of [
      ["Error", new Error("connect failed"), "upstream_error"],
      ["DOMException TimeoutError", new DOMException("timed out", "TimeoutError"), "upstream_timeout"],
    ]) {
      test(`error/${reason}: a thrown ${name} still rejects, with passThroughOnException armed first`, async (t) => {
        for (const { label, send, seen, log } of everyWay(t, failing(error))) {
          for (const spec of [{}, { headers: { cookie: "a=b" } }]) {
            log.length = 0;
            await assert.rejects(async () => send(makeRequest({ path: "/pricing", ua: READER_UA, ...spec })), (thrown) => thrown === error, label);
            assert.deepEqual(log, label.startsWith("createHandleRequest") ? ["upstream"] : ["passThrough", "upstream"], label);
          }
          assert.deepEqual(seen(), Array(2).fill(expected({ result: "error", reason })), label);
        }
      });
    }

    test("the exact Analytics Engine data point", async () => {
      const MARQUE_ANALYTICS = new FakeDataset();
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
      const response = await w.fetch(reader("/guides/migration", {}, READERS["Perplexity-User"]), { MARQUE_ANALYTICS }, goodCtx());
      const before = byteLength(await (await fetchOrigin(reader("/guides/migration"))).text());
      const after = byteLength(await response.text());
      assert.deepEqual(MARQUE_ANALYTICS.points, [{
        indexes: ["Perplexity-User"],
        blobs: ["/guides/migration", "Perplexity-User", "compact", "optimized", "production", "cloudflare", "marque.response.v1"],
        doubles: [1, 1, 0, 0, 1, before, after, before - after],
      }]);
    });
  });

  test("Response.error() from upstream is returned as is and recorded as error/invalid_response", async (t) => {
    const want = expected({ result: "error", reason: "invalid_response" });
    for (const way of everyWay(t, async () => Response.error())) {
      for (const request of [reader(), reader("/pricing?a=1")]) {
        const response = await way.send(request);
        assert.equal(response, way.returned.at(-1), way.label);
        assert.deepEqual([response.type, response.status], ["error", 0], way.label);
      }
      assert.deepEqual(way.seen(), [want, want], way.label);
    }
  });

  test("ignored traffic: no events and the exact, unread origin Response", async (t) => {
    const others = { ...USER_AGENTS.browsers, ...USER_AGENTS.searchCrawlers, ...USER_AGENTS.trainingBots, ...USER_AGENTS.ambiguous };
    const specs = [
      ...Object.values(others).map((ua) => ({ path: "/pricing", ua })),
      { path: "/pricing", ua: READER_UA, method: "HEAD" },
      { path: "/pricing", ua: READER_UA, method: "POST", body: "plan=team" },
      ...["/app", "/account", "/pricing-estimator", "/pricing/", "/PRICING", "/"].map((path) => ({ path, ua: READER_UA })),
      { path: "/pricing", ua: READER_UA, headers: { "x-middleware-subrequest": "middleware" } },
    ];
    for (const { label, send, seen, returned } of everyWay(t, fetchOrigin)) {
      for (const spec of specs) {
        const name = `${label}: ${JSON.stringify(spec)}`;
        const response = await send(makeRequest(spec));
        assert.equal(response, returned.at(-1), name);
        assert.equal(response.bodyUsed, false, name);
        await assertPassthrough(response, spec);
      }
      assert.deepEqual(seen(), [], label);
    }
  });

  test("Marque's own subrequests are not counted, and are served as they are without analytics", async (t) => {
    const plain = createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    for (const { label, send, seen, returned } of everyWay(t, fetchOrigin)) {
      for (const name of ["x-marque-bypass", "x-marque-origin-fetch"]) {
        assert.deepEqual(await snapshot(await send(reader("/pricing", { [name]: "1" }))), await snapshot(await plain(reader("/pricing", { [name]: "1" }))), `${label} ${name}`);
        const bypassed = await send(reader("/pricing", { [name]: "1", cookie: "a=b" }));
        assert.equal(bypassed, returned.at(-1), `${label} ${name}`);
      }
      assert.deepEqual(seen(), [], label);
    }
  });

  test("disabled enrollment (paths: [], MARQUE_PATHS: \"off\") emits nothing", async (t) => {
    const lines = captureConsole(t);
    const rec = recordingUpstream();
    const events = [];
    const options = { upstream: rec.upstream, analytics: (e) => { events.push(e); } };
    const env = { MARQUE_ANALYTICS: new FakeDataset(), MARQUE_ANALYTICS_JSON: "true" };
    for (const run of [
      createHandleRequest({ paths: [], ...options }),
      (request) => createWorker({ paths: [], ...options }).fetch(request, env, goodCtx()),
      (request) => createWorker({ paths: ENROLLED_PATHS, ...options }).fetch(request, { ...env, MARQUE_PATHS: "off" }, goodCtx()),
    ]) assert.equal(await run(reader()), rec.returned.at(-1));
    assert.deepEqual([events, lines, env.MARQUE_ANALYTICS.points], [[], [], []]);
  });

  describe("env gating", () => {
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    const run = async (env, target = w) => assertOptimized(await target.fetch(reader(), env, goodCtx()), "/pricing");
    const point = async (env) => {
      const MARQUE_ANALYTICS = new FakeDataset();
      await run({ MARQUE_ANALYTICS, ...env });
      assert.equal(MARQUE_ANALYTICS.points.length, 1);
      return fromPoint(MARQUE_ANALYTICS.points[0]);
    };

    test('MARQUE_ANALYTICS_JSON enables only on the exact string "true"', async (t) => {
      const lines = captureConsole(t);
      for (const value of ["TRUE", "True", " true", "true ", true, 1, "1", "yes", "false", "", null, {}]) {
        await run({ MARQUE_ANALYTICS_JSON: value });
        assert.deepEqual(lines, [], JSON.stringify(value));
      }
      await run({ MARQUE_ANALYTICS_JSON: "true" });
      assert.equal(lines.length, 1);
      assert.ok(!lines[0].includes("\n"));
    });

    test("a malformed MARQUE_ANALYTICS binding is ignored", async (t) => {
      const lines = captureConsole(t);
      for (const MARQUE_ANALYTICS of [null, undefined, {}, { writeDataPoint: 1 }, "marque_analytics", 1, true, []]) {
        await run({ MARQUE_ANALYTICS });
        assert.deepEqual(lines, []);
        await run({ MARQUE_ANALYTICS, MARQUE_ANALYTICS_JSON: "true" });
        assert.equal(lines.splice(0).length, 1, "the other destination still works");
      }
      await run({ get MARQUE_ANALYTICS() { throw new Error("x"); } });
    });

    test('MARQUE_ANALYTICS_ENABLED="false" turns off both env destinations, and nothing else', async (t) => {
      const lines = captureConsole(t);
      const events = [];
      const both = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: (e) => { events.push(e); } });
      for (const [value, count] of [["false", 0], ["true", 1], ["FALSE", 1], [false, 1], ["", 1], [undefined, 1]]) {
        const env = { MARQUE_ANALYTICS: new FakeDataset(), MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_ENABLED: value };
        await run(env);
        assert.deepEqual([env.MARQUE_ANALYTICS.points.length, lines.splice(0).length], [count, count], String(value));
        await run(env, both);
        assert.deepEqual([env.MARQUE_ANALYTICS.points.length, lines.splice(0).length], [2 * count, count], String(value));
        assert.equal(events.splice(0).length, 1, "the programmatic callback stays on");
      }
    });

    test('MARQUE_ANALYTICS_ENV: "production" by default, "test" for anything unrecognised', async () => {
      for (const [value, want] of [
        [undefined, "production"], [null, "production"], ["", "production"], ["production", "production"],
        ["test", "test"], ["staging", "test"], ["Production", "test"], ["prod", "test"], [{}, "test"],
        [0, "test"], [false, "test"],
      ]) assert.equal((await point({ MARQUE_ANALYTICS_ENV: value })).environment, want, String(value));
    });

    test("browsers, crawlers and HEAD are dismissed without reading aliases or labels, or reading request.url for analytics", async (t) => {
      const lines = captureConsole(t);
      const requests = [
        ["GET", BROWSER_UA], ["GET", USER_AGENTS.trainingBots.GPTBot], ["HEAD", BROWSER_UA], ["HEAD", READER_UA],
      ];
      for (const analyticsOption of [undefined, () => assert.fail("event emitted")]) {
        const upstreamResponse = new Response("origin");
        const upstream = async () => upstreamResponse;
        const plain = createWorker({ paths: ENROLLED_PATHS, upstream });
        const target = createWorker({ paths: ENROLLED_PATHS, upstream, analytics: analyticsOption });
        for (const [method, ua] of requests) {
          let read = null;
          const MARQUE_ANALYTICS = new FakeDataset();
          const env = {
            MARQUE_ANALYTICS, MARQUE_ANALYTICS_JSON: "true",
            // Recorded as well as thrown: the adapter contains anything a getter throws.
            get MARQUE_ANALYTICS_PAGE_ALIASES() { read = "aliases"; return assert.fail("aliases were read"); },
            get MARQUE_ANALYTICS_ENV() { read = "label"; return assert.fail("label was read"); },
          };
          // Core's own eligibility check reads the URL, so analytics must add no read to that.
          const urlReads = async (w, requestEnv) => {
            let reads = 0;
            const request = {
              method, headers: new Headers({ "user-agent": ua }),
              get url() { reads += 1; return "https://kestrel.example/pricing"; },
            };
            assert.equal(await w.fetch(request, requestEnv, goodCtx()), upstreamResponse);
            return reads;
          };
          assert.equal(await urlReads(target, env), await urlReads(plain, {}), `${method} ${ua}`);
          assert.equal(read, null, `${method} ${ua}`);
          assert.deepEqual(MARQUE_ANALYTICS.points, []);
        }
      }
      assert.deepEqual(lines, []);

      // Control: a counted reader request does read them.
      let reads = 0;
      const env = { MARQUE_ANALYTICS: new FakeDataset(), get MARQUE_ANALYTICS_PAGE_ALIASES() { reads += 1; return '{"/pricing":"plans"}'; } };
      await run(env);
      assert.equal(reads, 1);
      assert.equal(fromPoint(env.MARQUE_ANALYTICS.points[0]).page, "plans");
    });

    test("with analytics off, neither labels nor aliases are read, even for a reader", async () => {
      let read = null;
      for (const off of [{}, { MARQUE_ANALYTICS: new FakeDataset(), MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_ENABLED: "false" }]) {
        const env = Object.defineProperties({ ...off }, {
          MARQUE_ANALYTICS_PAGE_ALIASES: { get() { read = "aliases"; } },
          MARQUE_ANALYTICS_ENV: { get() { read = "label"; } },
        });
        await run(env);
        assert.equal(read, null);
      }
    });

    test("MARQUE_ANALYTICS_PAGE_ALIASES: valid aliases are used, everything else is ignored", async () => {
      for (const [value, page] of [
        ['{"/pricing":"pricing"}', "pricing"],
        ['{"/pricing":"plans/v2","/guides/migration":"no spaces allowed"}', "plans/v2"],
        ['{"/account":"account","/pricing/":"slash"}', "/pricing"],
        ['{"/pricing":"https://kestrel.example/?token=1"}', "/pricing"],
        ['{"/pricing":7}', "/pricing"], ['{"/pricing":null}', "/pricing"], ['{"__proto__":{"/pricing":"x"}}', "/pricing"],
        ['{"/pricing":', "/pricing"], ['["pricing"]', "/pricing"], ['"pricing"', "/pricing"], ["null", "/pricing"], ["", "/pricing"],
        [{ "/pricing": "pricing" }, "/pricing"], [undefined, "/pricing"],
      ]) assert.equal((await point({ MARQUE_ANALYTICS_PAGE_ALIASES: value })).page, page, String(value));

      // An alias names a page. It never enrolls one.
      const MARQUE_ANALYTICS = new FakeDataset();
      const env = { MARQUE_ANALYTICS, MARQUE_ANALYTICS_PAGE_ALIASES: '{"/account":"account"}' };
      await assertPassthrough(await w.fetch(reader("/account"), env, goodCtx()), { path: "/account", ua: READER_UA });
      assert.deepEqual(MARQUE_ANALYTICS.points, []);
    });

    test("env labels override programmatic ones, invalid env aliases do not, and paths and adapter are fixed", async () => {
      const events = [];
      const target = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: {
        onEvent: (e) => { events.push(e); }, environment: "test", paths: ["/account"], adapter: "aws",
        pageAliases: new Map([["/pricing", "from-code"]]), now: () => TS,
      } });
      await run({}, target);
      await run({ MARQUE_ANALYTICS_ENV: "production", MARQUE_ANALYTICS_PAGE_ALIASES: '{"/pricing":"from-env"}' }, target);
      await run({ MARQUE_ANALYTICS_PAGE_ALIASES: '{"/pricing":"not valid"}' }, target);
      assert.deepEqual(events.map((e) => [e.page, e.environment, e.adapter, e.ts]), [
        ["from-code", "test", "cloudflare", TS], ["from-env", "production", "cloudflare", TS], ["from-code", "test", "cloudflare", TS],
      ]);
    });

    test("a destination set both in code and in env gets each event once", async (t) => {
      const lines = captureConsole(t);
      const dataset = new FakeDataset();
      const target = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: { analyticsEngine: dataset, jsonLog: true } });
      await run({ MARQUE_ANALYTICS: dataset, MARQUE_ANALYTICS_JSON: "true" }, target);
      assert.deepEqual([dataset.points.length, lines.length], [1, 1]);
      const other = new FakeDataset();
      await run({ MARQUE_ANALYTICS: other }, target);
      assert.deepEqual([dataset.points.length, other.points.length, lines.length], [2, 1, 2]);
    });
  });

  describe("collector reuse", () => {
    const ALIASES = '{"/pricing":"plans"}';
    const page = async () => new Response("origin", { headers: { "content-type": "text/plain" } });
    const COUNTED = [["/pricing", {}], ["/pricing?a=1", {}], ["/pricing", { cookie: "a=b" }]];
    const send = (w, env, path = "/pricing", headers = {}, ctx = goodCtx()) => w.fetch(reader(path, headers), env, ctx);
    const brief = (points) => points.splice(0).map(fromPoint).map((e) => [e.page, e.environment, e.reason]);
    // How often an alias setting was parsed since the last call.
    function countAliasParses(t) {
      const { mock } = t.mock.method(JSON, "parse");
      return (json) => {
        const count = mock.calls.filter((call) => call.arguments[0] === json).length;
        mock.resetCalls();
        return count;
      };
    }

    test("stable settings are parsed and built once, for a reused env and for a new env object per request", async (t) => {
      const paths = Array.from({ length: 150 }, (_, i) => `/docs/page-${i}`);
      const aliases = JSON.stringify(Object.fromEntries(paths.map((path, i) => [path, `doc-${i}`])));
      const parses = countAliasParses(t);
      const events = [];
      for (const programmatic of [false, true]) {
        // Every collector built spreads the configured sinks exactly once.
        let builds = 0;
        const sinks = new Proxy([(e) => { events.push(e); }], {
          get(target, key) {
            if (key === Symbol.iterator) builds += 1;
            return Reflect.get(target, key);
          },
        });
        for (const reuseEnv of [true, false]) {
          for (const MARQUE_PATHS of [undefined, paths.join(",")]) {
            const w = createWorker({ paths, upstream: page, ...(programmatic ? { analytics: { sinks } } : {}) });
            const MARQUE_ANALYTICS = new FakeDataset();
            const newEnv = () => ({ MARQUE_ANALYTICS, MARQUE_PATHS, MARQUE_ANALYTICS_PAGE_ALIASES: aliases });
            const stable = newEnv();
            const label = JSON.stringify({ programmatic, reuseEnv, override: Boolean(MARQUE_PATHS) });
            builds = 0;
            for (let i = 0; i < 30; i++) {
              const [suffix, headers, reason] = [["", {}, "not_html"], ["?a=1", {}, "query_string"], ["", { cookie: "a=b" }, "unsafe_request_header"]][i % 3];
              const n = (i * 37) % paths.length;
              await send(w, reuseEnv ? stable : newEnv(), paths[n] + suffix, headers);
              assert.equal(parses(aliases), i === 0 ? 1 : 0, `${label} request ${i}`);
              assert.deepEqual(brief(MARQUE_ANALYTICS.points), [[`doc-${n}`, "production", reason]], `${label} request ${i}`);
              if (programmatic) assert.equal(events.splice(0).map(fromEvent)[0].page, `doc-${n}`, label);
            }
            assert.equal(builds, programmatic ? 1 : 0, label);
          }
        }
      }
    });

    test("browsers, crawlers and HEAD read no alias or label, before and after a collector is cached", async () => {
      for (const analyticsOption of [undefined, () => {}]) {
        const w = createWorker({ paths: ENROLLED_PATHS, upstream: page, analytics: analyticsOption });
        const reads = [];
        const MARQUE_ANALYTICS = new FakeDataset();
        const env = {
          MARQUE_ANALYTICS,
          get MARQUE_ANALYTICS_PAGE_ALIASES() { reads.push("aliases"); return ALIASES; },
          get MARQUE_ANALYTICS_ENV() { reads.push("label"); return "test"; },
        };
        const ignored = async () => {
          for (const spec of [{ ua: BROWSER_UA }, { ua: USER_AGENTS.trainingBots.GPTBot }, { ua: READER_UA, method: "HEAD" }]) {
            await w.fetch(makeRequest({ path: "/pricing", ...spec }), env, goodCtx());
          }
          assert.deepEqual([reads, MARQUE_ANALYTICS.points], [[], []]);
        };
        await ignored();
        for (let i = 0; i < 2; i++) {
          await send(w, env);
          assert.deepEqual(reads.splice(0).sort(), ["aliases", "label"], "a counted request reads each once");
          assert.deepEqual(brief(MARQUE_ANALYTICS.points), [["plans", "test", "not_html"]]);
          await ignored();
        }
      }
    });

    test("every setting changed in place on one env takes effect on the next request", async (t) => {
      const lines = captureConsole(t);
      const parses = countAliasParses(t);
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: page });
      const a = new FakeDataset();
      const b = new FakeDataset();
      const env = { MARQUE_ANALYTICS: a, MARQUE_PATHS: "/pricing", MARQUE_ANALYTICS_PAGE_ALIASES: ALIASES };
      // Change some settings, send each path, and compare what reached each destination.
      const step = async (changes, want, paths = ["/pricing"]) => {
        Object.assign(env, changes);
        // Twice, so that each state is also checked from the cache.
        for (let i = 0; i < 2; i++) {
          for (const path of paths) await send(w, env, path);
          const got = {
            a: brief(a.points), b: brief(b.points),
            json: lines.splice(0).map(fromLine).map((e) => [e.page, e.environment, e.reason]),
          };
          const label = `${Object.entries(changes).map(([k, v]) => `${k}=${v}`)} #${i}`;
          assert.deepEqual(got, { a: [], b: [], json: [], ...want }, label);
        }
      };
      const event = (name, environment = "production") => [[name, environment, "not_html"]];

      await step({}, { a: event("plans") });
      const renamed = '{"/pricing":"renamed","/guides/migration":"guide"}';
      parses(renamed);
      await step({ MARQUE_ANALYTICS_PAGE_ALIASES: renamed }, { a: event("renamed") });
      assert.equal(parses(renamed), 1);
      await step({ MARQUE_ANALYTICS_PAGE_ALIASES: undefined }, { a: event("/pricing") });
      await step({ MARQUE_ANALYTICS_PAGE_ALIASES: renamed }, { a: event("renamed") });

      await step({ MARQUE_ANALYTICS_ENV: "production" }, { a: event("renamed") });
      await step({ MARQUE_ANALYTICS_ENV: "test" }, { a: event("renamed", "test") });
      await step({ MARQUE_ANALYTICS_ENV: "production" }, { a: event("renamed") });

      await step({ MARQUE_ANALYTICS_JSON: "true" }, { a: event("renamed"), json: event("renamed") });
      await step({ MARQUE_ANALYTICS_JSON: "false" }, { a: event("renamed") });

      await step({ MARQUE_ANALYTICS_ENABLED: "false" }, {});
      await step({ MARQUE_ANALYTICS_ENABLED: undefined }, { a: event("renamed") });

      await step({ MARQUE_ANALYTICS: b }, { b: event("renamed") });
      await step({ MARQUE_ANALYTICS: null }, {});
      await step({ MARQUE_ANALYTICS_JSON: "true" }, { json: event("renamed") });
      await step({ MARQUE_ANALYTICS: b, MARQUE_ANALYTICS_JSON: undefined }, { b: event("renamed") });

      await step({ MARQUE_PATHS: "/guides/migration" }, { b: event("guide") }, ENROLLED_PATHS);
      await step({ MARQUE_PATHS: "off" }, {}, ENROLLED_PATHS);
      await step({ MARQUE_PATHS: "" }, { b: [...event("renamed"), ...event("guide")] }, ENROLLED_PATHS);
      await step({ MARQUE_PATHS: "/pricing" }, { b: event("renamed") }, ENROLLED_PATHS);
    });

    test("deployments that differ only in their destination never share one, interleaved or overlapping", async (t) => {
      const lines = captureConsole(t);
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: async () => { await new Promise((r) => setImmediate(r)); return page(); } });
      const a = new FakeDataset();
      const b = new FakeDataset();
      const off = new FakeDataset();
      const same = { MARQUE_PATHS: "/pricing", MARQUE_ANALYTICS_PAGE_ALIASES: ALIASES };
      const envs = {
        a: { ...same, MARQUE_ANALYTICS: a },
        b: { ...same, MARQUE_ANALYTICS: b },
        json: { ...same, MARQUE_ANALYTICS_JSON: "true" },
        off: { ...same, MARQUE_ANALYTICS: off, MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_ENABLED: "false" },
        none: same,
      };
      // Each env sends as its own mix of request kinds, so a stray event shows up.
      const REASONS = { a: "not_html", b: "query_string", json: "unsafe_request_header" };
      const kind = { a: 0, b: 1, json: 2, off: 0, none: 1 };
      const inFlight = [];
      for (let i = 0; i < 20; i++) {
        for (const [name, env] of Object.entries(envs)) inFlight.push(send(w, env, ...COUNTED[kind[name]]));
        if (i % 4 === 0) await inFlight.at(-1);
      }
      await Promise.all(inFlight);
      const want = (name) => Array(20).fill(["plans", "production", REASONS[name]]);
      assert.deepEqual(brief(a.points), want("a"));
      assert.deepEqual(brief(b.points), want("b"));
      assert.deepEqual(lines.map(fromLine).map((e) => [e.page, e.environment, e.reason]), want("json"));
      assert.deepEqual(off.points, []);
    });

    test("a cached collector uses only the current request's ctx", async (t) => {
      const parses = countAliasParses(t);
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: page, analytics: async () => {} });
      const env = { MARQUE_ANALYTICS: new FakeDataset(), MARQUE_ANALYTICS_PAGE_ALIASES: ALIASES };
      const calls = [];
      const ctx = (name) => ({ passThroughOnException() {}, waitUntil() { calls.push(name); } });
      await send(w, env, "/pricing", {}, ctx("first"));
      assert.deepEqual(calls.splice(0), ["first"]);
      await send(w, env, "/pricing", {}, ctx("second"));
      assert.deepEqual(calls.splice(0), ["second"]);
      await send(w, env, "/pricing", {}, undefined);
      assert.deepEqual(calls, [], "no ctx: no earlier one is used instead");
      assert.equal(parses(ALIASES), 1, "all three used one collector");
      assert.equal(env.MARQUE_ANALYTICS.points.length, 3);
    });

    test("the cache is bounded: the oldest settings are dropped, and rebuilt correctly when they return", async (t) => {
      const lines = captureConsole(t);
      const parses = countAliasParses(t);
      const dataset = new FakeDataset();
      const pages = {
        dataset: () => brief(dataset.points).map(([name]) => name),
        json: () => lines.splice(0).map((line) => /"page":"([^"]+)"/.exec(line)[1]),
      };
      for (const [destination, settings] of [["dataset", { MARQUE_ANALYTICS: dataset }], ["json", { MARQUE_ANALYTICS_JSON: "true" }]]) {
        const w = createWorker({ paths: ENROLLED_PATHS, upstream: page });
        const visit = async (n, built) => {
          const aliases = `{"/pricing":"alias-${n}"}`;
          await send(w, { ...settings, MARQUE_ANALYTICS_PAGE_ALIASES: aliases });
          assert.equal(parses(aliases), built, `${destination} alias-${n}`);
          assert.deepEqual(pages[destination](), [`alias-${n}`]);
        };
        for (let n = 0; n < 40; n++) await visit(n, 1);
        for (let n = 24; n < 40; n++) await visit(n, 0); // the newest 16 are kept
        await visit(23, 1); // dropped, so built again, in place of the oldest
        await visit(23, 0);
        await visit(25, 0);
        await visit(24, 1);
      }
    });

    test("programmatic aliases are copied at startup, and unreadable ones never break the Worker", async () => {
      const events = [];
      const onEvent = (e) => { events.push(e.page); };
      const pageAliases = new Map([["/pricing", "first"]]);
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: page, analytics: { onEvent, pageAliases } });
      pageAliases.set("/pricing", "changed");
      await send(w, {});
      await send(w, { MARQUE_ANALYTICS_ENV: "test" });
      assert.deepEqual(events.splice(0), ["first", "first"]);

      const hostile = { get "/pricing"() { throw new Error("alias"); } };
      await send(createWorker({ paths: ENROLLED_PATHS, upstream: page, analytics: { onEvent, pageAliases: hostile } }), {});
      assert.deepEqual(events, ["/pricing"]);
    });
  });

  for (const programmatic of [false, true]) {
    test(`overlapping requests on one Worker never cross destinations (${programmatic ? "with" : "without"} a callback)`, async (t) => {
      const lines = captureConsole(t);
      const prod = new FakeDataset();
      const staging = new FakeDataset();
      const override = new FakeDataset();
      const disabled = new FakeDataset();
      const callback = [];
      const ENVS = {
        prod: { MARQUE_ANALYTICS: prod },
        test: { MARQUE_ANALYTICS: staging, MARQUE_ANALYTICS_ENV: "test", MARQUE_READER_NO_TRANSFORM: "true" },
        json: { MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_PAGE_ALIASES: '{"/pricing":"json-pricing"}' },
        disabled: { MARQUE_ANALYTICS: disabled, MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_ENABLED: "false" },
        empty: {},
        override: { MARQUE_ANALYTICS: override, MARQUE_PATHS: "/pricing" },
      };
      const pages = Object.fromEntries(await Promise.all(ENROLLED_PATHS.map(async (path) => [path, await (await fetchOrigin(reader(path))).text()])));
      // Outcome => request spec and origin answer. Each job pads its body with a
      // unique number of bytes, so byte counts identify the request they came from.
      const KINDS = {
        compact: (pad, path) => ({ body: pages[path].replace("</h1>", `${pad}</h1>`), result: "compact", reason: "optimized" }),
        unchanged: (pad) => ({ body: MINIMAL.replace("</h1>", `${pad}</h1>`), result: "original", reason: "no_change" }),
        malformed: (pad) => ({ body: MALFORMED.replace("</h1>", `${pad}</h1>`), result: "original", reason: "malformed_html" }),
        private: (pad) => ({ body: MINIMAL + pad, cc: "private", result: "original", reason: "cache_control_forbidden", unread: true }),
        query: (pad) => ({ body: MINIMAL + pad, query: "?plan=team", result: "original", reason: "query_string", unread: true }),
        cookie: (pad) => ({ body: MINIMAL + pad, headers: { cookie: "a=b" }, result: "original", reason: "unsafe_request_header", unread: true }),
        500: (pad) => ({ body: `oops${pad}`, status: 500, result: "error", reason: "upstream_5xx", unread: true }),
        thrown: () => ({ error: new Error("reset"), result: "error", reason: "upstream_error", unread: true }),
      };
      const jobs = [];
      for (const envName of Object.keys(ENVS)) {
        for (const kind of Object.keys(KINDS)) {
          for (const path of [...ENROLLED_PATHS, "/app"]) {
            const enrolled = envName === "override" ? path === "/pricing" : path !== "/app";
            for (const [family, ua] of [...Object.entries(READERS), [null, BROWSER_UA]]) {
              const id = jobs.length;
              const job = { id, envName, path, family, counted: family !== null && enrolled, ...KINDS[kind]("z".repeat(id), path === "/app" ? "/pricing" : path) };
              job.request = makeRequest({ path: path + (job.query ?? ""), ua, headers: job.headers });
              jobs.push(job);
            }
          }
        }
      }
      assert.equal(jobs.length, 6 * 8 * 3 * 4, "every env, outcome, path and visitor");

      // Barrier: no origin answers until every request is in flight, then they
      // answer in a scrambled order with event loop turns in between.
      const byRequest = new Map(jobs.map((job) => [job.request, job]));
      const originFor = ({ body, status = 200, cc = "public, max-age=300" }) => new Response(body, {
        status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": cc },
      });
      let arrived = 0;
      let allIn;
      const barrier = new Promise((r) => { allIn = r; });
      const upstream = (request) => new Promise((resolveUpstream, rejectUpstream) => {
        const job = byRequest.get(request);
        job.answer = () => {
          if (job.error) return rejectUpstream(job.error);
          job.origin = originFor(job);
          return resolveUpstream(job.origin);
        };
        if (++arrived === jobs.length) allIn();
      });
      const w = createWorker({ paths: ENROLLED_PATHS, upstream, ...(programmatic ? { analytics: (e) => { callback.push(e); } } : {}) });
      const inFlight = jobs.map((job) => w.fetch(job.request, ENVS[job.envName], goodCtx()).then((value) => ({ value }), (error) => ({ error })));
      await barrier;
      const scrambled = [...jobs].sort((a, b) => ((a.id * 53) % 101) - ((b.id * 53) % 101) || b.id - a.id);
      for (const [i, job] of scrambled.entries()) {
        job.answer();
        if (i % 7 === 0) await new Promise((r) => setImmediate(r));
      }
      const outcomes = await Promise.all(inFlight);

      const want = { prod: [], test: [], json: [], override: [], callback: [] };
      for (const [i, job] of jobs.entries()) {
        const label = `job ${i} ${job.envName} ${job.path} ${job.family} ${job.reason}`;
        const { value: response, error } = outcomes[i];
        let served = null;
        if (job.error) assert.equal(error, job.error, label);
        else if (job.counted && job.result === "compact") {
          assert.notEqual(response, job.origin, label);
          assert.equal(response.headers.get("cache-control"), job.envName === "test" ? "private, no-store, no-transform" : "private, no-store", label);
          served = await response.text();
          assert.equal(served, core.optimizeHtml(job.body), label);
        } else {
          assert.equal(response, job.origin, label);
          assert.equal(response.bodyUsed, false, label);
          served = await response.text();
          assert.equal(served, job.body, label);
        }
        if (!job.counted) continue;
        const event = expected({
          page: job.path, reader: job.family, result: job.result, reason: job.reason, environment: job.envName === "test" ? "test" : "production",
          htmlBytesBefore: job.unread ? null : byteLength(job.body), htmlBytesAfter: job.unread ? null : byteLength(served),
        });
        if (job.envName === "json" && job.path === "/pricing") event.page = "json-pricing";
        want[job.envName]?.push(event);
        if (programmatic) want.callback.push(event);
      }
      const sorted = (events) => events.map((e) => JSON.stringify(Object.entries(e).sort())).sort();
      assert.deepEqual(sorted(prod.points.map(fromPoint)), sorted(want.prod));
      assert.deepEqual(sorted(staging.points.map(fromPoint)), sorted(want.test));
      assert.deepEqual(sorted(override.points.map(fromPoint)), sorted(want.override));
      assert.deepEqual(sorted(lines.map(fromLine)), sorted(want.json));
      assert.deepEqual(sorted(callback.map(fromEvent)), sorted(want.callback));
      assert.deepEqual(disabled.points, []);
    });
  }

  test("failing sinks and a broken ctx never change a response or leave a rejection unhandled", async (t) => {
    const settle = trackRejections(t);
    const FAILURES = {
      "sync throw": () => { throw new Error("sink"); },
      "async reject": async () => { throw new Error("sink"); },
      "never settles": () => new Promise(() => {}),
      "hostile thenable": () => ({ then() { throw new Error("then"); } }),
    };
    const CTXS = {
      missing: undefined,
      null: null,
      "no methods": {},
      "not functions": { waitUntil: 1, passThroughOnException: 1 },
      throwing: { waitUntil() { throw new Error("ctx"); }, passThroughOnException() { throw new Error("ctx"); } },
      rejecting: { waitUntil: async () => { throw new Error("ctx"); }, passThroughOnException: async () => { throw new Error("ctx"); } },
      "throwing getters": { get waitUntil() { throw new Error("ctx"); }, get passThroughOnException() { throw new Error("ctx"); } },
    };
    const upstreams = { compact: fetchOrigin, unchanged: htmlOrigin(MINIMAL), private: origin({ set: { "cache-control": "private" } }), 500: origin({ status: 500 }) };
    let calls = 0;
    for (const [failure, fail] of Object.entries(FAILURES)) {
      const sink = () => { calls += 1; return fail(); };
      const consoleLog = t.mock.method(console, "log", sink);
      for (const [outcome, upstream] of Object.entries(upstreams)) {
        const plain = createWorker({ paths: ENROLLED_PATHS, upstream });
        const broken = createWorker({ paths: ENROLLED_PATHS, upstream, analytics: { onEvent: sink, sinks: [sink], jsonLog: sink, now() { throw new Error("clock"); } } });
        for (const [ctxName, ctx] of Object.entries(CTXS)) {
          for (const env of [{}, { MARQUE_ANALYTICS: { writeDataPoint: sink }, MARQUE_ANALYTICS_JSON: "true" }]) {
            for (const spec of [{ ua: READER_UA }, { ua: READER_UA, headers: { cookie: "a=b" } }, { ua: BROWSER_UA }]) {
              const request = () => makeRequest({ path: "/pricing", ...spec });
              const want = await snapshot(await plain.fetch(request(), {}, goodCtx()));
              for (const target of [plain, broken]) {
                assert.deepEqual(await snapshot(await target.fetch(request(), env, ctx)), want, `${failure}, ${outcome}, ctx ${ctxName}`);
              }
            }
          }
        }
      }
      consoleLog.mock.restore();
    }
    assert.ok(calls > 1000, "the failing sinks really ran");
    assert.deepEqual(await settle(), []);
  });

  test("an async analytics.now is contained: byte-identical output and valid, current events", async (t) => {
    const settle = trackRejections(t);
    const want = await snapshot(await createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin }).fetch(reader(), {}, goodCtx()));
    for (const now of [async () => { throw new Error("clock"); }, async () => TS]) {
      const events = [];
      const MARQUE_ANALYTICS = new FakeDataset();
      const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: { onEvent: (e) => { events.push(e); }, now } });
      const before = Math.floor(Date.now() / 1000) * 1000;
      assert.deepEqual(await snapshot(await w.fetch(reader(), { MARQUE_ANALYTICS }, goodCtx())), want);
      assert.equal(events.length, 1);
      const ts = Date.parse(events[0].ts);
      assert.ok(ts >= before && ts <= Date.now(), events[0].ts);
      const event = fromEvent(events[0]);
      assert.deepEqual([event.result, event.reason], ["compact", "optimized"]);
      assert.deepEqual(MARQUE_ANALYTICS.points.map(fromPoint), [event]);
    }
    assert.deepEqual(await settle(), []);
  });

  test("a throwing upstream still rejects with its own error when the sinks and ctx fail too", async (t) => {
    const settle = trackRejections(t);
    const error = new Error("reset");
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: failing(error), analytics: async () => { throw new Error("sink"); } });
    const ctx = { waitUntil() { throw new Error("ctx"); }, passThroughOnException() { throw new Error("ctx"); } };
    await assert.rejects(w.fetch(reader(), {}, ctx), (thrown) => thrown === error);
    assert.deepEqual(await settle(), []);
  });

  test("ctx.waitUntil gets one promise per event with pending sinks, and the response does not wait for it", async (t) => {
    captureConsole(t);
    let finish;
    const pending = new Promise((r) => { finish = r; });
    const waited = [];
    const ctx = { passThroughOnException() {}, waitUntil(promise) { assert.equal(this, ctx); waited.push(promise); } };
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: () => pending });
    const env = { MARQUE_ANALYTICS: new FakeDataset(), MARQUE_ANALYTICS_JSON: "true" };
    await assertOptimized(await w.fetch(reader(), env, ctx), "/pricing");
    await w.fetch(makeRequest({ path: "/pricing", ua: BROWSER_UA }), env, ctx);
    assert.equal(waited.length, 1);
    let settled = false;
    waited[0].then(() => { settled = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(settled, false);
    finish();
    await waited[0];
  });

  test("onDecision keeps its exact 4-key core snapshot next to analytics, even when it throws, rejects or mutates", async (t) => {
    const settle = trackRejections(t);
    const OBSERVERS = {
      spy: () => {},
      throws: () => { throw new Error("observer"); },
      rejects: async () => { throw new Error("observer"); },
      mutates: (snapshot) => { for (const key of Object.keys(snapshot)) snapshot[key] = "mutated"; },
    };
    const before = byteLength(await (await fetchOrigin(reader())).text());
    for (const [label, observe] of Object.entries(OBSERVERS)) {
      const seen = [];
      const events = [];
      const options = {
        paths: ENROLLED_PATHS, upstream: fetchOrigin, analytics: (e) => { events.push(e); },
        onDecision: (snapshot) => { seen.push({ ...snapshot }); return observe(snapshot); },
      };
      const MARQUE_ANALYTICS = new FakeDataset();
      const viaHandle = await createHandleRequest(options)(reader());
      const viaWorker = await createWorker(options).fetch(reader(), { MARQUE_ANALYTICS }, goodCtx());
      await createWorker(options).fetch(reader("/pricing", { cookie: "a=b" }), {}, goodCtx());
      const after = byteLength(await viaHandle.clone().text());
      await assertOptimized(viaHandle, "/pricing");
      await assertOptimized(viaWorker, "/pricing");
      assert.deepEqual(seen, Array(2).fill({ outcome: "optimized", reason: "optimized", bytesBefore: before, bytesAfter: after }), label);
      const compact = expected({ htmlBytesBefore: before, htmlBytesAfter: after });
      assert.deepEqual(events.map(fromEvent), [compact, compact, expected({ result: "original", reason: "unsafe_request_header" })], label);
      assert.deepEqual(MARQUE_ANALYTICS.points.map(fromPoint), [compact], label);
    }
    assert.deepEqual(await settle(), []);
  });

  test("redaction: no request, response, env or error text reaches any destination", async (t) => {
    const lines = captureConsole(t);
    const events = [];
    const MARQUE_ANALYTICS = new FakeDataset();
    const canary = (name) => `c4n4ry-${name}`;
    const ORIGIN = `https://${canary("host")}.example`;
    const env = {
      MARQUE_ANALYTICS, MARQUE_ANALYTICS_JSON: "true",
      MARQUE_ANALYTICS_ENV: canary("env"),
      MARQUE_ANALYTICS_PAGE_ALIASES: JSON.stringify({ "/pricing": `https://${canary("alias")}/`, [`/${canary("route")}`]: canary("unenrolled") }),
    };
    const error = Object.assign(new Error(canary("message"), { cause: new Error(canary("cause")) }), { name: canary("name"), code: canary("code") });
    error.stack = canary("stack");
    const body = (await (await fetchOrigin(reader())).text()).replace("</h1>", ` ${canary("body")}</h1>`);
    const respond = (over = {}) => async () => new Response(over.body ?? body, {
      status: over.status ?? 200,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public", "x-trace": canary("header"), ...over.headers },
    });
    const send = async (upstream, { query = "", headers = {} } = {}) => {
      const w = createWorker({ paths: ENROLLED_PATHS, upstream, analytics: (e) => { events.push(e); } });
      const request = new Request(`${ORIGIN}/pricing${query}`, { headers: { "user-agent": `Claude-User/1.0 (${canary("agent")})`, "x-request-id": canary("id"), ...headers } });
      return w.fetch(request, env, goodCtx());
    };
    await send(respond());
    await send(respond({ body: MINIMAL + canary("body") }));
    await send(respond({ body: MALFORMED + canary("body") }));
    await send(respond({ headers: { "set-cookie": canary("set-cookie") } }));
    await send(respond({ headers: { "content-type": `text/${canary("type")}` } }));
    await send(respond({ status: 500, body: canary("body") }));
    await send(respond(), { query: `?token=${canary("query")}` });
    await send(respond(), { headers: { cookie: canary("cookie"), authorization: `Bearer ${canary("authorization")}` } });
    await assert.rejects(send(failing(error)), (thrown) => thrown === error);
    for (const [name, list] of Object.entries({ events, lines, points: MARQUE_ANALYTICS.points })) {
      assert.equal(list.length, 9, name);
      assert.ok(!JSON.stringify(list).includes("c4n4ry"), name);
    }
    assert.deepEqual([...new Set(events.map((e) => `${e.page} ${e.environment}`))], ["/pricing test"]);
  });

  test("aggregates: exact counts, compact share and byte totals, from JSON lines and sample-weighted rows", async (t) => {
    const lines = captureConsole(t);
    const MARQUE_ANALYTICS = new FakeDataset();
    const env = { MARQUE_ANALYTICS, MARQUE_ANALYTICS_JSON: "true" };
    const [chatgpt, claude, perplexity] = Object.keys(READERS);
    // [times, reader, path, upstream, headers]
    const WORKLOAD = [
      [6, claude, "/pricing", fetchOrigin],
      [4, chatgpt, "/pricing", fetchOrigin],
      [2, perplexity, "/guides/migration", fetchOrigin],
      [2, claude, "/pricing", htmlOrigin(MINIMAL)],
      [2, chatgpt, "/pricing?plan=team", fetchOrigin],
      [2, perplexity, "/guides/migration", origin({ set: { "cache-control": "private" } })],
      [4, claude, "/guides/migration", origin({ status: 500 })],
      [2, chatgpt, "/pricing", failing(new Error("reset"))],
      [4, null, "/pricing", fetchOrigin],
    ];
    const noise = [BROWSER_UA, USER_AGENTS.trainingBots.GPTBot];
    for (const [times, family, path, upstream] of WORKLOAD) {
      const w = createWorker({ paths: ENROLLED_PATHS, upstream });
      for (let i = 0; i < times; i++) {
        await w.fetch(makeRequest({ path, ua: family ? READERS[family] : noise[i % 2] }), env, goodCtx()).catch(() => {});
      }
    }

    // Stored rows as Analytics Engine samples them: half are kept, and each kept
    // row says that it stands for two events.
    const groups = Map.groupBy(MARQUE_ANALYTICS.points, (p) => JSON.stringify(p));
    const rows = [...groups.values()].flatMap((same) =>
      same.filter((_, i) => i % 2 === 0).map(({ blobs, doubles }) => ({ _sample_interval: 2, blobs, doubles })));
    assert.equal(rows.length, 12);

    // The README's SQL: SUM(_sample_interval * doubleN).
    const fromRows = (where = () => true) => {
      const kept = rows.filter(({ blobs }) => where({ page: blobs[0], reader: blobs[1] }));
      const sum = (n) => kept.reduce((total, row) => total + row._sample_interval * row.doubles[n - 1], 0);
      return { events: sum(1), compact: sum(2), original: sum(3), error: sum(4), measured: sum(5), before: sum(6), after: sum(7), saved: sum(8) };
    };
    const parsed = lines.map(fromLine);
    const fromLines = (where = () => true) => {
      const kept = parsed.filter(where);
      const count = (result) => kept.filter((e) => e.result === result).length;
      const measured = kept.filter((e) => e.htmlBytesBefore !== null);
      const sum = (key) => measured.reduce((total, e) => total + e[key], 0);
      const [before, after] = [sum("htmlBytesBefore"), sum("htmlBytesAfter")];
      return { events: kept.length, compact: count("compact"), original: count("original"), error: count("error"), measured: measured.length, before, after, saved: before - after };
    };
    const share = ({ compact, original }) => compact / (compact + original);

    const size = async (path) => {
      const html = await (await fetchOrigin(reader(path))).text();
      return [byteLength(html), byteLength(core.optimizeHtml(html))];
    };
    const [pricing, pricingAfter] = await size("/pricing");
    const [guide, guideAfter] = await size("/guides/migration");
    const minimal = byteLength(MINIMAL);
    const before = 10 * pricing + 2 * guide + 2 * minimal;
    const after = 10 * pricingAfter + 2 * guideAfter + 2 * minimal;

    for (const [label, totals] of [["JSON lines", fromLines], ["weighted rows", fromRows]]) {
      const all = totals();
      assert.deepEqual(all, { events: 24, compact: 12, original: 6, error: 6, measured: 14, before, after, saved: before - after }, label);
      assert.equal(share(all), 12 / 18, `${label}: errors are outside the share`);
      const pick = ({ compact, original, error }) => [compact, original, error];
      assert.deepEqual(pick(totals((e) => e.page === "/pricing")), [10, 4, 2], label);
      assert.deepEqual(pick(totals((e) => e.page === "/guides/migration")), [2, 2, 4], label);
      assert.deepEqual(pick(totals((e) => e.reader === claude)), [6, 2, 4], label);
      assert.deepEqual(pick(totals((e) => e.reader === chatgpt)), [4, 2, 2], label);
      assert.deepEqual(pick(totals((e) => e.reader === perplexity)), [2, 2, 0], label);
    }
  });

  describe("README", () => {
    const readme = readFileSync(join(here, "README.md"), "utf8");
    const section = readme.slice(readme.indexOf("## Opt-in response analytics"), readme.indexOf("## Verification & staging runbook"));

    test("documents the data point layout in the exported order", () => {
      const own = section.slice(section.indexOf("### Data point layout")); // MARQUE_AGENT_ANALYTICS has its own table before it
      const columns = Object.fromEntries([...own.matchAll(/`((?:blob|double)\d+)` \| `(\w+)`/g)].map(([, column, field]) => [column, field]));
      const layout = (prefix, fields) => fields.map((field, i) => [`${prefix}${i + 1}`, field]);
      assert.deepEqual(columns, Object.fromEntries([
        ...layout("blob", analytics.ANALYTICS_ENGINE_BLOBS), ...layout("double", analytics.ANALYTICS_ENGINE_DOUBLES),
      ]));
    });

    test("every SQL aggregate is weighted by _sample_interval and uses no NULL literal", () => {
      const queries = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]);
      assert.equal(queries.length, 4);
      for (const sql of queries) {
        assert.doesNotMatch(sql, /\b(?:COUNT|AVG)\s*\(/i);
        const sums = [...sql.matchAll(/\bSUM\(([^)]*)/g)];
        assert.ok(sums.length > 0);
        for (const [, body] of sums) assert.match(body, /^_sample_interval \* /);
        const isAgents = /FROM marque_agent_analytics\b/.test(sql);
        assert.match(sql, isAgents ? /blob8 = 'production'\s+AND blob10 = 'marque\.agent_observation\.v1'/ : /blob5 = 'production'\s+AND blob7 = 'marque\.response\.v1'/);
        // NULL is not a documented Analytics Engine SQL literal.
        assert.doesNotMatch(sql, /\bNULL\b/i);
      }
      const [share, ...others] = queries.filter((sql) => /FROM marque_analytics\b/.test(sql));
      assert.equal(others.length, 2);
      assert.ok(share.includes("SUM(_sample_interval * double2) AS compact,"));
      assert.ok(share.includes("SUM(_sample_interval * (double2 + double3)) AS delivered,"));
      assert.doesNotMatch(share, /\bIF\s*\(/i);
    });

    test("the example event is valid", () => {
      const [, line] = /```json\n(.*)\n```/.exec(section);
      assert.ok(analytics.parseEventLine(line));
    });
  });
});

// 5. Opt-in Markdown and metrics. Core decides who gets Markdown and makes it. The Worker
// below is this adapter on a core whose optimize() keeps to that contract, whatever the
// core of this checkout supports, and on this checkout's real analytics.
describe("cloudflare: opt-in markdown and metrics", () => {
  const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
  const WANTS_MARKDOWN = { accept: "text/markdown" };
  const SITE_ORIGIN = "https://kestrel.example";
  const UNMEASURED = { region: null, compression: null, compressedBytesBefore: null, compressedBytesAfter: null };
  const reader = (headers = {}, path = "/pricing") => makeRequest({ path, ua: READER_UA, headers });
  const snapshot = async (response) => ({ status: response.status, headers: [...response.headers], body: await response.text() });

  const CORE = `
    import * as real from "./real-index.mjs";
    export * from "./real-index.mjs";
    export const calls = [];
    export const hooks = { during: null, omitFormat: false, claim: null, untyped: false, always: false, hookless: false };
    const respond = (body, headers) => {
      const response = new Response(body, { headers });
      if (hooks.untyped) response.headers.delete("content-type");
      return response;
    };
    export async function optimize(...args) {
      const [request, response, paths, { onProcessingStart, ...options } = {}] = args;
      calls.push(args);
      // hookless: an older core that never calls onProcessingStart.
      if (!hooks.hookless) onProcessingStart?.();
      hooks.during?.();
      const { markdown, onDecision } = options;
      if (markdown !== true) {
        // always: a core that names the format even when Markdown was not asked for.
        const named = hooks.always && onDecision && ((snapshot) => onDecision({ ...snapshot, format: "html" }));
        return named ? real.optimize(request, response, paths, { ...options, onDecision: named }) : real.optimize(request, response, paths, options);
      }
      const observe = onDecision && ((snapshot) => onDecision({ ...snapshot, format: snapshot.outcome === "optimized" ? hooks.claim ?? "html" : null }));
      const html = response.clone();
      const compact = await real.optimize(request, response, paths, observe && request.headers.get("accept") !== "text/markdown" ? { onDecision: observe } : {});
      if (compact === response) return response;
      const headers = new Headers(compact.headers);
      headers.set("vary", headers.get("vary") + ", Accept");
      if (request.headers.get("accept") !== "text/markdown") return respond(compact.body, headers);
      headers.set("content-type", "text/markdown; charset=utf-8");
      const body = "# Pricing\\n\\nTeam: $49/seat/mo\\n";
      const bytesBefore = (await html.arrayBuffer()).byteLength;
      onDecision?.({ outcome: "optimized", reason: "optimized", bytesBefore, bytesAfter: body.length, ...(hooks.omitFormat ? {} : { format: hooks.claim ?? "markdown" }) });
      return respond(body, headers);
    }`;

  async function loadWorker(t) {
    const dir = mkdtempSync(join(tmpdir(), "marque-cloudflare-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const name of ["core", "analytics", "adapters/cloudflare"]) {
      mkdirSync(join(dir, name), { recursive: true });
      const from = join(here, "..", "..", name);
      for (const file of readdirSync(from)) if (/^[\w-]+\.mjs$/.test(file)) copyFileSync(join(from, file), join(dir, name, file));
    }
    renameSync(join(dir, "core/index.mjs"), join(dir, "core/real-index.mjs"));
    writeFileSync(join(dir, "core/index.mjs"), CORE);
    const load = (file) => import(pathToFileURL(join(dir, file)).href);
    const { calls, hooks } = await load("core/index.mjs");
    return { ...await load("adapters/cloudflare/index.mjs"), calls, hooks };
  }

  /** The last event of one request, checked against the schema, with its metrics apart. */
  async function eventOf(send) {
    const events = [];
    const response = await send((event) => { events.push(event); });
    assert.equal(events.length, 1);
    assert.deepEqual(analytics.validateEvent(events[0]), { ok: true });
    const { metrics, ...event } = events[0];
    if (metrics) assert.equal(metrics.schema, "marque.metrics.v1");
    const { schema, ...measured } = metrics ?? {};
    return { response, event, metrics: metrics && measured };
  }

  test("off by default: core gets the same arguments as ever, and events have no metrics", async (t) => {
    const { createWorker: create, createHandleRequest: createHandler, calls } = await loadWorker(t);
    const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin };
    for (const off of [{}, { markdown: false, metrics: false }, { markdown: "true", metrics: 1 }, { markdown: null, metrics: null }]) {
      for (const env of [undefined, null, {}, { MARQUE_MARKDOWN: "1", MARQUE_METRICS: "TRUE" }, { MARQUE_MARKDOWN: true, MARQUE_METRICS: "" }]) {
        calls.length = 0;
        const response = await create({ ...options, ...off }).fetch(reader(WANTS_MARKDOWN), env);
        assert.equal(calls[0].length, 3, "a plain 3-argument call");
        assert.match(response.headers.get("content-type"), /^text\/html/);
      }
      const { event, metrics } = await eventOf((analytics) => createHandler({ ...options, ...off, analytics })(reader(WANTS_MARKDOWN)));
      assert.deepEqual([event.result, metrics], ["compact", undefined]);
      assert.deepEqual(Object.keys(calls.at(-1)[3]), ["onDecision"]);
    }
  });

  test("markdown: readers that prefer it get core's Markdown, others compact HTML, browsers the origin object", async (t) => {
    const { createWorker: create, createHandleRequest: createHandler, calls } = await loadWorker(t);
    const { upstream, returned } = recordingUpstream();
    const w = create({ paths: ENROLLED_PATHS, upstream, markdown: true, siteOrigin: SITE_ORIGIN });
    const markdown = await w.fetch(reader(WANTS_MARKDOWN), {});
    assert.deepEqual(calls[0][3], { markdown: true, url: `${SITE_ORIGIN}/pricing` }, "without analytics no observer is added");
    assert.equal(markdown.headers.get("content-type"), MARKDOWN_TYPE);
    assert.equal(markdown.headers.get("cache-control"), "private, no-store");
    assert.equal(markdown.headers.get("vary"), "Accept-Encoding, User-Agent, Accept");
    assert.match(await markdown.text(), /^# Pricing/);

    const html = await w.fetch(reader({ accept: "text/html" }), {});
    assert.equal(html.headers.get("vary"), "Accept-Encoding, User-Agent, Accept");
    await assertOptimized(html, "/pricing");
    for (const request of [makeRequest({ path: "/pricing", ua: BROWSER_UA, headers: WANTS_MARKDOWN }), reader({ ...WANTS_MARKDOWN, cookie: "a=b" })]) {
      assert.equal(await w.fetch(request, {}), returned.at(-1));
    }
    const viaHandler = await createHandler({ paths: ENROLLED_PATHS, upstream, markdown: true, siteOrigin: SITE_ORIGIN })(reader(WANTS_MARKDOWN));
    assert.equal(viaHandler.headers.get("content-type"), MARKDOWN_TYPE);
    const noTransform = await w.fetch(reader(WANTS_MARKDOWN), { MARQUE_READER_NO_TRANSFORM: "true" });
    assert.equal(noTransform.headers.get("cache-control"), "private, no-store, no-transform");
  });

  test("env.MARQUE_MARKDOWN and env.MARQUE_METRICS turn each option on, or off whatever the code says", async (t) => {
    const { createWorker: create } = await loadWorker(t);
    for (const inCode of [false, true]) {
      for (const [value, want] of [["true", true], ["false", false], [undefined, inCode], ["", inCode], ["TRUE", inCode], ["0", inCode], [true, inCode], [false, inCode]]) {
        for (const paths of [undefined, "/pricing"]) {
          const send = (options, env) => eventOf((analytics) => create({ paths: ENROLLED_PATHS, upstream: fetchOrigin, siteOrigin: SITE_ORIGIN, analytics, ...options })
            .fetch(reader(WANTS_MARKDOWN), { MARQUE_PATHS: paths, ...env }));
          const label = `${inCode} ${String(value)}`;
          const markdown = await send({ markdown: inCode }, { MARQUE_MARKDOWN: value });
          assert.equal(markdown.response.headers.get("content-type") === MARKDOWN_TYPE, want, label);
          assert.equal(markdown.metrics?.format, want ? "markdown" : undefined, label);
          const metrics = await send({ metrics: inCode }, { MARQUE_METRICS: value });
          assert.equal(metrics.metrics !== undefined, want, label);
          assert.match(metrics.response.headers.get("content-type"), /^text\/html/);
        }
      }
    }
  });

  test("one Worker: concurrent requests with different env never share a setting", async (t) => {
    const { createWorker: create } = await loadWorker(t);
    const w = create({ paths: ENROLLED_PATHS, upstream: fetchOrigin, siteOrigin: SITE_ORIGIN });
    const types = await Promise.all(Array.from({ length: 20 }, async (_, i) =>
      (await w.fetch(reader(WANTS_MARKDOWN), i % 2 ? { MARQUE_MARKDOWN: "true" } : {})).headers.get("content-type")));
    types.forEach((type, i) => assert.equal(type === MARKDOWN_TYPE, i % 2 === 1, String(i)));
  });

  test("events name the format served: markdown, html, or null for an original and an error", async (t) => {
    const { createHandleRequest: createHandler } = await loadWorker(t);
    const privately = async (request) => {
      const response = await fetchOrigin(request);
      return new Response(response.body, { headers: { ...Object.fromEntries(response.headers), "cache-control": "private" } });
    };
    const failing = async () => { throw new Error("origin down"); };
    for (const metricsOn of [false, true]) {
      const send = (headers, upstream = fetchOrigin) => eventOf((analytics) =>
        createHandler({ paths: ENROLLED_PATHS, upstream, markdown: true, siteOrigin: SITE_ORIGIN, metrics: metricsOn, analytics })(reader(headers)));
      const markdown = await send(WANTS_MARKDOWN);
      assert.deepEqual([markdown.event.result, markdown.metrics.format], ["compact", "markdown"]);
      assert.equal(markdown.event.htmlBytesAfter, Buffer.byteLength(await markdown.response.text()));
      const html = await send({ accept: "text/html" });
      assert.deepEqual([html.event.result, html.metrics.format], ["compact", "html"]);
      const original = await send(WANTS_MARKDOWN, privately);
      assert.deepEqual([original.event.result, original.metrics.format], ["original", null]);
      // Never optimized, so there is nothing to say unless metrics are asked for.
      const bypassed = await send({ ...WANTS_MARKDOWN, cookie: "a=b" });
      assert.deepEqual([bypassed.event.result, bypassed.metrics], ["original", metricsOn ? { format: null, processingUs: null, ...UNMEASURED } : undefined]);

      const events = [];
      const handler = createHandler({ paths: ENROLLED_PATHS, upstream: failing, markdown: true, siteOrigin: SITE_ORIGIN, metrics: metricsOn, analytics: (event) => { events.push(event); } });
      await assert.rejects(handler(reader(WANTS_MARKDOWN)), /origin down/);
      assert.deepEqual(events.map((event) => [event.reason, event.metrics?.processingUs]), [["upstream_error", metricsOn ? null : undefined]]);
    }
  });

  test("the format comes from the response's own type when core does not name it, and an observer cannot change it", async (t) => {
    const { createHandleRequest: createHandler, hooks } = await loadWorker(t);
    for (const omitFormat of [false, true]) {
      hooks.omitFormat = omitFormat;
      const onDecision = (snapshot) => { snapshot.format = "html"; };
      const { metrics } = await eventOf((analytics) =>
        createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, analytics, onDecision })(reader(WANTS_MARKDOWN)));
      assert.equal(metrics.format, "markdown");
    }
  });

  test("a core that names the wrong format cannot mislabel a response: its own type wins, and core is asked only without one", async (t) => {
    const { createHandleRequest: createHandler, hooks } = await loadWorker(t);
    for (const claim of ["markdown", "html"]) {
      for (const [headers, served] of [[{ accept: "text/html" }, "html"], [WANTS_MARKDOWN, "markdown"]]) {
        for (const untyped of [false, true]) {
          Object.assign(hooks, { claim, untyped });
          const { response, metrics } = await eventOf((analytics) =>
            createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, analytics })(reader(headers)));
          assert.equal(response.headers.has("content-type"), !untyped);
          assert.equal(metrics.format, untyped ? claim : served, `${claim} ${served} ${untyped}`);
        }
      }
    }
  });

  test("an event has exactly the ten base keys with both options off, and exactly `metrics` on top with either on", async (t) => {
    const { createHandleRequest: createHandler } = await loadWorker(t);
    for (const [options, keys] of [
      [{}, analytics.EVENT_KEYS], [{ markdown: false, metrics: false }, analytics.EVENT_KEYS],
      [{ markdown: true }, analytics.EVENT_EXTENDED_KEYS], [{ metrics: true }, analytics.EVENT_EXTENDED_KEYS],
      [{ markdown: true, metrics: true }, analytics.EVENT_EXTENDED_KEYS],
    ]) {
      for (const headers of [{ accept: "text/html" }, WANTS_MARKDOWN]) {
        const events = [];
        await createHandler({ paths: ENROLLED_PATHS, upstream: fetchOrigin, siteOrigin: SITE_ORIGIN, analytics: (event) => { events.push(event); }, ...options })(reader(headers));
        assert.equal(events.length, 1);
        assert.deepEqual(Object.keys(events[0]), [...keys], JSON.stringify(options));
        assert.equal(keys.length, options.markdown || options.metrics ? 11 : 10);
        assert.equal(events[0].metrics?.schema, keys.length === 11 ? "marque.metrics.v1" : undefined);
        assert.deepEqual(analytics.validateEvent(events[0]), { ok: true });
      }
    }
  });

  test("a core that always names the format adds no metrics with both options off, and an observer still gets its snapshot", async (t) => {
    const { createWorker: create, createHandleRequest: createHandler, hooks } = await loadWorker(t);
    hooks.always = true;
    const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin };
    for (const off of [{}, { markdown: false, metrics: false }]) {
      for (const observed of [false, true]) {
        const [events, seen] = [[], []];
        const all = {
          ...options, ...off, analytics: (event) => { events.push(event); }, ...(observed ? { onDecision: (snapshot) => { seen.push(snapshot); } } : {}),
        };
        for (const send of [createHandler(all), (request) => create(all).fetch(request, {})]) {
          await send(reader());
          const event = events.at(-1);
          assert.deepEqual(Object.keys(event), [...analytics.EVENT_KEYS]);
          assert.deepEqual([event.result, event.reason], ["compact", "optimized"]);
          assert.ok(event.htmlBytesAfter > 0 && event.htmlBytesAfter < event.htmlBytesBefore, "core's sizes are kept");
          assert.deepEqual(analytics.validateEvent(event), { ok: true });
        }
        assert.equal(events.length, 2);
        assert.deepEqual(seen.map(({ format, bytesAfter }) => [format, bytesAfter]), observed ? events.map((event) => ["html", event.htmlBytesAfter]) : []);
      }
    }
    const { metrics } = await eventOf((analytics) => createHandler({ ...options, metrics: true, analytics })(reader()));
    assert.equal(metrics.format, "html", "control: it is there when asked for");
  });

  test("processingUs is the time of core's work alone, without the origin or analytics", async (t) => {
    const { createHandleRequest: createHandler, hooks } = await loadWorker(t);
    let now = 1000;
    t.mock.method(globalThis.performance, "now", () => now);
    const upstream = async (request) => { now += 60_000; return fetchOrigin(request); };
    for (const [ms, us] of [[3.5, 3500], [0.0001, 1], [12.3456, 12_346]]) {
      hooks.during = () => { now += ms; };
      const { metrics } = await eventOf((analytics) => createHandler({
        paths: ENROLLED_PATHS, upstream, metrics: true, analytics: (event) => { now += 5000; analytics(event); },
      })(reader()));
      assert.deepEqual(metrics, { format: "html", processingUs: us, ...UNMEASURED });
    }
    hooks.during = () => { now += 2; throw new Error("core failed"); };
    const { event, metrics } = await eventOf((analytics) => createHandler({ paths: ENROLLED_PATHS, upstream, metrics: true, analytics })(reader()));
    assert.deepEqual([event.result, event.reason, metrics], ["original", "runtime_error", { format: null, processingUs: 2000, ...UNMEASURED }]);
  });

  test("real core: a page that streams in slowly is not counted as processing", async () => {
    for (const accept of ["text/html", "text/markdown"]) {
      const bytes = new Uint8Array(await (await fetchOrigin(reader())).arrayBuffer());
      const chunks = [bytes.slice(0, 200), bytes.slice(200)];
      const upstream = async () => new Response(new ReadableStream({
        async pull(controller) {
          await new Promise((done) => { setTimeout(done, 80); });
          if (chunks.length) controller.enqueue(chunks.shift()); else controller.close();
        },
      }), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
      const started = performance.now();
      const { event, metrics } = await eventOf((analytics) =>
        createHandleRequest({ paths: ENROLLED_PATHS, upstream, markdown: true, siteOrigin: SITE_ORIGIN, metrics: true, analytics })(reader({ accept })));
      assert.ok(performance.now() - started >= 150, "control: the page did stream slowly");
      assert.deepEqual([event.result, metrics.format], ["compact", accept.slice(5)]);
      assert.ok(Number.isSafeInteger(metrics.processingUs) && metrics.processingUs > 0 && metrics.processingUs < 50_000, String(metrics.processingUs));
    }
  });

  test("processingUs is null, never a guess, when core does not say it started", async (t) => {
    const { createHandleRequest: createHandler, hooks } = await loadWorker(t);
    let now = 1000;
    let reads = 0;
    t.mock.method(globalThis.performance, "now", () => { reads++; return now; });
    const unknown = async (reason, upstream = fetchOrigin) => {
      const { event, metrics } = await eventOf((analytics) => createHandler({ paths: ENROLLED_PATHS, upstream, metrics: true, analytics })(reader()));
      assert.deepEqual([event.reason, metrics.processingUs], [reason, null]);
    };
    hooks.hookless = true;
    hooks.during = () => { now += 5; };
    await unknown("optimized");
    hooks.during = () => { now += 5; throw new Error("core failed"); };
    await unknown("runtime_error");
    assert.equal(reads, 0, "no start, so no clock is read");
    // Real core: there was nothing to work on.
    const empty = async () => new Response("", { headers: { "content-type": "text/html", "cache-control": "public" } });
    const { event, metrics } = await eventOf((analytics) => createHandleRequest({ paths: ENROLLED_PATHS, upstream: empty, metrics: true, analytics })(reader()));
    assert.deepEqual([event.reason, metrics.processingUs, reads], ["empty_body", null, 0]);
  });

  test("a clock that stands still, runs back, lies, throws or is missing gives null, never zero", async (t) => {
    const send = () => eventOf((analytics) => createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, metrics: true, analytics })(reader()));
    const real = globalThis.performance;
    t.after(() => { Object.defineProperty(globalThis, "performance", { value: real, configurable: true, writable: true }); });
    const { metrics: { processingUs } } = await send();
    assert.ok(Number.isSafeInteger(processingUs) && processingUs > 0, String(processingUs));
    let ticks = 100;
    for (const fake of [
      { now: () => 5 }, { now: () => ticks-- }, { now: () => NaN }, { now: () => "x" }, { now: () => { throw new Error("no clock"); } }, { now: 5 }, {}, undefined, null,
    ]) {
      Object.defineProperty(globalThis, "performance", { value: fake, configurable: true, writable: true });
      const { response, metrics } = await send();
      assert.deepEqual(metrics, { format: "html", processingUs: null, ...UNMEASURED });
      await assertOptimized(response, "/pricing");
    }
  });

  test("region stays null and no header value is recorded, whatever the request claims", async () => {
    const headers = { "cf-ray": "8f0a1b2c3d4e5f60-IAD", "cf-ipcountry": "DE", "x-forwarded-for": "203.0.113.9", "x-vercel-id": "iad1::abc", "x-amz-cf-pop": "FRA56-P1" };
    const events = [];
    const w = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, metrics: true, analytics: (event) => { events.push(event); } });
    const request = reader(headers);
    Object.defineProperty(request, "cf", { value: { colo: "IAD", country: "DE" } });
    await w.fetch(request, {});
    assert.equal(events.length, 1);
    const { schema, processingUs, format, ...rest } = events[0].metrics;
    assert.deepEqual(rest, UNMEASURED);
    assert.doesNotMatch(JSON.stringify(events), /iad|"DE"|203\.0|FRA56/i);
  });

  test("metrics never change a response, and without analytics nothing is measured", async (t) => {
    let reads = 0;
    const now = globalThis.performance.now.bind(globalThis.performance);
    const mock = t.mock.method(globalThis.performance, "now", () => { reads++; return now(); });
    const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin, siteOrigin: SITE_ORIGIN };
    const requests = [() => reader(), () => reader(WANTS_MARKDOWN), () => reader({}, "/guides/migration"), () => makeRequest({ path: "/pricing", ua: BROWSER_UA })];
    for (const markdown of [false, true]) {
      for (const makeRequestAgain of requests) {
        const want = await snapshot(await createHandleRequest({ ...options, markdown })(makeRequestAgain()));
        reads = 0;
        assert.deepEqual(await snapshot(await createHandleRequest({ ...options, markdown, metrics: true })(makeRequestAgain())), want);
        assert.deepEqual(await snapshot(await createWorker({ ...options, markdown }).fetch(makeRequestAgain(), { MARQUE_METRICS: "true" })), want);
        assert.equal(reads, 0, "no destination, so no clock is read");
        assert.deepEqual(await snapshot(await createHandleRequest({ ...options, markdown, metrics: true, analytics: () => {} })(makeRequestAgain())), want);
      }
    }
    mock.mock.restore();
  });

  test("with this checkout's core, output equals core.optimize() with the same option", async () => {
    for (const headers of [{}, WANTS_MARKDOWN, { accept: "text/html, text/markdown;q=0.5" }]) {
      const want = await snapshot(await core.optimize(reader(headers), await fetchOrigin(reader(headers)), ENROLLED_PATHS, { markdown: true }));
      assert.deepEqual(await snapshot(await createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN })(reader(headers))), want);
    }
  });

  const INVALID_ORIGINS = [
    "", " ", "kestrel.example", "//kestrel.example", "ftp://kestrel.example", "file:///x", "https://kestrel.example/sub", "https://kestrel.example//",
    "https://user:pw@kestrel.example", "https://kestrel.example?a=1", "https://kestrel.example#x", "https://kestrel.example?", " https://kestrel.example",
    "https://kestrel.example ", "https://kestrel.example\n", "https://KESTREL.example", "https://kestrel.example:443", "https://marque.invalid", "https://marque.invalid.",
    "https://invalid", 1, true, false, {}, ["https://kestrel.example"],
  ];
  test("siteOrigin: an exact http or https origin, required in code by createHandleRequest", () => {
    for (const [value, want] of [
      ["https://kestrel.example", "https://kestrel.example"], ["https://kestrel.example/", "https://kestrel.example"],
      ["http://127.0.0.1:8787", "http://127.0.0.1:8787"], ["https://notinvalid.example", "https://notinvalid.example"],
    ]) {
      assert.equal(parseSiteOrigin(value), want);
      assert.equal(assertSiteOrigin(value), want);
    }
    for (const none of [undefined, null]) {
      assert.equal(parseSiteOrigin(none), null);
      assert.equal(assertSiteOrigin(none), null);
      assert.throws(() => createHandleRequest({ markdown: true, siteOrigin: none }), { name: "TypeError", message: "siteOrigin is required when markdown is true" });
      for (const markdown of [false, undefined, "true", 1]) assert.equal(typeof createHandleRequest({ markdown, siteOrigin: none }), "function");
      assert.equal(typeof createWorker({ markdown: true, siteOrigin: none }).fetch, "function", "env can still name it");
    }
    assert.throws(() => createHandleRequest({ markdown: true }), TypeError);
    for (const bad of INVALID_ORIGINS) {
      assert.equal(parseSiteOrigin(bad), null, String(bad));
      assert.throws(() => assertSiteOrigin(bad), TypeError, String(bad));
      for (const create of [createHandleRequest, createWorker]) {
        for (const markdown of [false, true]) {
          assert.throws(() => create({ markdown, siteOrigin: bad }), (error) => error instanceof TypeError && !error.message.includes("pw"), String(bad));
        }
      }
    }
  });

  /** Kestrel, except that a page may not name its canonical URL, so the source line shows the URL core was given. */
  const editedOrigin = (edit) => async (request) => {
    const { pathname, search } = new URL(request.url);
    const response = await fetchOrigin(new Request(`https://kestrel.example${pathname}${search}`, { headers: request.headers }));
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(edit(await response.text()), { status: response.status, headers });
  };
  const withoutCanonical = (html) => html.replace(/<link rel="canonical"[^>]*>/, "");
  const from = (url, headers) => new Request(url, { headers: { "user-agent": READER_UA, ...headers } });
  const UNTRUSTED = ["https://evil.example/pricing", "http://127.0.0.1:8787/pricing", "https://marque.someone.workers.dev/pricing", "http://kestrel.example/pricing"];

  test("real core: Markdown names siteOrigin whatever host was asked for, and upstream still gets the original request", async () => {
    const spoofed = { ...WANTS_MARKDOWN, "x-forwarded-host": "evil.example", forwarded: "host=evil.example" };
    for (const [edit, provenance] of [[(html) => html, "Canonical: https://kestrel.example/pricing"], [withoutCanonical, "Source: https://kestrel.example/pricing"]]) {
      const { upstream, calls } = recordingUpstream(editedOrigin(edit));
      const options = { paths: ENROLLED_PATHS, upstream, markdown: true };
      const handlers = {
        createHandleRequest: createHandleRequest({ ...options, siteOrigin: SITE_ORIGIN }),
        "createWorker, code": (request) => createWorker({ ...options, siteOrigin: `${SITE_ORIGIN}/` }).fetch(request, {}),
        "createWorker, env": (request) => createWorker(options).fetch(request, { MARQUE_SITE_ORIGIN: SITE_ORIGIN }),
        "createWorker, env over code": (request) => createWorker({ ...options, siteOrigin: "https://old.example" }).fetch(request, { MARQUE_SITE_ORIGIN: SITE_ORIGIN }),
      };
      for (const [name, handle] of Object.entries(handlers)) {
        for (const url of [`${SITE_ORIGIN}/pricing`, ...UNTRUSTED]) {
          const request = from(url, spoofed);
          const response = await handle(request);
          assert.equal(calls.at(-1), request, `${name} ${url}: the same Request object`);
          assert.equal(response.headers.get("content-type"), MARKDOWN_TYPE);
          const text = await response.text();
          assert.ok(text.startsWith(`${provenance}\n\n# Kestrel pricing`), `${name} ${url}: ${text}`);
          assert.ok(text.includes("[migration guide](https://kestrel.example/guides/migration)"), `${name} ${url}`);
          assert.doesNotMatch(text + JSON.stringify([...response.headers]), /evil\.example|127\.0\.0\.1|workers\.dev|old\.example|http:\/\/kestrel/, `${name} ${url}`);
        }
      }
    }
  });

  test("real core: without a usable site origin a Worker keeps serving compact HTML, never Markdown with the request's host", async () => {
    const upstream = editedOrigin(withoutCanonical);
    const options = { paths: ENROLLED_PATHS, upstream };
    const want = await snapshot(await createWorker(options).fetch(from(UNTRUSTED[0], WANTS_MARKDOWN), {}));
    assert.match(new Headers(want.headers).get("content-type"), /^text\/html/);
    const cases = [
      ...[undefined, null, ""].map((value) => [{}, value]), // nothing set anywhere
      ...INVALID_ORIGINS.filter((bad) => bad !== "").flatMap((bad) => [[{}, bad], [{ siteOrigin: SITE_ORIGIN }, bad]]), // a bad override is not skipped
    ];
    for (const [code, value] of cases) {
      for (const [inCode, env] of [[{}, { MARQUE_MARKDOWN: "true" }], [{ markdown: true }, {}]]) {
        const events = [];
        const w = createWorker({ ...options, ...code, ...inCode, analytics: (event) => { events.push(event); } });
        for (const url of UNTRUSTED) {
          const response = await w.fetch(from(url, WANTS_MARKDOWN), { MARQUE_SITE_ORIGIN: value, ...env });
          assert.deepEqual(await snapshot(response), want, `${String(value)} ${url}`);
        }
        assert.deepEqual(events.map((event) => [event.result, "metrics" in event]), UNTRUSTED.map(() => ["compact", false]));
      }
    }
    for (const value of [undefined, null, ""]) {
      const response = await createWorker({ ...options, siteOrigin: SITE_ORIGIN }).fetch(from(UNTRUSTED[0], WANTS_MARKDOWN), { MARQUE_MARKDOWN: "true", MARQUE_SITE_ORIGIN: value });
      assert.equal(response.headers.get("content-type"), MARKDOWN_TYPE, "unset keeps the option set in code");
    }
  });

  test("real core: compact HTML fallback, Vary, robots and metrics", async () => {
    const NOINDEX = (html) => html.replace("<title>", '<meta name="robots" content="noindex"><title>');
    // Cents or a footnote? Core does not guess.
    const UNCONVERTIBLE = (html) => html.replace("$19/seat/mo", "$19<sup>99</sup>");
    for (const [accept, edit, format] of [
      ["text/markdown", (html) => html, "markdown"], ["text/markdown", NOINDEX, "markdown"], ["text/html", NOINDEX, "html"],
      ["text/html, text/markdown;q=0.5", (html) => html, "html"], ["*/*", (html) => html, "html"], ["text/markdown", UNCONVERTIBLE, "html"],
    ]) {
      const upstream = editedOrigin(edit);
      const { response, event, metrics } = await eventOf((analytics) =>
        createHandleRequest({ paths: ENROLLED_PATHS, upstream, markdown: true, siteOrigin: SITE_ORIGIN, metrics: true, analytics })(from(UNTRUSTED[0], { accept })));
      const body = await response.text();
      assert.match(response.headers.get("content-type"), format === "markdown" ? /^text\/markdown; charset=utf-8$/ : /^text\/html/, accept);
      for (const name of ["User-Agent", "Accept"]) assert.ok(response.headers.get("vary").split(", ").includes(name), response.headers.get("vary"));
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("x-robots-tag"), format === "markdown" && edit === NOINDEX ? "noindex" : null);
      if (format === "html") assert.equal(body, core.optimizeHtml(await (await upstream(from(UNTRUSTED[0]))).text()));
      assert.deepEqual([event.result, event.htmlBytesAfter, metrics.format], ["compact", Buffer.byteLength(body), format]);
      const { processingUs, ...rest } = metrics;
      assert.ok(Number.isSafeInteger(processingUs) && processingUs > 0, String(processingUs));
      assert.deepEqual(rest, { format, ...UNMEASURED });
    }
  });

  test("real core: what the page said in its head becomes headers on Markdown only", async () => {
    const site = "https://aster.example";
    const html = `<!doctype html><html><head><title>Pricing</title><link rel="canonical" href="${site}/pricing"><meta name="robots" content="noindex, noai, max-snippet:0">` +
      `<style>${"p { color: navy } ".repeat(40)}</style></head><body><main><h1>Pricing</h1><p>${"Starter is $19 per seat. ".repeat(20)}</p></main></body></html>`;
    const upstream = async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", "x-robots-tag": "googlebot: noarchive" } });
    const headersFor = async (accept) => {
      const { headers } = await createHandleRequest({ paths: ENROLLED_PATHS, upstream, markdown: true, siteOrigin: site })(from(`${site}/pricing`, { accept }));
      return ["content-type", "x-robots-tag", "x-content-type-options", "link"].map((name) => headers.get(name));
    };
    assert.deepEqual(await headersFor("text/markdown"), [
      MARKDOWN_TYPE, "noindex, noai, max-snippet:0, googlebot: noarchive", "nosniff", `<${site}/pricing>; rel="canonical"`,
    ]);
    assert.deepEqual(await headersFor("text/html"), ["text/html; charset=utf-8", "googlebot: noarchive", null, null]);
  });

  test("wrangler.toml lists these settings only as commented options", () => {
    const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
    for (const [name, value] of [["MARQUE_MARKDOWN", "true"], ["MARQUE_SITE_ORIGIN", SITE_ORIGIN], ["MARQUE_METRICS", "true"]]) {
      assert.match(toml, new RegExp(`^# ${name} = "${value}"$`, "m"));
      assert.ok(!toml.replace(/#.*$/gm, "").includes(name));
    }
  });
});

// The two OPT-12 switches. Most tests load the adapter next to stand-ins for core and
// analytics that follow the agreed options, so they check this adapter's wiring alone.
describe("cloudflare: opt-in agent observation and Markdown by Accept", () => {
  const SITE_ORIGIN = "https://kestrel.example";
  const MARKDOWN_TYPE = "text/markdown; charset=utf-8";
  const WANTS_MARKDOWN = Object.freeze({ accept: "text/markdown" });
  const UNNAMED_UA = "some-fetcher/1.0";
  const KEPT = Object.freeze({ // interactive agents and crawlers: their page is never changed
    "Claude-Agent": "Mozilla/5.0 (compatible; Claude-Agent/1.0)",
    "Google-Agent": "Mozilla/5.0 (compatible; Google-Agent/1.0)",
    GPTBot: USER_AGENTS.trainingBots.GPTBot,
    Googlebot: USER_AGENTS.searchCrawlers.Googlebot,
  });
  const HOST = Object.freeze({ verified: true, family: "ChatGPT-Agent" });
  const SPOOFED = Object.freeze({
    "signature-agent": '"https://chatgpt.com"', "signature-input": "sig1=()", signature: "sig1=:AA==:",
    "x-verified-bot": "true", "cf-verified-bot": "true", "x-marque-host": '{"verified":true,"family":"ChatGPT-Agent"}',
  });
  const NOT_TRUE = ["TRUE", "1", "", true, false, null, undefined, {}];

  const from = (ua, headers = {}, { path = "/pricing", method = "GET", cf, host = SITE_ORIGIN } = {}) => {
    const request = new Request(host + path, { method, headers: { ...(ua ? { "user-agent": ua } : {}), ...headers } });
    return cf === undefined ? request : Object.defineProperty(request, "cf", { value: cf });
  };
  const wantsMarkdown = (spec) => from(UNNAMED_UA, WANTS_MARKDOWN, spec);
  const isMarkdown = (response) => response.headers.get("content-type") === MARKDOWN_TYPE;
  const snapshot = async (response) => ({ status: response.status, headers: [...response.headers], body: await response.text() });

  const CORE = `
    import * as real from "./real-index.mjs";
    export * from "./real-index.mjs";
    export const calls = { should: [], optimize: [], inspect: [] };
    const asReader = (request) => new Request(request.url, { method: request.method, headers: { ...Object.fromEntries(request.headers), "user-agent": "Claude-User/1.0" } });
    const byAccept = (request, paths, options) => options?.markdown === true && options.markdownByAccept === true
      && request.headers.get("accept") === "text/markdown" && options.host?.verified !== true
      && !/Claude-Agent|Google-Agent|GPTBot|Googlebot/.test(request.headers.get("user-agent")) && real.shouldOptimize(asReader(request), paths);
    export function shouldOptimize(...args) {
      calls.should.push(args);
      if (args[2] && args[0].headers.has("x-conflict")) return false;
      return real.shouldOptimize(args[0], args[1]) || byAccept(...args);
    }
    export function inspectRequestDelivery(...args) {
      calls.inspect.push(args);
      const [request, , options] = args;
      const ua = request.headers.get("user-agent") ?? "";
      const reason = request.headers.has("cookie") ? "unsafe_request_header" : request.headers.has("x-conflict") ? "ambiguous_agent"
        : options.host?.verified || /Claude-Agent|Google-Agent/.test(ua) ? "interactive_agent" : /GPTBot|Googlebot/.test(ua) ? "crawler_not_eligible" : "not_reader";
      return { ok: false, mode: "none", allowCompactHtml: false, allowMarkdown: false, reason };
    }
    export async function optimize(...args) {
      calls.optimize.push(args);
      const [request, response, paths, options] = args;
      if (real.shouldOptimize(request, paths) || !byAccept(request, paths, options)) return real.optimize(...args);
      return real.optimize(asReader(request), response, paths, { markdown: true, url: options.url, onDecision: options.onDecision });
    }`;
  const ANALYTICS = `
    import * as real from "./real-index.mjs";
    export * from "./real-index.mjs";
    export const collectors = [];
    export const evidence = []; // of every collector, in the order requests came
    export const bypasses = [];
    export function createAnalyticsCollector(options) {
      const inner = real.createAnalyticsCollector({ ...options, observeAgents: false });
      collectors.push({ options });
      const spied = (tracker, reader) => tracker && { ...tracker, reader, recordBypassResponse(...args) {
        bypasses.push([reader, args[3]]);
        return tracker.recordBypassResponse(...args);
      } };
      return { ...inner, startRequest(request, more) {
        if (options.observeAgents !== true) return inner.startRequest(request, more);
        evidence.push([request, more.agentEvidence]);
        if (options.getAgentEvidence(request) !== more.agentEvidence && Object.keys(more.agentEvidence).length > 0) throw new Error("two answers");
        const ua = request.headers.get("user-agent") ?? "";
        const observed = /-Agent|GPTBot|Googlebot/.test(ua) || request.headers.get("accept") === "text/markdown";
        if (real.readerFamily(ua) !== null || !observed) return spied(inner.startRequest(request, more), real.readerFamily(ua));
        const headers = new Headers(request.headers);
        headers.set("user-agent", "Claude-User/1.0");
        return spied(inner.startRequest(new Request(request.url, { method: request.method, headers }), more), null);
      } };
    }`;

  async function loadStubbed(t, stubs = [["core", CORE], ["analytics", ANALYTICS]]) {
    const dir = mkdtempSync(join(tmpdir(), "marque-cloudflare-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const name of ["core", "analytics", "adapters/cloudflare"]) {
      mkdirSync(join(dir, name), { recursive: true });
      const source = join(here, "..", "..", name);
      for (const file of readdirSync(source)) if (/^[\w-]+\.mjs$/.test(file)) copyFileSync(join(source, file), join(dir, name, file));
    }
    for (const [name, stub] of stubs) {
      renameSync(join(dir, name, "index.mjs"), join(dir, name, "real-index.mjs"));
      writeFileSync(join(dir, name, "index.mjs"), stub);
    }
    const load = (file) => import(pathToFileURL(join(dir, file)).href);
    const [{ calls }, api] = [await load("core/index.mjs"), await load("analytics/index.mjs")];
    const { collectors, evidence, bypasses } = api;
    return { ...await load("adapters/cloudflare/index.mjs"), calls, collectors, evidence, bypasses, api };
  }

  /** Both entry points over one recording origin, each as (request, env) => Response. The handler has no env. */
  function entryPoints({ createWorker: create, createHandleRequest: createHandler }, options) {
    const w = create(options);
    return { createWorker: (request, env = {}) => w.fetch(request, env, {}), createHandleRequest: createHandler(options) };
  }

  test("off by default: core's calls, events and responses are exactly what they were", async (t) => {
    const adapter = await loadStubbed(t);
    const { calls, collectors } = adapter;
    let asked = 0; // counted, because the adapter contains whatever the hook throws
    const getAgentEvidence = () => { asked += 1; return {}; };
    for (const off of [{}, { observeAgents: false, markdownByAccept: false }, { observeAgents: "true", markdownByAccept: 1 }, { observeAgents: null, markdownByAccept: null }]) {
      const events = [];
      const rec = recordingUpstream();
      asked = 0;
      const shared = { paths: ENROLLED_PATHS, upstream: rec.upstream, getAgentEvidence, ...off };
      for (const [name, send] of Object.entries(entryPoints(adapter, shared))) {
        calls.should.length = calls.optimize.length = 0;
        await assertOptimized(await send(from(READER_UA, WANTS_MARKDOWN)), "/pricing");
        assert.deepEqual([calls.should[0].length, calls.optimize[0].length], [2, 3], name);
      }
      const observed = { ...shared, analytics: (event) => { events.push(event); }, markdown: true, siteOrigin: SITE_ORIGIN };
      for (const [name, send] of Object.entries(entryPoints(adapter, observed))) {
        calls.should.length = calls.optimize.length = 0;
        for (const ua of [BROWSER_UA, UNNAMED_UA, null, ...Object.values(KEPT)]) {
          const response = await send(from(ua, WANTS_MARKDOWN));
          assert.equal(response, rec.returned.at(-1), `${name} ${ua}`);
          assert.equal(response.bodyUsed, false);
        }
        assert.deepEqual(events, [], name);
        assert.ok(isMarkdown(await send(from(READER_UA, WANTS_MARKDOWN))), "Markdown for named readers is its own option");
        assert.ok(calls.should.every((args) => args.length === 2));
        assert.deepEqual(calls.optimize.map((args) => Object.keys(args[3])), [["onDecision", "markdown", "url"]]);
        assert.equal(events.splice(0).length, 1);
      }
      assert.ok(collectors.splice(0).every(({ options }) => options.observeAgents === false));
      assert.deepEqual([asked, calls.inspect.length], [rec.calls.length, 0], "asked once per request, and an empty answer changes nothing");
    }
  });

  test("env.MARQUE_MARKDOWN_BY_ACCEPT and env.MARQUE_OBSERVE_AGENTS: exactly \"true\" or \"false\" wins over the code", async (t) => {
    const { createWorker: create } = await loadStubbed(t);
    const settings = (inCode) => [["true", true], ["false", false], ...NOT_TRUE.map((value) => [value, inCode])];
    for (const inCode of [false, true]) {
      for (const MARQUE_PATHS of [undefined, "/pricing"]) {
        for (const [value, want] of settings(inCode)) {
          const label = `${inCode} ${String(value)} ${MARQUE_PATHS}`;
          const w = create({ paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: inCode });
          assert.equal(isMarkdown(await w.fetch(wantsMarkdown(), { MARQUE_PATHS, MARQUE_MARKDOWN_BY_ACCEPT: value })), want, label);
          for (const place of ["option", "analytics"]) {
            const events = [];
            const onEvent = (event) => { events.push(event); };
            const options = place === "option" ? { observeAgents: inCode, analytics: onEvent } : { analytics: { onEvent, observeAgents: inCode } };
            await create({ paths: ENROLLED_PATHS, upstream: fetchOrigin, ...options })
              .fetch(from(KEPT["Claude-Agent"]), { MARQUE_PATHS, MARQUE_OBSERVE_AGENTS: value });
            assert.equal(events.length, want ? 1 : 0, `${place} ${label}`);
          }
        }
      }
    }
  });

  test("the switches are independent: each one alone does only its own job", async (t) => {
    const adapter = await loadStubbed(t);
    for (const observeAgents of [false, true]) {
      for (const markdownByAccept of [false, true]) {
        const events = [];
        const options = {
          paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, observeAgents, markdownByAccept, analytics: (event) => { events.push(event); },
        };
        for (const [name, send] of Object.entries(entryPoints(adapter, options))) {
          const label = JSON.stringify({ name, observeAgents, markdownByAccept });
          assert.equal(isMarkdown(await send(wantsMarkdown())), markdownByAccept, label);
          // Without observeAgents, Markdown served to an unnamed client is still not an event.
          assert.deepEqual(events.splice(0).map((event) => event.result), observeAgents ? [markdownByAccept ? "compact" : "original"] : [], label);
        }
      }
    }
  });

  test("markdownByAccept without Markdown or a valid site origin is a silent no-op", async (t) => {
    const adapter = await loadStubbed(t);
    const { calls } = adapter;
    const rec = recordingUpstream();
    const getAgentEvidence = () => ({});
    const base = { paths: ENROLLED_PATHS, upstream: rec.upstream, markdownByAccept: true, getAgentEvidence };
    const sends = [
      adapter.createHandleRequest(base),
      adapter.createHandleRequest({ ...base, siteOrigin: SITE_ORIGIN }),
      ...[
        [{}, {}], [{ siteOrigin: SITE_ORIGIN }, {}], [{ markdown: true }, {}], [{}, { MARQUE_MARKDOWN: "true", MARQUE_MARKDOWN_BY_ACCEPT: "true" }],
        [{ markdown: true, siteOrigin: SITE_ORIGIN }, { MARQUE_MARKDOWN: "false" }],
        ...["https://kestrel.example/x", "kestrel.example", "https://u:p@kestrel.example"].map((bad) => [{ markdown: true, siteOrigin: SITE_ORIGIN }, { MARQUE_SITE_ORIGIN: bad }]),
      ].map(([code, env]) => (request) => adapter.createWorker({ ...base, ...code }).fetch(request, env)),
    ];
    for (const send of sends) {
      calls.should.length = 0;
      for (const host of [SITE_ORIGIN, "https://evil.example"]) {
        const response = await send(wantsMarkdown({ host }));
        assert.equal(response, rec.returned.at(-1));
        assert.equal(response.bodyUsed, false);
      }
      const named = await send(from(READER_UA, WANTS_MARKDOWN, { host: "https://evil.example" }));
      assert.match(named.headers.get("content-type"), /^text\/html/);
      assert.doesNotMatch(await named.text(), /evil\.example/);
      assert.ok(calls.should.every((args) => args.length === 2));
    }
  });

  test("markdownByAccept: private Markdown under the site's own origin, and the exact origin Response for everyone else", async (t) => {
    const adapter = await loadStubbed(t);
    const { calls } = adapter;
    const rec = recordingUpstream();
    for (const observeAgents of [false, true]) {
      const events = [];
      const options = { paths: ENROLLED_PATHS, upstream: rec.upstream, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true, observeAgents, analytics: (event) => { events.push(event); } };
      for (const [name, send] of Object.entries(entryPoints(adapter, options))) {
        const request = wantsMarkdown({ host: "https://marque.someone.workers.dev" });
        const response = await send(request);
        assert.equal(rec.calls.at(-1), request, "the origin gets the original request");
        assert.equal(calls.optimize.at(-1)[0], request, "and so does core");
        assert.equal(calls.optimize.at(-1)[3].url, `${SITE_ORIGIN}/pricing`);
        assert.ok(isMarkdown(response), name);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(response.headers.get("vary").split(", ").sort(), ["Accept", "Accept-Encoding", "User-Agent"]);
        assert.doesNotMatch(await response.text(), /workers\.dev/);

        const optimized = calls.optimize.length;
        const untouched = [
          from(BROWSER_UA, { accept: "text/html,*/*;q=0.8" }), from(UNNAMED_UA, { accept: "text/html" }), from(UNNAMED_UA), from(null),
          ...Object.values(KEPT).map((ua) => from(ua, WANTS_MARKDOWN)),
          ...[{ cookie: "a=b" }, { authorization: "Bearer x" }, { range: "bytes=0-1" }, { rsc: "1" }].map((headers) => from(UNNAMED_UA, { ...WANTS_MARKDOWN, ...headers })),
          ...[{ path: "/pricing?a=1" }, { path: "/app" }, { method: "HEAD" }].map((spec) => wantsMarkdown(spec)),
        ];
        for (const kept of untouched) {
          const label = `${name} ${kept.method} ${kept.url} ${JSON.stringify([...kept.headers])}`;
          const plain = await snapshot(await fetchOrigin(kept.clone()));
          const served = await send(kept);
          assert.equal(served, rec.returned.at(-1), label);
          assert.equal(served.bodyUsed, false, label);
          assert.deepEqual(await snapshot(served), plain, label);
        }
        assert.equal(calls.optimize.length, optimized, "core is not asked to read any of them");
        if (!observeAgents) assert.deepEqual(events, []);
      }
    }
    const w = adapter.createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true });
    const noTransform = await w.fetch(wantsMarkdown(), { MARQUE_READER_NO_TRANSFORM: "true" });
    assert.equal(noTransform.headers.get("cache-control"), "private, no-store, no-transform");
  });

  test("observeAgents: one event per observed agent, and never a different response", async (t) => {
    const adapter = await loadStubbed(t);
    const rec = recordingUpstream();
    const events = [];
    const options = { paths: ENROLLED_PATHS, upstream: rec.upstream, observeAgents: true, analytics: (event) => { events.push(event); } };
    for (const [name, send] of Object.entries(entryPoints(adapter, options))) {
      for (const [ua, headers, count] of [...Object.values(KEPT).map((ua) => [ua, {}, 1]), [UNNAMED_UA, WANTS_MARKDOWN, 1], [UNNAMED_UA, {}, 0], [BROWSER_UA, {}, 0]]) {
        const response = await send(from(ua, headers));
        assert.equal(response, rec.returned.at(-1), `${name} ${ua}`);
        assert.equal(response.bodyUsed, false);
        assert.deepEqual(events.splice(0).map((event) => event.result), Array(count).fill("original"), `${name} ${ua}`);
      }
      for (const spec of [{ method: "HEAD" }, { path: "/app" }]) {
        assert.equal(await send(from(KEPT["Claude-Agent"], {}, spec)), rec.returned.at(-1));
        assert.deepEqual(events, []);
      }
      assert.equal(events.length, 0);
      await assertOptimized(await send(from(READER_UA)), "/pricing");
      assert.deepEqual(events.splice(0).map((event) => event.result), ["compact"]);
    }
    const down = new Error("origin down");
    const broken = adapter.createWorker({ ...options, upstream: async () => { throw down; } });
    await assert.rejects(broken.fetch(from(KEPT["Claude-Agent"]), {}), (error) => error === down);
    assert.deepEqual(events.map((event) => [event.result, event.reason]), [["error", "upstream_error"]]);

    // Without a destination there is nothing to observe for.
    adapter.collectors.length = 0;
    const silent = adapter.createWorker({ paths: ENROLLED_PATHS, upstream: rec.upstream, observeAgents: true });
    assert.equal(await silent.fetch(from(KEPT["Claude-Agent"]), { MARQUE_OBSERVE_AGENTS: "true" }), rec.returned.at(-1));
    assert.deepEqual(adapter.collectors, []);
  });

  test("observeAgents: a bypass carries core's reason, limited to the fixed list for a named reader", async (t) => {
    const adapter = await loadStubbed(t);
    const { calls, bypasses } = adapter;
    const events = [];
    const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true, analytics: (event) => { events.push(event); } };
    const cases = [
      [from(KEPT["Claude-Agent"]), [null, "interactive_agent"]], [from(KEPT.GPTBot), [null, "crawler_not_eligible"]],
      [wantsMarkdown().clone(), null], [from(UNNAMED_UA, { ...WANTS_MARKDOWN, "x-conflict": "1" }), [null, "ambiguous_agent"]],
      [from(UNNAMED_UA, { ...WANTS_MARKDOWN, cookie: "a=b" }), [null, "unsafe_request_header"]],
      [from(READER_UA, { cookie: "a=b" }), ["Claude-User", "unsafe_request_header"]], [from(READER_UA, { "x-conflict": "1" }), ["Claude-User", "request_bypass"]],
    ];
    for (const metrics of [false, true]) {
      for (const [name, send] of Object.entries(entryPoints(adapter, { ...options, metrics, observeAgents: true }))) {
        for (const [request, want] of cases) {
          await send(request.clone());
          const bypass = bypasses.splice(0);
          assert.deepEqual(bypass.map(([reader, meta]) => [reader, meta.reason]), want ? [want] : [], `${name} ${[...request.headers]}`);
          if (want) assert.equal("processingUs" in bypass[0][1], metrics);
          assert.equal(events.splice(0).length, 1);
        }
        assert.deepEqual(calls.inspect.at(-1)[2], { markdown: true, markdownByAccept: true });
      }
    }
    // Observation alone: core is told only about what is on.
    for (const [on, want] of [[{}, {}], [{ markdown: true, siteOrigin: SITE_ORIGIN }, { markdown: true }]]) {
      const send = adapter.createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, observeAgents: true, analytics() {}, ...on });
      await send(wantsMarkdown());
      assert.deepEqual(calls.inspect.at(-1)[2], want);
    }
    // Without observeAgents a named reader's bypass is recorded as it always was.
    calls.inspect.length = 0;
    await adapter.createHandleRequest({ ...options, observeAgents: false })(from(READER_UA, { cookie: "a=b" }));
    assert.deepEqual([events.map((event) => event.reason), calls.inspect], [["unsafe_request_header"], []]);
  });

  test("one Worker: overlapping requests with different env never share a switch or a collector", async (t) => {
    const { createWorker: create, collectors } = await loadStubbed(t);
    const points = [];
    const MARQUE_ANALYTICS = { writeDataPoint(point) { points.push(point); } };
    const upstream = async (request) => { await new Promise((r) => setImmediate(r)); return fetchOrigin(request); };
    const w = create({ paths: ENROLLED_PATHS, upstream, siteOrigin: SITE_ORIGIN });
    const jobs = Array.from({ length: 40 }, (_, i) => ({ observe: i % 2 === 1, serve: i % 4 > 1 }));
    const served = await Promise.all(jobs.map(async ({ observe, serve }) => isMarkdown(await w.fetch(wantsMarkdown(), {
      MARQUE_ANALYTICS, MARQUE_MARKDOWN: "true", MARQUE_OBSERVE_AGENTS: String(observe), MARQUE_MARKDOWN_BY_ACCEPT: String(serve),
    }))));
    assert.deepEqual(served, jobs.map(({ serve }) => serve));
    assert.deepEqual([points.length, points.filter(({ blobs }) => blobs[2] === "compact").length], [20, 10]);
    // A named reader is counted either way, by a collector built for its own setting.
    for (const value of ["false", "true", "false", "true"]) await w.fetch(from(READER_UA), { MARQUE_ANALYTICS, MARQUE_OBSERVE_AGENTS: value });
    assert.equal(points.length, 24);
    assert.deepEqual(collectors.map(({ options }) => options.observeAgents), [true, false], "one per setting, then reused");
  });

  test("by default nothing is verified: Cloudflare's flags name no agent, and headers are never evidence", async (t) => {
    const adapter = await loadStubbed(t);
    const reads = [];
    const cf = new Proxy({ botManagement: { verifiedBot: true, signedAgent: true, detectionIds: [1] }, verifiedBotCategory: "AI Assistant" }, {
      get(target, key) { reads.push(key); return target[key]; },
    });
    const request = from(KEPT["Claude-Agent"], { ...SPOOFED, ...WANTS_MARKDOWN }, { cf });
    assert.deepEqual(adapter.getCloudflareAgentEvidence(request), {});
    const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, observeAgents: true, markdownByAccept: true, analytics() {} };
    for (const getAgentEvidence of [undefined, null, true, { host: HOST }]) {
      for (const [name, send] of Object.entries(entryPoints(adapter, { ...options, getAgentEvidence }))) {
        await send(request);
        assert.deepEqual(adapter.calls.should.at(-1)[2], { markdown: true, markdownByAccept: true }, name);
        const [[observed, given], ...rest] = adapter.evidence.splice(0);
        assert.equal(observed, request, name);
        assert.deepEqual([given, rest], [{}, []], name);
      }
    }
    assert.deepEqual(reads, []);
  });

  test("getAgentEvidence gets the original request, cf included, and its answer reaches core and analytics", async (t) => {
    const adapter = await loadStubbed(t);
    const { calls } = adapter;
    const cf = { botManagement: { detectionIds: [7] } };
    const options = { paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, observeAgents: true, markdownByAccept: true };
    const network = { clientIp: "192.0.2.1", ipRanges: { "Claude-User": ["192.0.2.0/24"] } };
    for (const evidence of [network, { verifiedSignature: { family: "Claude-User" } }, { host: HOST }]) {
      const seen = [];
      const getAgentEvidence = (request) => { seen.push([request, request.cf]); return request.cf?.botManagement.detectionIds.includes(7) ? evidence : undefined; };
      const other = () => ({ host: { verified: true, family: "GPTBot" } }); // the option on the Worker comes first
      for (const placed of [{ getAgentEvidence, analytics() {} }, { getAgentEvidence, analytics: { onEvent() {}, getAgentEvidence: other } }]) {
        for (const [name, send] of Object.entries(entryPoints(adapter, { ...options, ...placed }))) {
          seen.length = calls.optimize.length = 0;
          const request = wantsMarkdown({ cf, host: "https://marque.someone.workers.dev" });
          const response = await send(request);
          assert.equal(seen.length, 1, "asked once for both");
          assert.ok(seen[0][0] === request && seen[0][1] === cf, name);
          // An address can only confirm a name, so core gets it for the event's label and not while serving.
          const serving = evidence === network ? {} : evidence;
          assert.deepEqual(calls.should.at(-1)[2], { markdown: true, markdownByAccept: true, ...serving }, name);
          const [[observed, given], ...rest] = adapter.evidence.splice(0);
          assert.equal(observed, request, name);
          assert.deepEqual([given, rest], [evidence, []], name);
          assert.equal(isMarkdown(response), !evidence.host, "the stand-in core keeps the page for a verified interactive agent");
          if (evidence.host) continue;
          const [coreRequest, , , { onDecision, ...passed }] = calls.optimize[0];
          assert.equal(coreRequest, request, "core reads the request that came in, never a copy");
          assert.deepEqual(passed, { markdown: true, markdownByAccept: true, url: `${SITE_ORIGIN}/pricing`, ...serving }, name);
        }
      }
    }
  });

  test("analytics.getAgentEvidence labels events and never changes what is served", async (t) => {
    const adapter = await loadStubbed(t);
    const { calls, evidence } = adapter;
    const rec = recordingUpstream();
    const base = { paths: ENROLLED_PATHS, upstream: rec.upstream, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true };
    const requests = () => [
      wantsMarkdown(), from(READER_UA, WANTS_MARKDOWN), from(READER_UA), from(KEPT["Claude-Agent"], WANTS_MARKDOWN), from(BROWSER_UA), from(UNNAMED_UA, { ...WANTS_MARKDOWN, cookie: "a=b" }),
    ];
    // What a Worker does with one request: the response, whether it is the origin's own, and what core was told.
    const outcome = async (send, request) => {
      calls.should.length = calls.optimize.length = 0;
      const response = await send(request);
      const passed = (options) => options && Object.keys(options).filter((key) => key !== "onDecision").map((key) => [key, options[key]]);
      return {
        untouched: response === rec.returned.at(-1), ...await snapshot(response),
        should: calls.should.map((args) => passed(args[2])), optimize: calls.optimize.map((args) => passed(args[3])),
      };
    };
    for (const [answer, given] of [[() => ({ host: HOST }), { host: HOST }], [() => { throw new Error("boom"); }, {}], [async () => ({ host: HOST }), {}]]) {
      for (const observeAgents of [false, true]) {
        let asked = 0;
        const getAgentEvidence = (request) => { asked += 1; return answer(request); };
        const without = entryPoints(adapter, base);
        const observed = entryPoints(adapter, { ...base, observeAgents, analytics: { onEvent() {}, getAgentEvidence } });
        for (const name of Object.keys(without)) {
          for (const [i, request] of requests().entries()) {
            const label = `${name} ${observeAgents} ${answer} #${i}`;
            const want = await outcome(without[name], request.clone());
            asked = evidence.length = 0;
            assert.deepEqual(await outcome(observed[name], request), want, label);
            assert.deepEqual(evidence.map(([, seen]) => seen), observeAgents ? [given] : [], label);
            assert.equal(asked, observeAgents ? 1 : 0, label);
          }
        }
        assert.ok(isMarkdown(await observed.createWorker(wantsMarkdown())), "not vacuous: the same evidence on the Worker keeps the page");
        const onWorker = adapter.createHandleRequest({ ...base, getAgentEvidence });
        assert.equal(await onWorker(wantsMarkdown()), rec.returned.at(-1));
      }
    }
  });

  test("getAgentEvidence can set no option but evidence, and when it fails only named readers are served", async (t) => {
    const settle = trackRejections(t);
    const adapter = await loadStubbed(t);
    const { calls, evidence } = adapter;
    const boom = () => { throw new Error("boom"); };
    const rec = recordingUpstream();
    const run = async (getAgentEvidence, check) => {
      const options = { paths: ENROLLED_PATHS, upstream: rec.upstream, markdown: true, siteOrigin: SITE_ORIGIN, observeAgents: true, markdownByAccept: true, analytics() {}, getAgentEvidence };
      for (const [name, send] of Object.entries(entryPoints(adapter, options))) await check(send, `${name} ${getAgentEvidence}`);
    };
    for (const [getAgentEvidence, want] of [
      [() => null, {}], [() => undefined, {}], [() => true, {}], [() => "Claude-User", {}], [() => ({ verified: true }), {}],
      [() => ({ host: HOST, markdown: false, markdownByAccept: false, maxBytes: 1, url: "https://evil.example", onDecision: boom, verified: true }), { host: HOST }],
    ]) {
      await run(getAgentEvidence, async (send, label) => {
        assert.equal(isMarkdown(await send(wantsMarkdown())), !want.host, label);
        assert.deepEqual(calls.should.at(-1)[2], { markdown: true, markdownByAccept: true, ...want }, label);
        assert.deepEqual(evidence.splice(0).map(([, given]) => given), [want], label);
      });
    }
    for (const failing of [boom, async () => ({ host: HOST }), async () => boom(), () => ({ get host() { return boom(); } }), () => new Proxy({}, { get: boom })]) {
      await run(failing, async (send, label) => {
        const response = await send(wantsMarkdown());
        assert.equal(response, rec.returned.at(-1), label);
        assert.equal(response.bodyUsed, false, label);
        assert.equal(calls.should.at(-1).length, 2, label);
        assert.deepEqual(evidence.splice(0).map(([, given]) => given), [{}], label);
        assert.ok(isMarkdown(await send(from(READER_UA, WANTS_MARKDOWN))), label);
        evidence.length = 0;
      });
    }
    await settle();
  });

  test("getAgentEvidence can turn down a named reader even without markdownByAccept, and only ever turn it down", async () => {
    const claim = (family) => ({ host: { verified: true, family } });
    const verified = (family) => ({ verified: true, family });
    // [evidence, whether the page must stay the origin's]
    const cases = [
      [claim("GPTBot"), true], [claim("ChatGPT-Agent"), true], [claim("Googlebot"), true], [{ host: { verified: false, family: "Claude-User" } }, true],
      [{ verifiedSignature: verified("GPTBot") }, true], [{ verifySignature: () => verified("ChatGPT-Agent") }, true],
      [claim("Claude-User"), false], [{}, false], [undefined, false], [{ clientIp: "192.0.2.1", ipRanges: {} }, false],
    ];
    for (const [evidence, isKept] of cases) {
      for (const on of [{}, { markdown: true, siteOrigin: SITE_ORIGIN }]) {
        for (const observeAgents of [undefined, false, true]) { // undefined: no analytics at all
          const events = [];
          const rec = recordingUpstream();
          const options = {
            paths: ENROLLED_PATHS, upstream: rec.upstream, markdownByAccept: false, getAgentEvidence: () => evidence, ...on,
            ...(observeAgents === undefined ? {} : { observeAgents, analytics: (event) => { events.push(event); } }),
          };
          for (const [name, send] of Object.entries(entryPoints({ createWorker, createHandleRequest }, options))) {
            for (const headers of [{}, WANTS_MARKDOWN]) {
              const label = JSON.stringify({ name, evidence, on, observeAgents, headers });
              const response = await send(from("Claude-User/1.0", headers));
              assert.equal(response === rec.returned.at(-1), isKept, label);
              if (isKept) {
                assert.equal(response.bodyUsed, false, label);
                assert.deepEqual(await snapshot(response), await snapshot(await fetchOrigin(from("Claude-User/1.0", headers))), label);
              } else {
                assert.equal(isMarkdown(response), Boolean(on.markdown) && headers === WANTS_MARKDOWN, label);
              }
              const want = isKept ? ["Claude-User", "original", "request_bypass"] : ["Claude-User", "compact", "optimized"];
              assert.deepEqual(events.splice(0).map((event) => [event.reader, event.result, event.reason]), observeAgents === undefined ? [] : [want], label);
            }
            // No evidence lets a client in that core would not serve anyway.
            assert.equal(await send(from(UNNAMED_UA, WANTS_MARKDOWN)), rec.returned.at(-1), name);
            assert.equal(await send(from(BROWSER_UA)), rec.returned.at(-1), name);
            events.length = 0;
          }
        }
      }
    }
  });

  test("verifySignature checks the request that came in, once, while Markdown names the site's own origin", async () => {
    const HOST_NAME = "marque.someone.workers.dev";
    const signedFetcher = from("FirecrawlAgent/1.0", {
      ...WANTS_MARKDOWN, "signature-agent": '"https://api.firecrawl.dev"', "signature-input": "sig1=()", signature: "sig1=:AA==:",
    }, { host: `https://${HOST_NAME}` });
    for (const [request, family] of [[signedFetcher, "FirecrawlAgent"], [from("Claude-User/1.0", WANTS_MARKDOWN, { host: `https://${HOST_NAME}` }), "Claude-User"]]) {
      for (const observeAgents of [true, false]) {
        const events = [];
        let source;
        const received = [];
        const getAgentEvidence = () => {
          source = {
            verifySignature(...args) {
              received.push([this === source, ...args]);
              return new URL(args[0].url).host === HOST_NAME ? { verified: true, family } : { verified: false };
            },
          };
          return source;
        };
        const options = {
          paths: ENROLLED_PATHS, upstream: fetchOrigin, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true, observeAgents, getAgentEvidence,
          analytics: (event) => { events.push(event); },
        };
        for (const [name, send] of Object.entries(entryPoints({ createWorker, createHandleRequest }, options))) {
          const label = `${name} ${family} ${observeAgents}`;
          const sent = request.clone();
          received.length = 0;
          const response = await send(sent);
          assert.ok(isMarkdown(response), label);
          const body = await response.text();
          assert.ok(body.includes(`${SITE_ORIGIN}/`), label);
          assert.doesNotMatch(body, /workers\.dev/, label);
          assert.equal(received.length, 1, label);
          assert.ok(received[0].length === 2 && received[0][0] && received[0][1] === sent, `${label}: called as a method, on the original request`);
          const seen = events.splice(0);
          assert.equal(seen.length, observeAgents || family === "Claude-User" ? 1 : 0, label);
          if (observeAgents) assert.deepEqual([seen[0].agent.family, seen[0].agent.verification], [family, "verified"], label);
        }
      }
    }
  });

  test("verifySignature: a refused request is checked once too, and a check that throws or is asynchronous proves nothing", async (t) => {
    const settle = trackRejections(t);
    const events = [];
    const rec = recordingUpstream();
    let checks = 0;
    let check;
    const getAgentEvidence = () => ({ verifySignature: () => { checks += 1; return check(); } });
    const options = {
      paths: ENROLLED_PATHS, upstream: rec.upstream, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true, observeAgents: true, getAgentEvidence,
      analytics: (event) => { events.push(event); },
    };
    const boom = () => { throw new Error("boom"); };
    for (const [answer, want] of [
      [() => ({ verified: true, family: "ChatGPT-Agent" }), ["original", "request_bypass", null]],
      // An unsigned request has no signature to disprove, so core ignores that answer too.
      ...[() => ({ verified: false }), boom, async () => boom(), async () => ({ verified: false }), () => ({ then: boom }), () => ({ get then() { return boom(); } }), () => null]
        .map((failing) => [failing, ["compact", "optimized", "Claude-User", "claimed"]]),
    ]) {
      check = answer;
      for (const [name, send] of Object.entries(entryPoints({ createWorker, createHandleRequest }, options))) {
        checks = 0;
        const response = await send(from("Claude-User/1.0", WANTS_MARKDOWN));
        const label = `${name} ${answer}`;
        assert.equal(checks, 1, label);
        assert.equal(response === rec.returned.at(-1), want[0] === "original", label);
        const [{ result, reason, agent }] = events.splice(0);
        assert.deepEqual([result, reason, agent.family, agent.verification].slice(0, want.length), want, label);
        // It is lazy: a browser's page never needs it.
        await send(from(BROWSER_UA, { accept: "text/html" }));
        assert.ok(checks <= 2, label);
        events.length = 0;
      }
    }
    await settle();
  });

  test("this checkout's core and analytics: all on, pages for browsers, interactive agents and crawlers stay the exact origin Response", async () => {
    const rec = recordingUpstream();
    const events = [];
    const options = { paths: ENROLLED_PATHS, upstream: rec.upstream, markdown: true, siteOrigin: SITE_ORIGIN, observeAgents: true, markdownByAccept: true, analytics: (event) => { events.push(event); } };
    for (const [name, send] of Object.entries(entryPoints({ createWorker, createHandleRequest }, options))) {
      const clients = [[BROWSER_UA, { accept: "text/html,*/*;q=0.8" }], [UNNAMED_UA, { accept: "text/html" }], ...Object.values(KEPT).map((ua) => [ua, WANTS_MARKDOWN])];
      for (const [ua, headers] of clients) {
        const response = await send(from(ua, { ...headers, ...SPOOFED }));
        assert.equal(response, rec.returned.at(-1), `${name} ${ua}`);
        assert.equal(response.bodyUsed, false, `${name} ${ua}`);
        const seen = events.splice(0);
        assert.ok(seen.length <= 1 && seen.every((event) => event.result === "original"), `${name} ${ua}`);
      }
      assert.ok(isMarkdown(await send(from(READER_UA, WANTS_MARKDOWN))), name);
      assert.deepEqual(events.splice(0).map((event) => [event.reader, event.result]), [["Claude-User", "compact"]]);
    }
  });

  test("this checkout's core: an unnamed client that prefers Markdown gets Markdown or the original, never compact HTML", async () => {
    const options = { paths: ENROLLED_PATHS, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true };
    const markdown = await createHandleRequest({ ...options, upstream: fetchOrigin })(wantsMarkdown({ host: "https://evil.example" }));
    assert.ok(isMarkdown(markdown));
    assert.equal(markdown.headers.get("cache-control"), "private, no-store");
    assert.doesNotMatch(await markdown.text(), /evil\.example/);
    // Core will not guess whether this is cents or a footnote, so there is no Markdown for it.
    const unconvertible = recordingUpstream(async (request) => {
      const response = await fetchOrigin(request);
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response((await response.text()).replace("$19/seat/mo", "$19<sup>99</sup>"), { headers });
    });
    assert.equal(await createHandleRequest({ ...options, upstream: unconvertible.upstream })(wantsMarkdown()), unconvertible.returned[0]);
  });

  test("this checkout's core and analytics: exact events, both schemas in JSON lines and callbacks, only marque.response.v1 in Analytics Engine", async (t) => {
    const lines = [];
    t.mock.method(console, "log", (line) => { lines.push(line); });
    const RESPONSE = "marque.response.v1";
    const OBSERVATION = "marque.agent_observation.v1";
    const agent = (family, kind, verification, prefersMarkdown) => ({ schema: "marque.agent.v1", family, kind, verification, prefersMarkdown });
    const reader = (prefersMarkdown) => agent("Claude-User", "reader", "claimed", prefersMarkdown);
    const interactive = agent("Claude-Agent", "browser", "claimed", true);
    const crawler = agent("GPTBot", "training", "claimed", true);
    const unnamed = agent(null, "unknown", "unknown", true);
    const CONFLICT = { host: { verified: true, family: "Claude-Agent" } };
    const cf = { botManagement: { verifiedBot: true, signedAgent: true }, verifiedBotCategory: "AI Assistant" };

    // [client, headers, markdownByAccept, wanted event or null, { page nobody can convert, evidence }]
    const cases = [
      [READER_UA, WANTS_MARKDOWN, true, [RESPONSE, "compact", "optimized", "markdown", reader(true)]],
      [READER_UA, WANTS_MARKDOWN, false, [RESPONSE, "compact", "optimized", "markdown", reader(true)]],
      [READER_UA, {}, true, [RESPONSE, "compact", "optimized", "html", reader(false)]],
      [READER_UA, { cookie: "secret=1" }, true, [RESPONSE, "original", "unsafe_request_header", null, reader(false)]],
      // The platform says it is another agent than the one it names, so it is neither.
      [READER_UA, WANTS_MARKDOWN, true, [RESPONSE, "original", "request_bypass", null, unnamed], { evidence: CONFLICT }],
      [READER_UA, WANTS_MARKDOWN, false, [RESPONSE, "original", "request_bypass", null, unnamed], { evidence: CONFLICT }],
      [KEPT["Claude-Agent"], WANTS_MARKDOWN, true, [OBSERVATION, "original", "interactive_agent", null, interactive]],
      [KEPT["Claude-Agent"], WANTS_MARKDOWN, true, [OBSERVATION, "original", "interactive_agent", null, { ...interactive, verification: "verified" }], { evidence: CONFLICT }],
      [KEPT["Claude-Agent"], WANTS_MARKDOWN, false, [OBSERVATION, "original", "not_optimized", null, interactive]],
      [KEPT.GPTBot, WANTS_MARKDOWN, true, [OBSERVATION, "original", "crawler_not_eligible", null, crawler]],
      [KEPT.GPTBot, WANTS_MARKDOWN, false, [OBSERVATION, "original", "not_optimized", null, crawler]],
      [UNNAMED_UA, WANTS_MARKDOWN, true, [OBSERVATION, "compact", "optimized", "markdown", unnamed]],
      [UNNAMED_UA, WANTS_MARKDOWN, false, [OBSERVATION, "original", "not_optimized", null, unnamed]],
      [UNNAMED_UA, WANTS_MARKDOWN, true, [OBSERVATION, "original", "markdown_unavailable", null, unnamed], { unconvertible: true }],
      [BROWSER_UA, { accept: "text/html" }, true, null],
      [BROWSER_UA, { accept: "text/html" }, false, null],
    ];
    const unconvertibleOrigin = async (request) => {
      const response = await fetchOrigin(request);
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response((await response.text()).replace("$19/seat/mo", "$19<sup>99</sup>"), { headers });
    };
    for (const [i, [ua, headers, markdownByAccept, want, { unconvertible = false, evidence } = {}]] of cases.entries()) {
      for (const observeAgents of [true, false]) {
        const label = `case ${i}, observeAgents ${observeAgents}`;
        const rec = recordingUpstream(unconvertible ? unconvertibleOrigin : fetchOrigin);
        const events = [];
        const points = [];
        lines.length = 0;
        const w = createWorker({
          paths: ENROLLED_PATHS, upstream: rec.upstream, markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept, observeAgents,
          analytics: (event) => { events.push(event); }, ...(evidence ? { getAgentEvidence: () => evidence } : {}),
        });
        const response = await w.fetch(from(ua, headers, { cf }), { MARQUE_ANALYTICS: { writeDataPoint(point) { points.push(point); } }, MARQUE_ANALYTICS_JSON: "true" }, {});
        const isReader = ua === READER_UA;
        assert.equal(response === rec.returned[0], want?.[1] !== "compact", label);

        // With observation off only named readers are counted, and no event has an agent.
        assert.equal(events.length, want && (observeAgents || isReader) ? 1 : 0, label);
        assert.deepEqual(lines.map((line) => JSON.parse(line)), events, label);
        assert.deepEqual(points.map(({ blobs }) => blobs[6]), events.length === 1 && isReader ? [RESPONSE] : [], label);
        for (const event of events) {
          assert.equal(analytics.validateAnalyticsEvent(event).ok, true, label);
          assert.doesNotMatch(JSON.stringify(event), /secret|some-fetcher|Mozilla|AI Assistant|kestrel/, label);
          if (!observeAgents) {
            assert.deepEqual([event.schema, event.result, "agent" in event], [RESPONSE, want[1], false], label);
            continue;
          }
          assert.deepEqual([event.schema, event.result, event.reason, event.format, event.agent], want, label);
          assert.equal("metrics" in event, false, `${label}: the format alone adds no metrics`);
          assert.equal("reader" in event, isReader, label);
        }
      }
    }
  });

  test("this checkout's core and analytics: a reader event keeps its metrics next to agent and format", async () => {
    const METRICS = ["schema", "format", "processingUs", "region", "compression", "compressedBytesBefore", "compressedBytesAfter"];
    for (const observeAgents of [true, false]) {
      for (const metrics of [true, false]) {
        for (const markdown of [true, false]) {
          for (const [headers, served, result] of [[WANTS_MARKDOWN, markdown ? "markdown" : "html", "compact"], [{ accept: "text/html" }, "html", "compact"], [{ cookie: "a=b" }, null, "original"]]) {
            const events = [];
            const options = {
              paths: ENROLLED_PATHS, upstream: fetchOrigin, observeAgents, metrics, analytics: (event) => { events.push(event); }, ...(markdown ? { markdown, siteOrigin: SITE_ORIGIN } : {}),
            };
            for (const [name, send] of Object.entries(entryPoints({ createWorker, createHandleRequest }, options))) {
              const label = JSON.stringify({ name, observeAgents, metrics, markdown, served });
              const response = await send(from(READER_UA, headers));
              assert.equal(isMarkdown(response), served === "markdown", label);
              const [event, ...rest] = events.splice(0);
              assert.deepEqual([event.schema, event.reader, event.result, rest], ["marque.response.v1", "Claude-User", result, []], label);
              assert.deepEqual(analytics.validateEvent(event), { ok: true }, label);
              assert.deepEqual(["agent" in event, "format" in event], [observeAgents, observeAgents], label);
              if (observeAgents) assert.deepEqual([event.agent.family, event.format], ["Claude-User", served], label);
              // Without observeAgents, Markdown alone still adds metrics for the format of a page core read, as it always has.
              const hasMetrics = metrics || (markdown && !observeAgents && result === "compact");
              assert.equal("metrics" in event, hasMetrics, label);
              if (!hasMetrics) continue;
              assert.deepEqual(Object.keys(event.metrics), METRICS, label);
              assert.equal(event.metrics.format, served, label);
              const isTimed = metrics && result === "compact";
              assert.ok(isTimed ? Number.isSafeInteger(event.metrics.processingUs) && event.metrics.processingUs > 0 : event.metrics.processingUs === null, label);
            }
          }
        }
      }
    }
  });

  // The real core and analytics, except that every collector built is counted.
  const COUNTED = `
    import * as real from "./real-index.mjs";
    export * from "./real-index.mjs";
    export const collectors = [];
    export const tracked = []; // for each request a collector was asked about, whether it was tracked
    export function createAnalyticsCollector(options) {
      collectors.push(options.observeAgents);
      const collector = real.createAnalyticsCollector(options);
      return { ...collector, startRequest(...args) {
        const tracker = collector.startRequest(...args);
        tracked.push(tracker !== null);
        return tracker;
      } };
    }`;
  describe("MARQUE_AGENT_ANALYTICS", () => {
    const load = (t) => loadStubbed(t, [["analytics", COUNTED]]);
    class Dataset {
      points = [];
      writeDataPoint(point) {
        assert.ok(this instanceof Dataset, "called with the binding as receiver");
        this.points.push(point);
      }
      take() { return this.points.splice(0); }
    }
    const OBSERVE = Object.freeze({ MARQUE_OBSERVE_AGENTS: "true" });
    const VISITS = [
      [READER_UA], [READER_UA, WANTS_MARKDOWN], [USER_AGENTS.readers["ChatGPT-User"]], [USER_AGENTS.readers["Perplexity-User"], { cookie: "a=b" }],
      ...Object.values(KEPT).map((ua) => [ua, WANTS_MARKDOWN]), [UNNAMED_UA, WANTS_MARKDOWN], [BROWSER_UA, { accept: "text/html" }],
    ];
    const READERS = 4;
    const AGENTS = 5;
    const visitAll = async (send, env) => { for (const [ua, headers] of VISITS) await send(from(ua, headers), env); };
    const captureLines = (t) => {
      const lines = [];
      t.mock.method(console, "log", (line) => { lines.push(line); });
      return () => lines.splice(0).map((line) => JSON.parse(line));
    };
    const workerFor = ({ createWorker: create }, options = {}) => {
      const w = create({ paths: ENROLLED_PATHS, upstream: fetchOrigin, ...options });
      return (request, env = {}, ctx = {}) => w.fetch(request, env, ctx);
    };

    test("each event is stored once, in the dataset for its kind, and JSON lines carry both", async (t) => {
      const adapter = await load(t);
      const { toAnalyticsEngineDataPoint: readerPoint, toAgentObservationAnalyticsEngineDataPoint: agentPoint } = adapter.api;
      const takeLines = captureLines(t);
      const send = workerFor(adapter, { markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true });
      for (const [readers, agents, json] of [[1, 1, 1], [1, 1, 0], [0, 1, 0], [0, 1, 1], [1, 0, 1], [1, 0, 0]]) {
        const events = [];
        const observed = workerFor(adapter, { markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true, analytics: { onEvent: (event) => { events.push(event); }, now: () => "2026-12-23T00:00:00Z" } });
        const [a, b] = [new Dataset(), new Dataset()];
        const env = { ...OBSERVE, ...(readers ? { MARQUE_ANALYTICS: a } : {}), ...(agents ? { MARQUE_AGENT_ANALYTICS: b } : {}), ...(json ? { MARQUE_ANALYTICS_JSON: "true" } : {}) };
        const label = JSON.stringify({ readers, agents, json });
        await visitAll(observed, env);
        const byReaders = events.filter((event) => event.schema === "marque.response.v1");
        const byAgents = events.filter((event) => event.schema === "marque.agent_observation.v1");
        assert.deepEqual([byReaders.length, byAgents.length, events.length], [READERS, AGENTS, READERS + AGENTS], label);
        assert.deepEqual(a.take(), readers ? byReaders.map(readerPoint) : [], label);
        assert.deepEqual(b.take(), agents ? byAgents.map(agentPoint) : [], label);
        assert.ok(byAgents.every((event) => agentPoint(event) !== null && readerPoint(event) === null));
        assert.ok(byReaders.every((event) => agentPoint(event) === null && readerPoint(event) !== null));
        assert.deepEqual(takeLines(), json ? events : [], label);
        // The bindings are enough by themselves, without analytics in code.
        await visitAll(send, env);
        assert.deepEqual([a.take().length, b.take().length, takeLines().length], [readers * READERS, agents * AGENTS, json * (READERS + AGENTS)], label);
      }
    });

    test("one binding alone tracks only the requests it can store", async (t) => {
      const adapter = await load(t);
      const { tracked } = adapter.api;
      const trackedBy = async (send, env) => {
        tracked.length = 0;
        await visitAll(send, { ...OBSERVE, ...env });
        return tracked.filter(Boolean).length;
      };
      const [a, b] = [new Dataset(), new Dataset()];
      const inEnv = workerFor(adapter);
      assert.equal(await trackedBy(inEnv, { MARQUE_ANALYTICS: a }), READERS);
      assert.equal(await trackedBy(inEnv, { MARQUE_AGENT_ANALYTICS: b }), AGENTS);
      assert.equal(await trackedBy(inEnv, { MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: b }), READERS + AGENTS);
      assert.equal(await trackedBy(inEnv, { MARQUE_AGENT_ANALYTICS: b, MARQUE_ANALYTICS_JSON: "true" }), READERS + AGENTS);
      assert.deepEqual([a.take().length, b.take().length], [2 * READERS, 3 * AGENTS]);
      // One in code and another in env are both written.
      const [codeA, codeB] = [new Dataset(), new Dataset()];
      const both = workerFor(adapter, { analytics: { analyticsEngine: codeA, agentAnalyticsEngine: codeB } });
      await visitAll(both, { ...OBSERVE, MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: b });
      assert.deepEqual([codeA, a, codeB, b].map((dataset) => dataset.take().length), [READERS, READERS, AGENTS, AGENTS]);
      // A malformed one in code does not hide the one in env.
      const malformed = workerFor(adapter, { analytics: { analyticsEngine: {}, agentAnalyticsEngine: "x" } });
      await visitAll(malformed, { ...OBSERVE, MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: b });
      assert.deepEqual([a.take().length, b.take().length], [READERS, AGENTS]);
    });

    test("without observeAgents it gets nothing, builds no collector, and the readers' rows stay the same", async (t) => {
      const adapter = await load(t);
      const plain = workerFor(adapter);
      const rows = async (env) => {
        const a = new Dataset();
        await visitAll(plain, { ...env, MARQUE_ANALYTICS: a });
        return a.take();
      };
      const want = await rows({});
      assert.equal(want.length, READERS);
      for (const MARQUE_OBSERVE_AGENTS of [undefined, "false", "TRUE", "1"]) {
        const b = new Dataset();
        assert.deepEqual(await rows({ MARQUE_OBSERVE_AGENTS, MARQUE_AGENT_ANALYTICS: b }), want);
        const built = adapter.collectors.length;
        await visitAll(plain, { MARQUE_OBSERVE_AGENTS, MARQUE_AGENT_ANALYTICS: b });
        assert.deepEqual([b.points, adapter.collectors.length], [[], built], "with nothing to store, no collector is built");
      }
      assert.deepEqual(await rows({ ...OBSERVE, MARQUE_AGENT_ANALYTICS: new Dataset() }), want, "nor does observing change them");
    });

    test("a malformed binding is ignored, and the other destinations still work", async (t) => {
      const adapter = await load(t);
      const send = workerFor(adapter);
      for (const MARQUE_AGENT_ANALYTICS of [null, undefined, {}, { writeDataPoint: 1 }, "marque_agent_analytics", 1, true, []]) {
        const a = new Dataset();
        await visitAll(send, { ...OBSERVE, MARQUE_AGENT_ANALYTICS });
        await visitAll(send, { ...OBSERVE, MARQUE_AGENT_ANALYTICS, MARQUE_ANALYTICS: a });
        assert.equal(a.points.length, READERS);
      }
    });

    test("analytics.agentAnalyticsEngine works in code, and a binding set in both places gets each event once", async (t) => {
      const adapter = await load(t);
      const inCode = new Dataset();
      const options = { observeAgents: true, analytics: { agentAnalyticsEngine: inCode } };
      const send = workerFor(adapter, options);
      await visitAll(adapter.createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, ...options }));
      assert.equal(inCode.take().length, AGENTS);
      await visitAll(send);
      assert.equal(inCode.take().length, AGENTS);
      await visitAll(send, { MARQUE_AGENT_ANALYTICS: inCode });
      assert.equal(inCode.take().length, AGENTS, "once, not twice");
      const other = new Dataset();
      await visitAll(send, { MARQUE_AGENT_ANALYTICS: other });
      assert.deepEqual([inCode.take().length, other.take().length], [AGENTS, AGENTS]);
      await visitAll(send, { MARQUE_OBSERVE_AGENTS: "false", MARQUE_AGENT_ANALYTICS: other });
      assert.deepEqual([inCode.points, other.points], [[], []]);
    });

    test('MARQUE_ANALYTICS_ENABLED="false" pauses both bindings and JSON, and nothing set in code', async (t) => {
      const adapter = await load(t);
      const takeLines = captureLines(t);
      const inCode = new Dataset();
      const sends = [workerFor(adapter), workerFor(adapter, { analytics: { agentAnalyticsEngine: inCode } })];
      for (const [value, on] of [["false", 0], ["true", 1], ["FALSE", 1], [undefined, 1]]) {
        for (const [i, send] of sends.entries()) {
          const [a, b] = [new Dataset(), new Dataset()];
          await visitAll(send, { ...OBSERVE, MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: b, MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_ENABLED: value });
          assert.deepEqual([a.points.length, b.points.length, takeLines().length], [on * READERS, on * AGENTS, on * (READERS + AGENTS)], String(value));
          assert.equal(inCode.take().length, i * AGENTS, "set in code: stays on");
        }
      }
    });

    test("overlapping requests with different bindings never cross, whichever of the two differs", async (t) => {
      const adapter = await load(t);
      const upstream = async (request) => { await new Promise((r) => setImmediate(r)); return fetchOrigin(request); };
      const send = workerFor(adapter, { upstream });
      const readers = [null, new Dataset(), new Dataset()];
      const agents = [null, new Dataset(), new Dataset()];
      const combos = readers.flatMap((a, i) => agents.map((b, j) => ({ a, b, page: `r${i}-a${j}` })));
      // Each combination names the page after itself, so a stray row shows where it came from.
      const jobs = Array.from({ length: 4 }, () => combos).flat().flatMap(({ a, b, page }) => VISITS.map(([ua, headers]) => [from(ua, headers), {
        ...OBSERVE, MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: b, MARQUE_ANALYTICS_PAGE_ALIASES: JSON.stringify({ "/pricing": page }),
      }]));
      await Promise.all(jobs.map(([request, env]) => send(request, env)));
      const pagesIn = (dataset) => dataset.take().map(({ blobs }) => blobs.find((blob) => /^r\d-a\d$/.test(blob))).sort();
      const want = (key, dataset, count) => combos.filter((combo) => combo[key] === dataset).flatMap(({ page }) => Array(4 * count).fill(page)).sort();
      for (const a of readers.slice(1)) assert.deepEqual(pagesIn(a), want("a", a, READERS));
      for (const b of agents.slice(1)) assert.deepEqual(pagesIn(b), want("b", b, AGENTS));
      assert.equal(adapter.collectors.length, combos.length - 1, "one collector per combination, and none without a destination");
    });

    test("one with the same settings but another agent binding is never reused, and stable ones are, up to the limit", async (t) => {
      const adapter = await load(t);
      const send = workerFor(adapter);
      const [b1, b2] = [new Dataset(), new Dataset()];
      for (let i = 0; i < 10; i++) await send(from(KEPT.GPTBot), { ...OBSERVE, MARQUE_AGENT_ANALYTICS: i % 2 ? b1 : b2 });
      assert.deepEqual([b1.points.length, b2.points.length], [5, 5]);
      assert.equal(adapter.collectors.length, 2);
      const visit = (n) => send(from(KEPT.GPTBot), { ...OBSERVE, MARQUE_AGENT_ANALYTICS: b1, MARQUE_ANALYTICS_PAGE_ALIASES: `{"/pricing":"p${n}"}` });
      for (let n = 0; n < 20; n++) await visit(n);
      assert.equal(adapter.collectors.length, 22);
      for (let n = 4; n < 20; n++) await visit(n); // the newest 16 are kept
      assert.equal(adapter.collectors.length, 22);
      await visit(3);
      assert.equal(adapter.collectors.length, 23);
    });

    test("neither binding is kept alive by the Worker, even while the other one is in use", async (t) => {
      const adapter = await load(t);
      const send = workerFor(adapter);
      setFlagsFromString("--expose-gc");
      const gc = runInNewContext("gc");
      const [a, b] = [new Dataset(), new Dataset()];
      const visitOnce = async (bindings) => {
        const refs = Object.values(bindings).filter((dataset) => dataset !== a && dataset !== b).map((dataset) => new WeakRef(dataset));
        await visitAll(send, { ...OBSERVE, ...bindings });
        return refs;
      };
      const refs = [
        ...await visitOnce({ MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: new Dataset() }), ...await visitOnce({ MARQUE_ANALYTICS: new Dataset(), MARQUE_AGENT_ANALYTICS: b }),
        ...await visitOnce({ MARQUE_AGENT_ANALYTICS: new Dataset() }), ...await visitOnce({ MARQUE_ANALYTICS: new Dataset(), MARQUE_AGENT_ANALYTICS: new Dataset() }),
      ];
      assert.equal(refs.length, 5);
      for (let i = 0; i < 20 && refs.some((ref) => ref.deref()); i++) {
        await new Promise((r) => setImmediate(r));
        gc();
      }
      assert.deepEqual(refs.map((ref) => ref.deref()), Array(5).fill(undefined));
      await visitAll(send, { ...OBSERVE, MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: b });
      assert.equal(b.points.length, 2 * AGENTS, "the ones still in use keep working");
    });

    test("a failing dataset never changes a response, and the other one still gets its rows", async (t) => {
      const settle = trackRejections(t);
      const adapter = await load(t);
      const options = { markdown: true, siteOrigin: SITE_ORIGIN, markdownByAccept: true };
      const plain = workerFor(adapter, options);
      const send = workerFor(adapter, options);
      for (const writeDataPoint of [() => { throw new Error("quota"); }, async () => { throw new Error("quota"); }, () => new Promise(() => {})]) {
        const a = new Dataset();
        for (const [ua, headers] of VISITS) {
          const want = await snapshot(await plain(from(ua, headers)));
          for (const ctx of [{}, { waitUntil() { throw new Error("ctx"); } }]) {
            assert.deepEqual(await snapshot(await send(from(ua, headers), { ...OBSERVE, MARQUE_ANALYTICS: a, MARQUE_AGENT_ANALYTICS: { writeDataPoint } }, ctx)), want, ua);
          }
        }
        assert.equal(a.points.length, 2 * READERS);
      }
      await settle();
    });
  });

  test("wrangler.toml and the README give MARQUE_AGENT_ANALYTICS its own dataset, commented out", () => {
    const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
    const readme = readFileSync(join(here, "README.md"), "utf8");
    const datasets = [...toml.matchAll(/^# \[\[([\w.]*)analytics_engine_datasets\]\]\n# binding = "(\w+)"\n# dataset = "(\w+)"$/gm)].map((m) => m.slice(1));
    assert.deepEqual(datasets, [
      ["", "MARQUE_ANALYTICS", "marque_analytics"], ["", "MARQUE_AGENT_ANALYTICS", "marque_agent_analytics"],
      ["env.staging.", "MARQUE_ANALYTICS", "marque_analytics_test"], ["env.staging.", "MARQUE_AGENT_ANALYTICS", "marque_agent_analytics_test"],
    ]);
    assert.ok(!toml.replace(/#.*$/gm, "").includes("analytics"), "nothing about analytics is live");
    assert.match(readme, /binding = "MARQUE_AGENT_ANALYTICS"\ndataset = "marque_agent_analytics"/);
    assert.ok(readme.includes("agentAnalyticsEngine"));
    const layout = readme.slice(readme.indexOf("#### `MARQUE_AGENT_ANALYTICS` columns"), readme.indexOf("### Data point layout"));
    const column = (kind) => [...layout.matchAll(new RegExp(`\\| \`${kind}(\\d+)\` \\| \`(\\w+)\``, "g"))].sort((a, b) => a[1] - b[1]).map((m) => m[2]);
    assert.deepEqual(column("blob"), [...analytics.ANALYTICS_ENGINE_AGENT_OBSERVATION_BLOBS], "the README's columns are the real ones");
    assert.deepEqual(column("double"), [...analytics.ANALYTICS_ENGINE_AGENT_OBSERVATION_DOUBLES]);
  });

  test("wrangler.toml lists both switches only as commented options, and the README documents them", () => {
    const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
    const readme = readFileSync(join(here, "README.md"), "utf8");
    for (const name of ["MARQUE_OBSERVE_AGENTS", "MARQUE_MARKDOWN_BY_ACCEPT"]) {
      assert.match(toml, new RegExp(`^# ${name} = "true"$`, "m"));
      assert.ok(!toml.replace(/#.*$/gm, "").includes(name));
      assert.ok(readme.includes(name));
    }
    for (const name of ["observeAgents", "markdownByAccept", "getAgentEvidence"]) assert.ok(readme.includes(name));
  });
});

// Site-configured read-only actions. Core validates and describes them; these tests cover
// what the Worker decides: when they are on, for which paths, with which public URL, and
// what the origin is asked for.
describe("cloudflare: site-configured actions", () => {
  const SITE = "https://shop.example";
  const PAGE = "/products";
  const OTHER = "/pricing";
  const PATHS = [PAGE, OTHER];
  const ENDPOINT = "/api/availability";
  const ACTIONS = Object.freeze([{
    path: PAGE,
    title: "Check availability",
    endpoint: ENDPOINT,
    fields: [
      { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
      { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
    ],
  }]);
  const JSON_ACTIONS = JSON.stringify(ACTIONS);
  const OTHER_ACTIONS = [{ ...ACTIONS[0], title: "Check pricing", endpoint: "/api/pricing" }];
  const FACT = "Standing desks start at $399 with pickup at either store.";
  const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Products</title><style>.a{color:red}</style><script>${"window.state = 1;".repeat(300)}</script></head><body><h1>Products</h1><p>${FACT}</p></body></html>`;
  const OWN_MARKDOWN = `# Products\n\n${FACT}\n`;
  const MARKDOWN = "text/markdown";
  const PREFERS_MARKDOWN = "text/markdown, text/html;q=0.9";
  const PUBLIC = { "cache-control": "public, max-age=300", vary: "Accept" };

  const htmlOrigin = async () => new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", ...PUBLIC } });
  /** Like a site builder that answers an Accept naming Markdown with its own, which has no action. */
  const varyingOrigin = async (request) => (/text\/markdown/.test(request.headers.get("accept") ?? "")
    ? new Response(OWN_MARKDOWN, { headers: { "content-type": "text/markdown; charset=utf-8", ...PUBLIC } })
    : htmlOrigin());
  const from = (accept, { ua = READER_UA, path = PAGE, host = SITE, method = "GET", headers = {} } = {}) =>
    new Request(host + path, { method, headers: { "user-agent": ua, ...(accept ? { accept } : {}), ...headers } });
  const snapshot = async (response) => ({ status: response.status, headers: [...response.headers], body: await response.text() });
  const isMarkdown = (response) => /^text\/markdown\b/.test(response.headers.get("content-type") ?? "");
  const endpointsIn = (html, site) => core.extractActions(html, { url: site + PAGE }).actions.map((action) => action.endpoint);
  /** Whether a rewritten response, in either format, describes the endpoint on the site's own origin. */
  async function hasAction(response, { site = SITE, endpoint = ENDPOINT } = {}) {
    const text = await response.text();
    return isMarkdown(response) ? text.includes(`GET ${site}${endpoint}`) : endpointsIn(text, site).includes(site + endpoint);
  }
  const ask = (w, env = {}, request = from("text/html")) => w.fetch(request, env, {});
  const plain = async (request = from("text/html")) => snapshot(await createWorker({ paths: PATHS, upstream: htmlOrigin }).fetch(request, {}, {}));

  const CORE = `
    import * as real from "./real-index.mjs";
    export * from "./real-index.mjs";
    export const calls = { optimize: [], shouldOptimize: [], prepareActions: [] };
    const recorded = (name) => (...args) => { calls[name].push(args); return real[name](...args); };
    export const optimize = recorded("optimize");
    export const shouldOptimize = recorded("shouldOptimize");
    export const prepareActions = recorded("prepareActions");`;
  /** The adapter next to a core that records its calls and is otherwise the real one. */
  async function loadRecorded(t) {
    const dir = mkdtempSync(join(tmpdir(), "marque-cloudflare-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const name of ["core", "analytics", "adapters/cloudflare"]) {
      mkdirSync(join(dir, name), { recursive: true });
      const source = join(here, "..", "..", name);
      for (const file of readdirSync(source)) if (/^[\w-]+\.mjs$/.test(file)) copyFileSync(join(source, file), join(dir, name, file));
    }
    renameSync(join(dir, "core/index.mjs"), join(dir, "core/real-index.mjs"));
    writeFileSync(join(dir, "core/index.mjs"), CORE);
    const load = (file) => import(pathToFileURL(join(dir, file)).href);
    const { calls } = await load("core/index.mjs");
    return { ...await load("adapters/cloudflare/index.mjs"), calls };
  }

  test("off by default: undefined, [] and an unset, empty or \"[]\" variable leave core's arguments and the output as they were", async (t) => {
    const { createWorker: create, createHandleRequest: createHandler, calls } = await loadRecorded(t);
    const want = await plain();
    for (const siteOrigin of [undefined, SITE]) {
      for (const actions of [undefined, []]) {
        const options = { paths: PATHS, upstream: htmlOrigin, actions, siteOrigin };
        const w = create(options);
        const sends = [createHandler(options), ...[undefined, "", "[]"].map((MARQUE_ACTIONS) => (request) => ask(w, { MARQUE_ACTIONS }, request))];
        for (const send of sends) {
          calls.optimize.length = 0;
          assert.deepEqual(await snapshot(await send(from("text/html"))), want);
          assert.equal(calls.optimize[0].length, 3);
        }
        calls.optimize.length = 0;
        await ask(create({ ...options, onDecision() {} }));
        assert.deepEqual(Object.keys(calls.optimize[0][3]), ["onDecision"]);
      }
    }
  });

  test("on: core gets the prepared object itself and the page's public URL, with Markdown off too, and eligibility does not change", async (t) => {
    const { createWorker: create, createHandleRequest: createHandler, calls } = await loadRecorded(t);
    const options = { paths: PATHS, upstream: htmlOrigin, siteOrigin: SITE };
    const w = create(options);
    const inCode = create({ ...options, actions: ACTIONS });
    for (const send of [createHandler({ ...options, actions: ACTIONS }), (request) => ask(inCode, {}, request), (request) => ask(w, { MARQUE_ACTIONS: JSON_ACTIONS }, request)]) {
      calls.optimize.length = calls.shouldOptimize.length = 0;
      const requests = [from("text/html"), from("text/html", { host: "https://marque.someone.workers.dev" })];
      for (const request of requests) assert.ok(await hasAction(await send(request)));
      assert.deepEqual(calls.optimize.map(([request]) => request), requests, "the request that came in");
      const given = calls.optimize.map((args) => args[3]);
      assert.deepEqual(given.map((o) => Object.keys(o)), [["url", "actions"], ["url", "actions"]]);
      assert.deepEqual(given.map((o) => o.url), [SITE + PAGE, SITE + PAGE]);
      assert.equal(given[0].actions, given[1].actions, "one prepared object, not one per request");
      assert.ok(!Array.isArray(given[0].actions) && Object.isFrozen(given[0].actions));
      assert.equal(given[0].actions.actions.length, 1);
      assert.ok(calls.shouldOptimize.every((args) => args.length === 2));
    }
  });

  test("a malformed list in code throws from both factories, without repeating any of it", () => {
    const SECRET = "sentinel-7f3a";
    const [action] = ACTIONS;
    const bad = [
      null, SECRET, 1, true, {}, { actions: ACTIONS }, [null], [SECRET], [ACTIONS[0], { path: `/${SECRET}` }],
      [{ ...action, endpoint: `https://${SECRET}.example/x` }], [{ ...action, endpoint: `//${SECRET}.example/x` }],
      [{ ...action, endpoint: PAGE }], [{ ...action, [SECRET]: 1 }], [{ ...action, fields: [{ name: "q", label: SECRET, type: "text" }] }],
    ];
    for (const actions of bad) {
      for (const create of [createHandleRequest, createWorker]) {
        assert.throws(() => create({ paths: PATHS, siteOrigin: SITE, actions }), (error) => error instanceof TypeError && !error.message.includes(SECRET), JSON.stringify(actions));
      }
    }
  });

  test("an entry that does not fit the enrolled paths throws from createHandleRequest, and turns every action off in createWorker", async () => {
    const want = await plain();
    for (const actions of [[...ACTIONS, { ...ACTIONS[0], path: "/not-enrolled" }], [{ ...ACTIONS[0], endpoint: OTHER }]]) {
      const options = { paths: PATHS, upstream: htmlOrigin, siteOrigin: SITE };
      assert.throws(() => createHandleRequest({ ...options, actions }), TypeError);
      assert.deepEqual(await snapshot(await ask(createWorker({ ...options, actions }))), want);
      assert.deepEqual(await snapshot(await ask(createWorker({ ...options, actions: ACTIONS }), { MARQUE_ACTIONS: JSON.stringify(actions) })), want);
    }
  });

  test("a site origin that is https, or http on this machine, is required, with Markdown on or off", async () => {
    const trusted = ["https://shop.example", "https://shop.example/", "http://localhost:3000", "http://127.0.0.1:8787", "http://[::1]:8787", "http://app.localhost"];
    const untrusted = [
      undefined, null, "", "http://shop.example", "http://127.0.0.2", "http://localhost.example", "http://notlocalhost", "https://marque.invalid", "http://x.localhost.invalid",
      "https://user:pw@shop.example", "https://shop.example/x", "https://shop.example?x", "https://shop.example#x", "shop.example", 1, {},
    ];
    for (const value of trusted) assert.equal(isTrustedActionOrigin(value), true, value);
    for (const value of untrusted) assert.equal(isTrustedActionOrigin(value), false, String(value));

    const want = await plain();
    for (const markdown of [false, true]) {
      const options = { paths: PATHS, upstream: htmlOrigin, actions: ACTIONS, markdown };
      for (const siteOrigin of trusted) {
        const site = parseSiteOrigin(siteOrigin);
        const requests = [from("text/html"), ...(markdown ? [from(MARKDOWN)] : [])];
        for (const request of requests) {
          assert.ok(await hasAction(await createHandleRequest({ ...options, siteOrigin })(request), { site }), siteOrigin);
          assert.ok(await hasAction(await ask(createWorker(options), { MARQUE_SITE_ORIGIN: siteOrigin }, request), { site }), siteOrigin);
        }
      }
      for (const siteOrigin of untrusted) {
        assert.throws(() => createHandleRequest({ ...options, siteOrigin }), (error) => error instanceof TypeError && !/pw|127\.0\.0\.2|shop/.test(error.message), String(siteOrigin));
        if (siteOrigin === undefined || siteOrigin === null || siteOrigin === "") continue;
        const response = await ask(createWorker({ ...options, siteOrigin: SITE }), { MARQUE_SITE_ORIGIN: siteOrigin });
        assert.equal(await hasAction(response.clone()), false, "a bad variable never falls back to the option");
        assert.equal(await response.text(), want.body);
      }
      const unset = await ask(createWorker(options));
      assert.equal(await unset.text(), want.body, "a Worker without one keeps serving, without actions");
    }
    assert.equal(typeof createHandleRequest({ actions: [], siteOrigin: null }), "function", "nothing is required without actions");
    const http = createHandleRequest({ paths: PATHS, upstream: htmlOrigin, markdown: true, siteOrigin: "http://shop.example" });
    assert.ok(isMarkdown(await http(from(MARKDOWN))), "Markdown alone still takes any http origin");
  });

  test("env.MARQUE_ACTIONS: unset or empty keeps the code, a valid list or \"[]\" replaces it, and an invalid one means none", async () => {
    const w = createWorker({ paths: PATHS, upstream: htmlOrigin, siteOrigin: SITE, actions: ACTIONS });
    const want = await plain();
    for (const value of [undefined, ""]) assert.ok(await hasAction(await ask(w, { MARQUE_ACTIONS: value })));
    const replaced = await ask(w, { MARQUE_ACTIONS: JSON.stringify(OTHER_ACTIONS) });
    assert.ok(await hasAction(replaced.clone(), { endpoint: "/api/pricing" }));
    assert.equal(await hasAction(replaced), false);
    const off = ["[]", " ", "off", "[", "null", "{}", "1", "true", '"x"', JSON.stringify([...ACTIONS, {}]), JSON.stringify({ version: 1, actions: ACTIONS, paths: [PAGE] }), null, 1, true, ACTIONS, {}];
    for (const value of off) assert.deepEqual(await snapshot(await ask(w, { MARQUE_ACTIONS: value })), want, JSON.stringify(value));
    assert.ok(await hasAction(await ask(w)), "nothing sticks");
  });

  test("actions are checked against the paths this env enrolls", async () => {
    const base = { upstream: htmlOrigin, siteOrigin: SITE };
    const want = await plain();
    for (const inCode of [true, false]) {
      const w = createWorker({ ...base, paths: PATHS, ...(inCode ? { actions: ACTIONS } : {}) });
      const env = (MARQUE_PATHS) => ({ MARQUE_PATHS, ...(inCode ? {} : { MARQUE_ACTIONS: JSON_ACTIONS }) });
      const visit = (paths, path = PAGE) => ask(w, env(paths), from("text/html", { path }));
      // One Worker, twice, so no list's answer is kept for another.
      for (let round = 0; round < 2; round++) {
        for (const paths of [undefined, "", PAGE, `${OTHER},${PAGE}`]) assert.ok(await hasAction(await visit(paths)), String(paths));
        assert.deepEqual(await snapshot(await visit(`${PAGE},${ENDPOINT}`)), want, "the endpoint is enrolled");
        assert.equal((await snapshot(await visit(OTHER, OTHER))).body, want.body, "the action's page is not enrolled");
        assert.equal(await (await visit("off")).text(), HTML);
      }
      const late = createWorker({ ...base, paths: [], ...(inCode ? { actions: ACTIONS } : {}) });
      assert.ok(await hasAction(await ask(late, env(PAGE))), "a page that only the variable enrolls");
    }
  });

  test("a list is prepared once for each value, valid or not, and requests with different env never mix", async (t) => {
    const { createWorker: create, calls } = await loadRecorded(t);
    const mutable = structuredClone(ACTIONS);
    const w = create({ paths: PATHS, upstream: htmlOrigin, siteOrigin: SITE, actions: mutable });
    mutable[0].endpoint = "/changed";
    mutable.length = 0;
    assert.ok(await hasAction(await ask(w)), "changing the array later has no effect");
    for (const value of [JSON_ACTIONS, "[{"]) {
      calls.prepareActions.length = 0;
      for (let i = 0; i < 3; i++) await ask(w, { MARQUE_ACTIONS: value });
      assert.equal(calls.prepareActions.length, 1, value);
    }
    const endpoints = [ENDPOINT, "/api/pricing"];
    const lists = [JSON_ACTIONS, JSON.stringify(OTHER_ACTIONS)];
    const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => ask(w, { MARQUE_ACTIONS: lists[i % 2] })));
    for (const [i, response] of responses.entries()) assert.ok(await hasAction(response, { endpoint: endpoints[i % 2] }), String(i));
  });

  test("no host but the site's own appears, whatever was asked for or forwarded", async () => {
    const handle = createHandleRequest({ paths: PATHS, upstream: htmlOrigin, siteOrigin: SITE, actions: ACTIONS, markdown: true });
    const headers = { "x-forwarded-host": "evil.example", forwarded: "host=evil.example" };
    for (const host of ["https://evil.example", "http://127.0.0.1:8787", "https://marque.someone.workers.dev"]) {
      for (const accept of ["text/html", MARKDOWN]) {
        const response = await handle(from(accept, { host, headers }));
        assert.ok(await hasAction(response.clone()), `${host} ${accept}`);
        assert.doesNotMatch(JSON.stringify(await snapshot(response)), /evil\.example|127\.0\.0\.1|workers\.dev/);
      }
    }
  });

  test("both formats have the action, stay private and smaller than the original, and equal core's own output", async () => {
    const prepared = core.prepareActions(ACTIONS, { paths: PATHS });
    for (const markdown of [false, true]) {
      const handle = createHandleRequest({ paths: PATHS, upstream: htmlOrigin, siteOrigin: SITE, actions: ACTIONS, markdown });
      for (const accept of ["text/html", MARKDOWN]) {
        const response = await handle(from(accept));
        assert.equal(isMarkdown(response), markdown && accept === MARKDOWN);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.match(response.headers.get("vary"), /User-Agent/);
        assert.ok(await hasAction(response.clone()));
        const got = await snapshot(response);
        assert.ok(got.body.includes("$399 with pickup") && Buffer.byteLength(got.body) < Buffer.byteLength(HTML));
        const options = { url: SITE + PAGE, actions: prepared, ...(markdown ? { markdown } : {}) };
        assert.deepEqual(got, await snapshot(await core.optimize(from(accept), await htmlOrigin(), PATHS, options)));
      }
    }
  });

  test("an enrolled page without an action is as it was, and a page is never sent larger than the original", async () => {
    const options = { paths: PATHS, siteOrigin: SITE, markdown: true };
    const lean = "<!doctype html><html><head><title>Products</title><!-- 1 --></head><body><h1>Products</h1><p>Every desk ships with a two-year warranty.</p></body></html>";
    const leanOrigin = async () => new Response(lean, { headers: { "content-type": "text/html; charset=utf-8", ...PUBLIC } });
    for (const accept of ["text/html", MARKDOWN]) {
      const other = from(accept, { path: OTHER });
      const without = await snapshot(await createHandleRequest({ ...options, upstream: htmlOrigin })(other));
      assert.deepEqual(await snapshot(await createHandleRequest({ ...options, upstream: htmlOrigin, actions: ACTIONS })(other)), without);
      const small = await createHandleRequest({ ...options, upstream: leanOrigin, actions: ACTIONS })(from(accept));
      assert.ok(Buffer.byteLength(await small.text()) <= Buffer.byteLength(lean));
    }
  });

  test("everyone else gets the exact origin Response, unread, and the exact Request reaches the origin", async () => {
    const { upstream, calls, returned } = recordingUpstream(htmlOrigin);
    const handle = createHandleRequest({ paths: PATHS, upstream, siteOrigin: SITE, actions: ACTIONS, markdown: true, markdownByAccept: true, fetchHtmlForActions: true });
    const requests = [
      from("text/html", { ua: BROWSER_UA }), from(MARKDOWN, { ua: USER_AGENTS.searchCrawlers.Googlebot }), from(MARKDOWN, { headers: { cookie: "a=b" } }),
      from(MARKDOWN, { headers: { rsc: "1" } }), from(MARKDOWN, { path: `${PAGE}?x=1` }), from(MARKDOWN, { path: "/app" }), from(MARKDOWN, { method: "HEAD" }),
      from("text/html", { ua: "some-fetcher/1.0" }),
    ];
    for (const request of requests) {
      const response = await handle(request);
      assert.equal(calls.at(-1), request);
      assert.equal(response, returned.at(-1));
      assert.equal(response.bodyUsed, false);
    }
  });

  test("markdownByAccept: an unnamed client gets Markdown with the action, or the original", async () => {
    const client = (upstream) => createHandleRequest({ paths: PATHS, upstream, siteOrigin: SITE, actions: ACTIONS, markdown: true, markdownByAccept: true })(from(MARKDOWN, { ua: "some-fetcher/1.0" }));
    const response = await client(htmlOrigin);
    assert.ok(isMarkdown(response) && await hasAction(response));
    const shell = '<!doctype html><html><head><title>App</title><style>.a{}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    const original = await client(async () => new Response(shell, { headers: { "content-type": "text/html", ...PUBLIC } }));
    assert.equal(await original.text(), shell);
  });

  describe("an origin that answers with Markdown of its own", () => {
    const OPTIONS = { paths: PATHS, siteOrigin: SITE, actions: ACTIONS, markdown: true };
    /** Every way to turn the option on, as (upstream, more options) => send. */
    const WAYS = {
      createHandleRequest: (options) => createHandleRequest({ ...options, fetchHtmlForActions: true }),
      "createWorker, code": (options) => { const w = createWorker({ ...options, fetchHtmlForActions: true }); return (request) => ask(w, {}, request); },
      "createWorker, env": (options) => { const w = createWorker(options); return (request) => ask(w, { MARQUE_FETCH_HTML_FOR_ACTIONS: "true" }, request); },
    };

    test("by default the original request goes out, and the origin's own Markdown comes back as it is", async () => {
      const { upstream, calls, returned } = recordingUpstream(varyingOrigin);
      const w = createWorker({ ...OPTIONS, upstream });
      const sends = [createHandleRequest({ ...OPTIONS, upstream }), ...[{}, ...["false", "TRUE", "1", true].map((MARQUE_FETCH_HTML_FOR_ACTIONS) => ({ MARQUE_FETCH_HTML_FOR_ACTIONS }))].map((env) => (request) => ask(w, env, request))];
      for (const send of sends) {
        const request = from(PREFERS_MARKDOWN);
        const response = await send(request);
        assert.equal(calls.at(-1), request);
        assert.equal(response, returned.at(-1));
        assert.equal(await response.text(), OWN_MARKDOWN);
      }
      const on = createWorker({ ...OPTIONS, upstream, fetchHtmlForActions: true });
      const request = from(PREFERS_MARKDOWN);
      await ask(on, { MARQUE_FETCH_HTML_FOR_ACTIONS: "false" }, request);
      assert.equal(calls.at(-1), request, "exactly \"false\" wins over the code");
    });

    for (const [name, way] of Object.entries(WAYS)) {
      test(`${name}: readers get the action in both formats, chosen by the Accept they sent`, async () => {
        const { upstream, calls } = recordingUpstream(varyingOrigin);
        for (const [accept, markdown, expected] of [[PREFERS_MARKDOWN, true, true], ["TEXT/MARKDOWN", true, true], ["text/html, text/markdown;q=0.5", true, false], [PREFERS_MARKDOWN, false, false]]) {
          const request = from(accept, { headers: { "x-trace": "abc", "accept-language": "de" } });
          const response = await way({ ...OPTIONS, upstream, markdown })(request);
          const sent = calls.at(-1);
          assert.notEqual(sent, request);
          assert.deepEqual([sent.url, sent.method, sent.redirect], [request.url, "GET", request.redirect]);
          assert.deepEqual(Object.fromEntries(sent.headers), { ...Object.fromEntries(request.headers), accept: "text/html" });
          assert.equal(request.headers.get("accept"), accept, "the request that came in is not changed");
          assert.equal(isMarkdown(response), expected, accept);
          assert.ok(await hasAction(response), accept);
        }
        const html = from("text/html");
        assert.ok(await hasAction(await way({ ...OPTIONS, upstream })(html)));
        assert.equal(calls.at(-1), html, "a request that does not name Markdown goes out as it is");
      });

      test(`${name}: every other request goes out as it came in`, async () => {
        const { upstream, calls, returned } = recordingUpstream(varyingOrigin);
        const accept = PREFERS_MARKDOWN;
        const signed = ["signature", "signature-input", "signature-agent"].map((header) => from(accept, { headers: { [header]: "sig1" } }));
        const conditional = ["if-match", "if-none-match"].map((header) => from(accept, { headers: { [header]: '"v1"' } }))
          .concat(["if-modified-since", "if-unmodified-since"].map((header) => from(accept, { headers: { [header]: "Tue, 01 Dec 2026 09:00:00 GMT" } })));
        const send = way({ ...OPTIONS, upstream });
        for (const request of [...signed, ...conditional, from(accept, { ua: BROWSER_UA }), from(accept, { path: OTHER }), from(accept, { path: "/app" }), from(accept, { path: `${PAGE}?x=1` }), from(accept, { headers: { cookie: "a=b" } }), from(accept, { method: "HEAD" })]) {
          const response = await send(request);
          assert.equal(calls.at(-1), request, JSON.stringify([...request.headers]));
          assert.equal(response, returned.at(-1));
        }
      });
    }

    test("it does nothing without an active action", async () => {
      const { upstream, calls } = recordingUpstream(varyingOrigin);
      const on = { paths: PATHS, upstream, markdown: true, fetchHtmlForActions: true };
      for (const [options, env] of [[{ siteOrigin: SITE }, {}], [{ actions: ACTIONS }, {}], [{ siteOrigin: "http://shop.example", actions: ACTIONS }, {}], [{ siteOrigin: SITE, actions: ACTIONS }, { MARQUE_ACTIONS: "[]" }], [{ siteOrigin: SITE, actions: ACTIONS }, { MARQUE_ACTIONS: "[" }]]) {
        const request = from(PREFERS_MARKDOWN);
        await ask(createWorker({ ...on, ...options }), env, request);
        assert.equal(calls.at(-1), request);
      }
    });

    test("core gets the original request, whose Accept decides the format", async (t) => {
      const { createHandleRequest: createHandler, calls } = await loadRecorded(t);
      const request = from(PREFERS_MARKDOWN);
      await createHandler({ ...OPTIONS, upstream: varyingOrigin, fetchHtmlForActions: true })(request);
      assert.equal(calls.optimize[0][0], request);
    });

    test("the README's custom upstream does the same", async () => {
      const readme = readFileSync(join(here, "README.md"), "utf8");
      const example = readme.match(/```js\n(import \{ shouldOptimize \}[\s\S]*?)```/)?.[1];
      assert.ok(example, "the README has the example");
      const body = example.replace(/^import .*$/gm, "").replace(/^const paths = .*$/m, "").replace(/^export default [\s\S]*$/m, "return fetchPage;");
      const { upstream, calls } = recordingUpstream(varyingOrigin);
      const fetchPage = new Function("shouldOptimize", "paths", "fetch", body)(core.shouldOptimize, [PAGE], upstream);
      const handle = createHandleRequest({ ...OPTIONS, upstream: fetchPage });
      assert.ok(await hasAction(await handle(from(PREFERS_MARKDOWN))));
      for (const request of [from(PREFERS_MARKDOWN, { ua: BROWSER_UA }), from(PREFERS_MARKDOWN, { path: OTHER }), from(PREFERS_MARKDOWN, { headers: { "if-none-match": '"v1"' } })]) {
        await handle(request);
        assert.equal(calls.at(-1), request);
      }
    });
  });

  test("on one shared cache, turning actions off leaves nothing behind", async () => {
    for (const order of [["browser", "reader"], ["reader", "browser"]]) {
      const cache = createSharedCache(async () => {
        const response = await htmlOrigin();
        response.headers.delete("vary");
        return response;
      });
      const w = createWorker({ paths: PATHS, upstream: cache.fetch, siteOrigin: SITE, actions: ACTIONS, markdown: true });
      const visitors = { browser: () => from("text/html", { ua: BROWSER_UA }), reader: () => from("text/html") };
      for (const visitor of order) {
        const response = await ask(w, {}, visitors[visitor]());
        if (visitor === "reader") assert.ok(await hasAction(response));
        else assert.equal(await response.text(), HTML);
      }
      const never = createWorker({ paths: PATHS, upstream: cache.fetch, siteOrigin: SITE, markdown: true });
      for (const accept of ["text/html", MARKDOWN]) {
        assert.deepEqual(await snapshot(await ask(w, { MARQUE_ACTIONS: "[]" }, from(accept))), await snapshot(await ask(never, {}, from(accept))));
      }
      assert.equal(await (await ask(w, { MARQUE_PATHS: "off" })).text(), HTML);
      assert.deepEqual(cache.stored(SITE + PAGE).map((entry) => entry.text), [HTML]);
    }
  });

  test("analytics: the same fields as ever, and nothing from the list in any event, line or data point", async (t) => {
    const lines = [];
    t.mock.method(console, "log", (line) => { lines.push(line); });
    const WORD = "sentinel";
    const actions = [{ path: PAGE, title: `${WORD} title`, endpoint: `/${WORD}-endpoint`, fields: [{ name: `${WORD}_name`, label: `${WORD} label`, type: "select", required: true, options: [{ value: `${WORD}-value`, label: `${WORD} option` }] }] }];
    const run = async (env) => {
      const events = [];
      const points = [];
      const decisions = [];
      const w = createWorker({ paths: PATHS, upstream: varyingOrigin, siteOrigin: SITE, fetchHtmlForActions: true, analytics: (event) => { events.push(event); }, onDecision: (decision) => { decisions.push(decision); } });
      const bodies = [];
      for (const accept of ["text/html", PREFERS_MARKDOWN]) {
        for (const MARQUE_MARKDOWN of ["false", "true"]) {
          bodies.push(await (await ask(w, { MARQUE_ANALYTICS: { writeDataPoint: (point) => { points.push(point); } }, MARQUE_ANALYTICS_JSON: "true", MARQUE_MARKDOWN, ...env }, from(accept))).text());
        }
      }
      return { events, points, decisions, bodies };
    };
    const { events, points, decisions, bodies } = await run({ MARQUE_ACTIONS: JSON.stringify(actions) });
    assert.ok(bodies.every((body) => body.includes(WORD)), "every page has the action");
    assert.doesNotMatch(JSON.stringify([events, points, decisions, lines]), new RegExp(WORD));
    assert.equal(lines.length, events.length);
    for (const event of events) assert.deepEqual(analytics.validateEvent(event), { ok: true });
    const base = ["schema", "ts", "environment", "adapter", "page", "reader", "result", "reason", "htmlBytesBefore", "htmlBytesAfter"];
    assert.deepEqual(events.map((event) => Object.keys(event)), [base, [...base, "metrics"], base, [...base, "metrics"]]);
    assert.deepEqual(decisions.map((decision) => Object.keys(decision).length), [4, 5, 4, 5]);
    assert.deepEqual(events.map((event) => event.htmlBytesAfter), bodies.map((body) => Buffer.byteLength(body)));
  });

  describe("exposures: actionIds and MARQUE_ACTION_IDS", () => {
    const IDS = Object.freeze({ [ENDPOINT]: "check_stock" });
    const JSON_IDS = JSON.stringify(IDS);
    const NOW = () => "2026-12-24T12:00:00Z";
    const ENV_ON = Object.freeze({ MARQUE_ANALYTICS_JSON: "true", MARQUE_ACTION_IDS: JSON_IDS });
    const exposure = (overrides = {}) => ({
      schema: "marque.action.v1", ts: NOW(), environment: "production", adapter: "cloudflare", page: PAGE, action: "check_stock",
      stage: "exposure", reader: "Claude-User", format: "html", outcome: null, ...overrides,
    });
    const isAction = (event) => event.schema === "marque.action.v1";
    const actionsOf = (events) => events.filter(isAction);
    const labels = (events) => actionsOf(events).map((event) => event.action);
    const siteOptions = (options) => ({ paths: PATHS, upstream: htmlOrigin, siteOrigin: SITE, actions: ACTIONS, ...options });
    /** A Worker and a handler over the same site, and the events that their one callback got. */
    function counting({ analytics: given = {}, ...options } = {}) {
      const events = [];
      const config = siteOptions({ actionIds: IDS, analytics: { now: NOW, onEvent: (event) => { events.push(event); }, ...given }, ...options });
      return { events, worker: createWorker(config), handler: createHandleRequest(config) };
    }
    /** Every JSON line that `run` logs, parsed. */
    async function linesOf(t, run) {
      const lines = [];
      const log = t.mock.method(console, "log", (line) => { lines.push(JSON.parse(line)); });
      try {
        await run();
      } finally {
        log.mock.restore();
      }
      return lines;
    }

    test("one exposure follows the response event, in the format served, from both factories", async () => {
      const { events, worker: w, handler } = counting({ markdown: true });
      for (const send of [handler, (request) => ask(w, {}, request)]) {
        for (const [accept, format] of [["text/html", "html"], [PREFERS_MARKDOWN, "markdown"]]) {
          events.length = 0;
          assert.ok(await hasAction(await send(from(accept))));
          assert.deepEqual(events.map((event) => event.schema), ["marque.response.v1", "marque.action.v1"]);
          assert.deepEqual(events[1], exposure({ format }));
          assert.deepEqual(analytics.validateActionEvent(events[1]), { ok: true });
        }
      }
    });

    test("without actionIds nothing changes: core's options, the response and every event", async (t) => {
      const { createWorker: create, createHandleRequest: createHandler, calls } = await loadRecorded(t);
      const run = async (extra, env) => {
        const events = [];
        const options = siteOptions({ analytics: { now: NOW, onEvent: (event) => { events.push(event); } }, ...extra });
        calls.optimize.length = 0;
        const served = [await snapshot(await ask(create(options), env)), await snapshot(await createHandler(options)(from("text/html")))];
        return { events, served, keys: calls.optimize.map((args) => Object.keys(args[3])) };
      };
      const want = await run({}, {});
      assert.deepEqual(want.keys, [["onDecision", "url", "actions"], ["onDecision", "url", "actions"]]);
      assert.equal(want.events.length, 2);
      const off = [undefined, null, {}, new Map(), [], "check_stock", { "/api/other?x=1": "a" }, { [ENDPOINT]: "Check Stock" }, { [ENDPOINT]: "https://x.example" }];
      for (const actionIds of off) assert.deepEqual(await run({ actionIds }, {}), want, JSON.stringify(actionIds));
      assert.deepEqual(await run({}, { MARQUE_ACTION_IDS: "" }), want);
      // An alias that no action uses adds no event either.
      assert.deepEqual(actionsOf((await run({ actionIds: { "/api/other": "other" } }, {})).events), []);
      // Counting changes neither the response nor the response events.
      const on = await run({ actionIds: IDS }, {});
      assert.deepEqual([on.served, on.events.filter((event) => !isAction(event))], [want.served, want.events]);
      assert.equal(actionsOf(on.events).length, 2);
    });

    test("nothing is counted without analytics or without actions", async (t) => {
      const lines = await linesOf(t, async () => {
        for (const options of [{ actionIds: IDS }, { actionIds: IDS, analytics: null }, { actionIds: IDS, analytics: {} }]) {
          assert.ok(await hasAction(await ask(createWorker(siteOptions(options)), { MARQUE_ACTION_IDS: JSON_IDS })));
          assert.ok(await hasAction(await createHandleRequest(siteOptions(options))(from("text/html"))));
        }
      });
      assert.deepEqual(lines, []);
      const { events, worker: w, handler } = counting({ actions: undefined });
      await ask(w, { MARQUE_ACTION_IDS: JSON_IDS });
      await handler(from("text/html"));
      assert.deepEqual(events.map((event) => event.schema), ["marque.response.v1", "marque.response.v1"]);
    });

    test("the top-level option replaces analytics.actionIds, also when it is empty", async () => {
      for (const [actionIds, want] of [[undefined, ["nested"]], [IDS, ["check_stock"]], [new Map([[ENDPOINT, "from-map"]]), ["from-map"]], [{}, []], [null, []]]) {
        const { events, worker: w, handler } = counting({ actionIds, analytics: { actionIds: { [ENDPOINT]: "nested" } } });
        await ask(w);
        assert.deepEqual(labels(events), want);
        await handler(from("text/html"));
        assert.deepEqual(labels(events), [...want, ...want]);
      }
    });

    test("MARQUE_ACTION_IDS: unset or empty keeps the code, any other value replaces it, and an invalid one counts nothing", async () => {
      const { events, worker: w } = counting();
      const cases = [
        [undefined, ["check_stock"]], ["", ["check_stock"]], [JSON.stringify({ [ENDPOINT]: "from-env" }), ["from-env"]], ["{}", []],
        ["{", []], ["null", []], ["[]", []], ['"check_stock"', []], [JSON.stringify([[ENDPOINT, "x"]]), []], [42, []], [null, []],
        [JSON.stringify({ [ENDPOINT]: "Not Safe" }), []], [JSON.stringify({ [SITE + ENDPOINT]: "check_stock" }), []],
        // One bad entry costs only itself.
        [JSON.stringify({ [ENDPOINT]: "kept", "/api/x?y": "a", "/api/z": 1 }), ["kept"]],
      ];
      const want = await plainWithActions();
      for (const [MARQUE_ACTION_IDS, expected] of [...cases, ...cases.toReversed()]) {
        events.length = 0;
        assert.deepEqual(await snapshot(await ask(w, { MARQUE_ACTION_IDS })), want);
        assert.deepEqual(labels(events), expected, String(MARQUE_ACTION_IDS));
        assert.equal(events.length, expected.length + 1);
      }
    });
    const plainWithActions = async () => snapshot(await ask(createWorker(siteOptions())));

    test("env alone turns it on, and MARQUE_ANALYTICS_ENABLED \"false\" ignores its variable", async (t) => {
      const w = createWorker({ paths: PATHS, upstream: htmlOrigin });
      const env = { ...ENV_ON, MARQUE_ACTIONS: JSON_ACTIONS, MARQUE_SITE_ORIGIN: SITE };
      const run = (extra) => linesOf(t, () => ask(w, { ...env, ...extra }));
      const [response, action] = await run({ MARQUE_ANALYTICS_ENV: "staging" });
      assert.equal(response.schema, "marque.response.v1");
      assert.deepEqual(action, exposure({ ts: response.ts, environment: "test" }));
      const aliased = await run({ MARQUE_ANALYTICS_PAGE_ALIASES: JSON.stringify({ [PAGE]: "catalog" }) });
      assert.deepEqual(aliased.map((event) => event.page), ["catalog", "catalog"]);
      assert.deepEqual(await run({ MARQUE_ANALYTICS_ENABLED: "false" }), []);

      const { events, worker: coded } = counting();
      await ask(coded, { MARQUE_ANALYTICS_ENABLED: "false", MARQUE_ACTION_IDS: JSON.stringify({ [ENDPOINT]: "from-env" }) });
      assert.deepEqual(labels(events), ["check_stock"]);
    });

    test("requests with different env never share an alias, label or destination, and the cache is bounded", async (t) => {
      const { events, worker: w } = counting();
      for (const round of [0, 1]) {
        for (let i = 0; i < 20; i++) {
          events.length = 0;
          const env = { MARQUE_ACTION_IDS: JSON.stringify({ [ENDPOINT]: `alias-${i}` }), MARQUE_ANALYTICS_ENV: i % 2 ? "test" : "production", MARQUE_ANALYTICS_JSON: i % 3 ? "false" : "true" };
          const lines = await linesOf(t, () => ask(w, env));
          assert.deepEqual(actionsOf(events), [exposure({ action: `alias-${i}`, environment: i % 2 ? "test" : "production" })], `${round} ${i}`);
          assert.equal(actionsOf(lines).length, i % 3 ? 0 : 1);
        }
      }
      events.length = 0;
      await ask(w, { MARQUE_PATHS: OTHER });
      assert.deepEqual(actionsOf(events), [], "the action's page is not enrolled here");
    });

    test("Analytics Engine gets no action event, and alone it counts none", async (t) => {
      const points = [];
      const dataset = () => ({ writeDataPoint: (point) => { points.push(point); } });
      const env = { MARQUE_ANALYTICS: dataset(), MARQUE_AGENT_ANALYTICS: dataset(), MARQUE_OBSERVE_AGENTS: "true", MARQUE_ACTION_IDS: JSON_IDS };
      const options = { actionIds: IDS, analytics: { analyticsEngine: dataset(), agentAnalyticsEngine: dataset() }, observeAgents: true };
      const alone = await linesOf(t, () => ask(createWorker(siteOptions(options)), env));
      assert.deepEqual(alone, []);
      assert.equal(points.length, 2, "the response event, once per dataset");
      const both = await linesOf(t, () => ask(createWorker(siteOptions(options)), { ...env, MARQUE_ANALYTICS_JSON: "true" }));
      assert.deepEqual(both.map((event) => event.schema), ["marque.response.v1", "marque.action.v1"]);
      assert.equal(points.length, 4);
      assert.doesNotMatch(JSON.stringify(points), /marque\.action|check_stock/);
    });

    test("a client that got Markdown by its Accept is counted without a reader, observed or not", async () => {
      for (const observeAgents of [false, true]) {
        const { events, worker: w, handler } = counting({ markdown: true, markdownByAccept: true, observeAgents });
        for (const send of [handler, (request) => ask(w, {}, request)]) {
          events.length = 0;
          assert.ok(await hasAction(await send(from(MARKDOWN, { ua: "curl/8" }))));
          assert.deepEqual(actionsOf(events), [exposure({ reader: null, format: "markdown" })]);
          assert.equal(events.length, observeAgents ? 2 : 1);
        }
      }
    });

    test("only a page that was served with the action counts", async () => {
      const upstreams = {
        "the origin's own Markdown": [varyingOrigin, from(PREFERS_MARKDOWN)],
        "an error page": [async () => new Response(HTML, { status: 500, headers: { "content-type": "text/html" } }), from("text/html")],
        "a page with no room": [async () => new Response(`<!doctype html><html><head><title>x</title></head><body><p>${FACT}</p></body></html>`, { headers: { "content-type": "text/html" } }), from("text/html")],
        "a page with the same form of its own": [async () => new Response(HTML.replace("</body>", `<form method="get" action="${ENDPOINT}"><label>Q <input name="q"></label><button>Go</button></form></body>`), { headers: { "content-type": "text/html" } }), from("text/html")],
        "another page": [htmlOrigin, from("text/html", { path: OTHER })],
        "a browser": [htmlOrigin, from("text/html", { ua: BROWSER_UA })],
        "a crawler": [htmlOrigin, from("text/html", { ua: "Googlebot/2.1" })],
        "a query": [htmlOrigin, from("text/html", { path: `${PAGE}?a=1` })],
        "HEAD": [htmlOrigin, from("text/html", { method: "HEAD" })],
      };
      for (const [what, [upstream, request]] of Object.entries(upstreams)) {
        const { events, worker: w, handler } = counting({ upstream, markdown: true });
        await (await ask(w, {}, request.clone())).text();
        await (await handler(request.clone())).text();
        assert.deepEqual(actionsOf(events), [], what);
      }
      const { events, worker: broken } = counting({ upstream: async () => { throw new Error("down"); } });
      await assert.rejects(ask(broken));
      assert.deepEqual(actionsOf(events), []);
    });

    test("internal subrequests are not counted, whoever makes them", async () => {
      const analyticsOptions = { internalHeaders: ["x-own"], isInternalSubrequest: (request) => request.headers.has("x-custom") };
      const { events, worker: w, handler } = counting({ analytics: analyticsOptions, markdown: true, markdownByAccept: true });
      for (const name of [...analytics.INTERNAL_SUBREQUEST_HEADERS, "x-own", "x-custom"]) {
        for (const request of [() => from("text/html", { headers: { [name]: "1" } }), () => from(MARKDOWN, { ua: "curl/8", headers: { [name]: "1" } })]) {
          await ask(w, {}, request());
          await handler(request());
        }
      }
      assert.deepEqual(events, []);
    });

    test("ctx.waitUntil gets the delivery, and failures of any part never change the response", async (t) => {
      const settled = trackRejections(t);
      const want = await plainWithActions();
      const waited = [];
      const sink = async () => {};
      const w = createWorker(siteOptions({ actionIds: IDS, analytics: sink }));
      assert.deepEqual(await snapshot(await w.fetch(from("text/html"), {}, { waitUntil: (promise) => { waited.push(promise); } })), want);
      assert.equal(waited.length, 2);
      await Promise.all(waited);

      const fails = [() => { throw new Error("sink"); }, () => Promise.reject(new Error("sink"))];
      const contexts = [undefined, null, {}, { waitUntil() { throw new Error("ctx"); } }, { get waitUntil() { throw new Error("ctx"); } }];
      for (const analyticsOption of fails) {
        for (const ctx of contexts) {
          const failing = createWorker(siteOptions({ actionIds: IDS, analytics: analyticsOption }));
          assert.deepEqual(await snapshot(await failing.fetch(from("text/html"), {}, ctx)), want);
        }
      }
      const hostile = { get [ENDPOINT]() { throw new Error("ids"); } };
      for (const options of [{ actionIds: hostile, analytics: sink }, { analytics: { onEvent: sink, actionIds: hostile } }]) {
        assert.deepEqual(await snapshot(await ask(createWorker(siteOptions(options)))), want);
      }
      assert.deepEqual(await settled(), []);
    });

    test("no endpoint, host, query, header or label reaches an event", async (t) => {
      const CANARY = "c4n4ry";
      const endpoint = `/api/${CANARY}`;
      const actions = [{ ...ACTIONS[0], endpoint, title: `Check ${CANARY}` }];
      const events = [];
      const w = createWorker(siteOptions({ actions, actionIds: { [endpoint]: "check_stock", "/api/other": CANARY }, analytics: (event) => { events.push(event); } }));
      const lines = await linesOf(t, () => ask(w, { MARQUE_ANALYTICS_JSON: "true" }, from("text/html", { host: `https://${CANARY}.workers.dev`, headers: { "x-trace": CANARY } })));
      assert.deepEqual([labels(events), labels(lines)], [["check_stock"], ["check_stock"]]);
      assert.doesNotMatch(JSON.stringify([events, lines]), new RegExp(CANARY));
    });

    test("wrangler.toml and the README show the variable, and their example works", async (t) => {
      const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
      const readme = readFileSync(join(here, "README.md"), "utf8");
      assert.ok(!toml.replace(/#.*$/gm, "").includes("MARQUE_ACTION_IDS"));
      for (const text of [toml, readme]) {
        const example = text.match(/^(?:# | *)MARQUE_ACTION_IDS = '(\{.*\})'$/m)?.[1];
        const lines = await linesOf(t, () => ask(createWorker(siteOptions()), { ...ENV_ON, MARQUE_ACTION_IDS: example }));
        assert.deepEqual(labels(lines), ["check_stock"]);
      }
      assert.match(readme, /Analytics Engine[^\n]*marque\.action\.v1|marque\.action\.v1[^\n]*Analytics Engine/);
    });
  });

  const bun = spawnSync("bun", ["--version"], { encoding: "utf8" });
  test("actions work under Bun, with an Accept-varying origin", { skip: bun.status !== 0 && "bun not installed" }, () => {
    const script = `
      import { createWorker } from ${JSON.stringify(join(here, "index.mjs"))};
      const sent = [];
      const upstream = async (request) => {
        sent.push(request.headers.get("accept"));
        return new Response(${JSON.stringify(HTML)}, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" } });
      };
      const env = { MARQUE_ACTIONS: ${JSON.stringify(JSON_ACTIONS)}, MARQUE_SITE_ORIGIN: ${JSON.stringify(SITE)}, MARQUE_MARKDOWN: "true", MARQUE_FETCH_HTML_FOR_ACTIONS: "true" };
      const request = new Request(${JSON.stringify(SITE + PAGE)}, { headers: { "user-agent": ${JSON.stringify(READER_UA)}, accept: ${JSON.stringify(PREFERS_MARKDOWN)} } });
      const r = await createWorker({ paths: ${JSON.stringify(PATHS)}, upstream }).fetch(request, env, {});
      console.log(JSON.stringify({ sent, type: r.headers.get("content-type"), found: (await r.text()).includes(${JSON.stringify(`GET ${SITE}${ENDPOINT}`)}) }));
    `;
    const run = spawnSync("bun", ["-e", script], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").pop()), { sent: ["text/html"], type: "text/markdown; charset=utf-8", found: true });
  });

  describe("verify.mjs --actions <file> --site-origin <origin> --markdown", () => {
    const PRICING_ACTIONS = [{ ...ACTIONS[0], path: "/pricing" }];
    const SECRET = "sentinel-7f3a";
    const REMOTE = ["--base-url", "https://staging.example", "--phase", "on", "--path", PAGE];

    function writeActions(t, text) {
      const dir = mkdtempSync(join(tmpdir(), "marque-verify-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, `${SECRET}.json`);
      writeFileSync(file, text);
      return file;
    }
    /** A deployed Worker with this env, as verify.mjs sees it. */
    async function run(args, env = {}, respond = htmlOrigin) {
      const w = createWorker({
        paths: PATHS,
        async upstream(request) {
          const response = await respond(request);
          return request.method === "HEAD" ? new Response(null, { headers: response.headers }) : response;
        },
      });
      let fetched = 0;
      const out = { stdout: "", stderr: "" };
      const stream = (name) => ({ write: (text) => { out[name] += text; } });
      const fetchImpl = async (url, { signal, ...init }) => {
        fetched += 1;
        return w.fetch(new Request(url, init), env, {});
      };
      const code = await verifyMain(args, { stdout: stream("stdout"), stderr: stream("stderr"), fetchImpl });
      return { code, fetched, ...out };
    }

    test("a deployment with actions passes with the flags and fails without them, and the other way round", async (t) => {
      const file = writeActions(t, JSON.stringify([...ACTIONS, ...PRICING_ACTIONS]));
      const flags = ["--actions", file, "--site-origin", SITE];
      const env = { MARQUE_ACTIONS: readFileSync(file, "utf8"), MARQUE_SITE_ORIGIN: SITE };
      const passed = await run([...REMOTE, ...flags, "--json"], env);
      assert.equal(passed.code, 0, passed.stdout);
      assert.deepEqual(JSON.parse(passed.stdout).actions, { forPath: 1, changeReaderHtml: true });
      assert.doesNotMatch(passed.stdout, new RegExp(`${SECRET}|staging\\.example|shop\\.example|/products|availability`));
      const text = await run([...REMOTE, `--actions=${file}`, `--site-origin=${SITE}`], env);
      assert.match(text.stdout, /\nactions: 1 for this path, present in the expected reader HTML\n/);
      assert.equal((await run(REMOTE, env)).code, 1, "the page has an action nobody told the verifier about");
      assert.equal((await run([...REMOTE, ...flags])).code, 1, "the action is missing");
      assert.equal("actions" in JSON.parse((await run([...REMOTE, "--json"])).stdout), false);
    });

    const MARKDOWN_CHECK = "readerMarkdown: private and equal to core.optimize(browser HTML) for a reader that prefers Markdown (--markdown)";
    const HTML_CHECKS = ["reader1", "reader2"].map((label) => `${label}: compact private reader HTML equal to core.optimize(browser HTML)`);
    const failedIn = ({ stdout }) => JSON.parse(stdout).checks.filter((c) => !c.ok).map((c) => c.id);

    test("--markdown: both formats of a deployment with actions are exactly core's", async (t) => {
      const flags = ["--actions", writeActions(t, JSON_ACTIONS), "--site-origin", SITE, "--markdown"];
      const env = { MARQUE_ACTIONS: JSON_ACTIONS, MARQUE_SITE_ORIGIN: SITE, MARQUE_MARKDOWN: "true" };
      const passed = await run([...REMOTE, ...flags, "--json"], env);
      assert.equal(passed.code, 0, passed.stdout);
      const report = JSON.parse(passed.stdout);
      assert.deepEqual(report.actions, { forPath: 1, changeReaderHtml: true, markdownContentType: "text/markdown", changeReaderMarkdown: true });
      assert.equal(report.checks.filter((c) => c.id.startsWith("readerMarkdown: ")).length, 2);
      assert.equal(report.observations.at(-1).label, "readerMarkdown");
      assert.equal(report.observations.at(-1).contentType, "text/markdown");
      assert.doesNotMatch(passed.stdout, new RegExp(`${SECRET}|staging\\.example|shop\\.example|/products|availability`));
      assert.match((await run([...REMOTE, ...flags], env)).stdout, /\nactions: present in the expected answer to a reader that prefers Markdown \(text\/markdown\)\n/);

      assert.deepEqual(failedIn(await run([...REMOTE, ...flags, "--json"], { ...env, MARQUE_SITE_ORIGIN: "https://other.example" })), [...HTML_CHECKS, MARKDOWN_CHECK], "both formats name another site");
      const off = failedIn(await run([...REMOTE, ...flags, "--json"], { ...env, MARQUE_MARKDOWN: "false" }, async () => new Response(HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": PUBLIC["cache-control"] } })));
      assert.equal(off.length, 3, "no Markdown, and neither reader page varies on Accept");
      assert.ok(off.includes(MARKDOWN_CHECK));
      const plainEnv = { MARQUE_SITE_ORIGIN: SITE, MARQUE_MARKDOWN: "true" };
      const withoutActions = await run([...REMOTE, "--site-origin", SITE, "--markdown", "--json"], plainEnv);
      assert.equal(withoutActions.code, 0, withoutActions.stdout);
      assert.equal("actions" in JSON.parse(withoutActions.stdout), false);
      assert.equal((await run([...REMOTE, ...flags], plainEnv)).code, 1, "the action is missing");
    });

    test("--markdown: an origin with Markdown of its own fails until fetchHtmlForActions is on", async (t) => {
      const args = [...REMOTE, "--actions", writeActions(t, JSON_ACTIONS), "--site-origin", SITE, "--markdown", "--json"];
      const env = { MARQUE_ACTIONS: JSON_ACTIONS, MARQUE_SITE_ORIGIN: SITE, MARQUE_MARKDOWN: "true" };
      const off = await run(args, env, varyingOrigin);
      assert.equal(off.code, 1);
      assert.deepEqual(failedIn(off), [MARKDOWN_CHECK]);
      const on = await run(args, { ...env, MARQUE_FETCH_HTML_FOR_ACTIONS: "true" }, varyingOrigin);
      assert.equal(on.code, 0, on.stdout);
    });

    test("--markdown: a page that core cannot convert is expected as compact HTML with the action", async (t) => {
      // Cents or a footnote? Core does not guess, so there is no Markdown.
      const page = HTML.replace(FACT, "Standing desks start at $399<sup>99</sup> with pickup at either store.");
      const args = [...REMOTE, "--actions", writeActions(t, JSON_ACTIONS), "--site-origin", SITE, "--markdown", "--json"];
      const env = { MARQUE_ACTIONS: JSON_ACTIONS, MARQUE_SITE_ORIGIN: SITE, MARQUE_MARKDOWN: "true" };
      const { code, stdout } = await run(args, env, async () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8", ...PUBLIC } }));
      assert.equal(code, 0, stdout);
      const { actions, observations } = JSON.parse(stdout);
      assert.deepEqual(actions, { forPath: 1, changeReaderHtml: true, markdownContentType: "text/html", changeReaderMarkdown: true });
      assert.equal(observations.at(-1).contentType, "text/html");
    });

    test("invalid arguments exit 2 before any request, without echoing a value", async (t) => {
      const good = writeActions(t, JSON.stringify(PRICING_ACTIONS));
      const site = ["--site-origin", SITE];
      const withFile = (value) => ["--actions", writeActions(t, typeof value === "string" ? value : JSON.stringify(value)), ...site];
      const cases = {
        "offline": ["--actions", good, ...site],
        "offline, --site-origin alone": site,
        "--phase before": ["--base-url", "https://staging.example", "--phase", "before", "--actions", good, ...site],
        "--phase rollback": ["--base-url", "https://staging.example", "--phase", "rollback", "--actions", good, ...site],
        "no --site-origin": [...REMOTE, "--actions", good],
        "neither --actions nor --markdown": [...REMOTE, ...site],
        "--markdown offline": ["--markdown"],
        "--markdown offline, with a site origin": ["--markdown", ...site],
        "--markdown without --site-origin": [...REMOTE, "--markdown"],
        "--markdown and --actions without --site-origin": [...REMOTE, "--markdown", "--actions", good],
        "--markdown with --phase before": ["--base-url", "https://staging.example", "--phase", "before", "--markdown", ...site],
        "--markdown with --phase rollback": ["--base-url", "https://staging.example", "--phase", "rollback", "--markdown", ...site],
        "--markdown with a value": [...REMOTE, ...site, `--markdown=${SECRET}`],
        "--markdown with an untrusted site origin": [...REMOTE, "--markdown", "--site-origin", `http://${SECRET}.example`],
        "no value": [...REMOTE, ...site, "--actions"],
        "--actions-file is not a flag": [...REMOTE, "--actions-file", good, ...site],
        "http site origin": [...REMOTE, "--actions", good, "--site-origin", `http://${SECRET}.example`],
        "reserved site origin": [...REMOTE, "--actions", good, "--site-origin", `https://${SECRET}.invalid`],
        "credentials in the site origin": [...REMOTE, "--actions", good, "--site-origin", `https://user:${SECRET}@kestrel.example`],
        "missing file": [...REMOTE, "--actions", join(tmpdir(), SECRET, "none.json"), ...site],
        "not JSON": [...REMOTE, ...withFile(`[{ "${SECRET}"`)],
        "not UTF-8": [...REMOTE, "--actions", writeActions(t, Buffer.from(JSON.stringify([{ ...ACTIONS[0], title: `${SECRET} caf\u00e9` }]), "latin1")), ...site],
        "null": [...REMOTE, ...withFile(null)],
        "an object": [...REMOTE, ...withFile({ actions: PRICING_ACTIONS })],
        "an external endpoint": [...REMOTE, ...withFile([{ ...PRICING_ACTIONS[0], endpoint: `https://${SECRET}.example/` }])],
        "--path is an endpoint": [...REMOTE, ...withFile([{ ...ACTIONS[0], path: "/guides", endpoint: PAGE }])],
        "a page is an endpoint": [...REMOTE, ...withFile([...PRICING_ACTIONS, { ...ACTIONS[0], path: ENDPOINT, endpoint: "/api/other" }])],
      };
      for (const [name, args] of Object.entries(cases)) {
        const { code, fetched, stdout, stderr } = await run(args);
        assert.deepEqual([code, fetched, stdout], [2, 0, ""], name);
        assert.match(stderr, /^verify: .+\nusage: verify\.mjs/, name);
        if (name === "not UTF-8") assert.match(stderr, /^verify: --actions file is not valid UTF-8\n/);
        assert.ok(!stderr.includes(SECRET) && !stderr.includes(SITE) && !stderr.includes(tmpdir()), name);
      }
      for (const input of [{ actions: null, siteOrigin: SITE }, { actions: PRICING_ACTIONS }, { siteOrigin: SITE }, { markdown: true }, { markdown: "true", siteOrigin: SITE }]) {
        let fetched = 0;
        await assert.rejects(runStagingVerify({ baseUrl: "https://staging.example", phase: "on", fetchImpl: async () => { fetched += 1; }, ...input }), /^Error: --/);
        assert.equal(fetched, 0);
      }
    });

    test("the offline run has an actions group, apart from evidence.transitions", async () => {
      const report = await runOfflineVerify();
      assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
      assert.equal(report.checks.filter((c) => c.group === "actions").length, 6);
      assert.doesNotMatch(JSON.stringify(report.evidence.transitions), /ACTIONS/);
      const { active, disabled, originBytes } = report.evidence.actions;
      assert.ok(active.htmlBytes > disabled.htmlBytes && active.markdownBytes > disabled.markdownBytes && active.htmlBytes < originBytes);
    });
  });

  test("wrangler.toml lists both settings only as commented options, its example works, and the README documents them", async () => {
    const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
    const readme = readFileSync(join(here, "README.md"), "utf8");
    assert.ok(inspectWranglerConfig(toml).ok);
    assert.match(toml, /^# MARQUE_FETCH_HTML_FOR_ACTIONS = "true"$/m);
    for (const name of ["MARQUE_ACTIONS", "MARQUE_FETCH_HTML_FOR_ACTIONS"]) assert.ok(!toml.replace(/#.*$/gm, "").includes(name));
    for (const name of ["MARQUE_ACTIONS", "MARQUE_FETCH_HTML_FOR_ACTIONS", "fetchHtmlForActions", "--actions", "--site-origin", "--markdown"]) assert.ok(readme.includes(name), name);

    const examples = [toml, readme].map((text) => text.match(/^(?:# | +)MARQUE_ACTIONS = '(\[\{.*\}\])'$/m)?.[1]);
    for (const example of examples) {
      const [{ path, endpoint }] = JSON.parse(example);
      const w = createWorker({ paths: [path], upstream: htmlOrigin });
      const response = await ask(w, { MARQUE_ACTIONS: example, MARQUE_SITE_ORIGIN: SITE }, from("text/html", { path }));
      assert.ok(await hasAction(response, { endpoint }));
      // Uncommented, it is still a config the offline check accepts.
      assert.ok(inspectWranglerConfig(`${toml}\n[vars]\nMARQUE_ACTIONS = '${example}'\n`).ok);
    }
  });
});

describe("cloudflare: opt-in markdownForReaders", () => {
  const SITE = "https://kestrel.example";
  const MARKDOWN_TYPE = "text/markdown; charset=utf-8";

  test("markdownForReaders option and MARQUE_MARKDOWN_FOR_READERS env serve Markdown to named readers without Accept: text/markdown", async () => {
    const worker = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, siteOrigin: SITE, markdown: true, markdownForReaders: true });
    for (const [ua, accept] of [
      [USER_AGENTS.readers["ChatGPT-User"], "text/html,application/xhtml+xml"],
      [USER_AGENTS.readers["Claude-User"], "*/*"],
      [USER_AGENTS.readers["Perplexity-User"], undefined],
    ]) {
      const headers = accept === undefined ? {} : { accept };
      const res = await worker.fetch(makeRequest({ path: "/pricing", ua, headers }), {});
      assert.equal(res.headers.get("content-type"), MARKDOWN_TYPE, `${ua} ${accept}`);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.ok(res.headers.get("vary").includes("Accept") && res.headers.get("vary").includes("User-Agent"));
    }

    // Explicit refusal (q=0) and malformed Accept fall back to compact HTML.
    for (const accept of ["text/markdown;q=0", "text/markdown;;"]) {
      const res = await worker.fetch(makeRequest({ path: "/pricing", ua: USER_AGENTS.readers["Claude-User"], headers: { accept } }), {});
      assert.match(res.headers.get("content-type"), /^text\/html/, accept);
      await assertOptimized(res, "/pricing");
    }

    // Env overrides code option both ways.
    const disabledByEnv = await worker.fetch(
      makeRequest({ path: "/pricing", ua: USER_AGENTS.readers["ChatGPT-User"], headers: { accept: "text/html" } }),
      { MARQUE_MARKDOWN_FOR_READERS: "false" },
    );
    assert.match(disabledByEnv.headers.get("content-type"), /^text\/html/);

    const envOnly = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin });
    const enabledByEnv = await envOnly.fetch(
      makeRequest({ path: "/pricing", ua: USER_AGENTS.readers["Claude-User"], headers: { accept: "*/*" } }),
      { MARQUE_MARKDOWN: "true", MARQUE_MARKDOWN_FOR_READERS: "true", MARQUE_SITE_ORIGIN: SITE },
    );
    assert.equal(enabledByEnv.headers.get("content-type"), MARKDOWN_TYPE);

    // Unnamed client with Accept: */* is still bypassed even with markdownByAccept: true.
    const withByAccept = createWorker({ paths: ENROLLED_PATHS, upstream: fetchOrigin, siteOrigin: SITE, markdown: true, markdownForReaders: true, markdownByAccept: true });
    const unnamed = await withByAccept.fetch(makeRequest({ path: "/pricing", ua: "curl/8.7.1", headers: { accept: "*/*" } }), {});
    assert.equal(unnamed.headers.get("cache-control"), "public, max-age=300");

    // createHandleRequest supports markdownForReaders too.
    const handle = createHandleRequest({ paths: ENROLLED_PATHS, upstream: fetchOrigin, siteOrigin: SITE, markdown: true, markdownForReaders: true });
    const handled = await handle(makeRequest({ path: "/pricing", ua: USER_AGENTS.readers["ChatGPT-User"], headers: { accept: "text/html" } }));
    assert.equal(handled.headers.get("content-type"), MARKDOWN_TYPE);
  });

  test("wrangler.toml keeps MARQUE_MARKDOWN_FOR_READERS commented out and README documents it", () => {
    const toml = readFileSync(join(here, "wrangler.toml"), "utf8");
    const readme = readFileSync(join(here, "README.md"), "utf8");
    assert.ok(inspectWranglerConfig(toml).ok);
    assert.match(toml, /^# MARQUE_MARKDOWN_FOR_READERS = "true"$/m);
    assert.ok(!toml.replace(/#.*$/gm, "").includes("MARQUE_MARKDOWN_FOR_READERS"));
    assert.ok(readme.includes("MARQUE_MARKDOWN_FOR_READERS") && readme.includes("markdownForReaders"));
  });
});
