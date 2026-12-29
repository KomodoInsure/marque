// Marque Vercel / Next.js adapter.
//   rewrites.mjs  marqueRewrites(paths) → next.config.mjs `beforeFiles` (or vercel.json `rewrites`)
//   handler.mjs   createHandler({ paths }) → { GET, HEAD, ... } for app/api/marque/[...path]/route.js
//   middleware.mjs createMiddleware({ paths, loadPage }) → Routing Middleware for static sites (built by prebuilt.mjs)
import { assertObservationOptions } from "./contracts.mjs";
import { matchRewrite, marqueRewrites } from "./rewrites.mjs";
import { createHandler } from "./handler.mjs";

export {
  BYPASS_HEADER, FRAMEWORK_HEADERS, OBSERVABLE_UA_VALUE, buildUaValue, marqueHeaders, marqueRewrites, marqueSignalConditions, matchRewrite,
} from "./rewrites.mjs";
export { createHandler } from "./handler.mjs";
export { DEFAULT_CACHE_OPTIONS, createCompactHtmlCache, isCompactHtmlCache } from "../../cache/index.mjs";
export { DEFAULT_MIDDLEWARE_PATH, MIDDLEWARE_NEXT_HEADER, createMiddleware } from "./middleware.mjs";

/**
 * Offline model of a Vercel deployment: routing rules in front, Marque handler
 * on the rewrite destination, `upstream` as everything else (cache + app).
 * The handler's self-fetch goes back through `route`, exactly like the real
 * self-fetch goes back through Vercel routing, so the bypass header is what
 * terminates the loop.
 * Every option but `upstream` is as for createHandler(). The routing rules get the ones that bring more
 * requests to the handler, too, as far as each has something to do.
 * @param {{ paths: string[], upstream: (r: Request) => Promise<Response>, loadPage?: Function, prefix?: string, analytics?: Function | object | null | false, waitUntil?: Function, cache?: boolean | object | null, markdown?: boolean, markdownForReaders?: boolean, markdownByAccept?: boolean, observeAgents?: boolean, trustVercelVerifiedBot?: boolean, getAgentEvidence?: Function | null, metrics?: boolean, siteOrigin?: string | null, nowMs?: Function, readRegion?: Function, htmlToMarkdown?: Function, prefersMarkdown?: Function, actions?: object[], actionIds?: Record<string, string> | Map<string, string> }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createHandleRequest({
  paths, upstream, loadPage, prefix = "/api/marque", analytics, waitUntil, cache,
  markdown, markdownForReaders, markdownByAccept, observeAgents, trustVercelVerifiedBot, getAgentEvidence, metrics, siteOrigin, nowMs, readRegion,
  htmlToMarkdown, prefersMarkdown, actions, actionIds,
}) {
  const { markdown: isMarkdownOn, ...signals } = assertObservationOptions({ markdown, markdownByAccept, observeAgents, trustVercelVerifiedBot });
  const rules = marqueRewrites(paths, { prefix, ...signals });
  const handlers = createHandler({
    paths, prefix, loadPage, analytics, waitUntil, cache, upstream: (request) => route(request),
    markdown: isMarkdownOn, markdownForReaders, ...signals, getAgentEvidence, metrics, siteOrigin, nowMs, readRegion, htmlToMarkdown, prefersMarkdown, actions, actionIds,
  });

  // The handler's route (app/api/marque/[...path]/route.js) is directly
  // reachable on the host, exactly as on Vercel; it enforces enrollment itself.
  const dispatch = (request) => {
    const method = handlers[request.method];
    return method ? method(request) : new Response(null, { status: 405 });
  };

  async function route(request) {
    if (new URL(request.url).pathname.startsWith(prefix + "/")) return dispatch(request);
    const hit = matchRewrite(rules, request);
    if (!hit) return upstream(request);
    const init = { method: request.method, headers: request.headers };
    if (request.body && request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
      init.duplex = "half";
    }
    return dispatch(new Request(hit.url, init));
  }
  return route;
}
