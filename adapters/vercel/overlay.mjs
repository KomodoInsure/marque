// Add Marque to a Vercel Build Output API v3 folder that `vercel build` or a framework already wrote,
// or take it out again. Node 22+, no dependencies, no network.
//
//   node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/
//   node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --off    # rollback
//
// It changes two things in the output folder:
//   config.json                          Marque's routes are added; everything else keeps its value
//   functions/_marque_middleware.func/   the same function prebuilt.mjs builds
// It never touches static/ or the site's own functions. A state file beside the folder keeps the exact
// original config.json. With it a second run starts from the original, and --off puts it back byte for byte.
//
// Everything is checked and prepared in memory first: a refused run writes nothing. A run that fails
// while it writes puts back what was there.
//
// buildNativeStaticOutput() is for a static site that Vercel builds itself, from Git or with the CLI. It
// writes an intermediate .vercel/output with Marque in it, which Vercel then merges with vercel.json and api/.
import { createHash, randomBytes } from "node:crypto";
import {
  constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync,
  statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { EVENT_ENVIRONMENTS } from "../../analytics/schema.mjs";
import { UNSAFE_REQUEST_HEADERS } from "../../core/index.mjs";
import { parseHtmlContentType } from "../../core/policy.mjs";
import { assertMarkdownHeadersKept, assertSiteOrigin } from "./contracts.mjs";
import {
  ACTIONS_USAGE, EDGE_BUNDLE_LIMIT_BYTES, PACKAGE_ROOT, POSTHOG_FLAGS, POSTHOG_USAGE, STATIC_ADAPTER_DIR, VERCEL_MAX_ROUTES,
  assertActionAllowedByCsp, assertActionEndpoints, assertMiddlewarePath, assertPlainDirectory, checkPaths, createFunctionBundle,
  createInternal404Route, createMiddlewareRoutesForPaths,
  describeAnalytics, describeArgumentError, describeExtras, describePages, hasActiveMetrics, hasExactNames, listPublicFiles,
  lstatOrNull, optimizeEnrolledHtml, postHogOptionsFromFlags, readActionIds, readActionsFile, realTarget, resolveActionIds, resolveActions, resolveObservation, resolvePostHog,
  summarizeActions, summarizeObservation, within,
} from "./prebuilt-bundle.mjs";
import { DEFAULT_MIDDLEWARE_PATH, checkResponseHeaders } from "./prebuilt-runtime.mjs";
import {
  ACCEPT_MARKDOWN_VALUE, BYPASS_HEADER, OBSERVABLE_UA_VALUE, READER_UA_VALUE, assertExactPath, buildMarkdownResponseHeaders, isMarqueSignalCondition,
} from "./rewrites.mjs";

export {
  EDGE_BUNDLE_LIMIT_BYTES, MIDDLEWARE_MAX_MISSING, MIDDLEWARE_MISSING_HEADERS, MIDDLEWARE_RUNTIME_ONLY_HEADERS, VERCEL_MAX_ROUTES,
} from "./prebuilt-bundle.mjs";
export { DEFAULT_MIDDLEWARE_PATH } from "./prebuilt-runtime.mjs";

export const OVERLAY_STATE_VERSION = 1;

const BUILDER = "marque/adapters/vercel/overlay.mjs";
/** The `name` in the package.json of every function Marque builds. */
const FUNCTION_PACKAGE_NAME = "@marque/adapter-vercel-middleware";
/** Written by prebuilt.mjs beside an output folder that is all its own. */
const PREBUILT_MARKER_FILE = ".marque-prebuilt.json";
/** Temporary names of a run in progress. One that is still there was left by an interrupted run. */
const LEFTOVER = /^\.marque-overlay-(?:stage-|prev-|.*\.tmp$)/;

const json = (value) => JSON.stringify(value, null, 2);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isPlainObject = (value) =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const reasonOf = (error) => error.message.replace("marque: ", "");

/**
 * Where the state of one output folder is kept: beside it, so Vercel never uploads it.
 * @param {string} outputDir
 * @returns {string}
 */
export function stateFileForOutput(outputDir) {
  const resolved = path.resolve(outputDir);
  const name = path.basename(resolved);
  return path.join(path.dirname(resolved), name === "output" ? ".marque-overlay.json" : `.marque-overlay.${name}.json`);
}

// ---------------------------------------------------------------- static files

/** Every path under `root`, POSIX and relative. Symlinks are listed apart and never followed. */
function listStatic(root) {
  const files = [];
  const links = [];
  const visit = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (entry.isSymbolicLink()) links.push(rel);
      else if (entry.isDirectory()) visit(path.join(dir, entry.name), `${rel}/`);
      else files.push(rel);
    }
  };
  const stat = lstatOrNull(root);
  if (stat?.isSymbolicLink()) throw new Error(`marque: refusing symlinked static directory: ${root}`);
  if (stat?.isDirectory()) visit(root, "");
  return { files, links };
}

/** The URL paths Vercel serves a static file at, given its name there: a folder's index also answers for the folder. */
function servedPaths(served) {
  const index = /^(?:(.*)\/)?index(?:\.html)?$/s.exec(served);
  if (!index) return [`/${served}`];
  return index[1] === undefined ? [`/${served}`, "/"] : [`/${served}`, `/${index[1]}/`, `/${index[1]}`];
}

const isRelativePath = (value) => typeof value === "string" && !/[\\\0]/.test(value) &&
  value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

/** An invalid override path as someone may have meant it, to tell whether it is about an enrolled path. */
const looseRelativePath = (value) =>
  path.posix.normalize(value.replace(/\\/g, "/").replace(/\0/g, "")).replace(/^(?:\.\.?\/|\/)+/, "");

function findInStatic(staticDir, { files, links }, overrides, enrolledPath) {
  const link = links.find((rel) => `${enrolledPath}/`.startsWith(`/${rel}/`));
  if (link !== undefined) throw new Error(`marque: refusing symlinked source for ${enrolledPath}: static/${link}`);

  const fileOf = (rel) => path.join(staticDir, ...rel.split("/"));
  const listed = new Set([...files, ...links]);
  const found = [];
  for (const rel of new Set([...listed, ...Object.keys(overrides)])) {
    const override = Object.hasOwn(overrides, rel) ? overrides[rel] : undefined;
    const target = override?.path;
    const isValid = override === undefined || (isPlainObject(override) && (target === undefined || isRelativePath(target)));
    if (!isValid) {
      const names = [rel, ...(typeof target === "string" ? [looseRelativePath(target)] : [])];
      if (!names.some((name) => servedPaths(name).includes(enrolledPath))) continue;
      throw new Error(`marque: config.json has an invalid override for ${enrolledPath}: ${JSON.stringify(rel)}`);
    }
    if (!servedPaths(target ?? rel).includes(enrolledPath)) continue;
    if (!isRelativePath(rel)) throw new Error(`marque: config.json overrides a file outside static/ for ${enrolledPath}: ${JSON.stringify(rel)}`);
    // An override may name a file that was never written. One that is there under another case, or behind
    // a symlink, is refused below.
    if (listed.has(rel) || lstatOrNull(fileOf(rel))) found.push({ rel, override });
  }
  if (found.length === 0) return null;
  if (found.length > 1) {
    throw new Error(`marque: ${enrolledPath} is served by more than one static file: ${found.map(({ rel }) => rel).sort().join(", ")}`);
  }

  const [{ rel, override }] = found;
  const file = fileOf(rel);
  const native = path.join(...rel.split("/"));
  if (!lstatSync(file).isFile() || !hasExactNames(staticDir, native) || realpathSync(file) !== path.join(realpathSync(staticDir), native)) {
    throw new Error(`marque: refusing symlinked or misnamed source for ${enrolledPath}: static/${rel}`);
  }
  const contentType = override?.contentType;
  if (contentType === undefined) {
    if (!rel.toLowerCase().endsWith(".html")) throw new Error(`marque: ${enrolledPath} is not an HTML file: static/${rel}`);
    return { file, rel, contentType: "text/html; charset=utf-8" };
  }
  const type = typeof contentType === "string" ? parseHtmlContentType(contentType) : null;
  if (!type || (type.charset !== null && type.charset !== "utf-8")) {
    throw new Error(`marque: ${enrolledPath} is not served as UTF-8 HTML: ${JSON.stringify(contentType)}`);
  }
  return { file, rel, contentType };
}

function overridesOf(config) {
  const overrides = config?.overrides ?? {};
  if (!isPlainObject(overrides)) throw new Error("marque: config.json overrides must be an object");
  return overrides;
}

/**
 * The static file Vercel serves for an enrolled path, or null, with config.json's `overrides` applied.
 * Names are case-sensitive, as on Vercel, even where this file system is not.
 * @param {string} outputDir a Build Output API v3 folder
 * @param {{ overrides?: Record<string, { path?: string, contentType?: string }> }} config its config.json
 * @param {string} enrolledPath
 * @returns {{ file: string, rel: string, contentType: string } | null}
 * @throws {Error} when the file is ambiguous, behind a symlink, or not UTF-8 HTML
 */
