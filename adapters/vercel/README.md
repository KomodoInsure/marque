# Marque on Vercel and Next.js

Serves Marque's compact HTML to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on sites already deployed to Vercel. By default, browsers, hosted interactive browsers, search and indexing crawlers, and model training crawlers bypass Marque code completely. Installation needs no DNS or host move, no Firewall rules, no plan upgrade, and no external dependencies. Next.js and function-based sites need no Middleware either. Prebuilt static pages use a small one, added to an [existing Vercel build](#augmenting-an-existing-vercel-build-overlaymjs--komodoinsuremarqueverceloverlay) or to a [static site](#static-sites-via-build-output-api-v3-prebuiltmjs--prebuilt-runtimemjs). [`core/index.mjs`](../../core/index.mjs) does all the HTML rewriting, on request in the handler and at build time for prebuilt static pages. Two more options are off by default: [Markdown](#opt-in-markdown) for readers that ask for it, and [serving metrics](#serving-metrics) in analytics events. So are two for [other agents](#other-agents): `observeAgents` counts them, and `markdownByAccept` gives Markdown to other clients that ask for it. Static and overlay builds can also send those events [straight to PostHog](#direct-posthog-delivery---analytics-posthog--analyticsposthog), with no database or cron job.

```
adapters/vercel/
  rewrites.mjs     marqueRewrites(paths, options?) exact beforeFiles rules (16-header missing clause),
                   marqueHeaders(paths, headers, options?) guard for existing headers() rules,
                   matchRewrite / compileHasValue offline model of Next's matcher, and the canonical URL
                   and robots rules a page's Markdown carries as headers
  handler.mjs      createHandler({ paths, upstream?, loadPage?, analytics?, waitUntil?, cache?, markdown?,
                   markdownForReaders?, markdownByAccept?, observeAgents?, trustVercelVerifiedBot?,
                   getAgentEvidence?, siteOrigin?, metrics?, actions? }) -> { GET, HEAD, ... }
  cache.mjs        re-exports ../../cache/index.mjs, the optional compact page cache, for existing imports
  CACHE.md         guide to the compact page cache
  contracts.mjs    path and site origin checks, header names, and the Vary, Link, X-Robots-Tag, region,
                   Accept-Encoding, verified-bot and IP range rules shared by every entry point
  index.mjs        re-exports plus createHandleRequest test hook, which takes createHandler's options
  vercel.json      identical rules for non-Next deployments
  overlay.mjs      CLI and @komodoinsure/marque/vercel/overlay API that add Marque to an existing .vercel/output,
                   take it out again, or build one from static files (buildNativeStaticOutput)
  prebuilt.mjs     CLI and buildStaticOutput, which optimize enrolled pages and build .vercel/output for a
                   static site, plus an offline model of its routing
  prebuilt-bundle.mjs    function bundle, page optimization and routes shared by overlay.mjs and prebuilt.mjs
  prebuilt-runtime.mjs   createPrebuiltMiddleware({ paths, pages, responseHeaders?, analytics?, markdown?,
                   markdownForReaders?, markdownByAccept?, observeAgents?, getAgentEvidence?, markdownHeaders?, metrics? }), the Edge runtime that serves those compact pages
  middleware.mjs   createMiddleware({ paths, loadPage, analytics?, responseHeaders?, markdown?,
                   markdownForReaders?, markdownByAccept?, observeAgents?, trustVercelVerifiedBot?, getAgentEvidence?, siteOrigin?, metrics?, actions? }) for custom Edge middleware that loads and optimizes original HTML per request
  verify-pilot.mjs preview verifier for one enrolled path and one control path, with an offline rehearsal
  vercel.test.mjs, cache.test.mjs, overlay.test.mjs, prebuilt.test.mjs, markdown-metrics.test.mjs,
  agent-observation.test.mjs, agent-observation-dynamic.test.mjs, actions-dynamic.test.mjs,
  verify-pilot.test.mjs   offline test suites
```

