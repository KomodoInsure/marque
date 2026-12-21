#!/usr/bin/env node
// Operator helper: build an opaque `browse` command pinned to one loopback
// origin, in a fresh random directory, so the subject sees neither this
// repository's path nor the study layout.
//
//   node make-wrapper.mjs --origin http://127.0.0.1:<port> [--dir <parent>] [--chrome <path>] [--node <path>]
//
// Prints the absolute path of the generated command (e.g. /tmp/b-x7Q2aa/browse).
// Layout written:
//   <dir>/browse          sh launcher: exec <node> <dir>/.lib/browse.mjs "$@"
//   <dir>/.lib/*.mjs      copies of the CLI modules
//   <dir>/.lib/config.json  {"origin": ...}: locks the origin; --origin is then rejected
// Remove with: rm -rf <dir>

import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeOrigin } from "./browse.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULES = ["browse.mjs", "chrome-cdp.mjs", "page-scripts.mjs"];

export function makeWrapper({ origin, parent = "/tmp", chrome, node = process.execPath } = {}) {
  const pinned = normalizeOrigin(origin);
  const dir = mkdtempSync(join(parent, "b-"));
  const lib = join(dir, ".lib");
  mkdirSync(lib);
  for (const m of MODULES) copyFileSync(join(HERE, m), join(lib, m));
  writeFileSync(join(lib, "config.json"), JSON.stringify(chrome ? { origin: pinned, chrome } : { origin: pinned }) + "\n");
  const q = s => `'${s.replace(/'/g, `'\\''`)}'`;
  const cmd = join(dir, "browse");
  writeFileSync(cmd, `#!/bin/sh\nexec ${q(node)} ${q(join(lib, "browse.mjs"))} "$@"\n`);
  chmodSync(cmd, 0o755);
  return { dir, command: cmd };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const args = process.argv.slice(2);
  const get = name => {
    const i = args.findIndex(a => a === name || a.startsWith(name + "="));
    if (i < 0) return undefined;
    return args[i].includes("=") ? args[i].slice(args[i].indexOf("=") + 1) : args[i + 1];
  };
  const origin = get("--origin");
  if (!origin) {
    console.error("usage: node make-wrapper.mjs --origin http://127.0.0.1:<port> [--dir <parent>] [--chrome <path>] [--node <path>]");
    process.exit(2);
  }
  const { command } = makeWrapper({ origin, parent: get("--dir") || "/tmp", chrome: get("--chrome"), node: get("--node") || process.execPath });
  console.log(command);
}
