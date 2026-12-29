# Marque

Marque is a self-hosted tool that gives AI assistants a smaller HTML version of your public pages, or Markdown if you turn it on. Browsers and crawlers get the original at the same URL.

A buyer asks an assistant, "How much is Pro for a team of ten?" Your `/pricing` page has the answer, "$49 per month for up to ten seats," along with scripts and styles that only a browser needs. Marque removes those, so the assistant reads the same facts in a smaller page.

Did a change actually help buyers? [Compare two versions](#compare-two-versions)
on the same tasks and see which readers gained or lost a successful outcome.

You make three choices, and changing one leaves the others alone:

- **Host.** Marque runs where your site already runs, with no Marque account or separate server.
- **Compact-page cache.** Off by default. Turn it on if assistants often revisit the same dynamic pages.
- **Reporting.** Off by default. Turn it on to see which pages assistants read, and add a queue if events must survive an outage.

## Try a lookup offline

What would an assistant need to check stock? Run this with Node.js 22+ from
the source root or a project where you installed Marque. It makes no requests.

```sh
node --input-type=module <<'JS'
import { previewActions } from "marque";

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

The preview shows `GET https://shop.example/stock?store={store}` and the two
choices. Your site supplies the endpoint. To check the actual reader experience,
[keep the lookup alongside a summary](core/README.md#keep-a-lookup-through-a-page-summary)
or [replay a lost receipt](cli/REHEARSE.md#try-a-lost-receipt).

## Package and source guides

With the local npm package, run `./node_modules/.bin/marque` in place of
`node cli/check.mjs`. The [CLI](cli/README.md), [buyer rehearsals](cli/REHEARSE.md),
[experiments](cli/EXPERIMENT.md),
[core API](core/README.md), [cache](cache/README.md), [analytics](analytics/README.md)
and [Vercel overlay actions](adapters/vercel/PREBUILT-ACTIONS.md) guides are included.

For the full host adapters, examples, integration fixtures and release tools,
open this README in the matching `marque-source-<version>.tar.gz` after extracting it.
Links to those files work from the source tree. You can check the installed
version with `node -p 'require("marque/package.json").version'`.

## Check a page

With Node.js 22+, run this from the repository root. Replace the example URL with a public page on your own site. There's nothing to install.

```sh
node cli/check.mjs check https://example.com/pricing
```

It makes one read-only request and prints a report showing the HTTP status and cache headers, what Marque removed, how many bytes it saved, what needs review, or why it skipped the page. Add `--verbose` for recorded safe headers, script names, and finding codes. Use `--preview-out page.html` to save the compact HTML to a file or `--preview` to print it to stdout.

To check many pages at once and get the exact paths that passed, audit a sitemap, a list of URLs, or a local static build:

```sh
node cli/check.mjs audit --sitemap https://example.com/sitemap.xml
node cli/check.mjs audit --dir ./dist --public
```

It requests each page once, up to 50 pages unless you raise `--max-urls`. The [CLI guide](cli/README.md#marque-audit) has the details.

## Install

Choose one integration for each page. They all use the same optimizer.

| Host | How it works |
| --- | --- |
| [<img src="assets/hosts/cloudflare.svg" alt="" width="24" height="24"> Cloudflare Workers](adapters/cloudflare/README.md) | A Worker handles the exact routes you list. |
| [<img src="assets/hosts/vercel.svg" alt="" width="24" height="24"> Vercel](adapters/vercel/README.md)<br>[<img src="assets/hosts/nextjs.svg" alt="" width="24" height="24"> Next.js](adapters/vercel/README.md) | Rewrites send assistants to a route handler. Static sites use Vercel Routing Middleware to serve compact pages made at build time, from a prebuilt output or a [build-only overlay](adapters/vercel/README.md#augmenting-an-existing-vercel-build-overlaymjs--marqueverceloverlay) on your existing Build Output API v3 folder. |
| [<img src="assets/hosts/aws.svg" alt="" width="24" height="24"> AWS CloudFront + Lambda](adapters/aws/README.md) | CloudFront sends assistants to a regional Lambda. |
| [<img src="assets/hosts/nginx.svg" alt="" width="24" height="24"> nginx](adapters/static/README.md)<br>[<img src="assets/hosts/caddy.svg" alt="" width="24" height="24"> Caddy](adapters/static/README.md)<br>[<img src="assets/hosts/nodejs.svg" alt="" width="24" height="24"> Node.js](adapters/static/README.md) | Your server picks from static pages prebuilt at deploy time. |
| [Custom Web handler](core/README.md) | Your code calls `optimize()`. |

## Optional Markdown

Markdown is off by default. With `markdown: true`, an assistant whose `Accept` header prefers `text/markdown` gets the page as `text/markdown; charset=utf-8`. An assistant that doesn't ask for Markdown still gets compact HTML, and so does any page that can't be converted cleanly or wouldn't get smaller. Browsers and crawlers still get the original.

Some live assistants (`ChatGPT-User`, `Claude-User`, `Perplexity-User`) send `Accept: text/html...` or `Accept: */*` instead of `Accept: text/markdown`. To serve Markdown to those three named readers even without `Accept: text/markdown` (unless their `Accept` explicitly refuses it with `text/markdown;q=0` or is malformed), also enable **`markdownForReaders: true`**: `MARQUE_MARKDOWN_FOR_READERS = "true"` on Cloudflare, `MarkdownForReaders=true` on AWS, `--markdown-for-readers` on Vercel static/overlay builds, or `markdownForReaders: true` in code on Vercel, Node.js, `marque/cache`, and custom Web handlers. It is off by default, requires `markdown: true`, and never applies to browsers, crawlers, or unnamed `markdownByAccept` clients.

| Host | How to turn it on |
| --- | --- |
| [Cloudflare Workers](adapters/cloudflare/README.md) | `MARQUE_MARKDOWN = "true"` and `MARQUE_SITE_ORIGIN = "https://example.com"` |
| [AWS](adapters/aws/README.md#opt-in-markdown) | Stack parameters `Markdown=true` and `PublicSiteOrigin=https://example.com` |
| [Node.js](adapters/static/README.md#opt-in-markdown) | Build with `--markdown`, then pass `markdown: true` to `createDirHandler`. Add `--site-origin https://example.com` to the build for absolute links |
| [Vercel static sites](adapters/vercel/README.md) | `--markdown` on `prebuilt.mjs` or `overlay.mjs`, plus `--site-origin https://example.com` for absolute links |
| [Vercel Route Handler or custom middleware](adapters/vercel/README.md) | `markdown: true` on `createHandler` or `createMiddleware`, plus `siteOrigin` for absolute links |
| [Custom Web handler](core/README.md) | `markdown: true` in the `optimize()` options. Links use the URL of the `Request` you pass, so build it from your public origin |

Replace `https://example.com` with your site's public origin. Marque uses it for the links and the `Source:` line in Markdown, and the adapters never take either from your private backend's address or the request's `Host` header. Cloudflare and AWS need it to serve Markdown. On Node.js and Vercel it's optional: without it, relative links stay relative and there's no `Source:` line.

nginx and Caddy serve compact HTML only. [Routing by host](integration/ADAPTER_ROUTES.md#markdown-markdown-true) has the exact headers and fallbacks.

## Optional configured actions

If your site has a public, read-only `GET` endpoint on the same origin, you can show assistants how to use it. Marque adds a form to compact HTML and a query template to Markdown on the pages you choose. Your site runs the endpoint. Marque never creates or calls it.

Some assistants discard forms before reading a page. Marque also puts the instructions in the page text so those readers can still check stock, for example.

> Check availability via GET /api/availability with required sku (Product) = desk or chair, required store = north or south. Full address, with one value for each field: https://example.com/api/availability?sku={desk|chair}&store={north|south}

Some assistants see only a summary of the page. Repeating the choices in the address helps a summary keep them together. On a tight page Marque [shortens the instructions](core/README.md#the-full-address) while keeping the form, the path and all the choices. If you run the summarizing tool, use [`onActionText`](core/README.md#keep-a-lookup-through-a-page-summary) to keep the delivered lookups in their own field alongside the summary.

Save this as `actions.json`, or copy [`examples/configured-actions/actions.json`](examples/configured-actions/actions.json) from the source tree, and change it to match your endpoint:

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

Then check a saved copy of the page. This never calls the endpoint:

```sh
# Compact HTML
node cli/check.mjs check --file products.html --public --url https://example.com/products --actions actions.json --expect-action GET:/api/availability --preview
# Markdown
node cli/check.mjs check --file products.html --public --url https://example.com/products --actions actions.json --markdown --expect-action GET:/api/availability --preview
```

Some readers only see the start of a long page. Marque puts configured actions near the top when the page structure allows it. Both checks show how many complete actions fit in the first 4, 8 and 16 KiB. Add `--verbose` for [the byte where each action ends](cli/README.md#how-early-an-action-is-complete).

If you want clients outside the reader list to receive actions when they explicitly prefer Markdown, enable [Markdown by request](#optional-support-for-other-agents) as well. Both settings are opt-in.

If a lookup can lead to a booking or order, return a link to a page where the buyer reviews the total and confirms. [Check the handoff](integration/ACTION_HANDOFF.md) and explain how to check for a receipt if the reply is lost.

| Host | How to turn it on |
| --- | --- |
| [Cloudflare Workers](adapters/cloudflare/README.md) | The JSON in `MARQUE_ACTIONS`, plus `MARQUE_SITE_ORIGIN` |
| [Vercel Route Handler or custom middleware](adapters/vercel/README.md) | `actions` and `siteOrigin` on `createHandler` or `createMiddleware` |
| [Vercel static sites](adapters/vercel/PREBUILT-ACTIONS.md) | `--actions actions.json` and `--site-origin` on `prebuilt.mjs` or `overlay.mjs` |
| [Node.js, nginx, and Caddy](adapters/static/README.md) | `--actions actions.json` and `--site-origin` on `build.mjs`. nginx and Caddy serve the HTML only |
| [AWS](adapters/aws/README.md) | Build with `--actions actions.json`, then deploy with `SiteActions=true` and `PublicSiteOrigin` |
| [Custom Web handler](core/README.md) | `actions` and `url` in the `optimize()` options |

Every host needs your site's public origin for this, even with Markdown off. To roll back, remove the setting and redeploy, rebuilding if your pages are built ahead of time. On Cloudflare, set `MARQUE_ACTIONS = "[]"` if your code also sets `actions`. On AWS, `SiteActions=false` is enough. [Routing by host](integration/ADAPTER_ROUTES.md#configured-actions-actions) has the field rules, limits, and fallbacks.

On AWS with Markdown on, if your origin serves its own Markdown when asked for `text/markdown`, also set `FetchHtmlForActions=true`. Marque then asks it for HTML on pages with actions, so it can add the action and make the Markdown itself.

**Counting actions.** This is optional and off by default. Marque only shows the actions you approve, and can count each time it does (`exposure`) under a short alias you choose. With [reporting](#optional-reporting) on, give your host a map of endpoint paths to aliases, such as `{"/api/availability":"check_stock"}`: `MARQUE_ACTION_IDS` on Cloudflare, `ActionIds` on AWS, `--action-ids` for a static Vercel build, or `actionIds` in code on Vercel, Cloudflare, and a static Node server. nginx and Caddy can't count actions, and Cloudflare's Analytics Engine doesn't store these events. A custom Web handler can count from the `onActionDelivery` callback in `optimize()`. Your site runs the endpoint, so only your code can record `invocation`, `outcome`, and `conversion`, using `createActionEvent` from `marque/analytics`. The four counts are independent totals, never joined to people. Comparing them doesn't tell you what any one visitor did.

## Rehearse a buyer task

Can an assistant check stock, explain the deadline and stop before reserving anything?
[Run a test site](cli/REHEARSE.md#try-the-offline-example) or
[grade recorded sessions](cli/REHEARSE.md#replay-recorded-sessions) offline.
Try this three-session example from a source checkout.

```sh
node cli/check.mjs rehearse --task integration/fixtures/handoff-task.json \
  --replay integration/fixtures/handoff-sessions.json
```

Expect **1/3 complete** and exit 1. All three readers eventually checked stock.
One lost the address and the deadline during conversion. Another saw the
deadline and left it out of the answer. The report tells you which step to fix.

If your tool summarizes pages, [keep the lookup address and choices
alongside the summary](core/README.md#keep-a-lookup-through-a-page-summary).
Use [`"showBy": {"deadline": "first_delivery"}`](cli/REHEARSE.md#locate-a-missing-step)
to catch a deadline that only appears when the assistant reads the result again.

With the installed CLI, try [a lost receipt](cli/REHEARSE.md#try-a-lost-receipt).
Check the site's actual events, such as a duplicate order or spending over
the buyer's limit. Add [answer checks](cli/REHEARSE.md#verify-the-final-answer-optional)
with built-in rules or a local evaluator. No provider is required.

## Compare two versions

Suppose you move a pickup deadline higher on the page. Does it survive a
short summary? Can an assistant still check stock without reserving anything?
Use [`marque experiment`](cli/EXPERIMENT.md) to run the same buyer tasks
on two local sites or compare matched recordings from your own readers.

Try `marque experiment --demo` with the installed CLI or
`node cli/check.mjs experiment --demo` from a checkout. To run two test
sites and a reader in memory, use the source archive.

```sh
node cli/check.mjs experiment --plan integration/fixtures/experiment-plan.json \
  --control integration/fixtures/experiment-control.mjs \
  --candidate integration/fixtures/experiment-candidate.mjs \
  --runner integration/fixtures/experiment-runner.mjs
```

Define success and the minimum improvement before starting. Each pair must
use the same reader, task and scoring rules. The report shows gains, losses
and the checks that failed. A candidate that places an unauthorized order
is blocked even if it helps more buyers finish. Try a promising change on
fresh tasks before publishing it. Marque never switches live traffic.

## Optional support for other agents

By default Marque optimizes only for three reader names: `ChatGPT-User`, `Claude-User`, and `Perplexity-User`. When [reporting](#optional-reporting) is enabled, only those three are counted. Two more options cover other agents. Both are off by default, and neither turns on the other.

- **`markdownByAccept: true`** also gives Markdown to any other client that prefers `text/markdown`, unless it names a browser agent or crawler that Marque lists, or its headers look like a browser loading a page. It needs `markdown: true`. If the page can't be converted or wouldn't get smaller, the client gets the original, never compact HTML.
- **`observeAgents: true`** also counts other known agents (crawlers included), unknown clients that prefer Markdown, and requests with conflicting agent names or evidence (recorded as unknown even without a Markdown preference). It needs [reporting](#optional-reporting) and never changes the page's content.

| Host | Markdown by `Accept` | Count other agents |
| --- | --- | --- |
| [Cloudflare Workers](adapters/cloudflare/README.md#agents-beyond-the-named-readers) | `MARQUE_MARKDOWN_BY_ACCEPT = "true"` | `MARQUE_OBSERVE_AGENTS = "true"`, with JSON lines, a callback, or a [separate Analytics Engine dataset](adapters/cloudflare/README.md#store-observed-agents-in-analytics-engine) |
| [AWS](adapters/aws/README.md#opt-in-agent-routing) | Build with `--markdown-by-accept` | Build with `--observe-agents`. Read the [limits](#aws-limits) first |
| [Vercel static sites](adapters/vercel/README.md) | `--markdown-by-accept` on `prebuilt.mjs` or `overlay.mjs` | `--observe-agents` on either |
| [Vercel Route Handler or custom middleware](adapters/vercel/README.md) | `markdownByAccept: true`, also in `marqueRewrites` if you use it | `observeAgents: true`, also in `marqueRewrites` if you use it |
| [Node.js](adapters/static/README.md#clients-without-a-known-name) | `markdownByAccept: true` | [`observeAgents: true`](adapters/static/README.md#observe-more-agents) |
| nginx and Caddy | Not available | Not available |

These always get the original page:

- **Browser page loads.** Marque recognizes them by navigation headers, such as `Sec-Fetch-Mode: navigate` or `Upgrade-Insecure-Requests`, and by their not asking for Markdown. A browser-like `User-Agent` alone doesn't rule a client out, because some real agents send one.
- **Listed agents and crawlers.** These are agents that drive a browser (`Claude-Agent`, `Google-Agent`, `ChatGPT-Agent`) and the [search and training crawlers Marque lists](integration/ADAPTER_ROUTES.md#listed-crawlers). A crawler that isn't listed counts as an unknown client, so `markdownByAccept` gives it Markdown if it asks without navigation headers.
- **Requests that contradict themselves.** An example is `Claude-User` with navigation headers, signature headers, or a crawler's name. This covers the three assistants too, even with both options off.

An agent's name is a claim, because anyone can send any header. Marque calls an agent `verified` only on evidence from your platform or your own code. [Routing by host](integration/ADAPTER_ROUTES.md#agent-identity-and-evidence) explains how to supply it.

### AWS limits

On AWS, both options send extra requests through the Lambda instead of straight to your origin:

- **Size and errors.** A page over `MaxResponseBytes` (4 MiB by default, within the 6 MB Function URL response limit) returns `502`. If your origin is slow or fails, the client gets the Lambda's error response.
- **Headers.** Your origin sees `User-Agent: Marque-Origin-Fetch/1`, not the agent's. The response has `Cache-Control: private, no-store` in place of your cache headers.
- **Cost.** Each request is a Lambda invocation, and crawlers can send many.
- **Undercounting.** Signed-in, query-string, conditional, and non-`GET` requests go straight to your origin and are never counted, so treat agent counts as a lower bound.

## Optional compact-page cache

Caching is off by default. Choose what fits your traffic:

- **No cache:** Marque optimizes the page again on each assistant visit. Static and prebuilt Vercel sites already serve files made at build time, so they don't need one.
- **Memory in each instance:** useful when assistants return to the same dynamic pages. On Vercel, set `createHandler({ cache: true })`. In a custom handler, use `createCompactHtmlCache()` from `marque/cache`. It's the same cache.
- **Shared across instances:** use `createRedisCacheStore` from `marque/cache/redis` with your own Redis 6.2+ or Valkey client, or write a store for another database. Pass it to `createHandler({ cache: { store } })` on Vercel or `createCompactHtmlCache({ store })` elsewhere. Add `frontCache: true` to keep local copies that are checked against the shared store before each use. If the store fails, Marque goes back to your origin.

On Vercel and in a custom handler, the cache holds compact HTML. On Vercel, `createHandler` skips it automatically for Markdown requests. In a custom handler that serves Markdown, pass `markdown: true` to `createCompactHtmlCache()` too so Markdown requests skip it and neither format is ever served in place of the other.

On AWS, deploy with `ReaderCache=true`. Each running Lambda instance then keeps compact HTML and Markdown in its own memory, in separate caches. You can also [bundle pages with the build](adapters/aws/README.md#preload-pages) for the first requests of a new instance. Your site confirms each one with a `304` before it's used. `ReaderCache=false` turns all of it off without a rebuild.

The [cache guide](cache/README.md) covers setup, purging, and memory limits.

Compact responses always send `Cache-Control: private, no-store` and include `User-Agent` in `Vary`. With Markdown on, `Vary` includes `Accept` too. Browser caching doesn't change.

## Optional reporting

Reporting is off by default. Turn it on to count compact, original, and error responses by page and assistant. Every host uses the same `marque.response.v1` events and `marque report` command. With `observeAgents`, other agents get separate `marque.agent_observation.v1` events, so your assistant totals don't change. If you [count actions](#optional-configured-actions), those are separate `marque.action.v1` events with their own section in `marque report`. They identify an action only by its alias and stage, never by its endpoint, parameters, or user. Events omit the raw `User-Agent`, URL, query, headers, cookies, and IP.

| Send events to | Choose it when | How |
| --- | --- | --- |
| Logs or your host's analytics | You want the simplest setup | JSON lines (`jsonLog: true`, or `AnalyticsJson=true` on AWS), a custom callback, Cloudflare Workers Analytics Engine, or nginx and Caddy logs converted with `access-log.mjs` |
| Your HTTPS collector | You can accept losing some events in an outage | `marque/analytics/http` with the [example collector](examples/analytics-collector/README.md). Retries are limited, and nothing is queued locally. |
| Your Redis or Valkey | Events must survive a collector outage | Run the [ingress and worker](examples/analytics-queue/README.md) from `examples/analytics-queue/`. A Node server can add events to the queue directly. Edge hosts, such as Vercel with `--analytics-http`, send them to `ingress.mjs`. By default `worker.mjs` retries a temporary collector failure for roughly a day, while `createQueueWorker` in your own code stops after 5 deliveries. The [queue guide](analytics/QUEUE.md) covers sizing and dead letters. |
| AWS queue | You run on AWS and want the same durability | [`AnalyticsDurable=true`](adapters/aws/README.md#durable-analytics-with-sqs-and-optional-sns) on the AWS adapter, or `marque/analytics/aws` in your own code. Uses SQS by default, with optional SNS fan-out. The stack's consumer Lambda delivers events to your HTTPS collector or [straight to PostHog](analytics/POSTHOG.md#from-aws-through-sqs). |
| Your Postgres | You already run Postgres, or your site is serverless | [`marque/analytics/postgres`](analytics/QUEUE.md#postgres-outbox-and-authenticated-ingress) stores events until a cron job forwards them. `marque/analytics/ingress` is the authenticated endpoint that Edge hosts send to. |
| PostHog | You already have a PostHog project | [`marque/analytics/posthog`](analytics/POSTHOG.md), straight from your server or behind a queue. Vercel static and overlay builds can also [send directly](adapters/vercel/README.md#direct-posthog-delivery---analytics-posthog--analyticsposthog) with `--analytics-posthog` or `analyticsPostHog`, with no database or cron job. |

A queue protects an event once the queue has confirmed it. Until then, an event can still be lost. Give a Redis or Valkey queue its own server that never evicts, separate from any cache.

**Serving metrics.** `metrics: true`, also off by default, adds a `marque.metrics.v1` object to each event with the format served, Marque's processing time, and the region and compressed sizes where the host knows them. Anything it can't measure is `null`. nginx and Caddy logs don't have it.

`htmlBytesAfter` is the decoded UTF-8 size of what was actually served. That can be Markdown despite the field's name, so check `format` (on observed events) or `metrics.format` (`html` or `markdown`). `marque report` shows the formats separately and never calls Markdown HTML.

Try `npm run demo:analytics` offline, then see the [analytics guide](analytics/README.md). To see what a deployed page really transfers, [measure it](cli/MEASURE.md).

## Measure a live URL

Once a page is live, compare what a browser and an assistant download:

```sh
marque measure <http(s)-url> [--rounds <1..5>] [--json]

# from a checkout
node cli/check.mjs measure https://example.com/pricing/
```

Replace the example URL with a public page on your own site, with no query string. Add `--rounds 3` for steadier timings.

Each round makes 3 separate `GET`s: one as a browser, then 2 synthetic reader probes, one with `Accept: text/html` and one with `Accept: text/markdown`. They're read-only, send no cookies or authorization, and don't follow redirects. The probes use an assistant's `User-Agent`, so your own reporting counts them as visits.

The report shows the body bytes actually transferred, still compressed, along with decoded bytes and the latency your machine saw. Nothing is estimated. The [measure guide](cli/MEASURE.md) explains every result.

Keep these differences in mind when you compare numbers:

- **Decoded bytes aren't transfer bytes.** `marque check`, `htmlBytesBefore`, and `htmlBytesAfter` count decoded bytes. Compressed sizes worked out at build time are estimates. Real transfer size depends on your CDN's or origin's `br` or `gzip`, framing, and headers. A smaller page can even transfer more bytes if it loses compression. Only `marque measure` sees the compressed body on the wire.
- **TTFB covers the whole trip.** Every request in `marque measure` opens a new connection, so TTFB includes DNS, TCP, TLS, the network round trip, edge and origin work, and any cold start. The browser request goes first in each round and is the likeliest to pay for a cold start, so use several rounds.
- **`processingUs` covers only Marque's step.** It leaves out the wait for your origin, downloading its page, and delivery to the reader. On Cloudflare and AWS the clock starts once the whole page has arrived. It's elapsed time, not CPU time. Cloudflare Workers freeze the clock while code runs, so there it's `null`, meaning unknown, and never `0`. It's also `null` for a page from the AWS cache. To see where the rest of the time goes on AWS, set [`TimingSampleRate`](adapters/aws/README.md#opt-in-stage-timing). It times a share of requests, and core's four stages in it never overlap.

## Limits

- Only anonymous `GET` requests from `ChatGPT-User`, `Claude-User`, or `Perplexity-User` qualify, unless you turn on [`markdownByAccept`](#optional-support-for-other-agents). `HEAD`, `POST`, and requests with cookies, authorization, or query parameters get the original.
- List exact, public paths. Runtime adapters require `Cache-Control: public` or a positive `s-maxage`, while static prebuilds approve files at build time.
- No JavaScript or general CSS layout runs. Facts must appear in the initial HTML, and text hidden by unconditional CSS rules can surface (Marque only prunes unambiguous viewport-width `@media` `display: none` responsive copies at `1440px`, opt-out via `pruneResponsiveHidden: false` / `--no-prune-responsive-hidden`).
- `User-Agent` is an unverified hint anyone can fake.
- `npm test` runs offline. `npm run test:cache:redis` and `npm run test:analytics:redis` are optional checks against a real server, set with `MARQUE_REDIS_BIN` and `MARQUE_NODE_REDIS_MODULE`. Both have passed on Redis 6, 7, and 8 and Valkey 7 and 9. Check Redis or Valkey clusters, CDN caching, and AWS permissions on your own deployment.

## Learn more

See the [CLI](cli/README.md), [live measurement](cli/MEASURE.md), [core API](core/README.md), [routing by host](integration/ADAPTER_ROUTES.md), [cache and Redis store](cache/README.md), [caching on Vercel](adapters/vercel/CACHE.md), [analytics](analytics/README.md), [durable queue](analytics/QUEUE.md), [PostHog reporting](analytics/POSTHOG.md), [queue ingress and worker](examples/analytics-queue/README.md), and [release guide](release/README.md). [Contributing](CONTRIBUTING.md) explains why serving, caching, and analytics stay separate.

Licensed under [AGPL-3.0-only](LICENSE). See [icon credits](assets/hosts/README.md).
