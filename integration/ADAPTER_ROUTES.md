# Adapter routes

Marque ships four adapters that serve its optimized HTML to AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) without moving DNS, changing hosts or buying a WAF. Each adapter is a thin shell around `core/index.mjs`. None adds a database or a package dependency; only `aws` adds a service (one on-demand Lambda behind CloudFront).

| Adapter | Pick it when | Runtime HTML work | Core calls | README |
| --- | --- | --- | --- | --- |
| `static` | Pages are prebuilt files behind nginx, Caddy or a Node server you control | None | `optimizeHtml` (build), `shouldOptimize` (reference router) | [`adapters/static/README.md`](../adapters/static/README.md) |
| `vercel` | The site already deploys to Vercel (Next.js or not) | One Route Handler (or one function file per path), enrolled paths only | `shouldOptimize`, `optimize` | [`adapters/vercel/README.md`](../adapters/vercel/README.md) |
| `cloudflare` | The hostname is already proxied by Cloudflare (Free plan is enough) | One Worker, enrolled paths only | `shouldOptimize`, `optimize` | [`adapters/cloudflare/README.md`](../adapters/cloudflare/README.md) |
| `aws` | The site is already behind Amazon CloudFront (or you want a standalone CloudFront test stack) | One `cloudfront-js-2.0` viewer-request function plus one on-demand Lambda, enrolled paths only | `isReader` and `UNSAFE_REQUEST_HEADERS` (generated function), `shouldOptimize`, `optimize` (Lambda) | [`adapters/aws/README.md`](../adapters/aws/README.md) |

## Enrollment guardrail

Only exact, reviewed paths are enrolled. On Kestrel that is `ENROLLED_PATHS = ["/pricing", "/guides/migration"]` (`integration/site/origin.mjs`). Both of the following pages *look* like candidates and are deliberately left out, because no transform can make them safe:

| Path | Why it stays out |
| --- | --- |
| `/app` | JavaScript shell. Without its script, there are no facts to read. |
| `/pricing-estimator` | CSS hides conflicting prices (`.annual-only, .legacy-tier { display: none; }`). Stripping stylesheets would put `$190/seat/yr` and `Business: $99/seat/mo` next to the real plans. |

The redirect `/old-pricing`, the private `/account`, the variants `/pricing/` and `/PRICING`, and every other path are also passed through byte for byte (`EXCLUDED_ROUTES` in `integration/fixtures/cases.mjs`).

Every adapter enforces the list *at the platform layer*, so unenrolled paths never reach Marque code:

- **`static`:** a server-level `volatile` `$marque_variant` map keyed on the exact `$uri` in [`adapters/static/nginx.conf`](../adapters/static/nginx.conf), and an exact-path `expression` in the `@marque` matcher in [`adapters/static/Caddyfile`](../adapters/static/Caddyfile).
- **`vercel`:** one exact `beforeFiles` rewrite rule per enrolled path (`adapters/vercel/rewrites.mjs`, or the same rules in `adapters/vercel/vercel.json` for non-Next projects).
- **`cloudflare`:** one exact Worker route per enrolled path (`adapters/cloudflare/wrangler.toml`).
- **`aws`:** one exact-path CloudFront `CacheBehaviors` entry per enrolled path, each running the generated `cloudfront-js-2.0` viewer-request function ([`adapters/aws/README.md`](../adapters/aws/README.md)).

No adapter supports wildcards or prefixes. A page joins the list only after someone checks it with JavaScript **and CSS** disabled.

## Rules every adapter keeps

1. **Browsers are untouched.** A request without a reader user-agent gets the origin's bytes and headers. Adapters add no `Vary` and change no `Cache-Control` on browser responses.
2. **Fail toward the original.** The ineligible requests and responses in `cases.mjs` return the origin response unchanged: query string, `HEAD`/`POST`, viewer credentials (`Cookie`, `Authorization`, `Proxy-Authorization`, `Cf-Access-Jwt-Assertion`), `Poppy-Session`, previews and bypasses (`X-Preview`, `X-Draft-Mode`, `X-Prerender-Revalidate`, `X-Vercel-Protection-Bypass`), `Range`, `If-Range`, `no-transform` (including a malformed request `Cache-Control` with an unclosed quote, which core treats as possibly hiding `no-transform`), non-200, non-HTML (including RSC payloads, `text/x-component`), not `public`, `Set-Cookie`, `Signature`. A bare trailing `?` counts as no query. Core owns these checks (`UNSAFE_REQUEST_HEADERS` in `core/index.mjs`). Adapters repeat them only where a static rule has to. Core also rejects framework subrequests (`FRAMEWORK_REQUEST_HEADERS`: `rsc`, `next-router-state-tree`, `next-router-prefetch`, `next-router-segment-prefetch`, `next-action`, `x-nextjs-data`, `x-middleware-subrequest`), which are in `UNSAFE_REQUEST_HEADERS`. Platform routers should still bypass Marque on them so the request never costs an invocation.
3. **The optimized variant is never storable by a shared cache.** It carries `Cache-Control: private, no-store` and `Vary: User-Agent`, with the stale headers in `STALE_HEADERS` removed. A shared cache can only ever hold the browser version. The worst case is a reader getting the original page, never a browser getting the optimized one. `Vary` alone is not relied on, because several CDNs (Cloudflare among them) ignore `Vary: User-Agent`.
4. **The user-agent is a format hint, not access control.** Anyone can send `Claude-User`. Only public pages are enrolled.

