# Contributing to Marque

You need a checkout or the full source archive to work on Marque. The npm package leaves out most adapters and all of the tests, so if you're reading this in `node_modules`, start with [package and source guides](README.md#package-and-source-guides).

## The founding principle

Operators own the whole serving path. Marque must be able to serve public pages on infrastructure they control, with no Marque account, control plane, database or telemetry, and no required CDN or WAF.

Serving, compact-page caching and analytics are independent. An operator can replace or turn off any one of them without touching the other two, and most of the rules below exist to keep it that way.

## Where code belongs

| Directory | Responsibility |
| --- | --- |
| `core/` | Decides which requests and responses are eligible, and rewrites the page |
| `cache/` | Stores compact pages between visits |
| `adapters/` | Connects a host to core, and optionally to a cache and analytics |
| `analytics/` | Records what each assistant was served |

### Core

`core/` runs offline on standard Web APIs such as `Request`, `Response` and `ReadableStream`. It has no dependencies, `node:*` imports, cache storage, network calls or telemetry. Markdown conversion and form extraction follow the same rules:

- `core/negotiation.mjs` decides whether an `Accept` header prefers Markdown. It follows RFC 9110 strictly, so a missing, malformed or tied header means HTML. It imports nothing, not even another core module, so that a small runtime can load it alone.
- `core/markdown.mjs` converts the page. When it isn't sure of a conversion it returns nothing, and the reader gets compact HTML.
- `core/actions.mjs` reads the page's forms from the same token stream. It is the only place that decides which forms a reader can submit, both for Markdown and for `marque check`. A doubtful form is rejected with a reason code.

### Configured actions

Operators can describe read-only `GET` endpoints on their own site, and Marque adds them to enrolled pages. Marque never calls the endpoint.

`prepareActions` and `previewActions` in `core/actions.mjs` do the validation and rendering, using Web APIs only. Adapters pass the configuration through; they don't write their own validator or markup. The visible instructions, the `GET` form and the Markdown entry all come from the same declaration and are verified against the finished page. The instructions matter because some clients drop forms and cut the text short, which is what the [stock rehearsal](cli/REHEARSE.md) exercises. Model runners and test sites stay outside the serving path.

**Configuration**

- Leaving `actions` out, or passing `undefined` or `[]`, must leave default serving exactly as it was. `null` is an error. `marque.response.v1` and `marque.agent_observation.v1` don't change either way.
- Require `url` or `siteOrigin`, even without Markdown. Never fall back to a private backend origin or the `Host` header.

**Size and fallback**

- A rewritten page is always strictly smaller than the original.
- If compact HTML can't carry the action (`over_budget`, `unsafe_document_structure` and so on), a host that renders per request serves HTML readers the ordinary compact HTML without it, or the original if that isn't smaller either. `optimize()` reports the reason through `onActions`. A build fails instead, and leaves no variant without the action.
- In that same per-request case, a reader that prefers Markdown gets the Markdown with the action as long as it's strictly smaller than the original, even if it's larger than the compact HTML. `markdownByAccept` clients are treated the same way. In every other case (no action configured, both formats carry it, or neither does), a reader's Markdown must be smaller than both the original and the compact HTML.
- If only the Markdown can't carry the action, a named reader gets the compact HTML that does. A `markdownByAccept` client never gets compact HTML, so it gets smaller Markdown without the action, or the original. On a build-time host it always gets the original, because the build skips that page's Markdown and says why.

**Reporting and caching**

- After a successful rewrite, `optimize()` and `optimizeHtml()` call `onActionDelivery({ endpoint, format })` once for each configured action in the page they return, in configured order. `endpoint` is the root-relative path exactly as configured. Native forms, duplicates and skipped actions don't trigger it, its errors never affect serving, and `onActions` is unchanged.
- A cached page without the action must never replace one that has it. The Vercel adapter handles this by bypassing `@komodoinsure/marque/cache` on configured paths. A host that does cache them must include the prepared actions in the cache's `version`, and return what `onActionDelivery` reported as `deliveredActions` from `transform`. The cache validates that list, stores it with the page and returns it on every replay. A page with an invalid list is served but not stored.
- A custom converter must not drop or change the action on a configured path. Use core there, or verify the actual output.
- The Vercel overlay stays at five modules plus `PREBUILT-ACTIONS.md`. Don't extend `VERCEL_OVERLAY_PACKAGE_FILES` for actions.

