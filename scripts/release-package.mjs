#!/usr/bin/env node
// Marque npm package release: a byte-for-byte reproducible komodoinsure-marque-<version>.tgz to
// vendor into a site repository (or verify alongside npm), plus a `sha256sum -c` / `shasum -a 256 -c` file.
//
//   node scripts/release-package.mjs [--out release/dist] [--check]
//
// It ships exactly the files `npm pack` ships, read from the package.json "files"
// patterns, but through the archive writer of release-source.mjs: npm's own bytes
// depend on the npm version, these depend only on the tree and the Node/zlib build.
//
// Zero dependencies, node:* built-ins only, no npm, tar or gzip process. Nothing is
// written unless every check passes: the metadata, the "files" patterns, the package
// layout, every required file, every export and bin target, and the output directory.

import { readFileSync } from "node:fs";
import path from "node:path";

import {
  BRAND_ASSET_FILES,
  HOST_ASSET_FILES,
  REPO_ROOT,
  ReleaseError,
  assertSafeRelPath,
  binTargets,
  buildReleaseArtifact,
  globToRegExp,
  invokedDirectly,
  lstatOrNull,
  requireRootFile,
  runReleaseCli,
  toManifestFiles,
  validateReleaseMetadata,
  walkReleaseTree,
} from "./release-source.mjs";

const BRAND_ASSETS = Object.freeze(BRAND_ASSET_FILES.map((name) => `assets/${name}`));
const HOST_ASSETS = Object.freeze(HOST_ASSET_FILES.map((name) => `assets/hosts/${name}`));
const PACKAGE_ASSETS = Object.freeze([...BRAND_ASSETS, ...HOST_ASSETS]);

/** The build-time Vercel overlay: its five modules and its PREBUILT-ACTIONS.md guide. Exact names only, so no other adapter file or doc can slip in. */
export const VERCEL_OVERLAY_PACKAGE_FILES = Object.freeze([
  "adapters/vercel/overlay.mjs",
  "adapters/vercel/prebuilt-bundle.mjs",
  "adapters/vercel/prebuilt-runtime.mjs",
  "adapters/vercel/rewrites.mjs",
  "adapters/vercel/contracts.mjs",
  "adapters/vercel/PREBUILT-ACTIONS.md",
]);

/** Files every npm tarball must contain; any one missing fails the build before anything is written. */
export const PACKAGE_REQUIRED_FILES = Object.freeze([
  "LICENSE",
  "README.md",
  "CONTRIBUTING.md",
  "package.json",
  "core/index.mjs",
  "core/html.mjs",
  "core/responsive.mjs",
  "core/actions.mjs",
  "core/markdown.mjs",
  "core/negotiation.mjs",
  "core/optimize.mjs",
  "core/policy.mjs",
  "core/reader.mjs",
  "core/agents.mjs",
  "core/README.md",
  "cache/index.mjs",
  "cache/policy.mjs",
  "cache/memory.mjs",
  "cache/front.mjs",
  "cache/redis.mjs",
  "cache/README.md",
  "analytics/index.mjs",
  "analytics/schema.mjs",
  "analytics/sinks.mjs",
  "analytics/http.mjs",
  "analytics/queue.mjs",
  "analytics/redis.mjs",
  "analytics/aws.mjs",
  "analytics/postgres.mjs",
  "analytics/ingress.mjs",
  "analytics/posthog.mjs",
  "analytics/README.md",
  "analytics/QUEUE.md",
  "analytics/POSTHOG.md",
  "cli/check.mjs",
  "cli/audit.mjs",
  "cli/report.mjs",
  "cli/analyze.mjs",
  "cli/format.mjs",
  "cli/headers.mjs",
  "cli/measure.mjs",
  "cli/transport.mjs",
  "cli/README.md",
  "cli/MEASURE.md",
  "cli/REHEARSE.md",
  "cli/rehearse.mjs",
  "cli/rehearse-worker.mjs",
  "cli/rehearse-answer.mjs",
  "cli/rehearse-replay.mjs",
  "cli/EXPERIMENT.md",
  "cli/example-plan.json",
  "cli/example-pairs.json",
  "cli/experiment.mjs",
  "cli/experiment-score.mjs",
  ...VERCEL_OVERLAY_PACKAGE_FILES,
  ...PACKAGE_ASSETS,
]);

/** Files packed with mode 0755 and required to start with a node shebang. Other package.json bin targets join them at build time. */
export const PACKAGE_EXECUTABLE_FILES = Object.freeze(new Set(["cli/check.mjs", "cli/audit.mjs", "cli/report.mjs", "cli/measure.mjs"]));

