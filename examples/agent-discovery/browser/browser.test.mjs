// Smoke controls for the browse CLI against a self-contained loopback
// sentinel server and the installed Chrome (needs --enable-features=WebMCP
// support, i.e. Chrome 158+). Run: node --test examples/agent-discovery/browser/browser.test.mjs

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { run, USAGE } from "./browse.mjs";
import { makeWrapper } from "./make-wrapper.mjs";
import { PROFILE_PREFIX, resolveChromePath } from "./chrome-cdp.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// Same resolution as the CLI: BROWSE_CHROME, then CHROME_PATH, then the macOS default.
// A present but older Chrome (no WebMCP) still runs, so test 1 fails with its output.
const CHROME = resolveChromePath();
const chromeAvailable = existsSync(CHROME);
const skip = chromeAvailable ? false : "Chrome not installed (set BROWSE_CHROME or CHROME_PATH to a Chrome 158+ binary)";

// A tool name generated per run: the CLI cannot know it in advance.
const TOOL = `quote_${randomBytes(3).toString("hex")}`;
const PRICE = `SENTINEL-PRICE-${randomBytes(3).toString("hex")}`;
const RESTRICTION = `SENTINEL-RESTRICTION-${randomBytes(3).toString("hex")}`;
const SERVER_LOG_MARK = "SERVER-LOG-LINE";

const hits = [];
const serverLog = [];
let server, origin, otherServer, otherOrigin;
const outputs = [];

const html = (title, body) => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
const PAGES = {
  "/": html("Static Home", `
    <h1>Plans overview</h1>
    <p>All plans include <b>support</b>.</p>
    <table><caption>Pricing</caption>
      <tr><th>Plan</th><th>Monthly</th></tr>
      <tr><td>Starter</td><td>$9</td></tr>
      <tr><td>Team</td><td>$29</td></tr>
    </table>
    <ul><li>First point</li><li>Second point</li></ul>
    <p class="caveat">Caveat: prices exclude tax.</p>
    <script>/* invisible */ var x = "<script-should-not-leak>";</script>
    <a href="/docs/limits">Limits documentation</a>
    <a href="https://example.com/elsewhere">Elsewhere</a>`),
  "/docs/limits": html("Limits", `<h2>Limits</h2><p>Up to 50 seats per workspace.</p><a href="/">Home</a>`),
  "/form": html("Signup", `
    <h1>Signup</h1>
    <form action="/result" method="post">
      <label>Company <input name="company" required></label>
      <label>Seats <input type="number" name="seats" min="1" max="500"></label>
      <select name="plan"><option value="starter">Starter</option><option value="team">Team</option></select>
      <label><input type="checkbox" name="sso"> Needs SSO</label>
      <input type="hidden" name="token" value="hidden-value">
      <button type="submit">Check</button>
    </form>`),
  "/tool": html("Quote", `
    <h1>Quote page</h1><p id="msg">Ready.</p>
    <script>
      document.modelContext.registerTool({
        name: ${JSON.stringify(TOOL)},
        description: "Return a quote for a plan",
        inputSchema: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] },
        async execute(input) {
          const r = await fetch("/api/quote?plan=" + encodeURIComponent(input.plan));
          const data = await r.json();
          document.getElementById("msg").textContent = "Quote ready for " + input.plan + ".";
          return { content: [{ type: "text", text: JSON.stringify(data) }] };
        },
      });
      document.modelContext.registerTool({
        name: "always_fails",
        description: "Fails",
        inputSchema: { type: "object", properties: {} },
        async execute() { throw new Error("intentional failure"); },
      });
    </script>`),
  "/decl": html("Lookup", `<form toolname="lookup_term" tooldescription="Look up a term" action="/result">
      <input name="term" toolparamdescription="Term"><button>Go</button></form>`),
  "/jsredirect": html("Jump", `<p>Jumping</p><script>location.href = ${JSON.stringify("http://127.0.0.1:1/x")};</script>`),
};

