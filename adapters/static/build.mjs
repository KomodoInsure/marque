#!/usr/bin/env node
// Marque static build step. Zero dependencies.
//
//   node adapters/static/build.mjs --dist dist --paths /pricing,/guides/migration
//
// Writes dist/_marque/<path>/index.html for each enrolled path and deletes every
// variant that is no longer enrolled, whose source is gone, or that failed to
// build. Exits 1 when any enrolled page could not be built (its old variant is
// already removed, so the server falls back to the original page).
//
// --markdown also writes dist/_marque/<path>/index.md for each page that converts,
// for the Node handlers. A page that does not convert keeps its compact HTML and
// does not change the exit code. --site-origin is the site's exact public origin,
// for the source and links in that Markdown. Without it, links stay as written.
//
// --actions adds the GET forms declared in a JSON file to the compact HTML and
// Markdown of their pages, and needs --site-origin. A page that cannot have its
// actions fails like any other. A file that cannot be used changes nothing in dist
// and exits 1. Exit code 2 is for the command line itself.
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DEFAULT_OUT_DIR, generateStaticDir, isSiteOrigin } from "./index.mjs";

const USAGE =
  "usage: node adapters/static/build.mjs --dist <dir> --paths /a,/b [--out _marque] [--markdown] [--site-origin https://example.com] [--actions <file>]\n" +
  "       --site-origin is for --markdown and --actions, and --actions needs it";

export function parseArgs(argv) {
  const args = { dist: null, paths: null, out: DEFAULT_OUT_DIR, markdown: false, siteOrigin: undefined, actionsFile: undefined };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--markdown") {
      args.markdown = true; // takes no value
      continue;
    }
    const arg = argv[i];
    const [flag, inline] = arg.split(/=(.*)/s, 2);
    const value = inline ?? argv[++i];
    if (flag === "--dist") args.dist = value;
    else if (flag === "--paths") args.paths = value;
    else if (flag === "--out") args.out = value;
    else if (flag === "--site-origin") {
      if (!isSiteOrigin(value)) throw new Error("--site-origin must be an exact http(s) origin without a path, query, fragment or credentials");
      args.siteOrigin = value;
    } else if (flag === "--actions") {
      // An unset variable in a build script is a mistake, not a way to turn actions off.
      if (!value || value.startsWith("--")) throw new Error("--actions needs a JSON file");
      args.actionsFile = value;
    } else if (flag === "--help" || flag === "-h") return { help: true };
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!args.dist) throw new Error("--dist is required");
  if (args.paths == null) throw new Error("--paths is required (comma-separated exact paths)");
  args.paths = args.paths.split(",").map(p => p.trim()).filter(Boolean);
  return args;
}

/** The JSON value in an --actions file. generateStaticDir checks what it says. Messages never quote the file. */
async function readActionsFile(file) {
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (error) {
    throw new Error(`cannot read the --actions file ${file} (${error?.code ?? "unknown error"})`);
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`the --actions file ${file} is not valid UTF-8`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    const where = /line \d+ column \d+/.exec(error?.message)?.[0];
    throw new Error(`the --actions file ${file} is not valid JSON${where ? ` (${where})` : ""}`);
  }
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
    const actions = args.actionsFile === undefined ? undefined : await readActionsFile(args.actionsFile);
    result = await generateStaticDir({
      distDir: args.dist, outDir: args.out, paths: args.paths, markdown: args.markdown, siteOrigin: args.siteOrigin, actions,
    });
  } catch (error) {
    log.error(`marque: ${error.message}`);
    return 1;
  }
  for (const p of result.generated) log.log(`marque: generated ${p}`);
  for (const p of Object.keys(result.markdownFiles)) log.log(`marque: markdown  ${p}`);
  for (const s of result.markdownSkipped) log.error(`marque: no markdown ${s.path}: ${s.reason}`);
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
