#!/usr/bin/env node
// Marque source release: a curated, byte-for-byte reproducible .tar.gz of the
// self-hosted source tree, plus a `sha256sum -c` / `shasum -a 256 -c` file.
//
//   node scripts/release-source.mjs [--out release/dist] [--check]
//
// Zero dependencies, node:* built-ins only. It never shells out to tar or gzip.
// Reproducibility, stated precisely:
//   - The USTAR/PAX tar stream is byte-for-byte identical across runs, machines
//     and macOS/Linux (fixed mtime, uid/gid 0, empty owner names, sorted POSIX
//     paths, fixed modes). That is why it uses this built-in writer: BSD tar
//     (macOS) and GNU tar (Linux) emit different headers for the same tree.
//   - The compressed .tar.gz, and so its SHA-256, is byte-for-byte identical for
//     the same Node/zlib build (gzip header normalized to MTIME 0, OS 3).
//     Different Node/zlib versions can emit different DEFLATE bytes for the same
//     tar stream, so compare digests built with the same Node release.
//
// Every curated file is required: a missing file fails the build before
// anything is written. --out refuses symlinked directories (including a
// symlinked ancestor that resolves into the checkout) and symlinked or
// non-regular target files, and never touches unrelated files in --out.
//
// The archive is built from an explicit allowlist read from the working tree,
// not from `git archive`: approved files that are not committed yet are
// included, while anything off the allowlist (untracked notes, secrets, build
// output, pilot results) never is. Symlinks inside the allowlist fail closed.
//
// scripts/release-package.mjs builds the npm tarball with the same archive writer,
// path checks, atomic writes and command line, all exported from here.

import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

export const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 2026-01-01T00:00:00Z: every entry gets this mtime. */
export const FIXED_MTIME = 1767225600;

export const ROOT_FILES = Object.freeze(["LICENSE", "README.md", "CONTRIBUTING.md", "package.json", "package-lock.json", ".gitignore"]);

/** Marque brand SVGs used by README.md: exact names only, so no other asset can slip in. */
export const BRAND_ASSET_FILES = Object.freeze(["marque-logo.svg", "marque-logo-dark.svg", "marque-mark.svg"]);

/** Host icons used by README.md, plus their credits: exact names only, so no other asset can slip in. */
export const HOST_ASSET_FILES = Object.freeze(["README.md", "aws.svg", "caddy.svg", "cloudflare.svg", "nextjs.svg", "nginx.svg", "nodejs.svg", "vercel.svg"]);

/** Curated directories and the files each may contribute (globs relative to the directory). */
export const CURATED_DIRS = Object.freeze([
  { dir: "core", patterns: ["*.mjs", "README.md", "scripts/run-tests.mjs"] },
  { dir: "cache", patterns: ["*.mjs", "README.md"] },
  { dir: "analytics", patterns: ["*.mjs", "README.md", "QUEUE.md", "POSTHOG.md"] },
  { dir: "cli", patterns: ["*.mjs", "README.md", "MEASURE.md", "REHEARSE.md", "EXPERIMENT.md", "example-plan.json", "example-pairs.json"] },
  {
    dir: "adapters/aws",
    patterns: ["*.mjs", "README.md", "lambda-url-v2.contract.md", "package.json", "parameters.example.json", "template.yaml", ".gitignore", "scripts/build.mjs", "scripts/preload.mjs"],
  },
  { dir: "adapters/cloudflare", patterns: ["*.mjs", "README.md", "wrangler.toml"] },
  { dir: "adapters/static", patterns: ["*.mjs", "README.md", "nginx.conf", "Caddyfile", "nginx-analytics.conf", "Caddyfile.analytics"] },
  { dir: "adapters/vercel", patterns: ["*.mjs", "README.md", "CACHE.md", "PREBUILT-ACTIONS.md", "vercel.json"] },
  { dir: "integration", patterns: ["**/*.mjs", "README.md", "ADAPTER_ROUTES.md", "ACTION_HANDOFF.md", "fixtures/stock-task.json", "fixtures/answer-task.json", "fixtures/handoff-task.json", "fixtures/handoff-sessions.json", "fixtures/experiment-plan.json"] },
  { dir: "examples/agent-discovery", patterns: ["*.mjs", "README.md", "browser/*.mjs", "browser/README.md"] },
  // Exact names only: trial outputs, manifests, logs or stray scripts beside the harness must never ship.
  { dir: "examples/agent-observation", patterns: ["README.md", "schema.mjs", "handler.mjs", "server.mjs", "observation.test.mjs"] },
  // Exact name only: the copyable config example, never scripts or outputs beside it.
  { dir: "examples/configured-actions", patterns: ["actions.json"] },
  // Exact names only: the collector's data directory or a stray script beside it must never ship.
  { dir: "examples/analytics-collector", patterns: ["collector.mjs", "README.md"] },
  // Exact names only: tokens, Redis dumps or stray scripts beside the queue tools must never ship.
  { dir: "examples/analytics-queue", patterns: ["ingress.mjs", "worker.mjs", "redis-client.mjs", "README.md"] },
  // Exact names only: database URLs, password files, dumps or an installed pg beside these must never ship.
  { dir: "examples/analytics-postgres", patterns: ["README.md", "forwarder.mjs", "ingress-handler.mjs", "maintenance.mjs", "postgres.live.mjs", "roles.sql", "schema.sql"] },
  // Exact names only: API keys, notes or stray scripts beside the dashboard command must never ship.
  { dir: "examples/analytics-posthog", patterns: ["README.md", "dashboard-template.json", "provision-dashboard.mjs", "queries.sql"] },
  { dir: "assets", patterns: BRAND_ASSET_FILES },
  { dir: "assets/hosts", patterns: HOST_ASSET_FILES },
  { dir: "scripts", patterns: ["release-source.mjs", "release-package.mjs"] },
  { dir: "release", patterns: ["README.md"] },
  { dir: ".github/workflows", patterns: ["ci.yml"] },
]);