## Test hooks

### Web-standard adapters: `registerAcceptanceSuite`

The three Web-standard adapters (`static`, `vercel`, `cloudflare`) each export one factory and run the identical offline suite through `registerAcceptanceSuite` in `integration/acceptance/harness.mjs`:

```js
// adapters/<name>/index.mjs
export function createHandleRequest({ paths, upstream }) // => handleRequest, or Promise<handleRequest> (static)
// handleRequest(request: Request) => Promise<Response>
// upstream(request: Request) => Promise<Response>   fetch-compatible; never the network in tests
```

Each adapter's test file lives next to the adapter, at `adapters/<name>/<name>.test.mjs` (`adapters/static/static.test.mjs`, `adapters/vercel/vercel.test.mjs`, `adapters/cloudflare/cloudflare.test.mjs`), and registers the suite in a few lines:

```js
// adapters/cloudflare/cloudflare.test.mjs (excerpt)
import { registerAcceptanceSuite } from "../../integration/acceptance/harness.mjs";
import { ENROLLED_PATHS } from "../../integration/site/origin.mjs";
import { createHandleRequest } from "./index.mjs";

registerAcceptanceSuite({
  name: "cloudflare",
  createHandler: (upstream) => createHandleRequest({ paths: ENROLLED_PATHS, upstream }),
});
```

`registerAcceptanceSuite({ name, createHandler, handleRequest, core, ignoreHeaders = [], checkUpstreamResponses = true, prebuilt = false, describe, test })`:

- `createHandler(upstream)` may return `handleRequest` or a `Promise<handleRequest>`. Static returns a promise because `buildVariants` reads pages from `upstream` before the first request.
- `checkUpstreamResponses: false` is passed only by `static`. It validates eligibility at build time (`buildVariants` refuses an ineligible page), not per request. So the tests that feed edited origin responses through the adapter (`INELIGIBLE_RESPONSES`, `EXTRA_CACHE_HEADERS`) are left out entirely rather than skipped. Vercel and Cloudflare leave the default.
- `prebuilt: true` is passed only by `static`. Readers get a variant built ahead of time and never reach `upstream`, so the upstream-cache sequences skip the exact hit and miss counts, and they accept more than one shared entry. Every browser must still get the exact origin bytes in a shareable response. Every reader must still get optimized HTML that is not shareable. Every stored entry must be the origin HTML.
- `core` (`core/index.mjs`, or any module with `isReader`, `shouldOptimize`, `optimize` and `optimizeHtml`) adds direct contract checks; `integration/acceptance.test.mjs` passes the real core. `ignoreHeaders` lists headers a platform legitimately rewrites on passthrough. `handleRequest` is a fallback for an adapter that can't take an `upstream`; the cache scenarios are then skipped, so no Marque adapter uses it.

The harness passes `fetchOrigin` (`integration/site/origin.mjs`) as `upstream`. For the cache scenarios it passes `createSharedCache(fetchOrigin).fetch` (`integration/test-helpers/shared-cache.mjs`). It runs:

- **Upstream cache, alternating** (`handleRequest` → shared cache → origin), for both `CACHE_SEQUENCES` on `/pricing`: `browser → reader → browser → reader` and `reader → browser → reader`, each with a fresh cache. Every browser response is the origin's bytes and shareable. Every reader response is optimized and not shareable. The cache holds exactly one entry, the origin HTML (with `prebuilt`: only origin HTML, with no count checks).
- **Front cache, poisoning** (shared cache → `handleRequest` → origin), `reader → browser`: the reader's optimized response must not be stored, so the browser that follows gets the origin page. This is the downstream-CDN case: a CDN in front of the adapter.

### AWS: separate CloudFront + Lambda integration checks

