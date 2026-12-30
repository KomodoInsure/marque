// The Marque site as one Web handler: (Request) => Promise<Response>. It uses only Web
// APIs, so Node (server.mjs) and Cloudflare (worker.mjs) run the same code.
//
// The site is its own example. ENROLLED_PATHS go through core.optimize(), with Markdown,
// markdownForReaders, markdownByAccept and the configured action in actions.json.
// Everything else is served as it is.
import { optimize, prepareActions } from "../core/index.mjs";
import { ESTIMATE_PATH, planEstimateResponse } from "./lib/plan-estimate.mjs";
import { ENROLLED_PATHS, PAGES } from "./lib/render.mjs";

export { ENROLLED_PATHS };

const TYPES = { css: "text/css; charset=utf-8", html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", json: "application/json; charset=utf-8", mjs: "text/javascript; charset=utf-8", svg: "image/svg+xml", txt: "text/plain; charset=utf-8", woff2: "font/woff2" };

/** The file a build writes a page to. */
export const pageFile = path => (path === "/" ? "/index.html" : `${path}.html`);

export const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
};

/** Files a browser may load. Tests, templates and the rest of the repository are not on it. */
export const isPublicAsset = path =>
  /^\/(?:js|lib)\/[a-z0-9-]+\.mjs$/.test(path) || /^\/core\/[a-z0-9-]+\.mjs$/.test(path) || path === "/cli/analyze.mjs" || path === "/actions.json" ||
  /^\/assets\/(?:mark\.svg|hosts\/[a-z]+\.svg|fonts\/(?:[a-z-]+\.woff2|OFL\.txt))$/.test(path);

/**
 * @param {object} options
 * @param {string} options.origin the site's own public origin. Never taken from a request.
 * @param {object[]} options.actions the list in actions.json
 * @param {(path: string) => Promise<string | null>} options.loadPage the full HTML of a page
 * @param {(path: string) => Promise<Uint8Array | ReadableStream | null>} options.loadAsset a file for which isPublicAsset() is true
 * @param {(decision: object, path: string) => void} [options.onDecision]
 * @returns {(request: Request) => Promise<Response>}
 */
export function createSiteHandler({ origin, actions, loadPage, loadAsset, onDecision }) {
  const prepared = prepareActions(actions, { paths: [...ENROLLED_PATHS] });

  const text = (status, message, headers = {}) => new Response(`${message}\n`, { status, headers: { ...SECURITY_HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers } });

  return async function handle(request) {
    const { pathname, search } = new URL(request.url);
    if (pathname === ESTIMATE_PATH) return planEstimateResponse(request);
    if (request.method !== "GET" && request.method !== "HEAD") return text(405, "Method not allowed", { allow: "GET, HEAD" });
    const isHead = request.method === "HEAD";

    if (Object.hasOwn(PAGES, pathname)) {
      const html = await loadPage(pathname);
      if (html === null) return text(404, "Not found");
      // Vary covers browsers too, so that a shared cache never mixes the versions up.
      const page = new Response(isHead ? null : html, { headers: { ...SECURITY_HEADERS, "content-type": TYPES.html, "cache-control": "public, max-age=0, must-revalidate", vary: "Accept, User-Agent" } });
      return optimize(request, page, [...ENROLLED_PATHS], {
        url: `${origin}${pathname}`,
        markdown: true,
        markdownForReaders: true,
        markdownByAccept: true,
        actions: prepared,
        onDecision: decision => onDecision?.(decision, pathname),
      });
    }
    if (pathname.endsWith("/") && Object.hasOwn(PAGES, pathname.slice(0, -1))) {
      return new Response(null, { status: 308, headers: { location: `${pathname.slice(0, -1)}${search}` } });
    }
    const body = isPublicAsset(pathname) ? await loadAsset(pathname) : null;
    if (body === null) return text(404, "Not found");
    const isImmutable = pathname.endsWith(".woff2");
    return new Response(isHead ? null : body, { headers: { ...SECURITY_HEADERS, "content-type": TYPES[pathname.split(".").at(-1)], "cache-control": isImmutable ? "public, max-age=604800" : "public, max-age=0, must-revalidate" } });
  };
}
