# Marque on Vercel / Next.js

Serves Marque's compact HTML to user-initiated AI readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on a site that already deploys to Vercel. Browsers, crawlers and training bots never reach Marque code. It needs no DNS or host move, no Middleware, no Firewall rules, no plan upgrade and no npm dependency. The HTML work is `core/`'s `optimize`; this folder is only routing and one Route Handler.

```
adapters/vercel/
  rewrites.mjs     marqueRewrites(paths) → exact beforeFiles rules (16-header missing clause);
                   marqueHeaders(paths, headers) → guard for headers() rules a site already has;
                   matchRewrite / compileHasValue (offline model of Next's matcher)
  handler.mjs      createHandler({ paths, upstream?, loadPage? }) → { GET, HEAD, ... }
  index.mjs        re-exports + createHandleRequest (test hook: rules + handler)
  vercel.json      the same rules for non-Next projects
  vercel.test.mjs  node --test adapters/vercel/vercel.test.mjs   (offline)
```

## How a request flows

1. Vercel routing checks one `beforeFiles` rewrite per enrolled path. It matches only when the user-agent has a reader token (same token boundaries as `core.isReader`, any letter case, spelled with character classes because Next compiles `has` values with no regex flags) **and** none of these 16 headers is present: `x-marque-bypass`, `cookie`, `authorization`, `proxy-authorization`, `poppy-session`, `x-vercel-protection-bypass`, `x-vercel-set-bypass-cookie`, `x-prerender-revalidate`, `x-draft-mode`, `x-preview`, `x-preview-token`, `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`. Everything else is served by your app as today.

   Sixteen is Vercel's hard limit: `@vercel/routing-utils` declares `has`/`missing` with `maxItems: 16`, for `vercel.json` `rewrites` and for the Build Output API routes Next's `beforeFiles` compiles to, so a 17th entry fails the deploy. Core's `UNSAFE_REQUEST_HEADERS` has 23 entries; the 15 in the rule are the ones that must never reach Marque code at all (credentials, session, preview/protection bypass, RSC/router/action). The other 8 (`range`, `if-range`, `x-prerender-revalidate-if-generated`, `cf-access-jwt-assertion`, `cf-access-client-id`, `cf-access-client-secret`, `x-nextjs-data`, `x-middleware-subrequest`, exported as `HANDLER_ONLY_HEADERS`) are enforced by the handler and `core.shouldOptimize`: a reader request carrying one is rewritten, gets the app's page back unchanged, and none of the credential ones is forwarded anywhere.
