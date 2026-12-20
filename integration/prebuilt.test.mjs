// Exercises registerAcceptanceSuite({ prebuilt: true }) with a minimal build-time adapter:
// every enrolled page is read through `upstream` once, optimized with the real core, and
// served to readers without touching `upstream` again. This is the shape of a static
// adapter; it proves the harness accepts it while keeping every cache-poisoning check.
import { registerAcceptanceSuite } from "./acceptance/harness.mjs";
import { ENROLLED_PATHS, ORIGIN_URL } from "./site/origin.mjs";
import * as core from "../core/index.mjs";

async function createPrebuiltHandler(upstream) {
  const variants = new Map();
  for (const path of ENROLLED_PATHS) {
    const page = await upstream(new Request(ORIGIN_URL + path));
    variants.set(path, core.optimizeHtml(await page.text()));
  }
  return async (request) => {
    if (!core.shouldOptimize(request, ENROLLED_PATHS)) return upstream(request);
    return new Response(variants.get(new URL(request.url).pathname), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "private, no-store",
        vary: "User-Agent",
      },
    });
  };
}

registerAcceptanceSuite({
  name: "prebuilt (static-style)",
  createHandler: createPrebuiltHandler,
  checkUpstreamResponses: false,
  prebuilt: true,
});
