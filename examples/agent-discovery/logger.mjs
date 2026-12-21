// Privacy-safe NDJSON event log. Records carry only an allowlisted shape:
// { ts, event, path, method, status, ok, params } with params limited to
// structured values (numbers, booleans, enum strings, known page paths).

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const EVENTS = Object.freeze([
  "page_view", "asset_load", "script_load", "search_query", "webmcp_tool_call",
  "direct_api_call", "form_open", "form_submit", "not_found", "error",
]);

export const KNOWN_PATHS = Object.freeze([
  "/", "/docs/identity-and-guests", "/docs/pricing-terms",
  "/assets/site.css", "/assets/tools.js", "/.well-known/search",
  "/api/webmcp/check-compatibility", "/api/compatibility",
  "/plan-fit", "/plan-fit/result",
]);

export const OTHER_PATH = "/<other>";

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const IDENTITIES = new Set(["email", "google", "okta_saml"]);
const FIELDS = new Set(["input", "employees", "guests", "identity", "require_guest_idp", "scim", "guest_provisioning", "body"]);
const PROVISIONING = new Set(["any", "scim", "direct_invite"]);
const REASONS = new Set(["invalid_json", "body_too_large", "method_not_allowed", "internal"]);

// Allowed param keys and how each value is checked.
const PARAM_RULES = {
  employees: (v) => Number.isInteger(v) && v >= 0 && v <= 100000,
  guests: (v) => Number.isInteger(v) && v >= 0 && v <= 100000,
  identity: (v) => IDENTITIES.has(v),
  require_guest_idp: (v) => typeof v === "boolean",
  scim: (v) => typeof v === "boolean",
  guest_provisioning: (v) => PROVISIONING.has(v),
  compatible: (v) => typeof v === "boolean",
  valid: (v) => typeof v === "boolean",
  invalid_field: (v) => FIELDS.has(v),
  recommended_plan: (v) => ["meadow", "grove", "timber", "canopy"].includes(v),
  annual_total_usd: (v) => Number.isFinite(v) && v >= 0,
  has_query: (v) => typeof v === "boolean",
  result_count: (v) => Number.isInteger(v) && v >= 0,
  matched_pages: (v) => Array.isArray(v) && v.every((p) => KNOWN_PATHS.includes(p)),
  format: (v) => v === "markdown" || v === "json",
  redirected: (v) => typeof v === "boolean",
  reason: (v) => REASONS.has(v),
};

export function coarsePath(pathname) {
  return KNOWN_PATHS.includes(pathname) ? pathname : OTHER_PATH;
}

export function sanitizeRecord(record) {
  const event = EVENTS.includes(record?.event) ? record.event : "error";
  const method = METHODS.has(record?.method) ? record.method : "OTHER";
  const status = Number.isInteger(record?.status) ? record.status : 0;
  const params = {};
  for (const [key, value] of Object.entries(record?.params || {})) {
    const rule = PARAM_RULES[key];
    if (rule && rule(value)) params[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    ts: new Date().toISOString(),
    event,
    path: coarsePath(record?.path),
    method,
    status,
    ok: status >= 200 && status < 400,
    params,
  };
}

/**
 * createLogger(logPath?) -> { path, records, log(record), close() }
 * Writes synchronously so each line is on disk before the response ends.
 * Without a path, records are kept only in memory (`records`).
 */
export function createLogger(logPath) {
  const path = logPath ? resolve(logPath) : null;
  if (path) mkdirSync(dirname(path), { recursive: true });
  const records = [];
  let closed = false;
  return {
    path,
    records,
    log(record) {
      const clean = sanitizeRecord(record);
      records.push(clean);
      if (path && !closed) appendFileSync(path, JSON.stringify(clean) + "\n");
      return clean;
    },
    close() {
      closed = true;
      return Promise.resolve();
    },
  };
}
