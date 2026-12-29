// Tests for verify-pilot.mjs: the offline rehearsal, real loopback HTTP phases, wire and
// decoded byte measurement, a mismatch matrix where each fault must fail its own check,
// event reconciliation, protected previews, and zero leakage of rejected or sensitive values.
// Node 22+ built-ins only. No external network: every socket goes to 127.0.0.1.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";

import { validateEvent } from "../../analytics/schema.mjs";
import { aggregateStream } from "../../cli/report.mjs";
import { DEFAULT_MAX_BYTES, isReader, optimizeHtml, UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";
import { READER_FAMILIES, readerFamily } from "../../core/reader.mjs";
import { createSharedCache } from "../../integration/test-helpers/shared-cache.mjs";
import { createHandleRequest } from "./index.mjs";
import { findStaticSource } from "./prebuilt.mjs";
import { compileHasValue, HANDLER_ONLY_HEADERS, MISSING_HEADERS, READER_UA_VALUE } from "./rewrites.mjs";
import {
  createFetchTransport, createNodeTransport, DEFAULT_CONTROL_PATH, DEFAULT_PATH, deriveExpectations, eventsFitPlan, FIXTURES, main, parseArgs,
  PHASES, PilotError, planProbes, QA_TAG, QA_USER_AGENTS, REHEARSAL_LIMITATIONS, runPilotVerify,
} from "./verify-pilot.mjs";

const SCRIPT = fileURLToPath(new URL("./verify-pilot.mjs", import.meta.url));
const ORIGIN = "https://preview-abc123.vercel.app";
const HTML = { originalHtml: FIXTURES.originalHtml, controlHtml: FIXTURES.controlHtml };
const ORIGINAL = Buffer.from(FIXTURES.originalHtml);
const CONTROL = Buffer.from(FIXTURES.controlHtml);
const COMPACT = Buffer.from(optimizeHtml(FIXTURES.originalHtml)); // computed without verify-pilot.mjs
const READERS_ROUND_1 = READER_FAMILIES.map((f) => `reader-${f.toLowerCase()}-1`);

// ---------------------------------------------------------------- helpers

function sink() {
  let text = "";
  return { write(chunk) { text += chunk; return true; }, get text() { return text; } };
}

async function runMain(argv, io = {}) {
  const stdout = sink();
  const stderr = sink();
  return { code: await main(argv, { stdout, stderr, ...io }), stdout: stdout.text, stderr: stderr.text };
}

/** Async child process: the loopback server lives in this one. */
function runCli(args, nodeArgs = []) {
  return new Promise((resolve) => {
    execFile(process.execPath, [...nodeArgs, SCRIPT, ...args], { timeout: 30_000, encoding: "utf8", maxBuffer: 1 << 24 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr });
    });
  });
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "marque-pilot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A build output directory holding both pages, as Astro lays them out. */
function staticDir(t) {
  const dir = tempDir(t);
  for (const [path, html] of [[DEFAULT_PATH, ORIGINAL], [DEFAULT_CONTROL_PATH, CONTROL]]) {
    mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, path, "index.html"), html);
  }
  return dir;
}

/** Names a request by what makes it special, without using the verifier's own plan. */
function kindOf(request) {
  const { pathname, search } = new URL(request.url);
  const ua = request.headers.get("user-agent");
  const who = isReader(ua) ? "reader" : ua.includes("OAI-SearchBot") ? "crawler-search" : ua.includes("GPTBot") ? "crawler-training" : "browser";
  if (pathname !== DEFAULT_PATH) return `control-${who}`;
  if (request.method === "HEAD") return `head-${who}`;
  if (search) return "query";
  if (request.headers.has("cookie")) return "cookie";
  if (request.headers.has("x-preview")) return "unsafe-header-routed";
  if (request.headers.has("if-range")) return "unsafe-header-handler";
  if (request.headers.has("cache-control")) return "no-transform";
  return who === "reader" ? readerFamily(ua) : who;
}

/**
 * The pilot site behind the real adapter model and one shared cache. `mutate(kind, reply, n)`
 * edits the nth reply of a kind, like a misconfigured edge would; `reply.body` is decoded.
 */
function createSite({ phase = "before", mutate, analytics = true } = {}) {
  const site = { phase, mutate, seen: [], events: [] };
  const cache = createSharedCache(async (request) => {
    const body = { [DEFAULT_PATH]: ORIGINAL, [DEFAULT_CONTROL_PATH]: CONTROL }[new URL(request.url).pathname];
    if (!body) return new Response("nope", { status: 404 });
    return new Response(request.method === "HEAD" ? null : body, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=0, must-revalidate", etag: '"origin"' },
    });
  });
  const upstream = async (request) => {
    const { hits } = cache.stats;
    const response = await cache.fetch(request);
    response.headers.set("x-vercel-cache", cache.stats.hits > hits ? "HIT" : "MISS");
    return response;
  };
  const sink = { onEvent: (event) => { site.events.push(event); }, environment: "test" };
  const marque = createHandleRequest({ paths: [DEFAULT_PATH], upstream, analytics: analytics ? sink : undefined });
  site.respond = async (request) => {
    const kind = kindOf(request);
    site.seen.push({ kind, method: request.method, url: request.url, headers: request.headers });
    const response = await (site.phase === "on" ? marque : upstream)(request);
    const reply = { status: response.status, headers: new Headers(response.headers), body: Buffer.from(await response.arrayBuffer()) };
    await site.mutate?.(kind, reply, site.seen.filter((s) => s.kind === kind).length);
    return reply;
  };
  return site;
}

const CODERS = { gzip: gzipSync, br: brotliCompressSync, deflate: deflateSync, identity: (b) => b, "gzip, br": (b) => brotliCompressSync(gzipSync(b)) };

/** Encode a reply for the wire. A HEAD keeps its (normally empty) body as it is. */
function encode(reply, coding, method) {
  if (method === "HEAD" || coding === "identity") return reply.body;
  reply.headers.set("content-encoding", coding);
  return CODERS[coding](reply.body);
}

/** An injected transport that calls the site in-process and returns raw wire bytes. */
const inProcess = (site, coding = "gzip") => async ({ url, method, headers }) => {
  const reply = await site.respond(new Request(url, { method, headers }));
  return { status: reply.status, rawBody: encode(reply, coding, method), headers: reply.headers };
};

/** The same site over real HTTP on 127.0.0.1. */
async function listen(t, site, { coding = "gzip", chunked = false } = {}) {
  const server = createServer(async (req, res) => {
    const { host, connection, ...headers } = req.headers;
    const reply = await site.respond(new Request(`http://${host}${req.url}`, { method: req.method, headers }));
    const body = encode(reply, coding, req.method);
    if (!chunked) reply.headers.set("content-length", req.method === "HEAD" ? "4321" : String(body.length));
    res.writeHead(reply.status, Object.fromEntries(reply.headers));
    if (req.method === "HEAD") return res.end();
    for (let i = 0; i < body.length; i += 200) res.write(body.subarray(i, i + 200));
    res.end();
  });
  const reached = { connections: 0 };
  server.on("connection", () => { reached.connections++; });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address();
  return { origin: `http://127.0.0.1:${port}`, port, reached };
}

const verify = (site, options = {}) => runPilotVerify({ baseUrl: ORIGIN, phase: site.phase, ...HTML, transport: inProcess(site), ...options });
const failures = (report) => report.checks.filter((c) => !c.ok);
const failedIds = (report) => [...new Set(failures(report).map((c) => c.id))].sort();
const failedProbes = (report, id) => failures(report).filter((c) => c.id === id).flatMap((c) => c.probes);
const probe = (report, id) => report.probes.find((p) => p.id === id);
const explain = (report) => JSON.stringify(failures(report), null, 1);

const COMMON_SECRETS = ["http:", "https:", "127.0.0.1", "localhost", "preview-abc123", "marque_qa", "<html", "<!DOCTYPE", "<h1", "Guide coverage", "pilot.example"];
function assertNoLeak(text, secrets = []) {
  for (const secret of [...COMMON_SECRETS, ...secrets]) assert.ok(!text.toLowerCase().includes(String(secret).toLowerCase()), `leaked ${secret}`);
}

// ---------------------------------------------------------------- user agents and plan

