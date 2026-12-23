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
//                                        with the compact HTML of each enrolled page. The analytics
//                                        files are there only with analytics on
// and <out-dir>/.vercel/.marque-prebuilt.json, which marks that output as its own to replace.
//
// Also exports createOutputRouter(), an offline model of how Vercel serves that folder.
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";

import { EVENT_ENVIRONMENTS } from "../../analytics/schema.mjs";
import { optimize } from "../../core/index.mjs";
import { staticPageResponse } from "./middleware.mjs";
import { DEFAULT_MIDDLEWARE_PATH, MIDDLEWARE_NEXT_HEADER, checkResponseHeaders, compilePage } from "./prebuilt-runtime.mjs";
import { HANDLER_ONLY_HEADERS, MISSING_HEADERS, READER_UA_VALUE, assertExactPath, conditionsMatch } from "./rewrites.mjs";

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

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const RUNTIME_ENTRY = "adapters/vercel/prebuilt-runtime.mjs";
const ANALYTICS_ENTRY = "analytics/index.mjs";
const HTTP_ANALYTICS_ENTRY = "analytics/http.mjs";
const PAGES_FILE = "pages.js";
const INDEX_FILE = "index.js";

// Synthetic request used only to ask core whether a page can be rewritten.
const PROBE = { origin: "https://marque.invalid", headers: { "user-agent": "Claude-User/1.0 (marque-vercel-build)" } };

/** Files that must never be published, matched on each file or folder name. */
const PRIVATE_NAMES = [
  /^\.env/i, /^\.dev\.vars/i, /^\.npmrc$/i, /^\.git$/i, /^\.vercel$/i, /^parameters\.json$/i,
  /\.(?:pem|key|p12|pfx)$/i, /^id_(?:rsa|ed25519|ecdsa)/i,
];
/** The static adapter's compact pages. Published as plain files they would be readable by everyone. */
const STATIC_ADAPTER_DIR = "_marque";

// ---------------------------------------------------------------- routes

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Vercel matches `src` without case sensitivity unless the route sets `caseSensitive`. */
const compileSrc = ({ src, caseSensitive }) => new RegExp(src, caseSensitive === true ? "" : "i");

/**
 * Characters a redirect capture never contains, written for use inside a character class: "/", "\"
 * and ASCII control characters. Hex escapes keep config.json printable and mean the same in JS, PCRE and RE2.
 */
const UNSAFE_CAPTURE_CHARS = String.raw`/\\\x00-\x1f\x7f`;
const SAFE_SEGMENT_CHAR = `[^${UNSAFE_CAPTURE_CHARS}]`;

function assertMiddlewarePath(name) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new TypeError(`marque: middlewarePath must be one plain path segment, such as ${DEFAULT_MIDDLEWARE_PATH}: ${JSON.stringify(name)}`);
  }
}

function checkPaths(paths) {
  if (!Array.isArray(paths)) throw new TypeError("marque: paths must be an array of exact paths");
  for (const p of paths) assertExactPath(p);
  if (new Set(paths).size !== paths.length) throw new TypeError("marque: enrolled paths must be unique");
  return [...paths];
}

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
 * @returns {{ version: 3, routes: object[] }}
 */
export function buildConfig({
  paths = [], enabled = true, middlewarePath = DEFAULT_MIDDLEWARE_PATH, trailingSlash = false, cleanUrls = false, headerRules = [],
} = {}) {
  assertMiddlewarePath(middlewarePath);
  const enrolled = enabled ? checkPaths(paths) : [];
  const routes = [];
  if (enabled) routes.push({ src: `^/${escapeRegExp(middlewarePath)}(?:/.*)?$`, status: 404 });
  for (const rule of checkHeaderRules(headerRules, enrolled)) routes.push({ ...rule, continue: true });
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
    routes.push({
      src: `^${escapeRegExp(enrolledPath)}$`,
      caseSensitive: true,
      methods: ["GET"],
      has: [{ type: "header", key: "user-agent", value: READER_UA_VALUE }],
      missing: MIDDLEWARE_MISSING_HEADERS.map((key) => ({ type: "header", key })),
      middlewarePath,
      middlewareRawSrc: [enrolledPath],
      continue: true,
    });
  }
  routes.push({ handle: "filesystem" });
  return { version: 3, routes };
}

