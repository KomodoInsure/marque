#!/usr/bin/env node
// Writes the site as files, for a host that isn't `node site/server.mjs`.
//
//   node site/build.mjs --site-origin https://marque.example
//   node site/build.mjs --site-origin https://marque.example --vercel --out-dir ../marque-site
//
// The folder is site/dist unless --out-dir names another. Its public/ holds every page as a browser gets it, and every file those pages load.
// The Cloudflare Worker (worker.mjs) serves it and makes the assistant's copies itself. A plain
// file host can serve it too, but then nobody gets a compact copy and there is no /api.
// With --vercel, its vercel/ holds a finished Build Output API folder, with Marque added by
// adapters/vercel/overlay.mjs, for `vercel deploy --prebuilt`. The overlay refuses to write
// inside a Marque checkout, so --vercel needs an --out-dir outside this one.
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { overlayBuildOutput } from "../adapters/vercel/overlay.mjs";
import { POSTHOG_HOSTS } from "../analytics/posthog.mjs";
import { SECURITY_HEADERS, pageFile } from "./app.mjs";
import { listAssets, loadAsset, renderSite } from "./files.mjs";
import { ESTIMATE_PATH } from "./lib/plan-estimate.mjs";
import { ENROLLED_PATHS } from "./lib/render.mjs";
import { exactOrigin } from "./origin.mjs";

const MARKER = ".marque-site.json"; // says that this script made the folder, so it may replace it
const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DEFAULT_ACTION_IDS = Object.freeze({ [ESTIMATE_PATH]: "kestrel_plan_estimate" });
const EDGE_TELEMETRY_FILES = [
  "analytics/posthog.mjs",
  "analytics/http.mjs",
  "analytics/schema.mjs",
  "core/agents.mjs",
  "core/reader.mjs",
  "core/negotiation.mjs",
];
const json = value => `${JSON.stringify(value, null, 2)}\n`;

function resolveSitePostHog(analyticsPostHog, origin) {
  if (!analyticsPostHog) return false;
  const siteId = analyticsPostHog.siteId || new URL(origin).hostname;
  const rawHost = analyticsPostHog.host || "us";
  const host = Object.hasOwn(POSTHOG_HOSTS, rawHost) ? POSTHOG_HOSTS[rawHost] : rawHost;
  const tokenEnv = analyticsPostHog.tokenEnv || "POSTHOG_PROJECT_TOKEN";
  return { siteId, host, tokenEnv };
}

function buildEstimateEdgeEntry(planEstimateSource, telemetryConfig) {
  if (!telemetryConfig) return `${planEstimateSource}\nexport default planEstimateResponse;\n`;
  const config = JSON.stringify(telemetryConfig);
  return `${planEstimateSource}
import { createActionEvent } from "./marque/analytics/schema.mjs";
import { createPostHogSink } from "./marque/analytics/posthog.mjs";
import { classifyAgent } from "./marque/core/agents.mjs";

const TELEMETRY = ${config};
let cachedSink = null;
function getSink() {
  if (cachedSink !== null) return cachedSink;
  const tokenEnv = TELEMETRY.tokenEnv;
  cachedSink = createPostHogSink({
    host: TELEMETRY.host,
    token: () => (typeof process !== "undefined" ? process.env?.[tokenEnv] : undefined),
    siteId: TELEMETRY.siteId,
    environment: TELEMETRY.environment,
    onError: ({ reason, status, attempts }) => console.warn("marque action posthog", reason, status, attempts),
  });
  return cachedSink;
}

function isTargetDeployment() {
  const env = typeof process !== "undefined" ? process.env?.VERCEL_ENV : undefined;
  return TELEMETRY.environment === "production" ? env === "production" : env !== "production";
}

function readerFrom(request) {
  try {
    const agent = classifyAgent(request);
    return agent.kind === "reader" ? agent.family : null;
  } catch {
    return null;
  }
}

export default function handlePlanEstimate(request, context) {
  if (request.method !== "GET") return planEstimateResponse(request);
  const { status, body } = planEstimate(new URL(request.url).searchParams);
  const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };
  const response = new Response(\`\${JSON.stringify(body, null, 2)}\\n\`, { status, headers });
  if (isTargetDeployment()) {
    try {
      const reader = readerFrom(request);
      const outcome = status === 200 ? (body.available ? "success" : "unavailable") : "invalid";
      const base = { environment: TELEMETRY.environment, adapter: "vercel", page: "/pricing-demo", action: TELEMETRY.actionAlias, reader };
      const events = [
        createActionEvent({ ...base, stage: "invocation" }),
        createActionEvent({ ...base, stage: "outcome", outcome }),
      ].filter(Boolean);
      if (events.length > 0) {
        const sink = getSink();
        const work = Promise.allSettled(events.map(event => sink(event))).catch(() => {});
        if (typeof context?.waitUntil === "function") context.waitUntil(work);
      }
    } catch {
      // Analytics never affects serving.
    }
  }
  return response;
}
`;
}

/**
 * @param {{ siteOrigin: string, outDir: string, vercel?: boolean, analyticsPostHog?: false | { siteId?: string, host?: string, tokenEnv?: string }, analyticsEnv?: "production" | "test", observeAgents?: boolean, metrics?: boolean, actionIds?: Record<string, string> }} options `outDir` must be
 *   new, empty, or written by this function before
 * @returns {Promise<{ publicDir: string, files: string[], vercelDir: string | null, overlay: object | null }>}
 */