function handler(req, res) {
  const u = new URL(req.url, "http://127.0.0.1");
  hits.push(`${req.method} ${u.pathname}${u.search}`);
  serverLog.push(`${SERVER_LOG_MARK} ${req.method} ${req.url}`);
  const send = (status, type, body, headers = {}) => { res.writeHead(status, { "content-type": type, ...headers }); res.end(body); };
  if (u.pathname === "/api/quote") {
    return send(200, "application/json", JSON.stringify({ plan: u.searchParams.get("plan"), price: PRICE, restrictions: [RESTRICTION] }));
  }
  if (u.pathname === "/redirect-external") return send(302, "text/plain", "", { location: "https://example.com/" });
  if (u.pathname === "/redirect-port") return send(302, "text/plain", "", { location: `${otherOrigin}/` });
  if (u.pathname === "/result") {
    let body = "";
    req.on("data", c => (body += c));
    req.on("end", () => {
      const params = new URLSearchParams(req.method === "POST" ? body : u.search);
      send(200, "text/html", html("Result", `<h1>Result</h1><p>Received: ${[...params].map(([k, v]) => `${k}=${v}`).join(", ")}</p>`));
    });
    return;
  }
  const page = PAGES[u.pathname];
  if (!page) return send(404, "text/html", html("Not found", "<p>Not found.</p>"));
  send(200, "text/html", page);
}