`aws` does **not** use `registerAcceptanceSuite`. Its platform is a CloudFront behavior plus a Lambda Function URL, not a `Request → Response` handler, so it runs its own **separate CloudFront + Lambda Function URL v2 contract and package E2E integration checks** (`adapters/aws/*.test.mjs`: `cloudfront-routing.contract.test.mjs`, `lambda-url-v2.contract.test.mjs`, `e2e-package.test.mjs`). They also exercise the Kestrel origin (`integration/site/origin.mjs`) and are included in `npm test`. See section 4 below.

The per-platform sections below explain why each adapter passes on its real platform, not just in the tests.

## 1. Static build-time generation: `adapters/static/`

Full guide: [`adapters/static/README.md`](../adapters/static/README.md).

### Files

```
adapters/static/
  index.mjs         # createHandleRequest; exports buildVariants, selectVariant, createDirHandler, …
  build.mjs         # CLI: node adapters/static/build.mjs --dist dist --paths /pricing,/guides/migration
  nginx.conf        # snippet
  Caddyfile         # snippet
  static.test.mjs   # node --test adapters/static/static.test.mjs
  README.md
```

### Lifecycle

**Build (once per deploy).** For each enrolled path, the build reads `dist/<path>/index.html` (or `dist/<path>.html`) and writes `optimizeHtml(html)` to `dist/_marque/<path>/index.html`. A missing file fails the build. The build never crawls and never touches files that are not enrolled. `buildVariants({ read, write, remove, listExisting, paths })` is the same logic in memory. `build.mjs` resolves symlinks (`realpath`) before it compares paths, so invoking it through a symlinked path (a symlinked `node_modules/.bin` entry, a symlinked checkout, or a symlinked `--dist`) runs the build cleanly instead of silently skipping it or writing outside `dist`.

**Request (no runtime parsing).** The server serves `_marque/<path>/index.html` in place of `<path>` only for a `GET` on an exact enrolled path with an empty query string and a reader user-agent token, and only when none of the bypass headers is present: credentials, `Range`/`If-Range`, the conditional headers (`If-None-Match`, `If-Modified-Since`, `If-Match`, `If-Unmodified-Since`), Poppy, preview and protection-bypass headers, Cloudflare Access headers, framework/RSC headers, and any request `Cache-Control`.

The shipped configs are the source of truth; this document does not duplicate them. Use [`adapters/static/nginx.conf`](../adapters/static/nginx.conf) and [`adapters/static/Caddyfile`](../adapters/static/Caddyfile) as they are. What the nginx snippet does:

- **Server-level routing, no per-path `location`.** `map`s in `http {}` compute `$marque_ua`, then `$marque`, then a `volatile` `$marque_variant` map keyed on the exact `$uri`. One server-level `if ($marque_variant)` rewrites only a selected reader request. Non-readers never touch Marque and stay in the site's own locations with their own headers.
- **Query.** The `$marque` key uses `$args`, which is empty for both `/pricing` and `/pricing?`, so a bare `?` counts as no query (as in core and the Caddyfile); `/pricing?plan=team` is not rewritten.
- **Bypass headers.** Every bypass header is part of the `$marque` key, including the conditional headers `If-None-Match`, `If-Modified-Since`, `If-Match` and `If-Unmodified-Since` (the variant has no validators, so only the original can answer them). The `Cache-Control` request-header check is coarser than core's `no-transform` check: static rules can't parse directives, so any client `Cache-Control` falls back to the original.
- **Missing variant.** `try_files $uri @marque_original` plus `error_page 404 = @marque_original` hand the original URL back to the site's locations when the variant file is missing or deleted mid-request (as a rebuild can do). Never a 404.
- **Variant headers.** The `^~ /_marque/` location is `internal`, sets `expires off` (a server-level `expires` must not reach the variant), removes `Last-Modified` with `add_header Last-Modified "" always`, and adds `Cache-Control: private, no-store`, `Vary: User-Agent`, `X-Robots-Tag: noindex` and `X-Content-Type-Options: nosniff`, with `etag off`, `max_ranges 0` and `if_modified_since off`.
- **Direct access.** `location ~* ^/_marque(?:/|$) { return 404; }` blocks `/_MARQUE/...` on case-insensitive filesystems.
- **Empty headers.** nginx can't tell an absent header from an empty one, so a request carrying an empty `Cookie:` value still counts as having no cookie and gets the variant.

