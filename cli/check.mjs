#!/usr/bin/env node
// `marque check`: run one public page (live URL or local fixture) through
// core.optimize exactly as an adapter would, then report whether enrolling
// that path is safe. Read-only: one GET with a User-Agent and nothing else,
// no redirects followed, no writes except an opt-in --preview-out file.
import { realpathSync } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as core from "../core/index.mjs";
import { inspectHtml } from "../core/html.mjs";
import { inspectMarkdown } from "../core/markdown.mjs";
import { analyzeHtml, analyzeMarkdownAssertions, compareMarkdownActions, echoTarget, redactUrlPath } from "./analyze.mjs";
import { formatHuman, formatJson, sanitize } from "./format.mjs";
import { extractSafeHeaders } from "./headers.mjs";
import {
  DEFAULT_FILE_URL,
  TransportError,
  fetchTarget,
  loadFileFixture,
  parseHeaderArg,
  parseTargetUrl,
} from "./transport.mjs";

export const EXIT_CODES = Object.freeze({
  pass: 0,
  blocked: 1,
  review: 2,
  bypass: 3,
  error: 4,
  usage: 5,
});

export const DEFAULT_USER_AGENT = "Claude-User/1.0";
export const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const MAX_MAX_BYTES = 64 * 1024 * 1024;
const MAX_ACCEPT_LENGTH = 1024;

export const HELP = `Usage:
  marque check <http(s)-url> [options]
  marque check --file <path> [--public] [options]
  marque check --help
  marque report [file] [--json]   Summarize analytics events (see marque report --help)
  marque measure <url> [--rounds N] [--json]   Measure live bytes & TTFB (3 requests/round; see cli/MEASURE.md)

Runs one page through Marque's core optimizer as a user-initiated AI reader
would request it, and reports whether enrolling that exact path is safe.
Read-only: one GET carrying only a User-Agent, redirects are never followed.

Input:
  --file <path>              Local HTML file instead of a URL
  --public                   (file) Simulate Cache-Control: public, max-age=300
  --header "Name: value"     (file, repeatable) Simulated response header
  --status <code>            (file) Simulated HTTP status (default 200)
  --url <http(s)-url>        (file) Virtual URL for path/canonical resolution
                             (default ${DEFAULT_FILE_URL}, never fetched)
  --user-agent <ua>          Reader User-Agent (default "${DEFAULT_USER_AGENT}")
  --timeout-ms <ms>          URL fetch timeout, ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS} (default ${DEFAULT_TIMEOUT_MS})
  --max-bytes <n>            Max response bytes (default ${core.DEFAULT_MAX_BYTES})
  --markdown                 Check what a reader that asks for Markdown would get
                             (converted locally; the live request is unchanged)
  --markdown-by-accept       With --markdown, also check non-reader clients that
                             prefer Markdown (they never get compact HTML)
  --accept <value>           (file) Local Accept header, e.g. "text/html"
                             (replaces the one --markdown implies)

Assertions (repeatable):
  --expect-text <text>       Visible text that must survive the rewrite
  --forbid-text <text>       Text that must not appear after the rewrite
  --expect-link <href>       Link that must survive
  --expect-canonical <href>  Canonical URL that must survive
  --expect-form <spec>       Form that must survive, e.g. GET:/plan-fit/result
  --expect-tool <name>       Declarative tool that must stay usable
  --expect-action <spec>     GET form a reader can submit without JavaScript, whose
                             endpoint, fields and options must survive, also in
                             Markdown: GET:/path, /path or a tool name
  --verified-equivalent <name>
                             Operator-verified plain HTML equivalent for a tool

Output:
  --json                     Machine-readable JSON report
  --verbose                  Show response headers and extra diagnostics
  --preview                  Print the rewritten page to stdout (summary on stderr)
  --preview-out <path>       Write the rewritten page to a new local file
  --force                    Let --preview-out overwrite an existing file

Exit codes:
  0 pass   1 blocked   2 review   3 bypass   4 error   5 usage

Examples:
  marque check https://www.example.com/pricing --expect-text "Pro plan"
  marque check --file ./pricing.html --public --url https://www.example.com/pricing --json
`;

class UsageError extends Error {}

const VALUE_OPTIONS = new Set([
  "file",
  "status",
  "url",
  "user-agent",
  "accept",
  "timeout-ms",
  "max-bytes",
  "preview-out",
]);
const LIST_OPTIONS = new Map([
  ["header", "headers"],
  ["expect-text", "expectText"],
  ["forbid-text", "forbidText"],
  ["expect-link", "expectLink"],
  ["expect-canonical", "expectCanonical"],
  ["expect-form", "expectForm"],
  ["expect-tool", "expectTool"],
  ["expect-action", "expectAction"],
  ["verified-equivalent", "verifiedEquivalent"],
]);
const FLAG_OPTIONS = new Set(["public", "json", "preview", "force", "verbose", "help", "markdown", "markdown-by-accept"]);

function parseIntStrict(raw, name, min, max) {
  if (!/^\d+$/.test(String(raw))) throw new UsageError(`--${name} must be an integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be between ${min} and ${max}`);
  return n;
}