### Agent detection

`core/agents.mjs` identifies agents and `core/policy.mjs` decides what they're served. Keep the two apart: `classifyAgent(request, options)` returns `family`, `kind`, `verification` and `prefersMarkdown`, and has no say in delivery.

Treat every raw header as a claim. `User-Agent`, `Signature`, `Signature-Agent`, `X-Verified-Bot` and the rest yield `claimed` at most. `verified` requires trusted evidence from the caller: a `host` identity from the platform, `clientIp` with published `ipRanges`, or a completed signature check. When sources disagree, or an identity header is malformed, the family is `null` and both `kind` and `verification` are `unknown`. During serving, evidence can only turn a request down. It never makes one eligible.

Core serves the original page when a request has navigation headers, or malformed or conflicting agent evidence. This applies to named readers with every option off, for example when the request also carries signature headers or names a crawler or browser agent. The one exception is a `User-Agent` with two reader names, which stays eligible, as in `0.3.0`. nginx and Caddy can't run core, so their rules repeat these checks and have to be kept in step with `core/agents.mjs` and `core/policy.mjs`.

A `User-Agent` doesn't prove that a client is a browser, because some agents send a browser-like one. Core recognizes a page load by `Sec-Fetch-User`, `Upgrade-Insecure-Requests`, `Sec-Purpose`, `Purpose`, or a `Sec-Fetch-Mode`, `Sec-Fetch-Dest` or `Sec-Fetch-Site` value that a programmatic `fetch()` wouldn't send.

Core excludes the search and training crawlers listed by name in `AGENT_FAMILIES`. With `markdownByAccept` on, any other crawler that prefers Markdown and sends no navigation headers counts as an unknown client and can get it. Don't write that all crawlers are excluded.

`isReader` stays at three names: `READER_FAMILIES` holds `ChatGPT-User`, `Claude-User` and `Perplexity-User`. New agents go in `core/agents.mjs`.

### Cache

`cache/` holds the HTTP caching policy, an in-memory store, and an optional local cache that stays coherent with a shared store, all on Web APIs. Each shared backend, such as the Redis and Valkey store in `@komodoinsure/marque/cache/redis`, has its own opt-in entry point and accepts a client the operator passes in. Nothing here depends on a host adapter, an analytics module or an npm package. The Vercel adapter's `cache` option uses these modules.

[`cache/README.md`](cache/README.md) documents the store contract and the Redis and Valkey setup, and [`adapters/vercel/CACHE.md`](adapters/vercel/CACHE.md) documents the caching rules. The site's own static and origin caching is left alone, and compact responses always carry `Cache-Control: private, no-store` and `User-Agent` in `Vary`.

By default the cache holds compact HTML only. With `markdown: true`, a request that prefers Markdown (as judged by `core/negotiation.mjs`) bypasses it completely. Every entry stored or replayed must be UTF-8 HTML. That way a store filled before Markdown was turned on, or shared with a deployment that has it off, can't serve one format as the other.

Three rules cover the opt-in features:

- A cache created with `representation: "html"` or `"markdown"` stores and replays only that format, going by the page's declared `Content-Type`. The caller picks the cache for each request using core's negotiation.
- HTML without actions, from a cache without `representation`, is stored byte for byte as in `0.4.0`. Everything else uses entry format 2, which `0.4.0` ignores.
- `exportPreload()` and `importPreload()` work on in-memory caches only. An imported page must be confirmed by a `304` from the origin before its first use, and a purge, `clear()` or a newer answer keeps it out. Treat the artifact as untrusted and check all of it before using any.

### Adapters

