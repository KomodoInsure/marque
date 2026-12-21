#!/usr/bin/env node
// Local Linden Vale site.
// Usage: node examples/agent-discovery/server.mjs --variant <baseline|advertised|visible> --port <0|port> --log <path>

import http from "node:http";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createLogger, coarsePath } from "./logger.mjs";
import {
  renderHome, renderIdentity, renderTerms, renderPlanFitForm, renderPlanFitResult,
  renderNotFound, SITE_CSS, TOOLS_JS,
} from "./pages.mjs";
import { evaluateCompatibility, formatSearchMarkdown, searchSite } from "./pricing.mjs";

export const VARIANTS = Object.freeze(["baseline", "advertised", "visible"]);
export const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 16 * 1024;
const COMPAT_KEYS = ["employees", "guests", "identity", "require_guest_idp", "scim", "guest_provisioning"];

function features(variant) {
  return {
    agentHead: variant !== "baseline",
    search: variant !== "baseline",
    tools: variant !== "baseline",
    planFit: variant === "visible",
  };
}

class HttpError extends Error {
  constructor(status, reason) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      reject(new HttpError(413, "body_too_large"));
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, "body_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => { if (!failed) resolve(Buffer.concat(chunks).toString("utf8")); });
    req.on("error", (err) => { if (!failed) { failed = true; reject(err); } });
  });
}

function queryObject(searchParams) {
  const out = {};
  for (const key of COMPAT_KEYS) {
    if (searchParams.has(key)) out[key] = searchParams.get(key);
  }
  return out;
}

function compatParams(result) {
  if (result.ok) {
    return {
      ...result.input,
      valid: true,
      compatible: result.compatible,
      ...(result.compatible
        ? { recommended_plan: result.recommended_plan.id, annual_total_usd: result.annual_total_usd }
        : {}),
    };
  }
  return { valid: false, invalid_field: result.field };
}

function wantsJson(req) {
  const accept = String(req.headers.accept || "").toLowerCase();
  return accept.includes("application/json") && !accept.includes("text/markdown");
}

/**
 * createServer({ variant, logPath, logger?, origin? }) -> http.Server
 * The returned server has `.logger` and `.variant`. `origin` defaults to the
 * address the server is listening on.
 */
