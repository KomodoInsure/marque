// Marque AWS: package, template and fresh-extraction end-to-end suite.
//
// Every run builds into its OWN temp directory (never the shared adapters/aws/dist/), so a
// fresh `npm test` with no dist/, or concurrent runs, never read stale or partial files.
//
// 1. builds the package (scripts/build.mjs; no AWS credentials, no SAM CLI),
// 2. checks the generated CloudFront code (size, template parity, compiles),
// 3. checks the rendered template (text level; zero dependencies) and a custom-path build,
// 4. extracts marque-lambda.zip into a fresh temp dir OUTSIDE the checkout and proves every
//    module it loads resolves inside that dir,
// 5. drives viewer -> generated cloudfront-js-2.0 -> CloudFront simulator configured from
//    the template's own behavior policies -> OAC (AWS_IAM) -> EXTRACTED Lambda -> Kestrel.
//
// Local mocked requests only: no network, no AWS.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BEHAVIOR_BEGIN_MARKER,
  FUNCTION_CODE_PLACEHOLDER,
  LAMBDA_PACKAGE_JSON,
  PUBLIC_PATHS_PLACEHOLDER,
  PUBLIC_PATH_PLACEHOLDER,
  analyticsRuntimeClosure,
  buildAwsPackage,
  coreRuntimeClosure,
  extractFunctionCode,
  templatePathPatterns,
  templatePublicPathsParameter,
} from "./scripts/build.mjs";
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
import { optimize as repoOptimize } from "../../core/index.mjs";
import { parseEventLine } from "../../analytics/index.mjs";

const ADAPTER_DIR = fileURLToPath(new URL(".", import.meta.url));
const REPO_ROOT = realpathSync(fileURLToPath(new URL("../..", import.meta.url)));
const SITE_DOMAIN = new URL(ORIGIN_URL).host; // SiteOriginDomain in this model
const EXCLUDED_PATHS = ["/pricing-estimator", "/app", "/account", "/old-pricing"];
const READER_UA = READER_USER_AGENTS["Claude-User"];
const BROWSER_UA = NON_READER_USER_AGENTS.Chrome;
const SPDX = "AGPL-3.0-only";
const EXPECTED_BUNDLE = [
  "LICENSE", "analytics/index.mjs", "analytics/schema.mjs", "analytics/sinks.mjs",
  "core/html.mjs", "core/index.mjs", "core/optimize.mjs", "core/policy.mjs", "core/reader.mjs",
  "handler.mjs", "package.json",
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
let templateText;
let REPO_LICENSE_BYTES;
const p = (...parts) => path.join(OUT, ...parts);

before(async () => {
  REPO_LICENSE_BYTES = readFileSync(path.join(REPO_ROOT, "LICENSE"));
  buildRoot = mkdtempSync(path.join(TMP, "marque-aws-e2e-build-"));
  OUT = path.join(buildRoot, "dist");
  build = await buildAwsPackage({ quiet: true, outDir: OUT });
  templateText = readFileSync(p("template.yaml"), "utf8");
  extractDir = realpathSync(mkdtempSync(path.join(TMP, "marque-aws-extract-")));
  const unzip = spawnSync("/usr/bin/unzip", ["-q", p("marque-lambda.zip"), "-d", extractDir], { encoding: "utf8" });
  assert.equal(unzip.status, 0, `unzip failed: ${unzip.stderr}`);
  extracted = await import(pathToFileURL(path.join(extractDir, "handler.mjs")).href);
});

after(() => {
  for (const d of [buildRoot, extractDir]) {
    if (d && /marque-aws-(e2e-build|extract)-/.test(d)) rmSync(d, { recursive: true, force: true });
  }
});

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

const resource = (id, text = templateText) => block(text, new RegExp(`^  ${id}:\\s*$`));
const parameter = (id, text = templateText) => block(block(text, /^Parameters:\s*$/) + "\n", new RegExp(`^  ${id}:\\s*$`));

function listValues(text, keyRe) {
  return block(text, keyRe).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("- ")).map((l) => l.slice(2).trim());
}

