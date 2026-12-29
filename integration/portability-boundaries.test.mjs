// Portability boundaries: serving, compact-page caching and analytics stay
// independent, and nothing Marque loads by default needs a third-party package.
//
// Package exports and adapter entrypoints are imported for real in a child process,
// with every module Node resolves recorded. A short source scan then covers code that
// importing alone does not run, such as lazy import() calls.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { TEST_ROOTS } from "../core/scripts/run-tests.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROOT_URL = pathToFileURL(ROOT).href;
const readText = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
const pkg = JSON.parse(readText("package.json"));

/** [specifier, repo path] for each package export, such as ["@komodoinsure/marque/core", "core/index.mjs"]. */
const EXPORTS = Object.entries(pkg.exports)
  .filter(([subpath]) => subpath !== "./package.json")
  .map(([subpath, target]) => [path.posix.join(pkg.name, subpath), target.replace(/^\.\//, "")]);

test("npm test covers core, cache, analytics, adapters and integration", () => {
  assert.deepEqual(TEST_ROOTS, ["core", "cache", "analytics", "adapters", "integration"]);
});

test("package.json and the lockfile declare no runtime dependency", () => {
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) assert.equal(pkg[field], undefined, field);
  assert.deepEqual(Object.keys(JSON.parse(readText("package-lock.json")).packages), [""]);
});

/** Whether package.json `files` packs `rel`: the last matching pattern wins, and "!" excludes. */
function isPacked(rel) {
  const matches = (pattern) => {
    const glob = pattern.replace(/^!/, "").replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*");
    return new RegExp(`^${glob}$`).test(rel);
  };
  return pkg.files.findLast(matches)?.startsWith("!") === false;
}

/** Exports a site's build runs, never its server. The only ones that may live under adapters/, each at exactly this file. */
const BUILD_ONLY_EXPORTS = Object.freeze({ "@komodoinsure/marque/vercel/overlay": "adapters/vercel/overlay.mjs" });

test("every package export is a packed runtime module", () => {
  assert.ok(EXPORTS.length > 0);
  for (const [name, file] of EXPORTS) {
    if (Object.hasOwn(BUILD_ONLY_EXPORTS, name)) assert.equal(file, BUILD_ONLY_EXPORTS[name], name);
    else assert.match(file, /^(?!(?:cli|adapters|examples|integration)\/)[\w/-]+\.mjs$/, name); // one dot, so never *.test.mjs
    assert.ok(lstatSync(path.join(ROOT, file)).isFile(), `${file} is a regular file`);
    assert.ok(isPacked(file), `package.json files packs ${file}`);
  }
  assert.ok(!isPacked("core/policy.test.mjs"), "tests are not packed");
  assert.ok(!isPacked("adapters/vercel/handler.mjs"), "the other adapter modules are not packed");
});

// ---------------------------------------------------------------------------
// What importing an entry point really loads

const AMBIENT = /^(MARQUE|REDIS|VALKEY|AWS|VERCEL|CLOUDFLARE)_|^NODE_(OPTIONS|TEST_CONTEXT)$/;
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !AMBIENT.test(name)));

// Module hooks run on their own thread and post each resolution back. A failed one has a null url:
// an optional package that is not installed was still wanted. "flush" is answered in order, after them.
const LOADER = `
  let port;
  export function initialize(data) {
    port = data;
    port.on("message", () => port.postMessage("flushed"));
  }
  export async function resolve(specifier, context, next) {
    const link = { parent: context.parentURL, specifier, url: null };
    try {
      const resolved = await next(specifier, context);
      link.url = resolved.url;
      return resolved;
    } finally {
      port.postMessage(link);
    }
  }`;

// Uses register(), because registerHooks() is missing from Node 22.0.0. Reports at exit, so work that
// an import leaves behind is caught too; the port is unreferenced by then and never delays that.
// The report goes to a file, because one write to a stdout pipe can stop at 8,192 bytes.
const PROBE = `
  import { writeFileSync } from "node:fs";
  import { register } from "node:module";
  import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
  const [, target, outPath] = process.argv, links = [];
  let fetches = 0, names = [];
  globalThis.fetch = () => { fetches++; throw new Error("fetch during import"); };
  const { port1, port2 } = new MessageChannel();
  register("data:text/javascript;base64,${Buffer.from(LOADER).toString("base64")}", { parentURL: import.meta.url, data: port2, transferList: [port2] });
  process.on("exit", () => {
    for (let late; (late = receiveMessageOnPort(port1)); ) links.push(late.message);
    writeFileSync(outPath, JSON.stringify({ exports: names, links, fetches }));
  });
  names = Object.keys(await import(target));
  await new Promise((resolve) => {
    port1.on("message", (message) => (message === "flushed" ? resolve() : links.push(message)));
    port1.postMessage("flush");
  });
  port1.unref();`;

