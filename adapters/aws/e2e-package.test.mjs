// Marque AWS: package, template and fresh-extraction end-to-end suite.
//
// Every run builds into its OWN temp directory (never the shared adapters/aws/dist/), so a
// fresh `npm test` with no dist/, or concurrent runs, never read stale or partial files.
//
// 1. builds the package (scripts/build.mjs; no AWS credentials, no SAM CLI),
// 2. checks the generated CloudFront code (size, template parity, compiles),
// 3. checks the rendered template (text level; zero dependencies) and a custom-path build,
// 4. extracts both Lambda zips into fresh temp dirs OUTSIDE the checkout and proves every
//    module they load resolves inside those dirs,
// 5. drives viewer -> generated cloudfront-js-2.0 -> CloudFront simulator configured from
//    the template's own behavior policies -> OAC (AWS_IAM) -> EXTRACTED Lambda -> Kestrel.
//
// integration/aws-queue.test.mjs runs both extracted Lambdas with a queue between them.
//
// Local mocked requests only: no network, no AWS.

import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ACTIONS_FILE_NAME,
  BEHAVIOR_BEGIN_MARKER,
  CONSUMER_CHECKOUT_FALLBACKS,
  CONSUMER_PACKAGE_JSON,
  CONSUMER_RUNTIME_PACKAGES,
  CONSUMER_ZIP_NAME,
  FUNCTION_CODE_PLACEHOLDER,
  LAMBDA_PACKAGE_JSON,
  MARKDOWN_BY_ACCEPT_PLACEHOLDER,
  OBSERVE_AGENTS_PLACEHOLDER,
  PUBLIC_PATHS_PLACEHOLDER,
  PUBLIC_PATH_PLACEHOLDER,
  PRELOAD_FILE_NAME,
  READER_RUNTIME_PACKAGES,
  SITE_ACTIONS_PLACEHOLDER,
  analyticsRuntimeClosure,
  buildAwsPackage,
  cacheRuntimeClosure,
  coreRuntimeClosure,
  extractFunctionCode,
  renderTemplate,
  templatePathPatterns,
  templatePinnedParameter,
  templatePublicPathsParameter,
  verifySelfContained,
} from "./scripts/build.mjs";
import { SNAPSHOT_SCHEMA, generateAwsPreload } from "./scripts/preload.mjs";
import { MAX_PRELOAD_FILE_BYTES, canonicalJson, hashPreloadArtifact, hashPreloadPayload } from "./handler.mjs";
import {
  MAX_CLOUDFRONT_FUNCTION_BYTES,
  compileCloudFrontViewerRequest,
  generateCloudFrontViewerRequestCode,
} from "./cloudfront-viewer-request.mjs";
import {
  ALL_METHODS,
  DEFAULT_LAMBDA_ORIGIN_ID,
  DEFAULT_SITE_ORIGIN_ID,
  ENROLLED_DEFAULT_BEHAVIOR_POLICY,
  MANAGED_ALL_VIEWER_EXCEPT_HOST_ID,
  MANAGED_ALL_VIEWER_ID,
  MANAGED_CACHING_DISABLED_ID,
  NON_READER_USER_AGENTS,
  PARTITIONED_CACHE_BEHAVIOR_POLICY,
  READER_USER_AGENTS,
  VARIANT_HEADER,
  behaviorPolicyFromCloudFrontIds,
  createCloudFrontCacheSimulator,
  createViewerRequestEvent,
  normalizeBehaviorPolicy,
} from "./cloudfront.fixtures.mjs";
import {
  EXPECTED_STRIPPED_ON_REWRITE,
  assertCleanOriginFetch,
  assertValidLambdaUrlV2Response,
  createOacSignedEvent,
  createOriginHandlerFetch,
  hasAmzHeader,
} from "./lambda-url-v2.fixtures.mjs";
import { ENROLLED_PATHS, ORIGIN_URL, fetchOrigin } from "../../integration/site/origin.mjs";
import * as repoCore from "../../core/index.mjs";
import { extractActions, parseMarkdownActions } from "../../core/actions.mjs";
import { parseEventLine, validateAnalyticsEvent } from "../../analytics/index.mjs";

const ADAPTER_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const SITE_DOMAIN = new URL(ORIGIN_URL).host; // SiteOriginDomain in this model
const EXCLUDED_PATHS = ["/pricing-estimator", "/app", "/account", "/old-pricing"];
const READER_UA = READER_USER_AGENTS["Claude-User"];
const BROWSER_UA = NON_READER_USER_AGENTS.Chrome;
const SPDX = "AGPL-3.0-only";
const EXPECTED_BUNDLE = [
  "LICENSE", "analytics/aws.mjs", "analytics/index.mjs", "analytics/queue.mjs", "analytics/schema.mjs", "analytics/sinks.mjs",
  "cache/front.mjs", "cache/index.mjs", "cache/memory.mjs", "cache/policy.mjs",
  "core/actions.mjs", "core/agents.mjs", "core/html.mjs", "core/index.mjs", "core/markdown.mjs", "core/negotiation.mjs", "core/optimize.mjs", "core/policy.mjs", "core/reader.mjs", "core/responsive.mjs",
  "handler.mjs", "package.json",
];
/** The consumer never sees HTML, so it has no page optimizer. */
const EXPECTED_CONSUMER_BUNDLE = [
  "LICENSE", "analytics/aws.mjs", "analytics/http.mjs", "analytics/index.mjs", "analytics/posthog.mjs", "analytics/queue.mjs", "analytics/schema.mjs",
  "analytics/sinks.mjs", "consumer.mjs", "core/agents.mjs", "core/negotiation.mjs", "core/policy.mjs", "core/reader.mjs", "package.json",
];
/** Independent literal regression list (not read from core). */
const FRAMEWORK_HEADERS = Object.freeze([
  "rsc", "next-router-state-tree", "next-router-prefetch", "next-router-segment-prefetch",
  "next-action", "x-nextjs-data", "x-middleware-subrequest",
]);
const VALID_QUOTED_NO_TRANSFORM = 'ext="a, no-transform"';
const MALFORMED_CACHE_CONTROL = Object.freeze([
  'ext="unclosed, no-transform', // odd quote count
  'ext="unclosed, no-transform, other="unclosed', // even count, still malformed
  'max-age=0, "no-transform"', // quoted directive name
  'ext=a"b, no-transform, c"d', // quotes inside tokens
]);

/** A temp base OUTSIDE the checkout (os.tmpdir(), or /tmp if TMPDIR points into the repo). */
function safeTmpBase() {
  const t = realpathSync(os.tmpdir());
  const rel = path.relative(REPO_ROOT, t);
  const inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  return inside ? realpathSync("/tmp") : t;
}
const TMP = safeTmpBase();

let buildRoot; // per-run isolated build dir
let OUT; // buildRoot/dist
let build;
let extractDir;
let extracted; // module namespace of the EXTRACTED handler.mjs
let consumerExtractDir;
let templateText;
let REPO_LICENSE_BYTES;
const p = (...parts) => path.join(OUT, ...parts);

const tempDirs = [];
function removeTempDirs() {
  for (const d of tempDirs) {
    if (/marque-aws-(e2e-build|extract)-/.test(d)) rmSync(d, { recursive: true, force: true });
  }
}

/** Unzip into a fresh temp dir outside the checkout. */
function extractZip(zipPath) {
  const dir = realpathSync(mkdtempSync(path.join(TMP, "marque-aws-extract-")));
  tempDirs.push(dir);
  const unzip = spawnSync("/usr/bin/unzip", ["-q", zipPath, "-d", dir], { encoding: "utf8" });
  assert.equal(unzip.status, 0, `unzip failed: ${unzip.stderr}`);
  return dir;
}

async function setUp() {
  REPO_LICENSE_BYTES = readFileSync(path.join(REPO_ROOT, "LICENSE"));
  buildRoot = mkdtempSync(path.join(TMP, "marque-aws-e2e-build-"));
  tempDirs.push(buildRoot);
  OUT = path.join(buildRoot, "dist");
  build = await buildAwsPackage({ quiet: true, outDir: OUT });
  templateText = readFileSync(p("template.yaml"), "utf8");
  extractDir = extractZip(p("marque-lambda.zip"));
  consumerExtractDir = extractZip(p(CONSUMER_ZIP_NAME));
  extracted = await import(pathToFileURL(path.join(extractDir, "handler.mjs")).href);
}

// Awaited here, not in a before() hook: Node 22.0.0 starts the suites before an async root hook settles.
try {
  await setUp();
} catch (error) {
  removeTempDirs();
  throw error;
}
after(removeTempDirs);

// ---------------------------------------------------------------------------
// Template helpers (indentation-based; enough for the template we ship)
// ---------------------------------------------------------------------------

const indentOf = (line) => line.match(/^ */)[0].length;
const stripComments = (text) => text.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

/** Lines nested under the first `key:` line matching `keyRe` (exclusive). */
function block(text, keyRe) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => keyRe.test(l));
  assert.notEqual(start, -1, `template key not found: ${keyRe}`);
  const base = indentOf(lines[start]);
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") { out.push(lines[i]); continue; }
    if (indentOf(lines[i]) <= base) break;
    out.push(lines[i]);
  }
  return out.join("\n");
}

const resourceIds = () => [...block(templateText, /^Resources:\s*$/).matchAll(/^  (\w+):\s*$/gm)].map((m) => m[1]);
/** A resource's own scalar attribute, such as Type or Condition: never one nested in its properties. */
const resourceKey = (id, key) => new RegExp(`^    ${key}: (\\S+)$`, "m").exec(resource(id))?.[1];
const resource = (id, text = templateText) => block(text, new RegExp(`^  ${id}:\\s*$`));
const parameter = (id, text = templateText) => block(block(text, /^Parameters:\s*$/) + "\n", new RegExp(`^  ${id}:\\s*$`));

function listValues(text, keyRe) {
  return block(text, keyRe).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim());
}

const scalar = (text, key) => {
  const m = text.match(new RegExp(`^\\s*${key}:\\s*('(?:[^'\\n]|'')*'|[^#\\n]+?)\\s*(#.*)?$`, "m"));
  return m ? m[1] : undefined;
};

function cacheBehaviorItems(text = templateText) {
  const cb = stripComments(block(resource("Distribution", text), /^\s*CacheBehaviors:\s*$/));
  return cb.split(/\n(?=\s*- PathPattern:)/).filter((s) => /PathPattern:/.test(s));
}

/** Parse one rendered behavior into the policy inputs the simulator understands. */
function behaviorIds(item) {
  const methods = scalar(item, "AllowedMethods").replace(/^\[|\]$/g, "").split(",").map((m) => m.trim());
  return { allowedMethods: methods, cachePolicyId: scalar(item, "CachePolicyId"), originRequestPolicyId: scalar(item, "OriginRequestPolicyId") };
}

/** The enrolled behaviors' policy, read from the rendered template (all must agree). */
function enrolledPolicyFromTemplate() {
  const ids = cacheBehaviorItems().map(behaviorIds);
  for (const i of ids) assert.deepEqual(i, ids[0], "every enrolled behavior uses the same policies");
  return behaviorPolicyFromCloudFrontIds(ids[0]);
}

/** DefaultCacheBehavior policy for the SiteHostHeader default. */
function defaultBehaviorPolicyFromTemplate(siteHostHeader = scalar(parameter("SiteHostHeader"), "Default")) {
  const def = block(resource("Distribution"), /^\s*DefaultCacheBehavior:\s*$/);
  const methods = scalar(def, "AllowedMethods").replace(/^\[|\]$/g, "").split(",").map((m) => m.trim());
  const ids = [...def.matchAll(/^\s*- ([0-9a-f-]{36})\s*#/gm)].map((m) => m[1]);
  assert.deepEqual(ids, [MANAGED_ALL_VIEWER_ID, MANAGED_ALL_VIEWER_EXCEPT_HOST_ID], "!If [ForwardViewerHost, AllViewer, AllViewerExceptHostHeader]");
  return behaviorPolicyFromCloudFrontIds({
    allowedMethods: methods,
    cachePolicyId: scalar(def, "CachePolicyId"),
    originRequestPolicyId: siteHostHeader === "viewer" ? ids[0] : ids[1],
  });
}

function listFilesRecursive(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFilesRecursive(f, base));
    else out.push(path.relative(base, f).split(path.sep).join("/"));
  }
  return out.sort();
}

/** Why CloudFormation would reject `value` for parameter `key` in `text`, or null. */
function parameterProblem(text, key, value) {
  const declared = [...block(text, /^Parameters:\s*$/).matchAll(/^  (\w+):\s*$/gm)].map((m) => m[1]);
  if (!declared.includes(key)) return `${key}: not declared`;
  const b = parameter(key, text);
  const unq = (v) => v.trim().replace(/^'(.*)'$/, "$1").replace(/''/g, "'");
  const inline = scalar(b, "AllowedValues");
  const allowed = inline !== undefined && inline.startsWith("[")
    ? inline.slice(1, -1).split(",").map(unq)
    : /^\s*AllowedValues:\s*$/m.test(b) ? listValues(b, /^\s*AllowedValues:\s*$/).map(unq) : null;
  if (allowed && !allowed.includes(value)) return `${key}=${JSON.stringify(value)} not in AllowedValues ${JSON.stringify(allowed)}`;
  const pattern = scalar(b, "AllowedPattern");
  if (pattern !== undefined && !new RegExp(`^(?:${unq(pattern)})$`).test(value)) return `${key}=${JSON.stringify(value)} fails AllowedPattern`;
  if (scalar(b, "Type") === "Number") {
    const n = Number(value);
    if (!Number.isFinite(n) || value.trim() === "") return `${key}: not a number`;
    const min = scalar(b, "MinValue");
    const max = scalar(b, "MaxValue");
    if (min !== undefined && n < Number(min)) return `${key}: below MinValue`;
    if (max !== undefined && n > Number(max)) return `${key}: above MaxValue`;
  }
  return null;
}

/**
 * Dependency-free structural YAML checks (indentation, no tabs, literal block), plus a full
 * parse with the system Ruby YAML library when one is available (skipped otherwise).
 */
function assertYamlStructure(text, paths, code) {
  assert.doesNotMatch(text, /\t/, "no tabs");
  for (const line of text.split("\n")) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    assert.equal(indentOf(line) % 2, 0, `odd indentation: ${line}`);
  }
  const ruby = ["/usr/bin/ruby", "/opt/homebrew/bin/ruby"].find((r) => existsSync(r));
  if (!ruby) return;
  const script = 'require "yaml"; require "json"; d = YAML.load(STDIN.read); ' +
    'c = d["Resources"]["Distribution"]["Properties"]["DistributionConfig"]; ' +
    'print JSON.generate({ paths: c["CacheBehaviors"].map { |b| b["PathPattern"] }, ' +
    'allowed: d["Parameters"]["PublicPaths"]["AllowedValues"], code: d["Resources"]["ViewerRequestFunction"]["Properties"]["FunctionCode"] })';
  const run = spawnSync(ruby, ["-e", script], { input: text, encoding: "utf8" });
  assert.equal(run.status, 0, `YAML parse failed: ${run.stderr}`);
  const parsed = JSON.parse(run.stdout);
  assert.deepEqual(parsed.paths, paths);
  assert.deepEqual(parsed.allowed, [JSON.stringify(paths)]);
  assert.equal(parsed.code, code);
}

// ---------------------------------------------------------------------------
// 1. Build and artifacts
// ---------------------------------------------------------------------------

