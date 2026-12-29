// Build a Vercel Build Output API v3 folder for a prebuilt static site, with Marque's
// Routing Middleware in front of the static files. Node 22+, no dependencies, no network.
//
//   node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel --paths /pricing/ --trailing-slash
//   node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel --off --trailing-slash    # rollback
//
// <out-dir> is a folder of its own. The build writes <out-dir>/.vercel/output/:
//   config.json                          routes: internal 404, headers, redirects, Marque, filesystem
//   static/                              the site, byte for byte, never a compact page
//   functions/_marque_middleware.func/   prebuilt-runtime.mjs and the policy files it imports, as .js,
//                                        with the compact HTML of each enrolled page, and its Markdown
//                                        with --markdown. The analytics files are there only with
//                                        analytics on, and the PostHog one only with --analytics-posthog
// and <out-dir>/.vercel/.marque-prebuilt.json, which marks that output as its own to replace.
//
// Also exports createOutputRouter(), an offline model of how Vercel serves that folder.
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { EVENT_ENVIRONMENTS } from "../../analytics/schema.mjs";
import { assertMarkdownHeadersKept, assertObservationOptions, assertSiteOrigin } from "./contracts.mjs";
import {
  ACTIONS_USAGE, EDGE_BUNDLE_LIMIT_BYTES, PACKAGE_ROOT, STATIC_ADAPTER_DIR, VERCEL_MAX_ROUTES, assertActionAllowedByCsp, assertActionEndpoints,
  assertMiddlewarePath, assertPlainDirectory, checkPaths,
  POSTHOG_FLAGS, POSTHOG_USAGE, createFunctionBundle, createInternal404Route, createMiddlewareRoutesForPaths, describeAnalytics,
  describeArgumentError, describeExtras, describePages, hasActiveMetrics, hasExactNames, listPublicFiles, lstatOrNull,
  optimizeEnrolledHtml, postHogOptionsFromFlags, readActionIds, readActionsFile, realTarget, resolveActionIds, resolveActions, resolveObservation, resolvePostHog, summarizeActions,
  summarizeObservation, within,
} from "./prebuilt-bundle.mjs";
import { DEFAULT_MIDDLEWARE_PATH, MIDDLEWARE_NEXT_HEADER, checkResponseHeaders } from "./prebuilt-runtime.mjs";
import { assertExactPath, buildMarkdownResponseHeaders, conditionsMatch } from "./rewrites.mjs";

export {
  EDGE_BUNDLE_LIMIT_BYTES, MIDDLEWARE_MAX_MISSING, MIDDLEWARE_MISSING_HEADERS, MIDDLEWARE_RUNTIME_ONLY_HEADERS, assertPortableBundle,
} from "./prebuilt-bundle.mjs";

// ---------------------------------------------------------------- routes

/** Vercel matches `src` without case sensitivity unless the route sets `caseSensitive`. */
const compileSrc = ({ src, caseSensitive }) => new RegExp(src, caseSensitive === true ? "" : "i");

/**
 * Characters a redirect capture never contains, written for use inside a character class: "/", "\"
 * and ASCII control characters. Hex escapes keep config.json printable and mean the same in JS, PCRE and RE2.
 */
const UNSAFE_CAPTURE_CHARS = String.raw`/\\\x00-\x1f\x7f`;
const SAFE_SEGMENT_CHAR = `[^${UNSAFE_CAPTURE_CHARS}]`;

/**
 * Validated `{ src, headers }` rules. Each `src` is wrapped as `^(?:src)$`, so every branch must match
 * the whole path and capture numbers do not change. A rule that matches an enrolled path may only set
 * headers a compact response is allowed to carry.
 */
function checkHeaderRules(headerRules, enrolled) {
  if (!Array.isArray(headerRules)) throw new TypeError("marque: header rules must be an array of { src, headers }");
  return headerRules.map((rule, index) => {
    const fail = (why) => new TypeError(`marque: header rule ${index}: ${why}`);
    const { src, headers, ...rest } = rule ?? {};
    if (typeof src !== "string" || src === "" || Object.keys(rest).length > 0) throw fail("must be exactly { src, headers }");
    const anchored = `^(?:${src})$`;
    let pattern;
    try {
      compileSrc({ src }); // on its own first: wrapping would turn an invalid "a)(b" into a valid pattern
      pattern = compileSrc({ src: anchored });
    } catch {
      throw fail(`src is not a valid regular expression: ${JSON.stringify(src)}`);
    }
    if (headers === null || typeof headers !== "object" || Array.isArray(headers) || Object.keys(headers).length === 0) {
      throw fail("headers must be a non-empty object");
    }
    for (const [name, value] of Object.entries(headers)) {
      try {
        if (typeof value !== "string") throw new TypeError();
        new Headers([[name, value]]);
      } catch {
        throw fail(`${JSON.stringify(name)} is not a valid header`);
      }
    }
    const matched = enrolled.find((p) => pattern.test(p));
    if (matched !== undefined) {
      try {
        checkResponseHeaders(headers);
      } catch (error) {
        throw fail(`matches enrolled path ${matched}: ${error.message.replace("marque: ", "")}`);
      }
      // Vercel expands $1 in header values, but the compact response carries the value as written.
      if (Object.values(headers).some((value) => /\$[0-9A-Za-z]/.test(value))) throw fail(`matches enrolled path ${matched}: values must not use $ captures`);
    }
    return { src: anchored, headers: { ...headers } };
  });
}