The Caddyfile expresses the same rule with one `@marque` matcher (an `expression` on `{http.request.orig_uri.path}` and `{http.request.orig_uri.query} == ""`, `method GET`, `header_regexp User-Agent …`, one `not header … *` per bypass header, and a `file` check so a missing variant means no match). Direct requests are refused with `@marque_direct path /_marque /_marque/*` → `respond 404`. The `header @marque` block sets the variant headers and strips `ETag`, `Last-Modified`, `Accept-Ranges` and the inherited CDN and legacy cache headers (`CDN-Cache-Control`, `Cloudflare-CDN-Cache-Control`, `Vercel-CDN-Cache-Control`, `Surrogate-Control`, `Edge-Control`, `Expires`, `Pragma`).

`selectVariant(request, paths)` returns `"/_marque/pricing/index.html"` or `null`. It calls `core.shouldOptimize` (method, exact path, query, unsafe headers, reader user-agent), then also refuses `CONDITIONAL_HEADERS` and any request `Cache-Control` (the coarse check the snippets need). It is the executable spec for the snippets and a ready-made `node:http`/Express helper; `createDirHandler({ distDir, paths })` serves a `dist` folder with the same fallback.

### Adopting it without a DNS or host move

Add one build step and paste one snippet into the server config you already run. Hosts with no header-conditional rewrites (GitHub Pages, S3 website hosting, Netlify `_redirects`) cannot use this adapter. Use `cloudflare` if the hostname is already proxied, or `aws` if it is already behind CloudFront. Otherwise leave the site out. Don't move it.

### Alternating browser ↔ reader on `/pricing`: why the cache stays clean

- **No cache in front of nginx:** each request picks its own file. The variant response is `private, no-store`, so the browser's own HTTP cache never reuses it for anyone else.
- **Shared CDN in front of nginx** (the dangerous topology): the browser response is `public, max-age=300` with no `Vary: User-Agent`, so the CDN stores it under the URL and may serve it to the next reader. That is safe but unoptimized. The variant is `no-store`, so the CDN never stores it and a later browser can't receive it.
- **Gotchas:**
  - CDN rules that *ignore origin `Cache-Control`* (for example Cloudflare "Cache Everything" with an Edge TTL override, or a Fastly VCL that forces TTL) would store the variant under the browser's key. That poisons the cache. Exclude enrolled paths from such rules, or bypass the cache when the user-agent is a reader.
  - If nginx itself `proxy_cache`s an app, add `proxy_cache_bypass $marque; proxy_no_cache $marque;`.
  - `add_header` in the `/_marque/` location replaces server-level `add_header` for the variant. Repeat headers such as HSTS there if you use them.

### Boundaries

- Build time can't see runtime status, `Set-Cookie` or `Cache-Control`. Only enroll pages that are static, public and 200 at build.
- The regex in the snippets copies `isReader`. A parity test keeps them from drifting.
- The variant is only as fresh as the last build.
- Out of scope: Apache `.htaccess`, generated server config, and runtime rewriting.

### Test hook and topology

`createHandleRequest({ paths, upstream })` is async: it builds the variants in memory by reading every enrolled page through `upstream`, then serves `selectVariant` hits from that map and passes everything else to `upstream`, with the same headers as `nginx.conf`. `adapters/static/static.test.mjs` registers it with `checkUpstreamResponses: false` and `prebuilt: true`.

In the upstream-cache sequences the reader gets the prebuilt variant and never touches the cache, but the build reads *every* enrolled path through the cache first. That changes the hit and miss counts, and a build read with different `Accept-Encoding` can leave a second, equally clean origin entry. `prebuilt: true` drops those count checks and keeps the ones that matter: browser bytes, an optimized reader, and a cache that holds only origin HTML. `integration/prebuilt.test.mjs` runs this mode against a minimal build-time adapter. In the front-cache test the variant is `no-store`, so the browser that follows gets the origin page.

`static.test.mjs` also runs every UA in `USER_AGENTS` through both `isReader` and the regexes in `nginx.conf` and the `Caddyfile`, and asserts they agree.

## 2. Next.js / Vercel: `adapters/vercel/`

Full guide: [`adapters/vercel/README.md`](../adapters/vercel/README.md).

### Files

```
adapters/vercel/
  index.mjs         # re-exports + createHandleRequest (test hook: routing rules + handler)
  rewrites.mjs      # marqueRewrites(paths, { prefix = "/api/marque" }) → has/missing rules; marqueHeaders
  handler.mjs       # createHandler({ paths, prefix, upstream = fetch, loadPage }) → { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS }
  vercel.json       # same rules for non-Next projects
  vercel.test.mjs   # node --test adapters/vercel/vercel.test.mjs
  README.md
```

The site adds (Next.js App Router):

