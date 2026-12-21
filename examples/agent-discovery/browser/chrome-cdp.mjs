// Ephemeral headless Chrome + minimal CDP client (Node 22 built-ins only).
//
// - Fresh --user-data-dir under os.tmpdir() per launch, removed on close.
// - DevTools listens on 127.0.0.1 with an OS-assigned port, read from the
//   profile's DevToolsActivePort file; nothing else is exposed.
// - Host resolution is disabled for everything except 127.0.0.1.
// - Chrome runs in its own process group; close() sends SIGTERM to the
//   group (only while it is still running), then SIGKILL if it is still
//   running, then deletes the profile. While any browser is live, exit and
//   SIGINT/SIGTERM/SIGHUP hooks do the same if the caller dies mid-run; the
//   hooks are removed again once the last browser is closed.
// - The binary is resolveChromePath(): explicit path, BROWSE_CHROME,
//   CHROME_PATH, then the macOS default.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const PROFILE_PREFIX = "browse-";

/** Chrome binary: explicit override, then BROWSE_CHROME, CHROME_PATH, macOS default. */
export function resolveChromePath(override) {
  return override || process.env.BROWSE_CHROME || process.env.CHROME_PATH || DEFAULT_CHROME;
}

// Chrome 158 exposes document.modelContext (registerTool/getTools/...) only
// behind this feature; the CDP WebMCP domain itself is always present.
export const WEBMCP_FLAGS = Object.freeze(["--enable-features=WebMCP"]);

const BASE_FLAGS = Object.freeze([
  "--headless=new",
  "--remote-debugging-address=127.0.0.1",
  "--remote-debugging-port=0",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-domain-reliability",
  "--disable-sync",
  "--disable-extensions",
  "--no-pings",
  "--mute-audio",
  "--password-store=basic",
  "--use-mock-keychain",
]);

const live = new Set();
let hooks = null;

const isAlive = proc => proc.pid !== undefined && proc.exitCode === null && proc.signalCode === null;

function killGroup(proc, signal) {
  if (!isAlive(proc)) return;
  try { process.kill(-proc.pid, signal); } catch {}
  try { proc.kill(signal); } catch {}
}

function removeDir(dir) {
  for (let i = 0; i < 5; i++) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    if (!existsSync(dir)) return;
  }
}