/** Files every release must contain; any one missing fails the build before anything is written. */
export const REQUIRED_FILES = Object.freeze([
  ...ROOT_FILES,
  ...BRAND_ASSET_FILES.map((name) => `assets/${name}`),
  ...HOST_ASSET_FILES.map((name) => `assets/hosts/${name}`),
  "core/index.mjs",
  "core/actions.mjs",
  "core/agents.mjs",
  "core/agents.test.mjs",
  "core/markdown.mjs",
  "core/negotiation.mjs",
  "core/responsive.mjs",
  "core/actions.test.mjs",
  "core/declared-actions.test.mjs",
  "core/markdown.test.mjs",
  "core/negotiation.test.mjs",
  "core/optimize-markdown.test.mjs",
  "core/responsive.test.mjs",
  "core/README.md",
  "core/scripts/run-tests.mjs",
  "cache/index.mjs",
  "cache/policy.mjs",
  "cache/memory.mjs",
  "cache/front.mjs",
  "cache/redis.mjs",
  "cache/conformance.mjs",
  "cache/cache.test.mjs",
  "cache/redis.test.mjs",
  "cache/redis-live.mjs",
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
  "analytics/posthog-dashboard.mjs",
  "analytics/analytics.test.mjs",
  "analytics/http.test.mjs",
  "analytics/queue.test.mjs",
  "analytics/redis.test.mjs",
  "analytics/aws.test.mjs",
  "analytics/postgres.test.mjs",
  "analytics/ingress.test.mjs",
  "analytics/posthog.test.mjs",
  "analytics/posthog-dashboard.test.mjs",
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
  "adapters/aws/consumer.mjs",
  "adapters/aws/consumer.test.mjs",
  "adapters/aws/cache-preload-timing.test.mjs",
  "adapters/aws/scripts/preload.mjs",
  "adapters/cloudflare/verify.mjs",
  "adapters/static/access-log.mjs",
  "adapters/static/actions.test.mjs",
  "adapters/static/nginx-analytics.conf",
  "adapters/static/Caddyfile.analytics",
  "adapters/vercel/CACHE.md",
  "adapters/vercel/PREBUILT-ACTIONS.md",
  "adapters/vercel/actions-dynamic.test.mjs",
  "adapters/vercel/overlay-actions.test.mjs",
  "adapters/vercel/prebuilt-actions.test.mjs",
  "adapters/vercel/agent-observation.test.mjs",
  "adapters/vercel/cache.mjs",
  "adapters/vercel/cache.test.mjs",
  "adapters/vercel/contracts.mjs",
  "adapters/vercel/markdown-metrics.test.mjs",
  "adapters/vercel/middleware.mjs",
  "adapters/vercel/overlay.mjs",
  "adapters/vercel/overlay.test.mjs",
  "adapters/vercel/prebuilt.mjs",
  "adapters/vercel/prebuilt-bundle.mjs",
  "adapters/vercel/prebuilt-runtime.mjs",
  "adapters/vercel/prebuilt.test.mjs",
  "adapters/vercel/rewrites.mjs",
  "adapters/vercel/verify-pilot.mjs",
  "adapters/vercel/verify-pilot.test.mjs",
  "integration/demo.mjs",
  "integration/analytics-demo.mjs",
  "integration/agent-observation.test.mjs",
  "integration/audit.test.mjs",
  "integration/check.test.mjs",
  "integration/check-agents.test.mjs",
  "integration/check-content.test.mjs",
  "integration/check-headers.test.mjs",
  "integration/check-markdown.test.mjs",
  "integration/check-configured-actions.test.mjs",
  "integration/check-action-availability.test.mjs",
  "integration/configured-actions.test.mjs",
  "integration/ACTION_HANDOFF.md",
  "integration/action-handoff.test.mjs",
  "integration/fixtures/action-handoff-site.mjs",
  "integration/fixtures/stock-task.json",
  "integration/fixtures/stock-site.mjs",
  "integration/fixtures/text-reader.mjs",
  "integration/fixtures/answer-task.json",
  "integration/fixtures/handoff-task.json",
  "integration/fixtures/handoff-sessions.json",
  "integration/fixtures/answer-site.mjs",
  "integration/fixtures/answer-reader.mjs",
  "integration/fixtures/answer-evaluator.mjs",
  "integration/rehearse.test.mjs",
  "integration/rehearse-answer.test.mjs",
  "integration/rehearse-replay.test.mjs",
  "integration/experiment.test.mjs",
  "integration/fixtures/experiment-plan.json",
  "integration/fixtures/experiment-control.mjs",
  "integration/fixtures/experiment-candidate.mjs",
  "integration/fixtures/experiment-runner.mjs",
  "integration/fixtures/experiment-site.mjs",
  "integration/answer-verification.test.mjs",
  "integration/buyer-journey.test.mjs",
  "integration/check-fixtures/pages.mjs",
  "integration/edge-verify.test.mjs",
  "integration/release.test.mjs",
  "integration/analytics-adapters.test.mjs",
  "integration/analytics-http-adapters.test.mjs",
  "integration/analytics-collector.test.mjs",
  "integration/analytics-queue.test.mjs",
  "integration/analytics-queue-redis.live.mjs",
  "integration/analytics-overlay-postgres-posthog.test.mjs",
  "integration/analytics-vercel-posthog-direct.test.mjs",
  "integration/aws-queue.test.mjs",
  "integration/measure.test.mjs",
  "integration/portability-boundaries.test.mjs",
  "integration/report.test.mjs",
  "integration/report-actions.test.mjs",
  "examples/agent-discovery/discovery.test.mjs",
  "examples/agent-discovery/transform-check.mjs",
  "examples/agent-observation/README.md",
  "examples/agent-observation/schema.mjs",
  "examples/agent-observation/handler.mjs",
  "examples/agent-observation/server.mjs",
  "examples/agent-observation/observation.test.mjs",
  "examples/configured-actions/actions.json",
  "examples/analytics-collector/collector.mjs",
  "examples/analytics-collector/README.md",
  "examples/analytics-queue/ingress.mjs",
  "examples/analytics-queue/worker.mjs",
  "examples/analytics-queue/redis-client.mjs",
  "examples/analytics-queue/README.md",
  "examples/analytics-postgres/README.md",
  "examples/analytics-postgres/forwarder.mjs",
  "examples/analytics-postgres/ingress-handler.mjs",
  "examples/analytics-postgres/maintenance.mjs",
  "examples/analytics-postgres/postgres.live.mjs",
  "examples/analytics-postgres/roles.sql",
  "examples/analytics-postgres/schema.sql",
  "examples/analytics-posthog/README.md",
  "examples/analytics-posthog/dashboard-template.json",
  "examples/analytics-posthog/provision-dashboard.mjs",
  "examples/analytics-posthog/queries.sql",
  "scripts/release-source.mjs",
  "scripts/release-package.mjs",
  "release/README.md",
  ".github/workflows/ci.yml",
]);

