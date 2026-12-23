// Constants and checks every Vercel entry point must agree on. No imports, so the prebuilt Edge
// function can carry this file without the routing rules or the HTML optimizer.

/** Next/Vercel cache-status response headers. They describe the original page, never a compact response. */
export const CACHE_STATUS_HEADERS = Object.freeze([
  "x-nextjs-cache", "x-nextjs-prerender", "x-nextjs-stale-time", "x-vercel-cache",
]);

/** Rewrite destination segment for the enrolled homepage "/" (a catch-all route needs one segment). */
export const ROOT_SEGMENT = "/__root";

/**
 * Throws unless `path` is one exact, literal URL path that can be enrolled.
 * @param {unknown} path
 * @throws {TypeError}
 */
export function assertExactPath(path) {
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//")) {
    throw new TypeError(`marque: enrolled path must start with a single "/": ${JSON.stringify(path)}`);
  }
  // Exact paths only: no path-to-regexp params, wildcards, groups, queries or traversal.
  if (/[:*?+()[\]{}#\\%\s]/.test(path) || /(^|\/)\.\.?(\/|$)/.test(path) || path.includes("//")) {
    throw new TypeError(`marque: enrolled path must be an exact literal path: ${JSON.stringify(path)}`);
  }
  if (path === ROOT_SEGMENT) {
    throw new TypeError(`marque: ${ROOT_SEGMENT} is reserved for the homepage rewrite; enroll "/" instead`);
  }
}
