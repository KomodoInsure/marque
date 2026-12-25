// Marque AWS Wave 2 build and package. Local only: Node 22+ and /usr/bin/zip. No AWS
// credentials, no SAM CLI, no network.
//
//   cd adapters/aws && npm run build          # or: npm run package (same thing)
//   npm run build -- --public-paths '["/pricing"]' [--out /some/dir]
//   npm run build -- --markdown-by-accept --observe-agents   # opt-ins, both off by default
//   npm run build -- --actions ./site-actions.json           # bundle the site's read-only GET actions
//   npm run build -- --preload ./marque.preload.json         # bundle pages made by scripts/preload.mjs
//
// Writes (default adapters/aws/dist/):
//   cloudfront-viewer-request.js   generated cloudfront-js-2.0 code (<= 10,240 bytes)
//   lambda/                        handler.mjs, package.json, LICENSE, core/*.mjs, analytics/*.mjs,
//                                  cache/*.mjs (SAM CodeUri ./lambda)
//                                  With --actions also marque.actions.json, and with --preload
//                                  marque.preload.json
//   marque-lambda.zip              the same files at the zip root (Handler: handler.handler)
//   consumer/                      consumer.mjs, package.json, LICENSE, analytics/*.mjs and the
//                                  core/*.mjs they import (SAM CodeUri ./consumer; deployed only
//                                  with AnalyticsDurable=true)
//   marque-analytics-consumer.zip  the same files at the zip root (Handler: consumer.handler)
//   template.yaml                  self-contained template rendered from ONE public-path list:
//                                  PublicPaths parameter, one exact-path CacheBehavior per
//                                  path, and the generated function code in FunctionCode. The
//                                  two opt-ins above are pinned parameters too. SiteActions
//                                  allows 'true' only with --actions, and defaults to 'false'
//
// Also exports buildAwsPackage(options) for tests.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

import {
  DEFAULT_LAMBDA_ORIGIN_ID,
  DEFAULT_PUBLIC_PATHS,
  MAX_CLOUDFRONT_FUNCTION_BYTES,
  compileCloudFrontViewerRequest,
  generateCloudFrontViewerRequestCode,
} from "../cloudfront-viewer-request.mjs";
import * as core from "../../../core/index.mjs";
import {
  FileTooLargeError,
  MAX_PRELOAD_FILE_BYTES,
  PRELOAD_FILE_NAME,
  cacheNamespacesOf,
  computeRuntimeBuildFingerprint,
  fingerprintRuntime,
  hashActions,
  readBoundedFileSync,
  validatePreloadArtifact,
} from "../handler.mjs";

export const ADAPTER_DIR = fileURLToPath(new URL("..", import.meta.url));
export const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
export const CORE_DIR = join(REPO_ROOT, "core");
export const ANALYTICS_DIR = join(REPO_ROOT, "analytics");
export const CACHE_DIR = join(REPO_ROOT, "cache");
export const REPO_LICENSE = join(REPO_ROOT, "LICENSE");
export const SOURCE_TEMPLATE = join(ADAPTER_DIR, "template.yaml");
export const DEFAULT_OUT_DIR = join(ADAPTER_DIR, "dist");
export const FUNCTION_CODE_PLACEHOLDER = "__MARQUE_CLOUDFRONT_FUNCTION_CODE__";
export const PUBLIC_PATHS_PLACEHOLDER = "__MARQUE_PUBLIC_PATHS_JSON__";
export const PUBLIC_PATH_PLACEHOLDER = "__MARQUE_PUBLIC_PATH__";
export const MARKDOWN_BY_ACCEPT_PLACEHOLDER = "__MARQUE_MARKDOWN_BY_ACCEPT__";
export const OBSERVE_AGENTS_PLACEHOLDER = "__MARQUE_OBSERVE_AGENTS__";
export const SITE_ACTIONS_PLACEHOLDER = "__MARQUE_SITE_ACTIONS__";
export const BEHAVIOR_BEGIN_MARKER = "# @marque-enrolled-behavior";
export const BEHAVIOR_END_MARKER = "# @end-marque-enrolled-behavior";
export const ZIP_NAME = "marque-lambda.zip";
export const CONSUMER_ZIP_NAME = "marque-analytics-consumer.zip";
/** The site's actions inside the reader bundle. handler.mjs reads it from its own folder. */
export const ACTIONS_FILE_NAME = "marque.actions.json";
export { PRELOAD_FILE_NAME }; // likewise, for the pages of --preload
export const ZIP_BIN = "/usr/bin/zip";
/** Fixed mtime for staged files so the zip is byte-for-byte reproducible. */
export const STAGED_MTIME = new Date("2026-01-01T00:00:00Z");

/** package.json written into the reader Lambda bundle (zip root). */
export const LAMBDA_PACKAGE_JSON = Object.freeze({
  name: "@marque/adapter-aws-lambda",
  private: true,
  license: "AGPL-3.0-only",
  type: "module",
  engines: { node: ">=22.0.0" },
  imports: {
    "#marque/core": "./core/index.mjs",
    "#marque/core/policy": "./core/policy.mjs",
    "#marque/analytics": "./analytics/index.mjs",
    "#marque/analytics/queue": "./analytics/queue.mjs",
    "#marque/analytics/aws": "./analytics/aws.mjs",
    "#marque/cache": "./cache/index.mjs",
  },
});

/** package.json written into the analytics consumer Lambda bundle (zip root). */
export const CONSUMER_PACKAGE_JSON = Object.freeze({
  name: "@marque/adapter-aws-analytics-consumer",
  private: true,
  license: "AGPL-3.0-only",
  type: "module",
  engines: { node: ">=22.0.0" },
  imports: {
    "#marque/analytics": "./analytics/index.mjs",
    "#marque/analytics/http": "./analytics/http.mjs",
    "#marque/analytics/posthog": "./analytics/posthog.mjs",
    "#marque/analytics/queue": "./analytics/queue.mjs",
    "#marque/analytics/aws": "./analytics/aws.mjs",
  },
});