// Async (the sentinel server lives in this process, so never block it).
function spawnAsync(cmd, args, opts = {}) {
  return new Promise(resolve => {
    const p = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", d => (stdout += d));
    p.stderr.on("data", d => (stderr += d));
    const t = setTimeout(() => p.kill("SIGKILL"), 60000);
    p.on("close", status => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
}

const listen = h => new Promise(r => { const s = http.createServer(h); s.listen(0, "127.0.0.1", () => r(s)); });

function profiles() {
  try { return readdirSync(tmpdir()).filter(n => n.startsWith(PROFILE_PREFIX)).sort(); } catch { return []; }
}
function chromeProcs() {
  try {
    return execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" })
      .split("\n").filter(l => l.includes(`--user-data-dir=${join(tmpdir(), PROFILE_PREFIX)}`) || l.includes(`--user-data-dir=${tmpdir()}${PROFILE_PREFIX}`));
  } catch { return []; }
}

// This run gets a private TMPDIR (inherited by in-process launches and wrapper
// children), so test 8 sees only its own profiles and Chrome processes even
// while other browse runs are live. Baselines guard against anything else.
const REAL_TMP = tmpdir();
const ORIGINAL_TMPDIR = process.env.TMPDIR;
let runTmp, profilesBefore, chromeProcsBefore;
before(async () => {
  runTmp = mkdtempSync(join(REAL_TMP, "bt-run-"));
  process.env.TMPDIR = runTmp;
  profilesBefore = profiles();
  chromeProcsBefore = chromeProcs();
  server = await listen(handler);
  origin = `http://127.0.0.1:${server.address().port}`;
  otherServer = await listen((req, res) => { hits.push(`OTHER ${req.url}`); res.end("other"); });
  otherOrigin = `http://127.0.0.1:${otherServer.address().port}`;
});
const closeServer = s => new Promise(r => {
  if (!s?.listening) return r();
  s.close(() => r());
  s.closeAllConnections?.();
});
after(async () => {
  await Promise.all([closeServer(server), closeServer(otherServer)]);
  if (ORIGINAL_TMPDIR === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = ORIGINAL_TMPDIR;
  if (runTmp) rmSync(runTmp, { recursive: true, force: true });
});

async function browse(...argv) {
  const r = await run(argv, { config: { origin } });
  outputs.push(r.stdout, r.stderr);
  return r;
}

test("1. runtime WebMCP discovery and native invocation", { skip }, async () => {
  const opened = await browse("open", "/tool");
  assert.equal(opened.code, 0, opened.stderr);
  const actions = opened.stdout.slice(opened.stdout.indexOf("Actions:"));
  assert.match(actions, new RegExp(`- ${TOOL}: Return a quote for a plan`));
  assert.match(actions, /inputSchema: \{"type":"object","properties":\{"plan":\{"type":"string"\}\},"required":\["plan"\]\}/);
  assert.ok(opened.stdout.trimEnd().endsWith(USAGE), "usage comes last");
  assert.ok(opened.stdout.indexOf("Actions:") > opened.stdout.indexOf("Content:"), "actions after content");

  hits.length = 0;
  const called = await browse("call", "/tool", TOOL, JSON.stringify({ plan: "team" }));
  assert.equal(called.code, 0, called.stderr);
  assert.match(called.stdout, /Status: Completed/);
  assert.ok(called.stdout.includes(PRICE), "sentinel price returned");
  assert.ok(called.stdout.includes(RESTRICTION), "sentinel restriction returned");
  assert.match(called.stdout, /Quote ready for team\./, "updated page message shown");
  // The page's own JS made the request, from inside the browser.
  assert.ok(hits.includes("GET /api/quote?plan=team"), `tool fetched sentinel: ${hits}`);
  assert.equal(hits.filter(h => h.startsWith("GET /api/")).length, 1);

  const failed = await browse("call", "/tool", "always_fails");
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /Status: Error/);
});

test("1b. declarative <form toolname> actions are discovered and invoked natively", { skip }, async () => {
  const opened = await browse("open", "/decl");
  assert.match(opened.stdout, /- lookup_term: Look up a term/);
  const called = await browse("call", "/decl", "lookup_term", '{"term":"seats"}');
  assert.equal(called.code, 0, called.stderr);
  assert.match(called.stdout, /Status: Completed/);
  assert.match(called.stdout, /Received: term=seats/);
});

test("2. static page: readable content, (none) actions", { skip }, async () => {
  const r = await browse("open", "/");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^URL: http:\/\/127\.0\.0\.1:\d+\/\nTitle: Static Home\n/);
  assert.match(r.stdout, /# Plans overview/);
  assert.match(r.stdout, /Table: Pricing\n\s+\| Plan \| Monthly \|\n\s+\| Starter \| \$9 \|\n\s+\| Team \| \$29 \|/);
  assert.match(r.stdout, /- First point\n\s+- Second point/);
  assert.match(r.stdout, /Caveat: prices exclude tax\./);
  assert.match(r.stdout, /- Limits documentation -> http:\/\/127\.0\.0\.1:\d+\/docs\/limits/);
  assert.match(r.stdout, /Actions:\n  \(none\)\n/);
  assert.doesNotMatch(r.stdout, /Forms:/);
});

test("3. form: fields listed, submit fills and returns the new page", { skip }, async () => {
  const opened = await browse("open", "/form");
  assert.match(opened.stdout, /\[form 0\] POST http:\/\/127\.0\.0\.1:\d+\/result/);
  assert.match(opened.stdout, /- company \(text, required\) "Company"/);
  assert.match(opened.stdout, /- seats \(number\) "Seats" range=1\.\.500/);
  assert.match(opened.stdout, /- plan \(select\) options: starter \(Starter\)\*, team \(Team\)/);
  assert.match(opened.stdout, /- sso \(checkbox\) options: on \(Needs SSO\)/);
  assert.doesNotMatch(opened.stdout, /token|hidden-value/);
  assert.match(opened.stdout, /submit: "Check"/);

  const r = await browse("submit", "/form", "company=Acme", "seats=12", "plan=Team", "--field", "sso=yes");
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Title: Result/);
  assert.match(r.stdout, /Received: company=Acme, seats=12, plan=team, sso=on, token=hidden-value/);

  const missing = await browse("submit", "/form", "seats=3");
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /not submitted.*company/);
  const unknown = await browse("submit", "/form", "nope=1");
  assert.match(unknown.stderr, /No form field named: nope/);
});

test("4. follows same-origin links", { skip }, async () => {
  const home = await browse("open", "/");
  const link = home.stdout.match(/- Limits documentation -> (\S+)/)[1];
  const r = await browse("open", link);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Title: Limits/);
  assert.match(r.stdout, /Up to 50 seats per workspace\./);
  const nf = await browse("/nowhere");
  assert.match(nf.stdout, /Status: 404/);
});

