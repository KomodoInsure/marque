#!/usr/bin/env node
// Marque Cloudflare Worker verifier. Node 22+ built-ins only, no dependencies.
//
//   node adapters/cloudflare/verify.mjs [--json]
//     Offline simulation (default). No network. Runs the real Worker module against
//     the offline Kestrel origin behind the shared-cache test helper and reports
//     cache isolation, content preservation, bypasses, rollback and config evidence.
//
//   node adapters/cloudflare/verify.mjs --base-url <http(s)://origin> --phase <before|on|rollback>
//                                       [--path /pricing] [--excluded-path /app] [--baseline-sha256 <hex>]
//                                       [--reader-first] [--require-cache-hit] [--json]
//                                       [--site-origin <origin> [--actions <file>] [--markdown]]
//     Explicit staging check over real HTTP. Only runs when --base-url is given.
//     --reader-first and --require-cache-hit are opt-in and valid only with --phase on:
//     --reader-first probes reader1 -> browser1 -> browser2 -> reader2 (default browser1 first);
//     --require-cache-hit additionally fails unless browser2 is a 200 HTML cf-cache-status: HIT.
//     --site-origin <origin> is the deployed MARQUE_SITE_ORIGIN, and needs one or both of these, also
//     only with --phase on: --actions <file> is the deployed MARQUE_ACTIONS as a JSON file, so that the
//     expected reader pages have them; --markdown is for a Worker with MARQUE_MARKDOWN on, and adds a
//     reader that prefers Markdown, whose answer must also be exactly core's.
//     Synthetic GET/HEAD requests only; never logs URLs, raw headers or credentials.
//
// Exit codes: 0 all required checks pass, 1 a check failed, 2 bad arguments.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { extractActions, optimize, prepareActions } from "../../core/index.mjs";
import { parseDirectives } from "../../core/policy.mjs";
import { createWorker, DEFAULT_PATHS, isTrustedActionOrigin, parseSiteOrigin } from "./index.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import { ENROLLED_PAGES, INELIGIBLE_RESPONSES, STALE_HEADERS, USER_AGENTS } from "../../integration/fixtures/cases.mjs";
import { createSharedCache } from "../../integration/test-helpers/shared-cache.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PREFERS_MARKDOWN = "text/markdown, text/html;q=0.9"; // what assistants really send
const BROWSER_UA = USER_AGENTS.browsers.Chrome;
const READER_UA = USER_AGENTS.readers["ChatGPT-User"];
const PHASES = ["before", "on", "rollback"];
// Headers a reader response must not carry in staging: core's shared-cache lifetimes and
// validators. Transport headers the edge reframes (content-length, content-encoding) are left out.
const REMOTE_STALE = [
  "etag", "last-modified", "cdn-cache-control", "cloudflare-cdn-cache-control", "vercel-cdn-cache-control",
  "surrogate-control", "edge-control", "expires", "age", "pragma",
];

// ---------------------------------------------------------------- shared helpers

class CliError extends Error {}

function recorder() {
  const checks = [];
  const check = (group, id, ok, evidence) => {
    checks.push({ group, id, ok: Boolean(ok), ...(evidence === undefined ? {} : { evidence }) });
    return Boolean(ok);
  };
  return { checks, check };
}

const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const pct = (before, after) => (before ? Math.round(((before - after) / before) * 1000) / 10 : 0);

// Directive-aware Cache-Control helpers built on core's strict RFC 9111 parser, so
// reordered (`no-store, private`), extended (`private, no-store, max-age=0`), partial
// (`private`, `no-store`) or malformed values can never slip past a check.
const hasPrivateNoStore = (cc) => {
  const d = parseDirectives(cc);
  // A shared-cache grant (`public`, `s-maxage`) alongside it would let a CDN keep the variant.
  return !d.malformed && d.names.has("private") && d.names.has("no-store") && !d.names.has("public") && !d.names.has("s-maxage");
};
const hasForbiddenCacheDirective = (cc) => {
  const d = parseDirectives(cc);
  return d.malformed || d.names.has("private") || d.names.has("no-store");
};
const isPublicOptimizableCacheControl = (cc) => {
  const d = parseDirectives(cc);
  return !d.malformed && d.names.has("public") && !["private", "no-store", "no-transform"].some((n) => d.names.has(n));
};
function sameCacheControl(a, b) {
  if (!a && !b) return true; // both absent or empty
  const x = parseDirectives(a);
  const y = parseDirectives(b);
  if (x.malformed || y.malformed) return x.malformed === y.malformed && String(a ?? "").trim() === String(b ?? "").trim();
  return isDeepStrictEqual([...x.names].sort(), [...y.names].sort());
}
const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function snap(response) {
  return {
    status: response.status,
    headers: [...response.headers],
    bytes: response.body ? new Uint8Array(await response.arrayBuffer()) : new Uint8Array(0),
  };
}

const identical = (a, b) => a.status === b.status && isDeepStrictEqual(a.headers, b.headers) && sameBytes(a.bytes, b.bytes);

function makeRequest(path, { ua, method = "GET", headers = {}, base = ORIGIN_URL } = {}) {
  const h = new Headers(headers);
  if (ua !== undefined) h.set("user-agent", ua);
  return new Request(base + path, { method, headers: h });
}

// A ctx stand-in that records passThroughOnException calls.
function makeCtx(log = []) {
  return { log, passThroughOnException: () => log.push("passThroughOnException"), waitUntil() {} };
}

// ---------------------------------------------------------------- offline mode