An adapter owns routing, shared-cache isolation, and translation to and from the provider's request and response formats. Eligibility and rewriting stay in the `core/` modules, meaning `core/index.mjs` and the internal helpers next to it. An adapter that builds its pages ahead of time may serve those verified bytes directly.

Adapters may wire in a cache and analytics, but the default serving path must run without Redis, Valkey, Postgres, SQS, SNS or any third-party package. The npm package ships one piece of adapter code, the build-only `@komodoinsure/marque/vercel/overlay`, limited to an exact list of five files under `adapters/vercel/`. `core/`, `cache/` and `analytics/` never import it.

These options are off by default:

- **`markdown: true`** uses core's negotiation and conversion. Never write a second `Accept` parser, least of all in proxy config. nginx and Caddy serve compact HTML only, and their guide says so. With the option on, every rewritten response, HTML or Markdown, has both `User-Agent` and `Accept` in `Vary`.
- **`markdownByAccept: true`** extends Markdown to clients that aren't named readers, and does nothing without `markdown: true`. Pass it to core, which decides who qualifies. These clients get Markdown or the original, never compact HTML. Listed crawlers, browser agents and page navigations get the original.
- **`observeAgents: true`** lets analytics count more agents. It never changes page content and doesn't depend on `markdownByAccept`. With it off, only the three readers are counted, even if another client was served Markdown.
- **`getAgentEvidence(request)`** lets an operator supply trusted evidence. It's synchronous and called at most once per request. If it throws or returns a promise, Marque ignores it and serves only named readers. Adapters don't verify agents by default and never derive a family from client-controlled headers.
- **`metrics: true`** reports only what the host can measure. Take time from a monotonic clock, and record `null` rather than `0` when it didn't advance. Take `region` from the runtime's own metadata, never from a request header.

### Analytics

`analytics/` stays off until an operator configures a destination, and they can replace that destination at any time. If it throws, rejects or times out, the reader still gets the same response.

HTTP delivery, durable backends and vendor destinations each have their own entry point, so a transport nobody uses is never loaded. The durable backends are Redis or Valkey, Postgres (`@komodoinsure/marque/analytics/postgres`, with the HTTP intake `@komodoinsure/marque/analytics/ingress`), and AWS SQS with optional SNS fan-out. PostHog (`@komodoinsure/marque/analytics/posthog`) is a destination.

There are three event schemas, and they are never added together. None of them records raw request headers or private data.

**`marque.response.v1`** covers the three named readers. It has ten keys and may carry an eleventh, `metrics`, holding a `marque.metrics.v1` object with `format`, `processingUs`, `region`, `compression`, `compressedBytesBefore` and `compressedBytesAfter`. Unknown values are `null`. With `observeAgents` it also carries `agent`, a `marque.agent.v1` object, and its own `format`. Events without either must stay valid everywhere.

**`marque.agent_observation.v1`** covers every other observed agent, with `agent` in place of `reader`. In PostHog it is `marque_agent_observation`, personless and with its own `distinct_id`, beside `marque_reader_response`. Reader totals and compact share never include it.

**`marque.action.v1`** covers configured actions. It has its own opt-in, and turning it on changes neither of the others. Its `stage` is `exposure`, `invocation`, `outcome` or `conversion`. `analytics/schema.mjs` exports `ACTION_EVENT_SCHEMA`, `createActionEvent`, `validateActionEvent` and `canonicalizeActionEvent`. `analytics/index.mjs` re-exports them and adds `createActionPublisher`, `emitActionEvent` and `createActionExposureRecorder`. The Cloudflare, Vercel and static Node adapters record exposures with the last one, and AWS uses `createActionPublisher` directly. In PostHog it is `marque_action`, personless and with a separate `distinct_id` per stage, so that stages can't be joined into a funnel.

Action events have four rules of their own:

- Marque may emit `exposure`, because it serves the action. The publisher runs the endpoint, so only the publisher records `invocation`, `outcome` and `conversion`. Never infer them.
- `action` is a safe alias that the publisher maps to the exact configured endpoint path. Without an alias, emit nothing. Never fall back to the endpoint.
- Never join stages to a person or to each other, and never present a difference between them as user attribution.
- Keep raw endpoints, URLs, query parameters, raw headers, user IDs, lead data and any other PII out.

