// Development helper, not part of the runtime: discovers *.test.mjs under
// core/, cache/, analytics/, adapters/ and integration/ (recursively, skipping
// missing directories) and runs them with the built-in Node test runner.
// examples/ is skipped: its prototypes use Bun (examples/agent-edge) and
// Python/uv with jsonschema (examples/portable-history). Zero tests is a failure.
import { spawnSync } from "node:child_process";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const TEST_ROOTS = Object.freeze(["core", "cache", "analytics", "adapters", "integration"]);
const SKIP = new Set(["node_modules", ".git"]);

function collect(dir, found) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path, found);
    else if (entry.isFile() && entry.name.endsWith(".test.mjs")) found.push(path);
  }
  return found;
}

/** Sorted test file paths relative to `root`. */
export function discoverTestFiles(root) {
  const files = [];
  for (const name of TEST_ROOTS) {
    const dir = join(root, name);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {}
    if (isDir) collect(dir, files);
  }
  return files.map(f => relative(root, f)).sort();
}

function main() {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const files = discoverTestFiles(root);
  if (files.length === 0) {
    console.error("No *.test.mjs files found under", TEST_ROOTS.join(", "), "- refusing to report success with zero tests.");
    process.exit(1);
  }
  const run = spawnSync(process.execPath, ["--test", ...process.argv.slice(2), ...files], { cwd: root, stdio: "inherit" });
  process.exit(run.status ?? 1);
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) main();
