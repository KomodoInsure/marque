# Adapter routes and cache safety

Marque ships four adapters serving compact HTML, or [Markdown if you opt in](#markdown-markdown-true), to user-initiated AI retrieval readers (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) on infrastructure you already run (static web servers, Vercel, Cloudflare, or CloudFront, plus an optional standalone CloudFront test stack) without a WAF. Every adapter wraps [`core/index.mjs`](../core/index.mjs) with zero database or external npm dependencies. Only `aws` deploys new compute resources (one on-demand regional Lambda behind CloudFront, plus a consumer Lambda if you turn on durable analytics).

| Adapter | Best fit | Runtime HTML work | Core calls | Guide |
| --- | --- | --- | --- | --- |
| `static` | Prebuilt files behind nginx, Caddy, or a Node server you control | None | `optimizeHtml` (build), `shouldOptimize` (reference router) | [`adapters/static/README.md`](../adapters/static/README.md) |
| `vercel` | Sites deployed to Vercel (Next.js or standalone functions) | One Route Handler (or one function per path) on enrolled paths. None for prebuilt static sites, where one Edge middleware serves compact bytes compiled at build time | `shouldOptimize`, `optimize` (at build time for prebuilt static sites) | [`adapters/vercel/README.md`](../adapters/vercel/README.md) |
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
- `vercel` generates one exact `beforeFiles` rewrite per path via `adapters/vercel/rewrites.mjs` (mirrored in `adapters/vercel/vercel.json`), or one exact middleware route per path via `adapters/vercel/prebuilt.mjs` for static sites.
- `cloudflare` binds one exact route per path in `adapters/cloudflare/wrangler.toml`.
- `aws` renders one exact-path CloudFront `CacheBehaviors` entry per path running the generated `cloudfront-js-2.0` viewer-request function.

## Shared adapter invariants

1. **Browsers and crawlers stay untouched.** By default, any request outside the three reader product tokens (including ordinary browsers, hosted interactive browsers such as Anthropic's `Claude-Agent`, search and indexing crawlers such as `OAI-SearchBot`, `Claude-SearchBot`, and `PerplexityBot`, and model training crawlers such as `GPTBot` and `ClaudeBot`) receives your origin's bytes and headers with no added `Vary` or altered `Cache-Control`. [`markdownByAccept`](#markdown-by-accept-markdownbyaccept-true) can also give Markdown to other clients, but never to a page navigation, a browser agent, or a [listed crawler](#listed-crawlers). Note that the AWS adapter disables CloudFront edge caching on enrolled paths via `Managed-CachingDisabled` (see section 4).
2. **Ambiguous requests fail toward the original.** Query strings, non-`GET` methods (`HEAD`, `POST`), credentials (`Cookie`, `Authorization`, `Proxy-Authorization`, `Cf-Access-*`), `Poppy-Session`, preview/draft/bypass headers, `Range`/`If-Range`, Next.js/RSC framework headers (`FRAMEWORK_REQUEST_HEADERS`), `Cache-Control: no-transform`, malformed `Cache-Control`, non-`200`, non-HTML (`text/x-component`), non-`public`, `Set-Cookie`, and `Signature` all return the original response unchanged. [Navigation headers and conflicting agent evidence](#navigation-and-conflicting-evidence) do the same, even on a request that names a reader. A bare trailing `?` counts as an empty query string.
3. **Shared caches store only the browser version.** Rewritten responses send `Cache-Control: private, no-store` and append `User-Agent` to `Vary` (and `Accept` when Markdown is on), stripping every header in `STALE_HEADERS`. Adapters never rely on `Vary: User-Agent` alone because CDNs including Cloudflare ignore it.
4. **User-Agent is an unverified format hint.** Any client can send `Claude-User` or `ChatGPT-User`, so keep access control at your site and enroll public pages only (see [`core/README.md`](../core/README.md#user-agents)). The same goes for every other header that names an agent (see [Agent identity and evidence](#agent-identity-and-evidence)).

## Markdown (`markdown: true`)

Off by default on every adapter. When it is on, a request that already qualifies for compact HTML gets Markdown instead if its `Accept` header prefers `text/markdown`. [`core/negotiation.mjs`](../core/negotiation.mjs) makes that decision for every adapter. A missing, malformed, or wildcard-only `Accept`, or a tie with `text/html`, means HTML.

| Adapter | How to turn it on | Notes |
| --- | --- | --- |
| `cloudflare` | `MARQUE_MARKDOWN = "true"` and `MARQUE_SITE_ORIGIN = "https://example.com"`, or `markdown: true` and `siteOrigin` in code | Converted per request. With no site origin, or an invalid `MARQUE_SITE_ORIGIN`, the Worker serves compact HTML. `createHandleRequest` throws a `TypeError` instead, and so does an invalid `siteOrigin` option anywhere |
| `aws` | `Markdown=true` and `PublicSiteOrigin=https://example.com` stack parameters (`MARQUE_MARKDOWN` and `MARQUE_SITE_ORIGIN` on the Lambda), or `markdown: true` and `siteOrigin` in code | Converted per request. The stack and the Lambda configuration are rejected if Markdown is on without a site origin. The CloudFront Function does not change, because `Managed-AllViewerExceptHostHeader` already forwards `Accept` to the Lambda |
| `static`, Node | Build with `--markdown`, plus `--site-origin` for absolute links, then `markdown: true` on `createDirHandler`. `createHandleRequest` takes `markdown: true` and `siteOrigin` | The build writes `index.md` beside a compact `index.html` only where the Markdown is smaller, plus `index.md.json` when the page's robots rules or canonical URL need [headers](#markdown-markdown-true) |
| `static`, nginx and Caddy | Not available | `nginx.conf` and `Caddyfile` always serve compact HTML. Their maps and matchers cannot parse `Accept` correctly, so do not add a rule for it |
| `vercel`, static site | `--markdown` on `prebuilt.mjs` or `overlay.mjs`, plus `--site-origin` for absolute links | Converted at build time, and kept only where it is smaller than the compact HTML |
| `vercel`, Route Handler or custom middleware | `markdown: true` on `createHandler` or `createMiddleware`, plus `siteOrigin` for absolute links | Converted per request, and served only when it is smaller than both the original and the compact HTML, with [one exception for configured actions](#size-and-fallback). `createHandler` never caches Markdown, so each Markdown answer loads the page again |

The same rules hold wherever it is on.

- **Site origin.** Links and the `Source:` line use only the public origin you configure (`https://example.com`, with no path or query). They never use a private backend origin, such as `SiteOriginDomain` on `aws`, or the request's `Host` header. `cloudflare` and `aws` require it, and `aws` accepts only `https`. On `static` and `vercel` it is optional: without it, relative links stay relative and there is no `Source:` line. In a custom handler, `core.optimize` uses the URL of the `Request` you pass, so build that from your public origin.
- **Headers.** Markdown is sent as `Content-Type: text/markdown; charset=utf-8` with `Cache-Control: private, no-store`. `Vary` includes both `User-Agent` and `Accept` on every rewritten response, HTML as well as Markdown.
- **Fallback.** A page that cannot be converted safely, or whose Markdown is not smaller than both the original and the compact HTML, is served as compact HTML. If that is not possible either, the reader gets the original. The one exception is a page whose compact HTML cannot carry a [configured action](#size-and-fallback).
- **Indexing.** Turning Markdown on does not change what search engines may index, and crawlers still get the original. Markdown has no `<head>`, so its response headers say what the page's `<head>` did. `core.optimize` (for `cloudflare`, `aws`, and custom handlers), `vercel`, and `static` on Node all do this. Restrictive `<meta name="robots">` directives, such as `noindex`, `noai`, `noimageai`, `max-snippet:*`, and `unavailable_after:*`, go in `X-Robots-Tag`. The page's canonical URL goes in `Link: <...>; rel="canonical"`, unless the page names several different ones. `core.optimize` and `vercel` add these to any `X-Robots-Tag` and `Link` your site already sends. `static` always sends `X-Robots-Tag: noindex` on both formats and adds the page's directives to it on Markdown.
- **Compact-page cache.** `marque/cache` holds HTML only. Created with `markdown: true`, it is bypassed by requests that prefer Markdown, and the pages it replays have `Accept` in `Vary`, including pages stored before you turned the option on. See [the cache guide](../cache/README.md#with-markdown).

### Markdown by `Accept` (`markdownByAccept: true`)

Off by default on every adapter. With `markdown: true` alone, only the three named readers can get Markdown. `markdownByAccept: true` extends it to any other client, known fetchers and unknown clients alike, whose `Accept` strictly prefers `text/markdown`.

| Client | Prefers Markdown | Gets |
| --- | --- | --- |
| A named reader | Yes | Markdown, else compact HTML, else the original |
| A named reader | No | Compact HTML, else the original |
| Any other client not listed below | Yes | Markdown, else the original, **never compact HTML** |
| Any other client | No | The original |
| Browser page loads, interactive agents (`Claude-Agent`, `Google-Agent`, `ChatGPT-Agent`), [listed crawlers](#listed-crawlers) | Either | The original |

[`core/policy.mjs`](../core/policy.mjs) decides who is who.

**A browser-like `User-Agent` alone is not refused.** Some real agents send one with `Accept: text/markdown`, and they can get Markdown. Browsers are protected because they send navigation headers and do not prefer Markdown.

#### Listed crawlers

Crawlers are excluded by name, from `AGENT_FAMILIES` in [`core/agents.mjs`](../core/agents.mjs):

- **Search:** `OAI-SearchBot`, `Claude-SearchBot`, `PerplexityBot`, `Googlebot`, `Bingbot`, `DuckDuckBot`, `Applebot`, `ExaSearchBot`, `ShapBot`
- **Training:** `GPTBot`, `ClaudeBot`, `CCBot`, `Bytespider`, `Meta-ExternalAgent`

**A crawler that is not on this list is an unknown client.** If it sends an `Accept` that prefers `text/markdown` and no navigation headers, it can get Markdown.

#### Navigation and conflicting evidence

Core serves the original page when a request has either of these signs. This covers the three named readers too, with every option off.

- **Navigation headers.** Any `Sec-Fetch-User`, `Upgrade-Insecure-Requests`, `Sec-Purpose`, or `Purpose`, or a Fetch Metadata value that a programmatic `fetch()` would not send, malformed values included. Examples are `Sec-Fetch-Mode: navigate` or `nested-navigate`, `Sec-Fetch-Dest: document`, `iframe`, `frame`, `fencedframe`, `embed`, or `object`, and `Sec-Fetch-Site: none`.
- **Malformed or conflicting agent evidence.** Examples are a reader name beside a crawler or browser agent name, a malformed `Signature-Agent`, or trusted evidence that contradicts the claim. Signature headers count as a conflict on a named reader. On any other client they do unless `Signature-Agent` names a known fetcher.

One combination stays eligible, as in `0.3.0`: a `User-Agent` with two reader names. nginx and Caddy cannot run core, so [`nginx.conf`](../adapters/static/nginx.conf) and [`Caddyfile`](../adapters/static/Caddyfile) repeat these checks in their own rules. If you copied an earlier version, copy it again.

The response is `text/markdown; charset=utf-8` with `Cache-Control: private, no-store`, and `Vary` includes `User-Agent` and `Accept`. All the usual request rules still apply, such as exact paths, no query string, and no cookies.

| Adapter | How to turn it on | What it needs |
| --- | --- | --- |
| `cloudflare` | `MARQUE_MARKDOWN_BY_ACCEPT = "true"`, or `markdownByAccept: true` in code | `MARQUE_MARKDOWN` and a valid `MARQUE_SITE_ORIGIN`. Without them it does nothing and raises no error |
| `aws` | Build with `--markdown-by-accept`. The template pins `MarkdownByAccept` (`MARQUE_MARKDOWN_BY_ACCEPT`), so a deploy cannot override it | `Markdown=true` and `PublicSiteOrigin`. Without them no page changes and there is no error, but matching requests still go through the Lambda |
| `static`, Node | `markdownByAccept: true` on `createDirHandler` or `createHandleRequest`, or in the options of `selectVariant` | A build with `--markdown`, and `markdown: true`. Without `markdown: true` it does nothing |
| `static`, nginx and Caddy | Not available | |
| `vercel` | `--markdown-by-accept` on `prebuilt.mjs` or `overlay.mjs`, or `markdownByAccept: true` on the Route Handler or custom middleware. With `marqueRewrites` and `marqueHeaders`, pass it there too, or these requests never reach the handler | `markdown: true`. Without it the option is off, with no error. A value that is not a boolean throws a `TypeError` |

## Configured actions (`actions`)

Off by default on every adapter. You list read-only `GET` endpoints on your own site, and Marque describes them on the enrolled pages you name, in compact HTML and in Markdown. Marque never calls an endpoint, so keeping it read-only is up to you. Requests that are not eligible still get the original page byte for byte.

`undefined` and `[]` change nothing. `null` and any other invalid configuration throw a `TypeError`.

Marque places configured lookups near the start of the reader response where possible. Compact HTML includes a GET form and a sentence outside the form that describes the request. This lets a client discard forms and still use the lookup. Markdown puts the query template near the title.

Check [how early each action is complete](../cli/README.md#how-early-an-action-is-complete) in both formats. A long document head or a large form can push it past a reader's limit. Rebuild precomputed pages and AWS preloads when upgrading. Change the version of any shared cache that holds these pages so readers receive the new instructions. The [buyer handoff guide](ACTION_HANDOFF.md) covers what your site does after the lookup.

### The actions file

The configuration is a JSON array of plain objects, and an unknown key is an error. The `actions` option takes the same array.

| Key | Rule |
| --- | --- |
| `path` | One exact enrolled path |
| `title`, `description` | Text for the reader. `description` is optional |
| `endpoint` | A path on the same site, such as `/api/availability`. It cannot be an enrolled path or one Marque reserves, such as `/_marque/` on `static` or `/api/marque/` on `vercel` |
| `fields` | 1 to 20 fields of type `select`, `number`, or `checkbox`. Free-text, hidden, password, and file fields are rejected, and so are sensitive field names |
| `submit` | Optional button label, `Submit` by default |

A configuration holds at most 64 actions, and a path at most 8. A `select` has 1 to 50 options, and an action at most 100 in total.

Every adapter validates with core's `prepareActions(config, { paths })`. `previewActions(actions, path, { url })` returns the rendered HTML and Markdown and does not throw. To see the result on a real page, run [`marque check`](../cli/README.md) with `--actions actions.json`, and add `--markdown` or `--expect-action` as needed.

### Turning it on, by host

**A public origin is required, even with Markdown off.** Set `siteOrigin`, or `url` in `core.optimize()`. Marque never takes it from a private backend origin, the request's `Host` header, or an `.invalid` placeholder. It must be `https`, except that a loopback `http://` origin is allowed for local testing.

| Adapter | How to turn it on | Limits | Rollback |
| --- | --- | --- | --- |
| `cloudflare` | `MARQUE_ACTIONS` (JSON) and `MARQUE_SITE_ORIGIN`, or `actions` and `siteOrigin` in code | Rendered per request | Set `MARQUE_ACTIONS = "[]"` and deploy. See [Cloudflare settings](#cloudflare-settings) |
| `vercel`, Route Handler or custom middleware | `actions` and `siteOrigin` in code | Rendered per request. Paths with an action skip the compact-page cache | Remove `actions` and redeploy |
| `vercel`, static site | `--actions <file>` and `--site-origin` on `prebuilt.mjs` or `overlay.mjs`, or `actions` and `siteOrigin` in code. See [the guide](../adapters/vercel/PREBUILT-ACTIONS.md) | Rendered at build time | Rebuild without `--actions` and redeploy. `overlay.mjs --off` also works, but removes Marque from the build entirely |
| `static`, Node | `--actions <file>` and `--site-origin` on `build.mjs`, or `actions` and `siteOrigin` on `generateStaticDir` or `createHandleRequest` | Rendered at build time | Rebuild without `--actions`, which prunes stale variants |
| `static`, nginx and Caddy | The same build | Compact HTML only, as with [Markdown](#markdown-markdown-true) | The same rebuild |
| `aws` | Build with `--actions <file>`, then deploy with `SiteActions=true` and `PublicSiteOrigin=https://example.com`. In code, `actions` and `siteOrigin` on `createHandler` | Rendered per request | Deploy with `SiteActions=false`, with no rebuild, or rebuild without `--actions`. See [AWS settings](#aws-settings) |
| Custom handler | `optimize(request, response, paths, { actions, url })` | Rendered per request | Remove `actions` |

### Cloudflare settings

- **Size.** Cloudflare allows 5 KB per variable. Put a longer list in code, as [the guide](../adapters/cloudflare/README.md#large-lists) shows.
- **Rollback.** Set `MARQUE_ACTIONS = "[]"` and deploy. If your code sets `actions`, deleting the variable, or leaving it empty, brings that list back.
- **Origins that serve their own Markdown.** Some origins, such as Framer, answer `Accept: text/markdown` with their own Markdown. Marque only rewrites HTML, so that Markdown passes through without the action. Set `MARQUE_FETCH_HTML_FOR_ACTIONS = "true"`, or `fetchHtmlForActions: true` in code, and the Worker asks the origin for `Accept: text/html` instead. This is off by default. It applies only to an eligible request that names `text/markdown`, for a page with an action, and never to a conditional or signed request. Turn on `MARQUE_MARKDOWN` too, so that these readers get Marque's Markdown with the action, not compact HTML. [Read the tradeoffs](../adapters/cloudflare/README.md#origins-that-serve-their-own-markdown) first.
- **Action exposure counts.** `MARQUE_ACTION_IDS`, or `actionIds` in code, is the same map as [`ActionIds` on AWS](#aws-settings). It needs analytics in JSON logs, or a callback or sink in code. Analytics Engine bindings have fixed columns and never store these events. **The variable replaces the code's map.** Any value but an empty one does, so `"{}"` or invalid JSON counts nothing. Unset or empty keeps the code's map. [AWS differs](#aws-settings).

### AWS settings

- **Origins that serve their own Markdown.** As on Cloudflare, an origin's own Markdown passes through without the action. Set `FetchHtmlForActions=true` (`MARQUE_FETCH_HTML_FOR_ACTIONS = "true"` on the Lambda), or `fetchHtmlForActions: true` in code, and the Lambda asks the origin for `Accept: text/html` instead. This is off by default and does nothing unless `SiteActions=true`, or `actions` in code, is set. It applies only to an eligible request that names `text/markdown`, for a page with an action, and never to a conditional or signed request. Turn on `Markdown=true` too, so that these readers get Marque's Markdown with the action, not compact HTML. [Read the tradeoffs](../adapters/aws/README.md#origins-that-serve-their-own-markdown) first.
- **Action exposure counts.** The `ActionIds` stack parameter (`MARQUE_ACTION_IDS` on the Lambda) is a JSON map from exact configured endpoints to safe aliases you choose, such as `{"/api/availability":"check_stock"}`. The default, `{}`, counts nothing. It needs `AnalyticsJson=true` or `AnalyticsDurable=true`. The Lambda then emits a `marque.action.v1` `exposure` event only for a mapped action that Marque added to the page it returned. See [Action lifecycle analytics](#action-lifecycle-analytics-marqueactionv1). **The variable adds to code, unlike on [Cloudflare](#cloudflare-settings).** In a handler of your own that spreads in `configFromEnv()`, its aliases are merged with `analytics.actionIds` and win for the same endpoint. An empty, `{}` or invalid variable therefore leaves the aliases in code counting. To replace both, pass `actionIds` to `createHandler`: `{}` there counts nothing, whatever the variable says.

### Size and fallback

A rewritten page must be strictly smaller than the original, action included. What happens when the action does not fit depends on when the page is rendered.

| Case | Rendered per request: `cloudflare`, `aws`, `vercel` Route Handler and custom middleware, custom `optimize()` | Rendered at build time: `static`, `vercel` static sites |
| --- | --- | --- |
| Compact HTML cannot carry the action, for example `over_budget` or `unsafe_document_structure` | An HTML reader gets the ordinary compact HTML without it, or the original if that is not smaller either. A reader that prefers Markdown gets Markdown **with** the action if that is strictly smaller than the original, even when it is larger than that compact HTML | The build fails and leaves no compact page without the action. `static` reports the page and deletes its variants. The Vercel builds write nothing, so the previous output stays |
| Only the Markdown cannot carry it, or is not smaller than the compact HTML that has the action | A named reader gets the compact HTML with the action, never Markdown without it | The same. The page gets no Markdown, and the build says why. `static` also deletes an earlier `index.md` |
| The same, for a client that qualifies only through [`markdownByAccept`](#markdown-by-accept-markdownbyaccept-true) | Markdown with the action if that is smaller than the original, else Markdown without it if that is, else the original. Never compact HTML | Always the original |

**Markdown may be larger than compact HTML only in the first case, on a per-request host.** A named reader then gets the same Markdown as a `markdownByAccept` client. On a page with no configured action, or where both formats carry it or neither does, a reader's Markdown must still be smaller than the compact HTML.

**Per-request hosts leave an action out silently.** Response events and logs do not mention it, so request the page in both formats after you deploy and look for the endpoint. In a custom handler, `optimize()` also reports it to `onActions`, for example with `status: "skipped"` and `reason: "over_budget"`. `onActionDelivery({ endpoint, format })` is the reverse: it fires only for a configured action that is in the returned rewrite, so a skipped or deduplicated action gives no `exposure` event either.

### Converters, cache, and analytics

- **Custom converters.** A converter of your own must not drop or change a configured action. On these paths the `vercel` Route Handler and custom middleware ignore `htmlToMarkdown` and use core's converter. `static` keeps a custom converter's Markdown only if every action is in it unchanged. In a custom handler, use core's converter or check the output your site actually serves.
- **Compact-page cache.** Paths with a configured action bypass `marque/cache` on `vercel`, so a page cached without the action is never served in its place. Other paths are cached as usual.
- **Analytics.** `marque.response.v1` and `marque.agent_observation.v1` do not change, and neither describes an action. Counting actions is optional and uses a separate stream, [`marque.action.v1`](#action-lifecycle-analytics-marqueactionv1). Every adapter can emit `exposure` there, by alias, from `actionIds`. Marque does not see calls to your endpoint, so your site, which runs it, records `invocation`, `outcome`, and `conversion`.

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

At build time, `build.mjs` reads `dist/<path>/index.html` or `dist/<path>.html`, runs `optimizeHtml`, and atomically writes `dist/_marque/<path>/index.html` (or `dist/_marque/index.html` for `/`), plus `index.md` beside it with `--markdown` (and `index.md.json` for the page's own Markdown headers), resolving symlinks via `realpath` and pruning stale or failed variants.

At request time, `nginx.conf` and `Caddyfile` (modeled by `selectVariant`) rewrite only `GET` requests matching an exact enrolled path, empty query string, reader token, and none of the bypass headers (including conditional validator headers `If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since` and any request `Cache-Control`, because static server configs cannot parse directives). Both block direct `/_marque/...` access with `404` (case-insensitively), strip validators and inherited CDN cache headers, send `Cache-Control: private, no-store`, `Vary: User-Agent`, `X-Robots-Tag: noindex`, and `X-Content-Type-Options: nosniff`, and fall back to the original page if a variant file is missing or deleted mid-request. Neither reads `Accept`, so a reader that asks for Markdown gets compact HTML and any `index.md` files stay unused. Use `createDirHandler` with `markdown: true` to serve them.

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
  handler.mjs       createHandler({ paths, prefix, upstream?, loadPage?, analytics?, waitUntil?, cache?, markdown?, markdownByAccept?, metrics?, observeAgents?, trustVercelVerifiedBot?, siteOrigin? })
  cache.mjs         re-exports the portable cache (cache/index.mjs) that createHandler({ cache }) uses
  contracts.mjs     path check and header names shared by every entry point
  vercel.json       identical rules for non-Next deployments
  prebuilt.mjs      CLI that optimizes enrolled pages and builds .vercel/output (Build Output API v3)
  prebuilt-runtime.mjs   createPrebuiltMiddleware, the Edge runtime that serves those compact pages
  middleware.mjs    createMiddleware({ paths, loadPage, analytics?, responseHeaders?, markdown?, markdownByAccept?, metrics?, observeAgents?, trustVercelVerifiedBot?, siteOrigin? }) for custom Edge middleware
  verify-pilot.mjs  preview verifier for one enrolled path and one control path, with an offline rehearsal
  vercel.test.mjs, cache.test.mjs, prebuilt.test.mjs, verify-pilot.test.mjs   offline test suites
  CACHE.md, README.md
```

Self-hosted Vercel and Next.js installs copy `core/`, `cache/`, `analytics/`, and `adapters/vercel/` together and keep their relative layout. `handler.mjs` imports from all four, and `adapters/vercel/cache.mjs` re-exports from `../../cache/index.mjs`, so the build fails if a folder is missing.

Next.js App Router installs add `beforeFiles: marqueRewrites(paths)` in `next.config.mjs` and one `app/api/marque/[...path]/route.js` exporting `dynamic = "force-dynamic"` and all seven HTTP methods (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`) so non-`GET` reader requests pass through cleanly without `405`. Homepage `/` maps to `/api/marque/__root`. Non-Next projects copy `vercel.json` `rewrites` and place one function file per path (`api/marque/pricing.mjs`, `api/marque/guides/migration.mjs`, `api/marque/__root.mjs`) because standalone Vercel Functions omit catch-all `[...path]` routing. These setups use no Middleware, keeping browsers completely off Marque code.

Each rewrite matches `READER_UA_VALUE` using character classes (Next compiles `has` values as `new RegExp("^" + value + "$")` with zero flags, so inline `(?i)` throws a `SyntaxError` and returns `500` to every visitor) and carries exactly 16 `missing` headers (`maxItems: 16` in `@vercel/routing-utils`). `x-marque-bypass` plus the 15 highest-priority unsafe headers stay in routing, while the remaining 8 (`HANDLER_ONLY_HEADERS`) are enforced in `handler.mjs` and `core.shouldOptimize` without forwarding credentials. The handler self-fetches the same origin with `x-marque-bypass: 1` and `cache: "no-store"` (stripping credentials and Vercel/Next internal routing headers) or loads static HTML via `loadPage` for eligible requests only, then runs `core.optimize`.

Prebuilt static sites use `prebuilt.mjs`. It writes a Build Output API v3 folder in which each enrolled path has one exact, case-sensitive `middlewarePath` route ahead of `{ "handle": "filesystem" }`, with the same reader match and 14 `missing` headers. On Vercel, a deployed `middlewarePath` route with 16 `missing` entries failed validation with `invalid_routes` (`"should NOT have more than 16 items"`), and one with 14 was accepted, which leaves 2 entries of headroom under the 16-item cap. The loop guard and the primary credential, protection, and preview headers stay in routing. If Vercel passes a request carrying `next-router-segment-prefetch`, `next-action`, or one of `HANDLER_ONLY_HEADERS` through to the middleware, `core.shouldOptimize()` rejects it at runtime. Vercel may also reject the request or handle the header itself before any middleware runs. Requests with either of those two Next.js headers must match the unmodified baseline deployment (the original page or the platform's own rejection) and never return compact HTML. Browsers never match the route, and anything ineligible continues to the static file. This path is for static files only. `vercel.json` is not read, custom redirects, rewrites, and functions are not carried over, and the build refuses a custom `404.html`.

`prebuilt.mjs` runs `core.optimize()` at build time, verifies the exact compact UTF-8 bytes and sizes, and bundles the compact pages privately in the Edge function as `pages.js`. `prebuilt-runtime.mjs` (`createPrebuiltMiddleware`) checks each request's eligibility and serves those bytes. It makes no self-fetch and parses no HTML, and the bundle leaves out core's HTML optimizer. Rebuild and redeploy to refresh the compact pages. `createMiddleware({ loadPage })` in `middleware.mjs` is a separate on-demand API for custom Edge middleware that loads and optimizes original HTML per request.

### Vercel cache safety and boundaries

- Vercel evaluates `beforeFiles` rewrites ahead of the edge cache and keys cached entries by post-rewrite destination, separating `/pricing` from `/api/marque/pricing` even without `Vary: User-Agent`.
- The handler returns `Cache-Control: private, no-store` and removes `Vercel-CDN-Cache-Control`, `CDN-Cache-Control`, and Next/Vercel cache-status headers (`x-nextjs-cache`, `x-vercel-cache`), so shared caches never store the variant. The bypass self-fetch hits the normal `/pricing` entry so browsers and readers share one origin copy.
- `createHandler({ paths, cache: true })` is an optional private cache in each function instance's memory, off by default. It reuses compact pages while the upstream `Cache-Control` lifetime allows and revalidates an expired page with `If-None-Match` when it has an `ETag`. Public response headers stay `private, no-store` with `User-Agent` in `Vary`. Pages from `loadPage` are never cached there. Set `cache: false` or remove `cache` and redeploy to roll back. See [`adapters/vercel/CACHE.md`](../adapters/vercel/CACHE.md) and the [Vercel recipe](../adapters/vercel/README.md#optional-compact-page-cache-cache-true).
- `marque/cache` ([`cache/index.mjs`](../cache/index.mjs)) is the portable cache, for `createHandler` and custom handlers alike. It keeps pages in memory, or in a `CacheStore` you supply to share them across instances, with an optional local `frontCache` that confirms each copy with the shared store before using it (the store must implement `validate()`). `createHandler` uses this same cache: `cache` also takes its options, such as `{ store, frontCache: true }`, or an instance made by `createCompactHtmlCache()`. When a store fails, requests go to the origin. No other adapter wires it in. It is off by default everywhere, and compact responses always carry `Cache-Control: private, no-store` and `User-Agent` in `Vary`.
- `marque/cache/redis` ([`cache/redis.mjs`](../cache/redis.mjs)) is the store Marque ships for Redis 6.2+ and Valkey. Pass your own connected client to `createRedisCacheStore({ client })`. `marque/cache` never loads this module. Run it on a different server from any durable analytics queue, because a cache should evict and a queue must not. See [`cache/README.md`](../cache/README.md) for setup, purging, and memory limits.
- Never add a `headers()` rule setting `Cache-Control: public` on an enrolled path because `headers()` runs after rewrites across all methods and can turn `force-dynamic`, `Cookie`, or `POST` responses into `public`. Guard any pre-existing `headers()` rules on enrolled paths with `marqueHeaders` (17 routes per path toward Vercel's 2,048-route limit), and use `loadPage` for static prerendered `page.js` routes.
- On non-Next deploys, `{ "handle": "filesystem" }` runs before `vercel.json` `rewrites`, so static files win over rewrites. Use `prebuilt.mjs` for those pages. On Next 16.5.3, Next strips incoming `X-Nextjs-Data` before routing, so a public reader `GET` carrying it optimizes normally.
- The static-site middleware returns the compact page with `Cache-Control: private, no-store` and `Vary: User-Agent`, and the build refuses header rules that would set a cache header on an enrolled path. The original file stays untouched in `.vercel/output/static/` with its normal CDN caching. This is tested against an offline model of Vercel's router. Route validation, CDN caching, Deployment Protection, platform header rejections, the `/_marque_middleware` `404`, and Runtime Logs need a real preview deployment, where [`verify-pilot.mjs`](../adapters/vercel/verify-pilot.mjs) checks page hashes against the local build, cache isolation, and bypasses, and lists the analytics events to expect.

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

Conditional requests (`If-Match`, `If-None-Match`, `If-Modified-Since`, `If-Unmodified-Since`) bypass both layers, because a rewritten page has no validators of its own. The CloudFront Function (Layer 1) sends them straight to your site origin. If one still reaches the Lambda (Layer 2), it passes the request through unoptimized and returns your origin's answer, such as `304` or `412`.

### Optional durable analytics

`AnalyticsDurable=true` (off by default) adds a queue and a second Lambda to the stack. Choose one destination. The default `AnalyticsDestination=collector` requires `AnalyticsCollectorUrl` and `AnalyticsCollectorTokenSecretArn`. For [PostHog](../analytics/POSTHOG.md#from-aws-through-sqs), set `AnalyticsDestination=posthog` and supply the project's ingestion host, site ID and token secret ARN. Leave the collector settings empty.

- **Transport.** The reader Lambda sends each event straight to an SQS queue (`AnalyticsDurableTransport=sqs`, the default) or publishes it to an SNS topic that fans out to that queue and any subscription you add (`AnalyticsDurableTransport=sns`).
- **Consumer.** A separate SQS-triggered Lambda ([`adapters/aws/consumer.mjs`](../adapters/aws/consumer.mjs), packaged as `dist/marque-analytics-consumer.zip`) reads the destination's token from Secrets Manager and sends each event. Only failed records return to the queue for another try. SQS moves repeated failures to the dead-letter queue.
- **Effect on serving.** The reader Lambda waits up to `AnalyticsEnqueueTimeoutMs` (default `1000` ms) for SQS or SNS to confirm the event. If that fails or times out, it serves the page unchanged and the event may be lost.
- **Not verified live.** Offline tests run the SQS code with stand-in clients. Check IAM, SQS, SNS, and Secrets Manager permissions on a real AWS deployment.

### Agent routing

`npm run build -- --markdown-by-accept --observe-agents` lets the CloudFront Function send more requests to the Lambda. Both options are off by default and independent.

- **Fixed at build time.** The function and the Lambda must agree, so the template allows only the values it was built with. To change one, build and deploy again.
- **Still never sent to the Lambda, or counted:** requests with cookies or credentials, a query string, a conditional header, or any method but `GET`. CloudFront sends them straight to your site origin, so agent counts are a lower bound.
- **These requests go through the Lambda instead of straight to your origin.** An observed agent still gets the original page body, within these limits:
  - **Size.** A page over `MaxResponseBytes` (4 MiB by default, 4,500,000 bytes at most) returns `502`. So does a response over the 6 MB cap on a buffered Function URL envelope.
  - **Errors.** If your origin is slow or fails, the client gets the Lambda's own error response.
  - **Origin view.** Your origin sees `User-Agent: Marque-Origin-Fetch/1`, not the agent's, so its logs and bot rules no longer recognize the agent.
  - **Caching.** The response carries `Cache-Control: private, no-store`, and your origin's cache headers are removed.
  - **Cost.** Each request is a Lambda invocation. Crawlers can send many.

See the [AWS guide](../adapters/aws/README.md#opt-in-agent-routing) for the exact routing rules.

### AWS host limits

- Add Marque to an existing distribution (`ExistingDistributionId`, recommended) or deploy a standalone `*.cloudfront.net` test stack.
- Enrolled behaviors use `Managed-AllViewerExceptHostHeader`, so your site origin receives `Host: <SiteOriginDomain>` and the Lambda receives its Function URL domain. Sites requiring the viewer `Host` header on an enrolled path are unsupported.
- CloudFront defaults to 25 cache behaviors per distribution (one per enrolled path) and caps CloudFront Functions at 10,240 bytes (checked at build time).

## Response analytics (`marque.response.v1`)

Every adapter can record which version of an enrolled page a reader got. It is off by default and never changes a response. All adapters use the contract in [`analytics/schema.mjs`](../analytics/schema.mjs), so one [`marque report`](../cli/README.md#marque-report) reads them all. The result is `compact`, `original`, or `error`, and compact share is `compact / (compact + original)`.

Only `GET`s from the three reader tokens on enrolled paths are counted, unless you turn on [`observeAgents`](#agent-observation-observeagents-true). The page is your configured path or alias. Events never hold a URL, query string, IP address, header, raw user agent, or HTML.

| Adapter | Where the event is written | How to turn it on | Reader requests it does not see |
| --- | --- | --- | --- |
| `static`, Node | `createDirHandler` | `analytics` option | Anything a CDN in front answers from cache |
| `static`, nginx | nginx access log | [`nginx-analytics.conf`](../adapters/static/nginx-analytics.conf), read through `access-log.mjs` | Same as Node, plus locations with their own `access_log` unless the line is repeated |
| `static`, Caddy | Caddy access log | [`Caddyfile.analytics`](../adapters/static/Caddyfile.analytics), read through `access-log.mjs` | Same as Node |
| `vercel` | Route Handler | `analytics` option on `createHandler` | Requests that the rewrite's `missing` headers keep off the handler, and static files served first on non-Next deployments |
| `vercel`, static site | Edge middleware | `--analytics-json`, with or without one of `--analytics-http` and [`--analytics-posthog`](../adapters/vercel/README.md#direct-posthog-delivery---analytics-posthog--analyticsposthog), on `prebuilt.mjs` or `overlay.mjs`. HTTP and PostHog are mutually exclusive. PostHog uses `createPostHogSink` directly in `waitUntil`, with no collector, queue, or cron job | Requests that the route's `missing` headers keep off the middleware |
| `cloudflare` | Worker | `MARQUE_ANALYTICS` Analytics Engine binding, `MARQUE_ANALYTICS_JSON = "true"`, or the `analytics` option on `createWorker` | Requests with query parameters (Cloudflare exact routes without `*` do not invoke the Worker on them) |
| `aws` | Lambda | `AnalyticsJson=true` stack parameter for JSON lines in CloudWatch, `AnalyticsDurable=true` for a queue (SQS by default, SNS fan-out with `AnalyticsDurableTransport=sns`) drained by `adapters/aws/consumer.mjs`, or both | Every bypass (query string, credentials, framework headers) that the CloudFront function sends straight to your site |

**HTTP delivery.** `createHttpSink` in [`analytics/http.mjs`](../analytics/http.mjs) POSTs events to a collector you run, with a bearer token and an `Idempotency-Key` that the collector echoes. On Vercel, pass it to `createHandler` or `createMiddleware`, or build with `--analytics-http`, which reads `MARQUE_ANALYTICS_URL` and `MARQUE_ANALYTICS_TOKEN` at runtime. Delivery runs in `waitUntil` and is bounded best effort, so events can be lost. Vercel's live Runtime Logs are incomplete too, so use a durable copy for counts. See the [Vercel setup and rollback](../adapters/vercel/README.md#http-delivery-to-your-own-collector), the [analytics guide](../analytics/README.md#reliable-http-delivery), and the [example collector](../examples/analytics-collector/README.md).

**Durable delivery.** A queue between the site and the collector keeps confirmed events through a collector outage, within the queue's retention and size limits. Before the queue confirms an event, it can still be lost. Queues are off by default and independent of serving and cache storage. Only the `aws` adapter wires one in. [`analytics/QUEUE.md`](../analytics/QUEUE.md) covers retries, sizing, and dead letters.

- `marque/analytics/queue` ([`analytics/queue.mjs`](../analytics/queue.mjs)) wraps each `marque.response.v1` event in a `marque.queue.v1` envelope that keeps one `Idempotency-Key` across retries, so the collector can drop repeats.
- `marque/analytics/redis` ([`analytics/redis.mjs`](../analytics/redis.mjs)) stores envelopes in Redis or Valkey Streams through a client you supply. Keep this store separate from any cache store, because caches evict data.
- [`examples/analytics-queue/`](../examples/analytics-queue/README.md) runs that Redis or Valkey queue without custom code. `ingress.mjs` accepts events over HTTP from Edge hosts, such as Vercel with `--analytics-http`, and stores them in the stream. `worker.mjs` drains the stream to your collector.
- **Retry window.** `worker.mjs` makes 106 deliveries by default, which spreads retries of a temporary collector failure over roughly a day. `createQueueWorker` in `analytics/queue.mjs` defaults to 5 deliveries, which covers only a short blip. Neither is a time guarantee. After the last delivery, the event moves to the dead-letter stream. See [how to size it](../analytics/QUEUE.md#size-the-retry-horizon).
- `marque/analytics/aws` ([`analytics/aws.mjs`](../analytics/aws.mjs)) sends to SQS (default) or SNS (optional fan-out) and provides the SQS batch handler that `adapters/aws/consumer.mjs` uses. On the `aws` adapter, [`AnalyticsDurable=true`](../adapters/aws/README.md#durable-analytics-with-sqs-and-optional-sns) sets up the whole path.

**Live Redis and Valkey checks.** `npm test` stays offline and uses stand-in clients. Two opt-in suites start a real local server: `npm run test:cache:redis` for the cache store and `npm run test:analytics:redis` for the queue. Set `MARQUE_REDIS_BIN` to a `redis-server` or `valkey-server` binary, and `MARQUE_NODE_REDIS_MODULE` to an installed node-redis package. Both suites have passed on Redis 6, 7, and 8 and Valkey 7 and 9.

**Do not compare compact share between adapters.** `cloudflare` and `static` count bypassed requests as `original`, `vercel` sees only some of them, and `aws` sees almost none, so the same traffic gives a higher share on `aws`.

- **Bytes.** `vercel`, `cloudflare`, and `aws` report decoded bytes when they read the page. Prebuilt Vercel sites report the sizes measured at build time. `static` always reports `null`, because its variants are built ahead of time.
- **Normalizer.** nginx and Caddy lines are not strict events: nginx writes local time offsets, and Caddy adds `status`. `access-log.mjs` converts them and drops every line with an unknown field. The other adapters write strict events directly.
- **Page IDs.** A path with characters that are not safe in a page ID, such as `%` or non-ASCII letters, is still optimized but not counted.
- **Staging.** Set the environment to `test` wherever smoke tests run. `marque report` counts only `production` by default.

### Agent observation (`observeAgents: true`)

Off by default, and it does nothing unless analytics is on. It counts agents beyond the three readers and never changes the page's content. It does not depend on `markdownByAccept`: with that option alone, Markdown served to another client is not counted.

Each `GET` on an enrolled path that reaches Marque gives at most one event.

| Client | Event | PostHog event |
| --- | --- | --- |
| A named reader | `marque.response.v1`, now with an `agent` object (`marque.agent.v1`) and `format` | `marque_reader_response` |
| Another known agent, an unknown client that prefers Markdown, or a client whose agent signals conflict | `marque.agent_observation.v1`, with `agent` in place of `reader` | `marque_agent_observation`, personless and with its own `distinct_id` |
| An ordinary browser | None | None |

`agent` holds `family`, `kind`, `verification`, and `prefersMarkdown`, never a header. Reader totals, compact share, and the existing PostHog panels do not include observations, and `marque report` lists them separately.

- **Reasons on reader events.** `marque.response.v1` keeps the closed reason list of `0.3.0`. When core turns a named reader down for `navigation_request`, `interactive_agent`, `crawler_not_eligible`, `ambiguous_agent`, or `signed_browser_hint`, the event says `request_bypass`. `marque.agent_observation.v1` carries those five as they are, plus `markdown_not_preferred` and `markdown_unavailable`.
- **Conflicting agents are recorded, without a name.** A request that names no reader and has conflicting agent signals, such as two crawler names or a named agent contradicted by host or other trusted evidence, has `family: null` and `kind` and `verification` of `unknown`. Even without Markdown preference it emits one `original` observation with the reason `ambiguous_agent`. A genuinely unidentified client that does not prefer Markdown gives no event.
- **Every event has its own `format`,** `html`, `markdown`, or `null` for an error or an original of unknown type. `observeAgents` alone adds no `metrics` object. If [`metrics: true`](#serving-metrics-marquemetricsv1) is on too, `metrics.format` repeats the same value.

| Adapter | How to turn it on | Limits |
| --- | --- | --- |
| `cloudflare` | `MARQUE_OBSERVE_AGENTS = "true"`, or `observeAgents: true` in code | JSON lines, a callback, or the `MARQUE_AGENT_ANALYTICS` Analytics Engine binding, [a dataset of its own](../adapters/cloudflare/README.md#store-observed-agents-in-analytics-engine). **`MARQUE_ANALYTICS` stores `marque.response.v1` alone**, without `agent` or `format` |
| `aws` | Build with `--observe-agents`. The template pins `ObserveAgents` (`MARQUE_OBSERVE_AGENTS`) | Needs `AnalyticsJson=true` or `AnalyticsDurable=true`. See [Agent routing](#agent-routing) |
| `static`, Node | `observeAgents: true` beside `analytics` | Anything a CDN in front answers from cache is not seen |
| `static`, nginx and Caddy | Not available | `access-log.mjs` writes `marque.response.v1` only and drops lines that name any other agent |
| `vercel` | `--observe-agents` on `prebuilt.mjs` or `overlay.mjs`, or `observeAgents: true` on the Route Handler or custom middleware. With `marqueRewrites` and `marqueHeaders`, pass it there too | Prebuilt and overlay builds add routes for observation only when an analytics destination is on |

### Agent identity and evidence

`classifyAgent(request, options)` in [`core/agents.mjs`](../core/agents.mjs) names the agent. It is separate from delivery: what it returns never makes a client a reader.

- **`kind`** is `reader`, `fetcher`, `browser`, `search`, `training`, or `unknown`.
- **`verification`** is `verified`, `claimed`, or `unknown`. Headers alone, including `User-Agent`, `Signature`, `Signature-Agent`, and `X-Verified-Bot`, never give `verified`.
- **Conflicts identify nobody.** If two sources disagree, `family` is `null`, and `kind` and `verification` are `unknown`. Serving [falls back to the original](#navigation-and-conflicting-evidence).

No adapter verifies anyone by default. If your platform or edge does, pass a synchronous `getAgentEvidence(request)` in code. It returns one or more of:

- `{ host: { verified: true, family } }`, from a platform signal that names one exact agent
- `{ clientIp, ipRanges }`, with ranges the provider publishes. This only confirms a family the request already names
- `{ verifiedSignature }` or `{ verifySignature }`, from a real Web Bot Auth check

Never take the family from a header the client could have sent. If the function throws or returns a promise, there is no evidence, and only named readers are served.

| Adapter | Evidence |
| --- | --- |
| `cloudflare` | `getAgentEvidence` on `createWorker` or `createHandleRequest`. `request.cf` can say that a bot was verified but not which one, so the adapter ignores it. If your zone has a signal for one exact agent, such as an Enterprise Bot Management detection ID, [map it yourself](../adapters/cloudflare/README.md#verification-on-cloudflare) |
| `aws` | `getAgentEvidence` in a [custom handler](../adapters/aws/lambda-url-v2.contract.md#agent-evidence). The CloudFront signature proves only that CloudFront made the call |
| `static`, Node | `getAgentEvidence` on either handler or in the options of `selectVariant` |
| `static`, nginx and Caddy | Not available |
| `vercel` | `trustVercelVerifiedBot: true` on the Route Handler or custom middleware, or `--trust-vercel-verified-bot` on a build, takes Vercel's word for bots it verified. It works only with `observeAgents`, and only when Vercel marks the bot as verified and its name matches an agent Marque knows. Use it only where Vercel itself serves the site, because elsewhere a client could send those headers. For analytics-only custom evidence on a handler or middleware, pass `getAgentEvidence` inside `analytics` |

### Action lifecycle analytics (`marque.action.v1`)

Off by default, with its own opt-in. It counts [configured actions](#configured-actions-actions) in a separate event stream, and `marque.response.v1` and `marque.agent_observation.v1` do not change.

**Marque displays, and you execute.** Marque only shows the actions you approved. It can emit `exposure`, using a trusted map from each endpoint to an alias. Your site runs the endpoint, so only your code can record the other stages, with [`createActionPublisher`](../analytics/README.md#action-events) or `createActionEvent` from `marque/analytics` ([`analytics/schema.mjs`](../analytics/schema.mjs)).

| Stage | Who records it | What it counts |
| --- | --- | --- |
| `exposure` | Marque | A returned page that Marque added the action to |
| `invocation` | You | A call to the endpoint |
| `outcome` | You | How a call ended |
| `conversion` | You | A result you define, such as an order |

An event is one flat object with exactly these keys. `validateActionEvent` rejects anything else.

| Key | Rule |
| --- | --- |
| `schema` | `marque.action.v1` |
| `ts`, `environment`, `adapter`, `page` | As in `marque.response.v1`. `environment` is `production` or `test`, and `page` is your configured path or alias |
| `action` | An alias you choose, matching `/^[a-z][a-z0-9_-]{0,63}$/`. Never the endpoint |
| `stage` | `exposure`, `invocation`, `outcome`, or `conversion` |
| `reader` | One of the three reader families, or `null` |
| `format` | `html` or `markdown` for `exposure`, otherwise `null` |
| `outcome` | `success`, `unavailable`, `invalid`, or `error` for `outcome`, otherwise `null` |

- **Independent counts.** Each stage is its own total, never joined to a person or to another stage. A difference between two stages does not show what any visitor did, or that an exposure led to a conversion. `marque report` lists these counts separately from reader totals and compact share.
- **Privacy.** Events never hold raw headers, URLs, query parameters, raw endpoints, user IDs, lead data, or other personal data. Keep all of these out of aliases too.
- **Turning on `exposure`.** Each adapter takes a map from exact configured endpoints to aliases, such as `{"/api/availability":"check_stock"}`, and needs analytics on. Without the map, nothing changes.

  | Adapter | Setting | An invalid entry |
  | --- | --- | --- |
  | `cloudflare` | `MARQUE_ACTION_IDS`, or `actionIds` in code. Not stored by [Analytics Engine bindings](../adapters/cloudflare/README.md#count-the-actions-that-readers-see) | Ignored |
  | `vercel`, Route Handler or custom middleware | [`actionIds`](../adapters/vercel/README.md#count-the-actions-that-readers-see) in code | Ignored |
  | `vercel`, static site | [`--action-ids <file\|json>`](../adapters/vercel/PREBUILT-ACTIONS.md#count-the-pages-served-with-it), or `actionIds` in code | Stops the build |
  | `static`, Node | [`actionIds`](../adapters/static/README.md#count-the-actions-that-readers-see) on `createDirHandler` or `createHandleRequest` | Ignored |
  | `static`, nginx and Caddy | Not available. `access-log.mjs` emits no action events | |
  | `aws` | [`ActionIds`](#aws-settings) (`MARQUE_ACTION_IDS`), or `actionIds` in code | Ignored |

- **Custom handlers.** One can give `createActionPublisher` the same map as `actionIds`, and pass [`publisher.createDeliveryCallback({ page, reader, waitUntil })`](../analytics/README.md#record-exposures) to `core.optimize` as `onActionDelivery`. It looks up the alias for each delivered `endpoint` and emits the event, or nothing if there is no alias. A callback of your own must do the same.
- **Destinations.** One that stores only `marque.response.v1`, such as the `MARQUE_ANALYTICS` binding with its fixed columns or `access-log.mjs`, drops `marque.action.v1`. PostHog gets it as [`marque_action`](../analytics/POSTHOG.md#marque_action), personless and with a `distinct_id` per stage. See [where action events go](../analytics/README.md#where-action-events-go) for the rest.

### Serving metrics (`marque.metrics.v1`)

`metrics: true` adds a `metrics` object to each event. It is off by default and does nothing unless analytics is on. `null` means not measured. `format` is `html` or `markdown` on a compact response, and appears whenever Markdown is on, even without `metrics: true`. With [`observeAgents`](#agent-observation-observeagents-true), the event carries `format` itself, so Markdown alone adds no `metrics`.

| Adapter | How to turn it on | What `processingUs` covers | `region` | Compression fields |
| --- | --- | --- | --- | --- |
| `cloudflare` | `MARQUE_METRICS = "true"`, or `metrics: true` on `createWorker` | Nothing on a deployed Worker, so `null`. The clock freezes while code runs, and Marque's work after the origin's body arrives is all synchronous | `null`. A colo says where the request arrived, not where the Worker is set to run | `null` |
| `aws` | `Metrics=true` stack parameter (`MARQUE_METRICS`), or `metrics: true` in code | `optimize()`, after the origin's body has been read | The Lambda's own `AWS_REGION` | `null` |
| `static`, Node | `metrics: true` beside `analytics` | Finding and reading the variant, and building the response | `null` | `null` |
| `vercel`, static site | `--metrics` with `--analytics-json`, `--analytics-http`, or `--analytics-posthog` (HTTP and PostHog are mutually exclusive) | The middleware's own work | The function's own `VERCEL_REGION` | `br` or `gzip` sizes estimated at build time, not measured on the wire |
| `static`, nginx and Caddy | Not available | | | |
| `vercel`, Route Handler or custom middleware | `metrics: true` beside `analytics` on `createHandler` or `createMiddleware` | Marque's own work, without waiting for the upstream page, its body, `loadPage`, or the cache | The function's own `VERCEL_REGION` | `null` |

- **`processingUs`** is elapsed time from a monotonic clock, in microseconds. It is not CPU time. It leaves out the wait for the origin, the transfer of its body, and delivery to the reader: `cloudflare` and `aws` start the clock from `core.optimize`'s `onProcessingStart`, once the whole body has been read. On `cloudflare`, `aws`, and `static`, a clock that did not advance gives `null`, never `0`.
- **`region`** comes only from the runtime's own metadata, never from a request header.
- **Compression fields** are `compression`, `compressedBytesBefore`, and `compressedBytesAfter`. They are `null` everywhere except prebuilt Vercel sites because compression happens after Marque. Use [`marque measure`](../cli/MEASURE.md) for bytes on the wire.
- **`htmlBytesAfter`** counts the decoded UTF-8 bytes of what was served, which is Markdown when `format` is `markdown`.
- **Log formats without metrics.** `nginx-analytics.conf`, `Caddyfile.analytics`, and `access-log.mjs` stay on the ten-key `marque.response.v1` event, and `access-log.mjs` drops a line that has `metrics`. On Cloudflare, metrics reach JSON lines and callbacks but not the Analytics Engine columns.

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
