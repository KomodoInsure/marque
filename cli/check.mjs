#!/usr/bin/env node
// `marque check`: run one public page (live URL or local fixture) through
// core.optimize exactly as an adapter would, then report whether enrolling
// that path is safe. Read-only: one GET with a User-Agent and nothing else,
// no redirects followed, no writes except an opt-in --preview-out file.
import { realpathSync } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import * as core from "../core/index.mjs";
import { inspectMarkdown } from "../core/markdown.mjs";
import { rejectsMarkdown, responseBlockers } from "../core/policy.mjs";
import {
  ACTION_WINDOWS, STRUCTURAL_CHECK_ONLY, analyzeHtml, analyzeMarkdownAssertions, compareMarkdownActions, echoTarget, isPlaceholderHost, locateActions,
  readConfiguredActions, redactUrlPath,
} from "./analyze.mjs";
import { fmtInt, formatHuman, formatJson, sanitize } from "./format.mjs";
import { extractSafeHeaders } from "./headers.mjs";
import {
  DEFAULT_FILE_URL,
  MAX_MAX_BYTES,
  TransportError,
  fetchTarget,
  loadActionsFile,
  loadFileFixture,
  parseHeaderArg,
  parseTargetUrl,
  suggestMaxBytes,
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
const MAX_ACCEPT_LENGTH = 1024;

export const HELP = `Usage:
  marque check <http(s)-url> [options]
  marque check --file <path> [--public] [options]
  marque check --help
  marque report [file] [--json]   Summarize analytics events (see marque report --help)
  marque audit --urls <file> | --sitemap <url-or-file> | --dir <path> --public
                                  Check many pages and list the paths to enroll (see marque audit --help)
  marque measure <url> [--rounds N] [--json]   Measure live bytes & TTFB (3 requests/round; see cli/MEASURE.md)
  marque rehearse --task task.json --site site.mjs --runner runner.mjs [--evaluator eval.mjs]
                                  Check a task on a test site and, optionally, the final answer (see marque rehearse --help)
  marque rehearse --task task.json --replay sessions.json
                                  Grade saved site events and answers without repeating requests
  marque experiment --demo        Compare four recorded pairs offline
  marque experiment --plan plan.json --replay pairs.json
                                  Compare two versions on matched buyer tasks
                                  (local runs and options in marque experiment --help)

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
  --markdown-for-readers     With --markdown, serve Markdown to named readers even
                             without Accept: text/markdown (unless they refuse it)
  --markdown-by-accept       With --markdown, also check non-reader clients that
                             prefer Markdown (they never get compact HTML)
  --accept <value>           (file) Local Accept header, e.g. "text/html"
                             (replaces the one --markdown implies)
  --actions <file>           JSON array of the site's configured actions: adds those
                             for this path to the page and checks they are kept
                             (with --file also give the page's real --url)
  --no-prune-responsive-hidden
                             Keep responsive copies hidden by width @media
                             display:none rules (disable desktop pruning)

Assertions (repeatable):
  --expect-text <text>       Visible text that must survive the rewrite
  --forbid-text <text>       Text that must not appear after the rewrite
  --expect-link <href>       Link that must survive
  --expect-canonical <href>  Canonical URL that must survive
  --expect-form <spec>       Form that must survive, e.g. GET:/plan-fit/result
  --expect-tool <name>       Declarative tool that must stay usable
  --expect-action <spec>     GET form a reader can submit without JavaScript, whose
                             endpoint, fields and options must survive, also in
                             Markdown: GET:/path, /path or a tool name (the page's
                             own form or a configured action)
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

/** Bad arguments: exit code 5. */
export class UsageError extends Error {}

const VALUE_OPTIONS = new Set([
  "file",
  "status",
  "url",
  "user-agent",
  "accept",
  "actions",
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
const FLAG_OPTIONS = new Set([
  "public", "json", "preview", "force", "verbose", "help", "markdown", "markdown-for-readers", "markdown-by-accept",
  "no-prune-responsive-hidden",
]);

export function parseIntStrict(raw, name, min, max) {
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
    "markdown-for-readers": false,
    "markdown-by-accept": false,
    "no-prune-responsive-hidden": false,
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
  if (opts.actions !== undefined && opts.actions.trim() === "") throw new UsageError("--actions requires a path");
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
    urlGiven: !fileMode || opts.url !== undefined, // otherwise it is only a placeholder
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
    markdownForReaders: opts["markdown-for-readers"],
    markdownByAccept: opts["markdown-by-accept"],
    pruneResponsiveHidden: !opts["no-prune-responsive-hidden"],
    accept,
    actionsFile: opts.actions,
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
  response_set_cookie: "Skipped by policy: the origin sends Set-Cookie. Use a cookie-free public response or a static build. Keep personalized paths unenrolled.",
  response_signed: `Skipped by policy: signed responses are never rewritten; ${LEAVE}`,
  cache_control_malformed: `Skipped by policy: Cache-Control is malformed; fix the header or ${LEAVE}`,
  cache_control_forbidden: `Skipped by policy: Cache-Control forbids the rewrite (private / no-store / no-transform); ${LEAVE}`,
  cache_control_not_public: `Skipped by policy: verify Cache-Control: public or a positive s-maxage on this page or ${LEAVE}`,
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
  responsive_pruned_unique_content: "check unique text, prices or links in pruned responsive blocks, or pass --no-prune-responsive-hidden",
  // No --forbid-text here: forbidding "0K users" would also block "20K users".
  possible_counter_placeholder: "put final counts in the initial HTML or omit counters before hydration",
  markdown_fallback_to_html: "confirm compact HTML is enough where Markdown was expected",
  js_only_form: "name the script-only form's fields or use --actions",
  configured_action_html_unavailable: "confirm only Markdown readers need the configured action",
};
// Codes that share guidance are mentioned once.
const REVIEW_GROUP = {
  unparsed_inline_hiding_css: "css_hidden_content_revealed",
  empty_app_mount: "partial_hydration_empty_mount",
};

/** Whether a configured action reaches a reader in either format. */
const deliversConfigured = ({ configuredActions: c }) => c?.deliveredHtml > 0 || c?.deliveredMarkdown > 0;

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
  const markdownOnly = codes.includes("configured_action_html_unavailable");
  for (const code of codes) {
    if (code === "js_action_registration_hint") parts.push(jsActionGuidance(report));
    else if (code === "js_only_form" && deliversConfigured(report)) {
      // One line for both findings, to stay within the limit.
      parts.push(`confirm the ${markdownOnly ? "Markdown-only" : "configured"} actions cover the script-only form`);
    } else if (code === "configured_action_html_unavailable" && codes.includes("js_only_form")) continue;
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
      return isMarkdownOnly(report) ? `${passed} ${MARKDOWN_ONLY_NOTE}` : passed;
    }
    case "blocked":
      return ["Do not enroll yet: resolve the blocked assertions/findings above, then re-run.", ...actionGuidance(report)].join(" ");
    case "review":
      return reviewNextAction(report);
    case "error":
      if (report.error?.code === "body_too_large" && typeof report.error.maxBytes === "number") {
        const cap = fmtInt(report.error.maxBytes);
        const retry =
          typeof report.error.suggestedMaxBytes === "number"
            ? `re-run with --max-bytes ${report.error.suggestedMaxBytes} to check it, or leave this path unenrolled.`
            : `this exceeds the ${fmtInt(MAX_MAX_BYTES)} byte CLI maximum; leave this path unenrolled.`;
        return `Nothing was evaluated: the page exceeded --max-bytes (${cap} bytes); ${retry}`;
      }
      return "Nothing was evaluated: fix the error above and re-run; do not enroll on this result.";
    case "bypass":
      return withReasonCode(bypassNextAction(report, plan), report.decision?.reason);
    default:
      return "Fix the command line and re-run (see marque check --help).";
  }
}

const ACTION_GUIDANCE = {
  over_budget: "With the configured actions added, the page would not stay smaller than the original (or within --max-bytes), so readers get it without them: shorten the actions or remove them",
  duplicate_native_action: "A form on the page already uses the action's endpoint, so core leaves it to that form: fix the form or remove the action",
  unsafe_document_base: "The page's <base href> would lead the configured actions elsewhere",
  no_change: "Core can't make this page's HTML smaller, so it stays as it is, without the configured actions",
  unsafe_document_structure: "Core found no safe place in the page's markup for the configured actions",
};

/** What to do about configured actions that core left out of the page. One that the Markdown has blocks nothing. */
function actionGuidance(report) {
  const left = (report.configuredActions?.entries ?? []).filter(entry => entry.status !== "markdown_only");
  const reasons = new Set(left.map(entry => entry.reason));
  return Object.keys(ACTION_GUIDANCE).filter(code => reasons.has(code)).map(code => `${ACTION_GUIDANCE[code]} [${code}].`);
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
  if (report.configuredActions?.matched > 0 && ["not_smaller", "no_change", "too_large"].includes(reason)) {
    const limit =
      reason === "too_large"
        ? `within --max-bytes${typeof plan?.maxBytes === "number" ? ` (${fmtInt(plan.maxBytes)} bytes)` : ""}`
        : "smaller than the original response";
    const only = isMarkdownOnly(report) ? " This client can only get Markdown, never compact HTML." : "";
    return `Kept original: with the configured actions added, the rewrite would not stay ${limit}, so readers get the original HTML without them.${only} Shorten the actions, or remove them from the --actions file and re-run.`;
  }
  if (reason === "too_large" && typeof plan?.maxBytes === "number") {
    const { maxBytes } = plan;
    const rawLen = report.responseHeaders?.["content-length"];
    const parsedLen = typeof rawLen === "string" && /^\d+$/.test(rawLen) ? Number(rawLen) : null;
    const actualBytes = Number.isSafeInteger(parsedLen) && parsedLen > maxBytes ? parsedLen : null;
    const bytesRead =
      typeof report.decision?.bytesBefore === "number" && report.decision.bytesBefore > maxBytes
        ? report.decision.bytesBefore
        : null;
    const suggested = suggestMaxBytes(actualBytes ?? bytesRead, maxBytes, { exact: actualBytes !== null });
    const cap = fmtInt(maxBytes);
    const size =
      actualBytes !== null
        ? `declared Content-Length (${fmtInt(actualBytes)} bytes) exceeds --max-bytes (${cap} bytes)`
        : bytesRead !== null
          ? `body exceeded --max-bytes (${cap} bytes) after reading ${fmtInt(bytesRead)} bytes`
          : `the page exceeds --max-bytes (${cap} bytes)`;
    const retry =
      suggested !== null
        ? `retry with --max-bytes ${suggested} only if the page is really that large, or leave it unenrolled.`
        : `this exceeds the ${fmtInt(MAX_MAX_BYTES)} byte CLI maximum; leave it unenrolled.`;
    return `Skipped: ${size}; ${retry}`;
  }
  if (reason === "no_change" && isMarkdownOnly(report)) {
    return "Kept original: Markdown would not shrink this page, and a client that is not a named reader never gets compact HTML.";
  }
  return NEXT_ACTIONS[reason] ?? `Skipped by core (${reason ?? "unknown"}): verify the page is public, 200 and text/html, or ${LEAVE}`;
}

export function withSavings(decision) {
  const { bytesBefore, bytesAfter } = decision;
  const known = typeof bytesBefore === "number" && typeof bytesAfter === "number";
  const bytesSaved = known ? bytesBefore - bytesAfter : null;
  const percentSaved = known && bytesBefore > 0 ? Math.round((bytesSaved / bytesBefore) * 1000) / 10 : null;
  return { ...decision, bytesSaved, percentSaved };
}

/** Whether a diagnostic option asks for report.agent. */
const wantsAgent = plan => plan.accept !== undefined || plan.markdownByAccept === true || plan.markdownForReaders === true;

/** The core options that decide what a request may be served. */
const deliveryOptions = plan => ({
  ...(plan.markdown && { markdown: true }),
  ...(plan.markdownForReaders && { markdownForReaders: true }),
  ...(plan.markdownByAccept && { markdownByAccept: true }),
});

/** Whether --markdown implies a local Accept: text/markdown when none was given. */
const implyMarkdownAccept = plan => plan.markdown && (!plan.markdownForReaders || plan.markdownByAccept);

/** Where the local request's Accept header comes from. */
function acceptSource(plan) {
  if (plan.accept !== undefined) return "explicit";
  return implyMarkdownAccept(plan) ? "implied_markdown" : "none";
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
    ...(plan.markdownForReaders && {
      markdownForReaders: true,
      rejectsMarkdown: rejectsMarkdown(request.headers.get("accept")),
    }),
    deliveryMode: delivery.mode,
    allowCompactHtml: delivery.allowCompactHtml,
    allowMarkdown: delivery.allowMarkdown,
    deliveryReason: delivery.reason,
    simulatedRequestHeaders: headerNames,
    acceptSource: acceptSource(plan),
    browserSignalsSimulated: false, // never Sec-Fetch-*, Upgrade-Insecure-Requests, (Sec-)Purpose or Signature-*
  };
}

// --- Configured actions (--actions, or plan.actions in-process)

const wantsActions = plan => plan.actions !== undefined || plan.actionsFile !== undefined;

const noConfiguredActions = () => ({ total: null, matched: null, deliveredHtml: null, deliveredMarkdown: null, entries: [] });

/** What core is told about the page itself, wherever it is called: its URL, and the configured actions when it has any. */
const pageOptions = (plan, { contracts, actions }) => ({
  url: plan.url.href,
  maxBytes: plan.maxBytes,
  ...(plan.pruneResponsiveHidden === false && { pruneResponsiveHidden: false }),
  ...(contracts.length > 0 && { actions }),
});

/** The --actions configuration as given: { config }, or { problem } when it is not JSON. Throws TransportError. */
export async function loadActionsConfig(plan) {
  if (plan.actions !== undefined) return { config: plan.actions };
  const text = await loadActionsFile(plan.actionsFile);
  try {
    return { config: JSON.parse(text) };
  } catch {
    return { problem: "it is not valid JSON" };
  }
}

/** What report.configuredActions says about a configuration before the page is read. */
function describeConfiguredActions({ entries, problem }, total) {
  return {
    ...noConfiguredActions(),
    total,
    matched: problem === null ? entries.filter(x => x.matched).length : null,
    entries: entries.map(({ index, path, endpoint, toolname, matched, field }) => ({
      index, path, endpoint, toolname,
      status: problem !== null ? "refused" : matched ? "not_evaluated" : "not_matched",
      reason: problem !== null ? "invalid_action" : null,
      ...(field !== null && { field }),
    })),
  };
}

/**
 * Read and validate the configured actions into report.configuredActions, before
 * anything is fetched. Returns { configured: { contracts, actions } }, see
 * readConfiguredActions(), or, when the check must stop here, { usage: message } or
 * { error: { code, message } }.
 */
async function loadConfiguredActions(plan, report) {
  if (!wantsActions(plan)) return { configured: { contracts: [], actions: null } };
  let loaded;
  try {
    loaded = await loadActionsConfig(plan);
  } catch (err) {
    if (err instanceof TransportError) return { error: { code: err.code, message: err.message } };
    throw err;
  }
  const { config, problem } = loaded;
  if (plan.mode === "file" && Array.isArray(config) && config.length > 0 && (plan.urlGiven !== true || isPlaceholderHost(plan.url))) {
    return { usage: "--actions with --file needs --url with the page's real address, which the actions belong to" };
  }
  const read = problem === undefined ? readConfiguredActions(config, { url: plan.url }) : { problem, entries: [] };
  report.configuredActions = describeConfiguredActions(read, Array.isArray(config) ? config.length : null);
  if (read.problem === null) return { configured: read };
  const position = read.entries.length > 0 ? " (positions count from 0)" : "";
  return { error: { code: "invalid_actions_config", message: `the --actions configuration is refused: ${read.problem}${position}` } };
}

/** An info finding when a configuration has nothing for this path, so that a page without any action is no surprise. */
function noMatchFindings(report) {
  const { total, matched } = report.configuredActions ?? {};
  if (!(total > 0) || matched !== 0) return [];
  return [{
    code: "configured_actions_no_match",
    severity: "info",
    message: `The --actions file has ${total} action${total === 1 ? "" : "s"}, but none for this exact path (${report.target.path}), so nothing was added to the page.`,
  }];
}

const isMarkdownOnly = report => report.agent?.deliveryMode === "markdown_only";

/**
 * Record what became of the configured actions: `html` and `markdown` have a
 * reason or null for each one, and `markdown` is undefined when none was served.
 * `left` is core's own account of the compact HTML, which says why it left some out.
 * The counts are what each format has. An entry is about the client that was
 * simulated, so the HTML can't fail one for a client that never gets it.
 */
function recordDelivery(report, left, html, markdown) {
  const summary = report.configuredActions;
  if (!summary || html === undefined) return;
  const delivered = problems => problems.filter(problem => problem === null).length;
  summary.deliveredHtml = delivered(html);
  summary.deliveredMarkdown = markdown === undefined ? null : delivered(markdown);
  // Core leaves out some of them only for a form of the page's own.
  const cause = left === null || left.applied === left.configured ? null : left.applied > 0 ? "duplicate_native_action" : left.reason;
  summary.entries.filter(x => x.status !== "not_matched").forEach((entry, i) => {
    const inMarkdown = markdown?.[i] ?? null;
    const reason = markdown !== undefined && isMarkdownOnly(report) ? inMarkdown : (html[i] && cause) ?? html[i] ?? inMarkdown;
    const onlyMarkdown = markdown !== undefined && inMarkdown === null;
    Object.assign(entry, { status: reason === null ? "delivered" : onlyMarkdown ? "markdown_only" : "not_delivered", reason });
  });
}

/**
 * Fill in report.actionAvailability: how early in the page that is served each
 * configured or expected action is complete. It only describes the page and never
 * changes the verdict, so a failure here leaves it null.
 */
function recordAvailability(report, { analysis, problems, output, format }) {
  const entries = (report.configuredActions?.entries ?? []).filter(entry => entry.status !== "not_matched");
  const assertions = report.assertions.filter(a => a.kind === "expect-action");
  const servedBytes = report.decision.bytesAfter;
  let located;
  try {
    const byteOffset = servedBytes - Buffer.byteLength(output, "utf8"); // of a BOM, which decoding dropped
    located = locateActions({ analysis, output, format, problems: problems ?? [], assertions, byteOffset });
  } catch {
    return;
  }
  if (located.configured.length !== entries.length || located.expected.length !== assertions.length) return;
  const configured = located.configured.map((found, i) => {
    const { index, endpoint, status, reason } = entries[i];
    // Core's own account says more than that the action is missing.
    const useReason = found.status === "unavailable" && status === "not_delivered" && reason && !(format === "markdown" && reason.startsWith("html_"));
    const cause = useReason ? reason : found.reason;
    return { source: "configured", index, target: endpoint, ...found, reason: cause };
  });
  const expected = located.expected.flatMap((found, index) => (found === null ? [] : [{ source: "expect-action", index, target: assertions[index].target, ...found }]));
  const actions = [...configured, ...expected];
  report.actionAvailability = {
    format,
    servedBytes,
    total: actions.length,
    completeWithin: Object.fromEntries(ACTION_WINDOWS.map(window => [window, actions.filter(x => x.within[window] === true).length])),
    actions,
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
    ...(wantsActions(plan) && { configuredActions: noConfiguredActions() }), // filled in by check()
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
  for (const entry of report.configuredActions?.entries ?? []) {
    if (entry.status === "not_evaluated") entry.reason ??= report.error?.code ?? report.decision?.reason ?? null;
  }
  return report;
}

/**
 * What core gives a reader that does not ask for Markdown, for the same response:
 * its status and headers matter too, such as a charset that makes added text longer.
 * Returns { html, bytes, actions }, where `actions` is core's account of the
 * configured ones. The page is the original when core leaves it as it is.
 */
async function serveHtml(report, { plan, paths, response, originalBytes, originalHtml, page }) {
  // A client that only gets Markdown has no HTML of its own to compare with.
  const userAgent = isMarkdownOnly(report) ? DEFAULT_USER_AGENT : plan.userAgent;
  const request = new Request(plan.url.href, { method: "GET", headers: { "user-agent": userAgent } });
  const { status, statusText, headers } = response;
  const original = new Response(originalBytes, { status, statusText, headers });
  let actions = null;
  const onActions = snapshot => {
    actions = snapshot;
  };
  const result = await core.optimize(request, original, paths, { ...page, markdown: false, onActions });
  if (result === original) return { html: originalHtml, bytes: originalBytes.byteLength, actions };
  const out = new Uint8Array(await result.arrayBuffer()); // with a leading BOM, which decoding drops
  return { html: new TextDecoder("utf-8").decode(out), bytes: out.byteLength, actions };
}

/**
 * Fill in report.markdown for a real rewrite and return { compactHtml, htmlActions }:
 * the compact HTML, which is the served page itself unless that is Markdown, and
 * core's account of the configured actions in it.
 */
async function compareMarkdown(report, { served, output, htmlActions, request, ...input }) {
  const { decision } = report;
  const { originalHtml, page, plan } = input;
  let compactHtml = output;
  let htmlBytesAfter = decision.bytesAfter;
  if (served) ({ html: compactHtml, bytes: htmlBytesAfter, actions: htmlActions } = await serveHtml(report, input));
  let fallbackReason = null;
  if (!served) {
    const { markdown, reason, declaredActions } = inspectMarkdown(compactHtml, { ...page, originalHtml });
    // Only --accept can turn Markdown down for a reader; then nothing failed.
    const declinedByAccept = plan.markdownForReaders
      ? rejectsMarkdown(request.headers.get("accept"))
      : report.agent?.prefersMarkdown === false;
    if (declinedByAccept) fallbackReason = "markdown_not_preferred";
    else if (markdown === null) fallbackReason = reason;
    else if (Buffer.byteLength(markdown, "utf8") >= htmlBytesAfter) fallbackReason = "not_smaller";
    // Core never serves Markdown in place of HTML with configured actions that the Markdown lacks.
    else if (page.actions && declaredActions?.applied === 0) fallbackReason = declaredActions.reason ?? "actions_not_in_markdown";
    else fallbackReason = "not_served";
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
  return { compactHtml, htmlActions };
}

/**
 * Run the check described by `plan`. Returns { report, transformedOutput }: the
 * rewritten page, which is compact HTML, or Markdown under --markdown.
 */
export async function check(plan, io = {}) {
  const report = baseReport(plan);
  const pathname = plan.url.pathname;
  const paths = [pathname];
  const accept = plan.accept ?? (implyMarkdownAccept(plan) ? "text/markdown" : null);
  // Read by core only: fetchTarget() still sends just the User-Agent.
  const localHeaders = { "user-agent": plan.userAgent, ...(accept !== null && { accept }) };
  const request = new Request(plan.url.href, { method: "GET", headers: localHeaders });
  if (wantsAgent(plan)) report.agent = agentReport(request, paths, plan, Object.keys(localHeaders));

  // Before any input is read: a configuration that is refused never causes a request.
  const { configured, usage, error } = await loadConfiguredActions(plan, report);
  if (usage !== undefined) return { report: usageReport(usage), transformedOutput: null };
  if (error !== undefined) {
    report.error = error;
    report.assertions = unevaluatedAssertions(plan.assertions, "not evaluated: input error", plan.url.href);
    return { report: finish(report, "error"), transformedOutput: null };
  }
  const page = pageOptions(plan, configured);
  report.findings = noMatchFindings(report);
  // It stays null unless a rewritten page is served.
  if (configured.contracts.length > 0 || plan.assertions?.expectAction?.length > 0) report.actionAvailability = null;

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
        ? {
            code: err.code,
            message: err.message,
            ...(typeof err.maxBytes === "number" && { maxBytes: err.maxBytes }),
            ...(typeof err.actualBytes === "number" && { actualBytes: err.actualBytes }),
            ...(typeof err.bytesRead === "number" && { bytesRead: err.bytesRead }),
            ...(typeof err.suggestedMaxBytes === "number" && { suggestedMaxBytes: err.suggestedMaxBytes }),
          }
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
  let htmlActions = null; // what core says became of the configured actions in the page it serves, then in the compact HTML
  const onActions = snapshot => {
    htmlActions = snapshot;
  };
  let result;
  try {
    result = await core.optimize(request, response, paths, {
      ...page,
      ...deliveryOptions(plan),
      onDecision,
      onActions,
    });
  } catch {
    result = response;
  }
  const rewritten = result !== response;
  if (!rewritten && coreDecision?.outcome === "bypass") {
    // Capture independent response problems before release cancels the body.
    // Retain the primary reason, including a refusal on the request side.
    const reasons = new Set([coreDecision.reason, ...responseBlockers(response, plan.maxBytes)]);
    if (reasons.size > 1) coreDecision.blockers = [...reasons];
  }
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
    const isTooLarge = coreDecision.reason === "too_large" || coreDecision.blockers?.includes("too_large");
    decision = {
      outcome: String(coreDecision.outcome ?? "unknown"),
      reason: String(coreDecision.reason ?? "unspecified"),
      ...(coreDecision.blockers && { blockers: coreDecision.blockers }),
      ...(isTooLarge && { maxBytes: plan.maxBytes }),
      bytesBefore: typeof coreDecision.bytesBefore === "number" ? coreDecision.bytesBefore : null,
      bytesAfter: typeof coreDecision.bytesAfter === "number" ? coreDecision.bytesAfter : null,
      ...(coreDecision.format === "markdown" && coreDecision.omittedForms > 0 && { omittedForms: coreDecision.omittedForms }),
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
  let htmlAnalysis;
  try {
    let transformedHtml = transformedOutput;
    if (plan.markdown) {
      report.decision.format = markdownServed ? "markdown" : "html";
      ({ compactHtml: transformedHtml, htmlActions } = await compareMarkdown(report, {
        served: markdownServed, output: transformedOutput, htmlActions, request, plan, paths, response, originalBytes, originalHtml, page,
      }));
    }
    const input = { assertions: plan.assertions, baseUrl: plan.url.href };
    htmlAnalysis = analyzeHtml({
      originalHtml,
      transformedHtml,
      ...input,
      configuredActions: configured.contracts,
      coreAppliedHtml: htmlActions ? htmlActions.applied > 0 : undefined,
      pruneResponsiveHidden: plan.pruneResponsiveHidden,
    });
    analysis = htmlAnalysis;
    recordDelivery(report, htmlActions, analysis.configuredActions);
    if (plan.markdown) analysis = withMarkdown(analysis, report, markdownServed ? transformedOutput : null, input);
    if (markdownServed) recordDelivery(report, htmlActions, analysis.configuredActions, analysis.configuredInMarkdown);
  } catch {
    report.error = { code: "analysis_error", message: "analysis failed" };
    return { report: finish(report, "error"), transformedOutput };
  }
  report.optimizedHeaders = extractSafeHeaders(result.headers);
  report.assertions = Array.isArray(analysis?.assertions) ? analysis.assertions : [];
  report.findings.push(...(Array.isArray(analysis?.findings) ? analysis.findings : []));
  report.actions = analysis?.actions ?? null;
  report.removedAssets = analysis?.removedAssets ?? null;
  report.stats = analysis?.stats ?? null;
  if (htmlAnalysis.questions) report.questions = htmlAnalysis.questions;
  if (report.actionAvailability === null) recordAvailability(report, {
    analysis: htmlAnalysis,
    problems: markdownServed ? analysis.configuredInMarkdown : analysis.configuredActions,
    output: transformedOutput,
    format: markdownServed ? "markdown" : "html",
  });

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
 * `findings` once the Markdown is known to be served. A configured action that only
 * the HTML lacks blocks nothing then: it is no concern of a client that never gets
 * HTML, and something to review for a reader, which may not ask for Markdown.
 */
function withoutHtmlOnlyMisses(findings, analysis, inMarkdown, report) {
  const missing = (analysis.configuredActions ?? []).flatMap((problem, i) => (problem === null ? [] : [i])); // one finding for each, in order
  const entries = (report.configuredActions?.entries ?? []).filter(x => x.status !== "not_matched");
  return findings.flatMap(f => {
    if (f.code !== "configured_action_not_delivered") return [f];
    const i = missing.shift();
    if (isMarkdownOnly(report)) return [];
    if (inMarkdown[i] !== null) return [f];
    const { endpoint, reason } = entries[i];
    return [{
      code: "configured_action_html_unavailable",
      severity: "review",
      message: `Markdown delivers configured action ${endpoint}, but the HTML a reader gets without Accept: text/markdown does not (${reason}).`,
    }];
  });
}

/**
 * Apply --markdown to an analyzeHtml() result. `markdown` is the served
 * Markdown, or null when the reader gets compact HTML after all.
 */
function withMarkdown(analysis, report, markdown, input) {
  const markdownOnly = isMarkdownOnly(report);
  let findings = [...analysis.findings];
  if (markdown === null) {
    const { matched, deliveredHtml } = report.configuredActions ?? {};
    const configured = matched > 0 ? ` The compact HTML has ${deliveredHtml === matched ? "all" : `${deliveredHtml} of ${matched}`} configured actions for this path.` : "";
    findings.push({
      code: "markdown_fallback_to_html",
      severity: "review",
      message:
        (report.markdown.fallbackReason === "markdown_not_preferred"
          ? report.agent?.markdownForReaders
            ? "The reader's Accept refuses Markdown or is malformed, so it gets compact HTML."
            : "The reader's Accept does not prefer Markdown, so it gets compact HTML."
          : `Markdown conversion fell back to compact HTML (${report.markdown.fallbackReason}).`) + configured,
    });
    return { ...analysis, findings };
  }
  const compared = compareMarkdownActions({ analysis, markdown });
  const { omittedForms, omissions, assertions: actions } = compared;
  findings = withoutHtmlOnlyMisses(findings, analysis, compared.configuredActions, report);
  findings.push(...(compared.findings ?? []));
  if (actions.some(a => a.ok) && !findings.some(f => f.code === STRUCTURAL_CHECK_ONLY.code)) findings.push({ ...STRUCTURAL_CHECK_ONLY });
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
  return {
    ...analysis,
    status: "pass",
    findings,
    assertions: [...markdownAssertions, ...structural, ...actions],
    configuredInMarkdown: compared.configuredActions,
  };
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

function writeUsageError(message, asJson, { stdout, stderr }) {
  if (asJson) stdout.write(formatJson(usageReport(message)));
  else stderr.write(`marque check: usage error: ${sanitize(message)}\nRun \`marque check --help\` for usage.\n`);
  return EXIT_CODES.usage;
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
    return writeUsageError(message, wantsJson, { stdout, stderr });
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
  if (report.verdict === "usage") return writeUsageError(report.error.message, wantsJson, { stdout, stderr });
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

/** Load each subcommand only when requested. Default to `check`. */
export async function runCli(argv, io = {}) {
  if (argv[0] === "experiment") {
    const { runExperiment } = await import("./experiment.mjs");
    return runExperiment(argv.slice(1), io);
  }
  if (argv[0] === "rehearse") {
    const { runRehearse } = await import("./rehearse.mjs");
    return runRehearse(argv.slice(1), io);
  }
  if (argv[0] === "audit") {
    const { runAudit } = await import("./audit.mjs");
    return runAudit(argv.slice(1), io);
  }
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