async function removeDirAsync(dir) {
  for (let i = 0; i < 5 && existsSync(dir); i++) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    if (existsSync(dir)) await sleep(50);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Resolve when `promise` settles or after `ms`; the timer never outlives it. */
function waitAtMost(promise, ms) {
  let t;
  const timeout = new Promise(r => { t = setTimeout(r, ms); t.unref?.(); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

function hardStop() {
  for (const b of live) {
    killGroup(b.proc, "SIGKILL");
    removeDir(b.dir);
  }
  live.clear();
  detachHooks();
}

function attachHooks() {
  if (hooks) return;
  const onSignal = sig => {
    hardStop();
    // Exit only if nobody else handles this signal (e.g. the browse CLI);
    // library callers with their own handlers keep control.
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

/** Minimal CDP session over one target websocket. */
export class CdpSession {
  #ws; #id = 0; #pending = new Map(); #listeners = new Set(); #waiters = new Set(); closed = false;

  static async connect(wsUrl) {
    const s = new CdpSession();
    s.#ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      s.#ws.onopen = resolve;
      s.#ws.onerror = () => reject(new Error("browser connection failed"));
    });
    s.#ws.onmessage = e => s.#onMessage(e.data);
    s.#ws.onclose = () => s.#teardown();
    return s;
  }

  // Reject everything outstanding and clear its timers, so nothing keeps
  // Node alive after the connection is gone.
  #teardown() {
    if (this.closed) return;
    this.closed = true;
    const err = new Error("browser connection closed");
    for (const { reject } of [...this.#pending.values()]) reject(err);
    this.#pending.clear();
    for (const cancel of [...this.#waiters]) cancel(err);
    this.#waiters.clear();
    this.#listeners.clear();
  }

  #onMessage(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (msg.id && this.#pending.has(msg.id)) {
      const { resolve, reject } = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || "protocol error");
        err.code = msg.error.code;
        reject(err);
      } else resolve(msg.result || {});
    } else if (msg.method) {
      for (const fn of this.#listeners) {
        try { fn(msg.method, msg.params || {}); } catch {}
      }
    }
  }

  send(method, params = {}, timeoutMs = 20000) {
    if (this.closed) return Promise.reject(new Error("browser connection closed"));
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`timed out: ${method}`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: v => { clearTimeout(t); resolve(v); },
        reject: e => { clearTimeout(t); reject(e); },
      });
      try { this.#ws.send(JSON.stringify({ id, method, params })); } catch {
        this.#pending.get(id)?.reject(new Error("browser connection closed"));
        this.#pending.delete(id);
      }
    });
  }

  /** Subscribe to all events; returns an unsubscribe function. */
  on(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /** Resolve with the params of the first `method` event matching `pred`. */
  waitFor(method, pred = () => true, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error("browser connection closed"));
    const p = new Promise((resolve, reject) => {
      const done = () => { clearTimeout(t); off(); this.#waiters.delete(cancel); };
      const cancel = err => { done(); reject(err); };
      const off = this.on((m, params) => {
        if (m === method && pred(params)) { done(); resolve(params); }
      });
      const t = setTimeout(() => cancel(new Error(`timed out waiting for ${method}`)), timeoutMs);
      this.#waiters.add(cancel);
    });
    p.catch(() => {}); // a waiter nobody awaits must not become an unhandled rejection
    return p;
  }

  close() {
    try { this.#ws.close(); } catch {}
    this.#teardown();
  }
}

/**
 * Launch headless Chrome with an isolated temporary profile.
 * Returns { session, dir, pid, close }. Always call close() in finally.
 */
export async function launchChrome({ chromePath, extraFlags = WEBMCP_FLAGS } = {}) {
  chromePath = resolveChromePath(chromePath);
  const dir = mkdtempSync(join(tmpdir(), PROFILE_PREFIX));
  let proc;
  try {
    proc = spawn(chromePath, [...BASE_FLAGS, ...extraFlags, `--user-data-dir=${dir}`, "about:blank"], {
      stdio: "ignore",
      detached: true,
    });
  } catch {
    removeDir(dir);
    throw new Error("browser could not be started");
  }
  const handle = { proc, dir };
  track(handle);
  let spawnFailed = false;
  // A binary that cannot be spawned emits "error" and never "exit".
  const exited = new Promise(r => {
    if (!isAlive(proc) && proc.pid !== undefined) return r();
    proc.once("exit", r);
    proc.once("error", () => { spawnFailed = true; r(); });
  });

  let session;
  let closing;
  const close = () => closing ??= (async () => {
    if (!live.has(handle)) return;
    try { session?.close(); } catch {}
    if (isAlive(proc)) {
      killGroup(proc, "SIGTERM");
      await waitAtMost(exited, 2000);
    }
    if (isAlive(proc)) {
      killGroup(proc, "SIGKILL");
      await waitAtMost(exited, 2000);
    }
    await removeDirAsync(dir);
    untrack(handle);
  })();

  try {
    let port;
    const portFile = join(dir, "DevToolsActivePort");
    for (let i = 0; i < 150 && !port; i++) {
      if (spawnFailed || proc.exitCode !== null || proc.signalCode !== null) throw new Error("browser could not be started");
      if (existsSync(portFile)) {
        const [p, path] = readFileSync(portFile, "utf8").split("\n");
        if (p && path) port = Number(p);
      }
      if (!port) await sleep(100);
    }
    if (!port) throw new Error("browser did not start in time");

    let target;
    for (let i = 0; i < 50 && !target; i++) {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find(t => t.type === "page");
      if (!target) await sleep(100);
    }
    if (!target) throw new Error("browser page not available");
    session = await CdpSession.connect(target.webSocketDebuggerUrl);
    return { session, dir, pid: proc.pid, close };
  } catch (err) {
    await close();
    throw err;
  }
}