// ---------------------------------------------------------------- files

const toPosix = (p) => p.split(path.sep).join("/");

function lstatOrNull(file) {
  try {
    return lstatSync(file);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

function within(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The real path `target` has, or would have once created. */
function realTarget(target) {
  let existing = target;
  while (!lstatOrNull(existing)) existing = path.dirname(existing);
  return path.join(realpathSync.native(existing), path.relative(existing, target));
}

function assertPlainDirectory(dir, label, { required = false } = {}) {
  const stat = lstatOrNull(dir);
  if (stat?.isSymbolicLink()) throw new Error(`marque: refusing symlinked ${label}: ${dir}`);
  if (stat ? !stat.isDirectory() : required) throw new Error(`marque: ${label} is not a directory: ${dir}`);
}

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
  if (within(realpathSync.native(REPO_ROOT), realOut)) throw new Error(`marque: refusing to write inside the Marque checkout: ${out}`);
  if (within(realSource, realOut)) throw new Error("marque: the output directory must not be the static directory or inside it");
  if (within(path.join(realOut, ".vercel"), realSource)) throw new Error("marque: the static directory must not be inside the output directory's .vercel folder");
  assertOwnOutput(out);
  return { source, vercelDir: path.join(out, ".vercel") };
}

/** Every file under `root` as a sorted POSIX relative path. Throws on anything that must not be published. */
function listStaticFiles(root, dir = root) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const rel = toPosix(path.relative(root, file));
    if (entry.isSymbolicLink()) throw new Error(`marque: refusing symlink in the static directory: ${rel}`);
    if (PRIVATE_NAMES.some((name) => name.test(entry.name))) throw new Error(`marque: refusing to publish a private file: ${rel}`);
    if (entry.isDirectory()) files.push(...listStaticFiles(root, file));
    else if (entry.isFile()) files.push(rel);
    else throw new Error(`marque: refusing a special file in the static directory: ${rel}`);
  }
  return files.sort();
}

/** Whether every component of `rel` is a directory entry under `root` with exactly that name. */
function hasExactNames(root, rel) {
  let dir = root;
  return rel.split(path.sep).every((name) => {
    const found = readdirSync(dir).includes(name);
    dir = path.join(dir, name);
    return found;
  });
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

/**
 * Optimize one enrolled page. The function serves these exact bytes for the life of the build, so
 * they are checked here: core's own sizes, a lossless trip through the string written to pages.js,
 * and the check the function runs when it loads.
 */
async function readEnrolledPage(source, files, enrolledPath, cleanUrls) {
  const file = findStaticSource(source, enrolledPath);
  const rel = file && toPosix(path.relative(source, file));
  // `files` is what this build publishes.
  if (!file || !files.includes(rel)) throw new Error(`marque: no static HTML file for enrolled path ${enrolledPath}`);
  if (path.basename(rel) !== "index.html" && !cleanUrls) {
    throw new Error(`marque: ${enrolledPath} comes from ${rel}, which Vercel serves at that path only with clean URLs`);
  }
  const bytes = readFileSync(file);
  let html;
  try {
    html = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`marque: ${rel} is not valid UTF-8`);
  }
  let decision;
  const page = staticPageResponse(html);
  const result = await optimize(new Request(PROBE.origin + enrolledPath, { headers: PROBE.headers }), page, [enrolledPath], {
    onDecision: (snapshot) => { decision = snapshot; },
  });
  if (result === page || decision?.outcome !== "optimized") {
    throw new Error(`marque: ${enrolledPath} cannot be optimized (${decision?.reason ?? "unknown"}). Leave it out of the enrolled paths`);
  }
  const { bytesBefore, bytesAfter } = decision;
  const compactBytes = new Uint8Array(await result.arrayBuffer());
  const compiled = { html: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(compactBytes), bytesBefore, bytesAfter };
  const ready = compilePage(() => compiled);
  if (bytesBefore !== bytes.length || ready.state !== "ready" || !Buffer.from(compactBytes).equals(ready.bytes)) {
    throw new Error(`marque: the compact page for ${enrolledPath} did not pass verification`);
  }
  return { page: compiled, summary: { path: enrolledPath, source: rel, rawBytes: bytesBefore, compactBytes: bytesAfter } };
}