// Compact public pricing page with a quote form and a guest restriction, served
// by an in-memory synthetic origin. Fictional brand on a reserved domain.
const QUOTE_PATH = "/plans";
const QUOTE_FACTS = {
  annualPrice: "Pro: $240/year, billed annually.",
  guestRestriction: "Guests cannot buy: sign in to an account to purchase Pro.",
  sourceLink: '<a href="https://harrier.example/plans">official Harrier plans page</a>',
  canonical: '<link rel="canonical" href="https://harrier.example/plans">',
  form: '<form method="GET" action="/quote">',
  input: '<input id="seats" name="seats" type="number" value="5">',
  button: '<button type="submit">Get a quote</button>',
};
const QUOTE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Harrier plans</title>
  ${QUOTE_FACTS.canonical}
  <link rel="stylesheet" href="/assets/harrier.css">
  <style>.promo { color: #c00; }</style>
  <!-- internal: promo pricing experiment -->
  <script src="/assets/harrier-analytics.js" defer></script>
</head>
<body>
  <h1>Harrier plans</h1>
  <p>${QUOTE_FACTS.annualPrice}</p>
  <p>${QUOTE_FACTS.guestRestriction}</p>
  <p>Source: ${QUOTE_FACTS.sourceLink}</p>
  ${QUOTE_FACTS.form}<label for="seats">Seats</label>${QUOTE_FACTS.input}${QUOTE_FACTS.button}</form>
  <script>window.track && window.track("plans");</script>
</body>
</html>
`;

function publicHtml(html, extra = {}) {
  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300", etag: '"synthetic"', ...extra },
  });
}

function assertBloatGone(html) {
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
  return {
    noStyle: !/<style\b/i.test(html),
    noStylesheetOrPreload: !/<link\b[^>]*rel=["']?(stylesheet|preload|modulepreload)/i.test(html),
    noComments: !html.includes("<!--"),
    onlyJsonLdScripts: scripts.every((a) => /type=["']?application\/ld\+json/i.test(a)),
  };
}

const jsonLd = (html) =>
  [...html.matchAll(/<script\b[^>]*type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => JSON.parse(m[1]));

async function cacheIsolation(check) {
  const G = "cache-isolation";
  const sequences = { "browser->reader->browser": ["browser", "reader", "browser"], "reader->browser->reader": ["reader", "browser", "reader"] };
  const out = [];
  for (const path of ENROLLED_PATHS) {
    const origin = await snap(await fetchOrigin(makeRequest(path, { ua: BROWSER_UA })));
    for (const [order, visitors] of Object.entries(sequences)) {
      const cache = createSharedCache(fetchOrigin);
      const worker = createWorker({ paths: DEFAULT_PATHS, upstream: cache.fetch });
      const steps = [];
      for (const visitor of visitors) {
        const before = { ...cache.stats };
        const response = await worker.fetch(makeRequest(path, { ua: visitor === "browser" ? BROWSER_UA : READER_UA }), {}, makeCtx());
        const s = await snap(response);
        const cacheResult = cache.stats.hits > before.hits ? "HIT" : "MISS";
        const h = new Headers(s.headers);
        const step = { visitor, cache: cacheResult, status: s.status, cacheControl: h.get("cache-control"), bytes: s.bytes.length };
        const label = `${path} ${order} #${steps.length + 1} ${visitor} ${cacheResult}`;
        if (visitor === "browser") {
          check(G, `${label}: byte-identical origin HTML`, identical(s, origin), step);
        } else {
          const stale = STALE_HEADERS.filter((n) => h.has(n));
          check(G, `${label}: compact reader HTML`,
            s.status === 200 && hasPrivateNoStore(h.get("cache-control")) && /\buser-agent\b/i.test(h.get("vary") || "") &&
              stale.length === 0 && s.bytes.length < origin.bytes.length,
            { ...step, vary: h.get("vary"), staleHeadersPresent: stale });
        }
        steps.push(step);
      }
      const expected = visitors.map((_, i) => (i === 0 ? "MISS" : "HIT"));
      check(G, `${path} ${order}: cold MISS then warm HITs`, isDeepStrictEqual(steps.map((s) => s.cache), expected), { observed: steps.map((s) => s.cache) });
      const stored = cache.stored(ORIGIN_URL + path);
      const originText = new TextDecoder().decode(origin.bytes);
      check(G, `${path} ${order}: shared cache holds only the origin copy`,
        stored.length === 1 && stored[0].text === originText && !hasForbiddenCacheDirective(stored[0].headers.get("cache-control")),
        { entries: stored.length, storedBytes: stored.map((e) => new TextEncoder().encode(e.text).length), cacheControl: stored.map((e) => e.headers.get("cache-control")) });
      const readerBytes = steps.find((s) => s.visitor === "reader").bytes;
      out.push({
        path, order, steps, stats: { ...cache.stats },
        bytesBefore: origin.bytes.length, bytesAfter: readerBytes,
        savedBytes: origin.bytes.length - readerBytes, savedPercent: pct(origin.bytes.length, readerBytes),
      });
    }
  }
  return out;
}

async function contentPreservation(check) {
  const G = "content";
  const worker = createWorker({ paths: DEFAULT_PATHS, upstream: fetchOrigin });
  const out = [];
  for (const path of ENROLLED_PATHS) {
    const page = ENROLLED_PAGES[path];
    const origin = await snap(await fetchOrigin(makeRequest(path, { ua: READER_UA })));
    const s = await snap(await worker.fetch(makeRequest(path, { ua: READER_UA }), {}, makeCtx()));
    const html = new TextDecoder().decode(s.bytes);
    const h = new Headers(s.headers);
    const kept = [page.title, page.canonical, ...page.facts, ...page.planLimits, ...page.links];
    const missing = kept.filter((t) => !html.includes(t));
    const leftover = page.bloat.filter((t) => html.includes(t));
    const bloat = assertBloatGone(html);
    const stale = STALE_HEADERS.filter((n) => h.has(n));
    check(G, `${path}: title, canonical, facts, plan limits and links kept`, missing.length === 0, { kept: kept.length, missing });
    check(G, `${path}: JSON-LD kept exactly`, isDeepStrictEqual(jsonLd(html), [page.jsonLd]));
    check(G, `${path}: bloat removed`, leftover.length === 0 && Object.values(bloat).every(Boolean), { leftover, ...bloat });
    check(G, `${path}: stale headers absent`, stale.length === 0, { staleHeadersPresent: stale });
    check(G, `${path}: bytes saved`, s.bytes.length < origin.bytes.length,
      { bytesBefore: origin.bytes.length, bytesAfter: s.bytes.length, savedBytes: origin.bytes.length - s.bytes.length, savedPercent: pct(origin.bytes.length, s.bytes.length) });
    out.push({ path, bytesBefore: origin.bytes.length, bytesAfter: s.bytes.length, savedPercent: pct(origin.bytes.length, s.bytes.length) });
  }

  // Synthetic quote-form page through the real Worker.
  const synthetic = createWorker({ paths: [QUOTE_PATH], upstream: async () => publicHtml(QUOTE_HTML) });
  const s = await snap(await synthetic.fetch(makeRequest(QUOTE_PATH, { ua: READER_UA, base: "https://harrier.example" }), {}, makeCtx()));
  const html = new TextDecoder().decode(s.bytes);
  const before = new TextEncoder().encode(QUOTE_HTML).length;
  const missing = Object.entries(QUOTE_FACTS).filter(([, t]) => !html.includes(t)).map(([k]) => k);
  const bloat = assertBloatGone(html);
  check(G, `synthetic ${QUOTE_PATH}: annual price, guest restriction, source link, form/input/button kept`,
    missing.length === 0 && hasPrivateNoStore(new Headers(s.headers).get("cache-control")), { missing });
  check(G, `synthetic ${QUOTE_PATH}: scripts, styles, comments stripped and bytes shrink`,
    Object.values(bloat).every(Boolean) && !html.includes("harrier-analytics") && s.bytes.length < before,
    { ...bloat, bytesBefore: before, bytesAfter: s.bytes.length, savedPercent: pct(before, s.bytes.length) });
  out.push({ path: `synthetic ${QUOTE_PATH}`, bytesBefore: before, bytesAfter: s.bytes.length, savedPercent: pct(before, s.bytes.length) });
  return out;
}