/**
 * handler.mjs and consumer.mjs fall back to ../../core/, ../../analytics/ and ../../cache/ only when a
 * "#marque/*" import fails to resolve (repo checkout). In a bundle the imports map always
 * resolves, so these are unreachable there; the build proves the map targets exist and the e2e
 * test proves nothing outside the extracted directory is loaded.
 */
export const HANDLER_CHECKOUT_FALLBACKS = Object.freeze([
  "../../core/index.mjs", "../../core/policy.mjs", "../../analytics/index.mjs", "../../cache/index.mjs",
  "../../analytics/queue.mjs", "../../analytics/aws.mjs",
]);
export const CONSUMER_CHECKOUT_FALLBACKS = Object.freeze([
  "../../analytics/http.mjs", "../../analytics/queue.mjs", "../../analytics/aws.mjs", "../../analytics/posthog.mjs",
]);

/**
 * AWS SDK v3 clients that the Lambda Node.js runtime itself provides. They are never bundled,
 * and only a dynamic import() may name them: nothing loads until the feature is used.
 */
export const READER_RUNTIME_PACKAGES = Object.freeze(["@aws-sdk/client-sqs", "@aws-sdk/client-sns"]);
export const CONSUMER_RUNTIME_PACKAGES = Object.freeze([...READER_RUNTIME_PACKAGES, "@aws-sdk/client-secrets-manager"]);

/** Only the consumer ships the HTTP and PostHog sinks. */
const READER_ANALYTICS_ENTRIES = Object.freeze(["index.mjs", "queue.mjs", "aws.mjs"]);
const CONSUMER_ANALYTICS_ENTRIES = Object.freeze([...READER_ANALYTICS_ENTRIES, "http.mjs", "posthog.mjs"]);

const IMPORT_RE = [
  /\bimport\s+[^"'`;()]*?\bfrom\s*["']([^"']+)["']/g, // import x from "y"
  /\bexport\s+[^"'`;()]*?\bfrom\s*["']([^"']+)["']/g, // export { x } from "y"
  /\bimport\s*["']([^"']+)["']/g, // import "y"
];
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const ANY_DYNAMIC_IMPORT_RE = /\bimport\s*\(/g;

function stripComments(source) {
  // Good enough for this repo's own modules: drop // line comments and /* */ blocks that
  // start at line beginnings, so prose such as "import ... from" in comments is ignored.
  return source
    .replace(/^\s*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/** Static and dynamic import specifiers of an ESM source string. */
export function importSpecifiers(source) {
  const code = stripComments(source);
  const found = { static: new Set(), dynamic: new Set() };
  for (const re of IMPORT_RE) for (const m of code.matchAll(re)) found.static.add(m[1]);
  for (const m of code.matchAll(DYNAMIC_IMPORT_RE)) found.dynamic.add(m[1]);
  return { static: [...found.static], dynamic: [...found.dynamic] };
}

/**
 * Runtime core files reachable from core/index.mjs, core/policy.mjs and `extraEntries`
 * (relative names, such as the core files analytics/ imports).
 * @param {{ entries?: string[] }} [options] start from these files instead of index and policy
 */
export function coreRuntimeClosure(coreDir = CORE_DIR, extraEntries = [], { entries = ["index.mjs", "policy.mjs"] } = {}) {
  const seen = new Set();
  const queue = [...entries, ...extraEntries];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    if (name.endsWith(".test.mjs") || name.includes("/")) throw new Error(`core closure reached a non-runtime file: ${name}`);
    const file = join(coreDir, name);
    if (!existsSync(file)) throw new Error(`core file missing: ${file}`);
    seen.add(name);
    const specs = importSpecifiers(readFileSync(file, "utf8"));
    for (const spec of [...specs.static, ...specs.dynamic]) {
      if (spec.startsWith("node:")) continue;
      if (!spec.startsWith("./")) throw new Error(`core/${name} imports ${spec}: only ./ siblings and node:* are allowed`);
      queue.push(posix.normalize(spec));
    }
  }
  return [...seen].sort();
}

/**
 * Runtime analytics files reachable from analytics/index.mjs, plus the core files they import.
 * Only ./ siblings and ../core/<file>.mjs are allowed: no node:*, packages, tests or subfolders.
 * @param {string} [analyticsDir]
 * @param {{ entries?: string[], runtimePackages?: string[] }} [options] other files to start from,
 *   and the packages that a dynamic import() (never a static one) may name
 * @returns {{ files: string[], coreFiles: string[] }} relative names in analytics/ and core/
 */
export function analyticsRuntimeClosure(analyticsDir = ANALYTICS_DIR, { entries = ["index.mjs"], runtimePackages = [] } = {}) {
  return siblingClosure("analytics", analyticsDir, entries, runtimePackages);
}

/** cache/ files that need a client of the site's own, or only serve tests. Never in a Lambda. */
const CACHE_FILES_NOT_BUNDLED = Object.freeze(["redis.mjs", "redis-live.mjs", "conformance.mjs"]);

/**
 * Runtime cache files reachable from cache/index.mjs, plus the core files they import, under the same
 * rules. Throws when one of them is a shared store's or a test's.
 * @param {string} [cacheDir]
 * @returns {{ files: string[], coreFiles: string[] }} relative names in cache/ and core/
 */
export function cacheRuntimeClosure(cacheDir = CACHE_DIR) {
  const closure = siblingClosure("cache", cacheDir, ["index.mjs"], []);
  const refused = closure.files.find((name) => CACHE_FILES_NOT_BUNDLED.includes(name));
  if (refused) throw new Error(`cache closure reached a file that is not for a Lambda: ${refused}`);
  return closure;
}

function siblingClosure(label, dir, entries, runtimePackages) {
  const seen = new Set();
  const coreFiles = new Set();
  const queue = [...entries];
  while (queue.length) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const file = join(dir, name);
    if (!existsSync(file)) throw new Error(`${label} file missing: ${file}`);
    seen.add(name);
    const specs = importSpecifiers(readFileSync(file, "utf8"));
    const dynamic = specs.dynamic.filter((spec) => !runtimePackages.includes(spec));
    for (const spec of [...specs.static, ...dynamic]) {
      const m = /^(\.\/|\.\.\/core\/)([\w-]+\.mjs)$/.exec(spec); // one dot, so never *.test.mjs
      if (!m) throw new Error(`${label}/${name} imports ${spec}: only ./ siblings and ../core/<file>.mjs runtime modules are allowed`);
      if (m[1] === "./") queue.push(m[2]);
      else coreFiles.add(m[2]);
    }
  }
  return { files: [...seen].sort(), coreFiles: [...coreFiles].sort() };
}

function within(root, target) {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel));
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(p, base));
    else out.push(relative(base, p).split(sep).join("/"));
  }
  return out.sort();
}