describe("pilot: synthetic requests", () => {
  test("every supported product has a tagged UA that core and the rewrite rule both match", () => {
    const rule = compileHasValue(READER_UA_VALUE);
    assert.deepEqual(Object.keys(QA_USER_AGENTS.readers), [...READER_FAMILIES]);
    for (const [family, ua] of Object.entries(QA_USER_AGENTS.readers)) {
      assert.ok(ua.includes(QA_TAG) && isReader(ua) && rule.test(ua), family);
      assert.equal(readerFamily(ua), family);
    }
    assert.match(QA_USER_AGENTS.searchCrawler, /OAI-SearchBot\//);
    assert.match(QA_USER_AGENTS.trainingCrawler, /GPTBot\//);
    for (const ua of [QA_USER_AGENTS.browser, QA_USER_AGENTS.searchCrawler, QA_USER_AGENTS.trainingCrawler]) assert.ok(ua.includes(QA_TAG) && !isReader(ua) && !rule.test(ua), ua);
  });

  test("browsers bracket every product in strict alternation, for 1 to 5 rounds", async () => {
    const expected = await deriveExpectations({ originalHtml: ORIGINAL, controlHtml: CONTROL });
    for (let rounds = 1; rounds <= 5; rounds++) {
      const plan = planProbes({ phase: "on", rounds, expected });
      const interleaved = plan.slice(0, 6 * rounds + 1).map((p) => p.readerFamily ?? p.kind);
      assert.deepEqual(interleaved, ["browser", ...Array(rounds).fill(READER_FAMILIES.flatMap((f) => [f, "browser"])).flat()]);
      assert.equal(plan.length, 6 * rounds + 13);
      assert.deepEqual(plan.map((p) => p.seq), plan.map((_, i) => i + 1));
      assert.equal(new Set(plan.map((p) => p.id)).size, plan.length);
    }
  });

  test("sends only GET and HEAD, one made-up cookie, no credentials, and an unsafe header on each side of the routing cap", async () => {
    const site = createSite({ phase: "on" });
    const report = await verify(site);
    assert.ok(report.ok, explain(report));
    assert.equal(site.seen.length, 25);
    assert.deepEqual([...new Set(site.seen.map((s) => s.method))].sort(), ["GET", "HEAD"]);
    assert.ok(site.seen.every((s) => s.headers.get("user-agent").includes(QA_TAG)));
    for (const { headers } of site.seen) {
      for (const name of ["authorization", "proxy-authorization", "x-vercel-protection-bypass", "x-vercel-set-bypass-cookie"]) assert.ok(!headers.has(name), name);
      assert.ok(![...headers.keys()].some((name) => name.startsWith("cf-access-")));
    }
    const cookies = site.seen.filter((s) => s.headers.has("cookie"));
    assert.deepEqual(cookies.map((s) => [s.kind, s.headers.get("cookie"), isReader(s.headers.get("user-agent"))]), [["cookie", "marque_qa=1", true]]);
    assert.deepEqual(site.seen.flatMap((s) => UNSAFE_REQUEST_HEADERS.filter((h) => s.headers.has(h))), ["cookie", "x-preview", "if-range"]);
    assert.ok(MISSING_HEADERS.includes("x-preview") && HANDLER_ONLY_HEADERS.includes("if-range"));
    assert.deepEqual(site.seen.slice(-5).map((s) => s.kind), ["crawler-search", "crawler-training", "control-browser", "control-reader", "control-browser"]);
    // The plan names the request, and the report never says what it carried.
    assert.deepEqual([probe(report, "cookie").kind, probe(report, "cookie").sha256Match, probe(report, "cookie").headers.cookie], ["cookie", true, undefined]);
    assertNoLeak(JSON.stringify(report));
  });
});

// ---------------------------------------------------------------- offline rehearsal

describe("pilot: offline rehearsal", () => {
  test("runs before, on and rollback on the synthetic fixtures and passes", async () => {
    const report = await runPilotVerify();
    assert.ok(report.ok, explain(report));
    assert.deepEqual([report.mode, report.inputs], ["offline-rehearsal", "synthetic-fixtures"]);
    assert.deepEqual(Object.keys(report.phases), [...PHASES]);
    for (const phase of Object.values(report.phases)) assert.ok(phase.ok && phase.originRedacted, phase.phase);
    assert.equal(report.expected.control.wouldOptimize, true);
    assert.deepEqual(report.checks.slice(-3).map((c) => c.id),
      ["on-without-analytics-serves-the-same", "production-report-excludes-pilot-events", "test-report-reconciles-compact-events"]);
    // This model turns cookie and x-preview away in routing, so 3 of the 5 possible originals are recorded.
    assert.deepEqual(report.events, {
      emittedWithAnalytics: 9, emittedWithoutAnalytics: 0,
      productionReport: { requests: 0, excludedByEnvironment: 9 },
      testReport: { compact: 6, original: 3, errors: 0, htmlBytesBefore: 6 * ORIGINAL.length, htmlBytesAfter: 6 * COMPACT.length },
    });
    const compact = probe(report.phases.on, READERS_ROUND_1[0]);
    assert.deepEqual([compact.size.decodedBytes, compact.size.wireBytesSource], [COMPACT.length, "raw-stream"]);
    assert.ok(compact.size.wireBytes < compact.size.decodedBytes);
  });

  test("the CLI default exits 0 with every way to reach the network disabled", async () => {
    const block = "import net from 'node:net';import dns from 'node:dns';const no=()=>{console.error('NETWORK USED');process.exit(99)};net.Socket.prototype.connect=no;dns.lookup=no;globalThis.fetch=no;";
    const run = await runCli(["--json"], ["--import", `data:text/javascript,${encodeURIComponent(block)}`]);
    assert.equal(run.code, 0, run.stderr);
    assert.equal(run.stderr, "");
    assert.equal(JSON.parse(run.stdout).ok, true);
    assertNoLeak(run.stdout);
    const human = await runCli([]);
    assert.equal(human.code, 0);
    assert.match(human.stdout, /^mode: offline-rehearsal \(synthetic-fixtures\)$/m);
    assert.match(human.stdout, /^OK: (\d+)\/\1 checks passed$/m);
    assertNoLeak(human.stdout);
  });

  test("the report, the text output and --help all state what the offline model leaves out", async () => {
    const flat = (text) => text.replace(/\s+/g, " ");
    const report = await runPilotVerify({ rounds: 1 });
    assert.deepEqual(report.limitations, REHEARSAL_LIMITATIONS);
    for (const fact of ["createHandleRequest", "synthetic gzip framing", "config.json", "CDN cache", "TLS", "Deployment Protection", "static Astro artifact", "fewer original events"])
      assert.ok(REHEARSAL_LIMITATIONS.some((text) => text.includes(fact)), fact);
    for (const argv of [[], ["--help"]]) {
      const { stdout } = await runMain(argv);
      for (const text of REHEARSAL_LIMITATIONS) assert.ok(flat(stdout).includes(text), `${argv}: ${text}`);
    }
  });

  test("rehearses with real build files when given", async (t) => {
    const run = await runMain(["--static-dir", staticDir(t), "--rounds=1", "--json"]);
    assert.equal(run.code, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert.deepEqual([report.inputs, report.phases.on.rounds, report.phases.on.probes.length], ["build-inputs", 1, 19]);
  });

  test("the module is a plain 0644 script that reads no environment variables", () => {
    assert.equal(statSync(SCRIPT).mode & 0o111, 0);
    assert.doesNotMatch(readFileSync(SCRIPT, "utf8"), /process\.env|\benv\b\s*\./);
  });
});

// ---------------------------------------------------------------- build inputs

describe("pilot: build inputs", () => {
  test("expected hashes come from the real core.optimize() output", async () => {
    const report = await verify(createSite({ phase: "on" }));
    const { original, compact, control } = report.expected;
    assert.deepEqual([original.bytes, compact.bytes, control.bytes], [ORIGINAL.length, COMPACT.length, CONTROL.length]);
    assert.equal(probe(report, READERS_ROUND_1[0]).decodedSha256, compact.sha256);
    assert.equal(compact.savedBytes, ORIGINAL.length - COMPACT.length);
  });

  test("a live check needs both build inputs, and sends nothing without them", async (t) => {
    const site = createSite();
    const dir = staticDir(t);
    const file = join(dir, DEFAULT_PATH, "index.html");
    for (const extra of [[], ["--original-file", file], ["--control-file", file]]) {
      const run = await runMain(["--base-url", ORIGIN, "--phase", "before", ...extra], { transport: inProcess(site) });
      assert.equal(run.code, 2);
      assert.match(run.stderr, /build inputs are required/);
      assert.equal(run.stdout, "");
    }
    assert.equal(site.seen.length, 0);
    const files = ["--original-file", file, "--control-file", join(dir, DEFAULT_CONTROL_PATH, "index.html")];
    assert.equal((await runMain(["--base-url", ORIGIN, "--phase", "before", ...files], { transport: inProcess(site) })).code, 0);
  });

  test("a build input core cannot shrink fails clearly", async () => {
    const plain = "<!DOCTYPE html><html><head><title>t</title></head><body><p>Nothing here can be removed at all.</p></body></html>";
    await assert.rejects(verify(createSite(), { originalHtml: plain }), (e) => e instanceof PilotError && /does not shrink .* no_change/.test(e.message));
    await assert.rejects(verify(createSite(), { originalHtml: "<html><script>" }), /core reason: malformed_html/);
  });

  test("--static-dir refuses symlinks, directories and missing pages without naming them", async (t) => {
    const outside = join(tempDir(t), "secret-name.html");
    writeFileSync(outside, ORIGINAL);
    const linkedFile = staticDir(t);
    rmSync(join(linkedFile, DEFAULT_PATH, "index.html"));
    symlinkSync(outside, join(linkedFile, DEFAULT_PATH, "index.html"));
    const linkedDir = staticDir(t);
    rmSync(join(linkedDir, "glossary"), { recursive: true });
    symlinkSync(join(staticDir(t), "glossary"), join(linkedDir, "glossary"));
    const notAFile = staticDir(t);
    rmSync(join(notAFile, DEFAULT_PATH, "index.html"));
    mkdirSync(join(notAFile, DEFAULT_PATH, "index.html"));
    for (const dir of [linkedFile, linkedDir, notAFile, tempDir(t), join(tempDir(t), "absent")]) {
      const run = await runMain(["--static-dir", dir]);
      assert.equal(run.code, 2);
      assert.match(run.stderr, /--static-dir/);
      assert.ok(!run.stderr.includes(dir) && !run.stderr.includes("secret-name"), run.stderr);
    }
    const run = await runMain(["--original-file", tmpdir(), "--control-file", outside]);
    assert.equal(run.code, 2);
    assert.match(run.stderr, /^verify-pilot: --original-file is not a readable/);
  });

  // A second page that core can also shrink, so picking the wrong file shows up as a wrong hash.
  const DECOY = Buffer.from(FIXTURES.originalHtml.replace("</main>", "<p>Decoy page.</p></main>"));
  const LIMITS = { "docs/limits.html": CONTROL };
  function layout(t, files) {
    const dir = tempDir(t);
    for (const [name, html] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, name)), { recursive: true });
      writeFileSync(join(dir, name), html);
    }
    return dir;
  }
  const rehearse = (dir, path, ...extra) => runMain(["--static-dir", dir, "--path", path, "--control-path", "/docs/limits", "--rounds=1", "--json", ...extra]);

  for (const [name, path, files, source, control = "docs/limits.html"] of [
    ["/pricing is pricing/index.html", "/pricing", { "pricing/index.html": ORIGINAL }, "pricing/index.html"],
    ["/pricing is pricing.html when there is no pricing folder", "/pricing", { "pricing.html": ORIGINAL }, "pricing.html"],
    ["/pricing is pricing.html when the folder has no index.html", "/pricing", { "pricing.html": ORIGINAL, "pricing/team/index.html": DECOY }, "pricing.html"],
    ["/pricing prefers pricing/index.html to pricing.html", "/pricing", { "pricing/index.html": ORIGINAL, "pricing.html": DECOY }, "pricing/index.html"],
    ["/docs/guide prefers docs/guide/index.html", "/docs/guide", { "docs/guide/index.html": ORIGINAL, "docs/guide.html": DECOY }, "docs/guide/index.html"],
    ["the control path follows the same order", "/pricing", { "pricing.html": ORIGINAL, "docs/limits/index.html": CONTROL, "docs/limits.html": DECOY }, "pricing.html", "docs/limits/index.html"],
    ["/pricing/ is pricing/index.html", "/pricing/", { "pricing/index.html": ORIGINAL, "pricing.html": DECOY }, "pricing/index.html"],
    ["/ is index.html", "/", { "index.html": ORIGINAL, "index/index.html": DECOY }, "index.html"],
  ]) {
    test(`--static-dir: ${name}`, async (t) => {
      const dir = layout(t, { ...LIMITS, ...files });
      assert.deepEqual([findStaticSource(dir, path), findStaticSource(dir, "/docs/limits")], [join(dir, source), join(dir, control)], "the build picks the same files");
      const run = await rehearse(dir, path);
      assert.equal(run.code, 0, run.stdout + run.stderr);
      const { expected, inputs } = JSON.parse(run.stdout);
      const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
      assert.deepEqual([inputs, expected.original.pathname, expected.original.sha256, expected.control.sha256], ["build-inputs", path, hash(ORIGINAL), hash(CONTROL)]);
    });
  }

  test("--static-dir: an empty pricing folder does not hide pricing.html", async (t) => {
    const dir = layout(t, { ...LIMITS, "pricing.html": ORIGINAL });
    mkdirSync(join(dir, "pricing"));
    assert.equal((await rehearse(dir, "/pricing")).code, 0);
  });

  test("--static-dir fails closed on a bad first match, even next to a good pricing.html", async (t) => {
    const outside = layout(t, { "secret-name/index.html": ORIGINAL });
    const target = join(outside, "secret-name", "index.html");
    const both = { ...LIMITS, "pricing.html": ORIGINAL };
    const link = (dir, name, to) => { mkdirSync(dirname(join(dir, name)), { recursive: true }); symlinkSync(to, join(dir, name)); };
    const cases = {
      "no fallback for /pricing/": ["/pricing/", both, () => {}],
      "index.html links outside": ["/pricing", both, (dir) => link(dir, "pricing/index.html", target)],
      "index.html links to the good page": ["/pricing", both, (dir) => link(dir, "pricing/index.html", join(dir, "pricing.html"))],
      "index.html is a dangling link": ["/pricing", both, (dir) => link(dir, "pricing/index.html", join(outside, "absent"))],
      "the pricing folder is a link": ["/pricing", both, (dir) => link(dir, "pricing", dirname(target))],
      "a parent folder is a link": ["/guides/pricing", LIMITS, (dir) => link(dir, "guides", layout(t, { "pricing/index.html": ORIGINAL }))],
      "index.html is empty": ["/pricing", { ...both, "pricing/index.html": "" }, () => {}],
      "index.html is too large": ["/pricing", { ...both, "pricing/index.html": Buffer.alloc(2 * DEFAULT_MAX_BYTES + 1, "x") }, () => {}],
      "pricing.html is a link": ["/pricing", LIMITS, (dir) => link(dir, "pricing.html", target)],
      "pricing.html is a folder": ["/pricing", { ...LIMITS, "pricing.html/index.html": ORIGINAL }, () => {}],
      "nothing matches": ["/pricing", LIMITS, () => {}],
      "the control page is a link next to a good one": ["/pricing", both, (dir) => link(dir, "docs/limits/index.html", target)],
    };
    for (const [name, [path, files, change]] of Object.entries(cases)) {
      const dir = layout(t, files);
      change(dir);
      const run = await rehearse(dir, path);
      assert.deepEqual([run.code, run.stdout], [2, ""], name);
      assert.match(run.stderr, /^verify-pilot: the --static-dir page for an enrolled or control path is .+\n$/, name);
      for (const secret of [dir, outside, "secret-name", "pricing", "limits", "guides"]) assert.ok(!run.stderr.includes(secret), `${name}: ${run.stderr}`);
      await assert.rejects(runPilotVerify({ staticDir: dir, path, controlPath: "/docs/limits" }), PilotError, name);
    }
  });

  test("explicit files and in-memory HTML still win over --static-dir, and the default paths are unchanged", async (t) => {
    assert.deepEqual([DEFAULT_PATH, DEFAULT_CONTROL_PATH], ["/coverage/", "/glossary/aggregate-limit/"]);
    const sizes = ({ original, control }) => [original.pathname, original.bytes, control.pathname, control.bytes];
    const defaults = await runPilotVerify({ staticDir: staticDir(t), rounds: 1 });
    assert.deepEqual(sizes(defaults.expected), [DEFAULT_PATH, ORIGINAL.length, DEFAULT_CONTROL_PATH, CONTROL.length]);

    // Both static pages are unusable here, so a pass proves that neither was read.
    const files = layout(t, { "a.html": ORIGINAL, "b.html": CONTROL });
    const dir = layout(t, { "pricing/index.html": "", "pricing.html": DECOY, "docs/limits/index.html": "" });
    const run = await rehearse(dir, "/pricing", "--original-file", join(files, "a.html"), "--control-file", join(files, "b.html"));
    assert.equal(run.code, 0, run.stderr);
    const wanted = ["/pricing", ORIGINAL.length, "/docs/limits", CONTROL.length];
    assert.deepEqual(sizes(JSON.parse(run.stdout).expected), wanted);
    const inMemory = await runPilotVerify({ staticDir: dir, originalFile: join(dir, "absent"), path: "/pricing", controlPath: "/docs/limits", rounds: 1, ...HTML });
    assert.deepEqual(sizes(inMemory.expected), wanted);
  });
});