/** npm packs these whatever "files" says. */
const ALWAYS_PACKED = ["LICENSE", "README.md", "package.json"];
const DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"];
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*)?$/;
const SHEBANG = "#!/usr/bin/env node\n";

/** Source-only paths that neither a "files" pattern nor a packed file may reach, except VERCEL_OVERLAY_PACKAGE_FILES. */
const SOURCE_ONLY = /^(?:adapters|examples|integration|scripts|release|core\/scripts)(?:\/|$)/i;
/** Development modules that sit beside runtime ones. */
const DEV_ONLY = /\.test\.mjs$|^cache\/(?:conformance|redis-live)\.mjs$|^analytics\/posthog-dashboard\.mjs$/i;
const LAYOUT = /^(?:LICENSE|README\.md|CONTRIBUTING\.md|package\.json|(?:core|cache|analytics|cli)\/(?:[^/]+\.mjs|README\.md)|analytics\/(?:QUEUE|POSTHOG)\.md|cli\/(?:MEASURE|REHEARSE|EXPERIMENT)\.md|cli\/example-(?:plan|pairs)\.json)$/;

function assertNoDependencies(manifest, label) {
  for (const field of DEPENDENCY_FIELDS) {
    const value = manifest[field];
    if (value === undefined) continue;
    if (value === null || typeof value !== "object" || Object.keys(value).length > 0) throw new ReleaseError(`${label} must declare no ${field}`);
  }
}

/** The checks npm consumers rely on, beyond the metadata every release artifact shares. */
function validatePackageMetadata(rootDir) {
  const { pkg, lock, version } = validateReleaseMetadata(rootDir);
  if (pkg.name !== "@komodoinsure/marque") throw new ReleaseError(`package.json name must be "@komodoinsure/marque", got ${JSON.stringify(pkg.name)}`);
  if (pkg.private === true) throw new ReleaseError(`package.json must not set "private": true`);
  if (pkg.publishConfig?.access !== "public") throw new ReleaseError(`package.json publishConfig.access must be "public", got ${JSON.stringify(pkg.publishConfig?.access)}`);
  if (pkg.type !== "module") throw new ReleaseError(`package.json type must be "module", got ${JSON.stringify(pkg.type)}`);
  if (!SEMVER.test(version)) throw new ReleaseError(`package.json version is not valid semver: ${JSON.stringify(version)}`);
  const node = /^>=\s*(\d+)(?:\.\d+){0,2}$/.exec(pkg.engines?.node ?? "");
  if (!node || Number(node[1]) < 22) throw new ReleaseError(`package.json engines.node must be ">=22" or later, got ${JSON.stringify(pkg.engines?.node)}`);
  assertNoDependencies(pkg, "package.json");

  const root = lock.packages[""];
  if (lock.name !== pkg.name) throw new ReleaseError(`package-lock.json name does not match package.json: ${JSON.stringify(lock.name)}`);
  if (root.license !== pkg.license) throw new ReleaseError(`package-lock.json license does not match package.json: ${JSON.stringify(root.license)}`);
  const locked = Object.keys(lock.packages).filter((name) => name !== "");
  if (locked.length) throw new ReleaseError(`package-lock.json must lock no dependencies, got ${locked.join(", ")}`);
  assertNoDependencies(lock, "package-lock.json");
  assertNoDependencies(root, "package-lock.json");
  return { pkg, version };
}

/**
 * Check the package.json "files" patterns and return them as ordered rules. Only two forms are
 * understood, because both mean the same here and in npm: an exact file path, and a "*" within the
 * file name. To include files, that name must be exactly "*.mjs".
 * @returns {{ path: string, include: boolean, re: RegExp }[]}
 */
function parsePackageFiles(rootDir, entries) {
  if (!Array.isArray(entries) || entries.length === 0 || !entries.every((entry) => typeof entry === "string")) {
    throw new ReleaseError('package.json "files" must be a non-empty array of strings');
  }
  const refuse = (entry, why) => {
    throw new ReleaseError(`package.json files entry ${JSON.stringify(entry)} ${why}`);
  };
  const rules = entries.map((entry, i) => {
    const include = !entry.startsWith("!");
    const target = include ? entry : entry.slice(1);
    assertSafeRelPath(target);
    if (!/^(?:[\w.-]+\/)*[\w.*-]+$/.test(target) || target.includes("**")) refuse(entry, "is not an exact path or a * within a file name");
    if (SOURCE_ONLY.test(target) && !(include && VERCEL_OVERLAY_PACKAGE_FILES.includes(target))) refuse(entry, "names files the package must not ship");
    if (/^assets(?:\/|$)/i.test(target) && !(include && PACKAGE_ASSETS.includes(target))) refuse(entry, "is not an exact packaged asset");
    const glob = target.includes("*");
    if (include && glob) {
      if (!/\/\*\.mjs$/.test(target)) refuse(entry, "may include by pattern only as <directory>/*.mjs");
      const exclusion = `!${target.replace(/\*\.mjs$/, "*.test.mjs")}`;
      if (!entries.includes(exclusion, i + 1)) refuse(entry, `needs a later ${JSON.stringify(exclusion)}`);
    } else if (include && lstatOrNull(path.join(rootDir, ...target.split("/")))?.isDirectory()) {
      refuse(entry, "is a directory");
    }
    // npm matches without regard to case.
    return { path: target, include, re: new RegExp(globToRegExp(target).source, "i") };
  });
  for (const file of [...VERCEL_OVERLAY_PACKAGE_FILES, ...PACKAGE_ASSETS]) {
    if (!entries.includes(file)) throw new ReleaseError(`package.json files must list ${file}`);
  }
  return rules;
}

