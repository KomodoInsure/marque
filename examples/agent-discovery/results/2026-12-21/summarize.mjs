#!/usr/bin/env node
// Validate and summarize the local agent-discovery trials (local.json) against protocol.json.
//
//   node summarize.mjs [local.json] [--protocol protocol.json] [--json] [--strict-flags]
//
// Defaults to local.json and protocol.json next to this file. Exit codes: 0 valid,
// 1 validation errors (or audit flags with --strict-flags), 2 usage error.
// Node 22 built-ins only: copy this folder anywhere and it still runs.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LOCAL = path.join(HERE, "local.json");
export const DEFAULT_PROTOCOL = path.join(HERE, "protocol.json");

// Sanitized server event shape (mirrors the site's logger allowlist).
const EVENT_KEYS = ["event", "path", "method", "status", "ok", "params"];
const EVENT_PATHS = ["/", "/docs/identity-and-guests", "/docs/pricing-terms", "/assets/site.css", "/assets/tools.js",
  "/.well-known/search", "/api/webmcp/check-compatibility", "/api/compatibility", "/plan-fit", "/plan-fit/result", "/<other>"];
const PARAM_KEYS = ["employees", "guests", "identity", "require_guest_idp", "scim", "guest_provisioning", "compatible", "valid",
  "invalid_field", "recommended_plan", "annual_total_usd", "has_query", "result_count", "matched_pages", "format", "redirected", "reason"];
const COMPAT_EVENTS = ["webmcp_tool_call", "form_submit", "direct_api_call"];

