#!/usr/bin/env node
// Optional WebMCP positive control in real headless Chrome. No dependencies (Node 22+).
//
//   node examples/agent-discovery/positive-control.mjs
//   CHROME_PATH=/path/to/chrome node examples/agent-discovery/positive-control.mjs
//   (BROWSE_CHROME is honoured too when CHROME_PATH is unset.)
//
// For each flag set it starts a fresh `advertised` site on 127.0.0.1:0 with a temp
// NDJSON log, launches headless Chrome with a temp profile, loads the home page and
// reads only what Chrome itself exposes. Nothing is polyfilled or injected into the page.
//
//   1. Passive load: is check_compatibility registered natively, and does the log
//      show zero webmcp_tool_call events?
//   2. Native invocation (only if Chrome registered the tool):
//      a. CDP WebMCP.invokeTool, the agent-side path, and
//      b. the page's own document.modelContext.executeTool(tool, input),
//      each checked for Timber $43,344 plus the direct-invite caveat and exactly one
//      new webmcp_tool_call in the log.
//
// Prints one JSON report. Exit 0: positive control passed. Exit 1: Chrome exposed
// WebMCP but a check failed. Exit 3: Chrome or a native WebMCP API was unavailable.
// Chrome is killed by PID, the server closed and temp dirs removed on every path.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./server.mjs";
import { CAVEATS } from "./pricing.mjs";

const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const CHROME = process.env.CHROME_PATH || process.env.BROWSE_CHROME || DEFAULT_CHROME;
const FLAG_SETS = [
  [],
  ["--enable-features=WebMCPTesting"],
  ["--enable-features=WebMCP"],
  ["--enable-features=WebMCP,WebMCPTesting"],
];
const TOOL = "check_compatibility";
const INPUT = { employees: 120, guests: 12, identity: "okta_saml", require_guest_idp: true };
const EXPECT = { plan: "timber", total: 43344, caveat: CAVEATS.timberGuestIdp };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const live = new Set(); // { proc, root } still to clean up
let hooks = null;

const isAlive = (proc) => proc?.pid !== undefined && proc.exitCode === null && proc.signalCode === null;

function signalChrome(proc, signal) {
  if (!isAlive(proc)) return;
  try { process.kill(-proc.pid, signal); } catch {}
  try { proc.kill(signal); } catch {}
}