/**
 * Throws when a checked rule sets anything but nosniff as X-Content-Type-Options on a path that has a Markdown
 * version. Vercel may put a rule's value over the function's own, and Markdown must never be sniffed as HTML.
 */
function assertMarkdownNosniff(rules, enrolledPath) {
  for (const [index, rule] of rules.entries()) {
    if ((new Headers(rule.headers).get("x-content-type-options") ?? "nosniff").toLowerCase() === "nosniff") continue;
    if (!compileSrc(rule).test(enrolledPath)) continue;
    throw new TypeError(`marque: header rule ${index}: matches enrolled path ${enrolledPath}: x-content-type-options must be nosniff for Markdown responses`);
  }
}

/** The rule headers for one path. A later rule wins, as in Vercel's router. */
function headersForPath(rules, enrolledPath) {
  const matching = rules.filter((rule) => compileSrc(rule).test(enrolledPath));
  return Object.fromEntries(matching.flatMap((rule) => Object.entries(rule.headers)).map(([name, value]) => [name.toLowerCase(), value]));
}

/**
 * The Build Output API v3 config. Pure: no files are read or written.
 * @param {object} [options]
 * @param {string[]} [options.paths] exact enrolled paths
 * @param {boolean} [options.enabled] false leaves out every Marque route
 * @param {string} [options.middlewarePath] function name under functions/
 * @param {boolean} [options.trailingSlash] redirect /a to /a/, like `trailingSlash: true` in vercel.json
 * @param {boolean} [options.cleanUrls] redirect /a.html to /a, like `cleanUrls: true` in vercel.json
 * @param {{ src: string, headers: Record<string, string> }[]} [options.headerRules]
 * @param {boolean} [options.markdown] also refuse header rules that Markdown responses cannot carry, as if every
 *   enrolled page had a Markdown version. buildStaticOutput() knows which ones do, and checks only those
 * @param {boolean} [options.observeAgents] also route other known agents, and any request that asks for Markdown
 * @param {boolean} [options.markdownForReaders] with `markdown`, serve Markdown directly to the three named readers
 *   even when Accept does not ask for it, unless Accept refuses it (`q=0`) or is malformed
 * @param {boolean} [options.markdownByAccept] with `markdown`, also route requests whose Accept header names text/markdown
 * @param {boolean} [options.trustVercelVerifiedBot] with `observeAgents`, also route bots that Vercel verified
 * @returns {{ version: 3, routes: object[] }}
 */
export function buildConfig({
  paths = [], enabled = true, middlewarePath = DEFAULT_MIDDLEWARE_PATH, trailingSlash = false, cleanUrls = false, headerRules = [],
  markdown = false, observeAgents = false, markdownByAccept = false, trustVercelVerifiedBot = false,
} = {}) {
  const { markdown: _, ...signalOptions } = assertObservationOptions({ markdown: markdown === true, markdownByAccept, observeAgents, trustVercelVerifiedBot });
  return createConfig({ paths, enabled, middlewarePath, trailingSlash, cleanUrls, headerRules, isAllMarkdown: Boolean(markdown), signalOptions });
}

/** buildConfig() with checked `signalOptions`, whether or not every enrolled page is held to the rules for Markdown. */
function createConfig({ paths, enabled, middlewarePath, trailingSlash, cleanUrls, headerRules, isAllMarkdown, signalOptions }) {
  assertMiddlewarePath(middlewarePath);
  const enrolled = enabled ? checkPaths(paths) : [];
  const routes = [];
  if (enabled) routes.push(createInternal404Route(middlewarePath));
  const rules = checkHeaderRules(headerRules, enrolled);
  if (isAllMarkdown) for (const enrolledPath of enrolled) assertMarkdownNosniff(rules, enrolledPath);
  for (const rule of rules) routes.push({ ...rule, continue: true });
  // $1 is always plain path segments: no leading "/", no "\", no "//" and no control characters.
  // Otherwise a request for //other.example/index.html would redirect to another site, and so could
  // /<tab>/other.example/index.html, because browsers drop tabs and newlines from a URL.
  if (cleanUrls) {
    const segments = `${SAFE_SEGMENT_CHAR}+(?:/${SAFE_SEGMENT_CHAR}+)*`;
    const Location = trailingSlash ? "/$1/" : "/$1";
    routes.push(
      { src: "^/index\\.html/?$", headers: { Location: "/" }, status: 308 },
      { src: `^/(${segments})/index\\.html/?$`, headers: { Location }, status: 308 },
      { src: `^/(${segments})\\.html/?$`, headers: { Location }, status: 308 },
    );
  }
  // Extensionless paths only, so /site.css and /favicon.ico never redirect.
  if (trailingSlash) {
    routes.push({ src: `^/((?:${SAFE_SEGMENT_CHAR}+/)*[^${UNSAFE_CAPTURE_CHARS}.]+)$`, headers: { Location: "/$1/" }, status: 308 });
  }

  for (const enrolledPath of enrolled) {
    // A path that already got an answer above would never reach Marque.
    const earlier = routes.find((route) => route.status !== undefined && compileSrc(route).test(enrolledPath));
    if (earlier) {
      throw new TypeError(`marque: ${enrolledPath} is answered with ${earlier.status} before Marque runs. Enroll the final URL of the page`);
    }
  }
  routes.push(...createMiddlewareRoutesForPaths(enrolled, middlewarePath, signalOptions));
  routes.push({ handle: "filesystem" });
  if (routes.length > VERCEL_MAX_ROUTES) {
    throw new Error(`marque: config.json would have ${routes.length} routes, over Vercel's ${VERCEL_MAX_ROUTES}. Enroll fewer pages`);
  }
  return { version: 3, routes };
}