```js
// next.config.mjs
export default { async rewrites() { return { beforeFiles: marqueRewrites(["/pricing", "/guides/migration"]) }; } };

// app/api/marque/[...path]/route.js
export const dynamic = "force-dynamic";
export const { GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS } = createHandler({ paths: ["/pricing", "/guides/migration"] });
```

All seven methods are exported so a reader `HEAD`/`POST`/… that the rule rewrites is passed through to the page instead of getting a 405. Only `GET` is ever optimized. An enrolled homepage `/` is rewritten to `/api/marque/__root`, because `/api/marque/` would not reach a catch-all route.

Non-Next projects copy the rules from `vercel.json` and add **one function file per enrolled path** at the rewrite destination (`api/marque/pricing.mjs`, `api/marque/guides/migration.mjs`, and `api/marque/__root.mjs` for `/`), because standalone Vercel Functions do not route catch-all `[...path]` filenames.

There is no Middleware. Middleware runs on every request, which costs invocations and puts code in front of browsers.

### Lifecycle

1. Vercel routing evaluates one `beforeFiles` rule per enrolled path:
   ```json
   { "source": "/pricing", "destination": "/api/marque/pricing",
     "has": [{ "type": "header", "key": "user-agent", "value": ".*(?:^|[\\s(;])([Cc][Hh][Aa][Tt][Gg][Pp][Tt]-[Uu][Ss][Ee][Rr]|[Cc][Ll][Aa][Uu][Dd][Ee]-[Uu][Ss][Ee][Rr]|[Pp][Ee][Rr][Pp][Ll][Ee][Xx][Ii][Tt][Yy]-[Uu][Ss][Ee][Rr])(?:[/\\s;)]|$).*" }],
     "missing": [{ "type": "header", "key": "x-marque-bypass" },
                 { "type": "header", "key": "cookie" },
                 { "type": "header", "key": "authorization" },
                 { "type": "header", "key": "rsc" },
                 { "type": "header", "key": "next-router-prefetch" }] }
   ```
   The `missing` list is abridged here. Vercel's route schema (`headersSchema` in `@vercel/routing-utils`) caps `missing` at `maxItems: 16`; a longer list fails the deploy. `marqueRewrites` in `adapters/vercel/rewrites.mjs` therefore puts the 16 highest-priority headers in `missing`: the loop guard (`x-marque-bypass`), viewer credentials and Poppy sessions (`cookie`, `authorization`, `poppy-session`, …), Vercel preview and protection bypasses (`x-prerender-revalidate`, `x-vercel-protection-bypass`, …), and the primary Next/RSC headers. The rule is only a prefilter: `handler.mjs` and `core.shouldOptimize` still enforce the full 23-header `core.UNSAFE_REQUEST_HEADERS` list, so a request carrying one of the 8 handler-only headers (`HANDLER_ONLY_HEADERS`) is passed through unoptimized, and the handler never forwards credentials on its self-fetch. The `value` is `READER_UA_VALUE` from that file, verbatim. It has no `(?i)` prefix: Next.js compiles a `has` value as `new RegExp("^" + value + "$")` with no flags, so `(?i)` is a JavaScript `SyntaxError` on every request to the enrolled path (browsers get a 500 too). Case-insensitivity is spelled with character classes instead.
   Browsers never match. The user-agent pattern uses the same token boundaries as `isReader` and `nginx.conf`. A plain `\b` would also match `foo-ChatGPT-User` or `ChatGPT-User-beta`, because `-` counts as a word boundary, and would waste invocations. `FRAMEWORK_REQUEST_HEADERS` in `integration/fixtures/cases.mjs` is the list to test against. Core rejects all of them, so a framework header in `missing` only saves the invocation, and one that falls outside the 16-entry cap costs one invocation that passes the request through.
2. The handler rebuilds the original request: the pathname from the rewrite destination, plus the original query and headers. Paths not in `paths` return 404, so the handler is not an open proxy.
3. The handler fetches its own deployment at the original URL. The request forwards the original headers minus credentials, preview tokens and internal routing headers, plus `x-marque-bypass: 1`, and uses `cache: "no-store"` so Next's Data Cache stays out of the way. The rule's `missing` clause sends that request to the real page. **This is the loop guard.** A client that spoofs the header just gets the normal page. With `loadPage`, eligible requests skip the self-fetch (see the README).
4. The handler returns `optimize(originalRequest, upstreamResponse, paths)`. Core removes `Vercel-CDN-Cache-Control` along with the other CDN cache headers. Kestrel sends it on every public page, and `STALE_HEADERS` checks that it is gone. The `EXTRA_CACHE_HEADERS` test also checks that the reader variant drops it while the browser response keeps it.