export const EXECUTABLE_FILES = Object.freeze(
  new Set([
    "cli/check.mjs",
    "cli/audit.mjs",
    "cli/report.mjs",
    "cli/measure.mjs",
    "adapters/cloudflare/verify.mjs",
    "adapters/static/access-log.mjs",
    "adapters/static/build.mjs",
    "examples/analytics-collector/collector.mjs",
    "examples/analytics-queue/ingress.mjs",
    "examples/analytics-queue/worker.mjs",
    "examples/analytics-posthog/provision-dashboard.mjs",
    "integration/analytics-demo.mjs",
    "scripts/release-source.mjs",
    "scripts/release-package.mjs",
  ]),
);

/** Directory names never descended into (build output, pilot results, stored events, dirty-tree scratch space). */
export const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "coverage",
  ".git",
  "results",
  "data",
  "state",
  "appendonlydir",
  ".wrangler",
  ".vercel",
  ".next",
  ".aws-sam",
  "tmp",
  "temp",
  "scratch",
  ".cache",
]);

/** File basenames that are never released, even if a pattern matches. */
export const DENY_FILE = Object.freeze([
  /^\.env/i,
  /\.tgz$/i,
  /\.tar(\.gz)?$/i,
  /\.zip$/i,
  /\.log$/i,
  // Stored events and databases, with SQLite's -wal, -shm and -journal files.
  /\.(?:jsonl|ndjson|wal|shm|(?:sqlite3?|db)(?:-(?:wal|shm|journal))?)$/i,
  // Redis/Valkey persistence files (their multi-part AOF lives in appendonlydir/).
  /\.(?:rdb|aof)$/i,
  /^\.DS_Store$/,
  /^parameters\.json$/i,
  /^\.npmrc$/i,
  /^\.pgpass$/i,
  /^\.dev\.vars/i,
  /\.(pem|key|p12|pfx|crt)$/i,
  /^id_(rsa|ed25519|ecdsa)/i,
]);