/** Parse argv (without the node binary and script path). Throws UsageError. */
export function parseArgs(argv) {
  const opts = {
    positionals: [],
    headers: [],
    expectText: [],
    forbidText: [],
    expectLink: [],
    expectCanonical: [],
    expectForm: [],
    expectTool: [],
    expectAction: [],
    verifiedEquivalent: [],
    public: false,
    json: false,
    preview: false,
    force: false,
    verbose: false,
    markdown: false,
    "markdown-by-accept": false,
    help: false,
    seen: new Set(),
  };
  const args = [...argv];
  let i = 0;
  let commandSeen = false;
  while (i < args.length) {
    const arg = String(args[i++]);
    if (arg === "-h") {
      opts.help = true;
      continue;
    }
    if (arg === "--") {
      opts.positionals.push(...args.slice(i).map(String));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      let inline = eq === -1 ? undefined : arg.slice(eq + 1);
      if (FLAG_OPTIONS.has(name)) {
        if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
        opts[name === "help" ? "help" : name] = true;
        opts.seen.add(name);
        continue;
      }
      if (!VALUE_OPTIONS.has(name) && !LIST_OPTIONS.has(name)) throw new UsageError(`unknown option --${sanitize(name, 40)}`);
      if (inline === undefined) {
        if (i >= args.length) throw new UsageError(`--${name} requires a value`);
        inline = String(args[i++]);
      }
      opts.seen.add(name);
      if (LIST_OPTIONS.has(name)) {
        opts[LIST_OPTIONS.get(name)].push(inline);
      } else {
        if (opts[name] !== undefined) throw new UsageError(`--${name} given more than once`);
        opts[name] = inline;
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) throw new UsageError(`unknown option ${sanitize(arg, 40)}`);
    if (!commandSeen && opts.positionals.length === 0 && arg === "check") {
      commandSeen = true;
      continue;
    }
    opts.positionals.push(arg);
  }
  return opts;
}

/** Validate parsed options into a check plan. Throws UsageError. */
export function buildPlan(opts) {
  const fileMode = opts.file !== undefined;
  if (opts.positionals.length > 1) throw new UsageError("expected exactly one target URL");
  if (fileMode && opts.positionals.length) throw new UsageError("--file and a positional URL are mutually exclusive");
  if (!fileMode && opts.positionals.length === 0) throw new UsageError("missing target: give an http(s) URL or --file <path>");
  if (opts.preview && opts.json) throw new UsageError("--preview and --json cannot be combined (both write to stdout)");
  if (opts.force && opts["preview-out"] === undefined) throw new UsageError("--force only applies to --preview-out");

  if (!fileMode) {
    for (const name of ["public", "header", "status", "url", "accept"]) {
      if (opts.seen.has(name)) throw new UsageError(`--${name} is only allowed with --file (a live URL is never simulated)`);
    }
  }

  const userAgent = opts["user-agent"] ?? DEFAULT_USER_AGENT;
  if (!userAgent || /[\u0000-\u001f\u007f]/.test(userAgent)) throw new UsageError("--user-agent must be non-empty printable text");
  const { accept } = opts;
  // The value itself is never echoed, here or in the report.
  if (accept !== undefined && (accept.trim() === "" || accept.length > MAX_ACCEPT_LENGTH || /[^\x20-\x7e]/.test(accept))) {
    throw new UsageError(`--accept must be 1 to ${MAX_ACCEPT_LENGTH} printable ASCII characters`);
  }
  const timeoutMs =
    opts["timeout-ms"] === undefined
      ? DEFAULT_TIMEOUT_MS
      : parseIntStrict(opts["timeout-ms"], "timeout-ms", MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxBytes =
    opts["max-bytes"] === undefined ? core.DEFAULT_MAX_BYTES : parseIntStrict(opts["max-bytes"], "max-bytes", 1, MAX_MAX_BYTES);

  let url;
  if (fileMode) {
    if (!opts.file) throw new UsageError("--file requires a path");
    const parsed = parseTargetUrl(opts.url ?? DEFAULT_FILE_URL);
    if (parsed.error) throw new UsageError(`--url: ${parsed.error}`);
    url = parsed.url;
  } else {
    const parsed = parseTargetUrl(opts.positionals[0]);
    if (parsed.error) throw new UsageError(parsed.error);
    url = parsed.url;
  }

  const status = opts.status === undefined ? 200 : parseIntStrict(opts.status, "status", 100, 599);
  const headers = opts.headers.map(raw => {
    const h = parseHeaderArg(raw);
    if (!h) throw new UsageError('--header must look like "Name: value"');
    return h;
  });

  for (const [key, flag] of [
    ["expectText", "expect-text"],
    ["forbidText", "forbid-text"],
    ["expectLink", "expect-link"],
    ["expectCanonical", "expect-canonical"],
    ["expectForm", "expect-form"],
    ["expectTool", "expect-tool"],
    ["expectAction", "expect-action"],
    ["verifiedEquivalent", "verified-equivalent"],
  ]) {
    if (opts[key].some(v => v.trim() === "")) throw new UsageError(`--${flag} must not be empty`);
  }

  return {
    mode: fileMode ? "file" : "url",
    url,
    file: opts.file,
    simulatePublic: opts.public,
    status,
    statusGiven: opts.status !== undefined,
    headers,
    simulated: fileMode && (opts.public || opts.headers.length > 0 || opts.status !== undefined),
    userAgent,
    timeoutMs,
    maxBytes,
    assertions: {
      expectText: opts.expectText,
      forbidText: opts.forbidText,
      expectLink: opts.expectLink,
      expectCanonical: opts.expectCanonical,
      expectForm: opts.expectForm,
      expectTool: opts.expectTool,
      expectAction: opts.expectAction,
      verifiedEquivalents: opts.verifiedEquivalent,
    },
    json: opts.json,
    preview: opts.preview,
    previewOut: opts["preview-out"],
    force: opts.force,
    verbose: opts.verbose,
    markdown: opts.markdown,
    markdownByAccept: opts["markdown-by-accept"],
    accept,
  };
}

const ASSERTION_KINDS = [
  ["expectText", "expect-text"],
  ["forbidText", "forbid-text"],
  ["expectLink", "expect-link"],
  ["expectCanonical", "expect-canonical"],
  ["expectForm", "expect-form"],
  ["expectTool", "expect-tool"],
  ["expectAction", "expect-action"],
];

/** Assertions listed as not evaluated (ok: null), for runs that never reach analysis. */
function unevaluatedAssertions(assertions, reason, baseUrl) {
  const out = [];
  for (const [key, kind] of ASSERTION_KINDS) {
    for (const target of assertions[key] ?? []) out.push({ kind, target: echoTarget(kind, target, baseUrl), ok: null, reason });
  }
  return out;
}

function safePath(url) {
  try {
    const p = redactUrlPath(url.href);
    if (typeof p === "string" && p.startsWith("/")) return p;
  } catch {
    // fall through
  }
  return "[redacted]";
}

// Next steps keyed by core.optimize's onDecision reason codes.
const LEAVE = "leave this path unenrolled.";
const NEXT_ACTIONS = {
  // Request side: the check's own request was not an eligible reader request.
  not_reader:
    "Skipped by policy: --user-agent is not a recognized reader (ChatGPT-User, Claude-User, Perplexity-User); re-run with one.",
  query_string: "Skipped by policy: enrolled paths only match without a query string; check the URL without its query.",
  method_not_get: "Skipped by policy: only GET requests are rewritten.",
  path_not_enrolled: "Skipped by policy: the request path did not match the enrolled path; check the exact path.",
  unsafe_request_header: "Skipped by policy: the request carried a personalization or bypass header.",
  request_cache_control_malformed: "Skipped by policy: the request Cache-Control was malformed.",
  request_no_transform: "Skipped by policy: the request asked for Cache-Control: no-transform.",
  // Core tells agents apart by User-Agent, Accept and signature headers.
  markdown_not_preferred:
    'Skipped by policy: a client that is not a named reader needs an Accept that prefers Markdown to HTML; try --accept "text/markdown".',
  ambiguous_agent:
    "Skipped by policy: the request's agent signals conflict or are malformed, so it gets the original HTML; name one agent in --user-agent.",
  interactive_agent:
    "Skipped by policy: the request names an interactive browser agent, which works on the page itself and always gets the original HTML.",
  signed_browser_hint:
    "Skipped by policy: the request carries signature headers that may come from an interactive browser agent, so it gets the original HTML.",
  navigation_request:
    "Skipped by policy: the request looks like a browser loading a page for a person, so it gets the original HTML.",
  crawler_not_eligible: "Skipped by policy: search and training crawlers always get the original HTML.",
  // Response side.
  redirect: `Skipped by policy: the target redirects; check the final URL directly or ${LEAVE}`,
  status_not_200: `Skipped by policy: only 200 responses are rewritten; ${LEAVE}`,
  not_html: `Skipped by policy: the response is not text/html; ${LEAVE}`,
  unsupported_charset: `Skipped: only UTF-8 / US-ASCII pages are rewritten; ${LEAVE}`,
  response_set_cookie: `Skipped by policy: the response sets a cookie (personalized); ${LEAVE}`,
  response_signed: `Skipped by policy: signed responses are never rewritten; ${LEAVE}`,
  cache_control_malformed: `Skipped by policy: Cache-Control is malformed; fix the header or ${LEAVE}`,
  cache_control_forbidden: `Skipped by policy: Cache-Control forbids the rewrite (private / no-store / no-transform); ${LEAVE}`,
  cache_control_not_public: `Skipped by policy: verify Cache-Control: public on this page or ${LEAVE}`,
  cdn_cache_control_malformed: `Skipped by policy: a CDN cache header is malformed; fix it or ${LEAVE}`,
  cdn_cache_control_forbidden: `Skipped by policy: a CDN cache header forbids the rewrite; ${LEAVE}`,
  content_length_invalid: `Skipped by policy: Content-Length is invalid; fix the header or ${LEAVE}`,
  too_large: "Skipped: the page exceeds --max-bytes; raise --max-bytes only if the page is really that large, or leave it unenrolled.",
  body_unavailable: "Skipped: the response body could not be read; re-run, and leave the path unenrolled if it repeats.",
  // Fallback / unchanged: core read the page but kept the original.
  html_shell: `Kept original: the page is a client-rendered shell with too little server HTML; ${LEAVE}`,
  streamed_suspense: `Kept original: the page streams content through Suspense boundaries that need scripts; ${LEAVE}`,
  malformed_html: `Kept original: core could not tokenize this HTML safely; ${LEAVE}`,
  no_change: `No reduction: core found nothing to remove; ${LEAVE}`,
  empty_body: `Kept original: the response body is empty; ${LEAVE}`,
  binary_body: `Kept original: the body is binary or still compressed; ${LEAVE}`,
  invalid_utf8: `Kept original: the body is not valid UTF-8; ${LEAVE}`,
  stream_error: "Kept original: the body stream failed; re-run, and leave the path unenrolled if it repeats.",
  runtime_error: "Kept original: core hit an internal error and failed safe; re-run, and report it if it repeats.",
  markdown_unavailable:
    "Kept original: this page can't be converted to Markdown safely, and a client that is not a named reader falls back to the original HTML, never to compact HTML.",
  not_smaller: `No reduction: the rewrite would not shrink this page; ${LEAVE}`,
  no_decision: "Skipped: core reported no decision; leave this path unenrolled.",
};

// Guidance per review-severity finding code (analyze.mjs). Several distinct
// codes on one page combine into one line, so keep each short: all of them
// together must fit the formatter's 600-character limit.
const REVIEW_GUIDANCE = {
  css_hidden_content_revealed: "check CSS-hidden text revealed without style blocks and add --forbid-text for retired copy",
  partial_hydration_empty_mount: "the app mount is empty without JS: confirm server HTML with --expect-text",
  visible_text_reduced: "check why visible text shrank",
  responsive_duplicate_content: "render each section once and adjust its layout with CSS",
  // No --forbid-text here: forbidding "0K users" would also block "20K users".
  possible_counter_placeholder: "put final counts in the initial HTML or omit counters before hydration",
  markdown_fallback_to_html: "confirm compact HTML is enough where Markdown was expected",
};
// Codes that share guidance are mentioned once.
const REVIEW_GROUP = {
  unparsed_inline_hiding_css: "css_hidden_content_revealed",
  empty_app_mount: "partial_hydration_empty_mount",
};

function jsActionGuidance(report) {
  const verified = (report.assertions ?? []).some(
    a => a?.kind === "expect-tool" && a.ok === true && a.reason === "verified_plain_html_equivalent",
  );
  return verified
    ? "plain HTML equivalent is already verified: confirm removed agent-tool script(s) are not needed"
    : "check removed agent-tool script(s), or verify a plain HTML equivalent with --expect-tool <name> --verified-equivalent <name>";
}

/** One line of guidance covering each distinct review-severity finding once. */
function reviewNextAction(report) {
  const codes = [];
  for (const f of report.findings ?? []) {
    if (f?.severity !== "review" || typeof f.code !== "string") continue;
    const key = REVIEW_GROUP[f.code] ?? f.code;
    if (!codes.includes(key)) codes.push(key);
  }
  const parts = [];
  let unknown = false;
  for (const code of codes) {
    if (code === "js_action_registration_hint") parts.push(jsActionGuidance(report));
    else if (REVIEW_GUIDANCE[code]) parts.push(REVIEW_GUIDANCE[code]);
    else unknown = true;
  }
  if (unknown || parts.length === 0) parts.push("check the other review findings above");
  return `Before enrolling: ${parts.join("; ")}. Otherwise leave the path unenrolled; re-run after any change.`;
}

const MARKDOWN_ONLY_NOTE =
  "This check simulated an anonymous non-navigating Markdown request (User-Agent and Accept only, without browser Sec-Fetch-* headers).";

function nextActionFor(report, plan) {
  const path = report.target?.path ?? "this path";
  switch (report.verdict) {
    case "pass": {
      const passed = report.simulated
        ? `Fixture passed under a labelled simulation (markup only); confirm the live URL at ${path} with \`marque check <url>\` before enrolling.`
        : `Checks passed for this exact path (${path}). They verify markup only: confirm live cache isolation and staging behavior before enrolling, and re-run whenever the page changes.`;
      return report.agent?.deliveryMode === "markdown_only" ? `${passed} ${MARKDOWN_ONLY_NOTE}` : passed;
    }
    case "blocked":
      return "Do not enroll yet: resolve the blocked assertions/findings above, then re-run.";
    case "review":
      return reviewNextAction(report);
    case "error":
      return "Nothing was evaluated: fix the error above and re-run; do not enroll on this result.";
    case "bypass":
      return withReasonCode(bypassNextAction(report, plan), report.decision?.reason);
    default:
      return "Fix the command line and re-run (see marque check --help).";
  }
}

/** Append core's snake_case reason code, e.g. " [cache_control_forbidden]", unless already shown. */
function withReasonCode(message, reason) {
  if (typeof reason !== "string" || !/^[a-z0-9_]{1,64}$/.test(reason) || message.includes(reason)) return message;
  return `${message} [${reason}]`;
}

function bypassNextAction(report, plan) {
  const reason = report.decision?.reason;
  if (report.mode === "file" && !report.simulated && reason === "cache_control_not_public") {
    return 'Local file is not a public HTTP response: re-run with --public (or --header "Cache-Control: public, max-age=300") for a labelled simulation.';
  }
  if (reason === "status_not_200" && report.status >= 300 && report.status < 400) return NEXT_ACTIONS.redirect;
  if (reason === "not_reader" && plan.markdownByAccept && !plan.markdown) {
    return "Skipped by policy: --markdown-by-accept has no effect without --markdown; add --markdown to check Markdown for clients that are not named readers.";
  }
  if (reason === "no_change" && report.agent?.deliveryMode === "markdown_only") {
    return "Kept original: Markdown would not shrink this page, and a client that is not a named reader never gets compact HTML.";
  }
  return NEXT_ACTIONS[reason] ?? `Skipped by core (${reason ?? "unknown"}): verify the page is public, 200 and text/html, or ${LEAVE}`;
}

function withSavings(decision) {
  const { bytesBefore, bytesAfter } = decision;
  const known = typeof bytesBefore === "number" && typeof bytesAfter === "number";
  const bytesSaved = known ? bytesBefore - bytesAfter : null;
  const percentSaved = known && bytesBefore > 0 ? Math.round((bytesSaved / bytesBefore) * 1000) / 10 : null;
  return { ...decision, bytesSaved, percentSaved };
}

/** Whether a diagnostic option asks for report.agent. */
const wantsAgent = plan => plan.accept !== undefined || plan.markdownByAccept === true;

/** The core options that decide what a request may be served. */
const deliveryOptions = plan => ({
  ...(plan.markdown && { markdown: true }),
  ...(plan.markdownByAccept && { markdownByAccept: true }),
});

/** Where the local request's Accept header comes from. */
function acceptSource(plan) {
  if (plan.accept !== undefined) return "explicit";
  return plan.markdown ? "implied_markdown" : "none";
}

/**
 * How core sees the local request, and which headers it was given. Only closed
 * enums, booleans, header names and fixed codes: the User-Agent and Accept
 * values themselves are never reported.
 */
function agentReport(request, paths, plan, headerNames) {
  const { family, kind, verification, prefersMarkdown } = core.classifyAgent(request);
  const delivery = core.inspectRequestDelivery(request, paths, deliveryOptions(plan));
  return {
    family,
    kind,
    verification,
    prefersMarkdown,
    deliveryMode: delivery.mode,
    allowCompactHtml: delivery.allowCompactHtml,
    allowMarkdown: delivery.allowMarkdown,
    deliveryReason: delivery.reason,
    simulatedRequestHeaders: headerNames,
    acceptSource: acceptSource(plan),
    browserSignalsSimulated: false, // never Sec-Fetch-*, Upgrade-Insecure-Requests, (Sec-)Purpose or Signature-*
  };
}

function baseReport(plan) {
  return {
    tool: "marque check",
    verdict: null,
    exitCode: null,
    mode: plan.mode,
    simulated: plan.simulated,
    simulatedHeaders: plan.simulated
      ? [
          ...new Set([
            ...(plan.simulatePublic ? ["cache-control"] : []),
            ...plan.headers.map(([name]) => name.toLowerCase()),
            ...(plan.statusGiven ? ["status"] : []),
          ]),
        ]
      : [],
    target: { type: plan.mode, path: safePath(plan.url) },
    status: null,
    responseHeaders: null, // safe view of what the origin sent (extractSafeHeaders)
    optimizedHeaders: null, // same view of the rewrite; only set for a real one
    decision: null,
    ...(plan.markdown && {
      markdown: {
        requested: true,
        served: false,
        fallbackReason: null, // why Markdown is not served; finish() fills it in when nothing was rewritten
        htmlBytesAfter: null,
        htmlBytesSaved: null,
        htmlPercentSaved: null,
        bytesAfter: null,
        bytesSaved: null,
        percentSaved: null,
      },
    }),
    ...(wantsAgent(plan) && { agent: null }), // set by check() before any input is read
    assertions: [],
    findings: [],
    actions: null,
    removedAssets: null,
    stats: null,
    nextAction: null,
  };
}

/** `plan` is needed for a bypass only. */
function finish(report, verdict, plan) {
  report.verdict = verdict;
  report.exitCode = EXIT_CODES[verdict];
  report.nextAction = nextActionFor(report, plan);
  if (report.markdown && !report.markdown.served) {
    report.markdown.fallbackReason ??= report.error?.code ?? report.decision?.reason ?? null;
  }
  return report;
}

/**
 * Fill in report.markdown for a real rewrite and return the compact HTML, which
 * is the served page itself unless that is Markdown.
 */
function compareMarkdown(report, { served, output, originalBytes, originalHtml, plan }) {
  const { decision } = report;
  let compactHtml = output;
  let htmlBytesAfter = decision.bytesAfter;
  if (served) {
    // Core keeps a leading BOM, so count bytes with it.
    const html = new TextDecoder("utf-8", { ignoreBOM: true }).decode(originalBytes);
    compactHtml = inspectHtml(html, { maxBytes: plan.maxBytes }).html ?? html;
    htmlBytesAfter = Buffer.byteLength(compactHtml, "utf8");
    compactHtml = compactHtml.replace(/^\ufeff/, "");
  }
  let fallbackReason = null;
  if (!served) {
    const { markdown, reason } = inspectMarkdown(compactHtml, { url: plan.url.href, maxBytes: plan.maxBytes, originalHtml });
    // Only --accept can turn Markdown down for a reader; then nothing failed.
    if (report.agent?.prefersMarkdown === false) fallbackReason = "markdown_not_preferred";
    else if (markdown === null) fallbackReason = reason;
    else fallbackReason = Buffer.byteLength(markdown, "utf8") >= htmlBytesAfter ? "not_smaller" : "not_served";
  }
  const html = withSavings({ bytesBefore: decision.bytesBefore, bytesAfter: htmlBytesAfter });
  Object.assign(report.markdown, {
    served,
    fallbackReason,
    htmlBytesAfter,
    htmlBytesSaved: html.bytesSaved,
    htmlPercentSaved: html.percentSaved,
    bytesAfter: served ? decision.bytesAfter : null,
    bytesSaved: served ? decision.bytesSaved : null,
    percentSaved: served ? decision.percentSaved : null,
  });
  return compactHtml;
}

/**
 * Run the check described by `plan`. Returns { report, transformedOutput }: the
 * rewritten page, which is compact HTML, or Markdown under --markdown.
 */
export async function check(plan, io = {}) {
  const report = baseReport(plan);
  const pathname = plan.url.pathname;
  const paths = [pathname];
  const accept = plan.accept ?? (plan.markdown ? "text/markdown" : null);
  // Read by core only: fetchTarget() still sends just the User-Agent.
  const localHeaders = { "user-agent": plan.userAgent, ...(accept !== null && { accept }) };
  const request = new Request(plan.url.href, { method: "GET", headers: localHeaders });
  if (wantsAgent(plan)) report.agent = agentReport(request, paths, plan, Object.keys(localHeaders));

  let response;
  let originalBytes = null;
  let release = () => {};
  let responseHeaders;
  try {
    if (plan.mode === "file") {
      const loaded = await loadFileFixture(plan.file, {
        maxBytes: plan.maxBytes,
        public: plan.simulatePublic,
        status: plan.status,
        headers: plan.headers,
      });
      response = loaded.response;
      responseHeaders = loaded.responseHeaders;
      originalBytes = loaded.bytes;
    } else {
      const fetched = await fetchTarget(plan.url, {
        request,
        paths,
        userAgent: plan.userAgent,
        timeoutMs: plan.timeoutMs,
        maxBytes: plan.maxBytes,
        eligibilityOptions: deliveryOptions(plan),
        fetch: io.fetch,
      });
      response = fetched.response;
      responseHeaders = fetched.responseHeaders;
      release = fetched.release;
      if (fetched.kind === "eligible") originalBytes = fetched.bytes;
    }
  } catch (err) {
    report.error =
      err instanceof TransportError
        ? { code: err.code, message: err.message }
        : { code: "io_error", message: "unexpected input error" };
    if (err instanceof TransportError) {
      // Set only when the failure came after the response headers arrived.
      if (typeof err.status === "number") report.status = err.status;
      if (err.responseHeaders !== undefined) report.responseHeaders = err.responseHeaders;
    }
    report.assertions = unevaluatedAssertions(plan.assertions, "not evaluated: input error", plan.url.href);
    return { report: finish(report, "error"), transformedOutput: null };
  }
  report.status = response.status;
  report.responseHeaders = responseHeaders ?? extractSafeHeaders(response.headers);

  // Hand the response to core exactly as an adapter would.
  let coreDecision = null;
  const onDecision = snapshot => {
    if (snapshot && typeof snapshot === "object") coreDecision = { ...snapshot }; // last snapshot wins
  };
  let result;
  try {
    result = await core.optimize(request, response, paths, {
      maxBytes: plan.maxBytes,
      ...deliveryOptions(plan),
      onDecision,
    });
  } catch {
    result = response;
  }
  const rewritten = result !== response;
  if (!rewritten) release(); // never read an ineligible body

  let transformedOutput = null;
  let bytesAfter = null;
  if (rewritten) {
    const out = new Uint8Array(await result.arrayBuffer());
    bytesAfter = out.byteLength;
    transformedOutput = new TextDecoder("utf-8").decode(out);
  }
  const bytesBefore = originalBytes ? originalBytes.byteLength : null;

  let decision;
  if (coreDecision) {
    // Core's exact snapshot.
    decision = {
      outcome: String(coreDecision.outcome ?? "unknown"),
      reason: String(coreDecision.reason ?? "unspecified"),
      bytesBefore: typeof coreDecision.bytesBefore === "number" ? coreDecision.bytesBefore : null,
      bytesAfter: typeof coreDecision.bytesAfter === "number" ? coreDecision.bytesAfter : null,
      source: "core",
    };
  } else {
    // Defensive only: core calls onDecision exactly once per call. Never infer
    // eligibility here; a missing snapshot without a rewrite is a bypass.
    decision = rewritten
      ? { outcome: "optimized", reason: "optimized", bytesBefore, bytesAfter, source: "cli" }
      : { outcome: "bypass", reason: "no_decision", bytesBefore, bytesAfter: null, source: "cli" };
  }
  report.decision = withSavings(decision);
  const markdownServed =
    plan.markdown &&
    rewritten &&
    (coreDecision?.format === "markdown" || Boolean(result.headers.get("content-type")?.toLowerCase().startsWith("text/markdown")));
  if (plan.markdown) report.decision.format = null; // set below, once the rewrite is known to be real

  // Anything but a real, strictly smaller rewrite is a bypass, never a pass.
  const smaller =
    rewritten &&
    typeof report.decision.bytesBefore === "number" &&
    typeof report.decision.bytesAfter === "number" &&
    report.decision.bytesAfter < report.decision.bytesBefore;
  if (decision.outcome !== "optimized" || !rewritten) {
    report.assertions = unevaluatedAssertions(plan.assertions, "not evaluated: no rewrite", plan.url.href);
    return { report: finish(report, "bypass", plan), transformedOutput: null };
  }
  if (!smaller) {
    report.decision.reason = "not_smaller";
    report.assertions = unevaluatedAssertions(plan.assertions, "not evaluated: rewrite not smaller", plan.url.href);
    return { report: finish(report, "bypass", plan), transformedOutput: null };
  }

  if (!originalBytes) {
    // Defensive: core rewrote a response whose original bytes were never
    // buffered. Nothing can be compared, so report an error instead of throwing.
    report.error = { code: "missing_original_body", message: "original response body was not buffered" };
    report.assertions = unevaluatedAssertions(plan.assertions, "not evaluated: input error", plan.url.href);
    return { report: finish(report, "error"), transformedOutput: null };
  }
  const originalHtml = new TextDecoder("utf-8").decode(originalBytes);
  let analysis;
  try {
    let transformedHtml = transformedOutput;
    if (plan.markdown) {
      report.decision.format = markdownServed ? "markdown" : "html";
      transformedHtml = compareMarkdown(report, { served: markdownServed, output: transformedOutput, originalBytes, originalHtml, plan });
    }
    const input = { assertions: plan.assertions, baseUrl: plan.url.href };
    analysis = analyzeHtml({ originalHtml, transformedHtml, ...input });
    if (plan.markdown) analysis = withMarkdown(analysis, report, markdownServed ? transformedOutput : null, input);
  } catch {
    report.error = { code: "analysis_error", message: "analysis failed" };
    return { report: finish(report, "error"), transformedOutput };
  }
  report.optimizedHeaders = extractSafeHeaders(result.headers);
  report.assertions = Array.isArray(analysis?.assertions) ? analysis.assertions : [];
  report.findings = Array.isArray(analysis?.findings) ? analysis.findings : [];
  report.actions = analysis?.actions ?? null;
  report.removedAssets = analysis?.removedAssets ?? null;
  report.stats = analysis?.stats ?? null;

  // Re-derive the verdict defensively: the strictest signal wins.
  let verdict = analysis?.status === "blocked" ? "blocked" : analysis?.status === "review" ? "review" : "pass";
  if (analysis?.status !== "pass" && analysis?.status !== "review" && analysis?.status !== "blocked") verdict = "blocked";
  if (report.assertions.some(a => a.ok === false)) verdict = "blocked";
  if (report.findings.some(f => f.severity === "block")) verdict = "blocked";
  if (verdict === "pass" && report.findings.some(f => f.severity === "review")) verdict = "review";
  return { report: finish(report, verdict), transformedOutput };
}

const OMISSIONS = [
  ["unsafe", "that a reader can't safely submit with GET and no JavaScript"],
  ["limit", "that went over a limit of core's form reader"],
  ["damaged", "whose action is missing or changed in the Markdown"],
];

/** Why forms are left out, with a count for each reason when there are several. */
function describeOmissions(omissions) {
  const stated = OMISSIONS.filter(([cause]) => omissions[cause] > 0);
  return stated.map(([cause, text]) => (stated.length === 1 ? text : `${text} (${omissions[cause]})`)).join(" or ");
}

/**
 * Apply --markdown to an analyzeHtml() result. `markdown` is the served
 * Markdown, or null when the reader gets compact HTML after all.
 */
function withMarkdown(analysis, report, markdown, input) {
  const markdownOnly = report.agent?.deliveryMode === "markdown_only";
  let findings = [...analysis.findings];
  if (markdown === null) {
    findings.push({
      code: "markdown_fallback_to_html",
      severity: "review",
      message:
        report.markdown.fallbackReason === "markdown_not_preferred"
          ? "The reader's Accept does not prefer Markdown, so it gets compact HTML."
          : `Markdown conversion fell back to compact HTML (${report.markdown.fallbackReason}).`,
    });
    return { ...analysis, findings };
  }
  const { omittedForms, omissions, assertions: actions } = compareMarkdownActions({ analysis, markdown });
  const omitted = omittedForms > 0 ? `${omittedForms} visible form${omittedForms === 1 ? "" : "s"} ${describeOmissions(omissions)}` : null;
  if (markdownOnly) {
    // A form listed as an action is still no form for --expect-form, and there is no HTML to fall back on.
    if (omitted !== null || analysis.actions.forms.length > 0) {
      findings.push({
        code: "markdown_omits_forms",
        severity: "info",
        message:
          "Markdown has no forms, and markdown_only clients never receive compact HTML." +
          (omitted === null ? "" : ` It offers no action for ${omitted}.`),
      });
    }
  } else if (omitted !== null) {
    findings.push({
      code: "markdown_omits_forms",
      severity: "info",
      message: `Markdown leaves out ${omitted}, so form and tool checks describe the compact HTML only.`,
    });
  }
  // The HTML results for text, links and the canonical URL are replaced, so the
  // verdict is derived again from what is left.
  let structural = analysis.assertions.filter(a => a.kind === "expect-form" || a.kind === "expect-tool");
  const markdownAssertions = analyzeMarkdownAssertions({ markdown, ...input });
  if (markdownOnly) {
    const checked = markdownOnlyStructural(structural, markdownAssertions, input.assertions);
    structural = checked.assertions;
    // These describe tools in compact HTML, which this client never receives.
    findings = findings.filter(f => f.code !== "missing_required_tool" && f.code !== "declarative_tool_result_unverified");
    findings.push(...checked.findings);
  }
  return { ...analysis, status: "pass", findings, assertions: [...markdownAssertions, ...structural, ...actions] };
}

/**
 * Judge the form and tool assertions for a client that only ever gets Markdown.
 * Markdown has neither, so a form always fails, and a tool passes only through an
 * operator-verified equivalent backed by a link that is in the Markdown itself.
 * A GET form that Markdown lists as an action is --expect-action's to check.
 */
function markdownOnlyStructural(structural, markdownAssertions, { expectTool, verifiedEquivalents }) {
  const linkPassed = markdownAssertions.some(a => a.kind === "expect-link" && a.ok === true);
  const findings = [];
  const block = (code, message) => findings.push({ code, severity: "block", message });
  let toolIndex = 0; // analyzeHtml() returns one result per --expect-tool, in order
  const assertions = structural.map(({ kind, target }) => {
    if (kind === "expect-form") {
      block(
        "missing_required_form",
        `Required form "${target}" is not in the Markdown: Markdown omits forms, and markdown_only clients never receive compact HTML. ` +
          "To check a GET form that Markdown lists as an action, use --expect-action instead.",
      );
      return { kind, target, ok: false, reason: "form_not_in_markdown" };
    }
    const name = expectTool[toolIndex++]; // as typed; `target` is a redacted echo
    const verified = verifiedEquivalents.includes(name);
    // As in analyzeHtml(), a name without any identifier character never passes.
    if (verified && linkPassed && /[\w.:-]/.test(name)) return { kind, target, ok: true, reason: "verified_plain_html_equivalent" };
    block(
      "missing_required_tool",
      `Required tool "${target}" is not in the Markdown: Markdown omits forms and tools, and markdown_only clients never receive compact HTML. ` +
        "If a Markdown link provides a verified equivalent, pass --expect-link for it with --verified-equivalent.",
    );
    return { kind, target, ok: false, reason: verified ? "equivalent_not_present" : "tool_not_in_markdown" };
  });
  return { assertions, findings };
}

function internalErrorReport() {
  return {
    tool: "marque check",
    verdict: "error",
    exitCode: EXIT_CODES.error,
    error: { code: "internal_error", message: "internal error" },
    nextAction: "Nothing was evaluated: re-run, and report it if it repeats; do not enroll on this result.",
  };
}

function usageReport(message) {
  return {
    tool: "marque check",
    verdict: "usage",
    exitCode: EXIT_CODES.usage,
    error: { code: "usage", message },
    nextAction: "Fix the command line and re-run (see marque check --help).",
  };
}

async function pathExists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * CLI entry usable in-process. argv excludes the node binary and script path,
 * e.g. ["check", "https://example.com/pricing", "--json"].
 * @param {string[]} argv
 * @param {{ stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown }, fetch?: typeof fetch }} [io]
 * @returns {Promise<number>} exit code
 */
export async function runCheck(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const wantsJson = argv.some(a => a === "--json");

  let plan;
  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      stdout.write(HELP);
      return 0;
    }
    plan = buildPlan(opts);
  } catch (err) {
    const message = err instanceof UsageError ? err.message : "invalid arguments";
    if (wantsJson) stdout.write(formatJson(usageReport(message)));
    else stderr.write(`marque check: usage error: ${sanitize(message)}\nRun \`marque check --help\` for usage.\n`);
    return EXIT_CODES.usage;
  }

  // Refuse to clobber before doing any work; the write itself is also atomic (wx).
  if (plan.previewOut && !plan.force && (await pathExists(plan.previewOut))) {
    const report = baseReport(plan);
    report.error = { code: "preview_out_exists", message: "--preview-out file exists (pass --force to overwrite)" };
    report.assertions = unevaluatedAssertions(plan.assertions, "not evaluated: preview error", plan.url.href);
    finish(report, "error");
    if (plan.json) stdout.write(formatJson(report));
    else stderr.write(formatHuman(report, { verbose: plan.verbose }));
    return report.exitCode;
  }

  let checked;
  try {
    checked = await check(plan, io);
  } catch {
    if (plan.json) stdout.write(formatJson(internalErrorReport()));
    else stderr.write("marque check: internal error\n");
    return EXIT_CODES.error;
  }
  const { report, transformedOutput } = checked;
  // Preview bytes only for a real, smaller rewrite that was analyzed. A bypassed,
  // private, ineligible or errored response never prints or writes a page.
  const previewable =
    report.verdict !== "bypass" &&
    report.verdict !== "error" &&
    transformedOutput !== null &&
    report.decision?.outcome === "optimized";

  if (plan.previewOut) {
    if (!previewable) {
      report.preview = "not written: no eligible rewrite (bypass, error or unchanged)";
    } else {
      try {
        await writeFile(plan.previewOut, transformedOutput, { flag: plan.force ? "w" : "wx", encoding: "utf8" });
        report.preview = `written to ${plan.previewOut}`;
      } catch (err) {
        report.preview = "not written";
        report.error = {
          code: err?.code === "EEXIST" ? "preview_out_exists" : "preview_write_error",
          message: err?.code === "EEXIST" ? "--preview-out file exists (pass --force to overwrite)" : "could not write --preview-out",
        };
        finish(report, "error");
      }
    }
  }

  if (plan.preview) {
    // Re-check: a --preview-out write error above turns the verdict into "error".
    const printable = previewable && report.verdict !== "error";
    if (!printable) report.preview = report.preview ?? "not printed: no eligible rewrite (bypass, error or unchanged)";
    stderr.write(formatHuman(report, { verbose: plan.verbose }));
    if (printable) stdout.write(transformedOutput);
  } else if (plan.json) {
    stdout.write(formatJson(report));
  } else {
    stdout.write(formatHuman(report, { verbose: plan.verbose }));
  }
  return report.exitCode;
}

/** `marque` entry: `report` and `measure` are loaded only when asked for; all else is `check`. */
export async function runCli(argv, io = {}) {
  if (argv[0] === "report") {
    const { runReport } = await import("./report.mjs");
    return runReport(argv.slice(1), io);
  }
  if (argv[0] === "measure") {
    const { runMeasure } = await import("./measure.mjs");
    return runMeasure(argv.slice(1), io);
  }
  return runCheck(argv, io);
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  runCli(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = EXIT_CODES.error;
      if (process.argv.slice(2).includes("--json")) {
        try {
          process.stdout.write(formatJson(internalErrorReport()));
          return;
        } catch {
          // fall through to stderr
        }
      }
      process.stderr.write("marque check: internal error\n");
    },
  );
}