2. A match goes to `/api/marque/<path>` (the homepage `/` goes to `/api/marque/__root`, because `/api/marque/` would not reach a catch-all route; `/__root` itself can't be enrolled). The handler accepts only exact enrolled paths and answers 404 to anything else (`/api/marque/account`, `/api/marque/..%2faccount`, …). It is not an open proxy.
3. The handler loads the page **either** by fetching its own deployment at the original URL with `x-marque-bypass: 1` and `cache: "no-store"`, without credentials, preview tokens or Vercel/Next internal routing headers (`x-matched-path`, `x-invoke-*`, `x-vercel-id`, `x-nextjs-rewrite`, `x-middleware-invoke`, …) (the rule's `missing` clause sends that subrequest to the real page; this is the loop guard), **or** from `loadPage(path, request)` if you give one (no self-fetch). `loadPage` is used only when `core.shouldOptimize` accepts the original request (reader user-agent, plain `GET`, no query, none of core's 23 unsafe headers, no `Cache-Control: no-transform` and no malformed request `Cache-Control`) and no `cf-access-*` header is present; `HEAD`, `POST`, `?plan=team`, `Cookie`, `RSC`, `Range`, `no-transform` and the like always self-fetch, so they get the app's real answer. The self-fetch only ever targets the same origin and the enrolled path.
4. It returns `optimize(originalRequest, page, paths)`. An optimized response carries `Cache-Control: private, no-store` and `Vary: User-Agent`, with `Vercel-CDN-Cache-Control`, `CDN-Cache-Control`, `ETag` and the other stale headers removed. Anything ineligible comes back unchanged.

Safety properties the tests prove:

- **No recursion.** A request that already carries `x-marque-bypass` never matches the rewrite, and the handler itself answers it with `404` (`x-marque: loop-blocked`) without fetching anything. Even if routing were misconfigured to send the self-fetch back into the handler, it stops after one hop.
- **No credential forwarding.** The self-fetch never carries `cookie`, `authorization`, `proxy-authorization`, `poppy-session`, `cf-access-*`, preview/bypass tokens or `x-middleware-subrequest`, and goes only to the same origin. A request that has any of them, or any framework/RSC header, is never optimized.
- **Spoofing is harmless.** Anyone can send `Claude-User` or `x-marque-bypass`; they get the public page. The user-agent is a format hint, not access control. Enroll only public pages.

## Setup: Next.js App Router

Copy `adapters/vercel/` and `core/` into the repo (for example under `lib/marque/`). Next 16 builds with Turbopack, which refuses imports from outside the project root (`Module not found: Can't resolve '/abs/path/marque/...'`), so an absolute import of a Marque checkout elsewhere on disk fails at `next build`. `next.config.mjs` itself is loaded by Node and could import from anywhere, but the route handler can't.

```js
// next.config.mjs
import { marqueRewrites } from "./lib/marque/adapters/vercel/rewrites.mjs";

const MARQUE_PATHS = ["/pricing", "/guides/migration"];

export default {
  async rewrites() {
    return { beforeFiles: marqueRewrites(MARQUE_PATHS) };
    // Already have rewrites? Merge: { beforeFiles: [...marqueRewrites(MARQUE_PATHS), ...yours.beforeFiles], afterFiles, fallback }
  },
};
```

```js
// app/api/marque/[...path]/route.js
import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";

export const dynamic = "force-dynamic";   // required: never cache this handler
export const runtime = "nodejs";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
});
```

Non-`GET` methods are exported so a reader `POST`/`HEAD` that the rule rewrites is passed through to the page instead of getting a 405. They never optimize.

Keep the path list in one module and import it in both files so the rules and the handler can't drift.

That is the whole default install: one `rewrites()` entry and one route file. It adds **no** `headers()` rule and changes no browser caching at all.

### Cache headers on enrolled pages: which routes Marque can optimize

Core rewrites only a `200` `text/html` response whose `Cache-Control` contains `public` and no `private`/`no-store`/`no-transform`. What real Next.js App Router routes emit (seen on `next start`, Next 16.5.3):

| Enrolled route | `Cache-Control` Next sends | Marque, default install |
| --- | --- | --- |
| Route Handler (`route.js`) that sets `cache-control: public, max-age=300` | as set | optimized |
| Static `page.js` (prerendered) | `s-maxage=31536000` | passed through (no `public`); use `loadPage` below |
| Dynamic `page.js` (uses `headers()`/cookies, or `force-dynamic`) | `private, no-cache, no-store, max-age=0, must-revalidate` | passed through, never optimizable |

**Do not add a `headers()` rule that sets `Cache-Control: public` on an enrolled path** (in `next.config.mjs` or `vercel.json`), not even one built with `marqueHeaders`. Next applies `headers()` unconditionally, by source path and for every method, after the route has answered, and it overrides what the route emitted. Such a rule turns a `force-dynamic` page's `private, no-cache, no-store`, a response rendered for a `Cookie`/session, or a `POST` handler's `private, no-store` into `public`, so browsers and any shared cache in front of Vercel may store and replay personalized or mutation responses. A default installation must never do that, and Marque does not need it.

For a static `page.js`, use `loadPage` (next section): it supplies `Cache-Control: public` only on the page it hands to core, inside the Marque handler, and only for requests core already accepts. Browsers keep Next's own static response and caching, untouched.

### Static `page.js`: serve from files with `loadPage` (no self-fetch)

If the enrolled pages exist as HTML files in the function bundle (for example the prerendered output copied at build time), pass `loadPage`. It is called only for requests Marque may optimize (`core.shouldOptimize` passes: reader user-agent, plain `GET`, no query string, no credential/preview/range/RSC header, no `Cache-Control: no-transform` or malformed request `Cache-Control`); everything else self-fetches the real page. It receives the enrolled path (`"/"` for the homepage) and the original request, and returns a `Response` (or `null` to fall back to the self-fetch).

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

The `cache-control` here is read only by core inside the handler; the reader response always leaves as `private, no-store`, and browsers never see this response. Make sure those files are traced into the function (`outputFileTracingIncludes` in `next.config.mjs`). `loadPage` sees only static files, so it misses runtime state (status, `Set-Cookie`). Use it only for pages that are static and public.

### Sites that already have `headers()` rules on enrolled paths

Next applies `headers()` after the rewrite, on top of the handler's response: a plain `{ source: "/pricing", headers: [...] }` rule replaced the handler's `private, no-store` on the optimized reader body (seen live on Next 16.5.3), and a plain `Vercel-CDN-Cache-Control` rule was added to it. If you already have such rules on an enrolled path, generate them with `marqueHeaders(paths, headers)` instead. It emits the exact complement of the rewrite (one rule with the reader user-agent `missing`, plus one rule per `missing` header with that header `has`), so your existing headers keep reaching every request except the reader variant. That is `1 + 16 = 17` header rules per enrolled path, and each counts toward Vercel's limit of 2,048 routes (rewrites, redirects, headers) per deployment. `marqueHeaders` is a guard for existing rules, not a way to make a route eligible: never use it (or any `headers()` rule) to force `Cache-Control: public` on dynamic, personalized or `POST`-handling routes.

## Setup: non-Next projects (`vercel.json`)

`vercel.json` in this folder is exactly `marqueRewrites(["/pricing", "/guides/migration"])` under `rewrites` (a test keeps them equal). Copy its `rewrites` array into your project's `vercel.json`, edit the paths, and add **one function file per enrolled path**, at the rewrite destination. Standalone Vercel Functions (`api/` outside Next.js) do not route catch-all `[...path]` filenames, only exact files and single-segment `[param]` files, so a `api/marque/[...path].mjs` would never receive `/api/marque/guides/migration`.

```js
// lib/marque-paths.mjs: one list for the rules and every function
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

Every method is exported so a reader `HEAD`/`POST`/… that the rule rewrites is passed through to the page instead of getting a `405`. The handler reads the target from the URL path, so each file can carry the full list. An enrolled homepage `/` needs `api/marque/__root.mjs`.

If you already set headers on enrolled paths in `vercel.json` `headers`, generate those entries with `marqueHeaders(paths, [...])` for the same reason as in Next (`headers` apply after the rewrite). Don't add a `Cache-Control: public` rule to make a page eligible.

Adding a path means a new rule and a new function file. To regenerate the rules after changing paths:

```sh
node --input-type=module -e 'import {marqueRewrites} from "./adapters/vercel/rewrites.mjs"; console.log(JSON.stringify({rewrites: marqueRewrites(["/pricing","/guides/migration"])}, null, 2))'
```

**Static files win on non-Next projects.** Vercel's route table puts `{ "handle": "filesystem" }` before `vercel.json` `rewrites`, so an existing static file (`pricing.html`, `index.html`) is served before the rewrite is ever checked. Enroll paths that are not plain static files, or use the Next.js setup (`beforeFiles` runs before the filesystem). If the reader `curl` below still returns the full page, the static file is winning.

**Limits.** Each rule carries `missing.length === 16` items, Vercel's schema maximum (`maxItems: 16`); don't append more headers to it. Each enrolled path is one route out of Vercel's 2,048 per deployment (17 more per path if you use `marqueHeaders`).

## Verify on the deployment (alternating browser / reader)

```sh
URL=https://your-site.example/pricing
for ua in "Mozilla/5.0 Chrome/131" "Claude-User/1.0" "Mozilla/5.0 Chrome/131" "ChatGPT-User/1.0"; do
  curl -s -o /dev/null -D - -A "$ua" "$URL" | grep -iE '^(HTTP|cache-control|vary|x-vercel-cache|content-length|vercel-cdn-cache-control)'
  echo ---
done
```

Expect, every time:

- **Browser:** your normal `cache-control`, and `x-vercel-cache: HIT` after the first request. The body is the full page.
- **Reader:** `cache-control: private, no-store`, `vary` including `User-Agent`, no `vercel-cdn-cache-control`, a smaller body. `x-vercel-cache` is `MISS` or absent: the variant is never stored.
- Browser responses never change after a reader request. Also check `curl -A Claude-User -H 'Cookie: a=b' $URL` returns the full page.

## Gotchas

- **`headers()` rules.** `headers()` in `next.config` and `headers` in `vercel.json` match the *source* path and are applied after the rewrite, for every method, overriding both the handler and your own routes. Never use one to force `Cache-Control: public` on an enrolled path: it would also make `force-dynamic`, cookie/session and `POST` responses `public`. Existing rules on enrolled paths must be built with `marqueHeaders` (see above); a plain rule lands on the reader variant (proven live).
- **16-header `missing` cap.** Vercel rejects a `has`/`missing` list longer than 16 (`maxItems: 16`). The rule is exactly 16; requests with one of the 8 handler-only headers (`Range`, `X-Nextjs-Data`, `Cf-Access-*`, …) reach the handler and come back unchanged. One exception seen live on `next start` (Next 16.5.3): Next deletes an incoming `X-Nextjs-Data` as an internal header before any route runs, so the handler sees a plain reader `GET` and serves the optimized public page (`private, no-store`). Nothing private is involved; the app itself never sees that header either.
- **No `(?i)` in `has` values.** Next compiles each `has`/`missing` value as `new RegExp("^" + value + "$")` with no flags. An earlier version of these rules started with `(?i)`; Next accepted it at build time and then threw `SyntaxError: Invalid regular expression … Invalid group` on every request to the enrolled path, so browsers got a 500 as well. If you hand-edit the rules, keep them flag-free; `compileHasValue` in `rewrites.mjs` compiles exactly as Next does.
- **Empty headers count as absent.** Next's matcher skips a header whose value is empty, so `Cookie:` with nothing after it does not block the rewrite. The handler still sees the header and passes the page through unoptimized.
- **RSC requests.** A request with `RSC: 1` is first redirected by Next itself (`307` to `?_rsc=…`), and the `missing: rsc` clause keeps the follow-up on the normal route. RSC payloads never reach Marque.
- **Duplicate `Vary`.** Next appends `rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch` to every App Router response, including the handler's, whose self-fetched page already had them. The reader `Vary` lists them twice. Harmless; `User-Agent` is present.
- **Trailing slash.** With the default `trailingSlash: false`, Next answers `/pricing/` with `308` to `/pricing` before rewrites run.
- **Next 14 caching.** Next 14 caches `GET` Route Handlers and `fetch()` by default. `export const dynamic = "force-dynamic"` is required, and the handler always self-fetches with `cache: "no-store"`. Don't remove either.
- **Deployment Protection.** Protected previews reject the self-fetch (it carries no viewer cookie, on purpose). Verify on production, or use `loadPage`. Don't forward the protection-bypass token; the rule deliberately excludes it.
- **Case.** Path matching is exact. `/PRICING` is not enrolled; if your routing matches sources case-insensitively, those requests reach the handler and get a 404, which is what Next would serve for them anyway.
- **Static files in `public/`** may be served before `beforeFiles` rewrites. Enroll rendered routes, not raw files.
- **Cost.** Each reader hit is one function invocation plus one internal fetch (none with `loadPage`). Browsers cost nothing extra.
- **Behind another CDN.** The variant is `private, no-store`, so a downstream cache never stores it. Don't add CDN rules that force a TTL on enrolled paths.

## Rollback (one step)

Remove the `marqueRewrites(...)` entry from `beforeFiles` (or the Marque entries from `vercel.json` `rewrites`) and deploy. Readers go back to the normal page immediately. The `/api/marque` route can stay; without the rewrite nothing reaches it except direct requests, which get the public page or a 404.

## Tests

```sh
node --test adapters/vercel/vercel.test.mjs
```

Runs the shared Kestrel acceptance suite (`integration/acceptance/harness.mjs`) through the rewrite matcher and handler against the real `core/index.mjs`, plus: `MISSING_HEADERS` is exactly the 16 priority headers (`<= 16`, every one from `core.UNSAFE_REQUEST_HEADERS`), the 8 handler-only headers are rewritten, passed through unoptimized and never forwarded as credentials, `loadPage` is bypassed for `no-transform`, malformed and combined-malformed `Cache-Control` and non-reader user-agents, the README maps `"/"` to `index.html` and recommends no `Cache-Control: public` rule, internal routing headers are stripped from the self-fetch, homepage `/` via `/api/marque/__root` (404 when not enrolled), `loadPage` never used for queries, credentials, RSC or non-`GET`, every `has` value compiles the way Next compiles it (no inline flags), case-insensitive reader matching without flags, `marqueHeaders` applies to exactly the requests the rewrite does not, Next/Vercel cache-status headers (`x-nextjs-cache`, …) stripped from optimized responses, empty credential headers never optimized, `vercel.json` equals `marqueRewrites(ENROLLED_PATHS)`, the user-agent rule agrees with `core.isReader`, both install paths (app render and `loadPage` from a temp file) produce identical reader HTML for Kestrel `/pricing`, loop and recursion guards, credential and RSC isolation, open-proxy 404s, and removal of a stale `Vercel-CDN-Cache-Control`.
