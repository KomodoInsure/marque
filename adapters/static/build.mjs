#!/usr/bin/env node
// Marque static build step. Zero dependencies.
//
//   node adapters/static/build.mjs --dist dist --paths /pricing,/guides/migration
//
// Writes dist/_marque/<path>/index.html for each enrolled path and deletes every
// variant that is no longer enrolled, whose source is gone, or that failed to
// build. Exits 1 when any enrolled page could not be built (its old variant is
// already removed, so the server falls back to the original page).
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_OUT_DIR, generateStaticDir } from "./index.mjs";

const USAGE = "usage: node adapters/static/build.mjs --dist <dir> --paths /a,/b [--out _marque]";

export function parseArgs(argv) {
  const args = { dist: null, paths: null, out: DEFAULT_OUT_DIR };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    const value = inline ?? argv[++i];
    if (flag === "--dist") args.dist = value;
    else if (flag === "--paths") args.paths = value;
    else if (flag === "--out") args.out = value;
    else if (flag === "--help" || flag === "-h") return { help: true };
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  if (!args.dist) throw new Error("--dist is required");
  if (args.paths == null) throw new Error("--paths is required (comma-separated exact paths)");
  args.paths = args.paths.split(",").map(p => p.trim()).filter(Boolean);
  return args;
}

export async function main(argv = process.argv.slice(2), log = console) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    log.error(`marque: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    log.log(USAGE);
    return 0;
  }
  let result;
  try {
    result = await generateStaticDir({ distDir: args.dist, outDir: args.out, paths: args.paths });
  } catch (error) {
    log.error(`marque: ${error.message}`);
    return 1;
  }
  for (const p of result.generated) log.log(`marque: generated ${p}`);
  for (const p of result.pruned) log.log(`marque: pruned    ${p}`);
  for (const e of result.errors) log.error(`marque: error     ${e.path}: ${e.reason}`);
  log.log(`marque: ${result.generated.length} generated, ${result.pruned.length} pruned, ${result.errors.length} errors`);
  return result.errors.length ? 1 : 0;
}

// True when this file is the script Node was started with. Both sides go through
// realpath, so a symlinked script (node_modules/.bin), a symlinked checkout, or
// macOS /tmp -> /private/tmp still runs main(); importing this module does not.
export function isMainModule(argv1 = process.argv[1], selfUrl = import.meta.url) {
  if (!argv1) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(argv1) === real(fileURLToPath(selfUrl));
}

if (isMainModule()) {
  process.exitCode = await main();
}