async function bypasses(check) {
  const G = "bypass";
  // Each case: the request, and the upstream that answers it. The Worker's answer
  // must equal a direct call to that upstream byte for byte (status, headers, body).
  const editedPricing = (edit) => async (request) => {
    const origin = await fetchOrigin(new Request(request.url, { method: request.method }));
    const headers = new Headers(origin.headers);
    for (const n of edit.remove || []) headers.delete(n);
    for (const [n, v] of Object.entries(edit.set || {})) headers.set(n, v);
    return new Response(origin.body, { status: edit.status ?? origin.status, headers });
  };
  const fixture = (id) => INELIGIBLE_RESPONSES.find((c) => c.id === id);
  const MALFORMED = '<!doctype html><html><head><title>Kestrel pricing</title></head><body><p>Starter is $19/seat/mo on every plan.</p><script>var unclosed = "';
  const cases = [
    { id: "HEAD /pricing", path: "/pricing", method: "HEAD" },
    { id: "query string /pricing?plan=team", path: "/pricing?plan=team" },
    { id: "Cookie", path: "/pricing", headers: { cookie: "kestrel_session=abc" } },
    { id: "Authorization", path: "/pricing", headers: { authorization: "Bearer dummy" } },
    { id: "RSC: 1", path: "/pricing", headers: { rsc: "1" } },
    { id: "origin Cache-Control: private", path: "/pricing", upstream: editedPricing({ set: { "cache-control": "private" } }) },
    { id: "origin Cache-Control: no-store", path: "/pricing", upstream: editedPricing({ set: { "cache-control": "no-store" } }) },
    { id: "origin Cache-Control: public, private (fixture)", path: "/pricing", upstream: editedPricing(fixture("private")) },
    { id: "origin Cache-Control: public, no-store (fixture)", path: "/pricing", upstream: editedPricing(fixture("no-store")) },
    { id: "/account (private + Set-Cookie)", path: "/account" },
    { id: "excluded /app (JS shell)", path: "/app" },
    { id: "excluded /pricing-estimator (CSS-hidden prices)", path: "/pricing-estimator" },
    { id: "excluded /old-pricing (301 not followed)", path: "/old-pricing" },
    { id: "malformed unclosed HTML falls back to original", path: "/pricing", upstream: async () => publicHtml(MALFORMED) },
    { id: "origin HTTP 500 HTML", path: "/pricing", upstream: editedPricing({ status: 500 }) },
    { id: 'malformed request Cache-Control: ext="unclosed, no-transform', path: "/pricing", headers: { "cache-control": 'ext="unclosed, no-transform' } },
  ];
  for (const c of cases) {
    const upstream = c.upstream ?? fetchOrigin;
    const worker = createWorker({ paths: DEFAULT_PATHS, upstream });
    const req = () => makeRequest(c.path, { ua: READER_UA, method: c.method, headers: c.headers });
    const got = await snap(await worker.fetch(req(), {}, makeCtx()));
    const want = await snap(await upstream(req()));
    const h = new Headers(got.headers);
    check(G, `${c.id}: untouched origin response`, identical(got, want),
      { status: got.status, cacheControl: h.get("cache-control"), bytes: got.bytes.length, ...(h.has("location") ? { redirectNotFollowed: true } : {}) });
  }

  // Upstream failure: passThroughOnException is armed before anything can throw.
  for (const [label, ua] of [["reader", READER_UA], ["browser", BROWSER_UA]]) {
    const log = [];
    const worker = createWorker({ paths: DEFAULT_PATHS, upstream: async () => { log.push("upstream"); throw new Error("synthetic upstream failure"); } });
    let rejected = false;
    try {
      await worker.fetch(makeRequest("/pricing", { ua }), {}, makeCtx(log));
    } catch {
      rejected = true;
    }
    check(G, `upstream throws (${label}): passThroughOnException armed first`,
      rejected && isDeepStrictEqual(log, ["passThroughOnException", "upstream"]), { order: log, rejected });
  }

  // A throwing or rejecting onDecision observer never changes what is served.
  const plain = await snap(await createWorker({ upstream: fetchOrigin }).fetch(makeRequest("/pricing", { ua: READER_UA }), {}, makeCtx()));
  let calls = 0;
  for (const [label, onDecision] of [
    ["throws", () => { calls++; throw new Error("observer"); }],
    ["rejects", async () => { calls++; throw new Error("observer"); }],
  ]) {
    const s = await snap(await createWorker({ upstream: fetchOrigin, onDecision }).fetch(makeRequest("/pricing", { ua: READER_UA }), {}, makeCtx()));
    check(G, `onDecision ${label}: serving unchanged`, identical(s, plain), { bytes: s.bytes.length });
  }
  check(G, "onDecision throwing + rejecting observers each invoked exactly once", calls === 2, { calls });

  // Happy path: a normal observer gets exactly one plain 4-key core snapshot.
  const seen = [];
  const spied = await snap(await createWorker({ upstream: fetchOrigin, onDecision: (d) => { seen.push(d); } })
    .fetch(makeRequest("/pricing", { ua: READER_UA }), {}, makeCtx()));
  const d = seen[0];
  const keys = d && typeof d === "object" ? Object.keys(d).sort() : [];
  check(G, "onDecision spy: called once with { outcome, reason, bytesBefore, bytesAfter } only",
    seen.length === 1 && Object.getPrototypeOf(d) === Object.prototype &&
      isDeepStrictEqual(keys, ["bytesAfter", "bytesBefore", "outcome", "reason"]) &&
      d.outcome === "optimized" && d.reason === "optimized" &&
      Number.isInteger(d.bytesAfter) && d.bytesAfter > 0 && d.bytesBefore > d.bytesAfter && identical(spied, plain),
    { calls: seen.length, keys, outcome: d?.outcome ?? null, reason: d?.reason ?? null, bytesBefore: d?.bytesBefore ?? null, bytesAfter: d?.bytesAfter ?? null });
  return { onDecisionInvokedByCore: calls === 2 && seen.length === 1 };
}

// Active -> disabled on ONE shared cache: the compact reader variant must never be
// stored or reused, and the facts and form action must agree across every state.
async function activeToDisabled(check, { label, path, base, upstream, enrolled, facts }) {
  const G = "rollback";
  const origin = await snap(await upstream(makeRequest(path, { ua: BROWSER_UA, base })));
  const originText = new TextDecoder().decode(origin.bytes);
  const out = [];
  const disables = [
    { id: 'env.MARQUE_PATHS="off"', paths: enrolled, env: { MARQUE_PATHS: "off" } },
    { id: "createWorker({ paths: [] })", paths: [], env: {} },
  ];
  for (const d of disables) {
    const cache = createSharedCache(upstream);
    const active = createWorker({ paths: enrolled, upstream: cache.fetch });
    const disabled = createWorker({ paths: d.paths, upstream: cache.fetch });
    const step = async (worker, env, ua) => {
      const hits = cache.stats.hits;
      const sn = await snap(await worker.fetch(makeRequest(path, { ua, base }), env, makeCtx()));
      return { ...sn, cache: cache.stats.hits > hits ? "HIT" : "MISS", text: new TextDecoder().decode(sn.bytes) };
    };
    const aBrowser = await step(active, {}, BROWSER_UA);
    const aReader = await step(active, {}, READER_UA);
    const dReader = await step(disabled, d.env, READER_UA);
    const dBrowser = await step(disabled, d.env, BROWSER_UA);
    const cc = (x) => new Headers(x.headers).get("cache-control");
    const id = `${label} active -> ${d.id} (same shared cache)`;
    check(G, `${id}: active browser origin, active reader compact`,
      identical(aBrowser, origin) && hasPrivateNoStore(cc(aReader)) && aReader.bytes.length < origin.bytes.length,
      { activeReaderBytes: aReader.bytes.length, originBytes: origin.bytes.length, activeReaderCacheControl: cc(aReader) });
    check(G, `${id}: fresh reader and browser get byte-identical origin HTML`,
      identical(dReader, origin) && identical(dBrowser, origin),
      { readerCache: dReader.cache, browserCache: dBrowser.cache, readerBytes: dReader.bytes.length, cacheControl: cc(dReader) });
    const stored = cache.stored(base + path);
    check(G, `${id}: shared cache holds only the single origin entry`,
      stored.length === 1 && stored[0].text === originText, { entries: stored.length, stats: { ...cache.stats } });
    const missing = [["active browser", aBrowser], ["active reader", aReader], ["disabled reader", dReader]]
      .flatMap(([who, r]) => facts.filter((f) => !r.text.includes(f)).map((f) => `${who}: ${f}`));
    check(G, `${id}: facts and form action consistent across states`, missing.length === 0, { facts: facts.length, missing });
    out.push({ page: label, disable: d.id, steps: [aBrowser, aReader, dReader, dBrowser].map((r, i) => `${["activeBrowser", "activeReader", "disabledReader", "disabledBrowser"][i]}:${r.cache}:${r.bytes.length}B`) });
  }
  return out;
}

