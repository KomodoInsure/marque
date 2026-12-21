#!/usr/bin/env node
// Opt-in integration experiment: what survives when Marque's real request
// handler rewrites the Linden Vale fixture for AI reader user agents, and
// (with --chrome) what a WebMCP-enabled Chrome can still discover and run on
// the rewritten HTML.
//
// Usage: node examples/agent-discovery/transform-check.mjs [--chrome]
//
// Ephemeral and loopback-only: fixture servers and an optional proxy on
// 127.0.0.1:0 with in-memory loggers, plus an optional throwaway headless
// Chrome profile. All are closed in `finally`; no files are written.
//
// Known limitation: the declarative `<form toolname>` tool reports `Completed`
// with empty output `[]`. The agent gets no structured JSON from the tool call.
// It has to read the page the form navigated to (`/plan-fit/result`) to learn
// the plan and price. The report repeats this under `limitations`.
//
// Exit codes (exit 0 iff report.ok === true):
//   0 every required check passed
//   1 a required check failed (report.ok false) or the run crashed
//   2 bad CLI arguments
//   3 --chrome requested but Chrome was not found (report.ok false)

import http from "node:http";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { createHandleRequest } from "../../adapters/cloudflare/index.mjs";
import { shouldOptimize } from "../../core/index.mjs";
import { launchChrome, WEBMCP_FLAGS, DEFAULT_CHROME } from "./browser/chrome-cdp.mjs";

const ENROLLED = Object.freeze(["/", "/docs/identity-and-guests", "/docs/pricing-terms"]);
const PUBLIC_CC = "public, max-age=300";
const READER_CC = "private, no-store";
const HUMAN_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
const READERS = Object.freeze({ chatgpt_user: "ChatGPT-User/1.0", claude_user: "Claude-User/1.0", perplexity_user: "Perplexity-User/1.0" });
const QUESTION_A = Object.freeze({ employees: 120, guests: 12, identity: "okta_saml", require_guest_idp: true });
const EXPECTED_TOTAL = 43344;
const EXPECTED_TEXT = "$43,344";
const EMPTY_OUTPUT_LIMITATION =
  "Native declarative <form toolname> returns Completed with empty output []: an agent must read the navigated /plan-fit/result page; it receives no structured JSON from the tool call itself.";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isHtml = (type) => /^text\/html\b/i.test(type || "");
const varyHasUA = (v) => String(v || "").split(",").some((x) => x.trim().toLowerCase() === "user-agent");
const countEvents = (records) => records.reduce((c, r) => ((c[r.event] = (c[r.event] || 0) + 1), c), {});
const safeJson = (s) => { try { return JSON.parse(s); } catch { return null; } };

async function waitFor(pred, ms) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(25)) if (pred()) return true;
  return pred();
}

// ------------------------------------------------------------------ survival markers

const MARKERS = [
  "Meadow", "$14 / employee / month", "Grove", "$22 / employee / month",
  "Timber", "$30 / employee / month", "$27 / employee / month", "Canopy", "$48 / employee / month",
  "Okta SAML only for guests provisioned through Okta SCIM with direct email guest invitations disabled",
  "directly invited guests can still sign in by email",
];

export function survival(html) {
  const s = String(html);
  const missing = MARKERS.filter((m) => !s.includes(m));
  return {
    search_hint:
      /<meta name="agent:endpoint" content="[^"]*\/\.well-known\/search\?q=\{query\}"/.test(s) &&
      ['<meta name="agent:instructions"', '<meta name="agent:method" content="GET"', '<meta name="agent:documentation"'].every((m) => s.includes(m)),
    pricing_and_guest_constraints: missing.length === 0,
    ...(missing.length ? { pricing_missing: missing } : {}),
    visible_plan_fit_link: s.includes('<a href="/plan-fit">Check plan fit</a>'),
    registration_script: s.includes("/assets/tools.js"),
    stylesheet_link: s.includes('<link rel="stylesheet" href="/assets/site.css">'),
    docs_links: s.includes('href="/docs/identity-and-guests"') && s.includes('href="/docs/pricing-terms"'),
  };
}

