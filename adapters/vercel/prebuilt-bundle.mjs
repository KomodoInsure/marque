// What a Vercel build needs to put Marque's Edge function and routes in a Build Output API v3 folder:
// the function bundle, the enrolled page's build-time optimization, and the routes. prebuilt.mjs builds
// a whole output folder with it, and overlay.mjs adds Marque to one that `vercel build` wrote.
//
// Node 22+, no dependencies, no network. It writes no files. It does not import middleware.mjs, so an
// npm install of the overlay needs only overlay.mjs, this file, prebuilt-runtime.mjs, rewrites.mjs and
// contracts.mjs beside core/ and analytics/.
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

import { EVENT_ENVIRONMENTS, isSafeActionAlias, isSafeRoutePath } from "../../analytics/schema.mjs";
import {
  admitDeclaredActions, compareActionContracts, parseMarkdownActions, selectDeclaredActions, toDeclaredActionContracts,
} from "../../core/actions.mjs";
import { AGENT_FAMILIES } from "../../core/agents.mjs";
import { extractActions, optimize, prepareActions } from "../../core/index.mjs";
import { assertObservationOptions, assertSiteOrigin, normalizeAgentIpRanges } from "./contracts.mjs";
import { DEFAULT_MIDDLEWARE_PATH, MIDDLEWARE_NEXT_HEADER, compilePage } from "./prebuilt-runtime.mjs";
import {
  HANDLER_ONLY_HEADERS, MISSING_HEADERS, READER_UA_VALUE, assertExactPath, extractHtmlMarkdownMetadata, marqueSignalConditions,
} from "./rewrites.mjs";

/** Vercel's Edge function limit on the Hobby plan, after gzip. Paid plans allow more. */
export const EDGE_BUNDLE_LIMIT_BYTES = 1_048_576;

/**
 * Most `missing` headers on the `middlewarePath` route. Observed on Vercel: a deployed route with 16
 * `missing` entries failed validation with `invalid_routes` ("should NOT have more than 16 items"),
 * and one with 14 was accepted. 14 leaves two entries of headroom under Vercel's 16-item cap. The loop
 * guard and the primary credential, protection and preview headers stay in routing. When Vercel passes
 * a request with `next-router-segment-prefetch`, `next-action` or one of HANDLER_ONLY_HEADERS through
 * to the middleware, core.shouldOptimize() rejects it at runtime.
 */
export const MIDDLEWARE_MAX_MISSING = 14;

/** Headers that keep a request off the middleware. MISSING_HEADERS is in priority order. */
export const MIDDLEWARE_MISSING_HEADERS = Object.freeze(MISSING_HEADERS.slice(0, MIDDLEWARE_MAX_MISSING));

/**
 * Unsafe headers that do not fit in the route. Vercel may reject a request with one, or handle the
 * header itself, before any middleware runs. If it passes the request through to the function,
 * core.shouldOptimize() rejects it and it continues to the static file, never compact HTML.
 */
export const MIDDLEWARE_RUNTIME_ONLY_HEADERS = Object.freeze([
  ...MISSING_HEADERS.slice(MIDDLEWARE_MAX_MISSING),
  ...HANDLER_ONLY_HEADERS,
]);

/** Most routes one Vercel deployment may have. */
export const VERCEL_MAX_ROUTES = 2048;

/** The Marque checkout, extracted release, or installed package this file is part of. */
export const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const RUNTIME_ENTRY = "adapters/vercel/prebuilt-runtime.mjs";
const ANALYTICS_ENTRY = "analytics/index.mjs";
const HTTP_ANALYTICS_ENTRY = "analytics/http.mjs";
const POSTHOG_ANALYTICS_ENTRY = "analytics/posthog.mjs";
const NEGOTIATION_ENTRY = "core/negotiation.mjs";
const AGENTS_ENTRY = "core/agents.mjs";
const CONTRACTS_ENTRY = "adapters/vercel/contracts.mjs";
const PAGES_FILE = "pages.js";
const INDEX_FILE = "index.js";

// Synthetic request used only to ask core whether a page can be rewritten.
const PROBE = { origin: "https://marque.invalid", headers: { "user-agent": "Claude-User/1.0 (marque-vercel-build)" } };

// ---------------------------------------------------------------- files

/** @returns {import("node:fs").Stats | null} null when nothing is there */
export function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

/** Whether `child` is `parent` or inside it. Both must be absolute. */
export function within(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** Throws unless `dir` is a directory itself, not a symlink to one, or is absent and not `required`. */
export function assertPlainDirectory(dir, label, { required = false } = {}) {
  const stat = lstatOrNull(dir);
  if (stat?.isSymbolicLink()) throw new Error(`marque: refusing symlinked ${label}: ${dir}`);
  if (stat ? !stat.isDirectory() : required) throw new Error(`marque: ${label} is not a directory: ${dir}`);
}

/** The real path `target` has, or would have once created. */
export function realTarget(target) {
  let existing = target;
  while (!lstatOrNull(existing)) existing = path.dirname(existing);
  return path.join(realpathSync.native(existing), path.relative(existing, target));
}

/** Files that must never be published, matched on each file or folder name. */
export const PRIVATE_NAMES = Object.freeze([
  /^\.env/i, /^\.dev\.vars/i, /^\.npmrc$/i, /^\.netrc$/i, /^\.git$/i, /^\.vercel$/i, /^parameters\.json$/i,
  /\.(?:pem|key|p12|pfx)$/i, /^id_(?:rsa|ed25519|ecdsa)/i,
]);
/** The static adapter's compact pages. Published as plain files they would be readable by everyone. */
export const STATIC_ADAPTER_DIR = "_marque";

/**
 * Every file under `root` as a sorted POSIX relative path. Throws on anything that must not be published.
 * @param {string} root
 * @param {{ reserved?: string[] }} [options] names no top-level file or folder may have, in any case or
 *   with .html added
 * @returns {string[]}
 */
export function listPublicFiles(root, { reserved = [] } = {}) {
  const files = [];
  const visit = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (entry.isSymbolicLink()) throw new Error(`marque: refusing symlink in the static directory: ${rel}`);
      if (PRIVATE_NAMES.some((name) => name.test(entry.name))) throw new Error(`marque: refusing to publish a private file: ${rel}`);
      if (entry.isDirectory()) visit(path.join(dir, entry.name), `${rel}/`);
      else if (entry.isFile()) files.push(rel);
      else throw new Error(`marque: refusing a special file in the static directory: ${rel}`);
    }
  };
  visit(root, "");
  const topLevel = new Set(files.map((file) => file.split("/")[0].toLowerCase().replace(/\.html$/, "")));
  const taken = reserved.find((name) => topLevel.has(name.toLowerCase()));
  if (taken !== undefined) throw new Error(`marque: the static directory must not contain ${taken}`);
  return files.sort();
}

/** Whether every component of `rel` is a directory entry under `root` with exactly that name. */
export function hasExactNames(root, rel) {
  let dir = root;
  return rel.split(path.sep).every((name) => {
    const found = readdirSync(dir).includes(name);
    dir = path.join(dir, name);
    return found;
  });
}

// ---------------------------------------------------------------- routes

export const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** @throws {TypeError} unless `name` is one plain path segment */
export function assertMiddlewarePath(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new TypeError(`marque: middlewarePath must be one plain path segment, such as ${DEFAULT_MIDDLEWARE_PATH}: ${JSON.stringify(name)}`);
  }
}

/**
 * @param {unknown} paths
 * @returns {string[]} a copy
 * @throws {TypeError} unless `paths` holds unique exact paths
 */
export function checkPaths(paths) {
  if (!Array.isArray(paths)) throw new TypeError("marque: paths must be an array of exact paths");
  for (const p of paths) assertExactPath(p);
  if (new Set(paths).size !== paths.length) throw new TypeError("marque: enrolled paths must be unique");
  return [...paths];
}

/** The route that answers the function's own URL with 404. It goes before every other route. */
export const createInternal404Route = (middlewarePath) => ({ src: `^/${escapeRegExp(middlewarePath)}(?:/.*)?$`, status: 404 });

/** The route that sends one enrolled path's reader requests to the function. It goes just before the filesystem. */
export const createMiddlewareRoute = (enrolledPath, middlewarePath) => ({
  src: `^${escapeRegExp(enrolledPath)}$`,
  caseSensitive: true,
  methods: ["GET"],
  has: [{ type: "header", key: "user-agent", value: READER_UA_VALUE }],
  missing: MIDDLEWARE_MISSING_HEADERS.map((key) => ({ type: "header", key })),
  middlewarePath,
  middlewareRawSrc: [enrolledPath],
  continue: true,
});

/** Most enrolled paths one route may name, and the longest `src` a route for more than one path may have. */
export const MAX_GROUPED_PATHS = 16;
export const MAX_GROUPED_SRC_LENGTH = 512;
/** Up to this many paths each keep a route of their own when readers are all that Marque routes. */
const MAX_UNGROUPED_PATHS = 32;

const groupSrc = (group) => (group.length === 1 ? `^${escapeRegExp(group[0])}$` : `^(?:${group.map(escapeRegExp).join("|")})$`);

/**
 * Enrolled paths in the groups that share routes, in order. A path too long to share a route has one alone.
 * @param {string[]} paths
 * @returns {string[][]}
 */
export function groupEnrolledPaths(paths) {
  const groups = [];
  for (const enrolledPath of paths) {
    const group = groups.at(-1);
    if (group && group.length < MAX_GROUPED_PATHS && groupSrc([...group, enrolledPath]).length <= MAX_GROUPED_SRC_LENGTH) group.push(enrolledPath);
    else groups.push([enrolledPath]);
  }
  return groups;
}

/**
 * The routes that send one group's requests to the function, one for each signal.
 *
 * No request matches two of them. The routes have `continue`, so one that did would run the function twice, and
 * count twice. Each route therefore needs the signals of the routes before it to be missing. Those take the place
 * of its last MIDDLEWARE_MISSING_HEADERS: next-router-prefetch, then next-router-state-tree, then rsc, which
 * core.shouldOptimize() rejects at runtime as it does MIDDLEWARE_RUNTIME_ONLY_HEADERS. The loop guard and every
 * credential, session, protection and preview header stay in all of them.
 */
function createGroupRoutes(group, middlewarePath, signals) {
  return signals.map((signal, index) => {
    const missing = [
      ...MIDDLEWARE_MISSING_HEADERS.slice(0, MIDDLEWARE_MAX_MISSING - index).map((key) => ({ type: "header", key })),
      ...signals.slice(0, index).map((earlier) => ({ ...earlier })),
    ];
    if (missing.length > MIDDLEWARE_MAX_MISSING) {
      throw new Error(`marque: a route for ${group[0]} has ${missing.length} missing conditions, over ${MIDDLEWARE_MAX_MISSING}`);
    }
    return { ...createMiddlewareRoute(group[0], middlewarePath), src: groupSrc(group), has: [{ ...signal }], missing, middlewareRawSrc: [...group] };
  });
}