// ---------------------------------------------------------------- Edge function bundle

// Static import/export statements at the start of a line (comments are ignored): prefix, specifier, quote.
const IMPORT_RE = /^(\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["'])([^"']+)(["'])/gm;
const NOT_WEB_API = ['"node:', "'node:", "process.", "Buffer", "require(", "import("];

const importsOf = (source) => [...source.matchAll(IMPORT_RE)].map((match) => match[2]);
const jsName = (name) => name.replace(/\.mjs$/, ".js");

/** Never needed to serve a prebuilt page: the HTML optimizer, and the adapters that call it per request. */
const BUILD_ONLY_FILES = [
  "core/html.js", "core/optimize.js", "core/index.js",
  "adapters/vercel/rewrites.js", "adapters/vercel/handler.js", "adapters/vercel/middleware.js",
];

/**
 * The entry modules and every module they reach, keyed by repository path. Vercel's Edge functions
 * support .js, .json and .wasm files only, so each .mjs name becomes .js, in file names and in
 * relative imports. Nothing else changes; the function's package.json makes .js files ES modules.
 */
function runtimeFiles(entries) {
  const files = new Map();
  const queue = [...entries];
  for (const rel of queue) {
    if (files.has(jsName(rel))) continue;
    const source = readFileSync(path.join(REPO_ROOT, ...rel.split("/")), "utf8");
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
/** The one setting the generated index.js of a profiled build may read, spelled exactly so. */
const PROFILE_ENV_READ = /(?<![\w$.])process\.env\.VERCEL_REGION(?![\w$])(?!\s*=(?!=))/g;
/** `process` in code. A function path such as "/process" is a string the generated file may hold. */
const PROCESS_REFERENCE = /(?<!"\/[\w-]*)\bprocess\b/;

/**
 * Throws unless every file is .js or .json, every module resolves inside the bundle and uses Web APIs
 * only, and no module is there that the function does not need. Exported for tests.
 * @param {Map<string, string>} files
 * @param {{ analytics?: boolean, analyticsHttp?: boolean, profile?: boolean }} [options]
 */
export function assertPortableBundle(files, { analytics = false, analyticsHttp = false, profile = false } = {}) {
  const isUnwanted = (name) => BUILD_ONLY_FILES.includes(name) ||
    (!analytics && !analyticsHttp && name.startsWith("analytics/")) ||
    (!analyticsHttp && name === jsName(HTTP_ANALYTICS_ENTRY));
  for (const [name, source] of files) {
    if (isUnwanted(name)) throw new Error(`marque: ${name} must not be in the function bundle`);
    if (name.endsWith(".json")) continue;
    if (!name.endsWith(".js") || name.endsWith(".test.js")) throw new Error(`marque: ${name} does not belong in an Edge function bundle`);
    for (const spec of importsOf(source)) {
      if (!/^\.\.?\/.*\.js$/.test(spec) || !files.has(path.posix.join(path.posix.dirname(name), spec))) {
        throw new Error(`marque: ${name} imports ${spec}, which is not in the function bundle`);
      }
    }
    // Page text is data and may well say "process." or "Buffer"; the generated file has no other code.
    if (name === PAGES_FILE) continue;
    let code = source;
    if (name === INDEX_FILE && analyticsHttp) code = code.replace(ANALYTICS_ENV_READ, "undefined");
    if (name === INDEX_FILE && profile === true) code = code.replace(PROFILE_ENV_READ, "undefined");
    const found = NOT_WEB_API.find((token) => code.includes(token)) ?? PROCESS_REFERENCE.exec(code)?.[0];
    if (found) throw new Error(`marque: ${name} uses ${found}, which the Edge runtime does not support`);
  }
}

const json = (value) => JSON.stringify(value, null, 2);

// The HTTP sink of a generated index.js. The collector's URL and token are read from the deployment's
// environment for each event: this build never reads them, and holds only their names. A missing or
// unusable setting fails that delivery, never the page. The log line carries nothing but a fixed
// reason and an HTTP status.
const HTTP_SINK_SOURCE = `const httpSink = createHttpSink({
  url: () => { try { return process.env.MARQUE_ANALYTICS_URL; } catch { return undefined; } },
  token: () => { try { return process.env.MARQUE_ANALYTICS_TOKEN; } catch { return undefined; } },
  onError: ({ reason, status }) => {
    try {
      console.error(JSON.stringify({
        marque: "analytics_http_error",
        reason: typeof reason === "string" && /^[a-z0-9_]{1,40}$/.test(reason) ? reason : "unknown",
        status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : null,
      }));
    } catch {}
  },
});
`;

const HANDLER_SOURCE = `export default async function middleware(request, context) {
  return handle(request, context);
}
`;

// The handler of a profiled build. It adds two headers to compact pages only: the time the function
// took, appended so a site's own Server-Timing value stays, and the region it ran in, read from the
// deployment's environment for each request and never by this build. A missing clock or setting leaves
// its header out, and any failure sends the page as it was.
const PROFILED_HANDLER_SOURCE = `const now = () => { try { return performance.now(); } catch { return undefined; } };
const functionRegion = () => { try { return process.env.VERCEL_REGION; } catch { return undefined; } };

export default async function middleware(request, context) {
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

/** The generated `analytics` option. Deployment tooling reads the setting from this exact line. */
function analyticsLiteral({ analytics, analyticsHttp, analyticsEnv }) {
  if (analyticsHttp) return `{ ${analytics ? "jsonLog: true, " : ""}sink: httpSink, environment: ${JSON.stringify(analyticsEnv)} }`;
  return analytics ? JSON.stringify({ jsonLog: true, environment: analyticsEnv }) : "false";
}

function indexSource({ analytics, analyticsHttp, analyticsEnv, profile, middlewarePath }) {
  const counted = analytics || analyticsHttp;
  return `// Generated by adapters/vercel/prebuilt.mjs. Marque is free software: GNU AGPL, version 3 only.
import { createPrebuiltMiddleware } from "./${jsName(RUNTIME_ENTRY)}";${counted ? `
import { createAnalyticsCollector, isInternalSubrequest } from "./${jsName(ANALYTICS_ENTRY)}";` : ""}${analyticsHttp ? `
import { createHttpSink } from "./${jsName(HTTP_ANALYTICS_ENTRY)}";` : ""}
import { PAGES, RESPONSE_HEADERS } from "./${PAGES_FILE}";

${analyticsHttp ? `${HTTP_SINK_SOURCE}
` : ""}const handle = createPrebuiltMiddleware({
  paths: Object.keys(PAGES),
  pages: PAGES,
  responseHeaders: (path) => RESPONSE_HEADERS[path],
  internalPath: ${JSON.stringify(`/${middlewarePath}`)},
  analytics: ${analyticsLiteral({ analytics, analyticsHttp, analyticsEnv })},${counted ? `
  createCollector: createAnalyticsCollector,
  isInternalSubrequest,` : ""}
});

${profile ? PROFILED_HANDLER_SOURCE : HANDLER_SOURCE}`;
}

function createFunctionBundle({ pages, responseHeaders, analytics = false, analyticsHttp = false, analyticsEnv, profile = false, middlewarePath }) {
  const entries = [
    RUNTIME_ENTRY,
    ...(analytics || analyticsHttp ? [ANALYTICS_ENTRY] : []),
    ...(analyticsHttp ? [HTTP_ANALYTICS_ENTRY] : []),
  ];
  const files = new Map([
    [".vc-config.json", `${json({ runtime: "edge", entrypoint: INDEX_FILE })}\n`],
    ["package.json", `${json({ name: "@marque/adapter-vercel-middleware", private: true, license: "AGPL-3.0-only", type: "module" })}\n`],
    ...runtimeFiles(entries),
    [PAGES_FILE, `// Generated by adapters/vercel/prebuilt.mjs: each enrolled page's compact HTML, its original and
// compact size in bytes, and its header rules.
export const PAGES = Object.freeze({
${Object.entries(pages).map(([enrolledPath, page]) => `  ${JSON.stringify(enrolledPath)}: Object.freeze(${JSON.stringify(page)}),`).join("\n")}
});
export const RESPONSE_HEADERS = Object.freeze(${json(responseHeaders)});
`],
    [INDEX_FILE, indexSource({ analytics, analyticsHttp, analyticsEnv, profile, middlewarePath })],
  ]);
  assertPortableBundle(files, { analytics, analyticsHttp, profile });
  const bytes = Buffer.from([...files.values()].join(""));
  const gzipBytes = gzipSync(bytes).length;
  if (gzipBytes > EDGE_BUNDLE_LIMIT_BYTES) {
    throw new Error(`marque: the middleware function is ${gzipBytes} bytes after gzip, over Vercel's ${EDGE_BUNDLE_LIMIT_BYTES}. Enroll fewer pages`);
  }
  return { files, bytes: bytes.length, gzipBytes };
}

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
 * @param {string} [options.analyticsEnv] "production" (default) or "test"
 * @param {boolean} [options.profile] for measuring a preview: compact pages carry `Server-Timing` with the
 *   function's own time and `X-Marque-Region` with the region it ran in. No other response changes
 * @param {string} [options.middlewarePath]
 * @param {boolean} [options.trailingSlash]
 * @param {boolean} [options.cleanUrls]
 * @param {{ src: string, headers: Record<string, string> }[]} [options.headerRules]
 * @param {boolean} [options.quiet]
 */
export async function buildStaticOutput({
  staticDir, outDir, paths = [], enabled = true, analytics = false, analyticsHttp = false, analyticsEnv = "production",
  profile = false, middlewarePath = DEFAULT_MIDDLEWARE_PATH, trailingSlash = false, cleanUrls = false, headerRules = [], quiet = false,
} = {}) {
  if (!EVENT_ENVIRONMENTS.includes(analyticsEnv)) throw new TypeError(`marque: analyticsEnv must be one of ${EVENT_ENVIRONMENTS.join(", ")}`);
  if (enabled && (!Array.isArray(paths) || paths.length === 0)) throw new TypeError("marque: name at least one enrolled path, or turn Marque off");
  const config = buildConfig({ paths, enabled, middlewarePath, trailingSlash, cleanUrls, headerRules });

  const { source, vercelDir } = resolveOutput(staticDir, outDir);
  const files = listStaticFiles(source);
  const topLevel = new Set(files.map((file) => file.split("/")[0].toLowerCase().replace(/\.html$/, "")));
  for (const reserved of [middlewarePath, STATIC_ADAPTER_DIR]) {
    if (topLevel.has(reserved.toLowerCase())) throw new Error(`marque: the static directory must not contain ${reserved}`);
  }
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
    const rules = config.routes.filter((route) => route.headers && route.continue);
    const pages = {};
    const responseHeaders = {};
    for (const enrolledPath of paths) {
      const { page, summary } = await readEnrolledPage(source, files, enrolledPath, cleanUrls);
      pages[enrolledPath] = page;
      responseHeaders[enrolledPath] = headersForPath(rules, enrolledPath);
      enrolledSummary.push(summary);
    }
    bundle = createFunctionBundle({
      pages, responseHeaders, analytics: analytics === true, analyticsHttp: analyticsHttp === true, analyticsEnv, profile: profile === true, middlewarePath,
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
    analyticsEnv,
    profile: bundle !== null && profile === true,
    staticFilesCount: files.length,
    funcBytes: bundle?.bytes ?? 0,
    funcGzipBytes: bundle?.gzipBytes ?? 0,
    edgeLimitBytes: EDGE_BUNDLE_LIMIT_BYTES,
    enrolledSummary,
  };
  if (!quiet) console.log(describeBuild(summary));
  return summary;
}

function describeBuild({
  outputDir, enabled, analytics, analyticsHttp, analyticsEnv, profile, staticFilesCount, funcBytes, funcGzipBytes, edgeLimitBytes, enrolledSummary,
}) {
  const sinks = [...(analytics ? ["JSON lines"] : []), ...(analyticsHttp ? ["HTTP POST"] : [])];
  return [
    `marque: built ${outputDir}`,
    `  static files  ${staticFilesCount}, unchanged`,
    ...(enabled ? [
      ...enrolledSummary.map((page) => `  enrolled      ${page.path}  ${page.rawBytes} -> ${page.compactBytes} bytes of HTML for readers`),
      `  function      ${funcBytes} bytes, ${funcGzipBytes} after gzip (limit ${edgeLimitBytes})`,
      `  analytics     ${sinks.length > 0 ? `${sinks.join(" and ")}, environment ${analyticsEnv}` : "off"}`,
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
  for (const rel of listStaticFiles(staticDir)) {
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
  --analytics-env <env>    production (default) or test, for both kinds of analytics
  --profile                for measuring a preview: add Server-Timing and X-Marque-Region to compact pages
                           (off by default)
  --trailing-slash         redirect /a to /a/
  --clean-urls             redirect /a.html and /a/index.html to the page's own URL
  --headers-json <file>    JSON array of { "src": "<regex>", "headers": { ... } }
  --middleware-path <name> function name (default ${DEFAULT_MIDDLEWARE_PATH})
  --quiet                  print nothing on success
  --help                   show this help`;

const FLAGS = {
  "static-dir": { type: "string" }, "out-dir": { type: "string" }, paths: { type: "string" }, off: { type: "boolean" },
  "analytics-json": { type: "boolean" }, "analytics-http": { type: "boolean" }, "analytics-env": { type: "string" },
  profile: { type: "boolean" }, "trailing-slash": { type: "boolean" },
  "clean-urls": { type: "boolean" }, "headers-json": { type: "string" }, "middleware-path": { type: "string" },
  quiet: { type: "boolean" }, help: { type: "boolean", short: "h" },
};

/** @returns {Promise<number>} exit code: 0 built, 1 build refused, 2 bad arguments */
export async function main(argv = process.argv.slice(2), log = console) {
  let flags;
  try {
    flags = parseArgs({ args: argv, options: FLAGS }).values;
    if (!flags.help) {
      for (const name of ["static-dir", "out-dir"]) if (!flags[name]) throw new Error(`--${name} is required`);
      if (!flags.off && !flags.paths) throw new Error("--paths is required unless --off is given");
    }
  } catch (error) {
    log.error(`marque: ${error.message}\n${USAGE}`);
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
    await buildStaticOutput({
      staticDir: flags["static-dir"],
      outDir: flags["out-dir"],
      paths: (flags.paths ?? "").split(",").map((p) => p.trim()).filter(Boolean),
      enabled: !flags.off,
      analytics: flags["analytics-json"],
      analyticsHttp: flags["analytics-http"],
      analyticsEnv: flags["analytics-env"],
      profile: flags.profile,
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
