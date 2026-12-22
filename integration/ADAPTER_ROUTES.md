# Adapter routes and cache safety

Marque ships four adapters serving compact HTML to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on infrastructure you already run (static web servers, Vercel, Cloudflare, or CloudFront, plus an optional standalone CloudFront test stack) without a WAF. Every adapter wraps [`core/index.mjs`](../core/index.mjs) with zero database or external npm dependencies. Only `aws` deploys a new compute resource (one on-demand regional Lambda behind CloudFront).

| Adapter | Best fit | Runtime HTML work | Core calls | Guide |
| --- | --- | --- | --- | --- |
| `static` | Prebuilt files behind nginx, Caddy, or a Node server you control | None | `optimizeHtml` (build), `shouldOptimize` (reference router) | [`adapters/static/README.md`](../adapters/static/README.md) |
| `vercel` | Sites deployed to Vercel (Next.js or standalone functions) | One Route Handler (or one function per path) on enrolled paths | `shouldOptimize`, `optimize` | [`adapters/vercel/README.md`](../adapters/vercel/README.md) |
| `cloudflare` | Hostnames already proxied by Cloudflare (Free plan works) | One Worker on enrolled paths | `shouldOptimize`, `optimize` | [`adapters/cloudflare/README.md`](../adapters/cloudflare/README.md) |
| `aws` | Sites behind Amazon CloudFront (or a standalone CloudFront test stack) | One `cloudfront-js-2.0` viewer-request function plus one on-demand Lambda on enrolled paths | `isReader` and `UNSAFE_REQUEST_HEADERS` (generated function), `shouldOptimize` and `optimize` (Lambda) | [`adapters/aws/README.md`](../adapters/aws/README.md) |

## Exact-path enrollment