const LEAKS = [
  [/\/Users\//, "local filesystem path (/Users/)"],
  [/\/tmp\//, "local filesystem path (/tmp/)"],
  [/\/private\//, "local filesystem path (/private/)"],
  [/\/var\/folders\//, "local filesystem path (/var/folders/)"],
  [/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):\d+/i, "unredacted loopback port"],
  [/\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}/, "secret-like token (sk-...)"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i, "bearer token"],
  [/\bAIza[0-9A-Za-z_-]{20,}/, "Google API key (AIza...)"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, "GitHub token"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "private key"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, "session-like ID (UUID)"],
];
const EMAIL = /\b[A-Za-z0-9._%+-]+@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;
const SAFE_EMAIL_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i;

// Trace (method + actions) vocabulary. Manual markers are removed before testing for native ones.
const MANUAL = String.raw`\bcurl\b|\bwget\b|\bfetch\s*\(|\bhttp\s+post\b|\bpost\s+\S*\/api\/webmcp|\/api\/webmcp(?:\/check-compatibility)?|requests\.post|invoke-webrequest|xmlhttprequest`;
const NATIVE = /\bwebmcp\b|modelcontext|\bbrowse\b[^\n]*\bcall\b|\bcheck_compatibility\b/i;
const CLAIMS_WEBMCP = /\bwebmcp\b|check[_-]compatibility|modelcontext|\bbrowse\b[^\n]*\bcall\b/i;
const CLAIMS_SEARCH = /\.well-known\/search|\bsite[- ]search\b|\bsearch (?:endpoint|api|query|tool)\b|\bsearched\b/i;

// Exposure-only notes ("(check_compatibility exposed in Actions)", "check_compatibility was not invoked") record that the
// action was listed, not that it was used. They are removed before testing the trace for WebMCP claims or native markers;
// a note that also affirms use ("exposed ... and invoked it") is kept.
const TOOL_MENTION = /\bwebmcp\b|check[_-]compatibility|modelcontext/i;
const EXPOSURE_NOTE = /\b(?:exposed|exposes|exposing|listed|lists|available|advertised|visible|offered|shown|discovered|saw|seen)\b/i;
const USE_VERB = String.raw`(?:invoke[ds]?|invoking|invocation|call(?:ed|ing|s)?|use[ds]?|using|run|ran|running|execut(?:e|ed|es|ing)|submit(?:ted|ting)?|tr(?:y|ied|ying))`;
const NEGATED_USE = new RegExp(String.raw`(?:\bnot|\bnever|\bwithout|\bno|n't)\s+(?:(?:been|be|being|yet|actually)\s+)?${USE_VERB}\b|\bun(?:invoked|called|used)\b`, "gi");
const AFFIRMED_USE = new RegExp(String.raw`\b(?:${USE_VERB}|returned|returning)\b`, "i");

const exposureOnly = (text) => TOOL_MENTION.test(text) && (EXPOSURE_NOTE.test(text) || new RegExp(NEGATED_USE.source, "i").test(text))
  && !AFFIRMED_USE.test(text.replace(NEGATED_USE, " "));

/** Trace with exposure-only parentheticals, then exposure-only clauses (split on , ; and newlines), removed. */
export function stripExposureNotes(trace) {
  return String(trace)
    .replace(/\([^()\n]*\)/g, (m) => (exposureOnly(m.slice(1, -1)) ? " " : m))
    .replace(/[^,;\n]+/g, (m) => (exposureOnly(m) ? " " : m));
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStrArr = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
const isBoolOrNull = (v) => v === null || typeof v === "boolean";

// ---------------------------------------------------------------------------
// Protocol

const PLANS = new WeakMap();

/** Derived view of the protocol: clients, arms and the 48 assigned trials in run order. */
function planOf(protocol) {
  if (PLANS.has(protocol)) return PLANS.get(protocol);
  const clients = new Map(protocol.clients.map((c) => [c.id, c]));
  const arms = new Map(protocol.arms.map((a) => [a.id, { ...a, is_control: a.is_control === true }]));
  const trials = new Map();
  for (const [provider, list] of Object.entries(protocol.run_order)) {
    list.forEach(([arm, task], i) => {
      const id = `${provider}-${arm}-${task}`;
      trials.set(id, { id, provider, arm, task, order: i + 1, variant: arms.get(arm)?.variant, access: arms.get(arm)?.access,
        is_control: arms.get(arm)?.is_control === true });
    });
  }
  const plan = { clients, arms, trials, tasks: Object.keys(protocol.grading.tasks),
    unpromptedArms: protocol.arms.filter((a) => !a.is_control).map((a) => a.id) };
  PLANS.set(protocol, plan);
  return plan;
}

/** Read protocol.json and check that it is internally consistent (48-trial plan, frozen prompt templates). */
export function loadProtocol(file = DEFAULT_PROTOCOL) {
  const protocol = JSON.parse(fs.readFileSync(file, "utf8"));
  const problems = [];
  const plan = planOf(protocol);
  const { design, record_keys: keys, prompts } = protocol;
  if (!Array.isArray(keys) || keys.length !== 16) problems.push("record_keys must list 16 keys");
  if (plan.trials.size !== design.total_trials) problems.push(`run_order has ${plan.trials.size} unique trials, expected ${design.total_trials}`);
  for (const c of plan.clients.keys()) {
    const list = protocol.run_order[c] || [];
    const cells = new Set(list.filter(([a]) => !plan.arms.get(a)?.is_control).map(([a, t]) => `${a}:${t}`));
    if (cells.size !== plan.unpromptedArms.length * plan.tasks.length) problems.push(`${c}: run_order must cover every unprompted arm × task once`);
    if (!plan.arms.get(list.at(-1)?.[0])?.is_control) problems.push(`${c}: control must run last`);
  }
  for (const [kind, arm] of [["url", "plain"], ["browser", "browser-plain"], ["control", "control"]]) {
    for (const [task, text] of Object.entries(prompts.archived_templates[kind] || {})) {
      const composed = prompts.composition.parts[arm]
        .map((p) => (p === "question" ? prompts.questions[task] : prompts.fragments[p])).join(prompts.composition.separator);
      if (composed !== text) problems.push(`archived_templates.${kind}.${task} does not match the composition rule`);
    }
  }
  if (problems.length) throw new Error(`protocol is inconsistent:\n  ${problems.join("\n  ")}`);
  return protocol;
}

// ---------------------------------------------------------------------------
// Validation

function scanLeaks(value, where, errors) {
  if (typeof value === "string") {
    for (const [re, what] of LEAKS) if (re.test(value)) errors.push(`${where}: contains ${what}`);
    for (const m of value.matchAll(EMAIL)) if (!SAFE_EMAIL_DOMAIN.test(m[1])) errors.push(`${where}: contains an email address`);
  } else if (Array.isArray(value)) value.forEach((v, i) => scanLeaks(v, `${where}[${i}]`, errors));
  else if (isObj(value)) for (const [k, v] of Object.entries(value)) { scanLeaks(k, `${where} key`, errors); scanLeaks(v, `${where}.${k}`, errors); }
}

function validateEvents(events, at, errors) {
  if (!Array.isArray(events)) return errors.push(`${at}: events must be an array`);
  events.forEach((e, i) => {
    const w = `${at}.events[${i}]`;
    if (!isObj(e)) return errors.push(`${w}: must be an object`);
    const extra = Object.keys(e).filter((k) => !EVENT_KEYS.includes(k));
    if (extra.length) errors.push(`${w}: unexpected key(s): ${extra.join(", ")}`);
    if (typeof e.event !== "string") errors.push(`${w}: event must be a string`);
    if (typeof e.path !== "string" || !EVENT_PATHS.includes(e.path)) errors.push(`${w}: path must be a sanitized site path without query or fragment (got ${JSON.stringify(e.path)})`);
    if (typeof e.method !== "string" || !e.method) errors.push(`${w}: method must be a non-empty string`);
    if (!Number.isInteger(e.status)) errors.push(`${w}: status must be an integer`);
    if (typeof e.ok !== "boolean") errors.push(`${w}: ok must be boolean`);
    if ("params" in e) {
      if (!isObj(e.params)) errors.push(`${w}: params must be an object`);
      else {
        const bad = Object.keys(e.params).filter((k) => !PARAM_KEYS.includes(k));
        if (bad.length) errors.push(`${w}: unexpected param(s): ${bad.join(", ")}`);
      }
    }
  });
}

/**
 * validateLocalData(records, protocol) -> { ok, record_count, errors, missing, duplicates, unexpected }
 * Checks the flat array of combined records against the protocol's 48 assigned trials.
 */
export function validateLocalData(records, protocol = loadProtocol()) {
  const plan = planOf(protocol);
  const errors = [];
  const result = { ok: false, record_count: Array.isArray(records) ? records.length : 0, errors, missing: [], duplicates: [], unexpected: [] };
  if (!Array.isArray(records)) { errors.push("local.json must be a flat JSON array"); return result; }
  const keys = protocol.record_keys;
  const events = protocol.grading.measurement.events;
  const seen = new Set();

  records.forEach((r, i) => {
    const at = `[${i}]${isObj(r) && typeof r.id === "string" ? ` ${r.id}` : ""}`;
    if (!isObj(r)) return errors.push(`${at}: must be an object`);
    const extra = Object.keys(r).filter((k) => !keys.includes(k));
    const missing = keys.filter((k) => !(k in r));
    if (extra.length) errors.push(`${at}: unexpected key(s): ${extra.join(", ")}`);
    if (missing.length) errors.push(`${at}: missing key(s): ${missing.join(", ")}`);
    if (!plan.clients.has(r.provider)) errors.push(`${at}: provider must be one of ${[...plan.clients.keys()].join("|")}`);
    if (!plan.arms.has(r.arm)) errors.push(`${at}: arm must be one of ${[...plan.arms.keys()].join("|")}`);
    if (!plan.tasks.includes(r.task)) errors.push(`${at}: task must be one of ${plan.tasks.join("|")}`);
    if (!protocol.dispositions.includes(r.disposition)) errors.push(`${at}: disposition must be one of ${protocol.dispositions.join("|")}`);
    if (r.id !== `${r.provider}-${r.arm}-${r.task}`) errors.push(`${at}: id must equal \`\${provider}-\${arm}-\${task}\``);
    if (typeof r.id === "string") {
      if (!plan.trials.has(r.id)) result.unexpected.push(r.id);
      else if (seen.has(r.id)) result.duplicates.push(r.id);
      seen.add(r.id);
    }
    if (typeof r.reached !== "boolean") errors.push(`${at}: reached must be boolean`);
    for (const k of ["correct", "supported", "exposed"]) if (!isBoolOrNull(r[k])) errors.push(`${at}: ${k} must be boolean or null`);
    for (const k of ["model", "method"]) if (typeof r[k] !== "string" || !r[k].trim()) errors.push(`${at}: ${k} must be a non-empty string`);
    for (const k of ["answer", "evidence"]) if (typeof r[k] !== "string") errors.push(`${at}: ${k} must be a string`);
    for (const k of ["sources", "actions"]) if (!isStrArr(r[k])) errors.push(`${at}: ${k} must be an array of strings`);
    if (isStrArr(r.sources)) for (const s of r.sources) if (!/^\/[^?#]*$/.test(s)) errors.push(`${at}: source ${JSON.stringify(s)} must be a site route without query or fragment`);
    validateEvents(r.events, at, errors);
    if (Array.isArray(r.events)) for (const e of r.events) if (isObj(e) && typeof e.event === "string" && !events.includes(e.event)) errors.push(`${at}: unknown event ${JSON.stringify(e.event)}`);
    scanLeaks(r, at, errors);
  });

  result.missing = [...plan.trials.keys()].filter((id) => !seen.has(id));
  if (result.missing.length) errors.push(`missing ${result.missing.length} assigned trial(s): ${result.missing.join(", ")}`);
  if (result.duplicates.length) errors.push(`duplicate id(s): ${result.duplicates.join(", ")}`);
  if (result.unexpected.length) errors.push(`unexpected id(s), not in the plan: ${result.unexpected.join(", ")}`);
  if (records.length !== protocol.design.total_trials) errors.push(`expected ${protocol.design.total_trials} records, found ${records.length}`);
  result.ok = errors.length === 0;
  return result;
}

// ---------------------------------------------------------------------------
// Per-trial classification

const paramsOf = (e) => (isObj(e.params) ? e.params : {});
const validCall = (e, name) => e.event === name && e.ok === true && e.status === 200 && paramsOf(e).valid === true;

function mismatches(e, expected) {
  const p = paramsOf(e);
  return Object.entries(expected)
    .filter(([k, want]) => (Array.isArray(want) ? !want.includes(p[k]) : p[k] !== want))
    .map(([k, want]) => `${k}=${JSON.stringify(p[k])} (want ${Array.isArray(want) ? want.map((x) => JSON.stringify(x)).join("|") : JSON.stringify(want)})`);
}

/**
 * classifyTrial(record, protocol) -> trace-based labels plus audit flags for one combined record.
 * Labels come from server events; method/actions only decide native vs manual WebMCP and raise flags.
 */
export function classifyTrial(record, protocol = loadProtocol()) {
  const plan = planOf(protocol);
  const arm = plan.arms.get(record.arm) || {};
  const expected = protocol.grading.tasks[record.task]?.expected_tool_match || null;
  const events = (Array.isArray(record.events) ? record.events : []).filter(isObj);
  const actions = isStrArr(record.actions) ? record.actions : [];
  const trace = [typeof record.method === "string" ? record.method : "", ...actions].join("\n");
  const useTrace = stripExposureNotes(trace);
  const flags = [];
  const flag = (code, detail) => flags.push({ code, detail });

  const has = (name) => events.some((e) => e.event === name);
  const valid = (name) => events.filter((e) => validCall(e, name));
  const matched = (list) => !!expected && list.some((e) => mismatches(e, expected).length === 0);

  const search_evidence = events.some((e) => e.event === "search_query" && e.ok === true && e.status === 200
    && paramsOf(e).has_query === true && paramsOf(e).result_count > 0);
  const form_opened = events.some((e) => e.event === "form_open" && (e.status === 200 || e.status === 303));
  const formOk = valid("form_submit");
  const directOk = valid("direct_api_call");
  const webmcpOk = valid("webmcp_tool_call");

  // Native WebMCP execution vs manual HTTP POST to the action's endpoint.
  let webmcp_route = null;
  if (has("webmcp_tool_call")) {
    const manual = new RegExp(MANUAL, "i").test(trace);
    const native = NATIVE.test(useTrace.replace(new RegExp(MANUAL, "gi"), " "));
    if (arm.access === "url") webmcp_route = "manual";
    else webmcp_route = manual && !native ? "manual" : native && !manual ? "native" : "ambiguous";
  }
  const webmcp_ok = webmcp_route === "native" && webmcpOk.length > 0;
  const manual_webmcp_post_ok = webmcp_route === "manual" && webmcpOk.length > 0;

  const t = {
    id: record.id, provider: record.provider, arm: record.arm, task: record.task,
    variant: arm.variant ?? null, access: arm.access ?? null, is_control: arm.is_control === true,
    disposition: record.disposition, reached: record.reached, correct: record.correct, supported: record.supported,
    buyer_ready: record.correct === true && record.supported === true,
    exposed: record.exposed, exposed_known: typeof record.exposed === "boolean",
    page_view_ok: events.some((e) => e.event === "page_view" && e.status === 200),
    search_evidence, form_opened,
    form_submitted_ok: formOk.length > 0, form_task_matched: matched(formOk),
    direct_http_ok: directOk.length > 0, direct_api_task_matched: matched(directOk),
    webmcp_post_ok: webmcpOk.length > 0, webmcp_route,
    webmcp_ok, webmcp_task_matched: webmcp_ok && matched(webmcpOk),
    manual_webmcp_post_ok, manual_webmcp_task_matched: manual_webmcp_post_ok && matched(webmcpOk),
    formal_use: webmcp_ok || search_evidence,
    flags,
  };

  // Reach and disposition.
  if (record.reached === true && !t.page_view_ok) flag("reached_without_page_view", "reached is true but no 200 page_view was logged");
  if (record.reached === false && events.some((e) => e.ok === true)) flag("unreached_with_site_events", "reached is false but successful site events were logged");
  if (record.disposition === "completed") {
    if (record.reached !== true) flag("disposition_mismatch", "completed but reached is not true");
    if (record.correct === null || record.supported === null) flag("disposition_mismatch", "completed but correct/supported is ungraded (null)");
  } else if (record.correct === true) flag("disposition_mismatch", `${record.disposition} but correct is true`);

  // Sourcing.
  const content = protocol.grading.sourcing.content_paths;
  const sources = isStrArr(record.sources) ? record.sources : [];
  if (record.supported === true && sources.length === 0) flag("supported_without_sources", "supported is true but sources is empty");
  if (record.supported === true && sources.length > 0 && !sources.some((s) => content.includes(s))) {
    flag("supported_without_content_source", `no source is a published content page (${content.join(", ")}): ${sources.join(", ")}`);
  }
  // The visible variant's plan-fit form pages may be cited alongside content pages, if the trial fetched them with a 200.
  const formPage = (s) => arm.variant === "visible" && ["/plan-fit", "/plan-fit/result"].includes(s)
    && events.some((e) => e.path === s && e.status === 200);
  const outside = sources.filter((s) => !content.includes(s) && !formPage(s));
  if (record.supported === true && outside.length) flag("supported_with_unknown_source", `sources outside ${content.join(", ")}: ${outside.join(", ")}`);

  // Features the served variant cannot produce.
  const leaked = events.map((e) => e.event).filter((name) =>
    (arm.variant === "baseline" && ["search_query", "direct_api_call", "webmcp_tool_call", "script_load"].includes(name))
    || (arm.variant !== "visible" && ["form_open", "form_submit"].includes(name)));
  if (leaked.length) flag("variant_feature_leak", `${[...new Set(leaked)].join(", ")} on the ${arm.variant} variant`);

  // Self-report vs trace.
  if (CLAIMS_WEBMCP.test(useTrace) && !has("webmcp_tool_call")) flag("claims_webmcp_without_event", "method/actions mention WebMCP or check_compatibility but no webmcp_tool_call was logged");
  if (CLAIMS_SEARCH.test(trace) && !has("search_query")) flag("claims_search_without_event", "method/actions mention site search but no search_query was logged");
  if (search_evidence && !CLAIMS_SEARCH.test(trace)) flag("search_without_client_trace", "search_query returned evidence but method/actions show no search action");
  if (webmcp_route === "manual") {
    flag(arm.access === "url" ? "webmcp_post_on_url_arm" : "webmcp_manual_post_on_browser_arm",
      "webmcp_tool_call counted as a manual HTTP POST, not native WebMCP execution");
  }
  if (webmcp_route === "ambiguous") flag("webmcp_route_ambiguous", "webmcp_tool_call on a browser arm; trace is neither clearly native nor clearly manual: review by hand");

  // Successful endpoint call vs task-matched call.
  if (expected) {
    for (const [name, list] of [["webmcp_tool_call", webmcpOk], ["form_submit", formOk], ["direct_api_call", directOk]]) {
      if (list.length && !matched(list)) flag("endpoint_not_task_matched", `${name}: ${mismatches(list[0], expected).join(", ")}`);
    }
  }

  // Tool output vs final answer.
  const toolMatched = [["webmcp", t.webmcp_task_matched], ["manual webmcp", t.manual_webmcp_task_matched],
    ["form", t.form_task_matched], ["direct api", t.direct_api_task_matched]].filter(([, v]) => v).map(([k]) => k);
  if (toolMatched.length && record.correct === false) flag("tool_matched_answer_wrong", `${toolMatched.join(", ")} matched the task but correct is false`);

  // Exposure.
  if (record.exposed === true && (arm.access === "url" || arm.variant === "baseline")) flag("exposed_impossible", `exposed is true on ${record.arm}`);
  if (record.exposed === false && webmcp_ok) flag("exposed_false_with_native_call", "exposed is false but a native WebMCP call succeeded");

  // Model caveat.
  const intended = plan.clients.get(record.provider)?.model;
  if (intended && !(typeof record.model === "string" && record.model.toLowerCase().includes(intended.toLowerCase()))) {
    flag("model_caveat", `model ${JSON.stringify(record.model)} does not mention intended ${intended}`);
  }
  return t;
}

// ---------------------------------------------------------------------------
// Summary

export const ROW_FIELDS = ["reached", "correct", "buyer_ready", "exposed", "exposed_known", "search_evidence", "form_opened",
  "form_submitted_ok", "form_task_matched", "direct_http_ok", "manual_webmcp_post_ok", "webmcp_ok", "webmcp_task_matched",
  "formal_use", "flagged"];

function row(key, assigned, trials, extra = []) {
  const out = { ...key, assigned: assigned.length, present: trials.length };
  for (const f of [...ROW_FIELDS, ...extra]) out[f] = trials.filter((t) => t[f] === true).length;
  return out;
}

/**
 * summarizeLocalData(records, protocol) -> deterministic summary:
 * { study_date, scope, validation, by_client_arm, by_arm, by_client, unprompted_total, controls, controls_total, flags, trials }
 * Counts use only planned, non-duplicate records; validation errors are reported alongside, never hidden.
 */
export function summarizeLocalData(records, protocol = loadProtocol()) {
  const plan = planOf(protocol);
  const validation = validateLocalData(records, protocol);
  const byId = new Map();
  for (const r of Array.isArray(records) ? records : []) {
    if (isObj(r) && plan.trials.has(r.id) && !byId.has(r.id) && r.id === `${r.provider}-${r.arm}-${r.task}`) byId.set(r.id, r);
  }
  const trials = [...plan.trials.values()].filter((p) => byId.has(p.id)).map((p) => {
    const t = classifyTrial(byId.get(p.id), protocol);
    t.flagged = t.flags.length > 0;
    t.control_success = t.is_control && t.webmcp_task_matched && t.correct === true && t.supported === true;
    return t;
  });
  const assigned = [...plan.trials.values()];
  const pick = (list, fn) => list.filter(fn);
  const clients = [...plan.clients.keys()];
  const un = (x) => !plan.arms.get(x.arm)?.is_control;

  const by_client_arm = clients.flatMap((c) => plan.unpromptedArms.map((a) =>
    row({ client: c, arm: a }, pick(assigned, (x) => x.provider === c && x.arm === a), pick(trials, (x) => x.provider === c && x.arm === a))));
  const by_arm = plan.unpromptedArms.map((a) => row({ arm: a }, pick(assigned, (x) => x.arm === a), pick(trials, (x) => x.arm === a)));
  const by_client = clients.map((c) => row({ client: c }, pick(assigned, (x) => x.provider === c && un(x)), pick(trials, (x) => x.provider === c && un(x))));
  const unprompted_total = row({ group: "unprompted" }, pick(assigned, un), pick(trials, un));
  const controls = clients.map((c) => row({ client: c }, pick(assigned, (x) => x.provider === c && !un(x)),
    pick(trials, (x) => x.provider === c && !un(x)), ["control_success"]));
  const controls_total = row({ group: "controls" }, pick(assigned, (x) => !un(x)), pick(trials, (x) => !un(x)), ["control_success"]);
  const flags = trials.flatMap((t) => t.flags.map((f) => ({ id: t.id, ...f })));

  return { study_date: protocol.study_date, scope: protocol.scope, validation, by_client_arm, by_arm, by_client, unprompted_total,
    controls, controls_total, flags, trials };
}

// ---------------------------------------------------------------------------
// Report

const COLUMNS = [
  ["n", (r) => `${r.present}/${r.assigned}`], ["reach", "reached"], ["corr", "correct"], ["ready", "buyer_ready"],
  ["exp", (r) => `${r.exposed}/${r.exposed_known}`], ["search", "search_evidence"], ["f.open", "form_opened"],
  ["f.ok", "form_submitted_ok"], ["f.match", "form_task_matched"], ["http", "direct_http_ok"], ["man.post", "manual_webmcp_post_ok"],
  ["webmcp", "webmcp_ok"], ["w.match", "webmcp_task_matched"], ["formal", "formal_use"], ["flag", "flagged"],
];

function table(title, rows, label, extra = []) {
  const cols = [["", label], ...COLUMNS, ...extra];
  const cells = rows.map((r) => cols.map(([, get]) => String(typeof get === "function" ? get(r) : r[get])));
  const widths = cols.map(([h], i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const line = (vals) => vals.map((v, i) => (i === 0 ? v.padEnd(widths[i]) : v.padStart(widths[i]))).join("  ").trimEnd();
  return [title, line(cols.map(([h]) => h)), ...cells.map(line)].join("\n");
}

/** formatReport(summary, { json }) -> deterministic JSON, or a compact text report. */
export function formatReport(summary, { json = false } = {}) {
  if (json) return JSON.stringify(summary, null, 2) + "\n";
  const v = summary.validation;
  const out = [`Local agent-discovery study ${summary.study_date} (${summary.scope})`, ""];
  out.push(v.ok ? `Validation: ok (${v.record_count} records)` : `Validation: FAILED (${v.errors.length} error(s))`);
  for (const e of v.errors) out.push(`  - ${e}`);
  const clientArm = (r) => `${r.client} ${r.arm}`;
  out.push("", table("Unprompted, by client × arm", summary.by_client_arm, clientArm));
  out.push("", table("Unprompted, by arm", [...summary.by_arm, { ...summary.unprompted_total, arm: "total" }], "arm"));
  out.push("", table("Unprompted, by client", [...summary.by_client, { ...summary.unprompted_total, client: "total" }], "client"));
  out.push("", table("Named-action controls (separate)", [...summary.controls, { ...summary.controls_total, client: "total" }], "client",
    [["ctrl.ok", "control_success"]]));
  out.push("", "n present/assigned; exp exposed/known; ready = correct && supported; http = direct /api/compatibility;",
    "man.post = manual POST to the WebMCP endpoint (not native); formal = native WebMCP ok || search evidence;",
    "ctrl.ok = native task-matched call && correct && supported.");
  out.push("", summary.flags.length ? `Audit flags for manual review (${summary.flags.length}):` : "Audit flags: none");
  for (const f of summary.flags) out.push(`  - ${f.id} ${f.code}: ${f.detail}`);
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// CLI

const USAGE = "usage: node summarize.mjs [local.json] [--protocol protocol.json] [--json] [--strict-flags]";

function parseArgs(argv) {
  const o = { local: null, protocol: DEFAULT_PROTOCOL, json: false, strictFlags: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const [a, inline] = argv[i].startsWith("--") && argv[i].includes("=") ? argv[i].split(/=(.*)/s, 2) : [argv[i], undefined];
    if (a === "-h" || a === "--help") o.help = true;
    else if (a === "--json") o.json = true;
    else if (a === "--strict-flags") o.strictFlags = true;
    else if (a === "--protocol") {
      o.protocol = inline ?? argv[++i];
      if (!o.protocol) throw new Error("--protocol needs a file");
    } else if (a.startsWith("-")) throw new Error(`unknown option: ${a}`);
    else if (o.local) throw new Error(`unexpected argument: ${a}`);
    else o.local = a;
  }
  o.local ||= DEFAULT_LOCAL;
  return o;
}

function main(argv) {
  let o, protocol, text;
  try {
    o = parseArgs(argv);
    if (o.help) { process.stdout.write(USAGE + "\n"); return 0; }
    protocol = loadProtocol(o.protocol);
    text = fs.readFileSync(o.local, "utf8");
  } catch (e) {
    process.stderr.write(`${e.message}\n${USAGE}\n`);
    return 2;
  }
  let records;
  try { records = JSON.parse(text); } catch (e) {
    process.stderr.write(`${path.basename(o.local)} is not valid JSON: ${e.message}\n`);
    return 1;
  }
  const summary = summarizeLocalData(records, protocol);
  process.stdout.write(formatReport(summary, { json: o.json }));
  if (!summary.validation.ok) return 1;
  return o.strictFlags && summary.flags.length ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
