#!/usr/bin/env node
// `marque audit`: run `marque check` over a list of URLs, a sitemap or a local
// static build, then rank the pages by what they save and list the exact paths
// that passed.
//
// Every page goes through check() in check.mjs, so policy, rewriting and analysis
// are the same as for a single page. This module only reads the list of pages,
// limits how many run at once and adds up the results. Read-only: at most one GET
// for each page and one for a sitemap, redirects never followed. Reports hold
// pathnames, counts and fixed codes, never an origin, query, header value, file
// name, page content or upstream error text.
import { realpathSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodeEntities } from "../core/html.mjs";
import { DEFAULT_MAX_BYTES } from "../core/policy.mjs";
import { isActionSite, readConfiguredActions, redactUrlPath } from "./analyze.mjs";
import {
  DEFAULT_TIMEOUT_MS, DEFAULT_USER_AGENT, EXIT_CODES, UsageError, buildPlan, check, loadActionsConfig, parseArgs, parseIntStrict, withSavings,
} from "./check.mjs";
import { change, clean, fmtInt, formatJson, plural, reviewsOf, sanitize, section, table, wrap } from "./format.mjs";
import { DEFAULT_FILE_URL, TransportError, fetchText, loadTextFile, parseTargetUrl, readTextStream, suggestMaxBytes } from "./transport.mjs";

export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 8;
export const DEFAULT_MAX_URLS = 50;
export const MAX_MAX_URLS = 200;
export const MAX_URL_LIST_BYTES = 1024 * 1024;
export const MAX_SITEMAP_BYTES = 10 * 1024 * 1024;
export const MAX_DIR_ENTRIES = 100_000;

const MAX_URL_LENGTH = 8192;
const MAX_TAG_LENGTH = 8192;
const MAX_HUMAN_FINDINGS = 8;
const TOOL = "marque audit";
const SCHEMA_VERSION = 1;

export const AUDIT_HELP = `Usage:
  marque audit --urls <file|-> [options]
  marque audit --sitemap <url-or-file> [options]
  marque audit --dir <path> --public [--url-origin <origin>] [options]
  marque audit --help

Runs marque check on many pages and lists the exact paths that passed, ready to
enroll. Read-only: one GET per page carrying only a User-Agent, redirects are
never followed.

Input (exactly one):
  --urls <file|->      Text file, or - for stdin: one http(s) URL per line. Blank
                       lines and lines starting with # are ignored
  --sitemap <source>   XML sitemap, as an http(s) URL or a local file. A fetched
                       one may only list its own origin. Sitemap indexes are refused
  --dir <path>         Local static build: checks its *.html files, fetches nothing
  --public             (dir, required) Simulate Cache-Control: public, max-age=300
  --url-origin <origin>
                       (dir) The site's public origin, e.g. https://example.com
                       (needed with --actions, never fetched)

Options:
  --markdown           Also check the Markdown a reader can ask for
  --markdown-for-readers
                       With --markdown, serve Markdown to named readers even
                       without Accept: text/markdown
  --markdown-by-accept With --markdown, also for clients that are not named readers
  --actions <file>     JSON array of the site's configured actions
  --no-prune-responsive-hidden
                       Keep responsive copies hidden by width @media
                       display:none rules (disable desktop pruning)
  --user-agent <ua>    Reader User-Agent (default "${DEFAULT_USER_AGENT}")
  --concurrency <n>    Pages checked at once, 1..${MAX_CONCURRENCY} (default ${DEFAULT_CONCURRENCY})
  --max-urls <n>       Pages checked in total, 1..${MAX_MAX_URLS} (default ${DEFAULT_MAX_URLS})
  --timeout-ms <ms>    Limit per request (default ${DEFAULT_TIMEOUT_MS})
  --max-bytes <n>      Max bytes per page (default ${DEFAULT_MAX_BYTES})
  --json               JSON report on stdout
  --emit-paths         Only the JSON array of passing paths on stdout, with a
                       one-line summary on stderr (--json always includes it)
  -h, --help           Show this help

Exit codes:
  0  at least one page passed and none failed with an error
  1, 2, 3  no page passed: some were blocked (1), else some need review (2),
           else all were bypassed (3)
  4  a page or the input failed with an error (passing paths are still listed)
  5  usage

Examples:
  marque audit --sitemap https://www.example.com/sitemap.xml --markdown
  marque audit --dir ./dist --public --url-origin https://www.example.com --json
`;

// ---------------------------------------------------------------------------
// Arguments

const VALUE_OPTIONS = new Set([
  "urls", "sitemap", "dir", "url-origin", "actions", "user-agent", "concurrency", "max-urls", "timeout-ms", "max-bytes",
]);
const FLAG_OPTIONS = new Set([
  "public", "markdown", "markdown-for-readers", "markdown-by-accept", "no-prune-responsive-hidden", "json", "emit-paths", "help",
]);