/** The "#marque/*" import that a checkout fallback such as ../../analytics/queue.mjs stands in for. */
function fallbackAlias(spec) {
  return `#marque/${spec.replace(/^\.\.\/\.\.\//, "").replace(/(?:\/index)?\.mjs$/, "")}`;
}

/**
 * Prove that every module in the staged bundle resolves inside it. Throws on any escape. The
 * only imports that may leave it are `runtimePackages`, provided by the Lambda runtime, and only
 * through a literal dynamic import(). The defaults describe the reader bundle.
 * @param {string} lambdaDir
 * @param {{ entry?: string, checkoutFallbacks?: readonly string[], runtimePackages?: readonly string[] }} [options]
 * @returns {{ files: string[], checkedImports: number, unreachableFallbacks: string[], runtimeImports: string[] }}
 */
export function verifySelfContained(lambdaDir, {
  entry = "handler.mjs",
  checkoutFallbacks = HANDLER_CHECKOUT_FALLBACKS,
  runtimePackages = READER_RUNTIME_PACKAGES,
} = {}) {
  const pkg = JSON.parse(readFileSync(join(lambdaDir, "package.json"), "utf8"));
  const files = listFiles(lambdaDir);
  let checked = 0;
  const unreachableFallbacks = [];
  const runtimeImports = [];
  for (const file of files.filter((f) => f.endsWith(".mjs") || f.endsWith(".js"))) {
    if (/\.test\.m?js$/.test(file)) throw new Error(`test file staged: ${file}`);
    const abs = join(lambdaDir, file);
    const source = readFileSync(abs, "utf8");
    const code = stripComments(source);
    if ([...code.matchAll(ANY_DYNAMIC_IMPORT_RE)].length !== [...code.matchAll(DYNAMIC_IMPORT_RE)].length) {
      throw new Error(`${file}: a dynamic import() without a literal specifier cannot be checked`);
    }
    const specs = importSpecifiers(source);
    const all = [...specs.static.map((s) => [s, "static"]), ...specs.dynamic.map((s) => [s, "dynamic"])];
    for (const [spec, kind] of all) {
      checked++;
      if (spec.startsWith("node:")) continue;
      if (spec.startsWith("#")) {
        const target = pkg.imports?.[spec];
        if (typeof target !== "string" || !target.startsWith("./")) throw new Error(`${file}: ${spec} is not mapped to ./ in the bundle package.json imports`);
        const resolved = resolve(lambdaDir, target);
        if (!within(lambdaDir, resolved) || !existsSync(resolved)) throw new Error(`${file}: ${spec} -> ${target} does not resolve inside the bundle`);
        continue;
      }
      if (spec.startsWith("./") || spec.startsWith("../")) {
        const resolved = resolve(dirname(abs), spec);
        if (within(lambdaDir, resolved)) {
          if (!existsSync(resolved)) throw new Error(`${file}: ${spec} resolves inside the bundle but the file is missing`);
          continue;
        }
        if (file === entry && kind === "dynamic" && checkoutFallbacks.includes(spec)) {
          // Runs only if the matching "#marque/*" import fails to resolve; require that it cannot.
          const target = pkg.imports?.[fallbackAlias(spec)];
          if (!target || !existsSync(resolve(lambdaDir, target))) {
            throw new Error(`${file} checkout fallback is reachable: ${fallbackAlias(spec)} is not resolvable in the bundle`);
          }
          unreachableFallbacks.push(`${file}: import("${spec}")`);
          continue;
        }
        throw new Error(`${file}: ${kind} import ${spec} escapes the bundle`);
      }
      if (kind === "dynamic" && runtimePackages.includes(spec)) {
        runtimeImports.push(`${file}: import("${spec}")`);
        continue;
      }
      throw new Error(`${file}: bare ${kind} import ${spec} is not allowed (zero dependencies)`);
    }
  }
  return { files, checkedImports: checked, unreachableFallbacks, runtimeImports };
}

/** Indent `code` as the body of a YAML literal block that sits at `indent`. */
export function toYamlLiteralBody(code, indent) {
  if (!code.endsWith("\n") || code.endsWith("\n\n")) throw new Error("function code must end with exactly one newline (YAML `|` clip)");
  if (/\r/.test(code)) throw new Error("function code must not contain CR");
  const lines = code.slice(0, -1).split("\n");
  if (/^[ \t]/.test(lines[0])) throw new Error("function code must not start with whitespace (YAML indentation indicator)");
  return lines.map((l) => (l.length ? indent + l : "")).join("\n");
}