### Adopting it without a DNS or host move

It ships with the existing deploy. No domain change, no Vercel Firewall rules, no plan upgrade.

A default installation makes **no changes to browser caching**: browsers keep whatever `Cache-Control` the page already sends. Do not "fix" caching by overriding `Cache-Control` to `public` in `next.config.mjs` `headers()`. `headers()` runs for every method and overwrites the `private, no-store` that Next sets on `force-dynamic` pages, on responses to requests with a `Cookie`, and on `POST`, so it can make personalized responses shareable. For static `page.js` routes, pass `loadPage` to `createHandler`: it serves the prebuilt page file directly, and only after the full `core.shouldOptimize` eligibility check (plain `GET`, no query, no unsafe header), so the self-fetch is skipped without loosening any eligibility rule.

Real Vercel constraints to plan around:

- Every rewrite must validate against Vercel's route schema, including `maxItems: 16` on `missing`. A deployment holds at most 2,048 routes. Each enrolled path is one rule toward that cap, and 17 rules per path (`1 + 16`) if existing `headers()` rules on it are rebuilt with `marqueHeaders`, so enroll paths, not whole sections.
- On non-Next deploys, Vercel's route table puts `{ "handle": "filesystem" }` before `vercel.json` `rewrites`: a static file at the enrolled path is served before the rewrite is consulted. Enroll rendered routes, or use the Next.js setup (`beforeFiles` runs before the filesystem).
- Next 16 deletes an incoming `X-Nextjs-Data` header as internal before any route runs, so a reader request carrying it reaches the handler as a plain reader `GET` and gets the optimized public page. Nothing private is involved; the app never sees that header either.

### Alternating browser ↔ reader on `/pricing`: why the cache stays clean

- Rewrites run in Vercel's routing layer **before** the edge cache, and the cache key is the post-rewrite destination. A browser on `/pricing` and a reader on `/api/marque/pricing` never share an entry. That holds even though Vercel's CDN does not key on `User-Agent`.
- The handler response is `private, no-store`. Vercel caches function responses only when they carry `s-maxage`/CDN cache headers, so the variant is not stored even under its own key.
- The bypass subrequest hits the normal `/pricing` entry, including ISR or prerendered output. Readers and browsers share the *origin* copy, which is identical for both.
- **Gotchas:**
  - `headers()` in `next.config` and `headers` in `vercel.json` match the *source* path and are applied after the rewrite. A rule that adds `s-maxage` or `CDN-Cache-Control` to `/pricing` would land on the variant. They also run for every method and overwrite `private, no-store` on `force-dynamic`, `Cookie` and `POST` responses. Don't set cache headers on enrolled paths that way (Marque's default leaves browser caching unchanged); build any existing rules on enrolled paths with `marqueHeaders`.
  - Next 14 caches `GET` Route Handlers and `fetch()` by default. `dynamic = "force-dynamic"` and `cache: "no-store"` are required, not optional.
  - Deployment Protection blocks the self-fetch on protected previews. Verify on production, or use `loadPage`. Don't forward the protection-bypass token.
  - Confirm on the deployment with alternating `curl -s -o /dev/null -D - -A "Claude-User/1.0" https://<host>/pricing` and the same command with a browser user-agent, checking `x-vercel-cache` and `cache-control`. Use `GET` (as here), not `curl -I`: `HEAD` is passed through untouched.

### Boundaries

- Each reader hit costs one function invocation and one internal fetch (no internal fetch with `loadPage`).
- Files in `public/` may be matched before `beforeFiles` rewrites, and on non-Next deploys `{ "handle": "filesystem" }` precedes `vercel.json` `rewrites`. Enroll rendered routes, not raw files.
- `missing` holds at most 16 headers (Vercel schema); the remaining `UNSAFE_REQUEST_HEADERS` are enforced in the handler and core, not in routing.
- Out of scope: Pages Router beyond a one-line wrapper, and Edge runtime tuning. The handler uses the Node runtime.

### Test hook and topology

`createHandleRequest({ paths, upstream })` in `adapters/vercel/index.mjs` pairs `marqueRewrites(paths)` with an offline model of Next's matcher (`matchRewrite`, `compileHasValue`) and `createHandler`: a matching request goes to the handler, whose self-fetch goes back through the same router; everything else goes to `upstream`. `adapters/vercel/vercel.test.mjs` registers it exactly like the Cloudflare example (`name: "vercel"`). Upstream-cache topology: router → (variant handler | cache → origin). This mirrors Vercel, where rewrites run before the cache and the bypass subrequest goes back through the router to the cache. Front-cache test: the variant is `private, no-store`, which also models Vercel not caching the function response. Extra cases in `adapters/vercel/vercel.test.mjs` include:

