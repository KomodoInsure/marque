# Marque on Vercel and Next.js

Serves Marque's compact HTML to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on sites already deployed to Vercel. Browsers, hosted interactive browsers, search and indexing crawlers, and model training crawlers bypass Marque code completely. Installation needs no DNS or host move, no Middleware, no Firewall rules, no plan upgrade, and no external dependencies. All HTML rewriting runs in [`core/index.mjs`](../../core/index.mjs).

```
adapters/vercel/
  rewrites.mjs     marqueRewrites(paths) exact beforeFiles rules (16-header missing clause),
                   marqueHeaders(paths, headers) guard for existing headers() rules,
                   matchRewrite / compileHasValue offline model of Next's matcher
  handler.mjs      createHandler({ paths, upstream?, loadPage?, analytics?, waitUntil? }) -> { GET, HEAD, ... }
  index.mjs        re-exports plus createHandleRequest test hook
  vercel.json      identical rules for non-Next deployments
  vercel.test.mjs  offline test suite (node --test adapters/vercel/vercel.test.mjs)
```

Before enrolling a Next.js or React route, run the raw-response check in [`core/README.md`](../../core/README.md#checking-a-page-before-enrolling) to confirm prices and caveats exist in pre-hydration HTML and are free of streamed Suspense fallbacks or CSS-hidden conflicts.

## Request flow

1. Vercel routing checks one exact `beforeFiles` rewrite per enrolled path. It matches only when `User-Agent` carries a reader product token on token boundaries (matching `core.isReader` case-insensitively via character classes because Next compiles `has` values with no regex flags) and none of 16 headers is present (`x-marque-bypass`, `cookie`, `authorization`, `proxy-authorization`, `poppy-session`, `x-vercel-protection-bypass`, `x-vercel-set-bypass-cookie`, `x-prerender-revalidate`, `x-draft-mode`, `x-preview`, `x-preview-token`, `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`). Every other request reaches your app untouched.

   Vercel's route schema (`@vercel/routing-utils`) sets `maxItems: 16` on `has`/`missing` in both `vercel.json` `rewrites` and Next's compiled Build Output API routes, so a 17th entry fails deployment. Core's `UNSAFE_REQUEST_HEADERS` contains 23 headers. The 15 highest-priority unsafe headers sit in the rewrite `missing` clause alongside `x-marque-bypass` so credentials, sessions, previews, and RSC navigation never invoke Marque. The remaining 8 (`range`, `if-range`, `x-prerender-revalidate-if-generated`, `cf-access-jwt-assertion`, `cf-access-client-id`, `cf-access-client-secret`, `x-nextjs-data`, `x-middleware-subrequest`, exported as `HANDLER_ONLY_HEADERS`) are enforced by the handler and `core.shouldOptimize`, returning the app's page unchanged without forwarding credentials.
2. Matching requests route to `/api/marque/<path>` (the homepage `/` routes to `/api/marque/__root` so it reaches a catch-all route, and `/__root` itself cannot be enrolled). Any path outside `paths` returns `404` (`/api/marque/account`, `/api/marque/..%2faccount`).
3. The handler fetches the original URL on its own deployment with `x-marque-bypass: 1` and `cache: "no-store"`, stripping credentials, preview tokens, and Vercel/Next internal routing headers (`x-matched-path`, `x-invoke-*`, `x-vercel-id`, `x-nextjs-rewrite`, `x-middleware-invoke`). The rewrite's `missing` clause sends that subrequest to the real page to prevent loops. Alternatively, passing `loadPage(path, request)` reads prebuilt HTML directly without a self-fetch. `loadPage` runs only when `core.shouldOptimize` accepts the original request and no `cf-access-*` header is present, while `HEAD`, `POST`, query strings, `Cookie`, `RSC`, `Range`, and `no-transform` always self-fetch the real app.
4. The handler returns `optimize(originalRequest, page, paths)`. Rewritten responses carry `Cache-Control: private, no-store` and `Vary` including `User-Agent`, with `Vercel-CDN-Cache-Control`, `CDN-Cache-Control`, `ETag`, Next/Vercel cache-status headers, and other stale headers removed. Ineligible responses return unchanged.

Safety checks enforced in tests cover recursion blocking (`x-marque-bypass` returns `404` with `x-marque: loop-blocked` if routing loops), zero credential forwarding on self-fetches, and harmless spoofing because `User-Agent` is an unverified format hint on public pages only (see [`core/README.md`](../../core/README.md#user-agents)).

## Setup for Next.js App Router

Copy `core/`, `analytics/`, and `adapters/vercel/` into your repository, keeping their relative layout (for example `lib/marque/{core,analytics,adapters/vercel}`). `handler.mjs` imports all three, so when you upgrade an older copy, add `analytics/` too or the build fails, even with analytics off. Next 16 builds with Turbopack, which rejects imports outside the project root, so referencing a Marque checkout elsewhere on disk fails during `next build`.

```js
// next.config.mjs
import { marqueRewrites } from "./lib/marque/adapters/vercel/rewrites.mjs";

const MARQUE_PATHS = ["/pricing", "/guides/migration"];

export default {
  async rewrites() {
    return { beforeFiles: marqueRewrites(MARQUE_PATHS) };
    // If you already define rewrites, merge into beforeFiles and preserve afterFiles and fallback.
  },
};
```

```js
// app/api/marque/[...path]/route.js
import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";

export const dynamic = "force-dynamic"; // required so Next never caches this handler
export const runtime = "nodejs";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
});
```

Exporting all seven HTTP methods ensures a reader `HEAD` or `POST` that matches the rewrite passes through to your page cleanly without returning `405`. Keep `MARQUE_PATHS` in one shared module imported by both files so rules and handler stay aligned. This default install adds no `headers()` rule and leaves browser caching unchanged.

### Cache headers on Next.js routes

Core rewrites only HTTP `200` `text/html` responses whose `Cache-Control` includes `public` and excludes `private`, `no-store`, and `no-transform`. Observed headers from Next.js App Router routes (tested on Next 16.5.3 `next start`) behave as follows.

| Enrolled route | `Cache-Control` emitted by Next | Default Marque install |
| --- | --- | --- |
| Route Handler (`route.js`) setting `cache-control: public, max-age=300` | As set | Optimized |
| Static prerendered `page.js` | `s-maxage=31536000` | Passed through (no `public`), use `loadPage` below |
| Dynamic `page.js` (uses `headers()`, cookies, or `force-dynamic`) | `private, no-cache, no-store, max-age=0, must-revalidate` | Passed through, ineligible |

Never add a `headers()` rule setting `Cache-Control: public` on an enrolled path in `next.config.mjs` or `vercel.json`, even wrapped in `marqueHeaders`. Next applies `headers()` unconditionally by source path and across every method after the route responds, overriding route headers and turning `force-dynamic`, signed-in `Cookie`, or `POST` responses into `public`.

For static prerendered `page.js` routes, use `loadPage` below. It supplies `Cache-Control: public` only inside the Marque handler for requests core already approved, leaving Next's own static response and browser caching untouched.

### Static `page.js` with `loadPage`

When enrolled pages exist as HTML files bundled with the function (such as prerendered output copied at build time), pass `loadPage` to skip the self-fetch on eligible requests. `loadPage` receives the enrolled path (`"/"` for the homepage) and the original `Request`, returning a `Response` or `null` to fall back to self-fetch.

```js
// app/api/marque/[...path]/route.js
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/", "/pricing", "/guides/migration"],
  loadPage: async (path) => {
    const file = path === "/" ? "index.html" : path.slice(1) + ".html";
    const html = await readFile(join(process.cwd(), "marque-html", file)).catch(() => null);
    return html && new Response(html, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=300" },
    });
  },
});
```

Core reads that `cache-control` internally while always returning `private, no-store` to the reader, and browsers never hit this handler. Trace the HTML folder into the function bundle via `outputFileTracingIncludes` in `next.config.mjs`. Because `loadPage` reads static files without runtime state (status codes or `Set-Cookie`), use it for static public pages only.

### Existing `headers()` rules on enrolled paths

Next evaluates `headers()` by source path after rewrites, so a plain `{ source: "/pricing", headers: [...] }` rule overwrites the handler's `private, no-store` or adds `Vercel-CDN-Cache-Control` onto the reader variant (observed live on Next 16.5.3). Wrap existing header rules on enrolled paths with `marqueHeaders(paths, headers)` so they apply to every request outside the rewrite (`1 + 16 = 17` rules per path, counted toward Vercel's 2,048-route limit). Use `marqueHeaders` strictly to guard existing rules, never to inject `Cache-Control: public`.

## Setup for non-Next projects (`vercel.json`)

[`vercel.json`](./vercel.json) matches `marqueRewrites(["/pricing", "/guides/migration"])` verbatim. Copy its `rewrites` array into your project's `vercel.json`, update the paths, and create one function file per enrolled path at the rewrite destination. Standalone Vercel Functions outside Next.js route exact files and single-segment `[param]` files only, so a catch-all `api/marque/[...path].mjs` will not receive `/api/marque/guides/migration`.

```js
// lib/marque-paths.mjs
export const MARQUE_PATHS = ["/pricing", "/guides/migration"];
```

```js
// api/marque/pricing.mjs
import { createHandler } from "../../lib/marque/adapters/vercel/handler.mjs";
import { MARQUE_PATHS } from "../../lib/marque-paths.mjs";
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({ paths: MARQUE_PATHS });
```

```js
// api/marque/guides/migration.mjs
import { createHandler } from "../../../lib/marque/adapters/vercel/handler.mjs";
import { MARQUE_PATHS } from "../../../lib/marque-paths.mjs";
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({ paths: MARQUE_PATHS });
```

An enrolled homepage `/` maps to `api/marque/__root.mjs`. Wrap any existing `vercel.json` `headers` entries on enrolled paths with `marqueHeaders`. Regenerate `rewrites` after changing enrolled paths with this command.

```sh
node --input-type=module -e 'import {marqueRewrites} from "./adapters/vercel/rewrites.mjs"; console.log(JSON.stringify({rewrites: marqueRewrites(["/pricing","/guides/migration"])}, null, 2))'
```

On non-Next deployments, Vercel's route table evaluates `{ "handle": "filesystem" }` before `vercel.json` `rewrites`, so a static file such as `pricing.html` or `index.html` is served before the rewrite runs. Enroll rendered routes, or use the Next.js setup where `beforeFiles` runs before the filesystem.

Each rewrite rule uses all 16 allowed `missing` entries (`maxItems: 16`), so avoid appending extra items. Each enrolled path consumes 1 route out of Vercel's 2,048 routes per deployment (plus 17 per path when guarding existing headers with `marqueHeaders`).

## Opt-in response analytics

Analytics records whether each reader visit that reached the handler got the compact page. It is off by default, and turning it on never changes a response. Pass `analytics` to `createHandler`, either a function that receives each event or an options object.

```js
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  analytics: {
    jsonLog: true, // one JSON line per event through console.log, into Vercel's runtime logs
    environment: process.env.VERCEL_ENV, // previews are recorded as "test"
  },
});
```

`jsonLog: true` is synchronous and needs nothing else. To summarize the events, export the log messages, one JSON event per line, and run `node cli/check.mjs report events.jsonl` from a Marque checkout.

If your own sink is async, return its promise and pass `waitUntil` so Vercel does not suspend the function before the send finishes. The response never waits for it.

```js
import { after } from "next/server";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  analytics: (event) => fetch("https://collector.example/events", { method: "POST", body: JSON.stringify(event) }),
  waitUntil: (promise) => after(() => promise),
});
```

Each counted request produces one event whose `result` is `compact`, `original`, or `error`, with a `reason`. An event holds your configured path (or its `pageAliases` entry), the reader family, a timestamp, and byte counts. It never holds URLs, query strings, raw user agents, headers, IP addresses, HTML, or error messages. A sink that throws or rejects never affects serving.

- **Coverage is partial.** The 15 unsafe headers in the rewrite's `missing` clause (`Cookie`, `Authorization`, `RSC`, and so on) keep those requests off the handler, so they produce no event. Request-bypass counts are therefore lower than on adapters that see every request. On non-Next deployments, a static file served by the `filesystem` step never reaches the handler either.
- **Not counted:** browsers, crawlers, methods other than `GET`, the handler's own `404`s, and requests carrying `x-marque-bypass` or `x-middleware-subrequest`.
- **Vercel's own request logs can show one visit twice.** The self-fetch forwards the reader's `User-Agent`, so it looks like a second reader request. Marque events count the visit once, and `loadPage` avoids the self-fetch.

## Verify on a deployment

Alternate browser and reader `GET` requests to confirm cache isolation.

```sh
URL=https://your-site.example/pricing
for ua in "Mozilla/5.0 Chrome/131" "Claude-User/1.0" "Mozilla/5.0 Chrome/131" "ChatGPT-User/1.0"; do
  curl -s -o /dev/null -D - -A "$ua" "$URL" | grep -iE '^(HTTP|cache-control|vary|x-vercel-cache|content-length|vercel-cdn-cache-control)'
  echo ---
done
```

Browsers should keep your normal `cache-control`, show `x-vercel-cache: HIT` after warming, and return the full page even after reader requests. Readers should return `cache-control: private, no-store`, `User-Agent` in `vary`, no `vercel-cdn-cache-control`, a smaller body, and `x-vercel-cache: MISS` or absent. Also verify that `curl -s -A "Claude-User/1.0" -H 'Cookie: a=b' "$URL"` returns the full page.

## Caveats

- `headers()` rules in `next.config.mjs` and `headers` in `vercel.json` run after rewrites on the source path across all methods. Guard existing rules on enrolled paths with `marqueHeaders`, and never set `Cache-Control: public` through `headers()`.
- Because Vercel enforces `maxItems: 16` on `missing`, requests carrying one of the 8 handler-only headers reach the handler and return unoptimized. On Next 16.5.3 (`next start`), Next strips incoming `X-Nextjs-Data` internally before routing, so a public reader `GET` with that header reaches the handler as a plain reader `GET` and receives the public optimized page (`private, no-store`).
- Keep `has` and `missing` regexes free of inline flags such as `(?i)`. Next compiles values as `new RegExp("^" + value + "$")` with no flags, so `(?i)` throws a `SyntaxError` on every request to that path (returning `500` to browsers too). `compileHasValue` in `rewrites.mjs` mirrors Next's compiler.
- Next's matcher treats empty header values as absent, so `Cookie:` with an empty value reaches the handler, where core sees the header and passes the page through unoptimized.
- Next redirects `RSC: 1` requests (`307` to `?_rsc=...`), and `missing: rsc` keeps follow-ups on the normal route so RSC payloads never reach Marque.
- Next appends `rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch` to `Vary` on App Router responses, duplicating those four tokens alongside the self-fetched page's `Vary` while keeping `User-Agent` present.
- With default `trailingSlash: false`, Next redirects `/pricing/` with `308` to `/pricing` before rewrites run.
- Next 14 caches `GET` Route Handlers and `fetch()` by default, so keep both `export const dynamic = "force-dynamic"` and `cache: "no-store"` in the handler.
- Vercel Deployment Protection rejects unauthenticated self-fetches on protected previews. Test on production or use `loadPage`, keeping protection-bypass tokens excluded from the rewrite.
- Path matching is exact and case-sensitive. Raw files in `public/` may serve before `beforeFiles` rewrites, so enroll rendered routes.
- Each reader request costs one function invocation plus one internal fetch (zero internal fetches with `loadPage`), while browsers incur zero extra invocations.
- Avoid downstream CDN rules that force a TTL on enrolled paths.

## Rollback

Remove `marqueRewrites(...)` from `beforeFiles` (or the Marque entries from `vercel.json` `rewrites`) and redeploy. Readers return to the original page immediately. The `/api/marque` route can stay or be deleted later because direct requests return only the public page or `404`.

## Tests

```sh
node --test adapters/vercel/vercel.test.mjs
```

Runs the shared Kestrel acceptance suite (`integration/acceptance/harness.mjs`) through the offline rewrite matcher and handler against real `core/index.mjs`, plus unit tests covering the 16-header `missing` cap, handler-only bypass headers, `loadPage` gating and homepage `/` mapping, flag-free Next regex compilation, `marqueHeaders` complement rules, internal routing header stripping, loop blocking, open-proxy `404`s, `vercel.json` parity, stale header removal, and opt-in analytics (outcomes, uncounted traffic, sink isolation, and redaction).