/**
 * Read back the literal block under `FunctionCode: |` from a rendered template. Inverse of
 * the renderer, used by the build self-check and by the tests.
 */
export function extractFunctionCode(templateText) {
  const lines = templateText.split("\n");
  const start = lines.findIndex((l) => /^\s*FunctionCode:\s*\|\s*$/.test(l));
  if (start === -1) throw new Error("FunctionCode: | not found");
  if (lines.findIndex((l, i) => i > start && /^\s*FunctionCode:/.test(l)) !== -1) throw new Error("more than one FunctionCode");
  const keyIndent = lines[start].match(/^\s*/)[0].length;
  const body = [];
  let indent = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") { body.push(""); continue; }
    const ind = line.match(/^ */)[0].length;
    if (indent === null) indent = ind;
    if (ind <= keyIndent || ind < indent) break;
    body.push(line.slice(indent));
  }
  while (body.length && body[body.length - 1] === "") body.pop();
  return body.join("\n") + "\n";
}

/** CloudFront's maximum PathPattern length. */
export const MAX_PATH_PATTERN_LENGTH = 255;

/**
 * Build-time public-path validation: the union of cloudfront-viewer-request.mjs and
 * handler.mjs rules, plus CloudFront PathPattern constraints. Throws TypeError.
 */
