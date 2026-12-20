// Offline origin for the Kestrel sample site. Pure Web API: Request in, Response out.
// Deterministic, so a test can fetch twice and compare byte for byte.
import { ACCOUNT_HTML, APP_HTML, ESTIMATOR_HTML, MIGRATION_HTML, PRICING_HTML } from "./pages.mjs";

export const ORIGIN_URL = "https://kestrel.example";
export const ENROLLED_PATHS = ["/pricing", "/guides/migration"];

const HTML = "text/html; charset=utf-8";
const LAST_MODIFIED = "Tue, 01 Dec 2026 09:00:00 GMT";

// What a CDN-fronted origin typically sends for a cacheable public page.
function publicPage(html, tag) {
  return {
    status: 200,
    body: html,
    headers: {
      "content-type": HTML,
      "content-length": String(new TextEncoder().encode(html).length),
      "cache-control": "public, max-age=300",
      "cdn-cache-control": "max-age=3600",
      "vercel-cdn-cache-control": "max-age=3600",
      "surrogate-control": "max-age=3600",
      etag: `"${tag}"`,
      "last-modified": LAST_MODIFIED,
      "accept-ranges": "bytes",
      vary: "Accept-Encoding",
    },
  };
}

const ROUTES = {
  "/pricing": () => publicPage(PRICING_HTML, "pricing-v3"),
  "/guides/migration": () => publicPage(MIGRATION_HTML, "migration-v2"),
  "/app": () => publicPage(APP_HTML, "app-shell"),
  "/pricing-estimator": () => publicPage(ESTIMATOR_HTML, "estimator-v1"),
  "/old-pricing": () => ({
    status: 301,
    body: null,
    headers: { location: `${ORIGIN_URL}/pricing`, "cache-control": "public, max-age=86400" },
  }),
  "/account": () => ({
    status: 200,
    body: ACCOUNT_HTML,
    headers: {
      "content-type": HTML,
      "cache-control": "private, no-store",
      "set-cookie": "kestrel_session=rotated; Path=/; HttpOnly; Secure; SameSite=Lax",
      vary: "Cookie",
    },
  }),
};

export async function fetchOrigin(request) {
  const { pathname } = new URL(request.url);
  const route = ROUTES[pathname];
  const page = route
    ? route()
    : { status: 404, body: "Not found", headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=60" } };
  const body = request.method === "HEAD" ? null : page.body;
  return new Response(body, { status: page.status, headers: page.headers });
}