// ---------------------------------------------------------------- live phases over loopback

describe("pilot: real HTTP on loopback", () => {
  test("before, on and rollback pass end to end against build files, with events that reconcile", async (t) => {
    const dir = staticDir(t);
    const site = createSite();
    const { origin, port } = await listen(t, site, { coding: "br" });
    for (const phase of PHASES) {
      site.phase = phase;
      site.events.length = 0;
      const args = ["--base-url", origin, "--phase", phase, "--static-dir", dir, ...(phase === "on" ? ["--require-cache-hit"] : [])];
      const run = await runMain([...args, "--json"], { allowLoopback: true });
      assert.equal(run.code, 0, run.stdout + run.stderr);
      const report = JSON.parse(run.stdout);
      assert.deepEqual([report.mode, report.phase, report.cacheProof, report.protectedPreviewDetected], ["remote-http", phase, "observed-hit", false]);

      const { reconciliation: r } = report;
      const compact = [...READER_FAMILIES, ...READER_FAMILIES].map((family) => [family, "compact", "optimized", ORIGINAL.length, COMPACT.length]);
      const originals = ["unsafe_request_header", "query_string", "request_no_transform"].map((reason) => [READER_FAMILIES[0], "original", reason, null, null]);
      assert.deepEqual(site.events.map((e) => [e.reader, e.result, e.reason, e.htmlBytesBefore, e.htmlBytesAfter]), phase === "on" ? [...compact, ...originals] : []);
      const { expectedCompactEvents, expectedOriginalEventsRange: { min, max } } = r.whenAnalyticsEnabled;
      const count = (result) => site.events.filter((e) => e.result === result).length;
      assert.deepEqual([count("compact"), count("error")], [expectedCompactEvents.total, 0]);
      assert.ok(count("original") >= min && count("original") <= max);
      for (const event of site.events) {
        assert.ok(validateEvent(event).ok);
        assert.equal(event.environment, r.expectedEnvironment);
        const at = Date.parse(event.ts);
        assert.ok(at >= Math.floor(Date.parse(r.startedAtUtc) / 1000) * 1000 && at <= Date.parse(r.finishedAtUtc), "inside the run window");
      }
      assertNoLeak(run.stdout, [`:${port}`]);
      const human = await runMain(args, { allowLoopback: true });
      assert.equal(human.code, 0);
      assertNoLeak(human.stdout, [`:${port}`]);
    }
  });

});

