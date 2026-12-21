#!/usr/bin/env node
// Marque local demo: the real core (core/index.mjs) in front of the offline Kestrel site.
//
//   node integration/demo.mjs                 # print the side-by-side summary and exit
//   node integration/demo.mjs --serve [port]  # also serve it on 127.0.0.1 (default 4173)
//
// No install, no network, no listening port unless --serve is given.
import { pathToFileURL } from "node:url";
import * as core from "../core/index.mjs";
import { ENROLLED_PAGES, STALE_HEADERS } from "./fixtures/cases.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "./site/origin.mjs";
import { createSharedCache, isSharedCacheable } from "./test-helpers/shared-cache.mjs";

export const READER_UA = "Claude-User/1.0";
export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const EXCLUDED_DEMO_ROUTES = [
  { path: "/app", why: "JavaScript shell" },
  { path: "/pricing-estimator", why: "CSS-dependent pricing" },
  { path: "/old-pricing", why: "301 redirect" },
  { path: "/account", why: "private, signed-in" },
];

// The smallest adapter: fetch upstream, then let core decide.
export function createDemoHandler(upstream = fetchOrigin) {
  return async (request) => core.optimize(request, await upstream(request), ENROLLED_PATHS);
}

const request = (path, ua) => new Request(ORIGIN_URL + path, { headers: { "user-agent": ua } });
const bytes = (text) => new TextEncoder().encode(text).length;