const OUTPUT_FORBIDDEN_DIRS = ["core", "cache", "cli", "analytics", "adapters", "integration", "examples", "assets", "scripts", ".git", ".github", "node_modules"];

export class ReleaseError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReleaseError";
  }
}

export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*" && glob[i + 2] === "/") {
      re += "(?:[^/]+/)*";
      i += 2;
    } else if (c === "*") re += "[^/]*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const toPosix = (p) => p.split(path.sep).join("/");

export function assertSafeRelPath(rel) {
  if (rel === "" || rel.startsWith("/") || rel.includes("\\") || rel.split("/").some((s) => s === "" || s === "." || s === "..")) {
    throw new ReleaseError(`unsafe path in release manifest: ${JSON.stringify(rel)}`);
  }
  if (rel.includes("\0")) throw new ReleaseError(`NUL in path: ${JSON.stringify(rel)}`);
}

export function isDenied(rel) {
  const parts = rel.split("/");
  const base = parts[parts.length - 1];
  return parts.slice(0, -1).some((p) => SKIP_DIRS.has(p)) || DENY_FILE.some((re) => re.test(base));
}

export function lstatOrNull(abs) {
  try {
    return lstatSync(abs);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

/** Absolute path of a root file that must exist and be a regular file, never a symlink. */
export function requireRootFile(rootDir, name) {
  const abs = path.join(rootDir, name);
  const st = lstatOrNull(abs);
  if (!st) throw new ReleaseError(`required root file missing: ${name}`);
  if (st.isSymbolicLink()) throw new ReleaseError(`refusing symlink in release tree: ${name}`);
  if (!st.isFile()) throw new ReleaseError(`${name} is not a regular file`);
  return abs;
}

/**
 * Walk `dir` (POSIX, relative to `rootDir`) and add every regular file `isReleased(rel)` accepts to
 * `found`, as relative path -> absolute path. Skipped directories and denied files never match, and
 * symlinks fail closed.
 * @returns {boolean} false when `dir` does not exist
 */
export function walkReleaseTree(rootDir, dir, isReleased, found) {
  let absDir = rootDir;
  let walked = "";
  for (const part of dir.split("/")) {
    absDir = path.join(absDir, part);
    walked = walked ? `${walked}/${part}` : part;
    const st = lstatOrNull(absDir);
    if (!st) return false;
    if (st.isSymbolicLink()) throw new ReleaseError(`refusing symlinked directory: ${walked}`);
    if (!st.isDirectory()) throw new ReleaseError(`${walked} is not a directory`);
  }

  const visit = (abs, relDir) => {
    for (const entry of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const childAbs = path.join(abs, entry.name);
      const rel = `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(childAbs, rel);
        continue;
      }
      const matches = isReleased(rel);
      if (entry.isSymbolicLink()) {
        // A symlink that would be released (or a symlinked directory that could hide
        // released files) is refused outright; any other symlink is just off-list junk.
        let targetIsDir = false;
        try {
          targetIsDir = lstatSync(realpathSync(childAbs)).isDirectory();
        } catch {}
        if ((matches && !isDenied(rel)) || targetIsDir) throw new ReleaseError(`refusing symlink in release tree: ${rel}`);
        continue;
      }
      if (!entry.isFile() || !matches || isDenied(rel)) continue;
      assertSafeRelPath(rel);
      found.set(rel, childAbs);
    }
  };
  visit(absDir, dir);
  return true;
}

function walkCurated(rootDir, { dir, patterns }, found) {
  const matchers = patterns.map(globToRegExp);
  return walkReleaseTree(rootDir, dir, (rel) => matchers.some((re) => re.test(rel.slice(dir.length + 1))), found);
}

export function readJson(abs, label) {
  let value;
  try {
    value = JSON.parse(readFileSync(abs, "utf8"));
  } catch (err) {
    throw new ReleaseError(`cannot parse ${label}: ${err.message}`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ReleaseError(`${label} is not a JSON object`);
  return value;
}

/**
 * Read and check the metadata every release artifact depends on: package.json, package-lock.json and LICENSE.
 * @returns {{ pkg: any, lock: any, version: string }}
 */
export function validateReleaseMetadata(rootDir) {
  const pkg = readJson(requireRootFile(rootDir, "package.json"), "package.json");
  const lock = readJson(requireRootFile(rootDir, "package-lock.json"), "package-lock.json");
  if (pkg.license !== "AGPL-3.0-only") throw new ReleaseError(`package.json license must be "AGPL-3.0-only", got ${JSON.stringify(pkg.license)}`);
  if (pkg.private !== true) throw new ReleaseError(`package.json must stay "private": true (no public npm publication)`);
  const version = pkg.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
    throw new ReleaseError(`package.json version is not a release version: ${JSON.stringify(version)}`);
  }
  if (lock.version !== version || lock.packages?.[""]?.version !== version) {
    throw new ReleaseError(`package-lock.json version does not match package.json ${version}: run npm install --package-lock-only`);
  }
  const license = readFileSync(requireRootFile(rootDir, "LICENSE"), "utf8").trimStart();
  if (!license.startsWith("GNU AFFERO GENERAL PUBLIC LICENSE") || !/Version 3, 19 November 2007/.test(license.slice(0, 200))) {
    throw new ReleaseError("LICENSE must be the GNU Affero General Public License v3");
  }
  return { pkg, lock, version };
}

/** package.json `bin` targets, as written there. */
export function binTargets(pkg) {
  const { bin } = pkg;
  return (typeof bin === "string" ? [bin] : bin && typeof bin === "object" ? Object.values(bin) : []).map(String);
}

/** Sorted `{ path, abs, mode }` manifest entries for a relative path -> absolute path map. */
export function toManifestFiles(found, executables) {
  return [...found.entries()]
    .map(([rel, abs]) => ({ path: rel, abs, mode: executables.has(rel) ? 0o755 : 0o644 }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Collect the curated release manifest from a working tree.
 * Read-only: throws ReleaseError on any missing required file or bad metadata.
 * @param {string} [rootDir]
 * @returns {{ version: string, prefix: string, files: { path: string, abs: string, mode: number }[] }}
 */
export function collectReleaseFiles(rootDir = REPO_ROOT) {
  rootDir = path.resolve(rootDir);
  const found = new Map();

  for (const name of ROOT_FILES) found.set(name, requireRootFile(rootDir, name));
  const { pkg, version } = validateReleaseMetadata(rootDir);

  for (const spec of CURATED_DIRS) {
    if (!walkCurated(rootDir, spec, found)) throw new ReleaseError(`curated directory missing: ${spec.dir}/`);
  }

  for (const rel of REQUIRED_FILES) {
    if (!found.has(rel)) throw new ReleaseError(`required release file missing: ${rel}`);
  }

  for (const target of binTargets(pkg)) {
    const rel = target.replace(/^\.\//, "");
    if (!found.has(rel)) throw new ReleaseError(`package.json bin target not in release: ${target}`);
  }

  return { version, prefix: `marque-source-${version}`, files: toManifestFiles(found, EXECUTABLE_FILES) };
}

// ---------------------------------------------------------------------------
// Deterministic POSIX USTAR writer + normalized gzip.

const BLOCK = 512;
const RECORD = BLOCK * 20;

function octal(value, width) {
  const s = value.toString(8);
  if (s.length > width - 1) throw new ReleaseError(`value ${value} does not fit a ${width}-byte tar field`);
  return s.padStart(width - 1, "0") + "\0";
}

function header({ name, mode, size, type }) {
  const buf = Buffer.alloc(BLOCK, 0);
  const nameBytes = Buffer.from(name, "utf8");
  if (nameBytes.length > 100) throw new Error("internal: tar name over 100 bytes");
  nameBytes.copy(buf, 0);
  buf.write(octal(mode, 8), 100, "ascii");
  buf.write(octal(0, 8), 108, "ascii"); // uid
  buf.write(octal(0, 8), 116, "ascii"); // gid
  buf.write(octal(size, 12), 124, "ascii");
  buf.write(octal(FIXED_MTIME, 12), 136, "ascii");
  buf.fill(0x20, 148, 156); // checksum placeholder: spaces
  buf.write(type, 156, "ascii");
  buf.write("ustar\0", 257, "ascii");
  buf.write("00", 263, "ascii");
  // uname/gname (265, 297) stay empty; devmajor/devminor as octal zero.
  buf.write(octal(0, 8), 329, "ascii");
  buf.write(octal(0, 8), 337, "ascii");
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return buf;
}

function pad(len) {
  const rem = len % BLOCK;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rem, 0);
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyLen = Buffer.byteLength(body, "utf8");
  let len = bodyLen + 1;
  while (String(len).length + bodyLen !== len) len = String(len).length + bodyLen;
  return `${len}${body}`;
}

function pushEntry(chunks, { name, mode, data, type }) {
  const nameBytes = Buffer.byteLength(name, "utf8");
  // eslint-disable-next-line no-control-regex
  if (nameBytes > 100 || /[^\x20-\x7e]/.test(name)) {
    const pax = Buffer.from(paxRecord("path", name), "utf8");
    const base = name.replace(/\/$/, "").split("/").pop();
    let paxName = `PaxHeader/${base}`;
    while (Buffer.byteLength(paxName, "utf8") > 100 || /[^\x20-\x7e]/.test(paxName)) paxName = "PaxHeader/entry";
    chunks.push(header({ name: paxName, mode: 0o644, size: pax.length, type: "x" }), pax, pad(pax.length));
    const short = Buffer.from(name, "utf8").subarray(0, 100).toString("ascii").replace(/[^\x20-\x7e]/g, "_");
    chunks.push(header({ name: short, mode, size: data.length, type }));
  } else {
    chunks.push(header({ name, mode, size: data.length, type }));
  }
  if (data.length) chunks.push(data, pad(data.length));
}

/**
 * Build a deterministic .tar.gz. Each entry is `{ path, data, mode }` with a
 * POSIX relative path; parent directories are added automatically under `prefix/`.
 * @param {{ path: string, data: Buffer | Uint8Array | string, mode?: number }[]} entries
 * @param {string} prefix
 * @returns {Buffer}
 */
export function buildTarGz(entries, prefix) {
  if (typeof prefix !== "string" || !/^[A-Za-z0-9._-]+$/.test(prefix)) throw new ReleaseError(`invalid archive prefix: ${JSON.stringify(prefix)}`);
  const files = new Map();
  const dirs = new Set([`${prefix}/`]);
  for (const entry of entries) {
    assertSafeRelPath(entry.path);
    const full = `${prefix}/${entry.path}`;
    if (files.has(full)) throw new ReleaseError(`duplicate archive path: ${entry.path}`);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    files.set(full, { data, mode: entry.mode ?? 0o644 });
    const parts = full.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(`${parts.slice(0, i).join("/")}/`);
  }
  const all = [
    ...[...dirs].map((name) => ({ name, mode: 0o755, data: Buffer.alloc(0), type: "5" })),
    ...[...files].map(([name, f]) => ({ name, mode: f.mode, data: f.data, type: "0" })),
  ].sort((a, b) => Buffer.compare(Buffer.from(a.name, "utf8"), Buffer.from(b.name, "utf8")));

  const chunks = [];
  for (const entry of all) pushEntry(chunks, entry);
  chunks.push(Buffer.alloc(BLOCK * 2, 0));
  let tar = Buffer.concat(chunks);
  if (tar.length % RECORD) tar = Buffer.concat([tar, Buffer.alloc(RECORD - (tar.length % RECORD), 0)]);

  const gz = gzipSync(tar, { level: 9 });
  // RFC 1952: bytes 4-7 MTIME, byte 9 OS. Normalize so the bytes do not depend
  // on the build machine (zlib writes OS 19 on macOS, 3 on Linux).
  gz.writeUInt32LE(0, 4);
  gz[9] = 3;
  return gz;
}

// ---------------------------------------------------------------------------

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertAllowedOut(root, out) {
  if (out === root) throw new ReleaseError("refusing to write release artifacts into the repository root; use release/dist or a directory outside the checkout");
  if (out === path.join(root, "release")) throw new ReleaseError("refusing to write release artifacts into release/ next to release/README.md; use release/dist or a directory outside the checkout");
  for (const name of OUTPUT_FORBIDDEN_DIRS) {
    if (isInside(path.join(root, name), out)) throw new ReleaseError(`refusing to write release artifacts inside ${name}/: ${out}`);
  }
}

/**
 * Resolve --out and refuse anything that could land artifacts in the checkout's
 * source directories: a symlinked or non-directory --out, or a path whose deepest
 * existing ancestor resolves (through symlinks) into a forbidden directory. Both
 * the lexical path and the real path are checked, so /tmp -> /private/tmp style
 * system links keep working while a link into the repository does not.
 */
export function resolveOutDir(rootDir, outDir) {
  const out = path.resolve(rootDir, outDir);
  const st = lstatOrNull(out);
  if (st?.isSymbolicLink()) throw new ReleaseError(`refusing symlinked output directory: ${out}`);
  if (st && !st.isDirectory()) throw new ReleaseError(`output path is not a directory: ${out}`);

  let existing = out;
  while (!lstatOrNull(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const existSt = lstatOrNull(existing);
  if (existSt?.isSymbolicLink() && isInside(rootDir, existing)) {
    throw new ReleaseError(`refusing symlinked output ancestor inside checkout: ${existing}`);
  }
  let realExisting;
  let realRoot;
  try {
    realExisting = realpathSync(existing);
    realRoot = realpathSync(rootDir);
  } catch (err) {
    throw new ReleaseError(`cannot resolve output directory ${out}: ${err.message}`);
  }
  if (!lstatSync(realExisting).isDirectory()) throw new ReleaseError(`output path ancestor is not a directory: ${existing}`);
  const realOut = path.join(realExisting, path.relative(existing, out));

  assertAllowedOut(rootDir, out);
  assertAllowedOut(realRoot, realOut);
  return out;
}

/** Refuse to replace anything at `file` that is not a plain regular file. */
export function assertWritableTarget(file) {
  const st = lstatOrNull(file);
  if (st?.isSymbolicLink()) throw new ReleaseError(`refusing to overwrite symlink: ${file}`);
  if (st && !st.isFile()) throw new ReleaseError(`refusing to overwrite non-file: ${file}`);
}

/** Write via an O_EXCL temp file + rename; only `file` and its own temp file are ever touched. */
export function writeAtomic(file, data) {
  assertWritableTarget(file);
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  let created = false;
  try {
    writeFileSync(tmp, data, { mode: 0o644, flag: "wx" });
    created = true;
    renameSync(tmp, file);
    created = false;
  } finally {
    if (created) rmSync(tmp, { force: true });
  }
}

/**
 * Collect, archive and (unless dryRun) write one release artifact and its .sha256.
 * Fails closed: every check (manifest, output directory, target files) runs
 * before the first mkdir or write, so a failed build leaves nothing behind.
 * @param {{ rootDir?: string, outDir?: string, dryRun?: boolean }} options
 * @param {(rootDir: string) => { version: string, prefix: string, files: { path: string, abs: string, mode: number }[] }} collect
 * @param {(manifest: { version: string, prefix: string }) => string} nameArchive
 */
export function buildReleaseArtifact(options, collect, nameArchive) {
  const rootDir = path.resolve(options.rootDir ?? REPO_ROOT);
  const { dryRun = false } = options;
  const outArg = options.outDir ?? path.join("release", "dist");
  const outDir = resolveOutDir(rootDir, outArg);
  const manifest = collect(rootDir);
  const entries = manifest.files.map((f) => {
    const st = lstatSync(f.abs);
    if (st.isSymbolicLink() || !st.isFile()) throw new ReleaseError(`${f.path} changed while building the release`);
    return { path: f.path, data: readFileSync(f.abs), mode: f.mode };
  });
  const archive = buildTarGz(entries, manifest.prefix);
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const archiveName = nameArchive(manifest);
  const archivePath = path.join(outDir, archiveName);
  const checksumPath = `${archivePath}.sha256`;
  if (!dryRun) {
    assertWritableTarget(archivePath);
    assertWritableTarget(checksumPath);
    mkdirSync(outDir, { recursive: true });
    resolveOutDir(rootDir, outArg); // re-check: nothing swapped in a symlink while we built
    writeAtomic(archivePath, archive);
    writeAtomic(checksumPath, `${sha256}  ${archiveName}\n`);
  }
  return {
    version: manifest.version,
    prefix: manifest.prefix,
    files: manifest.files.map((f) => f.path),
    archiveName,
    archivePath,
    checksumPath,
    bytes: archive.length,
    sha256,
    written: !dryRun,
  };
}

/**
 * Collect, archive and (unless dryRun) write the source release.
 * @param {{ rootDir?: string, outDir?: string, dryRun?: boolean }} [options]
 */
export function buildSourceRelease(options = {}) {
  return buildReleaseArtifact(options, collectReleaseFiles, ({ prefix }) => `${prefix}.tar.gz`);
}

const usage = (command, contents) => `usage: node scripts/${command}.mjs [--out <dir>] [--check|--dry-run] [--help]

  --out <dir>          output directory (default release/dist; never core/, cache/, cli/, adapters/, integration/, assets/, release/ itself,
                       the repo root, a symlink, or a path that resolves into one of those through a symlink)
  --check, --dry-run   list the ${contents} and the archive digest without writing anything
  --help               show this help`;

function parseArgs(argv) {
  const args = { outDir: undefined, dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--check" || a === "--dry-run") args.dryRun = true;
    else if (a === "--out") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new ReleaseError("--out needs a directory");
      args.outDir = v;
    } else if (a.startsWith("--out=")) {
      const v = a.slice(6);
      if (!v) throw new ReleaseError("--out needs a directory");
      args.outDir = v;
    }
    else throw new ReleaseError(`unknown argument: ${a}`);
  }
  return args;
}

/**
 * The command line both release scripts share. Returns the exit code: 0 success or help,
 * 1 build or validation error, 2 bad arguments.
 * @param {{ command: string, label: string, contents: string, build: typeof buildSourceRelease }} spec
 */
export function runReleaseCli({ command, label, contents, build }, argv, io) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.error(`${command}: ${err.message}\n${usage(command, contents)}`);
    return 2;
  }
  if (args.help) {
    io.log(usage(command, contents));
    return 0;
  }
  try {
    const outDir = args.outDir === undefined ? undefined : path.resolve(process.cwd(), args.outDir);
    const r = build({ outDir, dryRun: args.dryRun });
    if (args.dryRun) for (const f of r.files) io.log(`${r.prefix}/${f}`);
    io.log(
      [
        `${label} ${r.version}${r.written ? "" : " (dry run, nothing written)"}`,
        `  files:    ${r.files.length}`,
        `  archive:  ${r.written ? r.archivePath : r.archiveName}`,
        `  bytes:    ${r.bytes}`,
        `  sha256:   ${r.sha256}`,
        ...(r.written ? [`  checksum: ${r.checksumPath}`] : []),
      ].join("\n"),
    );
    return 0;
  } catch (err) {
    io.error(`${command}: ${err.message}`);
    return 1;
  }
}

export function main(argv = process.argv.slice(2), io = { log: console.log, error: console.error }) {
  return runReleaseCli({ command: "release-source", label: "marque source release", contents: "curated files", build: buildSourceRelease }, argv, io);
}

/** Whether the module at `moduleUrl` is the script Node was started with. */
export function invokedDirectly(moduleUrl) {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (invokedDirectly(import.meta.url)) process.exitCode = main();