// ---------------------------------------------------------------- response events

describe("pilot: response events reconcile", () => {
  const jsonl = (events) => [events.map((e) => `${JSON.stringify(e)}\n`).join("")];
  const NONE = { expectedTotalEvents: 0, expectedCompactEvents: 0, expectedOriginalEvents: 0, expectedErrorEvents: 0 };
  const POSSIBLE = [["cookie", "unsafe_request_header"], ["unsafe-header-routed", "unsafe_request_header"], ["unsafe-header-handler", "unsafe_request_header"], ["query", "query_string"], ["no-transform", "request_no_transform"]];

  test("the report states expectations with analytics off and on, for every phase", async () => {
    for (const [phase, rounds, compact, possible, uncounted] of [["on", 3, 3, POSSIBLE, 17], ["on", 2, 2, POSSIBLE, 14], ["before", 2, 0, [], 25], ["rollback", 2, 0, [], 25]]) {
      const { startedAtUtc, finishedAtUtc, productionReportExclusion, note, ...r } = (await verify(createSite({ phase }), { rounds })).reconciliation;
      assert.deepEqual(r, {
        schema: "marque.response.v1", qaTag: QA_TAG, page: DEFAULT_PATH, expectedEnvironment: "test", expectedProductionEvents: 0,
        whenAnalyticsDisabled: NONE,
        whenAnalyticsEnabled: {
          environment: "test",
          expectedCompactEvents: { total: 3 * compact, byReaderFamily: Object.fromEntries(READER_FAMILIES.map((f) => [f, compact])), possibleReasons: ["optimized", "prebuilt"] },
          possibleOriginalEvents: possible.map(([id, reason]) => ({ probe: id, reader: READER_FAMILIES[0], reason, visibility: "routing-or-handler" })),
          expectedOriginalEventsRange: { min: 0, max: possible.length },
          expectedErrorEvents: 0,
        },
        guaranteedUncountedProbes: uncounted,
        htmlBytesPerCompactEvent: {
          unit: "decoded UTF-8 HTML bytes, not wire bytes; events carry null only when an adapter or log source cannot measure HTML bytes",
          before: ORIGINAL.length, after: COMPACT.length, saved: ORIGINAL.length - COMPACT.length,
          savedPercent: Math.round((1 - COMPACT.length / ORIGINAL.length) * 1000) / 10,
        },
      });
      assert.match(productionReportExclusion, /environment "test".*counts 0 requests.*excludedByEnvironment/s);
    }
  });

  test("the text output shows both expectations", async (t) => {
    const dir = staticDir(t);
    for (const [phase, counts] of [["before", "0 compact, 0 original, 0 errors"], ["on", "6 compact, 0 to 5 original, 0 errors"]]) {
      const run = await runMain(["--base-url", ORIGIN, "--phase", phase, "--static-dir", dir], { transport: inProcess(createSite({ phase })) });
      assert.equal(run.code, 0, run.stdout);
      const lines = run.stdout.split("\n").map((line) => line.trim());
      assert.ok(lines.includes("analytics disabled: 0 events"));
      assert.ok(lines.includes(`analytics enabled (environment="test"): ${counts}`));
      assert.ok(lines.includes("marque report counts 0 of them by default: production only, test events excluded"));
    }
  });

  test("turning analytics off changes nothing that is served and records nothing", async (t) => {
    const logged = ["log", "info", "warn", "error"].map((name) => t.mock.method(console, name, () => {}));
    const outcome = async (analytics) => {
      const site = createSite({ phase: "on", analytics });
      const report = await verify(site);
      assert.ok(report.ok, explain(report));
      assert.deepEqual(report.reconciliation.whenAnalyticsDisabled, NONE);
      return { events: site.events.length, checks: report.checks, probes: report.probes.map(({ startedAtUtc, timing, ...rest }) => rest) };
    };
    const on = await outcome(true);
    const off = await outcome(false);
    assert.deepEqual([on.events, off.events], [9, 0]);
    assert.deepEqual({ ...off, events: 0 }, { ...on, events: 0 });
    assert.equal(logged.reduce((n, m) => n + m.mock.callCount(), 0), 0);
  });

  test("marque report leaves the run out by default and reconciles it for environment test", async () => {
    const site = createSite({ phase: "on" });
    const { reconciliation: r } = await verify(site);
    const { expectedCompactEvents, expectedOriginalEventsRange, expectedErrorEvents } = r.whenAnalyticsEnabled;
    const production = await aggregateStream(jsonl(site.events));
    assert.equal(production.environment, "production");
    assert.equal(production.totals.requests, r.expectedProductionEvents);
    assert.deepEqual([production.input.excludedByEnvironment, production.input.invalidLines], [site.events.length, 0]);

    const { totals, byFamily, byPage } = await aggregateStream(jsonl(site.events), { environment: "test" });
    assert.deepEqual([totals.compact, totals.errors], [expectedCompactEvents.total, expectedErrorEvents]);
    assert.ok(totals.original > 0 && totals.original <= expectedOriginalEventsRange.max);
    assert.deepEqual([totals.bytes.before, totals.bytes.after], [6 * r.htmlBytesPerCompactEvent.before, 6 * r.htmlBytesPerCompactEvent.after]);
    assert.deepEqual(Object.fromEntries(byFamily.map((f) => [f.family, f.compact])), expectedCompactEvents.byReaderFamily);
    assert.deepEqual(byPage.map((p) => p.page), [DEFAULT_PATH]);
  });

  test("the rehearsal's own event check accepts optional originals and nothing else out of plan", async () => {
    const site = createSite({ phase: "on" });
    const { probes } = await verify(site);
    const { events } = site;
    const originals = events.filter((e) => e.result === "original");
    const withFirst = (changes) => [{ ...events[0], ...changes }, ...events.slice(1)];
    assert.ok(eventsFitPlan(events, probes));
    assert.ok(eventsFitPlan(events.slice(0, 6), probes), "routing may turn every bypass away");
    assert.ok(eventsFitPlan([...events.slice(0, 6), originals[0], originals[0], ...originals], probes), "or a handler may see all five");
    for (const [name, wrong] of [
      ["a compact event is missing", events.slice(1)], ["none at all", []], ["one event is repeated", [...events, events.at(-1)]], ["out of order", events.toReversed()],
      ["production", withFirst({ environment: "production" })], ["another page", withFirst({ page: DEFAULT_CONTROL_PATH })], ["another reader", withFirst({ reader: "Claude-User" })],
      ["an error", withFirst({ result: "error", reason: "adapter_error" })], ["other bytes", withFirst({ htmlBytesAfter: 1 })], ["another reason", withFirst({ reason: "no_change" })],
    ]) assert.equal(eventsFitPlan(wrong, probes), false, name);
    const { probes: before } = await verify(createSite());
    assert.deepEqual([eventsFitPlan([], before), eventsFitPlan(events.slice(0, 1), before)], [true, false]);
  });

  test("crawlers, browsers and HEAD produce no event while Marque is on", async () => {
    const site = createSite({ phase: "on" });
    const send = inProcess(site);
    const plan = planProbes({ phase: "on", expected: await deriveExpectations({ originalHtml: ORIGINAL, controlHtml: CONTROL }) });
    const uncounted = plan.filter((p) => p.expectedEvent === null);
    assert.deepEqual(uncounted.filter((p) => p.kind === "crawler").map((p) => p.id), ["crawler-search", "crawler-training"]);
    for (const p of uncounted) await send({ url: ORIGIN + p.pathname, method: p.method, headers: { "user-agent": p.userAgent, ...p.headers } });
    assert.deepEqual([site.seen.length, site.events.length], [14, 0]);
  });
});

// ---------------------------------------------------------------- wire and decoded bytes