export function findOutputStaticSource(outputDir, config, enrolledPath) {
  assertExactPath(enrolledPath);
  const staticDir = path.join(path.resolve(outputDir), "static");
  return findInStatic(staticDir, listStatic(staticDir), overridesOf(config), enrolledPath);
}

// ---------------------------------------------------------------- functions

const entriesOf = (dir) => (lstatOrNull(dir) ? readdirSync(dir) : []);

/** Refuse a function name the site already uses, in any case. `owned` is the function an earlier run added. */
function assertMiddlewarePathFree({ middlewarePath, routes, overrides, staticDir, functionsDir, owned }) {
  const wanted = middlewarePath.toLowerCase();
  const refuse = (where) => {
    throw new Error(`marque: ${where} already uses ${middlewarePath}. Choose another name with --middleware-path`);
  };
  const routed = (route) => typeof route.middlewarePath === "string" && route.middlewarePath.toLowerCase() === wanted;
  if (routes.some(routed)) refuse("a route in config.json");
  const isServed = (name) => name.split("/")[0].toLowerCase().replace(/\.html$/, "") === wanted;
  const staticName = entriesOf(staticDir).find(isServed);
  if (staticName !== undefined) refuse(`static/${staticName}`);
  for (const override of Object.values(overrides)) {
    if (typeof override?.path === "string" && isServed(looseRelativePath(override.path))) refuse("an override in config.json");
  }
  const functionName = entriesOf(functionsDir).find((name) => name !== owned && name.toLowerCase().split(".")[0] === wanted);
  if (functionName !== undefined) refuse(`functions/${functionName}`);
}

/**
 * A function or prerender that would answer for an enrolled path, or null. Only the folders on the way
 * to it are read, never the inside of a function.
 */
function findFunctionFor(functionsDir, enrolledPath, owned) {
  const namesIn = (dir) => entriesOf(dir).filter((name) => dir !== functionsDir || name !== owned);
  const findIn = (dirs, stem) => {
    const wanted = [`${stem}.func`, `${stem}.prerender-config.json`];
    for (const dir of dirs) {
      const name = namesIn(dir).find((entry) => wanted.includes(entry.toLowerCase()));
      if (name !== undefined) return path.join(dir, name);
    }
    return null;
  };
  const segments = enrolledPath.toLowerCase().split("/").filter(Boolean);
  let dirs = [functionsDir];
  for (const [i, segment] of segments.entries()) {
    const found = i === segments.length - 1 ? findIn(dirs, segment) : null;
    if (found) return found;
    dirs = segment.endsWith(".func") ? [] : dirs.flatMap((dir) => namesIn(dir)
      .filter((name) => name.toLowerCase() === segment)
      .map((name) => path.join(dir, name))
      .filter((file) => statSync(file, { throwIfNoEntry: false })?.isDirectory()));
  }
  return findIn(dirs, "index");
}

/**
 * The name of a Marque function or route that is already in the output, whatever it was called, or null.
 * Without a valid state file it means that config.json is not the site's original.
 */
function findOrphanedMarqueMiddleware(routes, functionsDir) {
  const keyOf = (condition) => (isPlainObject(condition) && condition.type === "header" ? String(condition.key).toLowerCase() : null);
  // A site's own middleware may well match on Accept, Signature-Agent or verified bots. Only Marque's also has its loop guard.
  const isMarques = ({ has, missing }) => has.some((condition) => isMarqueSignalCondition(condition) &&
    (keyOf(condition) === "user-agent" || (Array.isArray(missing) && missing.some((item) => keyOf(item) === BYPASS_HEADER))));
  const route = routes.find((candidate) => typeof candidate.middlewarePath === "string" &&
    Array.isArray(candidate.middlewareRawSrc) && Array.isArray(candidate.has) && isMarques(candidate));
  if (route) return route.middlewarePath;
  const functionName = entriesOf(functionsDir).filter((name) => name.endsWith(".func")).find((name) => {
    const file = path.join(functionsDir, name, "package.json");
    if (!lstatOrNull(file)?.isFile()) return false;
    try {
      return JSON.parse(readFileSync(file, "utf8"))?.name === FUNCTION_PACKAGE_NAME;
    } catch {
      return false; // not JSON, so not a file Marque wrote
    }
  });
  return functionName === undefined ? null : functionName.slice(0, -".func".length);
}

/** Whether a function folder holds exactly these files. */
function holdsExactly(dir, files) {
  if (!lstatOrNull(dir)?.isDirectory()) return false;
  const { files: names, links } = listStatic(dir);
  return links.length === 0 && names.length === files.size &&
    names.every((name) => files.has(name) && readFileSync(path.join(dir, ...name.split("/"))).equals(Buffer.from(files.get(name))));
}

// ---------------------------------------------------------------- routes

/** Every route field this file works out. Any other may change what is served, so it is refused on an enrolled path. */
const KNOWN_ROUTE_FIELDS = new Set([
  "src", "caseSensitive", "methods", "has", "missing", "headers", "continue", "status", "dest", "middlewarePath", "middlewareRawSrc",
]);
/** Marque's own requests, which the function never answers with a compact page. */
const LOOP_GUARD_HEADERS = ["x-marque-bypass", "x-marque-origin-fetch"];
/** `$1`, `$name` and `${name}`: Vercel fills them in, but a compact response carries the value as written. */
const CAPTURE_REFERENCE = /\$(?:\d+|\{[^}]+\}|[A-Za-z_]\w*)/;

