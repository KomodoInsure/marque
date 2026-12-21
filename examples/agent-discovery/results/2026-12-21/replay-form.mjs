#!/usr/bin/env node
// Replay server for the exploratory optimized declarative-form trial (optimized-forms.json).
//
//   node examples/agent-discovery/results/2026-12-21/replay-form.mjs [--port 0] [--log /tmp/replay.jsonl]
//
// Front proxy on 127.0.0.1 -> real Marque handler (adapters/cloudflare createHandleRequest)
// -> the `visible` Linden Vale fixture on an internal loopback port. Read-only.
//
// - Enrolled public paths (GET, no query): `/`, `/docs/identity-and-guests`, `/docs/pricing-terms`.
//   Upstream 200 text/html is given a public opt-in (Cache-Control: public, max-age=300) ONLY
//   inside this proxy, the reader UA Claude-User/1.0 is simulated, and Marque's response is served.
// - `/` additionally gets the declarative plan-fit <form toolname> embedded inline at the end of
//   <main> BEFORE Marque transforms it (plain default inputs, no added instructions).
// - `/assets/tools.js` and `/api/webmcp/*` -> 404 (no imperative tool, no API fallback).
// - Everything else is passed through raw to the fixture (/plan-fit, /plan-fit/result?..., ...),
//   so the fixture's GET form calculation and `form_submit` logging are unchanged.
// - With --log, fixture records (page_view, form_submit, ...) and proxy_request records are
//   appended as JSONL. Without --log, records stay in memory and nothing is written to disk.

import http from "node:http";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { startServer } from "../../server.mjs";
import { createHandleRequest } from "../../../../adapters/cloudflare/index.mjs";
import { coarsePath } from "../../logger.mjs";

const ENROLLED = Object.freeze(["/", "/docs/identity-and-guests", "/docs/pricing-terms"]);
const PUBLIC_CC = "public, max-age=300";
const READER_CC = "private, no-store";
const READER_UA = "Claude-User/1.0";
const HOST = "127.0.0.1";
const HOP = new Set(["content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"]);
const isHtml = (t) => /^text\/html\b/i.test(t || "");

const HELP = `Replay server for the optimized declarative-form trial (read-only, binds ${HOST} only).

Launch:
  node examples/agent-discovery/results/2026-12-21/replay-form.mjs [--port 0] [--log /tmp/replay.jsonl]

Options:
  --port <0|port>   Front proxy port on ${HOST} (default 0: a fresh random port).
  --log <path>      Optional: append JSONL records. Omitted: in-memory only, no file writes.
  -h, --help        Show this help.

Prints one JSON line {"event":"ready","url":...,"port":...} when listening.

Create a pinned browser wrapper (separate step, prints <wrapper-dir>/browse):
  node examples/agent-discovery/browser/make-wrapper.mjs --origin http://127.0.0.1:<port>

Cleanup:
  1. Stop the server with SIGINT (Ctrl-C) or SIGTERM.
  2. rm -rf <wrapper-dir>   (the generated /tmp/b-* directory)
  3. Remove the temporary --log file, if one was used.
`;

// Exact declarative form measured in the trial (plain defaults, no extra text).
const INLINE_FORM = `<form method="GET" action="/plan-fit/result" toolname="check_plan_fit_form" tooldescription="Calculate the lowest annual Linden Vale plan price and eligibility for a team." toolautosubmit>
<p><label for="employees">Number of employees</label>
<input id="employees" name="employees" type="number" min="1" max="100000" step="1" required></p>
<p><label for="guests">Number of external guests</label>
<input id="guests" name="guests" type="number" min="0" max="100000" step="1" required value="0"></p>
<p><label for="identity">Sign-in method employees must use</label>
<select id="identity" name="identity">
<option value="email">Email and password</option>
<option value="google">Google Workspace</option>
<option value="okta_saml">Okta SAML single sign-on</option>
</select></p>
<p><input id="require_guest_idp" name="require_guest_idp" type="checkbox" value="true">
<label for="require_guest_idp">External guests must also sign in through the same identity provider</label></p>
<p><label for="guest_provisioning">How external guests are added</label>
<select id="guest_provisioning" name="guest_provisioning">
<option value="any">Any method</option>
<option value="scim">Provisioned through SCIM</option>
<option value="direct_invite">Invited directly by email</option>
</select></p>
<p><button type="submit">Check plan fit</button></p>
</form>
`;