/**
 * Every route that sends one enrolled path's requests to the function: createMiddlewareRoute()'s, and up to three
 * more with the options, which are those of marqueRewrites(). No request matches two of them.
 * @param {string} enrolledPath
 * @param {string} middlewarePath
 * @param {{ observeAgents?: boolean, markdownByAccept?: boolean, trustVercelVerifiedBot?: boolean, observableUaValue?: string }} [options]
 * @returns {object[]} one to four routes
 */
export const createMiddlewareRoutes = (enrolledPath, middlewarePath, options = {}) =>
  createGroupRoutes([enrolledPath], middlewarePath, marqueSignalConditions(options));

/**
 * The same for all of a build's enrolled paths. Paths share routes when each would need several, or when there
 * are many, so that a large site stays far from Vercel's limit on routes and on the size of config.json.
 * Otherwise each path has the one route it always had. A route matches its own paths exactly, and nothing else.
 * @param {string[]} paths
 * @param {string} middlewarePath
 * @param {{ observeAgents?: boolean, markdownByAccept?: boolean, trustVercelVerifiedBot?: boolean, observableUaValue?: string }} [options]
 * @returns {object[]}
 */
export function createMiddlewareRoutesForPaths(paths, middlewarePath, options = {}) {
  const signals = marqueSignalConditions(options);
  const groups = signals.length === 1 && paths.length <= MAX_UNGROUPED_PATHS ? paths.map((enrolledPath) => [enrolledPath]) : groupEnrolledPaths(paths);
  return groups.flatMap((group) => createGroupRoutes(group, middlewarePath, signals));
}

// ---------------------------------------------------------------- agent observation

/**
 * Whether a build observes agents. Only analytics events say anything about them, so with every kind of analytics
 * off there is nothing to observe: no more requests are routed to the function, and it reads no evidence.
 * @param {{ observeAgents?: boolean, analytics?: boolean, analyticsHttp?: boolean, analyticsPostHog?: object | false | null }} options
 * @returns {boolean}
 */
export const hasActiveObserveAgents = ({ observeAgents, analytics, analyticsHttp, analyticsPostHog }) =>
  observeAgents === true && (analytics === true || analyticsHttp === true || Boolean(analyticsPostHog));

/**
 * What the agent options of a build come to, checked. Each one is checked even where it does nothing.
 * @param {{ markdown?: boolean, observeAgents?: boolean, markdownByAccept?: boolean, trustVercelVerifiedBot?: boolean, agentIpRanges?: unknown,
 *   analytics?: boolean, analyticsHttp?: boolean, analyticsPostHog?: object | false | null }} options as the caller gave them
 * @returns {{ options: { observeAgents: boolean, markdownByAccept: boolean, trustVercelVerifiedBot: boolean, agentIpRanges: object | null },
 *   signals: { observeAgents: boolean, markdownByAccept: boolean, trustVercelVerifiedBot: boolean },
 *   ipRanges: ReturnType<typeof normalizeAgentIpRanges> }} `options` for another builder, `signals` for the routes
 * @throws {TypeError}
 */
export function resolveObservation({
  markdown, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, analytics, analyticsHttp, analyticsPostHog,
}) {
  const checked = assertObservationOptions({ markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot });
  const normalized = normalizeAgentIpRanges(agentIpRanges, AGENT_FAMILIES);
  const isObserving = hasActiveObserveAgents({ observeAgents, analytics, analyticsHttp, analyticsPostHog });
  const signals = {
    observeAgents: isObserving, markdownByAccept: checked.markdownByAccept, trustVercelVerifiedBot: isObserving && checked.trustVercelVerifiedBot,
  };
  const ipRanges = isObserving ? normalized : null;
  return { options: { ...signals, agentIpRanges: ipRanges && { expiresAt: ipRanges.expiresAt, families: ipRanges.families } }, signals, ipRanges };
}

/**
 * The agent options in a build's summary: what is really on. Every one is false with Marque off.
 * @param {ReturnType<typeof resolveObservation>} observation
 * @param {boolean} enabled
 */
export function summarizeObservation({ signals, ipRanges }, enabled) {
  return {
    observeAgents: enabled && signals.observeAgents,
    markdownByAccept: enabled && signals.markdownByAccept,
    trustVercelVerifiedBot: enabled && signals.trustVercelVerifiedBot,
    agentIpRanges: enabled && ipRanges ? { expiresAt: ipRanges.expiresAt, familyCount: ipRanges.familyCount, prefixCount: ipRanges.prefixCount } : false,
  };
}

// ---------------------------------------------------------------- declared actions

/** Whether the origin may be named in an action: https:, or http: on this machine. */
function isActionOrigin(origin) {
  const { protocol, hostname } = new URL(origin);
  return protocol === "https:" || hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** The public origin an action's page and endpoint are on. It is never guessed. */
function assertActionOrigin(origin) {
  if (origin === null) throw new TypeError("marque: actions need siteOrigin (--site-origin), the site's exact public origin, with or without Markdown");
  if (!isActionOrigin(origin)) throw new TypeError("marque: actions need an https: siteOrigin, or http: on a loopback host");
}

/** An endpoint's path however it is spelled, for comparing it with this build's own paths. */
function decodePathname(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

/**
 * The `actions` option of a build, checked before the build reads or writes anything. Core checks the actions
 * themselves, also when Marque is off, so that a broken file is not found out only when it is turned on again.
 * @param {unknown} actions undefined or [] for none, a config array, or what core's prepareActions() returned
 * @param {{ enabled: boolean, paths: string[], siteOrigin: string | null, middlewarePath: string }} build the checked
 *   enrolled paths and origin
 * @returns {{ version: 1, actions: readonly object[], paths: readonly string[] }} the actions to build: none with Marque off
 * @throws {TypeError}
 */
export function resolveActions(actions, { enabled, paths, siteOrigin, middlewarePath }) {
  const prepared = prepareActions(actions);
  if (!enabled || prepared.actions.length === 0) return prepareActions([]);
  const checked = prepareActions(prepared, { paths });
  assertActionOrigin(siteOrigin);
  const internal = new RegExp(createInternal404Route(middlewarePath).src, "i");
  for (const { path: enrolledPath, endpoint } of checked.actions) {
    if (internal.test(decodePathname(new URL(endpoint, siteOrigin).pathname))) {
      throw new TypeError(`marque: the action for ${enrolledPath} has an endpoint under /${middlewarePath}, which is reserved for the middleware function`);
    }
  }
  return checked;
}

/**
 * Where a build's routes redirect every GET request for a path, as a path on this site, or null. Only a certain
 * answer counts: a route with conditions, a rewrite, middleware or a route this build cannot read gives null.
 */
function redirectedPath(routes, pathname, origin, compileRoute) {
  for (const route of routes) {
    if (route.handle !== undefined) return null;
    const { methods, has = [], missing = [], headers = {} } = route;
    if (has?.length !== 0 || missing?.length !== 0) continue;
    if (Array.isArray(methods) && !methods.some((method) => String(method).toUpperCase() === "GET")) continue;
    let match;
    try {
      match = compileRoute(route).exec(pathname);
    } catch {
      return null;
    }
    if (!match) continue;
    if (route.dest !== undefined || route.middlewarePath !== undefined) return null;
    const location = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === "location")?.[1];
    if (route.status >= 300 && route.status < 400 && typeof location === "string") {
      const expanded = location.replace(/\$(?:(\d)|([A-Za-z_]\w*))/g, (_, index, name) => match[index] ?? match.groups?.[name] ?? "");
      const target = URL.canParse(expanded, origin) ? new URL(expanded, origin) : null;
      return target?.origin === origin ? target.pathname : null;
    }
    if (!route.continue) return null;
  }
  return null;
}

/**
 * Throws when an action's endpoint is certain to be answered with an enrolled page: one that is that page but for
 * its final slash, or that the build's own redirects send there. Whether anything answers an endpoint is not
 * checked, because a function may be added to the deployment later.
 * @param {ReturnType<typeof resolveActions>} prepared
 * @param {{ paths: string[], siteOrigin: string, routes: object[], compileRoute: (route: object) => RegExp }} build `routes`
 *   are those that run before the filesystem
 */
export function assertActionEndpoints(prepared, { paths, siteOrigin, routes, compileRoute }) {
  const withoutSlash = (pathname) => decodePathname(pathname).replace(/\/$/, "");
  const pages = new Map(paths.map((p) => [withoutSlash(p), p]));
  for (const { path: enrolledPath, endpoint } of prepared.actions) {
    const seen = new Set();
    let at = new URL(endpoint, siteOrigin).pathname;
    while (at !== null && !seen.has(at)) {
      const page = pages.get(withoutSlash(at));
      if (page !== undefined) {
        throw new TypeError(`marque: the action for ${enrolledPath} has an endpoint that ${seen.size > 0 ? "redirects to" : "is"} the enrolled page ${page}. Give the URL that answers the lookup`);
      }
      seen.add(at);
      at = redirectedPath(routes, at, siteOrigin, compileRoute);
    }
  }
}

/** Why a Content-Security-Policy value stops every form on the page, or null. Only a certain answer counts. */
function formBlockOf(policies) {
  for (const policy of policies.split(",")) { // several policies all apply
    const directives = new Map();
    for (const directive of policy.split(";")) {
      const [name, ...values] = directive.split(/[\t\n\f\r ]+/).filter(Boolean).map((token) => token.toLowerCase());
      if (name !== undefined && !directives.has(name)) directives.set(name, values); // the first one of a name counts
    }
    const formAction = directives.get("form-action");
    // Beside another source 'none' means nothing, and an empty list allows nothing.
    if (formAction && (formAction.length === 0 || (formAction.length === 1 && formAction[0] === "'none'"))) return "form-action 'none'";
    if (directives.has("sandbox") && !directives.get("sandbox").includes("allow-forms")) return "sandbox without allow-forms";
  }
  return null;
}

/**
 * Throws when the site's own policy forbids the form that a page's action is.
 * @param {ReturnType<typeof resolveActions>} prepared
 * @param {string} enrolledPath
 * @param {Record<string, string>} responseHeaders the headers the site sets on the page, by lowercase name
 */
export function assertActionAllowedByCsp(prepared, enrolledPath, responseHeaders) {
  if (!prepared.paths.includes(enrolledPath)) return;
  const block = formBlockOf(responseHeaders["content-security-policy"] ?? "");
  if (block !== null) {
    throw new Error(`marque: ${enrolledPath} cannot carry its action: the site's Content-Security-Policy there has ${block}, which forbids every form. Allow the form there, or remove the action`);
  }
}

/**
 * The actions in a build's summary. Nothing is there without any, so that such a summary is as it always was.
 * @param {ReturnType<typeof resolveActions>} prepared
 * @param {(endpoint: string) => object} [describe] more to say about an endpoint
 * @returns {{ actions?: { path: string, endpoint: string }[] }}
 */
export const summarizeActions = (prepared, describe = () => ({})) => (prepared.actions.length === 0 ? {} : {
  actions: prepared.actions.map(({ path: enrolledPath, endpoint }) => ({ path: enrolledPath, endpoint, ...describe(endpoint) })),
});

/** Read the file of --actions. What it says is checked by the build. */
export function readActionsFile(file) {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file)));
  } catch {
    throw new Error("marque: --actions is not a readable JSON file");
  }
}