Before enrolling a Next.js or React route, run the raw-response check in [`core/README.md`](../../core/README.md#checking-a-page-before-enrolling) to confirm prices and caveats exist in pre-hydration HTML and are free of streamed Suspense fallbacks or CSS-hidden conflicts.

## Request flow

1. Vercel routing checks one exact `beforeFiles` rewrite per enrolled path. It matches only when `User-Agent` carries a reader product token on token boundaries (matching `core.isReader` case-insensitively via character classes because Next compiles `has` values with no regex flags) and none of 16 headers is present (`x-marque-bypass`, `cookie`, `authorization`, `proxy-authorization`, `poppy-session`, `x-vercel-protection-bypass`, `x-vercel-set-bypass-cookie`, `x-prerender-revalidate`, `x-draft-mode`, `x-preview`, `x-preview-token`, `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`). Every other request reaches your app untouched. With the options for [other agents](#other-agents), each path gets up to four such rewrites.

   Vercel's route schema (`@vercel/routing-utils`) sets `maxItems: 16` on `has`/`missing` in both `vercel.json` `rewrites` and Next's compiled Build Output API routes, so a 17th entry fails deployment. Core's `UNSAFE_REQUEST_HEADERS` contains 23 headers. The 15 highest-priority unsafe headers sit in the rewrite `missing` clause alongside `x-marque-bypass` so credentials, sessions, previews, and RSC navigation never invoke Marque. The remaining 8 (`range`, `if-range`, `x-prerender-revalidate-if-generated`, `cf-access-jwt-assertion`, `cf-access-client-id`, `cf-access-client-secret`, `x-nextjs-data`, `x-middleware-subrequest`, exported as `HANDLER_ONLY_HEADERS`) are enforced by the handler and core's request policy, returning the app's page unchanged without forwarding credentials.
2. Matching requests route to `/api/marque/<path>` (the homepage `/` routes to `/api/marque/__root` so it reaches a catch-all route, and `/__root` itself cannot be enrolled). Any path outside `paths` returns `404` (`/api/marque/account`, `/api/marque/..%2faccount`).
3. The handler fetches the original URL on its own deployment with `x-marque-bypass: 1` and `cache: "no-store"`, stripping credentials, preview tokens, and Vercel/Next internal routing headers (`x-matched-path`, `x-invoke-*`, `x-vercel-id`, `x-nextjs-rewrite`, `x-middleware-invoke`). The rewrite's `missing` clause sends that subrequest to the real page to prevent loops. Alternatively, passing `loadPage(path, request)` reads prebuilt HTML directly without a self-fetch. `loadPage` runs only when core accepts the original request and no `cf-access-*` header is present, while `HEAD`, `POST`, query strings, `Cookie`, `RSC`, `Range`, `no-transform`, and [conditional requests](#conditional-requests) always self-fetch the real app. With the optional [`cache: true`](#optional-compact-page-cache-cache-true), a fresh cached compact page also needs no self-fetch.
4. The handler returns `optimize(originalRequest, page, paths)`. Rewritten responses carry `Cache-Control: private, no-store` and `Vary` including `User-Agent`, with `Vercel-CDN-Cache-Control`, `CDN-Cache-Control`, `ETag`, Next/Vercel cache-status headers, and other stale headers removed. With [`markdown: true`](#opt-in-markdown), `Vary` includes `Accept` too, and a reader that prefers Markdown can get that instead. Ineligible responses return unchanged.

Safety checks enforced in tests cover recursion blocking (`x-marque-bypass` returns `404` with `x-marque: loop-blocked` if routing loops), zero credential forwarding on self-fetches, and harmless spoofing because `User-Agent` is an unverified format hint on public pages only (see [`core/README.md`](../../core/README.md#user-agents)).

## Setup for Next.js App Router

Copy `core/`, `analytics/`, `cache/`, and `adapters/vercel/` into your repository, keeping their relative layout (for example `lib/marque/{core,analytics,cache,adapters/vercel}`). `handler.mjs` imports all four, so when you upgrade an older copy, add `analytics/` and `cache/` too or the build fails, even with both features off. Next 16 builds with Turbopack, which rejects imports outside the project root, so referencing a Marque checkout elsewhere on disk fails during `next build`.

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

Core rewrites only HTTP `200` `text/html` responses whose `Cache-Control` includes `public` or a strictly positive `s-maxage` and excludes `private`, `no-store`, and `no-transform`. Observed headers from Next.js App Router routes (tested on Next 16.5.3 `next start`) behave as follows.

| Enrolled route | `Cache-Control` emitted by Next | Default Marque install |
| --- | --- | --- |
| Route Handler (`route.js`) setting `cache-control: public, max-age=300` | As set | Optimized |
| Static prerendered `page.js` | `s-maxage=31536000` | Optimized (positive `s-maxage`); use `loadPage` below to avoid self-fetch |
| Dynamic `page.js` (uses `headers()`, cookies, or `force-dynamic`) | `private, no-cache, no-store, max-age=0, must-revalidate` | Passed through, ineligible |

Never add a `headers()` rule setting `Cache-Control: public` on an enrolled path in `next.config.mjs` or `vercel.json`, even wrapped in `marqueHeaders`. Next applies `headers()` unconditionally by source path and across every method after the route responds, overriding route headers and turning `force-dynamic`, signed-in `Cookie`, or `POST` responses into `public`.

For static prerendered `page.js` routes, you can also use `loadPage` below to read bundled HTML directly without a self-fetch, leaving Next's own static response and browser caching untouched.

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

Next evaluates `headers()` by source path after rewrites, so a plain `{ source: "/pricing", headers: [...] }` rule overwrites the handler's `private, no-store` or adds `Vercel-CDN-Cache-Control` onto the reader variant (observed live on Next 16.5.3). Wrap existing header rules on enrolled paths with `marqueHeaders(paths, headers)` so they apply to every request outside the rewrite (`1 + 16 = 17` rules per path, counted toward Vercel's 2,048-route limit). Give it the same [routing options](#routing) as `marqueRewrites`. Use `marqueHeaders` strictly to guard existing rules, never to inject `Cache-Control: public`.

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

On non-Next deployments, Vercel's route table evaluates `{ "handle": "filesystem" }` before `vercel.json` `rewrites`, so a static file such as `pricing.html` or `index.html` is served before the rewrite runs. Enroll rendered routes, use the Next.js setup where `beforeFiles` runs before the filesystem, [add Marque to the build output](#augmenting-an-existing-vercel-build-overlaymjs--komodoinsuremarqueverceloverlay), or [build a static site](#static-sites-via-build-output-api-v3-prebuiltmjs--prebuilt-runtimemjs).

Each rewrite rule uses all 16 allowed `missing` entries (`maxItems: 16`), so avoid appending extra items. Each enrolled path consumes 1 route out of Vercel's 2,048 routes per deployment (plus 17 per path when guarding existing headers with `marqueHeaders`). The options for [other agents](#routing) raise the first number to 2, 3, or 4.

## Optional compact page cache (`cache: true`)

Off by default. With `cache: true`, each function instance keeps compact pages in its own memory and reuses them for later eligible reader requests, with no dependencies. Instances can also [share pages through a store](#sharing-pages-between-instances). It works in the Next.js and non-Next setups above. The code lives in the top-level `cache/` folder (`@komodoinsure/marque/cache`). [`CACHE.md`](./CACHE.md) covers its cache rules, options, and invalidation.

```js
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  cache: true,
});
```

- **Stored pages.** The self-fetched page must be a `200` that core can optimize, with `Cache-Control: public` or a positive `s-maxage`, and either an explicit lifetime (`s-maxage`, `max-age`, or `Expires`) or an `ETag`. `Set-Cookie` prevents storage. So does a `Vary` that names anything beyond `Accept`, `Accept-Language`, `Accept-Encoding`, and the Next.js framework headers. A nonce in `Content-Security-Policy`, `Content-Security-Policy-Report-Only`, or `Link` prevents storing that variant completely. The cache never drops `Content-Security-Policy` to store a page, and the compact response is served directly with those headers intact.
- **Freshness.** A stored page is reused for the upstream lifetime that remains, up to 5 minutes. After that, a page with an `ETag` is revalidated with `If-None-Match`, and a `304` renews it. Cacheable fetches request `Accept-Encoding: identity` when the reader permits it, because a compressed `200` and an uncompressed `304` can carry different `ETag`s, and [`CACHE.md`](./CACHE.md#uncompressed-fetches) explains the `requestIdentityEncoding` option (default `true`) that controls this. A page without an `ETag` is fetched again. Upstream errors reach the reader as they are.
- **Public headers.** Compact responses keep `Cache-Control: private, no-store`, `User-Agent` in `Vary`, and no CDN cache or cache-status headers, so shared caches never store them. A reused page repeats a fixed list of safe headers, including `Content-Security-Policy`, `Strict-Transport-Security`, and `X-Robots-Tag`. It omits custom headers outside that list.
- **Scope.** Memory belongs to one instance and is lost when Vercel recycles it or you redeploy. The cache never stores pages returned by `loadPage` in `createHandler` or pages served by a custom `createMiddleware({ loadPage })`. If `loadPage` returns `null`, the handler self-fetches the page and may cache it. Sites built with [`overlay.mjs`](#augmenting-an-existing-vercel-build-overlaymjs--komodoinsuremarqueverceloverlay) or [`prebuilt.mjs`](#static-sites-via-build-output-api-v3-prebuiltmjs--prebuilt-runtimemjs) have their compact bytes compiled at build time and do not use this option.
- **Markdown.** With [`markdown: true`](#opt-in-markdown), the cache still holds compact HTML only. A request that prefers Markdown never reads, stores, or invalidates a cached page, so each one loads the page again. Cached HTML is sent with `Accept` in `Vary`, including pages stored before you turned Markdown on.

`cache` also accepts an options object, or a cache made with `createCompactHtmlCache()`, which `handler.mjs` exports. Create that cache once at module scope to call its `stats()`, `invalidate(url)`, `invalidatePath(pathname)`, or `clear()`. In memory, each call returns at once and affects only the instance that runs it.

The Next.js App Router adds framework headers to `Vary`, and `absentOnlyVaryHeaders` lets the cache store those pages.

- **`cache: true` or a plain options object.** `absentOnlyVaryHeaders` defaults to `FRAMEWORK_HEADERS`. If you set it yourself in an options object on the App Router, include `FRAMEWORK_HEADERS`.
- **A `createCompactHtmlCache()` instance.** It has no default for `absentOnlyVaryHeaders`. On the App Router, pass `absentOnlyVaryHeaders: FRAMEWORK_HEADERS`, imported from `rewrites.mjs`, when you create it.

### Sharing pages between instances

```js
cache: { store, frontCache: true, version: process.env.VERCEL_DEPLOYMENT_ID },
```

`store` comes from the opt-in Redis/Valkey module `@komodoinsure/marque/cache/redis`, or is your own. `frontCache: true` keeps local copies that the shared store confirms before every use, and `version` gives each deployment its own pages. Prefer this form over a cache you make yourself. `createHandler` then sets `absentOnlyVaryHeaders` for you, and it works even when `@komodoinsure/marque/cache` is installed separately from a copied `adapters/vercel/`.

- **Purges** return promises and reach every instance with the same `namespace` and `version`.
- **Limits.** Marque caps variants per URL, entry size, and lifetime. How much the store holds in total is up to its own `maxmemory` and eviction policy.
- **Separate servers.** Give this disposable, evicting cache a different Redis/Valkey server from any [durable analytics queue](../../analytics/QUEUE.md), which needs `noeviction`.
- **Outages.** Readers get the page from the origin. An instance does not reuse content it knows was withdrawn once the store is back, but it cannot tell other instances during a partition. Keep `maxTtlMs` short, purge again after recovery, or deploy with a new `version`.

See [`CACHE.md`](./CACHE.md#share-pages-between-instances) for details and [`cache/README.md`](../../cache/README.md) for the store contract and Redis/Valkey setup.

### Enabling, checking, and rolling back

1. Confirm that the enrolled page sends `Cache-Control: public` with a lifetime or an `ETag`. Add `cache: true` and deploy to a preview without Deployment Protection, which would block the self-fetch.
2. Run the alternating requests in [Verify on a deployment](#verify-on-a-deployment) several times. Browsers must always get the full page. Readers must always get the compact page with `private, no-store`, and `x-vercel-cache` must never be `HIT` for them. A visit answered from the cache adds no self-fetch to Vercel's request logs.
3. Repeat a reader request with `Cookie: a=b` and confirm that it returns the full page.
4. Change the page and confirm that readers get the new version once the upstream lifetime has passed. With a shared store, also `await` a purge and confirm that the next reader request gets the new version.
5. To roll back, set `cache: false` or remove `cache`, then redeploy. Readers still get compact pages, optimized on each request.

## Opt-in site actions (dynamic routes)

Off by default. Name a read-only `GET` endpoint on your own site, and Marque describes it on the enrolled page you choose, as a form in compact HTML and under `## Actions` in Markdown. Use this when a page has a search or lookup that only works with JavaScript, so that an AI reader cannot see how to call it. This section is about `createHandler`, `createHandleRequest`, and `createMiddleware`, which optimize pages per request.

Put the configuration in one module. This one describes an availability lookup at `/api/availability` on the page `/products`:

```js
// lib/marque-actions.mjs
export const MARQUE_PATHS = ["/products", "/pricing"];
export const SITE_ORIGIN = "https://example.com"; // your public origin, also on previews
export const ACTIONS = [{
  path: "/products",
  title: "Check availability",
  endpoint: "/api/availability",
  fields: [
    { name: "sku", label: "Product", type: "select", required: true, options: [{ value: "desk", label: "Desk" }, { value: "chair", label: "Chair" }] },
    { name: "store", label: "Store", type: "select", required: true, options: [{ value: "north", label: "North" }, { value: "south", label: "South" }] },
  ],
}];
```

**Next.js App Router.** Pass it to the handler. The rewrites do not change, apart from any path you newly enroll:

```js
// app/api/marque/[...path]/route.js
import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";
import { ACTIONS, MARQUE_PATHS, SITE_ORIGIN } from "../../../../lib/marque-actions.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: MARQUE_PATHS, actions: ACTIONS, siteOrigin: SITE_ORIGIN,
});
```

**Standalone Vercel Functions.** Make the same call in the function file of each enrolled path, here `api/marque/products.mjs`, with the imports starting at `../../lib/`.

**Your own middleware.** `createMiddleware` takes the same two options:

```js
const marque = createMiddleware({ paths: MARQUE_PATHS, loadPage, actions: ACTIONS, siteOrigin: SITE_ORIGIN });
```

Copy `core/` and `adapters/vercel/` together when you upgrade. With an older `core/`, the build fails on the missing `prepareActions` export.

### Rules for the configuration

- **The endpoint is yours.** It must be on the same origin, answer a plain `GET`, and change nothing. Marque describes it and never calls it, so Marque cannot check any of that. It may not be an enrolled path, or be under `prefix` (`/api/marque`) in the handler or `internalPath` in the middleware.
- **`siteOrigin` is required, even with `markdown: false`.** It is never inferred from the request, whose host may be a preview. It must be `https`, or `http` on a loopback host such as `http://127.0.0.1:3000` for local testing.
- **Mistakes stop the start.** `null`, an unknown key, or a `path` that is not enrolled throws a `TypeError`. `undefined` and `[]` mean off. There is no environment variable for `actions`.

### Who gets the action

| Request for a page with an action | Answer |
| --- | --- |
| Reader that does not prefer Markdown, or any reader with `markdown: false` | Compact HTML with the action, if it fits; otherwise ordinary compact HTML without it. Never Markdown |
| Reader that prefers Markdown, with [`markdown: true`](#opt-in-markdown) | If both formats can carry the action, the smaller one. If only one can, that one: Markdown with the action then only has to be smaller than the original, even if compact HTML without the action is smaller still. If neither can, ordinary Markdown or compact HTML without the action |
| Other client that prefers Markdown, with [`markdownByAccept: true`](#other-agents) | Markdown with the action, if it fits; otherwise smaller ordinary Markdown without the action when only that fits, or the original page. Never compact HTML |
| Everyone else, such as browsers and crawlers | The original page, unchanged |

- **Your own `htmlToMarkdown` is not called on these paths.** Core writes their Markdown, so a converter cannot drop or change an action. It still runs for every other enrolled path. Your own `prefersMarkdown` works as before.
- **These paths skip the [compact page cache](./CACHE.md#which-requests-use-it).** Each reader request loads the page again, even with `cache: true` or a shared store. Other enrolled paths are cached as before.
- **Response events do not change.** They have no field for actions, and calls to your endpoint appear only in your own logs. To count the pages served with an action, [give it an alias](#count-the-actions-that-readers-see).

### Check that the action fits

Every rewritten page must be smaller than the original, action included. The two formats are checked separately, so an action can fit in one and not in the other, and a reader that prefers Markdown gets the one that has it. When neither can carry the action, the [usual size rule](#opt-in-markdown) applies, and the client gets the ordinary compact HTML or Markdown **without** it, as if you had not configured it. No response event says so. Check both formats after each deployment, and again when the page or the action changes:

```sh
PAGE=https://example.com/products
curl -s -A 'Claude-User/1.0' -H 'Accept: text/html' "$PAGE" | grep -c '/api/availability'
curl -s -A 'Claude-User/1.0' -H 'Accept: text/markdown' "$PAGE" | grep '^Endpoint:.*/api/availability' # needs markdown: true
```

The first command must print at least `1`, and the second must print the endpoint on `https://example.com`. If your page already mentions the endpoint, search for the action's title instead. If the action is missing, shorten its labels and options. If only the first prints `0`, compact HTML could not carry the action, and only readers that prefer Markdown get it. If only the second prints nothing, the reader got compact HTML with the action instead, because the Markdown could not carry it or was no smaller.

### Count the actions that readers see

Off by default. With [`analytics`](#opt-in-response-analytics) on, `actionIds` gives an action an alias, by its endpoint path. `createHandler`, `createHandleRequest`, and `createMiddleware` all take it:

```js
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: MARQUE_PATHS, actions: ACTIONS, siteOrigin: SITE_ORIGIN,
  analytics: { jsonLog: true, environment: process.env.VERCEL_ENV },
  actionIds: { "/api/availability": "check_stock" },
});
```

Each page served with that action then adds one `marque.action.v1` event, after the unchanged `marque.response.v1`:

```json
{"schema":"marque.action.v1","ts":"2026-12-21T17:51:16Z","environment":"production","adapter":"vercel","page":"/products","action":"check_stock","stage":"exposure","reader":"Claude-User","format":"html","outcome":null}
```

- **It counts pages served, not calls.** `stage` is always `exposure` here. Your site runs the endpoint, so it counts calls, results, and conversions itself, for example with the [same schema](../../analytics/README.md#action-events). Nothing joins these counts to one another or to a person.
- **Only what was served counts.** A page without room for its action, a page whose own form already uses the endpoint, an original page, and an error add nothing.
- **Only aliases are sent.** An event never holds an endpoint, URL, parameter, header, or personal data. An action without an alias is not counted, and its endpoint is never used instead.
- **An alias** is up to 64 lowercase letters, digits, `_`, and `-`, starting with a letter. Invalid entries are ignored one by one, and never affect a page.
- **`reader` is `null`** for a client that got Markdown through `markdownByAccept`. It is counted even without `observeAgents`.
- **An async sink needs `waitUntil`,** as for [response events](#opt-in-response-analytics). `createMiddleware` uses the one in its context if you pass none.
- `actionIds` replaces `analytics.actionIds`, also when it is empty. There is no environment variable for it.

Before you turn it on, check that your destination [takes these events](../../analytics/README.md#where-action-events-go). Static builds have [a flag for the same](./PREBUILT-ACTIONS.md#count-the-pages-served-with-it).

### Turning it off, and limits

To roll back, remove `actions` and redeploy. No cache needs purging, because no page with an action was ever stored.

- Actions belong to exact enrolled paths. There are no patterns, and one action does not apply to several pages.
- Only `GET` endpoints on the site's own origin can be described.
- A page that core refuses to optimize gets no action either.

## Augmenting an existing Vercel build (`overlay.mjs` / `@komodoinsure/marque/vercel/overlay`)

Use this for a site that already runs `vercel build`, or whose framework writes `.vercel/output` itself, and serves the pages you want to enroll as static HTML. `overlay.mjs` adds Marque to that Build Output API v3 folder and keeps everything else the build produced.

| | `overlay.mjs` (`overlayBuildOutput`) | [`buildNativeStaticOutput`](#building-the-output-from-static-files-buildnativestaticoutput) | [`prebuilt.mjs`](#static-sites-via-build-output-api-v3-prebuiltmjs--prebuilt-runtimemjs) |
| --- | --- | --- | --- |
| Starts from | An existing `.vercel/output` | A folder of static files | A folder of static files |
| Produces | A **final** output folder, changed in place | An **intermediate** `<siteDir>/.vercel/output` that Vercel's own build finishes | A **final** output in a new, dedicated folder |
| Deploy with | `vercel build`, then the overlay, then `vercel deploy --prebuilt` | Vercel's Git or CLI build, which runs your build script. Never `--prebuilt` on this folder as emitted | `vercel deploy --prebuilt` |
| Redirects, headers, and functions such as `/api/*` | Kept | Merged in by Vercel afterwards | Not carried over. Headers go in `--headers-json` |
| Custom `404.html` | Kept | Kept | Refused |

Use one of the three. The overlay refuses a folder that `prebuilt.mjs` built. All of them serve compact pages with the same Edge function, so [What runs where](#what-runs-where) applies here too.

A page that a function or prerender serves, such as most Next.js routes, cannot be enrolled this way. Use the [Next.js setup](#setup-for-nextjs-app-router) for those.

### Running it

Run the overlay after `vercel build` and before `vercel deploy --prebuilt`, from the site's root.

```sh
vercel build
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/
vercel deploy --prebuilt
```

Repeat all three steps every time the site changes, because compact pages are made at build time. The overlay has to be part of whatever produces the deployment. A build that ends with `vercel build` deploys the site without Marque, unless the site's own build script calls [`buildNativeStaticOutput`](#building-the-output-from-static-files-buildnativestaticoutput).

```
node .../adapters/vercel/overlay.mjs --output-dir .vercel/output (--paths /a/,/b/ | --paths-file paths.json | --off) [options]
```

| Flag | Effect |
| --- | --- |
| `--output-dir <dir>` | Required. An existing Build Output API v3 folder, usually `.vercel/output` |
| `--paths <list>` | Exact enrolled paths, comma-separated |
| `--paths-file <file>` | The same as a JSON array of strings, instead of `--paths` |
| `--off` | Remove Marque and restore the original `config.json`. Paths are ignored |
| `--analytics-json` | Log one `marque.response.v1` JSON line per reader visit. Off by default |
| `--analytics-http` | POST each event to your own HTTPS collector, with or without `--analytics-json`. Off by default. The deployment reads `MARQUE_ANALYTICS_URL` and `MARQUE_ANALYTICS_TOKEN`, and the build never does |
| `--analytics-posthog` | Send each event [straight to a PostHog project](#direct-posthog-delivery---analytics-posthog--analyticsposthog), with or without `--analytics-json`. Off by default. Cannot be combined with `--analytics-http`. Needs `--posthog-site-id`, `--analytics-env`, and `--posthog-host` or `--posthog-host-env` |
| `--posthog-site-id <id>` | The site's own ID in PostHog, such as `example.com`: up to 128 lowercase letters, digits, `.`, `_`, and `-` |
| `--posthog-host <host>` | `us`, `eu`, or an `https:` URL. With `--posthog-host-env`, used when that setting is unset or empty |
| `--posthog-token-env <name>` | The deployment's setting that holds the project token: `MARQUE_POSTHOG_TOKEN` (default) or `POSTHOG_PROJECT_TOKEN`. Only the one you name is read |
| `--posthog-host-env <name>` | Read the host from the deployment's `MARQUE_POSTHOG_HOST` or `POSTHOG_HOST` |
| `--analytics-env <env>` | `production` (default) or `test`, for every kind of analytics. Required with `--analytics-posthog`, which has no default |
| `--preview-oidc-self-access` | For a [collector in the same protected preview](#a-collector-in-the-same-protected-preview---preview-oidc-self-access). Needs `--analytics-http` and `--analytics-env test` |
| `--profile` | Add `Server-Timing` and `X-Marque-Region` to compact pages, for [measuring a preview](#function-region-optional-experiment). Off by default |
| `--markdown` | Answer readers whose `Accept` prefers Markdown with a [Markdown version](#opt-in-markdown) of the page, where that is smaller. Off by default |
| `--markdown-for-readers` | With `--markdown`, serve Markdown directly to the three named readers even without `Accept: text/markdown` (unless their `Accept` refuses it with `q=0` or is malformed). Off by default. Does nothing without `--markdown` |
| `--site-origin <origin>` | The site's public origin, such as `https://example.com`, for `--markdown`. Used for absolute links and canonical URLs |
| `--markdown-by-accept` | With `--markdown`, also answer [other clients that prefer Markdown](#other-agents). Off by default. Does nothing without `--markdown` |
| `--observe-agents` | Let analytics events cover [other agents](#other-agents), and name the agent. Off by default. Does nothing without `--analytics-json`, `--analytics-http`, or `--analytics-posthog` |
| `--trust-vercel-verified-bot` | With `--observe-agents`, accept [Vercel's word for a verified bot](#trustvercelverifiedbot). Off by default |
| `--action-ids <file\|json>` | With `--actions` and analytics, [count the pages served with each action](./PREBUILT-ACTIONS.md#count-the-pages-served-with-it) under an alias. Off by default |
| `--metrics` | Add [serving metrics](#serving-metrics) to each analytics event. Off by default. Does nothing without `--analytics-json`, `--analytics-http`, or `--analytics-posthog` |
| `--middleware-path <name>` | Function name, one plain path segment. Default `_marque_middleware` |
| `--quiet` | Print nothing on success |
| `--help`, `-h` | Show the usage text |

| Exit code | Meaning |
| --- | --- |
| `0` | Done, including when there was nothing to change |
| `1` | Refused or failed. This includes a flag value the build rejects, such as an invalid path, `--analytics-env`, or `--site-origin`, and `--analytics-posthog` with `--analytics-http` or without the flags it needs |
| `2` | Bad arguments: an unknown flag, no `--output-dir`, no paths without `--off`, both `--paths` and `--paths-file`, or a `--posthog-*` flag without `--analytics-posthog` |

[Analytics](#analytics) under the static site setup describes the JSON and HTTP switches and how to roll out a collector. [Direct PostHog delivery](#direct-posthog-delivery---analytics-posthog--analyticsposthog) covers the third. They work the same way here.

### From an installed package

The overlay runs from a Marque checkout, an extracted source archive, or a `node_modules/@komodoinsure/marque` install, including pnpm's symlinked layout. Install `@komodoinsure/marque` from npm, or vendor the offline tarball as described in [`release/README.md`](../../release/README.md#vendor-and-pin-the-package-in-a-separate-site-repository).

The target is normally the `.vercel/output` of the site that has Marque installed. The overlay refuses an output folder that is inside the Marque package or that contains it.

The npm tarball holds exactly five files from this folder: `overlay.mjs`, `prebuilt-bundle.mjs`, `prebuilt-runtime.mjs`, `rewrites.mjs`, and `contracts.mjs`. They need `core/` and `analytics/` beside `adapters/` in their usual layout, so keep it if you copy them. `prebuilt.mjs`, `handler.mjs`, and the other adapter files come with the checkout and source archive only.

### Calling it from a build script

```js
import { overlayBuildOutput } from "@komodoinsure/marque/vercel/overlay";

const summary = await overlayBuildOutput({
  outputDir: ".vercel/output",
  paths: ["/pricing/"],
  quiet: true,
});
```

- **`overlayBuildOutput(options)`** adds or removes the overlay and resolves to a summary. It throws when it refuses. The options are `outputDir`, `paths`, `enabled` (default `true`, and `false` is `--off`), `analytics` (`--analytics-json`), `analyticsHttp`, [`analyticsPostHog`](#direct-posthog-delivery---analytics-posthog--analyticsposthog) (`{ siteId, host?, tokenEnv?, hostEnv? }`, default `false`), `analyticsEnv` (required with `analyticsPostHog`), `previewOidcSelfAccess`, `profile`, `markdown`, `markdownForReaders`, `siteOrigin`, `metrics`, [`observeAgents`, `markdownByAccept`, `trustVercelVerifiedBot`](#other-agents), [`agentIpRanges`](#agentipranges) (default `null`, with no flag), `middlewarePath`, and `quiet`. It prints a report unless `quiet` is `true`.
- **`buildNativeStaticOutput(options)`** builds a whole `.vercel/output` from static files. It has [its own section](#building-the-output-from-static-files-buildnativestaticoutput).
- **`findOutputStaticSource(outputDir, config, enrolledPath)`** returns the static file Vercel serves for a path as `{ file, rel, contentType }`, or `null`. `config` is the parsed `config.json`, whose `overrides` are applied. It throws if the file is ambiguous, behind a symlink, or not UTF-8 HTML.
- **`stateFileForOutput(outputDir)`** returns the path of the [state file](#running-it-again-and-the-state-file).
- **`main(argv, log)`** is the CLI. It resolves to the exit code.

The `overlayBuildOutput` summary has these fields.

| Field | Value |
| --- | --- |
| `outputDir`, `stateFile` | Absolute paths |
| `enabled` | `false` for a rollback |
| `changed` | Whether this run changed `config.json` or the function |
| `staleState` | Whether the state file was left from before the site was built again |
| `middlewarePath` | The function's name. After a rollback, the name of the one removed |
| `paths` | Enrolled paths, empty for a rollback |
| `analytics`, `analyticsHttp`, `analyticsEnv`, `previewOidcSelfAccess`, `profile`, `markdown`, `markdownForReaders`, `metrics` | The settings in effect. All but `analyticsEnv` are `false` for a rollback. `metrics` is also `false` when every kind of analytics is off |
| `analyticsPostHog` | The checked PostHog settings, `{ siteId, host, tokenEnv, hostEnv }`, or `false` when off or for a rollback. `host` is the full URL or `null`, `hostEnv` is a name or `null`. It holds names of settings, never their values |
| `siteOrigin` | The checked site origin, or `null` |
| `observeAgents`, `markdownByAccept`, `trustVercelVerifiedBot` | Whether each is [in effect](#other-agents), not whether you asked for it. `false` for a rollback |
| `agentIpRanges` | `{ expiresAt, familyCount, prefixCount }`, or `false` when not in effect |
| `routesBefore`, `routesAfter` | Number of routes in `config.json` before and after this run. `routesBefore` includes Marque's own when an earlier overlay is still in place |
| `funcBytes`, `funcGzipBytes` | Size of the function, `0` for a rollback |
| `edgeLimitBytes` | The limit on `funcGzipBytes`, `1048576` |
| `enrolledSummary` | One entry per page with `path`, `source` (file under `static/`), `rawBytes`, `compactBytes`, and `responseHeaders` (the site's own headers its compact page carries). With `markdown`, also `markdownBytes`, which is `null` for a page that keeps its compact HTML. With `metrics` in effect, also `compressed`, the [estimated sizes](#serving-metrics). Empty for a rollback |

### What it keeps, and where its routes go

The overlay changes two things in the output folder: `routes` in `config.json`, and `functions/_marque_middleware.func/`. It never touches `static/`, the site's other `functions/`, `builds.json`, or `diagnostics/`. Every other top-level key in `config.json`, such as `overrides`, `crons`, or `daemons`, keeps its value. The file is formatted again, and `--off` restores its original bytes.

The routes end up in this order.

1. An internal `404` for `/_marque_middleware` and everything under it, at index 0.
2. The site's own routes from before the filesystem step, unchanged. `vercel build` puts redirects and header rules there, so they still run before Marque.
3. One `middlewarePath` route per enrolled path. It matches the exact path, case-sensitively, for `GET` requests from a reader `User-Agent` with none of the [14 `missing` headers](#what-runs-where). More than 32 paths, or an option for [other agents](#routing), make paths share routes.
4. `{ "handle": "filesystem" }` and the rest of the site's routes, unchanged. If the build has no filesystem step, the overlay adds one.

**Your headers are inherited.** The overlay reads the site's header rules from before the filesystem step and from the `hit` phase. Headers from unconditional rules that match an enrolled path are copied onto its compact page, and a later rule wins. In the `hit` phase, a matching rule without `continue: true` ends the phase for that path, as it does on Vercel, so later `hit` rules add nothing there. There is no `--headers-json` here.

The overlay checks everything before it writes, so a refused run changes nothing. It refuses:

- **Headers a compact page must not carry.** These are the same ones [`--headers-json`](#keeping-your-sites-headers---headers-json) refuses, such as `Cache-Control`, `Vary`, `Set-Cookie`, and `ETag`. Limit the rule to other paths. Header values that use `$` captures, such as `$1`, are refused too.
- **Headers that would override Markdown's own.** With `--markdown` only. See [header rules in static builds](#header-rules-in-static-builds).
- **Paths Marque's route would never reach.** An earlier redirect, rewrite, or other route that ends routing for an enrolled path stops the build. Enroll the final URL of the page. The one exception is a route with `has` or `missing` conditions that sets a `status` and no `dest`, such as a redirect from `www` to the main host. It runs before Marque, and other requests go on. A conditional route that sets `dest`, with or without a `status`, is refused.
- **Conditional header rules.** Marque cannot evaluate `has` or `missing` for the compact page, and leaving the header out would lose it silently. A header rule with such conditions is refused, before the filesystem step and in the `hit` phase, if it matches an enrolled path and could apply to an eligible reader. So is a conditional `hit` route without `continue: true`. Make the rule unconditional, or limit it to other paths. A rule that can never apply to an eligible reader, such as one that needs a cookie, is allowed. With `--markdown-by-accept` any client may be eligible, so a rule that only leaves out reader `User-Agent`s is refused too.
- **Routes it cannot read.** In the same two phases, a `src` that is invalid or uses PCRE-only syntax, such as `\A` or `[[:alpha:]]`, is refused on any path, because JavaScript would not match it as Vercel does. A route that matches an enrolled path and has a field the overlay does not know, such as `transforms`, `mitigate`, `locale`, or `check`, is refused too.
- **Paths with other middleware.** If your site's own Edge middleware runs on an enrolled path, the overlay does not combine the two.
- **Unclear sources.** Each path needs exactly one static UTF-8 HTML file, with no symlink on the way to it and no invalid `overrides` entry. A path that a function or prerender also serves is refused, and so is a page that core cannot optimize.
- **A name that is taken.** If the site already uses `_marque_middleware`, choose another with `--middleware-path`.
- **Vercel's limits.** `config.json` may have at most 2,048 routes, and the function must fit in 1 MB after gzip, the Edge limit on the Hobby plan.

### Running it again, and the state file

The original `config.json` is kept in a state file beside the output folder, where Vercel does not upload it. For a folder named `output` that is `.vercel/.marque-overlay.json`. For any other name it is `.marque-overlay.<name>.json`.

- **Same options, same output.** A second run starts from the original `config.json`, so routes never pile up. If the output is already as asked, it writes nothing and reports `changed: false`.
- **After a fresh `vercel build`.** The old state file no longer matches, so the overlay ignores it and starts from the new `config.json`. The summary reports `staleState: true`.
- **After an edit to the augmented `config.json`.** Both a new run and `--off` stop, because the original can no longer be restored safely. Run `vercel build` again. Make lasting changes in `vercel.json` or your framework's config, not in the output.
- **If a run fails.** New files are prepared under temporary names and renamed into place, and an error puts back what was there. If the process is killed partway, the next run finds the leftover, stops, and asks for a fresh `vercel build`.

### Rolling back (`--off`)

```sh
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --off
```

This restores the original `config.json` byte for byte and removes the function and the state file. Then deploy the folder. You can also run `vercel build` without the overlay step and deploy that. Neither changes a deployment that is already live.

`--off` succeeds when there is nothing to remove. If the output still has Marque's routes or function but the state file is missing or from an earlier build, `--off` and a new overlay both refuse, whatever `--middleware-path` name was used. The original `config.json` is unknown then, so run `vercel build` again.

### A collector in the same protected preview (`--preview-oidc-self-access`)

A preview's analytics collector can be a function in the same deployment, such as `/api/marque-events/`. Deployment Protection then blocks the POST that Marque's function sends to it. This option lets that POST through with Vercel's own OIDC token, using Trusted Sources, and needs no bypass secret.

```sh
vercel build
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/ \
  --analytics-http --analytics-env test --preview-oidc-self-access
vercel deploy --prebuilt
```

It is off by default and for previews only. The build refuses it without `--analytics-http` and `--analytics-env test`, so it cannot be combined with `production` or with `--analytics-posthog`. A build without the flag contains none of this code.

- **Root-relative URL.** `MARQUE_ANALYTICS_URL` may be a path such as `/api/marque-events/`, because a preview's host name is not known in advance. It is resolved at runtime against `VERCEL_URL`, never against the request, and only when `VERCEL_ENV` is `preview`. Anywhere else a path is an invalid URL, and the delivery fails. A full HTTPS URL still works.
- **What is sent.** The function reads the `x-vercel-oidc-token` header that Vercel adds to the request and sends its value as `x-vercel-trusted-oidc-idp-token`. No other request header is forwarded. It checks only that the value has the shape of a JWT, not its signature or claims. It relies on Vercel to set or overwrite that header at the edge, and to verify the token on the deployment that receives it.
- **Where it is sent.** Only to `https://` on the deployment's exact `VERCEL_URL` host with the default port. A collector on any other host gets the event without the token. Redirects are not followed (`redirect: "manual"`).
- **One request at a time.** Each request gets its own sink, which alone holds that request's token. No token is shared between requests or kept in module scope.
- **Your token still applies.** Every POST also carries `Authorization: Bearer` with `MARQUE_ANALYTICS_TOKEN`, and the collector must check it.

**Check this on a real preview.** Vercel may not add `x-vercel-oidc-token` to requests that reach Edge Routing Middleware on a given deployment. The function then sends the event without the header, and Deployment Protection can reject it. Pages are served as usual, and a failed delivery logs one `analytics_http_error` line. If that happens, use a separate HTTPS collector that is not behind Deployment Protection and authenticates requests with `MARQUE_ANALYTICS_TOKEN`.

### Building the output from static files (`buildNativeStaticOutput`)

Use this when Vercel builds the site itself and the site's build script produces plain files, such as Astro's `dist/`. The script calls `buildNativeStaticOutput` last, which writes `<siteDir>/.vercel/output` with Marque already in it. Vercel then merges in the site's `api/*` functions and the redirects and headers from `vercel.json`. No separate overlay step is needed.

**Never deploy this output directly with `vercel deploy --prebuilt`.** It is an intermediate for Vercel's own Git or CLI build, not a finished site. `headerRules` are left out of its `config.json` on purpose, so browsers would lose those headers, including security headers. The `api/*` functions and `vercel.json` redirects would be missing too. For a final folder, run [`overlay.mjs`](#running-it) after `vercel build`.

Marque does not read `vercel.json` or any environment variable here. Your script decides what to enroll and when Marque is on, and passes it in.

**Derive `headerRules` from `vercel.json` in the script.** Do not copy them by hand. Browsers get their headers from `vercel.json` and compact pages get theirs from `headerRules`, so a hand-kept copy lets security headers drift apart without an error. This example converts them with `@vercel/routing-utils`, a dependency of your site and not of Marque.

```js
// scripts/marque.mjs, run after the site's own build
import { readFileSync } from "node:fs";
import path from "node:path";
import { getTransformedRoutes } from "@vercel/routing-utils";
import { buildNativeStaticOutput } from "@komodoinsure/marque/vercel/overlay";

const siteDir = path.resolve(import.meta.dirname, "..");
const { headers = [] } = JSON.parse(readFileSync(path.join(siteDir, "vercel.json"), "utf8"));
const { routes, error } = getTransformedRoutes({ headers });
if (error) throw new Error(error.message);
// A rule with has or missing keeps those keys, so buildNativeStaticOutput refuses it.
const headerRules = routes.map(({ continue: _, ...rule }) => rule);

await buildNativeStaticOutput({
  siteDir,
  staticDir: path.join(siteDir, "dist"),
  paths: ["/pricing/"],
  enabled: process.env.MARQUE_ENABLED === "1", // your own switch
  headerRules,
  assetRoutes: [{ src: "^/_astro/.*$", headers: { "Cache-Control": "public, max-age=31536000, immutable" }, continue: true }],
});
```

| Option | Value |
| --- | --- |
| `siteDir` | Required. Absolute path of the site's root, which holds `.vercel` |
| `staticDir` | Required. Absolute path of the built files, which are copied and never modified. It must not contain `.vercel` or be inside it |
| `paths` | Exact enrolled paths. Ignored when `enabled` is `false` |
| `enabled` | Default `true`. `false` [turns Marque off](#turning-it-off-and-what-it-will-replace) |
| `analytics`, `analyticsHttp`, `analyticsPostHog`, `analyticsEnv`, `previewOidcSelfAccess`, `profile`, `markdown`, `markdownForReaders`, `siteOrigin`, `metrics`, `observeAgents`, `markdownByAccept`, `trustVercelVerifiedBot`, `agentIpRanges`, `middlewarePath` | The same as for [`overlayBuildOutput`](#calling-it-from-a-build-script) |
| `headerRules` | The header rules in your `vercel.json`, derived from it by your script. Each is exactly `{ src, headers }`, with `src` a regular expression. Those that match an enrolled path are built into its compact page. None are written to `config.json`, because Vercel adds them from `vercel.json` itself |
| `assetRoutes` | Header routes to write to `config.json`, each exactly `{ src, headers, continue: true }` |
| `crons` | `{ path, schedule }` entries to write to `config.json`. `schedule` is a five-field cron expression that Vercel accepts: numbers only, without setting both day of month and day of week |
| `quiet` | Default `false`. `true` prints nothing on success |

**Matching.** `src` is tested without case sensitivity and is not anchored for you, so write `^` and `$`. A `headerRules` or `assetRoutes` entry that matches an enrolled path must follow the [header rules above](#what-it-keeps-and-where-its-routes-go), so a `Cache-Control` rule that reaches one stops the build. PCRE-only syntax in `src` is refused here too.

**Clean URLs.** Every `*.html` file under `staticDir` gets an override without its extension. `foo/index.html` becomes `{ path: "foo/index" }`, and `404.html` becomes `{ path: "404" }`. The build refuses a file named only `.html`, and an HTML file next to an extensionless file of the same name, such as `about.html` and `about`, because both would have the same URL.

**Files it refuses to publish.** The build stops if `staticDir` holds a symlink or a private file, such as `.env*`, `.netrc`, `.npmrc`, `.git`, or `*.pem`. It also refuses a top-level `_marque`, or one named after the function when Marque is on.

#### Turning it off, and what it will replace

The build records its output in `.vercel/.marque-native-static.json`, which Vercel does not upload. What `enabled: false` does depends on `crons`.

- **No crons.** There is nothing to emit. An output this function built is removed with its marker, and so is `.vercel/` if that leaves it empty. `project.json`, `.env*`, and an output it did not build are left alone.
- **With crons.** It writes the static files, clean URLs, `assetRoutes`, and `crons`, with no function and no Marque routes.

[`overlay.mjs --off`](#rolling-back---off) does not undo this build. Set `enabled: false` and build again.

It never replaces or deletes an output it cannot recognize. It refuses:

- **An output without its marker,** when there is something to emit.
- **A `.vercel` folder with `.marque-prebuilt.json` or `.marque-overlay.json`.** Those belong to `prebuilt.mjs` and `overlayBuildOutput`. Use one of the three.
- **An output that changed since.** Running `vercel build` locally does this, because Vercel merges its own routes and functions into the folder. Delete `.vercel/output` and `.vercel/.marque-native-static.json`, then build again. The check covers `config.json` and any added files beside it or in `functions/`. Edits inside `static/` or the function are not detected, and the next build overwrites them.

The new output is prepared beside the old one and swapped in when complete. A failed build puts the old output and marker back. If even that fails, the old output is kept as `.vercel/.marque-native-prev-*`, and the error names it.

#### What it returns

| Field | Value |
| --- | --- |
| `outputDir`, `markerFile` | Absolute paths |
| `emitted` | Whether this run wrote an output |
| `cleaned` | Whether it removed an earlier output or marker instead |
| `changed` | `true` if either happened. Every emitting run replaces the output, so this does not compare contents |
| `enabled`, `middlewarePath` | As passed in, or the defaults |
| `paths` | Enrolled paths, empty when off |
| `analytics`, `analyticsHttp`, `analyticsEnv`, `previewOidcSelfAccess`, `profile`, `markdown`, `metrics` | The settings in effect. All but `analyticsEnv` are `false` when off. `metrics` is also `false` when every kind of analytics is off |
| `analyticsPostHog` | The checked PostHog settings or `false`, as in the [`overlayBuildOutput` summary](#calling-it-from-a-build-script) |
| `siteOrigin` | The checked site origin, or `null` |
| `observeAgents`, `markdownByAccept`, `trustVercelVerifiedBot`, `agentIpRanges` | The same as in the [`overlayBuildOutput` summary](#calling-it-from-a-build-script) |
| `overrideCount`, `routesCount` | Number of clean-URL overrides, and of routes in the emitted `config.json` before Vercel merges its own |
| `crons` | The checked `crons` |
| `funcBytes`, `funcGzipBytes`, `edgeLimitBytes`, `enrolledSummary` | The same as in the [`overlayBuildOutput` summary](#calling-it-from-a-build-script) |

#### Route order after Vercel merges

Vercel does not keep the emitted order. When it merges `vercel.json`, it moves the output's `continue: true` routes, including Marque's `middlewarePath` routes, ahead of the redirects and headers from `vercel.json`. Other routes, such as the internal `404`, go after them.

- **Pass `headerRules`.** Marque answers a reader before the `vercel.json` header rules run, so the compact page carries only the headers built into it. Derive them from `vercel.json` on every build, because Marque cannot tell when the two differ.
- **Do not count on a `vercel.json` redirect for an enrolled path.** Marque's route comes first, so readers get the compact page and browsers get the redirect. The build does not see `vercel.json` and cannot warn you. Redirects set on a domain in the Vercel project still run earlier.
- **The function stays private.** With `trailingSlash: true`, `/_marque_middleware` answers `308` to `/_marque_middleware/`, which answers `404`. The function is never reachable at either URL.

## Static sites via Build Output API v3 (`prebuilt.mjs` + `prebuilt-runtime.mjs`)

Use this for a site that is only files, such as an Astro or Eleventy build. If the site already runs `vercel build` and needs what that build produces, [add Marque to it](#augmenting-an-existing-vercel-build-overlaymjs--komodoinsuremarqueverceloverlay) instead. A `vercel.json` rewrite cannot help there, because Vercel serves the static file at the `filesystem` step before it looks at rewrites. A Build Output API v3 route with `middlewarePath` runs before `{ "handle": "filesystem" }`, so it can answer a reader first.

Run this from a Marque checkout, with your built site as `--static-dir` and one of its pages in `--paths`.

```sh
node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel \
  --paths /pricing/ --trailing-slash --clean-urls
```

This writes `../site-vercel/.vercel/output`, which `vercel deploy --prebuilt --cwd ../site-vercel` uploads (set the project as described in [Output folder](#output-folder)). The static files are copied byte for byte to `.vercel/output/static/` and keep Vercel's normal CDN caching.

The build also runs `core.optimize()` on each enrolled page, verifies the exact UTF-8 bytes and sizes of the result, and bundles the compact pages privately in one Edge function (`pages.js`). A page that core cannot optimize stops the build. On each request the function only checks eligibility and returns the prepared bytes. It never fetches your site or parses HTML, and the bundle leaves out core's HTML optimizer. With [`--markdown`](#opt-in-markdown), the build also converts each page, and the function only picks a format.

**Refreshing pages.** Compact pages change only when you build. Rebuild and redeploy every time the site changes.

**Read-only actions.** `--actions` adds a GET lookup you declare to an enrolled page's compact HTML and Markdown. See [`PREBUILT-ACTIONS.md`](./PREBUILT-ACTIONS.md).

`--trailing-slash` and `--clean-urls` add `308` redirects like the `vercel.json` settings of the same names. Use the ones your site uses today. The trailing-slash redirect also applies to files without an extension, including those under `/.well-known/`. With both options, every page must be a `<name>/index.html` file. The build refuses flat files such as `about.html`, because Vercel's Build Output overrides cannot serve them at a trailing-slash URL.

**Static files only.** The deployment is your files plus the generated `config.json`. Your `vercel.json` is not read, and custom redirects and rewrites and serverless functions are not carried over. A custom `404.html` is not supported either, so the build refuses a site that has one, with or without `--off`. If your site needs any of them, use [`overlay.mjs`](#augmenting-an-existing-vercel-build-overlaymjs--komodoinsuremarqueverceloverlay).

### Flags and options

`prebuilt.mjs` also exports `buildStaticOutput(options)`, which takes the options in the second column and resolves to a summary. Import it from a checkout or source archive. It is not in the npm tarball.

| Flag | Option | Effect |
| --- | --- | --- |
| `--static-dir <dir>` | `staticDir` | Required. The built site, copied unchanged |
| `--out-dir <dir>` | `outDir` | Required. A [folder of its own](#output-folder) that receives `.vercel/output` |
| `--paths <list>` | `paths` | Exact enrolled paths, comma-separated. An array in code |
| `--off` | `enabled: false` | Build the same site [without Marque](#turning-it-off---off) |
| `--analytics-json` | `analytics` | Log one `marque.response.v1` JSON line per reader visit |
| `--analytics-http` | `analyticsHttp` | POST each event to your own HTTPS collector |
| `--analytics-posthog` | `analyticsPostHog` | Send each event [straight to a PostHog project](#direct-posthog-delivery---analytics-posthog--analyticsposthog). `{ siteId, host?, tokenEnv?, hostEnv? }` in code, or `false`. Cannot be combined with `--analytics-http` |
| `--posthog-site-id <id>` | `analyticsPostHog.siteId` | Required with PostHog. The site's own ID there, such as `example.com` |
| `--posthog-host <host>` | `analyticsPostHog.host` | `us`, `eu`, or an `https:` URL. With `--posthog-host-env`, used when that setting is unset or empty |
| `--posthog-token-env <name>` | `analyticsPostHog.tokenEnv` | The deployment's setting that holds the project token: `MARQUE_POSTHOG_TOKEN` (default) or `POSTHOG_PROJECT_TOKEN` |
| `--posthog-host-env <name>` | `analyticsPostHog.hostEnv` | Read the host from the deployment's `MARQUE_POSTHOG_HOST` or `POSTHOG_HOST` |
| `--analytics-env <env>` | `analyticsEnv` | `production` (default) or `test`, for every kind of analytics. Required with PostHog, which has no default |
| `--profile` | `profile` | Add [timing and region headers](#function-region-optional-experiment) to compact pages, for measuring a preview |
| `--markdown` | `markdown` | Serve [Markdown](#opt-in-markdown) to readers that prefer it |
| `--markdown-for-readers` | `markdownForReaders` | With Markdown on, also serve it directly to the three named readers even without `Accept: text/markdown` (unless `Accept` refuses it) |
| `--site-origin <origin>` | `siteOrigin` | The site's public origin, for `--markdown` |
| `--markdown-by-accept` | `markdownByAccept` | With Markdown on, also serve it to [other clients that prefer it](#other-agents) |
| `--observe-agents` | `observeAgents` | Let events cover [other agents](#other-agents), and name the agent. Does nothing with every kind of analytics off |
| `--trust-vercel-verified-bot` | `trustVercelVerifiedBot` | With `observeAgents`, accept [Vercel's word for a verified bot](#trustvercelverifiedbot) |
| | `agentIpRanges` | With `observeAgents`, the [IP ranges that agents' operators publish](#agentipranges). In code only |
| `--action-ids <file\|json>` | `actionIds` | With `actions` and analytics, [count the pages served with each action](./PREBUILT-ACTIONS.md#count-the-pages-served-with-it) under an alias. An object in code |
| `--metrics` | `metrics` | Add [serving metrics](#serving-metrics) to each event. Does nothing with every kind of analytics off |
| `--trailing-slash` | `trailingSlash` | Redirect `/a` to `/a/` |
| `--clean-urls` | `cleanUrls` | Redirect `/a.html` and `/a/index.html` to the page's own URL |
| `--headers-json <file>` | `headerRules` | Your site's [header rules](#keeping-your-sites-headers---headers-json). An array in code |
| `--middleware-path <name>` | `middlewarePath` | Function name. Default `_marque_middleware` |
| `--quiet` | `quiet` | Print nothing on success |
| `--help`, `-h` | | Show the usage text |

Every switch is off by default. The exit code is `0` when built, `1` when the build is refused, and `2` for bad arguments, including a `--posthog-*` flag without `--analytics-posthog`.

| Summary field | Value |
| --- | --- |
| `outputDir` | Absolute path of `.vercel/output` |
| `enabled`, `paths` | `false` and an empty list with `--off` |
| `analytics`, `analyticsHttp`, `analyticsEnv`, `profile`, `markdown`, `metrics` | The settings in effect. All but `analyticsEnv` are `false` with `--off`. `metrics` is also `false` when every kind of analytics is off |
| `analyticsPostHog` | The checked PostHog settings or `false`, as in the [`overlayBuildOutput` summary](#calling-it-from-a-build-script) |
| `siteOrigin` | The checked site origin, or `null` |
| `observeAgents`, `markdownByAccept`, `trustVercelVerifiedBot`, `agentIpRanges` | The same as in the [`overlayBuildOutput` summary](#calling-it-from-a-build-script) |
| `staticFilesCount` | Number of static files copied |
| `funcBytes`, `funcGzipBytes`, `edgeLimitBytes` | The same as in the [`overlayBuildOutput` summary](#calling-it-from-a-build-script) |
| `enrolledSummary` | One entry per page, with the sizes listed there |

### Keeping your site's headers (`--headers-json`)

Headers from `vercel.json`, such as security headers, are not carried over either. List them in a JSON file and add `--headers-json headers.json` to the command.

```json
[{ "src": "^/(.*)$", "headers": { "X-Content-Type-Options": "nosniff" } }]
```

`src` is a regular expression that must match the whole path. The headers go on every matching response, including the compact page. The build stops if a rule that matches an enrolled path sets a cache or cache-status header, `Vary`, `Set-Cookie`, a content digest, a signature, or another header Marque controls, such as `Content-Type` or `Location`. Limit such a rule to other paths. `--markdown` adds [three more checks](#header-rules-in-static-builds).

### What runs where

- **Exact paths only.** The route is case-sensitive and matches `GET` on the final URL of the page, such as `/pricing/`. Requests for `/pricing` and `/pricing/index.html` redirect there first. Browsers and crawlers never match it, so they get the static file with its usual caching and no function run. The options for [other agents](#routing) add routes that crawlers and other clients can match.
- **The route has 14 `missing` headers.** On Vercel, a deployed `middlewarePath` route with 16 `missing` entries failed validation with `invalid_routes` (`"should NOT have more than 16 items"`), and one with 14 was accepted. That leaves 2 entries of headroom under the 16-item cap. The loop guard and the primary credential, protection, and preview headers stay in routing. `next-router-segment-prefetch`, `next-action`, and `HANDLER_ONLY_HEADERS` are left to the function. If Vercel passes a request carrying one of them through to it, core's request policy rejects the request and the reader gets the original page. Vercel may also reject the request or handle the header itself before any middleware runs.
- **The function is an Edge function.** `middlewarePath` requires `runtime: "edge"`. The function holds `prebuilt-runtime.mjs`, core's request policy, the compact pages, core's `Accept` parser with `--markdown`, and the analytics modules when analytics is on. All of it uses Web APIs. Vercel's Edge functions accept `.js`, `.json`, and `.wasm` files, so the build renames the `.mjs` modules to `.js`. The bundle must stay under 1 MB after gzip, the limit on the Hobby plan.
- **Any doubt means the original page.** A request that reaches the function with a query string, credentials, `Range`, or `no-transform` continues to the static file. So does a reader's name on a request with [browser navigation headers or a contradicting identity](../../integration/ADAPTER_ROUTES.md#navigation-and-conflicting-evidence). So does one with a `cf-access-*` header, a [conditional request](#conditional-requests), and any request that meets a damaged page entry or an error. Compact responses always carry `Cache-Control: private, no-store` and `Vary: User-Agent`, or `Vary: User-Agent, Accept` with `--markdown`.
- **The function has no public URL.** `/_marque_middleware` and everything under it answers `404`.

**Loading pages on demand.** `createMiddleware({ paths, loadPage })` in `middleware.mjs` is a separate API for your own Edge middleware. It calls `loadPage` for the original HTML and runs `core.optimize()` on each eligible request. `prebuilt.mjs` does not use it.

### Function region (optional experiment)

The region that runs the Edge function can differ from the region where a request enters Vercel. On a live protected preview with two pages, requests entered at `sfo1` while the middleware ran with `VERCEL_REGION` set to `iad1`. Setting `regions` to `["sfo1"]` or `"all"` in the function's `.vc-config.json` left execution in `iad1` both times.

The CLI override moved execution to `sfo1` and materially cut the latency measured there. This was observed with Vercel CLI 69.8.0, and Vercel documents the flag under [`--regions`](https://vercel.com/docs/cli/deploy#regions).

```sh
vercel deploy --prebuilt --environment preview --regions sfo1 --cwd ../site-vercel
```

Treat this as an opt-in experiment. Choose a region based on where your real readers' requests originate, test it on a preview, and measure from those locations. Avoid hardcoding a global region, because no single region is universally faster.

`x-vercel-id` shows where the request entered Vercel, not necessarily where the middleware ran. On previews with West-coast ingress, both `--regions sfo1` and `--regions iad1,sfo1` ran the middleware in `sfo1`.

To see where yours runs, build a preview with `--profile`. It adds `Server-Timing: marque;dur=<ms>` and `X-Marque-Region` to compact pages only, and is off by default. Leave it out of normal and production builds. To record time and region in production, use [`--metrics`](#serving-metrics), which adds them to analytics events and never changes a response.

```sh
node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel \
  --paths /pricing/ --trailing-slash --clean-urls --profile
vercel deploy --prebuilt --environment preview --regions sfo1 --cwd ../site-vercel

# no credentials: a request that carries them gets the original page
curl -sS -D - -o /dev/null -A 'Claude-User/1.0' -w 'TTFB %{time_starttransfer}s\n' \
  'https://<deployment>.vercel.app/pricing/' \
  | grep -iE '^(HTTP/|TTFB|server-timing:|x-marque-region:|x-vercel-cache:|x-vercel-id:|cache-control:)'
```

Compare TTFB (in seconds) with `marque;dur` (in milliseconds): the difference is network, routing, and startup time outside Marque's handler. Compare `X-Marque-Region` with the ingress region at the start of `x-vercel-id`: if they differ, the request crossed regions. Repeat the request a few times, then rebuild without `--profile` and redeploy.

`--regions` applies to all the deployment's functions, so check shared workloads and region-bound data before you change it. To roll back, redeploy without `--regions` to return to default placement.

### Output folder

Give `--out-dir` a dedicated folder of its own, outside your repository. The build replaces only output it wrote itself, which it recognizes by `.vercel/.marque-prebuilt.json`, and refuses a folder that holds anything else. The new output replaces the old one only when it is complete, so a failed build changes nothing.

Name the Vercel project with the `VERCEL_ORG_ID` and `VERCEL_PROJECT_ID` environment variables when you deploy. Do not run `vercel link` inside `--out-dir`. It creates a `.gitignore` there, and the next build refuses the folder because it holds a file Marque did not write. If that has already happened, build into a new folder.

### Analytics

Off by default. No switch changes a response.

- `--analytics-json` writes one `marque.response.v1` JSON line per counted visit with `console.log`. Vercel's live log stream may not show every line. Use a live tail for spot checks only, and see [Counting events](#counting-events) before trusting a total.
- `--analytics-http` POSTs each event to an HTTPS collector you run. It works with or without `--analytics-json`. [HTTP delivery](#http-delivery-to-your-own-collector) explains what counts as delivered.
- `--analytics-posthog` sends each event straight to a PostHog project, with no collector, database, or cron job. It works with or without `--analytics-json`, but not with `--analytics-http`. [Direct PostHog delivery](#direct-posthog-delivery---analytics-posthog--analyticsposthog) has the setup.

Add `--analytics-env test` for previews (the default is `production`, except with `--analytics-posthog`, where you must choose). Coverage is partial here too, because requests with one of the 14 `missing` headers never reach the function. Compact events carry the reason `prebuilt` and the sizes measured at build time. Add `--metrics` for [serving metrics](#serving-metrics), or `--observe-agents` to count [other agents](#other-agents).

To roll out `--analytics-http`, follow these steps.

1. Set up a collector, such as the [example collector](../../examples/analytics-collector/README.md).
2. Set `MARQUE_ANALYTICS_URL` and `MARQUE_ANALYTICS_TOKEN` in the Vercel project's Preview environment. The function reads them at runtime for each event. The build never reads their values and writes only their names. Redeploy after changing either one.
3. Build with this command, deploy a preview, send a known mix of requests, and compare the stored events with what you sent.

   ```sh
   node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel \
     --paths /pricing/ --trailing-slash --clean-urls --analytics-http --analytics-env test
   ```

4. Set both variables in the Production environment, rebuild with `--analytics-http` and without `--analytics-env test`, and deploy.

A failed delivery logs one `analytics_http_error` line with a fixed reason and an HTTP status. To roll back, rebuild without `--analytics-http`, `--analytics-json`, or `--analytics-posthog` and redeploy. Readers keep getting compact pages.

You can also export retained logs or set up a log drain on the Vercel side. For custom Edge middleware, pass any Web API sink as `analytics` to `createMiddleware`, as shown in [HTTP delivery](#http-delivery-to-your-own-collector).

### Turning it off (`--off`)

Run the same command with `--off` in place of `--paths`, then deploy. The result has the same files, headers, and redirects, with no function and no Marque routes.

- **Preview pilot.** `vercel deploy --prebuilt` creates a fresh preview deployment with its own URL. It does not change a preview you already have, which keeps serving Marque. Compare against the fresh `--off` preview, and remove the preview deployments when you are done.
- **Production rollback.** Deploy the `--off` build to production, or promote its preview.

### Checked offline, and still to check on a preview

The offline tests build real output folders and serve them through a model of Vercel's router. They verify the bypass policy, routing order, redirects, headers, analytics wiring, and output-folder safety. The model covers only part of Vercel's behavior, so check these on a real preview deployment before production.

- Vercel accepts the routes and the function bundle, and readers get the smaller page.
- `/_marque_middleware` returns `404`.
- Compact responses keep `private, no-store` and your own headers, and `x-vercel-cache` never shows `HIT` for them.
- Reader requests carrying either deferred header (`next-router-segment-prefetch`, `next-action`) match the unmodified baseline deployment and never return compact HTML. The baseline can be the original static page or the platform's own rejection, so do not expect `200` every time. For example, a synthetic `GET` with `Next-Action` got the same platform `403` with and without Marque. An `--off` preview is a good baseline.
- Browsers get the full page before and after a reader visit.
- With `--markdown`, a reader that asks for Markdown gets it, and one that does not gets compact HTML, as in [Check it on a preview](#check-it-on-a-preview).
- Analytics lines appear in Runtime Logs, if you turned them on. This is a spot check, because a live stream can miss lines that were emitted. Check totals as described in [Counting events](#counting-events).

[`verify-pilot.mjs`](./verify-pilot.mjs) automates part of this. It takes one enrolled path and one control path that is not enrolled, and checks every page against the SHA-256 of your local static build, original or compact. It also checks cache isolation and bypasses, and lists the analytics events to look for in Runtime Logs.

```sh
# offline rehearsal, no network
node adapters/vercel/verify-pilot.mjs --static-dir dist --path /pricing/ --control-path /about/
# live preview with Marque on
node adapters/vercel/verify-pilot.mjs --static-dir dist --path /pricing/ --control-path /about/ \
  --base-url https://<deployment>.vercel.app --phase on --require-cache-hit
```

The rehearsal models only the rewrite and handler setup, so a pass says nothing about this static route or a deployment. The live run always sends `Accept: text/html`. It does not read Runtime Logs or test Markdown, the deferred headers, or `/_marque_middleware`, so check those yourself.

**Protected previews.** Bundling the compact pages means the function has no internal fetch for Deployment Protection to block. You still need authorized access to reach the preview. Do not send `x-vercel-protection-bypass`, `Cookie`, or `Authorization` with reader requests. Marque treats them as unsafe and serves the original page. `verify-pilot.mjs --help` shows how to add your own access in memory.

## Opt-in Markdown

Off by default. With it on, an eligible reader whose `Accept` prefers `text/markdown` gets the page as `Content-Type: text/markdown; charset=utf-8`. Other readers still get compact HTML, and browsers and crawlers still get the original. It does not make any other client eligible. [`markdownByAccept`](#other-agents) does that.

```js
// Next.js or function-based site
createHandler({ paths: ["/pricing"], markdown: true, siteOrigin: "https://example.com" });
```

```sh
# existing Vercel build
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/ \
  --markdown --site-origin https://example.com
# static site
node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel \
  --paths /pricing/ --trailing-slash --clean-urls --markdown --site-origin https://example.com
```

`buildNativeStaticOutput` and `createMiddleware` take the same `markdown` and `siteOrigin` options. The builders convert each page at build time. `createHandler` and `createMiddleware` convert it on each request.

- **Who gets it.** By default `Accept` must name `text/markdown`: a tie with `text/html` means HTML, and so does a missing or malformed `Accept`, or one with only wildcards. Add `markdownForReaders: true` (`--markdown-for-readers` on `overlay.mjs` or `prebuilt.mjs`) to serve Markdown directly to the three named readers even when they send `Accept: text/html...`, `Accept: */*`, or no `Accept` header, falling back to compact HTML when `Accept` explicitly refuses Markdown (`text/markdown;q=0`) or is malformed. It requires `markdown: true` and never changes unnamed `markdownByAccept` clients, browsers, or crawlers. In `createHandler` with `cache: true`, named readers that qualify for Markdown bypass the compact-HTML cache so HTML and Markdown never mix.
- **Only when it is smaller.** Markdown is served only when it has fewer bytes than both the original and the compact HTML. A page that is not smaller, or does not convert, gets compact HTML. A failed conversion never costs a reader the page. There is one exception, on dynamic routes (`createHandler`, `createMiddleware`): when compact HTML cannot carry a [configured action](#opt-in-site-actions-dynamic-routes) but Markdown smaller than the original can, a reader that prefers Markdown gets that Markdown, even if the compact HTML without the action is smaller. Static builds have no such exception, and neither do pages without an action or where both formats, or neither, carry it.
- **Pages with nothing to strip.** `createHandler` and `createMiddleware` can still serve such a page as Markdown if that is smaller than its HTML. Otherwise the original answers, unchanged. A static build refuses the page, with or without `--markdown`.
- **`siteOrigin`.** Your site's exact public `http` or `https` origin, with no path, query, or credentials. Anything else throws, and the CLIs exit `1`. Relative links and canonical URLs resolve against it, never against the request's host, which can be a preview's. It is optional: without it, relative links stay relative, there is no `Source:` line, and only an absolute canonical URL is used.

### Response headers

| Header | Compact HTML | Markdown |
| --- | --- | --- |
| `Cache-Control` | `private, no-store` | `private, no-store` |
| `Vary`, Markdown off | Includes `User-Agent` | Not served |
| `Vary`, Markdown on | Includes `User-Agent` and `Accept` | Includes `User-Agent` and `Accept` |
| `X-Content-Type-Options` | As your site sends it | Always `nosniff` |
| `Link` | As your site sends it | Your site's, plus the page's canonical URL |
| `X-Robots-Tag` | As your site sends it | Your site's, plus the page's restrictive robots rules |

`createHandler` and `createMiddleware` keep the page's own `Vary` values and add what is missing. `Vary: *` stays `*`.

Markdown has no `<head>`, so two headers say what the page's `<head>` did.

- **Canonical URL.** It comes from `<link rel="canonical">`. A page that names none gets its enrolled path on `siteOrigin`. Nothing is added when your `Link` already names a canonical URL, or when the page names several different ones.
- **Robots rules.** Restrictive `<meta name="robots">` rules, such as `noindex` or `max-snippet:0`, go before any crawler-specific rule in your `X-Robots-Tag`. General rules they contradict are dropped: `index` and `all` for `noindex` or `none`, and `follow` for `nofollow` or `none`. An indexable page stays indexable.

### Header rules in static builds

Vercel may put a header rule's value over the function's own. With `--markdown`, a build therefore stops if your site's rules set one of these on an enrolled page that has a Markdown version:

- `X-Content-Type-Options` with any value but `nosniff`.
- `X-Robots-Tag` or `Link` with a value that differs from the merged one above. The error prints the exact value to set for that path.

A header your site does not set is safe. The checks apply to `--headers-json`, `headerRules`, and the rules `overlay.mjs` reads from `config.json`.

### Conditional requests

`If-Match`, `If-None-Match`, `If-Modified-Since`, and `If-Unmodified-Since` ask about one exact version of a page, and Marque's copies have no validators. These requests are left to your site, with or without Markdown. Static builds and `createMiddleware` continue to the static file, and `createHandler` sends the request to your app. `loadPage` is not called.

### Options in code

| Option | `createHandler`, `createMiddleware` | `overlayBuildOutput`, `buildNativeStaticOutput`, `buildStaticOutput` | `createPrebuiltMiddleware` |
| --- | --- | --- | --- |
| `markdown` | Default `false` | Default `false` | Default `false`. Needs `prefersMarkdown` |
| `siteOrigin` | Default `null` | Default `null` | Not an option. The build has already used it |
| `markdownByAccept`, `observeAgents` | Default `false` | Default `false` | Default `false` |
| `trustVercelVerifiedBot` | Default `false` | Default `false` | Not an option. Use `getAgentEvidence` |
| `agentIpRanges` | Not an option | Default `null` | Not an option. Use `getAgentEvidence` |
| `getAgentEvidence` | Default `null`. A synchronous function of the request that returns [trusted evidence about its agent](#getagentevidence) | Not an option. Use `trustVercelVerifiedBot` or `agentIpRanges` | Default `null`. The same function |
| `metrics` | Default `false` | Default `false` | Default `false` |
| `nowMs` | Clock in milliseconds. Default `performance.now()` | Not an option | No default. Without it, `processingUs` is `null` |
| `readRegion` | Returns a region code such as `iad1`, and anything else counts as `null`. Default `VERCEL_REGION` | Not an option | No default. Without it, `region` is `null` |
| `prefersMarkdown` | Default core's | Not an option | Required with `markdown` |
| `htmlToMarkdown` | Default core's | Not an option | Not an option |
| `markdownHeaders` | Not an option | Not an option | Your site's headers for Markdown, an object or a function of the path. Default `responseHeaders` |

`markdown`, `metrics`, `markdownByAccept`, `observeAgents`, and `trustVercelVerifiedBot` must be `true` or `false`, and anything else throws. The builders generate the `createPrebuiltMiddleware` call, so you set its options only if you call it yourself. `createHandleRequest` takes the same options as `createHandler`.

### Limits

- **Bundle size.** Static builds put each page's Markdown, and its size estimates with `--metrics`, in the function's `pages.js` beside the compact HTML. All of it counts toward the 1 MB gzip limit, and a build over the limit is refused. Compare `funcGzipBytes` with `edgeLimitBytes` before you enroll many pages.
- **Damaged entries.** The function checks each page against its build-time size. If the compact HTML does not match, its Markdown is not served either, and the static file answers. If only the Markdown is damaged, a reader gets the compact HTML, and any [other client](#other-agents) gets the static file.
- **Load.** With `createHandler`, every Markdown answer loads the page again, even with `cache: true`.

### Check it on a preview

```sh
URL=https://<deployment>.vercel.app/pricing/
for accept in "text/markdown" "text/html"; do
  curl -sS -o /dev/null -D - -A "Claude-User/1.0" -H "Accept: $accept" "$URL" \
    | grep -iE '^(HTTP|content-type|cache-control|vary|link|x-robots-tag|x-content-type-options|x-vercel-cache)'
  echo ---
done
```

The first answer should be `text/markdown` with `nosniff`, the second `text/html`. Both should have `private, no-store`, and `User-Agent` and `Accept` in `Vary`. If the first is HTML too, that page's Markdown was not smaller or did not convert. A static build says so for each page in its report and in `markdownBytes`.

## Other agents

Marque answers and counts three readers. Two options cover other clients. Both are off by default, and neither turns on the other.

- **`observeAgents` (`--observe-agents`)** lets analytics events name the agent, and also counts known agents that are not readers, crawlers included, and unknown clients that prefer Markdown. It never changes a page, and needs [analytics](#opt-in-response-analytics).
- **`markdownByAccept` (`--markdown-by-accept`)** also serves [Markdown](#opt-in-markdown) to other clients whose `Accept` prefers `text/markdown`. It needs `markdown: true`.

An option without what it needs does nothing and raises no error. The static builders then add no routes for it, say so in their report, and put `false` in the summary.

```js
// Next.js or function-based site
import { marqueRewrites } from "./lib/marque/adapters/vercel/rewrites.mjs"; // in next.config.mjs
marqueRewrites(MARQUE_PATHS, { markdownByAccept: true, observeAgents: true });

createHandler({ // in the route
  paths: MARQUE_PATHS, markdown: true, siteOrigin: "https://example.com", markdownByAccept: true,
  analytics: { jsonLog: true, environment: process.env.VERCEL_ENV }, observeAgents: true,
});
```

```sh
# static site. overlay.mjs takes the same flags
node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel \
  --paths /pricing/ --trailing-slash --clean-urls --markdown --site-origin https://example.com \
  --markdown-by-accept --analytics-json --observe-agents
```

**Pass the same options to the routing rules.** `marqueRewrites` and `marqueHeaders` take `markdownByAccept`, `observeAgents`, and `trustVercelVerifiedBot` as a last argument. Without them, these requests never reach the handler. The rules cannot see the handler's `markdown` or `analytics`, so leave out an option that does nothing there. For `vercel.json`, generate `rewrites` again. The static builders do all this themselves.

### Who gets what

| Client | Page with `markdownByAccept` | Event with `observeAgents` |
| --- | --- | --- |
| The three readers | As before | `marque.response.v1` |
| Another known fetcher, such as `MistralAI-User`, that prefers Markdown | Markdown, or the original | `marque.agent_observation.v1` |
| The same, not preferring Markdown | The original | `marque.agent_observation.v1` |
| An unknown client that prefers Markdown | Markdown, or the original | `marque.agent_observation.v1` |
| Interactive browser agents (`Claude-Agent`, `Google-Agent`, `ChatGPT-Agent`) and [listed search and training crawlers](../../integration/ADAPTER_ROUTES.md#listed-crawlers) | The original, whatever they send in `Accept` | `marque.agent_observation.v1` |
| An ordinary browser | The original | None |

- **Never compact HTML.** When a page has no Markdown, or it is not smaller, these clients get the original page.
- **Navigations get the original.** A request with browser navigation headers, such as `Sec-Fetch-Mode: navigate`, is never given Markdown, whatever its `Accept` says.
- **A crawler that is not listed is an unknown client.** It can get Markdown if it asks for it.
- **The usual rules still apply:** exact enrolled paths, `GET` only, no query string, and no credentials. Markdown for these clients has the same [headers](#response-headers) as for readers.

### What events say

| | `observeAgents: false` | `observeAgents: true` |
| --- | --- | --- |
| The three readers | `marque.response.v1`, unchanged | `marque.response.v1` with `agent` and `format` |
| Other agents and clients | No event, even when they got Markdown | `marque.agent_observation.v1`, with `agent` and `format` and no `reader` |

With `observeAgents`, `format` is a field of the event itself, for readers too. The event has a `metrics` object only with [`metrics: true`](#serving-metrics), and `metrics.format` then repeats it.

```json
{"schema":"marque.agent_observation.v1","ts":"2026-12-24T07:57:06Z","environment":"production","adapter":"vercel","page":"/pricing/","agent":{"schema":"marque.agent.v1","family":"GPTBot","kind":"training","verification":"claimed","prefersMarkdown":true},"result":"original","reason":"crawler_not_eligible","format":null,"htmlBytesBefore":null,"htmlBytesAfter":null}
```

A request gives at most one event, so reader counts do not go up. In PostHog the second kind arrives as [`marque_agent_observation`](../../analytics/POSTHOG.md#marque_agent_observation). A name is only what the client says, so `verification` is `claimed`, or `unknown` for a client without one, unless you add [host verification](#host-verification-optional). An event never holds a header or an IP address.

**Upgrade whatever receives events first.** An older collector, queue worker, or forwarder rejects events with `agent`, and an older Postgres outbox needs a migration. [Upgrade in this order](../../analytics/POSTHOG.md#upgrade-in-this-order) has the steps.

### Routing

Each option adds signals that bring a request on an exact enrolled path to Marque.

| Signal | Added by |
| --- | --- |
| `User-Agent` names a reader | Always |
| `User-Agent` names any agent Marque knows | `observeAgents` |
| `Accept` names `text/markdown` | `observeAgents` or `markdownByAccept` |
| `Signature-Agent` names `https://chatgpt.com`, `https://agent.bot.goog`, `https://api.firecrawl.dev`, `https://shap-user.parallel.ai`, or `https://shapbot.parallel.ai` | `observeAgents` |
| `x-vercel-verified-bot: true` | `trustVercelVerifiedBot` |

- **Plain browsers still bypass Marque.** No rule matches a browser's `User-Agent` alone. An agent that sends one is seen only if it also sends one of the other signals.
- **Rules only choose candidates.** Core reads the headers properly and decides. In a static build, everyone it turns down continues to the static file (`x-middleware-next: 1`), with your site's own headers.
- **Rewrites.** Each path takes 1 rewrite by default, 2 with `markdownByAccept`, 3 with `observeAgents` with or without it, and 4 with `trustVercelVerifiedBot` too. All count toward Vercel's 2,048 routes.
- **Static routes are disjoint.** Each signal has its own `middlewarePath` route that leaves out the signals before it, so no request runs the function or is counted twice. Every route stays within 14 `missing` entries. To make room, the later ones drop `next-router-prefetch`, then `next-router-state-tree`, then `rsc`, which core rejects in the function instead.
- **Static routes are shared.** With either option, or more than 32 paths, up to 16 paths share a route whose `src` is at most 512 characters. A longer path has its own. So 150 paths of ordinary length take 10 routes by default and 40 with every option on.
- **Cost.** Every matched request runs the function. With `createHandler`, one that gets the original also costs a self-fetch, so counting crawlers on a busy site adds invocations.

### Host verification (optional)

Marque needs none of these to run. With `observeAgents`, each changes `verification` in events to `verified` when it confirms an agent. The first two do nothing without it. **None gets anyone a page.** Proof can only turn a request down, for example a `Claude-User` that Vercel says is `GPTBot`.

#### `trustVercelVerifiedBot`

Off by default (`--trust-vercel-verified-bot`). It needs Vercel Priority, because it reads the bot headers that Vercel adds to requests there. All three must agree:

- `x-vercel-verified-bot` is `true`.
- `x-vercel-bot-status` is `verified`.
- `x-vercel-bot-name` is on Marque's list, `VERCEL_VERIFIED_BOT_ALLOWLIST` in [`contracts.mjs`](./contracts.mjs). Any other name proves nothing.

**Use it only where Vercel itself serves the site.** Anywhere else, a client can send these headers. Check on a preview that a request which sends them itself is not recorded as `verified`.

#### `agentIpRanges`

Some operators publish the IP ranges their agents use. Give them to `overlayBuildOutput`, `buildNativeStaticOutput`, or `buildStaticOutput`. There is no flag for it, and `createHandler` and `createMiddleware` do not take it.

```js
agentIpRanges: {
  expiresAt: "2027-01-31T00:00:00Z",
  families: { "GPTBot": ["203.0.113.0/24"] }, // example range. Copy the operator's own list
},
```

- **It confirms a name, and never gives one.** An address in a family's range counts only if the request already names that family. An address outside it leaves the claim as it is.
- **Checked at build time.** The build stops on an unknown family, an invalid range, one that covers the whole internet, or more than 4,096 ranges in all. Marque never downloads a list.
- **Expiry is checked at runtime.** From `expiresAt` on, the function ignores the ranges and serves pages as before. Rebuild with a fresh list before then. A date in the past does not stop the build.
- **One trusted header.** The function reads the address from `x-vercel-forwarded-for`, and only when it holds a single address. It never reads `x-forwarded-for`, which a client can write. The address is never stored or put in an event.

#### `getAgentEvidence`

Your own evidence, in code only. `createHandler`, `createHandleRequest`, `createMiddleware`, and `createPrebuiltMiddleware` take it. It gets the request and returns [what your platform has verified](../../integration/ADAPTER_ROUTES.md#agent-identity-and-evidence) about its agent, or `undefined`.

```js
createHandler({
  paths: MARQUE_PATHS,
  getAgentEvidence: (request) => {
    const family = verifiedAgentFamily(request); // your own check, never a header a client can write
    return family ? { host: { verified: true, family } } : undefined;
  },
});
```

- **Asked once.** Marque calls it once for each `GET` on an enrolled path, with the original request: its public URL and its own headers. Serving and events share the answer.
- **Always in effect.** It can turn down a reader it contradicts, such as a `Claude-User` that it says is `GPTBot`, whatever `markdownByAccept`, `observeAgents`, and `analytics` are set to. That reader gets the original.
- **Signatures are checked once.** A `verifySignature` function in the evidence runs at most once per request, on the original request, and only if it is needed. Serving and events use that one result, so a check that refuses a replayed signature is safe, and the event agrees with what was served.
- **Synchronous.** If it throws, or returns a promise, nobody knows who is asking. Marque then turns off `markdownByAccept` for that one request, so an unknown client gets the original. Named readers still get compact HTML or Markdown. An answer such as `null` is no evidence, not a failure, and changes nothing.
- **Not the same as `analytics.getAgentEvidence`.** A function inside the `analytics` options is for events alone, and only with `observeAgents`. It never changes a response, even when it contradicts a reader, throws, or returns a promise. If you give both, serving uses the first and events use the second.

## Opt-in response analytics

Analytics records whether each reader visit that reached the handler got the compact page. It is off by default, and turning it on never changes a response. Pass `analytics` to `createHandler`, either a function that receives each event or an options object.

```js
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  analytics: {
    jsonLog: true, // one JSON line per event through console.log
    environment: process.env.VERCEL_ENV, // previews are recorded as "test"
  },
});
```

`jsonLog: true` writes each line synchronously and needs no `waitUntil`. It does not guarantee that the line reaches Vercel's live log stream or an export (see [Counting events](#counting-events)).

If your own sink is async, return its promise and pass `waitUntil` so Vercel does not suspend the function before the send finishes. The response never waits for it. `createHandler` has no default `waitUntil`. [HTTP delivery](#http-delivery-to-your-own-collector) shows a ready-made async sink.

Each counted request produces one event whose `result` is `compact`, `original`, or `error`, with a `reason`. An event holds your configured path (or its `pageAliases` entry), the reader family, a timestamp, byte counts, and [serving metrics](#serving-metrics) if you turn them on. It never holds URLs, query strings, raw user agents, headers, IP addresses, HTML, or error messages. A sink that throws or rejects never affects serving. Marque does not report or retry a custom sink's failure, so check the destination itself. `createHttpSink` has its own retries and an `onError` callback.

- **Coverage is partial.** The 15 unsafe headers in the rewrite's `missing` clause (`Cookie`, `Authorization`, `RSC`, and so on) keep those requests off the handler, so they produce no event. Request-bypass counts are therefore lower than on adapters that see every request. On non-Next deployments, a static file served by the `filesystem` step never reaches the handler either (the [static site setup](#analytics) counts those visits).
- **Not counted:** browsers, crawlers and other agents (unless [`observeAgents`](#other-agents) is on), methods other than `GET`, the handler's own `404`s, and requests carrying `x-marque-bypass` or `x-middleware-subrequest`.
- **Vercel's own request logs can show one visit twice.** The self-fetch forwards the reader's `User-Agent`, so it looks like a second reader request. Marque events count the visit once, and `loadPage` avoids the self-fetch.

### Serving metrics

Off by default. `metrics: true`, or `--metrics` on `overlay.mjs` and `prebuilt.mjs`, adds a `metrics` object to each analytics event. It never changes a response, and it does nothing without analytics.

```json
{"schema":"marque.metrics.v1","format":"html","processingUs":412,"region":"iad1","compression":"br","compressedBytesBefore":1710,"compressedBytesAfter":690}
```

| Field | Static builds | `createHandler`, `createMiddleware` |
| --- | --- | --- |
| `format` | `html` or `markdown` for a compact page. `null` when the static file answers, because the function does not see that response | The same for a compact page. For an original, `html` if Marque saw it declared as HTML, else `null` |
| `processingUs` | The function's own time, in microseconds | Marque's own work only. Waiting for your app, `loadPage`, the page's body, the cache, or an analytics sink is left out |
| `region` | `VERCEL_REGION` | `VERCEL_REGION`, or what `readRegion` returns |
| `compression`, `compressedBytesBefore`, `compressedBytesAfter` | Estimates made at build time | Always `null`, because Marque does not compress these responses |

`null` means unknown, never zero. An `error` event has no `format`.

- **Region.** It is where the function ran, read from Vercel's `VERCEL_REGION` variable at runtime. Marque never takes it from a request header, which a client can set.
- **Compressed sizes are estimates, not bytes on the wire.** The build compresses the original and each version it serves with Brotli (quality 4, text mode) and gzip (level 6). The function reports the pair for the coding the request's `Accept-Encoding` prefers, with Brotli on a tie. It reports `null` if the header names neither. Vercel compresses with its own settings.
- **Static builds need an analytics switch.** With `--analytics-json`, `--analytics-http`, and `--analytics-posthog` all off, the build makes no size estimates, adds none to the function, and reports `metrics: false` in its summary.
- **Not the same as `--profile`.** [`--profile`](#function-region-optional-experiment) adds `Server-Timing` and `X-Marque-Region` to responses, for measuring a preview. `--metrics` writes to events only.
- **Markdown.** `htmlBytesAfter` is the size of what was served, so for a Markdown answer it is the Markdown's size. Turning on Markdown without `metrics` still adds the object, with only `format` filled in. With [`observeAgents`](#what-events-say), `format` is a field of the event itself, and the object needs `metrics`.

**Upgrade whatever receives events first.** A collector from before `metrics` rejects events that have the object, and those events are lost. This applies to Markdown and to [`observeAgents`](#what-events-say) too. [Turn metrics on safely](../../analytics/README.md#turn-metrics-on-safely) has the order for both directions. Direct PostHog delivery has no receiver to upgrade, because the build bundles the sink it uses.

### HTTP delivery to your own collector

`createHttpSink` in [`analytics/http.mjs`](../../analytics/http.mjs) POSTs each event to an HTTPS collector you run. Import it from that file in the copied-folder setup below. The npm tarball exposes the same file as the separate `@komodoinsure/marque/analytics/http` export, and `@komodoinsure/marque/analytics` never imports it. Pass `url` and `token` as functions so both secrets are read at runtime and stay out of your source and builds.

```js
// app/api/marque/[...path]/route.js
import { after } from "next/server";
import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";
import { createHttpSink } from "../../../../lib/marque/analytics/http.mjs";

const sink = createHttpSink({
  url: () => process.env.MARQUE_ANALYTICS_URL,
  token: () => process.env.MARQUE_ANALYTICS_TOKEN,
  onError: ({ reason, status }) => console.warn("marque analytics", reason, status),
});

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  analytics: { onEvent: sink, environment: process.env.VERCEL_ENV },
  waitUntil: (promise) => after(() => promise),
});
```

Custom Edge middleware takes the same `sink`. Pass the platform's `context` through, and delivery uses `context.waitUntil`.

```js
const handle = createMiddleware({ paths: ["/pricing/"], loadPage, analytics: { onEvent: sink, environment: "test" } });
export default (request, context) => handle(request, context);
```

Builds made with `overlay.mjs` or `prebuilt.mjs` get the same sink from [`--analytics-http`](#analytics). To reach PostHog without a collector, see [direct PostHog delivery](#direct-posthog-delivery---analytics-posthog--analyticsposthog).

- **Request.** Each POST carries one event as JSON, `Authorization: Bearer <token>`, and a random `Idempotency-Key` that stays the same on every retry.
- **Acknowledgement.** An event counts as delivered when the collector answers `200`, `201`, or `204` and echoes the `Idempotency-Key` header. The collector must store the event first and drop repeats of the same key.
- **Limits.** Delivery is best effort, with bounded timeouts, retries, and total time. An event can be lost if the collector stays down or Vercel ends the work early.

The [analytics guide](../../analytics/README.md#reliable-http-delivery) lists the defaults and failure reasons. The [example collector](../../examples/analytics-collector/README.md) is a separate service that you host. To roll back, remove the `analytics` option and redeploy.

### Counting events

Emitting an event and seeing it in a live log stream are different things. A live Runtime Logs stream can miss events that were emitted, and two streams watching the same traffic can disagree.

- **Use a live tail to inspect events.** It shows that events are being written and what they look like. It is incomplete, so take counts from elsewhere.
- **Count from a durable copy.** Send events to a destination where you have checked that they are stored, or use a retained log export, such as a log drain or exported retained logs.
- **Reconcile before trusting totals.** Send a known mix of requests and compare the stored events with what you sent, by page, reader, and result. Leave out requests that are [not counted](#opt-in-response-analytics).
- **Do not sum overlapping log streams.** That counts some events twice and can still miss others.

To summarize a durable copy, save the raw event messages to a file, one JSON event per line without any log wrapper, and run this from a Marque checkout.

```sh
node cli/check.mjs report events.jsonl
```

The report covers only the events in that file and cannot tell whether any are missing. By default it summarizes `production` events and excludes `test` events, which include previews set up as above. Add `--environment test` or `--environment all` to include them.

## Direct PostHog delivery (`--analytics-posthog` / `analyticsPostHog`)

The Edge function of a static or overlay build can send each event straight to a PostHog project. It is off by default and never changes a response.

It needs a PostHog project and its project token, and nothing else: no Postgres or Supabase, no Redis or Valkey, no cron job, and no `/api/marque-events` or `/api/marque-forward` routes. The price is durability. An event that PostHog does not confirm within about 10 seconds is lost. [What it costs you](#what-it-costs-you) has the details.

### Turn it on

1. In the Vercel project, check that the environment you deploy to has your PostHog project token, as `POSTHOG_PROJECT_TOKEN` or `MARQUE_POSTHOG_TOKEN`. If your site already uses one of these names, there is nothing to add.
2. Build a preview with `--analytics-env test`, using one of the examples below, and deploy it.
3. Send a reader request, then look for the `marque_reader_response` event in PostHog and for `analytics_posthog_error` in the deployment's runtime logs.

   ```sh
   curl -sS -o /dev/null -A 'Claude-User/1.0' 'https://<deployment>.vercel.app/pricing/'
   ```

4. Build again with `--analytics-env production` and deploy that to production.

**Existing Vercel build (`overlay.mjs`).**

```sh
# Preview
vercel build
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/ \
  --analytics-posthog --posthog-site-id example.com --posthog-host us \
  --posthog-token-env POSTHOG_PROJECT_TOKEN --analytics-env test
vercel deploy --prebuilt

# Production
vercel build --prod
node node_modules/@komodoinsure/marque/adapters/vercel/overlay.mjs --output-dir .vercel/output --paths /pricing/ \
  --analytics-posthog --posthog-site-id example.com --posthog-host us \
  --posthog-token-env POSTHOG_PROJECT_TOKEN --analytics-env production
vercel deploy --prebuilt --prod
```

**Your own build script (`buildNativeStaticOutput`).** Add these options to [the script above](#building-the-output-from-static-files-buildnativestaticoutput). Marque does not guess the environment, so the script chooses it. `overlayBuildOutput` takes the same two options.

```js
await buildNativeStaticOutput({
  siteDir,
  staticDir: path.join(siteDir, "dist"),
  paths: ["/pricing/"],
  headerRules,
  analyticsPostHog: {
    siteId: "example.com",
    host: "us",
    tokenEnv: "POSTHOG_PROJECT_TOKEN", // the setting's name, never the token
    hostEnv: "POSTHOG_HOST",           // optional
  },
  analyticsEnv: process.env.VERCEL_ENV === "production" ? "production" : "test",
});
```

**Static site (`prebuilt.mjs`).**

```sh
node adapters/vercel/prebuilt.mjs --static-dir dist --out-dir ../site-vercel \
  --paths /pricing/ --trailing-slash --clean-urls \
  --analytics-posthog --posthog-site-id example.com --posthog-host us \
  --posthog-token-env POSTHOG_PROJECT_TOKEN --analytics-env test
```

Add `--analytics-json` to log each event as well, for local diagnostics. Add `--metrics` for [serving metrics](#serving-metrics), or `--observe-agents` for [other agents](#other-agents), which arrive as `marque_agent_observation`. All of them work with PostHog. `--analytics-http` and `--preview-oidc-self-access` do not, and the build refuses them.

### Token and host settings

| Option | Flag | Value |
| --- | --- | --- |
| `siteId` | `--posthog-site-id` | Required. An ID you choose. Keep it the same for the life of the site, because [the dashboard](../../examples/analytics-posthog/README.md) filters on it |
| `host` | `--posthog-host` | `"us"`, `"eu"`, or an `https:` URL without credentials, a query, or a fragment, such as a self-hosted PostHog |
| `tokenEnv` | `--posthog-token-env` | `"MARQUE_POSTHOG_TOKEN"` (default) or `"POSTHOG_PROJECT_TOKEN"` |
| `hostEnv` | `--posthog-host-env` | `"MARQUE_POSTHOG_HOST"` or `"POSTHOG_HOST"`. Optional |

Give `host`, `hostEnv`, or both. `analyticsPostHog: false`, the default, is off.

- **Credentials never go into the build.** `tokenEnv` and `hostEnv` name environment variables. There is no option or flag for a token, and the build refuses any other key or name. It never reads the values and never writes them to the bundle, its report, or a log. The function reads them on the deployment for each event.
- **Use the token you already have.** With `tokenEnv: "POSTHOG_PROJECT_TOKEN"` you create no new variable and paste nothing. Only the name you choose is read. If it is empty, delivery fails as `missing_token` and never falls back to the other name.
- **Project tokens only.** A personal API key (`phx_`) fails as `invalid_token`.
- **With both `host` and `hostEnv`,** the runtime setting wins, and `host` is used when it is unset or empty. A setting that holds an invalid value fails as `invalid_host`. It never falls back, so events cannot go to a region you did not mean.
- **`POSTHOG_HOST` must be a full `https:` URL.** `us` and `eu` are short names for the build option only. Use the ingestion host, such as `https://us.i.posthog.com`.

### Production and Preview stay apart

You choose the environment twice, and both must agree.

1. **At build time,** `analyticsEnv` is required with PostHog. There is no default, unlike the other kinds of analytics.
2. **At runtime,** the function checks Vercel's `VERCEL_ENV` before it sends anything.

| Build | Sends when | Otherwise |
| --- | --- | --- |
| `production` | `VERCEL_ENV` is exactly `production` | Sends nothing |
| `test` | `VERCEL_ENV` is anything but `production` | Sends nothing |

A build in the wrong place serves its pages unchanged and logs this line for each event it drops:

```json
{"marque":"analytics_posthog_error","reason":"vercel_env_mismatch","status":null}
```

- **Do not promote a `test` build to production as it is.** It would send nothing. Build again with `production`.
- **Keep Vercel's system environment variables exposed** in the project's settings. Without `VERCEL_ENV`, a `production` build sends nothing, and a `test` build cannot tell that it runs in production.
- **Tag a test run** by setting `MARQUE_TEST_RUN_ID` in the Preview environment, up to 64 letters, digits, `.`, `_`, and `-`. Events carry it as `marque_test_run_id`. A `production` build never reads it.
- **Separate projects are safer.** Give Preview and Production different values of `POSTHOG_PROJECT_TOKEN`. With one project, filter every insight on `marque_environment`.

### What it costs you

- **No durability after retries.** There is no local queue, outbox, or replay. An event is lost if PostHog stays unreachable past the budget, if it answers with a permanent error, or if Vercel ends the `waitUntil` work early. If events must survive an outage, keep [a queue or outbox](../../analytics/POSTHOG.md#direct-or-durable).
- **Bounded retries.** Delivery runs in `context.waitUntil`, so the reader never waits for it. It uses the defaults of `createPostHogSink`: 3 seconds for each attempt (`timeoutMs: 3000`), 2 retries (`maxRetries: 2`), and 10 seconds in total (`maxTotalMs: 10000`). Builds have no option to change them.
- **Strict acknowledgement.** An event counts as delivered only on a `200` whose JSON body confirms it. Every retry repeats the same event UUID, so PostHog can remove repeats.
- **Failures are only in the logs.** Each lost event writes one `analytics_posthog_error` line with a fixed `reason` and the HTTP `status`, or `null`. It never holds a token, URL, or header. [All reasons](../../analytics/POSTHOG.md#what-counts-as-delivered) are in the PostHog guide. If Vercel ends the work early, there may be no line at all.
- **No heartbeat.** There is no worker, so the dashboard's `Queue health` panel stays empty. Alert on the error line and [check a live page now and then](../../examples/analytics-posthog/README.md#monitor-delivery-from-outside).
- **Bundle size.** `analytics/posthog.js`, and `analytics/http.js` for its helpers, are in the function only with this option. They add about 19 KB after gzip to a build with `--analytics-json`, toward the 1 MB limit. Other builds carry no PostHog code.

### With `createHandler` or `createMiddleware`

These have no `analyticsPostHog` option. Pass them a sink:

```js
// app/api/marque/[...path]/route.js
import { after } from "next/server";
import { createHandler } from "../../../../lib/marque/adapters/vercel/handler.mjs";
import { createPostHogSink, POSTHOG_HOSTS } from "../../../../lib/marque/analytics/posthog.mjs";

const environment = process.env.VERCEL_ENV === "production" ? "production" : "test";
const sink = createPostHogSink({
  host: POSTHOG_HOSTS.us,
  token: () => process.env.POSTHOG_PROJECT_TOKEN,
  siteId: "example.com",
  environment,
  onError: ({ reason, status }) => console.error(JSON.stringify({ marque: "analytics_posthog_error", reason, status })),
});

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({
  paths: ["/pricing", "/guides/migration"],
  analytics: { onEvent: sink, environment },
  waitUntil: (promise) => after(() => promise),
});
```

`createMiddleware` takes the same `analytics` option and uses the platform's `context.waitUntil` when you [pass `context` through](#http-delivery-to-your-own-collector).

**Supply `onError`.** Without it, a sink you wire yourself loses events without a word. Only the generated functions log failures by themselves, and only they check `VERCEL_ENV` for you.

### Move from a Postgres or Supabase outbox

Sites on `0.2.0` could reach PostHog through `--analytics-http`, an outbox, and a cron job. That still works, and you do not have to move. To switch to direct delivery, follow these steps in order. The names below are those of [`examples/analytics-postgres/`](../../examples/analytics-postgres/README.md).

**Never send the same visits both ways.** Direct delivery and the outbox give an event different UUIDs, so PostHog would count it twice. One build cannot have both `--analytics-http` and `--analytics-posthog`, so switch in one deployment. You can also turn HTTP off first, but visits in between are not counted.

1. **Check a preview.** Set `POSTHOG_PROJECT_TOKEN`, and `POSTHOG_HOST` if you use it, separately for Preview and Production. Use the `siteId` your forwarder sends, so that your charts continue. Build with `--analytics-env test`, deploy the preview, and find its events in PostHog.
2. **Cut over production.** In one build, replace `--analytics-http` with `--analytics-posthog` and set `--analytics-env production`. **Keep the cron job, `/api/marque-events`, and `/api/marque-forward` in this deployment.** Older deployments may still be sending, and the outbox still holds events.
3. **Drain the outbox.** Wait until no older deployment serves traffic and `/api/marque-events` gets no more requests. A delivery already under way can retry for about 10 seconds. Then run this where [the maintenance command is set up](../../examples/analytics-postgres/README.md#operate-it):

   ```sh
   node maintenance.mjs inspect
   ```

   Continue when `pendingCount` and `leasedCount` are both `0`, and still are after another cron run. If `deadLetterCount` is above `0`, find out why, then `replay` those events and let them drain, or decide to give them up. A replayed event keeps its UUID.
4. **Retire the old parts.** Only now remove the cron schedule, `/api/marque-events`, and `/api/marque-forward`, then `MARQUE_ANALYTICS_URL`, `MARQUE_ANALYTICS_TOKEN`, and the database settings. Keep the table for as long as you want its history. Turn off the alerts on the outbox and its cron job, and set up [those for direct delivery](../../examples/analytics-posthog/README.md#monitor-delivery-from-outside). From now on, update the PostHog dashboard with [`--no-worker-health`](../../examples/analytics-posthog/README.md#direct-delivery---no-worker-health).

**To roll back,** redeploy in one of these ways:

- **PostHog off:** build without `--analytics-posthog` and the `--posthog-*` flags. Readers keep getting compact pages.
- **Marque off:** `--off`, or `enabled: false` for `buildNativeStaticOutput`.
- **Back to the outbox:** build with `--analytics-http` again. This works only while your collector or intake route, outbox, and forwarder are still there, which is a reason not to hurry step 4.

Direct delivery leaves nothing behind to drain. Events it lost cannot be replayed.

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
- Each reader request costs one function invocation plus one internal fetch (zero internal fetches with `loadPage`, or with a fresh page from `cache: true` unless the reader gets Markdown), while browsers incur zero extra invocations.
- `overlay.mjs` copies only unconditional header rules onto compact pages. A header rule with `has` or `missing` conditions stops the build, in either phase, if it matches an enrolled path and could apply to an eligible reader. Conditional redirects and other status routes without `dest`, such as `www` to the main host, are allowed and run before Marque.
- With `overlay.mjs`, the site's own routes from `vercel build` run in their original order before Marque's reader routes. Only the internal `404` for `/_marque_middleware` comes before them. The overlay checks these routes offline, so confirm redirects, headers, and functions such as `/api/*` on a preview. With `buildNativeStaticOutput`, [Vercel's merge changes that order](#route-order-after-vercel-merges).
- Avoid downstream CDN rules that force a TTL on enrolled paths.

## Rollback

Remove `marqueRewrites(...)` from `beforeFiles` (or the Marque entries from `vercel.json` `rewrites`) and redeploy. Readers return to the original page immediately. The `/api/marque` route can stay or be deleted later because direct requests return only the public page or `404`. For an existing Vercel build, run [`overlay.mjs --off`](#rolling-back---off) or leave the overlay step out, then redeploy. For a site that calls `buildNativeStaticOutput`, [build with `enabled: false`](#turning-it-off-and-what-it-will-replace) and redeploy. Static sites rebuild with [`prebuilt.mjs --off`](#turning-it-off---off). To turn off only the cache, see [its rollback step](#enabling-checking-and-rolling-back).

To turn off one feature and keep compact HTML, change its setting and deploy again. Nothing needs purging, because every Marque response is `private, no-store` and the compact page cache never holds Markdown.

| Setup | Markdown only | Metrics only | All of Marque |
| --- | --- | --- | --- |
| Next.js or `vercel.json` with `createHandler` | `markdown: false` | `metrics: false` | Remove `marqueRewrites`, or the Marque `rewrites` entries |
| `overlay.mjs` | Run it again without `--markdown` | Run it again without `--metrics` | `--off` |
| `buildNativeStaticOutput` | `markdown: false` | `metrics: false` | `enabled: false` |
| `prebuilt.mjs` | Build without `--markdown` | Build without `--metrics` | `--off` |
| Your own `createMiddleware` | `markdown: false` | `metrics: false` | Remove the call from your middleware |

To stop only PostHog delivery, build without `--analytics-posthog`, or with `analyticsPostHog: false`.

[`observeAgents`, `markdownByAccept`, and `trustVercelVerifiedBot`](#other-agents) turn off the same way: `false` in code, or a build without the flag. With `marqueRewrites` or `marqueHeaders`, remove them there too.

Leaving an option out is the same as `false`. Events have a `metrics` object while Markdown or metrics is on, and an `agent` object while `observeAgents` is, so turn all three off before you [downgrade a collector](../../analytics/README.md#turn-metrics-on-safely).

## Tests

```sh
node --test adapters/vercel/vercel.test.mjs adapters/vercel/cache.test.mjs adapters/vercel/overlay.test.mjs adapters/vercel/prebuilt.test.mjs adapters/vercel/markdown-metrics.test.mjs adapters/vercel/agent-observation.test.mjs adapters/vercel/agent-observation-dynamic.test.mjs adapters/vercel/verify-pilot.test.mjs
```

`vercel.test.mjs` runs the shared Kestrel acceptance suite (`integration/acceptance/harness.mjs`) through the offline rewrite matcher and handler against real `core/index.mjs`, plus unit tests covering the 16-header `missing` cap, handler-only bypass headers, `loadPage` gating and homepage `/` mapping, flag-free Next regex compilation, `marqueHeaders` complement rules, internal routing header stripping, loop blocking, open-proxy `404`s, `vercel.json` parity, stale header removal, and opt-in analytics (outcomes, uncounted traffic, sink isolation, and redaction).

`cache.test.mjs` covers the compact page cache's freshness, revalidation, variants, isolation, bounds, and concurrency through the real handler, core, and analytics. It also covers instances that share a store, deployments kept apart by `version`, stores that fail, and a second installed copy of `@komodoinsure/marque/cache`.

`overlay.test.mjs` covers `overlayBuildOutput` on synthetic Vercel builds: what it keeps, route order, inherited headers, every refusal, repeated runs, stale, edited, and orphaned output, restoring after a failed write, the `--off` rollback, the command line, and preview self-access. It covers `buildNativeStaticOutput` the same way: what it emits and serves, its marker, turning it off, the files and options it refuses, and restoring the old output after a failure. Regression tests cover conditional header rules, conditional routes with `dest`, the end of the `hit` phase, and routes the overlay cannot read. Both functions also run from npm and pnpm `node_modules` layouts.

`prebuilt.test.mjs` covers both `createMiddleware` and `createPrebuiltMiddleware`. It runs the same acceptance suite, then builds a synthetic static site with `--analytics-json`, `--analytics-http`, both, analytics off, and Marque off, and checks what each visitor gets, that compact pages are prepared once and served unchanged, the files in the function, every refused build, and that a failed build leaves the previous output intact.

`markdown-metrics.test.mjs` covers Markdown and serving metrics in all three static builders, `createHandler` with and without a cache, and `createMiddleware`. It compares whole responses and events under mixed concurrent requests. It also covers the canonical, robots, and `nosniff` headers, damaged page entries, pages that do not convert, `Accept-Encoding`, timing, region, and what each function bundle may contain.

`agent-observation.test.mjs` covers `observeAgents`, `markdownByAccept`, and host verification in the generated functions of all three static builders: routes and grouping, who gets which page and event, IP ranges and their expiry, HTTP and PostHog delivery and its failures, and builds with the options off. `agent-observation-dynamic.test.mjs` covers the same options in `createHandler` and `createMiddleware`.

`integration/analytics-vercel-posthog-direct.test.mjs` covers direct PostHog delivery. Run it with `node --test integration/analytics-vercel-posthog-direct.test.mjs`.

`verify-pilot.test.mjs` runs the preview verifier against its offline rehearsal and local loopback servers, and checks that each fault it looks for fails its own check.
