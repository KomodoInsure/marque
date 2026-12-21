#!/usr/bin/env node
// Minimal headless browser CLI confined to a single http://127.0.0.1:<port>
// origin. Reads pages as text, fills/submits forms, and lists/invokes the
// actions a page registers with the browser's native WebMCP registry
// (document.modelContext / declarative forms, observed over CDP WebMCP.*).
//
// The origin comes from config.json beside this file (written by
// make-wrapper.mjs) or, only when no config.json exists, from --origin.

import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChrome } from "./chrome-cdp.mjs";
import { extractPage, fillAndSubmit } from "./page-scripts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const NAV_TIMEOUT = 15000;
const CALL_TIMEOUT = 30000;
const QUIET_MS = 500;
const SETTLE_MAX = 4000;

export const USAGE = [
  "Usage:",
  "  browse open <url>",
  "  browse submit <url> [field=value ...] [--form <n>]",
  "  browse call <url> <action> [json]",
].join("\n");

class UserError extends Error {}

// ---------------------------------------------------------------- output hygiene

const PATH_RE = /file:\/\/[^\s"'`)\]]*|(?<![\w.:/%-])\/(?:Users|private|var|tmp|Applications|opt|home|Volumes|System|Library|usr|etc)\/[^\s"'`)\]]*/g;
export function sanitize(text) {
  let s = String(text ?? "");
  for (const p of [HERE, tmpdir(), process.cwd()]) if (p && p.length > 1) s = s.split(p).join("[path]");
  return s.replace(PATH_RE, "[path]");
}

// ---------------------------------------------------------------- argv

export function parseArgs(argv, { locked }) {
  const opts = { origin: null, form: null, fields: [], positional: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (a.includes("=")) return a.slice(a.indexOf("=") + 1);
      if (i + 1 >= argv.length) throw new UserError(`Missing value for ${a.split("=")[0]}`);
      return argv[++i];
    };
    if (a === "-h" || a === "--help" || a === "help") opts.help = true;
    else if (!locked && (a === "--origin" || a.startsWith("--origin="))) opts.origin = val();
    else if (a === "--form" || a.startsWith("--form=")) opts.form = val();
    else if (a === "--field" || a.startsWith("--field=")) opts.fields.push(val());
    else if (a === "--") { opts.positional.push(...argv.slice(i + 1)); break; }
    else if (a.startsWith("--")) throw new UserError(`Unknown option: ${a.split("=")[0]}`);
    else opts.positional.push(a);
  }
  return opts;
}

export function normalizeOrigin(o) {
  let u;
  try { u = new URL(o); } catch { throw new UserError("Invalid origin."); }
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || !u.port) throw new UserError("Origin must be http://127.0.0.1:<port>.");
  return u.origin;
}

/** Resolve user input against the pinned origin; reject anything else. */
export function resolveUrl(input, origin) {
  let u;
  try { u = new URL(input, origin + "/"); } catch { throw new UserError(`Not a valid URL: ${input}`); }
  if (u.protocol !== "http:" || u.origin !== origin) throw new UserError(`Only pages on ${origin} can be opened.`);
  u.hash = "";
  return u.href;
}

function splitPair(p) {
  const i = p.indexOf("=");
  if (i <= 0) throw new UserError(`Expected field=value, got: ${p}`);
  return [p.slice(0, i), p.slice(i + 1)];
}

// ---------------------------------------------------------------- page driver

class Page {
  tools = new Map();
  inflight = new Set();
  lastActivity = Date.now();
  blocked = false;
  mainFrameId = null;
  status = null;
  responses = new Map();

  constructor(session, origin) {
    this.s = session;
    this.origin = origin;
  }

  allowed(url) {
    try { return new URL(url).origin === this.origin; } catch { return false; }
  }