/** `[[:alpha:]]` and its like. JavaScript reads them as ordinary character classes. */
const PCRE_CLASS = /\[\[[:.=]|\[:\^?\w+:\]/;
/** Escapes such as `\A`, `\z` and `\x{41}`. JavaScript takes them for plain letters, or for something else. */
const PCRE_ESCAPE = /(?<!\\)(?:\\\\)*\\(?:[ACEGHKNPQRVXZaeghkopvz]|x\{)/;

/**
 * A route's `src` as Vercel matches it: without case sensitivity, unless the route sets `caseSensitive`.
 * @throws {Error} when it is invalid, or when JavaScript would read it differently from Vercel's PCRE
 */
function compileVercelSrc(src, caseSensitive) {
  if (PCRE_CLASS.test(src) || PCRE_ESCAPE.test(src)) throw new Error("marque: PCRE-only syntax");
  return new RegExp(src, caseSensitive === true ? "" : "i");
}

/** The routes in three parts: before the filesystem, from the filesystem on, and the ones for a static file that was found. */
function splitRoutes(routes) {
  const handles = routes.filter((route) => route.handle !== undefined);
  const filesystems = handles.filter((route) => route.handle === "filesystem");
  if (filesystems.length > 1 || (filesystems.length === 1 && handles[0] !== filesystems[0])) {
    throw new Error('marque: config.json must have { "handle": "filesystem" } once, before every other handle');
  }
  const at = handles.length > 0 ? routes.indexOf(handles[0]) : routes.length;
  let phase = null;
  const hit = [];
  for (const route of routes) {
    if (route.handle !== undefined) phase = route.handle;
    else if (phase === "hit") hit.push(route);
  }
  return {
    before: routes.slice(0, at),
    rest: filesystems.length === 1 ? routes.slice(at) : [{ handle: "filesystem" }, ...routes.slice(at)],
    hit,
  };
}

/**
 * Whether a route can never apply to a request that Marque may answer with a compact page or its Markdown.
 * @param {{ methods?: string[], has?: object[], missing?: object[] }} route
 * @param {{ markdownByAccept?: boolean }} [options] with `markdownByAccept` any client may get Markdown, so a route
 *   that leaves out the readers must also leave out every request whose Accept header names it
 * @returns {boolean}
 */
function excludesReaders({ methods, has = [], missing = [] }, { markdownByAccept = false } = {}) {
  if (methods !== undefined && !methods.some((method) => String(method).toUpperCase() === "GET")) return true;
  const nameOf = (condition) => (condition.type === "header" ? String(condition.key).toLowerCase() : null);
  // A value that is an object may also match when the item is absent, so only plain ones prove anything.
  const needsUnsafe = has.some((condition) => {
    if (condition.value !== undefined && typeof condition.value !== "string") return false;
    if (condition.type === "query" || condition.type === "cookie") return true;
    const name = nameOf(condition);
    return name !== null && (UNSAFE_REQUEST_HEADERS.includes(name) || LOOP_GUARD_HEADERS.includes(name) || name.startsWith("cf-access-"));
  });
  const leavesOut = (name, ...values) => missing.some((condition) =>
    nameOf(condition) === name && (condition.value === undefined || values.includes(condition.value)));
  return needsUnsafe || (leavesOut("user-agent", READER_UA_VALUE, OBSERVABLE_UA_VALUE) && (!markdownByAccept || leavesOut("accept", ACCEPT_MARKDOWN_VALUE)));
}

/**
 * Check every route that runs for an enrolled path, and collect the headers it sets there. Refuses any
 * route that would answer or rewrite the page before Marque, or set a header a compact page must not carry.
 * @param {{ before: object[], hit: object[] }} phases
 * @param {string[]} paths
 * @param {{ markdownByAccept?: boolean }} [routeOptions]
 * @returns {{ responseHeaders: Record<string, Record<string, string>>, sniffedBy: Map<string, string> }} each enrolled
 *   path's own response headers, and by path the `src` of the first route that sets anything but nosniff as
 *   X-Content-Type-Options. Only a page with a Markdown version may not have one
 */
function responseHeadersFor({ before, hit }, paths, routeOptions = {}) {
  const responseHeaders = Object.fromEntries(paths.map((p) => [p, {}]));
  const sniffedBy = new Map();
  const stoppedInHit = new Set(); // paths whose hit phase is over: Vercel applies no later route to them

  const checkRoute = (route, isHit) => {
    const fail = (why) => new Error(`marque: the config.json route ${JSON.stringify(route.src)} ${why}`);
    let pattern;
    try {
      pattern = compileVercelSrc(route.src, route.caseSensitive);
    } catch {
      throw fail("is not a regular expression this build can check");
    }
    const matched = paths.filter((p) => pattern.test(p) && !(isHit && stoppedInHit.has(p)));
    if (matched.length === 0) return;
    const { methods, has = [], missing = [], headers } = route;
    if (methods !== undefined && !Array.isArray(methods)) throw fail("has methods that are not an array");
    if (![has, missing].every((list) => Array.isArray(list) && list.every(isPlainObject))) throw fail("has invalid has or missing conditions");
    if (excludesReaders(route, routeOptions)) return;

    const on = `matches enrolled path ${matched[0]}`;
    if (route.middlewarePath !== undefined) throw fail(`${on} and already runs middleware there`);
    const unsupported = Object.keys(route).find((field) => !KNOWN_ROUTE_FIELDS.has(field));
    if (unsupported !== undefined) throw fail(`${on} and uses ${unsupported}, which this build cannot check`);
    const conditional = has.length > 0 || missing.length > 0;
    if (!isHit && !route.continue) {
      // A plain answer for some requests only, such as a redirect from www, runs before Marque. The rest go on.
      if (conditional && route.status !== undefined && route.dest === undefined) return;
      throw fail(`${on} and ends routing before Marque runs. Enroll the final URL of the page`);
    }
    if (route.dest !== undefined) throw fail(`${on} and rewrites it`);
    if (route.status !== undefined) throw fail(`${on} and sets its status`);
    if (headers !== undefined) {
      if (!isPlainObject(headers)) throw fail("has headers that are not an object");
      let checked;
      try {
        checked = checkResponseHeaders(headers);
      } catch (error) {
        throw fail(`${on}: ${reasonOf(error)}`);
      }
      if (Object.values(headers).some((value) => CAPTURE_REFERENCE.test(value))) throw fail(`${on}: header values must not use $ captures`);
      // Leaving such a header out would silently lose it, for example one host's own CSP.
      if (conditional) throw fail(`${on}${isHit ? " in the hit phase" : ""} with has/missing conditions, which compact responses cannot evaluate`);
      const isSniffed = checked.some(([name, value]) => name === "x-content-type-options" && value.toLowerCase() !== "nosniff");
      for (const p of matched) {
        Object.assign(responseHeaders[p], Object.fromEntries(checked)); // a later route wins
        if (isSniffed && !sniffedBy.has(p)) sniffedBy.set(p, route.src);
      }
    }
    if (isHit && !route.continue) {
      if (conditional) throw fail(`${on} and ends the hit phase with has/missing conditions, which compact responses cannot evaluate`);
      for (const p of matched) stoppedInHit.add(p);
    }
  };

  for (const route of before) checkRoute(route, false);
  for (const route of hit) checkRoute(route, true);
  return { responseHeaders, sniffedBy };
}

// ---------------------------------------------------------------- the output folder and its state

/** Check the folder, and return the real files this run may read or replace. Changes nothing. */
function resolveOutput(outputDir) {
  const root = path.resolve(outputDir);
  const rootStat = lstatOrNull(root);
  if (rootStat?.isSymbolicLink()) throw new Error(`marque: refusing symlinked output directory: ${root}`);
  if (!rootStat?.isDirectory()) throw new Error(`marque: output directory is not a directory: ${root}`);
  const realRoot = realpathSync.native(root);
  const realPackage = realpathSync.native(PACKAGE_ROOT);
  if (within(realPackage, realRoot)) throw new Error(`marque: refusing to write inside the Marque package: ${root}`);
  if (within(realRoot, realPackage)) throw new Error(`marque: refusing to write to a folder that contains the Marque package: ${root}`);

  const parent = path.dirname(root);
  const configFile = path.join(root, "config.json");
  const staticDir = path.join(root, "static");
  const functionsDir = path.join(root, "functions");
  const configStat = lstatOrNull(configFile);
  if (!configStat) throw new Error(`marque: ${configFile} is missing. Run \`vercel build\` first, and give its .vercel/output folder`);
  if (!configStat.isFile()) throw new Error(`marque: refusing ${configFile}: it is a symlink or not a regular file`);
  for (const dir of [staticDir, functionsDir]) {
    const stat = lstatOrNull(dir);
    if (stat && !stat.isDirectory()) throw new Error(`marque: refusing ${dir}: it is a symlink or not a directory`);
  }
  if (lstatOrNull(path.join(parent, PREBUILT_MARKER_FILE))) {
    throw new Error(`marque: ${root} was built by prebuilt.mjs, which already adds Marque (${PREBUILT_MARKER_FILE}). Use one of the two`);
  }
  for (const dir of [root, functionsDir, parent]) {
    const leftover = entriesOf(dir).find((name) => LEFTOVER.test(name));
    if (leftover) {
      throw new Error(`marque: ${path.join(dir, leftover)} was left by an interrupted run, so this output may be incomplete. Delete it, run \`vercel build\` again, then run this again`);
    }
  }
  return { root, parent, configFile, staticDir, functionsDir, stateFile: stateFileForOutput(root) };
}

function parseConfig(bytes) {
  let config;
  try {
    config = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Error("marque: config.json is not valid JSON");
  }
  if (!isPlainObject(config) || config.version !== 3) throw new Error("marque: config.json is not a Build Output API version 3 config");
  const { routes = [] } = config;
  if (!Array.isArray(routes) || !routes.every(isPlainObject)) throw new Error("marque: config.json routes must be an array of objects");
  if (!routes.every((route) => typeof (route.handle === undefined ? route.src : route.handle) === "string")) {
    throw new Error("marque: every config.json route needs a src or a handle");
  }
  overridesOf(config);
  return config;
}

function readState(stateFile) {
  const stat = lstatOrNull(stateFile);
  if (!stat) return null;
  const invalid = (why) => new Error(`marque: ${stateFile} ${why}. Delete it, run \`vercel build\` again, then run this again`);
  if (!stat.isFile()) throw invalid("is a symlink or not a regular file");
  let state;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    throw invalid("is not valid JSON");
  }
  const isHash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  if (
    !isPlainObject(state) || state.builder !== BUILDER || state.version !== OVERLAY_STATE_VERSION ||
    typeof state.middlewarePath !== "string" || !/^[A-Za-z0-9_-]+$/.test(state.middlewarePath) ||
    typeof state.createdFunctionsDir !== "boolean" || typeof state.baseConfig !== "string" ||
    !isHash(state.baseConfigSha256) || !isHash(state.augmentedConfigSha256)
  ) throw invalid("is not a state file this version wrote");
  const baseConfigBytes = Buffer.from(state.baseConfig, "base64");
  if (sha256(baseConfigBytes) !== state.baseConfigSha256) throw invalid("is damaged");
  return { ...state, baseConfigBytes };
}

/**
 * What is in the folder now: Marque's own overlay (`active`), or a config.json without it, perhaps with
 * a state file from before the site was built again (`stale`).
 */
function inspectOutput({ configFile, functionsDir, stateFile }) {
  const configBytes = readFileSync(configFile);
  const state = readState(stateFile);
  const fresh = { configBytes, baseConfigBytes: configBytes, active: false, stale: state !== null, middlewarePath: null, createdFunctionsDir: false };
  if (!state) return fresh;
  const { middlewarePath, createdFunctionsDir, baseConfigBytes } = state;
  if (sha256(configBytes) === state.augmentedConfigSha256) {
    return { configBytes, baseConfigBytes, active: true, stale: false, middlewarePath, createdFunctionsDir };
  }
  const isRouted = (parseConfig(configBytes).routes ?? []).some((route) => route.middlewarePath === middlewarePath);
  if (isRouted || lstatOrNull(path.join(functionsDir, `${middlewarePath}.func`))) {
    throw new Error("marque: config.json was modified after Marque added its routes, so the original cannot be restored safely. Run `vercel build` again, then run this again");
  }
  return fresh;
}

// ---------------------------------------------------------------- writing

function writeFile(root, rel, data) {
  const file = path.join(root, ...rel.split("/"));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
}

/** The temporary names of one run, on the same file system as what they replace. */
function temporaryNames({ root, parent, functionsDir }) {
  const id = `${process.pid}-${randomBytes(6).toString("hex")}`;
  return {
    stage: path.join(functionsDir, `.marque-overlay-stage-${id}`),
    previous: path.join(functionsDir, `.marque-overlay-prev-${id}`),
    config: path.join(root, `.marque-overlay-config-${id}.tmp`),
    state: path.join(parent, `.marque-overlay-state-${id}.tmp`),
  };
}

/** Run every undo step, even after one fails, then throw the error that made them necessary. */
function undoAndThrow(error, steps) {
  const failures = [];
  for (const step of steps) {
    try {
      step();
    } catch (failure) {
      failures.push(failure.message);
    }
  }
  if (failures.length === 0) throw error;
  throw new Error(`marque: ${reasonOf(error)}. The output could not be restored either (${failures.join("; ")}). Run \`vercel build\` again before you deploy`, { cause: error });
}

/** Put `bytes` back as config.json, in one step. */
function restoreConfig(configFile, temporary, bytes) {
  writeFileSync(temporary, bytes, { flag: "wx" });
  renameSync(temporary, configFile);
}

/** Delete the function that was replaced or removed. The change itself is complete by now, and is not undone. */
function deletePrevious(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    throw new Error(`marque: the output is complete, but ${dir} could not be deleted (${error.message}). Delete it before you deploy`, { cause: error });
  }
}

/** Put the function, config.json and the state file in place, or leave all three as they were. */
function commitOverlay(output, { files, configText, priorConfigBytes, previousFunction, functionName, createState }) {
  const { configFile, functionsDir, stateFile } = output;
  const temporary = temporaryNames(output);
  const target = path.join(functionsDir, functionName);
  const previous = previousFunction && path.join(functionsDir, previousFunction);
  const createdFunctionsDir = !lstatOrNull(functionsDir);
  let moved = false;
  let placed = false;
  let configured = false;
  try {
    if (createdFunctionsDir) mkdirSync(functionsDir);
    mkdirSync(temporary.stage);
    for (const [name, data] of files) writeFile(temporary.stage, name, data);
    writeFileSync(temporary.config, configText, { flag: "wx" });
    writeFileSync(temporary.state, createState(createdFunctionsDir), { flag: "wx" });

    if (previous && lstatOrNull(previous)) {
      renameSync(previous, temporary.previous);
      moved = true;
    }
    renameSync(temporary.stage, target);
    placed = true;
    renameSync(temporary.config, configFile);
    configured = true;
    renameSync(temporary.state, stateFile); // last, so a failure never leaves a new state file
  } catch (error) {
    undoAndThrow(error, [
      () => { if (configured) restoreConfig(configFile, temporary.config, priorConfigBytes); },
      () => { if (placed) rmSync(target, { recursive: true, force: true }); },
      () => { if (moved) renameSync(temporary.previous, previous); },
      () => rmSync(temporary.stage, { recursive: true, force: true }),
      () => rmSync(temporary.config, { force: true }),
      () => rmSync(temporary.state, { force: true }),
      () => { if (createdFunctionsDir && lstatOrNull(functionsDir) && readdirSync(functionsDir).length === 0) rmdirSync(functionsDir); },
    ]);
  }
  deletePrevious(temporary.previous);
}

/** Put the original config.json back and remove Marque's function and state file, or change nothing. */
function removeOverlay(output, { baseConfigBytes, priorConfigBytes, previousFunction, createdFunctionsDir }) {
  const { configFile, functionsDir, stateFile } = output;
  const temporary = temporaryNames(output);
  const previous = path.join(functionsDir, previousFunction);
  let moved = false;
  let configured = false;
  try {
    writeFileSync(temporary.config, baseConfigBytes, { flag: "wx" });
    if (lstatOrNull(previous)) {
      renameSync(previous, temporary.previous);
      moved = true;
    }
    renameSync(temporary.config, configFile);
    configured = true;
    rmSync(stateFile); // last, so a failure never loses the original config
  } catch (error) {
    undoAndThrow(error, [
      () => { if (configured) restoreConfig(configFile, temporary.config, priorConfigBytes); },
      () => { if (moved) renameSync(temporary.previous, previous); },
      () => rmSync(temporary.config, { force: true }),
    ]);
  }
  deletePrevious(temporary.previous);
  if (createdFunctionsDir && lstatOrNull(functionsDir) && readdirSync(functionsDir).length === 0) rmdirSync(functionsDir);
}

// ---------------------------------------------------------------- overlay

/**
 * Add Marque to a complete Build Output API v3 folder, or remove it. The result is the final output, ready
 * for `vercel deploy --prebuilt`: run it after `vercel build`, when the site's own routes, headers and
 * functions are all there. For Vercel's own Git or CLI build of a static site, see buildNativeStaticOutput().
 *
 * Running it again replaces what the last run added, so new options or paths never pile up. A refused run
 * writes nothing, and neither does one that finds the output already as asked.
 * @param {object} options
 * @param {string} options.outputDir the folder that holds config.json, usually .vercel/output
 * @param {string[]} [options.paths] exact enrolled paths; ignored when `enabled` is false
 * @param {boolean} [options.enabled] false restores the original output (rollback)
 * @param {boolean} [options.analytics] log one marque.response.v1 JSON line per reader visit
 * @param {boolean} [options.analyticsHttp] POST each event to a collector you run. The deployment reads
 *   MARQUE_ANALYTICS_URL and MARQUE_ANALYTICS_TOKEN from its own environment. This build never does
 * @param {object | false} [options.analyticsPostHog] send each event straight to a PostHog project, alone or as well as
 *   `analytics`, but not with `analyticsHttp`: `{ siteId, host, tokenEnv, hostEnv }`, as normalizePostHogOptions()
 *   describes. The deployment reads the project token from its own environment. This build never does. A
 *   "production" build sends only from Vercel's production environment, and a "test" build only outside it
 * @param {string} [options.analyticsEnv] "production" (default) or "test". Required with `analyticsPostHog`
 * @param {boolean} [options.previewOidcSelfAccess] for a collector in the same preview deployment, behind
 *   Deployment Protection: send Vercel's OIDC token to that deployment only, and allow a root-relative
 *   MARQUE_ANALYTICS_URL. Needs `analyticsHttp` and `analyticsEnv` "test"
 * @param {boolean} [options.profile] for measuring a preview: compact pages carry `Server-Timing` and `X-Marque-Region`
 * @param {boolean} [options.markdown] answer a reader whose Accept header prefers text/markdown with a Markdown
 *   version of the page, where that is smaller than its compact HTML. Refused when, for a page that has one, the
 *   site's own X-Robots-Tag or Link lacks what its `<head>` says, or its X-Content-Type-Options is not nosniff,
 *   because Vercel may put that value over the function's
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
 * @param {string} [options.middlewarePath] function name under functions/
 * @param {boolean} [options.quiet]
 * @returns {Promise<object>} a summary. `changed` is false when the output already was as asked.
 *   `routesBefore` and `routesAfter` count config.json's routes, and each `enrolledSummary` entry has the
 *   site's own `responseHeaders` that its compact page carries. With actions, `actions` has each one's `path`,
 *   `endpoint` and `endpointStatus`: "function" when this output has a function there, or else "unverified". With
 *   `actionIds` that count something, `actionIds` has those aliases by endpoint
 */
export async function overlayBuildOutput({
  outputDir, paths = [], enabled = true, analytics = false, analyticsHttp = false, analyticsPostHog = false, analyticsEnv,
  previewOidcSelfAccess = false, profile = false, markdown = false, markdownForReaders = false, metrics = false, siteOrigin = null, observeAgents = false,
  markdownByAccept = false, trustVercelVerifiedBot = false, agentIpRanges = null, actions, actionIds, middlewarePath = DEFAULT_MIDDLEWARE_PATH, quiet = false,
} = {}) {
  if (typeof outputDir !== "string" || outputDir === "") throw new TypeError("marque: outputDir is required");
  if (typeof enabled !== "boolean") throw new TypeError("marque: enabled must be true or false");
  const posthog = resolvePostHog({ analyticsPostHog, analyticsHttp, analyticsEnv });
  const resolvedAnalyticsEnv = analyticsEnv === undefined ? "production" : analyticsEnv;
  if (!EVENT_ENVIRONMENTS.includes(resolvedAnalyticsEnv)) throw new TypeError(`marque: analyticsEnv must be one of ${EVENT_ENVIRONMENTS.join(", ")}`);
  assertMiddlewarePath(middlewarePath);
  for (const [name, value] of Object.entries({ previewOidcSelfAccess, markdown, markdownForReaders, metrics })) {
    if (typeof value !== "boolean") throw new TypeError(`marque: ${name} must be true or false`);
  }
  const origin = assertSiteOrigin(siteOrigin);
  if (previewOidcSelfAccess && !(analyticsHttp === true && resolvedAnalyticsEnv === "test")) {
    throw new TypeError('marque: previewOidcSelfAccess needs analyticsHttp and analyticsEnv "test"');
  }
  const enrolled = enabled ? checkPaths(paths) : [];
  if (enabled && enrolled.length === 0) throw new TypeError("marque: name at least one enrolled path, or turn Marque off");
  const isMeasured = hasActiveMetrics({ metrics, analytics, analyticsHttp, analyticsPostHog: posthog });
  const observation = resolveObservation({
    markdown, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, analytics, analyticsHttp, analyticsPostHog: posthog,
  });
  const ids = resolveActionIds(actionIds);
  const prepared = resolveActions(actions, { enabled, paths: enrolled, siteOrigin: origin, middlewarePath });

  const output = resolveOutput(outputDir);
  const { root, staticDir, functionsDir, stateFile } = output;
  const current = inspectOutput(output);
  const previousFunction = current.middlewarePath && `${current.middlewarePath}.func`;
  const currentRoutes = parseConfig(current.configBytes).routes ?? [];
  const routesBefore = currentRoutes.length;
  const summary = {
    outputDir: root, stateFile, enabled, changed: false, staleState: current.stale, middlewarePath, paths: enrolled,
    analytics: enabled && analytics === true, analyticsHttp: enabled && analyticsHttp === true,
    analyticsPostHog: enabled && posthog !== null ? { ...posthog } : false, analyticsEnv: resolvedAnalyticsEnv,
    previewOidcSelfAccess: enabled && previewOidcSelfAccess, profile: enabled && profile === true,
    markdown: enabled && markdown, markdownForReaders: enabled && markdown && markdownForReaders, metrics: enabled && isMeasured, siteOrigin: origin, ...summarizeObservation(observation, enabled), routesBefore, routesAfter: routesBefore,
    funcBytes: 0, funcGzipBytes: 0, edgeLimitBytes: EDGE_BUNDLE_LIMIT_BYTES, enrolledSummary: [],
  };
  const finish = (changes) => {
    Object.assign(summary, changes);
    if (!quiet) console.log(describeOverlay(summary, { markdownForReaders, metrics, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, actionIds: ids }));
    return summary;
  };

  const orphanError = (name) => new Error(`marque: the output still has ${name} but ${stateFile} is ${current.stale ? "from an earlier build" : "missing"}, so the original cannot be restored. Run \`vercel build\` again`);

  if (!enabled) {
    if (current.active) {
      removeOverlay(output, { ...current, priorConfigBytes: current.configBytes, previousFunction });
      return finish({ changed: true, middlewarePath: current.middlewarePath, routesAfter: (parseConfig(current.baseConfigBytes).routes ?? []).length });
    }
    // Without a state file the original is unknown. Saying "off" here would leave Marque's function in place.
    const isPresent = currentRoutes.some((route) => route.middlewarePath === middlewarePath) || lstatOrNull(path.join(functionsDir, `${middlewarePath}.func`));
    const orphan = isPresent ? middlewarePath : findOrphanedMarqueMiddleware(currentRoutes, functionsDir);
    if (orphan !== null) throw orphanError(orphan);
    if (current.stale) rmSync(stateFile);
    return finish({});
  }

  const baseConfig = parseConfig(current.baseConfigBytes);
  const { routes = [] } = baseConfig;
  const overrides = overridesOf(baseConfig);
  assertMiddlewarePathFree({ middlewarePath, routes, overrides, staticDir, functionsDir, owned: previousFunction });
  if (!current.active) {
    // Never keep a config.json that has Marque in it as the original.
    const orphan = findOrphanedMarqueMiddleware(routes, functionsDir);
    if (orphan !== null) throw orphanError(orphan);
  }
  const internalRoute = createInternal404Route(middlewarePath);
  const reserved = enrolled.find((p) => new RegExp(internalRoute.src, "i").test(p));
  if (reserved !== undefined) throw new TypeError(`marque: ${reserved} is reserved for the middleware function`);

  const phases = splitRoutes(routes);
  const { responseHeaders, sniffedBy } = responseHeadersFor(phases, enrolled, { markdownByAccept: observation.signals.markdownByAccept });
  assertActionEndpoints(prepared, {
    paths: enrolled, siteOrigin: origin, routes: phases.before, compileRoute: ({ src, caseSensitive }) => compileVercelSrc(src, caseSensitive),
  });
  for (const enrolledPath of prepared.paths) assertActionAllowedByCsp(prepared, enrolledPath, responseHeaders[enrolledPath]);
  const augmentedRoutes = [
    internalRoute, ...phases.before, ...createMiddlewareRoutesForPaths(enrolled, middlewarePath, observation.signals), ...phases.rest,
  ];
  if (augmentedRoutes.length > VERCEL_MAX_ROUTES) {
    throw new Error(`marque: config.json would have ${augmentedRoutes.length} routes, over Vercel's ${VERCEL_MAX_ROUTES}. Enroll fewer pages`);
  }

  const pages = {};
  const markdownHeaders = {};
  const deliveredActions = {};
  const enrolledSummary = [];
  const staticFiles = listStatic(staticDir);
  for (const enrolledPath of enrolled) {
    const collision = findFunctionFor(functionsDir, enrolledPath, previousFunction);
    if (collision) throw new Error(`marque: ${enrolledPath} is also served by a function: ${collision}`);
    const source = findInStatic(staticDir, staticFiles, overrides, enrolledPath);
    if (!source) throw new Error(`marque: no static HTML file for enrolled path ${enrolledPath}`);
    const { page, summary: pageSummary, markdownMetadata, deliveredActions: delivered = [] } = await optimizeEnrolledHtml(
      readFileSync(source.file), enrolledPath, source.rel, { markdown, metrics: isMeasured, siteOrigin: origin, actions: prepared });
    pages[enrolledPath] = page;
    deliveredActions[enrolledPath] = delivered;
    if (page.markdown !== undefined) { // a page without one is only ever HTML, whatever the reader prefers
      // Vercel may put a route's value over the function's own, and Markdown must never be sniffed as HTML.
      if (sniffedBy.has(enrolledPath)) {
        throw new Error(`marque: the config.json route ${JSON.stringify(sniffedBy.get(enrolledPath))} matches enrolled path ${enrolledPath}: x-content-type-options must be nosniff for Markdown responses`);
      }
      markdownHeaders[enrolledPath] = buildMarkdownResponseHeaders(responseHeaders[enrolledPath], markdownMetadata);
      assertMarkdownHeadersKept(enrolledPath, responseHeaders[enrolledPath], markdownHeaders[enrolledPath]);
      checkResponseHeaders(markdownHeaders[enrolledPath]);
    }
    enrolledSummary.push({ ...pageSummary, responseHeaders: { ...responseHeaders[enrolledPath] } });
  }
  const bundle = createFunctionBundle({
    pages, responseHeaders, markdownHeaders, analytics: analytics === true, analyticsHttp: analyticsHttp === true, analyticsPostHog: posthog,
    analyticsEnv: resolvedAnalyticsEnv, profile: profile === true, previewOidcSelfAccess, markdown, markdownForReaders, metrics: isMeasured, ...observation.options, deliveredActions, actionIds: ids,
    middlewarePath, generator: "adapters/vercel/overlay.mjs",
  });

  const configText = `${json({ ...baseConfig, routes: augmentedRoutes })}\n`;
  const createState = (createdFunctionsDir) => `${json({
    builder: BUILDER,
    version: OVERLAY_STATE_VERSION,
    middlewarePath,
    createdFunctionsDir: createdFunctionsDir || current.createdFunctionsDir,
    baseConfigSha256: sha256(current.baseConfigBytes),
    augmentedConfigSha256: sha256(configText),
    baseConfig: current.baseConfigBytes.toString("base64"),
  })}\n`;
  const functionName = `${middlewarePath}.func`;
  const changed = !current.configBytes.equals(Buffer.from(configText)) || !holdsExactly(path.join(functionsDir, functionName), bundle.files);
  const isUpToDate = !changed && current.active && current.middlewarePath === middlewarePath &&
    readFileSync(stateFile, "utf8") === createState(current.createdFunctionsDir);
  if (!isUpToDate) commitOverlay(output, { files: bundle.files, configText, priorConfigBytes: current.configBytes, previousFunction, functionName, createState });
  const endpointStatus = (endpoint) => (findFunctionFor(functionsDir, new URL(endpoint, origin).pathname, functionName) ? "function" : "unverified");
  return finish({
    changed, routesAfter: augmentedRoutes.length, funcBytes: bundle.bytes, funcGzipBytes: bundle.gzipBytes, enrolledSummary,
    ...summarizeActions(prepared, (endpoint) => ({ endpointStatus: endpointStatus(endpoint) })),
    ...(bundle.actionIds && { actionIds: bundle.actionIds }),
  });
}

function describeOverlay(summary, requested) {
  const {
    outputDir, enabled, changed, previewOidcSelfAccess, profile, funcBytes, funcGzipBytes, edgeLimitBytes, enrolledSummary,
  } = summary;
  if (!enabled) return changed ? `marque: removed from ${outputDir}, original config.json restored` : `marque: not in ${outputDir}, nothing to remove`;
  return [
    `marque: ${changed ? "added to" : "already up to date in"} ${outputDir}`,
    ...describePages(enrolledSummary),
    `  function      ${funcBytes} bytes, ${funcGzipBytes} after gzip (limit ${edgeLimitBytes})`,
    describeAnalytics(summary),
    ...describeExtras(summary, requested),
    ...(previewOidcSelfAccess ? ["  self-access   on, for previews only: events may go to this same protected deployment"] : []),
    ...(profile ? ["  profile       on, for previews only: compact pages carry Server-Timing and X-Marque-Region"] : []),
  ].join("\n");
}

// ---------------------------------------------------------------- a whole output for a prebuilt static site

const NATIVE_BUILDER = `${BUILDER}#buildNativeStaticOutput`;
/** Records what buildNativeStaticOutput() wrote. Kept beside output/, so Vercel never uploads it. */
const NATIVE_MARKER_FILE = ".marque-native-static.json";
const NATIVE_LEFTOVER = /^\.marque-native-(?:stage-|prev-|.*\.tmp$)/;

const hasExactKeys = (value, keys) =>
  isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** Copies of `{ src, headers }` rules, or of routes that also have `continue: true`, checked. */
function checkHeaderRoutes(routes, name, { isRoute }) {
  const shape = isRoute ? "{ src, headers, continue: true }" : "{ src, headers }";
  if (!Array.isArray(routes)) throw new TypeError(`marque: ${name} must be an array of ${shape}`);
  return routes.map((route, index) => {
    const fail = (why) => new TypeError(`marque: ${name}[${index}] ${why}`);
    if (!hasExactKeys(route, ["src", "headers", ...(isRoute ? ["continue"] : [])]) || (isRoute && route.continue !== true)) {
      throw fail(`must be exactly ${shape}`);
    }
    const { src, headers } = route;
    if (typeof src !== "string" || src === "") throw fail("needs a non-empty src");
    try {
      compileVercelSrc(src);
    } catch {
      throw fail(`src is not a valid regular expression: ${JSON.stringify(src)}`);
    }
    if (!isPlainObject(headers) || Object.keys(headers).length === 0) throw fail("headers must be a non-empty object");
    for (const [header, value] of Object.entries(headers)) {
      try {
        if (typeof value !== "string") throw new TypeError();
        new Headers([[header, value]]);
      } catch {
        throw fail(`${JSON.stringify(header)} is not a valid header`);
      }
    }
    return { src, headers: { ...headers }, continue: true };
  });
}

/** Minute, hour, day of month, month and day of week. Vercel takes numbers only, no names. */
const CRON_FIELDS = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
const CRON_PART = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/;

function isCronSchedule(schedule) {
  if (typeof schedule !== "string") return false;
  const fields = schedule.split(" ");
  if (fields.length !== CRON_FIELDS.length) return false;
  if (fields[2] !== "*" && fields[4] !== "*") return false; // Vercel refuses a schedule that sets both days
  return fields.every((field, i) => field.split(",").every((part) => {
    const match = CRON_PART.exec(part);
    if (!match) return false;
    const [min, max] = CRON_FIELDS[i];
    const from = match[1] === undefined ? min : Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    const step = match[3] === undefined ? 1 : Number(match[3]);
    return from >= min && from <= to && to <= max && step >= 1 && step <= max;
  }));
}

function checkCrons(crons) {
  if (!Array.isArray(crons)) throw new TypeError("marque: crons must be an array of { path, schedule }");
  return crons.map((cron, index) => {
    if (!hasExactKeys(cron, ["path", "schedule"])) throw new TypeError(`marque: crons[${index}] must be exactly { path, schedule }`);
    assertExactPath(cron.path);
    if (!isCronSchedule(cron.schedule)) {
      throw new TypeError(`marque: crons[${index}] schedule is not a cron expression Vercel accepts: ${JSON.stringify(cron.schedule)}`);
    }
    return { path: cron.path, schedule: cron.schedule };
  });
}

/** Check the site's .vercel folder. Changes nothing, and does not look at files it does not know. */
function resolveNativeOutput(siteDir) {
  const site = path.resolve(siteDir);
  assertPlainDirectory(site, "site directory", { required: true });
  const vercelDir = path.join(site, ".vercel");
  const outputDir = path.join(vercelDir, "output");
  assertPlainDirectory(vercelDir, ".vercel directory");
  assertPlainDirectory(outputDir, "output directory");

  // The package may well be inside the site, in node_modules. It must only be clear of .vercel.
  const realPackage = realpathSync.native(PACKAGE_ROOT);
  for (const dir of [vercelDir, outputDir]) {
    const real = realTarget(dir);
    if (within(realPackage, real)) throw new Error(`marque: refusing to write inside the Marque package: ${dir}`);
    if (within(real, realPackage)) throw new Error(`marque: refusing to write to a folder that contains the Marque package: ${dir}`);
  }
  for (const name of entriesOf(vercelDir)) {
    const file = path.join(vercelDir, name);
    if (name === PREBUILT_MARKER_FILE || name === path.basename(stateFileForOutput(outputDir))) {
      throw new Error(`marque: ${file} belongs to another way of adding Marque to this output. Use one of them`);
    }
    if (NATIVE_LEFTOVER.test(name)) {
      throw new Error(`marque: ${file} was left by an interrupted build (.marque-native-prev-* is the output before it). Move or delete it, then build again`);
    }
  }
  return { vercelDir, outputDir, markerFile: path.join(vercelDir, NATIVE_MARKER_FILE) };
}

/** The marker as `{ bytes, functions, configSha256 }`, or null when there is none. */
function readNativeMarker(markerFile) {
  const stat = lstatOrNull(markerFile);
  if (!stat) return null;
  const invalid = (why) => new Error(`marque: ${markerFile} ${why}, so the output beside it cannot be verified. Check that output, delete both, then build again`);
  if (!stat.isFile()) throw invalid("is a symlink or not a regular file");
  const bytes = readFileSync(markerFile);
  let marker;
  try {
    marker = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalid("is not valid JSON");
  }
  const { builder, version, middlewarePath, functions, configSha256 } = isPlainObject(marker) ? marker : {};
  const isNamed = middlewarePath === null || (typeof middlewarePath === "string" && /^[A-Za-z0-9_-]+$/.test(middlewarePath));
  if (
    builder !== NATIVE_BUILDER || version !== 1 || !isNamed || typeof configSha256 !== "string" || !/^[0-9a-f]{64}$/.test(configSha256) ||
    !isDeepStrictEqual(functions, middlewarePath === null ? [] : [`${middlewarePath}.func`])
  ) throw invalid("is not a marker this version wrote");
  return { bytes, functions, configSha256 };
}

/** Throws unless the output folder is still what the marker describes, so nothing else is ever deleted. */
function assertManagedOutput(outputDir, { functions, configSha256 }) {
  const refuse = (what) => {
    throw new Error(`marque: ${what} since Marque built this output. Refusing to replace or delete it. Move or delete ${outputDir} and its ${NATIVE_MARKER_FILE}, then build again`);
  };
  const assertOnly = (dir, allowed) => {
    const extra = entriesOf(dir).find((name) => !allowed.includes(name));
    if (extra !== undefined) refuse(`${path.join(dir, extra)} was added`);
  };
  const functionsDir = path.join(outputDir, "functions");
  const configFile = path.join(outputDir, "config.json");
  assertOnly(outputDir, ["config.json", "static", ...(functions.length > 0 ? ["functions"] : [])]);
  for (const dir of [path.join(outputDir, "static"), functionsDir]) {
    const stat = lstatOrNull(dir);
    if (stat && !stat.isDirectory()) refuse(`${dir} was replaced`);
  }
  assertOnly(functionsDir, functions);
  if (!lstatOrNull(configFile)?.isFile() || sha256(readFileSync(configFile)) !== configSha256) refuse(`${configFile} was changed`);
}

/** config.json `overrides` that serve every HTML file without its .html suffix. */
function cleanUrlOverrides(files) {
  const plain = new Set(files.filter((file) => !file.endsWith(".html")));
  return Object.fromEntries(files.filter((file) => file.endsWith(".html")).map((file) => {
    const served = file.slice(0, -".html".length);
    if (served === "" || served.endsWith("/")) throw new Error(`marque: ${file} has no name before .html, so it has no clean URL`);
    if (plain.has(served)) throw new Error(`marque: ${file} and ${served} would both be served at /${served}. Rename one of them`);
    return [file, { path: served }];
  }));
}

function removeIfEmpty(dir) {
  if (lstatOrNull(dir) && readdirSync(dir).length === 0) rmdirSync(dir);
}

/**
 * Run `change`, which replaces or removes the output folder, with the old folder moved aside. If it
 * fails, the old folder and marker go back. If even that fails, the old folder is kept and named.
 * `undo` first puts away what `change` left in its place.
 */
function replaceNativeOutput({ vercelDir, outputDir, markerFile }, { hadOutput, markerBytes, change, undo }) {
  const id = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const previous = path.join(vercelDir, `.marque-native-prev-${id}`);
  let moved = false;
  try {
    if (hadOutput) {
      renameSync(outputDir, previous);
      moved = true;
    }
    change();
  } catch (error) {
    try {
      undo();
      if (moved) renameSync(previous, outputDir);
      const now = lstatOrNull(markerFile) ? readFileSync(markerFile) : null;
      if (markerBytes === null && now) rmSync(markerFile);
      if (markerBytes !== null && !now?.equals(markerBytes)) {
        const temporary = path.join(vercelDir, `.marque-native-marker-${id}.tmp`);
        writeFileSync(temporary, markerBytes, { flag: "wx" });
        renameSync(temporary, markerFile);
      }
    } catch (failure) {
      const backupRetained = moved && lstatOrNull(previous) !== null;
      const advice = backupRetained ? `It is kept in ${previous}: move it back, or delete it and build again` : `Delete ${outputDir} and ${markerFile}, then build again`;
      const unrestored = new Error(`marque: ${reasonOf(error)}. The previous output could not be restored either (${failure.message}). ${advice}`, { cause: error });
      throw Object.assign(unrestored, { backupRetained });
    }
    throw error;
  }
  deletePrevious(previous);
}

/**
 * Write an intermediate <siteDir>/.vercel/output from a folder of prebuilt files, with clean URLs, and with
 * Marque unless `enabled` is false. Call it at the end of the site's build command, in Vercel's own Git or
 * CLI build. Vercel then merges in the headers and redirects of vercel.json and the functions in api/.
 *
 * Never deploy this output directly with `vercel deploy --prebuilt`: it has none of those yet. To add Marque
 * to a finished output, use overlayBuildOutput(). This function never reads vercel.json, so always derive
 * `headerRules` from it in code. Otherwise compact pages and browser pages can end up with different headers.
 *
 * It replaces or deletes only an output it built itself and that nothing changed since. A refused or
 * failed build leaves the previous output as it was. With Marque off and no crons there is nothing to
 * emit: an output it built is removed, and any other is left alone.
 * @param {object} options
 * @param {string} options.siteDir absolute path of the site's root, the folder that holds .vercel
 * @param {string} options.staticDir absolute path of the built files; never modified
 * @param {string[]} [options.paths] exact enrolled paths; ignored when `enabled` is false
 * @param {boolean} [options.enabled] whether readers get compact pages
 * @param {boolean} [options.analytics] as in overlayBuildOutput(), like the next fifteen
 * @param {boolean} [options.analyticsHttp]
 * @param {object | false} [options.analyticsPostHog]
 * @param {string} [options.analyticsEnv]
 * @param {boolean} [options.previewOidcSelfAccess]
 * @param {boolean} [options.profile]
 * @param {boolean} [options.markdown]
 * @param {boolean} [options.markdownForReaders]
 * @param {boolean} [options.metrics]
 * @param {string | null} [options.siteOrigin]
 * @param {boolean} [options.observeAgents]
 * @param {boolean} [options.markdownByAccept]
 * @param {boolean} [options.trustVercelVerifiedBot]
 * @param {object | null} [options.agentIpRanges]
 * @param {object[] | object} [options.actions]
 * @param {Record<string, string> | Map<string, string>} [options.actionIds]
 * @param {string} [options.middlewarePath]
 * @param {{ src: string, headers: Record<string, string> }[]} [options.headerRules] the header rules
 *   vercel.json sets, as regular expressions. They are checked and carried by compact pages, and left out
 *   of config.json because Vercel adds them there itself
 * @param {{ src: string, headers: Record<string, string>, continue: true }[]} [options.assetRoutes] header
 *   routes to write to config.json, such as caching for hashed assets
 * @param {{ path: string, schedule: string }[]} [options.crons] written to config.json
 * @param {boolean} [options.quiet]
 * @returns {Promise<object>} a summary. `emitted` says whether there is an output now, and `cleaned`
 *   whether an earlier one was removed
 */
export async function buildNativeStaticOutput({
  siteDir, staticDir, paths = [], enabled = true, analytics = false, analyticsHttp = false, analyticsPostHog = false, analyticsEnv,
  previewOidcSelfAccess = false, profile = false, markdown = false, markdownForReaders = false, metrics = false, siteOrigin = null, observeAgents = false,
  markdownByAccept = false, trustVercelVerifiedBot = false, agentIpRanges = null, actions, actionIds, middlewarePath = DEFAULT_MIDDLEWARE_PATH, headerRules = [], assetRoutes = [], crons = [], quiet = false,
} = {}) {
  for (const [name, dir] of Object.entries({ siteDir, staticDir })) {
    if (typeof dir !== "string" || !path.isAbsolute(dir)) throw new TypeError(`marque: ${name} must be an absolute path`);
  }
  for (const [name, value] of Object.entries({ enabled, analytics, analyticsHttp, previewOidcSelfAccess, profile, markdown, markdownForReaders, metrics, quiet })) {
    if (typeof value !== "boolean") throw new TypeError(`marque: ${name} must be true or false`);
  }
  const origin = assertSiteOrigin(siteOrigin);
  const posthog = resolvePostHog({ analyticsPostHog, analyticsHttp, analyticsEnv });
  const resolvedAnalyticsEnv = analyticsEnv === undefined ? "production" : analyticsEnv;
  if (!EVENT_ENVIRONMENTS.includes(resolvedAnalyticsEnv)) throw new TypeError(`marque: analyticsEnv must be one of ${EVENT_ENVIRONMENTS.join(", ")}`);
  assertMiddlewarePath(middlewarePath);
  if (previewOidcSelfAccess && !(analyticsHttp && resolvedAnalyticsEnv === "test")) {
    throw new TypeError('marque: previewOidcSelfAccess needs analyticsHttp and analyticsEnv "test"');
  }
  const observation = resolveObservation({
    markdown, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, analytics, analyticsHttp, analyticsPostHog: posthog,
  });
  const assets = checkHeaderRoutes(assetRoutes, "assetRoutes", { isRoute: true });
  const siteHeaders = checkHeaderRoutes(headerRules, "headerRules", { isRoute: false });
  const checkedCrons = checkCrons(crons);
  const enrolled = enabled ? checkPaths(paths) : [];
  if (enabled && enrolled.length === 0) throw new TypeError("marque: name at least one enrolled path, or turn Marque off");
  const ids = resolveActionIds(actionIds);
  const prepared = resolveActions(actions, { enabled, paths: enrolled, siteOrigin: origin, middlewarePath });

  const output = resolveNativeOutput(siteDir);
  const { vercelDir, outputDir, markerFile } = output;
  const marker = readNativeMarker(markerFile);
  const hadOutput = lstatOrNull(outputDir) !== null;
  if (hadOutput && marker) assertManagedOutput(outputDir, marker);
  const summary = {
    outputDir, markerFile, emitted: false, cleaned: false, changed: false, enabled, middlewarePath, paths: enrolled,
    analytics: enabled && analytics, analyticsHttp: enabled && analyticsHttp,
    analyticsPostHog: enabled && posthog !== null ? { ...posthog } : false, analyticsEnv: resolvedAnalyticsEnv,
    previewOidcSelfAccess: enabled && previewOidcSelfAccess, profile: enabled && profile,
    markdown: enabled && markdown, markdownForReaders: enabled && markdown && markdownForReaders, metrics: enabled && hasActiveMetrics({ metrics, analytics, analyticsHttp, analyticsPostHog: posthog }), siteOrigin: origin,
    ...summarizeObservation(observation, enabled),
    overrideCount: 0, routesCount: 0, crons: checkedCrons,
    funcBytes: 0, funcGzipBytes: 0, edgeLimitBytes: EDGE_BUNDLE_LIMIT_BYTES, enrolledSummary: [],
  };
  const finish = (changes) => {
    Object.assign(summary, changes);
    if (!quiet) console.log(describeNative(summary, { markdownForReaders, metrics, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, actionIds: ids }));
    return summary;
  };

  if (!enabled && checkedCrons.length === 0) {
    if (!marker) return finish({});
    if (hadOutput) {
      // The marker goes last, so a failure never leaves an output without it.
      replaceNativeOutput(output, { hadOutput, markerBytes: marker.bytes, change: () => rmSync(markerFile), undo: () => {} });
    } else {
      rmSync(markerFile);
    }
    removeIfEmpty(vercelDir);
    return finish({ cleaned: true, changed: true });
  }

  if (hadOutput && !marker) {
    throw new Error(`marque: ${outputDir} was not built by Marque (no ${NATIVE_MARKER_FILE}). Refusing to replace it. Move or delete it, then build again`);
  }
  const source = path.resolve(staticDir);
  assertPlainDirectory(source, "static directory", { required: true });
  const realSource = realpathSync.native(source);
  const realVercelDir = realTarget(vercelDir);
  if (within(realSource, realVercelDir) || within(realVercelDir, realSource)) {
    throw new Error("marque: the static directory must not contain the site's .vercel folder or be inside it");
  }
  const files = listPublicFiles(source, { reserved: [STATIC_ADAPTER_DIR, ...(enabled ? [middlewarePath] : [])] });
  const overrides = cleanUrlOverrides(files);
  const filesystem = { handle: "filesystem" };
  let routes = [...assets, filesystem];
  if (routes.length > VERCEL_MAX_ROUTES) {
    throw new Error(`marque: config.json would have ${routes.length} routes, over Vercel's ${VERCEL_MAX_ROUTES}. Give fewer assetRoutes`);
  }

  const createdVercelDir = !lstatOrNull(vercelDir);
  let stage = null;
  const cleanUp = () => {
    if (stage) rmSync(stage, { recursive: true, force: true });
    if (createdVercelDir) removeIfEmpty(vercelDir);
  };
  let overlay = null;
  try {
    if (createdVercelDir) mkdirSync(vercelDir);
    stage = mkdtempSync(path.join(vercelDir, `.marque-native-stage-${process.pid}-`));
    const staged = path.join(stage, "output");
    const stagedConfig = path.join(staged, "config.json");
    mkdirSync(path.join(staged, "static"), { recursive: true });
    for (const file of files) {
      const target = path.join(staged, "static", ...file.split("/"));
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(path.join(source, ...file.split("/")), target, constants.COPYFILE_EXCL);
    }
    if (enabled) {
      // The site's header rules are there only while the overlay reads them for the compact pages.
      writeFileSync(stagedConfig, `${json({ version: 3, routes: [...assets, ...siteHeaders, filesystem], overrides, crons: [] })}\n`);
      overlay = await overlayBuildOutput({
        outputDir: staged, paths: enrolled, analytics, analyticsHttp, analyticsPostHog: posthog, analyticsEnv: resolvedAnalyticsEnv,
        previewOidcSelfAccess, profile, markdown, markdownForReaders, metrics, siteOrigin: origin, ...observation.options, actions: prepared, actionIds: ids, middlewarePath, quiet: true,
      });
      routes = withoutSiteHeaders(parseConfig(readFileSync(stagedConfig)).routes, {
        middlewarePath, assets, siteHeaders, enrolled, filesystem, signalOptions: observation.signals,
      });
      rmSync(overlay.stateFile);
    }
    const configText = `${json({ version: 3, routes, overrides, crons: checkedCrons })}\n`;
    writeFileSync(stagedConfig, configText);
    const stagedMarker = path.join(stage, NATIVE_MARKER_FILE);
    writeFileSync(stagedMarker, `${json({
      builder: NATIVE_BUILDER,
      version: 1,
      middlewarePath: enabled ? middlewarePath : null,
      functions: enabled ? [`${middlewarePath}.func`] : [],
      configSha256: sha256(configText),
    })}\n`);

    let placed = false;
    replaceNativeOutput(output, {
      hadOutput,
      markerBytes: marker?.bytes ?? null,
      change: () => {
        renameSync(staged, outputDir);
        placed = true;
        renameSync(stagedMarker, markerFile);
      },
      undo: () => { if (placed) renameSync(outputDir, staged); },
    });
  } catch (error) {
    if (error.backupRetained !== true) {
      try {
        cleanUp();
      } catch {
        // The build's own error matters more. The next build names what is left.
      }
    }
    throw error;
  }
  cleanUp();
  return finish({
    emitted: true, changed: true, overrideCount: Object.keys(overrides).length, routesCount: routes.length,
    funcBytes: overlay?.funcBytes ?? 0, funcGzipBytes: overlay?.funcGzipBytes ?? 0, enrolledSummary: overlay?.enrolledSummary ?? [],
    ...(overlay?.actions && { actions: overlay.actions }),
    ...(overlay?.actionIds && { actionIds: overlay.actionIds }),
  });
}

/**
 * The overlay's routes without the site's own header rules, after checking that all of them are as this build made
 * them. `signalOptions` are the ones the overlay gave createMiddlewareRoutesForPaths().
 */
function withoutSiteHeaders(routes, { middlewarePath, assets, siteHeaders, enrolled, filesystem, signalOptions }) {
  const before = [createInternal404Route(middlewarePath), ...assets];
  const after = [...createMiddlewareRoutesForPaths(enrolled, middlewarePath, signalOptions), filesystem];
  if (!isDeepStrictEqual(routes, [...before, ...siteHeaders, ...after])) throw new Error("marque: the staged config.json does not have the routes this build wrote");
  return [...before, ...after];
}

function describeNative(summary, requested) {
  const { outputDir, emitted, cleaned, enabled, overrideCount, routesCount, crons, funcGzipBytes, enrolledSummary } = summary;
  if (!emitted) return cleaned ? `marque: off, removed the output it built in ${outputDir}` : "marque: off, nothing to build or remove";
  return [
    `marque: built ${outputDir}: ${overrideCount} clean URLs, ${routesCount} routes, ${crons.length} crons`,
    ...describePages(enrolledSummary),
    enabled ? `  function      ${funcGzipBytes} bytes after gzip` : "  Marque        off: no function and no Marque routes",
    ...(summary.analyticsPostHog ? [describeAnalytics(summary)] : []),
    ...describeExtras(summary, requested),
  ].join("\n");
}

// ---------------------------------------------------------------- CLI

const USAGE = `usage: node adapters/vercel/overlay.mjs --output-dir <dir> (--paths /a/,/b/ | --paths-file <file> | --off) [options]

  --output-dir <dir>       an existing Build Output API v3 folder, usually .vercel/output
  --paths <list>           exact enrolled paths, comma-separated
  --paths-file <file>      the same as a JSON array of strings, instead of --paths
  --off                    remove Marque and restore the original config.json (rollback); paths are ignored
  --analytics-json         log one marque.response.v1 JSON line per reader visit (off by default)
  --analytics-http         POST each event to your own HTTPS collector (off by default). Works with or without
                           --analytics-json. Set MARQUE_ANALYTICS_URL and MARQUE_ANALYTICS_TOKEN on the
                           deployment: they are read there, never by this build
${POSTHOG_USAGE}
  --analytics-env <env>    production (default) or test, for every kind of analytics. Required with
                           --analytics-posthog
  --preview-oidc-self-access
                           for a collector in the same protected preview deployment: send it Vercel's OIDC
                           token, and allow a root-relative MARQUE_ANALYTICS_URL such as /api/marque-events/.
                           Needs --analytics-http and --analytics-env test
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
  --middleware-path <name> function name (default ${DEFAULT_MIDDLEWARE_PATH})
  --quiet                  print nothing on success
  --help                   show this help`;

const FLAGS = {
  "output-dir": { type: "string" }, paths: { type: "string" }, "paths-file": { type: "string" }, off: { type: "boolean" },
  "analytics-json": { type: "boolean" }, "analytics-http": { type: "boolean" }, "analytics-env": { type: "string" }, ...POSTHOG_FLAGS,
  "preview-oidc-self-access": { type: "boolean" }, profile: { type: "boolean" }, markdown: { type: "boolean" },
  metrics: { type: "boolean" }, "site-origin": { type: "string" }, actions: { type: "string" }, "action-ids": { type: "string" }, "middleware-path": { type: "string" },
  "observe-agents": { type: "boolean" }, "markdown-for-readers": { type: "boolean" }, "markdown-by-accept": { type: "boolean" }, "trust-vercel-verified-bot": { type: "boolean" },
  quiet: { type: "boolean" }, help: { type: "boolean", short: "h" },
};

function readPathsFile(file) {
  let paths;
  try {
    paths = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("marque: --paths-file is not a readable JSON file");
  }
  if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string")) throw new Error("marque: --paths-file must hold a JSON array of strings");
  return paths;
}

/** @returns {Promise<number>} exit code: 0 done, 1 build refused, 2 bad arguments */
export async function main(argv = process.argv.slice(2), log = console) {
  let flags;
  let analyticsPostHog = false;
  try {
    flags = parseArgs({ args: argv, options: FLAGS }).values;
    if (!flags.help) {
      if (!flags["output-dir"]) throw new Error("--output-dir is required");
      if (!flags.off) {
        if (flags.paths !== undefined && flags["paths-file"] !== undefined) throw new Error("give --paths or --paths-file, not both");
        if (!flags.paths && !flags["paths-file"]) throw new Error("--paths or --paths-file is required unless --off is given");
      }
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
    const listed = () => (flags["paths-file"] ? readPathsFile(flags["paths-file"]) : flags.paths.split(",").map((p) => p.trim()).filter(Boolean));
    const actions = flags.actions === undefined ? undefined : readActionsFile(flags.actions);
    const actionIds = flags["action-ids"] === undefined ? undefined : readActionIds(flags["action-ids"]);
    const summary = await overlayBuildOutput({
      outputDir: flags["output-dir"],
      paths: flags.off ? [] : listed(),
      enabled: !flags.off,
      analytics: flags["analytics-json"],
      analyticsHttp: flags["analytics-http"],
      analyticsPostHog,
      analyticsEnv: flags["analytics-env"],
      previewOidcSelfAccess: flags["preview-oidc-self-access"],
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
      quiet: true,
    });
    if (!flags.quiet) log.log(describeOverlay(summary, {
      markdownForReaders: flags["markdown-for-readers"], metrics: flags.metrics, observeAgents: flags["observe-agents"], markdownByAccept: flags["markdown-by-accept"],
      trustVercelVerifiedBot: flags["trust-vercel-verified-bot"], actionIds: resolveActionIds(actionIds),
    }));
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