const scalar = (text, key) => {
  const m = text.match(new RegExp(`^\\s*${key}:\\s*([^#\\n]+?)\\s*(#.*)?$`, "m"));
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
    for (const f of ["cloudfront-viewer-request.js", "marque-lambda.zip", "lambda/handler.mjs", "lambda/LICENSE", "template.yaml"]) {
      assert.ok(existsSync(p(f)) && statSync(p(f)).size > 0, `missing ${f}`);
    }
    assert.deepEqual(build.stagedFiles, EXPECTED_BUNDLE);
    assert.deepEqual(listFilesRecursive(p("lambda")), EXPECTED_BUNDLE);
    assert.equal(build.zip.bytes, statSync(p("marque-lambda.zip")).size);
    // The only escapes allowed are handler.mjs's documented checkout fallbacks, unreachable
    // because the bundle's imports map resolves (proven at runtime in section 4).
    assert.deepEqual(build.unreachableFallbacks, [
      'handler.mjs: import("../../core/index.mjs")', 'handler.mjs: import("../../core/policy.mjs")',
      'handler.mjs: import("../../analytics/index.mjs")',
    ]);
  });

  test("staged files are byte-identical copies of handler.mjs and the core and analytics runtime modules", () => {
    assert.deepEqual(readFileSync(p("lambda", "handler.mjs")), readFileSync(path.join(ADAPTER_DIR, "handler.mjs")));
    for (const f of EXPECTED_BUNDLE.filter((x) => /^(core|analytics)\//.test(x))) {
      assert.deepEqual(readFileSync(p("lambda", f)), readFileSync(path.join(REPO_ROOT, f)), f);
    }
  });

  test("analyticsRuntimeClosure follows ./ siblings and ../core/ files, and refuses everything else", () => {
    const { files, coreFiles } = analyticsRuntimeClosure();
    assert.deepEqual(files.map((f) => `analytics/${f}`), EXPECTED_BUNDLE.filter((f) => f.startsWith("analytics/")));
    assert.deepEqual(coreFiles, ["policy.mjs", "reader.mjs"]);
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

  test("the zip is reproducible (fixed mtimes, -X)", async () => {
    const dir = mkdtempSync(path.join(TMP, "marque-aws-rebuild-"));
    try {
      const again = await buildAwsPackage({ quiet: true, outDir: path.join(dir, "dist") });
      assert.equal(again.zip.sha256, build.zip.sha256);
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
    for (const ph of [FUNCTION_CODE_PLACEHOLDER, PUBLIC_PATHS_PLACEHOLDER, PUBLIC_PATH_PLACEHOLDER, BEHAVIOR_BEGIN_MARKER]) {
      assert.ok(source.includes(ph), `source keeps ${ph}`);
      assert.ok(!templateText.includes(ph), `rendered has no ${ph}`);
    }
    assert.doesNotMatch(templateText, /__MARQUE_[A-Z_]+__/);
  });
});

// ---------------------------------------------------------------------------
// 3. Template structure
// ---------------------------------------------------------------------------

describe("3. rendered template.yaml structure", () => {
  test("SAM header and resource inventory: no custom cache/origin-request policies, zero always-on services", () => {
    assert.match(templateText, /^AWSTemplateFormatVersion: '2010-09-09'$/m);
    assert.match(templateText, /^Transform: AWS::Serverless-2016-10-31$/m);
    const types = [...templateText.matchAll(/^    Type: (AWS::\S+)$/gm)].map((m) => m[1]).sort();
    assert.deepEqual(types, [
      "AWS::CloudFront::Distribution", "AWS::CloudFront::Function", "AWS::CloudFront::OriginAccessControl",
      "AWS::Lambda::Permission", "AWS::Lambda::Permission", "AWS::Logs::LogGroup", "AWS::Serverless::Function",
    ]);
    const code = stripComments(templateText);
    for (const banned of [/AWS::CloudFront::CachePolicy/, /AWS::CloudFront::OriginRequestPolicy/, /MarqueCachePolicy|MarqueOriginRequestPolicy/,
      /AWS::ECS::/, /AWS::EC2::/, /AWS::WAF/, /WebACLId/, /AWS::ApiGateway/, /AWS::Serverless::(Http)?Api/,
      /ProvisionedConcurrency/, /VpcConfig/, /NatGateway/, /ReservedConcurrentExecutions/, /AWS::Lambda::EventSourceMapping/]) {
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

  test("Lambda: CodeUri ./lambda, handler.handler, nodejs22.x|nodejs24.x, arm64, AWS_IAM BUFFERED URL, env, MaxResponseBytes <= handler limit", () => {
    const fn = resource("ReaderFunction");
    assert.match(fn, /CodeUri: \.\/lambda$/m);
    assert.match(fn, /Handler: handler\.handler$/m);
    assert.match(fn, /Runtime: !Ref NodeRuntime/);
    assert.deepEqual(listValues(parameter("NodeRuntime"), /^\s*AllowedValues:\s*$/), ["nodejs22.x", "nodejs24.x"]);
    assert.equal(scalar(parameter("NodeRuntime"), "Default"), "nodejs22.x");
    assert.deepEqual(listValues(fn, /^\s*Architectures:\s*$/), ["arm64"]);
    assert.match(fn, /MemorySize: 256\b/);
    assert.match(fn, /Timeout: 10\b/);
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
    assert.match(fn, /^      LoggingConfig:\n        LogFormat: Text$/m);
    assert.equal(templateText.split("LoggingConfig:").length - 1, 1);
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

  test("zip root: handler.mjs (Handler: handler.handler), package.json, LICENSE, core/*.mjs, analytics/*.mjs only", () => {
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
    const script = `
      import { registerHooks } from "node:module";
      const seen = [];
      registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); seen.push({ specifier, url: r.url }); return r; } });
      const handlerUrl = process.env.MARQUE_EXTRACTED_HANDLER_URL;
      const mod = await import(handlerUrl);
      const core = await import(new URL("./core/index.mjs", handlerUrl).href);
      process.stdout.write(JSON.stringify({
        seen,
        sameCore: mod.defaultCore.optimize === core.optimize && mod.isReader === core.isReader,
        exports: Object.keys(mod).sort(),
      }));`;
    const handlerUrl = pathToFileURL(path.join(extractDir, "handler.mjs")).href;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: extractDir,
      encoding: "utf8",
      env: { PATH: process.env.PATH, MARQUE_EXTRACTED_HANDLER_URL: handlerUrl },
    });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(run.stdout);
    const root = pathToFileURL(extractDir + path.sep).href;
    const fileUrls = out.seen.map((s) => s.url).filter((u) => u.startsWith("file:"));
    const modules = new Set(fileUrls);
    assert.equal(modules.size, 9, `expected handler + 5 core + 3 analytics modules, saw ${[...modules].join(", ")}`);
    for (const u of fileUrls) assert.ok(u.startsWith(root), `module resolved outside the extract dir: ${u}`);
    for (const u of out.seen.map((s) => s.url)) assert.ok(u.startsWith("file:") || u.startsWith("node:"), u);
    assert.ok(!JSON.stringify(out.seen).includes(REPO_ROOT), "no reference back into the checkout");
    assert.ok(out.seen.some((s) => s.specifier === "#marque/core" && s.url === `${root}core/index.mjs`));
    assert.ok(out.seen.some((s) => s.specifier === "#marque/core/policy" && s.url === `${root}core/policy.mjs`));
    assert.ok(out.seen.some((s) => s.specifier === "#marque/analytics" && s.url === `${root}analytics/index.mjs`));
    // analytics/ imports ../core/ inside the bundle; only ../../ would leave it.
    assert.ok(!out.seen.some((s) => s.specifier.startsWith("../../")), "checkout fallback never attempted");
    assert.equal(out.sameCore, true);
    assert.ok(out.exports.includes("handler") && out.exports.includes("createHandler"));
  });

  test("in this process too, the extracted handler uses the extracted core, not the repo core", async () => {
    const extractedCore = await import(pathToFileURL(path.join(extractDir, "core", "index.mjs")).href);
    assert.equal(extracted.defaultCore.optimize, extractedCore.optimize);
    assert.notEqual(extracted.defaultCore.optimize, repoOptimize);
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
    [event(), page({ body: '"'.repeat(3_500_000) })],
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
          return new Response(origin.body, { status: origin.status, headers: origin.headers });
        };
        statuses.push((await handler(event)).statusCode);
      }
      process.stderr.write(JSON.stringify(statuses));`;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: extractDir,
      encoding: "utf8",
      input: JSON.stringify(INVOCATIONS),
      env: {
        PATH: process.env.PATH,
        MARQUE_EXTRACTED_HANDLER_URL: pathToFileURL(path.join(extractDir, "handler.mjs")).href,
        MARQUE_ORIGIN_BASE_URL: ORIGIN_URL,
        MARQUE_PUBLIC_PATHS: JSON.stringify(["/pricing", "/guides/migration"]),
        MARQUE_REQUIRE_SERVICE_AUTH: "true",
        ...env,
      },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stderr), [200, 200, 200, 200, 503, 502, 502, 200, 200, 404, 403]);
    return run.stdout;
  }

  test("off by default: the template's default values write nothing to stdout", () => {
    assert.equal(invokeExtracted({}), "");
    assert.equal(invokeExtracted({ MARQUE_ANALYTICS_JSON: "false", MARQUE_ANALYTICS_ENV: "production", MARQUE_ANALYTICS_PAGE_ALIASES: "" }), "");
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
  const res = await repoOptimize(req, await fetchOrigin(req), ENROLLED_PATHS);
  assert.equal(res.headers.get("cache-control"), "private, no-store", "core rewrote the page");
  return res.text();
}

async function kestrelDirect(route, init = {}) {
  const res = await fetchOrigin(new Request(ORIGIN_URL + route, init));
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
 * @param {Function} [options.wrapRouter] negative-control wrapper around the generated router
 */
function createDistribution({ enrolledPolicy, core, wrapRouter } = {}) {
  const run = compileCloudFrontViewerRequest(readFileSync(p("cloudfront-viewer-request.js"), "utf8"));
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
    return kestrelDirect(originRequest.uri + (qs ? `?${qs}` : ""), { method: originRequest.method, headers: forward });
  }

  const kestrel = createOriginHandlerFetch(fetchOrigin);
  const lambdaFn = extracted.createHandler({ originBaseUrl: ORIGIN_URL, paths: [...ENROLLED_PATHS], fetch: kestrel, ...(core ? { core } : {}) });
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