/** Every file target in package.json `exports`, however deeply conditions nest. `null` blocks a subpath and names no file. */
function exportTargets(value) {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(exportTargets) : [];
}

/** Require `target`, a package.json field value, to be a packed file; return its path. */
function requireTarget(found, field, target) {
  const rel = target.replace(/^\.\//, "");
  if (!found.has(rel)) throw new ReleaseError(`package.json ${field} target not in package: ${target}`);
  return rel;
}

/**
 * Collect the npm package manifest from a working tree.
 * Read-only: throws ReleaseError on bad metadata, an unexpected or missing file, or a symlink.
 * @param {string} [rootDir]
 * @returns {{ version: string, name: string, prefix: "package", files: { path: string, abs: string, mode: number }[] }}
 */
export function collectPackageFiles(rootDir = REPO_ROOT) {
  rootDir = path.resolve(rootDir);
  const { pkg, version } = validatePackageMetadata(rootDir);
  const rules = parsePackageFiles(rootDir, pkg.files);
  const isPacked = (rel) => rules.findLast(({ re }) => re.test(rel))?.include === true;

  const found = new Map();
  for (const name of ALWAYS_PACKED) found.set(name, requireRootFile(rootDir, name));
  const dirs = new Set();
  for (const { path: target, include } of rules) {
    if (!include) continue;
    if (target.includes("/")) dirs.add(path.posix.dirname(target));
    else if (isPacked(target)) found.set(target, requireRootFile(rootDir, target));
  }
  for (const dir of dirs) walkReleaseTree(rootDir, dir, isPacked, found);

  for (const rel of found.keys()) {
    const isOverlay = VERCEL_OVERLAY_PACKAGE_FILES.includes(rel);
    if ((SOURCE_ONLY.test(rel) && !isOverlay) || DEV_ONLY.test(rel) || !(LAYOUT.test(rel) || PACKAGE_ASSETS.includes(rel) || isOverlay)) {
      throw new ReleaseError(`refusing file outside the package layout: ${rel}`);
    }
  }
  for (const rel of PACKAGE_REQUIRED_FILES) {
    if (!found.has(rel)) throw new ReleaseError(`required package file missing: ${rel}`);
  }

  const exported = exportTargets(pkg.exports);
  if (exported.length === 0) throw new ReleaseError("package.json exports no files");
  for (const target of exported) {
    if (!target.startsWith("./")) throw new ReleaseError(`package.json exports target must start with "./": ${target}`);
    requireTarget(found, "exports", target);
  }
  const executables = new Set(PACKAGE_EXECUTABLE_FILES);
  for (const target of binTargets(pkg)) executables.add(requireTarget(found, "bin", target));
  // npm also packs these two whatever "files" says, so they must already be in the package.
  for (const field of ["main", "browser"]) if (pkg[field] !== undefined) requireTarget(found, field, String(pkg[field]));

  for (const rel of executables) {
    if (!readFileSync(found.get(rel), "utf8").startsWith(SHEBANG)) throw new ReleaseError(`${rel} must start with ${JSON.stringify(SHEBANG)}`);
  }
  return { version, name: pkg.name, prefix: "package", files: toManifestFiles(found, executables) };
}

/**
 * Collect, archive and (unless dryRun) write komodoinsure-marque-<version>.tgz and its .sha256.
 * @param {{ rootDir?: string, outDir?: string, dryRun?: boolean }} [options]
 */
export function buildPackageRelease(options = {}) {
  return buildReleaseArtifact(options, collectPackageFiles, ({ name, version }) => `${name.replace(/^@/, "").replace(/\//g, "-")}-${version}.tgz`);
}

export function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  return runReleaseCli({ command: "release-package", label: "marque npm package", contents: "packed files", build: buildPackageRelease }, argv, io);
}

if (invokedDirectly(import.meta.url)) process.exitCode = main();