describe("pilot: wire bytes and decoded bytes are measured separately", () => {
  for (const [coding, chunked] of [["gzip", false], ["br", false], ["deflate", false], ["identity", false], ["gzip", true], ["identity", true], ["gzip, br", true]]) {
    test(`node transport: ${coding}${chunked ? ", chunked without Content-Length" : ""}`, async (t) => {
      const site = createSite({ phase: "on" });
      const { origin } = await listen(t, site, { coding, chunked });
      const report = await runPilotVerify({ baseUrl: origin, phase: "on", ...HTML, allowLoopback: true, rounds: 1 });
      assert.ok(report.ok, explain(report));
      for (const [id, body] of [["browser-1", ORIGINAL], [READERS_ROUND_1[0], COMPACT], ["control-reader", CONTROL]]) {
        const wire = CODERS[coding](body).length;
        assert.deepEqual(probe(report, id).size, {
          wireBytes: wire, wireBytesSource: "raw-stream", decodedBytes: body.length,
          declaredContentLength: chunked ? null : wire, contentEncoding: coding === "identity" ? null : coding,
        }, id);
      }
      for (const id of ["head-browser", "head-reader"]) {
        const { wireBytes, decodedBytes, declaredContentLength } = probe(report, id).size;
        assert.deepEqual([wireBytes, decodedBytes, declaredContentLength], [0, 0, chunked ? null : 4321], id);
      }
      const { ttfbMs, totalMs } = probe(report, "browser-1").timing;
      assert.ok(ttfbMs >= 0 && totalMs >= ttfbMs);
    });
  }

  test("a raw deflate stream and x-gzip decode too", async () => {
    for (const [name, code] of [["deflate", deflateRawSync], ["x-gzip", gzipSync]]) {
      const site = createSite();
      const transport = async ({ url, method, headers }) => {
        const reply = await site.respond(new Request(url, { method, headers }));
        if (method !== "HEAD") reply.headers.set("content-encoding", name);
        return { status: 200, headers: reply.headers, rawBody: method === "HEAD" ? reply.body : code(reply.body) };
      };
      assert.ok((await verify(site, { transport })).ok, name);
    }
  });

  test("fetch transport: compressed wire bytes are null and unmeasured, never the decoded size", async (t) => {
    for (const [coding, wireBytes, wireBytesSource] of [["gzip", null, "unmeasured"], ["identity", ORIGINAL.length, "identity-uncompressed"]]) {
      const site = createSite({ phase: "on" });
      const { origin } = await listen(t, site, { coding });
      const report = await runPilotVerify({ baseUrl: origin, phase: "on", ...HTML, allowLoopback: true, rounds: 1, transport: createFetchTransport() });
      assert.ok(report.ok, explain(report));
      const { size } = probe(report, "browser-1");
      assert.deepEqual([size.wireBytes, size.wireBytesSource, size.decodedBytes], [wireBytes, wireBytesSource, ORIGINAL.length]);
      assert.equal(site.seen.filter((s) => s.kind === "cookie").length, 1, "fetch sent the made-up cookie");
    }
  });

  test("a client that decoded the body and dropped Content-Encoding is not reported as identity", async () => {
    const site = createSite();
    const transport = async ({ url, method, headers }) => {
      const reply = await site.respond(new Request(url, { method, headers }));
      reply.headers.set("content-length", "700");
      return { status: 200, headers: reply.headers, decodedBody: reply.body };
    };
    const report = await verify(site, { transport });
    assert.ok(report.ok, explain(report));
    assert.deepEqual([probe(report, "browser-1").size.wireBytes, probe(report, "browser-1").size.wireBytesSource], [null, "unmeasured"]);
  });

  test("bounds and failures become fixed codes: caps, zip bombs, bad encodings, timeouts, hostile errors", async () => {
    const reply = (extra) => async () => ({ status: 200, headers: { "content-type": "text/html" }, rawBody: Buffer.from("x"), ...extra });
    const encoded = (name, rawBody) => reply({ headers: { "content-type": "text/html", "content-encoding": name }, rawBody });
    const cases = {
      wire_body_too_large: reply({ rawBody: Buffer.alloc(5000) }),
      decoded_body_too_large: encoded("gzip", gzipSync(Buffer.alloc(1_000_000))),
      content_decoding_failed: encoded("gzip", gzipSync(ORIGINAL).subarray(0, 100)),
      unsupported_content_encoding: encoded("zstd", Buffer.from("x")),
      invalid_transport_result: reply({ decodedBody: Buffer.from("both") }),
      timeout: () => new Promise(() => {}),
      ECONNRESET: async () => { throw Object.assign(new Error(`${ORIGIN} token-1`), { code: "ECONNRESET" }); },
      transport_error: async () => { throw Object.assign(new Error("token-1"), { code: "TOKEN_1" }); },
      request_refused: async () => { throw new PilotError("token-1"); },
    };
    for (const [code, transport] of Object.entries(cases)) {
      const report = await verify(createSite(), { transport, maxBytes: 4096, timeoutMs: 20, rounds: 1 });
      assert.deepEqual([...new Set(report.probes.map((p) => p.error))], [code]);
      assert.equal(failures(report).length, report.checks.length, `${code}: no check may pass on an errored probe`);
      assertNoLeak(JSON.stringify(report), ["token-1", "TOKEN_1"]);
    }
  });

  test("an endless body is cut off mid-stream by both transports", async (t) => {
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      if (req.method === "HEAD") return res.end();
      const timer = setInterval(() => res.write("x".repeat(500)), 1);
      res.on("close", () => clearInterval(timer));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const options = { baseUrl: `http://127.0.0.1:${server.address().port}`, phase: "before", ...HTML, allowLoopback: true, maxBytes: 1000, rounds: 1 };
    for (const [transport, code] of [[undefined, "wire_body_too_large"], [createFetchTransport(), "decoded_body_too_large"]]) {
      const report = await runPilotVerify({ ...options, transport });
      assert.deepEqual([...new Set(report.probes.filter((p) => p.method === "GET").map((p) => p.error))], [code]);
    }
  });
});

// ---------------------------------------------------------------- mismatch matrix

const isReaderKind = (kind) => READER_FAMILIES.includes(kind);
const setHeaders = (match, headers) => (kind, reply) => { if (match(kind)) for (const [name, value] of Object.entries(headers)) reply.headers.set(name, value); };
const asCompact = (reply) => {
  reply.body = COMPACT;
  reply.headers.set("cache-control", "private, no-store");
  reply.headers.set("vary", "User-Agent");
};
const asOriginal = (reply) => {
  reply.body = ORIGINAL;
  reply.headers.set("cache-control", "public, max-age=0, must-revalidate");
  reply.headers.delete("vary");
};
const readerProbes = [1, 2].flatMap((round) => READER_FAMILIES.map((f) => `reader-${f.toLowerCase()}-${round}`));
const browserProbes = Array.from({ length: 7 }, (_, i) => `browser-${i + 1}`);

/** [name, phase, mutate, exactly the check IDs that must fail, the probes the first ID names] */
const MISMATCHES = [
  ["a poisoned cache serves the compact page to browsers after a reader", "on", (kind, reply, n) => { if (kind === "browser" && n > 1) asCompact(reply); },
    ["original-sha256", "original-not-private", "browser-cache-policy-stable"], browserProbes.slice(1)],
  ["a poisoned cache replays the compact body under the original headers", "on", (kind, reply, n) => { if (kind === "browser" && n === 4) reply.body = COMPACT; },
    ["original-sha256"], ["browser-4"]],
  ...READER_FAMILIES.map((family) => [`${family} gets the original page while Marque is on`, "on", (kind, reply) => { if (kind === family) asOriginal(reply); },
    ["compact-sha256", "compact-smaller-than-original", "compact-private-no-store", "compact-vary-user-agent"], [`reader-${family.toLowerCase()}-1`, `reader-${family.toLowerCase()}-2`]]),
  ...["private", "no-store", "public, private, no-store", "private, no-store, s-maxage=60", 'private, no-store, x="', ""].map((value) =>
    [`compact Cache-Control is ${JSON.stringify(value)}`, "on", setHeaders(isReaderKind, { "cache-control": value }), ["compact-private-no-store"], readerProbes]),
  ...["Accept-Encoding", "*", "X-User-Agent, User-Agent-Hint", ""].map((value) =>
    [`compact Vary is ${JSON.stringify(value)}`, "on", setHeaders(isReaderKind, { vary: value }), ["compact-vary-user-agent"], readerProbes]),
  ...["HIT", "STALE", "REVALIDATED", "PRERENDER"].map((value) =>
    [`compact x-vercel-cache is ${value}`, "on", setHeaders(isReaderKind, { "x-vercel-cache": value }), ["compact-not-from-shared-cache"], readerProbes]),
  ...[["age", "12"], ["cf-cache-status", "HIT"], ["x-nextjs-cache", "STALE"], ["x-cache", "RefreshHit from cloudfront"], ["x-cache", "MISS, HIT"]].map(([name, value]) =>
    [`compact ${name} is ${value}`, "on", setHeaders(isReaderKind, { [name]: value }), ["compact-not-from-shared-cache"], readerProbes]),
  ...["vercel-cdn-cache-control", "cdn-cache-control", "cloudflare-cdn-cache-control", "surrogate-control", "edge-control", "etag", "last-modified", "expires", "pragma"].map((name) =>
    [`compact carries ${name}`, "on", setHeaders(isReaderKind, { [name]: "max-age=60" }), ["compact-no-stale-headers"], readerProbes]),
  ["one comment is injected into the compact page", "on", (kind, reply, n) => { if (kind === "Claude-User" && n === 2) reply.body = Buffer.from(`${COMPACT}<!-- x -->`); },
    ["compact-sha256"], ["reader-claude-user-2"]],
  ["a script is injected into the original page", "before", (kind, reply) => { if (kind === "browser") reply.body = Buffer.from(FIXTURES.originalHtml.replace("</body>", "<script></script></body>")); },
    ["original-sha256"], browserProbes],
  ["one space changes in the original page", "rollback", (kind, reply, n) => { if (kind === "browser" && n === 7) reply.body = Buffer.from(FIXTURES.originalHtml.replace("</main> ", "</main>")); },
    ["original-sha256"], ["browser-7"]],
  ["the control path is compacted for a reader", "on", (kind, reply) => { if (kind === "control-reader") { asCompact(reply); reply.body = Buffer.from(optimizeHtml(FIXTURES.controlHtml)); } },
    ["original-sha256", "original-not-private", "control-cache-policy-stable"], ["control-reader"]],
  ["the control page is altered after a reader", "on", (kind, reply, n) => { if (kind === "control-browser" && n === 2) reply.body = Buffer.from(`${FIXTURES.controlHtml} `); },
    ["original-sha256"], ["control-browser-2"]],
  ...["cookie", "crawler-search", "crawler-training", "unsafe-header-routed", "unsafe-header-handler", "query", "no-transform"].map((target) =>
    [`the ${target} probe gets the compact page`, "on", (kind, reply) => { if (kind === target) asCompact(reply); }, ["original-sha256", "original-not-private"], [target]]),
  ["HEAD returns a body", "on", (kind, reply) => { if (kind === "head-reader") reply.body = COMPACT; }, ["head-empty-body"], ["head-reader"]],
  ["a reader HEAD is private, no-store", "on", setHeaders((kind) => kind === "head-reader", { "cache-control": "private, no-store" }),
    ["head-not-private", "head-cache-policy-matches-browser"], ["head-reader"]],
  ["a reader HEAD has another lifetime", "on", setHeaders((kind) => kind === "head-reader", { "cache-control": "public, max-age=60" }), ["head-cache-policy-matches-browser"], ["head-browser", "head-reader"]],
  ["a reader HEAD gains Vary: User-Agent", "on", setHeaders((kind) => kind === "head-reader", { vary: "User-Agent" }), ["head-cache-policy-matches-browser"], ["head-browser", "head-reader"]],
  ["browser max-age shifts between rounds", "on", (kind, reply, n) => { if (kind === "browser" && n === 5) reply.headers.set("cache-control", "public, max-age=300, must-revalidate"); }, ["browser-cache-policy-stable"], ["browser-5"]],
  ["browser Vary shifts between rounds", "on", (kind, reply, n) => { if (kind === "browser" && n === 3) reply.headers.set("vary", "User-Agent"); }, ["browser-cache-policy-stable"], ["browser-3"]],
  ["browser Cache-Control becomes malformed", "on", setHeaders((kind) => kind === "browser", { "cache-control": 'public, "' }), ["original-not-private"], browserProbes],
  ["a browser gets a 500", "on", (kind, reply, n) => { if (kind === "browser" && n === 2) reply.status = 500; }, ["original-status-html"], ["browser-2"]],
  ["a reader gets a non-HTML type", "on", setHeaders((kind) => kind === "ChatGPT-User", { "content-type": "text/plain" }), ["compact-status-html"], ["reader-chatgpt-user-1", "reader-chatgpt-user-2"]],
  ["readers see another Vary than browsers after rollback", "rollback", setHeaders((kind) => kind === "Claude-User", { vary: "User-Agent" }), ["reader-cache-policy-matches-browser"], ["reader-claude-user-1"]],
];