const ACTION_IDS_SHAPE = 'marque: actionIds must be an object from endpoint paths to aliases, such as { "/api/availability": "check_stock" }';

/**
 * The `actionIds` option of a build: the alias that analytics counts an action by, for its endpoint path. A build can
 * refuse what a running function can only ignore, so every entry must be usable, also with Marque or analytics off. An
 * endpoint that no action has is no error: describeExtras() says so. No message repeats a value.
 * @param {unknown} actionIds undefined, null or {} for none
 * @returns {Map<string, string>}
 * @throws {TypeError}
 */
export function resolveActionIds(actionIds) {
  if (actionIds === undefined || actionIds === null) return new Map();
  if (typeof actionIds !== "object" || Array.isArray(actionIds)) {
    throw new TypeError(ACTION_IDS_SHAPE);
  }
  const ids = new Map(actionIds instanceof Map ? actionIds : Object.entries(actionIds));
  for (const [endpoint, alias] of ids) {
    if (!isSafeRoutePath(endpoint)) throw new TypeError("marque: an actionIds key must be an action's endpoint as an exact path, such as /api/availability");
    if (!isSafeActionAlias(alias)) throw new TypeError("marque: an actionIds alias must be up to 64 lowercase letters, digits, _ and -, starting with a letter");
  }
  return ids;
}

/** Read the value of --action-ids: a JSON object, or the file that holds one. What it says is checked by the build. */
export function readActionIds(value) {
  let actionIds;
  try {
    actionIds = JSON.parse(value.trimStart().startsWith("{") ? value : new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(value)));
  } catch {
    throw new Error("marque: --action-ids is neither a JSON object nor a readable JSON file");
  }
  // In code null means none. In a file it is a mistake, like any other value that is not an object.
  if (actionIds === null) throw new TypeError(ACTION_IDS_SHAPE);
  return actionIds;
}

/**
 * The aliases of the actions that a build's pages carry, and those actions by page, or null when there is nothing to
 * count: such a build is written exactly as if the option did not exist.
 */
function selectExposures({ actionIds, deliveredActions, isCounted }) {
  if (!isCounted) return null;
  const byPage = Object.entries(deliveredActions)
    .map(([enrolledPath, endpoints]) => [enrolledPath, endpoints.filter((endpoint) => actionIds.has(endpoint))])
    .filter(([, endpoints]) => endpoints.length > 0);
  if (byPage.length === 0) return null;
  const used = new Set(byPage.flatMap(([, endpoints]) => endpoints));
  return { actionIds: Object.fromEntries([...actionIds].filter(([endpoint]) => used.has(endpoint))), deliveredActions: Object.fromEntries(byPage) };
}

export const ACTIONS_USAGE = `  --actions <file>         JSON array of read-only GET lookups to add to enrolled pages, as a form in the compact HTML
                           and in the Markdown (off by default). Needs --site-origin. See
                           adapters/vercel/PREBUILT-ACTIONS.md
  --action-ids <file|json> JSON object from an action's endpoint path to an alias, such as
                           '{"/api/availability":"check_stock"}', or a file that holds one (off by default). Each page
                           served with that action then adds one marque.action.v1 exposure event with the alias.
                           Without --actions or without analytics this has no effect`;

// ---------------------------------------------------------------- pages

/** A prebuilt page as the public response core expects. Only core sees this cache-control. */
const staticPageResponse = (html) => new Response(html, {
  status: 200,
  headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
});

/** The settings of every size estimate, fixed so that the same page always gets the same numbers. */
export const ESTIMATE_BROTLI_QUALITY = 4;
export const ESTIMATE_GZIP_LEVEL = 6;

/**
 * About how large a response body is once compressed. It is worked out during the build, with the settings
 * above. Vercel compresses responses itself, with settings of its own, so these are not bytes on the wire.
 * @param {Uint8Array} bytes
 * @returns {{ br: number, gzip: number }}
 */
export function estimateCompressedBytes(bytes) {
  const params = {
    [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
    [zlibConstants.BROTLI_PARAM_QUALITY]: ESTIMATE_BROTLI_QUALITY,
  };
  return { br: brotliCompressSync(bytes, { params }).length, gzip: gzipSync(bytes, { level: ESTIMATE_GZIP_LEVEL }).length };
}

/**
 * A compact page's Markdown and its UTF-8 bytes, or null when it is not worth serving: core has none for
 * the page, or it is not smaller than the HTML. The page keeps its compact HTML either way.
 */
async function convertToMarkdown(compactHtml, htmlToMarkdown, { url, maxBytes, originalHtml }) {
  // Loaded only here, so a build without Markdown never reads the converter.
  const convert = htmlToMarkdown ?? (await import("../../core/markdown.mjs")).htmlToMarkdown;
  let text;
  try {
    text = await convert(compactHtml, { url, originalHtml });
  } catch {
    return null;
  }
  if (!isServableText(text)) return null;
  const bytes = Buffer.from(text, "utf8");
  return bytes.length < maxBytes ? { text, bytes } : null;
}

const isServableText = (text) => typeof text === "string" && text.trim() !== "" && !text.includes("\0") && text.isWellFormed();

/** The first way `found` differs from `expected`, whose every action must be there unchanged, or null. */
function findActionProblem(expected, found) {
  for (const action of expected) {
    const problems = found.map((candidate) => compareActionContracts(action, candidate));
    if (problems.includes(null)) continue;
    return problems[found.findIndex(({ endpoint }) => endpoint === action.endpoint)] ?? "action_missing";
  }
  return null;
}

/**
 * convertToMarkdown() for a page with actions, whose Markdown must have every one of them unchanged. When it
 * cannot, the page keeps its compact HTML and `skippedReason` says why it has no Markdown.
 */
async function convertActionPage(compactHtml, htmlToMarkdown, { maxBytes, checkActions, ...options }) {
  const skip = (skippedReason) => ({ converted: null, skippedReason });
  let text;
  let undelivered = null;
  let failure = null;
  try {
    if (htmlToMarkdown) {
      text = await htmlToMarkdown(compactHtml, options);
    } else {
      const { inspectMarkdown } = await import("../../core/markdown.mjs");
      // Without maxBytes: core would hold the original page to it too, and lose the forms the page itself has.
      const { markdown, reason, declaredActions } = inspectMarkdown(compactHtml, options);
      text = markdown;
      failure = reason;
      if (!isDelivered(declaredActions)) undelivered = declaredActions?.reason ?? "action_missing";
    }
  } catch {
    return skip("conversion_error");
  }
  if (!isServableText(text)) return skip(typeof failure === "string" && failure !== "ok" ? failure : "conversion_error");
  const problem = undelivered ?? checkActions(text);
  if (problem !== null) return skip(problem);
  const bytes = Buffer.from(text, "utf8");
  return bytes.length < maxBytes ? { converted: { text, bytes }, skippedReason: null } : skip("not_smaller");
}

/**
 * Whether core says that a page has an entry for each of its actions: one it added, or a form of the page's own with the
 * same endpoint. Core does not compare such a form with the action, so what the page says is always checked as well.
 */
const isDelivered = (snapshot) =>
  ["applied", "applied_partial"].includes(snapshot?.status) || (snapshot?.status === "skipped" && snapshot.reason === "duplicate_native_action");

/**
 * Whether a build has metrics. Only analytics events carry them, so with every kind of analytics off there
 * is nothing to measure: no sizes are estimated, and the function has none and reads neither clock nor region.
 * @param {{ metrics?: boolean, analytics?: boolean, analyticsHttp?: boolean, analyticsPostHog?: object | false | null }} options
 * @returns {boolean}
 */
export const hasActiveMetrics = ({ metrics, analytics, analyticsHttp, analyticsPostHog }) =>
  metrics === true && (analytics === true || analyticsHttp === true || Boolean(analyticsPostHog));

/**
 * Why an action that core left to a form of the page's own is not usable there, or null. Compact HTML has none of the
 * page's <style> elements, so only the original says whether such a form is shown. The actions core did add are left
 * out: the page's old styles say nothing about those.
 */
function findNativeProblem(expected, selection, originalHtml) {
  const native = extractActions(originalHtml, { url: selection.url });
  const added = new Set(admitDeclaredActions(selection, native).contracts.map(({ endpoint }) => endpoint));
  for (const action of expected.filter(({ endpoint }) => !added.has(endpoint))) {
    const problem = findActionProblem([action], native.actions);
    if (problem === null) continue;
    const isHere = ({ endpoint }) => endpoint === action.endpoint;
    const refused = native.actions.some(isHere) ? undefined : native.rejected.find((form) => form.visible && isHere(form));
    return refused?.reason ?? problem;
  }
  return null;
}

/**
 * What optimizeEnrolledHtml() needs for a page's actions, or null for a page without any, which is then built
 * exactly as if the option did not exist. The page's URL is always the public one, never the probe's.
 */
function declareActions(actions, enrolledPath, origin) {
  const prepared = prepareActions(actions);
  if (!prepared.paths.includes(enrolledPath)) return null;
  assertActionOrigin(origin);
  const { href: url } = new URL(enrolledPath, origin);
  const expected = toDeclaredActionContracts(prepared, enrolledPath, url);
  return {
    actions: prepared,
    url,
    checkHtml(html, originalHtml, { applied, skippedDuplicate }) {
      const problem = findActionProblem(expected, extractActions(html, { url }).actions);
      if (problem !== null || (skippedDuplicate === 0 && applied === expected.length)) return problem;
      return findNativeProblem(expected, selectDeclaredActions({ actions: prepared, path: enrolledPath, url }), originalHtml);
    },
    checkMarkdown: (text) => findActionProblem(expected, parseMarkdownActions(text)),
  };
}

/**
 * Optimize one enrolled page. The function serves these exact bytes for the life of the build, so
 * they are checked here: core's own sizes, a lossless trip through the string written to pages.js,
 * and the check the function runs when it loads.
 * @param {Uint8Array} bytes the page's file
 * @param {string} enrolledPath
 * @param {string} sourceLabel the file's name, for the summary and errors
 * @param {object} [options]
 * @param {boolean} [options.markdown] make a Markdown version too, where that is smaller than the HTML
 * @param {boolean} [options.metrics] estimate each version's compressed size. The builders ask for it only
 *   when hasActiveMetrics() says that something will report it
 * @param {string | null} [options.siteOrigin] the site's public origin, for the page's absolute URL
 * @param {(html: string, options: { url?: string, originalHtml?: string, path?: string, actions?: object }) => string | null} [options.htmlToMarkdown]
 *   instead of core's converter, for tests. Only a page with an action gets `path` and `actions`
 * @param {unknown} [options.actions] as resolveActions() takes or returns them. A page that has one is refused unless its
 *   compact HTML carries it and is still smaller than the original. Its Markdown is left out unless it carries it too,
 *   and then the summary's `markdownSkippedReason` says why
 * @returns {Promise<{ page: object, summary: object, markdownMetadata: object | null, deliveredActions?: string[] }>} the entry for
 *   pages.js, its line of the build summary, and with `markdown` what extractHtmlMarkdownMetadata() found. A page with
 *   actions also has the endpoints of those that core added to it, and not of one that the page's own form already is
 */
export async function optimizeEnrolledHtml(bytes, enrolledPath, sourceLabel, {
  markdown = false, metrics = false, siteOrigin = null, htmlToMarkdown, actions,
} = {}) {
  const origin = assertSiteOrigin(siteOrigin);
  const declared = declareActions(actions, enrolledPath, origin);
  let html;
  try {
    html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`marque: ${sourceLabel} is not valid UTF-8`);
  }
  let decision;
  let delivery;
  const deliveredActions = [];
  const page = staticPageResponse(html);
  const result = await optimize(new Request(PROBE.origin + enrolledPath, { headers: PROBE.headers }), page, [enrolledPath], {
    onDecision: (snapshot) => { decision = snapshot; },
    ...(declared && { actions: declared.actions, url: declared.url, onActions: (snapshot) => { delivery = snapshot; },
      onActionDelivery: ({ endpoint }) => { deliveredActions.push(endpoint); } }),
  });
  if (declared && (result === page || decision?.outcome !== "optimized" || !isDelivered(delivery))) {
    const reasons = [delivery?.reason, decision?.reason].filter((reason) => reason && reason !== "optimized");
    throw new Error(`marque: ${enrolledPath} cannot be optimized with its action (${[...new Set(reasons)].join(", ") || "unknown"}). Remove the action, or leave the page out of the enrolled paths`);
  }
  if (result === page || decision?.outcome !== "optimized") {
    throw new Error(`marque: ${enrolledPath} cannot be optimized (${decision?.reason ?? "unknown"}). Leave it out of the enrolled paths`);
  }
  const { bytesBefore, bytesAfter } = decision;
  const compactBytes = new Uint8Array(await result.arrayBuffer());
  const compiled = { html: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(compactBytes), bytesBefore, bytesAfter };
  if (declared) {
    const problem = declared.checkHtml(compiled.html, html, delivery) ?? (bytesAfter < bytesBefore ? null : "over_budget");
    if (problem !== null) throw new Error(`marque: the compact page for ${enrolledPath} does not carry its action as configured (${problem})`);
  }
  const forAction = markdown && declared
    ? await convertActionPage(compiled.html, htmlToMarkdown, {
      url: declared.url, path: enrolledPath, maxBytes: Math.min(bytesBefore, bytesAfter), originalHtml: html, actions: declared.actions,
      checkActions: declared.checkMarkdown,
    })
    : null;
  const converted = forAction ? forAction.converted : markdown
    ? await convertToMarkdown(compiled.html, htmlToMarkdown, {
      url: origin === null ? undefined : new URL(enrolledPath, origin).href, maxBytes: Math.min(bytesBefore, bytesAfter),
      originalHtml: html,
    })
    : null;
  if (converted) Object.assign(compiled, { markdown: converted.text, markdownBytesAfter: converted.bytes.length });
  if (metrics) {
    compiled.compressed = {
      raw: estimateCompressedBytes(bytes),
      html: estimateCompressedBytes(compactBytes),
      ...(converted && { markdown: estimateCompressedBytes(converted.bytes) }),
    };
  }

  const ready = compilePage(() => compiled);
  const isVerified = bytesBefore === bytes.length && ready.state === "ready" && Buffer.from(compactBytes).equals(ready.bytes) &&
    (!converted || (ready.markdownState === "ready" && converted.bytes.equals(ready.markdownBytes)));
  if (!isVerified) throw new Error(`marque: the compact page for ${enrolledPath} did not pass verification`);
  return {
    page: compiled,
    summary: {
      path: enrolledPath, source: sourceLabel, rawBytes: bytesBefore, compactBytes: bytesAfter,
      ...(markdown && { markdownBytes: converted?.bytes.length ?? null }),
      ...(forAction?.skippedReason && { markdownSkippedReason: forAction.skippedReason }),
      ...(metrics && { compressed: compiled.compressed }),
    },
    markdownMetadata: markdown ? extractHtmlMarkdownMetadata(html, { enrolledPath, siteOrigin: origin }) : null,
    // Its Markdown has the same ones: it was made from the same original, and is left out unless it carries every action.
    ...(declared && { deliveredActions }),
  };
}

