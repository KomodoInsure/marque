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
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { overlayBuildOutput } from "../adapters/vercel/overlay.mjs";
import { SECURITY_HEADERS, pageFile } from "./app.mjs";
import { listAssets, loadAsset, renderSite } from "./files.mjs";
import { ENROLLED_PATHS } from "./lib/render.mjs";

const MARKER = ".marque-site.json"; // says that this script made the folder, so it may replace it
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const exactOrigin = value => {
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol) || new URL(value).origin !== value) throw new TypeError("site: --site-origin must be an exact origin, such as https://marque.example");
  return value;
};

/**
 * @param {{ siteOrigin: string, outDir: string, vercel?: boolean }} options `outDir` must be
 *   new, empty, or written by this function before
 * @returns {Promise<{ publicDir: string, files: string[], vercelDir: string | null, overlay: object | null }>}
 */
export async function buildSite({ siteOrigin, outDir, vercel = false }) {
  const origin = exactOrigin(siteOrigin);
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

  const outputDir = join(vercelDir, ".vercel/output");
  await writeAll(join(outputDir, "static"), files);
  // An edge function is one file here: plan-estimate.mjs imports nothing.
  const estimate = `${Buffer.from(await loadAsset("/lib/plan-estimate.mjs")).toString("utf8")}\nexport default planEstimateResponse;\n`;
  await writeAll(join(outputDir, "functions/api/plan-estimate.func"), [
    ["index.js", estimate],
    ["package.json", json({ type: "module" })],
    [".vc-config.json", json({ runtime: "edge", entrypoint: "index.js" })],
  ]);
  await writeAll(outputDir, [["config.json", json({
    version: 3,
    routes: [{ src: "/(.*)", headers: SECURITY_HEADERS, continue: true }, { handle: "filesystem" }],
    overrides: Object.fromEntries(Object.keys(pages).filter(path => path !== "/").map(path => [pageFile(path).slice(1), { path: path.slice(1) }])),
  })]]);
  const overlay = await overlayBuildOutput({ outputDir, paths: [...ENROLLED_PATHS], siteOrigin: origin, markdown: true, markdownByAccept: true, actions, quiet: true });
  return { publicDir, files: [...files.keys()], vercelDir, overlay };
}

const isMain = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const { values } = parseArgs({ options: { "site-origin": { type: "string" }, "out-dir": { type: "string" }, vercel: { type: "boolean", default: false } } });
    if (!values["site-origin"]) throw new TypeError("site: --site-origin is required. It goes into canonical links and into the action's address");
    if (values.vercel && !values["out-dir"]) throw new TypeError("site: --vercel needs --out-dir, a folder outside this checkout, such as ../marque-site");
    const result = await buildSite({ siteOrigin: values["site-origin"], outDir: values["out-dir"] ? resolve(values["out-dir"]) : fileURLToPath(new URL("./dist", import.meta.url)), vercel: values.vercel });
    console.log(`${result.files.length} files in ${result.publicDir}`);
    if (result.overlay) {
      for (const { path, rawBytes, compactBytes } of result.overlay.enrolledSummary) console.log(`  ${path}  ${rawBytes} -> ${compactBytes} bytes`);
      console.log(`Vercel output in ${result.vercelDir}`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