Every adapter restricts Marque to exact, reviewed URL paths at the platform routing layer so unenrolled routes never invoke Marque code. Wildcards and prefixes are unsupported. Check every candidate route with the raw-response test in [`core/README.md`](../core/README.md#checking-a-page-before-enrolling) before adding it.

On Kestrel (`integration/site/origin.mjs`), `ENROLLED_PATHS` is `["/pricing", "/guides/migration"]`. Two other public routes stay excluded because HTML stripping alone cannot make them accurate.

| Path | Why it stays off the list |
| --- | --- |
| `/app` | JavaScript shell with no facts until its script runs |
| `/pricing-estimator` | CSS hides conflicting prices (`.annual-only, .legacy-tier { display: none; }`), so stripping styles exposes `$190/seat/yr` and `Business: $99/seat/mo` beside current plans |

Redirects (`/old-pricing`), private routes (`/account`), trailing-slash or case mismatches (`/pricing/`, `/PRICING`), and every other route pass through byte for byte (`EXCLUDED_ROUTES` in `integration/fixtures/cases.mjs`).

Platform routing rules mirror the exact path list.

- `static` uses a `volatile` `$marque_variant` map keyed on exact `$uri` in [`adapters/static/nginx.conf`](../adapters/static/nginx.conf) and an exact-path `expression` inside `@marque` in [`adapters/static/Caddyfile`](../adapters/static/Caddyfile).
- `vercel` generates one exact `beforeFiles` rewrite per path via `adapters/vercel/rewrites.mjs` (mirrored in `adapters/vercel/vercel.json`).
- `cloudflare` binds one exact route per path in `adapters/cloudflare/wrangler.toml`.
- `aws` renders one exact-path CloudFront `CacheBehaviors` entry per path running the generated `cloudfront-js-2.0` viewer-request function.

## Shared adapter invariants

1. **Browsers and crawlers stay untouched.** Any request outside the three reader product tokens (including ordinary browsers, hosted interactive browsers such as Anthropic's `Claude-Agent`, search and indexing crawlers such as `OAI-SearchBot`, `Claude-SearchBot`, and `PerplexityBot`, and model training crawlers such as `GPTBot` and `ClaudeBot`) receives your origin's bytes and headers with no added `Vary` or altered `Cache-Control`. Note that the AWS adapter disables CloudFront edge caching on enrolled paths via `Managed-CachingDisabled` (see section 4).
2. **Ambiguous requests fail toward the original.** Query strings, non-`GET` methods (`HEAD`, `POST`), credentials (`Cookie`, `Authorization`, `Proxy-Authorization`, `Cf-Access-*`), `Poppy-Session`, preview/draft/bypass headers, `Range`/`If-Range`, Next.js/RSC framework headers (`FRAMEWORK_REQUEST_HEADERS`), `Cache-Control: no-transform`, malformed `Cache-Control`, non-`200`, non-HTML (`text/x-component`), non-`public`, `Set-Cookie`, and `Signature` all return the original response unchanged. A bare trailing `?` counts as an empty query string.
3. **Shared caches store only the browser version.** Rewritten responses send `Cache-Control: private, no-store` and append `User-Agent` to `Vary`, stripping every header in `STALE_HEADERS`. Adapters never rely on `Vary: User-Agent` alone because CDNs including Cloudflare ignore it.
4. **User-Agent is an unverified format hint.** Any client can send `Claude-User` or `ChatGPT-User`, so keep access control at your site and enroll public pages only (see [`core/README.md`](../core/README.md#user-agents)).

## Test harnesses

### Web-standard adapters (`static`, `vercel`, `cloudflare`)

Each exports `createHandleRequest({ paths, upstream })` returning `handleRequest(request) => Promise<Response>` (or a promise of one for `static`), and registers the shared offline suite from `integration/acceptance/harness.mjs` in `adapters/<name>/<name>.test.mjs`.

```js
import { registerAcceptanceSuite } from "../../integration/acceptance/harness.mjs";
import { ENROLLED_PATHS } from "../../integration/site/origin.mjs";
import { createHandleRequest } from "./index.mjs";

registerAcceptanceSuite({
  name: "cloudflare",
  createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream }),
});
```

`static` passes `checkUpstreamResponses: false` and `prebuilt: true` because it validates and compiles variants at build time. For cache checks, the harness wraps `fetchOrigin` in `createSharedCache(fetchOrigin).fetch` (`integration/test-helpers/shared-cache.mjs`) and runs both upstream-cache alternating sequences (`handleRequest -> cache -> origin`) and a front-cache poisoning sequence (`cache -> handleRequest -> origin`, `reader -> browser`).

### AWS adapter

Because AWS splits routing across a CloudFront Function and a Lambda Function URL with no single Web-standard handler, `adapters/aws/*.test.mjs` runs dedicated CloudFront routing, Lambda payload 2.0 contract, and extracted-zip end-to-end tests against the same Kestrel origin (`integration/site/origin.mjs`). All of them run under `npm test`.

## 1. Static build-time adapter (`adapters/static/`)

Full guide in [`adapters/static/README.md`](../adapters/static/README.md).

```
adapters/static/
  index.mjs         createHandleRequest, buildVariants, selectVariant, createDirHandler
  build.mjs         CLI (node adapters/static/build.mjs --dist dist --paths /pricing,/guides/migration)
  nginx.conf        nginx server snippet
  Caddyfile         Caddy v2 snippet
  nginx-analytics.conf    optional nginx event log, added to nginx.conf
  Caddyfile.analytics     optional Caddy v2 event log, same serving rules as Caddyfile
  access-log.mjs          converts either log to marque.response.v1 JSON lines
  static.test.mjs, access-log.test.mjs   offline test suites
  README.md
```

At build time, `build.mjs` reads `dist/<path>/index.html` or `dist/<path>.html`, runs `optimizeHtml`, and atomically writes `dist/_marque/<path>/index.html` (or `dist/_marque/index.html` for `/`), resolving symlinks via `realpath` and pruning stale or failed variants.

At request time, `nginx.conf` and `Caddyfile` (modeled by `selectVariant`) rewrite only `GET` requests matching an exact enrolled path, empty query string, reader token, and none of the bypass headers (including conditional validator headers `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since` and any request `Cache-Control`, because static server configs cannot parse directives). Both block direct `/_marque/...` access with `404` (case-insensitively), strip validators and inherited CDN cache headers, send `Cache-Control: private, no-store`, `Vary: User-Agent`, `X-Robots-Tag: noindex`, and `X-Content-Type-Options: nosniff`, and fall back to the original page if a variant file is missing or deleted mid-request.

### Static cache safety and boundaries

- Without a CDN in front, nginx and Caddy select the original or variant per request and `private, no-store` keeps browser caches from sharing variants.
- With a shared CDN in front, the browser response caches normally while `private, no-store` prevents the variant from ever entering the CDN. Exclude enrolled paths from CDN rules that force an edge TTL over origin `Cache-Control`, add `proxy_cache_bypass $marque; proxy_no_cache $marque;` if nginx uses `proxy_cache`, and repeat site-wide headers like HSTS inside the `/_marque/` location block.
- nginx cannot distinguish an absent header from an empty header value (such as empty `Cookie:`).
- Build time cannot inspect runtime status codes, `Set-Cookie`, or cache headers, and hosts without header-conditional rewrites (GitHub Pages, S3 website hosting, Netlify `_redirects`) cannot use this adapter.

## 2. Vercel and Next.js adapter (`adapters/vercel/`)

Full guide in [`adapters/vercel/README.md`](../adapters/vercel/README.md).

```
adapters/vercel/
  index.mjs         re-exports plus createHandleRequest test hook
  rewrites.mjs      marqueRewrites, marqueHeaders, matchRewrite, compileHasValue
  handler.mjs       createHandler({ paths, prefix, upstream?, loadPage? })
  vercel.json       identical rules for non-Next deployments
  vercel.test.mjs   offline test suite
  README.md
```

Next.js App Router installs add `beforeFiles: marqueRewrites(paths)` in `next.config.mjs` and one `app/api/marque/[...path]/route.js` exporting `dynamic = "force-dynamic"` and all seven HTTP methods (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`) so non-`GET` reader requests pass through cleanly without `405`. Homepage `/` maps to `/api/marque/__root`. Non-Next projects copy `vercel.json` `rewrites` and place one function file per path (`api/marque/pricing.mjs`, `api/marque/guides/migration.mjs`, `api/marque/__root.mjs`) because standalone Vercel Functions omit catch-all `[...path]` routing. No Middleware is used, keeping browsers completely off Marque code.

Each rewrite matches `READER_UA_VALUE` using character classes (Next compiles `has` values as `new RegExp("^" + value + "$")` with zero flags, so inline `(?i)` throws a `SyntaxError` and returns `500` to every visitor) and carries exactly 16 `missing` headers (`maxItems: 16` in `@vercel/routing-utils`). `x-marque-bypass` plus the 15 highest-priority unsafe headers stay in routing, while the remaining 8 (`HANDLER_ONLY_HEADERS`) are enforced in `handler.mjs` and `core.shouldOptimize` without forwarding credentials. The handler self-fetches the same origin with `x-marque-bypass: 1` and `cache: "no-store"` (stripping credentials and Vercel/Next internal routing headers) or loads static HTML via `loadPage` for eligible requests only, then runs `core.optimize`.

### Vercel cache safety and boundaries

- Vercel evaluates `beforeFiles` rewrites ahead of the edge cache and keys cached entries by post-rewrite destination, separating `/pricing` from `/api/marque/pricing` even without `Vary: User-Agent`.
- The handler returns `Cache-Control: private, no-store` and removes `Vercel-CDN-Cache-Control`, `CDN-Cache-Control`, and Next/Vercel cache-status headers (`x-nextjs-cache`, `x-vercel-cache`), so the variant is never cached. The bypass self-fetch hits the normal `/pricing` entry so browsers and readers share one origin copy.
- Never add a `headers()` rule setting `Cache-Control: public` on an enrolled path because `headers()` runs after rewrites across all methods and can turn `force-dynamic`, `Cookie`, or `POST` responses into `public`. Guard any pre-existing `headers()` rules on enrolled paths with `marqueHeaders` (17 routes per path toward Vercel's 2,048-route limit), and use `loadPage` for static prerendered `page.js` routes.
- On non-Next deploys, `{ "handle": "filesystem" }` runs before `vercel.json` `rewrites`, so static files win over rewrites. On Next 16.5.3, Next strips incoming `X-Nextjs-Data` before routing, so a public reader `GET` carrying it optimizes normally.

## 3. Cloudflare Workers adapter (`adapters/cloudflare/`)

Full guide in [`adapters/cloudflare/README.md`](../adapters/cloudflare/README.md).

```
adapters/cloudflare/
  index.mjs             createHandleRequest plus default Worker export
  wrangler.toml         one exact route per enrolled path
  cloudflare.test.mjs   offline test suite
  verify.mjs            offline edge/cache/rollback verifier (default); optional --base-url staging mode
  README.md
```

Use this adapter only when your hostname is already proxied by Cloudflare (Free plan works). Cloudflare invokes the Worker exclusively on exact routes in `wrangler.toml`, with zero wildcards. Inside `fetch()`, the Worker calls `ctx.passThroughOnException()` first, streams ineligible requests straight through `upstream(request)`, and runs `core.optimize` on eligible reader requests. The Worker's subrequest goes directly to the origin through Cloudflare's cache without re-entering the Worker. For local testing, pass `--local-upstream` to `wrangler dev --local` so subrequests stay off production. `verify.mjs` runs offline by default via `npm run verify:edge` and makes no network calls unless `--base-url` is passed explicitly; see the [Cloudflare guide](../adapters/cloudflare/README.md) for its staging phases.

### Cloudflare cache safety and boundaries

- Because the Worker runs ahead of Cloudflare's cache, Worker responses are never stored by the CDN and only the origin subrequest enters the cache under the URL key.
- Cloudflare ignores `Vary: User-Agent`, so cache isolation depends on running the Worker before the cache together with `private, no-store`. Never call `caches.default.put()` on optimized output or add `User-Agent` to `cf.cacheKey`.
- Exempt enrolled paths from any Browser Cache TTL override that rewrites Worker `Cache-Control`.
- Workers Free budgets roughly 10 ms of CPU per request, and Cloudflare does not document whether `passThroughOnException()` covers CPU-limit errors (1102), so remove heavy pages from routes.

## 4. Amazon CloudFront and Lambda adapter (`adapters/aws/`)

Full guide in [`adapters/aws/README.md`](../adapters/aws/README.md) and Lambda payload contract in [`adapters/aws/lambda-url-v2.contract.md`](../adapters/aws/lambda-url-v2.contract.md).

Each enrolled path gets one exact-path CloudFront `CacheBehaviors` entry configured with all 7 methods, `Managed-CachingDisabled`, `Managed-AllViewerExceptHostHeader`, and the generated `cloudfront-js-2.0` viewer-request function. Eligible reader `GET`s route via OAC SigV4 to an on-demand arm64 Lambda behind an `AWS_IAM` Function URL, which re-checks eligibility, fetches the fixed HTTPS site origin, runs `core.optimize`, and returns `Cache-Control: private, no-store`. Every other request reaches your site origin with cookies, credentials, query strings, methods, and framework headers intact.

### AWS host limits

- Add Marque to an existing distribution (`ExistingDistributionId`, recommended) or deploy a standalone `*.cloudfront.net` test stack.
- Enrolled behaviors use `Managed-AllViewerExceptHostHeader`, so your site origin receives `Host: <SiteOriginDomain>` and the Lambda receives its Function URL domain. Sites requiring the viewer `Host` header on an enrolled path are unsupported.
- CloudFront defaults to 25 cache behaviors per distribution (one per enrolled path) and caps CloudFront Functions at 10,240 bytes (checked at build time).

## Response analytics (`marque.response.v1`)

Every adapter can record which version of an enrolled page a reader got. It is off by default and never changes a response. All adapters use the contract in [`analytics/schema.mjs`](../analytics/schema.mjs), so one [`marque report`](../cli/README.md#marque-report) reads them all. The result is `compact`, `original`, or `error`, and compact share is `compact / (compact + original)`.

Only `GET`s from the three reader tokens on enrolled paths are counted. The page is your configured path or alias. Events never hold a URL, query string, IP address, header, raw user agent, or HTML.

| Adapter | Where the event is written | How to turn it on | Reader requests it does not see |
| --- | --- | --- | --- |
| `static`, Node | `createDirHandler` | `analytics` option | Anything a CDN in front answers from cache |
| `static`, nginx | nginx access log | [`nginx-analytics.conf`](../adapters/static/nginx-analytics.conf), read through `access-log.mjs` | Same as Node, plus locations with their own `access_log` unless the line is repeated |
| `static`, Caddy | Caddy access log | [`Caddyfile.analytics`](../adapters/static/Caddyfile.analytics), read through `access-log.mjs` | Same as Node |
| `vercel` | Route Handler | `analytics` option on `createHandler` | Requests that the rewrite's `missing` headers keep off the handler, and static files served first on non-Next deployments |
| `cloudflare` | Worker | `MARQUE_ANALYTICS` Analytics Engine binding, `MARQUE_ANALYTICS_JSON = "true"`, or the `analytics` option on `createWorker` | Requests with query parameters (Cloudflare exact routes without `*` do not invoke the Worker on them) |
| `aws` | Lambda | `AnalyticsJson=true` stack parameter | Every bypass (query string, credentials, framework headers) that the CloudFront function sends straight to your site |

**Do not compare compact share between adapters.** `cloudflare` and `static` count bypassed requests as `original`, `vercel` sees only some of them, and `aws` sees almost none, so the same traffic gives a higher share on `aws`.

- **Bytes.** `vercel`, `cloudflare`, and `aws` report decoded HTML bytes when they read the page. `static` always reports `null`, because its variants are built ahead of time.
- **Normalizer.** nginx and Caddy lines are not strict events: nginx writes local time offsets, and Caddy adds `status`. `access-log.mjs` converts them and drops every line with an unknown field. The other adapters write strict events directly.
- **Page IDs.** A path with characters that are not safe in a page ID, such as `%` or non-ASCII letters, is still optimized but not counted.
- **Staging.** Set the environment to `test` wherever smoke tests run. `marque report` counts only `production` by default.

## Acceptance matrix (`registerAcceptanceSuite`)

Applies to `static`, `vercel`, and `cloudflare` (`aws` verifies the same guarantees via `adapters/aws/*.test.mjs`).

| Fixture group in `cases.mjs` | Verified outcome |
| --- | --- |
| `NON_READER_USER_AGENTS` on `/pricing` | Byte-for-byte origin response |
| Reader UAs on `ENROLLED_PAGES` | Titles, canonical tags, prices, plan limits, links, table rows, and JSON-LD intact, removable bloat gone, `Cache-Control: private, no-store`, `User-Agent` in `Vary`, zero `STALE_HEADERS` |
| Reader UAs on `EXCLUDED_ROUTES` (`/app`, `/pricing-estimator`, `/old-pricing`, `/account`, `/pricing/`, `/PRICING`) | Byte-for-byte origin response, redirects unfollowed |
| `INELIGIBLE_REQUESTS` | Byte-for-byte origin response |
| `FRAMEWORK_REQUEST_HEADERS` | Byte-for-byte origin response |
| `INELIGIBLE_RESPONSES` (when `checkUpstreamResponses` is `true`) | Byte-for-byte origin response |
| `EXTRA_CACHE_HEADERS` (when `checkUpstreamResponses` is `true`) | Removed for readers, preserved for browsers |
| Reader on `/pricing?` vs `/pricing?plan=team` | Bare `?` optimizes, `?plan=team` returns origin unchanged |
| `CACHE_SEQUENCES` via upstream cache | Browsers receive origin bytes, readers receive compact HTML, cache stores origin HTML only |
| Front cache `reader -> browser` | Optimized variant never stored, following browser gets origin page |

Run integration tests with `node --test integration/*.test.mjs`, individual adapter tests with `node --test adapters/<name>/<name>.test.mjs` (or `cd adapters/aws && npm test`), the full suite with `npm test`, and the offline demo with `npm run demo`.