describe("pilot: each fault fails its own check", () => {
  for (const [name, phase, mutate, ids, probes] of MISMATCHES) {
    test(name, async () => {
      const report = await verify(createSite({ phase, mutate }));
      assert.equal(report.ok, false);
      assert.deepEqual(failedIds(report), [...ids].sort(), explain(report));
      const named = failedProbes(report, ids[0]);
      for (const id of probes) assert.ok(named.includes(id), `${ids[0]} should name ${id}: ${named}`);
      if (/^(compact|original|head-(empty|not))-/.test(ids[0])) assert.deepEqual(named, probes, "no other probe is blamed");
      assertNoLeak(JSON.stringify(report));
    });
  }

  for (const phase of ["before", "rollback"]) {
    test(`readers still get the compact page during ${phase}`, async () => {
      const site = createSite({ phase: "on" });
      const report = await verify(site, { phase });
      assert.deepEqual(failedIds(report), ["original-not-private", "original-sha256", "reader-cache-policy-matches-browser"]);
      assert.deepEqual(failedProbes(report, "original-sha256"), readerProbes);
    });
  }

  test("on against a site without Marque fails for every reader and no browser", async () => {
    const report = await verify(createSite({ phase: "before" }), { phase: "on" });
    assert.deepEqual(failedProbes(report, "compact-sha256"), readerProbes);
    assert.deepEqual(failedProbes(report, "original-sha256"), []);
  });

  test("equivalent headers pass: order, case, extensions, a browser without public, and Age: 0", async () => {
    const report = await verify(createSite({
      phase: "on",
      mutate: (kind, reply, n) => {
        if (isReaderKind(kind)) for (const [k, v] of [["cache-control", "No-Store, max-age=0, PRIVATE"], ["vary", "rsc, USER-AGENT"], ["age", "0"]]) reply.headers.set(k, v);
        if (kind === "browser") reply.headers.set("cache-control", n % 2 ? "max-age=0, must-revalidate" : "Must-Revalidate,max-age=0");
      },
    }));
    assert.ok(report.ok, explain(report));
  });

  test("cacheProof is hit, no-hit or unobserved, and --require-cache-hit demands a verified hit", async () => {
    const withStatus = (value) => createSite({ phase: "on", mutate: (kind, reply) => { if (kind === "browser") value === null ? reply.headers.delete("x-vercel-cache") : reply.headers.set("x-vercel-cache", value); } });
    for (const [value, proof] of [["HIT", "observed-hit"], ["MISS", "observed-no-hit"], [null, "unobserved"]]) {
      assert.equal((await verify(withStatus(value))).cacheProof, proof);
      const strict = await verify(withStatus(value), { requireCacheHit: true });
      assert.deepEqual(failedIds(strict), value === "HIT" ? [] : ["browser-repeat-cache-hit"]);
    }
    const poisoned = createSite({ phase: "on", mutate: (kind, reply) => { if (kind === "browser") reply.body = COMPACT; } });
    assert.equal((await verify(poisoned)).cacheProof, "observed-no-hit", "a HIT on the wrong body proves nothing");
  });
});

// ---------------------------------------------------------------- protected previews