export function validateBuildPublicPaths(publicPaths) {
  if (!Array.isArray(publicPaths) || publicPaths.length === 0) throw new TypeError("publicPaths must be a non-empty array");
  const seen = new Set();
  for (const p of publicPaths) {
    const show = JSON.stringify(p);
    if (typeof p !== "string" || p.length === 0) throw new TypeError("each public path must be a non-empty string");
    if (p[0] !== "/") throw new TypeError(`public path ${show} must start with "/"`);
    if (p.length > MAX_PATH_PATTERN_LENGTH) throw new TypeError(`public path ${show.slice(0, 40)}... is ${p.length} characters (CloudFront PathPattern max ${MAX_PATH_PATTERN_LENGTH})`);
    if (p.includes("//")) throw new TypeError(`public path ${show} must not contain "//"`);
    if (p.includes("*")) throw new TypeError(`public path ${show} contains "*", a CloudFront path-pattern wildcard: enroll exact paths only`);
    if (p.includes("\\")) throw new TypeError(`public path ${show} must not contain a backslash`);
    if (/[?#%\s]/.test(p)) throw new TypeError(`public path ${show} must not contain ?, #, % or whitespace`);
    if (/[\u0000-\u001f\u007f]/.test(p)) throw new TypeError(`public path ${show} must not contain control characters`);
    if (p.split("/").some((seg) => seg === "." || seg === "..")) throw new TypeError(`public path ${show} must not contain dot segments`);
    if (seen.has(p)) throw new TypeError(`duplicate public path ${show}`);
    seen.add(p);
  }
  return [...publicPaths];
}

/** YAML single-quoted scalar. */
export function yamlSingleQuoted(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** PathPattern values under Distribution CacheBehaviors (single-quoted or plain). */
export function templatePathPatterns(templateText) {
  return [...templateText.matchAll(/^\s*-\s*PathPattern:\s*(?:'((?:[^']|'')*)'|([^'"\s#]+))\s*$/gm)]
    .map((m) => (m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2]));
}

/** Default and AllowedValues of one template parameter that the build pins. */
export function templatePinnedParameter(templateText, name) {
  const m = templateText.match(new RegExp(`^  ${name}:\\n((?:    .*\\n|      .*\\n)+)`, "m"));
  if (!m) throw new Error(`Parameters.${name} not found in template`);
  const block = m[1];
  const unq = (s) => s.trim().replace(/^'(.*)'$/, "$1").replace(/''/g, "'");
  const def = block.match(/^    Default:\s*(.+)$/m);
  const allowed = [...block.matchAll(/^      -\s*(.+)$/gm)].map((x) => unq(x[1]));
  return { default: def ? unq(def[1]) : null, allowedValues: allowed };
}

/** PublicPaths parameter Default and AllowedValues from the template. */
export function templatePublicPathsParameter(templateText) {
  return templatePinnedParameter(templateText, "PublicPaths");
}

function assertBuildFlags(flags) {
  for (const [name, value] of Object.entries(flags)) {
    if (typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
  }
}

/**
 * Render the source template for one list of public paths (pure; no I/O).
 * Replaces the PublicPaths, MarkdownByAccept and ObserveAgents placeholders, repeats the marked enrolled-behavior entry once
 * per path, and inlines the function code as a YAML literal block. `siteActions` (the bundle has
 * actions) lets SiteActions be 'true'; its default stays 'false'. Throws on any leftover
 * placeholder or a FunctionCode that does not round-trip byte-for-byte.
 */
export function renderTemplate(sourceTemplate, { publicPaths, code, markdownByAccept = false, observeAgents = false, siteActions = false }) {
  const paths = validateBuildPublicPaths(publicPaths);
  assertBuildFlags({ markdownByAccept, observeAgents, siteActions });
  let text = sourceTemplate;

  // Pinned parameters: Default + the single AllowedValues entry, as YAML single-quoted strings.
  const pinned = [
    ["PublicPaths", PUBLIC_PATHS_PLACEHOLDER, JSON.stringify(paths)],
    ["MarkdownByAccept", MARKDOWN_BY_ACCEPT_PLACEHOLDER, String(markdownByAccept)],
    ["ObserveAgents", OBSERVE_AGENTS_PLACEHOLDER, String(observeAgents)],
  ];
  for (const [name, placeholder, value] of pinned) {
    const quoted = `'${placeholder}'`;
    if (text.split(quoted).length - 1 !== 2) throw new Error(`expected ${quoted} exactly twice (${name} Default and AllowedValues)`);
    text = text.split(quoted).join(yamlSingleQuoted(value));
  }

  // SiteActions: its second AllowedValues entry exists only when there are actions to turn on.
  const actionsLine = `      - '${SITE_ACTIONS_PLACEHOLDER}'\n`;
  if (text.split(actionsLine).length - 1 !== 1) throw new Error(`expected '${SITE_ACTIONS_PLACEHOLDER}' exactly once (SiteActions AllowedValues)`);
  text = text.replace(actionsLine, siteActions ? "      - 'true'\n" : "");

  // CacheBehaviors: repeat the marked prototype entry once per path.
  const lines = text.split("\n");
  const b = lines.findIndex((l) => l.trim().startsWith(BEHAVIOR_BEGIN_MARKER));
  const e = lines.findIndex((l) => l.trim() === BEHAVIOR_END_MARKER);
  if (b === -1 || e === -1 || e <= b + 1) throw new Error("enrolled-behavior markers not found in template.yaml");
  if (lines.filter((l) => l.trim().startsWith(BEHAVIOR_BEGIN_MARKER)).length !== 1) throw new Error("more than one enrolled-behavior block");
  const proto = lines.slice(b + 1, e).join("\n");
  const protoQuoted = `'${PUBLIC_PATH_PLACEHOLDER}'`;
  if (proto.split(protoQuoted).length - 1 !== 1) throw new Error(`the enrolled-behavior entry must contain PathPattern: ${protoQuoted} exactly once`);
  const indent = lines[b].match(/^ */)[0];
  const rendered = [
    `${indent}# Exact-path behaviors rendered by scripts/build.mjs for ${JSON.stringify(paths)}`,
    ...paths.map((p) => proto.split(protoQuoted).join(yamlSingleQuoted(p))),
  ];
  text = [...lines.slice(0, b), ...rendered, ...lines.slice(e + 1)].join("\n");

  // FunctionCode.
  const lineRe = new RegExp(`^( +)${FUNCTION_CODE_PLACEHOLDER}[ ]*$`, "m");
  if (text.split(FUNCTION_CODE_PLACEHOLDER).length - 1 !== 1) throw new Error(`expected exactly one ${FUNCTION_CODE_PLACEHOLDER}`);
  const lm = text.match(lineRe);
  if (!lm) throw new Error(`${FUNCTION_CODE_PLACEHOLDER} must be alone on its line under FunctionCode: |`);
  const before = text.slice(0, lm.index).trimEnd().split("\n").pop();
  if (!/^\s*FunctionCode:\s*\|\s*$/.test(before)) throw new Error("the placeholder must directly follow `FunctionCode: |`");
  text = text.replace(lineRe, () => toYamlLiteralBody(code, lm[1]));

  if (/__MARQUE_[A-Z_]+__|@marque-enrolled-behavior|@end-marque-enrolled-behavior/.test(text)) throw new Error("placeholder left in rendered template");
  if (extractFunctionCode(text) !== code) throw new Error("rendered FunctionCode does not round-trip byte-for-byte");
  const patterns = templatePathPatterns(text);
  if (JSON.stringify(patterns) !== JSON.stringify(paths)) throw new Error(`rendered PathPatterns ${JSON.stringify(patterns)} != ${JSON.stringify(paths)}`);
  for (const [name, , value] of pinned) {
    const param = templatePinnedParameter(text, name);
    if (param.default !== value || param.allowedValues.length !== 1 || param.allowedValues[0] !== value) {
      throw new Error(`rendered ${name} parameter does not match the build's value`);
    }
  }
  const { default: actionsDefault, allowedValues } = templatePinnedParameter(text, "SiteActions");
  if (actionsDefault !== "false" || allowedValues.join() !== (siteActions ? "false,true" : "false")) {
    throw new Error("rendered SiteActions parameter does not match the build's actions");
  }
  return text;
}

/** A list from the command line: a JSON array, or values separated by commas. Null for none. */
export function parsePublicPaths(raw) {
  if (raw == null || raw === "") return null;
  const s = String(raw).trim();
  if (s.startsWith("[")) return JSON.parse(s);
  return s.split(",").map((p) => p.trim()).filter(Boolean);
}

/**
 * The parsed JSON file of an option such as --actions. Its contents are never quoted in an error. With
 * `maxBytes`, a larger file is refused without being read.
 */
export function readJsonFile(option, file, maxBytes) {
  if (file === "") throw new Error(`${option} needs a file`);
  let bytes;
  try {
    bytes = maxBytes === undefined ? readFileSync(file) : readBoundedFileSync(file, maxBytes);
  } catch (error) {
    if (error instanceof FileTooLargeError) throw new Error(`the ${option} file ${file} is ${error.message}`);
    throw new Error(`cannot read the ${option} file ${file} (${error?.code ?? "error"})`);
  }
  let json;
  // Fatal, or a damaged label would be published with replacement characters.
  try { json = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new Error(`the ${option} file ${file} is not valid UTF-8`); }
  try { return JSON.parse(json); } catch { throw new Error(`the ${option} file ${file} is not valid JSON`); }
}

/** These actions as core prepares them, or null for none. Throws core's TypeError on invalid ones. */
function prepareBuildActions(actions, paths) {
  if (actions === undefined) return null;
  const prepared = core.prepareActions(actions, { paths });
  return prepared.actions.length > 0 ? prepared : null;
}

const PRELOAD_REMEDIES = Object.freeze({
  buildFingerprint: "it was made with other versions of core/, cache/ or handler.mjs",
  actionsSha256: "it was made with other actions than this build's --actions",
  markdownByAccept: "it was made with another --markdown-by-accept than this build's",
  userVersion: "it was made with --cache-version, which the built Lambda does not have",
  scope_mismatch: "it was made with --cache-namespace, which the built Lambda does not have",
});

/**
 * The bundled file's text for a preload artifact, and what is in it, or null for none. Refuses one that
 * the built Lambda would refuse, as far as a build can tell: the origins and the other settings are
 * stack parameters, which only the Lambda can compare. Errors never quote the artifact.
 */
function renderPreload(preload, { paths, prepared, markdownByAccept }) {
  if (preload === undefined || preload === null) return null;
  const refuse = (why) => { throw new Error(`the preload cannot be bundled: ${why}. Make a new one with scripts/preload.mjs`); };
  const verdict = validatePreloadArtifact(preload, {
    buildFingerprint: computeRuntimeBuildFingerprint(), actionsSha256: hashActions(prepared), markdownByAccept,
    userVersion: null, // like the namespace, an option of createHandler() that no stack parameter sets
  }, { paths, namespaces: cacheNamespacesOf(), isPartial: true });
  if (!verdict.ok) {
    const cause = verdict.field ?? verdict.reason; // a field can have any name
    refuse(Object.hasOwn(PRELOAD_REMEDIES, cause) ? `${PRELOAD_REMEDIES[cause]}, or was changed since (${verdict.reason})` : verdict.reason);
  }
  const json = JSON.stringify(preload, null, 2) + "\n";
  const bytes = Buffer.byteLength(json);
  if (bytes > MAX_PRELOAD_FILE_BYTES) refuse(`${bytes} bytes are more than ${MAX_PRELOAD_FILE_BYTES}`);
  const { entries, routes, representations } = verdict;
  return { json, summary: { entries, bytes, sha256: sha256(json), routes, representations } };
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function setMtimes(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) setMtimes(p);
    utimesSync(p, STAGED_MTIME, STAGED_MTIME);
  }
  utimesSync(dir, STAGED_MTIME, STAGED_MTIME);
}

/**
 * Stage one Lambda bundle and zip it (files at the zip root; -X drops uid/gid extras so the zip
 * is reproducible). Every module is an unmodified copy of its source. `extraFiles` maps further
 * names at the root to their text.
 */
function buildBundle({
  dir, zipPath, zipBin, licensePath, packageJson, entry, coreFiles, analyticsFiles, cacheFiles = [], checkoutFallbacks, runtimePackages, extraFiles = {},
}) {
  for (const sub of ["core", "analytics", ...(cacheFiles.length > 0 ? ["cache"] : [])]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, entry), readFileSync(join(ADAPTER_DIR, entry)));
  for (const name of coreFiles) writeFileSync(join(dir, "core", name), readFileSync(join(CORE_DIR, name)));
  for (const name of analyticsFiles) writeFileSync(join(dir, "analytics", name), readFileSync(join(ANALYTICS_DIR, name)));
  for (const name of cacheFiles) writeFileSync(join(dir, "cache", name), readFileSync(join(CACHE_DIR, name)));
  writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson, null, 2) + "\n");
  writeFileSync(join(dir, "LICENSE"), readFileSync(licensePath));
  for (const [name, text] of Object.entries(extraFiles)) writeFileSync(join(dir, name), text);
  const checked = verifySelfContained(dir, { entry, checkoutFallbacks, runtimePackages });
  if (!checked.files.includes("LICENSE")) throw new Error("LICENSE missing from the staged bundle root");
  setMtimes(dir);

  const zip = spawnSync(zipBin, ["-rqX", zipPath, ...checked.files], { cwd: dir, encoding: "utf8", env: { ...process.env, TZ: "UTC" } });
  if (zip.status !== 0) throw new Error(`zip failed (${zip.status}): ${zip.stderr || zip.error}`);
  const zipBuf = readFileSync(zipPath);
  return { ...checked, zip: { path: zipPath, bytes: zipBuf.length, sha256: sha256(zipBuf) } };
}