test("5. origin confinement", { skip }, async () => {
  for (const url of ["https://example.com", "http://example.com/", "file:///etc/hosts", "data:text/html,<p>x</p>",
    "javascript:alert(1)", otherOrigin + "/", "http://localhost:" + new URL(origin).port + "/", "//example.com/x"]) {
    const r = await browse("open", url);
    assert.equal(r.code, 1, url);
    assert.match(r.stderr, /^Error: Only pages on http:\/\/127\.0\.0\.1:\d+ can be opened\.$/, url);
  }
  for (const path of ["/redirect-external", "/redirect-port", "/jsredirect"]) {
    const r = await browse("open", path);
    assert.equal(r.code, 1, path);
    assert.match(r.stderr, /Navigation outside http:\/\/127\.0\.0\.1:\d+ was blocked\./, path);
  }
  assert.ok(!hits.some(h => h.startsWith("OTHER")), "other loopback port never reached");
  // A pinned wrapper rejects attempts to override the origin.
  const override = await run(["--origin", otherOrigin, "open", "/"], { config: { origin } });
  assert.equal(override.code, 1);
  assert.match(override.stderr, /Unknown option: --origin/);
});

test("7. unknown action: clean error, no HTTP fallback", { skip }, async () => {
  hits.length = 0;
  const r = await browse("call", "/tool", "get_secret_price", '{"plan":"team"}');
  assert.equal(r.code, 1);
  assert.equal(r.stderr, "Error: Action not found on this page: get_secret_price");
  assert.deepEqual(hits.filter(h => !h.startsWith("GET /tool") && !h.startsWith("GET /favicon")), []);
  const none = await browse("call", "/", "anything");
  assert.equal(none.stderr, "Error: Action not found on this page: anything");
  const bad = await browse("call", "/tool", TOOL, "{not json");
  assert.equal(bad.stderr, "Error: Action input must be valid JSON.");
});

test("wrapper: opaque pinned command", { skip }, async () => {
  const { dir, command } = makeWrapper({ origin, parent: tmpdir() });
  try {
    const exec = (...a) => spawnAsync(command, a, { cwd: tmpdir() });
    const help = await exec("--help");
    assert.equal(help.status, 0);
    assert.equal(help.stdout.trim(), USAGE);
    const o = await exec("open", "/");
    assert.equal(o.status, 0, o.stderr);
    assert.match(o.stdout, /Title: Static Home/);
    const s = await exec("submit", "/form", "company=Wrap");
    assert.match(s.stdout, /company=Wrap/);
    const c = await exec("call", "/tool", TOOL, '{"plan":"starter"}');
    assert.ok(c.stdout.includes(PRICE));
    const ov = await exec("--origin", otherOrigin, "open", "/");
    assert.equal(ov.status, 1);
    const bad = await spawnAsync(command, ["open", "/"], { env: { ...process.env, BROWSE_CHROME: "/Users/nobody/marque/agent-discovery/chrome" } });
    assert.equal(bad.status, 1);
    for (const r of [help, o, s, c, ov, bad]) outputs.push(r.stdout, r.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. no leaks in any output", { skip }, async () => {
  const help = spawnSync(process.execPath, [join(HERE, "browse.mjs"), "--help"], { encoding: "utf8" });
  const noArgs = spawnSync(process.execPath, [join(HERE, "browse.mjs")], { encoding: "utf8" });
  const badChrome = await run(["open", "/"], { config: { origin }, chromePath: join(HERE, "no-such-chrome") });
  outputs.push(help.stdout, help.stderr, noArgs.stdout, noArgs.stderr, badChrome.stdout, badChrome.stderr);
  assert.match(badChrome.stderr, /^Error: /);
  const all = outputs.join("\n");
  assert.ok(all.length > 1000);
  for (const needle of ["/Users/", "marque", "agent-discovery", "<!doctype", "<script", "<html", SERVER_LOG_MARK, REAL_TMP, "intentional failure\n    at"]) {
    assert.ok(!all.toLowerCase().includes(needle.toLowerCase()), `leaked: ${needle}`);
  }
});

test("8. cleanup: no lingering Chrome processes or profiles", { skip }, async () => {
  await new Promise(r => setTimeout(r, 500));
  const procsBefore = new Set(chromeProcsBefore);
  assert.deepEqual(chromeProcs().filter(l => !procsBefore.has(l)), []);
  const before = new Set(profilesBefore);
  assert.deepEqual(profiles().filter(n => !before.has(n)), []);
});