describe("pilot: protected previews", () => {
  const TOKEN = "nonce-5f2c9a";
  const refuse = (status, headers) => (kind, reply) => {
    reply.status = status;
    reply.body = Buffer.from("<!DOCTYPE html><h1>Authentication Required</h1>");
    for (const [k, v] of Object.entries(headers)) reply.headers.set(k, v);
  };

  for (const [name, status, headers] of [
    ["401", 401, { "set-cookie": `_vercel_sso_nonce=${TOKEN}; Path=/` }],
    ["403", 403, {}],
    ["307 to a login page", 307, { location: `/login?next=${TOKEN}` }],
    ["302 to Vercel SSO", 302, { location: `https://vercel.com/sso-api?url=x&nonce=${TOKEN}` }],
  ]) {
    test(`${name} is detected over real HTTP, never followed and never printed`, async (t) => {
      const site = createSite({ phase: "on", mutate: refuse(status, headers) });
      const { origin, port } = await listen(t, site);
      const args = ["--base-url", origin, "--phase", "on", "--static-dir", staticDir(t)];
      for (const extra of [["--json"], []]) {
        const run = await runMain([...args, ...extra], { allowLoopback: true });
        assert.equal(run.code, 1);
        assertNoLeak(run.stdout + run.stderr, [TOKEN, `:${port}`, "/login", "sso-api", "vercel.com", "_vercel_sso", "Authentication Required"]);
        if (extra.length === 0) {
          assert.match(run.stdout, /protected preview \(all-probes\): .*Deployment Protection/);
          continue;
        }
        const report = JSON.parse(run.stdout);
        assert.deepEqual([report.protectedPreviewDetected, report.protectedPreviewScope], [true, "all-probes"]);
        assert.equal(probe(report, "browser-1").redirect, status < 400 ? "auth" : null);
        if (headers["set-cookie"]) assert.equal(probe(report, "browser-1").headers["set-cookie"], "present");
      }
      assert.equal(site.seen.length, 50, "25 probes per run and no followed redirect");
    });
  }

  test("a refusal of only the handler's own page fetches is told apart from a firewall block", async () => {
    const only = (match) => createSite({ phase: "on", mutate: (kind, reply) => { if (match(kind)) refuse(401, {})(kind, reply); } });
    const nextStyle = ["unsafe-header-handler", "query", "no-transform", "head-reader"];
    for (const [kinds, scope] of [
      [nextStyle, "handler-self-fetch"],
      [[...nextStyle, "cookie", "unsafe-header-routed"], "handler-self-fetch"], // a handler that sees every reader request
      [["Perplexity-User"], "some-probes"],
      [["query", "crawler-training"], "some-probes"],
    ]) {
      const report = await verify(only((kind) => kinds.includes(kind)));
      assert.deepEqual([report.protectedPreviewDetected, report.protectedPreviewScope], [true, scope], kinds.join());
    }
    assert.match((await verify(only((kind) => kind === "query"))).protectedPreviewGuidance, /inner fetch/);
  });

  test("a redirect that is ordinary, or has no Location, fails its check but is not called protection", async () => {
    for (const headers of [{ location: "/coverage" }, {}]) {
      const report = await verify(createSite({ mutate: refuse(308, headers) }));
      assert.equal(report.protectedPreviewDetected, false);
      assert.equal(probe(report, "browser-1").redirect, "other");
      assert.ok(failedIds(report).includes("original-status-html"));
    }
  });

  /** A site that refuses requests without `token` in `header`, and echoes both back to anyone. */
  function protectedSite(header, token) {
    const site = createSite({ phase: "on" });
    site.mutate = (kind, reply) => {
      if (site.seen.at(-1).headers.get(header) !== token) refuse(401, {})(kind, reply);
      reply.headers.set("set-cookie", `session=${token}`);
      reply.headers.set("x-echo", `${header}=${token}`);
    };
    return site;
  }

  test("an authorized fetch wrapper passes a protected site and stays out of the report", async (t) => {
    const secret = "oidc-SECRET-77";
    const { origin } = await listen(t, protectedSite("x-preview-access", secret));
    const options = { baseUrl: origin, phase: "on", ...HTML, allowLoopback: true };
    assert.equal((await runPilotVerify(options)).protectedPreviewScope, "all-probes");
    const transport = createFetchTransport((url, init) => fetch(url, { ...init, headers: { ...init.headers, "x-preview-access": secret } }));
    const report = await runPilotVerify({ ...options, transport });
    assert.ok(report.ok, explain(report));
    assert.equal(probe(report, "browser-1").headers["set-cookie"], "present");
    assertNoLeak(JSON.stringify(report), [secret, "x-echo", "x-preview-access", "session="]);
  });

  describe("a project-local OIDC wrapper around createNodeTransport", () => {
    const HEADER = "x-vercel-trusted-oidc-idp-token";
    const JWT = "synthetic-OIDC.jwt-77.signature";
    const SECRETS = [HEADER, JWT, "OIDC", "x-echo", "session="];

    /** What an operator keeps in their own project: check the origin, then attach the token. */
    function wrap(origin) {
      const send = createNodeTransport({ exactOrigin: origin, allowLoopback: true });
      const wrapper = async (request) => {
        if (!URL.canParse(request.url) || new URL(request.url).origin !== origin) throw new PilotError("wrong origin");
        wrapper.attached++;
        return send({ ...request, headers: { ...request.headers, [HEADER]: JWT } });
      };
      return Object.assign(wrapper, { send, attached: 0 });
    }

    test("refuses every other origin before the token is attached or a socket opens", async (t) => {
      const { origin, port } = await listen(t, protectedSite(HEADER, JWT));
      const wrapper = wrap(origin);
      const request = (url) => ({ url, method: "GET", headers: { "user-agent": QA_TAG }, maxBytes: 1 << 20 });
      // Any socket at all throws here, so nothing can leave this machine even if a check is missing.
      const connect = t.mock.method(Socket.prototype, "connect", () => { throw new Error("a socket was opened"); });
      for (const url of [
        `http://127.0.0.1:${port + 1 > 65535 ? port - 1 : port + 1}/coverage/`, `http://localhost:${port}/coverage/`, `https://127.0.0.1:${port}/coverage/`,
        "http://127.0.0.1/coverage/", `${ORIGIN}/coverage/`, "https://evil-host.example/coverage/", `${origin}@evil-host.example/coverage/`, "not a url",
      ]) {
        await assert.rejects(wrapper(request(url)), PilotError, url);
        await assert.rejects(wrapper.send(request(url)), (e) => e instanceof PilotError && !/evil-host|localhost|127\.0|vercel\.app|not a url/.test(e.message), url);
      }
      await assert.rejects(wrapper.send(request(`http://user:hunter2@127.0.0.1:${port}/`)), (e) => e instanceof PilotError && !e.message.includes("hunter2"));
      assert.deepEqual([wrapper.attached, connect.mock.callCount()], [0, 0]);
      await assert.rejects(wrapper(request(`${origin}/coverage/`)), /a socket was opened/);
      assert.deepEqual([wrapper.attached, connect.mock.callCount()], [1, 1], "the exact origin does get the token and a socket");
    });

    test("passes every check on the exact origin with raw wire bytes, and leaves no trace", async (t) => {
      const site = protectedSite(HEADER, JWT);
      const { origin, port } = await listen(t, site);
      const args = ["--base-url", origin, "--phase", "on", "--static-dir", staticDir(t), "--require-cache-hit"];
      assert.equal(JSON.parse((await runMain([...args, "--json"], { allowLoopback: true })).stdout).protectedPreviewScope, "all-probes");
      site.seen.length = 0;
      for (const extra of [["--json"], []]) {
        const wrapper = wrap(origin);
        const run = await runMain([...args, ...extra], { transport: wrapper, allowLoopback: true });
        assert.deepEqual([run.code, run.stderr, wrapper.attached], [0, "", 25], run.stdout);
        assertNoLeak(run.stdout, [...SECRETS, `:${port}`]);
        if (extra.length === 0) continue;
        const report = JSON.parse(run.stdout);
        assert.equal(report.protectedPreviewDetected, false);
        for (const { id, method, size } of report.probes) {
          assert.equal(size.wireBytesSource, "raw-stream", id);
          if (method === "GET") assert.notEqual(size.wireBytes, size.decodedBytes, id);
        }
        assert.deepEqual([probe(report, "cookie").sha256Match, probe(report, "cookie").headers["set-cookie"]], [true, "present"]);
      }
      assert.ok(site.seen.length === 50 && site.seen.every((s) => s.headers.get(HEADER) === JWT));
      assert.deepEqual(site.seen.filter((s) => s.headers.has("cookie")).map((s) => [s.kind, s.headers.get("cookie")]), Array(2).fill(["cookie", "marque_qa=1"]));
    });

    test("fails without leaking: a wrapper for another origin, hostile errors, and a redirect that is not followed", async (t) => {
      const site = protectedSite(HEADER, JWT);
      const { origin, port } = await listen(t, site);
      const other = await listen(t, createSite({ phase: "on" }));
      const wrapper = wrap(origin);
      const hostile = async () => { throw Object.assign(new Error(`${HEADER}: ${JWT} ${origin}`), { code: JWT }); };
      const run = async (baseUrl, transport, error) => {
        for (const extra of [["--json"], []]) {
          const out = await runMain(["--base-url", baseUrl, "--phase", "on", "--static-dir", staticDir(t), ...extra], { transport, allowLoopback: true });
          assert.equal(out.code, 1);
          assertNoLeak(out.stdout + out.stderr, [...SECRETS, "wrong origin", `:${port}`, `:${other.port}`]);
          if (extra.length) assert.deepEqual([...new Set(JSON.parse(out.stdout).probes.map((p) => p.error))], [error]);
        }
      };
      await run(other.origin, wrapper, "request_refused");
      assert.deepEqual([wrapper.attached, other.reached.connections], [0, 0]);
      await run(origin, hostile, "transport_error");
      site.mutate = refuse(302, { location: `${other.origin}/coverage/` });
      await run(origin, wrapper, null);
      assert.deepEqual([wrapper.attached, other.reached.connections], [50, 0]);
    });
  });
});

// ---------------------------------------------------------------- arguments, hosts and paths

