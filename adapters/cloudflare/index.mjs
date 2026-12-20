// Marque Cloudflare Worker adapter. Standard Web APIs only, so it runs natively
// on Workers (and under Node 22+ / Bun for tests). All optimisation and policy
// decisions come from core; this file only wires them to a Worker.
import { optimize, shouldOptimize } from "../../core/index.mjs";

// Exact URL paths. Never wildcards or prefixes. Keep in step with wrangler.toml routes.
export const DEFAULT_PATHS = Object.freeze(["/pricing", "/guides/migration"]);

// Framework navigation / RSC / server-action requests (RSC, Next-Router-*, Next-Action,
// X-Nextjs-Data, X-Middleware-Subrequest) are bypassed by core's unsafe request
// header list inside shouldOptimize, so this adapter keeps no list of its own.

/**
 * Normalise a path list: keep only exact absolute paths ("/x"), drop anything
 * with a wildcard, query, fragment or whitespace. Invalid entries are dropped,
 * never widened; an empty result means nothing is optimised.
 * @param {unknown} paths
 * @returns {string[]}
 */
export function normalizePaths(paths) {
  const list = typeof paths === "string" ? paths.split(",") : Array.isArray(paths) ? paths : [];
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string") continue;
    const p = raw.trim();
    if (!p.startsWith("/") || /[*?#\s]/.test(p)) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * The test hook shared by every Marque adapter.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response> }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createHandleRequest({ paths = DEFAULT_PATHS, upstream = (request) => fetch(request) } = {}) {
  const enrolled = normalizePaths(paths);
  return async function handleRequest(request) {
    let eligible = false;
    try {
      eligible = enrolled.length > 0 && shouldOptimize(request, enrolled);
    } catch {
      eligible = false;
    }
    // Browsers and every ineligible request: stream straight through, no buffering.
    if (!eligible) return upstream(request);

    const originResponse = await upstream(request);
    try {
      return await optimize(request, originResponse, enrolled);
    } catch {
      // Fail toward the original. optimize reads a clone, so the body is intact.
      return originResponse;
    }
  };
}

/**
 * Build a Worker module object. `env.MARQUE_PATHS` (comma-separated exact paths)
 * overrides `paths` when set.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response> }} options
 */
export function createWorker({ paths = DEFAULT_PATHS, upstream = (request) => fetch(request) } = {}) {
  const fallback = createHandleRequest({ paths, upstream });
  const byEnv = new Map();
  return {
    fetch(request, env, ctx) {
      // Fail open: on an unhandled exception Cloudflare forwards the request to the
      // origin instead of returning an error page (1101). Called first, so it is set
      // before any Marque code can throw.
      try {
        if (ctx && typeof ctx.passThroughOnException === "function") ctx.passThroughOnException();
      } catch {
        // A ctx without a working passThroughOnException must never break the request.
      }
      const override = env && typeof env.MARQUE_PATHS === "string" ? env.MARQUE_PATHS.trim() : "";
      if (!override) return fallback(request);
      let handler = byEnv.get(override);
      if (!handler) {
        handler = createHandleRequest({ paths: normalizePaths(override), upstream });
        byEnv.set(override, handler);
      }
      return handler(request);
    },
  };
}

// Ready for `wrangler deploy`. The global fetch is resolved per request, so the
// Worker's subrequest goes to the origin through Cloudflare's cache.
export default createWorker();