// ------------------------------------------------------------------ upstreams

/** Forward a Web Request to a fixture server (UA + Accept only). */
const fixtureUpstream = (baseUrl) => async (request) => {
  const u = new URL(request.url);
  const headers = new Headers();
  for (const h of ["user-agent", "accept"]) if (request.headers.has(h)) headers.set(h, request.headers.get(h));
  return fetch(new URL(u.pathname + u.search, baseUrl), { method: request.method, headers, redirect: "manual" });
};

/** TEST-ONLY: relabel 200 HTML as public so Marque's policy considers it (the fixture sends no-store). */
const publicOptIn = (upstream) => async (request) => {
  const res = await upstream(request);
  if (res.status !== 200 || !isHtml(res.headers.get("content-type"))) return res;
  const headers = new Headers(res.headers);
  headers.set("cache-control", PUBLIC_CC);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

async function probe(handler, upstream, base, path, ua, accept = "text/html") {
  const mk = () => new Request(new URL(path, base).href, { headers: { "user-agent": ua, accept } });
  const rawRes = await upstream(mk());
  const raw = await rawRes.text();
  const res = await handler(mk());
  const out = await res.text();
  const h = (k) => res.headers.get(k);
  const row = {
    path, user_agent: ua, accept, request_eligible: shouldOptimize(mk(), ENROLLED), status: res.status,
    content_type: h("content-type"), upstream_cache_control: rawRes.headers.get("cache-control"), cache_control: h("cache-control"),
    vary: h("vary"), transformed: out !== raw, raw_bytes: Buffer.byteLength(raw), out_bytes: Buffer.byteLength(out),
  };
  // A reader rewrite must be private, Vary on UA and strictly smaller (no fixed sizes asserted).
  row.reader_rewrite = row.transformed && row.cache_control === READER_CC && varyHasUA(row.vary) && row.out_bytes < row.raw_bytes;
  return { raw, out, row };
}

// ------------------------------------------------------------------ HTTP integration

async function runHttpCheck() {
  const servers = {};
  const checks = [];
  const expect = (name, pass) => checks.push({ name, pass: !!pass });
  try {
    for (const variant of ["advertised", "visible"]) servers[variant] = await startServer({ variant, port: 0 });
    const out = {
      enrolled_paths: ENROLLED, raw_fixture_no_store: {}, public_opt_in: {},
      note: "pricing_and_guest_constraints markers are home-page facts; docs pages are judged by lost_vs_raw (markers present in raw but missing after transform).",
    };
    for (const [variant, { url: base }] of Object.entries(servers)) {
      // (a) unmodified fixture sends Cache-Control: no-store -> always pass-through.
      const raw = fixtureUpstream(base);
      const rawHandler = createHandleRequest({ paths: [...ENROLLED], upstream: raw });
      out.raw_fixture_no_store[variant] = [];
      for (const [client, ua] of [["human_browser", HUMAN_UA], ...Object.entries(READERS)]) {
        const { row } = await probe(rawHandler, raw, base, "/", ua);
        out.raw_fixture_no_store[variant].push({ client, ...row });
        expect(`raw_no_store.${variant}./.${client}.passthrough`, !row.transformed && row.cache_control === "no-store");
      }

      // (b) test-only public opt-in around the same fixture.
      const pub = publicOptIn(raw);
      const handler = createHandleRequest({ paths: [...ENROLLED], upstream: pub });
      const v = (out.public_opt_in[variant] = { home: [], accept_markdown: [], docs: [] });
      const p = `public.${variant}`;

      const human = await probe(handler, pub, base, "/", HUMAN_UA);
      v.home.push({ client: "human_browser", ...human.row });
      expect(`${p}./.human_browser.passthrough`, !human.row.transformed && human.row.cache_control === PUBLIC_CC);

      for (const [client, ua] of Object.entries(READERS)) {
        const r = await probe(handler, pub, base, "/", ua);
        const sv = survival(r.out);
        v.home.push({ client, ...r.row, survival_out: sv });
        for (const [name, pass] of Object.entries({
          transformed: r.row.reader_rewrite, search_hint_survives: sv.search_hint,
          pricing_and_guest_constraints_survive: sv.pricing_and_guest_constraints, docs_links_survive: sv.docs_links,
          registration_script_stripped: !sv.registration_script,
          ...(variant === "visible" ? { plan_fit_link_survives: sv.visible_plan_fit_link } : {}),
        })) expect(`${p}./.${client}.${name}`, pass);
        if (client === "claude_user") v.survival_raw = survival(r.raw);
      }

      for (const [client, ua] of [["human_browser", HUMAN_UA], ["claude_user", READERS.claude_user]]) {
        const { row } = await probe(handler, pub, base, "/", ua, "text/markdown");
        v.accept_markdown.push({ client, ...row });
        expect(`${p}.accept_markdown.${client}.${client === "human_browser" ? "passthrough_html" : "transformed_html_not_markdown"}`,
          isHtml(row.content_type) && (client === "human_browser" ? !row.transformed && row.cache_control === PUBLIC_CC : row.transformed));
      }

      for (const path of ENROLLED.slice(1)) {
        const r = await probe(handler, pub, base, path, READERS.claude_user);
        const [sv, svRaw] = [survival(r.out), survival(r.raw)];
        v.docs.push({ client: "claude_user", ...r.row, survival_out: sv, lost_vs_raw: Object.keys(svRaw).filter((k) => svRaw[k] === true && !sv[k]) });
        expect(`${p}.${path}.claude_user.transformed`, r.row.reader_rewrite);
        expect(`${p}.${path}.claude_user.search_hint_and_docs_links_survive`, sv.search_hint && sv.docs_links);
        expect(`${p}.${path}.claude_user.registration_script_stripped`, !sv.registration_script);
      }

      // Search endpoint: not enrolled, has a query string -> untouched markdown.
      const search = await probe(handler, pub, base, "/.well-known/search?q=Timber+Okta+SAML", READERS.claude_user, "text/markdown");
      v.search_endpoint = { ...search.row, body_starts: search.out.split("\n")[0] };
      expect(`${p}.search_endpoint.passthrough_markdown`, !search.row.transformed && !search.row.request_eligible &&
        search.row.status === 200 && search.row.content_type === "text/markdown; charset=utf-8");
    }

    out.fixture_log_event_counts = Object.fromEntries(Object.entries(servers).map(([k, s]) => [k, countEvents(s.logger.records)]));
    const failed = checks.filter((c) => !c.pass).map((c) => c.name);
    out.summary = { checks: checks.length, passed: checks.length - failed.length, failed };
    out.ok = failed.length === 0;
    return out;
  } finally {
    await Promise.all(Object.values(servers).map((s) => s.close()));
  }
}

// ------------------------------------------------------------------ Chrome probe

const EXPERIMENT_HOME = "/experiment/marque-home";
const EXPERIMENT_FORM = "/experiment/declarative-fit";
const FORM_SEL = 'form[toolname="check_plan_fit_form"]';

/** Experimental page served ONLY by the disposable proxy, never by the fixture. */
const DECLARATIVE_FIT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Declarative plan fit (experiment) | Linden Vale</title>
<link rel="stylesheet" href="/assets/site.css"><script src="/assets/tools.js" defer></script>
</head><body><main>
<h1>Check plan fit (declarative WebMCP experiment)</h1>
<p>Enter your team size and sign-in requirements to see which Linden Vale plan fits and what it costs per year, billed annually in US dollars.</p>
<form method="GET" action="/plan-fit/result" toolname="check_plan_fit_form" tooldescription="Calculate the lowest annual Linden Vale plan price and eligibility for a team." toolautosubmit>
<p><label for="employees">Number of employees</label> <input id="employees" name="employees" type="number" min="1" max="100000" step="1" required></p>
<p><label for="guests">Number of external guests</label> <input id="guests" name="guests" type="number" min="0" max="100000" step="1" required value="0"></p>
<p><label for="identity">Sign-in method employees must use</label> <select id="identity" name="identity">
<option value="email">Email and password</option><option value="google">Google Workspace</option><option value="okta_saml">Okta SAML single sign-on</option>
</select></p>
<p><input id="require_guest_idp" name="require_guest_idp" type="checkbox" value="true"> <label for="require_guest_idp">External guests must also sign in through the same identity provider</label></p>
<p><label for="guest_provisioning">How external guests are added</label> <select id="guest_provisioning" name="guest_provisioning">
<option value="any">Any method</option><option value="scim">Provisioned through SCIM</option><option value="direct_invite">Invited directly by email</option>
</select></p>
<p><button type="submit">Check plan fit</button></p>
</form>
<p>Plan details: <a href="/">Pricing</a>, <a href="/docs/identity-and-guests">Identity and external guests</a>, <a href="/docs/pricing-terms">Pricing terms</a>.</p>
</main></body></html>
`;

/**
 * Disposable proxy in front of the `visible` fixture. EXPERIMENT_HOME is the fixture `/` and
 * EXPERIMENT_FORM is the page above, each sent through createHandleRequest as Claude-User/1.0.
 * Every other path is passed through raw (control `/`, assets, API, /plan-fit/result).
 */
async function startProxy(visibleUrl) {
  const handlers = {
    [EXPERIMENT_HOME]: [new URL("/", visibleUrl), createHandleRequest({ paths: ["/"], upstream: publicOptIn(fixtureUpstream(visibleUrl)) })],
    [EXPERIMENT_FORM]: [new URL(EXPERIMENT_FORM, "http://127.0.0.1/"), createHandleRequest({
      paths: [EXPERIMENT_FORM],
      upstream: async () => new Response(DECLARATIVE_FIT_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": PUBLIC_CC } }),
    })],
  };
  const marqueLog = [];
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      let response;
      if (handlers[u.pathname]) {
        const [target, handle] = handlers[u.pathname];
        const r = await handle(new Request(target, { headers: { "user-agent": READERS.claude_user, accept: "text/html" } }));
        const body = await r.text();
        marqueLog.push({ route: u.pathname, cache_control: r.headers.get("cache-control"), vary: r.headers.get("vary"), body });
        response = new Response(body, { status: r.status, headers: r.headers });
      } else {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (v !== undefined && !["host", "connection", "content-length"].includes(k)) headers.set(k, [v].flat().join(", "));
        }
        const chunks = [];
        for await (const c of req) chunks.push(c);
        response = await fetch(new URL(u.pathname + u.search, visibleUrl), {
          method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: "manual",
        });
      }
      const buf = Buffer.from(await response.arrayBuffer());
      const outHeaders = { "content-length": buf.length };
      response.headers.forEach((v, k) => {
        if (!["content-length", "content-encoding", "transfer-encoding", "connection"].includes(k)) outHeaders[k] = v;
      });
      res.writeHead(response.status, outHeaders);
      res.end(req.method === "HEAD" ? undefined : buf);
    } catch {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("proxy error");
    }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    marqueLog,
    close: () => new Promise((done) => { server.close(() => done()); server.closeAllConnections?.(); }),
  };
}

/** Fresh headless Chrome per probe, with a minimal CDP page tracking WebMCP tools/responses. Always closed. */
async function withPage(chromePath, fn) {
  const browser = await launchChrome({ chromePath, extraFlags: WEBMCP_FLAGS });
  try {
    const s = browser.session;
    const state = { tools: new Map(), responses: new Map(), mainFrameId: null, navigations: [] };
    s.on((m, p) => {
      if (m === "Page.frameNavigated" && !p.frame.parentId) {
        state.mainFrameId = p.frame.id;
        state.navigations.push(p.frame.url);
        for (const [k, t] of state.tools) if (t.frameId === p.frame.id) state.tools.delete(k);
      } else if (m === "WebMCP.toolsAdded") for (const t of p.tools) state.tools.set(t.name, t);
      else if (m === "WebMCP.toolsRemoved") for (const t of p.tools) state.tools.delete(t.name);
      else if (m === "WebMCP.toolResponded") state.responses.set(p.invocationId, p);
    });
    for (const m of ["Page.enable", "DOM.enable", "WebMCP.enable"]) await s.send(m).catch((e) => { if (m !== "DOM.enable") throw e; });
    await s.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.open = () => null;" });
    state.mainFrameId = (await s.send("Page.getFrameTree")).frameTree.frame.id;
    const page = {
      s, state,
      async evaluate(expression) {
        const r = await s.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error("page script failed");
        return r.result.value;
      },
      async navigate(url) {
        const loaded = s.waitFor("Page.loadEventFired", () => true, 15000).catch(() => null);
        const r = await s.send("Page.navigate", { url }, 15000);
        if (r.errorText) throw new Error(`navigation failed: ${r.errorText}`);
        await loaded;
        await sleep(700); // let deferred scripts register tools
      },
      tools: () => [...state.tools.values()].filter((t) => t.frameId === state.mainFrameId),
      async invoke(tool, input, waitMs = 15000) {
        const { invocationId } = await s.send("WebMCP.invokeTool", { frameId: tool.frameId, toolName: tool.name, input });
        if (waitMs) await waitFor(() => state.responses.has(invocationId), waitMs);
        return invocationId;
      },
    };
    return await fn(page);
  } finally {
    await browser.close();
  }
}

const DOM_PROBE = `(() => ({
  url: location.href,
  title: document.title,
  agent_endpoint_meta: !!document.querySelector('meta[name="agent:endpoint"][content*="/.well-known/search?q={query}"]'),
  plan_fit_anchor: [...document.querySelectorAll('a[href="/plan-fit"]')].some(a => a.textContent.trim() === "Check plan fit"),
  tools_js_script: !!document.querySelector('script[src="/assets/tools.js"]'),
  stylesheet_link: !!document.querySelector('link[rel="stylesheet"]'),
  model_context_present: !!(document.modelContext || navigator.modelContext),
  form: (f => f && { toolname: f.getAttribute("toolname"), tooldescription: f.getAttribute("tooldescription"),
    toolautosubmit_attr: f.hasAttribute("toolautosubmit"), action: f.getAttribute("action"), method: f.getAttribute("method"),
    fields: [...f.elements].filter(e => e.name).map(e => ({ name: e.name, tag: e.tagName.toLowerCase(), type: e.type })) })
    (document.querySelector('${FORM_SEL}')),
}))()`;

/** Fit `values` to Chrome's derived schema (string-typed fields get strings) and note where it differs from the script tool's. */
function adaptToSchema(schema, values) {
  const props = schema?.properties || {};
  const required = new Set(schema?.required || []);
  const input = { ...values };
  const notes = [];
  for (const [k, v] of Object.entries(values)) {
    if (!props[k]) notes.push(`schema quirk: no property "${k}"; sent as-is.`);
    else if (props[k].type === "string" && typeof v !== "string") {
      input[k] = String(v);
      notes.push(`schema quirk: "${k}" declared as string; sent ${JSON.stringify(input[k])}.`);
    }
  }
  for (const k of ["employees", "guests"]) {
    if (props[k]?.type === "number") notes.push(`schema quirk: <input type="number" name="${k}"> maps to type "number"${props[k].multipleOf ? ` + multipleOf ${props[k].multipleOf}` : ""}, not "integer".`);
  }
  if (props.require_guest_idp && props.require_guest_idp.type !== "boolean") notes.push(`schema quirk: checkbox require_guest_idp maps to ${JSON.stringify(props.require_guest_idp)}, not boolean.`);
  const optional = ["identity", "guest_provisioning"].filter((k) => props[k] && !required.has(k));
  if (optional.length) notes.push(`schema note: <select> fields ${optional.join(", ")} are not in "required" (they always have a default option), unlike the script tool which requires identity.`);
  return { input, notes };
}

const toolCalls = (logger) => logger.records.filter((r) => r.event === "webmcp_tool_call");

/** (i) Control: unmodified fixture HTML with its script-registered tool must still work. */
async function probeControl(page, proxy, logger) {
  const before = toolCalls(logger).length;
  await page.navigate(proxy.url + "/");
  const [dom, tools, passive] = [await page.evaluate(DOM_PROBE), page.tools(), toolCalls(logger).length - before];
  const tool = tools.find((t) => t.name === "check_compatibility");
  const r = { dom, registered_tools: tools.map((t) => t.name), passive_webmcp_tool_calls: passive, invocation: null };
  if (tool) {
    const id = await page.invoke(tool, { ...QUESTION_A });
    await sleep(150);
    const resp = page.state.responses.get(id);
    const out = resp?.output;
    const logged = toolCalls(logger).slice(before).map((c) => ({ status: c.status, recommended_plan: c.params.recommended_plan, annual_total_usd: c.params.annual_total_usd }));
    r.invocation = {
      input: { ...QUESTION_A },
      status: resp?.status ?? "no_response",
      recommended_plan: out?.recommended_plan?.id ?? out?.recommended_plan ?? null,
      annual_total_usd: out?.annual_total_usd ?? null,
      output_mentions_43344: JSON.stringify(out ?? null).includes(String(EXPECTED_TOTAL)),
      webmcp_tool_call_records_added: logged.length,
      logged,
    };
  }
  const inv = r.invocation;
  r.verified = !!tool && passive === 0 && inv?.status === "Completed" && inv.annual_total_usd === EXPECTED_TOTAL &&
    inv.logged.length === 1 && inv.logged[0].recommended_plan === "timber" && inv.logged[0].annual_total_usd === EXPECTED_TOTAL;
  return r;
}

/** (ii) Marque's real reader output for `/` must lose the script tool but keep the hints. */
async function probeOptimized(page, proxy, logger) {
  const [before, idx] = [toolCalls(logger).length, proxy.marqueLog.length];
  await page.navigate(proxy.url + EXPERIMENT_HOME);
  const served = proxy.marqueLog[idx];
  const dom = await page.evaluate(DOM_PROBE);
  const r = {
    note: "Chrome loads the page with its own UA; the proxy sends Claude-User/1.0 to createHandleRequest so Chrome renders Marque's real reader output.",
    transformed: served?.cache_control === READER_CC && !survival(served.body).registration_script,
    served_cache_control: served?.cache_control ?? null,
    served_vary: served?.vary ?? null,
    registered_tools: page.tools().map((t) => t.name),
    webmcp_tool_call_records_added: toolCalls(logger).length - before,
    dom,
  };
  r.verified = r.transformed && r.registered_tools.length === 0 && r.webmcp_tool_call_records_added === 0 &&
    dom.agent_endpoint_meta && dom.plan_fit_anchor && !dom.tools_js_script;
  return r;
}

/** (iii) Experimental declarative <form toolname> through the real handler: register, invoke, verify the roundtrip. */
async function probeDeclarative(page, proxy, logger) {
  const submits = () => logger.records.filter((x) => x.event === "form_submit");
  const [submitsBefore, idx] = [submits().length, proxy.marqueLog.length];
  await page.navigate(proxy.url + EXPERIMENT_FORM);
  const served = proxy.marqueLog[idx];
  const servedSv = served ? survival(served.body) : {};
  const [dom, tools, limitations] = [await page.evaluate(DOM_PROBE), page.tools(), []];
  const tool = tools.find((t) => t.name === "check_plan_fit_form");
  const r = {
    served_transformed: served?.cache_control === READER_CC,
    served_cache_control: served?.cache_control ?? null,
    served_stripped: { tools_js: !servedSv.registration_script, site_css: !servedSv.stylesheet_link },
    form: dom.form,
    registered_tools: tools.map((t) => t.name),
    registered: tool ? { ...tool, autosubmit: !!tool.annotations?.autosubmit } : null,
    markup_survived: !!(dom.form?.toolname === "check_plan_fit_form" && dom.form.toolautosubmit_attr && dom.form.tooldescription),
    script_tool_stripped: !tools.some((t) => t.name === "check_compatibility") && !dom.tools_js_script,
    declarative_registered: !!tool,
    submission_mode: "not_submitted", // | "native_autosubmit" | "external_requestSubmit_confirmation"
    autosubmit_worked: false, external_confirmation_used: false,
    form_submit_logged: false, rendered_expected_result: false, invoked_roundtrip_verified: false,
    invocation: null, limitations,
  };
  if (!tool) {
    limitations.push("Chrome did not register the declarative form as a WebMCP tool; no invocation attempted.");
  } else {
    const schema = typeof tool.inputSchema === "string" ? safeJson(tool.inputSchema) : tool.inputSchema;
    if (typeof tool.inputSchema === "string") limitations.push("inputSchema arrived as a JSON string, not an object.");
    const { input, notes } = adaptToSchema(schema, { ...QUESTION_A, guest_provisioning: "any" });
    limitations.push(...notes);
    const inv = (r.invocation = { input, invoke_error: null });
    const navsBefore = page.state.navigations.length;
    const navigated = () => page.state.navigations.length > navsBefore;
    let id; // invocationId
    try { id = await page.invoke(tool, input, 0); } catch (e) { inv.invoke_error = e.message; }
    if (!id) {
      limitations.push(`WebMCP.invokeTool rejected the declarative call: ${inv.invoke_error}`);
    } else {
      // Give toolautosubmit 2.5s to submit natively; otherwise confirm externally, as browse.mjs does.
      // autosubmit_worked means Chrome navigated on its own, without our requestSubmit().
      r.autosubmit_worked = await waitFor(navigated, 2500);
      if (!r.autosubmit_worked) {
        inv.filled_values_before_confirmation = await page.evaluate(`(f => f && Object.fromEntries(new FormData(f)))(document.querySelector('${FORM_SEL}'))`).catch(() => null);
        try {
          const { object } = await page.s.send("DOM.resolveNode", { backendNodeId: tool.backendNodeId });
          await page.s.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function () { if (this instanceof HTMLFormElement) this.requestSubmit(); }" });
          r.external_confirmation_used = true;
          limitations.push("toolautosubmit did not navigate on its own within 2.5s; external requestSubmit() confirmation was used.");
        } catch (e) { limitations.push(`requestSubmit() confirmation failed: ${e.message}`); }
      }
      await waitFor(() => page.state.responses.has(id), 15000);
      await waitFor(navigated, 3000);
      await page.s.waitFor("Page.loadEventFired", () => true, 5000).catch(() => null);
      await sleep(300);
      const resp = page.state.responses.get(id);
      if (!resp) {
        limitations.push("WebMCP.toolResponded never arrived for the declarative invocation.");
        await page.s.send("WebMCP.cancelInvocation", { invocationId: id }).catch(() => {});
      }
      inv.tool_status = resp?.status ?? "no_response";
      inv.tool_error = resp?.errorText ?? resp?.exception?.description?.split("\n")[0] ?? null;
      inv.tool_output_excerpt = resp?.output === undefined ? null : JSON.stringify(resp.output).slice(0, 400);
      inv.page_after = await page.evaluate(`(() => ({ url: location.href, pathname: location.pathname,
        text_has_total: !!document.body && document.body.innerText.includes(${JSON.stringify(EXPECTED_TEXT)}),
        recommended_heading: (document.querySelector("#recommendation h2") || {}).textContent || null }))()`).catch(() => null);
      inv.navigated_to_result = inv.page_after?.pathname === "/plan-fit/result";
      inv.form_submit_records = submits().slice(submitsBefore).map((x) => ({ status: x.status, params: x.params }));
      r.submission_mode = !navigated() && !inv.navigated_to_result ? "not_submitted"
        : r.external_confirmation_used ? "external_requestSubmit_confirmation" : "native_autosubmit";
      r.form_submit_logged = inv.form_submit_records.some(({ status, params: x }) => status === 200 &&
        x.recommended_plan === "timber" && x.annual_total_usd === EXPECTED_TOTAL && x.employees === 120 &&
        x.guests === 12 && x.identity === "okta_saml" && x.require_guest_idp === true);
      r.rendered_expected_result = !!inv.page_after?.text_has_total;
      r.invoked_roundtrip_verified = inv.tool_status === "Completed" && inv.navigated_to_result && r.form_submit_logged && r.rendered_expected_result;
      inv.tool_output_empty = resp?.output == null || (typeof resp.output === "object" && Object.keys(resp.output).length === 0);
      if (inv.tool_status === "Completed" && inv.tool_output_empty) limitations.push(`${EMPTY_OUTPUT_LIMITATION} Observed output: ${inv.tool_output_excerpt ?? "none"}.`);
    }
  }
  r.verified = r.markup_survived && r.script_tool_stripped && r.declarative_registered && r.invoked_roundtrip_verified;
  return r;
}

async function runChromeProbe() {
  const chromePath = process.env.BROWSE_CHROME || process.env.CHROME_PATH || DEFAULT_CHROME;
  if (!chromePath || !existsSync(chromePath)) return { available: false, ok: false, reason: "chrome_not_found", chrome_path: chromePath || null };
  let visible, proxy;
  try {
    visible = await startServer({ variant: "visible", port: 0 });
    proxy = await startProxy(visible.url);
    const run = (probeFn) => withPage(chromePath, (page) => probeFn(page, proxy, visible.logger));
    const result = { available: true, chrome_flags: WEBMCP_FLAGS, proxy_routes: { control: "/", optimized: EXPERIMENT_HOME, declarative: EXPERIMENT_FORM } };
    result.control_unmodified_html = await run(probeControl);
    result.optimized_html_loses_script_tool = await run(probeOptimized);
    result.declarative_webmcp_form_survives_transform = await run(probeDeclarative);
    result.visible_log_event_counts = countEvents(visible.logger.records);
    result.notes = [
      "not_found events are Chrome's automatic /favicon.ico requests (one per fresh browser), proxied raw to the fixture.",
      EMPTY_OUTPUT_LIMITATION,
    ];
    const required = ["control_unmodified_html", "optimized_html_loses_script_tool", "declarative_webmcp_form_survives_transform"];
    result.failed = required.filter((k) => result[k].verified !== true);
    result.ok = result.failed.length === 0;
    return result;
  } finally {
    if (proxy) await proxy.close();
    if (visible) await visible.close();
  }
}

// ------------------------------------------------------------------ entrypoints

export async function runTransformCheck({ chrome = false } = {}) {
  const report = {
    experiment: "marque-transform-check",
    generated_at: new Date().toISOString(),
    node_version: process.version,
    http: await runHttpCheck(),
    chrome: chrome ? await runChromeProbe() : { skipped: true, reason: "pass --chrome to run the browser probe" },
    limitations: [EMPTY_OUTPUT_LIMITATION],
  };
  report.ok = report.http.ok === true && (!chrome || report.chrome.ok === true);
  return report;
}

async function main(argv) {
  const unknown = argv.filter((a) => a !== "--chrome");
  if (unknown.length) {
    process.stderr.write(`unknown argument: ${unknown[0]}\nusage: node examples/agent-discovery/transform-check.mjs [--chrome]\n`);
    return 2;
  }
  const chrome = argv.includes("--chrome");
  const report = await runTransformCheck({ chrome });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (report.ok === true) return 0;
  return chrome && report.chrome.available === false ? 3 : 1;
}

const isMain = (() => {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();

if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => { process.stderr.write(`transform-check failed: ${err?.stack || err}\n`); process.exitCode = 1; },
  );
}
