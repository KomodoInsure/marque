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
 * Isolate an optional decision observer. Whatever core hands it is passed through
 * as is; a synchronous throw or a rejected promise is swallowed, so an observer
 * can never change, delay or break what is served. Returns undefined when
 * `onDecision` is not a function, so nothing is wired.
 * @param {unknown} onDecision
 * @returns {((snapshot: unknown) => void) | undefined}
 */
function wrapOnDecision(onDecision) {
  if (typeof onDecision !== "function") return undefined;
  return function safeOnDecision(snapshot) {
    try {
      Promise.resolve(onDecision(snapshot)).catch(() => {});
    } catch {
      // Observer failures never reach serving.
    }
  };
}

/**
 * Build the request handler for one enrolled path list. `readerNoTransform` is
 * passed per request, so one handler serves requests with different env flags.
 * @param {string[]} enrolled
 * @param {(request: Request) => Promise<Response>} upstream
 * @param {((snapshot: unknown) => void) | undefined} safeOnDecision
 * @returns {(request: Request, readerNoTransform?: boolean) => Promise<Response>}
 */
function makeHandler(enrolled, upstream, safeOnDecision) {
  return async function handleRequest(request, readerNoTransform = false) {
    let eligible = false;
    try {
      eligible = enrolled.length > 0 && shouldOptimize(request, enrolled);
    } catch {
      eligible = false;
    }
    // Browsers and every ineligible request: stream straight through, no buffering.
    if (!eligible) return upstream(request);

    const originResponse = await upstream(request);
    let result;
    try {
      result = await (safeOnDecision
        ? optimize(request, originResponse, enrolled, { onDecision: safeOnDecision })
        : optimize(request, originResponse, enrolled));
    } catch {
      // Fail toward the original. optimize reads a clone, so the body is intact.
      return originResponse;
    }
    // core returns the untouched origin object on every bypass or no-op, and a
    // new Response only for generated reader output. Only that copy is changed.
    // Outside the try above: after a rewrite the origin body is already consumed.
    if (readerNoTransform && result !== originResponse) {
      try {
        result.headers.set("cache-control", "private, no-store, no-transform");
      } catch {
        // Keep the valid reader response with its default private, no-store.
      }
    }
    return result;
  };
}

/**
 * The test hook shared by every Marque adapter.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response>, onDecision?: (snapshot: unknown) => unknown }} options
 * @returns {(request: Request) => Promise<Response>}
 */
export function createHandleRequest({ paths = DEFAULT_PATHS, upstream = (request) => fetch(request), onDecision } = {}) {
  // Only core's own decision snapshot reaches the observer; this adapter adds nothing.
  const handler = makeHandler(normalizePaths(paths), upstream, wrapOnDecision(onDecision));
  return function handleRequest(request) {
    return handler(request);
  };
}

/**
 * Build a Worker module object. `env.MARQUE_PATHS` (comma-separated exact paths)
 * overrides `paths` when set. `onDecision` is optional and off by default.
 * `env.MARQUE_READER_NO_TRANSFORM` set to the exact string "true" adds
 * `no-transform` to generated reader output only. Default off.
 * @param {{ paths?: string[], upstream?: (request: Request) => Promise<Response>, onDecision?: (snapshot: unknown) => unknown }} options
 */
export function createWorker({ paths = DEFAULT_PATHS, upstream = (request) => fetch(request), onDecision } = {}) {
  const safeOnDecision = wrapOnDecision(onDecision);
  const fallback = makeHandler(normalizePaths(paths), upstream, safeOnDecision);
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
      const readerNoTransform = Boolean(env && env.MARQUE_READER_NO_TRANSFORM === "true");
      const override = env && typeof env.MARQUE_PATHS === "string" ? env.MARQUE_PATHS.trim() : "";
      if (!override) return fallback(request, readerNoTransform);
      let handler = byEnv.get(override);
      if (!handler) {
        handler = makeHandler(normalizePaths(override), upstream, safeOnDecision);
        byEnv.set(override, handler);
      }
      return handler(request, readerNoTransform);
    },
  };
}

// Ready for `wrangler deploy`. The global fetch is resolved per request, so the
// Worker's subrequest goes to the origin through Cloudflare's cache.
export default createWorker();