function jsonLd(html) {
  return [...html.matchAll(/<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => JSON.parse(m[1]));
}

async function snapshot(response) {
  return JSON.stringify({ status: response.status, headers: [...response.headers], body: await response.text() });
}

async function enrolledPage(handle, path) {
  const page = ENROLLED_PAGES[path];
  const browser = await handle(request(path, BROWSER_UA));
  const reader = await handle(request(path, READER_UA));
  const browserHtml = await browser.text();
  const readerHtml = await reader.text();
  const originHtml = await (await fetchOrigin(request(path, BROWSER_UA))).text();
  const kept = [...page.facts, ...page.planLimits];
  return {
    path,
    browserBytes: bytes(browserHtml),
    readerBytes: bytes(readerHtml),
    reduction: 1 - bytes(readerHtml) / bytes(browserHtml),
    browserUntouched: browserHtml === originHtml,
    facts: kept.map((text) => ({ text, kept: readerHtml.includes(text) })),
    canonical: readerHtml.includes(page.canonical),
    jsonLd: JSON.stringify(jsonLd(readerHtml)) === JSON.stringify([page.jsonLd]),
    cacheControl: reader.headers.get("cache-control"),
    vary: reader.headers.get("vary"),
    staleHeaders: STALE_HEADERS.filter((name) => reader.headers.has(name)),
    bloatLeft: page.bloat.filter((text) => readerHtml.includes(text)),
  };
}

async function excludedRoute(handle, { path, why }) {
  const reader = await handle(request(path, READER_UA));
  const origin = await fetchOrigin(request(path, READER_UA));
  const status = reader.status;
  return { path, why, status, untouched: (await snapshot(reader)) === (await snapshot(origin)) };
}

async function cacheCheck(path, visitors) {
  const cache = createSharedCache(fetchOrigin);
  const handle = createDemoHandler(cache.fetch);
  const original = await (await fetchOrigin(request(path, BROWSER_UA))).text();
  const steps = [];
  for (const visitor of visitors) {
    const response = await handle(request(path, visitor === "reader" ? READER_UA : BROWSER_UA));
    const shareable = isSharedCacheable(response);
    const html = await response.text();
    const ok = visitor === "reader" ? !shareable && html.length < original.length : shareable && html === original;
    steps.push({ visitor, ok });
  }
  const stored = cache.stored(ORIGIN_URL + path);
  return {
    path,
    steps,
    storedEntries: stored.length,
    storedOriginalOnly: stored.length > 0 && stored.every((entry) => entry.text === original),
    hits: cache.stats.hits,
    misses: cache.stats.misses,
  };
}

const pct = (n) => `${(n * 100).toFixed(1)}%`;
const mark = (ok) => (ok ? "ok" : "FAIL");

function format({ enrolled, excluded, cache, ok, ms }) {
  const out = [];
  out.push("Marque demo: real core/index.mjs in front of the offline Kestrel site");
  out.push(`Reader UA: ${READER_UA}    Browser UA: Chrome 131`);
  out.push("");
  out.push("Enrolled pages (browser vs AI reader)");
  for (const p of enrolled) {
    out.push(`  ${p.path}`);
    out.push(`    bytes        browser ${p.browserBytes}  ->  reader ${p.readerBytes}   (${pct(p.reduction)} smaller)`);
    for (const f of p.facts) out.push(`    ${f.kept ? "kept" : "LOST"}         ${f.text}`);
    out.push(`    canonical    ${mark(p.canonical)}    JSON-LD intact  ${mark(p.jsonLd)}    browser untouched  ${mark(p.browserUntouched)}`);
    out.push(`    headers      Cache-Control: ${p.cacheControl}    Vary: ${p.vary}`);
    out.push(`    stale        ${p.staleHeaders.length === 0 ? "none" : p.staleHeaders.join(", ")} (headers)    ${p.bloatLeft.length === 0 ? "none" : p.bloatLeft.join(", ")} (bloat)`);
  }
  out.push("");
  out.push("Excluded pages (reader gets the origin response, byte for byte)");
  for (const r of excluded) {
    out.push(`  ${r.path.padEnd(20)} ${String(r.status).padEnd(4)} ${r.why.padEnd(24)} ${r.untouched ? "passthrough ok" : "CHANGED"}`);
  }
  out.push("");
  out.push("Shared cache behind the adapter (fresh cache per sequence)");
  for (const c of cache) {
    out.push(`  ${c.path}: ${c.steps.map((s) => `${s.visitor}${s.ok ? "" : " (FAIL)"}`).join(" -> ")}`);
    out.push(`    stored entries ${c.storedEntries}, origin HTML only: ${c.storedOriginalOnly ? "yes" : "NO"}; hits ${c.hits}, misses ${c.misses}; poisoned: ${c.storedOriginalOnly && c.steps.every((s) => s.ok) ? "no" : "YES"}`);
  }
  out.push("");
  out.push(`${ok ? "All checks passed" : "CHECKS FAILED"} in ${ms.toFixed(0)} ms. Offline, no install, no server.`);
  out.push("Try it with curl: node integration/demo.mjs --serve");
  return out.join("\n");
}

/** Run every demo check. Returns the structured result plus the printable summary. */
export async function runDemo() {
  const started = performance.now();
  const handle = createDemoHandler();
  const enrolled = [];
  for (const path of ENROLLED_PATHS) enrolled.push(await enrolledPage(handle, path));
  const excluded = [];
  for (const route of EXCLUDED_DEMO_ROUTES) excluded.push(await excludedRoute(handle, route));
  const cache = [
    await cacheCheck("/pricing", ["browser", "reader", "browser", "reader"]),
    await cacheCheck("/pricing", ["reader", "browser", "reader"]),
  ];
  const ok =
    enrolled.every((p) =>
      p.reduction > 0 && p.browserUntouched && p.facts.every((f) => f.kept) && p.canonical && p.jsonLd &&
      p.cacheControl === "private, no-store" && /\buser-agent\b/i.test(p.vary || "") &&
      p.staleHeaders.length === 0 && p.bloatLeft.length === 0) &&
    excluded.every((r) => r.untouched) &&
    cache.every((c) => c.storedOriginalOnly && c.steps.every((s) => s.ok));
  const result = { enrolled, excluded, cache, ok, ms: performance.now() - started };
  return { ...result, text: format(result) };
}

// --serve: expose the same handler on 127.0.0.1 for curl. Only ever started from the CLI.
export async function serve(port = 4173) {
  const { createServer } = await import("node:http");
  const handle = createDemoHandler();
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (name === "host" || value === undefined) continue;
        for (const v of [].concat(value)) headers.append(name, v);
      }
      const hasBody = req.method !== "GET" && req.method !== "HEAD" && chunks.length > 0;
      const response = await handle(new Request(ORIGIN_URL + req.url, {
        method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined,
      }));
      const out = {};
      for (const [name, value] of response.headers) {
        if (name !== "set-cookie") out[name] = value;
      }
      const cookies = response.headers.getSetCookie();
      if (cookies.length) out["set-cookie"] = cookies;
      res.writeHead(response.status, out);
      res.end(req.method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      res.end(`demo error: ${error.message}\n`);
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

export function parseArgs(argv) {
  const i = argv.indexOf("--serve");
  if (i === -1) return { serve: false };
  const next = argv[i + 1];
  if (next === undefined || next.startsWith("--")) return { serve: true, port: 4173 };
  const port = Number(next);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${next}`);
  return { serve: true, port };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const result = await runDemo();
  console.log(result.text);
  if (!result.ok) {
    process.exitCode = 1;
    return;
  }
  if (!args.serve) return;
  const server = await serve(args.port);
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  console.log(`
Serving the Kestrel sample site through Marque on ${base} (127.0.0.1 only, Ctrl-C to stop)
  curl -s -A "${READER_UA}" ${base}/pricing                     # compact HTML body
  curl -s -o /dev/null -D - -A "${READER_UA}" ${base}/pricing   # reader headers (GET, private, no-store)
  curl -s -A "Mozilla/5.0 Chrome/131" ${base}/pricing           # original browser HTML
  curl -si -A "${READER_UA}" ${base}/old-pricing                # 301 redirect, untouched`);
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
