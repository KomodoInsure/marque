# Marque

Marque is a self-hosted tool that gives AI assistants a smaller HTML version of your public pages. Browsers and crawlers get the original at the same URL.

A buyer asks an assistant, "How much is Pro for a team of ten?" Your `/pricing` page has the answer, "$49 per month for up to ten seats," along with scripts and styles that only a browser needs. Marque removes those, so the assistant reads the same facts in a smaller page.

You make three choices, and changing one leaves the others alone:

- **Host.** Marque runs where your site already runs, with no Marque account or separate server.
- **Compact-page cache.** Off by default. Turn it on if assistants often revisit the same dynamic pages.
- **Reporting.** Off by default. Turn it on to see which pages assistants read, and add a queue if events must survive an outage.

## Check a page

With Node.js 22+, run this from the repository root. Replace the example URL with a public page on your own site. There's nothing to install.

```sh
node cli/check.mjs check https://example.com/pricing
```

It makes one read-only request and prints a report showing the HTTP status and cache headers, what Marque removed, how many bytes it saved, what needs review, or why it skipped the page. Add `--verbose` for recorded safe headers, script names, and finding codes. Use `--preview-out page.html` to save the compact HTML to a file or `--preview` to print it to stdout.

## Install

Choose one integration for each page. They all use the same optimizer.

| Host | How it works |
| --- | --- |
| [<img src="assets/hosts/cloudflare.svg" alt="" width="24" height="24"> Cloudflare Workers](adapters/cloudflare/README.md) | A Worker handles the exact routes you list. |
| [<img src="assets/hosts/vercel.svg" alt="" width="24" height="24"> Vercel](adapters/vercel/README.md)<br>[<img src="assets/hosts/nextjs.svg" alt="" width="24" height="24"> Next.js](adapters/vercel/README.md) | Rewrites send assistants to a route handler. Static sites use Vercel Routing Middleware to serve compact pages made at build time, from a prebuilt output or a [build-only overlay](adapters/vercel/README.md#augmenting-an-existing-vercel-build-overlaymjs--marqueverceloverlay) on your existing Build Output API v3 folder. |
| [<img src="assets/hosts/aws.svg" alt="" width="24" height="24"> AWS CloudFront + Lambda](adapters/aws/README.md) | CloudFront sends assistants to a regional Lambda. |
| [<img src="assets/hosts/nginx.svg" alt="" width="24" height="24"> nginx](adapters/static/README.md)<br>[<img src="assets/hosts/caddy.svg" alt="" width="24" height="24"> Caddy](adapters/static/README.md)<br>[<img src="assets/hosts/nodejs.svg" alt="" width="24" height="24"> Node.js](adapters/static/README.md) | Your server picks from static pages prebuilt at deploy time. |
| [Custom Web handler](core/README.md) | Your code calls `optimize()`. |

## Optional compact-page cache

Caching is off by default. Choose what fits your traffic:

- **No cache:** Marque optimizes the page again on each assistant visit. Static and prebuilt Vercel sites already serve files made at build time, so they don't need one.
- **Memory in each instance:** useful when assistants return to the same dynamic pages. On Vercel, set `createHandler({ cache: true })`. In a custom handler, use `createCompactHtmlCache()` from `marque/cache`. It's the same cache.
- **Shared across instances:** use `createRedisCacheStore` from `marque/cache/redis` with your own Redis 6.2+ or Valkey client, or write a store for another database. Pass it to `createHandler({ cache: { store } })` on Vercel or `createCompactHtmlCache({ store })` elsewhere. Add `frontCache: true` to keep local copies that are checked against the shared store before each use. If the store fails, Marque goes back to your origin.

The [cache guide](cache/README.md) covers setup, purging, and memory limits.

Compact responses always send `Cache-Control: private, no-store` and include `User-Agent` in `Vary`. Browser caching doesn't change.

## Optional reporting

Reporting is off by default. Turn it on to count compact, original, and error responses by page and assistant. Every host uses the same `marque.response.v1` events and `marque report` command. Events omit the raw `User-Agent`, URL, query, headers, cookies, and IP.

| Send events to | Choose it when | How |
| --- | --- | --- |
| Logs or your host's analytics | You want the simplest setup | JSON lines (`jsonLog: true`, or `AnalyticsJson=true` on AWS), a custom callback, Cloudflare Workers Analytics Engine, or nginx and Caddy logs converted with `access-log.mjs` |
| Your HTTPS collector | You can accept losing some events in an outage | `marque/analytics/http` with the [example collector](examples/analytics-collector/README.md). Retries are limited, and nothing is queued locally. |
| Your Redis or Valkey | Events must survive a collector outage | Run the [ingress and worker](examples/analytics-queue/README.md) from `examples/analytics-queue/`. A Node server can add events to the queue directly. Edge hosts, such as Vercel with `--analytics-http`, send them to `ingress.mjs`. By default `worker.mjs` retries a temporary collector failure for roughly a day, while `createQueueWorker` in your own code stops after 5 deliveries. The [queue guide](analytics/QUEUE.md) covers sizing and dead letters. |
| AWS queue | You run on AWS and want the same durability | [`AnalyticsDurable=true`](adapters/aws/README.md#durable-analytics-with-sqs-and-optional-sns) on the AWS adapter, or `marque/analytics/aws` in your own code. Uses SQS by default, or SNS fan-out to SQS with `AnalyticsDurableTransport=sns`. A separate Lambda delivers batches to your HTTPS collector. |
| Your Postgres | You already run Postgres, or your site is serverless | [`marque/analytics/postgres`](analytics/QUEUE.md#postgres-outbox-and-authenticated-ingress) stores events until a cron job forwards them. `marque/analytics/ingress` is the authenticated endpoint that Edge hosts send to. |
| PostHog | You already have a PostHog project | [`marque/analytics/posthog`](analytics/POSTHOG.md), straight from your server or behind a queue. |

A queue protects an event once the queue has confirmed it. Until then, an event can still be lost. Give a Redis or Valkey queue its own server that never evicts, separate from any cache.

Try `npm run demo:analytics` offline, then see the [analytics guide](analytics/README.md).

## Limits

- Only anonymous `GET` requests from `ChatGPT-User`, `Claude-User`, or `Perplexity-User` qualify. `HEAD`, `POST`, and requests with cookies, authorization, or query parameters get the original.
- List exact, public paths. Runtime adapters require `Cache-Control: public`, while static prebuilds approve files at build time.
- No JavaScript or CSS runs. Facts must appear in the initial HTML, and CSS-hidden text can surface.
- `User-Agent` is an unverified hint anyone can fake.
- `npm test` runs offline. `npm run test:cache:redis` and `npm run test:analytics:redis` are optional checks against a real server, set with `MARQUE_REDIS_BIN` and `MARQUE_NODE_REDIS_MODULE`. Both have passed on Redis 6, 7, and 8 and Valkey 7 and 9. Check Redis or Valkey clusters, CDN caching, and AWS permissions on your own deployment.

## Learn more

See the [CLI](cli/README.md), [core API](core/README.md), [routing by host](integration/ADAPTER_ROUTES.md), [cache and Redis store](cache/README.md), [caching on Vercel](adapters/vercel/CACHE.md), [analytics](analytics/README.md), [durable queue](analytics/QUEUE.md), [PostHog reporting](analytics/POSTHOG.md), [queue ingress and worker](examples/analytics-queue/README.md), and [release guide](release/README.md). [Contributing](CONTRIBUTING.md) explains why serving, caching, and analytics stay separate.

Licensed under [AGPL-3.0-only](LICENSE). See [icon credits](assets/hosts/README.md).
