import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import * as core from "../../core/index.mjs";
import {
  assertOptimized, assertPassthrough, makeRequest, registerAcceptanceSuite,
} from "../../integration/acceptance/harness.mjs";
import { USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { ENROLLED_PATHS, fetchOrigin } from "../../integration/site/origin.mjs";
import worker, {
  DEFAULT_PATHS, createHandleRequest, createWorker, normalizePaths,
} from "./index.mjs";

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
    assert.ok(graph.some((f) => f.endsWith(join("core", "index.mjs"))), "imports real core");
    for (const file of graph) {
      const source = readFileSync(file, "utf8");
      assert.doesNotMatch(source, /\bimport\s*\(/, `${file} uses dynamic import()`);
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