describe("pilot: arguments fail closed with exit 2, no request and no echo", () => {
  const live = (url, ...rest) => ["--base-url", url, "--phase", "before", ...rest];
  const CASES = [
    ["an arbitrary host", live("https://evil-host.example"), "evil-host"],
    ["a lookalike suffix", live("https://notvercel.app"), "notvercel"],
    ["an allowed name as a subdomain of another host", live(`${ORIGIN}.evil-host.example`), "evil-host"],
    ["bare vercel.app", live("https://vercel.app"), "https://vercel.app"],
    ["an invalid label", live("https://-bad-.vercel.app"), "-bad-"],
    ["a trailing dot", live(`${ORIGIN}.`), "abc123"],
    ["http to an allowed host", live("http://preview-abc123.vercel.app"), "abc123"],
    ["another scheme", live("ftp://preview-abc123.vercel.app"), "ftp"],
    ["another port", live(`${ORIGIN}:8443`), "8443"],
    ["credentials", live("https://user:hunter2@preview-abc123.vercel.app"), "hunter2"],
    ["empty credentials", live("https://@preview-abc123.vercel.app"), "@"],
    ["a path", live(`${ORIGIN}/secret-path`), "secret-path"],
    ["a query", live(`${ORIGIN}/?token=hunter2`), "hunter2"],
    ["an empty query", live(`${ORIGIN}?`), "app?"],
    ["a fragment", live(`${ORIGIN}/#hunter2`), "hunter2"],
    ["backslashes", live("https:\\\\preview-abc123.vercel.app"), "\\"],
    ["an IPv4 literal", live("https://93.184.216.34"), "93.184"],
    ["an IPv6 literal", live("https://[::1]"), "::1"],
    ["loopback", live("http://127.0.0.1:4321"), "4321"],
    ["localhost", live("http://localhost:4321"), "4321"],
    ["not a URL", live("hunter2"), "hunter2"],
    ["path traversal", live(ORIGIN, "--path", "/coverage/../hunter2/"), "hunter2"],
    ["an encoded path", live(ORIGIN, "--path", "/%2e%2e/hunter2/"), "hunter2"],
    ["a path with a query", live(ORIGIN, "--control-path", "/x/?hunter2"), "hunter2"],
    ["a protocol-relative path", live(ORIGIN, "--path", "//hunter2/"), "hunter2"],
    ["the same path twice", live(ORIGIN, "--path", "/hunter2/", "--control-path", "/hunter2/"), "hunter2"],
    ["an unknown phase", ["--base-url", ORIGIN, "--phase", "hunter2"], "hunter2"],
    ["a missing phase", ["--base-url", ORIGIN], null],
    ["a phase without --base-url", ["--phase", "on"], null],
    ["--require-cache-hit outside on", live(ORIGIN, "--require-cache-hit"), null],
    ["--allow-host without --base-url", ["--allow-host", "hunter2.example"], "hunter2"],
    ["--allow-host with a URL", live(ORIGIN, "--allow-host", "https://hunter2.example"), "hunter2"],
    ["--allow-host with a wildcard", live("https://www.hunter2.example", "--allow-host", "*.hunter2.example"), "hunter2"],
    ["one bad --allow-host among good ones", live(ORIGIN, "--allow-host", "pilot.example", "--allow-host", "hunter2"), "hunter2"],
    ["a subdomain of an allowed host", live("https://www.hunter2.example", "--allow-host", "hunter2.example"), "hunter2"],
    ["the parent of an allowed host", live("https://hunter2.example", "--allow-host", "www.hunter2.example"), "hunter2"],
    ["an allowed host over http", live("http://hunter2.example", "--allow-host", "hunter2.example"), "hunter2"],
    ["an allowed host on a port", live("https://hunter2.example:8443", "--allow-host", "hunter2.example"), "8443"],
    ["six rounds", ["--rounds", "6"], null],
    ["fractional rounds", ["--rounds", "1.5"], "1.5"],
    ["an unknown flag", ["--hunter2=1"], "hunter2"],
    ["a flag without a value", ["--static-dir", "--json"], null],
    ["a value on a boolean flag", ["--json=hunter2"], "hunter2"],
    ["a missing file", ["--original-file", "/hunter2.html", "--control-file", "/hunter2.html"], "hunter2"],
  ];

  test("every case, in process", async (t) => {
    const dir = staticDir(t);
    const site = createSite();
    for (const [name, argv, secret] of CASES) {
      const inputs = argv.includes("--base-url") ? ["--static-dir", dir] : [];
      const run = await runMain([...argv, ...inputs], argv.includes("--base-url") ? { transport: inProcess(site) } : {});
      assert.equal(run.code, 2, name);
      assert.equal(run.stdout, "", name);
      assert.match(run.stderr, /^verify-pilot: .+\n$/, name);
      assert.doesNotMatch(run.stderr, /unexpected internal error/, name);
      if (secret) assert.ok(!run.stderr.includes(secret), `${name}: ${run.stderr}`);
    }
    assert.equal(site.seen.length, 0, "nothing was requested");
  });

  test("the real CLI refuses loopback, credentials and a missing build input", async () => {
    for (const [argv, pattern] of [
      [live("http://127.0.0.1:4321"), /must use https:/],
      [live("https://user:hunter2@preview-abc123.vercel.app"), /must not contain credentials/],
      [live(ORIGIN), /build inputs are required/],
    ]) {
      const run = await runCli(argv);
      assert.deepEqual([run.code, run.stdout], [2, ""]);
      assert.match(run.stderr, pattern);
      assert.doesNotMatch(run.stderr, /hunter2|4321| {4}at /);
    }
  });

  test("the default allowlist is https on *.vercel.app, and nothing else", async () => {
    for (const baseUrl of [ORIGIN, "https://Preview-ABC123.vercel.app/", "https://a.b.vercel.app", new URL(ORIGIN)])
      assert.ok((await verify(createSite(), { baseUrl })).ok, String(baseUrl));
    await assert.rejects(verify(createSite(), { baseUrl: "https://pilot.example" }), /name the exact host with --allow-host/);
  });

  test("--allow-host and allowedHosts add exact hosts, for that run only", async (t) => {
    const allowedHosts = ["pilot.example", "docs.pilot.example"];
    for (const baseUrl of ["https://pilot.example", "https://docs.pilot.example/", ORIGIN]) {
      const report = await verify(createSite(), { baseUrl, allowedHosts });
      assert.ok(report.ok);
      assertNoLeak(JSON.stringify(report));
    }
    await assert.rejects(verify(createSite(), { baseUrl: "https://pilot.example" }), PilotError);
    const args = ["--base-url", "https://pilot.example", "--phase", "before", "--static-dir", staticDir(t), "--allow-host", "other.example", "--allow-host=pilot.example"];
    const run = await runMain(args, { transport: inProcess(createSite()) });
    assert.equal(run.code, 0, run.stderr);
    assertNoLeak(run.stdout, ["other.example"]);
    // The built-in transport gets the same hosts. Sockets are blocked, so nothing is sent.
    const connect = t.mock.method(Socket.prototype, "connect", () => { throw new Error("a socket was opened"); });
    const { probes } = await runPilotVerify({ baseUrl: "https://pilot.example", allowedHosts, phase: "before", ...HTML });
    assert.deepEqual([...new Set(probes.map((p) => p.error))], ["transport_error"]);
    assert.equal(connect.mock.callCount(), probes.length);
  });

  test("allowed hosts must be exact lowercase DNS names, and a bad one is never echoed", async () => {
    const long = (last) => [..."abc"].map((c) => c.repeat(63)).concat("d".repeat(last)).join(".");
    const check = (host) => verify(createSite(), { allowedHosts: [host] });
    for (const host of ["pilot.example", "a.b.c.pilot.example", "xn--bcher-kva.example", "1.2.3.example", long(61)]) assert.ok((await check(host)).ok, host);
    for (const host of [
      "", "pilot", "Pilot.example", "*.pilot.example", "https://pilot.example", "pilot.example:443", "pilot.example/x", "pilot.example?x", "pilot.example#x", "user@pilot.example",
      "pilot.example.", ".pilot.example", "pilot..example", "-pilot.example", "pilot-.example", "pilot_x.example", " pilot.example", "pilot.example\n", "b\u00fccher.example",
      "localhost", "pilot.localhost", "127.0.0.1", "127.1", "0x7f.0x1", "93.184.216.34", "::1", "[::1]", `${"a".repeat(64)}.example`, long(62), undefined, null, 7, ["pilot.example"],
    ]) {
      const message = await check(host).then(() => null, (e) => (e instanceof PilotError ? e.message : null));
      assert.match(String(message), /^--allow-host must be one exact lowercase DNS hostname/, JSON.stringify(host));
      if (typeof host === "string" && host.length > 9) assert.ok(!message.includes(host), host);
    }
    await assert.rejects(verify(createSite(), { allowedHosts: "pilot.example" }), PilotError);
    await assert.rejects(runPilotVerify({ allowedHosts: ["pilot.example"] }), /need --base-url/);
  });

  test("the node transport checks the host itself, and loopback needs an explicit opt-in", async (t) => {
    const connect = t.mock.method(Socket.prototype, "connect", () => { throw new Error("a socket was opened"); });
    const send = async (options, url) => createNodeTransport(options)({ url, method: "GET", headers: {}, maxBytes: 10 });
    await assert.rejects(send({}, "https://pilot.example/"), PilotError);
    await assert.rejects(send({ allowedHosts: ["other.example"] }, "https://pilot.example/"), PilotError);
    for (const exactOrigin of ["https://pilot.example", "http://127.0.0.1:1", `${ORIGIN}/x`, `${ORIGIN}:8443`, "https://u:hunter2@preview-abc123.vercel.app", "hunter2", null])
      assert.throws(() => createNodeTransport({ exactOrigin }), (e) => e instanceof PilotError && e.message.startsWith("exactOrigin ") && !e.message.includes("hunter2"));
    assert.throws(() => createNodeTransport({ allowedHosts: ["*.example"] }), PilotError);
    assert.equal(connect.mock.callCount(), 0);
    await assert.rejects(send({ allowedHosts: ["pilot.example"] }, "https://pilot.example/"), /a socket was opened/);
    await assert.rejects(send({ exactOrigin: ORIGIN }, `${ORIGIN}/coverage/`), /a socket was opened/);
    connect.mock.restore();
    await assert.rejects(send({}, "http://127.0.0.1:1/"), PilotError);
    await assert.rejects(send({ allowLoopback: true }, "http://192.168.0.1/"), PilotError);
    await assert.rejects(send({ allowLoopback: true }, "http://127.0.0.1:1/"), { code: "ECONNREFUSED" });
    await assert.rejects(runPilotVerify({ baseUrl: "http://127.0.0.1:1", phase: "before", ...HTML }), PilotError);
    await assert.rejects(runPilotVerify({ transport: async () => {} }), /need --base-url/);
  });

  test("the node transport leaves the caller's headers alone and accepts a Headers object", async (t) => {
    const site = createSite();
    const { origin } = await listen(t, site);
    const send = createNodeTransport({ exactOrigin: origin, allowLoopback: true });
    const plain = Object.freeze({ "User-Agent": QA_TAG, "X-Note": "a" });
    for (const headers of [plain, new Headers(plain)]) {
      const before = JSON.stringify([...new Headers(headers)]);
      const { status, rawBody } = await send({ url: `${origin}/coverage/`, method: "GET", headers, maxBytes: 1 << 20 });
      assert.deepEqual([status, rawBody.length < ORIGINAL.length], [200, true]);
      assert.equal(JSON.stringify([...new Headers(headers)]), before);
      assert.deepEqual(["user-agent", "x-note"].map((name) => site.seen.at(-1).headers.get(name)), [QA_TAG, "a"]);
    }
  });

  test("parseArgs accepts both flag forms, and --help is an operator guide", async () => {
    assert.deepEqual(parseArgs(["--base-url", ORIGIN, "--phase=on", "--rounds", "3", "--require-cache-hit", "--json"]),
      { baseUrl: ORIGIN, phase: "on", rounds: 3, requireCacheHit: true, json: true });
    assert.deepEqual(parseArgs(["--allow-host", "a.example", "--allow-host=b.example"]), { allowedHosts: ["a.example", "b.example"] });
    const help = await runMain(["--help"]);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /^usage: verify-pilot\.mjs/);
    for (const topic of ["--static-dir", "--phase before", "--phase on", "--phase rollback", "*.vercel.app", "--allow-host", "createNodeTransport({ exactOrigin", "wireBytes", "decodedBytes",
      "Analytics off: 0 events", 'environment: "test"', "excludedByEnvironment", "EXIT CODES"]) assert.ok(help.stdout.includes(topic), topic);
    assert.ok(help.stdout.split("\n").every((line) => line.length <= 100));
  });
});