async function rollback(check) {
  const G = "rollback";
  const pricing = ENROLLED_PAGES["/pricing"];
  const transitions = [
    ...(await activeToDisabled(check, {
      label: "/pricing", path: "/pricing", base: ORIGIN_URL, upstream: fetchOrigin, enrolled: DEFAULT_PATHS,
      facts: [pricing.title, pricing.canonical, ...pricing.facts, ...pricing.planLimits, ...pricing.links],
    })),
    ...(await activeToDisabled(check, {
      label: `synthetic ${QUOTE_PATH}`, path: QUOTE_PATH, base: "https://harrier.example",
      upstream: async () => publicHtml(QUOTE_HTML), enrolled: [QUOTE_PATH], facts: Object.values(QUOTE_FACTS),
    })),
  ];
  const uas = { Chrome: BROWSER_UA, ...USER_AGENTS.readers };
  const variants = [
    { id: "createWorker({ paths: [] })", worker: createWorker({ paths: [], upstream: fetchOrigin }), env: {} },
    { id: 'env.MARQUE_PATHS="off"', worker: createWorker({ upstream: fetchOrigin }), env: { MARQUE_PATHS: "off" } },
    { id: 'env.MARQUE_PATHS="/*"', worker: createWorker({ upstream: fetchOrigin }), env: { MARQUE_PATHS: "/*" } },
  ];
  for (const v of variants) {
    for (const path of ENROLLED_PATHS) {
      const results = [];
      for (const [label, ua] of Object.entries(uas)) {
        const got = await snap(await v.worker.fetch(makeRequest(path, { ua }), v.env, makeCtx()));
        const want = await snap(await fetchOrigin(makeRequest(path, { ua })));
        const cc = new Headers(got.headers).get("cache-control");
        results.push({ ua: label, ok: identical(got, want) && cc === "public, max-age=300", cacheControl: cc, bytes: got.bytes.length });
      }
      check(G, `${v.id} ${path}: Chrome + all readers get exact origin HTML`, results.every((r) => r.ok), results);
    }
  }
  // Operator note, not a check: an empty MARQUE_PATHS is "unset", so defaults apply.
  const s = await snap(await createWorker({ upstream: fetchOrigin }).fetch(makeRequest("/pricing", { ua: READER_UA }), { MARQUE_PATHS: "" }, makeCtx()));
  return { transitions, emptyMarquePathsIsRollback: !hasForbiddenCacheDirective(new Headers(s.headers).get("cache-control")) };
}

// One site-configured action on a synthetic page. Marque describes it and never calls it. The
// page carries script weight, as real ones do, because an action has to fit in what is saved.
const ACTIONS_SITE = "https://harrier.example";
const ACTIONS_PATH = "/products";
const ACTIONS_ENDPOINT = "/api/availability";
const ACTIONS = [{
  path: ACTIONS_PATH,
  title: "Check availability",
  endpoint: ACTIONS_ENDPOINT,
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
  ],
}];

const ACTIONS_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Products</title>
  <script>${"window.state = 1;".repeat(200)}</script>
</head>
<body>
  <h1>Products</h1>
  <p>Standing desks start at $399 with pickup at either store.</p>
</body>
</html>
`;

// Configured actions, then env.MARQUE_ACTIONS="[]", on ONE Worker and ONE shared cache.
async function configuredActions(check) {
  const G = "actions";
  const upstream = async () => publicHtml(ACTIONS_HTML);
  const cache = createSharedCache(upstream);
  const worker = createWorker({ paths: [ACTIONS_PATH], upstream: cache.fetch });
  const plainWorker = createWorker({ paths: [ACTIONS_PATH], upstream });
  const on = { MARQUE_ACTIONS: JSON.stringify(ACTIONS), MARQUE_SITE_ORIGIN: ACTIONS_SITE, MARQUE_MARKDOWN: "true" };
  const off = { ...on, MARQUE_ACTIONS: "[]" };
  const { MARQUE_ACTIONS: _, ...never } = on;
  const visit = async (w, env, ua, accept) => {
    const s = await snap(await w.fetch(makeRequest(ACTIONS_PATH, { ua, headers: { accept }, base: ACTIONS_SITE }), env, makeCtx()));
    return { ...s, h: new Headers(s.headers), text: new TextDecoder().decode(s.bytes) };
  };
  const HTML = "text/html";
  const MARKDOWN = "text/markdown";
  const origin = await snap(await upstream());
  const endpoints = (html) => extractActions(html, { url: ACTIONS_SITE + ACTIONS_PATH }).actions.map((action) => action.endpoint);
  const isPrivate = (s) => hasPrivateNoStore(s.h.get("cache-control")) && s.bytes.length < origin.bytes.length;

  const browser = await visit(worker, on, BROWSER_UA, HTML);
  const html = await visit(worker, on, READER_UA, HTML);
  const markdown = await visit(worker, on, READER_UA, MARKDOWN);
  check(G, "active: browser gets byte-identical origin HTML", identical(browser, origin), { bytes: browser.bytes.length });
  check(G, "active: compact reader HTML has the configured action, private and smaller than the original",
    isPrivate(html) && endpoints(html.text).includes(ACTIONS_SITE + ACTIONS_ENDPOINT), { bytes: html.bytes.length, originBytes: origin.bytes.length });
  check(G, "active: reader Markdown has the configured action, private and smaller than the original",
    isPrivate(markdown) && /^text\/markdown\b/.test(markdown.h.get("content-type") || "") && markdown.text.includes(`GET ${ACTIONS_SITE}${ACTIONS_ENDPOINT}`),
    { bytes: markdown.bytes.length, originBytes: origin.bytes.length });

  const offHtml = await visit(worker, off, READER_UA, HTML);
  const offMarkdown = await visit(worker, off, READER_UA, MARKDOWN);
  const offBrowser = await visit(worker, off, BROWSER_UA, HTML);
  check(G, 'MARQUE_ACTIONS="[]": reader HTML and Markdown equal a Worker that never had actions',
    identical(offHtml, await visit(plainWorker, never, READER_UA, HTML)) && identical(offMarkdown, await visit(plainWorker, never, READER_UA, MARKDOWN)),
    { htmlBytes: offHtml.bytes.length, markdownBytes: offMarkdown.bytes.length });
  check(G, 'MARQUE_ACTIONS="[]": browser gets byte-identical origin HTML', identical(offBrowser, origin), { bytes: offBrowser.bytes.length });
  const stored = cache.stored(ACTIONS_SITE + ACTIONS_PATH);
  check(G, "active -> [] on the same shared cache: it holds only the single origin entry",
    stored.length === 1 && stored[0].text === new TextDecoder().decode(origin.bytes), { entries: stored.length, stats: { ...cache.stats } });
  return {
    path: ACTIONS_PATH, originBytes: origin.bytes.length,
    active: { htmlBytes: html.bytes.length, markdownBytes: markdown.bytes.length },
    disabled: { htmlBytes: offHtml.bytes.length, markdownBytes: offMarkdown.bytes.length },
  };
}

/**
 * Lean wrangler.toml guard (not a TOML parser): strips `#` comments outside double-
 * or single-quoted strings, then rejects any `*`, any singular `route =`, and any bare string inside
 * `routes = [...]`; every route must be exact and the set must equal DEFAULT_PATHS.
 * @param {string} tomlText
 * @param {string} [baseDir] directory `main` is resolved against
 */