/** Resolve when `promise` settles or after `ms`; the timer never outlives it. */
function waitAtMost(promise, ms) {
  let t;
  const timeout = new Promise((r) => { t = setTimeout(r, ms); t.unref?.(); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function hardStop() {
  for (const h of live) {
    signalChrome(h.proc, "SIGKILL");
    try { rmSync(h.root, { recursive: true, force: true }); } catch {}
  }
  live.clear();
  detachHooks();
}

function attachHooks() {
  if (hooks) return;
  const onSignal = (sig) => {
    hardStop();
    if (process.listenerCount(sig) === 0) process.exit(sig === "SIGINT" ? 130 : sig === "SIGHUP" ? 129 : 143);
  };
  hooks = { exit: hardStop, SIGINT: onSignal, SIGTERM: onSignal, SIGHUP: onSignal };
  for (const [ev, fn] of Object.entries(hooks)) process.on(ev, fn);
}

function detachHooks() {
  if (!hooks) return;
  for (const [ev, fn] of Object.entries(hooks)) process.off(ev, fn);
  hooks = null;
}

function track(handle) {
  live.add(handle);
  if (live.size === 1) attachHooks();
}

function untrack(handle) {
  live.delete(handle);
  if (live.size === 0) detachHooks();
}

// --- minimal CDP client --------------------------------------------------------

async function cdpConnect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error("devtools connection failed"));
  });
  let seq = 0;
  const pending = new Map();
  const events = [];
  const waiters = new Set();
  let closed = false;
  // Reject everything outstanding and clear its timers once the socket is gone.
  const teardown = () => {
    if (closed) return;
    closed = true;
    const err = new Error("devtools connection closed");
    for (const { reject } of [...pending.values()]) reject(err);
    pending.clear();
    for (const w of [...waiters]) w.cancel(err);
    waiters.clear();
  };
  ws.onclose = teardown;
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(Object.assign(new Error(msg.error.message), { code: msg.error.code })) : resolve(msg.result || {});
    } else if (msg.method) {
      events.push(msg);
      for (const w of [...waiters]) w(msg);
    }
  };
  const send = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(new Error("devtools connection closed"));
      const id = ++seq;
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`timed out: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      try { ws.send(JSON.stringify({ id, method, params })); } catch {
        pending.get(id)?.reject(new Error("devtools connection closed"));
        pending.delete(id);
      }
    });
  const waitFor = (method, pred = () => true, timeoutMs = 15000) => {
    const p = new Promise((resolve, reject) => {
      const hit = events.find((m) => m.method === method && pred(m.params || {}));
      if (hit) return resolve(hit.params || {});
      if (closed) return reject(new Error("devtools connection closed"));
      const done = () => { clearTimeout(t); waiters.delete(w); };
      const w = (m) => {
        if (m.method === method && pred(m.params || {})) { done(); resolve(m.params || {}); }
      };
      w.cancel = (err) => { done(); reject(err); };
      const t = setTimeout(() => w.cancel(new Error(`timed out waiting for ${method}`)), timeoutMs);
      waiters.add(w);
    });
    p.catch(() => {}); // an un-awaited waiter must not become an unhandled rejection
    return p;
  };
  return { send, waitFor, events, close: () => { try { ws.close(); } catch {} teardown(); } };
}

async function evaluate(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}

// --- helpers --------------------------------------------------------------------

const readLog = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const toolCalls = (path) => readLog(path).filter((r) => r.event === "webmcp_tool_call");

function parseOutput(output) {
  if (typeof output === "string") {
    try { return JSON.parse(output); } catch { return output; }
  }
  return output;
}

function checkResult(value) {
  const failures = [];
  if (value?.recommended_plan?.id !== EXPECT.plan) failures.push(`recommended_plan ${value?.recommended_plan?.id}`);
  if (value?.annual_total_usd !== EXPECT.total) failures.push(`annual_total_usd ${value?.annual_total_usd}`);
  if (!Array.isArray(value?.caveats) || !value.caveats.includes(EXPECT.caveat)) failures.push("direct-invite caveat missing");
  return failures;
}

function summary(value) {
  return value && typeof value === "object"
    ? {
        recommended_plan: value.recommended_plan?.id ?? null,
        annual_total_usd: value.annual_total_usd ?? null,
        employee_annual_usd: value.employee_annual_usd ?? null,
        guest_annual_usd: value.guest_annual_usd ?? null,
        free_guests: value.free_guests ?? null,
        billable_guests: value.billable_guests ?? null,
        direct_invite_caveat: Array.isArray(value.caveats) && value.caveats.includes(EXPECT.caveat),
      }
    : { raw_type: typeof value };
}

// Reads Chrome's native surfaces. No assignments to page globals.
const SURFACE_JS = `(() => {
  const shape = (o) => {
    if (!o) return null;
    const names = new Set(Object.keys(o));
    for (let p = Object.getPrototypeOf(o); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const n of Object.getOwnPropertyNames(p)) if (n !== "constructor") names.add(n);
    }
    return { type: Object.prototype.toString.call(o), members: [...names].sort() };
  };
  return {
    is_secure_context: window.isSecureContext,
    document_modelContext: shape(document.modelContext),
    navigator_modelContext: shape(navigator.modelContext),
    navigator_modelContextTesting: shape(navigator.modelContextTesting),
    document_modelContextTesting: shape(document.modelContextTesting),
  };
})()`;

const GET_TOOLS_JS = `(async () => {
  const mc = document.modelContext;
  if (!mc || typeof mc.getTools !== "function") return null;
  const tools = await mc.getTools();
  return tools.map((t) => ({ name: t.name, annotations: t.annotations ? { ...t.annotations } : null,
    input_schema_keys: t.inputSchema ? Object.keys(t.inputSchema.properties || {}) : null }));
})()`;

const EXECUTE_JS = (input) => `(async () => {
  const mc = document.modelContext;
  const tool = (await mc.getTools()).find((t) => t.name === ${JSON.stringify(TOOL)});
  if (!tool) throw new Error("tool not registered");
  const out = await mc.executeTool(tool, ${JSON.stringify(input)});
  return { type: typeof out, value: typeof out === "string" ? out : JSON.stringify(out) };
})()`;

// --- one probe ------------------------------------------------------------------

async function probe(flags) {
  const root = mkdtempSync(join(tmpdir(), "lv-webmcp-"));
  const profile = join(root, "profile");
  const logPath = join(root, "run.ndjson");
  const report = { flags, passive: null, cdp_invoke: null, page_execute: null, failures: [] };
  const handle = { root, proc: null };
  track(handle);
  let site;
  let cdp;
  try {
    site = await startServer({ variant: "advertised", port: 0, logPath });
    handle.proc = spawn(CHROME, [
      "--headless=new", "--no-first-run", "--no-default-browser-check",
      "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      `--user-data-dir=${profile}`, "--disable-extensions", "--disable-sync",
      "--disable-background-networking", "--disable-component-update",
      "--password-store=basic", "--use-mock-keychain",
      ...flags, "about:blank",
    ], { stdio: "ignore", detached: true });
    // A binary that cannot be spawned emits "error" and never "exit".
    const proc = handle.proc;
    handle.exited = new Promise((r) => { proc.once("exit", r); proc.once("error", r); });

    let port;
    const portFile = join(profile, "DevToolsActivePort");
    for (let i = 0; i < 150 && !port; i++) {
      if (!isAlive(handle.proc)) throw new Error("chrome exited during startup");
      if (existsSync(portFile)) {
        const [p, path] = readFileSync(portFile, "utf8").split("\n");
        if (p && path) port = Number(p);
      }
      if (!port) await sleep(100);
    }
    if (!port) throw new Error("devtools port not found");
    const devtools = `http://127.0.0.1:${port}`;

    const version = await (await fetch(`${devtools}/json/version`)).json();
    report.browser = version.Browser;
    const protocol = await (await fetch(`${devtools}/json/protocol`)).json();
    const domain = protocol.domains.find((d) => d.domain === "WebMCP");
    report.cdp_webmcp_domain = domain
      ? { commands: domain.commands.map((c) => c.name), events: domain.events.map((e) => e.name) }
      : null;

    const target = await (await fetch(`${devtools}/json/new?about:blank`, { method: "PUT" })).json();
    cdp = await cdpConnect(target.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    if (domain) await cdp.send("WebMCP.enable");

    const loaded = cdp.waitFor("Page.loadEventFired");
    const nav = await cdp.send("Page.navigate", { url: `${site.url}/` });
    await loaded;
    await sleep(500);

    // 1. passive load
    const surfaces = await evaluate(cdp, SURFACE_JS);
    const pageTools = await evaluate(cdp, GET_TOOLS_JS);
    const added = cdp.events
      .filter((m) => m.method === "WebMCP.toolsAdded")
      .flatMap((m) => m.params.tools)
      .filter((t) => t.name === TOOL);
    const passiveCalls = toolCalls(logPath).length;
    report.passive = {
      surfaces,
      page_getTools: pageTools,
      cdp_toolsAdded: added.map((t) => ({ name: t.name, annotations: t.annotations, frame_matches: t.frameId === nav.frameId })),
      registered: added.length > 0 || Boolean(pageTools?.some((t) => t.name === TOOL)),
      logged_events: readLog(logPath).map((r) => `${r.event} ${r.path} ${r.status}`),
      webmcp_tool_call_events: passiveCalls,
    };
    if (passiveCalls !== 0) report.failures.push("passive load logged a webmcp_tool_call");
    if (!report.passive.registered) return report;
    if (added.length && added[0].annotations?.readOnly !== true) report.failures.push("readOnly annotation not set");

    // 2a. native invocation through the CDP WebMCP domain
    if (domain?.commands.some((c) => c.name === "invokeTool")) {
      const before = toolCalls(logPath).length;
      const { invocationId } = await cdp.send("WebMCP.invokeTool", { frameId: nav.frameId, toolName: TOOL, input: INPUT });
      const responded = await cdp.waitFor("WebMCP.toolResponded", (p) => p.invocationId === invocationId);
      const value = parseOutput(responded.output);
      const calls = toolCalls(logPath).slice(before);
      const failures = responded.status === "Completed" ? checkResult(value) : [`status ${responded.status}: ${responded.errorText}`];
      if (calls.length !== 1) failures.push(`expected 1 webmcp_tool_call, saw ${calls.length}`);
      report.cdp_invoke = {
        status: responded.status,
        output_type: typeof responded.output,
        result: summary(value),
        logged: calls.map((c) => ({ event: c.event, status: c.status, params: c.params })),
        passed: failures.length === 0,
      };
      report.failures.push(...failures.map((f) => `cdp_invoke: ${f}`));
    }

    // 2b. native invocation through the page's own modelContext.executeTool
    if (surfaces.document_modelContext?.members.includes("executeTool")) {
      const before = toolCalls(logPath).length;
      const out = await evaluate(cdp, EXECUTE_JS(INPUT));
      const value = parseOutput(out.value);
      const calls = toolCalls(logPath).slice(before);
      const failures = checkResult(value);
      if (calls.length !== 1) failures.push(`expected 1 webmcp_tool_call, saw ${calls.length}`);
      report.page_execute = {
        returned_type: out.type,
        result: summary(value),
        logged: calls.map((c) => ({ event: c.event, status: c.status, params: c.params })),
        passed: failures.length === 0,
      };
      report.failures.push(...failures.map((f) => `page_execute: ${f}`));
    }
    return report;
  } catch (err) {
    report.failures.push(`probe error: ${err.message}`);
    return report;
  } finally {
    cdp?.close();
    const proc = handle.proc;
    if (isAlive(proc)) {
      signalChrome(proc, "SIGTERM");
      await waitAtMost(handle.exited, 2000);
    }
    if (isAlive(proc)) {
      signalChrome(proc, "SIGKILL");
      await waitAtMost(handle.exited, 2000);
    }
    await site?.close();
    for (let i = 0; i < 5 && existsSync(root); i++) {
      try { rmSync(root, { recursive: true, force: true }); } catch { await sleep(200); }
    }
    report.cleaned_up = !existsSync(root);
    untrack(handle);
  }
}