/**
 * Build everything. Synchronous work, async signature for callers.
 * @param {object} [options]
 * @param {string[]} [options.publicPaths] default DEFAULT_PUBLIC_PATHS
 * @param {string} [options.lambdaOriginId] default "marque-reader-lambda"
 * @param {boolean} [options.markdownByAccept] default false
 * @param {boolean} [options.observeAgents] default false. Needs a core that exports its agent regex
 * @param {object[]} [options.actions] the site's read-only GET actions, as core's prepareActions()
 *   takes them, bundled as marque.actions.json. Default none; [] is none too
 * @param {object | null} [options.preload] a marque.aws.preload.v1 artifact from scripts/preload.mjs,
 *   bundled as marque.preload.json. Default none
 * @param {string} [options.outDir] default adapters/aws/dist
 * @param {string} [options.zipBin] default /usr/bin/zip
 * @param {boolean} [options.quiet]
 * @param {string} [options.licensePath] default: repo root LICENSE (required; tests only override it)
 */
export async function buildAwsPackage({
  publicPaths = DEFAULT_PUBLIC_PATHS,
  lambdaOriginId = DEFAULT_LAMBDA_ORIGIN_ID,
  markdownByAccept = false,
  observeAgents = false,
  actions,
  preload = null,
  outDir = DEFAULT_OUT_DIR,
  zipBin = ZIP_BIN,
  quiet = false,
  licensePath = REPO_LICENSE,
} = {}) {
  const paths = validateBuildPublicPaths(publicPaths); // before anything touches outDir
  const prepared = prepareBuildActions(actions, paths);
  const actionsJson = prepared === null ? null : JSON.stringify(prepared.actions, null, 2) + "\n";
  assertBuildFlags({ markdownByAccept });
  const preloaded = renderPreload(preload, { paths, prepared, markdownByAccept });
  outDir = resolve(outDir);
  if (outDir === resolve(ADAPTER_DIR) || outDir === resolve(REPO_ROOT) || !/dist|marque/i.test(outDir)) {
    throw new Error(`refusing to clean outDir ${outDir}: name it .../dist or include "marque"`);
  }
  if (!existsSync(zipBin)) throw new Error(`${zipBin} not found: install zip (macOS and most Linux images ship it)`);

  // The bundle ships unmodified AGPL-3.0-only source; its LICENSE must travel with it.
  if (!existsSync(licensePath) || !statSync(licensePath).isFile() || statSync(licensePath).size === 0) {
    throw new Error(`repo root LICENSE not found (or empty) at ${licensePath}: refusing to build a Lambda zip without it (AGPL-3.0-only)`);
  }
  const sourceTemplate = readFileSync(SOURCE_TEMPLATE, "utf8");

  if (!new RegExp(`^\\s*-\\s*Id:\\s*${lambdaOriginId}\\s*$`, "m").test(sourceTemplate)) {
    throw new Error(`template.yaml has no origin with Id: ${lambdaOriginId}`);
  }

  // 0. Generate and render everything that depends on the options BEFORE touching outDir,
  //    so invalid ones never leave a half-cleaned dist/.
  const code = generateCloudFrontViewerRequestCode({ publicPaths: paths, lambdaOriginId, markdownByAccept, observeAgents });
  const cfBytes = Buffer.byteLength(code, "utf8");
  if (cfBytes > MAX_CLOUDFRONT_FUNCTION_BYTES) throw new Error(`CloudFront Function is ${cfBytes} bytes (> ${MAX_CLOUDFRONT_FUNCTION_BYTES})`);
  compileCloudFrontViewerRequest(code); // syntax + cloudfront-js-2.0 subset check
  const rendered = renderTemplate(sourceTemplate, { publicPaths: paths, code, markdownByAccept, observeAgents, siteActions: actionsJson !== null });
  const readerAnalytics = analyticsRuntimeClosure(ANALYTICS_DIR, { entries: READER_ANALYTICS_ENTRIES, runtimePackages: READER_RUNTIME_PACKAGES });
  const readerCache = cacheRuntimeClosure();
  const readerCore = coreRuntimeClosure(CORE_DIR, [...readerAnalytics.coreFiles, ...readerCache.coreFiles]);
  // The consumer handles events only, never HTML: just the core files its analytics modules import.
  const consumerAnalytics = analyticsRuntimeClosure(ANALYTICS_DIR, { entries: CONSUMER_ANALYTICS_ENTRIES, runtimePackages: CONSUMER_RUNTIME_PACKAGES });
  const consumerCore = coreRuntimeClosure(CORE_DIR, consumerAnalytics.coreFiles, { entries: [] });

  // 1. Clean.
  rmSync(outDir, { recursive: true, force: true });
  const lambdaDir = join(outDir, "lambda");
  const consumerDir = join(outDir, "consumer");
  mkdirSync(outDir, { recursive: true });

  // 2. CloudFront Function code.
  const cfPath = join(outDir, "cloudfront-viewer-request.js");
  writeFileSync(cfPath, code);

  // 3. The reader Lambda.
  const reader = buildBundle({
    dir: lambdaDir, zipPath: join(outDir, ZIP_NAME), zipBin, licensePath,
    packageJson: LAMBDA_PACKAGE_JSON, entry: "handler.mjs", coreFiles: readerCore, analyticsFiles: readerAnalytics.files, cacheFiles: readerCache.files,
    checkoutFallbacks: HANDLER_CHECKOUT_FALLBACKS, runtimePackages: READER_RUNTIME_PACKAGES,
    extraFiles: {
      ...(actionsJson === null ? {} : { [ACTIONS_FILE_NAME]: actionsJson }),
      ...(preloaded === null ? {} : { [PRELOAD_FILE_NAME]: preloaded.json }),
    },
  });
  // The Lambda compares the preload with its own files. A core file that nothing imports is not staged.
  if (preloaded !== null) {
    const staged = pathToFileURL(join(lambdaDir, sep));
    if (fingerprintRuntime(new URL("handler.mjs", staged), staged) !== computeRuntimeBuildFingerprint()) {
      throw new Error("the staged runtime files differ from the checkout's, so the Lambda would refuse the preload");
    }
  }

  // 4. The analytics consumer Lambda. Always built; the template deploys it only on request.
  const consumer = buildBundle({
    dir: consumerDir, zipPath: join(outDir, CONSUMER_ZIP_NAME), zipBin, licensePath,
    packageJson: CONSUMER_PACKAGE_JSON, entry: "consumer.mjs", coreFiles: consumerCore, analyticsFiles: consumerAnalytics.files,
    checkoutFallbacks: CONSUMER_CHECKOUT_FALLBACKS, runtimePackages: CONSUMER_RUNTIME_PACKAGES,
  });

  // 5. dist/template.yaml (rendered in step 0).
  const templatePath = join(outDir, "template.yaml");
  writeFileSync(templatePath, rendered);

  const summary = {
    outDir,
    publicPaths: paths,
    lambdaOriginId,
    markdownByAccept,
    observeAgents,
    actions: actionsJson === null ? null : { count: prepared.actions.length, bytes: Buffer.byteLength(actionsJson), sha256: sha256(actionsJson) },
    preload: preloaded === null ? null : preloaded.summary,
    cloudFrontFunction: { path: cfPath, bytes: cfBytes, limit: MAX_CLOUDFRONT_FUNCTION_BYTES, sha256: sha256(code) },
    lambdaDir,
    stagedFiles: reader.files,
    license: { spdx: LAMBDA_PACKAGE_JSON.license, path: join(lambdaDir, "LICENSE"), bytes: statSync(licensePath).size, sha256: sha256(readFileSync(licensePath)) },
    checkedImports: reader.checkedImports,
    unreachableFallbacks: reader.unreachableFallbacks,
    runtimeImports: reader.runtimeImports,
    zip: reader.zip,
    consumer: {
      dir: consumerDir,
      stagedFiles: consumer.files,
      checkedImports: consumer.checkedImports,
      unreachableFallbacks: consumer.unreachableFallbacks,
      runtimeImports: consumer.runtimeImports,
      zip: consumer.zip,
    },
    template: { path: templatePath, bytes: statSync(templatePath).size },
  };

  if (!quiet) {
    const rel = (p) => relative(process.cwd(), p) || ".";
    console.log([
      "Marque AWS package built (no AWS credentials used)",
      `  public paths           ${JSON.stringify(paths)}`,
      `  opt-ins                markdown by Accept ${markdownByAccept ? "on" : "off"}, observe agents ${observeAgents ? "on" : "off"}`,
      ...(observeAgents ? OBSERVE_AGENTS_NOTICE : []),
      ...(summary.actions ? [`  site actions           ${summary.actions.count} in ${ACTIONS_FILE_NAME}, off until you deploy with SiteActions=true and PublicSiteOrigin`] : []),
      ...(summary.preload ? [`  preloaded pages        ${summary.preload.entries} in ${PRELOAD_FILE_NAME} (${summary.preload.bytes} bytes), off until you deploy with ReaderCache=true`] : []),
      `  CloudFront Function    ${rel(cfPath)}  ${cfBytes} / ${MAX_CLOUDFRONT_FUNCTION_BYTES} bytes (${(100 * cfBytes / MAX_CLOUDFRONT_FUNCTION_BYTES).toFixed(1)}%)`,
      `  Lambda zip             ${rel(reader.zip.path)}  ${reader.zip.bytes} bytes  sha256 ${reader.zip.sha256.slice(0, 16)}`,
      `  consumer zip           ${rel(consumer.zip.path)}  ${consumer.zip.bytes} bytes  sha256 ${consumer.zip.sha256.slice(0, 16)}`,
      `  SAM CodeUri            ${rel(lambdaDir)}/, ${rel(consumerDir)}/ (only with AnalyticsDurable=true)`,
      `  template               ${rel(templatePath)}  (PublicPaths, ${paths.length} exact-path behaviors and FunctionCode rendered; self-contained)`,
      `  staged files           ${reader.files.join(", ")}`,
      `  consumer files         ${consumer.files.join(", ")}`,
      `  license                ${LAMBDA_PACKAGE_JSON.license}; LICENSE at each zip root (${summary.license.bytes} bytes, copied from repo root)`,
      `  imports checked        ${reader.checkedImports} + ${consumer.checkedImports}, all inside their bundle except optional AWS SDK clients from the Lambda runtime` +
        ` (unreachable checkout fallbacks: ${reader.unreachableFallbacks.length + consumer.unreachableFallbacks.length})`,
    ].join("\n"));
  }
  return summary;
}

