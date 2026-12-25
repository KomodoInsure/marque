// Reads the site from a checkout, for the Node server, the build and the tests.
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isPublicAsset } from "./app.mjs";
import { PAGES, renderPage } from "./lib/render.mjs";

const SITE = new URL("./", import.meta.url);
const REPO = new URL("../", import.meta.url);
const read = (base, path) => readFile(fileURLToPath(new URL(`.${path}`, base)));

/** Where a public path lives: core/, cli/ and assets/hosts/ are the repository's own. */
const baseOf = path => (/^\/(?:core|cli|assets\/hosts)\//.test(path) ? REPO : SITE);

/** @returns {Promise<Uint8Array | null>} */
export async function loadAsset(path) {
  if (!isPublicAsset(path) || path.endsWith(".test.mjs")) return null;
  try {
    return await read(baseOf(path), path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Every public asset there is. */
export async function listAssets() {
  const found = ["/actions.json", "/cli/analyze.mjs"];
  for (const [base, folder] of [[SITE, "js"], [SITE, "lib"], [REPO, "core"], [REPO, "assets/hosts"], [SITE, "assets"], [SITE, "assets/fonts"]]) {
    for (const entry of await readdir(fileURLToPath(new URL(`${folder}/`, base)))) {
      const path = `/${folder}/${entry}`;
      if (isPublicAsset(path)) found.push(path);
    }
  }
  return found.sort();
}

/** Templates, styles and actions, read once. */
export async function loadSite() {
  const templates = {};
  const styles = {};
  for (const page of Object.values(PAGES)) {
    templates[page.template] ??= (await read(SITE, `/${page.template}`)).toString("utf8");
    for (const name of page.styles) styles[name] ??= (await read(SITE, `/styles/${name}`)).toString("utf8");
  }
  const actions = JSON.parse((await read(SITE, "/actions.json")).toString("utf8"));
  return { templates, styles, actions };
}

/** Every page as the site serves it to a browser, by path. */
export async function renderSite(origin) {
  const site = await loadSite();
  const pages = Object.fromEntries(Object.keys(PAGES).map(path => [path, renderPage(path, { ...site, origin })]));
  return { pages, actions: site.actions };
}