// --- main -----------------------------------------------------------------------

async function main() {
  const out = { chrome_path: CHROME, chrome_version: null, input: INPUT, expected: { plan: EXPECT.plan, annual_total_usd: EXPECT.total }, probes: [] };
  if (!existsSync(CHROME)) {
    out.status = "chrome_not_found";
    out.verdict = "Chrome was not found; set CHROME_PATH or BROWSE_CHROME to a Chrome binary.";
    console.log(JSON.stringify(out, null, 2));
    return 3;
  }
  out.chrome_version = spawnSync(CHROME, ["--version"], { encoding: "utf8" }).stdout.trim() || null;

  for (const flags of FLAG_SETS) out.probes.push(await probe(flags));

  const native = out.probes.filter((p) => p.passive?.registered);
  const passed = native.filter((p) => p.failures.length === 0 && (p.cdp_invoke?.passed || p.page_execute?.passed));
  const broken = out.probes.filter((p) => p.failures.length > 0);
  out.native_registration_flags = native.map((p) => p.flags.join(" ") || "(default)");
  out.positive_control_flags = passed.map((p) => p.flags.join(" ") || "(default)");
  if (broken.length) {
    out.status = "failed";
    out.verdict = "Chrome exposed WebMCP but at least one check failed; see probes[].failures.";
  } else if (passed.length) {
    out.status = "passed";
    out.verdict = `Passive load registered ${TOOL} with zero webmcp_tool_call events; native invocation returned ${EXPECT.plan} $${EXPECT.total.toLocaleString("en-US")} and logged exactly one webmcp_tool_call per invocation.`;
  } else {
    out.status = "native_webmcp_unavailable";
    out.verdict = "Chrome did not register the tool natively under any probed flag set; nothing was invoked.";
  }
  console.log(JSON.stringify(out, null, 2));
  return out.status === "passed" ? 0 : out.status === "failed" ? 1 : 3;
}

main().then((code) => { process.exitCode = code; }, (err) => {
  console.log(JSON.stringify({ status: "error", error: String(err?.message || err) }, null, 2));
  process.exitCode = 1;
});