export function inspectWranglerConfig(tomlText, baseDir = here) {
  const live = String(tomlText).split("\n").map((line) => {
    let q = null; // open quote char; '...' literal strings have no escapes
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q === '"' && c === "\\") i++;
      else if (q) { if (c === q) q = null; }
      else if (c === '"' || c === "'") q = c;
      else if (c === "#") return line.slice(0, i);
    }
    return line;
  }).join("\n");
  const arrays = [...live.matchAll(/^\s*routes\s*=\s*\[([^\]]*)\]/gm)].map((m) => m[1]);
  const bareRoutes = arrays.flatMap((a) => [...a.replace(/\{[^}]*\}/g, "").matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]));
  const routes = [...[...live.matchAll(/\bpattern\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => m[1] ?? m[2]), ...bareRoutes];
  const routePaths = routes.map((p) => (p.includes("/") ? p.slice(p.indexOf("/")) : p));
  const marquePaths = [...live.matchAll(/\bMARQUE_PATHS\s*=\s*"([^"]*)"/g)].map((m) => m[1]);
  const main = /^\s*main\s*=\s*"([^"]+)"/m.exec(live)?.[1] ?? null;
  const mainPath = main && resolve(baseDir, main);
  const date = /^\s*compatibility_date\s*=\s*"([^"]+)"/m.exec(live)?.[1] ?? null;
  const checks = {
    noWildcard: !live.includes("*") && routes.every((p) => !p.includes("*")),
    noSingularRoute: !/^\s*route\s*=/m.test(live),
    noBareStringRoutes: bareRoutes.length === 0,
    routesEqualDefaultPaths: routes.length > 0 && isDeepStrictEqual([...routePaths].sort(), [...DEFAULT_PATHS].sort()),
    marquePathsNoWildcard: marquePaths.every((v) => !v.includes("*")),
    mainExists: Boolean(mainPath) && dirname(mainPath) === resolve(baseDir) && existsSync(mainPath),
    compatibilityDateValid: /^\d{4}-\d{2}-\d{2}$/.test(date ?? "") && new Date(`${date}T00:00:00Z`).toISOString().startsWith(date),
  };
  return { ok: Object.values(checks).every(Boolean), checks, routes: routes.length, bareRoutes: bareRoutes.length, routePaths, marquePathsSet: marquePaths.length > 0, main, compatibilityDate: date };
}

function config(check) {
  const G = "config";
  const r = inspectWranglerConfig(readFileSync(join(here, "wrangler.toml"), "utf8"));
  check(G, "wrangler.toml has no wildcards anywhere in live config", r.checks.noWildcard, { routes: r.routes });
  check(G, "wrangler.toml has no singular `route =` and no bare string routes", r.checks.noSingularRoute && r.checks.noBareStringRoutes, { bareRoutes: r.bareRoutes });
  check(G, "wrangler.toml routes equal DEFAULT_PATHS exactly", r.checks.routesEqualDefaultPaths, { routePaths: r.routePaths, defaultPaths: [...DEFAULT_PATHS] });
  check(G, "DEFAULT_PATHS equal the Kestrel ENROLLED_PATHS", isDeepStrictEqual([...DEFAULT_PATHS], ENROLLED_PATHS));
  check(G, "MARQUE_PATHS (if set) has no wildcards", r.checks.marquePathsNoWildcard, { set: r.marquePathsSet });
  check(G, "wrangler.toml main points to an existing file in adapters/cloudflare/", r.checks.mainExists, { main: r.main });
  check(G, "wrangler.toml compatibility_date is a valid YYYY-MM-DD", r.checks.compatibilityDateValid, { compatibilityDate: r.compatibilityDate });
}

export async function runOfflineVerify() {
  const { checks, check } = recorder();
  const cache = await cacheIsolation(check);
  const content = await contentPreservation(check);
  const bypass = await bypasses(check);
  const roll = await rollback(check);
  const actions = await configuredActions(check);
  config(check);
  const failed = checks.filter((c) => !c.ok).length;
  return {
    mode: "offline-simulation",
    note: "Local simulation: real Worker module, offline Kestrel origin, in-memory shared cache. Not live Cloudflare CDN evidence.",
    ok: failed === 0,
    summary: { passed: checks.length - failed, failed, total: checks.length },
    evidence: { cache, content, ...bypass, ...roll, actions },
    checks,
  };
}

// ---------------------------------------------------------------- staging mode

function validPath(p) {
  return typeof p === "string" && p.startsWith("/") && !p.startsWith("//") && !/[*?#\s\\]/.test(p);
}

/** The JSON in the --actions file. Neither the path nor the content is ever repeated in a message. */
function readActionsFile(file) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch {
    throw new CliError("--actions file cannot be read");
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CliError("--actions file is not valid UTF-8");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CliError("--actions file is not valid JSON");
  }
}

export function parseArgs(argv) {
  const opts = { json: false, help: false, readerFirst: false, requireCacheHit: false, markdown: false, baseUrl: undefined, phase: undefined, path: "/pricing", excludedPath: "/app", baselineSha256: undefined, actions: undefined, siteOrigin: undefined };
  const flags = { "--json": "json", "--help": "help", "-h": "help", "--reader-first": "readerFirst", "--require-cache-hit": "requireCacheHit", "--markdown": "markdown" };
  const valued = { "--base-url": "baseUrl", "--phase": "phase", "--path": "path", "--excluded-path": "excludedPath", "--baseline-sha256": "baselineSha256", "--actions": "actions", "--site-origin": "siteOrigin" };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let value;
    const eq = arg.indexOf("=");
    if (arg.startsWith("--") && eq !== -1) [arg, value] = [arg.slice(0, eq), arg.slice(eq + 1)];
    if (Object.hasOwn(flags, arg)) {
      if (value !== undefined) throw new CliError(`${arg} takes no value`);
      opts[flags[arg]] = true;
      continue;
    }
    const key = valued[arg];
    if (!key) throw new CliError("unknown argument (see --help)");
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new CliError(`${arg} needs a value`);
    }
    opts[key] = value;
  }
  if (opts.help) return opts;
  const staging = opts.baseUrl !== undefined;
  if (!staging) {
    if (opts.phase !== undefined || opts.baselineSha256 !== undefined || argv.some((a) => /^--(path|excluded-path)(=|$)/.test(a)))
      throw new CliError("--phase, --path, --excluded-path and --baseline-sha256 need --base-url");
    if (opts.readerFirst || opts.requireCacheHit)
      throw new CliError("--reader-first and --require-cache-hit need --base-url and --phase on");
    if (opts.actions !== undefined || opts.siteOrigin !== undefined || opts.markdown)
      throw new CliError("--actions, --site-origin and --markdown need --base-url and --phase on");
    return { ...opts, mode: "offline" };
  }
  if (opts.actions !== undefined) opts.actions = readActionsFile(opts.actions);
  return { ...opts, ...validateStagingInput(opts), mode: "remote" };
}

/**
 * Shared by parseArgs and runStagingVerify, so direct callers get the same guard.
 * Throws a CliError (never echoing the value) or returns the normalised input.
 */