- a reader-UA request carrying `x-marque-bypass` reaches the origin exactly once (no loop),
- `GET /api/marque/account` (and `/api/marque/..%2faccount`) returns 404,
- homepage `/` via `/api/marque/__root`,
- `vercel.json` equals `marqueRewrites(ENROLLED_PATHS)` and `missing` is exactly 16 entries.

## 3. Cloudflare Worker: `adapters/cloudflare/`

Full guide: [`adapters/cloudflare/README.md`](../adapters/cloudflare/README.md).

### Files

```
adapters/cloudflare/
  index.mjs             # createHandleRequest (test hook); default export is the Worker
  wrangler.toml         # one exact route per enrolled path
  cloudflare.test.mjs   # node --test adapters/cloudflare/cloudflare.test.mjs
  README.md
```

```js
export function createHandleRequest({ paths, upstream }) {
  return async (request) => {
    if (!shouldOptimize(request, paths)) return upstream(request);  // stream through untouched
    return optimize(request, await upstream(request), paths);
  };
}
```

The default export builds the handler from `DEFAULT_PATHS` (or the `MARQUE_PATHS` variable) and `fetch`.

```toml
routes = [
  { pattern = "kestrel.example/pricing", zone_name = "kestrel.example" },
  { pattern = "kestrel.example/guides/migration", zone_name = "kestrel.example" },
]
```

### Lifecycle

Cloudflare invokes the Worker only on the exact enrolled routes. Everything else, including `/app` and `/pricing-estimator`, goes straight to the origin. The Worker's `fetch(request)` to its own route goes to the origin through Cloudflare's cache and does not re-enter the Worker, so no bypass header is needed. The Worker calls `ctx.passThroughOnException()` before any Marque code runs, so an unhandled exception falls back to the origin instead of an error page. Cloudflare doesn't document whether that also covers a CPU-limit error (1102), so don't rely on it for slow pages. The offline tests only check that it is called first and that a missing or throwing `passThroughOnException` does not break the request; the fallback itself needs a check on a real deployment.

### Adopting it without a DNS or host move

Worker routes need the hostname to be proxied by Cloudflare already. For such a zone (Free plan, no WAF rules), adoption is one deploy and one route per enrolled path, and the origin stays where it is. For a site not on Cloudflare, this adapter is *not* the no-move path. Use `static`, `vercel` if the site is on Vercel, or `aws` if it is behind CloudFront. The README says so in its first paragraph.

To try it locally, run `wrangler dev --local` **with `--local-upstream`**. Without it, `wrangler dev` rewrites every request to the host in `routes`, so the Worker's `fetch()` goes to the live production site.

### Alternating browser ↔ reader on `/pricing`: why the cache stays clean

- The Worker runs **in front of** Cloudflare's cache. Worker responses are never stored by the CDN. Only the Worker's `fetch()` subrequest uses the cache.
- The subrequest's cache key is the URL, not the user-agent. Browsers and readers share one cached *origin* copy. That is correct because the origin serves the same HTML to both. Each reader response is produced fresh after the cache.
- **Gotchas:**
  - Cloudflare ignores `Vary: User-Agent`. Safety comes from the Worker sitting before the cache plus `no-store`, never from `Vary`.
  - Never `caches.default.put()` the optimized response, and never add the user-agent to `cf.cacheKey`.
  - Cache Rules ("Cache Everything", Edge TTL overrides) affect only the origin subrequest, which is safe. A **Browser Cache TTL** override can rewrite `Cache-Control` on responses. Check with `curl -s -o /dev/null -D - -A "Claude-User/1.0" https://<host>/pricing` that the reader still sees `private, no-store`, and exempt enrolled paths if it does not. Don't use `curl -I`: it sends `HEAD`, which Marque passes through untouched, so it shows the origin headers, not the reader variant's.
  - Core strips `CDN-Cache-Control` and `Cloudflare-CDN-Cache-Control` so nothing downstream of the Worker stores the variant.
  - An origin that itself sniffs user-agents (bot-specific HTML) would mix under the URL key. That is out of scope. Kestrel serves one HTML.

### Boundaries

- Workers Free allows about 10 ms of CPU per request. A page whose `optimize` goes over that budget leaves the route list. Routes are never widened.
- Out of scope: custom domains, `workers.dev`-as-proxy, storing variants in KV or the Cache API, and Pages Functions.

### Test hook and topology