describe("1. isolated local build and artifacts", () => {
  test("the build runs in a per-run temp dir outside the checkout, never in shared dist/", () => {
    assert.ok(OUT.startsWith(TMP + path.sep), OUT);
    const rel = path.relative(REPO_ROOT, realpathSync(OUT));
    assert.ok(rel.startsWith("..") || path.isAbsolute(rel), `${OUT} must not be inside ${REPO_ROOT}`);
    assert.equal(build.outDir, OUT);
  });

  test("buildAwsPackage writes every artifact", () => {
    for (const f of ["cloudfront-viewer-request.js", "marque-lambda.zip", "lambda/handler.mjs", "lambda/LICENSE", "template.yaml",
      "marque-analytics-consumer.zip", "consumer/consumer.mjs", "consumer/LICENSE"]) {
      assert.ok(existsSync(p(f)) && statSync(p(f)).size > 0, `missing ${f}`);
    }
    assert.deepEqual(build.stagedFiles, EXPECTED_BUNDLE);
    assert.deepEqual(listFilesRecursive(p("lambda")), EXPECTED_BUNDLE);
    assert.equal(build.zip.bytes, statSync(p("marque-lambda.zip")).size);
    // The only escapes allowed are handler.mjs's documented checkout fallbacks, unreachable
    // because the bundle's imports map resolves (proven at runtime in section 4).
    assert.deepEqual(build.unreachableFallbacks, [
      'handler.mjs: import("../../core/index.mjs")', 'handler.mjs: import("../../core/policy.mjs")',
      'handler.mjs: import("../../analytics/index.mjs")', 'handler.mjs: import("../../cache/index.mjs")',
      'handler.mjs: import("../../analytics/queue.mjs")', 'handler.mjs: import("../../analytics/aws.mjs")',
    ]);
    // Left to the Lambda runtime, and only through a dynamic import().
    assert.deepEqual(build.runtimeImports, [
      'analytics/aws.mjs: import("@aws-sdk/client-sqs")', 'analytics/aws.mjs: import("@aws-sdk/client-sns")',
    ]);
  });

  test("the consumer bundle holds exactly its own modules, unmodified, with the LICENSE at its zip root", () => {
    assert.equal(CONSUMER_ZIP_NAME, "marque-analytics-consumer.zip");
    assert.deepEqual(build.consumer.stagedFiles, EXPECTED_CONSUMER_BUNDLE);
    assert.deepEqual(listFilesRecursive(p("consumer")), EXPECTED_CONSUMER_BUNDLE);
    for (const absent of ["handler.mjs", "core/html.mjs", "core/optimize.mjs", "analytics/redis.mjs", "analytics/posthog-dashboard.mjs"]) assert.ok(!EXPECTED_CONSUMER_BUNDLE.includes(absent));
    for (const absent of ["consumer.mjs", "analytics/http.mjs", "analytics/posthog.mjs", "analytics/redis.mjs", "cache/redis.mjs", "cache/conformance.mjs"]) assert.ok(!EXPECTED_BUNDLE.includes(absent), `${absent} in the reader`);
    assert.ok(!EXPECTED_CONSUMER_BUNDLE.some((f) => f.startsWith("cache/")), "the consumer has no page cache");
    assert.equal(CONSUMER_PACKAGE_JSON.imports["#marque/cache"], undefined);
    assert.deepEqual(readFileSync(p("consumer", "consumer.mjs")), readFileSync(path.join(ADAPTER_DIR, "consumer.mjs")));
    for (const f of EXPECTED_CONSUMER_BUNDLE.filter((x) => /^(core|analytics)\//.test(x))) {
      assert.deepEqual(readFileSync(p("consumer", f)), readFileSync(path.join(REPO_ROOT, f)), f);
    }
    assert.deepEqual(JSON.parse(readFileSync(p("consumer", "package.json"), "utf8")), CONSUMER_PACKAGE_JSON);
    assert.equal(CONSUMER_PACKAGE_JSON.license, SPDX);
    assert.equal(build.consumer.zip.bytes, statSync(p(CONSUMER_ZIP_NAME)).size);
    const list = spawnSync("/usr/bin/unzip", ["-Z1", p(CONSUMER_ZIP_NAME)], { encoding: "utf8" });
    assert.deepEqual(list.stdout.split("\n").filter((e) => e && !e.endsWith("/")).sort(), EXPECTED_CONSUMER_BUNDLE);
    const license = spawnSync("/usr/bin/unzip", ["-p", p(CONSUMER_ZIP_NAME), "LICENSE"], { encoding: "buffer", maxBuffer: 1 << 24 });
    assert.equal(Buffer.compare(license.stdout, REPO_LICENSE_BYTES), 0, "zipped LICENSE equals repo root LICENSE");
    assert.deepEqual(build.consumer.unreachableFallbacks, CONSUMER_CHECKOUT_FALLBACKS.map((spec) => `consumer.mjs: import("${spec}")`));
    assert.deepEqual(build.consumer.runtimeImports.map((i) => /import\("(.+)"\)/.exec(i)[1]).sort(), [...CONSUMER_RUNTIME_PACKAGES].sort());
  });

  test("verifySelfContained refuses whatever a bundle could not resolve inside itself", () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-verify-"));
    try {
      const verify = (source, options) => {
        writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
        writeFileSync(path.join(dir, "handler.mjs"), source);
        return verifySelfContained(dir, options);
      };
      assert.deepEqual(verify('await import("@aws-sdk/client-sqs");').runtimeImports, ['handler.mjs: import("@aws-sdk/client-sqs")']);
      for (const [source, message] of [
        ['import { SQSClient } from "@aws-sdk/client-sqs";', /bare static import @aws-sdk\/client-sqs/],
        ['export * from "@aws-sdk/client-sns";', /bare static import @aws-sdk\/client-sns/],
        ['await import("@aws-sdk/client-s3");', /bare dynamic import @aws-sdk\/client-s3/],
        // Only the consumer may read a secret.
        ['await import("@aws-sdk/client-secrets-manager");', /bare dynamic import/],
        ["const x = '@aws-sdk/client-sqs'; await import(x);", /without a literal specifier/],
        ["await import(`@aws-sdk/client-sqs`);", /without a literal specifier/],
        ['await import("../../analytics/redis.mjs");', /escapes the bundle/],
        ['import "../../analytics/queue.mjs";', /static import .* escapes the bundle/],
        ['await import("../../analytics/queue.mjs");', /fallback is reachable/],
      ]) assert.throws(() => verify(source), message, source);
      assert.doesNotThrow(() => verify('await import("@aws-sdk/client-secrets-manager");', { runtimePackages: CONSUMER_RUNTIME_PACKAGES }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("staged files are byte-identical copies of handler.mjs and the core, analytics and cache runtime modules", () => {
    assert.deepEqual(readFileSync(p("lambda", "handler.mjs")), readFileSync(path.join(ADAPTER_DIR, "handler.mjs")));
    for (const f of EXPECTED_BUNDLE.filter((x) => /^(core|analytics|cache)\//.test(x))) {
      assert.deepEqual(readFileSync(p("lambda", f)), readFileSync(path.join(REPO_ROOT, f)), f);
    }
  });

  test("analyticsRuntimeClosure follows ./ siblings and ../core/ files, and refuses everything else", () => {
    const { files, coreFiles } = analyticsRuntimeClosure(undefined, { entries: ["index.mjs", "queue.mjs", "aws.mjs"], runtimePackages: READER_RUNTIME_PACKAGES });
    assert.deepEqual(files.map((f) => `analytics/${f}`), EXPECTED_BUNDLE.filter((f) => f.startsWith("analytics/")));
    assert.deepEqual(coreFiles, ["agents.mjs", "policy.mjs", "reader.mjs"]);
    assert.deepEqual(analyticsRuntimeClosure().files, ["index.mjs", "schema.mjs", "sinks.mjs"], "nothing durable is reachable from index.mjs");
    assert.throws(() => analyticsRuntimeClosure(undefined, { entries: ["aws.mjs"] }), /imports @aws-sdk\//, "the SDK is allowed only where it is named");
    assert.deepEqual(coreRuntimeClosure(undefined, coreFiles).map((f) => `core/${f}`), EXPECTED_BUNDLE.filter((f) => f.startsWith("core/")));
    assert.throws(() => coreRuntimeClosure(undefined, ["nope.mjs"]), /core file missing/);

    const dir = mkdtempSync(path.join(TMP, "marque-aws-closure-"));
    try {
      const closure = (index) => { writeFileSync(path.join(dir, "index.mjs"), index); return analyticsRuntimeClosure(dir); };
      writeFileSync(path.join(dir, "a.mjs"), 'import "./index.mjs";\nexport { x } from "../core/html.mjs";\n'); // cycle
      assert.deepEqual(closure('import {\n  x,\n} from "./a.mjs";\n'), { files: ["a.mjs", "index.mjs"], coreFiles: ["html.mjs"] });
      for (const spec of ["node:fs", "fs", "lodash", "#marque/core", "./a.test.mjs", "../core/html.test.mjs", "./sub/a.mjs",
        "../core/scripts/run-tests.mjs", "../cli/report.mjs", "../../core/index.mjs", "../core/../cli/x.mjs", "/etc/x.mjs", "https://x.example/x.mjs"]) {
        assert.throws(() => closure(`import x from "${spec}";`), /only \.\/ siblings/, spec);
        assert.throws(() => closure(`await import("${spec}");`), /only \.\/ siblings/, `dynamic ${spec}`);
      }
      assert.throws(() => closure('import "./missing.mjs";'), /analytics file missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cacheRuntimeClosure: the four files of the in-memory cache, never a shared store's or a test's", () => {
    const { files, coreFiles } = cacheRuntimeClosure();
    assert.deepEqual(files, ["front.mjs", "index.mjs", "memory.mjs", "policy.mjs"]);
    assert.deepEqual(files.map((f) => `cache/${f}`), EXPECTED_BUNDLE.filter((f) => f.startsWith("cache/")));
    assert.deepEqual(coreFiles, ["negotiation.mjs", "policy.mjs"]);
    const dir = mkdtempSync(path.join(TMP, "marque-aws-closure-"));
    try {
      const closure = (index) => { writeFileSync(path.join(dir, "index.mjs"), index); return cacheRuntimeClosure(dir); };
      for (const name of ["redis.mjs", "redis-live.mjs", "conformance.mjs"]) {
        writeFileSync(path.join(dir, name), "");
        assert.throws(() => closure(`export * from "./${name}";`), new RegExp(`not for a Lambda: ${name.replace(".", "\\.")}`));
      }
      for (const spec of ["node:fs", "redis", "./cache.test.mjs", "../analytics/index.mjs", "../../core/index.mjs"]) {
        assert.throws(() => closure(`import x from "${spec}";`), /cache\/index\.mjs imports .*: only \.\/ siblings/, spec);
      }
      assert.throws(() => closure('import "./missing.mjs";'), /cache file missing/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("both zips are reproducible (fixed mtimes, -X)", async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-rebuild-"));
    try {
      const again = await buildAwsPackage({ quiet: true, outDir: path.join(dir, "dist") });
      assert.equal(again.zip.sha256, build.zip.sha256);
      assert.equal(again.consumer.zip.sha256, build.consumer.zip.sha256);
      assert.match(build.consumer.zip.sha256, /^[0-9a-f]{64}$/);
      assert.equal(again.cloudFrontFunction.sha256, build.cloudFrontFunction.sha256);
      assert.equal(readFileSync(again.template.path, "utf8"), templateText);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`${SPDX}: adapter package.json, bundle package.json and LICENSE at the zip root (byte-for-byte)`, () => {
    assert.equal(JSON.parse(readFileSync(path.join(ADAPTER_DIR, "package.json"), "utf8")).license, SPDX);
    assert.equal(JSON.parse(readFileSync(p("lambda", "package.json"), "utf8")).license, SPDX);
    assert.equal(LAMBDA_PACKAGE_JSON.license, SPDX);
    assert.equal(build.license.spdx, SPDX);
    assert.equal(Buffer.compare(readFileSync(p("lambda", "LICENSE")), REPO_LICENSE_BYTES), 0);
    const list = spawnSync("/usr/bin/unzip", ["-Z1", p("marque-lambda.zip")], { encoding: "utf8" });
    assert.equal(list.status, 0, list.stderr);
    const entries = list.stdout.split("\n").filter(Boolean).sort();
    assert.deepEqual(entries.filter((e) => !e.endsWith("/")), EXPECTED_BUNDLE);
    assert.ok(entries.includes("LICENSE"), "LICENSE at the zip root, not in a subfolder");
    const fromZip = spawnSync("/usr/bin/unzip", ["-p", p("marque-lambda.zip"), "LICENSE"], { encoding: "buffer", maxBuffer: 1 << 24 });
    assert.equal(fromZip.status, 0);
    assert.equal(Buffer.compare(fromZip.stdout, REPO_LICENSE_BYTES), 0, "zipped LICENSE equals repo root LICENSE");
  });

  test("a missing root LICENSE fails the build loudly and leaves the output dir untouched", async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-nolicense-"));
    const outDir = path.join(dir, "dist");
    mkdirSync(outDir);
    writeFileSync(path.join(outDir, "sentinel"), "keep");
    try {
      await assert.rejects(
        buildAwsPackage({ quiet: true, outDir, licensePath: path.join(dir, "no-such-LICENSE") }),
        /LICENSE not found.*AGPL-3\.0-only/);
      assert.equal(readFileSync(path.join(outDir, "sentinel"), "utf8"), "keep");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a 255-character public path (CloudFront PathPattern max) builds", async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-longpath-"));
    const long = "/" + "a".repeat(254);
    try {
      const r = await buildAwsPackage({ quiet: true, outDir: path.join(dir, "dist"), publicPaths: [long] });
      assert.equal(long.length, 255);
      assert.deepEqual(templatePathPatterns(readFileSync(r.template.path, "utf8")), [long]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wildcard or invalid public paths are refused before the output dir is touched", async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-badpath-"));
    const outDir = path.join(dir, "dist");
    mkdirSync(outDir);
    writeFileSync(path.join(outDir, "sentinel"), "keep");
    try {
      await assert.rejects(buildAwsPackage({ quiet: true, outDir, publicPaths: ["/docs/*"] }), /wildcard/);
      await assert.rejects(buildAwsPackage({ quiet: true, outDir, publicPaths: ["/pricing?x"] }));
      await assert.rejects(buildAwsPackage({ quiet: true, outDir, publicPaths: ["/pricing\\x"] }), /backslash/);
      await assert.rejects(buildAwsPackage({ quiet: true, outDir, publicPaths: ["/" + "a".repeat(255)] }), /256 characters.*max 255/);
      for (const bad of [["/a//b"], ["/a#b"], ["/a%2e"], ["/a b"], ["/a\u0001"], ["/a/../b"], ["/a", "/a"], ["pricing"]]) {
        await assert.rejects(buildAwsPackage({ quiet: true, outDir, publicPaths: bad }), TypeError, JSON.stringify(bad));
      }
      assert.equal(readFileSync(path.join(outDir, "sentinel"), "utf8"), "keep");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. CloudFront code
// ---------------------------------------------------------------------------

describe("2. CloudFront Function code: byte limit and template parity", () => {
  test(`cloudfront-viewer-request.js is <= ${MAX_CLOUDFRONT_FUNCTION_BYTES} bytes and compiles as cloudfront-js-2.0`, () => {
    const code = readFileSync(p("cloudfront-viewer-request.js"), "utf8");
    const bytes = Buffer.byteLength(code, "utf8");
    assert.ok(bytes <= MAX_CLOUDFRONT_FUNCTION_BYTES, `${bytes} bytes`);
    assert.equal(bytes, build.cloudFrontFunction.bytes);
    assert.equal(typeof compileCloudFrontViewerRequest(code), "function");
    assert.equal(code, generateCloudFrontViewerRequestCode({ publicPaths: ENROLLED_PATHS, lambdaOriginId: DEFAULT_LAMBDA_ORIGIN_ID }));
  });

  test("FunctionCode in the rendered template equals the generated file byte-for-byte", () => {
    assert.equal(Buffer.compare(Buffer.from(extractFunctionCode(templateText)), readFileSync(p("cloudfront-viewer-request.js"))), 0);
  });

  test("the source template keeps clean placeholders; the rendered one has none", () => {
    const source = readFileSync(path.join(ADAPTER_DIR, "template.yaml"), "utf8");
    for (const ph of [FUNCTION_CODE_PLACEHOLDER, PUBLIC_PATHS_PLACEHOLDER, PUBLIC_PATH_PLACEHOLDER, BEHAVIOR_BEGIN_MARKER,
      MARKDOWN_BY_ACCEPT_PLACEHOLDER, OBSERVE_AGENTS_PLACEHOLDER, SITE_ACTIONS_PLACEHOLDER]) {
      assert.ok(source.includes(ph), `source keeps ${ph}`);
      assert.ok(!templateText.includes(ph), `rendered has no ${ph}`);
    }
    assert.doesNotMatch(templateText, /__MARQUE_[A-Z_]+__/);
  });
});

// ---------------------------------------------------------------------------
// 2b. Opt-in builds: --markdown-by-accept and --observe-agents
// ---------------------------------------------------------------------------

const PINNED_FLAGS = [
  ["MarkdownByAccept", "MARQUE_MARKDOWN_BY_ACCEPT", "markdownByAccept"],
  ["ObserveAgents", "MARQUE_OBSERVE_AGENTS", "observeAgents"],
];

async function inTempDir(run) {
  const dir = mkdtempSync(path.join(TMP, "marque-aws-optin-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("2b. opt-in builds", () => {
  test("the default build pins both off, and its function has no opt-in code", () => {
    assert.deepEqual([build.markdownByAccept, build.observeAgents], [false, false]);
    const fn = resource("ReaderFunction");
    for (const [name, env, option] of PINNED_FLAGS) {
      assert.deepEqual(templatePinnedParameter(templateText, name), { default: "false", allowedValues: ["false"] }, name);
      assert.equal(scalar(parameter(name), "Default"), "'false'", `${name} stays a quoted YAML string`);
      assert.match(fn, new RegExp(`^          ${env}: !Ref ${name}$`, "m"));
      assert.notEqual(parameterProblem(templateText, name, "true"), null, `${name} cannot be turned on without a build`);
      assert.equal(extracted.configFromEnv({ [env]: "false" })[option], false);
    }
    assert.doesNotMatch(readFileSync(p("cloudfront-viewer-request.js"), "utf8"), /observe|signature-agent|sec-fetch|markdown/i);
    assert.doesNotMatch(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"), /MarkdownByAccept|ObserveAgents/, "pinned, so omitted");
  });

  test("markdownByAccept: the template pins it on, with the matching function and the same Lambda", () => inTempDir(async (dir) => {
    const r = await buildAwsPackage({ quiet: true, outDir: path.join(dir, "dist"), markdownByAccept: true });
    const text = readFileSync(r.template.path, "utf8");
    const code = generateCloudFrontViewerRequestCode({ publicPaths: ENROLLED_PATHS, lambdaOriginId: DEFAULT_LAMBDA_ORIGIN_ID, markdownByAccept: true });
    assert.deepEqual([r.markdownByAccept, r.observeAgents], [true, false]);
    assert.deepEqual(templatePinnedParameter(text, "MarkdownByAccept"), { default: "true", allowedValues: ["true"] });
    assert.deepEqual(templatePinnedParameter(text, "ObserveAgents"), { default: "false", allowedValues: ["false"] });
    assert.equal(readFileSync(r.cloudFrontFunction.path, "utf8"), code);
    assert.notEqual(r.cloudFrontFunction.sha256, build.cloudFrontFunction.sha256);
    assert.ok(r.cloudFrontFunction.bytes <= MAX_CLOUDFRONT_FUNCTION_BYTES);
    assertYamlStructure(text, [...ENROLLED_PATHS], code);
    assert.deepEqual([r.zip.sha256, r.consumer.zip.sha256], [build.zip.sha256, build.consumer.zip.sha256], "flags reach the Lambda as variables only");
  }));

  test("observeAgents, alone or with markdownByAccept: pinned on, with the matching function and the same Lambda", () => inTempDir(async (dir) => {
    const outDir = path.join(dir, "dist");
    for (const markdownByAccept of [false, true]) {
      const r = await buildAwsPackage({ quiet: true, outDir, observeAgents: true, markdownByAccept });
      const text = readFileSync(r.template.path, "utf8");
      assert.equal(templatePinnedParameter(text, "ObserveAgents").default, "true");
      assert.equal(templatePinnedParameter(text, "MarkdownByAccept").default, String(markdownByAccept));
      assert.ok(r.cloudFrontFunction.bytes <= MAX_CLOUDFRONT_FUNCTION_BYTES);
      assertYamlStructure(text, [...ENROLLED_PATHS], readFileSync(r.cloudFrontFunction.path, "utf8"));
      assert.equal(r.zip.sha256, build.zip.sha256);
    }
  }));

  test("renderTemplate pins each flag on its own; anything but a boolean is refused", async () => {
    const source = readFileSync(path.join(ADAPTER_DIR, "template.yaml"), "utf8");
    const code = extractFunctionCode(templateText);
    const render = (flags) => renderTemplate(source, { publicPaths: ENROLLED_PATHS, code, ...flags });
    assert.equal(render({}), templateText);
    assert.equal(render({ markdownByAccept: false, observeAgents: false }), templateText);
    for (const [name, , option] of PINNED_FLAGS) {
      const text = render({ [option]: true });
      for (const [other] of PINNED_FLAGS) assert.equal(templatePinnedParameter(text, other).default, String(other === name), `${name}: ${other}`);
      for (const bad of ["true", "false", 1, null]) {
        assert.throws(() => render({ [option]: bad }), TypeError, `${option}: ${bad}`);
        await assert.rejects(buildAwsPackage({ quiet: true, outDir: path.join(TMP, "marque-aws-never-written", "dist"), [option]: bad }), TypeError);
      }
    }
    assert.throws(() => renderTemplate(source.replace(`'${OBSERVE_AGENTS_PLACEHOLDER}'`, "'false'"), { publicPaths: ENROLLED_PATHS, code }), /exactly twice \(ObserveAgents/);
  });

  test("the command line: --markdown-by-accept and --observe-agents, with =true or =false", () => inTempDir(async (dir) => {
    const out = path.join(dir, "dist");
    const run = (...args) => spawnSync(process.execPath, [path.join(ADAPTER_DIR, "scripts", "build.mjs"), "--out", out, ...args], { encoding: "utf8" });
    const pinned = () => PINNED_FLAGS.map(([name]) => templatePinnedParameter(readFileSync(path.join(out, "template.yaml"), "utf8"), name).default);
    for (const [args, expected] of [
      [[], ["false", "false"]],
      [["--markdown-by-accept"], ["true", "false"]],
      [["--markdown-by-accept=true", "--observe-agents=false"], ["true", "false"]],
      [["--markdown-by-accept=false"], ["false", "false"]],
    ]) {
      const r = run(...args);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`opt-ins +markdown by Accept ${expected[0] === "true" ? "on" : "off"}, observe agents off`));
      assert.doesNotMatch(r.stdout, /NOTE:/);
      assert.deepEqual(pinned(), expected, args.join(" "));
    }
    const observed = run("--observe-agents");
    assert.equal(observed.status, 0, observed.stderr);
    for (const effect of [/NOTE: --observe-agents/, /MaxResponseBytes.*6 MB.*502 response-too-large/, /OriginTimeoutMs.*504 upstream-timeout/, /private, no-store.*CDN cache headers/, /Marque-Origin-Fetch\/1/, /not observed/, /CloudFront logs or AWS WAF Bot Control logs/]) {
      assert.match(observed.stdout, effect);
    }
    assert.deepEqual(pinned(), ["false", "true"]);
    for (const bad of ["--observe-agents=yes", "--markdown-by-accept=", "--observe-agent"]) {
      const r = run(bad);
      assert.equal(r.status, 1, bad);
      assert.match(r.stderr, /unknown argument/);
    }
  }));
});

// ---------------------------------------------------------------------------
// 2c. Builds with the site's own actions: --actions <file>
// ---------------------------------------------------------------------------

const ACTIONS_PAGE = "/products";
const ACTION_ENDPOINT = "/api/availability";
const siteAction = (over = {}) => ({
  path: ACTIONS_PAGE,
  title: "Check availability",
  endpoint: ACTION_ENDPOINT,
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
  ],
  ...over,
});
const SITE_ACTIONS = [siteAction()];

/** The package for one page with an action, and the same without. Built once, when a test first needs them. */
let actionsBuilds = null;
function buildsWithActions() {
  actionsBuilds ??= (async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-e2e-build-"));
    tempDirs.push(dir);
    const make = (name, actions) => buildAwsPackage({ quiet: true, outDir: path.join(dir, name, "dist"), publicPaths: [ACTIONS_PAGE], actions });
    const [plain, bundled] = [await make("plain"), await make("bundled", SITE_ACTIONS)];
    return { plain, bundled, extractDir: extractZip(bundled.zip.path) };
  })();
  return actionsBuilds;
}

describe("2c. builds with site actions", () => {
  const textOf = (r) => readFileSync(r.template.path, "utf8");

  test("the default build has no actions, and its SiteActions cannot be turned on", () => {
    assert.equal(build.actions, null);
    assert.ok(!EXPECTED_BUNDLE.includes(ACTIONS_FILE_NAME));
    assert.deepEqual(templatePinnedParameter(templateText, "SiteActions"), { default: "false", allowedValues: ["false"] });
    assert.equal(parameterProblem(templateText, "SiteActions", "false"), null);
    assert.notEqual(parameterProblem(templateText, "SiteActions", "true"), null);
    assert.doesNotMatch(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"), /SiteActions/);
    assert.match(readFileSync(path.join(ADAPTER_DIR, ".gitignore"), "utf8"), /^marque\.actions\.json$/m);
  });

  test("SiteActions: wired to the handler's variable, and refused without PublicSiteOrigin", () => {
    assert.match(resource("ReaderFunction"), /^          MARQUE_ACTIONS_ENABLED: !Ref SiteActions$/m);
    assert.equal(templateText.split("MARQUE_ACTIONS_ENABLED").length - 1, 1, "the reader only");
    const rule = block(block(templateText, /^Rules:\s*$/), /^  SiteActionsNeedPublicSiteOrigin:\s*$/);
    assert.equal(scalar(rule, "RuleCondition"), "!Equals [!Ref SiteActions, 'true']");
    assert.deepEqual([...rule.matchAll(/^      - Assert: (.+)$/gm)].map((m) => m[1]), ["!Not [!Equals [!Ref PublicSiteOrigin, '']]"]);
    assert.match(parameter("PublicSiteOrigin"), /Required when Markdown=true or SiteActions=true/);
  });

  test("FetchHtmlForActions: off by default, allowed in every build, and only a variable of the reader", async () => {
    const { plain, bundled } = await buildsWithActions();
    for (const text of [templateText, textOf(plain), textOf(bundled)]) {
      const declared = parameter("FetchHtmlForActions", text);
      assert.equal(scalar(declared, "Type"), "String");
      assert.equal(scalar(declared, "Default"), "'false'");
      assert.deepEqual(listValues(declared, /^    AllowedValues:\s*$/), ["'false'", "'true'"]);
      assert.match(declared, /Does nothing unless SiteActions=true\. Off by default\./);
      for (const value of ["false", "true"]) assert.equal(parameterProblem(text, "FetchHtmlForActions", value), null);
      assert.notEqual(parameterProblem(text, "FetchHtmlForActions", "TRUE"), null);
      assert.match(resource("ReaderFunction", text), /^          MARQUE_ACTIONS_ENABLED: !Ref SiteActions\n          MARQUE_FETCH_HTML_FOR_ACTIONS: !Ref FetchHtmlForActions$/m);
      // The declaration and the variable are its only uses: no rule, condition or other resource.
      assert.equal(text.split("FetchHtmlForActions").length - 1, 2);
      assert.equal(text.split("MARQUE_FETCH_HTML_FOR_ACTIONS").length - 1, 1);
    }
    assert.doesNotMatch(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"), /FetchHtmlForActions/);
    // It is the reader's alone: neither the CloudFront Function nor the consumer knows about it.
    for (const file of [bundled.cloudFrontFunction.path, ...EXPECTED_CONSUMER_BUNDLE.map((name) => path.join(consumerExtractDir, name))]) {
      assert.doesNotMatch(readFileSync(file, "utf8"), /fetch_?html_?for_?actions/i, file);
    }
  });

  test("ActionIds: off by default, only a variable of the reader, and refused without analytics", async () => {
    const { bundled } = await buildsWithActions();
    for (const text of [templateText, textOf(bundled)]) {
      const declared = parameter("ActionIds", text);
      assert.deepEqual([scalar(declared, "Type"), scalar(declared, "Default"), scalar(declared, "AllowedValues")], ["String", "'{}'", undefined]);
      assert.match(declared, /\{"\/api\/availability":"check_stock"\}/);
      assert.match(declared, /Needs AnalyticsJson=true or AnalyticsDurable=true/);
      assert.match(resource("ReaderFunction", text), /^          MARQUE_ACTION_IDS: !Ref ActionIds$/m);
      assert.equal(text.split("MARQUE_ACTION_IDS").length - 1, 1, "the reader only");
      assert.equal(text.split("!Ref ActionIds").length - 1, 3, "the rule and the variable");
      const rule = block(block(text, /^Rules:\s*$/), /^  ActionIdsNeedAnalytics:\s*$/);
      assert.deepEqual(listValues(rule, /^    RuleCondition: !And$/), ["!Not [!Equals [!Ref ActionIds, '']]", "!Not [!Equals [!Ref ActionIds, '{}']]"]);
      assert.deepEqual([...rule.matchAll(/^      - Assert: (.+)$/gm)].map((m) => m[1]), ["!Or [!Equals [!Ref AnalyticsJson, 'true'], !Equals [!Ref AnalyticsDurable, 'true']]"]);
      assert.doesNotMatch(rule, /SiteActions/, "SiteActions=false alone is still a rollback");
      // Every condition is used, and none is about actions.
      const conditions = block(text, /^Conditions:\s*$/);
      assert.doesNotMatch(conditions, /Action/);
      for (const [, id] of conditions.matchAll(/^  (\w+):/gm)) assert.ok(text.split(id).length - 1 > 1, id);
    }
    assert.doesNotMatch(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"), /ActionIds/);
    assert.doesNotMatch(readFileSync(bundled.cloudFrontFunction.path, "utf8"), /action_?ids/i);
  });

  test("renderTemplate: siteActions is a boolean, and needs its placeholder", () => {
    const source = readFileSync(path.join(ADAPTER_DIR, "template.yaml"), "utf8");
    const code = extractFunctionCode(templateText);
    const render = (options, text = source) => renderTemplate(text, { publicPaths: ENROLLED_PATHS, code, ...options });
    assert.equal(render({ siteActions: false }), templateText);
    const on = render({ siteActions: true });
    assert.deepEqual(templatePinnedParameter(on, "SiteActions"), { default: "false", allowedValues: ["false", "true"] });
    assert.equal(on.replace("      - 'false'\n      - 'true'\n    Description: >-\n      true = add the read-only GET actions", "      - 'false'\n    Description: >-\n      true = add the read-only GET actions"), templateText, "nothing else changes");
    assertYamlStructure(on, [...ENROLLED_PATHS], code);
    for (const bad of ["true", 1, null]) assert.throws(() => render({ siteActions: bad }), TypeError);
    assert.throws(() => render({}, source.replace(`      - '${SITE_ACTIONS_PLACEHOLDER}'\n`, "")), /exactly once \(SiteActions/);
  });

  test("--actions adds one file to the reader bundle, and changes nothing else that is built", async () => {
    const { plain, bundled, extractDir: dir } = await buildsWithActions();
    const files = [...EXPECTED_BUNDLE, ACTIONS_FILE_NAME].sort();
    assert.deepEqual(plain.stagedFiles, EXPECTED_BUNDLE);
    assert.deepEqual([...bundled.stagedFiles].sort(), files);
    assert.deepEqual(listFilesRecursive(dir), files);
    for (const file of EXPECTED_BUNDLE) assert.deepEqual(readFileSync(path.join(dir, file)), readFileSync(path.join(extractDir, file)), file);
    assert.equal(plain.zip.sha256, build.zip.sha256);
    assert.notEqual(bundled.zip.sha256, build.zip.sha256);

    const json = readFileSync(path.join(dir, ACTIONS_FILE_NAME), "utf8");
    assert.equal(json, `${JSON.stringify(repoCore.prepareActions(SITE_ACTIONS, { paths: [ACTIONS_PAGE] }).actions, null, 2)}\n`);
    assert.deepEqual([bundled.actions.count, bundled.actions.bytes], [1, Buffer.byteLength(json)]);

    assert.equal(bundled.cloudFrontFunction.sha256, plain.cloudFrontFunction.sha256);
    assert.equal(bundled.consumer.zip.sha256, build.consumer.zip.sha256);
    assert.deepEqual(bundled.consumer.stagedFiles, EXPECTED_CONSUMER_BUNDLE);
    assert.deepEqual(templatePinnedParameter(textOf(bundled), "SiteActions"), { default: "false", allowedValues: ["false", "true"] });
    const withoutActions = textOf(bundled).split("\n");
    const at = textOf(plain).split("\n").findIndex((line, i) => line !== withoutActions[i]);
    assert.deepEqual(withoutActions.splice(at, 1), ["      - 'true'"]);
    assert.equal(withoutActions.join("\n"), textOf(plain), "one more allowed value is the template's only difference");
  });

  test("the zip depends on the actions alone, and [] is the default build", () => inTempDir(async (dir) => {
    const { bundled } = await buildsWithActions();
    const make = (actions) => buildAwsPackage({ quiet: true, outDir: path.join(dir, "dist"), publicPaths: [ACTIONS_PAGE], actions });
    assert.equal((await make(JSON.parse(JSON.stringify(SITE_ACTIONS, null, 7)))).zip.sha256, bundled.zip.sha256);
    assert.notEqual((await make([siteAction({ title: "Compare stock" })])).zip.sha256, bundled.zip.sha256);
    const none = await make([]);
    assert.deepEqual([none.actions, none.zip.sha256, none.stagedFiles], [null, build.zip.sha256, EXPECTED_BUNDLE]);
    assert.deepEqual(templatePinnedParameter(textOf(none), "SiteActions").allowedValues, ["false"]);
  }));

  test("invalid actions are refused before the output dir is touched, from code and from the command line", () => inTempDir(async (dir) => {
    const outDir = path.join(dir, "dist");
    mkdirSync(outDir);
    writeFileSync(path.join(outDir, "sentinel"), "keep");
    const file = path.join(dir, "actions.json");
    const run = (...args) => spawnSync(process.execPath, [path.join(ADAPTER_DIR, "scripts", "build.mjs"), "--out", outDir, "--public-paths", JSON.stringify([ACTIONS_PAGE, "/pricing"]), ...args], { encoding: "utf8" });
    const assertRefused = (r, label) => {
      assert.equal(r.status, 1, label);
      assert.match(r.stderr, /^marque build failed: .*action/i, label);
      assert.doesNotMatch(r.stderr, /CANARY/, label);
      assert.deepEqual(readdirSync(outDir), ["sentinel"], label);
    };
    for (const [label, actions] of Object.entries({
      null: null, "an object": { actions: SITE_ACTIONS }, "a string": "CANARY", "a null entry": [null],
      "a page that is not enrolled": [siteAction({ path: "/CANARY" })],
      "its own page as endpoint": [siteAction({ endpoint: ACTIONS_PAGE })],
      "another enrolled page as endpoint": [siteAction({ endpoint: "/pricing" })],
      "another site": [siteAction({ endpoint: "https://CANARY.example/find" })],
    })) {
      await assert.rejects(buildAwsPackage({ quiet: true, outDir, publicPaths: [ACTIONS_PAGE, "/pricing"], actions }), TypeError, label);
      writeFileSync(file, JSON.stringify(actions));
      assertRefused(run("--actions", file), label);
    }
    writeFileSync(file, '[{"CANARY": ');
    assertRefused(run(`--actions=${file}`), "not JSON");
    // Decoded leniently, this would be a valid list with a replacement character in its title.
    writeFileSync(file, Buffer.from(JSON.stringify([siteAction({ title: "CANARY \u00ff" })]), "latin1"));
    const notUtf8 = run("--actions", file);
    assertRefused(notUtf8, "not UTF-8");
    assert.match(notUtf8.stderr, /is not valid UTF-8/);
    assertRefused(run("--actions", path.join(dir, "missing.json")), "no such file");
    assertRefused(run("--actions="), "no file");
    assertRefused(run("--actions"), "no value");
  }));

  test("the command line: --actions <file> or --actions=<file>, relative to the working directory", () => inTempDir(async (dir) => {
    const { bundled } = await buildsWithActions();
    writeFileSync(path.join(dir, "site-actions.json"), JSON.stringify(SITE_ACTIONS));
    const out = path.join(dir, "dist");
    for (const args of [["--actions", "./site-actions.json"], ["--actions=site-actions.json"]]) {
      const r = spawnSync(process.execPath, [path.join(ADAPTER_DIR, "scripts", "build.mjs"), "--out", out, "--public-paths", JSON.stringify([ACTIONS_PAGE]), ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /site actions +1 in marque\.actions\.json, off until you deploy with SiteActions=true and PublicSiteOrigin/);
      assert.deepEqual(readFileSync(path.join(out, "marque-lambda.zip")), readFileSync(bundled.zip.path));
    }
  }));
});

// ---------------------------------------------------------------------------
// 2d. Builds with preloaded pages: --preload <file>
// ---------------------------------------------------------------------------

const PRELOAD_SITE = "https://www.example.com";
const PRELOAD_BACKEND = "https://origin.internal.example";
const PRELOAD_HTML = `<!doctype html><html lang="en"><head><title>Products</title><style>${".card{margin:0 auto;padding:24px}".repeat(80)}</style></head><body><main><h1>Products</h1>` +
  `<p>We make office furniture and stock it in several stores.</p><ul class="product-list">${"<li class=\"product-list__item product-list__item--card\"><span>Standing desk</span></li>".repeat(6)}</ul></main><script src="/app.js"></script></body></html>`;
const PRELOAD_PAGE_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", etag: '"v1"', vary: "Accept" };
const preloadOptions = (over = {}) => ({
  quiet: true, originBaseUrl: PRELOAD_BACKEND, siteOrigin: PRELOAD_SITE, publicPaths: [ACTIONS_PAGE], markdown: true, actions: SITE_ACTIONS,
  snapshots: {
    schema: SNAPSHOT_SCHEMA, capturedAt: "2026-12-20T12:00:00Z",
    entries: ["text/html", "text/markdown"].map((accept) => ({ path: ACTIONS_PAGE, accept, headers: PRELOAD_PAGE_HEADERS, body: PRELOAD_HTML })),
  },
  ...over,
});

/** A package with site actions and their pages preloaded, and the zip extracted. Built once, when a test first needs it. */
let preloadBuild = null;
function buildWithPreload() {
  preloadBuild ??= (async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-e2e-build-"));
    tempDirs.push(dir);
    // Captured a minute ago, so that a Lambda running now may still use the pages.
    const capturedAt = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000).toISOString();
    const { artifact } = await generateAwsPreload(preloadOptions({ capturedAt }));
    const built = await buildAwsPackage({ quiet: true, outDir: path.join(dir, "dist"), publicPaths: [ACTIONS_PAGE], actions: SITE_ACTIONS, preload: artifact });
    return { artifact, built, extractDir: extractZip(built.zip.path) };
  })();
  return preloadBuild;
}

/** The artifact after `change`, with its digests made to match again unless `isDamaged`, and its scope with `isRescoped`. */
function changedPreload(artifact, change, { isDamaged = false, isRescoped = false } = {}) {
  const copy = structuredClone(artifact);
  change(copy);
  if (isDamaged) return copy;
  if (isRescoped) for (const { payload } of copy.entries) payload.scope.version = createHash("sha256").update(canonicalJson(copy.binding)).digest("hex");
  for (const entry of copy.entries) entry.payloadSha256 = hashPreloadPayload(entry.payload);
  copy.integrity.digest = hashPreloadArtifact(copy);
  return copy;
}

describe("2d. builds with preloaded pages", () => {
  test("the default build has no preload", () => {
    assert.equal(build.preload, null);
    assert.equal(PRELOAD_FILE_NAME, "marque.preload.json");
    assert.ok(!EXPECTED_BUNDLE.includes(PRELOAD_FILE_NAME) && !existsSync(p("lambda", PRELOAD_FILE_NAME)));
    assert.match(readFileSync(path.join(ADAPTER_DIR, ".gitignore"), "utf8"), /^marque\.preload\.json$/m);
  });

  test("--preload adds one file to the reader bundle, and changes nothing else that is built", async () => {
    const { bundled } = await buildsWithActions();
    const { artifact, built, extractDir: dir } = await buildWithPreload();
    const files = [...EXPECTED_BUNDLE, ACTIONS_FILE_NAME, PRELOAD_FILE_NAME].sort();
    assert.deepEqual([...built.stagedFiles].sort(), files);
    assert.deepEqual(listFilesRecursive(dir), files);
    for (const file of files) if (file !== PRELOAD_FILE_NAME) assert.deepEqual(readFileSync(path.join(dir, file)), readFileSync(path.join(bundled.lambdaDir, file)), file);
    const json = readFileSync(path.join(dir, PRELOAD_FILE_NAME), "utf8");
    assert.equal(json, `${JSON.stringify(artifact, null, 2)}\n`);
    assert.deepEqual(built.preload, {
      entries: 2, bytes: Buffer.byteLength(json), sha256: createHash("sha256").update(json).digest("hex"), routes: [ACTIONS_PAGE], representations: ["html", "markdown"],
    });
    assert.equal(built.consumer.zip.sha256, build.consumer.zip.sha256);
    assert.deepEqual(built.consumer.stagedFiles, EXPECTED_CONSUMER_BUNDLE);
    assert.equal(built.cloudFrontFunction.sha256, bundled.cloudFrontFunction.sha256);
    assert.equal(readFileSync(built.template.path, "utf8"), readFileSync(bundled.template.path, "utf8"));
  });

  test("the command lines: snapshots to artifact to zip, byte for byte the same every time", () => inTempDir(async (dir) => {
    const { snapshots, publicPaths, actions } = preloadOptions();
    writeFileSync(path.join(dir, "snapshots.json"), JSON.stringify(snapshots));
    writeFileSync(path.join(dir, "actions.json"), JSON.stringify(actions));
    const run = (script, ...args) => {
      const r = spawnSync(process.execPath, [path.join(ADAPTER_DIR, "scripts", script), "--public-paths", JSON.stringify(publicPaths), "--actions=actions.json", ...args], { cwd: dir, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const zips = [["--preload", "./a.json"], ["--preload=b.json"]].map((args, i) => {
      const out = run("preload.mjs", "--snapshots", "snapshots.json", `--out=${"ab"[i]}.json`, "--origin-base-url", PRELOAD_BACKEND, "--site-origin", PRELOAD_SITE, "--markdown");
      assert.match(out, /captured at +2026-12-20T12:00:00\.000Z\n[^]*pages +2, with 2 variants\n/);
      assert.match(run("build.mjs", "--out", path.join(dir, "dist"), ...args), /preloaded pages +2 in marque\.preload\.json \(\d+ bytes\), off until you deploy with ReaderCache=true/);
      return readFileSync(path.join(dir, "dist", "marque-lambda.zip"));
    });
    assert.deepEqual(readFileSync(path.join(dir, "a.json")), readFileSync(path.join(dir, "b.json")));
    assert.ok(zips[0].equals(zips[1]));
    const direct = await buildAwsPackage({ quiet: true, outDir: path.join(dir, "marque-direct"), publicPaths, actions, preload: (await generateAwsPreload(preloadOptions())).artifact });
    assert.ok(readFileSync(direct.zip.path).equals(zips[0]), "the same from code");
  }));

  test("the README's example works as printed", () => inTempDir((dir) => {
    const readme = readFileSync(path.join(ADAPTER_DIR, "README.md"), "utf8");
    const section = readme.slice(readme.indexOf("### Preload pages"), readme.indexOf("### Turn the cache off"));
    const blocks = (language) => [...section.matchAll(new RegExp(`^ *\`\`\`${language}\\n([^]*?)^ *\`\`\`$`, "gm"))].map(([, text]) => text);
    const [snapshots] = blocks("json");
    writeFileSync(path.join(dir, "snapshots.json"), snapshots);
    const commands = blocks("sh").map((text) => text.replace(/\\\n\s*/g, "").trim());
    assert.deepEqual(commands.map((command) => command.split(" -- ")[0]), ["npm run preload", "npm run build"]);
    for (const command of commands) {
      // What npm would run, but with its files in the temporary directory.
      const script = JSON.parse(readFileSync(path.join(ADAPTER_DIR, "package.json"), "utf8")).scripts[command.split(" ")[2]].replace(/^node (\S+)$/, (_, file) => path.join(ADAPTER_DIR, file));
      const args = [...command.slice(command.indexOf(" -- ") + 4).matchAll(/'([^']*)'|(\S+)/g)].map(([, quoted, bare]) => quoted ?? bare);
      const run = spawnSync(process.execPath, [script, ...args, ...(command.startsWith("npm run build") ? ["--out", path.join(dir, "dist")] : [])], { cwd: dir, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
    }
    const bundled = JSON.parse(readFileSync(path.join(dir, "dist", "lambda", PRELOAD_FILE_NAME), "utf8"));
    assert.deepEqual(bundled.entries.map((entry) => [entry.path, entry.representation]), [["/pricing", "html"]]);
    const ignored = readFileSync(path.join(ADAPTER_DIR, ".gitignore"), "utf8").split("\n");
    for (const file of ["snapshots.json", PRELOAD_FILE_NAME]) assert.ok(ignored.includes(file), file);
  }));

  test("a preload that the Lambda would refuse is refused before the output dir is touched", () => inTempDir(async (dir) => {
    const { artifact } = await buildWithPreload();
    const outDir = path.join(dir, "dist");
    mkdirSync(outDir);
    writeFileSync(path.join(outDir, "sentinel"), "keep");
    const file = path.join(dir, "preload.json");
    const attempt = (options) => buildAwsPackage({ quiet: true, outDir, publicPaths: [ACTIONS_PAGE], actions: SITE_ACTIONS, ...options });
    const assertUntouched = (label) => assert.deepEqual(readdirSync(outDir), ["sentinel"], label);
    const isDamaged = { isDamaged: true };
    const isRescoped = { isRescoped: true };
    const { artifact: byAccept } = await generateAwsPreload(preloadOptions({ markdownByAccept: true }));
    assert.ok(byAccept.entries.some((entry) => entry.representation === "markdown-by-accept"));
    for (const [label, options, message] of [
      ["a string", { preload: "CANARY" }, /invalid_artifact/],
      ["an array", { preload: [artifact] }, /invalid_artifact/],
      ["another schema", { preload: changedPreload(artifact, (a) => { a.schema = "marque.aws.preload.v2"; }) }, /invalid_artifact/],
      ["no entries", { preload: changedPreload(artifact, (a) => { a.entries = []; }) }, /invalid_artifact/],
      ["a digest that is not one", { preload: changedPreload(artifact, (a) => { a.integrity.digest = "CANARY"; }, isDamaged) }, /integrity_mismatch/],
      ["a changed time", { preload: changedPreload(artifact, (a) => { a.generatedAt = "2026-12-21T12:00:00.000Z"; }, isDamaged) }, /integrity_mismatch/],
      ["a changed page", { preload: changedPreload(artifact, (a) => { a.entries[0].payload.entries[0].bodyBase64 = "Q0FOQVJZ"; }, isDamaged) }, /integrity_mismatch/],
      ["a changed page under a matching top digest", { preload: changedPreload(artifact, (a) => { a.entries[0].payload.entries[0].bodyBase64 = "Q0FOQVJZ"; a.integrity.digest = hashPreloadArtifact(a); }, isDamaged) }, /integrity_mismatch/],
      ["other code", { preload: changedPreload(artifact, (a) => { a.binding.buildFingerprint = "0".repeat(64); }) }, /made with other versions of core\/, cache\/ or handler\.mjs/],
      ["other actions", { actions: [siteAction({ title: "Compare stock" })], preload: artifact }, /made with other actions/],
      ["no actions", { actions: undefined, preload: artifact }, /made with other actions/],
      ["another markdownByAccept", { markdownByAccept: true, preload: artifact }, /another --markdown-by-accept/],
      ["a page that is not enrolled", { publicPaths: ["/pricing"], actions: undefined, preload: (await generateAwsPreload(preloadOptions({ actions: undefined }))).artifact }, /path_not_enrolled/],
      ["another scope", { preload: changedPreload(artifact, (a) => { a.entries[0].payload.scope.version = "1"; }) }, /scope_mismatch/],
      ["another kind's namespace", { preload: changedPreload(artifact, (a) => { a.entries[0].payload.scope.namespace = "aws:markdown"; }) }, /scope_mismatch/],
      ["a namespace of one's own, which no stack can set", { preload: (await generateAwsPreload(preloadOptions({ cacheNamespace: "blue" }))).artifact }, /made with --cache-namespace/],
      ["a version of one's own", { preload: (await generateAwsPreload(preloadOptions({ cacheVersion: "7" }))).artifact }, /made with --cache-version/],
      ["Markdown without markdown", { preload: changedPreload(artifact, (a) => { a.binding.markdown = false; }, isRescoped) }, /representation_mismatch/],
      ["Markdown for others without markdownByAccept", { preload: changedPreload(byAccept, (a) => { a.binding.markdownByAccept = false; }, isRescoped) }, /representation_mismatch/],
      ["another format", { preload: changedPreload(artifact, (a) => { a.entries[0].payload.representation = "markdown"; }) }, /representation_mismatch/],
      ["another page's address", { preload: changedPreload(artifact, (a) => { a.entries[0].payload.canonicalUrl = "https://CANARY.example/products"; }) }, /invalid_artifact/],
      ["the same page twice", { preload: changedPreload(artifact, (a) => { a.entries.push(a.entries[0]); }) }, /invalid_artifact/],
    ]) {
      await assert.rejects(attempt(options), (error) => {
        assert.match(error.message, message, label);
        assert.match(error.message, /^the preload cannot be bundled: .*scripts\/preload\.mjs$/, label);
        assert.doesNotMatch(error.message, /CANARY/, label);
        return true;
      }, label);
      assertUntouched(label);
    }

    const run = (...args) => {
      const r = spawnSync(process.execPath, [path.join(ADAPTER_DIR, "scripts", "build.mjs"), "--out", outDir, "--public-paths", JSON.stringify([ACTIONS_PAGE]), ...args], { encoding: "utf8" });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /^marque build failed: .*--preload/);
      assert.doesNotMatch(r.stderr, /CANARY/);
      assertUntouched();
      return r.stderr;
    };
    writeFileSync(file, '{"CANARY": ');
    assert.match(run("--preload", file), /is not valid JSON/);
    writeFileSync(file, Buffer.from('{"a":"CANARY \u00ff"}', "latin1"));
    assert.match(run(`--preload=${file}`), /is not valid UTF-8/);
    // Sparse: it has this size without the bytes ever being written.
    writeFileSync(file, "");
    truncateSync(file, MAX_PRELOAD_FILE_BYTES + 1);
    assert.match(run("--preload", file), new RegExp(`is larger than ${MAX_PRELOAD_FILE_BYTES} bytes`));
    assert.match(run("--preload", dir), /cannot read/);
    assert.match(run("--preload", path.join(dir, "missing.json")), /cannot read .*ENOENT/);
    run("--preload=");
    run("--preload");
    // null and undefined are the default build.
    for (const preload of [null, undefined]) assert.equal((await attempt({ preload })).preload, null);
  }));
});

// ---------------------------------------------------------------------------
// 3. Template structure
// ---------------------------------------------------------------------------

describe("3. rendered template.yaml structure", () => {
  test("SAM header and resource inventory: the default deployment is unchanged, everything durable is conditional, zero always-on services", () => {
    assert.match(templateText, /^AWSTemplateFormatVersion: '2010-09-09'$/m);
    assert.match(templateText, /^Transform: AWS::Serverless-2016-10-31$/m);
    const byCondition = {};
    for (const id of resourceIds()) (byCondition[resourceKey(id, "Condition") ?? "always"] ??= {})[id] = resourceKey(id, "Type");
    assert.deepEqual(byCondition, {
      always: {
        ViewerRequestFunction: "AWS::CloudFront::Function", LambdaOriginAccessControl: "AWS::CloudFront::OriginAccessControl",
        ReaderFunction: "AWS::Serverless::Function", ReaderFunctionLogGroup: "AWS::Logs::LogGroup",
        ReaderFunctionUrlInvokePermission: "AWS::Lambda::Permission", ReaderFunctionInvokePermission: "AWS::Lambda::Permission",
      },
      CreateNewDistribution: { Distribution: "AWS::CloudFront::Distribution" },
      EnableDurableAnalytics: {
        AnalyticsDeadLetterQueue: "AWS::SQS::Queue", AnalyticsQueue: "AWS::SQS::Queue",
        AnalyticsConsumerFunction: "AWS::Serverless::Function", AnalyticsConsumerLogGroup: "AWS::Logs::LogGroup",
        AnalyticsConsumerQueuePolicy: "AWS::IAM::Policy", AnalyticsConsumerSecretPolicy: "AWS::IAM::Policy",
        AnalyticsConsumerEventSourceMapping: "AWS::Lambda::EventSourceMapping",
      },
      EnableDurableAnalyticsDirectSqs: { ReaderAnalyticsSqsPolicy: "AWS::IAM::Policy" },
      EnableDurableAnalyticsSns: {
        AnalyticsTopic: "AWS::SNS::Topic", AnalyticsTopicSubscription: "AWS::SNS::Subscription",
        AnalyticsSubscriptionDeadLetterQueue: "AWS::SQS::Queue", AnalyticsQueuePolicy: "AWS::SQS::QueuePolicy",
        AnalyticsSubscriptionDeadLetterQueuePolicy: "AWS::SQS::QueuePolicy", ReaderAnalyticsSnsPolicy: "AWS::IAM::Policy",
      },
    });
    const code = stripComments(templateText);
    for (const banned of [/AWS::CloudFront::CachePolicy/, /AWS::CloudFront::OriginRequestPolicy/, /MarqueCachePolicy|MarqueOriginRequestPolicy/,
      /AWS::ECS::/, /AWS::EC2::/, /AWS::WAF/, /WebACLId/, /AWS::ApiGateway/, /AWS::Serverless::(Http)?Api/,
      /ProvisionedConcurrency/, /VpcConfig/, /NatGateway/, /ReservedConcurrentExecutions/]) {
      assert.doesNotMatch(code, banned);
    }
  });

  test("CloudFront Function cloudfront-js-2.0 + AutoPublish; OAC lambda / always / sigv4", () => {
    const fn = resource("ViewerRequestFunction");
    assert.match(fn, /Runtime: cloudfront-js-2\.0/);
    assert.match(fn, /AutoPublish: true/);
    const oac = resource("LambdaOriginAccessControl");
    assert.match(oac, /OriginAccessControlOriginType: lambda\b/);
    assert.match(oac, /SigningBehavior: always\b/);
    assert.match(oac, /SigningProtocol: sigv4\b/);
  });

  test("enrolled exact-path behaviors: all 7 methods, Managed-CachingDisabled, Managed-AllViewerExceptHostHeader, viewer-request function", () => {
    assert.deepEqual(templatePathPatterns(templateText), ENROLLED_PATHS);
    const items = cacheBehaviorItems();
    assert.equal(items.length, ENROLLED_PATHS.length);
    for (const item of items) {
      assert.doesNotMatch(item, /PathPattern:.*[*?]/, "no wildcard path patterns");
      assert.match(item, /TargetOriginId: marque-site-origin/);
      assert.match(item, /ViewerProtocolPolicy: redirect-to-https/);
      const ids = behaviorIds(item);
      assert.deepEqual(ids.allowedMethods, [...ALL_METHODS]);
      assert.equal(ids.cachePolicyId, MANAGED_CACHING_DISABLED_ID);
      assert.equal(ids.originRequestPolicyId, MANAGED_ALL_VIEWER_EXCEPT_HOST_ID);
      assert.match(item, /CachedMethods: \[GET, HEAD\]/);
      assert.match(item, /EventType: viewer-request/);
      assert.match(item, /FunctionARN: !GetAtt ViewerRequestFunction\.FunctionMetadata\.FunctionARN/);
    }
    assert.deepEqual(enrolledPolicyFromTemplate(), normalizeBehaviorPolicy(ENROLLED_DEFAULT_BEHAVIOR_POLICY));
    const param = templatePublicPathsParameter(templateText);
    assert.equal(param.default, JSON.stringify(ENROLLED_PATHS));
    assert.deepEqual(param.allowedValues, [JSON.stringify(ENROLLED_PATHS)]);
  });

  test("DefaultCacheBehavior (*) has no Marque function: CachingDisabled + all methods to the site", () => {
    const def = block(resource("Distribution"), /^\s*DefaultCacheBehavior:\s*$/);
    assert.match(def, /TargetOriginId: marque-site-origin/);
    assert.match(def, /ViewerProtocolPolicy: redirect-to-https/);
    assert.equal(scalar(def, "CachePolicyId"), MANAGED_CACHING_DISABLED_ID);
    assert.doesNotMatch(def, /FunctionAssociations|LambdaFunctionAssociations|ViewerRequestFunction/);
    assert.equal(defaultBehaviorPolicyFromTemplate().originRequestHeaders, "allViewerExceptHostHeader");
    assert.equal(defaultBehaviorPolicyFromTemplate("viewer").originRequestHeaders, "allViewer");
  });

  test("SiteHostHeader defaults to origin (AllViewerExceptHostHeader) so *.cloudfront.net stacks work", () => {
    const ph = parameter("SiteHostHeader");
    assert.equal(scalar(ph, "Default"), "origin");
    assert.deepEqual(listValues(ph, /^\s*AllowedValues:\s*$/).sort(), ["origin", "viewer"]);
    assert.match(templateText, /ForwardViewerHost: !Equals \[!Ref SiteHostHeader, viewer\]/);
  });

  test("ExistingDistributionId: optional, CreateNewDistribution guards the distribution and its outputs", () => {
    const ph = parameter("ExistingDistributionId");
    assert.equal(scalar(ph, "Type"), "String");
    assert.equal(scalar(ph, "Default"), "''");
    assert.equal(scalar(ph, "AllowedPattern"), "'^$|^[A-Z0-9]{10,20}$'");
    assert.match(templateText, /^  CreateNewDistribution: !Equals \[!Ref ExistingDistributionId, ''\]$/m);
    assert.match(templateText, /^  Distribution:\n    Type: AWS::CloudFront::Distribution\n    Condition: CreateNewDistribution\n/m);
    const outputs = block(templateText, /^Outputs:\s*$/);
    for (const o of ["DistributionDomainName", "DistributionId"]) {
      assert.match(block(outputs + "\n", new RegExp(`^  ${o}:`)), /Condition: CreateNewDistribution/);
    }
    for (const o of ["ReaderFunctionUrl", "ReaderFunctionUrlDomain", "LambdaOriginAccessControlId", "CloudFrontFunctionArn"]) {
      const b = block(outputs + "\n", new RegExp(`^  ${o}:`));
      assert.doesNotMatch(b, /Condition:/, `${o} exists in both modes`);
    }
  });

  test("dual OAC permissions scoped to the new OR existing distribution; InvokeFunction limited to Function URL calls", () => {
    const scope = [
      "      SourceArn: !Sub",
      "        - 'arn:aws:cloudfront::${AWS::AccountId}:distribution/${DistId}'",
      "        - DistId: !If [CreateNewDistribution, !Ref Distribution, !Ref ExistingDistributionId]",
    ].join("\n");
    const url = resource("ReaderFunctionUrlInvokePermission");
    assert.match(url, /Action: lambda:InvokeFunctionUrl$/m);
    assert.match(url, /FunctionUrlAuthType: AWS_IAM/);
    assert.match(url, /Principal: cloudfront\.amazonaws\.com/);
    assert.ok(url.includes(scope), "InvokeFunctionUrl SourceArn");
    const inv = resource("ReaderFunctionInvokePermission");
    assert.match(inv, /Action: lambda:InvokeFunction$/m);
    assert.match(inv, /InvokedViaFunctionUrl: true/);
    assert.match(inv, /Principal: cloudfront\.amazonaws\.com/);
    assert.ok(inv.includes(scope), "InvokeFunction SourceArn");
  });

  test("origins: https-only TLSv1.2, OriginPath omitted when empty, Lambda origin via OAC and Function URL host", () => {
    const origins = block(resource("Distribution"), /^\s*Origins:\s*$/);
    assert.equal((origins.match(/OriginProtocolPolicy: https-only/g) || []).length, 2);
    assert.equal((origins.match(/- TLSv1\.2/g) || []).length, 2);
    assert.doesNotMatch(origins, /http-only|match-viewer|SSLv3|TLSv1\.1|TLSv1\n/);
    assert.match(templateText, /^  HasOriginPathPrefix: !Not \[!Equals \[!Ref OriginPathPrefix, ''\]\]$/m);
    assert.match(origins, /OriginPath: !If \[HasOriginPathPrefix, !Ref OriginPathPrefix, !Ref 'AWS::NoValue'\]/);
    const lambdaOrigin = origins.split(/\n(?=\s*- Id:)/).find((o) => o.includes(`Id: ${DEFAULT_LAMBDA_ORIGIN_ID}`));
    assert.match(lambdaOrigin, /OriginAccessControlId: !GetAtt LambdaOriginAccessControl\.Id/);
    assert.match(lambdaOrigin, /DomainName: !Select \[2, !Split \['\/', !GetAtt ReaderFunctionUrl\.FunctionUrl\]\]/);
    assert.match(origins, new RegExp(`Id: ${DEFAULT_SITE_ORIGIN_ID}`));
    assert.doesNotMatch(stripComments(resource("Distribution")), /Aliases:|AcmCertificateArn|ViewerCertificate:/, "no custom domain needed");
  });

  test("ReaderMemorySize: 256 MB by default, 128 to 10240, and only the reader's MemorySize", () => {
    const declared = parameter("ReaderMemorySize");
    assert.deepEqual(["Type", "Default", "MinValue", "MaxValue"].map((key) => scalar(declared, key)), ["Number", "256", "128", "10240"]);
    for (const value of ["128", "256", "1024", "10240"]) assert.equal(parameterProblem(templateText, "ReaderMemorySize", value), null, value);
    for (const value of ["127", "10241", "", "abc"]) assert.notEqual(parameterProblem(templateText, "ReaderMemorySize", value), null, JSON.stringify(value));

    assert.match(resource("ReaderFunction"), /^      MemorySize: !Ref ReaderMemorySize$/m);
    assert.equal(templateText.split("ReaderMemorySize").length - 1, 2, "its declaration and that one use: no variable, rule, condition or other resource");
    assert.match(resource("AnalyticsConsumerFunction"), /^      MemorySize: 256$/m);
    assert.doesNotMatch(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"), /ReaderMemorySize/);
    const shipped = [p("cloudfront-viewer-request.js"), ...[extractDir, consumerExtractDir].flatMap((dir) => listFilesRecursive(dir).map((file) => path.join(dir, file)))];
    for (const file of shipped) assert.doesNotMatch(readFileSync(file, "utf8"), /ReaderMemorySize/, file);
  });

  test("Lambda: CodeUri ./lambda, handler.handler, nodejs22.x|nodejs24.x, arm64, AWS_IAM BUFFERED URL, env, MaxResponseBytes <= handler limit", () => {
    const fn = resource("ReaderFunction");
    assert.match(fn, /CodeUri: \.\/lambda$/m);
    assert.match(fn, /Handler: handler\.handler$/m);
    assert.match(fn, /Runtime: !Ref NodeRuntime/);
    assert.deepEqual(listValues(parameter("NodeRuntime"), /^\s*AllowedValues:\s*$/), ["nodejs22.x", "nodejs24.x"]);
    assert.equal(scalar(parameter("NodeRuntime"), "Default"), "nodejs22.x");
    assert.deepEqual(listValues(fn, /^\s*Architectures:\s*$/), ["arm64"]);
    assert.match(fn, /^      MemorySize: !Ref ReaderMemorySize$/m);
    assert.match(fn, /^      Timeout: !If \[EnableDurableAnalytics, 15, 10\]$/m);
    assert.match(fn, /AuthType: AWS_IAM/);
    assert.match(fn, /InvokeMode: BUFFERED/);
    assert.match(fn, /MARQUE_ORIGIN_BASE_URL: !Sub 'https:\/\/\$\{SiteOriginDomain\}\$\{OriginPathPrefix\}'/);
    assert.match(fn, /MARQUE_PUBLIC_PATHS: !Ref PublicPaths/);
    assert.match(fn, /MARQUE_ORIGIN_TIMEOUT_MS: !Ref OriginTimeoutMs/);
    assert.match(fn, /MARQUE_MAX_RESPONSE_BYTES: !Ref MaxResponseBytes/);
    assert.match(fn, /MARQUE_REQUIRE_SERVICE_AUTH: 'true'/);
    const maxBytes = Number(scalar(parameter("MaxResponseBytes"), "MaxValue"));
    assert.equal(maxBytes, 4_500_000);
    assert.equal(maxBytes, extracted.MAX_RESPONSE_BYTES_LIMIT, "template MaxValue matches handler MAX_RESPONSE_BYTES_LIMIT");
    assert.ok(Number(scalar(parameter("MaxResponseBytes"), "Default")) <= maxBytes);
  });

  test("analytics parameters: optional, off by default, wired to the handler's env vars, with LogFormat: Text", () => {
    const fn = resource("ReaderFunction");
    for (const id of ["ReaderFunction", "AnalyticsConsumerFunction"]) assert.match(resource(id), /^      LoggingConfig:\n        LogFormat: Text$/m, id);
    assert.equal(templateText.split("LoggingConfig:").length - 1, 2);
    for (const [name, env, def, allowed] of [
      ["AnalyticsJson", "MARQUE_ANALYTICS_JSON", "'false'", ["'false'", "'true'"]],
      ["AnalyticsEnv", "MARQUE_ANALYTICS_ENV", "'production'", ["'production'", "'test'"]],
      ["AnalyticsPageAliases", "MARQUE_ANALYTICS_PAGE_ALIASES", "''", null],
    ]) {
      assert.match(fn, new RegExp(`^          ${env}: !Ref ${name}$`, "m"));
      const b = parameter(name);
      assert.equal(scalar(b, "Type"), "String");
      assert.equal(scalar(b, "Default"), def, `${name} stays a quoted YAML string`);
      if (allowed) assert.deepEqual(listValues(b, /^\s*AllowedValues:\s*$/), allowed);
    }
    assert.equal(parameterProblem(templateText, "AnalyticsJson", "true"), null);
    assert.notEqual(parameterProblem(templateText, "AnalyticsJson", "yes"), null);
    assert.equal(parameterProblem(templateText, "AnalyticsPageAliases", '{"/pricing":"pricing"}'), null);
    // The template's defaults leave analytics off.
    assert.equal(extracted.configFromEnv({ MARQUE_ANALYTICS_JSON: "false", MARQUE_ANALYTICS_ENV: "production", MARQUE_ANALYTICS_PAGE_ALIASES: "" }).analyticsEnv.jsonLog, false);
  });

  test("Markdown and Metrics: optional, off by default, wired to the handler's env vars", () => {
    const fn = resource("ReaderFunction");
    for (const [name, env, option] of [["Markdown", "MARQUE_MARKDOWN", "markdown"], ["Metrics", "MARQUE_METRICS", "metrics"]]) {
      assert.match(fn, new RegExp(`^          ${env}: !Ref ${name}$`, "m"));
      const b = parameter(name);
      assert.deepEqual([scalar(b, "Type"), scalar(b, "Default")], ["String", "'false'"], `${name} stays a quoted YAML string`);
      assert.deepEqual(listValues(b, /^\s*AllowedValues:\s*$/), ["'false'", "'true'"]);
      for (const value of ["true", "false"]) {
        assert.equal(parameterProblem(templateText, name, value), null);
        assert.equal(extracted.configFromEnv({ [env]: value })[option], value === "true");
      }
      assert.notEqual(parameterProblem(templateText, name, "yes"), null);
      assert.equal(templateText.split(`!Ref ${name}\n`).length - 1, 1, `${name} changes nothing but the variable`);
    }
    // Besides that, Markdown appears in three rules: it needs the public origin, and MarkdownByAccept and MarkdownForReaders need it.
    assert.equal(templateText.match(/!Ref Markdown\b/g).length, 4);
    // MarkdownForReaders parameter, rule, and env var are wired cleanly and off by default.
    assert.match(fn, /^          MARQUE_MARKDOWN_FOR_READERS: !Ref MarkdownForReaders$/m);
    const mfr = parameter("MarkdownForReaders");
    assert.deepEqual([scalar(mfr, "Type"), scalar(mfr, "Default")], ["String", "'false'"]);
    assert.deepEqual(listValues(mfr, /^\s*AllowedValues:\s*$/), ["'false'", "'true'"]);
    assert.equal(extracted.configFromEnv({ MARQUE_MARKDOWN_FOR_READERS: "true" }).markdownForReaders, true);
    assert.equal(extracted.configFromEnv({ MARQUE_MARKDOWN_FOR_READERS: "false" }).markdownForReaders, false);
    assert.match(templateText, /^\s+MarkdownForReadersNeedsMarkdown:\s*$/m);
    assert.doesNotMatch(fn, /AWS_REGION:/, "Lambda reserves it and sets it itself");
  });

  test("ReaderCache and TimingSampleRate: off by default, only variables of the reader, and the handler takes what the template allows", () => {
    const fn = resource("ReaderFunction");
    const example = readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8");
    const code = stripComments(templateText);
    const optional = {
      ReaderCache: "MARQUE_CACHE", ReaderCachePreload: "MARQUE_CACHE_PRELOAD", ReaderCacheMaxTtlMs: "MARQUE_CACHE_MAX_TTL_MS",
      ReaderCacheMaxStaleRevalidateMs: "MARQUE_CACHE_MAX_STALE_REVALIDATE_MS", TimingSampleRate: "MARQUE_TIMING_SAMPLE_RATE",
    };
    for (const [name, env] of Object.entries(optional)) {
      assert.match(fn, new RegExp(`^          ${env}: !Ref ${name}$`, "m"));
      assert.equal(scalar(parameter(name), "Type"), "String");
      assert.equal(code.split(`!Ref ${name}\n`).length - 1, 1, `${name} changes nothing but the variable: no rule, condition or other resource`);
      assert.equal(templateText.split(`${env}:`).length - 1, 1, "the reader only");
      assert.doesNotMatch(example, new RegExp(name));
    }
    for (const [name, def] of [["ReaderCache", "'false'"], ["ReaderCachePreload", "'true'"]]) {
      assert.equal(scalar(parameter(name), "Default"), def);
      assert.deepEqual(listValues(parameter(name), /^\s*AllowedValues:\s*$/), ["'false'", "'true'"]);
      for (const value of ["TRUE", "on", ""]) assert.notEqual(parameterProblem(templateText, name, value), null, value);
    }

    // Both limits, exactly: the template and the handler agree on every value around them.
    const limits = [["ReaderCacheMaxTtlMs", "MARQUE_CACHE_MAX_TTL_MS", "maxTtlMs", 86_400_000], ["ReaderCacheMaxStaleRevalidateMs", "MARQUE_CACHE_MAX_STALE_REVALIDATE_MS", "maxStaleRevalidateMs", 2_592_000_000]];
    for (const [name, env, option, max] of limits) {
      assert.equal(scalar(parameter(name), "Default"), "''");
      const read = (value) => extracted.configFromEnv({ MARQUE_CACHE: "true", [env]: value }).cache[option];
      assert.deepEqual([parameterProblem(templateText, name, ""), read("")], [null, undefined]);
      const digits = String(max).length;
      const allowed = [0, 1, 9, 10, 300_000, max - 1, max, ...Array.from({ length: digits - 1 }, (_, i) => [10 ** (i + 1) - 1, 10 ** (i + 1)]).flat()];
      for (let step = 1; step < max; step *= 10) allowed.push(max - step);
      for (const value of allowed) assert.deepEqual([parameterProblem(templateText, name, String(value)), read(String(value))], [null, value], `${name}=${value}`);
      for (const value of [String(max + 1), String(max * 10), String(max + 10 ** (digits - 2)), "-1", "1.5", "00", "01", " 1", "1e3", "5m"]) {
        assert.notEqual(parameterProblem(templateText, name, value), null, `${name}=${value}`);
        if (!/^0\d$/.test(value)) assert.throws(() => read(value), new RegExp(`${env} must be an integer from 0 to ${max}`), value);
      }
    }

    assert.equal(scalar(parameter("TimingSampleRate"), "Default"), "'0'");
    for (const value of ["0", "0.05", "0.000001", "1", "1.0", "0.0"]) {
      assert.equal(parameterProblem(templateText, "TimingSampleRate", value), null, value);
      assert.equal(extracted.configFromEnv({ MARQUE_TIMING_SAMPLE_RATE: value }).timingSampleRate ?? 0, Number(value));
    }
    for (const value of ["", "1.1", "2", ".5", "-0.1", "1e-3", "0.0000001", "50%"]) assert.notEqual(parameterProblem(templateText, "TimingSampleRate", value), null, JSON.stringify(value));

    // The template's defaults leave both off.
    const defaults = Object.fromEntries(Object.entries(optional).map(([name, env]) => [env, scalar(parameter(name), "Default").slice(1, -1)]));
    const config = extracted.configFromEnv(defaults);
    for (const option of ["cache", "timingSampleRate", "timingJsonLog"]) assert.ok(!(option in config), option);
  });

  test("PublicSiteOrigin: empty by default, an exact https origin the handler accepts, and required with Markdown=true", () => {
    const b = parameter("PublicSiteOrigin");
    assert.deepEqual([scalar(b, "Type"), scalar(b, "Default")], ["String", "''"]);
    assert.match(b, /^    ConstraintDescription: /m);
    assert.match(b, /Required when Markdown=true/);
    assert.match(b, /SiteOriginDomain is never sent to readers/);
    assert.match(resource("ReaderFunction"), /^          MARQUE_SITE_ORIGIN: !Ref PublicSiteOrigin$/m);
    assert.equal(stripComments(resource("ReaderFunction")).split("SiteOriginDomain").length - 1, 1, "the backend host is only in the fetch URL");

    const accepts = (value) => {
      const env = { MARQUE_ORIGIN_BASE_URL: "https://origin.example.com", MARQUE_PUBLIC_PATHS: "/pricing", MARQUE_MARKDOWN: "true", MARQUE_SITE_ORIGIN: value };
      return extracted.validateLambdaUrlConfig(extracted.configFromEnv(env)).siteOrigin;
    };
    assert.equal(parameterProblem(templateText, "PublicSiteOrigin", ""), null);
    assert.throws(() => accepts(""), /siteOrigin is required when markdown is true/);
    for (const value of ["https://www.example.com", "https://example.com", "https://a-b.docs.example.co.uk", "https://xn--bcher-kva.example", "https://www.example.com:8443", "https://www.example.com:4430"]) {
      assert.equal(parameterProblem(templateText, "PublicSiteOrigin", value), null, value);
      assert.equal(accepts(value), value);
    }
    for (const value of [
      "http://www.example.com", "www.example.com", "https://www.example.com/path", "https://www.example.com?a=1", "https://www.example.com#x",
      "https://user:pw@www.example.com", "https://localhost", "https://127.0.0.1", "https://[::1]",
      "https://WWW.example.com", "https://www.example.com:443", "https://www.example.com:", " https://www.example.com", "https://www.example.com ", " ",
    ]) {
      assert.notEqual(parameterProblem(templateText, "PublicSiteOrigin", value), null, value);
      assert.throws(() => accepts(value), TypeError, value);
    }
    // URLs, but not usable site addresses: the stack is refused before the handler ever sees them.
    for (const value of ["https://*.example.com", "https://-a.example.com", "https://www.example.com:0"]) {
      assert.notEqual(parameterProblem(templateText, "PublicSiteOrigin", value), null, value);
    }

    const rule = block(block(templateText, /^Rules:\s*$/), /^  MarkdownNeedsPublicSiteOrigin:\s*$/);
    assert.match(rule, /^    RuleCondition: !Equals \[!Ref Markdown, 'true'\]$/m);
    assert.deepEqual([...rule.matchAll(/^      - Assert: (.+)$/gm)].map((m) => m[1]), ["!Not [!Equals [!Ref PublicSiteOrigin, '']]"]);
  });

  test("durable analytics parameters: off and SQS by default, bounded, with only a reference to the token", () => {
    const shape = (name) => {
      const b = parameter(name);
      return ["Type", "Default", "MinValue", "MaxValue"].map((key) => scalar(b, key));
    };
    assert.deepEqual(shape("AnalyticsDurable"), ["String", "'false'", undefined, undefined]);
    assert.deepEqual(listValues(parameter("AnalyticsDurable"), /^\s*AllowedValues:\s*$/), ["'false'", "'true'"]);
    assert.deepEqual(shape("AnalyticsDurableTransport"), ["String", "'sqs'", undefined, undefined]);
    assert.deepEqual(listValues(parameter("AnalyticsDurableTransport"), /^\s*AllowedValues:\s*$/), ["'sqs'", "'sns'"]);
    for (const [name, ...expected] of [
      ["AnalyticsEnqueueTimeoutMs", "1000", "50", "3000"],
      ["AnalyticsQueueVisibilityTimeoutSeconds", "180", "180", "43200"],
      ["AnalyticsQueueMaxReceiveCount", "5", "1", "100"],
      ["AnalyticsQueueRetentionSeconds", "345600", "60", "1209600"],
      ["AnalyticsDlqRetentionSeconds", "1209600", "60", "1209600"],
      ["AnalyticsConsumerBatchSize", "10", "1", "10"],
    ]) assert.deepEqual(shape(name), ["Number", ...expected], name);
    // AWS asks for a visibility timeout of at least six times the consumer's own timeout.
    const consumerTimeout = Number(scalar(resource("AnalyticsConsumerFunction"), "Timeout"));
    assert.equal(consumerTimeout, 30);
    assert.ok(Number(scalar(parameter("AnalyticsQueueVisibilityTimeoutSeconds"), "MinValue")) >= 6 * consumerTimeout);
    // The page's fetch and the longest enqueue wait fit in the reader's 15 s.
    const fetchMs = Number(scalar(parameter("OriginTimeoutMs"), "MaxValue"));
    assert.ok(fetchMs + 3000 + extracted.DEFAULT_ENQUEUE_MIN_REMAINING_MS <= 15_000, `${fetchMs} ms`);

    const arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:marque/collector-AbCdEf";
    for (const [name, valid, invalid] of [
      ["AnalyticsCollectorUrl", ["", "https://collector.example/v1/events", "https://collector.example/v1/events?source=marque"],
        ["http://collector.example/", "https://user:pw@collector.example/", "https://collector.example/#x", "https://a b.example/", "collector.example"]],
      ["AnalyticsCollectorTokenSecretArn", ["", arn, arn.replace("arn:aws:", "arn:aws-us-gov:")],
        ["a-plain-token", `${arn}*`, "*", "arn:aws:secretsmanager:us-east-1:123456789012:secret:*", "arn:aws:ssm:us-east-1:123456789012:parameter/x", ` ${arn}`]],
      ["AnalyticsPostHogTokenSecretArn", ["", arn], ["phc_project", `${arn}*`, "*", "arn:aws:ssm:us-east-1:123456789012:parameter/x"]],
      ["AnalyticsPostHogHost", ["", "https://us.i.posthog.com", "https://eu.i.posthog.com/", "https://proxy.example/ingest"],
        ["us", "http://us.i.posthog.com", "https://user:pw@us.i.posthog.com", "https://us.i.posthog.com/?x", "https://us.i.posthog.com/#x", "https://a b.example", "https://us.i.posthog.com\\x"]],
      ["AnalyticsPostHogSiteId", ["", "example.com", "a", "docs_site-1", "a".repeat(128)], ["Example.com", "https://example.com", "a..b", ".a", "a-", "a b", "a".repeat(129)]],
    ]) {
      assert.equal(scalar(parameter(name), "Default"), "''");
      for (const value of valid) assert.equal(parameterProblem(templateText, name, value), null, `${name}=${value}`);
      for (const value of invalid) assert.notEqual(parameterProblem(templateText, name, value), null, `${name}=${value}`);
    }
    // The token's value is never a parameter, a variable or a resolved reference.
    const names = [...block(templateText, /^Parameters:\s*$/).matchAll(/^  (\w+):\s*$/gm)].map((m) => m[1]);
    assert.deepEqual(names.filter((n) => /token|secret|password|key/i.test(n)), ["AnalyticsCollectorTokenSecretArn", "AnalyticsPostHogTokenSecretArn"]);
    assert.doesNotMatch(templateText, /\{\{resolve:|NoEcho|SecretString:/);
  });

  test("opt-in builds are refused without what they need: Markdown for MarkdownByAccept, analytics for ObserveAgents", () => {
    const rules = block(templateText, /^Rules:\s*$/);
    for (const [id, name, asserted] of [
      ["MarkdownByAcceptNeedsMarkdown", "MarkdownByAccept", "!Equals [!Ref Markdown, 'true']"],
      ["ObserveAgentsNeedsAnalytics", "ObserveAgents", "!Or [!Equals [!Ref AnalyticsJson, 'true'], !Equals [!Ref AnalyticsDurable, 'true']]"],
    ]) {
      const rule = block(rules, new RegExp(`^  ${id}:\\s*$`));
      assert.equal(scalar(rule, "RuleCondition"), `!Equals [!Ref ${name}, 'true']`);
      assert.deepEqual([...rule.matchAll(/^      - Assert: (.+)$/gm)].map((m) => m[1]), [asserted]);
      assert.match(rule, /^        AssertDescription: \S/m);
    }
    assert.match(parameter("MarkdownByAccept"), /Needs Markdown=true/);
    assert.match(parameter("AnalyticsJson"), /marque\.agent_observation\.v1/);
    for (const effect of [/MaxResponseBytes/, /502/, /OriginTimeoutMs/, /504/, /private, no-store/, /Marque-Origin-Fetch\/1/, /AWS WAF logs/]) assert.match(parameter("ObserveAgents"), effect);
  });

  test("AnalyticsDurable=true needs every setting of its one destination and refuses those of the other; false needs nothing", () => {
    assert.deepEqual([scalar(parameter("AnalyticsDestination"), "Default"), listValues(parameter("AnalyticsDestination"), /^\s*AllowedValues:\s*$/)],
      ["'collector'", ["'collector'", "'posthog'"]]);
    const rules = block(templateText, /^Rules:\s*$/);
    /** Whether CloudFormation would accept these parameters, judged by the two rules themselves. */
    const accepts = (given) => {
      const params = {
        AnalyticsDurable: "true", AnalyticsDestination: "collector", AnalyticsCollectorUrl: "", AnalyticsCollectorTokenSecretArn: "",
        AnalyticsPostHogHost: "", AnalyticsPostHogSiteId: "", AnalyticsPostHogTokenSecretArn: "", ...given,
      };
      const holds = (expression) => {
        const [, not, equal, rest] = /^(!Not \[)?!Equals \[!Ref (\w+), '(\w*)'\]\]?$/.exec(expression) ?? assert.fail(expression);
        return (params[equal] === rest) !== Boolean(not);
      };
      return ["DurableAnalyticsNeedsCollector", "DurableAnalyticsNeedsPostHog"].every((id) => {
        const rule = block(rules, new RegExp(`^  ${id}:\\s*$`));
        const [, first, second] = /^!And \[(!Equals \[.+?\]), (!Equals \[.+?\])\]$/.exec(scalar(rule, "RuleCondition"));
        const assertions = [...rule.matchAll(/^      - Assert: (.+)$/gm)].map((m) => m[1]);
        assert.equal(assertions.length, 5, id);
        return !(holds(first) && holds(second)) || assertions.every(holds);
      });
    };
    const collector = { AnalyticsCollectorUrl: "https://collector.example/", AnalyticsCollectorTokenSecretArn: "arn" };
    const posthog = { AnalyticsPostHogHost: "https://us.i.posthog.com", AnalyticsPostHogSiteId: "example.com", AnalyticsPostHogTokenSecretArn: "arn" };
    const toPostHog = { AnalyticsDestination: "posthog" };
    assert.ok(accepts(collector), "a stack from before AnalyticsDestination existed");
    assert.ok(accepts({ ...toPostHog, ...posthog }));
    for (const [own, destination, other] of [[collector, {}, posthog], [posthog, toPostHog, collector]]) {
      assert.ok(!accepts(destination), "nothing set");
      for (const name of Object.keys(own)) assert.ok(!accepts({ ...destination, ...own, [name]: "" }), `without ${name}`);
      for (const [name, value] of Object.entries(other)) assert.ok(!accepts({ ...destination, ...own, [name]: value }), `with ${name}`);
      assert.ok(accepts({ ...destination, ...own, ...other, AnalyticsDurable: "false" }), "turning it off never needs another parameter");
    }
    assert.ok(!accepts(posthog), "PostHog settings alone do not choose PostHog");
    const conditions = block(templateText, /^Conditions:\s*$/);
    const all = (id) => listValues(conditions, new RegExp(`^  ${id}: !And$`));
    assert.deepEqual(all("EnableDurableAnalytics"), [
      "!Equals [!Ref AnalyticsDurable, 'true']", "!Or [!Condition UsePostHogSecret, !Condition UseCollectorSecret]",
    ]);
    assert.deepEqual(all("UsePostHogSecret"), ["!Condition DeliverToPostHog", "!Not [!Equals [!Ref AnalyticsPostHogTokenSecretArn, '']]"]);
    assert.deepEqual(all("UseCollectorSecret"), ["!Not [!Condition DeliverToPostHog]", "!Not [!Equals [!Ref AnalyticsCollectorTokenSecretArn, '']]"]);
    assert.equal(scalar(conditions, "DeliverToPostHog"), "!Equals [!Ref AnalyticsDestination, 'posthog']");
    assert.deepEqual(all("EnableDurableAnalyticsSns"), ["!Condition EnableDurableAnalytics", "!Equals [!Ref AnalyticsDurableTransport, 'sns']"]);
    assert.deepEqual(all("EnableDurableAnalyticsDirectSqs"), ["!Condition EnableDurableAnalytics", "!Equals [!Ref AnalyticsDurableTransport, 'sqs']"]);
  });

  test("the reader's and the consumer's durable settings, and their outputs, exist only when it is on", () => {
    const reader = resource("ReaderFunction");
    for (const line of [
      "MARQUE_ANALYTICS_DURABLE_MODE: !If [EnableDurableAnalytics, !Ref AnalyticsDurableTransport, 'off']",
      "MARQUE_ANALYTICS_SQS_QUEUE_URL: !If [EnableDurableAnalyticsDirectSqs, !Ref AnalyticsQueue, '']",
      "MARQUE_ANALYTICS_SNS_TOPIC_ARN: !If [EnableDurableAnalyticsSns, !Ref AnalyticsTopic, '']",
      "MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS: !If [EnableDurableAnalytics, !Ref AnalyticsEnqueueTimeoutMs, '']",
    ]) assert.ok(reader.includes(`\n          ${line}\n`), line);
    // What those resolve to by default leaves durable analytics off.
    const off = { MARQUE_ANALYTICS_DURABLE_MODE: "off", MARQUE_ANALYTICS_SQS_QUEUE_URL: "", MARQUE_ANALYTICS_SNS_TOPIC_ARN: "", MARQUE_ANALYTICS_ENQUEUE_TIMEOUT_MS: "" };
    assert.equal(extracted.configFromEnv(off).analyticsEnv.durable, null);

    const consumer = resource("AnalyticsConsumerFunction");
    for (const line of ["CodeUri: ./consumer", "Handler: consumer.handler", "Runtime: !Ref NodeRuntime"]) assert.ok(consumer.includes(`\n      ${line}\n`), line);
    assert.deepEqual(block(consumer, /^        Variables:\s*$/).trim().split("\n").map((l) => l.trim()), [
      "MARQUE_ANALYTICS_DESTINATION: !Ref AnalyticsDestination",
      "MARQUE_ANALYTICS_COLLECTOR_URL: !Ref AnalyticsCollectorUrl", "MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN: !Ref AnalyticsCollectorTokenSecretArn",
      "MARQUE_ANALYTICS_POSTHOG_HOST: !Ref AnalyticsPostHogHost", "MARQUE_ANALYTICS_POSTHOG_SITE_ID: !Ref AnalyticsPostHogSiteId",
      "MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN: !Ref AnalyticsPostHogTokenSecretArn",
    ]);
    const outputs = block(templateText, /^Outputs:\s*$/) + "\n";
    const conditionOf = Object.fromEntries([...outputs.matchAll(/^  (Analytics\w+):\n    Condition: (\w+)$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(conditionOf, {
      AnalyticsQueueUrl: "EnableDurableAnalytics", AnalyticsQueueArn: "EnableDurableAnalytics",
      AnalyticsDeadLetterQueueUrl: "EnableDurableAnalytics", AnalyticsDeadLetterQueueArn: "EnableDurableAnalytics",
      AnalyticsConsumerFunctionArn: "EnableDurableAnalytics", AnalyticsTopicArn: "EnableDurableAnalyticsSns",
      AnalyticsSubscriptionDeadLetterQueueUrl: "EnableDurableAnalyticsSns", AnalyticsSubscriptionDeadLetterQueueArn: "EnableDurableAnalyticsSns",
    });
    assert.equal(outputs.match(/^  Analytics/gm).length, 8);
  });

  test("queues: encrypted, kept when the stack lets go of them, with failed events moved to a dead-letter queue", () => {
    for (const id of ["AnalyticsQueue", "AnalyticsDeadLetterQueue", "AnalyticsSubscriptionDeadLetterQueue"]) {
      assert.equal(resourceKey(id, "DeletionPolicy"), "RetainExceptOnCreate", id);
      assert.equal(resourceKey(id, "UpdateReplacePolicy"), "Retain", id);
      assert.equal(scalar(resource(id), "SqsManagedSseEnabled"), "true", id);
    }
    const queue = resource("AnalyticsQueue");
    assert.equal(scalar(queue, "VisibilityTimeout"), "!Ref AnalyticsQueueVisibilityTimeoutSeconds");
    assert.equal(scalar(queue, "deadLetterTargetArn"), "!GetAtt AnalyticsDeadLetterQueue.Arn");
    assert.equal(scalar(queue, "maxReceiveCount"), "!Ref AnalyticsQueueMaxReceiveCount");
  });

  test("SNS fan-out: a raw subscription with its own dead-letter queue, and only this topic may send", () => {
    const subscription = resource("AnalyticsTopicSubscription");
    for (const [key, value] of [["Protocol", "sqs"], ["RawMessageDelivery", "true"], ["TopicArn", "!Ref AnalyticsTopic"],
      ["Endpoint", "!GetAtt AnalyticsQueue.Arn"], ["deadLetterTargetArn", "!GetAtt AnalyticsSubscriptionDeadLetterQueue.Arn"]]) {
      assert.equal(scalar(subscription, key), value, key);
    }
    assert.deepEqual(listValues(subscription, /^    DependsOn:\s*$/), ["AnalyticsQueuePolicy", "AnalyticsSubscriptionDeadLetterQueuePolicy"]);
    for (const [id, queue] of [["AnalyticsQueuePolicy", "AnalyticsQueue"], ["AnalyticsSubscriptionDeadLetterQueuePolicy", "AnalyticsSubscriptionDeadLetterQueue"]]) {
      const policy = resource(id);
      assert.deepEqual(listValues(policy, /^      Queues:\s*$/), [`!Ref ${queue}`]);
      assert.equal(block(policy, /^        Statement:\s*$/).trimEnd(), [
        "          - Sid: AllowAnalyticsTopic",
        "            Effect: Allow",
        "            Principal:",
        "              Service: sns.amazonaws.com",
        "            Action: sqs:SendMessage",
        `            Resource: !GetAtt ${queue}.Arn`,
        "            Condition:",
        "              ArnEquals:",
        "                'aws:SourceArn': !Ref AnalyticsTopic",
        "              StringEquals:",
        "                'aws:SourceAccount': !Ref 'AWS::AccountId'",
      ].join("\n"), id);
    }
  });

  test("least privilege: each role gets only its own actions on its own resource, never a wildcard or an account-wide managed policy", () => {
    const code = stripComments(templateText);
    // A SAM `Events:` trigger would attach AWSLambdaSQSQueueExecutionRole, which can read every queue.
    assert.doesNotMatch(code, /AWSLambdaSQSQueueExecutionRole|ManagedPolicyArns|^\s+Policies:|^\s+Events:|SQSPollerPolicy|FullAccess/m);
    assert.doesNotMatch(code, /(?:Resource|Action|Principal):\s*['"]?\*|^\s*- ['"]?(?:\*|\w+:\*)/m);
    const statement = (id) => {
      const lines = block(resource(id), /^        Statement:\s*$/).trim().split("\n").map((l) => l.trim().replace(/^- (?=\w+: )/, ""));
      assert.equal(lines.filter((l) => l === "Effect: Allow").length, 1, `${id} has one statement`);
      return lines.filter((l) => l !== "Effect: Allow");
    };
    const roleOf = (id) => listValues(resource(id), /^      Roles:\s*$/);
    for (const [id, role, expected] of [
      ["ReaderAnalyticsSqsPolicy", "ReaderFunctionRole", ["Action: sqs:SendMessage", "Resource: !GetAtt AnalyticsQueue.Arn"]],
      ["ReaderAnalyticsSnsPolicy", "ReaderFunctionRole", ["Action: sns:Publish", "Resource: !Ref AnalyticsTopic"]],
      ["AnalyticsConsumerQueuePolicy", "AnalyticsConsumerFunctionRole",
        ["Action:", "- sqs:ReceiveMessage", "- sqs:DeleteMessage", "- sqs:GetQueueAttributes", "Resource: !GetAtt AnalyticsQueue.Arn"]],
      ["AnalyticsConsumerSecretPolicy", "AnalyticsConsumerFunctionRole", ["Action: secretsmanager:GetSecretValue", "Resource:",
        "- !If [UsePostHogSecret, !Ref AnalyticsPostHogTokenSecretArn, !Ref 'AWS::NoValue']",
        "- !If [UseCollectorSecret, !Ref AnalyticsCollectorTokenSecretArn, !Ref 'AWS::NoValue']"]],
    ]) {
      assert.deepEqual(statement(id), expected, id);
      assert.deepEqual(roleOf(id), [`!Ref ${role}`], id);
    }
    assert.deepEqual(resourceIds().filter((id) => resourceKey(id, "Type") === "AWS::IAM::Policy").length, 4);
  });

  test("sequencing: nothing publishes or polls before what it needs is in place", () => {
    assert.equal(resourceKey("ReaderAnalyticsSnsPolicy", "DependsOn"), "AnalyticsTopicSubscription");
    const mapping = resource("AnalyticsConsumerEventSourceMapping");
    assert.deepEqual(listValues(mapping, /^    DependsOn:\s*$/), ["AnalyticsConsumerQueuePolicy", "AnalyticsConsumerSecretPolicy", "AnalyticsConsumerLogGroup"]);
    assert.deepEqual(listValues(mapping, /^      FunctionResponseTypes:\s*$/), ["ReportBatchItemFailures"]);
    for (const [key, value] of [["FunctionName", "!Ref AnalyticsConsumerFunction"], ["EventSourceArn", "!GetAtt AnalyticsQueue.Arn"], ["BatchSize", "!Ref AnalyticsConsumerBatchSize"]]) {
      assert.equal(scalar(mapping, key), value);
    }
  });

  test("parameters.example.json is a clean parameter array with no secrets or real hosts", () => {
    const params = JSON.parse(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"));
    const map = Object.fromEntries(params.map((x) => [x.ParameterKey, x.ParameterValue]));
    for (const x of params) assert.deepEqual(Object.keys(x).sort(), ["ParameterKey", "ParameterValue"]);
    assert.equal(map.SiteOriginDomain, "origin.example.com");
    assert.equal(map.OriginPathPrefix, "");
    assert.equal(map.ExistingDistributionId, "");
    assert.ok(!("PublicPaths" in map), "PublicPaths is omitted so the rendered template's pinned Default always applies");
    assert.doesNotMatch(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"), /PublicPaths/);
    assert.equal(map.NodeRuntime, "nodejs22.x");
    assert.equal(map.OriginTimeoutMs, "5000");
    assert.equal(map.MaxResponseBytes, "4194304");
    assert.equal(map.SiteHostHeader, "origin");
    const declared = [...block(templateText, /^Parameters:\s*$/).matchAll(/^  (\w+):\s*$/gm)].map((m) => m[1]);
    for (const k of Object.keys(map)) assert.ok(declared.includes(k), `unknown parameter ${k}`);
    assert.doesNotMatch(JSON.stringify(params), /\b\d{12}\b|arn:|AKIA|ASIA|secret|password|token/i);
  });

  test("every parameters.example.json override is valid against the default AND a custom-path rendered template", async () => {
    const params = JSON.parse(readFileSync(path.join(ADAPTER_DIR, "parameters.example.json"), "utf8"));
    const dir = mkdtempSync(path.join(TMP, "marque-aws-params-"));
    try {
      const custom = await buildAwsPackage({ quiet: true, publicPaths: ["/", "/docs/api"], outDir: path.join(dir, "dist") });
      for (const [label, text] of [["default", templateText], ["custom", readFileSync(custom.template.path, "utf8")]]) {
        const problems = params.map((x) => parameterProblem(text, x.ParameterKey, x.ParameterValue)).filter(Boolean);
        assert.deepEqual(problems, [], `${label} template rejects sample overrides`);
        // Every parameter without a Default must be supplied by the sample.
        const declared = [...block(text, /^Parameters:\s*$/).matchAll(/^  (\w+):\s*$/gm)].map((m) => m[1]);
        for (const k of declared) {
          if (scalar(parameter(k, text), "Default") === undefined) assert.ok(params.some((x) => x.ParameterKey === k), `${label}: ${k} has no Default and no sample value`);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('offline custom build for ["/", "/docs/api"]: exact PathPatterns, matching PublicPaths, valid YAML, FunctionCode <= 10,240 bytes', async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-root-"));
    const custom = ["/", "/docs/api"];
    try {
      const r = await buildAwsPackage({ quiet: true, publicPaths: custom, outDir: path.join(dir, "dist") });
      const t = readFileSync(r.template.path, "utf8");
      assert.match(t, /^          - PathPattern: '\/'$/m);
      assert.match(t, /^          - PathPattern: '\/docs\/api'$/m);
      assert.deepEqual(templatePathPatterns(t), custom);
      const param = templatePublicPathsParameter(t);
      assert.equal(param.default, JSON.stringify(custom));
      assert.deepEqual(param.allowedValues, [JSON.stringify(custom)]);
      const code = readFileSync(r.cloudFrontFunction.path, "utf8");
      assert.ok(Buffer.byteLength(code) <= MAX_CLOUDFRONT_FUNCTION_BYTES);
      assert.equal(extractFunctionCode(t), code);
      assert.match(code, /var P=\{"\/":1,"\/docs\/api":1\};/);
      assertYamlStructure(t, custom, code);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("one command builds a consistent custom-path package (behaviors, PublicPaths, FunctionCode)", async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-custom-"));
    const custom = ["/custom-a", "/custom-b"];
    try {
      const r = await buildAwsPackage({ quiet: true, publicPaths: custom, outDir: path.join(dir, "dist") });
      const t = readFileSync(r.template.path, "utf8");
      const code = readFileSync(r.cloudFrontFunction.path, "utf8");
      assert.deepEqual(templatePathPatterns(t), custom);
      assert.equal(cacheBehaviorItems(t).length, 2);
      for (const item of cacheBehaviorItems(t)) {
        assert.deepEqual(behaviorIds(item), { allowedMethods: [...ALL_METHODS], cachePolicyId: MANAGED_CACHING_DISABLED_ID, originRequestPolicyId: MANAGED_ALL_VIEWER_EXCEPT_HOST_ID });
      }
      const param = templatePublicPathsParameter(t);
      assert.equal(param.default, JSON.stringify(custom));
      assert.deepEqual(param.allowedValues, [JSON.stringify(custom)]);
      assert.ok(Buffer.byteLength(code) <= MAX_CLOUDFRONT_FUNCTION_BYTES);
      assert.equal(extractFunctionCode(t), code);
      assert.equal(code, generateCloudFrontViewerRequestCode({ publicPaths: custom }));
      assert.match(code, /"\/custom-a":1/);
      assert.doesNotMatch(code, /"\/pricing"/);
      assert.equal(r.zip.sha256, build.zip.sha256, "the Lambda zip does not depend on the paths (env config)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Fresh extraction outside the checkout
// ---------------------------------------------------------------------------

describe("4. marque-lambda.zip extracted into a fresh temp dir outside the checkout", () => {
  test("the temp dir is outside the repository", () => {
    assert.ok(extractDir.startsWith(TMP + path.sep), extractDir);
    const rel = path.relative(REPO_ROOT, extractDir);
    assert.ok(rel.startsWith("..") || path.isAbsolute(rel), `extract dir ${extractDir} must not be inside ${REPO_ROOT}`);
  });

  test("zip root: handler.mjs (Handler: handler.handler), package.json, LICENSE, core/*.mjs, analytics/*.mjs, cache/*.mjs only", () => {
    assert.deepEqual(listFilesRecursive(extractDir), EXPECTED_BUNDLE);
    assert.ok(!listFilesRecursive(extractDir).some((f) => /\.test\.mjs$|README|scripts\//.test(f)), "no tests, docs or scripts");
    const pkg = JSON.parse(readFileSync(path.join(extractDir, "package.json"), "utf8"));
    assert.deepEqual(pkg, LAMBDA_PACKAGE_JSON);
    assert.equal(pkg.license, SPDX);
    assert.equal(Buffer.compare(readFileSync(path.join(extractDir, "LICENSE")), REPO_LICENSE_BYTES), 0,
      "extracted LICENSE equals repo root LICENSE byte-for-byte");
    const [file, exportName] = templateText.match(/Handler: (\S+)/)[1].split(".");
    assert.ok(existsSync(path.join(extractDir, `${file}.mjs`)));
    assert.equal(typeof extracted[exportName], "function");
    assert.equal(typeof extracted.createHandler, "function");
  });

  test("every module the extracted handler loads resolves inside the temp dir (fresh process, resolve hook)", () => {
    const { result, seen } = runExtracted(extractDir, `
      const mod = await load("handler.mjs");
      const core = await load("core/index.mjs");
      return {
        sameCore: mod.defaultCore.optimize === core.optimize && mod.isReader === core.isReader,
        exports: Object.keys(mod).sort(),
      };`);
    const out = { ...result, seen };
    const root = pathToFileURL(extractDir + path.sep).href;
    const fileUrls = out.seen.map((s) => s.url).filter((u) => u.startsWith("file:"));
    const modules = new Set(fileUrls);
    assert.equal(modules.size, READER_COLD_START.length, `expected the handler and each core and analytics module it imports, saw ${[...modules].join(", ")}`);
    for (const u of fileUrls) assert.ok(u.startsWith(root), `module resolved outside the extract dir: ${u}`);
    for (const u of out.seen.map((s) => s.url)) assert.ok(u.startsWith("file:") || u.startsWith("node:"), u);
    assert.ok(!JSON.stringify(out.seen).includes(REPO_ROOT), "no reference back into the checkout");
    assert.ok(out.seen.some((s) => s.specifier === "#marque/core" && s.url === `${root}core/index.mjs`));
    assert.ok(out.seen.some((s) => s.specifier === "#marque/core/policy" && s.url === `${root}core/policy.mjs`));
    assert.ok(out.seen.some((s) => s.specifier === "#marque/analytics" && s.url === `${root}analytics/index.mjs`));
    assert.ok(!out.seen.some((s) => /cache/.test(s.specifier) || s.url.startsWith(`${root}cache/`)), "the page cache is off");
    // analytics/ imports ../core/ inside the bundle; only ../../ would leave it.
    assert.ok(!out.seen.some((s) => s.specifier.startsWith("../../")), "checkout fallback never attempted");
    assert.equal(out.sameCore, true);
    assert.ok(out.exports.includes("handler") && out.exports.includes("createHandler"));
    assert.ok(!modules.has(`${root}analytics/queue.mjs`) && !modules.has(`${root}analytics/aws.mjs`), "durable analytics is off");
  });

  // Posts each resolved URL, or the specifier if it does not resolve. Its thread answers "flush" after every earlier post.
  const RESOLVE_LOG_HOOK = `
    let port;
    export function initialize(data) {
      port = data;
      port.on("message", () => port.postMessage("flushed"));
      port.unref();
    }
    export async function resolve(specifier, context, next) {
      let url = specifier;
      try {
        const resolved = await next(specifier, context);
        url = resolved.url;
        return resolved;
      } finally {
        port.postMessage({ specifier, url });
      }
    }`;

  /** Run `body` in a fresh process and return `{ result, seen, files }`: what it returns, every `{ specifier, url }` it resolved, and the files loaded. `hook` is one more register() module, for a stand-in SDK. */
  function runExtracted(dir, body, { hook = "", nodeOptions = [] } = {}) {
    const run = spawnSync(process.execPath, [...nodeOptions, "--input-type=module", "-e", `
      import { register } from "node:module"; // the synchronous hooks API is missing from Node 22.0.0
      import { MessageChannel } from "node:worker_threads";
      const seen = [];
      const { port1, port2 } = new MessageChannel();
      register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(RESOLVE_LOG_HOOK)}`)}, { data: port2, transferList: [port2] });
      ${hook && `register(${JSON.stringify(hook)}); // last, so it answers before the log sees the name`}
      const load = (file) => import(process.env.MARQUE_EXTRACTED_ROOT + file);
      const result = await (async () => { ${body} })();
      await new Promise((resolve) => {
        port1.on("message", (message) => (message === "flushed" ? resolve() : seen.push(message)));
        port1.postMessage("flush");
      });
      port1.close();
      process.stdout.write(JSON.stringify({ result, seen }));`], {
      cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, MARQUE_EXTRACTED_ROOT: pathToFileURL(dir + path.sep).href },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(REPO_ROOT), "no reference back into the checkout");
    const out = JSON.parse(run.stdout);
    const root = pathToFileURL(dir + path.sep).href;
    const files = new Set(out.seen.map((s) => s.url).filter((u) => !u.startsWith("node:") && u !== hook).map((u) => {
      assert.ok(u.startsWith(root), `resolved outside the extracted zip: ${u}`); // an @aws-sdk/* name, too
      return u.slice(root.length);
    }));
    return { ...out, files: [...files].sort() };
  }

  const CACHE_FILES = ["cache/front.mjs", "cache/index.mjs", "cache/memory.mjs", "cache/policy.mjs"];
  const READER_COLD_START = EXPECTED_BUNDLE.filter((f) => f.endsWith(".mjs") && !/(queue|aws)\.mjs$/.test(f) && !CACHE_FILES.includes(f));
  const serve = (durableAnalytics) => `
    const { createHandler } = await load("handler.mjs");
    const sent = [];
    const handler = createHandler({
      originBaseUrl: ${JSON.stringify(ORIGIN_URL)}, paths: ["/pricing"], durableAnalytics: ${durableAnalytics},
      fetch: async () => new Response("<!doctype html><title>t</title><main><p>" + "text ".repeat(200) + "</p></main><script></script>", { headers: { "content-type": "text/html" } }),
    });
    const { statusCode } = await handler(${JSON.stringify(createOacSignedEvent({ rawPath: "/pricing", userAgent: READER_UA }))});
    return { statusCode, sent };`;

  test("the reader loads the queue modules only with durable analytics on, and then from inside the zip", () => {
    assert.equal(READER_COLD_START.length, 14);
    const off = runExtracted(extractDir, serve("undefined"));
    assert.deepEqual([off.result, off.files], [{ statusCode: 200, sent: [] }, READER_COLD_START]);

    const on = runExtracted(extractDir, serve(`{
      queueUrl: "https://sqs.us-east-1.amazonaws.com/123456789012/marque", sendMessage: async (params) => { sent.push(params); return { MessageId: "1" }; },
    }`));
    assert.equal(on.result.statusCode, 200);
    assert.equal(JSON.parse(on.result.sent[0].MessageBody).schema, "marque.queue.v1");
    assert.deepEqual(on.files, [...READER_COLD_START, "analytics/aws.mjs", "analytics/queue.mjs"].sort());
  });

  test("the reader loads the page cache only when it is turned on, and then from inside the zip, with and without require() of ES modules", () => {
    const ask = (handlerOf) => `
      Object.assign(process.env, { MARQUE_ORIGIN_BASE_URL: ${JSON.stringify(ORIGIN_URL)}, MARQUE_PUBLIC_PATHS: "/pricing" });
      let fetches = 0;
      const fetch = globalThis.fetch = async () => { fetches++; return new Response("<!doctype html><title>t</title><style>" + ".a{margin:0}".repeat(200) + "</style><main><p>" + "text ".repeat(200) + "</p></main>", { headers: { "content-type": "text/html", "cache-control": "public, max-age=60", etag: '"v1"' } }); };
      const mod = await load("handler.mjs");
      const handler = ${handlerOf};
      const event = ${JSON.stringify(createOacSignedEvent({ rawPath: "/pricing", userAgent: READER_UA }))};
      const responses = [...await Promise.all([handler(event), handler(event)]), await handler(event)];
      return { statuses: responses.map((res) => res.statusCode), isCompact: !/<style>/.test(responses[2].body), fetches };`;
    const inCode = (cache) => ask(`mod.createHandler({ originBaseUrl: process.env.MARQUE_ORIGIN_BASE_URL, paths: ["/pricing"], fetch, cache: ${cache} })`);
    const fromEnv = (value) => ask(`(process.env.MARQUE_CACHE = ${JSON.stringify(value)}, mod.handler)`);
    const served = (fetches) => ({ statuses: [200, 200, 200], isCompact: true, fetches });

    // Lambda can run Node.js with this option.
    const nodeOptions = ["--no-experimental-require-module"];
    for (const body of [inCode("undefined"), inCode("false"), fromEnv(""), fromEnv("false")]) {
      const { result, files } = runExtracted(extractDir, body, { nodeOptions });
      assert.deepEqual([result, files], [served(3), READER_COLD_START]);
    }
    for (const body of [inCode("true"), fromEnv("true")]) {
      const { result, files, seen } = runExtracted(extractDir, body, { nodeOptions });
      assert.deepEqual([result, files], [served(1), [...READER_COLD_START, ...CACHE_FILES].sort()]);
      assert.ok(seen.some(({ specifier, url }) => specifier === "#marque/cache" && url === pathToFileURL(path.join(extractDir, "cache", "index.mjs")).href));
      assert.ok(!seen.some(({ specifier }) => specifier.startsWith("../../")), "the checkout fallback is never tried");
    }

    // The hooks above do not see require(). These do, where Node.js has them.
    if (typeof nodeModule.registerHooks !== "function") return;
    const cacheFilesOf = (body) => {
      const { result } = runExtracted(extractDir, `
        const { registerHooks } = await import("node:module");
        const urls = new Set();
        registerHooks({ resolve(specifier, context, next) { const resolved = next(specifier, context); urls.add(resolved.url); return resolved; } });
        const result = await (async () => { ${body} })();
        return { result, urls: [...urls].filter((url) => !url.startsWith("node:")) };`);
      const root = pathToFileURL(extractDir + path.sep).href;
      for (const url of result.urls) assert.ok(url.startsWith(root), `resolved outside the extracted zip: ${url}`);
      return [result.result, result.urls.map((url) => url.slice(root.length)).filter((file) => file.startsWith("cache/")).sort()];
    };
    for (const body of [inCode("undefined"), fromEnv("false")]) assert.deepEqual(cacheFilesOf(body), [served(3), []]);
    for (const body of [inCode("true"), fromEnv("true")]) assert.deepEqual(cacheFilesOf(body), [served(1), CACHE_FILES]);
  });

  test("the extracted consumer delivers with nothing from outside its zip", () => {
    assert.ok(consumerExtractDir.startsWith(TMP + path.sep) && consumerExtractDir !== extractDir);
    assert.deepEqual(listFilesRecursive(consumerExtractDir), EXPECTED_CONSUMER_BUNDLE);
    assert.equal(Buffer.compare(readFileSync(path.join(consumerExtractDir, "LICENSE")), REPO_LICENSE_BYTES), 0);
    const { result, files } = runExtracted(consumerExtractDir, `
      const { createConsumerHandler, handler } = await load("consumer.mjs");
      const { createQueueEnvelope, serializeQueueEnvelope } = await load("analytics/queue.mjs");
      const event = { schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "test", adapter: "aws", page: "/pricing",
        reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 2, htmlBytesAfter: 1 };
      const body = serializeQueueEnvelope(createQueueEnvelope(event, { idempotencyKey: "stored-key-1" }));
      const keys = [];
      const consume = createConsumerHandler({
        collectorUrl: "https://collector.example/v1/events", token: "token",
        fetch: async (_, { headers }) => { keys.push(headers["Idempotency-Key"]); return new Response(null, { status: 201, headers: { "Idempotency-Key": keys[0] } }); },
      });
      return { keys, response: await consume({ Records: [{ messageId: "m1", receiptHandle: "r1", body }] }), entrypoint: typeof handler };`);
    assert.deepEqual(result, { keys: ["stored-key-1"], response: { batchItemFailures: [] }, entrypoint: "function" });
    assert.deepEqual(files, EXPECTED_CONSUMER_BUNDLE.filter((f) => f.endsWith(".mjs") && files.includes(f)));
    for (const needed of ["consumer.mjs", "analytics/http.mjs", "analytics/queue.mjs", "analytics/aws.mjs"]) assert.ok(files.includes(needed), needed);
    assert.ok(!files.includes("analytics/posthog.mjs"), "a destination nobody chose is never loaded");
    const [file, exportName] = scalar(resource("AnalyticsConsumerFunction"), "Handler").split(".");
    assert.deepEqual([`${file}.mjs`, exportName], ["consumer.mjs", "handler"]);
  });

  test("the extracted consumer loads PostHog only when it is the destination, and then from inside the zip", () => {
    // Lambda's own SDK.
    const sdk = "export class GetSecretValueCommand { constructor(input) { this.input = input; } } export class SecretsManagerClient { async send({ input }) { return { SecretString: globalThis.secrets[input.SecretId] }; } }";
    const hook = `data:text/javascript,${encodeURIComponent(`export const resolve = async (specifier, context, next) => (specifier === "@aws-sdk/client-secrets-manager"
      ? { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(sdk)}`)}, format: "module", shortCircuit: true } : next(specifier, context));`)}`;
    const arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:marque/token-AbCdEf";
    const coldStart = (env) => runExtracted(consumerExtractDir, `
      Object.assign(process.env, ${JSON.stringify(env)});
      globalThis.secrets = { ${JSON.stringify(arn)}: "phc_project" };
      const sent = [];
      globalThis.fetch = async (url, { headers, body }) => {
        sent.push([String(url), JSON.parse(body).event ?? "marque.response.v1"]);
        return Response.json({ status: "Ok" }, { headers: { "Idempotency-Key": headers["Idempotency-Key"] ?? "none" } });
      };
      const { handler } = await load("consumer.mjs");
      const { createQueueEnvelope, serializeQueueEnvelope } = await load("analytics/queue.mjs");
      const event = { schema: "marque.response.v1", ts: "2026-12-21T17:51:16Z", environment: "test", adapter: "aws", page: "/pricing",
        reader: "Claude-User", result: "compact", reason: "optimized", htmlBytesBefore: 2, htmlBytesAfter: 1 };
      const body = serializeQueueEnvelope(createQueueEnvelope(event, { idempotencyKey: "stored-key-1" }));
      return { sent, response: await handler({ Records: [{ messageId: "m1", receiptHandle: "r1", body }] }, { getRemainingTimeInMillis: () => 30000 }) };`, { hook });
    const delivered = (...sent) => ({ sent: [sent], response: { batchItemFailures: [] } });
    // As the template sets them: the other destination's variables exist, and are empty.
    const unset = { MARQUE_ANALYTICS_COLLECTOR_URL: "", MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN: "", MARQUE_ANALYTICS_POSTHOG_HOST: "", MARQUE_ANALYTICS_POSTHOG_SITE_ID: "", MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN: "" };
    const collector = coldStart({ ...unset, MARQUE_ANALYTICS_DESTINATION: "collector", MARQUE_ANALYTICS_COLLECTOR_URL: "https://collector.example/v1/events", MARQUE_ANALYTICS_COLLECTOR_TOKEN_SECRET_ARN: arn });
    assert.deepEqual(collector.result, delivered("https://collector.example/v1/events", "marque.response.v1"));
    assert.ok(!collector.files.includes("analytics/posthog.mjs"));
    const posthog = coldStart({ ...unset, MARQUE_ANALYTICS_DESTINATION: "posthog", MARQUE_ANALYTICS_POSTHOG_HOST: "https://us.i.posthog.com", MARQUE_ANALYTICS_POSTHOG_SITE_ID: "example.com", MARQUE_ANALYTICS_POSTHOG_TOKEN_SECRET_ARN: arn });
    assert.deepEqual(posthog.result, delivered("https://us.i.posthog.com/i/v0/e/", "marque_reader_response"));
    assert.deepEqual(posthog.files, [...collector.files, "analytics/posthog.mjs"].sort());
    assert.ok(!posthog.seen.some(({ specifier }) => specifier.startsWith("../../")), "the checkout fallback is never tried");
  });

  test("action exposures, isolated end to end: extracted reader, its stdout and its queue, extracted consumer, collector", async () => {
    const { bundled, extractDir: readerDir } = await buildsWithActions();
    const consumerDir = extractZip(bundled.consumer.zip.path);
    const QUEUE_URL = "https://sqs.us-east-1.amazonaws.com/123456789012/marque";
    const SITE = "https://www.example.com";
    const env = {
      MARQUE_ORIGIN_BASE_URL: "https://origin.internal.example", MARQUE_PUBLIC_PATHS: JSON.stringify([ACTIONS_PAGE]), MARQUE_SITE_ORIGIN: SITE,
      MARQUE_ACTIONS_ENABLED: "true", MARQUE_MARKDOWN: "true", MARQUE_FETCH_HTML_FOR_ACTIONS: "true", MARQUE_ANALYTICS_JSON: "true",
      MARQUE_ANALYTICS_DURABLE_MODE: "sqs", MARQUE_ANALYTICS_SQS_QUEUE_URL: QUEUE_URL, MARQUE_ACTION_IDS: JSON.stringify({ [ACTION_ENDPOINT]: "check_stock" }),
    };
    const page = `<!doctype html><html lang="en"><head><title>Products</title><style>${".card{margin:0 auto;padding:24px}".repeat(80)}</style></head><body><main><h1>Products</h1>` +
      `<p>We make office furniture and stock it in several stores.</p><ul class="product-list">${"<li class=\"product-list__item product-list__item--card\"><span>Standing desk</span></li>".repeat(6)}</ul></main><script src="/app.js"></script></body></html>`;
    const requests = ["text/html", "text/markdown, text/html;q=0.9"].map((accept) => createOacSignedEvent({ rawPath: ACTIONS_PAGE, userAgent: READER_UA, headers: { accept } }));
    const sdk = "export class SQSClient { async send({ input }) { globalThis.sent.push(input); return { MessageId: 'm-' + globalThis.sent.length }; } } export class SendMessageCommand { constructor(input) { this.input = input; } }";
    // Lambda's own SDK.
    const hook = `data:text/javascript,${encodeURIComponent(`export const resolve = async (specifier, context, next) => (specifier === "@aws-sdk/client-sqs"
      ? { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(sdk)}`)}, format: "module", shortCircuit: true } : next(specifier, context));`)}`;
    const read = runExtracted(readerDir, `
      Object.assign(process.env, ${JSON.stringify(env)});
      globalThis.sent = [];
      const asked = [];
      globalThis.fetch = async (url, init) => {
        asked.push(new Headers(init.headers).get("accept"));
        const own = asked.at(-1).includes("text/markdown");
        return new Response(own ? "# Products" : ${JSON.stringify(page)}, { headers: { "content-type": own ? "text/markdown" : "text/html; charset=utf-8", "cache-control": "public, max-age=60", vary: "Accept" } });
      };
      const { handler } = await load("handler.mjs");
      const lines = [];
      const write = process.stdout.write;
      process.stdout.write = (chunk) => { lines.push(chunk); return true; };
      const responses = [];
      try { for (const event of ${JSON.stringify(requests)}) responses.push(await handler(event, { getRemainingTimeInMillis: () => 9000 })); } finally { process.stdout.write = write; }
      return { asked, lines, responses, sent: globalThis.sent };`, { hook });
    const { asked, lines, responses, sent } = read.result;
    assert.deepEqual(read.files, [...READER_COLD_START, "analytics/aws.mjs", "analytics/queue.mjs"].sort(), "from the zip alone");
    assert.deepEqual(asked, ["text/html", "text/html"]);
    assert.deepEqual(responses.map(({ statusCode, headers }) => [statusCode, headers["content-type"]]), [[200, "text/html; charset=utf-8"], [200, "text/markdown; charset=utf-8"]]);
    for (const { body } of responses) assert.ok(body.includes(ACTION_ENDPOINT));

    const events = lines.map((line) => { assert.match(line, /^\{.*\}\n$/); return JSON.parse(line); });
    assert.deepEqual(events.map(({ schema, format, metrics }) => [schema, format ?? metrics?.format]), [
      ["marque.response.v1", "html"], ["marque.action.v1", "html"], ["marque.response.v1", "markdown"], ["marque.action.v1", "markdown"],
    ]);
    for (const event of events) assert.deepEqual(validateAnalyticsEvent(event), { ok: true });
    for (const i of [1, 3]) {
      const { ts, format } = events[i];
      assert.deepEqual(events[i], { schema: "marque.action.v1", ts: events[i - 1].ts, environment: "production", adapter: "aws", page: ACTIONS_PAGE, action: "check_stock", stage: "exposure", reader: events[0].reader, format, outcome: null }, ts);
    }
    assert.ok(sent.every(({ QueueUrl }) => QueueUrl === QUEUE_URL));
    assert.deepEqual(sent.map(({ MessageBody }) => JSON.parse(MessageBody).event), events);
    assert.doesNotMatch(JSON.stringify([lines, sent.map(({ MessageBody }) => JSON.parse(MessageBody).event)]), /\/api\/|https?:|sku|store/);

    const Records = sent.map(({ MessageBody }, i) => ({ messageId: `m-${i}`, receiptHandle: `r-${i}`, body: MessageBody, attributes: { ApproximateReceiveCount: "1" } }));
    const delivered = runExtracted(consumerDir, `
      const { createConsumerHandler } = await load("consumer.mjs");
      const received = [];
      const consume = createConsumerHandler({
        collectorUrl: "https://collector.example/v1/events", token: "token",
        fetch: async (url, { headers, body }) => {
          const key = headers["Idempotency-Key"];
          received.push({ url: String(url), key, event: JSON.parse(body) });
          return new Response(null, { status: 201, headers: { "Idempotency-Key": key } });
        },
      });
      return { response: await consume({ Records: ${JSON.stringify(Records)} }), received };`).result;
    assert.deepEqual(delivered.response, { batchItemFailures: [] });
    const byKey = new Map(delivered.received.map(({ key, event }) => [key, event]));
    assert.equal(byKey.size, 4);
    assert.ok(delivered.received.every(({ url }) => url === "https://collector.example/v1/events"));
    for (const { MessageBody } of sent) {
      const { idempotencyKey, event } = JSON.parse(MessageBody);
      assert.deepEqual(byKey.get(idempotencyKey), event);
    }
  });

  test("in this process too, the extracted handler uses the extracted core, not the repo core", async () => {
    const extractedCore = await import(pathToFileURL(path.join(extractDir, "core", "index.mjs")).href);
    assert.equal(extracted.defaultCore.optimize, extractedCore.optimize);
    assert.notEqual(extracted.defaultCore.optimize, repoCore.optimize);
  });

  test("the Layer 2 contract suite passes against the extracted handler.mjs", () => {
    const env = { ...process.env, MARQUE_LAMBDA_URL_V2_SUBJECT: path.join(extractDir, "handler.mjs") };
    delete env.NODE_TEST_CONTEXT; // run as an independent test process, not a child of this runner
    const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", path.join(ADAPTER_DIR, "lambda-url-v2.contract.test.mjs")], {
      cwd: ADAPTER_DIR, encoding: "utf8", env,
    });
    assert.equal(run.status, 0, run.stdout.slice(-3000) + run.stderr);
    assert.match(run.stdout, /^# fail 0$/m);
    assert.match(run.stdout, /^# pass [1-9]\d*$/m);
  });

  test("the extracted handler serves the real core's Markdown with the public origin, never the backend or the Function URL", async () => {
    const PUBLIC = "https://www.kestrel.example";
    const BACKEND = "https://origin.kestrel.example";
    // Kestrel names its canonical URL. Without it, the source line is the handler's own URL for the page.
    const kestrel = createOriginHandlerFetch(async (request) => {
      const response = await fetchOrigin(new Request(request.url.replace(BACKEND, ORIGIN_URL), request));
      const html = await response.text();
      const body = html.replace(/<link rel="canonical"[^>]*>/, "");
      assert.notEqual(body, html);
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      return new Response(body, { status: response.status, headers });
    });
    const handler = extracted.createHandler({ originBaseUrl: BACKEND, siteOrigin: PUBLIC, paths: ENROLLED_PATHS, markdown: true, fetch: kestrel });
    const LINKS = { "/pricing": `[migration guide](${PUBLIC}/guides/migration)`, "/guides/migration": `[pricing page](${PUBLIC}/pricing)` };
    for (const rawPath of ENROLLED_PATHS) {
      const ask = async (accept) => assertValidLambdaUrlV2Response(await handler(createOacSignedEvent({ rawPath, userAgent: READER_UA, headers: { accept, "x-forwarded-host": "evil.example" } })));
      const varies = (res) => { for (const name of ["User-Agent", "Accept"]) assert.ok(res.headers.vary.split(", ").includes(name), res.headers.vary); };
      const res = await ask("text/markdown");
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["content-type"], "text/markdown; charset=utf-8");
      assert.equal(res.headers["cache-control"], "private, no-store");
      varies(res);
      assert.ok(res.body.startsWith(`Source: ${PUBLIC}${rawPath}\n\n# `), res.body);
      assert.ok(res.body.includes(LINKS[rawPath]), res.body);
      assert.doesNotMatch(JSON.stringify(res), /origin\.kestrel\.example|lambda-url|evil\.example/);
      assertCleanOriginFetch(kestrel.calls.at(-1), { expectedUrl: `${BACKEND}${rawPath}` });

      const html = await ask("text/html");
      assert.match(html.headers["content-type"], /^text\/html/);
      varies(html);
      assert.ok(res.body.length < html.body.length);
    }
    assert.throws(() => extracted.createHandler({ originBaseUrl: BACKEND, paths: ENROLLED_PATHS, markdown: true }), /siteOrigin is required when markdown is true/);
  });

  test("handler(event) configured through env vars optimizes Kestrel and refuses calls without IAM identity", async () => {
    const keys = ["MARQUE_ORIGIN_BASE_URL", "MARQUE_PUBLIC_PATHS", "MARQUE_ORIGIN_TIMEOUT_MS", "MARQUE_MAX_RESPONSE_BYTES", "MARQUE_REQUIRE_SERVICE_AUTH"];
    const savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    const kestrel = createOriginHandlerFetch(fetchOrigin);
    globalThis.fetch = (url, init) => {
      assert.ok(String(url).startsWith(`${ORIGIN_URL}/`), `unexpected outbound URL ${url}`);
      return kestrel(url, init);
    };
    try {
      Object.assign(process.env, {
        MARQUE_ORIGIN_BASE_URL: ORIGIN_URL,
        MARQUE_PUBLIC_PATHS: JSON.stringify(ENROLLED_PATHS),
        MARQUE_ORIGIN_TIMEOUT_MS: "5000",
        MARQUE_MAX_RESPONSE_BYTES: "4194304",
        MARQUE_REQUIRE_SERVICE_AUTH: "true",
      });
      const res = assertValidLambdaUrlV2Response(await extracted.handler(createOacSignedEvent({ rawPath: "/pricing", userAgent: READER_UA })));
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers["cache-control"], "private, no-store");
      assert.equal(res.body, await coreOptimized("/pricing"));
      assert.equal(kestrel.calls.length, 1);
      assertCleanOriginFetch(kestrel.calls[0], { expectedUrl: `${ORIGIN_URL}/pricing` });

      const unsigned = await extracted.handler(createOacSignedEvent({ rawPath: "/pricing", iam: {} }));
      assert.equal(unsigned.statusCode, 403, "MARQUE_REQUIRE_SERVICE_AUTH=true refuses calls without an IAM identity");
      assert.equal(kestrel.calls.length, 1);
    } finally {
      globalThis.fetch = savedFetch;
      for (const k of keys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
    }
  });
});

describe("4b. response analytics from the extracted zip", () => {
  const PAGE = "<!doctype html><html><head><title>Pricing</title><style>p{color:red}</style></head><body><main><h1>Pricing</h1>" +
    `<p>${"Starter is $19 per seat. ".repeat(20)}</p></main><script src="/CANARY.js"></script></body></html>`;
  const page = (over = {}) => ({ status: 200, body: PAGE, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" }, ...over });
  const event = (options = {}) => createOacSignedEvent({ rawPath: "/pricing", userAgent: `${READER_UA} CANARY-ua`, ...options });

  /** [event, origin response (null = network error)] in the order they are invoked. */
  const INVOCATIONS = [
    [event(), page()],
    [event({ userAgent: READER_USER_AGENTS["ChatGPT-User"] }), page()],
    [event({ rawPath: "/guides/migration" }), page({ headers: { "content-type": "text/html", "cache-control": "private" } })],
    [event({ rawQueryString: "email=CANARY%40x.example" }), page()],
    [event(), page({ status: 503, body: "CANARY" })],
    [event(), null],
    // Generate the same oversized body at the mock origin. Serializing all
    // the quotes would push 7 MB through spawnSync's stdin pipe.
    [event(), page({ body: '"', copies: 3_500_000 })],
    // Never counted.
    [event({ method: "HEAD" }), page()],
    [event({ userAgent: BROWSER_UA }), page()],
    [event({ rawPath: "/account" }), page()],
    [event({ iam: {} }), page()],
  ];

  /** Invoke the extracted handler in a fresh process, with only `env` set, and return its raw output. */
  function invokeExtracted(env) {
    const script = `
      import { readFileSync } from "node:fs";
      // Like Lambda's runtime in Text log format: console output is prefixed, raw stdout is not.
      for (const level of ["log", "info", "debug", "warn", "error"]) {
        console[level] = (...a) => process.stdout.write(["2026-01-01T00:00:00.000Z", "CANARY-request-id", level, ...a].join("\\t") + "\\n");
      }
      const { handler } = await import(process.env.MARQUE_EXTRACTED_HANDLER_URL);
      const statuses = [];
      for (const [event, origin] of JSON.parse(readFileSync(0, "utf8"))) {
        globalThis.fetch = async () => {
          if (!origin) throw new TypeError("connect CANARY-host");
          const body = origin.copies ? origin.body.repeat(origin.copies) : origin.body;
          return new Response(body, { status: origin.status, headers: origin.headers });
        };
        statuses.push((await handler(event)).statusCode);
      }
      process.stderr.write(JSON.stringify(statuses));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: extractDir,
      encoding: "utf8",
      input: JSON.stringify(INVOCATIONS),
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        MARQUE_EXTRACTED_HANDLER_URL: pathToFileURL(path.join(extractDir, "handler.mjs")).href,
        MARQUE_ORIGIN_BASE_URL: ORIGIN_URL,
        MARQUE_PUBLIC_PATHS: JSON.stringify(["/pricing", "/guides/migration"]),
        MARQUE_REQUIRE_SERVICE_AUTH: "true",
        ...env,
      },
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stderr), [200, 200, 200, 200, 503, 502, 502, 200, 200, 404, 403]);
    return run.stdout;
  }

  test("off by default: the template's default values write nothing to stdout", () => {
    assert.equal(invokeExtracted({}), "");
    assert.equal(invokeExtracted({ MARQUE_ANALYTICS_JSON: "false", MARQUE_ANALYTICS_ENV: "production", MARQUE_ANALYTICS_PAGE_ALIASES: "" }), "");
  });

  test("MARQUE_METRICS=true adds the runtime's region and a measured time to those lines, and nothing alone", () => {
    assert.equal(invokeExtracted({ MARQUE_METRICS: "true", AWS_REGION: "eu-central-1" }), "");
    const stdout = invokeExtracted({ MARQUE_METRICS: "true", MARQUE_ANALYTICS_JSON: "true", AWS_REGION: "eu-central-1" });
    const metrics = stdout.trim().split("\n").map((line) => parseEventLine(line).metrics);
    assert.equal(metrics.length, 7);
    assert.deepEqual([...new Set(metrics.map((m) => m.region))], ["eu-central-1"]);
    assert.deepEqual(metrics.map((m) => m.format), ["html", "html", null, null, null, null, null]);
    // The last page is over core's size limit, so core stopped reading it and did no work on it.
    assert.deepEqual(metrics.map((m) => m.processingUs > 0), [true, true, false, false, false, false, false]);
    assert.deepEqual(metrics.slice(2).map((m) => m.processingUs), [null, null, null, null, null]);
  });

  test("MARQUE_ANALYTICS_JSON=true: stdout is bare marque.response.v1 JSONL that marque report aggregates", () => {
    const stdout = invokeExtracted({ MARQUE_ANALYTICS_JSON: "true", MARQUE_ANALYTICS_PAGE_ALIASES: '{"/guides/migration":"migration-guide"}' });
    assert.ok(stdout.endsWith("\n"));
    assert.doesNotMatch(stdout, /CANARY|kestrel|https?:|@|AROA/i);
    const events = stdout.slice(0, -1).split("\n").map((line) => { const e = parseEventLine(line); assert.ok(e, line); return e; });
    assert.deepEqual(events.map((e) => `${e.page} ${e.reader} ${e.result}/${e.reason}`), [
      "/pricing Claude-User compact/optimized",
      "/pricing ChatGPT-User compact/optimized",
      "migration-guide Claude-User original/cache_control_forbidden",
      "/pricing Claude-User original/query_string",
      "/pricing Claude-User error/upstream_5xx",
      "/pricing Claude-User error/upstream_error",
      "/pricing Claude-User error/too_large",
    ]);

    const report = spawnSync(process.execPath, [path.join(REPO_ROOT, "cli", "report.mjs"), "--json"], { input: stdout, encoding: "utf8" });
    assert.equal(report.status, 0, report.stderr);
    const { input, totals, byPage } = JSON.parse(report.stdout);
    assert.deepEqual([input.validEvents, input.invalidLines, input.countedEvents], [7, 0, 7]);
    assert.deepEqual([totals.compact, totals.original, totals.errors, totals.compactShare], [2, 2, 3, 0.5]);
    assert.equal(totals.bytes.before, 2 * Buffer.byteLength(PAGE));
    assert.ok(totals.bytes.saved > 0);
    assert.deepEqual(totals.reasons.error, { too_large: 1, upstream_5xx: 1, upstream_error: 1 });
    assert.deepEqual(byPage.map((row) => row.page).sort(), ["/pricing", "migration-guide"]);
  });
});

// ---------------------------------------------------------------------------
// 5. Viewer -> CloudFront JS 2.0 -> template policies -> OAC -> extracted Lambda -> Kestrel
// ---------------------------------------------------------------------------

/** What real core does to the real Kestrel page for a reader (expected Lambda body). */
async function coreOptimized(route, headers = {}) {
  const req = new Request(ORIGIN_URL + route, { headers: { "user-agent": READER_UA, ...headers } });
  const res = await repoCore.optimize(req, await fetchOrigin(req), ENROLLED_PATHS);
  assert.equal(res.headers.get("cache-control"), "private, no-store", "core rewrote the page");
  return res.text();
}

async function kestrelDirect(route, init = {}, site = fetchOrigin) {
  const res = await site(new Request(ORIGIN_URL + route, init));
  const headers = {};
  for (const [k, v] of res.headers) headers[k] = v;
  return { status: res.status, headers, body: await res.text() };
}

function flatHeaders(cfHeaders = {}) {
  const out = {};
  for (const [k, v] of Object.entries(cfHeaders)) {
    out[k] = v && v.multiValue ? v.multiValue.map((m) => m.value).join(",") : String(v?.value ?? "");
  }
  return out;
}

function canonicalQuery(qs) {
  return Object.keys(qs || {}).sort().map((k) => `${k}=${qs[k].value ?? ""}`).join("&");
}

/** CloudFront origin request -> Lambda Function URL payload 2.0 event (AWS_IAM delivery). */
function toLambdaUrlEvent(invocation) {
  const headers = flatHeaders(invocation.headers);
  const event = {
    version: "2.0",
    routeKey: "$default",
    rawPath: invocation.uri,
    rawQueryString: canonicalQuery(invocation.querystring),
    headers,
    requestContext: {
      accountId: "anonymous",
      apiId: String(headers.host || "").split(".")[0],
      authorizer: invocation.requestContext?.authorizer,
      domainName: headers.host,
      http: { method: invocation.method, path: invocation.uri, protocol: "HTTP/1.1", sourceIp: "130.176.0.1", userAgent: headers["user-agent"] ?? "" },
      requestId: "e2e",
      routeKey: "$default",
      stage: "$default",
    },
    isBase64Encoded: false,
  };
  const cookies = Object.entries(invocation.cookies || {}).map(([k, v]) => `${k}=${v.value}`);
  if (cookies.length) event.cookies = cookies;
  return event;
}

/**
 * The template's distribution, in process. Enrolled exact paths go through a simulator
 * configured from the RENDERED template's enrolled behaviors (methods, cache policy, origin
 * request policy) and running the generated cloudfront-js-2.0 file; everything else goes
 * through a simulator configured from DefaultCacheBehavior with no function.
 *
 * @param {object} [options]
 * @param {object} [options.enrolledPolicy] override (e.g. PARTITIONED_CACHE_BEHAVIOR_POLICY)
 * @param {object} [options.core] core override for the extracted Lambda (fault injection)
 * @param {(request: Request) => Promise<Response>} [options.site] the site origin, by default Kestrel
 * @param {Function} [options.wrapRouter] negative-control wrapper around the generated router
 * @param {string} [options.code] function code from another build, by default this run's
 * @param {object} [options.lambdaOptions] more createHandler options
 */
function createDistribution({ enrolledPolicy, core, wrapRouter, site, code, lambdaOptions } = {}) {
  const run = compileCloudFrontViewerRequest(code ?? readFileSync(p("cloudfront-viewer-request.js"), "utf8"));
  const router = (event, cf) => run(event, cf);
  const enrolled = templatePathPatterns(templateText);

  const siteCalls = [];
  async function siteOrigin(originRequest) {
    const headers = flatHeaders(originRequest.headers);
    const cookie = Object.entries(originRequest.cookies || {}).map(([k, v]) => `${k}=${v.value}`).join("; ");
    if (cookie) headers.cookie = headers.cookie ? `${headers.cookie}; ${cookie}` : cookie;
    const qs = canonicalQuery(originRequest.querystring);
    siteCalls.push({ method: originRequest.method, uri: originRequest.uri, query: qs, headers: { ...headers } });
    const { host, ...forward } = headers;
    return kestrelDirect(originRequest.uri + (qs ? `?${qs}` : ""), { method: originRequest.method, headers: forward }, site);
  }

  const kestrel = createOriginHandlerFetch(fetchOrigin);
  const lambdaFn = extracted.createHandler({ originBaseUrl: ORIGIN_URL, paths: [...ENROLLED_PATHS], fetch: kestrel, ...(core ? { core } : {}), ...lambdaOptions });
  const lambdaEvents = [];
  async function lambdaOrigin(invocation) {
    const event = toLambdaUrlEvent(invocation);
    lambdaEvents.push(event);
    const res = assertValidLambdaUrlV2Response(await lambdaFn(event));
    const headers = { ...res.headers };
    if (res.cookies?.length) headers["set-cookie"] = res.cookies.join(", ");
    return { status: res.statusCode, headers, body: res.body };
  }
  const neverLambda = async () => { throw new Error("DefaultCacheBehavior must never reach the Lambda origin"); };

  const simulator = createCloudFrontCacheSimulator({
    behaviorPolicy: enrolledPolicy ?? enrolledPolicyFromTemplate(),
    defaultOrigin: { handler: siteOrigin, domainName: SITE_DOMAIN },
    lambdaOrigin: { handler: lambdaOrigin },
    viewerRequestRouter: wrapRouter ? wrapRouter(router) : router,
  });
  const defaultBehavior = createCloudFrontCacheSimulator({
    behaviorPolicy: defaultBehaviorPolicyFromTemplate(),
    defaultOrigin: { handler: siteOrigin, domainName: SITE_DOMAIN },
    lambdaOrigin: { handler: neverLambda },
    viewerRequestRouter: (event) => event.request, // no function on the default behavior
  });

  return {
    simulator, defaultBehavior, siteCalls, lambdaEvents, kestrel,
    async request(input) {
      const event = createViewerRequestEvent(input);
      if (enrolled.includes(event.request.uri)) return { behavior: "enrolled", ...(await simulator.request(event)) };
      return { behavior: "default", ...(await defaultBehavior.request(event)) };
    },
  };
}

function assertReaderResponse(entry, expectedBody, label) {
  assert.equal(entry.behavior, "enrolled", label);
  assert.notEqual(entry.cacheStatus, "Hit", `${label}: reader responses are never served from cache`);
  assert.equal(entry.servedBy, DEFAULT_LAMBDA_ORIGIN_ID, label);
  assert.equal(entry.stored, false, `${label}: reader response must not be stored`);
  assert.equal(entry.variant, "reader", label);
  const r = entry.response;
  assert.equal(r.status, 200, label);
  assert.equal(r.headers["cache-control"], "private, no-store", label);
  assert.deepEqual(r.headers.vary.split(",").map((t) => t.trim().toLowerCase()).sort(), ["accept-encoding", "user-agent"], label);
  for (const h of EXPECTED_STRIPPED_ON_REWRITE) assert.ok(!(h in r.headers), `${label}: stale ${h} must be stripped`);
  assert.equal(r.body, expectedBody, `${label}: body is core-optimized Kestrel HTML`);
  assert.match(r.body, /<link rel="canonical" href="https:\/\/kestrel\.example\//, label);
  assert.match(r.body, /<script type="application\/ld\+json">/, label);
  assert.doesNotMatch(r.body, /<style|<!--|<script src=|type="module"|application\/json"|dataLayer|rel="stylesheet"/, label);
}

function assertBrowserResponse(entry, expected, label) {
  assert.equal(entry.variant, "origin", label);
  assert.equal(entry.servedBy, DEFAULT_SITE_ORIGIN_ID, label);
  assert.equal(entry.response.status, expected.status, label);
  assert.equal(entry.response.body, expected.body, `${label}: full Kestrel HTML`);
  assert.equal(entry.response.headers["cache-control"], expected.headers["cache-control"], label);
}

function assertCleanLambdaFetches(dist) {
  for (const call of dist.kestrel.calls) {
    assertCleanOriginFetch(call);
    assert.ok(!hasAmzHeader(call.headers), "no x-amz-* relayed to Kestrel");
    for (const h of ["authorization", "cookie", "proxy-authorization", "host", VARIANT_HEADER]) assert.ok(!(h in call.headers), h);
  }
}

describe("5. viewer -> cloudfront-js-2.0 -> template policies -> OAC -> extracted Lambda -> Kestrel", () => {
  for (const route of ENROLLED_PATHS) {
    for (const order of ["BRBRB", "RBRBR"]) {
      test(`${route}: ${order.split("").join(" -> ")} with zero cache contamination`, async () => {
        const dist = createDistribution();
        const browser = await kestrelDirect(route);
        const optimized = await coreOptimized(route);
        for (const [i, who] of [...order].entries()) {
          const entry = await dist.request({ uri: route, userAgent: who === "R" ? READER_UA : BROWSER_UA });
          if (who === "R") assertReaderResponse(entry, optimized, `reader #${i}`);
          else assertBrowserResponse(entry, browser, `browser #${i}`);
          assert.equal(entry.cacheStatus, "Bypass", "Managed-CachingDisabled never looks up or stores");
        }
        assert.equal(dist.simulator.cache.size, 0, "nothing is ever shared-cached");
        const readers = [...order].filter((c) => c === "R").length;
        assert.equal(dist.lambdaEvents.length, readers);
        assert.equal(dist.siteCalls.length, order.length - readers);
        assert.equal(dist.kestrel.calls.length, readers);
        assertCleanLambdaFetches(dist);
        for (const call of dist.kestrel.calls) assert.equal(call.url, `${ORIGIN_URL}${route}`);
        for (const ev of dist.lambdaEvents) {
          assert.ok(ev.requestContext.authorizer?.iam?.accountId, "AWS_IAM delivery populated authorizer.iam");
          assert.ok(!("authorization" in ev.headers), "Lambda stripped the OAC Authorization");
          assert.ok(!("cookie" in ev.headers) && !ev.cookies, "eligible readers carry no cookies");
          assert.equal(ev.headers.host, dist.simulator.origins.lambda.domainName, "Host is the Function URL domain");
          assert.equal(ev.headers[VARIANT_HEADER], "reader");
        }
        for (const s of dist.siteCalls) assert.equal(s.headers.host, SITE_DOMAIN, "Host is the site origin domain");
      });
    }
  }

  describe("enrolled /pricing: everything the function does not route passes to the site intact", () => {
    const cases = [
      ["session cookie", { cookies: { kestrel_session: "abc" } }, (s) => assert.match(s.headers.cookie, /kestrel_session=abc/)],
      ["Authorization: Bearer", { headers: { authorization: "Bearer viewer-token" } }, (s) => assert.equal(s.headers.authorization, "Bearer viewer-token")],
      ["?billing=annual", { uri: "/pricing?billing=annual" }, (s) => assert.equal(s.query, "billing=annual")],
      ["?plan=team", { uri: "/pricing?plan=team" }, (s) => assert.equal(s.query, "plan=team")],
      ...FRAMEWORK_HEADERS.map((h) => [`framework header ${h}`, { headers: { [h]: "1" } }, (s) => assert.equal(s.headers[h], "1")]),
      ["CORS OPTIONS preflight", { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST" } },
        (s) => { assert.equal(s.method, "OPTIONS"); assert.equal(s.headers["access-control-request-method"], "POST"); }],
      ["POST", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } }, (s) => assert.equal(s.method, "POST")],
    ];
    for (const [label, input, check] of cases) {
      for (const ua of [READER_UA, BROWSER_UA]) {
        test(`${label} (${ua === READER_UA ? "reader" : "browser"} UA) bypasses Lambda and reaches the site with Host = origin domain`, async () => {
          const dist = createDistribution();
          const entry = await dist.request({ uri: "/pricing", userAgent: ua, ...input });
          assert.equal(entry.behavior, "enrolled");
          assert.equal(entry.variant, "origin");
          assert.equal(entry.servedBy, DEFAULT_SITE_ORIGIN_ID);
          assert.equal(dist.lambdaEvents.length, 0);
          assert.equal(dist.kestrel.calls.length, 0);
          assert.equal(dist.simulator.cache.size, 0);
          assert.equal(dist.siteCalls.length, 1);
          const site = dist.siteCalls[0];
          assert.equal(site.headers.host, SITE_DOMAIN);
          assert.equal(site.uri, "/pricing");
          assert.equal(site.headers[VARIANT_HEADER], "origin");
          check(site);
          const direct = await kestrelDirect("/pricing", { method: input.method ?? "GET" });
          assert.equal(entry.response.status, direct.status);
          assert.equal(entry.response.body, direct.body);
        });
      }
    }
  });

  test("a conditional reader request goes straight to the site, which answers 304 or 412 without the Lambda", async () => {
    // Kestrel's origin has validators but ignores them, so this site answers for it (RFC 9110 section 13).
    const { headers: page } = await kestrelDirect("/pricing");
    const { etag, "last-modified": modified } = page;
    assert.ok(etag && modified);
    const site = async (request) => {
      const { headers } = request;
      const since = (name) => Date.parse(headers.get(name));
      const failed = (headers.has("if-match") && headers.get("if-match") !== etag) || since("if-unmodified-since") < Date.parse(modified);
      const unchanged = headers.get("if-none-match") === etag || since("if-modified-since") >= Date.parse(modified);
      return failed || unchanged ? new Response(null, { status: failed ? 412 : 304, headers: { etag } }) : fetchOrigin(request);
    };
    for (const [name, value, status] of [
      ["if-none-match", etag, 304], ["if-modified-since", modified, 304],
      ["if-match", '"stale"', 412], ["if-unmodified-since", "Thu, 01 Jan 2026 00:00:00 GMT", 412],
    ]) {
      for (const accept of ["text/html", "text/markdown"]) {
        const dist = createDistribution({ site });
        const entry = await dist.request({ uri: "/pricing", userAgent: READER_UA, headers: { accept, [name]: value } });
        const label = `${name} ${accept}`;
        assert.deepEqual([entry.behavior, entry.variant, entry.servedBy], ["enrolled", "origin", DEFAULT_SITE_ORIGIN_ID], label);
        assert.deepEqual([entry.response.status, entry.response.body, entry.response.headers.etag], [status, "", etag], label);
        assert.deepEqual([dist.lambdaEvents.length, dist.kestrel.calls.length, dist.siteCalls.length], [0, 0, 1], label);
        assert.equal(dist.siteCalls[0].headers[name], value, label);
      }
    }
    // The same page without a validator still goes to the Lambda.
    const dist = createDistribution({ site });
    assertReaderResponse(await dist.request({ uri: "/pricing", userAgent: READER_UA }), await coreOptimized("/pricing"), "control");
    assert.equal(dist.lambdaEvents.length, 1);
  });

  for (const route of EXCLUDED_PATHS) {
    test(`excluded ${route}: reader and browser get Kestrel byte-for-byte through DefaultCacheBehavior, zero Lambda`, async () => {
      const dist = createDistribution();
      for (const ua of [READER_UA, BROWSER_UA, READER_UA]) {
        const direct = await kestrelDirect(route, { headers: { "user-agent": ua } });
        const entry = await dist.request({ uri: route, userAgent: ua });
        assert.equal(entry.behavior, "default");
        assert.equal(entry.response.status, direct.status);
        assert.deepEqual(entry.response.headers, direct.headers);
        assert.equal(entry.response.body, direct.body);
      }
      assert.equal(dist.lambdaEvents.length, 0);
      assert.equal(dist.kestrel.calls.length, 0);
      assert.equal(dist.defaultBehavior.cache.size, 0);
    });
  }

  test("/account session cookie and Authorization reach the site unchanged on the default behavior", async () => {
    const dist = createDistribution();
    const entry = await dist.request({
      uri: "/account", userAgent: READER_UA,
      headers: { authorization: "Bearer viewer-token" }, cookies: { kestrel_session: "abc123" },
    });
    assert.equal(entry.response.headers["set-cookie"], "kestrel_session=rotated; Path=/; HttpOnly; Secure; SameSite=Lax");
    assert.equal(dist.siteCalls[0].headers.authorization, "Bearer viewer-token");
    assert.match(dist.siteCalls[0].headers.cookie, /kestrel_session=abc123/);
    assert.equal(dist.siteCalls[0].headers.host, SITE_DOMAIN);
    assert.equal(dist.lambdaEvents.length, 0);
  });

  for (const includeSigV4Header of [true, false]) {
    test(`direct OAC-signed invocation (${includeSigV4Header ? "proxy keeps Authorization: AWS4-HMAC-SHA256" : "AWS_IAM stripped authorization"}) optimizes and relays no credentials`, async () => {
      const kestrel = createOriginHandlerFetch(fetchOrigin);
      const fn = extracted.createHandler({ originBaseUrl: ORIGIN_URL, paths: [...ENROLLED_PATHS], fetch: kestrel });
      for (const route of ENROLLED_PATHS) {
        const event = createOacSignedEvent({ rawPath: route, userAgent: READER_UA, includeSigV4Header });
        assert.equal("authorization" in event.headers, includeSigV4Header);
        assert.ok(hasAmzHeader(event.headers), "event carries x-amz-* transport headers");
        assert.equal(extracted.classifyLambdaUrlAuth(event).mode, "oac-service", "OAC auth is service auth, not a viewer credential");
        const res = assertValidLambdaUrlV2Response(await fn(event));
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["cache-control"], "private, no-store");
        assert.equal(res.body, await coreOptimized(route));
      }
      assert.equal(kestrel.calls.length, ENROLLED_PATHS.length);
      for (const call of kestrel.calls) {
        assertCleanOriginFetch(call);
        assert.ok(!hasAmzHeader(call.headers));
      }
      for (const seen of kestrel.received) {
        assert.ok(!Object.keys(seen.headers).some((h) => h === "authorization" || h === "cookie" || h.startsWith("x-amz-")));
      }
    });
  }

  test("bare ? (/pricing?) routes to the reader and optimizes across both layers", async () => {
    const dist = createDistribution();
    const event = createViewerRequestEvent({ uri: "/pricing?", userAgent: READER_UA });
    assert.equal(event.request.uri, "/pricing");
    assert.deepEqual(event.request.querystring, {});
    assertReaderResponse(await dist.request({ uri: "/pricing?", userAgent: READER_UA }), await coreOptimized("/pricing"), "bare ?");
    assert.equal(dist.lambdaEvents[0].rawQueryString, "");
    assert.equal(dist.kestrel.calls[0].url, `${ORIGIN_URL}/pricing`, "no trailing ? on the origin fetch");
  });

  test("a spoofed x-marque-variant: reader from a browser is overwritten", async () => {
    const dist = createDistribution();
    const spoof = await dist.request({ uri: "/pricing", userAgent: BROWSER_UA, headers: { [VARIANT_HEADER]: "reader" } });
    assert.equal(spoof.variant, "origin");
    assert.equal(dist.siteCalls[0].headers[VARIANT_HEADER], "origin");
    assert.equal(spoof.response.body, (await kestrelDirect("/pricing")).body);
    assert.equal(dist.lambdaEvents.length, 0);
  });
});

// ---------------------------------------------------------------------------
// 5b. Opt-in routing through the whole distribution
// ---------------------------------------------------------------------------

describe("5b. opt-in functions with the extracted Lambda", () => {
  const generate = (flags) => generateCloudFrontViewerRequestCode({
    publicPaths: ENROLLED_PATHS, lambdaOriginId: DEFAULT_LAMBDA_ORIGIN_ID, ...flags,
  });
  const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.3; +https://openai.com/gptbot";
  const assertOriginalFromLambda = (entry, direct, label) => {
    assert.equal(entry.servedBy, DEFAULT_LAMBDA_ORIGIN_ID, label);
    assert.equal(entry.stored, false, label);
    assert.equal(entry.response.status, direct.status, label);
    assert.equal(entry.response.body, direct.body, `${label}: the original page`);
    assert.equal(entry.response.headers["cache-control"], "private, no-store", label);
  };

  for (const [mode, enrolledPolicy] of [["CachingDisabled", undefined], ["a cache partitioned by x-marque-variant", PARTITIONED_CACHE_BEHAVIOR_POLICY]]) {
    test(`observeAgents with ${mode}: agents get the original page from the Lambda, people never reach it`, async () => {
      const dist = createDistribution({ code: generate({ observeAgents: true }), lambdaOptions: { observeAgents: true }, enrolledPolicy });
      const direct = await kestrelDirect("/pricing");
      for (const userAgent of [GPTBOT, BROWSER_UA, GPTBOT, BROWSER_UA]) {
        const entry = await dist.request({ uri: "/pricing", userAgent });
        if (userAgent === GPTBOT) {
          assert.equal(entry.variant, "observe");
          assertOriginalFromLambda(entry, direct, "agent");
        } else {
          assert.equal(entry.variant, "origin");
          assert.ok([DEFAULT_SITE_ORIGIN_ID, "cache"].includes(entry.servedBy), "the site, or its own cache partition");
          assert.equal(entry.response.body, direct.body);
          assert.equal(entry.response.headers["cache-control"], direct.headers["cache-control"]);
        }
      }
      assert.deepEqual(dist.lambdaEvents.map((e) => e.headers[VARIANT_HEADER]), ["observe", "observe"]);
      const reader = await dist.request({ uri: "/pricing", userAgent: READER_UA });
      assertReaderResponse(reader, await coreOptimized("/pricing"), "reader");
      for (const input of [{ cookies: { session: "1" } }, { headers: { authorization: "Bearer x" } }, { uri: "/pricing?a=1" }, { method: "POST" }, { headers: { "if-none-match": '"x"' } }]) {
        const entry = await dist.request({ uri: "/pricing", userAgent: GPTBOT, ...input });
        assert.equal(entry.variant, "origin", JSON.stringify(input));
        assert.notEqual(entry.servedBy, DEFAULT_LAMBDA_ORIGIN_ID, JSON.stringify(input));
      }
      assert.equal(dist.lambdaEvents.length, 3);
      assertCleanLambdaFetches(dist);
    });
  }

  test("markdownByAccept without markdown: the Lambda answers with the original page, private", async () => {
    const dist = createDistribution({ code: generate({ markdownByAccept: true }), lambdaOptions: { markdownByAccept: true } });
    const direct = await kestrelDirect("/pricing");
    const entry = await dist.request({ uri: "/pricing", userAgent: "some-client/1.0", headers: { accept: "text/markdown" } });
    assert.equal(entry.variant, "reader");
    assertOriginalFromLambda(entry, direct, "client");
    const person = await dist.request({ uri: "/pricing", userAgent: BROWSER_UA, headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" } });
    assertBrowserResponse(person, direct, "browser");
    assert.equal(dist.lambdaEvents.length, 1);
  });
});

// ---------------------------------------------------------------------------
// 5c. Site actions with the extracted Lambda
// ---------------------------------------------------------------------------

describe("5c. site actions from the extracted zip", () => {
  const PUBLIC = "https://www.example.com";
  const BACKEND = "https://origin.internal.example";
  const PRODUCTS = ["Standing desk", "Task chair", "Monitor arm", "Desk lamp", "Cable tray", "Bookcase"];
  const PAGE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Products</title><style>${".card{margin:0 auto;padding:24px}".repeat(80)}</style></head>` +
    `<body><main><h1>Products</h1><p>We make office furniture and stock it in several stores.</p><ul class="product-list product-list--grid">${
      PRODUCTS.map((product) => `<li class="product-list__item product-list__item--card"><span class="product-list__label">${product}</span></li>`).join("")
    }</ul></main><script src="/app.js"></script></body></html>`;
  /** What the stack sets on the function for these parameters. */
  const stackEnv = (parameters) => ({
    MARQUE_ORIGIN_BASE_URL: BACKEND, MARQUE_PUBLIC_PATHS: JSON.stringify([ACTIONS_PAGE]), MARQUE_REQUIRE_SERVICE_AUTH: "true",
    MARQUE_MARKDOWN: "false", MARQUE_SITE_ORIGIN: PUBLIC, MARQUE_ACTIONS_ENABLED: "false", ...parameters,
  });

  /**
   * Answer one reader request for each `accept` in a fresh process, from the handler in `dir` alone.
   * An entry can also be an object with `accept` and the `env` to set before that request.
   * With `ownMarkdown`, the origin answers an Accept that names Markdown with that, and `asked` lists each Accept it got.
   */
  function serveFrom(dir, env, accepts = ["text/html"], { ownMarkdown = null } = {}) {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      const { events, page, ownMarkdown } = JSON.parse(readFileSync(0, "utf8"));
      const fetched = [];
      const asked = [];
      const logs = [];
      console.error = (...a) => { logs.push(a.join(" ")); };
      globalThis.fetch = async (url, init) => {
        fetched.push(String(url));
        const accept = new Headers(init.headers).get("accept");
        asked.push(accept);
        const isOwn = ownMarkdown !== null && /text\\/markdown/i.test(accept);
        return new Response(isOwn ? ownMarkdown : page, { headers: { "content-type": isOwn ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8", "cache-control": "public, max-age=60" } });
      };
      const { handler } = await import(${JSON.stringify(pathToFileURL(path.join(dir, "handler.mjs")).href)});
      const responses = [];
      for (const { event, env } of events) { Object.assign(process.env, env); responses.push(await handler(event)); }
      process.stdout.write(JSON.stringify({ responses, fetched, logs, ...(ownMarkdown === null ? {} : { asked }) }));`], {
      cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, ...env },
      input: JSON.stringify({ page: PAGE_HTML, ownMarkdown, events: accepts.map((entry) => {
        const { accept = "text/html", env = {} } = typeof entry === "string" ? { accept: entry } : entry;
        return { env, event: createOacSignedEvent({ rawPath: ACTIONS_PAGE, userAgent: READER_UA, headers: { accept } }) };
      }) }),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(REPO_ROOT), "no reference back into the checkout");
    return JSON.parse(run.stdout);
  }

  /** `actions` is exactly the configured one, on the public origin. */
  function assertSiteAction(actions, label) {
    assert.deepEqual(actions.map(({ title, method, endpoint, fields }) => ({ title, method, endpoint, fields: fields.map((f) => [f.name, f.label, f.required, f.options.map((o) => o.value)]) })), [{
      title: "Check availability", method: "GET", endpoint: PUBLIC + ACTION_ENDPOINT,
      fields: [["sku", "Product", true, ["desk", "chair"]], ["store", "Store", true, ["north", "south"]]],
    }], label);
  }

  test("SiteActions=true: the action is in compact HTML with Markdown off, and in both formats with it on", async () => {
    const { extractDir: dir } = await buildsWithActions();
    for (const markdown of ["false", "true"]) {
      const { responses, fetched, logs } = serveFrom(dir, stackEnv({ MARQUE_ACTIONS_ENABLED: "true", MARQUE_MARKDOWN: markdown }), ["text/html", "text/markdown"]);
      responses.forEach((res, i) => {
        assertValidLambdaUrlV2Response(res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers["cache-control"], "private, no-store");
        assert.ok(res.body.length < PAGE_HTML.length);
        const isMarkdown = markdown === "true" && i === 1;
        assert.equal(res.headers["content-type"], `text/${isMarkdown ? "markdown" : "html"}; charset=utf-8`);
        assertSiteAction(isMarkdown ? parseMarkdownActions(res.body) : extractActions(res.body, { url: PUBLIC + ACTIONS_PAGE }).actions, `Markdown=${markdown}, response ${i}`);
      });
      assert.doesNotMatch(JSON.stringify(responses), /origin\.internal|lambda-url/);
      assert.deepEqual([fetched, logs], [[BACKEND + ACTIONS_PAGE, BACKEND + ACTIONS_PAGE], []]);
    }
  });

  /** The zip with actions, extracted, with `content` as its actions file. null makes that a directory: it exists, but cannot be read. */
  async function withActionsFile(content) {
    const changed = extractZip((await buildsWithActions()).bundled.zip.path);
    const file = path.join(changed, ACTIONS_FILE_NAME);
    rmSync(file);
    if (content === null) mkdirSync(file);
    else writeFileSync(file, content);
    return changed;
  }
  /** Read leniently, this would be a valid list with a replacement character in its title. */
  const NOT_UTF8 = Buffer.from(JSON.stringify([siteAction({ title: "CANARY \u00ff" })]), "latin1");

  test("off unless MARQUE_ACTIONS_ENABLED is exactly true: the page of a build without actions, no public origin needed, and the file is never opened", async () => {
    const { extractDir: dir } = await buildsWithActions();
    const [plain] = serveFrom(extractDir, stackEnv()).responses;
    assert.equal(plain.statusCode, 200);
    assert.doesNotMatch(plain.body, /<form|\/api\/availability/);
    const { MARQUE_ACTIONS_ENABLED: _, MARQUE_SITE_ORIGIN: __, ...byHand } = stackEnv(); // a function set up without the template
    const expected = { responses: [plain], fetched: [BACKEND + ACTIONS_PAGE], logs: [] };
    // Opening any of the last three would be an error, as the next test shows.
    for (const from of [dir, await withActionsFile('[{"CANARY": '), await withActionsFile(NOT_UTF8), await withActionsFile(null)]) {
      assert.deepEqual(serveFrom(from, byHand), expected, "unset");
      assert.deepEqual(serveFrom(from, stackEnv()), expected, "the template's default");
    }
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "CANARY"]) {
      assert.deepEqual(serveFrom(dir, { ...byHand, MARQUE_ACTIONS_ENABLED: value }), expected, JSON.stringify(value));
    }
    // On, with nothing bundled: there is nothing to add.
    assert.deepEqual(serveFrom(extractDir, stackEnv({ MARQUE_ACTIONS_ENABLED: "true" })).responses, [plain]);
  });

  test("a warm function follows MARQUE_ACTIONS_ENABLED when it changes", async () => {
    const { extractDir: dir } = await buildsWithActions();
    const { responses, logs } = serveFrom(dir, stackEnv(), ["false", "true", "false"].map((value) => ({ env: { MARQUE_ACTIONS_ENABLED: value } })));
    assert.deepEqual(responses.map((res) => extractActions(res.body, { url: PUBLIC + ACTIONS_PAGE }).actions.length), [0, 1, 0]);
    assert.deepEqual(logs, []);
  });

  test("FetchHtmlForActions: an origin with Markdown of its own is asked for HTML, and a warm function follows the variable", async () => {
    const { plain, bundled, extractDir: dir } = await buildsWithActions();
    const ownMarkdown = "# Products\n\nWe make office furniture.\n";
    const accept = "text/markdown, text/html;q=0.9";
    const values = ["false", "true", "false"];
    const requests = values.map((value) => ({ accept, env: { MARQUE_FETCH_HTML_FOR_ACTIONS: value } }));
    for (const markdown of ["false", "true"]) {
      const { responses, fetched, asked, logs } = serveFrom(dir, stackEnv({ MARQUE_ACTIONS_ENABLED: "true", MARQUE_MARKDOWN: markdown }), requests, { ownMarkdown });
      assert.deepEqual(asked, [accept, "text/html", accept]);
      assert.deepEqual([fetched, logs], [values.map(() => BACKEND + ACTIONS_PAGE), []]);
      const [before, on, after] = responses;
      for (const res of responses) {
        assertValidLambdaUrlV2Response(res);
        assert.deepEqual([res.statusCode, res.headers["cache-control"]], [200, "private, no-store"]);
      }
      assert.deepEqual([before.body, before.headers["content-type"]], [ownMarkdown, "text/markdown; charset=utf-8"]);
      assert.deepEqual(after, before);
      assert.equal(on.headers["content-type"], `text/${markdown === "true" ? "markdown" : "html"}; charset=utf-8`);
      assertSiteAction(markdown === "true" ? parseMarkdownActions(on.body) : extractActions(on.body, { url: PUBLIC + ACTIONS_PAGE }).actions, `Markdown=${markdown}`);
      assert.doesNotMatch(JSON.stringify(responses), /origin\.internal|lambda-url/);
    }
    // SiteActions=false is still a complete rollback, also without a public origin, and so is a build without actions.
    for (const [from, env] of [[dir, { MARQUE_SITE_ORIGIN: "" }], [extractDir, { MARQUE_ACTIONS_ENABLED: "true" }]]) {
      const { responses: [res], asked, logs } = serveFrom(from, stackEnv({ MARQUE_FETCH_HTML_FOR_ACTIONS: "true", ...env }), [accept], { ownMarkdown });
      assert.deepEqual([res.statusCode, res.body, asked, logs], [200, ownMarkdown, [accept], []]);
    }
    // The rest of the package does not depend on any of this.
    assert.equal(bundled.cloudFrontFunction.sha256, plain.cloudFrontFunction.sha256);
    assert.equal(bundled.consumer.zip.sha256, build.consumer.zip.sha256);
  });

  test("on, a configuration that cannot work is a generic 500, with one log line that quotes nothing", async () => {
    const { extractDir: dir } = await buildsWithActions();
    for (const [label, from, env, log] of [
      ["not JSON", await withActionsFile('[{"CANARY": '), {}, /marque\.actions\.json is not valid JSON$/],
      ["not UTF-8", await withActionsFile(NOT_UTF8), {}, /marque\.actions\.json is not valid UTF-8$/],
      ["unreadable", await withActionsFile(null), {}, /marque\.actions\.json could not be read$/],
      ["null", await withActionsFile("null"), {}, /action/i],
      ["not a list", await withActionsFile('{"CANARY": 1}'), {}, /action/i],
      ["a page that is not enrolled", dir, { MARQUE_PUBLIC_PATHS: '["/pricing","/CANARY"]' }, /action/i],
      ["an enrolled endpoint", dir, { MARQUE_PUBLIC_PATHS: JSON.stringify([ACTIONS_PAGE, ACTION_ENDPOINT]) }, /action/i],
      ["no public origin", dir, { MARQUE_SITE_ORIGIN: "" }, /siteOrigin is required when actions are configured$/],
    ]) {
      const { responses: [res], fetched, logs } = serveFrom(from, stackEnv({ MARQUE_ACTIONS_ENABLED: "true", ...env }));
      assert.deepEqual([res.statusCode, res.body, res.headers["cache-control"], res.headers["x-marque-fail-safe"]], [500, "Internal Server Error", "private, no-store", "config-invalid"], label);
      assert.deepEqual([fetched, logs.length], [[], 1], label);
      assert.match(logs[0], log, label);
      assert.doesNotMatch(logs[0], /CANARY/, label);
    }
  });

  test("viewer to Lambda: readers get the action, people the site's own bytes, and the endpoint is the site's alone", async () => {
    // Kestrel's page has little to remove, so only a small action fits.
    const actions = [siteAction({ path: "/pricing", fields: [{ name: "all", label: "All", type: "checkbox" }] })];
    for (const enrolledPolicy of [undefined, PARTITIONED_CACHE_BEHAVIOR_POLICY]) {
      const dist = createDistribution({ enrolledPolicy, lambdaOptions: { actions, siteOrigin: ORIGIN_URL } });
      const direct = await kestrelDirect("/pricing");
      for (const userAgent of [BROWSER_UA, READER_UA, BROWSER_UA, READER_UA]) {
        const entry = await dist.request({ uri: "/pricing", userAgent });
        if (userAgent === READER_UA) {
          assert.equal(entry.servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
          assert.equal(entry.stored, false);
          assert.equal(entry.response.headers["cache-control"], "private, no-store");
          const found = extractActions(entry.response.body, { url: `${ORIGIN_URL}/pricing` }).actions;
          assert.deepEqual(found.map(({ title, method, endpoint, fields }) => [title, method, endpoint, fields.map((f) => f.name)]), [["Check availability", "GET", ORIGIN_URL + ACTION_ENDPOINT, ["all"]]]);
        } else {
          assert.equal(entry.response.body, direct.body);
          assert.equal(entry.response.headers["cache-control"], direct.headers["cache-control"]);
        }
      }
      // A page without an action is what it is without the option.
      const other = await dist.request({ uri: "/guides/migration", userAgent: READER_UA });
      assertReaderResponse(other, await coreOptimized("/guides/migration"), "another page");
      const seen = dist.lambdaEvents.length;
      const called = await dist.request({ uri: `${ACTION_ENDPOINT}?store=north&sku=desk`, userAgent: READER_UA });
      assert.deepEqual([called.behavior, called.servedBy, dist.lambdaEvents.length], ["default", DEFAULT_SITE_ORIGIN_ID, seen]);
      const { uri, query } = dist.siteCalls.at(-1);
      assert.deepEqual([uri, query], [ACTION_ENDPOINT, "sku=desk&store=north"]);
      assertCleanLambdaFetches(dist);
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Wave 3 regressions on the extracted artifact
// ---------------------------------------------------------------------------

function extractedLambda(responder) {
  const kestrel = responder ? null : createOriginHandlerFetch(fetchOrigin);
  const calls = [];
  const fetch = responder
    ? async (url, init) => { calls.push({ url, headers: Object.fromEntries(new Headers(init.headers)) }); return responder(url, init); }
    : kestrel;
  const fn = extracted.createHandler({ originBaseUrl: ORIGIN_URL, paths: [...ENROLLED_PATHS], fetch });
  return { fn, calls: responder ? calls : kestrel.calls };
}

/** Direct OAC call that must NOT be optimized: exact original body, private, no-store. */
async function assertDirectUnoptimized(route, extraHeaders, label) {
  const { fn, calls } = extractedLambda();
  const res = assertValidLambdaUrlV2Response(await fn(createOacSignedEvent({ rawPath: route, userAgent: READER_UA, headers: extraHeaders })));
  const original = await kestrelDirect(route);
  assert.equal(res.statusCode, 200, label);
  assert.equal(res.body, original.body, `${label}: exact original Kestrel body (unoptimized)`);
  assert.equal(res.headers["cache-control"], "private, no-store", `${label}: OAC Lambda responses are never shared-cacheable`);
  for (const h of ["cdn-cache-control", "surrogate-control", "vercel-cdn-cache-control", "expires", "age", "pragma"]) {
    assert.ok(!(h in res.headers), `${label}: ${h} stripped`);
  }
  assert.equal(calls.length, 1, label);
  assertCleanOriginFetch(calls[0]);
  for (const h of Object.keys(extraHeaders)) assert.ok(!(h in calls[0].headers), `${label}: ${h} not relayed upstream`);
}

describe("5d. page cache, preload and timing from the extracted zip", () => {
  /** What the stack sets on the function for a build of buildWithPreload(), as the template's own defaults. */
  const stackEnv = (parameters) => ({
    MARQUE_ORIGIN_BASE_URL: PRELOAD_BACKEND, MARQUE_PUBLIC_PATHS: JSON.stringify([ACTIONS_PAGE]), MARQUE_REQUIRE_SERVICE_AUTH: "true",
    MARQUE_MARKDOWN: "true", MARQUE_SITE_ORIGIN: PRELOAD_SITE, MARQUE_ACTIONS_ENABLED: "true", MARQUE_MAX_RESPONSE_BYTES: "4194304",
    MARQUE_CACHE: "false", MARQUE_CACHE_PRELOAD: "true", MARQUE_CACHE_MAX_TTL_MS: "", MARQUE_CACHE_MAX_STALE_REVALIDATE_MS: "", MARQUE_TIMING_SAMPLE_RATE: "0",
    ...parameters,
  });

  /**
   * Answer one reader request for each `accept` in a fresh process, from the handler in `dir` alone. The origin
   * answers a matching If-None-Match with a 304. `seen` has each If-None-Match it got, `read` what became of
   * the bundled preload file: null when nothing opened it.
   */
  function serveFrom(dir, env, accepts = ["text/html"]) {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { events, page, headers } = JSON.parse(fs.readFileSync(0, "utf8"));
      let read = null;
      const { openSync, readFileSync } = fs;
      const watch = (file) => { if (String(file).endsWith(${JSON.stringify(PRELOAD_FILE_NAME)})) read = "opened"; };
      fs.openSync = (file, ...rest) => { watch(file); return openSync(file, ...rest); };
      fs.readFileSync = (file, ...rest) => { watch(file); return readFileSync(file, ...rest); };
      syncBuiltinESMExports();
      const seen = [];
      const logs = [];
      const lines = [];
      console.error = (...a) => { logs.push(a.join(" ")); };
      globalThis.fetch = async (url, init) => {
        const etag = new Headers(init.headers).get("if-none-match");
        seen.push(etag);
        return etag === headers.etag ? new Response(null, { status: 304, headers: { etag, "cache-control": headers["cache-control"], vary: headers.vary } }) : new Response(page, { headers });
      };
      const { handler } = await import(${JSON.stringify(pathToFileURL(path.join(dir, "handler.mjs")).href)});
      const write = process.stdout.write;
      process.stdout.write = (chunk) => { lines.push(chunk); return true; };
      const responses = [];
      try { for (const event of events) responses.push(await handler(event)); } finally { process.stdout.write = write; }
      process.stdout.write(JSON.stringify({ responses, seen, logs, lines, read }));`], {
      cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, ...env },
      input: JSON.stringify({ page: PRELOAD_HTML, headers: PRELOAD_PAGE_HEADERS, events: accepts.map((accept) => createOacSignedEvent({ rawPath: ACTIONS_PAGE, userAgent: READER_UA, headers: { accept } })) }),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(!run.stdout.includes(REPO_ROOT), "no reference back into the checkout");
    const out = JSON.parse(run.stdout);
    for (const res of out.responses) {
      assertValidLambdaUrlV2Response(res);
      assert.deepEqual([res.statusCode, res.headers["cache-control"]], [200, "private, no-store"]);
    }
    return out;
  }
  const ACCEPTS = ["text/html", "text/markdown", "text/html", "text/markdown"];

  test("the template's defaults: every request goes to the origin, nothing is timed, and the bundled pages are never opened", async () => {
    const { extractDir: dir } = await buildWithPreload();
    const { responses, ...rest } = serveFrom(dir, stackEnv(), ACCEPTS);
    assert.deepEqual(rest, { seen: [null, null, null, null], logs: [], lines: [], read: null });
    const byHand = Object.fromEntries(Object.entries(stackEnv()).filter(([name]) => !/^MARQUE_(CACHE|TIMING)/.test(name)));
    assert.deepEqual(serveFrom(dir, byHand, ACCEPTS), { responses, ...rest }, "a function set up without these variables");
    // Turning the cache off is enough, whatever else is set.
    const rollback = { MARQUE_CACHE_MAX_TTL_MS: "CANARY", MARQUE_CACHE_MAX_STALE_REVALIDATE_MS: "-1" };
    assert.deepEqual(serveFrom(dir, stackEnv(rollback), ACCEPTS), { responses, ...rest });
  });

  test("ReaderCache=true: each page is fetched once, and then answered from memory with the same bytes", async () => {
    const { extractDir: dir } = await buildsWithActions();
    const { responses: live } = serveFrom(dir, stackEnv(), ACCEPTS);
    for (const [ttl, seen] of [["", [null, null]], ["0", [null, null, '"v1"', '"v1"']]]) {
      const { responses, ...rest } = serveFrom(dir, stackEnv({ MARQUE_CACHE: "true", MARQUE_CACHE_MAX_TTL_MS: ttl }), ACCEPTS);
      assert.deepEqual(responses, live, ttl);
      assert.deepEqual(rest, { seen, logs: [], lines: [], read: "opened" }, `ReaderCacheMaxTtlMs='${ttl}'`);
    }
  });

  test("with bundled pages: the first request needs only a 304, and the page and its actions are those of a live one", async () => {
    const { extractDir: dir } = await buildWithPreload();
    const { responses: live } = serveFrom(dir, stackEnv(), ACCEPTS);
    const { responses, seen, logs, lines } = serveFrom(dir, stackEnv({ MARQUE_CACHE: "true", MARQUE_TIMING_SAMPLE_RATE: "1" }), ACCEPTS);
    assert.deepEqual([seen, logs], [['"v1"', '"v1"'], []]);
    assert.deepEqual(responses.map(({ body }) => body), live.map(({ body }) => body));
    assert.deepEqual(responses.map(({ headers }) => headers["content-type"]), live.map(({ headers }) => headers["content-type"]));
    for (const { body } of responses) assert.ok(body.includes(ACTION_ENDPOINT));
    const timings = lines.map((line) => { assert.match(line, /^\{.*\}\n$/); return JSON.parse(line); });
    assert.deepEqual(timings.map((t) => [t.schema, t.page, t.format, t.cache, t.preloaded, t.originStatus, t.originFetches]), [
      ["marque.aws.timing.v1", ACTIONS_PAGE, "html", "revalidated", true, 304, 1], ["marque.aws.timing.v1", ACTIONS_PAGE, "markdown", "revalidated", true, 304, 1],
      ["marque.aws.timing.v1", ACTIONS_PAGE, "html", "hit", false, null, 0], ["marque.aws.timing.v1", ACTIONS_PAGE, "markdown", "hit", false, null, 0],
    ]);

    const off = serveFrom(dir, stackEnv({ MARQUE_CACHE: "true", MARQUE_CACHE_PRELOAD: "false" }), ["text/html"]);
    assert.deepEqual([off.seen, off.read, off.logs], [[null], null, []], "ReaderCachePreload=false: not even opened");
  });

  test("bundled pages that cannot be used never fail a request, and are only reported when timing is on", async () => {
    const { artifact, built, extractDir: dir } = await buildWithPreload();
    const [live] = serveFrom(dir, stackEnv()).responses;
    /** The zip extracted again, with what `write(file)` makes of its preload. */
    const withPreloadFile = (write) => {
      const changed = extractZip(built.zip.path);
      const file = path.join(changed, PRELOAD_FILE_NAME);
      rmSync(file);
      write(file);
      return changed;
    };
    const cacheOn = { MARQUE_CACHE: "true" };
    for (const [reason, from, env] of [
      ["invalid_json", withPreloadFile((file) => writeFileSync(file, '{"CANARY": ')), {}],
      ["invalid_artifact", withPreloadFile((file) => writeFileSync(file, '["CANARY"]')), {}],
      ["unreadable", withPreloadFile((file) => mkdirSync(file)), {}],
      ["unreadable", withPreloadFile((file) => assert.equal(spawnSync("mkfifo", [file]).status, 0)), {}],
      ["too_large", withPreloadFile((file) => { writeFileSync(file, ""); truncateSync(file, MAX_PRELOAD_FILE_BYTES + 1); }), {}],
      ["integrity_mismatch", withPreloadFile((file) => writeFileSync(file, JSON.stringify(changedPreload(artifact, (a) => { a.binding.origin = "https://CANARY.example"; }, { isDamaged: true })))), {}],
      ["binding_mismatch", dir, { MARQUE_ACTIONS_ENABLED: "false" }],
      ["binding_mismatch", dir, { MARQUE_ORIGIN_BASE_URL: "https://other.internal.example" }],
      ["binding_mismatch", dir, { MARQUE_MAX_RESPONSE_BYTES: "65536" }],
    ]) {
      const { responses: [res], seen, logs } = serveFrom(from, stackEnv({ ...cacheOn, ...env }));
      assert.deepEqual([seen, logs], [[null], []], reason);
      if (env.MARQUE_ACTIONS_ENABLED === undefined) assert.equal(res.body, live.body, reason);
      const timed = serveFrom(from, stackEnv({ ...cacheOn, ...env, MARQUE_TIMING_SAMPLE_RATE: "1" }), ["text/html", "text/html"]);
      assert.deepEqual(timed.logs, [JSON.stringify({ source: "marque-aws-reader", level: "warn", code: "preload_rejected", reason })], "once");
      assert.deepEqual([timed.seen, timed.lines.map((line) => JSON.parse(line).cache)], [[null], ["miss", "hit"]], "the cache works without them");
    }
    // A file that is not there is no preload at all.
    const none = serveFrom(withPreloadFile(() => {}), stackEnv({ ...cacheOn, MARQUE_TIMING_SAMPLE_RATE: "1" }));
    assert.deepEqual([none.seen, none.logs], [[null], []]);
  });

  test("an invalid cache variable is a generic 500 with the cache on", () => {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const { handler } = await import(${JSON.stringify(pathToFileURL(path.join(extractDir, "handler.mjs")).href)});
      console.log(JSON.stringify(await handler(${JSON.stringify(createOacSignedEvent({ rawPath: ACTIONS_PAGE, userAgent: READER_UA }))})));`], {
      cwd: extractDir, encoding: "utf8", env: { PATH: process.env.PATH, ...stackEnv({ MARQUE_CACHE: "true", MARQUE_CACHE_MAX_TTL_MS: "86400001" }) },
    });
    const res = JSON.parse(run.stdout);
    assert.deepEqual([res.statusCode, res.headers["x-marque-fail-safe"]], [500, "config-invalid"]);
    assert.match(run.stderr, /^marque: invalid configuration: MARQUE_CACHE_MAX_TTL_MS must be an integer from 0 to 86400000\n$/);
  });
});

describe("6. Wave 3 regressions on the extracted artifact", () => {
  test(`finding 2 repro 1: ChatGPT-User + Cache-Control: ${VALID_QUOTED_NO_TRANSFORM} routes to the Lambda and optimizes`, async () => {
    for (const route of ENROLLED_PATHS) {
      const dist = createDistribution();
      const entry = await dist.request({ uri: route, userAgent: "ChatGPT-User/1.0", headers: { "cache-control": VALID_QUOTED_NO_TRANSFORM } });
      assert.equal(entry.variant, "reader");
      assert.equal(entry.servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
      assert.equal(entry.response.headers["cache-control"], "private, no-store");
      assert.equal(entry.response.body, await coreOptimized(route, { "cache-control": VALID_QUOTED_NO_TRANSFORM }));
      assert.equal(dist.lambdaEvents[0].headers["cache-control"], VALID_QUOTED_NO_TRANSFORM);
    }
  });

  test("finding 2 repro 2: under PARTITIONED_CACHE_BEHAVIOR_POLICY a Lambda fallback (core error) is private, no-store and never poisons the reader partition", async () => {
    let failures = 1;
    const flakyCore = {
      ...extracted.defaultCore,
      optimize: async (...args) => {
        if (failures-- > 0) throw new Error("transient core failure");
        return extracted.defaultCore.optimize(...args);
      },
    };
    const dist = createDistribution({ enrolledPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY, core: flakyCore });
    const browser = await kestrelDirect("/pricing");
    const optimized = await coreOptimized("/pricing");

    const r1 = await dist.request({ uri: "/pricing", userAgent: READER_UA });
    assert.equal(r1.servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
    assert.equal(r1.response.body, browser.body, "fallback is the unoptimized original");
    assert.equal(r1.response.headers["cache-control"], "private, no-store");
    assert.equal(r1.stored, false);
    assert.equal(dist.simulator.cache.size, 0);

    assertReaderResponse(await dist.request({ uri: "/pricing", userAgent: READER_UA }), optimized, "clean reader after fallback");
    const b1 = await dist.request({ uri: "/pricing", userAgent: BROWSER_UA });
    assert.equal(b1.cacheStatus, "Miss");
    assert.equal(b1.stored, true);
    const b2 = await dist.request({ uri: "/pricing", userAgent: BROWSER_UA });
    assert.equal(b2.cacheStatus, "Hit");
    assert.equal(b2.response.body, browser.body);
    assertReaderResponse(await dist.request({ uri: "/pricing", userAgent: READER_UA }), optimized, "reader after browser hit");
    assert.equal(dist.simulator.cache.size, 1);
    for (const key of dist.simulator.cache.keys()) assert.match(key, /x-marque-variant=origin/, "only the origin partition stores objects");
  });

  test("finding 2 repro 2b: a forced-to-Lambda malformed Cache-Control (negative-control router) still never poisons the partition", async () => {
    const forceMalformed = (router) => (event, cf) => {
      const r = router(event, cf);
      if (/"/.test(event.request.headers["cache-control"]?.value ?? "")) {
        cf.selectRequestOriginById(DEFAULT_LAMBDA_ORIGIN_ID);
        r.headers[VARIANT_HEADER] = { value: "reader" };
      }
      return r;
    };
    const dist = createDistribution({ enrolledPolicy: PARTITIONED_CACHE_BEHAVIOR_POLICY, wrapRouter: forceMalformed });
    const bad = await dist.request({ uri: "/pricing", userAgent: READER_UA, headers: { "cache-control": MALFORMED_CACHE_CONTROL[0] } });
    assert.equal(bad.servedBy, DEFAULT_LAMBDA_ORIGIN_ID);
    assert.equal(bad.response.body, (await kestrelDirect("/pricing")).body);
    assert.equal(bad.response.headers["cache-control"], "private, no-store");
    assert.equal(bad.stored, false);
    assertReaderResponse(await dist.request({ uri: "/pricing", userAgent: READER_UA }), await coreOptimized("/pricing"), "clean reader");
    assert.equal(dist.simulator.cache.size, 0);
  });

  for (const cc of MALFORMED_CACHE_CONTROL) {
    test(`malformed Cache-Control ${JSON.stringify(cc)}: origin at CloudFront (zero Lambda), unoptimized at the extracted Lambda`, async () => {
      for (const route of ENROLLED_PATHS) {
        const dist = createDistribution();
        const entry = await dist.request({ uri: route, userAgent: READER_UA, headers: { "cache-control": cc } });
        assert.equal(entry.variant, "origin");
        assert.equal(entry.servedBy, DEFAULT_SITE_ORIGIN_ID);
        assert.equal(entry.response.body, (await kestrelDirect(route)).body);
        assert.equal(dist.lambdaEvents.length, 0);
        assert.equal(dist.siteCalls[0].headers["cache-control"], cc, "the site still sees the viewer's Cache-Control");
        await assertDirectUnoptimized(route, { "cache-control": cc }, `${cc} ${route}`);
      }
    });
  }

  test("the 7 framework headers are core UNSAFE_REQUEST_HEADERS in the extracted bundle and the generated code", () => {
    const code = readFileSync(p("cloudfront-viewer-request.js"), "utf8");
    for (const h of FRAMEWORK_HEADERS) {
      assert.ok(extracted.UNSAFE_REQUEST_HEADERS.includes(h), h);
      assert.ok(code.includes(JSON.stringify(h)), `generated CloudFront code bypasses ${h}`);
    }
  });

  for (const h of FRAMEWORK_HEADERS) {
    test(`framework header ${h} sent directly to the extracted Lambda: exact original body, private, no-store`, async () => {
      await assertDirectUnoptimized("/pricing", { [h]: "1" }, h);
    });
  }

  test("raw undecoded gzip upstream is passed through intact (base64, Content-Encoding kept, exact bytes)", async () => {
    const html = (await kestrelDirect("/pricing")).body;
    const gz = gzipSync(Buffer.from(html, "utf8"));
    const { fn, calls } = extractedLambda(() => new Response(gz, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip", "cache-control": "public, max-age=300", vary: "Accept-Encoding" },
    }));
    const res = assertValidLambdaUrlV2Response(await fn(createOacSignedEvent({ rawPath: "/pricing", userAgent: READER_UA })));
    assert.equal(res.statusCode, 200);
    assert.equal(res.isBase64Encoded, true);
    assert.equal(res.headers["content-encoding"], "gzip");
    assert.equal(Buffer.compare(Buffer.from(res.body, "base64"), gz), 0, "exact gzip bytes round-trip");
    assert.equal(res.headers["cache-control"], "private, no-store", "OAC responses are never shared-cacheable");
    assert.equal(calls.length, 1);
  });

  test("decoded upstream with a stale Content-Encoding: gzip header optimizes and drops content-encoding", async () => {
    const html = (await kestrelDirect("/pricing")).body;
    const { fn } = extractedLambda(() => new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip", "cache-control": "public, max-age=300", vary: "Accept-Encoding" },
    }));
    const res = assertValidLambdaUrlV2Response(await fn(createOacSignedEvent({ rawPath: "/pricing", userAgent: READER_UA })));
    assert.equal(res.statusCode, 200);
    assert.equal(res.isBase64Encoded, false);
    assert.ok(!("content-encoding" in res.headers));
    assert.equal(res.headers["cache-control"], "private, no-store");
    assert.equal(res.body, await coreOptimized("/pricing"));
  });

  test("README: no Wave 1 notice; reader checks use real GET; any HEAD check is labeled as a bypass check", () => {
    const readme = readFileSync(path.join(ADAPTER_DIR, "README.md"), "utf8");
    assert.doesNotMatch(readme, /Wave 1 status|contract[- ]only|No CloudFront Function bundle, Lambda handler or IaC template ships yet/i);
    const curls = readme.split("\n").filter((l) => /^\s*curl\b/.test(l));
    assert.ok(curls.length >= 5);
    for (const l of curls) {
      if (/\s-[a-zA-Z]*I\b|--head\b|-X\s*HEAD/.test(l)) {
        assert.match(l, /HEAD/, `a HEAD check must say so: ${l}`);
        assert.match(l, /unoptimized|bypass/i, `a HEAD check must expect the unoptimized origin: ${l}`);
      }
    }
    const readerGets = curls.filter((l) => /Claude-User/.test(l) && /\/pricing/.test(l) && !/HEAD/.test(l));
    assert.ok(readerGets.length >= 2, "alternating reader checks present");
    for (const l of readerGets) assert.match(l, /curl -sD - -o \/dev\/null /);
    assert.match(readme, /AGPL-3\.0-only/);
    assert.match(readme, /ExistingDistributionId=/);
    assert.match(readme, /--public-paths/);
    assert.match(readme, /AllViewerExceptHostHeader/);
    assert.doesNotMatch(readme, /--parameter-overrides \$\(/, "no unquoted command substitution for parameters");
  });
});
