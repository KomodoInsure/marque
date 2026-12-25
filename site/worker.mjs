// The site on Cloudflare Workers: the same handler as server.mjs, over the files that
// `node site/build.mjs --site-origin …` wrote. wrangler.toml sends every request here
// first, because a page's answer depends on who asks.
import { createSiteHandler, pageFile } from "./app.mjs";

let ready = null; // the handler, kept for the life of the isolate

async function createHandler(assets) {
  // The host only names the asset store. ASSETS looks at the path.
  const read = async path => {
    const response = await assets.fetch(new Request(`https://assets.invalid${path}`));
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`site: ${path} answered ${response.status}`);
    return response;
  };
  const readJson = async path => {
    const response = await read(path);
    if (response === null) throw new Error(`site: ${path} is missing. Run node site/build.mjs first`);
    return response.json();
  };
  const [{ origin }, actions] = await Promise.all([readJson("/site.json"), readJson("/actions.json")]);
  return createSiteHandler({
    origin,
    actions,
    loadPage: async path => (await read(pageFile(path)))?.text() ?? null,
    loadAsset: async path => (await read(path))?.body ?? null,
  });
}

export default {
  async fetch(request, env) {
    ready ??= createHandler(env.ASSETS).catch(error => {
      ready = null; // so that one failed read isn't remembered
      throw error;
    });
    return (await ready)(request);
  },
};