Wiring is the example under "Test hooks". The upstream-cache topology (`handleRequest` → cache → origin) is exactly Cloudflare's: the Worker runs before the cache. The front-cache test covers a second CDN or proxy downstream of the Worker. The test runs under plain Node 22: core's `optimize` must not need the Workers runtime. `adapters/cloudflare/cloudflare.test.mjs` also parses the `wrangler.toml` route patterns and asserts they equal `ENROLLED_PATHS` exactly, with no `*`.

## 4. Amazon CloudFront + Lambda: `adapters/aws/`

Full guide: [`adapters/aws/README.md`](../adapters/aws/README.md).

Each enrolled path gets one exact-path CloudFront `CacheBehaviors` entry with all 7 methods, `Managed-CachingDisabled`, `Managed-AllViewerExceptHostHeader` and the generated `cloudfront-js-2.0` viewer-request function. The function sends only eligible reader `GET`s to an on-demand arm64 Lambda behind an `AWS_IAM` Function URL that only CloudFront Origin Access Control can call; the Lambda re-checks eligibility, fetches the fixed site origin, runs `core.optimize` and answers `Cache-Control: private, no-store`. Everything else on the path reaches the site origin with cookies, `Authorization`, query, method and framework headers intact. Nothing on an enrolled path is shared-cached.

Host limitations, from the README:

- **Requires CloudFront.** Add Marque to an existing distribution (`ExistingDistributionId`, recommended), or deploy the standalone test stack, which creates its own `*.cloudfront.net` distribution in front of your HTTPS origin.
- **`Host` sent to the origin is the origin domain, never the viewer's.** Enrolled behaviors use `Managed-AllViewerExceptHostHeader`, so the site origin receives `Host: <SiteOriginDomain>` and the Lambda receives its Function URL domain. A site that needs the viewer's `Host` on an enrolled path is **not supported**; don't enroll such a page.
- **25 cache behaviors per distribution** by default (CloudFront), and each enrolled path uses one.
- **10,240-byte CloudFront Function limit.** The build fails if the generated viewer-request code is larger.

Tests: separate CloudFront + Lambda Function URL v2 contract and package E2E integration checks (`adapters/aws/*.test.mjs`), not `registerAcceptanceSuite`. The E2E suite builds and unzips the package, then drives viewer → generated function → CloudFront simulator → OAC/`AWS_IAM` → extracted Lambda → Kestrel origin (`integration/site/origin.mjs`). They run under `npm test`, or from the adapter with `cd adapters/aws && npm test`.

## Acceptance matrix (`registerAcceptanceSuite`: `static`, `vercel`, `cloudflare`)

| Fixture group in `cases.mjs` | Expectation |
| --- | --- |
| `NON_READER_USER_AGENTS` → `/pricing` | Identical to the origin |
| Reader UAs → `ENROLLED_PAGES` | Titles, canonical links, facts, plan limits, links, table rows and JSON-LD kept; `bloat` gone; `private, no-store`; `Vary: User-Agent`; no `STALE_HEADERS` |
| Reader UAs → `EXCLUDED_ROUTES` (`/app`, `/pricing-estimator`, `/old-pricing`, `/account`, `/pricing/`, `/PRICING`) | Identical to the origin; redirect not followed |
| `INELIGIBLE_REQUESTS` (query, `HEAD`/`POST`, credentials, Poppy, previews/bypasses, `Range`/`If-Range`, `no-transform`, malformed `Cache-Control`) | Identical to the origin |
| `FRAMEWORK_REQUEST_HEADERS` (each sent alone with a reader UA) | Identical to the origin |
| `INELIGIBLE_RESPONSES` (`checkUpstreamResponses`; off for static) | Identical to the origin |
| `EXTRA_CACHE_HEADERS` added upstream (`checkUpstreamResponses`; off for static) | Reader variant drops all of them; browsers keep them |
| Reader on `/pricing?` (bare `?`) | Optimized, like `/pricing`; `/pricing?plan=team` is identical to the origin |
| `CACHE_SEQUENCES` via upstream cache | Browsers always get the origin bytes; readers get the optimized page; the cache holds only the origin HTML (exact hit/miss counts unless `prebuilt`) |
| Front cache `reader → browser` | The optimized response is never stored; the browser gets the origin |

The `aws` adapter checks the same properties through its own contract and E2E suites (section 4).

Run the integration tests with `node --test integration/*.test.mjs`, an adapter's tests with `node --test adapters/<name>/<name>.test.mjs` (AWS: `cd adapters/aws && npm test`), or everything with `npm test`. For a human-readable run against the real core, use `node integration/demo.mjs`.