Edge cases to watch for:

- The reason list of `marque.response.v1` is closed and hasn't changed since `0.3.0`. When core turns a named reader down for `navigation_request`, `interactive_agent`, `crawler_not_eligible`, `ambiguous_agent` or `signed_browser_hint`, the event says `request_bypass`. `marque.agent_observation.v1` carries those five as they are, plus `markdown_not_preferred` and `markdown_unavailable`.
- If a request names no reader and its agent signals conflict, such as two crawler names or a named agent contradicted by trusted evidence, `agent` is `{ family: null, kind: "unknown", verification: "unknown" }` with `prefersMarkdown` as sent. It emits one `original` observation with the reason `ambiguous_agent`, even without a Markdown preference. An unidentified client with no conflict and no Markdown preference emits nothing.
- `observeAgents` doesn't turn on `metrics`. It gives each event its own `format`, which is `null` for an error and for an original of unknown type. The `metrics` object appears only when an adapter reports serving metrics, and its `format` then repeats the event's.

## Adding an adapter

Put the JavaScript entrypoint directly inside `adapters/<name>/` and register it in `buildAdapters()` in `integration/analytics-adapters.test.mjs`. The suite finds adapters by that layout and fails until each one is registered. Once yours is, it goes through every portability and analytics check in the file.

The adapter must:

- Route only the exact enrolled paths.
- Pass browser page loads, listed crawlers, non-`GET` requests, query strings, unsafe headers and ineligible responses through unchanged.
- Send compact pages with `Cache-Control: private, no-store` and `User-Agent` in `Vary`, plus `Accept` when Markdown is on, so that shared caches store only the original.
- Leave `markdownByAccept` and `observeAgents` off by default, and emit at most one response or observation event per request. Ordinary browsers emit none.
- Create analytics with `createAnalyticsCollector`, off by default. Pass `waitUntil` along when the host has one, and skip internal subrequests.

You'll also need to:

- Add the name to `EVENT_ADAPTERS` in `analytics/schema.mjs`. Otherwise its events are labeled `custom`.
- Run `registerAcceptanceSuite` from `integration/acceptance/harness.mjs` in the adapter's own tests if it takes a Web `Request`.
- Add the directory to `CURATED_DIRS` in `scripts/release-source.mjs` so releases include it.
- Document setup, caveats and rollback in the adapter's README, and its routes and cache behavior in `integration/ADAPTER_ROUTES.md`.

## Adding an analytics destination

Every destination consumes the events from `analytics/schema.mjs` and stores them in the format best suited to the host:

- Callbacks and JSON lines receive the flat event directly.
- Host-native bindings map its fields into their own columns. For Cloudflare Workers Analytics Engine, `toAnalyticsEngineDataPoint` produces ordered index, blob and double columns, and the dataset supplies the timestamp. The positions are fixed, so these columns hold `marque.response.v1` only, without `agent`, `format` or `metrics`. Observations go to a second dataset with columns of its own, through `agentAnalyticsEngine`.
- nginx and Caddy write their own log lines, which `adapters/static/access-log.mjs` normalizes to `marque.response.v1`. It drops lines that name any other agent.

A destination that can't hold `marque.agent_observation.v1` drops those events, and its guide says so. The same goes for `marque.action.v1`, which never counts toward reader totals or compact share.

Keep the destination opt-in and isolate its failures: thrown errors, rejected promises and timeouts must never break or alter the served response. How delivery finishes depends on the host. With `waitUntil` (Cloudflare Workers, Vercel), dispatch through it so the response doesn't wait. Without it, a runtime such as AWS Lambda can freeze as soon as the handler returns, so opt-in durable queue delivery awaits the enqueue or publish receipt under a short bounded timeout. If that times out or fails, it falls open and returns the same response.