/**
 * The lines about the enrolled pages in a build's report.
 * @param {object[]} enrolledSummary
 * @returns {string[]}
 */
export function describePages(enrolledSummary) {
  return enrolledSummary.flatMap(({ path: enrolledPath, rawBytes, compactBytes, markdownBytes, markdownSkippedReason, compressed }) => {
    const { raw, ...versions } = compressed ?? {};
    const inMarkdown = markdownBytes === undefined ? "" : markdownBytes === null ? ", no Markdown for this page" : `, ${markdownBytes} as Markdown`;
    return [
      `  enrolled      ${enrolledPath}  ${rawBytes} -> ${compactBytes} bytes of HTML for readers${inMarkdown}`,
      ...(markdownSkippedReason ? [`  no Markdown   ${enrolledPath}  its Markdown cannot carry the action (${markdownSkippedReason}). Readers get the compact HTML, which does`] : []),
      ...Object.entries(versions).map(([version, { br, gzip }]) =>
        `  compressed    ${enrolledPath}  ${version === "html" ? "HTML" : "Markdown"}: br ${raw.br} -> ${br}, gzip ${raw.gzip} -> ${gzip} bytes, estimated by this build`),
    ];
  });
}

/**
 * The lines about actions, Markdown, metrics and agents in a build's report.
 * @param {{ enabled: boolean, markdown: boolean, metrics: boolean, siteOrigin: string | null, observeAgents: boolean, markdownByAccept: boolean,
 *   trustVercelVerifiedBot: boolean, agentIpRanges: { expiresAt: string, familyCount: number, prefixCount: number } | false,
 *   actions?: { path: string, endpoint: string, endpointStatus?: string }[], actionIds?: Record<string, string> }} summary `metrics` as
 *   hasActiveMetrics() gives it, the next four as summarizeObservation() does, `actions` as summarizeActions() does, and `actionIds`
 *   as createFunctionBundle() does
 * @param {{ metrics?: boolean, observeAgents?: boolean, markdownByAccept?: boolean, trustVercelVerifiedBot?: boolean, agentIpRanges?: unknown, actionIds?: Map<string, string> }} [requested]
 *   what was asked for, to say when that did nothing
 * @returns {string[]}
 */
export function describeExtras(summary, requested = {}) {
  const { enabled, markdown, metrics, siteOrigin, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, actions = [], actionIds = {} } = summary;
  const isIgnored = enabled && requested.metrics && !metrics;
  const hadNoEffect = (name) => enabled && Boolean(requested[name]) && !summary[name];
  const isCounted = Boolean(summary.analytics || summary.analyticsHttp || summary.analyticsPostHog);
  const uncounted = enabled ? [...(requested.actionIds?.keys() ?? [])].filter((endpoint) => !Object.hasOwn(actionIds, endpoint)) : [];
  const whyNotCounted = !isCounted ? "analytics is off, and only its events count actions" : "no enrolled page was given an action with this endpoint";
  const whyNotObserved = requested.observeAgents ? "analytics is off" : "agents are not observed";
  return [
    ...actions.map(({ path: enrolledPath, endpoint, endpointStatus }) =>
      `  action        ${enrolledPath}  GET ${siteOrigin}${endpoint}${endpointStatus === "function" ? ", a function in this output" : ", not checked by this build"}`),
    ...Object.entries(actionIds).map(([endpoint, alias]) => `  counted       ${endpoint} as ${alias}, once for each page served with it, in analytics events only`),
    ...uncounted.map((endpoint) => `  not counted   ${endpoint}: ${whyNotCounted}`),
    ...(markdown ? [`  markdown      on, for readers whose Accept header prefers it. Site origin ${siteOrigin ?? "not given"}`] : []),
    ...(metrics ? ["  metrics       on, in analytics events only"] : []),
    ...(isIgnored ? ["  metrics       no effect: analytics is off, and only its events carry them"] : []),
    ...(markdownByAccept ? ["  by Accept     on: requests whose Accept header names text/markdown are routed to the function too"] : []),
    ...(hadNoEffect("markdownByAccept") ? ["  by Accept     no effect: Markdown is off"] : []),
    ...(observeAgents ? ["  agents        observed, in analytics events only"] : []),
    ...(hadNoEffect("observeAgents") ? ["  agents        no effect: analytics is off, and only its events say anything about them"] : []),
    ...(trustVercelVerifiedBot ? ["  verified bots trusted, as Vercel's own request headers name them"] : []),
    ...(hadNoEffect("trustVercelVerifiedBot") ? [`  verified bots no effect: ${whyNotObserved}`] : []),
    ...(agentIpRanges ? [`  IP ranges     ${agentIpRanges.prefixCount} of ${agentIpRanges.familyCount} agent families, used until ${agentIpRanges.expiresAt}`] : []),
    ...(hadNoEffect("agentIpRanges") ? [`  IP ranges     no effect: ${whyNotObserved}`] : []),
  ];
}

// ---------------------------------------------------------------- PostHog settings

// The host and site ID rules are those of analytics/posthog.mjs, repeated here because this file must load
// without it: a build that sends nothing to PostHog never reads that module.