function validateStagingInput({ baseUrl, phase, path = "/pricing", excludedPath = "/app", baselineSha256, readerFirst = false, requireCacheHit = false, markdown = false, actions, siteOrigin }) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new CliError("--base-url is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CliError("--base-url must use http: or https:");
  if (url.username || url.password) throw new CliError("--base-url must not contain credentials");
  if (url.pathname !== "/" || url.search || url.hash) throw new CliError("--base-url must be an origin only (no path, query or fragment)");
  if (!PHASES.includes(phase)) throw new CliError(`--phase is required: one of ${PHASES.join(", ")}`);
  for (const [flag, value] of [["--path", path], ["--excluded-path", excludedPath]])
    if (!validPath(value)) throw new CliError(`${flag} must start with a single / and contain no *, ?, #, backslash or whitespace`);
  if (baselineSha256 !== undefined && !(typeof baselineSha256 === "string" && /^[0-9a-f]{64}$/i.test(baselineSha256)))
    throw new CliError("--baseline-sha256 must be exactly 64 hex characters");
  if (typeof readerFirst !== "boolean") throw new CliError("--reader-first must be a boolean flag");
  if (typeof requireCacheHit !== "boolean") throw new CliError("--require-cache-hit must be a boolean flag");
  if ((readerFirst || requireCacheHit) && phase !== "on")
    throw new CliError("--reader-first and --require-cache-hit are only valid with --phase on");
  if (typeof markdown !== "boolean") throw new CliError("--markdown must be a boolean flag");
  if ((actions !== undefined || siteOrigin !== undefined || markdown) && phase !== "on")
    throw new CliError("--actions, --site-origin and --markdown are only valid with --phase on");
  return {
    baseUrl: url.origin, phase, path, excludedPath, baselineSha256: baselineSha256?.toLowerCase(), readerFirst, requireCacheHit, markdown,
    ...validateSiteInput(actions, siteOrigin, markdown, path),
  };
}

/** The --actions list as core prepares it, and the --site-origin that it and --markdown need. Undefined when not given. */
function validateSiteInput(actions, siteOrigin, markdown, path) {
  if (actions === undefined && siteOrigin === undefined && !markdown) return { actions, siteOrigin };
  if (siteOrigin === undefined) throw new CliError("--actions and --markdown need --site-origin");
  if (actions === undefined && !markdown) throw new CliError("--site-origin needs --actions or --markdown");
  if (!isTrustedActionOrigin(siteOrigin))
    throw new CliError("--site-origin must be an exact https origin, or http on localhost, 127.0.0.1 or [::1]");
  if (actions === undefined) return { actions, siteOrigin: parseSiteOrigin(siteOrigin) };
  let prepared;
  try {
    prepared = prepareActions(actions);
  } catch {
    throw new CliError("--actions is not a valid list of actions");
  }
  try {
    // The file may cover pages other than --path, and all of them are enrolled where it is deployed.
    prepared = prepareActions(prepared, { paths: [...new Set([path, ...prepared.actions.map((action) => action.path)])] });
  } catch {
    throw new CliError("--actions has an endpoint that is --path");
  }
  return { actions: prepared, siteOrigin: parseSiteOrigin(siteOrigin) };
}

const essenceOf = (headers) => (headers.get("content-type") || "").split(";")[0].trim().toLowerCase() || null;
const variesOn = (vary, name) => (vary || "").toLowerCase().split(",").some((token) => token.trim() === name);

