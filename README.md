<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/marque-logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/marque-logo.svg">
    <img alt="Marque" src="assets/marque-logo.svg" height="40">
  </picture>
</h1>

Marque strips browser weight from your public HTML pages when AI assistants (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) fetch them. Scripts, stylesheets, and HTML comments come out; copy, tables, links, metadata, and JSON-LD stay. Regular browsers and crawlers keep getting your original page at the same URL.

It runs on your own infrastructure (Cloudflare Workers, Vercel, AWS CloudFront + Lambda, nginx, Caddy, or Node.js) with zero runtime dependencies and no hosted service.

Out of the box, Marque serves compact HTML. You can also turn on:

- [Markdown](#markdown) for assistants that request `text/markdown`
- [Configured actions](#configured-actions) to expose public, read-only `GET` endpoints on specific pages
- [Compact-page caching](#compact-page-cache) in memory, Redis, or Valkey
- [Reporting](#reporting) to track how often assistants get compact vs. original responses

The `marque` CLI lets you [check pages](#check-a-page) before enrolling them, [measure live transfers](#measure-a-live-url), and [rehearse](#rehearse-a-buyer-task) or [A/B compare](#compare-two-versions) site changes offline.

## Try it offline

Run this with Node.js 22+ from a checkout or any project with Marque installed. It makes no network calls and prints what an assistant sees for a configured stock lookup:

```sh
node --input-type=module <<'JS'
import { previewActions } from "@komodoinsure/marque";

const stock = {
  path: "/desks", title: "Check stock", endpoint: "/stock",
  fields: [{
    name: "store", label: "Store", type: "select", required: true,
    options: [{ value: "north", label: "North" }, { value: "south", label: "South" }]
  }]
};
console.log(previewActions([stock], "/desks", { url: "https://shop.example/desks" }).markdown);
JS
```

That outputs `GET https://shop.example/stock?store={store}` along with the two store options. On a real site you own the endpoint; Marque just describes it in the page. If your client summarizes pages before passing them to a model, see [keeping lookups alongside a summary](core/README.md#keep-a-lookup-through-a-page-summary).

## Package and source guides

Install `@komodoinsure/marque` from npm (`npm install @komodoinsure/marque`), or [pack it locally from source](core/README.md#install-and-packaging). The npm package includes the core optimizer, cache, analytics, CLI, Vercel build overlay, and their guides: [core API](core/README.md), [cache](cache/README.md), [analytics](analytics/README.md), [CLI](cli/README.md), [rehearsals](cli/REHEARSE.md), [experiments](cli/EXPERIMENT.md), [live measurement](cli/MEASURE.md), and [Vercel overlay actions](adapters/vercel/PREBUILT-ACTIONS.md). With the package installed, use `./node_modules/.bin/marque` in place of `node cli/check.mjs`.

Full host adapters, examples, integration fixtures, and release scripts live in the source archive (`marque-source-<version>.tar.gz`). To check which version you have installed: `node -p 'require("@komodoinsure/marque/package.json").version'`.

## Check a page

Test any public page on your site before enrolling it:

```sh
node cli/check.mjs check https://example.com/pricing
```

`check` makes a single `GET`, runs the response through the optimizer, and reports status/cache headers, removed elements, byte savings, and any review warnings (or why the page was skipped). Pass `--preview` to print the output, `--preview-out page.html` to save it, or `--verbose` for headers, script names, and finding codes.

To scan a sitemap, URL list, or static build directory and print the paths that pass:

```sh
node cli/check.mjs audit --sitemap https://example.com/sitemap.xml
node cli/check.mjs audit --dir ./dist --public
```

`audit` caps at 50 pages by default (`--max-urls` raises it). See the [CLI guide](cli/README.md#marque-audit) for all flags.

## Install

Pick one host integration per page. Every adapter runs the same core optimizer.

| Host | How it runs |
| --- | --- |
| [<img src="assets/hosts/cloudflare.svg" alt="" width="24" height="24"> Cloudflare Workers](adapters/cloudflare/README.md) | Worker intercepts the exact routes you enroll. |
| [<img src="assets/hosts/vercel.svg" alt="" width="24" height="24"> Vercel](adapters/vercel/README.md)<br>[<img src="assets/hosts/nextjs.svg" alt="" width="24" height="24"> Next.js](adapters/vercel/README.md) | Rewrites route assistants to a handler. Static sites serve prebuilt compact pages via Vercel Routing Middleware, either from a fresh prebuilt output or as a [build-only overlay](adapters/vercel/README.md#augmenting-an-existing-vercel-build-overlaymjs--komodoinsuremarqueverceloverlay) on an existing Build Output API v3 folder. |
| [<img src="assets/hosts/aws.svg" alt="" width="24" height="24"> AWS CloudFront + Lambda](adapters/aws/README.md) | CloudFront routes assistant requests to a regional Lambda. |
| [<img src="assets/hosts/nginx.svg" alt="" width="24" height="24"> nginx](adapters/static/README.md)<br>[<img src="assets/hosts/caddy.svg" alt="" width="24" height="24"> Caddy](adapters/static/README.md)<br>[<img src="assets/hosts/nodejs.svg" alt="" width="24" height="24"> Node.js](adapters/static/README.md) | Server selects prebuilt compact files generated at deploy time. |
| [Custom Web handler](core/README.md) | Your handler calls `optimize()` directly. |

## Markdown

When `markdown: true` is set, assistants whose `Accept` header prefers `text/markdown` receive Markdown instead of compact HTML. If a page doesn't convert cleanly or ends up larger than compact HTML, Marque falls back to compact HTML. nginx and Caddy serve compact HTML only.

Some live assistants (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) send `Accept: text/html...` or `Accept: */*` instead of `Accept: text/markdown`. To serve Markdown to those three named readers even without `Accept: text/markdown` (unless their `Accept` explicitly refuses it with `text/markdown;q=0` or is malformed), also enable **`markdownForReaders: true`**: `MARQUE_MARKDOWN_FOR_READERS = "true"` on Cloudflare, `MarkdownForReaders=true` on AWS, `--markdown-for-readers` on Vercel static/overlay builds, or `markdownForReaders: true` in code on Vercel, Node.js, `marque/cache`, and custom Web handlers. It is off by default, requires `markdown: true`, and never applies to browsers, crawlers, or unnamed `markdownByAccept` clients.

| Host | Configuration |
| --- | --- |
| [Cloudflare Workers](adapters/cloudflare/README.md) | `MARQUE_MARKDOWN = "true"` and `MARQUE_SITE_ORIGIN = "https://example.com"` |
| [AWS](adapters/aws/README.md#opt-in-markdown) | Stack parameters `Markdown=true` and `PublicSiteOrigin=https://example.com` |
| [Node.js](adapters/static/README.md#opt-in-markdown) | Build with `--markdown` (plus `--site-origin` for absolute links), pass `markdown: true` to `createDirHandler` |
| [Vercel static sites](adapters/vercel/README.md) | `--markdown` on `prebuilt.mjs` or `overlay.mjs` (plus `--site-origin` for absolute links) |
| [Vercel Route Handler / middleware](adapters/vercel/README.md) | `markdown: true` (and `siteOrigin`) on `createHandler` or `createMiddleware` |
| [Custom Web handler](core/README.md) | `markdown: true` in `optimize()`; links resolve from the `Request` URL |

Set your real public origin in place of `https://example.com`. Marque uses it to resolve links and write the `Source:` header, and never trusts the request `Host` header or a private backend origin. Cloudflare and AWS require it; on Node.js and Vercel it's optional (omitting it leaves relative links relative and omits `Source:`). See [routing by host](integration/ADAPTER_ROUTES.md#markdown-markdown-true) for exact headers and fallbacks.

<a id="optional-configured-actions"></a>

## Configured actions

If your site exposes a public, read-only `GET` endpoint on the same origin, you can declare it in `actions.json` so Marque injects it into enrolled pages. Compact HTML gets a `<form>` plus plain-text instructions (for readers that strip forms), and Markdown gets a query template. Your server handles the endpoint; Marque only describes it.

The plain-text version embeds the full URL and allowed values so they survive page summarization:

> Check availability via GET /api/availability with required sku (Product) = desk or chair, required store = north or south. Full address, with one value for each field: https://example.com/api/availability?sku={desk|chair}&store={north|south}

On small pages, Marque [shortens the phrasing](core/README.md#the-full-address) while keeping the form, endpoint path, and every option.

Save an `actions.json` (or start from [`examples/configured-actions/actions.json`](examples/configured-actions/actions.json)):

```json
[
  {
    "path": "/products",
    "title": "Check availability",
    "endpoint": "/api/availability",
    "fields": [
      { "name": "sku", "label": "Product", "type": "select", "required": true,
        "options": [{ "value": "desk", "label": "Desk" }, { "value": "chair", "label": "Chair" }] },
      { "name": "store", "label": "Store", "type": "select", "required": true,
        "options": [{ "value": "north", "label": "North" }, { "value": "south", "label": "South" }] }
    ]
  }
]
```

Preview both formats against a local HTML file:

```sh
# Compact HTML
node cli/check.mjs check --file products.html --public --url https://example.com/products --actions actions.json --expect-action GET:/api/availability --preview
# Markdown
node cli/check.mjs check --file products.html --public --url https://example.com/products --actions actions.json --markdown --expect-action GET:/api/availability --preview
```

Marque places configured actions near the top of the page when the document structure allows, and `check` reports how many complete actions fit inside the first 4, 8, and 16 KiB (use `--verbose` for [exact byte offsets](cli/README.md#how-early-an-action-is-complete)).

| Host | Configuration |
| --- | --- |
| [Cloudflare Workers](adapters/cloudflare/README.md) | `MARQUE_ACTIONS` (JSON) and `MARQUE_SITE_ORIGIN` |
| [Vercel Route Handler / middleware](adapters/vercel/README.md) | `actions` and `siteOrigin` on `createHandler` or `createMiddleware` |
| [Vercel static sites](adapters/vercel/PREBUILT-ACTIONS.md) | `--actions actions.json` and `--site-origin` on `prebuilt.mjs` or `overlay.mjs` |
| [Node.js, nginx, and Caddy](adapters/static/README.md) | `--actions actions.json` and `--site-origin` on `build.mjs` (nginx and Caddy serve HTML only) |
| [AWS](adapters/aws/README.md) | `--actions actions.json` at build time, `SiteActions=true` and `PublicSiteOrigin` at deploy time |
| [Custom Web handler](core/README.md) | `actions` and `url` in `optimize()` |

Every host requires your public origin for configured actions, even with Markdown off. To roll back, drop the setting and redeploy (and rebuild if pages are prebuilt). See [field rules, limits, and fallbacks](integration/ADAPTER_ROUTES.md#configured-actions-actions), [AWS origins that serve their own Markdown](adapters/aws/README.md#origins-that-serve-their-own-markdown), and the [checkout handoff guide](integration/ACTION_HANDOFF.md) if a lookup leads to an order or booking.

### Counting actions

With [reporting](#reporting) enabled, you can map endpoint paths to short aliases (such as `{"/api/availability":"check_stock"}`) so Marque records an `exposure` event whenever it injects an action. Configure the map with `MARQUE_ACTION_IDS` / `actionIds` on Cloudflare, `ActionIds` on AWS, `--action-ids` / `actionIds` on Vercel, `actionIds` on Node.js, or `onActionDelivery` in a custom handler. (nginx, Caddy, and Cloudflare Analytics Engine don't support action events.)

Your own endpoint records `invocation`, `outcome`, and `conversion` using `createActionEvent` from `@komodoinsure/marque/analytics`. The four counts are independent totals with no user IDs, not a per-visitor funnel. See [action events](analytics/README.md#action-events).

## Other agents

By default Marque only acts on `ChatGPT-User`, `Claude-User`, and `Perplexity-User`. Two separate opt-in flags cover other clients:

- **`markdownByAccept: true`** (requires `markdown: true`) serves Markdown to any other client whose `Accept` header prefers `text/markdown`, unless excluded below. These clients get Markdown or the original page, never compact HTML.
- **`observeAgents: true`** (requires [reporting](#reporting)) logs other known agents, unknown Markdown-preferring clients, and requests with conflicting agent headers as separate `marque.agent_observation.v1` events without altering the served response.

| Host | Markdown by `Accept` | Count other agents |
| --- | --- | --- |
| [Cloudflare Workers](adapters/cloudflare/README.md#agents-beyond-the-named-readers) | `MARQUE_MARKDOWN_BY_ACCEPT = "true"` | `MARQUE_OBSERVE_AGENTS = "true"` (JSON lines, callback, or [separate Analytics Engine dataset](adapters/cloudflare/README.md#store-observed-agents-in-analytics-engine)) |
| [AWS](adapters/aws/README.md#opt-in-agent-routing) | `--markdown-by-accept` at build | `--observe-agents` at build ([read AWS limits first](adapters/aws/README.md#opt-in-agent-routing)) |
| [Vercel static sites](adapters/vercel/README.md) | `--markdown-by-accept` on `prebuilt.mjs` or `overlay.mjs` | `--observe-agents` on either |
| [Vercel Route Handler / middleware](adapters/vercel/README.md) | `markdownByAccept: true` (and in `marqueRewrites`) | `observeAgents: true` (and in `marqueRewrites`) |
| [Node.js](adapters/static/README.md#clients-without-a-known-name) | `markdownByAccept: true` | [`observeAgents: true`](adapters/static/README.md#observe-more-agents) |
| nginx and Caddy | Not available | Not available |

Three classes of requests always get the original page, regardless of flags: browser navigations (detected via `Sec-Fetch-*` / `Upgrade-Insecure-Requests`, not `User-Agent` alone), interactive browser agents (`Claude-Agent`, `Google-Agent`, `ChatGPT-Agent`) plus [listed search and training crawlers](integration/ADAPTER_ROUTES.md#listed-crawlers), and requests with contradictory headers (for example, `Claude-User` alongside navigation or crawler headers). Unlisted crawlers count as unknown clients and can receive Markdown under `markdownByAccept`.

Header names are unverified claims; Marque only marks an agent `verified` when your platform or code [supplies trusted evidence](integration/ADAPTER_ROUTES.md#agent-identity-and-evidence). On AWS, enabling either flag sends more traffic through Lambda (which affects invocation cost, origin `User-Agent`, and `MaxResponseBytes` limits), so check the [AWS guide](adapters/aws/README.md#opt-in-agent-routing) before turning them on.

## Compact-page cache

Without a cache, dynamic hosts re-optimize on every assistant request. Static and prebuilt Vercel sites already serve build-time files and don't need one.

| Cache | Setup |
| --- | --- |
| Per-instance memory | `createHandler({ cache: true })` on Vercel, or `createCompactHtmlCache()` from `@komodoinsure/marque/cache` in a custom handler |
| Shared Redis 6.2+ / Valkey | `createRedisCacheStore` from `@komodoinsure/marque/cache/redis` with your own client, passed as `{ store }` (add `frontCache: true` for validated local copies) |
| AWS Lambda memory | `ReaderCache=true` (optionally [preload pages with the build](adapters/aws/README.md#preload-pages)) |

If a shared store fails, Marque falls back to your origin. Vercel and custom caches store compact HTML only; pass `markdown: true` to `createCompactHtmlCache()` in custom handlers that serve Markdown so Markdown requests bypass it (Vercel handles this automatically; AWS keeps separate HTML and Markdown caches).

Compact responses always carry `Cache-Control: private, no-store` and `Vary: User-Agent` (plus `Accept` when Markdown is enabled), leaving browser caching untouched. See the [cache guide](cache/README.md) for purging, sizing, and custom stores.

## Reporting

Turn on reporting to emit one `marque.response.v1` event per assistant request (`compact`, `original`, or `error`), summarized by `marque report`. Events omit raw `User-Agent`, URL, query string, headers, cookies, and IP address.

| Destination | When to use | Setup |
| --- | --- | --- |
| Logs / host analytics | Simplest option | JSON lines (`jsonLog: true`, `AnalyticsJson=true` on AWS), callback, Cloudflare Analytics Engine, or nginx/Caddy logs via `access-log.mjs` |
| Direct HTTPS collector | Losing events during an outage is acceptable | `@komodoinsure/marque/analytics/http` with the [example collector](examples/analytics-collector/README.md) |
| Redis / Valkey queue | Events must survive collector outages | [Queue ingress and worker](examples/analytics-queue/README.md) (run on a dedicated non-evicting server; see [queue guide](analytics/QUEUE.md)) |
| AWS SQS / SNS | Durable delivery on AWS | [`AnalyticsDurable=true`](adapters/aws/README.md#durable-analytics-with-sqs-and-optional-sns) or `@komodoinsure/marque/analytics/aws`; delivers to your collector or [PostHog](analytics/POSTHOG.md#from-aws-through-sqs) |
| Postgres outbox | Existing Postgres or serverless stack | [`@komodoinsure/marque/analytics/postgres`](analytics/QUEUE.md#postgres-outbox-and-authenticated-ingress) + `@komodoinsure/marque/analytics/ingress` |
| PostHog | Existing PostHog project | [`@komodoinsure/marque/analytics/posthog`](analytics/POSTHOG.md) directly, behind a queue, or via `--analytics-posthog` on [Vercel static/overlay builds](adapters/vercel/README.md#direct-posthog-delivery---analytics-posthog--analyticsposthog) |

Observed agents (`marque.agent_observation.v1`) and counted actions (`marque.action.v1`) are kept separate from assistant totals. Setting `metrics: true` adds response format, processing time, and host-known region/compressed size (`null` when unavailable; not supported for nginx/Caddy logs). Run `npm run demo:analytics` to see sample output offline, or read the [analytics guide](analytics/README.md).

## Measure, rehearse, and compare

### Measure a live URL

Compare wire transfer size, decoded size, and latency between a browser and an assistant on a live page (no query string):

```sh
node cli/check.mjs measure https://example.com/pricing/ --rounds 3
```

Each round sends three unauthenticated `GET`s (browser, assistant HTML, and assistant Markdown) without following redirects. Keep in mind that `marque check` and event byte fields measure decoded UTF-8 bytes rather than compressed wire bytes, `measure` opens a fresh connection per request (so TTFB includes TLS and any cold start), and `processingUs` in events times only Marque's own step (not origin fetch, and `null` on Cloudflare Workers or AWS cache hits). See the [measure guide](cli/MEASURE.md).

### Rehearse a buyer task

`marque rehearse` checks whether an assistant completes a multi-step task (such as checking stock and stating a pickup deadline without placing a reservation) against a [local test site](cli/REHEARSE.md#try-the-offline-example) or [recorded sessions](cli/REHEARSE.md#replay-recorded-sessions), offline with no model provider required:

```sh
node cli/check.mjs rehearse --task integration/fixtures/handoff-task.json \
  --replay integration/fixtures/handoff-sessions.json
```

This three-session replay prints **1/3 complete** and exits 1: all three readers checked stock, but one lost the lookup address and deadline during conversion and another omitted the deadline from its answer. Rehearsals can also enforce site-side invariants (duplicate orders, spend limits), [`showBy` checkpoints](cli/REHEARSE.md#locate-a-missing-step), and [final-answer checks](cli/REHEARSE.md#verify-the-final-answer-optional). Try the [lost receipt walkthrough](cli/REHEARSE.md#try-a-lost-receipt) from an installed package.

### Compare two versions

[`marque experiment`](cli/EXPERIMENT.md) runs paired tasks across two versions of a site (or matched session recordings) to see whether a change improves completion without breaking guardrails:

```sh
node cli/check.mjs experiment --demo
```

From a source checkout, you can also run the in-memory control/candidate fixture:

```sh
node cli/check.mjs experiment --plan integration/fixtures/experiment-plan.json \
  --control integration/fixtures/experiment-control.mjs \
  --candidate integration/fixtures/experiment-candidate.mjs \
  --runner integration/fixtures/experiment-runner.mjs
```

Success criteria, minimum net wins, and hard guardrails (such as blocking any candidate that places an unauthorized order) are declared in the plan before running.

## Limits

- Only anonymous `GET` requests qualify; `HEAD`, `POST`, cookies, `Authorization`, and query strings pass through untouched.
- Enrollment is by exact path, with no wildcards. Runtime adapters require `Cache-Control: public` or a positive `s-maxage`; static builds approve paths at build time.
- No JavaScript or general CSS layout executes. Facts must exist in the initial HTML, and text hidden by unconditional CSS rules can surface once styles are stripped (Marque prunes only unambiguous viewport-width `@media` `display: none` responsive copies at `1440px`, opt-out via `pruneResponsiveHidden: false` / `--no-prune-responsive-hidden`).
- `User-Agent` is trivially spoofed; never rely on it for access control.

`npm test` runs completely offline. Live Redis/Valkey tests are opt-in (see [CONTRIBUTING.md](CONTRIBUTING.md)); test clusters, CDN caching, and AWS IAM permissions against your own staging environment.

## Documentation

- **Core & routing:** [core API](core/README.md), [routing by host](integration/ADAPTER_ROUTES.md)
- **CLI:** [check & audit](cli/README.md), [measure](cli/MEASURE.md), [rehearse](cli/REHEARSE.md), [experiment](cli/EXPERIMENT.md)
- **Caching:** [cache & Redis store](cache/README.md), [Vercel caching](adapters/vercel/CACHE.md)
- **Analytics:** [events & reports](analytics/README.md), [durable queue](analytics/QUEUE.md), [queue ingress & worker](examples/analytics-queue/README.md), [PostHog](analytics/POSTHOG.md)
- **Project:** [contributing](CONTRIBUTING.md), [releasing](release/README.md)

## License

[AGPL-3.0-only](LICENSE). Third-party host icons are credited in [assets/hosts](assets/hosts/README.md).