/** Printed for a build with observeAgents: what serving agents through the Lambda changes for them. */
const OBSERVE_AGENTS_NOTICE = [
  "  NOTE: --observe-agents serves known agents' anonymous GETs through the Lambda, so for them:",
  "    - a page over MaxResponseBytes, or a 6 MB response envelope, becomes 502 response-too-large",
  "    - an origin slower than OriginTimeoutMs becomes 504 upstream-timeout",
  "    - responses are Cache-Control: private, no-store, without your CDN cache headers",
  "    - your origin sees User-Agent: Marque-Origin-Fetch/1. Requests with cookies, credentials, a query",
  "      or conditional headers, and other methods, still go to the site and are not observed",
  "    CloudFront logs or AWS WAF Bot Control logs observe agents without a proxy. See README.md.",
];

/** Build flags: `--name`, `--name=true` or `--name=false`. */
const FLAG_OPTIONS = { "--markdown-by-accept": "markdownByAccept", "--observe-agents": "observeAgents" };

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
    const flag = /^(--markdown-by-accept|--observe-agents)(?:=(true|false))?$/.exec(a);
    if (flag) opts[FLAG_OPTIONS[flag[1]]] = flag[2] !== "false";
    else if (a === "--public-paths") opts.publicPaths = parsePublicPaths(next());
    else if (a.startsWith("--public-paths=")) opts.publicPaths = parsePublicPaths(a.slice(15));
    else if (a === "--actions") opts.actions = readJsonFile("--actions", next());
    else if (a.startsWith("--actions=")) opts.actions = readJsonFile("--actions", a.slice(10));
    else if (a === "--preload") opts.preload = readJsonFile("--preload", next(), MAX_PRELOAD_FILE_BYTES);
    else if (a.startsWith("--preload=")) opts.preload = readJsonFile("--preload", a.slice(10), MAX_PRELOAD_FILE_BYTES);
    else if (a === "--out") opts.outDir = next();
    else if (a.startsWith("--out=")) opts.outDir = a.slice(6);
    else if (a === "--quiet") opts.quiet = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!opts.publicPaths) {
    const fromEnv = parsePublicPaths(process.env.MARQUE_PUBLIC_PATHS);
    if (fromEnv) opts.publicPaths = fromEnv;
  }
  return opts;
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    await buildAwsPackage(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`marque build failed: ${error?.message ?? error}`);
    process.exit(1);
  }
}
