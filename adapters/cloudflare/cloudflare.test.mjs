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

// 2. The optional onDecision observer: off by default, and never able to change,
// delay or break what is served.
describe("cloudflare: optional onDecision hook", () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const snapshot = async (response) => ({
    status: response.status,
    headers: [...response.headers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    body: Buffer.from(await response.arrayBuffer()).toString("hex"),
  });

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
    assert.match(withOptions[0][3], /^\{\s*onDecision\s*:\s*safeOnDecision\s*\}$/);
    assert.match(code, /safeOnDecision\s*\?\s*optimize\(request,\s*originResponse,\s*enrolled,\s*\{\s*onDecision:\s*safeOnDecision\s*\}\)\s*:\s*optimize\(request,\s*originResponse,\s*enrolled\)/);
    assert.doesNotMatch(code, /optimize\([^)]*\bonDecision\s*[,)]/, "raw onDecision never passed to core");

    // No Node built-ins, diagnostic routes or headers.
    assert.doesNotMatch(source, /["']node:/);
    for (const marker of ["headers.append", "new Response", "new Headers", "x-marque", "/__marque", ".well-known", "pathname", "console."]) {
      assert.ok(!code.includes(marker), `index.mjs must not contain ${marker}`);
    }

    // The single header write is the opt-in, gated Cache-Control on generated reader output.
    assert.equal(code.split("headers.set").length - 1, 1, "headers.set appears exactly once");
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

  // Collect unhandled rejections for one test, after microtasks and a macrotask turn settle.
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