export function createServer({ variant, logPath, logger, origin } = {}) {
  if (!VARIANTS.includes(variant)) {
    throw new Error(`variant must be one of ${VARIANTS.join(", ")}`);
  }
  const on = features(variant);
  const log = logger || createLogger(logPath);

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    let pathname = "/";
    let url;
    try {
      url = new URL(req.url || "/", "http://localhost");
      pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") || "/" : url.pathname;
    } catch {
      url = new URL("http://localhost/");
      pathname = "\0invalid";
    }

    const siteOrigin = origin || (() => {
      const addr = server.address();
      return addr && typeof addr === "object" ? `http://${HOST}:${addr.port}` : "";
    })();
    const pageOptions = { origin: siteOrigin, agentHead: on.agentHead, planFitLink: on.planFit };

    const send = (status, type, body, extra = {}) => {
      const buf = Buffer.from(body, "utf8");
      res.writeHead(status, {
        "content-type": type,
        "content-length": buf.length,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...extra,
      });
      res.end(method === "HEAD" ? undefined : buf);
    };
    const sendJson = (status, value, extra) =>
      send(status, "application/json; charset=utf-8", JSON.stringify(value, null, 2) + "\n", extra);
    const html = "text/html; charset=utf-8";
    const record = (event, status, params = {}) =>
      log.log({ event, path: coarsePath(pathname), method, status, params });

    const notFound = () => {
      send(404, html, renderNotFound(pageOptions));
      record("not_found", 404);
    };
    const methodNotAllowed = (allow) => {
      const body = allow.includes("GET") ? renderNotFound(pageOptions) : JSON.stringify({ ok: false, error: "method not allowed" });
      send(405, allow.includes("GET") ? html : "application/json; charset=utf-8", body, { allow });
      record("error", 405, { reason: "method_not_allowed" });
    };
    const isRead = method === "GET" || method === "HEAD";

    try {
      // Content pages
      const pages = { "/": renderHome, "/docs/identity-and-guests": renderIdentity, "/docs/pricing-terms": renderTerms };
      if (pages[pathname]) {
        if (!isRead) return methodNotAllowed("GET, HEAD");
        send(200, html, pages[pathname](pageOptions));
        return record("page_view", 200);
      }
      if (pathname === "/assets/site.css") {
        if (!isRead) return methodNotAllowed("GET, HEAD");
        send(200, "text/css; charset=utf-8", SITE_CSS);
        return record("asset_load", 200);
      }

      if (pathname === "/assets/tools.js" && on.tools) {
        if (!isRead) return methodNotAllowed("GET, HEAD");
        send(200, "text/javascript; charset=utf-8", TOOLS_JS);
        return record("script_load", 200);
      }

      if (pathname === "/.well-known/search" && on.search) {
        if (!isRead) return methodNotAllowed("GET, HEAD");
        const q = url.searchParams.get("q") || "";
        const json = wantsJson(req);
        const format = json ? "json" : "markdown";
        if (!q.trim()) {
          if (json) sendJson(400, { ok: false, error: "q is required" });
          else send(400, "text/markdown; charset=utf-8", "# Linden Vale site search\n\nAdd a query with ?q=.\n");
          return record("search_query", 400, { has_query: false, result_count: 0, matched_pages: [], format });
        }
        const result = searchSite(q, siteOrigin);
        if (json) {
          sendJson(200, { query: result.query, results: result.results.map(({ path, score, ...r }) => r) });
        } else {
          send(200, "text/markdown; charset=utf-8", formatSearchMarkdown(result));
        }
        return record("search_query", 200, {
          has_query: true,
          result_count: result.results.length,
          matched_pages: [...new Set(result.results.map((r) => r.path))],
          format,
        });
      }

      if (pathname === "/api/webmcp/check-compatibility" && on.tools) {
        if (method !== "POST") return methodNotAllowed("POST");
        let raw;
        try {
          const text = await readBody(req);
          raw = text.trim() ? JSON.parse(text) : {};
        } catch (err) {
          const status = err instanceof HttpError ? err.status : 400;
          const reason = err instanceof HttpError ? err.reason : "invalid_json";
          sendJson(status, { ok: false, error: status === 413 ? "request body too large" : "request body must be JSON", field: "body" });
          return record("webmcp_tool_call", status, { valid: false, invalid_field: "body", reason });
        }
        const result = evaluateCompatibility(raw, { origin: siteOrigin });
        const status = result.ok ? 200 : 400;
        sendJson(status, result);
        return record("webmcp_tool_call", status, compatParams(result));
      }

      if (pathname === "/api/compatibility" && on.tools) {
        if (!isRead) return methodNotAllowed("GET, HEAD");
        const result = evaluateCompatibility(queryObject(url.searchParams), { origin: siteOrigin });
        const status = result.ok ? 200 : 400;
        sendJson(status, result);
        return record("direct_api_call", status, compatParams(result));
      }

      if (pathname === "/plan-fit" && on.planFit) {
        if (!isRead) return methodNotAllowed("GET, HEAD");
        const query = queryObject(url.searchParams);
        if (Object.keys(query).length > 0) {
          const target = "/plan-fit/result?" + new URLSearchParams(query).toString();
          res.writeHead(303, { location: target, "cache-control": "no-store", "content-length": 0 });
          res.end();
          return record("form_open", 303, { redirected: true });
        }
        send(200, html, renderPlanFitForm(pageOptions));
        return record("form_open", 200, { redirected: false });
      }

      if (pathname === "/plan-fit/result" && on.planFit) {
        if (!isRead) return methodNotAllowed("GET, HEAD");
        const result = evaluateCompatibility(queryObject(url.searchParams), { origin: siteOrigin });
        const status = result.ok ? 200 : 400;
        send(status, html, renderPlanFitResult(pageOptions, result));
        return record("form_submit", status, compatParams(result));
      }

      return notFound();
    } catch {
      if (!res.headersSent) sendJson(500, { ok: false, error: "internal error" });
      else res.destroy();
      record("error", 500, { reason: "internal" });
    }
  });

  server.logger = log;
  server.variant = variant;
  return server;
}

/**
 * startServer({ variant, port = 0, logPath, origin? }) ->
 *   Promise<{ server, url, port, variant, logger, close() }>
 * Always binds to 127.0.0.1.
 */
export function startServer({ variant, port = 0, logPath, origin, logger } = {}) {
  const server = createServer({ variant, logPath, origin, logger });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, HOST, () => {
      server.off("error", reject);
      const actual = server.address().port;
      const close = () =>
        new Promise((done) => {
          server.close(() => server.logger.close().then(done, done));
          server.closeAllConnections?.();
        });
      resolve({ server, url: `http://${HOST}:${actual}`, port: actual, variant, logger: server.logger, close });
    });
  });
}

export function parseArgs(argv) {
  const out = { port: 0 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? arg.split(/=(.*)/s, 2) : [arg, undefined];
    const next = () => (inline !== undefined ? inline : argv[++i]);
    if (flag === "--variant") out.variant = next();
    else if (flag === "--port") out.port = Number(next());
    else if (flag === "--log") out.logPath = next();
    else if (flag === "--origin") out.origin = next();
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!VARIANTS.includes(out.variant)) throw new Error(`--variant must be one of ${VARIANTS.join(", ")}`);
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error("--port must be 0-65535");
  if (!out.logPath) throw new Error("--log <path> is required");
  return out;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\nusage: node server.mjs --variant <${VARIANTS.join("|")}> --port <0|port> --log <path>\n`);
    process.exit(2);
  }
  const running = await startServer(args);
  process.stdout.write(JSON.stringify({ event: "ready", url: running.url, port: running.port, variant: running.variant }) + "\n");
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

const isMain = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    process.stderr.write(`${err?.message || err}\n`);
    process.exit(1);
  });
}