// ---------------------------------------------------------------- files

const toPosix = (p) => p.split(path.sep).join("/");

/** Records what this build wrote. Kept beside output/, so Vercel never uploads it. */
const MARKER_FILE = ".marque-prebuilt.json";
const BUILDER = "marque/adapters/vercel/prebuilt.mjs";

const markerText = (functions) => `${json({ builder: BUILDER, version: 1, functions })}\n`;

/** The function folders the last Marque build wrote, or null without a valid marker. */
function readMarker(vercelDir) {
  const file = path.join(vercelDir, MARKER_FILE);
  if (!lstatOrNull(file)?.isFile()) return null;
  try {
    const { builder, version, functions } = JSON.parse(readFileSync(file, "utf8"));
    return builder === BUILDER && version === 1 && Array.isArray(functions) ? functions : null;
  } catch {
    return null;
  }
}

/** Throws unless everything in the output folder is Marque's own to replace. Changes nothing. */
function assertOwnOutput(out) {
  const vercelDir = path.join(out, ".vercel");
  const output = path.join(vercelDir, "output");
  // Building through a symlink would replace files somewhere else.
  for (const dir of [out, vercelDir, output, path.join(output, "functions")]) assertPlainDirectory(dir, "output directory");
  const assertOnly = (dir, allowed) => {
    const extra = lstatOrNull(dir) && readdirSync(dir).find((name) => !allowed.includes(name));
    if (extra?.startsWith(".marque-")) {
      throw new Error(`marque: ${path.join(dir, extra)} was left by an interrupted build (.marque-prev-* is the output before it). Move or delete it, then build again`);
    }
    if (extra) throw new Error(`marque: ${path.join(dir, extra)} was not written by this build. Give --out-dir a folder of its own`);
  };
  assertOnly(out, [".vercel"]);
  assertOnly(vercelDir, ["output", MARKER_FILE, "project.json", "README.txt"]);
  if (!lstatOrNull(output)) return;
  const functions = readMarker(vercelDir);
  if (!functions) throw new Error(`marque: ${output} was not written by this build (no valid ${MARKER_FILE}). Give --out-dir a folder of its own`);
  assertOnly(output, ["config.json", "static", ...(functions.length > 0 ? ["functions"] : [])]);
  assertOnly(path.join(output, "functions"), functions);
}

/** Check both folders before anything is written, and return the two this build uses. */
function resolveOutput(staticDir, outDir) {
  for (const [name, dir] of Object.entries({ staticDir, outDir })) {
    if (typeof dir !== "string" || dir === "") throw new TypeError(`marque: ${name} is required`);
  }
  const source = path.resolve(staticDir);
  const out = path.resolve(outDir);
  assertPlainDirectory(source, "static directory", { required: true });
  assertPlainDirectory(out, "output directory");

  const realSource = realpathSync.native(source);
  const realOut = realTarget(out);
  if (within(realpathSync.native(PACKAGE_ROOT), realOut)) throw new Error(`marque: refusing to write inside the Marque checkout: ${out}`);
  if (within(realSource, realOut)) throw new Error("marque: the output directory must not be the static directory or inside it");
  if (within(path.join(realOut, ".vercel"), realSource)) throw new Error("marque: the static directory must not be inside the output directory's .vercel folder");
  assertOwnOutput(out);
  return { source, vercelDir: path.join(out, ".vercel") };
}

/**
 * The file Vercel serves for an enrolled path, or null: "/" is index.html, "/a/b/" is
 * a/b/index.html, and "/a/b" is a/b/index.html or a/b.html. Names are case-sensitive, as on Vercel,
 * even where this file system is not.
 * @param {string} staticDir
 * @param {string} enrolledPath
 * @returns {string | null}
 */
export function findStaticSource(staticDir, enrolledPath) {
  assertExactPath(enrolledPath);
  const root = path.resolve(staticDir);
  const rel = path.join(...enrolledPath.split("/"));
  const candidates = [path.join(rel, "index.html")];
  if (!enrolledPath.endsWith("/")) candidates.push(`${rel}.html`);
  for (const candidate of candidates) {
    const file = path.join(root, candidate);
    const stat = lstatOrNull(file);
    if (!stat || stat.isDirectory() || !hasExactNames(root, candidate)) continue;
    // Equal only when `file` stays inside the root with no symlink on the way.
    if (!stat.isFile() || realpathSync(file) !== path.join(realpathSync(root), candidate)) {
      throw new Error(`marque: refusing symlinked source for ${enrolledPath}`);
    }
    return file;
  }
  return null;
}