/** Import `target` alone in a fresh process; return what it linked, as repo paths and node:* names. */
function linkedBy(target) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "marque-probe-"));
  let report;
  try {
    const outPath = path.join(dir, "probe.json");
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", PROBE, target, outPath], { cwd: ROOT, env: CLEAN_ENV, encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 0, `import "${target}" exited ${run.status ?? run.signal}\n${run.stderr}`);
    assert.equal(run.stdout, "", `import "${target}" wrote to stdout`);
    assert.equal(run.stderr, "", `import "${target}" wrote to stderr`);
    report = JSON.parse(readFileSync(outPath, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const { exports, links, fetches } = report;
  assert.ok(exports.length > 0, `${target} exports something`);
  assert.equal(fetches, 0, `import "${target}" called fetch`);

  const linked = new Set();
  for (const { parent, specifier, url } of links) {
    // The Lambda bundle's #marque/* aliases do not resolve in a checkout, where ../../ is used instead.
    if (url === null && specifier.startsWith("#marque/")) continue;
    const local = url?.startsWith(ROOT_URL) && !url.includes("/node_modules/");
    assert.ok(local || url?.startsWith("node:"), `${target} loads third-party ${specifier} from ${parent}`);
    linked.add(local ? decodeURIComponent(url.slice(ROOT_URL.length)) : url);
  }
  return [...linked];
}

/** The only modules each package export may link. A new export needs a rule here. */
const MAY_LINK = {
  "@komodoinsure/marque": /^core\/[\w-]+\.mjs$/,
  "@komodoinsure/marque/core": /^core\/[\w-]+\.mjs$/,
  "@komodoinsure/marque/cache": /^(core\/|cache\/(?!redis\.mjs$))/,
  "@komodoinsure/marque/cache/redis": /^(core|cache)\//,
  "@komodoinsure/marque/analytics": /^(core\/|analytics\/(?!(http|queue|redis|aws|postgres|ingress|posthog|posthog-dashboard)\.mjs$))/,
  "@komodoinsure/marque/analytics/http": /^(core\/|analytics\/(?!(queue|redis|aws|postgres|ingress|posthog|posthog-dashboard)\.mjs$))/,
  "@komodoinsure/marque/analytics/queue": /^(core\/|analytics\/(?!(redis|aws|postgres|ingress|posthog|posthog-dashboard)\.mjs$))/,
  "@komodoinsure/marque/analytics/redis": /^(core\/|analytics\/(?!(aws|postgres|ingress|posthog|posthog-dashboard)\.mjs$))/,
  "@komodoinsure/marque/analytics/aws": /^(node:|core\/|analytics\/(?!(redis|postgres|ingress|posthog|posthog-dashboard)\.mjs$))/,
  "@komodoinsure/marque/analytics/postgres": /^(core\/|analytics\/(?:schema|queue|postgres)\.mjs$)/,
  "@komodoinsure/marque/analytics/ingress": /^(core\/|analytics\/(?:schema|http|ingress)\.mjs$)/,
  "@komodoinsure/marque/analytics/posthog": /^(core\/|analytics\/(?:schema|http|posthog)\.mjs$)/,
  "@komodoinsure/marque/vercel/overlay": /^(?:node:|core\/[\w-]+\.mjs$|analytics\/schema\.mjs$|adapters\/vercel\/(?:overlay|prebuilt-bundle|prebuilt-runtime|rewrites|contracts)\.mjs$)/,
};

for (const [name, file] of EXPORTS) {
  test(`${name} loads alone and links only its own layer`, () => {
    assert.ok(MAY_LINK[name], `add a MAY_LINK rule for ${name}`);
    const linked = linkedBy(name);
    assert.ok(linked.includes(file), `${name} resolves to ${file}`);
    assert.deepEqual(linked.filter((target) => !MAY_LINK[name].test(target)), []);
  });
}

const ADAPTER_ENTRYPOINTS = [
  "adapters/static/index.mjs",
  "adapters/vercel/index.mjs",
  "adapters/vercel/cache.mjs",
  "adapters/vercel/middleware.mjs",
  "adapters/vercel/overlay.mjs",
  "adapters/vercel/prebuilt-bundle.mjs",
  "adapters/vercel/prebuilt-runtime.mjs",
  "adapters/cloudflare/index.mjs",
  "adapters/aws/handler.mjs",
];
if (existsSync(path.join(ROOT, "adapters/aws/consumer.mjs"))) ADAPTER_ENTRYPOINTS.push("adapters/aws/consumer.mjs");

/** The form reader, the Markdown converter, the Accept rules and the agent classifier. Every adapter gets them from core, so they must run wherever core does. */
const CORE_REPRESENTATION_MODULES = ["core/actions.mjs", "core/markdown.mjs", "core/negotiation.mjs", "core/agents.mjs"];
/** The measuring tool: packed with the CLI, but not a command that installing the package adds. */
const MEASURE_CLI = ["cli/measure.mjs"];

for (const file of ADAPTER_ENTRYPOINTS) {
  test(`${file} loads offline without a third-party package or another adapter`, () => {
    const linked = linkedBy(new URL(file, ROOT_URL).href);
    assert.ok(linked.includes(file));
    const own = file.slice(0, file.lastIndexOf("/") + 1);
    assert.deepEqual(linked.filter((target) => target.startsWith("adapters/") && !target.startsWith(own)), []);
  });
}

// ---------------------------------------------------------------------------
// What the source may import, including lazily

// Line-anchored like core/portability.test.mjs. Computed specifiers are not reported, nor
// are "<placeholder>" ones in printed usage text, which cannot name a package.
const STATIC_IMPORT = /^\s*(?:import\s*|(?:import|export)\b[^;'"()=]*?\bfrom\s*)["']([^"'<>]+)["']/gm;
const LAZY_IMPORT = /\bimport\s*\(\s*["'`]([^"'`$]+)["'`]/g;
const COMMENT_LINE = /^\s*(?:\/\/|\/?\*).*$/gm; // JSDoc types also use import("...")
const AWS_PATH = /^(adapters\/aws\/[\w-]+|analytics\/aws)\.mjs$/;
const AWS_SDK = /^@aws-sdk\/client-(sqs|sns|secrets-manager)$/;

/** Third-party specifiers `source` may not import when it lives at `file`. */
function forbiddenImports(file, source) {
  const ours = (spec) => /^(\.\.?\/|#marque\/)/.test(spec) || (spec.startsWith("node:") && isBuiltin(spec));
  const specifiers = (re, text) => [...text.matchAll(re)].map((match) => match[1]);
  return [
    ...specifiers(STATIC_IMPORT, source).filter((spec) => !ours(spec)),
    ...specifiers(LAZY_IMPORT, source.replace(COMMENT_LINE, "")).filter((spec) => !ours(spec) && !(AWS_PATH.test(file) && AWS_SDK.test(spec))),
  ];
}

test("runtime modules import no third-party package, except lazy AWS SDK clients on the AWS path", () => {
  const notRuntime = /(^core\/scripts|\/dist|\/node_modules)\/|\.test\.mjs$|-live\.mjs$|^cache\/(.*\/)?conformance\.mjs$/;
  const files = ["core", "cache", "analytics", "adapters", "cli"].filter((dir) => existsSync(path.join(ROOT, dir)))
    .flatMap((dir) => readdirSync(path.join(ROOT, dir), { recursive: true }).map((rel) => path.posix.join(dir, ...rel.split(path.sep))))
    .filter((file) => file.endsWith(".mjs") && !notRuntime.test(file));
  for (const file of ["core/index.mjs", "analytics/http.mjs", "cli/check.mjs", ...CORE_REPRESENTATION_MODULES, ...MEASURE_CLI, ...ADAPTER_ENTRYPOINTS]) assert.ok(files.includes(file), `${file} is scanned`);
  assert.deepEqual(files.flatMap((file) => forbiddenImports(file, readText(file)).map((spec) => `${file}: ${spec}`)), []);

  // The scan itself notices each kind of import.
  const sqs = "@aws-sdk/client-sqs";
  assert.deepEqual(forbiddenImports("analytics/aws.mjs", `import {\n  SQSClient,\n} from "${sqs}";`), [sqs], "static, even on the AWS path");
  assert.deepEqual(forbiddenImports("analytics/aws.mjs", `await import("${sqs}"); await import("redis");`), ["redis"]);
  assert.deepEqual(forbiddenImports("analytics/queue.mjs", `await import("${sqs}");`), [sqs]);
});

for (const file of CORE_REPRESENTATION_MODULES) {
  test(`${file} loads alone and links only core modules`, () => {
    const linked = linkedBy(new URL(file, ROOT_URL).href); // fails on a third-party module or a fetch
    assert.ok(linked.includes(file));
    assert.deepEqual(linked.filter((target) => !/^core\/[\w-]+\.mjs$/.test(target)), [], "no node:* module and no other layer");
    assert.ok(isPacked(file), `package.json files packs ${file}`);

    // Loading runs no function, so look for what a call could reach too.
    const code = readText(file).replace(COMMENT_LINE, "");
    assert.doesNotMatch(code, /\bfetch\s*\(|\bimport\s*\(|["']node:/, `${file} has no network call, lazy import or node:* module`);
  });
}

for (const file of MEASURE_CLI) {
  test(`${file} is packed, is not a bin command and imports no third-party package`, () => {
    assert.ok(isPacked(file), `package.json files packs ${file}`);
    assert.deepEqual(pkg.bin, { marque: "./cli/check.mjs" });
    assert.ok(!EXPORTS.some(([, target]) => target === file), "not a package export");
    assert.deepEqual(forbiddenImports(file, readText(file)), []);
  });
}