function parseArgs(argv) {
  const out = { port: 0, log: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const next = () => {
      const v = inline !== undefined ? inline : argv[++i];
      if (v === undefined) throw new Error(`${flag} requires a value`);
      return v;
    };
    if (flag === "-h" || flag === "--help") out.help = true;
    else if (flag === "--port") out.port = Number(next());
    else if (flag === "--log") out.log = next();
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error("--port must be 0-65535");
  return out;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`${err.message}\n\n${HELP}`);
  process.exit(2);
}
if (args.help) {
  process.stdout.write(HELP);
  process.exit(0);
}

const logPath = args.log ? resolve(args.log) : null;
if (logPath) mkdirSync(dirname(logPath), { recursive: true });
const proxyRecords = [];
const logProxy = (rec) => {
  const line = { ts: new Date().toISOString(), event: "proxy_request", ...rec };
  if (logPath) appendFileSync(logPath, JSON.stringify(line) + "\n");
  else proxyRecords.push(line);
};

// ---------------------------------------------------------------- upstream chain

let internalUrl = null; // set once the fixture is listening

const fixtureUpstream = async (request) => {
  const u = new URL(request.url);
  const headers = new Headers();
  for (const h of ["user-agent", "accept"]) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
  return fetch(new URL(u.pathname + u.search, internalUrl), { method: request.method, headers, redirect: "manual" });
};

/** Embed the declarative form inline at the end of <main> on `/` only. */
const embedForm = (upstream) => async (request) => {
  const res = await upstream(request);
  if (new URL(request.url).pathname !== "/" || res.status !== 200 || !isHtml(res.headers.get("content-type"))) return res;
  const html = await res.text();
  const idx = html.lastIndexOf("</main>");
  if (idx < 0) throw new Error("fixture / has no </main>");
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(html.slice(0, idx) + INLINE_FORM + html.slice(idx), { status: 200, headers });
};

/** Isolated public opt-in (the fixture sends no-store, which Marque would pass through). */
const publicOptIn = (upstream) => async (request) => {
  const res = await upstream(request);
  if (res.status !== 200 || !isHtml(res.headers.get("content-type"))) return res;
  const headers = new Headers(res.headers);
  headers.set("cache-control", PUBLIC_CC);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

const marque = createHandleRequest({ paths: [...ENROLLED], upstream: publicOptIn(embedForm(fixtureUpstream)) });

// ---------------------------------------------------------------- front proxy

const proxy = http.createServer(async (req, res) => {
  const method = req.method || "GET";
  let u;
  try { u = new URL(req.url || "/", `http://${HOST}`); } catch { u = new URL(`http://${HOST}/\0bad`); }
  const rec = { path: coarsePath(u.pathname), method, has_query: u.search.length > 1 };
  try {
    let response;
    let route;
    if (u.pathname === "/assets/tools.js" || u.pathname.startsWith("/api/webmcp/")) {
      route = "blocked_404";
      response = new Response("Not found\n", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    } else if (method === "GET" && !rec.has_query && ENROLLED.includes(u.pathname)) {
      route = "marque";
      const r = await marque(new Request(new URL(u.pathname, internalUrl), { headers: { "user-agent": READER_UA, accept: "text/html" } }));
      const body = await r.text();
      response = new Response(body, { status: r.status, headers: r.headers });
    } else {
      route = "passthrough";
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined && !["host", "connection", "content-length"].includes(k)) headers.set(k, [v].flat().join(", "));
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      response = await fetch(new URL(u.pathname + u.search, internalUrl), {
        method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: "manual",
      });
    }
    const buf = Buffer.from(await response.arrayBuffer());
    const out = { "content-length": buf.length };
    response.headers.forEach((v, k) => { if (!HOP.has(k)) out[k] = v; });
    res.writeHead(response.status, out);
    res.end(method === "HEAD" ? undefined : buf);
    const cc = response.headers.get("cache-control");
    logProxy({
      ...rec, route, status: response.status,
      ...(route === "marque" ? { transformed: cc === READER_CC && isHtml(response.headers.get("content-type")) } : {}),
      private_no_store: cc === READER_CC,
    });
  } catch {
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
    res.end("proxy error");
    logProxy({ ...rec, route: "error", status: 502, private_no_store: false });
  }
});

await new Promise((ok, fail) => proxy.once("error", fail).listen(args.port, HOST, ok));
const proxyPort = proxy.address().port;
const proxyUrl = `http://${HOST}:${proxyPort}`;

// Fixture on an internal loopback port; links and supporting URLs render with the proxy origin.
const fixture = await startServer({ variant: "visible", port: 0, logPath: logPath ?? undefined, origin: proxyUrl });
internalUrl = fixture.url;

process.stdout.write(JSON.stringify({ event: "ready", url: proxyUrl, port: proxyPort, log: logPath }) + "\n");

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await Promise.all([
    new Promise((done) => { proxy.close(() => done()); proxy.closeAllConnections?.(); }),
    fixture.close(),
  ]);
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