export async function buildSite({
  siteOrigin, outDir, vercel = false, analyticsPostHog = false, analyticsEnv = "production",
  observeAgents, metrics, actionIds,
}) {
  const origin = exactOrigin(siteOrigin, "--site-origin");
  const { pages, actions } = await renderSite(origin);
  const files = new Map(Object.entries(pages).map(([path, html]) => [pageFile(path), html]));
  for (const path of await listAssets()) files.set(path, await loadAsset(path));

  const existing = await readdir(outDir).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  if (existing.length > 0 && !existing.includes(MARKER)) throw new Error(`site: ${outDir} holds files this build didn't write. Name an empty or new folder`);
  const publicDir = join(outDir, "public");
  const vercelDir = join(outDir, "vercel");
  for (const dir of [publicDir, vercelDir]) await rm(dir, { recursive: true, force: true });
  const writeAll = async (dir, entries) => {
    for (const [path, body] of entries) {
      const file = join(dir, path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, body);
    }
  };
  await writeAll(outDir, [[MARKER, json({ builtBy: "marque/site/build.mjs" })]]);
  // The Worker reads its origin from here, so the pages and the assistant's copies agree on it.
  await writeAll(publicDir, [...files, ["/site.json", json({ origin })]]);
  if (!vercel) return { publicDir, files: [...files.keys()], vercelDir: null, overlay: null };

  const posthog = resolveSitePostHog(analyticsPostHog, origin);
  const resolvedActionIds = actionIds ?? (posthog ? { ...DEFAULT_ACTION_IDS } : undefined);
  const resolvedObserve = observeAgents ?? Boolean(posthog);
  const resolvedMetrics = metrics ?? Boolean(posthog);

  const outputDir = join(vercelDir, ".vercel/output");
  await writeAll(join(outputDir, "static"), files);
  const estimateSource = Buffer.from(await loadAsset("/lib/plan-estimate.mjs")).toString("utf8");
  const estimateAlias = resolvedActionIds?.[ESTIMATE_PATH] ?? null;
  const estimateTelemetry = posthog && estimateAlias
    ? { host: posthog.host, tokenEnv: posthog.tokenEnv, siteId: posthog.siteId, environment: analyticsEnv, actionAlias: estimateAlias }
    : null;
  const estimateEntries = [
    ["index.js", buildEstimateEdgeEntry(estimateSource, estimateTelemetry)],
    ["package.json", json({ type: "module" })],
    [".vc-config.json", json({ runtime: "edge", entrypoint: "index.js" })],
  ];
  if (estimateTelemetry) {
    for (const rel of EDGE_TELEMETRY_FILES) {
      estimateEntries.push([`marque/${rel}`, await readFile(join(REPO_ROOT, rel))]);
    }
  }
  await writeAll(join(outputDir, "functions/api/plan-estimate.func"), estimateEntries);
  await writeAll(outputDir, [["config.json", json({
    version: 3,
    routes: [{ src: "/(.*)", headers: SECURITY_HEADERS, continue: true }, { handle: "filesystem" }],
    overrides: Object.fromEntries(Object.keys(pages).filter(path => path !== "/").map(path => [pageFile(path).slice(1), { path: path.slice(1) }])),
  })]]);
  const overlay = await overlayBuildOutput({
    outputDir,
    paths: [...ENROLLED_PATHS],
    siteOrigin: origin,
    markdown: true,
    markdownForReaders: true,
    markdownByAccept: true,
    actions,
    ...(posthog ? {
      analyticsPostHog: posthog,
      analyticsEnv,
      observeAgents: resolvedObserve,
      trustVercelVerifiedBot: resolvedObserve,
      metrics: resolvedMetrics,
      actionIds: resolvedActionIds,
    } : {}),
    quiet: true,
  });
  return { publicDir, files: [...files.keys()], vercelDir, overlay };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { values } = parseArgs({
      options: {
        "site-origin": { type: "string" },
        "out-dir": { type: "string" },
        vercel: { type: "boolean", default: false },
        "analytics-posthog": { type: "boolean", default: false },
        "posthog-site-id": { type: "string" },
        "posthog-host": { type: "string" },
        "posthog-token-env": { type: "string" },
        "analytics-env": { type: "string", default: "production" },
        "observe-agents": { type: "boolean" },
        metrics: { type: "boolean" },
      },
    });
    if (!values["site-origin"]) throw new TypeError("site: --site-origin is required. It goes into canonical links and into the action's address");
    if (values.vercel && !values["out-dir"]) throw new TypeError("site: --vercel needs --out-dir, a folder outside this checkout, such as ../marque-site");
    const analyticsPostHog = values["analytics-posthog"]
      ? { siteId: values["posthog-site-id"], host: values["posthog-host"], tokenEnv: values["posthog-token-env"] }
      : false;
    const result = await buildSite({
      siteOrigin: values["site-origin"],
      outDir: values["out-dir"] ? resolve(values["out-dir"]) : fileURLToPath(new URL("./dist", import.meta.url)),
      vercel: values.vercel,
      analyticsPostHog,
      analyticsEnv: values["analytics-env"],
      observeAgents: values["observe-agents"],
      metrics: values.metrics,
    });
    console.log(`${result.files.length} files in ${result.publicDir}`);
    if (result.overlay) {
      for (const { path, rawBytes, compactBytes } of result.overlay.enrolledSummary) console.log(`  ${path}  ${rawBytes} -> ${compactBytes} bytes`);
      if (result.overlay.analyticsPostHog) {
        console.log(`PostHog telemetry: siteId=${result.overlay.analyticsPostHog.siteId} host=${result.overlay.analyticsPostHog.host} tokenEnv=${result.overlay.analyticsPostHog.tokenEnv} observeAgents=${result.overlay.observeAgents} metrics=${result.overlay.metrics}`);
      }
      console.log(`Vercel output in ${result.vercelDir}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