async function probe(fetchImpl, origin, label, path, { ua, method = "GET", headers = {}, search = "" }, timeoutMs) {
  const target = new URL(path, origin);
  target.search = search;
  if (target.origin !== origin) throw new Error("path escaped the base origin");
  try {
    const response = await fetchImpl(target, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": ua, accept: "text/html", ...headers },
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    const h = response.headers;
    return {
      label, method, status: response.status,
      contentType: essenceOf(h),
      cacheControl: h.get("cache-control"), vary: h.get("vary"),
      cfCacheStatus: h.get("cf-cache-status"), age: h.get("age"),
      staleHeadersPresent: REMOTE_STALE.filter((n) => h.has(n)),
      bytes: bytes.length, _body: bytes, _headers: [...h], _location: h.get("location"),
    };
  } catch (error) {
    // Error name/code only: messages can echo the target URL.
    return { label, method, error: error?.name === "TimeoutError" ? "timeout" : error?.cause?.code || error?.name || "error", _body: new Uint8Array(0) };
  }
}

const html200 = (r) => !r.error && r.status === 200 && r.contentType === "text/html";
const statusIn = (r, lo, hi) => !r.error && r.status >= lo && r.status < hi;
// cf-cache-status values that show a reader response came out of the edge cache.
const READER_CACHED_STATUSES = new Set(["HIT", "REVALIDATED", "STALE"]);
const isReaderCached = (r) => READER_CACHED_STATUSES.has((r.cfCacheStatus || "").toUpperCase());

/**
 * What the Worker should serve a reader for this page: run the real core.optimize()
 * on the browser response (fetch() already decoded the body, so transport framing
 * headers are dropped). A stripped/poisoned copy, a stub with nothing to remove,
 * non-HTML or non-public input comes back unchanged, i.e. not optimizable.
 * With a `siteOrigin`, core gets `actions`, `markdown` and the page's real public URL,
 * as in the Worker. `accept` is what the reader sent, which decides the format.
 */
async function deriveExpectedOptimization(browserProbe, path, { actions, siteOrigin, markdown = false } = {}, accept = "text/html") {
  const none = { optimizable: false, bytes: null, contentType: null };
  if (browserProbe.error || !browserProbe._headers) return none;
  try {
    const headers = new Headers(browserProbe._headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    const originRes = new Response(browserProbe._body, { status: browserProbe.status, headers });
    const url = (siteOrigin ?? "https://verify.invalid") + path;
    const request = new Request(url, { headers: { "user-agent": READER_UA, accept } });
    const options = siteOrigin ? { url, ...(actions ? { actions } : {}), ...(markdown ? { markdown } : {}) } : {};
    const result = await optimize(request, originRes, [path], options);
    if (result === originRes) return none;
    return { optimizable: true, bytes: new Uint8Array(await result.arrayBuffer()), contentType: essenceOf(result.headers) };
  } catch {
    return none;
  }
}

const shrinks = (expected, browser) => expected.optimizable && expected.bytes.length > 0 && expected.bytes.length < browser.bytes;
const baselineOf = (browser) => (!browser.error ? { bytes: browser.bytes, sha256: sha256Hex(browser._body) } : null);

export async function runStagingVerify({ fetchImpl = globalThis.fetch, timeoutMs = 10_000, ...input }) {
  const { baseUrl, phase, path, excludedPath, baselineSha256, readerFirst, requireCacheHit, markdown, actions, siteOrigin } = validateStagingInput(input);
  const { checks, check } = recorder();
  const G = `remote-${phase}`;
  const get = (label, p, o) => probe(fetchImpl, baseUrl, label, p, o, timeoutMs);
  const B = { ua: BROWSER_UA };
  const R = { ua: READER_UA };
  const observations = [];
  let cdnCacheProof;
  let baseline;
  let actionsReport;
  const checkBaseline = (browser) => {
    if (baselineSha256 !== undefined)
      check(G, `${browser.label}: body matches --baseline-sha256`, !browser.error && baseline?.sha256 === baselineSha256, { sha256: baseline?.sha256 ?? null });
  };

  if (phase === "before" || phase === "rollback") {
    const browser = await get("browser", path, B);
    const reader = await get("reader", path, R);
    observations.push(browser, reader);
    check(G, "browser and reader: 200 HTML", html200(browser) && html200(reader));
    check(G, "browser public optimizable cache-control; reader not private/no-store and the same",
      isPublicOptimizableCacheControl(browser.cacheControl) && !hasForbiddenCacheDirective(reader.cacheControl) &&
        sameCacheControl(browser.cacheControl, reader.cacheControl),
      { browser: browser.cacheControl, reader: reader.cacheControl });
    check(G, "browser and reader bodies identical", !browser.error && !reader.error && sameBytes(browser._body, reader._body),
      { browserBytes: browser.bytes, readerBytes: reader.bytes });
    const expected = await deriveExpectedOptimization(browser, path);
    check(G, "browser is optimizable original HTML (not already stripped/poisoned)", shrinks(expected, browser),
      { optimizable: expected.optimizable, browserBytes: browser.bytes ?? null, expectedReaderBytes: expected.bytes?.length ?? null });
    baseline = baselineOf(browser);
    checkBaseline(browser);
  } else {
    // Labels never change; only the network order of the first two samples does.
    let b1, r1;
    if (readerFirst) {
      r1 = await get("reader1", path, R);
      b1 = await get("browser1", path, B);
    } else {
      b1 = await get("browser1", path, B);
      r1 = await get("reader1", path, R);
    }
    const b2 = await get("browser2", path, B);
    const r2 = await get("reader2", path, R);
    const head = await get("head", path, { ...R, method: "HEAD" });
    const headBrowser = await get("headBrowser", path, { ...B, method: "HEAD" });
    const query = await get("query", path, { ...R, search: "?marque_probe=1" });
    const queryBrowser = await get("queryBrowser", path, { ...B, search: "?marque_probe=1" });
    const excluded = await get("excluded", excludedPath, R);
    const excludedBrowser = await get("excludedBrowser", excludedPath, B);
    const cookie = await get("cookie", path, { ...R, headers: { cookie: "marque_probe=1" } });
    const cookieBrowser = await get("cookieBrowser", path, { ...B, headers: { cookie: "marque_probe=1" } });
    const rsc = await get("rsc", path, { ...R, headers: { rsc: "1" } });
    const rscBrowser = await get("rscBrowser", path, { ...B, headers: { rsc: "1" } });
    const readerMarkdown = markdown ? await get("readerMarkdown", path, { ...R, headers: { accept: PREFERS_MARKDOWN } }) : null;
    // observations keep the actual network order.
    observations.push(...(readerFirst ? [r1, b1] : [b1, r1]), b2, r2, head, headBrowser, query, queryBrowser, excluded, excludedBrowser, cookie, cookieBrowser, rsc, rscBrowser, ...(readerMarkdown ? [readerMarkdown] : []));

    for (const b of [b1, b2])
      check(G, `${b.label}: 200 HTML, public optimizable cache-control`, html200(b) && isPublicOptimizableCacheControl(b.cacheControl), { cacheControl: b.cacheControl });
    check(G, "browser1 and browser2 byte-identical (no poisoning)", !b1.error && !b2.error && sameBytes(b1._body, b2._body), { b1: b1.bytes, b2: b2.bytes });
    const expected = await deriveExpectedOptimization(b1, path, { actions, siteOrigin, markdown });
    const expectedMarkdown = markdown ? await deriveExpectedOptimization(b1, path, { actions, siteOrigin, markdown }, PREFERS_MARKDOWN) : null;
    if (actions) {
      // Core leaves an action out when the page has no room for it. That is a correct answer,
      // so it is reported and not failed, but the operator has to see it.
      const changes = async (withActions, accept) => {
        const plain = await deriveExpectedOptimization(b1, path, { siteOrigin, markdown }, accept);
        return withActions.optimizable && !(plain.optimizable && sameBytes(plain.bytes, withActions.bytes));
      };
      actionsReport = {
        forPath: actions.actions.filter((action) => action.path === path).length,
        changeReaderHtml: await changes(expected),
        ...(markdown ? { markdownContentType: expectedMarkdown.contentType, changeReaderMarkdown: await changes(expectedMarkdown, PREFERS_MARKDOWN) } : {}),
      };
    }
    check(G, "browser origin page is optimizable and shrinks under core.optimize()", shrinks(expected, b1),
      { optimizable: expected.optimizable, browserBytes: b1.bytes ?? null, expectedReaderBytes: expected.bytes?.length ?? null });
    check(G, "reader1 and reader2 byte-identical", !r1.error && !r2.error && sameBytes(r1._body, r2._body), { r1: r1.bytes, r2: r2.bytes });
    for (const r of [r1, r2]) {
      check(G, `${r.label}: not a visible edge cache hit (HIT/REVALIDATED/STALE)`, !r.error && !isReaderCached(r), { cfCacheStatus: r.cfCacheStatus ?? null });
      check(G, `${r.label}: compact private reader HTML equal to core.optimize(browser HTML)`,
        html200(r) && hasPrivateNoStore(r.cacheControl) && /\buser-agent\b/i.test(r.vary || "") && (!markdown || variesOn(r.vary, "accept")) &&
          r.staleHeadersPresent?.length === 0 && !isReaderCached(r) && expected.optimizable && sameBytes(r._body, expected.bytes),
        {
          status: r.status, cacheControl: r.cacheControl, vary: r.vary, staleHeadersPresent: r.staleHeadersPresent, cfCacheStatus: r.cfCacheStatus ?? null,
          bytes: r.bytes, expectedBytes: expected.bytes?.length ?? null, browserBytes: b1.bytes,
          savedBytes: (b1.bytes ?? 0) - (r.bytes ?? 0), savedPercent: pct(b1.bytes ?? 0, r.bytes ?? 0),
        });
    }

    if (readerMarkdown) {
      const r = readerMarkdown;
      const nosniff = !r.error && new Headers(r._headers).get("x-content-type-options")?.trim().toLowerCase() === "nosniff";
      check(G, "readerMarkdown: not a visible edge cache hit (HIT/REVALIDATED/STALE)", !r.error && !isReaderCached(r), { cfCacheStatus: r.cfCacheStatus ?? null });
      check(G, "readerMarkdown: private and equal to core.optimize(browser HTML) for a reader that prefers Markdown (--markdown)",
        !r.error && r.status === 200 && hasPrivateNoStore(r.cacheControl) && variesOn(r.vary, "user-agent") && variesOn(r.vary, "accept") &&
          r.staleHeadersPresent.length === 0 && !isReaderCached(r) && expectedMarkdown.optimizable && r.contentType === expectedMarkdown.contentType &&
          (r.contentType !== "text/markdown" || nosniff) && sameBytes(r._body, expectedMarkdown.bytes),
        {
          status: r.status, contentType: r.contentType, expectedContentType: expectedMarkdown.contentType, nosniff, cacheControl: r.cacheControl, vary: r.vary,
          staleHeadersPresent: r.staleHeadersPresent, cfCacheStatus: r.cfCacheStatus ?? null, bytes: r.bytes, expectedBytes: expectedMarkdown.bytes?.length ?? null,
        });
    }

    const pair = (r, ref) => ({ status: r.status ?? null, refStatus: ref.status ?? null, cacheControl: r.cacheControl ?? null, refCacheControl: ref.cacheControl ?? null, bytes: r.bytes ?? null, refBytes: ref.bytes ?? null });
    const sameAsBrowser = (r, ref) => statusIn(ref, 200, 400) && !r.error && r.status === ref.status && sameBytes(r._body, ref._body) && sameCacheControl(r.cacheControl, ref.cacheControl);
    const keepsPublic = (r, ref) => hasForbiddenCacheDirective(ref.cacheControl) || !hasForbiddenCacheDirective(r.cacheControl);
    check(G, "excluded path: same 2xx/3xx response as a browser (status, body, cache-control, redirect target)",
      sameAsBrowser(excluded, excludedBrowser) && excluded._location === excludedBrowser._location,
      { ...pair(excluded, excludedBrowser), sameLocation: excluded._location === excludedBrowser._location });
    check(G, "HEAD: same 2xx/3xx as a browser HEAD, empty body, not private/no-store, same cache-control",
      statusIn(headBrowser, 200, 400) && !head.error && head.status === headBrowser.status && head.bytes === 0 && headBrowser.bytes === 0 &&
        !hasForbiddenCacheDirective(head.cacheControl) && sameCacheControl(head.cacheControl, headBrowser.cacheControl),
      pair(head, headBrowser));
    check(G, "query bypass: same as browser with the same query, not private/no-store",
      sameAsBrowser(query, queryBrowser) && !hasForbiddenCacheDirective(query.cacheControl), pair(query, queryBrowser));
    check(G, "cookie bypass: same as browser with the same cookie",
      sameAsBrowser(cookie, cookieBrowser) && keepsPublic(cookie, cookieBrowser), pair(cookie, cookieBrowser));
    check(G, "rsc bypass: same as browser with RSC: 1 (status, content-type, body, cache-control)",
      sameAsBrowser(rsc, rscBrowser) && rsc.contentType === rscBrowser.contentType && keepsPublic(rsc, rscBrowser),
      { ...pair(rsc, rscBrowser), contentType: rsc.contentType ?? null, refContentType: rscBrowser.contentType ?? null });

    baseline = baselineOf(b1);
    checkBaseline(b1);
    const s1 = (b1.cfCacheStatus || "").toUpperCase();
    const s2 = (b2.cfCacheStatus || "").toUpperCase();
    // Only a HIT on browser2 proves a warm shared copy (MISS/EXPIRED/REVALIDATED/HIT -> HIT).
    // A Worker-generated response may carry no cf-cache-status, or NONE/UNKNOWN, even when
    // its fetch() subrequest hit the edge cache: those say nothing about the edge cache.
    const silent = new Set(["", "NONE", "UNKNOWN"]);
    cdnCacheProof = s2 === "HIT" ? "observed-hit" : silent.has(s1) && silent.has(s2) ? "unobserved" : "observed-no-hit";
    // Opt-in: demand a genuine repeat browser HIT. Every check above still runs, so a cached
    // reader, poisoned browser, baseline mismatch or bypass failure still fails on its own.
    if (requireCacheHit)
      check(G, "browser2: genuine repeat browser 200 HTML with cf-cache-status: HIT (--require-cache-hit)",
        !b1.error && !b2.error && html200(b2) && isPublicOptimizableCacheControl(b2.cacheControl) && sameBytes(b1._body, b2._body) && s2 === "HIT",
        { browser1CfCacheStatus: b1.cfCacheStatus ?? null, browser2CfCacheStatus: b2.cfCacheStatus ?? null, cdnCacheProof });
  }

  const failed = checks.filter((c) => !c.ok).length;
  return {
    mode: "remote-http",
    phase,
    originRedacted: true,
    note:
      'cdnCacheProof describes the Cloudflare edge cache for the upstream original (browser1/browser2), not the Worker-transformed reader response: "observed-hit" needs browser2 to carry cf-cache-status: HIT. ' +
      "A Worker-generated response may omit cf-cache-status or send NONE/UNKNOWN even when its fetch() subrequest used the edge cache; " +
      'those (and local workerd or a direct origin) stay "unobserved". Repeated requests alone do not prove warm edge caching without an observed HIT.' +
      " An observed HIT on browser2 proves a warm shared browser copy on the repeat request, not a cold-cache start: HIT alone is not cold-cache proof." +
      (phase === "on"
        ? " Reader responses fail conservatively on a visible cache hit (cf-cache-status HIT/REVALIDATED/STALE); an absent, NONE or UNKNOWN status is not proof that no reader variant was cached."
        : ""),
    ok: failed === 0,
    summary: { passed: checks.length - failed, failed, total: checks.length },
    ...(cdnCacheProof ? { cdnCacheProof } : {}),
    ...(baseline !== undefined ? { baseline } : {}),
    ...(actionsReport ? { actions: actionsReport } : {}),
    observations: observations.map((o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith("_")))),
    checks,
  };
}

// ---------------------------------------------------------------- CLI

const USAGE = `usage: verify.mjs [--json]
       verify.mjs --base-url <http(s)://origin> --phase <before|on|rollback> [--path /pricing] [--excluded-path /app] [--baseline-sha256 <64-hex>] [--reader-first] [--require-cache-hit] [--site-origin <origin> [--actions <file>] [--markdown]] [--json]`;

function render(report) {
  const lines = [`mode: ${report.mode}${report.phase ? ` (phase: ${report.phase}, origin redacted)` : ""}`];
  if (report.note) lines.push(report.note);
  let group;
  for (const c of report.checks) {
    if (c.group !== group) lines.push(`\n[${(group = c.group)}]`);
    lines.push(`  ${c.ok ? "PASS" : "FAIL"} ${c.id}${c.ok ? "" : ` ${JSON.stringify(c.evidence ?? {})}`}`);
  }
  const ev = report.evidence;
  if (ev) {
    lines.push("\n[evidence]");
    for (const c of ev.cache)
      lines.push(`  ${c.path} ${c.order}: ${c.steps.map((s) => `${s.visitor}:${s.cache}:${s.bytes}B`).join(" -> ")} | stats hits=${c.stats.hits} misses=${c.stats.misses} stores=${c.stats.stores} | ${c.bytesBefore}B -> ${c.bytesAfter}B (-${c.savedBytes}B, ${c.savedPercent}%)`);
    for (const c of ev.content) lines.push(`  ${c.path}: ${c.bytesBefore}B -> ${c.bytesAfter}B (${c.savedPercent}% saved)`);
    for (const t of ev.transitions) lines.push(`  ${t.page} active -> ${t.disable}: ${t.steps.join(" -> ")}`);
    const { actions: a } = ev;
    lines.push(`  synthetic ${a.path} with an action: HTML ${a.active.htmlBytes}B, Markdown ${a.active.markdownBytes}B -> MARQUE_ACTIONS="[]": HTML ${a.disabled.htmlBytes}B, Markdown ${a.disabled.markdownBytes}B (original ${a.originBytes}B)`);
    lines.push(`  core invoked onDecision: ${ev.onDecisionInvokedByCore}`);
    lines.push(`  empty MARQUE_PATHS acts as rollback: ${ev.emptyMarquePathsIsRollback} (use a non-path value such as "off", or paths: [], to disable)`);
  }
  if (report.observations) {
    lines.push("\n[observations]");
    for (const o of report.observations)
      lines.push(`  ${o.label} ${o.method}: ${o.error ? `error=${o.error}` : `${o.status} ${o.contentType} cc=${JSON.stringify(o.cacheControl)} cf-cache-status=${o.cfCacheStatus ?? "-"} ${o.bytes}B`}`);
  }
  if (report.cdnCacheProof) lines.push(`\ncdnCacheProof: ${report.cdnCacheProof}`);
  if (report.actions) {
    const { forPath, changeReaderHtml, changeReaderMarkdown, markdownContentType } = report.actions;
    lines.push(`\nactions: ${forPath} for this path, ${changeReaderHtml ? "present in" : "NOT in"} the expected reader HTML`);
    if (changeReaderMarkdown !== undefined)
      lines.push(`actions: ${changeReaderMarkdown ? "present in" : "NOT in"} the expected answer to a reader that prefers Markdown (${markdownContentType ?? "the original"})`);
  }
  if (report.baseline !== undefined)
    lines.push(`\nbaseline: ${report.baseline ? `${report.baseline.bytes}B sha256=${report.baseline.sha256} (pin with --baseline-sha256)` : "unavailable"}`);
  lines.push(`\n${report.ok ? "OK" : "FAILED"}: ${report.summary.passed}/${report.summary.total} checks passed`);
  return lines.join("\n");
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, fetchImpl } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    stderr.write(`verify: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  const report = opts.mode === "remote"
    ? await runStagingVerify({ ...opts, ...(fetchImpl ? { fetchImpl } : {}) })
    : await runOfflineVerify();
  stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${render(report)}\n`);
  return report.ok ? 0 : 1;
}

const invokedDirectly = (() => {
  try {
    return process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exitCode = await main();