Send only the fields in the schema. URLs, query strings, raw `User-Agent` values, cookies, IP addresses, page content and error messages stay out. Reports calculate compact share as `compact / (compact + original)` and count errors separately, so keep the three results distinct.

## Adding a cache store or durable analytics backend

**Dependencies.** Marque declares no runtime npm dependencies, and every default serving path runs without third-party packages. Portable cache and analytics modules either accept an injected client, as `@komodoinsure/marque/analytics/redis` and `@komodoinsure/marque/analytics/postgres` do, or use standard Web APIs and protocols, as `@komodoinsure/marque/analytics/ingress` and `@komodoinsure/marque/analytics/posthog` do. The PostHog sink uses `fetch`, not the PostHog SDK. `node-redis` and `pg` are optional and belong only in `examples/` or the operator's own code.

The AWS SDK is the one exception, and it loads lazily. When no client is injected, `adapters/aws/` and `analytics/aws.mjs` may call `import()` for `@aws-sdk/client-sqs`, `@aws-sdk/client-sns` and `@aws-sdk/client-secrets-manager`, so that Lambda can use its preinstalled SDK v3. Never import them statically, and never load them while analytics is off.

**Entry points.** Give the backend its own entry point, which operators import by name. `core/` and the default cache and analytics entry points never import it. Keep it out of the Vercel overlay too: `VERCEL_OVERLAY_PACKAGE_FILES` in `scripts/release-package.mjs` is an exact list of the five modules behind `@komodoinsure/marque/vercel/overlay` and their guide, `PREBUILT-ACTIONS.md`, and `core/`, `cache/` and `analytics/` must not depend on those modules.

**Cache failures** fall back to the origin. If the store is slow, down or returns something invalid, fetch the original page and optimize it as if there were no cache. A store never weakens the `Cache-Control`, `Vary`, nonce or coherence rules.

**Analytics failures** never reach the reader. Follow the same [delivery rules](#adding-an-analytics-destination) as any other destination.

**Queue items** carry no secrets, URLs, cookies or raw `User-Agent` values. Keep the `Idempotency-Key` through every retry so that duplicates can be dropped.

`integration/portability-boundaries.test.mjs` checks the import rules. Cover the failure rules in the backend's own tests, with a fake client.

## What the tests prove

`npm test` runs offline, with no live Redis, Valkey, AWS or CDN service. It covers eligibility, rewriting, adapter routing, modeled cache isolation, import boundaries, and identical responses when a destination is swapped or fails. Runtime modules target Node `>=22.0.0`, but run the full suite on a current Node 22 or 24 patch release. On a busy machine, `npm test -- --test-concurrency=2` limits how many test files run at once. It works in the checkout and in the source archive, and the release check still runs the full suite inside the archive.

| Command | What it checks |
| --- | --- |
| `npm test` | The full offline suite |
| `node --test core/portability.test.mjs analytics/analytics.test.mjs integration/analytics-adapters.test.mjs integration/portability-boundaries.test.mjs` | Portability, import boundaries and analytics independence |
| `npm run test:cache:redis` | The Redis and Valkey cache store on a real local server |
| `npm run test:analytics:redis` | The durable analytics queue, ingress and worker on a real local server |
| `npm run verify:edge` | Cloudflare caching, bypasses and rollback, simulated offline |
| `node adapters/cloudflare/verify.mjs --base-url https://staging.example --phase before` | A Cloudflare staging site before you turn Marque on |

The two Redis and Valkey suites are opt-in and stay outside `npm test`. Set `MARQUE_REDIS_BIN` to a `redis-server` or `valkey-server` binary and `MARQUE_NODE_REDIS_MODULE` to an installed node-redis package. Both have passed on Redis 6, 7 and 8 and Valkey 7 and 9. Run them when you change `cache/redis.mjs`, `analytics/redis.mjs` or the queue tools.

The offline suite can't vouch for Redis or Valkey clusters, AWS IAM, SQS and SNS permissions, CDN caching, WAF and RUM injection, or hosted SQL queries. Those need a real deployment. In hosting guides, say which behavior you verified live and which you only simulated.