  async init() {
    const s = this.s;
    s.on((m, p) => {
      switch (m) {
        case "Fetch.requestPaused":
          if (this.allowed(p.request.url)) s.send("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
          else {
            this.blocked = true;
            s.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
          }
          break;
        case "Network.requestWillBeSent":
          this.inflight.add(p.requestId); this.lastActivity = Date.now(); break;
        case "Network.responseReceived":
          if (p.type === "Document" && p.frameId === this.mainFrameId) this.status = p.response.status;
          break;
        case "Network.loadingFinished":
        case "Network.loadingFailed":
          this.inflight.delete(p.requestId); this.lastActivity = Date.now(); break;
        case "Page.frameNavigated":
          if (!p.frame.parentId) {
            this.mainFrameId = p.frame.id;
            for (const [k, t] of this.tools) if (t.frameId === p.frame.id) this.tools.delete(k);
          }
          this.lastActivity = Date.now();
          break;
        case "WebMCP.toolsAdded":
          for (const t of p.tools) this.tools.set(t.name, t);
          this.lastActivity = Date.now();
          break;
        case "WebMCP.toolsRemoved":
          for (const t of p.tools) {
            const cur = this.tools.get(t.name);
            if (cur && (!t.frameId || cur.frameId === t.frameId)) this.tools.delete(t.name);
          }
          this.lastActivity = Date.now();
          break;
        case "WebMCP.toolResponded":
          this.responses.set(p.invocationId, p);
          break;
      }
    });
    await s.send("Page.enable");
    await s.send("Network.enable");
    await s.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    await s.send("WebMCP.enable");
    // Popups would escape this single page: refuse them.
    await s.send("Page.addScriptToEvaluateOnNewDocument", { source: "window.open = () => null;" });
    const tree = await s.send("Page.getFrameTree");
    this.mainFrameId = tree.frameTree.frame.id;
  }

  async settle() {
    const start = Date.now();
    await new Promise(r => setTimeout(r, 100));
    while (Date.now() - start < SETTLE_MAX) {
      if (this.inflight.size === 0 && Date.now() - this.lastActivity >= QUIET_MS) break;
      await new Promise(r => setTimeout(r, 50));
    }
  }

  async assertOrigin() {
    const { result } = await this.s.send("Runtime.evaluate", { expression: "location.href", returnByValue: true });
    if (!this.allowed(result.value)) throw new UserError(`Navigation outside ${this.origin} was blocked.`);
  }

  async navigate(url) {
    this.blocked = false;
    this.status = null;
    const loaded = this.s.waitFor("Page.loadEventFired", () => true, NAV_TIMEOUT).catch(() => null);
    const r = await this.s.send("Page.navigate", { url }, NAV_TIMEOUT);
    if (r.errorText) {
      if (this.blocked) throw new UserError(`Navigation outside ${this.origin} was blocked.`);
      throw new UserError(`The page could not be loaded (${r.errorText}).`);
    }
    await loaded;
    await this.settle();
    if (this.blocked) await this.assertOrigin();
    await this.assertOrigin();
  }

  /** Run `trigger`, then wait for any navigation it causes and settle. */
  async interact(trigger) {
    this.blocked = false;
    let started = false;
    const off = this.s.on((m, p) => {
      if ((m === "Page.frameStartedLoading" || m === "Page.frameRequestedNavigation") && p.frameId === this.mainFrameId) started = true;
    });
    try {
      const out = await trigger();
      const t0 = Date.now();
      while (!started && Date.now() - t0 < 800) await new Promise(r => setTimeout(r, 25));
      if (started) {
        this.status = null;
        await Promise.race([
          this.s.waitFor("Page.frameStoppedLoading", p => p.frameId === this.mainFrameId, NAV_TIMEOUT),
          this.s.waitFor("Page.loadEventFired", () => true, NAV_TIMEOUT),
        ]).catch(() => {});
      }
      await this.settle();
      if (this.blocked && started) await this.assertOrigin();
      await this.assertOrigin();
      return out;
    } finally {
      off();
    }
  }

  async evalFn(fn, ...args) {
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const r = await this.s.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("page script failed");
    return r.result.value;
  }

  snapshot() { return this.evalFn(extractPage); }

  listTools() {
    return [...this.tools.values()]
      .filter(t => t.frameId === this.mainFrameId)
      .map(t => ({ name: t.name, description: t.description || "", inputSchema: t.inputSchema ?? null, frameId: t.frameId,
        backendNodeId: t.backendNodeId, autosubmit: !!t.annotations?.autosubmit }));
  }

  async invoke(name, input) {
    const tool = this.listTools().find(t => t.name === name);
    if (!tool) throw new UserError(`Action not found on this page: ${name}`);
    let invocationId;
    try {
      ({ invocationId } = await this.s.send("WebMCP.invokeTool", { frameId: tool.frameId, toolName: name, input }));
    } catch (e) {
      throw new UserError(`Action could not be invoked: ${e.message}`);
    }
    // Declarative <form toolname> tools without `autosubmit`: Chrome fills
    // the form and waits for the user to submit it. Submitting it here is
    // the browser user's confirmation; Chrome then completes the invocation.
    if (tool.backendNodeId && !tool.autosubmit) {
      const t1 = Date.now();
      while (!this.responses.has(invocationId) && Date.now() - t1 < 300) await new Promise(r => setTimeout(r, 25));
      if (!this.responses.has(invocationId)) {
        try {
          const { object } = await this.s.send("DOM.resolveNode", { backendNodeId: tool.backendNodeId });
          await this.s.send("Runtime.callFunctionOn", {
            objectId: object.objectId,
            functionDeclaration: "function () { if (this instanceof HTMLFormElement) this.requestSubmit(); }",
          });
        } catch {}
      }
    }
    const t0 = Date.now();
    while (!this.responses.has(invocationId)) {
      if (Date.now() - t0 > CALL_TIMEOUT) {
        await this.s.send("WebMCP.cancelInvocation", { invocationId }).catch(() => {});
        throw new UserError(`Action timed out: ${name}`);
      }
      await new Promise(r => setTimeout(r, 25));
    }
    return this.responses.get(invocationId);
  }
}

// ---------------------------------------------------------------- rendering

function renderView(snap, tools, status, { usage = true } = {}) {
  const out = [];
  out.push(`URL: ${snap.url}`);
  out.push(`Title: ${snap.title || "(none)"}`);
  if (status && status >= 400) out.push(`Status: ${status}`);
  out.push("", "Content:");
  out.push(snap.lines.length ? snap.lines.map(l => "  " + l).join("\n") : "  (empty)");
  out.push("", "Links:");
  out.push(snap.links.length ? snap.links.map(l => `  - ${l.text} -> ${l.href}`).join("\n") : "  (none)");
  if (snap.forms.length) {
    out.push("", "Forms:");
    for (const f of snap.forms) {
      out.push(`  [form ${f.index}] ${f.method} ${f.action}`);
      for (const fl of f.fields) {
        let line = `    - ${fl.name} (${fl.type}${fl.required ? ", required" : ""})`;
        if (fl.label) line += ` "${fl.label}"`;
        if (fl.value) line += ` value=${JSON.stringify(fl.value)}`;
        if (fl.min || fl.max) line += ` range=${fl.min ?? ""}..${fl.max ?? ""}`;
        if (fl.options) line += ` options: ${fl.options.map(o => (o.label && o.label !== o.value ? `${o.value} (${o.label})` : o.value) + (o.checked ? "*" : "")).join(", ")}`;
        out.push(line);
      }
      out.push(`    submit: ${f.submits.length ? f.submits.map(s => `"${s}"`).join(", ") : "(implicit)"}`);
    }
  }
  out.push("", "Actions:");
  if (tools.length) {
    for (const t of tools) {
      out.push(`  - ${t.name}: ${t.description || "(no description)"}`);
      out.push(`    inputSchema: ${JSON.stringify(t.inputSchema ?? {})}`);
    }
  } else out.push("  (none)");
  if (usage) out.push("", USAGE);
  return out.join("\n");
}

// ---------------------------------------------------------------- commands

export function loadConfig() {
  const file = join(HERE, "config.json");
  if (!existsSync(file)) return null;
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  return { origin: normalizeOrigin(cfg.origin), chrome: cfg.chrome || undefined };
}

/** Run the CLI. Returns { code, stdout, stderr } (already sanitized). */
export async function run(argv, { config = loadConfig(), chromePath } = {}) {
  const stdout = [];
  const stderr = [];
  let browser;
  let code = 0;
  try {
    const opts = parseArgs(argv, { locked: !!config });
    if (opts.help || !opts.positional.length) {
      return { code: opts.help ? 0 : 2, stdout: USAGE, stderr: "" };
    }
    const origin = config ? config.origin : opts.origin ? normalizeOrigin(opts.origin) : null;
    if (!origin) throw new UserError("No origin configured.");

    let [cmd, ...rest] = opts.positional;
    if (cmd === "fill") cmd = "submit";
    if (!["open", "submit", "call"].includes(cmd)) { rest = [cmd, ...rest]; cmd = "open"; }
    if (!rest.length) throw new UserError(`Missing <url>.\n${USAGE}`);
    const url = resolveUrl(rest[0], origin);

    let pairs = [];
    let actionName;
    let actionInput = {};
    let formIndex = null;
    if (cmd === "open" && rest.length > 1) throw new UserError(`Unexpected argument: ${rest[1]}`);
    if (cmd === "submit") {
      pairs = [...rest.slice(1), ...opts.fields].map(splitPair);
      if (opts.form !== null) {
        formIndex = Number(opts.form);
        if (!Number.isInteger(formIndex) || formIndex < 0) throw new UserError("--form expects a form number.");
      }
    }
    if (cmd === "call") {
      actionName = rest[1];
      if (!actionName) throw new UserError(`Missing <action>.\n${USAGE}`);
      if (rest.length > 3) throw new UserError(`Unexpected argument: ${rest[3]}`);
      if (rest[2] !== undefined) {
        try { actionInput = JSON.parse(rest[2]); } catch { throw new UserError("Action input must be valid JSON."); }
        if (!actionInput || typeof actionInput !== "object" || Array.isArray(actionInput)) throw new UserError("Action input must be a JSON object.");
      }
    }

    browser = await launchChrome({ chromePath: chromePath || config?.chrome });
    const page = new Page(browser.session, origin);
    await page.init();
    await page.navigate(url);

    if (cmd === "open") {
      stdout.push(renderView(await page.snapshot(), page.listTools(), page.status));
    } else if (cmd === "submit") {
      const res = await page.interact(() => page.evalFn(fillAndSubmit, pairs, formIndex));
      if (res?.error) throw new UserError(res.error);
      stdout.push(renderView(await page.snapshot(), page.listTools(), page.status));
    } else {
      const before = await page.snapshot();
      const resp = await page.interact(() => page.invoke(actionName, actionInput));
      stdout.push(`Action: ${actionName}`);
      stdout.push(`Input: ${JSON.stringify(actionInput)}`);
      stdout.push(`Status: ${resp.status}`);
      if (resp.status === "Completed") {
        stdout.push("Result:");
        stdout.push(JSON.stringify(resp.output ?? null, null, 2));
      } else {
        code = 1;
        stdout.push(`Error: ${resp.errorText || resp.exception?.description?.split("\n")[0] || "the action did not complete"}`);
      }
      const after = await page.snapshot();
      if (after.url !== before.url || JSON.stringify(after.lines) !== JSON.stringify(before.lines)) {
        stdout.push("", "Page after action:");
        stdout.push(renderView(after, page.listTools(), page.status, { usage: false }));
      }
    }
  } catch (err) {
    code = err instanceof UserError ? (code || 1) : 1;
    stderr.push(`Error: ${err instanceof UserError ? err.message : "the browser failed (" + (err.message || "unknown error") + ")"}`);
  } finally {
    if (browser) await browser.close();
  }
  return { code, stdout: sanitize(stdout.join("\n")), stderr: sanitize(stderr.join("\n")) };
}

async function main() {
  let result;
  try {
    result = await run(process.argv.slice(2));
  } catch (err) {
    result = { code: 1, stdout: "", stderr: sanitize(`Error: ${err.message || "unexpected failure"}`) };
  }
  if (result.stdout) process.stdout.write(result.stdout + "\n");
  if (result.stderr) process.stderr.write(result.stderr + "\n");
  process.exitCode = result.code;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === (await import("node:fs")).realpathSync(process.argv[1])) {
  await main();
}