/** PostHog Cloud's capture hosts, by the short name `host` also takes. */
export const POSTHOG_HOSTS = Object.freeze({ us: "https://us.i.posthog.com", eu: "https://eu.i.posthog.com" });
/** The only settings a deployment may keep its project token in. */
export const POSTHOG_TOKEN_ENV_VARS = Object.freeze(["MARQUE_POSTHOG_TOKEN", "POSTHOG_PROJECT_TOKEN"]);
/** The only settings a deployment may keep its PostHog host in. */
export const POSTHOG_HOST_ENV_VARS = Object.freeze(["MARQUE_POSTHOG_HOST", "POSTHOG_HOST"]);
export const DEFAULT_POSTHOG_TOKEN_ENV = "MARQUE_POSTHOG_TOKEN";

const POSTHOG_OPTION_KEYS = ["siteId", "host", "tokenEnv", "hostEnv"];
const POSTHOG_SITE_ID = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/;
// The URL parser silently drops or rewrites these.
const UNSAFE_URL_CHARS = /[\\\u0000-\u001f\u007f]/;

/** An https: host without trailing slashes, or null when it is not an allowed one. */
function normalizePostHogHost(raw) {
  if (typeof raw !== "string") return null;
  if (Object.hasOwn(POSTHOG_HOSTS, raw)) return POSTHOG_HOSTS[raw];
  if (UNSAFE_URL_CHARS.test(raw) || raw !== raw.trim()) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null; // the parser's error message quotes the URL
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
  return /[?#]/.test(url.href) ? null : url.href.replace(/\/+$/, "");
}

/**
 * The checked `analyticsPostHog` option, or null when it is off. Every message is fixed: a token pasted into
 * the wrong place must never reach a build log.
 * @param {unknown} value `false`, null or undefined for off, or a plain object with
 *   `siteId`, the site's own ID, such as "example.com",
 *   `host`, "us", "eu" or an https: URL, and the fallback when `hostEnv` is given too,
 *   `tokenEnv`, one of POSTHOG_TOKEN_ENV_VARS, and
 *   `hostEnv`, one of POSTHOG_HOST_ENV_VARS. At least one of `host` and `hostEnv` is required
 * @returns {Readonly<{ siteId: string, host: string | null, tokenEnv: string, hostEnv: string | null }> | null}
 * @throws {TypeError}
 */
export function normalizePostHogOptions(value) {
  if (value === false || value === null || value === undefined) return null;
  if (typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError("marque: analyticsPostHog must be false or a plain object with siteId, host, tokenEnv and hostEnv");
  }
  if (!Reflect.ownKeys(value).every((key) => POSTHOG_OPTION_KEYS.includes(key))) {
    throw new TypeError("marque: analyticsPostHog takes only siteId, host, tokenEnv and hostEnv. Credentials are read only from the deployment's runtime environment variables, never from build options");
  }
  const { siteId, host = null, tokenEnv, hostEnv } = value;
  if (typeof siteId !== "string" || !POSTHOG_SITE_ID.test(siteId) || siteId.includes("..")) {
    throw new TypeError('marque: analyticsPostHog.siteId is required: 1 to 128 lowercase letters, digits and ". _ -", starting and ending with a letter or digit, without ".."');
  }
  const fixedHost = host === null ? null : normalizePostHogHost(host);
  if (host !== null && fixedHost === null) {
    throw new TypeError('marque: analyticsPostHog.host must be "us", "eu" or an https: URL without credentials, a query or a fragment');
  }
  const token = tokenEnv ?? DEFAULT_POSTHOG_TOKEN_ENV;
  if (!POSTHOG_TOKEN_ENV_VARS.includes(token)) {
    throw new TypeError(`marque: analyticsPostHog.tokenEnv must be the name of an environment variable, ${POSTHOG_TOKEN_ENV_VARS.join(" or ")}, never a token`);
  }
  const hostName = hostEnv === false ? null : hostEnv ?? null;
  if (hostName !== null && !POSTHOG_HOST_ENV_VARS.includes(hostName)) {
    throw new TypeError(`marque: analyticsPostHog.hostEnv must be the name of an environment variable, ${POSTHOG_HOST_ENV_VARS.join(" or ")}`);
  }
  if (fixedHost === null && hostName === null) throw new TypeError("marque: analyticsPostHog needs host, hostEnv or both");
  return Object.freeze({ siteId, host: fixedHost, tokenEnv: token, hostEnv: hostName });
}

/**
 * normalizePostHogOptions(), and the rules it has with the other analytics options: one remote destination
 * only, and an environment chosen on purpose, because it decides which deployments may send anything.
 * @param {{ analyticsPostHog?: unknown, analyticsHttp?: unknown, analyticsEnv?: unknown }} options as the caller gave them
 * @returns {ReturnType<typeof normalizePostHogOptions>}
 * @throws {TypeError}
 */
export function resolvePostHog({ analyticsPostHog, analyticsHttp, analyticsEnv }) {
  const posthog = normalizePostHogOptions(analyticsPostHog);
  if (posthog === null) return null;
  // Any truthy value: beside PostHog, a collector URL passed by mistake must not be ignored in silence.
  if (analyticsHttp) throw new TypeError("marque: choose either analyticsHttp or analyticsPostHog, not both");
  if (analyticsEnv === undefined) throw new TypeError('marque: analyticsPostHog requires explicit analyticsEnv ("production" or "test")');
  if (!EVENT_ENVIRONMENTS.includes(analyticsEnv)) throw new TypeError(`marque: analyticsEnv must be one of ${EVENT_ENVIRONMENTS.join(", ")}`);
  return posthog;
}

/**
 * Where a build's events go, for its report. Names of settings only, never their values.
 * @param {{ analytics: boolean, analyticsHttp: boolean, analyticsPostHog: object | false, analyticsEnv: string }} summary
 * @returns {string}
 */
export function describeAnalytics({ analytics, analyticsHttp, analyticsPostHog, analyticsEnv }) {
  const sinks = [...(analytics ? ["JSON lines"] : []), ...(analyticsHttp ? ["HTTP POST"] : [])];
  if (analyticsPostHog) {
    const { siteId, host, tokenEnv, hostEnv } = analyticsPostHog;
    const from = hostEnv === null ? host : `from ${hostEnv}${host === null ? "" : ` or else ${host}`}`;
    sinks.push(`PostHog direct (${siteId}, token ${tokenEnv}, host ${from})`);
  }
  return `  analytics     ${sinks.length > 0 ? `${sinks.join(" and ")}, environment ${analyticsEnv}` : "off"}`;
}

/** The PostHog flags of both build commands, for parseArgs(). */
export const POSTHOG_FLAGS = Object.freeze({
  "analytics-posthog": { type: "boolean" }, "posthog-site-id": { type: "string" }, "posthog-host": { type: "string" },
  "posthog-token-env": { type: "string" }, "posthog-host-env": { type: "string" },
});

export const POSTHOG_USAGE = `  --analytics-posthog      send each event straight to a PostHog project (off by default). Works with or without
                           --analytics-json, not with --analytics-http. Needs --posthog-site-id, --analytics-env,
                           and --posthog-host or --posthog-host-env. A production build sends only from Vercel's
                           production environment, and a test build only outside it
  --posthog-site-id <id>   the site's own ID in PostHog, such as example.com
  --posthog-host <host>    us, eu or an https: URL. With --posthog-host-env, used when that setting is empty
  --posthog-token-env <n>  the deployment's setting that holds the project token: ${POSTHOG_TOKEN_ENV_VARS[0]} (default)
                           or ${POSTHOG_TOKEN_ENV_VARS[1]}. It is read there, never by this build
  --posthog-host-env <n>   read the host from the deployment's ${POSTHOG_HOST_ENV_VARS.join(" or ")}`;

/**
 * The `analyticsPostHog` option that parsed flags ask for. buildStaticOutput() and overlayBuildOutput() check its values.
 * @param {Record<string, string | boolean | undefined>} flags
 * @returns {object | false}
 * @throws {Error} for a --posthog-* flag without --analytics-posthog
 */
export function postHogOptionsFromFlags(flags) {
  if (flags["analytics-posthog"]) {
    return { siteId: flags["posthog-site-id"], host: flags["posthog-host"], tokenEnv: flags["posthog-token-env"], hostEnv: flags["posthog-host-env"] };
  }
  const stray = Object.keys(POSTHOG_FLAGS).find((name) => flags[name] !== undefined);
  if (stray !== undefined) throw new Error(`--${stray} needs --analytics-posthog`);
  return false;
}

/** What to print for bad arguments. Node quotes a stray one, which beside PostHog flags may well be a pasted token. */
export function describeArgumentError(error, argv) {
  const isStray = error.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL" && argv.some((arg) => /^--(?:analytics-)?posthog/.test(arg));
  return isStray ? "unexpected argument without a flag" : error.message;
}

// ---------------------------------------------------------------- Edge function bundle

// Static import/export statements at the start of a line (comments are ignored): prefix, specifier, quote.
const IMPORT_RE = /^(\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["'])([^"']+)(["'])/gm;
const NOT_WEB_API = ['"node:', "'node:", "process.", "Buffer", "require(", "import("];

const importsOf = (source) => [...source.matchAll(IMPORT_RE)].map((match) => match[2]);
const jsName = (name) => name.replace(/\.mjs$/, ".js");

/** Never needed to serve a prebuilt page: the HTML optimizer, the Markdown converter, and the adapters that call them per request. */
const BUILD_ONLY_FILES = [
  "core/html.js", "core/optimize.js", "core/index.js", "core/markdown.js", "core/actions.js",
  "adapters/vercel/rewrites.js", "adapters/vercel/handler.js", "adapters/vercel/middleware.js",
];

/**
 * The entry modules and every module they reach, keyed by POSIX path relative to the package. Vercel's Edge functions
 * support .js, .json and .wasm files only, so each .mjs name becomes .js, in file names and in
 * relative imports. Nothing else changes; the function's package.json makes .js files ES modules.
 */
function runtimeFiles(entries) {
  const files = new Map();
  const queue = [...entries];
  for (const rel of queue) {
    if (files.has(jsName(rel))) continue;
    const file = path.join(PACKAGE_ROOT, ...rel.split("/"));
    if (!within(PACKAGE_ROOT, file) || !within(realpathSync(PACKAGE_ROOT), realpathSync(file))) {
      throw new Error(`marque: ${rel} is outside the Marque package`);
    }
    const source = readFileSync(file, "utf8");
    files.set(jsName(rel), source.replace(IMPORT_RE, (_, start, spec, quote) => start + (spec.startsWith(".") ? jsName(spec) : spec) + quote));
    queue.push(...importsOf(source).filter((spec) => spec.startsWith(".")).map((spec) => path.posix.join(path.posix.dirname(rel), spec)));
  }
  return files;
}

/**
 * The generated index.js of an HTTP analytics build may read these two settings, spelled exactly so,
 * when an event is sent. Any other use of `process` is refused.
 */
const ANALYTICS_ENV_READ = /(?<![\w$.])process\.env\.MARQUE_ANALYTICS_(?:URL|TOKEN)(?![\w$])(?!\s*=(?!=))/g;
/** The one setting the generated index.js of a build that is profiled, or that counts metrics, may read, spelled exactly so. */
const PROFILE_ENV_READ = /(?<![\w$.])process\.env\.VERCEL_REGION(?![\w$])(?!\s*=(?!=))/g;
/** The two settings the generated index.js of a preview self-access build may also read, spelled exactly so. */
const PREVIEW_ENV_READ = /(?<![\w$.])process\.env\.VERCEL_(?:ENV|URL)(?![\w$])(?!\s*=(?!=))/g;
/**
 * What a generated index.js that sends to PostHog may read: its own token and host settings, the deployment's
 * environment, and in a test build the test run ID. To read, never to change.
 */
function postHogEnvRead({ tokenEnv, hostEnv }, isTest) {
  const names = [tokenEnv, ...(hostEnv === null ? [] : [hostEnv]), "VERCEL_ENV", ...(isTest ? [TEST_RUN_ENV] : [])];
  return new RegExp(String.raw`(?<![\w$.])(?<!(?:\+\+|--|\bdelete)\s*)process\.env\.(?:${names.join("|")})(?![\w$])(?!\s*(?:\+\+|--|(?:\*\*|&&|\|\||\?\?|<<|>>>?|[-+*/%&|^])?=(?!=)))`, "g");
}
/** Traces of the kinds of remote analytics a build does not have. A function path is not one. */
function foreignAnalyticsReference(posthog, isTest) {
  const names = posthog === null
    ? [...POSTHOG_TOKEN_ENV_VARS, ...POSTHOG_HOST_ENV_VARS, TEST_RUN_ENV, "createPostHogSink", "analytics_posthog_error"]
    : [
      "MARQUE_ANALYTICS_URL", "MARQUE_ANALYTICS_TOKEN", "createHttpSink", "analytics_http_error",
      ...POSTHOG_TOKEN_ENV_VARS.filter((name) => name !== posthog.tokenEnv),
      ...POSTHOG_HOST_ENV_VARS.filter((name) => name !== posthog.hostEnv),
      ...(isTest ? [] : [TEST_RUN_ENV]),
    ];
  return new RegExp(String.raw`(?<!"\/[\w-]*)\b(?:${names.join("|")})\b`);
}
/** Traces of preview self-access, which no other build may hold. A function path is not one. */
const PREVIEW_REFERENCE = /(?<!"\/[\w-]*)(?:\bVERCEL_(?:ENV|URL)\b|x-vercel-(?:trusted-oidc-idp|oidc)-token)/i;
/** The response headers of a profiled build, which no other build may send. A function path is not one. */
const PROFILE_HEADER = /(?<!"\/[\w-]*)\b(?:Server-Timing|X-Marque-Region)\b/i;
/** Traces of trust in Vercel's bot headers, which only a build that opted in may hold. A function path is not one. */
const VERIFIED_BOT_REFERENCE = /(?<!"\/[\w-]*)(?:x-vercel-(?:verified-bot|bot-[a-z-]+|claimed-bot-name)|\b(?:createVercelAgentEvidenceGetter|readVercelVerifiedBotMetadata)\b)/i;
/** The same for the client's address and the agents' published ranges, which only a build with such ranges may hold. */
const IP_RANGE_REFERENCE = /(?<!"\/[\w-]*)(?:x-vercel-forwarded-for|\b(?:readSingleVercelClientIp|AGENT_IP_RANGES(?:_EXPIRES_AT)?)\b)/i;
/** The same for the evidence option itself, which needs one of the two. */
const EVIDENCE_REFERENCE = /(?<!"\/[\w-]*)\bgetAgentEvidence\b/;
/** The forwarding header a client can write itself. No build may read it. */
const RAW_XFF_REFERENCE = /(?<!"\/[\w-]*)x-forwarded-for/i;
/** The lines of pages.js that are code. Every line of a page or a header rule starts with its quoted name. */
const codeOfPages = (source) => source.split("\n").filter((line) => !/^\s*"/.test(line)).join("\n");
/** The setting that tags test events with the run that made them. */
const TEST_RUN_ENV = "MARQUE_TEST_RUN_ID";
/** `process` in code. A function path such as "/process" is a string the generated file may hold. */
const PROCESS_REFERENCE = /(?<!"\/[\w-]*)\bprocess\b/;

/**
 * Throws unless every file is .js or .json, every module resolves inside the bundle and uses Web APIs
 * only, and no module is there that the function does not need. Exported for tests.
 * @param {Map<string, string>} files
 * @param {{ analytics?: boolean, analyticsHttp?: boolean, analyticsPostHog?: object | false | null, analyticsEnv?: string,
 *   profile?: boolean, previewOidcSelfAccess?: boolean, markdown?: boolean, metrics?: boolean, observeAgents?: boolean, markdownByAccept?: boolean,
 *   trustVercelVerifiedBot?: boolean, agentIpRanges?: object | null }} [options] the same as createFunctionBundle() was given, so that an
 *   option without effect allows nothing. `analyticsEnv` matters only with `analyticsPostHog`, where only a "test" build may read the test run ID
 */
export function assertPortableBundle(files, {
  analytics = false, analyticsHttp = false, analyticsPostHog = false, analyticsEnv, profile = false, previewOidcSelfAccess = false,
  markdown = false, metrics = false, observeAgents = false, markdownByAccept = false, trustVercelVerifiedBot = false, agentIpRanges = null,
} = {}) {
  // Without an environment the bundle is held to the production rules, which allow less.
  const posthog = resolvePostHog({ analyticsPostHog, analyticsHttp, analyticsEnv: analyticsEnv === undefined ? "production" : analyticsEnv });
  const isTest = analyticsEnv === "test";
  if (previewOidcSelfAccess === true && analyticsHttp !== true) throw new TypeError("marque: previewOidcSelfAccess needs analyticsHttp");
  const { signals: { trustVercelVerifiedBot: trustsVerifiedBots }, ipRanges } = resolveObservation({
    markdown, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, analytics, analyticsHttp, analyticsPostHog: posthog,
  });
  // Core's policy or the analytics may need to know the agents themselves, and core/agents.js reads Accept.
  const importsAgents = (name) => importsOf(files.get(name)).some((spec) => /\/agents\.js$/.test(spec) || (name === "core/policy.js" && /\/negotiation\.js$/.test(spec)));
  const usesAgents = [...files.keys()].some((name) => /^(?:core|analytics)\/[\w-]+\.js$/.test(name) && importsAgents(name));
  const isUnwanted = (name) => BUILD_ONLY_FILES.includes(name) ||
    (!analytics && !analyticsHttp && !posthog && name.startsWith("analytics/")) ||
    (!analyticsHttp && !posthog && name === jsName(HTTP_ANALYTICS_ENTRY)) || // analytics/posthog.js uses its helpers
    (!posthog && name === jsName(POSTHOG_ANALYTICS_ENTRY)) ||
    (!markdown && !usesAgents && name === jsName(NEGOTIATION_ENTRY)) ||
    (!usesAgents && name === jsName(AGENTS_ENTRY));
  const readsRegion = profile === true || hasActiveMetrics({ metrics, analytics, analyticsHttp, analyticsPostHog: posthog });
  const foreignAnalytics = foreignAnalyticsReference(posthog, isTest);
  for (const [name, source] of files) {
    if (isUnwanted(name)) throw new Error(`marque: ${name} must not be in the function bundle`);
    if (name.endsWith(".json")) continue;
    if (!name.endsWith(".js") || name.endsWith(".test.js")) throw new Error(`marque: ${name} does not belong in an Edge function bundle`);
    for (const spec of importsOf(source)) {
      const target = path.posix.join(path.posix.dirname(name), spec);
      if (!/^\.\.?\/.*\.js$/.test(spec) || !files.has(target)) {
        throw new Error(`marque: ${name} imports ${spec}, which is not in the function bundle`);
      }
      if (name === INDEX_FILE && !markdown && target === jsName(NEGOTIATION_ENTRY)) {
        throw new Error(`marque: ${target} must not be in the function bundle's ${name}: only a markdown build may import it there`);
      }
    }
    // Page text is data and may well say "process." or "Buffer"; the generated file has no other code.
    if (name === PAGES_FILE) {
      const ranges = ipRanges === null ? IP_RANGE_REFERENCE.exec(codeOfPages(source))?.[0] : undefined;
      if (ranges) throw new Error(`marque: ${name} uses ${ranges}, which only an agentIpRanges build may`);
      continue;
    }
    let code = source;
    if (name === INDEX_FILE && analyticsHttp) code = code.replace(ANALYTICS_ENV_READ, "undefined");
    if (name === INDEX_FILE && readsRegion) code = code.replace(PROFILE_ENV_READ, "undefined");
    if (name === INDEX_FILE && previewOidcSelfAccess === true) code = code.replace(PREVIEW_ENV_READ, "undefined");
    if (name === INDEX_FILE && posthog !== null) {
      // The site ID and host are data too: a site may well be called "process.example".
      code = code.replaceAll(`siteId: ${JSON.stringify(posthog.siteId)}`, 'siteId: ""');
      if (posthog.host !== null) code = code.replaceAll(JSON.stringify(posthog.host), '""');
      code = code.replace(postHogEnvRead(posthog, isTest), "undefined");
    }
    const found = NOT_WEB_API.find((token) => code.includes(token)) ?? PROCESS_REFERENCE.exec(code)?.[0];
    if (found) throw new Error(`marque: ${name} uses ${found}, which the Edge runtime does not support`);
    const preview = name === INDEX_FILE && previewOidcSelfAccess !== true ? PREVIEW_REFERENCE.exec(code)?.[0] : undefined;
    if (preview) throw new Error(`marque: ${name} uses ${preview}, which only a previewOidcSelfAccess build may`);
    const foreign = name === INDEX_FILE ? foreignAnalytics.exec(code)?.[0] : undefined;
    if (foreign) throw new Error(`marque: ${name} uses ${foreign}, which this build's analytics options do not allow`);
    const profiled = name === INDEX_FILE && profile !== true ? PROFILE_HEADER.exec(code)?.[0] : undefined;
    if (profiled) throw new Error(`marque: ${name} uses ${profiled}, which only a profiled build may`);
    if (name !== INDEX_FILE) continue;
    const forwarded = RAW_XFF_REFERENCE.exec(code)?.[0];
    if (forwarded) throw new Error(`marque: ${name} uses ${forwarded}, which no build may: a client can write it itself`);
    const trusted = trustsVerifiedBots ? undefined : VERIFIED_BOT_REFERENCE.exec(code)?.[0];
    if (trusted) throw new Error(`marque: ${name} uses ${trusted}, which only a trustVercelVerifiedBot build may`);
    const ranges = ipRanges === null ? IP_RANGE_REFERENCE.exec(code)?.[0] : undefined;
    if (ranges) throw new Error(`marque: ${name} uses ${ranges}, which only an agentIpRanges build may`);
    const evidence = trustsVerifiedBots || ipRanges !== null ? undefined : EVIDENCE_REFERENCE.exec(code)?.[0];
    if (evidence) throw new Error(`marque: ${name} uses ${evidence}, which only a trustVercelVerifiedBot or agentIpRanges build may`);
  }
}

const json = (value) => JSON.stringify(value, null, 2);

// The HTTP sink of a generated index.js. The collector's URL and token are read from the deployment's
// environment for each event: this build never reads them, and holds only their names. A missing or
// unusable setting fails that delivery, never the page. The log line carries nothing but a fixed
// reason and an HTTP status.
const HTTP_SINK_TOKEN_AND_LOG = `  token: () => { try { return process.env.MARQUE_ANALYTICS_TOKEN; } catch { return undefined; } },
  onError: ({ reason, status }) => {
    try {
      console.error(JSON.stringify({
        marque: "analytics_http_error",
        reason: typeof reason === "string" && /^[a-z0-9_]{1,40}$/.test(reason) ? reason : "unknown",
        status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      }));
    } catch {}
  },
`;

const HTTP_SINK_SOURCE = `const httpSink = createHttpSink({
  url: () => { try { return process.env.MARQUE_ANALYTICS_URL; } catch { return undefined; } },
${HTTP_SINK_TOKEN_AND_LOG}});
`;

// The HTTP sink of a preview self-access build, for a collector that is part of the same Vercel preview
// deployment, behind Deployment Protection. Vercel gives each preview request an OIDC token. The sink
// sends it back to this deployment's own https origin, and to no other. That origin comes from the
// platform's VERCEL_URL, never from the request. MARQUE_ANALYTICS_URL may also be a root-relative path
// here, because nobody knows a preview's host name when its settings are written.
const PREVIEW_HTTP_SINK_SOURCE = `${String.raw`const OIDC_TOKEN_RE = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/;
const VERCEL_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const ROOT_PATH_RE = /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/;
const DOT_SEGMENT_RE = /(^|\/)\.\.?(\/|$)/;

/** This preview deployment's own host name in lowercase, or null. Never an IP address or a local name. */
function previewHost() {
  try {
    if (process.env.VERCEL_ENV !== "preview") return null;
    const host = process.env.VERCEL_URL;
    if (typeof host !== "string" || host.length > 253 || !VERCEL_HOST_RE.test(host)) return null;
    const lower = host.toLowerCase();
    return lower.endsWith(".localhost") ? null : lower;
  } catch {
    return null;
  }
}

/** The OIDC token Vercel added to a preview request, or null. */
function readPreviewOidcToken(request) {
  try {
    if (process.env.VERCEL_ENV !== "preview") return null;
    const token = request?.headers?.get?.("x-vercel-oidc-token");
    return typeof token === "string" && token.length <= 16384 && OIDC_TOKEN_RE.test(token) ? token : null;
  } catch {
    return null;
  }
}

function isSamePreviewDeployment(target) {
  const host = previewHost();
  if (host === null) return false;
  try {
    const url = new URL(target);
    return url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "" && url.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

/** The collector's URL. A root-relative one is on this preview; an unusable one fails as invalid_url. */
function collectorUrl() {
  let raw;
  try {
    raw = process.env.MARQUE_ANALYTICS_URL;
  } catch {
    return undefined;
  }
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string" || !raw.startsWith("/")) return raw;
  const host = previewHost();
  if (host === null || raw.length > 2048 || !ROOT_PATH_RE.test(raw) || DOT_SEGMENT_RE.test(raw)) return "invalid:";
  return "https://" + host + raw;
}

/** One request's own fetch: it adds that request's token, on every retry, and only to this deployment. */
const makeAnalyticsFetch = (oidcToken) => (target, init) => {
  const headers = new Headers(init?.headers);
  headers.delete("x-vercel-trusted-oidc-idp-token");
  if (oidcToken && isSamePreviewDeployment(target)) headers.set("x-vercel-trusted-oidc-idp-token", oidcToken);
  return globalThis.fetch(target, { ...init, headers, redirect: "manual" });
};
`}
const baseHttpSinkOptions = {
  url: collectorUrl,
${HTTP_SINK_TOKEN_AND_LOG}};
`;

/**
 * The PostHog sink of a generated index.js. As with the HTTP sink, the deployment's settings are read for each
 * event and the build holds only their names. A host setting with an unusable value fails the delivery: it never
 * falls back to the build's own host. Before anything is sent the deployment's own environment must fit the
 * build's, so a preview of a production build, or the reverse, sends nothing.
 */
function postHogSinkSource({ siteId, host, tokenEnv, hostEnv }, analyticsEnv) {
  const setting = (name) => `() => { try { return process.env.${name}; } catch { return undefined; } }`;
  const fallback = JSON.stringify(host);
  const hostOption = hostEnv === null ? fallback : host === null ? setting(hostEnv)
    : `() => { try { const value = process.env.${hostEnv}; return value === undefined || value === null || value === "" ? ${fallback} : value; } catch { return undefined; } }`;
  const isTest = analyticsEnv === "test";
  return `function logPostHogError(reason, status = null) {
  try {
    console.error(JSON.stringify({
      marque: "analytics_posthog_error",
      reason: typeof reason === "string" && /^[a-z0-9_]{1,40}$/.test(reason) ? reason : "unknown",
      status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
    }));
  } catch {}
}
const rawPostHogSink = createPostHogSink({
  host: ${hostOption},
  token: ${setting(tokenEnv)},
  siteId: ${JSON.stringify(siteId)},
  environment: ${JSON.stringify(analyticsEnv)},${isTest ? `
  testRunId: ${setting(TEST_RUN_ENV)},` : ""}
  onError: ({ reason, status }) => logPostHogError(reason, status),
});
const postHogSink = (event, callOptions) => {
  let vercelEnv;
  try { vercelEnv = process.env.VERCEL_ENV; } catch { vercelEnv = undefined; }
  if (vercelEnv ${isTest ? "===" : "!=="} "production") { logPostHogError("vercel_env_mismatch"); return; }
  return rawPostHogSink(event, callOptions);
};
`;
}

const HANDLER_SOURCE = `export default async function middleware(request, context) {
  return handle(request, context);
}
`;

// The clock and the region, for a build with metrics or --profile. The region is read from the
// deployment's environment for each request and never by this build. A missing one is undefined.
const MEASURING_SOURCE = `const now = () => { try { return performance.now(); } catch { return undefined; } };
const functionRegion = () => { try { return process.env.VERCEL_REGION; } catch { return undefined; } };

`;

// The handler of a profiled build. It adds two headers to compact pages only: the time the function
// took, appended so a site's own Server-Timing value stays, and the region it ran in. A missing clock
// or setting leaves its header out, and any failure sends the page as it was.
const PROFILED_HANDLER_SOURCE = `export default async function middleware(request, context) {
  const started = now();
  const response = await handle(request, context);
  const ended = now();
  if (response.status !== 200 || response.headers.has(${JSON.stringify(MIDDLEWARE_NEXT_HEADER)})) return response;
  try {
    const headers = new Headers(response.headers);
    if (Number.isFinite(started) && Number.isFinite(ended)) {
      const dur = Math.min(600000, Math.max(0, ended - started)).toFixed(3);
      headers.append("Server-Timing", \`marque;dur=\${dur}\`);
    }
    const region = functionRegion();
    if (typeof region === "string" && /^[a-z]{3}\\d{1,2}$/.test(region)) headers.set("X-Marque-Region", region);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  } catch {
    return response;
  }
}
`;

/**
 * The generated analytics option. Deployment tooling reads the setting from this exact line. A preview
 * self-access build makes a sink for each request, which alone holds that request's token.
 */
function analyticsOption({ analytics, analyticsHttp, posthog, analyticsEnv, previewOidcSelfAccess }) {
  const jsonLog = analytics ? "jsonLog: true, " : "";
  const environment = JSON.stringify(analyticsEnv);
  if (previewOidcSelfAccess) {
    return `analyticsForRequest: (request) => ({ ${jsonLog}sink: createHttpSink({ ...baseHttpSinkOptions, fetch: makeAnalyticsFetch(readPreviewOidcToken(request)) }), environment: ${environment} })`;
  }
  if (posthog) return `analytics: { ${jsonLog}sink: postHogSink, environment: ${environment} }`;
  if (analyticsHttp) return `analytics: { ${jsonLog}sink: httpSink, environment: ${environment} }`;
  return `analytics: ${analytics ? JSON.stringify({ jsonLog: true, environment: analyticsEnv }) : "false"}`;
}

// What a generated index.js gives the collector as trusted evidence about a request's agent: what Vercel says
// about a verified bot, the client's address with the agents' published ranges until those expire, or both.
// Neither source throws. Without evidence it is undefined, and the agent is what the request itself claims.
const VERIFIED_BOT_SOURCE = `const verifiedBotEvidence = createVercelAgentEvidenceGetter();
`;
const CLIENT_IP_SOURCE = `const clientIpEvidence = (request) => {
  if (!(Date.now() < AGENT_IP_RANGES_EXPIRES_AT)) return undefined;
  const clientIp = readSingleVercelClientIp(request);
  return clientIp === null ? undefined : { clientIp, ipRanges: AGENT_IP_RANGES };
};
`;

function evidenceSource({ trustsVerifiedBots, hasIpRanges }) {
  if (trustsVerifiedBots && hasIpRanges) {
    return `${VERIFIED_BOT_SOURCE}${CLIENT_IP_SOURCE}const getAgentEvidence = (request) => {
  const host = verifiedBotEvidence(request);
  const address = clientIpEvidence(request);
  return host && address ? { ...host, ...address } : host ?? address;
};

`;
  }
  if (trustsVerifiedBots) return `${VERIFIED_BOT_SOURCE}const getAgentEvidence = verifiedBotEvidence;\n\n`;
  return hasIpRanges ? `${CLIENT_IP_SOURCE}const getAgentEvidence = clientIpEvidence;\n\n` : "";
}

function indexSource({
  analytics, analyticsHttp, posthog, analyticsEnv, profile, previewOidcSelfAccess, markdown, measured, observation, exposures, middlewarePath, generator,
}) {
  const counted = analytics || analyticsHttp || posthog !== null;
  const { observeAgents, markdownByAccept, trustVercelVerifiedBot: trustsVerifiedBots } = observation.signals;
  const hasIpRanges = observation.ipRanges !== null;
  const hasEvidence = trustsVerifiedBots || hasIpRanges;
  const contracts = [...(trustsVerifiedBots ? ["createVercelAgentEvidenceGetter"] : []), ...(hasIpRanges ? ["readSingleVercelClientIp"] : [])];
  return `// Generated by ${generator}. Marque is free software: GNU AGPL, version 3 only.
import { createPrebuiltMiddleware } from "./${jsName(RUNTIME_ENTRY)}";${markdown ? `
import { prefersMarkdown } from "./${jsName(NEGOTIATION_ENTRY)}";` : ""}${counted ? `
import { ${exposures ? "createActionExposureRecorder, " : ""}createAnalyticsCollector, isInternalSubrequest } from "./${jsName(ANALYTICS_ENTRY)}";` : ""}${analyticsHttp ? `
import { createHttpSink } from "./${jsName(HTTP_ANALYTICS_ENTRY)}";` : ""}${posthog ? `
import { createPostHogSink } from "./${jsName(POSTHOG_ANALYTICS_ENTRY)}";` : ""}${hasEvidence ? `
import { ${contracts.join(", ")} } from "./${jsName(CONTRACTS_ENTRY)}";` : ""}
import { ${exposures ? "ACTION_IDS, " : ""}${hasIpRanges ? "AGENT_IP_RANGES, AGENT_IP_RANGES_EXPIRES_AT, " : ""}${exposures ? "DELIVERED_ACTIONS, " : ""}${markdown ? "MARKDOWN_HEADERS, " : ""}PAGES, RESPONSE_HEADERS } from "./${PAGES_FILE}";

${analyticsHttp ? `${previewOidcSelfAccess ? PREVIEW_HTTP_SINK_SOURCE : HTTP_SINK_SOURCE}
` : ""}${posthog ? `${postHogSinkSource(posthog, analyticsEnv)}
` : ""}${evidenceSource({ trustsVerifiedBots, hasIpRanges })}${measured ? MEASURING_SOURCE : ""}const handle = createPrebuiltMiddleware({
  paths: Object.keys(PAGES),
  pages: PAGES,
  responseHeaders: (path) => RESPONSE_HEADERS[path],
  internalPath: ${JSON.stringify(`/${middlewarePath}`)},
  ${analyticsOption({ analytics, analyticsHttp, posthog, analyticsEnv, previewOidcSelfAccess })},${counted ? `
  createCollector: createAnalyticsCollector,
  isInternalSubrequest,` : ""}${markdown ? `
  markdown: true,
  prefersMarkdown,
  markdownHeaders: (path) => MARKDOWN_HEADERS[path],` : ""}${measured ? `
  metrics: true,
  nowMs: now,
  readRegion: functionRegion,` : ""}${markdownByAccept ? `
  markdownByAccept: true,` : ""}${observeAgents ? `
  observeAgents: true,` : ""}${hasEvidence ? `
  getAgentEvidence,` : ""}${exposures ? `
  createExposureRecorder: createActionExposureRecorder,
  actionIds: ACTION_IDS,
  deliveredActions: DELIVERED_ACTIONS,` : ""}
});

${profile && !measured ? MEASURING_SOURCE : ""}${profile ? PROFILED_HANDLER_SOURCE : HANDLER_SOURCE}`;
}

/**
 * Every file of the Edge function, in memory, checked for portability and size.
 * @param {object} options
 * @param {Record<string, { html: string, bytesBefore: number, bytesAfter: number }>} options.pages by enrolled
 *   path, as optimizeEnrolledHtml() returns them
 * @param {Record<string, Record<string, string>>} options.responseHeaders by enrolled path
 * @param {Record<string, Record<string, string>>} [options.markdownHeaders] for `markdown`, by enrolled path, of
 *   the pages that have a Markdown version. Defaults to `responseHeaders`
 * @param {boolean} [options.analytics] log JSON lines
 * @param {boolean} [options.analyticsHttp] POST events to a collector
 * @param {object | false | null} [options.analyticsPostHog] send events straight to PostHog, as normalizePostHogOptions()
 *   takes it. Not with `analyticsHttp`
 * @param {string} [options.analyticsEnv] "production" or "test". Required with `analyticsPostHog`
 * @param {boolean} [options.profile]
 * @param {boolean} [options.previewOidcSelfAccess] let the HTTP sink reach a collector in the same protected
 *   preview deployment. Needs `analyticsHttp` and the "test" environment
 * @param {boolean} [options.markdown] answer readers that prefer Markdown with it
 * @param {boolean} [options.metrics] add serving time, region and estimated compressed sizes to events. Without
 *   analytics it does nothing, and the pages' estimates are left out. It never changes a response
 * @param {boolean} [options.observeAgents] let events say which agent made a request. Without analytics it does nothing
 * @param {boolean} [options.markdownByAccept] tell the function that requests are also routed by their Accept header. Without
 *   `markdown` it does nothing
 * @param {boolean} [options.trustVercelVerifiedBot] with `observeAgents`, take Vercel's word for a verified bot
 * @param {object | null} [options.agentIpRanges] with `observeAgents`, the agents' published IP ranges, as
 *   normalizeAgentIpRanges() takes them. Always checked, and written to the bundle only when they are used
 * @param {Record<string, string[]>} [options.deliveredActions] by enrolled path, as optimizeEnrolledHtml() returns them
 * @param {unknown} [options.actionIds] as resolveActionIds() takes them. Without analytics, or for an endpoint that is
 *   not in `deliveredActions`, they do nothing and are not written
 * @param {string} options.middlewarePath
 * @param {string} [options.generator] named in the generated files
 * @returns {{ files: Map<string, string>, bytes: number, gzipBytes: number, actionIds?: Record<string, string> }}
 *   `actionIds` has the aliases that events will carry, if any
 */
export function createFunctionBundle({
  pages, responseHeaders, markdownHeaders = responseHeaders, analytics = false, analyticsHttp = false, analyticsPostHog = false, analyticsEnv, profile = false,
  previewOidcSelfAccess = false, markdown = false, metrics = false, observeAgents = false, markdownByAccept = false, trustVercelVerifiedBot = false,
  agentIpRanges = null, deliveredActions = {}, actionIds, middlewarePath, generator = "adapters/vercel/prebuilt.mjs",
}) {
  for (const [name, value] of Object.entries({ markdown, metrics })) {
    if (typeof value !== "boolean") throw new TypeError(`marque: ${name} must be true or false`);
  }
  const posthog = resolvePostHog({ analyticsPostHog, analyticsHttp, analyticsEnv });
  if (typeof previewOidcSelfAccess !== "boolean") throw new TypeError("marque: previewOidcSelfAccess must be true or false");
  if (previewOidcSelfAccess && !(analyticsHttp === true && analyticsEnv === "test")) {
    throw new TypeError('marque: previewOidcSelfAccess needs analyticsHttp and analyticsEnv "test"');
  }
  const observation = resolveObservation({
    markdown, observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges, analytics, analyticsHttp, analyticsPostHog: posthog,
  });
  const measured = hasActiveMetrics({ metrics, analytics, analyticsHttp, analyticsPostHog: posthog });
  const exposures = selectExposures({
    actionIds: resolveActionIds(actionIds), deliveredActions, isCounted: Boolean(analytics || analyticsHttp || posthog),
  });
  const writtenPage = ({ compressed, ...page }) => (measured && compressed ? { ...page, compressed } : page);
  const entries = [
    RUNTIME_ENTRY,
    ...(markdown ? [NEGOTIATION_ENTRY] : []),
    ...(analytics || analyticsHttp || posthog ? [ANALYTICS_ENTRY] : []),
    ...(analyticsHttp ? [HTTP_ANALYTICS_ENTRY] : []),
    ...(posthog ? [POSTHOG_ANALYTICS_ENTRY] : []),
  ];
  const files = new Map([
    [".vc-config.json", `${json({ runtime: "edge", entrypoint: INDEX_FILE })}\n`],
    ["package.json", `${json({ name: "@marque/adapter-vercel-middleware", private: true, license: "AGPL-3.0-only", type: "module" })}\n`],
    ...runtimeFiles(entries),
    [PAGES_FILE, `// Generated by ${generator}: each enrolled page's compact HTML, its original and
// compact size in bytes, and its header rules.
export const PAGES = Object.freeze({
${Object.entries(pages).map(([enrolledPath, page]) => `  ${JSON.stringify(enrolledPath)}: Object.freeze(${JSON.stringify(writtenPage(page))}),`).join("\n")}
});
export const RESPONSE_HEADERS = Object.freeze(${json(responseHeaders)});
${markdown ? `// The headers of each Markdown version, which also say what its page's <head> does.
export const MARKDOWN_HEADERS = Object.freeze(${json(markdownHeaders)});
` : ""}${observation.ipRanges ? `// The IP ranges that agents' operators publish, and when to stop using them, in milliseconds.
export const AGENT_IP_RANGES = Object.freeze({
${Object.entries(observation.ipRanges.families).map(([family, ranges]) => `  ${JSON.stringify(family)}: Object.freeze(${JSON.stringify(ranges)}),`).join("\n")}
});
export const AGENT_IP_RANGES_EXPIRES_AT = ${observation.ipRanges.expiresAtMs};
` : ""}${exposures ? `// The alias that analytics counts each action by, and the actions this build added to each page.
export const ACTION_IDS = Object.freeze(${json(exposures.actionIds)});
export const DELIVERED_ACTIONS = Object.freeze(${json(exposures.deliveredActions)});
` : ""}`],
    [INDEX_FILE, indexSource({
      analytics, analyticsHttp, posthog, analyticsEnv, profile, previewOidcSelfAccess, markdown, measured, observation, exposures, middlewarePath, generator,
    })],
  ]);
  assertPortableBundle(files, {
    analytics, analyticsHttp, analyticsPostHog: posthog, analyticsEnv, profile, previewOidcSelfAccess, markdown, metrics,
    observeAgents, markdownByAccept, trustVercelVerifiedBot, agentIpRanges,
  });
  const bytes = Buffer.from([...files.values()].join(""));
  const gzipBytes = gzipSync(bytes).length;
  if (gzipBytes > EDGE_BUNDLE_LIMIT_BYTES) {
    throw new Error(`marque: the middleware function is ${gzipBytes} bytes after gzip, over Vercel's ${EDGE_BUNDLE_LIMIT_BYTES}. Enroll fewer pages`);
  }
  return { files, bytes: bytes.length, gzipBytes, ...(exposures && { actionIds: exposures.actionIds }) };
}