/** Find and optimize one enrolled page. */
async function readEnrolledPage(source, files, enrolledPath, { cleanUrls, ...options }) {
  const file = findStaticSource(source, enrolledPath);
  const rel = file && toPosix(path.relative(source, file));
  // `files` is what this build publishes.
  if (!file || !files.includes(rel)) throw new Error(`marque: no static HTML file for enrolled path ${enrolledPath}`);
  if (path.basename(rel) !== "index.html" && !cleanUrls) {
    throw new Error(`marque: ${enrolledPath} comes from ${rel}, which Vercel serves at that path only with clean URLs`);
  }
  return optimizeEnrolledHtml(readFileSync(file), enrolledPath, rel, options);
}

const json = (value) => JSON.stringify(value, null, 2);

// ---------------------------------------------------------------- build

function writeFile(root, rel, data) {
  const file = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
}

/**
 * Put a finished stage folder in place of the previous output. If any rename fails, the previous
 * output goes back where it was and the error is thrown.
 */
function swapIntoPlace(vercelDir, stage) {
  const output = path.join(vercelDir, "output");
  const previous = stage.replace(".marque-stage-", ".marque-prev-");
  const hadPrevious = lstatOrNull(output) !== null;
  let placed = false;
  if (hadPrevious) renameSync(output, previous);
  try {
    renameSync(path.join(stage, "output"), output);
    placed = true;
    renameSync(path.join(stage, MARKER_FILE), path.join(vercelDir, MARKER_FILE));
  } catch (error) {
    if (placed) rmSync(output, { recursive: true, force: true });
    if (hadPrevious) renameSync(previous, output);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
}

/**
 * Build <outDir>/.vercel/output from a folder of prebuilt files. `outDir` must be new, empty, or
 * hold only an earlier Marque build. The new output is complete before it replaces the previous
 * one, so a failed build leaves that as it was.
 * @param {object} options
 * @param {string} options.staticDir the built site; never modified
 * @param {string} options.outDir the folder that will hold .vercel/output
 * @param {string[]} [options.paths] exact enrolled paths; ignored when `enabled` is false
 * @param {boolean} [options.enabled] false builds the same site without Marque (rollback)
 * @param {boolean} [options.analytics] log one marque.response.v1 JSON line per reader visit
 * @param {boolean} [options.analyticsHttp] POST each event to a collector you run, alone or as well as
 *   `analytics`. The deployment reads MARQUE_ANALYTICS_URL and MARQUE_ANALYTICS_TOKEN from its own
 *   environment. This build takes neither, and never reads or writes their values
 * @param {object | false} [options.analyticsPostHog] send each event straight to a PostHog project, alone or as well as
 *   `analytics`, but not with `analyticsHttp`: `{ siteId, host, tokenEnv, hostEnv }`, as normalizePostHogOptions()
 *   describes. The deployment reads the project token from its own environment. This build never does. A
 *   "production" build sends only from Vercel's production environment, and a "test" build only outside it
 * @param {string} [options.analyticsEnv] "production" (default) or "test". Required with `analyticsPostHog`
 * @param {boolean} [options.profile] for measuring a preview: compact pages carry `Server-Timing` with the
 *   function's own time and `X-Marque-Region` with the region it ran in. No other response changes
 * @param {boolean} [options.markdown] answer a reader whose Accept header prefers text/markdown with a Markdown
 *   version of the page, where that is smaller than its compact HTML. Refused when a header rule for a page that
 *   has one sets an X-Robots-Tag or Link that lacks what its `<head>` says, or an X-Content-Type-Options other
 *   than nosniff, because Vercel may put that value over the function's
 * @param {boolean} [options.metrics] add to each event the function's own time, the region it ran in, and the
 *   page's compressed sizes as this build estimates them. No response changes. With every
 *   kind of analytics off nothing would carry them: no sizes are estimated or written, and the summary's
 *   `metrics` is false
 * @param {string | null} [options.siteOrigin] the site's public origin, such as "https://example.com". Markdown
 *   uses it for absolute links, and for the canonical URL of a page that names none
 * @param {boolean} [options.observeAgents] route every agent core knows to the function, so that events can say which
 *   agent made a request. No response changes. With every kind of analytics off it does nothing, and the summary's
 *   `observeAgents` is false
 * @param {boolean} [options.markdownForReaders] with `markdown`, serve Markdown directly to the three named readers
 *   even when Accept does not ask for it, unless Accept refuses it (`q=0`) or is malformed
 * @param {boolean} [options.markdownByAccept] with `markdown`, also route requests whose Accept header names text/markdown
 * @param {boolean} [options.trustVercelVerifiedBot] with `observeAgents`, take the word of Vercel's request headers for
 *   which bot it verified. Only for a deployment that Vercel itself serves
 * @param {object | null} [options.agentIpRanges] with `observeAgents`, the IP ranges that agents' operators publish, as
 *   `{ expiresAt, families }`. See normalizeAgentIpRanges(). Always checked, even where it does nothing
 * @param {object[] | object} [options.actions] read-only GET lookups to add to enrolled pages, as core's prepareActions()
 *   takes or returns them. A reader gets each as a form in the page's compact HTML and in its Markdown. Nobody else
 *   does. They need `siteOrigin`, https: or on a loopback host. Undefined or [] changes nothing, and anything
 *   invalid is refused, also when `enabled` is false. See PREBUILT-ACTIONS.md
 * @param {Record<string, string> | Map<string, string>} [options.actionIds] an alias for an action by its endpoint path, such
 *   as `{ "/api/availability": "check_stock" }`. Each page served with that action then adds one marque.action.v1
 *   `exposure` event with the alias, never the endpoint. With every kind of analytics off, or for an endpoint that no
 *   page was given, it does nothing, and the output is as it is without it. An invalid entry is refused
 * @param {string} [options.middlewarePath]
 * @param {boolean} [options.trailingSlash]
 * @param {boolean} [options.cleanUrls]
 * @param {{ src: string, headers: Record<string, string> }[]} [options.headerRules]
 * @param {boolean} [options.quiet]
 */
export async function buildStaticOutput({
  staticDir, outDir, paths = [], enabled = true, analytics = false, analyticsHttp = false, analyticsPostHog = false, analyticsEnv,
  profile = false, markdown = false, markdownForReaders = false, metrics = false, siteOrigin = null, middlewarePath = DEFAULT_MIDDLEWARE_PATH,
  trailingSlash = false, cleanUrls = false, headerRules = [], observeAgents = false, markdownByAccept = false, trustVercelVerifiedBot = false,
  agentIpRanges = null, actions, actionIds, quiet = false,
} = {}) {
  for (const [name, value] of Object.entries({ markdown, markdownForReaders, metrics })) {
    if (typeof value !== "boolean") throw new TypeError(`marque: ${name} must be true or false`);
  }
  const origin = assertSiteOrigin(siteOrigin);
  const posthog = resolvePostHog({ analyticsPostHog, analyticsHttp, analyticsEnv });
  const resolvedAnalyticsEnv = analyticsEnv === undefined ? "production" : analyticsEnv;
  if (!EVENT_ENVIRONMENTS.includes(resolvedAnalyticsEnv)) throw new TypeError(`marque: analyticsEnv must be one of ${EVENT_ENVIRONMENTS.join(", ")}`);
  if (enabled && (!Array.isArray(paths) || paths.length === 0)) throw new TypeError("marque: name at least one enrolled path, or turn Marque off");
  const isMeasured = hasActiveMetrics({ metrics, analytics, analyticsHttp, analyticsPostHog: posthog });
  const observation = resolveObservation({
    markdown, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, analytics, analyticsHttp, analyticsPostHog: posthog,
  });
  // Which pages have a Markdown version is known only once they are optimized, below.
  const config = createConfig({
    paths, enabled, middlewarePath, trailingSlash, cleanUrls, headerRules, isAllMarkdown: false, signalOptions: observation.signals,
  });
  const ids = resolveActionIds(actionIds);
  const prepared = resolveActions(actions, { enabled, paths, siteOrigin: origin, middlewarePath });
  const rules = config.routes.filter((route) => route.headers && route.continue);
  assertActionEndpoints(prepared, { paths, siteOrigin: origin, routes: config.routes, compileRoute: compileSrc });
  for (const enrolledPath of prepared.paths) assertActionAllowedByCsp(prepared, enrolledPath, headersForPath(rules, enrolledPath));

  const { source, vercelDir } = resolveOutput(staticDir, outDir);
  const files = listPublicFiles(source, { reserved: [middlewarePath, STATIC_ADAPTER_DIR] });
  const notFoundPage = files.find((file) => file.toLowerCase() === "404.html");
  if (notFoundPage) {
    throw new Error(`marque: a custom 404 page is not supported (${notFoundPage}): this build has no route that serves it for missing URLs. Remove it from the static directory, or deploy this site another way`);
  }
  // Clean URLs need the .html suffix removed from the served path too, or /a.html would redirect to a 404.
  const renamed = cleanUrls ? files.filter((file) => file.endsWith(".html") && path.posix.basename(file) !== "index.html") : [];
  if (trailingSlash && renamed.length > 0) {
    const more = renamed.length > 5 ? ` and ${renamed.length - 5} more` : "";
    throw new Error(`marque: --clean-urls with --trailing-slash requires directory-index HTML files (<name>/index.html), because Vercel Build Output overrides cannot map flat .html files to trailing-slash URLs. Rebuild the site that way, or drop one of the two options. Flat files: ${renamed.slice(0, 5).join(", ")}${more}`);
  }
  if (renamed.length > 0) config.overrides = Object.fromEntries(renamed.map((file) => [file, { path: file.slice(0, -".html".length) }]));

  const enrolledSummary = [];
  let bundle = null;
  if (enabled) {
    const pages = {};
    const responseHeaders = {};
    const markdownHeaders = {};
    const deliveredActions = {};
    for (const enrolledPath of paths) {
      const { page, summary, markdownMetadata, deliveredActions: delivered = [] } = await readEnrolledPage(source, files, enrolledPath, {
        cleanUrls, markdown, metrics: isMeasured, siteOrigin: origin, actions: prepared,
      });
      pages[enrolledPath] = page;
      deliveredActions[enrolledPath] = delivered;
      responseHeaders[enrolledPath] = headersForPath(rules, enrolledPath);
      if (page.markdown !== undefined) { // a page without one is only ever HTML, whatever the reader prefers
        assertMarkdownNosniff(rules, enrolledPath);
        markdownHeaders[enrolledPath] = buildMarkdownResponseHeaders(responseHeaders[enrolledPath], markdownMetadata);
        assertMarkdownHeadersKept(enrolledPath, responseHeaders[enrolledPath], markdownHeaders[enrolledPath]);
        checkResponseHeaders(markdownHeaders[enrolledPath]);
      }
      enrolledSummary.push(summary);
    }
    bundle = createFunctionBundle({
      pages, responseHeaders, markdownHeaders, analytics: analytics === true, analyticsHttp: analyticsHttp === true, analyticsPostHog: posthog,
      analyticsEnv: resolvedAnalyticsEnv, profile: profile === true, markdown, markdownForReaders, metrics: isMeasured, ...observation.options, deliveredActions, actionIds: ids,
      middlewarePath,
    });
  }

  const functionDir = `${middlewarePath}.func`;
  mkdirSync(vercelDir, { recursive: true });
  const stage = mkdtempSync(path.join(vercelDir, `.marque-stage-${process.pid}-`));
  try {
    mkdirSync(path.join(stage, "output", "static"), { recursive: true });
    for (const file of files) writeFile(stage, `output/static/${file}`, readFileSync(path.join(source, ...file.split("/"))));
    for (const [name, data] of bundle?.files ?? []) writeFile(stage, `output/functions/${functionDir}/${name}`, data);
    writeFile(stage, "output/config.json", `${json(config)}\n`);
    writeFile(stage, MARKER_FILE, markerText(bundle ? [functionDir] : []));
    swapIntoPlace(vercelDir, stage);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  const summary = {
    outputDir: path.join(vercelDir, "output"),
    enabled: bundle !== null,
    paths: enrolledSummary.map((page) => page.path),
    analytics: bundle !== null && analytics === true,
    analyticsHttp: bundle !== null && analyticsHttp === true,
    analyticsPostHog: bundle !== null && posthog !== null ? { ...posthog } : false,
    analyticsEnv: resolvedAnalyticsEnv,
    profile: bundle !== null && profile === true,
    markdown: bundle !== null && markdown,
    markdownForReaders: bundle !== null && markdown && markdownForReaders,
    metrics: bundle !== null && isMeasured,
    siteOrigin: origin,
    ...summarizeObservation(observation, bundle !== null),
    ...summarizeActions(prepared),
    ...(bundle?.actionIds && { actionIds: bundle.actionIds }),
    staticFilesCount: files.length,
    funcBytes: bundle?.bytes ?? 0,
    funcGzipBytes: bundle?.gzipBytes ?? 0,
    edgeLimitBytes: EDGE_BUNDLE_LIMIT_BYTES,
    enrolledSummary,
  };
  if (!quiet) console.log(describeBuild(summary, { markdownForReaders, metrics, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, actionIds: ids }));
  return summary;
}

function describeBuild(summary, requested) {
  const {
    outputDir, enabled, profile, staticFilesCount, funcBytes, funcGzipBytes, edgeLimitBytes, enrolledSummary,
  } = summary;
  return [
    `marque: built ${outputDir}`,
    `  static files  ${staticFilesCount}, unchanged`,
    ...(enabled ? [
      ...describePages(enrolledSummary),
      `  function      ${funcBytes} bytes, ${funcGzipBytes} after gzip (limit ${edgeLimitBytes})`,
      describeAnalytics(summary),
      ...describeExtras(summary, requested),
      ...(profile ? ["  profile       on, for previews only: compact pages carry Server-Timing and X-Marque-Region"] : []),
    ] : ["  Marque        off: no function and no Marque routes"]),
  ].join("\n");
}

// ---------------------------------------------------------------- offline model of Vercel's router

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8", ".ico": "image/vnd.microsoft.icon", ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".png": "image/png",
  ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".webmanifest": "application/manifest+json",
  ".webp": "image/webp", ".woff2": "font/woff2", ".xml": "application/xml",
};

/** Import a built function from a copy outside the output folder, which proves the bundle is self-contained. */
async function loadFunction(dir) {
  const copy = mkdtempSync(path.join(tmpdir(), "marque-edge-"));
  try {
    cpSync(dir, copy, { recursive: true });
    const { entrypoint } = JSON.parse(readFileSync(path.join(copy, ".vc-config.json"), "utf8"));
    return (await import(pathToFileURL(path.join(copy, entrypoint)).href)).default;
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

const plainText = (status, text, headers) => {
  const response = new Response(text, { status, headers });
  response.headers.set("content-type", "text/plain; charset=utf-8");
  return response;
};

/**
 * Serve a built output folder in-process, for tests and offline checks. It models the parts of
 * Vercel's router these builds use: routes in order, header conditions, middleware that answers or
 * continues, redirects, and static files with single byte ranges. It does not model the CDN cache,
 * compression, validators or platform headers. Route headers overwrite a middleware response's own,
 * the least favorable order for a `private, no-store` page, except that `Server-Timing` values add up.
 * @param {string} outputDir the build's outDir, or its .vercel/output
 * @param {{ baseUrl?: string, staticCacheControl?: string }} [options]
 * @returns {Promise<((input: Request | string, init?: RequestInit) => Promise<Response>) & { middlewareCalls: number }>}
 */
export async function createOutputRouter(outputDir, {
  baseUrl = "https://preview.example", staticCacheControl = "public, max-age=0, must-revalidate",
} = {}) {
  const root = lstatOrNull(path.join(outputDir, "config.json")) ? outputDir : path.join(outputDir, ".vercel", "output");
  const { routes, overrides = {} } = JSON.parse(readFileSync(path.join(root, "config.json"), "utf8"));
  const staticDir = path.join(root, "static");
  const files = new Map(); // public path -> file, exact case
  for (const rel of listPublicFiles(staticDir)) {
    const file = path.join(staticDir, ...rel.split("/"));
    const served = `/${overrides[rel]?.path ?? rel}`;
    files.set(served, file);
    if (path.posix.basename(rel) === "index.html") {
      const folder = served.slice(0, -"index.html".length);
      files.set(folder, file);
      if (folder !== "/") files.set(folder.slice(0, -1), file);
    }
  }
  const functions = new Map();
  for (const name of new Set(routes.map((route) => route.middlewarePath).filter(Boolean))) {
    functions.set(name, await loadFunction(path.join(root, "functions", `${name}.func`)));
  }

  function serveStatic(request, pathname, routeHeaders) {
    const file = files.get(pathname);
    if (!file) return plainText(404, "Not found", routeHeaders);
    if (request.method !== "GET" && request.method !== "HEAD") return plainText(405, "Method not allowed", routeHeaders);
    let body = readFileSync(file);
    const headers = new Headers({
      "content-type": MIME_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      "cache-control": staticCacheControl,
      "accept-ranges": "bytes",
    });
    for (const [name, value] of routeHeaders) headers.set(name, value);
    let status = 200;
    const range = request.headers.has("if-range") ? null : /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(range[2] === "" ? Infinity : Number(range[2]), body.length - 1);
      status = start <= end ? 206 : 416;
      headers.set("content-range", status === 206 ? `bytes ${start}-${end}/${body.length}` : `bytes */${body.length}`);
      body = status === 206 ? body.subarray(start, end + 1) : Buffer.alloc(0);
    }
    headers.set("content-length", String(body.length));
    return new Response(request.method === "HEAD" ? null : body, { status, headers });
  }

  async function router(input, init) {
    const request = input instanceof Request ? input : new Request(new URL(input, baseUrl), init);
    const { pathname } = new URL(request.url);
    const headers = new Headers();
    for (const route of routes) {
      if (route.handle) break; // "filesystem" is always the last route these builds write
      const match = compileSrc(route).exec(pathname);
      if (!match || (route.methods && !route.methods.includes(request.method)) || !conditionsMatch(route, request)) continue;
      for (const [name, value] of Object.entries(route.headers ?? {})) headers.set(name, value.replace(/\$(\d)/g, (_, n) => match[n] ?? ""));
      if (route.middlewarePath) {
        router.middlewareCalls++;
        const response = await functions.get(route.middlewarePath)(request, { waitUntil: () => {} });
        if (response.headers.get(MIDDLEWARE_NEXT_HEADER) !== "1") {
          for (const [name, value] of headers) {
            // The compact page already carries the site's own value, and --profile appends one to it.
            const timing = name === "server-timing" ? response.headers.get(name) : null;
            if (timing === null) response.headers.set(name, value);
            else if (!`, ${timing}, `.includes(`, ${value}, `)) response.headers.append(name, value);
          }
          return response;
        }
      }
      if (route.status) return plainText(route.status, route.status === 404 ? "Not found" : "Redirecting", headers);
      if (!route.continue) break;
    }
    return serveStatic(request, pathname, headers);
  }
  router.middlewareCalls = 0;
  return router;
}

// ---------------------------------------------------------------- CLI

const USAGE = `usage: node adapters/vercel/prebuilt.mjs --static-dir <dir> --out-dir <dir> (--paths /a/,/b/ | --off) [options]

  --static-dir <dir>       the built site, copied unchanged
  --out-dir <dir>          receives .vercel/output. A folder of its own, outside the Marque checkout
  --paths <list>           exact enrolled paths, comma-separated
  --off                    build the same site without Marque (rollback); --paths is ignored
  --analytics-json         log one marque.response.v1 JSON line per reader visit (off by default)
  --analytics-http         POST each event to your own HTTPS collector (off by default). Works with or without
                           --analytics-json. Set MARQUE_ANALYTICS_URL and MARQUE_ANALYTICS_TOKEN on the
                           deployment: they are read there, never by this build
${POSTHOG_USAGE}
  --analytics-env <env>    production (default) or test, for every kind of analytics. Required with
                           --analytics-posthog
  --profile                for measuring a preview: add Server-Timing and X-Marque-Region to compact pages
                           (off by default)
  --markdown               answer readers whose Accept header prefers text/markdown with a Markdown version of
                           the page, where that is smaller (off by default)
  --metrics                add the function's own time, its region and estimated compressed sizes to each
                           analytics event (off by default). The sizes are worked out by this build, not
                           measured on the wire. Without --analytics-json or --analytics-http this has no
                           effect: no event would carry them, so no sizes are worked out. --analytics-posthog
                           counts as analytics here too
  --site-origin <origin>   the site's public origin, such as https://example.com, for --markdown: absolute links,
                           and the canonical URL of a page that names none. Required with --actions
${ACTIONS_USAGE}
  --observe-agents         let analytics events say which known agent made a request (off by default). Routes those
                           agents to the function. No response changes. Without analytics this has no effect
  --markdown-for-readers   with --markdown, serve Markdown directly to the three named readers even when
                           Accept does not ask for text/markdown, unless Accept refuses it with q=0 (off by default)
  --markdown-by-accept     with --markdown, also route requests whose Accept header names text/markdown (off by default)
  --trust-vercel-verified-bot
                           with --observe-agents, take the word of Vercel's request headers for which bot it verified
                           (off by default). Only for a deployment that Vercel itself serves
  --trailing-slash         redirect /a to /a/
  --clean-urls             redirect /a.html and /a/index.html to the page's own URL
  --headers-json <file>    JSON array of { "src": "<regex>", "headers": { ... } }
  --middleware-path <name> function name (default ${DEFAULT_MIDDLEWARE_PATH})
  --quiet                  print nothing on success
  --help                   show this help`;

const FLAGS = {
  "static-dir": { type: "string" }, "out-dir": { type: "string" }, paths: { type: "string" }, off: { type: "boolean" },
  "analytics-json": { type: "boolean" }, "analytics-http": { type: "boolean" }, "analytics-env": { type: "string" }, ...POSTHOG_FLAGS,
  profile: { type: "boolean" }, markdown: { type: "boolean" }, metrics: { type: "boolean" }, "site-origin": { type: "string" }, actions: { type: "string" },
  "action-ids": { type: "string" },
  "observe-agents": { type: "boolean" }, "markdown-for-readers": { type: "boolean" }, "markdown-by-accept": { type: "boolean" }, "trust-vercel-verified-bot": { type: "boolean" },
  "trailing-slash": { type: "boolean" },
  "clean-urls": { type: "boolean" }, "headers-json": { type: "string" }, "middleware-path": { type: "string" },
  quiet: { type: "boolean" }, help: { type: "boolean", short: "h" },
};

/** @returns {Promise<number>} exit code: 0 built, 1 build refused, 2 bad arguments */
export async function main(argv = process.argv.slice(2), log = console) {
  let flags;
  let analyticsPostHog = false;
  try {
    flags = parseArgs({ args: argv, options: FLAGS }).values;
    if (!flags.help) {
      for (const name of ["static-dir", "out-dir"]) if (!flags[name]) throw new Error(`--${name} is required`);
      if (!flags.off && !flags.paths) throw new Error("--paths is required unless --off is given");
      if (flags.actions === "") throw new Error("--actions needs a file");
      if (flags["action-ids"]?.trim() === "") throw new Error("--action-ids needs a file or a JSON object");
      analyticsPostHog = postHogOptionsFromFlags(flags);
    }
  } catch (error) {
    log.error(`marque: ${describeArgumentError(error, argv)}\n${USAGE}`);
    return 2;
  }
  if (flags.help) {
    log.log(USAGE);
    return 0;
  }
  try {
    let headerRules = [];
    if (flags["headers-json"]) {
      try {
        headerRules = JSON.parse(readFileSync(flags["headers-json"], "utf8"));
      } catch {
        throw new Error("marque: --headers-json is not a readable JSON file");
      }
    }
    const actions = flags.actions === undefined ? undefined : readActionsFile(flags.actions);
    const actionIds = flags["action-ids"] === undefined ? undefined : readActionIds(flags["action-ids"]);
    await buildStaticOutput({
      staticDir: flags["static-dir"],
      outDir: flags["out-dir"],
      paths: (flags.paths ?? "").split(",").map((p) => p.trim()).filter(Boolean),
      enabled: !flags.off,
      analytics: flags["analytics-json"],
      analyticsHttp: flags["analytics-http"],
      analyticsPostHog,
      analyticsEnv: flags["analytics-env"],
      profile: flags.profile,
      markdown: flags.markdown,
      markdownForReaders: flags["markdown-for-readers"],
      metrics: flags.metrics,
      siteOrigin: flags["site-origin"],
      actions,
      actionIds,
      observeAgents: flags["observe-agents"],
      markdownByAccept: flags["markdown-by-accept"],
      trustVercelVerifiedBot: flags["trust-vercel-verified-bot"],
      middlewarePath: flags["middleware-path"],
      trailingSlash: flags["trailing-slash"],
      cleanUrls: flags["clean-urls"],
      headerRules,
      quiet: flags.quiet,
    });
    return 0;
  } catch (error) {
    log.error(error.message);
    return 1;
  }
}

/** True when this file is the script Node was started with, through symlinks too. */
function isMainModule() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) process.exitCode = await main();