function parseOptions(argv) {
  const values = new Map();
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === "-h") {
      flags.add("help");
      continue;
    }
    const [, name, inline] = /^--([a-z-]+)(?:=([^]*))?$/.exec(arg) ?? [];
    if (FLAG_OPTIONS.has(name)) {
      if (inline !== undefined) throw new UsageError(`--${name} takes no value`);
      flags.add(name);
    } else if (VALUE_OPTIONS.has(name)) {
      if (values.has(name)) throw new UsageError(`--${name} given more than once`);
      const value = inline ?? argv[++i];
      if (value === undefined || String(value).trim() === "") throw new UsageError(`--${name} requires a value`);
      values.set(name, String(value));
    } else if (arg.startsWith("-")) {
      throw new UsageError("unknown option");
    } else {
      throw new UsageError("unexpected argument: give the pages with --urls, --sitemap or --dir");
    }
  }
  return { values, flags };
}

/** The --url-origin value as a URL. The value is never echoed. */
function parseOrigin(raw) {
  const { url, error } = parseTargetUrl(raw);
  if (error) throw new UsageError(`--url-origin: ${error}`);
  if (url.pathname !== "/" || /[?#]/.test(raw)) throw new UsageError("--url-origin must be only an origin, such as https://example.com");
  return url;
}

/** `--sitemap` as { url } to fetch or { file } to read. */
function parseSitemapSource(raw) {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return { file: raw };
  const { url, error } = parseTargetUrl(raw);
  if (error) throw new UsageError(`--sitemap: ${error}`);
  return { url };
}

function buildAuditPlan({ values, flags }) {
  const sources = ["urls", "sitemap", "dir"].filter(name => values.has(name));
  if (sources.length !== 1) throw new UsageError("give exactly one of --urls, --sitemap or --dir");
  const [mode] = sources;
  const origin = values.has("url-origin") ? parseOrigin(values.get("url-origin")) : null;
  if (mode !== "dir") {
    if (flags.has("public")) throw new UsageError("--public is only allowed with --dir (a live URL is never simulated)");
    if (origin) throw new UsageError("--url-origin is only allowed with --dir");
  } else {
    if (!flags.has("public")) throw new UsageError("--dir needs --public: local files are not public HTTP responses, so the audit has to simulate one");
    if (values.has("actions") && (origin === null || !isActionSite(origin))) {
      throw new UsageError("--actions with --dir needs --url-origin with the site's real https origin, which the actions belong to (http only on a loopback host)");
    }
  }
  const integer = (name, fallback, max) => (values.has(name) ? parseIntStrict(values.get(name), name, 1, max) : fallback);

  // `marque check` validates the options both commands share, and gives them the same defaults.
  const base = origin ?? new URL("/", DEFAULT_FILE_URL);
  const args = mode === "dir" ? ["--file=page.html", "--public", `--url=${base.href}`] : [base.href];
  for (const name of ["user-agent", "timeout-ms", "max-bytes"]) if (values.has(name)) args.push(`--${name}=${values.get(name)}`);
  for (const name of ["markdown", "markdown-for-readers", "markdown-by-accept", "no-prune-responsive-hidden"]) if (flags.has(name)) args.push(`--${name}`);
  return {
    mode,
    source: mode === "sitemap" ? parseSitemapSource(values.get("sitemap")) : values.get(mode),
    base,
    page: buildPlan(parseArgs(args)),
    actionsFile: values.get("actions"),
    concurrency: integer("concurrency", DEFAULT_CONCURRENCY, MAX_CONCURRENCY),
    maxUrls: integer("max-urls", DEFAULT_MAX_URLS, MAX_MAX_URLS),
    json: flags.has("json"),
    emitPaths: flags.has("emit-paths"),
  };
}

// ---------------------------------------------------------------------------
// Input: every reader returns { pages: [{ url, file? }], input, unchecked }. `input`
// says how many entries were found and why some were left out, and `unchecked` is a
// Set of the paths left out by --max-urls.

const newInput = () => ({
  found: 0,
  audited: 0,
  overLimit: 0,
  duplicates: 0,
  skipped: { query: 0, fragment: 0, crossOrigin: 0, invalid: 0, errorPages: 0, symlinks: 0 },
  origins: 0,
});

/** Parse one listed URL. Returns { url } or { error } with a message that never repeats it. */
function parseListedUrl(raw) {
  if (raw.length > MAX_URL_LENGTH) return { error: "URL is too long" };
  if (/[\s\u0000-\u001f\u007f-\u009f]/.test(raw)) return { error: "URL contains whitespace or control characters" };
  return parseTargetUrl(raw);
}

/**
 * Choose the pages to audit from listed URLs, in order. Core only rewrites
 * a path without a query string, so those entries are counted, not requested.
 * With `onInvalid` a URL that can't be used is reported there, else it is counted.
 */
function selectUrls(entries, { maxUrls, origin = null, onInvalid }) {
  const input = newInput();
  const seen = new Set();
  const origins = new Set();
  const unchecked = new Set();
  const pages = [];
  for (const { raw, line } of entries) {
    input.found++;
    const { url, error } = parseListedUrl(raw);
    if (error) {
      onInvalid?.(error, line);
      input.skipped.invalid++;
    } else if (origin !== null && url.origin !== origin) input.skipped.crossOrigin++;
    else if (raw.split("#")[0].includes("?")) input.skipped.query++;
    else if (raw.includes("#")) input.skipped.fragment++;
    else if (seen.has(url.href)) input.duplicates++;
    else {
      seen.add(url.href);
      origins.add(url.origin);
      if (pages.length < maxUrls) pages.push({ url });
      else {
        input.overLimit++;
        unchecked.add(url.pathname);
      }
    }
  }
  input.audited = pages.length;
  input.origins = origins.size;
  return { pages, input, unchecked };
}

async function readUrlList(plan, io) {
  const options = { prefix: "url_list", label: "--urls", maxBytes: MAX_URL_LIST_BYTES };
  const text = plan.source === "-" ? await readTextStream(io.stdin ?? process.stdin, options) : await loadTextFile(plan.source, options);
  const entries = text
    .split(/\r\n|\r|\n/)
    .map((line, i) => ({ raw: line.trim(), line: i + 1 }))
    .filter(({ raw }) => raw !== "" && !raw.startsWith("#"));
  return selectUrls(entries, {
    maxUrls: plan.maxUrls,
    onInvalid: (error, line) => {
      throw new TransportError("invalid_url_list", `--urls line ${line}: ${error}`);
    },
  });
}

const TAG = /^<(\/?)([A-Za-z_][\w.:-]*)(?:\s+[^\s=<>"'/]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>/;

/**
 * The text of every <loc> directly inside <urlset><url>, in one pass over the
 * sitemap. Not a general XML parser: it accepts only what a sitemap needs, and
 * refuses a DTD, so no entity can expand or name another resource. <loc> elements
 * of extensions, such as <image:loc>, are left out.
 * @param {string} text
 * @returns {string[]}
 */
export function parseSitemap(text) {
  const malformed = () => new TransportError("sitemap_invalid", "the sitemap is not well-formed XML");
  const after = (mark, from) => {
    const at = text.indexOf(mark, from);
    if (at === -1) throw malformed();
    return at + mark.length;
  };
  const locs = [];
  const open = [];
  let prefix = null; // of the root element, null until it opens
  let loc = null; // text of the <loc> being read
  let at = 0;
  for (;;) {
    const lt = text.indexOf("<", at);
    const chunk = text.slice(at, lt === -1 ? text.length : lt);
    if (loc !== null) loc += decodeEntities(chunk);
    else if (open.length === 0 && chunk.trim() !== "") throw malformed();
    if (lt === -1) break;
    if (text.startsWith("<!--", lt)) at = after("-->", lt + 4);
    else if (text.startsWith("<?", lt)) at = after("?>", lt + 2);
    else if (text.startsWith("<![CDATA[", lt) && open.length > 0) {
      at = after("]]>", lt + 9);
      if (loc !== null) loc += text.slice(lt + 9, at - 3);
    } else if (text.startsWith("<!", lt)) {
      throw new TransportError("sitemap_invalid", "the sitemap has a DOCTYPE or other declaration, which is not supported");
    } else {
      const [tag, closing, name, empty] = TAG.exec(text.slice(lt, lt + MAX_TAG_LENGTH)) ?? [];
      if (tag === undefined || loc !== null && !closing) throw malformed();
      at = lt + tag.length;
      if (closing) {
        if (empty || open.pop() !== name) throw malformed();
        if (loc !== null) locs.push(loc.trim());
        loc = null;
        continue;
      }
      if (open.length === 0) {
        if (prefix !== null) throw malformed(); // a second root
        prefix = name.slice(0, name.lastIndexOf(":") + 1);
        const root = name.slice(prefix.length);
        if (root === "sitemapindex") {
          throw new TransportError("sitemap_index", "this is a sitemap index, and the sitemaps it lists are not followed; audit one of them instead");
        }
        if (root !== "urlset") throw new TransportError("sitemap_invalid", "the document is not a sitemap: its root element is not urlset");
      }
      if (empty) continue;
      open.push(name);
      if (open.length === 3 && open[1] === `${prefix}url` && name === `${prefix}loc`) loc = "";
    }
  }
  if (prefix === null || open.length > 0) throw malformed();
  return locs;
}

async function readSitemap(plan, io) {
  const { url, file } = plan.source;
  const options = { prefix: "sitemap", label: "--sitemap", maxBytes: MAX_SITEMAP_BYTES };
  const { userAgent, timeoutMs } = plan.page;
  const text = url ? await fetchText(url, { ...options, label: "the sitemap", userAgent, timeoutMs, fetch: io.fetch }) : await loadTextFile(file, options);
  return selectUrls(parseSitemap(text).map(raw => ({ raw })), { maxUrls: plan.maxUrls, origin: url ? url.origin : null });
}

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The *.html files of a static build as [{ file, path }], in path order. A path is
 * what the static and Vercel adapters enroll the file as: "/" is index.html, and
 * "/a" is a/index.html, else a.html. Symlinks are never followed; dot folders,
 * node_modules, _next, which holds Next.js assets, and _marque, which holds Marque's
 * own output, are left out.
 */
const SKIPPED_FOLDER = /^(?:\..*|node_modules|_next|_marque)$/is;
/** Pages that hosts and Next.js send with an error status, never as a public 200. */
const ERROR_PAGE = /^(?:404|500|_error|_not-found)$/;

async function listHtmlFiles(root, input) {
  const found = new Map();
  const folders = [[]];
  let entries = 0;
  while (folders.length > 0) {
    const parts = folders.pop();
    let items;
    try {
      items = await readdir(join(root, ...parts), { withFileTypes: true });
    } catch (err) {
      const at = parts.length === 0 ? "--dir" : "a folder in --dir";
      if (err?.code === "ENOENT") throw new TransportError("dir_not_found", `${at} was not found`);
      if (err?.code === "ENOTDIR") throw new TransportError("dir_not_directory", `${at} is not a directory`);
      throw new TransportError("dir_read_error", `${at} could not be read`);
    }
    entries += items.length;
    if (entries > MAX_DIR_ENTRIES) throw new TransportError("dir_too_large", `--dir has more than ${MAX_DIR_ENTRIES} entries`);
    for (const item of items) {
      const { name } = item;
      if (item.isDirectory()) {
        if (!SKIPPED_FOLDER.test(name)) folders.push([...parts, name]);
        continue;
      }
      if (item.isSymbolicLink()) input.skipped.symlinks++;
      if (!item.isFile() || !name.endsWith(".html") || name.startsWith(".")) continue;
      input.found++;
      const isIndex = name === "index.html";
      const segments = isIndex ? parts : [...parts, name.slice(0, -".html".length)];
      if (ERROR_PAGE.test(segments.at(-1) ?? "")) {
        input.skipped.errorPages++;
        continue;
      }
      const path = `/${segments.join("/")}`;
      if (found.has(path)) input.duplicates++;
      if (isIndex || !found.has(path)) found.set(path, { path, file: join(root, ...parts, name) });
    }
  }
  return [...found.values()].sort((a, b) => byCodeUnit(a.path, b.path));
}

async function readDir(plan) {
  const input = newInput();
  const files = await listHtmlFiles(plan.source, input);
  const pages = files.slice(0, plan.maxUrls).map(({ path, file }) => {
    const url = new URL(plan.base);
    // The setter escapes the rest, but reads "%" and "\" as syntax and drops tabs and newlines.
    url.pathname = path.replace(/[%\\\u0000-\u001f]/g, encodeURIComponent);
    return { url, file };
  });
  Object.assign(input, { audited: pages.length, overLimit: files.length - pages.length, origins: files.length > 0 ? 1 : 0 });
  return { pages, input, unchecked: new Set() }; // one site, and each path once
}

const READERS = { urls: readUrlList, sitemap: readSitemap, dir: readDir };

// ---------------------------------------------------------------------------
// Configured actions

/** No action can have this path as its endpoint in practice, so only the file itself can be refused for it. */
const ACTIONS_PROBE = new URL("/.marque-audit-probe", DEFAULT_FILE_URL);

/** The --actions configuration, read and validated once, before any request. */
async function loadActions(actionsFile) {
  if (actionsFile === undefined) return undefined;
  const { config, problem } = await loadActionsConfig({ actionsFile });
  const refused = problem ?? readConfiguredActions(config, { url: ACTIONS_PROBE }).problem;
  if (refused === null) return config;
  throw new TransportError("invalid_actions_config", `the --actions configuration is refused: ${refused}`);
}

/** Why a configuration that was valid for the site as a whole was refused for this page. */
function refusedActionsCode(url, actions) {
  if (actions.some(({ endpoint }) => endpoint === url.pathname)) return "page_is_action_endpoint";
  return isActionSite(url) ? "invalid_actions_config" : "actions_need_https";
}

/** How many actions are configured, and the positions, from 0, of those for a page that was not audited. */
function matchActions(actions, pages) {
  const audited = new Set(pages.map(({ url }) => url.pathname));
  return { total: actions.length, unmatched: actions.flatMap(({ path }, i) => (audited.has(path) ? [] : [i])) };
}

// ---------------------------------------------------------------------------
// Audit

/** Run `task` on every item, at most `limit` at once. Results keep the order of the items. */
async function mapLimit(items, limit, task) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await task(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const VERDICTS = ["pass", "review", "blocked", "bypass", "error"];

const savings = (bytesBefore, after) => {
  const { bytesAfter, bytesSaved, percentSaved } = withSavings({ bytesBefore, bytesAfter: after });
  return { bytesAfter, bytesSaved, percentSaved };
};

/** What the audit keeps of one `marque check` report: codes and counts only. */
function summarizePage(path, report, { markdown, maxBytes }) {
  const verdict = VERDICTS.includes(report.verdict) ? report.verdict : "error";
  const rewritten = verdict === "pass" || verdict === "review" || verdict === "blocked";
  const bytesBefore = report.decision?.bytesBefore ?? null;
  const findings = new Map();
  for (const { code, severity } of report.findings ?? []) findings.set(`${severity} ${code}`, { code, severity });
  const top = report.findings?.find(f => f.severity === "block") ?? reviewsOf(report)[0];
  const { matched, deliveredHtml, deliveredMarkdown } = report.configuredActions ?? {};
  const isTooLarge =
    report.error?.code === "body_too_large" ||
    report.decision?.reason === "too_large" ||
    report.decision?.blockers?.includes("too_large");
  let tooLarge = null;
  if (isTooLarge && typeof maxBytes === "number") {
    const rawLen = report.responseHeaders?.["content-length"];
    const parsedLen = typeof rawLen === "string" && /^\d+$/.test(rawLen) ? Number(rawLen) : null;
    const actualBytes =
      typeof report.error?.actualBytes === "number"
        ? report.error.actualBytes
        : Number.isSafeInteger(parsedLen) && parsedLen > maxBytes
          ? parsedLen
          : null;
    const bytesRead =
      typeof report.error?.bytesRead === "number"
        ? report.error.bytesRead
        : report.decision?.reason === "too_large" && typeof bytesBefore === "number" && bytesBefore > maxBytes
          ? bytesBefore
          : null;
    const suggestedMaxBytes =
      typeof report.error?.suggestedMaxBytes === "number"
        ? report.error.suggestedMaxBytes
        : suggestMaxBytes(actualBytes ?? bytesRead, maxBytes, { exact: actualBytes !== null });
    tooLarge = {
      maxBytes,
      ...(actualBytes !== null && { actualBytes }),
      ...(bytesRead !== null && { bytesRead }),
      ...(suggestedMaxBytes !== null && { suggestedMaxBytes }),
    };
  }
  return {
    path,
    verdict,
    status: report.status ?? null,
    reason: rewritten ? null : (report.error?.code ?? report.decision?.reason ?? "unknown"),
    ...(report.decision?.blockers && { blockers: report.decision.blockers }),
    ...(tooLarge && { tooLarge }),
    topFinding: top?.code ?? null,
    bytesBefore,
    html: rewritten ? savings(bytesBefore, markdown ? report.markdown.htmlBytesAfter : report.decision.bytesAfter) : null,
    ...(markdown && {
      markdown: {
        served: rewritten && report.markdown.served,
        fallbackReason: report.markdown?.fallbackReason ?? null,
        ...savings(bytesBefore, rewritten ? report.markdown.bytesAfter : null),
      },
    }),
    ...(report.configuredActions && { configuredActions: { matched, deliveredHtml, deliveredMarkdown } }),
    findings: [...findings.values()],
  };
}

async function auditPage(plan, { url, file }, actions, io) {
  const path = redactUrlPath(url.href);
  const pagePlan = { ...plan.page, url, file, urlGiven: true, ...(actions !== undefined && { actions }) };
  try {
    const { report } = await check(pagePlan, { fetch: io.fetch });
    if (report.error?.code === "invalid_actions_config") report.error.code = refusedActionsCode(url, actions);
    return { url, summary: summarizePage(path, report, plan.page) };
  } catch {
    return { url, summary: summarizePage(path, { verdict: "error", error: { code: "internal_error" } }, plan.page) };
  }
}

/** Bytes saved in the format the reader gets, or -1 without a rewrite. */
const bytesSaved = page => (page.markdown?.served ? page.markdown : page.html)?.bytesSaved ?? -1;

const rankPages = (a, b) =>
  bytesSaved(b) - bytesSaved(a) || VERDICTS.indexOf(a.verdict) - VERDICTS.indexOf(b.verdict) || byCodeUnit(a.path, b.path);

function addUp(pages, format) {
  const counted = pages.filter(page => typeof page[format]?.bytesAfter === "number");
  const sum = pick => counted.reduce((total, page) => total + pick(page), 0);
  return { pages: counted.length, ...withSavings({ bytesBefore: sum(page => page.bytesBefore), bytesAfter: sum(page => page[format].bytesAfter) }) };
}

const totalsOf = (pages, markdown) => ({ html: addUp(pages, "html"), ...(markdown && { markdown: addUp(pages, "markdown") }) });

const SEVERITIES = ["block", "review", "error", "bypass", "info"];

/** Findings, bypass reasons and error codes by how many pages have them; info findings, which change no verdict, go last. */
function countFindings(pages) {
  const counts = new Map();
  for (const { verdict, reason, blockers, findings } of pages) {
    const reasons = blockers ?? (reason === null ? [] : [reason]);
    for (const { code, severity } of [...findings, ...reasons.map(code => ({ code, severity: verdict }))]) {
      const key = `${severity} ${code}`;
      const entry = counts.get(key) ?? { code, severity, pages: 0 };
      entry.pages++;
      counts.set(key, entry);
    }
  }
  const isInfo = entry => entry.severity === "info";
  return [...counts.values()].sort(
    (a, b) => isInfo(a) - isInfo(b) || b.pages - a.pages || SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) || byCodeUnit(a.code, b.code),
  );
}

/**
 * Whether a path can be shown in full and enrolled as it is. Some adapters refuse
 * an empty segment, "*" or a "%" that is no escape.
 */
const isUsablePath = path => redactUrlPath(path) === path && !/\/\/|\*|%(?![0-9a-f]{2})/i.test(path);

/**
 * The exact paths to enroll. A path is recommended only when every audited page
 * with it passed, as the same path on another origin may not have. The others that
 * passed are counted: `withheldPaths` can't be enrolled or shown in full, and
 * `uncheckedPaths` are also listed on an origin that --max-urls left out.
 */
function recommend(results, unchecked) {
  const passed = new Map();
  for (const { url, summary } of results) passed.set(url.pathname, (passed.get(url.pathname) ?? true) && summary.verdict === "pass");
  const paths = [...passed].filter(([, ok]) => ok).map(([path]) => path).sort(byCodeUnit);
  const usable = paths.filter(isUsablePath);
  const recommendedPaths = usable.filter(path => !unchecked.has(path));
  return { recommendedPaths, withheldPaths: paths.length - usable.length, uncheckedPaths: usable.length - recommendedPaths.length };
}

/** An error anywhere decides, then any pass, then the closest any page came to one. */
function overallVerdict(counts) {
  return ["error", "pass", "blocked", "review"].find(verdict => counts[verdict] > 0) ?? "bypass";
}

function tooLargeGuidance(pages, maxBytes) {
  const oversized = (pages ?? []).filter(page => page.tooLarge);
  if (oversized.length === 0) return null;
  const cap = fmtInt(maxBytes ?? oversized[0].tooLarge.maxBytes);
  const suggested = oversized.reduce(
    (max, page) => (typeof page.tooLarge.suggestedMaxBytes === "number" ? Math.max(max, page.tooLarge.suggestedMaxBytes) : max),
    0,
  );
  const overCliMax = oversized.some(page => typeof page.tooLarge.suggestedMaxBytes !== "number");
  const count = plural(oversized.length, "page");
  if (suggested > 0 && !overCliMax) return `${count} exceeded --max-bytes (${cap} bytes); retry with --max-bytes ${suggested}.`;
  if (suggested > 0) return `${count} exceeded --max-bytes (${cap} bytes); retry with --max-bytes ${suggested} for those under the CLI maximum.`;
  return `${count} exceeded --max-bytes (${cap} bytes) and the CLI maximum.`;
}

function nextActionFor({ counts, simulated, recommendedPaths, uncheckedPaths, pages, options }) {
  const tooLarge = tooLargeGuidance(pages, options?.maxBytes);
  const otherErrors = (pages ?? []).filter(page => page.verdict === "error" && !page.tooLarge).length;
  let errors = "";
  if (counts.error > 0) {
    if (tooLarge && otherErrors === 0) errors = `${tooLarge} `;
    else if (tooLarge) errors = `Some pages could not be checked: ${tooLarge} Fix the other errors and re-run. `;
    else errors = "Some pages could not be checked: fix those errors and re-run. ";
  } else if (tooLarge) {
    errors = `${tooLarge} `;
  }
  if (recommendedPaths.length === 0 && uncheckedPaths > 0) return `${errors}Nothing to enroll yet: raise --max-urls or audit one origin at a time, so that every page with a path is checked.`;
  if (recommendedPaths.length === 0) return `${errors}Nothing to enroll yet: run marque check on a page to see what holds it back.`;
  const confirm = simulated
    ? "These are local files under a simulated public response: run the audit on the live URLs, which may use other paths, before enrolling."
    : "The checks verify markup only: confirm live cache isolation and staging behavior before enrolling, and re-run whenever the pages change.";
  return `${errors}${confirm} Run marque check on any other page for details.`;
}

async function runPlan(plan, io) {
  const report = { tool: TOOL, schemaVersion: SCHEMA_VERSION, verdict: "error", exitCode: EXIT_CODES.error, mode: plan.mode, simulated: plan.page.simulated };
  let actions;
  let pages;
  let unchecked;
  try {
    actions = await loadActions(plan.actionsFile); // a refused configuration never causes a request
    ({ pages, input: report.input, unchecked } = await READERS[plan.mode](plan, io));
    if (pages.length === 0) throw new TransportError("no_pages", "the input has no page to audit");
  } catch (err) {
    if (!(err instanceof TransportError)) throw err;
    return { ...report, error: { code: err.code, message: err.message }, nextAction: "Nothing was audited: fix the error above and re-run." };
  }
  const { markdown, markdownForReaders, markdownByAccept } = plan.page;
  const results = await mapLimit(pages, plan.concurrency, page => auditPage(plan, page, actions, io));
  const summaries = results.map(({ summary }) => summary).sort(rankPages);
  const counts = Object.fromEntries(VERDICTS.map(verdict => [verdict, summaries.filter(page => page.verdict === verdict).length]));
  const verdict = overallVerdict(counts);
  Object.assign(report, {
    verdict,
    exitCode: EXIT_CODES[verdict],
    options: { markdown, markdownForReaders, markdownByAccept, actions: actions !== undefined, concurrency: plan.concurrency, maxUrls: plan.maxUrls, maxBytes: plan.page.maxBytes },
    counts,
    totals: {
      rewritten: totalsOf(summaries, markdown),
      passing: totalsOf(summaries.filter(page => page.verdict === "pass"), markdown),
    },
    topFindings: countFindings(summaries),
    ...(actions !== undefined && { configuredActions: matchActions(actions, pages) }),
    pages: summaries,
    ...recommend(results, unchecked),
  });
  report.nextAction = nextActionFor(report);
  return report;
}

// ---------------------------------------------------------------------------
// Human summary

const SOURCES = { urls: "URL list", sitemap: "sitemap", dir: "local static build, simulated: cache-control" };
const SKIPPED = {
  query: "with a query string",
  fragment: "with a fragment",
  crossOrigin: "on another origin",
  invalid: "not usable http(s) URLs",
  errorPages: "error pages",
  symlinks: "symlinks",
};

function inputSection(r) {
  const { input } = r;
  if (!input) return [];
  const skipped = Object.entries(SKIPPED).filter(([key]) => input.skipped[key] > 0).map(([key, text]) => `${fmtInt(input.skipped[key])} ${text}`);
  return table(`Input (${SOURCES[r.mode]})`, [
    ["Found", plural(input.found, r.mode === "dir" ? "HTML file" : "URL")],
    ["Audited", fmtInt(input.audited)],
    ["Skipped", skipped.join(", ")],
    ["Duplicates", input.duplicates > 0 ? fmtInt(input.duplicates) : ""],
    ["Not audited", input.overLimit > 0 ? `${fmtInt(input.overLimit)} over the --max-urls limit (at most ${MAX_MAX_URLS})` : ""],
    ["Origins", input.origins > 1 ? `${fmtInt(input.origins)}; a path is recommended only if it passed on each one listed` : ""],
    ["Actions", actionsText(r.configuredActions)],
  ]);
}

const MAX_HUMAN_POSITIONS = 10;

/** Only positions: the configured paths themselves are never repeated. */
function actionsText(configured) {
  if (!configured) return "";
  const { total, unmatched } = configured;
  if (unmatched.length === 0) return `${fmtInt(total)} configured`;
  const more = unmatched.length > MAX_HUMAN_POSITIONS ? ", ..." : "";
  return `${unmatchedText(configured)} (counting from 0: ${unmatched.slice(0, MAX_HUMAN_POSITIONS).join(", ")}${more})`;
}

const unmatchedText = ({ total, unmatched }) => `${fmtInt(unmatched.length)} of ${plural(total, "configured action")} matched no audited page`;

const percent = savedIn => (typeof savedIn?.percentSaved === "number" ? `${savedIn.percentSaved.toFixed(1)}%` : "-");

function totalText(total) {
  return total.pages === 0 ? "none" : `${change(total.bytesBefore, total.bytesAfter)} (${total.percentSaved}% smaller, ${plural(total.pages, "page")})`;
}

function totalsSection({ rewritten, passing }) {
  const rows = (totals, label) => [
    [`HTML, ${label}`, totalText(totals.html)],
    ...(totals.markdown ? [[`Markdown, ${label}`, totalText(totals.markdown)]] : []),
  ];
  return table("Decoded bytes, before -> after", [...rows(rewritten, "rewritten"), ...rows(passing, "passing")]);
}

function pageNote(page) {
  const why = page.blockers?.join(", ") ?? page.reason ?? page.topFinding;
  if (!why) return [];
  if (!page.tooLarge) return [`(${clean(why)})`];
  const { actualBytes, bytesRead, maxBytes } = page.tooLarge;
  const detail =
    typeof actualBytes === "number"
      ? `${fmtInt(actualBytes)} bytes > ${fmtInt(maxBytes)}`
      : typeof bytesRead === "number"
        ? `read ${fmtInt(bytesRead)}+ bytes > ${fmtInt(maxBytes)}`
        : `cap ${fmtInt(maxBytes)}`;
  return `(${clean(why)}, ${detail})`.split(" ");
}

function pagesSection(pages, markdown) {
  const row = (verdict, html, md) => `  ${verdict.padEnd(9)}${html.padEnd(9)}${markdown ? md.padEnd(10) : ""}`;
  return [
    "Pages (most bytes saved first)",
    `${row("Verdict", "HTML", "Markdown")}Path`,
    ...pages.flatMap(page => {
      const first = row(page.verdict, percent(page.html), percent(page.markdown));
      return wrap([clean(page.path), ...pageNote(page)], first, `${" ".repeat(first.length)}  `);
    }),
  ];
}

function findingsSection(topFindings) {
  const shown = topFindings.filter(({ severity }) => severity !== "info");
  const lines = shown.slice(0, MAX_HUMAN_FINDINGS).map(({ code, severity, pages }) => `  ${plural(pages, "page").padEnd(11)}${severity.padEnd(8)}${clean(code)}`);
  if (shown.length > lines.length) lines.push(`  ${fmtInt(shown.length - lines.length)} more with --json`);
  return section("Most common findings", lines);
}

function pathsSection({ recommendedPaths, withheldPaths, uncheckedPaths }) {
  return [
    `Recommended enrolled paths (${fmtInt(recommendedPaths.length)})`,
    formatPaths(recommendedPaths),
    ...(withheldPaths > 0 ? wrap(`${plural(withheldPaths, "passing path")} withheld: too long, not enrollable, or with a token or URL in it.`, "  ") : []),
    ...(uncheckedPaths > 0 ? wrap(`${plural(uncheckedPaths, "passing path")} left out: also listed on another origin that was over the --max-urls limit.`, "  ") : []),
  ];
}

const formatPaths = paths => JSON.stringify(paths, null, 2);
const headline = r => `${TOOL}: ${String(r.verdict).toUpperCase()} (exit ${r.exitCode})`;

export function formatAuditHuman(r) {
  const sections = [[headline(r)]];
  if (r.error) sections.push(["Error", ...wrap(`${clean(r.error.code)}: ${clean(r.error.message)}`, "  ", "    ")]);
  sections.push(inputSection(r));
  if (r.pages) {
    sections.push(
      ["Verdicts", `  ${VERDICTS.map(verdict => `${verdict} ${r.counts[verdict]}`).join("   ")}`],
      totalsSection(r.totals),
      findingsSection(r.topFindings),
      pagesSection(r.pages, r.options.markdown),
      pathsSection(r),
    );
  }
  if (r.nextAction) sections.push(["Next", ...wrap(clean(r.nextAction), "  ")]);
  return `${sections.filter(lines => lines.length > 0).map(lines => lines.join("\n")).join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------
// Entry

function writeReport(report, plan, { stdout, stderr }) {
  if (plan.json) stdout.write(formatJson(report));
  else if (!plan.emitPaths) (report.error ? stderr : stdout).write(formatAuditHuman(report));
  else if (report.error) stderr.write(formatAuditHuman(report)); // no list at all, rather than an empty one
  else {
    stdout.write(`${formatPaths(report.recommendedPaths)}\n`);
    const { configuredActions, counts, input, simulated, uncheckedPaths, withheldPaths } = report;
    const notes = [
      `${counts.pass} of ${plural(input.audited, "page")} passed`,
      counts.error > 0 && `${counts.error} failed with an error`,
      input.overLimit > 0 && `${input.overLimit} not audited (--max-urls)`,
      withheldPaths > 0 && `${withheldPaths} withheld`,
      uncheckedPaths > 0 && `${uncheckedPaths} left out (not checked on every origin)`,
      configuredActions?.unmatched.length > 0 && unmatchedText(configuredActions),
      simulated && "simulated public responses",
    ].filter(Boolean);
    stderr.write(`${headline(report)}: ${notes.join(", ")}\n`);
  }
}

function writeFailure(code, message, asJson, { stdout, stderr }) {
  const exitCode = EXIT_CODES[code === "usage" ? "usage" : "error"];
  if (asJson) stdout.write(formatJson({ tool: TOOL, schemaVersion: SCHEMA_VERSION, verdict: code === "usage" ? "usage" : "error", exitCode, error: { code, message } }));
  else if (code === "usage") stderr.write(`${TOOL}: usage error: ${sanitize(message)}\nRun \`${TOOL} --help\` for usage.\n`);
  else stderr.write(`${TOOL}: ${sanitize(message)}\n`);
  return exitCode;
}

/**
 * CLI entry usable in-process. argv starts after `audit`.
 * @param {string[]} argv
 * @param {{ stdin?: AsyncIterable<Uint8Array | string>, stdout?: { write(s: string): unknown }, stderr?: { write(s: string): unknown }, fetch?: typeof fetch }} [io]
 * @returns {Promise<number>} exit code
 */
export async function runAudit(argv, io = {}) {
  const out = { stdout: io.stdout ?? process.stdout, stderr: io.stderr ?? process.stderr };
  const asJson = argv.includes("--json");
  try {
    const options = parseOptions(argv);
    if (options.flags.has("help")) {
      out.stdout.write(AUDIT_HELP);
      return 0;
    }
    const plan = buildAuditPlan(options);
    const report = await runPlan(plan, io);
    writeReport(report, plan, out);
    return report.exitCode;
  } catch (err) {
    if (err instanceof UsageError) return writeFailure("usage", err.message, asJson, out);
    return writeFailure("internal_error", "internal error", asJson, out);
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  runAudit(process.argv.slice(2)).then(code => {
    process.exitCode = code;
  });
}
